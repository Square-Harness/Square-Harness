# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local Git observations after admission by the Desktop broker.

Only Git's installed read operations run. A private projection supplies refs,
index and local objects without repository config, hooks, alternate stores or
network access. Working bytes always come from the scoped Desktop file reader.
"""

from contextlib import contextmanager
from dataclasses import asdict
from hashlib import sha1, sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from mathagent.source_views.contracts import FileVersion, path_valid
from mathagent.tools import MAX_BYTES


class GitError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _stale():
    raise GitError('stale', 'The observation changed. Inspect the selection again.')


def _unsupported():
    raise GitError('unsupported', 'This Git layout cannot be inspected safely from the linked folder.')


def _coverage(reasons):
    return {'state': 'partial' if reasons else 'complete', 'reasons': sorted(reasons)}


def _blob(run, oid):
    size = int(run('cat-file', '-s', oid))
    if size > MAX_BYTES:
        raise GitError('too_large', 'This Git blob exceeds the file read budget.')
    raw = run('cat-file', 'blob', oid)
    if len(raw) != size:
        _stale()
    return raw


def _stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _identity(root):
    flags = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
    try:
        fd = os.open('/', flags)
        try:
            for name in root.parts[1:]:
                child = os.open(name, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            info = os.fstat(fd)
            return info.st_dev, info.st_ino
        finally:
            os.close(fd)
    except OSError:
        _stale()


def _metadata(root, path):
    """Read plain local metadata without following any component through a link."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        folder = os.open(root, flags | os.O_DIRECTORY)
        try:
            dev = os.fstat(folder).st_dev
            parts = path.split('/')
            for part in parts[:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=folder)
                os.close(folder)
                folder = child
                if os.fstat(folder).st_dev != dev:
                    _unsupported()
            fd = os.open(parts[-1], flags, dir_fd=folder)
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_dev != dev or info.st_nlink != 1:
                    _unsupported()
                data = stream.read()
                if _stamp(os.fstat(fd)) != _stamp(info):
                    _stale()
                return data
        finally:
            os.close(folder)
    except FileNotFoundError:
        return None
    except OSError:
        _unsupported()


def _init(path):
    (path / 'refs').mkdir(parents=True)
    (path / 'objects').mkdir()
    (path / 'info').mkdir()
    (path / 'HEAD').write_bytes(b'ref: refs/heads/unborn\n')


def _command(repo, work, *args, data=b'', stream=False):
    binaries = ('/usr/bin/git',)
    if sys.platform == 'darwin':
        binaries = ('/Library/Developer/CommandLineTools/usr/bin/git',
                    '/Applications/Xcode.app/Contents/Developer/usr/bin/git')
    binary = next((name for name in binaries if os.access(name, os.X_OK)), None)
    if not binary:
        how = 'run xcode-select --install in Terminal' if sys.platform == 'darwin' else 'install the git package'
        raise GitError('unavailable', 'This folder has Git ignore rules or history, and Square needs Git to respect them. '
                                      f'To use this folder, {how}, then send the message again.')
    env = dict(PATH='/usr/bin:/bin', LC_ALL='C', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_ATTR_NOSYSTEM='1', GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0',
               GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1', GIT_ALLOW_PROTOCOL='',
               GIT_DIR=str(repo), GIT_WORK_TREE=str(work))
    if args[0] != 'check-ignore':
        env['GIT_LITERAL_PATHSPECS'] = '1'
    cmd = [binary, '--no-pager', '-c', 'core.hooksPath=' + os.devnull, '-c', 'core.fsmonitor=false', *args]
    try:
        if stream:
            return subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, cwd=work, env=env)
        result = subprocess.run(cmd, input=data, cwd=work, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, check=False)
    except OSError:
        raise GitError('unavailable', 'Local Git could not start.') from None
    if result.returncode and not (args[0] == 'check-ignore' and result.returncode == 1):
        raise GitError('unavailable', 'Local Git could not verify the selected revision or path.')
    return result.stdout


