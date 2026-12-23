# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Allowlisted per-worker display records. Private prompts, calls and child context never enter the view."""

import json

from . import runs as _runs

FAILED = {'failed', 'error', 'budget_exhausted', 'budget_violation', 'context_overflow',
          'needs_recovery', 'needs_context', 'blocked', 'incomplete'}
STOPPED = {'stopped', 'cancelled', 'paused', 'interrupted', 'skipped', 'dismissed', 'set_aside'}


def _short(value, limit):
    return value[:limit] if isinstance(value, str) else ''


def _error(value):
    if not isinstance(value, dict) or not isinstance(value.get('code'), str):
        return None
    details = value.get('details')
    value = {**(details if isinstance(details, dict) else {}), **value}
    return {key: value[key] for key in ('code', 'scope', 'retryable', 'message', 'command') if key in value
            and isinstance(value[key], (str, bool))}


def _progress(value):
    fields = ('phase', 'completed', 'total', 'unit', 'scope', 'partial', 'resumable')
    if isinstance(value, dict) and isinstance(value.get('phase'), str):
        return {key: value[key] for key in fields if key in value}
    return None


# A run's state in the lane vocabulary (the page tells paused from stopped by the lane's `run`).
RUN_STATUS = {'waiting': 'waiting', 'running': 'running', 'pausing': 'running', 'paused': 'stopped',
              'finished': 'finished', 'failed': 'failed', 'stopped': 'stopped', 'scheduled': 'scheduled',
              'proposed': 'proposed', 'cancelled': 'stopped'}


def _status(card, child, parent_status, error, native, run=None):
    if run is not None and run.get('state') in RUN_STATUS:
        return RUN_STATUS[run['state']]  # the run record is the truth for the work's state
    state = card.get('status')
    child_state = child.get('status')
    if not child and card.get('agent_status'):
        return card['agent_status']
    if state in ('stopped', 'cancelled') or child_state in STOPPED:
        return 'stopped'
    if error or state in FAILED or native in FAILED or child_state in FAILED:
        return 'failed'
    if child_state == 'complete' or state == 'done':
        return 'finished'
    if parent_status in STOPPED or parent_status in ('complete', 'failed'):
        return 'stopped'
    if state in ('started', 'starting') or child_state == 'running':
        return 'running'
    return 'waiting'


def _usage(child, card):
    raw = child.get('usage') or {}
    return {**(card.get('agent_usage') or {}),
            **{dest: raw[src] for src, dest in (('tokens', 'output_tokens'), ('input_tokens', 'input_tokens'),
                                                ('seconds', 'seconds'), ('requests', 'requests'))
               if type(raw.get(src)) in (int, float)}}


def _run_view(run, begun):
    """``begun``: its worker's record shows work, whatever the run says of its start."""
    if run is None:
        return None
    view = _runs.summary(run)
    return {**{key: view[key] for key in ('id', 'state', 'reason', 'error', 'stop_requested', 'seconds')},
            # It can be paused, stopped or waiting without having begun.
            'started': begun or view['started_at'] is not None,
            # Its working time leaves out pauses and waits: `seconds`, and since `running_since` while it runs.
            'running_since': run.get('running_since'),
            **({'after': list(view['after'])} if view.get('after') and view.get('state') == 'scheduled' else {})}


def stopped_view(child):
    """Fields read by _lane after a stop. A stopped worker cannot be resumed."""
    view = {key: child[key] for key in ('card_index', 'job_id', 'usage', 'allocation', 'agent_timeline', 'tool_counts')
            if key in child}
    if child.get('progress'):
        view['progress'] = _progress(child['progress'])
    if isinstance(child.get('result'), dict):
        view['result'] = {'error': _error(child['result'].get('error'))}
    return view


def _asked(action, card, run, chain):
    """What the worker was asked. The earlier results attached to its request are its material, not the question."""
    saved, given = (run or {}).get('request') or '', action.get('request') or card.get('request') or ''
    # Planned work can start in other words than its record's (a delegation that takes a due run).
    request = saved if saved and given.startswith(saved) else given or saved
    route = (chain or {}).get('proof_routing') or {}
    for task in (*(route.get('tasks') or ()), *(route.get('later') or ())):
        # What the saved request holds after the question. A request changed at the start keeps it (_start_planned_child).
        attached = (task.get('request') or '')[len(task['input_request']):] if task.get('input_request') else ''
        if attached and request.endswith(attached):
            return request[:-len(attached)]
    return card.get('agent_asked') or request


