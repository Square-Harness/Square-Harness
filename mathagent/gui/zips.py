# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The files a dropped ZIP brings. Each one is attached by the rules of any other upload, under a name that keeps its
folder; TeX sources stay together, as the .tar.gz bundle every reader already knows. Members are only read, never
extracted to a path. Each file comes with its path in the ZIP, and whatever is not attached with its reason."""
from pathlib import PurePosixPath
import errno
import gzip
import io
from itertools import chain, islice
import os
import posixpath
import re
import stat
import tarfile
import tempfile
import unicodedata
import zipfile
import zlib

from ..arxiv_source import (_DOCUMENTCLASS, _INCLUDE, _INCLUDABLE, _by_name_key, _find_member, _include_paths,
                            MAX_INCLUDE_DEPTH, MAX_MEMBERS,
                            MAX_PATH_BYTES, MAX_SOURCE_FILE_BYTES, MAX_UNCOMPRESSED_BYTES, SOURCE_SUFFIXES, TEX_SUFFIXES,
                            SourceArchiveError, extract_source)
from ..tools import LOCAL_PDF_BYTES, numbered_names
from .store import NAME_BYTES, UPLOAD_BYTES, name_problem, uploadable

# Each draft keeps a file open until its message is sent, and macOS gives a process 256.
MAX_FILES = 100
# ZipFile reads the whole list of members at once, before any count can be checked: some 40,000 of them fit here.
LIST_BYTES = 4 * 1024 * 1024
PICTURES = {'.pdf', '.png', '.jpg', '.jpeg', '.webp', '.eps', '.svg'}
BUILT = ('.aux', '.bcf', '.blg', '.dvi', '.fdb_latexmk', '.fls', '.lof', '.log', '.lot', '.nav', '.out', '.run.xml',
         '.snm', '.synctex.gz', '.toc', '.vrb', '.xdv')
# None of these can scan a stretch of text again from its next occurrence: a hostile file costs linear time.
_COMMENT = re.compile(r'(?<!\\)%.*')
_COMMAND = re.compile(r'\\([A-Za-z@]+)\*?(?:\[[^\[\]{}]*\])*\{([^{}]*)\}')
_ARGUMENT = re.compile(r'\{([^{}]*)\}')
_LOAD = re.compile(r'\\(?:input|include|subfile|(?:sub)?import|(?:sub)?(?:input|include)from)(?![A-Za-z@])')
_FIGURE = re.compile(r'\\(?:include(?:graphics|svg)\*?|begin\s*\{overpic\})\s*(?:\[[^\[\]]*\]\s*)?\{([^{}]{0,500})\}')
_FOLDERS = re.compile(r'\\(?:graphics|svg)path\s*\{((?:\s*\{[^{}]{0,500}\}){1,99})')
# Places looked up for the pictures of one ZIP. A book of 500 figures in 10 folders takes some 10,000.
MAX_LOOKUPS = 100_000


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


def _bundle(name, sources):
    packed = io.BytesIO()
    # The gzip header keeps the ZIP's name, for tools.zip_origin.
    with gzip.GzipFile(name.encode(errors='replace'), 'wb', fileobj=packed, mtime=0) as target, \
            tarfile.open(fileobj=target, mode='w', format=tarfile.GNU_FORMAT) as bundle:
        for path, data in sources.items():
            member = tarfile.TarInfo(str(path))
            member.size = len(data)
            bundle.addfile(member, io.BytesIO(data))
    return packed.getvalue()


def _first_argument(m):
    """A command with its first argument, for _names: nothing for an environment, a label or a citation, which name no
    file, and the file of a class or a package."""
    command = m[1].lower()
    if command in ('begin', 'end', 'label', 'bibitem') or command.endswith('ref') or 'cite' in command:
        return ''
    if 'class' in command or 'package' in command:
        return '{' + ','.join(name.strip() + end for name in m[2].split(',') for end in ('.cls', '.sty')) + '}'
    return m[0]


def _names(text):
    """What a TeX source names: the last part of each argument. The command does not matter, since a paper can take its
    chapters with its own macros."""
    arguments = [*_ARGUMENT.findall(_COMMAND.sub(_first_argument, text)), *(m[4] for m in _INCLUDE.finditer(text) if m[4])]
    return {unicodedata.normalize('NFC', name.strip().strip('"')).rpartition('/')[2]
            for argument in arguments for name in argument.split(',')}


def _figures(texts, pictures):
    """Only omit a picture that a document names unambiguously. Follow literal includes from each
    main file separately: even two papers in the same folder can have different graphics paths."""
    if not pictures:
        return set()
    places = {}
    for path in pictures:
        for key in (path, path.with_suffix('')):  # TeX adds the extension
            places.setdefault(str(key), set()).add(path)
    members = {str(path): text for path, text in texts.items() if len(str(path)) <= MAX_PATH_BYTES}
    equivalent = _by_name_key(members)
    sources = [name for name in members if PurePosixPath(name).suffix.lower() in TEX_SUFFIXES]
    mains = [name for name in sources if (kind := _DOCUMENTCLASS.search(members[name]))
             and kind[2].strip() not in ('subfiles', 'standalone')]
    records, found, lookups = {}, set(), 0
    for main in sorted(mains or sources):
        root = posixpath.dirname(main)
        pending, seen = [(main, root, 0)], set()
        folders, figures = {root}, set()
        while pending:
            path, base, depth = pending.pop()
            if (path, base) in seen or depth > MAX_INCLUDE_DEPTH:
                continue
            seen.add((path, base))
            # A large shared preamble is scanned only once, not once per paper or import path.
            if path not in records:
                text = members[path]
                records[path] = ({f.strip() for m in _FOLDERS.finditer(text) for f in _ARGUMENT.findall(m[1])},
                                 {m[1].strip().strip('"') for m in _FIGURE.finditer(text)},
                                 list(islice(_INCLUDE.finditer(text), MAX_LOOKUPS + 1)))
            dirs, names, links = records[path]
            lookups += len(dirs) + len(names) + len(links)
            if lookups > MAX_LOOKUPS:
                return found
            folders.update(posixpath.join(parent, folder) for parent in (root, base) for folder in dirs)
            figures.update((base, name) for name in names)
            for m in links:
                name, searches, target_base = _include_paths(m, root, base, posixpath.dirname(path))
                child = _find_member(searches, name, members, equivalent, _INCLUDABLE)
                if child:
                    pending.append((child, target_base, depth + 1))
        identified = set()
        for base, name in figures:
            matches = set()
            for folder in chain((base,), folders):
                if (lookups := lookups + 1) > MAX_LOOKUPS:
                    return found
                key = unicodedata.normalize('NFC', posixpath.normpath(posixpath.join(folder, name)))
                matches.update(places.get(key, ()))
                if len(matches) > 1:
                    break
            if len(matches) == 1:
                identified.update(matches)
        found.update(identified)
    return found


def _computed(text):
    """Whether the source includes a TeX file by a name that only TeX can work out. The whole argument of a macro, #1,
    is not one: the text names it where it uses the macro."""
    includes = [m.groups()[1:] for m in _INCLUDE.finditer(text)]
    names = [PurePosixPath(part.strip()) for parts in includes for part in parts if part]
    return len(includes) < len(_LOAD.findall(text)) or any(
        ('\\' in name.name or '#' in name.name) and not re.fullmatch(r'#\d', name.stem)
        and name.suffix.lower() in ('', *SOURCE_SUFFIXES) for name in names)


def _separate(sources, texts, names):
    """The complete TeX documents that share nothing with the other sources: a referee report beside a paper. They can
    leave the bundle, whose readers look for one paper. In doubt none leaves, or a paper would lose its chapters."""
    complete = [path for path, text in texts.items() if path.suffix.lower() in TEX_SUFFIXES and '\\begin{document}' in text
                and (kind := _DOCUMENTCLASS.search(text)) and kind[2].strip() not in ('subfiles', 'standalone')]
    if len(complete) < 2 or any(map(_computed, texts.values())):
        return []

    keys = {path: (path.with_suffix(''), {path.name, path.stem}) for path in sources}  # main.bbl goes with main.tex
    return [path for path in complete if not any(
        other != path and (keys[other][0] == keys[path][0] or keys[other][1] & names[path] or keys[path][1] & names[other])
        for other in sources)]


def files(name, stream, left_out):
    """Yield (name to save, data, its paths in the ZIP) for each file to attach, a PDF as an open temporary file. Only a
    bundle has several paths. `left_out` receives the others as (path, reason)."""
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
    texts = {path: _COMMENT.sub('', data.decode('utf-8', 'replace')) for path, data in sources.items()}
    written = {path: text for path, text in texts.items() if path.suffix.lower() not in ('.bib', '.bbl', '.bst')}
    figures = _figures(written, [path for path in items if path.suffix.lower() in PICTURES])
    tex = [path for path in sources if path.suffix.lower() in TEX_SUFFIXES]
    projects = {path.with_suffix('') for path in tex}
    documents = {path.with_suffix('') for path in tex if _DOCUMENTCLASS.search(texts[path])}
    alone = []
    for path, item in items.items():
        if path in sources:
            continue
        if path in figures:
            left_out.append((path, 'a figure of the TeX sources'))
        elif path.suffix.lower() == '.pdf' and path.with_suffix('') in documents:
            left_out.append((path, 'taken for the PDF of the TeX document of the same name'))
        elif any(path.name.lower().endswith(end) and path.with_name(path.name[:-len(end)] or '_') in projects for end in BUILT):
            left_out.append((path, 'made by LaTeX'))
        elif path.suffix.lower() != '.pdf' and item.file_size > UPLOAD_BYTES:
            left_out.append((path, f'over {UPLOAD_BYTES >> 20} MB'))
        else:
            alone.append(path)

    separate = _separate(sources, texts, {path: _names(written.get(path, '')) for path in sources})
    if len(alone) + len(separate) > MAX_FILES:
        separate = []
    packed = {path: data for path, data in sources.items() if path not in separate}
    bundle, refusal = None, ''
    if len(packed) > 1 and any(path in packed for path in tex):
        try:
            bundle = _bundle(name_problem(name)[1], packed)
            extract_source(bundle)
        except SourceArchiveError as exc:
            bundle, refusal = None, f' Its TeX sources cannot stay in one bundle: {exc}.'
            left_out.append(('the TeX sources as one bundle', f'they are attached one by one. {exc}'))
    chosen = {*alone, *separate, *(() if bundle else packed)}
    alone = [path for path in items if path in chosen]
    if len(alone) > MAX_FILES:
        raise ValueError(f'This ZIP brings {len(alone)} files to attach, more than {MAX_FILES}.{refusal} '
                         'Unzip it and attach the files you need.')
    if sum(items[path].file_size for path in alone) > LOCAL_PDF_BYTES:
        raise ValueError(f'This ZIP expands beyond {LOCAL_PDF_BYTES >> 20} MB. Unzip it and attach the files you need.')

    taken = set()
    if bundle:
        stem = PurePosixPath(name.strip()).stem.encode()[:150].decode(errors='ignore')  # a long name would be refused
        base = name_problem(stem + '.tar.gz')[1]
        taken.add(base.casefold())
        # The documents first: they say what the bundle is.
        yield base, bundle, sorted(packed, key=lambda path: path.with_suffix('') not in documents)
    # The folders that the files do not all share stay in the names: treated/03.csv is saved as treated_03.csv.
    shared = len(os.path.commonprefix([path.parent.parts for path in (*alone, *(packed if bundle else ()))]))
    for path in alone:
        base = path.name
        # LaTeX files load each other by name: a class stays journal.cls.
        by_name = path.suffix.lower() in SOURCE_SUFFIXES - TEX_SUFFIXES
        for folder in () if by_name else reversed(path.parts[shared:-1]):
            if len(folder.encode()) + len(base.encode()) >= NAME_BYTES:
                break
            base = folder + '_' + base
        base = name_problem(base)[1] or 'file'
        # A Mac folder does not tell Data.csv from data.csv.
        base = next(free for free in numbered_names(base) if free.casefold() not in taken)
        taken.add(base.casefold())
        pdf = path.suffix.lower() == '.pdf'
        data = _pour(package, items[path], tempfile.TemporaryFile() if pdf else io.BytesIO())
        if pdf:
            data.flush()
        yield base, data if pdf else data.getvalue(), [path]


def listed(paths):
    """At most eight paths, then their number. Names are cleaned as those of attached files are: whoever made the ZIP
    chose them, and models read this too."""
    shown = ['/'.join(name_problem(part)[1] or '_' for part in PurePosixPath(path).parts) for path in paths[:8]]
    return (', '.join(path if len(path) <= 120 else '…' + path[-120:] for path in shown)
            + (f' and {len(paths) - 8} more' if len(paths) > 8 else ''))


def summary(left_out):
    """What was not attached, by reason."""
    reasons = {}
    for path, reason in left_out:
        reasons.setdefault(reason.rstrip('.'), []).append(path)
    return '; '.join(f'{listed(paths)} ({reason})' for reason, paths in reasons.items())
