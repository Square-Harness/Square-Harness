# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What is left to review in a linked folder, and Keep, Undo and Redo, per file and per change.

For each file, the reference is the text the user already accepted. It is stored nowhere: it is computed again each time
from the journal, read in order, then from the disk.

- An edit of the Assistant's leaves the reference as it was: the difference is what there is to review.
- Anything else found between two entries (a save in Square, another application) is the user's: the reference follows it.
  Where it touches a line of the Assistant's, that line counts as reviewed.
- Keep, Undo and Redo write down the reference and the text they leave (`review` in the entry, or a `.keep` note), copied
  at that moment. The computation starts again from there, so it never has to guess what a click meant.

A command's changes are edits of the Assistant's too (`by: command`, from square_snapshot.py), each with the text it had
before. Those with no such text are only `listed`: the user can look at them and keep them.

Undo writes the reference, which holds every line of the user's. In doubt, a change stays to review. An Undo or a Redo is
a journal entry like any other, one per file: an interruption leaves each file whole, and nothing is replayed.
The versions are kept until the conversation is deleted: nothing bounds their total size.
"""

from collections import Counter
from contextlib import suppress
from dataclasses import dataclass, field
from itertools import accumulate
import json
from pathlib import Path
from uuid import uuid4

from mathagent.source_views.changes import _lines, _matcher
from mathagent.source_views.contracts import path_valid, valid_digest
from square_files import from_tex, generated
from square_journal import MALFORMED, _digest, _encode, _image, _inverse, _persist, _require, file_stamp

_BOM = b'\xef\xbb\xbf'
_ABSENT = {'digest': None, 'mode': None}
# What the page asks for (square_changes.py): these read, and those need a click of the user (command_bridge.js).
READS = frozenset(('review_list', 'review_read'))
ACTS = frozenset(('review_keep', 'review_undo', 'review_redo'))
STALE = 'This file changed. Look at it again.'
GONE = 'This file is no longer in the folder.'


def _ops(old, new):
    return [op for op in _matcher(old, new).get_opcodes() if op[0] != 'equal']


def _end(line):
    return b'\r\n' if line.endswith(b'\r\n') else b'\n' if line.endswith(b'\n') else b''


def _body(line):
    return line[:len(line) - len(_end(line))]


def _without(lines, again):
    """`lines` less those that `again` already holds, in order."""
    held = {i for a, _, n in _matcher(lines, again).get_matching_blocks() for i in range(a, a + n)}
    return [line for i, line in enumerate(lines) if i not in held]


def _source(old, origin, i):
    """The line of the reference that line `i` of the text stands for, if there is one."""
    a, _, start, _, aligned = origin
    return _body(old[a + i - start]) if aligned else None


def follow(base, known, now):
    """The new reference, once the user made `now` out of `known`, whose reference was `base`.

    Every line the user wrote or kept is in it. What differs between it and `now` is what the Assistant did between
    `base` and `known`, where the user has not touched it since."""
    if known == now:
        return base
    if base == known:
        return now
    old, last, new = (_lines(data.removeprefix(_BOM)) for data in (base, known, now))
    # Compared without line breaks: another convention for the whole file is not a correction of each of its lines, and
    # a line that is no longer the last one is the same line.
    bodies = [[_body(line) for line in lines] for lines in (old, last, new)]
    origin, removed = [None] * len(last), {}
    for kind, a, b, start, stop in _matcher(*bodies[:2]).get_opcodes():
        if kind == 'delete':
            removed[start] = old[a:b]
        for i in range(start, stop):
            origin[i] = a, b, start, stop, kind == 'equal' or b - a == stop - start
    mate, added = [None] * len(last), {}
    for kind, a, b, c, d in _matcher(*bodies[1:]).get_opcodes():
        if kind == 'equal':
            mate[a:b] = new[c:d]
        else:
            added[a] = new[c:d]

    def build(moved):
        out, given = [], set()

        def restore(lines, i):
            was, end = _end(last[i]), _end(mate[i])
            out.extend(lines if was == end else [_body(line) + end for line in lines])

        for i in range(len(last) + 1):
            fresh = added.get(i, [])
            if i in removed and not (0 < i < len(last) and mate[i - 1] is None and mate[i] is None):
                # The lines deleted here are still to review, except those the user put back.
                for kind, a, b, c, d in _matcher(removed[i], fresh).get_opcodes():
                    out.extend(fresh[c:d])
                    if kind != 'equal':
                        out.extend(removed[i][a:b])
            else:
                out.extend(fresh)
            if i == len(last) or mate[i] is None:
                continue
            a, b, start, stop, aligned = origin[i]
            if aligned:
                restore([old[a + i - start]], i)
            elif start not in given:
                given.add(start)
                again = [line for at in range(start, stop + 1) for line in added.get(at, ())]
                restore(_without(old[a:b], again), i)
            if i in moved:
                out.append(mate[i])
        return out

    out = build(())
    # A line the Assistant moved is deleted in one place and added in another: a correction of the first place alone
    # would lose it. Whatever is in both the reference and the file stays in the reference.
    lost = (Counter(bodies[0]) & Counter(bodies[2])) - Counter(map(_body, out))
    if lost:
        moved = set()
        for i, line in enumerate(bodies[1]):
            if lost[line] > 0 and mate[i] is not None and line != _source(old, origin[i], i):
                lost[line] -= 1
                moved.add(i)
        out = build(moved)
    # Only the last line may lack a line break.
    ending = next(filter(None, map(_end, new + last)), b'\n')
    out[:-1] = [line if _end(line) else line + ending for line in out[:-1]]
    return (_BOM if now.startswith(_BOM) else b'') + b''.join(out)


def compare(base, now):
    """The changes from the reference to the file: line ranges in each, lines being separated by LF."""
    old, new = _lines(base), _lines(now)
    return [{'id': i, 'before': [a, b], 'after': [c, d]} for i, (_, a, b, c, d) in enumerate(_ops(old, new))]


def _mix(base, now, changes, chosen):
    """The file with only the `chosen` changes, and the reference for the others."""
    old, new, out, at = _lines(base), _lines(now), [], 0
    for change in changes:
        (a, b), (c, d) = change['before'], change['after']
        out += old[at:a] + (new[c:d] if change['id'] in chosen else old[a:b])
        at = b
    return b''.join(out + old[at:])


class _Text:
    """A version of a file. Its bytes are read only when they are needed."""

    def __init__(self, image=_ABSENT, pair=None):
        self.image, self.pair = (_image(pair), pair) if pair else (image, None)

    @property
    def digest(self):
        return self.image['digest']

    def read(self, journal):
        return self.pair or journal._pair(self.image)


@dataclass
class _File:
    was: str | None  # its place in the reference, None when the Assistant created it
    now: str | None  # its place now, None when the Assistant deleted it
    base: _Text
    tip: _Text
    turns: list = field(default_factory=list)
    problem: str = ''  # why its changes cannot be told apart
    unread: str = ''  # why the file itself cannot be read now
    missing: bool = False
    back: list = field(default_factory=list)  # its earlier names, first to last, that an undone move gave back
    gone: bool = False  # its creation was undone
    deleted: tuple = ()  # the operation that deleted it, its name then, and its group
    command: bool = False  # a command changed it, so another application may have, meanwhile
    listed: bool = False  # and `problem` says why there is no text from before
    mark: list | None = None  # what tells a listed file from another version of it
    found: dict | None = None  # what is on disk
    changes: list = field(default_factory=list)

    @property
    def path(self):
        return self.was if self.now is None else self.now

    @property
    def open(self):
        return bool(self.problem or self.unread or self.missing or self.was != self.now
                    or self.base.digest != self.tip.digest)

    @property
    def id(self):
        return _digest(_encode([self.was, self.now]))

    @property
    def digest(self):
        """What the user is shown: a click counts for this, and nothing else."""
        return _digest(_encode([self.was, self.now, self.base.digest, self.tip.digest, self.missing, self.problem,
                                self.unread, self.changes, *([self.mark] if self.listed else ())]))

    def row(self):
        kind = 'deleted' if self.now is None else 'created' if self.was is None else \
            'moved' if self.was != self.now else 'modified'
        reason = self.unread or self.problem or (GONE if self.missing else '')
        return dict(id=self.id, digest=self.digest, path=self.path, was=self.was, kind=kind, missing=self.missing,
                    changes=self.changes, additions=sum(c['after'][1] - c['after'][0] for c in self.changes),
                    deletions=sum(c['before'][1] - c['before'][0] for c in self.changes),
                    turns=self.turns, command=self.command, can_keep=not self.unread, can_undo=not reason, reason=reason)


def _point(value):
    """A reference and a text written down at a click."""
    row, images = value['row'], [value['base'], value['tip']]
    paths = [*(row or ()), value['was'], value['now']]
    _require((row is None or len(row) == 2) and all(p is None or path_valid(p) for p in paths))
    _require(all(image['digest'] is None or valid_digest(image['digest']) for image in images))
    _require(isinstance(value['turns'], list))
    return value


def _command(meta):
    """What a command's record says besides its files."""
    _require(all(isinstance(meta[key], str) for key in ('job_id', 'label', 'note')) and type(meta['git']) is int)
    _require(all(path_valid(p) for p in meta['ignored']))
    for item in meta['listed']:
        _require(path_valid(item['path']) and item['kind'] in ('created', 'modified', 'deleted') and item['reason']
                 and isinstance(item['reason'], str))


