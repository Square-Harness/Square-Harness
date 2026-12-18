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
