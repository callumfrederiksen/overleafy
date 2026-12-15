import type { Backend, Commit, PowerAction, Project, ProjectSettings, SystemStatus } from "./backend/api";
import { Editor, type KeymapMode } from "./editor/editor";
import { type Diagnostic, parseLog } from "./latex/logparser";
import { ProjectIndexStore } from "./latex/project-index";
import { updateReferences } from "./latex/references";
import { PdfViewer } from "./pdf/viewer";
import { Browser, joinName, parentOf, safeFileName, setHome, tildify } from "./ui/browse";
import { type Command, CommandRegistry } from "./ui/commands";
import { clearError, confirmDestructive, showError } from "./ui/feedback";
import { SpellChecker, WorkerEngine } from "./spell/checker";
import { misspellings } from "./editor/spelling";
import { replaceAll, searchFiles } from "./latex/search";
import { SNIPPETS } from "./editor/snippets";
import { type Template, TEMPLATES, templateFiles } from "./templates";
import {
  type BibEntry,
  chooseBibFile,
  citeInsertion,
  existingKey,
  formatEntry,
  isbnEntry,
  makeKey,
  parseBibtex,
  parseIdentifier,
  tidyArxiv,
  wireBibliography,
} from "./latex/lookup";
import { countWords, documentFiles, outline, wordCounts } from "./latex/outline";
import { HistoryOverlay } from "./ui/history";
import { Palette, type PaletteItem } from "./ui/palette";
import { renderStart } from "./ui/start";
import { type CompileState, TopBar } from "./ui/topbar";

type Theme = "dark" | "light";
type Layout = "split" | "editor" | "pdf";

interface Settings {
  theme: Theme;
  keymap: KeymapMode;
  layout: Layout;
  lastProject?: string;
  /** Last export path per project root, for Export again (Ctrl+Shift+E). */
  exports?: Record<string, string>;
  /** Last folder files were imported from. */
  lastImportDir?: string;
  /** Spelling dictionary, e.g. "en_GB" (the default); "" turns spelling off. */
  spellLang?: string;
  /** Words added to the dictionary, for every project. */
  words?: string[];
}

const SETTINGS_KEY = "overleafy.settings";
/** Pause after typing before the PDF updates. */
const COMPILE_DELAY_MS = 350;
const TEXT_FILE = /\.(tex|sty|cls|bib|bst|bbx|cbx|cfg|def|ltx|dtx|txt|md|csv|dat|tsv|json|ya?ml|py|r|jl|m|gp|plt|lua|sh|gitignore|latexmkrc)$|(^|\/)(latexmkrc|\.latexmkrc|Makefile|README)$/i;
const IMAGE_FILE = /\.(png|jpe?g|pdf|eps|svg)$/i;
const INDEXED_FILE = /\.(tex|sty|cls|bib)$/i;
/** Files find-in-files looks through. */
const SEARCHABLE_FILE = /\.(tex|sty|cls|bib|bbx|cbx|txt|md|csv|dat|tsv)$/i;
/** Folders images usually live in; an imported image goes into the first that exists. */
const IMAGE_DIRS = ["figures", "figs", "images", "img", "graphics", "pictures"];
/** An autosave version is recorded at most this often while editing. */
const AUTOSAVE_MS = 10 * 60 * 1000;
const STATUS_POLL_MS = 30 * 1000;

function loadSettings(): Settings {
  const defaults: Settings = { theme: "light", keymap: "default", layout: "split" };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return defaults;
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Machine-readable prefixes from the backend (see api.ts) are not for people.
  return message.replace(/^(NOT_UTF8|BINARY|EXISTS):/, "");
}

function rawMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

export class App {
  private settings = loadSettings();
  private commands = new CommandRegistry();
  private index = new ProjectIndexStore();
  private topbar: TopBar;
  private body: HTMLElement;
  private workspace: HTMLElement;
  private editorPane: HTMLElement;
  private editorEmpty: HTMLElement;
  private editor: Editor;
  private viewer: PdfViewer;
  private palette: Palette;
  private history: HistoryOverlay;

  private project: Project | null = null;
  private tabs: string[] = [];
  /** Files edited since they were last written to disk. */
  private dirty = new Set<string>();
  /** Files edited since the last commit, for the save message. */
  private changedSinceCommit = new Set<string>();
  private diagnostics: Diagnostic[] = [];
  private compileTimer = 0;
  private compileSeq = 0;
  private compileStarted = 0;
  private compileTicker = 0;
  /** The last compile ended in errors, so the PDF on screen is older. */
  private pdfIsStale = false;
  private browser: Browser;
  private system: SystemStatus | null = null;
  private batteryWarned = 0;
  private autosaveTimer = 0;

  constructor(
    root: HTMLElement,
    private backend: Backend,
  ) {
    root.className = "app";
    this.topbar = new TopBar({
      onTab: (path) => void this.openFile(path),
      onSearch: () => this.openCommandPalette(),
      onGit: () => void this.toggleHistory(),
      onStatus: () => void this.nextProblem(1),
    });
    this.body = document.createElement("div");
    this.body.style.cssText = "flex:1;display:flex;min-height:0";
    this.workspace = document.createElement("main");
    this.workspace.className = "workspace";
    this.editorPane = document.createElement("section");
    this.editorPane.className = "editor-pane";
    this.editorEmpty = document.createElement("div");
    this.editorEmpty.className = "editor-empty";
    this.editorEmpty.textContent = "Ctrl+P opens a file";
    const pdfHost = document.createElement("section");
    pdfHost.className = "pdf-host";
    this.workspace.append(this.editorPane, pdfHost);
    root.append(this.topbar.el, this.body);

    this.editor = new Editor(this.editorPane, this.index, {
      onChange: (path) => this.onEdit(path),
    });
    this.editorPane.append(this.editorEmpty);
    this.viewer = new PdfViewer(pdfHost, {
      onInverseSync: (page, x, y) => void this.syncToSource(page, x, y),
    });
    this.palette = new Palette(() => this.editorPane);
    this.history = new HistoryOverlay(backend, {
      onRestore: (commit) => this.restore(commit),
      onPush: () => this.push(),
      onPull: () => this.pull(),
      onClose: () => this.editor.focus(),
    });

    this.browser = new Browser(backend, this.palette, () => this.editor.focus());
    this.browser.flash = (text) => this.topbar.flash(text);

    this.registerCommands();
    void this.pollSystem();
    window.setInterval(() => void this.pollSystem(), STATUS_POLL_MS);
    void this.startSpelling();
    void backend.listPlaces().then((places) => {
      const home = places.find((p) => p.kind === "home");
      if (home) setHome(home.path);
    }, () => undefined);
    window.addEventListener("keydown", (event) => this.onKey(event), { capture: true });
    window.addEventListener("beforeunload", () => void this.flush());
    // Writing to disk on every pause already happens; this also covers
    // switching away (another TTY, suspend) mid-word.
    document.addEventListener("visibilitychange", () => void this.flush());
    this.applyTheme(this.settings.theme);
    this.applyLayout(this.settings.layout);
    void this.editor.setKeymapMode(this.settings.keymap);
  }

  /** Reopens the last project, or shows the start screen. */
  async boot(): Promise<void> {
    const requested =
      (await this.backend.startupProject().catch(() => null)) ??
      new URLSearchParams(location.search).get("project") ??
      this.settings.lastProject;
    if (requested) {
      try {
        await this.openProject(requested);
        return;
      } catch {
        // Moved or deleted since last time: fall through to the start screen.
      }
    }
    await this.showStart();
  }

  // ---------- settings ----------

  private saveSettings(): void {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
  }

  private applyTheme(theme: Theme): void {
    this.settings.theme = theme;
    document.documentElement.dataset.theme = theme;
    this.viewer.ensureFilter();
    this.saveSettings();
  }

  private applyLayout(layout: Layout): void {
    this.settings.layout = layout;
    this.workspace.dataset.layout = layout;
    this.saveSettings();
    if (layout === "pdf") this.viewer.el.focus();
    else this.editor.focus();
  }

  private async setKeymap(mode: KeymapMode): Promise<void> {
    this.settings.keymap = mode;
    this.saveSettings();
    await this.editor.setKeymapMode(mode);
  }

  // ---------- projects ----------

  private async showStart(): Promise<void> {
    await this.autosave("Autosave");
    this.project = null;
    this.tabs = [];
    this.topbar.setProject("Overleafy");
    this.topbar.setTabs([], null);
    this.topbar.setGit(null);
    this.topbar.setCompile("idle", "");
    document.title = "Overleafy";
    const projects = await this.backend.listProjects().catch(() => []);
    this.body.replaceChildren(
      renderStart(projects, {
        onOpen: (root) => this.openProject(root).catch((e) => showError(errorMessage(e))),
        onNew: () => this.promptNewProject(),
        onOpenPath: () => this.promptOpenPath(),
        onImport: () => this.importProject(),
        onClone: () => this.promptClone(),
      }),
    );
  }

