//! Projects on disk: where they live, which files they have, and the list
//! of recently opened ones. Mirrors dev-server/server.mjs.

use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Folders never shown as project files.
const HIDDEN: &[&str] = &[".git", ".overleafy", "node_modules", ".DS_Store"];
/// Where the engine writes output, and where the last good PDF is kept.
pub const BUILD_DIR: &str = ".overleafy/build";
pub const VIEW_DIR: &str = ".overleafy/view";

pub const TEMPLATE: &str = include_str!("../../templates/article/main.tex");

/// Writes a new project's files: a template's (paths checked to stay inside
/// the project) or the starter article.
pub fn write_template(root: &Path, name: &str, files: Option<&std::collections::BTreeMap<String, String>>) -> Result<()> {
    let Some(files) = files.filter(|f| !f.is_empty()) else {
        std::fs::write(root.join("main.tex"), TEMPLATE.replace("{{title}}", name))?;
        return Ok(());
    };
    for (path, text) in files {
        let abs = resolve_in(root, path)?;
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(abs, text)?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub root: String,
    pub name: String,
    pub main_file: String,
    pub files: Vec<String>,
    pub settings: ProjectSettings,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub root: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub opened_at: Option<u64>,
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

pub fn projects_dir() -> PathBuf {
    std::env::var_os("OVERLEAFY_PROJECTS")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("Overleafy"))
}

fn config_dir() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"))
        .join("overleafy")
}

pub fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        home()
    } else if let Some(rest) = path.strip_prefix("~/") {
        home().join(rest)
    } else {
        PathBuf::from(path)
    }
}

pub fn name_of(root: &Path) -> String {
    root.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| root.to_string_lossy().into_owned())
}

/// Resolves a project-relative path, refusing anything that could leave the
/// project (absolute paths and `..`).
pub fn resolve_in(root: &Path, rel: &str) -> Result<PathBuf> {
    if rel.is_empty() {
        return Err(Error::msg("Missing path"));
    }
    let rel_path = Path::new(rel);
    for (i, component) in rel_path.components().enumerate() {
        match component {
            // Git's own folder is off limits: a hook written there would run
            // on the next save. So is Overleafy's build folder.
            Component::Normal(name) if i == 0 && (name == ".git" || name == ".overleafy") => {
                return Err(Error::msg(format!("{rel} is not part of the project's files")));
            }
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(Error::msg(format!("Path escapes the project: {rel}"))),
        }
    }
    let abs = root.join(rel_path);
    // A symlink inside the project must not lead outside it.
    if let Ok(canonical_root) = std::fs::canonicalize(root) {
        let mut existing = abs.as_path();
        while !existing.exists() {
            match existing.parent() {
                Some(parent) => existing = parent,
                None => break,
            }
        }
        if let Ok(real) = std::fs::canonicalize(existing) {
            if !real.starts_with(&canonical_root) {
                return Err(Error::msg(format!("{rel} points outside the project")));
            }
        }
    }
    Ok(abs)
}

