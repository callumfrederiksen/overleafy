import { describe, expect, it } from "vitest";
import { existingKey, field, formatEntry, isbnEntry, makeKey, parseBibtex, parseIdentifier, tidyArxiv } from "./lookup";

// What doi.org sends for Accept: application/x-bibtex (Crossref, then DataCite).
const CROSSREF = ` @article{Knuth_1984, title={Literate Programming}, volume={27}, ISSN={1460-2067}, url={http://dx.doi.org/10.1093/comjnl/27.2.97}, DOI={10.1093/comjnl/27.2.97}, number={2}, journal={The Computer Journal}, publisher={Oxford University Press (OUP)}, author={Knuth, D. E.}, year={1984}, month=feb, pages={97–111} }`;
const DATACITE = `@misc{https://doi.org/10.48550/arxiv.1706.03762,
  doi = {10.48550/ARXIV.1706.03762},
  url = {https://arxiv.org/abs/1706.03762},
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},
  keywords = {Computation and Language (cs.CL), FOS: Computer and information sciences},
  title = {Attention Is All You Need},
  publisher = {arXiv},
  year = {2017},
  copyright = {arXiv.org perpetual, non-exclusive license}
}`;

describe("parseIdentifier", () => {
  it("recognises DOIs however they are pasted", () => {
    for (const text of ["10.1093/comjnl/27.2.97", "doi:10.1093/comjnl/27.2.97", "https://doi.org/10.1093/comjnl/27.2.97", " https://dx.doi.org/10.1093/comjnl/27.2.97. "])
      expect(parseIdentifier(text), text).toEqual({ kind: "doi", id: "10.1093/comjnl/27.2.97" });
  });

  it("recognises arXiv ids, old and new, with versions and URLs", () => {
    expect(parseIdentifier("1706.03762")).toEqual({ kind: "arxiv", id: "1706.03762" });
    expect(parseIdentifier("arXiv:1706.03762v7")).toEqual({ kind: "arxiv", id: "1706.03762" });
    expect(parseIdentifier("https://arxiv.org/pdf/2101.00001v2.pdf")).toEqual({ kind: "arxiv", id: "2101.00001" });
    expect(parseIdentifier("hep-th/9901001")).toEqual({ kind: "arxiv", id: "hep-th/9901001" });
    expect(parseIdentifier("math.AG/0601001")).toEqual({ kind: "arxiv", id: "math.AG/0601001" });
    expect(parseIdentifier("https://doi.org/10.48550/arXiv.1706.03762")).toEqual({ kind: "arxiv", id: "1706.03762" });
  });

  it("recognises ISBNs, checking the check digit", () => {
    expect(parseIdentifier("978-0-201-13447-6")).toEqual({ kind: "isbn", id: "9780201134476" });
    expect(parseIdentifier("ISBN 0-201-13447-0")).toEqual({ kind: "isbn", id: "0201134470" });
    expect(parseIdentifier("0-8044-2957-X")).toEqual({ kind: "isbn", id: "080442957X" });
    expect(parseIdentifier("978-0-201-13447-5")).toBeNull();
  });

  it("rejects anything else", () => {
    for (const text of ["", "hello", "10.12/x", "12345", "https://example.com"]) expect(parseIdentifier(text), text).toBeNull();
  });
});