  private async openProject(root: string): Promise<void> {
    await this.autosave("Autosave");
    const project = await this.backend.openProject(root);
    this.showProject(project);
    this.index.setFiles(project.files);
    await Promise.all(
      project.files
        .filter((f) => INDEXED_FILE.test(f))
        .slice(0, 400)
        .map(async (f) => this.index.update(f, await this.backend.readFile(f).catch(() => ""))),
    );
    await this.openFile(project.mainFile);
    void this.refreshGit();
    void this.compileNow();
  }

  private showProject(project: Project): void {
    for (const path of this.editor.openPaths()) this.editor.close(path);
    this.project = project;
    this.tabs = [];
    this.dirty.clear();
    this.changedSinceCommit.clear();
    this.diagnostics = [];
    this.settings.lastProject = project.root;
    this.saveSettings();
    document.title = `${project.name} · Overleafy`;
    this.topbar.setProject(project.name);
    this.body.replaceChildren(this.workspace);
    this.viewer.clear();
    this.viewer.setEmptyMessage("Compiling…");
    this.pdfIsStale = false;
  }

  private promptNewProject(): void {
    this.palette.open({
      placeholder: "New project: what are you writing?",
      items: TEMPLATES.map((t) => ({ label: t.title, detail: t.description, navigates: true, run: () => this.promptProjectName(t) })),
    });
  }

  private promptProjectName(template: Template): void {
    this.palette.open({
      placeholder: `Name the new ${template.title.toLowerCase()}`,
      heading: "Letters, numbers, spaces, dots and dashes. It is also the folder name in ~/Overleafy.",
      onSubmitText: async (name) => {
        if (!name) return;
        try {
          const project = await this.backend.createProject(name, templateFiles(template, name));
          await this.openProject(project.root);
        } catch (e) {
          showError(errorMessage(e));
        }
      },
    });
  }

  private promptOpenPath(): void {
    this.palette.open({
      placeholder: "Folder to open, e.g. ~/thesis",
      initialText: "~/",
      onSubmitText: async (path) => {
        if (!path) return;
        await this.openProject(path).catch((e) => showError(errorMessage(e)));
      },
    });
  }

  // ---------- files and tabs ----------

  private renderTabs(): void {
    const counts = new Map<string, { errors: number; warnings: number }>();
    for (const d of this.diagnostics) {
      const c = counts.get(d.file) ?? { errors: 0, warnings: 0 };
      if (d.severity === "error") c.errors++;
      else c.warnings++;
      counts.set(d.file, c);
    }
    this.topbar.setTabs(
      this.tabs.map((path) => ({
        path,
        dirty: this.dirty.has(path),
        errors: counts.get(path)?.errors ?? 0,
        warnings: counts.get(path)?.warnings ?? 0,
      })),
      this.editor.activePath,
    );
    this.editorEmpty.hidden = this.tabs.length > 0;
  }

  async openFile(path: string, line?: number): Promise<void> {
    if (!this.project) return;
    if (!TEXT_FILE.test(path)) {
      if (IMAGE_FILE.test(path)) this.insertGraphic(path);
      else showError(`${path} is not a text file.`);
      return;
    }
    if (!this.editor.isOpen(path)) {
      let text: string;
      try {
        text = await this.backend.readFile(path);
      } catch (e) {
        if (rawMessage(e).includes("NOT_UTF8:")) {
          const ok = await confirmDestructive(
            `Convert ${basename(path)} to UTF-8?`,
            `${path} uses an older encoding (Latin-1 or Windows-1252). Overleafy edits UTF-8 only. Converting keeps every character and switches inputenc to utf8 if needed; the original stays in history (Ctrl+G).`,
            "Convert",
          );
          if (!ok) return;
          try {
            await this.save(`Save before converting ${basename(path)}`);
            await this.backend.convertToUtf8(path);
            text = await this.backend.readFile(path);
          } catch (e2) {
            showError(errorMessage(e2));
            return;
          }
        } else {
          showError(errorMessage(e));
          return;
        }
      }
      if (!this.editor.isOpen(path)) {
        this.editor.open(path, text);
        this.index.update(path, text);
        this.editor.setDiagnostics(path, this.diagnostics.filter((d) => d.file === path));
      }
    }
    if (!this.tabs.includes(path)) this.tabs.push(path);
    this.editor.show(path);
    this.renderTabs();
    if (line) this.editor.gotoLine(line);
  }

  private insertGraphic(path: string): void {
    const view = this.editor.view;
    if (!this.editor.activePath) return;
    const text = `\\includegraphics[width=\\linewidth]{${path}}`;
    const pos = view.state.selection.main.head;
    view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
    view.focus();
  }

  private async closeTab(path = this.editor.activePath): Promise<void> {
    if (!path) return;
    await this.flush();
    const index = this.tabs.indexOf(path);
    this.tabs = this.tabs.filter((p) => p !== path);
    this.editor.close(path);
    const next = this.tabs[Math.min(index, this.tabs.length - 1)];
    if (next) await this.openFile(next);
    else this.renderTabs();
  }

  private cycleTab(step: number): void {
    if (this.tabs.length < 2) return;
    const index = this.tabs.indexOf(this.editor.activePath ?? "");
    void this.openFile(this.tabs[(index + step + this.tabs.length) % this.tabs.length]);
  }

  private async refreshFiles(): Promise<void> {
    if (!this.project) return;
    this.project.files = await this.backend.listFiles();
    this.index.setFiles(this.project.files);
  }

  private onEdit(path: string): void {
    const wasDirty = this.dirty.has(path);
    this.dirty.add(path);
    this.changedSinceCommit.add(path);
    const text = this.editor.text(path);
    if (text !== undefined && INDEXED_FILE.test(path)) this.index.update(path, text);
    if (!wasDirty) this.renderTabs();
    this.scheduleCompile();
    if (!this.autosaveTimer) {
      this.autosaveTimer = window.setTimeout(() => {
        this.autosaveTimer = 0;
        void this.autosave("Autosave");
      }, AUTOSAVE_MS);
    }
  }

  /**
   * Records a version if anything changed since the last one: every ten
   * minutes of editing, and before leaving a project, quitting or powering
   * off. History then never loses more than a few minutes, even for people
   * who never press Ctrl+S.
   */
  private async autosave(message: string): Promise<void> {
    await this.flush();
    if (!this.project || !this.changedSinceCommit.size) return;
    try {
      const commit = await this.backend.gitCommit(message);
      if (commit) this.changedSinceCommit.clear();
    } catch {
      // A failed autosave must never interrupt; Ctrl+S reports errors.
    }
    void this.refreshGit();
  }

  /** Writes every edited file to disk. Edits made meanwhile stay dirty. */
  private async flush(): Promise<void> {
    const pending = [...this.dirty];
    await Promise.all(
      pending.map(async (path) => {
        const text = this.editor.text(path);
        if (text === undefined) {
          this.dirty.delete(path);
          return;
        }
        try {
          await this.backend.writeFile(path, text);
          if (this.editor.text(path) === text) this.dirty.delete(path);
        } catch (e) {
          showError(`Could not save ${path}: ${errorMessage(e)}`);
        }
      }),
    );
    if (pending.length) this.renderTabs();
  }

  // ---------- compile ----------

  private scheduleCompile(): void {
    window.clearTimeout(this.compileTimer);
    this.compileTimer = window.setTimeout(() => void this.compileNow(), COMPILE_DELAY_MS);
  }

