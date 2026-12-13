//! Compact 16-byte GPU-aligned terminal cell representation and color packing.

/// Default foreground or background sentinel (resolved via GPU theme uniform).
pub const COLOR_DEFAULT: u32 = 0x0000_0000;

/// Color kind tag for ANSI 16 palette indices (`0..=15`), resolved dynamically in shader.
pub const COLOR_TAG_ANSI16: u32 = 0x0100_0000;

/// Color kind tag for explicit 24-bit RGB (`0x02_RR_GG_BB`).
pub const COLOR_TAG_RGB: u32 = 0x0200_0000;

/// Codepoint mask (21-bit Unicode scalar value in bits `0..21`).
pub const CP_MASK: u32 = 0x001F_FFFF;

pub const FLAG_BOLD: u32 = 1 << 21;
pub const FLAG_ITALIC: u32 = 1 << 22;
pub const FLAG_UNDERLINE: u32 = 1 << 23;
pub const FLAG_DIM: u32 = 1 << 24;
pub const FLAG_INVERSE: u32 = 1 << 25;
pub const FLAG_STRIKE: u32 = 1 << 26;
pub const FLAG_WIDE_LEAD: u32 = 1 << 27;
pub const FLAG_WIDE_TRAIL: u32 = 1 << 28;
pub const FLAG_SELECTED: u32 = 1 << 29;
pub const FLAG_MATCH: u32 = 1 << 30;
pub const FLAG_MATCH_CURRENT: u32 = 1 << 31;

/// Style-only flags that affect font glyph rasterization (`BOLD | ITALIC`).
pub const GLYPH_STYLE_MASK: u32 = FLAG_BOLD | FLAG_ITALIC;

/// Selection / search overlay mask stripped before recomputing highlights.
pub const OVERLAY_FLAGS_MASK: u32 = FLAG_SELECTED | FLAG_MATCH | FLAG_MATCH_CURRENT;

/// Aux field masks:
/// - bits `0..16`: dynamic GPU atlas slot (`0..=65535`) for non-ASCII codepoints
/// - bits `28..31`: underline style (`0` none, `1` single, `2` double, `3` curly, `4` dotted, `5` dashed)
///
/// OSC 8 hyperlinks are stored in sparse per-row `u32` side tables (`Row::links`) for O(1)
/// eviction with monotonic non-reused IDs, freeing all 16 low bits of `aux` for GPU atlas slots.
pub const AUX_GLYPH_SLOT_MASK: u32 = 0x0000_FFFF;
pub const AUX_UL_STYLE_SHIFT: u32 = 28;

/// 16-byte GPU-friendly terminal cell (`4 x u32 = uvec4` in WebGL2).
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cell {
    pub cp_flags: u32,
    pub fg: u32,
    pub bg: u32,
    pub aux: u32,
}

impl Cell {
    pub const BLANK: Self = Self {
        cp_flags: b' ' as u32,
        fg: COLOR_DEFAULT,
        bg: COLOR_DEFAULT,
        aux: 0,
    };

    #[inline]
    pub const fn new(cp: u32, flags: u32, fg: u32, bg: u32, aux: u32) -> Self {
        Self {
            cp_flags: (cp & CP_MASK) | (flags & !CP_MASK),
            fg,
            bg,
            aux,
        }
    }

    #[inline]
    pub const fn blank_with_bg(bg: u32) -> Self {
        Self {
            cp_flags: b' ' as u32,
            fg: COLOR_DEFAULT,
            bg,
            aux: 0,
        }
    }

    #[inline]
    pub const fn codepoint(self) -> u32 {
        self.cp_flags & CP_MASK
    }

    #[inline]
    pub const fn flags(self) -> u32 {
        self.cp_flags & !CP_MASK
    }

    #[inline]
    pub fn set_glyph_slot(&mut self, slot: u16) {
        self.aux = (self.aux & !AUX_GLYPH_SLOT_MASK) | ((slot as u32) & AUX_GLYPH_SLOT_MASK);
    }
}

impl Default for Cell {
    #[inline]
    fn default() -> Self {
        Self::BLANK
    }
}

