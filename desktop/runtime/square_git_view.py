# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The commits and branches of the linked folder, for the user's eyes: read only, never for a model.

Git runs as in square_git.py, on a private projection: no program of the repository (hook, fsmonitor, filter, pager,
signature check), no network, and nothing is written in the folder. Its config is never given to Git. Only the few values
that name the upstream of the current branch are copied.

One walk of the history stays open, and its next page goes on where the last one stopped: a history has no maximum
length, and skipping commits costs Git as much as reading them. A branch that moves ends it: the page starts again from
the top. Names and messages are data that anyone may have written: the page shows them as plain text (gitGraph.ts).
"""
from contextlib import ExitStack, suppress
from hashlib import sha256
import os
from pathlib import Path
import re
import select
import stat
import threading
from time import monotonic
import uuid

from mathagent.revisions import rows
from mathagent.tools import decode_text
from square_git import Git, GitError, _blob, _command, _metadata


VERBS = frozenset(('graph', 'commit'))
# Neither is a limit on the history: an answer that stops at one of them carries `next_cursor`.
PAGE = 1000  # commits sent at once
SLICE = 0.5  # seconds of work per answer, so that a walk nobody waits for any more stops by itself

_FIELDS = ('%H', '%P', '%an', '%at', '%D', '%s')
_KINDS = {'refs/heads/': 'branch', 'refs/remotes/': 'remote', 'refs/tags/': 'tag'}
_STATES = {'A': 'added', 'D': 'deleted', 'M': 'modified', 'T': 'modified'}
_NOTES = {
    'none': 'This folder has no Git repository of its own. If it is inside one, link the folder that holds .git to see '
            'its graph.',
    'elsewhere': 'This folder is a Git worktree or a submodule: its history is kept in another folder, which is not '
                 'linked. Link the main folder of the repository to see its graph.',
    'reftable': 'This repository keeps its branches in the reftable format, which Square does not read yet.',
    'alternates': 'This repository borrows commits from another one, outside the linked folder, so its graph cannot be '
                  'read here.',
    'unreadable': 'Git could not read the whole history of this repository.',
    'no_commit': 'This repository has no commit yet.',
    'shallow': 'The history before this commit was not downloaded, so what it changed is unknown.',
    'too_large': 'This version of the file is too large to be compared here.',
    'binary': 'This is not a text file.',
    'kind': 'Square compares regular files only, not links or submodules.',
    'denied': 'This file stays closed in Square. It may hold secrets.',
}


def _text(data):
    return data.decode(errors='replace')


def refs_stamp(root):
    """What every branch, tag and remote, HEAD and the upstream are read from, as a digest of metadata. Nothing is
    opened."""
    git, found = root / '.git', []

    def seen(path, info):
        found.append((path, info.st_ino, info.st_mtime_ns, info.st_size))

    for name in ('HEAD', 'packed-refs', 'shallow', 'config'):
        with suppress(OSError):
            seen(name, os.lstat(git / name))
    folders = [git / 'refs']
    while folders:
        folder = folders.pop()
        with suppress(OSError), os.scandir(folder) as entries:
            for entry in entries:
                with suppress(OSError):  # one that goes away meanwhile is seen as gone
                    if entry.is_dir(follow_symlinks=False):
                        folders.append(entry.path)
                    elif not entry.name.endswith('.lock'):
                        seen(entry.path, entry.stat(follow_symlinks=False))
    return sha256(repr(sorted(found)).encode()).hexdigest()


def _closed(root):
    """Why the history of this folder cannot be read from the folder alone, or None."""
    try:
        info = os.lstat(root / '.git')
    except FileNotFoundError:
        return 'none'
    if stat.S_ISREG(info.st_mode):
        return 'elsewhere'
    return 'reftable' if os.path.lexists(root / '.git/reftable') else None


def _settings(root, repo, branch):
    """Copy to the private config what names the upstream of this branch, and the format of the object names. Git parses
    the text of the config on its standard input, where it follows no include and runs nothing."""
    data = _metadata(root, '.git/config')
    if not data:
        return
    pairs = []
    for record in _command(repo, root, 'config', '--file', '-', '--no-includes', '--null', '--list', data=data).split(b'\0'):
        key, given, value = record.decode(errors='surrogateescape').partition('\n')
        if given:
            pairs.append((key, value))
    last, kept = dict(pairs), []
    if last.get('extensions.objectformat') == 'sha256':
        kept += [('core.repositoryformatversion', '1'), ('extensions.objectformat', 'sha256')]
    if branch:
        remote = last.get(f'branch.{branch}.remote')
        wanted = {f'branch.{branch}.remote', f'branch.{branch}.merge', f'remote.{remote}.fetch'}
        kept += [(key, value) for key, value in pairs if key in wanted]
    for key, value in kept:
        _command(repo, root, 'config', '--file', str(repo / 'config'), '--add', key, value)


def _projection(run):
    """Where the projection is: the folder Git was told to read."""
    return Path(run('rev-parse', '--absolute-git-dir').decode(errors='surrogateescape').removesuffix('\n'))


def _labels(value):
    """The branches, remotes and tags on a commit. No name holds a space, so ', ' only separates."""
    found = []
    for name in _text(value).split(', '):
        name = name.removeprefix('HEAD -> ').removeprefix('tag: ')
        for prefix, kind in _KINDS.items():
            # A remote's own HEAD only repeats the name of its main branch.
            if name.startswith(prefix) and not (kind == 'remote' and name.endswith('/HEAD')):
                found.append({'name': name.removeprefix(prefix), 'kind': kind})
    return found


def _time(value):
    try:
        return int(value)
    except ValueError:
        return None  # a damaged date: the commit is shown without one


class _Walk:
    """The history being read: one Git process, stopped by the pipe when nobody reads."""

    def __init__(self, git, owner):
        self.owner, self.git, self.token = owner, git, None
        self.stamp = refs_stamp(git.root)  # first: what changes meanwhile is seen next time
        self.buffer, self.fields, self.any = b'', [], False
        self.held = ExitStack()
        try:
            run = self.held.enter_context(git._open())
            self.facts = self._head(run)
            self.process = run('log', '--date-order', '--decorate=full', '-z', '--format=' + '%x00'.join(_FIELDS),
                               *(['HEAD'] if self.facts['head'] else []), '--branches', '--tags', '--remotes', '--',
                               stream=True)
            self.held.callback(self._stop)
        except BaseException:
            self.close()
            raise

    def _stop(self):
        self.process.kill()
        self.process.stdin.close()
        self.process.stdout.close()
        self.process.wait()

    def close(self):
        # The projection checks at the end that the repository did not move. Here each page has compared the refs.
        with suppress(ValueError, OSError):
            self.held.close()

    def _head(self, run):
        root, repo = self.git.root, _projection(run)
        name = (repo / 'HEAD').read_bytes().decode(errors='surrogateescape').strip()
        ref = name.removeprefix('ref: ').strip() if name.startswith('ref: ') else ''
        branch = ref.removeprefix('refs/heads/')
        with suppress(GitError):  # without it, the graph has no upstream, or Git says below what it cannot read
            _settings(root, repo, branch)
        head = None
        with suppress(GitError):  # a branch without a commit
            head = run('rev-parse', '--verify', '--quiet', 'HEAD').decode().strip()
        facts = {'head': head, 'branch': branch.encode(errors='surrogateescape').decode(errors='replace'),
                 'detached': not ref, 'shallow': (repo / 'shallow').exists(), 'upstream': None}
        if ref:
            upstream, _, track = _text(run('for-each-ref', '--format=%(upstream)%00%(upstream:track,nobracket)',
                                           ref)).strip('\n').partition('\0')
            if upstream:
                counts = dict(re.findall(r'(ahead|behind) (\d+)', track))
                facts['upstream'] = {'name': re.sub('^refs/(remotes|heads)/', '', upstream), 'gone': track == 'gone',
                                     'ahead': int(counts.get('ahead', 0)), 'behind': int(counts.get('behind', 0))}
        return facts

    def page(self, wanted):
        """The next commits, and whether the history ends there."""
        found, end = [], monotonic() + SLICE
        output = self.process.stdout.fileno()
        while True:
            while len(self.fields) >= len(_FIELDS):
                if len(found) == PAGE:
                    return found, False
                oid, parents, author, time, refs, subject = self.fields[:len(_FIELDS)]
                del self.fields[:len(_FIELDS)]
                found.append({'id': oid.decode(), 'parents': parents.decode().split(), 'author': _text(author),
                              'time': _time(time), 'refs': _labels(refs), 'subject': _text(subject)})
            if not wanted():
                raise ValueError('A newer reading replaced this one.')
            left = end - monotonic()
            if left <= 0 or not select.select([output], [], [], left)[0]:
                return found, False
            data = os.read(output, 1 << 16)
            if not data:
                # Never take a reading that broke off for the whole history.
                if self.process.wait() or self.buffer or self.fields:
                    raise GitError('unavailable', _NOTES['unreadable'])
                return found, True
            *whole, self.buffer = (self.buffer + data).split(b'\0')
            self.fields += whole


class History:
    def __init__(self):
        self.lock = threading.Lock()  # held to look at `walk`, never while reading
        self.walk = None  # one at most: a new one takes the place of the last

    def clear(self, chat=None):
        with self.lock:
            if self.walk is None or chat is not None and self.walk.owner[0] != chat:
                return
            walk, self.walk = self.walk, None
        self._drop(walk)

    @staticmethod
    def _drop(walk):
        if walk is not None and walk.token is not None:  # otherwise a page is being read, which closes it
            walk.close()

    def answer(self, chat, scope, request, journal, allows):
        """`allows`: the files the user may look at. `journal` supplies the root, its identity and the authorization."""
        for key in ('text', 'path', 'cursor'):
            if not isinstance(request.get(key), (str, type(None))):
                raise ValueError('Invalid folder request.')
        git = Git(journal.root, allows, journal.authorize, identity=journal.identity, page_size=1, read_working=None)
        git.check()
        if request['verb'] == 'graph':
            text = request.get('text')
            if text == 'close':
                self.clear()  # the page shows one graph at a time, and may be on another conversation by now
                return {}
            if text == 'refs':
                return {'refs': refs_stamp(journal.root)}
            return self._graph(git, (chat, scope['binding']), request.get('cursor'))
        with git._open() as run:
            return self._commit(run, git, request.get('text') or '', request.get('path'))

    def _graph(self, git, owner, cursor):
        if cursor:
            with self.lock:
                walk = self.walk
                if walk is None or walk.token != cursor or walk.owner != owner:
                    return {'state': 'moved'}  # replaced, or closed with its folder: start again
                walk.token = None  # one page at a time
        else:
            closed = _closed(git.root)
            if closed:
                return {'state': 'none' if closed == 'none' else 'unsupported', 'note': _NOTES[closed], 'commits': [],
                        'next_cursor': None, 'refs': refs_stamp(git.root)}
            before = refs_stamp(git.root)
            try:
                walk = _Walk(git, owner)
            except GitError as error:
                return self._unreadable(git, error, before)
            with self.lock:
                last, self.walk = self.walk, walk
            self._drop(last)
        over, moved = True, False
        try:
            if cursor and refs_stamp(git.root) != walk.stamp:
                moved = True
                return {'state': 'moved'}
            commits, over = walk.page(lambda: self.walk is walk)
            walk.any = walk.any or bool(commits)
        except GitError as error:
            if refs_stamp(git.root) != walk.stamp:
                return {'state': 'moved'}
            return self._unreadable(git, error, walk.stamp)
        finally:
            following = None if over or moved else uuid.uuid4().hex
            with self.lock:
                current = self.walk is walk
                if current:
                    walk.token = following
                    if following is None:
                        self.walk = None
            if not current or following is None:
                walk.close()
        empty = over and not walk.any
        return {'state': 'no_commit' if empty else 'ready', 'note': _NOTES['no_commit'] if empty else '',
                'commits': commits, 'next_cursor': following, 'refs': walk.stamp, **({} if cursor else walk.facts)}

    @staticmethod
    def _unreadable(git, error, stamp):
        if error.code == 'stale':
            raise error
        borrowed = os.path.lexists(git.root / '.git/objects/info/alternates')
        return {'state': 'unavailable', 'note': _NOTES['alternates'] if borrowed else str(error), 'commits': [],
                'next_cursor': None, 'refs': stamp}

    def _commit(self, run, git, oid, path):
        if not re.fullmatch('[0-9a-f]{40}([0-9a-f]{24})?', oid):  # the name of a commit, never an option or a range
            raise ValueError('Select a commit again.')
        with suppress(GitError):  # said by the reading below, when it matters
            _settings(git.root, _projection(run), '')
        formats = ('%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%D', '%B')
        fields = run('log', '--no-walk', '--decorate=full', '--format=' + '%x00'.join(formats), oid, '--').split(b'\0')
        name, parents, author, email, time, committer, committer_email, committed, refs, message = fields
        parents = parents.decode().split()
        shallow = _metadata(git.root, '.git/shallow') or b''
        cut = name.strip() in shallow.split()
        # A merge is compared with its first parent: what it brought to the branch it was made on.
        sides = [parents[0], oid] if parents else ['--root', oid]
        raw = b'' if cut else run('diff-tree', '-r', '-z', '--raw', '--no-commit-id', '--no-renames', '--no-ext-diff',
                                  '--no-textconv', '--full-index', *sides, '--', *([path] if path else []))
        parts, changes, hidden = iter(raw.split(b'\0')), [], 0
        for head in parts:
            if not head:
                continue
            before, after, old, new, state = head.decode().removeprefix(':').split()
            changed = next(parts).decode(errors='surrogateescape')
            if not git.allows(changed):
                hidden += 1
                continue
            modes = {before, after} - {'000000'}
            kind = 'file' if modes <= {'100644', '100755'} else 'submodule' if '160000' in modes else 'link'
            changes.append((changed, _STATES.get(state[0], 'modified'), kind, old, new))
        if path:
            return self._file(run, git, path, changes)
        return {'id': name.decode().strip(), 'parents': parents, 'author': _text(author), 'email': _text(email),
                'time': _time(time), 'committer': _text(committer), 'committer_email': _text(committer_email),
                'committed': _time(committed), 'refs': _labels(refs), 'message': _text(message).strip('\n'),
                'files': [{'path': p, 'state': state, 'kind': kind} for p, state, kind, *_ in changes],
                'hidden': hidden, 'note': _NOTES['shallow'] if cut else ''}

    @staticmethod
    def _file(run, git, path, changes):
        """What the commit changed in one file, as the rows the other comparisons show."""
        def refused(code):
            return {'path': path, 'refused': code, 'note': _NOTES[code]}

        if not git.allows(path):
            return refused('denied')
        found = next((change for change in changes if change[0] == path), None)
        if found is None:
            raise ValueError('This commit did not change this file.')
        if found[2] != 'file':
            return refused('kind')
        texts = []
        for oid in found[3:]:
            if not oid.strip('0'):
                texts.append('')
                continue
            try:
                data = _blob(run, oid)
            except GitError as error:
                if error.code != 'too_large':
                    raise
                return refused('too_large')
            try:
                text, _ = decode_text(data, path.rpartition('/')[2])
            except (ValueError, LookupError):
                return refused('binary')
            texts.append(text.replace('\r\n', '\n').replace('\r', '\n'))
        shown, truncated = rows(*texts)
        return {'path': path, 'rows': shown, 'truncated': truncated}
