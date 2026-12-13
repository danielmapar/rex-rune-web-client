//! Deterministic `GHOSTSNP` v1 binary snapshot framing, Castagnoli CRC-32C verification,
//! and nonce-authenticated `ESC _ rex1;<decimal_nonce>;<json> ESC \` APC stream demuxer.

pub const GHOSTSNP_MAGIC: &[u8; 8] = b"GHOSTSNP";
pub const GHOSTSNP_VERSION_1: u16 = 1;
pub const GHOSTSNP_RECORD_FINISH: u16 = 6;
pub const DEFAULT_MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_APC_BYTES: usize = 64 * 1024;

/// Castagnoli CRC-32C polynomial (reversed).
const CRC32C_POLY: u32 = 0x82F6_3B78;

const fn build_crc32c_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ CRC32C_POLY;
            } else {
                crc >>= 1;
            }
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
}

static CRC32C_TABLE: [u32; 256] = build_crc32c_table();

/// Incremental Castagnoli CRC-32C update.
#[inline]
pub fn crc32c_update(mut crc: u32, bytes: &[u8]) -> u32 {
    crc = !crc;
    for &b in bytes {
        let idx = ((crc ^ (b as u32)) & 0xFF) as usize;
        crc = (crc >> 8) ^ CRC32C_TABLE[idx];
    }
    !crc
}

/// Computes Castagnoli CRC-32C over `bytes`.
#[inline]
pub fn crc32c(bytes: &[u8]) -> u32 {
    crc32c_update(0, bytes)
}

