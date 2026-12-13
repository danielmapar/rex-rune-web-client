#![forbid(unsafe_code)]
//! Zero-dependency, `#![forbid(unsafe_code)]` Rust core for Rex Rune Web Client.

pub mod cell;
pub mod copy_mode;
pub mod fuzzy;
pub mod ghostsnp;
pub mod search;
pub mod vt;

#[cfg(test)]
mod tests {
    use super::cell::*;
    use super::copy_mode::*;
    use super::fuzzy::fuzzy_score;
    use super::ghostsnp::*;
    use super::vt::*;

    #[test]
    fn p0_01_exhaustive_partial_scroll_regions_never_underflow_or_hang() {
        for rows in 2..=6 {
            for top in 0..rows {
                for bottom in top..rows {
                    for shift in 0..=(rows + 3) {
                        let mut t = Terminal::new(8, rows, 32);
                        t.feed(b"r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5");
                        // CSI top;bottom r + CSI shift S + CSI shift M + CSI shift T
                        let seq = format!(
                            "\x1b[{};{}r\x1b[{}S\x1b[1;1H\x1b[{}M\x1b[{}T",
                            top + 1,
                            bottom + 1,
                            shift,
                            shift,
                            shift
                        );
                        t.feed(seq.as_bytes());
                        t.prepare_render();
                    }
                }
            }
        }
    }

    #[test]
    fn dl_never_pollutes_scrollback_on_row_zero() {
        let mut t = Terminal::new(10, 4, 100);
        t.feed(b"a\r\nb\r\nc\r\nd\x1b[1;1H\x1b[2M");
        assert_eq!(t.scrollback_len(), 0);
    }

    #[test]
    fn ascii_fast_path_and_sgr_colon_and_sgr58() {
        let mut t = Terminal::new(80, 24, 1000);
        // 5-part colon truecolor + ;1 bold + SGR 4:3 + 58:2::255:0:0 (must NOT reset pen!)
        t.feed(b"\x1b[38:2:255:128:64;1mA\x1b[4:3;58:2::255:0:0mB\x1b[38:2::10:20:30mC\x1b[0mD");
        t.prepare_render();
        let cells = t.visible_cells();
        assert_eq!(cells[0].codepoint(), b'A' as u32);
        assert_eq!(cells[0].fg, color_rgb(255, 128, 64));
        assert_ne!(cells[0].flags() & FLAG_BOLD, 0);

        assert_eq!(cells[1].codepoint(), b'B' as u32);
        assert_eq!(cells[1].fg, color_rgb(255, 128, 64));
        assert_ne!(cells[1].flags() & FLAG_UNDERLINE, 0);
        assert_ne!(cells[1].flags() & FLAG_BOLD, 0);

        assert_eq!(cells[2].codepoint(), b'C' as u32);
        assert_eq!(cells[2].fg, color_rgb(10, 20, 30));

        assert_eq!(cells[3].codepoint(), b'D' as u32);
        assert_eq!(cells[3].fg, COLOR_DEFAULT);
    }

    #[test]
    fn wide_cjk_overwrite_repairs_orphans_and_ich_updates_search() {
        let mut t = Terminal::new(10, 4, 100);
        // Write wide char '界' at cols 0..1, 'X' at col 2, then overwrite col 1 with 'Z'
        t.feed("界X\x1b[1;2HZ".as_bytes());
        t.prepare_render();
        let cells = t.visible_cells();
        assert_eq!(cells[0].codepoint(), b' ' as u32);
        assert_eq!(cells[0].flags() & FLAG_WIDE_LEAD, 0);
        assert_eq!(cells[1].codepoint(), b'Z' as u32);
        assert_eq!(cells[2].codepoint(), b'X' as u32);

        // CSI @ (ICH) shifts text right and keeps search accurate
        let mut t2 = Terminal::new(10, 4, 100);
        t2.feed(b"AB\x1b[1;1H\x1b[2@");
        assert_eq!(t2.search("AB", true), 1);
    }

