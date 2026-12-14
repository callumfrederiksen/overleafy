import { invoke } from "@tauri-apps/api/core";
import type { Backend } from "./api";

/**
 * Backend over Tauri IPC. Each method maps to a #[tauri::command] in
 * src-tauri/src/commands.rs; Tauri converts camelCase argument names to the
 * Rust snake_case parameters.
 */
export function tauriBackend(): Backend {
  return {
    startupProject: () => invoke("startup_project"),
    quit: () => invoke("quit"),
    listProjects: () => invoke("list_projects"),
    openProject: (root) => invoke("open_project", { root }),
    createProject: (name) => invoke("create_project", { name }),
    listFiles: () => invoke("list_files"),
    readFile: (path) => invoke("read_file", { path }),
    writeFile: (path, content) => invoke("write_file", { path, content }),
    compile: (mainFile) => invoke("compile", { mainFile }),
    // read_pdf returns a raw ipc::Response, which arrives as an ArrayBuffer
    // instead of a slow JSON array of numbers.
    readPdf: async () => new Uint8Array(await invoke<ArrayBuffer>("read_pdf")),
    syncForward: (file, line, column) => invoke("sync_forward", { file, line, column }),
    syncInverse: (page, x, y) => invoke("sync_inverse", { page, x, y }),
    gitStatus: () => invoke("git_status"),
    gitLog: (limit) => invoke("git_log", { limit }),
    gitShow: (hash) => invoke("git_show", { hash }),
    gitCommit: (message) => invoke("git_commit", { message }),
    gitRestore: (hash) => invoke("git_restore", { hash }),
    gitPush: () => invoke("git_push"),
    gitPull: () => invoke("git_pull"),
  };
}
