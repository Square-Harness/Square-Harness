# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The switch between a LaTeX source and its PDF in the file viewer, at the same place (SyncTeX).

A shared name identifies a candidate, not a build. Only a recorded PDF and its source (including subsequent
editor saves) switch with each other. The exact build and inputs identify the SyncTeX map. Replacing another
PDF requires confirmation. Never replace a PDF with a build that loses references it resolved."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from difflib import SequenceMatcher
from pathlib import Path

from .. import documents, revisions, texfiles, texlive
from ..ledger import LedgerError, _atomic_write, _directory, _read
from ..tools import decode_text, publish_new, unicode_source, unlink_if_unchanged
from ..writeup import compile_latex
from . import store
from .store import VIEW_RAW_BYTES, VIEW_TEXT_BYTES, file_sha, root_file

COMPILE_SECONDS = 90
COMPILE_SLOTS = threading.BoundedSemaphore(2)  # LaTeX builds at once in this server; others wait
QUERY_SECONDS = 10
NEARBY = 25  # lines tried after, then before, a line SyncTeX places nowhere (a blank line, a comment)
_HEAD = 200_000  # bytes read to see whether a .tex file starts a document
_DOCUMENT = re.compile(rb'^[^%\n]*\\documentclass', re.M)
_SCRATCH = re.compile(r'/square-writeup-[^/]+/(?:\./)?(.+)$')
_locks, _guard = {}, threading.Lock()


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def starts_document(data):
    return bool(_DOCUMENT.search(data[:_HEAD]))


def _starts_document(path):
    with path.open('rb') as stream:
        return starts_document(stream.read(_HEAD))


def sibling(base, relative):
    """The PDF beside a .tex file that starts a document, or the .tex file beside a PDF; None when there is none."""
    try:
        path = root_file(base, relative)
    except (ValueError, LookupError, OSError):
        return None
    suffix = path.suffix.lower()
    if suffix not in ('.tex', '.pdf'):
        return None
    other = Path(relative).with_suffix('.pdf' if suffix == '.tex' else '.tex').as_posix()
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
        data = texfiles.PinnedFile(folder / 'document.synctex.gz')
    except (OSError, ValueError, LedgerError):
        return None, None
    if isinstance(meta, dict) and meta.get('tex') == tex and meta.get('pdf') == Path(tex).with_suffix('.pdf').as_posix():
        return meta, data
    return None, None


def _linked(meta, source_sha, pdf_sha):
    return (meta is not None and source_sha is not None and pdf_sha is not None and meta.get('pdf_sha') == pdf_sha
            and source_sha in (meta.get('tex_sha'), meta.get('saved_sha')))


def verified_build(root, tex, source_sha, pdf_sha):
    """Pin the exact map checked here, including when a later compile replaces it."""
    meta, data = _record(root, tex)
    return (meta, data) if _linked(meta, source_sha, pdf_sha) else None


def pair_of(base, root, relative, *, digest=None):
    """Return a partner only for a recorded build. A name match alone never enables source navigation."""
    try:
        if relative.lower().endswith('.pdf'):
            output = root_file(base, relative)
            if output.stat().st_size > VIEW_RAW_BYTES:
                return None
            # Use the actual extension, including on case-sensitive filesystems. When two sources
            # could both own identical PDF bytes, there is no unique reverse link.
            found = None
            for name in store.siblings(output, '.tex'):
                tex = Path(relative).with_name(name).as_posix()
                meta = _record(root, tex)[0]
                if not meta or meta['pdf'] != relative:
                    continue
                source = root_file(base, tex)
                digest = digest or file_sha(output)
                if (source.stat().st_size <= VIEW_TEXT_BYTES and _starts_document(source)
                        and _linked(meta, file_sha(source), digest)):
                    if found:
                        return None
                    found = tex
            return found
        pdf = sibling(base, relative)
        if not pdf:
            return None
        meta = _record(root, relative)[0]
        source, output = root_file(base, relative), root_file(base, pdf)
        if meta and source.stat().st_size <= VIEW_TEXT_BYTES and output.stat().st_size <= VIEW_RAW_BYTES:
            if _linked(meta, digest or file_sha(source), file_sha(output)):
                return pdf
    except (OSError, ValueError, LookupError):
        pass
    return None


