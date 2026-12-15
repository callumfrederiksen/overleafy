#!/usr/bin/env python3
"""Generates the edge cases too big or too binary to commit.

Output: tests/e2e/out/generated/<case>/ (git-ignored). Deterministic, so
runs are comparable. Standard library only.

Usage: python3 -I tests/e2e/generate-edge-cases.py
"""
import os
import random

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out", "generated")
WORDS = ("the of and a to in is that for it as was with be by on not this are "
         "which from or have an they one had but all were when there can more "
         "model data result method error value system energy field measure "
         "sample signal function theorem proof estimate boundary").split()


def write(case, name, data, mode="w"):
    path = os.path.join(OUT, case, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode) as f:
        f.write(data)


def prose(rng, words):
    out = []
    for i in range(words):
        out.append(rng.choice(WORDS))
        if i % 17 == 16:
            out[-1] += "."
    return " ".join(out)


def main():
    rng = random.Random(1)

    # One 20,000-character line with an error at its very end.
    line = prose(rng, 4000)[:20000]
    write("long-line", "main.tex",
          "\\documentclass{article}\n\\begin{document}\n" + line + " \\notdefinedatend\n\\end{document}\n")

    # A 5 MB body: about 1,000 pages of prose with sections and an error near the end.
    parts = ["\\documentclass{article}\n\\begin{document}\n"]
    size = 0
    section = 0
    while size < 5 * 1024 * 1024:
        section += 1
        para = "\\section{Part %d}\n" % section + "\n\n".join(prose(rng, 180) for _ in range(6)) + "\n\n"
        parts.append(para)
        size += len(para)
    parts.append("\\lastlineerror\n\\end{document}\n")
    write("huge-5mb", "main.tex", "".join(parts))

    # Random bytes with a .tex name, as when a PDF or image is renamed by mistake.
    write("binary-tex", "main.tex", bytes(rng.randrange(256) for _ in range(64 * 1024)), "wb")

    # 500 small inputs: file lists, the index and the compile all scale.
    body = []
    for i in range(500):
        name = "parts/p%03d.tex" % i
        write("many-files", name, "\\subsection*{Part %d}\n%s\n" % (i, prose(rng, 60)))
        body.append("\\input{%s}" % name)
    write("many-files", "main.tex",
          "\\documentclass{article}\n\\begin{document}\n" + "\n".join(body) + "\n\\end{document}\n")


if __name__ == "__main__":
    main()
