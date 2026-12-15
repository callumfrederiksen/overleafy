//! Git through the git CLI: history, diffs, save points, restore, push and
//! pull. The CLI (rather than libgit2) keeps behaviour identical to the dev
//! backend and uses the user's own SSH and credential setup for push/pull.

use crate::error::{Error, Result};
use serde::Serialize;
use std::path::Path;
use tokio::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub branch: String,
    pub changes: u32,
    pub has_remote: bool,
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub time: u64,
}

const LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct";

pub struct Output {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

pub async fn run(root: &Path, args: &[&str]) -> Result<Output> {
    let output = Command::new("git")
        // Show file names as they are, not octal-escaped (résumé.tex).
        .args(["-c", "core.quotepath=false"])
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        // No terminal to answer prompts in: fail fast instead of hanging,
        // and trust a host the first time (as a desktop Git client would).
        .env(
            "GIT_SSH_COMMAND",
            std::env::var("GIT_SSH_COMMAND")
                .unwrap_or_else(|_| "ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new".into()),
        )
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| Error::msg(format!("Could not run git: {e}")))?;
    Ok(Output {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

async fn check(root: &Path, args: &[&str]) -> Result<Output> {
    let out = run(root, args).await?;
    if out.ok {
        Ok(out)
    } else {
        let message = if out.stderr.trim().is_empty() { out.stdout.trim() } else { out.stderr.trim() };
        Err(Error::msg(message.to_string()))
    }
}

/// Falls back to a local identity so commits work before Git is configured.
async fn identity(root: &Path) -> Vec<&'static str> {
    let name = run(root, &["config", "user.name"]).await.map(|o| o.stdout.trim().to_string()).unwrap_or_default();
    let email = run(root, &["config", "user.email"]).await.map(|o| o.stdout.trim().to_string()).unwrap_or_default();
    if name.is_empty() || email.is_empty() {
        vec!["-c", "user.name=Overleafy", "-c", "user.email=overleafy@localhost"]
    } else {
        vec![]
    }
}

/// Every project is a Git repo; a new one gets a first commit. A project
/// inside an existing repo (a paper/ folder in a research repo) uses that
/// repo: every operation below is limited to the project folder with the
/// pathspec ".", so the rest of the outer repo is never touched.
pub async fn ensure_repo(root: &Path) -> Result<()> {
    if root.join(".git").exists() {
        return Ok(());
    }
    let inside = run(root, &["rev-parse", "--is-inside-work-tree"]).await?;
    if inside.ok && inside.stdout.trim() == "true" {
        return Ok(());
    }
    check(root, &["init", "-q", "-b", "main"]).await?;
    check(root, &["add", "-A"]).await?;
    let mut args = identity(root).await;
    args.extend(["commit", "-q", "-m", "Start project"]);
    run(root, &args).await?;
    Ok(())
}

pub fn parse_status(porcelain: &str) -> GitStatus {
    let mut status = GitStatus { branch: "main".into(), changes: 0, has_remote: false, ahead: 0, behind: 0 };
    for line in porcelain.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            status.branch = head.to_string();
        } else if line.starts_with("# branch.upstream ") {
            status.has_remote = true;
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    status.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    status.behind = n.parse().unwrap_or(0);
                }
            }
        } else if !line.is_empty() && !line.starts_with('#') {
            status.changes += 1;
        }
    }
    status
}

pub async fn status(root: &Path) -> Result<GitStatus> {
    let out = check(root, &["status", "--porcelain=v2", "--branch", "--", "."]).await?;
    let mut status = parse_status(&out.stdout);
    if !status.has_remote {
        status.has_remote = run(root, &["remote"]).await.map(|o| !o.stdout.trim().is_empty()).unwrap_or(false);
    }
    Ok(status)
}

pub fn parse_commit(line: &str) -> Option<Commit> {
    let mut parts = line.split('\u{1f}');
    let hash = parts.next()?.to_string();
    let short_hash = parts.next()?.to_string();
    let subject = parts.next()?.to_string();
    let author = parts.next()?.to_string();
    let time = parts.next()?.trim().parse::<u64>().ok()? * 1000;
    Some(Commit { hash, short_hash, subject, author, time })
}

