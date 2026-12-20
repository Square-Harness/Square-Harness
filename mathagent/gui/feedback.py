# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Private, explicit-consent feedback snapshots. Never follows workspace references."""
import base64
import binascii
import contextlib
import contextvars
from functools import partial
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import urllib.parse
import urllib.request
import uuid
import zipfile

from .. import runtime
from . import chat_format, store

MAX_IMAGES = 3
MAX_IMAGE_BYTES = 3 * 1024 * 1024
MAX_TRACE_BYTES = 32 * 1024 * 1024
_CATEGORIES = {'answer', 'bug', 'math', 'suggestion', 'other'}
_ARTIFACT = re.compile(r'^\d{4,}-[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.(?:md|json|jsonl)$')
_SECRET_KEYS = re.compile(r'(?:apikey|authorization|cookie|password|credential|webhook|privatekey|accesstoken|guitoken|cfaccessjwtassertion|secret)', re.I)
# Credentials by their shape alone, precise enough that a note holding one is refused (secret_in), and removed first
# from a report and from an imported memory file (_text): (pattern, replacement, the name secret_in gives it, and a
# check of the match or None). The name never holds a part of the match: it goes into an error and a log.
def _key_body(match):
    """Whether what follows a provider's prefix is a key, not a name that merely starts like one
    (hf_hub_download_timeout, sk-learn-contrib-imbalanced-learn, npm_config_registry, which refused ordinary notes).
    Such a name is lower-case words; a key, taken whole, holds a digit or mixes the two cases. Asking for an
    unbroken run of sixteen letters and digits with a digit in it let real keys through, in reports as in notes:
    those whose body is cut by - or _ (a third of GitLab's) and those made of letters only."""
    body = match.group(1)
    return any(char.isdigit() for char in body) or (any(char.islower() for char in body)
                                                    and any(char.isupper() for char in body))


_KEYS = (
    # Keys whose prefix names their provider.
    (re.compile(r'\b(?:sk-(?:di-|or-|proj-|ant-)?|hf_|r8_|fw_|gh[pousr]_|github_pat_|glpat-|npm_|xox[abposr]-|xapp-'
                r'|xoxe\.xox[bp]-|[sr]k_(?:live|test)_|AIza)([A-Za-z0-9._-]{16,})'), '[REDACTED KEY]',
     'a key with a provider\'s prefix', _key_body),
    (re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'), '[REDACTED KEY]', 'an AWS access key', None),
    # Not \b before eyJ: every -eyJ of a long run was then a new start that read the run to its end (250,000
    # characters of "eyJ-" held the whole server for six seconds).
    (re.compile(r'(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'), '[REDACTED JWT]',
     'a signed token (JWT)', None),
    (re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)'),
     '[REDACTED PRIVATE KEY]', 'a private key', None),
)

# The two shapes below are found by walking the text once, from the mark that anchors them ("://", ":" or "="). As
# single patterns they were quadratic or worse on long unbroken text (6,000 characters of "token_token_…" took 29
# seconds, 12,000 took 233, with every other thread of the server held meanwhile).
_ADDRESS_SECRET = re.compile(r'[^\s:/@]+:([^\s@/]+)@')
_SCHEME = frozenset('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-')


def _address_passwords(text):
    """The spans of the passwords inside addresses: scheme://user:password@host."""
    spans, at = [], text.find('://')
    while at >= 0:
        start = at
        while start > 0 and text[start - 1] in _SCHEME:
            start -= 1
        found = _ADDRESS_SECRET.match(text, at + 3) if any(char.isalpha() for char in text[start:at]) else None
        if found:
            spans.append(found.span(1))
        at = text.find('://', at + 3)
    return spans


_NAME = frozenset('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-')
_NAME_WORDS = frozenset(('token', 'secret', 'password', 'passwd', 'pwd', 'apikey', 'accesskey', 'privatekey', 'authtoken',
                         'auth', 'authorization', 'credential', 'credentials'))
_NAME_PAIRS = frozenset((('api', 'key'), ('access', 'key'), ('private', 'key')))
_ASSIGNED = re.compile(r'''\s*(?:Bearer\s+)?["']?([^\s"'`,;]{8,})''', re.I)


