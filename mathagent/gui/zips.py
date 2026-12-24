# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The files a dropped ZIP brings. Each one is attached under its own name, by the rules of any other upload; TeX
sources stay together, as the .tar.gz bundle every reader already knows. Members are only read, never extracted to a
path, and whatever is not attached is reported with its reason."""
from collections import Counter
from pathlib import PurePosixPath
import errno
import gzip
import io
import re
import stat
import tarfile
import tempfile
import unicodedata
import zipfile
import zlib

from ..arxiv_source import (MAX_MEMBERS, MAX_SOURCE_FILE_BYTES, MAX_UNCOMPRESSED_BYTES, SOURCE_SUFFIXES, TEX_SUFFIXES,
                            SourceArchiveError, extract_source)
from ..tools import LOCAL_PDF_BYTES
from .store import UPLOAD_BYTES, name_problem, uploadable

# Each draft keeps a file open until its message is sent, and macOS gives a process 256.
MAX_FILES = 100
# ZipFile reads the whole list of members at once, before any count can be checked: some 40,000 of them fit here.
LIST_BYTES = 4 * 1024 * 1024
PICTURES = {'.pdf', '.png', '.jpg', '.jpeg', '.webp', '.eps', '.svg'}
BUILT = ('.aux', '.bcf', '.blg', '.dvi', '.fdb_latexmk', '.fls', '.lof', '.log', '.lot', '.nav', '.out', '.run.xml',
         '.snm', '.synctex.gz', '.toc', '.vrb', '.xdv')
# Neither pattern can scan a stretch of text again from its next occurrence: a hostile file costs linear time.
_COMMENT = re.compile(r'(?<!\\)%.*')
_FIGURE = re.compile(r'\\include(?:graphics|svg)\*?\s*(?:\[[^\[\]]*\]\s*)?\{([^{}]*)\}')


def is_zip(name):
    return isinstance(name, str) and name.strip().lower().endswith('.zip')


class _Bounded:
    def __init__(self, stream):
        self.stream, self.seek, self.tell, self.seekable = stream, stream.seek, stream.tell, stream.seekable

    def read(self, size=-1):
        data = self.stream.read(LIST_BYTES + 1 if size is None or size < 0 else min(size, LIST_BYTES + 1))
        if len(data) > LIST_BYTES:
            raise ValueError('This ZIP lists too many files. Unzip it and attach the files you need.')
        return data


def _path(item):
    """The member's path. The Finder writes UTF-8 names without saying so, and they would read as CP437."""
    name = item.filename
    if not item.flag_bits & 0x800:
        try:
            name = name.encode('cp437').decode('utf-8')
        except UnicodeError:
            pass
    return PurePosixPath(unicodedata.normalize('NFC', name.replace('\\', '/')))


def _pour(package, item, target):
    with package.open(item) as source:
        while piece := source.read(1 << 20):
            target.write(piece)
    return target


def _bundle(sources):
    packed = io.BytesIO()
    with tarfile.open(fileobj=packed, mode='w', format=tarfile.GNU_FORMAT) as bundle:
        for path, data in sources.items():
            member = tarfile.TarInfo(str(path))
            member.size = len(data)
            bundle.addfile(member, io.BytesIO(data))
    return gzip.compress(packed.getvalue(), mtime=0)


def files(name, stream, left_out):
    """Yield (name to save, data) for each file to attach, a PDF as an open temporary file. `left_out` receives the
    others as (path, reason)."""
    try:
        with zipfile.ZipFile(_Bounded(stream)) as package:
            yield from _files(name, package, left_out)
    except (zipfile.BadZipFile, zlib.error, EOFError, RuntimeError, UnicodeDecodeError, OSError) as exc:
        if isinstance(exc, OSError) and exc.errno != errno.EINVAL:  # EINVAL: an offset before the start of the file
            raise
        raise ValueError('This ZIP is damaged or uses an unsupported format. Unzip it and attach its files.') from exc


