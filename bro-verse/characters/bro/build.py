"""Bro: the purple round one with the antenna. See kit/kit.py for the shared rig and clips.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/bro/build.py -- [--render] [--anim-previews]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Bro", HERE, dict(body="#A98CDD", limb="#7458D6", stalk="#8466C9"))
M = ch.mat
R, FOOT_H, BODY_Z = 1.0, 0.34, 1.13
C = Vector((0, 0, BODY_Z))

body = kit.give(kit.uv_sphere("Body.Mesh", R, C), M["body"], 50)
visor = ch.panel(body, lambda g: kit.rounded_rect(1.42 + 2 * g, 1.10 + 2 * g, 0.40 + g, 0, BODY_Z + 0.03), M["visor"])
ch.add_upper(body, visor)
kit.log("body done")

face = kit.Caster([visor])
ch.tile_eyes(face, 0.35, BODY_Z, 0.25, 0.30)
ch.mouth(face, BODY_Z - 0.17)
kit.log("face done")

stalk = kit.tube("Antenna.Stalk", [C + Vector(p) for p in [(0.0, 0.03, 0.95), (0.0, 0.0, 1.08), (0.05, -0.03, 1.19), (0.13, -0.05, 1.25)]], 0.048, M["stalk"])
ball = kit.give(kit.uv_sphere("Antenna.Ball", 0.17, C + Vector((0.155, -0.055, 1.36)), 48, 24), M["body"], 180)
ch.set_antenna(C + Vector((0, 0, R - 0.03)), [stalk, ball])

# --- crown: Bro runs the crew. A gold band with five points; the antenna pokes out the middle. ---
gold = kit.material("Bro_Gold", "#F2C14E", rough=0.32, spec=0.6, coat=0.3)
gold.node_tree.nodes["Principled BSDF"].inputs["Metallic"].default_value = 0.55
gem = kit.material("Bro_Gem", "#E0527A", rough=0.15, coat=0.8)
bm = kit.bmesh.new()
SEG, PTS, CR, Z0, LOW, HIGH = 80, 5, 0.43, BODY_Z + 0.86, 0.17, 0.36
bottom, top = [], []
for i in range(SEG):
    th = kit.TAU * i / SEG
    frac = (PTS * (th - 1.5 * math.pi) / kit.TAU + 0.5) % 1.0     # 0.5 = a point; one faces the front (-Y)
    h = LOW + (HIGH - LOW) * max(0.0, 1 - 2 * abs(frac - 0.5)) ** 1.3
    bottom.append(bm.verts.new((CR * math.cos(th), CR * math.sin(th), Z0)))
    top.append(bm.verts.new((CR * 1.04 * math.cos(th), CR * 1.04 * math.sin(th), Z0 + h)))
for i in range(SEG):
    j = (i + 1) % SEG
    bm.faces.new((bottom[i], bottom[j], top[j], top[i]))
bmesh_crown = kit.mesh_from_bmesh("Crown", bm)
sol = bmesh_crown.modifiers.new("thick", "SOLIDIFY")
sol.thickness = 0.055
sol.offset = 0
kit.apply_modifiers(bmesh_crown)
kit.soften(bmesh_crown, 0.012, 40)
crown = kit.give(bmesh_crown, gold, 40)
parts = [crown]
for k in range(PTS):
    th = 1.5 * math.pi + kit.TAU * k / PTS
    ball = kit.give(kit.uv_sphere(f"Crown.Tip{k}", 0.05, (CR * 1.04 * math.cos(th), CR * 1.04 * math.sin(th), Z0 + HIGH + 0.02), 24, 12), gold, 180)
    parts.append(ball)
jewel = kit.give(kit.uv_sphere("Crown.Gem", 0.065, (0, -CR - 0.03, Z0 + 0.09), 32, 16, scale=(1, 0.5, 1)), gem, 180)
parts.append(jewel)
for p in parts:
    kit.set_origin(p, Vector((0, 0, BODY_Z)))                  # tilt around the head's centre
    p.rotation_euler = (math.radians(-5), math.radians(8), 0)   # worn at a slight jaunty angle
ch.add_upper(*parts)

for side, sx in (("L", 1), ("R", -1)):
    # Pivot at the body's centre: rotating it slides the hand around the sphere like an arm.
    ch.hand(side, C, C + Vector((sx * 1.08, -0.1, -0.5)), (0.42, 0.4, 0.42), M["limb"], rot=(-8, 34, -12))
    ch.foot(side, (sx * 0.31, -0.05, FOOT_H / 2), (0.5, 0.56, FOOT_H), M["limb"])

# Special: antenna spin. The antenna whirls around twice while he bounces with wide eyes.
ch.finish("Antenna Spin", 48, lambda t: dict(
    body=(0.03 * rise(t, 12), 0, 2 * wave(t, 24), 0, 0), squash=0.03 * rise(t, 12),
    ant=(8 * wave(t, 12), 0, 720 * t / 48), hl=(0, -20, 0), hr=(0, 20, 0),
    eye=(0, 0.015), talk=True, mouth=0.35 + 0.25 * rise(t, 16)),
    blurb="The king. You talk to Bro; he sends the right friend to do the work.")