def _credential_name(name):
    """Whether a name says it holds a credential: one of its parts, between _ . -, is such a word (GITHUB_TOKEN,
    db.password, api_key), and every part after it is a word too."""
    parts = name.lower().split('_')
    parts = [piece for part in parts for dotted in part.split('.') for piece in dotted.split('-')]
    # words[i]: every part from i on is a word. Computed once: asked again for each part, a long name made of such
    # words and ending in a separator was read whole each time.
    words = [True] * (len(parts) + 2)
    for index in range(len(parts) - 1, -1, -1):
        words[index] = words[index + 1] and bool(parts[index])
    for index, part in enumerate(parts):
        rest = index + (2 if (part, parts[index + 1] if index + 1 < len(parts) else '') in _NAME_PAIRS else 1)
        if (part in _NAME_WORDS or rest == index + 2) and words[rest]:
            return True
    return False


def _named_values(text):
    """The spans of the values in NAME = value and "name": "value" whose name says it holds a credential, when the
    value could be one: no space, eight characters or more, letters and digits. A report and an imported file lose
    them; a note is not refused for one (a recurrence written `token: T_{n+1}=2T_n+1` was)."""
    spans, done = [], 0
    # The next of each mark is looked for only once the last one was used: looked for at every step, the mark a text
    # does not hold was searched to its end each time (a megabyte of "a:" took four seconds).
    colon, equal = text.find(':'), text.find('=')
    while True:
        if colon < 0 and equal < 0:
            return spans
        if equal < 0 or 0 <= colon < equal:
            at, colon = colon, text.find(':', colon + 1)
        else:
            at, equal = equal, text.find('=', equal + 1)
        if at < done:
            continue
        end = at
        while end > 0 and text[end - 1].isspace():
            end -= 1
        if end > 0 and text[end - 1] in '"\'':
            end -= 1
        start = end
        while start > 0 and text[start - 1] in _NAME:
            start -= 1
        if start == end or not _credential_name(text[start:end]):
            continue
        value = _ASSIGNED.match(text, at + 1)
        if value:
            # A value without a digit or a letter holds no shorter one that has both: nothing in it is looked at
            # again, except a mark that ends it, whose own value comes after (secret:refresh_token: abc12345).
            done = value.end() - 1
            if any(char.isdigit() for char in value.group(1)) and any(char.isascii() and char.isalpha() for char in value.group(1)):
                spans.append(value.span(1))


def _without(text, spans):
    for start, end in reversed(spans):
        text = text[:start] + '[REDACTED]' + text[end:]
    return text


# "the password is ...": only where a report or an import is cleaned.
_SPOKEN = (re.compile(r"""(\b(?:password|passphrase|passcode)\s+(?:is|was|=|:)\s+["'\u201c]?)"""
                      r"""(?=[^\s"'`,;]*[0-9])(?=[^\s"'`,;]*[A-Za-z])[^\s"'`,;]{8,}""", re.I), r'\1[REDACTED]')
_PATTERNS = (
    (re.compile(r'https://hooks\.slack\.com/[^\s<>"\']+', re.I), '[REDACTED WEBHOOK]'),
    (re.compile(r'\bBearer\s+[A-Za-z0-9._~+/-]+=*', re.I), 'Bearer [REDACTED]'),
    (re.compile(r'\b(?:sk-(?:di-)?|hf_)[A-Za-z0-9._-]{8,}'), '[REDACTED KEY]'),
    (re.compile(r'\b(?:xox[bp]-|xapp-|xoxe\.xox[bp]-)[A-Za-z0-9.-]{8,}'), '[REDACTED SLACK TOKEN]'),
    (re.compile(r'(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+'), '[REDACTED JWT]'),
    (re.compile(r'(?<![A-Fa-f0-9])[A-Fa-f0-9]{64}(?![A-Fa-f0-9])'), '[REDACTED TOKEN OR DIGEST]'),
    (re.compile(r'([?&#](?:token|key|api_key|access_token)=)[^\s&#"\']+', re.I), r'\1[REDACTED]'),
    # Prefix-less provider keys and interface tokens: a long key-shaped string after a credential word.
    (re.compile(r'''(\b(?:api[-_ ]?keys?|keys?|tokens?|secrets?|passwords?|credentials?|bearer|auth)\b[^\r\n]{0,40}?)'''
                r'''(?<![A-Za-z0-9_-])(?![0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![A-Za-z0-9_-]))'''
                r'''(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}''', re.I), r'\1[REDACTED KEY]'),
    (re.compile(r'''((?:["']?)(?:api[-_ ]?key|authorization|set-cookie|cookie|password|access[-_ ]?token|gui[-_ ]?token|webhook)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;]+)''', re.I), r'\1[REDACTED]'),
)


