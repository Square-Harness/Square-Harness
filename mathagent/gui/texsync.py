# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The switch between a LaTeX source and its PDF in the file viewer, at the same place (SyncTeX).

A shared name identifies a candidate, not a build. Only a recorded PDF and its source (including subsequent
editor saves) switch with each other. The exact build and inputs identify the SyncTeX map. Replacing another
PDF requires confirmation. A build the user asks for always replaces the PDF it made: what it leaves undefined is said."""

import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import zlib
from difflib import SequenceMatcher
from pathlib import Path

from .. import documents, revisions, texcheck, texfiles, texlive, texproject
from ..ledger import LedgerError, _atomic_write, _directory, _read
from ..tools import compiler_source, decode_text, publish_new, unlink_if_unchanged
from ..writeup import compile_latex
from . import store
from .store import VIEW_RAW_BYTES, VIEW_TEXT_BYTES, file_sha, root_file

COMPILE_SECONDS = 90
COMPILE_SLOTS = threading.BoundedSemaphore(2)  # LaTeX builds at once in this server; others wait
QUERY_SECONDS = 10
NEARBY = 25  # lines tried after, then before, a line SyncTeX places nowhere (a blank line, a comment)
_HEAD = 200_000  # bytes read to see whether a .tex file starts a document
_DOCUMENT = re.compile(rb'^[^%\n]*\\documentclass', re.M)
_SCRATCH = re.compile(r'.*/square-writeup-[^/]+/(?:\./)?(.+)$')
_locks, _guard = {}, threading.Lock()


class Place:
    """A folder other than the workspace, which the desktop app compiles in (desktop/runtime/square_latex.py). `records`:
    where its builds are described, outside it. `closed(path)`: a file that stays closed. `publish(path, data, digest)`:
    write the PDF, as revisions.replace_file does. `wrote(path)`: the Assistant built this PDF itself, and nothing touched
    it since. No function here changes for the workspace, where there is none."""
    def __init__(self, records, closed, publish, wrote=lambda path: False):
        self.records, self.closed, self.publish, self.wrote = Path(records), closed, publish, wrote


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def starts_document(data):
    return bool(_DOCUMENT.search(data[:_HEAD]))


def _open(base, relative, place=None):
    if place and place.closed(relative):
        raise ValueError('This file stays closed in Square.')
    return root_file(base, relative)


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


def _canonical(relative):
    """One spelling for one file, the one root_file opens: a//b, ./a/b and a/b/ are a/b."""
    return Path(relative.strip('/')).as_posix() if isinstance(relative, str) else relative


def _folder(base, tex, create=False, place=None):
    base = place.records.parent if place else Path(base)
    for part in ((place.records.name,) if place else ('.mathagent', 'synctex')) + (_sha(tex.encode('utf-8'))[:40],):
        base = base / part
        if base.is_symlink() or base.exists() or create:
            _directory(base, create=create)
    return base


def _record(base, tex, place=None):
    """(what the kept SyncTeX data describes, the data) for a source, or (None, None). Records are kept at the
    interface root, whichever folder is open. Earlier versions kept them in the folder open at the time."""
    if place:
        return _record_in(base, tex, place)[:2]
    places = [Path(base), *(Path(base, *Path(tex).parts[:n]) for n in range(1, len(Path(tex).parts)))]
    found = [record for place in places if (record := _record_in(place, tex))[0]]
    return max(found, key=lambda record: record[2])[:2] if found else (None, None)


def _record_in(base, tex, place=None):
    try:
        folder = _folder(base, tex, place=place)
        meta = json.loads(_read(folder / 'meta.json'))
        data = texfiles.PinnedFile(folder / 'document.synctex.gz')
        written = (folder / 'meta.json').stat().st_mtime_ns
    except (OSError, ValueError, LedgerError):
        return None, None, 0
    if isinstance(meta, dict) and meta.get('tex') == tex and meta.get('pdf') == Path(tex).with_suffix('.pdf').as_posix():
        return meta, data, written
    return None, None, 0


