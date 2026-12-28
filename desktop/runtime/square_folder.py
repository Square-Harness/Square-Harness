# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What the page itself may do in the linked folder: read it, save the text the user typed in one of its files, and
create, rename or send to the trash one file or folder.

The page asks for a reading through `squareFolder` in command_bridge.js, which signs these verbs and no other. The rest
needs a real click or key of the user, which `squareFolderSave` and `squareFolderAct` turn into signed requests. Nothing
is deleted here: the native part asks the user, then moves the item to the system trash (trash.rs). The same
exclusions as everywhere apply (square_files.py). A file that stays closed is an answer that says why, not a failure.

Another repository inside the linked folder is not linked: the user sees it and changes its files here, and nothing else
in Square opens it (`shown`, `changing`). The searches do not look in it.
"""
from base64 import b64encode
import codecs
from contextlib import suppress
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import threading
from time import monotonic, time_ns
from unicodedata import normalize
import uuid

from mathagent import notes, quotes
from mathagent.gui.store import VIEW_RAW_BYTES, view_kind
from mathagent.images import _SUFFIXES
from mathagent.revisions import rows
from mathagent.source_views.contracts import Selection, Target
from mathagent.tools import MAX_BYTES, READ_GROUPS, decode_text
from square_files import Files, FilesError, _kind, _protected, _version, generated, same_name
from square_git import Git, GitError
from square_journal import Changed, Journal
import square_git_view
import square_latex


VERBS = frozenset(('browse', 'read', 'raw', 'find', 'search', 'compare', 'differ', 'drafts', 'stamp', 'tex_names', 'quote'))
VERBS |= square_git_view.VERBS  # the commits and branches: square_git_view.py
VERBS |= square_latex.VERBS  # a LaTeX source and its PDF: square_latex.py
ACTS = frozenset(('save', 'create', 'rename', 'trash', 'compile'))

# Neither is a limit on what can be found: an answer that stops at one of them carries `next_cursor`.
PAGE = 200  # results sent at once
SLICE = 0.5  # seconds of work per answer, so that a search nobody waits for any more stops by itself
_VERSIONS = ('changes:before', 'staged:before', 'staged:after')
_OVERTAKEN = 'A newer search replaced this one.'
AROUND = 200  # characters shown on each side of a match. `clipped` says when the line has more.

_WHY = {
    'denied': 'This file stays closed in Square. It may hold secrets, or it is one of Git’s own files or in '
              'another repository.',
    'missing': 'This file is no longer in the folder.',
    'unsupported': 'Square does not follow links and opens regular files only.',
    'unavailable': 'This file could not be read. Check its permissions.',
    'binary': 'This is not a text file.',
    'not_shown': 'Only images and PDF files can be shown this way.',
    'rules': 'The .gitignore file here is a link or could not be read, so Square cannot tell what to leave out.',
    'encoding': 'The text encoding of this file could not be determined.',
}
# What a file reports for itself. Anything else (a replaced folder, a revoked permission) ends the request.
OF_FILE = frozenset(('denied', 'missing', 'unsupported', 'unavailable', 'too_large'))


def refusal(path, code, limit=MAX_BYTES):
    note = _WHY.get(code) or f'Files up to {limit // (1024 * 1024)} MiB can be opened here.'
    return {'path': path, 'refused': code, 'note': note}


def shown(journal):
    """The files the user may look at: those of the journal, build output and dependencies, which it never changes, and
    those of the repositories inside, which it changes through `changing`."""
    return Files(journal.root, Selection('local', (Target('', 'tree'),)), journal.authorize, lambda paths: set(),
                 identity=journal.identity, output=True)


def within(journal, path):
    """The journal of the repository that holds this item, the path for it, and that repository, '' for the linked folder.
    A repository inside it has a journal of its own, with the same checks from its own root, and the lock that a
    conversation linked to it takes."""
    found = shown(journal).repository(path)
    if found is None:
        return journal, path, ''
    repository, identity = found
    return Journal(journal.directory, journal.root / repository, identity, journal.authorize,
                   folder=journal.folder, nested=True), path[len(repository) + 1:], repository


def changing(journal, path):
    """The same, for an item that the user changes. What cannot be reached is left to the journal of the linked folder,
    which opens no other repository and says why."""
    try:
        if not _protected(path):  # `path` as a whole: a repository can be among the dependencies
            return within(journal, path)
    except FilesError as error:
        if error.code not in OF_FILE:
            raise
    return journal, path, ''


def _seen(root, path):
    try:
        info = os.lstat(root / path)
    except (OSError, ValueError):
        return None
    return info.st_ino, info.st_mtime_ns, info.st_size


def stamp(files, directory):
    """What the tree shows of one folder, and the state of the files in it, as two digests of metadata: nothing is opened.
    The first holds the ignore rules too, which decide what is grey."""
    names, contents = sha256(), sha256()
    above = [directory[:i] for i, c in enumerate(directory) if c == '/'] + [directory] if directory else []
    for rules in ('.git/info/exclude', '.gitignore', *(path + '/.gitignore' for path in above)):
        names.update(repr(_seen(files.root, rules)).encode())
    try:
        with files._open(directory, directory=True) as fd:
            for name in sorted(os.listdir(fd)):
                try:
                    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except OSError:
                    continue
                kind = _kind(info, files.identity[0])
                names.update(repr((name, kind)).encode())
                if kind == 'file':  # a folder's own date only says that something changed deeper, which is not shown
                    contents.update(repr((name, _version(info))).encode())
    except FilesError as error:
        if not directory and error.code != 'stale' or error.code == 'revoked':
            raise
        return [error.code, error.code]
    return [names.hexdigest(), contents.hexdigest()]


def git_stamp(root):
    return sha256(repr([_seen(root, '.git/' + name) for name in ('HEAD', 'index', 'logs/HEAD')]).encode()).hexdigest()


def _text(request, key):
    value = request.get(key, '')
    if not isinstance(value, str):
        raise FilesError('invalid')
    return value


def _date(ns):
    try:
        return datetime.fromtimestamp(ns / 1e9, timezone.utc).isoformat()
    except (OSError, OverflowError, ValueError):
        return ''  # A date no calendar holds. The file opens all the same.


def _sha(data):
    return sha256(data).hexdigest()


def _breaks(text):
    kinds = {'\r\n': 'crlf', '\r': 'cr', '\n': 'lf'}
    found = {kinds[m] for m in set(re.findall(r'\r\n?|\n', text))}
    return found.pop() if len(found) == 1 else 'mixed' if found else None


def _units(text):
    """Length in UTF-16 units, those of a position in the editor."""
    return len(text) + sum(c > '\uffff' for c in text)


def _matches(path, text, pattern):
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    # `column` is the position of `counted` in its line, which begins at `start`. Never rescan a line: some hold a
    # whole file.
    line, start, counted, column = 1, 0, 0, 0
    for match in pattern.finditer(text):
        a, b = match.span()
        line += text.count('\n', counted, a)
        first = text.rfind('\n', counted, a) + 1
        if first:
            start, counted, column = first, first, 0
        column += _units(text[counted:a])
        counted = a
        end = text.find('\n', b, b + AROUND + 1)
        end = min(len(text), b + AROUND + 1) if end < 0 else end
        yield {'path': path, 'line': line, 'column': column, 'length': _units(match[0]),
               'before': text[max(start, a - AROUND):a], 'match': match[0], 'after': text[b:min(end, b + AROUND)],
               'clipped': a - AROUND > start or b + AROUND < end}


class _Stream:
    """A find or a search in progress. Its next page continues the same generator: nothing is read twice."""

    def __init__(self, page, order, owner):
        self.page, self.order, self.owner = page, order, owner
        self.token = self.rows = None
        self.omitted = set()


class Folder:
    def __init__(self):
        self.lock = threading.Lock()  # held to look at `streams`, never while reading
        self.streams = {}  # one find and one search at most: a new one takes the place of the last
        # For each file with unsaved text, by revision and path: its permissions, and whether it has a byte-order mark.
        # The page knows neither, and one put back after it was deleted needs both.
        self.traits = {}
        self.history = square_git_view.History()
        # By conversation, the passages found on the disk for the message being sent, each under a receipt (`_quote`). The
        # next message of the conversation takes their place.
        self.quoted = {}
        quotes.linked = self.linked_quote

    def clear(self, chat=None):
        self.history.clear(chat)
        with self.lock:
            self.streams = {verb: s for verb, s in self.streams.items() if chat is not None and s.owner[0] != chat}
            self.quoted = {owner: found for owner, found in self.quoted.items() if chat is not None and owner != chat}

    def answer(self, chat, scope, request, journal, versions=None):
        """`versions(path, side)`: the two texts of a file in Changes. `journal` supplies the root, its identity and the authorization, as for the other cards."""
        verb = request['verb']
        journal.authorize()
        try:
            if verb in ('find', 'search'):
                result = self._page(verb, request, journal, (chat, scope['binding']))
            elif verb in square_git_view.VERBS:
                result = self.history.answer(chat, scope, request, journal, shown(journal).allows)
            elif verb == 'quote':
                result = self._quote(chat, scope, journal, request, versions)
            elif verb in square_latex.VERBS:
                reader = self.tex_reader(journal, request) if verb == 'tex_mains' else None
                result = square_latex.answer(verb, journal, changing, reader, request)
            else:
                result = getattr(self, '_' + verb)(journal, request)
            self._note(scope['revision'], journal, request, result)
        except OSError:
            raise ValueError('Could not read the linked folder. Try again.') from None
        journal.authorize()
        return result

    def _note(self, revision, journal, request, result):
        """Keep `traits` for the files that have unsaved text, and for no other: `drafts` lists them in every request.
        They are read as the text is first typed, then each time the page reads the file again."""
        drafts, prefix = request.get('drafts'), f'folder:{revision}:'
        if not isinstance(drafts, list):
            return
        paths = {draft[len(prefix):] for draft in drafts if isinstance(draft, str) and draft.startswith(prefix)}
        with self.lock:
            self.traits = {key: kept for key, kept in self.traits.items() if 'folder:%s:%s' % key in drafts}
            wanted = [path for path in paths if (revision, path) not in self.traits or
                      request['verb'] == 'read' and path == result['path'] and 'text' in result]
        for path in wanted:
            with suppress(FilesError), shown(journal)._open(path, directory=False) as fd:
                kept = stat.S_IMODE(os.fstat(fd).st_mode) & 0o777, os.read(fd, 3) == codecs.BOM_UTF8
                with self.lock:
                    self.traits[revision, path] = kept

    def _read(self, journal, request):
        path = _text(request, 'path')
        kind = view_kind(Path(path))
        head = {'path': path, 'name': path.rpartition('/')[2], 'kind': kind}
        try:
            found = shown(journal).repository(path)
            head['repository'] = found[0] if found else ''  # not linked: the page says so
            head['quotable'] = not found and journal.files.allows(path)
            if kind in ('image', 'pdf'):  # its bytes come with `raw`
                with shown(journal)._open(path, directory=False) as fd:
                    info = os.fstat(fd)
                    found = dict(head, size=info.st_size, modified_at=_date(info.st_mtime_ns))
                return dict(found, **square_latex.facts(journal, changing, path, found)) if kind == 'pdf' else found
            data, version = shown(journal).read_bytes(path, MAX_BYTES)
        except FilesError as error:
            if error.code not in OF_FILE:
                raise
            return dict(refusal(path, error.code), repository=head.get('repository', ''))
        try:
            text, encoding = decode_text(data, head['name'])
        except (ValueError, LookupError):
            return dict(refusal(path, 'binary' if b'\0' in data else 'encoding'), repository=head['repository'])
        fixed = f'Square writes only UTF-8 files here, and this one is in {encoding}.' if encoding else \
            'Square does not change dependencies or build output.' if generated(path) else self._fixed(journal, path)
        found = dict(head, kind='markdown' if kind == 'markdown' else 'text', size=len(data), modified_at=_date(version[4]),
                     text=text, encoding=encoding or 'utf-8', line_breaks=_breaks(text), sha256=_sha(data), fixed=fixed)
        return dict(found, **square_latex.facts(journal, changing, path, found))

    @staticmethod
    def _of_git(path, version, journal, versions):
        """The text of a version that Git has, and why there is none. Only of a file the Assistant may read."""
        if not journal.files.allows(path):
            return None, 'The Assistant cannot read this file.'
        side, which = version.split(':')
        found = versions(path, side)
        text = found[which]
        return text, '' if text is not None else found['note'] or 'This version is no longer there.'

    def _quote(self, chat, scope, journal, request, versions):
        """Passages of the linked folder that the user quotes in the message being sent. `text`: a JSON list of their file,
        bounds and text. Each is looked for in the file as it is on the disk, with the rights of the Assistant's own reads,
        and gets a receipt, the only thing the message carries (quotes.py). The answer never gives the text of a file.
        `version`: the passage is of a text shown in Changes, which `versions` reads again, and not of the file."""
        try:
            asked = json.loads(_text(request, 'text'))
        except (ValueError, RecursionError):
            asked = None
        if not isinstance(asked, list) or not all(isinstance(item, dict) and isinstance(item.get('file'), str) for item in asked):
            raise FilesError('invalid')
        rows, kept, texts = [], {}, {}
        for item in asked:
            path, version = item['file'], item.get('version')
            if version not in (None, *_VERSIONS):
                raise FilesError('invalid')
            passage, = notes.checked_selections([{key: item.get(key) for key in ('start', 'end', 'text')}])
            if (path, version) not in texts:
                texts[path, version] = self._of_git(path, version, journal, versions) if version else None
            if texts[path, version] is None:
                try:
                    data, _ = journal.files.read_bytes(path, MAX_BYTES)
                    texts[path, version] = decode_text(data, path.rpartition('/')[2])[0], ''
                except FilesError as error:
                    if error.code not in OF_FILE:
                        raise
                    texts[path, version] = None, refusal(path, error.code)['note']
                except (ValueError, LookupError):
                    texts[path, version] = None, _WHY['encoding']
            text, note = texts[path, version]
            found = notes.locate(text, [passage])[0] if text is not None else []
            if not found:
                rows.append({'file': path, 'note': note or 'This passage is no longer in the file.'})
                continue
            receipt = uuid.uuid4().hex
            kept[receipt] = {'folder': scope['revision'], 'folder_name': Path(scope['root']).name, 'file': path, **found[0], **({'version': version} if version else {})}
            rows.append({'file': path, 'receipt': receipt})
        with self.lock:
            self.quoted[chat] = kept
        return {'quotes': rows}

    def linked_quote(self, chat, receipt):
        with self.lock:
            found = self.quoted.get(chat, {}).get(receipt)
            return dict(found) if found else None

    @staticmethod
    def _fixed(journal, path):
        journal, path, _ = changing(journal, path)
        return journal.fixed(path)

    def _differ(self, journal, request):
        """The file on the disk beside the text typed since, as the changes from the first to the second."""
        found = self._read(journal, request)
        if 'text' not in found:
            return found if 'refused' in found else refusal(found['path'], 'binary')
        plain = lambda value: value.replace('\r\n', '\n').replace('\r', '\n')
        shown, truncated = rows(plain(found['text']), plain(_text(request, 'text')))
        return {'path': found['path'], 'sha256': found['sha256'], 'rows': shown, 'truncated': truncated}

    def _tex_names(self, journal, request):
        """What \\ref and \\cite can name in a LaTeX file (texproject.names), for the user's own list: no model asks for it.
        `text`: the unsaved texts of this folder, by path, as JSON. Each is read in place of a file that opens here. In a
        repository that is not linked, only the files of that repository are read, and from outside it none of them."""
        from mathagent import texproject
        try:
            return texproject.names(_text(request, 'path'), *self.tex_reader(journal, request))
        except LookupError:
            return refusal(_text(request, 'path'), 'missing')

    @staticmethod
    def tex_reader(journal, request):
        """The (read, folder) of a texproject.Project, for the file and the unsaved texts of a request."""
        path = _text(request, 'path')
        try:
            drafts = json.loads(_text(request, 'text'))
        except (ValueError, RecursionError):
            drafts = None
        if not isinstance(drafts, dict) or not all(isinstance(text, str) for text in drafts.values()):
            raise FilesError('invalid')
        files = shown(journal)
        holders = {}

        def holder(directory):
            """The repository this folder is in, None for the linked one."""
            if directory not in holders:
                holders[directory] = files.repository(directory + '/.') if directory else None
            return holders[directory]

        try:
            own = holder(path.rpartition('/')[0])
        except FilesError as error:
            if error.code not in OF_FILE:
                raise
            raise ValueError(refusal(path, error.code)['note']) from None

        def spelled(path):
            """The name on the disk, when it differs by the case or the Unicode form and the disk takes both for one."""
            real = ''
            for part in path.split('/'):
                names = (entry.path for entry in files.entries(real)[0])
                real = next((name for name in names if same_name(name.rpartition('/')[2]) == same_name(part)), None)
                if real is None:
                    raise FilesError('denied')
            return real

        def opened(path):
            if holder(path.rpartition('/')[0]) != own:
                raise ValueError('it is outside this repository, which is not linked' if own else
                                 'it is in another repository, which is not linked')
            if path in drafts:
                with files._open(path, directory=False):
                    return path, drafts[path]
            data, _ = files.read_bytes(path, MAX_BYTES)
            try:
                return path, decode_text(data, path.rpartition('/')[2])[0]
            except (ValueError, LookupError):
                raise ValueError(_WHY['binary' if b'\0' in data else 'encoding']) from None

        def read(path):
            try:
                try:
                    return opened(path)
                except FilesError as error:
                    if error.code != 'denied' or not files.allows(path):
                        raise
                    return opened(spelled(path))
            except FilesError as error:
                if error.code == 'missing':
                    raise LookupError(path) from None
                raise ValueError(refusal(path, error.code)['note'] if error.code in OF_FILE else str(error)) from None

        def folder(path):
            try:
                if holder(path) != own:
                    return []
                entries = files.entries(path)[0]
            except FilesError:
                return []
            return [entry.path for entry in entries if entry.kind == 'file' and Path(entry.path).suffix.lower() in READ_GROUPS['tex']]

        return read, folder

    def _stamp(self, journal, request):
        files = shown(journal)
        return {'levels': [stamp(files, directory) for directory in _text(request, 'text').split('\0')],
                'git': git_stamp(journal.root)}

    def _drafts(self, journal, request):
        return {}  # What it tells is in every request: the files with unsaved changes (Changes.redeem).

    def save(self, request, journal, revision=''):
        """The user's own edit. `refused` when the file is no longer the one they were shown: nothing was written. Without
        a digest, the file they were shown is gone, and they put it back as it was: refused when there is one there."""
        path, typed, digest, breaks = (_text(request, key) for key in ('path', 'text', 'sha256', 'line_breaks'))
        linked = journal
        try:
            journal, inside, _ = changing(journal, path)
            with self.lock:
                mode, mark = self.traits.get((revision, path), (0o644, False))
            data = journal.save(inside, 'sha256:' + digest if digest else None, typed, breaks, mode, mark)
        except Changed as error:
            return {'path': path, 'refused': 'changed', 'note': str(error)}
        except OSError as error:
            raise ValueError(f'The file was not saved: {error.strerror or error}.') from None
        square_latex.saved(linked, changing, path, digest, _sha(data))
        # Read back for its date only. It is written, whatever happens now.
        with suppress(ValueError, OSError):
            return {'path': path, 'sha256': _sha(data), 'size': len(data),
                    'modified_at': _date(journal.snapshot(inside)['modified'])}
        return {'path': path, 'sha256': _sha(data), 'size': len(data), 'modified_at': _date(time_ns())}

    def compile(self, request, journal):
        return square_latex.compile(journal, changing, self.tex_reader(journal, dict(request, text='{}')), request)

    def create(self, request, journal):
        path, kind = _text(request, 'path'), request.get('kind')
        if kind not in ('file', 'tree'):
            raise FilesError('invalid')
        self._do('created', self._create, journal, path, kind == 'tree')
        return {'path': path, 'kind': kind}

    def rename(self, request, journal):
        path, to = _text(request, 'path'), _text(request, 'to')
        return {'path': path, 'to': to, 'kind': 'tree' if self._do('renamed', self._rename, journal, path, to) == 'directory' else 'file'}

    @staticmethod
    def _create(journal, path, directory):
        journal, path, _ = changing(journal, path)
        journal.create(path, directory)

    @staticmethod
    def _rename(journal, path, to):
        source, inside, repository = changing(journal, path)
        _, target, other = changing(journal, to)
        if other != repository:
            raise ValueError('Square does not move files from one repository to another.')
        return source.rename(inside, target)

    @staticmethod
    def contents(journal, path):
        journal, path, _ = changing(journal, path)
        return journal.contents(path)

    @staticmethod
    def _do(what, act, *args):
        try:
            return act(*args)
        except FilesError as error:
            raise ValueError(_WHY.get(error.code) or str(error)) from None
        except OSError as error:
            raise ValueError(f'It was not {what}: {error.strerror or error}.') from None

    def _raw(self, journal, request):
        path = _text(request, 'path')
        kind = view_kind(Path(path))
        if kind not in ('image', 'pdf'):
            return refusal(path, 'not_shown')
        try:
            data, _ = shown(journal).read_bytes(path, VIEW_RAW_BYTES)
        except FilesError as error:
            if error.code not in OF_FILE:
                raise
            return refusal(path, error.code, VIEW_RAW_BYTES)
        mime = 'application/pdf' if kind == 'pdf' else _SUFFIXES[Path(path).suffix.lower()]
        return {'path': path, 'type': mime, 'size': len(data), 'sha256': _sha(data), 'data': b64encode(data).decode()}

    def _compare(self, journal, request):
        before = git_stamp(journal.root)  # what changes meanwhile is seen next time
        return dict(self._states(journal), stamp=before)

    @staticmethod
    def _states(journal):
        # Ignored files are part of the answer, so only the lexical exclusions filter the names.
        git = Git(journal.root, journal.files.allows, lambda: None, identity=journal.identity, page_size=1,
                  read_working=journal.files.read)
        try:
            head, files, coverage = git.states()
        except GitError as error:
            if error.code not in ('missing', 'unsupported', 'unavailable'):
                raise
            state = {'missing': 'none'}.get(error.code, error.code)
            note = 'This folder is not the root of a Git repository.' if state == 'none' else str(error)
            return {'git': state, 'note': note, 'files': [], 'omitted': []}
        return {'git': 'ready' if head else 'no_commit', 'note': '' if head else 'This repository has no commit yet.',
                'files': [{'path': path, 'state': state} for path, state in files.items()],
                'omitted': coverage['reasons']}

    def _page(self, verb, request, journal, owner):
        cursor, page, order = _text(request, 'cursor'), _text(request, 'page'), request.get('order', 0)
        if type(order) is not int:
            raise FilesError('invalid')
        with self.lock:
            stream = self.streams.get(verb)
            if cursor:
                if stream is None or stream.token != cursor or stream.owner != owner:
                    raise ValueError('This search is over. Start it again.')
                stream.token = None  # one page at a time
            else:
                # Two requests can arrive in the other order. `page` changes when the window reloads.
                if stream is not None and stream.page == page and stream.order > order:
                    raise ValueError(_OVERTAKEN)
                stream = self.streams[verb] = _Stream(page, order, owner)

        def check():
            if self.streams.get(verb) is not stream:
                raise ValueError(_OVERTAKEN)

        try:
            if stream.rows is None:
                stream.rows = self._rows(verb, request, journal, stream, check)
            items, skipped, over, end = [], [], True, monotonic() + SLICE
            for row in stream.rows:
                check()
                if row is not None:
                    (skipped if 'refused' in row else items).append(row)
                if len(items) + len(skipped) == PAGE or monotonic() > end:
                    over = False
                    break
        except BaseException:
            over = True
            raise
        finally:
            following = None if over else uuid.uuid4().hex
            with self.lock:
                if self.streams.get(verb) is stream:
                    stream.token = following
                    if over:
                        stream.rows = None  # Keep its order: an older request may still arrive.
        return {'items': items, 'skipped': skipped, 'omitted': sorted(stream.omitted), 'next_cursor': following}

    def _rows(self, verb, request, journal, stream, check):
        """Yield results, what could not be read, and None now and then so that the page can stop there."""
        text = _text(request, 'text')
        files = Files(journal.root, Selection('local', (Target('', 'tree'),)), check, lambda paths: set(),
                      identity=journal.identity)
        git = Git(journal.root, files.allows, check, identity=journal.identity, page_size=1, read_working=None)
        if verb == 'search':
            if not text or '\n' in text or '\r' in text:
                raise ValueError('Search for text within one line.')
            # An accented letter has two spellings in Unicode, which look the same.
            pattern = re.compile('|'.join(sorted({re.escape(normalize(form, text)) for form in ('NFC', 'NFD')} |
                                                 {re.escape(text)})),
                                 0 if request.get('match_case') is True else re.IGNORECASE)
        paths, level = [], ['']
        while level:
            seen = {}
            for directory in level:
                yield None
                try:
                    entries, coverage = files.entries(directory)
                except FilesError as error:
                    if not directory or error.code == 'revoked':
                        raise
                    self._same_folder(files, error)
                    yield refusal(directory, 'unavailable')
                    continue
                stream.omitted.update(coverage.reasons)
                seen.update((e.path + ('/' if e.kind == 'directory' else ''), e) for e in entries)
            # Git decides for a whole level at once. Do not look inside an ignored folder.
            try:
                ignored = git.ignored(seen)
            except GitError as error:
                if error.code != 'unsupported':
                    raise
                ignored = set()
                groups = {}
                for key in seen:
                    groups.setdefault(seen[key].path.rpartition('/')[0], []).append(key)
                for directory, keys in groups.items():  # one unreadable rule file closes its own folder only
                    yield None
                    try:
                        ignored |= git.ignored(keys)
                    except GitError as error:
                        if error.code != 'unsupported':
                            raise
                        ignored.update(keys)
                        yield refusal(directory, 'rules')
            if ignored:
                stream.omitted.add('ignored')
            level = [e.path for key, e in seen.items() if e.kind == 'directory' and key not in ignored]
            paths.extend(e.path for key, e in seen.items() if e.kind == 'file' and key not in ignored)
        if verb == 'find':
            yield from self._names(paths, text)
            return
        for path in sorted(paths):
            yield None
            try:
                data, _ = files.read_bytes(path, MAX_BYTES)
            except FilesError as error:
                if error.code == 'revoked':
                    raise
                self._same_folder(files, error)
                yield refusal(path, error.code if error.code in OF_FILE else 'unavailable')
                continue
            try:
                found = decode_text(data, path)[0]
            except (ValueError, LookupError):
                stream.omitted.add('binary')
                continue
            yield from _matches(path, found, pattern)

    @staticmethod
    def _same_folder(files, error):
        """One file replaced while it was read is that file's problem. A replaced folder ends the search."""
        if error.code == 'stale':
            with files._root():
                pass

    @staticmethod
    def _names(paths, text):
        """The paths that contain the text, those whose own name does first."""
        plain = lambda value: normalize('NFC', value).casefold()
        wanted, ranked = plain(text), []
        for path in paths:
            if wanted in plain(path):
                ranked.append((wanted not in plain(path.rpartition('/')[2]), path))
        for _, path in sorted(ranked):
            yield {'path': path}
