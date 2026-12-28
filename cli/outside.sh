#!/usr/bin/env bash
# Uses the Blood packages from a new project, added with the commands in README.md but at a pushed commit.
# Usage: cli/outside.sh COMMIT
set -euo pipefail
readme=$(cd "$(dirname "$0")/.." && pwd)/README.md
commit=$1
dir=$(mktemp -d)
trap 'chmod -R u+w "$dir"; rm -rf "$dir"' EXIT
cd "$dir"
blood new outside
cd outside

mapfile -t adds < <(sed -n 's/^blood pkg add \(github:[^@ ]*\)@[^ ]* \(.*\)$/\1 \2/p' "$readme")
[ ${#adds[@]} = 2 ] || { echo "README.md has ${#adds[@]} commands to add packages, not 2" >&2; exit 1; }
for add in "${adds[@]}"; do
  read -ra words <<< "$add"
  blood pkg add "${words[@]}" --rev "$commit"
done
# round_trip names image.Error directly.
blood pkg add image

cat > main_tests.blood <<'BLOOD'
namespace outside

priv fn round_trip() -> bool needs { std.tasks.Tasks } fails { jxl.Error, jxl.DecodeError, image.Error } {
    let pixels: Vec<u8> = []
    for i in 0..1024u64 { pixels.push(if i % 4 == 3 { 255 } else { (i % 251).to_u8() }) }
    let file = jxl.encode(pixels, 16, 16, jxl.distance_for_quality(100.0), b"")?
    let png = jxl.convert.to_png(file, 1000)?
    let again = jxl.convert.convert(png, 0, jxl.distance_for_quality(100.0), 1000)?
    jxl.decode(again, 1000)?.rgba == pixels
}

test "on one thread" { provide { std.tasks.Tasks.Deterministic } { assert round_trip()? } }

test "on all cores" { provide { std.tasks.PoolTasks } { assert round_trip()? } }
BLOOD
blood test
