//! Overleafy's Rust core: the only part that touches disk, TeX and Git. The
//! web UI in ../src talks to it over Tauri IPC.

// No console window on Windows release builds (harmless elsewhere).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod compile;
mod error;
mod files;
mod git;
mod lookup;
mod preamble;
mod project;
mod spell;
mod synctex;
mod system;
mod text;

fn main() {
    // WebKitGTK's DMA-BUF renderer shows a blank window on some GPUs and
    // VMs, notably under a bare compositor like cage. Opt out unless the
    // user has decided otherwise.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // `overleafy ~/thesis` opens that folder.
    let startup = std::env::args().skip(1).find(|arg| !arg.starts_with('-'));

    tauri::Builder::default()
        .manage(commands::AppState::new(startup))
        .invoke_handler(tauri::generate_handler![
            commands::startup_project,
            commands::quit,
            commands::list_projects,
            commands::open_project,
            commands::create_project,
            commands::set_project_settings,
            commands::import_project,
            commands::clone_project,
            commands::list_files,
            commands::read_file,
            commands::write_file,
            commands::convert_to_utf8,
            commands::rename_path,
            commands::delete_path,
            commands::copy_path,
            commands::list_places,
            commands::mount_drive,
            commands::eject_drive,
            commands::list_dir,
            commands::import_files,
            commands::export_pdf,
            commands::export_zip,
            commands::save_text,
            commands::dictionaries,
            commands::dictionary,
            commands::compile,
            commands::cancel_compile,
            commands::read_pdf,
            commands::sync_forward,
            commands::sync_inverse,
            commands::git_status,
            commands::git_log,
            commands::git_show,
            commands::git_commit,
            commands::git_restore,
            commands::git_push,
            commands::git_pull,
            commands::git_set_remote,
            commands::ssh_public_key,
            commands::lookup_reference,
            commands::system_status,
            commands::wifi_scan,
            commands::wifi_connect,
            commands::wifi_set_enabled,
            commands::adjust_brightness,
            commands::adjust_volume,
            commands::power,
        ])
        .run(tauri::generate_context!())
        .expect("Overleafy failed to start");
}
