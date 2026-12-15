# Overleafy

Overleafy is a LaTeX editor for Arch Linux that runs as its own desktop session.
You pick it at the login screen like GNOME or Hyprland, and the editor is the
whole screen. It does one thing: write LaTeX, compile it, and show the PDF.
It is for technical students who want everything Overleaf charges for, offline
and faster ("Overleaf on steroids").

Full design doc (source of truth, may be newer than this file):
https://claude.ai/artifact/44XH2DoEN4VGv5JTMvJg8s

UI design canvas (dark and light screens, the visual target):
https://claude.ai/artifact/1uKrfiexVamiJA6k3bGkjA

## Layout (do not add chrome)

- **One top bar only:** project name, file tabs, command search (Ctrl+K), Git
  state, compile status. Nothing else is permanent.
- **Below it the screen splits 50/50:** code on the left, rendered PDF on the right.
- **No sidebar and no status bar by default.** Files are reached through the tabs
  and Ctrl+P. The Git history and diff view opens as an overlay (Ctrl+G).
  Errors show inline on their source line. The command palette floats over the
  editor only when called.
- **Themes are all or nothing.** Light mode: every surface is light and the PDF
  page is white. Dark mode: every surface is dark and the PDF is inverted (dark
  page, light text). One theme file of tokens drives both. The PDF pane and page
  have their own tokens (below).

## Principles

- **One feature, done properly.** No launcher, browser or notifications. Editing,
  compiling, previewing and versioning only.
- **Instant.** PDF updates within ~1 s of stopping typing on a thesis chapter.
  Compiles never block typing.
- **Fully offline.** Every feature works with no network. TeX Live comes from
  pacman; nothing downloads at compile time.
- **Keyboard-first.** Every action has a key and is in the command palette.
- **Git is the history.** Every project is a Git repo. History, diffs and sync are Git.
- **Premium by default.** Full history, unlimited compile time, Git sync,
  reference search and track changes are all included.
- **Hostable later.** The UI is web tech so a self-hosted web version can reuse it.

## Planned architecture (not final)

- **Shell:** Tauri 2 (Rust backend, web frontend).
- **Editor:** CodeMirror 6 with a LaTeX language mode.
- **PDF:** PDF.js, double-buffered so pages swap without a flash. SyncTeX both ways.
- **Compile:** Tectonic or latexmk (TeX Live from pacman), run in the background
  by the Rust side, with a cached preamble so only the body recompiles.
  Parse the LaTeX log into inline diagnostics.
- **Git:** built in (libgit2 / git2-rs or the git CLI): auto-commit at save points,
  history timeline, diff view, restore, push and pull.
- **Session:** a Wayland kiosk session using `cage`, installed as a
  `/usr/share/wayland-sessions/overleafy.desktop` entry.
- **Packaging:** a PKGBUILD for Arch.

## MVP scope

Editor (highlighting, autocomplete, environment matching, multi-cursor),
instant compile, live PDF preview, SyncTeX, inline errors with fix hints,
file tabs and Ctrl+P file switcher (files, images, .bib), Git built in, command palette,
optional Vim and Emacs keybindings.

**Later:** snippets, citation search (DOI/arXiv/ISBN lookup), templates,
word count and outline, math hover preview, track changes stored in Git,
running code in documents (minted / pythontex), self-hosted web version.

## Visual design tokens

Quiet and dense, like a good terminal theme. All values live in one theme file
so users can ship their own themes.

| Token      | Dark (default) | Light   | Use                       |
|------------|----------------|---------|---------------------------|
| Background | #14161A        | #FAFAF7 | Editor and panel base     |
| Surface    | #1C1F24        | #FFFFFF | Panels, palette, popovers |
| Border     | #2A2E35        | #E3E3DE | 1 px, no shadows          |
| Text       | #E6E6E3        | #1B1D21 | Body and code             |
| Muted      | #8A9099        | #6B7079 | Line numbers, hints       |
| Accent     | #7AA2F7        | #2F5BD3 | Focus, cursor, active tab |
| Success    | #9ECE6A        | #2E7D32 | Compile OK                |
| Warning    | #E0AF68        | #B26A00 | LaTeX warnings            |
| Error      | #F7768E        | #C62828 | LaTeX errors              |
| PDF pane   | #0F1115        | #EFEFEA | Area around the PDF page  |
| PDF page   | #1B1D21        | #FFFFFF | Inverted in dark mode     |
| PDF text   | #E6E6E3        | #1B1D21 | Inverted in dark mode     |

- Type: JetBrains Mono or Iosevka 15 px for code (ligatures off), Inter 13 px for UI.
- Spacing: 4 px grid, 8 px panel gutters, corner radius at most 6 px.
- Motion: 120 ms or less.
- Components: top bar, tab bar, split panes, command palette, inline
  diagnostic, history overlay with diff view, toast (errors only), modal
  (destructive actions only).

## Decisions (from Callum, Dec 2026)

- **Session:** a login-screen session (cage), with the editor as the whole screen.
- **Status in the session:** clock and battery as small muted text at the far
  right of the existing top bar, with no new bar. Wi-Fi, brightness, suspend,
  reboot and shutdown are palette commands.
- **Network is an optional extra.** Git push/pull with in-app remote and SSH
  key setup, and DOI/arXiv/ISBN to BibTeX lookup, are allowed. Every other
  feature must work with no network (e.g. on a flight), and nothing waits on
  the network at compile time.
- **Defaults:** light theme, full TeX Live (texlive-meta), British English
  spell check, minted / -shell-escape off until enabled per project.
- **Priorities:** P0 first (files in and out, file management, multi-file
  projects, bibliographies, never losing work, session controls), then P1
  (spell check, find and outline, templates, snippets, remote setup, minted).

## Still open

- One project at a time, or several open at once?
- Vim mode on or off by default? (off for now)

## Working conventions

- Keep the layout rules above. If a feature seems to need a new permanent panel or bar, ask first.

- Target Arch Linux only. Prefer packages from the official repos or AUR.
- Keep everything offline-capable; never add a runtime network dependency.
- Every user action must be reachable from the keyboard and the command palette.
- Keep UI code free of Tauri-specific calls where practical, so it can be hosted later.