def _linked(meta, source_sha, pdf_sha, anywhere=False):
    """`anywhere`: also when the source was edited outside Square since the build, the usual case in a linked folder."""
    return (meta is not None and source_sha is not None and pdf_sha is not None and meta.get('pdf_sha') == pdf_sha
            and (anywhere or source_sha in (meta.get('tex_sha'), meta.get('saved_sha'))))


def verified_build(base, tex, source_sha, pdf_sha):
    """Pin the exact map checked here, including when a later compile replaces it."""
    meta, data = _record(base, tex)
    return (meta, data) if _linked(meta, source_sha, pdf_sha) else None


def built_here(base, tex, pdf_sha):
    """Whether these exact bytes are the last PDF built here from this path. The user can have edited the source
    in another program since: the PDF is still this document's, and a new build can replace it."""
    meta = _record(base, tex)[0]
    return meta is not None and pdf_sha is not None and meta.get('pdf_sha') == pdf_sha


def pair_of(base, relative, *, digest=None, place=None):
    """Return a partner only for a recorded build. A name match alone never enables source navigation."""
    relative = _canonical(relative)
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
                meta = _record(base, tex, place)[0]
                if not meta or meta['pdf'] != relative:
                    continue
                source = root_file(base, tex)
                digest = digest or file_sha(output)
                if (source.stat().st_size <= VIEW_TEXT_BYTES and _starts_document(source)
                        and _linked(meta, file_sha(source), digest, bool(place))):
                    if found:
                        return None
                    found = tex
            return found
        pdf = sibling(base, relative)
        if not pdf:
            return None
        meta = _record(base, relative, place)[0]
        source, output = root_file(base, relative), root_file(base, pdf)
        if meta and source.stat().st_size <= VIEW_TEXT_BYTES and output.stat().st_size <= VIEW_RAW_BYTES:
            if _linked(meta, digest or file_sha(source), file_sha(output), bool(place)):
                return pdf
    except (OSError, ValueError, LookupError):
        pass
    return None


def source_saved(base, tex, before, after, place=None):
    """Carry the association across an editor save without changing the digest of the actual build.
    Never wait on a running compile. A missed update safely requires confirmation next time."""
    if not tex.lower().endswith('.tex') or before == after:
        return
    tex = _canonical(tex)
    try:
        with _guard:
            meta, data = _record(base, tex, place)
            if meta and before in (meta.get('tex_sha'), meta.get('saved_sha')):
                meta['saved_sha'] = after
                _write_map(base, meta, data, place)
    except (OSError, ValueError, LedgerError):
        pass  # The source was already saved.


def build_record(tex, source_sha, pdf_sha, result):
    if not result or not result.get('ok') or 'synctex' not in result or not pdf_sha:
        return None
    meta = {'tex': tex, 'pdf': Path(tex).with_suffix('.pdf').as_posix(),
            'tex_sha': source_sha, 'pdf_sha': pdf_sha, 'inputs': result['input_digests'],
            'main': result['main'], 'unresolved': revisions.unresolved(result), 'missing': _warnings(result)}
    return meta, result['synctex'] or b''  # \\synctex=0 in the document: a build of ours without a map


def _store_map(base, meta, data):
    with _guard:
        _write_map(base, meta, data)


def _write_map(base, meta, data, place=None):
    """Under _guard: an editor save rewrites the record while a compile can replace it."""
    folder = _folder(base, meta['tex'], create=True, place=place)
    _atomic_write(folder / 'document.synctex.gz', data)
    _atomic_write(folder / 'meta.json', json.dumps(meta).encode('utf-8'))


def remember(base, source, source_bytes, pdf_bytes, result):
    """Keep the map from the worker's actual compile for the first visit to its PDF."""
    if not result:
        return
    tex = Path(source).relative_to(base).as_posix()
    with _lock(tex):
        if record := build_record(tex, _sha(source_bytes), _sha(pdf_bytes), result):
            _store_map(base, *record)


