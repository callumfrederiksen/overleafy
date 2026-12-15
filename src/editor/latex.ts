import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippet,
} from "@codemirror/autocomplete";
import { StreamLanguage } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { type EditorState, type Extension, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { COMMANDS, ENVIRONMENTS } from "../latex/vocabulary";
import { snippetsFor } from "./snippets";

/** What completion knows about the project beyond the built-in vocabulary. */
export interface ProjectIndex {
  labels(): string[];
  citeKeys(): string[];
  commands(): string[];
  environments(): string[];
  files(): string[];
}

export const latexLanguage = StreamLanguage.define(stex);

const REF_COMMANDS = /\\(?:ref|eqref|pageref|autoref|cref|Cref|vref|nameref)\{([^}]*)$/;
const CITE_COMMANDS = /\\(?:cite|citep|citet|parencite|textcite|autocite|footcite|nocite|citeauthor|citeyear)\*?(?:\[[^\]]*\]){0,2}\{([^}]*)$/;
const FILE_COMMANDS = /\\(?:input|include|includegraphics(?:\[[^\]]*\])?|addbibresource|bibliography)\{([^}]*)$/;

/** Replaces up to and including an auto-inserted closing brace. */
function closingBraceEnd(state: EditorState, to: number): number {
  return state.sliceDoc(to, to + 1) === "}" ? to + 1 : to;
}

function withClosingBrace(template: string) {
  const apply = snippet(template);
  return (view: EditorView, completion: Completion, from: number, to: number) =>
    apply(view, completion, from, closingBraceEnd(view.state, to));
}

function plainWithClosingBrace(text: string) {
  return (view: EditorView, _completion: Completion, from: number, to: number) => {
    const end = closingBraceEnd(view.state, to);
    view.dispatch({ changes: { from, to: end, insert: text }, selection: { anchor: from + text.length } });
  };
}

/** The innermost \begin{env} before pos that has no \end yet. */
export function openEnvironment(doc: string, pos: number): string | undefined {
  const stack: string[] = [];
  const re = /\\(begin|end)\{([^}]+)\}/g;
  const text = doc.slice(0, pos);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1] === "begin") stack.push(m[2]);
    else {
      const i = stack.lastIndexOf(m[2]);
      if (i >= 0) stack.splice(i);
    }
  }
  return stack[stack.length - 1];
}

