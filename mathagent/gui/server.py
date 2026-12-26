# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Local web server for the visual interface (standard library only).

The security model matches the terminal interface:
- loopback only unless --gui-host explicitly selects another address;
- every /api request needs the workspace's access token (cookie or bearer);
- loopback mode also checks the Host header, against DNS rebinding;
- state-changing requests must be same-origin JSON and get no CORS answer;
- a strict Content-Security-Policy stops rendered model or source text from
  loading anything outside this server, so a hostile document cannot leak
  data through an image or script address;
- network and Python permissions stay fixed at launch; proof jobs use
  pinned text and no tools, as in the terminal.
"""
import errno
import hmac
import http.cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import stat
import sys
import tempfile
import threading
import unicodedata
from urllib.parse import parse_qs, quote, unquote, urlencode, urlsplit
import webbrowser
import zlib

from .. import __version__
from ..agent import AgentError
from ..mode_calls import bare_mode_call, validated_mode_call
from ..orchestrator import TURN_BUTTONS
from ..explore_samples import MAX_EXPLORE_SAMPLES
from ..jsonutil import utf8_json
from ..ledger import _directory
from ..proof import MAX_ADD_ROUNDS, MAX_ADD_TOKENS
from ..model_limits import HOSTED_DS4, UNLIMITED_SECONDS
from ..tools import content_version, file_digest, file_fingerprint, generic_source_name, source_file
from .. import images, memory, notes, questions, quotes, revisions, texlive
from ..literature import DOC_ID, UNLIMITED_SOURCE
from . import effort, personalization, projects, runs, store, texsync, zips
from .agent_views import RUN_STATUS
from .hub import Busy, Hub
from .watch import Watcher

VERSION = __version__
COOKIE = 'square_token'  # suffixed with the port: cookies ignore ports, workspaces must not collide
UUID = r'(?P<id>[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})'
STATIC = Path(__file__).with_name('static')


def build_id():
    """The interface bundle being served; an open page with another one reloads itself."""
    try:
        match = re.search(r'assets/(index-[\w-]+\.js)', (STATIC / 'index.html').read_text(encoding='utf-8'))
    except OSError:
        return ''
    return match[1] if match else ''
MAX_BODY = 1_000_000
VIEW_SAVE_BODY = 32 * 1024 * 1024  # Hosted gateway request limit.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
       "font-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; "
       "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
         '.css': 'text/css; charset=utf-8', '.json': 'application/json',
         '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
         '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
         '.txt': 'text/plain; charset=utf-8', '.map': 'application/json'}
FALLBACK = b'''<!doctype html><meta charset="utf-8"><title>Square Harness</title>
<body style="font:16px system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem">
<h1>Interface assets are missing</h1><p>This checkout has no built interface. Build it with
<code>npm install &amp;&amp; npm run build</code> inside <code>frontend/</code>, then reload.</p>'''

ROUTES = []
DESKTOP_ROUTES = []


def route(method, pattern, auth=True, raw=False, body_limit=MAX_BODY, *, desktop=False):
    """`raw`: the body as bytes, or as a file on disk when `raw` is a function of the query that says so (a large
    upload). `body_limit` can also be a function of the query."""
    def register(function):
        function.raw_body = raw
        function.body_limit = body_limit
        (DESKTOP_ROUTES if desktop else ROUTES).append((method, re.compile(pattern + r'\Z'), function, auth))
        return function
    return register


class Streamed:
    """Marker: the handler already wrote a streaming response."""


class Unauthorized(Exception):
    """A login attempt used the wrong access token."""


# How a limit is named in the forms, for messages about a request's fields.
LABELS = {'ctx': 'Context', 'rounds': 'Attempts', 'tokens': 'Total output', 'solve_tokens': 'Solve ceiling',
          'verify_tokens': 'Review ceiling', 'input_tokens': 'Total input', 'requests': 'Search requests',
          'chars': 'Source characters', 'add_tokens': 'Extra output tokens', 'add_input_tokens': 'Extra input tokens',
          'add_rounds': 'Extra attempts'}


def _int(body, key, low=None, high=None):
    value = body.get(key)
    if value is None:
        return None
    if type(value) is not int or (low is not None and value < low) or (high is not None and value > high):
        unit = ' tokens' if key == 'ctx' or key.endswith('tokens') else ''
        rule = (f' from {low:,} to {high:,}{unit}' if low is not None and high is not None else
                f' at least {low:,}{unit}' if low is not None else f' at most {high:,}{unit}' if high is not None else '')
        raise ValueError(f'{LABELS.get(key, key)} must be ' + ('a whole number' + (',' + rule if rule else '')
                                                             if type(value) is not int else rule.strip()))
    return value


def _added_seconds(body, key):
    """An explicit extra working time on resume: a finite, nonnegative number of seconds."""
    value = body.get(key)
    if value is None:
        return 0
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= MAX_ADD_TOKENS:
        raise ValueError(f'{key} must be a finite, nonnegative number of seconds within the JSON-safe range')
    return value


def _seconds(body, key):
    value = body.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f'{key} must be a positive number of seconds')
    return float(value)


def _flag(body, key):
    value = body.get(key)
    if value is not None and type(value) is not bool:
        raise ValueError(f'{key} must be true or false')
    return value


def _files(body, key='source_files'):
    value = body.get(key) or []
    if not isinstance(value, list) or any(not isinstance(v, str) or not v for v in value):
        raise ValueError('Pinned files must be a list of workspace-relative paths')
    return value


def _text(body, key, limit=None):
    value = body.get(key)
    # Text made only of control characters and spaces is as empty as whitespace: refuse it before any model call.
    if not isinstance(value, str) or not ''.join(ch for ch in value if unicodedata.category(ch) != 'Cc').strip():
        raise ValueError(f'Provide {key}')
    if limit is not None and len(value) > limit:
        raise ValueError(f'{key} is limited to {limit} characters')
    return value


# -- routes -------------------------------------------------------------------

@route('GET', '/api/projects')
def project_list(h, body):
    return {'projects': h.server.hub.list_projects()}


@route('POST', '/api/projects')
def project_create(h, body):
    hub = h.server.hub
    result = hub.create_project(body.get('name'), body.get('notes'))
    hub.bus.publish('projects')
    return {'project': result}


@route('GET', '/api/projects/' + UUID)
def project_read(h, body, id):
    try:
        return {'project': projects.read_project(h.server.hub.root, id)}
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None


@route('DELETE', '/api/projects/' + UUID)
def project_delete(h, body, id):
    try:
        return h.server.hub.delete_project(id)
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None


@route('GET', '/api/projects/' + UUID + '/files')
def project_files(h, body, id):
    try:
        hub = h.server.hub
        with hub.uploads.publication:
            return projects.list_files(hub.root, id)
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None


@route('POST', '/api/projects/' + UUID)
def project_update(h, body, id):
    try:
        hub = h.server.hub
        result = hub.update_project(id, revision=body.get('revision'),
                                    name=body.get('name'), notes=body.get('notes'))
        hub.bus.publish('projects')
        return {'project': result}
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None


@route('GET', '/api/feedback/config')
def feedback_config(h, body):
    from . import feedback
    return feedback.config()


@route('POST', '/api/feedback/preview')
def feedback_preview(h, body):
    from . import feedback
    return feedback.preview(h.server.hub.root, body.get('chat_id'), (h.server.token,))


@route('POST', '/api/feedback/export')
def feedback_export(h, body):
    from . import feedback
    data = feedback.archive(h.server.hub.root, body.get('chat_id'), (h.server.token,))
    h.send_bytes(200, data, 'application/zip', [('Content-Disposition', 'attachment; filename="conversation-diagnostics.zip"'),
                                              ('Cache-Control', 'private, no-store')])
    return Streamed


@route('POST', '/api/feedback', body_limit=16 * 1024 * 1024)
def feedback_submit(h, body):
    from . import feedback
    hub = h.server.hub
    metadata = {'version': VERSION, 'build': build_id(),
                'api_profile': getattr(hub.args, 'api_profile', 'default'),
                'service_tier': (os.environ.get('SH_DEEPINFRA_SERVICE_TIER', 'standard')
                                 if getattr(hub.args, 'api_profile', 'default') == 'deepinfra' else 'standard')}
    # Hosted gateways overwrite this header with the verified Access identity.
    # A local backend is a single trusted workspace and has no account identity.
    email = h.headers.get('X-SH-User-Email', '')
    if email and re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email) and len(email) <= 254:
        metadata['reporter_email'] = email
    return feedback.save(hub.root, body, metadata, (h.server.token,))


@route('GET', '/api/feedback/' + UUID + '/archive')
def feedback_archive(h, body, id):
    from . import feedback
    data = feedback.read_archive(h.server.hub.root, id)
    h.send_bytes(200, data, 'application/zip', [('Content-Disposition', f'attachment; filename="feedback-{id}.zip"'),
                                              ('Cache-Control', 'private, no-store')])
    return Streamed


@route('GET', '/api/account')
def account(h, body):
    """No account locally. The hosted gateway answers this path itself with the signed-in email."""
    return {}


def _defaults(args):
    """The limits the forms start from, for the given launch settings (those of one model: Hub.model_args)."""
    from ..model_limits import PROFILE, effort_presets
    api_profile = getattr(args, 'api_profile', 'default')
    return {'ctx': args.ctx, 'predict': args.predict, 'think': not args.no_think,
            'api_profile': api_profile,
            'budget_profile': PROFILE if api_profile in HOSTED_DS4 else 'default',
            'effort_presets': effort_presets(args) if api_profile in HOSTED_DS4 else None,
            'literature_presets': {'high': effort.limits('literature', 'high', args)},
            'proof_rounds': args.proof_rounds, 'proof_tokens': args.proof_tokens,
            'proof_seconds': args.proof_seconds, 'proof_solve_tokens': args.proof_solve_tokens,
            'proof_call_seconds': getattr(args, 'proof_call_seconds', None),
            'proof_verify_tokens': args.proof_verify_tokens,
            'proof_repair_tokens': args.proof_repair_tokens,
            'proof_min_solve_tokens': args.proof_min_solve_tokens,
            'research_rounds': args.research_rounds, 'research_tokens': args.research_tokens,
            'research_input_tokens': args.research_input_tokens,
            'research_seconds': args.research_seconds, 'research_requests': args.research_requests,
            'research_chars': args.research_chars}


def _office_pages():
    from . import office_pages
    return bool(office_pages.converter())


@route('GET', '/api/status')
def status(h, body):
    hub, args = h.server.hub, h.server.hub.args
    desktop = getattr(args, 'desktop_runtime', False)
    # Ordinary servers advertise their launch limits. Each choice carries its own limits below.
    scoped = desktop or getattr(args, 'api_profile', None) == 'mistral'
    defaults = hub.model_args() if scoped and args.model else args
    compiler = texlive.compiler() if desktop else shutil.which('latexmk')
    out = {'version': VERSION, 'build': build_id(), 'instance': hub.bus.instance, 'seq': hub.bus.seq,
           'workspace': str(hub.root), 'model': args.model, 'host': args.host, 'backend': args.backend,
           'model_default': bool(getattr(args, 'model_default', False)),
           'image_support': hub.image_support(),
           # Whether Word and Excel files can be shown as pages (local isolated renderer).
           'office_pages': _office_pages(),
           # Each model carries the limits its forms start from: a job is then created with that model's figures.
           'model_choices': [{**choice, 'defaults': _defaults(hub.model_args(choice['id']))}
                             for choice in hub.model_choices()],
           'allow_python': bool(args.allow_python), 'lan': not h.server.loopback,
           'concurrency': hub.limits(),
           'thinking': hub.thinking,
           'defaults': _defaults(defaults),
           'ollama': hub.models(), 'root': str(hub.base),
           'workspace_path': '' if hub.root == hub.base else hub.root.relative_to(hub.base).as_posix(),
           'read': store.load_settings(hub.root)['read'], 'latex': compiler is not None,
           'recent': store.recent_folders(hub.base)}
    if desktop:
        out['python_lab'] = hub.sandbox.capability()
    if os.environ.get('SH_DEEPINFRA_QUOTA_FILE'):
        from ..hosted_quota import quota_status
        out['tester_allowance'] = quota_status()
    if not h.server.loopback:
        # Only an authenticated device can read the pairing addresses.
        out['pair_urls'] = [url + '/?' + urlencode({'token': h.server.token}) for url in h.server.urls]
    return out


@route('POST', '/api/thinking')
def thinking_save(h, body):
    hub = h.server.hub
    if hub.thinking is None:
        raise ValueError('This API profile does not support selectable reasoning levels')
    return {'thinking': hub.set_thinking(body.get('level'))}


@route('POST', '/api/login', auth=False)
def login(h, body):
    token = body.get('token')
    if not isinstance(token, str) or not hmac.compare_digest(token.strip().encode(), h.server.token.encode()):
        raise Unauthorized('That access token is not valid for this workspace')
    h.cookie = h.server.token
    return {'ok': True}


@route('GET', '/api/events')
def events(h, body):
    bus = h.server.hub.bus
    after, resync = bus.seq, False
    last = h.headers.get('Last-Event-ID', '')
    if ':' in last:
        instance, _, number = last.partition(':')
        if instance == bus.instance and number.isdigit():
            after = int(number)
        else:
            resync = True
    h.send_response(200)
    h.send_header('Content-Type', 'text/event-stream; charset=utf-8')
    h.send_header('Cache-Control', 'no-store')
    h.send_header('X-Accel-Buffering', 'no')
    h.security_headers()
    h.end_headers()
    h.close_connection = True

    def send(event):
        data = json.dumps(event, ensure_ascii=False, separators=(',', ':'))
        h.wfile.write(f'id: {bus.instance}:{event.get("seq", after)}\ndata: {data}\n\n'.encode())

    h.wfile.write(b'retry: 2000\n\n')
    send({'type': 'hello', 'instance': bus.instance, 'build': build_id(), 'seq': after, 'resync': resync})
    h.wfile.flush()
    while not h.server.stopping.is_set():
        batch, missed = bus.wait(after, 15)
        if missed:
            after = bus.seq
            send({'type': 'hello', 'instance': bus.instance, 'build': build_id(), 'seq': after, 'resync': True})
        elif not batch:
            h.wfile.write(b': ping\n\n')
        for event in batch:
            send(event)
            after = event['seq']
        h.wfile.flush()
    return Streamed


@route('GET', '/api/task')
def task(h, body):
    return h.server.hub.snapshot()


@route('POST', '/api/task/pause')
def pause(h, body):
    task = body.get('task')
    if task is not None and (not isinstance(task, str) or not re.fullmatch(r'[0-9a-f]{12}', task)):
        raise ValueError('Give a valid task ID to pause.')
    investigation, chat = body.get('investigation_id'), body.get('chat_id')
    if investigation is not None or chat is not None:
        if (not isinstance(investigation, str) or not re.fullmatch('[0-9a-f]{32}', investigation)
                or not isinstance(chat, str) or not store._ID.fullmatch(chat) or not task):
            raise ValueError('A guarded pause needs the task, conversation and investigation IDs')
    return {'task': h.server.hub.pause(task, investigation_id=investigation, chat_id=chat).summary()}


@route('POST', '/api/task/kill')
def kill(h, body):
    task = body.get('task')
    if not isinstance(task, str) or not re.fullmatch(r'[0-9a-f]{12}', task):
        raise ValueError('Give a valid task ID to stop.')
    return {'task': h.server.hub.kill(task).summary()}


@route('POST', '/api/approvals/(?P<approval>[0-9a-f]{32})')
def approval(h, body, approval):
    decision = _flag(body, 'approve')
    if decision is None:
        raise ValueError('approve must be true or false')
    h.server.hub.decide(approval, decision)
    return {'ok': True}


@route('GET', '/api/files')
def files(h, body):
    # The open folder's files, relative to it; with scope=root, every folder the interface can open (the file
    # explorer's search), relative to the interface root.
    hub = h.server.hub
    everywhere = (h.query.get('scope') or [''])[0] == 'root'
    with hub.uploads.publication:
        records = store.list_files(hub.base if everywhere else hub.root, picker=everywhere and h.query.get('picker') == ['1'])
    return {'files': records, 'truncated': False}


@route('GET', '/api/files/browse')
def files_browse(h, body):
    # One folder at or below the interface root (paths relative to it), as the folder browser can open:
    # the explorer starts in the open folder and can go up to the root.
    hub = h.server.hub
    with hub.uploads.publication:
        return store.browse_files(hub.base, (h.query.get('path') or [''])[0], picker=h.query.get('picker') == ['1'])


@route('POST', '/api/images/preview')
def image_preview(h, body):
    paths = _files(body, 'files')
    if any(not images.is_image(path) for path in paths):
        raise ValueError('Image previews accept only PNG, JPEG or WebP files')
    if len(paths) > images.MAX_IMAGES:
        raise ValueError('Attach at most eight images to one task')
    hub = h.server.hub
    # One file at a time: a refused file (its message names it) leaves the others' thumbnails, in the order asked.
    shown, errors = [], []
    with hub.uploads.publication:
        for path in paths:
            try:
                shown.append(images.snapshot(hub.root, [path])[0])
            except (AgentError, ValueError, OSError) as exc:
                shown.append(None)
                errors.append(str(exc) if isinstance(exc, (AgentError, ValueError)) else _os_message(exc))
    watcher = getattr(h.server, 'watcher', None)
    if watcher is not None:
        watcher.follow([ref['name'] for ref in shown if ref])
    return {'images': shown, 'errors': errors}


@route('GET', r'/api/images/(?P<sha>[a-f0-9]{64})')
def image_snapshot(h, body, sha):
    hub = h.server.hub
    with hub.uploads.publication:
        data, mime = images.read(hub.root, sha)
    h.send_bytes(200, data, mime, [('Cache-Control', 'private, no-store'),
                                  ('Content-Disposition', 'inline')])
    return Streamed


_RECORD_FIELDS = ('id', 'job_id', 'chat_id', 'scope', 'folder', 'mode', 'kind', 'status', 'direction', 'qualifiers',
                  'summary', 'created_at', 'evidence')


def _record_page(view):
    """The fields the interface reads. The question of a literature review is sent in full with its first
    source; its other sources carry the opening words, which is all the interface shows beside a source."""
    told, entries = set(), []
    for entry in view['entries']:
        job, text = (entry['folder'], entry['job_id']), entry['task']['text']
        room = 200 if entry['kind'] == 'source' and job in told else 2000
        told.add(job)
        task = {'text': text[:room], 'text_truncated': True} if len(text) > room else {'text': text}
        documents = [{'document_id': doc['document_id'], 'title': doc.get('title') or '',
                      'passages': [{'range': passage['range'], 'label': passage.get('label') or ''}
                                   for passage in doc['passages']]} for doc in entry['documents']]
        entries.append({**{field: entry[field] for field in _RECORD_FIELDS}, 'task': task, 'documents': documents})
    return {'scope': view['scope'], 'entries': entries, 'scopes': view['scopes']}


@route('GET', '/api/index')
def research_index(h, body):
    from ..project_index import digest
    if set(h.query) - {'chat', 'project'} or any(len(values) != 1 for values in h.query.values()):
        raise ValueError('Use one chat or project identifier')
    page = _record_page(store.index_view(h.server.hub.root, findings=True,
                                         **{key: values[0] for key, values in h.query.items()}))
    revision = digest(json.dumps(page, ensure_ascii=False, sort_keys=True))[:32]
    headers = [('Cache-Control', 'no-store'), ('ETag', f'"{revision}"')]
    known = [tag.strip().removeprefix('W/') for tag in h.headers.get('If-None-Match', '').split(',')]
    if f'"{revision}"' in known:
        # The record the client holds is current: no body.
        h.send_response(304)
        h.security_headers()
        for key, value in headers:
            h.send_header(key, value)
        h.end_headers()
    else:
        h.send_bytes(200, json.dumps({'revision': revision, **page}, ensure_ascii=False).encode('utf-8'),
                     'application/json; charset=utf-8', headers)
    return Streamed


@route('GET', '/api/proofs')
def proofs(h, body):
    return {'jobs': store.list_proofs(h.server.hub.root, h.active('proof'))}


@route('POST', '/api/proofs')
def proof_start(h, body):
    unknown = set(body) - {'model', 'goal', 'source_files', 'rounds', 'tokens', 'seconds', 'solve_tokens', 'verify_tokens', 'ctx', 'queue', 'online', 'literature'}
    if unknown:
        raise ValueError('Unknown proof options: ' + ', '.join(sorted(unknown)))
    task = h.server.hub.start_proof(
        _text(body, 'goal'), source_files=_files(body),
        rounds=_int(body, 'rounds', 1, MAX_ADD_ROUNDS), tokens=_int(body, 'tokens', 512),
        seconds=_seconds(body, 'seconds'), solve_tokens=_int(body, 'solve_tokens', 128, MAX_ADD_TOKENS),
        verify_tokens=_int(body, 'verify_tokens', 128, MAX_ADD_TOKENS), ctx=_int(body, 'ctx', 2048),
        model=body.get('model'), queue=bool(_flag(body, 'queue')))
    return {'task': task.summary(), 'id': task.target}


def _owner_task(hub, job_id):
    """The live carrier of the run that owns a job: the turn task for a delegated run, the Task of a card or page run."""
    owner = hub.runs.job_owner(job_id)
    if owner is None:
        return None
    carrier = runs.owner(owner[2]) if not isinstance(owner[2], str) else hub.runs.live_step(owner[0])
    if carrier is None or not hasattr(carrier, 'summary'):
        return None
    try:
        chat = store.load_chat(hub.root, owner[0])
    except (ValueError, OSError, store.NotFound):
        return None
    with hub._lock:
        summary = carrier.summary()
    return {**summary, 'chat': owner[0], 'title': chat.get('title') or summary.get('title') or ''}


def _chat_hint(h):
    value = (h.query.get('chat') or [None])[0]
    return value if isinstance(value, str) and store._ID.fullmatch(value) else None


def _job_run(h, result, kind, id):
    """The run of a conversation job (6.5 of the stage-1 specification) and its conversation's page state."""
    hub = h.server.hub
    result['owner_task'] = _owner_task(hub, id)
    result['run'], result['conversation_state'] = hub.job_view(kind, id, _chat_hint(h))
    return result


