//! High-speed Boyer-Moore-Horspool scrollback & viewport search engine over `ScreenGrid`.
//!
//! Handles wide CJK/emoji trailing cells and explicit early-wrap padding (`Row::logical_len`)
//! cleanly, highlights cross-row soft-wrapped matches completely, streams wrapped paragraphs
//! in bounded O(cols + MAX_MATCHES) memory without materializing giant logical buffers, reports
//! truncation strictly on overflow, and prioritizes the most recent matches at `MAX_MATCHES`.

use std::collections::VecDeque;

use crate::cell::{FLAG_WIDE_LEAD, FLAG_WIDE_TRAIL};
use crate::vt::ScreenGrid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchMatch {
    pub abs_line: u64,
    pub col: u16,
    pub end_abs_line: u64,
    pub end_col: u16, // exclusive end column on `end_abs_line`
    pub len: u16,     // span on first line (legacy convenience)
}

pub const MAX_MATCHES: usize = 50_000;

/// Searches all retained scrollback + visible rows directly over `ScreenGrid`.
pub fn search_terminal(
    grid: &ScreenGrid,
    query: &str,
    case_sensitive: bool,
) -> (Vec<SearchMatch>, bool) {
    if query.is_empty() {
        return (Vec::new(), false);
    }
    let total = grid.total_lines();
    let first_abs = grid.first_abs_line();

    if query.is_ascii() {
        let q_bytes: Vec<u8> = if case_sensitive {
            query.as_bytes().to_vec()
        } else {
            query
                .as_bytes()
                .iter()
                .map(u8::to_ascii_lowercase)
                .collect()
        };
        let qlen = q_bytes.len();
        let mut skip = [qlen; 256];
        for (i, &b) in q_bytes.iter().enumerate().take(qlen.saturating_sub(1)) {
            let shift = qlen - 1 - i;
            skip[b as usize] = shift;
            if !case_sensitive && b.is_ascii_lowercase() {
                skip[b.to_ascii_uppercase() as usize] = shift;
            }
        }
        let last_q = q_bytes[qlen - 1];
        // Precompute KMP prefix table ONCE per search (avoids O(paragraphs * qlen) overhead, S4-R5-P2-03!).
        let mut ascii_lps: Option<Vec<usize>> = None;
        let mut matches = Vec::new();
        let mut truncated = false;

        // Scan newest-to-oldest so capping at MAX_MATCHES always retains the most recent hits!
        let mut idx = total;
        while idx > 0 {
            idx -= 1;
            let Some(row) = grid.line(idx) else {
                continue;
            };
            let prev_wrapped = idx > 0 && grid.line(idx - 1).is_some_and(|r| r.wrapped);
            if prev_wrapped || row.wrapped {
                if prev_wrapped {
                    continue;
                }
                let lps = ascii_lps.get_or_insert_with(|| build_kmp_lps(&q_bytes));
                let remaining = MAX_MATCHES.saturating_sub(matches.len());
                let (logical_hits, para_trunc) = search_wrapped_ascii_bounded(
                    grid,
                    idx,
                    first_abs,
                    &q_bytes,
                    lps,
                    case_sensitive,
                    remaining,
                );
                if para_trunc {
                    truncated = true;
                }
                for m in logical_hits.into_iter().rev() {
                    if matches.len() >= MAX_MATCHES {
                        truncated = true;
                        break;
                    }
                    matches.push(m);
                }
                if truncated {
                    break;
                }
                continue;
            }

            let used = row.logical_len();
            if used < qlen {
                continue;
            }
            let cells = &row.cells[..used];
            let max_start = used - qlen;
            let mut row_matches = Vec::new();
            let mut c = 0usize;
            while c <= max_start {
                let tail_cell = cells[c + qlen - 1];
                let tail_cp = tail_cell.codepoint();
                if (tail_cell.cp_flags & FLAG_WIDE_TRAIL) != 0 || tail_cp >= 128 {
                    c += qlen;
                    continue;
                }
                let tb = tail_cp as u8;
                let norm_tail = if case_sensitive {
                    tb
                } else {
                    tb.to_ascii_lowercase()
                };
                if norm_tail == last_q {
                    let mut ok = true;
                    for k in 0..(qlen - 1) {
                        let cell_k = cells[c + k];
                        let cpk = cell_k.codepoint();
                        if (cell_k.cp_flags & FLAG_WIDE_TRAIL) != 0 || cpk >= 128 {
                            ok = false;
                            break;
                        }
                        let bk = cpk as u8;
                        let normk = if case_sensitive {
                            bk
                        } else {
                            bk.to_ascii_lowercase()
                        };
                        if normk != q_bytes[k] {
                            ok = false;
                            break;
                        }
                    }
                    if ok {
                        let abs = first_abs + (idx as u64);
                        row_matches.push(SearchMatch {
                            abs_line: abs,
                            col: c as u16,
                            end_abs_line: abs,
                            end_col: (c + qlen) as u16,
                            len: qlen as u16,
                        });
                        c += qlen;
                        continue;
                    }
                }
                c += skip[tb as usize].max(1);
            }
            for m in row_matches.into_iter().rev() {
                if matches.len() >= MAX_MATCHES {
                    truncated = true;
                    break;
                }
                matches.push(m);
            }
            if truncated {
                break;
            }
        }
        matches.reverse();
        return (matches, truncated);
    }

    // Unicode path: streams wrapped paragraphs with bounded sliding window and match ring.
    let q_chars: Vec<char> = if case_sensitive {
        query.chars().collect()
    } else {
        query.chars().flat_map(char::to_lowercase).collect()
    };
    let qlen = q_chars.len();
    if qlen == 0 {
        return (Vec::new(), false);
    }

    // Precompute KMP prefix table ONCE per search across all Unicode paragraphs (S4-R5-P2-03!).
    let uni_lps = build_kmp_lps(&q_chars);
    let mut matches = Vec::new();
    let mut truncated = false;

    let mut idx = total;
    while idx > 0 {
        idx -= 1;
        let prev_wrapped = idx > 0 && grid.line(idx - 1).is_some_and(|r| r.wrapped);
        if prev_wrapped {
            continue;
        }
        let remaining = MAX_MATCHES.saturating_sub(matches.len());
        let (line_hits, para_trunc) = search_wrapped_unicode_bounded(
            grid,
            idx,
            first_abs,
            &q_chars,
            &uni_lps,
            case_sensitive,
            remaining,
        );
        if para_trunc {
            truncated = true;
        }
        for m in line_hits.into_iter().rev() {
            if matches.len() >= MAX_MATCHES {
                truncated = true;
                break;
            }
            matches.push(m);
        }
        if truncated {
            break;
        }
    }

    matches.reverse();
    (matches, truncated)
}

