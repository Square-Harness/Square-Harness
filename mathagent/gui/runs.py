# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Runs: one record per piece of work an Assistant conversation started, and the rules that change it.

A run record lives in the conversation file (``chat['runs']``). It says whether its work waits, runs, pauses or
has ended, and which job it owns. The record is the truth for a run's state: cards, lanes, job pages and the
conversation's controls (Pause all, Resume all, Stop all) read it. Only ``transition`` changes ``state``,
``reason``, ``error`` and ``stop_requested``; the store functions call it under the chat lock.

A record is a header. What only the worker needs is in the run's own files (store.run_part): what it was given, its
progress and its outcome. The chain keeps a stub of the child, and of ``frozen`` the record keeps ``HEADER_FROZEN``. The
files go when the chain has recorded the run. A stop wakes no chain and leaves only the fields of the worker lane in
``agent_view`` until the chain is archived. An investigation's workers keep their child in its state.
"""
import collections
import copy
from datetime import datetime
import hashlib
import time
import uuid


# One per process: a waiting, running or pausing record left by another process reads as paused (``effective``).
BOOT = uuid.uuid4().hex


class Busy(Exception):
    """A task has no available slot, or its conversation is already active."""


STATES = ('proposed', 'scheduled', 'waiting', 'running', 'pausing', 'paused', 'finished', 'failed', 'stopped',
          'cancelled')
FINAL = ('finished', 'failed', 'stopped', 'cancelled')
ACTIVE = ('waiting', 'running', 'pausing')          # what a process carries
PLANNED = ('proposed', 'scheduled')                 # not started (stage 3): a proposal, or work scheduled after runs
# What an ended run keeps of ``frozen``: its destination, which still decides who may read its result
# (Hub._endpoint_refusal), and its Reasoning level, which its page says. The rest served to run or resume the worker, which a final state rules out.
ENDED_FROZEN = ('transport', 'reasoning_effort')
# What a record keeps of ``frozen`` in the conversation: what decides whether, where and with which sources it may
# start or resume. The rest of what its worker was given is in the run's own file (store.run_part).
HEADER_FROZEN = ('transport', 'reasoning_effort', 'web_restriction', 'source_roles', 'excluded_urls')
# `after_turn` and `set_aside` are only read (records saved before stage 2): nothing writes them any more.
# Planned records: `after` (waits for the runs in `after`), `due` (they have ended, or Run now: a step must start it),
# `predecessor_stopped` (one of them was stopped or cancelled by itself: it waits for the user), `proof_not_accepted`
# (a writer whose Proof ended without a proof its review accepted: it waits for the user's decision),
# `prerequisite_failed` (an explicit requirement did not succeed and cannot be bypassed). Cancelled records:
# `expired` (a proposal the user moved past), `skipped` (a task the plan skipped), `user`.
# `retired` distinguishes a superseded method from a user stop through shutdown and interruption.
REASONS = ('slot', 'resume', 'user', 'interrupted', 'retryable_error', 'error', 'file', 'after_turn', 'set_aside',
           'after', 'due', 'predecessor_stopped', 'proof_not_accepted', 'prerequisite_failed', 'expired', 'skipped', 'retired')
KINDS = ('delegated', 'card', 'page', 'investigation')
EVENTS = ('create', 'admit', 'pause', 'stop', 'interrupted', 'finish', 'fail', 'pause_by_itself', 'resume',
          'orphaned', 'reconcile', 'wait_file', 'propose', 'schedule', 'due', 'hold_after', 'start', 'cancel',
          'hold_endpoint', 'recheck_inputs')
# Fields a record may hold. `checkpoint` and most of `frozen` are given with a new run and leave the conversation at
# its first save, for the run's own files (store.run_part).
FIELDS = ('id', 'kind', 'skill', 'request', 'effort', 'files', 'model', 'origin', 'for', 'state', 'reason', 'error',
          'stop_requested', 'request_stopped', 'boot', 'job', 'result', 'created_at', 'started_at', 'running_since', 'ended_at',
          'updated_at', 'seconds', 'target', 'checkpoint', 'frozen', 'usage', 'agent_view',
          'after', 'action', 'brief', 'exact', 'offer', 'version', 'plan_id', 'requires', 'proof_override', 'wait_only',
          'manuscript_run', 'proof_outcomes', 'order_only', 'isolate_sources', 'files_explicit', 'reported_blockers')

MESSAGES = {'final': 'This job has already ended.', 'not_paused': 'This job is not paused.',
            'not_running': 'This job is already paused.', 'already_pausing': 'This job is already pausing.',
            'impossible': 'This change does not apply to the job in its present state.',
            'not_started': 'This job has not started yet.', 'not_planned': 'This job has already started or ended.',
            'stale': 'This card changed. It now shows the job\'s current state.'}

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
    """Preserve the reason for a requested stop even when the carrier reports an interruption."""
    if record.get('stop_requested'):
        _end(record, 'stopped', record.get('reason') or 'user', now)
    else:
        _end(record, state, reason, now, error)


WRITERS = ('document', 'revise', 'writeup')


def partial_answer(record):
    """A failed run can still own a saved, explicitly incomplete worker answer."""
    result = record.get('result')
    return (record.get('state') == 'failed' and record.get('skill') in ANSWER_MODES and isinstance(result, dict)
            and result.get('status') in ('incomplete', 'partial') and bool(result.get('answer_id')))


def evidence_ready(record, expected='proved', reader=None):
    """Only a successful result satisfies a requirement. The compact verdict survives consumption of value.
    `reader`: the skill of the run that waits for it."""
    from ..router import accepts_outcome, evidence_ready as successful
    if not record or record.get('state') != 'finished':
        return False
    value = record.get('value')
    if not isinstance(value, dict):
        value = record.get('result') or {}
        if record.get('skill') == 'prove':
            if 'reviewed_outcome' not in value:  # Older records kept only that the proof was accepted.
                return value.get('evidence_ready') is True and expected != 'refuted'
            return accepts_outcome(value['reviewed_outcome'], expected, value.get('reviewed_claim'))
        if 'evidence_ready' in value and not (reader and successful(record.get('skill'), value, expected, reader)):
            # Older Web retries could certify a partial report. Recheck the retained status too.
            return value['evidence_ready'] is True and (
                record.get('skill') != 'web_research' or successful('web_research', value))
    if record.get('skill') == 'prove':
        value = proof_value(record, None)
    return successful(record.get('skill'), value, expected, reader)


def settled_result(record, value):
    """The short result an ended run keeps in the conversation. Later tasks read its verdict there, also after its
    request consumed the full result."""
    if not isinstance(value, dict):
        return record.get('result')
    result = dict(record.get('result') or {})
    result.setdefault('status', value.get('status'))
    full = {**record, 'value': value}
    result['evidence_ready'] = evidence_ready(full, 'either')
    if record.get('skill') == 'prove' and result['evidence_ready']:
        result.update(reviewed_outcome=value['outcome'], reviewed_claim=value.get('reviewed_claim'),
                      reviewed_digest=proof_digest(value))
    return result


def proof_digest(value):
    """Pin the reviewed text and its direction before dropping the full run value."""
    from ..router import reviewed_proof
    text = reviewed_proof(value, 'either')
    if text:
        # Keep the original digest for unscoped, pre-upgrade results.
        claim = value.get('reviewed_claim')
        if claim is not None and not isinstance(claim, str):
            return None
        prefix = hashlib.sha256(claim.encode()).hexdigest() if claim else ''
        return hashlib.sha256((prefix + value['outcome'] + '\n' + text).encode()).hexdigest()


def proof_value(record, saved):
    """A later revision of the same job cannot replace the candidate that satisfied this edge."""
    value = record.get('value')
    if not isinstance(value, dict) and saved is not None and record.get('state') == 'finished':
        value = saved(record)
    digest = (record.get('result') or {}).get('reviewed_digest')
    if digest and digest != proof_digest(value):
        return {}
    return value if isinstance(value, dict) else {}


def proof_inputs(record, records):
    """Preserve each Proof edge's identity even when a sibling accepts a different result."""
    if record.get('skill') in WRITERS:
        for rid in record.get('after') or ():
            other = records.get(rid) or {}
            if (other.get('skill') == 'prove' and rid not in record.get('order_only', ())
                    and (not record.get('plan_id') or rid in (record.get('requires') or ()))):
                yield rid, other, record.get('proof_outcomes', {}).get(rid, 'proved')


