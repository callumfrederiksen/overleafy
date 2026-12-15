//! The compile service: runs latexmk in the background, cancels a stale run
//! when a newer one starts, and keeps a stable copy of the last good PDF.

use crate::error::Result;
use crate::project::{ProjectSettings, BUILD_DIR, VIEW_DIR};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileResult {
    /// "ok", "error", "cancelled" or "timeout".
    pub status: &'static str,
    pub log: String,
    pub duration_ms: u64,
    pub has_pdf: bool,
    pub engine: String,
}

/// The package names in every \usepackage and \RequirePackage, options
/// skipped: `\usepackage[a=b]{x, y}` gives x and y.
fn packages_in(preamble: &str) -> Vec<String> {
    let mut out = Vec::new();
    for keyword in ["\\usepackage", "\\RequirePackage"] {
        for (i, _) in preamble.match_indices(keyword) {
            let mut rest = preamble[i + keyword.len()..].trim_start();
            if rest.starts_with('[') {
                match rest.find(']') {
                    Some(end) => rest = rest[end + 1..].trim_start(),
                    None => continue,
                }
            }
            let Some(list) = rest.strip_prefix('{').and_then(|r| r.split_once('}')).map(|(l, _)| l) else { continue };
            out.extend(list.split(',').map(|p| p.trim().to_string()).filter(|p| !p.is_empty()));
        }
    }
    out
}

/// A compile that runs longer than this is stopped: almost always an
/// infinite loop such as `\def\a{\a}\a`. Cold thesis builds with biber
/// take well under a minute. OVERLEAFY_COMPILE_TIMEOUT (seconds) overrides it.
fn timeout() -> Duration {
    let secs = std::env::var("OVERLEAFY_COMPILE_TIMEOUT").ok().and_then(|v| v.parse().ok()).unwrap_or(120);
    Duration::from_secs(secs)
}

/// The engine for a main file: the project setting, else a
/// `% !TEX program = ...` comment, else XeLaTeX when the preamble loads
/// fontspec, unicode-math or polyglossia (they fail under pdfLaTeX), and
/// LuaLaTeX for luacode and friends.
pub fn pick_engine(setting: &str, main_text: &str) -> &'static str {
    match setting {
        "pdflatex" => return "pdflatex",
        "xelatex" => return "xelatex",
        "lualatex" => return "lualatex",
        _ => {}
    }
    for line in main_text.lines().take(20) {
        let lower = line.trim_start().to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix('%') {
            let rest = rest.trim_start();
            if let Some(rest) = rest.strip_prefix("!tex").map(str::trim_start) {
                let rest = rest.strip_prefix("ts-").unwrap_or(rest);
                if let Some(value) = rest.strip_prefix("program").and_then(|r| r.trim_start().strip_prefix('=')) {
                    let value = value.trim();
                    if value.contains("xe") {
                        return "xelatex";
                    }
                    if value.contains("lua") {
                        return "lualatex";
                    }
                    if value.contains("pdf") {
                        return "pdflatex";
                    }
                }
            }
        }
    }
    let preamble: String = main_text
        .split("\\begin{document}")
        .next()
        .unwrap_or("")
        .lines()
        .map(|l| l.split('%').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    let packages = packages_in(&preamble);
    let loads = |name: &str| packages.iter().any(|p| p == name);
    if ["luacode", "luatexbase", "luaotfload", "lua-visual-debug"].iter().any(|p| loads(p)) {
        return "lualatex";
    }
    if ["fontspec", "unicode-math", "polyglossia", "xeCJK"].iter().any(|p| loads(p)) {
        return "xelatex";
    }
    "pdflatex"
}

struct Running {
    /// The process group of latexmk and everything it spawned.
    pgid: i32,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Compiler {
    running: Mutex<Option<Running>>,
}

impl Compiler {
    /// Kills the running compile, if any, with its engine and biber.
    pub fn cancel(&self) {
        if let Some(running) = self.running.lock().unwrap().take() {
            running.cancelled.store(true, Ordering::SeqCst);
            // SAFETY: kill(2) on a process group we created; a stale id at
            // worst fails with ESRCH.
            unsafe {
                libc::kill(-running.pgid, libc::SIGKILL);
            }
        }
    }

    pub async fn compile(&self, root: &Path, settings: &ProjectSettings) -> Result<CompileResult> {
        let main_file = settings.main_file.as_str();
        self.cancel();
        let build_dir = root.join(BUILD_DIR);
        let view_dir = root.join(VIEW_DIR);
        tokio::fs::create_dir_all(&build_dir).await?;
        tokio::fs::create_dir_all(&view_dir).await?;
        let stem = stem_of(main_file);
        let view_pdf = view_dir.join(format!("{stem}.pdf"));

        let main_text = tokio::fs::read(root.join(main_file))
            .await
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let engine = pick_engine(&settings.engine, &main_text);
        let has_rc = root.join("latexmkrc").exists() || root.join(".latexmkrc").exists();
        let mut args: Vec<String> = Vec::new();
        // A project's own latexmkrc decides the engine unless one was chosen.
        if !(has_rc && settings.engine == "auto") {
            args.push(
                match engine {
                    "xelatex" => "-xelatex",
                    "lualatex" => "-lualatex",
                    _ => "-pdf",
                }
                .into(),
            );
        }
        args.extend(["-synctex=1", "-interaction=nonstopmode", "-file-line-error"].map(String::from));
        if settings.shell_escape {
            args.push("-shell-escape".into());
        }
        args.push(format!("-outdir={BUILD_DIR}"));
        args.push(main_file.into());

        let started = Instant::now();
        let started_wall = SystemTime::now();
        let spawned = Command::new("latexmk")
            .args(&args)
            .current_dir(root)
            // Unwrapped log lines make the log parseable.
            .env("max_print_line", "10000")
            .env("error_line", "254")
            .env("half_error_line", "238")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn();

        let child = match spawned {
            Ok(child) => child,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(CompileResult {
                    status: "error",
                    log: "! latexmk was not found. Install TeX Live: sudo pacman -S texlive-basic texlive-latex texlive-binextra\n".into(),
                    duration_ms: elapsed_ms(started),
                    has_pdf: view_pdf.exists(),
                    engine: engine.into(),
                });
            }
            Err(error) => return Err(error.into()),
        };

