# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local change cards. The Assistant can draft, the trusted card chooses a subset."""
from contextlib import nullcontext, suppress
from dataclasses import dataclass, field
from hashlib import sha256
import json
from pathlib import Path
import shutil
import stat
import threading
import time
import uuid

from mathagent.source_views.changes import Proposal, propose
from mathagent.tools import schema
from square_files import FilesError, generated, same_name
from square_folder import ACTS, Folder, OF_FILE, VERBS as FOLDER_VERBS, refusal, shown, stamp, within
from square_git import Git, GitError
import square_commit
import square_git_status
import square_git_write
from square_journal import Journal, MALFORMED, owner, private_folder
import square_review
import square_review_state as review_state
import square_snapshot


POLICY = """
Prefer propose_changes for linked text edits. Read the current working source before editing it.
Use apply=true for requested implementation. This call waits for review when needed.
Continue the task from the returned receipt. Use apply=false for a draft only.
A proposal or patch does not change a file. Report only the paths confirmed by a receipt.
Do not repeat a pending or failed change through a command. The user reviews what a command changed in a separate list.
"""


def tool():
    text = {'type': 'string'}
    edit = {'type': 'object', 'properties': {'old': text, 'new': text},
            'required': ['old', 'new'], 'additionalProperties': False}
    operation = {'type': 'object', 'properties': {
        'kind': {'type': 'string', 'enum': ['create', 'edit', 'move', 'delete']},
        'path': text, 'to': text, 'content': text, 'patch': text,
        'edits': {'type': 'array', 'items': edit},
        'depends_on': {'type': 'array', 'items': text, 'description': 'Other paths required in full.'}},
        'required': ['kind', 'path'], 'additionalProperties': False}
    return schema('propose_changes', 'Draft one change set using relative paths. For edits supply unique '
                  'old/new text pairs, whole content or exact single-file unified hunks. Create with content. '
                  'Move to an absent path using to. Read working lines first with inspect_repository. '
                  'Read the entire file for a replacement, patch, move or deletion. '
                  'Plans and reviews are export only.',
                  {'description': {**text, 'description': 'What the edits do, in a short line of plain text. '
                                   'The user reads it as their title.'},
                   'operations': {'type': 'array', 'items': operation},
                   'apply': {'type': 'boolean', 'description': 'Request application under desktop permissions.'}},
                  ['description', 'operations'])


def _paths(operations):
    if not isinstance(operations, list) or not operations:
        raise ValueError('Specify at least one operation.')
    for op in operations:
        if not isinstance(op, dict):
            raise ValueError('Invalid change operation.')
        yield op.get('path'), op.get('kind') == 'create', op
        if 'to' in op:
            yield op['to'], True, op


def _versions(reader, operations):
    images = {}
    for path, absent, op in _paths(operations):
        if not reader.files.allows(path):
            raise FilesError('denied')
        if not absent and path not in reader.working_reads:
            raise ValueError('Read the existing file in the working view before proposing this change.')
        try:
            data, stamp = reader.files.read_version(path)
        except FilesError as e:
            if not absent or e.code != 'missing':
                raise
            images[path] = None
        else:
            if absent:
                raise ValueError('The destination already exists. Choose a new path.')
            version, ranges = reader.working_reads[path]
            if version != ('sha256:' + sha256(data).hexdigest(), stamp):
                raise FilesError('stale')
            lines = reader._file_at('working', path, data).lines
            if ranges != [(0, len(lines))]:
                excerpts = [''.join(lines[start:end]) for start, end in ranges]
                edits = op.get('edits') if op.get('kind') == 'edit' else None
                if not (isinstance(edits, list) and edits and all(
                        isinstance(e, dict) and isinstance(e.get('old'), str)
                        and any(e['old'].replace('\r\n', '\n').replace('\r', '\n') in text for text in excerpts)
                        for e in edits)):
                    raise ValueError('Read the remaining working lines or edit only an observed excerpt.')
            images[path] = data, stat.S_IMODE(stamp[1])
    return images


def _existing(reader, paths):
    """The files with changes not committed yet, the user's or those of an earlier edit.

    Advisory: a file left out is not known to be clean, since Git may have told only a part, or nothing."""
    try:
        labels = ('staged', 'unstaged', 'untracked', 'conflicted')
        return {item['path']: ', '.join(label for label in labels if item[label])
                for item in reader.git.change_labels(paths)}
    except (GitError, OSError, FilesError):
        return None


@dataclass
class Draft:
    chat: str
    turn: str
    epoch: str
    scope: dict
    proposal: Proposal
    existing: dict | None
    writable: bool
    before: dict
    origin: square_review.Origin
    asked: list = field(default_factory=list)  # the operations, to compute them again on the text the user saves
    warning: str = ''
    reason: str = ''  # why this edit needs the user, which no new computation of it changes
    failure: str = ''
    reader: object = None
    preflight: bool = False
    held: bool = False  # applies on its own once the unsaved text in its files is saved
    typed: list = field(default_factory=list)  # those of its files with unsaved text, as the card last heard
    rebased: bool = False  # its files had other changes meanwhile
    parts: dict = field(default_factory=dict)  # the parts of its earlier computations, and their rank
    discarded: bool = False
    resolved: threading.Event = field(default_factory=threading.Event)
    result: dict | None = None

    def preview(self, selection=None):
        candidate = self.proposal.select(selection)
        rows = candidate.view['files']
        for row in rows:
            row['existing'] = self.existing.get(row['path'], '') if self.existing is not None else None
        return dict(**candidate.view, turn_id=self.turn, status='declined' if self.discarded else 'proposed',
                    digest=candidate.digest, waiting=self.reader is not None, preflight=self.preflight,
                    warning=self.warning, paths=list(candidate.files), writable=self.writable, can_undo=False,
                    typed=self.typed,
                    moves=[[op.path, op.to] for op in self.proposal.operations if op.to],
                    additions=sum(r['additions'] for r in rows), deletions=sum(r['deletions'] for r in rows))