def condition_false(record, records):
    """Only a reviewed opposite verdict is conclusive. Missing evidence can still arrive on retry."""
    from ..router import OPPOSITE
    for rid in record.get('after') or ():
        other = records.get(rid) or {}
        if rid not in record.get('requires', ()):
            continue
        if other.get('state') == 'cancelled' and other.get('reason') == 'skipped':
            return True
        outcome = record.get('proof_outcomes', {}).get(rid)
        opposite = OPPOSITE.get(outcome)
        if opposite and other.get('skill') == 'prove' and evidence_ready(other, opposite):
            return True
    return False


def failed_requirements(record, records):
    """Direct edges that cannot deliver evidence, including tasks already blocked upstream."""
    # A writer states what was proved. For other work a completed review settles the question either way.
    default = 'proved' if record.get('skill') in WRITERS else 'either'
    missing = []
    for rid in record.get('after') or ():
        other = records.get(rid)
        required = rid in (record.get('requires') or ())
        if not other:
            if required or record.get('plan_id'):
                missing.append(rid)
        elif other.get('reason') == 'prerequisite_failed' or (
                required and other.get('state') in FINAL
                and not evidence_ready(other, record.get('proof_outcomes', {}).get(rid, default), record.get('skill'))):
            missing.append(rid)
    return missing


def start_blocked(record, records):
    """Guard both manual and automatic starts. Run now can advance ordinary schedules, never graph edges
    or a writer past its unfinished proof. Explicit requirements also need positive evidence."""
    if record.get('state') != 'scheduled':
        return False
    if record.get('reason') == 'prerequisite_failed' or failed_requirements(record, records):
        return True
    before = [records.get(rid) or {} for rid in record.get('after') or ()]
    proofs = list(proof_inputs(record, records))
    if record.get('reason') == 'predecessor_stopped' and any(
            not evidence_ready(r, expected) for _, r, expected in proofs):
        return True  # a stop is not permission to write an unreviewed argument
    if record.get('plan_id') or record.get('requires') or proofs:
        return any(r.get('state') not in FINAL for r in before)
    return False


def bound_proof(record, records, saved=None):
    """The Proof a planned writer is bound to: a writer that waits for Proof runs (`after`) writes what
    they establish. Returns None when the record is not such a writer, else
    {'runs': their ids, 'ended': they have all ended, 'accepted': every one of them gave a proof its review accepted,
    'text': those proofs (or, when not accepted, what the Proofs returned), 'status': the status of the first one not
    accepted}. A record keeps a Proof's full result only until the conversation has read it; `saved(record)` gives it
    from then on, as the Proof job saved it (without it, such a Proof counts as not accepted: the writer waits)."""
    from ..router import reviewed_proof, verdict_text
    if not isinstance(record, dict) or record.get('skill') not in WRITERS:
        return None
    proofs = list(proof_inputs(record, records))
    if not proofs:
        return None
    texts, status = [], None
    for rid, other, expected in proofs:
        value = proof_value(other, saved)
        text = reviewed_proof(value, expected) if other.get('state') == 'finished' else ''
        text = text and verdict_text(text, value['outcome'], value.get('reviewed_claim'))
        if not text and status is None:
            # What the Proof ended with, as its result says it: the writer and the user are told this, not a guess.
            status = ', '.join(f'{label} {value[key]}' for key, label in (('status', 'status'), ('outcome', 'outcome'),
                                                                         ('review_status', 'review'))
                               if isinstance(value.get(key), str) and value[key]) or str(other.get('state') or 'unknown')
        texts.append(text or (value.get('answer') if isinstance(value.get('answer'), str) else '').strip())
    return {'runs': [rid for rid, _, _ in proofs],
            'ended': all(other.get('state') in FINAL for _, other, _ in proofs),
            'accepted': status is None,
            'text': '\n\n'.join(text for text in texts if text), 'status': status}


def _initial(new, now):
    new.update(error=None, stop_requested=False, created_at=now, started_at=None, running_since=None, ended_at=None,
               seconds=0, result=None, target=None)


def transition(record, event, *, reason=None, error=None, result=None, target=None, after=None, now, boot):
    """Return (new record, runtime actions) or raise Refused. Pure: never mutates ``record``. Every new record has
    its ``version`` one higher than the old one (the run buttons send it back, 2.5 of the stage-3 specification).

    The caller passes the effective record (``effective``). Runtime actions are performed by the caller after the
    write succeeded: ``admit``, ``cancel``, ``kill``, ``withdraw``, ``resume_carrier``."""
    new, actions = _transition(record, event, reason=reason, error=error, result=result, target=target,
                               after=after, now=now, boot=boot)
    new['version'] = int((record or {}).get('version') or 0) + 1
    return new, actions


def _transition(record, event, *, reason, error, result, target, after, now, boot):
    state = (record or {}).get('state')
    new = copy.deepcopy(record) if record else {}
    actions = ()
    if event == 'create':
        if record and state:
            raise Refused('impossible')
        _initial(new, now)
        new.update(state='waiting', reason=reason or 'slot', boot=boot)
        actions = ('admit',)
    elif event == 'propose':
        if record and state:
            raise Refused('impossible')
        _initial(new, now)
        new.update(state='proposed', reason=None, boot=None)
    elif event == 'schedule':
        if record and state and state != 'proposed':
            raise Refused('not_planned' if state not in FINAL else 'final')
        if not state:
            _initial(new, now)
            new['boot'] = None
        new.update(state='scheduled', reason='after', after=list(after or []))
    elif state in FINAL:
        raise Refused('final')
    elif state in PLANNED:
        if event in ('due', 'start') and new.get('reason') == 'prerequisite_failed':
            raise Refused('dependency', 'A required result was not verified.')
        if event == 'due':
            if state != 'scheduled' or new.get('reason') == 'due':
                raise Refused('impossible')
            if new.get('reason') == 'proof_not_accepted':
                new['proof_override'] = True  # explicit Run now after the review hold
            new.update(reason='due')
        elif event == 'recheck_inputs':
            if state != 'scheduled' or new.get('reason') != 'prerequisite_failed':
                raise Refused('impossible')
            new.update(reason='after')
        elif event == 'hold_after':
            if state != 'scheduled' or new.get('reason') != 'after':
                raise Refused('impossible')
            new.update(reason=reason if reason in ('proof_not_accepted', 'prerequisite_failed') else 'predecessor_stopped')
        elif event == 'start':
            new.update(state='waiting', reason='slot', boot=boot, stop_requested=False, error=None)
            actions = ('admit',)
        elif event == 'cancel':
            new.update(state='cancelled', reason=reason or 'user', ended_at=now)
        elif event == 'stop':
            if state == 'proposed':
                raise Refused('not_started')  # Stop all leaves proposals open (7.3)
            new.update(state='stopped', reason='user', ended_at=now)  # nothing carries it: no withdraw
        elif event == 'pause':
            raise Refused('not_started')
        elif event == 'resume':
            raise Refused('not_paused')
        else:
            raise Refused('impossible')
    elif event in ('start', 'cancel', 'due', 'hold_after'):
        raise Refused('not_planned')
    elif event == 'admit':
        if state != 'waiting':
            raise Refused('impossible')
        new.update(state='running', reason=None, boot=boot, running_since=now, target=None)
        new['started_at'] = new.get('started_at') or now
    elif event == 'wait_file':
        # Another open run writes the file this run must write: it waits for that run to end or pause (4.7).
        if state == 'running':
            if new.get('running_since'):
                new['seconds'] = round((new.get('seconds') or 0) + _seconds_between(new['running_since'], now), 1)
            new['running_since'] = None
        elif state != 'waiting':
            raise Refused('impossible')
        new.update(state='waiting', reason='file', boot=boot, target=copy.deepcopy(target))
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
            new.update(state='pausing', reason=reason or 'user', stop_requested=True, boot=boot)
            actions = ('kill',)
        else:
            _end(new, 'stopped', reason or 'user', now)
            actions = ('withdraw',)
    elif event == 'interrupted':
        if state == 'pausing':
            _stopped_or(new, 'paused', new.get('reason') or 'user', now)
        elif state == 'running':
            _stopped_or(new, 'paused', reason or 'interrupted', now)
        else:
            raise Refused('impossible')
    elif event in ('finish', 'fail', 'pause_by_itself'):
        # `paused`: a write that could not yet read the saved outcome found nothing carrying the run (_settle_ends).
        if state not in ('running', 'pausing') and not (event != 'finish' and state == 'waiting') and not (
                event != 'pause_by_itself' and state == 'paused'):
            raise Refused('impossible')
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
        new.update(state='waiting', reason='resume', error=None, boot=boot, stop_requested=False)
        actions = ('resume_carrier',)
    elif event == 'hold_endpoint':
        # Resume all of a paused delegated run saved for another model endpoint: it stays paused, its card says why
        # (`error`), and nothing is sent; Resume all tries again (Hub._endpoint_refusal).
        if state != 'paused':
            raise Refused('not_paused')
        new.update(reason='retryable_error', error=copy.deepcopy(error))
    elif event == 'orphaned':
        if state not in ACTIVE:
            raise Refused('impossible')
        _stopped_or(new, 'paused', reason or 'interrupted', now)
    elif event == 'reconcile':
        # The turn recorded the child complete although the run's end was never saved (a failed write): the
        # checkpoint is the truth for the outcome.
        if result is not None:
            new['result'] = copy.deepcopy(result)
        if error:
            _end(new, 'failed', 'error', now, copy.deepcopy(error))
        else:
            _end(new, 'finished', None, now)
    else:
        raise ValueError(f'Unknown run event {event!r}')
    if new.get('state') != 'waiting' and new.get('target') is not None:
        new['target'] = None  # a run waits for a file only while it is waiting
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
        new.update(state='stopped', reason=new.get('reason') or 'user', ended_at=new.get('updated_at'))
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
            'seconds': record.get('seconds') or 0,
            'target': ({'path': record['target'].get('path'), 'holder': record['target'].get('holder')}
                       if isinstance(record.get('target'), dict) else None),
            'after': [str(rid) for rid in record.get('after') or [] if isinstance(rid, str)],
            'version': int(record.get('version') or 0), 'offer': record.get('offer'), 'exact': bool(record.get('exact'))}