function latexCompletions(index: ProjectIndex) {
  const builtInCommands: Completion[] = COMMANDS.filter((cmd) => cmd.name !== "begin" && cmd.name !== "end").map(
    (cmd) => ({
      label: `\\${cmd.name}`,
      detail: cmd.detail,
      type: "keyword",
      apply: cmd.args ? snippet(`\\${cmd.name}${cmd.args.replace(/\$\{\}/g, "${}")}`) : `\\${cmd.name}`,
    }),
  );

  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);

    // \begin{env}: inserts the matching \end and puts the cursor inside.
    let m = /\\begin\{([^}]*)$/.exec(before);
    if (m) {
      const envs = new Set([...ENVIRONMENTS, ...index.environments()]);
      return {
        from: context.pos - m[1].length,
        options: [...envs].map((env) => ({
          label: env,
          type: "type",
          apply: withClosingBrace(`${env}}\n\t\${}\n\\end{${env}}`),
        })),
        validFor: /^[\w*]*$/,
      };
    }

    // \end{: closes the innermost open environment first.
    m = /\\end\{([^}]*)$/.exec(before);
    if (m) {
      const open = openEnvironment(context.state.sliceDoc(0, context.pos), context.pos);
      const envs = [...new Set([...(open ? [open] : []), ...ENVIRONMENTS, ...index.environments()])];
      return {
        from: context.pos - m[1].length,
        options: envs.map((env, i) => ({
          label: env,
          type: "type",
          boost: open && i === 0 ? 99 : 0,
          apply: plainWithClosingBrace(`${env}}`),
        })),
        validFor: /^[\w*]*$/,
      };
    }

    m = REF_COMMANDS.exec(before);
    if (m) {
      return {
        from: context.pos - m[1].length,
        options: index.labels().map((label) => ({ label, type: "variable", apply: plainWithClosingBrace(`${label}}`) })),
        validFor: /^[^}\s]*$/,
      };
    }

    m = CITE_COMMANDS.exec(before);
    if (m) {
      // Completes the current key in a comma-separated list.
      const current = m[1].split(",").pop() ?? "";
      const typed = current.trimStart();
      return {
        from: context.pos - typed.length,
        options: index.citeKeys().map((key) => ({ label: key, type: "variable" })),
        validFor: /^[^,}\s]*$/,
      };
    }

    m = FILE_COMMANDS.exec(before);
    if (m) {
      const isGraphics = before.includes("\\includegraphics");
      const isBib = /\\(?:addbibresource|bibliography)\{/.test(before);
      const files = index.files().filter((f) =>
        isGraphics ? /\.(png|jpe?g|pdf|eps|svg)$/i.test(f) : isBib ? f.endsWith(".bib") : f.endsWith(".tex"),
      );
      return {
        from: context.pos - m[1].length,
        options: files.map((file) => {
          // \input and \include conventionally omit .tex.
          const text = !isGraphics && !isBib ? file.replace(/\.tex$/, "") : isBib && before.includes("\\bibliography{") ? file.replace(/\.bib$/, "") : file;
          return { label: text, type: "text", apply: plainWithClosingBrace(`${text}}`) };
        }),
        validFor: /^[^}\s]*$/,
      };
    }

    // A snippet trigger alone on its line: fig, tab, eq, item, frame...
    const snippets = snippetsFor(before);
    if (snippets) {
      return {
        from: context.pos - snippets.word.length,
        options: snippets.snippets.map((s) => ({ label: s.trigger, detail: s.title, type: "text", apply: snippet(s.template) })),
        validFor: /^[a-z]*$/,
      };
    }

    const word = context.matchBefore(/\\[A-Za-z@]*/);
    if (word && (word.from !== word.to || context.explicit)) {
      const project: Completion[] = index
        .commands()
        .map((name) => ({ label: `\\${name}`, type: "function", detail: "project" }));
      const envSnippets: Completion[] = [
        {
          label: "\\begin",
          type: "keyword",
          detail: "environment",
          apply: snippet("\\begin{${env}}\n\t${}\n\\end{${env}}"),
        },
      ];
      return { from: word.from, options: [...project, ...envSnippets, ...builtInCommands], validFor: /^\\[A-Za-z@]*$/ };
    }
    return null;
  };
}

/**
 * Highlights the matching \begin / \end when the cursor is on one of them.
 * Brackets are matched by CodeMirror; this adds environments on top.
 */
function findEnvironmentMatch(state: EditorState): { from: number; to: number }[] {
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const re = /\\(begin|end)\{([^}]+)\}/g;
  let hit: RegExpExecArray | null = null;
  for (let m = re.exec(line.text); m; m = re.exec(line.text)) {
    const from = line.from + m.index;
    if (pos >= from && pos <= from + m[0].length) {
      hit = m;
      break;
    }
  }
  if (!hit) return [];
  const hitFrom = line.from + hit.index;
  const hitRange = { from: hitFrom, to: hitFrom + hit[0].length };
  const name = hit[2];
  const text = state.doc.toString();
  const scan = new RegExp(`\\\\(begin|end)\\{${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\}`, "g");

  if (hit[1] === "begin") {
    scan.lastIndex = hitRange.to;
    let depth = 0;
    for (let m = scan.exec(text); m; m = scan.exec(text)) {
      if (m[1] === "begin") depth++;
      else if (depth-- === 0) return [hitRange, { from: m.index, to: m.index + m[0].length }];
    }
  } else {
    const head = text.slice(0, hitRange.from);
    const matches: RegExpExecArray[] = [];
    for (let m = scan.exec(head); m; m = scan.exec(head)) matches.push(m);
    let depth = 0;
    for (let i = matches.length - 1; i >= 0; i--) {
      const m = matches[i];
      if (m[1] === "end") depth++;
      else if (depth-- === 0) return [{ from: m.index, to: m.index + m[0].length }, hitRange];
    }
  }
  return [];
}

const environmentMatcher = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.compute(view.state);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) this.decorations = this.compute(update.state);
    }
    compute(state: EditorState): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      for (const r of findEnvironmentMatch(state)) builder.add(r.from, r.to, Decoration.mark({ class: "cm-env-match" }));
      return builder.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

/** Highlighting, completion and environment matching for .tex files. */
export function latexSupport(index: ProjectIndex): Extension {
  return [
    latexLanguage,
    autocompletion({ override: [latexCompletions(index)], icons: false, activateOnTyping: true }),
    environmentMatcher,
  ];
}

export { findEnvironmentMatch };
