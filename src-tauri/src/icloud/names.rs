//! Folder names, between how the app writes them and how IMAP does.

use base64::alphabet;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine as _;

use crate::gmail::JUNK_PREFIX;

/// Where the app's sections of Junk live on the server. iCloud's own Junk
/// folder is its spam folder and empties itself after 30 days, so discarded
/// mail the user may want again can't go inside it.
pub const JUNK_ROOT: &str = "pgeon Junk";
/// What it was called when the app was Glacier. The app renames it, and still
/// knows it by this name if the server wouldn't.
pub const OLD_JUNK_ROOT: &str = "Glacier Junk";

/// IMAP's own flavour of UTF-7: base64 with `,` for `/`, and no padding.
const B64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::IMAP_MUTF7,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

pub fn encode_utf7(s: &str) -> String {
    fn flush(run: &mut Vec<u16>, out: &mut String) {
        if run.is_empty() {
            return;
        }
        let bytes: Vec<u8> = run.iter().flat_map(|u| u.to_be_bytes()).collect();
        out.push('&');
        out.push_str(&B64.encode(bytes));
        out.push('-');
        run.clear();
    }
    let mut out = String::new();
    let mut run: Vec<u16> = Vec::new();
    for c in s.chars() {
        if (' '..='~').contains(&c) {
            flush(&mut run, &mut out);
            out.push(c);
            if c == '&' {
                out.push('-');
            }
        } else {
            let mut buf = [0u16; 2];
            run.extend_from_slice(c.encode_utf16(&mut buf));
        }
    }
    flush(&mut run, &mut out);
    out
}

pub fn decode_utf7(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('-') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let code = &after[..end];
        if code.is_empty() {
            out.push('&');
        } else if let Ok(bytes) = B64.decode(code) {
            let units: Vec<u16> = bytes.chunks_exact(2).map(|b| u16::from_be_bytes([b[0], b[1]])).collect();
            out.push_str(&String::from_utf16_lossy(&units));
        } else {
            // Not really UTF-7: a server that sent the name as it is.
            out.push_str(&rest[start..start + end + 2]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// The app's name for a folder on the server.
pub fn from_wire(wire: &str, delimiter: &str) -> String {
    let path = if delimiter.is_empty() {
        decode_utf7(wire)
    } else {
        wire.split(delimiter).map(decode_utf7).collect::<Vec<_>>().join("/")
    };
    for root in [JUNK_ROOT, OLD_JUNK_ROOT] {
        if path.eq_ignore_ascii_case(root) {
            return JUNK_PREFIX.trim_end_matches('/').to_string();
        }
        if path.get(..root.len() + 1).is_some_and(|head| head.eq_ignore_ascii_case(&format!("{root}/"))) {
            return format!("{JUNK_PREFIX}{}", &path[root.len() + 1..]);
        }
    }
    path
}

/// The server's name for a folder of the app's.
pub fn to_wire(name: &str, delimiter: &str) -> String {
    let path = match name.strip_prefix(JUNK_PREFIX) {
        Some(section) => format!("{JUNK_ROOT}/{section}"),
        None if name == JUNK_PREFIX.trim_end_matches('/') => JUNK_ROOT.to_string(),
        None => name.to_string(),
    };
    path.split('/')
        .map(|part| {
            // A name that holds the server's separator would become two folders.
            let part = if delimiter == "/" || delimiter.is_empty() { part.to_string() } else { part.replace(delimiter, " ") };
            encode_utf7(part.trim())
        })
        .collect::<Vec<_>>()
        .join(if delimiter.is_empty() { "/" } else { delimiter })
}

/// An IMAP quoted string.
pub fn quote(s: &str) -> String {
    let clean: String = s.chars().filter(|c| !matches!(c, '\r' | '\n' | '\0')).collect();
    format!("\"{}\"", clean.replace('\\', "\\\\").replace('"', "\\\""))
}

/// UIDs as an IMAP set, runs folded: `1:4,9`.
pub fn uid_set(uids: &[u32]) -> String {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < sorted.len() {
        let start = sorted[i];
        let mut end = start;
        while i + 1 < sorted.len() && sorted[i + 1] == end + 1 {
            i += 1;
            end = sorted[i];
        }
        out.push(if start == end { start.to_string() } else { format!("{start}:{end}") });
        i += 1;
    }
    out.join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf7_round_trips() {
        for s in ["Receipts", "Q&A", "Été", "日本語", "Travel ✈ 🧳", "a & b – c"] {
            assert_eq!(decode_utf7(&encode_utf7(s)), s, "{s}");
        }
        // The RFC's own example.
        assert_eq!(encode_utf7("~peter/mail/台北/日本語"), "~peter/mail/&U,BTFw-/&ZeVnLIqe-");
        assert_eq!(encode_utf7("Q&A"), "Q&-A");
        assert_eq!(decode_utf7("plain & odd"), "plain & odd");
    }

    #[test]
    fn junk_sections_stay_out_of_iclouds_own_junk() {
        assert_eq!(to_wire("Junk/Promotions", "/"), "pgeon Junk/Promotions");
        for root in ["pgeon Junk", "Glacier Junk"] {
            assert_eq!(from_wire(&format!("{root}/Promotions"), "/"), "Junk/Promotions");
            assert_eq!(from_wire(root, "/"), "Junk");
        }
        assert_eq!(from_wire("Receipts.Uber", "."), "Receipts/Uber");
        assert_eq!(to_wire("Receipts/Uber v2.0", "."), "Receipts.Uber v2 0");
    }

    #[test]
    fn uids_fold_into_runs() {
        assert_eq!(uid_set(&[3, 1, 2, 9, 9, 11]), "1:3,9,11");
    }

    #[test]
    fn quoting_cannot_be_broken_out_of() {
        assert_eq!(quote("a\"b\\c\r\nd"), r#""a\"b\\cd""#);
    }
}