def _resume_options(body):
    version, chat = body.get('version'), body.get('chat')
    if version is not None and (type(version) is not int or version < 0):
        raise ValueError('version must be a nonnegative integer')
    if chat is not None and (not isinstance(chat, str) or not store._ID.fullmatch(chat)):
        raise ValueError('Invalid conversation ID')
    return version, chat


@route('GET', '/api/proofs/' + UUID)
def proof(h, body, id):
    result = store.proof_detail(h.server.hub.root, id, h.active('proof'))
    return _job_run(h, result, 'proof', id)


@route('POST', '/api/proofs/' + UUID + '/resume')
def proof_resume(h, body, id):
    unknown = set(body) - {'queue', 'add_tokens', 'add_seconds', 'add_rounds', 'version', 'chat'}
    if unknown:
        raise ValueError('Unknown resume options: ' + ', '.join(sorted(unknown)))
    version, chat = _resume_options(body)
    result = h.server.hub.resume_job('proof', id, version=version, chat_hint=chat, queue=bool(_flag(body, 'queue')),
                                     additions={'tokens': _int(body, 'add_tokens', 0, MAX_ADD_TOKENS) or 0,
                                                'seconds': _added_seconds(body, 'add_seconds'),
                                                'rounds': _int(body, 'add_rounds', 0, MAX_ADD_ROUNDS) or 0})
    return {'task': result['task'], 'id': id, 'conversation_state': result['state']}


@route('DELETE', '/api/proofs/' + UUID)
def proof_delete(h, body, id):
    return h.server.hub.delete_proof(id)


@route('GET', '/api/proofs/' + UUID + '/report')
def proof_report(h, body, id):
    return store.proof_report(h.server.hub.root, id)


@route('GET', '/api/proofs/' + UUID + '/sources')
def proof_sources(h, body, id):
    return {'sources': store.proof_sources(h.server.hub.root, id)}


@route('GET', '/api/proofs/' + UUID + '/artifacts/(?P<name>[A-Za-z0-9_.-]+)')
def proof_artifact(h, body, id, name):
    return store.proof_artifact(h.server.hub.root, id, name)


@route('GET', '/api/proofs/' + UUID + '/stream/(?P<name>[A-Za-z0-9_.-]+)')
def proof_stream(h, body, id, name):
    return store.proof_stream(h.server.hub.root, id, name, h.offset())


@route('GET', '/api/research')
def researches(h, body):
    return {'jobs': store.list_research(h.server.hub.root, h.active('research'))}


@route('POST', '/api/research')
def research_start(h, body):
    variant = body.get('variant')
    if variant is not None and variant not in ('quick', 'review', 'journal', 'typos'):
        raise ValueError('variant must be quick, review or typos (journal, the former detailed review, is the review)')
    target = body.get('target') or ''
    if not isinstance(target, str):
        raise ValueError('The review target must be text')
    task = h.server.hub.start_research(
        body.get('kind'), _text(body, 'goal'), source_files=_files(body), variant=variant, target=target,
        rounds=_int(body, 'rounds', 1, UNLIMITED_SOURCE), tokens=_int(body, 'tokens', 1024),
        input_tokens=_int(body, 'input_tokens', 2048), seconds=_seconds(body, 'seconds'),
        requests=_int(body, 'requests', 0, UNLIMITED_SOURCE), chars=_int(body, 'chars', 1000, UNLIMITED_SOURCE),
        model=body.get('model'), queue=bool(_flag(body, 'queue')))
    return {'task': task.summary(), 'id': task.target}


@route('GET', '/api/research/' + UUID)
def research(h, body, id):
    result = store.research_detail(h.server.hub.root, id, h.active('research'), compact=h.query.get('compact') == ['1'])
    result = _job_run(h, result, 'research', id)
    result['server_input_limit'] = h.server.hub.extension_limit('research', 'input_tokens', bool(result['run']))
    return result


@route('POST', '/api/research/' + UUID + '/resume')
def research_resume(h, body, id):
    if body.get('add_rounds') is not None:
        raise ValueError('add_rounds applies only to proofs')
    if body.get('add_seconds') is not None and body.get('additional_seconds') is not None:
        raise ValueError('Give add_seconds or additional_seconds, not both')
    seconds = _added_seconds(body, 'add_seconds') or _seconds(body, 'additional_seconds') or 0
    version, chat = _resume_options(body)
    result = h.server.hub.resume_job('research', id, version=version, chat_hint=chat, queue=bool(_flag(body, 'queue')),
                                     additions={'seconds': seconds,
                                                'tokens': _int(body, 'add_tokens', 0, MAX_ADD_TOKENS) or 0,
                                                'input_tokens': _int(body, 'add_input_tokens', 0, MAX_ADD_TOKENS) or 0,
                                                'remove_input_limit': bool(_flag(body, 'remove_input_limit'))})
    return {'task': result['task'], 'id': id, 'conversation_state': result['state']}


@route('GET', '/api/research/' + UUID + '/review-evidence')
def review_evidence(h, body, id):
    return {'items': store.review_evidence(h.server.hub.root, id)}


@route('GET', '/api/research/' + UUID + '/sources')
def research_sources(h, body, id):
    return {'sources': store.research_sources(h.server.hub.root, id)}


@route('GET', '/api/research/' + UUID + '/artifacts/(?P<name>[A-Za-z0-9_.-]+)')
def research_artifact(h, body, id, name):
    return store.research_artifact(h.server.hub.root, id, name)