def resumable_by_all(record, turn=None):
    """Whether Resume all resumes this paused run: every paused run except the workers of an investigation (their
    investigation resumes them), 7.1 of the stage-2 specification."""
    return record.get('state') == 'paused' and (record.get('origin') or {}).get('by') != 'investigation'


def controls(turn, runs):
    """The three conversation controls (7.1 of the stage-2 specification). ``turn``: the conversation's step and
    chains (live: a step is live; resumable: a chain paused during a step, or held with events); ``runs``: effective
    records."""
    live = turn.get('live') and turn.get('status') in ('running', 'starting')
    pause_all = bool(live) or any(r.get('state') in ('waiting', 'running') for r in runs)
    pausing = any(r.get('state') == 'pausing' for r in runs) or turn.get('status') == 'pausing'
    resume_all = not pausing and (bool(turn.get('resumable')) or any(resumable_by_all(r, turn) for r in runs))
    # Stop all also stops scheduled work; it leaves proposals open (7.3 of the stage-3 specification).
    stop_all = (pause_all or resume_all or bool(turn.get('live'))
                or any(r.get('state') == 'pausing' and not r.get('stop_requested') for r in runs)
                or any(r.get('state') == 'scheduled' for r in runs))
    return {'pause_all': pause_all, 'resume_all': resume_all, 'stop_all': stop_all}


# What another record must be doing for "Start after the current work" to be offered, and what it waits for (Q2).
CURRENT_WORK = ('waiting', 'running', 'pausing', 'paused', 'scheduled')


def current_work(record):
    """Only jobs that can still run are candidates for a new Start after the current work."""
    return record.get('state') in CURRENT_WORK and record.get('reason') != 'prerequisite_failed'


def independent_work(rid, records):
    """Extra waits that change the schedule. An ancestor is already awaited, a descendant would make a cycle."""
    # Walk each direction separately so siblings remain independent, including through pending proposals.
    by_id = {r['id']: r for r in records if r.get('state') not in FINAL}
    parents, children = collections.defaultdict(set), collections.defaultdict(set)
    for key, record in by_id.items():
        for field in ('after', 'wait_only'):
            for other in record.get(field) or ():
                parents[key].add(other)
                children[other].add(key)

    def reachable(edges):
        seen, pending = {rid}, [rid]
        while pending:
            more = edges[pending.pop()] - seen
            seen.update(more)
            pending.extend(more)
        return seen

    related = reachable(parents) | reachable(children)
    return [key for key, r in by_id.items() if key not in related and current_work(r)]


def actions(record, records, *, starting=False):
    """The buttons a run's card offers (2.3 of the stage-3 specification), from its effective state. ``records``:
    the conversation's effective records; ``starting``: a scheduled record that is due already has its `due` event
    (or its start message) pending, so it is being started."""
    state = record.get('state')
    origin = (record.get('origin') or {}).get('by')
    if state == 'proposed':
        if record.get('offer') == 'open_problem':
            return ['start']
        by_id = records if isinstance(records, dict) else {r['id']: r for r in records}
        if failed_requirements(record, by_id):
            return ['dismiss']
        busy = independent_work(record['id'], by_id.values())
        return ['start', *(['start_after'] if busy else []), 'dismiss']
    if state == 'scheduled' and origin != 'investigation':
        by_id = records if isinstance(records, dict) else {r.get('id'): r for r in records}
        if (record.get('reason') == 'due' and starting) or start_blocked(record, by_id):
            return ['cancel']
        return ['run_now', 'cancel']
    if state == 'waiting' and origin != 'investigation':
        return ['cancel']
    return []


# -- records derived from conversations saved before runs existed (lazy migration) -----------------------------

PAUSED_TURN = ('interrupted', 'running', 'incomplete')
CARD_STATES = ('starting', 'queued', 'started', 'stopped', 'paused')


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


# -- the run executor: delegated runs execute in threads the hub owns ----------------------------------------------

from pathlib import Path  # noqa: E402
import sys  # noqa: E402
import threading  # noqa: E402

STOPPED_VALUE = {'status': 'failed', 'answer': '', 'warnings': ['Stopped by the user.'],
                 'error': {'code': 'run_stopped', 'message': 'Stopped by the user.', 'retryable': False, 'scope': 'operation'}}
JOB_IN_USE_VALUE = {'status': 'failed', 'answer': '', 'warnings': ['This job is already running elsewhere in this interface.'],
                    'error': {'code': 'job_in_use', 'message': 'This job is already running elsewhere in this interface.',
                              'retryable': False, 'scope': 'operation'}}


def owner(task):
    """The task that owns a carrier's model calls, approvals and activity: the turn for a delegated run."""
    return getattr(task, 'owner_task', None) or task


class RunHandle:
    """Carrier of one executing delegated run. It is Task-like (the hub registers it when it holds a task slot, so
    ``_held``, the inference pool, ``snapshot`` and approvals see it) and owns its model calls and approvals, except
    for an investigation's workers, whose owner is the investigation's carrier (``owner_task``)."""
    kind = 'run'
    label = 'Run'

    def __init__(self, chat_id, child_id, owner_task=None, *, model=None, reasoning_effort=None, title=''):
        self.chat_id, self.child_id, self.run_id = chat_id, child_id, None
        self.id = f'run@{chat_id[:8]}-{child_id[-8:]}'
        self.owner_task = owner_task              # an investigation's carrier for its workers, else None
        self.model = owner_task.model if owner_task is not None else model
        self.reasoning_effort = owner_task.reasoning_effort if owner_task is not None else reasoning_effort
        self.target, self.origin_chat = chat_id, chat_id
        self.title = title or ''
        self.cancel = threading.Event()           # this run only
        self.killed = False
        self.reason = 'user'                      # reason of the pause in progress
        self.save_error = None                    # why its checkpoint could not be saved (RunContext.failed)
        self.job_id = None
        self.final_card = {}                      # card fields run_worker asked for at its end
        self.done = threading.Event()
        self.outcome = None                       # ('value', dict) | ('interrupt', None) | ('error', exc)
        self.thread = None
        self.state = 'waiting'                    # mirror for summaries; the record is the truth
        self.waiting_model_calls = 0
        self.live = None
        # Task attributes the hub reads (slots, queue, snapshot).
        self.slot = False
        self.granted = threading.Event()
        self.queued_at = None
        self.resumed = False
        self.started = time.time()
        self.finished = None
        self.activity = collections.deque(maxlen=200)
        self.on_update = None
        self.followup = None
        self.run = None                           # (a card run's pair on Tasks; a handle names its run by run_id)
        self.error = None
        self.result_status = None
        self.investigation_id = None
        self.investigation_phase = None
        self.ready = self.done

    def name(self, run_id):
        self.run_id = run_id
        self.id = f'{run_id}@{self.chat_id[:8]}'

    def summary(self):
        if self.owner_task is not None:
            return self.owner_task.summary()
        return {'id': self.id, 'kind': self.kind, 'target': self.target, 'label': self.label, 'model': self.model,
                'title': self.title[:500], 'state': self.state, 'error': self.error, 'result_status': None,
                'started': self.started, 'finished': self.finished, 'origin_chat': self.origin_chat,
                'waiting_model_calls': self.waiting_model_calls, 'queued_at': self.queued_at, 'slot': self.slot,
                'run': [self.chat_id, self.run_id] if self.run_id else None, **({'killed': True} if self.killed else {})}


