# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The switch between a LaTeX source and its PDF in the file viewer, at the same place (SyncTeX).

A .tex file that starts a document (it has \\documentclass) and the PDF of the same name beside it form a pair. Going
from the source to the PDF compiles the saved source first, with SyncTeX, when no compile of exactly that source and
that PDF is known, unless the editor holds unsaved changes: the PDF is then replaced beside the source, and its SyncTeX
data kept in the workspace's private storage (.mathagent/synctex/), for that exact PDF. Without such data (unsaved
changes, a PDF compiled elsewhere that LaTeX cannot recompile here, or no LaTeX at all) the place is estimated from
its proportion of the document. The `synctex` command of TeX Live answers the queries."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from .. import revisions
from ..ledger import LedgerError, _atomic_write, _directory, _read, _regular
from ..tools import decode_text, unicode_source
from ..writeup import compile_latex
from .store import root_file

COMPILE_SECONDS = 90
QUERY_SECONDS = 10
NEARBY = 25  # lines tried after, then before, a line SyncTeX places nowhere (a blank line, a comment)
_HEAD = 200_000  # bytes read to see whether a .tex file starts a document
_DOCUMENT = re.compile(rb'^[^%\n]*\\documentclass', re.M)
_SCRATCH = re.compile(r'/square-writeup-[^/]+/(?:\./)?(.+)$')
_locks, _guard = {}, threading.Lock()


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _starts_document(path):
    with path.open('rb') as stream:
        return bool(_DOCUMENT.search(stream.read(_HEAD)))


def pair_of(base, relative):
    """The PDF beside a .tex file that starts a document, or the .tex file beside a PDF; None when there is none."""
    try:
        path = root_file(base, relative)
    except (ValueError, LookupError, OSError):
        return None
    suffix = path.suffix.lower()
    if suffix not in ('.tex', '.pdf'):
        return None
    folder = relative.strip('/').rsplit('/', 1)[0] + '/' if '/' in relative.strip('/') else ''
    other = folder + path.stem + ('.pdf' if suffix == '.tex' else '.tex')
    try:
        partner = root_file(base, other)
        source = path if suffix == '.tex' else partner
        return other if _starts_document(source) else None
    except (ValueError, LookupError, OSError):
        return None


def _lock(key):
    with _guard:
        return _locks.setdefault(key, threading.Lock())


def _folder(root, tex, create=False):
    base = Path(root)
    for part in ('.mathagent', 'synctex', _sha(tex.encode('utf-8'))[:40]):
        base = base / part
        if base.is_symlink() or base.exists() or create:
            _directory(base, create=create)
    return base


