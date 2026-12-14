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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub root: String,
    pub name: String,
    pub main_file: String,
    pub files: Vec<String>,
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
    for component in rel_path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            _ => return Err(Error::msg(format!("Path escapes the project: {rel}"))),
        }
    }
    Ok(root.join(rel_path))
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

pub fn detect_main_file(root: &Path, files: &[String]) -> String {
    if files.iter().any(|f| f == "main.tex") {
        return "main.tex".into();
    }
    let tex: Vec<&String> = files.iter().filter(|f| f.ends_with(".tex")).collect();
    for file in &tex {
        if let Ok(text) = std::fs::read_to_string(root.join(file)) {
            if text.lines().any(|l| l.trim_start().starts_with("\\documentclass")) {
                return (*file).clone();
            }
        }
    }
    tex.first().map(|f| (*f).clone()).unwrap_or_else(|| "main.tex".into())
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