def _files(name, package, left_out):
    items = {}
    for item in package.infolist():
        path = _path(item)
        # Hidden files are the archiver's or the system's: .DS_Store, .git, the Finder's __MACOSX.
        if item.is_dir() or any(part.startswith('.') and part != '..' or part == '__MACOSX' for part in path.parts):
            continue
        if item.flag_bits & 1:
            raise ValueError('This ZIP is protected by a password. Unzip it and attach its files.')
        if items.pop(path, None):  # as every ZIP reader does: an updated file is added after the one it replaces
            left_out.append((path, 'an older copy: the last one in the ZIP counts'))
        if stat.S_ISLNK(item.external_attr >> 16):
            left_out.append((path, 'a link to another file'))
        elif item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            left_out.append((path, 'compressed in a format SH does not open'))
        elif not uploadable(name_problem(path.name)[1]):
            left_out.append((path, 'a ZIP inside the ZIP' if is_zip(path.name) else 'not a type that can be attached'))
        else:
            items[path] = item

    found = [path for path in items if path.suffix.lower() in SOURCE_SUFFIXES and items[path].file_size <= MAX_SOURCE_FILE_BYTES]
    if len(found) > MAX_MEMBERS or sum(items[path].file_size for path in found) > MAX_UNCOMPRESSED_BYTES:
        raise ValueError('This ZIP holds too many TeX sources. Unzip it and attach the files you need.')
    sources = {path: _pour(package, items[path], io.BytesIO()).getvalue() for path in found}
    texts = [_COMMENT.sub('', data.decode('utf-8', 'replace')) for data in sources.values()]
    tex = [path for path in sources if path.suffix.lower() in TEX_SUFFIXES]
    bundle, refusal = None, ''
    if tex and len(sources) > 1:
        try:
            bundle = _bundle(sources)
            extract_source(bundle)
            for path in sources:
                del items[path]
        except SourceArchiveError as exc:
            bundle, refusal = None, f' Its TeX sources cannot stay in one bundle: {exc}.'
            left_out.append(('the TeX sources as one bundle', f'they are attached one by one. {exc}'))

    figures = {unicodedata.normalize('NFC', PurePosixPath(used.strip().strip('"')).name)
               for text in texts for used in _FIGURE.findall(text)}
    projects = {path.with_suffix('') for path in tex}
    alone = []
    for path, item in items.items():
        if path.suffix.lower() in PICTURES and (path.name in figures or path.stem in figures):
            left_out.append((path, 'a figure of the TeX sources'))
        elif any(path.name.lower().endswith(end) and path.with_name(path.name[:-len(end)] or '_') in projects for end in BUILT):
            left_out.append((path, 'made by LaTeX'))
        elif path.suffix.lower() != '.pdf' and item.file_size > UPLOAD_BYTES:
            left_out.append((path, f'over {UPLOAD_BYTES >> 20} MB'))
        else:
            alone.append(path)
    if len(alone) > MAX_FILES:
        raise ValueError(f'This ZIP brings {len(alone)} files to attach, more than {MAX_FILES}.{refusal} '
                         'Unzip it and attach the files you need.')
    if sum(items[path].file_size for path in alone) > LOCAL_PDF_BYTES:
        raise ValueError(f'This ZIP expands beyond {LOCAL_PDF_BYTES >> 20} MB. Unzip it and attach the files you need.')

    if bundle:
        stem = PurePosixPath(name.strip()).stem.encode()[:150].decode(errors='ignore')  # a long name would be refused
        yield name_problem(stem + '.tar.gz')[1], bundle
    repeated = Counter(path.name.casefold() for path in alone)
    for path in alone:
        # run1/out.csv and run2/out.csv stay distinguishable.
        base = '_'.join(path.parts) if repeated[path.name.casefold()] > 1 else path.name
        pdf = path.suffix.lower() == '.pdf'
        data = _pour(package, items[path], tempfile.TemporaryFile() if pdf else io.BytesIO())
        if pdf:
            data.flush()
        yield name_problem(base)[1] or 'file', data if pdf else data.getvalue()


def summary(left_out):
    """What was not attached, by reason: at most eight names for each, then their number. Names are cleaned as those
    of attached files are: whoever made the ZIP chose them, and models read this too."""
    reasons = {}
    for path, reason in left_out:
        shown = '/'.join(name_problem(part)[1] or '_' for part in PurePosixPath(path).parts)
        reasons.setdefault(reason.rstrip('.'), []).append(shown if len(shown) <= 120 else '…' + shown[-120:])
    return '; '.join(', '.join(paths[:8]) + (f' and {len(paths) - 8} more' if len(paths) > 8 else '') + f' ({reason})'
                     for reason, paths in reasons.items())