def out_of_date(base, root, tex, source_sha=None):
    """Whether a linked source, or a file it reads (an \\input, a figure), was changed after the build its PDF comes from."""
    meta, source = _record(root, tex)[0], root_file(base, tex)
    return meta is not None and (meta.get('tex_sha') != (source_sha or file_sha(source)) or not _inputs_current(source, meta.get('inputs')))


def source_saved(root, tex, before, after):
    """Carry the association across an editor save without changing the digest of the actual build.
    Never wait on a running compile. A missed update safely requires confirmation next time."""
    if not tex.lower().endswith('.tex') or before == after:
        return
    try:
        with _guard:
            meta, _ = _record(root, tex)
            if meta and before in (meta.get('tex_sha'), meta.get('saved_sha')):
                meta['saved_sha'] = after
                _atomic_write(_folder(root, tex) / 'meta.json', json.dumps(meta).encode('utf-8'))
    except (OSError, ValueError, LedgerError):
        pass  # The source was already saved.


def build_record(tex, source_sha, pdf_sha, result):
    if not result or not result.get('synctex') or not pdf_sha:
        return None
    meta = {'tex': tex, 'pdf': Path(tex).with_suffix('.pdf').as_posix(),
            'tex_sha': source_sha, 'pdf_sha': pdf_sha, 'inputs': result['input_digests'],
            'unresolved': revisions.unresolved(result)}
    return meta, result['synctex']


def _store_map(root, meta, data):
    folder = _folder(root, meta['tex'], create=True)
    _atomic_write(folder / 'document.synctex.gz', data)
    with _guard:
        _atomic_write(folder / 'meta.json', json.dumps(meta).encode('utf-8'))


def remember(base, root, source, source_bytes, pdf_bytes, result):
    """Keep the map from the worker's actual compile for the first visit to its PDF."""
    if not result or not result.get('synctex'):
        return
    tex = Path(source).relative_to(base).as_posix()
    with _lock(tex):
        _store_map(root, *build_record(tex, _sha(source_bytes), _sha(pdf_bytes), result))


def restore(root, source, meta, data):
    """Restore only the saved build of the two files still present after undo or publication."""
    tex = meta['tex']
    if not source.as_posix().endswith('/' + tex) or meta.get('pdf') != Path(tex).with_suffix('.pdf').as_posix():
        return
    with _lock(tex):
        pdf = source.with_suffix('.pdf')
        if (not source.is_symlink() and not pdf.is_symlink() and source.is_file() and pdf.is_file()
                and _linked(meta, file_sha(source), file_sha(pdf))):
            _store_map(root, meta, data)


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


def _query(data, requests):
    """Stream SyncTeX's result blocks. All the candidate lines of one lookup use one copy of the same map."""
    exe = shutil.which('synctex')
    if exe is None:
        return
    try:
        with tempfile.TemporaryDirectory(prefix='square-synctex-', dir=texfiles.scratch()) as folder:
            with Path(folder, 'document.synctex.gz').open('wb') as stream:
                if isinstance(data, texfiles.PinnedFile):
                    data(stream)
                else:
                    stream.write(data)
            output = str(Path(folder, 'document.pdf'))
            for arguments in requests:
                command = [exe, *[part.replace('{pdf}', output) for part in arguments]]
                with tempfile.TemporaryFile(dir=folder, mode='w+', encoding='utf-8', errors='replace') as result:
                    subprocess.run(command, stdout=result, stderr=subprocess.DEVNULL, timeout=QUERY_SECONDS, cwd=folder)
                    result.seek(0)
                    block = {}
                    for line in result:
                        key, _, value = line.partition(':')
                        if key in ('Output', 'Input') and block:
                            yield block
                            block = {}
                        if key in ('Output', 'Input', 'Page', 'x', 'y', 'h', 'v', 'W', 'H', 'Line', 'Column'):
                            block[key] = value.strip()
                    if block:
                        yield block
    except (OSError, subprocess.TimeoutExpired):
        return


def _place(data, line, count):
    """Where SyncTeX puts a line of the main source in the PDF: page, point and box (PDF points from the page's top
    left), from the line or the nearest one after it, then before it, that produced output."""
    nearby = [*range(line, min(count, line + NEARBY) + 1), *range(line - 1, max(0, line - NEARBY), -1)]
    for block in _query(data, (['view', '-i', f'{candidate}:0:document.tex', '-o', '{pdf}'] for candidate in nearby)):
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