    #[test]
    fn resize_reflows_wrapped_lines_and_preserves_cursor_anchor() {
        let mut t = Terminal::new(5, 3, 100);
        t.feed(b"abcdeFghi");
        t.resize(3, 4);
        t.resize(5, 3);
        t.prepare_render();
        let line0: String = t.visible_cells()[0..5]
            .iter()
            .filter_map(|c| char::from_u32(c.codepoint()))
            .collect();
        let line1: String = t.visible_cells()[5..9]
            .iter()
            .filter_map(|c| char::from_u32(c.codepoint()))
            .collect();
        assert_eq!(line0, "abcde");
        assert_eq!(line1, "Fghi");

        // Height shrink trims blank bottom rows before pushing prompt into scrollback
        let mut t2 = Terminal::new(10, 6, 100);
        t2.feed(b"$ prompt");
        t2.resize(10, 3);
        assert_eq!(t2.scrollback_len(), 0);
        assert_eq!(t2.cursor_y(), 0);
    }

    #[test]
    fn ring_scrollback_eviction_above_cap_and_bmh_search() {
        let mut t = Terminal::new(40, 10, 500);
        for i in 0..1200 {
            let line = format!("row={i:04} tag=needle_{:03}\r\n", i % 100);
            t.feed(line.as_bytes());
        }
        assert_eq!(t.scrollback_len(), 500);
        assert!(t.active_grid().total_evicted() > 600);
        let hits = t.search("NEEDLE_042", false);
        assert_eq!(hits, 5);
        // Confirm soft-wrapped search finds cross-line words too
        let mut tw = Terminal::new(6, 4, 20);
        tw.feed(b"hello_world_test");
        assert_eq!(tw.search("world", true), 1);
    }

    #[test]
    fn osc_events_json_escaping_and_osc52_and_dcs_utf8_0x9c() {
        let mut t = Terminal::new(80, 24, 100);
        // OSC 133 with malicious quote must NOT break JSON batch; 0x9C inside UTF-8 DCS must NOT leak!
        let mut input = Vec::new();
        input.extend_from_slice(b"\x1bPfoo\xc3\x9cbar\x1b\\"); // 'Ü' contains 0x9C!
        input.extend_from_slice(b"\x1b]133;\"\x07\x1b]133;A\x07\x1b]52;c;cHduZWQ=\x07\x1b]7501;{\"state\":\"waiting\"}\x07");
        input.extend_from_slice(b"\x1b[1$r"); // intermediate CSI must NOT execute DECSTBM!
        let ev = t.feed(&input);
        assert_ne!(ev & EV_OSC_133, 0);
        assert_ne!(ev & EV_OSC_7501, 0);
        let drained = t.drain_events();
        let json = events_to_json(&drained);
        assert!(json.contains("\"k\":\"A\""));
        assert!(!json.contains("cHduZWQ="));
        // Screen must remain blank (nothing leaked from DCS containing 0x9C!)
        t.prepare_render();
        assert_eq!(t.visible_cells()[0].codepoint(), b' ' as u32);
    }

    #[test]
    fn malformed_utf8_emits_replacement_and_alt_screen_viewport_offset_zero() {
        let mut t = Terminal::new(20, 4, 100);
        t.feed(&[0xFF, b'A']);
        t.prepare_render();
        assert_eq!(t.visible_cells()[0].codepoint(), '\u{FFFD}' as u32);
        assert_eq!(t.visible_cells()[1].codepoint(), b'A' as u32);

        for i in 0..20 {
            t.feed(format!("line {i}\r\n").as_bytes());
        }
        t.scroll_lines(-5);
        assert_eq!(t.viewport_offset(), 5);
        t.feed(b"\x1b[?1049h");
        assert_eq!(t.viewport_offset(), 0);
        t.feed(b"\x1b[?1049l");
        assert_eq!(t.viewport_offset(), 5);
    }

