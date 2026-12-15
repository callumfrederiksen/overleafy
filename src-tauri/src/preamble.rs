//! A cached preamble. The packages a document loads are dumped once into a
//! TeX format, so each compile starts with them loaded instead of reading
//! them all again: on a thesis this takes about a third off every compile.
//!
//! pdfLaTeX only: XeLaTeX and LuaLaTeX cannot reliably dump loaded fonts.
//! The format is rebuilt in the background whenever the preamble, or a
//! project file it reads (a macros file, a local .sty), changes. A new
//! format is checked on first use and dropped if it misbehaves, so the
//! cache can only make compiles faster, never different.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// Where formats live, apart from the build folder a compile may be using.
pub const FMT_DIR: &str = ".overleafy/fmt";
const STATE_FILE: &str = "preamble.json";
/// The format's name. pdfTeX is given this bare name and finds the file
/// through TEXFORMATS: given a path, it tries to write a temporary file
/// named after that path inside the build folder, and fails.
pub const FMT_NAME: &str = "overleafy-preamble";

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Built, not yet used by a compile.
    #[default]
    Ready,
    /// Used once and gave the same result as a normal compile.
    Verified,
    /// This preamble cannot be dumped; compile normally until it changes.
    Failed,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct State {
    pub key: u64,
    /// Project files the preamble reads besides the main file.
    pub deps: Vec<String>,
    pub status: Status,
}

/// The preamble: the main file up to its first uncommented \begin{document}.
pub fn preamble_of(text: &str) -> Option<&str> {
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let code = line.split('%').next().unwrap_or("");
        if let Some(i) = code.find("\\begin{document}") {
            return Some(&text[..offset + i]);
        }
        offset += line.len();
    }
    None
}

/// Identifies a preamble and the files it reads; a format is valid while
/// this stays the same.
pub fn key(root: &Path, main_text: &str, deps: &[String]) -> Option<u64> {
    let preamble = preamble_of(main_text)?;
    let mut hasher = DefaultHasher::new();
    preamble.hash(&mut hasher);
    for dep in deps {
        dep.hash(&mut hasher);
        std::fs::read(root.join(dep)).unwrap_or_default().hash(&mut hasher);
    }
    Some(hasher.finish())
}

