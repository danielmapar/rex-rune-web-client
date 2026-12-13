//! Fast subsequence fuzzy matcher & ranker (supports ASCII & multi-char Unicode case folds).

/// Scores `needle` as a case-insensitive subsequence of `haystack`.
/// Returns `None` if `needle` is not a subsequence of `haystack`.
pub fn fuzzy_score(needle: &str, haystack: &str) -> Option<i32> {
    if needle.is_empty() {
        return Some(0);
    }
    if needle.is_ascii() && haystack.is_ascii() {
        let nb = needle.as_bytes();
        let hb = haystack.as_bytes();
        if nb.len() > hb.len() {
            return None;
        }
        return fuzzy_score_ascii(nb, hb);
    }

    let nchars: Vec<char> = needle.chars().flat_map(char::to_lowercase).collect();
    if nchars.is_empty() {
        return Some(0);
    }
    let mut hchars: Vec<(char, bool)> = Vec::new();
    for ch in haystack.chars() {
        let is_upper = ch.is_uppercase();
        for lc in ch.to_lowercase() {
            hchars.push((lc, is_upper));
        }
    }
    if nchars.len() > hchars.len() {
        return None;
    }

    let mut ni = 0usize;
    let mut score = 0i32;
    let mut consecutive = 0i32;
    let mut prev_match: Option<usize> = None;

    for (hi, &(hc, is_upper)) in hchars.iter().enumerate() {
        if hc == nchars[ni] {
            let mut bonus = 10i32;
            if hi == 0 {
                bonus += 24;
            } else {
                let (prev, prev_upper) = hchars[hi - 1];
                if matches!(prev, ' ' | '-' | '_' | '/' | ':' | '.' | '·') {
                    bonus += 18;
                } else if !prev_upper && is_upper {
                    bonus += 14;
                }
            }
            if prev_match == Some(hi.wrapping_sub(1)) {
                consecutive += 1;
                bonus += 12 * consecutive.min(4);
            } else {
                consecutive = 0;
                if let Some(pm) = prev_match {
                    let gap = (hi - pm - 1) as i32;
                    bonus -= gap.min(8);
                }
            }
            score += bonus;
            prev_match = Some(hi);
            ni += 1;
            if ni == nchars.len() {
                score -= ((hchars.len() - nchars.len()) as i32).min(40);
                return Some(score);
            }
        }
    }
    None
}

#[inline]
fn fuzzy_score_ascii(needle: &[u8], haystack: &[u8]) -> Option<i32> {
    let mut ni = 0usize;
    let mut target = needle[0].to_ascii_lowercase();
    let mut score = 0i32;
    let mut consecutive = 0i32;
    let mut prev_match: Option<usize> = None;

    for (hi, &hb) in haystack.iter().enumerate() {
        if hb.to_ascii_lowercase() == target {
            let mut bonus = 10i32;
            if hi == 0 {
                bonus += 24;
            } else {
                let prev = haystack[hi - 1];
                if matches!(prev, b' ' | b'-' | b'_' | b'/' | b':' | b'.') {
                    bonus += 18;
                } else if prev.is_ascii_lowercase() && hb.is_ascii_uppercase() {
                    bonus += 14;
                }
            }
            if prev_match == Some(hi.wrapping_sub(1)) {
                consecutive += 1;
                bonus += 12 * consecutive.min(4);
            } else {
                consecutive = 0;
                if let Some(pm) = prev_match {
                    let gap = (hi - pm - 1) as i32;
                    bonus -= gap.min(8);
                }
            }
            if hb == needle[ni] {
                bonus += 1;
            }
            score += bonus;
            prev_match = Some(hi);
            ni += 1;
            if ni == needle.len() {
                score -= ((haystack.len() - needle.len()) as i32).min(40);
                return Some(score);
            }
            target = needle[ni].to_ascii_lowercase();
        }
    }
    None
}
