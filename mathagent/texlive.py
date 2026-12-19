# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Install a LaTeX package that a compile reports missing, in the desktop app's own TinyTeX.

Active only in desktop mode when `SQUARE_TEX_AUTOINSTALL=1` and the tools on PATH belong to the ready TinyTeX
tree selected by the desktop launcher through `SQUARE_TEX_BIN`. A system TeX Live is never
changed. The file a log says is missing (a class, a package, a font metric, a Babel
language, a BibTeX style; or Biber, when biblatex asks for it and the tree has none) is looked up
by exact name in the repository's signature-checked package index (`tlmgr search --global
--file`), and the package that holds it is installed with `tlmgr install`, one installation at a
time (`<tree>.lock` next to the tree, the lock the launcher also takes while it installs or
replaces TinyTeX). An installation counts only once the file is found: tlmgr can end with 0 after
a failed download. Each missing file is tried once per compile; the caller retries the compile in
a clean scratch folder after an installation.
"""
import fcntl
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time

from . import runtime

ENVIRONMENT = 'SQUARE_TEX_AUTOINSTALL'
_MISSING_FILE = re.compile(r"File [`'‘]([\w.+-]+\.(?:sty|cls|clo|def|cfg|fd|ldf|bbx|cbx|lbx|tex))['’] not found")
_BABEL = re.compile(r"Package babel Error: Unknown option [`'‘]([a-z]+)['’]")
_LDF = re.compile(r'language definition file ([a-z]+\.ldf)')
_TFM = re.compile(r'=([\w-]+)(?: at [\d.]+pt)? not loadable: Metric \(TFM\) file not found')
_BST = re.compile(r"I couldn't open style file ([\w.-]+\.bst)")
_PACKAGE = re.compile(r'^([\w.+-]+):$')
_BIBER = re.compile(r'Please \(re\)run Biber')
_OFFLINE = ('Unable to download', 'download_file failed', 'not downloaded', 'Cannot load TeX Live database',
            'could not get texlive.tlpdb')
SEARCH_SECONDS = 60
MIN_INSTALL_SECONDS = 15  # an installation is not started with less time than this left


def _managed_bin():
    """Resolve the selected tree on each request. Setup can finish while the GUI is open."""
    configured = os.environ.get('SQUARE_TEX_BIN')
    if not configured or not os.path.isabs(configured):
        return None
    bin_dir = Path(configured)
    root = tree(bin_dir / 'tlmgr')
    if root is None or root.is_symlink() or not (root / '.square-ready').is_file():
        return None
    try:
        managed = root.resolve(strict=True)
        for tool in ('tlmgr', 'latexmk', 'pdflatex', 'kpsewhich'):
            path = bin_dir / tool
            if shutil.which(tool) != str(path) or not path.resolve(strict=True).is_relative_to(managed):
                return None
        if not (root / 'tlpkg' / 'texlive.tlpdb').resolve(strict=True).is_relative_to(managed):
            return None
    except (OSError, RuntimeError):
        return None
    return bin_dir


def compiler():
    """Never switch to an unrelated system compiler while waiting for the selected TinyTeX."""
    if not runtime.desktop or not os.environ.get('SQUARE_TEX_BIN'):
        return shutil.which('latexmk')
    folder = _managed_bin()
    return str(folder / 'latexmk') if folder else None


def unavailable_message(*, compile_request=False):
    if runtime.desktop and os.environ.get('SQUARE_TEX_BIN'):
        return 'TinyTeX is not ready. Check Workspace → LaTeX Status and retry when setup finishes.'
    return ('LaTeX is not installed here, so nothing was compiled.' if compile_request
            else 'LaTeX is not installed here.')


def tlmgr():
    """Only modify the launcher's own writable tree."""
    if not runtime.desktop or os.environ.get(ENVIRONMENT) != '1':
        return None
    folder = _managed_bin()
    if folder is None:
        return None
    root = folder.parents[1]
    if os.access(root, os.W_OK) and os.access(root / 'tlpkg', os.W_OK):
        return str(folder / 'tlmgr')
    return None


def tree(exe):
    """The TeX tree a `<tree>/bin/<platform>/tlmgr` belongs to (symbolic links in the path are kept)."""
    path = Path(os.path.abspath(exe))
    root = path.parents[2] if len(path.parents) > 2 else None
    return root if root is not None and (root / 'tlpkg' / 'texlive.tlpdb').is_file() else None


def missing_files(log, bibliography_log=''):
    """The files a compile log says are missing, in the order they appear, without repeats."""
    names = []
    for match in _MISSING_FILE.finditer(log or ''):
        names.append(match.group(1))
    for match in _LDF.finditer(log or ''):
        names.append(match.group(1))
    for match in _BABEL.finditer(log or ''):
        names.append(match.group(1) + '.ldf')
    for match in _TFM.finditer(log or ''):
        names.append(match.group(1) + '.tfm')
    for match in _BST.finditer(bibliography_log or ''):
        names.append(match.group(1))
    return list(dict.fromkeys(names))


