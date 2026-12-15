/**
 * Keeps \input, \include, \includegraphics, \addbibresource and friends
 * pointing at a file after it is renamed or moved, so renaming
 * chapters/intro.tex does not break the thesis.
 */

const COMMANDS =
  "input|include|includeonly|subfile|import|subimport|includegraphics|includepdf|includesvg|addbibresource|bibliography|lstinputlisting|inputminted|verbatiminput";

const REFERENCE = new RegExp(`(\\\\(?:${COMMANDS})\\*?\\s*(?:\\[[^\\]]*\\]\\s*)?(?:\\{[^}]*\\}\\s*)?)\\{([^}]*)\\}`, "g");

function withoutExt(path: string): string {
  return path.replace(/\.[^./]+$/, "");
}

/**
 * Rewrites references to `from` as `to` in one file's text. A reference may
 * omit the extension (\input{chapters/intro}, \includegraphics{fig/a},
 * \bibliography{refs}); the rewrite keeps that style. Paths are relative to
 * the project root, where the main file lives.
 */
export function updateReferences(text: string, from: string, to: string): { text: string; count: number } {
  let count = 0;
  const fromBare = withoutExt(from);
  const toBare = withoutExt(to);
  const out = text.replace(REFERENCE, (match, head: string, arg: string, offset: number) => {
    // Leave commented-out lines alone.
    const lineStart = text.lastIndexOf("\n", offset) + 1;
    if (/(^|[^\\])%/.test(text.slice(lineStart, offset))) return match;
    const parts = arg.split(",");
    let changed = false;
    const next = parts.map((part) => {
      const trimmed = part.trim();
      const clean = trimmed.replace(/^\.\//, "");
      let replacement: string | null = null;
      if (clean === from) replacement = to;
      else if (clean === fromBare) replacement = toBare;
      if (replacement === null) return part;
      changed = true;
      count++;
      return part.replace(trimmed, trimmed.startsWith("./") ? `./${replacement}` : replacement);
    });
    return changed ? `${head}{${next.join(",")}}` : match;
  });
  return { text: out, count };
}
