#!/usr/bin/env python3
"""Draws the InstaFollowIQ icon (a comment bubble holding rising bars) at every size Chrome needs.

Usage: python3 scripts/make_icons.py
Writes extension/icons/icon{16,32,48,128}.png. Requires Pillow.
"""
from pathlib import Path

from PIL import Image, ImageDraw

SIZES = (16, 32, 48, 128)
BASE = 512
TOP = (79, 70, 229)  # indigo
BOTTOM = (14, 165, 233)  # sky
OUT = Path(__file__).resolve().parent.parent / "extension" / "icons"


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def draw(size=BASE):
    s = size / 512
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    # Diagonal gradient tile with rounded corners.
    grad = Image.new("RGBA", (size, size))
    gp = grad.load()
    for y in range(size):
        for x in range(size):
            gp[x, y] = lerp(TOP, BOTTOM, (x + y) / (2 * size - 2)) + (255,)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=round(112 * s), fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    white = (255, 255, 255, 255)

    # Speech bubble with a tail at the lower left.
    d.rounded_rectangle((88 * s, 104 * s, 424 * s, 364 * s), radius=72 * s, fill=white)
    d.polygon([(136 * s, 340 * s), (128 * s, 432 * s), (226 * s, 352 * s)], fill=white)

    # Three rising bars inside the bubble.
    bar_w = 52 * s
    gap = 30 * s
    left = 256 * s - (3 * bar_w + 2 * gap) / 2
    floor = 308 * s
    for i, h in enumerate((70, 120, 170)):
        x0 = left + i * (bar_w + gap)
        color = lerp(TOP, BOTTOM, i / 2) + (255,)
        d.rounded_rectangle((x0, floor - h * s, x0 + bar_w, floor), radius=14 * s, fill=color)
    return img


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    master = draw()
    for size in SIZES:
        icon = master.resize((size, size), Image.LANCZOS)
        icon.save(OUT / f"icon{size}.png", optimize=True)
        print(f"wrote {OUT / f'icon{size}.png'}")


if __name__ == "__main__":
    main()
