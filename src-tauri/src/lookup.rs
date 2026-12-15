//! Looking up a reference online: a DOI at doi.org (BibTeX by content
//! negotiation) or an ISBN at Open Library (JSON). Uses the curl that every
//! Arch system has. Nothing else in Overleafy touches the network, and this
//! runs only when the user asks.

use crate::error::{Error, Result};
use tokio::process::Command;

pub const OFFLINE: &str =
    "You're offline. Looking up a reference needs the internet; everything else works without it.";

/// The URL and Accept header for a lookup, or an error for a bad id.
pub fn request(kind: &str, id: &str) -> Result<(String, &'static str)> {
    match kind {
        "doi" => {
            if !valid_doi(id) {
                return Err(Error::msg(format!("{id} is not a DOI")));
            }
            Ok((format!("https://doi.org/{}", encode_path(id)), "application/x-bibtex; charset=utf-8"))
        }
        "isbn" => {
            if !(id.len() == 10 || id.len() == 13) || !id.chars().all(|c| c.is_ascii_digit() || c == 'X') {
                return Err(Error::msg(format!("{id} is not an ISBN")));
            }
            Ok((
                format!("https://openlibrary.org/api/books?bibkeys=ISBN:{id}&format=json&jscmd=data"),
                "application/json",
            ))
        }
        _ => Err(Error::msg(format!("Unknown kind of reference {kind}"))),
    }
}

fn valid_doi(id: &str) -> bool {
    id.starts_with("10.") && id.contains('/') && id.len() < 300 && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Percent-encodes everything but the characters DOIs use unescaped.
fn encode_path(id: &str) -> String {
    let mut out = String::new();
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~/:;()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// What a finished curl run means for the user.
pub fn outcome(exit: Option<i32>, body: &str, status: u16, kind: &str, id: &str) -> Result<String> {
    match exit {
        Some(0) => {}
        // Could not resolve, connect, timed out, TLS handshake, no route.
        Some(5 | 6 | 7 | 28 | 35 | 45 | 56) => return Err(Error::msg(OFFLINE)),
        _ => return Err(Error::msg(format!("Looking up {id} failed. Try again in a moment."))),
    }
    let what = if kind == "doi" { "DOI" } else { "ISBN" };
    match status {
        200..=299 => {}
        404 => return Err(Error::msg(format!("No record found for {what} {id}. Check it for typos."))),
        429 | 503 => return Err(Error::msg("The lookup service is busy. Try again in a minute.")),
        _ => return Err(Error::msg(format!("Looking up {id} failed (the service answered {status})."))),
    }
    if kind == "isbn" && body.trim() == "{}" {
        return Err(Error::msg(format!("No record found for {what} {id}. Check it for typos.")));
    }
    Ok(body.to_string())
}

pub async fn fetch(kind: &str, id: &str) -> Result<String> {
    let (url, accept) = request(kind, id)?;
    let output = Command::new("curl")
        .args(["--silent", "--location", "--max-time", "15", "--max-filesize", "2000000"])
        .args(["--user-agent", "Overleafy (LaTeX editor)", "--header"])
        .arg(format!("Accept: {accept}"))
        .args(["--write-out", "\n%{http_code}", "--proto", "=https", "--proto-redir", "=https"])
        .arg(&url)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| Error::msg(format!("Could not run curl: {e}")))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let (body, status) = text.rsplit_once('\n').unwrap_or(("", &text));
    outcome(output.status.code(), body, status.trim().parse().unwrap_or(0), kind, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_requests_only_for_valid_ids() {
        assert!(request("doi", "10.1000/a b").is_err());
        assert!(request("doi", "not-a-doi").is_err());
        assert_eq!(request("doi", "10.1000/a#b").unwrap().0, "https://doi.org/10.1000/a%23b");
        let (url, accept) = request("doi", "10.1002/(SICI)1097-0258<1::AID>3.0.CO;2-X").unwrap();
        assert_eq!(url, "https://doi.org/10.1002/(SICI)1097-0258%3C1::AID%3E3.0.CO;2-X");
        assert!(accept.contains("bibtex"));
        assert!(request("isbn", "9780201134476").unwrap().0.contains("ISBN:9780201134476"));
        assert!(request("isbn", "97802011344&x=1").is_err());
        assert!(request("url", "https://example.com").is_err());
    }

    #[test]
    fn explains_failures() {
        assert_eq!(outcome(Some(6), "", 0, "doi", "10.1/x").unwrap_err().to_string(), OFFLINE);
        assert!(outcome(Some(0), "", 404, "doi", "10.1/x").unwrap_err().to_string().contains("No record found for DOI"));
        assert!(outcome(Some(0), "{}", 200, "isbn", "123").unwrap_err().to_string().contains("No record"));
        assert_eq!(outcome(Some(0), "@article{x,}", 200, "doi", "10.1/x").unwrap(), "@article{x,}");
    }
}