@route('GET', '/api/research/' + UUID + '/stream/(?P<name>[A-Za-z0-9_.-]+)')
def research_stream(h, body, id, name):
    return store.research_artifact(h.server.hub.root, id, name, h.offset())


@route('GET', '/api/chats')
def chats(h, body):
    hub = h.server.hub
    query = (h.query.get('q') or [''])[0].strip()
    if len(query) > 200:
        raise ValueError('Search for at most 200 characters')
    search = {} if query else None
    rows = store.list_chats(hub.root, hub.base, query=query or None, search=search, live=hub.runs.live_check)
    live = {t.target for t in hub.active_tasks() if t.kind == 'chat'}
    for row in rows:
        if row['id'] not in live:
            row['agent_statuses'] = []
    return {'chats': rows, **({'truncated': True} if search and search.get('truncated') else {})}


@route('POST', '/api/chats')
def chat_create(h, body):
    hub = h.server.hub
    think = _flag(body, 'think')
    chat = store.create_chat(hub.root, body.get('mode'), (not hub.args.no_think) if think is None else think,
                             hub.selected_model(body.get('model')), project_id=body.get('project_id'))
    hub.bus.publish('chat_saved', chat=chat['id'])
    return _chat_view(chat, hub.root)


@route('POST', '/api/notes/chat')
def notes_chat(h, body):
    """The conversation of a Markdown file or another text file of the open folder (`path`, relative to it), created on
    first use in the file's project (a new one for a file outside any project): the file viewer's Ask sends its
    questions there."""
    hub = h.server.hub
    placement, project = body.get('placement'), body.get('project')
    if placement is not None and placement not in store.PLACEMENTS:
        raise ValueError('placement is new, existing or none')
    chat, choice = hub.notes_chat(body.get('path'), placement, project)
    # A file in no project: the viewer asks where its conversation goes (a new project, an existing one, or none).
    return {'choose': choice} if choice else _chat_view(chat, hub.root)


@route('GET', '/api/chats/' + UUID + r'/experiments/(?P<experiment>exp-\d{8}-\d{6}-[0-9a-f]{6})')
def chat_experiment(h, body, id, experiment):
    return store.saved_chat_experiment(h.server.hub.root, id, experiment)


@route('GET', '/api/chats/' + UUID + '/share-export')
def chat_share_export(h, body, id):
    from . import chat_share
    if h.headers.get('X-SH-Share-Export') != '1':
        raise store.NotFound('Unknown route')
    root = h.server.hub.root
    chat = store.load_chat(root, id)
    with tempfile.TemporaryFile() as stream:
        try:
            size = chat_share.export(root, chat, _chat_view(chat, root), _investigation_view, stream, base=h.server.hub.base)
        except chat_share.ShareTooLarge as exc:
            h.error(413, str(exc))
            return Streamed
        stream.seek(0)
        h.send_response(200)
        h.send_header('Content-Type', 'application/zip')
        h.send_header('Content-Length', str(size))
        h.send_header('Cache-Control', 'private, no-store')
        h.security_headers()
        h.end_headers()
        shutil.copyfileobj(stream, h.wfile, 64 * 1024)
    return Streamed


@route('GET', '/api/chats/' + UUID + '/checks/' + UUID.replace('P<id>', 'P<job_id>'))
def chat_check_report(h, body, id, job_id):
    return store.saved_chat_check(h.server.hub.root, id, job_id)


@route('GET', '/api/chats/' + UUID + '/answers/' + UUID.replace('P<id>', 'P<answer_id>'))
def chat_answer(h, body, id, answer_id):
    return store.saved_chat_answer(h.server.hub.root, id, answer_id, include_web_sources=True)


@route('GET', '/api/chats/' + UUID + '/revisions/' + UUID.replace('P<id>', 'P<revision>'))
def chat_revision(h, body, id, revision):
    """A file a Revise worker changed: its list of changes, the diff, and where the file stands now."""
    store.load_chat(h.server.hub.root, id)  # the conversation exists; its versions are in its own folder
    try:
        return revisions.view(h.server.hub.root, id, revision)
    except FileNotFoundError:
        raise store.NotFound(revisions.SUPERSEDED) from None  # a later version of the file replaced its pair


@route('POST', '/api/chats/' + UUID + '/revisions/' + UUID.replace('P<id>', 'P<revision>') + '/revert')
def chat_revision_revert(h, body, id, revision):
    """Put the file back as it was before the revision, right after its turn; refused (409) if the file changed
    since, unless force is true. With block (a number from the diff's rows) and expected (the digest the diff was
    read with), only that changed block."""
    block, expected = body.get('block'), body.get('expected')
    if block is not None and (type(block) is not int or not isinstance(expected, str)):
        raise ValueError('block is the number of a changed block, and expected the digest of the file it was read from')
    return h.server.hub.revert_revision(id, revision, force=body.get('force') is True, block=block, expected=expected)


def _offset(h, key='offset'):
    """The first row (or Word paragraph) of an Office viewer page."""
    try:
        offset = int((h.query.get(key) or ['0'])[0])
    except ValueError:
        offset = -1
    if offset < 0:
        raise ValueError('The preview offset must be a nonnegative integer')
    return offset


@route('GET', '/api/chats/' + UUID + r'/office/(?P<artifact>[0-9a-f]{32})')
def chat_office(h, body, id, artifact):
    from . import office
    root = h.server.hub.root
    store.load_chat(root, id)
    name, data, mime = office.download(root, id, artifact)
    inline = mime == 'application/pdf' and (h.query.get('view') or [''])[0] == '1'
    disposition = f"{'inline' if inline else 'attachment'}; filename*=UTF-8''{quote(name)}"
    h.send_bytes(200, data, mime, [('Content-Disposition', disposition), ('Cache-Control', 'private, no-store')],
                 csp=not inline, frame=inline)
    return Streamed


@route('GET', '/api/chats/' + UUID + r'/office/(?P<artifact>[0-9a-f]{32})/pages')
def chat_office_pages(h, body, id, artifact):
    """A Word or Excel deliverable as its printed pages (a PDF made by LibreOffice), for the viewer."""
    from . import office
    root = h.server.hub.root
    store.load_chat(root, id)
    name, data = office.output_pages(root, id, artifact)
    h.send_bytes(200, data, 'application/pdf', [('Content-Disposition', f"inline; filename*=UTF-8''{quote(name)}.pdf"),
                                                 ('Cache-Control', 'private, no-store')], csp=False, frame=True)
    return Streamed


@route('GET', '/api/chats/' + UUID + r'/office/(?P<artifact>[0-9a-f]{32})/view')
def chat_office_view(h, body, id, artifact):
    """A page of a Word or Excel deliverable for the viewer: the rows after `offset` of one sheet."""
    from . import office
    root = h.server.hub.root
    store.load_chat(root, id)
    return {'office': office.view(root, id, artifact, sheet=(h.query.get('sheet') or [None])[0],
                                  offset=_offset(h), column_offset=_offset(h, 'column_offset'))}


@route('GET', '/api/chats/' + UUID)
def chat(h, body, id):
    from . import office
    hub = h.server.hub
    saved = store.load_chat(hub.root, id)
    result = _chat_view(saved, hub.root)
    # The runs' effective states with this process's carriers (the view above reads every record as live).
    if saved['mode'] == 'free':
        result['conversation_state'] = hub.conversation_state(id, saved)
        result['run_states'] = _run_states(saved, lambda record: hub.runs.live_check(saved, record))
        result['unsaved_replies'] = store.unsaved_replies(saved, result['conversation_state']['step']['chain'])
    result['office_outputs'] = office.outputs(hub.root, id)
    result['math_macros'] = store.chat_macros(hub.root, saved, hub.base)
    snapshot = hub.snapshot()
    result['queued_followup'] = None  # follow-ups are ordinary messages now: saved at once, answered in turn
    if any(task['target'] == id and task['state'] == 'queued' and task.get('kind') == 'chat' for task in snapshot['queue']):
        # A queued turn has not saved its state yet: the previous turn's status would show (B8).
        result['assistant_status'], result['assistant_resumable'], result['assistant_progress'] = 'queued', False, None
    elif result['assistant_status'] == 'running':
        tasks = [entry['task'] for entry in snapshot['tasks']] + snapshot['queue']
        if not any(task['target'] == id and task['state'] in ('starting', 'running', 'pausing', 'queued') for task in tasks):
            result['assistant_status'] = 'paused'
            result['waiting_for_results'] = []
            turn = (saved.get('assistant_state') or {}).get('id')
            for lane in result['agents']:
                if lane['turn_id'] == turn and lane['status'] in ('running', 'waiting'):
                    lane['status'] = 'stopped'
            if result['investigation'] and store.investigation_chain(saved) is not None:
                from ..investigation import TERMINAL
                result['investigation']['can_stop'] = result['investigation']['phase'] not in TERMINAL
                for step in result['investigation']['tasks']:
                    if step['status'] == 'running':  # its worker died with the process (a graceful stop says so itself)
                        step['status'] = 'interrupted'
            tokens = result['assistant_budget']['tokens']
            tokens['uncertain'] += tokens['reserved']
            tokens['reserved'] = 0
    for lane in result.get('agents') or []:
        run = lane.get('run')
        seen = (result.get('run_states') or {}).get(run['id']) if run else None
        if seen is not None:  # a lane with a run takes its state from the run's effective state
            lane['run'] = {**run, **{key: seen[key] for key in ('state', 'reason', 'error', 'stop_requested')}}
            lane['status'] = RUN_STATUS.get(seen['state'], lane['status'])
        # What its model is doing now ('thinking' or 'writing'), from the worker itself: never a saved fact.
        lane['stage'] = hub.stages.get(lane['id']) if lane['status'] == 'running' else None
    return result


@route('DELETE', '/api/chats/' + UUID)
def chat_delete(h, body, id):
    return h.server.hub.delete_chat(id)


@route('POST', '/api/chats/' + UUID + '/title')
def chat_title(h, body, id):
    hub = h.server.hub
    saved = store.set_chat_title(hub.root, id, _text(body, 'title', 120))
    hub.bus.publish('chat_saved', chat=id)
    return _chat_view(saved, hub.root)


@route('POST', '/api/chats/' + UUID + '/block-file', body_limit=VIEW_SAVE_BODY)
def chat_block_file(h, body, id):
    """Create file: a code block of one of this conversation's replies saved as a new file of its folder."""
    return h.server.hub.block_to_folder(id, body.get('name'), body.get('text'))


@route('POST', '/api/chats/' + UUID + '/project')
def chat_project(h, body, id):
    hub = h.server.hub
    if 'project_id' not in body:
        raise ValueError('Give project_id: a project ID, or null to remove the conversation from its project')
    return _chat_view(hub.set_chat_project(id, body['project_id']), hub.root)


@route('POST', '/api/chats/' + UUID + '/settings')
def chat_settings(h, body, id):
    hub = h.server.hub
    think = _flag(body, 'think')
    samples = _int(body, 'samples', 1, MAX_EXPLORE_SAMPLES)
    if think is None and samples is None:
        if _flag(body, 'online') is True:  # Old clients explicitly enabling search need no state change.
            return _chat_view(store.load_chat(hub.root, id), hub.root)
        raise ValueError('Give think as true or false, or samples as a whole number')
    return _chat_view(store.update_chat_settings(hub.root, id, think=think, samples=samples), hub.root)


@route('POST', '/api/chats/' + UUID + '/messages')
def chat_message(h, body, id):
    store.admit(h.server.hub.root, id)
    task = h.server.hub.chat(id, _text(body, 'content'), files=_files(body, 'files'),
                             model=body.get('model'), queue=bool(_flag(body, 'queue')), reasoning_effort=body.get('reasoning_effort'),
                             upload_ids=_files(body, 'upload_ids'))
    return {'task': task.summary()}


@route('POST', '/api/chats/' + UUID + '/repository-passage', desktop=True)
def repository_passage(h, body, id):
    return h.server.hub.desktop_command.passage(id, _text(body, 'ref'))


@route('POST', '/api/chats/' + UUID + '/repository-changes', desktop=True)
def repository_changes(h, body, id):
    return h.server.hub.desktop_command.changes.redeem(id, _text(body, 'ticket'))


@route('POST', '/api/chats/' + UUID + '/route-code', desktop=True)
def code_route(h, body, id):
    if not (body.get('desktop_submission') and isinstance(body.get('desktop_inspection'), dict)
            and body['desktop_inspection'].get('intent') in ('inspect', 'plan', 'review', 'edit', 'edit_only')
            and not any(body.get(k) is not None for k in ('answers', 'mode_call', 'button', 'notes'))):
        raise ValueError('Send Code requests from the linked folder with a fresh selection.')
    return chat_route(h, body, id, code=True)


