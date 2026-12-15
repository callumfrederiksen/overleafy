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
import { createHash } from "node:crypto";
import { promises as fs, existsSync, realpathSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
  settings: { mainFile: "main.tex", engine: "auto", shellEscape: false },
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
  const first = path.relative(root, abs).split(path.sep)[0];
  if (first === ".git" || first === ".overleafy") throw new HttpError(400, `${rel} is not part of the project's files`);
  // A symlink inside the project must not lead outside it.
  let existing = abs;
  while (!existsSync(existing) && existing !== root) existing = path.dirname(existing);
  try {
    const real = realpathSync(existing);
    const realRoot = realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new HttpError(400, `${rel} points outside the project`);
  } catch (error) {
    if (error instanceof HttpError) throw error;
  }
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
  const result = await run("git", ["-c", "core.quotepath=false", ...args], {
    cwd: requireRoot(),
    ...opts,
    env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new", ...opts.env },
  });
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

function magicRoot(text) {
  for (const line of text.split(/\r?\n/).slice(0, 20)) {
    const m = /^\s*%\s*!TeX\s+root\s*=\s*(.+?)\s*$/i.exec(line);
    if (m) return m[1];
  }
  return null;
}

async function readLossy(file) {
  return (await fs.readFile(file)).toString("latin1");
}

/** Same rules as detect_main_file in src-tauri/src/project.rs. */
async function detectMainFile(root, files) {
  const tex = files.filter((f) => f.endsWith(".tex"));
  let best = null;
  const pointed = [];
  for (const file of tex) {
    const text = await readLossy(path.join(root, file)).catch(() => null);
    if (text === null) continue;
    const target = magicRoot(text);
    if (target) pointed.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), target)));
    const code = text.split(/\r?\n/).map((l) => l.split("%")[0]);
    if (!code.some((l) => l.includes("\\documentclass"))) continue;
    let score = 0;
    if (code.some((l) => l.includes("\\begin{document}"))) score += 8;
    if (!file.includes("/")) score += 4;
    const stem = path.posix.basename(file, ".tex");
    if (["main", "thesis", "paper", "report", "article", "manuscript", "dissertation", "document"].includes(stem)) score += 3;
    if (!best || score > best.score) best = { score, file };
  }
  const target = pointed.find((p) => files.includes(p));
  if (target) return target;
  return best?.file ?? tex[0] ?? "main.tex";
}

const ENGINES = ["auto", "pdflatex", "xelatex", "lualatex"];

async function loadSettings(root, files) {
  let saved = {};
  try {
    saved = JSON.parse(await fs.readFile(path.join(root, ".overleafy", "project.json"), "utf8"));
  } catch {
    // None yet.
  }
  const settings = { mainFile: "", engine: "auto", shellEscape: false, ...saved };
  if (!files.includes(settings.mainFile)) settings.mainFile = await detectMainFile(root, files);
  if (!ENGINES.includes(settings.engine)) settings.engine = "auto";
  return settings;
}

async function saveSettings(root, settings) {
  await fs.mkdir(path.join(root, ".overleafy"), { recursive: true });
  await fs.writeFile(path.join(root, ".overleafy", "project.json"), JSON.stringify(settings, null, 2));
}

async function setProjectSettings({ settings }) {
  const root = requireRoot();
  resolveInProject(settings.mainFile);
  if (!ENGINES.includes(settings.engine)) throw new HttpError(400, `Unknown engine ${settings.engine}`);
  const clean = { mainFile: settings.mainFile, engine: settings.engine, shellEscape: Boolean(settings.shellEscape) };
  await saveSettings(root, clean);
  state.settings = clean;
  state.mainFile = clean.mainFile;
  return clean;
}

/** Every project is a Git repo whose build output is ignored. */
async function ensureRepo(root) {
  const ignore = path.join(root, ".gitignore");
  const current = existsSync(ignore) ? await fs.readFile(ignore, "utf8") : "";
  if (!current.split(/\r?\n/).includes(".overleafy/")) {
    await fs.writeFile(ignore, current + (current && !current.endsWith("\n") ? "\n" : "") + ".overleafy/\n");
  }
  if (!existsSync(path.join(root, ".git"))) {
    // Inside an existing repo: use it, limited to this folder.
    const inside = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root });
    if (inside.code === 0 && inside.stdout.trim() === "true") return;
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

function expandTilde(p) {
  return path.resolve(String(p).replace(/^~(?=$|\/)/, os.homedir()));
}

async function openProject({ root }) {
  const abs = expandTilde(root);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) throw new HttpError(404, `Not a folder: ${abs}`);
  if (abs === "/" || abs === os.homedir()) throw new HttpError(400, "Choose a project folder, not your whole home folder");
  await checkIdentity(abs);
  // A folder with no LaTeX yet gets the starter document.
  if (!(await walk(abs)).some((f) => f.endsWith(".tex"))) {
    const template = await fs.readFile(TEMPLATE, "utf8");
    await fs.writeFile(path.join(abs, "main.tex"), template.replace("{{title}}", path.basename(abs)));
  }
  await ensureRepo(abs);
  cancelCompile();
  state.root = abs;
  const files = await listFiles();
  state.settings = await loadSettings(abs, files);
  state.mainFile = state.settings.mainFile;
  const name = path.basename(abs);
  await remember(abs, name);
  return { root: abs, name, mainFile: state.mainFile, files, settings: state.settings };
}