def restore(source, meta, data):
    """Restore only the saved build of the two files still present after undo or publication."""
    tex = meta['tex']
    if not source.as_posix().endswith('/' + tex) or meta.get('pdf') != Path(tex).with_suffix('.pdf').as_posix():
        return
    with _lock(tex):
        pdf = source.with_suffix('.pdf')
        if (not source.is_symlink() and not pdf.is_symlink() and source.is_file() and pdf.is_file()
                and _linked(meta, file_sha(source), file_sha(pdf))):
            _store_map(source.as_posix()[:-len(tex) - 1] or '/', meta, data)


def _lost(keys, meta, pdf_sha):
    """Of the citations and references a new build leaves undefined, those the PDF it would replace does not: a PDF
    built here recorded its own; any other PDF (the user's own build) is taken to resolve them all."""
    known = (meta.get('unresolved') or []) if meta is not None and meta.get('pdf_sha') == pdf_sha else []
    return [key for key in keys if key not in known]


def revision_problem(base, source, pdf_sha, checker):
    """Why a revision, merge or block revert should keep an earlier PDF. A bibliography error can truncate
    an entry even when its citation still has a number. Explicit Compile can publish a PDF with warnings."""
    lost = checker.unresolved
    if lost and pdf_sha:
        tex = Path(source).relative_to(base).as_posix()
        with _lock(tex):
            lost = _lost(lost, _record(base, tex)[0], pdf_sha)
    reasons = [f'Undefined citations or references: {", ".join(lost)}.'] if lost else []
    return ' '.join([*reasons, *checker.warnings])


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


def _place(data, line, count, main='document.tex'):
    """Where SyncTeX puts a line of the main source in the PDF: page, point and box (PDF points from the page's top
    left), from the line or the nearest one after it, then before it, that produced output."""
    nearby = [*range(line, min(count, line + NEARBY) + 1), *range(line - 1, max(0, line - NEARBY), -1)]
    for block in _query(data, (['view', '-i', f'{candidate}:0:{main}', '-o', '{pdf}'] for candidate in nearby)):
        try:
            found = {key: float(block[key]) for key in ('x', 'y', 'h', 'v', 'W', 'H')}
            return {'page': int(block['Page']), **found}
        except (KeyError, ValueError):
            continue
    return None


def _named_in_map(data, tex, chapter, main):
    """The name a build of `tex` gave to `chapter` in its SyncTeX map, or None when it did not read it."""
    try:
        with data.reader() if isinstance(data, texfiles.PinnedFile) else io.BytesIO(data or b'') as raw, \
                gzip.GzipFile(fileobj=raw, mode='rb') as rows:
            for row in rows:
                if row.startswith(b'Input:'):
                    name = row.decode('utf-8', 'replace').rstrip('\r\n').split(':', 2)[-1]
                    if texproject.same(_beside(tex, _scratch_name(name).removeprefix('./'), main), chapter):
                        return name
    except (OSError, EOFError, zlib.error):
        pass
    return None


def _beside(tex, name, main='document.tex'):
    """The path of a file a build of `tex` read, `name` as the scratch document `main` names it. A file read under the
    scratch document's name is the one of the source's own name (revisions.job_files)."""
    job = Path(main).stem + '.'
    if name.startswith(job) and Path(name).suffix in revisions.JOB_SUFFIXES:
        name = Path(tex).stem + Path(name).suffix
    return os.path.normpath(os.path.join(os.path.dirname(tex), name))


def _inputs_current(base, source, digests, main='document.tex'):
    """Whether the recorded inputs of a build of `source` are unchanged beside it."""
    if not isinstance(digests, dict):
        return False
    try:
        tex = source.relative_to(Path(base).resolve()).as_posix()
        for name, digest in digests.items():
            place = _beside(tex, name, main)  # an absolute name is outside the folders the interface shows
            if file_sha(Path(place) if os.path.isabs(place) else root_file(base, place)) != digest:
                return False
    except (OSError, LookupError, ValueError):
        return False
    return True


