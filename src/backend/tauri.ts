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
    createProject: (name, files) => invoke("create_project", { name, files: files ?? null }),
    setProjectSettings: (settings) => invoke("set_project_settings", { settings }),
    importProject: (source) => invoke("import_project", { source }),
    cloneProject: (url) => invoke("clone_project", { url }),
    listFiles: () => invoke("list_files"),
    readFile: (path) => invoke("read_file", { path }),
    writeFile: (path, content) => invoke("write_file", { path, content }),
    convertToUtf8: (path) => invoke("convert_to_utf8", { path }),
    renamePath: (from, to) => invoke("rename_path", { from, to }),
    deletePath: (path) => invoke("delete_path", { path }),
    copyPath: (from, to) => invoke("copy_path", { from, to }),
    listPlaces: () => invoke("list_places"),
    mountDrive: (device) => invoke("mount_drive", { device }),
    ejectDrive: (device) => invoke("eject_drive", { device }),
    listDir: (path) => invoke("list_dir", { path }),
    importFiles: (sources, destDir) => invoke("import_files", { sources, destDir }),
    exportPdf: (dest, overwrite) => invoke("export_pdf", { dest, overwrite }),
    exportZip: (dest, overwrite) => invoke("export_zip", { dest, overwrite }),
    compile: (mainFile) => invoke("compile", { mainFile }),
    cancelCompile: () => invoke("cancel_compile"),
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
    gitSetRemote: (url) => invoke("git_set_remote", { url }),
    sshPublicKey: () => invoke("ssh_public_key"),
    lookupReference: (kind, id) => invoke("lookup_reference", { kind, id }),
    dictionaries: () => invoke("dictionaries"),
    dictionary: (lang) => invoke("dictionary", { lang }),
    saveText: (dest, content, overwrite) => invoke("save_text", { dest, content, overwrite }),
    systemStatus: () => invoke("system_status"),
    wifiScan: () => invoke("wifi_scan"),
    wifiConnect: (ssid, password) => invoke("wifi_connect", { ssid, password }),
    wifiSetEnabled: (enabled) => invoke("wifi_set_enabled", { enabled }),
    adjustBrightness: (step) => invoke("adjust_brightness", { step }),
    adjustVolume: (step) => invoke("adjust_volume", { step }),
    power: (action) => invoke("power", { action }),
  };
}
