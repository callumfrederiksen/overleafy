#!/usr/bin/env node
/**
 * Overleafy dev backend: implements the Backend contract (src/backend/api.ts)
 * over HTTP so the UI can run in a plain browser. The desktop app uses the
 * Rust core in src-tauri instead; both must behave the same.
 *
 * Usage: node dev-server/server.mjs [project-folder]
 * Env:   OVERLEAFY_PORT (default 5174), OVERLEAFY_PROJECTS (default ~/Overleafy)
 *
 * No dependencies beyond Node itself. Listens on 127.0.0.1 only.
 */
import { spawn, execFile } from "node:child_process";
import { createServer } from "node:http";
import { promises as fs, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.OVERLEAFY_PORT ?? 5174);
const PROJECTS_DIR = process.env.OVERLEAFY_PROJECTS ?? path.join(os.homedir(), "Overleafy");
const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "overleafy");
const RECENT_FILE = path.join(CONFIG_DIR, "recent.json");
const TEMPLATE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates", "article", "main.tex");

/** Folders never shown as project files. */
const HIDDEN = new Set([".git", ".overleafy", "node_modules"]);
/** Where the engine writes output, and where the last good PDF is kept. */
const BUILD_DIR = ".overleafy/build";
const VIEW_DIR = ".overleafy/view";

