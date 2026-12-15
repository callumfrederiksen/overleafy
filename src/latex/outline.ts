import { checkableWords } from "../spell/words";

/** Sectioning commands, outermost first. */
const LEVELS = ["part", "chapter", "section", "subsection", "subsubsection", "paragraph"] as const;
const HEADING = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g;
const INCLUDE = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;

export interface Heading {
  /** 0 = part, 1 = chapter, 2 = section... */
  level: number;
  title: string;
  path: string;
  /** 1-based line. */
  line: number;
  from: number;
}

/** Text with comments blanked out, keeping offsets. */
function uncomment(text: string): string {
  return text.replace(/(^|[^\\])%[^\n]*/g, (m, before: string) => before + " ".repeat(m.length - before.length));
}

/**
 * The project's .tex files in the order a reader meets them: the main file,
 * with each \input, \include and \subfile followed where it appears.
 */
export function documentFiles(main: string, read: (path: string) => string | undefined): string[] {
  const order: string[] = [];
  const visit = (path: string) => {
    if (order.includes(path)) return;
    const text = read(path);
    if (text === undefined) return;
    order.push(path);
    for (const m of uncomment(text).matchAll(INCLUDE)) {
      const target = m[1].trim().replace(/^\.\//, "");
      visit(/\.tex$/i.test(target) ? target : `${target}.tex`);
    }
  };
  visit(main);
  return order;
}

/** The headings of the given files, in order. */
export function outline(files: { path: string; text: string }[]): Heading[] {
  const headings: Heading[] = [];
  for (const { path, text } of files) {
    const clean = uncomment(text);
    for (const m of clean.matchAll(HEADING)) {
      const open = m.index! + m[0].length;
      let depth = 1;
      let i = open;
      while (i < clean.length && depth) {
        if (clean[i] === "\\") i++;
        else if (clean[i] === "{") depth++;
        else if (clean[i] === "}") depth--;
        i++;
      }
      const title = text
        .slice(open, i - 1)
        .replace(/\\[A-Za-z]+\*?\s*/g, "")
        .replace(/[{}~]/g, (c) => (c === "~" ? " " : ""))
        .replace(/\s+/g, " ")
        .trim();
      headings.push({
        level: LEVELS.indexOf(m[1] as (typeof LEVELS)[number]),
        title,
        path,
        line: text.slice(0, m.index).split("\n").length,
        from: m.index!,
      });
    }
  }
  return headings;
}

/** Words a reader would count in LaTeX source (prose, not commands or maths). */
export function countWords(text: string): number {
  return checkableWords(text, { count: true }).length;
}

/**
 * Word counts per top-level part of the document (chapters, or sections when
 * there are no chapters), in order, plus the total.
 */
export function wordCounts(files: { path: string; text: string }[]): { total: number; parts: { title: string; words: number }[] } {
  const all = outline(files);
  const top = Math.min(...all.map((h) => h.level).filter((l) => l > 0), 99);
  const parts: { title: string; words: number }[] = [];
  let total = 0;
  let current = { title: "Before the first heading", words: 0 };
  for (const { path, text } of files) {
    const words = checkableWords(text, { count: true });
    const starts = all.filter((h) => h.path === path && h.level === top);
    let k = 0;
    for (const w of words) {
      while (k < starts.length && starts[k].from <= w.from) {
        if (current.words || parts.length) parts.push(current);
        current = { title: starts[k].title, words: 0 };
        k++;
      }
      current.words++;
      total++;
    }
    while (k < starts.length) {
      if (current.words || parts.length) parts.push(current);
      current = { title: starts[k].title, words: 0 };
      k++;
    }
  }
  if (current.words || parts.length) parts.push(current);
  return { total, parts };
}
