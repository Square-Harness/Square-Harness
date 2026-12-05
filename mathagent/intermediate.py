# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Files written for one step of a task, deleted by the last task that can use them once it is complete.

A job's per-call files (the request it sent and the stream it received, under artifacts/) are read again only to
settle or recover a call that was cut off; the pages a worker looked at serve its own run; the copies a conversation
keeps of a file serve its latest change. Everything that might be reused stays: outputs, checkpoints, candidates,
evidence, the calls a resume still needs.

SQUARE_KEEP_INTERMEDIATE=1 in the environment keeps them all, to debug or test a pipeline: nothing intermediate is
deleted (deleting a conversation or a project still deletes what it owns).
"""
import os
from pathlib import Path

KEEP_ENV = 'SQUARE_KEEP_INTERMEDIATE'


def keep():
    """Whether intermediate files are kept (the debugging switch)."""
    return os.environ.get(KEEP_ENV, '').strip().lower() not in ('', '0', 'false', 'no', 'off')


def _settled(call):
    """A call whose files nothing reads again: finished, or cut off and already charged (research._settle_estimate,
    proof.unsettled_interrupts). A running or interrupted call is resumed from its stream; an abandoned one is
    settled from it on the next resume unless that was done."""
    status = call.get('status')
    if status in ('running', 'interrupted'):
        return False
    measured = type((call.get('stats') or {}).get('eval_count')) is int
    return status != 'abandoned' or measured or 'charged_tokens' in call


def prune_calls(directory, calls, *, streams=True):
    """Delete the request files, and with `streams` the stream files, of a job's settled calls under
    `directory`/artifacts; each pruned call is marked `pruned` (its file names stay: the job's state requires them).
    Returns the number of files deleted. Nothing is deleted while the switch keeps intermediate files."""
    if keep():
        return 0
    artifacts, deleted = Path(directory) / 'artifacts', 0
    for call in calls:
        if (not isinstance(call, dict) or call.get('pruned') == 'all' or (call.get('pruned') and not streams)
                or not _settled(call)):
            continue
        names = [call.get('request')] + ([call.get('stream')] if streams else [])
        for name in names:
            if not isinstance(name, str) or '/' in name or name.startswith('.'):
                continue
            path = artifacts / name
            try:
                if path.is_file() and not path.is_symlink():
                    path.unlink()
                    deleted += 1
            except OSError:
                continue
        call['pruned'] = 'all' if streams else 'request'
    return deleted
