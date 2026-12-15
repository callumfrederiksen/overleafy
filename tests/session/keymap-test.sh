#!/usr/bin/env bash
# Checks the keyboard layout overleafy-session hands to cage for various
# `localectl status` outputs. Needs xkbcli (libxkbcommon), e.g. in the Arch
# end-to-end image:
#   docker run --rm -v "$PWD:/src" overleafy-e2e bash /src/tests/session/keymap-test.sh
set -euo pipefail

session="$(cd "$(dirname "$0")/../.." && pwd)/session/overleafy-session"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT

# Stand-ins: localectl prints $FAKE_STATUS; cage prints what it was given.
cat > "$bin/localectl" <<'SH'
#!/bin/sh
printf '%b\n' "$FAKE_STATUS"
SH
cat > "$bin/cage" <<'SH'
#!/bin/sh
echo "${XKB_DEFAULT_LAYOUT:-<none>}/${XKB_DEFAULT_VARIANT:-<none>}"
SH
chmod +x "$bin/localectl" "$bin/cage"

failures=0
expect() {
  local name=$1 status=$2 want=$3 got
  got=$(env -u XKB_DEFAULT_LAYOUT -u XKB_DEFAULT_VARIANT PATH="$bin:$PATH" FAKE_STATUS="$status" sh "$session")
  if [[ $got == "$want" ]]; then
    echo "ok   $name: $got"
  else
    echo "FAIL $name: got $got, want $want"
    failures=$((failures + 1))
  fi
}

expect "X11 layout set" "   System Locale: LANG=en_GB.UTF-8\n       VC Keymap: uk\n      X11 Layout: gb" "gb/<none>"
expect "layout and variant" "      X11 Layout: us\n     X11 Variant: intl" "us/intl"
expect "unset X11, UK console (the reported bug)" "       VC Keymap: uk\n      X11 Layout: (unset)" "gb/<none>"
expect "n/a X11, German console" "       VC Keymap: de-latin1\n      X11 Layout: n/a" "de/<none>"
expect "nothing set" "       VC Keymap: (unset)\n      X11 Layout: (unset)" "<none>/<none>"
expect "invalid layout name" "      X11 Layout: nonsense" "<none>/<none>"
expect "valid layout, bad variant" "      X11 Layout: gb\n     X11 Variant: (unset)" "gb/<none>"

[[ $failures -eq 0 ]] && echo "all keymap cases pass" || exit 1
