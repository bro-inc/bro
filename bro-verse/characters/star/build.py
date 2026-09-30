"""Star: the bright, bouncy one. A puffy five-point star with a face panel.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/star/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Star", HERE, dict(body="#F7D23E", limb="#EDBE1C"))
M = ch.mat
CZ = 1.28

outline = kit.rounded_poly(kit.star_points(1.3, 0.72, 0, CZ), [0.22, 0.12] * 5, 8)
body = kit.give(kit.prism("Body.Mesh", outline, -0.36, 0.36, bevel=0.2, segments=6), M["body"], 50)
visor = ch.panel(body, lambda g: kit.rounded_rect(1.12 + 2 * g, 0.74 + 2 * g, 0.26 + g, 0, CZ - 0.04), M["visor"], depth=0.03)
ch.add_upper(body, visor)
kit.log("body done")

face = kit.Caster([visor])
ch.tile_eyes(face, 0.24, CZ, 0.19, 0.23, d=0.1, bevel=0.06, sink=0.02)
ch.mouth(face, CZ - 0.18, size=0.8)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.4, 0, CZ - 0.2), (sx * 0.98, -0.1, CZ - 0.5), (0.36, 0.34, 0.36), M["limb"], rot=(-6, 18, -8), bevel=0.08)
    ch.foot(side, (sx * 0.52, -0.02, 0.17), (0.38, 0.42, 0.34), M["limb"], bevel=0.08)
ch.wave_up = 80
ch.cheer_up = 85

ch.finish("Spin", 48, lambda t: dict(
    lift=0.4 * math.sin(math.pi * t / 48), body=(0, 0, 0, 360 * t / 48, 0), squash=-0.05 * math.sin(math.pi * t / 48),
    hl=(0, -60 * math.sin(math.pi * t / 48), 0), hr=(0, 60 * math.sin(math.pi * t / 48), 0),
    talk=True, mouth=0.75, blink=0.3),
    blurb="Never not excited. Will spin at the slightest good news.")