def _first_error(result):
    for error in result.get('errors') or []:
        where = f" (line {error['line']})" if error.get('line') and error.get('file') == result['main'] else ''
        return error['message'] + where
    return 'see the LaTeX log'


def _warnings(result):
    """What a PDF that was written still lacks, in words: '' when nothing."""
    keys = revisions.unresolved(result)
    said = [f'Undefined citations or references: {", ".join(keys)}.'] if keys else []
    return ' '.join([*said, *revisions.warning_texts(result)])


OVERTAKEN = ('The source or one of its files changed during the compilation: the PDF shows the version before the change. '
             'Compile again to update it.')


def _build(base, tex, source, pdf, text, pdf_sha, *, copy_from=None, place=None):
    """Compile `text`, the saved bytes of `source` (with SyncTeX), and replace the PDF whose digest is `pdf_sha` with
    the build, or create it (pdf_sha None). The PDF is kept when it changed meanwhile.
    Under the caller's lock of `tex`. Returns (compile_latex's result, the build's SyncTeX data (empty when the
    document turns it off) or None when the PDF was not written, a note)."""
    decoded, encoding = decode_text(text, source.name)
    original = copy_from or source
    name = revisions.job_name(original)
    jobs = revisions.job_files(original, name)
    content, codec = compiler_source(decoded, encoding)
    assets = revisions.assets(source.parent, exclude=(original, original.with_suffix('.pdf'))) + jobs
    with COMPILE_SLOTS:
        result = compile_latex(content, assets=assets, timeout=COMPILE_SECONDS, synctex=True, folder=original.parent,
                               base=base, name=name, codec=codec, **({'closed': place.closed} if place else {}))
    if not result.get('ok'):
        return result, None, ''
    try:
        # The build is still the PDF of the version it read: keep it, say so, and the next compile brings it up to date.
        overtaken = text != original.read_bytes() or not _inputs_current(base, original, result['input_digests'], result['main'])
        if copy_from:
            # Keep job-name inputs such as a .bbl with the copy. Never leave a half-published pair.
            files = [(source.with_suffix(Path(job).suffix), data) for job, data in jobs
                     if job in result['input_digests']]
            published = {}
            try:
                for path, data in [*files, (source, text), (pdf, result['pdf'])]:
                    _, published[path] = publish_new(path.parent, path.name, data, exact=True, sync=True)
            except BaseException:
                for path, identity in published.items():
                    unlink_if_unchanged(path, identity)
                raise
        else:
            (place.publish if place else revisions.replace_file)(pdf, result['pdf'], pdf_sha)
    except FileExistsError:
        return result, None, 'The PDF changed during the compilation, so this build was not saved. Compile again.'
    meta, data = build_record(tex, _sha(text), _sha(result['pdf']), result)
    with _guard:  # an editor save during the compile left its digest on the record this one replaces
        try:
            meta['saved_sha'] = file_sha(source)
        except OSError:
            pass  # the PDF is written: without the digest the next compile asks before replacing it
        try:
            _write_map(base, meta, data, place)
        except (OSError, LedgerError):
            if not place:
                raise
            # The PDF is written. Without its record, the next compile asks before it replaces it.
    return result, data, ' '.join(filter(None, (OVERTAKEN if overtaken else '', meta['missing'])))


def known_main(base, path, place=None):
    """The main document that a LaTeX file was last compiled in, while it is there and starts a document; else None."""
    return (_kept_main(base, path, place) or (None,))[0]


def _kept_main(base, path, place=None):
    try:
        kept = json.loads(_read(_folder(base, path, place=place) / 'main.json'))
    except (OSError, ValueError, LedgerError):
        return None
    if isinstance(kept, dict) and kept.get('tex') == path and isinstance(kept.get('main'), str) \
            and not (place and place.closed(kept['main'])) and target_pdf(base, kept['main']):
        return kept['main'], kept.get('chosen') is True
    return None


