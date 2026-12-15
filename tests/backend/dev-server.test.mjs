// Contract tests for the dev backend's file operations. Run: node --test tests/backend
// Each run uses a fresh temporary home, projects folder and port.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "overleafy-backend-"));
const projects = path.join(dir, "projects");
const outside = path.join(dir, "outside");
const port = 20000 + Math.floor(Math.random() * 20000);
let server;

async function call(method, body = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

before(async () => {
  mkdirSync(path.join(outside, "sub"), { recursive: true });
  mkdirSync(path.join(outside, "zipme/thesis/chapters"), { recursive: true });
  writeFileSync(path.join(outside, "old.tex"), Buffer.from("caf\xe9 \\usepackage[latin1]{inputenc}\n", "latin1"));
  writeFileSync(path.join(outside, "fig.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  writeFileSync(path.join(outside, "sub/fig2.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  writeFileSync(path.join(outside, "zipme/thesis/thesis.tex"), "\\documentclass{report}\\begin{document}x\\end{document}\n");
  writeFileSync(path.join(outside, "zipme/thesis/chapters/a.tex"), "% !TEX root = ../thesis.tex\n\\chapter{A}\n");
  mkdirSync(path.join(outside, "zipme/__MACOSX"));
  execFileSync(process.platform === "darwin" ? "tar" : "bsdtar", ["-a", "-cf", path.join(outside, "thesis.zip"), "-C", path.join(outside, "zipme"), "thesis", "__MACOSX"]);

  server = spawn(process.execPath, ["dev-server/server.mjs"], {
    env: { ...process.env, OVERLEAFY_PORT: String(port), OVERLEAFY_PROJECTS: projects, XDG_CONFIG_HOME: path.join(dir, "cfg"), PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve) => server.stdout.once("data", resolve));
});

after(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("imports a zipped project, lifting its single top folder", async () => {
  const project = await call("importProject", { source: path.join(outside, "thesis.zip") });
  assert.equal(project.name, "thesis");
  assert.equal(project.mainFile, "thesis.tex");
  assert.deepEqual(project.files, [".gitignore", "chapters/a.tex", "thesis.tex"]);
});

test("imports files and folders, renaming on clashes", async () => {
  const added = await call("importFiles", { sources: [path.join(outside, "fig.png"), path.join(outside, "sub"), path.join(outside, "old.tex")], destDir: "figures" });
  assert.deepEqual(added, ["figures/fig.png", "figures/sub/fig2.png", "figures/old.tex"]);
  assert.deepEqual(await call("importFiles", { sources: [path.join(outside, "fig.png")], destDir: "figures" }), ["figures/fig (2).png"]);
});

test("refuses non-UTF-8 and binary files, and converts Latin-1", async () => {
  await assert.rejects(call("readFile", { path: "figures/old.tex" }), /^Error: NOT_UTF8:figures\/old.tex/);
  await assert.rejects(call("readFile", { path: "figures/fig.png" }), /^Error: BINARY:/);
  await call("convertToUtf8", { path: "figures/old.tex" });
  assert.equal(await call("readFile", { path: "figures/old.tex" }), "café \\usepackage[utf8]{inputenc}\n");
});

test("renames, following the main file, and never overwrites", async () => {
  await call("renamePath", { from: "thesis.tex", to: "src/thesis.tex" });
  const settings = JSON.parse(readFileSync(path.join(projects, "thesis/.overleafy/project.json"), "utf8"));
  assert.equal(settings.mainFile, "src/thesis.tex");
  await call("renamePath", { from: "src/thesis.tex", to: "thesis.tex" });
  assert.ok(!existsSync(path.join(projects, "thesis/src")), "empty folder tidied");
  await assert.rejects(call("renamePath", { from: "figures/fig.png", to: "figures/fig (2).png" }), /already exists/);
  await assert.rejects(call("renamePath", { from: "thesis.tex", to: "../x.tex" }), /escapes the project/);
  await assert.rejects(call("renamePath", { from: "figures", to: "figures/inner" }), /into itself/);
});

test("deletes folders and copies files", async () => {
  await call("deletePath", { path: "figures/sub" });
  await call("copyPath", { from: "chapters/a.tex", to: "chapters/b.tex" });
  await assert.rejects(call("copyPath", { from: "chapters/a.tex", to: "chapters/b.tex" }), /already exists/);
  await assert.rejects(call("deletePath", { path: "." }), /project itself/);
  const files = await call("listFiles");
  assert.ok(files.includes("chapters/b.tex") && !files.some((f) => f.startsWith("figures/sub")));
});

test("exports a top-level zip without Git or build files, never clobbering", async () => {
  const dest = path.join(outside, "out.zip");
  assert.equal(await call("exportZip", { dest, overwrite: false }), dest);
  await assert.rejects(call("exportZip", { dest, overwrite: false }), /^Error: EXISTS:/);
  const listed = execFileSync("tar", ["-tf", dest], { encoding: "utf8" }).trim().split("\n").sort();
  assert.ok(listed.includes("thesis.tex") && listed.includes("chapters/a.tex"));
  assert.ok(!listed.some((f) => f.startsWith(".git/") || f.startsWith(".overleafy")));
});

test("export PDF explains when there is no PDF", async () => {
  await assert.rejects(call("exportPdf", { dest: path.join(outside, "x.pdf"), overwrite: false }), /no PDF yet/);
});

test("lists folders first and hides dotfiles", async () => {
  writeFileSync(path.join(outside, ".secret"), "");
  const names = (await call("listDir", { path: outside })).map((e) => e.name);
  assert.equal(names[0], "sub");
  assert.ok(!names.includes(".secret"));
  await assert.rejects(call("listDir", { path: path.join(outside, "nope") }), /does not exist/);
});

test("refuses dangerous clone URLs and the home folder as a project", async () => {
  await assert.rejects(call("cloneProject", { url: "ext::sh -c touch% /tmp/x" }), /https:\/\//);
  await assert.rejects(call("cloneProject", { url: "file:///etc" }), /https:\/\//);
  await assert.rejects(call("openProject", { root: "~" }), /whole home folder/);
});

test("keeps per-project settings and explains a missing main file", async () => {
  const saved = await call("setProjectSettings", { settings: { mainFile: "thesis.tex", engine: "xelatex", shellEscape: true } });
  assert.deepEqual(saved, { mainFile: "thesis.tex", engine: "xelatex", shellEscape: true });
  await assert.rejects(call("setProjectSettings", { settings: { mainFile: "thesis.tex", engine: "troff", shellEscape: false } }), /Unknown engine/);
  await call("renamePath", { from: "chapters/b.tex", to: "chapters/c.tex" });
  await assert.rejects(call("compile", { mainFile: "gone.tex" }), /main file gone.tex is missing/);
});

test("keeps out of .git, .overleafy and symlinks that leave the project", async () => {
  await assert.rejects(call("writeFile", { path: ".git/hooks/post-commit", content: "#!/bin/sh\n" }), /not part of the project/);
  await assert.rejects(call("readFile", { path: ".overleafy/project.json" }), /not part of the project/);
  symlinkSync("/etc", path.join(projects, "thesis", "etc"));
  await assert.rejects(call("readFile", { path: "etc/hosts" }), /outside the project/);
  await assert.rejects(call("writeFile", { path: "etc/new.tex", content: "x" }), /outside the project/);
  rmSync(path.join(projects, "thesis", "etc"));
  await assert.rejects(call("writeFile", { path: "chapters", content: "x" }), /is a folder/);
});

test("a project inside an existing repo uses it, limited to its folder", async () => {
  const outer = path.join(dir, "research");
  mkdirSync(path.join(outer, "paper"), { recursive: true });
  writeFileSync(path.join(outer, "data.csv"), "1,2\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: outer });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "outer"], { cwd: outer });
  writeFileSync(path.join(outer, "data.csv"), "1,2,3\n"); // an unrelated change in the outer repo
  const project = await call("openProject", { root: path.join(outer, "paper") });
  assert.ok(!existsSync(path.join(outer, "paper", ".git")), "no nested repo");
  assert.ok(project.files.includes("main.tex"), "an empty folder gets a starter main.tex");
  await call("gitCommit", { message: "Write paper" });
  const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: outer, encoding: "utf8" });
  assert.match(committed, /paper\/main.tex/);
  assert.doesNotMatch(committed, /data.csv/, "the outer repo's own change is left alone");
  const status = await call("gitStatus");
  assert.equal(status.changes, 0);
});

test("push without a remote says what to do", async () => {
  await assert.rejects(call("gitPush"), /no remote yet/);
  await assert.rejects(call("gitSetRemote", { url: "ext::sh" }), /https:\/\//);
  await call("gitSetRemote", { url: "https://example.invalid/me/paper.git" });
  await call("gitSetRemote", { url: "https://example.invalid/me/paper2.git" });
});

test("keeps Windows line endings and a byte-order mark when saving", async () => {
  const { root } = await call("createProject", { name: "Windows" });
  writeFileSync(path.join(root, "crlf.tex"), "﻿a\r\nb\r\n");
  await call("writeFile", { path: "crlf.tex", content: "a\nb\nc\n" });
  assert.equal(readFileSync(path.join(root, "crlf.tex"), "utf8"), "﻿a\r\nb\r\nc\r\n");
  await call("writeFile", { path: "unix.tex", content: "x\n" });
  await call("writeFile", { path: "unix.tex", content: "x\ny\n" });
  assert.equal(readFileSync(path.join(root, "unix.tex"), "utf8"), "x\ny\n");
});

test("overlapping compiles never share the build folder: only the newest runs", async () => {
  await call("createProject", { name: "Racing" });
  const [first, second] = await Promise.all([call("compile", { mainFile: "main.tex" }), call("compile", { mainFile: "main.tex" })]);
  assert.equal(first.status, "cancelled");
  assert.notEqual(second.status, "cancelled");
});
