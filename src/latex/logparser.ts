import { closest, COMMAND_NAME_LIST, ENVIRONMENTS } from "./vocabulary";

/**
 * Turns a TeX log into diagnostics with plain-English messages and fix hints.
 *
 * The backend runs the engine with -file-line-error and a large
 * max_print_line, so errors look like "./main.tex:10: Undefined control
 * sequence." and lines are not wrapped at 79 characters. Warnings carry no
 * file name, so the parser follows the "(./file.tex ... )" nesting in the
 * log to know which file is being read.
 */

export type Severity = "error" | "warning";

export interface Diagnostic {
  /** Project-relative path, e.g. "chapters/intro.tex". */
  file: string;
  /** 1-based source line. */
  line: number;
  severity: Severity;
  message: string;
  hint?: string;
  /** Text on the line the diagnostic is about, e.g. "\labl", if known. */
  token?: string;
}

export interface ParseOptions {
  /** Used when an error has no file of its own. */
  mainFile: string;
  /** Commands the project defines itself, for "did you mean" hints. */
  extraCommands?: string[];
}

const FILE_LINE_ERROR = /^(\.\/[^:]+|[^/:][^:]*\.(?:tex|sty|cls|bib|ltx|dtx)):(\d+): (.*)$/;
const CONTEXT_LINE = /^l\.(\d+) ?(.*)$/;
const INPUT_LINE = /on input line (\d+)/;
const BADBOX = /^(Overfull|Underfull) \\[hv]box \(([^)]*)\) .*at lines? (\d+)/;
const PACKAGE_WARNING = /^(?:LaTeX|Package|Class) (\S+ )?Warning: (.*)$/;

export function normalizePath(path: string): string {
  return path.replace(/^\.\//, "").replace(/\/\.\//g, "/");
}

function isProjectPath(path: string): boolean {
  return path.startsWith("./") || (!path.startsWith("/") && !/^[A-Za-z]:/.test(path));
}

/** Tracks which file TeX is reading from the "(file ... )" nesting. */
class FileStack {
  private stack: (string | null)[] = [];

  feed(line: string): void {
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "(") {
        const rest = line.slice(i + 1);
        const match = /^"?([^\s()"]+)/.exec(rest);
        const candidate = match?.[1];
        if (candidate && /[./]/.test(candidate) && /\.\w+$/.test(candidate)) {
          this.stack.push(candidate);
          i += match[0].length;
        } else {
          this.stack.push(null);
        }
      } else if (ch === ")") {
        this.stack.pop();
      }
    }
  }

  /** The innermost file being read that belongs to the project. */
  current(): string | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const file = this.stack[i];
      if (file && isProjectPath(file)) return normalizePath(file);
      if (file) return undefined; // inside a system file (a package)
    }
    return undefined;
  }
}

interface Explained {
  message: string;
  hint?: string;
  token?: string;
}

function lastCommand(text: string): string | undefined {
  const all = text.match(/\\[A-Za-z@]+\*?|\\./g);
  return all?.[all.length - 1];
}

