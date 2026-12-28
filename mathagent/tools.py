# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Explicit tool registry; workspace-scoped text access and approved mutations."""
from bisect import bisect_right
import codecs
from contextlib import contextmanager, nullcontext
import difflib
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
from threading import Lock

from .ledger import _ID, _atomic_write, _directory, _read

# Code in other languages than Python (Julia, Rust, C/C++, FreeFEM, R, MATLAB, JavaScript, shell) and settings,
# read as text. Not .ts: it is as often a video file as TypeScript.
CODE = {'.jl', '.rs', '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.edp', '.idp',
        '.r', '.m', '.js', '.sh', '.ini', '.cfg', '.mk', '.cmake', '.dockerfile'}
# Build files known by their whole name, without an extension (a closed list, compared without case), read under the
# suffix of their kind. Besides the exact names, only `Makefile-2`, the name an upload gets beside an existing
# `Makefile` (`numbered_names`); another copy's name (`Makefile (1)`, `Makefile-v2`) is not guessed.
NAMED_FILES = {'makefile': '.mk', 'gnumakefile': '.mk', 'dockerfile': '.dockerfile', 'containerfile': '.dockerfile'}
_COPY_NUMBER = re.compile(r'-\d+$')
# Build logs are readable as explicit attachments, outside the ordinary workspace read groups.
# A Jupyter notebook (.ipynb) is read, searched and revised as its JSON text; it is never run.
TEXT = {'.tex', '.bib', '.sty', '.cls', '.md', '.txt', '.log', '.py', '.json', '.ipynb', '.yaml', '.yml', '.toml', '.csv'} | CODE
# Compiled labels are evidence for a manuscript, never an output or revision format.
ATTACHMENT_TEXT = TEXT | {'.aux'}
OFFICE_SUFFIXES = {'.docx', '.xlsx'}
# Reserve common binary output names so a text draft cannot masquerade as a
# document, executable, archive or media file. Always check the bytes too.
BINARY_NAMES = {'.pdf', '.zip', '.7z', '.rar', '.bz2', '.xz', '.zst', '.doc', '.xls', '.ppt', '.pptx',
                '.odt', '.ods', '.exe', '.dll', '.bin', '.so', '.dylib', '.gif', '.bmp', '.tiff',
                '.ico', '.mp3', '.mp4', '.mov'}
# File groups a workspace discovers and reads. An unrestricted workspace allows every group.
# Explicit attachments stay readable even when their group is disabled.
READ_GROUPS = {'tex': {'.tex', '.bib', '.sty', '.cls'}, 'pdf': {'.pdf'}, 'py': {'.py'},
               'text': {'.md', '.txt', '.json', '.ipynb', '.yaml', '.yml', '.toml', '.csv'}, 'code': CODE}
SKIP = {'__pycache__', 'node_modules', 'venv', 'build', 'dist'}
MAX_BYTES = 20 * 1024 * 1024  # Same per-file storage guard as GUI uploads.
MAX_RESULT = 6000
# A PDF already in the workspace: scanned books are large for the text they hold. The extracted text bounds what is
# read; the file is read where it is, in pieces, never loaded whole into memory or copied.
LOCAL_PDF_BYTES = 250 * 1024 * 1024
_DIGESTS, _DIGEST_LOCK = {}, Lock()


def file_fingerprint(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def content_version(path, stream):
    """Pin the bytes of an open PDF before a transfer. If an atomic replacement unlinks the open file
    during hashing, retry on that same descriptor, never on the new file at the path."""
    info = os.fstat(stream.fileno())
    try:
        return info, file_digest(path, info, stream=stream)
    except ValueError:
        after = os.fstat(stream.fileno())
        if after.st_nlink >= info.st_nlink:
            raise
        return after, file_digest(path, after, stream=stream)


def file_digest(path, info=None, *, stream=None, limit=None, deadline=None):
    """Hash one regular file version in bounded reads, leaving an open stream's position alone.
    If the caller checked a version already, never substitute a different one for it."""
    if limit is None and str(path).lower().endswith('.pdf'):
        limit = LOCAL_PDF_BYTES
    with (nullcontext(stream) if stream is not None else source_file(path, limit)) as source:
        fd = source.fileno()
        current = os.fstat(fd)
        if not stat.S_ISREG(current.st_mode) or (limit is not None and current.st_size > limit):
            raise ValueError('The file is not a regular file within the size limit.')
        version = file_fingerprint(current)
        if info is not None and file_fingerprint(info) != version:
            raise ValueError('The file changed before it could be read.')
        key = (str(path),) + version
        with _DIGEST_LOCK:
            known = _DIGESTS.get(key)
        if known:
            return known
        digest = hashlib.sha256()
        offset = 0
        while offset < current.st_size:
            if deadline is not None and time.monotonic() >= deadline:
                raise ValueError('Time limit reached while reading the file.')
            chunk = os.pread(fd, min(1 << 20, current.st_size - offset), offset)
            if not chunk:
                break
            digest.update(chunk)
            offset += len(chunk)
        if offset != current.st_size or file_fingerprint(os.fstat(fd)) != version:
            raise ValueError('The file changed while it was read.')
    result = digest.hexdigest()
    with _DIGEST_LOCK:
        if len(_DIGESTS) >= 512:
            _DIGESTS.clear()
        _DIGESTS[key] = result
    return result


# A reader opens a PDF on its pages, never on the lines of its extracted text.
PDF_LOCATORS = ('When you point a reader to a place in a PDF, give its page (the [PDF page N] marks) and any label '
                'printed there (a theorem, a formula or a section number). The line numbers of the extracted text '
                'only serve to read it again with the tools: a reader of the PDF never sees them.')
VIEW_PAGE_NOTE = ('Show one page of a PDF as an image in the next message, as its reader sees it. Use it for a '
                  'page whose extracted text cannot be trusted for what your answer needs: OCR text, where '
                  'symbols and formulas are often misread, a page without extracted text, or a figure or '
                  'table. Not for text that reads correctly, and only for the pages your answer depends on.')


def text_name(name):
    """Names decoded with surrogateescape can be opened locally but not sent as UTF-8 to the UI or model."""
    try:
        name.encode('utf-8')
    except UnicodeEncodeError:
        return False
    return True


def shown_name(name):
    """Show surrogateescaped bytes as \\xNN, escaping literal backslashes and line breaks too."""
    return ''.join(f'\\x{ord(c) - 0xdc00:02x}' if '\udc80' <= c <= '\udcff' else repr(c)[1:-1] for c in name)


def _listing_rows(names, skipped, width):
    """One row per path, except when even a page of its own needs a continuation. Never split a byte escape."""
    for paths, display, label in ((names, str, ''), (sorted(skipped), shown_name, '[Not valid UTF-8, rename to use] ')):
        for path in paths:
            line = label + display(path)
            if len(line) <= width:
                yield line
                continue
            line = label
            for char in path:
                part = display(char)
                if len(line) + len(part) + len(' [path continues]') > width:
                    yield line + ' [path continues]'
                    line = label + '[continued] '
                line += part
            yield line


def result_budget(ctx):
    """One paged tool reply in characters. Leave most of the window for sources, prior turns and output.

    The next request is fitted with its actual schemas and encoding. Retained source replies also count
    toward the cumulative input allowance each time they are sent again.
    """
    return max(256, ctx // 4) if type(ctx) is int and ctx > 0 else MAX_RESULT


def text_page(text, offset, budget, **fields):
    """A legal JSON response with a cursor into the original string, accounting for escaped characters."""
    if type(offset) is not int or offset < 0:
        raise ValueError('offset must be a nonnegative integer')

    def size(value):
        return len(json.dumps(value, ensure_ascii=False, default=str, separators=(',', ':')))

    def page(count):
        end = offset + count
        value = {**fields, 'offset': offset, 'length': len(text), 'text': text[offset:end]}
        if end < len(text):
            value['next_offset'] = end
        return value
    low, high = 0, min(max(0, len(text) - offset), budget)
    if size(page(high)) > budget:
        while low < high:
            mid = (low + high + 1) // 2
            if size(page(mid)) <= budget:
                low = mid
            else:
                high = mid - 1
        high = low
    if not high and offset < len(text):
        raise ValueError('The context cannot hold this result page and its cursor')
    return page(high)


_WRITE_LOCK = Lock()
SOURCE_ARCHIVE_SUFFIXES = ('.tar.gz', '.tgz', '.tar', '.gz')


class PageStarts(list):
    """The first line of each extracted PDF page, and the pages whose text was recognized from a scanned image
    (`recognized`: page numbers), given as [[first, last], ...] spans."""

    def __init__(self, starts=(), spans=()):
        super().__init__(starts)
        self.spans = [list(span) for span in spans or ()]
        self.recognized = frozenset(n for first, last in self.spans for n in range(first, last + 1))

    def note(self):
        """What a reader of this extraction must know about its recognized pages ('' without any)."""
        if not self.spans:
            return ''
        shown = ', '.join(str(a) if a == b else f'{a}-{b}' for a, b in self.spans[:12])
        more = ' and others' if len(self.spans) > 12 else ''
        return (f'pages {shown}{more} are scanned images whose text was recognized (OCR): symbols and formulas '
                'in that text are often misread')


def pdf_page_label(starts, line, *, first=False):
    """Mark a PDF page boundary, or identify the page of a stand-alone excerpt."""
    page = bisect_right(starts, line)
    if page and (first or starts[page - 1] == line):
        return f'[PDF page {page}, OCR text] ' if page in getattr(starts, 'recognized', ()) else f'[PDF page {page}] '
    return ''


def is_source_archive(path):
    return str(path).lower().endswith(SOURCE_ARCHIVE_SUFFIXES)


def zip_origin(path):
    """The name of the ZIP whose TeX sources the interface packed in this .tar.gz (gui/zips.py), or ''. The gzip header
    holds it, so that the file tells it in any project and any conversation. Quote it for a model: it is data."""
    try:
        with open(path, 'rb') as stream:
            header = stream.read(256)
    except OSError:
        return ''
    name, end, _ = header[10:].partition(b'\0')
    name = name.decode(errors='replace')
    return name if header[:4] == b'\x1f\x8b\x08\x08' and end and name.lower().endswith('.zip') else ''


def source_suffix(path):
    """Source archives belong to the existing TeX read permission; a build file named without an extension
    (`Makefile`) reads under the suffix of its kind."""
    if is_source_archive(path):
        return '.tex'
    path = Path(path)
    return path.suffix.lower() or NAMED_FILES.get(_COPY_NUMBER.sub('', path.name).lower(), '')


def generic_source_name(path):
    """A possible plain source, never permission to read one. Keep dedicated file handlers separate."""
    from .images import is_image
    name = Path(path).name
    suffix = source_suffix(name)
    return bool(name and name.isprintable() and not name.startswith('.') and name == name.strip()
                and not any(c in name for c in '/\\:') and not name.endswith('.')
                and suffix not in ATTACHMENT_TEXT and suffix not in OFFICE_SUFFIXES
                and suffix not in BINARY_NAMES and not is_image(name))


def generic_source_text(data):
    """New source types have no legacy encoding contract. Never guess a text encoding for binary data."""
    if len(data) > MAX_BYTES:
        raise ValueError('This source exceeds the workspace text size limit.')
    try:
        text = data.decode('utf-8-sig')
    except UnicodeDecodeError:
        raise ValueError('Save this source as UTF-8 text and attach it again.') from None
    if re.search(r'[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]', text):
        raise ValueError('This source contains binary control characters.')
    return text


def source_bytes(path, limit=MAX_BYTES, *, dir_fd=None):
    """Read one bounded regular file without blocking on a pipe or following a final link."""
    path = Path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
            raise ValueError(f'{path.name}: only regular files up to {limit:,} bytes can be read here')
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f'{path.name}: file exceeds its bounded read limit')
    return data


def source_file(path, limit, *, dir_fd=None):
    """Open one bounded regular file as source_bytes reads it (no final link, no pipe), for a caller that copies or
    hashes it in pieces: a large PDF is never read whole into memory."""
    path = Path(path)
    stream = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd), 'rb')
    st = os.fstat(stream.fileno())
    if not stat.S_ISREG(st.st_mode) or (limit is not None and st.st_size > limit):
        stream.close()
        bound = f' up to {limit:,} bytes' if limit is not None else ''
        raise ValueError(f'{path.name}: only regular files{bound} can be read here')
    return stream


