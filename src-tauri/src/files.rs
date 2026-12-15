//! Files outside the project: home folders and removable drives to browse,
//! importing into the project, and exporting the PDF or a zip out of it.
//! The session has no file manager, so this is the only way in and out.
//! Mirrors dev-server/server.mjs.

use crate::error::{Error, Result};
use crate::project::{self, copy_recursive, unique_path};
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::UNIX_EPOCH;
use tokio::process::Command;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub kind: &'static str,
    pub label: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// An XDG user folder such as XDG_DOCUMENTS_DIR from user-dirs.dirs, else
/// the usual English name under home.
fn user_dir(key: &str, fallback: &str) -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"));
    if let Ok(text) = std::fs::read_to_string(config.join("user-dirs.dirs")) {
        for line in text.lines() {
            if let Some(value) = line.strip_prefix(key).and_then(|r| r.strip_prefix('=')) {
                let value = value.trim().trim_matches('"').replace("$HOME", &home().to_string_lossy());
                return PathBuf::from(value);
            }
        }
    }
    home().join(fallback)
}

pub async fn list_places() -> Vec<Place> {
    let mut places = Vec::new();
    let mut add = |kind: &'static str, label: &str, path: PathBuf| {
        if path.is_dir() && !places.iter().any(|p: &Place| Path::new(&p.path) == path) {
            places.push(Place { kind, label: label.into(), path: path.to_string_lossy().into_owned(), device: None, size: None });
        }
    };
    add("documents", "Documents", user_dir("XDG_DOCUMENTS_DIR", "Documents"));
    add("downloads", "Downloads", user_dir("XDG_DOWNLOAD_DIR", "Downloads"));
    add("desktop", "Desktop", user_dir("XDG_DESKTOP_DIR", "Desktop"));
    add("projects", "Overleafy projects", project::projects_dir());
    add("home", "Home", home());
    places.extend(list_drives().await);
    places
}

/// Removable and hot-plugged partitions (USB sticks, SD cards), mounted or
/// not, from lsblk. Drives mounted by hand under /run/media or /media are
/// found by their mount point too.
async fn list_drives() -> Vec<Place> {
    let output = Command::new("lsblk")
        .args(["-J", "-o", "PATH,LABEL,MOUNTPOINT,RM,HOTPLUG,FSTYPE,SIZE,TYPE,MODEL"])
        .stdin(Stdio::null())
        .output()
        .await;
    let Ok(output) = output else { return Vec::new() };
    parse_lsblk(&String::from_utf8_lossy(&output.stdout))
}

fn parse_lsblk(json: &str) -> Vec<Place> {
    fn truthy(v: &serde_json::Value) -> bool {
        v.as_bool().unwrap_or_else(|| v.as_str() == Some("1") || v.as_i64() == Some(1))
    }
    fn walk(devices: &[serde_json::Value], removable: bool, model: &str, out: &mut Vec<Place>) {
        for dev in devices {
            let removable = removable || truthy(&dev["rm"]) || truthy(&dev["hotplug"]);
            let model = dev["model"].as_str().map(str::trim).filter(|m| !m.is_empty()).unwrap_or(model);
            if let Some(children) = dev["children"].as_array() {
                walk(children, removable, model, out);
                continue;
            }
            let fstype = dev["fstype"].as_str().unwrap_or("");
            let mount = dev["mountpoint"].as_str().unwrap_or("");
            // Swap, encrypted containers and system mounts are not drives to browse.
            if !removable || fstype.is_empty() || fstype == "swap" || fstype == "crypto_LUKS" {
                continue;
            }
            if mount == "/" || mount.starts_with("/boot") || mount == "[SWAP]" {
                continue;
            }
            let size = dev["size"].as_str().map(str::to_string);
            let label = dev["label"]
                .as_str()
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| if model.is_empty() { "USB drive".into() } else { model.to_string() });
            out.push(Place {
                kind: "drive",
                label,
                path: mount.to_string(),
                device: dev["path"].as_str().map(str::to_string),
                size,
            });
        }
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else { return Vec::new() };
    let mut out = Vec::new();
    walk(value["blockdevices"].as_array().map(Vec::as_slice).unwrap_or(&[]), false, "", &mut out);
    out
}

fn valid_device(device: &str) -> Result<()> {
    let ok = device.starts_with("/dev/")
        && device.len() > 5
        && device[5..].chars().all(|c| c.is_ascii_alphanumeric() || "/-_".contains(c));
    if ok {
        Ok(())
    } else {
        Err(Error::msg(format!("Not a drive: {device}")))
    }
}

