import { describe, expect, it } from "vitest";
import { checkableWords } from "./words";

const words = (text: string) => checkableWords(text).map((w) => w.word);

describe("checkableWords", () => {
  it("checks prose and command arguments that are text", () => {
    expect(words("The \\textbf{quick} brown \\emph{fox}.")).toEqual(["The", "quick", "brown", "fox"]);
    expect(words("\\section{Introduction} We show")).toEqual(["Introduction", "We", "show"]);
  });

  it("skips the preamble of a main file", () => {
    const doc = "\\documentclass{article}\n\\title{Thesis}\n\\usepackage{amsmath}\n\\begin{document}\nHello world\n";
    expect(words(doc)).toEqual(["Hello", "world"]);
  });

  it("skips maths, comments and keys", () => {
    expect(words("Let $x = \\alpha + y$ hold % TODO fixx\nsee \\ref{sec:intro} and \\cite[p.~3]{knuth84}.")).toEqual([
      "Let",
      "hold",
      "see",
      "and",
    ]);
    expect(words("Display \\[ \\int f \\] and \\( g \\) done")).toEqual(["Display", "and", "done"]);
    expect(words("before $$ x y $$ after")).toEqual(["before", "after"]);
  });

  it("skips maths and code environments, and table specs", () => {
    const doc = "Text\n\\begin{equation}\n  E = mc^2 \\label{eq}\n\\end{equation}\n\\begin{tabular}{lcr} cell \\end{tabular}\n\\begin{figure}[htbp] \\end{figure}\n\\begin{lstlisting}\nprnt(x)\n\\end{lstlisting}\nend";
    expect(words(doc)).toEqual(["Text", "cell", "end"]);
  });

  it("skips units, acronyms, identifiers and single letters", () => {
    expect(words("the 2nd run took 5cm of NASA tape a x_1 b")).toEqual(["the", "run", "took", "of", "tape"]);
  });

  it("keeps apostrophes inside words and the link text of \\href", () => {
    expect(words("Newton's laws don't \\href{https://example.org}{apply here}")).toEqual([
      "Newton's",
      "laws",
      "don't",
      "apply",
      "here",
    ]);
  });

  it("gives offsets into the text", () => {
    const text = "\\emph{Colour}";
    const [w] = checkableWords(text);
    expect(text.slice(w.from, w.to)).toBe("Colour");
  });

  it("skips \\verb", () => {
    expect(words("Use \\verb|lst_x| now")).toEqual(["Use", "now"]);
  });
});