/// Precomputes the KMP longest-proper-prefix-suffix (`lps`) table in O(qlen) time.
fn build_kmp_lps<T: PartialEq>(pattern: &[T]) -> Vec<usize> {
    let mut lps = vec![0usize; pattern.len()];
    let mut len = 0usize;
    let mut i = 1usize;
    while i < pattern.len() {
        if pattern[i] == pattern[len] {
            len += 1;
            lps[i] = len;
            i += 1;
        } else if len != 0 {
            len = lps[len - 1];
        } else {
            lps[i] = 0;
            i += 1;
        }
    }
    lps
}

/// Streams a soft-wrapped ASCII paragraph in strict O(N) time (KMP) and bounded O(qlen + max_keep) memory.
fn search_wrapped_ascii_bounded(
    grid: &ScreenGrid,
    head_idx: usize,
    first_abs: u64,
    q_bytes: &[u8],
    lps: &[usize],
    case_sensitive: bool,
    max_keep: usize,
) -> (VecDeque<SearchMatch>, bool) {
    let qlen = q_bytes.len();
    let mut pos_ring: VecDeque<(u64, u16)> = VecDeque::with_capacity(qlen);
    let mut hits: VecDeque<SearchMatch> = VecDeque::new();
    let mut truncated = false;
    let mut j = 0usize;
    let mut cur = head_idx;

    while let Some(row) = grid.line(cur) {
        let used = row.logical_len();
        let abs = first_abs + (cur as u64);
        for (c, cell) in row.cells[..used].iter().enumerate() {
            if (cell.cp_flags & FLAG_WIDE_TRAIL) != 0 {
                continue;
            }
            let cp = cell.codepoint();
            let b = if cp < 128 {
                let raw = cp as u8;
                if case_sensitive {
                    raw
                } else {
                    raw.to_ascii_lowercase()
                }
            } else {
                0xFF
            };

            while j > 0 && b != q_bytes[j] {
                j = lps[j - 1];
            }
            while pos_ring.len() > j {
                pos_ring.pop_front();
            }
            if b == q_bytes[j] {
                j += 1;
                pos_ring.push_back((abs, c as u16));
                if j == qlen {
                    if let (Some(&(abs0, col0)), Some(&(abs1, col1))) =
                        (pos_ring.front(), pos_ring.back())
                    {
                        let end_col = col1.saturating_add(1);
                        let mlen = if abs0 == abs1 {
                            end_col.saturating_sub(col0)
                        } else {
                            (grid.cols() as u16).saturating_sub(col0).max(1)
                        };
                        if max_keep == 0 {
                            truncated = true;
                        } else {
                            if hits.len() >= max_keep {
                                hits.pop_front();
                                truncated = true;
                            }
                            hits.push_back(SearchMatch {
                                abs_line: abs0,
                                col: col0,
                                end_abs_line: abs1,
                                end_col,
                                len: mlen,
                            });
                        }
                    }
                    // Non-overlapping matches: reset automaton & position ring cleanly.
                    j = 0;
                    pos_ring.clear();
                }
            } else {
                pos_ring.clear();
            }
        }

        if !row.wrapped {
            break;
        }
        cur += 1;
    }

    (hits, truncated)
}