@route('POST', '/api/chats/' + UUID + '/route')
def chat_route(h, body, id, *, code=False):
    if 'desktop_inspection' in body and not code and h.server.hub.desktop_command is not None:
        raise ValueError('Use the selected Code request.')
    answers = questions.checked(body.get('answers'))
    if answers is not None:
        # A Desktop receipt covers the original, unnormalized answers and model settings.
        native = h.server.hub.desktop_command is not None and 'desktop_submission' in body
        allowed = {'answers', 'model', 'reasoning_effort'}
        if native:
            allowed.add('desktop_submission')
        if set(body) - allowed:
            raise ValueError('The answers to a card of questions are sent alone.')
        store.admit(h.server.hub.root, id)
        posted = h.server.hub.post_message(id, '', model=body.get('model'),
                                           reasoning_effort=body.get('reasoning_effort'), answers=answers,
                                           **({'desktop_submission': body} if native else {}))
        return {'ok': True, 'chain': posted['chain'], 'task': posted['task'].summary(),
                'waiting_for_reply': posted['waiting_for_reply']}
    content, mode = validated_mode_call(_text(body, 'content'), body.get('mode_call'), _files(body, 'files'))
    # A button of the interface says which one it is as data, beside the text shown as the user's message.
    button = body.get('button')
    if button is not None and (button not in TURN_BUTTONS or mode is not None):
        raise ValueError('Unknown button')
    _flag(body, 'queue')  # accepted and ignored: a message is always saved and answered in turn
    store.admit(h.server.hub.root, id)
    posted = h.server.hub.post_message(id, content, _files(body, 'files'), required_mode=mode,
                                       required_effort=(body.get('mode_call') or {}).get('effort'), model=body.get('model'),
                                       bare_call=bare_mode_call(_text(body, 'content'), body.get('mode_call')),
                                       reasoning_effort=body.get('reasoning_effort'), upload_ids=_files(body, 'upload_ids'),
                                       button=button, quotes=quotes.checked(body.get('quotes'), id),
                                       quote_only=_files(body, 'quote_only') if 'quote_only' in body else None,
                                       notes_anchor=notes.checked_anchor(body.get('notes')),
                                       **({'desktop_submission': body} if h.server.hub.desktop_command is not None
                                          and body.get('desktop_submission') else {}))
    return {'ok': True, 'chain': posted['chain'], 'task': posted['task'].summary(),
            'waiting_for_reply': posted['waiting_for_reply']}


@route('POST', '/api/chats/' + UUID + '/investigation/stop')
def investigation_stop(h, body, id):
    expected = body.get('investigation_id')
    if expected is not None and not isinstance(expected, str):
        raise ValueError('Invalid investigation ID')
    return h.server.hub.stop_investigation(id, expected)


def _version(body):
    version = body.get('version')
    if version is not None and (type(version) is not int or version < 0):
        raise ValueError('version must be a nonnegative integer')
    return version


@route('POST', '/api/chats/' + UUID + '/assistant/stop')
def assistant_stop(h, body, id):
    """The old Stop route: Stop all, version optional."""
    result = h.server.hub.control(id, 'stop', _version(body))
    return {'status': result.get('status'), 'state': result['state']}


@route('POST', '/api/chats/' + UUID + '/assistant/resume')
def assistant_resume(h, body, id):
    """The old Resume route: Resume all, version optional; `task` is the turn when it started (else null)."""
    result = h.server.hub.control(id, 'resume', _version(body))
    return {'task': result.get('task'), 'state': result['state']}


@route('POST', '/api/chats/' + UUID + '/step/stop')
def chat_step_stop(h, body, id):
    """The composer's Stop while a reply is being written (7.2 of the stage-2 specification); 409 when none is."""
    return h.server.hub.stop_step(id)


@route('GET', '/api/chats/' + UUID + '/state')
def chat_state(h, body, id):
    return h.server.hub.conversation_state(id)


@route('POST', '/api/chats/' + UUID + '/pause-all')
def chat_pause_all(h, body, id):
    return h.server.hub.control(id, 'pause', _version(body))


@route('POST', '/api/chats/' + UUID + '/resume-all')
def chat_resume_all(h, body, id):
    result = h.server.hub.control(id, 'resume', _version(body))
    return {'state': result['state'], 'task': result.get('task')}


@route('POST', '/api/chats/' + UUID + '/stop-all')
def chat_stop_all(h, body, id):
    return h.server.hub.control(id, 'stop', _version(body))


@route('POST', '/api/chats/' + UUID + r'/routes/(?P<index>\d{1,6})/start')
def route_start(h, body, id, index):
    raw = body.get('limits') or {}
    if not isinstance(raw, dict):
        raise ValueError('limits must be an object')
    limits = {key: value for key, value in (
        ('rounds', _int(raw, 'rounds', 1, MAX_ADD_ROUNDS)), ('tokens', _int(raw, 'tokens', 512)),
        ('solve_tokens', _int(raw, 'solve_tokens', 128, MAX_ADD_TOKENS)),
        ('verify_tokens', _int(raw, 'verify_tokens', 128, MAX_ADD_TOKENS)),
        ('input_tokens', _int(raw, 'input_tokens', 2048)), ('seconds', _seconds(raw, 'seconds')),
        ('requests', _int(raw, 'requests', 0, UNLIMITED_SOURCE)), ('chars', _int(raw, 'chars', 1000, UNLIMITED_SOURCE))) if value is not None}
    store.admit(h.server.hub.root, id)
    task = h.server.hub.start_route(id, int(index), body.get('mode'), _text(body, 'request'),
                                    _files(body, 'files'), limits, model=body.get('model'))
    return {'task': task.summary()}


@route('POST', '/api/chats/' + UUID + r'/routes/(?P<index>\d{1,6})/cancel')
def route_cancel(h, body, id, index):
    result = h.server.hub.cancel_route(id, int(index))
    return result if isinstance(result, dict) else {'task': result.summary()}


@route('POST', '/api/chats/' + UUID + r'/runs/(?P<rid>r\d{1,6})')
def run_action(h, body, id, rid):
    """A run card's button (Start now, Start after the current work, Dismiss, Run now, Cancel) with the run's
    version; 409 with the conversation state and its run states when it no longer applies."""
    action = body.get('action')
    if not isinstance(action, str):
        raise ValueError('action must be a string')
    version = _version(body)
    if version is None:
        raise ValueError('version is required')
    if action in ('start', 'start_after'):
        # New work; Run now, Cancel and Dismiss act on work the conversation already has.
        store.admit(h.server.hub.root, id)
    return h.server.hub.run_action(id, rid, action, version, model=body.get('model'),
                                   reasoning_effort=body.get('reasoning_effort'))


@route('POST', '/api/chats/' + UUID + r'/routes/(?P<index>\d{1,6})/dismiss')
def route_dismiss(h, body, id, index):
    return {'item': h.server.hub.dismiss_route(id, int(index))}


@route('POST', '/api/queue/(?P<task>[0-9a-f]{12})/cancel')
def queue_cancel(h, body, task):
    return {'task': h.server.hub.cancel_queued(task).summary()}


@route('GET', '/api/folders')
def folders(h, body):
    hub = h.server.hub
    return {**store.list_folders(hub.base, (h.query.get('path') or [''])[0]),
            'current': hub.root.relative_to(hub.base).as_posix() if hub.root != hub.base else '',
            'recent': store.recent_folders(hub.base)}


@route('POST', '/api/folders')
def folder_create(h, body):
    path = body.get('path') or ''
    return {'path': store.create_folder(h.server.hub.base, path, body.get('name'))}


@route('POST', '/api/workspace')
def workspace_open(h, body):
    path = body.get('path')
    if not isinstance(path, str):
        raise ValueError('Give the folder path relative to the interface root')
    target = store.resolve_folder(h.server.hub.base, path)
    if projects.holds_projects(target):
        raise ValueError('This folder holds the files of your projects. Open the project from the conversation list instead.')
    project = projects.folder_label(target)
    if project:
        raise ValueError(f'This folder holds the files of the project “{project["name"]}”. '
                         'Open the project from the conversation list instead; opening it as a folder would start an empty workspace inside it.')
    h.server.switch(path)
    return {'workspace': str(h.server.hub.root)}


@route('GET', '/api/settings')
def settings(h, body):
    return store.load_settings(h.server.hub.root)


@route('POST', '/api/settings')
def settings_save(h, body):
    return store.save_settings(h.server.hub.root, body.get('read'))


@route('GET', '/api/personalization')
def preferences(h, body):
    return personalization.load(h.server.hub.base)


@route('POST', '/api/personalization')
def preferences_save(h, body):
    hub = h.server.hub
    value = personalization.save(hub.base, instructions=body.get('instructions'), macros=body.get('macros'),
                                 revision=body.get('revision'), typo_words=body.get('typo_words'))
    hub.bus.publish('personalization')
    return value


def _notes_folder(hub, scope, project):
    """Where one scope's notes are kept. A project's notes are reachable only while the project is listed."""
    if scope == 'user':
        return memory.user_notes(hub.base)
    if scope != 'project':
        raise ValueError('The scope is user or project')
    try:
        projects.read_project(hub.root, project)
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None
    return memory.project_notes(hub.root, project)


def _note(function, hub, body):
    try:
        return function(_notes_folder(hub, body.get('scope'), body.get('project')), body.get('name'))
    except FileNotFoundError as exc:
        raise store.NotFound(str(exc)) from None


@route('GET', '/api/memory')
def memory_overview(h, body):
    """The Assistant's notes: the user's, then each listed project's, with whether notes are switched on. Notes that
    cannot be read are listed too, with `problem`, so that the user can delete them; `problem` on the whole says the
    switches themselves cannot be read (memory.load_settings)."""
    hub = h.server.hub
    settings = memory.load_settings(hub.base)
    return {**settings, 'user': memory.notes(memory.user_notes(hub.base), unreadable=True),
            'projects': [{'id': project['id'], 'name': project['name'],
                          'notes': memory.notes(memory.project_notes(hub.root, project['id']), unreadable=True)}
                         for project in projects.list_projects(hub.root)]}


@route('GET', '/api/memory/problems')
def memory_problems(h, body):
    """What of the user's preferences cannot be read (Hub.preference_problems): the interface warns until it is fixed."""
    return {'problems': h.server.hub.preference_problems()}


@route('POST', '/api/memory/settings')
def memory_settings(h, body):
    hub = h.server.hub
    value = memory.save_settings(hub.base, enabled=body.get('enabled'), projects_off=body.get('projects_off'))
    hub.restart_review()  # a review running when notes go off stops at once, without spending a call to find out
    hub.bus.publish('memory')
    return value


@route('POST', '/api/memory/read')
def memory_read(h, body):
    return _note(memory.read, h.server.hub, body)


@route('POST', '/api/memory/save')
def memory_save(h, body):
    """The user's own edit of a note, or a note they write themselves (`revision` '' for a new one)."""
    hub = h.server.hub
    folder = _notes_folder(hub, body.get('scope'), body.get('project'))
    value = memory.write(folder, body.get('name'),
                         description=body.get('description'), kind=body.get('type'), text=body.get('text'),
                         revision=body.get('revision') if isinstance(body.get('revision'), str) else '', by='user')
    # The user's own edit has no Undo here: the version it replaced, which may be what they just took out, is not kept.
    try:
        memory.erase(folder, body.get('name'), value.get('revision'))
    except (OSError, ValueError):
        pass  # kept until the application starts again (Hub.start_memory)
    hub.restart_review()
    hub.bus.publish('memory')
    return value


def _revision(body):
    """The version of a note the user's editor loaded, or None from a client that does not send it."""
    return body.get('revision') if isinstance(body.get('revision'), str) else None


def _mark_removed(hub, body, chat, revision=None):
    """Mark the lines of the conversation that announced this note as undone: the review after a turn never saves
    again what the user removed (memory_review), and the line no longer offers Undo."""
    if isinstance(chat, str) and chat:
        try:
            if store.mark_memory_undone(hub.root, chat, body.get('scope'), body.get('project') if body.get('scope') == 'project'
                                        else None, body.get('name'), revision):
                hub.bus.publish('chat_saved', chat=chat)
        except (OSError, ValueError, store.NotFound):
            pass  # the conversation is gone: nothing to mark


@route('POST', '/api/memory/delete')
def memory_delete(h, body):
    hub = h.server.hub
    try:
        note = _note(memory.read, hub, body)
    except memory.Unreadable:
        note = {'chat': ''}  # a note that cannot be read (Memory page, `problem`) is deleted all the same
    # The user's own Delete erases the text at once: nothing of it is kept for an undo.
    _note(lambda folder, name: memory.remove(folder, name, revision=_revision(body), keep=False), hub, body)
    _mark_removed(hub, body, note['chat'])
    hub.restart_review()
    hub.bus.publish('memory')
    return {'deleted': True}


@route('POST', '/api/memory/promote')
def memory_promote(h, body):
    """The user moves a note into the file they write themselves: their standing instructions for a note about
    them, the project notebook for a project's note. Only the user does this; the Assistant never writes those files."""
    hub = h.server.hub
    scope, project = body.get('scope'), body.get('project')
    folder = _notes_folder(hub, scope, project)
    try:
        note = memory.read(folder, body.get('name'))
    except FileNotFoundError as exc:
        raise store.NotFound(str(exc)) from None
    if _revision(body) not in (None, note['revision']):
        raise memory.StaleNote('This note changed in the meantime. Reopen it to load the saved version.')
    if scope == 'user':
        try:
            memory.read_instructions(hub.base)
        except memory.Unreadable as exc:
            # Adding to a file that cannot be read would replace it with this note alone.
            raise ValueError(f'{exc}. Fix or remove it before moving a note into your instructions.') from None
        current = personalization.load(hub.base)
        personalization.save(hub.base, macros=current['macros'], revision=current['revision'],
                             instructions='\n\n'.join(part for part in (current['instructions'].rstrip(), note['text'].strip()) if part))
        hub.bus.publish('personalization')
    else:
        current = projects.read_project(hub.root, project)
        hub.update_project(project, revision=current['revision'],
                           notes='\n\n'.join(part for part in (current['notes'].rstrip(), note['text'].strip()) if part))
        hub.bus.publish('projects')
    memory.remove(folder, body.get('name'), revision=note['revision'], keep=False)  # its text is in the user's file now
    hub.restart_review()
    hub.bus.publish('memory')
    return {'moved': True}


@route('POST', '/api/memory/undo')
def memory_undo(h, body):
    """Put back what the last change of this note replaced (the Undo of a "Saved to memory" line)."""
    hub = h.server.hub
    try:
        exists = memory.undo(_notes_folder(hub, body.get('scope'), body.get('project')), body.get('name'), _revision(body))
    except (FileNotFoundError, store.NotFound, memory.StaleNote) as exc:
        # This Undo is no longer possible: what it needed was erased (the conversation went on, or the application
        # started again), the note changed again since, or its project was deleted. The line stops offering it.
        chat = body.get('chat')
        try:
            if isinstance(chat, str) and chat and store.mark_memory_expired(hub.root, chat, [(
                    body.get('scope'), body.get('project') if body.get('scope') == 'project' else None,
                    body.get('name'), _revision(body))]):
                hub.bus.publish('chat_saved', chat=chat)
        except (OSError, ValueError, store.NotFound):
            pass
        if isinstance(exc, memory.StaleNote):
            raise
        raise store.NotFound(str(exc)) from None
    _mark_removed(hub, body, body.get('chat'), _revision(body))
    hub.restart_review()
    hub.bus.publish('memory')
    return {'exists': exists}


