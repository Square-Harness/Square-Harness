# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local transaction receipts for previously authorized, linked text changes.

The private folder is supplied by the native application, per chat and binding.
A journal entry records intent before the first write. Each file gets a durable
pending record before the atomic rename. Interrupted work is observed, never
replayed from a saved request. Git and the shell are not involved.

`save`, `create` and `rename` are the user's own actions. A save replaces the file in the same way. They leave no entry:
they are not changes of the Assistant's, to list or to undo. A rename leaves a note (`.moved`), so that the changes still
to review follow the file. What the user undoes or redoes is an entry too, marked `by`: see square_review_state.py.

What a command changed is an entry marked `by: command`, written by square_snapshot.py from the photo it took before. All
that Square itself writes while a photo is open is told to it (`_aside`), so that it is never taken for the command's.
"""

from contextlib import contextmanager, ExitStack, suppress
import codecs
import ctypes
import errno
import fcntl
from graphlib import TopologicalSorter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import sys
import tempfile
import threading
import time
from uuid import uuid4

from mathagent.revisions import typed_version
from mathagent.source_views.changes import _lines, _matcher, restore
from mathagent.source_views.contracts import Selection, Target, path_valid, valid_digest
from mathagent.tools import MAX_BYTES, decode_text
from square_files import Files, _DIR, _OPEN, _directory, _identity, _kind, _protected, _version, same_name


_lock = threading.RLock()


# A record that cannot be read or does not have the expected shape. It must stop nothing but itself.
MALFORMED = (OSError, ValueError, KeyError, TypeError, AttributeError)


class Changed(ValueError):
    """The file is no longer the one the user was shown. Nothing was written."""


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


def _validate(paths, directory=False):
    # Reject even partial case/normalization aliases, including missing ancestors.
    seen = {}
    for path in sorted(paths):
        _require(path_valid(path) and not _protected(path, directory), 'Invalid or protected target.')
        key = ''
        parts = path.split('/')
        for i, part in enumerate(parts):
            key += '/' + same_name(part)
            value = (part, i == len(parts) - 1)
            _require(seen.setdefault(key, value) == value, 'Conflicting file or folder paths.')


def _new_name(path, directory):
    """A path the user typed, for something that is not there yet."""
    _require(path_valid(path) and path.rpartition('/')[2].strip() and path.isprintable(), 'This name cannot be used.')
    _require(not _protected(path, directory), 'Square leaves this name out: it is one of Git’s own files, dependencies, build output or '
                                              'files that may hold secrets, which it does not create here.')


def _typed(name, pair, text=None):
    """The bytes of an existing file once the page's `text` replaces its own. Without `text`, only check that this file
    can be edited there: typed back to what it was, it must be the same file, byte for byte."""
    data, mode = pair
    _require(mode & 0o200, 'This file is write-protected.')
    shown, encoding = decode_text(data, name)
    _require(encoding is None, 'Square writes only UTF-8 files here.')
    _require(typed_version(shown.replace('\r\n', '\n').replace('\r', '\n'), data, name) == data,
             'Square could not write this file back exactly as it is.')
    if text is not None:
        data = typed_version(text, data, name)
        _check_data(data, mode)
    return data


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


def owner(storage, chat):
    """What the private folder of a conversation says of whose it is, without saying it."""
    return sha256(json.dumps([str(storage), chat]).encode()).hexdigest()


def private_folder(profile, storage, chat, root, folder):
    """Where the journal of a conversation and its linked folder is. The identity of the folder holds a device number,
    which can change at a restart. This name does not."""
    key = sha256(json.dumps([str(storage), chat, str(root), folder]).encode()).hexdigest()
    return Path(profile) / ('changes-' + key)


def place(root, folder):
    """The name, in a photo, of the folder it is of."""
    return sha256(json.dumps([str(root), folder]).encode()).hexdigest()


def file_stamp(info):
    """Whether a file is still the very same, without reading it."""
    return [info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode]


def born(info):
    """When a file was made, in nanoseconds, or its last change where the disk does not say."""
    return int(getattr(info, 'st_birthtime', info.st_mtime) * 10**9)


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
    def __init__(self, directory, root, identity, authorize, *, folder, before_write=None, nested=False, owner=None):
        self.directory = Path(directory)
        self.root = Path(root)
        # Live checks use the device number too. Records keep inodes only, since every entry is on
        # the volume of the root, and `folder`, the native name of this folder across restarts.
        self.identity = tuple(identity)
        self.folder = folder
        self.nested = nested  # a repository inside the linked folder, whose private directory it shares
        self.owner = owner  # see `owner` above: what tells this directory from others once the conversation is deleted
        self._authorize = authorize
        self.before_write = before_write
        self._dates = {}  # when each record was created, which never changes
        self.files = Files(self.root, Selection('local', (Target('', 'tree'),)), authorize,
                           lambda paths: set(), identity=self.identity)

    def authorize(self):
        _require(self._authorize() is not False, 'This folder permission is no longer available.')

    def _private(self, write):
        """Check the journal's directory. `write`: make it when there is none."""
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
            if write and self.owner and not (self.directory / 'chat').exists():
                with suppress(OSError):  # without it, `erase` in square_changes.py finds this directory by its records
                    _persist(self.directory / 'chat', self.owner.encode())

    @contextmanager
    def _locked(self, *, write=False, wait=None):
        """`wait`: seconds after which a folder that another process holds is given up. None: until it is free."""
        self.authorize()
        # Directory lock also covers other chats/processes linked to this root.
        with _lock, self.files._root() as root:
            end = None if wait is None else time.monotonic() + wait
            while True:
                try:
                    fcntl.flock(root, fcntl.LOCK_EX | (0 if end is None else fcntl.LOCK_NB))
                    break
                except BlockingIOError:
                    if time.monotonic() > end:
                        raise
                    time.sleep(.01)
            self.authorize()
            self._private(write)
            yield

    @contextmanager
    def _parent(self, path, create=None, expected=None, directory=False):
        """Check exact spelling, all ancestors and the root again on exit."""
        _validate([path], directory)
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
        # The note of a save in progress is not an entry: nothing lists it.
        path = self._path(record['operation_id'])
        _persist(path.with_suffix('.saving') if record.get('saving') else path, _encode(record))

    def notes(self, *kinds):
        """Every record of these kinds, whole or not."""
        return [p for p in self.directory.glob('*') if p.suffix in kinds and re.fullmatch('[0-9a-f]{32}', p.stem)]

    def clock(self):
        """A date after every record so far: they are read back in order, and the clock of the computer can go back."""
        for note in self.notes('.json', '.keep', '.moved'):
            if note.name not in self._dates:
                with suppress(*MALFORMED):
                    created = json.loads(note.read_bytes())['created']
                    self._dates[note.name] = created if type(created) is int else 0
        latest = max(self._dates.values(), default=0)
        return max(time.time_ns(), latest + 2)  # 2: `_aside` puts what came just before a record between the two

    # The commands running in this folder (square_snapshot.py)

    def photos(self):
        """The open photos of this folder, whichever conversation runs the command."""
        if self.nested:
            return []
        return [mark.parent for mark in self.directory.parent.glob('changes-*/photo-*/' + place(self.root, self.folder))]

    def _tell(self, photo, events, pairs=(), at=None):
        """Add what just happened to a photo. What cannot be told makes the photo useless: what the command did is then listed
        without Undo, rather than with one that would erase what is written here."""
        there = self if photo.parent == self.directory else Journal(
            photo.parent, self.root, self.identity, self._authorize, folder=self.folder)
        try:
            for pair in pairs:
                if pair is None or not (there.directory / _digest(pair[0])[7:]).exists():
                    there._store(pair)
            last = max((int(note.stem) for note in photo.glob('*.event')), default=0)
            note = photo / f'{last + 1:08}.event'
            at = at if at and there is self else there.clock()
            _persist(note, _encode([dict(event, at=at) for event in events]))
            return note
        except (OSError, ValueError):
            (photo / 'state.json').unlink(missing_ok=True)

    @contextmanager
    def _aside(self, path, pair, at=None):
        """Around a write of Square's own: tell the open photos what the file held just before, which may be the work of
        the command, and what is written, which is not. `at`: the date of the record that this write belongs to."""
        photos, notes = self.photos(), []
        if photos:
            found, seen = self._observe(path)
            event = dict(path=path, seen=_image(seen), written=_image(pair), when=found.get('changed'),
                         born=born((self.root / path).lstat()) if seen else None)
            notes = [self._tell(photo, [event], (seen, pair), at) for photo in photos]
        try:
            yield
        except (ValueError, OSError):
            # In doubt, it stays told: the text of the user's is then never given to the command.
            with suppress(ValueError, OSError):
                if notes and _unchanged(self._observe(path)[0], found):
                    for note in filter(None, notes):
                        note.unlink(missing_ok=True)
            raise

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
        # `attributes`: the operation that deleted this file, and the name it had then, when this one puts it back.
        deleted = record['metadata'].get('attributes')
        for kept in (self._kept(record, path), deleted and self._kept({'operation_id': deleted[0]}, deleted[1])):
            if kept:
                with suppress(FileNotFoundError), open(kept, 'rb') as source:
                    return _copy_attributes(source.fileno(), target)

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
                group = record['entries'][source]['before'].get('group') or record['metadata'].get('group')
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
        # A new entry comes after what a running command had already done to the file.
        with self._aside(path, pair, None if goal is not None or record.get('saving') else record['created'] - 1):
            self._exchange(record, path, before, pair, goal)

    def _exchange(self, record, path, before, pair, goal):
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

    def _remove_empty(self, parent, leaf, identity):
        self.authorize()
        try:
            if os.stat(leaf, dir_fd=parent, follow_symlinks=False).st_ino != identity:
                return False
            os.rmdir(leaf, dir_fd=parent)
        except OSError:
            return False  # Nonempty or changed outside the transaction.
        os.fsync(parent)
        return True

    def _prune(self, record, paths):
        # A create may also have introduced missing ancestors. Only remove
        # empty directories created by this operation, deepest first.
        for folder in sorted(record['made'], key=lambda path: path.count('/'), reverse=True):
            if not any(path.startswith(folder + '/') for path in paths):
                continue
            with self._parent(folder) as (parent, leaf, _):
                if parent is None:
                    continue
                if not self._remove_empty(parent, leaf, record['made'][folder]):
                    continue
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

    @staticmethod
    def _outcome(rows):
        states = {row['status'] for row in rows}
        if states & {'conflict', 'unknown'} or ('unchanged' in states and states & {'applied', 'partial'}):
            return 'needs_recovery'
        if 'undone' in states and not states & {'applied', 'partial'}:
            return 'undone'
        return states.pop() if len(states) == 1 else 'partial'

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
        result = dict(operation_id=record['operation_id'], status=self._outcome(rows), metadata=record['metadata'],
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
        """The Assistant's changes, latest first. An entry that cannot be read is said to be so, and hides no other."""
        with self._locked():
            records, undos = [], {}
            for note in self.notes('.json'):
                try:
                    record = self._load(note.stem)
                    if by := record['metadata'].get('by'):
                        if by == 'undo':  # in To review, whose undo is an operation of its own
                            for path, entry in record['entries'].items():
                                if 'current' in entry:
                                    undos[path] = max(undos.get(path, 0), record['created'])
                        continue  # what the user undid or redid
                    records.append(self._receipt(record))
                except MALFORMED:
                    self.authorize()  # a permission withdrawn is not a damaged entry
                    with suppress(OSError):
                        records.append(dict(
                            operation_id=note.stem, status='needs_recovery', files=[], created=note.lstat().st_mtime_ns,
                            metadata=dict(description='This entry of the change journal cannot be read.', turn_id='',
                                          kinds={}, moves=[], additions=0, deletions=0)))
            records.sort(key=lambda r: r['created'], reverse=True)
            self._reviewed(records, undos)
            return records

    def _reviewed(self, records, undos):
        """A change taken back whole in To review is undone in its own record too: the file is as this change found it,
        or as an earlier one did that is undone with it. `undos`: the latest of those undos, by path."""
        gone = {}
        for record in reversed(records):
            for row in record['files']:
                path = row['path']
                if (row['status'] == 'conflict' and row['can_undo'] and undos.get(path, 0) > record['created']
                        and row['before'] in (row['actual'], gone.get(path, ''))):
                    row.update(status='undone', undone=True, can_undo=False)
                    gone[path] = row['after']
                    record['status'] = self._outcome(record['files'])

    def apply(self, operation_id, before, after, metadata):
        _require(before and before.keys() == after.keys(), 'Each changed path needs an explicit precondition.')
        with self._locked(write=True):
            return self._apply(operation_id, before, after, metadata)

    def _apply(self, operation_id, before, after, metadata):
        _validate(after)
        images = {path: _image(pair) for path, pair in after.items()}
        fingerprint = _digest(_encode([before, images, metadata]))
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
        record = dict(operation_id=operation_id, created=self.clock(), root=str(self.root),
                      folder=self.folder, metadata=metadata, request=fingerprint, entries=entries, made={})
        self._save(record)
        return self._run(record, before, after)

    def keeps(self, path, before, after):
        """Refuse what `apply` could not write, or give back, for this text of the user's (a discard in Git's panel)."""
        _validate([path])
        for data, mode in (before, after):
            _check_data(data, mode)
        with self.files._root() as root:
            _check_volume(root)

    def _attempt(self, operation_id, before, after, metadata):
        """Apply a change of the user's own, under the lock. Whether it is written, and what went wrong if anything did:
        an answer without an error does not mean that it is written, and what fails once it is does not undo it."""
        reason = ''
        try:
            reason = self._apply(operation_id, before, after, metadata).get('reason', '')
        except (OSError, ValueError) as error:
            reason = getattr(error, 'strerror', None) or str(error)
        with suppress(*MALFORMED):
            record = self._load(operation_id, recover=True)
            return all('current' in entry for entry in record['entries'].values()), reason
        return False, reason

    def discard(self, operation_id, path, before, after, conflict=None):
        """Write `after` in the place of the user's own text `before`, which `discards` lists until it is given back.
        `conflict`: the one in Git that this resolved, which comes back with the text."""
        with self._locked(write=True):
            seen, pair = self._observe(path)
            _require(pair == before)
            return self._attempt(operation_id, {path: seen}, {path: after}, {
                'by': 'discard', 'description': '', 'turn_id': '', 'moves': [], 'kinds': {path: 'discard'},
                'additions': 0, 'deletions': 0, **({'conflict': conflict} if conflict else {})})

    def give_back(self, operation_id):
        """Undo a discard. Whether the text is back, and what went wrong, by the rule of `_attempt`."""
        try:
            reason = self.undo(operation_id).get('reason', '')
        except OSError as error:
            reason = error.strerror or str(error)
        with suppress(*MALFORMED), self._locked():
            record = self._load(operation_id, recover=True)
            return all(entry.get('undone') for entry in record['entries'].values()), reason
        return False, reason

    def _discarded(self, operation_id):
        """The one file of a discard, whose text was not given back. The user undoes nothing else from Git's panel."""
        record = self._load(operation_id)
        _require(record['metadata'].get('by') == 'discard', 'This is not a discard.')
        (path, entry), = record['entries'].items()
        _require(not entry.get('undone'), 'This was given back already.')
        return record, path, entry

    def discarded(self, operation_id):
        with self._locked():
            return self._discarded(operation_id)[1]

    def discarded_conflict(self, operation_id):
        """The conflict to put back in Git before this text, None when there is none or the text cannot come back."""
        with self._locked():
            record, path, entry = self._discarded(operation_id)
            ready = 'current' in entry and _unchanged(self._observe(path)[0], entry['current'])
            return record['metadata'].get('conflict') if ready else None

    def discarded_text(self, operation_id):
        """The text that a discard replaced, to read when it can no longer be put back in its file."""
        with self._locked():
            _, path, entry = self._discarded(operation_id)
            return path, self._pair(entry['before'])[0].decode('utf-8')

    def discards(self):
        """The texts that a discard replaced in this folder and that were not given back, the latest first. `ready`: the
        file is still as the discard left it. And how many entries cannot be read: they hide no other."""
        with self._locked():
            found, unreadable = [], 0
            for note in self.notes('.json'):
                try:
                    if json.loads(note.read_bytes())['metadata'].get('by') != 'discard':
                        continue
                    record = self._load(note.stem)
                    (path, entry), = record['entries'].items()
                    # In doubt, it is listed: the text can be read.
                    if entry.get('undone') or 'current' not in entry and not record.get('pending'):
                        continue
                    now = None
                    with suppress(OSError, ValueError):
                        now = self._observe(path)[0]
                    found.append(dict(operation=note.stem, path=path, created=record['created'],
                                      ready=now is not None and 'current' in entry and _unchanged(now, entry['current'])))
                except MALFORMED:
                    self.authorize()  # a permission withdrawn is not a damaged entry
                    unreadable += 1
            return sorted(found, key=lambda row: row['created'], reverse=True), unreadable

    def fixed(self, path):
        """Why `save` would refuse this file whatever the text, '' when it can be edited."""
        try:
            with self._parent(path) as (parent, leaf, _):
                _require(parent is not None, 'This file is no longer in the folder.')
                pair = _read(parent, leaf)[1]
                _require(pair is not None, 'This file is no longer in the folder.')
                _typed(leaf, pair)
                _check_volume(parent)
                _require(os.access('.', os.W_OK, dir_fd=parent), 'The folder of this file is write-protected.')
        except UnicodeDecodeError:
            return 'Square writes only UTF-8 files here.'
        except (ValueError, OSError) as error:
            return str(error)
        return ''

    def save(self, path, digest, text, breaks='', mode=0o644, mark=False):
        """Replace the file whose digest the user was shown by the text they typed in it, and give the new bytes. Digest
        None: the file is gone, and they put it back with the line breaks, the permissions and the byte-order mark it had
        (`breaks`, `mode`, `mark`), never over another one."""
        _require((digest is None or isinstance(digest, str)) and isinstance(text, str), 'Invalid save request.')
        _require(len(text) <= MAX_BYTES, 'This text exceeds the text file budget.')
        _validate([path])
        with self._locked(write=True):
            self._settle()
            before, pair = self._observe(path)
            if before['digest'] != digest:
                raise Changed('This file is no longer in the folder.' if pair is None else 'This file changed on disk.')
            if pair is None:
                data = text.replace('\n', {'crlf': '\r\n', 'cr': '\r'}.get(breaks, '\n')).encode()
                data = codecs.BOM_UTF8 + data if mark else data
                _check_data(data, mode)
            else:
                data = _typed(path.rpartition('/')[2], pair, text)
                if data == pair[0]:
                    return data
            with self.files._root() as root:
                _check_volume(root)
            after = data, pair[1] if pair else mode
            record = dict(operation_id=uuid4().hex, saving=True, created=time.time_ns(), root=str(self.root),
                          folder=self.folder, metadata={}, made={},
                          entries={path: dict(before=before, after=_image(after), goal=None)})
            note = self._path(record['operation_id']).with_suffix('.saving')
            try:
                self._commit(record, path, before, after, None)
            except (ValueError, OSError):
                # The disk says whether it was written: what fails after the rename does not undo it. A copy that
                # cannot be cleaned up now keeps its note, for the next save.
                written, now = False, None
                with suppress(ValueError, OSError):
                    written = self._release(record)
                    note.unlink(missing_ok=True)
                if not written:
                    with suppress(ValueError, OSError):
                        now = self._observe(path)[0]
                    if now is not None and now['digest'] != digest:
                        raise Changed('This file changed on disk.') from None
                    raise
            else:
                with suppress(OSError):
                    note.unlink(missing_ok=True)
            return data

    def publish(self, path, data, digest):
        """Write a file that Square made, a PDF: the whole of it takes the place of the one whose SHA-256 is `digest`, or of
        nothing (None). FileExistsError when another one is there. Not an edit of a text: nothing to review, and the marks
        that the system or another application put on the old one (opened, downloaded, tags) stop nothing."""
        _validate([path])
        with self._locked(write=True):
            self._settle()
            with self._parent(path) as (parent, leaf, _):
                _require(parent is not None, 'The folder to put it in does not exist.')
                _check_volume(parent)
                changed = FileExistsError(errno.EEXIST, 'This file changed on disk')
                before = self._held(parent, leaf)
                if (before and before[0]) != digest:
                    raise changed
                stage = '.square-stage-' + uuid4().hex
                fd = os.open(stage, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent)
                note, done, theirs = self.directory / (stage[14:] + '.publishing'), False, False
                try:
                    with os.fdopen(fd, 'wb') as stream:
                        _persist(note, _encode(dict(root=str(self.root), folder=self.folder, path=path, stage=stage,
                                                    made=os.fstat(fd).st_ino, old=before and before[1].st_ino, digest=digest)))
                        stream.write(data)
                        stream.flush()
                        if before:
                            with suppress(ValueError, OSError):
                                with open(os.open(leaf, _OPEN, dir_fd=parent), 'rb') as old:
                                    _copy_attributes(old.fileno(), fd)
                            with suppress(OSError):
                                os.fchown(fd, -1, before[1].st_gid)
                        os.fchmod(fd, stat.S_IMODE(before[1].st_mode) & 0o777 if before else 0o644)
                        os.fsync(fd)
                    self.authorize()
                    _rename(parent, stage, parent, leaf, bool(before))
                    if before:
                        theirs = True  # until it is known to be the old one
                        try:
                            same = self._held(parent, stage)[0] == digest
                        except (ValueError, OSError, TypeError):
                            same = False  # a link, a folder, or a file that cannot be read
                        if not same:
                            _rename(parent, stage, parent, leaf, True)  # another program put it there meanwhile: it stays
                        theirs = False
                        if not same:
                            raise changed
                    done = True
                finally:
                    try:
                        if not theirs and (before or not done):
                            os.unlink(stage, dir_fd=parent)
                        os.fsync(parent)
                        note.unlink(missing_ok=True)
                    except OSError:
                        pass  # the note is still there, for the next write (`_settle`)
                # It is written: a command under way did not do it.
                with suppress(ValueError, OSError):
                    info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                    for photo in self.photos():
                        self._tell(photo, [dict(path=path, stamp=file_stamp(info), when=info.st_ctime_ns)])

    def _held(self, parent, name):
        """(SHA-256, state) of a file of any kind, None when there is none."""
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            return None
        _require(_kind(info, self.identity[0]) == 'file' and info.st_uid == os.geteuid(),
                 f'{name} is a link, has another name elsewhere, or belongs to another user, so Square does not replace it.')
        digest = sha256()
        with open(os.open(name, _OPEN, dir_fd=parent), 'rb') as stream:
            while piece := stream.read(shutil.COPY_BUFSIZE):
                digest.update(piece)
        return digest.hexdigest(), info

    def _unpublish(self, note):
        """What `publish` left beside a file, cut short. Its own copy goes, and so does the version it replaced; a file that
        another program wrote is left there."""
        record = json.loads(note.read_bytes())
        if record['root'] != str(self.root) or record['folder'] != self.folder:
            return
        _require(re.fullmatch(r'\.square-stage-[a-f0-9]{32}', record['stage']))
        with self._parent(record['path']) as (parent, _, _):
            _require(parent is not None)
            held = self._held(parent, record['stage'])
            if held:
                _require(held[1].st_ino == record['made'] or [held[1].st_ino, held[0]] == [record['old'], record['digest']])
                os.unlink(record['stage'], dir_fd=parent)
                os.fsync(parent)
        note.unlink(missing_ok=True)

    @staticmethod
    def _free(parent, name, source=None):
        """Refuse a name that is taken, or that another disk would take for one that is. `source` is the item renamed."""
        _require(parent is not None, 'The folder to put it in does not exist.')
        for found in os.listdir(parent):
            _require(found == source or same_name(found) != same_name(name), f'“{found}” already exists.')

    @contextmanager
    def _placing(self, name):
        """Say what the disk says: once the name is there, nothing that fails afterwards undoes it."""
        done = []
        try:
            yield lambda: done.append(True)
        except FileExistsError:
            if not done:
                raise ValueError(f'“{name}” already exists.') from None
        except (ValueError, OSError):
            if not done:
                raise

    def create(self, path, directory):
        """An empty file, or an empty folder, where there is nothing."""
        _new_name(path, directory)
        name = path.rpartition('/')[2]
        with self._placing(name) as done, self._locked(write=True), self._parent(path, directory=directory) as (parent, name, _):
            self._free(parent, name)
            self.authorize()
            if directory:
                os.mkdir(name, 0o755, dir_fd=parent)
            else:
                with self._aside(path, (b'', 0o644)):
                    os.close(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=parent))
            done()
            os.fsync(parent)

    @contextmanager
    def _item(self, path):
        """An existing file or folder that Square shows: its folder, its name, what it is."""
        with self._parent(path) as (parent, name, _):
            _require(parent is not None, 'This is no longer in the folder.')
            try:
                info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                raise ValueError('This is no longer in the folder.') from None
            kind = _kind(info, self.identity[0])
            _require(kind and name in os.listdir(parent), 'Square does not follow links and handles regular files and folders only.')
            if kind == 'directory':
                _validate([path], True)
                with _directory(parent, name):  # not another repository
                    pass
            yield parent, name, info, kind

    def rename(self, path, to):
        """Another name, or another place in the folder, never over anything. Returns the kind of what was renamed."""
        with self._placing(to.rpartition('/')[2] if isinstance(to, str) else '') as done, self._locked(write=True):
            self._settle()  # while the notes of a save cut short still name the right folder
            with self._item(path) as (parent, name, info, kind):
                _new_name(to, kind == 'directory')
                _require(not to.startswith(path + '/'), 'A folder cannot go inside itself.')
                with self._parent(to, directory=kind == 'directory') as (target, new, _):
                    beside = target is not None and _identity(os.fstat(target)) == _identity(os.fstat(parent))
                    self._free(target, new, name if beside else None)
                    if beside and new == name:
                        return kind
                    self.authorize()
                    event = dict(moved=[path, to], when=info.st_ctime_ns)
                    notes = [self._tell(photo, [event]) for photo in self.photos()]
                    try:
                        _rename(parent, name, target, new, False)
                    except (ValueError, OSError):
                        for note in filter(None, notes):
                            note.unlink(missing_ok=True)
                        raise
                    done()
                    if kind == 'file':  # its new date is the rename's
                        event['stamp'] = file_stamp(os.stat(new, dir_fd=target, follow_symlinks=False))
                        for note in filter(None, notes):
                            with suppress(OSError):
                                _persist(note, _encode([dict(json.loads(note.read_bytes())[0], **event)]))
                    os.fsync(target)
                    os.fsync(parent)
                    self._moved(path, to)
        return kind

    def _moved(self, path, to):
        """Without this note, a change to review shows its file as gone: nothing is lost, and the rename stands."""
        # The Assistant changes nothing in a nested repository.
        if not self.nested and (self.notes('.json') or self.photos()):
            note = dict(operation_id=uuid4().hex, created=self.clock(), root=str(self.root), folder=self.folder,
                        moved=[path, to])
            _persist(self._path(note['operation_id']).with_suffix('.moved'), _encode(note))

    def contents(self, path):
        """What the trash would take: the item itself, and for a folder how much is in it. `hidden` counts what Square
        does not show there, without looking inside."""
        with self._locked(), self._item(path) as (parent, name, info, kind):
            files = hidden = 0
            if kind == 'directory':
                def closed(_):
                    nonlocal hidden
                    hidden += 1
                for _, folders, leaves, fd in os.fwalk(name, dir_fd=parent, onerror=closed):
                    for leaf in leaves:
                        if _protected(leaf) or _kind(os.stat(leaf, dir_fd=fd, follow_symlinks=False), self.identity[0]) != 'file':
                            hidden += 1
                        else:
                            files += 1
                    for folder in list(folders):
                        try:
                            _require(not _protected(folder, True)
                                     and _kind(os.stat(folder, dir_fd=fd, follow_symlinks=False), self.identity[0]) == 'directory')
                            with _directory(fd, folder):
                                pass
                        except (ValueError, OSError):
                            hidden += 1
                            folders.remove(folder)
            return {'identity': list(_identity(info)), 'modified': info.st_mtime_ns, 'size': info.st_size,
                    'kind': 'tree' if kind == 'directory' else 'file', 'files': files, 'hidden': hidden}

    def _settle(self):
        """Clean up after a save that was cut short: the file is whole, old or new, but a copy may lie beside it."""
        for note in self.directory.glob('*.publishing'):
            with suppress(ValueError, OSError, KeyError, TypeError):
                self._unpublish(note)
        for note in self.directory.glob('*.saving'):
            try:
                record = json.loads(note.read_bytes())
                if record['root'] == str(self.root) and record['folder'] == self.folder:
                    self._release(record)
                    note.unlink()
            except (ValueError, OSError, KeyError, TypeError):
                pass  # One that cannot be verified is left alone, and stops nothing.

    def _release(self, record):
        """Remove the second copy a save leaves beside the file. Whether the file holds the text saved. The copy goes
        only if it is that text or what it replaced: what another program wrote meanwhile goes back in its place."""
        if 'pending' not in record:
            return 'current' in record['entries'][next(iter(record['entries']))]
        pending = record['pending']
        path, stage, before, after = (pending[key] for key in ('path', 'stage', 'before', 'after'))
        _require(re.fullmatch(r'\.square-stage-[a-f0-9]{32}', stage))
        with self._parent(path) as (parent, leaf, _):
            _require(parent is not None)
            written = not pending['preparing'] and _matches(_read(parent, leaf)[0], after)
            try:
                info = os.stat(stage, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                return written
            _require(info.st_ino == pending['directory'])
            with _directory(parent, stage) as temporary:
                held = None if pending['preparing'] else _read(temporary, 'image')[0]
                if held and held['digest'] and not _matches(held, after) and not _matches(held, before):
                    _require(written)
                    _rename(temporary, 'image', parent, leaf, True)
                    written = False
                    _require(_matches(_read(temporary, 'image')[0], after))
                try:
                    os.unlink('image', dir_fd=temporary)
                except FileNotFoundError:
                    pass
            os.rmdir(stage, dir_fd=parent)
            os.fsync(parent)
        return written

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
