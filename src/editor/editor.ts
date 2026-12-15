import { closeBrackets, closeBracketsKeymap, completionKeymap, snippet } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, indentUnit } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import type { Diagnostic } from "../latex/logparser";
import { diagnosticPositions, diagnosticsExtension, setDiagnostics } from "./diagnostics";
import { latexSupport, type ProjectIndex } from "./latex";
import { spelling } from "./spelling";
import type { SpellChecker } from "../spell/checker";
import { editorTheme, latexHighlight } from "./theme";

export type KeymapMode = "default" | "vim" | "emacs";

export interface EditorCallbacks {
  /** Called after every edit of a file's text. */
  onChange(path: string): void;
  /** Called when the cursor moves, with 1-based line and column. */
  onCursor?(path: string, line: number, column: number): void;
}

const TEX_LIKE = /\.(tex|sty|cls|ltx|dtx|bbx|cbx)$/i;

/**
 * One CodeMirror view showing one file at a time. Each open file keeps its
 * own EditorState (text, undo history, selection, diagnostics), so switching
 * tabs is instant and lossless.
 */
export class Editor {
  readonly view: EditorView;
  private states = new Map<string, EditorState>();
  private active: string | null = null;
  private keymapMode = new Compartment();
  private mode: KeymapMode = "default";
  private modeExtension: Extension = [];
  private spellCompartment = new Compartment();
  private spellExtension: Extension = [];

  constructor(
    parent: HTMLElement,
    private index: ProjectIndex,
    private callbacks: EditorCallbacks,
  ) {
    this.view = new EditorView({ parent, state: EditorState.create({ doc: "" }) });
    this.view.dom.setAttribute("aria-label", "LaTeX source");
  }

  get activePath(): string | null {
    return this.active;
  }

