import { describe, expect, it } from "vitest";
import { relativeTime, renderPatch } from "./history";

describe("renderPatch", () => {
  it("classifies diff lines and drops headers", () => {
    const patch = [
      "diff --git a/main.tex b/main.tex",
      "index 1111111..2222222 100644",
      "--- a/main.tex",
      "+++ b/main.tex",
      "@@ -1,2 +1,2 @@ \\documentclass{article}",
      " \\begin{document}",
      "-Hello",
      "+Hello, world",
    ].join("\n");
    expect(renderPatch(patch).map((d) => [d.className, d.textContent])).toEqual([
      ["file", "main.tex"],
      ["hunk", "@@ -1,2 +1,2 @@"],
      ["ctx", " \\begin{document}"],
      ["del", "-Hello"],
      ["add", "+Hello, world"],
    ]);
  });
});

describe("relativeTime", () => {
  it("rounds to a readable unit", () => {
    const now = 1_000_000_000_000;
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 h ago");
  });
});