    #[test]
    fn vim_copy_mode_2yy_shift_preserved_and_search_handoff() {
        let mut t = Terminal::new(40, 10, 100);
        t.feed(b"first line\r\nsecond alpha\r\nthird alpha");
        t.enter_copy_mode();
        t.handle_copy_mode_key("g", false);
        t.handle_copy_mode_key("Shift", false); // bare modifier must NOT clear pending_g!
        t.handle_copy_mode_key("g", false);
        t.handle_copy_mode_key("2", false);
        t.handle_copy_mode_key("y", false);
        let act = t.handle_copy_mode_key("y", false);
        assert_eq!(act, CopyModeAction::Yank);
        assert_eq!(t.take_copy_yank(), "first line\nsecond alpha");

        // Search handoff `/` jumps copy cursor straight to match!
        t.enter_copy_mode();
        t.handle_copy_mode_key("g", false);
        t.handle_copy_mode_key("g", false);
        t.set_copy_search_direction(true);
        assert_eq!(t.search("alpha", false), 2);
        assert_eq!(t.copy_mode().cursor_col, 7);
    }

    #[test]
    fn ghostsnp_full_header_payload_crc32c_and_zero_crc_rejected() {
        let nonce: u64 = 9_876_543_210_987_654_321;
        let payload = b"snap-rec-1";
        let crc1 = ghostsnp_record_crc32c(1, payload);
        let crc_fin = ghostsnp_record_crc32c(GHOSTSNP_RECORD_FINISH, &[]);

        let mut stream = Vec::new();
        stream.extend_from_slice(b"GHOSTSNP");
        stream.extend_from_slice(&1u16.to_le_bytes());
        stream.extend_from_slice(&1u16.to_le_bytes());
        stream.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        stream.extend_from_slice(&crc1.to_le_bytes());
        stream.extend_from_slice(payload);
        stream.extend_from_slice(&6u16.to_le_bytes());
        stream.extend_from_slice(&0u32.to_le_bytes());
        stream.extend_from_slice(&crc_fin.to_le_bytes());
        stream.extend_from_slice(
            format!("\x1b_rex1;{nonce};{{\"type\":\"resize\",\"cols\":120,\"rows\":40}}\x1b\\")
                .as_bytes(),
        );
        stream.extend_from_slice(
            b"\x1b_rex1;999;{\"type\":\"resize\",\"cols\":1,\"rows\":1}\x1b\\ok",
        );

        let mut parser = RexDataStreamParser::new(nonce, true, DEFAULT_MAX_SNAPSHOT_BYTES);
        let mut all_events = Vec::new();
        for &byte in &stream {
            let res = parser.feed(&[byte]);
            assert!(res.is_ok(), "valid stream rejected: {res:?}");
            if let Ok(evs) = res {
                all_events.extend(evs);
            }
        }
        assert!(parser.snapshot_done());
        let controls: Vec<&str> = all_events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::RexControlJson(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            controls,
            vec!["{\"type\":\"resize\",\"cols\":120,\"rows\":40}"]
        );

        // Zero CRC MUST fail closed AND reset parser so a second FINISH cannot salvage it!
        let mut bad = Vec::new();
        bad.extend_from_slice(b"GHOSTSNP\x01\x00\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00");
        let mut p_bad = RexDataStreamParser::new(1, true, DEFAULT_MAX_SNAPSHOT_BYTES);
        assert!(matches!(
            p_bad.feed(&bad),
            Err(StreamError::RecordChecksumMismatch { .. })
        ));
        let mut valid_fin = Vec::new();
        valid_fin.extend_from_slice(&6u16.to_le_bytes());
        valid_fin.extend_from_slice(&0u32.to_le_bytes());
        valid_fin.extend_from_slice(&crc_fin.to_le_bytes());
        // After reset, feeding a raw FINISH header must NOT produce a snapshot!
        let after = p_bad.feed(&valid_fin).unwrap_or_default();
        assert!(!p_bad.snapshot_done());
        assert!(!after.iter().any(|e| matches!(e, StreamEvent::Snapshot(_))));

        // Standard Castagnoli check value ("123456789" == 0xE3069283) AND official RFC 3720 Appendix B.4 test vectors!
        assert_eq!(crc32c(b"123456789"), 0xE306_9283);
        assert_eq!(crc32c(&[0u8; 32]), 0x8A91_36AA);
        assert_eq!(crc32c(&[0xFFu8; 32]), 0x62A8_AB43);
        let asc: Vec<u8> = (0u8..32).collect();
        assert_eq!(crc32c(&asc), 0x46DD_794E);
    }