# The keys of a chain's child kept in the chain while its run is open (2.4); the rest lives in the record's checkpoint.
STUB_KEYS = ('id', 'native_id', 'status', 'action', 'job_id', 'batch_id', 'turn_id', 'card_index', 'run', 'call_id',
             'files_left_out', 'source_key', 'result', 'companion', 'manuscript', 'web_retry_of',
             'isolate_sources', 'files_explicit')
# The chain state keys a run's worker reads from its parent (4.2).
PARENT_KEYS = ('id', 'query', 'images', 'files', 'pdf_versions', 'required_mode', 'calculations', 'required_effort', 'resumed_checkpoint', 'high_effort',
               'workspace_paths', 'proof_routing', 'writeup_targets', 'index_view', 'as_of', 'previous_markdown', 'compile_job',
               'conversion_style_mode', 'previous_experiments', 'project_snapshot', 'retrieve_papers')


def talk_design(action):
    """What the design step of a talk designs ('slides' or 'poster': its card gets that Yes button), or '' for any
    other delegation."""
    from ..orchestrator import TALK_DESIGN, talk_kind, talk_step
    return talk_kind(action) if talk_step(action) == TALK_DESIGN else ''


def stub(child):
    return {key: copy.deepcopy(child[key]) for key in STUB_KEYS if key in child}


def frozen_parent(state, child_id):
    """The chain view a run's worker reads, frozen when it is delegated: the chain's keys and its other children as
    stubs (``allocation: None`` so that the worker's allocation skips them; their count and outcomes stay). The files
    they wrote stay too: the worker may read and correct them (source_tasks.admit_written)."""
    view = {key: copy.deepcopy(state[key]) for key in PARENT_KEYS if key in state}
    view['siblings'] = [{'id': c.get('id'), 'action': copy.deepcopy(c.get('action')), 'status': c.get('status'),
                         'job_id': c.get('job_id'), 'batch_id': c.get('batch_id'), 'allocation': None,
                         **{key: {'outputs': copy.deepcopy(c[key].get('outputs'))}
                            for key in ('document_result', 'revision_result') if c.get(key)}}
                        for c in state.get('children') or [] if isinstance(c, dict) and c.get('id') != child_id]
    return view


def paused_after(error):
    """Why a run paused by itself, for the Assistant."""
    if (error or {}).get('code') == 'not_continued':
        return 'paused. ' + error['message'].rstrip('.')
    return 'paused after a provider error'


def save_error(exc):
    cause = exc if isinstance(exc, OSError) else exc.__cause__
    return getattr(cause, 'strerror', None) or (str(exc) if isinstance(exc, ValueError) else type(exc).__name__)


class RunContext:
    """The parent a run's worker sees (``run_worker``'s ``parent``): a frozen view of the chain that delegated it,
    with its own lock and agent. ``log`` is the request's conversation, which the child refers to (store.request_log).
    ``save`` writes only the child (with the run pool's snapshot), into the run's file."""

    def __init__(self, hub, handle, frozen, child, agent, log):
        self._state_lock = threading.RLock()
        self.hub, self.handle, self.chat_id, self.run_id = hub, handle, handle.chat_id, handle.run_id
        parent = frozen.get('parent') or {}
        self.child = child
        self.state = {**{k: copy.deepcopy(v) for k, v in parent.items() if k != 'siblings'}, **log,
                      'children': [*copy.deepcopy(parent.get('siblings') or []), child]}
        self.agent = agent
        self.budget = None

    def save(self, *unused, **unused_kwargs):
        from . import store
        with self._state_lock:
            saved = copy.deepcopy(self.child)
            if self.budget is not None:
                with self.budget.pool.lock:
                    saved['budget'] = self.budget.snapshot()
        try:
            store.save_run_work(self.hub.root, self.chat_id, self.run_id, saved)
        except (OSError, ValueError) as exc:
            print(f'Run {self.run_id}: checkpoint not saved: {exc}', file=sys.stderr, flush=True)
            self.failed(exc)

    def failed(self, exc):
        """A checkpoint that could not be saved stops the worker before its next model call (its client, its slot and
        its tools check the run's cancel), so that no more work goes unsaved: the run then pauses by itself with the
        reason (RunExecutor._execute) and Resume all continues it from its last saved checkpoint. The worker's own
        last save (Hub._run_delegated) tries again. A run already pausing or stopping keeps that end."""
        handle = self.handle
        if handle.cancel.is_set():
            return
        handle.save_error = save_error(exc)
        handle.cancel.set()


