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
}

export type CompileStatus = "ok" | "error" | "cancelled";

export interface CompileResult {
  status: CompileStatus;
  /** Full TeX log; the UI parses it into diagnostics. */
  log: string;
  durationMs: number;
  /** Whether a PDF exists after this run (it can exist despite errors). */
  hasPdf: boolean;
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
  /** Creates a new project from the starter template in the default folder. */
  createProject(name: string): Promise<Project>;

  listFiles(): Promise<string[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;

  /**
   * Compiles the main file. Starting a compile cancels any compile still
   * running, whose promise then resolves with status "cancelled".
   */
  compile(mainFile: string): Promise<CompileResult>;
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
}
