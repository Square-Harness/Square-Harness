# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Runs: one record per piece of work an Assistant conversation started, and the rules that change it.

A run record lives in the conversation file (``chat['runs']``). It says whether its work waits, runs, pauses or
has ended, and which job it owns. The record is the truth for a run's state: cards, lanes, job pages and the
conversation's controls (Pause all, Resume all, Stop all) read it. Only ``transition`` changes ``state``,
``reason``, ``error`` and ``stop_requested``; the store functions call it under the chat lock.

A record never holds the conversation's context, its notes or any tool result: the worker's checkpoint stays in
the Assistant turn's child (``assistant_state.children``).
"""
import copy
from datetime import datetime
import uuid


# One per process: a waiting, running or pausing record left by another process reads as paused (``effective``).
BOOT = uuid.uuid4().hex


class Busy(Exception):
    """A task has no available slot, or its conversation is already active."""


STATES = ('waiting', 'running', 'pausing', 'paused', 'finished', 'failed', 'stopped')
FINAL = ('finished', 'failed', 'stopped')
ACTIVE = ('waiting', 'running', 'pausing')
REASONS = ('slot', 'resume', 'after_turn', 'user', 'interrupted', 'retryable_error', 'set_aside', 'error')
KINDS = ('delegated', 'card', 'page')
EVENTS = ('create', 'admit', 'pause', 'stop', 'interrupted', 'finish', 'fail', 'pause_by_itself', 'resume',
          'set_aside', 'orphaned', 'defer')
# Fields a record may hold. A record never carries context, notes or tool results (see the module docstring).
FIELDS = ('id', 'kind', 'skill', 'request', 'effort', 'files', 'model', 'origin', 'for', 'state', 'reason', 'error',
          'stop_requested', 'boot', 'job', 'value', 'result', 'created_at', 'started_at', 'running_since', 'ended_at',
          'updated_at', 'seconds', 'target')

MESSAGES = {'final': 'This job has already ended.', 'not_paused': 'This job is not paused.',
            'not_running': 'This job is already paused.', 'already_pausing': 'This job is already pausing.',
            'impossible': 'This change does not apply to the job in its present state.'}

# The research skills whose jobs live under .mathagent/research.
RESEARCH_MODES = ('literature', 'referee', 'detailed_review', 'typo_check', 'quick_review', 'writeup', 'summarize')
ANSWER_MODES = ('explore', 'explain', 'web_research', 'python_lab', 'sanity_check')
DOCUMENT_MODES = ('document', 'revise', 'tikz')


class Refused(Exception):
    """An event that does not apply to a run in its present state."""

    def __init__(self, code, message=None):
        super().__init__(message or MESSAGES.get(code, code))
        self.code = code


class StaleState(Busy):
    """A conversation action that no longer applies to the conversation's current state (HTTP 409)."""

    def __init__(self, message, state):
        super().__init__(message)
        self.state = state


def job_kind(mode):
    """The kind of job a skill's run owns: what a job page is, or where an answer is saved."""
    if mode == 'prove':
        return 'proof'
    if mode in RESEARCH_MODES:
        return 'research'
    if mode == 'check':
        return 'check'
    if mode in DOCUMENT_MODES:
        return 'document'
    return 'answer'


