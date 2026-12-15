//! The compile service: runs latexmk in the background, cancels a stale run
//! when a newer one starts, and keeps a stable copy of the last good PDF.

use crate::error::Result;
use crate::preamble;
use crate::project::{ProjectSettings, BUILD_DIR, VIEW_DIR};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
    /// Bumped by every compile request; only the newest may start TeX.
    generation: AtomicU64,
    /// Held for a whole compile, so two runs never share the build folder.
    gate: tokio::sync::Mutex<()>,
    /// A preamble format is being built in the background.
    building: Arc<AtomicBool>,
}

fn cancelled_result(engine: &str) -> CompileResult {
    CompileResult { status: "cancelled", log: String::new(), duration_ms: 0, has_pdf: false, engine: engine.into() }
}

impl Compiler {
    /// The user's Stop: also stops a compile that has not started TeX yet.
    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.cancel();
    }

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

    /// A newer compile has been requested since this one.
    fn superseded(&self, generation: u64) -> bool {
        self.generation.load(Ordering::SeqCst) != generation
    }

    pub async fn compile(&self, root: &Path, settings: &ProjectSettings) -> Result<CompileResult> {
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        // Stop the running compile, then wait for it to let go of the build
        // folder. Typing fast queues several requests: only the newest runs.
        self.cancel();
        let _gate = self.gate.lock().await;
        if self.superseded(generation) {
            return Ok(cancelled_result("pdflatex"));
        }

        let main_text = tokio::fs::read(root.join(&settings.main_file))
            .await
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let engine = pick_engine(&settings.engine, &main_text);
        // A project's own latexmkrc may set its own pdflatex command.
        let has_rc = root.join("latexmkrc").exists() || root.join(".latexmkrc").exists();
        let plan = if has_rc { preamble::Plan::Skip } else { preamble::plan(root, &main_text, engine) };

        let result = match &plan {
            preamble::Plan::Use { verified } => {
                let verified = *verified;
                let with = self.run(root, settings, generation, true).await?;
                if preamble::format_broken(&with.log) {
                    // TeX Live was updated since the format was built.
                    preamble::set_status(root, preamble::Status::Failed);
                    let _ = std::fs::remove_file(preamble::fmt_file(root));
                    self.run(root, settings, generation, false).await?
                } else if !verified && with.status == "error" {
                    // First use: if the document compiles without the format,
                    // the format is at fault, not the document.
                    let without = self.run(root, settings, generation, false).await?;
                    let status = if without.status == "ok" { preamble::Status::Failed } else { preamble::Status::Verified };
                    preamble::set_status(root, status);
                    without
                } else {
                    if !verified && with.status == "ok" {
                        preamble::set_status(root, preamble::Status::Verified);
                    }
                    with
                }
            }
            _ => self.run(root, settings, generation, false).await?,
        };

        // A preamble that compiles is worth caching for the next compile.
        if matches!(plan, preamble::Plan::Build) && result.status == "ok" && !self.building.swap(true, Ordering::SeqCst) {
            let (root, main_file, building) = (root.to_path_buf(), settings.main_file.clone(), self.building.clone());
            tokio::spawn(async move {
                preamble::build(root, main_file, main_text, tex_path()).await;
                building.store(false, Ordering::SeqCst);
            });
        }
        Ok(result)
    }

    /// One compile, optionally from a cached preamble format.
    async fn run(&self, root: &Path, settings: &ProjectSettings, generation: u64, with_format: bool) -> Result<CompileResult> {
        let (result, stale) = self.run_once(root, settings, generation, with_format, false).await?;
        if !stale {
            return Ok(result);
        }
        // latexmk remembers that an interrupted run "gave an error" and,
        // with no file changed since, repeats that instead of compiling.
        Ok(self.run_once(root, settings, generation, with_format, true).await?.0)
    }

    /// One latexmk run. `force` makes latexmk run TeX even if it thinks
    /// nothing changed. Also says whether latexmk only repeated an old error.
    async fn run_once(
        &self,
        root: &Path,
        settings: &ProjectSettings,
        generation: u64,
        with_format: bool,
        force: bool,
    ) -> Result<(CompileResult, bool)> {
        let main_file = settings.main_file.as_str();
        let build_dir = root.join(BUILD_DIR);
        let view_dir = root.join(VIEW_DIR);
        tokio::fs::create_dir_all(&build_dir).await?;
        tokio::fs::create_dir_all(&view_dir).await?;
        // TeX writes each \include's .aux beside it under -outdir, so
        // \include{chapters/intro} needs build/chapters/ to exist.
        mirror_folders(root, &build_dir);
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
        if with_format {
            args.push("-pdf".into());
            args.push(preamble::latexmk_arg());
        } else if !(has_rc && settings.engine == "auto") {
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
        if force {
            args.push("-g".into());
        }
        args.push(format!("-outdir={BUILD_DIR}"));
        args.push(main_file.into());

        // A log left from an earlier run must never be read as this run's.
        let log_path = build_dir.join(format!("{stem}.log"));
        let _ = tokio::fs::remove_file(&log_path).await;

        if self.superseded(generation) {
            return Ok((cancelled_result(engine), false));
        }
        let started = Instant::now();
        let started_wall = SystemTime::now();
        let mut command = Command::new("latexmk");
        if with_format {
            command.env("TEXFORMATS", preamble::texformats());
        }
        let spawned = command
            .args(&args)
            .current_dir(root)
            .env("PATH", tex_path())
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
                return Ok((CompileResult {
                    status: "error",
                    log: "! latexmk was not found. Install TeX Live: sudo pacman -S texlive-basic texlive-latex texlive-binextra\n".into(),
                    duration_ms: elapsed_ms(started),
                    has_pdf: view_pdf.exists(),
                    engine: engine.into(),
                }, false));
            }
            Err(error) => return Err(error.into()),
        };

        let cancelled = Arc::new(AtomicBool::new(false));
        let pgid = child.id().map(|id| id as i32).unwrap_or(0);
        *self.running.lock().unwrap() = Some(Running { pgid, cancelled: cancelled.clone() });
        // A newer request that arrived while this one was starting could not
        // see it to cancel it.
        if self.superseded(generation) {
            self.cancel();
        }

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
            return Ok((CompileResult {
                status: "cancelled",
                log: String::new(),
                duration_ms,
                has_pdf: false,
                engine: engine.into(),
            }, false));
        }

        // TeX logs are not always UTF-8 (Latin-1 input files echo into them).
        let latexmk_output = output
            .as_ref()
            .map(|o| format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
            .unwrap_or_default();
        let mut log = match tokio::fs::read(&log_path).await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => latexmk_output.clone(),
        };
        // latexmk reports bibliography and missing-tool problems on its own
        // output, not in the TeX log; pass the useful lines on.
        log.push_str(&latexmk_notes(&latexmk_output));
        for ext in ["blg"] {
            if let Ok(bytes) = tokio::fs::read(build_dir.join(format!("{stem}.{ext}"))).await {
                if is_fresh(&build_dir.join(format!("{stem}.{ext}")), started_wall) {
                    log.push_str(&bibliography_notes(&String::from_utf8_lossy(&bytes)));
                }
            }
        }
        let Some(output) = output else {
            return Ok((CompileResult {
                status: "timeout",
                log,
                duration_ms,
                has_pdf: view_pdf.exists(),
                engine: engine.into(),
            }, false));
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

        let stale = !output.status.success() && is_stale_error(&latexmk_output);
        Ok((
            CompileResult {
                status: if output.status.success() { "ok" } else { "error" },
                log,
                duration_ms,
                has_pdf: view_pdf.exists(),
                engine: engine.into(),
            },
            stale,
        ))
    }
}