function uniquePath(dir, name) {
  let candidate = path.join(dir, name);
  if (!existsSync(candidate)) return candidate;
  const dot = name.lastIndexOf(".");
  const [stemPart, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 2; ; n++) {
    candidate = path.join(dir, `${stemPart} (${n})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
}

function projectNameFor(source) {
  let last = String(source).replace(/\/+$/, "").split(/[/:]/).pop() ?? "project";
  last = last.replace(/\.(tar\.gz|tar\.xz|tar\.bz2|tar\.zst|tgz|tar|zip|git)$/i, "");
  const clean = last.replace(/[^\p{L}\p{N} _.-]/gu, "-").replace(/^[.\- ]+|[.\- ]+$/g, "");
  return clean || "project";
}

const ARCHIVE = /\.(zip|tar|tar\.gz|tgz|tar\.xz|tar\.bz2|tar\.zst)$/i;

async function extractArchive(archive, dest) {
  await fs.mkdir(dest, { recursive: true });
  const result = await run(process.platform === "darwin" ? "tar" : "bsdtar", ["-xf", archive, "-C", dest]);
  if (result.code !== 0) throw new HttpError(400, `Could not unpack ${archive}: ${result.stderr.trim()}`);
  await fs.rm(path.join(dest, "__MACOSX"), { recursive: true, force: true });
  const entries = (await fs.readdir(dest, { withFileTypes: true })).filter((e) => e.name !== ".DS_Store");
  if (entries.length === 1 && entries[0].isDirectory()) {
    const lifted = `${dest}.overleafy-lift`;
    await fs.rename(path.join(dest, entries[0].name), lifted);
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rename(lifted, dest);
  }
}

async function importProject({ source }) {
  const abs = expandTilde(source);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat) throw new HttpError(404, `${abs} does not exist`);
  await fs.mkdir(PROJECTS_DIR, { recursive: true });
  const dest = uniquePath(PROJECTS_DIR, projectNameFor(abs));
  if (stat.isDirectory()) {
    if (abs.startsWith(path.resolve(PROJECTS_DIR) + path.sep)) return openProject({ root: abs });
    await fs.cp(abs, dest, { recursive: true, dereference: true });
    await fs.rm(path.join(dest, ".overleafy"), { recursive: true, force: true });
  } else if (ARCHIVE.test(abs)) {
    try {
      await extractArchive(abs, dest);
    } catch (error) {
      await fs.rm(dest, { recursive: true, force: true });
      throw error;
    }
  } else throw new HttpError(400, "Choose a project folder or a .zip");
  return openProject({ root: dest });
}

function validCloneUrl(url) {
  const u = String(url).trim();
  const scp = u.includes("@") && u.includes(":") && !u.includes("://") && !u.startsWith("-");
  return (/^(https?|ssh|git):\/\//.test(u) || scp) && !/\s/.test(u);
}

async function cloneProject({ url }) {
  if (!validCloneUrl(url)) throw new HttpError(400, "Use an https:// or git@ address, e.g. https://github.com/you/thesis.git");
  await fs.mkdir(PROJECTS_DIR, { recursive: true });
  const dest = uniquePath(PROJECTS_DIR, projectNameFor(url));
  const result = await run(
    "git",
    ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", "clone", "--", String(url).trim(), dest],
    { env: { GIT_TERMINAL_PROMPT: "0" } },
  );
  if (result.code !== 0) {
    await fs.rm(dest, { recursive: true, force: true });
    throw new HttpError(400, result.stderr.trim());
  }
  return openProject({ root: dest });
}

async function createProject({ name, files }) {
  const clean = String(name ?? "").trim();
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(clean)) throw new HttpError(400, "Use letters, numbers, spaces, dots and dashes");
  const root = path.join(PROJECTS_DIR, clean);
  if (existsSync(root)) throw new HttpError(409, `${root} already exists`);
  await fs.mkdir(root, { recursive: true });
  try {
    if (files && typeof files === "object" && Object.keys(files).length) {
      for (const [rel, text] of Object.entries(files)) {
        const abs = path.resolve(root, rel);
        if (!abs.startsWith(`${root}${path.sep}`) || rel.split(/[\\/]/)[0] === ".git") throw new HttpError(400, `${rel} is outside the project`);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, String(text));
      }
    } else {
      const template = await fs.readFile(TEMPLATE, "utf8");
      await fs.writeFile(path.join(root, "main.tex"), template.replace("{{title}}", clean));
    }
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
  return openProject({ root });
}

// ---------- files ----------

/** Same rules as src-tauri/src/text.rs. */
async function readFile({ path: rel }) {
  let bytes = await fs.readFile(resolveInProject(rel));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    if (bytes.subarray(0, 8192).includes(0)) throw new HttpError(415, `BINARY:${rel} is not a text file.`);
    throw new HttpError(
      415,
      `NOT_UTF8:${rel} is not UTF-8 (it looks like Latin-1 or Windows-1252). Convert it to UTF-8 to edit it?`,
    );
  }
}

async function convertToUtf8({ path: rel }) {
  const abs = resolveInProject(rel);
  let text = new TextDecoder("windows-1252").decode(await fs.readFile(abs));
  for (const old of ["[latin1]{inputenc}", "[latin9]{inputenc}", "[ansinew]{inputenc}", "[cp1252]{inputenc}"]) {
    text = text.replaceAll(old, "[utf8]{inputenc}");
  }
  await fs.writeFile(abs, text);
  return null;
}

async function removeEmptyParents(abs) {
  const root = requireRoot();
  let dir = path.dirname(abs);
  while (dir !== root && dir.startsWith(root)) {
    try {
      await fs.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

async function renamePath({ from, to }) {
  const [src, dest] = [resolveInProject(from), resolveInProject(to)];
  if (!existsSync(src)) throw new HttpError(404, `${from} does not exist`);
  const same = existsSync(dest) && (await fs.realpath(src)) === (await fs.realpath(dest));
  if (existsSync(dest) && !same) throw new HttpError(409, `${to} already exists`);
  if (dest.startsWith(src + path.sep)) throw new HttpError(400, "Cannot move a folder into itself");
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.rename(src, dest);
  await removeEmptyParents(src);
  if (state.settings.mainFile === from) {
    state.settings.mainFile = state.mainFile = to;
    await saveSettings(requireRoot(), state.settings);
  }
  return null;
}

async function deletePath({ path: rel }) {
  const abs = resolveInProject(rel);
  if (abs === requireRoot()) throw new HttpError(400, "Cannot delete the project itself");
  await fs.rm(abs, { recursive: true });
  await removeEmptyParents(abs);
  return null;
}

async function copyPath({ from, to }) {
  const [src, dest] = [resolveInProject(from), resolveInProject(to)];
  if (existsSync(dest)) throw new HttpError(409, `${to} already exists`);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.cp(src, dest, { recursive: true });
  return null;
}

// ---------- outside the project ----------

async function listPlaces() {
  const home = os.homedir();
  const places = [];
  const add = (kind, label, p) => {
    if (existsSync(p) && !places.some((x) => x.path === p)) places.push({ kind, label, path: p });
  };
  add("documents", "Documents", path.join(home, "Documents"));
  add("downloads", "Downloads", path.join(home, "Downloads"));
  add("desktop", "Desktop", path.join(home, "Desktop"));
  add("projects", "Overleafy projects", PROJECTS_DIR);
  add("home", "Home", home);
  if (FAKE && process.env.OVERLEAFY_FAKE_DRIVE) {
    const drive = process.env.OVERLEAFY_FAKE_DRIVE;
    places.push({ kind: "drive", label: path.basename(drive), path: drive, device: "/dev/fake1", size: "29.3G" });
  }
  // Mounted drives, for trying the UI on a Mac or Linux dev machine.
  for (const base of ["/Volumes", path.join("/run/media", os.userInfo().username), "/media"]) {
    for (const entry of await fs.readdir(base, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === "Macintosh HD" || entry.name.startsWith(".")) continue;
      places.push({ kind: "drive", label: entry.name, path: path.join(base, entry.name), device: `/dev/dev-${entry.name}` });
    }
  }
  return places;
}

async function mountDrive() {
  throw new HttpError(501, "The dev backend cannot mount drives");
}

async function ejectDrive({ device }) {
  if (FAKE && device === "/dev/fake1") return null;
  if (process.platform === "darwin") {
    const name = String(device).replace("/dev/dev-", "");
    const result = await run("diskutil", ["eject", path.join("/Volumes", name)]);
    if (result.code !== 0) throw new HttpError(500, result.stderr.trim());
    return null;
  }
  throw new HttpError(501, "The dev backend cannot eject drives");
}

async function listDir({ path: dir }) {
  const abs = expandTilde(dir);
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") throw new HttpError(404, `${abs} does not exist`);
    if (error.code === "EACCES" || error.code === "EPERM") throw new HttpError(403, `Not allowed to open ${abs}`);
    throw error;
  }
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(abs, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) continue;
    out.push({ name: entry.name, path: full, isDir: stat.isDirectory(), size: stat.size, modified: stat.mtimeMs });
  }
  out.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return out;
}

async function importFiles({ sources, destDir }) {
  const root = requireRoot();
  const dest = destDir ? resolveInProject(destDir) : root;
  await fs.mkdir(dest, { recursive: true });
  const added = [];
  for (const source of sources) {
    const abs = expandTilde(source);
    if (!existsSync(abs)) throw new HttpError(404, `${abs} does not exist`);
    if ((await fs.realpath(abs)).startsWith((await fs.realpath(root)) + path.sep)) {
      throw new HttpError(400, `${path.basename(abs)} is already in this project`);
    }
    const target = uniquePath(dest, path.basename(abs));
    await fs.cp(abs, target, { recursive: true, dereference: true });
    const rel = path.relative(root, target).split(path.sep).join("/");
    if ((await fs.stat(target)).isDirectory()) added.push(...(await walk(target)).map((f) => `${rel}/${f}`));
    else added.push(rel);
  }
  return added;
}

async function writeOut(dest, overwrite, write) {
  const abs = expandTilde(dest);
  const parent = path.dirname(abs);
  if (!existsSync(parent)) throw new HttpError(404, `${parent} does not exist`);
  if (existsSync(abs) && (await fs.stat(abs)).isDirectory()) throw new HttpError(400, `${abs} is a folder`);
  if (existsSync(abs) && !overwrite) throw new HttpError(409, `EXISTS:${abs}`);
  const tmp = path.join(parent, `.${path.basename(abs)}.overleafy-tmp`);
  try {
    await write(tmp);
    const handle = await fs.open(tmp, "r");
    await handle.sync();
    await handle.close();
    await fs.rename(tmp, abs);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    if (error.code === "EACCES") throw new HttpError(403, `Not allowed to write to ${parent}`);
    if (error.code === "ENOSPC") throw new HttpError(507, `${parent} is full`);
    if (error.code === "EROFS") throw new HttpError(403, `${parent} is read-only`);
    throw error;
  }
  return abs;
}

async function exportPdf({ dest, overwrite }) {
  const pdf = viewPdfPath();
  if (!existsSync(pdf)) throw new HttpError(404, "There is no PDF yet. Fix any errors and compile first.");
  return writeOut(dest, overwrite, (tmp) => fs.copyFile(pdf, tmp));
}

// ---------- spelling (mirrors src-tauri/src/spell.rs) ----------

const dictDirs = () => [process.env.OVERLEAFY_HUNSPELL_DIR, "/usr/share/hunspell", "/usr/share/myspell/dicts"].filter(Boolean);
const validLang = (lang) => typeof lang === "string" && /^[A-Za-z0-9_-]{1,31}$/.test(lang);

async function dictionaries() {
  const langs = new Set();
  for (const dir of dictDirs()) {
    for (const name of await fs.readdir(dir).catch(() => [])) {
      const lang = name.endsWith(".dic") ? name.slice(0, -4) : null;
      if (lang && validLang(lang) && existsSync(path.join(dir, `${lang}.aff`))) langs.add(lang);
    }
  }
  return [...langs].sort();
}

async function dictionary({ lang }) {
  if (!validLang(lang)) throw new HttpError(400, "Bad dictionary name");
  for (const dir of dictDirs()) {
    const aff = path.join(dir, `${lang}.aff`);
    const dic = path.join(dir, `${lang}.dic`);
    // Most dictionaries are UTF-8; a few older ones are Latin-1.
    const read = async (f) => {
      const bytes = await fs.readFile(f);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return bytes.toString("latin1");
      }
    };
    if (existsSync(aff) && existsSync(dic)) return { aff: await read(aff), dic: await read(dic) };
  }
  const lower = lang.toLowerCase();
  const base = lower.split("_")[0];
  const pkg = base === "en" || base === "es" ? `hunspell-${lower}` : base === "fr" ? "hunspell-fr-comprehensive" : `hunspell-${base}`;
  throw new HttpError(404, `No ${lang} dictionary is installed. Install it with: sudo pacman -S ${pkg}`);
}

async function saveText({ dest, content, overwrite }) {
  return writeOut(dest, overwrite, (tmp) => fs.writeFile(tmp, String(content)));
}

async function exportZip({ dest, overwrite }) {
  const root = requireRoot();
  const files = await listFiles();
  return writeOut(dest, overwrite, async (tmp) => {
    const named = `${tmp}.zip`;
    const result = await run(process.platform === "darwin" ? "tar" : "bsdtar", ["-a", "-cf", named, "-C", root, "-T", "-"], {
      input: files.join("\n"),
    });
    if (result.code !== 0) throw new HttpError(500, result.stderr.trim());
    await fs.rename(named, tmp);
  });
}

async function writeFile({ path: rel, content }) {
  const abs = resolveInProject(rel);
  if (existsSync(abs) && (await fs.stat(abs)).isDirectory()) throw new HttpError(400, `${rel} is a folder`);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  // Write then rename, so a compile never reads a half-written file.
  const tmp = `${abs}.overleafy-tmp`;
  await fs.writeFile(tmp, keepStyle(existsSync(abs) ? await fs.readFile(abs) : null, String(content)));
  await fs.rename(tmp, abs);
  return null;
}

/** Keeps a file's Windows line endings and byte-order mark when saving it. */
function keepStyle(old, content) {
  if (!old) return content;
  const first = old.indexOf(10);
  const crlf = first > 0 && old[first - 1] === 13;
  const bom = old[0] === 0xef && old[1] === 0xbb && old[2] === 0xbf;
  const body = crlf ? content.replace(/\r?\n/g, "\r\n") : content;
  return bom ? `\ufeff${body}` : body;
}

// ---------- compile ----------

function stem(file) {
  return path.basename(file).replace(/\.tex$/, "");
}

/** The user's Stop: also stops a compile that has not started TeX yet. */
function stopCompile() {
  compileGeneration++;
  cancelCompile();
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

async function mirrorFolders(root, buildDir, rel = "", depth = 0) {
  if (depth > 8) return;
  for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const sub = path.join(rel, entry.name);
    await fs.mkdir(path.join(buildDir, sub), { recursive: true });
    await mirrorFolders(root, buildDir, sub, depth + 1);
  }
}

/** Arch installs biber in /usr/bin/vendor_perl, which only login shells add. */
function texPath() {
  const parts = (process.env.PATH ?? "/usr/bin:/bin").split(":").filter(Boolean);
  for (const extra of ["/usr/bin/vendor_perl", "/usr/bin/site_perl", "/usr/bin/core_perl"]) {
    if (!parts.includes(extra) && existsSync(extra)) parts.push(extra);
  }
  return parts.join(":");
}

/** Same rules as latexmk_notes in src-tauri/src/compile.rs. */
function latexmkNotes(output) {
  let notes = "";
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.includes("Could not find file") || (line.includes("No such file or directory") && line.includes("biber"))) {
      notes += `\n! Overleafy: ${line}\n`;
    } else if ((line.includes("biber") || line.includes("bibtex")) && (line.includes("not found") || line.includes("Command for"))) {
      notes += "\n! Overleafy: the bibliography tool (biber or bibtex) could not run. Install it: sudo pacman -S biber texlive-bibtexextra\n";
    }
  }
  return notes;
}

/** Same rules as bibliography_notes in src-tauri/src/compile.rs. */
function bibliographyNotes(blg) {
  let notes = "";
  for (const raw of blg.split(/\r?\n/)) {
    const line = raw.trim();
    const error = line.split("ERROR - ")[1];
    if (error !== undefined) notes += `\n! Bibliography: ${error.trim()}\n`;
    else if (line.startsWith("I couldn't open database file") || line.startsWith("I couldn't open file name")) {
      notes += `\n! Bibliography: ${line}\n`;
    }
  }
  return notes;
}

/** Same rules as pick_engine in src-tauri/src/compile.rs. */
function pickEngine(setting, text) {
  if (setting !== "auto") return setting;
  for (const line of text.split(/\r?\n/).slice(0, 20)) {
    const m = /^\s*%\s*!tex\s+(?:ts-)?program\s*=\s*(.+)$/i.exec(line);
    if (m) {
      const value = m[1].toLowerCase();
      if (value.includes("xe")) return "xelatex";
      if (value.includes("lua")) return "lualatex";
      if (value.includes("pdf")) return "pdflatex";
    }
  }
  const preamble = text.split("\\begin{document}")[0].split(/\r?\n/).map((l) => l.split("%")[0]).join("\n");
  const packages = [];
  for (const m of preamble.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    packages.push(...m[1].split(",").map((p) => p.trim()));
  }
  if (["luacode", "luatexbase", "luaotfload", "lua-visual-debug"].some((p) => packages.includes(p))) return "lualatex";
  if (["fontspec", "unicode-math", "polyglossia", "xeCJK"].some((p) => packages.includes(p))) return "xelatex";
  return "pdflatex";
}

const COMPILE_TIMEOUT_MS = Number(process.env.OVERLEAFY_COMPILE_TIMEOUT ?? 120) * 1000;

/** Only one compile at a time uses the build folder; only the newest runs. */
let compileGeneration = 0;
let compileGate = Promise.resolve();

async function compile(args) {
  const generation = ++compileGeneration;
  cancelCompile();
  const previous = compileGate;
  let release;
  compileGate = new Promise((resolve) => (release = resolve));
  await previous;
  try {
    if (generation !== compileGeneration) return { status: "cancelled", log: "", durationMs: 0, hasPdf: false, engine: "pdflatex" };
    const superseded = () => generation !== compileGeneration;
    const root = requireRoot();
    const main = args.mainFile || state.mainFile;
    const mainText = await readLossy(path.join(root, main)).catch(() => "");
    const engine = pickEngine(state.settings.engine, mainText);
    const hasRc = existsSync(path.join(root, "latexmkrc")) || existsSync(path.join(root, ".latexmkrc"));
    const plan = hasRc ? { kind: "skip" } : preamblePlan(root, mainText, engine);
    let result;
    if (plan.kind === "use") {
      const withFormat = await compileNow(args, superseded, true);
      if (formatBroken(withFormat.log)) {
        // TeX Live was updated since the format was built.
        setPreambleStatus(root, "failed");
        await fs.rm(fmtFile(root), { force: true });
        result = await compileNow(args, superseded, false);
      } else if (!plan.verified && withFormat.status === "error") {
        // First use: if the document compiles without the format, the format is at fault.
        const without = await compileNow(args, superseded, false);
        setPreambleStatus(root, without.status === "ok" ? "failed" : "verified");
        result = without;
      } else {
        if (!plan.verified && withFormat.status === "ok") setPreambleStatus(root, "verified");
        result = withFormat;
      }
    } else {
      result = await compileNow(args, superseded, false);
    }
    // A preamble that compiles is worth caching for the next compile.
    if (plan.kind === "build" && result.status === "ok" && !buildingFormat) {
      buildingFormat = true;
      buildPreamble(root, main, mainText).finally(() => (buildingFormat = false));
    }
    return result;
  } finally {
    release();
  }
}

// ---------- cached preamble (mirrors src-tauri/src/preamble.rs) ----------

const FMT_DIR = ".overleafy/fmt";
const FMT_NAME = "overleafy-preamble";
let buildingFormat = false;

function preambleOf(text) {
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const i = line.split("%")[0].indexOf("\\begin{document}");
    if (i >= 0) return text.slice(0, offset + i);
    offset += line.length;
  }
  return null;
}

function preambleKey(root, mainText, deps) {
  const preamble = preambleOf(mainText);
  if (preamble === null) return null;
  const hash = createHash("sha256").update(preamble);
  for (const dep of deps) {
    hash.update(`\0${dep}\0`);
    try {
      hash.update(readFileSync(path.join(root, dep)));
    } catch {
      // A file that is gone hashes as empty.
    }
  }
  return hash.digest("hex");
}

const fmtFile = (root) => path.join(root, FMT_DIR, `${FMT_NAME}.fmt`);

function loadPreambleState(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, FMT_DIR, "preamble.json"), "utf8"));
  } catch {
    return null;
  }
}

function savePreambleState(root, value) {
  mkdirSync(path.join(root, FMT_DIR), { recursive: true });
  writeFileSync(path.join(root, FMT_DIR, "preamble.json"), JSON.stringify(value, null, 2));
}

function setPreambleStatus(root, status) {
  const current = loadPreambleState(root);
  if (current) savePreambleState(root, { ...current, status });
}

function preamblePlan(root, mainText, engine) {
  if (engine !== "pdflatex" || preambleOf(mainText) === null) return { kind: "skip" };
  const saved = loadPreambleState(root) ?? { key: "", deps: [], status: "ready" };
  if (preambleKey(root, mainText, saved.deps ?? []) !== saved.key) return { kind: "build" };
  if (saved.status === "failed") return { kind: "skip" };
  if (!existsSync(fmtFile(root))) return { kind: "build" };
  return { kind: "use", verified: saved.status === "verified" };
}

function formatBroken(log) {
  return log.includes("Fatal format file error") || log.includes("I can't find the format file");
}

async function buildPreamble(root, mainFile, mainText) {
  const dir = path.join(root, FMT_DIR);
  await fs.mkdir(dir, { recursive: true });
  const ok = await new Promise((resolve) => {
    const child = spawn(
      "pdflatex",
      ["-ini", "-recorder", "-interaction=nonstopmode", "-halt-on-error", `-jobname=${FMT_NAME}-new`, `-output-directory=${FMT_DIR}`, "&pdflatex", "mylatexformat.ltx", mainFile],
      { cwd: root, env: { ...process.env, PATH: texPath() }, stdio: "ignore" },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("error", () => resolve(false));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
  const fresh = path.join(dir, `${FMT_NAME}-new.fmt`);
  const deps = ok && existsSync(fresh) ? projectInputs(root, path.join(dir, `${FMT_NAME}-new.fls`), mainFile) : [];
  const key = preambleKey(root, mainText, deps) ?? "";
  if (ok && existsSync(fresh)) {
    await fs.rename(fresh, fmtFile(root));
    savePreambleState(root, { key, deps, status: "ready" });
  } else {
    savePreambleState(root, { key, deps: [], status: "failed" });
  }
}

function projectInputs(root, fls, mainFile) {
  let text = "";
  try {
    text = readFileSync(fls, "utf8");
  } catch {
    return [];
  }
  const deps = new Set();
  for (const line of text.split("\n")) {
    if (!line.startsWith("INPUT ")) continue;
    let p = line.slice(6);
    if (p.startsWith(`${root}/`)) p = p.slice(root.length + 1);
    else if (p.startsWith("/")) continue;
    p = p.replace(/^\.\//, "");
    if (p && p !== mainFile && !p.startsWith(".overleafy")) deps.add(p);
  }
  return [...deps].sort();
}

/** One compile; reruns with -g when latexmk only repeats an old error. */
async function compileNow(args, superseded, withFormat = false) {
  const result = await compileOnce(args, superseded, withFormat, false);
  // latexmk remembers that an interrupted run "gave an error" and, with no
  // file changed since, repeats that instead of compiling.
  if (!result.stale) return result.value;
  return (await compileOnce(args, superseded, withFormat, true)).value;
}

async function compileOnce({ mainFile }, superseded, withFormat, force) {
  const root = requireRoot();
  const main = mainFile || state.mainFile;
  resolveInProject(main);
  if (main !== state.settings.mainFile) {
    state.settings.mainFile = state.mainFile = main;
    await saveSettings(root, state.settings);
  }
  if (!existsSync(path.join(root, main))) {
    throw new HttpError(404, `The main file ${main} is missing. Choose another with Ctrl+K, then "main file".`);
  }

  const buildDir = path.join(root, BUILD_DIR);
  const viewDir = path.join(root, VIEW_DIR);
  await fs.mkdir(buildDir, { recursive: true });
  await fs.mkdir(viewDir, { recursive: true });

  const started = Date.now();
  // TeX writes each \include's .aux beside it under -outdir.
  await mirrorFolders(root, buildDir);
  // A log from an earlier run must never be read as this run's.
  await fs.rm(path.join(buildDir, `${stem(main)}.log`), { force: true });

  const engine = pickEngine(state.settings.engine, await readLossy(path.join(root, main)).catch(() => ""));
  const hasRc = existsSync(path.join(root, "latexmkrc")) || existsSync(path.join(root, ".latexmkrc"));
  const args = [];
  if (withFormat) {
    args.push("-pdf", `-pdflatex=pdflatex -fmt=${FMT_NAME} %O %S`);
  } else if (!(hasRc && state.settings.engine === "auto")) {
    args.push(engine === "xelatex" ? "-xelatex" : engine === "lualatex" ? "-lualatex" : "-pdf");
  }
  args.push("-synctex=1", "-interaction=nonstopmode", "-file-line-error");
  if (state.settings.shellEscape) args.push("-shell-escape");
  if (force) args.push("-g");
  args.push(`-outdir=${BUILD_DIR}`, main);

  const job = { cancelled: false, timedOut: false, child: null };
  if (superseded()) return { value: { status: "cancelled", log: "", durationMs: 0, hasPdf: false, engine } };
  const exit = await new Promise((resolve) => {
    let child;
    try {
      child = spawn("latexmk", args, {
        cwd: root,
        detached: true,
        env: {
          ...process.env,
          PATH: texPath(),
          max_print_line: "10000",
          error_line: "254",
          half_error_line: "238",
          // The cached preamble is found by name, not path (see preamble.rs).
          ...(withFormat ? { TEXFORMATS: `${FMT_DIR}:` } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: -1, error });
      return;
    }
    job.child = child;
    state.compile = job;
    // A newer request that arrived while this one was starting could not see it.
    if (superseded()) cancelCompile();
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => {
      job.timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, COMPILE_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, error, output });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
  if (state.compile === job) state.compile = null;

  const durationMs = Date.now() - started;
  if (job.cancelled) return { value: { status: "cancelled", log: "", durationMs, hasPdf: false, engine } };
  if (exit.error?.code === "ENOENT") {
    return { value: {
      status: "error",
      log: "! latexmk was not found. Install TeX Live: sudo pacman -S texlive-basic texlive-latex texlive-binextra\n",
      durationMs,
      hasPdf: existsSync(path.join(viewDir, `${stem(main)}.pdf`)),
      engine,
    } };
  }

  const name = stem(main);
  // latexmk's own output, for failures the TeX log does not explain.
  await fs.writeFile(path.join(buildDir, "latexmk.stdout"), exit.output ?? "").catch(() => {});
  const log = await fs
    .readFile(path.join(buildDir, `${name}.log`))
    .then((b) => new TextDecoder().decode(b))
    .catch(() => exit.output ?? "");
  let fullLog = log + latexmkNotes(exit.output ?? "");
  const blg = path.join(buildDir, `${name}.blg`);
  if (existsSync(blg) && (await fs.stat(blg)).mtimeMs >= started - 1000) {
    fullLog += bibliographyNotes(await fs.readFile(blg, "utf8").catch(() => ""));
  }
  if (job.timedOut) {
    return { value: { status: "timeout", log: fullLog, durationMs, hasPdf: existsSync(path.join(viewDir, `${name}.pdf`)), engine } };
  }
  const pdf = path.join(buildDir, `${name}.pdf`);
  const fresh = existsSync(pdf) && (await fs.stat(pdf)).mtimeMs >= started - 1000;
  if (fresh) {
    // Keep a stable copy for the viewer and SyncTeX, so the next compile
    // can overwrite build/ while the UI is still reading this one.
    await copyAtomically(pdf, path.join(viewDir, `${name}.pdf`));
    const synctex = path.join(buildDir, `${name}.synctex.gz`);
    if (existsSync(synctex)) await copyAtomically(synctex, path.join(viewDir, `${name}.synctex.gz`));
  }
  const output = exit.output ?? "";
  return {
    stale: exit.code !== 0 && output.includes("gave an error in previous invocation") && output.includes("Nothing to do"),
    value: {
      status: exit.code === 0 ? "ok" : "error",
      log: fullLog,
      durationMs,
      hasPdf: existsSync(path.join(viewDir, `${name}.pdf`)),
      engine,
    },
  };
}

/** Copy then rename, so the viewer never reads a half-copied PDF (as in compile.rs). */
async function copyAtomically(from, to) {
  const tmp = `${to}.tmp`;
  await fs.copyFile(from, tmp);
  await fs.rename(tmp, to);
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
  const { stdout } = await git(["status", "--porcelain=v2", "--branch", "--", "."]);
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
  const { stdout } = await git(["log", `-n${Number(limit) || 100}`, `--format=${LOG_FORMAT}`, "--", "."], { allowFail: true });
  return stdout.split("\n").filter(Boolean).map(parseCommit);
}

async function gitShow({ hash }) {
  if (!/^[0-9a-f]{4,64}$/i.test(String(hash))) throw new HttpError(400, "Bad commit hash");
  const { stdout } = await git(["show", "--format=", "--patch", "--no-color", "--find-renames", "--relative", String(hash), "--", "."]);
  return stdout;
}

async function headCommit() {
  const { stdout } = await git(["log", "-n1", `--format=${LOG_FORMAT}`]);
  return parseCommit(stdout.trim());
}

async function gitCommit({ message }) {
  const text = String(message ?? "").trim() || "Save";
  await git(["add", "-A", "--", "."]);
  const staged = await git(["diff", "--cached", "--quiet", "--", "."], { allowFail: true });
  if (staged.code === 0) return null;
  await git([...identityArgs(), "commit", "-q", "-m", text, "--", "."]);
  return headCommit();
}

async function gitRestore({ hash }) {
  if (!/^[0-9a-f]{4,64}$/i.test(String(hash))) throw new HttpError(400, "Bad commit hash");
  const target = parseCommit((await git(["log", "-n1", `--format=${LOG_FORMAT}`, String(hash)])).stdout.trim());
  // Save anything uncommitted first, so a restore can always be undone.
  await gitCommit({ message: "Save before restore" });
  await git(["restore", "--source", target.hash, "--staged", "--worktree", "--", "."]);
  return gitCommit({ message: `Restore version ${target.shortHash}: ${target.subject}` });
}

/** Same rules as friendly_git_error in src-tauri/src/git.rs. */
function friendlyGitError(text) {
  if (/Could not resolve host|Network is unreachable|Connection timed out/.test(text)) {
    return "No network connection. Connect to Wi-Fi (Ctrl+K, Wi-Fi) and try again.";
  }
  if (/Permission denied \(publickey\)|Authentication failed|could not read Username/.test(text)) {
    return 'The remote refused this computer. Add its SSH key to your account (Ctrl+K, "Git: show SSH key") and use the git@ address.';
  }
  if (text.includes("rejected") && /fetch first|non-fast-forward/.test(text)) {
    return "The remote has changes you do not have yet. Pull first, then push.";
  }
  if (/Not possible to fast-forward|divergent branches/.test(text)) {
    return "Your work and the remote's have both changed. Overleafy cannot merge them automatically yet; ask a collaborator to pull your version, or resolve it in a terminal.";
  }
  if (text.includes("has no upstream branch")) return "UPSTREAM";
  return (
    text
      .split("\n")
      .map((l) => l.trim().replace(/^(fatal|error): /, ""))
      .find((l) => l && !l.startsWith("hint:")) ?? "Git failed"
  );
}

async function requireRemote() {
  if (!(await git(["remote"], { allowFail: true })).stdout.trim()) {
    throw new HttpError(
      409,
      'This project has no remote yet. Create an empty repository on GitHub or GitLab, then use Ctrl+K, "Git: set remote", and paste its address.',
    );
  }
}

async function gitPush() {
  await requireRemote();
  let result = await git(["push"], { allowFail: true });
  if (result.code !== 0 && friendlyGitError(result.stderr) === "UPSTREAM") {
    const remote = (await git(["remote"])).stdout.split("\n")[0] || "origin";
    result = await git(["push", "-u", remote, "HEAD"], { allowFail: true });
  }
  if (result.code !== 0) throw new HttpError(502, friendlyGitError(result.stderr));
  return "Pushed";
}

async function gitPull() {
  await requireRemote();
  const result = await git(["pull", "--ff-only"], { allowFail: true });
  if (result.code === 0) return "Up to date";
  if (result.stderr.includes("no tracking information")) throw new HttpError(409, "Nothing to pull yet: push this project once first.");
  throw new HttpError(502, friendlyGitError(result.stderr));
}

async function gitSetRemote({ url }) {
  if (!validCloneUrl(url)) throw new HttpError(400, "Use an https:// or git@ address, e.g. git@github.com:you/thesis.git");
  const has = (await git(["remote", "get-url", "origin"], { allowFail: true })).code === 0;
  await git(has ? ["remote", "set-url", "origin", url.trim()] : ["remote", "add", "origin", url.trim()]);
  return null;
}

// Same rules and messages as src-tauri/src/lookup.rs.
const LOOKUP_OFFLINE = "You're offline. Looking up a reference needs the internet; everything else works without it.";

async function lookupReference({ kind, id }) {
  id = String(id ?? "");
  let url, accept;
  if (kind === "doi") {
    if (!/^10\.[^\s\p{C}]*\//u.test(id) || id.length >= 300) throw new HttpError(400, `${id} is not a DOI`);
    url = `https://doi.org/${id.replace(/[^A-Za-z0-9\-._~/:;()]/g, (c) => [...Buffer.from(c)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))}`;
    accept = "application/x-bibtex; charset=utf-8";
  } else if (kind === "isbn") {
    if (!/^(\d{9}[\dX]|\d{13})$/.test(id)) throw new HttpError(400, `${id} is not an ISBN`);
    url = `https://openlibrary.org/api/books?bibkeys=ISBN:${id}&format=json&jscmd=data`;
    accept = "application/json";
  } else throw new HttpError(400, `Unknown kind of reference ${kind}`);
  const what = kind === "doi" ? "DOI" : "ISBN";
  const notFound = `No record found for ${what} ${id}. Check it for typos.`;

  // Tests: canned answers from a folder; a missing file means offline.
  if (process.env.OVERLEAFY_LOOKUP_DIR) {
    const file = path.join(process.env.OVERLEAFY_LOOKUP_DIR, `${kind}-${id.replace(/[^\w.-]/g, "_")}.txt`);
    const body = await fs.readFile(file, "utf8").catch(() => null);
    if (body === null) throw new HttpError(503, LOOKUP_OFFLINE);
    if (body.trim() === "404" || (kind === "isbn" && body.trim() === "{}")) throw new HttpError(404, notFound);
    return body;
  }

  let response;
  try {
    response = await fetch(url, { headers: { accept, "user-agent": "Overleafy (LaTeX editor)" }, signal: AbortSignal.timeout(15000) });
  } catch {
    throw new HttpError(503, LOOKUP_OFFLINE);
  }
  if (response.status === 404) throw new HttpError(404, notFound);
  if (response.status === 429 || response.status === 503) throw new HttpError(503, "The lookup service is busy. Try again in a minute.");
  if (!response.ok) throw new HttpError(502, `Looking up ${id} failed (the service answered ${response.status}).`);
  const body = await response.text();
  if (kind === "isbn" && body.trim() === "{}") throw new HttpError(404, notFound);
  return body;
}

async function sshPublicKey() {
  const ssh = path.join(os.homedir(), ".ssh");
  for (const name of ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"]) {
    const key = await fs.readFile(path.join(ssh, name), "utf8").catch(() => null);
    if (key) return key.trim();
  }
  await fs.mkdir(ssh, { recursive: true, mode: 0o700 });
  const result = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `overleafy@${os.hostname()}`, "-f", path.join(ssh, "id_ed25519")]);
  if (result.code !== 0) throw new HttpError(500, result.stderr.trim());
  return (await fs.readFile(path.join(ssh, "id_ed25519.pub"), "utf8")).trim();
}

