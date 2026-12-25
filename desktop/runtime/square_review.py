# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A receipt can be inspected locally. Sharing it requires a fresh, signed Review turn."""
from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
import json
import uuid

from mathagent.source_views.contracts import valid_digest


def _digest(value):
    return sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def _folder(scope):
    return _digest([scope[k] for k in ('epoch', 'binding', 'revision', 'root', 'identity', 'storage', 'profile')])


def _versions(record):
    return {row['path']: dict(before=row['before'], after=row['after']) for row in record['files']}


@dataclass
class Origin:
    """Keep provenance in this session only. A durable receipt cannot authorize a new disclosure."""
    chat: str
    turn: str
    model: str
    recipient: object
    intent: str
    folder: str
    proof: str = ''
    token: str | None = None
    snapshot_digest: str = ''
    review_turn: str | None = None
    retry: bool = False
    approved: frozenset = frozenset()

    @classmethod
    def capture(cls, command, scope):
        intent = getattr(command, 'user_intent', '')
        return cls(command.chat, command.turn_id, command.model, deepcopy(command.inspection.destination),
                   intent if isinstance(intent, str) else '', _folder(scope))

    def matches(self, chat, scope):
        return self.chat == chat and self.folder == _folder(scope)

    def same_recipient(self, command):
        return self.model == command.model and self.recipient == command.inspection.destination

    @staticmethod
    def receipt_digest(record):
        return _digest([record['operation_id'], record['metadata'], _versions(record)])


def shareable(chat, scope, origin, record):
    """Whether the change can go to a second reading with the request behind it, which only this session knows."""
    return bool(origin and origin.matches(chat, scope) and origin.intent.strip()
            and origin.proof == origin.receipt_digest(record)
            and record['status'] == 'applied' and not record.get('recovery_path'))


def checks(client, chat, scope, origin, record):
    # The native broker filters by binding, chat, turn and model. Keep job references and
    # facts only. Command strings, output, reasons and paths from other changes stay local.
    if not shareable(chat, scope, origin, record):
        return None
    try:
        response = client.request(action='checks', chat=origin.chat, model=origin.model,
                                  turn=origin.turn, id=uuid.uuid4().hex)
    except (OSError, ValueError):
        return None
    versions = _versions(record)
    results = []
    for job in response['jobs']:
        if (job.get('check') is not True or job.get('folder_revision') != scope['revision']
                or job.get('turn_id', origin.turn) != origin.turn):
            continue
        evidence = job.get('evidence') or {}
        if evidence.get('version') != 1:
            evidence = {}
        state = evidence.get('state', 'unknown')
        inputs = []
        for item in evidence.get('inputs', []):
            path = item['path']
            if path not in versions:
                continue
            digest = item.get('digest')
            absent = item.get('absent') is True
            observation = item['state']
            if not (digest is None if absent else valid_digest(digest)):
                digest, observation = None, 'unknown'
            if observation == 'observed' and digest != versions[path]['after']:
                observation = 'changed'
            if observation == 'changed' and state != 'not_run':
                state = 'earlier_version'
            inputs.append(dict(path=path, digest=digest, absent=absent, state=observation))
        if not inputs and state == 'partial':
            state = 'unknown'
        fact = {k: job.get(k) for k in ('id', 'status', 'exit_code', 'truncated', 'omitted_bytes',
                                         'started_at_ms', 'ended_at_ms')}
        fact['evidence'] = dict(version=1, state=state, inputs=inputs,
                                other_inputs=len(evidence.get('inputs', [])) - len(inputs))
        results.append(fact)
    # Keep the preview and signed snapshot in execution order. IDs break
    # ties deterministically but carry no timing information.
    return sorted(results, key=lambda job: (job['started_at_ms'] is None, job['started_at_ms'], job['id']))


def snapshot(client, chat, scope, origin, record, patch):
    versions = _versions(record)
    meta = record['metadata']
    view = dict(id=record['operation_id'], turn_id=meta['turn_id'], description=meta['description'],
                paths=sorted(versions), patch=patch, versions=versions, checks=None)
    if record['status'] != 'applied' or record.get('recovery_path'):
        view['warning'] = ('Its files have changed since this edit, or need recovery. '
                           'A second reading would speak of text that is gone.')
    elif not shareable(chat, scope, origin, record):
        view['warning'] = 'The request behind this edit is no longer kept, so there is nothing to compare it with.'
    else:
        view['intent'] = origin.intent
        facts = view['checks'] = checks(client, chat, scope, origin, record)
        view['warning'] = 'Only this edit is included: not the other edits, nor text that is not saved yet. ' + (
            'Its checks could not be read.' if facts is None
            else 'What its checks read is told for these files only. Run them again after a correction.' if facts
            else 'No check ran in its reply.')
    return view


def preview(client, chat, scope, origin, record, patch):
    view = snapshot(client, chat, scope, origin, record, patch)
    if 'intent' not in view:
        return dict(view, token=None)
    origin.token = uuid.uuid4().hex
    origin.snapshot_digest = _digest(view)
    return dict(view, token=origin.token)


def consume(client, command, scope, origin, journal, key, token):
    reader = command.inspection
    grant = (command.scope or {}).get('inspection') or {}
    if not (reader and command.fresh and command.read_only and command.turn_id != origin.turn
            and origin.matches(command.chat, scope) and origin.same_recipient(command)
            and grant.get('approved') is True and grant.get('intent') == 'review'
            and token and grant.get('review_token') == token == origin.token):
        raise ValueError('Select the applied change again with the original model and provider.')
    origin.token = None
    reader.authorize()
    view = snapshot(client, command.chat, scope, origin, *journal.review(key))
    if (origin.snapshot_digest != _digest(view)
            or grant.get('targets') != [dict(kind='file', path=path) for path in view['paths']]
            or not all(reader.files.allows(path) for path in view['paths'])):
        raise ValueError('The selected files or checks changed. Review the latest evidence again.')
    reader.authorize()
    origin.review_turn, origin.retry = command.turn_id, False
    return view