def _seconds_between(start, end):
    try:
        return max(0.0, (datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds())
    except (TypeError, ValueError):
        return 0.0


def _leave_running(record, now):
    """Count the running stretch that ends now (working time leaves pauses out)."""
    if record.get('running_since'):
        record['seconds'] = round((record.get('seconds') or 0) + _seconds_between(record['running_since'], now), 1)
    record['running_since'] = None


def _end(record, state, reason, now, error=None):
    _leave_running(record, now)
    record.update(state=state, reason=reason, error=error)
    if state in FINAL:
        record['ended_at'] = now


def _stopped_or(record, state, reason, now, error=None):
    """A run that stops after Stop asked for it ends stopped by the user; otherwise in ``state``."""
    if record.get('stop_requested'):
        _end(record, 'stopped', 'user', now)
    else:
        _end(record, state, reason, now, error)


def transition(record, event, *, reason=None, error=None, value=None, result=None, now, boot):
    """Return (new record, runtime actions) or raise Refused. Pure: never mutates ``record``.

    The caller passes the effective record (``effective``). Runtime actions are performed by the caller after the
    write succeeded: ``admit``, ``cancel``, ``kill``, ``withdraw``, ``resume_carrier``."""
    state = (record or {}).get('state')
    new = copy.deepcopy(record) if record else {}
    actions = ()
    if event == 'create':
        if record and state:
            raise Refused('impossible')
        new.update(state='waiting', reason=reason or 'slot', error=None, stop_requested=False, boot=boot,
                   created_at=now, started_at=None, running_since=None, ended_at=None, seconds=0,
                   value=None, result=None, target=None)
        actions = ('admit',)
    elif state in FINAL:
        raise Refused('final')
    elif event == 'admit':
        if state != 'waiting':
            raise Refused('impossible')
        new.update(state='running', reason=None, boot=boot, running_since=now)
        new['started_at'] = new.get('started_at') or now
    elif event == 'pause':
        if state == 'paused':
            raise Refused('not_running')
        if state == 'pausing':
            raise Refused('already_pausing')
        if state == 'waiting':
            _end(new, 'paused', reason or 'user', now)
            actions = ('withdraw',)
        else:
            new.update(state='pausing', reason=reason or 'user', boot=boot)
            actions = ('cancel',)
    elif event == 'stop':
        if state in ('running', 'pausing'):
            new.update(state='pausing', reason='user', stop_requested=True, boot=boot)
            actions = ('kill',)
        else:
            _end(new, 'stopped', 'user', now)
            actions = ('withdraw',)
    elif event == 'interrupted':
        if state == 'pausing':
            _stopped_or(new, 'paused', new.get('reason') or 'user', now)
        elif state == 'running':
            _stopped_or(new, 'paused', reason or 'interrupted', now)
        else:
            raise Refused('impossible')
    elif event in ('finish', 'fail', 'pause_by_itself'):
        if state not in ('running', 'pausing') and not (event == 'fail' and state == 'waiting'):
            raise Refused('impossible')
        if value is not None:
            new['value'] = copy.deepcopy(value)
        if result is not None:
            new['result'] = copy.deepcopy(result)
        if event == 'finish':
            _end(new, 'finished', None, now)
        elif event == 'fail':
            _end(new, 'failed', 'error', now, copy.deepcopy(error))
        else:
            _stopped_or(new, 'paused', 'retryable_error', now, copy.deepcopy(error))
    elif event == 'resume':
        if state != 'paused':
            raise Refused('not_paused')
        new.update(state='waiting', reason='resume', error=None, value=None, boot=boot, stop_requested=False)
        actions = ('resume_carrier',)
    elif event == 'defer':
        # A card run that writes into the conversation waits for the conversation's turn to end.
        if state != 'waiting':
            raise Refused('impossible')
        new.update(reason='after_turn', boot=boot)
    elif event == 'set_aside':
        if state not in ('waiting', 'paused'):
            raise Refused('impossible')
        _end(new, 'stopped', reason or 'set_aside', now)
        actions = ('withdraw',)
    elif event == 'orphaned':
        if state not in ACTIVE:
            raise Refused('impossible')
        _stopped_or(new, 'paused', reason or 'interrupted', now)
    else:
        raise ValueError(f'Unknown run event {event!r}')
    new['updated_at'] = now
    return new, actions


def effective(record, boot, live):
    """The state a reader sees. A waiting, running or pausing run left by an earlier process (another boot id), or
    with nothing that carries it any more (``live`` false), reads as paused because the interface stopped (stopped by
    the user if Stop had asked for it). Pure; the next write that touches the conversation's runs saves it."""
    if record.get('state') not in ACTIVE or (record.get('boot') == boot and live):
        return record
    new = dict(record)
    if new.get('running_since'):
        new['seconds'] = round((new.get('seconds') or 0)
                               + _seconds_between(new['running_since'], new.get('updated_at') or new['running_since']), 1)
        new['running_since'] = None
    if new.get('stop_requested'):
        new.update(state='stopped', reason='user', ended_at=new.get('updated_at'))
    else:
        new.update(state='paused', reason='interrupted')
    return new


def _error_view(error):
    if not isinstance(error, dict):
        return None
    return {key: error[key] for key in ('code', 'message', 'retryable') if key in error
            and isinstance(error[key], (str, bool))}


def summary(record):
    """The allowlisted view of one record: never ``value``, ``request`` or anything not listed here."""
    job = record.get('job') if isinstance(record.get('job'), dict) else None
    return {'id': record.get('id'), 'kind': record.get('kind'), 'skill': record.get('skill'),
            'state': record.get('state'), 'reason': record.get('reason'), 'error': _error_view(record.get('error')),
            'stop_requested': bool(record.get('stop_requested')), 'for': record.get('for'),
            'job': {'kind': job.get('kind'), 'id': job.get('id')} if job else None,
            'started_at': record.get('started_at'), 'ended_at': record.get('ended_at'),
            'seconds': record.get('seconds') or 0}


def resumable_by_all(record, turn):
    """Whether Resume all would resume this paused run: a card or page run, or a delegated run of a paused turn
    that Resume all restarts (no live turn)."""
    if record.get('state') != 'paused':
        return False
    if record.get('kind') != 'delegated':
        return True
    return bool(turn.get('resumable')) and not turn.get('live') and record.get('for') == turn.get('id')


def controls(turn, runs):
    """The three conversation controls (page state, 6.1 of the stage-1 specification). ``turn``: its id, status,
    resumable and live flags; ``runs``: effective records."""
    live = turn.get('live') and turn.get('status') in ('running', 'starting')
    pause_all = bool(live) or any(r.get('state') in ('waiting', 'running') for r in runs)
    pausing = any(r.get('state') == 'pausing' for r in runs) or turn.get('status') == 'pausing'
    resume_all = not pausing and ((not turn.get('live') and bool(turn.get('resumable')))
                                  or any(resumable_by_all(r, turn) for r in runs))
    stop_all = (pause_all or resume_all or bool(turn.get('live'))
                or any(r.get('state') == 'pausing' and not r.get('stop_requested') for r in runs))
    return {'pause_all': pause_all, 'resume_all': resume_all, 'stop_all': stop_all}


# -- records derived from conversations saved before runs existed (lazy migration) -----------------------------

PAUSED_TURN = ('interrupted', 'running', 'incomplete')
CARD_STATES = ('starting', 'queued', 'started', 'stopped')


def _child_error(child):
    result = child.get('result') if isinstance(child.get('result'), dict) else {}
    return result.get('error') if isinstance(result.get('error'), dict) else None


def derive_runs(chat):
    """Records for a conversation saved without ``runs``, in a fixed order (the current turn's children, then the
    card jobs in transcript order), so two reads give the same ids. Returns (runs, links): ``links`` maps
    transcript indices of cards to their run ids. Read-only."""
    from .agent_views import FAILED
    state = chat.get('assistant_state') if isinstance(chat.get('assistant_state'), dict) else {}
    transcript = chat.get('transcript') if isinstance(chat.get('transcript'), list) else []
    turn = state.get('id')
    resumable = state.get('status') in PAUSED_TURN
    runs, links, number = {}, {}, 0
    stamp = chat.get('updated_at')

    def record(kind, skill, request, effort, files, origin, job, run_state, reason, error=None, result=None):
        nonlocal number
        number += 1
        rid = f'r{number}'
        runs[rid] = {'id': rid, 'kind': kind, 'skill': skill, 'request': request, 'effort': effort, 'files': files,
                     'model': None, 'origin': origin, 'for': turn, 'state': run_state, 'reason': reason,
                     'error': error, 'stop_requested': False, 'boot': None, 'job': job, 'value': None,
                     'result': result, 'created_at': stamp, 'started_at': None, 'running_since': None,
                     'ended_at': stamp if run_state in FINAL else None, 'updated_at': stamp, 'seconds': 0,
                     'target': None}
        return rid

    for child in state.get('children') or []:
        if not isinstance(child, dict):
            continue
        status = child.get('status')
        action = child.get('action') if isinstance(child.get('action'), dict) else {}
        mode = action.get('mode') or 'explore'
        result = child.get('result') if isinstance(child.get('result'), dict) else {}
        error = _child_error(child)
        if status == 'complete':
            failed = result.get('status') in FAILED or bool(result.get('error'))
            run_state, reason = ('failed', 'error') if failed else ('finished', None)
        elif status in ('running', 'interrupted'):
            if resumable:
                retryable = isinstance(error, dict) and error.get('retryable') is True
                run_state, reason = 'paused', 'retryable_error' if retryable else 'interrupted'
            else:
                run_state, reason = 'stopped', 'set_aside'
        else:
            continue
        job_id = child.get('job_id') or child.get('native_id')
        rid = record('delegated', mode, action.get('request') or '', action.get('effort'), list(action.get('files') or []),
                     {'by': 'step', 'turn': turn, 'child': child.get('id')}, {'kind': job_kind(mode), 'id': job_id},
                     run_state, reason, error=_error_view(error) if run_state in ('paused', 'failed') else None,
                     result={'status': result.get('status'), 'outcome': '', 'answer_id': None} if result else None)
        index = child.get('card_index')
        if type(index) is not int or not 0 <= index < len(transcript) or transcript[index].get('child_id') not in (None, child.get('id')):
            index = next((i for i, item in enumerate(transcript) if isinstance(item, dict) and item.get('role') == 'route'
                          and item.get('child_id') == child.get('id')), None)
        if index is not None:
            links[index] = rid
    for index, item in enumerate(transcript):
        if (not isinstance(item, dict) or item.get('role') != 'route' or item.get('orchestrated') or item.get('run')
                or not (item.get('job_id') or item.get('task')) or item.get('status') not in CARD_STATES):
            continue
        mode = item.get('mode') or 'explore'
        rid = record('card', mode, item.get('request') or '', item.get('effort'), list(item.get('files') or []),
                     {'by': 'button', 'card': True}, {'kind': job_kind(mode), 'id': item.get('job_id')},
                     'paused', 'interrupted')
        runs[rid]['for'] = None
        links[index] = rid
    return runs, links


def run_records(chat):
    """The conversation's records: saved ones, or records derived without saving (``derive_runs``)."""
    if isinstance(chat.get('runs'), dict):
        return chat['runs']
    return derive_runs(chat)[0]