// ---------- system ----------
// A dev machine is not the session: these report nothing, unless
// OVERLEAFY_FAKE_SYSTEM=1 asks for stand-in values to try the UI with.

const FAKE = process.env.OVERLEAFY_FAKE_SYSTEM === "1";
const fake = { brightness: 60, volume: 40, muted: false, wifi: "Home", known: new Set(["Home"]) };

async function systemStatus() {
  return {
    battery: FAKE ? { percent: 76, charging: false } : null,
    wifi: FAKE ? fake.wifi : null,
    can: { wifi: FAKE, brightness: FAKE, volume: FAKE, power: FAKE },
  };
}

async function wifiScan() {
  if (!FAKE) throw new HttpError(501, "Wi-Fi needs NetworkManager: sudo pacman -S networkmanager");
  return [
    { ssid: "Home", signal: 82, secure: true, connected: fake.wifi === "Home" },
    { ssid: "eduroam", signal: 64, secure: true, connected: fake.wifi === "eduroam" },
    { ssid: "Cafe Free", signal: 41, secure: false, connected: fake.wifi === "Cafe Free" },
  ];
}

async function wifiConnect({ ssid, password }) {
  if (!FAKE) throw new HttpError(501, "Wi-Fi needs NetworkManager");
  const secure = ssid !== "Cafe Free";
  if (secure && !password && !fake.known.has(ssid)) throw new HttpError(400, `Secrets were required for ${ssid}`);
  if (secure && password === "wrong") throw new HttpError(400, `Wrong password for ${ssid}`);
  fake.known.add(ssid);
  fake.wifi = ssid;
  return null;
}

