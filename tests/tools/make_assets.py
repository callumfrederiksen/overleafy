#!/usr/bin/env python3
"""Small test images for the persona projects, with the standard library only.

PNGs are drawn as simple plots (axes, a curve, a few points) so the projects
look like real reports without any copyrighted content. PDFs are one-page
vector figures written by hand.

Usage: python3 -I tests/tools/make_assets.py   (from the repo root)
"""
import math
import os
import struct
import zlib

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "projects")


def png(path, width, height, pixels):
    """pixels: function (x, y) -> (r, g, b)."""
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        for x in range(width):
            raw.extend(pixels(x, y))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    data = b"\x89PNG\r\n\x1a\n"
    data += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    data += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    data += chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def plot(path, fn, points=(), color=(47, 91, 211), w=320, h=200):
    """A line plot of fn over [0, 1] with optional scatter points."""
    curve = {}
    for x in range(30, w - 10):
        t = (x - 30) / (w - 40)
        curve[x] = int(h - 20 - fn(t) * (h - 40))
    marks = [(int(30 + t * (w - 40)), int(h - 20 - v * (h - 40))) for t, v in points]

    def px(x, y):
        if x == 30 and 10 <= y <= h - 20 or y == h - 20 and 30 <= x <= w - 10:
            return (40, 40, 40)
        if x in curve and abs(curve[x] - y) <= 1:
            return color
        for mx, my in marks:
            if (mx - x) ** 2 + (my - y) ** 2 <= 9:
                return (198, 40, 40)
        return (255, 255, 255)

    png(path, w, h, px)


def pdf_figure(path, title):
    """A one-page vector PDF: a box diagram with three labelled stages."""
    content = (
        "0.2 0.36 0.83 RG 2 w\n"
        "20 40 90 50 re S 150 40 90 50 re S 280 40 90 50 re S\n"
        "110 65 m 150 65 l S 240 65 m 280 65 l S\n"
        "BT /F1 11 Tf 38 61 Td (Source) Tj 132 0 Td (Process) Tj 132 0 Td (Detector) Tj ET\n"
        f"BT /F1 13 Tf 20 115 Td ({title}) Tj ET\n"
    ).encode()
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 390 140] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"endstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for off in offsets:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(out)


def p(*parts):
    return os.path.join(ROOT, *parts)


def main():
    # Undergrad lab report: a damped pendulum and a period fit.
    plot(p("undergrad-lab-report", "figures", "pendulum.png"),
         lambda t: 0.5 + 0.45 * math.exp(-3 * t) * math.cos(25 * t))
    plot(p("undergrad-lab-report", "figures", "period-fit.png"), lambda t: 0.1 + 0.8 * math.sqrt(t),
         points=[(i / 8, 0.1 + 0.8 * math.sqrt(i / 8) + (0.03 if i % 2 else -0.03)) for i in range(1, 9)])
    pdf_figure(p("undergrad-lab-report", "figures", "setup.pdf"), "Experimental setup")

    # Thesis: one figure per results chapter.
    plot(p("postgrad-thesis", "figures", "convergence.png"), lambda t: 0.9 * math.exp(-4 * t) + 0.05)
    plot(p("postgrad-thesis", "figures", "spectrum.png"), lambda t: abs(math.sin(9 * t)) * (1 - t) * 0.9,
         color=(46, 125, 50))
    pdf_figure(p("postgrad-thesis", "figures", "pipeline.pdf"), "Simulation pipeline")

    # Researcher paper: a unicode-named file and a file name with spaces.
    plot(p("researcher-paper", "figures", "résumé-ü.png"), lambda t: t ** 2 * 0.9)
    plot(p("researcher-paper", "figures", "loss curve.png"), lambda t: 0.9 / (1 + 12 * t), color=(178, 106, 0))

    # Lecture: one picture for a slide.
    plot(p("lecturer-beamer", "figures", "gradient.png"), lambda t: (t - 0.5) ** 2 * 3.2 + 0.05)

    # Industry report: a dashboard-style chart.
    plot(p("industry-report", "figures", "throughput.png"), lambda t: 0.2 + 0.6 * t + 0.1 * math.sin(20 * t))


if __name__ == "__main__":
    main()