/// Active pen attributes for new characters written by the VT parser.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pen {
    pub flags: u32,
    pub fg: u32,
    pub bg: u32,
    pub hyperlink_id: u32,
    pub ul_style: u8,
}

impl Default for Pen {
    fn default() -> Self {
        Self {
            flags: 0,
            fg: COLOR_DEFAULT,
            bg: COLOR_DEFAULT,
            hyperlink_id: 0,
            ul_style: 0,
        }
    }
}

impl Pen {
    #[inline]
    pub fn aux(self) -> u32 {
        ((self.ul_style as u32) & 0x7) << AUX_UL_STYLE_SHIFT
    }

    #[inline]
    pub fn make_cell(self, cp: u32, extra_flags: u32) -> Cell {
        Cell::new(cp, self.flags | extra_flags, self.fg, self.bg, self.aux())
    }

    #[inline]
    pub fn reset(&mut self) {
        let link = self.hyperlink_id;
        *self = Self::default();
        self.hyperlink_id = link;
    }
}

#[inline]
pub const fn color_ansi16(idx: u8) -> u32 {
    COLOR_TAG_ANSI16 | ((idx & 0x0F) as u32)
}

#[inline]
pub const fn color_rgb(r: u8, g: u8, b: u8) -> u32 {
    COLOR_TAG_RGB | ((r as u32) << 16) | ((g as u32) << 8) | (b as u32)
}

/// Maps an xterm 256-color index into ANSI16 (0..15) or exact RGB (16..255).
#[inline]
pub const fn color_256(idx: u8) -> u32 {
    if idx < 16 {
        return color_ansi16(idx);
    }
    if idx < 232 {
        let c = idx - 16;
        let r = c / 36;
        let g = (c / 6) % 6;
        let b = c % 6;
        const LEVELS: [u8; 6] = [0x00, 0x5F, 0x87, 0xAF, 0xD7, 0xFF];
        return color_rgb(LEVELS[r as usize], LEVELS[g as usize], LEVELS[b as usize]);
    }
    let gray = 8 + (idx - 232) * 10;
    color_rgb(gray, gray, gray)
}

/// Compact Unicode display width classifier (0, 1, or 2 terminal cells).
#[inline]
pub fn char_display_width(ch: char) -> u8 {
    let cp = ch as u32;
    if cp < 0x20 || (0x7F..0xA0).contains(&cp) {
        return 0;
    }
    if cp < 0x0300 {
        return 1;
    }
    // Combining diacritical marks and zero-width joiners / variation selectors.
    if matches!(
        cp,
        0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x200B..=0x200F
            | 0x2028..=0x202E
            | 0x2060..=0x206F
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0xE0100..=0xE01EF
    ) {
        return 0;
    }
    // East Asian Wide / Fullwidth + common emoji blocks.
    if matches!(
        cp,
        0x1100..=0x115F
            | 0x231A..=0x231B
            | 0x2329..=0x232A
            | 0x23E9..=0x23EC
            | 0x23F0
            | 0x23F3
            | 0x25FD..=0x25FE
            | 0x2614..=0x2615
            | 0x2648..=0x2653
            | 0x267F
            | 0x2693
            | 0x26A1
            | 0x26AA..=0x26AB
            | 0x26BD..=0x26BE
            | 0x26C4..=0x26C5
            | 0x26CE
            | 0x26D4
            | 0x26EA
            | 0x26F2..=0x26F3
            | 0x26F5
            | 0x26FA
            | 0x26FD
            | 0x2705
            | 0x270A..=0x270B
            | 0x2728
            | 0x274C
            | 0x274E
            | 0x2753..=0x2755
            | 0x2757
            | 0x2795..=0x2797
            | 0x27B0
            | 0x27BF
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x2E80..=0x303E
            | 0x3041..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0xA4CF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF01..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1F64F
            | 0x1F680..=0x1F6FF
            | 0x1F900..=0x1FAFF
            | 0x20000..=0x2FFFD
            | 0x30000..=0x3FFFD
    ) {
        return 2;
    }
    1
}