def _run(command, deadline, cancel):
    """Run a tlmgr command in its own process group until it ends, the deadline passes or `cancel` is set."""
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               start_new_session=True, text=True, errors='replace')
    try:
        while True:
            try:
                output, _ = process.communicate(timeout=0.2)
                return process.returncode, output
            except subprocess.TimeoutExpired:
                if cancel is not None and cancel.is_set():
                    raise KeyboardInterrupt
                if time.monotonic() >= deadline:
                    return None, ''
    finally:
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=10)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()


def package_for(exe, name, deadline, cancel=None):
    """The package that holds a file of exactly this name, from the repository's index, or None."""
    code, output = _run([exe, 'search', '--global', '--file', '/' + name], min(deadline, time.monotonic() + SEARCH_SECONDS),
                        cancel)
    if code != 0:
        return None
    candidates, package = [], None
    for line in output.splitlines():
        heading = _PACKAGE.match(line)
        if heading:
            package = heading.group(1)
        elif package and line.startswith('\t') and line.strip().rsplit('/', 1)[-1] == name:
            candidates.append(package)
    # Development snapshots (latex-base-dev, ...) also hold the standard files: take the release.
    stable = [p for p in dict.fromkeys(candidates) if not p.endswith('-dev')]
    return stable[0] if stable else None


def _found(exe, name):
    """Whether the tree now has this file (or, for biber, its program)."""
    bin_dir = Path(exe).parent
    if name == 'biber':
        return (bin_dir / 'biber').exists()
    try:
        return subprocess.run([bin_dir / 'kpsewhich', name], stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=30).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


class _Lock:
    """The installation lock shared with the desktop launcher, waited for until the deadline."""

    def __init__(self, root, deadline, cancel):
        self.path, self.deadline, self.cancel, self.file = root.parent / (root.name + '.lock'), deadline, cancel, None

    def __enter__(self):
        self.file = open(self.path, 'a')
        while True:
            try:
                fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except BlockingIOError:
                if self.cancel is not None and self.cancel.is_set():
                    self.file.close()
                    raise KeyboardInterrupt
                if time.monotonic() >= self.deadline:
                    self.file.close()
                    raise TimeoutError
                time.sleep(0.2)

    def __exit__(self, *exc):
        self.file.close()


def install_missing(log, tried, deadline, cancel=None, bibliography_log=''):
    """Install the package for the first missing file of this log not yet in `tried` (which is updated).

    Returns None when automatic installation is off or nothing new is missing, else
    (package or None, a sentence for the author)."""
    exe = tlmgr()
    if exe is None:
        return None
    names = missing_files(log, bibliography_log)
    # biblatex asks for Biber, a program: the tree's own one, since another Biber on PATH
    # (a system one) reads a different control-file version.
    if _BIBER.search(log or '') and not (Path(exe).parent / 'biber').exists():
        names.append('biber')
    names = [name for name in names if name not in tried]
    if not names:
        return None
    name = names[0]
    tried.add(name)
    if deadline - time.monotonic() < MIN_INSTALL_SECONDS:
        return None, f'{name} is missing; there was no time left to install it. Compile again to install it.'
    try:
        with _Lock(Path(exe).parents[2], deadline, cancel):
            if tlmgr() != exe:
                return None, 'The managed LaTeX installation changed. Compile again when LaTeX is ready.'
            package = 'biber' if name == 'biber' else package_for(exe, name, deadline, cancel)
            if package is None:
                return None, (f'{name} is missing, and no LaTeX package in the TeX Live repository holds it '
                              '(or the repository could not be reached). Check the name, or add the file to the document.')
            code, output = _run([exe, 'install', package], deadline, cancel)
            if code != 0 and 'update --self' in output:
                # The repository moved on and asks for a newer tlmgr first.
                if _run([exe, 'update', '--self'], deadline, cancel)[0] == 0:
                    code, output = _run([exe, 'install', package], deadline, cancel)
            # tlmgr can end with 0 when a download failed: the file itself is the proof.
            if code == 0 and _found(exe, name):
                return package, f'Installed the LaTeX package {package} (for {name}).'
    except TimeoutError:
        return None, f'Timed out waiting for the LaTeX installer to install {name}. Compile again.'
    if code is None:
        return None, f'Installing the LaTeX package {package} (for {name}) did not finish in time. Compile again.'
    if any(sign in output for sign in _OFFLINE):
        detail = 'the TeX Live package server could not be reached'
    else:
        detail = next((line.strip() for line in reversed(output.splitlines()) if line.strip()), 'no detail')
    return None, (f'Could not install the LaTeX package {package} (for {name}): {detail[:200]}. '
                  'Check the network, or use Install LaTeX Again in the Workspace menu.')