def _build(root, tex, pdf_rel, source, pdf, text, meta, pdf_sha, *, copy_from=None):
    """Compile `text`, the saved bytes of `source` (with SyncTeX), and replace the PDF whose digest is `pdf_sha` with
    the build, or create it (pdf_sha None). The PDF is kept when the build leaves citations or references undefined
    that it resolves, or when the source, an input or the PDF changed meanwhile. Under the caller's lock of `tex`.
    Returns (compile_latex's result, the build's SyncTeX data or None when the PDF was not written, a note)."""
    decoded, encoding = decode_text(text, source.name)
    original = copy_from or source
    jobs = revisions.job_files(original)
    assets = revisions.assets(source.parent, exclude=(original, original.with_suffix('.pdf'))) + jobs
    with COMPILE_SLOTS:
        result = compile_latex(unicode_source(decoded, encoding), assets=assets, timeout=COMPILE_SECONDS, synctex=True)
    # A first PDF replaces nothing, so no reference it resolved can be lost.
    lost = _lost(revisions.unresolved(result), meta, pdf_sha) if result.get('ok') and pdf_sha is not None else []
    if lost:
        return result, None, ('The existing PDF was kept: compiled here, the source leaves these citations or '
                              f'references undefined: {", ".join(lost[:5])}{", ..." if len(lost) > 5 else ""}.')
    if not (result.get('ok') and result.get('synctex')):
        return result, None, ''
    try:
        if text != original.read_bytes() or not _inputs_current(original, result['input_digests']):
            raise FileExistsError('The source or one of its inputs changed during compilation.')
        if copy_from:
            # Keep job-name inputs such as a .bbl with the copy. Never leave a half-published pair.
            files = [(source.with_suffix(Path(name).suffix), data) for name, data in jobs
                     if name in result['input_digests']]
            published = {}
            try:
                for path, data in [*files, (source, text), (pdf, result['pdf'])]:
                    _, published[path] = publish_new(path.parent, path.name, data, exact=True, sync=True)
            except BaseException:
                for path, identity in published.items():
                    unlink_if_unchanged(path, identity)
                raise
        else:
            revisions.replace_file(pdf, result['pdf'], pdf_sha)
    except FileExistsError:
        return result, None, 'The source, its inputs, or the PDF changed during compilation. No PDF was replaced.'
    _store_map(root, *build_record(tex, _sha(text), _sha(result['pdf']), result))
    return result, result['synctex'], ''


def target_pdf(base, relative):
    """The PDF a LaTeX source that starts a document compiles to (the same name, beside it), whether it exists or
    not; None for any other file."""
    try:
        path = root_file(base, relative)
        if path.suffix.lower() != '.tex' or not _starts_document(path):
            return None
    except (ValueError, LookupError, OSError):
        return None
    folder = relative.strip('/').rsplit('/', 1)[0] + '/' if '/' in relative.strip('/') else ''
    return folder + path.stem + '.pdf'


def _located(errors, tex):
    """compile_latex's errors with their files named from the interface root: the scratch document.tex is `tex`,
    another file (an \\input) is in the source's folder."""
    folder = tex.strip('/').rsplit('/', 1)[0] + '/' if '/' in tex.strip('/') else ''
    return [{**error, 'file': None if not error.get('file') else tex if error['file'] == 'document.tex'
             else folder + error['file'].removeprefix('./')} for error in errors]


def _check_confirmation(rebuild, confirmed_sha, pdf_sha):
    """A confirmation refers to the PDF seen before the dialog opened, even if a newer PDF is now ours."""
    if rebuild and (pdf_sha is None or confirmed_sha != pdf_sha):
        raise FileExistsError('The PDF changed or its version could not be verified. Check it again before replacing it.')


