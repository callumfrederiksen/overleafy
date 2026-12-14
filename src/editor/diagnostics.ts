import { type EditorState, type Extension, RangeSetBuilder, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { Diagnostic, Severity } from "../latex/logparser";

/**
 * Inline diagnostics: a wavy underline on the offending text and a pill
 * with the message and hint on the line below, as on the UI canvas. There
 * is no gutter icon and no panel; errors live on their source line.
 */

interface Placed {
  from: number;
  to: number;
  /** Position of the end of the line, where the pill hangs. */
  lineEnd: number;
  severity: Severity;
  message: string;
  hint?: string;
}

export const setDiagnostics = StateEffect.define<Diagnostic[]>();

class PillWidget extends WidgetType {
  constructor(
    readonly severity: Severity,
    readonly message: string,
    readonly hint: string | undefined,
  ) {
    super();
  }

  eq(other: PillWidget): boolean {
    return other.severity === this.severity && other.message === this.message && other.hint === this.hint;
  }

  toDOM(): HTMLElement {
    const pill = document.createElement("div");
    pill.className = `cm-diag-pill cm-diag-pill-${this.severity}`;
    pill.textContent = this.message;
    if (this.hint) {
      const hint = document.createElement("span");
      hint.className = "cm-diag-hint";
      hint.textContent = ` ${this.hint}`;
      pill.append(hint);
    }
    return pill;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function place(doc: Text, d: Diagnostic): Placed {
  const line = doc.line(Math.min(Math.max(d.line, 1), doc.lines));
  let from = line.from;
  let to = line.to;
  const index = d.token ? line.text.indexOf(d.token) : -1;
  if (index >= 0 && d.token) {
    from = line.from + index;
    to = from + d.token.length;
  } else {
    const leading = line.text.length - line.text.trimStart().length;
    from = line.from + leading;
    to = line.from + line.text.trimEnd().length;
  }
  return { from, to, lineEnd: line.to, severity: d.severity, message: d.message, hint: d.hint };
}

function build(placed: Placed[]): DecorationSet {
  const ranges: { from: number; to: number; deco: Decoration }[] = [];
  const pillsByLine = new Map<number, Placed[]>();
  for (const p of placed) {
    if (p.to > p.from) {
      ranges.push({ from: p.from, to: p.to, deco: Decoration.mark({ class: `cm-diag-mark-${p.severity}` }) });
    }
    const list = pillsByLine.get(p.lineEnd) ?? [];
    list.push(p);
    pillsByLine.set(p.lineEnd, list);
  }
  for (const [lineEnd, list] of pillsByLine) {
    for (const p of list) {
      ranges.push({
        from: lineEnd,
        to: lineEnd,
        deco: Decoration.widget({ widget: new PillWidget(p.severity, p.message, p.hint), block: true, side: 1 }),
      });
    }
  }
  ranges.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) builder.add(r.from, r.to, r.deco);
  return builder.finish();
}

interface DiagState {
  placed: Placed[];
  decorations: DecorationSet;
}

const diagnosticsField = StateField.define<DiagState>({
  create: () => ({ placed: [], decorations: Decoration.none }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDiagnostics)) {
        const placed = effect.value.map((d) => place(tr.state.doc, d));
        return { placed, decorations: build(placed) };
      }
    }
    if (!tr.docChanged || value.placed.length === 0) return value;
    // Keep diagnostics attached to their text while the user edits; they are
    // replaced wholesale by the next compile.
    const placed = value.placed.map((p) => ({
      ...p,
      from: tr.changes.mapPos(p.from, 1),
      to: tr.changes.mapPos(p.to, -1),
      lineEnd: tr.state.doc.lineAt(tr.changes.mapPos(p.lineEnd, 1)).to,
    }));
    return { placed, decorations: build(placed) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export function diagnosticsExtension(): Extension {
  return diagnosticsField;
}

/** Positions of diagnostics in this state, in document order. */
export function diagnosticPositions(state: EditorState): { from: number; severity: Severity }[] {
  const value = state.field(diagnosticsField, false);
  if (!value) return [];
  return [...value.placed].sort((a, b) => a.from - b.from).map((p) => ({ from: p.from, severity: p.severity }));
}
