#!/bin/sh
# Rebuild every character (pass --render / --anim-previews to also render previews).
#   sh bro-verse/build_all.sh [--render]
cd "$(dirname "$0")/.." || exit 1
BLENDER=/Applications/Blender.app/Contents/MacOS/Blender
for c in bro cloud star sprout mushroom triangle astro cat; do
  "$BLENDER" -b -P "bro-verse/characters/$c/build.py" -- "$@" > "/tmp/bro-verse-$c.log" 2>&1 \
    && echo "ok    $c" || { echo "FAIL  $c (see /tmp/bro-verse-$c.log)"; }
done
