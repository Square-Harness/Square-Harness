# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What one real click does with Git in the linked folder: turn it on, stage, unstage, discard, commit, stop, change or
create a branch, replace or undo the last commit, take one side of a file in conflict, give up a merge, fetch, pull, push.

The bridge takes the request at the click and signs it. The native part keeps it with the ticket that this module gives
back once, chooses the command itself and checks again what is written here (commands/git.rs). No tool of the Assistant
leads here.

Each file goes only if it still has the digest that the user saw. The answer comes from the repository, read again. Once
something was done, a state that cannot be read is told beside it, and never as a failure.

A discard loses nothing. A text goes back to its staged version, whole or one change of it, through the journal of the
edits, which keeps what it replaces (`git_undo`, and `Status.discards` for as long as the journal lasts). Anything else
goes to the trash of the system first, by the native part. So does what one side of a conflict replaces. A merge that is given
up leaves its files in Git's stash.
"""
from base64 import b64encode
from contextlib import suppress
import os
import uuid

from mathagent.tools import MAX_BYTES
from square_git_status import _PART, native


ACTS = frozenset(('git_trust', 'git_stage', 'git_unstage', 'git_discard', 'git_undo', 'git_commit', 'git_stop',
                  'git_switch', 'git_branch', 'git_amend', 'git_uncommit', 'git_take', 'git_abort', 'git_fetch',
                  'git_pull', 'git_push'))

_OFF = 'Turn on Git for this folder first.'
_CHANGED = 'This changed since it was shown. Nothing was done to it.'
_DRAFT = 'This file has text that is not saved. Save it or undo it first.'
_LATER = 'This file changed since it was discarded, so that cannot be undone. Nothing was done to it.'
_UNSURE = 'Square could not tell whether this was written. Look at this file before you go on.'
_TAKEN = ' Git already counts this file as resolved, with the version you chose.'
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
        elif row['draft'] and (can == 'can_discard' or row['status'] == 'C'):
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
            if not os.access((journal.root / path).parent, os.W_OK):  # the native part says so before it does anything
                raise ValueError
            journal.snapshot(path)  # not a file with an access list or another name, which Git replaces all the same
            texts[path], entry['text'] = pairs, True
        except (ValueError, OSError):
            pass  # to the trash
    return texts


def _part(status, journal, verb, entries, item):
    """One change of one file: the text it gives goes to the index with its entry, or to the disk through the journal."""
    path, change = item['path'], item['change']
    side = 'staged' if verb == 'git_unstage' else 'changes'
    row = next((row for row in status.rows[side] if row['path'] == path), None)
    if row is None:  # in conflict, or outside the linked folder
        raise ValueError(_PART)
    old, new = status.part(row, side, change, discard=verb == 'git_discard')
    if verb != 'git_discard':
        entries[0]['content'] = b64encode(new).decode()
        return {}
    mode = status.mode(path)
    journal.keeps(path, (old, mode), (new, mode))
    journal.snapshot(path)
    entries[0]['text'] = True
    return {path: ((old, mode), (new, mode))}


def _discard(journal, texts, answer, taken=None):
    after_take = _TAKEN if taken else ''
    for path, (before, after) in texts.items():
        operation = uuid.uuid4().hex
        try:
            written, reason = journal.discard(operation, path, before, after, taken)
        except (OSError, ValueError):
            answer['refused'].append(_refused('changed', _CHANGED + after_take, path))
            continue
        if not written:
            answer['refused'].append(_refused('failed', (reason or _UNSURE) + after_take, path))
            continue
        answer['done'].append(path)
        answer['operations'].append(operation)


def _conflicts(journal, status, operations):
    """The conflicts to put back in Git, for the texts that will come back."""
    found = []
    for operation in operations:
        with suppress(OSError, ValueError):  # `_undo` says why
            if not status.unsaved(journal.discarded(operation)) and (conflict := journal.discarded_conflict(operation)):
                found.append(conflict)
    return found


def _undo(journal, status, operations, answer):
    left = {one['path'] for one in answer['refused']}  # the text would come back without its conflict
    for operation in operations:
        path = None
        try:
            path = journal.discarded(operation)
            if path in left:
                continue
            if status.unsaved(path):
                answer['refused'].append(_refused('draft', _DRAFT, path))
                continue
            written, reason = journal.give_back(operation)
        except ValueError:
            answer['refused'].append(_refused('changed', _LATER, path))
            continue
        except OSError as error:
            answer['refused'].append(_refused('failed', error.strerror or str(error), path))
            continue
        if written:
            answer['done'].append(path)
        else:
            answer['refused'].append(_refused('failed', reason or _UNSURE, path))


def act(client, chat, scope, request, status):
    """`status`: a reader of this folder (square_git_status.Status)."""
    answer, sent = {'done': [], 'trashed': [], 'operations': [], 'refused': [], 'output': None, 'commit': None,
                    'branch': None, 'undone': None, 'abandoned': None, 'server': None}, []
    try:
        answer = _act(client, chat, scope, request, status, answer, sent)
    finally:
        if not sent:  # the native part forgets this click
            with suppress(OSError, ValueError):
                client.request(chat=chat, action='git_act', model='', id=scope['id'], submission=None)
    try:
        answer['status'] = status.read()
    except (OSError, ValueError) as error:
        note = f'This was done, but the state of the folder could not be read again: {error}'
        if not any(answer[what] for what in ('done', 'commit', 'branch', 'undone', 'abandoned', 'server')):
            note = f'The state of the folder could not be read: {error}'
        answer['status'] = {'folder': scope['revision'], 'state': 'unavailable', 'note': note, 'repo': None, 'index': '',
                            'staged': [], 'changes': [], 'conflicts': [], 'outside': [], 'problems': [], 'running': None,
                            'drafts': []}
    return answer


def _act(client, chat, scope, request, status, answer, sent):
    verb, entries, refused, texts, journal = request['verb'], [], [], {}, status.journal
    if verb in ('git_stage', 'git_unstage', 'git_discard', 'git_take', 'git_commit'):
        items = request['all'] if verb == 'git_commit' else request['items']
        state = status.read()
        if state['state'] != 'ready':
            refused = [_refused('denied' if state['state'] == 'untrusted' else 'failed', state['note'] or _OFF)]
        elif items:
            can = {'git_unstage': 'can_unstage', 'git_discard': 'can_discard'}.get(verb, 'can_stage')
            entries, refused = _entries(status, state, 'staged' if verb == 'git_unstage' else 'changes', items, can)
            part = next((item for item in items if item.get('change')), None)
            if part and not refused:
                try:
                    texts = _part(status, journal, verb, entries, part)
                except (OSError, ValueError) as error:
                    entries, refused = [], [_refused('denied', str(error), part['path'])]
            elif verb == 'git_take' and not refused:
                path = items[0]['path']
                row = next((row for row in state['conflicts'] if row['path'] == path), None)
                if row is None or row['sides'] is None:
                    entries, refused = [], [_refused('denied', 'Use Git in a terminal to choose a version of this file.', path)]
                else:
                    status.take(path, request['side'])
                    entries = [dict(entry, item=path) for entry in status.facts['changes', path]['entries']]
                    texts = _kept(status, journal, entries)
            elif verb == 'git_discard':
                texts = _kept(status, journal, entries)
        # A commit takes all that was shown, or is not made.
        stop = refused and (verb == 'git_commit' or not entries)
    else:
        stop = False
    if not stop:
        sent.append(True)
        drafts = sorted(status.drafts.values()) if verb in ('git_switch', 'git_abort', 'git_pull') else []
        answer = native(client, chat, 'git_act', {
            'entries': entries, 'limit': MAX_BYTES, 'drafts': drafts,
            'conflicts': _conflicts(journal, status, request['operations']) if verb == 'git_undo' else []}, scope['id'])
        taken = answer.pop('taken', None)
        # Its answer says that the click was real and that nothing holds the repository.
        answer.update(operations=[], refused=refused + answer['refused'])
        if verb == 'git_undo' and all(one['path'] is not None for one in answer['refused']):
            _undo(journal, status, request['operations'], answer)
        elif verb != 'git_undo' and all(one['path'] is not None for one in answer['refused']):
            left = {one['path'] for one in answer['refused']}
            _discard(journal, {path: pairs for path, pairs in texts.items() if path not in left}, answer, taken)
    else:
        answer['refused'] = refused
    return answer