pub async fn log(root: &Path, limit: u32) -> Result<Vec<Commit>> {
    let limit = format!("-n{}", if limit == 0 { 100 } else { limit });
    let out = run(root, &["log", &limit, LOG_FORMAT, "--", "."]).await?;
    Ok(out.stdout.lines().filter_map(parse_commit).collect())
}

pub fn valid_hash(hash: &str) -> bool {
    (4..=64).contains(&hash.len()) && hash.chars().all(|c| c.is_ascii_hexdigit())
}

pub async fn show(root: &Path, hash: &str) -> Result<String> {
    if !valid_hash(hash) {
        return Err(Error::msg("Bad commit hash"));
    }
    let out = check(root, &["show", "--format=", "--patch", "--no-color", "--find-renames", "--relative", hash, "--", "."]).await?;
    Ok(out.stdout)
}

async fn head(root: &Path) -> Result<Commit> {
    let out = check(root, &["log", "-n1", LOG_FORMAT]).await?;
    parse_commit(out.stdout.trim()).ok_or_else(|| Error::msg("Could not read the new commit"))
}

pub async fn commit(root: &Path, message: &str) -> Result<Option<Commit>> {
    let message = if message.trim().is_empty() { "Save" } else { message.trim() };
    check(root, &["add", "-A", "--", "."]).await?;
    if run(root, &["diff", "--cached", "--quiet", "--", "."]).await?.ok {
        return Ok(None);
    }
    let mut args = identity(root).await;
    // Only the project's own changes, even if other files are staged.
    args.extend(["commit", "-q", "-m", message, "--", "."]);
    check(root, &args).await?;
    head(root).await.map(Some)
}

/// Makes the working tree match a past commit, as a new commit on top, after
/// saving uncommitted work, so a restore can always be undone.
pub async fn restore(root: &Path, hash: &str) -> Result<Option<Commit>> {
    if !valid_hash(hash) {
        return Err(Error::msg("Bad commit hash"));
    }
    let target_line = check(root, &["log", "-n1", LOG_FORMAT, hash]).await?.stdout;
    let target = parse_commit(target_line.trim()).ok_or_else(|| Error::msg("Unknown version"))?;
    commit(root, "Save before restore").await?;
    // Files added since that version are removed too (they stay in history).
    check(root, &["restore", "--source", &target.hash, "--staged", "--worktree", "--", "."]).await?;
    commit(root, &format!("Restore version {}: {}", target.short_hash, target.subject)).await
}

async fn require_remote(root: &Path) -> Result<()> {
    let remotes = run(root, &["remote"]).await?;
    if remotes.stdout.trim().is_empty() {
        return Err(Error::msg(
            "This project has no remote yet. Create an empty repository on GitHub or GitLab, then use Ctrl+K, \"Git: set remote\", and paste its address.",
        ));
    }
    Ok(())
}

/// The first useful line of git's error output, without "fatal:" and hints.
pub fn friendly_git_error(text: &str) -> String {
    if text.contains("Could not resolve host") || text.contains("Network is unreachable") || text.contains("Connection timed out") {
        return "No network connection. Connect to Wi-Fi (Ctrl+K, Wi-Fi) and try again.".into();
    }
    if text.contains("Permission denied (publickey)") || text.contains("Authentication failed") || text.contains("could not read Username") {
        return "The remote refused this computer. Add its SSH key to your account (Ctrl+K, \"Git: show SSH key\") and use the git@ address.".into();
    }
    if text.contains("rejected") && (text.contains("fetch first") || text.contains("non-fast-forward")) {
        return "The remote has changes you do not have yet. Pull first, then push.".into();
    }
    if text.contains("Not possible to fast-forward") || text.contains("divergent branches") {
        return "Your work and the remote's have both changed. Overleafy cannot merge them automatically yet; ask a collaborator to pull your version, or resolve it in a terminal.".into();
    }
    if text.contains("has no upstream branch") {
        return "UPSTREAM".into();
    }
    text.lines()
        .map(|l| l.trim().trim_start_matches("fatal: ").trim_start_matches("error: "))
        .find(|l| !l.is_empty() && !l.starts_with("hint:"))
        .unwrap_or("Git failed")
        .to_string()
}

