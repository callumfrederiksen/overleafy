import { describe, expect, it } from "vitest";
import { fuzzy } from "./fuzzy";

describe("fuzzy", () => {
  it("requires characters in order", () => {
    expect(fuzzy("mtx", "main.tex")).not.toBeNull();
    expect(fuzzy("xtm", "main.tex")).toBeNull();
  });

  it("ranks word starts and file names above scattered matches", () => {
    const files = ["chapters/methods.tex", "main.tex", "figures/mesh.png"];
    const ranked = files
      .map((f) => ({ f, m: fuzzy("meth", f) }))
      .filter((x) => x.m)
      .sort((a, b) => b.m!.score - a.m!.score);
    expect(ranked[0].f).toBe("chapters/methods.tex");
  });

  it("matches everything with an empty query", () => {
    expect(fuzzy("", "anything")?.score).toBe(0);
  });
});
