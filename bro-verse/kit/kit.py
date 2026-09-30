"""Shared Blender toolkit for the Bro-verse characters.

Every character's build.py imports this, builds its own shapes with the helpers below, then calls
`Character.finish()`, which adds the shared animation clips, exports the glb and saves the .blend.
Run a character with (no Blender UI needed):

    /Applications/Blender.app/Contents/MacOS/Blender -b -P bro-verse/characters/<name>/build.py -- [--render]

Every character shares one rig contract, so the web page can drive all of them the same way:

    <Name>              root, origin on the floor. Move/turn THIS to walk them around.
      Foot.L / Foot.R   feet (for the cat: the back legs)
      Body              pivot near the base: bob / tilt / squash the whole upper body
        Antenna         accessory pivot (antenna, leaves, mushroom cap, cat tail; empty if none)
        Eye.L / Eye.R   blink = scale Z, look = move
        Mouth.Smile     resting mouth (scaled to 0 while talking)
        Mouth.Open      talking mouth; shape key "Open" 0..1 = how open (drive from audio level)
        Hand.L / Hand.R hand pivots (for the cat: the front legs); Hand.L (+X) is the waver

Clips (glTF animations): Idle, Talk, Walk, Listen, Think, Wave, Jump, Special. Each loops and
keys the full channel set, so any clip cross-fades into any other cleanly. "Special" is each
character's own move; its display name goes in <slug>.json next to the glb.
"""
import json
import math
import os
import sys
import time

import bpy
import bmesh
from mathutils import Vector, Matrix, Euler
from mathutils.bvhtree import BVHTree

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
TAU = math.tau
T0 = time.time()
_TAG = ["kit"]


def log(msg):
    print(f"[{_TAG[0]} {time.time() - T0:6.1f}s] {msg}", flush=True)


def lin(hexstr):
    """sRGB hex -> linear RGBA (what Blender's colour inputs expect)."""
    h = hexstr.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return (*out, 1.0)


# Shared by every character: face ink, eye shine, tongue.
INK = "#3F2767"
TONGUE = "#E88AA5"
CREAM = "#EDE3D6"


# ---------------------------------------------------------------------------------------------
# Scene + object helpers

def link(obj):
    bpy.context.scene.collection.objects.link(obj)
    return obj


def activate(obj):
    for o in bpy.context.selected_objects:
        o.select_set(False)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)


def apply_modifiers(obj):
    activate(obj)
    for m in list(obj.modifiers):
        bpy.ops.object.modifier_apply(modifier=m.name)


def mesh_from_bmesh(name, bm):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    return link(bpy.data.objects.new(name, me))


def smooth(obj, angle=35):
    for p in obj.data.polygons:
        p.use_smooth = True
    obj.data.set_sharp_from_angle(angle=math.radians(angle))


def delete(obj):
    bpy.data.objects.remove(obj, do_unlink=True)


def material(name, hexstr, rough=0.6, spec=0.35, coat=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = lin(hexstr)
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Specular IOR Level"].default_value = spec
    bsdf.inputs["Coat Weight"].default_value = coat
    bsdf.inputs["Coat Roughness"].default_value = 0.35
    return m


def give(obj, mat, angle=60):
    obj.data.materials.append(mat)
    smooth(obj, angle)
    return obj


def uv_sphere(name, radius, loc=(0, 0, 0), segs=72, rings=36, scale=(1, 1, 1)):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=radius)
    bmesh.ops.scale(bm, vec=Vector(scale), verts=bm.verts)
    obj = mesh_from_bmesh(name, bm)
    obj.location = loc
    return obj


def capsule(name, radius, straight, loc, segs=72, rings=36, top_scale=1.0):
    """A vertical capsule: a sphere split at the equator with `straight` of cylinder between."""
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=rings, radius=radius)
    for v in bm.verts:
        if v.co.z > 1e-6:
            v.co.z = v.co.z * top_scale + straight / 2
        elif v.co.z < -1e-6:
            v.co.z -= straight / 2
    obj = mesh_from_bmesh(name, bm)
    obj.location = loc
    return obj


