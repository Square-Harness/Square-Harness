# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The state of the linked folder in Git, for the user's own eyes: what is staged, what is not, and each difference.

The user's Git gives it, with their settings, filters and submodules. The native part runs it (commands/git.rs), once
the user turned Git on for this folder. Before that, `square_git.py` gives the names alone, and no program of the
repository runs. Nothing here reaches a model: the page asks through `squareFolder`, and no tool leads here.

`digest` names what a row shows: the entries of Git and the very version of the file (its inode, size and dates).
`square_git_write.py` changes only what still has the digest that the user saw.
"""
from base64 import b64decode
from contextlib import contextmanager, suppress
from hashlib import sha1, sha256
import json
import os
import stat
import sys
from time import sleep
import uuid

from mathagent.tools import MAX_BYTES, decode_text
from square_files import _secret, same_name
from square_folder import refusal
from square_git import Git, GitError


VERBS = frozenset(('git_status', 'git_diff'))
SNIFF = 8000  # Git looks for a NUL in as many bytes to tell a binary file

_ELSEWHERE = {'submodule': 'This is a submodule. Use Git in a terminal to change it here.',
              'repository': 'This is another repository. Link it to work on it.'}
_SECRET = 'This file may hold secrets, so Square does not show what it holds.'
_NAME = 'The name of this file is not valid text. Use Git in a terminal for it.'


def native(client, chat, action, submission, key=None):
    """One operation of the native part. It can last as long as a hook does, and the connection stays free meanwhile."""
    key, pause = key or uuid.uuid4().hex, .002
    reply = client.request(chat=chat, action=action, model='', id=key, submission=submission)
    while 'answer' not in reply:
        sleep(pause)
        pause = min(pause * 1.5, .1)
        reply = client.request(chat=chat, action='git_poll', model='', id=key)
    return reply['answer']


def _digest(*shown):
    return sha256(json.dumps(shown).encode()).hexdigest()


def _version(info):
    """What the native part compares before it lets Git read the file. A folder there means that the file is gone."""
    return None if info is None or stat.S_ISDIR(info.st_mode) else {'identity': [info.st_dev, info.st_ino], 'mode': info.st_mode, 'size': info.st_size,
            'modified': info.st_mtime_ns, 'changed': info.st_ctime_ns}


def _marked(data):
    """Whether Git's marks of a conflict are still in the text."""
    return any(line.startswith((b'<<<<<<< ', b'>>>>>>> ')) for line in data.splitlines())


def _name(raw):
    return raw.decode(errors='surrogateescape')


def _entry(mode, oid):
    return None if mode == '000000' else [mode, oid]


@contextmanager
def _parent(root, path):
    """The folder that holds an item, reached without following any link, and its name there."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(root, flags)
    try:
        *folders, leaf = path.split('/')
        for name in folders:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, leaf
    finally:
        os.close(fd)


def _seen(root, path):
    try:
        with _parent(root, path) as (folder, leaf):
            return os.stat(leaf, dir_fd=folder, follow_symlinks=False)
    except (OSError, ValueError):
        return None


def _bytes(root, path, limit):
    """The start of a regular file, or where a link leads, and the version it was read at."""
    with _parent(root, path) as (folder, leaf):
        info = os.stat(leaf, dir_fd=folder, follow_symlinks=False)
        if stat.S_ISLNK(info.st_mode):
            return os.fsencode(os.readlink(leaf, dir_fd=folder)), info
        fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=folder)
        with os.fdopen(fd, 'rb') as stream:
            before = os.fstat(fd)
            data = stream.read(limit) if stat.S_ISREG(before.st_mode) else b''
            if _version(os.fstat(fd)) != _version(before):
                raise ValueError('The file changed while it was read. Try again.')
            return data, before


def _rows(raw):
    """Git's own list (`status --porcelain=v2 -z`): the head of it, then one record for each path."""
    head, records, fields = {}, [], iter(raw.split(b'\0'))
    for field in fields:
        if field.startswith(b'# '):
            key, _, value = _name(field[2:]).partition(' ')
            head[key] = value
        elif field.startswith(b'? '):
            records.append({'xy': '??', 'path': _name(field[2:])})
        elif field.startswith((b'1 ', b'2 ')):
            moved = field.startswith(b'2 ')
            parts = field.split(b' ', 9 if moved else 8)
            _, xy, _, before, index, working, old, new = (part.decode() for part in parts[:8])
            records.append({'xy': xy, 'path': _name(parts[-1]), 'head': _entry(before, old), 'index': _entry(index, new),
                            'working': working, 'oid': new, 'was': _name(next(fields)) if moved else None})
        elif field.startswith(b'u '):
            parts = field.split(b' ', 10)
            records.append({'xy': 'UU', 'path': _name(parts[-1]), 'ours': _entry(parts[4].decode(), parts[8].decode())})
    return head, records


