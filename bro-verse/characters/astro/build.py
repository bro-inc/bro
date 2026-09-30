"""Astro: the blue astronaut-bot. Helmet head with a white-rimmed visor, ear muffs, antenna.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/astro/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Astro", HERE, dict(body="#3E6EE0", limb="#3A66D6", white="#EEEDEF"), body_pivot=(0, 0, 0.3))
M = ch.mat
HZ = 1.72

torso = kit.give(kit.rounded_box("Torso", (0.9, 0.66, 0.66), 0.2, 6, (0, 0, 0.74)), M["body"], 50)
head = kit.give(kit.rounded_box("Body.Mesh", (1.5, 1.25, 1.24), 0.42, 10, (0, 0, HZ)), M["body"], 50)
visor = ch.panel(head, lambda g: kit.rounded_rect(1.0 + 2 * g, 0.76 + 2 * g, 0.26 + g, 0, HZ), M["visor"], depth=0.035)
# The white rim: a frame standing proud of the helmet surface, around the visor.
rim = kit.displaced_copy(head, 0.035, "Rim")
ring = kit.prism("tmp_ring", kit.rounded_rect(1.24, 0.98, 0.36, 0, HZ), -50.0, 0.2)
hole = kit.prism("tmp_hole", kit.rounded_rect(1.04, 0.8, 0.27, 0, HZ), -51.0, 0.3)
kit.boolean(ring, hole, "DIFFERENCE")
kit.delete(hole)
kit.boolean(rim, ring, "INTERSECT")
kit.delete(ring)
kit.soften(rim, 0.012, 40)
rim.data.materials.clear()
kit.give(rim, M["white"], 50)
ch.add_upper(torso, head, rim, visor)
for side, sx in (("L", 1), ("R", -1)):
    muff = kit.give(kit.cylinder_x(f"Muff.{side}", 0.3, 0.2, (sx * 0.76, 0.02, HZ)), M["white"], 50)
    ch.add_upper(muff)
plate = kit.give(kit.rounded_box("Chest", (0.3, 0.08, 0.24), 0.035, 4, (0, -0.33, 0.8)), M["white"], 50)
ch.add_upper(plate)
kit.log("body done")

face = kit.Caster([visor])
ch.tile_eyes(face, 0.24, HZ + 0.04, 0.2, 0.25, d=0.1, bevel=0.06)
ch.mouth(face, HZ - 0.15, size=0.8)

stalk = kit.tube("Antenna.Stalk", [Vector((0, 0, HZ + 0.58)), Vector((0, 0, HZ + 0.75)), Vector((0, 0, HZ + 0.9))], 0.04, M["body"])
ball = kit.give(kit.uv_sphere("Antenna.Ball", 0.13, (0, 0, HZ + 0.98), 40, 20), M["white"], 180)
ch.set_antenna((0, 0, HZ + 0.6), [stalk, ball])

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.34, 0, 0.98), (sx * 0.64, -0.02, 0.72), (0.32, 0.32, 0.32), M["limb"], rot=(0, 10, 0), bevel=0.08)
    ch.foot(side, (sx * 0.24, -0.03, 0.17), (0.36, 0.44, 0.34), M["limb"], bevel=0.09)
ch.wave_up = 120
ch.cheer_up = 115

ch.finish("Zero-G", 90, lambda t: dict(
    lift=0.6 * rise(t, 90), body=(0, 6 * rise(t, 90), 5 * wave(t, 45), 360 * t / 90, 0),
    hl=(10 * wave(t, 30), -75 * rise(t, 90), 0), hr=(-10 * wave(t, 30), 75 * rise(t, 90), 0),
    fl=(0, 0.06 * rise(t, 90), 20 * rise(t, 90) * wave(t, 30)), fr=(0, 0.06 * rise(t, 90), -20 * rise(t, 90) * wave(t, 30)),
    ant=(10 * wave(t, 22.5), 0, 0), talk=True, mouth=0.55, blink=0.3 * rise(t, 90)),
    blurb="Explorer. Treats every new website like a new planet.")