def _id(value):
    if not isinstance(value, str):
        raise ValueError('A saved UUID is required')
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise ValueError('A saved UUID is required') from None
    if str(parsed) != value:
        raise ValueError('A canonical saved UUID is required')
    return value


def _directory(path, create=False, private=False):
    """Reject symlink ancestors as well as the final path (including dangling links)."""
    path = Path(os.path.abspath(path))
    missing = []
    for part in (path, *path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            missing.append(part)
            continue
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError('Unsafe feedback or trace directory')
    if create:
        for part in reversed(missing):
            part.mkdir(mode=0o700)
    elif missing:
        raise store.NotFound('Unknown feedback or trace directory')
    if private:
        info = path.stat()
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError('Feedback storage must be owned by this user with mode 0700')
    return path


def _read(path, limit, *, private=False):
    _directory(Path(path).parent)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        raise store.NotFound('Unknown feedback or trace file') from None
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or (private and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600))):
            raise ValueError('Unsafe feedback or trace file')
        if info.st_size > limit:
            raise ValueError('Full trace exceeds the 32 MiB export limit; send without the trace or choose a smaller conversation')
        with os.fdopen(fd, 'rb') as stream:
            fd = None
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('Full trace exceeds the 32 MiB export limit; send without the trace or choose a smaller conversation')
        return data
    finally:
        if fd is not None:
            os.close(fd)


def _storage(root, create=False):
    configured = None if runtime.desktop else os.environ.get('SH_FEEDBACK_DIR')
    if configured and not Path(configured).is_absolute():
        raise ValueError('SH_FEEDBACK_DIR must be an absolute private path')
    workspace = Path(os.path.abspath(root))
    fallback = workspace / '.mathagent' / 'feedback'
    path = Path(os.path.abspath(configured)) if configured else fallback
    if configured and path != fallback and (path == workspace or workspace in path.parents):
        raise ValueError('Feedback storage must be outside the served workspace or its protected .mathagent directory')
    return _directory(path, create=create, private=True)


_HELD = contextvars.ContextVar('feedback_held_secrets', default=None)


def _held_secrets(root=None, extra=()):
    """Exact values of the credentials this server holds, whatever their syntax.

    Prefix-less keys (DeepInfra) and the interface token match no pattern, and the recommended
    launcher passes the provider key in a file, so the environment scan alone never sees it. Every hosted
    provider's key is read, whichever profile runs."""
    values = {value for value in extra if isinstance(value, str)}
    for name, secret in os.environ.items():
        if _SECRET_KEYS.search(re.sub(r'[^a-z]', '', name.lower())):
            values.add(secret)
    from ..api_profiles import HOSTED_PROFILES
    from ..deepinfra import read_api_key
    from . import feedback_slack
    token = Path(root or os.devnull) / '.mathagent' / 'gui-token'
    readers = [partial(read_api_key, profile.key_file_env, profile.key_env, profile.display)
               for profile in HOSTED_PROFILES.values()]
    if not runtime.desktop:
        readers.extend((_webhook, lambda: (feedback_slack.settings() or ('',))[0]))
    if root and token.exists():
        readers.append(lambda: _read(token, 4096).decode('ascii', 'replace'))
    for read in readers:
        try:
            values.add(read() or '')
        except Exception:  # A missing or invalid credential is simply not held.
            pass
    return tuple(sorted({value.strip() for value in values if len(value.strip()) >= 8}, key=len, reverse=True))


@contextlib.contextmanager
def _redacting(root, secrets=()):
    marker = _HELD.set(_held_secrets(root, secrets))
    try:
        yield
    finally:
        _HELD.reset(marker)


def _text(value):
    # Exact values first: a pattern could otherwise cut a held secret and leave part of it.
    held = _HELD.get()
    for secret in _held_secrets() if held is None else held:
        value = value.replace(secret, '[REDACTED]')
    for pattern, replacement, _, real in _KEYS:
        value = pattern.sub(replacement if real is None else
                            lambda match: replacement if real(match) else match.group(0), value)
    value = _without(value, _address_passwords(value))
    value = _without(value, _named_values(value))
    for pattern, replacement in (_SPOKEN, *_PATTERNS):
        value = pattern.sub(replacement, value)
    return value


def scrub(text):
    """`text` with every credential a report removes replaced by a marker (an import of another assistant's memory)."""
    return _text(text)


