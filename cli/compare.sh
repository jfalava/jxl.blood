#!/usr/bin/env bash
# Runs all suites on the working tree, and compares it with an earlier commit: files, pixels, memory and speed. Each
# is built with the version of Blood it names, so after an upgrade this shows whether anything changed. It takes about
# four minutes on four cores.
# Usage: cli/compare.sh [COMMIT, default HEAD] [FILES for wasm/same.mjs], with what .agents/setup installs
set -euo pipefail
cd "$(dirname "$0")/.."
commit=${1:-HEAD}
files=("${@:2}")
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
old=$logs/old
mkdir "$old"
git archive "$commit" | tar x -C "$old"

build() (
  cd "$1" && mkdir -p out &&
    BLOOD_TOOLCHAIN=$(sed -n 's/.*toolchain: "\([^"]*\)".*/\1/p' workspace.blood) &&
    export BLOOD_TOOLCHAIN BLOOD_TOOLCHAIN_AUTO=1 &&
    blood pkg fetch &&
    blood build bjxl.main -o out/bjxl &&
    blood build jxl.wasm.c_convert --emit cdylib --target wasm32-unknown-unknown -o out/jxl.wasm
)

# Runs a command, and then shows its name, how it went, how long it took and the end of what it printed.
suite() {
  local began=$SECONDS result=ok
  "${@:2}" > "$logs/$1" 2>&1 || { result=FAILED; touch "$logs/failed"; }
  printf '== %s: %s, %s s\n%s\n' "$1" "$result" $((SECONDS - began)) "$(tail -n 40 "$logs/$1")"
}

suite "old build" build "$old" &
suite "new build" build .
wait
[ ! -e "$logs/failed" ] || exit 1

# This one takes longest and only one core, so it runs next to the others. Those use all cores, so they go one by one:
# together they would slow each other down until tests run out of time.
suite check.mjs node wasm/check.mjs out/jxl.wasm out/bjxl &
suite "blood test" bash -c "blood check && blood test"
# Both take one core. They fail only far above the memory that these files need, so compare their last lines.
suite "fuzz.mjs on the old build" node wasm/fuzz.mjs "$old/out/jxl.wasm" &
fuzz=$!
suite fuzz.mjs node wasm/fuzz.mjs out/jxl.wasm
wait "$fuzz"
suite speed.mjs node cli/speed.mjs "$old/out/bjxl" out/bjxl
suite same.mjs node wasm/same.mjs "$old" 100 "${files[@]}"
wait
suite "speed.mjs --times" node cli/speed.mjs "$old/out/bjxl" out/bjxl --times
[ ! -e "$logs/failed" ]
