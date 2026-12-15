//! High-throughput, `#![forbid(unsafe_code)]` VT500/XTerm terminal state machine,
//! bounded-memory zero-allocation ring-buffer scrollback, reflow resize, and GPU projection.

use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use crate::cell::{
    char_display_width, color_256, color_ansi16, color_rgb, Cell, Pen, COLOR_DEFAULT, FLAG_BOLD,
    FLAG_DIM, FLAG_INVERSE, FLAG_ITALIC, FLAG_MATCH, FLAG_MATCH_CURRENT, FLAG_SELECTED,
    FLAG_STRIKE, FLAG_UNDERLINE, FLAG_WIDE_LEAD, FLAG_WIDE_TRAIL, GLYPH_STYLE_MASK,
    OVERLAY_FLAGS_MASK,
};
use crate::copy_mode::{CopyModeAction, CopyModeState};
use crate::search::{search_terminal, SearchMatch};

/// Event bitmask returned from `Terminal::feed`.
pub const EV_DIRTY: u32 = 1 << 0;
pub const EV_TITLE: u32 = 1 << 1;
pub const EV_CWD: u32 = 1 << 2;
pub const EV_BELL: u32 = 1 << 3;
pub const EV_OSC_7501: u32 = 1 << 4;
pub const EV_OSC_9_4: u32 = 1 << 5;
pub const EV_OSC_133: u32 = 1 << 6;
pub const EV_MODES: u32 = 1 << 7;
pub const EV_SYNC_ACTIVE: u32 = 1 << 8;
pub const EV_OSC_7577: u32 = 1 << 9;

/// DEC private mode flags packed into `Terminal::modes`.
pub const MODE_CURSOR_VISIBLE: u32 = 1 << 0;
pub const MODE_APP_CURSOR: u32 = 1 << 1;
pub const MODE_ALT_SCREEN: u32 = 1 << 2;
pub const MODE_BRACKETED_PASTE: u32 = 1 << 3;
pub const MODE_MOUSE_X10: u32 = 1 << 4;
pub const MODE_MOUSE_BUTTON: u32 = 1 << 5;
pub const MODE_MOUSE_ANY: u32 = 1 << 6;
pub const MODE_MOUSE_SGR: u32 = 1 << 7;
pub const MODE_FOCUS_EVENTS: u32 = 1 << 8;
pub const MODE_SYNC_OUTPUT: u32 = 1 << 9;
pub const MODE_AUTOWRAP: u32 = 1 << 10;
pub const MODE_ORIGIN: u32 = 1 << 11;
pub const MODE_CURSOR_STEADY: u32 = 1 << 12;

pub const DEFAULT_MODES: u32 = MODE_CURSOR_VISIBLE | MODE_AUTOWRAP;

const MAX_CSI_PARAMS: usize = 32;
const MAX_OSC_BYTES: usize = 16_384;
const MAX_HYPERLINKS: usize = 4_096;
/// Hard aggregate byte cap for interned OSC 8 hyperlink URIs (2 MiB total; 2 KiB per URI).
const MAX_HYPERLINK_BYTES: usize = 2 * 1024 * 1024;
const MAX_HYPERLINK_URI_BYTES: usize = 2_048;
const MAX_EVENTS_QUEUE: usize = 256;
/// Hard per-terminal cell budget (~256 MiB max for 16-byte cells, supporting 100k lines at 160 cols).
pub const MAX_CELLS_PER_TERMINAL: usize = 16_000_000;
const MAX_SCROLLBACK_HARD: usize = 100_000;

#[derive(Clone, Debug)]
pub struct Row {
    pub cells: Vec<Cell>,
    /// Sparse per-column OSC 8 hyperlink IDs (`None` when row has no hyperlinks -> 0 extra heap bytes!).
    pub links: Option<Box<Vec<u32>>>,
    pub used_cols: u16,
    pub has_non_ascii: bool,
    pub wrapped: bool,
    /// True ONLY when `wrapped == true` and a width-2 character wrapped early from the last column,
    /// unambiguously distinguishing padding at `cols - 1` from a typed space (even with styled bg!).
    pub early_wrap_pad: bool,
    pub prompt_mark: bool,
}

impl Row {
    pub fn blank(cols: usize, bg: u32) -> Self {
        Self {
            cells: vec![Cell::blank_with_bg(bg); cols],
            links: None,
            used_cols: 0,
            has_non_ascii: false,
            wrapped: false,
            early_wrap_pad: false,
            prompt_mark: false,
        }
    }

    /// Logical content length of this row for reflow, selection, and search:
    /// preserves typed spaces on wrapped rows while excluding explicit wide early-wrap padding!
    #[inline]
    pub fn logical_len(&self) -> usize {
        if self.wrapped {
            let full = self.cells.len();
            if self.early_wrap_pad {
                full.saturating_sub(1)
            } else {
                full
            }
        } else {
            (self.used_cols as usize).min(self.cells.len())
        }
    }

    #[inline]
    pub fn link_at(&self, col: usize) -> u32 {
        self.links
            .as_deref()
            .and_then(|v| v.get(col).copied())
            .unwrap_or(0)
    }

    #[inline]
    pub fn set_link(&mut self, col: usize, id: u32) {
        if col >= self.cells.len() {
            return;
        }
        if id != 0 {
            let len = self.cells.len();
            let v = self.links.get_or_insert_with(|| Box::new(vec![0; len]));
            if v.len() != len {
                v.resize(len, 0);
            }
            v[col] = id;
        } else if let Some(v) = self.links.as_deref_mut() {
            if col < v.len() {
                v[col] = 0;
            }
        }
    }

    #[inline]
    pub fn fill_links(&mut self, start: usize, end: usize, id: u32) {
        let end = end.min(self.cells.len());
        if start >= end {
            return;
        }
        if id != 0 {
            let len = self.cells.len();
            let v = self.links.get_or_insert_with(|| Box::new(vec![0; len]));
            if v.len() != len {
                v.resize(len, 0);
            }
            v[start..end].fill(id);
        } else if let Some(v) = self.links.as_deref_mut() {
            let e = end.min(v.len());
            if start < e {
                v[start..e].fill(0);
            }
        }
    }

    #[inline]
    pub fn clear(&mut self, cols: usize, bg: u32) {
        self.links = None;
        if self.cells.len() != cols {
            self.cells.resize(cols, Cell::blank_with_bg(bg));
            self.cells.fill(Cell::blank_with_bg(bg));
        } else if bg == COLOR_DEFAULT && self.used_cols == 0 && !self.has_non_ascii {
            // Fast no-op if already blank with default background.
            if self.cells.first().is_none_or(|c| c.bg == COLOR_DEFAULT) {
                self.wrapped = false;
                self.early_wrap_pad = false;
                self.prompt_mark = false;
                return;
            }
            self.cells.fill(Cell::blank_with_bg(bg));
        } else {
            self.cells.fill(Cell::blank_with_bg(bg));
        }
        self.used_cols = 0;
        self.has_non_ascii = false;
        self.wrapped = false;
        self.early_wrap_pad = false;
        self.prompt_mark = false;
    }

    #[inline]
    pub fn mark_used(&mut self, end_col: usize) {
        let e = end_col.min(self.cells.len()) as u16;
        if e > self.used_cols {
            self.used_cols = e;
        }
    }

    /// Recomputes `used_cols` and `has_non_ascii` accurately after edits/erases.
    pub fn recompute_meta(&mut self) {
        let mut last = 0usize;
        let mut non_ascii = false;
        for (i, c) in self.cells.iter().enumerate() {
            let cp = c.codepoint();
            if cp >= 128 {
                non_ascii = true;
            }
            if cp != b' ' as u32 || c.bg != COLOR_DEFAULT || c.flags() != 0 {
                last = i + 1;
            }
        }
        self.used_cols = last as u16;
        self.has_non_ascii = non_ascii;
    }

    /// Repairs orphaned wide-character halves bordering `[start..end)` before mutating that range.
    #[inline]
    pub fn repair_wide_boundaries(&mut self, start: usize, end: usize, bg: u32) {
        let len = self.cells.len();
        if start < len && (self.cells[start].cp_flags & FLAG_WIDE_TRAIL) != 0 && start > 0 {
            self.cells[start - 1] = Cell::blank_with_bg(bg);
            self.set_link(start - 1, 0);
        }
        if end > 0 && end <= len {
            let last = end - 1;
            if (self.cells[last].cp_flags & FLAG_WIDE_LEAD) != 0 && end < len {
                self.cells[end] = Cell::blank_with_bg(bg);
                self.set_link(end, 0);
            }
        }
    }
}

/// Fixed-capacity zero-allocation circular scrollback + live screen grid.
#[derive(Clone, Debug)]
pub struct ScreenGrid {
    cols: usize,
    rows: usize,
    configured_max_scrollback: usize,
    max_scrollback: usize,
    ring: Vec<Row>,
    head: usize,
    scrollback_len: usize,
    total_evicted: u64,
}

impl ScreenGrid {
    pub fn new(cols: usize, rows: usize, max_scrollback: usize) -> Self {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let configured = max_scrollback.min(MAX_SCROLLBACK_HARD);
        let budget_lines = (MAX_CELLS_PER_TERMINAL / cols).saturating_sub(rows);
        let capped_sb = configured.min(budget_lines);
        let mut ring = Vec::with_capacity(rows);
        for _ in 0..rows {
            ring.push(Row::blank(cols, COLOR_DEFAULT));
        }
        Self {
            cols,
            rows,
            configured_max_scrollback: configured,
            max_scrollback: capped_sb,
            ring,
            head: 0,
            scrollback_len: 0,
            total_evicted: 0,
        }
    }

    #[inline]
    pub fn cols(&self) -> usize {
        self.cols
    }

    #[inline]
    pub fn rows(&self) -> usize {
        self.rows
    }

    #[inline]
    pub fn scrollback_len(&self) -> usize {
        self.scrollback_len
    }

    #[inline]
    pub fn total_lines(&self) -> usize {
        self.scrollback_len + self.rows
    }

    #[inline]
    pub fn total_evicted(&self) -> u64 {
        self.total_evicted
    }

    #[inline]
    pub fn first_abs_line(&self) -> u64 {
        self.total_evicted
    }

    #[inline]
    pub fn screen_row_abs(&self, screen_row: usize) -> u64 {
        self.total_evicted + (self.scrollback_len as u64) + (screen_row as u64)
    }

    #[inline]
    pub fn line(&self, idx: usize) -> Option<&Row> {
        if idx >= self.total_lines() {
            return None;
        }
        let slot = (self.head + idx) % self.ring.len();
        self.ring.get(slot)
    }

    #[inline]
    pub fn line_by_abs(&self, abs_line: u64) -> Option<&Row> {
        let rel = usize::try_from(abs_line.checked_sub(self.total_evicted)?).ok()?;
        self.line(rel)
    }

    #[inline]
    fn screen_slot(&self, screen_row: usize) -> usize {
        (self.head + self.scrollback_len + screen_row) % self.ring.len()
    }

    #[inline]
    pub fn screen_row(&self, r: usize) -> &Row {
        let slot = self.screen_slot(r.min(self.rows - 1));
        &self.ring[slot]
    }

    #[inline]
    pub fn screen_row_mut(&mut self, r: usize) -> &mut Row {
        let slot = self.screen_slot(r.min(self.rows - 1));
        &mut self.ring[slot]
    }

    /// Scrolls the full screen up by 1 line in O(cols) with ZERO heap allocations once warm.
    /// Returns `true` if a line was added into scrollback history.
    #[inline]
    pub fn scroll_up_full(&mut self, bg: u32) -> bool {
        let max_cap = self.max_scrollback.saturating_add(self.rows);
        if self.ring.len() < max_cap {
            let write_idx = self.scrollback_len + self.rows;
            if self.head == 0 && write_idx == self.ring.len() {
                self.ring.push(Row::blank(self.cols, bg));
                self.scrollback_len += 1;
                return true;
            }
        }

        if self.max_scrollback == 0 {
            let recycled = self.head;
            self.head = (self.head + 1) % self.ring.len();
            self.ring[recycled].clear(self.cols, bg);
            self.total_evicted = self.total_evicted.saturating_add(1);
            return false;
        }

        if self.scrollback_len < self.max_scrollback {
            let new_slot = (self.head + self.scrollback_len + self.rows) % self.ring.len();
            self.ring[new_slot].clear(self.cols, bg);
            self.scrollback_len += 1;
            true
        } else {
            let recycled = self.head;
            self.head = (self.head + 1) % self.ring.len();
            self.ring[recycled].clear(self.cols, bg);
            self.total_evicted = self.total_evicted.saturating_add(1);
            true
        }
    }

