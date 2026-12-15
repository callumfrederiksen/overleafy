import { describe, expect, it } from "vitest";
import { countWords, documentFiles, outline, wordCounts } from "./outline";

const project: Record<string, string> = {
  "main.tex":
    "\\documentclass{report}\n\\title{Ignored}\n\\begin{document}\n\\chapter{Introduction}\nThis is well-known work.\n% \\input{old}\n\\include{chapters/methods}\n\\input{chapters/results.tex}\n\\end{document}\n",
  "chapters/methods.tex": "\\chapter[Short]{Methods and \\emph{Data}}\nWe measured 5cm in 2026.\n\\section*{Set~up}\nSee $x+y$ and \\ref{a}.\n",
  "chapters/results.tex": "\\chapter{Results}\nIt works.\n",
  "old.tex": "\\chapter{Old}\n",
};
const read = (p: string) => project[p];

describe("outline", () => {
  it("follows \\input and \\include in reading order, skipping commented ones", () => {
    expect(documentFiles("main.tex", read)).toEqual(["main.tex", "chapters/methods.tex", "chapters/results.tex"]);
  });

  it("lists headings with levels, clean titles and lines", () => {
    const files = documentFiles("main.tex", read).map((path) => ({ path, text: read(path)! }));
    expect(outline(files).map((h) => [h.level, h.title, h.path, h.line])).toEqual([
      [1, "Introduction", "main.tex", 4],
      [1, "Methods and Data", "chapters/methods.tex", 1],
      [2, "Set up", "chapters/methods.tex", 3],
      [1, "Results", "chapters/results.tex", 1],
    ]);
  });

  it("does not loop on files that include each other", () => {
    expect(documentFiles("a.tex", (p) => ({ "a.tex": "\\input{b}", "b.tex": "\\input{a}" })[p])).toEqual(["a.tex", "b.tex"]);
  });
});

describe("word counts", () => {
  it("counts prose only, the way readers do", () => {
    // "This is well-known work." = 4; heading "Introduction" = 1.
    expect(countWords(project["main.tex"])).toBe(5);
    // Methods and Data (3) We measured 5cm in 2026 (5) Set up (2) See and (2)
    expect(countWords(project["chapters/methods.tex"])).toBe(12);
  });

  it("splits the total by chapter", () => {
    const files = documentFiles("main.tex", read).map((path) => ({ path, text: read(path)! }));
    expect(wordCounts(files)).toEqual({
      total: 20,
      parts: [
        { title: "Introduction", words: 5 },
        { title: "Methods and Data", words: 12 },
        { title: "Results", words: 3 },
      ],
    });
  });
});
