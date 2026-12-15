import { describe, expect, it } from "vitest";
import { SpellChecker } from "./checker";
import { LocalEngine } from "./engine";

// A tiny British dictionary in Hunspell format, written for these tests.
const dictionary = {
  aff: "SET UTF-8\nTRY esiarntolcdugmphbyfvkwz'\n\nSFX S Y 1\nSFX S 0 s .\n",
  dic: "6\ncolour/S\nanalyse\nthe\ncentre\norganise\nNewton\n",
};

async function checker(personal: string[] = []) {
  const engine = new LocalEngine();
  await engine.load(dictionary, personal);
  return new SpellChecker(engine);
}

describe("SpellChecker", () => {
  it("knows British spellings, affixes and capitals, not American ones", async () => {
    const c = await checker();
    await c.check(["colour", "colours", "The", "color", "center", "Newton"]);
    expect(["colour", "colours", "The", "color", "center", "Newton"].map((w) => c.isKnown(w))).toEqual([
      true,
      true,
      true,
      false,
      false,
      true,
    ]);
  });

  it("suggests corrections", async () => {
    const c = await checker();
    expect(await c.suggest("colur")).toContain("colour");
  });

  it("learns personal words, and tells listeners", async () => {
    const c = await checker(["arXiv"]);
    let heard = 0;
    c.onChange(() => heard++);
    await c.check(["arXiv", "Overleafy"]);
    expect(c.isKnown("arXiv")).toBe(true);
    expect(c.isKnown("Overleafy")).toBe(false);
    await c.add("Overleafy");
    expect(c.isKnown("Overleafy")).toBe(true);
    expect(heard).toBe(2);
  });

  it("accepts curly apostrophes", async () => {
    const c = await checker(["don't"]);
    await c.check(["don’t"]);
    expect(c.isKnown("don’t")).toBe(true);
  });
});