def _batch_blob(sizes, contents, oid):
    """Request one object per round-trip. No unread requests survive a page break."""
    request = oid.encode() + b'\n'
    sizes.stdin.write(request)
    sizes.stdin.flush()
    header = sizes.stdout.readline()
    fields = header.split()
    if len(fields) == 2 and fields[-1] == b'missing':
        return None, 'unavailable'
    if len(fields) != 3 or fields[:2] != [oid.encode(), b'blob'] or not fields[2].isdigit():
        raise GitError('unavailable', 'Git could not verify the selected object.')
    size = int(fields[2])
    if size > MAX_BYTES:
        return None, 'too_large'
    contents.stdin.write(request)
    contents.stdin.flush()
    if contents.stdout.readline() != header:
        _stale()
    raw = contents.stdout.read(size)
    if len(raw) != size or contents.stdout.read(1) != b'\n':
        _stale()
    return raw, None


@contextmanager
def _project(root):
    git = root / '.git'
    if not git.is_dir() or git.is_symlink():
        if git.exists() or git.is_symlink():
            _unsupported()
        raise GitError('missing', 'The linked folder is not a Git root.')
    with TemporaryDirectory() as tmp:
        private = Path(tmp)
        _init(private)
        stamps = {}
        def observe(path):
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                _unsupported()
            stamps[path] = _stamp(info)
            return info

        observe(git)
        for name in ('HEAD', 'index', 'packed-refs', 'shallow', 'info/exclude'):
            try:
                info = observe(git / name)
            except FileNotFoundError:
                info = None
            data = _metadata(git, name)
            if (info is None) != (data is None):
                _stale()
            if data is not None:
                (private / name).write_bytes(data)
                # Git's racy-clean check uses the index time. Giving the copy
                # a newer timestamp can hide same-size edits in the same second.
                if name == 'index':
                    os.utime(private / name, ns=(info.st_atime_ns, info.st_mtime_ns))
            elif name == 'HEAD':
                _unsupported()
        # No symbolic refs outside the local namespace. Omit interrupted lock files.
        refs = [git / 'refs']
        while refs:
            folder = refs.pop()
            observe(folder)
            for path in folder.iterdir():
                if path.name.endswith('.lock'):
                    continue
                relative = path.relative_to(git)
                if stat.S_ISDIR(observe(path).st_mode):
                    (private / relative).mkdir()
                    refs.append(path)
                else:
                    value = _metadata(git, str(relative))
                    if value is None:
                        _stale()
                    (private / relative).write_bytes(value)
        # Expose only ordinary object fanouts and packs. Do not copy pack bytes
        # or use the real objects/info (which can redirect to other repositories).
        store = git / 'objects'
        observe(store)
        for child in store.iterdir():
            if not re.fullmatch('pack|[0-9a-f]{2}', child.name):
                continue
            if not stat.S_ISDIR(observe(child).st_mode):
                _unsupported()
            with os.scandir(child) as entries:
                if any(not entry.is_file(follow_symlinks=False) for entry in entries):
                    _unsupported()
            (private / 'objects' / child.name).symlink_to(child)
        try:
            yield private
        finally:
            for path, stamp in stamps.items():
                if _stamp(path.lstat()) != stamp:
                    _stale()


