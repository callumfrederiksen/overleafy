//! The Tauri commands behind src/backend/tauri.ts. Each one matches a method
//! of the Backend interface in src/backend/api.ts.

use crate::compile::{view_pdf_path, CompileResult, Compiler};
use crate::error::{Error, Result};
use crate::files::{self, DirEntry, Place};
use crate::git::{self, Commit, GitStatus};
use crate::project::{self, Project, ProjectSettings, ProjectSummary};
use crate::synctex::{self, SourceLocation, SyncBox};
use crate::system::{self, SystemStatus, WifiNetwork};
use crate::text;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, State};

struct OpenProject {
    root: PathBuf,
    settings: ProjectSettings,
}

pub struct AppState {
    project: Mutex<Option<OpenProject>>,
    compiler: Compiler,
    startup: Option<String>,
}

impl AppState {
    pub fn new(startup: Option<String>) -> Self {
        AppState { project: Mutex::new(None), compiler: Compiler::default(), startup }
    }

    fn root(&self) -> Result<PathBuf> {
        self.project
            .lock()
            .unwrap()
            .as_ref()
            .map(|p| p.root.clone())
            .ok_or_else(|| Error::msg("No project is open"))
    }

    fn root_and_settings(&self) -> Result<(PathBuf, ProjectSettings)> {
        self.project
            .lock()
            .unwrap()
            .as_ref()
            .map(|p| (p.root.clone(), p.settings.clone()))
            .ok_or_else(|| Error::msg("No project is open"))
    }

    fn root_and_main(&self) -> Result<(PathBuf, String)> {
        self.root_and_settings().map(|(root, settings)| (root, settings.main_file))
    }
}

#[tauri::command]
pub fn startup_project(state: State<'_, AppState>) -> Option<String> {
    state.startup.clone()
}

#[tauri::command]
pub fn quit(app: AppHandle, state: State<'_, AppState>) {
    state.compiler.cancel();
    app.exit(0);
}

#[tauri::command]
pub fn list_projects() -> Vec<ProjectSummary> {
    project::list_projects()
}

async fn open_root(state: &AppState, root: &Path) -> Result<Project> {
    let root = std::fs::canonicalize(root).map_err(|_| Error::msg(format!("Not a folder: {}", root.display())))?;
    if !root.is_dir() {
        return Err(Error::msg(format!("Not a folder: {}", root.display())));
    }
    if root == Path::new("/") || Some(root.as_path()) == std::env::var_os("HOME").as_deref().map(Path::new) {
        return Err(Error::msg("Choose a project folder, not your whole home folder"));
    }
    project::ensure_gitignore(&root)?;
    // A folder with no LaTeX yet gets the starter document.
    if !project::list_files(&root)?.iter().any(|f| f.ends_with(".tex")) {
        std::fs::write(root.join("main.tex"), project::TEMPLATE.replace("{{title}}", &project::name_of(&root)))?;
    }
    git::ensure_repo(&root).await?;
    let files = project::list_files(&root)?;
    let settings = project::load_settings(&root, &files);
    project::remember(&root)?;
    state.compiler.cancel();
    *state.project.lock().unwrap() = Some(OpenProject { root: root.clone(), settings: settings.clone() });
    Ok(Project {
        root: root.to_string_lossy().into_owned(),
        name: project::name_of(&root),
        main_file: settings.main_file.clone(),
        files,
        settings,
    })
}

#[tauri::command]
pub async fn open_project(state: State<'_, AppState>, root: String) -> Result<Project> {
    open_root(&state, &project::expand_tilde(&root)).await
}

#[tauri::command]
pub async fn create_project(
    state: State<'_, AppState>,
    name: String,
    files: Option<std::collections::BTreeMap<String, String>>,
) -> Result<Project> {
    let name = name.trim().to_string();
    if !project::valid_project_name(&name) {
        return Err(Error::msg("Use letters, numbers, spaces, dots and dashes"));
    }
    let root = project::projects_dir().join(&name);
    if root.exists() {
        return Err(Error::msg(format!("{} already exists", root.display())));
    }
    std::fs::create_dir_all(&root)?;
    if let Err(error) = project::write_template(&root, &name, files.as_ref()) {
        let _ = std::fs::remove_dir_all(&root);
        return Err(error);
    }
    open_root(&state, &root).await
}