def _record(root, tex):
    """(what the kept SyncTeX data describes, the data) for a source, or (None, None)."""
    try:
        folder = _folder(root, tex)
        meta = json.loads(_read(folder / 'meta.json'))
        _regular(folder / 'document.synctex.gz')
        with os.fdopen(os.open(folder / 'document.synctex.gz', os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
            data = stream.read()
    except (OSError, ValueError, LedgerError):
        return None, None
    return (meta, data) if isinstance(meta, dict) and meta.get('tex') == tex else (None, None)


def _query(data, arguments):
    """The `synctex` command's answer about the kept data, as a list of result blocks ({field: value})."""
    exe = shutil.which('synctex')
    if exe is None:
        return []
    with tempfile.TemporaryDirectory(prefix='square-synctex-') as folder:
        Path(folder, 'document.synctex.gz').write_bytes(data)
        output = str(Path(folder, 'document.pdf'))
        command = [exe, *[part.replace('{pdf}', output) for part in arguments]]
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=QUERY_SECONDS, cwd=folder)
        except (OSError, subprocess.TimeoutExpired):
            return []
    blocks, block = [], {}
    for line in done.stdout.splitlines():
        key, _, value = line.partition(':')
        if key in ('Output', 'Input') and block:
            blocks.append(block)
            block = {}
        if key in ('Output', 'Input', 'Page', 'x', 'y', 'h', 'v', 'W', 'H', 'Line', 'Column'):
            block[key] = value.strip()
    if block:
        blocks.append(block)
    return blocks


def _place(data, line, count):
    """Where SyncTeX puts a line of the main source in the PDF: page, point and box (PDF points from the page's top
    left), from the line or the nearest one after it, then before it, that produced output."""
    for candidate in [*range(line, min(count, line + NEARBY) + 1), *range(line - 1, max(0, line - NEARBY), -1)]:
        for block in _query(data, ['view', '-i', f'{candidate}:0:document.tex', '-o', '{pdf}']):
            try:
                found = {key: float(block[key]) for key in ('x', 'y', 'h', 'v', 'W', 'H')}
                return {'page': int(block['Page']), **found}
            except (KeyError, ValueError):
                continue
    return None


def _compile(tex, pdf):
    """Compile the saved source with SyncTeX, from its folder's inputs, figures and bibliography."""
    data = tex.read_bytes()
    text, encoding = decode_text(data, tex.name)
    result = compile_latex(unicode_source(text, encoding), assets=revisions.assets(tex.parent, exclude=(tex, pdf)),
                           timeout=COMPILE_SECONDS, synctex=True)
    return data, result


def _first_error(result):
    for error in result.get('errors') or []:
        where = f" (line {error['line']})" if error.get('line') and error.get('file') == 'document.tex' else ''
        return error['message'] + where
    return 'see the LaTeX log'


def forward(base, root, tex, line, unsaved=False):
    """The PDF of a source and where line `line` is in it. The saved source is compiled first when its SyncTeX data
    does not describe the PDF and that source, unless `unsaved` (the editor holds changes not saved): then nothing is
    compiled. Returns {'pdf', 'compiled', 'note', and either 'page', 'x', 'y', 'h', 'v', 'W', 'H' or 'fraction'}."""
    pdf_rel = pair_of(base, tex)
    if pdf_rel is None:
        raise ValueError('This file has no PDF of the same name beside it')
    if type(line) is not int or line < 1:
        raise ValueError('Give the line as a positive number')
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    compiled, note = False, ''
    with _lock(tex):
        text = source.read_bytes()
        meta, data = _record(root, tex)
        pdf_sha = _sha(pdf.read_bytes())
        known = meta is not None and meta.get('pdf_sha') == pdf_sha
        if unsaved:
            note = 'Your unsaved changes are not in this PDF: save them to compile them.'
        elif not (known and meta.get('tex_sha') == _sha(text)):
            text, result = _compile(source, pdf)
            if result.get('ok') and result.get('synctex'):
                try:
                    revisions.replace_file(pdf, result['pdf'], pdf_sha)
                except FileExistsError:
                    note = f'{pdf.name} changed meanwhile, so it was left as it is.'
                else:
                    meta = {'tex': tex, 'pdf': pdf_rel, 'tex_sha': _sha(text), 'pdf_sha': _sha(result['pdf'])}
                    data, known, compiled = result['synctex'], True, True
                    folder = _folder(root, tex, create=True)
                    _atomic_write(folder / 'document.synctex.gz', data)
                    _atomic_write(folder / 'meta.json', json.dumps(meta).encode('utf-8'))
            elif not result.get('available'):
                note = 'LaTeX is not installed here, so the PDF was not recompiled: it is the last compiled version.'
            else:
                note = f'The PDF could not be recompiled ({_first_error(result)}): it is the last compiled version.'
    count = decode_text(text, source.name)[0].count('\n') + 1
    place = _place(data, min(line, count), count) if known else None
    if known and place is None and not note:
        note = 'This line has no place in the PDF (it is in the preamble or produces no output).'
    return {'pdf': pdf_rel, 'compiled': compiled, 'note': note,
            **(place or {'fraction': (min(line, count) - 1) / max(1, count - 1)})}


def inverse(base, root, pdf_rel, page, x, y, fraction):
    """The source of a PDF and the line at a point of a page (PDF points from the page's top left): from the kept
    SyncTeX data when it describes this PDF (in an \\input file of the source's folder, that file), otherwise the line
    at `fraction` of the source. Returns {'tex', 'line', 'approximate'}."""
    tex = pair_of(base, pdf_rel)
    if tex is None:
        raise ValueError('This PDF has no LaTeX source of the same name beside it')
    if type(page) is not int or page < 1 or not all(isinstance(v, (int, float)) for v in (x, y, fraction)):
        raise ValueError('Give the page and the point in it')
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    meta, data = _record(root, tex)
    if meta is not None and meta.get('pdf_sha') == _sha(pdf.read_bytes()):
        for block in _query(data, ['edit', '-o', f'{page}:{x:.2f}:{y:.2f}:{{pdf}}']):
            found = _SCRATCH.search(block.get('Input', ''))
            if not found or not block.get('Line', '').isdigit() or int(block['Line']) < 1:
                continue
            name, line = found.group(1), int(block['Line'])
            if name == 'document.tex':
                return {'tex': tex, 'line': line, 'approximate': False}
            # An \input file of the source's folder: open it there.
            folder = tex.rsplit('/', 1)[0] + '/' if '/' in tex else ''
            try:
                root_file(base, folder + name)
                return {'tex': folder + name, 'line': line, 'approximate': False}
            except (ValueError, LookupError, OSError):
                break
    count = decode_text(source.read_bytes(), source.name)[0].count('\n') + 1
    line = round(min(1.0, max(0.0, float(fraction))) * (count - 1)) + 1
    return {'tex': tex, 'line': line, 'approximate': True}