async fn udisks(args: &[&str]) -> Result<String> {
    let output = Command::new("udisksctl")
        .args(args)
        .arg("--no-user-interaction")
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Error::msg("USB drives need udisks2: sudo pacman -S udisks2")
            } else {
                e.into()
            }
        })?;
    let text = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    if output.status.success() {
        Ok(text.trim().to_string())
    } else if text.contains("AlreadyMounted") {
        Ok(text)
    } else if text.contains("NotAuthorized") {
        Err(Error::msg("Not allowed to use this drive. Is this a local session?"))
    } else {
        Err(Error::msg(text.lines().last().unwrap_or("udisksctl failed").trim().to_string()))
    }
}

pub async fn mount_drive(device: &str) -> Result<String> {
    valid_device(device)?;
    let text = udisks(&["mount", "-b", device]).await?;
    // "Mounted /dev/sdb1 at /run/media/me/STICK" (older: ending in ".")
    if let Some((_, at)) = text.rsplit_once(" at ") {
        return Ok(at.trim().trim_end_matches('.').trim_matches('`').trim_matches('\'').to_string());
    }
    // Already mounted: ask lsblk where.
    list_drives()
        .await
        .into_iter()
        .find(|d| d.device.as_deref() == Some(device) && !d.path.is_empty())
        .map(|d| d.path)
        .ok_or_else(|| Error::msg(text))
}

pub async fn eject_drive(device: &str) -> Result<()> {
    valid_device(device)?;
    // Flush writes first: this is the step that makes pulling it out safe.
    let _ = Command::new("sync").status().await;
    udisks(&["unmount", "-b", device]).await?;
    // Powering off is a nicety; some readers do not support it.
    let _ = udisks(&["power-off", "-b", device]).await;
    Ok(())
}

fn millis(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn list_dir(path: &str) -> Result<Vec<DirEntry>> {
    let dir = project::expand_tilde(path);
    let read = std::fs::read_dir(&dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::msg(format!("{} does not exist", dir.display())),
        std::io::ErrorKind::PermissionDenied => Error::msg(format!("Not allowed to open {}", dir.display())),
        _ => e.into(),
    })?;
    let mut out: Vec<DirEntry> = read
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            // Follows symlinks; broken ones are left out.
            let meta = std::fs::metadata(entry.path()).ok()?;
            Some(DirEntry {
                path: entry.path().to_string_lossy().into_owned(),
                name,
                is_dir: meta.is_dir(),
                size: meta.len(),
                modified: millis(&meta),
            })
        })
        .collect();
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// Copies sources (absolute paths) into `root/dest_dir`, renaming on clashes.
/// Returns the project-relative paths of every file copied.
pub fn import_files(root: &Path, sources: &[String], dest_dir: &str) -> Result<Vec<String>> {
    let dest = if dest_dir.is_empty() { root.to_path_buf() } else { project::resolve_in(root, dest_dir)? };
    std::fs::create_dir_all(&dest)?;
    let mut added = Vec::new();
    for source in sources {
        let source = project::expand_tilde(source);
        let name = source
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| Error::msg(format!("Cannot import {}", source.display())))?;
        if !source.exists() {
            return Err(Error::msg(format!("{} does not exist", source.display())));
        }
        let canonical_root = std::fs::canonicalize(root)?;
        if std::fs::canonicalize(&source)?.starts_with(&canonical_root) {
            return Err(Error::msg(format!("{name} is already in this project")));
        }
        let target = unique_path(&dest, &name);
        copy_recursive(&source, &target)?;
        let rel_of = |p: &Path| p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
        if target.is_dir() {
            let rel = rel_of(&target);
            added.extend(project::list_files(&target)?.into_iter().map(|f| format!("{rel}/{f}")));
        } else {
            added.push(rel_of(&target));
        }
    }
    Ok(added)
}