/// Streams a soft-wrapped Unicode paragraph in strict O(N) time (KMP) and bounded O(qlen + max_keep) memory.
fn search_wrapped_unicode_bounded(
    grid: &ScreenGrid,
    head_idx: usize,
    first_abs: u64,
    q_chars: &[char],
    lps: &[usize],
    case_sensitive: bool,
    max_keep: usize,
) -> (VecDeque<SearchMatch>, bool) {
    let qlen = q_chars.len();
    let mut pos_ring: VecDeque<(u64, u16, u16)> = VecDeque::with_capacity(qlen);
    let mut hits: VecDeque<SearchMatch> = VecDeque::new();
    let mut truncated = false;
    let mut j = 0usize;
    let mut cur = head_idx;

    while let Some(row) = grid.line(cur) {
        let used = row.logical_len();
        let abs = first_abs + (cur as u64);
        for (c, cell) in row.cells[..used].iter().enumerate() {
            if (cell.cp_flags & FLAG_WIDE_TRAIL) != 0 {
                continue;
            }
            let span = if (cell.cp_flags & FLAG_WIDE_LEAD) != 0 {
                2u16
            } else {
                1u16
            };
            let Some(ch) = char::from_u32(cell.codepoint()) else {
                continue;
            };
            let mut feed_ch = |sym: char| {
                while j > 0 && sym != q_chars[j] {
                    j = lps[j - 1];
                }
                while pos_ring.len() > j {
                    pos_ring.pop_front();
                }
                if sym == q_chars[j] {
                    j += 1;
                    pos_ring.push_back((abs, c as u16, span));
                    if j == qlen {
                        if let (
                            Some(&(abs_start, start_col, _)),
                            Some(&(abs_end, end_col_start, end_span)),
                        ) = (pos_ring.front(), pos_ring.back())
                        {
                            let end_col = end_col_start.saturating_add(end_span);
                            let match_len = if abs_start == abs_end {
                                end_col.saturating_sub(start_col)
                            } else {
                                (grid.cols() as u16).saturating_sub(start_col).max(1)
                            };
                            if max_keep == 0 {
                                truncated = true;
                            } else {
                                if hits.len() >= max_keep {
                                    hits.pop_front();
                                    truncated = true;
                                }
                                hits.push_back(SearchMatch {
                                    abs_line: abs_start,
                                    col: start_col,
                                    end_abs_line: abs_end,
                                    end_col,
                                    len: match_len,
                                });
                            }
                        }
                        j = 0;
                        pos_ring.clear();
                    }
                } else {
                    pos_ring.clear();
                }
            };
            if case_sensitive {
                feed_ch(ch);
            } else {
                for lc in ch.to_lowercase() {
                    feed_ch(lc);
                }
            }
        }

        if !row.wrapped {
            break;
        }
        cur += 1;
    }

    (hits, truncated)
}
