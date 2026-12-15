#!/usr/bin/env bash
# Checks how overleafy-session reacts when cage or the editor exits:
# Ctrl+Q (status 0) logs out; an early failure retries with software
# rendering; crashes restart, at most three times in a row.
#   docker run --rm -v "$PWD:/src" overleafy-e2e bash /src/tests/session/restart-test.sh
set -euo pipefail

session="$(cd "$(dirname "$0")/../.." && pwd)/session/overleafy-session"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"

# localectl: no layout. cage: records the renderer it was given, then exits
# with the next status from $work/codes, after $work/delay seconds.
printf '#!/bin/sh\necho "X11 Layout: (unset)"\n' > "$work/bin/localectl"
cat > "$work/bin/cage" <<'SH'
#!/bin/sh
echo "${WLR_RENDERER:-gpu}" >> "$WORK/runs"
code=$(head -n1 "$WORK/codes"); sed -i 1d "$WORK/codes"
sleep "$(cat "$WORK/delay")"
exit "$code"
SH
# The session sleeps a second between tries; skip that here.
# shellcheck disable=SC2016 # written for the stub to expand
printf '#!/bin/sh\n[ "$1" = 1 ] || exec /bin/sleep "$@"\n' > "$work/bin/sleep"
chmod +x "$work/bin/"*

failures=0
check() {
  local name=$1 codes=$2 delay=$3 want_runs=$4 want_exit=$5 got_exit=0
  : > "$work/runs"
  local list
  read -ra list <<< "$codes"
  printf '%s\n' "${list[@]}" > "$work/codes"
  echo "$delay" > "$work/delay"
  env -u WLR_RENDERER PATH="$work/bin:$PATH" WORK="$work" XDG_STATE_HOME="$work/state" sh "$session" || got_exit=$?
  local runs
  runs=$(paste -sd' ' "$work/runs")
  if [[ $runs == "$want_runs" && $got_exit == "$want_exit" ]]; then
    echo "ok   $name: runs [$runs], exit $got_exit"
  else
    echo "FAIL $name: runs [$runs] exit $got_exit, want [$want_runs] exit $want_exit"
    failures=$((failures + 1))
  fi
}

check "Ctrl+Q logs out at once" "0" 0 "gpu" 0
check "no usable GPU: software rendering" "1 0" 0 "gpu pixman" 0
check "a crash later restarts on the GPU" "139 0" 6 "gpu gpu" 0
check "gives up after four failures" "1 1 1 1 1" 0 "gpu pixman pixman pixman" 1
if grep -q "falling back to software rendering" "$work/state/overleafy/session.log"; then
  echo "ok   the fallback is logged"
else
  echo "FAIL no log"
  failures=$((failures + 1))
fi

exit "$failures"