def _parts(proposal):
    return [part for op in proposal.operations for part in op.options()]


def _overlap(scope, paths):
    root, storage = Path(scope['root']), Path(scope['storage'])
    return [str((root / p).relative_to(storage)) for p in paths if (root / p).is_relative_to(storage)]


def _location(root, path):
    return same_name(str(Path(root) / path))


def _draft_location(scope, folders, draft):
    """Where the file of a draft is. The page names one of a linked folder `folder:<revision>:<path>` (linkedKey in
    router.ts): the same folder has another revision in each conversation, and each time it is linked."""
    kind, _, rest = draft.partition(':')
    revision, found, path = rest.partition(':')
    if kind != 'folder' or not found:
        return _location(scope['storage'], draft)
    return _location(folders.get(revision, scope['root']), path)


def _edited(scope, paths, drafts, folders):
    """Whether one of these paths of the linked folder has unsaved changes in the viewer."""
    targets = {_location(scope['root'], path) for path in paths}
    return any(isinstance(draft, str) and _draft_location(scope, folders, draft) in targets for draft in drafts)


def _buffers(scope, paths, known=(), folders=None):
    """Refuse to write over unsaved changes. The window lists them with each decision. `known`: those it last told,
    for an edit applied without it."""
    drafts = (scope.get('request') or {}).get('drafts')
    if not isinstance(drafts, list):
        if _overlap(scope, paths):
            raise ValueError('Check unsaved files in Square before applying this change.')
        drafts = known
    if _edited(scope, paths, drafts, folders or {}):
        raise ValueError('Save or discard your unsaved changes in Square first.')


# These filenames have defined execution or installation semantics even
# without a Unix executable bit. This is a review policy, not a sandbox.
_BUILD_INPUTS = frozenset({
    'makefile', 'gnumakefile', 'cmakelists.txt', 'meson.build', 'build.gradle', 'build.gradle.kts',
    'settings.gradle', 'settings.gradle.kts', 'pom.xml', 'dockerfile', 'containerfile', 'justfile',
    'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'pipfile',
    'cargo.toml', 'build.rs', 'go.mod', 'gemfile', 'rakefile', 'composer.json', 'package.swift',
})


def _care(op):
    """Why the user reviews this operation even where routine edits apply on their own. Empty for a routine one."""
    if op.kind == 'delete':
        return f'it deletes {op.path}'
    for path in filter(None, (op.path, op.to)):
        *folders, name = path.casefold().split('/')
        if any(part.startswith('.') for part in (*folders, name)):
            return f'{path} is hidden'
        if name in _BUILD_INPUTS:
            return f'{path} sets up a build or an installation'
    if op.before and op.before[1] & 0o111:
        return f'{op.path} is a program'
    if op.before and not op.before[1] & 0o200:
        return f'{op.path} is read-only'
    return ''


def _automatic(scope, draft, review_reason):
    if not draft.writable or review_reason:
        return False
    if scope['mode'] == 'full':
        return True
    if scope['mode'] != 'auto' or not scope['allow_edits']:
        return False
    for op in draft.proposal.operations:
        if care := _care(op):
            draft.warning = draft.reason = f'This is not a routine edit: {care}.'
            return False
    return True


def _display_status(record):
    # An edit that landed whole, undone in part or not, can later be superseded, by Square or by
    # the user. Leave the journal's stricter conflict and undo logic intact.
    # An entry that cannot be read names no file: nothing says that it landed.
    if (record['status'] == 'needs_recovery' and record['files'] and not record.get('recovery_path')
            and all(f['status'] == 'undone' or f['can_undo'] and f['status'] != 'unknown' for f in record['files'])):
        return 'changed'
    return record['status']


def _receipt(record):
    meta = record['metadata']
    rows = []
    for item in record['files']:
        row = dict(item, kind=meta['kinds'][item['path']])
        row['status'] = item['status'].replace('_', ' ').capitalize()
        rows.append(row)
    view = dict(meta, id=record['operation_id'], status=_display_status(record),
                paths=[r['path'] for r in rows], files=rows, writable=False,
                can_undo=any(r['can_undo'] for r in rows))
    if record.get('recovery_path'):
        view['warning'] = 'A file may need manual recovery. Retained copy at ' + record['recovery_path']
    elif view['status'] == 'changed':
        changed = [f['path'] for f in record['files'] if f['status'] == 'conflict']
        view['warning'] = f'{", ".join(changed)} {"has" if len(changed) == 1 else "have"} changed since this edit.'
    elif record['status'] == 'needs_recovery':
        view['warning'] = 'Some files changed or could not be verified. Check each outcome before continuing.'
    return view


def _message(record):
    if record.get('reason'):
        return ('Nothing was undone. ' if record['status'] == 'applied' else 'No changes were applied. ') + record['reason']
    return {'applied': 'Applied the selected changes.', 'undone': 'Changes undone.',
            'unchanged': 'No changes were applied.', 'partial': 'Some changes remain applied.',
            'changed': 'Done. Some files have changed since this edit.'}.get(
                _display_status(record), 'Some files need recovery. The edit says what happened to each.')


def _outcome(record):
    """What the card is told: `reason` when nothing was written, since the line of the edit cannot say why."""
    return {'message': _message(record), **({'reason': record['reason']} if record.get('reason') else {})}


