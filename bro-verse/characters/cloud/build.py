"""Cloud: the sleepy puffy one. Blobby body from metaballs, closed eyes, floats when happy.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/cloud/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Cloud", HERE, dict(body="#C4D6F6", limb="#4F6FDB"))
M = ch.mat
CZ = 1.0

body = kit.metaball_mesh("Body.Mesh", [
    (0.0, 0, CZ - 0.05, 1.15), (-0.82, 0, CZ - 0.2, 0.9), (0.82, 0, CZ - 0.2, 0.9),
    (-0.42, 0, CZ + 0.42, 0.85), (0.36, 0, CZ + 0.5, 0.9), (-1.05, 0, CZ + 0.05, 0.7), (1.05, 0, CZ + 0.08, 0.7),
])
body.data.transform(kit.Matrix.Diagonal((1, 0.78, 1, 1)))
kit.give(body, M["body"], 180)
ch.add_upper(body)
kit.log("body done")

face = kit.Caster([body])
ch.arc_eyes(face, 0.42, CZ + 0.08, 0.13, 0.07)
ch.mouth(face, CZ - 0.1, size=0.8)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.55, 0, 0.62), (sx * 1.18, -0.28, 0.36), (0.42, 0.42, 0.42), M["limb"], rot=(-6, 20, -10))
    ch.foot(side, (sx * 0.45, -0.18, 0.17), (0.5, 0.52, 0.34), M["limb"])
ch.wave_up = 72

ch.finish("Float", 80, lambda t: dict(
    lift=0.38 * rise(t, 80), body=(0, 0, 5 * wave(t, 80), 0, 0), squash=-0.04 * rise(t, 40),
    hl=(0, -34 * rise(t, 80), 0), hr=(0, 34 * rise(t, 80), 0), fl=(0, 0, 12 * rise(t, 80)), fr=(0, 0, 12 * rise(t, 80))),
    overrides={"Idle": (96, lambda t: dict(
        lift=0.035 * rise(t, 96), body=(0.01 * rise(t, 48), 0, 1.5 * wave(t, 96), 0, 0), squash=-0.015 * rise(t, 48),
        hl=(0, -5 * wave(t, 96), 0), hr=(0, -5 * wave(t, 96), 0)))},
    blurb="Mostly asleep. Wakes up to float over and say something kind.")
