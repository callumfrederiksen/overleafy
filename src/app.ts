import type { Backend, Commit, Project } from "./backend/api";
import { Editor, type KeymapMode } from "./editor/editor";
import { type Diagnostic, parseLog } from "./latex/logparser";
import { ProjectIndexStore } from "./latex/project-index";
import { PdfViewer } from "./pdf/viewer";
import { type Command, CommandRegistry } from "./ui/commands";
import { confirmDestructive, showError } from "./ui/feedback";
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
}

const SETTINGS_KEY = "overleafy.settings";
/** Pause after typing before the PDF updates. */
const COMPILE_DELAY_MS = 350;
const TEXT_FILE = /\.(tex|sty|cls|bib|bst|bbx|cbx|cfg|def|ltx|dtx|txt|md|csv|dat|tsv|json|ya?ml|py|r|jl|m|gp|plt|lua|sh|gitignore|latexmkrc)$|(^|\/)(latexmkrc|\.latexmkrc|Makefile|README)$/i;
const IMAGE_FILE = /\.(png|jpe?g|pdf|eps|svg)$/i;
const INDEXED_FILE = /\.(tex|sty|cls|bib)$/i;

function loadSettings(): Settings {
  const defaults: Settings = { theme: "dark", keymap: "default", layout: "split" };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return defaults;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

    this.registerCommands();
    window.addEventListener("keydown", (event) => this.onKey(event), { capture: true });
    window.addEventListener("beforeunload", () => void this.flush());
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
    await this.flush();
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
      }),
    );
  }

  private async openProject(root: string): Promise<void> {
    await this.flush();
    const project = await this.backend.openProject(root);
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
    this.viewer.setEmptyMessage("Compiling…");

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

  private promptNewProject(): void {
    this.palette.open({
      placeholder: "Name the new project",
      onSubmitText: async (name) => {
        if (!name) return;
        try {
          const project = await this.backend.createProject(name);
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
        showError(errorMessage(e));
        return;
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
    this.topbar.setCompile("busy", "Compiling…");
    let result;
    try {
      result = await this.backend.compile(this.project.mainFile);
    } catch (e) {
      if (seq === this.compileSeq) {
        this.topbar.setCompile("error", "Compile failed");
        showError(errorMessage(e));
      }
      return;
    }
    // A newer compile started: its result is the one that counts.
    if (seq !== this.compileSeq || result.status === "cancelled") return;

    this.diagnostics = parseLog(result.log, {
      mainFile: this.project.mainFile,
      extraCommands: this.index.commands(),
    });
    this.applyDiagnostics();

    const errors = this.diagnostics.filter((d) => d.severity === "error").length;
    const warnings = this.diagnostics.length - errors;
    const seconds = (result.durationMs / 1000).toFixed(1);
    let state: CompileState = "ok";
    let text = `Compiled in ${seconds} s`;
    if (result.status === "error" || errors) {
      state = "error";
      text = errors ? `${errors} error${errors === 1 ? "" : "s"}` : "Compile failed";
    } else if (warnings) {
      text += ` · ${warnings} warning${warnings === 1 ? "" : "s"}`;
    }
    this.topbar.setCompile(state, text);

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
      `Your files will go back to "${commit.subject}". Your current work is saved as a version first, so you can undo this from history.`,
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
      await this.backend.gitPush();
    } catch (e) {
      showError(errorMessage(e));
    }
    void this.refreshGit();
  }

  private async pull(): Promise<void> {
    try {
      await this.save();
      await this.backend.gitPull();
      await this.reloadFromDisk();
      await this.history.refresh();
      void this.compileNow();
    } catch (e) {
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
    await this.refreshFiles().catch(() => undefined);
    this.palette.open({ placeholder: "Go to file", items: this.fileItems() }, () => this.editor.focus());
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

  private setMainFile(): void {
    const items = (this.project?.files ?? [])
      .filter((f) => f.endsWith(".tex"))
      .map((f) => ({
        label: f,
        run: () => {
          if (!this.project) return;
          this.project.mainFile = f;
          void this.compileNow();
        },
      }));
    this.palette.open({ placeholder: "Compile which file?", items });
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
      { id: "compile.main", title: "Choose the main file to compile", when: inProject, run: () => this.setMainFile() },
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
          await this.flush();
          await this.backend.quit();
        },
      },
      { id: "project.new", title: "New project", when: () => !inProject(), run: () => this.promptNewProject() },
      { id: "project.openPath", title: "Open a folder", when: () => !inProject(), run: () => this.promptOpenPath() },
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
    }
    this.commands.handleKey(event);
  }
}