    /// Scrolls `[top..=bottom]` up by `count` lines.
    ///
    /// Safe for ALL `(top, bottom, count)` combinations (including `top == 0, shift == bottom + 1`)
    /// with zero integer underflow and zero `Row::clone()` heap allocations.
    /// Returns the number of lines pushed into scrollback history.
    pub fn scroll_region_up(
        &mut self,
        top: usize,
        bottom: usize,
        count: usize,
        bg: u32,
        push_scrollback: bool,
    ) -> usize {
        if count == 0 || top > bottom || bottom >= self.rows {
            return 0;
        }
        let region_h = bottom - top + 1;
        let shift = count.min(region_h);

        if push_scrollback && top == 0 && bottom + 1 == self.rows {
            let mut pushed = 0usize;
            for _ in 0..shift {
                if self.scroll_up_full(bg) {
                    pushed += 1;
                }
            }
            return pushed;
        }

        // Half-open bound `top..(bottom + 1 - shift)` never underflows even when `shift == region_h`!
        let keep_end = bottom + 1 - shift;
        for r in top..keep_end {
            let dst = self.screen_slot(r);
            let src = self.screen_slot(r + shift);
            if dst != src {
                self.ring.swap(dst, src);
            }
        }
        for r in keep_end..=bottom {
            let slot = self.screen_slot(r);
            self.ring[slot].clear(self.cols, bg);
        }
        0
    }

    /// Scrolls `[top..=bottom]` down by `count` lines with zero `Row::clone()` allocations.
    pub fn scroll_region_down(&mut self, top: usize, bottom: usize, count: usize, bg: u32) {
        if count == 0 || top > bottom || bottom >= self.rows {
            return;
        }
        let region_h = bottom - top + 1;
        let shift = count.min(region_h);
        let move_start = top + shift;
        for r in (move_start..=bottom).rev() {
            let dst = self.screen_slot(r);
            let src = self.screen_slot(r - shift);
            if dst != src {
                self.ring.swap(dst, src);
            }
        }
        for r in top..move_start {
            let slot = self.screen_slot(r);
            self.ring[slot].clear(self.cols, bg);
        }
    }

    pub fn clear_screen(&mut self, bg: u32) {
        for r in 0..self.rows {
            let slot = self.screen_slot(r);
            self.ring[slot].clear(self.cols, bg);
        }
    }

    pub fn clear_scrollback(&mut self) {
        if self.scrollback_len == 0 {
            return;
        }
        let mut live = Vec::with_capacity(self.rows);
        for r in 0..self.rows {
            let slot = self.screen_slot(r);
            live.push(std::mem::replace(
                &mut self.ring[slot],
                Row::blank(self.cols, COLOR_DEFAULT),
            ));
        }
        self.total_evicted = self
            .total_evicted
            .saturating_add(self.scrollback_len as u64);
        self.ring = live;
        self.head = 0;
        self.scrollback_len = 0;
    }