def _source_directory(root):
    return root / '.mathagent' / 'text-sources'


def _source_marker(root, path):
    relative = path.relative_to(root)
    return _source_directory(root) / hashlib.sha256(os.fsencode(relative)).hexdigest()


def source_candidate(root, path, index):
    """Negative filter for one file listing. A matching name still requires full admission."""
    for folder in path.parents:
        if folder not in index:
            directory = _source_directory(folder)
            try:
                index[folder] = set(os.listdir(directory)) if directory.is_dir() and directory.resolve() == directory else set()
            except OSError:
                index[folder] = set()
        names = index[folder]
        if names and _source_marker(folder, path).name in names:
            return True
        if folder == root:
            break
    return False


def register_source(root, path, data):
    """Record only a specific published path and its bytes. No extension grants access to other files."""
    if not generic_source_name(path):
        return
    generic_source_text(data)
    root, path = Path(root).resolve(), Path(path).absolute()
    if path.resolve() != path or any(p.startswith('.') or p in SKIP for p in path.relative_to(root).parts[:-1]):
        raise ValueError('Choose a visible source file within this workspace, without links.')
    marker = _source_marker(root, path)
    _directory(marker.parent.parent, create=True)
    _directory(marker.parent, create=True)
    _atomic_write(marker, hashlib.sha256(data).hexdigest().encode('ascii'))


def source_owner(root, path, *, data=None):
    """Check a saved or uploaded source, including from the UI above a nested workspace.

    Check for a receipt before opening any candidate. An unrelated local file with the same
    extension, or a replacement at a previously published path, is never admitted by its name.
    """
    path, root = Path(path).absolute(), Path(root).absolute()
    if not generic_source_name(path) or not path.is_relative_to(root) or path == root:
        return None
    if any(p.startswith('.') or p in SKIP for p in path.relative_to(root).parts[:-1]):
        return None
    for folder in path.parents:
        marker = _source_marker(folder, path)
        if marker.is_file():
            try:
                if marker.resolve() != marker or path.resolve() != path:
                    return None
                digest = _read(marker, limit=64)
                if data is None:
                    data = source_bytes(path)
                if hashlib.sha256(data).hexdigest() == digest:
                    generic_source_text(data)
                    return folder
            except (OSError, ValueError):
                return None
        if folder == root:
            break
    return None


def admitted_source(root, path, *, data=None):
    return source_owner(root, path, data=data) is not None


def unregister_source(root, path, data):
    """Undo admission only for the corresponding publication."""
    owner = source_owner(root, path, data=data)
    if owner:
        _source_marker(owner, Path(path).absolute()).unlink(missing_ok=True)


def copy_name_parts(name):
    """Stem, extension and starting number shared by publication and lookup of existing copies."""
    path = Path(name)
    if not path.suffix and source_suffix(path):
        # A re-upload of Makefile-2 must still be a recognized build file.
        stem, _, previous = path.name.partition('-')
        return stem, '', max(1, int(previous or 1))
    suffix = ''.join(path.suffixes[-2:]) if name.lower().endswith('.tar.gz') else path.suffix
    return name.removesuffix(suffix), suffix, 1


def numbered_name(name, number):
    """Keep the original extension, including a compound archive extension, when a file name is taken."""
    stem, suffix, start = copy_name_parts(name)
    return f'{stem}-{start + number - 1}{suffix}'


def numbered_names(base):
    """Try the requested name, then numbered alternatives."""
    yield base
    number = 2
    while True:
        yield numbered_name(base, number)
        number += 1


def _write_all(stream, data, version=None):
    """Check a cross-folder copy against the digest pinned before validation, including on the fallback
    without hard links. Private upload streams have no external writer and need no extra hash pass."""
    if isinstance(data, (bytes, bytearray, memoryview)):
        stream.write(data)
        return
    fd = data.fileno()
    info = os.fstat(fd)
    digest = hashlib.sha256() if version is not None else None
    offset = 0
    if version is None or info.st_size == version[0].st_size:
        while offset < info.st_size and (chunk := os.pread(fd, min(1 << 20, info.st_size - offset), offset)):
            stream.write(chunk)
            if digest is not None:
                digest.update(chunk)
            offset += len(chunk)
    after = os.fstat(fd)
    if (offset != info.st_size or after.st_size != info.st_size
            or (digest is not None and digest.hexdigest() != version[1])
            or (version is None and file_fingerprint(after) != file_fingerprint(info))):
        raise ValueError('The file changed while it was copied. Attach it again.')


def publish_new(workspace, base, data, *, exact=False, sync=False, version=None, dir_fd=None):
    """Link a complete file or use exclusive creation if links are unavailable. Never overwrite. `version`: the
    version of an open file `data` that was checked (_write_all)."""
    workspace = Path(workspace).resolve(strict=True) if dir_fd is None else Path()
    names = numbered_names(base)
    target = workspace / next(names)
    if dir_fd is None:
        fd, temporary = tempfile.mkstemp(prefix='.new-', dir=workspace)
    else:
        # All operations stay relative to the same opened directory, even if a parent is renamed.
        if not base or Path(base).name != base or base in ('.', '..'):
            raise ValueError('Choose a single filename inside the selected directory.')
        temporary = '.new-' + os.urandom(16).hex()
        fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=dir_fd)
    try:
        with os.fdopen(fd, 'wb') as stream:
            _write_all(stream, data, version)
            stream.flush()
            if sync:
                os.fsync(stream.fileno())
            identity = os.fstat(stream.fileno())
        while True:
            try:
                os.link(temporary, target, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
                break
            except OSError as exc:
                if exc.errno != errno.EEXIST:
                    if exc.errno not in (errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS):
                        raise
                    try:
                        exclusive = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600,
                                            dir_fd=dir_fd)
                    except FileExistsError:
                        if exact:
                            raise
                        target = workspace / next(names)
                        continue
                    with os.fdopen(exclusive, 'wb') as stream:
                        try:
                            _write_all(stream, data, version)
                            stream.flush()
                            if sync:
                                os.fsync(stream.fileno())
                            identity = os.fstat(stream.fileno())
                        except BaseException:
                            unlink_if_unchanged(target, os.fstat(stream.fileno()), dir_fd=dir_fd)
                            raise
                    break
                if exact:
                    raise
                target = workspace / next(names)
    finally:
        os.unlink(temporary, dir_fd=dir_fd)
    return target.name, identity


