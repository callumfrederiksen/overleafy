/** Finding text across a project's files (Ctrl+Shift+F). */

export interface Match {
  path: string;
  /** 1-based line. */
  line: number;
  /** Offsets of the match in the file. */
  from: number;
  to: number;
  /** The line, trimmed, for display. */
  preview: string;
}

export interface SearchOptions {
  /** Stop after this many matches. */
  limit?: number;
}

/**
 * Finds a query in files. Case is ignored unless the query has a capital
 * letter ("smart case"). A query written /like this/ is a regular
 * expression.
 */
export function searchFiles(files: { path: string; text: string }[], query: string, options: SearchOptions = {}): Match[] {
  const pattern = toPattern(query);
  if (!pattern) return [];
  const limit = options.limit ?? 500;
  const matches: Match[] = [];
  for (const { path, text } of files) {
    pattern.lastIndex = 0;
    let lineStart = 0;
    let line = 1;
    let scanned = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      if (m[0] === "") {
        pattern.lastIndex++;
        continue;
      }
      // Count lines between the previous match and this one.
      for (let i = scanned; i < m.index; i++) {
        if (text.charCodeAt(i) === 10) {
          line++;
          lineStart = i + 1;
        }
      }
      scanned = m.index;
      const lineEnd = text.indexOf("\n", m.index);
      matches.push({
        path,
        line,
        from: m.index,
        to: m.index + m[0].length,
        preview: text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd).trim(),
      });
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}

/** The query as a global RegExp, or null when it is empty or invalid. */
export function toPattern(query: string): RegExp | null {
  if (!query) return null;
  const regex = /^\/(.+)\/([a-z]*)$/.exec(query);
  try {
    if (regex) return new RegExp(regex[1], regex[2].replace("g", "") + "g");
    const flags = /[A-Z]/.test(query) ? "g" : "gi";
    return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  } catch {
    return null;
  }
}

/**
 * Replaces every match of a query in a text. "$1" in the replacement
 * refers to groups when the query is a regular expression.
 */
export function replaceAll(text: string, query: string, replacement: string): { text: string; count: number } {
  const pattern = toPattern(query);
  if (!pattern) return { text, count: 0 };
  let count = 0;
  const isRegex = /^\/.+\/[a-z]*$/.test(query);
  const out = text.replace(pattern, (...args) => {
    count++;
    if (!isRegex) return replacement;
    const groups = args.slice(1, -2) as string[];
    return replacement.replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? "");
  });
  return { text: out, count };
}
