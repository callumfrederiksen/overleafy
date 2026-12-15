# Overleafy

A LaTeX editor for Arch Linux that runs as its own desktop session. Pick it
at the login screen like GNOME or Hyprland and the editor is the whole
screen: code on the left, the PDF on the right, one bar on top. It does one
thing: write LaTeX, compile it, and show the PDF. Everything works offline.

## Install

On Arch Linux, as a normal user with sudo, from a clone of this repository:

```sh
./install.sh
```

That one command takes a machine with only a terminal to the Overleafy login
screen. It installs TeX Live, the `cage` kiosk compositor and WebKitGTK with
pacman, builds and installs the Overleafy package, and adds the session to
the login screen. On a machine with no login screen it sets up greetd with
tuigreet, defaulting to Overleafy, and starts it. With GDM, SDDM or another
display manager already installed, Overleafy simply appears in its session
list.

| Option | Effect |
|---|---|
| `OVERLEAFY_TEX=standard` | A smaller TeX Live (about 1.5 GB) instead of all of it (texlive-meta, about 4 GB, the default) |
| `OVERLEAFY_NETWORKMANAGER=1` | Use NetworkManager, so Wi-Fi can be joined from the palette (from the next boot) |
| `OVERLEAFY_AUTOLOGIN=1` | Boot straight into Overleafy with no login prompt |
| `OVERLEAFY_START=0` | Install, but don't start the login screen now |
| `OVERLEAFY_REPO=<url>` | Fetch the source when piping the script from curl |

Projects live in `~/Overleafy`. `overleafy ~/some/folder` opens any folder;
`Ctrl+Q` logs out of the session.

## Keys

Every action is in the command palette (`Ctrl+K`), with its key.

| Key | Action |
|---|---|
| `Ctrl+K` | Search commands or files |
| `Ctrl+P` | Go to file (choosing an image inserts `\includegraphics`) |
| `Ctrl+S` | Save, and record a version in Git |
| `Ctrl+Shift+S` | Save a named version |
| `Ctrl+G` | History: versions, diffs, restore (`R`), push (`P`), pull (`L`) |
| `Ctrl+Enter` | Compile now (it also compiles whenever you pause typing) |
| `Ctrl+J` | Show the current line in the PDF; `Ctrl+click` the PDF to jump back |
| `F8` / `Shift+F8` | Next / previous error or warning |
| `Ctrl+Tab`, `Ctrl+W`, `Ctrl+N` | Next tab, close tab, new file |
| `Ctrl+=` `Ctrl+-` `Ctrl+0` | PDF zoom in, out, fit width |
| `Ctrl+\` | Layout: split, editor only, PDF only |
| `Ctrl+Alt+T` | Switch dark and light |
| `Ctrl+O` | Open another project |
| `Ctrl+E` / `Ctrl+Shift+E` | Export the PDF (to a USB drive, Documents…) / again to the same place |
| `Ctrl+Shift+I` | Add files: images, `.bib`, whole folders, from anywhere including USB |
| `F2` | Rename or move the file (references to it are updated) |
| `Ctrl+Shift+Delete` | Delete the file (it stays in history) |
| `Ctrl+Shift+Enter` | Stop a compile that is taking too long |
| `Ctrl+Shift+F` / `Ctrl+Shift+H` | Find in all files / replace in all files (asks first, saves a version) |
| `Ctrl+Shift+O` | Outline: jump to any chapter or section |
| `Ctrl+Shift+C` | Word count: whole document, each chapter, the selection |
| `F7` | Next misspelt word, with suggestions and "add to dictionary" |
| `Ctrl+Shift+J` | Insert a snippet (or type `fig`, `tab`, `eq`, `item`, `frame`… alone on a line) |
| `Ctrl+Shift+B` | Add a reference from a DOI, arXiv id or ISBN (needs the internet) |
| `Ctrl+F11` / `Ctrl+F12` | Brightness down / up (the brightness and volume keys work too) |
| `Ctrl+Q` | Quit (log out of the session) |

On the start screen: `Ctrl+N` new project (article, thesis, research paper,
Beamer slides, lab report, problem sheet or letter), `Ctrl+I` import a folder
or `.zip`, `Ctrl+L` clone from Git.

From the palette: export the project as a `.zip`, choose the main file and
the engine (pdfLaTeX, XeLaTeX, LuaLaTeX; picked automatically otherwise),
allow shell escape for minted, Wi-Fi, volume, suspend, restart, shut down,
set a Git remote and show this computer's SSH key (and save it to a USB
drive, to add to GitHub from another machine), and the spell-check language
(British English by default; install `hunspell-en_us`, `hunspell-de`,
`hunspell-fr-comprehensive` or `hunspell-es_es` for others, or turn it off).

Only two things use the network, and only when you ask: Git push and pull,
and looking up a reference. Everything else works on a plane.

## Never losing work

Edits are written to disk as you type. A version is recorded in Git when
you press `Ctrl+S`, every ten minutes of editing, and before leaving a
project, quitting, restarting, shutting down or the battery running out.
Restoring an old version makes a new version, so it can be undone.

Vim and Emacs keybindings are in the palette.

## How it works

```
cage (Wayland kiosk compositor, started from the login screen)
└── overleafy (Tauri 2)
    ├── web UI (src/): CodeMirror 6, PDF.js, plain TypeScript
    └── Rust core (src-tauri/): the only part that touches disk, TeX and Git
        ├── latexmk + SyncTeX from TeX Live, in a cancellable process group
        └── git CLI for history, save points, restore, push and pull