/// latexmk did not run TeX ("Nothing to do") but failed because an earlier,
/// interrupted run had failed.
fn is_stale_error(latexmk_output: &str) -> bool {
    latexmk_output.contains("gave an error in previous invocation") && latexmk_output.contains("Nothing to do")
}

/// Creates every project folder (except hidden ones) inside the build folder.
fn mirror_folders(root: &Path, build_dir: &Path) {
    fn walk(dir: &Path, rel: &Path, build_dir: &Path, depth: usize) {
        if depth > 8 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') || name_str == "node_modules" {
                continue;
            }
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                let rel = rel.join(&name);
                let _ = std::fs::create_dir_all(build_dir.join(&rel));
                walk(&entry.path(), &rel, build_dir, depth + 1);
            }
        }
    }
    walk(root, Path::new(""), build_dir, 0);
}

/// PATH for TeX tools. Arch installs biber in /usr/bin/vendor_perl, which
/// only login shells add; without it every citation is undefined.
pub fn tex_path() -> String {
    let current = std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into());
    let mut parts: Vec<&str> = current.split(':').filter(|p| !p.is_empty()).collect();
    for extra in ["/usr/bin/vendor_perl", "/usr/bin/site_perl", "/usr/bin/core_perl"] {
        if !parts.contains(&extra) && Path::new(extra).is_dir() {
            parts.push(extra);
        }
    }
    parts.join(":")
}

