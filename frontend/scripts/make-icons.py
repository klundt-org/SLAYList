# Copyright (c) 2026 Ray Klundt
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sprint 8.3: draw the SLAYList app icons (PWA manifest + iOS home screen + favicon).

Run from the repo root:  python frontend/scripts/make-icons.py
Writes PNGs into frontend/public/. Needs Pillow. The icon is a purple-to-pink square with two
beamed eighth notes. "Maskable" keeps the notes inside the central safe zone so Android can crop
the icon to any shape.
"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "public"
TOP, BOTTOM = (109, 40, 217), (219, 39, 119)  # #6d28d9 -> #db2777
S = 1024  # draw large, then downscale for smooth edges


def background() -> Image.Image:
    img = Image.new("RGB", (S, S))
    px = img.load()
    for y in range(S):
        for x in range(S):
            t = (x + y) / (2 * (S - 1))
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM))
    return img


def notes(img: Image.Image, scale: float) -> Image.Image:
    """Two beamed eighth notes, centred, `scale` = fraction of the icon they span."""
    d = ImageDraw.Draw(img)
    u = S * scale / 10  # drawing unit
    cx, cy = S / 2, S / 2
    white = (255, 255, 255)
    head_w, head_h = 2.6 * u, 2.0 * u
    stem_w = 0.55 * u
    left_x, right_x = cx - 2.9 * u, cx + 2.2 * u  # note-head centres
    left_y, right_y = cy + 2.6 * u, cy + 1.9 * u
    top_left, top_right = cy - 3.6 * u, cy - 4.3 * u  # stem tops
    for hx, hy in ((left_x, left_y), (right_x, right_y)):
        d.ellipse([hx - head_w / 2, hy - head_h / 2, hx + head_w / 2, hy + head_h / 2], fill=white)
    lstem = left_x + head_w / 2 - stem_w
    rstem = right_x + head_w / 2 - stem_w
    d.rectangle([lstem, top_left, lstem + stem_w, left_y], fill=white)
    d.rectangle([rstem, top_right, rstem + stem_w, right_y], fill=white)
    beam = 1.1 * u
    d.polygon([(lstem, top_left), (rstem + stem_w, top_right), (rstem + stem_w, top_right + beam), (lstem, top_left + beam)], fill=white)
    return img


def save(img: Image.Image, size: int, name: str) -> None:
    img.resize((size, size), Image.LANCZOS).save(OUT / name, optimize=True)
    print("wrote", name)


if __name__ == "__main__":
    regular = notes(background(), 0.62)
    maskable = notes(background(), 0.48)  # inside the 80% safe zone
    save(regular, 512, "icon-512.png")
    save(regular, 192, "icon-192.png")
    save(regular, 180, "apple-touch-icon.png")
    save(regular, 32, "favicon-32.png")
    save(maskable, 512, "icon-maskable-512.png")
