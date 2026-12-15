import { closest, COMMAND_NAME_LIST, ENVIRONMENTS } from "./vocabulary";

/** Common package names, for "did you mean" on a misspelt \usepackage. */
const KNOWN_PACKAGES = [
  "amsmath", "amssymb", "amsthm", "graphicx", "hyperref", "xcolor", "geometry", "booktabs", "siunitx",
  "biblatex", "natbib", "cleveref", "tikz", "pgfplots", "listings", "minted", "caption", "subcaption",
  "float", "fancyhdr", "setspace", "babel", "inputenc", "fontenc", "lmodern", "microtype", "enumitem",
  "multirow", "longtable", "tabularx", "array", "csquotes", "glossaries", "algorithm2e", "algorithmicx",
  "algpseudocode", "mathtools", "physics", "lipsum", "todonotes", "url", "xparse", "etoolbox", "titlesec",
  "tocloft", "appendix", "pdfpages", "wrapfig", "chemfig", "mhchem", "beamer", "tcolorbox", "fontspec",
  "unicode-math", "polyglossia", "datetime2", "standalone", "subfiles", "import", "bm", "nicefrac",
];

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
  /**
   * The project's source text by path, when known. Lets diagnostics that TeX
   * reports without a usable line (a duplicate label, a missing \include,
   * an error inside a package) land on the line that caused them.
   */
  source?(file: string): string | undefined;
  /** Every project file, to search when TeX does not say where. */
  files?: string[];
}

/** At most this many diagnostics: thousands of pills help nobody. */
export const MAX_DIAGNOSTICS = 200;

const FILE_LINE_ERROR = /^(\.\/[^:]+|\/[^:]+\.(?:sty|cls|def|cfg|clo|fd|ltx|dtx|tex)|[^/:][^:]*\.(?:tex|sty|cls|bib|ltx|dtx)):(\d+): (.*)$/;
const FATAL = /^\s*(?:Emergency stop|==> Fatal error)/;
const CONTEXT_LINE = /^l\.(\d+) ?(.*)$/;
const INPUT_LINE = /on input line (\d+)/;
const BADBOX = /^(Overfull|Underfull) \\([hv])box \((\d+(?:\.\d+)?)pt ([^)]*)\) .*at lines? (\d+)/;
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

  /**
   * When TeX is inside a package: the project file that loaded it and the
   * outermost package (what the user wrote \usepackage for).
   */
  packageContext(): { file: string; pkg: string } | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const file = this.stack[i];
      if (!file || !isProjectPath(file)) continue;
      const outer = this.stack.slice(i + 1).find((f) => f && !isProjectPath(f));
      if (!outer) return undefined;
      const pkg = outer.split("/").pop()!.replace(/\.(sty|cls|def|cfg|clo|fd)$/, "");
      return { file: normalizePath(file), pkg };
    }
    return undefined;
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