def _lane(child, card, index, turn, batch, parent_status=None, run=None, chain=None):
    from ..orchestrator import web_report_fields
    action = child.get('action') or {}
    result = child.get('result') or {}
    error = _error(result.get('error')) or _error(card.get('agent_error'))
    if not error and card.get('error_code'):
        error = {'code': card['error_code'], 'message': card.get('error') or ''}
    native = result.get('status') or card.get('native_status')
    mode = action.get('mode') or card.get('mode') or 'explore'
    status = _status(card, child, parent_status, error, native, run)
    using = child.get('using')
    timeline, usage = child.get('agent_timeline') or card.get('agent_timeline') or [], _usage(child, card)
    return {'id': child.get('id') or card.get('child_id') or f'card-{index}',
            'turn_id': child.get('turn_id') or card.get('turn_id') or turn,
            'batch_id': child.get('batch_id') or card.get('batch_id') or batch,
            'card_index': index, 'mode': mode, 'objective': _asked(action, card, run, chain),
            'effort': action.get('effort') or card.get('effort') or '',
            'status': status,
            # The skill working for this worker right now (a Proof's reference check): never a saved outcome.
            'using': ({'mode': using['mode'], 'role': using.get('role')} if status == 'running' and isinstance(using, dict)
                      and isinstance(using.get('mode'), str) else None),
            'job_id': card.get('job_id') or child.get('job_id') or card.get('answer_id'),
            'answer_id': card.get('answer_id'), 'started_at': card.get('started_at') or card.get('time'),
            'ended_at': card.get('ended_at'), 'progress': _progress(child.get('progress') or card.get('agent_progress')),
            'allowance': child.get('allocation', card.get('agent_allowance')), 'usage': usage, 'error': error,
            'outcome': _short(card.get('outcome') or '', 1000),
            **(web_report_fields(card) if mode == 'web_research' else {}),
            'timeline': timeline,
            # How many times it used each tool, over the whole run (the timeline keeps its latest entries only). None
            # when they were not counted, which is not the same as none used.
            'tools': child['tool_counts'] if 'tool_counts' in child else card.get('agent_tools'),
            # The model its run was started with (each tab of the page chooses its own): shown on the job.
            'model': (run or {}).get('model') or None,
            # The Reasoning level it was started with. Runs ended before this was kept say nothing.
            'reasoning': ((run or {}).get('frozen') or {}).get('reasoning_effort'),
            'run': _run_view(run, bool(timeline or any(usage.values())))}


def _legacy_batches(items, start, stop):
    """Match old delegate tool calls back to route cards within this turn, preserving duplicate requests."""
    available = [i for i in range(start, stop) if items[i].get('role') == 'route' and items[i].get('orchestrated')]
    result = {}
    for index in range(start, stop):
        message = items[index]
        if message.get('role') != 'assistant':
            continue
        group = None
        for slot, call in enumerate(message.get('tool_calls') or []):
            fn = call.get('function') or {}
            if fn.get('name') != 'delegate':
                group = None
                continue
            if group is None:
                group = f'legacy-{start}-batch-{index}-{slot}'
            args = fn.get('arguments') or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    continue
            if not isinstance(args, dict):
                continue
            match = next((i for i in available if items[i].get('mode') == args.get('mode')
                          and items[i].get('request') == args.get('request')), None)
            if match is not None:
                available.remove(match)
                result[match] = group
    return result


def _legacy_receipts(items, start, stop):
    """Identify old delegate receipts without exposing tool payloads or guessing between same-mode workers."""
    receipts = []
    for item in items[start:stop]:
        if item.get('role') == 'tool' and item.get('tool_name') == 'delegate':
            try:
                value = json.loads(item.get('content') or '')
            except (ValueError, TypeError):
                continue
            if isinstance(value, dict) and isinstance(value.get('result'), dict):
                receipts.append(value)
    cards = [i for i in range(start, stop) if items[i].get('role') == 'route' and items[i].get('orchestrated')]
    result = {}
    for i in cards:
        card = items[i]
        job = card.get('job_id') or card.get('answer_id')
        matches = [r for r in receipts if job and r.get('job_id') == job and r.get('mode') == card.get('mode')]
        if not matches and not job and sum(items[j].get('mode') == card.get('mode') for j in cards) == 1:
            matches = [r for r in receipts if r.get('mode') == card.get('mode')]
        if len(matches) == 1:
            saved = matches[0]['result']
            result[i] = {'native_status': saved.get('status'), 'agent_error': _error(saved.get('error')),
                         'agent_progress': _progress(saved.get('progress'))}
    return result


