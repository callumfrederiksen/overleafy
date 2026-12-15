#!/usr/bin/env bash
# Runs inside the overleafy-e2e image. Compiles one project exactly as the
# Rust core does (src-tauri/src/compile.rs: same latexmk flags and env),
# twice: cold, then warm after a one-line edit, like a user pausing typing.
#
#   compile-case.sh <label> <main-file> <edit-file|-> <path: session|plain> <timeout-s> [mkdirs]
#
# "mkdirs" pre-creates the project's subfolders inside the build folder, a
# workaround for \include{dir/file} under -outdir, so the rest of a
# project can still be tested while that bug is open.
#
# Reads /work/<label>, compiles a copy in /tmp (bind mounts from macOS are
# slow enough to distort timings), and writes the log, PDF and a result
# line back to /work/<label>/.result.
set -uo pipefail
label=$1 main=$2 edit=$3 pathmode=$4 limit=$5 prep=${6:-}

src=/work/$label
dir=/tmp/w/$label
rm -rf "$dir"; mkdir -p /tmp/w; cp -a "$src" "$dir"
cd "$dir" || exit 1

if [[ $pathmode == session ]]; then
  # What a login session gets from /etc/profile.d/perlbin.sh.
  export PATH="$PATH:/usr/bin/site_perl:/usr/bin/vendor_perl:/usr/bin/core_perl"
fi

if [[ $prep == mkdirs ]]; then
  find . -type d -not -path './.overleafy*' -not -path './.git*' -exec mkdir -p .overleafy/build/{} \;
fi

compile() {
  local start end code
  start=$(date +%s.%N)
  max_print_line=10000 error_line=254 half_error_line=238 \
    timeout --kill-after=5 "$limit" setsid latexmk -pdf -synctex=1 -interaction=nonstopmode \
    -file-line-error -outdir=.overleafy/build "$main" </dev/null >"/tmp/w/$label.stdout" 2>&1
  code=$?
  end=$(date +%s.%N)
  printf '%s %s' "$code" "$(echo "$end - $start" | bc 2>/dev/null || awk "BEGIN{print $end-$start}")"
}

read -r cold_code cold_s <<<"$(compile)"
warm_code=- warm_s=-
if [[ $edit != - && $cold_code != 124 && $cold_code != 137 ]]; then
  printf '\n%% edited by the test at %s\n' "$(date +%s)" >>"$edit"
  read -r warm_code warm_s <<<"$(compile)"
fi

stem=$(basename "$main" .tex)
log=.overleafy/build/$stem.log
pdf=.overleafy/build/$stem.pdf
pages=$(grep -aoE 'Output written on .* \(([0-9]+) page' "$log" 2>/dev/null | grep -oE '[0-9]+ page' | grep -oE '[0-9]+' | tail -1)
mkdir -p "$src/.overleafy/build"
cp -f "$log" "$src/.overleafy/build/" 2>/dev/null
cp -f "/tmp/w/$label.stdout" "$src/.overleafy/build/latexmk.stdout"
[[ -f $pdf ]] && cp -f "$pdf" "$src/.overleafy/build/"
[[ -f .overleafy/build/$stem.blg ]] && cp -f ".overleafy/build/$stem.blg" "$src/.overleafy/build/"
printf 'label=%s cold_code=%s cold_s=%s warm_code=%s warm_s=%s pdf=%s pages=%s\n' \
  "$label" "$cold_code" "$cold_s" "$warm_code" "$warm_s" "$([[ -f $pdf ]] && echo yes || echo no)" "${pages:-0}" \
  | tee "$src/.result"
