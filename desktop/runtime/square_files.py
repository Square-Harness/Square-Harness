# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Descriptor-relative inspection of one native, turn-scoped folder binding."""

from contextlib import ExitStack, contextmanager
import os
import stat
from unicodedata import normalize

from mathagent.source_views.contracts import Coverage, Selection, path_valid
from mathagent.source_views.reader import Entry
from mathagent.tools import MAX_BYTES


_OPEN = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC
_DIR = _OPEN | os.O_DIRECTORY

# Keep at least the exclusions of the native automatic projection. Ordinary
# ignored files can be selected individually. These paths can never be selected.
_PRIVATE = {
    '.git', '.hg', '.svn', '.mathagent', '.ssh', '.gnupg', '.aws', '.kube', '.docker',
    '.config', '.azure', '.keychain', '.envrc', '.gitconfig', '.codex',
}
_CREDENTIALS = {
    'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'credential', 'credentials',
    'secrets', 'secret', 'passwords', 'tokens', 'netrc',
}
_GENERATED = {
    'node_modules', 'venv', '.venv', '__pycache__', 'target', 'dist', 'build',
    '.next', '.tox', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.cache',
}


def generated(path, directory=False):
    """Build output or dependencies, or in them."""
    parts = path.casefold().split('/')
    return any(part in _GENERATED for part in (parts if directory else parts[:-1]))


# What LaTeX and its companions write beside a document, its PDF aside (latexmk's own list of files to clean).
_FROM_TEX = ('aux', 'bbl', 'bcf', 'blg', 'fdb_latexmk', 'fls', 'idx', 'ilg', 'ind', 'lof', 'log', 'lot', 'nav', 'out', 'run.xml',
             'snm', 'synctex.gz', 'toc', 'vrb', 'xdv')


def from_tex(path, exists):
    """Written by a build of LaTeX: by its ending, and by the `.aux` that every build leaves under the same name."""
    stem = next((path[:-len(end) - 1] for end in _FROM_TEX if path.endswith('.' + end)), None)
    return bool(stem) and exists(stem + '.aux')


def _secret(path):
    parts = path.casefold().split('/')
    for name in parts:
        stripped = name.lstrip('.')
        if (not name.isprintable() or name in _PRIVATE or name.startswith('.square-stage-')
                or stripped in ('auth.json', 'project.md', 'project-deleted.md')
                or stripped.partition('.')[0] in _CREDENTIALS
                or name.startswith('.') and stripped.partition('.')[0] in (
                    'env', 'token', 'git-credentials', 'npmrc', 'pypirc')
                or name.rpartition('.')[2] in (
                    'pem', 'key', 'p12', 'pfx', 'jks', 'kdbx', 'env', 'keychain', 'keychain-db')):
            return True
    return False


def _protected(path, directory=False):
    return _secret(path) or generated(path, directory)


def same_name(path):
    """Equal for two paths that some disks take for one: they differ by the case or the Unicode form only."""
    return normalize('NFD', path).casefold()


class FilesError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__({
            'denied': 'This path is outside the permitted selection.',
            'selection_only': 'This turn is limited to supplied material. Linked files are unavailable. '
                              'Keep the limit and explain which evidence is missing.',
            'invalid': 'Use a root-relative source path.',
            'missing': 'This path is absent from the current folder.',
            'stale': 'The folder or source changed. Inspect it again.',
            'too_large': 'The file exceeds the available read budget.',
            'unavailable': 'This path could not be verified.',
            'unsupported': 'Only regular text files in this folder are available.',
            'revoked': 'The linked folder or its permissions changed during this request. Send a message to continue.',
        }[code])


def _identity(info):
    return info.st_dev, info.st_ino


def _version(info):
    return (_identity(info), info.st_mode, info.st_nlink, info.st_ctime_ns, info.st_mtime_ns, info.st_size)


def _kind(info, device):
    if info.st_dev == device:
        if stat.S_ISDIR(info.st_mode):
            return 'directory'
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            return 'file'
    return None


