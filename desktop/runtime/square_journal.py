# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local transaction receipts for previously authorized, linked text changes.

The private folder is supplied by the native application, per chat and binding.
A journal entry records intent before the first write. Each file gets a durable
pending record before the atomic rename. Interrupted work is observed, never
replayed from a saved request. Git and the shell are not involved.
"""

from contextlib import contextmanager, ExitStack, suppress
import ctypes
import errno
import fcntl
from graphlib import TopologicalSorter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import tempfile
import threading
import time
from unicodedata import normalize
from uuid import uuid4

from mathagent.source_views.changes import _lines, _matcher, restore
from mathagent.source_views.contracts import Selection, Target, path_valid, valid_digest
from mathagent.tools import MAX_BYTES
from square_files import Files, _DIR, _OPEN, _directory, _identity, _kind, _protected, _version


_lock = threading.RLock()


def _require(condition, reason='The file or folder changed. Review the current files again.'):
    if not condition:
        raise ValueError(reason)


def _digest(data):
    return 'sha256:' + sha256(data).hexdigest()


def _encode(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, allow_nan=False).encode()


def _check_data(data, mode):
    _require(isinstance(data, bytes) and len(data) <= MAX_BYTES and b'\0' not in data,
             'This file cannot be edited within the text file budget.')
    data.decode('utf-8')
    _require(type(mode) is int and 0 <= mode <= 0o777, 'Unsupported file permissions.')


def _image(pair):
    if pair is None:
        return {'digest': None, 'mode': None}
    data, mode = pair
    _check_data(data, mode)
    return {'digest': _digest(data), 'mode': mode}


def _validate(paths):
    # Reject even partial case/normalization aliases, including missing ancestors.
    seen = {}
    for path in sorted(paths):
        _require(path_valid(path) and not _protected(path), 'Invalid or protected target.')
        key = ''
        parts = path.split('/')
        for i, part in enumerate(parts):
            key += '/' + normalize('NFD', part).casefold()
            value = (part, i == len(parts) - 1)
            _require(seen.setdefault(key, value) == value, 'Conflicting file or folder paths.')


def _rename(src, name, dst, target, exchange):
    # No replace for creates. Keep any displaced original until it has been
    # verified, including if another editor won the race after the last check.
    lib = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        rename, exclusive = getattr(lib, 'renameatx_np', None), 4  # RENAME_EXCL
    elif sys.platform == 'linux':
        rename, exclusive = getattr(lib, 'renameat2', None), 1  # RENAME_NOREPLACE
    else:
        raise ValueError('This platform cannot apply structured file changes.')
    _require(rename is not None, 'Atomic file exchange is unavailable.')
    if rename(src, os.fsencode(name), dst, os.fsencode(target), 2 if exchange else exclusive):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _check_volume(fd):
    """A change needs an atomic exchange and file numbers that last. Not every disk format has them."""
    if sys.platform != 'darwin':
        return
    # struct attrlist: five attribute groups after a count of them. Ask for ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES.
    query, reply = struct.pack('=HH5I', 5, 0, 0, 0x80020000, 0, 0, 0), ctypes.create_string_buffer(36)
    if ctypes.CDLL(None, use_errno=True).fgetattrlist(fd, query, reply, ctypes.c_size_t(36), ctypes.c_uint(0)):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    _, *found = struct.unpack('=I8I', reply.raw)
    lasting, exchange = found[0] & found[4] & 1, found[1] & found[5] & 0xc0000  # RENAME_SWAP | RENAME_EXCL
    _require(lasting and exchange == 0xc0000,
             'The format of this disk does not support safe edits. Move the project to an APFS disk, '
             'or export the patch.')


def _sync(folder):
    fd = os.open(folder, _DIR)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _persist(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        try:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
            _sync(path.parent)
        finally:
            Path(out.name).unlink(missing_ok=True)


def _plain_access(fd):
    """Atomic replacement only preserves ordinary permissions and the group, not an access control list."""
    reason = 'This entry has an access control list, which Square cannot preserve. Edit it in another application.'
    if sys.platform == 'darwin':
        # Python does not expose the macOS fd APIs. ACL_TYPE_EXTENDED returns ENOENT on a plain file.
        lib = ctypes.CDLL(None, use_errno=True)
        lib.acl_get_fd_np.restype = ctypes.c_void_p
        acl = lib.acl_get_fd_np(fd, 0x100)
        if acl is not None:
            lib.acl_free(ctypes.c_void_p(acl))
            raise ValueError(reason)
        _require(ctypes.get_errno() == errno.ENOENT, reason)
    else:
        _require(not any(name.startswith('system.posix_acl_') for name in os.listxattr(fd)), reason)


def _copy_attributes(source, target):
    """Keep what the system and other applications attached to a file: tags, download origin, encoding or label."""
    if sys.platform == 'darwin':
        copied = ctypes.CDLL(None, use_errno=True).fcopyfile(source, target, None, 1 << 2)  # COPYFILE_XATTR
        _require(copied == 0, 'Square cannot keep the attributes of this file. Edit it in another application.')
        return
    for name in os.listxattr(source):
        try:
            os.setxattr(target, name, os.getxattr(source, name))
        except PermissionError:
            pass  # Only the system may set this one, and it labels new files itself.


def _read(parent, name):
    """Observe a leaf through a pinned parent. Even absence must be explicit."""
    absent = {'digest': None, 'mode': None, 'identity': None}
    if parent is None:
        return absent, None
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return absent, None
    _require(name in os.listdir(parent) and _kind(info, os.fstat(parent).st_dev) == 'file'
             and info.st_uid == os.geteuid(), 'Only owned, regular, unlinked text files can be edited.')
    _require(info.st_size <= MAX_BYTES, 'File exceeds the text file budget.')
    with os.fdopen(os.open(name, _OPEN, dir_fd=parent), 'rb') as stream:
        _require(_version(info) == _version(os.fstat(stream.fileno())))
        _plain_access(stream.fileno())
        data = stream.read(info.st_size + 1)
    _require(len(data) == info.st_size
             and _version(info) == _version(os.stat(name, dir_fd=parent, follow_symlinks=False)))
    pair = data, stat.S_IMODE(info.st_mode)
    return dict(_image(pair), identity=info.st_ino, group=info.st_gid,
                modified=info.st_mtime_ns, changed=info.st_ctime_ns), pair


def _matches(found, expected):
    # A successful rename may itself change ctime.
    return all(found.get(k) == v for k, v in expected.items() if k not in ('changed', 'parents'))


def _unchanged(found, expected):
    """Same text, permissions and folders. Opening a file or saving it unmodified can change its dates and inode."""
    return all(found.get(k) == expected.get(k) for k in ('digest', 'mode', 'group', 'parents'))


def _net(description, before, after, source_id):
    """What takes these files from one state to the other, each on its own: one may give way to a folder, or come back
    with other permissions, which are not text. Returns the rows to show and what identifies them."""
    rows, digests = [], []
    for path in sorted(before):
        old, new = before[path], after[path]
        if old == new:
            continue
        # A delete followed by a creation can change permissions. Keep that
        # difference visible and signed without making chmod a text edit.
        text = (old[0], new[1]) if old and new else old
        if text == new:
            row = dict(path=path, kind='edit', hunks=[], additions=0, deletions=0)
        else:
            candidate = restore(description, {path: text}, {path: new}, source_id).select()
            row, = candidate.view['files']
            digests.append(candidate.digest)
        if text != old:
            row['permissions'] = f'{old[1]:04o} → {new[1]:04o}'
            digests.append([path, old[1], new[1]])
        rows.append(row)
    return rows, digests


def _requirements(metadata, reverse):
    """Translate dependencies between operations to dependencies between paths."""
    groups = {src: (src, dst) for src, dst in metadata.get('moves', ())}
    requirements = {}
    for path, bases in metadata.get('dependencies', {}).items():
        for base in bases:
            later, earlier = (base, path) if reverse else (path, base)
            for name in groups.get(later, (later,)):
                requirements.setdefault(name, set()).update(groups.get(earlier, (earlier,)))
    return requirements


def _inverse(original, applied, current):
    """Carry back independent line replacements only through unambiguous surviving text."""
    if current == applied:
        return original
    _require(original is not None and current is not None and applied is not None
             and current[1] == applied[1], 'A file involved in undo has changed.')
    previous, base, now = (_lines(item[0]) for item in (original, applied, current))
    preserved = _matcher(base, now).get_matching_blocks()
    out = list(now)
    for kind, a, b, x, y in reversed(_matcher(base, previous).get_opcodes()):
        if kind == 'equal':
            continue
        for start, offset, count in preserved:
            # A line's old contents can now occur in an unrelated section.
            # Require adjoining context on both sides, or the same file edge.
            if not (count and start <= a <= b <= start + count):
                continue
            if ((a == start and (start or offset))
                    or (b == start + count and (b != len(base) or offset + count != len(now)))):
                continue
            # Repeated passages can align more than one way. Refuse that case.
            anchor = b''.join(base[start:start + count])
            if any(raw.find(anchor) != raw.rfind(anchor) for raw in (applied[0], current[0])):
                continue
            # A changed line can migrate between two otherwise identical
            # sections. Locate it by an independently unique unchanged flank
            # or by an uninterrupted run extending to the same file edge.
            edge = ((start == offset == 0)
                    or (start + count == len(base) and offset + count == len(now)))
            flanks = (b''.join(base[start:a]), b''.join(base[b:start + count]))
            if not edge and not any(flank and all(raw.find(flank) == raw.rfind(flank)
                                                 for raw in (applied[0], current[0])) for flank in flanks):
                continue
            out[offset + a - start:offset + b - start] = previous[x:y]
            break
        else:
            raise ValueError('The same text was changed again later, so this edit can only be undone by hand.')
    return b''.join(out), original[1]


class Journal:
    def __init__(self, directory, root, identity, authorize, *, folder, before_write=None):
        self.directory = Path(directory)
        self.root = Path(root)
        # Live checks use the device number too. Records keep inodes only, since every entry is on
        # the volume of the root, and `folder`, the native name of this folder across restarts.
        self.identity = tuple(identity)
        self.folder = folder
        self._authorize = authorize
        self.before_write = before_write
        self.files = Files(self.root, Selection('local', (Target('', 'tree'),)), authorize,
                           lambda paths: set(), identity=self.identity)

    def authorize(self):
        _require(self._authorize() is not False, 'This folder permission is no longer available.')

    @contextmanager
    def _locked(self, *, write=False):
        self.authorize()
        # Directory lock also covers other chats/processes linked to this root.
        with _lock, self.files._root() as root:
            fcntl.flock(root, fcntl.LOCK_EX)
            self.authorize()
            private = self.directory.resolve()
            _require(private.is_absolute() and not private.is_relative_to(self.root)
                     and not self.root.is_relative_to(private), 'The journal must be outside the linked folder.')
            if write:
                self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.directory.exists():
                info = self.directory.lstat()
                _require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                         and not info.st_mode & 0o077, 'A private journal directory is required.')
                fd = os.open(self.directory, _DIR)
                try:
                    _plain_access(fd)
                finally:
                    os.close(fd)
            yield

    @contextmanager
    def _parent(self, path, create=None, expected=None):
        """Check exact spelling, all ancestors and the root again on exit."""
        _validate([path])
        parts = path.split('/')
        with self.files._root() as fd, ExitStack() as stack:
            parents = []
            chain = []

            def recheck():
                for parent, name, expected in chain:
                    _require(_identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) == expected)
                with self.files._root():
                    pass

            for i, part in enumerate(parts[:-1]):
                if fd is not None:
                    try:
                        info = os.stat(part, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        if create is None:
                            fd = None
                        else:
                            _require(expected['parents'][i] is None)
                            self.authorize()
                            recheck()
                            os.mkdir(part, 0o755, dir_fd=fd)
                            os.fsync(fd)
                            info = os.stat(part, dir_fd=fd, follow_symlinks=False)
                            create['made']['/'.join(parts[:i + 1])] = info.st_ino
                            self._save(create)
                            expected = self._expected(create, path, expected)
                if fd is None:
                    parents.append(None)
                    continue
                _require(_kind(info, self.identity[0]) == 'directory' and part in os.listdir(fd),
                         'Unsupported folder or folder alias.')
                if expected is not None:
                    _require(info.st_ino == expected['parents'][i])
                chain.append((fd, part, _identity(info)))
                fd = stack.enter_context(_directory(fd, part))
                _require(_identity(os.fstat(fd)) == _identity(info))
                parents.append(info.st_ino)
            recheck()
            yield fd, parts[-1], parents
            recheck()

    def _observe(self, path):
        with self._parent(path) as (fd, leaf, parents):
            snap, pair = _read(fd, leaf)
            return dict(snap, parents=parents), pair

    def snapshot(self, path):
        self.authorize()
        result, _ = self._observe(path)
        self.authorize()
        return result

    def read(self, path, snapshot):
        self.authorize()
        found, pair = self._observe(path)
        _require(found == snapshot)
        self.authorize()
        return pair

    def _path(self, operation_id):
        _require(isinstance(operation_id, str) and re.fullmatch('[0-9a-f]{32}', operation_id),
                 'Invalid operation identifier.')
        return self.directory / (operation_id + '.json')

    def _save(self, record):
        _persist(self._path(record['operation_id']), _encode(record))

    def _store(self, pair):
        image = _image(pair)
        if pair is not None:
            _persist(self.directory / image['digest'][7:], pair[0])
        return image

    def _pair(self, image):
        if image['digest'] is None:
            return None
        _require(valid_digest(image['digest']))
        pair = (self.directory / image['digest'][7:]).read_bytes(), image['mode']
        _require(_image(pair)['digest'] == image['digest'], 'The private checkpoint is unavailable.')
        return pair

    def _load(self, operation_id, *, recover=False):
        record = json.loads(self._path(operation_id).read_bytes())
        _require(record['operation_id'] == operation_id and record['root'] == str(self.root)
                 and record['folder'] == self.folder, 'This operation belongs to another folder.')
        _validate(record['entries'])
        if record.get('pending'):
            try:
                self._resolve(record, recover=recover)
            except (ValueError, OSError):
                # If either side drifted during a rename, keep the displaced file.
                pass
        return record

    @staticmethod
    def _expected(record, path, snapshot):
        """Other changes in this operation may have created missing ancestors."""
        parts = path.split('/')
        parents = [ident or record['made'].get('/'.join(parts[:i + 1]))
                   for i, ident in enumerate(snapshot['parents'])]
        return dict(snapshot, parents=parents)

    def _resolve(self, record, *, recover=True):
        pending = record['pending']
        path, stage = pending['path'], pending['stage']
        _require(path in record['entries'] and re.fullmatch(r'\.square-stage-[a-f0-9]{32}', stage))
        with self._parent(path) as (parent, leaf, parents):
            _require(parent is not None and parents == pending['before']['parents'])
            if 'retiring' in pending:
                # The outcome is durable. A crash may have left the original
                # behind after exchanging names, or only an empty directory.
                if recover:
                    self._retire(record, parent)
                else:
                    record.pop('pending')
                    record['retained'] = str(Path(path).parent / stage)
                return pending['committed']
            with _directory(parent, stage) as temporary:
                _require(os.fstat(temporary).st_ino == pending['directory'])
                current = self._observe(path)[0]
                held = _read(temporary, 'image')[0]
                committed = (not pending.get('preparing') and _matches(current, pending['after'])
                             and _matches(held, pending['before']))
                if committed:
                    entry = record['entries'][path]
                    entry['current'] = current
                    if pending['undo']:
                        entry['goal'] = pending['goal']
                        entry['undone'] = _matches(current, entry['goal'])
                else:
                    if pending.get('preparing'):
                        # The rename was never reached. Keep an unrecognized or
                        # incomplete file for manual reconciliation.
                        _require(held['digest'] is None or _matches(held, pending['after']))
                    else:
                        _require(_unchanged(current, pending['before']) and _matches(held, pending['after']))
                if not recover:
                    # A passive listing or preview may observe an interrupted
                    # operation, but has no authority to clean up its files.
                    record.pop('pending')
                    record['retained'] = str(Path(path).parent / stage)
                    return committed
                # A durable reference to the second copy must survive until
                # it is both verified and removed.
                pending.update(retiring=held, committed=committed)
                self.authorize()
                self._save(record)
            self._retire(record, parent)
            return committed

    def _retire(self, record, parent):
        pending = record['pending']
        stage = pending['stage']
        self.authorize()
        try:
            info = os.stat(stage, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            _require(info.st_ino == pending['directory'])
            with _directory(parent, stage) as temporary:
                _require(os.fstat(temporary).st_ino == pending['directory'])
                held = _read(temporary, 'image')[0]
                if held['identity'] is not None:
                    _require(held == pending['retiring'])
                    os.unlink('image', dir_fd=temporary)
                _require(os.stat(stage, dir_fd=parent, follow_symlinks=False).st_ino == pending['directory'])
                os.rmdir(stage, dir_fd=parent)
                os.fsync(parent)
        record.pop('pending')
        self._save(record)

    def _kept(self, record, path):
        """The private file that holds the attributes of a deleted one, for Undo."""
        return self.directory / f"{record['operation_id']}-{sha256(path.encode()).hexdigest()}"

    def _keep_attributes(self, record, parent, leaf, path):
        source = os.open(leaf, _OPEN, dir_fd=parent)
        try:
            target = os.open(self._kept(record, path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                _copy_attributes(source, target)
                os.fsync(target)
            finally:
                os.close(target)
        finally:
            os.close(source)

    def _attributes(self, record, path, target):
        # A moved file takes them from its other half, which is removed only afterwards.
        moves = {b: a for move in record['metadata'].get('moves', ()) for a, b in (move, move[::-1])}
        for origin in filter(None, (path, moves.get(path))):
            with self._parent(origin) as (parent, leaf, _):
                try:
                    source = parent is not None and os.open(leaf, _OPEN, dir_fd=parent)
                except FileNotFoundError:
                    continue
                if source is not False:
                    try:
                        return _copy_attributes(source, target)
                    finally:
                        os.close(source)
        with suppress(FileNotFoundError), open(self._kept(record, path), 'rb') as kept:
            _copy_attributes(kept.fileno(), target)

    def _prepare(self, record, path, pair, goal, parent, leaf, temporary):
        """Write the new file, with the group, permissions and attributes of the old one, beside it."""
        _plain_access(temporary)
        if pair is not None:
            fd = os.open('image', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=temporary)
            with os.fdopen(fd, 'wb') as stream:
                _plain_access(fd)
                stream.write(pair[0])
                stream.flush()
                self._attributes(record, path, fd)
                source = path if goal is not None else next(
                    (src for src, dst in record['metadata'].get('moves', ()) if dst == path), path)
                group = record['entries'][source]['before'].get('group')
                if group is not None and os.fstat(fd).st_gid != group:
                    try:
                        os.fchown(fd, -1, group)
                    except PermissionError:
                        raise ValueError('This file belongs to a group that you are not in. '
                                         'Edit it in another application.') from None
                    _require(os.fstat(fd).st_gid == group)
                os.fchmod(fd, pair[1])
                os.fsync(fd)
        elif goal is None:
            self._keep_attributes(record, parent, leaf, path)
        os.fsync(temporary)
        os.fsync(parent)
        after, staged = _read(temporary, 'image')
        _require(staged == pair)
        return after

    def _commit(self, record, path, before, pair, goal):
        self.authorize()
        if goal is None and self.before_write is not None:
            _require(self.before_write(path) is not False, 'This target is no longer permitted.')
        expected = self._expected(record, path, before)
        _require(self._observe(path)[0] == expected)
        with self._parent(path, record, expected) as (parent, leaf, parents):
            expected = self._expected(record, path, before)
            _require(parents == expected['parents'])
            stage = '.square-stage-' + uuid4().hex
            os.mkdir(stage, 0o700, dir_fd=parent)
            with _directory(parent, stage) as temporary:
                record['pending'] = dict(path=path, before=expected, after=_image(pair), stage=stage,
                                         directory=os.fstat(temporary).st_ino,
                                         undo=goal is not None, goal=goal, preparing=True)
                self._save(record)
                try:
                    after = self._prepare(record, path, pair, goal, parent, leaf, temporary)
                except (ValueError, OSError):
                    # The project's file was not touched yet, so nothing needs recovery.
                    with suppress(FileNotFoundError):
                        os.unlink('image', dir_fd=temporary)
                    os.rmdir(stage, dir_fd=parent)
                    record.pop('pending')
                    self._save(record)
                    raise
                record['pending'].update(after=after, preparing=False)
                self._save(record)
                self.authorize()
                if goal is None and self.before_write is not None:
                    _require(self.before_write(path) is not False, 'This target is no longer permitted.')
                _require(self._observe(path)[0] == expected)
                _require(_read(temporary, 'image')[0] == after)
                if pair is None:
                    _rename(parent, leaf, temporary, 'image', False)
                else:
                    _rename(temporary, 'image', parent, leaf, expected['digest'] is not None)
                os.fsync(parent)
                os.fsync(temporary)
        _require(self._resolve(record))

    def _prune(self, record, paths):
        # A create may also have introduced missing ancestors. Only remove
        # empty directories created by this operation, deepest first.
        for folder in sorted(record['made'], key=lambda path: path.count('/'), reverse=True):
            if not any(path.startswith(folder + '/') for path in paths):
                continue
            with self._parent(folder) as (parent, leaf, _):
                if parent is None:
                    continue
                self.authorize()
                try:
                    info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                    if info.st_ino != record['made'][folder]:
                        continue
                    os.rmdir(leaf, dir_fd=parent)
                except OSError:
                    continue  # Nonempty or changed outside the transaction.
                os.fsync(parent)
                del record['made'][folder]
                for path, entry in record['entries'].items():
                    if path.startswith(folder + '/') and entry.get('undone'):
                        entry['current']['parents'][folder.count('/')] = None
                self._save(record)

    def _run(self, record, snapshots, pairs, goals=None):
        # A move installs its destination before removing the source. Never
        # delete an original if the other half was interrupted or modified.
        metadata = record['metadata']
        requirements = _requirements(metadata, bool(goals))
        for src, dst in metadata.get('moves', []):
            later, earlier = (dst, src) if goals else (src, dst)
            requirements.setdefault(later, set()).add(earlier)
        ordered = TopologicalSorter({p: sorted(requirements.get(p, set()) & pairs.keys())
                                     for p in sorted(pairs, key=lambda p: pairs[p] is None)})
        try:
            for path in ordered.static_order():
                for peer in requirements.get(path, ()):
                    companion = record['entries'][peer]
                    saved = companion.get('current')
                    if goals and not saved:
                        # A partial application left this path untouched.
                        saved = companion['before']
                    _require(saved and _unchanged(self._observe(peer)[0], saved))
                self._commit(record, path, snapshots[path], pairs[path], goals[path] if goals else None)
            if goals:
                self._prune(record, pairs)
        except (ValueError, OSError) as error:
            # A failed directory flush, revoked grant or concurrent edit may
            # follow a completed rename. Reconcile from disk before reporting.
            self.authorize()
            record = self._load(record['operation_id'], recover=True)
            result = self._receipt(record)
            if result['status'] == ('applied' if goals else 'unchanged'):
                result['reason'] = getattr(error, 'strerror', None) or str(error)
            return result
        return self._receipt(record)

    def _receipt(self, record):
        rows = []
        pending = record.get('pending')
        for path, entry in record['entries'].items():
            before, after = entry['before'], entry['after']
            expected = entry.get('current', self._expected(record, path, before))
            try:
                current = self._observe(path)[0]
            except (OSError, ValueError):
                current = None
            if current is None or pending and path == pending['path']:
                status = 'unknown'
            elif entry.get('undone'):
                # What happens to the file afterwards is no longer about this edit.
                status = 'undone'
            elif not _unchanged(current, expected):
                status = 'conflict'
            elif 'undone' in entry:
                status = 'partial'
            elif 'current' in entry:
                status = 'applied'
            else:
                status = 'unchanged'
            rows.append(dict(path=path, before=before['digest'], after=after['digest'],
                             actual=current and current['digest'], status=status, undone='undone' in entry,
                             can_undo=bool(not pending and 'current' in entry and not entry.get('undone'))))
        states = {row['status'] for row in rows}
        if states & {'conflict', 'unknown'} or ('unchanged' in states and states & {'applied', 'partial'}):
            status = 'needs_recovery'
        elif 'undone' in states and not states & {'applied', 'partial'}:
            status = 'undone'
        else:
            status = states.pop() if len(states) == 1 else 'partial'
        result = dict(operation_id=record['operation_id'], status=status, metadata=record['metadata'],
                      files=rows, created=record['created'])
        if pending:
            result['recovery_path'] = str(Path(pending['path']).parent / pending['stage'])
        elif record.get('retained'):
            result['recovery_path'] = record['retained']
        self.authorize()
        return result

    def inspect(self, operation_id):
        with self._locked():
            return self._receipt(self._load(operation_id))

    def _change(self, record):
        """What the operation writes, whatever became of its files since."""
        before = {path: self._pair(entry['before']) for path, entry in record['entries'].items()}
        after = {path: self._pair(entry['after']) for path, entry in record['entries'].items()}
        return restore('Applied change', before, after, record['operation_id']).select()

    def _landed(self, record):
        """Reconstruct only the landed selection, even if the working files have since changed."""
        _require(not record.get('pending') and all(
            'current' in entry and 'undone' not in entry and _matches(entry['current'], entry['after'])
            for entry in record['entries'].values()), 'Review a fully applied change before undoing it.')
        return self._change(record)

    def preview(self, operation_id):
        """Read a local diff without issuing or replacing a model review token."""
        with self._locked():
            record = self._load(operation_id)
            try:
                files = self._change(record).view['files']
            except (OSError, ValueError):
                # A private copy is missing. Still say what became of each file.
                files = []
            return self._receipt(record), files

    def review(self, operation_id):
        with self._locked():
            record = self._load(operation_id)
            patch = self._landed(record).patch
            return self._receipt(record), patch.decode('utf-8')

    def list(self):
        with self._locked():
            records = [self._receipt(self._load(p.stem)) for p in self.directory.glob('*.json')
                       if re.fullmatch('[a-f0-9]{32}', p.stem)]
            return sorted(records, key=lambda r: r['created'], reverse=True)

    def apply(self, operation_id, before, after, metadata):
        _require(before and before.keys() == after.keys(), 'Each changed path needs an explicit precondition.')
        _validate(after)
        images = {path: _image(pair) for path, pair in after.items()}
        fingerprint = _digest(_encode([before, images, metadata]))
        with self._locked(write=True):
            with self.files._root() as root:
                _check_volume(root)
            if self._path(operation_id).exists():
                record = self._load(operation_id)
                _require(record['request'] == fingerprint, 'This operation ID already refers to another change.')
                if record.get('retained'):
                    record = self._load(operation_id, recover=True)
                return self._receipt(record)
            entries = {}
            before = dict(before)
            for path, pair in after.items():
                # Looking at a file before approving its change can update its dates.
                found, current = self._observe(path)
                _require(_unchanged(found, before[path]))
                before[path] = found
                _require(current != pair and (current is None or pair is None or current[1] == pair[1]),
                         'A change must preserve the permissions of an existing file.')
                entries[path] = dict(before=before[path], after=images[path], goal=self._store(current))
                self._store(pair)
            for src, dst in metadata.get('moves', []):
                _require(src in after and dst in after and after[src] is None and after[dst] is not None,
                         'Incomplete move.')
            record = dict(operation_id=operation_id, created=time.time_ns(), root=str(self.root),
                          folder=self.folder, metadata=metadata, request=fingerprint, entries=entries, made={})
            self._save(record)
            return self._run(record, before, after)

    def _taken_back(self, path, entry, look):
        """A path as `look` finds it, and as the undo of this entry leaves it."""
        expected = entry['current']
        found, pair = look(path)
        if not _unchanged(found, expected):
            _require(found['parents'] == expected['parents'] and found.get('group') == expected.get('group'),
                     'This path was replaced. Review the current file before undoing.')
        return found, pair, _inverse(self._pair(entry['goal']), self._pair(expected), pair)

    def _undoable(self, record, look, held=frozenset()):
        """The paths whose undo is still possible, and those that stay as they are because a later change is in the way:
        their own, or that of a path they go with. Those `held` stay too."""
        open_paths = {p for p, entry in record['entries'].items() if 'current' in entry and not entry.get('undone')}
        ties = _requirements(record['metadata'], True)
        for move in record['metadata'].get('moves', []):
            for path in move:
                ties.setdefault(path, set()).update(move)
        kept = open_paths & held
        for path in open_paths - held:
            try:
                self._taken_back(path, record['entries'][path], look)
            except (OSError, ValueError):
                kept.add(path)
        while tied := {path for path in open_paths - kept if ties.get(path, set()) & kept}:
            kept |= tied
        return open_paths - kept, kept

    def _inverse(self, record, paths, hunks):
        _require(not record.get('pending'), 'Resolve the interrupted change before undoing it.')
        entries = record['entries']
        available = {p for p, entry in entries.items() if 'current' in entry and not entry.get('undone')}
        if paths is None and hunks is not None:
            _require(isinstance(hunks, dict), 'Invalid undo selection.')
            paths = list(hunks)
        wanted = available if paths is None else set(paths)
        _require(wanted and wanted <= available and (paths is None or len(wanted) == len(paths)),
                 'Select applied paths to undo.')
        for move in record['metadata'].get('moves', []):
            _require(set(move) & wanted in (set(), set(move) & available), 'Select both halves of a move.')
        snapshots, current, goals = {}, {}, {}
        for path in sorted(wanted):
            snapshots[path], current[path], goals[path] = self._taken_back(path, entries[path], self._observe)
        drift = any(not _unchanged(snapshots[path], entries[path]['current']) for path in wanted)
        proposal = restore('Undo change', current, goals, record['operation_id'])
        candidate = proposal.select()
        if hunks is not None:
            _require(isinstance(hunks, dict) and set(hunks) <= wanted, 'Invalid undo selection.')
            chosen = []
            for row in candidate.view['files']:
                options = [h['id'] for h in row['hunks']]
                ids = hunks.get(row['path'], options)
                _require(isinstance(ids, list) and all(i in options for i in ids), 'Invalid undo hunk.')
                chosen.extend(ids)
            candidate = proposal.select(chosen)
            for move in record['metadata'].get('moves', []):
                _require(set(move) & candidate.files.keys() in (set(), set(move) & wanted),
                         'Select both halves of a move.')
        # Removing a prerequisite requires undoing all still-applied
        # dependents in full first, including both halves of any moves.
        rows = candidate.view['files']
        choices = {row['path']: [h['id'] for h in row['hunks']] for row in rows}
        requirements = _requirements(record['metadata'], True)
        for row in rows:
            path = row['path']
            peers = sorted(requirements.get(path, set()) & available)
            if path in candidate.files:
                _require(all(p in candidate.files and candidate.files[p] == goals[p] for p in peers),
                         'Undo all dependent changes before undoing their prerequisite.')
            for hunk in row['hunks']:
                hunk['depends_on'] = [key for p in peers for key in choices.get(p, ())]
        # A newly reviewed retry after an interrupted, uncommitted attempt
        # must be distinguishable from redelivery of the original request.
        preview = dict(candidate.view, operation_id=record['operation_id'],
                       digest=_digest(_encode([candidate.digest, snapshots, record.get('last_undo')])), drift=drift)
        return preview, candidate.files, snapshots, goals

    def preview_undo(self, operation_id, paths=None, *, hunks=None):
        with self._locked():
            record, kept = self._load(operation_id), set()
            if paths is None and hunks is None:
                # What a later change is in the way of stays. When that is everything, the refusal below says why.
                possible, kept = self._undoable(record, self._observe)
                paths = sorted(possible) or None
            preview, *_ = self._inverse(record, paths, hunks)
            self.authorize()
            return dict(preview, kept=sorted(kept))

    def undo(self, operation_id, paths=None, *, digest=None, hunks=None):
        with self._locked(write=True):
            record = self._load(operation_id, recover=True)
            if digest and digest == record.get('last_undo'):
                return self._receipt(record)
            preview, pairs, snapshots, goals = self._inverse(record, paths, hunks)
            _require(pairs, 'Select changes to undo.')
            _require(digest == preview['digest'] or (digest is None and not preview['drift']),
                     'Review the current undo diff first.')
            return self._take_back(record, preview, pairs, snapshots, goals)

    def _take_back(self, record, preview, pairs, snapshots, goals):
        images = {path: self._store(goals[path]) for path in pairs}
        for pair in pairs.values():
            self._store(pair)
        record['last_undo'] = preview['digest']
        self._save(record)
        return self._run(record, snapshots, pairs, images)

    # Several operations read and undone as one: the edits of a reply, always given oldest first.

    def preview_all(self, operation_ids):
        """What these operations wrote, each file once: from before the first of them to after the last.
        Says also which files changed since, which had changed in between, and which have a part undone."""
        with self._locked():
            first, last, undone, between = {}, {}, set(), set()
            for record in map(self._load, operation_ids):
                for path, entry in record['entries'].items():
                    if 'current' in entry:
                        first.setdefault(path, entry['before'])
                        if path in last and any(last[path]['after'][k] != entry['before'][k] for k in ('digest', 'mode')):
                            between.add(path)
                        last[path] = entry
                        undone.update([path] if 'undone' in entry else [])
            changed = set()
            for path, entry in last.items():
                try:
                    if not entry.get('undone') and not _unchanged(self._observe(path)[0], entry['current']):
                        changed.add(path)
                except (OSError, ValueError):  # a link or a folder now
                    changed.add(path)
            before = {path: self._pair(image) for path, image in first.items()}
            after = {path: self._pair(entry['after']) for path, entry in last.items()}
            files, _ = _net('Edits', before, after, operation_ids[0])
            self.authorize()
            return files, sorted(changed), sorted(between), undone

    def _inverse_all(self, records):
        """The undo of these operations, the last one first, worked out before anything is written. A file is taken back
        through all of them or stays as it is."""
        _require(not any(record.get('pending') for record in records), 'Resolve the interrupted change before undoing it.')
        now, held = {}, set()
        for path in {path for record in records for path in record['entries']}:
            try:
                now[path] = self._observe(path)
            except (OSError, ValueError):  # a link or a folder now: it stays
                held.add(path)
        while True:
            seen, steps, kept = dict(now), [], set()
            for record in reversed(records):
                possible, stay = self._undoable(record, seen.__getitem__, held)
                goals = {path: self._taken_back(path, record['entries'][path], seen.__getitem__)[2] for path in possible}
                for path, goal in goals.items():
                    # The file is again as this operation found it, but for what changed later.
                    seen[path] = dict(record['entries'][path]['before'], **_image(goal)), goal
                kept |= stay
                steps.append((record, sorted(possible)))
            if kept <= held:
                break
            held |= kept
        touched = {path for _, paths in steps for path in paths}
        _require(touched, 'The same text was changed again later, so these edits can only be undone by hand.')
        rows, digests = _net('Undo edits', {path: now[path][1] for path in touched},
                             {path: seen[path][1] for path in touched}, records[0]['operation_id'])
        last = {path: record['entries'][path] for record in records for path in record['entries'] if path in touched}
        drift = any(not _unchanged(now[path][0], entry['current']) for path, entry in last.items() if 'current' in entry)
        snapshots = {path: now[path][0] for path in sorted(touched)}
        digest = _digest(_encode([digests, snapshots, [[record['operation_id'], paths, record.get('last_undo')]
                                                                for record, paths in steps]]))
        return dict(files=rows, digest=digest, kept=sorted(held), drift=drift), steps

    def preview_undo_all(self, operation_ids):
        with self._locked():
            preview, _ = self._inverse_all([self._load(key) for key in operation_ids])
            self.authorize()
            return preview

    def undo_all(self, operation_ids, digest):
        """Undo each operation in its own record, so that an interruption leaves every one with a true receipt.
        Return any incomplete outcome and whether any path was confirmed undone."""
        with self._locked(write=True):
            records = [self._load(key, recover=True) for key in operation_ids]
            preview, steps = self._inverse_all(records)
            _require(digest == preview['digest'], 'Review the current undo diff first.')
            begun = False
            for record, paths in steps:
                if not paths:
                    continue
                try:
                    receipt = self._take_back(record, *self._inverse(record, paths, None))
                except (ValueError, OSError) as error:
                    return getattr(error, 'strerror', None) or str(error), begun
                # An interrupted edit may disable Undo while the journal
                # holds a recovery copy. Only a positive receipt counts.
                done = {row['path'] for row in receipt['files'] if row['status'] == 'undone'}
                begun |= bool(done.intersection(paths))
                if receipt.get('recovery_path'):
                    return 'Check the files before continuing. Retained copy at ' + receipt['recovery_path'], begun
                if not done.issuperset(paths):
                    return receipt.get('reason') or 'A file changed in the meantime.', begun
            if preview['kept']:
                return 'Left unchanged: ' + ', '.join(preview['kept']) + '.', begun
            return None, begun