def unlink_if_unchanged(path, identity, *, dir_fd=None):
    """Roll back our own publication only while its inode and contents are unchanged."""
    try:
        current = os.stat(path, dir_fd=dir_fd, follow_symlinks=False)
        if (os.path.samestat(current, identity) and current.st_size == identity.st_size
                and current.st_mtime_ns == identity.st_mtime_ns):
            os.unlink(path, dir_fd=dir_fd)
    except FileNotFoundError:
        pass


def is_project_notebook(path):
    """Recognize the managed notebook path, including in a nested workspace."""
    parts = Path(path).parts
    return (len(parts) >= 3 and parts[-3].casefold() == 'projects'
            and parts[-1].casefold() in ('project.md', 'project-deleted.md')
            and _ID.fullmatch(parts[-2].lower()) is not None)

# Reading user files. UTF-8 first; otherwise the 8-bit encoding the file declares; otherwise UTF-8
# with Windows-1252 for the bytes that are not UTF-8 (French accents saved by an older editor).
FALLBACK = 'utf-8+cp1252'
INPUTENC = {'latin1': 'latin-1', 'latin9': 'iso8859-15', 'ansinew': 'cp1252', 'cp1252': 'cp1252',
            'applemac': 'mac-roman', 'macce': 'mac-latin2', 'cp850': 'cp850', 'cp437': 'cp437', 'latin2': 'iso8859-2'}
TEX_ENCODINGS = {'isolatin': 'latin-1', 'iso latin 1': 'latin-1', 'windows latin 1': 'cp1252',
                 'mac os roman': 'mac-roman', 'macosroman': 'mac-roman', 'isolatin9': 'iso8859-15', 'iso latin 9': 'iso8859-15', 'iso latin 2': 'iso8859-2'}
ENCODING_NAMES = {'iso8859-1': 'Latin-1', 'iso8859-15': 'Latin-9', 'cp1252': 'Windows-1252', 'mac-roman': 'Mac Roman',
                  'mac-latin2': 'Mac Central European', 'cp850': 'DOS (CP850)', 'cp437': 'DOS (CP437)',
                  'iso8859-2': 'Latin-2', 'utf-16': 'UTF-16', FALLBACK: 'UTF-8, with Windows-1252 for its accented bytes'}
_DECLARATION = re.compile(rb'\\usepackage\s*\[([^\]]*)\]\s*\{inputenc\}|\\inputencoding\s*\{([^}]*)\}')
_MAGIC = re.compile(rb'^\s*%\s*!TEX\s+encoding\s*=\s*(.+?)\s*$', re.I)
_TEXT_DECLARATION = re.compile(r'(\\usepackage\s*\[)[^\]]*(\]\s*\{inputenc\})|(\\inputencoding\s*\{)[^}]*(\})'
                               r'|^(\s*%\s*!TEX\s+encoding\s*=\s*).+$', re.I | re.M)


def _windows_1252(error):
    return error.object[error.start:error.end].decode('cp1252', errors='replace'), error.end


codecs.register_error('square-cp1252', _windows_1252)


def _codec(name):
    name = name.strip().decode('ascii', errors='ignore').lower()
    name = INPUTENC.get(name) or TEX_ENCODINGS.get(name) or name
    if name in ('utf8', 'utf8x', 'utf-8 unicode'):
        return 'utf-8'
    try:
        codec = codecs.lookup(name)
        # Exclude registered byte transforms such as hex, base64 and rot13.
        if not getattr(codec, '_is_text_encoding', True):
            raise ValueError(f'{name!r} is a byte transformation, not a text encoding')
        ''.encode(codec.name)
        return codec.name
    except LookupError:
        return None


def _declared_encoding(data, filename):
    """The encoding a TeX source declares, including explicit UTF-8; None if undeclared."""
    if Path(filename).suffix.lower() not in READ_GROUPS['tex']:
        return None  # Quoted LaTeX in a script, note or data file does not declare its encoding.
    for line in data.splitlines():
        magic = _MAGIC.match(line)
        if magic:
            codec = _codec(magic.group(1))
            if codec:
                return codec
        code = re.split(rb'(?<!\\)%', line, maxsplit=1)[0]
        for options, name in _DECLARATION.findall(code):
            for option in reversed((options or name).split(b',')):
                codec = _codec(option)
                if codec:
                    return codec
    return None


def decode_text(data, name):
    """The text of a user file and the encoding read, None for UTF-8 (see FALLBACK above).

    A byte-order mark decides first. A file containing NUL bytes is binary; the error names it.
    """
    if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        text, encoding = data.decode('utf-16', errors='replace'), 'utf-16'
    else:
        try:
            text, encoding = data.decode('utf-8-sig'), None
        except UnicodeDecodeError:
            try:
                encoding = _declared_encoding(data, name) or FALLBACK
            except ValueError as exc:
                raise ValueError(f'{name}: {exc}') from None
            if encoding in ('utf-8', 'utf-8-sig'):
                encoding = FALLBACK  # Keep recovering older accented bytes in files declaring UTF-8.
            text = data.decode('utf-8', errors='square-cp1252') if encoding == FALLBACK else data.decode(encoding, errors='replace')
    if '\x00' in text:
        raise ValueError(f'{name} is not a text file (it contains NUL bytes)')
    return text, encoding


def unicode_source(text, encoding):
    """A decoded copy of a legacy or UTF-16 file declares UTF-8 when written out.

    Only copies pinned or saved by jobs: the user's own file keeps its encoding and declaration.
    """
    if encoding in (None, FALLBACK):
        return text
    return _TEXT_DECLARATION.sub(lambda m: (m.group(1) + 'utf8' + m.group(2) if m.group(1) else
                                            m.group(3) + 'utf8' + m.group(4) if m.group(3) else m.group(5) + 'UTF-8'), text)


# str.splitlines also breaks at these characters. An editor, grep -n and TeX do not count them as line ends.
_NOT_LINE_ENDS = str.maketrans(dict.fromkeys('\v\f\x1c\x1d\x1e\x85\u2028\u2029', ' '))


def editor_lines(text):
    """A copy to number or split again with splitlines(): each line keeps the number an editor shows for it."""
    return text.translate(_NOT_LINE_ENDS)


def compiler_source(text, encoding):
    """(text, codec) to compile a decoded source with the files beside it. In the 8-bit encoding it declares it is
    compiled as it is: its \\input files are in that encoding too, and converting the source alone breaks them."""
    if encoding not in (None, FALLBACK, 'utf-16'):
        try:
            if _declared_encoding(text.encode(encoding), 'source.tex') == encoding:
                return text, encoding
        except (UnicodeEncodeError, ValueError):
            pass
    return unicode_source(text, encoding), 'utf-8'


def schema(name, description, properties, required=()):
    return {'type': 'function', 'function': {'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties,
                       'required': list(required), 'additionalProperties': False}}}


_TEX_TITLE = re.compile(r'\\title\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}', re.S)


def _file_title(path, deadline, facts=None):
    """(label, words) naming a document when it is cheap to read: \\title{} of a .tex, the first heading of a
    Markdown file, the title in a PDF's metadata, else the first line of its first page ("first line": not a
    checked title). ('', '') otherwise, and once `deadline` (time.monotonic) has passed. A PDF's number of pages
    goes into `facts` (a dict) when it is read."""
    if time.monotonic() >= deadline:
        return '', ''
    suffix = path.suffix.lower()
    label = 'title'
    try:
        if suffix == '.pdf':
            from pypdf import PdfReader
            reader = PdfReader(str(path))
            if facts is not None:
                facts['pages'] = len(reader.pages)
            title = str((reader.metadata or {}).get('/Title') or '')
            if len(title.strip()) < 8 and reader.pages:
                text = reader.pages[0].extract_text() or ''
                title, label = next((line for line in text.splitlines() if len(line.strip()) > 12), ''), 'first line'

        elif suffix in ('.tex', '.md', '.txt'):
            with open(path, 'rb') as stream:
                head = stream.read(20000).decode('utf-8', 'replace')
            match = _TEX_TITLE.search(head) if suffix == '.tex' else re.search(r'^#\s+(.+)$', head, re.M)
            title = match.group(1) if match else ''
        else:
            return '', ''
    except Exception:  # an unreadable or malformed file simply has no title here
        return '', ''
    greek = ('alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi rho sigma '
             'tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Phi Psi Omega').split()
    title = re.sub(r'\\([a-zA-Z]+)\*?', lambda m: f' {m.group(1)} ' if m.group(1) in greek else ' ', title)
    title = re.sub(r'[{}$\\~]', ' ', title)
    words = ' '.join(title.split())[:160]
    return (label, words) if words else ('', '')


# The number of pages of a PDF version (path and file_fingerprint) the overview counted.
_PAGE_COUNTS = {}
PAGE_COUNT_SECONDS = 1.0  # what one overview may spend counting the pages of attached PDFs


