# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Pages of a compiled PDF as images a model can look at.

A page, or the part of it a box gives, is rendered with poppler's `pdftoppm`; `changed_box` finds where two
builds of a page differ. Without poppler nothing is rendered. Used by Revise's look_document
(revisions.Checker.look).
"""
import re
import shutil
import subprocess
import tempfile
from pathlib import Path


def available():
    return bool(shutil.which('pdftotext') and shutil.which('pdftoppm'))


def _run(command, timeout):
    return subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout, check=False)


_CHANGED = 96


def _grey(pdf, folder, page, timeout):
    """(columns, rows, grey pixels) of a page (from 1) at 72 dots an inch, a pixel a point; None when it has none."""
    prefix = folder / 'grey'
    target = prefix.with_suffix('.pgm')
    target.unlink(missing_ok=True)
    command = [shutil.which('pdftoppm'), '-f', str(page), '-l', str(page), '-r', '72', '-gray', '-singlefile', str(pdf), str(prefix)]
    if _run(command, timeout).returncode or not target.is_file():
        return None
    data = target.read_bytes()
    header = re.match(rb'P5\s+(\d+)\s+(\d+)\s+(\d+)\s', data)
    if not header:
        return None
    columns, rows = int(header.group(1)), int(header.group(2))
    return columns, rows, data[header.end():header.end() + columns * rows]


def page_image(pdf_bytes, page, box=None, side=1500, timeout=60):
    """One page of a PDF (from 1) as a PNG image, or the part `box` of it (x0, y0, x1, y1 in points from the top left
    corner of the page), its longer side about `side` pixels: a small picture is enlarged, so that what is close in
    it can be told apart. None without poppler, or when the PDF has no such page."""
    if not available() or b'%PDF-' not in pdf_bytes[:1024]:
        return None
    with tempfile.TemporaryDirectory(prefix='mathagent-pages-') as directory:
        folder = Path(directory)
        pdf = folder / 'document.pdf'
        pdf.write_bytes(pdf_bytes)
        try:
            size = _grey(pdf, folder, page, timeout)
            if size is None:
                return None
            x0, y0, x1, y1 = box or (0, 0, size[0], size[1])
            x0, y0, x1, y1 = max(0.0, x0), max(0.0, y0), min(float(size[0]), x1), min(float(size[1]), y1)
            if x1 - x0 < 1 or y1 - y0 < 1:
                return None
            dpi = min(600, max(36, round(side * 72 / max(x1 - x0, y1 - y0))))
            scale = dpi / 72
            prefix = folder / 'page'
            command = [shutil.which('pdftoppm'), '-f', str(page), '-l', str(page), '-r', str(dpi), '-png', '-singlefile',
                       '-x', str(int(x0 * scale)), '-y', str(int(y0 * scale)), '-W', str(max(1, int((x1 - x0) * scale))),
                       '-H', str(max(1, int((y1 - y0) * scale))), str(pdf), str(prefix)]
            target = prefix.with_suffix('.png')
            if _run(command, timeout).returncode or not target.is_file():
                return None
            return target.read_bytes()
        except (subprocess.TimeoutExpired, OSError):
            return None


def changed_box(pdf_bytes, other_bytes, page, timeout=60):
    """Where a page (from 1) differs between two PDFs of the same document, as a box (x0, y0, x1, y1 in points from
    the top left corner of the page): what one build draws there and the other does not. Only a clear difference
    counts (_CHANGED grey levels): the same text is not drawn to the same pixel in two builds that embed different
    fonts. None when the page is the same in both, or cannot be compared (no poppler, pages of different sizes)."""
    if not available():
        return None
    with tempfile.TemporaryDirectory(prefix='mathagent-pages-') as directory:
        folder = Path(directory)
        sides = []
        try:
            for name, data in (('one.pdf', pdf_bytes), ('other.pdf', other_bytes)):
                (folder / name).write_bytes(data)
                sides.append(_grey(folder / name, folder, page, timeout))
        except (subprocess.TimeoutExpired, OSError):
            return None
    if None in sides or sides[0][:2] != sides[1][:2]:
        return None
    (columns, rows, one), other = sides[0], sides[1][2]
    left, top, right, bottom = columns, None, 0, 0
    for i in range(rows):
        a, b = one[i * columns:(i + 1) * columns], other[i * columns:(i + 1) * columns]
        if a == b:
            continue
        changed = [j for j in range(columns) if abs(a[j] - b[j]) > _CHANGED]
        if changed:
            left, right, bottom = min(left, changed[0]), max(right, changed[-1]), i
            top = i if top is None else top
    return None if top is None else (left, top, right + 1, bottom + 1)
