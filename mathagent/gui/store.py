# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Read-only views of saved proof and research jobs, and the interface's chats.

Job views never write engine state. Chat sessions are the interface's own
records: the terminal keeps chat in memory, while a browser tab or phone needs
the conversation to survive a reload.
"""
import codecs
from dataclasses import dataclass
from contextlib import contextmanager, nullcontext, suppress
from datetime import datetime, timezone
import copy
import errno
import fcntl
import hashlib
from graphlib import TopologicalSorter
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import threading
import time
import unicodedata
import uuid
import zipfile
import zlib
from urllib.parse import unquote, urlsplit

from ..reporting import one_line
from ..ledger import MAX_FILE_BYTES, ProofStore, _ID, _ARTIFACT, _atomic_write, _directory, _read, _regular, _now, _sync_directory
from ..format_request import (can_recover_previous_markdown, compile_followup_request, markdown_conversion_request,
                              pdf_location_request, previous_markdown_request)
from ..worker_errors import WorkerInputError
from ..literature import LiteratureError, LiteratureTools, UNLIMITED_SOURCE
from ..litreview import ReviewRunner, STATEMENT, _has_locator, _publication_record
from ..reporting import job_output_budget, output_totals, reported_output
from ..router import WORKER_NAMES
from ..model_limits import UNLIMITED_SECONDS
from ..research import PINNED_SOURCE_BYTES, _job_directory, _read_state as _read_research, exhausted_resource
from ..review import READINGS_PIPELINE, variant_for_state
from ..review_position import manuscript_has_title
from ..review_export import review_bibtex, review_markdown
from ..tools import (ATTACHMENT_TEXT, LOCAL_PDF_BYTES, OFFICE_SUFFIXES, READ_GROUPS, SKIP, Workspace, admitted_source,
                     content_version, copy_name_parts, decode_text, editor_lines, file_digest, file_fingerprint, generic_source_name,
                     generic_source_text, is_project_notebook, is_source_archive, numbered_names, publish_new,
                     register_source, source_bytes, source_candidate,
                     source_file, source_suffix, text_name, unlink_if_unchanged as unlink_upload, unregister_source)
from ..style import (delete_profile, edit_profile, list_profiles, load_choice, macro_definitions, public_profile, read_template,
                     rename_profile, save_choice, scan, set_template)
from ..writeup import (SOURCE_BUNDLE_BYTES, TEMPLATE_SUFFIXES, before_review, delivered_bundle, delivery_folder,
                       download_name, entry_identifiers, record_identifiers, review_pending, unverified_figures)
from .. import conversation_view, images, memory, questions
from .source_lines import PaperSourceLines
from . import agent_views, chat_format, personalization, projects, runs

CHAT_MODES = ('explore', 'free')
SAVED_CHAT_MODES = (*CHAT_MODES, 'critic')
# How the interface names a suggestion in chat previews, including saved suggestions.
# A conversation's own answer is an Answer there, whichever worker wrote it.
ROUTE_NAMES = {**WORKER_NAMES, 'critic': 'Answer', 'explore': 'Answer', 'clarify': 'Question'}
_EXPERIMENT = re.compile(r'^exp-\d{8}-\d{6}-[0-9a-f]{6}$')
_ARTIFACT_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
# Types a sandbox run may return and the interface can show (served by /api/artifacts).
ARTIFACT_MIME = {'.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.html': 'text/html',
                 '.csv': 'text/csv', '.txt': 'text/plain', '.json': 'application/json'}


def artifact_url(experiment_id, name):
    return f'/api/artifacts/{experiment_id}/{name}'


def experiment_item(experiment_id, status, artifacts, purpose=''):
    """A transcript item listing a sandbox run's files as artifacts, or None when there are none.

    Each artifact is {artifact_id, filename, mime_type, url, width, height, bytes}; ``artifacts``
    may give a ``name`` or a workspace ``path`` per file. The endpoint validates both again.
    """
    if not isinstance(experiment_id, str) or not _EXPERIMENT.match(experiment_id):
        return None
    shown = []
    for artifact in artifacts or []:
        name = artifact.get('name') or str(artifact.get('path', '')).rsplit('/', 1)[-1]
        mime = ARTIFACT_MIME.get(Path(name).suffix.lower())
        if mime is None or not _ARTIFACT_NAME.match(name):
            continue
        shown.append({'artifact_id': f'{experiment_id}/{name}', 'filename': name, 'mime_type': mime,
                      'url': artifact_url(experiment_id, name), 'width': artifact.get('width'),
                      'height': artifact.get('height'), 'bytes': artifact.get('bytes')})
    if not shown:
        return None
    from ..numerics.executor import MAX_ARTIFACTS  # the run's own file cap: the card shows every file it returned
    return {'role': 'experiment', 'content': '', 'experiment': experiment_id, 'run_status': str(status or ''),
            'purpose': str(purpose or '')[:300], 'artifacts': shown[:MAX_ARTIFACTS], 'time': _now()}


def _tool_experiment(message):
    """The experiment item for a saved execute_python result, if it produced figures."""
    if message.get('tool_name') != 'execute_python':
        return None
    try:
        value = json.loads(message.get('content') or '')
    except (TypeError, ValueError):
        return None
    if not isinstance(value, dict):
        return None
    return experiment_item(value.get('experiment_id'), value.get('status'),
                           [*(value.get('figures') or []), *(value.get('charts') or []), *(value.get('files') or [])])
OFFICE_MIME = {
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
BINARY_UPLOADS = OFFICE_SUFFIXES | {'.pdf', '.png', '.jpg', '.jpeg', '.webp'}
UPLOAD_SUFFIXES = ATTACHMENT_TEXT | BINARY_UPLOADS  # what the model reads (archives apart)
UPLOAD_BYTES = 20 * 1024 * 1024
_chat_lock = threading.RLock()
# Two bounds on a conversation's file, with two jobs.
# Highest tested admission range, also the fallback on a host without a memory controller.
# MAX_FILE_BYTES separately bounds saved work, including work already in flight.
CHAT_BYTES = 32 * 1024 * 1024
STREAM_BYTES = 4 * 1024 * 1024
_RESEARCH_ARTIFACT = re.compile(r'[0-9]{4,}-[A-Za-z0-9_-]+\.md\Z')
_cache_lock = threading.RLock()
_cache = {}
_cached_files = {}  # path -> (file version, keys for this file in _cache)
_CACHE_EACH = 512  # views kept per use; a use that fills its share is emptied alone
_cache_counts = {}  # use -> views of that use in _cache
_UNREAD = object()


class NotFound(LookupError):
    """A requested job, chat, artifact or approval does not exist."""


@dataclass
class _CachedView:
    file_version: tuple
    revision: object
    value: object = _UNREAD
    index: bytes = b''

    def read(self, load):
        if self.value is _UNREAD:
            self.value = load()
        return self.value

    def keep_index(self, data):
        """Bound the combined search and recall indexes to one search pass's worth
        of ASCII bytes. Expiring an index never invalidates its row or last answer."""
        if len(data) > SEARCH_BUDGET:
            return
        packed = zlib.compress(data, level=1)
        if len(packed) > SEARCH_BUDGET:
            return
        with _cache_lock:
            total = len(packed) + sum(len(v.index) for v in _cache.values() if v is not self)
            for other in _cache.values():
                if total <= SEARCH_BUDGET:
                    break
                if other is not self and other.index:
                    total -= len(other.index)
                    other.index = b''
            self.index = packed


def _forget_cached_file(path):
    with _cache_lock:
        group = _cached_files.pop(path, None)
        if group is not None:
            for key in group[1]:
                del _cache[key]
                _cache_counts[key[1]] -= 1


def _forget_use(use):
    """Empty one use's views: a listing of many conversations and the memory tool's reading of them each have
    their own share, so that one does not empty the other's (found: from 256 conversations, every search and
    listing read all of them again)."""
    for key in [key for key in _cache if key[1] == use]:
        del _cache[key]
        group = _cached_files.get(key[0])
        if group is not None:
            group[1].discard(key)
            if not group[1]:
                del _cached_files[key[0]]
    _cache_counts[use] = 0


def _file_version(info):
    return info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size


def _cache_view(path, use, revision=None, *, create=True):
    """Keep the current view for each use of a file. Parse outside the lock."""
    key = (path, use)
    with _cache_lock:
        version = _file_version(path.lstat())
        view = _cache.get(key)
        if view is not None and view.file_version == version and view.revision == revision:
            return view
        if not create:
            return None
        # A save invalidates the other uses too, even if nobody requests them again.
        group = _cached_files.get(path)
        if group is not None and group[0] != version:
            _forget_cached_file(path)
        if key not in _cache and _cache_counts.get(use, 0) >= _CACHE_EACH:
            _forget_use(use)
        # An in-flight reader can finish filling its old view without replacing this one.
        view = _CachedView(version, revision)
        if key not in _cache:
            _cache_counts[use] = _cache_counts.get(use, 0) + 1
        _cache[key] = view
        _cached_files.setdefault(path, (version, set()))[1].add(key)
        return view


def _cached(path, load, use, *, revision=None):
    return _cache_view(path, use, revision).read(load)


def locked(directory, filename='run.lock'):
    """True while an engine process holds the job's run lock.

    Probing takes a shared lock for microseconds and is only used for jobs whose
    saved status says running, to tell live work from an interrupted process.
    """
    try:
        fd = os.open(directory / filename, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    else:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    finally:
        os.close(fd)


def parse_stream(text):
    """Accumulate an Ollama NDJSON stream; a killed writer may leave a partial last line."""
    out = {'text': '', 'thinking': '', 'tool_calls': [], 'done': False, 'stats': {}}
    fragments = {'text': [], 'thinking': []}
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            break
        if not isinstance(event, dict):
            continue
        message = event.get('message') if isinstance(event.get('message'), dict) else {}
        for key, field in (('text', 'content'), ('thinking', 'thinking')):
            if isinstance(message.get(field), str):
                fragments[key].append(message[field])
        if isinstance(message.get('tool_calls'), list):
            out['tool_calls'].extend(message['tool_calls'])
        if event.get('done'):
            out['done'] = True
            out['stats'] = {k: event[k] for k in ('eval_count', 'prompt_eval_count', 'done_reason', 'eval_duration')
                            if k in event}
    out.update({key: ''.join(parts) for key, parts in fragments.items()})
    return out


def stream_chunk(path, start=0):
    """Complete lines of a stream file from byte offset `start`."""
    if type(start) is not int or start < 0:
        raise ValueError('Stream offset must be a nonnegative integer')
    _regular(path)
    size = path.lstat().st_size
    reset = start > size
    if reset:
        start = 0
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        stream.seek(start)
        data = stream.read(min(size - start, STREAM_BYTES))
    cut = data.rfind(b'\n') + 1
    parsed = parse_stream(data[:cut].decode('utf-8', errors='replace'))
    return {'file': path.name, 'start': start, 'end': start + cut, 'reset': reset, **parsed}


def _json_artifact(name, text):
    out = {'name': name, 'size': len(text.encode()), 'text': text}
    if name.endswith('.jsonl') or '-stream' in name:
        out['stream'] = parse_stream(text)
    else:
        try:
            out['json'] = json.loads(text)
        except ValueError:
            pass
    return out


def _artifacts(directory, pattern):
    found = []
    for path in sorted((directory / 'artifacts').iterdir()):
        if pattern.fullmatch(path.name) and not path.is_symlink():
            found.append({'name': path.name, 'size': path.lstat().st_size})
    return found


# -- proofs -----------------------------------------------------------------

def _proof_directory(root, proof_id):
    if not isinstance(proof_id, str) or not _ID.fullmatch(proof_id):
        raise ValueError('Invalid proof ID')
    directory = Path(root) / '.mathagent' / 'proofs' / proof_id
    if not directory.exists():
        raise NotFound('Unknown proof job')
    for path in (directory.parent.parent, directory.parent, directory, directory / 'artifacts'):
        _directory(path)
    return directory


def _budget(used, limit):
    return {'used': used, 'limit': limit}


def _live_context(call):
    allocation = (call or {}).get('allocation') or (call or {}).get('context') or {}
    if 'input_tokens' in allocation and 'context_tokens' in allocation:
        return {'context': _budget(allocation['input_tokens'], allocation['context_tokens'])}
    return {}


def _live_call(directory, call):
    """The model call a running job is making: the stream its page follows, and for how long it has run. The call's
    request is written once, just before it is sent, so that file dates the call."""
    sent = (directory / 'artifacts' / call['request']).lstat().st_mtime
    return {'file': call['stream'], 'role': call['role'], 'seconds': round(max(0, time.time() - sent), 1)}


def _working_time(state, running):
    used = state['seconds_used']
    checkpoint = state.get('active_checkpoint_wall')
    if running and isinstance(checkpoint, (int, float)):
        used += max(0, time.time() - checkpoint)
    limit = state['settings']['max_seconds']
    return _budget(round(used, 1), None if limit == UNLIMITED_SECONDS else limit)


def _review_counts(state):
    """Candidates by review status. Legacy v1 jobs recorded claims instead and show none."""
    counts = {}
    for candidate in state['candidates'] if state['version'] == 2 else []:
        status = candidate.get('review_status', 'unreviewed')
        counts[status] = counts.get(status, 0) + 1
    return counts


def _candidate_text(store, candidate):
    """A candidate's saved text, or None when the file no longer matches its digest."""
    try:
        text = store.read_artifact(candidate['artifact'])
    except ValueError:
        return None
    return text if hashlib.sha256(text.encode()).hexdigest() == candidate.get('sha256') else None


def _can_add_allowance(state):
    """Whether "Resume with more budget" applies: an unfinished proof, or one that stopped on its allowance."""
    from ..proof import TERMINAL, budget_stop
    return state['status'] not in TERMINAL or budget_stop(state)


def proof_request_text(state):
    """The task as the user reads it (a saved handoff Proof shows the user's request, not controller text)."""
    from ..proof import request_text
    return request_text(state)


def _proof_active(state, directory, active):
    status = state['status']
    if status not in ('running', 'waiting_for_evidence'):
        return False
    return state['id'] == active or locked(directory, 'evidence-service.lock' if status == 'waiting_for_evidence' else 'run.lock')


def _job_counters(state):
    """Only what a row needs to track usage. A lock can change without a state write,
    so cache both token totals and keep the clock live."""
    return {'seconds_used': state['seconds_used'], 'active_checkpoint_wall': state.get('active_checkpoint_wall'),
            'settings': {'max_seconds': state['settings']['max_seconds']},
            'tokens': {running: job_output_budget(state, running) for running in (False, True)}}


def _job_row(state):
    """The static part of a job listing. Leave manuscript text, drafts and calls out of the cache."""
    return {'id': state['id'], 'status': state['status'], 'updated_at': state['updated_at'],
            'created_at': state['created_at'], 'sources': [s['path'] for s in state['sources']]}


def _listed_job(row, counters, running):
    return {**row, 'running': running, 'tokens': dict(counters['tokens'][running]),
            'seconds': _working_time(counters, running)}


def _proof_steps(state):
    """Where a proof stands, for its card: the step under way or next, what became of each attempt (its last
    candidate), and whether a second reader read the answer it gives. Legacy v1 jobs have none of these."""
    from ..proof import claim_assessment
    if state['version'] != 2:
        return {'pending': None, 'attempts': []}
    pending = state['pending']
    selected = next((candidate for candidate in state['candidates'] if candidate['id'] == state['selected_candidate']), None)
    last = {candidate['attempt']: candidate for candidate in state['candidates']}
    return {'pending': {key: pending[key] for key in ('index', 'phase', 'kind')} if pending else None,
            'claim_outcome': claim_assessment(state, selected)['claim_outcome'],
            'reviewed': bool(selected) and selected.get('review_status', 'unreviewed') not in ('unreviewed', 'review_unavailable'),
            'attempts': [{'index': index, 'kind': candidate['kind'],
                          'review_status': candidate.get('review_status', 'unreviewed'),
                          'transport_complete': candidate['transport_complete']} for index, candidate in last.items()]}


def _proof_listing(state):
    return {**_job_row(state), 'kind': 'proof', 'version': state['version'],
            'title': one_line(proof_request_text(state), 140),
            'rounds': _budget(state['rounds_started'], state['settings']['max_rounds']),
            'reviews': _review_counts(state), **_proof_steps(state)}, _job_counters(state)


def list_proofs(root, active=None):
    root = Path(root)
    base = root / '.mathagent' / 'proofs'
    if not base.is_dir() or base.is_symlink():
        return []
    jobs = []
    for path in base.iterdir():
        if not _ID.fullmatch(path.name) or path.is_symlink():
            continue
        try:
            row, counters = _cached(path / 'state.json', lambda: _proof_listing(ProofStore.load(root, path.name).state),
                                    'job-list')
        except (OSError, ValueError):
            continue
        jobs.append(_listed_job(row, counters, _proof_active(row, path, active)))
    return sorted(jobs, key=lambda job: job['updated_at'], reverse=True)


def _evidence_usage(root, state, running):
    """What the job serving a Proof's pending evidence request has used so far.

    The Proof is charged for it when it receives the result. Until then its own counters stand still,
    so the view adds the running job's usage: output tokens and working time keep growing on the page."""
    request = state.get('evidence_request')
    if state['status'] != 'waiting_for_evidence' or not isinstance(request, dict) or request.get('kind') not in ('check', 'literature'):
        return None
    from ..proof_support import evidence_job
    try:
        job_id, folder = evidence_job(state['id'], request)
        directory = _job_directory(root, job_id, folder)
        job = _cached(directory / 'state.json', lambda: _job_counters(_read_research(directory, job_id, verify=False)),
                      'evidence-usage')
        return {'job_id': job_id, 'tokens': dict(job['tokens'][running]), 'seconds': _working_time(job, running)['used']}
    except (LookupError, OSError, ValueError, TypeError, NotFound):
        return None  # Not started yet, or unreadable: the Proof's own counters are shown.


def proof_detail(root, proof_id, active=None):
    detail, _ = _proof_snapshot(root, proof_id, active)
    return detail


def _proof_snapshot(root, proof_id, active=None):
    """Read the answer and its pinned sources together. Only the detail goes to the browser."""
    from ..proof import claim_assessment
    directory = _proof_directory(root, proof_id)
    store = ProofStore.load(root, proof_id)
    s = store.state
    running = _proof_active(s, directory, active)
    call = next((c for c in reversed(s['calls']) if c.get('status') == 'running'), None) if running else None
    settings = s['settings']
    tokens, seconds = job_output_budget(s, running), _working_time(s, running)
    serving = _evidence_usage(root, s, running)
    if serving:
        tokens = {**tokens, **{key: tokens[key] + serving['tokens'][key] for key in ('used', 'reserved', 'uncertain')}}
        seconds = {**seconds, 'used': round(seconds['used'] + serving['seconds'], 1)}
    detail = {
        'id': s['id'], 'kind': 'proof', 'version': s['version'], 'legacy': s['version'] != 2,
        'goal': proof_request_text(s), 'status': s['status'], 'stop_reason': s.get('stop_reason'),
        'recovery_notice': s.get('recovery_notice'),
        'created_at': s['created_at'], 'updated_at': s['updated_at'], 'revision': s['revision'],
        'settings': settings,
        'evidence_request': s.get('evidence_request'),
        'images': s.get('images', []),
        'budget': {'rounds': _budget(s['rounds_started'], settings['max_rounds']),
                   'tokens': tokens, 'seconds': seconds,
                   **_live_context(call)},
        'progress': s.get('progress'),
        'sources': [{'path': src['path'], 'sha256': src.get('sha256'),
                     'lines': len(src['content'].splitlines())} for src in s['sources']],
        'calls': s['calls'], 'running': running,
        'live': {**_live_call(directory, call), 'round': call['round']} if call else None,
        'artifacts': _artifacts(directory, _ARTIFACT),
    }
    if s['version'] != 2:
        # A v0.4 job: readable, never resumed. Its proof.md is the audited candidate, if any.
        proof = directory / 'proof.md'
        detail.update(candidates=[], reviews=[], pending=None, selected_candidate=None, initial_candidate=None,
                      selection_history=[], answer=_read(proof) if proof.exists() else None)
        return detail, s['sources']
    selected = next((c for c in s['candidates'] if c['id'] == s['selected_candidate']), None)
    detail.update(candidates=s['candidates'], reviews=s['reviews'], pending=s['pending'],
                  selected_candidate=s['selected_candidate'], initial_candidate=s['initial_candidate'],
                  selected_review_status=selected.get('review_status', 'unreviewed') if selected else 'unreviewed',
                  **claim_assessment(s, selected),
                  allowance_additions=s.get('allowance_additions', []),
                  charge_resettlements=s.get('charge_resettlements', []),
                  can_add_allowance=_can_add_allowance(s),
                  selection_history=s.get('selection_history', []),
                  answer=_candidate_text(store, selected) if selected else None)
    return detail, s['sources']


def trash_proof(root, proof_id):
    """Move a proof job into .mathagent/trash/proofs; moving the folder back into proofs/ restores it.

    The job's run lock is held throughout, so no controller can be writing it."""
    directory = _proof_directory(root, proof_id)
    trash = Path(root) / '.mathagent' / 'trash'
    _directory(trash, create=True)
    _directory(trash / 'proofs', create=True)
    target = trash / 'proofs' / f'{proof_id}-{time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())}'
    if target.exists() or target.is_symlink():
        target = target.with_name(target.name + '-' + uuid.uuid4().hex[:6])
    store = ProofStore.load(root, proof_id)
    with store._file_lock('evidence-service.lock'), store.lock():
        os.rename(directory, target)
    _forget_cached_file(directory / 'state.json')
    _sync_directory(directory.parent)
    return target


def proof_sources(root, proof_id):
    _proof_directory(root, proof_id)
    return [{'path': src['path'], 'sha256': src.get('sha256'), 'content': src['content']}
            for src in ProofStore.load(root, proof_id).state['sources']]


def proof_report(root, proof_id):
    directory = _proof_directory(root, proof_id)
    out = {}
    for name in ('report', 'ledger'):
        path = directory / (name + '.md')
        out[name] = _read(path) if path.exists() else ''
    return out


def proof_artifact(root, proof_id, name):
    directory = _proof_directory(root, proof_id)
    if not _ARTIFACT.fullmatch(name):
        raise ValueError('Invalid artifact name')
    path = directory / 'artifacts' / name
    if not path.exists():
        raise NotFound('Unknown artifact')
    return _json_artifact(name, _read(path))


def proof_stream(root, proof_id, name, start=0):
    directory = _proof_directory(root, proof_id)
    if not _ARTIFACT.fullmatch(name) or not name.endswith('.jsonl'):
        raise ValueError('Invalid stream name')
    path = directory / 'artifacts' / name
    if not path.exists():
        raise NotFound('Unknown stream')
    return stream_chunk(path, start)


# -- literature and referee reports ----------------------------------------

def research_state(root, job_id, *, verify=True):
    if not isinstance(job_id, str) or not _ID.fullmatch(job_id):
        raise ValueError('Invalid research ID')
    if not (Path(root) / '.mathagent' / 'research' / job_id).exists():
        raise NotFound('Unknown research job')
    directory = _job_directory(root, job_id)
    state = _read_research(directory, job_id, verify=verify)
    if state['kind'] == 'writeup' and review_pending(state):
        # Show the delivery with the review's current progress and cost.
        original = before_review(directory, state)
        for key in ('document', 'draft', 'title', 'outputs', 'compile', 'readiness', 'gates', 'selected', 'source_files'):
            state[key] = original.get(key)
        state['review_pending'] = True
    return state


def _variant(state):
    """The kind of a saved job as the interface shows it: a review saved at Low effort was a typo check."""
    return 'typos' if variant_for_state(state) == 'typos' else state.get('variant')


def _survey_check(state):
    """What came of a survey's independent check (literature_explore.py): it may not have run, or not to its end. A
    survey of given sources, or without the web, has none to run (survey.py, _needs_reader)."""
    survey = state['survey']
    return survey.get('outcome') or ('not_planned' if survey.get('version') == 2 and not state.get('companion') else None)


def _mathematics_read(state):
    """Whether a model read the mathematics of the write-up delivered. A round after which only the wording changed does
    not read it again: any round that did counts."""
    return (not review_pending(state) and state.get('review_offer') not in ('offered', 'declined')
            and any((review.get('layers') or {}).get('fidelity') == 'done' for review in state.get('reviews') or []))


def _research_listing(state):
    # A style is listed under its name: its goal is a note about the articles, or a default sentence.
    title = state.get('style_name') if state['kind'] == 'style' else None
    if state['kind'] == 'writeup' and state.get('conversion_source'):
        source = next((s for s in state['sources'] if s['id'] == state['conversion_source']), {})
        title = one_line(state.get('title') or Path(source.get('path', '')).stem, 140)
    title = title or one_line(proof_request_text(state), 140)
    progress = state.get('progress')
    job = {**_job_row(state), 'kind': state['kind'], 'phase': state['phase'], 'title': title,
           # The saved scope is the whole request: a row keeps its title instead.
           'progress': {**progress, 'scope': title} if progress else None, 'pipeline': state.get('pipeline'),
           'variant': _variant(state), 'verdict': state.get('verdict') or None, 'level': state.get('level'),
           **({'unweighed': state['unweighed']} if 'unweighed' in state else {})}
    if state['kind'] == 'literature':
        outputs = state.get('outputs') or {}
        # Older reading lists saved the review in the draft without publishing separate files.
        job.update(has_review=bool(outputs.get('review') or (state.get('draft') or '').strip()), outputs=outputs)
        if state.get('survey') and state.get('pipeline') == ReviewRunner.PIPELINE:
            job['independent_check'] = _survey_check(state)
    elif state['kind'] == 'writeup':
        # What the write-up was given of the person's own (its conversation card says it): the style it follows,
        # once chosen, how many of their LaTeX macros it had, and whether it had their standing instructions.
        style, personal = state.get('style'), state.get('personal') or {}
        built = state.get('compile')
        job.update(review_offer=state.get('review_offer'), reviewed=_mathematics_read(state), conversion_source=state.get('conversion_source'),
                   review_round=state.get('review_round', 0), revisions=state.get('revisions'),
                   compile={key: built.get(key) for key in ('available', 'ok')} if built else None, style=style.get('label') if isinstance(style, dict) else None,
                   style_checked=bool(state.get('style_checked')), personal_macros=len(personal.get('macros') or {}),
                   personal_instructions=bool(str(personal.get('instructions') or '').strip()))
        if state.get('outputs'):
            job['outputs'] = state['outputs']  # A later compile can add a PDF to an existing chat card.
    elif state.get('pipeline') == READINGS_PIPELINE:
        job.update(has_preliminary=bool(state.get('preliminary') and state.get('draft')),
                   outputs=state.get('outputs') or {})
    return job, _job_counters(state)


def list_research(root, active=None):
    root = Path(root)
    base = root / '.mathagent' / 'research'
    if not base.is_dir() or base.is_symlink():
        return []
    jobs = []
    for path in base.iterdir():
        if not _ID.fullmatch(path.name) or path.is_symlink():
            continue
        try:
            row, counters = _cached(path / 'state.json',
                                    lambda: _research_listing(research_state(root, path.name, verify=False)), 'job-list')
        except (OSError, ValueError, KeyError, NotFound):
            continue
        running = row['status'] == 'running' and (path.name == active or locked(path))
        job = _listed_job(row, counters, running)
        if 'has_preliminary' in job and not running:
            job['has_preliminary'] = False
        jobs.append(job)
    return sorted(jobs, key=lambda job: job['updated_at'], reverse=True)


def _report_typo_rows(state):
    """The rows of a typo check's report that can be ticked: line of the report -> its saved correction, as
    ``_bind_typo_rows`` gives them to a reply. The job names each row by its own line, so nothing has to be matched."""
    seen, bound = {}, {}
    for n, line in enumerate((state.get('draft') or '').split('\n')):
        key = hashlib.sha256(line.encode()).hexdigest()
        saved = state['typo_rows'].get(key)
        if saved is None:
            continue
        at = seen[key] = seen.get(key, -1) + 1  # the same line written twice: its corrections, in order
        if at < len(saved):
            bound[str(n)] = dict(saved[at], manuscript=state['sources'][0]['path'])
    return bound


def research_detail(root, job_id, active=None, *, compact=False):
    from ..typocheck import unjudged
    s = research_state(root, job_id)
    withheld = s['kind'] == 'writeup' and bool(s.get('outputs')) and unverified_figures(s)
    ReviewRunner.refresh_screening_preview(s)
    directory = _job_directory(root, job_id)
    running = s['status'] == 'running' and (job_id == active or locked(directory))
    call = next((c for c in reversed(s['calls']) if c.get('status') == 'running'), None) if running else None
    settings = s['settings']
    usage = (s.get('literature_snapshot') or {}).get('stats', {})
    report = directory / 'report.md'
    # The survey notebook opens results from their artifacts and reads citations via review_evidence.
    # Preserve the full journal for ordinary API clients and exports.
    survey = bool(s.get('survey')) and s.get('pipeline') == ReviewRunner.PIPELINE
    evidence = s['evidence']
    if survey and compact:
        evidence = [dict(entry, result='') for entry in evidence]
    return {
        **({'survey': True, 'independent_check': _survey_check(s)} if survey else {}),
        # What a check left without its second look: a proof check's objections, a typo check's corrections.
        **({'unweighed': s['unweighed']} if 'unweighed' in s else {}),
        **({'unjudged': unjudged(s)} if s.get('typo_lanes') else {}),
        **({'typo_rows': _report_typo_rows(s)} if s.get('typo_rows') and s['sources'] else {}),
        'budget_resource': exhausted_resource(s),
        'id': s['id'], 'kind': s['kind'], 'goal': s['goal'], 'status': s['status'], 'phase': s['phase'],
        'stop_reason': s.get('stop_reason'), 'created_at': s['created_at'], 'updated_at': s['updated_at'],
        'settings': settings,
        'images': s.get('images', []),
        # A literature review's interface meter is "Model calls": the calls made, with no round limit.
        'budget': {'rounds': (_budget(len(s.get('calls') or []), None) if s.get('pipeline') == ReviewRunner.PIPELINE
                              else _budget(s['rounds_started'], settings['max_rounds'])),
                   'tokens': job_output_budget(s, running),
                   'input_tokens': _budget(s['input_tokens_charged'], settings['max_input_tokens']),
                   'seconds': _working_time(s, running),
                   'requests': _budget(usage.get('requests', 0), None if settings['max_requests'] == UNLIMITED_SOURCE else settings['max_requests']),
                   'chars': _budget(usage.get('returned_chars', 0), None if settings['max_chars'] == UNLIMITED_SOURCE else settings['max_chars']),
                   **_live_context(call)},
        'progress': s.get('progress'),
        'sources': [{'id': src['id'], 'path': src['path'], 'sha256': src['sha256'],
                     'lines': len(src['content'].splitlines())} for src in s['sources']],
        'plan': s['plan'], 'notes': s['notes'], 'evidence': evidence, 'draft': s['draft'],
        'pipeline': s.get('pipeline'), 'variant': _variant(s), 'verdict': s.get('verdict') or None,
        'level': s.get('level'), 'unit': (s.get('unit') or {}).get('name'),
        'review': s['review'], 'draft_complete': s.get('draft_complete'),
        'review_complete': s.get('review_complete'), 'warnings': s.get('warnings', []),
        'citation_issues': s.get('citation_issues', []),
        'source_incomplete': bool(s.get('source_incomplete')),  # files of the paper could not be included
        'review_context_issues': s.get('review_context_issues', []),
        'manuscript_ranges': s.get('manuscript_ranges', {}), 'calls': s['calls'],
        'report': _read(report) if report.exists() else '', 'running': running,
        'live': _live_call(directory, call) if call else None,
        'artifacts': _artifacts(directory, _RESEARCH_ARTIFACT),
        **({key: s.get(key) for key in ('outline', 'sections', 'document', 'section_lines', 'compile',
                                        'outputs', 'macros', 'theorems', 'output_name', 'style', 'scoped', 'deliver',
                                        'title', 'style_checked', 'readiness', 'gates', 'checks', 'needs', 'document_kind',
                                        'reviews', 'review_round', 'revisions', 'conversion_source', 'review_offer', 'review_pending',
                                        'review_delivered')}
           if s['kind'] == 'writeup' else {}),
        # Candidates without their texts: the page shows each version's round, score and readiness.
        **({'unverified_figures': withheld, 'reviewed': _mathematics_read(s),
            'candidates': [{key: c.get(key) for key in ('round', 'score', 'readiness', 'compile_ok')} | {'selected': c.get('id') == s.get('selected')}
                           for c in s.get('candidates') or []]} if s['kind'] == 'writeup' else {}),
        # The parts hold the material itself: the page needs only how far the writing is.
        **({'parts': [{'complete': bool(part.get('complete')), 'characters': len(part.get('text', ''))} for part in s['parts']]}
           if s['kind'] == 'writeup' and isinstance(s.get('parts'), list) else {}),
        **({key: s.get(key) for key in ('style_name', 'articles', 'domains', 'observations', 'profile', 'saved_to')}
           if s['kind'] == 'style' else {}),
        **({'review_evidence_count': len(_review_evidence_order(s))} if s.get('pipeline') == ReviewRunner.PIPELINE else {}),
        **({key: s[key] for key in ('references', 'coverage', 'outputs') if key in s}
           if s['kind'] == 'literature' else {}),
        **({'preliminary': s.get('preliminary') if running else None, 'outputs': s.get('outputs') or {}}
           if s.get('pipeline') == READINGS_PIPELINE else {}),
    }