def erase(profile, storage, chat):
    """Remove the journals of a deleted conversation, for every folder it was linked to. Returns how many could not be."""
    whose, left = owner(storage, chat), 0
    for path in Path(profile).glob('changes-*'):
        try:
            try:
                mine = (path / 'chat').read_text() == whose
            except FileNotFoundError:
                # A journal from before this mark: its name comes from the conversation and from the folder it records.
                mine = False
                for note in path.glob('*.json'):
                    with suppress(*MALFORMED):
                        record = json.loads(note.read_bytes())
                        mine = private_folder(profile, storage, chat, record['root'], record['folder']) == path
                        break
            if mine:
                path.rename(path.with_name('erased-' + uuid.uuid4().hex))  # at once: it can no longer be read halfway
        except (OSError, ValueError):
            left += 1
    for path in Path(profile).glob('erased-*'):  # and those an interruption left
        try:
            shutil.rmtree(path)
        except OSError:
            left += 1
    return left


class Changes:
    def __init__(self, client):
        self.client = client
        self.lock = threading.RLock()
        self.pending = {}
        self.origins = {}
        self.commits = {}  # the last commit that the Assistant suggested, by conversation (square_commit.py)
        self.folder = Folder()
        # What the window last told of its unsaved changes, and the folder of each revision it may name in them.
        self.drafts, self.told = [], ('', 0)
        self.folders = {}
        self.places = {}  # the conversation and the folder itself, by revision
        self.started, self.recovered = time.time_ns(), set()  # the journals looked at for a command cut short
        self.telling = threading.Lock()  # not `lock`: a read never waits for an edit being applied

    def clear(self, chat=None):
        self.folder.clear(chat)
        with self.lock:
            self.commits = {key: made for key, made in self.commits.items() if chat is not None and key != chat}
            self.pending = {key: draft for key, draft in self.pending.items()
                            if chat is not None and draft.chat != chat}
            self.origins = {key: origin for key, origin in self.origins.items()
                            if chat is not None and origin.chat != chat}

    def _request(self, chat, action, ticket=None):
        return self.client.request(chat=chat, action=action, model='', id=ticket or uuid.uuid4().hex)

    def _notify_outcome(self, chat):
        # A failed UI refresh must not turn a journaled write into a failed
        # tool call or mask the original exception. Initial publication and
        # all authorization checks still require an acknowledgement.
        try:
            self._request(chat, 'change_event')
        except (OSError, ValueError):
            pass

    def _journal(self, chat, scope, draft=None, live=None, before_write=None):
        from mathagent.gui import store

        def verify():
            if scope.get('left'):
                self._request(chat, 'change_left', scope['id'])
            elif self._request(chat, 'change_scope')['epoch'] != scope['epoch']:
                raise ValueError('The linked folder or permissions changed.')
            if not all(store.load_settings(Path(scope['storage']))['read'].values()):
                raise ValueError('Check workspace read permissions first.')
            if draft:
                self._check(draft, scope)
            if live:
                live.authorize()

        return Journal(private_folder(scope['profile'], scope['storage'], chat, scope['root'], scope['folder']),
                       Path(scope['root']), tuple(scope['identity']), verify, folder=scope['folder'],
                       before_write=before_write, owner=owner(scope['storage'], chat))

    def _check(self, draft, scope):
        if draft.epoch != scope['epoch'] or draft.scope['binding'] != scope['binding']:
            raise ValueError('The folder or permission changed. Propose the change again.')
        self.client.verify_scope(draft.chat, draft.turn, draft.scope, Path(scope['storage']))

    def propose(self, command, args, operation_id, review_reason, *, waiting=None):
        reader = command.inspection
        reader.authorize()
        if (not isinstance(args, dict) or set(args) - {'description', 'operations', 'apply'}
                or type(args.get('apply', False)) is not bool or not isinstance(args.get('description'), str)
                or not args.get('operations') or not operation_id):
            raise ValueError('Supply a description and a list of changes.')
        chat = command.chat
        scope = self._request(chat, 'change_scope')
        images = _versions(reader, args['operations'])
        journal = self._journal(chat, scope, live=reader)
        before = {path: journal.snapshot(path) for path in images}
        for path, image in images.items():
            if journal.read(path, before[path]) != image:
                raise FilesError('stale')
            if image is not None:
                _, stamp = reader.working_reads[path][0]
                snap = before[path]
                if (snap['identity'], snap['changed'], snap['modified']) != (stamp[0][1], stamp[3], stamp[4]):
                    raise FilesError('stale')
        proposal = propose(args['description'], args['operations'], images, reader._source('working'),
                           task_id=command.turn_id)
        draft = Draft(chat, command.turn_id, scope['epoch'], reader.scope, proposal, _existing(reader, images),
                      not command.read_only, before, square_review.Origin.capture(command, scope),
                      warning=review_reason or '', reason=review_reason or '', asked=args['operations'])
        view = draft.preview()
        reader.authorize()
        with self.lock:
            self._check(draft, scope)
            if operation_id in self.pending or operation_id in self.origins:
                raise ValueError('These edits were already proposed.')
            if args.get('apply') and draft.writable:
                # Only a live interactive call has a consumer for the decision.
                if waiting is not None:
                    draft.reader = reader
                if _automatic(scope, draft, review_reason):
                    if not _overlap(scope, draft.before) and not _edited(scope, draft.before, self.drafts, self.folders):
                        self._apply(scope, operation_id, draft, proposal.select(), reader)
                        return draft.result
                    # The trusted window must first report any open or parked editor drafts.
                    draft.preflight = draft.reader is not None
            draft.typed = [path for path in draft.before if _edited(scope, [path], self.drafts, self.folders)]
            self.pending[operation_id] = draft
            try:
                self._request(chat, 'change_event')
            except (OSError, ValueError):
                del self.pending[operation_id]
                raise
        if draft.reader is not None:
            return self._wait(command, operation_id, draft, waiting)
        return dict(id=operation_id, status='proposed', paths=view['paths'],
                    message='The user can read these edits in the conversation. No file was changed.')

    def _wait(self, command, key, draft, waiting):
        # Release the inference slot and the card lock. Only the original
        # tool call consumes the decision, even if a click is retried.
        try:
            with waiting():
                command.progress('changes')
                while not draft.resolved.wait(0.25):
                    if command.cancel.is_set():
                        raise KeyboardInterrupt
                    with self.lock:
                        if draft.resolved.is_set():
                            break
                        if self.pending.get(key) is not draft:
                            raise ValueError('This proposal is no longer active.')
                        draft.reader.authorize()
                        self._check(draft, self._request(draft.chat, 'change_scope'))
                return draft.result
        finally:
            command.progress(None)
            with self.lock:
                if self.pending.get(key) is draft:
                    del self.pending[key]
                    self._notify_outcome(draft.chat)

    def _apply(self, scope, key, draft, candidate, live=None):
        if not draft.writable:
            raise ValueError('This Code request permits preview and export only.')
        try:
            return self._write(scope, key, draft, candidate, live)
        except (OSError, ValueError) as exc:
            # The card is drawn again after this event, so the proposal has to carry the reason.
            draft.failure = draft.warning = getattr(exc, 'strerror', None) or str(exc)
            raise
        finally:
            self._notify_outcome(draft.chat)

    def _rebase(self, chat, scope, draft):
        """Compute a waiting edit again on the text its files have now, once the user saved theirs. Each place it changes
        must still be there, once. None when nothing changed, False when it cannot be done. What rewrites or deletes a whole file is left as it is: it would
        take the user's text with it, and applying it says that the file changed."""
        journal = self._journal(chat, scope, draft, draft.reader)
        before = {path: journal.snapshot(path) for path in draft.before}
        moved = {path for path in before if before[path] != draft.before[path]}
        if not moved or draft.discarded:
            return None
        for op in draft.asked:
            if {op.get('path'), op.get('to')} & moved and not op.get('edits'):
                draft.warning = 'You changed this file since. Skip this edit, then ask for it again.'
                return False
        try:
            proposal = propose(draft.proposal.description, draft.asked,
                               {path: journal.read(path, before[path]) for path in before},
                               draft.proposal.source_id, task_id=draft.turn)
        except ValueError:
            draft.warning = 'Your text changed where this edit applies. Skip it, then ask for it again.'
            return False
        old, new = _parts(draft.proposal), _parts(proposal)
        # The same parts in the same order, at other lines: what the user chose among them still holds.
        draft.parts = {**draft.parts, **{part: i for i, part in enumerate(old)}} if len(old) == len(new) else {}
        draft.proposal, draft.before, draft.rebased, draft.warning, draft.failure = proposal, before, True, draft.reason, ''
        return True

    def _resume(self, chat, scope):
        """An edit that only waited for the unsaved text of its files goes on once it is saved."""
        moved = False
        for draft in self.pending.values():
            if draft.chat != chat or draft.reader is None:
                continue
            typed = [path for path in draft.before if _edited(scope, [path], self.drafts, self.folders)]
            moved, draft.typed = moved or typed != draft.typed, typed  # its card says so, and is drawn again
            if typed or not draft.held:
                continue
            draft.held, moved = False, True
            try:
                if self._rebase(chat, scope, draft) is not False:
                    draft.preflight, draft.warning = True, draft.reason
            except (OSError, ValueError) as exc:  # this one waits for the user, the others go on
                draft.warning = str(exc)
        if moved:
            self._request(chat, 'change_event')

    def _write(self, scope, key, draft, candidate, live):
        _buffers(scope, candidate.files, self.drafts, self.folders)
        def verify_path(path):
            if git.ignored([path]):
                raise ValueError('The ignore rules now exclude a selected file.')

        journal = self._journal(draft.chat, scope, draft, live or draft.reader, verify_path)
        changes = candidate.ordered_operations
        owners = {option: op.path for op in changes for option in op.options()}
        offered = sum(len(op.options()) for op in draft.proposal.operations)
        meta = dict(description=draft.proposal.description, turn_id=draft.turn,
                    dependencies={op.path: sorted({owners[dep] for dep in op.depends_on})
                                  for op in changes if op.depends_on},
                    moves=[[op.path, op.to] for op in changes if op.to],
                    kinds={p: op.kind for op in changes for p in (op.path, op.to) if p},
                    digest=candidate.digest, automatic=live is not None, parts=[len(candidate.selected_ids), offered],
                    additions=sum(r['additions'] for r in candidate.view['files']),
                    deletions=sum(r['deletions'] for r in candidate.view['files']))
        git = Git(journal.root, journal.files.allows, lambda: None, identity=journal.identity,
                  page_size=1, read_working=None)
        if git.ignored(candidate.files):
            raise ValueError('The ignore rules now exclude a selected file.')
        record = journal.apply(key, {p: draft.before[p] for p in candidate.files}, candidate.files, meta)
        draft.origin.proof = draft.origin.receipt_digest(record)
        self.origins[key] = draft.origin
        draft.result = dict(id=key, status=record['status'], message=_message(record), files=record['files'])
        if draft.rebased:
            draft.result['message'] += ' These files had other changes meanwhile: read them again before editing them.'
        if candidate.digest != draft.proposal.select().digest:
            draft.result.update(partial_selection=True,
                                message='Only the selected changes were approved. Reinspect before continuing. '
                                        'Do not reapply omitted edits.')
        self.pending.pop(key, None)
        draft.resolved.set()
        return record

    def history(self, reader, turns):
        """Historical outcomes for the same project. Never grant current check evidence."""
        with self.lock:
            chat = reader.command.chat
            scope = self._request(chat, 'change_scope')
            reader.authorize()
            if scope['binding'] != reader.scope['binding']:
                raise ValueError('The linked folder changed.')
            records = self._journal(chat, scope, live=reader).list()
            return [dict(status=_display_status(r), files=[dict(path=f['path'], status=f['status']) for f in r['files']])
                    for r in reversed(records) if r['metadata']['turn_id'] in turns]

    def undone(self, command, told=None):
        """What the user undid in the folder of this message and the Assistant was not told (square_review_state.py).
        `told`: write down that this turn is told of these."""
        import square_review_state as state
        scope = self._request(command.chat, 'change_scope')
        if (scope['binding'], scope['root']) != (command.scope['binding'], command.scope['root']):
            raise ValueError('The linked folder changed.')
        journal = self._journal(command.chat, scope)
        return state.untold(journal, command.answered) if told is None else state.tell(journal, told, command.turn_id)

    def applied_paths(self, command):
        """Only live, landed structured changes are check inputs. Never scan chat history."""
        reader = command.inspection
        if not reader or not command.fresh or command.read_only:
            return []
        with self.lock:
            selected = [(key, origin) for key, origin in self.origins.items()
                        if origin.chat == command.chat and origin.turn == command.turn_id
                        and origin.same_recipient(command)]
            if not selected:
                return []
            scope = self._request(command.chat, 'change_scope')
            journal = self._journal(command.chat, scope, live=reader)
            paths = set()
            for key, origin in selected:
                if not origin.matches(command.chat, scope):
                    continue
                record = journal.inspect(key)
                if origin.receipt_digest(record) == origin.proof:
                    paths.update(row['path'] for row in record['files']
                                 if row['status'] in {'applied', 'partial'} and reader.files.allows(row['path']))
            return sorted(paths)

    def review(self, command, token):
        with self.lock:
            for key, origin in self.origins.items():
                if token and origin.token == token and origin.chat == command.chat:
                    scope = self._request(command.chat, 'change_scope')
                    journal = self._journal(command.chat, scope, live=command.inspection)
                    return square_review.consume(self.client, command, scope, origin, journal, key, token)
        raise ValueError('This review expired. Select an applied change again.')

    def review_failed(self, command):
        # A retry is only an invitation to reopen the preview. It carries
        # neither the old token nor the right to make another model call.
        with self.lock:
            origin = self.origins.get(command.review_snapshot['id'])
            if origin and origin.chat == command.chat and origin.review_turn == command.turn_id:
                origin.retry = True

    def redeem(self, chat, ticket):
        scope = self._request(chat, 'change_card', ticket)
        request = scope['request']
        self._told(chat, scope, request)
        if scope.get('left'):
            # The folder of this file is no longer linked. The native part names it for this one save, and links nothing.
            if request['verb'] != 'save' or not request['sha256']:
                raise ValueError('Link this folder again to do that.')
            result = self.folder.save(request, self._journal(chat, scope))
            return dict(result, folder=scope['revision'], folder_name=Path(scope['root']).name)
        if request['verb'] == 'drafts':
            with self.lock:
                self._resume(chat, scope)
        # A read decides nothing. Never make an approval or an undo wait for it.
        # Nor for a commit, which lasts as long as its hooks do. The native part orders the writes of one repository.
        # Nor for LaTeX: only the PDF is written, under the journal's own lock.
        free = {'compile'} | FOLDER_VERBS | square_git_status.VERBS | square_git_write.ACTS | review_state.READS
        with nullcontext() if request['verb'] in free else self.lock:
            try:
                result = self._action(chat, scope, request)
            except OSError:
                raise ValueError('Unable to verify the change. Check the linked folder.') from None
            # What the user did is done: the folder unlinked since then does not make it a failure.
            if request['verb'] not in ACTS | review_state.ACTS | square_git_write.ACTS and self._request(chat, 'change_scope')['epoch'] != scope['epoch']:
                raise ValueError('The linked folder changed. Refresh Changes.')
            return result

    def _told(self, chat, scope, request):
        with self.telling:
            self.folders[scope['revision']] = scope['root']
            if not scope.get('left'):
                self.places[scope['revision']] = self._place(chat, scope)
            drafts, page, order = (request.get(key) for key in ('drafts', 'page', 'order'))
            # Only the page's own requests are numbered. Two can arrive in the other order, and `page` changes when the
            # window reloads.
            if isinstance(drafts, list) and isinstance(page, str) and type(order) is int \
                    and (page != self.told[0] or order > self.told[1]):
                self.drafts, self.told = drafts, (page, order)

    @staticmethod
    def _place(chat, scope):
        """The very folder a conversation is linked to: its path, and what the native part identifies it by."""
        return chat, scope['root'], scope.get('folder') or tuple(scope['identity'])

    def earlier(self, chat, scope):
        """The other revisions under which this conversation was linked to this same folder. Each link gives a new one."""
        with self.telling:
            here = self._place(chat, scope)
            return [revision for revision, place in self.places.items() if place == here and revision != scope['revision']]

    def _around(self, chat, scope):
        """The revisions under which this conversation was linked to a folder around this one, or inside it, with the path
        from the outer one to the inner one: a file opened there may be in this folder too, under another path."""
        here = Path(scope['root'])
        with self.telling:
            places = [(revision, Path(place[1])) for revision, place in self.places.items() if place[0] == chat]
        return [{'folder': revision, 'outer': root != here and here.is_relative_to(root),
                 'path': str(here.relative_to(root) if here.is_relative_to(root) else root.relative_to(here))}
                for revision, root in places if root != here and (here.is_relative_to(root) or root.is_relative_to(here))]

    def _browse(self, chat, scope, request, *, panel=False):
        # The signed picker shows names one level at a time. It grants no
        # model access. The eventual Send still binds the exact targets.
        journal = self._journal(chat, scope)
        directory = request.get('directory')
        if not isinstance(directory, str):
            raise FilesError('invalid')
        # The panel shows build output and dependencies to the user. The picker, whose choice goes to the model, does not.
        files = shown(journal) if panel else journal.files
        found = {'stamp': stamp(files, directory)} if panel else {}  # first: what changes meanwhile is seen next time
        try:
            entries, coverage = files.entries(directory)
        except FilesError as error:
            if not panel or not directory or error.code not in OF_FILE:
                raise
            return dict(refusal(directory, error.code), entries=[], omitted=[], **found)
        # The rules of a repository inside the folder are its own.
        top, _, repository = within(journal, directory + '/.') if panel and directory else (journal, '', '')
        prefix = repository and repository + '/'
        git = Git(top.root, top.files.allows, journal.authorize, identity=top.identity,
                  page_size=1, read_working=None)
        rows = {e.path + ('/' if e.kind == 'directory' else ''): e for e in entries
                if e.path.rpartition('/')[2].strip()}
        # Only individual files under ignored paths can be selected.
        gaps = coverage.reasons
        try:
            ignored = {prefix + key for key in git.ignored([key[len(prefix):] for key in rows])}
        except GitError as error:
            if not panel or error.code == 'stale':
                raise
            ignored, gaps = (), (*gaps, 'ignore_rules')  # The names stay useful without it. Say so.
        journal.authorize()
        listing = {'entries': [{'path': e.path, 'kind': 'tree' if e.kind == 'directory' else 'file',
                                'ignored': key in ignored} for key, e in rows.items()]}
        if not panel:
            return listing
        for row in listing['entries']:
            if generated(row['path'], row['kind'] == 'tree'):
                row['generated'] = True
            if row['path'] in files.repositories:
                row['unlinked'] = True
        return dict(listing, omitted=list(gaps), **found)

    def _trash(self, chat, scope, request):
        """Tell the native part what the item holds. It took the path from the signed request itself, asks the user, and
        moves it (trash.rs). `drafts`: the unsaved texts its question names, which go with it."""
        path = request.get('path')
        facts = self.folder._do('moved', self.folder.contents, self._journal(chat, scope), path)
        here, lost, shown = _location(scope['root'], path), [], []
        for draft in request.get('drafts') or ():
            if isinstance(draft, str):
                place = _draft_location(scope, self.folders, draft)
                if place == here or facts['kind'] == 'tree' and place.startswith(here + '/'):
                    lost.append(draft)
                    shown.append(draft.split(':', 2)[2] if draft.startswith('folder:') else draft)
        self.client.request(chat=chat, action='change_trash', model='', id=scope['id'], submission=dict(facts, drafts=shown))
        return {'path': path, 'kind': facts['kind'], 'drafts': lost, 'asked': scope['id']}

    def _review(self, chat, scope, request):
        """To review: what the Assistant changed in this folder and the user has not decided on (square_review_state.py)."""
        def guard(paths):
            drafts = request.get('drafts')
            # Keep writes nothing in the file: what is being typed there is not in its way.
            if verb != 'review_keep' and _edited(scope, paths, drafts if isinstance(drafts, list) else self.drafts, self.folders):
                raise ValueError('Save your own edits first.')

        verb, journal = request['verb'], self._journal(chat, scope)
        review = review_state.Review(journal, guard)
        if verb == 'review_list':
            if journal.directory not in self.recovered:
                self.recovered.add(journal.directory)
                with suppress(OSError, ValueError):
                    square_snapshot.recover(journal, self.started)
            result = review.list()
            result['files'] = [row for row in result['files'] if not self._elsewhere(journal, row['path'])]
            return result
        if verb == 'review_read':
            file = review.read(request.get('id'))
            # The page compares it with the file it shows.
            return dict(file, sha256=None if file['after'] is None else sha256(file['after'].encode()).hexdigest())
        try:
            if verb == 'review_redo':
                operations = request.get('operations')
                if not isinstance(operations, list) or not operations:
                    raise ValueError('Select a change.')
                return {'done': review.redo(operations)}
            return {'done': (review.keep if verb == 'review_keep' else review.undo)(request.get('items'))}
        finally:
            self._notify_outcome(chat)

    @staticmethod
    def _elsewhere(journal, path):
        """Whether the file is now in a repository inside the folder, which is not linked."""
        try:
            return shown(journal).repository(path) is not None
        except FilesError:
            return False  # its row says what is wrong with it

    def suggest_commit(self, command, args, key):
        """Keep what the Assistant suggests for the page to show. Only the user's click commits."""
        command.inspection.authorize()
        chat, scope = command.chat, self._request(command.chat, 'change_scope')
        if scope['binding'] != command.scope['binding']:
            raise ValueError('The linked folder changed. Send a new message.')
        status = self._status(chat, scope, self._journal(chat, scope, live=command.inspection), None)
        made = square_commit.suggest(command, args, key, scope, status)
        command.inspection.authorize()
        self.commits[chat] = made
        self._notify_outcome(chat)
        return {'status': 'suggested', 'id': key, 'folder': scope['revision'],
                'message': 'The user can see this suggestion. Nothing is staged or committed until they decide.'}

    def _status(self, chat, scope, journal, drafts):
        journal.authorize()
        here, unsaved = _location(scope['root'], '') + '/', {}
        for draft in drafts if isinstance(drafts, list) else self.drafts:
            place = _draft_location(scope, self.folders, draft) if isinstance(draft, str) else ''
            if place.startswith(here):
                path = draft.split(':', 2)[-1]
                # Opened from a folder around this one, or inside it, it had another path.
                unsaved[place] = path if place == _location(scope['root'], path) else place[len(here):]
        return square_git_status.Status(self.client, chat, scope, journal, unsaved)

    def _git(self, chat, scope, request):
        """Git as the user sees and changes it. Unsaved texts stop nothing here: only the disk counts, and the page says so."""
        status = self._status(chat, scope, self._journal(chat, scope), request.get('drafts'))
        verb, told = request['verb'], lambda found: dict(found, proposal=square_commit.shown(self.commits.get(chat), found))
        if verb == 'git_status':
            return told(status.read())
        if verb == 'git_diff':
            return status.diff(request.get('path'), request.get('side'))
        if verb == 'discarded':
            return status.discarded(request.get('id'))
        if verb in square_git_status.VERBS:
            return getattr(status, verb)()
        try:
            answer = square_git_write.act(self.client, chat, scope, request, status)
            if answer['commit']:
                self.commits.pop(chat, None)
            return dict(answer, status=told(answer['status']))
        finally:
            self._notify_outcome(chat)

    def _reply(self, chat, scope, verb, turn, digest):
        """The edits of one reply as one: each file once, and a single undo."""
        journal = self._journal(chat, scope)
        records = [r for r in reversed(journal.list()) if r['metadata']['turn_id'] == turn
                   and any(f['undone'] or f['can_undo'] for f in r['files'])]
        if not records:
            raise ValueError('These edits are no longer available.')
        keys = [r['operation_id'] for r in records]
        if verb == 'undo':
            _buffers(scope, {f['path'] for r in records for f in r['files']}, folders=self.folders)
            try:
                reason, begun = journal.undo_all(keys, digest)
            finally:
                self._notify_outcome(chat)
            if reason is None:
                return {'message': 'Changes undone.'}
            return {'message': ('Only some edits were undone. ' if begun else 'Could not confirm the undo. ') + reason, 'reason': reason}
        view = dict(id=turn, turn_id=turn, writable=False, warning='',
                    can_undo=any(f['can_undo'] for r in records for f in r['files']),
                    status='applied' if any(f['can_undo'] for r in records for f in r['files']) else 'undone')
        if verb == 'preview':
            files, changed, between, undone = journal.preview_all(keys)
            for row in files:
                # What To review took back since is known from the receipts only.
                states = {f['status'] for r in records for f in r['files'] if f['path'] == row['path']}
                row['undone'] = row['path'] in undone or 'undone' in states
                if row['undone']:
                    row['status'] = 'Undone' if states == {'undone'} else 'Partial'
            changed = [path for path in changed if not any(row['path'] == path and row.get('status') == 'Undone' for row in files)]
            if changed:
                view['warning'] = f'{", ".join(changed)} {"has" if len(changed) == 1 else "have"} changed since these edits. '
            if between:
                view['warning'] += (f'{", ".join(between)} {"was" if len(between) == 1 else "were"} also changed by something '
                                    'else between these edits. That text is shown here too, and an undo leaves it.')
            view['warning'] = view['warning'].strip()
        elif verb == 'preview_undo':
            inverse = journal.preview_undo_all(keys)
            files = inverse['files']
            view['digest'] = inverse['digest']
            if kept := inverse['kept']:
                stay = 'stays as it is: it was' if len(kept) == 1 else 'stay as they are: they were'
                view['warning'] = f'{", ".join(kept)} {stay} changed again later.'
            elif inverse['drift']:
                view['warning'] = 'These files have changed since these edits. What changed later stays.'
        else:
            raise ValueError('Unknown request.')
        # A file moved more than once has moved from its first name to its last.
        origin, kinds = {}, {row['path']: row['kind'] for row in files}
        for record in records:
            for src, dst in record['metadata'].get('moves', ()):
                origin[dst] = origin.pop(src, src)
        view['moves'] = [[src, dst] for dst, src in origin.items() if {kinds.get(src), kinds.get(dst)} == {'create', 'delete'}]
        return dict(view, files=files, paths=[row['path'] for row in files])

    def _action(self, chat, scope, request):
        verb = request['verb']
        git = verb in square_git_status.VERBS or verb in square_git_write.ACTS
        if git and request.get('panel') is not True:
            raise ValueError('Git is changed from its own panel only.')
        if request.get('panel') is True:
            # The bridge marks what the page asks for itself. It signs reads, and an action on a real gesture. Check it here too.
            acts = verb in ACTS | review_state.ACTS | square_git_write.ACTS
            if not acts and verb not in FOLDER_VERBS | review_state.READS and not git:
                raise ValueError('The page can only read the linked folder.')
            earlier = self.earlier(chat, scope)
            if request.get('folder') != scope['revision'] and (acts or request.get('folder') not in (None, *earlier)):
                raise ValueError('This conversation is now linked to another folder. Open the file again.')
            if verb == 'browse':
                result = self._browse(chat, scope, request, panel=True)
            elif verb in review_state.READS | review_state.ACTS:
                result = self._review(chat, scope, request)
            elif git:
                result = self._git(chat, scope, request)
            elif verb == 'trash':
                result = self._trash(chat, scope, request)
            elif verb in ACTS:
                known = {'revision': scope['revision']} if verb == 'save' else {}
                result = getattr(self.folder, verb)(request, self._journal(chat, scope), **known)
                self._notify_outcome(chat)  # An edit of the Assistant's may no longer be as it left it.
            else:
                journal = self._journal(chat, scope)
                result = self.folder.answer(chat, scope, request, journal, lambda path, side: self._status(chat, scope, journal, None).diff(path, side))
            return dict(result, folder=scope['revision'], folder_name=Path(scope['root']).name, earlier=earlier,
                        around=self._around(chat, scope))
        if verb == 'browse':
            return self._browse(chat, scope, request)
        if verb in review_state.READS | review_state.ACTS:  # from the card under a reply
            return self._review(chat, scope, request)
        if verb == 'list':
            changes = []
            for record in self._journal(chat, scope).list():
                summary = _receipt(record)
                summary['created_at_ms'] = record['created'] // 1_000_000
                self.pending.pop(summary['id'], None)
                summary.pop('files')
                changes.append(summary)
            for key, draft in list(self.pending.items()):
                if draft.chat != chat:
                    continue
                try:
                    self._check(draft, scope)
                except ValueError:
                    del self.pending[key]
                    continue
                summary = draft.preview()
                summary.pop('files')
                if summary['waiting']:
                    summary['model'] = draft.origin.model
                changes.append(dict(id=key, **summary))
            return {'changes': changes}
        if 'turn' in request:
            return self._reply(chat, scope, verb, request['turn'], request.get('digest'))
        key = request['id']
        draft = self.pending.get(key)
        if draft is None:
            journal = self._journal(chat, scope)
            origin = self.origins.get(key)
            if verb == 'review':
                record, patch = journal.review(key)
                _buffers(scope, [row['path'] for row in record['files']], folders=self.folders)
                return square_review.preview(self.client, chat, scope, origin, record, patch)
            if verb == 'preview':
                record, files = journal.preview(key)
                # What To review took back since is known from the other entries only.
                view = _receipt(next((r for r in journal.list() if r['operation_id'] == key), record))
                # Keep the original write receipt and all undo parameters intact.
                # The reconstructed hunks are display-only and never selectable.
                landed = {f['path']: f for f in files}
                for row in view['files']:
                    if diff := landed.get(row['path']):
                        row['hunks'] = [{'diff': h['diff']} for h in diff['hunks']]
                        if row['kind'] != 'move':
                            row.update(additions=diff['additions'], deletions=diff['deletions'])
                view['checks'] = square_review.checks(self.client, chat, scope, origin, record)
                view['can_review'] = square_review.shareable(chat, scope, origin, record)
                view['retry_review'] = view['can_review'] and origin.retry
                return view
            record = journal.inspect(key)
            view = _receipt(record)
            if verb == 'apply' and record['metadata']['digest'] == request.get('digest'):
                return _outcome(record)
            if verb in ('preview_undo', 'undo'):
                paths = request.get('paths')
                hunks = request.get('hunks')
                if verb == 'preview_undo':
                    inverse = journal.preview_undo(key, paths, hunks=hunks)
                    view.update(inverse)
                    if kept := inverse['kept']:
                        stay = 'stays as it is' if len(kept) == 1 else 'stay as they are'
                        view['warning'] = f'{", ".join(kept)} {stay}: the same text was changed again later.'
                    elif inverse['drift']:
                        view['warning'] = 'These files have changed since this edit. What changed later stays.'
                    return view
                if not request.get('digest') or not paths or not hunks:
                    raise ValueError('Review the undo preview before continuing.')
                _buffers(scope, paths, folders=self.folders)
                try:
                    outcome = journal.undo(key, paths, digest=request['digest'], hunks=hunks)
                finally:
                    self._notify_outcome(chat)
                return _outcome(outcome)
            raise ValueError('This proposal already has a receipt.')
        if chat != draft.chat:
            raise ValueError('The requested proposal is no longer available.')
        self._check(draft, scope)
        if verb == 'preflight':
            # A signed buffer snapshot may release only the exact, still-live
            # automatic request. It can never upgrade a draft or manual review.
            if not draft.preflight or draft.reader is None or not _automatic(scope, draft, None):
                raise ValueError('This change requires manual review.')
            draft.preflight = False
            try:
                _buffers(scope, draft.before, folders=self.folders)
            except ValueError as exc:
                draft.warning, draft.held = str(exc), True
                self._request(chat, 'change_event')
                return {'message': draft.warning}
            return _outcome(self._apply(scope, key, draft, draft.proposal.select(), draft.reader))
        if verb == 'preview':
            selected = request.get('selected')
            if selected is not None:  # the user is choosing: nothing of it goes on by itself any more
                draft.held = draft.preflight = False
            self._rebase(chat, scope, draft)
            if selected is not None:
                now = _parts(draft.proposal)
                selected = [part if part in now else now[draft.parts[part]] for part in selected if part in now or part in draft.parts]
            unsaved = [name for name in (scope.get('request') or {}).get('drafts') or ()
                       if _edited(scope, draft.before, [name], self.folders)]
            return dict(id=key, unsaved=unsaved, **draft.preview(selected))
        if draft.discarded:
            raise ValueError('You discarded this proposal. Ask for it again.')
        if verb == 'discard':
            if draft.reader is None:
                # The reply ended with the proposal open: only its line can say what became of it.
                draft.discarded, draft.warning, draft.existing = True, '', {}
            else:
                del self.pending[key]
            message = ('The user declined these edits. Do not retry them.' if not draft.failure else
                       f'Applying these edits failed. {draft.failure} The user then dismissed them. '
                       'Inspect the files before continuing.')
            draft.result = dict(id=key, status='declined', message=message)
            draft.resolved.set()
            self._notify_outcome(chat)
            return {'message': 'Proposal discarded.'}
        if verb == 'review':
            raise ValueError('Select a fully applied change for review.')
        candidate = draft.proposal.select(request['selected'])
        if not candidate.files or request.get('digest') != candidate.digest:
            raise ValueError('Review the exact changes before continuing.')
        if verb == 'export':
            return {'patch': candidate.patch.decode('utf-8')}
        if verb == 'apply':
            return _outcome(self._apply(scope, key, draft, candidate))
        raise ValueError('This selection is available for preview and export only.')
