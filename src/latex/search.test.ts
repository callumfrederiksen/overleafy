import { describe, expect, it } from "vitest";
import { replaceAll, searchFiles } from "./search";

const files = [
  { path: "main.tex", text: "\\section{Results}\nThe results show\n\\input{chapters/a}\n" },
  { path: "chapters/a.tex", text: "More results.\nResults again: results.\n" },
];

describe("searchFiles", () => {
  it("finds across files with lines and previews, ignoring case for lower-case queries", () => {
    const m = searchFiles(files, "results");
    expect(m.map((x) => `${x.path}:${x.line}`)).toEqual(["main.tex:1", "main.tex:2", "chapters/a.tex:1", "chapters/a.tex:2", "chapters/a.tex:2"]);
    expect(m[1].preview).toBe("The results show");
    expect(files[1].text.slice(m[4].from, m[4].to)).toBe("results");
  });

  it("matches case when the query has a capital", () => {
    expect(searchFiles(files, "Results").map((x) => x.line)).toEqual([1, 2]);
  });

  it("treats special characters literally, and /.../ as a regular expression", () => {
    expect(searchFiles(files, "\\input{").length).toBe(1);
    expect(searchFiles(files, "/res\\w+ (show|again)/i").length).toBe(2);
    expect(searchFiles(files, "/[unclosed/")).toEqual([]);
  });

  it("stops at a limit", () => {
    expect(searchFiles(files, "e", { limit: 3 })).toHaveLength(3);
  });
});

describe("replaceAll", () => {
  it("replaces literally, or with groups for a regular expression", () => {
    expect(replaceAll("colour and Colour", "colour", "color")).toEqual({ text: "color and color", count: 2 });
    expect(replaceAll("\\cite{a} \\cite{b}", "/\\\\cite\\{(\\w)\\}/", "\\citep{$1}")).toEqual({
      text: "\\citep{a} \\citep{b}",
      count: 2,
    });
    expect(replaceAll("$x$", "$x$", "y").text).toBe("y");
  });
});