#[tauri::command]
pub async fn set_project_settings(state: State<'_, AppState>, settings: ProjectSettings) -> Result<ProjectSettings> {
    let root = state.root()?;
    project::resolve_in(&root, &settings.main_file)?;
    if !["auto", "pdflatex", "xelatex", "lualatex"].contains(&settings.engine.as_str()) {
        return Err(Error::msg(format!("Unknown engine {}", settings.engine)));
    }
    project::save_settings(&root, &settings)?;
    if let Some(open) = state.project.lock().unwrap().as_mut() {
        open.settings = settings.clone();
    }
    Ok(settings)
}

#[tauri::command]
pub async fn import_project(state: State<'_, AppState>, source: String) -> Result<Project> {
    let source = project::expand_tilde(&source);
    if !source.exists() {
        return Err(Error::msg(format!("{} does not exist", source.display())));
    }
    let dir = project::projects_dir();
    std::fs::create_dir_all(&dir)?;
    let dest = project::unique_path(&dir, &files::project_name_for(&source.to_string_lossy()));
    if source.is_dir() {
        if std::fs::canonicalize(&source)?.starts_with(std::fs::canonicalize(&dir)?) {
            return open_root(&state, &source).await;
        }
        project::copy_recursive(&source, &dest)?;
        let _ = std::fs::remove_dir_all(dest.join(".overleafy"));
    } else if files::is_archive(&source) {
        if let Err(e) = files::extract_archive(&source, &dest).await {
            let _ = std::fs::remove_dir_all(&dest);
            return Err(e);
        }
    } else {
        return Err(Error::msg("Choose a project folder or a .zip"));
    }
    open_root(&state, &dest).await
}

#[tauri::command]
pub async fn clone_project(state: State<'_, AppState>, url: String) -> Result<Project> {
    let url = url.trim().to_string();
    if !files::valid_clone_url(&url) {
        return Err(Error::msg("Use an https:// or git@ address, e.g. https://github.com/you/thesis.git"));
    }
    let dir = project::projects_dir();
    std::fs::create_dir_all(&dir)?;
    let dest = project::unique_path(&dir, &files::project_name_for(&url));
    git::clone(&url, &dest).await?;
    open_root(&state, &dest).await
}

#[tauri::command]
pub fn list_files(state: State<'_, AppState>) -> Result<Vec<String>> {
    project::list_files(&state.root()?)
}

#[tauri::command]
pub fn read_file(state: State<'_, AppState>, path: String) -> Result<String> {
    let abs = project::resolve_in(&state.root()?, &path)?;
    text::decode(&path, &std::fs::read(abs)?)
}

#[tauri::command]
pub fn convert_to_utf8(state: State<'_, AppState>, path: String) -> Result<()> {
    let abs = project::resolve_in(&state.root()?, &path)?;
    let converted = text::from_windows_1252(&std::fs::read(&abs)?);
    std::fs::write(abs, converted)?;
    Ok(())
}