pub fn load(root: &Path) -> Option<State> {
    let bytes = std::fs::read(root.join(FMT_DIR).join(STATE_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn save(root: &Path, state: &State) {
    let dir = root.join(FMT_DIR);
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(json) = serde_json::to_vec_pretty(state) {
        let _ = std::fs::write(dir.join(STATE_FILE), json);
    }
}

pub fn set_status(root: &Path, status: Status) {
    if let Some(mut state) = load(root) {
        state.status = status;
        save(root, &state);
    }
}

/// What to do about the format for this compile.
pub enum Plan {
    /// Compile with the format.
    Use { verified: bool },
    /// Compile normally; build a format for this preamble afterwards.
    Build,
    /// Compile normally.
    Skip,
}

pub fn plan(root: &Path, main_text: &str, engine: &str) -> Plan {
    if engine != "pdflatex" || preamble_of(main_text).is_none() {
        return Plan::Skip;
    }
    let state = load(root).unwrap_or_default();
    let Some(current) = key(root, main_text, &state.deps) else { return Plan::Skip };
    if current != state.key {
        return Plan::Build;
    }
    match state.status {
        Status::Failed => Plan::Skip,
        _ if !fmt_file(root).exists() => Plan::Build,
        status => Plan::Use { verified: status == Status::Verified },
    }
}

pub fn fmt_file(root: &Path) -> PathBuf {
    root.join(FMT_DIR).join(format!("{FMT_NAME}.fmt"))
}

/// The latexmk option that makes it run pdfLaTeX from the format.
pub fn latexmk_arg() -> String {
    format!("-pdflatex=pdflatex -fmt={FMT_NAME} %O %S")
}

/// TEXFORMATS for a compile from the format: its folder, then TeX's own
/// (the trailing colon). Relative, as latexmk runs in the project folder.
pub fn texformats() -> String {
    format!("{FMT_DIR}:")
}

/// A log that says the format itself could not be loaded (TeX Live was
/// updated since it was built, or the file is damaged).
pub fn format_broken(log: &str) -> bool {
    log.contains("Fatal format file error") || log.contains("I can't find the format file")
}

/// Dumps the preamble of `main_file` into .overleafy/fmt/preamble.fmt.
/// Runs in the background; a failure only means compiles stay as they were.
pub async fn build(root: PathBuf, main_file: String, main_text: String, path_env: String) {
    let dir = root.join(FMT_DIR);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let child = Command::new("pdflatex")
        .args(["-ini", "-recorder", "-interaction=nonstopmode", "-halt-on-error"])
        .arg(format!("-jobname={FMT_NAME}-new"))
        .arg(format!("-output-directory={FMT_DIR}"))
        .args(["&pdflatex", "mylatexformat.ltx", &main_file])
        .current_dir(&root)
        .env("PATH", path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status();
    let new = dir.join(format!("{FMT_NAME}-new.fmt"));
    let ok = matches!(tokio::time::timeout(Duration::from_secs(120), child).await, Ok(Ok(s)) if s.success()) && new.exists();
    let deps = if ok { project_inputs(&root, &dir.join(format!("{FMT_NAME}-new.fls")), &main_file) } else { Vec::new() };
    let key = key(&root, &main_text, &deps).unwrap_or_default();
    if ok && std::fs::rename(&new, fmt_file(&root)).is_ok() {
        save(&root, &State { key, deps, status: Status::Ready });
    } else {
        save(&root, &State { key, deps: Vec::new(), status: Status::Failed });
    }
}

/// Project files (other than the main file) read while dumping, from the
/// recorder's .fls: a macros file or a local .sty in the preamble.
fn project_inputs(root: &Path, fls: &Path, main_file: &str) -> Vec<String> {
    let text = std::fs::read_to_string(fls).unwrap_or_default();
    let root_str = root.to_string_lossy();
    let mut deps: Vec<String> = text
        .lines()
        .filter_map(|l| l.strip_prefix("INPUT "))
        .filter_map(|p| {
            let rel = if let Some(rest) = p.strip_prefix(root_str.as_ref()) {
                rest.trim_start_matches('/')
            } else if p.starts_with('/') {
                return None;
            } else {
                p
            };
            let rel = rel.trim_start_matches("./");
            (rel != main_file && !rel.starts_with(".overleafy") && !rel.is_empty()).then(|| rel.to_string())
        })
        .collect();
    deps.sort();
    deps.dedup();
    deps
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_preamble() {
        let doc = "\\documentclass{article}\n% \\begin{document} in a comment\n\\usepackage{x}\n\\begin{document}\nHi\n";
        assert_eq!(preamble_of(doc), Some("\\documentclass{article}\n% \\begin{document} in a comment\n\\usepackage{x}\n"));
        assert_eq!(preamble_of("\\section{A chapter}"), None);
    }

    #[test]
    fn the_key_ignores_the_body_but_not_the_preamble_or_its_files() {
        let dir = std::env::temp_dir().join(format!("overleafy-fmt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("macros.tex"), "\\newcommand\\R{x}").unwrap();
        let deps = vec!["macros.tex".to_string()];
        let a = key(&dir, "\\documentclass{article}\n\\begin{document}\nOne\n", &deps);
        let b = key(&dir, "\\documentclass{article}\n\\begin{document}\nTwo\n", &deps);
        let c = key(&dir, "\\documentclass{report}\n\\begin{document}\nOne\n", &deps);
        assert_eq!(a, b);
        assert_ne!(a, c);
        std::fs::write(dir.join("macros.tex"), "\\newcommand\\R{y}").unwrap();
        assert_ne!(a, key(&dir, "\\documentclass{article}\n\\begin{document}\nOne\n", &deps));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_project_inputs_from_the_recorder() {
        let dir = std::env::temp_dir().join(format!("overleafy-fls-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fls = dir.join("x.fls");
        std::fs::write(
            &fls,
            format!(
                "PWD {0}\nINPUT /usr/share/texmf-dist/tex/latex/base/article.cls\nINPUT ./main.tex\nINPUT main.tex\nINPUT ./macros.tex\nINPUT {0}/style/my.sty\nINPUT .overleafy/fmt/x.aux\n",
                dir.display()
            ),
        )
        .unwrap();
        assert_eq!(project_inputs(&dir, &fls, "main.tex"), vec!["macros.tex", "style/my.sty"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_pdflatex_documents_with_a_preamble_get_a_format() {
        let dir = std::env::temp_dir().join(format!("overleafy-plan-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(matches!(plan(&dir, "\\documentclass{article}\\begin{document}", "xelatex"), Plan::Skip));
        assert!(matches!(plan(&dir, "no preamble", "pdflatex"), Plan::Skip));
        assert!(matches!(plan(&dir, "\\documentclass{article}\\begin{document}", "pdflatex"), Plan::Build));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
