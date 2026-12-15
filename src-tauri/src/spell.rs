//! Hunspell dictionaries installed with pacman (hunspell-en_gb and friends),
//! read from disk for the editor's spell checker. Nothing is downloaded.

use crate::error::{Error, Result};
use serde::Serialize;
use std::path::PathBuf;

const DIRS: [&str; 2] = ["/usr/share/hunspell", "/usr/share/myspell/dicts"];

fn dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("OVERLEAFY_HUNSPELL_DIR").map(PathBuf::from).into_iter().collect();
    dirs.extend(DIRS.iter().map(PathBuf::from));
    dirs
}

/// Language codes with both a .dic and an .aff file, e.g. "en_GB".
pub fn list() -> Vec<String> {
    let mut langs = Vec::new();
    for dir in dirs() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(lang) = name.strip_suffix(".dic") {
                if valid(lang) && dir.join(format!("{lang}.aff")).exists() && !langs.iter().any(|l| l == lang) {
                    langs.push(lang.to_string());
                }
            }
        }
    }
    langs.sort();
    langs
}

#[derive(Serialize)]
pub struct Dictionary {
    pub aff: String,
    pub dic: String,
}

pub fn load(lang: &str) -> Result<Dictionary> {
    if !valid(lang) {
        return Err(Error::msg("Bad dictionary name"));
    }
    for dir in dirs() {
        let (aff, dic) = (dir.join(format!("{lang}.aff")), dir.join(format!("{lang}.dic")));
        if aff.exists() && dic.exists() {
            // Most dictionaries are UTF-8; a few older ones are Latin-1.
            let read = |p: PathBuf| std::fs::read(p).map(|b| String::from_utf8(b.clone()).unwrap_or_else(|_| b.iter().map(|&c| c as char).collect()));
            return Ok(Dictionary { aff: read(aff)?, dic: read(dic)? });
        }
    }
    Err(Error::msg(format!(
        "No {lang} dictionary is installed. Install it with: sudo pacman -S {}",
        package_for(lang)
    )))
}

/// The Arch package for a dictionary: hunspell-en_gb, hunspell-de...
fn package_for(lang: &str) -> String {
    let lower = lang.to_lowercase();
    match lower.split('_').next().unwrap_or("") {
        "en" | "es" => format!("hunspell-{lower}"),
        "fr" => "hunspell-fr-comprehensive".into(),
        base => format!("hunspell-{base}"),
    }
}

fn valid(lang: &str) -> bool {
    !lang.is_empty() && lang.len() < 32 && lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_loads_dictionaries() {
        let dir = std::env::temp_dir().join(format!("overleafy-dict-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("en_GB.aff"), "SET UTF-8\n").unwrap();
        std::fs::write(dir.join("en_GB.dic"), "1\ncolour\n").unwrap();
        std::fs::write(dir.join("orphan.dic"), "1\nx\n").unwrap();
        std::env::set_var("OVERLEAFY_HUNSPELL_DIR", &dir);
        assert!(list().contains(&"en_GB".to_string()));
        assert!(!list().contains(&"orphan".to_string()));
        assert_eq!(load("en_GB").unwrap().dic, "1\ncolour\n");
        assert!(load("../etc/passwd").is_err());
        assert_eq!(package_for("en_GB"), "hunspell-en_gb");
        assert_eq!(package_for("de_DE"), "hunspell-de");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
