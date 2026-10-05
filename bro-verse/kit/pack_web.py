"""Bundle every character's glb + metadata into web/models.json for the world page, then copy
the page + bundle into the phone app (ui/text/broverse/), where the crown button opens it.

    python3 bro-verse/kit/pack_web.py

The glbs ride along as base64 so the page can be hosted anywhere that serves JSON (some hosts
won't serve .glb files). Run it again after rebuilding any character or editing web/index.html.
"""
import base64
import json
import os
import shutil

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

app_dir = os.path.join(ROOT, "..", "ui", "text", "broverse")
os.makedirs(app_dir, exist_ok=True)
shutil.copy(path, os.path.join(app_dir, "models.json"))
shutil.copy(os.path.join(ROOT, "web", "index.html"), os.path.join(app_dir, "index.html"))
print(f"copied the page + models into {os.path.normpath(app_dir)}")