def compile_source(base, root, tex, rebuild=False, confirmed_sha=None, *, copy=False):
    """Build the saved source beside it, or create a numbered source/PDF pair on a successful copy.
    Replacing an unverified PDF requires confirmation of its digest. Skip a current build."""
    pdf_rel = target_pdf(base, tex)
    if pdf_rel is None:
        raise ValueError('Only a LaTeX source that starts a document (\\documentclass) can be compiled here')
    source = root_file(base, tex)
    if source.stat().st_size > VIEW_TEXT_BYTES:
        raise ValueError('This source exceeds the viewer file size limit.')
    original, requested = source, tex
    if copy:
        if rebuild:
            raise ValueError('Choose either a new copy or PDF replacement.')
        source = documents.available_path(source.parent, source.name, with_pdf=True, extra_suffixes=revisions.JOB_SUFFIXES)
        tex = Path(tex).with_name(source.name).as_posix()
        pdf_rel = Path(tex).with_suffix('.pdf').as_posix()
    pdf = source.with_suffix('.pdf')
    answer = {'pdf': pdf_rel, 'ok': False, 'compiled': False, 'errors': [], 'note': '', 'needs_rebuild': False}
    with _lock(tex):
        text = original.read_bytes()
        meta = _record(root, tex)[0]
        try:
            existing = root_file(base, pdf_rel)
        except LookupError:
            pdf_sha = None
        else:
            if copy:
                raise FileExistsError('The copy name was taken. Try again.')
            if existing.stat().st_size > VIEW_RAW_BYTES:
                raise ValueError('The PDF beside this source exceeds the viewer file size limit.')
            pdf_sha = file_sha(existing)
        _check_confirmation(rebuild, confirmed_sha, pdf_sha)
        owned = _linked(meta, _sha(text), pdf_sha)
        if pdf_sha is not None and not owned and not rebuild:
            return {**answer, 'needs_rebuild': True, 'pdf_sha': pdf_sha,
                    'note': f'{pdf.name} may belong to another document. Confirm to replace it with a new build.'}
        if owned and meta.get('tex_sha') == _sha(text) and _inputs_current(source, meta.get('inputs')):
            return {**answer, 'ok': True, 'note': 'The PDF is already up to date.'}
        result, built, note = _build(root, tex, pdf_rel, source, pdf, text, meta, pdf_sha,
                                     copy_from=original if copy else None)
    if not result.get('available'):
        note = texlive.unavailable_message(compile_request=True)
    elif not result.get('ok') and pdf_sha is not None:
        note = 'The existing PDF was left unchanged.'
    return {**answer, 'ok': built is not None, 'compiled': built is not None, 'note': note,
            **({'tex': tex} if copy and built is not None else {}),
            'errors': [] if result.get('ok') else _located(result.get('errors') or [], requested)}


def forward(base, root, tex, line, unsaved=False, rebuild=False, confirmed_sha=None):
    """Only ok=True permits switching. Compile a stale linked source first, unless the editor holds a draft.
    A pre-existing file of unknown origin is left alone unless the user confirmed its exact digest."""
    pdf_rel = sibling(base, tex)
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
        pdf_sha = file_sha(pdf)
        _check_confirmation(rebuild, confirmed_sha, pdf_sha)
        owned = _linked(meta, _sha(text), pdf_sha)
        known = (owned and meta.get('tex_sha') == _sha(text) and _inputs_current(source, meta.get('inputs')))
        needs_rebuild = not owned and not unsaved
        if not owned and (unsaved or not rebuild):
            note = 'The existing PDF may belong to another document. Open it separately or compile a copy.'
        elif unsaved:
            note = ('The PDF shows the saved version. The position in your unsaved draft is approximate.' if known
                    else 'The PDF is out of date. Save your changes and compile to see them.')
        elif not known:
            result, built, note = _build(root, tex, pdf_rel, source, pdf, text, meta, pdf_sha)
            if built is not None:
                data, known, compiled, needs_rebuild = built, True, True, False
                pdf_sha = _sha(result['pdf'])
            elif not result.get('available'):
                note = texlive.unavailable_message() + ' The existing PDF was left unchanged.'
            elif not note:
                note = f'The PDF could not be recompiled ({_first_error(result)}). The existing PDF was left unchanged.'
    count = decode_text(text, source.name)[0].count('\n') + 1
    place = _place(data, min(line, count), count) if known and not unsaved else None
    if known and place is None and not note:
        note = 'This line has no place in the PDF (it is in the preamble or produces no output).'
    return {'pdf': pdf_rel, 'ok': known, 'compiled': compiled, 'note': note, 'needs_rebuild': needs_rebuild,
            **({'pdf_sha': pdf_sha} if known or needs_rebuild else {}),
            **(place or {'fraction': (min(line, count) - 1) / max(1, count - 1)})}