        let cancelled = Arc::new(AtomicBool::new(false));
        let pgid = child.id().map(|id| id as i32).unwrap_or(0);
        *self.running.lock().unwrap() = Some(Running { pgid, cancelled: cancelled.clone() });

        let waited = tokio::time::timeout(timeout(), child.wait_with_output()).await;
        let output = match waited {
            Ok(output) => Some(output?),
            Err(_) => {
                // SAFETY: as in cancel(); the group is ours.
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
                None
            }
        };
        {
            let mut running = self.running.lock().unwrap();
            if running.as_ref().map(|r| r.pgid) == Some(pgid) {
                *running = None;
            }
        }
        let duration_ms = elapsed_ms(started);
        if cancelled.load(Ordering::SeqCst) {
            return Ok(CompileResult {
                status: "cancelled",
                log: String::new(),
                duration_ms,
                has_pdf: false,
                engine: engine.into(),
            });
        }

        // TeX logs are not always UTF-8 (Latin-1 input files echo into them).
        let log = match tokio::fs::read(build_dir.join(format!("{stem}.log"))).await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => output
                .as_ref()
                .map(|o| format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
                .unwrap_or_default(),
        };
        let Some(output) = output else {
            return Ok(CompileResult {
                status: "timeout",
                log,
                duration_ms,
                has_pdf: view_pdf.exists(),
                engine: engine.into(),
            });
        };

        let built_pdf = build_dir.join(format!("{stem}.pdf"));
        if is_fresh(&built_pdf, started_wall) {
            // A stable copy for the viewer and SyncTeX, so the next compile
            // can overwrite build/ while this one is still being read.
            copy_atomically(&built_pdf, &view_pdf).await?;
            let synctex = build_dir.join(format!("{stem}.synctex.gz"));
            if synctex.exists() {
                copy_atomically(&synctex, &view_dir.join(format!("{stem}.synctex.gz"))).await?;
            }
        }

        Ok(CompileResult {
            status: if output.status.success() { "ok" } else { "error" },
            log,
            duration_ms,
            has_pdf: view_pdf.exists(),
            engine: engine.into(),
        })
    }
}

pub fn stem_of(main_file: &str) -> String {
    let name = Path::new(main_file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    name.strip_suffix(".tex").map(str::to_string).unwrap_or(name)
}

pub fn view_pdf_path(root: &Path, main_file: &str) -> PathBuf {
    root.join(VIEW_DIR).join(format!("{}.pdf", stem_of(main_file)))
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

fn is_fresh(path: &Path, since: SystemTime) -> bool {
    let since = since.checked_sub(Duration::from_secs(1)).unwrap_or(since);
    std::fs::metadata(path).and_then(|m| m.modified()).map(|t| t >= since).unwrap_or(false)
}

async fn copy_atomically(from: &Path, to: &Path) -> std::io::Result<()> {
    let tmp = to.with_extension("tmp");
    tokio::fs::copy(from, &tmp).await?;
    tokio::fs::rename(&tmp, to).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_engines() {
        assert_eq!(pick_engine("auto", "\\documentclass{article}\n\\usepackage{amsmath}"), "pdflatex");
        assert_eq!(pick_engine("auto", "\\documentclass{article}\n\\usepackage{fontspec}"), "xelatex");
        assert_eq!(pick_engine("auto", "\\usepackage[math-style=ISO]{unicode-math}"), "xelatex");
        assert_eq!(pick_engine("auto", "\\usepackage{amsmath,fontspec}"), "xelatex");
        assert_eq!(pick_engine("auto", "% \\usepackage{fontspec}\n\\usepackage{amsmath}"), "pdflatex");
        assert_eq!(pick_engine("auto", "% !TEX program = lualatex\n\\documentclass{article}"), "lualatex");
        assert_eq!(pick_engine("auto", "% !TEX TS-program = xelatex"), "xelatex");
        assert_eq!(pick_engine("auto", "\\usepackage{luacode}"), "lualatex");
        assert_eq!(pick_engine("pdflatex", "\\usepackage{fontspec}"), "pdflatex");
        assert_eq!(pick_engine("auto", "\\begin{document}\\usepackage{fontspec}"), "pdflatex");
    }

    #[test]
    fn stems() {
        assert_eq!(stem_of("main.tex"), "main");
        assert_eq!(stem_of("chapters/thesis.tex"), "thesis");
        assert_eq!(stem_of("notes"), "notes");
    }
}