describe("BibTeX from doi.org", () => {
  it("reads Crossref's one-line entry, including bare months and en dashes", () => {
    const e = parseBibtex(CROSSREF)!;
    expect(e.type).toBe("article");
    expect(field(e, "doi")).toBe("10.1093/comjnl/27.2.97");
    expect(field(e, "month")).toBe("feb");
    expect(field(e, "pages")).toBe("97–111");
    expect(makeKey(e, [])).toBe("knuth1984literate");
    e.key = "k";
    // biber wants numeric months; -- works with BibTeX and biber alike.
    expect(formatEntry(e)).toContain("  month     = {2},\n");
    expect(formatEntry(e)).toContain("  pages     = {97--111},\n");
  });

  it("tidies DataCite's arXiv entry", () => {
    const e = tidyArxiv(parseBibtex(DATACITE)!, "1706.03762");
    e.key = makeKey(e, []);
    expect(formatEntry(e)).toBe(
      [
        "@misc{vaswani2017attention,",
        "  author        = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki},",
        "  title         = {Attention Is All You Need},",
        "  year          = {2017},",
        "  doi           = {10.48550/ARXIV.1706.03762},",
        "  eprint        = {1706.03762},",
        "  archiveprefix = {arXiv},",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("keeps braces inside values and survives junk", () => {
    expect(field(parseBibtex("@book{x, title = {The {\\TeX}book}}")!, "title")).toBe("The {\\TeX}book");
    expect(parseBibtex("<html>Not found</html>")).toBeNull();
  });
});

describe("keys", () => {
  it("are unique in the project and plain ASCII", () => {
    const e = parseBibtex("@article{x, author={Erd{\\H o}s, Paul and Gödel, Kurt}, title={On the Theory}, year={1950}}")!;
    expect(makeKey(e, [])).toBe("erdos1950theory");
    expect(makeKey(e, ["erdos1950theory"])).toBe("erdos1950theoryb");
    expect(makeKey(parseBibtex("@misc{x, title={?}}")!, [])).toBe("ref");
  });
});

describe("ISBN via Open Library", () => {
  it("builds a book entry", () => {
    const json = JSON.stringify({
      "ISBN:9780201134476": {
        title: "The TeXbook",
        authors: [{ name: "Donald E. Knuth" }],
        publishers: [{ name: "Addison-Wesley" }],
        publish_date: "1984",
      },
    });
    const e = isbnEntry(json, "9780201134476")!;
    expect(e.type).toBe("book");
    expect(makeKey(e, [])).toBe("knuth1984texbook");
    expect(field(e, "publisher")).toBe("Addison-Wesley");
    expect(isbnEntry("{}", "1")).toBeNull();
    expect(isbnEntry("not json", "1")).toBeNull();
  });
});

describe("existingKey", () => {
  it("finds a reference already in the .bib, so it is not added twice", () => {
    const bib = "@article{knuth84,\n  doi = {10.1093/COMJNL/27.2.97}\n}\n\n@book{tb, isbn = {978-0-201-13447-6}}\n";
    expect(existingKey(bib, { kind: "doi", id: "10.1093/comjnl/27.2.97" })).toBe("knuth84");
    expect(existingKey(bib, { kind: "isbn", id: "9780201134476" })).toBe("tb");
    expect(existingKey(bib, { kind: "arxiv", id: "1706.03762" })).toBeNull();
  });
});

describe("chooseBibFile", () => {
  it("uses the .bib the document names", async () => {
    const { chooseBibFile } = await import("./lookup");
    expect(chooseBibFile(["\\addbibresource{sources/main.bib}"], [])).toEqual({ path: "sources/main.bib", declared: true });
    expect(chooseBibFile(["% \\bibliography{old}\n\\bibliography{refs,extra}"], [])).toEqual({ path: "refs.bib", declared: true });
    expect(chooseBibFile(["no bib"], ["thesis.bib", "main.tex"])).toEqual({ path: "thesis.bib", declared: false });
    expect(chooseBibFile(["no bib"], ["a.bib", "b.bib"])).toEqual({ path: "refs.bib", declared: false });
  });
});

describe("citeInsertion", () => {
  it("adds the key inside an open \\cite, with a comma when needed", async () => {
    const { citeInsertion } = await import("./lookup");
    const at = (s: string) => citeInsertion(s, s.length)?.text("k") ?? null;
    expect(at("as in \\cite{")).toBe("k");
    expect(at("as in \\parencite[p.~3]{a")).toBe(",k");
    expect(at("as in \\textcite{a, ")).toBe("k");
    expect(at("as in \\cite{a} and")).toBeNull();
    expect(at("plain text")).toBeNull();
  });
});

describe("wireBibliography", () => {
  const doc = "\\documentclass{article}\n\\usepackage[british]{babel}\n\\begin{document}\nText.\n\\end{document}\n";

  it("adds biblatex, the .bib and \\printbibliography to a document with none", async () => {
    const { wireBibliography } = await import("./lookup");
    expect(wireBibliography(doc, "refs.bib")).toBe(
      "\\documentclass{article}\n\\usepackage[british]{babel}\n\\usepackage{csquotes}\n\\usepackage[backend=biber]{biblatex}\n\\addbibresource{refs.bib}\n\n\\begin{document}\nText.\n\\printbibliography\n\n\\end{document}\n",
    );
  });

  it("only adds what is missing when biblatex or natbib is loaded", async () => {
    const { wireBibliography } = await import("./lookup");
    const withBiblatex = wireBibliography("\\usepackage[style=apa]{biblatex}\n\\begin{document}\n\\printbibliography\n\\end{document}", "refs.bib")!;
    expect(withBiblatex).toBe("\\usepackage[style=apa]{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\n\\printbibliography\n\\end{document}");
    const withNatbib = wireBibliography("\\usepackage{natbib}\n\\begin{document}\n\\end{document}", "refs.bib")!;
    expect(withNatbib).toContain("\\bibliographystyle{plainnat}\n\\bibliography{refs}\n\n\\end{document}");
  });

  it("leaves hand-written bibliographies and fragments alone", async () => {
    const { wireBibliography } = await import("./lookup");
    expect(wireBibliography("\\begin{document}\n\\begin{thebibliography}{9}\\end{thebibliography}\n\\end{document}", "refs.bib")).toBeNull();
    expect(wireBibliography("\\section{Chapter only}", "refs.bib")).toBeNull();
  });
});
