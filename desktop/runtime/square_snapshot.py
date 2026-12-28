# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What a command of the Assistant's changed in the linked folder, found by comparing it with a photo taken before.

The native part (commands.rs) runs this module around each command that works in the folder itself: `before`, then the
command, then `after`, and `rest` for what can wait. A failure here never stops a command: its changes are then listed
without Undo. Nothing here writes in the project.

- In a Git repository, the photo names what differs from the last commit and copies it (a clone, on APFS). Every other
  file is the one of that commit, which Git still has afterwards. Git finds what changed.
- Elsewhere, only the files already to review are copied. The others are found by their dates, and have no Undo.

The result is an entry of the journal marked `by: command` (square_review_state.py reads it). Undo is offered only where
the text from before is known for sure; every other file is `listed`, with the reason. What Square itself wrote meanwhile
is told to the photo (`_aside` in square_journal.py) and set apart. Another application's edit made while the command
runs cannot be told from the command's: the page says "while a command ran", not "by".
Secrets, dependencies and nested repositories (`_protected`, square_files.py) are neither copied nor named.
"""

from contextlib import contextmanager, suppress
import ctypes
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from tempfile import TemporaryDirectory
import time

from mathagent.source_views.contracts import path_valid
from mathagent.tools import MAX_BYTES
from square_files import _DIR, _OPEN, _directory, _kind, _protected
from square_git import Git, GitError, _batch_blob, _command, _init, _metadata
from square_journal import (Journal, MALFORMED, _check_data, _encode, _image, _persist, _require, _validate, born, file_stamp,
                            owner, place, private_folder)

BINARY = 'This is not a text file.'
LARGE = f'This file is larger than {MAX_BYTES // (1024 * 1024)} MiB.'
MODE = 'Only its permissions changed.'
IGNORED = 'Git ignored this file before the command, so Square has no copy of it.'
FILTERED = 'Git does not hold the exact text this file had before the command.'
SWITCHED = 'Git replaced this file while the command ran, and it was changed too.'
PLAIN = 'This folder is not a Git repository, so Square has no copy of this file from before the command.'
UNREAD = 'Square could not read this repository around the command, so it has no copy of this file from before.'
MISSED = 'Square could not copy the state of the folder before this command.'
CLOSED = 'Square closed while a command ran. This file changed since that command started.'
OLDER = 'This file is older than the command, which moved or copied it here. This may be your only copy.'
BUSY = 'Another program was using this folder when the command ended, so Square could not compare this file with its earlier text.'
LOST = 'Square could not read its copy of this file.'
GONE = 'Files that this command deleted may be missing from this list.'
CUT = 'Square closed while this command ran.'
# Seconds. Another process may keep the folder for ever, and a command must neither wait for it nor stay running. Square
# itself rarely needs more, except to compare many hundreds of files. After that the command goes on, and its changes are
# listed without Undo.
WAIT = .5
_FILTERS = (b'filter', b'working-tree-encoding')  # the attributes by which a file and its blob can differ at equal sizes


def _settled():
    """Git tidies its own files just after a commit, which makes a reading fail: once more, a moment later. If that fails
    too, the changes are listed without Undo."""
    time.sleep(.1)


def _runnable(mode):
    return bool(mode & 0o111)


def _moment(changed):
    """A disk that counts whole seconds gives the start of the second."""
    return changed if changed is None or changed % 10**9 else changed + 10**9 - 1


def _under(path, folder):
    return path == folder or path.startswith(folder + '/')


def _part(job, *key):
    """The identifier of another record of the same command."""
    return sha256(json.dumps([job, *key]).encode()).hexdigest()[:32]


def file_info(root, path):
    """What is at this path, through no link. None: nothing there, or a folder."""
    item, info = root, None
    try:
        for part in path.split('/'):
            _require(info is None or stat.S_ISDIR(info.st_mode))
            item = item / part
            info = item.lstat()
    except (OSError, ValueError):
        return None
    return None if stat.S_ISDIR(info.st_mode) else info


class _Folder:
    """Opens the folder of each path from the root, through no link, and keeps the last one."""

    def __init__(self, root):
        self.root, self.name, self.fd = root, None, None

    def at(self, path):
        name, _, leaf = path.rpartition('/')
        if name != self.name:
            self.close()
            fd = os.dup(self.root)
            try:
                for part in filter(None, name.split('/')):
                    child = os.open(part, _DIR, dir_fd=fd)
                    os.close(fd)
                    fd = child
            except OSError:
                os.close(fd)
                raise
            self.name, self.fd = name, fd
        return self.fd, leaf

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
        self.name = self.fd = None


def _clone(source, folder, name):
    """A copy that shares its blocks with the original where the disk can, whole or absent."""
    if sys.platform == 'darwin':
        with suppress(AttributeError):
            if not ctypes.CDLL(None, use_errno=True).fclonefileat(source, folder, os.fsencode(name), 0):
                return
    temporary = f'.{name}'
    out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC, 0o600, dir_fd=folder)
    with os.fdopen(out, 'wb') as target, os.fdopen(os.dup(source), 'rb') as stream:
        stream.seek(0)
        shutil.copyfileobj(stream, target)
    os.rename(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)


class Photo:
    def __init__(self, journal, job):
        _require(isinstance(job, str) and re.fullmatch('[0-9a-f]{32}', job))
        self.journal, self.job = journal, job
        self.path = journal.directory / ('photo-' + job)
        self.copies = journal.directory / 'copies'
        self.git = Git(journal.root, journal.files.allows, lambda: None, identity=journal.identity, page_size=1,
                       read_working=journal.files.read)

    # Before the command

    def take(self, turn, label):
        journal = self.journal
        with journal._locked(write=True, wait=WAIT):
            self.path.mkdir(mode=0o700)
            try:
                self.copies.mkdir(mode=0o700, exist_ok=True)
                (self.path / place(journal.root, journal.folder)).touch()
                try:
                    state = self._git()
                except (GitError, OSError) as error:
                    plain = getattr(error, 'code', None) == 'missing'
                    state = dict(git=False, reason=PLAIN if plain else UNREAD, files=self._copy(self._reviewed()))
                # Last: without it, there is no photo.
                _persist(self.path / 'state.json', _encode(dict(state, turn=turn, label=label, since=time.time_ns())))
            except BaseException:
                self.remove()
                raise

    def _git(self):
        for again in (True, False):
            try:
                with self.git._open() as run:
                    odd = set()
                    head, files, _ = self.git._states(run, odd)
                    # Those whose dates differ from the index: Git may call one unchanged when only its line breaks are.
                    dated = {p for p in run('diff-files', '--name-only', '-z').decode(errors='surrogateescape').split('\0')
                             if p and self.git.allows(p)}
                    names = dated | {p for p, state in files.items() if state != 'ignored'} | {p for p in odd if p[-1] != '/'}
                    ignored = [p for p, state in files.items() if state == 'ignored']
                    copied = self._copy(names)
                    root = self.journal.root
                    for path in ignored:
                        if path[-1] != '/' and (info := file_info(root, path)):
                            copied.setdefault(path, dict(stamp=file_stamp(info), ignored=True))
                    index = _metadata(root, '.git/index')
                    if index is not None:
                        (self.path / 'index').write_bytes(index)
                    rules = _metadata(root, '.git/info/attributes') or b''
                    return dict(git=True, head=head, files=copied, filtered=any(name in rules for name in _FILTERS),
                                closed=[p[:-1] for p in (*ignored, *odd) if p[-1] == '/'])
            except GitError as error:
                if error.code != 'stale' or not again:
                    raise
                _settled()

    def _reviewed(self):
        from square_review_state import _State
        return {file.now for file in _State(self.journal).files if file.now and not file.missing and not file.listed}

    def _copy(self, paths):
        """Each file as it is: its `copy`, or its `stamp` alone when Square could not give it back. None: there is none."""
        files = {}
        with self.journal.files._root() as root:
            folder, target = _Folder(root), os.open(self.copies, _DIR)
            try:
                for path in sorted(paths):
                    try:
                        parent, leaf = folder.at(path)
                        info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                    except (FileNotFoundError, NotADirectoryError):
                        files[path] = None
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        files[path] = None
                        continue
                    files[path] = row = dict(stamp=file_stamp(info), mode=stat.S_IMODE(info.st_mode))
                    if _kind(info, self.journal.identity[0]) != 'file' or info.st_size > MAX_BYTES:
                        continue
                    name = sha256(repr(row['stamp']).encode()).hexdigest()
                    with suppress(OSError):  # a file that cannot be copied is listed without Undo, like a large one
                        if not (self.copies / name).exists():
                            fd = os.open(leaf, _OPEN, dir_fd=parent)
                            try:
                                if file_stamp(os.fstat(fd)) != row['stamp']:
                                    continue
                                _clone(fd, target, name)
                                if file_stamp(os.fstat(fd)) != row['stamp']:  # written meanwhile
                                    os.unlink(name, dir_fd=target)
                                    continue
                            finally:
                                os.close(fd)
                        row['copy'] = name
            finally:
                folder.close()
                os.close(target)
        return files

    def remove(self):
        """The photo, and the copies that no other photo holds. Those of this one stay: the next command has the same
        files to copy, most often."""
        used = set()
        for photo in self.journal.directory.glob('photo-*'):
            with suppress(*MALFORMED):
                used |= {row.get('copy') for row in json.loads((photo / 'state.json').read_bytes())['files'].values() if row}
        shutil.rmtree(self.path, ignore_errors=True)
        with suppress(OSError):
            for copy in self.copies.iterdir():
                if copy.name not in used:
                    copy.unlink(missing_ok=True)

    # After it

    def load(self):
        """The photo, or what is left of it."""
        self.events, self.state = [], None
        for note in sorted(self.path.glob('*.event')):
            with suppress(*MALFORMED):
                self.events += json.loads(note.read_bytes())
        try:
            state = json.loads((self.path / 'state.json').read_bytes())
            _require(isinstance(state['files'], dict) and type(state['since']) is int and isinstance(state['turn'], str))
            _require(not state['git'] or isinstance(state['closed'], list) and 'head' in state and 'filtered' in state)
            self.state = state
        except MALFORMED:
            pass
        return self.state

    def compare(self, turn, label, since, until, closed=False):
        """Write down what changed. Whether something did, and whether `rest` has more to find."""
        state = self.load()
        self.turn, self.label = (state['turn'], state['label']) if state else (turn, label)
        self.since, self.closed = state['since'] if state else since, closed
        if state and state['git']:
            for again in (True, False):
                try:
                    changed = self._compare_git()
                    self.remove()
                    return changed, False
                except (GitError, OSError) as error:
                    if getattr(error, 'code', None) != 'stale' or not again:
                        break
                    _settled()
            state['reason'] = UNREAD
        changed = False
        if state:
            names = state['files'].keys() | {e['path'] for e in self.events if 'path' in e} \
                | {p for e in self.events if 'moved' in e for p in e['moved']}
            names -= {p for p, row in state['files'].items() if row and row.get('ignored')}
            changed = self._record(self._measure(names), note=CUT if closed else '', always=closed, last=closed)
            if closed:
                self.remove()
                return changed, False
            state['until'] = until
            _persist(self.path / 'state.json', _encode(state))
        return changed, True

    def rest(self, turn, label, since, until):
        """Outside Git: the other files, by their dates. The folder is read without holding anything back."""
        state = self.load()
        since = state['since'] if state else since
        found = self._walk(since, until)
        with self.journal._locked():
            if not self.journal.directory.exists():
                return False  # the conversation was deleted meanwhile
            state = self.load()  # Square may have written meanwhile
            self.turn, self.label = (state['turn'], state['label']) if state else (turn, label)
            self.since, self.closed = since, False
            missed = MISSED
            if state and 'until' not in state:  # the folder was not free for `after`: nothing was compared
                state, missed = None, BUSY
            done = set()
            if state:
                done = state['files'].keys() | {e['path'] for e in self.events if 'path' in e}
                done |= {p for e in self.events if 'moved' in e and 'stamp' in e for p in e['moved']}
            reason = state.get('reason') or UNREAD if state else missed
            root, listed = self.journal.root, {}
            for path, stamp in found.items():
                info = file_info(root, path)
                if path not in done and info and file_stamp(info) == stamp:
                    listed[path] = 'modified', reason
            if listed:
                self._write(self.journal.clock(), {}, listed, note=GONE, last=True)
                self._share({}, {path: found[path] for path in listed})
            self.remove()
            return bool(listed)

    def _walk(self, since, until):
        found, device = {}, self.journal.identity[0]

        def visit(fd, prefix):
            with os.scandir(fd) as entries:
                names = sorted(entry.name for entry in entries)
            for name in names:
                path = prefix + name
                with suppress(OSError, ValueError):  # what cannot be read hides nothing else
                    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    kind = _kind(info, device)
                    if not kind or not path_valid(path) or _protected(name, kind == 'directory'):
                        continue
                    if kind == 'directory':
                        with _directory(fd, name) as inner:  # not another repository
                            visit(inner, path + '/')
                    elif since <= _moment(info.st_ctime_ns) and info.st_ctime_ns <= until:
                        found[path] = file_stamp(info)

        with self.journal.files._root() as root:
            visit(root, '')
        with suppress(GitError):
            for path in self.git.ignored(found):
                del found[path]
        return found

    def _compare_git(self):
        state, git, root = self.state, self.git, self.journal.root
        with git._open() as run:
            odd = set()
            head, files, _ = git._states(run, odd)
            changed = {p for p, kind in files.items() if kind != 'ignored'} | {p for p in odd if p[-1] != '/'}
            before = git._manifest(run, state['head']) if state['head'] else {}
            placed, own = set(), True
            if head != state['head']:
                after = git._manifest(run, head) if head else {}
                placed = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p) and git.allows(p)}
                own = self._own(run, state['head'], head)
            told = {e['path'] for e in self.events if 'path' in e} | {p for e in self.events if 'moved' in e for p in e['moved']}
            known = {p for p, row in state['files'].items() if not row or not row.get('ignored')}
            if own:
                names, switched, count = known | changed | told | placed, set(), 0
            else:
                names = known | changed | told
                switched = (placed & changed) - known - told
                count = len(placed - names)
            ignored = sorted(self._ignored(files) - names)
            with self._blobs(run, before, names) as blob:
                found = self._measure(names, blob, switched)
        # Only now: leaving the block above checks that the repository did not change while it was read.
        return self._record(found, note=CUT if self.closed else '', git=count, ignored=ignored)

    def _own(self, run, old, new):
        """Whether the new commits are those the command just made, whose files it wrote itself."""
        if not new:
            return False
        dates = [int(d) for d in run('log', '--format=%ct', f'{old}..{new}' if old else new, '--').split()]
        if not dates or min(dates) < self.since // 10**9:
            return False
        if not old or not run('rev-list', f'{new}..{old}', '--').strip():
            return True
        parents = [run('rev-list', '--parents', '-n', '1', commit, '--').split()[1:] for commit in (old, new)]
        return parents[0] == parents[1]  # amended

    def _ignored(self, files):
        """Ignored files, by name, that changed. An ignored folder is not looked into."""
        was, root = self.state['files'], self.journal.root
        now = {p for p, state in files.items() if state == 'ignored' and p[-1] != '/'}
        old = {p for p, row in was.items() if row and row.get('ignored')}
        out = set()
        for path in now | old:
            info = file_info(root, path)
            if (info and file_stamp(info)) != (path in old and was[path]['stamp'] or None) \
                    and not any(_under(path, folder) for folder in self.state['closed']):
                out.add(path)
        return out

    @contextmanager
    def _blobs(self, run, manifest, names):
        """Reads what an unchanged file held before the command: its blob, when it is surely the same bytes."""
        state, wanted = self.state, set()
        for path in names:
            for events in [self.events, *(self.events[:i] for i in range(len(self.events)))]:
                wanted.add(self._trace(path, events)[0])
        wanted = {p for p in wanted if p in manifest and p not in state['files']}
        index, filtered, rules = {}, set(), []
        if wanted and (self.path / 'index').exists():
            with TemporaryDirectory() as tmp:
                private = Path(tmp) / 'git'
                _init(private)
                shutil.copyfile(self.path / 'index', private / 'index')
                listing = _command(private, Path(tmp), 'ls-files', '--debug', '-z')
            for name, size, flags in re.findall(
                    rb'([^\0]+)\0  ctime: .*\n  mtime: .*\n  dev: .*\n  uid: .*\n  size: (\d+)\tflags: ([0-9a-f]+)\n', listing):
                index[name.decode(errors='surrogateescape')] = int(size), flags
            process = run('check-attr', '-z', '--stdin', *(name.decode() for name in _FILTERS), stream=True)
            raw = process.communicate(b''.join(p.encode() + b'\0' for p in sorted(wanted)))[0]
            fields = raw.decode().split('\0')
            if process.returncode or len(fields) != 1 + 3 * len(_FILTERS) * len(wanted):
                raise GitError('unavailable', 'Git could not read the attributes of these files.')
            filtered = {fields[i] for i in range(0, len(fields) - 1, 3) if fields[i + 2] not in ('unspecified', 'unset')}

        with run('cat-file', '--batch-check', stream=True) as sizes, run('cat-file', '--batch', stream=True) as contents:
            def read(path):
                if any(_under(path, folder) for folder in state['closed']):
                    return 'unknown', IGNORED
                if path not in manifest:
                    return 'is', None  # Git would have named it: there was nothing
                if not manifest[path]:
                    return 'unknown', FILTERED
                raw, reason = _batch_blob(sizes, contents, manifest[path][1])
                if reason == 'too_large':
                    return 'unknown', LARGE
                if (raw is None or index.get(path) != (len(raw), b'0') or path in filtered or state['filtered']
                        or any(_under(path, folder) for folder in rules)):
                    return 'unknown', FILTERED
                return 'is', (raw, 0o755 if manifest[path][0] == '100755' else 0o644)

            # The attributes may be other than they were before the command.
            for path in sorted(p for p in names if p.rpartition('/')[2] == '.gitattributes'):
                old = self._first(path, read)
                if old[0] != 'is' or old[1] and any(name in old[1][0] for name in _FILTERS):
                    rules.append(path.rpartition('/')[0])
            if '' in rules:
                state['filtered'] = True
            yield read

    # What a file held before, and what it holds now

    @staticmethod
    def _trace(path, events):
        """The name this file had at the photo, or what Square wrote in it since: (name, base, the rename that gave it
        its name)."""
        renamed = None
        for event in reversed(events):
            if 'moved' in event:
                src, dst = event['moved']
                if _under(path, dst):
                    renamed = event if path == dst and 'stamp' in event else None
                    path = src + path[len(dst):]
                elif _under(path, src):
                    return path, ('is', None), None  # that one left, and what is there is new
            elif event['path'] == path:
                return path, ('stamp', event['stamp'], '') if 'stamp' in event else ('image', event['written']), renamed
        return path, None, renamed

    def _first(self, path, blob):
        """What the file held at the photo: ('is', its bytes and mode, or None), ('stamp', …) or ('unknown', why)."""
        files = self.state['files']
        if path not in files:
            return blob(path) if blob else ('unknown', self.state.get('reason') or UNREAD)
        row = files[path]
        if row is None:
            return 'is', None
        if 'copy' in row:
            with suppress(OSError):
                data = (self.copies / row['copy']).read_bytes()
                if len(data) == row['stamp'][1]:
                    return 'is', (data, row['mode'])
        return 'stamp', row['stamp'], IGNORED if row.get('ignored') else ''

    def _base(self, path, events, blob):
        name, base, renamed = self._trace(path, events)
        if base and base[0] == 'image':
            try:
                return 'is', self.journal._pair(base[1])
            except MALFORMED:  # a private version that cannot be read costs this file its Undo, and no other
                return 'unknown', LOST
        base = base or self._first(name, blob)
        if renamed and base[0] != 'is' and _moment(renamed['when']) < self.since:
            return 'stamp', renamed['stamp'], base[-1]
        return base

    def _now(self, path):
        """(bytes and mode, stamp, why Square cannot hold it). No stamp: there is nothing."""
        info = file_info(self.journal.root, path)
        if info is None:
            return None, None, ''
        try:
            found, pair = self.journal._observe(path)
            if pair:
                return pair, file_stamp(info), ''
            return None, None, ''
        except (ValueError, OSError) as error:
            reason = getattr(error, 'strerror', None) or str(error)
        if stat.S_ISLNK(info.st_mode):
            reason = 'Square does not open links.'
        elif info.st_size > MAX_BYTES:
            reason = LARGE
        else:
            with suppress(ValueError, OSError):
                _check_data(self.journal.files.read_bytes(path, MAX_BYTES)[0], 0)
                return None, file_stamp(info), reason
            reason = BINARY if info.st_nlink == 1 and stat.S_ISREG(info.st_mode) else reason
        return None, file_stamp(info), reason

    def _change(self, base, now, changed):
        """None: the same. (kind, before, after): what Undo needs. (kind, why): what it cannot do."""
        pair, stamp, why = now
        if base[0] == 'unknown':
            if not stamp or changed is None or _moment(changed) < self.since:
                return None
            return 'modified', why or base[1]
        if base[0] == 'stamp':
            if stamp == base[1]:
                return None
            return 'modified' if stamp else 'deleted', why or base[2] or 'Square could not copy this file before the command.'
        old = base[1]
        if not stamp and old is None:
            return None
        kind = 'created' if old is None else 'modified' if stamp else 'deleted'
        if stamp and not pair:
            return kind, why
        if old and pair:
            if old[0] == pair[0]:
                return None if _runnable(old[1]) == _runnable(pair[1]) else (kind, MODE)
            old = old[0], pair[1]  # Undo gives the text back, and leaves the permissions
        try:
            for one in filter(None, (old, pair)):
                _check_data(*one)
        except ValueError:
            return kind, LARGE if len(old[0] if old else pair[0]) > MAX_BYTES else BINARY
        return kind, old, pair

    def _measure(self, names, blob=None, switched=()):
        """Compare each file. By date: what the command had done each time Square wrote something of its own in a file,
        then, under None, what it had done at the end. And what to tell the other commands (`_share`)."""
        journal, parts, told, older = self.journal, {}, {}, []

        def add(at, path, change, birth):
            if len(change) == 3 and change[0] == 'created' and birth is not None and birth < self.since:
                older.append((at, path, _image(change[2])['digest']))
            entries, listed = parts.setdefault(at, ({}, {}))
            if len(change) == 2 or self.closed:
                listed[path] = change[0], CLOSED if self.closed else change[1]
                return
            _, old, new = change
            old, new = journal._store(old), journal._store(new)
            entries[path] = dict(before=old, after=new, current=new, goal=None)

        for i, event in enumerate(self.events):
            if 'seen' in event and event['seen'] is not None:
                try:
                    seen = journal._pair(event['seen'])
                except MALFORMED:
                    add(event['at'], event['path'], ('modified', LOST), None)
                    continue
                now = seen, seen and [0], ''  # there was something, or nothing
                if change := self._change(self._base(event['path'], self.events[:i], blob), now, event.get('when')):
                    add(event['at'], event['path'], change, event.get('born'))
        end, stamps, root = None, {}, journal.root
        for path in sorted(names):
            row = self.state['files'].get(path)
            info = file_info(root, path)
            if row and not self.events and info and file_stamp(info) == row['stamp']:
                continue
            base, now = self._base(path, self.events, blob), self._now(path)
            if path in switched:
                change = 'modified' if now[1] else 'deleted', SWITCHED
            else:
                change = self._change(base, now, info and info.st_ctime_ns)
            if change:
                add(end, path, change, info and born(info))
                stamps[path] = now[1]
                if len(change) == 3:
                    told[path] = change[1], change[2]
        # To undo a file that was made is to delete it. One that existed before, outside what Square sees, could be the
        # only copy; one that was renamed in the folder comes back under its first name.
        renamed = {e['before']['digest'] for entries, _ in parts.values() for e in entries.values() if e['after']['digest'] is None}
        for at, path, digest in older:
            entries, listed = parts[at]
            if path in entries and digest not in renamed:
                del entries[path]
                listed[path] = 'created', OLDER
                told.pop(path, None)
        return parts, told, {path: stamp for path, stamp in stamps.items() if path not in told}

    def _record(self, found, *, note='', always=False, last=True, **more):
        """Write one record for the end of the command, and one for each earlier date."""
        journal, (parts, told, stamps) = self.journal, found
        entries, listed = parts.pop(None, ({}, {}))
        changed = bool(parts or entries or listed or more.get('git') or always)
        if not changed and not any(path.lower().endswith('.pdf') for path in more.get('ignored', ())):
            return False  # a PDF that Git ignores is kept for square_latex.py: To review leaves such a record out
        for at in sorted(parts):
            self._write(at, *parts[at], last=False)
        created = journal.clock()
        self._write(created, entries, listed, note=note, last=last, **more)
        self._share(told, stamps, created - 1)
        return changed

    def _write(self, created, entries, listed, *, note='', last, git=0, ignored=()):
        def alone(entries):
            try:
                _validate(entries)
                return True
            except ValueError:
                return False

        # One record cannot hold a file and the folder that took its name, nor two names that differ by their case.
        parts = [entries]
        if not alone(entries):
            gone = {p: e for p, e in entries.items() if e['after']['digest'] is None}
            left = {p: e for p, e in entries.items() if p not in gone}
            parts = [part for whole in (gone, left) for part in ([whole] if alone(whole) else [{p: e} for p, e in whole.items()])]
        journal = self.journal
        for i, part in enumerate(parts):
            final = i == len(parts) - 1
            meta = dict(by='command', since=self.since, job_id=self.job, turn_id=self.turn, label=self.label, description='', moves=[],
                        kinds={path: 'command' for path in part}, additions=0, deletions=0,
                        listed=[dict(path=p, kind=k, reason=r) for p, (k, r) in sorted(listed.items())] if final else [],
                        git=git if final else 0, ignored=list(ignored) if final else [], note=note if final else '')
            # The record that bears the name of the command comes last: with it, nothing is missing.
            key = self.job if last and final else _part(self.job, created, i)
            journal._save(dict(operation_id=key, created=created, root=str(journal.root), folder=journal.folder,
                               metadata=meta, request='', entries=part, made=self._made(part)))

    def _made(self, entries):
        """The folders born during the command, which an Undo removes once empty."""
        made = {}
        for path, entry in entries.items():
            if entry['before']['digest'] is None:
                parts = path.split('/')[:-1]
                for i in range(len(parts)):
                    folder = '/'.join(parts[:i + 1])
                    if folder not in made:
                        with suppress(OSError):
                            info = (self.journal.root / folder).lstat()
                            if stat.S_ISDIR(info.st_mode) and getattr(info, 'st_birthtime', 0) * 10**9 >= self.since:
                                made[folder] = info.st_ino
        return made

    def _share(self, told, stamps, at=None):
        """Tell the other commands still running what this one is taken to have done, so that it is not listed twice."""
        for photo in self.journal.photos():
            if photo == self.path:
                continue
            try:
                older = json.loads((photo / 'state.json').read_bytes())['since'] < self.since
            except MALFORMED:
                continue
            events = [dict(path=path, written=_image(new), **({'seen': _image(old)} if older else {}))
                      for path, (old, new) in told.items()] + [dict(path=p, stamp=stamp) for p, stamp in stamps.items()]
            if events:
                self.journal._tell(photo, events, (pair for pairs in told.values() for pair in pairs), at)


def recover(journal, started):
    """The commands that ran when Square closed, in any conversation linked to this folder: until then, all that Square
    writes there is told to their photos. `started`: any photo taken before that date is of one of them."""
    for path in {*journal.directory.glob('photo-*'), *journal.photos()}:
        with suppress(*MALFORMED):
            there = journal if path.parent == journal.directory else Journal(
                path.parent, journal.root, journal.identity, journal.authorize, folder=journal.folder)
            photo = Photo(there, path.name[6:])
            state = photo.load()
            if state and state['since'] >= started or not state and path.lstat().st_mtime_ns >= started:
                continue
            if state and 'until' in state and not there._path(photo.job).exists():
                photo.rest('', '', state['since'], state['until'])
                continue
            with there._locked(write=True):
                if not state or there._path(photo.job).exists():
                    photo.remove()
                else:
                    photo.compare('', '', state['since'], started, closed=True)


def answer(request):
    step, job = request['step'], request['job']
    root, folder, chat, storage = request['root'], request['folder'], request['chat'], request['storage']
    directory = private_folder(request['profile'], storage, chat, root, folder)
    if step != 'before' and not directory.exists() and not request.get('failed'):
        return {'changed': False, 'rest': False}  # the conversation was deleted meanwhile
    journal = Journal(directory, root, request['identity'], lambda: True, folder=folder, owner=owner(storage, chat))
    photo = Photo(journal, job)
    if step == 'before':
        photo.take(request['turn'], request['label'])
        return {}
    if step == 'drop':
        with suppress(BlockingIOError), journal._locked(wait=WAIT):  # if not, `recover` removes it
            photo.remove()
        return {}
    context = request['turn'], request['label'], request['since'], request['until']
    if step == 'after':
        try:
            with journal._locked(write=True, wait=WAIT):
                changed, rest = photo.compare(*context)
        except BlockingIOError:
            journal._private(write=True)  # `rest` takes its absence for a deleted conversation
            return {'changed': False, 'rest': True}  # the command is over: `rest` waits, and nothing waits for it
        return {'changed': changed, 'rest': rest}
    _require(step == 'rest')
    return {'changed': photo.rest(*context), 'rest': False}


def main():
    try:
        out = answer(json.loads(sys.stdin.buffer.read()))
    except (*MALFORMED, KeyError) as error:
        print('Square could not follow the files of this command:', type(error).__name__, file=sys.stderr)
        return 1
    print(json.dumps(out))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