def _counted_pages(path, info, deadline):
    """The number of pages of the PDF `path`, counted (pdfinfo) before `deadline` or remembered for its version."""
    key = (str(path),) + file_fingerprint(info)
    if key in _PAGE_COUNTS:
        return _PAGE_COUNTS[key]
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None
    from .pdf_figures import page_count
    pages = page_count(path, timeout=remaining)
    if pages:
        if len(_PAGE_COUNTS) >= 512:
            _PAGE_COUNTS.clear()
        _PAGE_COUNTS[key] = pages
    return pages


def implicit_images_allowed(workspace):
    """Images have no read group. Only an unrestricted folder can supply them without an attachment."""
    return not workspace.selected_files_only and all(group <= workspace.allowed_types for group in READ_GROUPS.values())


def workspace_overview(workspace, max_files=None, max_chars=None, title_seconds=2.0):
    """What the open folder holds, for the planners (the routing step and the main agent): one line per file the
    model may be given (the kinds its workspace allows, plus the attachments), with its kind, size, date and a
    title when cheap. Files from earlier conversations are there too. With more files than fit, the most
    recently modified are kept. Returns (text, paths)."""
    root, allowed = workspace.root, workspace.allowed_types
    if implicit_images_allowed(workspace):
        allowed = allowed | {'.png', '.jpg', '.jpeg', '.webp'}
    max_chars = workspace.result_chars if max_chars is None else max_chars
    found = []
    for folder, dirs, names in os.walk(root, followlinks=False):
        # A name that is not valid UTF-8 cannot be sent to the model: left out here; list_files says so when asked.
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in SKIP and text_name(d)
                         and not (Path(folder) / d).is_symlink())
        for name in names:
            path = Path(folder) / name
            if (name.startswith('.') or not text_name(name) or path.is_symlink() or is_project_notebook(path)
                    or workspace._excluded(path)
                    or (source_suffix(path) not in allowed and path not in workspace.pinned)):
                continue
            try:
                info = path.stat()
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                found.append((info.st_mtime, path, info.st_size, info))
    total = len(found)
    found.sort(key=lambda item: -item[0])
    deadline = time.monotonic() + title_seconds
    # The pages of the PDFs attached to the message are counted even without titles, within a bound: they are what
    # will be read, and a scanned book is large for its text.
    counting = time.monotonic() + PAGE_COUNT_SECONDS
    lines, paths, size = [], [], 0
    for mtime, path, nbytes, info in found[:max_files]:
        rel = path.relative_to(root).as_posix()
        kind = 'PDF' if path.suffix.lower() == '.pdf' else 'image' if path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp') \
            else source_suffix(path).lstrip('.') or 'file'
        amount = f'{nbytes / 1e6:.1f} MB' if nbytes >= 1e6 else f'{max(1, round(nbytes / 1e3))} kB'
        # Listing a candidate by name never grants the planner a read outside the selection.
        facts = {}
        label, title = (('', '') if workspace.selected_files_only and path not in workspace.pinned
                        else _file_title(path, deadline, facts))
        if kind == 'PDF' and not facts.get('pages') and path in workspace.pinned:
            facts['pages'] = _counted_pages(path, info, counting)
        if kind == 'PDF' and facts.get('pages'):
            # The pages, not the bytes, tell how much there is to read: a scanned book is large for its text.
            amount = f'{facts["pages"]} pages · {amount}'
        origin = zip_origin(path) if is_source_archive(path) else ''
        # The time too: of two versions of a document saved the same day, the newer is the one meant.
        line = (f'{rel} · {kind} · {amount} · {time.strftime("%Y-%m-%d %H:%M", time.localtime(mtime))}'
                + (f' · {label}: {title}' if title else '')
                + (f' · from the ZIP {json.dumps(origin, ensure_ascii=False)}: read-only and never a template. To have a file changed or a document in its class, the user unzips it and attaches the files'
                   if origin else '') + (' · attached to this message' if path in workspace.pinned else ''))
        if size + len(line) + 1 > max_chars:
            break
        lines.append(line)
        paths.append(rel)
        size += len(line) + 1
    order = sorted(range(len(lines)), key=lambda i: paths[i])
    text = '\n'.join(lines[i] for i in order)
    if total > len(lines):
        text += f'\n[{total - len(lines)} older files not listed: use list_files or search_text]'
    return text, sorted(path.relative_to(root).as_posix() for _, path, _, _ in found)