  private extensions(path: string): Extension {
    return [
      this.keymapMode.of(this.modeExtension),
      TEX_LIKE.test(path) ? this.spellCompartment.of(this.spellExtension) : [],
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      crosshairCursor(),
      indentOnInput(),
      indentUnit.of("  "),
      bracketMatching(),
      closeBrackets(),
      highlightSelectionMatches(),
      search({ top: true }),
      EditorView.lineWrapping,
      TEX_LIKE.test(path) ? latexSupport(this.index) : [],
      latexHighlight,
      editorTheme,
      diagnosticsExtension(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) this.callbacks.onChange(path);
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const line = update.state.doc.lineAt(head);
          this.callbacks.onCursor?.(path, line.number, head - line.from + 1);
        }
      }),
    ];
  }

  isOpen(path: string): boolean {
    return this.states.has(path);
  }

  /** Opens a file (if new) and shows it. */
  open(path: string, text: string): void {
    if (!this.states.has(path)) {
      this.states.set(path, EditorState.create({ doc: text, extensions: this.extensions(path) }));
    }
    this.show(path);
  }

  show(path: string): void {
    if (this.active === path) return;
    const state = this.states.get(path);
    if (!state) throw new Error(`File not open: ${path}`);
    if (this.active) this.states.set(this.active, this.view.state);
    this.active = path;
    this.view.setState(state);
    // setState drops compartment changes made while the file was hidden.
    this.view.dispatch({ effects: [this.keymapMode.reconfigure(this.modeExtension), this.spellCompartment.reconfigure(this.spellExtension)] });
    this.view.focus();
  }

  close(path: string): void {
    if (this.active === path) {
      this.active = null;
      this.view.setState(EditorState.create({ doc: "" }));
    }
    this.states.delete(path);
  }

  private stateOf(path: string): EditorState | undefined {
    return path === this.active ? this.view.state : this.states.get(path);
  }

  text(path: string): string | undefined {
    return this.stateOf(path)?.doc.toString();
  }

  openPaths(): string[] {
    return [...this.states.keys()];
  }

  /** Replaces a file's text (e.g. after a Git restore), keeping it undoable. */
  replaceText(path: string, text: string): void {
    const state = this.stateOf(path);
    if (!state) return;
    const change = minimalChange(state.doc.toString(), text);
    if (!change) return;
    // Only the changed middle is replaced, so cursors and scroll stay put.
    const spec = { changes: change };
    if (path === this.active) this.view.dispatch(spec);
    else this.states.set(path, state.update(spec).state);
  }

  setDiagnostics(path: string, diagnostics: Diagnostic[]): void {
    const state = this.stateOf(path);
    if (!state) return;
    const spec = { effects: setDiagnostics.of(diagnostics) };
    if (path === this.active) this.view.dispatch(spec);
    else this.states.set(path, state.update(spec).state);
  }

  cursor(): { line: number; column: number } {
    const head = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(head);
    return { line: line.number, column: head - line.from + 1 };
  }

  /** Moves the cursor to a 1-based line in the active file and centres it. */
  gotoLine(line: number): void {
    const doc = this.view.state.doc;
    const target = doc.line(Math.min(Math.max(line, 1), doc.lines));
    const pos = target.from + (target.text.length - target.text.trimStart().length);
    this.view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    this.view.focus();
  }

  /** Next diagnostic after the cursor in the active file, if any. */
  nextDiagnosticLine(after: boolean = true): number | null {
    const state = this.view.state;
    const head = state.selection.main.head;
    const positions = diagnosticPositions(state);
    const next = after ? positions.find((p) => p.from > state.doc.lineAt(head).to) : positions[0];
    return next ? state.doc.lineAt(next.from).number : null;
  }

  /** Turns spell checking on (with a checker) or off (null) in every .tex file. */
  setSpelling(checker: SpellChecker | null): void {
    this.spellExtension = checker ? spelling(checker) : [];
    if (this.active && TEX_LIKE.test(this.active)) {
      this.view.dispatch({ effects: this.spellCompartment.reconfigure(this.spellExtension) });
    }
  }

  /** Selects a range in the active file and scrolls it into view. */
  selectRange(from: number, to: number): void {
    this.view.dispatch({ selection: EditorSelection.range(from, to), scrollIntoView: true });
    this.view.focus();
  }

  /** Replaces a range in the active file. */
  replaceRange(from: number, to: number, text: string): void {
    this.view.dispatch({ changes: { from, to, insert: text }, selection: EditorSelection.cursor(from + text.length) });
    this.view.focus();
  }

  /** The selected text in the active file, if it is on one line (for search prompts). */
  selectedText(): string {
    const { from, to } = this.view.state.selection.main;
    const text = this.view.state.sliceDoc(from, to);
    return text.includes("\n") ? "" : text;
  }

  /** The whole selection in the active file (several lines allowed). */
  selection(): string {
    const { from, to } = this.view.state.selection.main;
    return this.view.state.sliceDoc(from, to);
  }

  /** Inserts a snippet (CodeMirror template syntax) at the cursor; Tab moves through its fields. */
  insertSnippet(template: string): void {
    const { from, to } = this.view.state.selection.main;
    snippet(template)(this.view, null, from, to);
    this.view.focus();
  }

  /** The cursor offset in the active file. */
  cursorOffset(): number {
    return this.view.state.selection.main.head;
  }

  async setKeymapMode(mode: KeymapMode): Promise<void> {
    this.mode = mode;
    if (mode === "vim") {
      const { vim } = await import("@replit/codemirror-vim");
      this.modeExtension = vim({ status: false });
    } else if (mode === "emacs") {
      const { emacs } = await import("@replit/codemirror-emacs");
      this.modeExtension = emacs();
    } else {
      this.modeExtension = [];
    }
    if (this.mode !== mode) return; // changed again while loading
    this.view.dispatch({ effects: this.keymapMode.reconfigure(this.modeExtension) });
  }

  get keymap(): KeymapMode {
    return this.mode;
  }

  focus(): void {
    this.view.focus();
  }
}

/** The smallest single replacement turning `before` into `after`, or null if equal. */
export function minimalChange(before: string, after: string): { from: number; to: number; insert: string } | null {
  if (before === after) return null;
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}