pub fn list_files(root: &Path) -> Result<Vec<String>> {
    fn walk(dir: &Path, base: &str, out: &mut Vec<String>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if HIDDEN.contains(&name.as_str()) {
                continue;
            }
            let rel = if base.is_empty() { name.clone() } else { format!("{base}/{name}") };
            let kind = entry.file_type()?;
            if kind.is_dir() {
                walk(&entry.path(), &rel, out)?;
            } else if kind.is_file() {
                out.push(rel);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, "", &mut out)?;
    out.sort();
    Ok(out)
}

/// Picks the file to compile: a .tex with \documentclass and
/// \begin{document}, preferring the project root, conventional names and
/// files that other files point at with `% !TEX root = ...`.
pub fn detect_main_file(root: &Path, files: &[String]) -> String {
    let tex: Vec<&String> = files.iter().filter(|f| f.ends_with(".tex")).collect();
    let mut best: Option<(i32, &String)> = None;
    let mut pointed: Vec<String> = Vec::new();
    for file in &tex {
        let Ok(text) = read_text_lossy(&root.join(file)) else { continue };
        if let Some(target) = magic_root(&text) {
            let dir = Path::new(file.as_str()).parent().unwrap_or(Path::new(""));
            pointed.push(normalize(&dir.join(target)));
        }
        let code: Vec<&str> = text.lines().map(|l| l.split('%').next().unwrap_or("")).collect();
        if !code.iter().any(|l| l.contains("\\documentclass")) {
            continue;
        }
        let mut score = 0;
        if code.iter().any(|l| l.contains("\\begin{document}")) {
            score += 8;
        }
        if !file.contains('/') {
            score += 4;
        }
        let stem = file.rsplit('/').next().unwrap_or(file).trim_end_matches(".tex");
        if ["main", "thesis", "paper", "report", "article", "manuscript", "dissertation", "document"].contains(&stem) {
            score += 3;
        }
        if best.map(|(b, _)| score > b).unwrap_or(true) {
            best = Some((score, file));
        }
    }
    if let Some(target) = pointed.iter().find(|p| files.contains(p)) {
        return target.clone();
    }
    if let Some((_, file)) = best {
        return file.clone();
    }
    tex.first().map(|f| (*f).clone()).unwrap_or_else(|| "main.tex".into())
}

/// The target of a `% !TEX root = ../main.tex` comment in the first lines.
pub fn magic_root(text: &str) -> Option<String> {
    for line in text.lines().take(20) {
        let line = line.trim_start();
        let Some(rest) = line.strip_prefix('%') else { continue };
        let rest = rest.trim_start();
        let Some(rest) = rest.strip_prefix("!TEX").or_else(|| rest.strip_prefix("!TeX")) else { continue };
        let rest = rest.trim_start();
        let lower = rest.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("root").map(|_| &rest[4..]) {
            let value = value.trim_start().strip_prefix('=')?.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// Joins `a/b/../c` into `a/c` without touching the disk.
fn normalize(path: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(p) => parts.push(p.to_string_lossy().into_owned()),
            _ => {}
        }
    }
    parts.join("/")
}

/// Reads a file as text, replacing invalid UTF-8, for detection only.
fn read_text_lossy(path: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8_lossy(&std::fs::read(path)?).into_owned())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSettings {
    pub main_file: String,
    pub engine: String,
    pub shell_escape: bool,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        ProjectSettings { main_file: String::new(), engine: "auto".into(), shell_escape: false }
    }
}

fn settings_path(root: &Path) -> PathBuf {
    root.join(".overleafy").join("project.json")
}

/// Loads .overleafy/project.json, filling in a detected main file when it is
/// missing or no longer exists.
pub fn load_settings(root: &Path, files: &[String]) -> ProjectSettings {
    let mut settings: ProjectSettings = std::fs::read_to_string(settings_path(root))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    if !files.contains(&settings.main_file) {
        settings.main_file = detect_main_file(root, files);
    }
    if !["auto", "pdflatex", "xelatex", "lualatex"].contains(&settings.engine.as_str()) {
        settings.engine = "auto".into();
    }
    settings
}

pub fn save_settings(root: &Path, settings: &ProjectSettings) -> Result<()> {
    let path = settings_path(root);
    std::fs::create_dir_all(path.parent().unwrap())?;
    std::fs::write(path, serde_json::to_string_pretty(settings)?)?;
    Ok(())
}

/// `dir/name`, or `dir/name (2).ext` and so on if that is taken.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap()
}

/// Copies a file or a folder tree. Symlinks are copied as what they point at.
pub fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