```

- **Instant compile.** A pause in typing writes edited files and starts
  latexmk; a newer compile kills the older one, and only the latest result
  is shown. The PDF is rendered off screen and swapped in, so it never
  flashes.
- **Readable errors.** The TeX log is parsed (`src/latex/logparser.ts`) into
  plain-English messages with a fix hint, shown on the source line.
- **Git is the history.** Every project is a Git repo. `Ctrl+S` commits;
  restore makes a new commit, so it can always be undone.
- **Hostable later.** The UI only talks to the `Backend` interface
  (`src/backend/api.ts`). The Rust core implements it over Tauri IPC; the
  dev server (`dev-server/server.mjs`) implements it over HTTP.
- **Themes.** `src/styles/theme.css` holds every colour and size. Dark mode
  inverts the PDF page through an SVG filter built from the PDF tokens.

## Develop

Needs Node 20+, TeX Live (`latexmk`, `synctex`) and Git. For the desktop app,
also Rust and WebKitGTK.

```sh
npm install
npm run dev                         # UI in the browser at localhost:5173
node dev-server/server.mjs ~/thesis # or start the backend on a project
npm run tauri dev                   # the desktop app
npm test                            # TypeScript unit tests
cargo test --manifest-path src-tauri/Cargo.toml
```

End-to-end test of the install on a bare Arch Linux (in Docker):

```sh
docker build --platform linux/amd64 -f tests/arch/Dockerfile -t overleafy-e2e .
docker run --rm -v "$PWD/tests/arch/out:/out" overleafy-e2e
```

## Status

Done: editing with LaTeX completion and environment matching, instant
compile, live PDF with SyncTeX both ways, inline errors with hints placed
on the line that caused them, tabs and the file switcher, Git history and
remotes, the command palette, Vim and Emacs modes, and the P0 list: files in
and out (USB, zip, Git), file management, multi-file projects with
automatic main-file and engine detection, bibliographies, never losing
work, and session controls; and the P1 list: spell check (British English),
find and replace across files, outline and word count, templates,
snippets, DOI/arXiv/ISBN lookup, and a cached preamble that makes
recompiles of long documents about 40% faster.

Next: track changes stored in Git, math hover preview, running code in
documents (minted / pythontex), a self-hosted web version.