def secret_in(text):
    """What kind of credential `text` holds, or '': a key this server holds, or a credential by a precise shape (_KEYS,
    a password inside an address). A note of the Assistant's memory refuses it (mathagent.memory.secret). The answer
    names the kind and never quotes the match: it goes to the model, to a conversation line and to the server's log.
    The wider patterns of a report (a value after a name such as token or key, a long identifier after such a word)
    stay out: they refused ordinary mathematical notes."""
    if any(held in text for held in _held_secrets()):
        return 'a key this application uses'
    for pattern, _, kind, real in _KEYS:
        if any(real is None or real(found) for found in pattern.finditer(text)):
            return kind
    return 'a password inside an address' if _address_passwords(text) else ''


_DESKTOP_TOOLS = ('run_shell', 'shell_status', 'github_read')


def _redact(value):
    if isinstance(value, dict):
        value = {key: item for key, item in value.items() if key not in (
            'index_view', 'dependency_entries', 'standing_context', 'notes_context', 'tool_cache',
            'personal_context', 'memory_tool', 'frozen', 'notes_seen', 'dropped_notes')}
        for key in ('brief', 'solver_leads'):
            if isinstance(value.get(key), dict):
                value[key] = {k: v for k, v in value[key].items() if k in ('entries', 'omitted', 'sha256')}
        if value.get('tool_name') in ('read_index', 'list_index') and 'content' in value:
            value['content'] = '[Prior research record omitted]'
        # A trace may be shared later, even after moving a desktop chat to a server.
        # Cover the transcript, model history, pending calls and serialized job receipts.
        if value.get('tool_name') in _DESKTOP_TOOLS or (
                value.get('role') == 'tool' and value.get('name') in _DESKTOP_TOOLS):
            value['content'] = '[Desktop result omitted]'
        if value.get('name') in _DESKTOP_TOOLS and 'arguments' in value:
            value['arguments'] = '[Desktop arguments omitted]'
        call = value.get('call')
        function = call.get('function') if isinstance(call, dict) else None
        if isinstance(function, dict) and function.get('name') in _DESKTOP_TOOLS and 'result' in value:
            value['result'] = '[Desktop result omitted]'
        if {'workdir', 'call_id', 'automatic', 'status'} <= value.keys():
            return {'status': _redact(value['status']), 'result': '[Desktop result omitted]'}
        # read_conversation can quote just a slice of a tool result. It carries the
        # original role but no tool identifier, so no complete receipt is available.
        if runtime.desktop and value.get('role') == 'tool' and 'source_excerpt' in value:
            value['source_excerpt'] = '[Archived tool result omitted]'
        # The Assistant's notes describe the user beyond this conversation: a report keeps that the memory
        # tool was used, never what it read or wrote, nor the line announcing a saved note.
        if value.get('tool_name') == 'memory' and 'content' in value:
            value['content'] = '[Assistant notes omitted]'
        if value.get('role') == 'notice' and isinstance(value.get('memory'), dict):
            value.update(content='[Assistant notes omitted]', memory={'action': value['memory'].get('action')})
        if value.get('name') == 'memory' and 'arguments' in value:
            value['arguments'] = '[Assistant notes omitted]'
        if isinstance(function, dict) and function.get('name') == 'memory' and 'result' in value:
            value['result'] = '[Assistant notes omitted]'  # a memory call of a turn that stopped before its end
        return {key: ('[REDACTED]' if _SECRET_KEYS.search(re.sub(r'[^a-z]', '', key.lower()))
                       or key.lower() in {'token', 'headers', 'request_headers', 'response_headers'} else _redact(item))
                for key, item in value.items()}
    if isinstance(value, list):
        return [_redact(item) for item in value]
    if isinstance(value, str):
        # Tool arguments and HTTP payloads can be nested serialized JSON.
        if value.lstrip().startswith(('{', '[')):
            try:
                return json.dumps(_redact(json.loads(value)), ensure_ascii=False)
            except (ValueError, RecursionError):
                pass
        from ..briefs import LEAD_START, LEAD_END
        from ..memory import CONTEXT, STANDING, WORKER
        if value.startswith((CONTEXT, STANDING)) or WORKER in value:
            # Early Write-up journals embedded the worker block inside a larger instruction
            # with no closing delimiter. Omit that entire field from traces of older jobs.
            return '[Assistant notes omitted]'
        value = re.sub(re.escape(LEAD_START) + '.*?' + re.escape(LEAD_END), '[Prior research record omitted]', value, flags=re.S)
        return _text(value)
    return value


def _json(value):
    return json.dumps(_redact(value), ensure_ascii=False, indent=2).encode('utf-8')


