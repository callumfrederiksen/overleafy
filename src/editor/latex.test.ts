import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { findEnvironmentMatch, openEnvironment } from "./latex";

const doc = [
  "\\begin{document}",
  "\\begin{itemize}",
  "  \\item \\begin{itemize} \\item x \\end{itemize}",
  "\\end{itemize}",
  "\\end{document}",
].join("\n");

function at(text: string, needle: string, nth = 0): number {
  let i = -1;
  for (let k = 0; k <= nth; k++) i = text.indexOf(needle, i + 1);
  return i + 1;
}

describe("openEnvironment", () => {
  it("finds the innermost unclosed environment", () => {
    expect(openEnvironment(doc, doc.indexOf("\\end{itemize}\n"))).toBe("itemize");
    expect(openEnvironment(doc, doc.length - "\\end{document}".length)).toBe("document");
    expect(openEnvironment("plain text", 5)).toBeUndefined();
  });
});

describe("findEnvironmentMatch", () => {
  const stateAt = (pos: number) => EditorState.create({ doc, selection: EditorSelection.cursor(pos) });

  it("matches an outer \\begin to its \\end, skipping nested pairs", () => {
    const ranges = findEnvironmentMatch(stateAt(at(doc, "\\begin{itemize}")));
    expect(ranges.map((r) => doc.slice(r.from, r.to))).toEqual(["\\begin{itemize}", "\\end{itemize}"]);
    expect(ranges[1].from).toBe(doc.lastIndexOf("\\end{itemize}"));
  });

  it("matches an \\end back to its \\begin", () => {
    const ranges = findEnvironmentMatch(stateAt(doc.lastIndexOf("\\end{itemize}") + 2));
    expect(ranges[0].from).toBe(doc.indexOf("\\begin{itemize}"));
  });

  it("returns nothing away from environments", () => {
    expect(findEnvironmentMatch(stateAt(doc.indexOf("x")))).toEqual([]);
  });
});

describe("snippets", () => {
  it("are offered for a trigger alone on its line, never inside prose", async () => {
    const { snippetsFor, SNIPPETS } = await import("./snippets");
    expect(snippetsFor("  fi")?.snippets.map((s) => s.trigger)).toEqual(["fig"]);
    expect(snippetsFor("eq")?.snippets.map((s) => s.trigger)).toEqual(["eq", "eqn"]);
    expect(snippetsFor("The fig")).toBeNull();
    expect(snippetsFor("f")).toBeNull();
    expect(snippetsFor("zz")).toBeNull();
    // Every template is valid for CodeMirror: balanced ${...} fields.
    for (const s of SNIPPETS) expect(s.template.split("${").length - 1).toBe((s.template.match(/\$\{[^}]*\}/g) ?? []).length);
  });
});