const state = {
  root: null,
  mainFile: "main.tex",
  /** The running compile, so a new one can cancel it. */
  compile: null,
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireRoot() {
  if (!state.root) throw new HttpError(409, "No project is open");
  return state.root;
}

/** Resolves a project-relative path, refusing anything outside the project. */
function resolveInProject(rel) {
  const root = requireRoot();
  if (typeof rel !== "string" || rel === "") throw new HttpError(400, "Missing path");
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new HttpError(400, `Path escapes the project: ${rel}`);
  return abs;
}

function run(cmd, args, { cwd, env, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, error }),
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

async function git(args, opts = {}) {
  const result = await run("git", args, { cwd: requireRoot(), ...opts });
  if (result.code !== 0 && !opts.allowFail) {
    throw new HttpError(500, (result.stderr || result.stdout || String(result.error)).trim());
  }
  return result;
}

// ---------- projects ----------

async function readRecent() {
  try {
    return JSON.parse(await fs.readFile(RECENT_FILE, "utf8"));
  } catch {
    return [];
  }
}

async function remember(root, name) {
  const recent = (await readRecent()).filter((p) => p.root !== root);
  recent.unshift({ root, name, openedAt: Date.now() });
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(RECENT_FILE, JSON.stringify(recent.slice(0, 20), null, 2));
}

async function listProjects() {
  const recent = (await readRecent()).filter((p) => existsSync(p.root));
  const known = new Set(recent.map((p) => p.root));
  const found = [];
  try {
    for (const entry of await fs.readdir(PROJECTS_DIR, { withFileTypes: true })) {
      const root = path.join(PROJECTS_DIR, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".") && !known.has(root)) {
        found.push({ root, name: entry.name });
      }
    }
  } catch {
    // No projects folder yet.
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return [...recent, ...found];
}

async function walk(dir, base = "") {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (HIDDEN.has(entry.name) || entry.name === ".DS_Store") continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(path.join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

async function listFiles() {
  return (await walk(requireRoot())).sort((a, b) => a.localeCompare(b));
}

async function detectMainFile(root, files) {
  if (files.includes("main.tex")) return "main.tex";
  for (const file of files.filter((f) => f.endsWith(".tex"))) {
    const text = await fs.readFile(path.join(root, file), "utf8");
    if (/^\s*\\documentclass/m.test(text)) return file;
  }
  return files.find((f) => f.endsWith(".tex")) ?? "main.tex";
}

/** Every project is a Git repo whose build output is ignored. */
async function ensureRepo(root) {
  const ignore = path.join(root, ".gitignore");
  const current = existsSync(ignore) ? await fs.readFile(ignore, "utf8") : "";
  if (!current.split(/\r?\n/).includes(".overleafy/")) {
    await fs.writeFile(ignore, current + (current && !current.endsWith("\n") ? "\n" : "") + ".overleafy/\n");
  }
  if (!existsSync(path.join(root, ".git"))) {
    await run("git", ["init", "-q", "-b", "main"], { cwd: root });
    await run("git", ["add", "-A"], { cwd: root });
    await run("git", [...identityArgs(), "commit", "-q", "-m", "Start project"], { cwd: root });
  }
}

/** Falls back to a local identity so commits work before Git is configured. */
let identityChecked = null;
function identityArgs() {
  return identityChecked ?? [];
}
async function checkIdentity(root) {
  const name = await run("git", ["config", "user.name"], { cwd: root });
  const email = await run("git", ["config", "user.email"], { cwd: root });
  identityChecked =
    name.stdout.trim() && email.stdout.trim() ? [] : ["-c", "user.name=Overleafy", "-c", "user.email=overleafy@localhost"];
}

async function openProject({ root }) {
  const abs = path.resolve(String(root).replace(/^~(?=$|\/)/, os.homedir()));
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) throw new HttpError(404, `Not a folder: ${abs}`);
  await checkIdentity(abs);
  await ensureRepo(abs);
  state.root = abs;
  const files = await listFiles();
  state.mainFile = await detectMainFile(abs, files);
  const name = path.basename(abs);
  await remember(abs, name);
  return { root: abs, name, mainFile: state.mainFile, files };
}

async function createProject({ name }) {
  const clean = String(name ?? "").trim();
  if (!/^[\w][\w .-]*$/.test(clean)) throw new HttpError(400, "Use letters, numbers, spaces, dots and dashes");
  const root = path.join(PROJECTS_DIR, clean);
  if (existsSync(root)) throw new HttpError(409, `${root} already exists`);
  await fs.mkdir(root, { recursive: true });
  const template = await fs.readFile(TEMPLATE, "utf8");
  await fs.writeFile(path.join(root, "main.tex"), template.replace("{{title}}", clean));
  return openProject({ root });
}

// ---------- files ----------

async function readFile({ path: rel }) {
  return fs.readFile(resolveInProject(rel), "utf8");
}

async function writeFile({ path: rel, content }) {
  const abs = resolveInProject(rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  // Write then rename, so a compile never reads a half-written file.
  const tmp = `${abs}.overleafy-tmp`;
  await fs.writeFile(tmp, String(content));
  await fs.rename(tmp, abs);
  return null;
}

// ---------- compile ----------

function stem(file) {
  return path.basename(file).replace(/\.tex$/, "");
}

function cancelCompile() {
  const running = state.compile;
  if (!running) return;
  running.cancelled = true;
  try {
    // Kill the whole process group: latexmk spawns the engine and biber.
    process.kill(-running.child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function compile({ mainFile }) {
  const root = requireRoot();
  const main = mainFile || state.mainFile;
  resolveInProject(main);
  cancelCompile();

  const buildDir = path.join(root, BUILD_DIR);
  const viewDir = path.join(root, VIEW_DIR);
  await fs.mkdir(buildDir, { recursive: true });
  await fs.mkdir(viewDir, { recursive: true });

  const started = Date.now();
  const args = ["-pdf", "-synctex=1", "-interaction=nonstopmode", "-file-line-error", `-outdir=${BUILD_DIR}`, main];

  const job = { cancelled: false, child: null };
  const exit = await new Promise((resolve) => {
    let child;
    try {
      child = spawn("latexmk", args, {
        cwd: root,
        detached: true,
        env: { ...process.env, max_print_line: "10000", error_line: "254", half_error_line: "238" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: -1, error });
      return;
    }
    job.child = child;
    state.compile = job;
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (error) => resolve({ code: -1, error, output }));
    child.on("close", (code) => resolve({ code, output }));
  });
  if (state.compile === job) state.compile = null;

  const durationMs = Date.now() - started;
  if (job.cancelled) return { status: "cancelled", log: "", durationMs, hasPdf: false };
  if (exit.error?.code === "ENOENT") {
    return {
      status: "error",
      log: "! latexmk was not found. Install TeX Live: sudo pacman -S texlive-basic texlive-latex texlive-binextra\n",
      durationMs,
      hasPdf: existsSync(path.join(viewDir, `${stem(main)}.pdf`)),
    };
  }

  const name = stem(main);
  const log = await fs.readFile(path.join(buildDir, `${name}.log`), "utf8").catch(() => exit.output ?? "");
  const pdf = path.join(buildDir, `${name}.pdf`);
  const fresh = existsSync(pdf) && (await fs.stat(pdf)).mtimeMs >= started - 1000;
  if (fresh) {
    // Keep a stable copy for the viewer and SyncTeX, so the next compile
    // can overwrite build/ while the UI is still reading this one.
    await fs.copyFile(pdf, path.join(viewDir, `${name}.pdf`));
    const synctex = path.join(buildDir, `${name}.synctex.gz`);
    if (existsSync(synctex)) await fs.copyFile(synctex, path.join(viewDir, `${name}.synctex.gz`));
  }
  return {
    status: exit.code === 0 ? "ok" : "error",
    log,
    durationMs,
    hasPdf: existsSync(path.join(viewDir, `${name}.pdf`)),
  };
}

function viewPdfPath() {
  return path.join(requireRoot(), VIEW_DIR, `${stem(state.mainFile)}.pdf`);
}

// ---------- SyncTeX ----------

function parseRecords(stdout) {
  const records = [];
  let current = null;
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\w+):(.*)$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "Output" || key === "Input" && current?.Input !== undefined) {
      current = {};
      records.push(current);
    }
    if (!current) {
      current = {};
      records.push(current);
    }
    current[key] = value;
  }
  return records;
}

async function syncForward({ file, line, column }) {
  const root = requireRoot();
  const pdf = viewPdfPath();
  if (!existsSync(pdf)) return [];
  const result = await run("synctex", ["view", "-i", `${line}:${column ?? 0}:${file}`, "-o", pdf], { cwd: root });
  if (result.code !== 0) return [];
  return parseRecords(result.stdout)
    .filter((r) => r.Page !== undefined && r.h !== undefined)
    .map((r) => {
      const height = Number(r.H);
      return { page: Number(r.Page), x: Number(r.h), y: Number(r.v) - height, width: Number(r.W), height };
    })
    .filter((b) => b.width > 0 || b.height > 0);
}

async function syncInverse({ page, x, y }) {
  const root = requireRoot();
  const pdf = viewPdfPath();
  if (!existsSync(pdf)) return null;
  const result = await run("synctex", ["edit", "-o", `${page}:${x}:${y}:${pdf}`], { cwd: root });
  if (result.code !== 0) return null;
  const record = parseRecords(result.stdout).find((r) => r.Input);
  if (!record) return null;
  let file = path.normalize(record.Input);
  if (path.isAbsolute(file)) file = path.relative(root, file);
  return { file: file.split(path.sep).join("/"), line: Number(record.Line) };
}

// ---------- Git ----------

async function gitStatus() {
  const { stdout } = await git(["status", "--porcelain=v2", "--branch"]);
  const status = { branch: "main", changes: 0, hasRemote: false, ahead: 0, behind: 0 };
  for (const line of stdout.split("\n")) {
    if (line.startsWith("# branch.head ")) status.branch = line.slice(14);
    else if (line.startsWith("# branch.upstream ")) status.hasRemote = true;
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) [status.ahead, status.behind] = [Number(m[1]), Number(m[2])];
    } else if (line && !line.startsWith("#")) status.changes++;
  }
  if (!status.hasRemote) {
    status.hasRemote = (await git(["remote"], { allowFail: true })).stdout.trim() !== "";
  }
  return status;
}

const LOG_FORMAT = "%H%x1f%h%x1f%s%x1f%an%x1f%ct";
function parseCommit(line) {
  const [hash, shortHash, subject, author, time] = line.split("\x1f");
  return { hash, shortHash, subject, author, time: Number(time) * 1000 };
}

async function gitLog({ limit }) {
  const { stdout } = await git(["log", `-n${Number(limit) || 100}`, `--format=${LOG_FORMAT}`], { allowFail: true });
  return stdout.split("\n").filter(Boolean).map(parseCommit);
}

async function gitShow({ hash }) {
  if (!/^[0-9a-f]{4,64}$/i.test(String(hash))) throw new HttpError(400, "Bad commit hash");
  const { stdout } = await git(["show", "--format=", "--patch", "--no-color", "--find-renames", String(hash)]);
  return stdout;
}

async function headCommit() {
  const { stdout } = await git(["log", "-n1", `--format=${LOG_FORMAT}`]);
  return parseCommit(stdout.trim());
}

async function gitCommit({ message }) {
  const text = String(message ?? "").trim() || "Save";
  await git(["add", "-A"]);
  const staged = await git(["diff", "--cached", "--quiet"], { allowFail: true });
  if (staged.code === 0) return null;
  await git([...identityArgs(), "commit", "-q", "-m", text]);
  return headCommit();
}

async function gitRestore({ hash }) {
  if (!/^[0-9a-f]{4,64}$/i.test(String(hash))) throw new HttpError(400, "Bad commit hash");
  const target = parseCommit((await git(["log", "-n1", `--format=${LOG_FORMAT}`, String(hash)])).stdout.trim());
  // Save anything uncommitted first, so a restore can always be undone.
  await gitCommit({ message: "Save before restore" });
  await git(["read-tree", "-u", "--reset", target.hash]);
  return gitCommit({ message: `Restore version ${target.shortHash}: ${target.subject}` });
}

async function gitPush() {
  const { stdout, stderr } = await git(["push"]);
  return (stdout + stderr).trim() || "Pushed";
}

async function gitPull() {
  const { stdout, stderr } = await git(["pull", "--ff-only"]);
  return (stdout + stderr).trim() || "Up to date";
}

// ---------- HTTP ----------

async function startupProject() {
  return state.root;
}

const methods = {
  startupProject,
  listProjects,
  openProject,
  createProject,
  listFiles,
  readFile,
  writeFile,
  compile,
  syncForward,
  syncInverse,
  gitStatus,
  gitLog,
  gitShow,
  gitCommit,
  gitRestore,
  gitPush,
  gitPull,
};

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/api/pdf") {
      const pdf = viewPdfPath();
      if (!existsSync(pdf)) throw new HttpError(404, "No PDF yet");
      send(res, 200, await fs.readFile(pdf), "application/pdf");
      return;
    }
    const name = url.pathname.replace(/^\/api\//, "");
    const handler = Object.hasOwn(methods, name) ? methods[name] : undefined;
    if (req.method !== "POST" || !handler) throw new HttpError(404, `Unknown method ${url.pathname}`);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    send(res, 200, (await handler(body)) ?? null);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    send(res, status, { error: error.message ?? String(error) });
  }
});

server.listen(PORT, "127.0.0.1", async () => {
  console.log(`Overleafy dev backend on http://127.0.0.1:${PORT}`);
  const initial = process.argv[2];
  if (initial) {
    const project = await openProject({ root: initial });
    console.log(`Opened ${project.root} (main file ${project.mainFile})`);
  }
});

process.on("SIGINT", () => {
  cancelCompile();
  process.exit(0);
});
