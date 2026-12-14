#!/usr/bin/env bash
# Launches the installed Overleafy under a headless cage, waits for the
# first compile, and saves a screenshot to /out/overleafy.png.
set -euo pipefail

for f in /usr/bin/overleafy /usr/bin/overleafy-session /usr/share/wayland-sessions/overleafy.desktop /etc/greetd/config.toml; do
  [[ -e $f ]] || { echo "missing: $f"; exit 1; }
done
grep -q overleafy-session /etc/greetd/config.toml
echo "installed files: ok"

# A project, as New project would make it.
project="$HOME/Overleafy/demo"
mkdir -p "$project"
sed 's/{{title}}/Hello from Arch/' "$HOME/overleafy/templates/article/main.tex" > "$project/main.tex"

export XDG_RUNTIME_DIR=/tmp/xdg-runtime
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
export WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1
export WLR_HEADLESS_OUTPUTS=1
export GDK_BACKEND=wayland WEBKIT_DISABLE_DMABUF_RENDERER=1

dbus-run-session -- cage -d -- overleafy "$project" > /tmp/cage.log 2>&1 &
cage_pid=$!

# Wait for the compiled PDF (proves latexmk ran from the app), then give
# the UI a moment to draw it.
for _ in $(seq 1 180); do
  [[ -f $project/.overleafy/view/main.pdf ]] && break
  kill -0 $cage_pid 2>/dev/null || { cat /tmp/cage.log; exit 1; }
  sleep 1
done
[[ -f $project/.overleafy/view/main.pdf ]] || { echo "no PDF after 180 s"; cat /tmp/cage.log; exit 1; }
echo "compile from the app: ok"
[[ -d $project/.git ]] && echo "project is a git repo: ok"
sleep 15

socket=$(find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'wayland-*' ! -name '*.lock' | head -1)
WAYLAND_DISPLAY="$(basename "$socket")" grim /out/overleafy.png
echo "screenshot: /out/overleafy.png"
kill $cage_pid
