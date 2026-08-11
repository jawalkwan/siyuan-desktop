"""Generate the app icon set for SiYuan Desktop (Electron build).

Draws a rounded-square teal tile with a white "note" document and text lines,
then writes the PNG/ICNS/ICO variants electron-builder expects into
electron/assets (package.json build.icon points at electron/assets/icon).
"""
import os

from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), "..", "electron", "assets")
os.makedirs(OUT, exist_ok=True)

S = 1024
TOP = (47, 158, 143, 255)
BOTTOM = (31, 111, 106, 255)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(4))


# 1) vertical gradient
grad = Image.new("RGBA", (S, S))
px = grad.load()
for y in range(S):
    c = lerp(TOP, BOTTOM, y / (S - 1))
    for x in range(S):
        px[x, y] = c

# 2) rounded-tile mask
mask = Image.new("L", (S, S), 0)
md = ImageDraw.Draw(mask)
md.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)

base = Image.new("RGBA", (S, S), (0, 0, 0, 0))
base.paste(grad, (0, 0), mask)

# 3) white document
d = ImageDraw.Draw(base)
doc_m = int(S * 0.26)
doc_r = int(S * 0.10)
d.rounded_rectangle(
    [doc_m, doc_m, S - doc_m, S - doc_m], radius=doc_r, fill=(255, 255, 255, 255)
)

# 4) text lines
line_color = (210, 218, 216, 255)
lx0 = int(S * 0.36)
lx1 = int(S * 0.64)
for i, ry in enumerate((0.46, 0.55, 0.64)):
    ly = int(S * ry)
    lh = int(S * 0.028)
    d.rounded_rectangle([lx0, ly, lx1, ly + lh], radius=lh // 2, fill=line_color)

base.save(os.path.join(OUT, "icon.png"))


def export(size, name):
    im = base.resize((size, size), Image.LANCZOS)
    im.save(os.path.join(OUT, name))


export(32, "32x32.png")
export(128, "128x128.png")
export(256, "128x128@2x.png")

# macOS .icns (Pillow writes a valid ICNS from the master)
base.resize((1024, 1024), Image.LANCZOS).save(os.path.join(OUT, "icon.icns"))

# Windows .ico with a few embedded sizes
ico = base.resize((256, 256), Image.LANCZOS)
ico.save(
    os.path.join(OUT, "icon.ico"),
    sizes=[(32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)

print("icons written to", os.path.abspath(OUT))
for f in sorted(os.listdir(OUT)):
    print("  ", f)