/// Writes `bytes` to an absolute path via a temporary file, then flushes it
/// to the device, so a USB stick pulled straight after has the whole file.
fn write_out(dest: &Path, overwrite: bool, write: impl FnOnce(&Path) -> Result<()>) -> Result<String> {
    let dest = if dest.is_absolute() { dest.to_path_buf() } else { project::expand_tilde(&dest.to_string_lossy()) };
    let parent = dest.parent().ok_or_else(|| Error::msg("Choose a folder to save into"))?;
    if !parent.is_dir() {
        return Err(Error::msg(format!("{} does not exist", parent.display())));
    }
    if dest.is_dir() {
        return Err(Error::msg(format!("{} is a folder", dest.display())));
    }
    if dest.exists() && !overwrite {
        return Err(Error::msg(format!("EXISTS:{}", dest.display())));
    }
    let tmp = parent.join(format!(
        ".{}.overleafy-tmp",
        dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    ));
    let result = write(&tmp).and_then(|_| {
        std::fs::File::open(&tmp)?.sync_all()?;
        std::fs::rename(&tmp, &dest)?;
        Ok(())
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| match e.0.as_str() {
        m if m.contains("Permission denied") => Error::msg(format!("Not allowed to write to {}", parent.display())),
        m if m.contains("No space left") => Error::msg(format!("{} is full", parent.display())),
        m if m.contains("Read-only file system") => Error::msg(format!("{} is read-only", parent.display())),
        _ => e,
    })?;
    Ok(dest.to_string_lossy().into_owned())
}

pub fn export_pdf(pdf: &Path, dest: &str, overwrite: bool) -> Result<String> {
    if !pdf.exists() {
        return Err(Error::msg("There is no PDF yet. Fix any errors and compile first."));
    }
    write_out(Path::new(dest), overwrite, |tmp| {
        std::fs::copy(pdf, tmp)?;
        Ok(())
    })
}

pub fn save_text(dest: &str, content: &str, overwrite: bool) -> Result<String> {
    write_out(Path::new(dest), overwrite, |tmp| {
        std::fs::write(tmp, content)?;
        Ok(())
    })
}

/// A .zip of the project's own files at the top level (what arXiv, journals
/// and Overleaf expect), without Git history or build output.
pub async fn export_zip(root: &Path, dest: &str, overwrite: bool) -> Result<String> {
    let files = project::list_files(root)?;
    let dest = Path::new(dest);
    // bsdtar picks the format from the name, so the temporary file keeps .zip.
    let mut zip_tmp: Option<PathBuf> = None;
    let written = write_out(dest, overwrite, |tmp| {
        let named = tmp.with_extension("zip");
        zip_tmp = Some(named.clone());
        let mut child = std::process::Command::new("bsdtar")
            .arg("-a")
            .arg("-cf")
            .arg(&named)
            .args(["-C"])
            .arg(root)
            .args(["-T", "-"])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| Error::msg(format!("Could not run bsdtar (libarchive): {e}")))?;
        child.stdin.take().unwrap().write_all(files.join("\n").as_bytes())?;
        let output = child.wait_with_output()?;
        if !output.status.success() {
            return Err(Error::msg(String::from_utf8_lossy(&output.stderr).trim().to_string()));
        }
        std::fs::rename(&named, tmp)?;
        Ok(())
    });
    if let Some(named) = zip_tmp {
        let _ = std::fs::remove_file(named);
    }
    written
}

