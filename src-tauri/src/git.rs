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

/// Every project is a Git repo; a new one gets a first commit.
pub async fn ensure_repo(root: &Path) -> Result<()> {
    if root.join(".git").exists() {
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
    let out = check(root, &["status", "--porcelain=v2", "--branch"]).await?;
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
    let out = run(root, &["log", &limit, LOG_FORMAT]).await?;
    Ok(out.stdout.lines().filter_map(parse_commit).collect())
}

pub fn valid_hash(hash: &str) -> bool {
    (4..=64).contains(&hash.len()) && hash.chars().all(|c| c.is_ascii_hexdigit())
}

pub async fn show(root: &Path, hash: &str) -> Result<String> {
    if !valid_hash(hash) {
        return Err(Error::msg("Bad commit hash"));
    }
    let out = check(root, &["show", "--format=", "--patch", "--no-color", "--find-renames", hash]).await?;
    Ok(out.stdout)
}

async fn head(root: &Path) -> Result<Commit> {
    let out = check(root, &["log", "-n1", LOG_FORMAT]).await?;
    parse_commit(out.stdout.trim()).ok_or_else(|| Error::msg("Could not read the new commit"))
}

pub async fn commit(root: &Path, message: &str) -> Result<Option<Commit>> {
    let message = if message.trim().is_empty() { "Save" } else { message.trim() };
    check(root, &["add", "-A"]).await?;
    if run(root, &["diff", "--cached", "--quiet"]).await?.ok {
        return Ok(None);
    }
    let mut args = identity(root).await;
    args.extend(["commit", "-q", "-m", message]);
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
    check(root, &["read-tree", "-u", "--reset", &target.hash]).await?;
    commit(root, &format!("Restore version {}: {}", target.short_hash, target.subject)).await
}

pub async fn push(root: &Path) -> Result<String> {
    let out = check(root, &["push"]).await?;
    Ok(format!("{}{}", out.stdout, out.stderr).trim().to_string())
}

pub async fn pull(root: &Path) -> Result<String> {
    let out = check(root, &["pull", "--ff-only"]).await?;
    Ok(format!("{}{}", out.stdout, out.stderr).trim().to_string())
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
            "Not allowed to clone it. For a private repository, use its SSH address (git@...) and add this machine's SSH key to your account."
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
