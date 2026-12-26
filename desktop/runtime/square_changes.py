# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local change cards. The Assistant can draft, the trusted card chooses a subset."""
from dataclasses import dataclass, field
from hashlib import sha256
import json
from pathlib import Path
import stat
import threading
from unicodedata import normalize
import uuid

from mathagent.source_views.changes import Proposal, propose
from mathagent.tools import schema
from square_files import FilesError
from square_git import Git, GitError
from square_journal import Journal
import square_review


POLICY = """
Prefer propose_changes for linked text edits. Read the current working source before editing it.
Use apply=true for requested implementation. This call waits for review when needed.
Continue the task from the returned receipt. Use apply=false for a draft only.
A proposal or patch does not change a file. Report only the paths confirmed by a receipt.
Do not repeat a pending or failed change through a command. Shell effects have no structured undo.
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
    warning: str = ''
    failure: str = ''
    reader: object = None
    preflight: bool = False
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
                    moves=[[op.path, op.to] for op in self.proposal.operations if op.to],
                    additions=sum(r['additions'] for r in rows), deletions=sum(r['deletions'] for r in rows))


def _overlap(scope, paths):
    root, storage = Path(scope['root']), Path(scope['storage'])
    return [str((root / p).relative_to(storage)) for p in paths if (root / p).is_relative_to(storage)]


def _buffers(scope, paths):
    relevant = _overlap(scope, paths)
    if not relevant:
        return
    drafts = (scope.get('request') or {}).get('drafts')
    if not isinstance(drafts, list):
        raise ValueError('Check unsaved files in Square before applying this change.')
    def key(path):
        return normalize('NFD', path).casefold()
    if set(map(key, drafts)).intersection(map(key, relevant)):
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
            draft.warning = f'This is not a routine edit: {care}.'
            return False
    return True


def _display_status(record):
    # An edit that landed whole, undone in part or not, can later be superseded, by Square or by
    # the user. Leave the journal's stricter conflict and undo logic intact.
    if (record['status'] == 'needs_recovery' and not record.get('recovery_path')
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


class Changes:
    def __init__(self, client):
        self.client = client
        self.lock = threading.RLock()
        self.pending = {}
        self.origins = {}

    def clear(self, chat=None):
        with self.lock:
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
            if self._request(chat, 'change_scope')['epoch'] != scope['epoch']:
                raise ValueError('The linked folder or permissions changed.')
            if not all(store.load_settings(Path(scope['storage']))['read'].values()):
                raise ValueError('Check workspace read permissions first.')
            if draft:
                self._check(draft, scope)
            if live:
                live.authorize()

        # The identity holds a device number, which can change at a restart. The key does not.
        key = sha256(json.dumps([scope['storage'], chat, scope['root'], scope['folder']]).encode()).hexdigest()
        return Journal(Path(scope['profile']) / ('changes-' + key), Path(scope['root']),
                       tuple(scope['identity']), verify, folder=scope['folder'], before_write=before_write)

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
                      warning=review_reason or '')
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
                    if not _overlap(scope, draft.before):
                        self._apply(scope, operation_id, draft, proposal.select(), reader)
                        return draft.result
                    # The trusted window must first report any open or parked editor drafts.
                    draft.preflight = draft.reader is not None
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

    def _write(self, scope, key, draft, candidate, live):
        _buffers(scope, candidate.files)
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
        with self.lock:
            try:
                result = self._action(chat, scope, request)
            except OSError:
                raise ValueError('Unable to verify the change. Check the linked folder.') from None
            if self._request(chat, 'change_scope')['epoch'] != scope['epoch']:
                raise ValueError('The linked folder changed. Open the edits again.')
            return result

    def _reply(self, chat, scope, verb, turn, digest):
        """The edits of one reply as one: each file once, and a single undo."""
        journal = self._journal(chat, scope)
        records = [r for r in reversed(journal.list()) if r['metadata']['turn_id'] == turn
                   and any(f['undone'] or f['can_undo'] for f in r['files'])]
        if not records:
            raise ValueError('These edits are no longer available.')
        keys = [r['operation_id'] for r in records]
        if verb == 'undo':
            _buffers(scope, {f['path'] for r in records for f in r['files']})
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
                row['undone'] = row['path'] in undone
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
        if verb == 'browse':
            # The signed picker shows names one level at a time. It grants no
            # model access. The eventual Send still binds the exact targets.
            journal = self._journal(chat, scope)
            directory = request['directory']
            if not isinstance(directory, str):
                raise FilesError('invalid')
            entries, _ = journal.files.entries(directory)
            git = Git(journal.root, journal.files.allows, journal.authorize, identity=journal.identity,
                      page_size=1, read_working=None)
            rows = {e.path + ('/' if e.kind == 'directory' else ''): e for e in entries
                    if e.path.rpartition('/')[2].strip()}
            # Only individual files under ignored paths can be selected.
            ignored = git.ignored(rows)
            journal.authorize()
            return {'entries': [{'path': e.path, 'kind': 'tree' if e.kind == 'directory' else 'file',
                                 'ignored': key in ignored} for key, e in rows.items()]}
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
                _buffers(scope, [row['path'] for row in record['files']])
                return square_review.preview(self.client, chat, scope, origin, record, patch)
            if verb == 'preview':
                record, files = journal.preview(key)
                view = _receipt(record)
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
                _buffers(scope, paths)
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
                _buffers(scope, draft.before)
            except ValueError as exc:
                draft.warning = str(exc)
                self._request(chat, 'change_event')
                return {'message': draft.warning}
            return _outcome(self._apply(scope, key, draft, draft.proposal.select(), draft.reader))
        if verb == 'preview':
            return dict(id=key, **draft.preview(request.get('selected')))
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