def _checkout(fd, prefix=''):
    """Whether this folder is a repository: it holds something named `.git`, whatever it is (a folder, the file of a
    submodule or of a worktree, a link). trash.rs has the same rule for a folder about to be linked."""
    try:
        os.stat(prefix + '.git', dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return True


@contextmanager
def _directory(parent, name, nested=False):
    fd = os.open(name, _DIR, dir_fd=parent)
    try:
        # A nested checkout or submodule needs its own root and permission.
        if not nested and _checkout(fd):
            raise FilesError('denied')
        yield fd
    finally:
        os.close(fd)


class Files:
    """`output`: open build output, dependencies and the repositories inside this one too, for the user's own eyes
    (square_folder.py). Never for a model."""

    def __init__(self, root, selection: Selection, check, ignored, *, identity=None, output=False):
        if not root.is_absolute() or '..' in root.parts or not isinstance(selection, Selection):
            raise FilesError('invalid')
        self.root, self.identity = root, identity
        self.selection, self.check, self.ignored = selection, check, ignored
        self._refuses = (lambda path, directory=False: _secret(path)) if output else _protected
        self._nested = output
        self.repositories = set()  # those that `entries` met, with `output` only
        self.closed = False
        self._names = {}
        self._explicit = set()
        for target in selection.targets:
            if target.kind == 'file' and self.allows(target.path):
                self._explicit.add(target.path)
                self._explicit.update(target.path[:i + 1] for i, c in enumerate(target.path) if c == '/')

    def close(self):
        self.closed = True
        self._names.clear()

    def allows(self, path):
        """Lexical file scope also used for paths observed in Git."""
        return not self.closed and path_valid(path) and self.selection.includes(path) and not self._refuses(path)

    def _navigate(self, path):
        return any((t.kind == 'tree' and t.contains(path, navigate=True))
                   or not path or t.path.startswith(path + '/') for t in self.selection.targets)

    def _check(self):
        if self.closed:
            raise FilesError('revoked')
        self.check()

    def _ignored(self, paths):
        inputs = [p for p in paths if p and p not in self._explicit]
        return self.ignored(inputs) if inputs else set()

    @contextmanager
    def _root(self):
        # The launcher supplies a canonical path. Re-open one component at a
        # time so replacing even an ancestor with a symlink fails closed.
        fd = None
        try:
            fd = os.open('/', _DIR)
            for part in self.root.parts[1:]:
                child = os.open(part, _DIR, dir_fd=fd)
                os.close(fd)
                fd = child
            identity = _identity(os.fstat(fd))
        except OSError:
            if fd is not None:
                os.close(fd)
            raise FilesError('stale') from None
        try:
            if self.identity is None:
                self.identity = identity
            if self.identity != identity:
                raise FilesError('stale')
            yield fd
        finally:
            os.close(fd)

    def _spelling(self, fd, name):
        # In particular on case-insensitive or normalization-insensitive
        # volumes, a successful open alone cannot verify the selected spelling.
        stamp = _version(os.fstat(fd))
        if stamp not in self._names:
            self._names[stamp] = set(os.listdir(fd))
        if name not in self._names[stamp]:
            raise FilesError('denied')

    @contextmanager
    def _open(self, path, *, directory):
        self._check()
        if not path_valid(path, root=directory):
            raise FilesError('invalid')
        selected = self._navigate(path) if directory else self.selection.includes(path)
        if not selected or self._refuses(path, directory):
            raise FilesError('denied')
        key = path + '/' if directory and path else path
        with self._root() as fd, ExitStack() as stack:
            if self._ignored([key]):
                raise FilesError('denied')
            chain = []
            opened = False
            try:
                parts = path.split('/') if path else []
                for i, name in enumerate(parts):
                    parent = fd
                    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    kind = 'directory' if directory or i < len(parts) - 1 else 'file'
                    if _kind(info, self.identity[0]) != kind:
                        raise FilesError('unsupported')
                    self._spelling(parent, name)
                    if kind == 'directory':
                        fd = stack.enter_context(_directory(parent, name, self._nested))
                    else:
                        fd = os.open(name, _OPEN, dir_fd=parent)
                        stack.callback(os.close, fd)
                    if _version(os.fstat(fd)) != _version(info):
                        raise FilesError('stale')
                    chain.append((parent, name, _version(info)))
                stamp = _version(os.fstat(fd))
                opened = True
                yield fd
                if _version(os.fstat(fd)) != stamp:
                    raise FilesError('stale')
                for parent, name, version in chain:
                    if _version(os.stat(name, dir_fd=parent, follow_symlinks=False)) != version:
                        raise FilesError('stale')
            except FileNotFoundError:
                raise FilesError('stale' if opened else 'missing') from None
            except OSError:
                raise FilesError('unavailable') from None
            finally:
                if self._ignored([key]):
                    raise FilesError('denied')
                self._check()
                with self._root():
                    pass

    def read(self, path, byte_budget=None):
        return self.read_version(path, byte_budget)[0]

    def read_version(self, path, byte_budget=None):
        data, version = self.read_bytes(path, MAX_BYTES if byte_budget is None else byte_budget)
        if b'\0' in data:
            raise FilesError('unsupported')
        return data, version

    def read_bytes(self, path, limit):
        """The bytes of one file, text or not, with the version they were read at. The caller says what may show them."""
        if type(limit) is not int or limit < 0:
            raise FilesError('invalid')
        with self._open(path, directory=False) as fd:
            info = os.fstat(fd)
            size = info.st_size
            if size > limit:
                raise FilesError('too_large')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                data = stream.read(size + 1)
            if len(data) != size:
                raise FilesError('stale')
        return data, _version(info)

    def repository(self, path):
        """The innermost repository inside this folder that holds this item: its path and its identity. None when the
        item belongs to the folder itself. A repository belongs to the one around it."""
        folder = path.rpartition('/')[0]
        if not folder:
            return None
        with self._open(folder, directory=True), self._root() as root:  # which checks each folder of the path, twice
            while folder:
                if _checkout(root, folder + '/'):
                    return folder, _identity(os.stat(folder, dir_fd=root, follow_symlinks=False))
                folder = folder.rpartition('/')[0]
        return None

    def entries(self, directory=''):
        omissions = set()
        candidates = {}
        prefix = directory + '/' if directory else ''
        with self._open(directory, directory=True) as fd:
            for name in os.listdir(fd):
                path = prefix + name
                if not self.selection.includes(path, navigate=True):
                    continue
                if not path_valid(path) or self._refuses(path):
                    omissions.add('excluded')
                    continue
                try:
                    kind = _kind(os.stat(name, dir_fd=fd, follow_symlinks=False), self.identity[0])
                except OSError:
                    omissions.add('unreadable')
                    continue
                if not kind or kind == 'directory' and self._refuses(path, True):
                    omissions.add('excluded')
                    continue
                selected = self._navigate(path) if kind == 'directory' else self.allows(path)
                if selected:
                    key = path + '/' if kind == 'directory' else path
                    candidates[key] = Entry(path, kind)
            ignored = self._ignored(candidates)
            if ignored:
                omissions.add('ignored')
            result = []
            for key, entry in candidates.items():
                if key in ignored:
                    continue
                if entry.kind == 'directory':
                    try:
                        with _directory(fd, entry.path.rpartition('/')[2], self._nested) as inner:
                            if self._nested and _checkout(inner):
                                self.repositories.add(entry.path)
                    except (FilesError, OSError):
                        omissions.add('excluded')
                        continue
                result.append(entry)
            if self._ignored(candidates) != ignored:
                raise FilesError('stale')
        coverage = Coverage('partial', tuple(sorted(omissions))) if omissions else Coverage()
        return sorted(result, key=lambda e: e.path), coverage

    def walk(self, directory=''):
        """Yield files in lexical order. Report gaps without exposing omitted names."""
        pending = [Entry(directory, 'directory')]
        while pending:
            item = pending.pop()
            if item.kind == 'file':
                self._check()
                yield item, Coverage()
                continue
            try:
                entries, coverage = self.entries(item.path)
            except FilesError as error:
                if item.path == directory or error.code in ('stale', 'revoked'):
                    raise
                yield None, Coverage('partial', ('unreadable',))
                continue
            if coverage.state == 'partial':
                yield None, coverage
            pending.extend(sorted(entries, reverse=True,
                                  key=lambda e: e.path + ('/' if e.kind == 'directory' else '')))
