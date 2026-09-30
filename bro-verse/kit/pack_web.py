"""Bundle every character's glb + metadata into web/models.json for the world page.

    python3 bro-verse/kit/pack_web.py

The glbs ride along as base64 so the page can be hosted anywhere that serves JSON (some hosts
won't serve .glb files). Run it again after rebuilding any character.
"""
import base64
import json
import os

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
ORDER = ["bro", "cloud", "star", "sprout", "mushroom", "triangle", "astro", "cat"]

out = []
for slug in ORDER:
    d = os.path.join(ROOT, "characters", slug)
    with open(os.path.join(d, f"{slug}.json")) as f:
        meta = json.load(f)
    with open(os.path.join(d, f"{slug}.glb"), "rb") as f:
        meta["glb"] = base64.b64encode(f.read()).decode()
    meta["slug"] = slug
    out.append(meta)

path = os.path.join(ROOT, "web", "models.json")
with open(path, "w") as f:
    json.dump({"characters": out}, f)
print(f"wrote {path} ({os.path.getsize(path) / 1e6:.1f} MB, {len(out)} characters)")
