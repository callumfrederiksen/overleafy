#!/usr/bin/env node
// P0 user-journey tests, driven from the keyboard like a real user in the
// session: start screen, new project, add files, rename with references,
// export to Documents and a "USB drive", Latin-1 conversion, a runaway
// compile, Wi-Fi with a wrong password, brightness, delete, shutdown confirm.
//
// Needs Chrome and Docker (the overleafy-tex image compiles for real).
// Run: node tests/ui/p0.mjs   Screenshots go to tests/ui/out/.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = path.join(repo, "tests/ui/out");
mkdirSync(out, { recursive: true });
// Docker Desktop shares /private and /Users with containers; os.tmpdir() on
// macOS is under /var/folders, which it does not.
const base = process.platform === "darwin" ? "/private/tmp" : os.tmpdir();
const dir = mkdtempSync(path.join(base, "overleafy-ui-"));
const home = path.join(dir, "home");

function hasImage(name) {
  try {
    return execFileSync("docker", ["image", "inspect", name], { stdio: "ignore" }) !== undefined;
  } catch {
    return false;
  }
}
const projects = path.join(home, "Overleafy");
const usb = path.join(dir, "media", "STICK");
for (const d of [projects, path.join(home, "Documents"), path.join(home, "Downloads"), usb]) mkdirSync(d, { recursive: true });

// Things a student would have lying around.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNk+M9AEmAiTfmohlENVNMAAFQcAR9XKkVhAAAAAElFTkSuQmCC",
  "base64",
);
writeFileSync(path.join(home, "Downloads", "plot.png"), png);
writeFileSync(path.join(home, "Downloads", "old-notes.tex"), Buffer.from("Caf\xe9 \x93quoted\x94\n", "latin1"));
writeFileSync(path.join(home, "Downloads", "notes.txt"), "not chosen");

const backendPort = 21000 + Math.floor(Math.random() * 9000);
const uiPort = backendPort + 1;
const env = {
  ...process.env,
  HOME: home,
  // The TeX shims run Docker, whose client finds Docker Desktop via the real home.
  DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.homedir(), ".docker"),
  OVERLEAFY_PORT: String(backendPort),
  OVERLEAFY_PROJECTS: projects,
  OVERLEAFY_FAKE_SYSTEM: "1",
  OVERLEAFY_FAKE_DRIVE: usb,
  // A small dictionary of the words these journeys type, standing in for hunspell-en_gb.
  OVERLEAFY_HUNSPELL_DIR: path.join(repo, "tests/ui/fixtures/hunspell"),
  // Canned doi.org answers; anything else behaves as offline.
  OVERLEAFY_LOOKUP_DIR: path.join(repo, "tests/ui/fixtures/lookup"),
  OVERLEAFY_COMPILE_TIMEOUT: "25",
  XDG_CONFIG_HOME: path.join(home, ".config"),
  PATH: `${path.join(repo, "tests/ui/shims")}:${process.env.PATH}`,
  // The full TeX Live image from tests/arch (with biber) when it is built.
  OVERLEAFY_TEX_IMAGE: process.env.OVERLEAFY_TEX_IMAGE ?? (hasImage("overleafy-e2e-full") ? "overleafy-e2e-full" : "overleafy-tex"),
};
const backend = spawn(process.execPath, ["dev-server/server.mjs"], { cwd: repo, env, stdio: ["ignore", "pipe", "inherit"] });
const vite = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
await new Promise((resolve) => backend.stdout.once("data", resolve));
await new Promise((resolve) => vite.stdout.on("data", (d) => String(d).includes("Local") && resolve()));

const results = [];
let page;
async function step(name, fn) {
  // UPTO=n runs only the first n steps (for debugging one journey).
  if (process.env.UPTO && results.length >= Number(process.env.UPTO)) return;
  const started = Date.now();
  await page?.eval("window.__errorsShown?.splice(0)").catch(() => {});
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    const shown = await page?.eval("(window.__errorsShown ?? []).splice(0).join(' | ')").catch(() => "");
    console.log(`FAIL ${name}: ${error.message}${shown ? `\n     on screen: ${shown}` : ""}`);
    await page?.shot(path.join(out, `fail-${results.length}.png`)).catch(() => {});
    // Close whatever was left open, so one failure does not fail every later step.
    for (let i = 0; i < 3; i++) await page?.key("Escape").catch(() => {});
  }
}
const flash = () => page.text(".session-flash");
const status = () => page.text(".compile-status");
const paletteOpen = () => page.eval("!!document.querySelector('.palette')");
async function choose(label) {
  // Filters the open palette by typing, then picks the first match.
  await page.type(label);
  await page.waitFor(
    `[...document.querySelectorAll('.palette-item')].some(li => li.textContent.includes(${JSON.stringify(label)}))`,
    10000,
    `palette item "${label}"`,
  );
  await page.key("Enter");
  await sleep(150);
}
async function waitCompiled(timeout = 90000) {
  await page.waitFor(
    "document.querySelector('.compile-status')?.dataset.state === 'ok'",
    timeout,
    "a successful compile",
  );
}