def agents(chat, *, current_only=False, states=None):
    """The worker lanes of the conversation. `states`: the chains whose children are read (default: the newest
    chain and every older open one); a child's worker fields come from its run's checkpoint while it runs."""
    from . import store
    if states is None:
        states = store.all_chains(chat)
    items = chat.get('transcript') or []
    owner = {}
    for chain in states:
        for child in chain.get('children') or []:
            if isinstance(child, dict):
                owner.setdefault(id(child), chain)
    children = [store.child_view(chat, child) for chain in states for child in chain.get('children') or []
                if isinstance(child, dict)]
    owners = [owner[id(child)] for chain in states for child in chain.get('children') or [] if isinstance(child, dict)]
    chain_of = {child.get('id'): chain for child, chain in zip(children, owners)}
    chains = {chain.get('id'): chain for chain in states}
    state = states[0] if states else {}
    indexed = {child['card_index']: child for child in children if type(child.get('card_index')) is int}
    # Saved run records: a card with `run` takes its state from it, a child from the run of that child. Records
    # derived for an older conversation are not used here (its lanes keep today's rules). This view cannot see live
    # carriers: it reads every record of this process as live (the chat route corrects the rest).
    saved = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    by_id = {rid: _runs.effective(record, _runs.BOOT, True) for rid, record in saved.items() if isinstance(record, dict)}
    by_child = {}
    for record in by_id.values():
        if (record.get('origin') or {}).get('child'):
            by_child[record['origin']['child']] = record  # in id order: the latest run of a child wins
    lanes, seen = [], set()
    if not current_only:
        lanes.extend({'tools': None, **lane} for lane in chat.get('archived_agent_lanes') or [])
        bounds = [i for i, item in enumerate(items) if item.get('role') == 'user']
        if not bounds or bounds[0] != 0:
            bounds.insert(0, 0)
        for start, stop in zip(bounds, [*bounds[1:], len(items)]):
            old_cards = any(item.get('role') == 'route' and item.get('orchestrated') and not item.get('batch_id')
                            for item in items[start:stop])
            legacy = _legacy_batches(items, start, stop) if old_cards else {}
            receipts = _legacy_receipts(items, start, stop) if old_cards else {}
            for index in range(start, stop):
                card = items[index]
                if card.get('role') != 'route' or not card.get('orchestrated'):
                    continue
                child = indexed.get(index, {})
                chain = chain_of.get(child.get('id'), state) if child else {}
                if index in receipts:
                    card = {**receipts[index], **card}
                run = by_id.get(card.get('run')) if card.get('run') else by_child.get(child.get('id'))
                lane = _lane(child, card, index, chain.get('id') if child else f'legacy-{start}',
                             legacy.get(index, f'legacy-{start}'), chain.get('status') if child else 'set_aside', run,
                             chain or chains.get((run or {}).get('for')))
                if not child and run is None and lane['status'] in ('running', 'waiting'):
                    lane['status'] = 'stopped'
                lanes.append(lane)
                seen.add(lane['id'])
    for child in children:
        if child.get('id') in seen:
            continue
        idx = child.get('card_index')
        chain = chain_of.get(child.get('id'), state)
        card = items[idx] if type(idx) is int and 0 <= idx < len(items) and items[idx].get('role') == 'route' else {}
        lane = _lane(child, card, idx if card else None, chain.get('id'), child.get('batch_id') or chain.get('id'), chain.get('status'),
                     by_id.get(card.get('run')) if card.get('run') else by_child.get(child.get('id')), chain)
        lanes.append(lane)
        seen.add(lane['id'])
    # Scheduled work with a card (stage 3, 7.4): a lane that says what it waits for. No lane for proposals, nor for
    # cancelled records that never started.
    cards = {item.get('run'): index for index, item in enumerate(items)
             if item.get('role') == 'route' and item.get('run') and not item.get('orchestrated')}
    for rid, record in by_id.items():
        if record.get('state') != 'scheduled' or rid not in cards:
            continue
        index = cards[rid]
        lane = _lane({}, items[index], index, record.get('for') or f'scheduled-{rid}', f'scheduled-{rid}', None, record,
                     chains.get(record.get('for')))
        if lane['id'] not in seen:
            lanes.append(lane)
            seen.add(lane['id'])
    inv = next((chain.get('investigation') for chain in states if chain.get('investigation')), None) or {}
    inv_state = next((chain for chain in states if chain.get('investigation')), {})
    active_turn = inv_state.get('id')
    if inv.get('approved'):
        for task in (inv.get('plan') or {}).get('tasks', []):
            slot = (inv.get('tasks') or {}).get(task['id'], {})
            ident = slot.get('child_id')
            if not ident or ident in seen:
                continue
            lane = _lane({'id': ident, 'status': slot.get('status'), 'action': {**task, 'request': task['objective']},
                          'allocation': (inv.get('allowances', {}).get(task['id']) or {}).get('tokens')},
                         {}, None, active_turn, slot.get('batch_id') or active_turn, inv_state.get('status'), by_child.get(ident))
            lane['outcome'] = slot.get('reason') or ''
            lanes.append(lane)
    return lanes


def archive_turn(chat, previous):
    """A closed chain leaves the conversation file: its lanes are kept on their cards (or archived without one)."""
    if not (previous or {}).get('id'):
        return
    for lane in agents(chat, current_only=True, states=[previous]):
        index = lane['card_index']
        if index is None:
            # Planned or cancelled before acquiring a worker. No card will ever be written for it.
            lane['status'] = 'stopped' if lane['status'] in ('waiting', 'running') else lane['status']
            chat.setdefault('archived_agent_lanes', []).append(lane)
        else:
            chat['transcript'][index].update(child_id=lane['id'], turn_id=lane['turn_id'], batch_id=lane['batch_id'],
                agent_usage=lane['usage'], agent_allowance=lane['allowance'], agent_error=lane['error'],
                agent_progress=lane['progress'], agent_timeline=lane['timeline'], agent_tools=lane['tools'],
                agent_status=lane['status'])
            # Planned work of another message can still start with a changed request.
            if lane['turn_id'] == previous['id']:
                chat['transcript'][index]['agent_asked'] = lane['objective']
