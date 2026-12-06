# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The switch between a LaTeX source and its PDF in the file viewer, at the same place (SyncTeX).

An existing PDF is opened as it is. Recompiling an untracked or externally replaced PDF requires an explicit
request. Once compiled here, its source, local inputs and PDF identify the saved SyncTeX map. Without a current
map, the viewer estimates the position by its proportion of the document. A new build never replaces a PDF when it
leaves citations or references undefined that the PDF it would replace resolves (newly_unresolved)."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from difflib import SequenceMatcher
from pathlib import Path

from .. import revisions
from ..ledger import LedgerError, _atomic_write, _directory, _read, _regular
from ..tools import decode_text, unicode_source
from ..writeup import compile_latex
from . import store
from .store import VIEW_RAW_BYTES, VIEW_TEXT_BYTES, root_file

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


def _store_map(root, tex, pdf, source_sha, pdf_sha, result):
    folder = _folder(root, tex, create=True)
    meta = {'tex': tex, 'pdf': pdf, 'tex_sha': source_sha, 'pdf_sha': pdf_sha, 'inputs': result['input_digests'],
            'unresolved': revisions.unresolved(result)}
    _atomic_write(folder / 'document.synctex.gz', result['synctex'])
    _atomic_write(folder / 'meta.json', json.dumps(meta).encode('utf-8'))


def remember(base, root, source, source_bytes, pdf_bytes, result):
    """Keep the map from the worker's actual compile for the first visit to its PDF."""
    if not result or not result.get('synctex'):
        return
    tex = Path(source).relative_to(base).as_posix()
    pdf = Path(tex).with_suffix('.pdf').as_posix()
    with _lock(tex):
        _store_map(root, tex, pdf, _sha(source_bytes), _sha(pdf_bytes), result)


def _lost(keys, meta, pdf_sha):
    """Of the citations and references a new build leaves undefined, those the PDF it would replace does not: a PDF
    built here recorded its own; any other PDF (the user's own build) is taken to resolve them all."""
    known = (meta.get('unresolved') or []) if meta is not None and meta.get('pdf_sha') == pdf_sha else []
    return [key for key in keys if key not in known]


def newly_unresolved(base, root, source, pdf_bytes, keys):
    """_lost for the PDF now beside `source` (its bytes) and the keys a new build of that source leaves undefined."""
    if not keys:
        return []
    try:
        tex = Path(source).relative_to(base).as_posix()
    except ValueError:
        return list(keys)
    with _lock(tex):
        meta = _record(root, tex)[0]
    return _lost(keys, meta, _sha(pdf_bytes))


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


def _inputs_current(source, digests):
    """Whether the recorded inputs of a build of `source` are unchanged beside it (a file LaTeX read under the
    scratch document's name is the one of the source's own name: revisions.job_files)."""
    if not isinstance(digests, dict):
        return False
    folder = source.parent
    try:
        for name, digest in digests.items():
            if name.startswith('document.') and Path(name).suffix in revisions.JOB_SUFFIXES:
                name = source.stem + Path(name).suffix
            path = root_file(folder, name)
            if path.stat().st_size > revisions.ASSET_BYTES or _sha(path.read_bytes()) != digest:
                return False
    except (OSError, LookupError, ValueError):
        return False
    return True


def _first_error(result):
    for error in result.get('errors') or []:
        where = f" (line {error['line']})" if error.get('line') and error.get('file') == 'document.tex' else ''
        return error['message'] + where
    return 'see the LaTeX log'


def forward(base, root, tex, line, unsaved=False, rebuild=False):
    """The PDF of a source and where line `line` is in it. The saved source is compiled first when its SyncTeX data
    does not describe the PDF and that source, unless `unsaved` (the editor holds changes not saved): then nothing is
    compiled. Returns {'pdf', 'compiled', 'note', and either 'page', 'x', 'y', 'h', 'v', 'W', 'H' or 'fraction'}."""
    pdf_rel = pair_of(base, tex)
    if pdf_rel is None or not pdf_rel.lower().endswith('.pdf'):  # only from the source side of a pair
        raise ValueError('This file has no PDF of the same name beside it')
    if type(line) is not int or line < 1:
        raise ValueError('Give the line as a positive number')
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    if source.stat().st_size > VIEW_TEXT_BYTES or pdf.stat().st_size > VIEW_RAW_BYTES:
        raise ValueError('This source or PDF exceeds the viewer file size limit.')
    compiled, note = False, ''
    with _lock(tex):
        text = source.read_bytes()
        meta, data = _record(root, tex)
        pdf_sha = _sha(pdf.read_bytes())
        owned = meta is not None and meta.get('pdf_sha') == pdf_sha
        known = (owned and meta.get('tex_sha') == _sha(text) and _inputs_current(source, meta.get('inputs')))
        needs_rebuild = not owned and not unsaved
        if unsaved:
            known = False
            note = 'The PDF shows the saved version. The position in your unsaved draft is approximate.'
        elif not owned and not rebuild:
            note = 'Showing the existing PDF at an approximate position. Recompile for exact source links.'
        elif not known:
            decoded, encoding = decode_text(text, source.name)
            assets = revisions.assets(source.parent, exclude=(source, pdf)) + revisions.job_files(source)
            result = compile_latex(unicode_source(decoded, encoding), assets=assets, timeout=COMPILE_SECONDS, synctex=True)
            lost = _lost(revisions.unresolved(result), meta, pdf_sha) if result.get('ok') else []
            if lost:
                note = ('The existing PDF was kept: compiled here, the source leaves these citations or references '
                        f'undefined: {", ".join(lost[:5])}{", ..." if len(lost) > 5 else ""}.')
            elif result.get('ok') and result.get('synctex'):
                try:
                    inputs = result['input_digests']
                    if text != source.read_bytes() or not _inputs_current(source, inputs):
                        raise FileExistsError('The source or one of its inputs changed during compilation.')
                    revisions.replace_file(pdf, result['pdf'], pdf_sha)
                except FileExistsError:
                    note = 'The source, its inputs, or the PDF changed during compilation. Showing the existing PDF.'
                else:
                    data, known, compiled = result['synctex'], True, True
                    needs_rebuild = False
                    _store_map(root, tex, pdf_rel, _sha(text), _sha(result['pdf']), result)
            elif not result.get('available'):
                note = 'LaTeX is not installed here, so the PDF was not recompiled: it is the last compiled version.'
            else:
                note = f'The PDF could not be recompiled ({_first_error(result)}): it is the last compiled version.'
    count = decode_text(text, source.name)[0].count('\n') + 1
    place = _place(data, min(line, count), count) if known else None
    if known and place is None and not note:
        note = 'This line has no place in the PDF (it is in the preamble or produces no output).'
    return {'pdf': pdf_rel, 'compiled': compiled, 'note': note, 'needs_rebuild': needs_rebuild,
            **(place or {'fraction': (min(line, count) - 1) / max(1, count - 1)})}


