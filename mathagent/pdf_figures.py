# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The figures of a PDF, cut out of its pages as images.

Candidate crops are identified by their position on a page. Text below each crop is supplied as context.
A printed number may be absent, repeated or unrelated to the picture.
The page is read with poppler's `pdftotext -bbox-layout` (the positions of the text)
and cut with `pdftoppm`; without poppler nothing is extracted. Used by the write-up of slides, which shows the
figures of the paper it presents. The pages of a compiled document are also rendered for Revise's look_document
(page_image, changed_box).
"""
import html
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

# An optional layout hint. Printed numbers never identify a crop or restrict it to a language.
_PRINTED_NUMBER = re.compile(r'^(?:\S+\s+)?((?:[A-Z]\.?)?\d+(?:\.\d+)*[a-z]?)(?=\s|[.:–—|])')

MAX_FIGURES, MAX_BYTES, MAX_PAGES = 30, 24_000_000, 400
_PROBE_DPI, _DPI, _PAD = 36, 200, 4.0


def available():
    return bool(shutil.which('pdftotext') and shutil.which('pdftoppm'))


def _run(command, timeout):
    return subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout, check=False)


def _layout(pdf, folder, timeout):
    """[(page width, page height, [block])] with block = {x0, y0, x1, y1, lines: [(y0, text)], words}; coordinates in
    points from the top left corner of the page. The listing is read line by line: a PDF's text can hold characters
    that make it invalid XML."""
    target = folder / 'layout.html'
    if _run([shutil.which('pdftotext'), '-bbox-layout', '-l', str(MAX_PAGES), '-enc', 'UTF-8',
             str(pdf), str(target)], timeout).returncode:
        return []
    number = lambda name, text: float(re.search(name + r'="([-\d.]+)"', text).group(1))
    pages, blocks, block = [], None, None
    try:
        with target.open(encoding='utf-8', errors='replace') as listing:
            for row in listing:
                row = row.strip()
                if row.startswith('<page '):
                    if len(pages) >= MAX_PAGES:
                        break
                    blocks = []
                    pages.append((number('width', row), number('height', row), blocks))
                elif row.startswith('<block ') and blocks is not None:
                    block = {'x0': number('xMin', row), 'y0': number('yMin', row), 'x1': number('xMax', row),
                             'y1': number('yMax', row), 'lines': [], 'words': 0}
                    blocks.append(block)
                elif row.startswith('<line ') and block is not None:
                    block['lines'].append((number('yMin', row), ''))
                elif row.startswith('<word ') and block is not None and block['lines']:
                    word = html.unescape(re.sub(r'<[^>]*>', '', row))
                    y, text = block['lines'][-1]
                    block['lines'][-1] = (y, (text + ' ' + word).strip())
                    block['words'] += 1
    except (OSError, AttributeError, ValueError):
        return []
    return pages


def _regions(width, height, blocks):
    """Gaps above text blocks, with the text below as context. The caller checks for actual ink."""
    if not blocks:
        return []
    left, right = min(b['x0'] for b in blocks), max(b['x1'] for b in blocks)
    text_width = max(right - left, 1.0)
    # A paragraph: wide and long enough not to be a label inside a picture.
    # (a long label under an axis is one centred line; a one-line paragraph starts at the margin).
    paragraph = lambda b: (b['words'] >= 12 and b['x1'] - b['x0'] >= 0.45 * text_width
                           and (len(b['lines']) >= 2 or b['x0'] - left <= 25))
    head = lambda b: b['y1'] < 0.13 * height and b['words'] <= 15  # the running head and the page number
    found = []
    for block in blocks:
        if not block['lines']:
            continue
        top, line = block['lines'][0]
        label = _PRINTED_NUMBER.match(line.strip())
        number = label.group(1) if label else ''
        caption = ' '.join(t for _, t in block['lines'])
        x0, x1 = left, right
        beside = [b for b in blocks if b is not block and paragraph(b) and b['y0'] < block['y1'] and b['y1'] > top
                  and (b['x0'] >= block['x1'] or b['x1'] <= block['x0'])]
        if beside and block['x1'] - block['x0'] < 0.6 * text_width:  # a column of a two-column page
            x0, x1 = block['x0'], block['x1']
        overlaps = lambda b: b['x0'] < x1 and b['x1'] > x0
        # A labelled caption can have axis ticks or panel labels above it. For other blocks take
        # only the gap up to the nearest text, so paragraphs do not become candidate figures.
        above = [b['y1'] for b in blocks if b is not block and b['y1'] <= top + 1 and overlaps(b)
                 and (not label or paragraph(b) or head(b) or (b['lines'] and _PRINTED_NUMBER.match(b['lines'][0][1])))]
        y0 = max(above, default=0.03 * height)
        if top - y0 >= 40:
            found.append((number, caption, max(0.0, x0 - 6), y0 + 1, min(width, x1 + 6), top - 1))
    return found


def _ink(pdf, folder, page, region, timeout):
    """The box of what is drawn in this region of the page (points), or None when it is empty."""
    x0, y0, x1, y1 = region
    scale = _PROBE_DPI / 72
    prefix = folder / 'probe'
    command = [shutil.which('pdftoppm'), '-f', str(page), '-l', str(page), '-r', str(_PROBE_DPI), '-gray', '-singlefile',
               '-x', str(int(x0 * scale)), '-y', str(int(y0 * scale)), '-W', str(max(1, int((x1 - x0) * scale))),
               '-H', str(max(1, int((y1 - y0) * scale))), str(pdf), str(prefix)]
    target = prefix.with_suffix('.pgm')
    target.unlink(missing_ok=True)
    if _run(command, timeout).returncode or not target.is_file():
        return None
    data = target.read_bytes()
    header = re.match(rb'P5\s+(\d+)\s+(\d+)\s+(\d+)\s', data)
    if not header:
        return None
    columns, rows = int(header.group(1)), int(header.group(2))
    pixels = data[header.end():header.end() + columns * rows]
    dark = [i for i in range(rows) if min(pixels[i * columns:(i + 1) * columns], default=255) < 245]
    if not dark:
        return None
    first, last = dark[0], dark[-1]
    span = [min(pixels[i * columns + j] for i in range(first, last + 1)) < 245 for j in range(columns)]
    if True not in span:
        return None
    begin, end = span.index(True), columns - 1 - span[::-1].index(True)
    return (x0 + begin / scale - _PAD, y0 + first / scale - _PAD, x0 + (end + 1) / scale + _PAD, y0 + (last + 1) / scale + _PAD)


def extract(pdf_bytes, stem='paper', timeout=60, *, info=None):
    """Page and crop box identify a candidate. Optionally report page coverage even when no crop was found."""
    if not available() or b'%PDF-' not in pdf_bytes[:1024]:
        return []
    stem = re.sub(r'[^A-Za-z0-9]+', '-', stem).strip('-')[:40] or 'paper'
    figures, total = [], 0
    deadline = time.monotonic() + timeout
    with tempfile.TemporaryDirectory(prefix='mathagent-figures-') as directory:
        folder = Path(directory)
        pdf = folder / 'paper.pdf'
        pdf.write_bytes(pdf_bytes)
        try:
            pages = _layout(pdf, folder, timeout)
            if info is not None:
                info['pages'] = len(pages)
            for index, (width, height, blocks) in enumerate(pages, 1):
                for position, (number, caption, *region) in enumerate(_regions(width, height, blocks), 1):
                    if len(figures) >= MAX_FIGURES or time.monotonic() >= deadline:
                        return figures
                    box = _ink(pdf, folder, index, region, deadline - time.monotonic())
                    if box is None or box[3] - box[1] < 30 or box[2] - box[0] < 30:
                        continue
                    x0, y0, x1, y1 = max(0.0, box[0]), max(0.0, box[1]), min(width, box[2]), min(height, box[3])
                    scale = _DPI / 72
                    prefix = folder / f'figure-{len(figures)}'
                    command = [shutil.which('pdftoppm'), '-f', str(index), '-l', str(index), '-r', str(_DPI), '-png',
                               '-singlefile', '-x', str(int(x0 * scale)), '-y', str(int(y0 * scale)),
                               '-W', str(int((x1 - x0) * scale)), '-H', str(int((y1 - y0) * scale)), str(pdf), str(prefix)]
                    target = prefix.with_suffix('.png')
                    if time.monotonic() >= deadline:
                        return figures
                    if _run(command, deadline - time.monotonic()).returncode or not target.is_file():
                        continue
                    data = target.read_bytes()
                    if total + len(data) > MAX_BYTES:
                        return figures
                    total += len(data)
                    figures.append({'number': number, 'page': index, 'caption': caption,
                                    'box': [x0, y0, x1, y1], 'name': f'{stem}-p{index}-{position}.png', 'data': data})
        except (subprocess.TimeoutExpired, OSError):
            return figures
    return figures


# -- the pages of a compiled presentation, as images a model can look at ------------------------------------------

_DIGITS = {'0': '111101101101111', '1': '010110010010111', '2': '111001111100111', '3': '111001111001111',
           '4': '101101111001001', '5': '111100111001111', '6': '111100111101111', '7': '111001001001001',
           '8': '111101111101111', '9': '111101111001111'}  # 3 x 5 dots, row by row


def _png(width, height, rgb):
    """A PNG file of these 8-bit RGB rows (no filtering: only the compression is computed)."""
    import struct
    import zlib
    row = width * 3
    raw = b''.join(b'\x00' + rgb[i * row:(i + 1) * row] for i in range(height))
    chunk = lambda kind, data: struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def _label(number, width, height=30, dot=5):
    """A white strip of this width with the number drawn in black at its left: the caption of a tile."""
    rows = [bytearray(b'\xff' * width * 3) for _ in range(height)]
    for place, digit in enumerate(str(number)):
        for index, bit in enumerate(_DIGITS[digit]):
            if bit == '1':
                x, y = 8 + place * 4 * dot + (index % 3) * dot, 3 + (index // 3) * dot
                for line in rows[y:y + dot]:
                    line[x * 3:(x + dot) * 3] = b'\x00' * dot * 3
    return b''.join(bytes(line) for line in rows), height


def page_pixels(pdf_bytes, *, first, last, dpi=130, timeout=120):
    """Render one inclusive page range with pdftoppm. Return its (width, height, RGB) tuples in page order."""
    if not available() or b'%PDF-' not in pdf_bytes[:1024]:
        return []
    pages = []
    with tempfile.TemporaryDirectory(prefix='mathagent-pages-') as directory:
        folder = Path(directory)
        (folder / 'deck.pdf').write_bytes(pdf_bytes)
        try:
            command = [shutil.which('pdftoppm'), '-r', str(dpi), '-f', str(first), '-l', str(last),
                       str(folder / 'deck.pdf'), str(folder / 'page')]
            if _run(command, timeout).returncode:
                return []
        except (subprocess.TimeoutExpired, OSError):
            return []
        for path in sorted(folder.glob('page-*.ppm'), key=lambda p: int(p.stem.rsplit('-', 1)[1])):
            data = path.read_bytes()
            header = re.match(rb'P6\s+(\d+)\s+(\d+)\s+255\s', data)
            if not header:
                return []
            width, height = int(header.group(1)), int(header.group(2))
            pages.append((width, height, data[header.end():header.end() + width * height * 3]))
    return pages if len(pages) == last - first + 1 else []


def contact_sheets(pages, per_sheet=4, columns=2, first=1):
    """[(numbers, PNG bytes)]: the pages tiled per_sheet to an image, under their original numbers, so that
    a whole presentation fits in a few images. Pages are assumed to have one size (the first page's)."""
    if not pages:
        return []
    width, height = pages[0][0], pages[0][1]
    gap, grey = 10, b'\x70\x70\x70'
    sheets = []
    for start in range(0, len(pages), per_sheet):
        group = [(first + start + i, page) for i, page in enumerate(pages[start:start + per_sheet]) if page[:2] == (width, height)]
        if not group:
            continue
        count = min(columns, len(group))
        total = count * width + (count + 1) * gap
        rows = [grey * total * gap]
        for line in range(0, len(group), columns):
            cells = group[line:line + columns]
            labels = [_label(number, width) for number, _ in cells]
            strip = labels[0][1]
            pad = grey * ((count - len(cells)) * (width + gap))
            for y in range(strip):
                rows.append(grey * gap + b''.join(label[y * width * 3:(y + 1) * width * 3] + grey * gap for label, _ in labels) + pad)
            for y in range(height):
                rows.append(grey * gap + b''.join(page[2][y * width * 3:(y + 1) * width * 3] + grey * gap for _, page in cells) + pad)
            rows.append(grey * total * gap)
        data = b''.join(rows)
        sheets.append(([number for number, _ in group], _png(total, len(data) // (total * 3), data)))
    return sheets


def frame_numbers(pdf_bytes, timeout=60):
    """For each page of a presentation, the number of its frame as its foot prints it ("7 / 25"), or None."""
    if not available():
        return []
    with tempfile.TemporaryDirectory(prefix='mathagent-pages-') as directory:
        folder = Path(directory)
        (folder / 'deck.pdf').write_bytes(pdf_bytes)
        try:
            if _run([shutil.which('pdftotext'), '-layout', '-enc', 'UTF-8', str(folder / 'deck.pdf'), str(folder / 'deck.txt')], timeout).returncode:
                return []
            text = (folder / 'deck.txt').read_text(encoding='utf-8', errors='replace')
        except (subprocess.TimeoutExpired, OSError):
            return []
    numbers = []
    for page in text.split('\f')[:-1] if text.endswith('\f') else text.split('\f'):
        lines = [line for line in page.splitlines() if line.strip()]
        foot = re.search(r'(\d+)\s*/\s*(\d+)\s*$', lines[-1]) if lines else None
        numbers.append(int(foot.group(1)) if foot else None)
    return numbers


# -- one page of a compiled document, as an image a model can look at ---------------------------------------------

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


def page_count(pdf, timeout=20):
    """The number of pages of the PDF file `pdf` (pdfinfo), or None."""
    command = shutil.which('pdfinfo')
    if not command:
        return None
    try:
        result = subprocess.run([command, str(pdf)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout,
                                check=False)
    except (subprocess.TimeoutExpired, OSError):
        return None
    match = re.search(rb'^Pages:\s+(\d+)', result.stdout[:20000], re.M)
    return int(match[1]) if match and not result.returncode else None


def page_jpeg(pdf, page, side=1600, timeout=60):
    """Page `page` (from 1) of the PDF file `pdf`, read where it is, as a JPEG whose longer side is `side` pixels:
    for a model to read the page as its reader sees it (a scan, a formula, a figure). None if it cannot be drawn."""
    if not available():
        return None
    with tempfile.TemporaryDirectory(prefix='mathagent-pages-') as directory:
        prefix = Path(directory) / 'page'
        # The crop box: the area of the page a PDF reader shows.
        command = [shutil.which('pdftoppm'), '-f', str(page), '-l', str(page), '-cropbox', '-scale-to', str(side),
                   '-jpeg', '-jpegopt', 'quality=85', '-singlefile', str(pdf), str(prefix)]
        target = prefix.with_suffix('.jpg')
        try:
            if _run(command, timeout).returncode or not target.is_file():
                return None
            return target.read_bytes()
        except (subprocess.TimeoutExpired, OSError):
            return None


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