def _keep_main(base, path, main, chosen, place=None):
    if _kept_main(base, path, place) == (main, chosen):
        return
    try:
        with _guard:
            _atomic_write(_folder(base, path, create=True, place=place) / 'main.json',
                          json.dumps({'tex': path, 'main': main, 'chosen': chosen}).encode('utf-8'))
    except (OSError, LedgerError):
        pass  # the document is compiled all the same: it is found, or asked for, again next time


def _built_with(base, path, place=None):
    """The documents whose last build read this file: the only trace of an \\input whose name a macro computes."""
    # Earlier versions kept a build in the folder open at the time (_record): those are not listed here.
    records, found = place.records if place else Path(base, '.mathagent', 'synctex'), []
    try:
        folders = sorted(entry.name for entry in os.scandir(records) if entry.is_dir(follow_symlinks=False))
    except OSError:
        return found
    for name in folders:
        try:
            meta = json.loads(_read(records / name / 'meta.json'))
            if any(texproject.same(_beside(meta['tex'], read, meta['main']), path) for read in meta['inputs']) and target_pdf(base, meta['tex']):
                found.append(meta['tex'])
        except (OSError, ValueError, LedgerError, KeyError, TypeError):
            continue
    return found


def mains(base, path, read, folder, main=None, *, place=None):
    """The documents that a LaTeX file can be compiled in, and the one to compile: `main` when it is given, else the user's
    choice, itself when it starts a document, or the only one there is. None when there is none, or several: the user then
    says which.
    `read` and `folder`: those of texproject.Project. `document`: the files read when it is compiled."""
    project = texproject.Project(read, folder)
    path = project.start(_canonical(path))
    named, missing = project.named(path)
    found, missing = ([named], missing) if named else project.mains_of(path)
    if project.kind(path):
        found = [path, *found]
    if not named:
        for other in _built_with(base, path, place):
            if other not in found and project.open(other):
                tree, lost = project.files_of(other)
                # Since that build, the document may have dropped the file. A name it computes leaves that unknown.
                if path in tree or any('\\' in item['name'] for item in lost):
                    found.append(other)
    found = [main for main in dict.fromkeys(found) if target_pdf(base, main) and not (place and place.closed(main))]
    kept = _kept_main(base, path, place)
    chosen = bool(kept and kept[1])
    if isinstance(main, str) and target_pdf(base, main) and not (place and place.closed(main)):
        chosen, kept = True, (_canonical(main), True)
    main = kept[0] if chosen else path if path in found else found[0] if len(found) == 1 else None
    if chosen and main not in found:
        found.append(main)
    return {'main': main, 'chosen': chosen, 'mains': found, 'missing': missing,
            'document': project.document(main) if main and project.open(main) else []}


NO_MAIN = 'Square did not find the main document of this file: the .tex file that starts with \\documentclass and reads it.'


def compile_any(base, path, read, folder, main=None, chosen=False, *, place=None, **options):
    """compile_source for any LaTeX file: a chapter is compiled in its main document. `main`: the one the page was given
    by `mains`, or that the user has just `chosen`. Without one, and unless there is exactly one, nothing is compiled."""
    path = _canonical(path)
    if main is None:
        found = mains(base, path, read, folder, place=place)
        main, chosen = found['main'], found['chosen']
        if main is None:
            return {'pdf': '', 'ok': False, 'compiled': False, 'errors': [], 'needs_rebuild': False, 'mains': found['mains'],
                    'note': 'This file is part of several documents. Choose the one to compile.' if found['mains'] else NO_MAIN}
    main = _canonical(main)
    if target_pdf(base, main) is None or place and place.closed(main):
        raise ValueError('The main document is no longer there, or no longer starts with \\documentclass. Choose another one.')
    if main != path or _kept_main(base, path, place):
        kept = _kept_main(base, path, place)
        _keep_main(base, path, main, chosen or bool(kept and kept[0] == main and kept[1]), place)
    result = compile_source(base, main, place=place, **options)
    if main != path and 'tex' in result:  # a copy was made: the file goes on with it
        _keep_main(base, path, result.pop('tex'), True, place)
        main = known_main(base, path, place) or main
    return {**result, 'main': main} if main != path else result