class _State:
    """The files to review and the undos that can be redone, as the journal and the disk say now."""

    def __init__(self, journal, recover=False):
        self.journal, self.files, self.made, self.undone, self.problems = journal, [], {}, {}, []
        self.commands = {}
        events = []
        for note in journal.notes('.json', '.keep', '.moved'):
            try:
                if event := self._event(note, recover):
                    events.append(event)
            except MALFORMED:
                self.problems.append({'id': note.stem, 'reason': 'This entry of the change journal cannot be read. '
                                                                 'What it changed may be missing from the list.'})
        for record in sorted(events, key=lambda r: (r['created'], r['operation_id'])):
            self._add(record)
            self.files = [f for f in self.files if f.open]
        for file in self.files:
            self._look(file)
        self.files = sorted((f for f in self.files if f.open), key=lambda f: (f.path, f.now is None))
        journal.authorize()

    def _event(self, note, recover):
        """A record whose shape was checked, so that applying it cannot stop halfway. None: it is of a repository inside
        the folder, whose journal shares this directory (`within` in square_folder.py) and whose files are not reviewed."""
        journal = self.journal
        if note.suffix == '.json':
            record = journal._load(note.stem, recover=recover)
            for entry in record['entries'].values():
                for image in (entry['before'], entry['after']):
                    _require(image['digest'] is None or valid_digest(image['digest']) and type(image['mode']) is int)
            _require(all(len(move) == 2 and set(move) <= record['entries'].keys()
                         for move in record['metadata'].get('moves', ())))
            _require(isinstance(record['made'], dict) and isinstance(record['metadata'].get('turn_id', ''), str))
            if record['metadata'].get('by') in ('undo', 'redo'):
                point = _point(record['metadata']['review'])
                _require(path_valid(point['at']) and 'digest' in point['before'] and 'group' in point)
            if record['metadata'].get('by') == 'command':
                _command(record['metadata'])
            if record.get('pending') or record.get('retained'):
                self.problems.append({'id': note.stem, 'reason': 'An edit was interrupted. A copy may remain beside the file.',
                                      'recovery_path': record.get('retained') or record['pending']['stage']})
        else:
            record = json.loads(note.read_bytes())
            if note.suffix == '.moved' and journal.root in Path(record['root']).parents and record['folder'] == journal.folder:
                return None
            _require(record['operation_id'] == note.stem and record['root'] == str(journal.root)
                     and record['folder'] == journal.folder)
            if note.suffix == '.keep':
                _point(record['review'])
            else:
                _require(len(record['moved']) == 2 and all(map(path_valid, record['moved'])))
        _require(type(record['created']) is int)
        return record

    # Reading the journal in order

    def _at(self, path):
        return next((f for f in self.files if f.now == path), None) if path is not None else None

    def _drop(self, *files):
        self.files = [f for f in self.files if not any(f is other for other in files)]

    def _add(self, record):
        if 'moved' in record:
            return self._rename(*record['moved'])
        if 'review' in record:
            return self._restart(record['review'])
        meta, entries, key = record['metadata'], record['entries'], record['operation_id']
        self.made.update(record['made'])
        doubt = (record.get('pending') or {}).get('path')
        landed = {path for path, entry in entries.items() if 'current' in entry}
        if meta.get('by') == 'discard':
            return  # done by the user in Git's panel: the disk shows it, as any edit of theirs
        if meta.get('by') == 'undo':
            # An undo that may not have landed is left out: if it did, the disk shows it, as an edit of the user's.
            if landed == entries.keys():
                self._restart(meta['review'], key)
                self.undone[key] = dict(meta['review'], created=record['created'])
            return
        # Anything else that may have landed is taken as done: if it was not, the disk shows that the same way.
        landed |= {doubt} & entries.keys()
        if meta.get('by') == 'redo':
            if landed == entries.keys():
                self._restart(meta['review'], key)
                self.undone.pop(meta.get('redoes'), None)
            return
        turn, moved = meta.get('turn_id', ''), set()
        for src, dst in meta.get('moves', ()):
            if src in landed and dst in landed:
                moved |= {src, dst}
                file = self._known(src, entries[src])
                other = self._at(dst)
                self._drop(*filter(None, [other]))
                file.back = [*file.back, src] if entries[src].get('undone') and entries[dst].get('undone') else []
                file.now, file.tip = dst, _Text(entries[dst]['after'])
                self._by(file, turn)
        for path in sorted(landed - moved):
            entry, after = entries[path], _Text(entries[path]['after'])
            if entry['before']['digest'] is None:
                self._drop(*filter(None, [self._at(path)]))  # the user removed that one
                file = next((f for f in self.files if f.now is None and f.was == path), None)
                if file is None:
                    file = _File(None, path, _Text(), after)
                    self.files.append(file)
                file.now, file.tip, file.deleted, file.back = path, after, (), []
                file.gone = entry.get('undone') is True
            else:
                file = self._known(path, entry)
                if after.digest is None:
                    file.now, file.tip = None, after
                    file.deleted = key, path, entry['before'].get('group')
                    if file.was is None:
                        self._drop(file)
                else:
                    file.tip = after
            self._by(file, turn)
            file.command |= meta.get('by') == 'command'
        if meta.get('by') == 'command':
            self._ran(meta, record)

    def _ran(self, meta, record):
        """The files a command changed whose text from before is not known, then what the page says of the command."""
        for path, kind, reason in ((item['path'], item['kind'], item['reason']) for item in meta['listed']):
            file = self._at(path)
            if file is None or kind == 'created':
                self._drop(*[f for f in self.files if f is file or f.now is None and f.was == path])
                file = _File(None if kind == 'created' else path, path, _Text(), _Text())
                self.files.append(file)
            if kind == 'deleted':
                file.now, file.deleted = None, ()
                if file.was is None:
                    self._drop(file)
                    continue
            file.problem, file.listed, file.command = reason, True, True
            self._by(file, meta['turn_id'])
        if not (record['entries'] or meta['listed'] or meta['git'] or meta['note'] or meta['job_id'] in self.commands):
            return  # only files that Git ignores: kept for square_latex.py
        said = self.commands.setdefault(meta['job_id'], dict(
            id=meta['job_id'], turn=meta['turn_id'], label=meta['label'], files=[], git=0, ignored=[], note=''))
        said['created'] = record['created']
        said['files'] = sorted({*said['files'], *record['entries'], *(item['path'] for item in meta['listed'])})
        said['git'] += meta['git']
        said['ignored'] = sorted({*said['ignored'], *meta['ignored']})
        said['note'] = meta['note'] or said['note']

    @staticmethod
    def _by(file, turn):
        if turn and turn not in file.turns:
            file.turns.append(turn)

    def _known(self, path, entry):
        """The file an edit of the Assistant's started from, with what the user did to it before."""
        before, file = _Text(entry['before']), self._at(path)
        if file is None and (file := next((f for f in self.files if path in f.back), None)):
            file.now, file.back = path, file.back[:file.back.index(path)]  # its move was undone before this edit
        if file is None:
            # The user put back a file deleted earlier: that deletion is settled.
            self._drop(*[f for f in self.files if f.now is None and f.was == path])
            file = _File(path, path, before, before)
            self.files.append(file)
        else:
            self._follow(file, before)
        return file

    def _restart(self, point, key=None):
        """Take the reference and the text a click left, whatever was computed before it."""
        place = point['was'], point['now']
        self._drop(*[f for f in self.files if [f.was, f.now] == point['row'] or place[1] is not None and f.now == place[1]])
        file = _File(*place, _Text(point['base']), _Text(point['tip']), turns=list(point['turns']),
                     command=point.get('command') is True)
        if file.now is None and key:  # a deletion, redone
            file.deleted = key, point['at'], point['group']
        if file.open:
            self.files.append(file)

    def _rename(self, src, dst):
        def moved(path):
            return dst + path[len(src):] if path is not None and (path == src or path.startswith(src + '/')) else path

        self._drop(*filter(None, [self._at(dst)]))  # a file the user had removed: its name was free
        for file in self.files:
            given = next((name for name in file.back if moved(name) != name), None)
            if given and moved(file.now) == file.now:
                file.now, file.back = given, file.back[:file.back.index(given)]  # its move was undone before this one
            file.back = [moved(name) for name in file.back]
            if file.now == src:
                file.was = file.was and dst  # the user chose the name: it is the accepted one
            file.was, file.now = moved(file.was), moved(file.now)
        self.made = {moved(path): identity for path, identity in self.made.items()}
        for point in self.undone.values():
            point.update(row=[moved(p) for p in point['row']], now=moved(point['now']))

    def _follow(self, file, text):
        if text.digest == file.tip.digest or file.problem:
            file.tip = text
            return
        try:
            base, known, now = (version.read(self.journal) for version in (file.base, file.tip, text))
            data = follow(base[0] if base else b'', known[0] if known else b'', now[0])
            if base or data:
                file.base = _Text(pair=(data, now[1]))
                file.was = file.was or file.now  # the user's own lines are not the Assistant's to remove
        except (OSError, ValueError):
            file.problem = 'A version needed to compare this file is no longer available.'
        file.tip = text

    # Then the disk

    def _list(self, file):
        """A listed file is never read: it can be of any kind and size."""
        from square_snapshot import file_info
        info = file_info(self.journal.root, file.path)
        if info is None:
            if file.now is not None:
                file.missing, file.problem = True, ''
        elif file.now is None:  # the user put a file back
            file.was = file.now = file.path
            file.problem, file.base = '', file.tip
        else:
            file.mark = file_stamp(info)

    def _look(self, file):
        if file.listed:
            return self._list(file)
        try:
            file.found, pair = self.journal._observe(file.path)
            while pair is None and file.now and file.back:  # undone from the line of the edit: under its earlier name again
                file.now = file.back.pop()
                file.found, pair = self.journal._observe(file.path)
            if pair is None and file.now and file.was is None and file.gone:
                file.was = file.now  # as before the Assistant created it: nothing is left to review
                file.base = file.tip
                return
            if file.now is None:
                if pair is None or self._at(file.was):
                    pair = None
                else:
                    file.was = file.now = file.path  # the user put a file back
                    file.base = file.tip = _Text(pair=pair)
                    return
            elif pair is None:
                file.missing = True
                return
            else:
                self._follow(file, _Text(pair=pair))
            if not file.problem:
                file.changes = compare(*((version.read(self.journal) or (b'',))[0] for version in (file.base, file.tip)))
        except UnicodeDecodeError:
            file.unread = 'This is no longer a text file Square can read.'
        except (OSError, ValueError) as error:
            file.unread = getattr(error, 'strerror', None) or str(error)


