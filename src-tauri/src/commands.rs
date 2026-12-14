//! The Tauri commands behind src/backend/tauri.ts. Each one matches a method
//! of the Backend interface in src/backend/api.ts.

use crate::compile::{view_pdf_path, CompileResult, Compiler};
use crate::error::{Error, Result};
use crate::git::{self, Commit, GitStatus};
use crate::project::{self, Project, ProjectSummary};
use crate::synctex::{self, SourceLocation, SyncBox};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, State};

struct OpenProject {
    root: PathBuf,
    main_file: String,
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

    fn root_and_main(&self) -> Result<(PathBuf, String)> {
        self.project
            .lock()
            .unwrap()
            .as_ref()
            .map(|p| (p.root.clone(), p.main_file.clone()))
            .ok_or_else(|| Error::msg("No project is open"))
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

#[tauri::command]
pub async fn open_project(state: State<'_, AppState>, root: String) -> Result<Project> {
    let root = project::expand_tilde(&root);
    let root = std::fs::canonicalize(&root).map_err(|_| Error::msg(format!("Not a folder: {}", root.display())))?;
    if !root.is_dir() {
        return Err(Error::msg(format!("Not a folder: {}", root.display())));
    }
    project::ensure_gitignore(&root)?;
    git::ensure_repo(&root).await?;
    let files = project::list_files(&root)?;
    let main_file = project::detect_main_file(&root, &files);
    project::remember(&root)?;
    state.compiler.cancel();
    *state.project.lock().unwrap() = Some(OpenProject { root: root.clone(), main_file: main_file.clone() });
    Ok(Project { root: root.to_string_lossy().into_owned(), name: project::name_of(&root), main_file, files })
}

#[tauri::command]
pub async fn create_project(state: State<'_, AppState>, name: String) -> Result<Project> {
    let name = name.trim().to_string();
    if !project::valid_project_name(&name) {
        return Err(Error::msg("Use letters, numbers, spaces, dots and dashes"));
    }
    let root = project::projects_dir().join(&name);
    if root.exists() {
        return Err(Error::msg(format!("{} already exists", root.display())));
    }
    std::fs::create_dir_all(&root)?;
    std::fs::write(root.join("main.tex"), project::TEMPLATE.replace("{{title}}", &name))?;
    open_project(state, root.to_string_lossy().into_owned()).await
}

#[tauri::command]
pub fn list_files(state: State<'_, AppState>) -> Result<Vec<String>> {
    project::list_files(&state.root()?)
}

#[tauri::command]
pub fn read_file(state: State<'_, AppState>, path: String) -> Result<String> {
    let abs = project::resolve_in(&state.root()?, &path)?;
    Ok(std::fs::read_to_string(abs)?)
}

#[tauri::command]
pub fn write_file(state: State<'_, AppState>, path: String, content: String) -> Result<()> {
    let abs = project::resolve_in(&state.root()?, &path)?;
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Write then rename, so a compile never reads a half-written file.
    let tmp = abs.with_file_name(format!(
        "{}.overleafy-tmp",
        abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    ));
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, &abs)?;
    Ok(())
}

#[tauri::command]
pub async fn compile(state: State<'_, AppState>, main_file: String) -> Result<CompileResult> {
    let root = state.root()?;
    let main = if main_file.is_empty() { state.root_and_main()?.1 } else { main_file };
    project::resolve_in(&root, &main)?;
    if let Some(open) = state.project.lock().unwrap().as_mut() {
        open.main_file = main.clone();
    }
    state.compiler.compile(&root, &main).await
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
pub async fn git_pull(state: State<'_, AppState>) -> Result<String> {
    git::pull(&state.root()?).await
}