/// Makes sure build output is ignored by the project's Git repo.
pub fn ensure_gitignore(root: &Path) -> Result<()> {
    let path = root.join(".gitignore");
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if !current.lines().any(|l| l.trim() == ".overleafy/") {
        let mut next = current.clone();
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(".overleafy/\n");
        std::fs::write(&path, next)?;
    }
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn read_recent() -> Vec<ProjectSummary> {
    std::fs::read_to_string(config_dir().join("recent.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn remember(root: &Path) -> Result<()> {
    let root_str = root.to_string_lossy().into_owned();
    let mut recent: Vec<ProjectSummary> = read_recent().into_iter().filter(|p| p.root != root_str).collect();
    recent.insert(0, ProjectSummary { root: root_str, name: name_of(root), opened_at: Some(now_ms()) });
    recent.truncate(20);
    std::fs::create_dir_all(config_dir())?;
    std::fs::write(config_dir().join("recent.json"), serde_json::to_string_pretty(&recent)?)?;
    Ok(())
}

pub fn list_projects() -> Vec<ProjectSummary> {
    let recent: Vec<ProjectSummary> = read_recent().into_iter().filter(|p| Path::new(&p.root).is_dir()).collect();
    let mut found: Vec<ProjectSummary> = std::fs::read_dir(projects_dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| ProjectSummary {
            root: e.path().to_string_lossy().into_owned(),
            name: e.file_name().to_string_lossy().into_owned(),
            opened_at: None,
        })
        .filter(|p| !recent.iter().any(|r| r.root == p.root))
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    recent.into_iter().chain(found).collect()
}

pub fn valid_project_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_alphanumeric() || c == '_')
        && name.chars().all(|c| c.is_alphanumeric() || " _.-".contains(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_paths_outside_the_project() {
        let root = Path::new("/p");
        assert!(resolve_in(root, "chapters/intro.tex").is_ok());
        assert!(resolve_in(root, "./main.tex").is_ok());
        assert!(resolve_in(root, "../etc/passwd").is_err());
        assert!(resolve_in(root, "a/../../b").is_err());
        assert!(resolve_in(root, "/etc/passwd").is_err());
        assert!(resolve_in(root, "").is_err());
        assert!(resolve_in(root, ".git/hooks/post-commit").is_err());
        assert!(resolve_in(root, ".overleafy/project.json").is_err());
        assert!(resolve_in(root, "chapters/.gitkeep").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_out_of_the_project() {
        let dir = std::env::temp_dir().join(format!("overleafy-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("p/inner")).unwrap();
        std::os::unix::fs::symlink("/etc", dir.join("p/etc")).unwrap();
        std::os::unix::fs::symlink(dir.join("p/inner"), dir.join("p/alias")).unwrap();
        let root = dir.join("p");
        assert!(resolve_in(&root, "etc/hostname").is_err());
        assert!(resolve_in(&root, "etc/new-file").is_err());
        assert!(resolve_in(&root, "alias/a.tex").is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_magic_root_comments() {
        assert_eq!(magic_root("% !TEX root = ../main.tex\n\\chapter{A}"), Some("../main.tex".into()));
        assert_eq!(magic_root("%!TeX root=thesis.tex"), Some("thesis.tex".into()));
        assert_eq!(magic_root("% !TEX program = xelatex"), None);
        assert_eq!(magic_root("\\chapter{A}"), None);
        assert_eq!(magic_root("% A thesis chapter\n% !TEX root = main.tex"), Some("main.tex".into()));
    }

    #[test]
    fn detects_the_main_file() {
        let dir = std::env::temp_dir().join(format!("overleafy-detect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("chapters")).unwrap();
        std::fs::create_dir_all(dir.join("old")).unwrap();
        std::fs::write(dir.join("thesis.tex"), "\\documentclass{report}\n\\begin{document}\n\\include{chapters/intro}\n\\end{document}").unwrap();
        std::fs::write(dir.join("chapters/intro.tex"), "% !TEX root = ../thesis.tex\n\\chapter{Intro}").unwrap();
        std::fs::write(dir.join("old/draft.tex"), "\\documentclass{article}\n\\begin{document}x\\end{document}").unwrap();
        std::fs::write(dir.join("preamble.tex"), "% \\documentclass{article} in a comment\n\\usepackage{x}").unwrap();
        let files = list_files(&dir).unwrap();
        assert_eq!(detect_main_file(&dir, &files), "thesis.tex");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn makes_unique_names() {
        let dir = std::env::temp_dir().join(format!("overleafy-unique-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unique_path(&dir, "fig.png"), dir.join("fig.png"));
        std::fs::write(dir.join("fig.png"), "").unwrap();
        assert_eq!(unique_path(&dir, "fig.png"), dir.join("fig (2).png"));
        std::fs::write(dir.join("fig (2).png"), "").unwrap();
        assert_eq!(unique_path(&dir, "fig.png"), dir.join("fig (3).png"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_templates_inside_the_project_only() {
        let root = std::env::temp_dir().join(format!("overleafy-tpl-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let mut files = std::collections::BTreeMap::new();
        files.insert("chapters/a.tex".to_string(), "x".to_string());
        write_template(&root, "T", Some(&files)).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("chapters/a.tex")).unwrap(), "x");
        files.insert("../escape.tex".to_string(), "y".to_string());
        assert!(write_template(&root, "T", Some(&files)).is_err());
        assert!(!root.parent().unwrap().join("escape.tex").exists());
        write_template(&root, "Mine", None).unwrap();
        assert!(std::fs::read_to_string(root.join("main.tex")).unwrap().contains("Mine"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checks_project_names() {
        assert!(valid_project_name("thesis"));
        assert!(valid_project_name("Lab report 2"));
        assert!(!valid_project_name("../x"));
        assert!(!valid_project_name(".hidden"));
        assert!(!valid_project_name(""));
    }
}