def _lines(text):
    result = []
    for line in text.splitlines(keepends=True):
        try:
            result.append(json.dumps(_redact(json.loads(line)), ensure_ascii=False) + ('\n' if line.endswith('\n') else ''))
        except ValueError:
            result.append(_text(line))  # Running streams may have a partial final JSON line.
    return ''.join(result).encode()


def _snapshot_models(states, records, transcript):
    """Report what was running in this snapshot. Never guess from the server or chat default."""
    work = [state for state in states if state.get('status') == 'running']
    work += [record for record in records if record.get('state') in ('running', 'pausing')]
    scope = 'running in snapshot'
    if not work:
        # Older steps can lose their checkpoint. Match replies to the submitted turn by chain:
        # a later message may already be saved while it waits for its first step.
        scope = 'saved turns and started runs'
        work = states + [record for record in records if record.get('started_at')]
        replied = set()
        for item in reversed(transcript):
            if not isinstance(item, dict) or not isinstance(chain := item.get('chain', ''), str):
                continue
            if item.get('role') == 'assistant':
                replied.add(chain)
            elif item.get('role') == 'user' and chain in replied:
                replied.remove(chain)  # Legacy turns without chain IDs are paired in transcript order.
                if not item.get('discarded'):
                    work.append(item)
    models = sorted({model for item in work if isinstance(model := item.get('model'), str)
                     and model.strip() and model.isprintable()})
    if not models:
        return {}
    label = models[0] if len(models) == 1 else 'mixed (' + ', '.join(models) + ')'
    return {'model': label if len(label) <= 300 else 'see trace', 'model_scope': scope}


def _trace(root, chat_id):
    """Snapshot selected saved chat and linked jobs, never files mentioned in their text."""
    chat_id = _id(chat_id)
    base = _directory(Path(root) / '.mathagent')
    chat_path = _directory(base / 'chats') / (chat_id + '.json')
    raw = _read(chat_path, MAX_TRACE_BYTES)
    try:
        chat, size = chat_format.unpack(json.loads(raw), len(raw), store.MAX_FILE_BYTES)
    except (ValueError, UnicodeError):
        raise ValueError('Cannot export an invalid saved conversation') from None
    if not isinstance(chat, dict) or chat.get('id') != chat_id or not isinstance(chat.get('transcript'), list):
        raise ValueError('Cannot export an invalid saved conversation')
    if size > MAX_TRACE_BYTES:
        raise ValueError('Full trace exceeds the 32 MiB export limit; send without the trace or choose a smaller conversation')
    remaining = MAX_TRACE_BYTES - size
    omissions = []
    related = set()
    entries = list(chat['transcript'])
    chains = chat.get('chains') if isinstance(chat.get('chains'), dict) else {}
    states = [state for state in [chat.get('assistant_state'), *chains.values()] if isinstance(state, dict)]
    runs = chat.get('runs') if isinstance(chat.get('runs'), dict) else {}
    records = [record for record in runs.values() if isinstance(record, dict)]
    for state in states:
        state.pop('personal_context', None)
    files = {'conversation.json': _json(chat)}
    entries += [child for state in states for child in state.get('children', []) if isinstance(state.get('children'), list)]
    # A child whose run is still open keeps its worker fields in the run's checkpoint.
    entries += [record['checkpoint'] for record in records if isinstance(record.get('checkpoint'), dict)]
    # The jobs the conversation's runs own (a job started from a card, or again from its page).
    entries += [{'job_id': (record.get('job') or {}).get('id'), 'mode': record.get('skill')}
                for record in records if isinstance(record.get('job'), dict)]
    for entry in entries:
        if not isinstance(entry, dict) or not entry.get('job_id'):
            continue
        mode = (entry.get('action') or {}).get('mode') if isinstance(entry.get('action'), dict) else entry.get('mode')
        if not isinstance(mode, str):
            continue
        folder = 'proofs' if mode == 'prove' else 'checks' if mode == 'check' else 'research' if mode in {'literature', 'referee', 'detailed_review', 'quick_review', 'explain', 'writeup', 'summarize'} else None
        if folder:
            related.add((folder, _id(entry['job_id'])))
    for folder, job_id in sorted(related):
        prefix = f'workers/{folder}/{job_id}'
        try:
            directory = _directory(base / folder / job_id)
        except store.NotFound:
            omissions.append({'name': prefix, 'reason': 'Linked job no longer exists'})
            continue
        paths = [(directory / name, name) for name in ('state.json', 'report.md', 'ledger.md', 'proof.md')]
        artifact_dir = directory / 'artifacts'
        if artifact_dir.exists() or artifact_dir.is_symlink():
            _directory(artifact_dir)
            paths += [(p, 'artifacts/' + p.name) for p in sorted(artifact_dir.iterdir()) if _ARTIFACT.fullmatch(p.name)]
        for path, name in paths:
            if not path.exists() and not path.is_symlink():
                if name == 'state.json':
                    omissions.append({'name': prefix + '/' + name, 'reason': 'Linked job snapshot is missing'})
                continue
            data = _read(path, remaining)
            remaining -= len(data)
            try:
                text = data.decode('utf-8')
            except UnicodeError:
                raise ValueError('A linked trace file is not valid UTF-8') from None
            if name.endswith('.json'):
                try:
                    data = _json(json.loads(text))
                except ValueError:
                    raise ValueError('A linked job snapshot is invalid JSON') from None
            elif name.endswith('.jsonl'):
                data = _lines(text)
            else:
                try:  # Research request/stream artifacts use .md even when their content is JSON.
                    data = _json(json.loads(text))
                except ValueError:
                    data = _lines(text)
            files[prefix + '/' + name] = data
    if sum(len(data) for data in files.values()) > MAX_TRACE_BYTES:
        raise ValueError('Redacted full trace exceeds the 32 MiB export limit; send without the trace')
    return files, omissions, _snapshot_models(states, records, chat['transcript'])


