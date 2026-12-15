#!/usr/bin/env bash
# Overleafy installer: takes an Arch Linux machine, even a bare one with
# only a terminal, to the Overleafy session in one command.
#
#   ./install.sh                      from a clone of this repository
#   curl -fsSL <url>/install.sh | OVERLEAFY_REPO=<git url> bash
#
# It installs the dependencies with pacman (TeX Live included, so compiles
# never need the network), builds and installs the Overleafy package, adds
# the session to the login screen and, on a machine with no login screen,
# sets one up (greetd + tuigreet) and starts it.
#
# Options, as environment variables:
#   OVERLEAFY_TEX=standard   install a smaller TeX Live set (~1.5 GB)
#                            instead of all of it (texlive-meta, ~4 GB);
#                            some journal classes and languages are then missing
#   OVERLEAFY_NETWORKMANAGER=1
#                            switch this machine to NetworkManager (from iwd or
#                            systemd-networkd) so Wi-Fi can be chosen inside
#                            Overleafy; takes effect after a restart
#   OVERLEAFY_AUTOLOGIN=1    boot straight into Overleafy as this user,
#                            without a login prompt
#   OVERLEAFY_START=0        set everything up but do not start the login
#                            screen now
#   OVERLEAFY_REPO=<url>     where to fetch the source when not run from a
#                            clone

set -euo pipefail

TEX_MODE="${OVERLEAFY_TEX:-full}"
USE_NM="${OVERLEAFY_NETWORKMANAGER:-0}"
AUTOLOGIN="${OVERLEAFY_AUTOLOGIN:-0}"
START="${OVERLEAFY_START:-1}"
REPO="${OVERLEAFY_REPO:-}"

bold=$'\033[1m'
reset=$'\033[0m'
step() { printf '\n%s==> %s%s\n' "$bold" "$*" "$reset"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf '\n%serror:%s %s\n' "$bold" "$reset" "$*" >&2
  exit 1
}

# ---------- checks ----------

[[ -f /etc/arch-release ]] || die "Overleafy installs on Arch Linux only."

if [[ $EUID -eq 0 ]]; then
  die "Run this as your normal user, not root (makepkg refuses to build as root).
    On a fresh install, create a user first:
      useradd -m -G wheel yourname && passwd yourname
      EDITOR=nano visudo     # uncomment: %wheel ALL=(ALL:ALL) ALL
    then log in as that user and run this again."
fi

command -v sudo >/dev/null || die "sudo is needed. As root: pacman -S sudo, then allow your user in visudo."
sudo -v || die "Your user needs sudo rights."
# Keep sudo alive for the whole install (the build takes a while).
while true; do
  sudo -n true 2>/dev/null
  sleep 50
  kill -0 "$$" 2>/dev/null || exit
done &
SUDO_KEEPALIVE=$!
trap 'kill $SUDO_KEEPALIVE 2>/dev/null || true' EXIT

has_systemd() { [[ -d /run/systemd/system ]]; }

# ---------- packages ----------

BASE=(base-devel git)
RUNTIME=(webkit2gtk-4.1 gtk3 cage mesa udisks2 libarchive openssh brightnessctl hunspell-en_gb)
BUILD=(rust nodejs npm)
TEX=(texlive-basic texlive-bin texlive-binextra texlive-latex texlive-latexrecommended
  texlive-latexextra texlive-fontsrecommended texlive-mathscience texlive-pictures
  texlive-bibtexextra biber)
[[ $TEX_MODE == full ]] && TEX+=(texlive-meta)

# A machine with no display manager gets greetd + tuigreet. Decide now so
# every download happens before the long build: a network drop after it
# (a laptop lid closing) cannot leave the install half done.
display_manager=""
if has_systemd && systemctl is-enabled display-manager.service >/dev/null 2>&1; then
  display_manager="$(basename "$(readlink -f /etc/systemd/system/display-manager.service)" .service)"
fi
LOGIN=()
if [[ -z $display_manager || $display_manager == greetd ]]; then
  LOGIN=(greetd greetd-tuigreet)
fi

step "Installing dependencies with pacman"
note "TeX Live (${TEX_MODE}), the Wayland kiosk compositor cage, WebKitGTK and the build tools."
# Wi-Fi inside Overleafy goes through NetworkManager. A machine already on
# it is fine; one on iwd or systemd-networkd is only switched when asked,
# since changing the network stack mid-install could cut the connection.
NETWORK=()
nm_active=0
if has_systemd && systemctl is-enabled NetworkManager.service >/dev/null 2>&1; then
  nm_active=1
fi
if [[ $USE_NM == 1 && $nm_active == 0 ]]; then
  NETWORK=(networkmanager)
fi

