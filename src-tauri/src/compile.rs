//! The compile service: runs latexmk in the background, cancels a stale run
//! when a newer one starts, and keeps a stable copy of the last good PDF.

use crate::error::Result;
use crate::project::{BUILD_DIR, VIEW_DIR};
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
    /// "ok", "error" or "cancelled".
    pub status: &'static str,
    pub log: String,
    pub duration_ms: u64,
    pub has_pdf: bool,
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

    pub async fn compile(&self, root: &Path, main_file: &str) -> Result<CompileResult> {
        self.cancel();
        let build_dir = root.join(BUILD_DIR);
        let view_dir = root.join(VIEW_DIR);
        tokio::fs::create_dir_all(&build_dir).await?;
        tokio::fs::create_dir_all(&view_dir).await?;
        let stem = stem_of(main_file);
        let view_pdf = view_dir.join(format!("{stem}.pdf"));

        let started = Instant::now();
        let started_wall = SystemTime::now();
        let spawned = Command::new("latexmk")
            .args([
                "-pdf",
                "-synctex=1",
                "-interaction=nonstopmode",
                "-file-line-error",
                &format!("-outdir={BUILD_DIR}"),
                main_file,
            ])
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
                });
            }
            Err(error) => return Err(error.into()),
        };

        let cancelled = Arc::new(AtomicBool::new(false));
        let pgid = child.id().map(|id| id as i32).unwrap_or(0);
        *self.running.lock().unwrap() = Some(Running { pgid, cancelled: cancelled.clone() });

        let output = child.wait_with_output().await?;
        {
            let mut running = self.running.lock().unwrap();
            if running.as_ref().map(|r| r.pgid) == Some(pgid) {
                *running = None;
            }
        }
        let duration_ms = elapsed_ms(started);
        if cancelled.load(Ordering::SeqCst) {
            return Ok(CompileResult { status: "cancelled", log: String::new(), duration_ms, has_pdf: false });
        }

        let log = match tokio::fs::read_to_string(build_dir.join(format!("{stem}.log"))).await {
            Ok(log) => log,
            Err(_) => format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            ),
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
    fn stems() {
        assert_eq!(stem_of("main.tex"), "main");
        assert_eq!(stem_of("chapters/thesis.tex"), "thesis");
        assert_eq!(stem_of("notes"), "notes");
    }
}