def _manifest(files, omissions=()):
    return {'files': [{'name': name, 'size': len(data)} for name, data in files.items()],
            'size': sum(map(len, files.values())), 'omissions': list(omissions),
            'scope': 'Selected saved conversation and linked worker traces; no original workspace files',
            'snapshot': True, 'redacted': True}


def _zip(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive_file:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, time.gmtime()[:6])
            info.external_attr = 0o600 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive_file.writestr(info, data)
    return output.getvalue()


def preview(root, chat_id, secrets=()):
    with _redacting(root, secrets):
        files, omissions, _ = _trace(root, chat_id)
        return _manifest(files, omissions)


def archive(root, chat_id, secrets=()):
    with _redacting(root, secrets):
        files, omissions, _ = _trace(root, chat_id)
        files['manifest.json'] = _json(_manifest(files, omissions))
    return _zip(files)


def _images(items):
    if not isinstance(items, list) or len(items) > MAX_IMAGES:
        raise ValueError('Attach at most three screenshots')
    result = {}
    for index, item in enumerate(items, 1):
        if not isinstance(item, dict) or set(item) - {'name', 'mime', 'data'}:
            raise ValueError('Invalid screenshot attachment')
        mime, encoded = item.get('mime'), item.get('data')
        if not isinstance(mime, str) or mime not in {'image/png', 'image/jpeg', 'image/webp'} or not isinstance(encoded, str):
            raise ValueError('Screenshots must be PNG, JPEG or WebP')
        if len(encoded) > 4 * ((MAX_IMAGE_BYTES + 2) // 3):
            raise ValueError('Each screenshot must be at most 3 MiB')
        try:
            data = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise ValueError('Invalid screenshot encoding') from None
        valid = (mime == 'image/png' and data.startswith(b'\x89PNG\r\n\x1a\n')
                 or mime == 'image/jpeg' and data.startswith(b'\xff\xd8\xff')
                 or mime == 'image/webp' and len(data) >= 12 and data[:4] == b'RIFF' and data[8:12] == b'WEBP')
        if not valid or len(data) > MAX_IMAGE_BYTES:
            raise ValueError('Screenshot contents do not match its image type or exceed 3 MiB')
        suffix = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}[mime]
        result[f'screenshots/screenshot-{index}.{suffix}'] = data
    return result


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _webhook():
    filename = os.environ.get('SH_FEEDBACK_WEBHOOK_FILE')
    if not filename:
        return None
    if not Path(filename).is_absolute():
        raise ValueError('Feedback webhook secret file must be absolute')
    value = _read(Path(filename), 4096, private=True).decode('ascii').strip()
    parsed = urllib.parse.urlsplit(value)
    if (parsed.scheme != 'https' or parsed.hostname != 'hooks.slack.com' or parsed.port is not None
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or not re.fullmatch(r'/services/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+', parsed.path)):
        raise ValueError('Feedback webhook must be an HTTPS Slack incoming webhook')
    return value


