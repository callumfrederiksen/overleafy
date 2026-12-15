#!/usr/bin/env bash
# Compiles every persona project and edge case through Overleafy's real
# compile path (latexmk with the Rust core's flags) on Arch, in the
# overleafy-e2e image, then parses each log with the app's own parser.
#
#   tests/e2e/run-projects.sh [label-filter]
#
# Needs: Docker with the overleafy-e2e image (see tests/arch/Dockerfile).
# Output: tests/e2e/out/results.tsv and tests/e2e/out/diagnostics.json.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tests="$(dirname "$here")"
repo="$(dirname "$tests")"
out="$here/out"
filter="${1:-}"
limit="${OVERLEAFY_TEST_TIMEOUT:-120}"

python3 -I "$here/generate-edge-cases.py"
rm -rf "$out/work"; mkdir -p "$out/work"

cases=()
while IFS=$'\t' read -r label source main edit pathmode expect prep; do
  [[ -z $label || $label == \#* ]] && continue
  [[ -n $filter && $label != *$filter* ]] && continue
  if [[ $source == generated/* ]]; then from="$out/$source"; else from="$tests/$source"; fi
  cp -R "$from" "$out/work/$label"
  rm -rf "$out/work/$label/.overleafy"
  cases+=("$label $main $edit $pathmode $expect ${prep:-}")
done < "$here/cases.tsv"

script=""
for c in "${cases[@]}"; do
  read -r label main edit pathmode _ prep <<<"$c"
  script+="bash /e2e/compile-case.sh '$label' '$main' '$edit' '$pathmode' '$limit' '${prep:-}'; "
done

docker run --rm --platform linux/amd64 \
  -v "$out/work:/work" -v "$here:/e2e:ro" \
  overleafy-e2e bash -c "$script"

{
  printf 'label\texpect\tcold_code\tcold_s\twarm_code\twarm_s\tpdf\tpages\n'
  for c in "${cases[@]}"; do
    read -r label _ _ _ expect _ <<<"$c"
    line=$(cat "$out/work/$label/.result" 2>/dev/null || echo "label=$label")
    get() { sed -nE "s/.*$1=([^ ]*).*/\1/p" <<<"$line"; }
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$expect" "$(get cold_code)" "$(get cold_s)" \
      "$(get warm_code)" "$(get warm_s)" "$(get pdf)" "$(get pages)"
  done
} > "$out/results.tsv"
column -t -s $'\t' "$out/results.tsv"

# Diagnostics as the app would show them inline.
(cd "$repo" && OVERLEAFY_E2E_OUT="$out" npx vitest run tests/e2e/diagnostics.e2e.test.ts --reporter=dot >/dev/null 2>&1 || true)
echo "diagnostics: $out/diagnostics.md"
