# Overleafy test report: personas and edge cases

Branch `tests-personas`, from `polish-p0` (72e0505), 15 Dec 2026.

**How this was run**
- **Compiles** use Overleafy's real compile path: `latexmk` with the Rust
  core's exact flags and env (`src-tauri/src/compile.rs`). They run in the
  `overleafy-e2e` Arch image (amd64, emulated on Apple Silicon, so expect
  native x86 to be somewhat faster).
- **Diagnostics** come from the app's own parser (`src/latex/logparser.ts`).
- **File and Git cases** go through the dev backend over HTTP, inside the same
  image.
- **Code reading** gives some results. Each such bug says so where the Rust
  core and dev server differ.

**Reproduce**
```sh
tests/e2e/run-projects.sh            # all compile cases -> tests/e2e/out/
tests/e2e/run-projects.sh thesis     # one group
docker run --rm --platform linux/amd64 -v "$PWD:/repo:ro" overleafy-e2e \
  node /repo/tests/e2e/dev-backend.mjs
npx vitest run tests/e2e/perf.test.ts
```

## Timings (seconds, cold, then warm after a one-line edit)

| Project | Pages | Cold | Warm | Result |
|---|---|---|---|---|
| Undergrad lab report | 2 | 1.54 | 0.90 | ok |
| **Postgrad thesis** (biber, 5 `\include` chapters) | 73 | — | — | **fails: bug 1** |
| Thesis with the bug-1 workaround | 73 | 8.28 | **2.10** | ok |
| Thesis, workaround, no login PATH | 71 | 1.98 | 3.69 | citations undefined (bug 4) |
| Researcher paper (natbib, TikZ, algorithm2e) | 2 | 2.65 | 1.04 | ok |
| Beamer lecture (metropolis) | 12 | 2.13 | 1.21 | ok |
| Problem sheet | 1 | 0.47 | 0.49 | ok |
| Industry report (listings, glossaries) | — | 0.48 | 0.47 | fails: `tracklang.sty` missing (bug 14) |
| minted, no `-shell-escape` | 1 | 4.42 | — | **ok**: TeX Live allows `latexminted` under restricted shell escape |
| 500 `\input` files | 80 | 1.47 | 0.87 | ok |
| 5 MB single file | 1608 | 4.90 | 4.93 | error found on line 12392, correct |

**Key metric: a warm thesis recompile takes 2.1 s against the ~1 s target**
(emulated, 73 pages). Every keystroke-pause recompile reruns the full
preamble. A cached preamble, or a single pdflatex pass when no `.aux`
changes, is needed to reach 1 s.

The per-keystroke project index on a 5 MB file takes 2.4 ms, and parsing a
0.3 MB log takes 13 ms. Neither is a problem.

## Bugs, ranked

### P0: blocks real use or loses data

1. **Every thesis that `\include`s files from a subfolder fails to compile.**
   - *Repro:* `run-projects.sh thesis`. Any `\include{chapters/intro}`.
   - *Expected:* a PDF.
   - *Actual:* `./main.tex:46: I can't write on file 'frontmatter/abstract.aux'`
     and a fatal error, with no PDF. TeX writes each include's `.aux` under
     `-outdir`, and `.overleafy/build/frontmatter/` doesn't exist.
   - *Fix:* mirror the project's folders inside `.overleafy/build` before each
     compile (the `mkdirs` prep in the runner proves this works).
   - *Who:* postgrads, professors, anyone with chapters.
2. **No compile timeout.**
   - *Repro:* `errors/infinite-loop` (`\def\a{\a}\a`).
   - *Expected:* stopped after N seconds with "TeX is stuck in a loop near
     line 4".
   - *Actual:* latexmk runs forever at 100% CPU and the bar says
     "Compiling…" forever. The dev backend returned nothing after 90 s, and
     the runner had to kill it at 120 s with an empty log. Each new edit
     cancels it and starts the loop again.
   - *Who:* everyone, as one bad macro is enough.
3. **Non-UTF-8 files.**
   - *Repro:* `dev-backend.mjs` "Latin-1 round-trips".
   - *Dev/hosted backend:* it decodes lossily, so saving the file changes
     `43 61 66 e9` to `43 61 66 ef bf bd` and **silently corrupts it**.
   - *Rust core (code reading):* `read_file` uses `read_to_string`, so a
     Latin-1 or binary `.tex` cannot be opened at all. A Latin-1 `main.tex`
     means the project opens with no editor.
   - *Expected:* detect the encoding; open read-only with "Convert to
     UTF-8?", and refuse binary files.
   - *Who:* professors and researchers with old sources.

### P1: wrong or missing feedback, or a persona-specific blocker

4. **biber is not on PATH outside a login shell.**
   - *Background:* Arch installs biber in `/usr/bin/vendor_perl`, which only
     `/etc/profile.d/perlbin.sh` adds to PATH.
   - *Effect:* every `\cite` becomes undefined, the bar says
     "Compile failed", and nothing says why. The reason is only in latexmk's
     stdout, which the app doesn't parse.
   - *When it happens:* greetd sources the profile, but `overleafy` started
     from a Hyprland `exec`, a systemd unit or a `.desktop` entry may not get
     it.
   - *Fix:* add the `*_perl` directories to PATH in the compile environment.
5. **Stale log after latexmk fails before TeX runs.**
   - *Repro:* delete `main.tex` behind the app, then compile.
   - *Actual:* status is "error", but the app parses the *previous* run's
     `main.log`. That shows old or no diagnostics, and the old PDF stays.
   - *Fix:* only parse a log that is newer than the compile start, otherwise
     report "main.tex does not exist".
6. **Fatal errors are tripled.**
   - In `-file-line-error` mode, `./main.tex:4: Emergency stop.` and
     `==> Fatal error occurred…` each appear as separate errors.
   - The parser skips them only on `! ` lines (`logparser.ts:227`), never on
     file-line-error lines.