class Review:
    """To review, for one conversation and its linked folder. Every method checks the permission of the journal."""

    def __init__(self, journal, guard=lambda paths: None):
        """`guard`: called with the paths of each file about to be kept, undone or redone. It raises to leave them as they are."""
        self.journal, self.guard = journal, guard

    def list(self):
        """Writes nothing. `files`: one row per file, see `_File.row`. `undone`: what Redo can be asked for, latest
        first. `problems`: records that could not be read, or edits cut short: each hides nothing but itself."""
        with self.journal._locked():
            state = _State(self.journal)
            files = [file.row() for file in state.files]
            named = {row['path'] for row in files}
            for row in files:
                if generated(row['path']) or from_tex(row['path'], lambda path: path in named or (self.journal.root / path).is_file()):
                    row['generated'] = True
        return {'files': files, 'problems': state.problems,
                'undone': [{'id': key, 'path': point['now'] or point['row'][1], 'created': point['created'],
                            'turns': point['turns']} for key, point in reversed(state.undone.items())],
                'commands': sorted(state.commands.values(), key=lambda c: c['created'], reverse=True)}

    def read(self, id):
        """One row with both texts, exactly as they are: `before` the reference, `after` the file. None: no such file."""
        with self.journal._locked():
            file = self._find(_State(self.journal), id)
            before = after = None
            if not (file.problem or file.unread or file.missing):
                before, after = (pair and pair[0].decode() for pair in
                                 (version.read(self.journal) for version in (file.base, file.tip)))
            return dict(file.row(), before=before, after=after)

    def keep(self, items):
        """`items`: [{'id', 'digest', 'changes'}], `digest` the one shown, `changes` a list of change ids, or None for
        the whole file. The files are not touched. Returns one outcome per item: a refusal stops nothing else."""
        return self._each(items, self._keep)

    def undo(self, items):
        """The same items. Puts the reference back. The `operation` of each outcome is what `redo` takes."""
        return self._each(items, self._undo)

    def redo(self, operations):
        """Bring back what these undos removed, keeping what the user did elsewhere. It is to review again."""
        return self._each([{'id': key} for key in operations], self._redo)

    @staticmethod
    def _find(state, id):
        file = next((f for f in state.files if f.id == id), None)
        _require(file, STALE)
        return file

    def _each(self, items, act):
        _require(isinstance(items, list) and items and all(isinstance(item, dict) for item in items), 'Select a file.')
        outcomes, waiting = {}, dict(enumerate(items))
        with self.journal._locked(write=True):
            state = _State(self.journal, recover=True)
            # A file can take back its name only once another has left it: try again as long as that helps.
            while waiting:
                before = len(waiting)
                for i, item in list(waiting.items()):
                    try:
                        outcomes[i] = dict(act(state, item), id=item.get('id'), done=True)
                        del waiting[i]
                    except MALFORMED as error:
                        outcomes[i] = dict(id=item.get('id'), done=False, taken=isinstance(error, _Taken),
                                           reason=getattr(error, 'strerror', None) or str(error))
                waiting = {i: item for i, item in waiting.items() if outcomes[i]['taken']}
                if before == len(waiting):
                    break
        for outcome in outcomes.values():
            outcome.pop('taken', None)
        return [outcomes[i] for i in range(len(items))]

    def _shown(self, state, item):
        """The file, and the changes chosen in it: None for all of it."""
        file, chosen = self._find(state, item.get('id')), item.get('changes')
        _require(item.get('digest') == file.digest, STALE)
        if chosen is None:
            return file, None
        ids = {change['id'] for change in file.changes}
        _require(isinstance(chosen, list) and chosen and all(type(i) is int and i in ids for i in chosen),
                 'Select changes of this file.')
        # The only change of a file whose place did not change by the Assistant's hand is the file.
        return file, None if set(chosen) == ids and (file.was == file.now or None in (file.was, file.now)) else set(chosen)

    def _keep(self, state, item):
        journal = self.journal
        file, chosen = self._shown(state, item)
        _require(not file.unread, file.unread)
        self.guard([file.path])
        if not file.listed:
            found, _ = journal._observe(file.path)
            _require(found['digest'] == file.found['digest'], STALE)
        point = dict(row=[file.was, file.now], was=file.now, now=file.now, turns=file.turns, command=file.command)
        tip = _Text() if file.missing or file.listed else file.tip
        if chosen is None:
            if file.missing:
                point.update(was=None, now=None)
            base = tip
        else:
            old, new = (version.read(journal) or (b'', None) for version in (file.base, file.tip))
            _require(file.was is not None and file.now is not None, STALE)
            base = _Text(pair=(_mix(old[0], new[0], file.changes, chosen), new[1]))
            point['was'] = file.was
        point.update(base=self._store(base), tip=self._store(tip))
        key = uuid4().hex
        note = journal._path(key).with_suffix('.keep')
        data = _encode(dict(operation_id=key, created=journal.clock(), root=str(journal.root), folder=journal.folder,
                            review=point))
        journal.authorize()
        warning = ''
        try:
            _persist(note, data)
        except OSError as error:
            if not note.exists():
                raise
            warning = error.strerror or str(error)  # it is kept: what fails afterwards does not undo it
        state._drop(file)  # what was shown of it no longer counts
        return dict(operation=key, path=file.path, warning=warning)

    def _store(self, text):
        """Copy a version at the moment of the click, never later."""
        return self.journal._store(text.pair) if text.pair else text.image

    def _undo(self, state, item):
        journal = self.journal
        file, chosen = self._shown(state, item)
        _require(not file.row()['reason'], file.row()['reason'])
        base, tip = (version.read(journal) for version in (file.base, file.tip))
        if chosen is not None:
            rest = {change['id'] for change in file.changes} - chosen
            text = _mix(base[0] if base else b'', tip[0], file.changes, rest), tip[1]
            files, was, now = {file.now: text}, file.was, file.now
        else:
            text = base and (base[0], tip[1] if tip else base[1])
            files, was, now = {file.was or file.now: text}, file.was, file.was
            if None not in (file.was, file.now) and file.was != file.now:
                files[file.now] = None
        self.guard(list(files))
        snapshots = self._places(files, file.now, file.found)
        point = dict(row=[file.was, file.now], was=was, now=now, base=self._store(file.base), tip=_image(text),
                     before=file.tip.image, at=file.path, turns=file.turns, command=file.command, group=(file.found or {}).get('group'))
        meta = dict(by='undo', review=point)
        if file.deleted:
            meta.update(attributes=list(file.deleted[:2]), group=file.deleted[2])
        outcome = self._write(state, files, snapshots, meta)
        state._drop(file)
        return outcome

    def _places(self, files, here, found):
        """What is on disk under each name to write. A new name must be free, or already hold the very same text: an
        undo of a move that was cut short had time to put it there, and only the other half is left to do."""
        snapshots = {}
        for path, pair in list(files.items()):
            snapshots[path], other = (found, None) if path == here else self.journal._observe(path)
            if other is not None:
                if other != pair or here is None:
                    raise _Taken(f'“{path}” is there again. Rename or remove it first.')
                del files[path], snapshots[path]
        return snapshots

    def _redo(self, _, item):
        journal, key = self.journal, item['id']
        state = _State(journal)  # another redo of the same request may have changed the same file
        point = state.undone.get(key)
        _require(point, 'This was already redone, or it can no longer be found.')
        here, there = point['now'], point['row'][1]
        file, base, was, found, pair = state._at(here), _Text(), None, None, None
        if here is not None:
            found, pair = journal._observe(here)
            _require(pair, GONE)
            base, was = _Text(pair=pair), here
            if file:
                _require(not file.row()['reason'], file.row()['reason'])
                _require(found['digest'] == file.found['digest'], STALE)
                base, was = file.base, file.was
        text = _inverse(journal._pair(point['before']), journal._pair(point['tip']), pair)
        files = {there or here: text}
        if None not in (here, there) and here != there:
            files[here] = None
        self.guard(list(files))
        snapshots = self._places(files, here, found)
        review = dict(row=[file.was, file.now] if file else None, was=was, now=there, base=self._store(base),
                      tip=_image(text), before=_image(pair), at=here or there, turns=point['turns'], command=point.get('command', False),
                      group=(found or {}).get('group'))
        meta = dict(by='redo', redoes=key, review=review)
        if here is None:
            meta['attributes'] = [key, point['at']]
            meta['group'] = point['group']
        return self._write(state, files, snapshots, meta)

    def _write(self, state, files, snapshots, meta):
        journal, key = self.journal, uuid4().hex
        gone = [path for path, pair in files.items() if pair is None]
        kept = [path for path, pair in files.items() if pair is not None]
        meta = dict(meta, description='', turn_id='', moves=[[gone[0], kept[0]]] if gone and kept else [],
                    kinds={path: meta['by'] for path in files}, additions=0, deletions=0)
        # The journal and the disk say whether it was written. What failed after that is a warning.
        landed, reason = journal._attempt(key, snapshots, files, meta)
        _require(landed, reason or STALE)
        # Folders that the Assistant made for a file go with it, if nothing else is in them.
        parents = {folder for path in gone for folder in accumulate(path.split('/')[:-1], '{}/{}'.format)}
        for folder in sorted(parents & state.made.keys(), key=len, reverse=True):
            with suppress(OSError, ValueError), journal._parent(folder) as (parent, leaf, _):
                if parent is not None:
                    journal._remove_empty(parent, leaf, state.made[folder])
        return dict(operation=key, path=next(iter(kept or gone)), warning=reason)