  private async compileNow(): Promise<void> {
    if (!this.project) return;
    window.clearTimeout(this.compileTimer);
    await this.flush();
    const seq = ++this.compileSeq;
    this.compileStarted = Date.now();
    this.topbar.setCompile("busy", "Compiling…");
    window.clearInterval(this.compileTicker);
    // A long compile shows its time and how to stop it.
    this.compileTicker = window.setInterval(() => {
      if (seq !== this.compileSeq) return;
      const secs = Math.round((Date.now() - this.compileStarted) / 1000);
      if (secs >= 3) this.topbar.setCompile("busy", `Compiling… ${secs} s · Ctrl+Shift+Enter stops`);
    }, 1000);
    let result;
    try {
      result = await this.backend.compile(this.project.mainFile);
    } catch (e) {
      if (seq === this.compileSeq) {
        window.clearInterval(this.compileTicker);
        this.topbar.setCompile("error", "Compile failed");
        showError(errorMessage(e));
      }
      return;
    }
    // A newer compile started: its result is the one that counts.
    if (seq !== this.compileSeq) return;
    window.clearInterval(this.compileTicker);
    if (result.status === "cancelled") {
      this.topbar.setCompile("idle", "Stopped");
      return;
    }

    this.diagnostics = parseLog(result.log, {
      mainFile: this.project.mainFile,
      extraCommands: this.index.commands(),
      source: (file) => this.editor.text(file) ?? this.index.text(file),
      files: this.project.files,
    });
    this.applyDiagnostics();

    const errors = this.diagnostics.filter((d) => d.severity === "error").length;
    const warnings = this.diagnostics.length - errors;
    const seconds = (result.durationMs / 1000).toFixed(1);
    let state: CompileState = "ok";
    let text = `Compiled in ${seconds} s`;
    if (result.status === "timeout") {
      state = "error";
      text = `Stopped after ${Math.round(result.durationMs / 1000)} s`;
      showError(
        "The compile ran too long and was stopped. That usually means an infinite loop, such as a macro that calls itself. The last good PDF is still shown.",
      );
    } else if (result.status === "error" || errors) {
      state = "error";
      text = errors ? `${errors} error${errors === 1 ? "" : "s"}` : "Compile failed";
      // Failed with nothing to point at: say what the tools said.
      if (!errors) showError(`The compile failed without a LaTeX error. ${lastWords(result.log)}`);
    } else if (warnings) {
      text += ` · ${warnings} warning${warnings === 1 ? "" : "s"}`;
    }
    this.topbar.setCompile(state, text);
    this.pdfIsStale = state === "error";

    if (result.hasPdf) {
      try {
        const pdf = await this.backend.readPdf();
        if (seq === this.compileSeq) await this.viewer.load(pdf);
      } catch (e) {
        showError(`Could not show the PDF: ${errorMessage(e)}`);
      }
    } else if (!this.viewer.pageCount) {
      this.viewer.setEmptyMessage(errors ? "Fix the errors on the left to see the PDF." : "No PDF yet.");
    }
    void this.refreshGit();
  }

  private applyDiagnostics(): void {
    for (const path of this.editor.openPaths()) {
      this.editor.setDiagnostics(
        path,
        this.diagnostics.filter((d) => d.file === path),
      );
    }
    this.renderTabs();
  }

