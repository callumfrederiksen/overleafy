/**
 * Finds the words in LaTeX source that are prose, for spell checking.
 * Commands, maths, comments, labels and citation keys, file names, verbatim
 * code and the preamble are skipped, so only the words a reader sees are
 * checked.
 */

export interface Word {
  from: number;
  to: number;
  word: string;
}

/** Commands whose first argument is not prose (a key, a file, a length...). */
const KEY_ARG = new Set([
  "ref", "eqref", "pageref", "autoref", "nameref", "cref", "Cref", "crefrange", "vref", "label",
  "cite", "citep", "citet", "citealp", "citealt", "citeauthor", "citeyear", "parencite", "textcite",
  "autocite", "footcite", "fullcite", "nocite", "bibitem", "supercite", "smartcite",
  "usepackage", "RequirePackage", "documentclass", "input", "include", "includeonly", "subfile",
  "includegraphics", "includepdf", "inputminted", "lstinputlisting", "bibliography",
  "bibliographystyle", "addbibresource", "graphicspath",
  "url", "href", "hyperref", "hypersetup",
  "newcommand", "renewcommand", "providecommand", "newenvironment", "renewenvironment",
  "DeclareMathOperator", "def", "let", "newtheorem", "theoremstyle", "newcounter", "setcounter",
  "addtocounter", "newlength", "setlength", "addtolength",
  "hspace", "vspace", "kern", "rule", "raisebox", "resizebox", "scalebox",
  "color", "textcolor", "colorbox", "definecolor", "pagecolor",
  "gls", "Gls", "glspl", "Glspl", "acrshort", "acrlong", "acrfull", "ac", "acs", "acl", "acf",
  "newacronym", "newglossaryentry",
  "si", "SI", "num", "unit", "qty", "ang", "numrange", "qtyrange",
  "lstinline", "mintinline", "pagestyle", "thispagestyle", "pagenumbering", "fontsize",
  "usetikzlibrary", "pgfplotsset", "tikzset", "geometry", "captionsetup", "setmainfont",
  "setsansfont", "setmonofont", "setmathfont", "selectlanguage", "foreignlanguage",
  "includeonly", "tag", "renewrobustcmd", "newrobustcmd", "NewDocumentCommand",
]);

/** Environments whose whole content is not prose. */
const SKIP_ENVS = new Set([
  "verbatim", "Verbatim", "lstlisting", "minted", "comment", "filecontents", "filecontents*",
  "tikzpicture", "axis", "math", "displaymath", "equation", "equation*", "align", "align*",
  "alignat", "alignat*", "gather", "gather*", "multline", "multline*", "flalign", "flalign*",
  "eqnarray", "eqnarray*", "split", "dmath", "dmath*", "algorithmic", "thebibliography",
]);

/** Environments followed by arguments that are not prose (column specs, widths). */
const ENV_ARGS: Record<string, number> = {
  tabular: 1, "tabular*": 2, array: 1, longtable: 1, tabularx: 2, tabulary: 2, minipage: 1,
  wrapfigure: 2, multicols: 1, subfigure: 1, tcolorbox: 0,
};

const SECTIONING = new Set(["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph", "caption"]);

const LETTER = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]/;

export interface WordOptions {
  /**
   * For word counts: also numbers, acronyms and single letters, as a reader
   * would count them. Spell checking leaves those out.
   */
  count?: boolean;
}