def rounded_box(name, size, bevel, segments=6, loc=(0, 0, 0)):
    """Box of `size` (x, y, z) with every edge rounded by `bevel` (the cube hands/feet/eyes)."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segments, profile=0.5, affect="EDGES", clamp_overlap=True)
    obj = mesh_from_bmesh(name, bm)
    obj.location = loc
    return obj


def cylinder_x(name, radius, depth, loc, bevel=0.05):
    """A short rounded cylinder lying along X (ear muffs)."""
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=40, radius1=radius, radius2=radius, depth=depth)
    bmesh.ops.rotate(bm, cent=Vector(), matrix=Matrix.Rotation(math.pi / 2, 3, "Y"), verts=bm.verts)
    rim = [e for e in bm.edges if len(e.link_faces) == 2 and abs(e.link_faces[0].normal.dot(e.link_faces[1].normal)) < 0.5]
    bmesh.ops.bevel(bm, geom=rim, offset=bevel, segments=5, profile=0.5, affect="EDGES", clamp_overlap=True)
    obj = mesh_from_bmesh(name, bm)
    obj.location = loc
    return obj


def pyramid(name, base, height, loc, bevel=0.03):
    """Square pyramid pointing up (cat ears)."""
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=4, radius1=base, radius2=0.02, depth=height)
    bmesh.ops.rotate(bm, cent=Vector(), matrix=Matrix.Rotation(math.pi / 4, 3, "Z"), verts=bm.verts)
    bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=4, profile=0.5, affect="EDGES", clamp_overlap=True)
    obj = mesh_from_bmesh(name, bm)
    obj.location = loc
    return obj


def metaball_mesh(name, balls, resolution=0.035, threshold=0.6):
    """Blobby union of spheres -> mesh. balls = [(x, y, z, radius), ...] in world space."""
    mb = bpy.data.metaballs.new(name)
    mb.resolution = resolution
    mb.render_resolution = resolution
    mb.threshold = threshold
    for x, y, z, r in balls:
        el = mb.elements.new()
        el.co = (x, y, z)
        el.radius = r
    obj = link(bpy.data.objects.new(name, mb))
    activate(obj)
    bpy.ops.object.convert(target="MESH")
    obj = bpy.context.view_layer.objects.active
    obj.name = name
    return obj


def boolean(target, cutter, op):
    m = target.modifiers.new(f"bool_{op}", "BOOLEAN")
    m.operation = op
    m.object = cutter
    m.solver = "EXACT"
    apply_modifiers(target)


def soften(obj, width=0.014, angle=30, segments=3):
    b = obj.modifiers.new("soften", "BEVEL")
    b.limit_method = "ANGLE"
    b.angle_limit = math.radians(angle)
    b.width = width
    b.segments = segments
    apply_modifiers(obj)


def displaced_copy(obj, amount, name):
    """A copy of `obj` pushed `amount` along its (smooth) vertex normals: an offset shell."""
    bpy.context.view_layer.update()
    o = link(bpy.data.objects.new(name, obj.data.copy()))
    o.matrix_world = obj.matrix_world.copy()
    for p in o.data.polygons:
        p.use_smooth = True
    m = o.modifiers.new("offset", "DISPLACE")
    m.mid_level = 0.0
    m.strength = amount
    m.direction = "NORMAL"
    apply_modifiers(o)
    return o


def face_outward(obj, direction):
    """Point the object's -Y axis (its 'front') along `direction`."""
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = Vector((0, -1, 0)).rotation_difference(direction.normalized())


def parent_keep(child, parent):
    """Parent without moving the child in world space."""
    bpy.context.view_layer.update()
    mw = child.matrix_world.copy()
    child.parent = parent
    bpy.context.view_layer.update()
    child.matrix_world = mw


def empty(name, loc, parent=None, size=0.15):
    e = link(bpy.data.objects.new(name, None))
    e.empty_display_type = "PLAIN_AXES"
    e.empty_display_size = size
    e.location = loc
    if parent:
        parent_keep(e, parent)
    return e


def set_origin(obj, point):
    """Move an object's origin to world `point` without moving its mesh."""
    point = Vector(point)
    obj.data.transform(Matrix.Translation(-(point - obj.location)), shape_keys=True)
    obj.location = point


def tube(name, points, radius, mat, res=6, cyclic=False):
    """A smooth capped tube along a spline through `points` (world coords)."""
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions = "3D"
    cu.bevel_depth = radius
    cu.bevel_resolution = res
    cu.use_fill_caps = True
    sp = cu.splines.new("NURBS")
    sp.points.add(len(points) - 1)
    for p, co in zip(sp.points, points):
        p.co = (*co, 1.0)
    sp.use_endpoint_u = True
    sp.use_cyclic_u = cyclic
    sp.order_u = min(4, len(points))
    sp.resolution_u = 24
    obj = link(bpy.data.objects.new(name, cu))
    activate(obj)
    bpy.ops.object.convert(target="MESH")
    obj = bpy.context.view_layer.objects.active
    obj.data.materials.append(mat)
    smooth(obj, 60)
    return obj


# ---------------------------------------------------------------------------------------------
# 2D outlines (x, z) and prisms extruded from them along Y (front = -Y)

