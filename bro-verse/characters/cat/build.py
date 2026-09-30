"""Cat: the boxy lavender cat with pointy ears, whiskers and a blocky tail (the Antenna pivot).
Its front legs are the Hand pivots and its back legs are the Feet.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/cat/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Cat", HERE, dict(body="#B48CE6", limb="#A57BDD", ear="#DDA6EE"), body_pivot=(0, 0, 0.36))
M = ch.mat
CZ = 0.92

body = kit.give(kit.rounded_box("Body.Mesh", (1.45, 1.25, 1.2), 0.24, 8, (0, 0, CZ)), M["body"], 50)
ch.add_upper(body)
for side, sx in (("L", 1), ("R", -1)):
    ear = kit.give(kit.pyramid(f"Ear.{side}", 0.32, 0.46, (sx * 0.44, 0.02, CZ + 0.78)), M["body"], 40)
    inner = kit.give(kit.pyramid(f"Ear.{side}.Inner", 0.19, 0.28, (sx * 0.44, -0.12, CZ + 0.74)), M["ear"], 40)
    inner.scale = (1, 0.5, 1)
    ch.add_upper(ear, inner)
kit.log("body done")

face = kit.Caster([body])
ch.tile_eyes(face, 0.3, CZ + 0.06, 0.2, 0.24, d=0.1, bevel=0.06)
ch.mouth(face, CZ - 0.16, size=0.9, style="w")
for side, sx in (("L", 1), ("R", -1)):
    for k, (z0, z1) in enumerate(((CZ - 0.08, CZ - 0.02), (CZ - 0.2, CZ - 0.22))):
        pts = [face.pt(sx * (0.46 + 0.2 * i / 4), z0 + (z1 - z0) * i / 4, 0.004) for i in range(5)]
        ch.add_upper(kit.tube(f"Whisker.{side}{k}", pts, 0.016, M["ink"]))

segs = []
for i, (p, r) in enumerate([((0.78, 0.55, CZ - 0.05), 20), ((0.98, 0.6, CZ + 0.16), 35), ((1.1, 0.62, CZ + 0.42), 55)]):
    seg = kit.give(kit.rounded_box(f"Tail.{i}", (0.28, 0.28, 0.3), 0.08, 4, p), M["body"], 50)
    seg.rotation_euler = (0, math.radians(r), 0)
    segs.append(seg)
ch.set_antenna((0.62, 0.52, CZ - 0.2), segs)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.42, -0.3, 0.4), (sx * 0.42, -0.3, 0.19), (0.34, 0.36, 0.4), M["limb"], bevel=0.09)
    ch.foot(side, (sx * 0.42, 0.34, 0.19), (0.34, 0.36, 0.4), M["limb"], bevel=0.09)
ch.wave_up = 70
ch.cheer_up = 35

ch.finish("Pounce", 48, lambda t: dict(
    squash=table(t, [0, 12, 16, 28, 34, 48], [0, 0.14, -0.08, -0.04, 0.12, 0]),
    body=(0, table(t, [0, 12, 20, 30, 48], [0, 10, -8, 4, 0]), 0, 0, 0),
    lift=table(t, [0, 13, 21, 30, 48], [0, 0, 0.5, 0, 0]),
    hl=(table(t, [0, 12, 18, 28, 36, 48], [0, 10, -55, -40, 0, 0]), 0, 0),
    hr=(table(t, [0, 12, 18, 28, 36, 48], [0, 10, -55, -40, 0, 0]), 0, 0),
    ant=(table(t, [0, 14, 22, 34, 48], [0, 25, -20, 10, 0]), 20 * wave(t, 24), 0),
    talk=14 <= t <= 32, mouth=0.7),
    overrides={"Idle": (96, lambda t: dict(
        body=(0.015 * rise(t, 96), 0, 1.0 * wave(t, 96), 0, 0), squash=-0.01 * rise(t, 96),
        ant=(4 * wave(t, 48), 18 * wave(t, 32), 0), blink=bump(t, 70, 4)))},
    blurb="Aloof, secretly the most helpful. Tail never stops.")
