"""Sprout: the calm green one with a leaf on top and a cream belly with a button.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/sprout/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Sprout", HERE, dict(body="#79C9A0", limb="#5FB287", belly="#EFEBDF", button="#5CC6C4", leaf="#5DB88B"))
M = ch.mat
CZ = 1.45

body = kit.capsule("Body.Mesh", 0.95, 0.5, (0, 0, CZ))
body.data.materials.append(M["body"])
body.data.materials.append(M["belly"])
for p in body.data.polygons:
    if p.center.z < 0.02:        # object space: everything below the middle is the belly
        p.material_index = 1
kit.smooth(body, 50)
visor = ch.panel(body, lambda g: kit.rounded_rect(1.2 + 2 * g, 0.8 + 2 * g, 0.3 + g, 0, CZ + 0.46), M["visor"])
ch.add_upper(body, visor)
kit.log("body done")

face = kit.Caster([visor])
ch.tile_eyes(face, 0.3, CZ + 0.48, 0.2, 0.25, d=0.1, bevel=0.06)
ch.mouth(face, CZ + 0.3, size=0.85)
belly = kit.Caster([body])
loc, n = belly.hit(0, CZ - 0.42)
button = kit.give(kit.uv_sphere("Button", 0.14, loc - n * 0.03, 32, 16, scale=(1, 0.55, 1)), M["button"], 180)
kit.face_outward(button, n)
ch.add_upper(button)

stem = kit.tube("Leaf.Stem", [Vector((0, 0, CZ + 1.15)), Vector((0, 0, CZ + 1.3)), Vector((0, -0.02, CZ + 1.4))], 0.05, M["leaf"])
leaves = []
for side, sx in (("L", 1), ("R", -1)):
    leaf = kit.give(kit.uv_sphere(f"Leaf.{side}", 1.0, (sx * 0.27, -0.02, CZ + 1.5), 40, 20, scale=(0.3, 0.09, 0.17)), M["leaf"], 180)
    leaf.rotation_euler = (0, math.radians(-sx * 32), 0)
    leaves.append(leaf)
ch.set_antenna((0, 0, CZ + 1.18), [stem] + leaves)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.35, 0, CZ - 0.1), (sx * 1.1, -0.05, CZ - 0.42), (0.42, 0.4, 0.42), M["limb"], rot=(-8, 28, -10))
    ch.foot(side, (sx * 0.4, -0.02, 0.18), (0.5, 0.54, 0.36), M["limb"])
ch.wave_up = 78

ch.finish("Grow", 60, lambda t: dict(
    squash=-0.13 * rise(t, 60), lift=0.05 * rise(t, 60), ant=(0, 0, 360 * t / 60),
    hl=(0, -55 * rise(t, 60), 0), hr=(0, 55 * rise(t, 60), 0), blink=0.3 * rise(t, 60)),
    blurb="Patient. Remembers everything and grows a little every day.")