def rounded_poly(pts, r, seg=8):
    """Fillet every corner of a CCW polygon with radius r (a number, or one per corner)."""
    out = []
    n = len(pts)
    for i in range(n):
        P, A, B = Vector(pts[i]), Vector(pts[i - 1]), Vector(pts[(i + 1) % n])
        u, v = (A - P).normalized(), (B - P).normalized()
        ang = math.acos(max(-1.0, min(1.0, u.dot(v))))
        rr = r[i] if isinstance(r, (list, tuple)) else r
        t = rr / math.tan(ang / 2)
        c = P + (u + v).normalized() * (rr / math.sin(ang / 2))
        p1, p2 = P + u * t, P + v * t
        a1 = math.atan2(p1.y - c.y, p1.x - c.x)
        a2 = math.atan2(p2.y - c.y, p2.x - c.x)
        d = (a2 - a1 + math.pi) % TAU - math.pi
        for k in range(seg + 1):
            a = a1 + d * k / seg
            out.append((c.x + rr * math.cos(a), c.y + rr * math.sin(a)))
    return out


def rounded_rect(w, h, r, cx=0.0, cz=0.0, seg=10):
    return rounded_poly([(cx + w / 2, cz - h / 2), (cx + w / 2, cz + h / 2), (cx - w / 2, cz + h / 2), (cx - w / 2, cz - h / 2)],
                        min(r, w / 2 - 1e-3, h / 2 - 1e-3), seg)


def star_points(outer, inner, cx=0.0, cz=0.0, n=5):
    pts = []
    for i in range(2 * n):
        a = math.pi / 2 + math.pi * i / n
        rad = outer if i % 2 == 0 else inner
        pts.append((cx + rad * math.cos(a), cz + rad * math.sin(a)))
    return pts


