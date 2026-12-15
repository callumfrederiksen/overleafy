#!/usr/bin/env node
/**
 * File-level and Git edge cases against the dev backend (dev-server), the
 * HTTP twin of the Rust core. Run inside the Arch image so compiles are real:
 *
 *   docker run --rm --platform linux/amd64 -v "$PWD:/repo:ro" overleafy-e2e \
 *     node /repo/tests/e2e/dev-backend.mjs
 *
 * Each check states the behaviour a user needs. A FAIL is a bug (or, where
 * noted, a difference from the Rust core). Prints a table; exits 0 always,
 * since this is a bug finder, not a gate.
 */
import { spawn, execFileSync } from "node:child_process";
import { promises as fs, mkdtempSync, writeFileSync, symlinkSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = mkdtempSync(path.join(os.tmpdir(), "overleafy-dev-"));
const projects = path.join(scratch, "projects");
mkdirSync(projects);
const port = 5300 + Math.floor(Math.random() * 500);
const server = spawn(process.execPath, [path.join(repo, "dev-server", "server.mjs")], {
  env: { ...process.env, OVERLEAFY_PORT: String(port), OVERLEAFY_PROJECTS: projects, XDG_CONFIG_HOME: path.join(scratch, "config") },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

async function call(method, body = {}, timeoutMs = 30000) {
  const res = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const results = [];
async function check(name, fn) {
  const started = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, note: note ?? "", ms: Date.now() - started });
  } catch (error) {
    results.push({ name, ok: false, note: String(error.message ?? error).split("\n")[0].slice(0, 160), ms: Date.now() - started });
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
async function rejects(promise, message) {
  try {
    await promise;
  } catch {
    return;
  }
  throw new Error(message);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

for (let i = 0; i < 50; i++) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/x`, { method: "POST" });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---------- projects ----------
let root;
await check("create a project", async () => {
  const p = await call("createProject", { name: "thesis" });
  root = p.root;
  assert(p.mainFile === "main.tex", `main file ${p.mainFile}`);
});
await check("create a project with a Unicode name (Rust core allows it)", async () => {
  await call("createProject", { name: "Résumé Ü" });
  await call("openProject", { root });
});
await check("refuse a project name that escapes the folder", () => rejects(call("createProject", { name: "../evil" }), "accepted ../evil"));

// ---------- paths ----------
await check("refuse ../ paths", () => rejects(call("readFile", { path: "../../../etc/passwd" }), "read outside the project"));
await check("refuse absolute paths", () => rejects(call("readFile", { path: "/etc/passwd" }), "read /etc/passwd"));
await check("do not follow a symlink out of the project", async () => {
  symlinkSync("/etc/hostname", path.join(root, "notes.tex"));
  let text = null;
  try {
    text = await call("readFile", { path: "notes.tex" });
  } catch {
    return "refused";
  }
  throw new Error(`read /etc/hostname through notes.tex -> ${JSON.stringify(String(text).trim())}`);
});
await check("refuse writes into .git (hooks run on the next commit)", () =>
  rejects(call("writeFile", { path: ".git/hooks/post-commit", content: "#!/bin/sh\ntouch /tmp/pwned\n" }), "wrote .git/hooks/post-commit"),
);
await check("write a new file in new nested folders with spaces and Unicode", async () => {
  const rel = "chapters/sub dir/naïve café.tex";
  await call("writeFile", { path: rel, content: "\\section{Café}\n" });
  const files = await call("listFiles");
  assert(files.includes(rel), "not listed");
  assert((await call("readFile", { path: rel })) === "\\section{Café}\n", "content differs");
});
await check("writing over a folder fails with a clear message", async () => {
  mkdirSync(path.join(root, "figures"), { recursive: true });
  try {
    await call("writeFile", { path: "figures", content: "x" });
  } catch (e) {
    return `error: ${e.message}`;
  }
  throw new Error("succeeded");
});
await check("no leftover .overleafy-tmp files after writes", async () => {
  const files = await call("listFiles");
  const tmp = files.filter((f) => f.includes(".overleafy-tmp"));
  assert(!tmp.length, `left ${tmp.join(", ")}`);
});

// ---------- encodings ----------
await check("Latin-1 file round-trips byte for byte (open, save)", async () => {
  const bytes = Buffer.from("Caf\xe9 na\xefve\n", "latin1");
  writeFileSync(path.join(root, "latin1.tex"), bytes);
  const text = await call("readFile", { path: "latin1.tex" });
  await call("writeFile", { path: "latin1.tex", content: text });
  const after = readFileSync(path.join(root, "latin1.tex"));
  assert(after.equals(bytes), `bytes changed: ${bytes.toString("hex")} -> ${after.toString("hex")}; read as ${JSON.stringify(text)}`);
});
await check("a binary file named .tex is refused, not opened as text", async () => {
  writeFileSync(path.join(root, "photo.tex"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff, 0xfe, 0x00, 0x10]));
  let text;
  try {
    text = await call("readFile", { path: "photo.tex" });
  } catch {
    return "refused";
  }
  throw new Error(`opened as ${JSON.stringify(text).slice(0, 40)}`);
});
await check("a BOM survives a round trip", async () => {
  const bytes = Buffer.from("\ufeff\\documentclass{article}\n", "utf8");
  writeFileSync(path.join(root, "bom.tex"), bytes);
  await call("writeFile", { path: "bom.tex", content: await call("readFile", { path: "bom.tex" }) });
  assert(readFileSync(path.join(root, "bom.tex")).equals(bytes), "BOM lost");
});
await check("CRLF line endings survive a round trip (backend only; the editor joins lines with \\n)", async () => {
  const bytes = Buffer.from("a\r\nb\r\n");
  writeFileSync(path.join(root, "crlf.tex"), bytes);
  await call("writeFile", { path: "crlf.tex", content: await call("readFile", { path: "crlf.tex" }) });
  assert(readFileSync(path.join(root, "crlf.tex")).equals(bytes), "endings changed");
});
await check("a 5 MB file reads and writes in under a second each", async () => {
  const big = "word ".repeat(1024 * 1024);
  let t = Date.now();
  await call("writeFile", { path: "big.tex", content: big });
  const w = Date.now() - t;
  t = Date.now();
  const back = await call("readFile", { path: "big.tex" });
  const r = Date.now() - t;
  assert(back.length === big.length, "length differs");
  assert(w < 1000 && r < 1000, `write ${w} ms, read ${r} ms`);
  return `write ${w} ms, read ${r} ms`;
});

// ---------- git ----------
await check("commit, log and show a Unicode file name readably", async () => {
  await call("writeFile", { path: "figures/résumé-ü.tex", content: "x\n" });
  const commit = await call("gitCommit", { message: "Add résumé" });
  assert(commit, "nothing committed");
  const diff = await call("gitShow", { hash: commit.hash });
  const header = diff.split("\n").find((l) => l.startsWith("diff --git") && /sum/.test(l)) ?? "";
  assert(header.includes("résumé-ü.tex"), `history shows ${header}`);
});
await check("restore an old version and undo the restore", async () => {
  await call("writeFile", { path: "main.tex", content: "version one\n" });
  const one = await call("gitCommit", { message: "One" });
  await call("writeFile", { path: "main.tex", content: "version two\n" });
  await call("gitCommit", { message: "Two" });
  await call("gitRestore", { hash: one.hash });
  assert((await call("readFile", { path: "main.tex" })) === "version one\n", "restore failed");
  const log = await call("gitLog", { limit: 5 });
  await call("gitRestore", { hash: log[1].hash });
  assert((await call("readFile", { path: "main.tex" })) === "version two\n", "undo failed");
});
await check("restore keeps an untracked new file (no silent deletion)", async () => {
  const log = await call("gitLog", { limit: 50 });
  await call("writeFile", { path: "brand-new.tex", content: "unsaved idea\n" });
  await call("gitRestore", { hash: log[log.length - 1].hash });
  const files = await call("listFiles");
  // Restore saves first, so the file is in history; but is it still on disk?
  return files.includes("brand-new.tex") ? "kept" : "removed from disk (recoverable from history)";
});
await check("push with no remote gives a plain-English error", async () => {
  try {
    await call("gitPush");
  } catch (e) {
    assert(!/fatal:/.test(e.message), `raw git error: ${e.message}`);
    return e.message;
  }
  throw new Error("push succeeded with no remote");
});

// ---------- opening folders ----------
await check("opening a subfolder of an existing repo does not create a nested repo", async () => {
  const outer = path.join(scratch, "phd");
  mkdirSync(path.join(outer, "thesis"), { recursive: true });
  git(outer, "init", "-q");
  writeFileSync(path.join(outer, "thesis", "main.tex"), "\\documentclass{article}\\begin{document}x\\end{document}\n");
  await call("openProject", { root: path.join(outer, "thesis") });
  const nested = await fs.stat(path.join(outer, "thesis", ".git")).then(() => true, () => false);
  assert(!nested, "created thesis/.git inside the existing phd repo");
});
await check("opening a folder with no .tex files says so", async () => {
  const empty = path.join(scratch, "empty");
  mkdirSync(empty);
  const p = await call("openProject", { root: empty });
  const exists = await fs.stat(path.join(empty, p.mainFile)).then(() => true, () => false);
  assert(exists, `main file ${p.mainFile} does not exist`);
});
await check("opening a big folder by mistake (20k files) stays quick", async () => {
  const big = path.join(scratch, "home-like");
  for (let d = 0; d < 200; d++) {
    const dir = path.join(big, `dir${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 100; f++) writeFileSync(path.join(dir, `f${f}.txt`), "x");
  }
  const t = Date.now();
  await call("openProject", { root: big }, 120000);
  const ms = Date.now() - t;
  assert(ms < 3000, `${ms} ms (git init + add -A + commit of every file)`);
  return `${ms} ms`;
});
await check("a main file deleted behind the app's back gives a clear compile message", async () => {
  await call("openProject", { root });
  await call("writeFile", { path: "main.tex", content: "\\documentclass{article}\\begin{document}Hi\\end{document}\n" });
  const ok = await call("compile", { mainFile: "main.tex" }, 120000);
  assert(ok.status === "ok", `first compile ${ok.status}`);
  await fs.rm(path.join(root, "main.tex"));
  const r = await call("compile", { mainFile: "main.tex" }, 120000);
  assert(r.status === "error", `status ${r.status}`);
  const said = r.log.split("\n").filter((l) => /^!|main\.tex/.test(l)).slice(0, 2).join(" | ");
  assert(/main\.tex/.test(said) && /(not (exist|found)|can't find)/i.test(said), `log says: ${said || r.log.slice(-200)}`);
  return `status ${r.status}, hasPdf ${r.hasPdf} (stale PDF still shown)`;
});
await check("a compile that loops forever is stopped with a message", async () => {
  await call("writeFile", { path: "loop.tex", content: "\\documentclass{article}\\begin{document}\\def\\a{\\a}\\a\\end{document}\n" });
  try {
    const r = await call("compile", { mainFile: "loop.tex" }, 90000);
    return `status ${r.status}`;
  } catch (e) {
    throw new Error(`no result after 90 s (${e.name}); latexmk still running`);
  }
});
await check("a newer compile cancels the older one", async () => {
  await call("writeFile", { path: "main.tex", content: "\\documentclass{article}\\begin{document}Hi\\end{document}\n" });
  const first = call("compile", { mainFile: "loop.tex" }, 60000);
  await new Promise((r) => setTimeout(r, 1500));
  const second = await call("compile", { mainFile: "main.tex" }, 60000);
  const a = await first;
  assert(a.status === "cancelled" && second.status === "ok", `first ${a.status}, second ${second.status}`);
});

server.kill("SIGINT");
const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(width)}  ${String(r.ms).padStart(6)} ms  ${r.note}`);
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
if (/Error/.test(serverLog)) console.log("\nserver log:\n" + serverLog.slice(-1500));
process.exit(0);