def _notes_on(hub, scope=None, project=None):
    """Refuse an import while the user has notes switched off, everywhere or for the project it would go to."""
    settings = memory.load_settings(hub.base)
    if not settings['enabled'] or (scope == 'project' and project in settings['projects_off']):
        raise ValueError('Notes are switched off' + (' for this project' if settings['enabled'] else '')
                         + '. Switch them on to import notes.')


@route('POST', '/api/memory/import/propose')
def memory_import_propose(h, body):
    """Notes proposed from a memory file of another assistant, for the user to tick. Nothing is saved here."""
    _notes_on(h.server.hub)
    return h.server.hub.propose_import(body.get('text'), body.get('model'))


@route('POST', '/api/memory/import/save')
def memory_import_save(h, body):
    """Save the proposals the user ticked, each as a new note marked as imported."""
    hub = h.server.hub
    _notes_on(hub, body.get('scope'), body.get('project'))
    folder = _notes_folder(hub, body.get('scope'), body.get('project'))
    chosen = body.get('notes')
    if not isinstance(chosen, list) or not chosen or not all(isinstance(note, dict) for note in chosen):
        raise ValueError('Tick the notes to import')
    saved = memory.import_notes(folder, [(note.get('description'), note.get('type'), note.get('text')) for note in chosen])
    hub.restart_review()
    hub.bus.publish('memory')
    return {'saved': len(saved)}


@route('POST', '/api/memory/export')
def memory_export(h, body):
    hub = h.server.hub
    data = memory.archive(hub.base, hub.root, projects.list_projects(hub.root))
    h.send_bytes(200, data, 'application/zip', [('Content-Disposition', 'attachment; filename="memories.zip"'),
                                              ('Cache-Control', 'private, no-store')])
    return Streamed


def _large_upload(query):
    """A PDF or ZIP upload is written to disk as it arrives: a scanned book is large."""
    name = (query.get('name') or [''])[0]
    return name.lower().endswith('.pdf') or zips.is_zip(name)


def _upload_zip(h, name, body):
    """Attach the files of a ZIP together, or none of them: they are drafts first, then saved in one publication when
    no message waits for them."""
    hub, project_id = h.server.hub, (h.query.get('project_id') or [''])[0]
    root, drafts, origins, left_out = hub.root, [], {}, []
    try:
        for base, data, paths in zips.files(name, body, left_out):
            try:
                drafts.append(hub.uploads.stage(root, project_id, base, data))
                origins[drafts[-1]['upload_id']] = zips.listed(paths)
            except FileNotFoundError:
                raise store.NotFound('Unknown project') from None
            except (ValueError, AgentError) as exc:
                left_out += [(path, str(exc)) for path in paths]
        if not drafts:
            raise ValueError('Nothing in this ZIP can be attached: ' + (zips.summary(left_out) or 'it holds no files') + '.')
        ids, missing = [draft['upload_id'] for draft in drafts], zips.summary(left_out)
        hub.uploads.from_zip(store.name_problem(name)[1], origins, missing)
        if (h.query.get('pending') or [''])[0] != '1':
            with hub.uploads.publish(root, [draft['path'] for draft in drafts], ids, lambda *_: None):
                for draft in drafts:
                    if 'image' in draft:
                        draft['image'] = images.snapshot(root, [draft['path']])[0]
            for draft in drafts:
                del draft['upload_id']
                hub.bus.publish('files', path=draft['path'])
    except BaseException:
        hub.uploads.discard([d['upload_id'] for d in drafts if 'upload_id' in d])
        raise
    return {'files': drafts, 'left_out': missing}


@route('POST', '/api/files/upload', raw=_large_upload,
       body_limit=lambda query: store.LOCAL_PDF_BYTES if _large_upload(query) else store.UPLOAD_BYTES)
def upload(h, body):
    name = (h.query.get('name') or [''])[0]
    if zips.is_zip(name):
        return _upload_zip(h, name, body)
    root = h.server.hub.root
    project_id = (h.query.get('project_id') or [''])[0]
    if (h.query.get('pending') or [''])[0] == '1':
        try:
            staged = h.server.hub.uploads.stage(root, project_id, name, body)
        except FileNotFoundError:
            raise store.NotFound('Unknown project') from None
        if encoding := store.upload_encoding(body):
            staged['note'] = f'Read as {encoding} text (the file starts with a byte-order mark); it is kept unchanged.'
        return staged
    try:
        folder = projects.read_project(root, project_id)['folder'] if project_id else ''
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None
    saved = store.save_upload(root / folder if folder else root, name, body, root=root)
    if folder:
        saved = folder + '/' + saved
    result = {'path': saved}
    if encoding := store.upload_encoding(body):
        result['note'] = f'Read as {encoding} text (the file starts with a byte-order mark); it is kept unchanged.'
    if images.is_image(saved):
        try:
            result['image'] = images.snapshot(root, [saved])[0]
        except (AgentError, ValueError, OSError):
            # Invalid image uploads must not accumulate as ordinary source files.
            (root / saved).unlink(missing_ok=True)
            raise
    h.server.hub.bus.publish('files', path=saved)
    return result


@route('POST', '/api/files/discard')
def upload_discard(h, body):
    h.server.hub.uploads.discard(_files(body, 'upload_ids'))
    return {'ok': True}


@route('POST', '/api/files/pending/renew')
def renew_uploads(h, body):
    hub = h.server.hub
    hub.uploads.renew(_files(body, 'upload_ids'), hub.root)
    return {'ok': True}


@route('GET', '/api/files/pending/' + UUID)
def preview_upload(h, body, id):
    hub = h.server.hub
    data, mime, name = hub.uploads.preview(id, hub.root)
    download = mime == 'application/octet-stream' or mime in store.OFFICE_MIME.values()
    disposition = f"{'attachment' if download else 'inline'}; filename*=UTF-8''{quote(name)}"
    headers = [('Content-Disposition', disposition), ('Cache-Control', 'no-store')]
    if isinstance(data, bytes):
        h.send_bytes(200, data, mime, headers, csp=download, frame=not download)
    else:  # a staged PDF, sent from this request's own descriptor of its file
        with data:
            h.send_file(data, mime, headers, csp=download, frame=not download)
    return Streamed


@route('GET', '/api/files/view')
def files_view(h, body):
    """A file for the viewer (path relative to the interface root), any supported preview, and the file it switches
    with (a LaTeX source and its PDF)."""
    hub = h.server.hub
    path = (h.query.get('path') or [''])[0]
    result = store.view_file(hub.base, path, sheet=(h.query.get('sheet') or [None])[0],
                             offset=_offset(h), column_offset=_offset(h, 'column_offset'),
                             publication=hub.uploads.publication)
    return {**result, **texsync.facts(hub.base, path, result)}


@route('POST', '/api/files/sync/forward')
def files_sync_forward(h, body):
    """From a line of a LaTeX source to its place in the PDF beside it; the saved source is compiled first (with
    SyncTeX) when needed, unless the viewer holds unsaved changes."""
    hub = h.server.hub
    result = texsync.forward(hub.base, body.get('path'), body.get('line'),
                             unsaved=body.get('unsaved') is True, rebuild=body.get('rebuild') is True,
                             confirmed_sha=body.get('pdf_sha'))
    if result['compiled']:
        hub.bus.publish('files', path=result['pdf'])
    return result


@route('POST', '/api/files/compile')
def files_compile(h, body):
    """Compile a saved LaTeX source, or the document it is a chapter of (`main`), into the PDF of the same name beside it
    (created when there is none); a PDF not built here is replaced only with `rebuild`."""
    hub = h.server.hub
    result = texsync.compile_any(hub.base, body.get('path'), *store.tex_reader(hub.base, {}, publication=hub.uploads.publication),
                                 main=body.get('main'), chosen=body.get('chosen') is True, rebuild=body.get('rebuild') is True,
                                 confirmed_sha=body.get('pdf_sha'), copy=body.get('copy') is True)
    if result['compiled']:
        hub.bus.publish('files', path=result['pdf'])
    return result


@route('POST', '/api/files/tex-mains', body_limit=VIEW_SAVE_BODY)
def files_tex_mains(h, body):
    """The documents a LaTeX file can be compiled in, read with the unsaved texts of the page (`drafts`); writes nothing."""
    hub, drafts = h.server.hub, body.get('drafts')
    if not isinstance(drafts, dict) or any(not isinstance(text, str) for text in drafts.values()):
        raise ValueError('drafts gives the unsaved text of each file by its path')
    return texsync.mains(hub.base, body.get('path'), *store.tex_reader(hub.base, drafts, publication=hub.uploads.publication),
                         main=body.get('main'))


@route('POST', '/api/files/sync/inverse')
def files_sync_inverse(h, body):
    """From a point of a page of a PDF to the line of its LaTeX source there."""
    hub = h.server.hub
    return texsync.inverse(hub.base, body.get('path'), body.get('page'), body.get('x'), body.get('y'),
                           body.get('fraction', 0))


@route('GET', '/api/documents/(?P<id>' + DOC_ID.pattern + ')')
def document_view(h, body, id):
    hub = h.server.hub
    start = end = None
    if 'start' in h.query or 'end' in h.query:
        start = int((h.query.get('start') or [''])[0])
        end = int((h.query.get('end') or [start])[0])
        if start < 1 or end < start:
            raise ValueError('Give a valid citation line range')
    return store.view_document(hub.base, hub.root, id, content=h.query.get('content') == ['1'],
                               chat_id=(h.query.get('chat') or [None])[0], start=start, end=end)


@route('GET', '/api/files/place')
def files_place(h, body):
    """Where a place that a report links to (a file of the open folder, and its lines) is now."""
    hub = h.server.hub
    start = end = None
    if 'start' in h.query:
        start = int(h.query['start'][0])
        end = int((h.query.get('end') or [start])[0])
        if start < 1 or end < start:
            raise ValueError('Give a valid line range')
    return store.reviewed_place(hub.base, hub.root, (h.query.get('path') or [''])[0], h.query.get('job') or [], start, end)


@route('GET', '/api/files/pages')
def files_pages(h, body):
    """A Word or Excel file of the folder as its printed pages (a PDF made by LibreOffice), for the viewer."""
    from . import office_pages
    hub = h.server.hub
    relative = (h.query.get('path') or [''])[0]
    with hub.uploads.publication:
        path = store.root_file(hub.base, relative)
        source = store.office_snapshot(path)
    data = office_pages.render(*source)
    with hub.uploads.publication:
        if store.office_snapshot(store.root_file(hub.base, relative)) != source:
            raise ValueError('This file changed while its pages were being prepared. Reopen it.')
    h.send_bytes(200, data, 'application/pdf', [('Content-Disposition', f"inline; filename*=UTF-8''{quote(path.name)}.pdf"),
                                                 ('Cache-Control', 'private, no-store')], csp=False, frame=True)
    return Streamed


@route('GET', '/api/files/raw')
def files_raw(h, body):
    """A PDF or an image for the browser to display, framed only by this interface; with download=1, any file
    the file explorer lists, as a download."""
    download = (h.query.get('download') or [''])[0] == '1'
    hub = h.server.hub
    with hub.uploads.publication:
        data, content_type, name = store.raw_file(hub.base, (h.query.get('path') or [''])[0], download)
        if isinstance(data, Path):  # a PDF: sent from the file, in pieces
            path = data
            data = source_file(path, store.LOCAL_PDF_BYTES)
    safe = re.sub(r'[^A-Za-z0-9._ -]', '_', name)[:120] or 'file'
    disposition = f"{'attachment' if download else 'inline'}; filename=\"{safe}\"; filename*=UTF-8''{quote(name)}"
    headers = [('Content-Disposition', disposition), ('Cache-Control', 'no-store')]
    if not isinstance(data, bytes):
        with data:
            # The bytes being sent, even if the file changed after the viewer verified its build: the version whose
            # digest is checked here is the one send_file sends, or it sends nothing of another.
            try:
                version = content_version(path, data)
            except ValueError:
                raise FileExistsError('The file changed. Open it again to check the new version.') from None
            if 'sha256' in h.query and h.query['sha256'] != [version[1]]:
                raise FileExistsError('The file changed. Open it again to check the new version.')
            h.send_file(data, content_type, headers, csp=download, frame=not download, version=version)
        return Streamed
    # Check the bytes being sent, even if the file changed after the viewer verified its build.
    if 'sha256' in h.query and h.query['sha256'] != [revisions.sha256(data)]:
        raise FileExistsError('The file changed. Open it again to check the new version.')
    h.send_bytes(200, data, content_type, headers, csp=download, frame=not download)
    return Streamed


@route('POST', '/api/files/save', body_limit=VIEW_SAVE_BODY)
def files_save(h, body):
    """Save the viewer's edit of a text file; refused if the file changed since the viewer read it."""
    path = body.get('path')
    result = store.save_text(h.server.hub.base, path, body.get('content'), body.get('sha256'))
    h.server.hub.bus.publish('files', path=path)
    return result


