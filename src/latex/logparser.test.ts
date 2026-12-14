import { describe, expect, it } from "vitest";
import { explainError, parseLog } from "./logparser";
import { closest, editDistance } from "./vocabulary";

const opts = { mainFile: "main.tex" };

describe("parseLog", () => {
  it("turns an undefined control sequence into a hint", () => {
    const log = [
      "(./main.tex",
      "LaTeX2e <2024-11-01>",
      "./main.tex:10: Undefined control sequence.",
      "l.10   E = mc^2 \\labl",
      "                     {eq:emc}",
      ")",
    ].join("\n");
    expect(parseLog(log, opts)).toEqual([
      {
        file: "main.tex",
        line: 10,
        severity: "error",
        message: "Undefined control sequence \\labl.",
        hint: "Did you mean \\label?",
        token: "\\labl",
      },
    ]);
  });

  it("finds warnings in included files from the file nesting", () => {
    const log = [
      "(./main.tex (/usr/share/texmf-dist/tex/latex/base/article.cls",
      "Document Class: article 2024/06/29 v1.4n Standard LaTeX document class",
      ") (./chapters/intro.tex",
      "LaTeX Warning: Reference `fig:setup' on page 1 undefined on input line 7.",
      ")",
      "LaTeX Warning: Citation `knuth84' on page 2 undefined on input line 31.",
      ")",
    ].join("\n");
    const diagnostics = parseLog(log, opts);
    expect(diagnostics.map((d) => [d.file, d.line, d.message])).toEqual([
      ["chapters/intro.tex", 7, "Reference fig:setup is not defined."],
      ["main.tex", 31, "Citation knuth84 is not defined."],
    ]);
  });

  it("explains a missing package with the pacman command to find it", () => {
    const log = "./main.tex:3: LaTeX Error: File `physics2.sty' not found.\n\nl.3 \\usepackage";
    const [d] = parseLog(log, opts);
    expect(d.message).toBe("Package file physics2.sty is not installed.");
    expect(d.hint).toBe("Find the Arch package that provides it with: pacman -F physics2.sty");
  });

  it("joins multi-line package warnings", () => {
    const log = [
      "(./main.tex",
      "Package hyperref Warning: Token not allowed in a PDF string (Unicode):",
      "(hyperref)                removing `math shift' on input line 12.",
      ")",
    ].join("\n");
    const [d] = parseLog(log, opts);
    expect(d.line).toBe(12);
    expect(d.message).toBe("Token not allowed in a PDF string (Unicode): removing `math shift'.");
  });

  it("reports overfull boxes but not underfull ones", () => {
    const log = [
      "(./main.tex",
      "Overfull \\hbox (12.3pt too wide) in paragraph at lines 20--24",
      "Underfull \\hbox (badness 10000) in paragraph at lines 30--31",
      ")",
    ].join("\n");
    const diagnostics = parseLog(log, opts);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ line: 20, message: "Line too wide (12.3pt too wide)." });
  });

  it("handles errors without -file-line-error and ignores the emergency stop", () => {
    const log = ["(./main.tex", "! Missing $ inserted.", "<inserted text>", "                $", "l.14 x_", "! Emergency stop.", ")"].join(
      "\n",
    );
    const diagnostics = parseLog(log, opts);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ file: "main.tex", line: 14, message: "Maths used outside maths mode." });
  });

  it("ignores errors raised inside system files", () => {
    const log = "/usr/share/texmf-dist/tex/latex/foo/foo.sty:12: Undefined control sequence.\nl.12 \\bar";
    expect(parseLog(log, opts)).toEqual([]);
  });

  it("de-duplicates repeated diagnostics and puts errors first", () => {
    const log = [
      "(./main.tex",
      "LaTeX Warning: Reference `a' on page 1 undefined on input line 2.",
      "./main.tex:5: Undefined control sequence.",
      "l.5 \\foo",
      "./main.tex:5: Undefined control sequence.",
      "l.5 \\foo",
      ")",
    ].join("\n");
    expect(parseLog(log, opts).map((d) => d.severity)).toEqual(["error", "warning"]);
  });
});

describe("explainError", () => {
  it("suggests a project-defined command", () => {
    expect(explainError("Undefined control sequence.", "\\vectr", ["vector"]).hint).toBe("Did you mean \\vector?");
  });

  it("explains mismatched environments", () => {
    const e = explainError("LaTeX Error: \\begin{itemize} on input line 4 ended by \\end{enumerate}.", "");
    expect(e.message).toBe("\\begin{itemize} on line 4 is closed by \\end{enumerate}.");
  });

  it("suggests the nearest environment name", () => {
    expect(explainError("LaTeX Error: Environment equaton undefined.", "").hint).toBe("Did you mean equation?");
  });
});

describe("vocabulary", () => {
  it("measures edit distance", () => {
    expect(editDistance("labl", "label")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("does not suggest distant names", () => {
    expect(closest("zzzz", ["label", "ref"])).toBeUndefined();
  });
});
