# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A commit that the Assistant suggests: a message for the field of Changes, or a card with the files too.

A suggestion is a text kept for the page. It writes nothing, holds no ticket and starts no commit: the user's own click on
the card does, through the same signed request as any commit, whatever the permissions of the
conversation. The card holds the index and the files as they were when it was made, and goes out once they changed.
"""
from square_git_status import Status

from mathagent.tools import schema


TOOL = 'propose_commit'
POLICY = """
Use propose_commit when the user wants a commit or its message. Read the changes first. Only the user commits: say that the
suggestion awaits their decision, never that the commit is made.
"""
_CHANGED = 'The files changed since this was suggested.'


def tool():
    text = {'type': 'string'}
    return schema(TOOL, 'Suggest a commit in the linked folder. Nothing is staged or committed: the user reads it and '
                  'decides. Give the message alone to fill in the message field, or add files to suggest the whole commit.',
                  {'message': {**text, 'description': 'The whole commit message.'},
                   'files': {'type': 'array', 'items': text, 'description': 'Changed files to include besides those '
                             'already staged. A file named here goes whole, with what the user left unstaged '
                             'in it: do not name a file staged in part to commit only that part. An empty list means the '
                             'staged files alone.'}}, ['message'])


def suggest(command, args, key, scope, status: Status):
    """What the page shows, from the state of the folder now."""
    message, files = args.get('message'), args.get('files')
    if set(args) - {'message', 'files'} or not isinstance(message, str) or not message.strip() or '\0' in message \
            or files is not None and (not isinstance(files, list) or not all(isinstance(path, str) for path in files)):
        raise ValueError('Give a message, and optionally a list of files.')
    made = {'id': key, 'folder': scope['revision'], 'message': message.strip(), 'files': None, 'index': ''}
    if files is None:
        return made
    state = status.read()
    if state['state'] == 'untrusted':
        raise ValueError('The user has not turned on Git for this folder. They can do it in Changes. Suggest the message alone meanwhile.')
    if state['state'] != 'ready':
        raise ValueError(state['note'] or 'This folder is not a Git repository.')
    if state['conflicts'] or state['repo']['operation'] == 'rebase':
        raise ValueError('A merge or a rebase has to be finished by the user first.')
    rows, found = {row['path']: row for row in state['changes']}, []
    for path in dict.fromkeys(files):
        row = rows.get(path)
        if not command.inspection.files.allows(path) or row and row['secret']:
            raise ValueError(f'{path} cannot be suggested. The user can stage it.')
        if row is None or not row['can_stage']:
            raise ValueError(f'{path} has no change to stage. Check the current status.')
        found.append({'path': path, 'digest': row['digest'], 'status': row['status']})
    if not found and not state['staged'] and not state['outside'] and state['repo']['operation'] != 'merge':
        raise ValueError('Nothing is staged. Name the files to commit.')
    return dict(made, files=found, index=state['index'])


def shown(made, status):
    """The suggestion beside the state of the folder just read. `stale`: why its card can no longer commit."""
    if made is None or made['folder'] != status['folder']:
        return None
    stale = None
    if made['files'] is not None:
        rows = {row['path']: row for row in status['changes']}
        same = lambda file: file['path'] in rows and rows[file['path']]['digest'] == file['digest']
        if status['state'] != 'ready':
            stale = status['note'] or 'Git is not turned on for this folder.'
        elif status['index'] != made['index']:
            stale = 'The staged files changed since this was suggested.'
        elif not all(map(same, made['files'])):
            stale = _CHANGED
    return dict(made, stale=stale)
