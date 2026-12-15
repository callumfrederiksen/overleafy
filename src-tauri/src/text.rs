//! Text encodings. Overleafy edits UTF-8; older projects are often Latin-1
//! or Windows-1252 (inputenc latin1), and a binary file can carry a .tex
//! name. Those are refused with a message the UI understands, instead of
//! being opened and silently mangled on the next save.

use crate::error::{Error, Result};

const BOM: &[u8] = b"\xEF\xBB\xBF";

/// UTF-8 text without a byte-order mark, or an error starting "BINARY:" or
/// "NOT_UTF8:" followed by a human message.
pub fn decode(path: &str, bytes: &[u8]) -> Result<String> {
    let bytes = bytes.strip_prefix(BOM).unwrap_or(bytes);
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(text.to_string()),
        Err(_) if looks_binary(bytes) => Err(Error::msg(format!("BINARY:{path} is not a text file."))),
        Err(_) => Err(Error::msg(format!(
            "NOT_UTF8:{path} is not UTF-8 (it looks like Latin-1 or Windows-1252). Convert it to UTF-8 to edit it?"
        ))),
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|&b| b == 0)
}

/// Windows-1252 bytes 0x80 to 0x9F; the rest of the range is Latin-1.
const CP1252: [char; 32] = [
    '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8D}', 'Ž', '\u{8F}', '\u{90}', '‘', '’', '“',
    '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9D}', 'ž', 'Ÿ',
];

/// Re-encodes Windows-1252 (a superset of printable Latin-1) as UTF-8, and
/// points `\usepackage[latin1]{inputenc}` at utf8 so it still compiles.
pub fn from_windows_1252(bytes: &[u8]) -> String {
    let text: String = bytes
        .iter()
        .map(|&b| match b {
            0x80..=0x9F => CP1252[(b - 0x80) as usize],
            _ => b as char,
        })
        .collect();
    let mut out = text;
    for old in ["[latin1]{inputenc}", "[latin9]{inputenc}", "[ansinew]{inputenc}", "[cp1252]{inputenc}"] {
        out = out.replace(old, "[utf8]{inputenc}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_and_strips_the_bom() {
        assert_eq!(decode("a.tex", "héllo".as_bytes()).unwrap(), "héllo");
        assert_eq!(decode("a.tex", b"\xEF\xBB\xBF\\section{x}").unwrap(), "\\section{x}");
        assert_eq!(decode("a.tex", b"\xEF\xBB\xBF").unwrap(), "");
    }

    #[test]
    fn refuses_latin1_and_binary() {
        assert!(decode("a.tex", b"caf\xE9").unwrap_err().0.starts_with("NOT_UTF8:a.tex"));
        assert!(decode("a.tex", b"\x89PNG\r\n\x1a\n\x00\x00").unwrap_err().0.starts_with("BINARY:"));
    }

    #[test]
    fn converts_windows_1252() {
        assert_eq!(
            from_windows_1252(b"\\usepackage[latin1]{inputenc}\nCaf\xE9 \x93quoted\x94 \x80 5"),
            "\\usepackage[utf8]{inputenc}\nCafé “quoted” € 5"
        );
    }
}