/// Computes the canonical `GHOSTSNP` v1 record CRC-32C over `(record_type_le || payload_len_le || payload)`.
#[inline]
pub fn ghostsnp_record_crc32c(record_type: u16, payload: &[u8]) -> u32 {
    let mut header = [0u8; 6];
    header[0..2].copy_from_slice(&record_type.to_le_bytes());
    header[2..6].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    let c = crc32c_update(0, &header);
    crc32c_update(c, payload)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamError {
    InvalidSnapshotMagic,
    UnsupportedSnapshotVersion(u16),
    SnapshotTooLarge {
        bytes: usize,
        limit: usize,
    },
    InvalidFinishRecord {
        payload_len: usize,
    },
    RecordChecksumMismatch {
        record_type: u16,
        expected: u32,
        actual: u32,
    },
    ApcTooLarge {
        bytes: usize,
        limit: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamEvent {
    /// Complete validated `GHOSTSNP` v1 binary snapshot payload (header through `FINISH` record).
    Snapshot(Vec<u8>),
    /// Live terminal VT output bytes (preserving non-Rex escapes byte-for-byte).
    Output(Vec<u8>),
    /// Nonce-authenticated Rex APC JSON payload (`resize`, `theme`, `child_exited`, etc.).
    RexControlJson(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Phase {
    SnapshotHeader,
    SnapshotRecordHeader,
    SnapshotRecordPayload {
        record_type: u16,
        expected_crc: u32,
        remaining: usize,
        payload_start: usize,
    },
    Live,
    LiveApc {
        matched_prefix: usize,
    },
    LiveApcBody {
        prev_esc: bool,
    },
}

/// Incremental, bounded-memory `rex.data.terminal.v1` stream demuxer.
///
/// Strictly validates `GHOSTSNP` v1 record framing + full `(type || len || payload)` CRC-32C
/// checksums (never allowing `0` to skip verification), rejects non-empty `FINISH` records,
/// and ignores forged `rex1;` APCs whose nonce does not match `channel_nonce`.
#[derive(Clone, Debug)]
pub struct RexDataStreamParser {
    expected_apc_prefix: Vec<u8>,
    max_snapshot_bytes: usize,
    phase: Phase,
    buf: Vec<u8>,
    snapshot_bytes: Vec<u8>,
    apc_body: Vec<u8>,
    snapshot_done: bool,
}

impl RexDataStreamParser {
    pub fn new(channel_nonce: u64, starts_at_beginning: bool, max_snapshot_bytes: usize) -> Self {
        let expected_apc_prefix = format!("\x1b_rex1;{channel_nonce};").into_bytes();
        Self {
            expected_apc_prefix,
            max_snapshot_bytes: max_snapshot_bytes.max(64),
            phase: if starts_at_beginning {
                Phase::SnapshotHeader
            } else {
                Phase::Live
            },
            buf: Vec::new(),
            snapshot_bytes: Vec::new(),
            apc_body: Vec::new(),
            snapshot_done: !starts_at_beginning,
        }
    }

    pub fn reset(&mut self) {
        self.phase = Phase::SnapshotHeader;
        self.buf.clear();
        self.snapshot_bytes.clear();
        self.apc_body.clear();
        self.snapshot_done = false;
    }

    pub fn snapshot_done(&self) -> bool {
        self.snapshot_done
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<StreamEvent>, StreamError> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        let mut events: Vec<StreamEvent> = Vec::new();
        let mut live_out: Vec<u8> = Vec::new();

        let mut input_idx = 0usize;
        while input_idx < chunk.len() {
            match self.phase.clone() {
                Phase::SnapshotHeader => {
                    let need = 10usize.saturating_sub(self.buf.len());
                    let take = need.min(chunk.len() - input_idx);
                    self.buf
                        .extend_from_slice(&chunk[input_idx..input_idx + take]);
                    input_idx += take;
                    if self.buf.len() < 10 {
                        break;
                    }
                    if &self.buf[0..8] != GHOSTSNP_MAGIC {
                        return Err(StreamError::InvalidSnapshotMagic);
                    }
                    let version = u16::from_le_bytes([self.buf[8], self.buf[9]]);
                    if version != GHOSTSNP_VERSION_1 {
                        return Err(StreamError::UnsupportedSnapshotVersion(version));
                    }
                    let hdr = std::mem::take(&mut self.buf);
                    self.push_snapshot_bytes(&hdr)?;
                    self.phase = Phase::SnapshotRecordHeader;
                }
                Phase::SnapshotRecordHeader => {
                    let need = 10usize.saturating_sub(self.buf.len());
                    let take = need.min(chunk.len() - input_idx);
                    self.buf
                        .extend_from_slice(&chunk[input_idx..input_idx + take]);
                    input_idx += take;
                    if self.buf.len() < 10 {
                        break;
                    }
                    let record_type = u16::from_le_bytes([self.buf[0], self.buf[1]]);
                    let payload_len =
                        u32::from_le_bytes([self.buf[2], self.buf[3], self.buf[4], self.buf[5]])
                            as usize;
                    let expected_crc =
                        u32::from_le_bytes([self.buf[6], self.buf[7], self.buf[8], self.buf[9]]);
                    let header_copy = std::mem::take(&mut self.buf);
                    self.push_snapshot_bytes(&header_copy)?;

                    if record_type == GHOSTSNP_RECORD_FINISH && payload_len != 0 {
                        self.reset();
                        return Err(StreamError::InvalidFinishRecord { payload_len });
                    }

                    if expected_crc == 0 {
                        self.reset();
                        return Err(StreamError::RecordChecksumMismatch {
                            record_type,
                            expected: 0,
                            actual: ghostsnp_record_crc32c(record_type, &[]),
                        });
                    }

                    if self.snapshot_bytes.len().saturating_add(payload_len)
                        > self.max_snapshot_bytes
                    {
                        let bytes = self.snapshot_bytes.len().saturating_add(payload_len);
                        let limit = self.max_snapshot_bytes;
                        self.reset();
                        return Err(StreamError::SnapshotTooLarge { bytes, limit });
                    }

                    if payload_len == 0 {
                        let actual = ghostsnp_record_crc32c(record_type, &[]);
                        if actual != expected_crc {
                            self.reset();
                            return Err(StreamError::RecordChecksumMismatch {
                                record_type,
                                expected: expected_crc,
                                actual,
                            });
                        }
                        if record_type == GHOSTSNP_RECORD_FINISH {
                            self.snapshot_done = true;
                            let completed = std::mem::take(&mut self.snapshot_bytes);
                            events.push(StreamEvent::Snapshot(completed));
                            self.phase = Phase::Live;
                        } else {
                            self.phase = Phase::SnapshotRecordHeader;
                        }
                    } else {
                        let payload_start = self.snapshot_bytes.len();
                        self.phase = Phase::SnapshotRecordPayload {
                            record_type,
                            expected_crc,
                            remaining: payload_len,
                            payload_start,
                        };
                    }
                }
                Phase::SnapshotRecordPayload {
                    record_type,
                    expected_crc,
                    remaining,
                    payload_start,
                } => {
                    let take = remaining.min(chunk.len() - input_idx);
                    self.push_snapshot_bytes(&chunk[input_idx..input_idx + take])?;
                    input_idx += take;
                    let left = remaining - take;
                    if left == 0 {
                        let actual = ghostsnp_record_crc32c(
                            record_type,
                            &self.snapshot_bytes[payload_start..],
                        );
                        if expected_crc == 0 || actual != expected_crc {
                            self.reset();
                            return Err(StreamError::RecordChecksumMismatch {
                                record_type,
                                expected: expected_crc,
                                actual,
                            });
                        }
                        self.phase = Phase::SnapshotRecordHeader;
                    } else {
                        self.phase = Phase::SnapshotRecordPayload {
                            record_type,
                            expected_crc,
                            remaining: left,
                            payload_start,
                        };
                    }
                }
                Phase::Live => {
                    let rest = &chunk[input_idx..];
                    if let Some(pos) = rest.iter().position(|&b| b == 0x1B) {
                        if pos > 0 {
                            live_out.extend_from_slice(&rest[..pos]);
                        }
                        input_idx += pos + 1;
                        self.phase = Phase::LiveApc { matched_prefix: 1 };
                    } else {
                        live_out.extend_from_slice(rest);
                        input_idx = chunk.len();
                    }
                }
                Phase::LiveApc { matched_prefix } => {
                    let b = chunk[input_idx];
                    if b == self.expected_apc_prefix[matched_prefix] {
                        input_idx += 1;
                        let next = matched_prefix + 1;
                        if next == self.expected_apc_prefix.len() {
                            if !live_out.is_empty() {
                                events.push(StreamEvent::Output(std::mem::take(&mut live_out)));
                            }
                            self.apc_body.clear();
                            self.phase = Phase::LiveApcBody { prev_esc: false };
                        } else {
                            self.phase = Phase::LiveApc {
                                matched_prefix: next,
                            };
                        }
                    } else {
                        live_out.extend_from_slice(&self.expected_apc_prefix[..matched_prefix]);
                        self.phase = Phase::Live;
                    }
                }
                Phase::LiveApcBody { prev_esc } => {
                    let b = chunk[input_idx];
                    input_idx += 1;
                    if prev_esc {
                        if b == b'\\' {
                            let body = std::mem::take(&mut self.apc_body);
                            if let Ok(json) = String::from_utf8(body) {
                                events.push(StreamEvent::RexControlJson(json));
                            }
                            self.phase = Phase::Live;
                            continue;
                        }
                        if self.apc_body.len() + 2 > MAX_APC_BYTES {
                            return Err(StreamError::ApcTooLarge {
                                bytes: self.apc_body.len() + 2,
                                limit: MAX_APC_BYTES,
                            });
                        }
                        self.apc_body.push(0x1B);
                        if b == 0x1B {
                            self.phase = Phase::LiveApcBody { prev_esc: true };
                        } else {
                            self.apc_body.push(b);
                            self.phase = Phase::LiveApcBody { prev_esc: false };
                        }
                    } else if b == 0x1B {
                        self.phase = Phase::LiveApcBody { prev_esc: true };
                    } else {
                        if self.apc_body.len() + 1 > MAX_APC_BYTES {
                            return Err(StreamError::ApcTooLarge {
                                bytes: self.apc_body.len() + 1,
                                limit: MAX_APC_BYTES,
                            });
                        }
                        self.apc_body.push(b);
                    }
                }
            }
        }

        if !live_out.is_empty() {
            events.push(StreamEvent::Output(live_out));
        }
        Ok(events)
    }

    fn push_snapshot_bytes(&mut self, data: &[u8]) -> Result<(), StreamError> {
        let next_len = self.snapshot_bytes.len().saturating_add(data.len());
        if next_len > self.max_snapshot_bytes {
            return Err(StreamError::SnapshotTooLarge {
                bytes: next_len,
                limit: self.max_snapshot_bytes,
            });
        }
        self.snapshot_bytes.extend_from_slice(data);
        Ok(())
    }
}
