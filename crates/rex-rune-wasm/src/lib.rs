#![deny(unsafe_code)]
//! Zero-copy `wasm32-unknown-unknown` (+simd128) WebAssembly ABI for `rex-rune-core`.
//!
//! Enforces strict `MAX_IO_BYTES` allocation checks (returning null on oversized requests)
//! and per-terminal cell caps, keeping zero `unsafe { ... }` blocks across the workspace.

use std::cell::RefCell;

use rex_rune_core::copy_mode::CopyModeAction;
use rex_rune_core::fuzzy::fuzzy_score;
use rex_rune_core::vt::{events_to_json, SelectionMode, Terminal};

pub const MAX_IO_BYTES: usize = 8 * 1024 * 1024;

struct State {
    terms: Vec<Option<Terminal>>,
    io_buf: Vec<u8>,
    out_buf: Vec<u8>,
}

impl State {
    fn new() -> Self {
        Self {
            terms: Vec::with_capacity(16),
            io_buf: vec![0u8; 65_536],
            out_buf: vec![0u8; 65_536],
        }
    }

    fn get(&self, handle: u32) -> Option<&Terminal> {
        self.terms.get(handle as usize)?.as_ref()
    }

    fn get_mut(&mut self, handle: u32) -> Option<&mut Terminal> {
        self.terms.get_mut(handle as usize)?.as_mut()
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::new());
}

/// Returns `MAX_IO_BYTES` so JS bridges validate input sizes before writing linear memory.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn io_max_bytes() -> usize {
    MAX_IO_BYTES
}