async function wifiSetEnabled({ enabled }) {
  if (!FAKE) throw new HttpError(501, "Wi-Fi needs NetworkManager");
  if (!enabled) fake.wifi = null;
  return null;
}

async function adjustBrightness({ step }) {
  if (!FAKE) throw new HttpError(501, "Brightness needs brightnessctl");
  fake.brightness = Math.max(5, Math.min(100, fake.brightness + step));
  return fake.brightness;
}

async function adjustVolume({ step }) {
  if (!FAKE) throw new HttpError(501, "Volume needs PipeWire");
  if (step === 0) fake.muted = !fake.muted;
  else fake.volume = Math.max(0, Math.min(100, fake.volume + step));
  return fake.muted ? "Muted" : `${fake.volume}%`;
}

async function power({ action }) {
  if (!["suspend", "reboot", "poweroff"].includes(action)) throw new HttpError(400, `Unknown power action ${action}`);
  console.log(`(dev) would ${action} now`);
  return null;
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
  setProjectSettings,
  importProject,
  cloneProject,
  listFiles,
  readFile,
  writeFile,
  convertToUtf8,
  renamePath,
  deletePath,
  copyPath,
  listPlaces,
  mountDrive,
  ejectDrive,
  listDir,
  importFiles,
  exportPdf,
  exportZip,
  saveText,
  dictionaries,
  dictionary,
  compile,
  cancelCompile: async () => {
    stopCompile();
    return null;
  },
  syncForward,
  syncInverse,
  gitStatus,
  gitLog,
  gitShow,
  gitCommit,
  gitRestore,
  gitPush,
  gitPull,
  gitSetRemote,
  sshPublicKey,
  lookupReference,
  systemStatus,
  wifiScan,
  wifiConnect,
  wifiSetEnabled,
  adjustBrightness,
  adjustVolume,
  power,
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