class Git:
    def __init__(self, root, allows, check, *, page_size, read_working, explicitly_selected=frozenset(),
                 identity=None, result_chars=None, identify=None):
        self.root = Path(root)
        if not self.root.is_absolute() or '..' in self.root.parts or type(page_size) is not int or page_size < 1:
            raise GitError('invalid', 'Invalid Git inspection context.')
        self.identity = identity
        self.allows, self._check = allows, check
        self.read_working = read_working
        self.explicit = frozenset(explicitly_selected)
        self.page_size = page_size
        self.result_chars = result_chars
        self.identify = identify
        self._cursors = {}
        self._ignored = {}

    def check(self):
        self._check()
        identity = _identity(self.root)
        if self.identity is None:
            self.identity = identity
        if self.identity != identity:
            _stale()

    def ignored(self, paths):
        """Apply current ignore files even outside Git. Cache only exact rule sets."""
        self.check()
        paths = set(paths)
        git = self.root / '.git'
        rules = {}
        if git.is_dir() and not git.is_symlink():
            rules['.git/info/exclude'] = _metadata(self.root, '.git/info/exclude')
        signatures = {}
        digests = {}
        for path in paths:
            raw = path.removesuffix('/')
            if not path_valid(raw) or '.git' in raw.casefold().split('/'):
                raise GitError('invalid', 'Invalid ignore target.')
            keys = ['.git/info/exclude', '.gitignore']
            parts = raw.split('/')
            keys.extend('/'.join(parts[:i]) + '/.gitignore' for i in range(1, len(parts)))
            for key in keys[1:]:
                if key not in rules:
                    rules[key] = _metadata(self.root, key)
            for key in keys:
                if key not in digests:
                    digests[key] = sha256(rules[key]).digest() if rules.get(key) else None
            signatures[path] = tuple(digests[k] for k in keys)
        missing = [p for p in paths if any(signatures[p]) and
                   self._ignored.get(p, (None,))[0] != signatures[p]]
        if missing:
            with TemporaryDirectory() as tmp:
                work = Path(tmp)
                repo = work / '.git'
                _init(repo)
                for key, data in rules.items():
                    if data:
                        (work / key).parent.mkdir(parents=True, exist_ok=True)
                        (work / key).write_bytes(data)
                payload = b''.join(('./' + p).encode() + b'\0' for p in missing)
                found = _command(repo, work, 'check-ignore', '--no-index', '-z', '--stdin', data=payload)
                ignored = {p[2:] for p in found.decode().split('\0') if p}
                for p in missing:
                    self._ignored[p] = signatures[p], p in ignored
        self.check()
        return {p for p in paths if any(signatures[p]) and self._ignored[p][1]}

    @contextmanager
    def _open(self):
        self.check()
        try:
            with _project(self.root) as repo:
                def run(*args, stream=False):
                    self.check()
                    return _command(repo, self.root, *args, stream=stream)
                yield run
        except (OSError, UnicodeError):
            raise GitError('unavailable', 'Cannot verify local Git metadata.') from None
        finally:
            self.check()

    def _allowed(self, paths, reasons):
        visible = {p for p in paths if path_valid(p) and self.allows(p)}
        visible -= self.ignored(visible - self.explicit)
        if len(visible) != len(paths):
            reasons.add('excluded')
        return visible

    def _authorize(self, path):
        if not isinstance(path, str) or not self._allowed({path}, set()):
            raise GitError('denied', 'This path is outside the permitted selection.')

    def _resolve(self, run, view):
        if view == 'working':
            return view
        if not isinstance(view, str):
            raise GitError('invalid', 'Select a local revision.')
        if view == 'index' or view.startswith('index:'):
            observed = 'index:' + sha256(run('ls-files', '--stage', '-z')).hexdigest()
            if view != 'index' and view != observed:
                _stale()
            return observed
        if (not path_valid(view) or view.startswith('-') or not view.isprintable()
                or any(c in view for c in '~^:?*[ @\\') or '..' in view):
            raise GitError('invalid', 'Use HEAD, a local branch, tag or commit ID.')
        return run('rev-parse', '--verify', '--end-of-options', view + '^{commit}').decode().strip()

    def resolve(self, view):
        if view == 'working':
            self.check()
            return view
        with self._open() as run:
            return self._resolve(run, view)

    @staticmethod
    def _manifest(run, view, path=None):
        index = view.startswith('index:')
        target = ('--', path) if path else ()
        if index:
            output = run('ls-files', '--stage', '-z', *target)
        elif path:
            output = run('ls-tree', '-z', view, *target)
        else:
            output = run('ls-tree', '-r', '-z', view)
        files = {}
        for record in output.split(b'\0'):
            if not record:
                continue
            fields, _, raw = record.partition(b'\t')
            mode, middle, last = fields.decode().split()
            path = raw.decode(errors='surrogateescape')
            oid = middle if index else last
            valid = mode in ('100644', '100755') and (not index or last == '0')
            files[path] = (mode, oid) if valid else None
        return files

    def paths(self, view):
        if view == 'working':
            raise GitError('unsupported', 'List working files through the folder reader.')
        with self._open() as run:
            files = self._manifest(run, self._resolve(run, view))
            reasons = {'unsupported'} if None in files.values() else set()
            visible = self._allowed(files.keys(), reasons)
            return tuple(sorted(p for p in visible if files[p])), _coverage(reasons)

    def walk_files(self, view, directory=''):
        """One projection per search. Call close() on an early page boundary."""
        if view == 'working' or not path_valid(directory, root=True):
            raise GitError('invalid', 'Choose a directory in a committed version or the index.')
        prefix = directory + '/' if directory else ''
        with self._open() as run:
            files = self._manifest(run, self._resolve(run, view))
            targets = {p for p in files if p.startswith(prefix)}
            reasons = set()
            visible = self._allowed(targets, reasons)
            if any(not files[p] for p in visible):
                reasons.add('unsupported')
            try:
                yield None, None, _coverage(reasons)
                if not visible:
                    return
                with (run('cat-file', '--batch-check', stream=True) as sizes,
                      run('cat-file', '--batch', stream=True) as contents):
                    for path in sorted(visible):
                        if not files[path]:
                            continue
                        self.check()
                        raw, reason = _batch_blob(sizes, contents, files[path][1])
                        self.check()
                        if reason:
                            yield None, None, _coverage({reason})
                        else:
                            yield path, raw, _coverage(())
            finally:
                if visible != self._allowed(targets, set()):
                    _stale()

    def file(self, view, path):
        self._authorize(path)
        if view == 'working':
            return self.read_working(path)
        with self._open() as run:
            version = self._resolve(run, view)
            files = self._manifest(run, version, path)
            if path not in files:
                raise GitError('missing', 'The selected revision has no such regular file.')
            if not files[path]:
                _unsupported()
            data = _blob(run, files[path][1])
            self._authorize(path)
            return data

    def _slice(self, request, rows, cursor, details, reasons, project=None):
        token = sha256(repr(rows).encode()).digest()
        start = 0
        if cursor is not None:
            saved = self._cursors.get(cursor) if isinstance(cursor, str) else None
            if not saved or saved[0] != request:
                raise GitError('cursor', 'This continuation does not match the request.')
            if saved[1] != token:
                _stale()
            start = saved[2]
        # A pair of versioned sides can be much larger than a path. Page by the
        # projected result and resume at the first unreturned input, including skips.
        page = []
        stop, used = start, 0
        continuation = uuid4().hex

        def result(items, following):
            return dict(**details, items=items, next_cursor=following, coverage=_coverage(reasons))

        while stop < len(rows) and len(page) < self.page_size:
            row = project(*rows[stop]) if project else rows[stop]
            if row is not None:
                if self.result_chars is not None:
                    used += len(json.dumps(row, ensure_ascii=False).encode()) + (2 if page else 0)
                    overhead = result([], continuation if stop + 1 < len(rows) else None)
                    if used + len(json.dumps(overhead, ensure_ascii=False).encode()) > self.result_chars:
                        if not page:
                            raise GitError('too_large', 'A single Git result exceeds this turn’s output budget.')
                        break
                page.append(row)
            stop += 1
        following = None
        if stop < len(rows):
            following = continuation
            self._cursors[following] = request, token, stop
        return result(page, following)

    def _observe(self, run, reasons, *options):
        raw = run('status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all',
                  '--no-renames', '--ignore-submodules=all', *options)
        head = branch = None
        changes = {}
        for record in raw.split(b'\0'):
            if record.startswith(b'# branch.oid '):
                oid = record.split()[-1].decode()
                if oid != '(initial)':
                    head = oid
            elif record.startswith(b'# branch.head '):
                ref = record.split()[-1].decode()
                if ref != '(detached)':
                    branch = ref
            elif record.startswith(b'? '):
                changes[record[2:].decode(errors='surrogateescape')] = '??'
            elif record.startswith(b'! '):
                changes[record[2:].decode(errors='surrogateescape')] = '!!'
            elif record.startswith((b'1 ', b'u ')):
                parts = record.split(b' ', 8 if record.startswith(b'1 ') else 10)
                path = parts[-1].decode(errors='surrogateescape')
                changes[path] = 'UU' if parts[0] == b'u' else parts[1].decode()
            elif record and not record.startswith(b'# '):
                reasons.add('unknown_status')
        return head, branch, changes

    def _working_stamp(self, path):
        """Detect drift even if a changed file remains marked modified."""
        item = self.root
        try:
            for part in path.split('/'):
                item = item / part
                info = item.lstat()
                if stat.S_ISLNK(info.st_mode):
                    return None
        except (FileNotFoundError, NotADirectoryError):
            return 'absent'
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return None
        return _stamp(info), '100755' if info.st_mode & stat.S_IXUSR else '100644'

    @staticmethod
    def _status_item(p, change, stamp=None):
        x, y = change
        return dict(path=p, staged=x if x not in '.?' else None, unstaged=y if y not in '.?' else None,
                    untracked=x == '?', conflicted=x == 'U')

    def change_labels(self, paths):
        """One advisory status projection for the paths in a preview."""
        with self._open() as run:
            reasons = set()
            _, _, changes = self._observe(run, reasons)
            allowed = self._allowed(changes.keys() & paths.keys(), reasons)
            return [self._status_item(p, changes[p]) for p in allowed]

    def status(self, cursor=None):
        with self._open() as run:
            reasons = {'projection'}
            head, branch, changes = self._observe(run, reasons)
            index = self._resolve(run, 'index')
            rows = []
            for p in sorted(self._allowed(changes, reasons)):
                stamp = self._working_stamp(p)
                if stamp is None:
                    reasons.add('unsupported')
                    continue
                rows.append((p, changes[p], stamp))
            details = dict(branch=branch, head=head, detached=head is not None and branch is None, index=index)
            return self._slice(('status', head, branch, index), rows, cursor, details, reasons, self._status_item)

    def states(self):
        """How each working file differs from the last commit, by name only: one Git status, whatever the size of the
        files. `compare` gives their contents. An ignored folder is one entry, ending with '/'."""
        with self._open() as run:
            return self._states(run)

    def _states(self, run, odd=None):
        """`odd`: a set that takes the names left out because they are links, nested repositories and the like."""
        reasons = set()
        head, _, changes = self._observe(run, reasons, '--ignored=matching')
        before = self._manifest(run, head) if head else {}
        files = {}
        for path, change in sorted(changes.items()):
            folder = path.endswith('/')
            name = path.removesuffix('/')
            # A folder is listed when the files in it could be.
            if not path_valid(name) or not self.allows(name + '/file' if folder else name):
                reasons.add('excluded')
                continue
            if change == '!!':
                files[path] = 'ignored'
                continue
            stamp = self._working_stamp(name)
            if folder or stamp is None:
                reasons.add('unsupported')
                if odd is not None:
                    odd.add(path)
            elif stamp == 'absent':
                if path in before:
                    files[path] = 'deleted'
            elif path not in before:
                files[path] = 'new'
            elif 'U' in change:
                files[path] = 'conflicted'
            # Staged, then put back: Git reports two changes that cancel out.
            elif change[0] == '.' or change[1] == '.' or not self._committed(path, before[path], stamp[1]):
                files[path] = 'modified'
        return head, files, _coverage(reasons)

    def _committed(self, path, entry, mode):
        if not entry or entry[0] != mode:
            return False
        try:
            data = self.read_working(path)
        except (ValueError, OSError):
            return False
        # A Git object ID is the digest of this header and the bytes, SHA-1 or SHA-256 by the repository's format.
        header = b'blob %d\0' % len(data)
        return (sha256 if len(entry[1]) == 64 else sha1)(header + data).hexdigest() == entry[1]

    def _side(self, run, files, source, path, reasons):
        if path not in files:
            if any(other.startswith(path + '/') for other in files):
                reasons.add('directory')
                return dict(state='unknown', reason='directory')
            return dict(state='absent')
        entry = files[path]
        if not entry:
            reasons.add('unsupported')
            return dict(state='unknown', reason='unsupported')
        try:
            raw = self.read_working(path) if source == 'working' else _blob(run, entry[1])
            raw.decode('utf-8')
            if b'\0' in raw:
                raise ValueError()
        except (ValueError, OSError) as exc:
            if getattr(exc, 'code', None) in ('revoked', 'denied', 'cancelled', 'stale'):
                raise
            reason = 'too_large' if getattr(exc, 'code', None) == 'too_large' else 'unreadable'
            reasons.add(reason)
            return dict(state='unknown', reason=reason)
        version = FileVersion(self.identify(source) if self.identify else source, path,
                              'sha256:' + sha256(raw).hexdigest(), len(raw),
                              'utf-8-bom' if raw.startswith(b'\xef\xbb\xbf') else 'utf-8',
                              None if source == 'working' else entry[1])
        return dict(state='present', file_version=asdict(version), mode=entry[0])

    def compare(self, base, head, strategy='tips', cursor=None):
        with self._open() as run:
            requested = self._resolve(run, base)
            end = self._resolve(run, head)
            start = requested
            if strategy == 'merge_base':
                if any(v.startswith('index:') or v == 'working' for v in (requested, end)):
                    raise GitError('invalid', 'Choose two committed versions for a common ancestor.')
                try:
                    start = run('merge-base', requested, end).decode().strip()
                except GitError as exc:
                    if exc.code != 'unavailable':
                        raise
                    raise GitError('unavailable', 'No verified common ancestor. Choose a direct comparison.') from None
            elif strategy != 'tips' or start == 'working':
                raise GitError('invalid', 'Choose commits or the index as a comparison base.')
            reasons = set()
            before = self._manifest(run, start)
            if end == 'working':
                reasons.add('projection')
                after = self._manifest(run, self._resolve(run, 'index'))
                _, _, changes = self._observe(run, reasons)
                for path, code in changes.items():
                    if code[1] == 'D':
                        after.pop(path, None)
                    elif code[1] != '.':
                        after[path] = None if 'U' in code else ('working', None)
            else:
                after = self._manifest(run, end)
            paths = before.keys() | after.keys()
            candidates = [p for p in paths if not before.get(p) or before.get(p) != after.get(p)]
            visible = self._allowed(candidates, reasons)
            rows = []
            for p in sorted(visible):
                stamp = self._working_stamp(p) if end == 'working' else None
                if end == 'working' and stamp is None:
                    reasons.add('unsupported')
                    continue
                if end == 'working' and stamp != 'absent' and after.get(p):
                    after[p] = stamp[1], None
                rows.append((p, stamp))
            def describe(p, stamp):
                left = self._side(run, before, start, p, reasons)
                right = self._side(run, after, end, p, reasons)
                if end == 'working' and stamp != self._working_stamp(p):
                    _stale()
                if 'unknown' in (left['state'], right['state']):
                    kind = 'unknown'
                elif left['state'] == 'absent':
                    kind = 'added'
                elif right['state'] == 'absent':
                    kind = 'deleted'
                elif (left['file_version']['digest'] == right['file_version']['digest']
                      and left['mode'] == right['mode']):
                    return None
                else:
                    kind = 'modified'
                self._authorize(p)
                return dict(path=p, kind=kind, before=left, after=right)
            request = ('compare', base, head, strategy, requested, start, end)
            details = dict(strategy=strategy)
            for key, view in (('requested_base', requested), ('effective_base', start), ('head', end)):
                details[key + '_id'] = self.identify(view) if self.identify else view
                if self.identify:
                    details[key + '_view'] = view
            return self._slice(request, rows, cursor, details, reasons, describe)

    def history(self, path, cursor=None):
        self._authorize(path)
        with self._open() as run:
            head = self._resolve(run, 'HEAD')
            if not self._manifest(run, head, path).get(path):
                _unsupported()
            # A Git pathspec also matches descendants at older revisions.
            # Require a change to this exact regular file in each result.
            raw = run('log', '--no-textconv', '--no-ext-diff', '--no-renames', '--raw', '-z',
                      '--format=%H %ct', head, '--', path)
            rows = []
            tokens = iter(raw.split(b'\0'))
            for token in tokens:
                if not token:
                    continue
                if not token.lstrip(b'\n').startswith(b':'):
                    oid, timestamp = token.decode().split()
                else:
                    changed = next(tokens)
                    if changed == path.encode() and token.split()[1] in (b'100644', b'100755'):
                        rows.append(dict(commit=oid, timestamp=int(timestamp)))
            self._authorize(path)
            return self._slice(('history', path, head), rows, cursor, dict(head=head, path=path), {'projection'})

    def blame(self, view, path, first_line, last_line, cursor=None):
        self._authorize(path)
        if type(first_line) is not int or type(last_line) is not int or not 1 <= first_line <= last_line:
            raise GitError('range', 'Choose a valid inclusive line range.')
        with self._open() as run:
            commit = self._resolve(run, view)
            if commit == 'working' or commit.startswith('index:'):
                raise GitError('invalid', 'Line history needs a committed version.')
            entry = self._manifest(run, commit, path).get(path)
            if not entry:
                _unsupported()
            raw = _blob(run, entry[1])
            if b'\0' in raw:
                _unsupported()
            # Git counts LF only. Do not invent coordinates for lone CRs.
            if b'\r' in raw.replace(b'\r\n', b''):
                _unsupported()
            data = run('blame', '--no-textconv', '--line-porcelain', '-L', f'{first_line},{last_line}',
                       commit, '--', path)
            rows = []
            for row in data.split(b'\n'):
                if re.fullmatch(rb'[0-9a-f]{40,64} [0-9]+ [0-9]+( [0-9]+)?', row):
                    oid, source, line, *_ = row.split()
                    rows.append(dict(commit=oid.decode(), original_line=int(source), line=int(line)))
            self._authorize(path)
            return self._slice(('blame', view, commit, path, first_line, last_line), rows, cursor,
                               dict(commit=commit, path=path), {'projection'})