def inverse(base, root, pdf_rel, page, x, y, fraction):
    """The source of a PDF and the line at a point of a page (PDF points from the page's top left): from the kept
    SyncTeX data when it describes this PDF (in an \\input file of the source's folder, that file), otherwise the line
    at `fraction` of the source. Returns {'tex', 'line', 'approximate'}."""
    tex = pair_of(base, root, pdf_rel)
    if tex is None or not tex.lower().endswith('.tex'):  # only from the PDF side of a pair
        raise ValueError('This PDF has no verified source. Open the source file separately.')
    _check_point(page, x, y, fraction)
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    if source.stat().st_size > VIEW_TEXT_BYTES or pdf.stat().st_size > VIEW_RAW_BYTES:
        raise ValueError('This source or PDF exceeds the viewer file size limit.')
    with _lock(tex):
        meta, data = _record(root, tex)
    text = source.read_bytes()
    if not _linked(meta, _sha(text), file_sha(pdf)):
        raise ValueError('This PDF has no verified source. Open the source file separately.')
    if meta.get('tex_sha') == _sha(text) and _inputs_current(source, meta.get('inputs')):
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
    count = decode_text(text, source.name)[0].count('\n') + 1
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
    for block in _query(data, [['edit', '-o', f'{page}:{x:.2f}:{y:.2f}:{{pdf}}']]):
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


def _job_map(root, job_id):
    """A write-up's LaTeX as its job keeps it now, and the SyncTeX map of its compiled PDF when that map describes the
    PDF kept: (text, the text that was compiled, the map's data), the last two None without such a map."""
    state = store.research_state(root, job_id)
    text = state.get('document')
    if state['kind'] != 'writeup' or not text:
        raise store.NotFound('This write-up has no document yet')
    folder = store.delivery_folder(store._job_directory(root, job_id), state)
    try:
        meta = json.loads(_read(folder / 'compiled.synctex.json'))
        pdf = store.research_pdf(root, job_id, state=state)
        data = texfiles.PinnedFile(folder / 'compiled.synctex.gz')
    except (OSError, ValueError, LedgerError, LookupError):
        return text, None, None
    if isinstance(meta, dict) and isinstance(meta.get('tex'), str) and meta.get('pdf_sha256') == _sha(pdf):
        return text, meta['tex'], data
    return text, None, None


def job_inverse(root, job_id, page, x, y, fraction):
    """The line of a write-up's LaTeX (the .tex its job keeps) at a point of a page of its compiled PDF: from the
    SyncTeX map of that PDF's compile (writeup._record_compile), carried onto the text saved since (export drops the
    marker lines); otherwise the line at `fraction` of the text. Returns {'line', 'approximate'}."""
    _check_point(page, x, y, fraction)
    text, compiled, data = _job_map(root, job_id)
    count = text.count('\n') + 1
    if compiled is not None:
        found = _source_at(data, page, x, y)
        if found and found[0] == 'document.tex':  # an \input file is not kept with the job: no line of it to show
            return {'line': min(_moved(found[1], compiled, text), count), 'approximate': False}
    return {'line': _estimate(fraction, count), 'approximate': True}


def job_forward(root, job_id, line):
    """Where line `line` of a write-up's LaTeX (the .tex its job keeps) is in its compiled PDF, the other way of
    job_inverse: the line carried back onto the text that was compiled, then placed by that compile's SyncTeX map;
    otherwise the same fraction of the document. Returns {'approximate', and either 'page', 'x', 'y', 'h', 'v', 'W',
    'H' or 'fraction'}."""
    if type(line) is not int or line < 1:
        raise ValueError('Give the line as a positive number')
    text, compiled, data = _job_map(root, job_id)
    count = text.count('\n') + 1
    line = min(line, count)
    if compiled is not None:
        place = _place(data, _moved(line, text, compiled), compiled.count('\n') + 1)
        if place is not None:
            return {**place, 'approximate': False}
    return {'fraction': (line - 1) / max(1, count - 1), 'approximate': True}