@route('PUT', '/api/files/save', raw=True, body_limit=VIEW_SAVE_BODY)
def files_save_bytes(h, body):
    """The editor sends UTF-8 directly. Large decoded legacy files can arrive as gzip."""
    if h.headers.get_content_type() == 'application/gzip':
        # A supported single-byte source character uses at most three UTF-8 bytes.
        limit = 3 * store.VIEW_TEXT_BYTES
        unpack = zlib.decompressobj(16 + zlib.MAX_WBITS)
        try:
            body = unpack.decompress(body, limit + 1)
        except zlib.error as exc:
            raise ValueError('Invalid compressed text') from exc
        if len(body) > limit or not unpack.eof or unpack.unused_data:
            raise ValueError('Invalid or oversized compressed text')
    return files_save(h, {'content': body.decode('utf-8'), 'path': (h.query.get('path') or [''])[0],
                          'sha256': (h.query.get('sha256') or [''])[0]})


@route('POST', '/api/files/compare', body_limit=VIEW_SAVE_BODY)
def files_compare(h, body):
    """A text file on the disk beside the text typed in the viewer, as the changes from the first to the second."""
    found, text = store.view_file(h.server.hub.base, body.get('path')), body.get('text')
    if 'sha256' not in found or 'text' not in found or not isinstance(text, str):
        raise ValueError(found.get('note') or 'Only text files can be compared here')
    rows, truncated = revisions.rows(found['text'].replace('\r\n', '\n').replace('\r', '\n'), text)
    return {'sha256': found['sha256'], 'rows': rows, 'truncated': truncated}


@route('POST', '/api/files/tex-names', body_limit=VIEW_SAVE_BODY)
def files_tex_names(h, body):
    """The labels and bibliography entries a LaTeX file can name, read with the unsaved texts of the page; writes nothing."""
    path, drafts = body.get('path'), body.get('drafts')
    if not isinstance(drafts, dict) or any(not isinstance(text, str) for text in drafts.values()):
        raise ValueError('drafts gives the unsaved text of each file by its path')
    return store.tex_names(h.server.hub.base, path, drafts, publication=h.server.hub.uploads.publication)


@route('POST', '/api/files/delete')
def files_delete(h, body):
    """Delete the files selected in My files (paths relative to the interface root); each one is reported."""
    paths = body.get('paths')
    if not isinstance(paths, list) or not paths or len(paths) > 500 or any(not isinstance(p, str) for p in paths):
        raise ValueError('Give 1 to 500 file paths relative to the interface root')
    results = []
    with h.server.hub.uploads.publication:  # never in the middle of a message's uploads being published
        for path in dict.fromkeys(paths):
            try:
                results.append({'path': path, 'deleted': True, 'removed': store.delete_file(h.server.hub.base, path)})
            except (ValueError, OSError, store.NotFound) as exc:
                results.append({'path': path, 'deleted': False, 'error': str(exc) or 'not deleted'})
    if any(item['deleted'] for item in results):
        h.server.hub.bus.publish('files', path=next(item['removed'] for item in results if item['deleted']))
    return {'files': [{key: value for key, value in item.items() if key != 'removed'} for item in results]}


@route('POST', '/api/files/copy')
def files_copy(h, body):
    """Attach selected files in place, copying only those outside the open workspace."""
    hub = h.server.hub
    workspace = hub.root
    if 'workspace_path' in body and body['workspace_path'] != ('' if workspace == hub.base else workspace.relative_to(hub.base).as_posix()):
        raise ValueError('The open workspace changed. Select the files again.')
    paths = body.get('paths')
    if not isinstance(paths, list) or not paths or len(paths) > 50 or any(not isinstance(p, str) for p in paths):
        raise ValueError('Give 1 to 50 file paths relative to the interface root')
    project_id = body.get('project_id') or ''
    try:
        folder = projects.read_project(workspace, project_id)['folder'] if project_id else ''
    except FileNotFoundError:
        raise store.NotFound('Unknown project') from None
    results = []
    for path in paths:
        try:
            with hub.uploads.publication:
                saved, copied = store.copy_into(hub.base, workspace, workspace / folder, path)
            if copied and images.is_image(saved):
                try:
                    images.snapshot(workspace, [saved])
                except (AgentError, ValueError, OSError):
                    (workspace / saved).unlink(missing_ok=True)  # an invalid image is not kept, as for an upload
                    raise
            if copied or generic_source_name(saved):
                hub.bus.publish('files', path=(workspace / saved).relative_to(hub.base).as_posix())
            results.append({'source': path, 'path': saved, 'copied': copied})
        except (OSError, ValueError, LookupError, AgentError) as exc:
            message = str(exc) if isinstance(exc, (ValueError, LookupError, AgentError)) else _os_message(exc)
            results.append({'source': path, 'error': message})
    return {'files': results}


@route('GET', '/api/templates')
def templates(h, body):
    return {'templates': store.list_templates(h.server.hub.base)}


_WRITEUP_KEYS = {'model', 'goal', 'source_files', 'files', 'template_files', 'template', 'save_template', 'notes', 'output',
                 'rounds', 'tokens', 'input_tokens', 'seconds', 'queue', 'ask_review'}


@route('POST', '/api/writeup')
def writeup_start(h, body):
    unknown = sorted(set(body) - _WRITEUP_KEYS)
    if unknown:
        raise ValueError('Unknown field' + ('s' if len(unknown) > 1 else '') + ' for a write-up: ' + ', '.join(unknown)
                         + '. Use source_files for the notes, template_files for the template.')
    if body.get('files') is not None and body.get('source_files') is not None:
        raise ValueError('Give the notes once: source_files (files is the same field)')
    template = body.get('template')
    save_as = body.get('save_template')
    notes = body.get('notes') or ''
    if not isinstance(notes, str) or not isinstance(body.get('output') or '', str):
        raise ValueError('notes and output must be text')
    task = h.server.hub.start_writeup(
        _text(body, 'goal'), source_files=_files(body, 'files' if body.get('files') is not None else 'source_files'),
        template_files=_files(body, 'template_files'),
        template=template if isinstance(template, str) and template else None,
        save_template=save_as if isinstance(save_as, str) and save_as.strip() else None,
        notes=notes, output=body.get('output') or '', ask_review=bool(_flag(body, 'ask_review')),
        rounds=_int(body, 'rounds', 1, UNLIMITED_SOURCE), tokens=_int(body, 'tokens', 1024),
        input_tokens=_int(body, 'input_tokens', 2048), seconds=_seconds(body, 'seconds'),
        model=body.get('model'), queue=bool(_flag(body, 'queue')))
    return {'task': task.summary(), 'id': task.target}


# Untrusted files from sandbox runs. Each type gets headers that keep its content inert:
# SVG and HTML never run in this origin (CSP sandbox); HTML may run its own scripts in an
# opaque origin only, framed by this interface; data files are plain text.
ARTIFACT_HEADERS = {
    '.png': ('image/png', "default-src 'none'", False),
    '.svg': ('image/svg+xml', "default-src 'none'; style-src 'unsafe-inline'; sandbox", False),
    '.pdf': ('application/pdf', None, True),
    '.html': ('text/html; charset=utf-8', "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; "
              "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self'", True),
    '.csv': ('text/plain; charset=utf-8', "default-src 'none'; sandbox", False),
    '.txt': ('text/plain; charset=utf-8', "default-src 'none'; sandbox", False),
    '.json': ('text/plain; charset=utf-8', "default-src 'none'; sandbox", False),
}


@route('GET', r'/api/artifacts/(?P<experiment>exp-\d{8}-\d{6}-[0-9a-f]{6})/(?P<name>[A-Za-z0-9][A-Za-z0-9._-]{0,63})')
def experiment_artifact(h, body, experiment, name):
    from ..numerics.artifacts import ExperimentStore
    suffix = Path(name).suffix.lower()
    if suffix not in ARTIFACT_HEADERS:
        raise store.NotFound('No such artifact in this folder')
    experiments = ExperimentStore(h.server.hub.root)
    try:
        declared = {a.get('name') for a in experiments.load(experiment).get('artifacts', [])}
    except (ValueError, OSError):
        declared = set()
    if name not in declared:  # only the run's own outputs: never record.json or code.py
        raise store.NotFound('No such artifact in this folder')
    path = experiments.path(experiment, name)
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 16_000_000:
            raise FileNotFoundError
        data = path.read_bytes()
    except OSError:
        raise store.NotFound('No such artifact in this folder') from None
    content_type, policy, frame = ARTIFACT_HEADERS[suffix]
    headers = [('Cache-Control', 'private, max-age=86400'), ('Content-Disposition', f'inline; filename="{name}"')]
    if policy:
        headers.append(('Content-Security-Policy', policy))
    h.send_bytes(200, data, content_type, headers, csp=False, frame=frame)
    return Streamed


@route('GET', '/api/styles')
def styles(h, body):
    return {'styles': store.list_styles(h.server.hub.base), 'choice': store.style_choice(h.server.hub.base)}


@route('POST', '/api/styles/choice')
def styles_choice(h, body):
    values = [body.get(key) for key in ('mode', 'style', 'domain')]
    if any(value is not None and not isinstance(value, str) for value in values):
        raise ValueError('mode, style and domain must be text')
    return {'choice': store.set_style_choice(h.server.hub.base, *values)}


@route('POST', '/api/styles/template')
def style_template(h, body):
    name = body.get('name')
    if not isinstance(name, str) or not name.strip():
        raise ValueError('Name the style')
    return {'style': store.set_style_template(h.server.hub.base, h.server.hub.root, name.strip(), _files(body, 'template_files'))}


# After /api/styles/choice and /api/styles/template: the first matching route wins.
@route('POST', r'/api/styles/(?P<name>[^/]{1,200})')
def style_edit(h, body, name):
    name = unquote(name)
    if set(body) - {'rename', 'items'} or len(body) != 1:
        raise ValueError('Send either {"rename": "new name"} or {"items": {...}}')
    if 'rename' in body:
        if not isinstance(body['rename'], str) or not body['rename'].strip():
            raise ValueError('Give the new name of the style')
        return {'style': store.edit_style(h.server.hub.base, name, rename=body['rename'])}
    return {'style': store.edit_style(h.server.hub.base, name, items=body['items'])}


@route('DELETE', r'/api/styles/(?P<name>[^/]{1,200})')
def style_delete(h, body, name):
    store.delete_style(h.server.hub.base, unquote(name))
    return {'ok': True}


@route('POST', '/api/style')
def style_start(h, body):
    name, goal = body.get('name'), body.get('goal') or ''
    if not isinstance(name, str) or not name.strip():
        raise ValueError('Name the style')
    if not isinstance(goal, str):
        raise ValueError('goal must be text')
    task = h.server.hub.start_style(
        goal, name=name.strip(), source_files=_files(body), template_files=_files(body, 'template_files'),
        rounds=_int(body, 'rounds', 1, UNLIMITED_SOURCE), tokens=_int(body, 'tokens', 1024),
        input_tokens=_int(body, 'input_tokens', 2048), seconds=_seconds(body, 'seconds'),
        model=body.get('model'), queue=bool(_flag(body, 'queue')))
    return {'task': task.summary(), 'id': task.target}
@route('GET', '/api/research/' + UUID + '/pdf')
def research_pdf(h, body, id):
    data = store.research_pdf(h.server.hub.root, id)
    download = (h.query.get('download') or [''])[0] == '1'
    name = store.research_tex(h.server.hub.root, id)[0][:-4] + '.pdf' if download else 'writeup.pdf'
    # Native browser PDF preview, including the app's authenticated same-origin work panel.
    h.send_bytes(200, data, 'application/pdf', [('Content-Disposition', f'{"attachment" if download else "inline"}; filename="{name}"'),
                                                ('Cache-Control', 'no-store')], csp=False, frame=not download)
    return Streamed


@route('GET', '/api/research/' + UUID + '/tex')
def research_tex(h, body, id):
    name, data = store.research_tex(h.server.hub.root, id)
    h.send_bytes(200, data, 'application/x-tex; charset=utf-8', [('Content-Disposition', f'attachment; filename="{name}"'),
                                                                 ('Cache-Control', 'no-store')])
    return Streamed


@route('POST', '/api/research/' + UUID + '/sync/inverse')
def research_sync_inverse(h, body, id):
    """From a point of a page of a write-up's compiled PDF to the line of its LaTeX there."""
    return texsync.job_inverse(h.server.hub.root, id, body.get('page'), body.get('x'), body.get('y'), body.get('fraction', 0))


@route('POST', '/api/research/' + UUID + '/sync/forward')
def research_sync_forward(h, body, id):
    """From a line of a write-up's LaTeX to its place in the compiled PDF."""
    return texsync.job_forward(h.server.hub.root, id, body.get('line'))


@route('GET', '/api/research/' + UUID + '/to-folder')
def research_copy(h, body, id):
    """The copy of a write-up made with Edit in folder, while it is still in the folder."""
    copy = h.server.hub.writeup_copy(id)
    return {'tex': copy['tex'] if copy else None, 'pdf': copy['pdf'] if copy else None,
            'outdated': bool(copy and copy['outdated'])}


@route('POST', '/api/research/' + UUID + '/to-folder', body_limit=VIEW_SAVE_BODY)
def research_to_folder(h, body, id):
    """Copy a write-up kept with its job into the folder, to edit and compile it there; `update` copies its newer
    version; `text`, the user's edit of it in the viewer, is saved over the copy."""
    chat = body.get('chat')
    return h.server.hub.writeup_to_folder(id, chat if isinstance(chat, str) and chat else None,
                                          update=body.get('update') is True, text=body.get('text'))


@route('POST', '/api/research/' + UUID + '/needs')
def research_needs(h, body, id):
    action = body.get('action')
    if action not in ('waive', 'stop'):
        raise ValueError('action must be waive or stop')
    task = h.server.hub.writeup_needs(id, action)
    return {'task': task.summary() if task else None, 'id': id}


@route('POST', '/api/research/' + UUID + '/review-offer')
def research_review_offer(h, body, id):
    action = body.get('action')
    if action not in ('run', 'skip'):
        raise ValueError('action must be run or skip')
    if action == 'run':
        # The review is new work for the conversation that owns the write-up, when one does.
        owner = h.server.hub.job_run('research', id, scan=True)
        if owner is not None:
            store.admit(h.server.hub.root, owner[0])
    task = h.server.hub.writeup_review(id, action)
    return {'task': task.summary() if task else None, 'id': id}


