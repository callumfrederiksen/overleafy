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

# 1. The session: the app under cage, as overleafy-session runs it. Its own
#    compile producing a PDF proves the UI booted and drove the Rust core.
export XDG_RUNTIME_DIR=/tmp/xdg-runtime
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
export WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1
export GDK_BACKEND=wayland WEBKIT_DISABLE_DMABUF_RENDERER=1

dbus-run-session -- cage -d -- overleafy "$project" > /tmp/cage.log 2>&1 &
cage_pid=$!
for _ in $(seq 1 180); do
  [[ -f $project/.overleafy/view/main.pdf ]] && break
  kill -0 $cage_pid 2>/dev/null || { cat /tmp/cage.log; exit 1; }
  sleep 1
done
[[ -f $project/.overleafy/view/main.pdf ]] || { echo "no PDF after 180 s"; cat /tmp/cage.log; exit 1; }
echo "app under cage compiled the project: ok"
[[ -d $project/.git ]] && echo "project is a git repo: ok"
kill $cage_pid
wait $cage_pid 2>/dev/null || true

# 2. The screenshot. Without a GPU, cage's software renderer gives WebKit
#    nothing to draw with, so the picture is taken under Xvfb, which has
#    Mesa's software GL.
Xvfb :9 -screen 0 1440x900x24 > /dev/null 2>&1 &
xvfb_pid=$!
sleep 1
DISPLAY=:9 GDK_BACKEND=x11 dbus-run-session -- overleafy "$project" > /tmp/app.log 2>&1 &
app_pid=$!
sleep 20
DISPLAY=:9 import -window root /out/overleafy.png
echo "screenshot: /out/overleafy.png"
kill $app_pid $xvfb_pid
