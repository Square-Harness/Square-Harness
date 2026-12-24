# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What one real click does with Git in the linked folder: turn it on, stage, unstage, discard, commit, stop.

The bridge takes the request at the click and signs it. The native part keeps it with the ticket that this module gives
back once, chooses the command itself and checks again what is written here (commands/git.rs). No tool of the Assistant
leads here.

Each file goes only if it still has the digest that the user saw. The answer comes from the repository, read again. Once
something was done, a state that cannot be read is told beside it, and never as a failure.

A discard loses nothing. A text goes back to its staged version through the journal of the edits, which keeps what it
replaces (`git_undo`). Anything else goes to the trash of the system first, by the native part.
"""
import uuid

from mathagent.tools import MAX_BYTES
from square_git_status import native


ACTS = frozenset(('git_trust', 'git_stage', 'git_unstage', 'git_discard', 'git_undo', 'git_commit', 'git_stop'))

_OFF = 'Turn on Git for this folder first.'
_CHANGED = 'This changed since it was shown. Nothing was done to it.'
_DRAFT = 'This file has text that is not saved. Save it or undo it first.'
_LATER = 'This file changed since it was discarded, so that cannot be undone. Nothing was done to it.'
_ALONE = 'This file may hold secrets. Stage it on its own if you mean to.'


def _refused(code, note, path=None):
    return {'path': path, 'code': code, 'note': note}


def _entries(status, state, side, items, can):
    """What the native part must find again for each file, and the files that are no longer as they were shown."""
    rows = {row['path']: row for name in (('staged', 'outside') if side == 'staged' else ('changes', 'conflicts'))
            for row in state[name]}
    entries, refused = [], []
    for item in items:
        path, row = item['path'], rows.get(item['path'])
        if row is None or not row['digest'] or row['digest'] != item['digest']:
            refused.append(_refused('changed', _CHANGED, path))
        elif not row[can]:
            refused.append(_refused('denied', row['reason'] or 'This cannot be done to this file here.', path))
        elif can == 'can_discard' and row['draft']:
            refused.append(_refused('draft', _DRAFT, path))
        elif can == 'can_stage' and row['status'] == 'U' and row['secret'] and len(items) > 1:
            refused.append(_refused('denied', _ALONE, path))
        else:
            entries.extend(dict(entry, item=path) for entry in status.facts[side, path]['entries'])
    return entries, refused


def _kept(status, journal, entries):
    """Of the files to discard, those that the journal can give back, with the version to write. The native part leaves
    these to `_discard`, once it checked them as the others."""
    texts = {}
    for entry in entries:
        path, pairs = entry['item'], status.replaced(entry['item'])
        try:
            if pairs is None or pairs[0] == pairs[1]:
                raise ValueError
            journal.keeps(path, *pairs)
            texts[path], entry['text'] = pairs, True
        except (ValueError, OSError):
            pass  # to the trash
    return texts


def _discard(journal, texts, answer):
    for path, (before, after) in texts.items():
        operation = uuid.uuid4().hex
        try:
            seen = journal.snapshot(path)
            if journal.read(path, seen) != before:
                raise ValueError(_CHANGED)
            journal.apply(operation, {path: seen}, {path: after}, {
                'by': 'discard', 'description': '', 'turn_id': '', 'moves': [], 'kinds': {path: 'discard'}, 'additions': 0,
                'deletions': 0})
        except (OSError, ValueError) as error:
            if not journal.landed(operation):
                answer['refused'].append(_refused('changed', str(error), path))
                continue
        answer['done'].append(path)
        answer['operations'].append(operation)


def _undo(journal, status, operations, answer):
    for operation in operations:
        path = None
        try:
            path = journal.discarded(operation)
            if status.unsaved(path):
                answer['refused'].append(_refused('draft', _DRAFT, path))
                continue
            journal.undo(operation)
        except ValueError:
            answer['refused'].append(_refused('changed', _LATER, path))
            continue
        except OSError as error:
            answer['refused'].append(_refused('failed', str(error), path))
            continue
        answer['done'].append(path)


def act(client, chat, scope, request, status):
    """`status`: a reader of this folder (square_git_status.Status)."""
    verb, entries, refused, texts, journal = request['verb'], [], [], {}, status.journal
    answer = {'done': [], 'trashed': [], 'operations': [], 'refused': [], 'output': None, 'commit': None}
    if verb in ('git_stage', 'git_unstage', 'git_discard', 'git_commit'):
        items = request['all'] if verb == 'git_commit' else request['items']
        state = status.read()
        if state['state'] != 'ready':
            refused = [_refused('denied' if state['state'] == 'untrusted' else 'failed', state['note'] or _OFF)]
        elif items:
            can = {'git_unstage': 'can_unstage', 'git_discard': 'can_discard'}.get(verb, 'can_stage')
            entries, refused = _entries(status, state, 'staged' if verb == 'git_unstage' else 'changes', items, can)
            if verb == 'git_discard':
                texts = _kept(status, journal, entries)
        # A commit takes all that was shown, or is not made.
        stop = refused and (verb == 'git_commit' or not entries)
    else:
        stop = False
    if not stop:
        answer = native(client, chat, 'git_act', {'entries': entries, 'limit': MAX_BYTES}, scope['id'])
        # Its answer says that the click was real and that nothing holds the repository.
        answer.update(operations=[], refused=refused + answer['refused'])
        if verb == 'git_undo':
            _undo(journal, status, request['operations'], answer)
        elif all(one['path'] is not None for one in answer['refused']):
            left = {one['path'] for one in answer['refused']}
            _discard(journal, {path: pairs for path, pairs in texts.items() if path not in left}, answer)
    else:
        answer['refused'] = refused
    try:
        answer['status'] = status.read()
    except (OSError, ValueError) as error:
        note = f'This was done, but the state of the folder could not be read again: {error}'
        if not answer['done'] and not answer['commit']:
            note = f'The state of the folder could not be read: {error}'
        answer['status'] = {'folder': scope['revision'], 'state': 'unavailable', 'note': note, 'repo': None, 'index': '',
                            'staged': [], 'changes': [], 'conflicts': [], 'outside': [], 'problems': [], 'running': None,
                            'drafts': []}
    return answer