# A mirror that drops connections partway through a few GB of TeX Live
# should not end the install: pacman keeps what it fetched, so each retry
# only downloads what is still missing.
for attempt in 1 2 3 4; do
  if sudo pacman -Syu --needed --noconfirm "${BASE[@]}" "${RUNTIME[@]}" "${BUILD[@]}" "${TEX[@]}" "${LOGIN[@]}" "${NETWORK[@]}"; then
    break
  fi
  [[ $attempt == 4 ]] && die "pacman could not download every package. Check the connection (or /etc/pacman.d/mirrorlist), then run this again: it carries on where it stopped."
  note "Some downloads failed (a busy mirror or a dropped connection). Trying again in $((attempt * 10)) s; finished downloads are kept."
  sleep $((attempt * 10))
done

# ---------- source ----------

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [[ -n $script_dir && -f $script_dir/packaging/PKGBUILD ]]; then
  SRC="$script_dir"
else
  [[ -n $REPO ]] || die "Not run from a clone of Overleafy. Clone it first, or set OVERLEAFY_REPO=<git url>."
  SRC="${XDG_CACHE_HOME:-$HOME/.cache}/overleafy/src"
  step "Fetching Overleafy from $REPO"
  if [[ -d $SRC/.git ]]; then
    git -C "$SRC" pull --ff-only
  else
    rm -rf "$SRC"
    git clone --depth 1 "$REPO" "$SRC"
  fi
fi

# ---------- build and install ----------

step "Building Overleafy"
note "First builds take several minutes (Rust and the web UI)."
WORK="$(mktemp -d)"
trap 'kill $SUDO_KEEPALIVE 2>/dev/null || true; rm -rf "$WORK"' EXIT
mkdir -p "$WORK/overleafy"
# Package the working tree as it is, uncommitted changes included, minus
# build output.
tar -C "$SRC" \
  --exclude=./node_modules --exclude=./dist --exclude=./src-tauri/target \
  --exclude=./src-tauri/gen --exclude=./.git --exclude=./packaging/src --exclude=./packaging/pkg \
  -cf - . | tar -C "$WORK/overleafy" -xf -
tar -C "$WORK" -czf "$WORK/overleafy-src.tar.gz" overleafy
rm -rf "$WORK/overleafy"
cp "$SRC/packaging/PKGBUILD" "$WORK/"
(cd "$WORK" && makepkg --force --syncdeps --install --noconfirm --needed --nocheck)

mkdir -p "$HOME/Overleafy"

# ---------- network ----------

if [[ ${#NETWORK[@]} -gt 0 ]] && has_systemd; then
  step "Switching to NetworkManager for Wi-Fi"
  for other in iwd systemd-networkd dhcpcd; do
    if systemctl is-enabled "$other.service" >/dev/null 2>&1; then
      sudo systemctl disable "$other.service"
      note "Disabled $other (from the next boot)."
    fi
  done
  sudo systemctl enable NetworkManager.service
  note "NetworkManager starts at the next boot; Wi-Fi is then in Ctrl+K, Wi-Fi."
elif [[ $nm_active == 0 ]]; then
  note "Wi-Fi inside Overleafy needs NetworkManager. This machine uses something else,"
  note "so Overleafy leaves it alone. To switch: OVERLEAFY_NETWORKMANAGER=1 ./install.sh"
fi

# ---------- login screen ----------

step "Adding Overleafy to the login screen"

if [[ ${#LOGIN[@]} -eq 0 ]]; then
  note "Found $display_manager. Overleafy is now in its session list:"
  note "log out and pick ${bold}Overleafy${reset} at the login screen."
  START=0
else
  if [[ $AUTOLOGIN == 1 ]]; then
    initial="
[initial_session]
command = \"overleafy-session\"
user = \"$USER\"
"
  else
    initial=""
  fi
  sudo tee /etc/greetd/config.toml >/dev/null <<EOF
# Written by the Overleafy installer.
[terminal]
vt = 1

[default_session]
command = "tuigreet --time --remember --remember-session --asterisks --sessions /usr/share/wayland-sessions --cmd overleafy-session"
user = "greeter"
$initial
EOF
  note "Login screen: greetd with tuigreet, defaulting to the Overleafy session."
  [[ $AUTOLOGIN == 1 ]] && note "Autologin: this machine boots straight into Overleafy as $USER."
  if has_systemd; then
    sudo systemctl enable greetd.service >/dev/null
    sudo systemctl set-default graphical.target >/dev/null
  fi
fi

# ---------- done ----------

step "Overleafy is installed"
note "Projects live in ~/Overleafy. In the editor: Ctrl+K for every command,"
note "Ctrl+Q to log out. Your keyboard layout comes from: localectl set-x11-keymap <layout>"

if [[ $START == 1 ]] && has_systemd; then
  note ""
  note "Starting the login screen in 5 seconds (Ctrl+C to stay in this terminal)..."
  sleep 5
  # Takes over tty1; this terminal's session may end here, which is fine.
  sudo systemctl start greetd.service
elif [[ $START == 1 ]]; then
  note "No systemd here, so nothing was started. Run overleafy-session from a TTY."
fi