def facts(base, path, result, place=None):
    """What the viewer says of a LaTeX source or of a PDF besides its content (`result`, store.view_file)."""
    kind, sha, path = result.get('kind'), result.get('sha256'), _canonical(path)
    if kind == 'pdf':
        pair = pair_of(base, path, digest=sha, place=place)
        older = _older(base, path, sha, place)
        return {**({'pair': pair} if pair else {}), **({'outdated': older} if older else {})}
    if kind != 'text' or not path.lower().endswith('.tex'):
        return {}
    own, main = target_pdf(base, path) is not None, known_main(base, path, place)
    if own and main is None and texproject.subfile(result.get('text') or ''):
        main = path  # it compiles alone, and belongs to another document: the page says which one is compiled
    target = main or path
    pair = pair_of(base, target, digest=sha if target == path else None, place=place) if own or main else None
    existing = sibling(base, path) if own and target == path and not pair else None
    if existing and place and place.wrote(existing):
        existing = None
    return {'compilable': True, **({'pair': pair} if pair else {}), **({'existing_pdf': existing} if existing else {}),
            **({} if own else {'chapter': True}), **({'main': main} if main else {})}


def _older(base, pdf_rel, digest, place=None):
    """The source of a PDF built here when it, or a file it reads, changed since that build; else None."""
    try:
        for name in store.siblings(root_file(base, pdf_rel), '.tex'):
            tex = Path(pdf_rel).with_name(name).as_posix()
            meta = _record(base, tex, place)[0]
            if meta and meta['pdf'] == pdf_rel and meta.get('pdf_sha') == (digest or place and file_sha(root_file(base, pdf_rel))):
                source = root_file(base, tex)
                return None if file_sha(source) == meta.get('tex_sha') and _inputs_current(
                    base, source, meta.get('inputs'), meta.get('main', 'document.tex')) else tex
    except (OSError, ValueError, LookupError):
        pass
    return None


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


def _located(result, tex):
    """compile_latex's errors with their files named from the interface root: the scratch document is `tex`, another
    file (an \\input) is in the source's folder. `message` says the common ones in plain words, `detail` is then what
    LaTeX said."""
    tex, main, log = tex.strip('/'), result.get('main', 'document.tex'), result.get('log') or ''
    errors, found = result.get('errors') or [], []
    if (cause := texcheck.fatal_cause(log)) and not any(error.get('file') for error in errors):
        errors = [{'file': None, 'line': None, 'message': cause}]
    for error in errors:
        if len(errors) > 1 and re.match(r'\s*==> Fatal error', error['message']):
            continue  # it only says that the one above stopped LaTeX
        plain = '' if result.get('kept_out') else texcheck.explain(error['message'], log, error.get('line'))
        found.append({**error, **({'message': plain, 'detail': error['message']} if plain else {}),
                      'file': None if not error.get('file') else tex if error['file'] == main
                      else _beside(tex, _scratch_name(error['file']), main)})
    return found


RC = 'latexmkrc is ignored: Square does not run a project\'s own commands.'


def _project_rc(source):
    return any((source.parent / name).is_file() for name in ('latexmkrc', '.latexmkrc'))


def _scratch_name(path):
    """A file a build read, named from the folder it compiled."""
    found = _SCRATCH.search(path)
    return found.group(1) if found else path


def _check_confirmation(rebuild, confirmed_sha, pdf_sha):
    """A confirmation refers to the PDF seen before the dialog opened, even if a newer PDF is now ours."""
    if rebuild and (pdf_sha is None or confirmed_sha != pdf_sha):
        raise FileExistsError('The PDF changed or its version could not be verified. Check it again before replacing it.')


