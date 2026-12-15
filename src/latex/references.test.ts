import { describe, expect, it } from "vitest";
import { updateReferences } from "./references";

describe("updateReferences", () => {
  it("follows a renamed chapter, with or without the extension", () => {
    const text = "\\include{chapters/intro}\n\\input{chapters/intro.tex}\n\\input{chapters/other}";
    expect(updateReferences(text, "chapters/intro.tex", "chapters/01-intro.tex")).toEqual({
      text: "\\include{chapters/01-intro}\n\\input{chapters/01-intro.tex}\n\\input{chapters/other}",
      count: 2,
    });
  });

  it("handles options, starred forms and ./ prefixes", () => {
    const text = "\\includegraphics[width=\\linewidth]{./figures/plot.png}\n\\includegraphics*{figures/plot}";
    expect(updateReferences(text, "figures/plot.png", "img/plot.png").text).toBe(
      "\\includegraphics[width=\\linewidth]{./img/plot.png}\n\\includegraphics*{img/plot}",
    );
  });

  it("updates one entry in a comma list", () => {
    expect(updateReferences("\\bibliography{refs, extra}", "refs.bib", "bib/refs.bib").text).toBe(
      "\\bibliography{bib/refs, extra}",
    );
    expect(updateReferences("\\addbibresource{refs.bib}", "refs.bib", "sources.bib").text).toBe("\\addbibresource{sources.bib}");
  });

  it("leaves comments, prefixes and other commands alone", () => {
    const text = "% \\input{intro}\n\\input{intro2}\n\\label{intro}\n\\input{x} % \\input{intro}";
    expect(updateReferences(text, "intro.tex", "start.tex")).toEqual({ text, count: 0 });
  });

  it("knows inputminted's language argument", () => {
    expect(updateReferences("\\inputminted{python}{code/a.py}", "code/a.py", "src/a.py").text).toBe(
      "\\inputminted{python}{src/a.py}",
    );
  });
});
