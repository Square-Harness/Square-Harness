# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Scratch space for the TeX tools and the maps that outlive a build."""
from contextlib import contextmanager
import os
import shutil
import stat
import sys
import tempfile
import threading
import weakref
from pathlib import Path

from .ledger import _regular


def scratch():
    """Keep the compiler's unbounded log off RAM filesystems, including a private or bind-mounted /tmp."""
    default = tempfile.gettempdir()
    if sys.platform != 'linux':
        return default
    try:
        # Match device numbers, independent of mountpoint spelling, escapes and symlinks.
        with open('/proc/self/mountinfo', 'rb') as mounts:
            memory = {line.split()[2] for line in mounts
                      if line.partition(b' - ')[2].startswith((b'tmpfs ', b'ramfs '))}
    except OSError:
        return default  # No mount information. Respect the operator's TMPDIR.
    for folder in dict.fromkeys((default, '/var/tmp', '/tmp')):
        try:
            dev = os.stat(folder).st_dev
        except OSError:
            continue
        if f'{os.major(dev)}:{os.minor(dev)}'.encode() not in memory and os.access(folder, os.W_OK | os.X_OK):
            return folder
    raise OSError('LaTeX needs disk-backed scratch space. Set TMPDIR to a writable directory on disk.')


# LaTeX's own source files, among all it can read.
SOURCES = ('.tex', '.ltx', '.sty', '.cls', '.tikz', '.pgf')


def expose(top, folder, base=None, check=lambda: None, closed=None):
    """Let a build in scratch folder `top` read the files of the source's `folder` without being able to change them.
    Returns (the folder to compile in, the folder to add to TeX's search paths). TeX writes where it compiles, so
    that folder never holds a link to a user's file. The search folder links all the others, however many there are.
    With `base`, what is beside the source's folder and beside its parents, up to `base`, answers to `../`, where TeX
    does not write (openout_any=p). Symbolic links and hidden files are left out where that takes no walk of the
    workspace; `refused` finds the others in what the build read.
    `closed` says which paths of `base` are left out too, where that takes no other walk either.
    `check` is called along the way and stops the work by raising."""
    folder, run, search = Path(folder).resolve(), Path(top, 'square-writeup-run'), Path(top, 'square-writeup-files')
    if closed is not None:
        root = Path(base).resolve()
        out = lambda path: closed(Path(path).relative_to(root).as_posix())
    else:
        out = lambda path: False
    kept = _mirror(folder, search, check, out)
    if base is not None and folder != Path(base).resolve() and folder.is_relative_to(Path(base).resolve()):
        here, place = Path(base).resolve(), Path(top, 'parents')
        place.mkdir()
        for part in folder.relative_to(here).parts:
            # Its own name first: the entry that leads to the source then finds it taken, however the disk spells it.
            if here / part == folder:
                _link(search, place / part)
            else:
                (place / part).mkdir()
            for entry in _entries(here):
                check()
                if not out(entry.path):
                    _link(entry.path, place / entry.name)
            here, place = here / part, place / part
        run = place.with_name(run.name)
    run.mkdir()
    # \include{chapter/one} writes chapter/one.aux.
    for current, entries in kept.items():
        check()
        if any(entry.name.lower().endswith('.tex') for entry in entries):
            try:
                (run / current.relative_to(folder)).mkdir(parents=True, exist_ok=True)
            except OSError:  # a path too long: LaTeX says so if the document needs it
                pass
    return run, search


def refused(names, folder, base=None):
    """The first of the files a build read, named from the source's `folder`, that it may not read: a hidden file, one
    reached through a symbolic link, or one outside `base`. TeX follows a ../ on the real disk (figures/../.x), out of
    the search folder."""
    folder = os.path.realpath(folder)
    base = Path(folder if base is None else os.path.realpath(base))
    for name in sorted(names):
        path = os.path.normpath(os.path.join(folder, name))
        if (not Path(path).is_relative_to(base) or os.path.realpath(os.path.join(folder, name)) != path
                or any(part.startswith('.') for part in Path(path).relative_to(base).parts)):
            return name
    return None


def _mirror(folder, place, check, out=lambda path: False):
    """Make `place` answer for `folder`, without symbolic links. Returns its folders with what each holds."""
    # A folder with nothing to leave out is one link. The others are made again, entry by entry.
    kept, partial, waiting = {}, {folder}, [folder]
    while waiting:
        check()
        current = waiting.pop()
        found = _entries(current, partial)
        kept[current] = [entry for entry in found if not out(entry.path)]
        if len(kept[current]) < len(found):
            partial.add(current)
        waiting.extend(Path(entry.path) for entry in kept[current] if entry.is_dir(follow_symlinks=False))
    for left_out in list(partial):
        while left_out != folder:
            left_out = left_out.parent
            partial.add(left_out)
    for current in sorted(partial):
        check()
        try:
            (place / current.relative_to(folder)).mkdir()
        except OSError:
            continue
        for entry in kept[current]:
            if Path(entry.path) not in partial:
                _link(entry.path, place / current.relative_to(folder) / entry.name)
    return kept


def _link(source, target):
    """One entry that cannot be linked (a path too long, a name this disk already has) is missing, not the build."""
    try:
        os.symlink(source, target)
    except OSError:
        pass


def _entries(folder, partial=None):
    """The regular files and folders of `folder`, without hidden ones and links; `partial` gets it for a link (or a
    device), not for a hidden file: nearly every folder of a Mac has one, and `refused` finds it."""
    try:
        with os.scandir(folder) as found:
            entries = list(found)
    except OSError:
        entries = []
        if partial is not None:
            partial.add(folder)
    kept = [entry for entry in entries if not entry.name.startswith('.')
            and (entry.is_file(follow_symlinks=False) or entry.is_dir(follow_symlinks=False))]
    if partial is not None and any(not (entry.is_file(follow_symlinks=False) or entry.is_dir(follow_symlinks=False))
                                   for entry in entries):
        partial.add(folder)
    return kept


class PinnedFile:
    """Pin a build output through scratch cleanup or an atomic map replacement.

    This is a writer for ledger._atomic_write. Reads and copies share this file only while the
    compile result or lookup is alive. The on-disk format remains the compiler's original gzip.
    """
    def __init__(self, path):
        _regular(path)
        self._file = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
        weakref.finalize(self, self._file.close)
        info = os.fstat(self._file.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError('Expected a regular compilation output file')
        self.size = info.st_size
        self._lock = threading.Lock()

    def __bool__(self):
        return bool(self.size)

    @contextmanager
    def reader(self):
        with self._lock:
            self._file.seek(0)
            yield self._file

    def __call__(self, target):
        with self.reader() as source:
            shutil.copyfileobj(source, target)
