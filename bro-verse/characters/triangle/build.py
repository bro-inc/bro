"""Triangle: the sharp, precise one. A rounded triangle prism with a triangular face panel.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/triangle/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Triangle", HERE, dict(body="#8F6BDA", limb="#6E4FC8"))
M = ch.mat
CZ = 1.12

outline = kit.rounded_poly([(1.22, CZ - 0.8), (0, CZ + 1.28), (-1.22, CZ - 0.8)], 0.32, 12)
body = kit.give(kit.prism("Body.Mesh", outline, -0.32, 0.32, bevel=0.17, segments=6), M["body"], 50)

TRI = [(0.74, -0.52), (0.0, 0.74), (-0.74, -0.52)]
CEN = sum(p[1] for p in TRI) / 3
def tri_panel(g):
    f = 1 + g / 0.42
    return kit.rounded_poly([(x * f, CZ - 0.02 + CEN + (z - CEN) * f) for x, z in TRI], 0.2 + g, 12)
visor = ch.panel(body, tri_panel, M["visor"], depth=0.03)
ch.add_upper(body, visor)
kit.log("body done")

face = kit.Caster([visor])
ch.tile_eyes(face, 0.2, CZ - 0.14, 0.16, 0.2, d=0.09, bevel=0.05, sink=0.02)
ch.mouth(face, CZ - 0.31, size=0.7)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.5, 0, CZ - 0.3), (sx * 1.2, -0.08, CZ - 0.48), (0.36, 0.34, 0.36), M["limb"], rot=(-6, 20, -8), bevel=0.08)
    ch.foot(side, (sx * 0.46, -0.02, 0.17), (0.42, 0.44, 0.34), M["limb"], bevel=0.09)
ch.wave_up = 85
ch.cheer_up = 80

ch.finish("Tip-Tap", 48, lambda t: dict(
    body=(0.03 * abs(wave(t, 24)), 0, 16 * wave(t, 48), 0, 0),
    fl=(0, 0.1 * max(0.0, -wave(t, 48)), 0), fr=(0, 0.1 * max(0.0, wave(t, 48)), 0),
    hl=(0, -30 - 20 * wave(t, 48), 0), hr=(0, 30 - 20 * wave(t, 48), 0), talk=True, mouth=0.4 + 0.3 * rise(t, 12)),
    blurb="Precise about everything. Tip-taps side to side when a plan comes together.")