try {
  page = await launch(`http://127.0.0.1:${uiPort}/`);
  // Every error message the app shows, for failure reports (toasts fade).
  await page.eval(`window.__errorsShown = [];
    new MutationObserver(() => {
      const t = document.querySelector('.toast')?.textContent;
      if (t && window.__errorsShown.at(-1) !== t) window.__errorsShown.push(t);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });`);

  await step("start screen shows the clock, battery and import options", async () => {
    await page.waitFor("document.querySelector('.start')");
    await page.waitFor("document.querySelector('.battery') && !document.querySelector('.battery').hidden");
    const text = await page.text(".start");
    if (!text.includes("Import a folder or .zip")) throw new Error("no import action");
    if (!/\d\d:\d\d/.test(await page.text(".clock"))) throw new Error("no clock");
    if ((await page.eval("document.documentElement.dataset.theme")) !== "light") throw new Error("not light by default");
    await page.shot(path.join(out, "01-start.png"));
  });

  await step("Ctrl+N picks a template, names the project, and it compiles", async () => {
    await page.key("Ctrl+n");
    await page.waitFor("[...document.querySelectorAll('.palette-item')].some(li => li.textContent.includes('Thesis'))", 5000, "template list");
    await page.shot(path.join(out, "02-templates.png"));
    await choose("Article");
    await page.waitFor("document.querySelector('.palette input')?.placeholder.includes('article')", 5000, "name prompt");
    await page.type("Lab report");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.cm-content')");
    await waitCompiled();
    await page.shot(path.join(out, "02-project.png"));
  });

  await step("Ctrl+Shift+I adds an image from Downloads", async () => {
    await page.key("Ctrl+Shift+i");
    await page.waitFor("document.querySelector('.palette-item')");
    await choose("Downloads");
    await page.waitFor("document.querySelector('.palette-heading')?.textContent.includes('Downloads')");
    await page.shot(path.join(out, "03-import-browse.png"));
    await choose("plot.png");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('Added plot.png')");
    await page.key("Escape");
    if (!existsSync(path.join(projects, "Lab report", "plot.png"))) throw new Error("plot.png not copied");
  });

  await step("F2 renames the main file and the project follows", async () => {
    await page.key("F2");
    await page.waitFor("document.querySelector('.palette input')?.value === 'main.tex'");
    await page.eval("document.querySelector('.palette input').select()");
    await page.type("report.tex");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Renamed')");
    const tab = await page.text(".tab[aria-selected=true]");
    if (!tab.includes("report.tex")) throw new Error(`active tab is ${tab}`);
    const settings = JSON.parse(readFileSync(path.join(projects, "Lab report/.overleafy/project.json"), "utf8"));
    if (settings.mainFile !== "report.tex") throw new Error(`main file is ${settings.mainFile}`);
    await waitCompiled();
  });

  await step("renaming a chapter rewrites \\input in the main file", async () => {
    await page.key("Ctrl+n");
    await page.type("chapters/intro.tex");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('intro.tex')");
    await page.type("\\section{Intro}\nHello.\n");
    await page.key("Ctrl+Tab");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('report.tex')");
    await page.key("Ctrl+End");
    await page.type("\n\\input{chapters/intro}\n");
    await page.key("Ctrl+s");
    await sleep(800);
    await page.key("Ctrl+Tab");
    await page.key("F2");
    await page.waitFor("document.querySelector('.palette input')");
    await page.eval("document.querySelector('.palette input').select()");
    await page.type("chapters/01-intro.tex");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('updated 1 reference')", 10000, "references updated");
    await page.key("Ctrl+s");
    await sleep(800);
    const main = readFileSync(path.join(projects, "Lab report/report.tex"), "utf8");
    if (!main.includes("\\input{chapters/01-intro}")) throw new Error("\\input not rewritten");
  });

  await step("Ctrl+E exports the PDF to Documents", async () => {
    await waitCompiled();
    await page.key("Ctrl+e");
    await page.waitFor("document.querySelector('.palette-item')", 60000, "export palette");
    await page.shot(path.join(out, "04-export-places.png"));
    await choose("Documents");
    await page.waitFor("document.querySelector('.palette-heading')?.textContent.includes('Documents')");
    await page.key("Enter"); // "Save Lab report.pdf here"
    await page.waitFor("document.querySelector('.palette input')?.value === 'Lab report.pdf'");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Saved')", 30000, "saved flash");
    const pdf = path.join(home, "Documents", "Lab report.pdf");
    if (!existsSync(pdf) || !readFileSync(pdf).subarray(0, 4).equals(Buffer.from("%PDF"))) throw new Error("no PDF written");
  });

  await step("exporting over a file asks first; Ctrl+Shift+E repeats silently", async () => {
    await page.key("Ctrl+e");
    await page.waitFor("document.querySelector('.palette-heading')?.textContent.includes('Documents')", 10000, "starts in last folder");
    await choose("Lab report.pdf");
    await page.waitFor("document.querySelector('.modal')", 10000, "replace modal");
    await page.shot(path.join(out, "05-replace-modal.png"));
    await page.key("Tab");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Saved')");
    await page.key("Ctrl+Shift+e");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Saved')");
    if (await page.eval("!!document.querySelector('.modal')")) throw new Error("export again asked");
  });

  await step("export to a USB drive says how to eject", async () => {
    await page.key("Ctrl+e");
    await page.waitFor("document.querySelector('.palette-item')");
    await page.key("Backspace"); // up from Documents
    await page.key("Backspace"); // to the places list
    await choose("STICK");
    await page.key("Enter");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('to STICK')", 30000, "saved to STICK");
    if (!existsSync(path.join(usb, "Lab report.pdf"))) throw new Error("not on the stick");
    await page.shot(path.join(out, "06-usb-flash.png"));
  });

  await step("a Latin-1 file is offered conversion, then opens correctly", async () => {
    await page.key("Ctrl+Shift+i");
    await page.waitFor("document.querySelector('.palette-heading')?.textContent.includes('Downloads')");
    await choose("old-notes.tex");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('Added')");
    await page.key("Escape");
    await page.key("Ctrl+p");
    await choose("old-notes.tex");
    await page.waitFor("document.querySelector('.modal')", 10000, "convert modal");
    await page.shot(path.join(out, "07-convert.png"));
    await page.key("Tab");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.cm-content')?.textContent.includes('Café “quoted”')", 10000, "converted text");
  });

  await step("a runaway compile is stopped and explained", async () => {
    await page.key("Ctrl+Tab");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('report.tex')");
    // At the top: after \end{document} TeX never reads it.
    await page.key("Ctrl+Home");
    await page.type("\\def\\loopforever{\\loopforever}\\loopforever\n");
    await page.waitFor("(document.querySelector('.compile-status')?.textContent ?? '').includes('Ctrl+Shift+Enter stops')", 20000, "long-compile hint");
    await page.key("Ctrl+Shift+Enter");
    await page.waitFor("(document.querySelector('.compile-status')?.textContent ?? '') === 'Stopped'", 10000, "stopped");
    await page.key("Ctrl+Enter");
    await page.waitFor("(document.querySelector('.compile-status')?.textContent ?? '').startsWith('Stopped after')", 60000, "timeout");
    if (!(await page.text(".toast"))?.includes("infinite loop")) throw new Error("no explanation");
    await page.shot(path.join(out, "08-timeout.png"));
    // Undo the loop.
    for (let i = 0; i < 3; i++) await page.key("Ctrl+z");
    await page.key("Ctrl+Enter");
  });

  await step("Wi-Fi: wrong password asks again, right one connects", async () => {
    await page.key("Ctrl+k");
    await choose("Wi-Fi: connect");
    await page.waitFor("[...document.querySelectorAll('.palette-item')].some(li => li.textContent.includes('eduroam'))", 15000, "network list");
    await page.shot(path.join(out, "09-wifi.png"));
    await choose("eduroam");
    await page.waitFor("document.querySelector('.palette input[type=password]')", 10000, "password prompt");
    await page.type("wrong");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.toast')?.textContent.includes('Wrong password')", 10000, "wrong password message");
    await page.waitFor("document.querySelector('.palette input[type=password]')", 10000, "asked again");
    await page.type("right");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '') === 'Connected to eduroam'");
  });

  await step("brightness keys confirm the level", async () => {
    await page.key("Ctrl+F12");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '') === 'Brightness 70%'");
  });

  await step("delete asks, removes, and the file stays in history", async () => {
    await page.key("Ctrl+Shift+Delete");
    await choose("old-notes.tex");
    await page.waitFor("document.querySelector('.modal')");
    await page.key("Tab");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Deleted')");
    if (existsSync(path.join(projects, "Lab report/old-notes.tex"))) throw new Error("still there");
    const log = execFileSync("git", ["log", "--all", "--format=%s", "--", "old-notes.tex"], { cwd: path.join(projects, "Lab report"), encoding: "utf8" });
    if (!log.trim()) throw new Error("never committed before delete");
  });

  await step("spelling: a typo is underlined and F7 offers the British fix", async () => {
    await page.key("Ctrl+Tab");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('report.tex')");
    await page.key("Ctrl+Home");
    // Below \begin{document}: the preamble is not checked.
    for (let i = 0; i < 12; i++) await page.key("ArrowDown");
    await page.key("End");
    await page.type("\nThe colur is right.");
    await page.key("ArrowUp");
    await page.waitFor("[...document.querySelectorAll('.cm-misspelt')].map(e => e.textContent).join() === 'colur'", 15000, "only colur underlined");
    await page.key("Ctrl+Home");
    await page.key("F7");
    await page.waitFor("document.querySelector('.palette-heading')?.textContent.includes('colur')", 10000, "spelling palette");
    await page.shot(path.join(out, "12-spelling.png"));
    await choose("colour");
    await page.waitFor("document.querySelector('.cm-content').textContent.includes('The colour is right.')", 5000, "fixed");
    await page.waitFor("!document.querySelector('.cm-misspelt')", 5000, "underline gone");
  });

  await step("find in all files jumps to the match; replace in all files asks first", async () => {
    await page.key("Ctrl+Shift+f");
    await page.waitFor("document.querySelector('.palette input')");
    await page.type("referenced");
    await page.waitFor("[...document.querySelectorAll('.palette-item')].some(li => li.textContent.includes('report.tex:'))", 10000, "result");
    await page.shot(path.join(out, "13-find.png"));
    await page.key("Enter");
    await page.waitFor("getSelection().toString() === 'referenced' || document.querySelector('.cm-selectionBackground')", 5000, "selected");
    await page.key("Ctrl+Shift+h");
    await page.waitFor("document.querySelector('.palette input')");
    await page.eval("document.querySelector('.palette input').select()");
    await page.type("{Intro}");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.palette input')?.placeholder.startsWith('Replace')", 5000, "replacement prompt");
    await page.type("{Opening}");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.modal')?.textContent.includes('Replace')", 10000, "confirm");
    await page.key("Tab");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').startsWith('Replaced')", 10000, "replaced");
    await sleep(800);
    const intro = readFileSync(path.join(projects, "Lab report/chapters/01-intro.tex"), "utf8");
    if (!intro.includes("\\section{Opening}")) throw new Error(`chapter not rewritten: ${intro}`);
  });

  await step("outline jumps to a section; word count totals the document", async () => {
    await page.key("Ctrl+End");
    await page.key("Ctrl+Home");
    await page.key("Ctrl+Shift+o");
    await page.waitFor("[...document.querySelectorAll('.palette-item')].some(li => li.textContent.includes('Introduction'))", 10000, "outline lists the section");
    await page.shot(path.join(out, "14-outline.png"));
    await choose("Introduction");
    await page.waitFor("document.querySelector('.cm-activeLine')?.textContent.includes('\\\\section{Introduction}')", 5000, "jumped to the section");
    await page.key("Ctrl+Shift+c");
    await page.waitFor("/\\d+ words in the document/.test(document.querySelector('.palette-heading')?.textContent ?? '')", 5000, "word count");
    await page.shot(path.join(out, "15-wordcount.png"));
    await page.key("Escape");
  });

  await step("snippets: fig on its own line becomes a figure; Tab fills the fields", async () => {
    // The chapter is no longer \input, so a half-written figure does not
    // break the compile for later steps.
    await page.key("Ctrl+p");
    await choose("01-intro.tex");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('01-intro.tex')");
    await page.key("Ctrl+End");
    await page.type("\nfig");
    await page.waitFor("document.querySelector('.cm-tooltip-autocomplete')?.textContent.includes('Figure with caption')", 5000, "snippet offered");
    await page.shot(path.join(out, "16-snippet.png"));
    await page.key("Enter");
    await page.type("figures/plot.png");
    await page.key("Tab");
    await page.type("Results");
    await page.key("Tab");
    await page.type("results");
    await page.waitFor(
      "(t => t.includes('\\\\includegraphics[width=0.8\\\\linewidth]{figures/plot.png}') && t.includes('\\\\caption{Results}') && t.includes('\\\\label{fig:results}'))(document.querySelector('.cm-content').innerText)",
      5000,
      "fields filled",
    );
  });

  await step("a DOI becomes a cited reference; offline says so plainly", async () => {
    await page.key("Ctrl+p");
    await choose("report.tex");
    await page.waitFor("document.querySelector('.tab[aria-selected=true]')?.textContent.includes('report.tex')");
    // Before \\end{document}, as a writer would.
    await page.key("Ctrl+End");
    for (let i = 0; i < 10 && !(await page.eval("document.querySelector('.cm-activeLine')?.textContent.startsWith('\\\\end{document}')")); i++) {
      await page.key("ArrowUp");
    }
    await page.key("Home");
    await page.type("See \\cite{}\n");
    await page.key("Escape"); // closes the completion list
    await page.key("ArrowLeft");
    await page.key("ArrowLeft");
    await page.key("Ctrl+Shift+b");
    await page.type("https://doi.org/10.1093/comjnl/27.2.97");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('Added knuth1984literate to refs.bib and set up the bibliography')", 10000, "added to refs.bib");
    await page.shot(path.join(out, "17-reference.png"));
    await page.waitFor("document.querySelector('.cm-content').innerText.includes('\\\\cite{knuth1984literate}')", 5000, "cited where the cursor was");
    const bib = readFileSync(path.join(projects, "Lab report/refs.bib"), "utf8");
    if (!bib.includes("@article{knuth1984literate,") || !/journal\s+= \{The Computer Journal\}/.test(bib)) throw new Error(`refs.bib is:\n${bib}`);
    // The bibliography was set up, and the citation resolves in the PDF.
    await page.waitFor("document.querySelector('.cm-content').innerText.includes('\\\\addbibresource{refs.bib}')", 5000, "bibliography set up");
    await waitCompiled();
    const bbl = path.join(projects, "Lab report/.overleafy/build/report.bbl");
    if (!existsSync(bbl) || !readFileSync(bbl, "utf8").includes("Literate Programming")) throw new Error("the reference is not in the compiled bibliography");

    // The same DOI again is not added twice.
    await page.key("Ctrl+Shift+b");
    await page.type("10.1093/comjnl/27.2.97");
    await page.key("Enter");
    await page.waitFor("(document.querySelector('.session-flash')?.textContent ?? '').includes('Already in refs.bib as knuth1984literate')", 10000, "not added twice");

    // No connection: a plain explanation, and nothing written.
    await page.key("Ctrl+Shift+b");
    await page.type("arXiv:1706.03762");
    await page.key("Enter");
    await page.waitFor("document.querySelector('.toast')?.textContent.includes(\"You're offline\")", 10000, "offline message");
    if (readFileSync(path.join(projects, "Lab report/refs.bib"), "utf8") !== bib) throw new Error("refs.bib changed while offline");
  });

  await step("shutdown asks first and Escape cancels", async () => {
    await page.key("Ctrl+k");
    await choose("Shut down");
    await page.waitFor("document.querySelector('.modal')");
    await page.shot(path.join(out, "10-shutdown.png"));
    await page.key("Escape");
    if (await page.eval("!!document.querySelector('.modal')")) throw new Error("modal stayed");
  });

  await step("dark theme: export palette", async () => {
    await page.key("Ctrl+Alt+t");
    await page.key("Ctrl+e");
    await page.waitFor("document.querySelector('.palette-item')");
    await page.shot(path.join(out, "11-dark-export.png"));
    await page.key("Escape");
  });

  await step("no uncaught errors in the page", async () => {
    if (page.consoleErrors.length) throw new Error(page.consoleErrors.join(" | "));
  });
} finally {
  await page?.close();
  backend.kill();
  vite.kill();
  try {
    const ids = execFileSync("docker", ["ps", "-q", "--filter", "label=overleafy-ui-test"], { encoding: "utf8" }).trim();
    if (ids) execFileSync("docker", ["kill", ...ids.split("\n")]);
  } catch {
    // Docker gone; nothing to clean.
  }
  if (!process.env.KEEP) rmSync(dir, { recursive: true, force: true });
  else console.log(`kept ${dir}`);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}