/** Commands people use without loading the package that defines them. */
export const PACKAGE_FOR: Record<string, string> = {
  cref: "cleveref",
  Cref: "cleveref",
  crefrange: "cleveref",
  SI: "siunitx",
  si: "siunitx",
  qty: "siunitx",
  unit: "siunitx",
  num: "siunitx",
  ang: "siunitx",
  includegraphics: "graphicx",
  href: "hyperref",
  url: "url",
  autoref: "hyperref",
  textcolor: "xcolor",
  color: "xcolor",
  colorbox: "xcolor",
  toprule: "booktabs",
  midrule: "booktabs",
  bottomrule: "booktabs",
  cmidrule: "booktabs",
  mathbb: "amssymb",
  checkmark: "amssymb",
  eqref: "amsmath",
  operatorname: "amsmath",
  DeclareMathOperator: "amsmath",
  text: "amsmath",
  mathscr: "mathrsfs",
  lipsum: "lipsum",
  blindtext: "blindtext",
  todo: "todonotes",
  citep: "natbib",
  citet: "natbib",
  printbibliography: "biblatex",
  addbibresource: "biblatex",
  textcite: "biblatex",
  parencite: "biblatex",
  gls: "glossaries",
  ce: "mhchem",
  multirow: "multirow",
  enquote: "csquotes",
  degree: "gensymb",
  celsius: "gensymb",
  textdegree: "textcomp",
  subcaption: "subcaption",
  captionof: "caption",
  tikz: "tikz",
  draw: "tikz",
  lstinline: "listings",
  lstset: "listings",
  mintinline: "minted",
  hl: "soul",
  ul: "soul",
  sout: "ulem",
  bm: "bm",
  boldsymbol: "amsmath",
  dfrac: "amsmath",
  tfrac: "amsmath",
  binom: "amsmath",
  xrightarrow: "amsmath",
  nicefrac: "nicefrac",
  qedhere: "amsthm",
  newtheorem: "amsthm",
  algorithmic: "algpseudocode",
  State: "algpseudocode",
  KwData: "algorithm2e",
  geometry: "geometry",
  fancyhf: "fancyhdr",
  pagestyle: "fancyhdr",
  euro: "eurosym",
  pounds: "textcomp",
  setstretch: "setspace",
  onehalfspacing: "setspace",
  doublespacing: "setspace",
};

/** What to type instead of a Unicode character pdfLaTeX does not know. */
const UNICODE_FOR: Record<string, string> = {
  "≥": "$\\geq$",
  "≤": "$\\leq$",
  "≠": "$\\neq$",
  "≈": "$\\approx$",
  "±": "$\\pm$",
  "×": "$\\times$",
  "÷": "$\\div$",
  "→": "$\\to$",
  "←": "$\\leftarrow$",
  "⇒": "$\\Rightarrow$",
  "∞": "$\\infty$",
  "∑": "$\\sum$",
  "∫": "$\\int$",
  "√": "$\\sqrt{}$",
  "∈": "$\\in$",
  "∀": "$\\forall$",
  "∃": "$\\exists$",
  "°": "$^\\circ$ (or \\textdegree)",
  "µ": "$\\mu$",
  "α": "$\\alpha$",
  "β": "$\\beta$",
  "γ": "$\\gamma$",
  "δ": "$\\delta$",
  "ε": "$\\epsilon$",
  "θ": "$\\theta$",
  "λ": "$\\lambda$",
  "μ": "$\\mu$",
  "π": "$\\pi$",
  "σ": "$\\sigma$",
  "τ": "$\\tau$",
  "φ": "$\\phi$",
  "ω": "$\\omega$",
  "Δ": "$\\Delta$",
  "Σ": "$\\Sigma$",
  "Ω": "$\\Omega$",
  "“": "``",
  "”": "''",
  "‘": "`",
  "’": "'",
  "–": "--",
  "—": "---",
  "…": "\\ldots",
  "\u00a0": "~",
  "€": "\\euro (package eurosym)",
};

const IMAGE = /\.(png|jpe?g|pdf|eps|svg|gif|tiff?)$/i;
const NOT_TEXT = "This file contains bytes that are not UTF-8 text.";
/** Messages that say something about a whole file: shown once per file. */
const ONCE_PER_FILE = new Set([NOT_TEXT, "This file has no \\documentclass."]);

function missingImage(file: string): Explained {
  return {
    message: `Image ${file} was not found.`,
    hint: "Check the name in \\includegraphics (paths start from the main file's folder), or add the image with Ctrl+Shift+I.",
    token: file,
  };
}