  /** Moves to the next (or previous) error or warning, across files. */
  private async nextProblem(step: 1 | -1): Promise<void> {
    if (!this.diagnostics.length || !this.project) return;
    const main = this.project.mainFile;
    const ordered = [...this.diagnostics].sort(
      (a, b) =>
        (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
        (a.file === main ? -1 : b.file === main ? 1 : a.file.localeCompare(b.file)) ||
        a.line - b.line,
    );
    const file = this.editor.activePath;
    const line = this.editor.cursor().line;
    const current = ordered.findIndex((d) => d.file === file && d.line === line);
    let target: Diagnostic | undefined;
    if (current >= 0) target = ordered[(current + step + ordered.length) % ordered.length];
    else target = step === 1 ? (ordered.find((d) => d.file === file && d.line > line) ?? ordered[0]) : ordered[ordered.length - 1];
    await this.openFile(target.file, target.line);
  }

  // ---------- SyncTeX ----------

  private async syncToPdf(): Promise<void> {
    const path = this.editor.activePath;
    if (!path) return;
    const { line, column } = this.editor.cursor();
    try {
      const boxes = await this.backend.syncForward(path, line, column);
      this.viewer.showSync(boxes);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private async syncToSource(page: number, x: number, y: number): Promise<void> {
    try {
      const location = await this.backend.syncInverse(page, x, y);
      if (location) await this.openFile(location.file, location.line);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  // ---------- Git ----------

  private async refreshGit(): Promise<void> {
    if (!this.project) return;
    try {
      this.topbar.setGit(await this.backend.gitStatus());
    } catch {
      this.topbar.setGit(null);
    }
  }

  private saveMessage(): string {
    const files = [...this.changedSinceCommit].map((p) => p.split("/").pop());
    if (!files.length) return "Save";
    if (files.length <= 3) return `Edit ${files.join(", ")}`;
    return `Edit ${files.slice(0, 2).join(", ")} and ${files.length - 2} more files`;
  }

  /** Ctrl+S: write to disk and record a save point in Git. */
  private async save(message?: string): Promise<void> {
    if (!this.project) return;
    await this.flush();
    try {
      const commit = await this.backend.gitCommit(message ?? this.saveMessage());
      if (commit) this.changedSinceCommit.clear();
    } catch (e) {
      showError(errorMessage(e));
    }
    await this.refreshGit();
    await this.history.refresh();
  }

  private saveNamedVersion(): void {
    this.palette.open({
      placeholder: "Name this version, e.g. Draft sent to supervisor",
      onSubmitText: (name) => (name ? this.save(name) : undefined),
    });
  }

  private async toggleHistory(): Promise<void> {
    if (!this.project) return;
    if (this.history.isOpen) {
      this.history.close();
      return;
    }
    this.palette.close();
    await this.flush();
    await this.history.open().catch((e) => showError(errorMessage(e)));
  }

  /** Re-reads open files after Git changed them on disk. */
  private async reloadFromDisk(): Promise<void> {
    await this.refreshFiles();
    for (const path of this.editor.openPaths()) {
      if (!this.project!.files.includes(path)) {
        await this.closeTab(path);
        continue;
      }
      const text = await this.backend.readFile(path);
      this.editor.replaceText(path, text);
      this.index.update(path, text);
    }
    this.dirty.clear();
    this.renderTabs();
  }

  private async restore(commit: Commit): Promise<void> {
    const ok = await confirmDestructive(
      "Restore this version?",
      `Every file goes back to how it was at "${commit.subject}", and files added since then are removed. Your current work is saved as a version first, so you can undo this from history.`,
      "Restore",
    );
    if (!ok) return;
    try {
      await this.flush();
      await this.backend.gitRestore(commit.hash);
      this.changedSinceCommit.clear();
      await this.reloadFromDisk();
      await this.history.refresh();
      void this.refreshGit();
      void this.compileNow();
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private async push(): Promise<void> {
    try {
      await this.save();
      this.topbar.flash("Pushing…", 60_000);
      await this.backend.gitPush();
      clearError();
      this.topbar.flash("Pushed");
    } catch (e) {
      this.topbar.flash("", 1);
      showError(errorMessage(e));
    }
    void this.refreshGit();
  }

  private async pull(): Promise<void> {
    try {
      await this.save();
      this.topbar.flash("Pulling…", 60_000);
      await this.backend.gitPull();
      clearError();
      this.topbar.flash("Up to date");
      await this.reloadFromDisk();
      await this.history.refresh();
      void this.compileNow();
    } catch (e) {
      this.topbar.flash("", 1);
      showError(errorMessage(e));
    }
    void this.refreshGit();
  }

  // ---------- palette ----------

  private commandItems(): PaletteItem[] {
    return this.commands
      .available()
      .filter((c) => c.id !== "palette.commands")
      .map((c) => ({ label: c.title, detail: c.key, run: () => c.run() }));
  }

  private fileItems(): PaletteItem[] {
    return (this.project?.files ?? [])
      .filter((f) => TEXT_FILE.test(f) || IMAGE_FILE.test(f))
      .map((f) => ({
        label: f,
        detail: IMAGE_FILE.test(f) ? "insert image" : f === this.project?.mainFile ? "main" : undefined,
        run: () => this.openFile(f),
      }));
  }

  private openCommandPalette(): void {
    if (this.palette.isOpen) {
      this.palette.close();
      return;
    }
    this.palette.open({ placeholder: "Search commands or files", items: [...this.commandItems(), ...this.fileItems()] }, () =>
      this.editor.focus(),
    );
  }

  private async openFilePalette(): Promise<void> {
    if (!this.project) return;
    if (this.palette.isOpen) {
      this.palette.close();
      return;
    }
    // Open at once, so typing goes into the palette, then catch up with
    // files created or deleted outside the app.
    this.palette.open({ placeholder: "Go to file", items: this.fileItems() }, () => this.editor.focus());
    await this.refreshFiles().catch(() => undefined);
    if (this.palette.isOpen) this.palette.updateItems(this.fileItems());
  }

  private promptNewFile(): void {
    this.palette.open({
      placeholder: "New file path, e.g. chapters/results.tex",
      onSubmitText: async (path) => {
        if (!path) return;
        try {
          if (this.project?.files.includes(path)) {
            await this.openFile(path);
            return;
          }
          await this.backend.writeFile(path, "");
          await this.refreshFiles();
          await this.openFile(path);
        } catch (e) {
          showError(errorMessage(e));
        }
      },
    });
  }

  private async updateSettings(change: Partial<ProjectSettings>): Promise<void> {
    if (!this.project) return;
    try {
      const settings = await this.backend.setProjectSettings({ ...this.project.settings, ...change });
      this.project.settings = settings;
      this.project.mainFile = settings.mainFile;
      void this.compileNow();
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private setMainFile(): void {
    const items = (this.project?.files ?? [])
      .filter((f) => f.endsWith(".tex"))
      .map((f) => ({
        label: f,
        detail: f === this.project?.mainFile ? "current" : undefined,
        run: () => this.updateSettings({ mainFile: f }),
      }));
    this.palette.open({ placeholder: "Compile which file?", items }, () => this.editor.focus());
  }

  private chooseEngine(): void {
    const current = this.project?.settings.engine ?? "auto";
    const engines: [ProjectSettings["engine"], string][] = [
      ["auto", "Automatic (XeLaTeX for fontspec, else pdfLaTeX)"],
      ["pdflatex", "pdfLaTeX"],
      ["xelatex", "XeLaTeX"],
      ["lualatex", "LuaLaTeX"],
    ];
    this.palette.open(
      {
        placeholder: "Compile with",
        items: engines.map(([engine, label]) => ({
          label,
          detail: engine === current ? "current" : undefined,
          run: () => this.updateSettings({ engine }),
        })),
      },
      () => this.editor.focus(),
    );
  }

  private async toggleShellEscape(): Promise<void> {
    if (!this.project) return;
    if (this.project.settings.shellEscape) {
      await this.updateSettings({ shellEscape: false });
      this.topbar.flash("Shell escape off");
      return;
    }
    const ok = await confirmDestructive(
      "Let this project run programs?",
      "minted, pythontex and some other packages need shell escape: while compiling, the document can run any command as you. Only allow it for projects you wrote or trust.",
      "Allow",
    );
    if (ok) {
      await this.updateSettings({ shellEscape: true });
      this.topbar.flash("Shell escape on for this project");
    }
  }

  private async stopCompile(): Promise<void> {
    await this.backend.cancelCompile().catch(() => undefined);
  }

  // ---------- files: rename, delete, duplicate ----------

  private promptRename(): void {
    const path = this.editor.activePath;
    if (!this.project || !path) return;
    this.palette.open(
      {
        placeholder: `Rename or move ${path}`,
        heading: "New name (folders are created as needed)",
        initialText: path,
        onSubmitText: (to) => this.renameFile(path, to.replace(/^\/+/, "")),
      },
      () => this.editor.focus(),
    );
  }

  private async renameFile(from: string, to: string): Promise<void> {
    if (!this.project || !to || to === from) return;
    await this.flush();
    try {
      await this.backend.renamePath(from, to);
    } catch (e) {
      showError(errorMessage(e));
      return;
    }
    if (this.project.mainFile === from) {
      this.project.mainFile = to;
      this.project.settings.mainFile = to;
    }
    const wasOpen = this.editor.isOpen(from);
    const tabIndex = this.tabs.indexOf(from);
    if (wasOpen) {
      const text = this.editor.text(from) ?? "";
      this.editor.close(from);
      this.editor.open(to, text);
    }
    if (tabIndex >= 0) this.tabs[tabIndex] = to;
    await this.refreshFiles();
    const updated = await this.rewriteReferences(from, to);
    if (wasOpen) await this.openFile(to);
    this.renderTabs();
    this.changedSinceCommit.add(to);
    this.topbar.flash(updated ? `Renamed · updated ${updated} reference${updated === 1 ? "" : "s"}` : "Renamed");
    void this.compileNow();
  }

  /** Points \input, \includegraphics and friends at a renamed file. */
  // ---------- outline and word count ----------

  /** The document's .tex files in reading order, with their latest text. */
  private promptAddReference(): void {
    this.palette.open(
      {
        placeholder: "Paste a DOI, arXiv id or ISBN, e.g. 10.1093/comjnl/27.2.97",
        heading: "Adds a BibTeX entry to your bibliography. Needs the internet; nothing else does.",
        onSubmitText: (text) => this.addReference(text),
      },
      () => this.editor.focus(),
    );
  }

  private async addReference(text: string): Promise<void> {
    if (!this.project || !text) return;
    const ident = parseIdentifier(text);
    if (!ident) {
      showError(`"${text}" is not a DOI, arXiv id or ISBN.`);
      return;
    }
    const target = chooseBibFile(
      this.documentTexts().map((d) => d.text),
      this.project.files,
    );
    const exists = this.project.files.includes(target.path);
    const bib = (this.editor.isOpen(target.path) ? this.editor.text(target.path) : exists ? await this.backend.readFile(target.path).catch(() => "") : "") ?? "";
    // Where the cursor was, to cite there if it is inside \cite{...}.
    const citingIn = this.editor.activePath;
    const cite = citingIn?.endsWith(".tex") ? citeInsertion(this.editor.text(citingIn) ?? "", this.editor.cursorOffset()) : null;

    const already = existingKey(bib, ident);
    if (already) {
      this.citeKey(citingIn, cite, already);
      this.topbar.flash(`Already in ${target.path} as ${already}`);
      return;
    }

    this.topbar.flash(`Looking up ${ident.id}…`, 20_000);
    let entry: BibEntry | null;
    try {
      if (ident.kind === "isbn") entry = isbnEntry(await this.backend.lookupReference("isbn", ident.id), ident.id);
      else {
        const doi = ident.kind === "arxiv" ? `10.48550/arXiv.${ident.id}` : ident.id;
        const parsed = parseBibtex(await this.backend.lookupReference("doi", doi));
        entry = parsed && ident.kind === "arxiv" ? tidyArxiv(parsed, ident.id) : parsed;
      }
    } catch (e) {
      this.topbar.flash("");
      showError(errorMessage(e));
      return;
    }
    if (!entry) {
      this.topbar.flash("");
      showError(`The record for ${ident.id} could not be read as a reference.`);
      return;
    }
    entry.key = makeKey(entry, this.index.citeKeys());
    const addition = `${bib && !bib.endsWith("\n\n") ? (bib.endsWith("\n") ? "\n" : "\n\n") : ""}${formatEntry(entry)}`;
    // Cite first: the cursor may be in the main file, which may change next.
    this.citeKey(citingIn, cite, entry.key);
    let wired = false;
    try {
      await this.writeText(target.path, bib + addition);
      if (!exists) await this.refreshFiles();
      if (!target.declared) {
        // The document has no bibliography yet: set one up so it shows.
        const main = this.project.mainFile;
        const mainText = this.editor.isOpen(main) ? this.editor.text(main) : await this.backend.readFile(main).catch(() => null);
        const next = mainText == null ? null : wireBibliography(mainText, target.path);
        if (next) {
          await this.writeText(main, next);
          wired = true;
        }
      }
    } catch (e) {
      this.topbar.flash("");
      showError(errorMessage(e));
      return;
    }
    await this.flush();
    void this.compileNow();
    this.topbar.flash(
      wired
        ? `Added ${entry.key} to ${target.path} and set up the bibliography`
        : target.declared
          ? `Added ${entry.key} to ${target.path}`
          : `Added ${entry.key} to ${target.path}, which the document does not use yet`,
      5000,
    );
  }

  /** Changes a project file through the editor when it is open (undoable), else on disk. */
  private async writeText(path: string, text: string): Promise<void> {
    if (this.editor.isOpen(path)) {
      this.editor.replaceText(path, text);
      this.dirty.add(path);
    } else await this.backend.writeFile(path, text);
    this.index.update(path, text);
    this.changedSinceCommit.add(path);
  }

  /** Puts a key into the \cite{...} the cursor was in, if it still is. */
  private citeKey(path: string | null, cite: ReturnType<typeof citeInsertion>, key: string): void {
    if (!path || !cite || this.editor.activePath !== path || this.editor.cursorOffset() !== cite.at) return;
    this.editor.replaceRange(cite.at, cite.at, cite.text(key));
  }

  private documentTexts(): { path: string; text: string }[] {
    if (!this.project) return [];
    const read = (path: string) => this.editor.text(path) ?? this.index.text(path);
    return documentFiles(this.project.mainFile, read).map((path) => ({ path, text: read(path)! }));
  }

  private showOutline(): void {
    const headings = outline(this.documentTexts());
    if (!headings.length) {
      this.topbar.flash("No \\section or \\chapter yet");
      return;
    }
    const top = Math.min(...headings.map((h) => h.level));
    this.palette.open(
      {
        placeholder: "Go to section",
        items: headings.map((h) => ({
          label: `${"\u2003".repeat(h.level - top)}${h.title || "(untitled)"}`,
          detail: `${h.path}:${h.line}`,
          run: () => this.openFile(h.path, h.line),
        })),
      },
      () => this.editor.focus(),
    );
  }

  private showWordCount(): void {
    const { total, parts } = wordCounts(this.documentTexts());
    const selected = this.editor.selection();
    const items = [
      ...(selected ? [{ label: "Selection", detail: `${countWords(selected).toLocaleString("en-GB")} words`, run: () => undefined }] : []),
      ...parts.map((p) => ({ label: p.title, detail: `${p.words.toLocaleString("en-GB")} words`, run: () => undefined })),
    ];
    this.palette.open(
      {
        placeholder: "Filter",
        heading: `${total.toLocaleString("en-GB")} words in the document (text only: no commands, maths or comments)`,
        items,
      },
      () => this.editor.focus(),
    );
  }

  // ---------- find and replace across files ----------

  /** Every searchable file's latest text: the editor's if open, else the index's. */
  private async searchableFiles(): Promise<{ path: string; text: string }[]> {
    const paths = this.project?.files.filter((f) => SEARCHABLE_FILE.test(f)) ?? [];
    const out: { path: string; text: string }[] = [];
    for (const path of paths) {
      const text = this.editor.text(path) ?? this.index.text(path) ?? (await this.backend.readFile(path).catch(() => null));
      if (text != null) out.push({ path, text });
    }
    return out;
  }

  private async findInFiles(initial = ""): Promise<void> {
    if (!this.project) return;
    // Open at once with the open files, so typing is never lost, then search
    // everything once the rest is loaded.
    let files = this.editor.openPaths().map((path) => ({ path, text: this.editor.text(path) ?? "" }));
    this.palette.open(
      {
        placeholder: "Find in all files · /regex/ · capitals match case",
        initialText: initial || this.editor.selectedText(),
        search: (query) => {
          const matches = searchFiles(files, query, { limit: 200 });
          return matches.map((m) => ({
            label: m.preview,
            detail: `${m.path}:${m.line}`,
            run: async () => {
              await this.openFile(m.path);
              this.editor.selectRange(m.from, m.to);
            },
          }));
        },
      },
      () => this.editor.focus(),
    );
    files = await this.searchableFiles();
    if (this.palette.isOpen) this.palette.updateItems([]);
  }

  private promptReplaceInFiles(): void {
    if (!this.project) return;
    this.palette.open(
      {
        placeholder: "Replace in all files: find what? (/regex/ allowed)",
        initialText: this.editor.selectedText(),
        onSubmitText: (query) => {
          if (!query) return;
          this.palette.open(
            {
              placeholder: `Replace "${query}" with… ($1 for regex groups)`,
              onSubmitText: (replacement) => void this.replaceInFiles(query, replacement),
            },
            () => this.editor.focus(),
          );
        },
      },
      () => this.editor.focus(),
    );
  }

  private async replaceInFiles(query: string, replacement: string): Promise<void> {
    const files = await this.searchableFiles();
    const changes = files
      .map((f) => ({ path: f.path, ...replaceAll(f.text, query, replacement) }))
      .filter((c) => c.count > 0);
    const total = changes.reduce((n, c) => n + c.count, 0);
    if (!total) {
      this.topbar.flash(`No matches for "${query}"`);
      return;
    }
    const ok = await confirmDestructive(
      `Replace ${total} match${total === 1 ? "" : "es"}?`,
      `"${query}" becomes "${replacement}" in ${changes.length} file${changes.length === 1 ? "" : "s"}. A version is saved first, so this can be undone from history (Ctrl+G).`,
      "Replace all",
    );
    if (!ok) return;
    await this.save("Before replacing in all files").catch(() => undefined);
    for (const change of changes) {
      if (this.editor.isOpen(change.path)) {
        this.editor.replaceText(change.path, change.text);
        this.dirty.add(change.path);
      } else await this.backend.writeFile(change.path, change.text).catch((e) => showError(errorMessage(e)));
      this.index.update(change.path, change.text);
      this.changedSinceCommit.add(change.path);
    }
    await this.flush();
    void this.compileNow();
    this.topbar.flash(`Replaced ${total} in ${changes.length} file${changes.length === 1 ? "" : "s"}`);
  }

  private async rewriteReferences(from: string, to: string): Promise<number> {
    let total = 0;
    for (const file of this.project?.files.filter((f) => /\.(tex|sty|cls)$/i.test(f)) ?? []) {
      const open = this.editor.isOpen(file);
      const text = open ? this.editor.text(file) : await this.backend.readFile(file).catch(() => null);
      if (text == null) continue;
      const result = updateReferences(text, from, to);
      if (!result.count) continue;
      total += result.count;
      // An open file in a background tab changes without an editor update,
      // so mark it for writing explicitly.
      if (open) {
        this.editor.replaceText(file, result.text);
        this.dirty.add(file);
      } else await this.backend.writeFile(file, result.text).catch((e) => showError(errorMessage(e)));
      this.index.update(file, result.text);
      this.changedSinceCommit.add(file);
    }
    await this.flush();
    return total;
  }

  private promptDelete(): void {
    if (!this.project) return;
    const active = this.editor.activePath;
    const files = this.project.files.filter((f) => f !== ".gitignore");
    const ordered = active ? [active, ...files.filter((f) => f !== active)] : files;
    this.palette.open(
      {
        placeholder: "Delete which file?",
        items: ordered.map((f) => ({
          label: f,
          detail: f === active ? "open now" : undefined,
          run: () => this.deleteFile(f),
        })),
      },
      () => this.editor.focus(),
    );
  }

  private async deleteFile(path: string): Promise<void> {
    if (!this.project) return;
    const isMain = path === this.project.mainFile;
    const ok = await confirmDestructive(
      `Delete ${basename(path)}?`,
      `${path} will be removed from the project.${isMain ? " It is the main file, so choose another one to compile afterwards." : ""} The last saved version stays in history (Ctrl+G), so it can be restored.`,
      "Delete",
    );
    if (!ok) return;
    await this.save();
    try {
      await this.backend.deletePath(path);
    } catch (e) {
      showError(errorMessage(e));
      return;
    }
    if (this.tabs.includes(path)) await this.closeTab(path);
    this.dirty.delete(path);
    await this.refreshFiles();
    this.changedSinceCommit.add(path);
    this.topbar.flash(`Deleted ${basename(path)}`);
    if (isMain) this.setMainFile();
    else void this.compileNow();
  }

  private promptDuplicate(): void {
    const path = this.editor.activePath;
    if (!path) return;
    const dot = path.lastIndexOf(".");
    const suggestion = dot > path.lastIndexOf("/") ? `${path.slice(0, dot)} copy${path.slice(dot)}` : `${path} copy`;
    this.palette.open(
      {
        placeholder: `Duplicate ${path} as`,
        initialText: suggestion,
        onSubmitText: async (to) => {
          if (!to || to === path) return;
          await this.flush();
          try {
            await this.backend.copyPath(path, to);
            await this.refreshFiles();
            await this.openFile(to);
          } catch (e) {
            showError(errorMessage(e));
          }
        },
      },
      () => this.editor.focus(),
    );
  }

  // ---------- getting files in and out ----------

  /** Compiles first if there are unsaved edits, so the export is current. */
  private async ensureFreshPdf(): Promise<boolean> {
    if (this.dirty.size || this.compileTimer) await this.compileNow();
    if (!this.viewer.pageCount) {
      showError("There is no PDF yet. Fix the errors on the left, then export.");
      return false;
    }
    if (this.pdfIsStale) {
      return confirmDestructive(
        "Export the last good PDF?",
        "The document has errors right now, so the PDF is from the last compile that worked. It may not include your latest changes.",
        "Export anyway",
      );
    }
    return true;
  }

  private async exportPdf(again = false): Promise<void> {
    if (!this.project || !(await this.ensureFreshPdf())) return;
    const last = this.settings.exports?.[this.project.root];
    if (again && last) {
      await this.writeExport("pdf", last, true);
      return;
    }
    const name = `${safeFileName(this.project.name)}.pdf`;
    await this.browser.open({
      title: "Export PDF",
      startAt: last ? parentOf(last) : null,
      pickFolderLabel: `Save ${name} here`,
      pickFolder: (dir) => this.askExportName("pdf", dir, name),
      pickFile: (path) => this.writeExport("pdf", path, false),
      accept: /\.pdf$/i,
    });
  }

  private async exportZip(): Promise<void> {
    if (!this.project) return;
    await this.flush();
    const name = `${safeFileName(this.project.name)}.zip`;
    await this.browser.open({
      title: "Export project as .zip",
      startAt: this.settings.exports?.[this.project.root] ? parentOf(this.settings.exports[this.project.root]) : null,
      pickFolderLabel: `Save ${name} here`,
      pickFolder: (dir) => this.askExportName("zip", dir, name),
      pickFile: (path) => this.writeExport("zip", path, false),
      accept: /\.zip$/i,
    });
  }

  private askExportName(kind: "pdf" | "zip", dir: string, suggestion: string): void {
    this.palette.open(
      {
        placeholder: "File name",
        heading: `Save in ${tildify(dir)}`,
        initialText: suggestion,
        onSubmitText: (typed) => {
          let name = safeFileName(typed || suggestion);
          if (!name.toLowerCase().endsWith(`.${kind}`)) name += `.${kind}`;
          return this.writeExport(kind, joinName(dir, name), false);
        },
      },
      () => this.editor.focus(),
    );
  }

  private async writeExport(kind: "pdf" | "zip", dest: string, overwrite: boolean): Promise<void> {
    if (!this.project) return;
    try {
      const written = kind === "pdf" ? await this.backend.exportPdf(dest, overwrite) : await this.backend.exportZip(dest, overwrite);
      if (kind === "pdf") {
        this.settings.exports = { ...this.settings.exports, [this.project.root]: written };
        this.saveSettings();
      }
      const places = await this.backend.listPlaces().catch(() => []);
      const drive = places.find((p) => p.kind === "drive" && p.path && written.startsWith(`${p.path}/`));
      this.topbar.flash(
        drive ? `Saved ${basename(written)} to ${drive.label} · eject with Ctrl+K` : `Saved ${tildify(written)}`,
        5000,
      );
    } catch (e) {
      if (rawMessage(e).includes("EXISTS:")) {
        const ok = await confirmDestructive(
          `Replace ${basename(dest)}?`,
          `${tildify(dest)} already exists. Replacing it overwrites that file.`,
          "Replace",
        );
        if (ok) await this.writeExport(kind, dest, true);
        return;
      }
      showError(errorMessage(e));
    }
  }

  /** Where an imported file goes: images into the project's image folder. */
  private importDestination(name: string): string {
    if (!IMAGE_FILE.test(name)) return "";
    const files = this.project?.files ?? [];
    return IMAGE_DIRS.find((dir) => files.some((f) => f.startsWith(`${dir}/`))) ?? "";
  }

  private async importFiles(): Promise<void> {
    if (!this.project) return;
    await this.browser.open({
      title: "Add files to the project",
      startAt: this.settings.lastImportDir ?? null,
      pickFile: async (path) => {
        await this.addToProject([path], this.importDestination(basename(path)), parentOf(path));
        return true;
      },
      pickWholeFolder: {
        label: (name) => `Add the whole folder ${name}/`,
        run: (dir) => this.addToProject([dir], "", parentOf(dir)),
      },
    });
  }

  private async addToProject(sources: string[], destDir: string, from: string): Promise<void> {
    try {
      const added = await this.backend.importFiles(sources, destDir);
      this.settings.lastImportDir = from;
      this.saveSettings();
      await this.refreshFiles();
      await Promise.all(
        added.filter((f) => INDEXED_FILE.test(f)).map(async (f) => this.index.update(f, await this.backend.readFile(f).catch(() => ""))),
      );
      for (const f of added) this.changedSinceCommit.add(f);
      this.topbar.flash(added.length === 1 ? `Added ${added[0]}` : `Added ${added.length} files`, 4000);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private async ejectDrive(): Promise<void> {
    const drives = (await this.backend.listPlaces().catch(() => [])).filter((p) => p.kind === "drive" && p.path && p.device);
    if (!drives.length) {
      this.topbar.flash("No USB drive is open");
      return;
    }
    this.palette.open(
      {
        placeholder: "Eject which drive?",
        items: drives.map((d) => ({
          label: d.label,
          detail: d.size,
          run: async () => {
            try {
              await this.backend.ejectDrive(d.device!);
              this.topbar.flash(`${d.label} can be unplugged`, 4000);
            } catch (e) {
              showError(`Could not eject ${d.label}: ${errorMessage(e)}`);
            }
          },
        })),
      },
      () => this.editor.focus(),
    );
  }

  private importProject(): void {
    void this.browser.open({
      title: "Import a project (a folder or a .zip)",
      accept: /\.(zip|tar|tgz|tar\.(gz|xz|bz2|zst))$/i,
      pickFile: (path) => this.runImportProject(path),
      pickWholeFolder: { label: (name) => `Import the folder ${name}/`, run: (dir) => this.runImportProject(dir) },
    });
  }

  private async runImportProject(source: string): Promise<void> {
    this.topbar.flash("Importing…", 60_000);
    try {
      const project = await this.backend.importProject(source);
      await this.openProject(project.root);
      this.topbar.flash(`Imported into ${tildify(project.root)}`, 4000);
    } catch (e) {
      this.topbar.flash("", 1);
      showError(errorMessage(e));
    }
  }

  private promptClone(): void {
    this.palette.open({
      placeholder: "Git address, e.g. https://github.com/you/thesis.git",
      heading: "Clone a project (needs a network connection)",
      onSubmitText: async (url) => {
        if (!url) return;
        this.topbar.flash("Cloning…", 120_000);
        try {
          const project = await this.backend.cloneProject(url);
          await this.openProject(project.root);
          this.topbar.flash(`Cloned into ${tildify(project.root)}`, 4000);
        } catch (e) {
          this.topbar.flash("", 1);
          showError(errorMessage(e));
        }
      },
    });
  }

  // ---------- Git remotes ----------

  private promptRemote(): void {
    this.palette.open(
      {
        placeholder: "e.g. git@github.com:you/thesis.git",
        heading: "Git remote: create an empty repository on GitHub or GitLab, then paste its address",
        onSubmitText: async (url) => {
          if (!url) return;
          try {
            await this.backend.gitSetRemote(url);
            this.topbar.flash("Remote set · push with Ctrl+K, Push");
            void this.refreshGit();
          } catch (e) {
            showError(errorMessage(e));
          }
        },
      },
      () => this.editor.focus(),
    );
  }

  /**
   * Shows this computer's SSH key. With no browser in the session, the key
   * usually has to travel to another computer, so it can be saved to a
   * USB drive or Documents as well.
   */
  private async showSshKey(): Promise<void> {
    let key: string;
    try {
      key = await this.backend.sshPublicKey();
    } catch (e) {
      showError(errorMessage(e));
      return;
    }
    this.palette.open(
      {
        placeholder: "GitHub: Settings, SSH and GPG keys, New SSH key; GitLab: Preferences, SSH keys",
        heading: "This computer's SSH key: add it to your account so push and pull work",
        items: [
          {
            label: "Save the key to a USB drive or folder (overleafy.pub)",
            run: () =>
              this.browser.open({
                title: "Save SSH key",
                pickFolderLabel: "Save overleafy.pub here",
                pickFolder: async (dir) => {
                  try {
                    const written = await this.backend.saveText(joinName(dir, "overleafy.pub"), `${key}\n`, true);
                    this.topbar.flash(`Saved ${tildify(written)}`, 5000);
                  } catch (e) {
                    showError(errorMessage(e));
                  }
                },
              }),
          },
          {
            label: "Copy the key",
            run: async () => {
              await navigator.clipboard?.writeText(key).catch(() => undefined);
              this.topbar.flash("SSH key copied");
            },
          },
          { label: key, muted: true, run: () => undefined },
        ],
      },
      () => this.editor.focus(),
    );
  }

  // ---------- the session: battery, Wi-Fi, brightness, volume, power ----------

  private async pollSystem(): Promise<void> {
    try {
      this.system = await this.backend.systemStatus();
    } catch {
      return;
    }
    const battery = this.system.battery;
    this.topbar.setBattery(battery);
    if (!battery || battery.charging) {
      this.batteryWarned = 0;
      return;
    }
    // Warn once at 10% and again at 5%, and record a version at 5%: there
    // is no desktop to warn otherwise, and a flat battery loses unsaved work.
    if (battery.percent <= 5 && this.batteryWarned !== 5) {
      this.batteryWarned = 5;
      await this.autosave("Autosave (battery low)");
      showError(`Battery at ${battery.percent}%. Your work is saved. Plug in now.`);
    } else if (battery.percent <= 10 && this.batteryWarned === 0) {
      this.batteryWarned = 10;
      showError(`Battery at ${battery.percent}%. Plug in soon.`);
    }
  }

  private async connectWifi(): Promise<void> {
    if (this.system && !this.system.can.wifi) {
      showError("Wi-Fi needs NetworkManager: sudo pacman -S networkmanager, then sudo systemctl enable --now NetworkManager.");
      return;
    }
    this.topbar.flash("Looking for Wi-Fi networks…", 20_000);
    let networks;
    try {
      networks = await this.backend.wifiScan();
    } catch (e) {
      this.topbar.flash("", 1);
      showError(errorMessage(e));
      return;
    }
    this.topbar.flash("", 1);
    this.palette.open(
      {
        placeholder: networks.length ? "Connect to which network?" : "No networks found",
        items: networks.map((n) => ({
          label: n.ssid,
          detail: `${n.connected ? "connected · " : ""}${n.secure ? "secured" : "open"} · ${n.signal}%`,
          run: () => (n.connected ? undefined : this.joinWifi(n.ssid, n.secure)),
        })),
      },
      () => this.editor.focus(),
    );
  }

  private async joinWifi(ssid: string, secure: boolean, password: string | null = null): Promise<void> {
    this.topbar.flash(`Connecting to ${ssid}…`, 45_000);
    try {
      await this.backend.wifiConnect(ssid, password);
      clearError();
      this.topbar.flash(`Connected to ${ssid}`);
      void this.pollSystem();
    } catch (e) {
      this.topbar.flash("", 1);
      if (!secure) {
        showError(errorMessage(e));
        return;
      }
      if (password !== null) showError(errorMessage(e));
      this.palette.open(
        {
          placeholder: `Password for ${ssid}`,
          password: true,
          onSubmitText: (typed) => (typed ? this.joinWifi(ssid, secure, typed) : undefined),
        },
        () => this.editor.focus(),
      );
    }
  }

  private async setWifi(enabled: boolean): Promise<void> {
    try {
      await this.backend.wifiSetEnabled(enabled);
      this.topbar.flash(enabled ? "Wi-Fi on" : "Wi-Fi off");
      void this.pollSystem();
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private async brightness(step: number): Promise<void> {
    try {
      this.topbar.flash(`Brightness ${await this.backend.adjustBrightness(step)}%`);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  private async volume(step: number): Promise<void> {
    try {
      const level = await this.backend.adjustVolume(step);
      this.topbar.flash(level === "Muted" ? "Muted" : `Volume ${level}`);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  // ---------- spelling ----------

  private spell: SpellChecker | null = null;

  private get spellLang(): string {
    return this.settings.spellLang ?? "en_GB";
  }

  /** Loads the dictionary in a worker and turns underlining on. */
  private async startSpelling(): Promise<void> {
    this.editor.setSpelling(null);
    this.spell = null;
    const lang = this.spellLang;
    if (!lang) return;
    try {
      const dictionary = await this.backend.dictionary(lang);
      const engine = new WorkerEngine();
      await engine.load(dictionary, this.settings.words ?? []);
      if (this.spellLang !== lang) return; // changed while loading
      this.spell = new SpellChecker(engine);
      this.editor.setSpelling(this.spell);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  /** Jumps to the next misspelt word after the cursor and offers fixes. */
  private async nextMisspelling(): Promise<void> {
    const path = this.editor.activePath;
    const checker = this.spell;
    if (!checker) {
      showError(this.spellLang ? "The dictionary is still loading." : 'Spelling is off. Turn it on with Ctrl+K, "Spelling: on".');
      return;
    }
    if (!path) return;
    const text = this.editor.text(path) ?? "";
    const wrong = await misspellings(text, checker);
    if (!wrong.length) {
      this.topbar.flash("No spelling mistakes");
      return;
    }
    const cursor = this.editor.cursorOffset();
    const word = wrong.find((w) => w.from > cursor) ?? wrong[0];
    this.editor.selectRange(word.from, word.to);
    const suggestions = await checker.suggest(word.word);
    const replace = (with_: string) => () => this.editor.replaceRange(word.from, word.to, with_);
    this.palette.open(
      {
        placeholder: "Choose a correction, or type one and press Enter",
        heading: `"${word.word}" is not in the ${languageName(this.spellLang)} dictionary`,
        items: [
          ...suggestions.map((s) => ({ label: s, run: replace(s) })),
          { label: `Add "${word.word}" to your dictionary`, run: () => void this.addWord(word.word) },
          { label: "Skip to the next mistake", run: () => void this.nextMisspelling() },
        ],
        onSubmitText: (typed) => {
          if (typed) replace(typed)();
        },
      },
      () => this.editor.focus(),
    );
  }

  private async addWord(word: string): Promise<void> {
    const words = new Set(this.settings.words ?? []);
    words.add(word);
    this.settings.words = [...words].sort();
    this.saveSettings();
    await this.spell?.add(word);
    this.topbar.flash(`Added "${word}"`);
  }

  private async chooseSpellLanguage(): Promise<void> {
    let langs: string[] = [];
    try {
      langs = await this.backend.dictionaries();
    } catch (e) {
      showError(errorMessage(e));
      return;
    }
    const pick = (lang: string) => () => {
      this.settings.spellLang = lang;
      this.saveSettings();
      void this.startSpelling();
      this.topbar.flash(lang ? `Spelling: ${languageName(lang)}` : "Spelling off");
    };
    this.palette.open(
      {
        placeholder: langs.length ? "Spelling language" : "No dictionaries installed: sudo pacman -S hunspell-en_gb",
        items: [
          ...langs.map((lang) => ({
            label: languageName(lang),
            detail: lang === this.spellLang ? "current" : lang,
            run: pick(lang),
          })),
          { label: "Off", detail: this.spellLang ? "" : "current", run: pick("") },
        ],
      },
      () => this.editor.focus(),
    );
  }

  private async power(action: PowerAction): Promise<void> {
    if (action !== "suspend") {
      const ok = await confirmDestructive(
        action === "reboot" ? "Restart the computer?" : "Shut down the computer?",
        "Your work is saved as a version first.",
        action === "reboot" ? "Restart" : "Shut down",
      );
      if (!ok) return;
    }
    await this.autosave(action === "suspend" ? "Autosave" : "Autosave before shutdown");
    try {
      await this.backend.power(action);
    } catch (e) {
      showError(errorMessage(e));
    }
  }

  // ---------- commands and keys ----------

  private registerCommands(): void {
    const inProject = () => this.project !== null;
    const commands: Command[] = [
      { id: "palette.commands", title: "Search commands or files", key: "Ctrl+K", run: () => this.openCommandPalette() },
      { id: "palette.files", title: "Go to file", key: "Ctrl+P", when: inProject, run: () => this.openFilePalette() },
      { id: "file.save", title: "Save", key: "Ctrl+S", when: inProject, run: () => this.save() },
      {
        id: "file.saveVersion",
        title: "Save a named version",
        key: "Ctrl+Shift+S",
        when: inProject,
        run: () => this.saveNamedVersion(),
      },
      { id: "file.new", title: "New file", key: "Ctrl+N", when: inProject, run: () => this.promptNewFile() },
      { id: "file.close", title: "Close tab", key: "Ctrl+W", when: inProject, run: () => this.closeTab() },
      {
        id: "tab.next",
        title: "Next tab",
        key: "Ctrl+Tab",
        altKeys: ["Ctrl+PageDown"],
        when: inProject,
        run: () => this.cycleTab(1),
      },
      {
        id: "tab.previous",
        title: "Previous tab",
        key: "Ctrl+Shift+Tab",
        altKeys: ["Ctrl+PageUp"],
        when: inProject,
        run: () => this.cycleTab(-1),
      },
      { id: "compile.now", title: "Compile now", key: "Ctrl+Enter", when: inProject, run: () => this.compileNow() },
      { id: "compile.stop", title: "Stop compiling", key: "Ctrl+Shift+Enter", when: inProject, run: () => this.stopCompile() },
      { id: "compile.main", title: "Choose the main file to compile", when: inProject, run: () => this.setMainFile() },
      { id: "compile.engine", title: "Compile with pdfLaTeX, XeLaTeX or LuaLaTeX", when: inProject, run: () => this.chooseEngine() },
      {
        id: "compile.shellEscape",
        title: "Allow or forbid shell escape (minted) for this project",
        when: inProject,
        run: () => this.toggleShellEscape(),
      },
      { id: "file.rename", title: "Rename or move this file", key: "F2", when: inProject, run: () => this.promptRename() },
      { id: "file.duplicate", title: "Duplicate this file", when: inProject, run: () => this.promptDuplicate() },
      { id: "file.delete", title: "Delete a file", key: "Ctrl+Shift+Delete", when: inProject, run: () => this.promptDelete() },
      { id: "file.import", title: "Add files to the project (images, .bib, from USB…)", key: "Ctrl+Shift+I", when: inProject, run: () => this.importFiles() },
      { id: "export.pdf", title: "Export PDF", key: "Ctrl+E", when: inProject, run: () => this.exportPdf() },
      { id: "export.again", title: "Export PDF again to the same place", key: "Ctrl+Shift+E", when: inProject, run: () => this.exportPdf(true) },
      { id: "export.zip", title: "Export project as .zip (arXiv, journals, Overleaf)", when: inProject, run: () => this.exportZip() },
      { id: "drive.eject", title: "Eject USB drive", run: () => this.ejectDrive() },
      { id: "problem.next", title: "Next error or warning", key: "F8", when: inProject, run: () => this.nextProblem(1) },
      {
        id: "problem.previous",
        title: "Previous error or warning",
        key: "Shift+F8",
        when: inProject,
        run: () => this.nextProblem(-1),
      },
      { id: "sync.toPdf", title: "Show this line in the PDF", key: "Ctrl+J", when: inProject, run: () => this.syncToPdf() },
      { id: "git.history", title: "History and versions", key: "Ctrl+G", when: inProject, run: () => this.toggleHistory() },
      { id: "git.push", title: "Push to remote", when: inProject, run: () => this.push() },
      { id: "git.pull", title: "Pull from remote", when: inProject, run: () => this.pull() },
      { id: "git.remote", title: "Git: set remote (GitHub, GitLab…)", when: inProject, run: () => this.promptRemote() },
      { id: "git.sshKey", title: "Git: show SSH key", run: () => this.showSshKey() },
      { id: "pdf.zoomIn", title: "PDF: zoom in", key: "Ctrl+=", altKeys: ["Ctrl+Shift+="], run: () => this.viewer.zoomBy(1.15) },
      { id: "pdf.zoomOut", title: "PDF: zoom out", key: "Ctrl+-", run: () => this.viewer.zoomBy(1 / 1.15) },
      { id: "pdf.fitWidth", title: "PDF: fit width", key: "Ctrl+0", run: () => this.viewer.setZoom("fit-width") },
      { id: "pdf.fitPage", title: "PDF: fit page", run: () => this.viewer.setZoom("fit-page") },
      { id: "pdf.scrollDown", title: "PDF: scroll down", key: "Alt+PageDown", run: () => this.viewer.scrollBy(400) },
      { id: "pdf.scrollUp", title: "PDF: scroll up", key: "Alt+PageUp", run: () => this.viewer.scrollBy(-400) },
      {
        id: "layout.cycle",
        title: "Layout: split, editor only, PDF only",
        key: "Ctrl+\\",
        run: () => {
          const order: Layout[] = ["split", "editor", "pdf"];
          this.applyLayout(order[(order.indexOf(this.settings.layout) + 1) % order.length]);
        },
      },
      { id: "layout.split", title: "Layout: code and PDF side by side", run: () => this.applyLayout("split") },
      {
        id: "snippet.insert",
        title: "Insert snippet (figure, table, equation…)",
        key: "Ctrl+Shift+J",
        when: inProject,
        run: () =>
          this.palette.open(
            {
              placeholder: "Insert snippet · or type its name alone on a line, e.g. fig",
              items: SNIPPETS.map((s) => ({ label: s.title, detail: s.trigger, run: () => this.editor.insertSnippet(s.template) })),
            },
            () => this.editor.focus(),
          ),
      },
      {
        id: "reference.add",
        title: "Add reference from DOI, arXiv or ISBN (online)",
        key: "Ctrl+Shift+B",
        when: inProject,
        run: () => this.promptAddReference(),
      },
      { id: "outline", title: "Outline: go to section", key: "Ctrl+Shift+O", when: inProject, run: () => this.showOutline() },
      { id: "wordcount", title: "Word count", key: "Ctrl+Shift+C", when: inProject, run: () => this.showWordCount() },
      { id: "find.files", title: "Find in all files", key: "Ctrl+Shift+F", when: inProject, run: () => this.findInFiles() },
      { id: "find.replace", title: "Replace in all files", key: "Ctrl+Shift+H", when: inProject, run: () => this.promptReplaceInFiles() },
      { id: "spell.next", title: "Spelling: next mistake", key: "F7", when: inProject, run: () => this.nextMisspelling() },
      { id: "spell.language", title: "Spelling: language, or off…", run: () => this.chooseSpellLanguage() },
      {
        id: "theme.toggle",
        title: "Theme: switch dark and light",
        key: "Ctrl+Alt+T",
        run: () => this.applyTheme(this.settings.theme === "dark" ? "light" : "dark"),
      },
      { id: "keys.default", title: "Keybindings: standard", run: () => this.setKeymap("default") },
      { id: "keys.vim", title: "Keybindings: Vim", run: () => this.setKeymap("vim") },
      { id: "keys.emacs", title: "Keybindings: Emacs", run: () => this.setKeymap("emacs") },
      { id: "project.open", title: "Open another project", key: "Ctrl+O", run: () => this.showStart() },
      {
        id: "session.quit",
        title: "Quit Overleafy (log out of the session)",
        key: "Ctrl+Q",
        run: async () => {
          await this.autosave("Autosave");
          await this.backend.quit();
        },
      },
      { id: "project.new", title: "New project", when: () => !inProject(), run: () => this.promptNewProject() },
      { id: "project.openPath", title: "Open a folder", when: () => !inProject(), run: () => this.promptOpenPath() },
      { id: "project.import", title: "Import a project (folder or .zip)", run: () => this.importProject() },
      { id: "project.clone", title: "Clone a project from Git", run: () => this.promptClone() },
      { id: "wifi.connect", title: "Wi-Fi: connect to a network", run: () => this.connectWifi() },
      { id: "wifi.off", title: "Wi-Fi: turn off", when: () => !!this.system?.can.wifi, run: () => this.setWifi(false) },
      { id: "wifi.on", title: "Wi-Fi: turn on", when: () => !!this.system?.can.wifi, run: () => this.setWifi(true) },
      {
        id: "brightness.up",
        title: "Brightness up",
        key: "Ctrl+F12",
        altKeys: ["BrightnessUp", "MonBrightnessUp"],
        when: () => !!this.system?.can.brightness,
        run: () => this.brightness(10),
      },
      {
        id: "brightness.down",
        title: "Brightness down",
        key: "Ctrl+F11",
        altKeys: ["BrightnessDown", "MonBrightnessDown"],
        when: () => !!this.system?.can.brightness,
        run: () => this.brightness(-10),
      },
      {
        id: "volume.up",
        title: "Volume up",
        key: "AudioVolumeUp",
        when: () => !!this.system?.can.volume,
        run: () => this.volume(5),
      },
      {
        id: "volume.down",
        title: "Volume down",
        key: "AudioVolumeDown",
        when: () => !!this.system?.can.volume,
        run: () => this.volume(-5),
      },
      { id: "volume.mute", title: "Mute or unmute", key: "AudioVolumeMute", when: () => !!this.system?.can.volume, run: () => this.volume(0) },
      { id: "power.suspend", title: "Suspend (sleep)", when: () => !!this.system?.can.power, run: () => this.power("suspend") },
      { id: "power.reboot", title: "Restart the computer", when: () => !!this.system?.can.power, run: () => this.power("reboot") },
      { id: "power.off", title: "Shut down the computer", when: () => !!this.system?.can.power, run: () => this.power("poweroff") },
    ];
    this.commands.add(...commands);
  }

  private onKey(event: KeyboardEvent): void {
    // The destructive-action modal handles its own keys.
    if (document.querySelector(".modal-scrim")) return;
    // On the start screen, Ctrl+N and Ctrl+O start or open a project.
    if (!this.project && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
      if (event.code === "KeyN") {
        event.preventDefault();
        this.promptNewProject();
        return;
      }
      if (event.code === "KeyO") {
        event.preventDefault();
        this.promptOpenPath();
        return;
      }
      if (event.code === "KeyI") {
        event.preventDefault();
        this.importProject();
        return;
      }
      if (event.code === "KeyL") {
        event.preventDefault();
        this.promptClone();
        return;
      }
    }
    this.commands.handleKey(event);
  }
}

/** The last few meaningful lines of a compile log, for failures with no TeX error. */
export function lastWords(log: string): string {
  const lines = log
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(Latexmk: (Sometimes|All targets|Nothing to do)|-{5,}|\(see the transcript|Here is how much|Transcript written)/.test(l));
  const tail = lines.slice(-3).join(" ").slice(-300);
  return tail ? `It said: ${tail}` : "There was no output.";
}

const LANGUAGES: Record<string, string> = {
  en_GB: "British English",
  en_US: "American English",
  en_AU: "Australian English",
  en_CA: "Canadian English",
  de_DE: "German",
  fr_FR: "French",
  es_ES: "Spanish",
  it_IT: "Italian",
  nl_NL: "Dutch",
};

function languageName(lang: string): string {
  return LANGUAGES[lang] ?? lang;
}
