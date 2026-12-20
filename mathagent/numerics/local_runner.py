# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Desktop entry point for one Python Lab job, launched inside sqh-sandbox.

The Docker build includes a standalone runner with fixed container paths. Load
a private instance so its protocol, fork, limits and result collection stay
shared without changing the Docker image or patching the interpreter's modules.
"""
import importlib.util
import os
from pathlib import Path
import shutil
import stat
import sys


def forbid_privilege_gain():
    if sys.platform == 'darwin':
        return  # The helper already applied the macOS Seatbelt profile.
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError(ctypes.get_errno(), 'cannot set no_new_privs')
    if libc.prctl(39, 0, 0, 0, 0) != 1:  # PR_GET_NO_NEW_PRIVS without reading /proc
        raise OSError('no_new_privs is not in effect')


def open_regular(path):
    """Surviving child processes may have replaced a file with a link or FIFO."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f'{os.path.basename(path)} is not a regular file')
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_capped(path, limit):
    """Measure and read captured output on the same checked descriptor."""
    try:
        with os.fdopen(open_regular(path), 'rb') as stream:
            size = os.fstat(stream.fileno()).st_size
            if size <= limit:
                return stream.read(size).decode('utf-8', 'replace'), False
            half = max(limit // 2, 1)
            head = stream.read(half)
            stream.seek(size - half)
            tail = stream.read(half)
    except OSError:
        return '', False
    marker = f'\n[... {size - 2 * half} bytes omitted ...]\n'
    return head.decode('utf-8', 'replace') + marker + tail.decode('utf-8', 'replace'), True


class RunFiles:
    """Route the runner's /tmp enumeration and space check to the job directory."""

    def __init__(self, scratch):
        self.scratch = scratch

    def __getattr__(self, name):
        return getattr(os, name)

    def scandir(self, folder):
        return os.scandir(self.scratch if folder == '/tmp' else folder)

    def statvfs(self, folder):
        return os.statvfs(self.scratch if folder == '/tmp' else folder)

    @staticmethod
    def open(path, flags, *args):
        if (flags & os.O_ACCMODE) == os.O_RDONLY and path != os.devnull:
            return open_regular(path)
        return os.open(path, flags, *args)


def main():
    # sqh-sandbox starts the isolated interpreter in its verified scratch folder.
    root = os.getcwd()
    if not sys.flags.isolated or root != os.environ.get('TMPDIR') or root != os.environ.get('HOME'):
        raise SystemExit('Expected the desktop sandbox working directory.')
    script = Path(__file__).with_name('docker') / 'runner.py'
    spec = importlib.util.spec_from_file_location('experiment_runner', script)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    runner.WORK, runner.OUTPUT_DIR = root + '/.sqh', root + '/outputs'
    runner.forbid_privilege_gain = forbid_privilege_gain
    runner.os = RunFiles(root)
    runner.read_capped = read_capped
    original_name = runner.returned_name

    def returned_name(path):
        folder, name = os.path.split(path)
        return name if folder == root else original_name(path)

    runner.returned_name = returned_name

    # The helper forbids copying modes and timestamps. Copy only cache contents.
    runner.MPL_TEMPLATE = ''
    if len(sys.argv) > 1:
        if len(sys.argv) != 3 or sys.argv[1] != '--mpl-template' or not os.path.isabs(sys.argv[2]):
            raise SystemExit('Expected --mpl-template ABSOLUTE_PATH')
        template, target = sys.argv[2], runner.WORK + '/mpl'
        for folder, _, names in os.walk(template):
            here = os.path.join(target, os.path.relpath(folder, template))
            os.makedirs(here, mode=0o700, exist_ok=True)
            for name in names:
                shutil.copyfile(os.path.join(folder, name), os.path.join(here, name), follow_symlinks=False)
        os.environ['MPLCONFIGDIR'] = target
    runner.main()


if __name__ == '__main__':
    main()