/** Rewrites a raw TeX error into a readable message with a hint. */
export function explainError(raw: string, context: string, extraCommands: string[] = []): Explained {
  const text = raw.replace(/^LaTeX Error: /, "").trim();

  if (/^Invalid UTF-8 byte/.test(text) || /^Unicode character \S+ \(U\+(00[01][0-9A-F]|007F)\)/.test(text)) {
    return {
      message: NOT_TEXT,
      hint: "If it is a .tex file saved in another encoding, open it to convert it to UTF-8. If it is not a text file, it should not be \\input.",
    };
  }

  let n = /^Unicode character (.+?) \((U\+[0-9A-F]+)\)/.exec(text);
  if (n) {
    const instead = UNICODE_FOR[n[1]];
    return {
      message: `The character ${n[1]} (${n[2]}) is not available here.`,
      hint: instead
        ? `Type ${instead} instead, or compile with XeLaTeX (Ctrl+K, Compile with).`
        : "Compile with XeLaTeX (Ctrl+K, Compile with), or replace the character with a LaTeX command.",
      token: n[1],
    };
  }

  n = /^File ended while scanning use of (\\\S+)/.exec(text);
  if (n) {
    const token = n[1].replace(/\s*\.$/, "");
    return {
      message: `${token}{ is never closed.`,
      hint: `The document ended inside ${token}{...}: add the missing }.`,
      token: `${token}{`,
    };
  }

  if (/^The font size command \\normalsize is not defined|^Missing \\begin\{document\}/.test(text) && /normalsize/.test(text)) {
    return {
      message: "This file has no \\documentclass.",
      hint: "A document starts with a line such as \\documentclass{article}. If this file is a chapter, compile the main file instead (Ctrl+K, main file).",
    };
  }

  n = /^Bibliography: (.*)$/.exec(text);
  if (n) {
    const file = /'([^']+\.bib)'|file (\S+\.bib)/.exec(n[1]);
    return {
      message: file ? `The bibliography file ${file[1] ?? file[2]} was not found.` : `Bibliography: ${n[1]}`,
      hint: "Check the name in \\addbibresource or \\bibliography, or add the .bib file (Ctrl+Shift+I).",
      token: file ? (file[1] ?? file[2]) : undefined,
    };
  }

  n = /^Overleafy: (.*)$/.exec(text);
  if (n) return { message: n[1].endsWith(".") ? n[1] : `${n[1]}.` };

  if (/^Undefined control sequence/.test(text)) {
    const token = lastCommand(context);
    if (!token) return { message: "Undefined control sequence." };
    const pkg = PACKAGE_FOR[token.slice(1)];
    if (pkg) {
      return {
        message: `${token} needs the ${pkg} package.`,
        hint: `Add \\usepackage{${pkg}} to the preamble.`,
        token,
      };
    }
    const suggestion = closest(token.slice(1), [...COMMAND_NAME_LIST, ...extraCommands]);
    return {
      message: `Undefined control sequence ${token}.`,
      hint: suggestion
        ? `Did you mean \\${suggestion}?`
        : `Check the spelling, or load the package that defines ${token}.`,
      token,
    };
  }

  let m = /^(?:Package (?:pdftex|luatex|xetex|dvipdfmx)\.def Error: )?File [`']([^']+)' not found/.exec(text);
  if (m && IMAGE.test(m[1])) return missingImage(m[1]);
  if (m) {
    const file = m[1];
    if (/\.(sty|cls)$/.test(file)) {
      const name = file.replace(/\.(sty|cls)$/, "");
      const like = closest(name, KNOWN_PACKAGES);
      return {
        message: `Package ${name} is not installed.`,
        hint: like
          ? `Did you mean ${like}?`
          : `Check the name. If it is not part of TeX Live, put ${file} in the project folder (Ctrl+Shift+I). Full TeX Live has every package: sudo pacman -S texlive-meta.`,
        token: name,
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
  let m = /^Reference [`']([^']+)' on page \d+ undefined/.exec(raw);
  if (m) return { message: `Reference ${m[1]} is not defined.`, hint: `No \\label{${m[1]}} found.`, token: m[1] };
  m = /^Citation [`']([^']+)' on page \d+ undefined/.exec(raw);
  if (m) return { message: `Citation ${m[1]} is not defined.`, hint: "Add it to a .bib file, or check the key.", token: m[1] };
  m = /^Label [`']([^']+)' multiply defined/.exec(raw);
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
    const key = ONCE_PER_FILE.has(d.message) ? `${d.file}:${d.message}` : `${d.file}:${d.line}:${d.severity}:${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };
  let fatal = false;

  /** The first line in a project file matching a test, for TeX messages with no line. */
  const lineWhere = (file: string, test: (line: string) => boolean): number | undefined => {
    const text = options.source?.(file);
    if (!text) return undefined;
    const index = text.split(/\r?\n/).findIndex((l) => test(l.replace(/(^|[^\\])%.*$/, "$1")));
    return index >= 0 ? index + 1 : undefined;
  };
  /** Where a package is loaded: the \usepackage line naming it. */
  const usepackageLine = (file: string, pkg: string) =>
    lineWhere(file, (l) => new RegExp(`\\\\(?:usepackage|RequirePackage)\\s*(?:\\[[^\\]]*\\])?\\s*\\{[^}]*\\b${escapeRegExp(pkg)}\\b`).test(l));
  /** Files TeX might be in when it reports something about the document as a whole. */
  const projectFiles = () => [options.mainFile, ...(options.files ?? []).filter((f) => f !== options.mainFile && /\.tex$/.test(f))];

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
      if (FATAL.test(raw)) {
        fatal = true;
        continue;
      }
      const { context } = findContext(i + 1);
      // Messages such as the Unicode error continue on "(inputenc)" lines.
      const explained = explainError(raw, context, extra);
      if (isProjectPath(path)) {
        push({ file: normalizePath(path), line: Number(lineNo), severity: "error", ...explained });
      } else {
        pushInPackage(explained, i);
      }
      continue;
    }

    if (line.startsWith("! ")) {
      const raw = line.slice(2).trim();
      if (FATAL.test(raw)) {
        fatal = true;
        continue;
      }
      const { line: lineNo, context } = findContext(i + 1);
      const explained = explainError(raw, context, extra);
      const current = files.current();
      if (!current && files.packageContext()) {
        pushInPackage(explained, i);
        continue;
      }
      let file = current ?? options.mainFile;
      let at = lineNo;
      // A brace never closed: TeX reports the end of the file, so find the
      // opening command instead.
      if (explained.token?.endsWith("{")) {
        for (const candidate of [file, ...projectFiles()]) {
          const found = lineWhere(candidate, (l) => {
            const i2 = l.lastIndexOf(explained.token!);
            if (i2 < 0) return false;
            const rest = l.slice(i2);
            return (rest.match(/\{/g)?.length ?? 0) > (rest.match(/\}/g)?.length ?? 0);
          });
          if (found) {
            file = candidate;
            at = found;
            break;
          }
        }
      }
      // A missing .bib: point at the line that names it.
      if (raw.startsWith("Bibliography:") && explained.token) {
        const bib = explained.token.replace(/\.bib$/, "");
        for (const candidate of projectFiles()) {
          const found = lineWhere(candidate, (l) => /\\(addbibresource|bibliography)\b/.test(l) && l.includes(bib));
          if (found) {
            file = candidate;
            at = found;
            break;
          }
        }
      }
      push({ file, line: at ?? 1, severity: "error", ...explained });
      continue;
    }

    if (/^\*\*\* \(job aborted, no legal \\end found\)/.test(line) && !out.some((d) => d.severity === "error")) {
      push({
        file: options.mainFile,
        line: 1,
        severity: "error",
        message: "The document never reaches \\end{document}.",
        hint: "The file is empty, or \\begin{document} ... \\end{document} is missing.",
      });
      continue;
    }

    // "No file chapters/x.tex." from an \include of a file that does not exist.
    const noFile = /^No file (.+\.tex)\.$/.exec(line);
    if (noFile) {
      const missing = normalizePath(noFile[1]);
      const bare = missing.replace(/\.tex$/, "");
      for (const candidate of projectFiles()) {
        const at = lineWhere(candidate, (l) => /\\(include|input|subfile)\b/.test(l) && (l.includes(`{${bare}}`) || l.includes(`{${missing}}`)));
        if (at) {
          push({
            file: candidate,
            line: at,
            severity: "warning",
            message: `${missing} does not exist, so it is left out.`,
            hint: "Create the file (Ctrl+N), or fix the name.",
            token: bare,
          });
          break;
        }
      }
      files.feed(line);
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
      } else {
        // A duplicate label has no line: find the \label.
        const dup = /^Label [`']([^']+)' multiply defined/.exec(text);
        if (dup) {
          const where = projectFiles()
            .map((f) => {
              const lines = (options.source?.(f) ?? "").split(/\r?\n/);
              const hits = lines.map((l, k) => (l.includes(`\\label{${dup[1]}}`) ? k + 1 : 0)).filter(Boolean);
              return { f, hits };
            })
            .filter((x) => x.hits.length);
          const all = where.flatMap((x) => x.hits.map((h) => ({ file: x.f, line: h })));
          for (const at of all.slice(1).length ? all.slice(1) : all) {
            push({ ...at, severity: "warning", ...explainWarning(text), hint: "Each \\label needs a different name." });
          }
        }
      }
      files.feed(line);
      i = j - 1;
      continue;
    }

    const badbox = BADBOX.exec(line);
    if (badbox) {
      const [, kind, box, amount, what, at] = badbox;
      const file = files.current();
      // Underfull boxes and overflows under 1 pt are invisible in print.
      if (kind === "Overfull" && Number(amount) >= 1 && file && !/\.bbl$/.test(file)) {
        push(
          box === "h"
            ? {
                file,
                line: Number(at),
                severity: "warning",
                message: `Line too wide by ${Number(amount).toFixed(1)} pt.`,
                hint: "Rephrase, or allow a break with \\- or \\allowbreak.",
              }
            : {
                file,
                line: Number(at),
                severity: "warning",
                message: `Content too tall by ${Number(amount).toFixed(1)} pt (${what}).`,
                hint: "Shorten this page or frame, or let it break across pages.",
              },
        );
      }
      continue;
    }

    files.feed(line);
  }

  // After an error, undefined references and citations are only noise: the
  // run stopped before the bibliography and cross-references were made.
  const hasErrors = fatal || out.some((d) => d.severity === "error");
  const errorAt = new Set(out.filter((d) => d.severity === "error").map((d) => `${d.file}:${d.line}`));
  const kept = out.filter(
    (d) =>
      !(hasErrors && /^(Reference|Citation) .* is not defined\.$/.test(d.message)) &&
      // "File x not found" warnings repeat an error on the same line.
      !(d.severity === "warning" && /^(File|Image) .* (not found|was not found)\.$/.test(d.message) && errorAt.has(`${d.file}:${d.line}`)),
  );

  return kept
    .sort((a, b) =>
      a.severity === b.severity ? a.file.localeCompare(b.file) || a.line - b.line : a.severity === "error" ? -1 : 1,
    )
    .slice(0, MAX_DIAGNOSTICS);

  /** An error inside a package: shown on the \usepackage line that loaded it. */
  function pushInPackage(explained: Explained, _at: number): void {
    const context = files.packageContext();
    const file = context?.file ?? options.mainFile;
    const pkg = context?.pkg;
    const line = (pkg ? usepackageLine(file, pkg) : undefined) ?? lineWhere(file, (l) => /\\begin\{document\}/.test(l)) ?? 1;
    push({
      file,
      line,
      severity: "error",
      ...explained,
      message: pkg ? `In package ${pkg}: ${explained.message}` : explained.message,
    });
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