def research_pdf(root, job_id, *, state=None):
    state = state or research_state(root, job_id)
    path = delivery_folder(_job_directory(root, job_id), state) / 'compiled.pdf'
    if not path.exists():
        raise NotFound('This write-up has no compiled PDF')
    _regular(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        data = stream.read(UPLOAD_BYTES + 1)
        if len(data) > UPLOAD_BYTES:
            raise ValueError('Compiled PDF exceeds the 20 MB download limit')
        return data


def research_tex(root, job_id):
    """A write-up's LaTeX document and the file name to save it under."""
    state = research_state(root, job_id)
    if state['kind'] != 'writeup' or not state.get('document'):
        raise NotFound('This write-up has no document yet')
    name = (state.get('outputs') or {}).get('download') or download_name(state)
    return name, state['document'].encode('utf-8')


def _writeup_download(state, key, suffix):
    """Folder outputs are workspace paths. Only a safe basename goes in Content-Disposition."""
    saved = (state.get('outputs') or {}).get(key)
    if state['kind'] != 'writeup' or not isinstance(saved, str) or not saved.endswith(Path(suffix).suffix):
        raise NotFound('This write-up has no ' + ('source bundle' if key == 'source' else 'body file'))
    name = Path(saved).name
    return name if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', name) else download_name(state)[:-4] + suffix


def research_source(root, job_id):
    state = research_state(root, job_id)
    name = _writeup_download(state, 'source', '-source.zip')
    path = delivery_folder(_job_directory(root, job_id), state) / 'source.zip'
    _regular(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        data = stream.read(SOURCE_BUNDLE_BYTES + 1)
    if len(data) > SOURCE_BUNDLE_BYTES:
        raise ValueError('Source bundle exceeds the download limit')
    data = delivered_bundle(data, state.get('compile'))
    # The compiled PDF goes in beside document.tex, as document.pdf, when there is one: added on download, so the
    # archive always carries the latest compile, even for a write-up whose bundle was made before this.
    pdf = path.with_name('compiled.pdf')
    if (state.get('outputs') or {}).get('pdf') and pdf.is_file() and not unverified_figures(state):
        compiled = research_pdf(root, job_id, state=state)
        archive = io.BytesIO(data)
        with zipfile.ZipFile(archive, 'a', compression=zipfile.ZIP_DEFLATED) as bundle:
            if 'document.pdf' not in bundle.namelist():
                bundle.writestr('document.pdf', compiled)
        data = archive.getvalue()
    return name, data


def research_body(root, job_id):
    """A write-up's body alone (to paste into a paper) and the file name to save it under."""
    state = research_state(root, job_id)
    name = _writeup_download(state, 'body', '-body.tex')
    path = delivery_folder(_job_directory(root, job_id), state) / 'body.tex'
    _regular(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        data = stream.read(UPLOAD_BYTES + 1)
    if len(data) > UPLOAD_BYTES:
        raise ValueError('The body file exceeds the 20 MB download limit')
    return name, data


# A literature review's files: fixed names in its job directory, never a name taken from its state.
REVIEW_FILES = {'review': 'review.md', 'bib': 'references.bib'}


def research_review_file(root, job_id, output):
    """A literature review's Markdown text ('review') or BibTeX file ('bib') and the file name to save it under."""
    state = research_state(root, job_id)
    path = _job_directory(root, job_id) / REVIEW_FILES[output]
    if state['kind'] != 'literature' or not path.exists():
        raise NotFound('This literature review has no ' + ('review' if output == 'review' else 'BibTeX') + ' file yet')
    _regular(path)
    corrected_bib = ReviewRunner.refresh_screening_preview(state)
    if corrected_bib is not None:
        text = state['draft'] if output == 'review' else corrected_bib
        return _review_name(state) + path.suffix, text.encode('utf-8')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        data = stream.read(UPLOAD_BYTES + 1)
    if len(data) > UPLOAD_BYTES:
        raise ValueError('The file exceeds the 20 MB download limit')
    return _review_name(state) + path.suffix, data


def research_review_download(root, job_id, output, *, state=None):
    """Download the saved manuscript report, or export a literature review with its cited bibliography."""
    if state is None:
        state = research_state(root, job_id)
    if state.get('pipeline') == READINGS_PIPELINE:
        if output != 'md' or not (state.get('outputs') or {}).get('review'):
            raise NotFound('This manuscript review has no such download yet')
        return _review_name(state) + '.md', _read(_job_directory(root, job_id) / 'report.md').encode('utf-8')
    if state['kind'] != 'literature' or not (state.get('outputs') or {}).get('review'):
        raise NotFound('This literature review has no text to download yet')
    if state.get('pipeline') != ReviewRunner.PIPELINE:
        # An older reading list keeps its own files, which already have this shape.
        name, data = research_review_file(root, job_id, 'review' if output == 'md' else 'bib')
        return name.rsplit('.', 1)[0] + '.' + output, data
    try:
        text = review_markdown(state) if output == 'md' else review_bibtex(state)
    except ValueError as exc:
        raise NotFound(str(exc)) from None
    return _review_name(state) + '.' + output, text.encode('utf-8')


def job_document(root, base, kind, job_id, chat_id=None):
    """Return a file stem and standalone LaTeX for a proof or review with its saved notation."""
    from ..writeup import export_latex
    if kind == 'proof':
        state, sources = _proof_snapshot(root, job_id)
        text, name, goal = state.get('answer'), 'proof', state['goal']
        if not text:
            raise NotFound('This proof has no text to download yet')
    else:
        state = research_state(root, job_id)
        sources = state.get('sources') or ()
        goal = state['goal']
        if _variant(state) == 'quick' and state.get('draft'):  # a proof check
            text, name = state['draft'], _review_name(state)
        else:
            name, data = research_review_download(root, job_id, 'md', state=state)
            text, name = data.decode('utf-8'), name.removesuffix('.md')
    # Earlier user messages can supply notation. Never reopen a chat attachment by name
    # or let a later message redefine a symbol in a saved result.
    transcript = _source_items(load_chat(root, chat_id)) if chat_id else []
    card = next((i for i, item in enumerate(transcript)
                 if item.get('role') == 'route' and item.get('job_id') == job_id), 0)
    requests = [{'role': 'user', 'content': item.get('content', '')} for item in transcript[:card]
                if item.get('role') == 'user' and not item.get('discarded')]
    macros = chat_macros(root, {'transcript': requests}, base)
    for source in sources:
        if source_suffix(source['path']) in ('.tex', '.sty', '.cls'):
            macros.update(macro_definitions(source['content']))
    macros.update(macro_definitions(goal))
    return name, export_latex(text, macros)


def _review_name(state):
    """A download name for a literature review: its title (else its topic, else its request), made safe."""
    scope = state.get('scope') if isinstance(state.get('scope'), dict) else {}
    title = next((value for value in (scope.get('title'), scope.get('topic')) if isinstance(value, str) and value.strip()),
                 state['goal'])
    title = unicodedata.normalize('NFKD', re.sub(r'[\u2010-\u2015]', ' ', title)).encode('ascii', 'ignore').decode()  # Erdős becomes erdos
    title = re.sub(r'\\[a-zA-Z]+|[$^_{}]', ' ', title.lower())
    return re.sub(r'[^a-z0-9]+', '-', title).strip('-')[:60].rstrip('-') or 'literature-review'


def discard_download(root, job_id):
    """Delete a write-up kept for download (its conversation is gone); other jobs stay."""
    try:
        state = research_state(root, job_id)
        directory = _job_directory(root, job_id)
    except (NotFound, OSError, ValueError):
        return False
    if state['kind'] != 'writeup' or state.get('deliver') != 'download' or locked(directory):
        return False
    shutil.rmtree(directory)
    _forget_cached_file(directory / 'state.json')
    return True


def _review_evidence_order(state):
    # Final citation numbers correspond to the report. Read cards have pool IDs until assembly.
    cited = state.get('bibliography') or [r['n'] for r in state.get('references') or [] if type(r.get('n')) is int]
    # A survey can finish without a draft. Keep its actual reads accessible, without citation numbers.
    if cited or (state.get('phase') == 'done' and not state.get('survey')):
        return [(n, k) for k, n in enumerate(cited, 1)]
    cards = state.get('cards') or {}
    return [(n, None) for n in state.get('selected') or [] if str(n) in cards]


def _legacy_review_passages(root, record, document, results):
    """Recover a quote from an earlier card only if it occurs uniquely in the cached public paper."""
    if not document.get('document_id') or not results:
        return []
    try:
        meta, lines = LiteratureTools(root, online=False)._document(document['document_id'])
    except (OSError, ValueError, TypeError):
        return []
    canon = str(meta.get('canonical_identifier') or '')
    if not ((record.get('arxiv') and canon == 'arxiv:' + record['arxiv'])
            or (record.get('doi') and canon == 'https://doi.org/' + record['doi'])):
        return []
    body = '\n'.join(lines)
    passages = []
    for result in results[:8]:
        quote = result.get('quote') or ''
        if not isinstance(quote, str) or not 20 <= len(quote) <= 1600:
            continue
        pattern = re.compile(r'\s+'.join(re.escape(w) for w in quote.split()))
        match = pattern.search(body)
        if not match or pattern.search(body, match.end()):
            continue
        first = body.count('\n', 0, match.start()) + 1
        end = first + match[0].count('\n')
        locator = str(result.get('locator') or '').strip().rstrip('.')
        before = ' '.join(lines[max(0, first - 5):end]).strip()
        if not STATEMENT.match(locator) or not _has_locator(locator, before):
            locator = ''
        item = {'lines': f'L{first}-L{end}', 'locator': locator, 'text': match[0]}
        if item not in passages:
            passages.append(item)
    return passages


def review_evidence(root, job_id):
    state = research_state(root, job_id)
    if state.get('pipeline') != ReviewRunner.PIPELINE:
        raise NotFound('This job has no literature-review evidence')
    ReviewRunner.refresh_screening_preview(state)
    pool = {r['n']: r for r in state.get('pool') or []}
    references = {r['n']: r for r in state.get('references') or []}
    items = []
    for n, k in _review_evidence_order(state):
        r = pool.get(n) or references.get(n)
        if not r:
            continue
        r = _publication_record(dict(r))
        card = (state.get('cards') or {}).get(str(n)) or {}
        verified = [v for v in card.get('results') or [] if isinstance(v, dict) and v.get('verified') is True]
        passages = []
        # Current cards store only passages selected from the source, with their original extraction ranges.
        for lines, text in (card.get('passages') or {}).items():
            if not re.fullmatch(r'L[1-9]\d*-L[1-9]\d*', lines) or not isinstance(text, str) or not text.strip():
                continue
            locators = [(card.get('primary_locators') or {}).get(lines, '')]
            locators.extend(v.get('locator') for v in verified if v.get('lines') == lines)
            locator = next((loc.rstrip('.') for loc in locators if isinstance(loc, str)
                            and STATEMENT.match(loc) and _has_locator(loc.rstrip('.'), text)), '')
            passages.append({'lines': lines, 'locator': locator, 'text': text})
        if card.get('mode') == 'full_text' and 'passages' not in card:
            document = (state.get('documents') or {}).get(str(n)) or {}
            passages = _legacy_review_passages(root, r, document, verified)
        items.append({'k': k, 'n': n, 'title': r.get('title'), 'doi': r.get('doi'), 'arxiv': r.get('arxiv'),
                      'zbl': r.get('zbl'), 's2': r.get('s2'), 'passages': passages,
                      'abstract': '' if passages else r.get('abstract') or '',
                      # A zbMATH review is the text a record-only claim was checked against.
                      'review': '' if passages or r.get('abstract') else str(r.get('review') or '')[:4000]})
    return items


def research_sources(root, job_id):
    return [{'id': src['id'], 'path': src['path'], 'sha256': src['sha256'], 'content': src['content']}
            for src in research_state(root, job_id)['sources']]


def research_artifact(root, job_id, name, stream_from=None):
    research_state(root, job_id)
    if not _RESEARCH_ARTIFACT.fullmatch(name):
        raise ValueError('Invalid artifact name')
    path = _job_directory(root, job_id) / 'artifacts' / name
    if not path.exists():
        raise NotFound('Unknown artifact')
    if stream_from is not None:
        return stream_chunk(path, stream_from)
    return _json_artifact(name, _read(path))


# -- workspace files that can be pinned ------------------------------------

def _listable(root, path, *, data=None, index=None):
    """Include other text only for the exact file admitted to this workspace."""
    if source_suffix(path) in UPLOAD_SUFFIXES:
        return True
    return (index is None or source_candidate(root, path, index)) and admitted_source(root, path, data=data)


def _file_record(path, root, index, picker):
    """Only the human attachment picker may show names that still need a user selection."""
    try:
        info = path.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode) or is_project_notebook(path):
        return None
    needs_attachment = not _listable(root, path, index=index)
    if needs_attachment and not (picker and info.st_size <= UPLOAD_BYTES and generic_source_name(path)):
        return None
    suffix = source_suffix(path)
    kind = suffix[1:] if suffix in OFFICE_SUFFIXES or suffix == '.pdf' else 'image' if images.is_image(path) else 'text'
    return {'path': path.relative_to(root).as_posix(), 'size': info.st_size,
            'kind': kind, **({'needs_attachment': True} if needs_attachment else {}),
            'updated_at': datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat()}


def list_files(root, limit=None, *, picker=False):
    root = Path(root).resolve()
    index = {}
    found = []
    for folder, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in SKIP and text_name(d)
                         and not (Path(folder) / d).is_symlink())
        for name in sorted(files):
            if (name.startswith('.') or not text_name(name)
                    or not (record := _file_record(Path(folder) / name, root, index, picker))):
                continue
            found.append(record)
            if limit is not None and len(found) >= limit:
                return found
    return found


def browse_files(root, relative='', limit=None, *, picker=False):
    """One folder at or below `root` (the interface root), for the file explorer: its subfolders (empty ones
    too) and the files the model can be given, with size and modification time. A project's folder carries the project's name and
    hides its notebook. Hidden entries and symlinks are left out, as in list_files, and so are entries whose name is
    not valid UTF-8 (tools.text_name), which nothing can open."""
    root = Path(root).resolve(strict=True)
    target = resolve_folder(root, relative)
    if target != root / relative or SKIP.intersection(target.relative_to(root).parts):
        raise ValueError('Choose a visible folder without links.')
    label = lambda path: (projects.folder_label(path) or {}).get('name')
    notebook = {'PROJECT.md', projects.DELETED} if label(target) else set()
    index = {}
    folders, files, truncated = [], [], False
    try:
        entries = sorted(os.scandir(target), key=lambda entry: entry.name.casefold())
    except OSError:
        entries = []
    for entry in entries:
        if entry.name.startswith('.') or entry.is_symlink():
            continue
        if not text_name(entry.name):
            continue
        path = Path(entry.path)
        if limit is not None and len(folders) + len(files) >= limit:
            truncated = True
            break
        if entry.is_dir(follow_symlinks=False):
            if entry.name in SKIP:
                continue
            hidden = {'PROJECT.md', projects.DELETED} if label(path) else set()  # as the folder's own listing shows it
            try:
                inside = sum(1 for child in os.scandir(path) if not child.name.startswith('.') and text_name(child.name)
                             and not child.is_symlink() and (child.is_dir(follow_symlinks=False) and child.name not in SKIP
                                                             or child.is_file(follow_symlinks=False) and child.name not in hidden
                                                             and _file_record(Path(child.path), root, index, picker)))
            except OSError:
                inside = 0
            folders.append({'name': label(path) or entry.name, 'path': path.relative_to(root).as_posix(),
                            'project': bool(label(path)), 'items': inside})
        elif entry.name not in notebook and (record := _file_record(path, root, index, picker)):
            files.append(record)
    folders.sort(key=lambda folder: folder['name'].casefold())
    parts = target.relative_to(root).parts
    crumbs = [{'name': label(root.joinpath(*parts[:i + 1])) or part, 'path': '/'.join(parts[:i + 1])}
              for i, part in enumerate(parts)]
    return {'path': '/'.join(parts), 'crumbs': crumbs, 'folders': folders, 'files': files, 'truncated': truncated}


# -- chats --------------------------------------------------------------------

def chat_writes():
    """Held by a caller whose choice and write must see the same conversation. Take no hub lock inside."""
    return _chat_lock


def _locked_chat(function):
    def wrapper(*args, **kwargs):
        with _chat_lock:
            return function(*args, **kwargs)
    wrapper.__name__, wrapper.__doc__ = function.__name__, function.__doc__
    return wrapper


def _chats(root, create=False):
    base = Path(root) / '.mathagent'
    if not create and not (base / 'chats').exists():
        return None
    _directory(base, create=create)
    _directory(base / 'chats', create=create)
    return base / 'chats'


# -- a run's own files ---------------------------------------------------------
#
# A run owns what only its worker needs: what it was given (`start`, written once), its progress (`work`, replaced at
# each step) and its outcome (`end`, written once). They live in .mathagent/runs/<chat>/<run>.<part>.json. The
# conversation keeps a header (state, card, short result), so a worker's progress neither reads nor rewrites it.
# Order of writes: the files of a new run come before its header, and an outcome comes before the conversation is told.
# The next write that touches the runs, or the end of an Assistant step, records an outcome it finds (_settle_ends).
# Files go once nothing needs them.

_RUN_PARTS = ('start', 'work', 'end')
_INLINE_PART = {'start': 'frozen', 'work': 'checkpoint', 'end': 'value'}  # their fields in a record of an earlier version
_RUN_FILE = re.compile(r'(r[0-9]+)\.(start|work|end)\.json')
_DELETED = 'deleted'  # the conversation of this folder is being deleted
_run_locks = [threading.Lock() for _ in range(64)]  # a late save of `work` and its removal exclude each other


def _run_folder(root, chat_id, create=False):
    """The folder of a conversation's run files, or None when it has none."""
    base = Path(root) / '.mathagent'
    folder = base / 'runs' / chat_id
    if not create and not os.path.lexists(folder):
        return None
    for path in (base, base / 'runs', folder):
        _directory(path, create=create)
    return folder


def _run_lock(path):
    return _run_locks[hash(str(path)) % len(_run_locks)]


def _kept(path):
    """Whether the file exists. Raises OSError when that cannot be known, for example in a folder without access."""
    try:
        os.lstat(path)
    except FileNotFoundError:
        return False
    return True


def _keep_outcome(path):
    """Keep the first saved outcome. A damaged JSON object can be replaced by a fresh result
    on Resume. Leave unfamiliar formats alone and let a failed read raise."""
    if not _kept(path):
        return False
    try:
        json.loads(_read(path))
    except json.JSONDecodeError as exc:
        # Both writers start the JSON object with its event. It can stop even within this header.
        start, header = exc.doc.lstrip(), '{"event":'
        return not (header.startswith(start) or start.startswith(header))
    return True


def _write_run(root, chat_id, run_id, part, value, *, only_existing=False):
    folder = _run_folder(root, chat_id, create=not only_existing)
    if folder is None:
        return False
    path = folder / f'{run_id}.{part}.json'
    data = json.dumps(value, ensure_ascii=False).encode('utf-8')
    if len(data) > MAX_FILE_BYTES:
        raise ValueError(f'The saved work of {run_id} exceeds {MAX_FILE_BYTES // (1024 * 1024)} MB')
    with _run_lock(path):
        if only_existing and not _kept(path):
            return False
        if part == 'end' and _keep_outcome(path):
            return False  # Even before the chat recorded it, the first outcome is final.
        _atomic_write(path, data)
    return True


def _read_run(root, chat_id, run_id, part):
    """One part of a run, or None when it has none. Raises OSError or ValueError when it cannot be read."""
    folder = _run_folder(root, chat_id)
    path = folder / f'{run_id}.{part}.json' if folder is not None else None
    if path is None or not _kept(path):
        return None
    try:
        value = json.loads(_read(path))
    except ValueError as exc:
        if isinstance(exc.__cause__, OSError):
            raise exc.__cause__  # Possibly passing. Damaged content is not.
        raise ValueError(f'its saved file {path.name} is damaged') from exc
    if not isinstance(value, dict):
        raise ValueError(f'its saved file {path.name} is damaged')
    return value


def _run_files(root, chat_id):
    """(run id, part, path) of the files a conversation's runs have."""
    folder = _run_folder(root, chat_id)
    return [(match[1], match[2], path) for path in sorted(folder.iterdir())
            if (match := _RUN_FILE.fullmatch(path.name))] if folder is not None else []


def run_has(root, chat_id, record, part):
    """Whether a run kept this part, readable or not."""
    if record.get(_INLINE_PART[part]) is not None:
        return True
    folder = _run_folder(root, chat_id)
    try:
        return folder is not None and _kept(folder / f'{record.get("id")}.{part}.json')
    except OSError:
        return True


def run_part(root, chat_id, record, part, *, strict=False):
    """What a run was given (`start`), its worker's state (`work`) or its result (`end`), None when absent. Each part
    is read alone, so a damaged one costs only itself: it counts as absent, or raises ValueError when `strict`. OSError
    can pass: it always raises. A conversation saved by an earlier version holds the parts inline."""
    record = record or {}
    inline = record.get(_INLINE_PART[part])
    if not record.get('id') or part != 'start' and inline is not None:
        return inline
    try:
        saved = _read_run(root, chat_id, record['id'], part)
    except ValueError as exc:
        if strict:
            raise
        print(f'Run {record["id"]}: {exc}', file=sys.stderr, flush=True)
        saved = None
    if part == 'start':
        return saved or inline  # The conversation keeps the header of it (runs.HEADER_FROZEN).
    return (saved or {}).get('value') if part == 'end' else saved


def _place_context(state, child):
    """A worker saved with a copy of its request's conversation refers to it instead, when nothing would be lost."""
    if isinstance(state, dict) and isinstance(child, dict) and isinstance(child.get('context'), dict):
        child['context'] = conversation_view.place(state, child['context'])
    return child


def request_log(root, chat_id, record):
    """The conversation a run's worker refers to: that of the request that delegated it, which stays open until the
    run has ended."""
    origin = record.get('origin') or {}
    state = chain_state(load_chat(root, chat_id), origin.get('chain') or origin.get('turn')) or {}
    return {key: state[key] for key in ('history', 'messages', 'history_prefix_count') if key in state}


def _move_runs(root, chat):
    """In every save: a run's private state leaves the conversation for the run's own files, written first. This
    creates a new run's files and also migrates a conversation saved by an earlier version."""
    for state in all_chains(chat):
        for child in state.get('children') or []:
            _place_context(state, child)
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    for rid, record in records.items():
        if not isinstance(record, dict):
            continue
        child, value, frozen = (record.pop(key, None) for key in ('checkpoint', 'value', 'frozen'))
        if isinstance(frozen, dict):
            record['frozen'] = {key: frozen[key] for key in runs.HEADER_FROZEN if key in frozen}
        if isinstance(value, dict) and record.get('state') in ('finished', 'failed'):
            record['result'] = runs.settled_result(record, value)
        if not _needs_files(chat, record):
            if isinstance(child, dict) and record.get('state') in ('stopped', 'cancelled'):
                _stopped_child(chat, record, child)
            continue
        if isinstance(frozen, dict) and len(record['frozen']) < len(frozen):
            _write_run(root, chat['id'], rid, 'start', frozen)
        if isinstance(child, dict):
            origin = record.get('origin') or {}
            _write_run(root, chat['id'], rid, 'work', _place_context(
                chain_state(chat, origin.get('chain') or origin.get('turn')), child))
        if isinstance(value, dict) and record.get('state') in runs.FINAL:
            _write_run(root, chat['id'], rid, 'end', {'event': 'finish' if record['state'] == 'finished' else 'fail',
                                                      'value': value, 'time': record.get('ended_at') or _now()})


def _needs_files(chat, record):
    """A run's files stay until it has ended and its request has recorded the outcome, or can no longer do so."""
    if record.get('state') not in runs.FINAL:
        return True
    if record['state'] not in ('finished', 'failed'):
        return False
    if any(e.get('kind') == 'run_end' and e.get('run') == record.get('id') for e in inbox(chat)):
        return True
    origin = record.get('origin') or {}
    state = chain_state(chat, origin.get('chain') or origin.get('turn') or record.get('for')) or {}
    return state.get('status') not in (None, *CLOSED_CHAIN) and any(
        c.get('id') == origin.get('child') and c.get('status') != 'complete'
        for c in state.get('children') or [] if isinstance(c, dict))


def _stopped_child(chat, record, child):
    """A stopped worker cannot be resumed. Keep what its lane shows and its sandbox runs."""
    _archive_experiments(chat, {'children': [child]})
    record['agent_view'] = agent_views.stopped_view(child)


def _sweep_runs(root, chat):
    """After a save: remove the files no run needs, also those left by an interrupted earlier write."""
    folder = _run_folder(root, chat['id'])
    if folder is None:
        return
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    # Decided on the records. A run at work may have no file yet, and is about to write its outcome.
    needed = {rid for rid, record in records.items() if isinstance(record, dict) and _needs_files(chat, record)}
    if not needed:
        shutil.rmtree(folder)  # also what a process that died while writing left
        return
    for rid, _, path in _run_files(root, chat['id']):
        if rid not in needed:
            with _run_lock(path):
                path.unlink(missing_ok=True)


def _delete_runs(root, chat_id):
    folder = _run_folder(root, chat_id)
    if folder is not None:
        for path in folder.iterdir():
            if path.name != _DELETED:  # The mark goes last: an interrupted removal can then be finished.
                shutil.rmtree(path) if path.is_dir() and not path.is_symlink() else path.unlink(missing_ok=True)
        shutil.rmtree(folder)


def _mark_deleted(root, chat_id):
    """Say in the folder of its run files that the conversation is being deleted. Returns the mark, or None."""
    folder = _run_folder(root, chat_id)
    if folder is None:
        return None
    try:
        os.close(os.open(folder / _DELETED, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
    except OSError as exc:
        if exc.errno not in (errno.ENOSPC, errno.EDQUOT):
            raise
        return None  # a full disk does not prevent the deletion that frees it
    return folder / _DELETED


@_locked_chat
def sweep_deleted_runs(root, deleted=None):
    """Remove the run files of the conversation just deleted, and those that an interrupted deletion left."""
    base = Path(root) / '.mathagent'
    try:
        names = os.listdir(base / 'runs')
    except OSError:
        return  # usually no folder: no conversation has had unfinished work here
    for name in filter(_ID.fullmatch, names):
        try:
            if ((name == deleted or _kept(base / 'runs' / name / _DELETED))
                    and not _kept(base / 'chats' / (name + '.json'))):
                _delete_runs(root, name)
        except (OSError, ValueError) as exc:
            print(f'Files of the deleted conversation {name} not removed: {exc}', file=sys.stderr, flush=True)


@contextmanager
def _open_chat(path):
    """Validate the opened file too, in case the directory entry changed during open."""
    _regular(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Refusing non-regular chat file')
        if info.st_size > MAX_FILE_BYTES:
            raise ValueError('Chat file is too large')
        yield stream, info


def _read_chat(path, *, size_only=False):
    # A list or detail view already decoded this version in the common case.
    # Retain just the byte count for admission. A concurrent replacement must
    # never inherit the old file's count.
    view = _cache_view(path, 'chat-size')
    with _open_chat(path) as (stream, info):
        same = view.file_version == _file_version(info)
        if size_only and same and view.value is not _UNREAD:
            return view.value
        size = info.st_size
        data = stream.read(size + 1)
    if len(data) != size:
        raise ValueError('Chat file changed during read')
    text = chat_format.json_text(data)
    del data  # the file's bytes are not kept beside its text while it is parsed
    chat = json.loads(text)
    del text
    chat, size = chat_format.unpack(chat, size, MAX_FILE_BYTES)
    if same:
        view.value = size
    return size if size_only else chat


class ChatFull(ValueError):
    """A conversation's file has reached a bound of its size: no new work (admit), or no write at all (_save_chat)."""


def _memory_headroom():
    """Bytes still available under the process's cgroup v2 limits, including enclosing slices."""
    if sys.platform != 'linux':
        return None
    try:
        group = next(row[3:] for row in Path('/proc/self/cgroup').read_text().splitlines() if row.startswith('0::'))
    except (OSError, StopIteration):
        return None
    root = Path('/sys/fs/cgroup')
    folder = root / group.lstrip('/') if '..' not in Path(group).parts else root
    available = []
    while True:
        try:
            maximum = (folder / 'memory.max').read_text().strip()
            if maximum != 'max':
                current = int((folder / 'memory.current').read_text())
                # Recently read files can occupy the entire group without putting its processes under pressure.
                stats = dict(line.split() for line in (folder / 'memory.stat').read_text().splitlines())
                used = max(0, current - int(stats.get('inactive_file', 0)))
                available.append(max(0, int(maximum) - used))
        except (OSError, ValueError):
            pass
        if folder == root:
            return min(available, default=None)
        folder = folder.parent


def _admission_limit():
    """A pressure guard, not a reservation. See the VM measurements in the development guide."""
    free = _memory_headroom()
    if free is None:
        return CHAT_BYTES
    # Allow for two turns racing admission. Budget a small turn's peak above idle
    # and 32 bytes per restored byte (including wide Unicode and parallel readers).
    return min(CHAT_BYTES, max(0, free // 2 - 32 * 1024 * 1024) // 32)


@_locked_chat
def _shed_copies(root, chat_id):
    """Whether a conversation saved by an earlier version got smaller: its workers' copies of it become positions, and
    their private state leaves it. One without any is not rewritten, however large it is."""
    chat = load_chat(root, chat_id)
    records = (chat.get('runs') or {}).values()
    copied = any((child.get('context') or {}).get('messages') for state in all_chains(chat)
                 for child in state.get('children') or [] if isinstance(child, dict))
    if not copied and not any('checkpoint' in r or 'value' in r for r in records if isinstance(r, dict)):
        return False
    _save_chat(root, chat, touch=False)
    return True


def admit(root, chat_id):
    """Check new requests before saving or calling a model. Wakes, resumes and already accepted schedules
    bypass this check. Count the restored JSON so sharing a long answer cannot bypass admission."""
    base = _chats(root)
    path = base / (chat_id + '.json') if base is not None and _ID.fullmatch(chat_id) else None
    if path is None:
        return
    limit = _admission_limit()
    try:
        size = path.lstat().st_size
        if size < limit:
            size = _read_chat(path, size_only=True)
        if size >= CHAT_BYTES:
            try:
                smaller = _shed_copies(root, chat_id)
            except (OSError, ValueError):
                smaller = False  # damaged, or no room to rewrite it: the bound below still applies
            if smaller:
                size = _read_chat(path, size_only=True)
    except FileNotFoundError:
        return  # the request then says that the conversation does not exist
    if size >= CHAT_BYTES:
        raise ChatFull(f'This chat reached the {CHAT_BYTES // (1024 * 1024)} MB storage limit; start a new chat')
    if size >= limit:
        raise ChatFull('There is too little available memory to start work in this chat. '
                       'Wait for other work to finish or start a smaller chat.')


def _paused_cards(chat):
    """A run's card says `paused` while its run is paused (Resume all continues it), never `stopped`, the word of a
    run that ended stopped (the workers and the Task updates write `stopped` for both, as before runs), nor `started`
    for a run a crash left paused (its record is saved paused by the first write after the restart)."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else None
    if not records:
        return
    for item in chat.get('transcript') or []:
        if not isinstance(item, dict) or item.get('role') != 'route' or not item.get('run'):
            continue
        state = (records.get(item['run']) or {}).get('state')
        if state == 'paused' and item.get('status') in ('stopped', 'started', 'starting', 'queued'):
            item['status'] = 'paused'
        elif state != 'paused' and item.get('status') == 'paused':
            item['status'] = 'stopped'


def _release_ended(root, chat):
    """An ended run keeps of `frozen` only what is still read (runs.ENDED_FROZEN), and a stopped one what its lane
    shows. A finish or failure still needs its files until its chain records the result (_needs_files)."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    working = {rid for rid, part, _ in _run_files(root, chat['id']) if part == 'work'}
    stopped = []
    for rid, record in records.items():
        if not isinstance(record, dict) or record.get('state') not in runs.FINAL:
            continue
        frozen = record.get('frozen')
        if isinstance(frozen, dict):
            record['frozen'] = {key: frozen[key] for key in runs.ENDED_FROZEN if key in frozen}
        if record['state'] in ('stopped', 'cancelled'):
            if rid in working and 'agent_view' not in record:
                try:
                    _stopped_child(chat, record, _read_run(root, chat['id'], rid, 'work') or {})
                except (OSError, ValueError):
                    pass  # A stop must not fail on the unreadable progress of the work it ends.
            if 'agent_view' in record:
                stopped.append(record)
    # A stop can close an older chain in this very write. Its card needs the worker's view before we release it.
    _archive_closed(chat)
    for record in stopped:
        origin = record.get('origin') or {}
        if not chain_state(chat, origin.get('chain') or origin.get('turn') or record.get('for')):
            del record['agent_view']


def without_notes(snapshot):
    """A message's copy of its project notebook (projects.snapshot) without the notebook's text: which notebook and
    which revision it was. The object stays non-empty, which is all the shared page's exporter asks of it."""
    return {key: value for key, value in snapshot.items() if key != 'notes'}


def _release_notebooks(chat):
    """A message keeps the text of its project notebook only while it waits for its first step, which reads it
    (Hub._assistant_turn): its `message` event is still in the inbox and its chain has no saved state. From the
    first checkpoint on, the chain's state has its own copy, and one copy per message made the file grow by the
    notebook's size at each message. An Explore turn's item has no chain: nothing reads its copy. Decided on the
    saved state alone, and changes the caller's object: no caller reads a released item after its save."""
    waiting = {event.get('chain') for event in inbox(chat) if event.get('kind') == 'message'}
    for item in chat.get('transcript') or []:
        snapshot = item.get('project_snapshot') if isinstance(item, dict) else None
        if not isinstance(snapshot, dict) or 'notes' not in snapshot:
            continue
        chain = item.get('chain')
        if not (chain and chain in waiting and chain_state(chat, chain) is None):
            item['project_snapshot'] = without_notes(snapshot)


def _save_chat(root, chat, touch=True):
    """`touch`: the change is the conversation's own (it moves up the list and counts as its last change). A
    background record about it, such as the memory review's, is saved with False."""
    _paused_cards(chat)
    base = _chats(root, create=True)
    _move_runs(root, chat)
    _release_ended(root, chat)
    _release_notebooks(chat)
    if touch:
        chat['updated_at'] = _now()
    _write_chat(base / (chat['id'] + '.json'), chat)
    _try_sweep_runs(root, chat)


def _try_sweep_runs(root, chat):
    """Once the conversation is saved, a busy leftover file must not block Stop or a later result."""
    try:
        _sweep_runs(root, chat)
    except (OSError, ValueError) as exc:  # The conversation is saved. The next save removes them.
        print(f'Conversation {chat["id"]}: finished work not removed: {exc}', file=sys.stderr, flush=True)


def _write_chat(path, chat):
    """Atomically save a chat in pieces. Bound both the file and its restored JSON."""
    packed, saved = chat_format.pack(chat)
    # Older schedulers cannot find a worker's state in its own files, nor interpret pending conditions or
    # observation events. They refuse the whole snapshot before they can select a step or start a run.
    if chat.get('mode') == 'free' and (inbox(chat) or open_chains(chat) or any(
            r.get('state') not in runs.FINAL and (r.get('state') != 'proposed' or r.get('plan_id'))
            for r in (chat.get('runs') or {}).values())):
        packed = dict(packed, version=packed['version'] + chat_format.UNFINISHED)
    full = ChatFull(f'This chat reached the storage limit of a document ({MAX_FILE_BYTES // (1024 * 1024)} MB) '
                    'and cannot be saved any more')

    def write(raw):
        stream = io.TextIOWrapper(raw, encoding='utf-8', newline='')
        try:
            characters = saved
            for piece in json.JSONEncoder(ensure_ascii=False, indent=1).iterencode(packed):
                characters += len(piece)
                if characters > MAX_FILE_BYTES:  # a character is at least one byte
                    raise full
                stream.write(piece)
            stream.flush()
            if raw.tell() + saved > MAX_FILE_BYTES:
                raise full
        finally:
            stream.detach()  # the file stays open for its caller
    _atomic_write(path, write)


def create_chat(root, mode, think=True, model='', *, project_id=None, notes=None):
    """A new conversation; with `notes` ({'path': a Markdown file's path in the folder, 'origin': the path of the file
    it was copied from}), the conversation of those notes, named after the file."""
    if mode not in CHAT_MODES:
        raise ValueError('Chat mode must be explore or free')
    if project_id is not None:
        projects.read_project(root, project_id)
    now = _now()
    chat = {'version': 1, 'id': str(uuid.uuid4()), 'mode': mode, 'title': '',
            'created_at': now, 'updated_at': now,
            'settings': {'think': bool(think), 'model': model},
            'history': [], 'transcript': [], 'project_id': project_id}
    if notes is not None:
        chat.update(notes=dict(notes), title=one_line(Path(notes['path']).name, 120), title_source='manual')
    _save_chat(root, chat)
    return chat


_notes_lock = threading.Lock()


def notes_chat(root, relative, think=True, model='', *, join=None, placement=None, project=None):
    """The conversation of a notes file (a Markdown file of the folder, `relative` to it), asked about from the file
    viewer. The conversation bound to that path (or to the copy made of it), otherwise a new Assistant conversation
    in the notes' project (notes_projects): their project's, or a new one. `join(chat_id, project_id)` moves a
    conversation the notes come from into a new project, False when it is busy. Returns (conversation, what was
    settled for a new project: its id, the files placed and the conversations moved, or None)."""
    from .. import notes
    if not notes.is_notes(relative):
        raise ValueError('Only Markdown notes have a conversation of their own')
    path = Workspace(root).path(relative)
    if not path.is_file() or is_project_notebook(relative):
        raise ValueError(f'{relative} is not a text file of the open folder')
    relative = path.relative_to(Path(root).resolve()).as_posix()
    with _notes_lock:
        rows = [row for row in list_chats(root) if row.get('notes')]
        found = next((row for row in rows if row['notes'] == relative), None)
        if found:
            return load_chat(root, found['id']), None
        for row in rows:  # a copy's conversation also takes the questions asked from the original
            chat = load_chat(root, row['id'])
            if chat['notes'].get('origin') == relative:
                return chat, None
        return _settle_notes(root, relative, path, think, model, join, placement, project)


_LISTINGS = ('workspace_overview', 'workspace_paths')  # the whole folder's file list each Assistant turn is given


def _without_listings(value):
    """A conversation's record without the lists of the whole folder its turns were given (current and archived
    turns): a file named there was only in the folder, it never took part in the conversation."""
    if isinstance(value, dict):
        return {key: _without_listings(item) for key, item in value.items() if key not in _LISTINGS}
    if isinstance(value, list):
        return [_without_listings(item) for item in value]
    return value


def _mentions(path, needles):
    """Scan JSON bytes for candidate file names, including a name spanning two reads."""
    longest = max(map(len, needles))
    with _open_chat(path) as (stream, info):
        remaining = info.st_size
        tail = b''
        while piece := stream.read(min(remaining, max(io.DEFAULT_BUFFER_SIZE, longest))):
            remaining -= len(piece)
            window = tail + piece
            if any(needle in window for needle in needles):
                return True
            tail = window[-(longest - 1):] if longest > 1 else b''
    return False


def _naming_paths(root, names, exclude=None):
    """Files of candidate conversations. The caller checks their actual records."""
    base = _chats(root)
    needles = [json.dumps(name, ensure_ascii=False)[1:-1].encode('utf-8') for name in names if name]
    for path in base.iterdir() if base is not None and needles else ():
        if (not path.name.endswith('.json') or not _ID.fullmatch(path.name[:-5]) or path.is_symlink()
                or path.name[:-5] == exclude):
            continue
        try:
            if _mentions(path, needles):
                yield path
        except (OSError, ValueError):
            continue


def chats_naming(root, names, exclude=None):
    """Read one matching conversation at a time, including when many share the same attachment."""
    for path in _naming_paths(root, names, exclude):
        try:
            yield load_chat(root, path.stem)
        except (OSError, ValueError, NotFound):
            continue


def _cites(root, relative):
    """Whether a conversation refers to this file: its path appears in the conversation's record (a message's files,
    a tool call, a worker's record), the lists of the whole folder its turns were given apart."""
    needle = json.dumps(relative, ensure_ascii=False)[1:-1]
    for path in _naming_paths(root, [relative]):
        try:
            if needle in json.dumps(_without_listings(_read_chat(path)), ensure_ascii=False):
                return True
        except (OSError, ValueError):
            continue
    return False


def _notes_source(chat):
    """What settling the project reads, including the attachments for notes_projects.conversation_files."""
    return {'id': chat['id'], 'title': chat.get('title'), 'project_id': chat.get('project_id'),
            'transcript': [{'role': 'user', 'attached_files': item['attached_files']}
                           for item in chat.get('transcript') or [] if isinstance(item, dict)
                           and item.get('role') == 'user' and item.get('attached_files') and not item.get('discarded')]}


def _attachers(root, relative):
    """The conversations given this file as an attachment (one of their messages attached it), the first to attach it
    first. A notes conversation is not one of them."""
    found = []
    for chat in chats_naming(root, [relative]):
        times = [item.get('time') or '' for item in chat.get('transcript') or []
                 if isinstance(item, dict) and item.get('role') == 'user' and not item.get('discarded')
                 and relative in (item.get('attached_files') or [])]
        if times and not chat.get('notes'):
            found.append((min(times), _notes_source(chat)))
    return [chat for _, chat in sorted(found, key=lambda pair: pair[0])]


PLACEMENTS = ('new', 'existing', 'none')  # where a file's first conversation goes when no project settles it


def _settle_notes(root, relative, path, think, model, join, placement=None, project=None):
    """A new conversation of a notes file, in its project (notes_projects). The conversations the file
    comes from are those whose workers wrote or changed it, then those it was attached to; the conversation keeps them
    (`related`), whatever its project: their saved work stays in its research record (briefs.freeze_view).

    A file in a project's folder, or from a project's conversation, goes to that project. Otherwise the user chooses
    (`placement`): None returns (None, {'choose': ...}), what the choice needs, creating nothing; 'new', a new
    project with the file (notes moved or copied into its folder) that the conversations it comes from join; 'existing',
    the project `project` (notes moved or copied into its folder; those conversations stay where they are); 'none', no
    project (the file stays where it is)."""
    from . import notes_projects
    found = notes_projects.project_of(root, relative)
    sources = []
    for chat_id in notes_projects.writers(root, relative):
        try:
            sources.append(_notes_source(load_chat(root, chat_id)))
        except (OSError, ValueError, NotFound):
            continue
    known = {chat['id'] for chat in sources}
    sources += [chat for chat in _attachers(root, relative) if chat['id'] not in known]
    related = {'related': [chat['id'] for chat in sources]} if sources else {}
    if found is None:
        for chat in sources:
            try:
                found = projects.read_project(root, chat['project_id'])['id'] if chat.get('project_id') else None
            except (OSError, ValueError):
                found = None
            if found:
                break
    if found:
        return create_chat(root, 'free', think, model, project_id=found, notes={'path': relative, **related}), None
    data = path.read_bytes()
    if len(data) > MAX_FILE_BYTES:
        raise ValueError(f'{relative} is too large to be worked on as notes')
    text = decode_text(data, path.name)[0]
    titles = [chat['title'] or 'New conversation' for chat in sources]
    if placement is None:
        return None, {'choose': {
            'path': relative, 'kind': 'notes', 'name': notes_projects.project_name(text, relative),
            'sources': [{'id': chat['id'], 'title': title} for chat, title in zip(sources, titles)],
            # Notes go into the chosen project's folder: moved, or copied when a conversation refers to them.
            'copied': bool(sources) or _cites(root, relative)}}
    if placement not in PLACEMENTS:
        raise ValueError('placement is new, existing or none')
    if placement == 'none':
        chat = create_chat(root, 'free', think, model, notes={'path': relative, **related})
        append_items(root, chat['id'], [{'role': 'notice', 'content': notes_projects.outside_notice(relative, titles)}])
        return load_chat(root, chat['id']), {'project': None, 'joined': [], 'files': []}
    if placement == 'existing':
        if not isinstance(project, str) or not _ID.fullmatch(project):
            raise ValueError('Choose the project to add the file to')
        target = projects.read_project(root, project)
        placed = notes_projects.place(root, relative, target['id'], data, move=not sources and not _cites(root, relative))
        chat = create_chat(root, 'free', think, model, project_id=target['id'],
                           notes={'path': placed['path'], **({'origin': relative} if placed['copied'] else {}), **related})
        append_items(root, chat['id'], [{'role': 'notice', 'content': notes_projects.existing_notice(
            target['name'], relative, placed, titles)}])
        return load_chat(root, chat['id']), {'project': target['id'], 'joined': [],
                                             'files': [relative, placed['path'], *placed['linked']]}
    created = projects.create_project(root, notes_projects.project_name(text, relative))
    others = [name for source in sources for name in notes_projects.conversation_files(root, source)]
    placed = notes_projects.place(root, relative, created['id'], data, move=not sources and not _cites(root, relative),
                                  others=others)
    chat = create_chat(root, 'free', think, model, project_id=created['id'],
                       notes={'path': placed['path'], **({'origin': relative} if placed['copied'] else {}), **related})
    joined, busy = [], []
    for source in sources:
        moved = join(source['id'], created['id']) if join else bool(set_chat_project(root, source['id'], created['id']))
        (joined if moved else busy).append(source)
    append_items(root, chat['id'], [{'role': 'notice', 'content': notes_projects.notice(
        created['name'], relative, placed, [w['title'] or 'New conversation' for w in joined],
        [w['title'] or 'New conversation' for w in busy])}])
    return load_chat(root, chat['id']), {'project': created['id'], 'joined': [w['id'] for w in joined],
                                         'files': [relative, placed['path'], *placed['linked'], *placed['others']]}


@_locked_chat
def set_chat_project(root, chat_id, project_id):
    if project_id is not None:
        projects.read_project(root, project_id)
    chat = load_chat(root, chat_id)
    chat['project_id'] = project_id
    _save_chat(root, chat)
    return chat


# A generated title sometimes starts with the label the model was asked for ("Conversation title: Energy inequality").
_TITLE_LABEL = re.compile(r'^\W*?(?:(?:conversation|chat)\s+)?(?:title|titre(?:\s+de\s+la\s+conversation)?)\s*[*_]*\s*[:：]\s*',
                          re.IGNORECASE)


def clean_generated_title(text):
    """A model's title on one line, without quotes, Markdown marks or a leading "Conversation title:" label."""
    title = ' '.join(str(text).split()).strip('"\'`*#_ ')
    title = _TITLE_LABEL.sub('', title, count=1).strip('"\'`*_ ')
    return ' '.join(title.split())


@_locked_chat
def set_chat_title(root, chat_id, title, *, manual=True):
    if not isinstance(title, str) or not one_line(title, 120) or len(title) > 120:
        raise ValueError('Give the conversation a title of at most 120 characters')
    chat = load_chat(root, chat_id)
    if manual or chat.get('title_source') != 'manual':
        chat['title'] = one_line(title, 120)
        chat['title_source'] = 'manual' if manual else 'generated'
        _save_chat(root, chat)
    return chat


def chat_images(chat):
    """The original image refs supplied to this chat, never workspace rereads."""
    result = {}
    for ref in chat.get('images', []):
        result[ref['sha256']] = dict(ref)
    for item in chat.get('transcript', []):
        if item.get('role') == 'user':
            for ref in item.get('images', []):
                result[ref['sha256']] = dict(ref)
    return list(result.values())


def holds_linked_folder(chat):
    """Whether the conversation holds what the desktop app read in a linked folder, by itself (desktop_private_chains) or in
    a passage that the user quoted (quotes.py). It then stays on this computer: a job repeats the whole request."""
    return bool(desktop_private_chains(chat)) or any(
        'folder' in quote for item in (*chat['transcript'], *inbox(chat)) for quote in item.get('quotes') or ())


def desktop_private_chains(chat):
    """Local inspection answers stay visible after their chains leave the live checkpoints."""
    private = {state['id'] for state in all_chains(chat)
               if state.get('desktop_private') is True and state.get('id')}
    private.update(record['turn_id'] for record in chat.get('turn_records') or ()
                   if record.get('desktop_private') is True and record.get('turn_id'))
    return private


def _private_item(item, private, records):
    if not private:
        return False
    return (item.get('chain') in private or item.get('turn_id') in private
            or (records.get(item.get('run')) or {}).get('for') in private)


def _source_items(chat, before=None):
    """Apply display indices before filtering. The unfiltered transcript belongs to the viewer."""
    items = chat.get('transcript', ())
    if before is not None:
        items = items[:before]
    private = desktop_private_chains(chat)
    if not private:
        return items
    records = chat.get('runs') or {}
    return [item for item in items if not _private_item(item, private, records)]


def image_history(chat, history=None):
    """Annotate legacy native user messages with their original saved images.

    This is a read-only view: existing anchors win, and unmatched messages are
    explicitly text-only rather than receiving the conversation's image pool.
    """
    result = [{key: value for key, value in message.items() if key != 'chain'}
              for message in copy.deepcopy(chat.get('history', []) if history is None else history)]
    users = [item for item in _source_items(chat)
             if item.get('role') == 'user' and not item.get('discarded')
             and isinstance(item.get('content'), str) and item['content']]
    cursor = 0
    for message in result:
        if message.get('role') != 'user':
            continue
        content = message.get('content', '')
        match = next((index for index in range(cursor, len(users))
                      if content == users[index]['content']
                      or (isinstance(content, str) and content.startswith(users[index]['content'] + '\n\n'))), None)
        if 'images' not in message:
            message['images'] = copy.deepcopy(users[match].get('images', [])) if match is not None else []
        if match is not None:
            cursor = match + 1
    return result


@_locked_chat
def save_chat_images(root, chat_id, refs):
    chat = load_chat(root, chat_id)
    chat['images'] = [dict(ref) for ref in refs]
    _save_chat(root, chat)


def _delivered(chat):
    """Model-facing text for titles and conversation recall. A queue entry can be waiting for another server."""
    pending = {e['chain'] for e in inbox(chat) if e.get('kind') == 'message'}
    items = [i for i in _source_items(chat) if not i.get('discarded') and i.get('chain') not in pending
             and not (i.get('role') == 'route' and i.get('status') == 'scheduled')]
    title = chat['title']
    if not chat.get('title_source') and len(items) != len(chat['transcript']):
        # The default title is a preview of the first message, which might still be waiting.
        title = next((one_line(i['content'], 80) for i in items if i.get('role') == 'user'), '')
    return {**chat, 'title': title, 'transcript': items}


@_locked_chat
def claim_auto_title(root, chat_id):
    """Reserve one optional title request without racing transcript writers."""
    chat = load_chat(root, chat_id)
    if chat.get('auto_title_attempted') or chat.get('title_source') == 'manual':
        return None
    delivered = _delivered(chat)['transcript']
    first = next((item for item in delivered
                  if item.get('role') == 'user' and len(item.get('content', '').strip()) >= 12), None)
    if first is None:
        return None
    chat['auto_title_attempted'] = True
    _save_chat(root, chat)
    latest = next((item for item in reversed(delivered) if item.get('role') == 'user'), {})
    saved = chat.get('assistant_state') or {}
    if latest.get('compile_job') or latest.get('local_conversion') or ((saved.get('previous_markdown') or saved.get('conversion_style_mode'))
                                         and saved.get('query') == latest.get('content')):
        return None
    # The existing prompt preview is enough for a local file conversion.
    query = first['content'].strip()
    if markdown_conversion_request(query, first.get('files') or []):
        return None
    return title_material(root, query, first.get('files') or []), first.get('model')


TITLE_WORDS_BYTES, TITLE_DOCUMENTS_BYTES, TITLE_JSON_BYTES = 1400, 900, 2500
# Where LaTeX source pasted into a message begins: a line that opens with a preamble command.
_LATEX_SOURCE = re.compile(r'^[ \t]*\\(?:documentclass|usepackage|newcommand|renewcommand|providecommand|def\b|input\b|'
                           r'title\b|begin\{document\})', re.M)


def _prefix(text, size):
    """The first `size` UTF-8 bytes of `text`, never cutting a character."""
    return text.encode('utf-8')[:size].decode('utf-8', errors='ignore')


def title_material(root, message, files=()):
    """What the conversation-title call reads: the user's own words (their first 1400 bytes, before any LaTeX source
    pasted into the message), then the title and abstract of each LaTeX document the message pastes or attaches (about
    900 bytes in all). A preamble of packages and macros says nothing a title can use, and sent alone it made DeepSeek
    write titles in Chinese. The message's first 1400 bytes, as before, are sent only when there is nothing else. The
    whole stays within the DeepInfra title bound: at most 2500 bytes once JSON-escaped."""
    start = _LATEX_SOURCE.search(message)
    words = (message[:start.start()] if start else message).strip()
    sources = [('', message[start.start():])] if start else []
    workspace = Workspace(root)
    for name in list(files)[:5]:
        if source_suffix(name) == '.tex':
            try:
                sources.append((Path(name).name, workspace.text(workspace.path(name))))
            except (OSError, ValueError, UnicodeError):
                continue  # an unreadable attachment only leaves the title less informed
    documents = []
    for name, text in sources:
        found = scan(text)
        parts = [f'title: {found["title"]}'] * bool(found['title']) + [f'abstract: {found["abstract"]}'] * bool(found['abstract'])
        if parts:
            documents.append('Document' + (f' {name}' if name else '') + ': ' + '. '.join(parts))
    if not words and not documents:
        return _prefix(message, TITLE_WORDS_BYTES)
    material, room = _prefix(words, TITLE_WORDS_BYTES), TITLE_DOCUMENTS_BYTES
    for line in documents:
        piece = _prefix(line, room)
        if piece:
            material += ('\n\n' if material else '') + piece
            room -= len(piece.encode('utf-8'))
    while len(json.dumps(material, ensure_ascii=False).encode('utf-8')) > TITLE_JSON_BYTES:
        material = _prefix(material, len(material.encode('utf-8')) - 100)  # backslashes count twice once escaped
    return material


def load_chat(root, chat_id):
    if not isinstance(chat_id, str) or not _ID.fullmatch(chat_id):
        raise ValueError('Invalid chat ID')
    base = _chats(root)
    if base is None or not (base / (chat_id + '.json')).exists():
        raise NotFound('Unknown chat')
    chat = _read_chat(base / (chat_id + '.json'))
    if (not isinstance(chat, dict) or chat.get('version') != 1 or chat.get('id') != chat_id
            or chat.get('mode') not in SAVED_CHAT_MODES or not isinstance(chat.get('history'), list)
            or not isinstance(chat.get('transcript'), list) or not isinstance(chat.get('settings'), dict)):
        raise ValueError('Invalid or unsupported chat file')
    chat['settings'].pop('online', None)  # Task-specific source restrictions come from the user's request.
    # Preserve the maximum budget of route cards saved before the effort rename.
    for item in chat['transcript']:
        if isinstance(item, dict) and item.get('role') == 'route' and item.get('effort') == 'brezis':
            item['effort'] = 'poincare'
        # Older start messages mislabeled the job's input files as explicit user selections.
        if isinstance(item, dict) and item.get('role') == 'user' and item.get('starts'):
            item['attached_files'] = []
    # A saved plan could have become due on a partial Web retry. Recheck before showing or waking it.
    records = chat.get('runs')
    if isinstance(records, dict):
        held = {rid for rid, r in records.items() if r.get('state') == 'scheduled' and r.get('reason') == 'due'
                and r.get('plan_id') and runs.failed_requirements(r, records)}
        if held:
            for rid in held:
                records[rid]['reason'] = 'prerequisite_failed'
            chat['inbox'] = [e for e in inbox(chat) if not (e.get('kind') == 'due' and e.get('run') in held)]
    # Before any release, a conversation could be bound to any text file of the folder. Only Markdown notes have a
    # conversation of their own: another file's conversation is read as an ordinary one, with all its messages.
    from .. import notes
    if 'notes' in chat and not (isinstance(chat['notes'], dict) and notes.is_notes(chat['notes'].get('path'))):
        del chat['notes']
    return chat


@_locked_chat
def delete_chat(root, chat_id):
    """Remove one saved conversation, preserving jobs and workspace sources.

    Chat calls have no separate disk streams: their transcript and Assistant
    checkpoint live in this JSON. Its worker answers, investigation records and
    Office deliverables go with it. Proof/research stream files belong to jobs.
    The Hub guards active work before calling this storage operation.
    """
    if not isinstance(chat_id, str) or not _ID.fullmatch(chat_id):
        raise ValueError('Invalid chat ID')
    private = Path(root) / '.mathagent'
    # Check dangling directory links too; _chats normally treats an absent
    # chats directory as a workspace with no saved conversations.
    if private.is_symlink() or (private / 'chats').is_symlink():
        raise ValueError('Refusing symlink in chat storage')
    base = _chats(root)
    if base is None:
        raise NotFound('Unknown chat')
    path = base / (chat_id + '.json')
    try:
        path.lstat()
    except FileNotFoundError:
        raise NotFound('Unknown chat') from None
    _regular(path)
    chat = load_chat(root, chat_id)  # Validate the record's identity before deletion.
    try:
        _keep_project_findings(root, chat)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass  # Deleting still works; the project's record then loses this chat's links.
    answers = private / 'answers'
    if answers.is_symlink():
        raise ValueError('Refusing symlink in answer storage')
    office = private / 'office'
    if office.is_symlink():
        raise ValueError('Refusing symlink in Office storage')
    mark = _mark_deleted(root, chat_id)  # refused before anything is removed
    try:
        # Worker answers, and the Office files made in the conversation with their saved templates.
        for folder in (answers / chat_id, office / chat_id):
            if folder.exists() or folder.is_symlink():
                _directory(folder)
                shutil.rmtree(folder)
        from ..investigation import delete_records
        delete_records(root, chat_id)
        from ..revisions import delete_chat as delete_versions
        delete_versions(root, chat_id)  # the files keep their latest version; the earlier ones go with the chat
        path.unlink()
    except BaseException:
        if mark is not None:
            with suppress(OSError):
                mark.unlink()
        raise
    _sync_directory(base)
    _forget_cached_file(path)
    sweep_deleted_runs(root, chat_id)  # last: while the conversation remains, its paused work can still resume
    return {'id': chat_id, 'deleted': True}


@_locked_chat
def update_chat_settings(root, chat_id, *, think=None, samples=None):
    chat = load_chat(root, chat_id)
    if think is not None:
        chat['settings']['think'] = bool(think)
    if samples is not None:
        chat['settings']['samples'] = int(samples)
    _save_chat(root, chat)
    return chat


# Search keeps one answer per file version and a byte-bounded index of folded
# messages. Read the original text again only when a new excerpt is needed.
SEARCH_ROLES = ('user', 'assistant', 'review')
SEARCH_BUDGET = 40_000_000


def search_fold(text):
    """Case- and accent-insensitive form of text for search."""
    if text.isascii():
        return text.casefold()
    # A join over the whole message first allocates a list of all its characters.
    # Only combining marks can reorder across a boundary, and we omit them.
    def pieces():
        for i in range(0, len(text), io.DEFAULT_BUFFER_SIZE):
            part = unicodedata.normalize('NFKD', text[i:i + io.DEFAULT_BUFFER_SIZE])
            yield ''.join(c for c in part if not unicodedata.combining(c)).casefold()
    return ''.join(pieces())


def _search_texts(chat):
    texts = []
    for item in chat['transcript']:
        if not isinstance(item, dict) or item.get('discarded'):
            continue
        role = item.get('role')
        text = item.get('content') if role in SEARCH_ROLES else item.get('request') if role == 'route' else None
        if isinstance(text, str) and text.strip():
            texts.append(text)
    return texts


def _excerpt(text, folded, query):
    """About 160 characters of text from a few words before the first match of the folded query: a list shows the first
    lines of it only, and the match must be on them."""
    at = folded.find(query)
    start = at
    if len(folded) != len(text):
        # Folding changed some lengths (ß, ligatures): map positions character by character near the match.
        offset = max(0, min(at, len(text)) - 2000)
        positions, pieces = [], []
        for index, char in enumerate(text[offset:offset + 4000 + len(query)], offset):
            piece = search_fold(char)
            pieces.append(piece)
            positions.extend([index] * len(piece))
        found = ''.join(pieces).find(query)
        start = positions[found] if found >= 0 else offset
    low, high = max(0, start - 24), min(len(text), start + max(len(query), 136))
    if low:
        low += next((i for i, char in enumerate(text[low:start], 1) if char.isspace()), 0)  # from a whole word
    excerpt = ('…' if low else '') + text[low:high] + ('…' if high < len(text) else '')
    return ' '.join(excerpt.split())


def _chat_match(path, title, read_texts, file_version, query, search, shown):
    """'' for a title match, an excerpt for a message match, None for no match. On a cache miss,
    `read_texts()` returns the title and searchable texts from the same read as the row."""
    if query in search_fold(title):
        return ''
    remaining = SEARCH_BUDGET - search.get('folded', 0)
    within_budget = remaining > 0
    use = 'search-' + shown
    try:
        view = _cache_view(path, use, create=within_budget)
    except OSError:
        search['truncated'] = True
        return None
    # A save between listing and search must not index the old transcript as the new one.
    if view is not None and view.file_version != file_version:
        view = None
    answer = view.value if view is not None else _UNREAD
    if answer is not _UNREAD:
        previous, match = answer
        # Extending a query cannot turn a miss into a hit.
        if previous == query or (match is None and previous in query):
            return match
    packed = view.index if view is not None else None
    if packed:
        # 0xff cannot occur in UTF-8. A query cannot bridge adjacent messages.
        index = zlib.decompress(packed)
        at = index.find(query.encode('utf-8', 'surrogatepass'))
        if at < 0:
            view.value = query, None
            return None
        _, texts = read_texts()
        if _cache_view(path, use, create=False) is view:
            hit = index.count(b'\xff', 0, at)
            start = index.rfind(b'\xff', 0, at) + 1
            end = index.find(b'\xff', at)
            folded = index[start:end if end >= 0 else None].decode('utf-8', 'surrogatepass')
            match = _excerpt(texts[hit], folded, query)
            view.value = query, match
            return match
        # A concurrent save may have changed the text. Recheck the version
        # read with this call's row, without sharing it under the old version.
    if not within_budget:
        search['truncated'] = True
        return None
    current_title, texts = read_texts()
    if current_title != title and query in search_fold(current_title):
        return ''
    size = sum(map(len, texts))
    if size > remaining:
        search['truncated'] = True
        return None
    search['folded'] = search.get('folded', 0) + size
    match, blocks = None, bytearray()
    for text in texts:
        folded = search_fold(text)
        if match is None and query in folded:
            match = _excerpt(text, folded, query)
        if blocks is not None:
            blocks.extend(folded.encode('utf-8', 'surrogatepass'))
            blocks.append(0xff)
            if len(blocks) > SEARCH_BUDGET:
                blocks = None
    # Never cache a partial index, a stale row or the original transcript.
    if view is not None and _cache_view(path, use, create=False) is view:
        if blocks is not None:
            view.keep_index(blocks)
        view.value = query, match
    return match


def chat_work(chat, live=None):
    """An Assistant conversation's work for its chat-list row (7.5 of the stage-3 specification), from the effective
    records: {running: [skill, …], waiting, paused, scheduled, due}; None when it has no record open."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    work = {'running': [], 'waiting': 0, 'paused': 0, 'scheduled': 0, 'due': 0}
    for record in records.values():
        if not isinstance(record, dict) or record.get('state') in runs.FINAL:
            continue
        seen = runs.effective(record, BOOT, True if live is None else bool(live(chat, record)))
        state = seen.get('state')
        if state in ('running', 'pausing'):
            work['running'].append(seen.get('skill') or 'work')
        elif state == 'waiting':
            work['waiting'] += 1
        elif state == 'paused':
            work['paused'] += 1
        elif state == 'scheduled':
            work['scheduled'] += 1
            work['due'] += seen.get('reason') == 'due'
    return work if work['running'] or any(work[key] for key in ('waiting', 'paused', 'scheduled')) else None


# What the conversation list reads of a run that has not ended (chat_work: runs.effective and the `live` callable).
_LISTED_RUN = ('id', 'skill', 'state', 'reason', 'boot', 'stop_requested', 'origin', 'running_since', 'seconds',
               'updated_at')


def _list_row(chat):
    """A conversation's row in the list, apart from what depends on the moment (`work`) or on a search (`match`)."""
    # A reply that is only a card of questions (questions.py) is previewed by its first question.
    last = next((item.get('content') or item['questions'][0]['question'] if item.get('role') != 'route' else
                 f"{ROUTE_NAMES.get(item.get('mode'), 'Suggestion')}: {item.get('request', '')}"
                 for item in reversed(chat['transcript'])
                 if (item.get('role') in ('assistant', 'review') and (item.get('content') or item.get('questions')))
                 or (item.get('role') == 'route' and item.get('status') not in ('dismissed',))), '')
    status = (chat.get('assistant_state') or {}).get('status')
    ended = 'paused' if status in ('interrupted', 'incomplete') else 'failed' if status == 'failed' else None
    return {'id': chat['id'], 'kind': chat['mode'], 'title': chat['title'] or 'New conversation',
            'project_id': chat.get('project_id'),
            **({'notes': chat['notes']['path']} if isinstance(chat.get('notes'), dict) else {}),
            'updated_at': chat['updated_at'], 'created_at': chat['created_at'],
            'agent_statuses': [{k: lane[k] for k in ('id', 'mode', 'status')}
                               for lane in agent_views.agents(chat, current_only=True)]
            if status == 'running' else [],
            'messages': sum(1 for item in chat['transcript'] if item.get('role') == 'user'),
            # What the row says of a conversation at rest: a question to the user is open, or its last turn did not end.
            **({'asks': True} if questions.open_card(chat['transcript']) is not None else {}),
            **({'ended': ended} if ended else {}),
            'preview': one_line(last, 140), 'math_macros': chat['_display_macros']}


def _listing(chat):
    """What the list keeps of a conversation between two changes of its file: its row as shown and as the memory
    tool reads it (`_delivered`), and its runs not ended, reduced to what `chat_work` reads. The list is asked for
    at every change of any conversation, and keeping each conversation whole made an idle interface hold all of
    them in memory (ten conversations of 7 MB: 95 MB)."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    return {'shown': _list_row(chat), 'delivered': _list_row(_delivered(chat)),
            'open': {'id': chat['id'], 'assistant_state': {'id': (chat.get('assistant_state') or {}).get('id')},
                     'runs': {rid: {key: copy.deepcopy(record[key]) for key in _LISTED_RUN if key in record}
                              for rid, record in records.items()
                              if isinstance(record, dict) and record.get('state') not in runs.FINAL}}}


def list_chats(root, templates_root=None, *, query=None, search=None, live=None, for_memory=False):
    """Saved conversations, newest first. With a query, only those whose title or messages
    contain it (case- and accent-insensitive), each with `match`, an excerpt ('' for the title). An Assistant
    conversation's row has `work` (chat_work; `live(chat, record)`: whether this process carries a record)."""
    base = _chats(root)
    if base is None:
        return []
    chats = []
    preferences = personalization.load(templates_root or root)
    folded_query = search_fold(query) if query else None
    shown = 'delivered' if for_memory else 'shown'
    if search is None:
        search = {}
    def changed(path):
        try:
            return path.lstat().st_mtime_ns
        except OSError:
            return 0
    # Newest first, so a search that runs out of budget has read the recent conversations.
    for path in sorted(base.iterdir(), key=changed, reverse=True):
        if not path.name.endswith('.json') or not _ID.fullmatch(path.name[:-5]) or path.is_symlink():
            continue
        read = []  # the conversation and its listing, when this call had to read the file

        def load(path=path, read=read):
            chat = load_chat(root, path.name[:-5])
            chat['_display_macros'] = chat_macros(root, chat, templates_root, preferences=preferences)
            read[:] = [chat, _listing(chat)]
            return read[1]

        def read_texts(load=load, read=read):
            if not read:
                load()
            return read[1][shown]['title'], _search_texts(_delivered(read[0]) if for_memory else read[0])
        try:
            view = _cache_view(path, 'chat-list', preferences['revision'])
            listing = view.value
            if listing is _UNREAD:
                listing = load()
                view.value = listing
            match = (_chat_match(path, listing[shown]['title'], read_texts, view.file_version, folded_query, search, shown)
                     if folded_query else None)
            if read:
                # What this call read gives the row too: a save between a kept row and the search's read of the
                # file cannot pair the old row with an excerpt of the new text.
                listing = read[1]
            row = listing[shown]
        except (OSError, ValueError, NotFound):
            continue
        if folded_query and match is None:
            continue
        chats.append({**row, **({'work': chat_work(listing['open'], live)} if row['kind'] == 'free' else {}),
                      **({'match': match} if folded_query else {})})
    return sorted(chats, key=lambda chat: chat['updated_at'], reverse=True)


def earlier_conversations(root, templates_root, project_id, exclude=None):
    """The saved conversations of one project (None: those without a project), newest first, for the Assistant's
    memory tool: `exclude` is the conversation that asks, and one with no message yet holds nothing to read."""
    return [{key: row[key] for key in ('id', 'kind', 'title', 'updated_at', 'messages')}
            for row in list_chats(root, templates_root, for_memory=True)
            if row.get('project_id') == project_id and row['id'] != exclude and row['messages']]


_SPEAKERS = {'user': 'USER', 'assistant': 'ASSISTANT', 'review': 'FRESH-CONTEXT REVIEW'}


def conversation_text(root, chat_id):
    """A saved conversation for the Assistant's memory tool, as (text, blocks): what the user wrote, what the
    Assistant answered and which skills ran, each under a heading line; a block is (first line, last line,
    folded text) of the title or of one message, for search. Thinking, tool payloads, notices and discarded
    turns are left out. Shares the byte budget of conversation search."""
    if not isinstance(chat_id, str) or not _ID.fullmatch(chat_id):
        raise ValueError('Invalid chat ID')
    base = _chats(root)
    path = base / (chat_id + '.json') if base is not None else None
    if path is None or not path.exists():
        raise NotFound('Unknown chat')

    def render():
        chat = _delivered(load_chat(root, chat_id))
        records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
        lines, blocks = [], []

        def add(block):
            blocks.append((len(lines) + 1, len(lines) + len(block), search_fold('\n'.join(block))))
            lines.extend([*block, ''])
        add([f"# {chat.get('title') or 'New conversation'}",
             f"Started {chat['created_at'][:10]}, last changed {chat['updated_at'][:10]}."])
        for item in chat['transcript']:
            if not isinstance(item, dict) or item.get('discarded'):
                continue
            role, day = item.get('role'), str(item.get('time') or '')[:10]
            if role == 'route':
                if item.get('status') != 'dismissed' and isinstance(item.get('request'), str):
                    outcome = item.get('outcome') if isinstance(item.get('outcome'), str) else ''
                    status = item.get('status')
                    record = records.get(item.get('run')) if item.get('run') else None
                    if isinstance(record, dict):  # the run is the truth for the state of the work it names
                        status = _RUN_CARD_STATUS.get(runs.effective(record, BOOT, True).get('state'), status)
                    add([f"[Skill {ROUTE_NAMES.get(item.get('mode'), item.get('mode'))}, {status}"
                         + (f" ({one_line(outcome, 200)})" if outcome else '') + f": {one_line(item['request'], 400)}]"])
                continue
            if role == 'tool' and item.get('work_update'):
                # A work update (a background run's end reaching its chain), read from the run: one line, under its
                # own heading, never under the user's.
                record = records.get(item['work_update'])
                if isinstance(record, dict):
                    state = runs.effective(record, BOOT, True).get('state')
                    outcome = str((record.get('result') or {}).get('outcome') or '') if isinstance(
                        record.get('result'), dict) else ''
                    skill = record.get('skill') or (record.get('job') or {}).get('kind') or 'work'
                    add([f"[Work update {record.get('id') or item['work_update']}, "
                         f"{ROUTE_NAMES.get(skill, skill)}, {state}"
                         + (f": {one_line(outcome, 200)}" if outcome else '') + ']'])
                continue
            text = item.get('content')
            if role in SEARCH_ROLES and isinstance(text, str) and text.strip():
                add([f"## {_SPEAKERS[role]}" + (f' ({day})' if day else ''), *text.splitlines()])
        return '\n'.join(lines), blocks
    view = _cache_view(path, 'memory-text')
    packed = view.index
    if packed:
        text, blocks = json.loads(zlib.decompress(packed))
        return text, [tuple(block) for block in blocks]
    text, blocks = render()
    if len(text) <= memory.SEARCH_CHARS:
        view.keep_index(json.dumps([text, blocks], ensure_ascii=False).encode('utf-8', 'surrogatepass'))
    return text, blocks


@_locked_chat
def save_direct_reading(root, chat_id, record):
    chat = load_chat(root, chat_id)
    chat['direct_reading'] = record
    _save_chat(root, chat)


@_locked_chat
def commit_turn(root, chat_id, history, calls, notices, echo_user=True, mode=None, *, files=(), attached_files=(), user_content=None,
                project_snapshot=None, image_refs=(), job_id=None, source_coverage=None, display_answer=None,
                readings=None, reasoning_effort=None, model=None, read=(), tag=None):
    """Save a completed turn: exact model context plus an append-only transcript. `read`: the lines saying what the
    turn read of the user's notebooks, put at the start of the answer. In an Assistant conversation the turn's own
    messages (from its last user message) are appended to the history, each tagged with `tag` (its chain id, or
    `card:<run id>` for a card's answer): other writers may have appended in between. An Explore conversation keeps
    its model context as given."""
    chat = load_chat(root, chat_id)
    start = max(i for i, m in enumerate(history) if m.get('role') == 'user')
    stamp = _now()
    items = _turn_items(history[start:], calls, stamp, echo_user=echo_user, mode=mode, files=files,
                        attached_files=attached_files, user_content=user_content, project_snapshot=project_snapshot,
                        image_refs=image_refs, job_id=job_id, source_coverage=source_coverage,
                        display_answer=display_answer, readings=readings, reasoning_effort=reasoning_effort, model=model)
    first = 1 if items and items[0]['role'] == 'user' else 0
    items[first:first] = [dict(item) for item in read]
    if notices:
        items.append({'role': 'notice', 'content': '\n'.join(dict.fromkeys(notices)), 'time': stamp})
    # The model context may drop old turns to fit; the transcript never does.
    chat.pop('direct_reading', None)
    if chat.get('mode') == 'free':
        chat['history'].extend(_tagged(history[start:], tag))
        for item in items:
            if tag is not None and not tag.startswith('card:') and item.get('role') != 'user':
                item.setdefault('chain', tag)
    else:
        chat['history'] = history
    chat['transcript'].extend(items)
    if not chat['title']:
        chat['title'] = one_line(history[start]['content'] if user_content is None else user_content, 80)
    _save_chat(root, chat)


def _turn_items(messages, calls, stamp, *, echo_user=True, mode=None, files=(), attached_files=(), user_content=None,
                project_snapshot=None, image_refs=(), job_id=None, source_coverage=None, display_answer=None,
                readings=None, reasoning_effort=None, model=None):
    """The transcript items of a turn's (or a step's) messages. A work update's assistant message is not a model
    call: it takes no thinking or stats."""
    calls = [call for call in calls if not call.get('discarded')]
    index, items, figures = 0, [], []
    last = messages[-1] if messages else None
    for message in messages:
        if message['role'] != 'tool' and figures:
            # Sandbox figures follow the whole block of tool results, keeping calls and results paired.
            items.extend(figures)
            figures = []
        if message['role'] == 'user' and not echo_user:
            continue  # Default mode already shows the message and its route card
        item = {'role': message['role'], 'content': message.get('content', ''), 'time': stamp}
        if message['role'] == 'user':
            item['files'] = list(files)
            item['attached_files'] = list(attached_files)
            if model is not None:
                item['model'] = model
            if reasoning_effort is not None:
                item['reasoning_effort'] = reasoning_effort
            if image_refs:
                item['images'] = [dict(ref) for ref in image_refs]
            if project_snapshot is not None:
                item['project_snapshot'] = project_snapshot
            if user_content is not None:
                item['content'] = user_content
        if mode and message['role'] != 'user':
            item['mode'] = mode  # which workflow answered (Default mode mixes them)
        if message.get('work_update'):
            item['work_update'] = message['work_update']
        if message.get('worker'):
            item['worker'] = message['worker']
        if 'code_event' in message:
            item['code_event'] = message['code_event']
        if message.get('questions'):
            item['questions'] = message['questions']  # the card of a reply that called ask_user (questions.py)
        if message['role'] == 'assistant':
            if display_answer is not None and message is last:
                item['content'] = display_answer
                item['notebook_display'] = True
            if source_coverage is not None and message is last:
                item['source_coverage'] = source_coverage
            if readings is not None and message is last:
                item['readings'] = readings  # the independent readings behind a combined answer
            if job_id and mode == 'check':
                item['job_id'] = job_id
            if message.get('tool_calls'):
                item['tool_calls'] = message['tool_calls']
            if not message.get('work_update'):
                if index < len(calls):
                    item['thinking'], item['stats'] = calls[index]['thinking'], calls[index]['stats']
                index += 1
        elif message['role'] == 'tool':
            item['tool_name'] = message.get('tool_name', '')
            if message.get('tool_call_id'):
                item['tool_call_id'] = message['tool_call_id']
            experiment = _tool_experiment(message)
            if experiment is not None:
                figures.append(experiment)
        items.append(item)
    items.extend(figures)
    return items


def _unsaved_messages(state):
    """The messages of a reply that its transcript gets when it ends (commit_step), without the updates on its workers."""
    return [m for m in (state.get('messages') or [])[state.get('committed', state.get('history_prefix_count', 0)):]
            if not m.get('foreign') and not m.get('work_update')]


def reply_calls(state):
    """The model calls behind those messages. One cut by a pause, an error or its output limit left no message: the next
    message must not be given its thoughts."""
    calls = [call for call in state['desktop_calls'] if not call.get('discarded')]
    return calls[:sum(m['role'] == 'assistant' for m in _unsaved_messages(state))]


def reply_steps(state):
    """What a reply of the desktop app that is not saved did so far, in the shape of a live reply's steps (LiveStep in
    api.ts): it is paused, waits for a command, or ended without an answer."""
    if 'desktop_calls' not in state:
        return []
    steps, calls = [], {}
    for item in _turn_items(_unsaved_messages(state), state['desktop_calls'], _now(), echo_user=False, mode='free'):
        item['chain'] = state['id']
        if item['role'] == 'assistant':
            calls = {call['id']: call for call in item.get('tool_calls') or ()}
            steps.append({'type': 'call', 'thinking': item.get('thinking', ''), 'text': item['content'], 'done': []})
        elif item['role'] == 'experiment':
            steps.append({'type': 'experiment', 'item': item})
        elif item.get('tool_call_id') in calls:
            steps[-1]['done'].append({'call': calls[item['tool_call_id']], 'result': item})
    return steps


def unsaved_replies(chat, live):
    """Those steps for every reply of a conversation, by its id: a closed one keeps them in its record
    (_archive_turn_record). The page has those of the reply being written (`live`) already."""
    return {**{record['turn_id']: record['steps'] for record in chat.get('turn_records') or () if record.get('steps')},
            **{state['id']: steps for state in all_chains(chat) if state['id'] != live and (steps := reply_steps(state))}}


_TICK_CELL = re.compile(r'^\u2610[0-9]*$')
_LINES = re.compile(r'(?<!at )\blines? ([\d, ]+)')


def _cell_text(text):
    """A table cell as its reader sees it: code fences, escaped bars and spacing do not count."""
    text = ' '.join(str(text or '').split())
    fence = re.fullmatch(r'(`+)\s?(.*?)\s?\1', text)
    return (fence.group(2) if fence else text).replace('\\|', '|').strip()


def _table_cells(line):
    """The cells of a Markdown table row, or None for a line that is not one (a separator row, a line indented as
    code)."""
    if line.startswith(('    ', '\t')):
        return None
    line = line.strip()
    if len(line) < 2 or not line.startswith('|') or not line.endswith('|') or re.fullmatch(r'\|[\s:|-]+\|', line):
        return None
    cells = [_cell_text(c) for c in re.split(r'(?<!\\)\|', line[1:-1])]
    return cells[:-1] if cells and _TICK_CELL.match(cells[-1]) else cells


def _place_lines(text):
    """The manuscript lines a place names ("Definition at line 78, line 80": 80; "3 places: lines 15, 20, 29")."""
    return {int(n) for group in _LINES.findall(text or '') for n in re.findall(r'\d+', group)}


def _typo_jobs(state, chat):
    """{job id: report} of the typo checks of this conversation, oldest first: those its earlier turns ran, then the
    chain's own (with the report it returned, '' when unknown)."""
    jobs = {}
    for item in (chat or {}).get('transcript') or []:
        if item.get('role') == 'route' and item.get('mode') == 'typo_check' and item.get('job_id'):
            jobs[item['job_id']] = ''
    for child in state.get('children') or []:
        if (child.get('action') or {}).get('mode') == 'typo_check':
            result = child.get('result') or {}
            if result.get('job_id'):
                jobs.pop(result['job_id'], None)
                jobs[result['job_id']] = result.get('answer') if isinstance(result.get('answer'), str) else ''
    return jobs


def corrections_put_back(root, chat, path, text, back):
    """The corrections of this conversation's typo checks (the rows ``typo_rows`` holds) that are undone in `path` when
    the lines `back` (a range of indices) of `text`, an earlier version of it, are put back: those at these lines, if
    `text` had their words there. The check may have read a version before `text`: its lines are found in it."""
    from ..revisions import lines_in

    def flat(words):
        return ' '.join(words.split())
    lines, rows = text.split('\n'), []
    for job_id in _typo_jobs({}, chat):
        try:
            job = research_state(root, job_id, verify=False)
        except (OSError, ValueError, LookupError):
            continue  # Older or unavailable jobs: their corrections stay marked as sent.
        if not job.get('typo_rows') or not job.get('sources') or job['sources'][0]['path'] != path:
            continue
        found = lines_in('\n'.join(editor_lines(job['sources'][0]['content']).splitlines()), editor_lines(text))
        for choices in job['typo_rows'].values():
            for row in choices:
                words = row['cells'][1]['text']  # as in the source: an excerpt of several lines has its line breaks
                at = sorted({i for n in _place_lines(row['cells'][0]['text']) if n
                             for place in found[n - 1:n + words.count('\n')] for i in place})
                row = dict(row, manuscript=path)
                if (any(i in back for i in at) and row not in rows
                        and flat(words) in flat('\n'.join(lines[i] for i in at))):
                    rows.append(row)
    return rows


def _bind_typo_rows(root, state, items, chat=None):
    """Give the rows of a reply that show a correction of one of the conversation's typo checks the action of that
    correction (``typo_rows``: line of the reply -> the saved row, with its manuscript), which the interface draws as a
    tickbox. A row is bound by what it shows, the text and its correction, wherever it stands: in the report shown
    as written, or in a reply of the Assistant that copied, reordered or cut its tables, with or without their box
    column. Only a table row is ever bound, never a line of a code block, and only when it shows the whole correction:
    the text and, next to it, what the report's row says of it (the replacement, or the remark for a formula), so that
    a table that merely holds the same words (a list of notation, a list of terms) is not taken for corrections; a
    row with nothing beside its text is bound only at its place. The place
    otherwise only tells apart two corrections that show the same words; a row whose text or correction was
    changed is not bound, since ticking it would send what the check proposed, not what the reply shows. Two checks of
    the conversation that propose the same correction of the same file at the same place propose one action: the
    check whose report the reply holds as written is taken, else the latest."""
    replies = [item for item in items if item.get('role') == 'assistant' and not item.get('discarded')
               and any(_table_cells(line) for line in str(item.get('content') or '').split('\n'))]
    if not replies:
        return  # no table in this step: no job is read
    from ..typocheck import cell as typo_cell
    saved, reports = [], []
    for order, (job_id, report) in enumerate(_typo_jobs(state, chat).items()):
        try:
            job = research_state(root, job_id, verify=False)
        except (OSError, ValueError, LookupError):
            continue  # Older or unavailable jobs still have a readable report.
        if not job.get('typo_rows') or not job.get('sources'):
            continue
        manuscript = job['sources'][0]['path']
        reports.append((order, (report or '').strip()))
        for choices in job['typo_rows'].values():
            for row in choices:
                cells = row.get('cells') or []
                if len(cells) < 2 or not _cell_text(cells[1].get('text')):
                    continue
                # As the report writes these cells (typocheck.cell) and a reader of its Markdown sees them.
                shown = _cell_text(typo_cell(cells[1].get('text'), bool(cells[1].get('code'))))
                fix = _cell_text(typo_cell(cells[2].get('text'), bool(cells[2].get('code')))) if len(cells) > 2 else ''
                saved.append((shown, fix, _place_lines(cells[0].get('text')), dict(row, manuscript=manuscript), order))
    if not saved:
        return
    for item in replies:
        used, bound = set(), {}
        verbatim = {order for order, report in reports if report and report in item['content']}
        fence = ''
        for n, line in enumerate(item['content'].split('\n')):
            mark = re.match(r' {0,3}(`{3,}|~{3,})', line)
            if mark and (not fence or mark.group(1).startswith(fence)):
                fence = '' if fence else mark.group(1)[:3]
                continue
            if fence:
                continue  # a table quoted in a code block is text, not a table
            cells = _table_cells(line)
            if not cells or len(cells) < 2:
                continue
            found = []
            for index, (shown, fix, lines, row, order) in enumerate(saved):
                if index in used or (verbatim and order not in verbatim):
                    continue
                for at in range(len(cells)):
                    if cells[at] == shown and (not fix or (at + 1 < len(cells) and cells[at + 1] == fix)):
                        found.append((index, _place_lines(' '.join(cells[:at])), lines))
                        break
            placed = [f for f in found if f[1] and f[1] & f[2]]
            if len(found) > 1:  # the same words corrected at several places: the row's place decides
                found = placed or found
            found = [f for f in found if saved[f[0]][1] or f in placed]  # nothing beside the text: the place must agree
            same = {(saved[i][3]['manuscript'], saved[i][0], saved[i][1], frozenset(saved[i][2])) for i, _, _ in found}
            if found and len(same) == 1:  # one correction, possibly proposed by several checks: the latest
                index = max(found, key=lambda f: saved[f[0]][4])[0]
                used.add(index)
                bound[str(n)] = saved[index][3]
        if bound:
            item['typo_rows'] = bound


@_locked_chat
def commit_step(root, chat_id, state, calls, notices, *, commit=True, items=(), taking=(), expire_before=None,
                live=None, stream_task=None):
    """The end of a step of a chain, in one write (W5): its new messages (``messages[committed:]`` without the
    foreign ones) appended to the history with ``chain`` and shown as transcript items (``commit``; a step that did
    not finish adds only ``items``, its discarded reply and notice), its notices, the chain's state with ``committed``
    and ``seen_history``, the events it took removed, the chains settled. A chain that ended its step with runs
    still open or events pending is saved ``waiting``. Returns the saved state.

    Stage 3 (W12): a committed step's proposals (``state['proposals']`` entries without ``run``) become proposed
    records with their cards after the step's items, and each entry gets its ``run``; a first step that started or
    scheduled work (``state['expires_proposals']``) expires the proposals made before ``expire_before`` (the time of
    the chain's user message; None for a start message: nothing expires)."""
    chat = load_chat(root, chat_id)
    _settle_ends(root, chat)  # One the conversation could not record is given to this chain, not left behind.
    state = copy.deepcopy(state)
    chain = state.get('id')
    stamp = _now()
    new_items = []
    if commit:
        committed = state.get('committed', state.get('history_prefix_count', 0))
        messages = [m for m in (state.get('messages') or [])[committed:] if not m.get('foreign')]
        new_items = _turn_items(messages, calls, stamp, echo_user=False, mode='free')
        # A local citation, a quotation in an answer and the model's own tool arguments
        # all depend on the inspected source. Only the private transcript may reuse them.
        if messages and (state.get('desktop_private') is True or chain in desktop_private_chains(chat)):
            messages = [{'role': 'user', 'content': '[Private desktop inspection]'},
                        {'role': 'assistant', 'content': '[Answer kept on this device]'}]
        chat['history'].extend(_tagged(messages, chain))
        state['committed'] = len(state.get('messages') or [])
        state.pop('desktop_calls', None)
        if state.get('status') == 'complete':
            state['replied'] = True
        if not chat['title']:
            chat['title'] = one_line(state.get('query') or '', 80)
    new_items.extend(dict(item) for item in items)
    if commit:
        _bind_typo_rows(root, state, new_items, chat)
    if notices:
        new_items.append({'role': 'notice', 'content': '\n'.join(dict.fromkeys(notices)), 'time': stamp})
    for item in new_items:
        if item.get('role') != 'user':
            item.setdefault('chain', chain)
        # Only the transcript needs to identify the stream this saved step replaces. One chain can wake repeatedly.
        if stream_task and item.get('role') == 'assistant':
            item['stream_task'] = stream_task
    chat['transcript'].extend(new_items)
    if commit:
        _commit_proposals(root, chat, state, expire_before, live)
    state['seen_history'] = len(chat['history'])
    state.pop('desktop_notices', None)
    take_events(chat, taking)
    if state.pop('yielded', None):
        push_event(chat, 'continue', chain)
    if state.get('due') and message_pending(chat, chain):
        # A new message can preempt this wake *after* W3 took its due event.
        # Give the same record back to its owner after the message, never a new job.
        queued = {e.get('run') for e in inbox(chat) if e['kind'] == 'due'}
        for entry in state['due']:
            rid = entry['run']
            record = (chat.get('runs') or {}).get(rid) or {}
            if (rid not in queued and record.get('state') == 'scheduled' and record.get('reason') == 'due'
                    and record.get('for') == chain):
                push_event(chat, 'due', chain, run=rid)
    _step_status(chat, state)
    _set_chain(chat, state)
    _bump(chat)
    _save_chat(root, chat)
    return state


def _commit_proposals(root, chat, state, expire_before, live):
    """W12, in commit_step's write: expiry first (P11, 4.4), then the step's proposals as records and cards."""
    chain = state.get('id')
    entries = [entry for entry in state.get('proposals') or [] if isinstance(entry, dict)]
    expires = state.pop('expires_proposals', None)
    suggestion = state.get('open_problem_suggestion')
    offer = (isinstance(suggestion, dict) and not suggestion.get('run') and state.get('status') == 'complete'
             and isinstance(suggestion.get('request'), str) and suggestion['request'].strip())
    if not expires and not entries and not offer:
        return
    records = _ensure_runs(root, chat, live)
    if expires and expire_before is not None:
        expire_proposals(chat, expire_before)
    if offer:
        # The Proof of a famous open problem, offered under the reply that says it is open (4.5): a proposed record
        # with `offer`, no card; the reply item names it.
        made = _make_planned(chat, records, [{
            'event': 'propose', 'offer': 'open_problem', 'exact': False, 'for': None, 'card': None,
            'action': {'mode': 'prove', 'request': suggestion['request'].strip(),
                       'files': [f for f in suggestion.get('files') or [] if isinstance(f, str)],
                       'effort': suggestion.get('effort') if suggestion.get('effort') in ('low', 'medium', 'high')
                       else 'high'},
            'origin': {'by': 'offer', 'chain': chain}}])
        suggestion['run'] = made[0]['id']
        reply = next((item for item in reversed(chat['transcript']) if item.get('role') == 'assistant'
                      and item.get('chain') == chain and not item.get('discarded') and not item.get('tool_calls')), None)
        if reply is not None:
            reply['run'] = made[0]['id']
    fresh = [entry for entry in entries if not entry.get('run') and isinstance(entry.get('action'), dict)]
    if not fresh:
        return
    made = _make_planned(chat, records, [{
        'event': 'propose', 'action': {**entry['action'], **({'reason': entry['reason']} if entry.get('reason') else {})},
        'origin': {'by': 'proposal', 'chain': chain, 'call': entry.get('call')}, 'for': None, 'exact': True,
        'card': {'chain': chain}} for entry in fresh])
    for entry, record in zip(fresh, made):
        entry['run'] = record['id']


def _step_status(chat, state):
    """A step that ended (replied, failed, ran out of budget) while its chain still has runs open or events
    pending leaves the chain `waiting`; the chain ends as `ended_as` once nothing is left (3.6, 3.10)."""
    if state.get('status') in ('complete', 'failed', 'budget_exhausted', 'incomplete', 'waiting') and chain_open(
            chat, {**state, 'status': 'complete'}):
        if state['status'] != 'waiting':
            state['ended_as'] = 'complete' if state['status'] == 'complete' else state['status']
        state['status'] = 'waiting'


def _tagged(messages, tag):
    """Copies of history messages carrying `chain` = tag (none when tag is None)."""
    return [dict(message, chain=tag) if tag is not None else dict(message) for message in messages]


# The note on a request whose reply the user stopped (_record_stopped_request). Measured on 2026-12-20 with a scripted
# first reply and the real model after, in a new conversation: without its second sentence, "Now shorten it to three
# lines." got a new proof in 3 of 3 runs; with it, the Assistant asked what to shorten in 3 of 3, and which proof to
# review in 3 of 3 for "Is the proof you just gave correct?". With an earlier proof in the conversation the note alone
# did not do (proof_routing.STOPPED_REPLY_RULE).
STOPPED_REPLY = ('REPLY STOPPED (from the controller, not from the user): the user stopped the reply to this message '
                 'before it was finished, and that reply was not added to the conversation. A later message that may '
                 'refer to that reply, or to what it was to produce, is unclear even when an earlier reply could fit: '
                 'ask the user what they mean rather than choose for them.')


def _record_stopped_request(chat, state):
    """A chain the user stopped before any of its steps was saved: its message stays in the transcript, where the user
    still sees it, but no history message carries it, so the model would not know it was asked, and a later "it" would
    point at an earlier reply. The message its step was answering (as the step sent it) goes into the history with the
    chain's tag, a note that its reply was stopped, and `reply_stopped` (never sent to a model: orchestrator.LOOP_KEYS),
    from which the routing step gets the rule that goes with it. Nothing is added for a chain already in the history, a
    message not added to the conversation, or one whose card answers go back to the card (_return_answers)."""
    ident = state.get('id')
    history = chat.setdefault('history', [])
    if not ident or any(message.get('chain') == ident for message in history if isinstance(message, dict)):
        return
    items = chat.get('transcript') or []
    index = chain_user_index(chat, ident)
    if (index >= len(items) or items[index].get('chain') != ident or items[index].get('discarded')
            or _answers_returned(chat, ident, items[index])):
        return
    committed = state.get('committed', state.get('history_prefix_count', 0))
    sent = next((message for message in (state.get('messages') or [])[committed:] if isinstance(message, dict)
                 and message.get('role') == 'user' and not message.get('foreign')), None)
    item = items[index]
    if sent is not None and isinstance(sent.get('content'), str):
        message = {key: copy.deepcopy(value) for key, value in sent.items() if key != 'chain'}
    else:
        message = {'role': 'user', 'content': item.get('content') if isinstance(item.get('content'), str) else '',
                   **({'images': copy.deepcopy(item['images'])} if item.get('images') else {})}
    message['content'] = (message['content'] + '\n\n' if message['content'] else '') + STOPPED_REPLY
    message['reply_stopped'] = True
    history.extend(_tagged([message], ident))


@_locked_chat
def commit_review(root, chat_id, result, calls, notices):
    chat = load_chat(root, chat_id)
    calls = [call for call in calls if not call.get('discarded')]
    # Same history record as the terminal's /review.
    chat['history'].extend([{'role': 'user', 'content': 'Critique the preceding answer.'},
                            {'role': 'assistant', 'content': result}])
    item = {'role': 'review', 'content': result, 'time': _now(),
            'thinking': ''.join(call['thinking'] for call in calls),
            'stats': calls[-1]['stats'] if calls else {}}
    chat['transcript'].append(item)
    if notices:
        chat['transcript'].append({'role': 'notice', 'content': '\n'.join(dict.fromkeys(notices)), 'time': item['time']})
    _save_chat(root, chat)


@_locked_chat
def record_discarded(root, chat_id, content, reason, *, files=(), attached_files=(), image_refs=()):
    """Keep an unfinished turn visible without adding it to the model context."""
    chat = load_chat(root, chat_id)
    stamp = _now()
    if content:
        chat['transcript'].append({'role': 'user', 'content': content, 'time': stamp, 'discarded': True,
                                   'files': list(files), 'attached_files': list(attached_files),
                                   'images': [dict(ref) for ref in image_refs]})
        if not chat['title']:
            chat['title'] = one_line(content, 80)
    chat['transcript'].append({'role': 'notice', 'content': 'Not added to the conversation: ' + reason,
                               'time': stamp, 'discarded': True})
    _save_chat(root, chat)


@_locked_chat
def append_items(root, chat_id, items, *, images=None, assistant_state=None, touch=True, review_from=False, expire=False,
                 live=None, events=(), user_fields=None, starts=None, take=(), check=None):
    """Append display items (Default mode messages and route cards); returns the first index. `review_from`: a
    conversation the memory review has never followed is followed from these items on (memory_review). `expire`:
    with a user message, the Python computations still proposed expire (a card is a permission for the message it
    answers, docs/llm-development.md, Security posture); a Proof offered under a reply no longer expires at the next
    message (stage 3, 4.4).
    `events`: (kind, chain, fields) added to the inbox in the same write (W1). `user_fields`:
    (chain id, fields) set on that chain's user item. `starts`: (run id, chain id, settings) of the record the user item
    starts (a start message, W11): the record becomes due for that chain (a proposal is scheduled first, and the
    other proposals expire), `take` events leave the inbox; raises runs.Refused when it is no longer planned.
    `check(chat)`: called on the conversation as this write loaded it, before anything changes; what it raises
    refuses the write (answers to a card of questions: the card must still be the open one, questions.resolved)."""
    chat = load_chat(root, chat_id)
    if check is not None:
        check(chat)
    if starts is not None:
        rid, chain, settings = starts
        records = _ensure_runs(root, chat, live)
        record = records.get(rid)
        if record is None:
            raise NotFound('Unknown run')
        if record.get('state') not in runs.PLANNED:
            raise runs.Refused('not_planned' if record.get('state') not in runs.FINAL else 'final')
        if rid in reserved_starts(chat):
            raise runs.Refused('stale')
        _check_start_settings(record, settings)
        settings = _start_scope(record, settings)
        proposed = record.get('state') == 'proposed'
        if proposed and record['skill'] == 'python_lab':
            raise runs.Refused('dependency', 'Approve this computation on its card.')
        if proposed:
            _apply(chat, rid, 'schedule', {'after': []})
        if chat['runs'][rid].get('reason') != 'due':
            _apply(chat, rid, 'due', {})
        chat['runs'][rid].update(copy.deepcopy(settings))
        chat['runs'][rid]['for'] = chain
        take_events(chat, take)
        chat['inbox'] = [e for e in inbox(chat) if not (e.get('kind') == 'due' and e.get('run') == rid)]
        if proposed:
            expire_proposals(chat, _now(), keep=(rid,))
        _, card = _run_card(chat, rid)
        if card is not None:
            _update_card(card, {'status': 'scheduled'})
        _bump(chat)
    if user_fields is not None:
        index = chain_user_index(chat, user_fields[0])
        if index < len(chat['transcript']) and chat['transcript'][index].get('chain') == user_fields[0]:
            chat['transcript'][index].update(copy.deepcopy(user_fields[1]))
    if images is not None:
        chat['images'] = [dict(ref) for ref in images]
    if assistant_state is not None:
        _set_chain(chat, assistant_state)
    index = len(chat['transcript'])
    chat['transcript'].extend(items)
    for kind, chain, fields in events:
        push_event(chat, kind, chain, **fields)
    if events:
        _bump(chat)
    if any(isinstance(item, dict) and item.get('role') == 'user' for item in items):
        # A new turn begins: what the conversation's controls allow changes. The earlier turns' records are saved now
        # (lazy migration), so that this turn's children are never mistaken for an older turn's paused work.
        _ensure_runs(root, chat, live)
        if expire and starts is None and expire_proposals(chat, None, skills=('python_lab',)):
            _settle_chains(chat)
        _bump(chat)
    if review_from:
        chat.setdefault('memory_review', {'cursor': index})
    if not chat['title']:
        first = next((item['content'] for item in items if item.get('role') == 'user'), '')
        chat['title'] = one_line(first, 80) if first else ''
    _save_chat(root, chat, touch=touch)
    return index


# -- the Proof of a famous open problem, offered under the reply that says it is open --------------------------------

OPEN_PROBLEM_CARD = 'Not started: this is a famous open problem.'


def legacy_proof_offer(item):
    """A card an earlier version added under such a reply, not started yet: it is offered the same way."""
    return (item.get('role') == 'route' and item.get('status') == 'proposed' and item.get('mode') == 'prove'
            and not item.get('orchestrated') and str(item.get('reason') or '').startswith(OPEN_PROBLEM_CARD))


def without_memory_lines(transcript):
    """The transcript without the lines that announce a change of a note: the memory review adds them in the
    background, and an undo marks them, while the conversation itself stays as it was."""
    return [item for item in transcript if not (isinstance(item, dict) and item.get('role') == 'notice'
                                                and isinstance(item.get('memory'), dict) and item['memory'].get('action') != 'read')]


REVIEW_ATTEMPTS = 2  # reviews of one same stretch that failed after spending output, before it is given up
PAUSED = ('interrupted', 'running', 'incomplete')  # a turn that has not ended: it resumes or is set aside


def review_scope(transport, project_id):
    """The destination and notebook a turn belongs to, retained even after its checkpoint is archived."""
    if not isinstance(transport, dict):
        return None
    return hashlib.sha256(json.dumps([transport, project_id], sort_keys=True).encode()).hexdigest()


def _chain_review_scope(state):
    return review_scope(state.get('transport'), (state.get('project_snapshot') or {}).get('id'))


def _review_progress(review, scope):
    """Independent cursors let a new server review its own turns without consuming the old server's backlog.
    The original cursor is the lower bound for all destinations when upgrading an existing conversation."""
    if scope is None:
        return review
    start = review.setdefault('start', review['cursor'])
    return review.setdefault('by_scope', {}).setdefault(scope, {'cursor': start})


def _stretch(chat, transport=None):
    """What the memory review of a conversation has not read yet (claim_memory_review), or None."""
    review = chat.get('memory_review')
    if chat.get('mode') != 'free' or not isinstance(review, dict) or type(review.get('cursor')) is not int:
        return None
    from .conversation import startable
    if startable(chat) is not None or any(
            e.get('kind') in ('message', 'due') and (transport is None or e.get('transport', transport) == transport)
            for e in held_messages(chat)):
        # Delay this destination's cursor until its held requests have been delivered or discarded.
        # A step is about to start (a message, a run's end, Resume all): the loop's next idle moment brings the review
        # back. Runs that work and chains that wait or are paused do not hold it (decision 21, Q7); a live step is
        # the hub's check (Hub._chat_busy).
        return None
    scope = review_scope(transport, chat.get('project_id'))
    cursor, end = _review_progress(review, scope)['cursor'], len(chat['transcript'])
    # An automatic review has no user present to confirm a new destination. Never infer one from a
    # neighbouring message: results of several chains can be interleaved. Unknown old turns stay local.
    origins, sources = {}, {}
    for record in chat.get('turn_records') or ():
        if record.get('turn_id'):
            origins[record['turn_id']] = record.get('review_scope')
            if record.get('review_projects'):
                sources[record['turn_id']] = record['review_projects']
    for state in all_chains(chat):
        origins[state['id']] = _chain_review_scope(state)
        projects_read = memory.read_projects(state)
        if projects_read:
            sources[state['id']] = list(dict.fromkeys(projects_read.values()))
    # A message sent while notes were switched off takes its whole chain with it: its replies (wake-ups included,
    # whenever they come), its cards and its tool results repeat what it said, and the review reads none of them, in
    # the stretch or before it. An item tagged with a chain takes the mark of that chain's message; a card of a run
    # takes the mark of the run's chain; an untagged item (written before chains) the mark of the message before it.
    chain_off, records = {}, run_records(chat)
    private = desktop_private_chains(chat)
    for item in chat['transcript'][:end]:
        if item.get('role') == 'user' and item.get('chain'):
            chain_off[item['chain']] = bool(item.get('notes_off'))
    marked, visible, off = [], [], False
    for item in chat['transcript'][:end]:
        chain = item.get('chain') or (records.get(item.get('run')) or {}).get('for')
        origin = origins.get(chain) if chain else item.get('review_scope')
        visible.append((scope is None or origin == scope) and not _private_item(item, private, records))
        if chain in sources and item.get('run') and not item.get('chain'):
            sources[item['run']] = sources[chain]
        if item.get('role') == 'user' and not item.get('discarded'):
            # A message that started no turn (discarded) leaves the turn around it as it is.
            off = bool(item.get('notes_off'))
            marked.append(off)
            continue
        marked.append(True if item.get('role') == 'route' and item.get('status') == 'scheduled'
                      else chain_off.get(chain, off))
    items = [{**copy.deepcopy(item), **({'notes_off': True} if marked[cursor + index] else {})}
             for index, item in enumerate(chat['transcript'][cursor:end]) if visible[cursor + index]]
    users = [item for item in items if item.get('role') == 'user' and not item.get('discarded')]
    if not users:
        return None
    return {'cursor': cursor, 'end': end, 'scope': scope, 'items': items, 'project_id': chat.get('project_id'),
            'sources': sources,
            'model': users[-1].get('model'), 'reasoning_effort': users[-1].get('reasoning_effort'),
            'earlier': [copy.deepcopy(item) for index, item in enumerate(chat['transcript'][:cursor])
                        if index >= cursor - 2 and visible[index] and not marked[index]],
            'removed': [copy.deepcopy(item) for index, item in enumerate(chat['transcript'])
                        if visible[index] and not marked[index] and item.get('role') == 'notice'
                        and isinstance(item.get('memory'), dict) and item['memory'].get('undone')]}


@_locked_chat
def claim_memory_review(root, chat_id, *, transport=None):
    """What the memory review of an Assistant conversation has not read yet, or None: the transcript items from
    its cursor on, when a message of the user is among them and its turn has ended. Every item of a turn whose
    message was sent with notes off carries `notes_off`. Nothing is written: the hub runs one review per
    conversation at a time, and finish_memory_review moves the cursor."""
    return _stretch(load_chat(root, chat_id), transport)


def pending_memory_reviews(root, *, undoable=lambda change: True, transport=None):
    """The conversations that hold a stretch no review has read (a review that failed, or the application stopped
    before it ran), oldest change first: the hub reads them when it starts. `undoable(change)`: whether the
    text a line's Undo needs is still kept (memory.undoable): in the same pass, the other lines are marked, so that
    they no longer offer it."""
    base = _chats(root)
    if base is None:
        return []
    found = []
    for path in base.iterdir():
        if not path.name.endswith('.json') or not _ID.fullmatch(path.name[:-5]) or path.is_symlink():
            continue
        try:
            chat = load_chat(root, path.name[:-5])
            if _stretch(chat, transport) is not None:
                found.append((path.lstat().st_mtime_ns, path.name[:-5]))
            kept = [change for change in kept_memory_changes(chat['transcript']) if not undoable(change)]
            if kept:
                mark_memory_expired(root, path.name[:-5], [memory_change_key(change) for change in kept])
        except (OSError, ValueError, NotFound):
            continue
    return [chat for _, chat in sorted(found)]


@_locked_chat
def finish_memory_review(root, chat_id, end, usage=None, *, scope=None):
    """Move the review's cursor past what it read (`end`; None: a review stopped on the way, which keeps it), and add
    what it cost, without moving the conversation."""
    chat = load_chat(root, chat_id)
    review = chat.setdefault('memory_review', {'cursor': end if end is not None else len(chat['transcript'])})
    if end is not None:
        progress = _review_progress(review, scope)
        progress['cursor'] = max(progress['cursor'], end)
        progress.pop('failed', None)
        review['cursor'] = max(review['cursor'], end)
    for key, value in (usage or {}).items():
        review.setdefault('usage', {})[key] = review.get('usage', {}).get(key, 0) + value
    _save_chat(root, chat, touch=False)


@_locked_chat
def fail_memory_review(root, chat_id, cursor, end, usage=None, *, counted=True, scope=None):
    """Retire only the prefix that has actually exhausted its attempts.
    A longer retry may include new turns. Its suffix has failed once, even
    though the prefix failed twice. A no-answer failure spends no attempt.
    """
    chat = load_chat(root, chat_id)
    review = chat.get('memory_review')
    if not isinstance(review, dict) or 'cursor' not in review:
        return False
    progress = _review_progress(review, scope)
    if progress['cursor'] != cursor:
        return False
    failed = progress.get('failed') if isinstance(progress.get('failed'), dict) else {}
    # Old checkpoints lack an endpoint. Give them one measured stretch before retiring any text.
    previous = failed.get('end')
    count = (failed.get('count', 0) if type(previous) is int and previous > cursor else 0)
    given_up = counted and count + 1 >= REVIEW_ATTEMPTS
    if given_up:
        retired = min(previous, end)
        progress['cursor'] = retired
        review['cursor'] = max(review['cursor'], retired)
        progress.pop('failed', None)
        if end > retired:
            progress['failed'] = {'count': 1, 'end': end}
    elif counted:
        progress['failed'] = {'count': count + 1, 'end': min(previous, end) if count else end}
    for key, value in (usage or {}).items():
        review.setdefault('usage', {})[key] = review.get('usage', {}).get(key, 0) + value
    _save_chat(root, chat, touch=False)
    return given_up


def _note_change(item):
    """The change of a note a conversation line announces, or None."""
    change = item.get('memory') if isinstance(item, dict) and item.get('role') == 'notice' else None
    return change if isinstance(change, dict) and change.get('action') in ('saved', 'updated', 'deleted') else None


@_locked_chat
def mark_memory_undone(root, chat_id, scope, project, name, revision=None):
    """Mark the conversation's lines of a change the user undid (`revision`: the version it left), or of every change
    of a note the user deleted (None), with when, so that the lines and the memory review know it."""
    chat = load_chat(root, chat_id)
    marked = False
    for item in chat['transcript']:
        change = _note_change(item)
        if (change and change.get('scope') == scope and change.get('project') == project
                and change.get('name') == name and not change.get('undone')
                and (revision is None or (change.get('revision') or '') == revision)):
            change['undone'], change['undone_at'] = True, _now()
            marked = True
    if marked:
        _save_chat(root, chat, touch=False)
    return marked


def kept_memory_changes(transcript, *, before=None, followup=False):
    """The changes of notes in a conversation whose Undo needs a text kept on disk: a note updated (the version it
    replaced) or deleted (its text), not undone, and not yet erased (`expired`).

    `before`: the length of the conversation when the user sent a new message; only the changes they had before
    them when they wrote it. Those are the changes up to their previous message and those of the turn after it,
    whether or not that turn ended with a reply. Two kinds stay for one more message: a line the review added after
    the reply (it appeared while the user may already have been writing), and, for a message queued while that turn
    ran (`followup`), all of that turn's lines, which did not exist when it was written."""
    items = transcript if before is None else transcript[:before]
    last = None if before is None else max((index for index, item in enumerate(items)
                                            if item.get('role') == 'user' and not item.get('discarded')), default=-1)
    found = []
    for index, item in enumerate(items):
        change = _note_change(item)
        if (change and change['action'] != 'saved' and change.get('scope') in ('user', 'project')
                and not change.get('undone') and not change.get('expired')
                and (last is None or index < last or not (followup or change.get('review')))):
            found.append(change)
    return found


def memory_change_key(change):
    """What names one change of a note among a conversation's lines (mark_memory_expired)."""
    return change.get('scope'), change.get('project'), change.get('name'), change.get('revision') or ''


@_locked_chat
def mark_memory_expired(root, chat_id, keys):
    """Mark the lines of the changes `keys` (memory_change_key; a revision None stands for any) whose Undo is no
    longer possible, the kept text being erased or belonging to a later change: they no longer offer it. Any line
    of a change counts, "Saved" included (its Undo fails once the note changed again)."""
    keys = list(keys)
    chat = load_chat(root, chat_id)
    marked = False
    for item in chat['transcript']:
        change = _note_change(item)
        if change and not change.get('undone') and not change.get('expired') and any(
                memory_change_key(change)[:3] == tuple(key[:3]) and key[3] in (None, change.get('revision') or '')
                for key in keys):
            change['expired'] = marked = True
    if marked:
        _save_chat(root, chat, touch=False)
    return marked


@_locked_chat
def start_worker_card(root, chat_id, item, index):
    """Recover the first card if a crash preceded the checkpoint of its transcript index."""
    chat = load_chat(root, chat_id)
    items = chat['transcript']
    if index is not None and (type(index) is not int or not 0 <= index < len(items)):
        raise NotFound('Unknown worker card')
    if index is None:
        index = next((i for i, old in enumerate(items) if old.get('role') == 'route'
                      and old.get('child_id') == item['child_id']), len(items))
    if index == len(items):
        items.append(item)
    else:
        old = items[index]
        if (old.get('role') != 'route' or old.get('child_id', item['child_id']) != item['child_id']
                or (old.get('mode'), old.get('request')) != (item['mode'], item['request'])):
            raise ValueError('Saved worker points to a different card')
        old.update(status='started', task=item['task'], status_time=item['time'], ended_at=None,
                   outcome='', error=None, error_code=None, agent_error=None, native_status=None,
                   child_id=item['child_id'], turn_id=item['turn_id'], batch_id=item['batch_id'],
                   **({'run': item['run']} if item.get('run') else {}))
        old.pop('web_diagnostics', None)
        old.pop('web_sources_only', None)
    _save_chat(root, chat)
    return index, items[index].get('job_id')


@_locked_chat
def update_item(root, chat_id, index, **fields):
    chat = load_chat(root, chat_id)
    if type(index) is not int or not 0 <= index < len(chat['transcript']):
        raise NotFound('Unknown conversation item')
    item = chat['transcript'][index]
    _update_card(item, fields)
    _save_chat(root, chat)
    return chat['transcript'][index]


def _update_card(item, fields):
    """Update a card's fields, with the times of a status change."""
    fields = dict(fields)
    status = fields.get('status')
    if item.get('role') == 'route' and status and status != item.get('status'):
        fields['status_time'] = _now()
        if status == 'started':
            fields.setdefault('started_at', item.get('started_at') or fields['status_time'])
            fields['ended_at'] = None
        elif status in ('done', 'failed', 'stopped', 'paused', 'cancelled', 'dismissed'):
            fields['ended_at'] = fields['status_time']
    item.update(fields)


# -- runs: one record per piece of work of an Assistant conversation (runs.py) --------------------------------------

BOOT = runs.BOOT
# A route card's status word in the conversation text, for a card with a run (conversation_text).
_RUN_CARD_STATUS = {'waiting': 'queued', 'running': 'started', 'pausing': 'started', 'paused': 'paused',
                    'finished': 'done', 'failed': 'failed', 'stopped': 'stopped', 'proposed': 'proposed',
                    'scheduled': 'scheduled', 'cancelled': 'cancelled'}


def run_records(chat):
    """The conversation's run records (saved, or derived without saving for older conversations). Read-only."""
    return runs.run_records(chat)


def _bump(chat):
    chat['state_version'] = (chat.get('state_version') or 0) + 1


def _ensure_runs(root, chat, live=None):
    """Inside a write: save derived records (lazy migration), the outcomes saved by runs whose end the conversation
    does not have yet, and the effective state of every record. `live(chat, record)` says whether something still
    carries a waiting, running or pausing record of this process."""
    changed = False
    if not isinstance(chat.get('runs'), dict):
        derived, links = runs.derive_runs(chat)
        chat['runs'] = derived
        chat['run_seq'] = max(chat.get('run_seq') or 0, len(derived))
        chat['state_version'] = max(1, chat.get('state_version') or 0)
        for index, rid in links.items():
            chat['transcript'][index]['run'] = rid
        changed = bool(derived)
    chat.setdefault('run_seq', len(chat['runs']))
    changed |= _settle_ends(root, chat)
    for rid, record in list(chat['runs'].items()):
        if record.get('state') in runs.ACTIVE:
            seen = runs.effective(record, BOOT, True if live is None else bool(live(chat, record)))
            if seen is not record:
                chat['runs'][rid] = {**seen, 'updated_at': _now(), 'version': int(seen.get('version') or 0) + 1}
                changed = True
    if changed:
        _bump(chat)
    return chat['runs']


def _settle_ends(root, chat):
    """Record the outcomes saved in run files (end_run). A saved outcome is the end of its run, whatever stopped the
    conversation from being told: a failed write, a crash, a restart. Recorded once, since the run is then final."""
    settled = False
    for rid, part, _ in _run_files(root, chat['id']):
        before = chat['runs'].get(rid) or {}
        if part != 'end' or before.get('state') not in (*runs.ACTIVE, 'paused'):
            continue
        try:
            end = _read_run(root, chat['id'], rid, 'end') or {}
            record, _ = _apply(chat, rid, end.get('event'), {'error': end.get('error'), 'result': end.get('result')})
            if record is before:
                continue
            record['result'] = runs.settled_result(record, end.get('value'))
            if isinstance(end.get('usage'), dict):
                record['usage'] = dict(end['usage'])
            event = _wake_event(root, chat, before, record)
        except (OSError, ValueError, runs.Refused) as exc:
            print(f'Run {rid}: its saved outcome could not be read: {exc}', file=sys.stderr, flush=True)
            chat['runs'][rid] = before  # tried again at the next write, which this one does not prevent
            continue
        _, item = _run_card(chat, rid)
        if item is not None and end.get('card'):
            _update_card(item, end['card'])
        if event is not None and end.get('time'):
            event['time'] = end['time']  # An end from before a restart waits for Resume all, like any other.
        settled = True
    if settled:
        _settle_chains(chat)
    return settled


def _run_card(chat, run_id):
    """The card of a run, found by its `run` field from the end (never by index)."""
    for index in range(len(chat['transcript']) - 1, -1, -1):
        item = chat['transcript'][index]
        if isinstance(item, dict) and item.get('role') == 'route' and item.get('run') == run_id:
            return index, item
    return None, None


def _apply(chat, run_id, event, kwargs, expect=None):
    """One transition on a loaded chat. Returns (record, actions); raises runs.Refused, except for a change that
    cannot happen in this state (code `impossible`), which is logged and leaves the record unchanged. `expect`: the
    version a run button saw; another version raises runs.Refused('stale') (never treated as `impossible`)."""
    record = chat['runs'].get(run_id)
    if record is None:
        raise NotFound('Unknown run')
    if expect is not None and int(record.get('version') or 0) != expect:
        raise runs.Refused('stale')
    if event in ('due', 'start') and runs.start_blocked(record, chat['runs']):
        raise runs.Refused('dependency', 'This job is waiting for its prerequisites.')
    try:
        new, actions = runs.transition(record, event, now=_now(), boot=BOOT, **kwargs)
    except runs.Refused as exc:
        if exc.code != 'impossible':
            raise
        print(f'Run {run_id}: refused {event} from {record.get("state")}', file=sys.stderr, flush=True)
        return record, ()
    chat['runs'][run_id] = new
    if event == 'stop' and record.get('reported_blockers'):
        take_events(chat, [e['id'] for e in inbox(chat) if e['kind'] == 'blocker' and e.get('run') == run_id])
    if record.get('state') == 'scheduled' and new.get('state') in runs.FINAL:
        # A button or due event may already have queued a synthetic start. Retire only that
        # run's work in this write. A real user message can share the scheduled run's chain.
        chain = record.get('for')
        pending = inbox(chat)
        if chain and any(e.get('kind') == 'message' and e.get('chain') == chain for e in pending):
            index = chain_user_index(chat, chain)
            item = chat['transcript'][index] if index < len(chat['transcript']) else {}
            if item.get('chain') == chain and item.get('starts') == run_id:
                item['discarded'] = True
                pending = [e for e in pending if not (e.get('kind') == 'message' and e.get('chain') == chain)]
                actions = (*actions, 'withdraw_start')
        chat['inbox'] = [e for e in pending if not (e.get('kind') == 'due' and e.get('run') == run_id)]
    return new, actions


@_locked_chat
def create_run(root, chat_id, fields, *, card=None, repoint=None, live=None, on_id=None, new_card=None, taking=()):
    """Create a run record (state waiting) and, in the same write, point its card at it. Its own files are written first. `card`: (index, fields) of
    the card a Start button started (the index is checked as the start route checks it). `repoint`: the id of an
    earlier run whose card now names this one (a job page started an ended job again). `new_card`: a card item
    appended with `run` (a step's delegation, W2); its index is put on the record's checkpoint. `on_id(run_id)`: called
    before the write, so that the caller marks the run as carried before any other write can read it. `taking`: inbox
    events removed in the same write (the message an investigation run answers, 5.10). Returns (chat, record)."""
    chat = load_chat(root, chat_id)
    records = _ensure_runs(root, chat, live)
    job = (fields.get('job') or {}).get('id')
    if fields.get('kind') == 'page' and job and any(
            (r.get('job') or {}).get('id') == job and r.get('state') not in runs.FINAL for r in records.values()):
        raise runs.Refused('job_has_run', 'This job is already running or paused in its conversation.')
    if card is not None:
        index, card_fields = card
        if type(index) is not int or not 0 <= index < len(chat['transcript']) or chat['transcript'][index].get('role') != 'route':
            raise NotFound('Unknown suggestion')
    sequence = (chat.get('run_seq') or 0) + 1
    rid = f'r{sequence}'
    base = {key: copy.deepcopy(value) for key, value in fields.items() if key in runs.FIELDS
            and key not in ('state', 'reason', 'error', 'stop_requested')}
    base['id'] = rid
    record, _ = runs.transition(base, 'create', reason=fields.get('reason'), now=_now(), boot=BOOT)
    if on_id is not None:
        on_id(rid)
    for part in _RUN_PARTS:  # an id whose first write failed is given again
        if folder := _run_folder(root, chat_id):
            (folder / f'{rid}.{part}.json').unlink(missing_ok=True)
    records[rid] = record
    chat['run_seq'] = sequence
    if card is not None:
        _update_card(chat['transcript'][index], {**card_fields, 'run': rid})
    if new_card is not None:
        chat['transcript'].append({**new_card, 'run': rid})
        if isinstance(record.get('checkpoint'), dict):
            record['checkpoint']['card_index'] = len(chat['transcript']) - 1
            record['checkpoint']['run'] = rid
    if repoint is not None:
        _, item = _run_card(chat, repoint)
        if item is not None:
            item['run'] = rid
    take_events(chat, taking)
    _bump(chat)
    _save_chat(root, chat)
    return chat, record


@_locked_chat
def apply_runs(root, chat_id, changes, *, live=None, touch=False, chains=None, events=(), take=(), items=(),
               hold=False, release=False, discard=(), closing=(), expected_version=None):
    """Several transitions in one write. `changes`: (run id, event, keyword arguments, card fields or None); a run
    may appear more than once (applied in order). Refused changes are skipped. In the same write (Pause all, Resume
    all, Stop all: 7.1): `chains` {chain id: {key: value, or None to remove it}}, `events` (kind, chain, fields) added
    to the inbox, `take` event ids removed, `items` appended to the transcript, `hold`: the messages waiting for
    their turn are held (Pause all; marked `queued`, since no step of theirs has started), `release`: held messages
    are released (True: all of them, Resume all; event ids: those, Stop all on messages held while queued),
    `discard`: chains whose user item is marked not added (Stop all on a held message), `closing`: runs whose whole
    request is stopped, also those that were stopping already: a result still on its way wakes nothing. Returns
    (chat, applied, refused): applied (run id, record, actions), refused (run id, Refused)."""
    chat = load_chat(root, chat_id)
    # Writers such as worker completion do not take the hub's control lock.
    if expected_version is not None and (chat.get('state_version') or 0) != expected_version:
        raise runs.Refused('stale')
    _ensure_runs(root, chat, live)
    applied, refused = [], []
    for run_id in closing:
        chat['runs'][run_id] = {**chat['runs'][run_id], 'request_stopped': True}
    for run_id, event, kwargs, card in changes:
        try:
            before = chat['runs'].get(run_id)
            record, actions = _apply(chat, run_id, event, kwargs or {})
        except (runs.Refused, NotFound) as exc:
            refused.append((run_id, exc))
            continue
        if card:
            _, item = _run_card(chat, run_id)
            if item is not None:
                _update_card(item, card)
        if record is not before:
            _wake_event(root, chat, before, record, event)
            applied.append((run_id, record, actions))
    for ident, fields in (chains or {}).items():
        state = chain_state(chat, ident)
        if state is not None:
            stopping = fields.get('status') == 'stopped' and state.get('status') != 'stopped'
            for key, value in fields.items():
                if value is None:
                    state.pop(key, None)
                else:
                    state[key] = value
            if stopping:
                _record_stopped_request(chat, state)
    for kind, chain, fields in events:
        push_event(chat, kind, chain, **(fields or {}))
    take_events(chat, take)
    if hold:
        for event in inbox(chat):
            if event.get('kind') == 'message' and not event.get('held'):
                event.update(held=True, queued=True)
    if release:
        queued = []
        for event in held_messages(chat):
            if release is True or event.get('id') in release:
                event.pop('held', None)
                if event.pop('queued', None):
                    queued.append(event['id'])
        if queued:
            # A message that was waiting for its turn waits again behind the work it was queued after (the `resume`
            # events of this write): the loop takes the oldest event first.
            chat['inbox'] = sorted(inbox(chat), key=lambda event: event.get('id') in queued)
    for ident in discard:
        index = chain_user_index(chat, ident)
        if chain_state(chat, ident) is None and index < len(chat['transcript']) \
                and chat['transcript'][index].get('chain') == ident:
            chat['transcript'][index]['discarded'] = True
    chat['transcript'].extend(dict(item) for item in items)
    _settle_chains(chat)
    _bump(chat)
    _save_chat(root, chat, touch=touch or bool(items))
    return chat, applied, refused


@_locked_chat
def retire_method(root, chat_id, chain_id, run_id, *, live):
    """Withdraw the selected method and only its unstarted data consumers, in one write.

    A blocker may race with its result. Preserve a result that already arrived,
    but remove the obsolete starts even in that case. No upstream traversal.
    """
    from ..router import input_ids
    chat = load_chat(root, chat_id)
    records = _ensure_runs(root, chat, live)
    chosen = records.get(run_id) or {}
    if (message_pending(chat, chain_id) or chosen.get('for') != chain_id
            or (chosen.get('origin') or {}).get('by') == 'investigation'
            or (chosen.get('state') != 'scheduled' and not chosen.get('reported_blockers'))):
        raise ValueError('Choose this request’s reporting worker or a scheduled method.')
    affected = {run_id}
    while more := {rid for rid, record in records.items()
                   if rid not in affected and record.get('for') == chain_id and record.get('state') == 'scheduled'
                   and (record.get('origin') or {}).get('by') != 'investigation'
                   and affected.intersection(input_ids(record))}:
        affected.update(more)
    applied = []
    for rid in sorted(affected):
        record = records[rid]
        if record.get('state') in runs.FINAL:
            continue
        if record['state'] == 'scheduled':
            saved, actions = _skip_planned(chat, rid)
        elif record['state'] in ('waiting', 'running'):
            saved, actions = _apply(chat, rid, 'stop', {'reason': 'retired'})
        else:
            raise ValueError('The reporting worker is no longer active.')
        applied.append((rid, saved, actions))
    _settle_chains(chat)
    _bump(chat)
    _save_chat(root, chat)
    return applied, {'run': run_id, 'state': records[run_id]['state'],
                     'cancelled_dependents': sorted(affected - {run_id})}


@_locked_chat
def report_blocker(root, chat_id, run_id, report):
    """Notify the owning step once per distinct observation. No result or readiness transition."""
    chat = load_chat(root, chat_id)
    record = (chat.get('runs') or {}).get(run_id) or {}
    origin = record.get('origin') or {}
    if (record.get('state') != 'running' or record.get('stop_requested') or record.get('kind') != 'delegated'
            or record.get('id') != run_id or record.get('for') != origin.get('chain')
            or origin.get('by') != 'step' or not origin.get('chain') or not origin.get('child')):
        return False
    digest = hashlib.sha256(json.dumps(report, sort_keys=True).encode()).hexdigest()
    seen = record.setdefault('reported_blockers', [])
    if digest in seen:
        return False
    seen.append(digest)
    push_event(chat, 'blocker', origin['chain'], run=run_id, report=report)
    _bump(chat)
    _save_chat(root, chat)
    return True


def _wake_event(root, chat, before, record, event=None):
    """W7: the end of a step's delegated run wakes its chain: `run_end` when it finished or failed, `run_paused`
    when it paused after a provider error. Pauses and stops by the user wake nothing (3.8), nor a record reconciled
    with a child its chain already recorded. A worker that ends before its own stop reaches it is reported. Not one
    whose whole request was stopped (Stop all): its result only stays readable. Returns the event."""
    origin = record.get('origin') or {}
    if (record.get('kind') != 'delegated' or origin.get('by') != 'step' or not origin.get('chain')
            or event == 'reconcile'):
        return
    if (before or {}).get('state') == record.get('state') or record.get('request_stopped'):
        return
    if record.get('state') in ('finished', 'failed'):
        if record['skill'] == 'web_research' and runs.evidence_ready(record):
            retry = (run_part(root, chat['id'], record, 'work') or {}).get('web_retry_of')
            if retry:
                _accept_web_retry(chat, origin['chain'], retry, record)
        return push_event(chat, 'run_end', origin['chain'], run=record['id'])
    if record.get('state') == 'paused' and record.get('reason') == 'retryable_error':
        return push_event(chat, 'run_paused', origin['chain'], run=record['id'])


@_locked_chat
def apply_run(root, chat_id, run_id, event, *, card=None, job=None, live=None, usage=None, **kwargs):
    """One transition and its card's fields in one write. Returns (chat, record, actions) or raises runs.Refused.
    `usage`: the run pool's usage, written with its end (W7)."""
    chat = load_chat(root, chat_id)
    _ensure_runs(root, chat, live)
    before = chat['runs'].get(run_id)
    record, actions = _apply(chat, run_id, event, kwargs)
    if isinstance(usage, dict) and record is not before:
        record['usage'] = dict(usage)
    if record is not before:
        _wake_event(root, chat, before, record, event)
        if record.get('state') in runs.FINAL:
            _settle_chains(chat)  # a waiting chain whose last run was stopped closes without a step (3.10)
    if job and record.get('job') is not None:
        record['job'] = {**record['job'], 'id': job}
    if card:
        _, item = _run_card(chat, run_id)
        if item is not None:
            _update_card(item, card)
    if record is not before or card or job:
        _bump(chat)
        _save_chat(root, chat, touch=bool(card))
    return chat, record, actions


@_locked_chat
def end_run(root, chat_id, run_id, event, *, value=None, result=None, card=None, error=None, live=None, usage=None):
    """The executor's end of a run that finished or failed. Its outcome is saved in the run's own file first, whatever
    the state of the conversation. The conversation then records it, now or at its next write (_settle_ends). Under the
    lock, so that a choice made on the state of the runs (chat_writes) still holds when it is written."""
    _write_run(root, chat_id, run_id, 'end', {'event': event, 'value': value, 'result': result, 'error': error,
                                              'card': card, 'usage': usage, 'time': _now()})
    try:
        return settle_runs(root, chat_id, live=live)
    except NotFound:
        _delete_runs(root, chat_id)  # deleted meanwhile
        raise


@_locked_chat
def settle_runs(root, chat_id, *, live=None, expected_version=None):
    """Record the outcomes the conversation does not have yet. Returns the conversation."""
    chat = load_chat(root, chat_id)
    if expected_version is not None and (chat.get('state_version') or 0) != expected_version:
        raise runs.Refused('stale')
    before = chat.get('state_version')
    _ensure_runs(root, chat, live)
    if chat.get('state_version') != before:
        _save_chat(root, chat)
    else:
        _try_sweep_runs(root, chat)  # A late duplicate may have arrived after its first result was consumed.
    return chat


@_locked_chat
def update_run_card(root, chat_id, run_id, fields, *, job=None):
    """Change a run's card (found by its run id) without changing the run's state; `job`: the job id it now owns."""
    chat = load_chat(root, chat_id)
    _ensure_runs(root, chat)
    record = chat['runs'].get(run_id)
    if record is None:
        raise NotFound('Unknown run')
    if job:
        record['job'] = {**(record.get('job') or {'kind': runs.job_kind(record.get('skill'))}), 'id': job}
    _, item = _run_card(chat, run_id)
    if item is not None and fields:
        _update_card(item, fields)
    _save_chat(root, chat)
    return chat


@_locked_chat
def adopt_run_work(root, chat_id, run_id, checkpoint, frozen):
    """A run saved before stage 2 (no checkpoint: its child holds its work) continues as a stage-2 run: the child
    and the frozen view move into its record. Nothing is changed when it already has them."""
    chat = load_chat(root, chat_id)
    _ensure_runs(root, chat)
    record = chat['runs'].get(run_id)
    if record is None:
        raise NotFound('Unknown run')
    if not run_has(root, chat_id, record, 'work'):
        record['checkpoint'] = copy.deepcopy(checkpoint)
    if not run_has(root, chat_id, record, 'start'):
        record['frozen'] = copy.deepcopy(frozen)
    origin = record.get('origin')
    if isinstance(origin, dict) and origin.get('by') == 'step' and not origin.get('chain'):
        # Its end now wakes the chain (W7): the chain is the turn it was started by (same id).
        origin['chain'] = origin.get('turn') or record.get('for')
        origin.setdefault('call', checkpoint.get('call_id'))
    _save_chat(root, chat, touch=False)
    return copy.deepcopy(record)


def save_run_work(root, chat_id, run_id, child):
    """A worker's progress, in its run's own file. False once the run has ended and its file is gone."""
    if _write_run(root, chat_id, run_id, 'work', child, only_existing=True):
        return True
    # A late save can race with removal. Only consult the conversation in this exceptional path, after the file lock.
    try:
        record = (load_chat(root, chat_id).get('runs') or {}).get(run_id)
    except NotFound:
        record = None
    if record and record.get('state') in runs.FINAL:
        return False
    raise ValueError(f'the saved progress of {run_id} is unavailable')


def run_for_child(root, chat_id, child_id):
    """The latest run of a turn's child (saved, or derived for an older conversation), or None. Read-only."""
    chat = load_chat(root, chat_id)
    found = [r for r in run_records(chat).values() if (r.get('origin') or {}).get('child') == child_id]
    return max(found, key=lambda r: int(str(r['id'])[1:] or 0)) if found else None


# -- planned runs: proposals and scheduled work (stage 3) -------------------------------------------------------------

def _rid_number(rid):
    try:
        return int(str(rid)[1:])
    except ValueError:
        return 0


def _accept_web_retry(chat, chain, child, replacement):
    """Rebind only strict inputs of this plan, in the same write as the retry's successful end."""
    records = chat['runs']
    original = next((r for r in records.values() if (r.get('origin') or {}).get('child') == child
                     and r['origin'].get('chain') == chain), None)
    # An incomplete attempt failed; a partial one finished with open questions. Both hold strict dependents.
    ended = (original or {}).get('state'), ((original or {}).get('result') or {}).get('status')
    if (not original or original['skill'] != 'web_research'
            or ended not in (('failed', 'incomplete'), ('finished', 'partial'))
            or original['request'] != replacement['request']):
        return
    old, new = original['id'], replacement['id']
    held = {rid: r for rid, r in records.items() if r.get('plan_id') and r.get('state') == 'scheduled'
            and r.get('reason') == 'prerequisite_failed' and (r.get('origin') or {}).get('chain') == chain}
    for r in held.values():
        if old in (r.get('requires') or ()) and not (r.get('action') or {}).get('execution_grant'):
            for key in ('after', 'requires'):
                r[key] = [new if rid == old else rid for rid in r[key]]
    # A hold can propagate through several later tasks. Normal settling checks all other inputs again.
    changed = {new}
    while changed:
        changed = {rid for rid, r in held.items() if changed.intersection(r['after'])}
        for rid in changed:
            held.pop(rid)
            _apply(chat, rid, 'recheck_inputs', {})


def _skip_planned(chat, rid):
    saved = _apply(chat, rid, 'cancel', {'reason': 'skipped'})
    _, card = _run_card(chat, rid)
    if card is not None:
        _update_card(card, {'status': 'cancelled'})
    chat['inbox'] = [e for e in inbox(chat) if not (e.get('kind') == 'due' and e.get('run') == rid)]
    return saved


def _settle_scheduled(chat):
    """W9, in the caller's write: every scheduled record (not an investigation's) whose predecessors (`after`) have all
    ended becomes due, with a `due` event for its chain (None when it has no open chain: the start-message path); one
    whose predecessor was stopped or cancelled waits for the user (`hold_after`), and so does a writer whose Proof
    ended without a proof its review accepted. Explicit requirements also need a successful result. A paused
    predecessor keeps it waiting. Legacy schedules count a missing id as finished. Repeated until nothing changes."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else None
    if not records:
        return
    changed = True
    while changed:
        changed = False
        for rid in sorted(records, key=_rid_number):
            record = records[rid]
            if record.get('state') != 'scheduled' or (record.get('origin') or {}).get('by') == 'investigation':
                continue
            if runs.condition_false(record, records):
                _skip_planned(chat, rid)
                changed = True
                continue
            if record.get('reason') != 'after':
                continue
            before = [records.get(other) for other in record.get('after') or []]
            states = [(other or {}).get('state', 'finished') for other in before]
            # A blocked predecessor will never finish. Propagate its hold even through order-only edges,
            # without waiting for unrelated work or treating a user-overridable proof hold as final.
            if runs.failed_requirements(record, records):
                _apply(chat, rid, 'hold_after', {'reason': 'prerequisite_failed'})
            elif any(state not in runs.FINAL for state in states) or any(
                    runs.current_work(records.get(other, {})) for other in record.get('wait_only', ())):
                continue
            elif any(other and other['state'] in ('stopped', 'cancelled') and other.get('reason') != 'skipped'
                     and not (other.get('reason') == 'retired' and other['id'] in record.get('order_only', ()))
                     for other in before):
                _apply(chat, rid, 'hold_after', {})
            elif any(not runs.evidence_ready(other, expected)
                     for _, other, expected in runs.proof_inputs(record, records)):
                # The dispatch step separately reopens the job to bind its actual reviewed text.
                _apply(chat, rid, 'hold_after', {'reason': 'proof_not_accepted'})
            else:
                _apply(chat, rid, 'due', {})
                push_event(chat, 'due', _due_chain(chat, records[rid]), run=rid)
            changed = True


def _due_chain(chat, record):
    """The chain a due record wakes: its own when that chain is still open, else None (a start message, 3.3)."""
    state = chain_state(chat, record.get('for'))
    return record.get('for') if state is not None and state.get('status') not in CLOSED_CHAIN else None


def _same_planned(records, origin):
    """A planned record made by the same call (a crash between its write and the tool result's save, 10.2)."""
    key = {k: origin.get(k) for k in ('by', 'chain', 'call', 'task', 'child') if origin.get(k) is not None}
    if len(key) < 2:
        return None
    for record in records.values():
        saved = record.get('origin') or {}
        if any(all(candidate.get(k) == v for k, v in key.items()) for candidate in (saved, saved.get('planned') or {})):
            return record
    return None


def planned_action(record):
    """What a planned record will run: its `action`, or one rebuilt from a record saved without it."""
    action = record.get('action') if isinstance(record.get('action'), dict) else None
    return copy.deepcopy(action) if action else {
        'mode': record.get('skill'), 'request': record.get('request') or '', 'files': list(record.get('files') or []),
        'effort': record.get('effort')}


@_locked_chat
def create_planned(root, chat_id, specs, *, live=None, items=()):
    """W14: planned records and their cards in one write. Each spec: {event: 'propose'|'schedule', action, origin,
    for, after, exact, offer, card (fields, or None for no card)}. A spec whose origin names a call (or a routing task,
    or an investigation child) that already made a record returns that record (nothing is created twice). `items`:
    transcript items appended first. Returns (chat, [records])."""
    chat = load_chat(root, chat_id)
    records = _ensure_runs(root, chat, live)
    chat['transcript'].extend(dict(item) for item in items)
    made = _make_planned(chat, records, specs)
    _settle_chains(chat)
    _bump(chat)
    _save_chat(root, chat)
    return chat, [copy.deepcopy(chat['runs'][r['id']]) for r in made]


def _make_planned(chat, records, specs):
    """In the caller's write: the planned records of `specs` (create_planned) and their cards. Returns the records
    (an existing one for a spec whose call already made it)."""
    made, graph, planned = [], [], {}
    stamp = _now()
    for spec in specs:
        origin = copy.deepcopy(spec.get('origin') or {})
        found = _same_planned(records, origin)
        plan_id = spec.get('plan_id')
        if plan_id and plan_id in planned:
            raise ValueError('Duplicate task in the routing plan.')
        if found is not None:
            if plan_id:
                planned[plan_id] = found['id']
            made.append(found)
            continue
        action = copy.deepcopy(spec['action'])
        mode = action.get('mode') or 'explore'
        sequence = (chat.get('run_seq') or 0) + 1
        rid = f'r{sequence}'
        base = {'id': rid, 'kind': 'delegated', 'skill': mode, 'request': action.get('request') or '',
                'effort': action.get('effort'), 'files': list(action.get('files') or []), 'model': None,
                'origin': origin, 'for': spec.get('for'), 'action': action, 'exact': bool(spec.get('exact')),
                'offer': spec.get('offer'), 'job': {'kind': runs.job_kind(mode), 'id': None}}
        if spec.get('settings'):
            base.update(model=spec['settings']['model'], frozen=copy.deepcopy(spec['settings']['frozen']))
        record, _ = runs.transition(base, spec.get('event') or 'propose', after=spec.get('after'), now=stamp, boot=BOOT)
        if spec.get('files_explicit'):
            record['files_explicit'] = True
        if plan_id:
            planned[plan_id] = rid
            record['plan_id'] = plan_id
            graph.append((spec, record))
        records[rid] = record
        chat['run_seq'] = sequence
        card = spec.get('card')
        if card is not None:
            chat['transcript'].append({'role': 'route', 'status': record['state'], 'mode': mode,
                                       'request': action.get('request') or '', 'files': list(action.get('files') or []),
                                       'effort': action.get('effort'), 'reason': action.get('reason'), 'planned': True,
                                       'time': stamp, **card, 'run': rid})
        made.append(record)
    # Allocate the entire batch before resolving forward references. No event or card is published until the
    # caller commits this write. A replay may reference an already started task without rewriting its record.
    for spec, record in graph:
        lookup = {**(spec.get('plan_runs') or {}), **planned}
        try:
            after = list(spec.get('after') or ()) + [planned[task] for task in spec.get('after_tasks') or ()]
            required = [lookup[task] for task in spec.get('requires') or ()]
            order = [lookup[task] for task in spec.get('order_only', ())]
            outcomes = {lookup[key]: value for key, value in spec.get('proof_outcomes', {}).items()}
        except KeyError as exc:
            raise ValueError('Unknown task in the routing plan.') from exc
        if ((not after and record['state'] != 'proposed') or not set(after) <= records.keys()
                or not set(required) <= set(after)):
            raise ValueError('Invalid prerequisite in the routing plan.')
        if (not set(order) <= set(after) - set(required) or any(
                rid not in required or records[rid]['skill'] != 'prove' or expected not in ('proved', 'refuted', 'either')
                for rid, expected in outcomes.items())):
            raise ValueError('Invalid input conditions in the routing plan.')
        if spec.get('isolate_sources'):
            record['isolate_sources'] = True
        if order:
            record['order_only'] = order
        if outcomes:
            record['proof_outcomes'] = outcomes
        record['after'] = list(dict.fromkeys(after))
        record['requires'] = list(dict.fromkeys(required))
        if spec.get('manuscript'):
            rid = lookup.get(spec['manuscript'])
            if rid not in required or records[rid]['skill'] not in ('writeup', 'summarize'):
                raise ValueError('A manuscript must be a required write-up of this plan.')
            record['manuscript_run'] = rid
        grant = record['action'].get('execution_grant')
        if grant and 'after' in grant:
            if set(record['after']) != {lookup.get(key) for key in grant['after']}:
                raise ValueError('The scheduled calculation prerequisites disagree with its plan.')
            grant['input_runs'] = [key for key in record['after'] if key not in order]
    if graph:
        TopologicalSorter({record['id']: record['after'] for _, record in graph}).prepare()
    # A proposal may be saved after a newer message was admitted. Compare turn identities inside the
    # same write as publication, including after a crash. Starting a saved job is not a new instruction.
    for record in made:
        if record['state'] == 'proposed' and record['skill'] == 'python_lab':
            chain = record['origin'].get('chain')
            latest = next((i.get('chain') for i in reversed(chat['transcript'])
                           if i.get('role') == 'user' and not i.get('starts')), None)
            if chain and latest and chain != latest:
                _expire_proposal(chat, record['id'])
    return made


def reserved_starts(chat):
    """Starts already assigned to a message, from admission through the first checkpoint until dispatch."""
    records = run_records(chat)
    return {i['starts']: i['chain'] for i in chat['transcript']
            if i.get('role') == 'user' and i.get('starts') and i.get('chain') and not i.get('discarded')
            and (records.get(i['starts']) or {}).get('state') == 'scheduled'}


def _start_scope(record, fields):
    """Starting a saved task from another turn cannot relax either turn's source restriction."""
    from ..source_tasks import stricter
    pinned = record.get('frozen') or {}
    frozen = dict(fields.get('frozen') or {})
    scope = stricter(pinned.get('web_restriction'), frozen.get('web_restriction'))
    if scope:
        frozen['web_restriction'] = scope
    if pinned.get('excluded_urls'):
        frozen['excluded_urls'] = list(dict.fromkeys([*pinned['excluded_urls'], *frozen.get('excluded_urls', ())]))
    return {**fields, 'frozen': frozen} if frozen else fields


def _check_start_settings(record, fields):
    pinned = record.get('frozen') or {}
    offered = fields.get('frozen') or {}
    if (any(key in pinned and pinned[key] != offered.get(key) for key in ('transport', 'reasoning_effort'))
            or (record.get('model') and record['model'] != fields.get('model'))):
        raise runs.Refused('settings', 'This job has different saved model settings. Use Run now on its card.')


@_locked_chat
def start_planned(root, chat_id, run_id, fields, card_fields, *, version=None, live=None, on_id=None):
    """W10: a proposed or scheduled record starts as an ordinary delegated run of the step that starts it: `start`,
    with its `model`, `job`, `checkpoint`, `frozen`, `origin` (the former one kept as `planned`), `for` and `brief`
    (the fields given), and its card turned into a working card (`card_fields`, `orchestrated`). Raises runs.Refused
    when it is no longer planned (or `version` differs). Returns (chat, record)."""
    chat = load_chat(root, chat_id)
    _ensure_runs(root, chat, live)
    record = chat['runs'].get(run_id)
    if record is None:
        raise NotFound('Unknown run')
    if record.get('state') not in runs.PLANNED:
        raise runs.Refused('not_planned' if record.get('state') not in runs.FINAL else 'final')
    if record.get('state') == 'proposed' and record['skill'] == 'python_lab':
        raise runs.Refused('dependency', 'Approve this computation on its card.')
    # A tool may have seen the proposal before the user clicked Start. Check again in the dispatch write.
    _check_start_settings(record, fields)
    fields = _start_scope(record, fields)
    owner = reserved_starts(chat).get(run_id)
    if owner and owner != fields.get('for'):
        raise runs.Refused('stale')
    if runs.start_blocked(record, chat['runs']):
        raise runs.Refused('dependency', 'This job is waiting for its prerequisites.')
    if fields.get('request') and fields['request'] != planned_action(record).get('request'):
        # Amended work must not read a source that the plan gave to the original assignment only.
        task_id = record.get('plan_id')
        state = chain_state(chat, (record.get('origin') or {}).get('chain')) or {}
        route = state.get('proof_routing') or {}
        if task_id and (not route or any(task_id in r.get('readers', ()) for r in route.get('source_roles', ()))):
            raise runs.Refused('amendment', 'A saved permission depends on this assignment. '
                               'Use the original request or replace the dependent plan.')
    # A message can arrive after this wake took its events but before this dispatch.
    # Order the same due run behind the message in the same locked write.
    if message_pending(chat, fields.get('for')):
        if (record.get('reason') == 'due'
                and not any(e.get('kind') == 'due' and e.get('run') == run_id for e in inbox(chat))):
            push_event(chat, 'due', _due_chain(chat, record), run=run_id)
            _bump(chat)
            _save_chat(root, chat)
        raise runs.Refused('message_pending')
    if on_id is not None:
        on_id(run_id)
    before = record.get('origin')
    new, _ = _apply(chat, run_id, 'start', {}, expect=version)
    for key, value in fields.items():
        if key in runs.FIELDS and key not in ('state', 'reason', 'error', 'stop_requested', 'version'):
            new[key] = copy.deepcopy(value)
    if isinstance(new.get('origin'), dict) and before and new['origin'] is not before:
        new['origin'].setdefault('planned', copy.deepcopy(before))
    index, item = _run_card(chat, run_id)
    if item is not None:
        _update_card(item, {**card_fields, 'orchestrated': True})
        if isinstance(new.get('checkpoint'), dict):
            new['checkpoint']['card_index'] = index
            new['checkpoint']['run'] = run_id
    # A `due` event still pending for it has nothing left to start.
    chat['inbox'] = [e for e in inbox(chat) if not (e.get('kind') == 'due' and e.get('run') == run_id)]
    _settle_chains(chat)
    _bump(chat)
    _save_chat(root, chat)
    return chat, copy.deepcopy(new)


@_locked_chat
def run_change(root, chat_id, run_id, event, *, version=None, kwargs=None, card=None, events=(), expire=None,
               live=None, fields=None, push_due=False, decided_by=None):
    """W13: a run button's write. The version check (`version`), the transition, record `fields` set after it, the
    card, the events (kind, chain, fields), a `due` event for the record's chain (`push_due`), the expiry of the
    other proposals (`expire`: the run ids to keep), the scheduled runs settled, in one write. Raises runs.Refused
    (`stale` on another version). Returns (chat, record, actions)."""
    chat = load_chat(root, chat_id)
    _ensure_runs(root, chat, live)
    before = chat['runs'].get(run_id)
    if before is None:
        raise NotFound('Unknown run')
    if version is not None and int(before.get('version') or 0) != version:
        raise runs.Refused('stale')
    if decided_by and message_pending(chat, decided_by):
        raise runs.Refused('message_pending')
    if event is not None:
        record, actions = _apply(chat, run_id, event, kwargs or {})
        if record is before:
            raise runs.Refused('impossible')
    else:
        record, actions = before, ()
    if fields and 'frozen' in fields:
        fields = _start_scope(before, fields)
    for key, value in (fields or {}).items():
        if key in runs.FIELDS and key not in ('id', 'state', 'reason', 'version'):
            record[key] = copy.deepcopy(value)
    if card:
        _, item = _run_card(chat, run_id)
        if item is not None:
            _update_card(item, card)
    for kind, chain, extra in events:
        push_event(chat, kind, chain, **(extra or {}))
    if push_due:
        if record.get('reason') != 'due' or runs.start_blocked(record, chat['runs']):
            raise runs.Refused('dependency', 'This job is waiting for its prerequisites.')
        # Run now is an explicit decision about this card. It stands until the user writes again.
        push_event(chat, 'due', _due_chain(chat, record), run=run_id, run_now_at=user_messages(chat))
    if expire is not None:
        expire_proposals(chat, _now(), keep=expire)
    _settle_chains(chat)
    _bump(chat)
    _save_chat(root, chat, touch=bool(card))
    return chat, copy.deepcopy(chat['runs'][run_id]), actions


def user_messages(chat):
    return sum(item.get('role') == 'user' for item in chat['transcript'])


def starting_runs(chat, pending=None):
    """The due records being started: a `due` event of theirs is pending, or the start message of the chain they now
    belong to waits in the inbox (their card shows "Starting…" and offers no Run now). Read-only."""
    pending = inbox(chat) if pending is None else pending
    due = {e.get('run') for e in pending if e.get('kind') == 'due'}
    messages = {e.get('chain') for e in pending if e.get('kind') == 'message'}
    return due | {rid for rid, r in run_records(chat).items() if r.get('state') == 'scheduled'
                  and r.get('reason') == 'due' and r.get('for') in messages}


def run_states(chat, live=None):
    """{run id: state, reason, error, stop_requested} for every run a transcript card names (effective states; never
    the raw records). `live(record)`: whether this process still carries it (default: every record of this process)."""
    records = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    named = {item.get('run') for item in chat['transcript'] if isinstance(item, dict) and item.get('run')}
    states = {}
    seen_all = {rid: runs.effective(record, runs.BOOT, True if live is None else bool(live(record)))
                for rid, record in records.items() if isinstance(record, dict)}
    starting = starting_runs(chat)
    for rid in named:
        record = records.get(rid)
        if not isinstance(record, dict):
            continue
        effective = seen_all[rid]
        seen = runs.summary(effective)
        states[rid] = {key: seen[key] for key in ('state', 'reason', 'error', 'stop_requested', 'version', 'offer',
                                                  'exact')}
        states[rid]['actions'] = runs.actions(effective, seen_all, starting=rid in starting)
        # Show dependencies before the user approves, and keep extra timing waits separate from inputs.
        blocked = seen['state'] == 'proposed' or seen['reason'] == 'prerequisite_failed'
        missing = runs.failed_requirements(effective, seen_all) if blocked else ()
        states[rid]['after'] = [{'id': other, 'skill': (records.get(other) or {}).get('skill'),
                                 **({'missing': True} if other in missing else {}),
                                 'state': (seen_all.get(other) or {}).get('state', 'finished')}
                                for other in seen['after']]
        if seen['state'] == 'scheduled' and seen['reason'] == 'after' and record.get('wait_only'):
            states[rid]['wait_only'] = [{'id': other, 'skill': seen_all[other].get('skill'),
                                         'state': seen_all[other]['state']} for other in record['wait_only']
                                        if runs.current_work(seen_all.get(other, {}))]
        target = seen.get('target')
        if target and seen.get('state') == 'waiting':
            # A run waiting for a file another run writes: the file and that run, for the card's line.
            holder = records.get(target.get('holder')) if target.get('holder') else None
            states[rid]['target'] = {'path': target.get('path'), 'holder': target.get('holder'),
                                     'holder_skill': holder.get('skill') if isinstance(holder, dict) else None}
    return states


def due_runs(chat, chain_id):
    """The records of a chain that are due (`scheduled/due`), in id order. Read-only."""
    return [copy.deepcopy(r) for rid, r in sorted(run_records(chat).items(), key=lambda kv: _rid_number(kv[0]))
            if r.get('for') == chain_id and r.get('state') == 'scheduled' and r.get('reason') == 'due']


def open_offer(chat, before):
    """The newest open-problem offer still proposed and made before `before` (an ISO time), or None. Read-only."""
    found = [r for r in run_records(chat).values() if r.get('state') == 'proposed' and r.get('offer') == 'open_problem'
             and (before is None or str(r.get('created_at') or '') < str(before))]
    return copy.deepcopy(max(found, key=lambda r: _rid_number(r.get('id')))) if found else None


def _expire_proposal(chat, rid):
    _apply(chat, rid, 'cancel', {'reason': 'expired'})
    _, item = _run_card(chat, rid)
    if item is not None:
        _update_card(item, {'status': 'cancelled', 'expired': True})


def expire_proposals(chat, before, keep=(), skills=None):
    """In the caller's write: every proposal made before `before` and not in `keep` (of one of `skills`, when given) is
    cancelled `expired`; its card says so (P11: only on the user's own acts). Returns the expired ids."""
    expired = []
    for rid, record in list(run_records(chat).items()):
        if (record.get('state') != 'proposed' or rid in set(keep or ())
                or (skills is not None and record.get('skill') not in skills)
                or (before is not None and str(record.get('created_at') or '') >= str(before))):
            continue
        _expire_proposal(chat, rid)
        expired.append(rid)
    return expired


@_locked_chat
def bump_state_version(root, chat_id):
    """Count a change of the conversation's live state that no other write records (a turn registered, pausing,
    ended). Returns the chat."""
    chat = load_chat(root, chat_id)
    _bump(chat)
    _save_chat(root, chat, touch=False)
    return chat


def _stop_turn_runs(root, chat, turn_id, live=None):
    """Stop the waiting and paused runs of an investigation closed by Stop and report (its workers and its own run),
    in the caller's write."""
    records = _ensure_runs(root, chat, live)
    for rid, record in list(records.items()):
        if (record.get('kind') in ('delegated', 'investigation') and record.get('for') == turn_id
                and record.get('state') in ('waiting', 'paused', 'scheduled')):
            _apply(chat, rid, 'stop', {})
    _bump(chat)


def find_job_chat(root, job_id):
    """The conversation whose runs own a job, by reading only the chat files whose bytes name it. Rare: a job page
    opened outside its conversation."""
    if not isinstance(job_id, str) or not job_id:
        return None
    # Preserve the old deterministic tie-break if a job is linked from several conversations.
    return min((chat['id'] for chat in chats_naming(root, [job_id])
                if any((r.get('job') or {}).get('id') == job_id for r in run_records(chat).values())), default=None)


def _archive_experiments(chat, previous):
    """Keep a closed chain's sandbox runs on its worker cards, for the research index (_chat_evidence).

    An interrupted worker has no job or answer that would otherwise link them.
    """
    for child in previous.get('children') or []:
        index, runs = child.get('card_index'), child.get('experiment_ids')
        if not runs or type(index) is not int or not 0 <= index < len(chat['transcript']):
            continue
        card = chat['transcript'][index]
        if card.get('role') == 'route' and card.get('child_id') in (None, child.get('id')):
            card['experiment_ids'] = list(dict.fromkeys([*(card.get('experiment_ids') or []), *runs]))


def _turn_usage(budget):
    """A turn's usage: reconciled input, provider-reported output and its time."""
    return {'input_tokens': budget.get('input_tokens', 0), 'output_tokens': budget.get('measured_tokens', 0),
            'seconds': round(budget.get('seconds', 0), 1)}


def _archive_turn_record(chat, previous):
    """Keep each closed chain's routing decision and usage when its checkpoint leaves the conversation, and what a reply
    of the desktop app that is not in the transcript did."""
    routing = previous.get('proof_routing') or {}
    record = {'turn_id': previous['id'], 'status': previous.get('status'), 'review_scope': _chain_review_scope(previous),
              'usage': _turn_usage(assistant_accounting(None, previous, chat.get('transcript', ())))}
    if previous.get('desktop_private') is True:
        record['desktop_private'] = True
        if previous.get('desktop_dialogue'):
            record['desktop_dialogue'] = previous['desktop_dialogue']
    projects_read = memory.read_projects(previous)
    if projects_read:
        record['review_projects'] = list(dict.fromkeys(projects_read.values()))
    if routing.get('status') == 'complete':
        record['routing'] = {key: copy.deepcopy(routing[key]) for key in
                             ('route', 'effort', 'reason', 'question', 'stats', 'policy_version') if key in routing}
        record['routing']['tasks'] = [task.get('mode') for task in [*routing.get('tasks', ()), *routing.get('later', ())]]
    if steps := reply_steps(previous):
        record['steps'] = steps
    chat.setdefault('turn_records', []).append(record)


def usage_total(chat, budget):
    """Usage over every recorded turn of the conversation and the current one, and the memory reviews after them."""
    total = {'input_tokens': 0, 'output_tokens': 0, 'seconds': 0}
    review = chat.get('memory_review') if isinstance(chat.get('memory_review'), dict) else {}
    # Older chains still open and the runs' own pools count too (a run's usage is written at its end).
    older = [_turn_usage(assistant_accounting(None, state, ())) for state in _chain_map(chat).values()
             if isinstance(state, dict)]
    ran = [record['usage'] for record in run_records(chat).values() if isinstance(record.get('usage'), dict)]
    for usage in ([record.get('usage') or {} for record in chat.get('turn_records', [])] + [_turn_usage(budget)]
                  + older + ran + [review.get('usage') if isinstance(review.get('usage'), dict) else {}]):
        for key in total:
            value = usage.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                total[key] += value
    total['seconds'] = round(total['seconds'], 1)
    return total


@_locked_chat
def save_assistant(root, chat_id, state, *, taking=(), ending=False):
    """Checkpoint the parent and its child identities in the same atomic chat file. `taking`: the inbox events
    this step took, removed by this write (W3). `ending`: the step ends with this write (its status is mapped as in
    commit_step)."""
    chat = load_chat(root, chat_id)
    if taking:
        # A first checkpoint can also end the step. It must not wait on its own message.
        take_events(chat, taking)
        _bump(chat)
    if ending:
        state = copy.deepcopy(state)
        _step_status(chat, state)
    _set_chain(chat, state)
    _save_chat(root, chat)


@_locked_chat
def drop_message(root, chat_id, chain_id, event_ids, reason=None):
    """A message whose first step could not start (or stopped before saving anything): its events leave the
    inbox, its user item is kept but marked not added, with the notice saying why. One write."""
    chat = load_chat(root, chat_id)
    take_events(chat, event_ids)
    if chain_state(chat, chain_id) is None:
        index = chain_user_index(chat, chain_id)
        if index < len(chat['transcript']) and chat['transcript'][index].get('chain') == chain_id:
            chat['transcript'][index]['discarded'] = True
        if reason:
            chat['transcript'].append({'role': 'notice', 'content': 'Not added to the conversation: ' + reason,
                                       'time': _now(), 'discarded': True, 'chain': chain_id})
    _bump(chat)
    _save_chat(root, chat)
    return chat


def _answers_returned(chat, chain_id, item):
    """Whether a stopped or failed chain gives its message's card answers back: it committed nothing and started no
    work."""
    return bool(item.get('chain') == chain_id and item.get('answers') and not item.get('discarded')
                and not any(message.get('chain') == chain_id for message in chat.get('history') or [])
                and not any(record.get('for') == chain_id for record in run_records(chat).values()))


def _return_answers(chat, chain_id):
    """Return a stopped or failed chain's answers to the card if the chain committed nothing and started no work.
    As in drop_message, the message stays in the private transcript as a discarded draft, out of shared pages."""
    index = chain_user_index(chat, chain_id)
    item = chat['transcript'][index] if index < len(chat['transcript']) else {}
    if _answers_returned(chat, chain_id, item):
        item['discarded'] = True


@_locked_chat
def hold_events(root, chat_id, chain_id, drop_ids, keep_ids):
    """A step of an existing chain ended before it took its events: `drop_ids` leave the inbox, the run events
    `keep_ids` stay and the chain is held (Resume all continues it), so that a result is never lost and a step that
    cannot start is not started again by itself. One write."""
    chat = load_chat(root, chat_id)
    take_events(chat, drop_ids)
    state = chain_state(chat, chain_id)
    if keep_ids and state is not None and not state.get('held'):
        state['held'] = True
    _bump(chat)
    _save_chat(root, chat)
    return chat


@_locked_chat
def hold_message(root, chat_id, chain_id, event_ids, notice=None, *, taking=(), destination=None):
    """A message whose first step was paused before it saved anything (Pause all in the first seconds of its reply),
    or a chain whose step cannot run on the current model endpoint: its events stay in the inbox, marked `held`, so
    that the loop does not start them again by itself; Resume all releases them (as a reply paused later continues).
    `notice`: a transcript line saying so, tagged with the chain, not repeated when it is the chain's last line.
    `taking`: events removed in the same write. One write."""
    chat = load_chat(root, chat_id)
    ids = set(event_ids or ())
    for event in inbox(chat):
        if event.get('id') in ids:
            event['held'] = True
            # Its step has started, so it no longer waits for its turn (`queued`, Pause all): Stop all discards it.
            event.pop('queued', None)
            if destination is not None:
                # Resume releases the event before the loop rechecks its endpoint. Keep it out of other
                # requests throughout that window, until the first checkpoint consumes the event.
                event.update(transport=destination, awaiting_endpoint=True)
    if taking:
        take_events(chat, taking)
    last = next((item for item in reversed(chat['transcript']) if item.get('chain') == chain_id), None)
    if notice and not (last and last.get('role') == 'notice' and last.get('content') == notice):
        chat['transcript'].append({'role': 'notice', 'content': notice, 'time': _now(), 'chain': chain_id,
                                   **({'endpoint_notice': True} if destination is not None else {})})
    _bump(chat)
    _save_chat(root, chat)
    return chat


def held_messages(chat):
    """The events of messages held by a pause: before their first step saved anything (hold_message), or while they
    waited for their turn (Pause all, marked `queued`)."""
    return [event for event in inbox(chat) if event.get('held')]


@_locked_chat
def resume_chain(root, chat_id, chain_id):
    """Resume all for one chain: it is no longer held and a `resume` event starts its step. One write."""
    chat = load_chat(root, chat_id)
    state = chain_state(chat, chain_id)
    if state is not None:
        state.pop('held', None)
    push_event(chat, 'resume', chain_id)
    _bump(chat)
    _save_chat(root, chat, touch=False)
    return chat


# -- chains: one user message and the steps that answer it ----------------------------------------------------------

# A chain whose status is one of these has ended; `set_aside` is read from conversations saved before stage 2.
CLOSED_CHAIN = ('complete', 'failed', 'budget_exhausted', 'stopped', 'set_aside')


def _chain_map(chat):
    return chat['chains'] if isinstance(chat.get('chains'), dict) else {}


def inbox(chat):
    """The events no step has taken yet (2.5 of the stage-2 specification)."""
    return [event for event in chat.get('inbox') or [] if isinstance(event, dict)]


def next_message(chat, chain, *, waiting=()):
    """The next dispatchable message. It takes precedence over current work."""
    owner = next((e.get('chain') for e in inbox(chat) if e.get('kind') == 'message' and not e.get('held')
                  and e.get('chain') != chain and e.get('chain') not in waiting), None)
    return owner and next((i for i in chat['transcript'] if i.get('role') == 'user' and i.get('chain') == owner),
                          {'chain': owner})


def message_pending(chat, chain, *, waiting=()):
    return bool(next_message(chat, chain, waiting=waiting))


def later_restriction(chat, chain, limit=None):
    """The web limit of a request, `limit`, after the newer messages that change it for the work under way or from now on."""
    from ..source_tasks import stricter
    for item in chat['transcript'][chain_user_index(chat, chain) + 1:]:
        if item.get('role') == 'user' and not item.get('discarded'):
            limit = (None if item.get('web_scope') == 'release' else stricter(limit, item.get('web_restriction'))
                     if item.get('web_scope') in ('standing', 'current_work') else limit)
    return limit


def _task_of(state):
    from ..orchestrator import planned_runs
    return {run: task for task, run in planned_runs(state).items() if task}


def current_plan(chat, state):
    """The plan of a request after the newer messages that change its web limit or add a condition to one of its files. Each
    message counts once, so that the user can change a condition again (Orchestrator._change_file_plan)."""
    from ..proof_routing import add_condition, means_change
    plan = copy.deepcopy(state.get('proof_routing') or {})
    if not plan:
        return plan
    if (limit := later_restriction(chat, state['id'], plan.get('web_restriction'))) != plan.get('web_restriction'):
        plan['web_restriction'] = limit or 'none'
    ids, saved_as = _task_of(state), {asked: path for path, asked in state.get('saved_as', {}).items()}
    for item in chat['transcript'][chain_user_index(chat, state['id']) + 1:]:
        if not item.get('current_files') or item.get('discarded') or item['chain'] in plan.get('heard', ()):
            continue
        for said in item['current_files']:
            said = dict(said, file=saved_as.get(said.get('file'), said.get('file')))
            rows = [r for r in (*(plan.get('deliverables') or ()), *plan.get('next_changes', ())) if r.get('kind') != 'reply']
            # A name that the plan no longer has was merged into another change. The condition then holds them all.
            for row in [r for r in rows if means_change(r, said)] or [r for r in rows if means_change(r, dict(said, change=None))]:
                add_condition(row, said, ids, plan.get('changed', ()))
        plan.setdefault('heard', []).append(item['chain'])
    return plan


def being_answered(chat, child, step):
    """Whether the user wrote something after this writer started and has no full reply yet. `step`: the request answered now."""
    newer = {item.get('chain') for item in chat['transcript'][(child.get('card_index') or 0) + 1:]
             if item.get('role') == 'user' and not item.get('discarded')} - {None, child.get('turn_id')}
    return step in newer or any(e.get('kind') == 'message' and not e.get('held') and e.get('chain') in newer for e in inbox(chat))


def newer_condition(chat, child):
    """The file of a writer that a newer message made wait for a verdict that no reviewed proof has. Its text was asked for
    before that message, so the check comes when it is saved."""
    from ..proof_routing import PROOF_INPUTS, verdict_edges
    from .runs import evidence_ready
    state, action = chain_state(chat, child.get('turn_id')), child.get('action') or {}
    names = {action.get('output_name'), action.get('target'), child.get('save_as')} - {None, ''}
    said = {d['file'] for item in chat['transcript'][(child.get('card_index') or 0) + 1:] if item.get('role') == 'user'
            and not item.get('discarded') for d in item.get('current_files') or () if verdict_edges(d.get('inputs'))}
    if not state or not names & said:
        return None
    plan, runs = current_plan(chat, state), chat.get('runs') or {}
    mine = {task: run for run, task in _task_of(state).items()}
    for row in plan.get('deliverables') or ():
        for edge in verdict_edges(row.get('inputs')) if row.get('file') in names else ():
            proofs = [runs.get(mine.get(edge['task'], edge['task']))] if edge['task'] else runs.values()
            if not any(r and r.get('skill') == 'prove' and evidence_ready(r, PROOF_INPUTS[edge['if_partial']]) for r in proofs):
                return row['file']
    return None


def push_event(chat, kind, chain, **fields):
    """Add an event to the inbox in the caller's write; returns it."""
    chat['inbox_seq'] = int(chat.get('inbox_seq') or 0) + 1
    event = {'id': f"e{chat['inbox_seq']}", 'kind': kind, 'chain': chain, **fields, 'time': _now()}
    chat['inbox'] = [*inbox(chat), event]
    return event


def take_events(chat, ids):
    """Remove the events a step took (W3), in the caller's write."""
    ids = set(ids or ())
    if ids and any(event.get('id') in ids for event in inbox(chat)):
        chat['inbox'] = [event for event in inbox(chat) if event.get('id') not in ids]


def chain_state(chat, chain_id):
    """The saved state of a chain, wherever it lives (`assistant_state` holds the newest), or None."""
    if not chain_id:
        return None
    state = chat.get('assistant_state') or {}
    if state.get('id') == chain_id:
        return state
    found = _chain_map(chat).get(chain_id)
    return found if isinstance(found, dict) else None


def chain_open(chat, state):
    """Whether a chain is still open: not closed, or a run it delegated has not ended, or an event of it waits."""
    if not isinstance(state, dict) or not state.get('id'):
        return False
    if state.get('status') not in CLOSED_CHAIN:
        return True
    ident = state['id']
    if any(event.get('chain') == ident for event in inbox(chat)):
        return True
    return any(record.get('for') == ident and record.get('kind') in ('delegated', 'investigation')
               and record.get('state') not in runs.FINAL and record.get('reason') != 'prerequisite_failed'
               for record in run_records(chat).values())


def open_chains(chat):
    """The open chains, newest first (`assistant_state` first when it is open)."""
    states = [chat.get('assistant_state') or {}, *reversed(list(_chain_map(chat).values()))]
    return [state for state in states if chain_open(chat, state)]


def all_chains(chat):
    """`assistant_state` (open or not) and the older open chains, newest first: what lanes and usage read."""
    state = chat.get('assistant_state') or {}
    return [*([state] if state.get('id') else []),
            *[found for found in reversed(list(_chain_map(chat).values())) if isinstance(found, dict)]]


def investigation_run(chat, chain_id):
    """The investigation run of a chain that has not ended (5.10), or None."""
    if not chain_id:
        return None
    found = [record for record in run_records(chat).values() if record.get('kind') == 'investigation'
             and record.get('for') == chain_id and record.get('state') not in runs.FINAL]
    return found[-1] if found else None


def investigation_chain(chat):
    """The open chain whose state carries an investigation, or None."""
    return next((state for state in open_chains(chat) if state.get('investigation')), None)


def chain_user_index(chat, chain_id, hint=None):
    """Transcript index of a chain's user item, found by `chain` from the end (`hint` is checked, never trusted).
    A chain saved before stage 2 has untagged items: its user item is the last user message, as before."""
    items = chat.get('transcript') or []
    if chain_id:
        state = chain_state(chat, chain_id) or {}
        hint = state.get('user_index_hint') if hint is None else hint
        if type(hint) is int and 0 <= hint < len(items) and items[hint].get('chain') == chain_id \
                and items[hint].get('role') == 'user':
            return hint
        for index in range(len(items) - 1, -1, -1):
            if items[index].get('role') == 'user' and items[index].get('chain') == chain_id:
                return index
    return next((i for i in range(len(items) - 1, -1, -1) if items[i].get('role') == 'user'), len(items))


def turn_material(chat, user_at):
    """Read-only sources for the request at user_at, which the caller supplies separately.

    Later requests are already saved. Their replies may even have finished if this request
    was held. Keep results from earlier work and this chain, even if they arrived after
    the request. Use the original chat for writes and transcript indices.
    """
    items = chat['transcript']
    held = {e['chain'] for e in inbox(chat) if e.get('kind') == 'message'
            and (e.get('held') or e.get('awaiting_endpoint'))}
    pending = [item for index, item in enumerate(items) if item.get('role') == 'user'
               and (index > user_at or item.get('chain') in held or item.get('discarded'))]
    excluded = {item['chain'] for item in pending if item.get('chain')}
    hidden_starts = {item['starts'] for item in pending if item.get('starts')}
    # A proposal can precede this question but be started in place by a later message.
    transcript = [item for index, item in enumerate(items)
                  if (item.get('role') != 'user' or (index < user_at and not item.get('discarded')))
                  and item.get('chain') not in excluded and item.get('turn_id') not in excluded
                  and item.get('run') not in hidden_starts]
    private = desktop_private_chains(chat)
    if private:
        # Retain standing web limits and the turn boundary. In particular a request to
        # convert the previous reply must not silently select a different, earlier one.
        records = chat.get('runs') or {}
        filtered = []
        for item in transcript:
            if not _private_item(item, private, records):
                filtered.append(item)
            elif item.get('role') == 'user':
                filtered.append({'role': 'user', 'content': '[Private desktop inspection]',
                                 'chain': item.get('chain'), 'web_scope': item.get('web_scope'),
                                 'web_restriction': item.get('web_restriction')})
        transcript = filtered
        excluded.update(private)
        pending.extend(item for item in items if item.get('role') == 'user' and item.get('chain') in private)
    view = {**chat, 'transcript': transcript}
    if excluded:
        view['history'] = [m for m in chat.get('history', []) if m.get('chain') not in excluded]
        # chat_images also includes every visible user item's own references, including reused images.
        hidden = {ref['sha256'] for item in pending for ref in item.get('images', [])}
        view['images'] = [ref for ref in chat.get('images', []) if ref['sha256'] not in hidden]
    return view


def foreign_messages(chat, chain_id, seen):
    """What other chains (and card answers) added to the history since a chain last looked, reduced to text (3.5):
    user messages, and assistant messages that have text, each marked `foreign` with its tag. Tool transactions
    of other chains are left out: they must not count as this chain's tool results."""
    history = chat.get('history') or []
    private = desktop_private_chains(chat)
    seen = seen if type(seen) is int and 0 <= seen <= len(history) else len(history)
    found = []
    for message in history[seen:]:
        tag = message.get('chain')
        if tag == chain_id or tag in private or not isinstance(message, dict):
            continue
        content = message.get('content') if isinstance(message.get('content'), str) else ''
        if message.get('role') == 'user':
            found.append({'role': 'user', 'content': content, 'foreign': tag or 'earlier',
                          **({'card_context': message['card_context']} if message.get('card_context') else {}),
                          **({'images': copy.deepcopy(message['images'])} if message.get('images') else {})})
        elif message.get('role') == 'assistant' and content.strip():
            found.append({'role': 'assistant', 'content': content, 'foreign': tag or 'earlier'})
    return found


def child_view(chat, child, work=None):
    """A chain's child merged with its worker's saved progress while the run is open (the stub keeps the transaction
    state). `work(record)`: the progress in the run's own file."""
    if not isinstance(child, dict):
        return child
    records = run_records(chat)
    record = records.get(child.get('run')) if child.get('run') else None
    if record is None:
        record = next((r for r in reversed(list(records.values()))
                       if (r.get('origin') or {}).get('child') == child.get('id')), None)
    checkpoint = ((record or {}).get('checkpoint') or (record or {}).get('agent_view')
                  or (work(record) if work is not None and (record or {}).get('state') in (*runs.ACTIVE, 'paused') else None))
    if not isinstance(checkpoint, dict):
        # Even without a readable checkpoint, keep the child on its own card.
        if record and record.get('id') and child.get('card_index') is None:
            index, _ = _run_card(chat, record['id'])
            if index is not None:
                return {**child, 'card_index': index}
        return child
    # The stub's transaction state wins; the worker's own fields (job id, card index, progress…) are newer in the
    # checkpoint.
    return {**child, **checkpoint, **{key: child[key] for key in ('id', 'status', 'action', 'batch_id', 'turn_id', 'run')
                                      if key in child}}


def _archive_chain(chat, previous):
    """A chain leaves the conversation file: keep its sandbox runs, its routing and usage, and its lanes."""
    _archive_experiments(chat, previous)
    _archive_turn_record(chat, previous)
    agent_views.archive_turn(chat, previous)


def plan_annotations(state):
    """Fields saved on the user message, including in the fingerprint for a waiting Desktop command."""
    plan = (state or {}).get('proof_routing') or {}
    scope = plan.get('web_scope')
    return {**({'web_scope': scope, 'web_restriction': plan.get('web_restriction')}
               if scope in ('standing', 'release', 'current_work') else {}),
            **({'current_files': copy.deepcopy(plan['current_files'])} if plan.get('current_files') else {})}


def _set_chain(chat, state):
    """Save a chain's state. The newest chain lives in `assistant_state`; when a new chain's first state is saved,
    the previous one moves to `chains` if it is still open, otherwise it is archived (2.2). A run's files are kept
    only until the chain records its child complete: this write records it (W4), and removes them (_sweep_runs)."""
    previous = chat.get('assistant_state') or {}
    ident = (state or {}).get('id')
    # Keep persistent scope changes on the owning request when a completed chain is archived.
    said = plan_annotations(state)
    if ident and said:
        index = chain_user_index(chat, ident)
        if index < len(chat.get('transcript', ())) and chat['transcript'][index].get('chain') == ident:
            chat['transcript'][index].update(said)
    chains = _chain_map(chat)
    saved = chain_state(chat, ident)
    if saved and saved.get('desktop_private') is True:
        state['desktop_private'] = True
    if isinstance(state, dict) and isinstance(saved, dict) and saved.get('held') and 'held' not in state:
        state['held'] = True  # `held` is written by Pause all and cleared by Resume all, never by a step's checkpoint
    if ident and ident in chains:
        chains[ident] = state  # an older chain still open
    else:
        if ident and previous.get('id') != ident and chat.get('history'):
            # A new reply takes over the request that had not started (its own state keeps it). No later one may start it again.
            for key in [key for key in chat['history'][-1] if key.startswith('unstarted_')]:
                del chat['history'][-1][key]
        if previous.get('id') and previous['id'] != ident:
            chat.setdefault('chains', {})[previous['id']] = previous  # archived at save if already closed
        chat['assistant_state'] = state
    if (previous.get('id'), previous.get('status')) != (ident, (state or {}).get('status')):
        _bump(chat)
    _settle_chains(chat)


def _settle_chains(chat):
    """Close waiting chains with no open run or pending event as complete, failed, out of budget or stopped.
    A closed chain in `chains` is archived when the chat is saved (_archive_closed). Scheduled runs whose
    predecessors have ended become due first, in the same write (W9, `_settle_scheduled`)."""
    _settle_scheduled(chat)
    chains = _chain_map(chat)
    for state in [chat.get('assistant_state') or {}, *list(chains.values())]:
        if not isinstance(state, dict):
            continue
        if state.get('status') == 'waiting' and not chain_open(chat, {**state, 'status': 'complete'}):
            ended = state.pop('ended_as', None)
            state['status'] = ('complete' if state.get('replied') or state.get('answer') else
                               ended if ended in ('failed', 'budget_exhausted') else 'stopped')
            _bump(chat)
        # Stops and terminal step failures settle here. A pause can still resume.
        if (state.get('id') and state.get('status') in ('stopped', 'failed', 'budget_exhausted')
                and not state.get('desktop_submission_started')):
            _return_answers(chat, state['id'])


def _archive_closed(chat):
    """W6: after the worker lanes have been restored, archive the older chains that ended."""
    chains = _chain_map(chat)
    for ident, state in list(chains.items()):
        if not chain_open(chat, state):
            del chains[ident]
            _archive_chain(chat, state)
            _bump(chat)


def _mirror_plan(root, chat, state):
    """An investigation's plan as records (5.4 of the stage-3 specification), in the write that saves its state: a
    started plan's pending tasks that have no record yet become scheduled records (origin investigation, `after` the
    records of their `after` tasks, no card; the settling rule ignores them, the investigation starts them); a task
    the plan skipped cancels its record (`skipped`); when the investigation has ended, its records still scheduled
    stop. Stop and report stops them first (`_stop_turn_runs`)."""
    inv = state.get('investigation') or {}
    chain = state.get('id')
    tasks = (inv.get('plan') or {}).get('tasks') or []
    slots = inv.get('tasks') or {}
    if not chain or not inv.get('approved') or not tasks:
        return
    records = _ensure_runs(root, chat, None)
    by_child = {(r.get('origin') or {}).get('child'): rid for rid, r in records.items()
                if (r.get('origin') or {}).get('child')}
    carrier = (investigation_run(chat, chain) or {}).get('id')
    specs, made_for = [], []
    for task in tasks:
        slot = slots.get(task.get('id')) or {}
        child = slot.get('child_id')
        if not child or child in by_child or slot.get('status') != 'pending':
            continue
        specs.append({'event': 'schedule', 'for': chain, 'card': None,
                      'action': {'mode': task.get('mode'), 'request': task.get('objective') or '',
                                 'effort': task.get('effort'), 'files': list(state.get('files') or [])},
                      'origin': {'by': 'investigation', 'turn': chain, 'child': child, 'carrier': carrier}})
        made_for.append(task)
    changed = False
    if specs:
        made = _make_planned(chat, records, specs)
        by_child.update({record['origin']['child']: record['id'] for record in made})
        for task, record in zip(made_for, made):
            record['after'] = [by_child[slots[key]['child_id']] for key in task.get('after') or []
                               if (slots.get(key) or {}).get('child_id') in by_child]
        changed = True
    ended = state.get('status') == 'complete'
    child_slot = {slot.get('child_id'): slot for slot in slots.values() if slot.get('child_id')}
    for rid, record in list(records.items()):
        origin = record.get('origin') or {}
        if record.get('state') != 'scheduled' or origin.get('by') != 'investigation' or origin.get('turn') != chain:
            continue
        if (child_slot.get(origin.get('child')) or {}).get('status') == 'skipped':
            _apply(chat, rid, 'cancel', {'reason': 'skipped'})
            changed = True
        elif ended:
            _apply(chat, rid, 'stop', {})
            changed = True
    if changed:
        _bump(chat)


@_locked_chat
def checkpoint_investigation(root, chat_id, state, *, stop_runs=None, taking=()):
    """Commit the final report and checkpoint together, including after a crash or a repeated stop. `stop_runs`:
    (turn id, reason) when the investigation closes for good: its waiting and paused runs stop in the same write."""
    chat = load_chat(root, chat_id)
    _set_chain(chat, state)
    take_events(chat, taking)
    if stop_runs is not None:
        _stop_turn_runs(root, chat, stop_runs[0])
    _mirror_plan(root, chat, state)
    inv = state['investigation']
    record_id = inv['id']
    ident = 'clarification_id' if inv['phase'] == 'clarification' else 'investigation_id'
    if state.get('status') == 'complete' and not any(
            record_id in (item.get('investigation_id'), item.get('clarification_id')) for item in chat['transcript']):
        answer = {'role': 'assistant', 'content': state['answer']}
        prefix = state.get('history_prefix_count', len(state.get('history', ())))
        user = next((item for item in state.get('messages', [])[prefix:] if item['role'] == 'user'),
                    {'role': 'user', 'content': state['query']})
        chat['history'].extend(_tagged([user, answer], state.get('id')))
        chat['transcript'].append({**answer, 'mode': 'free', ident: record_id, 'time': _now(), 'chain': state.get('id'),
                                   'synthesis': inv.get('synthesis', ''), 'synthesis_steps': inv.get('synthesis_steps', [])})
        if not chat['title']:
            chat['title'] = one_line(state['query'], 80)
    _save_chat(root, chat)


def assistant_accounting(root, state, transcript=()):
    """Recover only independently identifiable usage for turns saved before measured totals existed."""
    budget = dict(state.get('budget') or {})
    if not budget or 'measured_tokens' in budget:
        return budget
    rejected = {entry['main_call']: reported_output(entry) for entry in state.get('rejected_tool_calls', [])}
    last = 0 if state.get('main_calls') in rejected else reported_output(state.get('last_call') or {})
    # A completed turn also committed its accepted main calls to the chat.
    # The last-call checkpoint may duplicate one of them. Rejected tool batches
    # have separate audit entries and were excluded from the committed turn.
    committed = 0
    if state.get('status') == 'complete':
        for item in reversed(transcript):
            if item.get('role') == 'user':
                if item.get('content') != state.get('query'):
                    committed = 0
                break
            if item.get('role') == 'assistant' and item.get('mode') == 'free' and not item.get('discarded'):
                committed += reported_output(item)
        else:
            committed = 0
    # The typed routing call is separately budgeted, outside the main-call ordinal.
    measured = max(last, committed) + sum(rejected.values()) + reported_output(state.get('proof_routing') or {})
    seen = set()
    for child in state.get('children', []) if root is not None else []:
        job = child.get('job_id')
        if not isinstance(job, str) or not _ID.fullmatch(job) or job in seen:
            continue
        seen.add(job)
        try:
            proof = (child.get('action') or {}).get('mode') == 'prove'
            directory = _proof_directory(root, job) if proof else _job_directory(root, job)

            def read_usage():
                journal = ProofStore.load(root, job).state if proof else research_state(root, job, verify=False)
                return journal['tokens_charged'], sum(map(reported_output, journal['calls']))

            charged, reported = _cached(directory / 'state.json', read_usage, 'assistant-accounting')
        except (OSError, ValueError, KeyError, NotFound):
            continue
        # A later turn can reopen a job. Do not attribute another turn's calls
        # to this one when the job no longer matches its saved worker charge.
        if charged == (child.get('usage') or {}).get('tokens'):
            measured += reported
    budget['measured_tokens'] = min(measured, max(0, budget.get('tokens', 0) - budget.get('reserved_tokens', 0)))
    return budget


def _agent_receipts(root, chat, lanes):
    """Fill available timing and counts of older workers from their immutable native identity."""
    for lane in lanes:
        if lane['ended_at'] is not None or lane['status'] not in ('finished', 'failed', 'stopped'):
            continue
        try:
            job_id = lane.get('job_id')
            answer_id = lane.get('answer_id')
            if answer_id:
                from ..workers import _answer_path
                path = _answer_path(root, chat['id'], answer_id)
                def load():
                    data = json.loads(_read(path))
                    if (data.get('id'), data.get('chat_id'), data.get('mode')) != (answer_id, chat['id'], lane['mode']):
                        raise ValueError('Worker identity differs')
                    return data.get('created'), {}, None
            elif isinstance(job_id, str) and _ID.fullmatch(job_id):
                folder = 'proofs' if lane['mode'] == 'prove' else 'checks' if lane['mode'] == 'check' else 'research'
                directory = _proof_directory(root, job_id) if folder == 'proofs' else _job_directory(root, job_id, folder)
                path = directory / 'state.json'
                def load():
                    data = ProofStore.load(root, job_id).state if folder == 'proofs' else _read_research(directory, job_id, verify=False)
                    usage = {dest: data[key] for key, dest in (('tokens_charged', 'output_tokens'),
                             ('input_tokens_charged', 'input_tokens'), ('seconds_used', 'seconds'))
                             if type(data.get(key)) in (int, float)}
                    return data.get('updated_at'), usage, agent_views._progress(data.get('progress'))
            else:
                continue
            ended, usage, progress = _cached(path, load, 'agent-receipt-v1')
            lane['ended_at'] = ended
            lane['usage'] = {**usage, **lane['usage']}
            lane['progress'] = lane['progress'] or progress
        except (LookupError, OSError, ValueError, KeyError, TypeError, AttributeError):
            continue


def budget_view(budget, running=False):
    reserved = budget.get('reserved_tokens', 0) if running else 0
    seconds = budget.get('max_seconds')
    return {'tokens': output_totals(budget.get('tokens', 0), budget.get('max_tokens'),
                                    reserved, budget.get('measured_tokens', 0)),
            'input_tokens': _budget(budget.get('input_tokens', 0), budget.get('max_input_tokens')),
            'seconds': _budget(round(budget.get('seconds', 0), 1), None if seconds == UNLIMITED_SECONDS else seconds)}


def assistant_view(chat, root=None):
    state = chat.get('assistant_state') or {}
    status = state.get('status')
    status = 'paused' if status in ('interrupted', 'incomplete') else status
    budget = assistant_accounting(root, state, chat.get('transcript', ()))
    progress = state.get('progress') if status != 'set_aside' else None
    if not isinstance(progress, dict) and status != 'set_aside':
        children = state.get('children') or []
        result = children[-1].get('result') if children else None
        progress = result.get('progress') if isinstance(result, dict) and not result.get('error') else None
        if not isinstance(progress, dict):
            progress = None
    # Standard-reference answers are rendered directly from one completed
    # worker. Its inherited research-round counters describe an old phase,
    # not work still owed by this finished, bounded bibliographic lookup.
    source = state.get('answer_source') or {}
    if status == 'complete' and source.get('kind') == 'worker_result':
        child = next((child for child in state.get('children', [])
                      if child.get('job_id') == source.get('job_id')), None)
        if (child and child.get('status') == 'complete'
                and child.get('action', {}).get('mode') == 'check'
                and (child.get('result') or {}).get('disposition') == 'answer_with_qualification'):
            progress = None
    last_call = state.get('last_call') or {}
    context = _live_context(last_call) if status == 'running' and last_call.get('status') == 'running' else {}
    def work(record):
        try:
            return _read_run(root, chat['id'], record['id'], 'work')
        except (OSError, ValueError):
            return None  # The lane then shows what the conversation knows.
    lanes = agent_views.agents(chat, work=work if root is not None else None)
    if root is not None:
        _agent_receipts(root, chat, lanes)
    from ..mode_calls import waiting_routed_tasks
    waiting = [{'mode': t['mode'], 'objective': t['request']} for chain in open_chains(chat)
               if chain.get('status') in ('running', 'waiting') for t in waiting_routed_tasks(chain)]
    return {'agents': lanes, 'waiting_for_results': waiting, 'agent_concurrency': (state.get('limits') or {}).get('concurrency'),
            'assistant_status': status,
            'assistant_resumable': status in ('paused', 'running'),
            'assistant_progress': progress,
            'assistant_budget': {**budget_view(budget, status == 'running'), **context},
            'usage_total': usage_total(chat, budget)}


# -- workspace settings, folders, uploads and templates -------------------------------

def _private_json(path):
    if not path.exists():
        return None
    try:
        value = json.loads(_read(path))
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def load_settings(workspace):
    value = _private_json(Path(workspace) / '.mathagent' / 'gui-settings.json') or {}
    saved = value.get('read') if isinstance(value.get('read'), dict) else {}
    read = {group: saved.get(group) is not False for group in READ_GROUPS}
    # Older restricted folders never opted into the newly supported languages.
    if 'code' not in saved and not all(read.values()):
        read['code'] = False
    return {'read': read}


def save_settings(workspace, read):
    if not isinstance(read, dict) or any(k not in READ_GROUPS or type(v) is not bool for k, v in read.items()):
        raise ValueError('read must map supported file groups to true or false')
    settings = load_settings(workspace)
    settings['read'].update(read)
    base = Path(workspace) / '.mathagent'
    _directory(base, create=True)
    _atomic_write(base / 'gui-settings.json', json.dumps(settings, indent=1).encode())
    return settings


def read_types(workspace):
    return [group for group, allowed in load_settings(workspace)['read'].items() if allowed]


def resolve_folder(root, relative=''):
    """A folder at or below the interface root: no hidden parts, no symlink escape."""
    root = Path(root).resolve(strict=True)
    if not isinstance(relative, str) or len(relative) > 1000:
        raise ValueError('Folder path must be text')
    rel = Path(relative.strip('/')) if relative.strip('/') else Path('.')
    if rel.is_absolute() or any(part == '..' or (part.startswith('.') and part != '.') for part in rel.parts):
        raise ValueError('Folders are relative to the interface root; hidden folders are excluded')
    target = (root / rel).resolve()
    if not target.is_relative_to(root) or any(part.startswith('.') for part in target.relative_to(root).parts):
        raise ValueError('That folder is outside the interface root')
    if not target.is_dir():
        raise NotFound('No such folder')
    return target


def _counts(folder):
    """Count the visible regular files directly in a folder, including unsupported file types."""
    try:
        with os.scandir(folder) as found:
            return sum(1 for entry in found if not entry.name.startswith('.') and text_name(entry.name)
                       and entry.is_file(follow_symlinks=False))
    except OSError:
        return 0


def list_folders(root, relative=''):
    """Subfolders that can be opened. A project's file folder (projects/<id>) carries its
    project name, and the projects folder counts the files of the projects inside it."""
    root = Path(root).resolve(strict=True)
    target = resolve_folder(root, relative)
    folders = []
    for entry in sorted(os.scandir(target), key=lambda e: e.name.lower()):
        if (entry.name.startswith('.') or entry.name in SKIP or entry.is_symlink() or not text_name(entry.name)
                or not entry.is_dir(follow_symlinks=False)):
            continue
        path = Path(entry.path)
        project = projects.folder_label(path)
        counts = _counts(path)
        if projects.holds_projects(path):
            for child in path.iterdir():
                if projects.folder_label(child):
                    counts += _counts(child)
        folders.append({'name': project['name'] if project else entry.name, 'path': path.relative_to(root).as_posix(),
                        'files': counts, 'project': project,
                        'jobs': (path / '.mathagent' / 'proofs').is_dir() or (path / '.mathagent' / 'research').is_dir()})
        if len(folders) >= 500:
            break
    folders.sort(key=lambda folder: folder['name'].casefold())
    rel = target.relative_to(root).as_posix()
    return {'root': str(root), 'path': '' if rel == '.' else rel, 'files': _counts(target), 'folders': folders,
            'project': projects.folder_label(target), 'holds_projects': projects.holds_projects(target)}


class NameRefused(ValueError):
    """A file or folder name the user gave that cannot be kept as it is: why, and a name to offer instead."""

    def __init__(self, message, suggestion, *, folder=False):
        super().__init__(message)
        problem, checked = name_problem(suggestion, folder=folder)
        self.suggestion = '' if problem else checked


# Uploaded files use the existing portable alphabet, including marks in any script.
# Workspace folders can keep punctuation and their original Unicode spelling.
_NAME_PUNCTUATION = '_.-()+ '
NAME_BYTES = 200  # file systems allow 255 bytes; room is kept for a "-N" suffix


def name_problem(name, *, folder=False):
    """Return a refusal or '', and the proposed spelling. Measure the exact name that will be written."""
    raw = name if isinstance(name, str) else ''
    text = raw.strip()
    if not folder:
        text = unicodedata.normalize('NFC', text).replace('\xa0', ' ')

    def keep(c):
        if c in '/\\\ufffd' or unicodedata.category(c) in ('Cc', 'Cs', 'Zl', 'Zp'):
            return False
        return folder or c.isalnum() or c in _NAME_PUNCTUATION or unicodedata.category(c).startswith('M')

    odd = sorted({c for c in text if not keep(c)})
    if not text_name(raw) or '\ufffd' in raw:
        reason = 'Part of this name could not be read: it was not stored as UTF-8 text.'
    elif any(c in '/\\' for c in raw):
        reason = 'A name cannot contain / or \\.'
    elif any(unicodedata.category(c) in ('Cc', 'Zl', 'Zp') for c in raw):
        reason = 'A name cannot contain line breaks or control characters.'
    elif not text:
        reason = 'Type a name.'
    elif text.startswith('.'):
        reason = 'A name cannot start with a dot: the folder would hide it.'
    elif not folder and text.endswith('.'):
        reason = 'A file name cannot end with a dot.'
    elif not folder and raw != raw.strip():
        reason = 'A file name cannot start or end with spaces.'
    elif odd:
        reason = 'A name cannot contain ' + ' '.join(odd) + ' (letters, digits, spaces and _ . - ( ) + are kept).'
    elif folder and text in SKIP:
        reason = f'Folders named "{text}" are hidden from the folder list.'
    elif len(text.encode()) > NAME_BYTES:
        reason = 'That name is too long.'
    else:
        return '', text
    cleaned = ''.join(c if keep(c) else '_' for c in text).lstrip('. ').strip()
    if folder:
        cleaned = cleaned.encode()[:NAME_BYTES].decode('utf-8', 'ignore').rstrip()
        if cleaned in SKIP:
            cleaned += '_'
    else:
        cleaned = cleaned.rstrip('. ')
    return reason, cleaned


def create_folder(root, relative, name):
    parent = resolve_folder(root, relative)
    problem, cleaned = name_problem(name, folder=True)
    if problem:
        raise NameRefused(problem, cleaned, folder=True)
    target = parent / cleaned
    try:
        target.mkdir()
    except FileExistsError:
        raise FileExistsError('A folder or file with that name already exists') from None
    return target.relative_to(Path(root).resolve()).as_posix()


def remember_folder(root, relative):
    base = Path(root) / '.mathagent'
    _directory(base, create=True)
    state = _private_json(base / 'gui-state.json') or {}
    recent = [relative] + [r for r in state.get('recent', []) if isinstance(r, str) and r != relative]
    state['recent'] = recent[:8]
    _atomic_write(base / 'gui-state.json', json.dumps(state, indent=1).encode())


def recent_folders(root):
    state = _private_json(Path(root) / '.mathagent' / 'gui-state.json') or {}
    return [r for r in state.get('recent', []) if isinstance(r, str)][:8]


def _ends(data):
    """(its first 4000 bytes, its last 2048) of an upload given as bytes or as an open file."""
    if isinstance(data, (bytes, bytearray)):
        return bytes(data[:4000]), bytes(data[-2048:])
    size = os.fstat(data.fileno()).st_size
    return os.pread(data.fileno(), 4000, 0), os.pread(data.fileno(), 2048, max(0, size - 2048))


def _upload_size(data):
    return len(data) if isinstance(data, (bytes, bytearray)) else os.fstat(data.fileno()).st_size


def _check_pdf(data):
    """Refuse a .pdf upload that is plainly not a complete PDF, before it is saved: a PDF starts with %PDF- (within
    its first kilobyte) and ends with %%EOF (a truncated download does not). Standard library only; nothing is
    parsed here, and a PDF that passes but cannot be extracted gets its reason when a job reads it."""
    first, last = _ends(data)
    if b'%PDF-' not in first[:1024]:
        head = first.decode('utf-8', 'replace')
        if re.search(r'\\(?:documentclass|begin\{|section\b|input\b)', head):
            raise ValueError('That file is not a PDF: it looks like LaTeX source. Rename it to .tex and upload it again.')
        raise ValueError('That file is not a PDF (it does not start with %PDF-).')
    if b'%%EOF' not in last:
        raise ValueError('This PDF is incomplete or damaged (it has no end-of-file marker). '
                         'Download or export it again and upload the new file.')


def upload_encoding(data):
    """The encoding a byte-order mark declares for an uploaded text ('UTF-16 little-endian'...), or ''."""
    if not isinstance(data, (bytes, bytearray)):  # a PDF kept on disk
        return ''
    if data.startswith(codecs.BOM_UTF16_LE):
        return 'UTF-16 little-endian'
    if data.startswith(codecs.BOM_UTF16_BE):
        return 'UTF-16 big-endian'
    return ''


def uploadable(base):
    """Whether a file of this name can be attached, before its content is checked."""
    return is_source_archive(base) or source_suffix(base) in UPLOAD_SUFFIXES or generic_source_name(base)


def upload_name(name, data, *, ask=True):
    """Validate the upload and return its filename. A name the user dropped or typed that the folder cannot keep as
    given (name_problem) is refused once the file itself is accepted, with a name to offer (NameRefused); `ask`
    False (a copy of a file already in a folder, whose name nobody typed) takes the offered name instead."""
    problem, base = name_problem(name)
    if problem and ask and not base:
        raise NameRefused(problem, '')
    archive = is_source_archive(base)
    suffix = source_suffix(base)
    if not base or base.startswith('.') or not uploadable(base):
        raise ValueError('Drop text, LaTeX, Markdown or code files, a TeX source archive (.tar.gz/.tgz/.tar/.gz), '
                         'a ZIP, PDF, DOCX or XLSX documents, or PNG/JPEG/WebP images')
    size = _upload_size(data)
    if suffix == '.pdf' and size > LOCAL_PDF_BYTES:
        raise ValueError(f'PDF files are limited to {LOCAL_PDF_BYTES // (1024 * 1024)} MiB')
    if suffix != '.pdf' and size > UPLOAD_BYTES:
        raise ValueError('Files are limited to 20 MB')
    if not size:
        raise ValueError('That file is empty')
    if not isinstance(data, (bytes, bytearray)) and suffix != '.pdf':
        raise ValueError('Only a PDF is received as a file on disk')
    if suffix == '.pdf':
        _check_pdf(data)
    if suffix in OFFICE_SUFFIXES:
        from ..office import validate_ooxml
        validate_ooxml(io.BytesIO(data), suffix)
    if archive:
        from ..arxiv_source import extract_source
        extract_source(data, deadline=time.monotonic() + 10)  # Validate before publishing any workspace file.
    elif suffix not in UPLOAD_SUFFIXES:
        generic_source_text(data)
    if not archive and suffix not in BINARY_UPLOADS and b'\x00' in data:
        if not upload_encoding(data):
            raise ValueError('That file is not text: it contains NUL bytes. Save it as UTF-8 text and drop it again')
        try:
            decode_text(data, base)  # UTF-16 with a byte-order mark: read as the workspace reader reads it
        except ValueError:
            raise ValueError('That file is not text: it starts as UTF-16 but does not decode. Save it as UTF-8 '
                             'text and drop it again') from None
    if len(base.encode()) > NAME_BYTES:
        _, kept, _ = copy_name_parts(base)
        room = NAME_BYTES - len(kept.encode())
        if room < 1:
            raise NameRefused('The file extension is too long. Give it a shorter name.', 'upload')
        stem = base.removesuffix(kept).encode()[:room].decode('utf-8', 'ignore').rstrip()
        base = (stem or '_') + kept
    if problem and ask:
        raise NameRefused(problem, base)
    return base


def siblings(path, suffix):
    """Names with this exact stem and extension in any case, retaining the spelling on disk."""
    for name in os.listdir(path.parent):
        if name[:-len(suffix)] == path.stem and name[-len(suffix):].lower() == suffix:
            yield name


def upload_names(workspace, base, data, *, reserved=None, published=(), exact=False):
    """Keep the stem of a standalone source free for its PDF, in either upload order.
    Same-named staged attachments can share it if eventually published together."""
    from . import texsync
    partner = None
    if base.lower().endswith('.pdf'):
        partner = '.tex'
    elif base.lower().endswith('.tex') and texsync.starts_document(data):
        partner = '.pdf'
    for name in (base,) if exact else numbered_names(base):
        path = workspace / name
        if os.path.lexists(path) or reserved and path in reserved:
            continue
        if partner:
            if reserved and any(other.parent == workspace and other.stem == path.stem
                                and other.suffix.lower() == partner and original != Path(base).stem
                                for other, original in reserved.items()):
                continue
            if any(workspace / other not in published and (partner == '.pdf' or texsync.target_pdf(workspace, other))
                   for other in siblings(path, partner)):
                continue
        yield name


_UPLOAD_PAIR_LOCK = threading.Lock()


def publish_upload(workspace, base, data, *, exact=False, published=(), root=None, sync=False, version=None):
    """Recheck both names at admission, serialized with immediate imports and copies. `version`: the checked
    version of an open file `data` (tools.publish_new)."""
    if Path(base).suffix.lower() not in ('.tex', '.pdf'):
        name, identity = publish_new(workspace, base, data, exact=exact, sync=sync, version=version)
        if generic_source_name(name):
            path = Path(workspace).resolve() / name
            try:
                register_source(root or workspace, path, data)
            except BaseException:
                unlink_upload(path, identity)
                raise
        return name, identity
    with _UPLOAD_PAIR_LOCK:
        for name in upload_names(Path(workspace), base, data, published=published, exact=exact):
            try:
                return publish_new(workspace, name, data, exact=True, sync=sync, version=version)
            except FileExistsError:
                continue
        raise FileExistsError(base)


def save_upload(workspace, name, data, *, root=None):
    """Save a dropped file in the workspace; never replaces an existing file."""
    return publish_upload(workspace, upload_name(name, data), data, root=root)[0]


# -- the file viewer and editor -------------------------------------------------------------------------

VIEW_TEXT_BYTES = UPLOAD_BYTES
VIEW_RAW_BYTES = 64 * 1024 * 1024    # a PDF or an image sent to the browser, or a file downloaded
MARKDOWN = {'.md', '.markdown'}


def root_file(base, relative):
    """A regular file at or below the interface root: no hidden part, no symlink, nothing outside the root."""
    base = Path(base).resolve(strict=True)
    if not isinstance(relative, str) or not relative.strip('/') or len(relative) > 1000:
        raise ValueError('Give the file path relative to the interface root')
    parts = Path(relative.strip('/')).parts
    if Path(relative).is_absolute() or any(part in ('', '.', '..') or part.startswith('.') for part in parts):
        raise ValueError('Files are relative to the interface root; hidden files and folders are excluded')
    folder = base.joinpath(*parts[:-1]).resolve(strict=True)
    if not folder.is_relative_to(base) or any(part.startswith('.') for part in folder.relative_to(base).parts):
        raise ValueError('That file is outside the interface root')
    path = folder / parts[-1]
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise NotFound('No such file') from None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError('Only regular files can be opened')
    return path


# The bibliography, index or glossary beside a LaTeX source, where a compile error or a click in the PDF can lead.
TYPESET = ('.bbl', '.ind', '.gls', '.tikz', '.pgf')


def view_kind(path, *, base=None):
    """How the viewer shows a file: PDF, Office, Markdown, plain text, or image."""
    suffix = source_suffix(path)
    if suffix in OFFICE_SUFFIXES or suffix == '.pdf':
        return suffix[1:]
    if images.is_image(path):
        return 'image'
    if Path(path).suffix.lower() in MARKDOWN:
        return 'markdown'
    if suffix in ATTACHMENT_TEXT and not is_source_archive(path) or suffix in TYPESET:
        return 'text'
    if base is not None and admitted_source(base, path):
        return 'text'
    return 'unsupported'


def _file_bytes(base, path, limit, *, viewer=False):
    """Recheck the bytes actually delivered if this is a registered text source."""
    data = source_bytes(path, limit)
    if not (viewer and path.suffix.lower() in (*MARKDOWN, *TYPESET)) and not _listable(base, path, data=data):
        raise FileExistsError('The source has changed. Attach it again before continuing.')
    return data


def office_snapshot(path):
    suffix = path.suffix.lower()
    if suffix not in ('.docx', '.xlsx'):
        raise ValueError('Only Word and Excel files have Office previews')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('Only regular files can be previewed.')
        data = stream.read(UPLOAD_BYTES + 1)
    if len(data) > UPLOAD_BYTES:
        raise ValueError('That file is too large to preview.')
    return suffix, data


def view_file(base, relative, *, sheet=None, offset=0, column_offset=0, publication=nullcontext()):
    """Capture a published file before parsing potentially large Office parts outside the global lock."""
    with publication:
        path = root_file(base, relative)
        info = path.stat()
        kind = view_kind(path, base=base)
        result = {'path': relative.strip('/'), 'name': path.name, 'kind': kind, 'size': info.st_size,
                  'updated_at': datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat()}
        if path.suffix.lower() not in OFFICE_SUFFIXES:
            return _ordinary_view(base, path, kind, info.st_size, result)
        try:
            _, snapshot = office_snapshot(path)
        except (OSError, ValueError):
            return {**result, 'note': 'This file could not be opened or exceeds the Office preview size limit.'}
    from ..office import VIEW_ROWS, inspect_file
    try:
        preview = inspect_file(path, snapshot=snapshot, offset=offset, rows=VIEW_ROWS,
                               column_offset=column_offset, sheet=sheet if kind == 'xlsx' else None)
    except ValueError as exc:
        return {**result, 'note': str(exc)}
    return {**result, 'office': preview}


def tex_names(base, relative, drafts, *, publication=nullcontext()):
    """What \\ref and \\cite can name in a LaTeX file (texproject.names)."""
    from .. import texproject
    return texproject.names(relative, *tex_reader(base, drafts, publication=publication))


def tex_reader(base, drafts, *, publication=nullcontext()):
    """The (read, folder) of a texproject.Project: every file is opened as the viewer opens it, or named as missing.
    `drafts`: the unsaved texts of the page, by path, read in place of the files they belong to."""
    def identity(path):
        with publication:
            info = root_file(base, path).stat()
        return info.st_dev, info.st_ino
    known = {}  # one path for one file, however it is spelled
    for path in drafts:
        try:
            known[identity(path)] = path
        except (LookupError, ValueError, OSError):
            continue  # not a file the viewer opens: it is not read either
    def read(path):
        path = known.setdefault(identity(path), path)
        if path in drafts:
            return path, drafts[path]
        found = view_file(base, path, publication=publication)
        if 'text' not in found:
            raise ValueError(found.get('note') or 'This kind of file cannot be read here.')
        return path, found['text']
    def folder(path):
        try:
            with publication, os.scandir(resolve_folder(base, path)) as entries:
                names = sorted(entry.name for entry in entries if not entry.name.startswith('.') and text_name(entry.name)
                               and Path(entry.name).suffix.lower() in READ_GROUPS['tex'] and entry.is_file(follow_symlinks=False))
        except (LookupError, ValueError, OSError):
            return []
        return [f'{path}/{name}' if path else name for name in names]
    return read, folder


def _ordinary_view(base, path, kind, size, result):
    """Pin text edits and PDF fetches to the content the viewer inspected."""
    if kind == 'pdf' and size <= LOCAL_PDF_BYTES:
        return {**result, 'sha256': file_sha(path)}
    if kind not in ('text', 'markdown'):
        return result
    if size > VIEW_TEXT_BYTES:
        return {**result, 'kind': 'too_large', 'note': f'Text files up to {VIEW_TEXT_BYTES // (1024 * 1024)} MiB can be opened here.'}
    data = _file_bytes(base, path, VIEW_TEXT_BYTES, viewer=True)
    try:
        text, encoding = decode_text(data, path.name)
    except ValueError as exc:  # a file named .txt that holds binary data
        return {**result, 'kind': 'unsupported', 'note': str(exc)}
    return {**result, 'text': text, 'encoding': encoding or 'utf-8', 'sha256': hashlib.sha256(data).hexdigest(),
            'editable': True}


def _chat_tex_files(root, chat_id):
    """Consider the manuscripts actually attached or opened in this conversation."""
    if not isinstance(chat_id, str) or not _ID.fullmatch(chat_id):
        return ()
    directory = _chats(root)
    if directory is None or not (directory / (chat_id + '.json')).is_file():
        return ()

    def candidates():
        chat = load_chat(root, chat_id)
        paths = [path for item in chat['transcript'] if item.get('role') == 'user'
                 for path in item.get('files', [])]
        for item in chat['history']:
            if item.get('role') != 'assistant':
                continue
            for call in item.get('tool_calls') or []:
                function = call.get('function', {})
                if function.get('name') == 'read_file':
                    args = function.get('arguments')
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except ValueError:
                            continue
                    if isinstance(args, dict):
                        paths.append(args.get('path'))
        return tuple(dict.fromkeys(p for p in paths if isinstance(p, str) and Path(p).suffix.lower() == '.tex'))

    return _cached(directory / (chat_id + '.json'), candidates, 'citation-manuscripts')


def _locate_manuscript(base, library, meta, chat_id, start, end):
    """A title identifies a candidate. Its corresponding source lines identify the cited passage."""
    title = meta.get('title')
    if not title or not chat_id:
        return None
    matches = []
    for relative in _chat_tex_files(library.root, chat_id):
        try:
            path = root_file(library.root, relative)
            if path != library.root / relative:
                continue

            def align():
                source = view_file(library.root, relative)
                if source.get('editable') and manuscript_has_title(source['text'], title):
                    _, lines = library._document(meta['document_id'])
                    return PaperSourceLines(lines, source['text']), source['sha256']

            indexed = _cached(path, align, ('citation-lines', meta['document_id']),
                              revision=(meta['text_sha256'], title))
            if indexed and (span := indexed[0].range(start, end)):
                matches.append({'path': path.relative_to(base).as_posix(), 'start': span[0], 'end': span[1],
                                'sha256': indexed[1]})
        except (NotFound, OSError, ValueError):
            continue
    return matches[0] if len(matches) == 1 else None


def reviewed_place(base, root, path, job_ids, start=None, end=None):
    """Where a place of a report is now: the file as the viewer names it and, for lines of its text, the lines they
    became since the job read it. `state`: 'same', 'edited' (these lines were changed) or 'removed'."""
    from ..revisions import lines_in
    if not path or not Path(path).parts:
        raise ValueError('Give the path of a reviewed file.')
    base = Path(base).resolve(strict=True)
    relative = (Path(root).resolve(strict=True) / path).relative_to(base).as_posix()
    view = view_file(base, relative)
    result = {'path': relative, 'state': 'same'}
    if start is None:
        return result
    result.update(start=start, end=end)
    source = None
    for job_id in job_ids:
        try:
            sources = research_state(root, job_id, verify=False).get('sources') or ()
        except NotFound:
            continue  # deleted since: the place is opened as it was written
        source = next((s for s in sources if s.get('file') and s['path'] == path and not s.get('pages')), source)
    if source is None or 'text' not in view:
        return result
    old = editor_lines(source['content']).splitlines()
    new = '\n'.join(editor_lines(view['text']).splitlines())
    if not 1 <= start <= end <= len(old) or '\n'.join(old) == new:
        return result
    found = lines_in('\n'.join(old), new)[start - 1:end]
    # All lines in a replaced passage can map to the same range.
    # Read its endpoints once instead of expanding it for every line.
    first = next((r.start for r in found if r), None)
    if first is None:
        # Removed: the line that took their place.
        line = min(found[0].start + 1, max(1, new.count('\n') + 1))
        return dict(result, start=line, end=line, state='removed')
    stop = next(r.stop for r in reversed(found) if r)
    kept = new.split('\n')[first:stop] == old[start - 1:end]
    return dict(result, start=first + 1, end=stop, state='same' if kept else 'edited')


def view_document(base, root, document_id, *, content=False, chat_id=None, start=None, end=None):
    """Resolve a citation to its workspace source when available, retaining the worker's saved edition."""
    library = LiteratureTools(root, online=False)
    base = Path(base).resolve(strict=True)
    root = library.root
    try:
        if content:
            meta, lines = library._document(document_id)
        else:
            meta, lines = library.document_metadata(document_id), None
        source = meta.get('source_url', '')
        if lines is None and start is not None and source.startswith('workspace:'):
            meta, lines = library._document(document_id)
    except LiteratureError as exc:
        if exc.code == 'document_not_found':
            raise NotFound('The cited document is no longer available in this workspace.') from None
        raise
    identifier = meta.get('canonical_identifier') or meta.get('source_url') or ''
    name = meta.get('title')
    if not name and identifier.startswith(('https://', 'http://')):
        url = urlsplit(identifier)
        name = unquote(Path(url.path).name) or url.hostname
    result = {'id': document_id, 'title': name or identifier or 'Cited document'}
    if not content and start is None:
        return result
    if content:
        result['text'] = '\n'.join(lines)  # Same line breaks (including PDF page boundaries) as read_paper.
    # A paper title need not contain a file extension. Its cached original identifies
    # the representation whose line numbers the citation uses.
    suffix = source_suffix(meta.get('original_file') or '')
    if meta.get('source_kind') == 'tex_source' or suffix == '.tex':
        result['syntax'] = 'latex'
    elif suffix in ('.html', '.pdf'):
        result['syntax'] = 'paper'
    if source.startswith('workspace:'):
        relative = source.removeprefix('workspace:')
        try:
            original = view_file(root, relative)
        except (NotFound, OSError, ValueError):
            return result
        if original.get('editable') and original['sha256'] == meta.get('sha256'):
            original_text = editor_lines(original['text']).replace('\r\n', '\n').replace('\r', '\n')
            path = Path(root) / relative
            if original_text.removesuffix('\n') == '\n'.join(lines) and path.resolve() == path:
                result.update(workspace_path=path.relative_to(base).as_posix(), sha256=original['sha256'])
                if start is not None and end <= len(lines):
                    result['source'] = {'path': result['workspace_path'], 'start': start, 'end': end,
                                        'sha256': original['sha256']}
    elif start is not None and result.get('syntax') == 'paper':
        match = _locate_manuscript(base, library, meta, chat_id, start, end)
        if match:
            result['source'] = match
    return result


def file_sha(path):
    return file_digest(path)


def raw_file(base, relative, download=False):
    """The bytes and content type of a PDF or an image, for the browser to display; with `download`, of any
    file the file explorer lists, to save as it is on disk."""
    path = root_file(base, relative)
    kind = view_kind(path)
    if download and not _listable(base, path):
        raise ValueError('Only the files the file explorer lists can be downloaded')
    if not download and kind not in ('pdf', 'image'):
        raise ValueError('Only PDFs and images are sent as files; other files are shown as text')
    if kind == 'pdf':
        # Sent from the file in pieces (a scanned book is large): the caller opens and streams it.
        if path.stat().st_size > LOCAL_PDF_BYTES:
            raise ValueError(f'That file is larger than {LOCAL_PDF_BYTES // (1024 * 1024)} MiB')
        return path, 'application/octet-stream' if download else 'application/pdf', path.name
    if path.stat().st_size > VIEW_RAW_BYTES:
        raise ValueError(f'That file is larger than {VIEW_RAW_BYTES // (1024 * 1024)} MB')
    if download:
        return _file_bytes(base, path, VIEW_RAW_BYTES), 'application/octet-stream', path.name
    types = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'}
    return path.read_bytes(), 'application/pdf' if kind == 'pdf' else types.get(path.suffix.lower(), 'application/octet-stream'), path.name


def save_text(base, relative, content, sha256):
    """Save the viewer's edit of a text file, in the encoding and with the line breaks it was read in, if nobody
    changed it since (`sha256` is the digest the viewer read). The replacement is atomic and keeps the file's permissions."""
    path = root_file(base, relative)
    if view_kind(path, base=base) not in ('text', 'markdown'):
        if generic_source_name(path):
            raise FileExistsError('Attach this source again before editing it. The saved version no longer matches.')
        raise ValueError('Only text files can be edited here')
    too_large = f'The text file must be at most {VIEW_TEXT_BYTES // (1024 * 1024)} MiB in its saved encoding'
    if not isinstance(content, str) or len(content) > VIEW_TEXT_BYTES:
        raise ValueError(too_large)
    current = _file_bytes(base, path, VIEW_TEXT_BYTES, viewer=True)
    if not isinstance(sha256, str) or hashlib.sha256(current).hexdigest() != sha256:
        raise FileExistsError('The file changed since it was opened; reload it before saving')
    from ..revisions import replace_file, replace_source, typed_version
    data = typed_version(content, current, path.name)
    if len(data) > VIEW_TEXT_BYTES:
        raise ValueError(too_large)
    try:
        if path.suffix.lower() in (*MARKDOWN, *TYPESET) and not admitted_source(base, path, data=current):
            # The viewer already edits these even when they are outside the planner's text types.
            replace_file(path, data, sha256)
        else:
            replace_source(base, path, data, sha256)
    except FileExistsError:
        raise FileExistsError('The file changed since it was opened; reload it before saving') from None
    digest = hashlib.sha256(data).hexdigest()
    if path.suffix.lower() == '.tex':
        from . import texsync
        texsync.source_saved(base, relative, sha256, digest)
    return {'sha256': digest, 'size': len(data)}


def delete_file(base, relative):
    """Delete one file the file explorer lists, at or below the interface root: never a folder, a hidden file or
    folder, a symlink, a file of a skipped folder (node_modules...) or a project's notebook. Returns its path."""
    path = root_file(base, relative)
    root = Path(base).resolve(strict=True)
    parts = path.relative_to(root).parts
    if not _listable(root, path) or any(part in SKIP for part in parts[:-1]):
        raise ValueError('Only the files the file explorer lists can be deleted')
    # By folded name: a file system that ignores case opens the notebook under any spelling.
    if path.name.casefold() in ('project.md', projects.DELETED.casefold()) and projects.folder_label(path.parent):
        raise ValueError("A project's notes are deleted with the project")
    data = _file_bytes(root, path, VIEW_TEXT_BYTES) if generic_source_name(path) else None
    path.unlink()
    if data is not None:
        unregister_source(root, path, data)
    _forget_cached_file(path)
    return path.relative_to(root).as_posix()


def _copy_candidates(destination, *names):
    """Look up actual spellings, including numbered copies even after earlier ones were deleted."""
    def folded(name):
        return unicodedata.normalize('NFC', name).casefold()

    entries = {entry: folded(entry) for entry in os.listdir(destination)}
    for base in dict.fromkeys(names):
        stem, extension, start = copy_name_parts(base)
        original, prefix, suffix = folded(base), folded(stem + '-'), folded(extension)
        copies = {}
        for entry, name in entries.items():
            if name == original:
                number, expected = 1, base
            elif name.startswith(prefix) and name.endswith(suffix):
                digits = name[len(prefix):].removesuffix(suffix)
                if not digits.isdecimal():
                    continue
                number = int(digits)
                if number <= start or str(number) != digits:
                    continue
                expected = stem + '-' + digits + extension
            else:
                continue
            # A folded match is only a candidate. The filesystem decides which spellings are aliases.
            if entry != expected:
                try:
                    if expected in entries or not os.path.samestat(
                            (destination / expected).lstat(), (destination / entry).lstat()):
                        continue
                except OSError:
                    continue
            copies[number] = entry
        for number in sorted(copies):
            yield destination / copies[number]


def copy_into(base, workspace, destination, relative):
    """Attach the user's explicit selection. Use the current bytes in place inside the open folder.
    Outside it, admit only a collision-safe copy in the workspace or project, reusing an identical one.
    Returns (path relative to the workspace, copied)."""
    base, workspace = Path(base).resolve(strict=True), Path(workspace).resolve(strict=True)
    destination = Path(destination).resolve(strict=True)
    if not workspace.is_relative_to(base) or not destination.is_relative_to(workspace):
        raise ValueError('Choose a destination inside the open workspace.')
    source = root_file(base, relative)
    if (source != base / relative or SKIP.intersection(source.relative_to(base).parts[:-1])
            or is_project_notebook(source)):
        raise ValueError('Choose a visible file without links, outside the project notebook.')
    generic = generic_source_name(source)
    if not generic and not _listable(base, source):
        raise ValueError('Only text, PDF, DOCX, XLSX and image files can be attached')
    if not generic and source.is_relative_to(workspace):
        return source.relative_to(workspace).as_posix(), False
    # Anchor every directory so a link substituted during selection cannot redirect the read.
    parent = images._directory(base, source.relative_to(base).parts[:-1])
    try:
        # A PDF is copied from the open file, up to what the reader reads (a scanned book); other files are read.
        pdf = not generic and source.suffix.lower() == '.pdf'
        data = (source_file(source.name, LOCAL_PDF_BYTES, dir_fd=parent) if pdf
                else source_bytes(source.name, UPLOAD_BYTES, dir_fd=parent))
    finally:
        os.close(parent)
    try:
        if source.is_relative_to(workspace):
            if not admitted_source(workspace, source, data=data):
                register_source(workspace, source, data)
            return source.relative_to(workspace).as_posix(), False
        if generic:
            generic_source_text(data)
        # Pin the source before validating it. Both duplicate reuse and a new copy must match these bytes.
        version = content_version(source, data) if pdf else None
        upload = upload_name(source.name, data, ask=False)
        size = version[0].st_size if pdf else len(data)

        def same(earlier, info):
            if not pdf:
                return source_bytes(earlier, UPLOAD_BYTES) == data
            return (file_digest(earlier, info) == version[1]
                    and file_fingerprint(earlier.lstat()) == file_fingerprint(info))

        for earlier in _copy_candidates(destination, source.name, upload):
            try:
                info = earlier.lstat()
                if (stat.S_ISREG(info.st_mode) and info.st_size == size and not is_project_notebook(earlier)
                        and _listable(workspace, earlier, data=None if pdf else data) and same(earlier, info)):
                    return earlier.relative_to(workspace).as_posix(), False
            except (OSError, ValueError):
                continue
        saved = publish_upload(destination, upload, data, root=workspace, version=version)[0]
        return (destination / saved).relative_to(workspace).as_posix(), True
    finally:
        if pdf:
            data.close()


def _template_dir(root, name):
    if not isinstance(name, str) or not re.fullmatch(r'[\w][\w .-]{0,59}', name):
        raise ValueError('Template names use letters, digits, spaces, dots and dashes (at most 60)')
    return Path(root) / '.mathagent' / 'templates' / name


def list_templates(root):
    base = Path(root) / '.mathagent' / 'templates'
    if not base.is_dir() or base.is_symlink():
        return []
    found = []
    for folder in sorted(base.iterdir()):
        if folder.is_dir() and not folder.is_symlink():
            files = sorted(p.name for p in folder.iterdir() if p.is_file() and not p.is_symlink()
                           and p.suffix.lower() in TEMPLATE_SUFFIXES)
            found.append({'name': folder.name, 'files': files})
    return found


def check_template(name, paths):
    """Refuse a template name or file list before anything is saved."""
    _template_dir('.', name)
    if not paths:
        raise ValueError('Choose the template files to remember')
    if any(Path(str(p)).suffix.lower() not in TEMPLATE_SUFFIXES for p in paths):
        raise ValueError('Template files must be .sty, .cls, .tex or .bib')


def save_template(root, workspace_obj, name, paths):
    """Copy template files from the workspace so they can be reused in any folder."""
    target = _template_dir(root, name)
    contents = []
    for path in paths:
        p = workspace_obj.path(path)
        if p.suffix.lower() not in TEMPLATE_SUFFIXES:
            raise ValueError('Template files must be .sty, .cls, .tex or .bib')
        contents.append((p.name, workspace_obj.text(p)))
    if not contents:
        raise ValueError('Choose the template files to remember')
    _directory(Path(root) / '.mathagent', create=True)
    _directory(target.parent, create=True)
    target.mkdir(exist_ok=True)
    for old in target.iterdir():
        if old.is_file() and not old.is_symlink():
            old.unlink()
    for file_name, content in contents:
        _atomic_write(target / file_name, content.encode('utf-8'))
    return {'name': name, 'files': [n for n, _ in contents]}


def load_template(root, name):
    folder = _template_dir(root, name)
    if not folder.is_dir() or folder.is_symlink():
        raise NotFound('Unknown template')
    return [(p.name, _read(p)) for p in sorted(folder.iterdir())
            if p.is_file() and not p.is_symlink() and p.suffix.lower() in TEMPLATE_SUFFIXES]


def list_styles(root):
    """Saved writing styles; like templates, they are shared by every folder."""
    return [public_profile(profile) for profile in list_profiles(root)]


def set_style_template(root, workspace, name, paths):
    """Give a saved style the LaTeX template made of these workspace files (none removes it)."""
    try:
        return set_template(root, name, read_template(Workspace(workspace), paths))
    except FileNotFoundError:
        raise NotFound('Unknown style') from None


def edit_style(root, name, *, rename=None, items=None):
    """Rename a saved style, or correct parts of its guide (style.edit_profile)."""
    try:
        if rename is not None:
            return rename_profile(root, name, rename)
        return edit_profile(root, name, items)
    except FileNotFoundError:
        raise NotFound('Unknown style') from None


def delete_style(root, name):
    try:
        delete_profile(root, name)
    except FileNotFoundError:
        raise NotFound('Unknown style') from None


_PROOF_STATUS = {'candidate_complete': 'response reviewed; it may be a proof or counterexample', 'uncertain': 'the model review is uncertain',
                 'review_unavailable': 'not reviewed'}


def _saved_result(root, mode, job_id):
    """A finished job's final text from its saved state: the selected proof, the document or the report."""
    try:
        if mode == 'prove':
            detail = proof_detail(root, job_id)
            return detail.get('answer') or '', _PROOF_STATUS.get(detail['status'], detail['status'])
        if mode == 'check':  # literature checks are saved in their own folder; their text is the answer
            state = _read_research(_job_directory(root, job_id, 'checks'), job_id)
            return state.get('answer') or state.get('draft') or '', state['status']
        state = research_state(root, job_id)
        return state.get('document') or state.get('draft') or '', state['status']
    except (NotFound, OSError, ValueError, KeyError, TypeError, AttributeError):
        return '', ''


def previous_writeup_for_compile(root, chat, *, before=None):
    """Find the last turn's unique final document, including one written after a Proof."""
    cards = []
    private = desktop_private_chains(chat)
    for item in reversed(chat['transcript'][:before]):
        if _private_item(item, private, chat.get('runs') or {}):
            return None
        if item.get('role') == 'route':
            cards.append(item)
        elif item.get('role') == 'user':
            if cards:
                documents = [card for card in cards if card.get('mode') in ('writeup', 'summarize')]
                if len(documents) != 1 or documents[0] is not cards[0]:
                    return None
                card = cards[0]
                if len(cards) > 1 and (not card.get('batch_id') or
                                       any(not other.get('batch_id') or other['batch_id'] == card['batch_id']
                                           for other in cards[1:])):
                    return None
                job = card.get('job_id')
                if not job or card.get('status') != 'done':
                    return None
                state = research_state(root, job)
                if state.get('kind') == 'writeup' and state.get('phase') == 'done' and state.get('document'):
                    return job
                return None
            query = item.get('content')
            if item.get('files') or item.get('images') or not (compile_followup_request(query) or pdf_location_request(query)):
                return None
    return None


def previous_writeup_source(root, chat, *, before=None, transcript=None):
    """Identify the previous turn's single deliverable, including any displayed experiment files."""
    transcript = (chat['transcript'] if transcript is None else transcript)[:before]
    start = next((i for i in range(len(transcript) - 1, -1, -1) if transcript[i].get('role') == 'user'), -1)
    turn = list(enumerate(transcript[start + 1:], start + 1))
    if start < 0 or any(item.get('discarded') for _, item in turn):
        return None
    private = desktop_private_chains(chat)
    if private and any(_private_item(item, private, chat.get('runs') or {}) for item in transcript[start:]):
        return None
    # A validated ask_user call ends the turn. Its accompanying text is a final answer, its questions are not.
    answers = [(i, item['content']) for i, item in turn if item.get('role') == 'assistant'
               and (not item.get('tool_calls') or item.get('questions'))
               and isinstance(item.get('content'), str) and item['content'].strip()]
    routes = [(i, item) for i, item in turn if item.get('role') == 'route']
    if len(answers) > 1:
        return None
    bibliography = ''
    origin = {'chat_id': chat['id']}
    # The lines of the memory review come after the reply, in the background: they are not part of the turn.
    last = next((i for i, item in reversed(turn) if _note_change(item) is None), None)
    final = transcript[last] if answers and last == answers[0][0] else {}
    synthesis = final.get('synthesis')
    if final.get('investigation_id') and isinstance(synthesis, str) and synthesis.strip():
        # The final research answer is a single deliverable. Its child jobs and
        # technical evidence report are separate from the narrative shown in chat.
        origin['investigation_id'] = final['investigation_id']
        answers = [(answers[0][0], synthesis)]
        routes = []
    else:
        if (len(routes) > 1 or any(item.get('status') != 'done' or item.get('mode') in ('writeup', 'summarize')
                                  for _, item in routes)):
            return None
        experiments = _shown_experiments(item for _, item in turn)
        if experiments:
            return {'experiment_ids': experiments}
    if routes and routes[0][1].get('mode') == 'literature':
        index, route = routes[0]
        job = route.get('job_id')
        try:
            state = research_state(root, job)
            content = state.get('draft')
            if (state.get('kind') != 'literature' or state.get('phase') != 'done'
                    or state.get('status') not in ('complete', 'reviewed', 'partial') or not content
                    or (answers and answers[0][1] != content)):
                return None
            name = _review_name(state) + '.md'
            if (state.get('outputs') or {}).get('bib'):
                try:
                    _, data = research_review_file(root, job, 'bib')
                    bibliography = data.decode('utf-8')
                except NotFound:
                    # Conversation exports can omit the derived file but retain
                    # the exact ordered records from which its worker rendered it.
                    if state.get('pipeline') != ReviewRunner.PIPELINE:
                        return None
                    review = ReviewRunner(None)
                    review.state = state
                    bibliography = review._bibtex()
        except (NotFound, OSError, ValueError, TypeError, KeyError):
            return None
        origin['job_id'] = job
    elif answers:
        index, content = answers[0]
        name = 'previous-answer.md'
    else:
        return None
    if len(content.encode()) + len(bibliography.encode()) > PINNED_SOURCE_BYTES:
        raise WorkerInputError('The selected answer and bibliography exceed the pinned-source storage allowance. '
                               'Split the Markdown into smaller files to convert it.', code='writeup_source_too_large')
    # A filtered turn can omit intervening messages. Pin the exact item in the saved transcript.
    selected = transcript[answers[0][0] if answers else index]
    origin['transcript_index'] = next(i for i, item in enumerate(chat['transcript']) if item is selected)
    source = {'id': 'M1', 'path': name, 'content': content, 'sha256': hashlib.sha256(content.encode()).hexdigest(),
              'origin': origin}
    return {'source': source, 'bibliography': bibliography}


def previous_markdown(root, chat, *, before=None):
    snapshot = previous_writeup_source(root, chat, before=before)
    return snapshot if snapshot and 'source' in snapshot else None


def previous_markdown_for_job(root, state):
    """Resolve a pre-upgrade Write-Up card from the transcript that owns that job."""
    if (state.get('conversion_source') or state.get('kind') != 'writeup'
            or state.get('phase') not in ('outline', 'skeleton', 'draft')
            or not previous_markdown_request(state['goal'], style_mode=(state.get('style_choice') or {}).get('mode', 'auto'))):
        return None
    base = _chats(root)
    if base is None:
        return None
    resolved = None
    for path in base.glob('*.json'):
        if not _ID.fullmatch(path.stem) or path.is_symlink():
            continue
        try:
            chat = load_chat(root, path.stem)
        except (OSError, ValueError, NotFound):
            continue
        user = None
        for index, item in enumerate(chat['transcript']):
            if item.get('role') == 'user':
                user = index
            elif (user is not None and item.get('role') == 'route' and item.get('mode') == 'writeup'
                  and item.get('job_id') == state['id']):
                request = chat['transcript'][user]
                if request.get('content') == state['goal'] and not request.get('files'):
                    snapshot = previous_markdown(root, chat, before=user)
                    if can_recover_previous_markdown(state, snapshot):
                        if resolved is not None and snapshot != resolved:
                            return None
                        resolved = snapshot
    return resolved


def conversation_experiments(chat, before=None):
    """Only the sandbox runs shown in this conversation, in transcript order."""
    return _shown_experiments(_source_items(chat, before))


def _shown_experiments(items):
    return list(dict.fromkeys(item['experiment'] for item in items
                              if item.get('role') == 'experiment' and isinstance(item.get('experiment'), str)
                              and _EXPERIMENT.fullmatch(item['experiment'])))


def conversation_references(root, chat, before=None):
    """Metadata for selected works actually identified in this conversation's material."""
    mentioned = entry_identifiers(conversation_record(root, chat, before=before), editions=True)
    references, seen = [], set()
    for item in _source_items(chat, before):
        if item.get('role') != 'route' or item.get('status') != 'done':
            continue
        mode, job_id = item.get('mode'), item.get('job_id')
        if mode not in ('literature', 'check') or not isinstance(job_id, str):
            continue
        try:
            state = _read_research(_job_directory(root, job_id, 'checks' if mode == 'check' else 'research'), job_id)
        except (NotFound, OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
        if state.get('kind') != mode:
            continue
        if mode == 'literature':
            if state.get('pipeline') == ReviewRunner.PIPELINE:
                # A review's reference [k] is pool number bibliography[k-1].
                bibliography = state.get('bibliography')
                numbers = list(bibliography) if isinstance(bibliography, list) else []
            else:  # an old reading list: its entry points and themes
                organisation = state.get('organisation')
                if not isinstance(organisation, dict):
                    continue
                numbers = list(organisation.get('entry') or []) if isinstance(organisation.get('entry'), list) else []
                themes = organisation.get('themes') or []
                for theme in themes if isinstance(themes, list) else []:
                    if isinstance(theme, dict):
                        for key in ('core', 'deeper'):
                            if isinstance(theme.get(key), list):
                                numbers.extend(theme[key])
            pool = state.get('pool') or []
            records = {record['n']: record for record in pool if isinstance(record, dict) and type(record.get('n')) is int} \
                if isinstance(pool, list) else {}
            chosen = [records[n] for n in dict.fromkeys(n for n in numbers if type(n) is int) if n in records]
        elif 'reference_records' in state:
            chosen = state['reference_records']
        else:
            candidates = state.get('candidates') or []
            chosen = []
            for candidate in candidates if isinstance(candidates, list) else []:
                if not isinstance(candidate, dict) or not isinstance(candidate.get('verdict'), dict):
                    continue
                verdict = candidate['verdict']
                if verdict.get('level') in ('located', 'read', 'cited') and (
                        candidate.get('selected') is True or verdict['level'] in ('read', 'cited')):
                    chosen.append(verdict.get('record'))
        for record in chosen:
            if not isinstance(record, dict) or not isinstance(record.get('title'), str) or not record['title'].strip():
                continue
            if any(record.get(k) for k in ('withdrawn', 'status_unverified', 'byline_review')):
                continue
            identifiers = record_identifiers(record)
            matches = mentioned.intersection(identifiers)
            for key in identifiers:
                if key.startswith('arxiv:') and re.sub(r'v\d+$', '', key) in mentioned:
                    matches.add(key)
            if not matches.difference(seen):
                continue
            authors = record.get('authors') or []
            if not isinstance(authors, list) or any(not isinstance(name, str) for name in authors):
                continue
            normalized = {key: record[key] for key in ('title', 'type', 'venue', 'publisher', 'published', 'updated', 'volume', 'issue', 'number', 'page', 'pages', 'url')
                          if isinstance(record.get(key), str) and record[key].strip()}
            normalized.update(authors=list(authors), identifier=identifiers[0])
            if type(record.get('year')) in (int, str):
                normalized['year'] = record['year']
            for prefix, key in (('doi:', 'doi'), ('arxiv:', 'arxiv_id'), ('zbl:', 'zbl')):
                value = next((identifier[len(prefix):] for identifier in sorted(identifiers) if identifier.startswith(prefix)), None)
                if value:
                    normalized[key] = value
            references.append(normalized)
            seen.update(identifiers)
    return references


def _card_answer(root, chat, card, *, include_measurements=False, include_web_sources=False):
    from ..orchestrator import web_report_fields
    from ..workers import _answer_path
    if card.get('mode') not in runs.ANSWER_MODES:
        raise NotFound('No small worker answer for this card')
    ident = card['answer_id']
    path = _answer_path(root, chat['id'], ident)
    if not path.exists():
        raise NotFound('Saved worker answer is unavailable')
    record = json.loads(_read(path))
    answer = record.get('answer')
    if (record.get('id') != ident or record.get('chat_id') != chat['id'] or record.get('mode') != card['mode']
            or record.get('request') != card.get('request') or not isinstance(answer, str)
            or not isinstance(record.get('status'), str)):
        raise ValueError('Saved answer identity differs from its conversation card')
    for child in (chat.get('assistant_state') or {}).get('children', []):
        if ident in (child.get('job_id'), child.get('native_id')) and record.get('child_id') != child.get('id'):
            raise ValueError('Saved answer identity differs from its worker')
    digest = hashlib.sha256(answer.encode()).hexdigest()
    if any(known is not None and known != digest for known in (record.get('answer_sha256'), card.get('answer_sha256'))):
        raise ValueError('Saved answer differs from its recorded digest')
    found = {'answer': answer, 'status': record['status']}
    fields = record.get('result_fields')
    if include_measurements and isinstance(fields, dict) and isinstance(fields.get('recorded_measurements'), str):
        found['recorded_measurements'] = fields['recorded_measurements']
    if record['mode'] == 'web_research' and isinstance(fields, dict):
        found.update(web_report_fields(fields))
        if include_web_sources and isinstance(fields.get('web_sources'), list):
            if card.get('child_id') and record.get('child_id') != card['child_id']:
                raise ValueError('Saved source records differ from the selected worker')
            found['web_sources'] = fields['web_sources']
    return found


def _has_chat_job(root, chat_id, folder, job_id):
    chat = load_chat(root, chat_id)
    links = _chat_evidence(chat)
    if (folder, job_id) in links:
        return True
    from ..project_index import collect
    return any((folder, job_id) in e.get('links', []) and
               (e.get('chat_id') == chat_id or (e['folder'], e['job_id']) in links) for e in collect(root))


def saved_chat_experiment(root, chat_id, experiment_id):
    """Read native or retained numerical evidence only if this conversation produced or cited the run."""
    from ..project_index import collect, read_text
    if not isinstance(experiment_id, str) or not _EXPERIMENT.fullmatch(experiment_id):
        raise ValueError('Invalid experiment ID')
    if not _has_chat_job(root, chat_id, 'experiments', experiment_id):
        raise NotFound('Unknown experiment in this chat')
    entry = next((e for e in collect(root) if e['folder'] == 'experiments' and e['job_id'] == experiment_id), None)
    if not entry:
        raise NotFound('The saved experiment is no longer available')
    answer = read_text(root, {'entries': [entry]}, entry['id'])
    from ..numerics.artifacts import DETAIL_FIELDS, ExperimentStore, details
    try:  # The live record has the full run; a kept copy carries the same details (artifacts.retained).
        shown = details(ExperimentStore(root).load(experiment_id))
    except (OSError, ValueError, TypeError, AttributeError):
        try:
            base = Path(root) / '.mathagent' / 'index' / 'experiments'
            _directory(base)
            copy = json.loads(_read(base / (experiment_id + '.json')))
            shown = {key: copy.get(key) for key in DETAIL_FIELDS}
        except (OSError, ValueError, TypeError, AttributeError):
            shown = {}
    return {'answer': answer, 'status': entry['status'], **shown}


def saved_chat_check(root, chat_id, job_id):
    """Read a check through its originating conversation, including a recorded nested check."""
    if not isinstance(job_id, str) or not _ID.fullmatch(job_id):
        raise ValueError('Invalid check ID')
    if not _has_chat_job(root, chat_id, 'checks', job_id):
        raise NotFound('Unknown check in this chat')
    directory = _job_directory(root, job_id, 'checks')
    record = _read_research(directory, job_id)
    if record.get('kind') != 'check':
        raise NotFound('Unknown check in this chat')
    report = directory / 'report.md'
    # `answer`: the whole report, with the record of the search. `reading`: the answer alone.
    return {'answer': _read(report) if report.exists() else record.get('answer') or '',
            'reading': record.get('answer') or None, 'status': record['status']}


def saved_chat_answer(root, chat_id, answer_id, *, include_measurements=False, include_web_sources=False):
    """Read a durable worker answer through the matching card in its owning chat.

    A failed card that names an answer keeps the partial text its worker wrote.
    """
    if not isinstance(answer_id, str) or not _ID.fullmatch(answer_id):
        raise ValueError('Invalid answer ID')
    chat = load_chat(root, chat_id)
    card = next((item for item in chat['transcript'] if item.get('role') == 'route'
                 and item.get('status') in ('done', 'failed') and item.get('answer_id') == answer_id), None)
    if card is None:
        raise NotFound('Unknown answer in this chat')
    return _card_answer(root, chat, card, include_measurements=include_measurements, include_web_sources=include_web_sources)


def conversation_record(root, chat, before=None):
    """An Assistant conversation as one text source for a write-up or a summary.

    In the order the user saw it: their messages, the answers, and the full final
    text of each finished job, and sandbox code, output and figure names.
    A card of questions is part of the reply that put it, and the user's answers are read with it (questions.py).
    Reading and web tools are left out: their output is source material, not a result.
    An answer that repeats a job's result verbatim (a literature review) appears once, as that result.
    `before` stops at the card's transcript index when starting a job from a card.
    """
    delegated, calls = {}, {}
    for message in chat.get('history') or []:
        for call in message.get('tool_calls') or []:
            calls[call.get('id')] = call.get('function') or {}
        if message.get('role') != 'tool' or message.get('tool_name') != 'delegate':
            continue
        try:
            value = json.loads(message.get('content') or '')
        except ValueError:
            continue
        arguments = (calls.get(message.get('tool_call_id')) or {}).get('arguments') or {}
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except ValueError:
                arguments = {}
        if isinstance(value, dict) and isinstance(value.get('result'), dict):
            delegated.setdefault(value.get('mode') or arguments.get('mode'), []).append(value)
    parts, results, card = [], set(), None
    for item in _source_items(chat, before):
        if item.get('notebook_display') or item.get('discarded'):
            continue
        role, content = item.get('role'), (item.get('content') or '').strip()
        if role == 'assistant' and item.get('questions'):
            # The card the next answers are for: the transcript given here can be a view, whose indices are not
            # those the answers name.
            card = item['questions']
            parts.append('## Assistant\n\n' + questions.asked(content, card))
        elif role == 'user' and content:
            files = item.get('files') or []
            answers = (item.get('answers') or {}).get('items')
            if answers and card is not None and len(answers) == len(card):
                content = questions.answered(card, answers)
            parts.append('## User' + (f' (attached: {", ".join(files)})' if files else '') + '\n\n' + content)
        elif role == 'assistant' and content and content.strip() not in results:
            parts.append('## Assistant\n\n' + content)
        elif role == 'experiment':
            from ..numerics.artifacts import ExperimentStore
            try:
                record = ExperimentStore(root).load(item.get('experiment'))
            except (ValueError, OSError):
                parts.append('## Sandbox result\n\nThe saved experiment is no longer available.')
                continue
            figures = [a['name'] for a in record.get('artifacts', []) if Path(a.get('name', '')).suffix.lower()
                       in ('.png', '.pdf', '.jpg', '.jpeg')]
            parts.append(f'## Sandbox result ({record["status"]})\n\nExecuted Python code (seed: {record.get("seed")}):\n\n'
                         + '```python\n' + record['code'] + '\n```\n\nOutput:\n' + record.get('stdout', '')
                         + '\nFigures available to the document: ' + ', '.join(figures))
        elif role == 'route' and item.get('status') == 'done':
            mode = item.get('mode')
            # The worker's own result when the Assistant ran it; a suggested job's saved state otherwise.
            queue = delegated.get(mode, [])
            value = next((v for v in queue if item.get('job_id') and v.get('job_id') == item['job_id']), None)
            if value is None and not item.get('job_id') and queue:
                value = queue[0]
            if item.get('answer_id'):
                # A frozen worker receipt may outlive the tool result in the model's history.
                try:
                    saved = _card_answer(root, chat, item)
                except (NotFound, OSError, ValueError, KeyError, TypeError, AttributeError):
                    parts.append('## Worker answer unavailable\n\nThe saved answer could not be verified.')
                    continue
                text, status = saved['answer'], saved['status']
                if value is not None and value.get('job_id') == item['answer_id']:
                    queue.remove(value)
            elif value is not None:
                queue.remove(value)
                result = value['result']
                text = result.get('answer') or ''
                status = _PROOF_STATUS.get(result.get('review_status'), result.get('status') or '')
            elif item.get('job_id'):
                text, status = _saved_result(root, mode, item['job_id'])
            else:
                text, status = '', ''
            if mode in ('writeup', 'summarize'):
                # A document about the results above, not a further result.
                if text:
                    parts.append(f'## {WORKER_NAMES[mode]} saved\n\nA {WORKER_NAMES[mode].lower()} of the results above was written.')
            elif isinstance(text, str) and text.strip():
                results.add(text.strip())
                parts.append(f'## {WORKER_NAMES.get(mode, mode)} result' + (f' ({status})' if status else '')
                             + '\n\nTask: ' + ' '.join(str(item.get('request') or '').split())[:1500] + '\n\n' + text.strip())
    return '\n\n'.join(parts)


def style_choice(root):
    """Which saved style write-ups use."""
    return load_choice(root)


def chat_macros(root, chat, base=None, *, preferences=None):
    """Display notation from the selected style, templates, attachments and user requests."""
    base = base or root
    profiles, choice = list_profiles(base), load_choice(base)
    profile = next((p for p in profiles if p['name'] == choice.get('style')), None) if choice['mode'] in ('style', 'domain') else None
    if choice['mode'] == 'auto' and len(profiles) == 1:
        profile = profiles[0]
    texts = []
    if profile:
        domain = next((d for d in profile['domains'] if d['name'] == choice.get('domain')), None)
        articles = set(domain['articles']) if domain else None
        texts.extend(m.get('definition', '') for m in profile['macros']
                     if articles is None or articles.intersection(m.get('articles', [])))
        texts.extend(f.get('content', '') for f in profile.get('template', []))
    templates = list_templates(base)
    if len(templates) == 1:
        texts.extend(content for _, content in load_template(base, templates[0]['name']))
    defaults = personalization.definitions((preferences or personalization.load(base))['macros'])
    definitions = {}
    for text in texts:
        definitions.update(macro_definitions(text))
    definitions.update(defaults)
    texts.clear()
    workspace = Workspace(root)
    files = list(dict.fromkeys(name for item in chat['transcript'] if item.get('role') in ('user', 'route')
                               for name in item.get('files') or []))
    for name in files[-20:]:
        try:
            path = workspace.path(name)
            if source_suffix(path) in ('.tex', '.sty', '.cls'):
                texts.append(workspace.text(path))
        except (OSError, ValueError, UnicodeError):
            continue
    texts.extend(item.get('content', '') for item in chat['transcript'] if item.get('role') == 'user')
    for text in texts:
        definitions.update(macro_definitions(text))
    return dict(list(definitions.items())[-200:])


def set_style_choice(root, mode, style=None, domain=None):
    try:
        return save_choice(root, mode, style, domain)
    except FileNotFoundError:
        raise NotFound('Unknown style') from None


def _chat_evidence(chat, *, plan_tasks=()):
    """Native identifiers only. Use the stored transcript, which survives history compaction."""
    jobs = set()

    def link(mode, value):
        if not isinstance(value, str):
            return
        if mode == 'experiment' and _EXPERIMENT.fullmatch(value):
            jobs.add(('experiments', value))
        elif _ID.fullmatch(value):
            folder = {'prove': 'proofs', 'check': 'checks', 'answer': 'answers'}.get(mode, 'research')
            jobs.add((folder, value))

    for item in chat['transcript']:
        if not isinstance(item, dict):
            continue
        role, mode = item.get('role'), item.get('mode')
        if role == 'route':
            if item.get('job_id') != item.get('answer_id'):
                link(mode, item.get('job_id'))
            link('answer', item.get('answer_id'))
            for run in item.get('experiment_ids') or []:  # an earlier turn's worker (_archive_experiments)
                link('experiment', run)
        elif role == 'assistant' and mode == 'check':
            if item.get('job_id'):
                link('check', item['job_id'])
            else:
                # Legacy check chats carried the native ID in the controller-generated footer.
                match = re.search(r'(?:^|\n)Full log: `\.mathagent/checks/([a-f0-9-]{36})/report\.md`\s*\Z',
                                  str(item.get('content') or ''))
                if match:
                    link('check', match[1])
        elif role == 'experiment':
            link('experiment', item.get('experiment'))
        elif role == 'tool' and item.get('tool_name') in ('check_reference', 'execute_python'):
            try:
                data = json.loads(item['content'])
            except (ValueError, TypeError, KeyError):
                continue
            if isinstance(data, dict):
                if item['tool_name'] == 'check_reference':
                    link('check', data.get('check_id'))
                else:
                    result = data.get('sandbox_result') or data
                    if isinstance(result, dict):
                        link('experiment', result.get('experiment_id'))
    def worker(mode, job):
        # A modern answer worker stores its answer ID in job_id. An older card may
        # instead identify a native research record for the same skill.
        if isinstance(job, str) and ('research', job) not in jobs:
            link('answer' if mode in runs.ANSWER_MODES else mode, job)

    parent = chat.get('assistant_state') or {}
    for child in (parent.get('children') or []):
        action = child.get('action') or {}
        worker(action.get('mode') or child.get('mode'), child.get('job_id'))
        # Sandbox runs of a worker, including one interrupted before it saved an answer.
        for run in child.get('experiment_ids') or []:
            link('experiment', run)
    current = ((parent.get('investigation') or {}).get('tasks') or {}).values()
    for task in (*current, *plan_tasks):
        worker(task.get('mode'), task.get('job_id'))
    return jobs


_KEPT = 'kept-project-findings.json'
_kept_lock = threading.Lock()


def _keep_project_findings(root, chat):
    """Deleting a project conversation keeps its saved jobs in the project's research record.

    The record's scope is derived from current chats, so the deleted chat's links to its saved
    proofs, checks, reports and runs are kept under a `deleted:` owner. Its small answers are
    deleted with it and are not kept."""
    project = chat.get('project_id')
    jobs = sorted([folder, job] for folder, job in _chat_evidence(chat) if folder != 'answers')
    if not project or not jobs:
        return
    path = Path(root) / '.mathagent' / _KEPT
    with _kept_lock:
        kept = _private_json(path) or {}
        kept[chat['id']] = {'project': project, 'jobs': jobs}
        _atomic_write(path, json.dumps(kept, indent=1).encode())


def _kept_findings(root):
    kept = _private_json(Path(root) / '.mathagent' / _KEPT) or {}
    for chat_id, record in kept.items():
        if (not _ID.fullmatch(chat_id) or not isinstance(record, dict) or not isinstance(record.get('project'), str)
                or not _ID.fullmatch(record['project'])):
            continue
        label = projects.folder_label(Path(root) / 'projects' / record['project'])
        if not label or label['deleted']:
            continue  # A deleted project's findings stay in the workspace record (its folder stays, without a project).
        jobs = [tuple(job) for job in record.get('jobs') or [] if isinstance(job, list) and len(job) == 2
                and all(isinstance(part, str) for part in job)]
        yield 'deleted:' + chat_id, record['project'], jobs


def evidence_links(root):
    """Return chat-derived links alongside each chat's current project or private scope.

    A deleted project conversation's saved jobs stay linked to that project (owner `deleted:<id>`)."""
    links, chats = {}, {}
    for owner, project, jobs in _kept_findings(root):
        chats[owner] = 'project:' + project
        for job in jobs:
            links.setdefault(job, set()).add(owner)
    base = _chats(root)
    if base:
        for path in sorted(base.iterdir()):
            if path.suffix != '.json' or not _ID.fullmatch(path.stem) or path.is_symlink():
                continue
            def read():
                chat = load_chat(root, path.stem)
                return chat.get('project_id'), _chat_evidence(chat)
            try:
                project, jobs = _cached(path, read, 'evidence-links-v1')
            except (NotFound, OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
                continue
            chats[path.stem] = 'project:' + project if project else 'chat:' + path.stem
            for job in jobs:
                links.setdefault(job, set()).add(path.stem)
    return links, chats


def index_view(root, *, chat=None, project=None, all_scopes=False, limit=None, findings=False, also=()):
    """The research record of one scope. `findings` lists only what a reader can use (see project_index.scoped);
    `also`, conversations whose record joins it."""
    from .. import project_index
    if sum(bool(x) for x in (chat is not None, project is not None, all_scopes)) > 1:
        raise ValueError('Select one research-record scope')
    if limit is not None and (type(limit) is not int or limit < 0):
        raise ValueError('Invalid research-record limit')
    scope = 'all' if all_scopes else 'workspace'
    links, chats = evidence_links(root)
    if chat is not None:
        if not isinstance(chat, str) or not _ID.fullmatch(chat):
            raise ValueError('Invalid chat ID')
        if chat not in chats:
            raise NotFound('Unknown chat')
        scope = chats[chat]
    if project is not None:
        try:
            projects.read_project(root, project)
        except FileNotFoundError:
            raise NotFound('Unknown project') from None
        scope = 'project:' + project
    view = project_index.scoped(project_index.collect(root), links, chats, scope, limit, findings,
                                also=[item for item in also if item in chats])
    project_index.freeze_documents(root, view)
    return view
