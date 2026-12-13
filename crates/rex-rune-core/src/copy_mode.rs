//! Exact Rex Rune 0.19.0 Vim Copy Mode state machine (`Ctrl+Shift+X`).
//!
//! Supports count prefixes (`1..=9999`), bare modifier preservation, character/line/block
//! visual modes (`v`, `V`, `Ctrl+V`), motions (`h/j/k/l`, arrows, `w/b/e`, `W/B/E`, `0/^/$`,
//! `gg/G`, `H/M/L`, `Ctrl+U/D/B/F`), `2yy` counted line yank, search handoff (`/`, `?`, `n`, `N`),
//! and Escape/`Ctrl+C` hierarchy.

use crate::cell::{Cell, FLAG_WIDE_TRAIL};
use crate::vt::{Selection, SelectionMode};

const MAX_COUNT: usize = 9_999;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum VisualMode {
    #[default]
    None,
    Char,
    Line,
    Block,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CopyModeAction {
    None,
    Moved,
    VisualChanged,
    Yank,
    OpenSearchForward,
    OpenSearchBackward,
    SearchNext(bool),
    Exited,
}

#[derive(Clone, Debug, Default)]
pub struct CopyModeState {
    pub active: bool,
    pub cursor_abs: u64,
    pub cursor_col: usize,
    pub anchor_abs: u64,
    pub anchor_col: usize,
    pub visual: VisualMode,
    pub count: usize,
    pub yank_lines: usize,
    pub pending_g: bool,
    pub pending_y: bool,
    pub search_forward: bool,
    pub last_yank: String,
}

impl CopyModeState {
    pub fn enter(&mut self, abs_line: u64, col: usize) {
        self.active = true;
        self.cursor_abs = abs_line;
        self.cursor_col = col;
        self.anchor_abs = abs_line;
        self.anchor_col = col;
        self.visual = VisualMode::None;
        self.count = 0;
        self.yank_lines = 1;
        self.pending_g = false;
        self.pending_y = false;
        self.search_forward = true;
    }

    pub fn exit(&mut self) {
        self.active = false;
        self.visual = VisualMode::None;
        self.count = 0;
        self.yank_lines = 1;
        self.pending_g = false;
        self.pending_y = false;
    }

    pub fn clamp(&mut self, first_abs: u64, last_abs: u64, cols: usize) {
        if !self.active {
            return;
        }
        let max_col = cols.saturating_sub(1);
        self.cursor_abs = self.cursor_abs.clamp(first_abs, last_abs);
        self.anchor_abs = self.anchor_abs.clamp(first_abs, last_abs);
        self.cursor_col = self.cursor_col.min(max_col);
        self.anchor_col = self.anchor_col.min(max_col);
    }

    pub fn selection(&self) -> Option<Selection> {
        if !self.active {
            return None;
        }
        let mode = match self.visual {
            VisualMode::None => return None,
            VisualMode::Char => SelectionMode::Normal,
            VisualMode::Line => SelectionMode::Line,
            VisualMode::Block => SelectionMode::Block,
        };
        Some(Selection {
            start_abs: self.anchor_abs,
            start_col: self.anchor_col,
            end_abs: self.cursor_abs,
            end_col: self.cursor_col,
            mode,
        })
    }

    fn take_count(&mut self, default: usize) -> usize {
        let c = self.count;
        self.count = 0;
        if c == 0 {
            default
        } else {
            c.min(MAX_COUNT)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn handle_key<'a, F>(
        &mut self,
        key: &str,
        ctrl: bool,
        first_abs: u64,
        last_abs: u64,
        top_vis: u64,
        bot_vis: u64,
        cols: usize,
        rows: usize,
        row_at: F,
    ) -> CopyModeAction
    where
        F: Fn(u64) -> Option<&'a [Cell]>,
    {
        if !self.active {
            return CopyModeAction::None;
        }
        // Preserve pending repeat counts & g/y prefixes across bare modifier presses and dead keys.
        if matches!(
            key,
            "Shift"
                | "Control"
                | "Alt"
                | "Meta"
                | "AltGraph"
                | "CapsLock"
                | "Dead"
                | "Unidentified"
        ) {
            return CopyModeAction::None;
        }
        let max_col = cols.saturating_sub(1);

        // Escape / Ctrl+C hierarchy: pending prefix/count -> clear visual -> exit copy mode.
        if key == "Escape" || (ctrl && (key == "c" || key == "C")) {
            if self.count > 0 || self.pending_g || self.pending_y {
                self.count = 0;
                self.pending_g = false;
                self.pending_y = false;
                return CopyModeAction::VisualChanged;
            }
            if self.visual != VisualMode::None {
                self.visual = VisualMode::None;
                return CopyModeAction::VisualChanged;
            }
            self.exit();
            return CopyModeAction::Exited;
        }

        if !ctrl && key == "q" {
            self.exit();
            return CopyModeAction::Exited;
        }

        if ctrl {
            self.pending_g = false;
            self.pending_y = false;
            let half = (rows / 2).max(1) as u64;
            let full = rows.max(1) as u64;
            let n = self.take_count(1) as u64;
            match key {
                "u" | "U" => {
                    self.cursor_abs = self
                        .cursor_abs
                        .saturating_sub(half.saturating_mul(n))
                        .max(first_abs);
                    return CopyModeAction::Moved;
                }
                "d" | "D" => {
                    self.cursor_abs = self
                        .cursor_abs
                        .saturating_add(half.saturating_mul(n))
                        .min(last_abs);
                    return CopyModeAction::Moved;
                }
                "b" | "B" => {
                    self.cursor_abs = self
                        .cursor_abs
                        .saturating_sub(full.saturating_mul(n))
                        .max(first_abs);
                    return CopyModeAction::Moved;
                }
                "f" | "F" => {
                    self.cursor_abs = self
                        .cursor_abs
                        .saturating_add(full.saturating_mul(n))
                        .min(last_abs);
                    return CopyModeAction::Moved;
                }
                "v" | "V" => {
                    if self.visual == VisualMode::Block {
                        self.visual = VisualMode::None;
                    } else {
                        if self.visual == VisualMode::None {
                            self.anchor_abs = self.cursor_abs;
                            self.anchor_col = self.cursor_col;
                        }
                        self.visual = VisualMode::Block;
                    }
                    return CopyModeAction::VisualChanged;
                }
                _ => return CopyModeAction::None,
            }
        }

        if self.pending_g {
            self.pending_g = false;
            if key == "g" {
                let explicit = self.count;
                self.count = 0;
                if explicit > 0 {
                    self.cursor_abs = first_abs
                        .saturating_add((explicit - 1) as u64)
                        .min(last_abs);
                } else {
                    self.cursor_abs = first_abs;
                }
                self.cursor_col = 0;
                return CopyModeAction::Moved;
            }
        }

        if self.pending_y {
            self.pending_y = false;
            if key == "y" {
                self.yank_lines = self.take_count(1);
                return CopyModeAction::Yank;
            }
            self.count = 0;
        }

        // Digit count prefix (`1..=9`, or `0` when count already started).
        if key.len() == 1 {
            let b = key.as_bytes()[0];
            if b.is_ascii_digit() && (b != b'0' || self.count > 0) {
                let d = (b - b'0') as usize;
                self.count = self
                    .count
                    .saturating_mul(10)
                    .saturating_add(d)
                    .min(MAX_COUNT);
                return CopyModeAction::None;
            }
        }

        match key {
            "g" => {
                self.pending_g = true;
                CopyModeAction::None
            }
            "h" | "ArrowLeft" | "Backspace" => {
                let n = self.take_count(1);
                self.cursor_col = self.cursor_col.saturating_sub(n);
                CopyModeAction::Moved
            }
            "l" | "ArrowRight" | " " => {
                let n = self.take_count(1);
                self.cursor_col = (self.cursor_col + n).min(max_col);
                CopyModeAction::Moved
            }
            "k" | "ArrowUp" => {
                let n = self.take_count(1) as u64;
                self.cursor_abs = self.cursor_abs.saturating_sub(n).max(first_abs);
                CopyModeAction::Moved
            }
            "j" | "ArrowDown" => {
                let n = self.take_count(1) as u64;
                self.cursor_abs = self.cursor_abs.saturating_add(n).min(last_abs);
                CopyModeAction::Moved
            }
            "0" | "Home" => {
                self.count = 0;
                self.cursor_col = 0;
                CopyModeAction::Moved
            }
            "^" => {
                self.count = 0;
                if let Some(cells) = row_at(self.cursor_abs) {
                    self.cursor_col = cells
                        .iter()
                        .position(|c| {
                            (c.cp_flags & FLAG_WIDE_TRAIL) == 0 && c.codepoint() != b' ' as u32
                        })
                        .unwrap_or(0);
                }
                CopyModeAction::Moved
            }
            "$" | "End" => {
                self.count = 0;
                if let Some(cells) = row_at(self.cursor_abs) {
                    self.cursor_col = cells
                        .iter()
                        .rposition(|c| {
                            (c.cp_flags & FLAG_WIDE_TRAIL) == 0 && c.codepoint() != b' ' as u32
                        })
                        .unwrap_or(0);
                } else {
                    self.cursor_col = max_col;
                }
                CopyModeAction::Moved
            }
            "G" => {
                let explicit = self.count;
                self.count = 0;
                if explicit > 0 {
                    self.cursor_abs = first_abs
                        .saturating_add((explicit - 1) as u64)
                        .min(last_abs);
                } else {
                    self.cursor_abs = last_abs;
                }
                CopyModeAction::Moved
            }
            "H" => {
                self.count = 0;
                self.cursor_abs = top_vis.clamp(first_abs, last_abs);
                CopyModeAction::Moved
            }
            "M" => {
                self.count = 0;
                self.cursor_abs = ((top_vis + bot_vis) / 2).clamp(first_abs, last_abs);
                CopyModeAction::Moved
            }
            "L" => {
                self.count = 0;
                self.cursor_abs = bot_vis.clamp(first_abs, last_abs);
                CopyModeAction::Moved
            }
            "PageUp" => {
                let n = self.take_count(1) as u64;
                self.cursor_abs = self
                    .cursor_abs
                    .saturating_sub((rows.max(1) as u64).saturating_mul(n))
                    .max(first_abs);
                CopyModeAction::Moved
            }
            "PageDown" => {
                let n = self.take_count(1) as u64;
                self.cursor_abs = self
                    .cursor_abs
                    .saturating_add((rows.max(1) as u64).saturating_mul(n))
                    .min(last_abs);
                CopyModeAction::Moved
            }
            "w" | "W" => {
                let big = key == "W";
                let n = self.take_count(1);
                for _ in 0..n {
                    if let Some(cells) = row_at(self.cursor_abs) {
                        let next = word_forward(cells, self.cursor_col, big);
                        if next > self.cursor_col {
                            self.cursor_col = next;
                        } else if self.cursor_abs < last_abs {
                            self.cursor_abs += 1;
                            self.cursor_col = row_at(self.cursor_abs)
                                .and_then(|c| c.iter().position(|x| x.codepoint() != b' ' as u32))
                                .unwrap_or(0);
                        }
                    }
                }
                CopyModeAction::Moved
            }
            "b" | "B" => {
                let big = key == "B";
                let n = self.take_count(1);
                for _ in 0..n {
                    if let Some(cells) = row_at(self.cursor_abs) {
                        if self.cursor_col == 0 && self.cursor_abs > first_abs {
                            self.cursor_abs -= 1;
                            if let Some(prev_cells) = row_at(self.cursor_abs) {
                                let end = last_non_space(prev_cells);
                                self.cursor_col =
                                    word_backward(prev_cells, end.saturating_add(1), big);
                            }
                        } else {
                            self.cursor_col = word_backward(cells, self.cursor_col, big);
                        }
                    }
                }
                CopyModeAction::Moved
            }
            "e" | "E" => {
                let big = key == "E";
                let n = self.take_count(1);
                for _ in 0..n {
                    if let Some(cells) = row_at(self.cursor_abs) {
                        self.cursor_col = word_end(cells, self.cursor_col, big);
                    }
                }
                CopyModeAction::Moved
            }
            "v" => {
                self.count = 0;
                if self.visual == VisualMode::Char {
                    self.visual = VisualMode::None;
                } else {
                    if self.visual == VisualMode::None {
                        self.anchor_abs = self.cursor_abs;
                        self.anchor_col = self.cursor_col;
                    }
                    self.visual = VisualMode::Char;
                }
                CopyModeAction::VisualChanged
            }
            "V" => {
                self.count = 0;
                if self.visual == VisualMode::Line {
                    self.visual = VisualMode::None;
                } else {
                    if self.visual == VisualMode::None {
                        self.anchor_abs = self.cursor_abs;
                        self.anchor_col = self.cursor_col;
                    }
                    self.visual = VisualMode::Line;
                }
                CopyModeAction::VisualChanged
            }
            "o" => {
                if self.visual != VisualMode::None {
                    std::mem::swap(&mut self.anchor_abs, &mut self.cursor_abs);
                    std::mem::swap(&mut self.anchor_col, &mut self.cursor_col);
                    CopyModeAction::Moved
                } else {
                    CopyModeAction::None
                }
            }
            "y" => {
                if self.visual != VisualMode::None {
                    self.count = 0;
                    self.yank_lines = 1;
                    CopyModeAction::Yank
                } else {
                    // Retain `self.count` so `2yy` yanks 2 lines!
                    self.pending_y = true;
                    CopyModeAction::None
                }
            }
            "Enter" => {
                self.yank_lines = self.take_count(1);
                CopyModeAction::Yank
            }
            "/" => {
                self.count = 0;
                self.search_forward = true;
                CopyModeAction::OpenSearchForward
            }
            "?" => {
                self.count = 0;
                self.search_forward = false;
                CopyModeAction::OpenSearchBackward
            }
            "n" => {
                self.count = 0;
                CopyModeAction::SearchNext(self.search_forward)
            }
            "N" => {
                self.count = 0;
                CopyModeAction::SearchNext(!self.search_forward)
            }
            _ => CopyModeAction::None,
        }
    }
}

#[inline]
fn char_class(cp: u32, big_word: bool) -> u8 {
    if cp == b' ' as u32 || cp == 0 {
        return 0;
    }
    if big_word {
        return 1;
    }
    if let Some(ch) = char::from_u32(cp) {
        if ch.is_alphanumeric() || ch == '_' {
            1
        } else {
            2
        }
    } else {
        2
    }
}

fn last_non_space(cells: &[Cell]) -> usize {
    cells
        .iter()
        .rposition(|c| (c.cp_flags & FLAG_WIDE_TRAIL) == 0 && c.codepoint() != b' ' as u32)
        .unwrap_or(0)
}

fn word_forward(cells: &[Cell], start: usize, big: bool) -> usize {
    if cells.is_empty() {
        return 0;
    }
    let last = last_non_space(cells);
    if start >= last {
        return start;
    }
    let mut i = start;
    let init = char_class(cells[i].codepoint(), big);
    if init != 0 {
        while i <= last
            && ((cells[i].cp_flags & FLAG_WIDE_TRAIL) != 0
                || char_class(cells[i].codepoint(), big) == init)
        {
            i += 1;
        }
    }
    while i <= last
        && ((cells[i].cp_flags & FLAG_WIDE_TRAIL) != 0
            || char_class(cells[i].codepoint(), big) == 0)
    {
        i += 1;
    }
    i.min(last)
}

fn word_backward(cells: &[Cell], start: usize, big: bool) -> usize {
    if cells.is_empty() || start == 0 {
        return 0;
    }
    let mut i = start.min(cells.len()).saturating_sub(1);
    while i > 0
        && ((cells[i].cp_flags & FLAG_WIDE_TRAIL) != 0
            || char_class(cells[i].codepoint(), big) == 0)
    {
        i -= 1;
    }
    let cls = char_class(cells[i].codepoint(), big);
    while i > 0
        && ((cells[i - 1].cp_flags & FLAG_WIDE_TRAIL) != 0
            || char_class(cells[i - 1].codepoint(), big) == cls)
    {
        i -= 1;
    }
    i
}

fn word_end(cells: &[Cell], start: usize, big: bool) -> usize {
    if cells.is_empty() {
        return 0;
    }
    let last = last_non_space(cells);
    if start >= last {
        return last;
    }
    let mut i = (start + 1).min(last);
    while i < last
        && ((cells[i].cp_flags & FLAG_WIDE_TRAIL) != 0
            || char_class(cells[i].codepoint(), big) == 0)
    {
        i += 1;
    }
    let cls = char_class(cells[i].codepoint(), big);
    while i < last
        && ((cells[i + 1].cp_flags & FLAG_WIDE_TRAIL) != 0
            || char_class(cells[i + 1].codepoint(), big) == cls)
    {
        i += 1;
    }
    i
}
