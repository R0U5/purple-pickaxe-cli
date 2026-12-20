#!/usr/bin/env python3
"""Generate Purple Pickaxe icons and Inno wizard BMPs.

Deterministic apart from the PNG/ICO metadata; the wizard art is a simple
pickaxe mark so the installer is branded without shipping a third-party logo.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path

try:
    from PIL import Image, ImageDraw
except ImportError as exc:  # pragma: no cover
    raise SystemExit('Pillow is required (python3 -m pip install Pillow)') from exc


def hex_rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip('#')
    return int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16)


def draw_mark(size: int, accent: tuple[int, int, int]) -> Image.Image:
    img = Image.new('RGBA', (size, size), (16, 10, 32, 255))
    d = ImageDraw.Draw(img)
    # Subtle vertical wash.
    for y in range(size):
        t = y / max(1, size - 1)
        r = int(16 + 26 * t)
        g = int(10 + 8 * t)
        b = int(32 + 44 * t)
        d.line([(0, y), (size, y)], fill=(r, g, b, 255))
    d.rounded_rectangle([size * 0.04, size * 0.04, size * 0.96, size * 0.96], radius=int(size * 0.18), outline=accent + (230,), width=max(1, size // 48))

    s = size / 512.0
    # Pickaxe handle.
    d.line([(size * 0.30, size * 0.82), (size * 0.68, size * 0.18)], fill=(230, 220, 200, 255), width=max(2, int(26 * s)))
    # Pickaxe head (curved double-ended).
    d.polygon([
        (size * 0.16, size * 0.24), (size * 0.42, size * 0.12),
        (size * 0.52, size * 0.28), (size * 0.22, size * 0.40),
    ], fill=accent + (255,))
    d.polygon([
        (size * 0.84, size * 0.24), (size * 0.58, size * 0.12),
        (size * 0.48, size * 0.28), (size * 0.78, size * 0.40),
    ], fill=accent + (255,))
    # Dot/gem.
    d.ellipse([size * 0.44, size * 0.42, size * 0.56, size * 0.54], fill=(255, 255, 255, 240))
    return img


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--icon', default='packaging/assets/icon-source.png')
    ap.add_argument('--accent', default='#7C3AED')
    ap.add_argument('--out', default='packaging/assets')
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    accent = hex_rgb(args.accent)

    icon_path = Path(args.icon)
    if not icon_path.exists():
        icon_path.parent.mkdir(parents=True, exist_ok=True)
        draw_mark(512, accent).save(icon_path, 'PNG')
    source = Image.open(icon_path).convert('RGBA')

    # Multi-size ICO, including the small sizes Inno/Explorer asks for.
    sizes = [16, 24, 32, 48, 64, 128, 256]
    source.resize((256, 256), getattr(Image, 'Resampling', Image).LANCZOS).save(out / 'icon.ico', format='ICO', sizes=[(n, n) for n in sizes])

    # Inno wizard images: 164x314 and 55x55, plus 2x variants.
    for name, wh in [('wizard', (164, 314)), ('wizard_small', (55, 55)), ('wizard_2x', (328, 628)), ('wizard_small_2x', (110, 110))]:
        w, h = wh
        canvas = Image.new('RGBA', (w, h), (16, 10, 32, 255))
        mark = source.resize((max(16, int(w * 0.52)), max(16, int(w * 0.52))), getattr(Image, 'Resampling', Image).LANCZOS)
        canvas.paste(mark, ((w - mark.width) // 2, int(h * 0.12)), mark)
        canvas.save(out / f'{name}.bmp', format='BMP')

    print(f'assets: {out / "icon.ico"} + wizard images')


if __name__ == '__main__':
    main()