/// Lines from latexmk's own output worth showing, rewritten as TeX-style
/// errors the log parser understands.
pub fn latexmk_notes(output: &str) -> String {
    let mut notes = String::new();
    for line in output.lines() {
        let line = line.trim();
        if line.contains("Could not find file") || line.contains("No such file or directory") && line.contains("biber") {
            notes.push_str(&format!("\n! Overleafy: {line}\n"));
        } else if (line.contains("biber") || line.contains("bibtex")) && (line.contains("not found") || line.contains("Command for")) {
            notes.push_str("\n! Overleafy: the bibliography tool (biber or bibtex) could not run. Install it: sudo pacman -S biber texlive-bibtexextra\n");
        }
    }
    notes
}

/// Errors from biber's or bibtex's .blg, e.g. a missing .bib file, which
/// otherwise compiles "fine" with every citation undefined.
pub fn bibliography_notes(blg: &str) -> String {
    let mut notes = String::new();
    for line in blg.lines() {
        let line = line.trim();
        // biber: "ERROR - Cannot find 'refs.bib'!"; bibtex: "I couldn't open database file refs.bib"
        if let Some(rest) = line.split("ERROR - ").nth(1) {
            notes.push_str(&format!("\n! Bibliography: {}\n", rest.trim()));
        } else if line.starts_with("I couldn't open database file") || line.starts_with("I couldn't open file name") {
            notes.push_str(&format!("\n! Bibliography: {line}\n"));
        }
    }
    notes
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

    /// Stop part-way, then compile again with nothing changed: latexmk must
    /// not just repeat "pdflatex gave an error". With TeX Live only.
    #[test]
    fn compiles_again_after_a_stopped_compile() {
        if std::env::var("OVERLEAFY_TEX_TESTS").is_err() {
            return;
        }
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/projects/postgrad-thesis");
        let root = std::env::temp_dir().join(format!("overleafy-stop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        crate::project::copy_recursive(&source, &root).unwrap();
        let settings = ProjectSettings { main_file: "main.tex".into(), ..Default::default() };
        let compiler = Arc::new(Compiler::default());
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            assert_eq!(compiler.compile(&root, &settings).await.unwrap().status, "ok");
            let chapter = root.join("chapters/introduction.tex");
            let text = std::fs::read_to_string(&chapter).unwrap();
            std::fs::write(&chapter, format!("{text}\n% edited\n")).unwrap();
            let first = { let (c, r, s) = (compiler.clone(), root.clone(), settings.clone()); tokio::spawn(async move { c.compile(&r, &s).await }) };
            // Long enough for TeX to be running, not long enough to finish.
            tokio::time::sleep(Duration::from_millis(900)).await;
            compiler.stop();
            assert_eq!(first.await.unwrap().unwrap().status, "cancelled");
            let again = compiler.compile(&root, &settings).await.unwrap();
            assert_eq!(again.status, "ok", "{}", &again.log[again.log.len().saturating_sub(600)..]);
        });
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Compiles a copy of the test thesis through the real compiler: with
    /// TeX Live only, so run with OVERLEAFY_TEX_TESTS=1 on a machine that has
    /// it (see tests/arch). Checks the cached preamble is built, used,
    /// verified, gives the same PDF and is faster.
    #[test]
    fn cached_preamble_end_to_end() {
        if std::env::var("OVERLEAFY_TEX_TESTS").is_err() {
            return;
        }
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/projects/postgrad-thesis");
        let root = std::env::temp_dir().join(format!("overleafy-thesis-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        crate::project::copy_recursive(&source, &root).unwrap();
        let settings = ProjectSettings { main_file: "main.tex".into(), ..Default::default() };
        let compiler = Compiler::default();
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let chapter = root.join("chapters/introduction.tex");
        let mut edit = 0;
        let mut compile = |label: &str| {
            edit += 1;
            let mut text = std::fs::read_to_string(&chapter).unwrap();
            text.push_str(&format!("\n% edit {edit}\n"));
            std::fs::write(&chapter, text).unwrap();
            let result = runtime.block_on(compiler.compile(&root, &settings)).unwrap();
            let log_head = result.log.lines().next().unwrap_or("").to_string();
            eprintln!("{label}: {} in {} ms ({log_head})", result.status, result.duration_ms);
            assert_eq!(result.status, "ok", "{label}");
            (result.duration_ms, log_head)
        };
        compile("first");
        // The format is built in the background after a successful compile.
        for _ in 0..600 {
            if !compiler.building.load(Ordering::SeqCst) && preamble::fmt_file(&root).exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(preamble::fmt_file(&root).exists(), "format built");
        // Measure a warm compile without it first.
        preamble::set_status(&root, preamble::Status::Failed);
        let (plain, head) = compile("warm, format switched off");
        assert!(head.contains("format=pdflatex"), "{head}");
        preamble::set_status(&root, preamble::Status::Ready);
        compile("first with format (latexmk sees a new command)");
        assert_eq!(preamble::load(&root).unwrap().status, preamble::Status::Verified);
        let (fast, head) = compile("warm with format");
        assert!(head.contains(preamble::FMT_NAME), "{head}");
        eprintln!("warm compile: {plain} ms without the format, {fast} ms with it");
        assert!(fast < plain, "the format makes compiles faster");
        // Changing the preamble drops the format until it is rebuilt.
        let main = root.join("main.tex");
        let text = std::fs::read_to_string(&main).unwrap().replacen("\\onehalfspacing", "\\doublespacing", 1);
        std::fs::write(&main, text).unwrap();
        let (_, head) = compile("preamble changed");
        assert!(head.contains("format=pdflatex"), "stale format not used: {head}");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn overlapping_compiles_run_one_at_a_time() {
        let dir = std::env::temp_dir().join(format!("overleafy-race-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("main.tex"), "\\documentclass{article}\\begin{document}x\\end{document}").unwrap();
        let settings = ProjectSettings { main_file: "main.tex".into(), ..Default::default() };
        let compiler = Compiler::default();
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let (first, second) = runtime.block_on(async { tokio::join!(compiler.compile(&dir, &settings), compiler.compile(&dir, &settings)) });
        assert_eq!(first.unwrap().status, "cancelled");
        assert_ne!(second.unwrap().status, "cancelled");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn spots_a_repeated_old_error() {
        let out = "Latexmk: Nothing to do for 'main.tex'.\nCollected error summary:\n  pdflatex: gave an error in previous invocation of latexmk.\n";
        assert!(is_stale_error(out));
        assert!(!is_stale_error("Latexmk: Errors, so I did not complete making targets"));
    }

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
    fn mirrors_project_folders_into_the_build_folder() {
        let dir = std::env::temp_dir().join(format!("overleafy-mirror-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("chapters/appendix")).unwrap();
        std::fs::create_dir_all(dir.join(".git/objects")).unwrap();
        let build = dir.join(".overleafy/build");
        std::fs::create_dir_all(&build).unwrap();
        mirror_folders(&dir, &build);
        assert!(build.join("chapters/appendix").is_dir());
        assert!(!build.join(".git").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reports_bibliography_errors() {
        let blg = "INFO - This is Biber 2.19\nERROR - Cannot find 'gone.bib'!\n";
        assert_eq!(bibliography_notes(blg), "\n! Bibliography: Cannot find 'gone.bib'!\n");
        assert!(bibliography_notes("I couldn't open database file refs.bib\n").contains("refs.bib"));
        assert_eq!(bibliography_notes("INFO - fine\n"), "");
    }

    #[test]
    fn stems() {
        assert_eq!(stem_of("main.tex"), "main");
        assert_eq!(stem_of("chapters/thesis.tex"), "thesis");
        assert_eq!(stem_of("notes"), "notes");
    }
}