def inverse(base, root, pdf_rel, page, x, y, fraction):
    """The source of a PDF and the line at a point of a page (PDF points from the page's top left): from the kept
    SyncTeX data when it describes this PDF (in an \\input file of the source's folder, that file), otherwise the line
    at `fraction` of the source. Returns {'tex', 'line', 'approximate'}."""
    tex = pair_of(base, pdf_rel)
    if tex is None or not tex.lower().endswith('.tex'):  # only from the PDF side of a pair
        raise ValueError('This PDF has no LaTeX source of the same name beside it')
    _check_point(page, x, y, fraction)
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    if source.stat().st_size > VIEW_TEXT_BYTES or pdf.stat().st_size > VIEW_RAW_BYTES:
        raise ValueError('This source or PDF exceeds the viewer file size limit.')
    with _lock(tex):
        meta, data = _record(root, tex)
    if (meta is not None and meta.get('pdf_sha') == _sha(pdf.read_bytes()) and
            meta.get('tex_sha') == _sha(source.read_bytes()) and _inputs_current(source, meta.get('inputs'))):
        found = _source_at(data, page, x, y)
        if found and found[0] == 'document.tex':
            return {'tex': tex, 'line': found[1], 'approximate': False}
        if found:
            # An \input file of the source's folder: open it there.
            folder = tex.rsplit('/', 1)[0] + '/' if '/' in tex else ''
            try:
                root_file(base, folder + found[0])
                return {'tex': folder + found[0], 'line': found[1], 'approximate': False}
            except (ValueError, LookupError, OSError):
                pass
    count = decode_text(source.read_bytes(), source.name)[0].count('\n') + 1
    return {'tex': tex, 'line': _estimate(fraction, count), 'approximate': True}


def _check_point(page, x, y, fraction):
    if (type(page) is not int or page < 1 or not all(type(v) in (int, float) and abs(v) <= sys.float_info.max
                                                   for v in (x, y, fraction))):
        raise ValueError('Give the page and the point in it')


def _estimate(fraction, count):
    """The line at `fraction` of a source of `count` lines (no SyncTeX data for the PDF)."""
    return round(min(1.0, max(0.0, float(fraction))) * (count - 1)) + 1


def _source_at(data, page, x, y):
    """(file, line) of the source SyncTeX gives for a point of a page, the file as named in the compile's folder
    (document.tex, or an \\input file); None when it gives none."""
    for block in _query(data, ['edit', '-o', f'{page}:{x:.2f}:{y:.2f}:{{pdf}}']):
        found = _SCRATCH.search(block.get('Input', ''))
        if found and block.get('Line', '').isdigit() and int(block['Line']) >= 1:
            return found.group(1), int(block['Line'])
    return None


def _moved(line, before, after):
    """Line `line` of the text `before` in the text `after` (a later version of it): the same line where it was kept,
    otherwise the first line of what replaced it, or the line after what was removed."""
    if before == after:
        return line
    old, new = before.split('\n'), after.split('\n')
    for tag, i1, i2, j1, j2 in SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        if i1 <= line - 1 < i2:
            return j1 + (line - 1 - i1) + 1 if tag == 'equal' else min(j1 + 1, len(new))
    return len(new)


def job_inverse(root, job_id, page, x, y, fraction):
    """The line of a write-up's LaTeX (the .tex its job keeps) at a point of a page of its compiled PDF: from the
    SyncTeX map of that PDF's compile (writeup._record_compile), carried onto the text saved since (export drops the
    marker lines); otherwise the line at `fraction` of the text. Returns {'line', 'approximate'}."""
    _check_point(page, x, y, fraction)
    text = store.research_tex(root, job_id)[1].decode('utf-8')
    count = text.count('\n') + 1
    folder = store._job_directory(root, job_id) / 'artifacts'
    try:
        meta = json.loads(_read(folder / 'compiled.synctex.json'))
        pdf = store.research_pdf(root, job_id)
        with os.fdopen(os.open(folder / 'compiled.synctex.gz', os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
            data = stream.read()
    except (OSError, ValueError, LedgerError, LookupError):
        meta = None
    if isinstance(meta, dict) and isinstance(meta.get('tex'), str) and meta.get('pdf_sha256') == _sha(pdf):
        found = _source_at(data, page, x, y)
        if found and found[0] == 'document.tex':  # an \input file is not kept with the job: no line of it to show
            return {'line': min(_moved(found[1], meta['tex'], text), count), 'approximate': False}
    return {'line': _estimate(fraction, count), 'approximate': True}