/// Ensures the shared input scratch buffer holds `min_cap` bytes and returns its pointer,
/// or `null` if `min_cap > MAX_IO_BYTES` (fail-closed ABI contract).
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn io_buf_ptr(min_cap: usize) -> *mut u8 {
    if min_cap > MAX_IO_BYTES {
        return std::ptr::null_mut();
    }
    let cap = min_cap.max(1024);
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.io_buf.len() < cap {
            st.io_buf.resize(cap, 0);
        }
        st.io_buf.as_mut_ptr()
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn out_buf_ptr() -> *const u8 {
    STATE.with(|s| s.borrow().out_buf.as_ptr())
}

fn write_out(st: &mut State, text: &str) -> usize {
    let mut n = text.len().min(MAX_IO_BYTES);
    while n > 0 && !text.is_char_boundary(n) {
        n -= 1;
    }
    if st.out_buf.len() < n {
        st.out_buf.resize(n, 0);
    }
    st.out_buf[..n].copy_from_slice(&text.as_bytes()[..n]);
    n
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_new(cols: u32, rows: u32, max_scrollback: u32) -> u32 {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let term = Terminal::new(cols as usize, rows as usize, max_scrollback as usize);
        if let Some(slot) = st.terms.iter().position(Option::is_none) {
            st.terms[slot] = Some(term);
            slot as u32
        } else {
            let id = st.terms.len() as u32;
            st.terms.push(Some(term));
            id
        }
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_free(handle: u32) {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if let Some(slot) = st.terms.get_mut(handle as usize) {
            *slot = None;
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_resize(handle: u32, cols: u32, rows: u32) {
    STATE.with(|s| {
        if let Some(term) = s.borrow_mut().get_mut(handle) {
            term.resize(cols as usize, rows as usize);
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_reset(handle: u32) {
    STATE.with(|s| {
        if let Some(term) = s.borrow_mut().get_mut(handle) {
            term.reset();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_clear_scrollback(handle: u32) {
    STATE.with(|s| {
        if let Some(term) = s.borrow_mut().get_mut(handle) {
            term.clear_scrollback();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_feed_io(handle: u32, len: usize) -> u32 {
    if len == 0 || len > MAX_IO_BYTES {
        return 0;
    }
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if len > st.io_buf.len() {
            return 0;
        }
        let State { terms, io_buf, .. } = &mut *st;
        let Some(Some(term)) = terms.get_mut(handle as usize) else {
            return 0;
        };
        term.feed(&io_buf[..len])
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_prepare_render(handle: u32) -> u32 {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.get_mut(handle)
            .map(|t| t.prepare_render() as u32)
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_cells_ptr(handle: u32) -> *const u32 {
    STATE.with(|s| {
        let st = s.borrow();
        st.get(handle)
            .map(|t| t.visible_cells().as_ptr().cast::<u32>())
            .unwrap_or(std::ptr::null())
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_cells_u32_len(handle: u32) -> u32 {
    STATE.with(|s| {
        let st = s.borrow();
        st.get(handle)
            .map(|t| (t.visible_cells().len() * 4) as u32)
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_non_ascii_ptr(handle: u32) -> *const u32 {
    STATE.with(|s| {
        let st = s.borrow();
        st.get(handle)
            .map(|t| t.non_ascii().as_ptr())
            .unwrap_or(std::ptr::null())
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_non_ascii_len(handle: u32) -> u32 {
    STATE.with(|s| {
        let st = s.borrow();
        st.get(handle)
            .map(|t| t.non_ascii().len() as u32)
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_set_glyph_slot(handle: u32, cell_idx: u32, slot: u32) {
    STATE.with(|s| {
        if let Some(term) = s.borrow_mut().get_mut(handle) {
            if let Some(cell) = term.visible_cells_mut().get_mut(cell_idx as usize) {
                cell.set_glyph_slot(slot as u16);
            }
        }
    });
}

/// Returns packed cursor coordinates `x | (y << 16)`.
/// If the copy-mode cursor is scrolled off-screen, `y` is encoded as `0xFFFF` (never clamped to 0!).
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_cursor_xy(handle: u32) -> u32 {
    STATE.with(|s| {
        let st = s.borrow();
        let Some(t) = st.get(handle) else {
            return 0xFFFF_0000;
        };
        if t.copy_mode().active {
            let top = t.viewport_top_abs();
            let bot = top.saturating_add(t.rows() as u64);
            let cur = t.copy_mode().cursor_abs;
            let cx = t.copy_mode().cursor_col as u32;
            if cur < top || cur >= bot {
                (cx & 0xFFFF) | 0xFFFF_0000
            } else {
                let cy = (cur - top) as u32;
                (cx & 0xFFFF) | ((cy & 0xFFFF) << 16)
            }
        } else {
            let cx = t.cursor_x() as u32;
            let cy = t.cursor_y() as u32;
            (cx & 0xFFFF) | ((cy & 0xFFFF) << 16)
        }
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_modes_packed(handle: u32) -> u32 {
    STATE.with(|s| {
        let st = s.borrow();
        let Some(t) = st.get(handle) else {
            return 0;
        };
        let copy_active = u32::from(t.copy_mode().active);
        let copy_vis = t.copy_mode().visual as u32;
        (t.modes() & 0xFFFF)
            | (((t.cursor_style() as u32) & 0xF) << 16)
            | (copy_active << 20)
            | ((copy_vis & 0x3) << 21)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_scroll_lines(handle: u32, delta: i32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.scroll_lines(delta);
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_scroll_to_bottom(handle: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.scroll_to_bottom();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_scrollback_len(handle: u32) -> u32 {
    STATE.with(|s| {
        s.borrow()
            .get(handle)
            .map(|t| t.scrollback_len() as u32)
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_viewport_offset(handle: u32) -> u32 {
    STATE.with(|s| {
        s.borrow()
            .get(handle)
            .map(|t| t.viewport_offset() as u32)
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_search_io(handle: u32, query_len: usize, case_sensitive: u32) -> u32 {
    if query_len > MAX_IO_BYTES {
        return 0;
    }
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if query_len > st.io_buf.len() {
            return 0;
        }
        let State { terms, io_buf, .. } = &mut *st;
        let Some(Some(term)) = terms.get_mut(handle as usize) else {
            return 0;
        };
        let Ok(query) = std::str::from_utf8(&io_buf[..query_len]) else {
            return 0;
        };
        term.search(query, case_sensitive != 0) as u32
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_search_clear(handle: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.clear_search();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_search_step(handle: u32, forward: u32) -> i32 {
    STATE.with(|s| {
        s.borrow_mut()
            .get_mut(handle)
            .and_then(|t| t.search_step(forward != 0))
            .map(|i| i as i32)
            .unwrap_or(-1)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_search_current(handle: u32) -> i32 {
    STATE.with(|s| {
        s.borrow()
            .get(handle)
            .and_then(Terminal::search_current)
            .map(|i| i as i32)
            .unwrap_or(-1)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_search_truncated(handle: u32) -> u32 {
    STATE.with(|s| {
        s.borrow()
            .get(handle)
            .map(|t| u32::from(t.search_truncated()))
            .unwrap_or(0)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_jump_prompt(handle: u32, older: u32) -> i32 {
    STATE.with(|s| {
        s.borrow_mut()
            .get_mut(handle)
            .and_then(|t| t.jump_prompt(older != 0))
            .map(|ln| ln as i32)
            .unwrap_or(-1)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_select_set(handle: u32, r0: u32, c0: u32, r1: u32, c1: u32, mode: u32) {
    let sm = match mode {
        1 => SelectionMode::Line,
        2 => SelectionMode::Block,
        _ => SelectionMode::Normal,
    };
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.set_selection(r0 as usize, c0 as usize, r1 as usize, c1 as usize, sm);
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_select_clear(handle: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.clear_selection();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_selected_text(handle: u32) -> usize {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let text = st
            .get(handle)
            .map(Terminal::selected_text)
            .unwrap_or_default();
        write_out(&mut st, &text)
    })
}

/// The low 16 bits hold the repeat count, followed by the pending g/y prefix.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_pending(handle: u32) -> u32 {
    STATE.with(|s| {
        let st = s.borrow();
        let Some(t) = st.get(handle) else {
            return 0;
        };
        let mode = t.copy_mode();
        mode.count as u32 | (u32::from(mode.pending_g) << 16) | (u32::from(mode.pending_y) << 17)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_enter(handle: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.enter_copy_mode();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_exit(handle: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.exit_copy_mode();
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_set_search_dir(handle: u32, forward: u32) {
    STATE.with(|s| {
        if let Some(t) = s.borrow_mut().get_mut(handle) {
            t.set_copy_search_direction(forward != 0);
        }
    });
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_key_io(handle: u32, key_len: usize, ctrl: u32) -> u32 {
    if key_len == 0 || key_len > MAX_IO_BYTES {
        return 0;
    }
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if key_len > st.io_buf.len() {
            return 0;
        }
        let State { terms, io_buf, .. } = &mut *st;
        let Some(Some(term)) = terms.get_mut(handle as usize) else {
            return 0;
        };
        let Ok(key) = std::str::from_utf8(&io_buf[..key_len]) else {
            return 0;
        };
        match term.handle_copy_mode_key(key, ctrl != 0) {
            CopyModeAction::None => 0,
            CopyModeAction::Moved => 1,
            CopyModeAction::VisualChanged => 2,
            CopyModeAction::Yank => 3,
            CopyModeAction::OpenSearchForward => 4,
            CopyModeAction::OpenSearchBackward => 5,
            CopyModeAction::SearchNext(_) => 6,
            CopyModeAction::Exited => 7,
        }
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_copy_mode_take_yank(handle: u32) -> usize {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let text = st
            .get_mut(handle)
            .map(Terminal::take_copy_yank)
            .unwrap_or_default();
        write_out(&mut st, &text)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_drain_events_json(handle: u32) -> usize {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let json = st
            .get_mut(handle)
            .map(|t| {
                let evs = t.drain_events();
                if evs.is_empty() {
                    String::new()
                } else {
                    events_to_json(&evs)
                }
            })
            .unwrap_or_default();
        if json.is_empty() {
            return 0;
        }
        write_out(&mut st, &json)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn term_hyperlink_at(handle: u32, row: u32, col: u32) -> usize {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let url = st
            .get(handle)
            .and_then(|t| t.hyperlink_at(row as usize, col as usize))
            .map(str::to_string)
            .unwrap_or_default();
        if url.is_empty() {
            return 0;
        }
        write_out(&mut st, &url)
    })
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn fuzzy_score_io(needle_len: usize, hay_len: usize) -> i32 {
    let Some(total) = needle_len.checked_add(hay_len) else {
        return i32::MIN;
    };
    if total > MAX_IO_BYTES {
        return i32::MIN;
    }
    STATE.with(|s| {
        let st = s.borrow();
        if total > st.io_buf.len() {
            return i32::MIN;
        }
        let Ok(needle) = std::str::from_utf8(&st.io_buf[..needle_len]) else {
            return i32::MIN;
        };
        let Ok(hay) = std::str::from_utf8(&st.io_buf[needle_len..total]) else {
            return i32::MIN;
        };
        fuzzy_score(needle, hay).unwrap_or(i32::MIN)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_io_request_fails_closed_with_null() {
        assert!(io_buf_ptr(MAX_IO_BYTES + 1).is_null());
        assert!(!io_buf_ptr(4096).is_null());
        assert_eq!(io_max_bytes(), MAX_IO_BYTES);
        // Direct exported op with oversized len MUST fail closed without processing scratch bytes.
        let h = term_new(20, 4, 100);
        assert_eq!(term_feed_io(h, MAX_IO_BYTES + 1), 0);
        assert_eq!(term_search_io(h, MAX_IO_BYTES + 1, 0), 0);
        assert_eq!(term_copy_mode_key_io(h, MAX_IO_BYTES + 1, 0), 0);
        assert_eq!(fuzzy_score_io(MAX_IO_BYTES, 1), i32::MIN);
        term_free(h);
    }

    #[test]
    fn offscreen_copy_cursor_encodes_ffff_never_row_zero() {
        let h = term_new(20, 4, 100);
        let p = io_buf_ptr(256);
        assert!(!p.is_null());
        // Feed 15 lines through STATE directly via core API wrapper
        STATE.with(|s| {
            let mut st = s.borrow_mut();
            let t = st.get_mut(h);
            assert!(t.is_some());
            if let Some(term) = t {
                for i in 0..15 {
                    term.feed(format!("line {i}\r\n").as_bytes());
                }
            }
        });
        term_copy_mode_enter(h);
        // Move copy cursor to top line (gg) then scroll viewport back down to bottom
        STATE.with(|s| {
            let mut st = s.borrow_mut();
            if let Some(term) = st.get_mut(h) {
                term.handle_copy_mode_key("g", false);
                term.handle_copy_mode_key("g", false);
                term.scroll_to_bottom();
            }
        });
        let xy = term_cursor_xy(h);
        assert_eq!(xy >> 16, 0xFFFF);
        term_free(h);
    }
}