@route('GET', '/api/research/' + UUID + '/body')
def research_body(h, body, id):
    name, data = store.research_body(h.server.hub.root, id)
    h.send_bytes(200, data, 'application/x-tex; charset=utf-8', [('Content-Disposition', f'attachment; filename="{name}"'),
                                                                 ('Cache-Control', 'no-store')])
    return Streamed


@route('GET', '/api/research/' + UUID + '/source')
def research_source(h, body, id):
    name, data = store.research_source(h.server.hub.root, id)
    h.send_bytes(200, data, 'application/zip', [('Content-Disposition', f'attachment; filename="{name}"'),
                                             ('Cache-Control', 'no-store')])
    return Streamed


@route('GET', '/api/research/' + UUID + '/review')
def research_review(h, body, id):
    return _review_file(h, id, 'review', 'text/markdown; charset=utf-8')


@route('GET', '/api/research/' + UUID + '/bib')
def research_bib(h, body, id):
    return _review_file(h, id, 'bib', 'application/x-bibtex; charset=utf-8')


@route('GET', '/api/research/' + UUID + r'/download\.md')
def research_download_md(h, body, id):
    return _review_download(h, id, 'md', 'text/markdown; charset=utf-8')


@route('GET', '/api/research/' + UUID + r'/download\.bib')
def research_download_bib(h, body, id):
    return _review_download(h, id, 'bib', 'application/x-bibtex; charset=utf-8')


@route('GET', '/api/proofs/' + UUID + r'/download\.(?P<form>tex|pdf)')
def proof_download(h, body, id, form):
    return _document_download(h, 'proof', id, form)


@route('GET', '/api/research/' + UUID + r'/download\.(?P<form>tex|pdf)')
def research_download_document(h, body, id, form):
    return _document_download(h, 'research', id, form)


def _document_download(h, kind, id, form):
    """The text of a proof or a review as LaTeX, or the PDF that LaTeX makes of it here."""
    name, tex = store.job_document(h.server.hub.root, h.server.hub.base, kind, id, (h.query.get('chat') or [None])[0])
    data, content_type, missing = tex.encode('utf-8'), 'application/x-tex; charset=utf-8', []
    if form == 'pdf':
        with texsync.COMPILE_SLOTS:
            result = texsync.compile_latex(tex, timeout=texsync.COMPILE_SECONDS)
        if not result['ok']:
            error = result['errors'][0] if result['errors'] else {'message': 'LaTeX is not installed on this computer.'}
            raise ValueError((f'Line {error["line"]} of the .tex: ' if error.get('line') else '') + error['message'].rstrip('.')
                             + '. The .tex has the whole text.')
        dropped = re.findall(r'LaTeX Warning: Command (\\\S+) invalid in math mode', result['log'])
        data, content_type, missing = result['pdf'], 'application/pdf', [*(result.get('unprintable') or []), *dict.fromkeys(dropped)]
    h.send_bytes(200, data, content_type, [('Content-Disposition', f'attachment; filename="{name}.{form}"'),
                                           ('Cache-Control', 'no-store'), ('X-Square-Unprintable', ' '.join(missing))])
    return Streamed


def _review_download(h, id, output, content_type):
    """A literature review rendered for use outside the app: standalone Markdown or the BibTeX of its cited works."""
    name, data = store.research_review_download(h.server.hub.root, id, output)
    h.send_bytes(200, data, content_type, [('Content-Disposition', f'attachment; filename="{name}"'),
                                           ('Cache-Control', 'no-store')])
    return Streamed


def _review_file(h, id, output, content_type):
    """A literature review's Markdown or BibTeX file, shown or (with ?download=1) saved."""
    name, data = store.research_review_file(h.server.hub.root, id, output)
    download = (h.query.get('download') or [''])[0] == '1'
    h.send_bytes(200, data, content_type, [('Content-Disposition', f'{"attachment" if download else "inline"}; filename="{name}"'),
                                           ('Cache-Control', 'no-store')])
    return Streamed


@route('POST', '/api/chats/' + UUID + '/review')
def chat_review(h, body, id):
    store.admit(h.server.hub.root, id)
    return {'task': h.server.hub.review(id, queue=bool(_flag(body, 'queue')), model=body.get('model')).summary()}


def _investigation_view(record, can_stop=False, *, current=False, usage=None):
    if not record:
        return None
    from ..investigation import TERMINAL, corrected_statements
    from ..investigation_writing import exact_review, proof_scope
    tasks = []
    for task in (record.get('plan') or {}).get('tasks', []):
        result = record.get('tasks', {}).get(task['id'], {})
        tasks.append({'id': task['id'], 'mode': task['mode'], 'objective': task['objective'],
                      'after': task['after'], 'claim': result.get('claim_id', task.get('claim')),
                      'status': result.get('status', 'pending'), 'effort': task.get('effort'),
                      'job_id': result.get('job_id'), 'child_id': result.get('child_id'), 'reason': result.get('reason')})
    budget = usage if current else record.get('usage')
    totals = store.budget_view(budget or {}, current and record['phase'] == 'running')
    corrections, related = [], []
    if record.get('plan'):
        corrected = {v['id'] for v in corrected_statements(record)}
        for v in record.get('variants', ()):
            review = proof_scope(record['tasks'][v['task']], record['target'], v)['review']
            if v['id'] in corrected or review:
                rows = corrections if v['id'] in corrected else related
                rows.append({'id': v['id'], 'statement': v['statement'], 'review': review})
    return {'id': record['id'], 'phase': record['phase'], 'tasks': tasks, 'approved': bool(record.get('approved')),
            'synthesis': record.get('synthesis', ''), 'synthesis_steps': record.get('synthesis_steps', []),
            'target_reviews': sorted({v for s in record.get('tasks', {}).values()
                                      if record.get('target') and (v := exact_review(s, record['target']))}),
            'current': current, 'usage': totals, 'reading': (record.get('plan') or {}).get('reading', ''),
            'statement': (record.get('target') or {}).get('statement', ''),
            'corrections': corrections, 'related': related,
            'ceiling': {k: v for k, v in (record.get('ceiling') or {}).items()
                        if v is not None and not (k == 'seconds' and v == UNLIMITED_SECONDS)},
            'can_stop': bool(can_stop and record['phase'] not in TERMINAL)}


def _chat_view(chat, root):
    state = store.investigation_chain(chat) or chat.get('assistant_state') or {}
    investigation = state.get('investigation')
    can_stop = bool(investigation and state.get('status') in ('paused', 'interrupted', 'incomplete'))
    if not investigation:
        from ..investigation import load_record
        for item in reversed(chat['transcript']):
            if item.get('role') != 'assistant' or not item.get('investigation_id'):
                continue
            try:
                prior = load_record(root, item['investigation_id'])
                if prior.get('chat_id') == chat['id']:
                    investigation = prior
                    break
            except (OSError, ValueError, TypeError, KeyError):
                continue
    # The interface never reads a message's copy of its project notebook; the shared page's exporter, which is
    # given this view, only asks whether the message has one.
    transcript = [{**item, 'project_snapshot': store.without_notes(item['project_snapshot'])}
                  if isinstance(item.get('project_snapshot'), dict) and 'notes' in item['project_snapshot'] else item
                  for item in chat['transcript']]
    if investigation and investigation['phase'] == 'clarification':
        # Older releases saved the framing question as the body of an investigation report.
        heading = '## Investigation report\n\n'
        transcript = [({**{k: v for k, v in item.items() if k != 'investigation_id'},
                        'clarification_id': investigation['id'], 'content': item['content'][len(heading):]}
                       if item.get('investigation_id') == investigation['id'] and item.get('content', '').startswith(heading)
                       else item) for item in transcript]
    return {'id': chat['id'], 'mode': chat['mode'], 'title': chat['title'], 'settings': chat['settings'],
            'investigation': _investigation_view(investigation, can_stop, current=bool(state.get('investigation')),
                                                 usage=state.get('budget')),
            'project_id': chat.get('project_id'), 'title_source': chat.get('title_source'),
            **({'notes': chat['notes']} if isinstance(chat.get('notes'), dict) else {}),
            'images': store.chat_images(chat),
            'created_at': chat['created_at'], 'updated_at': chat['updated_at'],
            'transcript': transcript, 'context_messages': len(chat['history']), 'run_states': _run_states(chat),
            **store.assistant_view(chat, root)}


def _run_states(chat, live=None):
    """{run id: state, ...} for every run a transcript card names (store.run_states)."""
    return store.run_states(chat, live)