def compile_source(base, tex, rebuild=False, confirmed_sha=None, *, copy=False, place=None):
    """Build the saved source beside it, or create a numbered source/PDF pair on a successful copy.
    Replacing an unverified PDF requires confirmation of its digest. Skip a current build."""
    tex = _canonical(tex)
    pdf_rel = target_pdf(base, tex)
    if pdf_rel is None:
        raise ValueError('Only a LaTeX source that starts a document (\\documentclass) can be compiled here')
    source = _open(base, tex, place)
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
    with _lock((place.records, tex) if place else tex):
        text = original.read_bytes()
        meta = _record(base, tex, place)[0]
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
        owned = bool(meta) and meta.get('pdf_sha') == pdf_sha  # ours, even when the source was edited elsewhere since
        if pdf_sha is not None and not owned and not rebuild and not (place and place.wrote(pdf_rel)):
            return {**answer, 'needs_rebuild': True, 'pdf_sha': pdf_sha,
                    'note': f'{pdf.name} may belong to another document. Confirm to replace it with a new build.'}
        # A PDF that lacks something is built again: what it lacked may be there now.
        if owned and not meta.get('missing') and meta.get('tex_sha') == _sha(text) and _inputs_current(base, source, meta.get('inputs'),
                                                                                 meta.get('main', 'document.tex')):
            return {**answer, 'ok': True, 'note': 'The PDF is already up to date.'}
        result, built, note = _build(base, tex, source, pdf, text, pdf_sha,
                                     copy_from=original if copy else None, place=place)
    if not result.get('available'):
        note = texlive.unavailable_message(compile_request=True)
        answer['no_latex'] = True
    elif not result.get('ok') and pdf_sha is not None:
        note = 'The existing PDF was left unchanged.'
    if result.get('available') and (built is None or not meta) and _project_rc(original):  # each failure, and once when it works
        answer['hint'], note = RC, ' '.join(filter(None, (note, RC)))
    return {**answer, 'ok': built is not None, 'compiled': built is not None, 'note': note,
            **({'tex': tex} if copy and built is not None else {}),
            **({'kept_out': result['kept_out']} if result.get('kept_out') else {}),
            'errors': [] if result.get('ok') else _located(result, requested)}


def forward(base, tex, line, unsaved=False, rebuild=False, confirmed_sha=None, *, place=None):
    """Only ok=True permits switching. Compile a stale linked source first, unless the editor holds a draft.
    A pre-existing file of unknown origin is left alone unless the user confirmed its exact digest.
    From a chapter, the PDF is the one of its main document (known_main). In a `place` nothing is ever compiled here:
    that takes the user's own click, and an older PDF is shown as such."""
    chapter = tex = _canonical(tex)
    tex = known_main(base, tex, place) or tex
    pdf_rel = sibling(base, tex)
    if pdf_rel is None or not pdf_rel.lower().endswith('.pdf'):  # only from the source side of a pair
        raise ValueError('This file has no PDF of the same name beside it')
    if type(line) is not int or line < 1:
        raise ValueError('Give the line as a positive number')
    source, pdf, asked = _open(base, tex, place), root_file(base, pdf_rel), _open(base, chapter, place)
    if source.stat().st_size > VIEW_TEXT_BYTES or pdf.stat().st_size > VIEW_RAW_BYTES or asked.stat().st_size > VIEW_TEXT_BYTES:
        raise ValueError('This source or PDF exceeds the viewer file size limit.')
    compiled, note, older = False, '', False
    with _lock((place.records, tex) if place else tex):
        text = source.read_bytes()
        meta, data = _record(base, tex, place)
        pdf_sha = file_sha(pdf)
        _check_confirmation(rebuild, confirmed_sha, pdf_sha)
        owned = bool(meta) and meta.get('pdf_sha') == pdf_sha  # ours, even when the source was edited elsewhere since
        known = (owned and meta.get('tex_sha') == _sha(text) and _inputs_current(base, source, meta.get('inputs'), meta.get('main', 'document.tex')))
        needs_rebuild = not owned and not unsaved
        if not owned and (unsaved or not rebuild):
            note = 'The existing PDF may belong to another document. Open it separately or compile a copy.'
        elif unsaved:
            note = ('The PDF shows the saved version. The position in your unsaved draft is approximate.' if known
                    else 'The PDF is out of date. Save your changes and compile to see them.')
        elif not known and place:
            older, note = True, 'The PDF is older than its source. Compile to update it: until then this place is approximate.'
        elif not known:
            result, built, note = _build(base, tex, source, pdf, text, pdf_sha)
            if built is not None:
                meta, data = _record(base, tex)
                known, compiled, needs_rebuild = True, True, False
                note = OVERTAKEN if note.startswith(OVERTAKEN) else ''  # what the PDF lacks is said below
                pdf_sha = _sha(result['pdf'])
            elif not result.get('available'):
                note = texlive.unavailable_message() + ' The existing PDF was left unchanged.'
            elif not note:
                note = f'The PDF could not be recompiled ({_first_error(result)}). The existing PDF was left unchanged.'
    if chapter != tex:
        text = asked.read_bytes()
    count = decode_text(text, asked.name)[0].count('\n') + 1
    name = meta.get('main', 'document.tex') if known or older else None
    if name and chapter != tex:
        name = _named_in_map(data, tex, chapter, name)
        if name is None:
            note = f'{Path(tex).name} does not use this file: the PDF opens at its beginning.'
    found = _place(data, min(line, count), count, name) if name and (known and not unsaved or older or chapter != tex) else None
    if known and found is None and not note:
        note = ('This line has no place in the PDF (it is in the preamble or produces no output).' if data else
                'This document turns SyncTeX off (\\synctex=0): the position is approximate.')
    if known and meta.get('missing'):
        note = ' '.join(filter(None, (meta['missing'], note)))
    return {'pdf': pdf_rel, 'ok': known or older, 'compiled': compiled, 'note': note, 'needs_rebuild': needs_rebuild,
            **({'pdf_sha': pdf_sha} if known or older or needs_rebuild else {}),
            **(found or {'fraction': 0 if chapter != tex else (min(line, count) - 1) / max(1, count - 1)})}