pub async fn push(root: &Path) -> Result<String> {
    require_remote(root).await?;
    let out = run(root, &["push"]).await?;
    if out.ok {
        return Ok("Pushed".into());
    }
    if friendly_git_error(&out.stderr) == "UPSTREAM" {
        // First push of this branch: set the upstream to the first remote.
        let remote = run(root, &["remote"]).await?.stdout.lines().next().unwrap_or("origin").to_string();
        let out = run(root, &["push", "-u", &remote, "HEAD"]).await?;
        if out.ok {
            return Ok("Pushed".into());
        }
        return Err(Error::msg(friendly_git_error(&out.stderr)));
    }
    Err(Error::msg(friendly_git_error(&out.stderr)))
}

pub async fn pull(root: &Path) -> Result<String> {
    require_remote(root).await?;
    let out = run(root, &["pull", "--ff-only"]).await?;
    if out.ok {
        return Ok("Up to date".into());
    }
    if out.stderr.contains("no tracking information") {
        return Err(Error::msg("Nothing to pull yet: push this project once first."));
    }
    Err(Error::msg(friendly_git_error(&out.stderr)))
}

/// Points "origin" at a URL (adding or replacing it).
pub async fn set_remote(root: &Path, url: &str) -> Result<()> {
    let has_origin = run(root, &["remote", "get-url", "origin"]).await?.ok;
    let args: Vec<&str> = if has_origin { vec!["remote", "set-url", "origin", url] } else { vec!["remote", "add", "origin", url] };
    check(root, &args).await.map(|_| ())
}

/// Clones a URL into `dest` (which must not exist). `ext::` and `file://`
/// transports are refused by the caller and disabled here as well.
pub async fn clone(url: &str, dest: &Path) -> Result<()> {
    let parent = dest.parent().ok_or_else(|| Error::msg("Bad destination"))?;
    let dest_str = dest.to_string_lossy().into_owned();
    let result = check(parent, &["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", "clone", "--", url, &dest_str]).await;
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(dest);
        let hint = if e.0.contains("Could not resolve host") || e.0.contains("unable to access") {
            "No network connection. Connect to Wi-Fi (Ctrl+K, Wi-Fi) and try again."
        } else if e.0.contains("Permission denied (publickey)") || e.0.contains("Authentication failed") || e.0.contains("terminal prompts disabled") {
            "Not allowed to clone it. For a private repository, use its SSH address (git@...) after adding this computer's key to your account: Ctrl+K, \"Git: show SSH key\"."
        } else {
            ""
        };
        return Err(Error::msg(if hint.is_empty() { e.0 } else { format!("{hint}\n\n{}", e.0) }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_git_failures() {
        assert!(friendly_git_error("fatal: unable to access 'https://x/': Could not resolve host: github.com").starts_with("No network"));
        assert!(friendly_git_error("git@github.com: Permission denied (publickey).\nfatal: Could not read").contains("SSH key"));
        assert!(friendly_git_error(" ! [rejected]        main -> main (fetch first)\nerror: failed to push").starts_with("The remote has changes"));
        assert_eq!(friendly_git_error("fatal: The current branch main has no upstream branch.\n"), "UPSTREAM");
        assert_eq!(friendly_git_error("hint: x\nfatal: something odd\n"), "something odd");
    }

    #[test]
    fn parses_porcelain_v2_status() {
        let status = parse_status(
            "# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b main.tex\n? new.tex\n",
        );
        assert_eq!(status.branch, "main");
        assert!(status.has_remote);
        assert_eq!((status.ahead, status.behind, status.changes), (2, 1, 2));
    }

    #[test]
    fn parses_log_lines() {
        let commit = parse_commit("abcdef1234\u{1f}abcdef1\u{1f}Edit main.tex\u{1f}Callum\u{1f}1700000000").unwrap();
        assert_eq!(commit.subject, "Edit main.tex");
        assert_eq!(commit.time, 1_700_000_000_000);
        assert!(parse_commit("garbage").is_none());
    }

    #[test]
    fn validates_hashes() {
        assert!(valid_hash("abcd1234"));
        assert!(!valid_hash("--upload-pack=x"));
        assert!(!valid_hash("abc"));
    }
}