def prism(name, outline, y0, y1, bevel=0.0, segments=5):
    """Extrude a 2D (x, z) outline from y0 (front) to y1 (back); optionally round the rims."""
    bm = bmesh.new()
    front = [bm.verts.new((x, y0, z)) for x, z in outline]
    back = [bm.verts.new((x, y1, z)) for x, z in outline]
    bm.faces.new(front)
    bm.faces.new(list(reversed(back)))
    n = len(outline)
    for i in range(n):
        bm.faces.new((front[i], back[i], back[(i + 1) % n], front[(i + 1) % n]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if bevel > 0:
        rims = [e for e in bm.edges if abs(e.verts[0].co.y - e.verts[1].co.y) < 1e-6]
        bmesh.ops.bevel(bm, geom=rims, offset=bevel, segments=segments, profile=0.5, affect="EDGES", clamp_overlap=True)
    return mesh_from_bmesh(name, bm)


# ---------------------------------------------------------------------------------------------
# Surfaces: ray-cast from the front so face parts sit on any body shape

class Caster:
    def __init__(self, objs):
        bpy.context.view_layer.update()
        verts, polys = [], []
        for o in objs:
            mw = o.matrix_world
            base = len(verts)
            verts += [mw @ v.co for v in o.data.vertices]
            polys += [[base + i for i in p.vertices] for p in o.data.polygons]
        self.tree = BVHTree.FromPolygons(verts, polys)

    def hit(self, x, z):
        loc, n, _, _ = self.tree.ray_cast(Vector((x, -50.0, z)), Vector((0, 1, 0)))
        if loc is None:
            raise ValueError(f"no surface in front at x={x:.3f} z={z:.3f}")
        if n.y > 0:
            n = -n
        return loc, n.normalized()

    def pt(self, x, z, off=0.0):
        loc, n = self.hit(x, z)
        return loc + n * off

    def cast(self, origin, direction):
        loc, n, _, _ = self.tree.ray_cast(Vector(origin), Vector(direction).normalized())
        if loc is None:
            raise ValueError(f"no surface from {origin}")
        if n.dot(Vector(direction)) > 0:
            n = -n
        return loc, n.normalized()


# ---------------------------------------------------------------------------------------------
# Animation curve helpers

def wave(t, period, phase=0.0):
    return math.sin(TAU * t / period + phase)


def rise(t, period):
    """0 -> 1 -> 0 over one period, eased."""
    return 0.5 - 0.5 * math.cos(TAU * t / period)


def bump(t, at, half):
    d = abs(t - at)
    return 0.0 if d >= half else 0.5 + 0.5 * math.cos(math.pi * d / half)


def table(t, frames, values):
    """Eased interpolation through (frame, value) pairs."""
    for (f0, v0), (f1, v1) in zip(zip(frames, values), zip(frames[1:], values[1:])):
        if f0 <= t <= f1:
            u = (t - f0) / (f1 - f0)
            u = u * u * (3 - 2 * u)
            return v0 + (v1 - v0) * u
    return values[-1]


MOUTH_FLAP = [0.25, 0.95, 0.4, 1.0, 0.3, 0.75, 0.2, 0.9, 0.45, 0.85, 0.3, 0.6, 0.25]


# ---------------------------------------------------------------------------------------------

class Character:
    def __init__(self, name, here, colors, body_pivot=(0, 0, 0.18)):
        _TAG[0] = name.lower()
        bpy.ops.wm.read_factory_settings(use_empty=True)
        self.scene = bpy.context.scene
        self.scene.render.fps = 30
        self.name = name
        self.slug = name.lower()
        self.here = here
        self.col = dict(ink=INK, tongue=TONGUE, shine="#FFFFFF", visor=CREAM, floor="#F4F2F0")
        self.col.update(colors)
        self.mat = dict(
            ink=material(f"{name}_Ink", self.col["ink"], rough=0.22, coat=0.4),
            tongue=material(f"{name}_Tongue", self.col["tongue"], rough=0.45),
            shine=material(f"{name}_Shine", self.col["shine"], rough=0.2),
            visor=material(f"{name}_Visor", self.col["visor"], rough=0.75, spec=0.3),
        )
        for k, v in colors.items():
            if k not in self.mat:
                self.mat[k] = material(f"{name}_{k.title()}", v, rough=0.68)
        self.root = empty(name, (0, 0, 0), size=0.4)
        self.body = empty("Body", body_pivot, self.root)
        self.antenna = None
        self.eyes, self.hands, self.feet = {}, {}, {}
        self.smile = self.mouth_open = None
        self.upper = []          # meshes that hang off the Body pivot
        self.wave_up = 64        # how far Hand.L swings up for Wave (depends on where the pivot is)
        self.cheer_up = 60       # both hands up in Jump

    def mat_for(self, key):
        return self.mat[key]

    def add_upper(self, *objs):
        self.upper.extend(objs)
        return objs[0] if len(objs) == 1 else objs

    # --- faces ---
    def panel(self, body_obj, outline_fn, mat, depth=0.034, prefix="Visor"):
        """Cut a shallow pocket in `body_obj` and set a panel into it (leaves a thin groove).
        outline_fn(grow) -> 2D (x, z) outline, grown outward by `grow`."""
        c_y = body_obj.matrix_world.translation.y + 0.0
        inner = displaced_copy(body_obj, -depth, "tmp_inner")
        big = prism("tmp_big", outline_fn(0.0), -50.0, c_y + 0.2)
        boolean(big, inner, "DIFFERENCE")
        delete(inner)
        shell = displaced_copy(body_obj, -depth * 0.45, prefix)
        small = prism("tmp_small", outline_fn(-0.018), -50.0, c_y + 0.2)
        boolean(shell, small, "INTERSECT")
        delete(small)
        boolean(body_obj, big, "DIFFERENCE")
        delete(big)
        soften(body_obj, 0.012, 30)
        smooth(body_obj, 50)
        soften(shell, 0.010, 40)
        shell.data.materials.clear()
        shell.data.materials.append(mat)
        smooth(shell, 50)
        return shell

    def tile_eyes(self, face, x, z, w, h, d=0.12, bevel=0.075, sink=0.025):
        for side, sx in (("L", 1), ("R", -1)):
            loc, n = face.hit(sx * x, z)
            eye = give(rounded_box(f"Eye.{side}", (w, d, h), bevel), self.mat["ink"])
            eye.location = loc - n * sink
            face_outward(eye, n)
            s = w / 0.25
            shine = give(rounded_box(f"Eye.{side}.Shine", (0.062 * s, 0.03, 0.07 * s), 0.024 * s, 4), self.mat["shine"])
            shine.parent = eye
            shine.location = (0.045 * s, -d / 2 - 0.004, 0.055 * s)
            self.eyes[side] = eye
            self.upper.append(eye)

    def arc_eyes(self, face, x, z, half_w, dip, radius=0.028):
        """Closed, sleepy eyes: little downward arcs."""
        for side, sx in (("L", 1), ("R", -1)):
            pts = [face.pt(sx * x - half_w + 2 * half_w * i / 8, z - dip * math.sin(math.pi * i / 8), 0.004) for i in range(9)]
            eye = tube(f"Eye.{side}", pts, radius, self.mat["ink"])
            set_origin(eye, face.pt(sx * x, z - dip * 0.5))
            self.eyes[side] = eye
            self.upper.append(eye)

    def mouth(self, face, z, size=1.0, style="smile"):
        """Resting mouth (smile or cat 'w') plus the talking mouth with its "Open" shape key."""
        s = size
        pts = []
        if style == "w":
            hw, dip = 0.12 * s, 0.07 * s
            for i in range(17):
                t = i / 16
                pts.append(face.pt(-hw + 2 * hw * t, z + 0.006 - dip * abs(math.sin(TAU * t)), 0.004))
        else:
            for i in range(9):
                t = i / 8
                pts.append(face.pt(-0.095 * s + 0.19 * s * t, z + 0.006 - 0.085 * s * math.sin(math.pi * t) - 0.012 * s * (t - 0.5), 0.004))
        self.smile = tube("Mouth.Smile", pts, 0.024 * s, self.mat["ink"])
        anchor = face.pt(0.0, z)
        set_origin(self.smile, anchor)

        hw, depth = 0.125 * s, 0.15 * s
        top_n, bot_n = 10, 18
        outline = []
        for i in range(top_n):
            t = i / (top_n - 1)
            outline.append((-hw + 2 * hw * t, z + 0.006 * s * (1 - (2 * t - 1) ** 2) - 0.004 * s * t))
        for i in range(1, bot_n):
            th = math.pi * i / bot_n
            outline.append((hw * math.cos(th), z - 0.004 * s - depth * math.sin(th)))
        tongue = [(0.062 * s * math.cos(TAU * i / 20), z - 0.118 * s + 0.033 * s * math.sin(TAU * i / 20)) for i in range(20)]
        top = z + 0.003 * s

        def closed(xz):
            x, zz = xz
            return (x, top + (zz - top) * 0.1)

        bm = bmesh.new()
        full, shut = [], []

        def slab(points, f_off, b_off, mat_index):
            vs = []
            for off in (f_off, b_off):
                ring = []
                for p in points:
                    ring.append(bm.verts.new(face.pt(p[0], p[1], off)))
                    full.append(face.pt(p[0], p[1], off))
                    cp = closed(p)
                    shut.append(face.pt(cp[0], cp[1], off))
                vs.append(ring)
            fr, bk = vs
            f = bm.faces.new(fr); f.material_index = mat_index
            b = bm.faces.new(list(reversed(bk))); b.material_index = mat_index
            n = len(points)
            for i in range(n):
                q = bm.faces.new((fr[i], bk[i], bk[(i + 1) % n], fr[(i + 1) % n]))
                q.material_index = mat_index

        slab(outline, 0.010, -0.012, 0)
        slab(tongue, 0.013, 0.004, 1)
        bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) > 4])
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        obj = mesh_from_bmesh("Mouth.Open", bm)
        obj.data.materials.append(self.mat["ink"])
        obj.data.materials.append(self.mat["tongue"])
        # verts keep creation order through triangulate (no verts are added)
        for v, co in zip(obj.data.vertices, shut):
            v.co = co
        obj.shape_key_add(name="Basis")
        key = obj.shape_key_add(name="Open")
        for kv, co in zip(key.data, full):
            kv.co = co
        set_origin(obj, anchor)
        obj.scale = (0.001, 0.001, 0.001)   # hidden at rest; talking clips scale it up to 1
        self.mouth_open = obj
        self.upper += [self.smile, obj]

    # --- limbs ---
    def hand(self, side, pivot, pos, size, mat, rot=(0, 0, 0), bevel=0.1):
        sx = 1 if side == "L" else -1
        pv = empty(f"Hand.{side}", Vector(pivot), self.body)
        cube = give(rounded_box(f"Hand.{side}.Mesh", size, bevel), mat)
        cube.location = Vector(pos)
        cube.rotation_euler = Euler((math.radians(rot[0]), math.radians(sx * rot[1]), math.radians(sx * rot[2])))
        parent_keep(cube, pv)
        self.hands[side] = pv
        return cube

    def foot(self, side, pos, size, mat, bevel=0.11):
        f = give(rounded_box(f"Foot.{side}", size, bevel), mat)
        f.location = Vector(pos)
        f.parent = self.root
        self.feet[side] = f
        return f

    def set_antenna(self, pivot, parts):
        self.antenna = empty("Antenna", Vector(pivot), self.body)
        for p in parts:
            parent_keep(p, self.antenna)

    # --- animation ---
    def _rig(self):
        for o in self.upper:
            if o.parent is None:
                parent_keep(o, self.body)
        if self.antenna is None:
            self.antenna = empty("Antenna", self.body.location + Vector((0, 0, 1)), self.body)
        bpy.context.view_layer.update()
        self.anim = [self.body, self.hands["L"], self.hands["R"], self.feet["L"], self.feet["R"], self.antenna,
                     self.eyes["L"], self.eyes["R"], self.smile, self.mouth_open]
        self.channels = {
            self.body.name: ("location", "rotation_euler", "scale"),
            self.hands["L"].name: ("rotation_euler",),
            self.hands["R"].name: ("rotation_euler",),
            self.feet["L"].name: ("location", "rotation_euler"),
            self.feet["R"].name: ("location", "rotation_euler"),
            self.antenna.name: ("rotation_euler",),
            self.eyes["L"].name: ("location", "scale"),
            self.eyes["R"].name: ("location", "scale"),
            self.smile.name: ("scale",),
            self.mouth_open.name: ("scale",),
        }
        for o in self.anim:
            if o.rotation_mode == "QUATERNION":
                continue
            o.rotation_mode = "XYZ"
        self.rest = {o.name: (o.location.copy(), o.rotation_euler.copy(), o.scale.copy()) for o in self.anim}
        self.keys = self.mouth_open.data.shape_keys

    def pose(self, body=(0, 0, 0, 0, 0), squash=0.0, lift=0.0, hl=(0, 0, 0), hr=(0, 0, 0), fl=(0, 0, 0), fr=(0, 0, 0),
             ant=(0, 0, 0), eye=(0, 0), blink=0.0, talk=False, mouth=0.0):
        """Sets every animated channel from rest + these offsets.
        body = (dz, pitch, roll, yaw, dy) degrees for angles · squash > 0 flattens · lift raises everything
        hl/hr = hand pivot rotation (x, y, z)° — Hand.L raises with -y, Hand.R with +y; x swings fwd/back
        fl/fr = foot (dy, dz, pitch°) · ant = accessory rotation (x, y, z)° · eye = (dx, dz) look
        blink 0..1 · talk = swap smile for the talking mouth · mouth = how open (0..1)"""
        def put(obj, loc=None, rot=None, scl=None):
            rl, rr, rs = self.rest[obj.name]
            obj.location = rl + (Vector(loc) if loc else Vector())
            if obj.rotation_mode != "QUATERNION":
                r = rot or (0, 0, 0)
                obj.rotation_euler = Euler([rr[i] + math.radians(r[i] if i < len(r) else 0) for i in range(3)])
            obj.scale = Vector([rs[i] * (scl[i] if scl else 1) for i in range(3)])

        dz, pitch, roll, yaw, dy = body
        put(self.body, (0, dy, dz + lift), (pitch, roll, yaw), (1 + squash / 2, 1 + squash / 2, 1 - squash))
        put(self.hands["L"], rot=hl)
        put(self.hands["R"], rot=hr)
        put(self.feet["L"], (0, fl[0], fl[1] + lift), (fl[2], 0, 0))
        put(self.feet["R"], (0, fr[0], fr[1] + lift), (fr[2], 0, 0))
        put(self.antenna, rot=ant)
        for e in (self.eyes["L"], self.eyes["R"]):
            put(e, (eye[0], 0, eye[1]), scl=(1, 1, 1 - 0.9 * blink))
        put(self.smile, scl=(0.001,) * 3 if talk else (1, 1, 1))
        put(self.mouth_open, scl=(1000, 1000, 1000) if talk else (1, 1, 1))
        self.keys.key_blocks["Open"].value = mouth

    def clip(self, name, length, pose_at, step=2):
        owners = self.anim + [self.keys]
        for o in owners:
            o.animation_data_create()
            o.animation_data.action = bpy.data.actions.new(f"{name}.{getattr(o, 'name', 'keys')}")
        frames = list(range(0, length + 1, step))
        if frames[-1] != length:
            frames.append(length)
        for f in frames:
            self.pose(**pose_at(f))   # functions are periodic; t=length also lets full turns (720°) end on a whole turn
            for o in self.anim:
                for path in self.channels[o.name]:
                    o.keyframe_insert(path, frame=f + 1)
            self.keys.key_blocks["Open"].keyframe_insert("value", frame=f + 1)
        for o in owners:
            ad = o.animation_data
            act = ad.action
            track = ad.nla_tracks.new()
            track.name = name
            strip = track.strips.new(name, 1, act)
            if hasattr(strip, "action_slot") and getattr(act, "slots", None):
                strip.action_slot = act.slots[0]
            ad.action = None
        log(f"clip {name}: {length} frames")

    def standard_clips(self, overrides=None):
        o = overrides or {}
        C = {
            # Idle: breathing, hands drifting, accessory bobbing, one blink.
            "Idle": (96, lambda t: dict(
                body=(0.022 * rise(t, 96), 0, 1.2 * wave(t, 96), 0, 0), squash=-0.012 * rise(t, 96),
                hl=(0, -4 * wave(t, 96), 0), hr=(0, -4 * wave(t, 96), 0),
                ant=(3 * wave(t, 48), 5 * wave(t, 96, 1.0), 0), blink=bump(t, 78, 4))),
            # Talk: bouncy, mouth flapping, one hand waving, the other gesturing.
            "Talk": (48, lambda t: dict(
                body=(0.018 * rise(t, 16), 0, 1.5 * wave(t, 48), 0, 0), squash=0.01 * rise(t, 16),
                hl=(0, table(t, [0, 12, 24, 36, 48], [-6, -46, -30, -46, -6]), 0),
                hr=(0, table(t, [0, 20, 34, 48], [0, 16, 6, 0]), 0),
                ant=(0, 6 * wave(t, 24), 0), blink=bump(t, 32, 3), talk=True,
                mouth=table(t, list(range(0, 49, 4)), MOUTH_FLAP))),
            # Walk: in place; move/turn the root to cover ground.
            "Walk": (32, self._walk),
            # Listen: leaning in, head tilted, accessory twitching.
            "Listen": (54, lambda t: dict(
                body=(0.008 * rise(t, 27), 3, -5 * rise(t, 54), 0, 0),
                hl=(0, -6, 0), hr=(0, 6, 0), ant=(2 * wave(t, 27), 8 * wave(t, 13.5), 0),
                eye=(0, 0.01), blink=bump(t, 44, 3))),
            # Think: rocking, hand up, eyes glancing up.
            "Think": (66, lambda t: dict(
                body=(0, 0, 4 * wave(t, 66), 0, 0),
                hl=(-10, -30 + 3 * wave(t, 33), 0), hr=(0, 3, 0),
                ant=(0, 4 * wave(t, 33), 0), eye=(0.035, 0.035), blink=bump(t, 52, 3))),
            # Wave: big hello, happy squint.
            "Wave": (40, lambda t: dict(
                body=(0.012 * rise(t, 20), 0, 3 * wave(t, 40), 0, 0),
                hl=(0, -self.wave_up + 16 * wave(t, 40 / 3), 6 * wave(t, 40 / 3)), hr=(0, 8, 0),
                ant=(0, 8 * wave(t, 20), 0), blink=0.3, talk=15 <= t <= 33, mouth=0.55)),
            # Jump: crouch, leap with arms up, land with a squash.
            "Jump": (40, lambda t: dict(
                lift=table(t, [0, 8, 15, 23, 40], [0, 0, 0.6, 0, 0]),
                squash=table(t, [0, 6, 10, 20, 24, 28, 40], [0, 0.12, -0.1, -0.05, 0.12, 0, 0]),
                hl=(0, table(t, [0, 8, 14, 24, 32, 40], [0, 10, -self.cheer_up, -self.cheer_up + 5, -5, 0]), 0),
                hr=(0, table(t, [0, 8, 14, 24, 32, 40], [0, -10, self.cheer_up, self.cheer_up - 5, 5, 0]), 0),
                ant=(table(t, [0, 10, 16, 24, 30, 40], [0, -10, 12, -8, 4, 0]), 0, 0),
                talk=9 <= t <= 25, mouth=0.8)),
        }
        C.update(o)
        for name in ("Idle", "Talk", "Walk", "Listen", "Think", "Wave", "Jump"):
            length, fn = C[name]
            self.clip(name, length, fn)

    def _walk(self, t):
        ph = TAU * t / 32
        return dict(
            body=(0.05 * rise(t, 16), 4, 3 * math.sin(ph), 0, 0),
            hl=(12 * math.sin(ph), -4, 0), hr=(-12 * math.sin(ph), 4, 0),
            fl=(-0.07 * math.sin(ph), 0.13 * max(0.0, math.sin(ph)), -14 * max(0.0, math.sin(ph))),
            fr=(0.07 * math.sin(ph), 0.13 * max(0.0, -math.sin(ph)), -14 * max(0.0, -math.sin(ph))),
            ant=(-6 * math.sin(2 * ph), 0, 0))

    # --- output ---
    def export(self):
        for o in bpy.context.selected_objects:
            o.select_set(False)
        for o in [self.root] + list(self.root.children_recursive):
            o.select_set(True)
        bpy.context.view_layer.objects.active = self.root
        bpy.ops.export_scene.gltf(
            filepath=os.path.join(self.here, f"{self.slug}.glb"),
            export_format="GLB", use_selection=True, export_apply=True, export_yup=True,
            export_animations=True, export_animation_mode="NLA_TRACKS", export_force_sampling=True,
            export_morph=True, export_morph_normal=False, export_def_bones=False,
            # keep channels that hold a constant non-rest value for a whole clip (mouth swap etc.)
            export_optimize_animation_size=False, export_optimize_animation_keep_anim_object=True,
        )
        log(f"exported {self.slug}.glb")

    def bounds(self):
        bpy.context.view_layer.update()
        lo, hi = Vector((1e9,) * 3), Vector((-1e9,) * 3)
        for o in self.root.children_recursive:
            if o.type != "MESH" or o.name.startswith("Mouth.Open"):
                continue
            for c in o.bound_box:
                w = o.matrix_world @ Vector(c)
                lo = Vector(map(min, lo, w))
                hi = Vector(map(max, hi, w))
        return lo, hi

    def stage(self):
        scene = self.scene
        world = bpy.data.worlds.new("World")
        scene.world = world
        world.use_nodes = True
        nt = world.node_tree
        env = nt.nodes.new("ShaderNodeTexEnvironment")
        env.image = bpy.data.images.load("/Applications/Blender.app/Contents/Resources/4.5/datafiles/studiolights/world/studio.exr")
        bg = nt.nodes["Background"]
        bg.inputs["Strength"].default_value = 0.9
        nt.links.new(env.outputs["Color"], bg.inputs["Color"])
        lp = nt.nodes.new("ShaderNodeLightPath")
        mix = nt.nodes.new("ShaderNodeMixShader")
        flat = nt.nodes.new("ShaderNodeBackground")
        flat.inputs["Color"].default_value = lin(self.col["floor"])
        out = nt.nodes["World Output"]
        nt.links.new(bg.outputs["Background"], mix.inputs[1])
        nt.links.new(flat.outputs["Background"], mix.inputs[2])
        nt.links.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
        nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])

        bpy.ops.mesh.primitive_plane_add(size=60, location=(0, 0, 0))
        floor = bpy.context.active_object
        floor.name = "Stage.Floor"
        floor.is_shadow_catcher = True

        lo, hi = self.bounds()
        h = hi.z
        w = max(hi.x - lo.x, h)
        bpy.ops.object.light_add(type="AREA", location=(-2.5, -6.5, 7.0))
        key = bpy.context.active_object
        key.name = "Stage.Key"
        key.data.energy = 1100
        key.data.size = 9
        key.rotation_mode = "QUATERNION"
        key.rotation_quaternion = (Vector((0, 0, 1.0)) - key.location).to_track_quat("-Z", "Y")

        bpy.ops.object.camera_add()
        cam = bpy.context.active_object
        cam.name = "Stage.Camera"
        cam.data.lens = 70
        scene.camera = cam
        target = Vector((0, 0, h * 0.46))
        dist = max(w * 1.05, h) * 3.55
        ang = math.radians(-17)
        cam.location = Vector((dist * math.sin(ang), -dist * math.cos(ang), h * 0.46 + dist * 0.16))
        cam.rotation_mode = "QUATERNION"
        cam.rotation_quaternion = (target - cam.location).to_track_quat("-Z", "Y")

        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 40
        scene.cycles.use_denoising = True
        scene.render.resolution_x = 640
        scene.render.resolution_y = 720
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        scene.view_settings.exposure = -0.15

    def solo(self, name):
        for o in self.anim + [self.keys]:
            for tr in o.animation_data.nla_tracks:
                tr.mute = tr.name != name

    def render(self, path, frame=1):
        self.scene.frame_set(frame)
        self.scene.render.filepath = path
        bpy.ops.render.render(write_still=True)

    def finish(self, special_name, special_len, special_fn, overrides=None, blurb=""):
        """Rig everything, add the shared clips + this character's Special, export, save."""
        self._rig()
        self.standard_clips(overrides)
        self.clip("Special", special_len, special_fn)
        self.pose()
        lo, hi = self.bounds()
        with open(os.path.join(self.here, f"{self.slug}.json"), "w") as f:
            json.dump({"name": self.name, "special": special_name, "blurb": blurb,
                       "height": round(hi.z, 3), "width": round(hi.x - lo.x, 3)}, f, indent=2)
        self.export()
        self.stage()
        os.makedirs(os.path.join(self.here, "renders"), exist_ok=True)
        if "--render" in ARGS:
            self.solo("__none__")
            self.render(os.path.join(self.here, "renders", "hero.png"))
            log("rendered hero")
        if "--anim-previews" in ARGS:
            for clip, frame in (("Talk", 13), ("Wave", 9), ("Jump", 16), ("Special", special_len // 2)):
                self.solo(clip)
                self.render(os.path.join(self.here, "renders", f"{clip.lower()}.png"), frame)
                log(f"rendered {clip}")
        self.solo("__none__")
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(self.here, f"{self.slug}.blend"))
        print(f"{self.name.upper()} BUILD OK", flush=True)