def inverse(base, pdf_rel, page, x, y, fraction, *, place=None):
    """The source of a PDF and the line at a point of a page (PDF points from the page's top left): from the kept
    SyncTeX data when it describes this PDF (in an \\input file of the source's folder, that file), otherwise the line
    at `fraction` of the source. Returns {'tex', 'line', 'approximate'}."""
    pdf_rel = _canonical(pdf_rel)
    tex = pair_of(base, pdf_rel, place=place)
    if tex is None or not tex.lower().endswith('.tex'):  # only from the PDF side of a pair
        raise ValueError('This PDF has no verified source. Open the source file separately.')
    _check_point(page, x, y, fraction)
    source, pdf = root_file(base, tex), root_file(base, pdf_rel)
    if source.stat().st_size > VIEW_TEXT_BYTES or pdf.stat().st_size > VIEW_RAW_BYTES:
        raise ValueError('This source or PDF exceeds the viewer file size limit.')
    with _lock((place.records, tex) if place else tex):
        meta, data = _record(base, tex, place)
    text, generated = source.read_bytes(), None
    if not _linked(meta, _sha(text), file_sha(pdf), bool(place)):
        raise ValueError('This PDF has no verified source. Open the source file separately.')
    if meta.get('tex_sha') == _sha(text) and _inputs_current(base, source, meta.get('inputs'), meta.get('main', 'document.tex')):
        found = _source_at(data, page, x, y)
        if found and found[0] == meta.get('main', 'document.tex'):
            return {'tex': tex, 'line': found[1], 'approximate': False}
        if found:
            # A file the source reads: open it there. One LaTeX wrote itself (a table of contents) exists nowhere else.
            beside = _beside(tex, found[0], meta.get('main', 'document.tex'))
            try:
                _open(base, beside, place)
                if store.view_kind(beside, base=base) != 'unsupported':
                    return {'tex': beside, 'line': found[1], 'approximate': False}
            except (ValueError, LookupError, OSError):
                generated = Path(found[0]).name
    count = decode_text(text, source.name)[0].count('\n') + 1
    return {'tex': tex, 'line': _estimate(fraction, count), 'approximate': True,
            **({'generated': Path(generated).suffix} if generated else {})}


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