/** Rewrites a raw TeX error into a readable message with a hint. */
export function explainError(raw: string, context: string, extraCommands: string[] = []): Explained {
  const text = raw.replace(/^LaTeX Error: /, "").trim();

  if (/^Undefined control sequence/.test(text)) {
    const token = lastCommand(context);
    if (!token) return { message: "Undefined control sequence." };
    const suggestion = closest(token.slice(1), [...COMMAND_NAME_LIST, ...extraCommands]);
    return {
      message: `Undefined control sequence ${token}.`,
      hint: suggestion
        ? `Did you mean \\${suggestion}?`
        : `Check the spelling, or load the package that defines ${token}.`,
      token,
    };
  }

  let m = /^File `([^']+)' not found/.exec(text);
  if (m) {
    const file = m[1];
    if (/\.(sty|cls)$/.test(file)) {
      return {
        message: `Package file ${file} is not installed.`,
        hint: `Find the Arch package that provides it with: pacman -F ${file}`,
        token: file.replace(/\.(sty|cls)$/, ""),
      };
    }
    return { message: `File ${file} not found.`, hint: "Check the name and path; paths are relative to the main file.", token: file };
  }

  m = /^Environment (\S+) undefined/.exec(text);
  if (m) {
    const env = m[1];
    const suggestion = closest(env, ENVIRONMENTS);
    return {
      message: `Unknown environment ${env}.`,
      hint: suggestion ? `Did you mean ${suggestion}?` : `Load the package that defines the ${env} environment.`,
      token: env,
    };
  }

  m = /^\\begin\{([^}]+)\} on input line (\d+) ended by \\end\{([^}]+)\}/.exec(text);
  if (m) {
    return {
      message: `\\begin{${m[1]}} on line ${m[2]} is closed by \\end{${m[3]}}.`,
      hint: "Close environments in the reverse order you opened them.",
      token: `\\end{${m[3]}}`,
    };
  }

  if (/^Missing \$ inserted/.test(text)) {
    return {
      message: "Maths used outside maths mode.",
      hint: "Wrap it in $...$, or escape a stray _ or ^ as \\_ or \\^{}.",
    };
  }
  if (/^Missing \} inserted|^Extra \}, or forgotten|^Too many \}'s|^Missing \{ inserted/.test(text)) {
    return { message: text.replace(/\.$/, "") + ".", hint: "Check that every { has a matching }." };
  }
  if (/^Extra alignment tab has been changed to \\cr/.test(text)) {
    return { message: "Too many & in a table row.", hint: "The row has more cells than the column spec allows." };
  }
  if (/^Misplaced alignment tab character &/.test(text)) {
    return { message: "& used outside a table or align.", hint: "Write \\& for a literal ampersand." };
  }
  if (/^There's no line here to end/.test(text)) {
    return { message: "\\\\ used where there is no line to end.", hint: "Remove the \\\\, or leave a blank line for a new paragraph." };
  }
  if (/^Paragraph ended before .* was complete/.test(text)) {
    return { message: text.replace(/\.$/, "") + ".", hint: "A command's argument contains a blank line; check for a missing }." };
  }
  if (/^Display math should end with \$\$/.test(text)) {
    return { message: "Display maths is not closed.", hint: "Match each $$ or \\[ with a closing $$ or \\]." };
  }
  if (/^Can be used only in preamble/.test(text)) {
    return { message: "Command only allowed in the preamble.", hint: "Move it above \\begin{document}." };
  }
  if (/^Option clash for package (\S+)/.test(text)) {
    const pkg = /package (\S+)/.exec(text)?.[1]?.replace(/\.$/, "");
    return { message: `Package ${pkg} loaded twice with different options.`, hint: "Load it once, with all options together." };
  }
  return { message: text.endsWith(".") ? text : `${text}.` };
}

function explainWarning(raw: string): Explained {
  let m = /^Reference `([^']+)' on page \d+ undefined/.exec(raw);
  if (m) return { message: `Reference ${m[1]} is not defined.`, hint: `No \\label{${m[1]}} found.`, token: m[1] };
  m = /^Citation `([^']+)' on page \d+ undefined/.exec(raw);
  if (m) return { message: `Citation ${m[1]} is not defined.`, hint: "Add it to a .bib file, or check the key.", token: m[1] };
  m = /^Label `([^']+)' multiply defined/.exec(raw);
  if (m) return { message: `Label ${m[1]} is defined more than once.`, token: m[1] };
  const text = raw.replace(/\s*on input line \d+\.?$/, "").trim();
  return { message: text.endsWith(".") ? text : `${text}.` };
}

export function parseLog(log: string, options: ParseOptions): Diagnostic[] {
  const lines = log.split(/\r?\n/);
  const files = new FileStack();
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  const extra = options.extraCommands ?? [];

  const push = (d: Diagnostic) => {
    const key = `${d.file}:${d.line}:${d.severity}:${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };

  /** Finds "l.N text" after an error and returns line number and context. */
  const findContext = (start: number): { line?: number; context: string } => {
    for (let j = start; j < Math.min(lines.length, start + 12); j++) {
      const m = CONTEXT_LINE.exec(lines[j]);
      if (m) return { line: Number(m[1]), context: m[2] };
    }
    return { context: "" };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fileLine = FILE_LINE_ERROR.exec(line);
    if (fileLine) {
      const [, path, lineNo, raw] = fileLine;
      const { context } = findContext(i + 1);
      const explained = explainError(raw, context, extra);
      if (isProjectPath(path)) {
        push({ file: normalizePath(path), line: Number(lineNo), severity: "error", ...explained });
      }
      continue;
    }

    if (line.startsWith("! ")) {
      const raw = line.slice(2);
      if (/^Emergency stop|^==> Fatal error/.test(raw)) continue;
      const { line: lineNo, context } = findContext(i + 1);
      push({
        file: files.current() ?? options.mainFile,
        line: lineNo ?? 1,
        severity: "error",
        ...explainError(raw, context, extra),
      });
      continue;
    }

    const warning = PACKAGE_WARNING.exec(line);
    if (warning) {
      // Package warnings continue on lines starting with "(pkgname)".
      let text = warning[2];
      let j = i + 1;
      while (j < lines.length && /^\([^)]+\)\s+/.test(lines[j])) {
        text += " " + lines[j].replace(/^\([^)]+\)\s+/, "");
        j++;
      }
      const lineNo = INPUT_LINE.exec(text);
      const file = files.current();
      if (lineNo && file) {
        push({ file, line: Number(lineNo[1]), severity: "warning", ...explainWarning(text) });
      }
      files.feed(line);
      i = j - 1;
      continue;
    }

    const badbox = BADBOX.exec(line);
    if (badbox && badbox[1] === "Overfull") {
      const file = files.current();
      if (file) {
        push({
          file,
          line: Number(badbox[3]),
          severity: "warning",
          message: `Line too wide (${badbox[2]}).`,
          hint: "Rephrase, or allow a break with \\- or \\allowbreak.",
        });
      }
      continue;
    }

    files.feed(line);
  }

  return out.sort((a, b) =>
    a.severity === b.severity ? a.file.localeCompare(b.file) || a.line - b.line : a.severity === "error" ? -1 : 1,
  );
}
