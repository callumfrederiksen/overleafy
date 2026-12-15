/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { explainError, MAX_DIAGNOSTICS, parseLog } from "./logparser";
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

  it("explains a missing package and suggests a close name", () => {
    const log = "./main.tex:3: LaTeX Error: File `physics2.sty' not found.\n\nl.3 \\usepackage";
    const [d] = parseLog(log, opts);
    expect(d.message).toBe("Package physics2 is not installed.");
    expect(d.hint).toBe("Did you mean physics?");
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
    expect(diagnostics[0]).toMatchObject({ line: 20, message: "Line too wide by 12.3 pt." });
  });

  it("handles errors without -file-line-error and ignores the emergency stop", () => {
    const log = ["(./main.tex", "! Missing $ inserted.", "<inserted text>", "                $", "l.14 x_", "! Emergency stop.", ")"].join(
      "\n",
    );
    const diagnostics = parseLog(log, opts);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ file: "main.tex", line: 14, message: "Maths used outside maths mode." });
  });

  it("shows errors inside a package on the \\usepackage line that loaded it", () => {
    const log = "(./main.tex (/usr/share/texmf-dist/tex/latex/foo/foo.sty\n/usr/share/texmf-dist/tex/latex/foo/foo.sty:12: Undefined control sequence.\nl.12 \\bar";
    const source = (f: string) => (f === "main.tex" ? "\\documentclass{article}\n\\usepackage[x]{foo}\n\\begin{document}" : undefined);
    expect(parseLog(log, { ...opts, source })).toMatchObject([
      { file: "main.tex", line: 2, severity: "error", message: "In package foo: Undefined control sequence \\bar." },
    ]);
  });

  it("de-duplicates repeated diagnostics and puts errors first", () => {
    const log = [
      "(./main.tex",
      "Overfull \\hbox (12.3pt too wide) in paragraph at lines 2--3",
      "./main.tex:5: Undefined control sequence.",
      "l.5 \\foo",
      "./main.tex:5: Undefined control sequence.",
      "l.5 \\foo",
      ")",
    ].join("\n");
    expect(parseLog(log, opts).map((d) => d.severity)).toEqual(["error", "warning"]);
  });
});

/** Real logs from tests/projects/errors, compiled on Arch (see tests/REPORT.md). */
function fixture(name: string): string {
  return readFileSync(`${process.cwd()}/src/latex/fixtures/${name}.log`, "utf8");
}

describe("parseLog on real logs", () => {
  it("puts a missing package required by another package on the \\usepackage line (industry report)", () => {
    const source = (f: string) =>
      f === "main.tex" ? readFileSync(`${process.cwd()}/tests/projects/industry-report/main.tex`, "utf8") : undefined;
    const d = parseLog(fixture("industry"), { mainFile: "main.tex", source });
    const errors = d.filter((x) => x.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("In package glossaries: Package tracklang is not installed.");
    const line = source("main.tex")!.split("\n").findIndex((l) => l.includes("{glossaries}")) + 1;
    expect(errors[0].line).toBe(line);
  });

  it("explains a missing \\documentclass once, not the font error", () => {
    const d = parseLog(fixture("err-no-documentclass"), opts);
    expect(d.map((x) => x.message)).toEqual(["This file has no \\documentclass."]);
  });

  it("suggests what to type for Unicode characters", () => {
    const d = parseLog(fixture("err-unicode"), opts);
    expect(d[0]).toMatchObject({ line: 3, message: "The character ≥ (U+2265) is not available here." });
    expect(d[0].hint).toContain("$\\geq$");
    expect(d.map((x) => x.token)).toEqual(["≥", "α", "β", "γ"]);
  });

  it("finds the line of a brace that is never closed", () => {
    const source = () => "\\documentclass{article}\n\\begin{document}\nSome text.\n\\textbf{bold text that never closes.\n\nMore.\n\\end{document}\n";
    const d = parseLog(fixture("err-runaway"), { ...opts, source });
    expect(d).toMatchObject([{ line: 4, severity: "error", message: "\\textbf{ is never closed." }]);
  });

  it("says when an \\include'd file does not exist", () => {
    const source = () => "\\documentclass{report}\n\\begin{document}\n\\include{chapters/not-written-yet}\n\\end{document}\n";
    const d = parseLog(fixture("err-missing-include"), { ...opts, source });
    expect(d).toContainEqual(
      expect.objectContaining({ line: 3, severity: "warning", message: "chapters/not-written-yet.tex does not exist, so it is left out." }),
    );
  });

  it("explains an empty document once, with no fatal-error noise", () => {
    expect(parseLog(fixture("err-empty"), opts)).toMatchObject([{ message: "The document never reaches \\end{document}." }]);
  });

  it("finds both places a label is defined twice", () => {
    const source = () => "\\section{One}\\label{sec:one}\nx\n\\section{Again}\\label{sec:one}\n";
    const d = parseLog(fixture("err-undefined-refs"), { ...opts, source });
    expect(d.filter((x) => x.message.startsWith("Label sec:one"))).toMatchObject([{ line: 3 }]);
    expect(d.filter((x) => x.message.startsWith("Reference")).map((x) => x.token)).toEqual(["sec:two", "fig:missing"]);
  });

  it("drops overflows under 1 pt and calls tall frames tall (Beamer)", () => {
    const d = parseLog(fixture("lecture"), { mainFile: "lecture.tex" });
    expect(d.some((x) => x.message.startsWith("Content too tall by 44.6 pt"))).toBe(true);
    expect(d.every((x) => !/Line too wide by 0\./.test(x.message))).toBe(true);
  });

  it("reports a missing .bib on the line that names it", () => {
    const log = `${fixture("err-missing-bib-file")}\n! Bibliography: Cannot find 'gone.bib'!\n`;
    const source = () => "\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{gone.bib}\n\\begin{document}\n";
    const d = parseLog(log, { ...opts, source });
    expect(d[0]).toMatchObject({ line: 3, severity: "error", message: "The bibliography file gone.bib was not found." });
    expect(d.some((x) => x.message.startsWith("Citation"))).toBe(false);
  });

  it("explains a missing image once", () => {
    expect(parseLog(fixture("err-missing-image"), opts)).toMatchObject([
      { line: 6, severity: "error", message: "Image figures/nope.png was not found.", token: "figures/nope.png" },
    ]);
  });

  it("says once that a binary file is not text, instead of every bad byte", () => {
    const d = parseLog(fixture("gen-binary-tex"), opts);
    expect(d.filter((x) => x.message.includes("not UTF-8"))).toHaveLength(1);
    expect(d.length).toBeLessThan(10);
  });

  it("caps the number of diagnostics", () => {
    const many = ["(./main.tex", ...Array.from({ length: 500 }, (_, i) => `Overfull \\hbox (5pt too wide) in paragraph at lines ${i + 1}--${i + 1}`), ")"];
    expect(parseLog(many.join("\n"), opts)).toHaveLength(MAX_DIAGNOSTICS);
  });
});

describe("explainError", () => {
  it("names the package a command needs", () => {
    const e = explainError("Undefined control sequence.", "See \\cref", []);
    expect(e).toMatchObject({ message: "\\cref needs the cleveref package.", hint: "Add \\usepackage{cleveref} to the preamble." });
  });

  it("explains straight-quoted citation warnings too", () => {
    const d = parseLog("(./main.tex\nLaTeX Warning: Citation 'knuth1984' on page 1 undefined on input line 5.\n)", opts);
    expect(d[0]).toMatchObject({ line: 5, message: "Citation knuth1984 is not defined." });
  });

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
