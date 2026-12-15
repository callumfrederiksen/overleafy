/**
 * Per-keystroke work on very large files. Each edit re-indexes the whole
 * file (App.onEdit -> ProjectIndexStore.update), so on a big chapter this
 * runs on every key press. Uses the 5 MB case from generate-edge-cases.py;
 * skipped if it has not been generated.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectIndexStore } from "../../src/latex/project-index";
import { parseLog } from "../../src/latex/logparser";

const here = path.dirname(new URL(import.meta.url).pathname);
const huge = path.join(here, "out", "generated", "huge-5mb", "main.tex");

describe.skipIf(!existsSync(huge))("large-file performance", () => {
  const text = existsSync(huge) ? readFileSync(huge, "utf8") : "";

  it("re-indexes a 5 MB file fast enough to run per keystroke", () => {
    const index = new ProjectIndexStore();
    index.update("main.tex", text);
    const runs = 5;
    const start = performance.now();
    for (let i = 0; i < runs; i++) index.update("main.tex", text + i);
    const perKey = (performance.now() - start) / runs;
    console.log(`index.update on ${(text.length / 1e6).toFixed(1)} MB: ${perKey.toFixed(1)} ms per keystroke`);
    // A frame is 16 ms; anything above that makes typing visibly lag.
    expect(perKey).toBeLessThan(16);
  });

  it("parses a large log quickly", () => {
    const body = Array.from({ length: 20000 }, (_, i) =>
      i % 10 === 0 ? `Overfull \\hbox (1.0pt too wide) in paragraph at lines ${i}--${i}\n[]\\T1/cmr/m/n/10 text\n\n` : `[${i}]\n`,
    ).join("");
    const log = `(./main.tex\n${body})\n`;
    const start = performance.now();
    const diagnostics = parseLog(log, { mainFile: "main.tex" });
    const ms = performance.now() - start;
    console.log(`parseLog on ${(log.length / 1e6).toFixed(2)} MB log: ${ms.toFixed(0)} ms, ${diagnostics.length} diagnostics`);
    expect(diagnostics.length).toBe(2000);
    expect(ms).toBeLessThan(500);
  });
});