    #[test]
    fn fuzzy_unicode_case_fold_and_wrapped_selection_spaces() {
        assert!(
            fuzzy_score("spri", "Split Pane Right")
                > fuzzy_score("spri", "Open Settings Panel Right")
        );
        assert!(fuzzy_score("i", "İ").is_some());

        let mut t = Terminal::new(5, 3, 20);
        t.feed(b"abcd X");
        t.set_selection(0, 0, 1, 0, SelectionMode::Normal);
        assert_eq!(t.selected_text(), "abcd X");
    }

    #[test]
    fn p1_01_resize_preserves_pending_wrap_and_width_one_wide_chars() {
        // Codex P1-01: 5x4 containing "abcde" resized to 9x5 followed by "!" -> "abcde!" (not "abcd!")
        let mut t = Terminal::new(5, 4, 20);
        t.feed(b"abcde");
        t.resize(9, 5);
        t.feed(b"!");
        t.set_selection(0, 0, 0, 8, SelectionMode::Normal);
        assert_eq!(t.selected_text(), "abcde!");

        // Width-1 reflow must never leave an orphaned FLAG_WIDE_LEAD!
        let mut tw = Terminal::new(4, 3, 20);
        tw.feed("a界b".as_bytes());
        tw.resize(1, 6);
        tw.prepare_render();
        for c in tw.visible_cells() {
            assert_eq!(c.flags() & (FLAG_WIDE_LEAD | FLAG_WIDE_TRAIL), 0);
        }

        // Wide early-wrap reflow widens cleanly without phantom space (R2-P2-2)
        let mut tr = Terminal::new(4, 3, 20);
        tr.feed("abc界x".as_bytes());
        tr.resize(10, 3);
        tr.set_selection(0, 0, 0, 9, SelectionMode::Normal);
        assert_eq!(tr.selected_text(), "abc界x");
    }