# -- HTTP plumbing ------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'SquareHarness/' + VERSION
    sys_version = ''

    timeout = 30

    def log_message(self, format, *args):
        pass  # request logs would print job IDs and paths on every poll

    def do_GET(self):
        self._handle('GET')

    def do_POST(self):
        self._handle('POST')

    def do_PUT(self):
        self._handle('PUT')

    def do_DELETE(self):
        self._handle('DELETE')

    def _handle(self, method):
        self.cookie = None
        self.body_read = method == 'GET'
        try:
            url = urlsplit(self.path)
            self.query = parse_qs(url.query)
            if not self._host_allowed():
                return self.error(403, 'Unexpected Host header; open the address printed in the terminal')
            if url.path.startswith('/api/'):
                return self._api(method, url.path)
            if method != 'GET':
                return self.error(405, 'Method not allowed')
            return self._static(url.path)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def active(self, kind):
        return next((t.target for t in self.server.hub.active_tasks() if t.kind == kind), None)

    def offset(self):
        value = (self.query.get('from') or ['0'])[0]
        if not value.isdigit():
            raise ValueError('from must be a nonnegative byte offset')
        return int(value)

    def _host_allowed(self):
        if not self.server.loopback:
            return True  # LAN mode: phones use an IP address; the token is required
        host = self.headers.get('Host', '').lower()
        name = host.split(']')[0] + ']' if host.startswith('[') else host.rsplit(':', 1)[0]
        return name in ('localhost', '127.0.0.1', '[::1]')

    def _authorized(self):
        token = self.server.token.encode()
        header = self.headers.get('Authorization', '')
        if header.startswith('Bearer ') and hmac.compare_digest(header[7:].strip().encode(), token):
            return True
        try:
            morsel = http.cookies.SimpleCookie(self.headers.get('Cookie', '')).get(self.server.cookie_name)
        except http.cookies.CookieError:
            return False
        return morsel is not None and hmac.compare_digest(morsel.value.encode(), token)

    def _same_origin(self):
        site = self.headers.get('Sec-Fetch-Site')
        if site is not None and site not in ('same-origin', 'none'):
            return False
        origin = self.headers.get('Origin')
        return origin is None or urlsplit(origin).netloc.lower() == self.headers.get('Host', '').lower()

    def _body(self, limit=MAX_BODY):
        length = self.headers.get('Content-Length', '0')
        if not length.isdigit() or int(length) > limit:
            raise ValueError('Request body is missing or too large')
        self.body_read = int(length) == 0
        if int(length) == 0:
            return {}
        if self.headers.get('Content-Type', '').split(';')[0].strip().lower() != 'application/json':
            raise TypeError('Requests must be JSON')
        data = self.rfile.read(int(length))
        self.body_read = True
        value = json.loads(data.decode('utf-8'))
        if not isinstance(value, dict):
            raise ValueError('Request body must be a JSON object')
        try:
            # JSON escapes can encode a lone surrogate, which no saved UTF-8 file can hold.
            json.dumps(value, ensure_ascii=False).encode('utf-8')
        except UnicodeEncodeError:
            raise ValueError('The request contains an invalid character (an unpaired UTF-16 surrogate). '
                             'Remove it and try again.') from None
        return value

    def _raw_body(self, limit, to_file=False):
        length = self.headers.get('Content-Length', '')
        if not length.isdigit() or int(length) > limit:
            # Read a moderately oversized body before refusing it, so the client receives the
            # message instead of a broken connection; a much larger one is not read at all.
            if length.isdigit() and int(length) <= min(4 * limit, limit + 64 * 1024 * 1024):
                remaining = int(length)
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                self.body_read = True
            raise ValueError(f'Files are limited to {limit // (1024 * 1024)} MiB per request')
        if to_file:
            # Written to disk as it arrives, never held whole in memory.
            stream, remaining = tempfile.TemporaryFile(), int(length)
            try:
                while remaining > 0:
                    chunk = self.rfile.read(min(1 << 20, remaining))
                    if not chunk:
                        raise ValueError('The upload was interrupted')
                    stream.write(chunk)
                    remaining -= len(chunk)
            except BaseException:
                stream.close()
                raise
            self.body_read = True
            stream.flush()
            return stream
        data = self.rfile.read(int(length))
        self.body_read = True
        return data

    def _api(self, method, path):
        routes = ROUTES if self.server.hub.desktop_command is None else ROUTES + DESKTOP_ROUTES
        allowed = [(fn, match, auth) for m, pattern, fn, auth in routes
                   if m == method and (match := pattern.match(path))]
        if not allowed:
            known = any(pattern.match(path) for _, pattern, _, _ in routes)
            return self.error(405 if known else 404, 'Method not allowed' if known else 'Unknown endpoint')
        function, match, auth = allowed[0]
        if auth and not self._authorized():
            return self.error(401, 'Open the address printed in the terminal, or enter its access token')
        body = {}
        if method != 'GET':
            if not self._same_origin():
                return self.error(403, 'Cross-origin request refused')
            try:
                limit = function.body_limit(self.query) if callable(function.body_limit) else function.body_limit
                if function.raw_body:
                    to_file = function.raw_body(self.query) if callable(function.raw_body) else False
                    body = self._raw_body(limit, to_file)
                else:
                    body = self._body(limit)
            except TypeError as exc:
                return self.error(415, str(exc))
            except (ValueError, UnicodeError, RecursionError) as exc:
                return self.error(400, 'Invalid JSON body' if isinstance(exc, (json.JSONDecodeError, RecursionError)) else str(exc))
        try:
            # Only saved jobs may restore a model retired from the picker.
            if isinstance(body, dict) and body.get('model') is not None:
                self.server.hub.validate_new_model(body['model'])
            if isinstance(body, dict) and path.startswith(('/api/chats', '/api/proofs', '/api/research')):
                keys = ('online', 'literature') if path == '/api/proofs' else ('online',)
                if any(_flag(body, key) is False for key in keys):
                    raise ValueError('The offline setting was retired. To restrict this task to your material, '
                                     'remove the setting and include “Do not search the web” in the request.')
            result = function(self, body, **match.groupdict())
        except runs.StaleState as exc:
            state = exc.state
            if isinstance(state, dict) and 'run_states' in state:
                # A run button's refusal: the conversation state and its cards' run states, as its answer has them.
                state = {key: value for key, value in state.items() if key != 'run_states'}
                return self.json(409, {'error': str(exc), 'state': state, 'run_states': exc.state['run_states']})
            return self.json(409, {'error': str(exc), 'state': state})
        except Busy as exc:
            return self.error(409, str(exc))
        except (projects.StaleProject, personalization.StalePersonalization, memory.StaleNote) as exc:
            return self.error(409, str(exc))
        except FileExistsError as exc:
            return self.error(409, _os_message(exc))
        except store.NotFound as exc:
            return self.error(404, str(exc))
        except Unauthorized as exc:
            return self.error(401, str(exc))
        except (BrokenPipeError, ConnectionResetError):
            raise
        except OSError as exc:
            return self.error(400, _os_message(exc))
        except store.NameRefused as exc:  # the interface asks for another name, offering this one
            return self.json(400, {'error': str(exc), 'code': 'invalid_name', 'suggestion': exc.suggestion})
        except (ValueError, AgentError) as exc:
            return self.error(400, str(exc))
        except Exception as exc:  # report, never crash the handler thread silently
            print(f'Interface error on {method} {path}: {type(exc).__name__}: {exc}', file=sys.stderr)
            return self.error(500, 'Internal error; see the terminal for details')
        if result is not Streamed:
            self.json(200, result)

    def _static(self, path):
        token = (self.query.get('token') or [''])[0]
        if token:
            if hmac.compare_digest(token.encode(), self.server.token.encode()):
                self.cookie = self.server.token
            # Never leave the token in the address bar, history or screenshots.
            return self.send_bytes(303, b'', 'text/plain', [('Location', '/')])
        relative = (path or '/').lstrip('/') or 'index.html'
        parts = relative.split('/')
        if any(not part or part.startswith('.') or part == '..' for part in parts):
            return self.error(404, 'Not found', html=True)
        base = STATIC.resolve()
        target = (base / relative).resolve()
        if not target.is_relative_to(base) or not target.is_file():
            if relative == 'index.html':
                return self.send_bytes(200, FALLBACK, TYPES['.html'], [('Cache-Control', 'no-store')])
            return self.error(404, 'Not found', html=True)
        cache = 'public, max-age=31536000, immutable' if parts[0] == 'assets' else 'no-cache'
        self.send_bytes(200, target.read_bytes(), TYPES.get(target.suffix.lower(), 'application/octet-stream'),
                        [('Cache-Control', cache)])

    def security_headers(self, csp=True, frame=False):
        if csp:
            self.send_header('Content-Security-Policy', CSP)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        # Only sandboxed artifacts (HTML, PDF) may be framed, and only by this interface.
        self.send_header('X-Frame-Options', 'SAMEORIGIN' if frame else 'DENY')
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
        if self.cookie:
            # SameSite=Strict and HttpOnly: other sites can neither send nor read it.
            self.send_header('Set-Cookie', f'{self.server.cookie_name}={self.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000')

    def send_bytes(self, status, body, content_type, headers=(), csp=True, frame=False):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.security_headers(csp, frame)
        for key, value in headers:
            self.send_header(key, value)
        if not getattr(self, 'body_read', True):
            # Unread body bytes must never be parsed as the next keep-alive request.
            self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, stream, content_type, headers=(), csp=True, frame=False, version=None):
        """Send an open file in pieces, or the one byte range the request asks for (pdf.js reads a large PDF so).
        Positional reads: another reader of the same file does not move this one. One version of the file is sent:
        `version` (tools.content_version), the one a caller checked, or else the version open when sending starts.
        Another version is refused before the headers (FileExistsError); a change while the bytes are sent ends the
        response before any byte read after it, short of its length, so that the client sees it incomplete."""
        fd = stream.fileno()

        def same_bytes(info):
            # A preserved mtime can hide a rewrite. A rename can change ctime without changing the open
            # file's bytes. Rehash only when metadata changes and always use the original descriptor.
            if version is None or info.st_size != version[0].st_size:
                return False
            try:
                return file_digest(stream.name, info, stream=stream, limit=store.LOCAL_PDF_BYTES) == version[1]
            except ValueError:
                return False

        info = os.fstat(fd)
        fingerprint = file_fingerprint(info)
        if version is not None and fingerprint != file_fingerprint(version[0]) and not same_bytes(info):
            raise FileExistsError('The file changed. Open it again to check the new version.')
        size = info.st_size
        status, start, end = 200, 0, size - 1
        wanted = re.fullmatch(r'bytes=(\d*)-(\d*)', self.headers.get('Range', '').strip())
        if wanted and (wanted[1] or wanted[2]):
            if wanted[1]:
                start, end = int(wanted[1]), min(size - 1, int(wanted[2])) if wanted[2] else size - 1
            else:
                start, end = max(0, size - int(wanted[2])), size - 1
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            status = 206
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Accept-Ranges', 'bytes')
        if status == 206:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.security_headers(csp, frame)
        for key, value in headers:
            self.send_header(key, value)
        if not getattr(self, 'body_read', True):
            self.send_header('Connection', 'close')
        self.end_headers()
        offset = start
        while offset <= end:
            count = min(1 << 20, end - offset + 1)
            try:
                chunk = os.pread(fd, count, offset)
                after = os.fstat(fd)
                if file_fingerprint(after) != fingerprint and same_bytes(after):
                    # The old bytes are present again, but the first read could have seen a transient write.
                    fingerprint = file_fingerprint(after)
                    chunk = os.pread(fd, count, offset)
                    after = os.fstat(fd)
            except OSError:
                # The headers are already on the wire. Never append an error response to the PDF.
                self.close_connection = True
                return
            if not chunk or file_fingerprint(after) != fingerprint:
                self.close_connection = True
                return
            self.wfile.write(chunk)
            offset += len(chunk)

    def json(self, status, value):
        try:
            body = utf8_json(value)
        except ValueError:  # Never copy a failed response or its contents into the error or server logs.
            status, body = 500, b'{"error": "The server could not encode this response as UTF-8 JSON."}'
        self.send_bytes(status, body, 'application/json; charset=utf-8', [('Cache-Control', 'no-store')])

    def error(self, status, message, html=False):
        if html:
            return self.send_bytes(status, message.encode(), 'text/plain; charset=utf-8')
        self.json(status, {'error': message})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, hub, token, loopback):
        if ':' in address[0]:
            self.address_family = socket.AF_INET6
        super().__init__(address, Handler)
        self.hub, self.token, self.loopback = hub, token, loopback
        self.cookie_name = f'{COOKIE}_{self.server_address[1]}'
        self.stopping = threading.Event()
        self.urls = []

    def shutdown(self):
        self.stopping.set()
        super().shutdown()

    def switch(self, relative):
        """Open another folder below the root and follow its saved jobs instead."""
        target = self.hub.set_workspace(relative)
        old = getattr(self, 'watcher', None)
        if old is not None:
            old.stop()
            self.watcher = Watcher(target, self.hub.bus, old.interval)
            self.watcher.start()
        self.hub.bus.publish('workspace', path=target.relative_to(self.hub.base).as_posix())


def _os_message(exc):
    """An OS error without server paths or temporary names; harness-raised messages are kept."""
    if exc.errno is None and exc.filename is None:
        return str(exc)
    return {errno.EEXIST: 'A file or folder with that name already exists',
            errno.ENOENT: 'No such file or folder',
            errno.ENAMETOOLONG: 'That name is too long',
            errno.EACCES: 'Permission denied by the file system',
            errno.EPERM: 'Permission denied by the file system',
            errno.ENOSPC: 'The disk is full',
            errno.EROFS: 'The folder is read-only'}.get(exc.errno, f'File system error ({exc.strerror or "unknown"})')


# -- launch ------------------------------------------------------------------

def workspace_token(root):
    """A per-workspace access token kept with the saved jobs it protects (mode 0600)."""
    base = Path(root) / '.mathagent'
    _directory(base, create=True)
    path = base / 'gui-token'
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, encoding='ascii') as stream:
                value = stream.read(200).strip()
            if re.fullmatch(r'[A-Za-z0-9_-]{32,128}', value):
                return value
        path.unlink()  # unreadable, malformed or readable by others: replace it
    except FileNotFoundError:
        pass
    value = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w', encoding='ascii') as stream:
        stream.write(value + '\n')
    return value


def _loopback(host):
    if host == 'localhost':
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _lan_addresses():
    found = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(('192.0.2.1', 9))  # TEST-NET-1: a UDP connect sends no packet
            found.add(probe.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in found if not ipaddress.ip_address(a).is_loopback)


def folder_lock(root):
    """Hold the folder for this interface: two interfaces writing one folder's jobs and chats corrupt them."""
    import fcntl
    path = Path(root) / '.mathagent' / 'gui.lock'
    _directory(path.parent, create=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    handle = os.fdopen(fd, 'r+')
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        handle.close()
        raise ValueError('The workspace lock must be a regular file.')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.seek(0)
        owner = handle.read(40).strip()
        handle.close()
        raise ValueError(f'Another Square Harness interface already serves {root}'
                         + (f' (process {owner})' if owner else '') + '; use it, or stop it first.') from None
    handle.seek(0)
    handle.truncate()
    handle.write(str(os.getpid()))
    handle.flush()
    from . import office_pages
    office_pages.retire_cache(root)
    return handle


def bind(host, port, hub, token):
    error = None
    for candidate in range(port, port + 10) if port else [0]:
        try:
            return Server((host, candidate), hub, token, _loopback(host))
        except OSError as exc:
            error = exc
    raise OSError(f'Cannot listen on {host} ports {port}–{port + 9}: {error}. Choose another --gui-port.')


def serve(args, *, desktop_command=None):
    root = Path(args.workspace).expanduser().resolve(strict=True)
    if not root.is_dir():
        raise ValueError('Workspace must be a directory')
    if not _loopback(args.gui_host):
        try:
            ipaddress.ip_address(args.gui_host)
        except ValueError:
            raise ValueError('--gui-host must be an IP address such as 127.0.0.1 or 0.0.0.0') from None
    base = Path(getattr(args, 'gui_root', None) or root).expanduser().resolve(strict=True)
    if not base.is_dir() or not root.is_relative_to(base):
        raise ValueError('--gui-root must be a folder that contains the --workspace folder')
    args.workspace, args.gui_root = root, base
    if getattr(args, 'desktop_runtime', False) and args.gui_host != '127.0.0.1':
        raise ValueError('The desktop app requires loopback.')
    token = workspace_token(base)
    hub = Hub(args, desktop_command=desktop_command)
    hub.folder_lock = folder_lock(root)
    hub.start_memory()
    server = bind(args.gui_host, args.gui_port, hub, token)
    port = server.server_address[1]
    if args.gui_port and port != args.gui_port:
        print(f'Port {args.gui_port} is busy; this interface uses {port}.', file=sys.stderr)
    local = f'http://127.0.0.1:{port}' if server.loopback or args.gui_host in ('0.0.0.0', '::') else f'http://{args.gui_host}:{port}'
    if not server.loopback:
        hosts = _lan_addresses() if args.gui_host in ('0.0.0.0', '::') else [args.gui_host]
        server.urls = [f'http://{h}:{port}' for h in hosts]
    watcher = Watcher(root, hub.bus)
    watcher.start()
    server.watcher = watcher
    query = '/?' + urlencode({'token': token})
    lines = [f'╭─ SQUARE HARNESS · v{VERSION} · visual interface',
             f'│ {args.model} · {args.backend} at {args.host}',
             f'│ Workspace: {root}' + (f' (folders below {base} can be opened)' if base != root else ''),
             '│ Research: external sources available'
             ' · proof: solve → verify → repair',
             f'│ Open: {local}{query}']
    for url in server.urls:
        lines.append(f'│ Phone / other device: {url}{query}')
    if server.urls:
        lines.append('│ Network mode: traffic is plain HTTP on your local network. Use it only on a trusted')
        lines.append('│ network or through a VPN/SSH tunnel; anyone with the token can control this harness.')
    lines.append('╰─ Ctrl+C stops the interface; running work pauses at its saved checkpoint')
    print('\n'.join(lines), flush=True)
    if args.allow_python:
        print('Python enabled: each snippet requires approval in the interface and runs with your account permissions.',
              flush=True)
    if not args.no_browser:
        threading.Timer(0.4, webbrowser.open, [local + query]).start()
    previous_handlers = {}
    if threading.current_thread() is threading.main_thread():
        def stop_signal(signum, frame):
            raise KeyboardInterrupt
        for signum in (signal.SIGTERM, signal.SIGHUP):
            previous_handlers[signum] = signal.signal(signum, stop_signal)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print('\nStopping. Running work is pausing at its checkpoint…', flush=True)
    finally:
        server.stopping.set()
        hub.shutdown()
        server.watcher.stop()
        server.server_close()
        for signum, handler in previous_handlers.items():
            signal.signal(signum, handler)
    return 0