7. **Errors inside system `.sty` files get the wrong line.**
   - *Repro:* industry report. The `tracklang.sty` error comes from
     `datatool-base.sty:49` and shows at **main.tex:49**, which is
     `\end{document}`.
   - *Expected:* the project line that loaded the package (here
     `\usepackage{glossaries}`, line 11).
8. **Warnings that are dropped or unexplained.**
   - **(a) Citation warnings with straight quotes.** The newer `Citation 'x'
     undefined` form, used by the current kernel and biblatex, is not
     matched. It shows raw, with no hint.
   - **(b) Duplicate labels.** `Label 'x' multiply defined` has no input line,
     so it is dropped and duplicate labels are never shown.
   - **(c) Missing chapter.** `No file chapters/x.tex.` from a missing
     `\include` is dropped, so the chapter silently disappears.
   - **(d) Missing `.bib` file.** It compiles **ok**, with only "Empty
     bibliography" and undefined citations. Nobody says `gone.bib` doesn't
     exist, and the app doesn't read the `.blg`.
9. **Misleading or missing hints.**
   - **(a)** `\cref` gives "Did you mean \ref?". It should say "\cref needs
     \usepackage{cleveref}"; a command-to-package table would help.
   - **(b)** `Unicode character ≥ (U+2265)` has no hint, though it's the most
     common student error. Suggest `$\geq$`, or switching the engine. The
     message also drops "not set up for use with LaTeX".
   - **(c)** A runaway `\textbf{` is reported at main.tex:1 with no hint; the
     brace is on line 4.
   - **(d)** "pacman -F x.sty" is unusable inside the session, which has no
     terminal, and `pacman -F` needs a files database downloaded online.
   - **(e)** No `\documentclass` gives "\normalsize is not defined". It
     should say "the first line must be \documentclass{…}".
   - **(f)** An empty file, or one with only a BOM, gives only "==> Fatal
     error occurred".
10. **Opening a subfolder of an existing Git repo creates a nested repo.**
    - *Repro:* `dev-backend.mjs`. Opening `phd/thesis` creates
      `phd/thesis/.git`.
    - `ensure_repo` only checks `root/.git`. It should use `git rev-parse` and
      reuse the outer repo.
    - *Who:* researchers who already version their work.
11. **Multi-main projects** (lecturer: `lecture.tex` and `problems.tex`, no
    `main.tex`).
    - The main file is the first one alphabetically that has a
      `\documentclass`.
    - The palette's main-file choice is not saved across reopening.
    - Editing `problems.tex` recompiles `lecture.tex`, so the PDF doesn't
      change.
    - `% !TEX root = ../main.tex` is ignored everywhere (grep finds no
      support).
12. **Push with no remote shows git's raw 15-line `fatal:` text** in the
    toast. It should say "Add a remote first", with the command to do it.
13. **Compile speed:** see the timings. A warm thesis compile takes 2.1 s
    against the 1 s target.
14. **glossaries cannot load with the current reduced TeX set**, because
    `tracklang.sty` is missing. The full TeX Live default decided today should
    fix this; recheck after the switch.

### P2: polish and hardening

15. **The project boundary leaks.** Both backends follow symlinks out of the
    project (`notes.tex -> /etc/hostname` was read). Both allow writing
    `.git/hooks/post-commit`, which then runs on the next save point. Low risk
    on a local machine, but serious for the hosted version and for cloned or
    zipped projects.
16. **Writing over a folder** leaves `figures.overleafy-tmp` behind and shows a
    raw `EISDIR … rename` error.
17. **History shows Unicode file names octal-escaped**
    (`r\303\251sum\303\251-\303\274.tex`). Set `core.quotepath=false`.
18. **Opening a folder with no `.tex` files** reports main file `main.tex`,
    which doesn't exist, so the editor is blank with an error toast. It should
    offer "create main.tex".
19. **Diagnostic noise:**
    - **(a)** Every Overfull box becomes an inline pill, including ones under
      1 pt (the thesis gets 5).
    - **(b)** Undefined-citation warnings appear after a fatal error, when
      bibtex never ran (11 of them in the paper).
    - **(c)** An Overfull `\vbox` in Beamer is shown as "Line too wide (…too
      high)" with a line-break hint.
    - **(d)** Overfull boxes in the bibliography (`.bbl`) are pinned to
      unrelated `main.tex` lines.
    - **(e)** Diagnostics have no cap; 2,000 warnings would make 2,000 pills.
20. **CRLF line endings get rewritten** (code reading). The backends keep
    CRLF, but CodeMirror joins lines with `\n`, so the first save rewrites
    every line and the whole file shows as changed in history.
21. **The backends disagree on project names.** The dev server rejects
    Unicode names (`Résumé Ü`); the Rust core accepts them.
22. **Restore removes files created since the target version from disk.** They
    stay in history, which is correct, but the confirmation text should say
    so.

## What works well

- **Line attribution is correct across `\input` and `\include`**, for CRLF
  and Latin-1 sources, on a 20,000-character line, and on line 12392 of a
  5 MB file.
- **"Did you mean" hints** for misspelt commands are right (`\labl`,
  `\textbff`, `\lable`).
- **The mismatched-environment message** is excellent ("\begin{itemize} on
  line 4 is closed by \end{document}").
- **Undefined references** get a precise hint.
- **Unusual file names** (with spaces, Unicode or nested folders) and 5 MB
  files work through the backend; a 5 MB read or write takes under 100 ms.
- **Restore and undo-restore** both work.
- **A newer compile cancels an older one.**
- **Opening a folder with 20,000 files** takes 0.5 s.
- **minted works without `-shell-escape`.**
