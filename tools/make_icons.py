"""Generate extension icons (stdlib only). Run: python3 -I tools/make_icons.py"""
import math
import os
import struct
import zlib

SEGS = [  # a "browser window": frame + title bar
    ((0.20, 0.27), (0.80, 0.27)), ((0.80, 0.27), (0.80, 0.73)),
    ((0.80, 0.73), (0.20, 0.73)), ((0.20, 0.73), (0.20, 0.27)),
    ((0.20, 0.42), (0.80, 0.42)),
]
HALF, RADIUS, SS = 0.05, 0.22, 4


def seg_dist(px, py, a, b):
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def render(size, bg):
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            r = g = b = hits = 0
            for sy in range(SS):
                for sx in range(SS):
                    u, v = (x + (sx + .5) / SS) / size, (y + (sy + .5) / SS) / size
                    cx, cy = min(max(u, RADIUS), 1 - RADIUS), min(max(v, RADIUS), 1 - RADIUS)
                    if math.hypot(u - cx, v - cy) > RADIUS:
                        continue
                    col = (255, 255, 255) if any(seg_dist(u, v, a, c) <= HALF for a, c in SEGS) else bg
                    r += col[0]; g += col[1]; b += col[2]; hits += 1
            if hits:
                row += bytes([r // hits, g // hits, b // hits, 255 * hits // (SS * SS)])
            else:
                row += bytes(4)
        rows.append(bytes(row))

    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 9))
            + chunk(b"IEND", b""))


out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
os.makedirs(out, exist_ok=True)
for s in (16, 32, 48, 128):
    open(os.path.join(out, f"icon{s}.png"), "wb").write(render(s, (244, 81, 30)))   # orange
    open(os.path.join(out, f"grey{s}.png"), "wb").write(render(s, (154, 160, 166)))  # inactive
print("icons written to", os.path.normpath(out))