def config():
    from . import feedback_slack
    try:
        mode = 'saved'
        if not runtime.desktop:
            mode = 'slack_files' if feedback_slack.settings() else 'webhook' if _webhook() else 'saved'
    except (OSError, ValueError, UnicodeError):
        mode = 'saved'  # A partial/invalid bot configuration never falls back to a webhook.
    return {'enabled': True, 'delivery_configured': mode != 'saved', 'delivery_mode': mode, 'max_images': MAX_IMAGES,
            'max_image_bytes': MAX_IMAGE_BYTES, 'max_description_chars': 8000,
            'max_trace_bytes': MAX_TRACE_BYTES, **({'desktop': True} if runtime.desktop else {})}


def _write(path, data):
    fd, temporary = tempfile.mkstemp(prefix='.feedback-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        _sync(path.parent)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _sync(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _notify(report):
    webhook = _webhook()
    if not webhook:
        return False
    text = f'SH feedback · {report["category"]} · report {report["id"]}'
    metadata = report['metadata']
    details = [f'{key}: {metadata[key]}' for key in
               ('reporter_email', 'version', 'build', 'model', 'model_scope', 'service_tier') if metadata.get(key)]
    if details:
        text += '\n' + ' · '.join(details)
    summary = report['description'][:1200]
    if len(report['description']) > 1200:
        summary += '\n[Notification excerpt; complete description is in the private report.]'
    text += '\n' + summary
    # Plain Slack text must not turn user-provided strings into mentions or links.
    text = text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
    if report.get('archive_url', '').startswith(('https://', 'http://')):
        text += '\nProtected report archive: ' + report['archive_url']
    request = urllib.request.Request(webhook, json.dumps({'text': text}).encode(), {'Content-Type': 'application/json'}, method='POST')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    with opener.open(request, timeout=10) as response:
        if not 200 <= response.status < 300:
            raise ValueError('Feedback delivery failed')
        if response.read(1024).strip() != b'ok':
            raise ValueError('Feedback delivery was not acknowledged')
    return True


def save(root, body, metadata=None, secrets=()):
    with _redacting(root, secrets):
        return _save(root, body, metadata)


def _save(root, body, metadata):
    if not isinstance(body, dict) or set(body) - {'category', 'description', 'chat_id', 'include_trace', 'images', 'rating', 'tags'}:
        raise ValueError('Unknown feedback fields')
    category, description = body.get('category'), body.get('description')
    from . import feedback_events
    rating, reasons = body.get('rating'), []
    tags = feedback_events.report_tags(category, body.get('tags'))
    if rating is not None:  # The form's thumb on an answer of the open conversation.
        if not isinstance(rating, dict) or set(rating) - {'chat_id', 'answer', 'value', 'reasons'}:
            raise ValueError('Unknown rating fields')
        reasons, _ = feedback_events.rating_fields(rating.get('value'), rating.get('reasons', []),
                                                   description if isinstance(description, str) else '', 8000)
        if rating.get('answer') is not None and type(rating.get('answer')) is not int:
            raise ValueError('Choose a final answer of this conversation')
    if category == 'answer' and rating is None:
        raise ValueError('Rate the answer with a thumb up or down')
    # A thumb, or a listed kind of bug or idea, says enough unless Other is chosen; anything else needs words.
    optional = (rating is not None and 'other' not in reasons) or (bool(tags) and 'other' not in tags)
    if (not isinstance(category, str) or category not in _CATEGORIES or not isinstance(description, str)
            or not (description.strip() or optional) or len(description) > 8000):
        raise ValueError('Choose what the feedback is about and describe it in 1–8000 characters')
    include_trace = body.get('include_trace', False)
    if type(include_trace) is not bool:
        raise ValueError('Trace consent must be true or false')
    chat_id = body.get('chat_id')
    if chat_id is not None:
        _id(chat_id)  # Consent-off never reads the conversation's text (a thumb reads only its rated turn's structure).
    if include_trace and chat_id is None:
        raise ValueError('Choose a conversation before including its trace')
    files = _images(body.get('images', []))
    omissions = []
    safe_metadata = {key: value for key, value in (metadata or {}).items()
                     if key in {'version', 'build', 'tier', 'email', 'reporter_email', 'api_profile', 'service_tier'}
                     and isinstance(value, str) and len(value) <= 300}
    if include_trace:
        traces, omissions, models = _trace(root, chat_id)
        safe_metadata.update(models)
        files.update({'trace/' + name: data for name, data in traces.items()})
    identifier = str(uuid.uuid4())
    # Every report carries the machine-readable record the analysis reads; the rated turn's details only with a thumb.
    # Its model is the one the consented trace shows (main's rule: never guessed from the server default).
    event = {'id': identifier, 'type': 'report', 'category': category, 'tags': tags, 'trigger': 'form',
             'created_at': time.time(), **feedback_events._base(safe_metadata), 'model': safe_metadata.get('model', ''),
             'chat_id': chat_id}
    described = None
    if rating is not None:
        event.update(rating=rating['value'], reasons=reasons)
        try:
            described, _, _ = feedback_events.describe(root, rating.get('chat_id'), rating.get('answer'), safe_metadata)
        except (store.NotFound, ValueError):
            pass  # The rated answer is gone (conversation deleted, answer replaced): the report keeps the thumb alone.
        else:
            event.update(**described)
    report = {'id': identifier, 'category': category, 'description': _text(description.strip()),
              'chat_id': chat_id, 'include_trace': include_trace, 'created_at': time.time(),
              'metadata': _redact(safe_metadata), 'status': 'saved',
              'archive_url': '/api/feedback/' + identifier + '/archive', 'event': event}
    prefix = '' if runtime.desktop else os.environ.get('SH_FEEDBACK_REPORT_BASE_URL', '')
    if prefix:
        if '{tenant}' in prefix:
            email = safe_metadata.get('reporter_email', '')
            if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email) or len(email) > 254:
                raise ValueError('Hosted feedback archive links require a verified reporter email')
            prefix = prefix.replace('{tenant}', hashlib.sha256(email.strip().casefold().encode()).hexdigest()[:16])
        parsed = urllib.parse.urlsplit(prefix)
        loopback_http = parsed.scheme == 'http' and parsed.hostname in {'127.0.0.1', '::1', 'localhost'}
        if (not (parsed.scheme == 'https' or loopback_http) or not parsed.hostname
                or parsed.username or parsed.password or parsed.query or parsed.fragment or '{' in prefix or '}' in prefix):
            raise ValueError('Feedback report base URL must be HTTPS (HTTP is allowed only for localhost)')
        report['archive_url'] = prefix.rstrip('/') + '/' + identifier + '/archive'
    files['report.json'] = _json(report)
    manifest = _manifest(files, omissions)
    report.update(files=manifest['files'], size=manifest['size'], omissions=omissions)
    files['manifest.json'] = _json(manifest)
    storage = _storage(root, create=True)
    directory = Path(tempfile.mkdtemp(prefix='.pending-', dir=storage))
    # The report is durable before any notification is attempted.
    _write(directory / 'archive.zip', _zip(files))
    _write(directory / 'report.json', _json(report))
    published = storage / identifier
    os.replace(directory, published)
    directory = published
    _sync(storage)
    if described is not None:  # The form's thumb shows under its answer too; the report is published whatever happens here.
        try:
            feedback_events.remember_rating(root, event['chat_id'], event['answer'], event['rating'], reasons,
                                            report['description'], None)
        except Exception:
            report['rating_error'] = 'The rating is in the report but not shown under its answer.'
    if runtime.desktop:
        return report
    try:
        from . import feedback_slack
        delivered = feedback_slack.deliver(report,
            _read(directory / 'archive.zip', MAX_TRACE_BYTES + MAX_IMAGES * MAX_IMAGE_BYTES + 1024 * 1024, private=True),
            [(name, data) for name, data in files.items() if name.startswith('screenshots/')],
            lambda: _write(directory / 'report.json', _json(report)))
        if delivered is None:
            delivered = _notify(report)  # Existing webhook-only installations keep their summary delivery.
        if delivered:
            report['status'] = 'delivered'
    except Exception:  # Never return webhook URLs, HTTP bodies or provider exceptions to the browser.
        report['delivery_error'] = 'Notification failed; the private report is saved.'
    try:
        from . import feedback_slack
        feedback_slack.post_report_signal(report)
    except Exception:  # The report itself is delivered or saved; a missing signal only leaves the count short.
        report['signal_error'] = 'The signals channel was not notified.'
    _write(directory / 'report.json', _json(report))
    return report


def list_reports(root):
    try:
        directory = _storage(root)
    except store.NotFound:
        return []
    result = []
    for child in directory.iterdir():
        try:
            _id(child.name)
        except ValueError:
            continue
        _directory(child, private=True)
        result.append(json.loads(_read(child / 'report.json', MAX_TRACE_BYTES, private=True)))
    return sorted(result, key=lambda item: item['created_at'], reverse=True)


def read_archive(root, report_id):
    directory = _directory(_storage(root) / _id(report_id), private=True)
    return _read(directory / 'archive.zip', MAX_TRACE_BYTES + MAX_IMAGES * MAX_IMAGE_BYTES + 1024 * 1024, private=True)
