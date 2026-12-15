import { describe, expect, it } from "vitest";
import { minimalChange } from "./editor";

describe("minimalChange", () => {
  it("replaces only what differs", () => {
    const apply = (a: string, b: string) => {
      const c = minimalChange(a, b);
      return c ? a.slice(0, c.from) + c.insert + a.slice(c.to) : a;
    };
    for (const [a, b] of [["abc", "abc"], ["", "x"], ["x", ""], ["aXc", "aYYc"], ["aaa", "aaaa"], ["head\nbody\n", "head\nnew\nbody\n"]]) {
      expect(apply(a, b), `${a} → ${b}`).toBe(b);
    }
    expect(minimalChange("head\nbody\nend", "head\nbody\n\\printbibliography\nend")).toEqual({ from: 10, to: 10, insert: "\\printbibliography\n" });
    expect(minimalChange("same", "same")).toBeNull();
  });
});