#[tauri::command]
pub fn rename_path(state: State<'_, AppState>, from: String, to: String) -> Result<()> {
    let root = state.root()?;
    let (src, dest) = (project::resolve_in(&root, &from)?, project::resolve_in(&root, &to)?);
    if !src.exists() {
        return Err(Error::msg(format!("{from} does not exist")));
    }
    // A case-only rename (Fig.png to fig.png) is the same file on some disks.
    let same = std::fs::canonicalize(&src).ok() == std::fs::canonicalize(&dest).ok();
    if dest.exists() && !same {
        return Err(Error::msg(format!("{to} already exists")));
    }
    if dest.starts_with(&src) && src != dest {
        return Err(Error::msg("Cannot move a folder into itself"));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::rename(&src, &dest)?;
    remove_empty_parents(&root, &src);
    if let Some(open) = state.project.lock().unwrap().as_mut() {
        if open.settings.main_file == from {
            open.settings.main_file = to.clone();
            let _ = project::save_settings(&root, &open.settings);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn delete_path(state: State<'_, AppState>, path: String) -> Result<()> {
    let root = state.root()?;
    let abs = project::resolve_in(&root, &path)?;
    if abs == root {
        return Err(Error::msg("Cannot delete the project itself"));
    }
    if abs.is_dir() {
        std::fs::remove_dir_all(&abs)?;
    } else {
        std::fs::remove_file(&abs)?;
    }
    remove_empty_parents(&root, &abs);
    Ok(())
}

#[tauri::command]
pub fn copy_path(state: State<'_, AppState>, from: String, to: String) -> Result<()> {
    let root = state.root()?;
    let (src, dest) = (project::resolve_in(&root, &from)?, project::resolve_in(&root, &to)?);
    if dest.exists() {
        return Err(Error::msg(format!("{to} already exists")));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    project::copy_recursive(&src, &dest)?;
    Ok(())
}

/// Removes folders left empty by a move or delete, up to the project root.
fn remove_empty_parents(root: &Path, path: &Path) {
    let mut dir = path.parent();
    while let Some(d) = dir {
        if d == root || std::fs::remove_dir(d).is_err() {
            break;
        }
        dir = d.parent();
    }
}

#[tauri::command]
pub async fn list_places() -> Vec<Place> {
    files::list_places().await
}

#[tauri::command]
pub async fn mount_drive(device: String) -> Result<String> {
    files::mount_drive(&device).await
}

#[tauri::command]
pub async fn eject_drive(device: String) -> Result<()> {
    files::eject_drive(&device).await
}

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<DirEntry>> {
    files::list_dir(&path)
}

#[tauri::command]
pub fn import_files(state: State<'_, AppState>, sources: Vec<String>, dest_dir: String) -> Result<Vec<String>> {
    files::import_files(&state.root()?, &sources, &dest_dir)
}

#[tauri::command]
pub fn export_pdf(state: State<'_, AppState>, dest: String, overwrite: bool) -> Result<String> {
    let (root, main) = state.root_and_main()?;
    files::export_pdf(&view_pdf_path(&root, &main), &dest, overwrite)
}

#[tauri::command]
pub fn dictionaries() -> Vec<String> {
    crate::spell::list()
}

#[tauri::command]
pub fn dictionary(lang: String) -> Result<crate::spell::Dictionary> {
    crate::spell::load(&lang)
}

#[tauri::command]
pub fn save_text(dest: String, content: String, overwrite: bool) -> Result<String> {
    files::save_text(&dest, &content, overwrite)
}

#[tauri::command]
pub async fn export_zip(state: State<'_, AppState>, dest: String, overwrite: bool) -> Result<String> {
    files::export_zip(&state.root()?, &dest, overwrite).await
}

#[tauri::command]
pub fn write_file(state: State<'_, AppState>, path: String, content: String) -> Result<()> {
    let abs = project::resolve_in(&state.root()?, &path)?;
    if abs.is_dir() {
        return Err(Error::msg(format!("{path} is a folder")));
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Write then rename, so a compile never reads a half-written file.
    let tmp = abs.with_file_name(format!(
        "{}.overleafy-tmp",
        abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    ));
    let existing = std::fs::read(&abs).ok();
    std::fs::write(&tmp, text::keep_style(existing.as_deref(), &content))?;
    std::fs::rename(&tmp, &abs)?;
    Ok(())
}

#[tauri::command]
pub async fn compile(state: State<'_, AppState>, main_file: String) -> Result<CompileResult> {
    let (root, mut settings) = state.root_and_settings()?;
    if !main_file.is_empty() && main_file != settings.main_file {
        project::resolve_in(&root, &main_file)?;
        settings.main_file = main_file;
        project::save_settings(&root, &settings)?;
        if let Some(open) = state.project.lock().unwrap().as_mut() {
            open.settings = settings.clone();
        }
    }
    if !root.join(&settings.main_file).is_file() {
        return Err(Error::msg(format!(
            "The main file {} is missing. Choose another with Ctrl+K, then \"main file\".",
            settings.main_file
        )));
    }
    state.compiler.compile(&root, &settings).await
}

#[tauri::command]
pub fn cancel_compile(state: State<'_, AppState>) {
    state.compiler.stop();
}

#[tauri::command]
pub fn read_pdf(state: State<'_, AppState>) -> Result<tauri::ipc::Response> {
    let (root, main) = state.root_and_main()?;
    let bytes = std::fs::read(view_pdf_path(&root, &main)).map_err(|_| Error::msg("No PDF yet"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn sync_forward(state: State<'_, AppState>, file: String, line: u32, column: u32) -> Result<Vec<SyncBox>> {
    let (root, main) = state.root_and_main()?;
    project::resolve_in(&root, &file)?;
    Ok(synctex::forward(&root, &view_pdf_path(&root, &main), &file, line, column).await)
}

#[tauri::command]
pub async fn sync_inverse(state: State<'_, AppState>, page: u32, x: f64, y: f64) -> Result<Option<SourceLocation>> {
    let (root, main) = state.root_and_main()?;
    Ok(synctex::inverse(&root, &view_pdf_path(&root, &main), page, x, y).await)
}

#[tauri::command]
pub async fn git_status(state: State<'_, AppState>) -> Result<GitStatus> {
    git::status(&state.root()?).await
}

#[tauri::command]
pub async fn git_log(state: State<'_, AppState>, limit: u32) -> Result<Vec<Commit>> {
    git::log(&state.root()?, limit).await
}

#[tauri::command]
pub async fn git_show(state: State<'_, AppState>, hash: String) -> Result<String> {
    git::show(&state.root()?, &hash).await
}

#[tauri::command]
pub async fn git_commit(state: State<'_, AppState>, message: String) -> Result<Option<Commit>> {
    git::commit(&state.root()?, &message).await
}

#[tauri::command]
pub async fn git_restore(state: State<'_, AppState>, hash: String) -> Result<Option<Commit>> {
    git::restore(&state.root()?, &hash).await
}

#[tauri::command]
pub async fn git_push(state: State<'_, AppState>) -> Result<String> {
    git::push(&state.root()?).await
}

#[tauri::command]
pub async fn git_set_remote(state: State<'_, AppState>, url: String) -> Result<()> {
    let url = url.trim();
    if !files::valid_clone_url(url) {
        return Err(Error::msg("Use an https:// or git@ address, e.g. git@github.com:you/thesis.git"));
    }
    git::set_remote(&state.root()?, url).await
}

/// This machine's public SSH key, made on first use, to add to GitHub or
/// Fetches a reference online: BibTeX for a DOI, Open Library JSON for an
/// ISBN. The only network use outside Git, and only when asked.
#[tauri::command]
pub async fn lookup_reference(kind: String, id: String) -> Result<String> {
    crate::lookup::fetch(&kind, &id).await
}

/// GitLab so push and pull work without a password.
#[tauri::command]
pub async fn ssh_public_key() -> Result<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| Error::msg("No home folder"))?;
    let ssh = home.join(".ssh");
    for name in ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"] {
        if let Ok(key) = std::fs::read_to_string(ssh.join(name)) {
            return Ok(key.trim().to_string());
        }
    }
    std::fs::create_dir_all(&ssh)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700))?;
    }
    let host = std::fs::read_to_string("/etc/hostname").map(|h| h.trim().to_string()).unwrap_or_else(|_| "computer".into());
    let key = ssh.join("id_ed25519");
    let out = tokio::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", &format!("overleafy@{host}"), "-f"])
        .arg(&key)
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map_err(|e| Error::msg(format!("Could not run ssh-keygen (openssh): {e}")))?;
    if !out.status.success() {
        return Err(Error::msg(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(std::fs::read_to_string(ssh.join("id_ed25519.pub"))?.trim().to_string())
}

#[tauri::command]
pub async fn git_pull(state: State<'_, AppState>) -> Result<String> {
    git::pull(&state.root()?).await
}

#[tauri::command]
pub async fn system_status() -> SystemStatus {
    system::status().await
}

#[tauri::command]
pub async fn wifi_scan() -> Result<Vec<WifiNetwork>> {
    system::wifi_scan().await
}

#[tauri::command]
pub async fn wifi_connect(ssid: String, password: Option<String>) -> Result<()> {
    system::wifi_connect(&ssid, password.as_deref().filter(|p| !p.is_empty())).await
}

#[tauri::command]
pub async fn wifi_set_enabled(enabled: bool) -> Result<()> {
    system::wifi_set_enabled(enabled).await
}

#[tauri::command]
pub async fn adjust_brightness(step: i32) -> Result<u8> {
    system::adjust_brightness(step).await
}

#[tauri::command]
pub async fn adjust_volume(step: i32) -> Result<String> {
    system::adjust_volume(step).await
}

#[tauri::command]
pub async fn power(app: AppHandle, state: State<'_, AppState>, action: String) -> Result<()> {
    if action != "suspend" {
        state.compiler.cancel();
    }
    system::power(&action).await?;
    let _ = app;
    Ok(())
}
