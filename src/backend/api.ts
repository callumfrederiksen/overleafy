/**
 * The contract between the UI and whatever owns disk, TeX and Git.
 *
 * The UI never touches the filesystem or spawns processes itself. In the
 * desktop app the Rust core (src-tauri) implements this over Tauri IPC; in a
 * browser the dev backend (dev-server) implements it over HTTP. A hosted
 * version later only needs another implementation of this interface.
 *
 * All paths are relative to the project root and use forward slashes.
 */

export interface ProjectSummary {
  /** Absolute path on the machine running the backend. */
  root: string;
  name: string;
  /** Unix milliseconds of the last time it was opened, if known. */
  openedAt?: number;
}

export interface Project {
  root: string;
  name: string;
  /** The file passed to the TeX engine, e.g. "main.tex". */
  mainFile: string;
  files: string[];
  settings: ProjectSettings;
}

export type CompileStatus = "ok" | "error" | "cancelled" | "timeout";

export interface CompileResult {
  status: CompileStatus;
  /** Full TeX log; the UI parses it into diagnostics. */
  log: string;
  durationMs: number;
  /** Whether a PDF exists after this run (it can exist despite errors). */
  hasPdf: boolean;
  /** The engine used, e.g. "pdflatex". */
  engine: string;
}

/** A box on a PDF page, in PDF points from the page's top-left corner. */
export interface SyncBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SourceLocation {
  file: string;
  line: number;
}

export interface GitStatus {
  branch: string;
  /** Number of changed, added or deleted files since the last commit. */
  changes: number;
  hasRemote: boolean;
  ahead: number;
  behind: number;
}

export interface Commit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  /** Unix milliseconds. */
  time: number;
}

/** A folder or file outside the project, for import and export. */
export interface DirEntry {
  name: string;
  /** Absolute path. */
  path: string;
  isDir: boolean;
  size: number;
  /** Unix milliseconds. */
  modified: number;
}

export type PlaceKind = "home" | "documents" | "downloads" | "desktop" | "projects" | "drive";

/** A starting point for browsing: a home folder or a removable drive. */
export interface Place {
  kind: PlaceKind;
  label: string;
  /** Absolute path; empty for a drive that is not mounted yet. */
  path: string;
  /** For drives: the block device, e.g. /dev/sdb1, used to mount and eject. */
  device?: string;
  size?: string;
}

export interface Battery {
  /** 0 to 100. */
  percent: number;
  charging: boolean;
}

export interface WifiNetwork {
  ssid: string;
  /** 0 to 100. */
  signal: number;
  secure: boolean;
  connected: boolean;
}

export interface SystemStatus {
  battery: Battery | null;
  /** The connected Wi-Fi network's name, null when offline or not on Wi-Fi. */
  wifi: string | null;
  /** Which optional controls this machine supports. */
  can: { wifi: boolean; brightness: boolean; volume: boolean; power: boolean };
}

export type PowerAction = "suspend" | "reboot" | "poweroff";

export interface ProjectSettings {
  /** The file passed to the TeX engine. */
  mainFile: string;
  /** "auto" picks XeLaTeX or LuaLaTeX when the preamble needs it. */
  engine: "auto" | "pdflatex" | "xelatex" | "lualatex";
  /** Lets minted and other packages run programs. Off by default. */
  shellEscape: boolean;
}

export interface Backend {
  /** A project folder given on the command line, if any. */
  startupProject(): Promise<string | null>;
  /**
   * Ends the app. In the Overleafy session this logs out to the login
   * screen; in a browser it does nothing.
   */
  quit(): Promise<void>;

  /** Recently opened projects and those in the default projects folder. */
  listProjects(): Promise<ProjectSummary[]>;
  /** Opens a folder as the current project, making it a Git repo if needed. */
  openProject(root: string): Promise<Project>;
  /**
   * Creates a new project in the default folder, with the given files (from
   * a template), or the starter article when none are given.
   */
  createProject(name: string, files?: Record<string, string>): Promise<Project>;

  /** Saves per-project settings in .overleafy/project.json (not in Git). */
  setProjectSettings(settings: ProjectSettings): Promise<ProjectSettings>;
  /**
   * Copies a folder or a .zip (e.g. an Overleaf download) into the projects
   * folder and opens the copy.
   */
  importProject(source: string): Promise<Project>;
  /** Clones a Git URL into the projects folder and opens it. Needs a network. */
  cloneProject(url: string): Promise<Project>;

