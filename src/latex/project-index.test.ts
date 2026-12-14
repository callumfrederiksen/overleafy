import { describe, expect, it } from "vitest";
import { ProjectIndexStore, stripComments } from "./project-index";

describe("ProjectIndexStore", () => {
  it("collects labels, keys, commands and environments across files", () => {
    const index = new ProjectIndexStore();
    index.setFiles(["main.tex", "refs.bib"]);
    index.update(
      "main.tex",
      [
        "\\newcommand{\\R}{\\mathbb{R}}",
        "\\newcommand\\vect[1]{\\mathbf{#1}}",
        "\\DeclareMathOperator{\\tr}{tr}",
        "\\newtheorem{conjecture}{Conjecture}",
        "\\newenvironment{note}{}{}",
        "\\label{sec:intro} % \\label{commented}",
        "\\bibitem{local} Local reference",
      ].join("\n"),
    );
    index.update("refs.bib", "@article{einstein1905,\n title={...}}\n@string{jnl = {Annalen}}\n@book{ knuth84 ,}");
    expect(index.labels()).toEqual(["sec:intro"]);
    expect(index.citeKeys()).toEqual(["einstein1905", "knuth84", "local"]);
    expect(index.commands()).toEqual(["R", "tr", "vect"]);
    expect(index.environments()).toEqual(["conjecture", "note"]);
  });

  it("forgets files that were removed from the project", () => {
    const index = new ProjectIndexStore();
    index.update("old.tex", "\\label{gone}");
    index.setFiles(["main.tex"]);
    expect(index.labels()).toEqual([]);
  });
});

describe("stripComments", () => {
  it("keeps escaped percent signs", () => {
    expect(stripComments("50\\% done % note")).toBe("50\\% done ");
  });
});