class _Taken(ValueError):
    """Another file has this name for now."""


# What the Assistant is told of the undos (`Command.tell_undone` in square_desktop.py)

class _Undone(_State):
    """What the user took back of the Assistant's edits and has not redone, whether from To review (`by: undo`) or from
    the card of an edit (`undone` in the edit's own record). Read from the journal alone: no text is compared, since
    this runs for each message."""

    def __init__(self, journal):
        self.cards, self.live, self.kept, self.own = [], {}, {}, {}
        super().__init__(journal)

    def _look(self, file):
        pass

    def _follow(self, file, text):
        file.tip = text

    def _add(self, record):
        super()._add(record)
        with suppress(*MALFORMED):  # a damaged record hides its own undo only
            self._count(record)

    def _count(self, record):
        """`live`: by file, the Assistant's edits that were not taken back whole. `kept`: those among them that a Keep
        covers, which an undo leaves. `own`: the names that the Assistant itself gave, with the turns."""
        if 'moved' in record:
            return
        key, live, kept = record['operation_id'], self.live, self.kept
        point = record.get('review') or record['metadata'].get('review')
        if point:
            old, new = point['row'] and (point['row'][1] or point['row'][0]), point['now']
            if 'review' in record:
                kept[old] = kept.get(old, set()) | live.get(old, set())
            elif key in self.undone:
                left, safe = live.pop(old, set()), kept.pop(old, set())
                whole = point['base']['digest'] == point['tip']['digest'] and point['was'] == new
                live[new or old], kept[new or old] = left & safe if whole else left, safe
            elif record['metadata']['by'] == 'redo' and all('current' in e for e in record['entries'].values()):
                live.setdefault(new or old or point['at'], set()).add(key)
            return
        meta, entries = record['metadata'], {p: e for p, e in record['entries'].items() if 'current' in e}
        if not meta.get('by'):
            for path in entries:
                self.own.setdefault(path, set()).add(meta.get('turn_id', ''))
        back = {}
        for src, dst in meta.get('moves', ()):
            if src in entries and dst in entries:
                if entries[dst].get('undone'):
                    back[dst] = src
                else:
                    for names in (live, kept):
                        names[dst] = names.pop(src, set()) | names.pop(dst, set())
        for path, entry in entries.items():
            if not entry.get('undone'):
                live.setdefault(path, set()).add(key)
            if 'undone' in entry and path not in back.values():
                self.cards.append(dict(path=path, back=back.get(path), place=back.get(path) or path,
                                       fact=[key, path, entry['current']['digest']]))

    def _rename(self, src, dst):
        super()._rename(src, dst)

        def moved(path):
            return dst + path[len(src):] if path == src or path.startswith(src + '/') else path

        self.live, self.kept = ({moved(path): keys for path, keys in names.items()} for names in (self.live, self.kept))
        for card in self.cards:
            card['place'] = moved(card['place'])

    def rows(self):
        """One row per file: `path`, `back` its name now if an undone move gave it back, `some` when only part of the
        Assistant's changes there were undone, `turns` those that named it, `facts` what a `.told` note writes down."""
        found = [*self.cards]
        for key, point in self.undone.items():
            old, now = point['row'] and point['row'][1], point['now']
            path = old or now
            found.append(dict(path=path, back=now if now and now != path else None, place=now or path,
                              fact=[key, '', point['tip']['digest']]))
        rows = {}
        for item in found:
            row = rows.setdefault((item['path'], item['back']), dict(path=item['path'], back=item['back'], some=False, facts=[]))
            row['some'] |= bool(self.live.get(item['place']))
            row['turns'] = [self.own.get(name, set()) for name in (item['path'], item['back']) if name]
            row['facts'].append(item['fact'])
        return sorted(rows.values(), key=lambda row: row['path'])


def untold(journal, answered):
    """The undos that no answered turn was told of. A turn stopped before its answer told nothing. A note that cannot be
    read counts for nothing: at worst, an undo is told twice."""
    with journal._locked():
        rows, told = _Undone(journal).rows(), []
        for note in journal.notes('.told'):
            with suppress(*MALFORMED):
                record = json.loads(note.read_bytes())
                if record['turn'] in answered:
                    told += record['facts']
    rows = [dict(row, facts=[fact for fact in row['facts'] if fact not in told]) for row in rows]
    return [row for row in rows if row['facts']]


def tell(journal, rows, turn):
    """Write down that this turn is told of these undos. It counts once the turn is answered."""
    with journal._locked(write=True):
        _persist(journal._path(uuid4().hex).with_suffix('.told'),
                 _encode(dict(turn=turn, facts=[fact for row in rows for fact in row['facts']])))
