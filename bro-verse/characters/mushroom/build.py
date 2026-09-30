"""Mushroom: the red-capped one with cream spots. The cap wobbles on the Antenna pivot.

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/mushroom/build.py -- [--render]
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "kit"))
import kit
from kit import Vector, wave, rise, bump, table

ch = kit.Character("Mushroom", HERE, dict(body="#F1E6D5", limb="#E8705F", cap="#E8705F", spot="#F3E7D6"))
M = ch.mat
CZ = 1.1
CUT = 1.5

head = kit.give(kit.uv_sphere("Body.Mesh", 0.88, (0, 0, CZ), scale=(1, 0.95, 0.9)), M["body"], 180)
ch.add_upper(head)

bm = kit.bmesh.new()
kit.bmesh.ops.create_uvsphere(bm, u_segments=72, v_segments=36, radius=1.0)
kit.bmesh.ops.scale(bm, vec=Vector((1.38, 1.32, 0.98)), verts=bm.verts)
kit.bmesh.ops.translate(bm, vec=Vector((0, 0, 1.33)), verts=bm.verts)
kit.bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=(0, 0, CUT), plane_no=(0, 0, 1), clear_inner=True)
kit.bmesh.ops.holes_fill(bm, edges=[e for e in bm.edges if e.is_boundary])
cap = kit.mesh_from_bmesh("Cap", bm)
kit.soften(cap, 0.09, 30, 5)
kit.give(cap, M["cap"], 45)

caster = kit.Caster([cap])
spots = []
for i, (az, el, r) in enumerate([(-32, 30, 0.3), (38, 34, 0.26), (0, 70, 0.22), (-78, 20, 0.22), (86, 16, 0.2),
                                  (180, 45, 0.26), (135, 22, 0.22), (-140, 26, 0.24), (-4, 8, 0.15)]):
    a, e = math.radians(az), math.radians(el)
    d = Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e)))
    loc, n = caster.cast(Vector((0, 0, CUT + 0.1)) + d * 5, -d)
    spot = kit.give(kit.uv_sphere(f"Cap.Spot{i}", r, loc - n * r * 0.09, 32, 16, scale=(1, 0.2, 1)), M["spot"], 180)
    kit.face_outward(spot, n)
    spots.append(spot)
ch.set_antenna((0, 0, CUT), [cap] + spots)
kit.log("body done")

face = kit.Caster([head])
ch.tile_eyes(face, 0.27, CZ + 0.02, 0.19, 0.23, d=0.1, bevel=0.06)
ch.mouth(face, CZ - 0.15, size=0.8)

for side, sx in (("L", 1), ("R", -1)):
    ch.hand(side, (sx * 0.3, 0, CZ - 0.05), (sx * 0.98, -0.12, CZ - 0.38), (0.36, 0.34, 0.36), M["limb"], rot=(-6, 24, -8), bevel=0.08)
    ch.foot(side, (sx * 0.34, -0.05, 0.16), (0.42, 0.46, 0.32), M["limb"], bevel=0.09)
ch.wave_up = 80

ch.finish("Bounce", 40, lambda t: dict(
    lift=0.32 * abs(math.sin(2 * math.pi * t / 40)), squash=0.1 * (1 - abs(math.sin(2 * math.pi * t / 40))) - 0.03,
    ant=(14 * wave(t, 20), 10 * wave(t, 40), 0), hl=(0, -40 * abs(math.sin(2 * math.pi * t / 40)), 0),
    hr=(0, 40 * abs(math.sin(2 * math.pi * t / 40)), 0), talk=True, mouth=0.6, blink=0.3),
    blurb="Friendly to everyone. Bounces when happy, which is most of the time.")