export function checkableWords(text: string, options: WordOptions = {}): Word[] {
  const words: Word[] = [];
  let i = bodyStart(text);
  const n = text.length;

  const skipSpaces = () => {
    while (i < n && /\s/.test(text[i])) i++;
  };
  /** Skips a balanced {...} or [...] group starting at i. */
  const skipGroup = (open: string, close: string) => {
    if (text[i] !== open) return false;
    let depth = 0;
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === open) depth++;
      else if (c === close && --depth === 0) {
        i++;
        return true;
      }
      i++;
    }
    return true;
  };
  const skipOptionals = () => {
    for (;;) {
      const save = i;
      skipSpaces();
      if (text[i] === "[") skipGroup("[", "]");
      else {
        i = save;
        return;
      }
    }
  };
  const skipTo = (end: string) => {
    const at = text.indexOf(end, i);
    i = at < 0 ? n : at + end.length;
  };

  while (i < n) {
    const c = text[i];
    if (c === "%") {
      skipTo("\n");
      continue;
    }
    if (c === "\\") {
      const next = text[i + 1] ?? "";
      if (next === "(") {
        i += 2;
        skipTo("\\)");
        continue;
      }
      if (next === "[") {
        i += 2;
        skipTo("\\]");
        continue;
      }
      if (!/[A-Za-z@]/.test(next)) {
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < n && /[A-Za-z@]/.test(text[j])) j++;
      const name = text.slice(i + 1, j);
      if (text[j] === "*") j++;
      i = j;
      if (name === "begin" || name === "end") {
        skipSpaces();
        const start = i;
        skipGroup("{", "}");
        const env = text.slice(start + 1, i - 1);
        if (name === "begin") {
          if (SKIP_ENVS.has(env)) {
            skipTo(`\\end{${env}}`);
            continue;
          }
          skipOptionals();
          for (let k = 0; k < (ENV_ARGS[env] ?? 0); k++) {
            skipSpaces();
            skipGroup("{", "}");
          }
          skipOptionals();
        }
        continue;
      }
      if (name === "verb") {
        const delim = text[i];
        i++;
        skipTo(delim);
        continue;
      }
      // A short title for the contents repeats the heading: count it once.
      if (options.count && SECTIONING.has(name)) {
        skipOptionals();
        continue;
      }
      if (KEY_ARG.has(name)) {
        skipOptionals();
        skipSpaces();
        if (text[i] === "{") skipGroup("{", "}");
        // \href{url}{text}: the text is prose. \textcolor{red}{text} likewise.
        continue;
      }
      continue;
    }
    if (c === "$") {
      if (text[i + 1] === "$") {
        i += 2;
        skipTo("$$");
      } else {
        i++;
        while (i < n && text[i] !== "$") i += text[i] === "\\" ? 2 : 1;
        i++;
      }
      continue;
    }
    if (options.count && /[0-9]/.test(c)) {
      const from = i;
      while (i < n && /[0-9.,]/.test(text[i]) && /[0-9]/.test(text[i + (/[.,]/.test(text[i]) ? 1 : 0)] ?? "")) i++;
      if (i === from) i++;
      words.push({ from, to: i, word: text.slice(from, i) });
      continue;
    }
    if (LETTER.test(c)) {
      const from = i;
      // Counting, "well-known" and "5cm" are one word each, as readers count.
      const joiner = (ch: string) => ch === "'" || ch === "’" || (options.count === true && ch === "-");
      while (i < n && (LETTER.test(text[i]) || (joiner(text[i]) && LETTER.test(text[i + 1] ?? "")))) i++;
      const word = text.slice(from, i);
      const before = text[from - 1] ?? "";
      const after = text[i] ?? "";
      // Units after numbers (2nd, 5cm), parts of identifiers (x_1), acronyms
      // and single letters are not words to check.
      if (options.count) {
        // Letters straight after a number (5cm, 2nd) belong to it.
        if (/[0-9]/.test(text[from - 1] ?? "") && words.length && words[words.length - 1].to === from) {
          const last = words[words.length - 1];
          words[words.length - 1] = { from: last.from, to: i, word: text.slice(last.from, i) };
        } else words.push({ from, to: i, word });
      } else if (
        word.length > 1 &&
        !/[0-9_@]/.test(before) &&
        !/[0-9_@]/.test(after) &&
        word !== word.toUpperCase()
      ) {
        words.push({ from, to: i, word });
      }
      continue;
    }
    i++;
  }
  return words;
}

/** After \begin{document}, if the file has one; otherwise the whole file (a chapter). */
function bodyStart(text: string): number {
  const m = /^[^%\n]*?\\begin\{document\}/m.exec(text);
  return m ? m.index + m[0].length : 0;
}