    /// Resizes the grid, streaming source rows incrementally into bounded `new_lines`
    /// without retaining consumed source rows or materializing entire wrapped paragraphs,
    /// restoring configured scrollback allowance when geometry permits, preserving logical
    /// cursor insertion position (`pending_wrap`), and returning `(cx, cy, pending_wrap)`.
    pub fn resize_with_cursor(
        &mut self,
        new_cols: usize,
        new_rows: usize,
        cursor_x: usize,
        cursor_y: usize,
        pending_wrap: bool,
    ) -> (usize, usize, bool) {
        let new_cols = new_cols.max(1);
        let new_rows = new_rows.max(1);
        if new_cols == self.cols && new_rows == self.rows {
            return (
                cursor_x.min(new_cols - 1),
                cursor_y.min(new_rows - 1),
                pending_wrap,
            );
        }

        // Recompute scrollback cap from configured allowance up to the new geometry's memory budget.
        if self.configured_max_scrollback > 0 {
            let budget = (MAX_CELLS_PER_TERMINAL / new_cols).saturating_sub(new_rows);
            self.max_scrollback = self.configured_max_scrollback.min(budget);
        } else {
            self.max_scrollback = 0;
        }
        let max_total = self.max_scrollback.saturating_add(new_rows).max(new_rows);

        // Move retained rows into a FIFO queue (0 cloning) and drop `self.ring` immediately.
        let total = self.total_lines();
        let mut cursor_linear = self.scrollback_len + cursor_y.min(self.rows - 1);
        let mut old_lines: VecDeque<Row> = VecDeque::with_capacity(total);
        for idx in 0..total {
            let slot = (self.head + idx) % self.ring.len();
            old_lines.push_back(std::mem::replace(
                &mut self.ring[slot],
                Row::blank(1, COLOR_DEFAULT),
            ));
        }
        self.ring = Vec::new();

        // Trim blank bottom rows BELOW the cursor so shrinking height does not push
        // active prompt content into scrollback unnecessarily.
        let mut last_meaningful = cursor_linear;
        for (i, r) in old_lines.iter().enumerate() {
            if r.used_cols > 0 || r.wrapped {
                last_meaningful = last_meaningful.max(i);
            }
        }
        while old_lines.len() > (last_meaningful + 1) {
            old_lines.pop_back();
        }

        // Pre-trim oldest paragraphs guaranteed to be evicted under `max_total` BEFORE allocating
        // destination rows! Every paragraph of `para_cells` cells emits AT LEAST
        // `para_cells.div_ceil(new_cols).max(1)` destination rows (exact lower bound even for
        // mixed wrapped + unwrapped content, S4-R5-P1-01!). Dropping older paragraphs up front
        // guarantees `old_cells + new_cells <= MAX_CELLS_PER_TERMINAL` across ALL content mixes!
        if old_lines.len() > 1 {
            let mut keep_from = 0usize;
            let mut est_dest_rows = 0usize;
            let mut cur_para_cells = 0usize;
            let mut scan = old_lines.len();
            while scan > 0 {
                scan -= 1;
                cur_para_cells = cur_para_cells.saturating_add(old_lines[scan].logical_len());
                let starts_para = scan == 0 || !old_lines[scan - 1].wrapped;
                if starts_para {
                    let para_rows = cur_para_cells.div_ceil(new_cols).max(1);
                    est_dest_rows = est_dest_rows.saturating_add(para_rows);
                    cur_para_cells = 0;
                    if est_dest_rows >= max_total && scan > 0 {
                        keep_from = scan;
                        break;
                    }
                }
            }
            if keep_from > 0 {
                for _ in 0..keep_from {
                    old_lines.pop_front();
                }
                self.total_evicted = self.total_evicted.saturating_add(keep_from as u64);
                cursor_linear = cursor_linear.saturating_sub(keep_from);
            }
        }

        // Bounded deque ensures destination rows NEVER exceed `max_total`.
        let mut new_lines: VecDeque<Row> =
            VecDeque::with_capacity(old_lines.len().min(max_total).max(new_rows));
        let mut emitted_total = 0u64;
        let mut dropped_total = 0u64;
        let mut new_cursor_abs = 0u64;
        let mut new_cursor_x = cursor_x.min(new_cols - 1);
        let mut new_pending_wrap = false;

        let push_bounded =
            |deque: &mut VecDeque<Row>, row: Row, emitted: &mut u64, dropped: &mut u64| -> u64 {
                if deque.len() >= max_total {
                    deque.pop_front();
                    *dropped = dropped.saturating_add(1);
                }
                let abs = *emitted;
                *emitted = emitted.saturating_add(1);
                deque.push_back(row);
                abs
            };

        if new_cols == self.cols {
            let mut idx = 0usize;
            while let Some(row) = old_lines.pop_front() {
                let abs = push_bounded(&mut new_lines, row, &mut emitted_total, &mut dropped_total);
                if idx == cursor_linear {
                    new_cursor_abs = abs;
                    new_cursor_x = cursor_x.min(new_cols - 1);
                    new_pending_wrap = pending_wrap;
                }
                idx += 1;
            }
            drop(old_lines);
        } else {
            // Two-phase compact intermediate reflow (S4-R7-P1-01):
            // Phase 1 streams cell-by-cell from `old_lines.pop_front()` into a single reusable
            // `out_cells` scratch buffer and stores each emitted row compactly (exact `used_cols`
            // cells, ZERO trailing blank padding). Because every stored cell came from an already
            // consumed/dropped source cell, `remaining_old_cells + compact_new_cells <= initial_old_cells
            // <= MAX_CELLS_PER_TERMINAL` holds mathematically for EVERY workload with ZERO premature
            // scrollback loss! Phase 2 pads retained rows (`<= max_total`) to `new_cols` using
            // `reserve_exact` ONLY AFTER `drop(old_lines)` frees 100% of source cells.
            let mut src_idx = 0usize;
            let mut in_para = false;
            let mut out_cells: Vec<Cell> = Vec::with_capacity(new_cols);
            let mut out_links: Option<Vec<u32>> = None;
            let mut out_has_non_ascii = false;
            let mut out_prompt_mark = false;
            let mut cursor_on_out = false;
            let mut out_cx = 0usize;
            let mut out_pending = false;

            let flush_compact = |out_cells: &mut Vec<Cell>,
                                 out_links: &mut Option<Vec<u32>>,
                                 out_has_non_ascii: &mut bool,
                                 out_prompt_mark: &mut bool,
                                 wrapped: bool,
                                 early_wrap_pad: bool|
             -> Row {
                let used = out_cells.len();
                let mut cells = Vec::with_capacity(used);
                cells.extend_from_slice(out_cells);
                let links = out_links.take().map(Box::new);
                let row = Row {
                    cells,
                    links,
                    used_cols: used as u16,
                    has_non_ascii: *out_has_non_ascii,
                    wrapped,
                    early_wrap_pad,
                    prompt_mark: *out_prompt_mark,
                };
                out_cells.clear();
                *out_has_non_ascii = false;
                *out_prompt_mark = false;
                row
            };

            let push_cell = |out_cells: &mut Vec<Cell>,
                             out_links: &mut Option<Vec<u32>>,
                             cell: Cell,
                             link: u32| {
                let col = out_cells.len();
                out_cells.push(cell);
                if link != 0 {
                    let v = out_links.get_or_insert_with(|| vec![0; col + 1]);
                    if v.len() <= col {
                        v.resize(col + 1, 0);
                    }
                    v[col] = link;
                } else if let Some(v) = out_links.as_mut() {
                    if v.len() <= col {
                        v.resize(col + 1, 0);
                    }
                }
            };

            while let Some(src) = old_lines.pop_front() {
                let mut pending_prompt_mark = src.prompt_mark;
                if !in_para {
                    out_cells.clear();
                    out_links = None;
                    out_has_non_ascii = false;
                    out_prompt_mark = pending_prompt_mark;
                    pending_prompt_mark = false;
                    cursor_on_out = false;
                    out_cx = 0;
                    out_pending = false;
                    in_para = true;
                }

                let base_len = src.logical_len();
                let is_cursor_row = src_idx == cursor_linear;
                let (take_len, cursor_col_target) = if is_cursor_row {
                    let logical_cx = cursor_x.min(src.cells.len())
                        + usize::from(pending_wrap && cursor_x + 1 >= src.cells.len());
                    let take = base_len.max(logical_cx.min(src.cells.len()));
                    (take, Some(logical_cx))
                } else {
                    (base_len, None)
                };

                let mut c = 0usize;
                while c < take_len {
                    let cell = src.cells[c];
                    let link = src.link_at(c);

                    if (cell.cp_flags & FLAG_WIDE_LEAD) != 0 {
                        let has_trail =
                            c + 1 < take_len && (src.cells[c + 1].cp_flags & FLAG_WIDE_TRAIL) != 0;
                        if new_cols == 1 {
                            if !out_cells.is_empty() {
                                let move_cursor_next = cursor_on_out && out_pending;
                                let row = flush_compact(
                                    &mut out_cells,
                                    &mut out_links,
                                    &mut out_has_non_ascii,
                                    &mut out_prompt_mark,
                                    true,
                                    false,
                                );
                                let abs = push_bounded(
                                    &mut new_lines,
                                    row,
                                    &mut emitted_total,
                                    &mut dropped_total,
                                );
                                if cursor_on_out && !move_cursor_next {
                                    new_cursor_abs = abs;
                                    new_cursor_x = out_cx;
                                    new_pending_wrap = out_pending;
                                }
                                cursor_on_out = move_cursor_next;
                                out_cx = 0;
                                out_pending = false;
                            }
                            if pending_prompt_mark {
                                out_prompt_mark = true;
                                pending_prompt_mark = false;
                            }
                            if cursor_col_target == Some(c)
                                || (has_trail && cursor_col_target == Some(c + 1))
                            {
                                cursor_on_out = true;
                                out_cx = 0;
                                out_pending = false;
                            }
                            push_cell(
                                &mut out_cells,
                                &mut out_links,
                                Cell::new(
                                    0xFFFD,
                                    cell.flags() & !(FLAG_WIDE_LEAD | FLAG_WIDE_TRAIL),
                                    cell.fg,
                                    cell.bg,
                                    cell.aux,
                                ),
                                link,
                            );
                            out_has_non_ascii = true;
                            c += if has_trail { 2 } else { 1 };
                        } else {
                            if out_cells.len() + 1 >= new_cols {
                                let early_pad = out_cells.len() < new_cols;
                                let move_cursor_next = cursor_on_out && out_pending;
                                let row = flush_compact(
                                    &mut out_cells,
                                    &mut out_links,
                                    &mut out_has_non_ascii,
                                    &mut out_prompt_mark,
                                    true,
                                    early_pad,
                                );
                                let abs = push_bounded(
                                    &mut new_lines,
                                    row,
                                    &mut emitted_total,
                                    &mut dropped_total,
                                );
                                if cursor_on_out && !move_cursor_next {
                                    new_cursor_abs = abs;
                                    new_cursor_x = out_cx;
                                    new_pending_wrap = out_pending;
                                }
                                cursor_on_out = move_cursor_next;
                                out_cx = 0;
                                out_pending = false;
                            }
                            if pending_prompt_mark {
                                out_prompt_mark = true;
                                pending_prompt_mark = false;
                            }
                            if cursor_col_target == Some(c) {
                                cursor_on_out = true;
                                out_cx = out_cells.len();
                                out_pending = false;
                            }
                            push_cell(&mut out_cells, &mut out_links, cell, link);
                            if cell.codepoint() >= 128 {
                                out_has_non_ascii = true;
                            }
                            if has_trail {
                                if cursor_col_target == Some(c + 1) {
                                    cursor_on_out = true;
                                    out_cx = out_cells.len();
                                    out_pending = false;
                                }
                                let tlink = src.link_at(c + 1);
                                push_cell(&mut out_cells, &mut out_links, src.cells[c + 1], tlink);
                                c += 2;
                            } else {
                                c += 1;
                            }
                        }
                    } else if (cell.cp_flags & FLAG_WIDE_TRAIL) != 0 {
                        // Never emit an orphaned wide trail during reflow.
                        c += 1;
                    } else {
                        if out_cells.len() >= new_cols {
                            let move_cursor_next = cursor_on_out && out_pending;
                            let row = flush_compact(
                                &mut out_cells,
                                &mut out_links,
                                &mut out_has_non_ascii,
                                &mut out_prompt_mark,
                                true,
                                false,
                            );
                            let abs = push_bounded(
                                &mut new_lines,
                                row,
                                &mut emitted_total,
                                &mut dropped_total,
                            );
                            if cursor_on_out && !move_cursor_next {
                                new_cursor_abs = abs;
                                new_cursor_x = out_cx;
                                new_pending_wrap = out_pending;
                            }
                            cursor_on_out = move_cursor_next;
                            out_cx = 0;
                            out_pending = false;
                        }
                        if pending_prompt_mark {
                            out_prompt_mark = true;
                            pending_prompt_mark = false;
                        }
                        if cursor_col_target == Some(c) {
                            cursor_on_out = true;
                            out_cx = out_cells.len();
                            out_pending = false;
                        }
                        push_cell(&mut out_cells, &mut out_links, cell, link);
                        if cell.codepoint() >= 128 {
                            out_has_non_ascii = true;
                        }
                        c += 1;
                    }
                }

                // If an empty continuation row carried a prompt mark, apply it after flushing if full.
                if pending_prompt_mark {
                    if out_cells.len() >= new_cols {
                        let move_cursor_next = cursor_on_out && out_pending;
                        let row = flush_compact(
                            &mut out_cells,
                            &mut out_links,
                            &mut out_has_non_ascii,
                            &mut out_prompt_mark,
                            true,
                            false,
                        );
                        let abs = push_bounded(
                            &mut new_lines,
                            row,
                            &mut emitted_total,
                            &mut dropped_total,
                        );
                        if cursor_on_out && !move_cursor_next {
                            new_cursor_abs = abs;
                            new_cursor_x = out_cx;
                            new_pending_wrap = out_pending;
                        }
                        cursor_on_out = move_cursor_next;
                        out_cx = 0;
                        out_pending = false;
                    }
                    out_prompt_mark = true;
                }

                // Preserve exact logical insertion point at the end of the cursor row (including pending_wrap!).
                if cursor_col_target == Some(take_len) {
                    cursor_on_out = true;
                    if out_cells.len() >= new_cols {
                        out_cx = new_cols - 1;
                        out_pending = true;
                    } else {
                        out_cx = out_cells.len();
                        out_pending = false;
                    }
                }

                let src_wrapped = src.wrapped;
                drop(src); // Explicitly release source row cells immediately!
                src_idx += 1;

                if !src_wrapped || old_lines.is_empty() {
                    let row = flush_compact(
                        &mut out_cells,
                        &mut out_links,
                        &mut out_has_non_ascii,
                        &mut out_prompt_mark,
                        false,
                        false,
                    );
                    let abs =
                        push_bounded(&mut new_lines, row, &mut emitted_total, &mut dropped_total);
                    if cursor_on_out {
                        new_cursor_abs = abs;
                        new_cursor_x = out_cx;
                        new_pending_wrap = out_pending;
                    }
                    in_para = false;
                }
            }
            drop(out_cells);
            drop(out_links);
            drop(old_lines);

            // Phase 2: All source rows are freed (`0` old cells live). Pad retained destination rows
            // (`<= max_total`, guaranteed `<= MAX_CELLS_PER_TERMINAL` total cells) to `new_cols` using
            // `reserve_exact` to avoid power-of-two Vec over-allocation!
            let blank = Cell::blank_with_bg(COLOR_DEFAULT);
            for row in &mut new_lines {
                if row.cells.len() < new_cols {
                    row.cells.reserve_exact(new_cols - row.cells.len());
                    row.cells.resize(new_cols, blank);
                }
                if let Some(ref mut links) = row.links {
                    if links.len() < new_cols {
                        links.reserve_exact(new_cols - links.len());
                        links.resize(new_cols, 0);
                    }
                }
            }
        }

        // Pad with blank rows at the bottom if fewer lines than `new_rows`.
        while new_lines.len() < new_rows {
            new_lines.push_back(Row::blank(new_cols, COLOR_DEFAULT));
        }

        self.total_evicted = self.total_evicted.saturating_add(dropped_total);
        let new_cursor_linear = new_cursor_abs.saturating_sub(dropped_total) as usize;

        self.cols = new_cols;
        self.rows = new_rows;
        self.scrollback_len = new_lines.len().saturating_sub(new_rows);
        self.ring = new_lines.into();
        self.head = 0;

        let new_cy = new_cursor_linear
            .saturating_sub(self.scrollback_len)
            .min(new_rows - 1);
        (new_cursor_x.min(new_cols - 1), new_cy, new_pending_wrap)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionMode {
    Normal,
    Line,
    Block,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Selection {
    pub start_abs: u64,
    pub start_col: usize,
    pub end_abs: u64,
    pub end_col: usize,
    pub mode: SelectionMode,
}

impl Selection {
    #[inline]
    pub fn normalized(self) -> (u64, usize, u64, usize) {
        if (self.start_abs, self.start_col) <= (self.end_abs, self.end_col) {
            (self.start_abs, self.start_col, self.end_abs, self.end_col)
        } else {
            (self.end_abs, self.end_col, self.start_abs, self.start_col)
        }
    }

    #[inline]
    pub fn contains(self, abs_line: u64, col: usize) -> bool {
        let (r0, c0, r1, c1) = self.normalized();
        if abs_line < r0 || abs_line > r1 {
            return false;
        }
        match self.mode {
            SelectionMode::Line => true,
            SelectionMode::Block => {
                let min_c = self.start_col.min(self.end_col);
                let max_c = self.start_col.max(self.end_col);
                col >= min_c && col <= max_c
            }
            SelectionMode::Normal => {
                if r0 == r1 {
                    col >= c0 && col <= c1
                } else if abs_line == r0 {
                    col >= c0
                } else if abs_line == r1 {
                    col <= c1
                } else {
                    true
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SavedCursor {
    x: usize,
    y: usize,
    pen: Pen,
    origin_mode: bool,
    pending_wrap: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ParserState {
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIgnore,
    OscString,
    OscEsc,
    DcsOrApc,
    DcsOrApcEsc,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TerminalEvent {
    Title(String),
    Cwd(String),
    Bell,
    Osc7501(String),
    Osc7577(String),
    Progress { state: u8, percent: u8 },
    PromptMark { kind: char, abs_line: u64 },
    DynamicColor { target: u8, value: String },
}

/// Complete high-speed Rust terminal emulator instance.
#[derive(Clone, Debug)]
pub struct Terminal {
    primary: ScreenGrid,
    alt: ScreenGrid,
    use_alt: bool,
    cols: usize,
    rows: usize,
    cursor_x: usize,
    cursor_y: usize,
    pending_wrap: bool,
    cursor_style: u8,
    pen: Pen,
    modes: u32,
    scroll_top: usize,
    scroll_bottom: usize,
    saved_primary: SavedCursor,
    saved_alt: SavedCursor,
    tab_stops: Vec<bool>,

    // Parser state.
    parser_state: ParserState,
    csi_private: u8,
    csi_inter: u8,
    csi_params: [u16; MAX_CSI_PARAMS],
    csi_colon_after: [bool; MAX_CSI_PARAMS],
    csi_param_len: usize,
    csi_overflow: bool,
    osc_buf: Vec<u8>,
    utf8_buf: [u8; 4],
    utf8_len: u8,
    utf8_expected: u8,
    last_printed: char,

    // O(1) bounded OSC 8 hyperlink table with monotonic non-reused u32 IDs (0 = none),
    // deduplicated single `Rc<str>` storage, and strict `MAX_HYPERLINK_BYTES` aggregate cap.
    hyperlink_order: VecDeque<u32>,
    hyperlink_by_id: HashMap<u32, Rc<str>>,
    hyperlink_by_uri: HashMap<Rc<str>, u32>,
    hyperlink_bytes: usize,
    next_hyperlink_id: u32,

    // Bounded OSC 133 prompt start absolute line numbers.
    prompt_marks: VecDeque<u64>,
    title: String,
    cwd: String,
    events: VecDeque<TerminalEvent>,

    viewport_offset: usize,
    selection: Option<(bool, Selection)>, // (is_alt_screen, selection)
    search_matches: Vec<SearchMatch>,
    search_current: Option<usize>,
    search_truncated: bool,
    copy_mode: CopyModeState,

    visible_cells: Vec<Cell>,
    /// Compact `[cell_idx, codepoint, style_and_wide]` triples for visible non-ASCII cells.
    /// `style_and_wide`: bit 0 = bold, bit 1 = italic, bit 2 = wide_lead.
    non_ascii: Vec<u32>,
    dirty: bool,
}

impl Terminal {
    pub fn new(cols: usize, rows: usize, max_scrollback: usize) -> Self {
        let cols = cols.clamp(1, 1000);
        let rows = rows.clamp(1, 500);
        let mut tab_stops = vec![false; cols];
        for i in (8..cols).step_by(8) {
            tab_stops[i] = true;
        }
        let saved = SavedCursor {
            x: 0,
            y: 0,
            pen: Pen::default(),
            origin_mode: false,
            pending_wrap: false,
        };
        Self {
            primary: ScreenGrid::new(cols, rows, max_scrollback),
            alt: ScreenGrid::new(cols, rows, 0),
            use_alt: false,
            cols,
            rows,
            cursor_x: 0,
            cursor_y: 0,
            pending_wrap: false,
            cursor_style: 1,
            pen: Pen::default(),
            modes: DEFAULT_MODES,
            scroll_top: 0,
            scroll_bottom: rows - 1,
            saved_primary: saved,
            saved_alt: saved,
            tab_stops,
            parser_state: ParserState::Ground,
            csi_private: 0,
            csi_inter: 0,
            csi_params: [0; MAX_CSI_PARAMS],
            csi_colon_after: [false; MAX_CSI_PARAMS],
            csi_param_len: 0,
            csi_overflow: false,
            osc_buf: Vec::with_capacity(256),
            utf8_buf: [0; 4],
            utf8_len: 0,
            utf8_expected: 0,
            last_printed: ' ',
            hyperlink_order: VecDeque::new(),
            hyperlink_by_id: HashMap::new(),
            hyperlink_by_uri: HashMap::new(),
            hyperlink_bytes: 0,
            next_hyperlink_id: 1,
            prompt_marks: VecDeque::new(),
            title: String::new(),
            cwd: String::new(),
            events: VecDeque::new(),
            viewport_offset: 0,
            selection: None,
            search_matches: Vec::new(),
            search_current: None,
            search_truncated: false,
            copy_mode: CopyModeState::default(),
            visible_cells: vec![Cell::BLANK; cols * rows],
            non_ascii: Vec::new(),
            dirty: true,
        }
    }

    #[inline]
    pub fn active_grid(&self) -> &ScreenGrid {
        if self.use_alt {
            &self.alt
        } else {
            &self.primary
        }
    }

    #[inline]
    fn active_grid_mut(&mut self) -> &mut ScreenGrid {
        if self.use_alt {
            &mut self.alt
        } else {
            &mut self.primary
        }
    }

    #[inline]
    pub fn cols(&self) -> usize {
        self.cols
    }

    #[inline]
    pub fn rows(&self) -> usize {
        self.rows
    }

    #[inline]
    pub fn cursor_x(&self) -> usize {
        self.cursor_x
    }

    #[inline]
    pub fn cursor_y(&self) -> usize {
        self.cursor_y
    }

    #[inline]
    pub fn cursor_style(&self) -> u8 {
        self.cursor_style
    }

    #[inline]
    pub fn modes(&self) -> u32 {
        self.modes
    }

    #[inline]
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// Returns `0` while on alternate screen so alt-screen cursor visibility stays accurate.
    #[inline]
    pub fn viewport_offset(&self) -> usize {
        if self.use_alt {
            0
        } else {
            self.viewport_offset.min(self.primary.scrollback_len())
        }
    }

    #[inline]
    pub fn scrollback_len(&self) -> usize {
        self.active_grid().scrollback_len()
    }

    #[inline]
    pub fn title(&self) -> &str {
        &self.title
    }

    #[inline]
    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    #[inline]
    pub fn visible_cells(&self) -> &[Cell] {
        &self.visible_cells
    }

    #[inline]
    pub fn visible_cells_mut(&mut self) -> &mut [Cell] {
        &mut self.visible_cells
    }

    #[inline]
    pub fn non_ascii(&self) -> &[u32] {
        &self.non_ascii
    }

    pub fn copy_mode(&self) -> &CopyModeState {
        &self.copy_mode
    }

    pub fn search_matches(&self) -> &[SearchMatch] {
        &self.search_matches
    }

    pub fn search_current(&self) -> Option<usize> {
        self.search_current
    }

    pub fn search_truncated(&self) -> bool {
        self.search_truncated
    }

    pub fn drain_events(&mut self) -> Vec<TerminalEvent> {
        self.events.drain(..).collect()
    }

    pub fn hyperlink_at(&self, viewport_row: usize, col: usize) -> Option<&str> {
        if viewport_row >= self.rows || col >= self.cols {
            return None;
        }
        let abs_line = self.viewport_top_abs() + (viewport_row as u64);
        let row = self.active_grid().line_by_abs(abs_line)?;
        let id = row.link_at(col);
        if id == 0 {
            return None;
        }
        self.hyperlink_by_id.get(&id).map(AsRef::as_ref)
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        let cols = cols.clamp(1, 1000);
        let rows = rows.clamp(1, 500);
        if cols == self.cols && rows == self.rows {
            return;
        }

        if self.use_alt {
            let (ax, ay, apw) = self.alt.resize_with_cursor(
                cols,
                rows,
                self.cursor_x,
                self.cursor_y,
                self.pending_wrap,
            );
            let (px, py, ppw) = self.primary.resize_with_cursor(
                cols,
                rows,
                self.saved_primary.x,
                self.saved_primary.y,
                self.saved_primary.pending_wrap,
            );
            self.saved_primary.x = px;
            self.saved_primary.y = py;
            self.saved_primary.pending_wrap = ppw;
            self.cursor_x = ax;
            self.cursor_y = ay;
            self.pending_wrap = apw;
        } else {
            let (px, py, ppw) = self.primary.resize_with_cursor(
                cols,
                rows,
                self.cursor_x,
                self.cursor_y,
                self.pending_wrap,
            );
            let _ = self.alt.resize_with_cursor(cols, rows, 0, 0, false);
            self.cursor_x = px;
            self.cursor_y = py;
            self.pending_wrap = ppw;
        }

        self.cols = cols;
        self.rows = rows;
        self.scroll_top = 0;
        self.scroll_bottom = rows - 1;
        self.selection = None;
        self.tab_stops = vec![false; cols];
        for i in (8..cols).step_by(8) {
            self.tab_stops[i] = true;
        }
        self.viewport_offset = self.viewport_offset.min(self.primary.scrollback_len());
        self.search_matches.clear();
        self.search_current = None;
        self.search_truncated = false;
        // Rebuild OSC 133 prompt marks from reflowed primary rows so Jump Previous/Next Prompt stays exact (R4-P2-04)!
        self.prompt_marks.clear();
        let primary_base = self.primary.first_abs_line();
        for idx in 0..self.primary.total_lines() {
            if self.primary.line(idx).is_some_and(|r| r.prompt_mark) {
                self.prompt_marks.push_back(primary_base + (idx as u64));
            }
        }
        let first_abs = self.active_grid().first_abs_line();
        let last_abs = self.active_grid().screen_row_abs(self.rows - 1);
        self.copy_mode.clamp(first_abs, last_abs, self.cols);
        self.visible_cells.resize(cols * rows, Cell::BLANK);
        self.dirty = true;
    }

    pub fn reset(&mut self) {
        let max_sb = self.primary.configured_max_scrollback;
        *self = Self::new(self.cols, self.rows, max_sb);
    }

    pub fn clear_scrollback(&mut self) {
        self.primary.clear_scrollback();
        self.viewport_offset = 0;
        self.prompt_marks.clear();
        self.search_matches.clear();
        self.search_current = None;
        self.search_truncated = false;
        self.dirty = true;
    }

    pub fn scroll_lines(&mut self, delta: i32) {
        if self.use_alt {
            self.viewport_offset = 0;
            return;
        }
        let max_off = self.primary.scrollback_len();
        let next = if delta < 0 {
            self.viewport_offset
                .saturating_add(delta.unsigned_abs() as usize)
        } else {
            self.viewport_offset.saturating_sub(delta as usize)
        };
        let clamped = next.min(max_off);
        if clamped != self.viewport_offset {
            self.viewport_offset = clamped;
            self.dirty = true;
        }
    }

    pub fn scroll_to_bottom(&mut self) {
        if self.viewport_offset != 0 {
            self.viewport_offset = 0;
            self.dirty = true;
        }
    }

    pub fn scroll_to_abs_line(&mut self, abs_line: u64) {
        if self.use_alt {
            return;
        }
        let grid = &self.primary;
        let top_live_abs = grid.screen_row_abs(0);
        let bottom_live_abs = top_live_abs + (self.rows as u64).saturating_sub(1);
        let cur_top = top_live_abs.saturating_sub(self.viewport_offset as u64);
        let cur_bot = bottom_live_abs.saturating_sub(self.viewport_offset as u64);
        if abs_line >= cur_top && abs_line <= cur_bot {
            return;
        }
        let half = (self.rows / 2) as u64;
        let desired_top = abs_line.saturating_sub(half);
        let new_offset = top_live_abs
            .saturating_sub(desired_top)
            .min(grid.scrollback_len() as u64) as usize;
        if new_offset != self.viewport_offset {
            self.viewport_offset = new_offset;
            self.dirty = true;
        }
    }

    pub fn jump_prompt(&mut self, older: bool) -> Option<u64> {
        if self.use_alt || self.prompt_marks.is_empty() {
            return None;
        }
        let first_valid = self.primary.first_abs_line();
        while self
            .prompt_marks
            .front()
            .is_some_and(|&ln| ln < first_valid)
        {
            self.prompt_marks.pop_front();
        }
        if self.prompt_marks.is_empty() {
            return None;
        }
        let cur_top = self
            .primary
            .screen_row_abs(0)
            .saturating_sub(self.viewport_offset as u64);
        let target = if older {
            self.prompt_marks
                .iter()
                .rev()
                .copied()
                .find(|&ln| ln < cur_top)
        } else {
            self.prompt_marks.iter().copied().find(|&ln| ln > cur_top)
        }?;
        let top_live_abs = self.primary.screen_row_abs(0);
        let new_offset = top_live_abs
            .saturating_sub(target)
            .min(self.primary.scrollback_len() as u64) as usize;
        self.viewport_offset = new_offset;
        self.dirty = true;
        Some(target)
    }

    pub fn set_selection(
        &mut self,
        r0: usize,
        c0: usize,
        r1: usize,
        c1: usize,
        mode: SelectionMode,
    ) {
        let top_abs = self.viewport_top_abs();
        self.selection = Some((
            self.use_alt,
            Selection {
                start_abs: top_abs + (r0.min(self.rows - 1) as u64),
                start_col: c0.min(self.cols - 1),
                end_abs: top_abs + (r1.min(self.rows - 1) as u64),
                end_col: c1.min(self.cols - 1),
                mode,
            },
        ));
        self.dirty = true;
    }

    pub fn clear_selection(&mut self) {
        if self.selection.is_some() {
            self.selection = None;
            self.dirty = true;
        }
    }

    pub fn selected_text(&self) -> String {
        if self.copy_mode.active {
            if let Some(sel) = self.copy_mode.selection() {
                return self.extract_text(sel);
            }
        }
        if let Some((is_alt, sel)) = self.selection {
            if is_alt == self.use_alt {
                return self.extract_text(sel);
            }
        }
        String::new()
    }

    pub fn extract_text(&self, sel: Selection) -> String {
        let grid = self.active_grid();
        let (r0, c0, r1, c1) = sel.normalized();
        let mut out = String::new();
        for abs_line in r0..=r1 {
            let Some(row) = grid.line_by_abs(abs_line) else {
                continue;
            };
            let max_idx = row.cells.len().saturating_sub(1);
            let (mut col_start, col_end) = match sel.mode {
                SelectionMode::Line => (0, max_idx),
                SelectionMode::Block => (
                    sel.start_col.min(sel.end_col).min(max_idx),
                    sel.start_col.max(sel.end_col).min(max_idx),
                ),
                SelectionMode::Normal => {
                    let s = if abs_line == r0 { c0 } else { 0 };
                    let e = if abs_line == r1 { c1 } else { max_idx };
                    (s.min(max_idx), e.min(max_idx))
                }
            };
            // Selecting starting on a wide trail cell cleanly includes its leading wide codepoint.
            if col_start > 0 && (row.cells[col_start].cp_flags & FLAG_WIDE_TRAIL) != 0 {
                col_start -= 1;
            }
            let logical_len = row.logical_len();
            let effective_end = if row.wrapped && abs_line < r1 && sel.mode != SelectionMode::Block
            {
                // Preserve typed trailing spaces on wrapped rows while excluding explicit wide early-wrap padding!
                if logical_len == 0 {
                    0
                } else {
                    col_end.min(logical_len - 1)
                }
            } else {
                col_end
            };
            let mut line_str = String::new();
            if logical_len > 0 || !row.wrapped {
                for cell in &row.cells[col_start..=effective_end.max(col_start)] {
                    if row.wrapped && col_start > effective_end {
                        break;
                    }
                    if (cell.cp_flags & FLAG_WIDE_TRAIL) != 0 {
                        continue;
                    }
                    if let Some(ch) = char::from_u32(cell.codepoint()) {
                        line_str.push(ch);
                    }
                }
            }
            // Preserve meaningful trailing spaces across soft-wrapped lines!
            if row.wrapped && abs_line < r1 && sel.mode != SelectionMode::Block {
                out.push_str(&line_str);
            } else {
                out.push_str(line_str.trim_end_matches(' '));
                if abs_line < r1 {
                    out.push('\n');
                }
            }
        }
        out
    }

    pub fn search(&mut self, query: &str, case_sensitive: bool) -> usize {
        let (matches, truncated) = search_terminal(self.active_grid(), query, case_sensitive);
        self.search_matches = matches;
        self.search_truncated = truncated;
        if self.search_matches.is_empty() {
            self.search_current = None;
        } else if self.copy_mode.active {
            // In Copy Mode, jump to nearest match from copy cursor in active search direction!
            let cur_pos = (self.copy_mode.cursor_abs, self.copy_mode.cursor_col as u16);
            let chosen = if self.copy_mode.search_forward {
                self.search_matches
                    .iter()
                    .position(|m| (m.abs_line, m.col) >= cur_pos)
                    .unwrap_or(0)
            } else {
                self.search_matches
                    .iter()
                    .rposition(|m| (m.abs_line, m.col) <= cur_pos)
                    .unwrap_or(self.search_matches.len() - 1)
            };
            self.search_current = Some(chosen);
            let m = self.search_matches[chosen];
            self.copy_mode.cursor_abs = m.abs_line;
            self.copy_mode.cursor_col = m.col as usize;
            self.scroll_to_abs_line(m.abs_line);
        } else {
            let last = self.search_matches.len() - 1;
            self.search_current = Some(last);
            let abs = self.search_matches[last].abs_line;
            self.scroll_to_abs_line(abs);
        }
        self.dirty = true;
        self.search_matches.len()
    }

    pub fn clear_search(&mut self) {
        if !self.search_matches.is_empty() || self.search_current.is_some() {
            self.search_matches.clear();
            self.search_current = None;
            self.search_truncated = false;
            self.dirty = true;
        }
    }

    pub fn search_step(&mut self, forward: bool) -> Option<usize> {
        let len = self.search_matches.len();
        if len == 0 {
            return None;
        }
        let next = match self.search_current {
            Some(cur) => {
                if forward {
                    (cur + 1) % len
                } else if cur == 0 {
                    len - 1
                } else {
                    cur - 1
                }
            }
            None => {
                if forward {
                    0
                } else {
                    len - 1
                }
            }
        };
        self.search_current = Some(next);
        let m = self.search_matches[next];
        if self.copy_mode.active {
            self.copy_mode.cursor_abs = m.abs_line;
            self.copy_mode.cursor_col = m.col as usize;
        }
        self.scroll_to_abs_line(m.abs_line);
        self.dirty = true;
        Some(next)
    }

    pub fn enter_copy_mode(&mut self) {
        let cursor_abs = self.active_grid().screen_row_abs(self.cursor_y);
        self.copy_mode.enter(cursor_abs, self.cursor_x);
        self.dirty = true;
    }

    pub fn exit_copy_mode(&mut self) {
        if self.copy_mode.active {
            self.copy_mode.exit();
            self.dirty = true;
        }
    }

    pub fn set_copy_search_direction(&mut self, forward: bool) {
        self.copy_mode.search_forward = forward;
    }

    pub fn handle_copy_mode_key(&mut self, key: &str, ctrl: bool) -> CopyModeAction {
        if !self.copy_mode.active {
            return CopyModeAction::None;
        }
        let first_abs = self.active_grid().first_abs_line();
        let last_abs = self.active_grid().screen_row_abs(self.rows - 1);
        let top_vis = self.viewport_top_abs();
        let bot_vis = top_vis + (self.rows as u64).saturating_sub(1);
        let cols = self.cols;
        let rows = self.rows;

        let grid_ref = if self.use_alt {
            &self.alt
        } else {
            &self.primary
        };

        let action = self.copy_mode.handle_key(
            key,
            ctrl,
            first_abs,
            last_abs,
            top_vis,
            bot_vis,
            cols,
            rows,
            |abs_line| grid_ref.line_by_abs(abs_line).map(|r| r.cells.as_slice()),
        );

        match action {
            CopyModeAction::Yank => {
                let text = if let Some(sel) = self.copy_mode.selection() {
                    self.extract_text(sel)
                } else {
                    let count = self.copy_mode.yank_lines.max(1) as u64;
                    let end_abs = self
                        .copy_mode
                        .cursor_abs
                        .saturating_add(count - 1)
                        .min(last_abs);
                    self.extract_text(Selection {
                        start_abs: self.copy_mode.cursor_abs,
                        start_col: 0,
                        end_abs,
                        end_col: self.cols.saturating_sub(1),
                        mode: SelectionMode::Line,
                    })
                };
                self.copy_mode.last_yank = text;
                self.copy_mode.exit();
            }
            CopyModeAction::SearchNext(forward) => {
                let _ = self.search_step(forward);
            }
            CopyModeAction::Moved | CopyModeAction::VisualChanged => {
                let c_abs = self.copy_mode.cursor_abs;
                self.scroll_to_abs_line(c_abs);
            }
            _ => {}
        }

        self.dirty = true;
        action
    }

    pub fn take_copy_yank(&mut self) -> String {
        std::mem::take(&mut self.copy_mode.last_yank)
    }

    #[inline]
    pub fn viewport_top_abs(&self) -> u64 {
        let grid = self.active_grid();
        let live_top = grid.screen_row_abs(0);
        if self.use_alt {
            live_top
        } else {
            live_top.saturating_sub(self.viewport_offset.min(grid.scrollback_len()) as u64)
        }
    }

    /// Projects the visible viewport (`rows x cols`) into `self.visible_cells` with
    /// selection, copy-mode, and search highlights applied, and populates `self.non_ascii`.
    pub fn prepare_render(&mut self) -> usize {
        if !self.dirty {
            return 0;
        }
        let cols = self.cols;
        let rows = self.rows;
        let total = cols * rows;
        if self.visible_cells.len() != total {
            self.visible_cells.resize(total, Cell::BLANK);
        }
        self.non_ascii.clear();

        let top_abs = self.viewport_top_abs();
        let grid = if self.use_alt {
            &self.alt
        } else {
            &self.primary
        };
        let active_sel = if self.copy_mode.active {
            self.copy_mode.selection()
        } else {
            self.selection
                .and_then(|(is_alt, s)| (is_alt == self.use_alt).then_some(s))
        };

        for r in 0..rows {
            let abs_line = top_abs + (r as u64);
            let dst_start = r * cols;
            let dst = &mut self.visible_cells[dst_start..dst_start + cols];
            let mut row_has_non_ascii = false;

            if let Some(row) = grid.line_by_abs(abs_line) {
                let copy_n = row.cells.len().min(cols);
                dst[..copy_n].copy_from_slice(&row.cells[..copy_n]);
                if copy_n < cols {
                    dst[copy_n..].fill(Cell::BLANK);
                }
                row_has_non_ascii = row.has_non_ascii;
            } else {
                dst.fill(Cell::BLANK);
            }

            if let Some(sel) = active_sel {
                let (sr0, _, sr1, _) = sel.normalized();
                if abs_line >= sr0 && abs_line <= sr1 {
                    for (c, cell) in dst.iter_mut().enumerate() {
                        cell.cp_flags &= !OVERLAY_FLAGS_MASK;
                        if sel.contains(abs_line, c) {
                            cell.cp_flags |= FLAG_SELECTED;
                        }
                    }
                }
            }

            // Skip scanning 4,800 cells on pure-ASCII frames!
            if row_has_non_ascii {
                for (c, cell) in dst.iter().enumerate() {
                    let cp = cell.codepoint();
                    if cp >= 128 && (cell.cp_flags & FLAG_WIDE_TRAIL) == 0 {
                        let wide_bit = u32::from((cell.cp_flags & FLAG_WIDE_LEAD) != 0) << 2;
                        let style_bits = ((cell.cp_flags & GLYPH_STYLE_MASK) >> 21) | wide_bit;
                        self.non_ascii.push((dst_start + c) as u32);
                        self.non_ascii.push(cp);
                        self.non_ascii.push(style_bits);
                    }
                }
            }
        }

        if !self.search_matches.is_empty() {
            let bot_abs = top_abs + (rows as u64).saturating_sub(1);
            let cur_idx = self.search_current;
            for (mi, m) in self.search_matches.iter().enumerate() {
                if m.end_abs_line < top_abs || m.abs_line > bot_abs {
                    continue;
                }
                let flag = if cur_idx == Some(mi) {
                    FLAG_MATCH_CURRENT
                } else {
                    FLAG_MATCH
                };
                let first_vis = m.abs_line.max(top_abs);
                let last_vis = m.end_abs_line.min(bot_abs);
                for abs_r in first_vis..=last_vis {
                    let vr = (abs_r - top_abs) as usize;
                    let start_c = if abs_r == m.abs_line {
                        (m.col as usize).min(cols)
                    } else {
                        0
                    };
                    let end_c = if abs_r == m.end_abs_line {
                        (m.end_col as usize).min(cols)
                    } else {
                        grid.line_by_abs(abs_r)
                            .map(|r| r.logical_len())
                            .unwrap_or(cols)
                            .min(cols)
                    };
                    for c in start_c..end_c {
                        self.visible_cells[vr * cols + c].cp_flags |= flag;
                    }
                }
            }
        }

        self.dirty = false;
        total
    }

    #[inline]
    fn invalidate_search(&mut self) {
        if !self.search_matches.is_empty() {
            self.search_matches.clear();
            self.search_current = None;
            self.search_truncated = false;
        }
    }

    /// Feeds raw VT/ANSI terminal output bytes at maximum SIMD-friendly speed.
    pub fn feed(&mut self, bytes: &[u8]) -> u32 {
        if bytes.is_empty() {
            return 0;
        }
        let mut ev = EV_DIRTY;
        let mut i = 0usize;
        let len = bytes.len();

        while i < len {
            if self.parser_state == ParserState::Ground && self.utf8_expected == 0 {
                let b = bytes[i];
                // Fast-path CR / LF directly without function dispatch.
                if b == b'\r' {
                    self.pending_wrap = false;
                    self.cursor_x = 0;
                    i += 1;
                    continue;
                }
                if b == b'\n' {
                    self.invalidate_search();
                    self.line_feed();
                    i += 1;
                    continue;
                }
                if (0x20..0x7F).contains(&b) {
                    self.invalidate_search();
                    if self.pending_wrap {
                        self.wrap_line();
                    }
                    let avail = self.cols - self.cursor_x;
                    let remaining = &bytes[i..];
                    let limit = avail.min(remaining.len());
                    let run = scan_printable_ascii(&remaining[..limit]);
                    if run > 0 {
                        let pen = self.pen;
                        let flags = pen.flags;
                        let fg = pen.fg;
                        let bg = pen.bg;
                        let aux = pen.aux();
                        let cx = self.cursor_x;
                        let cy = self.cursor_y;
                        let row = self.active_grid_mut().screen_row_mut(cy);
                        row.repair_wide_boundaries(cx, cx + run, bg);
                        let dst = &mut row.cells[cx..cx + run];
                        let src = &remaining[..run];
                        for (cell, &ch) in dst.iter_mut().zip(src.iter()) {
                            cell.cp_flags = (ch as u32) | flags;
                            cell.fg = fg;
                            cell.bg = bg;
                            cell.aux = aux;
                        }
                        row.fill_links(cx, cx + run, pen.hyperlink_id);
                        if cx + run >= row.cells.len() {
                            row.early_wrap_pad = false;
                        }
                        row.mark_used(cx + run);
                        self.last_printed = src[run - 1] as char;
                        self.cursor_x = cx + run;
                        if self.cursor_x >= self.cols {
                            self.cursor_x = self.cols - 1;
                            if (self.modes & MODE_AUTOWRAP) != 0 {
                                self.pending_wrap = true;
                            }
                        }
                        i += run;
                        continue;
                    }
                }
            }

            let b = bytes[i];
            i += 1;
            ev |= self.feed_byte(b);
        }

        self.dirty = true;
        if (self.modes & MODE_SYNC_OUTPUT) != 0 {
            ev |= EV_SYNC_ACTIVE;
        }
        ev
    }

    #[inline]
    fn feed_byte(&mut self, b: u8) -> u32 {
        // CAN / SUB abort any escape/CSI/DCS/APC sequence back to ground.
        if (b == 0x18 || b == 0x1A) && self.parser_state != ParserState::Ground {
            self.parser_state = ParserState::Ground;
            self.osc_buf.clear();
            return 0;
        }
        if matches!(
            self.parser_state,
            ParserState::Escape
                | ParserState::EscapeIntermediate
                | ParserState::CsiEntry
                | ParserState::CsiParam
                | ParserState::CsiIgnore
        ) {
            if b == 0x1B {
                self.parser_state = ParserState::Escape;
                return 0;
            }
            // Execute C0 controls inline inside ESC/CSI per VT500 spec!
            if matches!(b, 0x07..=0x0D) {
                return self.handle_c0(b);
            }
        }

        match self.parser_state {
            ParserState::Ground => self.handle_ground(b),
            ParserState::Escape => self.handle_escape(b),
            ParserState::EscapeIntermediate => {
                if (0x30..=0x7E).contains(&b) {
                    self.parser_state = ParserState::Ground;
                }
                0
            }
            ParserState::CsiEntry => self.handle_csi_entry(b),
            ParserState::CsiParam => self.handle_csi_param(b),
            ParserState::CsiIgnore => {
                if (0x40..=0x7E).contains(&b) {
                    self.parser_state = ParserState::Ground;
                }
                0
            }
            ParserState::OscString => self.handle_osc_byte(b),
            ParserState::OscEsc => {
                if b == b'\\' {
                    self.parser_state = ParserState::Ground;
                    self.dispatch_osc()
                } else {
                    self.parser_state = ParserState::Ground;
                    self.handle_escape(b)
                }
            }
            ParserState::DcsOrApc => {
                // Strictly terminate on ST (`ESC \`); NEVER on raw 0x9C (which occurs in UTF-8!).
                if b == 0x1B {
                    self.parser_state = ParserState::DcsOrApcEsc;
                }
                0
            }
            ParserState::DcsOrApcEsc => {
                if b == b'\\' {
                    self.parser_state = ParserState::Ground;
                } else if b != 0x1B {
                    self.parser_state = ParserState::DcsOrApc;
                }
                0
            }
        }
    }

    #[inline]
    fn handle_c0(&mut self, b: u8) -> u32 {
        match b {
            0x07 => {
                self.push_event(TerminalEvent::Bell);
                EV_BELL
            }
            0x08 => {
                self.pending_wrap = false;
                if self.cursor_x > 0 {
                    self.cursor_x -= 1;
                }
                0
            }
            0x09 => {
                self.pending_wrap = false;
                let mut next = self.cols - 1;
                for c in (self.cursor_x + 1)..self.cols {
                    if self.tab_stops.get(c).copied().unwrap_or(false) {
                        next = c;
                        break;
                    }
                }
                self.cursor_x = next;
                0
            }
            0x0A..=0x0C => {
                self.line_feed();
                0
            }
            0x0D => {
                self.pending_wrap = false;
                self.cursor_x = 0;
                0
            }
            _ => 0,
        }
    }

    #[inline]
    fn handle_ground(&mut self, b: u8) -> u32 {
        if self.utf8_expected > 0 {
            if (b & 0xC0) == 0x80 {
                self.utf8_buf[self.utf8_len as usize] = b;
                self.utf8_len += 1;
                if self.utf8_len == self.utf8_expected {
                    let slice = &self.utf8_buf[..self.utf8_len as usize];
                    self.utf8_len = 0;
                    self.utf8_expected = 0;
                    match std::str::from_utf8(slice) {
                        Ok(s) => {
                            if let Some(ch) = s.chars().next() {
                                self.put_char(ch);
                            }
                        }
                        Err(_) => self.put_char('\u{FFFD}'),
                    }
                }
                return 0;
            }
            // Malformed UTF-8 sequence -> emit U+FFFD replacement character, then reprocess byte!
            self.utf8_len = 0;
            self.utf8_expected = 0;
            self.put_char('\u{FFFD}');
        }

        match b {
            0x20..=0x7E => {
                self.put_char(b as char);
                0
            }
            0x07..=0x0D => self.handle_c0(b),
            0x1B => {
                self.parser_state = ParserState::Escape;
                0
            }
            0xC2..=0xDF => {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 2;
                0
            }
            0xE0..=0xEF => {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 3;
                0
            }
            0xF0..=0xF4 => {
                self.utf8_buf[0] = b;
                self.utf8_len = 1;
                self.utf8_expected = 4;
                0
            }
            0x80..=0xC1 | 0xF5..=0xFF => {
                self.put_char('\u{FFFD}');
                0
            }
            _ => 0,
        }
    }

    #[inline]
    fn wrap_line(&mut self) {
        self.pending_wrap = false;
        let cy = self.cursor_y;
        self.active_grid_mut().screen_row_mut(cy).wrapped = true;
        self.cursor_x = 0;
        self.line_feed();
    }

    #[inline]
    fn line_feed(&mut self) {
        self.pending_wrap = false;
        if self.cursor_y == self.scroll_bottom {
            self.invalidate_search();
            let top = self.scroll_top;
            let bot = self.scroll_bottom;
            let bg = self.pen.bg;
            let push_sb = !self.use_alt;
            let pushed = self
                .active_grid_mut()
                .scroll_region_up(top, bot, 1, bg, push_sb);
            self.on_scrollback_pushed(pushed);
        } else if self.cursor_y + 1 < self.rows {
            self.cursor_y += 1;
        }
    }

    #[inline]
    fn on_scrollback_pushed(&mut self, pushed: usize) {
        if pushed == 0 || self.use_alt {
            return;
        }
        if self.viewport_offset > 0 {
            self.viewport_offset =
                (self.viewport_offset + pushed).min(self.primary.scrollback_len());
        }
        // Prune evicted OSC 133 prompt marks automatically so memory never grows unboundedly.
        let first_valid = self.primary.first_abs_line();
        while self
            .prompt_marks
            .front()
            .is_some_and(|&ln| ln < first_valid)
        {
            self.prompt_marks.pop_front();
        }
    }

    fn reverse_index(&mut self) {
        self.pending_wrap = false;
        if self.cursor_y == self.scroll_top {
            self.invalidate_search();
            let top = self.scroll_top;
            let bot = self.scroll_bottom;
            let bg = self.pen.bg;
            self.active_grid_mut().scroll_region_down(top, bot, 1, bg);
        } else if self.cursor_y > 0 {
            self.cursor_y -= 1;
        }
    }

    fn put_char(&mut self, ch: char) {
        let width = char_display_width(ch) as usize;
        if width == 0 {
            return;
        }
        self.invalidate_search();
        if self.pending_wrap {
            self.wrap_line();
        }
        if width == 2 && self.cursor_x + 1 >= self.cols && self.cols > 1 {
            if (self.modes & MODE_AUTOWRAP) != 0 {
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let bg = self.pen.bg;
                let row = self.active_grid_mut().screen_row_mut(cy);
                row.repair_wide_boundaries(cx, cx + 1, bg);
                row.cells[cx] = Cell::blank_with_bg(bg);
                row.set_link(cx, 0);
                // Mark explicit early-wrap padding so typed spaces at `cols - 2` stay intact
                // and colored padding at `cols - 1` is never emitted as a phantom space!
                row.early_wrap_pad = true;
                self.wrap_line();
            } else {
                return;
            }
        }
        let cx = self.cursor_x;
        let cy = self.cursor_y;
        let cols = self.cols;
        let pen = self.pen;
        let row = self.active_grid_mut().screen_row_mut(cy);
        let span = if width == 2 && cx + 1 < cols { 2 } else { 1 };
        row.repair_wide_boundaries(cx, cx + span, pen.bg);
        if cx + span >= cols {
            row.early_wrap_pad = false;
        }

        if (ch as u32) >= 128 {
            row.has_non_ascii = true;
        }

        if span == 2 {
            row.cells[cx] = pen.make_cell(ch as u32, FLAG_WIDE_LEAD);
            row.cells[cx + 1] = pen.make_cell(b' ' as u32, FLAG_WIDE_TRAIL);
            row.fill_links(cx, cx + 2, pen.hyperlink_id);
            row.mark_used(cx + 2);
            self.cursor_x = cx + 2;
        } else {
            row.cells[cx] = pen.make_cell(ch as u32, 0);
            row.set_link(cx, pen.hyperlink_id);
            row.mark_used(cx + 1);
            self.cursor_x = cx + 1;
        }

        self.last_printed = ch;
        if self.cursor_x >= cols {
            self.cursor_x = cols - 1;
            if (self.modes & MODE_AUTOWRAP) != 0 {
                self.pending_wrap = true;
            }
        }
    }

    fn handle_escape(&mut self, b: u8) -> u32 {
        match b {
            b'[' => {
                self.parser_state = ParserState::CsiEntry;
                self.csi_private = 0;
                self.csi_inter = 0;
                self.csi_params = [0; MAX_CSI_PARAMS];
                self.csi_colon_after = [false; MAX_CSI_PARAMS];
                self.csi_param_len = 0;
                self.csi_overflow = false;
                0
            }
            b']' => {
                self.parser_state = ParserState::OscString;
                self.osc_buf.clear();
                0
            }
            b'P' | b'_' | b'^' | b'X' => {
                self.parser_state = ParserState::DcsOrApc;
                0
            }
            b'7' => {
                self.save_cursor();
                self.parser_state = ParserState::Ground;
                0
            }
            b'8' => {
                self.restore_cursor();
                self.parser_state = ParserState::Ground;
                0
            }
            b'D' => {
                self.line_feed();
                self.parser_state = ParserState::Ground;
                0
            }
            b'E' => {
                self.cursor_x = 0;
                self.line_feed();
                self.parser_state = ParserState::Ground;
                0
            }
            b'H' => {
                if self.cursor_x < self.tab_stops.len() {
                    self.tab_stops[self.cursor_x] = true;
                }
                self.parser_state = ParserState::Ground;
                0
            }
            b'M' => {
                self.reverse_index();
                self.parser_state = ParserState::Ground;
                0
            }
            b'c' => {
                self.reset();
                EV_MODES | EV_DIRTY
            }
            0x20..=0x2F => {
                self.parser_state = ParserState::EscapeIntermediate;
                0
            }
            _ => {
                self.parser_state = ParserState::Ground;
                0
            }
        }
    }

    fn handle_csi_entry(&mut self, b: u8) -> u32 {
        match b {
            b'?' | b'>' | b'<' | b'=' => {
                self.csi_private = b;
                self.parser_state = ParserState::CsiParam;
                0
            }
            _ => {
                self.parser_state = ParserState::CsiParam;
                self.handle_csi_param(b)
            }
        }
    }

    fn handle_csi_param(&mut self, b: u8) -> u32 {
        match b {
            b'0'..=b'9' => {
                if !self.csi_overflow {
                    if self.csi_param_len == 0 {
                        self.csi_param_len = 1;
                    }
                    let idx = self.csi_param_len - 1;
                    if idx < MAX_CSI_PARAMS {
                        self.csi_params[idx] = self.csi_params[idx]
                            .saturating_mul(10)
                            .saturating_add((b - b'0') as u16);
                    }
                }
                0
            }
            b';' => {
                if self.csi_param_len == 0 {
                    self.csi_param_len = 1;
                }
                if self.csi_param_len < MAX_CSI_PARAMS {
                    self.csi_param_len += 1;
                } else {
                    self.csi_overflow = true;
                }
                0
            }
            b':' => {
                if self.csi_param_len == 0 {
                    self.csi_param_len = 1;
                }
                let prev = self.csi_param_len - 1;
                if prev < MAX_CSI_PARAMS {
                    self.csi_colon_after[prev] = true;
                }
                if self.csi_param_len < MAX_CSI_PARAMS {
                    self.csi_param_len += 1;
                } else {
                    self.csi_overflow = true;
                }
                0
            }
            0x20..=0x2F => {
                self.csi_inter = b;
                0
            }
            0x40..=0x7E => {
                self.parser_state = ParserState::Ground;
                self.dispatch_csi(b)
            }
            _ => {
                self.parser_state = ParserState::CsiIgnore;
                0
            }
        }
    }

    #[inline]
    fn csi_param(&self, idx: usize, default: usize) -> usize {
        if idx >= self.csi_param_len {
            return default;
        }
        let v = self.csi_params[idx] as usize;
        if v == 0 {
            default
        } else {
            v
        }
    }

    #[inline]
    fn csi_param_raw(&self, idx: usize) -> usize {
        if idx >= self.csi_param_len {
            0
        } else {
            self.csi_params[idx] as usize
        }
    }

    fn dispatch_csi(&mut self, final_byte: u8) -> u32 {
        if self.csi_private == b'?' {
            return self.dispatch_dec_private(final_byte);
        }
        if self.csi_private != 0 {
            return 0;
        }
        if self.csi_inter != 0 {
            if self.csi_inter == b' ' && final_byte == b'q' {
                let p = self.csi_param_raw(0) as u8;
                self.set_mode(MODE_CURSOR_STEADY, matches!(p, 2 | 4 | 6));
                self.cursor_style = match p {
                    0..=2 => 1,
                    3 | 4 => 2,
                    5 | 6 => 3,
                    _ => 1,
                };
                return EV_MODES;
            }
            // Reject unrecognized intermediate CSI sequences rather than mis-dispatching!
            return 0;
        }

        match final_byte {
            b'A' => {
                let n = self.csi_param(0, 1);
                let top = if self.cursor_y >= self.scroll_top {
                    self.scroll_top
                } else {
                    0
                };
                self.cursor_y = self.cursor_y.saturating_sub(n).max(top);
                self.pending_wrap = false;
            }
            b'B' | b'e' => {
                let n = self.csi_param(0, 1);
                let bot = if self.cursor_y <= self.scroll_bottom {
                    self.scroll_bottom
                } else {
                    self.rows - 1
                };
                self.cursor_y = (self.cursor_y + n).min(bot);
                self.pending_wrap = false;
            }
            b'C' | b'a' => {
                let n = self.csi_param(0, 1);
                self.cursor_x = (self.cursor_x + n).min(self.cols - 1);
                self.pending_wrap = false;
            }
            b'D' => {
                let n = self.csi_param(0, 1);
                self.cursor_x = self.cursor_x.saturating_sub(n);
                self.pending_wrap = false;
            }
            b'E' => {
                let n = self.csi_param(0, 1);
                self.cursor_y = (self.cursor_y + n).min(self.rows - 1);
                self.cursor_x = 0;
                self.pending_wrap = false;
            }
            b'F' => {
                let n = self.csi_param(0, 1);
                self.cursor_y = self.cursor_y.saturating_sub(n);
                self.cursor_x = 0;
                self.pending_wrap = false;
            }
            b'G' | b'`' => {
                let col = self.csi_param(0, 1).saturating_sub(1);
                self.cursor_x = col.min(self.cols - 1);
                self.pending_wrap = false;
            }
            b'd' => {
                let row = self.csi_param(0, 1).saturating_sub(1);
                let (base, max_r) = if (self.modes & MODE_ORIGIN) != 0 {
                    (self.scroll_top, self.scroll_bottom)
                } else {
                    (0, self.rows - 1)
                };
                self.cursor_y = (base + row).min(max_r);
                self.pending_wrap = false;
            }
            b'H' | b'f' => {
                let row = self.csi_param(0, 1).saturating_sub(1);
                let col = self.csi_param(1, 1).saturating_sub(1);
                let (base_y, max_y) = if (self.modes & MODE_ORIGIN) != 0 {
                    (self.scroll_top, self.scroll_bottom)
                } else {
                    (0, self.rows - 1)
                };
                self.cursor_y = (base_y + row).min(max_y);
                self.cursor_x = col.min(self.cols - 1);
                self.pending_wrap = false;
            }
            b'J' => {
                self.invalidate_search();
                let mode = self.csi_param_raw(0);
                let bg = self.pen.bg;
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let cols = self.cols;
                let rows = self.rows;
                match mode {
                    0 => {
                        let row = self.active_grid_mut().screen_row_mut(cy);
                        row.repair_wide_boundaries(cx, cols, bg);
                        row.cells[cx..cols].fill(Cell::blank_with_bg(bg));
                        row.fill_links(cx, cols, 0);
                        row.early_wrap_pad = false;
                        row.recompute_meta();
                        for r in (cy + 1)..rows {
                            self.active_grid_mut().screen_row_mut(r).clear(cols, bg);
                        }
                    }
                    1 => {
                        for r in 0..cy {
                            self.active_grid_mut().screen_row_mut(r).clear(cols, bg);
                        }
                        let row = self.active_grid_mut().screen_row_mut(cy);
                        let end = (cx + 1).min(cols);
                        row.repair_wide_boundaries(0, end, bg);
                        row.cells[..end].fill(Cell::blank_with_bg(bg));
                        row.fill_links(0, end, 0);
                        if end >= cols {
                            row.early_wrap_pad = false;
                        }
                        row.recompute_meta();
                    }
                    2 => self.active_grid_mut().clear_screen(bg),
                    3 => self.clear_scrollback(),
                    _ => {}
                }
            }
            b'K' => {
                self.invalidate_search();
                let mode = self.csi_param_raw(0);
                let bg = self.pen.bg;
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let cols = self.cols;
                let row = self.active_grid_mut().screen_row_mut(cy);
                match mode {
                    0 => {
                        row.repair_wide_boundaries(cx, cols, bg);
                        row.cells[cx..cols].fill(Cell::blank_with_bg(bg));
                        row.fill_links(cx, cols, 0);
                        row.early_wrap_pad = false;
                        row.recompute_meta();
                    }
                    1 => {
                        let end = (cx + 1).min(cols);
                        row.repair_wide_boundaries(0, end, bg);
                        row.cells[..end].fill(Cell::blank_with_bg(bg));
                        row.fill_links(0, end, 0);
                        if end >= cols {
                            row.early_wrap_pad = false;
                        }
                        row.recompute_meta();
                    }
                    2 => row.clear(cols, bg),
                    _ => {}
                }
            }
            b'X' => {
                self.invalidate_search();
                let n = self.csi_param(0, 1);
                let bg = self.pen.bg;
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let cols = self.cols;
                let end = (cx + n).min(cols);
                let row = self.active_grid_mut().screen_row_mut(cy);
                row.repair_wide_boundaries(cx, end, bg);
                row.cells[cx..end].fill(Cell::blank_with_bg(bg));
                row.fill_links(cx, end, 0);
                if end >= cols {
                    row.early_wrap_pad = false;
                }
                row.recompute_meta();
            }
            b'@' => {
                self.invalidate_search();
                let n = self.csi_param(0, 1);
                let bg = self.pen.bg;
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let cols = self.cols;
                let shift = n.min(cols - cx);
                if shift > 0 {
                    let row = self.active_grid_mut().screen_row_mut(cy);
                    row.repair_wide_boundaries(cx, cols, bg);
                    // If ICH begins on a wide trail cell, clear the trail itself BEFORE shifting right!
                    if (row.cells[cx].cp_flags & FLAG_WIDE_TRAIL) != 0 {
                        row.cells[cx] = Cell::blank_with_bg(bg);
                        row.set_link(cx, 0);
                    }
                    row.cells.copy_within(cx..(cols - shift), cx + shift);
                    row.cells[cx..(cx + shift)].fill(Cell::blank_with_bg(bg));
                    if let Some(links) = row.links.as_deref_mut() {
                        if links.len() == cols {
                            links.copy_within(cx..(cols - shift), cx + shift);
                            links[cx..(cx + shift)].fill(0);
                        }
                    }
                    // Clean any split wide lead pushed to the last column.
                    if (row.cells[cols - 1].cp_flags & FLAG_WIDE_LEAD) != 0 {
                        row.cells[cols - 1] = Cell::blank_with_bg(bg);
                        row.set_link(cols - 1, 0);
                    }
                    row.early_wrap_pad = false;
                    row.recompute_meta();
                }
            }
            b'P' => {
                self.invalidate_search();
                let n = self.csi_param(0, 1);
                let bg = self.pen.bg;
                let cx = self.cursor_x;
                let cy = self.cursor_y;
                let cols = self.cols;
                let shift = n.min(cols - cx);
                let row = self.active_grid_mut().screen_row_mut(cy);
                row.repair_wide_boundaries(cx, cx + shift, bg);
                row.cells.copy_within((cx + shift)..cols, cx);
                row.cells[(cols - shift)..cols].fill(Cell::blank_with_bg(bg));
                if let Some(links) = row.links.as_deref_mut() {
                    if links.len() == cols {
                        links.copy_within((cx + shift)..cols, cx);
                        links[(cols - shift)..cols].fill(0);
                    }
                }
                row.early_wrap_pad = false;
                row.recompute_meta();
            }
            b'L' => {
                self.invalidate_search();
                if self.cursor_y >= self.scroll_top && self.cursor_y <= self.scroll_bottom {
                    let n = self.csi_param(0, 1);
                    let top = self.cursor_y;
                    let bot = self.scroll_bottom;
                    let bg = self.pen.bg;
                    self.active_grid_mut().scroll_region_down(top, bot, n, bg);
                }
            }
            b'M' => {
                self.invalidate_search();
                // DL deletes lines in-place within scroll region; NEVER pushes to scrollback!
                if self.cursor_y >= self.scroll_top && self.cursor_y <= self.scroll_bottom {
                    let n = self.csi_param(0, 1);
                    let top = self.cursor_y;
                    let bot = self.scroll_bottom;
                    let bg = self.pen.bg;
                    self.active_grid_mut()
                        .scroll_region_up(top, bot, n, bg, false);
                }
            }
            b'S' => {
                self.invalidate_search();
                let n = self.csi_param(0, 1);
                let top = self.scroll_top;
                let bot = self.scroll_bottom;
                let bg = self.pen.bg;
                let push_sb = !self.use_alt;
                let pushed = self
                    .active_grid_mut()
                    .scroll_region_up(top, bot, n, bg, push_sb);
                self.on_scrollback_pushed(pushed);
            }
            b'T' => {
                self.invalidate_search();
                let n = self.csi_param(0, 1);
                let top = self.scroll_top;
                let bot = self.scroll_bottom;
                let bg = self.pen.bg;
                self.active_grid_mut().scroll_region_down(top, bot, n, bg);
            }
            b'r' => {
                let top = self.csi_param(0, 1).saturating_sub(1);
                let bot = self
                    .csi_param(1, self.rows)
                    .saturating_sub(1)
                    .min(self.rows - 1);
                if top < bot {
                    self.scroll_top = top;
                    self.scroll_bottom = bot;
                } else {
                    self.scroll_top = 0;
                    self.scroll_bottom = self.rows - 1;
                }
                self.cursor_x = 0;
                self.cursor_y = if (self.modes & MODE_ORIGIN) != 0 {
                    self.scroll_top
                } else {
                    0
                };
                self.pending_wrap = false;
            }
            b'm' => self.apply_sgr(),
            b's' => self.save_cursor(),
            b'u' => self.restore_cursor(),
            b'b' => {
                let n = self.csi_param(0, 1).min(self.cols * 4);
                let ch = self.last_printed;
                for _ in 0..n {
                    self.put_char(ch);
                }
            }
            b'g' => match self.csi_param_raw(0) {
                0 => {
                    if self.cursor_x < self.tab_stops.len() {
                        self.tab_stops[self.cursor_x] = false;
                    }
                }
                3 => self.tab_stops.fill(false),
                _ => {}
            },
            _ => {}
        }
        0
    }

    fn dispatch_dec_private(&mut self, final_byte: u8) -> u32 {
        let enable = match final_byte {
            b'h' => true,
            b'l' => false,
            _ => return 0,
        };
        let count = self.csi_param_len.max(1);
        for idx in 0..count {
            let p = self.csi_params[idx];
            match p {
                1 => self.set_mode(MODE_APP_CURSOR, enable),
                6 => {
                    self.set_mode(MODE_ORIGIN, enable);
                    self.cursor_x = 0;
                    self.cursor_y = if enable { self.scroll_top } else { 0 };
                    self.pending_wrap = false;
                }
                7 => {
                    self.set_mode(MODE_AUTOWRAP, enable);
                    if !enable {
                        self.pending_wrap = false;
                    }
                }
                25 => self.set_mode(MODE_CURSOR_VISIBLE, enable),
                47 | 1047 => self.switch_alt_screen(enable, false),
                1048 => {
                    if enable {
                        self.save_cursor();
                    } else {
                        self.restore_cursor();
                    }
                }
                1049 => self.switch_alt_screen(enable, true),
                1000 => self.set_mode(MODE_MOUSE_X10, enable),
                1002 => self.set_mode(MODE_MOUSE_BUTTON, enable),
                1003 => self.set_mode(MODE_MOUSE_ANY, enable),
                1004 => self.set_mode(MODE_FOCUS_EVENTS, enable),
                1006 => self.set_mode(MODE_MOUSE_SGR, enable),
                2004 => self.set_mode(MODE_BRACKETED_PASTE, enable),
                2026 => self.set_mode(MODE_SYNC_OUTPUT, enable),
                _ => {}
            }
        }
        EV_MODES
    }

    #[inline]
    fn set_mode(&mut self, flag: u32, enable: bool) {
        if enable {
            self.modes |= flag;
        } else {
            self.modes &= !flag;
        }
    }

    fn switch_alt_screen(&mut self, enable: bool, save_restore: bool) {
        if enable == self.use_alt {
            return;
        }
        self.search_matches.clear();
        self.search_current = None;
        self.search_truncated = false;
        if enable {
            if save_restore {
                self.save_cursor();
            }
            self.use_alt = true;
            self.set_mode(MODE_ALT_SCREEN, true);
            self.alt.clear_screen(COLOR_DEFAULT);
            self.scroll_top = 0;
            self.scroll_bottom = self.rows - 1;
            self.cursor_x = 0;
            self.cursor_y = 0;
            self.pending_wrap = false;
        } else {
            self.use_alt = false;
            self.set_mode(MODE_ALT_SCREEN, false);
            self.scroll_top = 0;
            self.scroll_bottom = self.rows - 1;
            if save_restore {
                self.restore_cursor();
            }
        }
    }

    fn save_cursor(&mut self) {
        let s = SavedCursor {
            x: self.cursor_x,
            y: self.cursor_y,
            pen: self.pen,
            origin_mode: (self.modes & MODE_ORIGIN) != 0,
            pending_wrap: self.pending_wrap,
        };
        if self.use_alt {
            self.saved_alt = s;
        } else {
            self.saved_primary = s;
        }
    }

    fn restore_cursor(&mut self) {
        let s = if self.use_alt {
            self.saved_alt
        } else {
            self.saved_primary
        };
        self.cursor_x = s.x.min(self.cols - 1);
        self.cursor_y = s.y.min(self.rows - 1);
        self.pen = s.pen;
        if self.pen.hyperlink_id != 0 && !self.hyperlink_by_id.contains_key(&self.pen.hyperlink_id)
        {
            self.pen.hyperlink_id = 0;
        }
        self.set_mode(MODE_ORIGIN, s.origin_mode);
        self.pending_wrap = s.pending_wrap;
    }

    /// Counts how many colon-chained subparameters immediately follow `idx`.
    #[inline]
    fn colon_group_len(&self, idx: usize) -> usize {
        let mut count = 0usize;
        let mut cur = idx;
        while cur + 1 < self.csi_param_len && self.csi_colon_after[cur] {
            count += 1;
            cur += 1;
        }
        count
    }

    fn apply_sgr(&mut self) {
        if self.csi_param_len == 0 {
            self.pen.reset();
            return;
        }
        let mut idx = 0usize;
        while idx < self.csi_param_len {
            let p = self.csi_params[idx];
            let sub_count = self.colon_group_len(idx);
            match p {
                0 => self.pen.reset(),
                1 => self.pen.flags |= FLAG_BOLD,
                2 => self.pen.flags |= FLAG_DIM,
                3 => self.pen.flags |= FLAG_ITALIC,
                4 => {
                    if sub_count >= 1 {
                        let style = self.csi_params[idx + 1] as u8;
                        idx += sub_count;
                        if style == 0 {
                            self.pen.flags &= !FLAG_UNDERLINE;
                            self.pen.ul_style = 0;
                        } else {
                            self.pen.flags |= FLAG_UNDERLINE;
                            self.pen.ul_style = style.min(5);
                        }
                    } else {
                        self.pen.flags |= FLAG_UNDERLINE;
                        self.pen.ul_style = 1;
                    }
                }
                7 => self.pen.flags |= FLAG_INVERSE,
                9 => self.pen.flags |= FLAG_STRIKE,
                21 => {
                    self.pen.flags |= FLAG_UNDERLINE;
                    self.pen.ul_style = 2;
                }
                22 => self.pen.flags &= !(FLAG_BOLD | FLAG_DIM),
                23 => self.pen.flags &= !FLAG_ITALIC,
                24 => {
                    self.pen.flags &= !FLAG_UNDERLINE;
                    self.pen.ul_style = 0;
                }
                27 => self.pen.flags &= !FLAG_INVERSE,
                29 => self.pen.flags &= !FLAG_STRIKE,
                30..=37 => self.pen.fg = color_ansi16((p - 30) as u8),
                38 => {
                    if let Some((color, consumed)) = self.parse_extended_color(idx, sub_count) {
                        self.pen.fg = color;
                        idx += consumed;
                    } else if sub_count > 0 {
                        idx += sub_count;
                    }
                }
                39 => self.pen.fg = COLOR_DEFAULT,
                40..=47 => self.pen.bg = color_ansi16((p - 40) as u8),
                48 => {
                    if let Some((color, consumed)) = self.parse_extended_color(idx, sub_count) {
                        self.pen.bg = color;
                        idx += consumed;
                    } else if sub_count > 0 {
                        idx += sub_count;
                    }
                }
                49 => self.pen.bg = COLOR_DEFAULT,
                // SGR 58 (underline color, e.g., Neovim/LSP diagnostics): consume cleanly without corrupting pen!
                58 => {
                    if let Some((_, consumed)) = self.parse_extended_color(idx, sub_count) {
                        idx += consumed;
                    } else if sub_count > 0 {
                        idx += sub_count;
                    }
                }
                59 => {}
                90..=97 => self.pen.fg = color_ansi16((p - 90 + 8) as u8),
                100..=107 => self.pen.bg = color_ansi16((p - 100 + 8) as u8),
                _ => {
                    if sub_count > 0 {
                        idx += sub_count;
                    }
                }
            }
            idx += 1;
        }
    }

    fn parse_extended_color(&self, idx: usize, sub_count: usize) -> Option<(u32, usize)> {
        if sub_count > 0 {
            // Exact colon subparameter group (never spills past ';' into subsequent SGR attrs!).
            let kind = self.csi_params[idx + 1];
            if kind == 5 && sub_count >= 2 {
                let n = (self.csi_params[idx + 2] & 0xFF) as u8;
                return Some((color_256(n), sub_count));
            }
            if kind == 2 {
                if sub_count >= 5 {
                    // 6-part ITU form: `38:2:<colorspace>:R:G:B`
                    let r = (self.csi_params[idx + 3] & 0xFF) as u8;
                    let g = (self.csi_params[idx + 4] & 0xFF) as u8;
                    let b = (self.csi_params[idx + 5] & 0xFF) as u8;
                    return Some((color_rgb(r, g, b), sub_count));
                }
                if sub_count == 4 {
                    // 5-part shorthand: `38:2:R:G:B`
                    let r = (self.csi_params[idx + 2] & 0xFF) as u8;
                    let g = (self.csi_params[idx + 3] & 0xFF) as u8;
                    let b = (self.csi_params[idx + 4] & 0xFF) as u8;
                    return Some((color_rgb(r, g, b), sub_count));
                }
            }
            return None;
        }
        // Standard semicolon-separated form (`38;5;N` or `38;2;R;G;B`).
        if idx + 1 >= self.csi_param_len {
            return None;
        }
        let kind = self.csi_params[idx + 1];
        if kind == 5 && idx + 2 < self.csi_param_len {
            let n = (self.csi_params[idx + 2] & 0xFF) as u8;
            return Some((color_256(n), 2));
        }
        if kind == 2 && idx + 4 < self.csi_param_len {
            let r = (self.csi_params[idx + 2] & 0xFF) as u8;
            let g = (self.csi_params[idx + 3] & 0xFF) as u8;
            let b = (self.csi_params[idx + 4] & 0xFF) as u8;
            return Some((color_rgb(r, g, b), 4));
        }
        None
    }

    fn handle_osc_byte(&mut self, b: u8) -> u32 {
        if b == 0x07 {
            self.parser_state = ParserState::Ground;
            return self.dispatch_osc();
        }
        if b == 0x1B {
            self.parser_state = ParserState::OscEsc;
            return 0;
        }
        if self.osc_buf.len() < MAX_OSC_BYTES {
            self.osc_buf.push(b);
        }
        0
    }

    fn dispatch_osc(&mut self) -> u32 {
        let raw = std::mem::take(&mut self.osc_buf);
        let Ok(text) = std::str::from_utf8(&raw) else {
            return 0;
        };
        let Some((code_str, body)) = text.split_once(';') else {
            return 0;
        };
        match code_str {
            "0" | "1" | "2" => {
                self.title.clear();
                self.title.push_str(body);
                self.push_event(TerminalEvent::Title(body.to_string()));
                EV_TITLE
            }
            "7" => {
                self.cwd.clear();
                self.cwd.push_str(body);
                self.push_event(TerminalEvent::Cwd(body.to_string()));
                EV_CWD
            }
            "8" => {
                if let Some((_, uri)) = body.split_once(';') {
                    let trimmed = uri.trim();
                    if trimmed.is_empty() {
                        self.pen.hyperlink_id = 0;
                    } else if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
                        self.pen.hyperlink_id = self.intern_hyperlink(trimmed);
                    } else {
                        self.pen.hyperlink_id = 0;
                    }
                }
                0
            }
            "9" => {
                if let Some(rest) = body.strip_prefix("4;") {
                    let mut parts = rest.split(';');
                    let state = parts.next().and_then(|s| s.parse::<u8>().ok()).unwrap_or(0);
                    let percent = parts
                        .next()
                        .and_then(|s| s.parse::<u8>().ok())
                        .unwrap_or(0)
                        .min(100);
                    self.push_event(TerminalEvent::Progress { state, percent });
                    return EV_OSC_9_4;
                }
                0
            }
            "10" => {
                self.push_event(TerminalEvent::DynamicColor {
                    target: 10,
                    value: body.to_string(),
                });
                0
            }
            "11" => {
                self.push_event(TerminalEvent::DynamicColor {
                    target: 11,
                    value: body.to_string(),
                });
                0
            }
            // Explicitly blocked for browser clipboard security.
            "52" => 0,
            "133" => {
                // Strictly accept valid FinalTerm / OSC 133 kinds (`A`, `B`, `C`, `D`)!
                if let Some(kind @ ('A' | 'B' | 'C' | 'D')) = body.chars().next() {
                    let abs_line = self.active_grid().screen_row_abs(self.cursor_y);
                    if kind == 'A' && !self.use_alt {
                        let cy = self.cursor_y;
                        self.primary.screen_row_mut(cy).prompt_mark = true;
                        if self.prompt_marks.back().copied() != Some(abs_line) {
                            let max_marks = self.primary.max_scrollback.saturating_add(self.rows);
                            if self.prompt_marks.len() >= max_marks {
                                self.prompt_marks.pop_front();
                            }
                            self.prompt_marks.push_back(abs_line);
                        }
                    }
                    self.push_event(TerminalEvent::PromptMark { kind, abs_line });
                    return EV_OSC_133;
                }
                0
            }
            "7501" => {
                self.push_event(TerminalEvent::Osc7501(body.to_string()));
                EV_OSC_7501
            }
            "7577" => {
                self.push_event(TerminalEvent::Osc7577(body.to_string()));
                EV_OSC_7577
            }
            _ => 0,
        }
    }

    /// True O(1) bounded hyperlink interner using monotonic non-reused `u32` IDs,
    /// deduplicated `Rc<str>` storage, and strict `MAX_HYPERLINK_BYTES` (2 MiB) cap.
    fn intern_hyperlink(&mut self, uri: &str) -> u32 {
        if uri.len() > MAX_HYPERLINK_URI_BYTES {
            return 0;
        }
        if let Some(&id) = self.hyperlink_by_uri.get(uri) {
            return id;
        }
        if self.next_hyperlink_id == u32::MAX {
            self.hyperlink_order.clear();
            self.hyperlink_by_id.clear();
            self.hyperlink_by_uri.clear();
            self.hyperlink_bytes = 0;
            self.pen.hyperlink_id = 0;
            self.saved_primary.pen.hyperlink_id = 0;
            self.saved_alt.pen.hyperlink_id = 0;
            for row in &mut self.primary.ring {
                row.links = None;
            }
            for row in &mut self.alt.ring {
                row.links = None;
            }
            self.next_hyperlink_id = 1;
        }
        while self.hyperlink_order.len() >= MAX_HYPERLINKS
            || (!self.hyperlink_order.is_empty()
                && self.hyperlink_bytes.saturating_add(uri.len()) > MAX_HYPERLINK_BYTES)
        {
            if let Some(old_id) = self.hyperlink_order.pop_front() {
                if let Some(old_uri) = self.hyperlink_by_id.remove(&old_id) {
                    self.hyperlink_bytes = self.hyperlink_bytes.saturating_sub(old_uri.len());
                    self.hyperlink_by_uri.remove(&old_uri);
                }
            }
        }
        let id = self.next_hyperlink_id;
        self.next_hyperlink_id += 1;
        let shared: Rc<str> = Rc::from(uri);
        self.hyperlink_bytes = self.hyperlink_bytes.saturating_add(shared.len());
        self.hyperlink_order.push_back(id);
        self.hyperlink_by_id.insert(id, Rc::clone(&shared));
        self.hyperlink_by_uri.insert(shared, id);
        id
    }

    fn push_event(&mut self, ev: TerminalEvent) {
        if self.events.len() >= MAX_EVENTS_QUEUE {
            self.events.pop_front();
        }
        self.events.push_back(ev);
    }
}

/// Scans leading printable ASCII bytes (`0x20..=0x7E`) in 16-byte SIMD-friendly blocks.
#[inline]
fn scan_printable_ascii(bytes: &[u8]) -> usize {
    let mut offset = 0usize;
    let (chunks, remainder) = bytes.as_chunks::<16>();
    for chunk in chunks {
        let mut all_printable = true;
        for &b in chunk {
            all_printable &= b.wrapping_sub(0x20) < 0x5F;
        }
        if !all_printable {
            for (j, &b) in chunk.iter().enumerate() {
                if b.wrapping_sub(0x20) >= 0x5F {
                    return offset + j;
                }
            }
        }
        offset += 16;
    }
    for (j, &b) in remainder.iter().enumerate() {
        if b.wrapping_sub(0x20) >= 0x5F {
            return offset + j;
        }
    }
    bytes.len()
}

/// Formats pending terminal events as properly escaped JSON without external crates.
pub fn events_to_json(events: &[TerminalEvent]) -> String {
    let mut out = String::with_capacity(events.len() * 48 + 2);
    out.push('[');
    for (idx, ev) in events.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        match ev {
            TerminalEvent::Title(s) => {
                out.push_str("{\"t\":\"title\",\"v\":");
                push_json_str(&mut out, s);
                out.push('}');
            }
            TerminalEvent::Cwd(s) => {
                out.push_str("{\"t\":\"cwd\",\"v\":");
                push_json_str(&mut out, s);
                out.push('}');
            }
            TerminalEvent::Bell => out.push_str("{\"t\":\"bell\"}"),
            TerminalEvent::Osc7501(s) => {
                out.push_str("{\"t\":\"osc7501\",\"v\":");
                push_json_str(&mut out, s);
                out.push('}');
            }
            TerminalEvent::Osc7577(s) => {
                out.push_str("{\"t\":\"osc7577\",\"v\":");
                push_json_str(&mut out, s);
                out.push('}');
            }
            TerminalEvent::Progress { state, percent } => {
                out.push_str(&format!(
                    "{{\"t\":\"progress\",\"s\":{state},\"p\":{percent}}}"
                ));
            }
            TerminalEvent::PromptMark { kind, abs_line } => {
                let mut buf = [0u8; 4];
                let ks = kind.encode_utf8(&mut buf);
                out.push_str("{\"t\":\"prompt\",\"k\":");
                push_json_str(&mut out, ks);
                out.push_str(&format!(",\"l\":{abs_line}}}"));
            }
            TerminalEvent::DynamicColor { target, value } => {
                out.push_str(&format!("{{\"t\":\"color\",\"c\":{target},\"v\":"));
                push_json_str(&mut out, value);
                out.push('}');
            }
        }
    }
    out.push(']');
    out
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