/// Unpacks a .zip or tarball into `dest` with bsdtar, which refuses absolute
/// paths and `..` entries. A single top-level folder is lifted up a level,
/// so "thesis.zip" containing "thesis/..." gives the files directly.
pub async fn extract_archive(archive: &Path, dest: &Path) -> Result<()> {
    std::fs::create_dir_all(dest)?;
    let output = Command::new("bsdtar")
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(dest)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|e| Error::msg(format!("Could not run bsdtar (libarchive): {e}")))?;
    if !output.status.success() {
        return Err(Error::msg(format!(
            "Could not unpack {}: {}",
            archive.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let entries: Vec<_> = std::fs::read_dir(dest)?
        .flatten()
        .filter(|e| e.file_name() != "__MACOSX" && e.file_name() != ".DS_Store")
        .collect();
    if entries.len() == 1 && entries[0].path().is_dir() {
        let inner = entries[0].path();
        let lifted = dest.with_extension("overleafy-lift");
        std::fs::rename(&inner, &lifted)?;
        std::fs::remove_dir_all(dest)?;
        std::fs::rename(&lifted, dest)?;
    }
    let _ = std::fs::remove_dir_all(dest.join("__MACOSX"));
    Ok(())
}

pub fn is_archive(path: &Path) -> bool {
    let name = path.to_string_lossy().to_lowercase();
    [".zip", ".tar", ".tar.gz", ".tgz", ".tar.xz", ".tar.bz2", ".tar.zst"].iter().any(|ext| name.ends_with(ext))
}

/// The project folder name for an imported folder, archive or Git URL.
pub fn project_name_for(source: &str) -> String {
    let last = source.trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or("project");
    let lower = last.to_lowercase();
    let mut name = last.to_string();
    for ext in [".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst", ".tgz", ".tar", ".zip", ".git"] {
        if lower.ends_with(ext) {
            name.truncate(name.len() - ext.len());
            break;
        }
    }
    let clean: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || " _.-".contains(c) { c } else { '-' })
        .collect::<String>()
        .trim_matches(|c: char| c == '.' || c == '-' || c == ' ')
        .to_string();
    if clean.is_empty() {
        "project".into()
    } else {
        clean
    }
}

/// Only URLs git can fetch over the network, never `ext::` or local
/// transports that run commands.
pub fn valid_clone_url(url: &str) -> bool {
    let url = url.trim();
    let scp = url.contains('@') && url.contains(':') && !url.contains("://") && !url.starts_with('-');
    (url.starts_with("https://") || url.starts_with("http://") || url.starts_with("ssh://") || url.starts_with("git://") || scp)
        && !url.chars().any(char::is_whitespace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_usb_partitions_in_lsblk_output() {
        let json = r#"{"blockdevices": [
          {"path":"/dev/nvme0n1","label":null,"mountpoint":null,"rm":false,"hotplug":false,"fstype":null,"size":"476.9G","type":"disk","model":"Samsung SSD",
           "children":[
             {"path":"/dev/nvme0n1p1","label":null,"mountpoint":"/boot","rm":false,"hotplug":false,"fstype":"vfat","size":"1G","type":"part","model":null},
             {"path":"/dev/nvme0n1p2","label":null,"mountpoint":"/","rm":false,"hotplug":false,"fstype":"ext4","size":"475G","type":"part","model":null}]},
          {"path":"/dev/sdb","label":null,"mountpoint":null,"rm":true,"hotplug":true,"fstype":null,"size":"29.3G","type":"disk","model":"SanDisk Ultra ",
           "children":[
             {"path":"/dev/sdb1","label":"STICK","mountpoint":"/run/media/me/STICK","rm":true,"hotplug":true,"fstype":"vfat","size":"29.3G","type":"part","model":null}]},
          {"path":"/dev/sdc","label":null,"mountpoint":null,"rm":"1","hotplug":"1","fstype":null,"size":"64G","type":"disk","model":"Card Reader",
           "children":[
             {"path":"/dev/sdc1","label":"","mountpoint":null,"rm":"1","hotplug":"1","fstype":"exfat","size":"64G","type":"part","model":null}]}
        ]}"#;
        let drives = parse_lsblk(json);
        assert_eq!(drives.len(), 2);
        assert_eq!(drives[0].label, "STICK");
        assert_eq!(drives[0].path, "/run/media/me/STICK");
        assert_eq!(drives[0].device.as_deref(), Some("/dev/sdb1"));
        assert_eq!(drives[1].label, "Card Reader");
        assert_eq!(drives[1].path, "");
    }

    #[test]
    fn names_projects_from_sources() {
        assert_eq!(project_name_for("/run/media/me/STICK/My Thesis.zip"), "My Thesis");
        assert_eq!(project_name_for("https://github.com/me/paper.git"), "paper");
        assert_eq!(project_name_for("git@github.com:me/lab-report.git"), "lab-report");
        assert_eq!(project_name_for("/home/me/Downloads/notes.tar.gz"), "notes");
        assert_eq!(project_name_for("/home/me/old thesis/"), "old thesis");
        assert_eq!(project_name_for("/x/..."), "project");
    }

    #[test]
    fn accepts_only_network_clone_urls() {
        assert!(valid_clone_url("https://github.com/me/paper.git"));
        assert!(valid_clone_url("git@github.com:me/paper.git"));
        assert!(valid_clone_url("ssh://git@host/x.git"));
        assert!(!valid_clone_url("ext::sh -c touch% /tmp/pwned"));
        assert!(!valid_clone_url("/home/me/repo"));
        assert!(!valid_clone_url("file:///etc"));
        assert!(!valid_clone_url("--upload-pack=x"));
    }

    #[test]
    fn refuses_bad_devices() {
        assert!(valid_device("/dev/sdb1").is_ok());
        assert!(valid_device("/dev/mmcblk0p1").is_ok());
        assert!(valid_device("/dev/sdb1; rm -rf ~").is_err());
        assert!(valid_device("/etc/passwd").is_err());
    }

    #[test]
    fn exports_without_clobbering() {
        let dir = std::env::temp_dir().join(format!("overleafy-export-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("in.pdf");
        std::fs::write(&pdf, "%PDF-1.5 test").unwrap();
        let out = dir.join("out.pdf").to_string_lossy().into_owned();
        assert_eq!(export_pdf(&pdf, &out, false).unwrap(), out);
        assert!(export_pdf(&pdf, &out, false).unwrap_err().0.starts_with("EXISTS:"));
        assert!(export_pdf(&pdf, &out, true).is_ok());
        assert!(export_pdf(&pdf, &dir.join("nope/x.pdf").to_string_lossy(), false).is_err());
        assert!(export_pdf(&dir.join("missing.pdf"), &out, true).is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temporary files left behind");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
