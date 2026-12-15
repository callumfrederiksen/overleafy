/**
 * Turns the logs from run-projects.sh into the diagnostics Overleafy would
 * show inline, using the app's own parser. Skipped unless OVERLEAFY_E2E_OUT
 * is set, so a plain `npm test` does not need Docker.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseLog } from "../../src/latex/logparser";

const out = process.env.OVERLEAFY_E2E_OUT;

describe.skipIf(!out)("e2e diagnostics", () => {
  it("parses every compiled project's log", () => {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const cases = readFileSync(path.join(here, "cases.tsv"), "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => l.split("\t"))
      .map(([label, , main, , , expectStatus]) => ({ label, main, expectStatus }));

    const all: Record<string, unknown> = {};
    const md: string[] = ["# Diagnostics Overleafy would show", ""];
    for (const { label, main, expectStatus } of cases) {
      const work = path.join(out!, "work", label);
      if (!existsSync(work)) continue;
      const stem = path.basename(main, ".tex");
      const logPath = path.join(work, ".overleafy", "build", `${stem}.log`);
      const stdoutPath = path.join(work, ".overleafy", "build", "latexmk.stdout");
      // Like the Rust core: the log as UTF-8, or latexmk's output if the
      // log is missing or not valid UTF-8.
      let log = "";
      if (existsSync(logPath)) {
        try {
          log = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(logPath));
        } catch {
          log = "";
        }
      }
      const stdout = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "";
      // The Rust core falls back to latexmk's output when there is no log.
      const diagnostics = parseLog(log || stdout, { mainFile: main });
      all[label] = { expect: expectStatus, hasLog: Boolean(log), diagnostics };
      md.push(`## ${label} (expected: ${expectStatus})`, "");
      if (!log) md.push("_No TeX log; parsed latexmk output instead._", "");
      if (!diagnostics.length) md.push("_No diagnostics._", "");
      for (const d of diagnostics) {
        md.push(`- **${d.severity}** \`${d.file}:${d.line}\` ${d.message}${d.hint ? ` — _${d.hint}_` : ""}`);
      }
      md.push("");
    }
    writeFileSync(path.join(out!, "diagnostics.json"), JSON.stringify(all, null, 2));
    writeFileSync(path.join(out!, "diagnostics.md"), md.join("\n"));
    expect(Object.keys(all).length).toBeGreaterThan(0);
  });
});