class Workspace:
    def __init__(self, root, approve=lambda preview: False, allow_python=False, literature=None, read_types=None,
                 numerics=None):
        self.root = Path(root).resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError('Workspace must be a directory')
        self.approve = approve
        self.allow_python = allow_python
        self.numerics = numerics  # A sandbox session bound by controller code (mathagent.numerics).
        self.literature = literature
        self.web = None
        if literature is not None:
            from .web import WebTools
            self.web = WebTools(literature)
        # Set by the interface for answers: runs a literature check (a nested,
        # separately budgeted verifier) and returns its compact JSON result.
        self.checker = None
        self.report_blocker = None
        self.resolve_blocker = None
        self.cancelled = lambda: False
        groups = set(READ_GROUPS) if read_types is None else set(read_types)
        if groups - set(READ_GROUPS):
            raise ValueError('Unknown file group; use tex, pdf, py, text or code')
        self.readable = set().union(*(READ_GROUPS[g] for g in groups)) if groups else set()
        # The kinds of files this workspace allows, kept when a message's attachments narrow `readable`:
        # the workspace overview (workspace_overview) lists those, never more.
        self.allowed_types = set(self.readable)
        self.index = None
        self.notes = None  # memory.Memory, read-only here: the direct chat path and the terminal
        self.result_chars = MAX_RESULT  # set from the model's context by its Agent (result_budget)
        self.pinned = set()
        self.documents = {}  # path -> {'content': text}: saved in memory, read with the file tools, never on disk
        self.excluded_files = set()  # Explicit per-turn file exclusions.
        self.selected_files_only = False
        self.encodings = {}  # path -> encoding of the last read, for files that are not UTF-8
        self.source_archives = {}  # path -> last bounded, immutable source extraction
        # PDF pages a worker's model asked to see (view_pdf_page), held for the message after the tool results.
        # None: not offered (the model reads no images, or its worker does not show pages; enable_page_views).
        self.page_views = None
        self._page_images, self._viewed, self._delivered = [], set(), set()
        # The version (fingerprint, SHA-256) of each PDF this run read or showed pages of, from the first use: text and
        # page images then come from one version of the file (pin_pdf).
        self._pdf_versions = {}
        self.pdf_sources = {}  # durable map supplied by the owning reader
        if self.literature is None:
            self.readable.discard('.pdf')  # PDF extraction uses the literature backend

    def reset_file_selection(self):
        """Start an independent terminal request. Resumed jobs restore their own source versions."""
        self.pinned.clear()
        self._pdf_versions.clear()
        self.pdf_sources = {}
        self.selected_files_only = False
        self.readable = self.allowed_types.copy()

    def pin_files(self, files, *, selected_only=False):
        """Pin source paths, optionally limiting this engine's local reads to the selection."""
        paths = {self.path(filename, pdf=self.literature is not None, office=True) for filename in files}
        if selected_only:
            self.selected_files_only = True
            self.readable.clear()
            self.pinned.clear()
        self.pinned.update(paths - self.excluded_files)

    def add_documents(self, texts):
        """Let the file tools read these texts under their names, such as the long records of a conversation."""
        found = {self.root / name: {'content': text} for name, text in texts.items()}
        self.documents.update(found)
        self.pinned.update(found)

    def _excluded(self, path):
        """Check the current file, including case aliases on some volumes and hard links."""
        if not self.excluded_files or path in self.excluded_files:
            return path in self.excluded_files
        for denied in self.excluded_files:
            try:
                if path.samefile(denied):
                    return True
            except FileNotFoundError:
                continue
        return False

    def path(self, filename, *, pdf=False, office=False, publish=False):
        if not isinstance(filename, str) or not filename:
            raise ValueError('Provide a nonempty relative filename')
        rel = Path(filename)
        if self.root / rel in self.documents:
            return self.root / rel
        if rel.is_absolute() or '..' in rel.parts or any(p.startswith('.') for p in rel.parts):
            raise ValueError('Use a relative path; parent traversal and hidden paths are excluded')
        requested = self.root / rel
        p = requested.resolve()
        if not p.is_relative_to(self.root):
            raise ValueError('Path escapes workspace, possibly through a symlink')
        if any(part.startswith('.') for part in p.relative_to(self.root).parts):
            raise ValueError('Hidden paths are excluded, including symlink targets')
        if p not in self.excluded_files and self._excluded(p):
            raise ValueError('This file is excluded under another name.')
        if is_project_notebook(requested) or is_project_notebook(p):
            raise ValueError('Project notebooks are supplied through the chat’s project or an explicit request to inspect one.')
        suffix = source_suffix(p)
        if requested != p and generic_source_name(requested):
            raise ValueError('Select the actual source file, without links.')
        if suffix not in ATTACHMENT_TEXT and not (pdf and suffix == '.pdf') and not (office and suffix in OFFICE_SUFFIXES):
            if generic_source_name(p) and requested == p and not SKIP.intersection(rel.parts[:-1]):
                if publish or admitted_source(self.root, p):
                    return p
                raise ValueError('Attach this text source to make the current version available.')
            if suffix in OFFICE_SUFFIXES:
                raise ValueError('Word and Excel files are read by the Assistant in an ordinary message, '
                                 'without a selected worker. Other tasks read text, LaTeX, Markdown, code and PDF sources.')
            from .images import is_image
            if is_image(p):
                raise ValueError(f'{filename} is an image, which is not read as text. A worker given it in its '
                                 "task's files sees the picture.")
            raise ValueError('Unsupported extension; use text, LaTeX, Markdown or code files, or a TeX source archive (.tar.gz/.tgz/.tar/.gz)')
        return p

    def office_path(self, filename):
        """Resolve an Office input explicitly selected for this turn."""
        path = self.path(filename, pdf=True, office=True)
        if path.suffix.lower() not in OFFICE_SUFFIXES | {'.pdf', '.csv'}:
            raise ValueError('Office work accepts DOCX, XLSX, PDF or CSV files')
        if path not in self.pinned or self._excluded(path):
            raise ValueError('Select this file as an attachment before using it for Office work')
        if not path.is_file():
            raise ValueError('This attachment is no longer a file in the workspace')
        return path

    def _readable(self, p, *, data=None):
        if self._excluded(p):
            if p in getattr(self, 'delegated_files', ()):
                raise ValueError('This original is reserved for its assigned reader. Use their report instead.')
            raise ValueError('The user excluded this file from the current request')
        if self.selected_files_only and p not in self.pinned:
            raise ValueError('This file is outside the document selection for this request')
        if generic_source_name(p) and not admitted_source(self.root, p, data=data):
            raise ValueError('Attach the current version of this text source before reading.')
        if (source_suffix(p) not in self.readable and p not in self.pinned
                and not (CODE <= self.readable and generic_source_name(p))):
            raise ValueError(f'{p.suffix or p.name} files cannot be read in this task; ask the user to attach the file')

    def text(self, p, *, deadline=None):
        if self._excluded(p) or p.suffix.lower() == '.aux':
            self._readable(p)
        name = p.relative_to(self.root).as_posix() if p.is_relative_to(self.root) else p.name
        archive = is_source_archive(p)
        if archive:
            from .arxiv_source import MAX_ARCHIVE_BYTES
            limit = MAX_ARCHIVE_BYTES
        else:
            limit = MAX_BYTES
        data = source_bytes(p, limit)
        if generic_source_name(p):
            self._readable(p, data=data)
            return generic_source_text(data)
        if archive:
            from .arxiv_source import extract_source
            if self.cancelled():
                raise KeyboardInterrupt
            if deadline is not None and time.monotonic() >= deadline:
                raise ValueError('Source archive reading exceeded its time limit')
            cached = self.source_archives.get(p)
            if cached and cached['sha256'] == hashlib.sha256(data).hexdigest():
                return cached['text']
            until = min(deadline, time.monotonic() + 10) if deadline is not None else time.monotonic() + 10
            extraction = extract_source(data, deadline=until, cancelled=self.cancelled)
            self.source_archives.pop(p, None)
            self.source_archives[p] = extraction
            while len(self.source_archives) > 4:
                self.source_archives.pop(next(iter(self.source_archives)))
            self.encodings.pop(p, None)
            return extraction['text']
        value, encoding = decode_text(data, name)
        if encoding:
            self.encodings[p] = encoding
        else:
            self.encodings.pop(p, None)
        return value

    def files(self, suffixes=None, *, skipped=None):
        """Only list_files collects skipped paths, and only from this walk under the current selection."""
        allowed = TEXT if suffixes is None else suffixes
        if not allowed or self.selected_files_only:
            return

        def usable(path, marker=''):
            if self._excluded(path):
                return False
            if text_name(path.name):
                return True
            if skipped is not None:
                skipped.add(path.relative_to(self.root).as_posix() + marker)
            return False

        for folder, dirs, files in os.walk(self.root, followlinks=False):
            if self.cancelled():
                raise KeyboardInterrupt
            base = Path(folder)
            dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in SKIP
                             and not (base / d).is_symlink() and usable(base / d, '/'))
            for name in sorted(files):
                p = base / name
                if (name.startswith('.') or source_suffix(p) not in allowed or p.is_symlink()
                        or is_project_notebook(p) or not usable(p)):
                    continue
                yield p

    def _visible_pins(self, skipped=None):
        """Pinned paths bypass discovery, so check the entire relative name, including its folders."""
        for path in self.pinned:
            if self._excluded(path):
                continue
            name = path.relative_to(self.root).as_posix()
            if text_name(name):
                yield path
            elif skipped is not None:
                skipped.add(name)

    def list_files(self, offset=0, limit=None):
        if type(offset) is not int or offset < 0 or (limit is not None and (type(limit) is not int or limit < 1)):
            raise ValueError('Use a nonnegative file offset and a positive optional page limit')
        # Include individually pinned file types even if their group is disabled for the wider workspace.
        skipped = set()
        paths = set(self._visible_pins(skipped)).union(self.files(self.readable, skipped=skipped))
        names = (p.relative_to(self.root).as_posix() for p in sorted(paths))
        # Count displayed rows, including skipped names, with stable boundaries even if the caller changes limit.
        cursor = '\n[Continue list_files with offset={}]'
        width = self.result_chars - len(cursor.format(sys.maxsize))
        selected, size = [], 0
        for index, row in enumerate(_listing_rows(names, skipped, width)):
            if index < offset:
                continue
            if len(selected) == limit or size + len(row) > width:
                if not selected:
                    raise ValueError('The context cannot hold this listing and its cursor')
                return '\n'.join(selected) + cursor.format(index)
            selected.append(row)
            size += len(row) + 1
        return '\n'.join(selected) or '(no readable files at this offset)'

    def _document_lines(self, p, deadline=None, needle=None):
        if p in self.documents:
            return self.documents[p]['content'].splitlines(), (), ''
        if p.suffix.lower() != '.pdf':
            text = editor_lines(self.text(p, deadline=deadline))
            return (text.splitlines() if not needle or needle in text.casefold() else []), (), ''
        previous = self.literature.deadline
        if deadline is not None:
            self.literature.deadline = min(deadline, previous) if previous is not None else deadline
        try:
            try:
                summary = self.pdf_document(p)
            except ValueError as exc:  # a LiteratureError
                if getattr(exc, 'code', None) == 'no_text' and self.page_views and self.page_views['total']:
                    from .pdf_figures import page_count
                    pages = page_count(p)
                    error = ValueError(f'{exc}. Its{f" {pages}" if pages else ""} pages can be shown as images '
                                       'with view_pdf_page.')
                    error.code = 'no_text'
                    raise error from None
                raise
            metadata, lines = self.literature._document(summary['document_id'])
            pages = metadata.get('extracted_pages')
            starts = PageStarts(metadata.get('pdf_page_starts', ()), metadata.get('ocr_pages'))
            note = starts.note() + ' PDF extraction can lose layout and change formulas. '
            note += ('Check ambiguous passages with view_pdf_page.' if self.page_views and self.page_views['total']
                     else 'Flag material uncertainty if the original cannot be checked.')
            return lines, starts, (f'{pages} extracted PDF pages; ' if pages else '') + (note + '; ' if note else '')
        finally:
            self.literature.deadline = previous

    def read_file(self, path, start_line=1, end_line=None, start_column=1):
        text, _ = self._file_excerpt(path, start_line, end_line, start_column)
        return text

    def pin_pdf(self, p, expected=None):
        """The SHA-256 of the version of the PDF `p` (resolved) that this run reads: the version of its first read or
        page view, or `expected` (the version a resumed reading began with). Another version is refused, so that the
        text and the page images given to a model always come from one file."""
        if self._excluded(p):
            self._readable(p)
        known = self._pdf_versions.get(p)
        info = p.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > LOCAL_PDF_BYTES:
            raise ValueError(f'PDFs must be regular files up to {LOCAL_PDF_BYTES // (1024 * 1024)} MiB')
        version = file_fingerprint(info)
        if known and known[0] == version:
            digest = known[1]
        else:
            digest = file_digest(p, info, deadline=getattr(self.literature, 'deadline', None))
            if file_fingerprint(p.lstat()) != version:
                raise ValueError(f'{p.name} changed while it was read. Try again.')
        name = p.relative_to(self.root).as_posix()
        if ((known and digest != known[1]) or (expected is not None and digest != expected)
                or self.pdf_sources.get(name, digest) != digest):
            raise ValueError(f'{p.relative_to(self.root).as_posix()} changed after this reading began, so its text '
                             'and its pages could come from different versions. Start the reading again to use the '
                             'new version.')
        self.pdf_sources[name] = digest
        self._pdf_versions[p] = (version, digest)
        return digest

    def pdf_version(self, path):
        """The SHA-256 of the version of the PDF `path` (relative) this run uses, or None if it has not used it."""
        known = self._pdf_versions.get(self.path(path, pdf=True))
        return known[1] if known else None

    @contextmanager
    def _reading_pdf(self, p):
        # A writer can restore the original bytes while Poppler is running. A matching final
        # digest alone would then let text or pixels from the intervening version through.
        self.pin_pdf(p)
        version = self._pdf_versions[p][0]
        try:
            yield
        finally:
            if file_fingerprint(p.lstat()) != version:
                raise ValueError(f'{p.name} changed while it was read. Try again.')

    def pdf_document(self, p, *, library=None):
        """Extract a summary from the same PDF version as this run's page images."""
        with self._reading_pdf(p):
            return (library or self.literature).import_local(str(p.relative_to(self.root)))

    def enable_page_views(self, slots, room):
        """Offer view_pdf_page: at most `slots` page images, `room` bytes in all (what the request's image allowance
        leaves beside the task's own images)."""
        self.page_views = {'total': max(0, slots), 'slots': max(0, slots), 'room': max(0, room)}
        self._page_images, self._viewed, self._delivered = [], set(), set()

    def view_pdf_page(self, path, page):
        from . import images, pdf_figures
        views = self.page_views
        if not views:
            raise ValueError('PDF pages cannot be shown here')
        if type(page) is not int or page < 1:
            raise ValueError('Give a PDF page number, from 1 for the first page')
        p = self.path(path, pdf=True)
        self._readable(p)
        if p.suffix.lower() != '.pdf' or p.is_symlink() or not p.is_file():
            raise ValueError('view_pdf_page shows the pages of a PDF file')
        if p.stat().st_size > LOCAL_PDF_BYTES:
            raise ValueError(f'PDF files are shown up to {LOCAL_PDF_BYTES // (1024 * 1024)} MiB')
        if (p, page) in self._viewed:
            return f'Page {page} of {path} is already shown above.'
        if views['slots'] <= 0:
            raise ValueError(f'No room for another page image in this run: {views["total"]} were shown.')
        with self._reading_pdf(p):
            pages = pdf_figures.page_count(p)
            if pages is not None and page > pages:
                raise ValueError(f'{path} has {pages} pages')
            image = pdf_figures.page_jpeg(p, page)
        if not image or len(image) > min(views['room'], images.MAX_IMAGE_BYTES):
            raise ValueError(f'Page {page} of {path} could not be shown.')
        views['slots'] -= 1
        views['room'] -= len(image)
        self._viewed.add((p, page))
        stem = re.sub(r'[^A-Za-z0-9]+', '-', p.stem).strip('-')[:40] or 'document'
        self._page_images.append((f'{stem}-page-{page}.jpg', image, (p, page, pages)))
        return f'Page {page}{f" of {pages}" if pages else ""} of {path} is shown as an image in the next message.'

    def viewed_pages(self, path):
        """Pages sent in a completed call and their PDF's page count, or None if no pages were sent."""
        target = self.path(path, pdf=True)
        views = [(page, count) for shown, page, count in self._delivered if shown == target]
        if not views:
            return None
        return sorted(page for page, _ in views), next((count for _, count in views if count), None)

    def take_images(self):
        """The pages view_pdf_page drew in this round, for the agent to show after the tool results: (refs, caption)."""
        if not self._page_images:
            return None
        from . import images
        shown, self._page_images = self._page_images, []
        refs = [images.snapshot_bytes(self.root, name, data) for name, data, _ in shown]
        self.page_views['pending'] = refs, [page for _, _, page in shown]
        return refs, 'The PDF pages you asked to see: ' + ', '.join(name for name, _, _ in shown) + '.'

    def acknowledge_page_views(self, messages):
        """Rendering a batch does not mean a budget or context limit let the next call send it."""
        pending = self.page_views and self.page_views.get('pending')
        if pending:
            refs, pages = pending
            if any(row.get('role') == 'user' and row.get('images') == refs for row in messages):
                self._delivered.update(pages)
                del self.page_views['pending']

    def _file_excerpt(self, path, start_line, end_line, start_column):
        # Without end_line, the excerpt runs as far as the result budget allows (result_chars, a share of the
        # model's context); a cut excerpt says where to continue.
        if end_line is None:
            end_line = start_line + 10 ** 9 if type(start_line) is int else 1
        if type(start_column) is not int or start_column < 1:
            raise ValueError('start_column must be a positive character position on the first line')
        if type(start_line) is not int or type(end_line) is not int or not 1 <= start_line <= end_line:
            raise ValueError('Line bounds must be positive integers with start <= end')
        p = self.path(path, pdf=True)
        self._readable(p)
        lines, page_starts, pagination = self._document_lines(p)
        end = min(end_line, len(lines))
        result = f'{path}: {pagination}{len(lines)} total lines; requested excerpt {start_line}-{end}\n'
        remaining = self.result_chars - len(result) - 250
        selected = []
        for index in range(start_line - 1, end):
            column = start_column if index == start_line - 1 else 1
            text = lines[index][column - 1:]
            prefix = f'{index + 1}: ' if column == 1 else f'{index + 1} (from column {column}): '
            prefix = pdf_page_label(page_starts, index + 1, first=index + 1 == start_line) + prefix
            if len(prefix) + len(text) + 1 > remaining:
                if selected:
                    return result + '\n'.join(selected) + f'\n[Continue read_file at start_line={index + 1}, start_column={column}]', index
                take = max(1, remaining - len(prefix) - 1)
                return result + prefix + text[:take] + f'\n[Partial line; continue read_file at start_line={index + 1}, start_column={column + take}]', index
            selected.append(prefix + text)
            remaining -= len(prefix) + len(text) + 1
        return result + '\n'.join(selected), end

    def search_text(self, pattern, offset=0, start_line=1, path=None):
        if not isinstance(pattern, str) or not pattern:
            raise ValueError('Provide nonempty literal search text (not regex)')
        if type(offset) is not int or offset < 0:
            raise ValueError('Use a nonnegative file offset')
        if type(start_line) is not int or start_line < 1:
            raise ValueError('Use a positive starting line')
        pdf_hit = False
        hits, unread, room, needle = [], [], self.result_chars - 280, pattern.casefold()
        deadline = time.monotonic() + 10
        unread_note = '[Not searched because they could not be read: {}]'

        def answer(empty, cursor=None):
            # A file of the search set that could not be read is named with the reason: its silence is not a "no match".
            parts = ['\n'.join(hits) or empty] + ([unread_note.format('; '.join(unread))] if unread else [])
            if pdf_hit:
                parts.append('[Extracted PDF text can lose mathematical layout. Verify ambiguous passages on the page.]')
            return '\n'.join(parts + ([f'[{cursor}]'] if cursor else []))
        # PDFs are searched in their local text extraction (as read_file reads them): pinned ones,
        # and all readable ones when the user allows PDFs. Nothing is uploaded.
        pins = set(self._visible_pins())
        pdfs = [] if self.literature is None else [q for q in pins if q.suffix.lower() == '.pdf']
        if self.literature is not None and '.pdf' in self.readable:
            pdfs += [q for q in self.files({'.pdf'}) if q not in pdfs]
        line_pins = {p for p in pins if p.suffix.lower() not in OFFICE_SUFFIXES}
        paths = sorted(set(self.files(self.readable - {'.pdf'})) | line_pins | set(pdfs))
        scope = ''
        inside = [p for p in paths if self.root / path in p.parents] if isinstance(path, str) and path else []
        if inside:  # a folder, the saved records of the conversation included: only files already allowed above
            paths, path, scope = inside, None, 'the same path, '
        if path is not None:
            # Narrow the usual search set, including the saved reader's aliases and exclusions.
            target = self.path(path, pdf=True)
            self._readable(target)
            if target not in paths:
                raise ValueError('Choose a searchable file from list_files')
            paths = [target]
            scope = 'the same path, '
        for index, p in enumerate(paths[offset:], offset):
            if self.cancelled():
                raise KeyboardInterrupt()
            if time.monotonic() >= deadline:
                return answer('(no matches in files scanned so far)', f'Search time limit; continue search_text with {scope}offset={index}, start_line={start_line if index == offset else 1}')
            try:
                lines, page_starts, _ = self._document_lines(p, deadline=deadline, needle=needle)
            except (OSError, ValueError, UnicodeError) as exc:  # LiteratureError is a ValueError
                if path is not None:
                    raise ValueError('The selected file could not be searched. Try read_file for details.') from None
                if index > offset and time.monotonic() >= deadline:
                    # The time ran out while this file was read: the next search starts with it and has all its time.
                    return answer('(no matches in files scanned so far)', f'Search time limit; continue search_text with {scope}offset={index}, start_line=1')
                entry = f'{p.relative_to(self.root)} ({" ".join(str(exc).split())[:200] or type(exc).__name__})'
                framing = 0 if unread else len(unread_note.format('')) + 1
                if (hits or unread) and len(entry) + 2 + framing > room:
                    return answer('(no matches in files scanned so far)', f'Continue search_text with {scope}offset={index}, start_line=1')
                unread.append(entry[:max(1, room - framing)])
                room -= len(unread[-1]) + 2 + framing
                continue
            for i in range(start_line - 1 if index == offset else 0, len(lines)):
                line = lines[i]
                if self.cancelled():
                    raise KeyboardInterrupt
                if time.monotonic() >= deadline:
                    return answer('(no matches in files scanned so far)',
                                  f'Search time limit; continue search_text with {scope}offset={index}, start_line={i+1}')
                if needle not in line.casefold():
                    continue
                prefix = f'{p.relative_to(self.root)}:{i+1}: ' + pdf_page_label(page_starts, i+1, first=True)
                if (hits or unread) and len(prefix) + len(line) + 1 > room:
                    return answer('(no matches in files scanned so far)', f'Continue search_text with {scope}offset={index}, start_line={i+1}')
                if len(prefix) + len(line) + 1 > room:
                    # An isolated very long line is still addressable with read_file at this line and column.
                    match = re.search(re.escape(pattern), line, re.I)
                    width = max(1, room - len(prefix) - 80)
                    left = max(0, (match.start() if match else 0) - width // 4)
                    excerpt = f'(from column {left+1}) ' + line[left:left + width] + ' [partial line]'
                else:
                    excerpt = line
                pdf_hit |= p.suffix.lower() == '.pdf'
                hits.append(prefix + excerpt)
                room -= len(hits[-1]) + 1
        return answer('(no matches in supported files scanned)')

    def write_file(self, path, content):
        return self._write_file(path, content, max_bytes=MAX_BYTES)

    def create_file(self, path, content, before_create, requested=False):
        """Assistant new_file. Checkpoint the exact bytes before exclusive publication. `requested`: the user named this
        new file, so it needs no second approval, as for a Document."""
        if not callable(before_create):
            raise ValueError('A direct save needs a checkpoint before publication.')
        return self._write_file(path, content, max_bytes=MAX_BYTES, before_create=before_create, requested=requested)

    def verified_creation(self, path, digest):
        """Check the requested path and exact bytes without granting the model a read."""
        from .images import _directory
        try:
            target = self.path(path, publish=True)
            if target != self.root / path:
                return False
            parent = _directory(self.root, target.relative_to(self.root).parts[:-1])
            try:
                data = source_bytes(target.name, dir_fd=parent)
            finally:
                os.close(parent)
            return (hashlib.sha256(data).hexdigest() == digest
                    and (not generic_source_name(target) or admitted_source(self.root, target, data=data)))
        except (OSError, ValueError, RuntimeError):
            return False

    def _publish_approved(self, path, data, anchor, approved):
        """Publish relative to one directory handle. A rename must not redirect or strand the write."""
        from .images import _directory
        parts = path.relative_to(self.root).parts[:-1]

        def verify():
            # Reopen by name without following links. Check the original ancestor
            # as well when we had to create one or more missing directories.
            current = _directory(self.root, parts)
            try:
                if (not os.path.samestat(os.fstat(parent), os.fstat(current))
                        or not os.path.samestat(approved, anchor.lstat())):
                    raise ValueError('The destination folder changed. Review the new path.')
            finally:
                os.close(current)

        if not os.path.samestat(approved, anchor.lstat()):
            raise ValueError('The destination folder changed during approval. Review the new path.')
        parent = _directory(self.root, parts, create=True)
        try:
            verify()
            _, identity = publish_new(path.parent, path.name, data, exact=True, sync=True, dir_fd=parent)
            try:
                register_source(self.root, path, data)
                verify()
            except BaseException:
                unlink_if_unchanged(path.name, identity, dir_fd=parent)
                unregister_source(self.root, path, data)
                raise
        finally:
            os.close(parent)

    def _writable_text(self, path, *, create=False):
        p = self.path(path, publish=create)
        if generic_source_name(p):
            if p.exists():
                self._readable(p)
            return p
        if is_source_archive(p) or source_suffix(p) not in TEXT:
            raise ValueError('This source is read-only. Request a separate text file instead.')
        return p

    def _write_file(self, path, content, *, max_bytes, expected=None, before_create=None, requested=False):
        if not isinstance(content, str) or len(content.encode()) > max_bytes:
            raise ValueError(f'Content must be text, at most {max_bytes} bytes')
        try:
            p = self._writable_text(path, create=True)
        except RuntimeError as exc:  # pathlib reports symlink loops this way before Python 3.13.
            raise ValueError('Choose a path without links.') from exc
        if before_create is not None:
            if p != self.root / path or p.exists():
                raise ValueError('This save needs a new path without links. To change the existing file use Revise. Document '
                                 'saves a new file beside it under the next free name.')
            # Approval is for the folder the user saw. A missing subfolder can be
            # created later, but do not follow a replacement of an existing parent.
            anchor = next(folder for folder in p.parents if folder == self.root or folder.exists())
            approved = anchor.lstat()
            original = None
        else:
            original = p.stat() if p.exists() else None
        old = self.text(p) if original is not None else ''
        if expected is not None and old != expected:
            raise ValueError(f'{path} changed before the edit preview; read it again. No file changed.')
        encoding = self.encodings.get(p) if original is not None else None
        # Preserve an existing CRLF convention; normalize only the displayed diff.
        if '\r\n' in old and '\n' not in old.replace('\r\n', ''):
            content = content.replace('\r\n', '\n').replace('\n', '\r\n')
        # The replacement may explicitly change/remove its declaration, or be a new file.
        try:
            kept = _declared_encoding(content.encode('utf-8'), p) or 'utf-8'
        except ValueError as exc:
            raise ValueError(f'{path}: {exc}; no file changed') from None
        try:
            data = content.encode(kept)
        except UnicodeEncodeError as exc:
            raise ValueError(f'{path} declares {ENCODING_NAMES.get(kept, kept)}, which cannot hold '
                             f'{content[exc.start:exc.end]!r}; no file changed. Save the file as UTF-8 first.') from None
        if generic_source_name(p):
            generic_source_text(data)
        note = (f' (saved as {ENCODING_NAMES.get(kept, kept)})' if kept != 'utf-8' else
                ' (saved as UTF-8; it was not valid UTF-8)' if encoding == FALLBACK else '')
        # Split where an editor does, so that the line numbers agree, but show every character.
        rows = [re.findall(r'[^\r\n]*[\r\n]|[^\r\n]+', text.replace('\r\n', '\n')) for text in (old, content)]
        diff = ''.join(difflib.unified_diff(*rows,
                                           fromfile=path + ' (old)', tofile=path + ' (new)'))
        if not requested and not self.approve(f'WRITE {p}{note}\n{diff or "(no textual changes)"}'):
            return 'User denied the write. No file changed.'
        if before_create is not None:
            before_create(hashlib.sha256(data).hexdigest())
            with _WRITE_LOCK:
                self._publish_approved(p, data, anchor, approved)
            return f'Wrote {path} ({len(data)} bytes)'
        with _WRITE_LOCK:
            target = self.path(path, publish=original is None)
            current = target.stat() if target.exists() else None
            if (target != p or (original is None) != (current is None)
                    or (original is not None and
                        ((original.st_dev, original.st_ino, original.st_mtime_ns) !=
                         (current.st_dev, current.st_ino, current.st_mtime_ns) or self.text(target) != old))):
                raise ValueError(f'{path} changed while approval was pending; request a new diff. No file changed.')
            p.parent.mkdir(parents=True, exist_ok=True)
            fd, temporary = tempfile.mkstemp(prefix='.square-write-', dir=p.parent)
            try:
                with os.fdopen(fd, 'wb') as stream:
                    if original is not None:
                        os.fchmod(stream.fileno(), stat.S_IMODE(original.st_mode))
                    stream.write(data)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, p)
                register_source(self.root, p, data)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
        return f'Wrote {path} ({len(data)} bytes)'

    def replace_text(self, path, old_text, new_text):
        """A unique exact replacement with write_file's approval and race checks."""
        if not isinstance(old_text, str) or not old_text or not isinstance(new_text, str):
            raise ValueError('Provide a nonempty old_text and a text replacement')
        p = self._writable_text(path)
        self._readable(p)
        old = self.text(p)
        # A literal match can be a different passage from the one read_file showed. Check uniqueness
        # on the displayed text, including overlapping matches. Keep offsets in the original file.
        if '\r\n' in old and '\n' not in old.replace('\r\n', ''):
            old_text = old_text.replace('\r\n', '\n').replace('\n', '\r\n')
            new_text = new_text.replace('\r\n', '\n').replace('\n', '\r\n')
        shown, wanted = editor_lines(old), editor_lines(old_text)
        at = shown.find(wanted)
        if '\r' in shown and ('\n' in wanted or '\r' in wanted):
            # A file with mixed line endings can show two identical multi-line passages.
            shown, wanted = (s.replace('\r\n', '\n').replace('\r', '\n') for s in (shown, wanted))
        if at < 0 or shown.find(wanted) != shown.rfind(wanted):
            raise ValueError('old_text must match exactly once as shown by read_file. Include more surrounding text.')
        end = at + len(old_text)
        if old[at:end] != old_text:
            if old_text != new_text:  # Write only the part that differs: the file keeps those characters on each side of it.
                head = len(os.path.commonprefix([old_text, new_text]))
                tail = len(os.path.commonprefix([old_text[head:][::-1], new_text[head:][::-1]]))
                at, end = at + head, end - tail
                old_text, new_text = old_text[head:len(old_text) - tail], new_text[head:len(new_text) - tail]
            hidden = {f'U+{ord(c):04X}' for c, given in zip(old[at:end], old_text) if c != given}
            if hidden:
                raise ValueError(f'read_file shows {", ".join(sorted(hidden))} in this passage as a space. Put it in old_text '
                                 'to remove it, or replace the text on each side of it separately. No file changed.')
        return self._write_file(path, old[:at] + new_text + old[end:], max_bytes=MAX_BYTES, expected=old)

    def run_python(self, code):
        if not self.allow_python:
            return 'Python execution disabled; restart with --allow-python to enable approval prompts.'
        if not isinstance(code, str):
            raise ValueError('Provide Python source')
        if not self.approve('RUN PYTHON (not sandboxed; has your account permissions and the server\'s environment)\n' + code):
            return 'User denied Python execution.'
        # A timeout and output-file limit are guardrails, NOT a security sandbox.
        wrapper = '''import resource
resource.setrlimit(resource.RLIMIT_FSIZE, (1048576, 1048576))
resource.setrlimit(resource.RLIMIT_CPU, (20, 20))
'''
        with tempfile.TemporaryFile() as script, tempfile.TemporaryFile() as out:
            script.write((wrapper + code).encode())
            script.seek(0)
            p = subprocess.Popen([sys.executable, '-'], cwd=self.root, stdin=script,
                                 stdout=out, stderr=out, start_new_session=True)
            timed_out = False
            try:
                p.wait(timeout=30)
            except subprocess.TimeoutExpired:
                timed_out = True
            finally:
                # Also clean up ordinary descendants after an early parent exit.
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):  # macOS says "not permitted" of a group that has just ended
                    pass
                p.wait()
            out.seek(0)
            data = out.read(self.result_chars + 1)
            output = data[:self.result_chars].decode('utf-8', errors='replace')
        return f'Exit {p.returncode}; timeout={timed_out}\n{output}' + (
            f'\n[output cut at {self.result_chars} bytes]' if len(data) > self.result_chars else '')

    def check_reference(self, statement, guesses=None, lookup='precise'):
        if not isinstance(statement, str) or not statement.strip():
            raise ValueError('Describe the result to find a reference for')
        if guesses is not None and (not isinstance(guesses, list) or not all(isinstance(g, dict) for g in guesses)):
            raise ValueError('guesses must be a list of objects')
        if lookup not in ('standard', 'precise'):
            raise ValueError('lookup must be standard or precise')
        if lookup == 'standard':
            return self.checker(statement.strip(), guesses or [], lookup=lookup)
        # Existing precise checker callbacks accept the statement and guesses.
        return self.checker(statement.strip(), guesses or [])

    def schemas(self):
        string = {'type': 'string'}
        integer = {'type': 'integer'}
        kinds = 'selected documents only' if self.selected_files_only else ', '.join(sorted(self.readable))
        if '.tex' in self.readable:
            kinds += ', .tar.gz/.tgz/.tar/.gz TeX sources'
        result = [] if not self.readable and not self.pinned else [
            schema('list_files', f'List nonhidden files the user allows you to read ({kinds}). Continue with offset when paginated.', {'offset': integer, 'limit': integer}),
            schema('search_text', 'Case-insensitive literal search in allowed files'
                   + (', including the extracted text of attached or readable PDFs' if self.literature is not None else ' (not PDFs)')
                   + '. Set path to search a single file. Keep the same scope when continuing with offset and start_line.',
                   {'pattern': string, 'path': string, 'offset': integer, 'start_line': integer}, ['pattern']),
        ]
        if self.readable or self.pinned:
            result.append(schema('read_file', 'Read numbered lines of an allowed or explicitly pinned file'
                   + (', including extracted PDF text. ' + PDF_LOCATORS + ' Also' if self.literature is not None else ';')
                   + ' TeX source archives are read as a labelled, read-only source bundle; members are never executed or written to disk'
                   + f'. At most {self.result_chars:,} characters a call; a longer excerpt says where to continue.',
                   {'path': string, 'start_line': integer, 'end_line': integer, 'start_column': integer}, ['path']))
        if (self.page_views and self.page_views['total'] and self.literature is not None
                and ('.pdf' in self.readable or any(p.suffix.lower() == '.pdf' for p in self.pinned))):
            result.append(schema('view_pdf_page', VIEW_PAGE_NOTE + f' At most {self.page_views["total"]} pages in a run.',
                                 {'path': string, 'page': integer}, ['path', 'page']))
        result += [
            schema('write_file', 'Create/replace a text file ONLY when requested by the user; shows a diff for approval.',
                   {'path': string, 'content': string}, ['path', 'content']),
            schema('replace_text', 'Replace one exact unique passage in an allowed file; shows a diff for approval.',
                   {'path': string, 'old_text': string, 'new_text': string}, ['path', 'old_text', 'new_text']),
        ]
        if self.allow_python and (self.literature is None or self.literature.online):
            result.append(schema('run_python', 'Run Python after explicit approval. Not sandboxed. 30s timeout.',
                                 {'code': string}, ['code']))
        if self.literature is not None:
            web_schemas = self.web.schemas() if self.web is not None else []
            web_names = {item['function']['name'] for item in web_schemas}
            result.extend(item for item in self.literature.schemas() if item['function']['name'] not in web_names)
            result.extend(web_schemas)
        if self.index is not None:
            result.extend(self.index.schemas())
        if self.notes is not None:
            result.append(self.notes.schema(read_only=True))
        if self.numerics is not None:
            result.extend(self.numerics.schemas())
        if self.checker is not None and self.literature is not None and self.literature.online:
            guess = {'type': 'object', 'properties': {
                'authors': {'type': 'array', 'items': string}, 'title': string, 'year': string,
                'locator': {'type': 'string', 'description': 'The theorem, proposition or section named in the citation.'}}}
            result.append(schema('check_reference',
                'Choose the lookup according to what the answer needs from the source. '
                'For books, papers or notes to learn a topic, use standard and give the topic. '
                'For a conclusion that depends on verifying a source, use precise and state the claim, '
                'attribution, quotation or locator. Supply known clues for that task.',
                {'statement': string, 'guesses': {'type': 'array', 'items': guess},
                 'lookup': {'type': 'string', 'enum': ['standard', 'precise'], 'description':
                            'For further reading, use one standard lookup covering the requested topic. '
                            'A record and assessed relevance complete a recommendation; omit unchecked locators. '
                            'Use precise only when the task needs passage evidence for a specific statement, '
                            'attribution or locator.'}}, ['statement', 'lookup']))
        if self.report_blocker:
            result.append(schema('report_blocker',
                                 'Alert the Assistant to a new obstacle that needs its decision. State what is '
                                 'missing and what remains possible. Omit progress, private text and reasoning. '
                                 'Continue independent work within your assignment.',
                                 {'blocker': string, 'partial': string}, ['blocker']))
        if self.resolve_blocker:
            result.append(schema('resolve_blocker',
                                 'After reporting a blocker, identify the successful experiment that resolved '
                                 'it. Use only if the requested calculation is now supported.',
                                 {'experiment_id': string}, ['experiment_id']))
        return result

    def execute(self, name, arguments, *, on_result=None):
        allowed = {s['function']['name'] for s in self.schemas()}
        try:
            if name not in allowed:
                raise ValueError(f'Unknown or disabled tool: {name}')
            if isinstance(arguments, str):
                arguments = json.loads(arguments)
            if not isinstance(arguments, dict):
                raise ValueError('Tool arguments must be an object')
            if name == 'report_blocker':
                if (set(arguments) - {'blocker', 'partial'} or not all(isinstance(v, str) for v in arguments.values())
                        or not arguments.get('blocker', '').strip()):
                    raise ValueError('Supply a blocker and optionally a partial finding.')
                return self.report_blocker(arguments)
            if name == 'resolve_blocker':
                return self.resolve_blocker(**arguments)
            if getattr(self, 'review_role', None):
                from . import survey_tools
                if getattr(self, 'discovery', None) is not None and any(
                        tool['function']['name'] == name for tool in self.discovery.tools(self.review_role)):
                    return self.discovery.execute(self.review_role, name, arguments)
                if name in survey_tools.NAMES:
                    return survey_tools.execute(self.literature, name, arguments)
                if name == 'send_finding' and self.review_role == 'researcher':
                    return self.review_exchange.send(**arguments)
            if self.index is not None and name in self.index.names:
                return self.index.execute(name, arguments, budget=self.result_chars)
            if self.notes is not None and name == 'memory':
                if arguments.get('command') not in ('view', 'search'):
                    raise ValueError('Notes are read-only here: use view or search')
                return json.dumps(self.notes.execute(arguments, budget=self.result_chars), ensure_ascii=False)
            if self.numerics is not None and name in self.numerics.tool_names:
                self.numerics.result_chars = self.result_chars
                return self.numerics.execute(name, arguments)
            if self.web is not None and name in {item['function']['name'] for item in self.web.schemas()}:
                return self.web.execute(name, arguments, on_result=on_result)
            if self.literature is not None and name in {
                    item['function']['name'] for item in self.literature.schemas()}:
                # The literature layer returns bounded valid JSON and handles
                # its own offline gate. Do not split citation JSON mid-record.
                return self.literature.execute(name, arguments)
            value = str(getattr(self, name)(**arguments))
            return value if len(value) <= self.result_chars else value[:self.result_chars] + '\n[TRUNCATED: request a smaller excerpt]'
        except (OSError, ValueError, TypeError, UnicodeError) as e:
            if name in ('report_blocker', 'resolve_blocker') and isinstance(e, OSError):
                raise  # A failed checkpoint must interrupt the worker.
            return f'Tool error: {e}'