class RunExecutor:
    """Executes delegated runs, and knows which runs of this process something still carries.

    Maps, guarded by ``_lock`` (a leaf lock: never held while calling the store or the hub):
    ``_live`` {(chat, run): RunHandle} delegated runs being admitted or executed; ``_by_child`` {(chat, child):
    RunHandle}; ``_expected`` {(chat, run): step Task} investigation workers resumed by their investigation, not yet
    re-attached; ``_starting`` {(chat, run)} card runs between record creation and Task registration; ``_tasks``
    {(chat, run): Task} the hub Task carrying a card or page run; ``_jobs`` {job id: (chat, run)} jobs of live runs;
    ``_turns`` {chat: Task} the live step of each Assistant conversation."""

    def __init__(self, hub):
        self.hub = hub
        self._lock = threading.Lock()
        self._live, self._by_child, self._expected = {}, {}, {}
        self._starting, self._tasks = set(), {}
        self._jobs, self._turns = {}, {}
        # {resolved absolute path: (chat id, run id)}: the file a run writes, for the whole process (4.7, Q5).
        self._claims = {}
        self._claims_changed = threading.Condition(self._lock)

    # -- liveness --------------------------------------------------------------------------------------------------

    def is_live(self, chat_id, record, turn_id=None):
        rid = record.get('id')
        key = (chat_id, rid)
        child = (record.get('origin') or {}).get('child')
        with self._lock:
            if key in self._live or key in self._expected or key in self._starting or key in self._tasks:
                return True
            return bool(child and (chat_id, child) in self._by_child)

    def live_check(self, chat, record):
        """The `live` callable of the store's run writes."""
        return self.is_live(chat.get('id'), record, (chat.get('assistant_state') or {}).get('id'))

    def _live_except(self, run_id):
        return lambda chat, record: record.get('id') != run_id and self.live_check(chat, record)

    def register_step(self, task):
        with self._lock:
            self._turns[task.target] = task

    def live_step(self, chat_id):
        with self._lock:
            return self._turns.get(chat_id)

    def job_owner(self, job_id):
        """(chat id, run id, carrier) of the live run that owns a job, or None."""
        with self._lock:
            found = self._jobs.get(job_id)
            if found is None:
                return None
            carrier = self._live.get(found) or self._tasks.get(found) or self._expected.get(found)
            if carrier is None and found in self._starting:
                carrier = self._turns.get(found[0])
            if carrier is None:
                del self._jobs[job_id]
                return None
            return found[0], found[1], carrier

    def note_job(self, handle, job_id):
        if job_id and handle.run_id:
            with self._lock:
                handle.job_id = job_id
                self._jobs[job_id] = (handle.chat_id, handle.run_id)

    def carriers(self, chat_id):
        """The live handles and Tasks of a conversation, by run id."""
        with self._lock:
            found = {rid: h for (chat, rid), h in self._live.items() if chat == chat_id}
            found.update({rid: t for (chat, rid), t in self._tasks.items() if chat == chat_id})
            return found

    # -- writes ----------------------------------------------------------------------------------------------------

    def _apply(self, chat_id, run_id, event, *, quiet=True, live=None, **kwargs):
        """apply_run with this executor's liveness; returns the record, or None when refused (quiet)."""
        from . import store
        try:
            chat, record, actions = store.apply_run(self.hub.root, chat_id, run_id, event,
                                                    live=live or self.live_check, **kwargs)
        except Refused:
            if not quiet:
                raise
            return None
        self.hub._publish_runs(chat_id, chat)
        return record

    # -- delegated runs (the adapter of the hub's delegate closure) --------------------------------------------------

    def delegate_blocking(self, turn, chat_id, action, child, *, hold, work):
        """Create or re-attach to the run of a turn's child, admit it, execute it in its own thread and block until it
        ends. Stopping only this worker returns STOPPED_VALUE. Pausing or stopping the turn interrupts the caller.
        Kept for an investigation's workers (their owner is the investigation's carrier, their child stays in its
        state); a step's delegation starts its run with ``start_delegated``."""
        from . import store
        key = (chat_id, child['id'])
        with self._lock:
            handle = self._by_child.get(key)
        if handle is not None:  # a second call for the same child in this process: wait for that execution
            return self._wait(turn, handle)
        handle = RunHandle(chat_id, child['id'], turn)
        with self._lock:
            if key in self._by_child:
                handle = self._by_child[key]
                registered = False
            else:
                self._by_child[key] = handle
                registered = True
        if not registered:
            return self._wait(turn, handle)

        def carry(rid):
            # A waiting run must be cancellable as soon as the store makes it visible.
            self._carry(handle, rid)

        try:
            record = store.run_for_child(self.hub.root, chat_id, child['id'])
            mode = action.get('mode') or (child.get('action') or {}).get('mode') or 'explore'
            if record is not None and record.get('state') in FINAL:
                value = store.run_part(self.hub.root, chat_id, record, 'end')
                if record['state'] in ('finished', 'failed') and value is not None:
                    # The run ended before the turn recorded it (a crash in between): its value, never a second run.
                    self._forget(handle)
                    return value
                if record['state'] == 'stopped':
                    self._forget(handle)
                    return {**copy.deepcopy(STOPPED_VALUE), 'job_id': child.get('job_id')}
                record = None  # ended without its value (corrupt data): run again under a new record
            if record is not None and record.get('state') in PLANNED:
                # A task of the investigation's plan, mirrored as a scheduled record (5.4 of the stage-3
                # specification): it starts now, as the worker the plan dispatches (W10, no card).
                try:
                    _, record = store.start_planned(self.hub.root, chat_id, record['id'], {
                        'skill': mode, 'request': action.get('request') or '', 'effort': action.get('effort'),
                        'files': list(action.get('files') or []), 'model': turn.model, 'action': copy.deepcopy(action),
                        'job': {'kind': job_kind(mode), 'id': child.get('job_id') or child.get('native_id')}}, {},
                        live=self.live_check, on_id=carry)
                except Refused:
                    raise KeyboardInterrupt from None  # stopped or cancelled meanwhile (Stop all)
            elif record is None:
                state = (self.hub_state(chat_id) or {})
                turn_id = child.get('turn_id') or state.get('id')
                job_id = child.get('job_id') or child.get('native_id')
                carrier = getattr(turn, 'run', None)
                # An investigation's worker (5.10): its carrier re-attaches it; Resume all never resumes it alone.
                origin = ({'by': 'investigation', 'turn': turn_id, 'child': child['id'], 'carrier': carrier[1]} if carrier
                          else {'by': 'step', 'turn': turn_id, 'child': child['id']})
                _, record = store.create_run(self.hub.root, chat_id, {
                    'kind': 'delegated', 'skill': mode, 'request': action.get('request') or '',
                    'effort': action.get('effort'), 'files': list(action.get('files') or []), 'model': turn.model,
                    'origin': origin, 'for': turn_id,
                    'job': {'kind': job_kind(mode), 'id': job_id}}, live=self.live_check, on_id=carry)
            else:
                with self._lock:
                    expected = self._expected.pop((chat_id, record['id']), None)
                carry(record['id'])
                if not (record.get('state') == 'waiting' and record.get('boot') == BOOT and expected is not None):
                    # Paused (by the user, a retryable error, a restart) or carried by nothing any more: resume it.
                    record = self._apply(chat_id, record['id'], 'resume', live=self._live_except(record['id'])) or record
            handle.name(record['id'])
            self.hub._publish_runs(chat_id)
            # Admission: the turn's task slot, as before runs existed.
            try:
                hold(handle)
            except KeyboardInterrupt:
                self._stopped_before_start(turn, handle)
                raise
            if handle.cancel.is_set() or turn.cancel.is_set():
                self._stopped_before_start(turn, handle)
                raise KeyboardInterrupt
            job = (record.get('job') or {}).get('id')
            with self._lock:
                holder = self._jobs.get(job) if job else None
                in_use = holder is not None and holder != (chat_id, record['id']) and (
                    holder in self._live or holder in self._tasks or holder in self._starting)
                if job and not in_use:
                    self._jobs[job] = (chat_id, record['id'])
            if in_use:
                value = {**copy.deepcopy(JOB_IN_USE_VALUE), 'job_id': child.get('job_id')}
                self._end(chat_id, record['id'], 'fail', error=value['error'], value=value,
                          result={'status': 'failed', 'outcome': value['error']['message'], 'answer_id': None})
                self._forget(handle)
                return value
            admitted = self._apply(chat_id, record['id'], 'admit')
            if admitted is None or admitted.get('state') != 'running':
                # Paused or stopped between its creation and its admission.
                raise KeyboardInterrupt
            self._running(handle)
            handle.thread = threading.Thread(target=self._execute, args=(handle, work), name='square-run-' + record['id'],
                                             daemon=True)
            handle.thread.start()
        except KeyboardInterrupt:
            if handle.thread is not None:
                raise
            # An interruption during admission has no worker thread to notify the waiters.
            self._forget(handle)
            handle.done.set()
        except BaseException:
            if handle.thread is None:
                self._forget(handle)
            raise
        return self._wait(turn, handle)

    def start_delegated(self, step, chat_id, action, child, call_id, *, chain, frozen, work, start=None):
        """Create (or find) the run of a step's child and start it in its own thread; never waits for it (4.3).
        Returns ('started', handle), or ('value', value) when the record already ended before the chain recorded
        it (its value, or the stopped value): nothing runs twice. ``chain``: the chain state (read under the
        caller's state lock); ``frozen()``: the record's frozen block (4.2); ``work(handle, record)``: the worker body.
        ``start``: the id of a planned record this child starts (stage 3, 3.5): it becomes this child's run, with its
        card (store.start_planned). A binding that loses a race to cancellation must never create a new run."""
        from . import store
        key = (chat_id, child['id'])
        with self._lock:
            handle = self._by_child.get(key)
        if handle is not None:
            return 'started', handle
        record = store.run_for_child(self.hub.root, chat_id, child['id'])
        if record is not None and record.get('state') in FINAL:
            value = store.run_part(self.hub.root, chat_id, record, 'end')
            if record['state'] in ('finished', 'failed') and value is not None:
                return 'value', value
            if record['state'] == 'stopped':
                return 'value', {**copy.deepcopy(STOPPED_VALUE), 'job_id': child.get('job_id')}
            record = None  # ended without its value (corrupt data): run again under a new record
        handle = RunHandle(chat_id, child['id'], model=step.model, reasoning_effort=step.reasoning_effort,
                           title=action.get('request') or '')
        with self._lock:
            if key in self._by_child:
                return 'started', self._by_child[key]
            self._by_child[key] = handle
        try:
            mode = action.get('mode') or (child.get('action') or {}).get('mode') or 'explore'
            if record is None:
                chain_id = chain.get('id')
                checkpoint = copy.deepcopy(child)
                checkpoint.pop('start', None)
                if 'evidence_jobs' not in checkpoint and mode in ('explore', 'prove'):
                    # What the chain had obtained when it delegated: the results of its earlier batches.
                    checkpoint['evidence_jobs'] = [c['job_id'] for c in chain.get('children') or []
                                                   if c.get('status') == 'complete' and c.get('job_id')
                                                   and c.get('batch_id') != child.get('batch_id')]
                checkpoint['call_id'] = call_id
                stamp = store._now()
                card = dict(role='route', status='queued', mode=mode, request=action.get('request') or '',
                            child_id=child['id'], turn_id=child.get('turn_id') or chain_id,
                            batch_id=child.get('batch_id'), started_at=stamp, status_time=stamp,
                            files=list(action.get('files') or []), images=[], effort=action.get('effort'),
                            reason=action.get('reason'), orchestrated=True, task=handle.id, time=stamp, chain=chain_id)
                if talk_design(action):
                    card.update(talk_design=True, talk_kind=talk_design(action))
                fields = {'model': step.model,
                          'origin': {'by': 'step', 'chain': chain_id, 'child': child['id'], 'call': call_id},
                          'for': chain_id, 'job': {'kind': job_kind(mode), 'id': child.get('job_id') or child.get('native_id')},
                          'checkpoint': checkpoint, 'frozen': frozen()}
                def carry(rid):
                    # Under the chat write lock. A control that already cancelled this step
                    # must not leave a new record or consume a planned one.
                    if step.cancel.is_set():
                        raise KeyboardInterrupt
                    self._carry(handle, rid)

                record = None
                if start:
                    planned = (store.load_chat(self.hub.root, chat_id).get('runs') or {}).get(start) or {}
                    if child.get('amended_request'):
                        fields['request'] = child['amended_request']
                    saved_request = (planned.get('action') or {}).get('request') or planned.get('request')
                    if (action.get('request') or '') != (saved_request or ''):
                        fields['brief'] = action.get('request') or ''
                    try:
                        _, record = store.start_planned(
                            self.hub.root, chat_id, start, fields,
                            {key: card[key] for key in ('status', 'child_id', 'turn_id', 'batch_id', 'started_at',
                                                        'status_time', 'task', 'chain', 'request', 'files', 'effort')
                             if key in card} | ({'talk_design': True, 'talk_kind': card['talk_kind']}
                                                if card.get('talk_design') else {}),
                            live=self.live_check, on_id=carry)
                    except (Refused, store.NotFound) as exc:
                        self._forget(handle)
                        if isinstance(exc, Refused) and exc.code == 'amendment':
                            return 'value', {'status': 'invalid_action', 'error': str(exc), 'retry_original': True}
                        if isinstance(exc, Refused) and exc.code == 'message_pending':
                            return 'value', {'status': 'deferred', 'run': start, 'note': 'A user message is pending.'}
                        return 'value', {'status': 'invalid_action',
                                         'error': f'Run {start} is no longer startable.',
                                         'detail': str(exc)}
                if record is None:
                    fields.pop('brief', None)
                    _, record = store.create_run(self.hub.root, chat_id, {
                        'kind': 'delegated', 'skill': mode, 'request': action.get('request') or '',
                        'effort': action.get('effort'), 'files': list(action.get('files') or []), **fields},
                        new_card=card, live=self.live_check, on_id=carry)
            else:
                with self._lock:
                    expected = self._expected.pop((chat_id, record['id']), None)
                self._carry(handle, record['id'])
                if not (record.get('origin') or {}).get('chain'):
                    # Only a pre-stage-2 chain holds the complete child. Never replace missing work with a stub.
                    checkpoint = {**copy.deepcopy(child), 'call_id': call_id}
                    record = store.adopt_run_work(self.hub.root, chat_id, record['id'], checkpoint, frozen())
                if not (record.get('state') == 'waiting' and record.get('boot') == BOOT and expected is not None):
                    # Paused (by the user, a retryable error, a restart) or carried by nothing any more: resume it.
                    record = self._apply(chat_id, record['id'], 'resume', live=self._live_except(record['id'])) or record
                handle.resumed = True
            handle.name(record['id'])
            # A control may have read its run list before this record became visible.
            # Let it finish signalling the step before admitting any worker. Subsequent
            # controls see the record and can signal its handle directly.
            with self.hub._control_lock(chat_id):
                if step.cancel.is_set():
                    self._stopped_before_start(step, handle)
                    raise KeyboardInterrupt
            self.hub._publish_runs(chat_id)
            handle.thread = threading.Thread(target=self._run_thread, args=(handle, work),
                                             name='square-run-' + record['id'], daemon=True)
            handle.thread.start()
        except BaseException:
            if handle.thread is None:
                self._forget(handle)
            raise
        return 'started', handle

    def prepare_resume(self, chat_id, record):
        """Resume all, for a paused run of a step (7.1): a handle that carries the record from now on (so that the
        resume write sees it live). Returns the handle, or None when the child already has one."""
        child_id = (record.get('origin') or {}).get('child')
        key = (chat_id, child_id)
        frozen = record.get('frozen') or {}
        handle = RunHandle(chat_id, child_id, model=record.get('model'), reasoning_effort=frozen.get('reasoning_effort'),
                           title=record.get('request') or '')
        with self._lock:
            old = self._by_child.get(key)
        if old is not None and old.cancel.is_set():
            old.done.wait(5)  # a carrier withdrawn from the slot queue by a pause leaves at its next poll (0.1 s)
        with self._lock:
            if key in self._by_child:
                return None
            self._by_child[key] = handle
        self._carry(handle, record['id'])
        handle.resumed = True
        handle.name(record['id'])
        return handle

    def launch_resumed(self, handle, work):
        """Start the thread of a run resumed by Resume all (its record was resumed in that write)."""
        handle.thread = threading.Thread(target=self._run_thread, args=(handle, work),
                                         name='square-run-' + handle.run_id, daemon=True)
        handle.thread.start()

    def _carry(self, handle, run_id):
        with self._lock:
            handle.run_id = run_id
            self._live[(handle.chat_id, run_id)] = handle

    def _run_thread(self, handle, work):
        """A delegated run's own thread: its task slot, its admission, its worker, its end (4.4)."""
        from . import store
        chat_id, run_id = handle.chat_id, handle.run_id
        started = False
        try:
            try:
                self.hub._hold_run_slot(handle)
            except KeyboardInterrupt:
                self._stopped_before_start(handle, handle)
                return
            if handle.cancel.is_set():
                self._stopped_before_start(handle, handle)
                return
            record = (store.load_chat(self.hub.root, chat_id).get('runs') or {}).get(run_id) or {}
            frozen, child = (store.run_part(self.hub.root, chat_id, record, part, strict=True) or {}
                             for part in ('start', 'work'))
            # A missing start can still yield its header. Neither that nor a missing checkpoint is a worker failure.
            if not isinstance(frozen.get('parent'), dict):
                raise ValueError(f'the saved inputs of {run_id} are unavailable')
            if not child.get('action'):
                raise ValueError(f'the saved progress of {run_id} is unavailable')
            target = child['action'].get('target')
            if record.get('skill') == 'revise' and isinstance(target, str) and target:
                # A revision reads its file when it starts: it waits before, so that it never loses another's edit.
                try:
                    self.claim_file(handle, self.hub.root / target, relative=target, running=False)
                except KeyboardInterrupt:
                    self._stopped_before_start(handle, handle)
                    return
            job = (record.get('job') or {}).get('id')
            with self._lock:
                holder = self._jobs.get(job) if job else None
                in_use = holder is not None and holder != (chat_id, run_id) and (
                    holder in self._live or holder in self._tasks or holder in self._starting)
                if job and not in_use:
                    self._jobs[job] = (chat_id, run_id)
            if in_use:
                value = {**copy.deepcopy(JOB_IN_USE_VALUE), 'job_id': child.get('job_id')}
                handle.outcome = ('value', value)
                self._end(chat_id, run_id, 'fail', error=value['error'], value=value,
                          result={'status': 'failed', 'outcome': value['error']['message'], 'answer_id': None})
                return
            admitted = self._apply(chat_id, run_id, 'admit')
            if admitted is None or admitted.get('state') != 'running':
                return  # paused or stopped between its creation and its admission
            self._running(handle)
            started = True
            self._execute(handle, lambda carrier: work(carrier, admitted, frozen, child))
        except BaseException as exc:  # noqa: BLE001 - the record then reads paused (no carrier)
            print(f'Run {run_id}: {type(exc).__name__}: {exc}', file=sys.stderr, flush=True)
            if not started:
                self._end(chat_id, run_id, 'pause_by_itself', error={
                    'code': 'not_continued', 'retryable': True,
                    'message': f'It could not continue ({save_error(exc)}). Its saved work is kept, and Resume tries again.'})
        finally:
            if not started:
                handle.state = 'ended'
                if handle.outcome is None:
                    handle.outcome = ('interrupt', None)
                self._forget(handle)
                handle.done.set()
            handle.finished = time.time()
            self.hub._advance(handle)
            self.hub._publish_runs(chat_id)
            self.hub.run_ended(handle)

    def hub_state(self, chat_id):
        from . import store
        try:
            return store.load_chat(self.hub.root, chat_id).get('assistant_state') or {}
        except (OSError, ValueError, store.NotFound):
            return {}

    def _running(self, handle):
        """The run is admitted and works: its task is published at once, so that the page counts it from its start
        (Parallel work, the sidebar), not from its first activity."""
        handle.state = 'running'
        self.hub._publish_task(handle)

    def _stopped_before_start(self, turn, handle):
        event = 'stop' if turn.killed or handle.killed else 'pause'
        reason = 'interrupted' if self.hub._closing else 'user'
        if handle.run_id:
            self._apply(handle.chat_id, handle.run_id, event, **({} if event == 'stop' else {'reason': reason}))
        self._forget(handle)

    def claim_file(self, handle, path, *, relative, running):
        """Claim a file this run writes; while another open run holds it, the record waits (`waiting/file`, with
        `target`) and continues by itself when that run ends or pauses. `running`: the run already runs (a write
        through approval), so it is admitted again after the wait. Raises KeyboardInterrupt on a pause or stop."""
        if not handle.run_id:
            return
        resolved, key, waited = str(Path(path).resolve()), (handle.chat_id, handle.run_id), False
        while True:
            with self._lock:
                holder = self._claims.get(resolved)
                if holder is None or holder == key or holder not in self._live:
                    self._claims[resolved] = key
                    break
                if waited:
                    self._claims_changed.wait(0.2)
            if not waited:
                waited = True
                self._apply(handle.chat_id, handle.run_id, 'wait_file',
                            target={'path': relative, 'holder': holder[1], 'holder_chat': holder[0]})
                handle.state = 'waiting'
            if handle.cancel.is_set() or self.hub._closing:
                raise KeyboardInterrupt
        if waited and running:
            admitted = self._apply(handle.chat_id, handle.run_id, 'admit')
            if admitted is None or admitted.get('state') != 'running':
                raise KeyboardInterrupt
            self._running(handle)

    def _release_claims(self, handle):
        # Caller holds self._lock.
        key = (handle.chat_id, handle.run_id)
        released = [path for path, holder in self._claims.items() if holder == key]
        for path in released:
            del self._claims[path]
        if released:
            self._claims_changed.notify_all()

    def _forget(self, handle):
        with self._lock:
            self._release_claims(handle)
            if self._by_child.get((handle.chat_id, handle.child_id)) is handle:
                del self._by_child[(handle.chat_id, handle.child_id)]
            if handle.run_id and self._live.get((handle.chat_id, handle.run_id)) is handle:
                del self._live[(handle.chat_id, handle.run_id)]
            for job, found in list(self._jobs.items()):
                if found == (handle.chat_id, handle.run_id) and (found not in self._tasks):
                    del self._jobs[job]

    def _wait(self, turn, handle):
        while not handle.done.wait(0.25):
            if turn.cancel.is_set() and not handle.cancel.is_set():
                self.cancel_from_turn(turn, handle)
        kind, value = handle.outcome or ('interrupt', None)
        if kind == 'error':
            raise value
        error = value.get('error') if kind == 'value' else None
        if kind == 'value' and not (isinstance(error, dict) and error.get('retryable') is True):
            return value
        # A stopped worker is terminal just as on reattachment. A waiting worker is withdrawn
        # without a kill, and Stop all can reach the records before it reaches the turn.
        if handle.run_id and not turn.cancel.is_set() and not self.hub._closing:
            from . import store
            try:
                records = run_records(store.load_chat(self.hub.root, handle.chat_id))
            except (OSError, ValueError, store.NotFound):
                records = {}
            carrier = getattr(turn, 'run', None)
            if (records.get(handle.run_id, {}).get('state') == 'stopped'
                    and (not carrier or records.get(carrier[1], {}).get('state') == 'running')):
                return {**copy.deepcopy(STOPPED_VALUE), 'job_id': handle.job_id}
        if kind == 'value':
            return value
        raise KeyboardInterrupt

    def cancel_from_turn(self, turn, handle):
        """The turn was paused or stopped (an old endpoint, the Plan tab, shutdown): its run follows."""
        reason = 'interrupted' if self.hub._closing else 'user'
        if handle.run_id:
            if turn.killed:
                self._apply(handle.chat_id, handle.run_id, 'stop')
            else:
                self._apply(handle.chat_id, handle.run_id, 'pause', reason=reason)
        handle.killed = handle.killed or turn.killed
        handle.reason = reason
        handle.cancel.set()

    def cancel_handle(self, chat_id, run_id, *, kill=False, reason='user'):
        """The runtime side of a pause or stop already written (Pause all, Stop all)."""
        with self._lock:
            handle = self._live.get((chat_id, run_id))
        if handle is None:
            return False
        handle.killed = handle.killed or kill
        handle.reason = reason
        handle.cancel.set()
        return True

    def control_handle(self, handle, *, kill=False, reason='user'):
        """Pause (or stop) one run's carrier: the record first, then its cancel."""
        if handle.run_id:
            self._apply(handle.chat_id, handle.run_id, 'stop' if kill else 'pause',
                        **({} if kill else {'reason': reason}))
            handle.state = 'pausing'
        handle.killed = handle.killed or kill
        handle.reason = reason
        handle.cancel.set()

    def _execute(self, handle, work):
        from . import store
        from .agent_views import FAILED
        from ..orchestrator import web_report_fields
        chat_id, run_id = handle.chat_id, handle.run_id
        card = None
        try:
            try:
                value = work(handle)
                card = dict(handle.final_card) or None
                error = value.get('error') if isinstance(value, dict) else None
                result = {'status': value.get('status'), 'outcome': str((card or {}).get('outcome') or '')[:1000],
                          'answer_id': (card or {}).get('answer_id'), **web_report_fields(value)}
                if value.get('document_sha256'):
                    result['document_sha256'] = value['document_sha256']
                if isinstance(error, dict) and error.get('retryable') is True:
                    event, kwargs = 'pause_by_itself', {'error': error}
                elif value.get('status') in FAILED or error:
                    event, kwargs = 'fail', {'error': error if isinstance(error, dict) else {
                        'code': str(value.get('status')), 'message': result['outcome'] or str(value.get('status')),
                        'retryable': False}}
                else:
                    event, kwargs = 'finish', {}
                handle.outcome = ('value', value)
                self._end(chat_id, run_id, event, value=value, result=result, card=card, **kwargs)
            except KeyboardInterrupt:
                handle.outcome = ('interrupt', None)
                if handle.save_error and not handle.killed:
                    # Stopped because its checkpoint could not be saved (RunContext.failed): paused, with the reason.
                    self._end(chat_id, run_id, 'pause_by_itself', card=dict(handle.final_card) or None, error={
                        'code': 'save_failed', 'retryable': True,
                        'message': f'Its progress could not be saved ({handle.save_error}), so it paused before its '
                                   'next model call. Resume continues it from its last saved step.'})
                else:
                    self._end(chat_id, run_id, 'interrupted', card=dict(handle.final_card) or None,
                              reason=handle.reason if handle.cancel.is_set() else 'interrupted')
            except BaseException as exc:  # noqa: BLE001 - recorded on the run, then raised in the turn
                handle.outcome = ('error', exc)
                self._end(chat_id, run_id, 'fail', card=dict(handle.final_card) or None,
                          error={'code': 'worker_crashed', 'message': f'{type(exc).__name__}: {exc}', 'retryable': False})
        finally:
            handle.state = 'ended'
            self._forget(handle)
            handle.done.set()
            self.hub._publish_runs(chat_id)

    def _end(self, chat_id, run_id, event, *, card=None, reason=None, value=None, **kwargs):
        """`value`: the result of a run that finished or failed. A paused run has none."""
        from . import store
        with self._lock:
            handle = self._live.get((chat_id, run_id))
        usage = getattr(handle, 'usage', None)
        try:
            if event in ('finish', 'fail'):
                try:
                    store.end_run(self.hub.root, chat_id, run_id, event, value=value, card=card,
                                  live=self.live_check, usage=usage, **kwargs)
                except (OSError, ValueError) as exc:
                    if store.run_has(self.hub.root, chat_id, {'id': run_id}, 'end'):
                        raise  # The outcome is saved. The next write of the conversation records it.
                    event, reason = 'pause_by_itself', None
                    kwargs = {'error': {'code': 'save_failed', 'retryable': True,
                                        'message': f'Its result could not be saved ({save_error(exc)}). Resume '
                                                   'continues it from its last saved step.'}}
            if event not in ('finish', 'fail'):
                store.apply_run(self.hub.root, chat_id, run_id, event, card=card, live=self.live_check, usage=usage,
                                **({'reason': reason} if reason is not None else {}), **kwargs)
            self.hub.bus.publish('chat_saved', chat=chat_id)
        except Refused:
            pass
        except Exception as exc:  # noqa: BLE001 - the record then reads paused (no carrier); the next write saves it
            print(f'Run {run_id}: its end could not be saved: {type(exc).__name__}: {exc}', file=sys.stderr, flush=True)

    # -- turn begin and end ----------------------------------------------------------------------------------------

    def expect(self, chat_id, run_ids, turn):
        with self._lock:
            for rid in run_ids:
                self._expected[(chat_id, rid)] = turn

    def step_ended(self, step):
        """A step of an Assistant conversation ended: it is unregistered. Its runs are carried by their own handles and
        are not touched (4.8); a run nothing carries any more reads paused (`effective`) until a write saves it."""
        chat_id = step.target
        with self._lock:
            if self._turns.get(chat_id) is not step:
                return False
            del self._turns[chat_id]
            for key, task in list(self._expected.items()):
                if task is step:
                    del self._expected[key]
        return True

    def shutdown(self):
        """The interface stops: every executing run pauses, reason interrupted."""
        with self._lock:
            handles = list(self._live.values())
        for handle in handles:
            handle.reason = 'interrupted'
            handle.cancel.set()

    # -- card and page runs: carried by hub Tasks (Start on a card, Resume all on a card or page run, a job
    # page's Resume of an ended job); the Task's on_update maps its state to the run ---------------------------

    def card_update(self, chat_id, run_id, mode, *, origin_chat):
        """The on_update of the Task that carries a card or page run: it maps the Task's state to a run event and
        writes the record and the card in one write."""
        def on_update(task):
            self._task_update(chat_id, run_id, mode, task)
        on_update._origin_chat = origin_chat
        on_update._run = (chat_id, run_id)
        return on_update

    def starting(self, chat_id, run_id):
        with self._lock:
            self._starting.add((chat_id, run_id))

    def started(self, chat_id, run_id):
        with self._lock:
            self._starting.discard((chat_id, run_id))

    def attach_task(self, task):
        """Hub._begin registered the Task of a card or page run (called with the hub lock; this lock is a leaf)."""
        with self._lock:
            self._tasks[task.run] = task
            self._starting.discard(task.run)
            if task.target and task.kind != 'chat':
                self._jobs[task.target] = task.run

    def _detach(self, task):
        with self._lock:
            if self._tasks.get(task.run) is task:
                del self._tasks[task.run]
            for job, found in list(self._jobs.items()):
                if found == task.run and found not in self._live:
                    del self._jobs[job]

    def _task_update(self, chat_id, run_id, mode, task):
        from . import store
        try:
            chat = store.load_chat(self.hub.root, chat_id)
        except (OSError, ValueError, store.NotFound):
            return
        raw = run_records(chat).get(run_id)
        if raw is None:
            return
        record = effective(raw, BOOT, self.live_check(chat, raw))
        rs, ts = record.get('state'), task.state
        job = task.target if task.target and task.kind != 'chat' else None
        card, event, kwargs = {'task': task.id}, None, {}
        final = ts in ('paused', 'done', 'error', 'cancelled')
        if job:
            card['job_id'] = job
            with self._lock:
                self._jobs[job] = (chat_id, run_id)
        if ts == 'queued':
            card['status'] = 'queued'
        elif ts in ('starting', 'running'):
            card['status'] = 'started'
            if rs == 'waiting':
                event = 'admit'
        elif ts == 'pausing':
            card = {key: value for key, value in card.items() if key != 'task'}
        elif ts == 'paused':
            card['status'] = 'stopped'
            if rs == 'running' and getattr(task, 'pause_error', None) and not task.cancel.is_set():
                # It paused by itself after a provider error (an investigation's carrier, Hub._assistant_turn).
                event, kwargs = 'pause_by_itself', {'error': {'code': 'provider_error', 'message': task.pause_error,
                                                              'retryable': True}}
            elif rs in ('running', 'pausing'):
                event, kwargs = 'interrupted', {'reason': 'interrupted' if self.hub._closing else 'user'}
            elif rs == 'waiting':
                event, kwargs = 'pause', {'reason': 'interrupted'}
        elif ts == 'done':
            if task.result_status == 'paused':
                card['status'] = 'stopped'
                event, kwargs = 'pause_by_itself', {'error': {
                    'code': 'job_paused', 'message': 'The job paused by itself; Resume continues it.', 'retryable': True}}
            else:
                card['status'] = 'done'
                event = 'finish'
                kwargs = {'result': {'status': task.result_status, 'outcome': '', 'answer_id': None}}
                if mode in ('writeup', 'summarize', 'literature') and job:
                    try:
                        card['outputs'] = store.research_state(self.hub.root, job).get('outputs') or {}
                    except (store.NotFound, OSError, ValueError):
                        pass
        elif ts == 'error':
            card.update(status='failed', error=task.error)
            event, kwargs = 'fail', {'error': {'code': 'job_failed', 'message': task.error or 'The job failed.', 'retryable': False}}
        elif ts == 'cancelled':
            if rs == 'waiting' and self.hub._closing:
                card['status'] = 'stopped'
                event, kwargs = 'pause', {'reason': 'interrupted'}
            elif rs == 'waiting':
                card['status'] = 'cancelled'
                event = 'stop'
            else:
                card['status'] = 'cancelled' if rs == 'stopped' else 'stopped'
        try:
            if event is not None:
                if event in ('finish', 'pause_by_itself') and rs == 'waiting':  # it ended before its start was seen
                    store.apply_run(self.hub.root, chat_id, run_id, 'admit', live=self.live_check)
                if event == 'interrupted' and task.killed and not record.get('stop_requested'):
                    # Stopped through the Task itself (an old endpoint): the run ends stopped, as after Stop all.
                    store.apply_run(self.hub.root, chat_id, run_id, 'stop', live=self.live_check)
                saved, _, _ = store.apply_run(self.hub.root, chat_id, run_id, event, card=card, job=job,
                                              live=self.live_check, **kwargs)
            else:
                saved = store.update_run_card(self.hub.root, chat_id, run_id, card, job=job)
        except Refused:
            saved = store.update_run_card(self.hub.root, chat_id, run_id, card, job=job)
        except (OSError, ValueError, store.NotFound):
            saved = None
        finally:
            if final:  # after the write: until then the Task still carries the run
                self._detach(task)
        if saved is None:
            return
        self.hub.bus.publish('chat_saved', chat=chat_id)
        self.hub._publish_runs(chat_id, saved)
        if final:
            self.hub.loop.poke(chat_id)  # the card's end can make a scheduled successor due

    def resume_card(self, chat_id, record, additions=None):
        """The runtime side of resuming a card or page run (Resume all, or a job page's Resume): resume its job, or
        start it again from its request; an investigation run gets its carrier again (5.10). Returns the Task, or None
        when it cannot resume (the run then fails)."""
        from . import store
        rid, skill = record['id'], record.get('skill')
        job = (record.get('job') or {}).get('id')
        additions = additions or {}
        self.starting(chat_id, rid)
        try:
            if record.get('kind') == 'investigation':
                return self.hub._investigation_carrier(chat_id, record.get('for'), record)
            on_update = self.card_update(chat_id, rid, skill, origin_chat=None)
            if skill == 'prove' and job:
                return self.hub.resume_proof(job, queue=True, on_update=on_update, add_tokens=additions.get('tokens', 0),
                                             add_seconds=additions.get('seconds', 0), add_rounds=additions.get('rounds', 0))
            if skill in RESEARCH_MODES and job:
                return self.hub.resume_research(job, queue=True, on_update=on_update,
                                                additional_seconds=additions.get('seconds', 0),
                                                additional_tokens=additions.get('tokens', 0),
                                                additional_input_tokens=additions.get('input_tokens', 0),
                                                remove_input_limit=additions.get('remove_input_limit', False))
            return self._restart(chat_id, record)
        except Exception as exc:  # noqa: BLE001 - the run cannot resume: it fails with the reason, the others go on
            message = str(exc) or type(exc).__name__
            try:
                saved, _, _ = store.apply_run(self.hub.root, chat_id, rid, 'fail', live=self.live_check,
                                              card={'status': 'failed', 'error': message},
                                              error={'code': 'resume_refused', 'message': message, 'retryable': False})
                self.hub._publish_runs(chat_id, saved)
                self.hub.bus.publish('chat_saved', chat=chat_id)
                self.hub.loop.poke(chat_id)
            except (Refused, OSError, ValueError, store.NotFound):
                pass
            return None
        finally:
            self.started(chat_id, rid)

    def _restart(self, chat_id, record):
        """Start a card run again from its request (a card Task never waits for a step any more: 4.11)."""
        rid = record['id']
        on_update = self.card_update(chat_id, rid, record.get('skill'), origin_chat=chat_id)
        return self.hub._start_card_job(chat_id, record.get('skill'), record.get('request') or '',
                                        list(record.get('files') or []), {}, record.get('model'), on_update, rid)

    def task_of(self, chat_id, run_id):
        with self._lock:
            return self._tasks.get((chat_id, run_id))