class Status:
    """One conversation's folder. `drafts`: its files with text that is not saved, by place (square_changes.py)."""

    def __init__(self, client, chat, scope, journal, drafts):
        self.client, self.chat, self.scope, self.journal = client, chat, scope, journal
        self.drafts = drafts
        self.facts = {}  # (side, path) to what the native part needs to check that row again

    def _native(self, reading):
        # The folder is named: this conversation may be linked to another one by now.
        return native(self.client, self.chat, 'git_read', dict(reading, folder=self.scope['revision']))

    def read(self):
        """`git_status`. The rows carry what the page shows, `facts` what a write needs."""
        self.facts = {}
        found = self._native({'what': 'status'})
        result = {'folder': self.scope['revision'], 'state': found['state'], 'note': found.get('note'), 'repo': None,
                  'index': '', 'staged': [], 'changes': [], 'conflicts': [], 'outside': [], 'problems': [],
                  'running': found.get('running'), 'drafts': sorted(self.drafts.values())}
        if found['state'] in ('none', 'unavailable'):
            return result
        # What Git reads outside the linked folder, for the question. The Assistant is given none of it.
        result['elsewhere'] = found['elsewhere']
        self.top, self.prefix = found['top'], found['prefix']
        if found['state'] == 'ready':
            head = self._ready(found, result)
        else:
            result['changed'] = found['changed']  # it was on, for other hooks or settings than those of now
            head = self._isolated(found, result)
        branch, oid = head.get('branch.head'), head.get('branch.oid')
        detached = branch == '(detached)'
        if detached:  # a rebase follows a branch all the same
            branch = (found['rebased'] or '').removeprefix('refs/heads/') or None
        ahead, _, behind = head.get('branch.ab', '+0 -0').partition(' ')
        result['repo'] = {'branch': branch, 'head': None if oid == '(initial)' else oid, 'detached': detached,
                          'upstream': head.get('branch.upstream'), 'ahead': int(ahead), 'behind': -int(behind),
                          'operation': found['operation'], 'message': found.get('message') or None,
                          'locked': None if found['locked'] is None else {'since': found['locked']}}
        return result

    def _isolated(self, found, result):
        """Before the user turned Git on: the names, without any program or setting of the repository."""
        if self.prefix or not os.path.isdir(os.path.join(self.top, '.git')):
            result['problems'].append({'path': None, 'note': 'The changes of this folder show once Git is turned on.'})
            return {}
        git = Git(self.journal.root, self.journal.files.allows, self.journal.authorize, identity=self.journal.identity,
                  page_size=sys.maxsize, read_working=self.journal.files.read)
        try:
            state = git.status()
        except GitError as error:
            result['problems'].append({'path': None, 'note': str(error)})
            return {}
        for item in state['items']:
            # What the page compares to read the texts again. It allows nothing: a write starts with other names.
            shown = _digest('untrusted', item['path'], *(_version(_seen(self.top, path)) for path in ('.git/index', item['path'])))
            row = lambda letter: self._row(item['path'], letter, 'text', shown, reason='Turn on Git for this folder first.')
            if item['conflicted']:
                result['conflicts'].append(row('C'))
                continue
            if item['staged']:
                result['staged'].append(row(item['staged']))
            if item['unstaged'] or item['untracked']:
                result['changes'].append(row('U' if item['untracked'] else item['unstaged']))
        if 'excluded' in state['coverage']['reasons']:
            result['problems'].append({'path': None, 'note': 'Some files show once Git is turned on.'})
        branch = state['branch'] or ('(detached)' if state['detached'] else None)
        return {'branch.head': branch, 'branch.oid': state['head'] or '(initial)'}

    def _row(self, path, status, kind, digest, *, was=None, stage=False, unstage=False, discard=False, marks=False, reason=None):
        return {'path': path, 'was': was, 'status': status, 'kind': kind, 'digest': digest, 'can_stage': stage,
                'can_unstage': unstage, 'can_discard': discard, 'marks': marks, 'reason': reason, 'draft': self.unsaved(path),
                'secret': self._hidden(path)}

    @staticmethod
    def _hidden(path):
        # An odd character in a name is no secret here.
        return _secret(''.join(c if c.isprintable() else '_' for c in path))

    def _here(self, path):
        return os.path.relpath(path, self.prefix or '.') if not path.startswith(self.prefix) else path[len(self.prefix):]

    def _ready(self, found, result):
        head, records = _rows(b64decode(found['status']))
        result['index'] = found['index']
        binary = set()
        for line in b64decode(found['sizes']).split(b'\0'):
            added, _, rest = line.partition(b'\t')
            if added == b'-':
                binary.add(_name(rest.partition(b'\t')[2]))
        for record in records:
            path = record['path']
            shown = self._here(path)
            try:
                path.encode()
                (record.get('was') or '').encode()
            except UnicodeEncodeError:
                shown = shown.encode(errors='surrogateescape').decode(errors='replace')
                staged, changed = record['xy']
                side = 'conflicts' if staged == 'U' else 'staged' if staged not in '.?' else 'changes'
                letter = {'conflicts': 'C', 'staged': staged, 'changes': changed.replace('?', 'U')}[side]
                result[side].append(self._row(shown, letter, 'text', '', reason=_NAME))
                continue
            if record['xy'] == 'UU':
                info = _seen(self.top, path)
                digest = _digest('conflict', path, record['ours'], _version(info))
                kind, marks = self._kind(path, info, record['ours']), False
                # Staging the file, or its absence, is what resolves it.
                self.facts['changes', shown] = {'path': path, 'index': record['ours'], 'info': info, 'entries': [
                    {'path': path, 'index': record['ours'], 'head': None, 'file': _version(info)}]}
                if kind == 'text' and info is not None:
                    with suppress(OSError, ValueError):
                        marks = _marked(_bytes(self.top, path, MAX_BYTES)[0])
                result['conflicts'].append(self._row(shown, 'C', kind, digest, stage=kind not in _ELSEWHERE, marks=marks,
                                                     reason=_ELSEWHERE.get(kind)))
                continue
            if record['xy'][0] not in '.?':
                result['staged'].append(self._staged(record, shown, path in binary))
            if record['xy'][1] != '.':
                result['changes'].append(self._changed(record, shown))
        self._outside(b64decode(found['outside']), result)
        return head

    def _staged(self, record, shown, binary):
        path, was, entry = record['path'], record.get('was'), record['index'] or record['head']
        if record['xy'][0] not in 'RC':
            was = None
        kind = 'submodule' if entry[0] == '160000' else 'link' if entry[0] == '120000' else 'binary' if binary else 'text'
        entries = [{'path': path, 'index': record['index'], 'head': None if was else record['head'], 'file': None}]
        if was and record['xy'][0] == 'R':
            entries.append({'path': was, 'index': None, 'head': record['head'], 'file': None})
        self.facts['staged', shown] = {'path': path, 'index': record['index'], 'head': record['head'], 'entries': entries}
        return self._row(shown, record['xy'][0], kind, _digest('staged', path, was, record['head'], record['index']),
                         was=was and self._here(was), unstage=True, reason=_SECRET if self._hidden(shown) else None)

    def _changed(self, record, shown):
        letter, index = record['xy'][1], record.get('index')
        path = record['path']
        if letter == '?':
            letter = 'U'
        if path.endswith('/'):  # a folder that Git does not look into
            return self._row(shown.rstrip('/'), letter, 'repository', _digest(path), reason=_ELSEWHERE['repository'])
        info = _seen(self.top, path)
        kind = self._kind(path, info, index)
        was = record.get('was') if letter == 'R' else None
        kept = index
        if letter == 'A':  # announced with `git add -N`: an empty entry, which Git's status leaves out
            kept = [record['working'], (sha256 if len(record['oid']) == 64 else sha1)(b'blob 0\0').hexdigest()]
        entries = [{'path': path, 'index': kept, 'head': None, 'file': _version(info)}]
        if was:  # a new name announced with `git add -N`
            gone = _seen(self.top, was)
            entries.append({'path': was, 'index': index, 'head': None, 'file': _version(gone)})
        self.facts['changes', shown] = {'path': path, 'index': index, 'info': info, 'entries': entries}
        why = _ELSEWHERE.get(kind) or (_SECRET if self._hidden(shown) else None)
        return self._row(shown, letter, kind, _digest('changes', path, was, index, _version(info)),
                         was=was and self._here(was), stage=kind not in _ELSEWHERE,
                         discard=letter in 'MDTU' and kind in ('text', 'binary', 'large'), reason=why)

    def _kind(self, path, info, entry):
        if entry and entry[0] == '160000':
            return 'submodule'
        if info is None or stat.S_ISDIR(info.st_mode):
            return 'link' if entry and entry[0] == '120000' else 'text'
        if stat.S_ISLNK(info.st_mode):
            return 'link'
        if info.st_size > MAX_BYTES:
            return 'large'
        with suppress(OSError, ValueError):
            if b'\0' in _bytes(self.top, path, SNIFF)[0]:
                return 'binary'
        return 'text'

    def _outside(self, raw, result):
        """Staged, but not in the linked folder: a commit takes these too. Only their names are shown."""
        fields = iter(raw.split(b'\0'))
        for field in fields:
            if not field.startswith(b':'):
                continue
            before, after, old, new, letter = field[1:].decode().split()
            path = _name(next(fields))
            if path.startswith(self.prefix):
                continue
            shown = self._here(path)
            head, index = _entry(before, old), _entry(after, new)
            try:
                path.encode()
            except UnicodeEncodeError:
                shown = shown.encode(errors='surrogateescape').decode(errors='replace')
                result['outside'].append(self._row(shown, letter[0], 'text', '', reason=_NAME))
                continue
            conflict = letter[0] == 'U'
            if not conflict:
                self.facts['staged', shown] = {'path': path, 'index': index, 'head': head, 'outside': True, 'entries': [
                    {'path': path, 'index': index, 'head': head, 'file': None}]}
            result['outside'].append(self._row(
                shown, 'C' if conflict else letter[0], 'text', _digest('staged', path, None, head, index),
                unstage=not conflict, reason='This file is outside the linked folder.'))

    def diff(self, path, side):
        """`git_diff`: the two texts of one row. The left one of `changes` is written as Git would write the file."""
        if side not in ('staged', 'changes') or not isinstance(path, str):
            raise ValueError('Choose a file of the list.')
        status = self.read()
        if status['state'] != 'ready':
            return self._isolated_diff(path, side, status)
        fact = self.facts.get((side, path))
        rows = status['staged'] if side == 'staged' else status['changes'] + status['conflicts']
        row = next((row for row in rows if row['path'] == path), None)
        answer = {'path': path, 'side': side, 'digest': row['digest'] if row else '', 'before': None, 'after': None, 'note': None}
        if row is None or fact is None:
            return dict(answer, note=row['reason'] if row else 'This file has no such change any more.')
        if row['kind'] in _ELSEWHERE:
            return dict(answer, note=_ELSEWHERE[row['kind']])
        if row['secret']:
            return dict(answer, note=_SECRET)
        try:
            if side == 'staged':
                before, after = self._blob(fact['head']), self._blob(fact['index'])
            else:
                before, after = self._blob(fact['index'], fact['path']), None
                if fact['info'] is not None and not stat.S_ISDIR(fact['info'].st_mode):
                    after, info = _bytes(self.top, fact['path'], MAX_BYTES + 1)
                    if _version(info) != _version(fact['info']):
                        raise ValueError('The file changed while it was read. Try again.')
                    if len(after) > MAX_BYTES:
                        raise _Unshown('too_large')
            for name, data in (('before', before), ('after', after)):
                if data is not None:
                    answer[name] = _text(data, path)
        except _Unshown as why:
            return dict(answer, before=None, after=None, note=refusal(path, str(why))['note'])
        except OSError:
            return dict(answer, note=refusal(path, 'unavailable')['note'])
        if row['kind'] == 'link':
            answer['note'] = 'This is a link. The text is where it leads.'
        return answer

    def _blob(self, entry, path=None, exact=False):
        if entry is None:
            return None
        found = self._native({'what': 'blob', 'oid': entry[1], 'limit': MAX_BYTES, 'path': path if entry[0] != '120000' else None,
                              'exact': exact})
        if found.get('large'):
            raise _Unshown('too_large')
        return b64decode(found['data'])

    def unsaved(self, path):
        return same_name(self.scope['root'] + '/' + path) in self.drafts

    def replaced(self, path):
        """The text on the disk and the one of the index as Git would write it, each with its permissions, when a discard
        can be undone from here: two UTF-8 texts of the same kind of file. Otherwise None."""
        fact, info = self.facts['changes', path], self.facts['changes', path]['info']
        if not fact['index'] or info is None or not stat.S_ISREG(info.st_mode) or not fact['index'][0].startswith('100') or \
                bool(info.st_mode & 0o100) != (fact['index'][0] == '100755') or info.st_size > MAX_BYTES:
            return None
        try:
            before, seen = _bytes(self.top, fact['path'], MAX_BYTES + 1)
            after = self._blob(fact['index'], fact['path'], exact=True)
        except (_Unshown, OSError, ValueError):
            return None  # the native part says why, if it cannot do it either
        mode = stat.S_IMODE(info.st_mode)
        return ((before, mode), (after, mode)) if _version(seen) == _version(info) else None

    def _isolated_diff(self, path, side, status):
        answer = {'path': path, 'side': side, 'digest': '', 'before': None, 'after': None, 'note': None}
        rows = status['staged'] if side == 'staged' else status['changes'] + status['conflicts']
        row = next((row for row in rows if row['path'] == path), None)
        if status['state'] != 'untrusted' or row is None:
            return dict(answer, note=status['note'] or 'This file has no such change any more.')
        answer['digest'] = row['digest']
        git = Git(self.journal.root, self.journal.files.allows, self.journal.authorize, identity=self.journal.identity,
                  page_size=1, read_working=self.journal.files.read)
        for name, view in zip(('before', 'after'), ('HEAD', 'index') if side == 'staged' else ('index', 'working')):
            try:
                answer[name] = _text(git.file(view, path), path)
            except _Unshown as why:
                return dict(answer, before=None, after=None, note=refusal(path, str(why))['note'])
            except ValueError as error:  # GitError and FilesError are
                # HEAD does not exist before the first commit.
                if getattr(error, 'code', None) != 'missing' and not (view == 'HEAD' and status['repo']['head'] is None):
                    return dict(answer, before=None, after=None, note=str(error))
        return answer


class _Unshown(Exception):
    pass


def _text(data, path):
    if len(data) > MAX_BYTES:
        raise _Unshown('too_large')
    try:
        return decode_text(data, path.rpartition('/')[2])[0]
    except (ValueError, LookupError):
        raise _Unshown('binary' if b'\0' in data else 'encoding') from None