  listFiles(): Promise<string[]>;
  /**
   * Reads a text file. UTF-8 only: other encodings fail with a message
   * starting "NOT_UTF8:" (see convertToUtf8), binary files with "BINARY:".
   */
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  /** Re-encodes a Latin-1 / Windows-1252 file as UTF-8 in place. */
  convertToUtf8(path: string): Promise<void>;
  /** Moves a file or folder inside the project; never overwrites. */
  renamePath(from: string, to: string): Promise<void>;
  /** Deletes a file or folder. Git history keeps the last saved version. */
  deletePath(path: string): Promise<void>;
  copyPath(from: string, to: string): Promise<void>;

  /** Home folders, the projects folder and removable drives. */
  listPlaces(): Promise<Place[]>;
  /** Mounts a removable drive and returns where. */
  mountDrive(device: string): Promise<string>;
  /** Unmounts and powers off a removable drive so it can be pulled out. */
  ejectDrive(device: string): Promise<void>;
  /** Lists any folder on the machine, folders first, hidden files left out. */
  listDir(path: string): Promise<DirEntry[]>;
  /**
   * Copies files or folders from anywhere into the project under destDir
   * ("" for the root). Name clashes get " (2)" etc. Returns the new paths.
   */
  importFiles(sources: string[], destDir: string): Promise<string[]>;
  /** Copies the last good PDF to an absolute path. */
  exportPdf(dest: string, overwrite: boolean): Promise<string>;
  /** Writes a .zip of the project sources (no Git or build files). */
  exportZip(dest: string, overwrite: boolean): Promise<string>;

  /**
   * Compiles the main file. Starting a compile cancels any compile still
   * running, whose promise then resolves with status "cancelled".
   */
  compile(mainFile: string): Promise<CompileResult>;
  /** Stops a running compile; its promise resolves as "cancelled". */
  cancelCompile(): Promise<void>;
  /** Bytes of the PDF from the last successful compile. */
  readPdf(): Promise<Uint8Array>;

  /** Source line to PDF boxes (forward SyncTeX). */
  syncForward(file: string, line: number, column: number): Promise<SyncBox[]>;
  /** PDF point to source line (inverse SyncTeX). */
  syncInverse(page: number, x: number, y: number): Promise<SourceLocation | null>;

  gitStatus(): Promise<GitStatus>;
  gitLog(limit: number): Promise<Commit[]>;
  /** Unified diff of a commit against its parent. */
  gitShow(hash: string): Promise<string>;
  /** Stages everything and commits. Returns null if there was nothing to commit. */
  gitCommit(message: string): Promise<Commit | null>;
  /** Restores the working tree to a commit's files, as a new commit on top. */
  gitRestore(hash: string): Promise<Commit | null>;
  gitPush(): Promise<string>;
  gitPull(): Promise<string>;
  /** Points "origin" at a URL, adding or replacing it. */
  gitSetRemote(url: string): Promise<void>;
  /** This computer's public SSH key, made on first use. */
  sshPublicKey(): Promise<string>;
  /**
   * Looks a reference up online, only when the user asks: BibTeX from
   * doi.org for a DOI (arXiv ids too, as 10.48550/arXiv.<id>), Open Library
   * JSON for an ISBN. Rejects with a clear message when offline.
   */
  lookupReference(kind: "doi" | "isbn", id: string): Promise<string>;
  /** Installed spelling dictionaries, e.g. ["en_GB", "en_US"]. */
  dictionaries(): Promise<string[]>;
  /** A Hunspell dictionary's files, for the spell checker. */
  dictionary(lang: string): Promise<{ aff: string; dic: string }>;
  /** Writes a small text file anywhere (e.g. the SSH key to a USB stick). */
  saveText(dest: string, content: string, overwrite: boolean): Promise<string>;

  /** Battery, Wi-Fi and which controls exist. Cheap; polled every 30 s. */
  systemStatus(): Promise<SystemStatus>;
  wifiScan(): Promise<WifiNetwork[]>;
  wifiConnect(ssid: string, password: string | null): Promise<void>;
  wifiSetEnabled(enabled: boolean): Promise<void>;
  /** Changes brightness by a percentage step, e.g. +10 or -10. */
  adjustBrightness(step: number): Promise<number>;
  /** Changes volume by a step, or toggles mute when step is 0. */
  adjustVolume(step: number): Promise<string>;
  power(action: PowerAction): Promise<void>;
}