    #[test]
    fn p1_03_exhaustive_ich_wide_boundary_invariants() {
        // Exhaustive 240-case ICH boundary matrix verifying ZERO orphaned leads or trails!
        let patterns: [&str; 4] = ["界A界", "A界B", "界界", "AB界"];
        for pat in patterns {
            for cols in 4..=8 {
                for cx in 1..=cols {
                    for shift in 1..=2 {
                        let mut t = Terminal::new(cols, 2, 10);
                        t.feed(pat.as_bytes());
                        let seq = format!("\x1b[1;{cx}H\x1b[{shift}@");
                        t.feed(seq.as_bytes());
                        t.prepare_render();
                        let row = &t.visible_cells()[..cols];
                        for i in 0..cols {
                            let is_lead = (row[i].flags() & FLAG_WIDE_LEAD) != 0;
                            let is_trail = (row[i].flags() & FLAG_WIDE_TRAIL) != 0;
                            assert!(!(is_lead && is_trail));
                            if is_lead {
                                assert!(
                                    i + 1 < cols && (row[i + 1].flags() & FLAG_WIDE_TRAIL) != 0,
                                    "orphaned lead at col {i} (pat={pat}, cols={cols}, cx={cx}, shift={shift})"
                                );
                            }
                            if is_trail {
                                assert!(
                                    i > 0 && (row[i - 1].flags() & FLAG_WIDE_LEAD) != 0,
                                    "orphaned trail at col {i} (pat={pat}, cols={cols}, cx={cx}, shift={shift})"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn p1_10_osc8_eviction_retires_old_cell_links() {
        let mut t = Terminal::new(20, 4, 20);
        t.feed(b"\x1b]8;;https://first.example\x07A\x1b7\x1b]8;;\x07");
        t.prepare_render();
        assert_eq!(t.hyperlink_at(0, 0), Some("https://first.example"));
        // Intern 4,096 distinct additional links to force O(1) eviction of ID 1.
        for i in 1..=4096 {
            let s = format!("\x1b]8;;https://example.org/{i}\x07\x1b]8;;\x07");
            t.feed(s.as_bytes());
        }
        // Must return None IMMEDIATELY BEFORE calling prepare_render() (R3-P1-02)!
        assert_eq!(t.hyperlink_at(0, 0), None);
        // Restoring saved cursor with evicted hyperlink ID and printing MUST NOT bind to link 4096!
        t.feed(b"\x1b8B");
        assert_eq!(t.hyperlink_at(0, 1), None);
        t.prepare_render();
        assert_eq!(t.hyperlink_at(0, 0), None);
        assert_eq!(t.hyperlink_at(0, 1), None);
    }

    #[test]
    fn r4_alt_screen_resize_early_wrap_spaces_and_reverse_index_search() {
        // R3-P1-07a: alt-screen resize preserves saved primary pending_wrap (`abcde` -> `?1049h` -> resize -> `?1049l` -> `!` == `abcde!`)
        let mut t = Terminal::new(5, 4, 20);
        t.feed(b"abcde");
        t.feed(b"\x1b[?1049h");
        t.resize(9, 5);
        t.feed(b"\x1b[?1049l!");
        t.set_selection(0, 0, 0, 8, SelectionMode::Normal);
        assert_eq!(t.selected_text(), "abcde!");

        // R3-P1-07b: width 4 `ab 界x` preserves typed space on widen AND copy!
        let mut ts = Terminal::new(4, 3, 20);
        ts.feed("ab 界x".as_bytes());
        ts.set_selection(0, 0, 1, 3, SelectionMode::Normal);
        assert_eq!(ts.selected_text(), "ab 界x");
        ts.resize(10, 3);
        ts.set_selection(0, 0, 0, 9, SelectionMode::Normal);
        assert_eq!(ts.selected_text(), "ab 界x");

        // R3-P1-07c: width 4 red bg `abc界x` excludes early-wrap padding on widen, copy, AND search highlight!
        let mut tr = Terminal::new(4, 3, 20);
        tr.feed("\x1b[41mabc界x".as_bytes());
        assert_eq!(tr.search("c界", false), 1);
        tr.prepare_render();
        // Col 3 on row 0 is early-wrap padding and MUST NOT carry FLAG_MATCH_CURRENT!
        assert_ne!(tr.visible_cells()[2].flags() & FLAG_MATCH_CURRENT, 0);
        assert_eq!(tr.visible_cells()[3].flags() & FLAG_MATCH_CURRENT, 0);
        assert_ne!(tr.visible_cells()[4].flags() & FLAG_MATCH_CURRENT, 0);
        tr.set_selection(0, 0, 1, 3, SelectionMode::Normal);
        assert_eq!(tr.selected_text(), "abc界x");
        tr.resize(10, 3);
        tr.set_selection(0, 0, 0, 9, SelectionMode::Normal);
        assert_eq!(tr.selected_text(), "abc界x");

        // Reverse index (ESC M) at top of scroll region MUST invalidate stale search highlights!
        let mut tri = Terminal::new(10, 3, 20);
        tri.feed(b"one\r\ntwo");
        assert_eq!(tri.search("two", false), 1);
        tri.prepare_render();
        assert_ne!(tri.visible_cells()[10].flags() & FLAG_MATCH_CURRENT, 0);
        tri.feed(b"\x1b[1;1H\x1bM");
        tri.prepare_render();
        assert!(tri.search_matches().is_empty());
        assert_eq!(tri.visible_cells()[10].flags() & FLAG_MATCH_CURRENT, 0);

        // Configured scrollback allowance restores when narrowing from huge width back to normal width!
        let mut tsb = Terminal::new(1000, 10, 50_000);
        tsb.resize(80, 24);
        for i in 0..20_000 {
            let line = format!("row-{i}\r\n");
            tsb.feed(line.as_bytes());
        }
        assert!(tsb.scrollback_len() >= 19_000);

        // R4-P2-03: editing col 0 on width-4 `abc界x` MUST preserve early-wrap padding!
        let mut te = Terminal::new(4, 3, 20);
        te.feed("abc界x".as_bytes());
        te.feed(b"\x1b[1;1HZ");
        assert_eq!(te.search("c界", false), 1);
        te.set_selection(0, 0, 1, 3, SelectionMode::Normal);
        assert_eq!(te.selected_text(), "Zbc界x");
        te.resize(10, 3);
        te.set_selection(0, 0, 0, 9, SelectionMode::Normal);
        assert_eq!(te.selected_text(), "Zbc界x");

        // R4-P2-04 & S4-R5-P2-02: OSC 133 prompt marks remap accurately during reflow resize,
        // INCLUDING when a prompt mark originated on a wrapped continuation row!
        let mut tp2 = Terminal::new(4, 2, 20);
        tp2.feed(b"\x1b]133;A\x07$ 1\r\n22222222\r\n3\r\n4");
        tp2.resize(12, 2);
        assert_eq!(tp2.jump_prompt(true), Some(0));
        tp2.set_selection(0, 0, 0, 11, SelectionMode::Normal);
        assert_eq!(tp2.selected_text(), "$ 1");

        // Exact continuation-row prompt mark destination boundary (S4-R5-P2-02):
        // At 4 cols: row 0 ("abcd", mark), row 1 ("efgh"), row 2 ("ijkl", mark), then 3 more lines.
        // Widening to 8 cols x 2 rows MUST keep marks on destination rows 0 ("abcdefgh") and 1 ("ijkl"), NOT merge onto row 0!
        let mut tp_cont = Terminal::new(4, 2, 20);
        tp_cont.feed(b"\x1b]133;A\x07abcdefghi\x1b]133;A\x07jkl\r\nline2\r\nline3\r\nend");
        tp_cont.resize(8, 2);
        assert_eq!(tp_cont.jump_prompt(true), Some(1));
        assert_eq!(tp_cont.jump_prompt(true), Some(0));
        assert_eq!(tp_cont.jump_prompt(true), None);

        // S4-R6-P2-01: CAN (0x18) aborts truncated OSC sequence cleanly so subsequent live output lands on the grid!
        let mut t_can = Terminal::new(16, 4, 20);
        t_can.feed(b"\x1b]0;truncated");
        t_can.feed(b"\x18live");
        t_can.set_selection(0, 0, 0, 3, SelectionMode::Normal);
        assert_eq!(t_can.selected_text(), "live");
        assert!(t_can.drain_events().is_empty());

        // R4-P2-05: KMP wrapped search handles overlapping fallback prefixes accurately (abac in ababac)!
        let mut tk = Terminal::new(3, 4, 20);
        tk.feed(b"ababac");
        assert_eq!(tk.search("abac", false), 1);
        assert_eq!(tk.search_matches()[0].abs_line, 0);
        assert_eq!(tk.search_matches()[0].col, 2);
        assert_eq!(tk.search_matches()[0].end_abs_line, 1);
        assert_eq!(tk.search_matches()[0].end_col, 3);
    }

    #[test]
    fn p2_02_03_04_cross_row_search_highlights_wide_wrap_and_bel_preserves_search() {
        // Cross-row wrapped search highlight: "cdefg" across 5-col "abcdefghi" highlights row 0 [2..5] AND row 1 [0..2]!
        let mut t = Terminal::new(5, 3, 20);
        t.feed(b"abcdefghi");
        assert_eq!(t.search("cdefg", false), 1);
        t.prepare_render();
        let cells = t.visible_cells();
        assert_ne!(cells[2].flags() & FLAG_MATCH_CURRENT, 0);
        assert_ne!(cells[4].flags() & FLAG_MATCH_CURRENT, 0);
        assert_ne!(cells[5].flags() & FLAG_MATCH_CURRENT, 0);
        assert_ne!(cells[6].flags() & FLAG_MATCH_CURRENT, 0);
        assert_eq!(cells[7].flags() & FLAG_MATCH_CURRENT, 0);

        // Lone BEL must NOT clear active search highlights (P2-04)!
        t.feed(b"\x07");
        t.prepare_render();
        assert_ne!(t.visible_cells()[2].flags() & FLAG_MATCH_CURRENT, 0);

        // Early-wrap wide char: width 4 "abc界x" -> copy == "abc界x" AND search "c界" == 1!
        let mut tw = Terminal::new(4, 3, 20);
        tw.feed("abc界x".as_bytes());
        assert_eq!(tw.search("c界", false), 1);
        tw.set_selection(0, 0, 1, 3, SelectionMode::Normal);
        assert_eq!(tw.selected_text(), "abc界x");

        // Selecting solely the wide trail cell yanks the wide character cleanly!
        tw.set_selection(1, 1, 1, 1, SelectionMode::Normal);
        assert_eq!(tw.selected_text(), "界");
    }
}
