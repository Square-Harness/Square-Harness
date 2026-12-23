# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Opt-in hosted transport for a pinned DeepSeek checkpoint: DeepInfra, and the base of other hosted profiles.

Credentials stay outside model payloads and are sent only to the configured,
approved origin. Token preflight is deliberately labelled an estimate: the
documented tokenizer does not expose every chat-template and tool option.

`DeepInfra` carries the robust hosted transport (retry windows, busy waits, silent-start detection, replays, the
tester ledger). Its provider-specific values are class attributes; another hosted provider of the same model is a
subclass that overrides them (mathagent.openrouter.OpenRouter). Which one runs is the --api-profile.
"""
import copy
import hashlib
import ipaddress
import json
import os
import random
import secrets
import stat
import sys
import threading
import time
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from functools import wraps
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request

from . import images
from .agent import AgentError, ModelNotDispatched
from .backends import (MeasuredStreamCancellation, OpenAICompatible, ProviderStreamError, RepetitionLoop,
                       SilentStreamStart, StalledStream, StreamDeadline, ToolStreamError)
from .call_policy import CONTEXT_MARGIN
from .jsonutil import utf8_bytes, utf8_json
from .model_limits import HOSTED_DS4, MODEL_OUTPUT_TOKENS


BASE_URL = 'https://api.deepinfra.com/v1/openai'
MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1017'
LEGACY_MODEL = 'deepseek-ai/DeepSeek-V4-Flash-0731'
SUPPORTED_MODELS = (MODEL, LEGACY_MODEL)
CONTEXT_TOKENS = 1_048_576
MAX_OUTPUT_TOKENS = MODEL_OUTPUT_TOKENS
# Provider failures at scale (measured on DS4.1 Flash, November 2026): about 3% of accepted calls go silent,
# in bursts of a few minutes, and a fresh request usually starts at once; HTTP 429 and 503 refuse a request
# before any generation. A logical call is therefore sent up to RETRIES more times within its own deadline,
# for every key: at once after a silent start, after a growing pause after a refusal. A call whose output
# had started (a stream that stalled or broke mid-answer) is replayed at most REPLAYS times, and only by a
# caller that restarts the whole call (a worker); a conversation already showing text is never replayed.
RETRIES, REPLAYS = 4, 2
BACKOFF = (2, 5, 15, 30, 60)  # seconds before a new request after a refusal without Retry-After
LONGEST_RETRY_AFTER = 120  # a provider asking for a longer wait is not retried automatically
TITLE_OUTPUT_TOKENS, TITLE_SECONDS = 64, 15  # the bounded conversation-title call: its answer and its time
START_SECONDS = 30  # an accepted stream silent this long (plus prefill time) is closed and sent again
# A refusal made before any generation (HTTP 429 "Model busy", 500-504) costs nothing, and DeepInfra's overloads come in
# waves of a minute or more (measured 2026-11-26: about 37% of calls refused for hours, whatever the request size,
# reasoning or service tier). Such refusals do not use the RETRIES replacements: a call keeps sending again, every
# BUSY_STEP seconds at most, until BUSY_PATIENCE seconds have passed since its first refusal, and says so each time.
BUSY_PATIENCE = 300  # measured from the start of the call, so waits on other calls' cooldown count too
BUSY_STEP = 30  # longest pause between two sends (about 24-36 s with jitter) unless the provider asks for longer
MAX_REFUSALS = 60
NOTICE_EVERY = 45  # seconds between two "<provider> is busy" notices of one call (the first is always shown)
_cooldown = {'until': 0.0}
_cooldown_lock = threading.Lock()


class DeepInfraGenerationError(AgentError):
    """Provider failure that must reach the workflow before it dispatches more work."""

    def __init__(self, message, *, category='unknown', stream_progress=None, stats=None,
                 confirmed_terminal=False, output_started=False, retry_spent=False):
        super().__init__(message)
        self.category = category
        self.retryable = category in {'interrupted', 'service_unavailable', 'server_error'}
        self.stream_progress = dict(stream_progress or {})
        self.stats = dict(stats or {})
        self.confirmed_terminal = confirmed_terminal
        self.output_started = output_started
        self.retry_spent = retry_spent
        self.provider = self.attempt_id = self.stop_reason = None

    @property
    def retry_before_output(self):
        return (self.confirmed_terminal and not self.retry_spent and self.category in {'server_error', 'service_unavailable'}
                and not self.started)

    @property
    def started(self):
        """Whether the provider had produced output for this request (reasoning counts)."""
        return bool(self.output_started or any(self.stream_progress.values()) or self.stats.get('eval_count'))


@dataclass
class _GenerationWindow:
    """One logical call: its deadline and the replacements it has used (a litreview replacement window starts
    spent). retry_spent means no replacement is left."""
    deadline: float
    retry_spent: bool
    retries: int = 0
    replays: int = 0
    replacement: bool = False  # a caller that replaces the whole call itself (litreview): refusals are not retried here
    failed_providers: tuple[str, ...] = ()
    retry_of: str | None = None
    retry_reason: str | None = None

    def spend(self, replay=False):
        self.retries += 1
        self.replays += bool(replay)
        self.retry_spent = self.retry_spent or self.retries >= RETRIES

    def failed(self, attempt_id, reason, provider):
        self.retry_of, self.retry_reason = attempt_id, reason
        if provider:
            self.failed_providers += (provider,)


_generation_window = ContextVar('deepinfra_generation_window', default=None)
# Who hears about refusals while a call waits (the owner's emit), and how long a call waits for a busy provider.
_refusal_notice = ContextVar('deepinfra_refusal_notice', default=None)
_busy_patience = ContextVar('deepinfra_busy_patience', default=None)
_dispatch_guard = ContextVar('dispatch_guard', default=None)


class ContextWithdrawn(ModelNotDispatched):
    """Permission to send a pending request changed before it was accepted."""


@contextmanager
def dispatch_guard(allowed):
    """Check the current request again after waiting for admission or a provider retry."""
    token = _dispatch_guard.set(allowed)
    try:
        yield
    finally:
        _dispatch_guard.reset(token)


def check_dispatch():
    allowed = _dispatch_guard.get()
    if allowed is not None and not allowed():
        raise ContextWithdrawn('Private context was withdrawn before model dispatch.')


def deferred_providers(payload):
    """Rank only providers that failed during this logical call. Never add a destination."""
    window = _generation_window.get()
    providers = (payload.get('_sh_repeated_provider'),) + (window.failed_providers if window else ())
    return {name: rank for rank, name in enumerate(providers, 1) if isinstance(name, str) and name}


class _GenerationTrace:
    """One hosted attempt. Keep counters and validated identifiers, never request or response text."""

    def __init__(self, service, request, payload):
        window = _generation_window.get()
        self.attempt_id = secrets.token_hex(8)
        self.generation_id = self.provider = self.finish = None
        self.started = time.monotonic()
        self.sent = self.first = self.last = None
        self.max_gap = 0
        self.info = dict(service=service, model=request['model'], attempt=self.attempt_id,
                         effort=request.get('reasoning_effort') or request.get('reasoning', {}).get('effort'),
                         retry_of=window.retry_of if window else None,
                         retry_reason=(window.retry_reason if window else None) or
                         ('repetition' if payload.get('_sh_repeated_provider') else None))
        route = request.get('provider', {})
        self.info['deferred'] = [name for name in deferred_providers(payload)
                                 if any(slug.partition('/')[0] == name for slug in route.get('only', ()))]

    def dispatch(self):
        self.sent = time.monotonic()
        self.info['sends'] = self.info.get('sends', 0) + 1

    def advance(self, now):
        if self.first is None:
            self.first = now
        else:
            self.max_gap = max(self.max_gap, now - self.last)
        self.last = now

    def report(self, reason):
        if self.sent is None:
            return
        now = time.monotonic()
        try:
            self.info.update(id=self.generation_id, provider=self.provider, finish=self.finish, outcome=reason,
                             elapsed_s=round(now - self.started, 3), before_send_s=round(self.sent - self.started, 3),
                             first_output_s=round(self.first - self.sent, 3) if self.first is not None else None,
                             max_gap_s=round(max(self.max_gap, now - (self.last or self.sent)), 3))
            if sys.stderr is not None:
                sys.stderr.write('Hosted generation ' + json.dumps(self.info, separators=(',', ':')) + '\n')
                sys.stderr.flush()
        except (OSError, ValueError, TypeError):
            pass  # A broken journal cannot affect accounting or model output.


@contextmanager
def busy_patience(seconds):
    """Wait at most this long for a busy provider in the calls made inside (a step with a fallback, such as routing)."""
    token = _busy_patience.set(seconds)
    try:
        yield
    finally:
        _busy_patience.reset(token)


@contextmanager
def refusal_notices(emit):
    """Tell this emit about every refusal the calls made inside are waiting out (the first owner keeps it)."""
    if emit is None or _refusal_notice.get() is not None:
        yield
        return
    token = _refusal_notice.set(emit)
    try:
        yield
    finally:
        _refusal_notice.reset(token)


def generation_deadline(timeout):
    """Do not give a replacement attempt a new per-call time allowance."""
    end = time.monotonic() + timeout
    window = _generation_window.get()
    return end if window is None else min(end, window.deadline)


@contextmanager
def generation_window(client, *, replacement=False, deadline=None):
    """Share one replacement across HTTP rejections, terminal SSE errors and nested callers."""
    if getattr(client, 'profile', None) not in HOSTED_DS4 or _generation_window.get() is not None:
        yield
        return
    end = generation_deadline(client.timeout)
    previous = _generation_window.set(_GenerationWindow(end if deadline is None else min(end, deadline), replacement,
                                                         replacement=replacement))
    try:
        yield
    finally:
        _generation_window.reset(previous)


def replaceable(exc, window, replay):
    """Whether a failed request may be sent again: a transient provider failure, replacements left, and
    (for a request whose output had started) a caller that restarts the whole call."""
    if (window is None or window.retry_spent or isinstance(exc, DeepInfraRefusal)
            or exc.category not in {'server_error', 'service_unavailable', 'interrupted', 'rate_limit'}):
        return False
    return not exc.started or (replay and window.replays < REPLAYS)


@contextmanager
def generation_attempts(client, emit, *, replay, before_retry=None, deadline=None):
    """One owner retries outside all its admission, reservation and journal steps.

    replay=False: the caller already showed the partial output (a conversation), so only a request that
    produced nothing is sent again.
    """
    if getattr(client, 'profile', None) not in HOSTED_DS4 or _generation_window.get() is not None:
        yield (nullcontext(),)
        return
    failed = []

    @contextmanager
    def attempt():
        try:
            yield
        except DeepInfraGenerationError as exc:
            cancel = getattr(client, 'cancel', None)
            if cancel is not None and cancel.is_set():
                raise KeyboardInterrupt from None
            window = _generation_window.get()
            if (not replaceable(exc, window, replay) or time.monotonic() >= window.deadline
                    or (before_retry and not before_retry(exc))):
                raise
            window.spend(replay=exc.started)
            window.failed(exc.attempt_id, exc.stop_reason or exc.category, exc.provider if exc.started else None)
            failed.append(exc)

    def attempts():
        while True:
            count = len(failed)
            yield attempt()
            if len(failed) == count:
                return
            exc, window = failed[-1], _generation_window.get()
            what = ('stopped in the middle of its answer' if exc.started else
                    'accepted the request but did not start' if isinstance(exc, DeepInfraSilentStart) else
                    'ended the request before producing output')
            delay = 0 if isinstance(exc, DeepInfraSilentStart) else (
                BACKOFF[min(window.retries, len(BACKOFF)) - 1] * random.uniform(.8, 1.2))
            remaining = min(window.deadline - time.monotonic(), getattr(client, 'remaining_seconds', float('inf')))
            if delay >= remaining:
                raise exc
            when = f'in {delay:.1f} s' if delay else 'now'
            emit('notice', f'The provider {what}. Retry {window.retries} {when}.')
            cancel = getattr(client, 'cancel', None)
            if cancel is None:
                time.sleep(delay)
            elif cancel.wait(delay):
                raise KeyboardInterrupt

    with generation_window(client, deadline=deadline), refusal_notices(emit):
        yield attempts()


def retry_generation_call(method):
    """Retry the entire worker call, including its durable accounting."""
    @wraps(method)
    def wrapped(self, *args, **kwargs):
        with generation_attempts(self.agent.client, self.emit, replay=True) as attempts:
            for attempt in attempts:
                with attempt:
                    return method(self, *args, **kwargs)
    return wrapped


def generation_stream(client, payload, emit):
    """Stream without replaying partial output. Memory review owns recovery after any output."""
    with generation_attempts(client, emit, replay=False) as attempts:
        for attempt in attempts:
            with attempt:
                yield from client.stream(payload)
                return


class DeepInfraSilentStart(DeepInfraGenerationError):
    """The provider accepted the request and sent no output before the caller's start limit. The caller
    closed the stream itself, so nothing was generated for it: it can be replaced like a terminal error."""

    def __init__(self, stream_progress=None, retry_spent=False, display='DeepInfra'):
        super().__init__(f'{display} accepted the request but did not start to answer.',
                         category='service_unavailable', stream_progress=stream_progress,
                         confirmed_terminal=True, retry_spent=retry_spent)


class DeepInfraRefusal(DeepInfraGenerationError):
    """A definitive HTTP rejection before any stream opened. Only this attempt is uncharged."""

    def __init__(self, hint, *, code, category, display, completion_rejected=True):
        super().__init__((f'{display} HTTP {code}: ' if code else f'{display}: ') + hint, category=category)
        self.http_status = code
        self.completion_rejected = completion_rejected


class DeepInfraRateLimit(DeepInfraRefusal):
    """A transient 402 omits its code: referee.provider_refused stops a review on 'HTTP 402'."""

    def __init__(self, hint, *, completion_rejected, transient=False, display='DeepInfra', code=429, category='rate_limit'):
        super().__init__(hint, code=code, category=category, display=display, completion_rejected=completion_rejected)
        self.retryable = transient


class DeepInfraUnavailable(DeepInfraRateLimit):
    """A definitive HTTP 5xx response before any stream: the provider refused the request without generating."""

    def __init__(self, code, *, completion_rejected, display='DeepInfra'):
        super().__init__('the provider is temporarily unavailable.', code=code, category='service_unavailable',
                         transient=True, display=display, completion_rejected=completion_rejected)


class TesterAllowanceInsufficient(DeepInfraGenerationError):
    """The tester ledger refused a new call (the allowance is spent) before any request was sent."""

    def __init__(self):
        super().__init__('The tester allowance is used up; contact the administrator to continue',
                         category='quota')


class _RejectedRetryCancelled(KeyboardInterrupt):
    """A cancellation between an explicit 429 and any subsequent request."""

    def __init__(self, completion_rejected):
        super().__init__()
        self.completion_rejected = completion_rejected


def provider_busy(exc):
    """Whether a call failed because the provider refused or could not serve it for now (busy, unavailable, a
    silent start), as opposed to a request, credit or protocol problem."""
    return (isinstance(exc, DeepInfraGenerationError) and bool(getattr(exc, 'retryable', False))
            and exc.category in {'rate_limit', 'service_unavailable', 'server_error'} and not exc.started)


def rejected_before_inference(exc):
    return isinstance(exc, (TesterAllowanceInsufficient, ModelNotDispatched)) or (
        isinstance(exc, (DeepInfraRefusal, _RejectedRetryCancelled)) and exc.completion_rejected)


def _provider_signals(value):
    fields = []
    if isinstance(value, dict):
        for item in (value, value.get('error'), value.get('detail')):
            if isinstance(item, dict):
                fields.extend(item.get(k) for k in ('code', 'type', 'status', 'status_code', 'message', 'detail'))
            else:
                fields.append(item)
    else:
        fields.append(value)
    return {' '.join(str(field).lower().replace('_', ' ').replace('-', ' ').split()).strip('.')
            for field in fields if isinstance(field, (str, int))}


# Provider wording of a temporary refusal, matched inside its fields: DeepInfra answers an overloaded model with
# {"error": {"message": "Model busy, retry later", "type": "invalid_request_error", "code": "engine_overloaded"}}.
_BUSY = ('model busy', 'engine overloaded', 'model overloaded', 'server overloaded', 'capacity exceeded',
         'at capacity', 'retry later', 'try again later')


def _mentions(signals, phrases):
    return any(phrase in signal for signal in signals for phrase in phrases)


def _credit_limit(value):
    """Use billing codes. Bare prose about a balance can also describe a load balancer."""
    fields = set()
    if isinstance(value, dict):
        for item in (value, value.get('error'), value.get('detail')):
            if isinstance(item, dict):
                meta = item.get('metadata')
                fields.update(_provider_signals({key: item.get(key) for key in ('code', 'type', 'status', 'status_code')}))
                if isinstance(meta, dict):
                    fields.update(_provider_signals({'type': meta.get('error_type'), 'code': meta.get('limit_source')}))
    if fields & {'402', 'payment required', 'billing error', 'credit limit exceeded', 'insufficient credits',
                 'insufficient quota', 'quota exhausted', 'insufficient balance', 'spending limit exceeded'}:
        return True
    if fields & {'400', '401', '403', '404', '422', 'engine overloaded', 'service unavailable',
                 'rate limit error', 'too many requests', 'invalid request error'}:
        return False
    # Legacy endpoints may send a standalone refusal without a typed reason.
    return bool(_provider_signals(value) & {'insufficient credits', 'insufficient balance', 'insufficient quota',
                                           'quota exhausted', 'account credit balance is insufficient', 'payment required'})


def _request_error(value):
    """Map only recognized protocol identifiers. Never copy a reflected message or arbitrary code."""
    error = value.get('error', value) if isinstance(value, dict) else None
    if isinstance(error, dict):
        for field in ('error_type', 'code', 'type'):
            if error.get(field) in ('context_length_exceeded', 'context_window_exceeded', 'context_overflow'):
                return 'context_overflow', 'The request exceeds the model’s context window.'
            if error.get(field) in ('invalid_prompt', 'invalid_request_assistant_message'):
                return 'invalid_request', 'The provider rejected the conversation format.'


def _generation_failure(value, display='DeepInfra'):
    """Map known provider signals to public diagnostics. Raw fields may reflect private inputs."""
    if problem := _request_error(value):
        return problem
    signals = _provider_signals(value)
    if _credit_limit(value):
        return 'quota', f'{display} reported a credit or spending limit during generation.'
    if signals & {'401', '403', 'authentication', 'authentication error', 'permission denied', 'unauthorized', 'forbidden'}:
        return 'auth', f'{display} reported an authorization error during generation.'
    if _mentions(signals, _BUSY):  # before 'invalid request': DeepInfra types engine_overloaded invalid_request_error
        return 'service_unavailable', f'{display} reported that the model is busy.'
    if signals & {'429', 'rate limit error', 'rate limit exceeded', 'rate limited', 'too many requests'}:
        return 'rate_limit', f'{display} reported a rate limit during generation.'
    if signals & {'400', '404', '422', 'invalid request', 'invalid request error', 'context length exceeded'}:
        return 'invalid_request', f'{display} reported an invalid model request during generation.'
    if signals & {'502', '503', '504', 'model busy', 'model overloaded', 'server overloaded', 'service unavailable', 'gateway timeout'}:
        return 'service_unavailable', f'{display} reported a temporary service failure during generation.'
    if signals & {'500', 'internal server error', 'server error', 'internal error', 'inference error', 'generation error'}:
        return 'server_error', f'{display} reported an internal model error during generation.'
    return 'unknown', f'{display} reported an unspecified error during generation.'


def _read_error_body(exc, deadline):
    """The decoded body of an HTTP refusal (JSON, or text), or None. Only matched against recognized signals:
    never retained or quoted, since it may reflect submitted material or request headers. The HTTP status alone
    confirms rejection; at most one second is spent reading this optional diagnostic."""
    read_end = min(deadline, time.monotonic() + 1)
    body = bytearray()
    complete = False
    response = exc.fp
    sock = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
    try:
        while len(body) <= 4096:
            remaining = read_end - time.monotonic()
            if remaining <= 0:
                break
            if sock is not None:
                sock.settimeout(remaining)
            chunk = response.read1(4097 - len(body))
            if not chunk:
                complete = True
                break
            body.extend(chunk)
            if hasattr(response, 'isclosed') and response.isclosed():
                complete = len(body) <= 4096
                break
    except (OSError, HTTPException, ValueError):
        pass
    value = None
    if complete:
        try:
            value = json.loads(body)
        except (ValueError, UnicodeError, RecursionError):
            value = body.decode('ascii', errors='replace')
    return value


def _rate_limit(value):
    if _credit_limit(value):
        return 'quota', 'Check the provider credit balance and spending limit.', False
    if _mentions(_provider_signals(value), _BUSY):
        return 'rate_limit', 'The model is temporarily at capacity.', True
    return 'rate_limit', 'The provider is temporarily limiting requests.', True


def _refusal_delay(delay, header, attempt):
    """The pause before sending a refused completion again: the provider's Retry-After when it asks for longer,
    never less than the backoff step (a Retry-After of 0 must not make calls send back to back), at most BUSY_STEP
    when the provider names no wait."""
    if delay is None:
        return None
    step = min(BACKOFF[min(attempt, len(BACKOFF) - 1)], BUSY_STEP) * random.uniform(.8, 1.2)
    return max(delay, step) if header is not None else min(delay, BUSY_STEP * random.uniform(.8, 1.2))


def _retry_delay(header, attempt=0):
    """Seconds to wait, or None when the provider requests a long or invalid wait. Without Retry-After the
    wait grows with each refusal (with jitter, so that parallel calls do not return together)."""
    if header is None:
        return BACKOFF[min(attempt, len(BACKOFF) - 1)] * random.uniform(.8, 1.2)
    header = header.strip()
    if len(header) > 128:
        return None
    try:
        if header.isascii() and header.isdigit():
            seconds = int(header)
        else:
            date = parsedate_to_datetime(header)
            if date.tzinfo is None:
                return None
            seconds = max(0, date.timestamp() - time.time())
    except (ValueError, TypeError, OverflowError, OSError):
        return None
    return seconds if seconds <= LONGEST_RETRY_AFTER else None


# Populated only by the bundled desktop entry point before starting workers.
_desktop_keys = {}


def set_desktop_key(key_env, raw, display):
    _desktop_keys[key_env] = read_api_key(key_env=key_env, display=display, pasted=raw)


def read_api_key(key_file_env='DEEPINFRA_API_KEY_FILE', key_env='DEEPINFRA_API_KEY', display='DeepInfra', *, pasted=None):
    """Validate a pasted key, an owned private file (no symlinks), or an environment key."""
    path = os.environ.get(key_file_env)
    if pasted is not None:
        key = pasted.strip() if isinstance(pasted, str) else ''
    elif key_env in _desktop_keys:
        return _desktop_keys[key_env]
    elif path:
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, 'rb') as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise AgentError(f'{display} key file must be an owned, private regular file (mode 600)')
                raw = source.read(16_385)
            if len(raw) > 16_384:
                raise AgentError(f'{display} key file is too large')
            key = raw.decode('ascii').strip()
        except (OSError, UnicodeError):
            raise AgentError(f'Cannot read the private {display} key file') from None
    else:
        key = os.environ.get(key_env, '').strip()
    if not key or len(key) > 16_384 or any(ord(char) <= 32 or ord(char) >= 127 for char in key):
        if pasted is not None:
            raise AgentError(f'Enter a valid {display} API key without spaces.')
        raise AgentError(f'Set {key_file_env} to a private API-key file, or {key_env}')
    return key


HINTS = {400: 'Check the model request and supported parameters.',
         401: 'Check the API credential and its expiry.',
         402: 'Check available credit and the credential spending limit.',
         403: 'Check the credential scopes and allowed models.',
         404: 'The requested model or endpoint is unavailable.',
         405: 'This endpoint does not support the requested operation.',
         422: 'Check the model request and supported parameters.'}


class DeepInfra(OpenAICompatible):
    """Authenticated stateless Chat Completions; no redirects or proxy env.

    The class attributes below are DeepInfra's; a subclass for another hosted provider of the same model overrides
    them (and, where the provider words things differently, _refusal, _stream_error and _read_service_tier)."""
    profile = 'deepinfra'
    display = 'DeepInfra'  # every user-visible provider name
    origin_host = 'api.deepinfra.com'
    api_path = '/v1/openai'
    host_paths = ('', '/v1/openai')  # path forms accepted on --host
    routes = ('/v1/openai/models', '/v1/openai/chat/completions', '/v1/tokenize')  # credential-scoped allowlist
    public_routes = ('/v1/openai/models',)  # sent without credentials (scoped JWTs are rejected there)
    tokenize_path = '/v1/tokenize'  # None: the token count is always the byte estimate
    key_file_env, key_env, loopback_env = 'DEEPINFRA_API_KEY_FILE', 'DEEPINFRA_API_KEY', 'DEEPINFRA_ALLOW_LOOPBACK'
    default_model = MODEL
    provider_reasoning = False  # When true, use the provider's default and omit the effort selector.
    model_ids = {MODEL: MODEL, LEGACY_MODEL: LEGACY_MODEL}  # model name in Square Harness -> model name on the wire
    tolerate_repeated_finish = False  # a provider that repeats an empty finish frame to carry usage (backends._stream)
    require_terminal_usage = True
    detect_repetition = True
    # DS4 streams about 150 tokens/s once started; three minutes with only keep-alives is a stalled
    # stream. It is ended; a worker call is then replayed (see REPLAYS), a conversation is not.
    stall_seconds = 180

    @classmethod
    def default_base_url(cls):
        return 'https://' + cls.origin_host + cls.api_path

    def __init__(self, host=None, timeout=600, *, api_key=None):
        host = host or self.default_base_url()
        parsed = urlsplit(host.rstrip('/'))
        try:
            port = parsed.port
        except ValueError:
            raise AgentError(f'Invalid {self.display} endpoint port') from None
        production = parsed.scheme == 'https' and parsed.hostname == self.origin_host and port in {None, 443}
        loopback = False
        if os.environ.get(self.loopback_env) == '1' and parsed.scheme in {'http', 'https'}:
            try:
                loopback = ipaddress.ip_address(parsed.hostname or '').is_loopback
            except ValueError:
                pass
        if (not (production or loopback) or parsed.username or parsed.password or parsed.query or parsed.fragment
                or parsed.path.rstrip('/') not in set(self.host_paths)):
            raise AgentError(f'{self.display} requires {self.default_base_url()}')
        origin = parsed.scheme + '://' + parsed.netloc
        super().__init__(origin, timeout)
        if self.thinking_budget_policy:
            raise AgentError(f'The {self.display} profile does not support vLLM thinking-budget fractions')
        self.host = self.base_url = origin + self.api_path
        self.tokenize_url = origin + self.tokenize_path if self.tokenize_path else None
        if self.tokenize_url is None:
            self._tokenize_supported = False
        self._origin = (parsed.scheme, parsed.hostname, port or (443 if parsed.scheme == 'https' else 80))
        self.reasoning_effort = None if self.provider_reasoning else os.environ.get('SH_DEEPINFRA_REASONING_EFFORT', 'high')
        if not self.provider_reasoning and self.reasoning_effort not in {'none', 'low', 'high', 'max'}:
            raise AgentError('DeepSeek reasoning effort must be none, low, high or max')
        self.service_tier = self._read_service_tier()
        # Launcher validation receives an unsaved key over stdin, never through argv or the environment.
        self._api_key = read_api_key(self.key_file_env, self.key_env, self.display, pasted=api_key)
        self.observed_context_tokens = CONTEXT_TOKENS
        self.input_token_count_method = f'{self.display} preflight estimate'
        self._counted_prompts = {}  # fingerprint of a sent request -> the prompt tokens its provider reported

    def _read_service_tier(self):
        tier = os.environ.get('SH_DEEPINFRA_SERVICE_TIER', 'standard')
        if tier not in {'standard', 'priority'}:
            raise AgentError('DeepInfra service tier must be standard or priority')
        return tier

    def _refusal(self, exc, deadline):
        """How an HTTP refusal is handled (category, hint, transient)."""
        if exc.code in (400, 422):
            value = _read_error_body(exc, deadline)
            if _credit_limit(value):
                return 'quota', HINTS[402], False
            if problem := self._request_error(value):
                return *problem, False
            return 'invalid_request', HINTS[exc.code], False
        if exc.code == 408:
            return 'service_unavailable', 'The provider timed out receiving the request.', False
        if exc.code in {500, 502, 503, 504}:
            # Refused before any generation: the provider or its gateway is overloaded.
            return 'unavailable', None, True
        if exc.code != 429:
            return 'fatal', HINTS.get(exc.code, 'The provider request failed; check its service status.'), False
        return _rate_limit(_read_error_body(exc, deadline))

    _request_error = staticmethod(_request_error)

    def _stream_error(self, detail):
        """(category, message) of an error event inside an accepted stream."""
        return _generation_failure(detail, self.display)

    def _redact(self, value):
        return str(value).replace(self._api_key, '[redacted]')

    def _request_url(self, url, data=None, *, optional=False, before_send=None, trace=None):
        parsed = urlsplit(url)
        origin = (parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == 'https' else 80))
        if (origin != self._origin or parsed.path not in set(self.routes) or parsed.username or parsed.password
                or parsed.query or parsed.fragment):
            raise AgentError(f'Refused to send {self.display} credentials outside approved API endpoints')
        headers = {'Content-Type': 'application/json',
                   'Accept': 'text/event-stream' if parsed.path.endswith('/chat/completions') else 'application/json'}
        # Only omit the key for explicitly public routes. Some catalogs require account access.
        if parsed.path not in set(self.public_routes):
            headers['Authorization'] = 'Bearer ' + self._api_key
        request = Request(url, data=None if data is None else utf8_json(data, ModelNotDispatched),
                          headers=headers)
        completion = parsed.path.endswith('/chat/completions')
        deadline = generation_deadline(self.timeout)
        timeout = deadline - time.monotonic()
        if timeout <= 0:
            raise ModelNotDispatched(f'The {self.display} request time allowance elapsed before dispatch.')
        cancel = getattr(self, 'cancel', None)
        attempt, plain_errors, started, announced = 0, 0, time.monotonic(), {'at': None, 'refused': False}
        window = _generation_window.get() if completion else None
        # A completion in a generation window waits out refusals by time (a caller-managed replacement window,
        # litreview's, keeps none); the patience counts from the start of the call.
        patient = completion and window is not None and not window.replacement
        patience = _busy_patience.get()
        patience = BUSY_PATIENCE if patience is None else patience
        notice = _refusal_notice.get() if completion else None

        def announce(text, refusal=False):
            # The call's own first refusal is always said; otherwise at most one notice every NOTICE_EVERY seconds.
            now = time.monotonic()
            first_refusal = refusal and not announced['refused']
            announced['refused'] = announced['refused'] or refusal
            if notice is not None and (first_refusal or announced['at'] is None or now - announced['at'] >= NOTICE_EVERY):
                announced['at'] = now
                notice('notice', text)

        while True:
            if attempt and cancel is not None and cancel.is_set():
                raise _RejectedRetryCancelled(completion)
            if completion:
                # After a refusal every call of this process waits out the provider's pause, so parallel
                # calls do not keep hitting an overloaded provider.
                with _cooldown_lock:
                    wait = _cooldown['until'] - time.monotonic()
                if 0 < wait <= LONGEST_RETRY_AFTER and patient and time.monotonic() + wait - started > patience:
                    # Another call's pause would outlast this call's patience. A call that has not been sent yet is
                    # sent once anyway (its own answer decides); one already refused gives up as busy (checked before
                    # the deadline, so routing falls back instead of pausing the turn).
                    if attempt:
                        raise DeepInfraRateLimit('The model is temporarily at capacity.', completion_rejected=completion,
                                                 transient=True, display=self.display)
                    wait = 0
                if 0 < wait <= LONGEST_RETRY_AFTER:
                    if time.monotonic() + wait >= deadline:
                        raise ModelNotDispatched('The provider asked to wait beyond this request\'s time allowance.')
                    if wait >= 1:
                        announce(f'{self.display} is busy (another request was just refused); sending in {round(wait)} s '
                                 f'(waited {round(time.monotonic() - started)} s, up to {max(1, round(patience / 60))} min).')
                    if cancel is not None and cancel.wait(wait):
                        raise _RejectedRetryCancelled(completion)
                    if cancel is None:
                        time.sleep(wait)
                    timeout = deadline - time.monotonic()
            if before_send is not None:
                before_send()  # check after any busy wait, immediately before this HTTP attempt
            check_dispatch()  # A retry reuses this serialized body, including a tokenizer request.
            if trace is not None:
                trace.dispatch()
            try:
                return self.opener.open(request, timeout=timeout)
            except HTTPError as exc:
                if trace is not None:
                    trace.info.setdefault('refusals', []).append(exc.code)
                with exc:
                    if optional and exc.code in {404, 405}:
                        return None
                    kind, hint, transient = self._refusal(exc, deadline)
                    if kind not in ('rate_limit', 'unavailable'):
                        if not completion:
                            raise AgentError(f'{self.display} HTTP {exc.code}: {hint}') from None
                        if kind == 'fatal':
                            kind = {401: 'auth', 402: 'quota', 403: 'auth', 404: 'invalid_request',
                                    405: 'invalid_request'}.get(exc.code, 'provider_refused')
                        raise DeepInfraRefusal(hint, code=exc.code, category=kind, display=self.display) from None
                    if kind == 'unavailable':
                        rejection = DeepInfraUnavailable(exc.code, completion_rejected=completion, display=self.display)
                        transient = True
                    else:
                        rejection = DeepInfraRateLimit(hint, completion_rejected=completion, transient=transient,
                                                       display=self.display, category=kind,
                                                       code=exc.code if kind != 'rate_limit' or exc.code == 429 else None)
                    delay = _retry_delay(exc.headers.get('Retry-After') if exc.headers else None, attempt)
                now = time.monotonic()
                if completion:
                    delay = _refusal_delay(delay, exc.headers.get('Retry-After') if exc.headers else None, attempt)
                if patient and exc.code != 500:
                    # A busy or unavailable provider costs nothing: waited out by time, not counted against the
                    # replacements. A plain 500 may come from the request itself, so it keeps counted retries.
                    give_up = attempt + 1 >= MAX_REFUSALS or now - started + (delay or 0) > patience
                elif completion and window is not None:
                    plain_errors += exc.code == 500  # a plain 500 has its own count, apart from busy refusals
                    give_up = window.replacement or plain_errors > RETRIES
                else:
                    give_up = bool(attempt)  # a request outside a generation window (catalog, tokenizer) retries once
                if give_up or not transient or delay is None or now + delay >= deadline:
                    raise rejection from None
                announce(f'{self.display} is busy ({hint.rstrip(".").lower() if kind == "rate_limit" else "temporarily unavailable"}); '
                         f'trying again in {max(1, round(delay))} s (waited {round(now - started)} s, '
                         f'up to {max(1, round(patience / 60))} min).', refusal=True)
                attempt += 1
                if completion:
                    with _cooldown_lock:
                        _cooldown['until'] = max(_cooldown['until'], time.monotonic() + delay)
                try:
                    if cancel is None:
                        time.sleep(delay)
                    elif cancel.wait(delay):
                        raise KeyboardInterrupt
                except KeyboardInterrupt:
                    raise _RejectedRetryCancelled(completion) from None
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    raise rejection from None
            except (URLError, TimeoutError, OSError, HTTPException) as exc:
                raise AgentError(f'Cannot reach {self.display}: ' + self._redact(exc)) from None

    def _payload(self, payload, *, include_images=True):
        if payload.get('model') not in self.model_ids:
            raise AgentError(f'Unsupported model for {self.display}. Choose one of: ' + ', '.join(self.model_ids))
        refs = getattr(self, 'image_refs', [])
        if refs and '_sh_bounded_title' in payload:
            raise AgentError('A bounded conversation-title call cannot include images')
        data = super()._payload(payload)
        data['model'] = self.model_ids[payload['model']]
        if self.service_tier == 'priority':
            data['service_tier'] = 'priority'
        data.pop('chat_template_kwargs', None)
        data.pop('thinking_token_budget', None)
        cap = data.pop('max_completion_tokens', None)
        if type(cap) is not int or not 0 < cap <= MAX_OUTPUT_TOKENS:
            raise AgentError(f'{self.display} needs an explicit output cap between 1 and {MAX_OUTPUT_TOKENS}')
        data['max_tokens'] = cap
        if not self.provider_reasoning:
            effort = ('none' if not payload.get('think', True) else
                      payload.get('reasoning_effort') or self.reasoning_effort)
            if effort not in {'none', 'low', 'high', 'max'}:
                raise AgentError('DeepSeek reasoning effort must be none, low, high or max')
            data['reasoning_effort'] = effort
        for message in data['messages']:
            if 'reasoning' in message:
                message['reasoning_content'] = message.pop('reasoning')
        data.pop('structured_outputs', None)
        schema = payload.get('format')
        if isinstance(schema, dict):
            data['response_format'] = {'type': 'json_schema', 'json_schema': {
                'name': 'square_harness', 'strict': False, 'schema': copy.deepcopy(schema)}}
        if '_sh_bounded_title' in payload:
            self._bounded_input_tokens(payload, data)
        if refs and include_images:
            data['messages'] = images.materialize(self.image_root, refs, data['messages'], originals=payload['messages'])
        window = _generation_window.get()
        if window is not None and window.retries and data['messages'] and isinstance(data['messages'][0].get('content'), str):
            # Measured on DeepInfra: after a silent start, a request whose first characters differ starts more
            # often than an identical one. Leading spaces change nothing for the model.
            data['messages'][0] = {**data['messages'][0], 'content': ' ' * window.retries + data['messages'][0]['content']}
        return data

    def always_reasons(self, model):
        """Whether this model reasons even in a call that asks for none (see mathagent.openrouter)."""
        return False

    def _reasoning_room(self, payload, data, context, output):
        """Expand an answer-only cap for a model that cannot turn reasoning off."""
        room = context - self._byte_bound(payload, data) - CONTEXT_MARGIN
        if room < output and not getattr(self, 'image_refs', None):
            room = context - self._estimated_prompt(payload, data) - CONTEXT_MARGIN
        return max(data['max_tokens'], min(output, room))

    @staticmethod
    def _bytes(value):
        return len(utf8_json(value, ModelNotDispatched))

    def _bounded_input_tokens(self, payload, data):
        """The input tokens of a validated nonthinking title or routing call; CONTEXT_TOKENS for any other call."""
        # Internal admission limits can only shorten the wait or reduce output. Neither adds input.
        keys = set(payload) - {'_start_seconds', '_sh_output_limit'}
        if '_sh_bounded_routing' in payload:
            from .proof_routing import POLICY, SCHEMA, OUTPUT_TOKENS
            messages, options = payload.get('messages'), payload.get('options')
            valid = (payload['_sh_bounded_routing'] is True and payload.get('think') is False
                     and payload.get('stream') is True and not getattr(self, 'image_refs', None)
                     and payload.get('format') == SCHEMA
                     and not keys - {'model', 'messages', 'options', 'think', 'stream', 'format', '_sh_bounded_routing'}
                     and isinstance(options, dict) and not set(options) - {'num_ctx', 'num_predict', 'temperature'}
                     and type(data['max_tokens']) is int and 0 < data['max_tokens'] <= OUTPUT_TOKENS
                     and isinstance(messages, list) and len(messages) == 2)
            if valid:
                valid = all(isinstance(message, dict) and {'role', 'content'} <= set(message)
                            and not set(message) - {'role', 'content', 'images'}
                            and message['role'] == role and isinstance(message['content'], str)
                            and message.get('images', []) == []
                            for message, role in zip(messages, ('system', 'user')))
            if valid and messages[0]['content'] == POLICY:
                bound = (self._bytes(data['messages']) + self._framing(messages)
                         + 2 * self._bytes({'response_format': data['response_format']}))
                if bound <= 65_536:
                    return bound
            # An invalid marker never lowers an ordinary call's input bound.
            return CONTEXT_TOKENS
        if '_sh_bounded_title' not in payload:
            return CONTEXT_TOKENS
        messages, options = payload.get('messages'), payload.get('options')
        valid = (payload['_sh_bounded_title'] is True and payload.get('think') is False
                 and payload.get('stream') is True
                 and not keys - {'model', 'messages', 'options', 'think', 'stream', '_sh_bounded_title'}
                 and isinstance(options, dict) and not set(options) - {'num_ctx', 'num_predict', 'temperature'}
                 # The cap its caller chose for the title; a transport may add reasoning room to the wire cap.
                 and type(options.get('num_predict')) is int and 0 < options['num_predict'] <= TITLE_OUTPUT_TOKENS
                 and isinstance(messages, list) and len(messages) == 2)
        if valid:
            valid = all(isinstance(message, dict) and set(message) == {'role', 'content'}
                        and message['role'] == role and isinstance(message['content'], str)
                        for message, role in zip(messages, ('system', 'user')))
        if not valid:
            raise AgentError('Invalid bounded conversation-title payload')
        # UTF-8 bytes upper-bound text tokens; preserve the normal framing allowance.
        bound = self._bytes(data['messages']) + self._framing(messages) + 2 * self._bytes({})
        if bound > 4096:
            raise AgentError('Bounded conversation-title input exceeds 4096 tokens')
        return bound

    def count_input_tokens(self, payload):
        """Include full material, plus conservative template/schema allowance.

        The native count covers messages only. The additional byte allowance
        accommodates framing and server-injected tool/schema text, without
        claiming an exact reconstruction of DeepInfra's rendering.
        """
        # Count text and image-processing allowance, never the base64 transport encoding.
        data = self._payload(payload, include_images=False)
        if '_sh_bounded_routing' in payload:
            bound = self._bounded_input_tokens(payload, data)
            if bound < CONTEXT_TOKENS:
                self.input_token_count_method = 'Bounded routing UTF-8 byte and framing/schema estimate'
                return bound
        if '_sh_bounded_title' in payload:
            self.input_token_count_method = 'Bounded title UTF-8 byte and framing estimate'
            return self._bounded_input_tokens(payload, data)
        framing = self._framing(data['messages'])
        extra_allowance = self._extras(data)
        image_allowance = self._image_allowance(payload)
        image_method = ' + conservative 4096-token/image vision allowance (not base64 text tokens)' if image_allowance else ''
        if self._tokenize_supported is not False:
            request = {'model': data['model'], 'messages': data['messages'], 'return_token_strs': False}
            cached = self._cached_token_count(request)
            if cached is not None:
                self.input_token_count_method = f'{self.display} message token count plus framing/tool/schema estimate' + image_method
                return cached + framing + extra_allowance + image_allowance
            response = self._request_url(self.tokenize_url, request, optional=True)
            if response is not None:
                try:
                    with response:
                        result = json.load(response)
                    count, context = result['count'], result['max_model_len']
                    if type(count) is not int or count < 0 or type(context) is not int or context <= 0:
                        raise ValueError('Invalid tokenizer count or context')
                except (ValueError, KeyError, TypeError, OSError, HTTPException):
                    raise AgentError(f'Malformed tokenizer response from {self.display}') from None
                self._tokenize_supported = True
                self.observed_context_tokens = min(context, CONTEXT_TOKENS)
                self._remember_token_count(request, count)
                self.input_token_count_method = f'{self.display} message token count plus framing/tool/schema estimate' + image_method
                return count + framing + extra_allowance + image_allowance
            self._tokenize_supported = False
        size, counted = self._counted_prefix(data)
        if counted is not None:
            # The reported count already holds the tools, the answer format and the framing of the prefix. Earlier
            # reasoning is the one part a provider may leave out of a prompt and another may keep: it is added.
            new = data['messages'][size:]
            replayed = sum(len(utf8_bytes(str(message.get('reasoning_content') or ''), ModelNotDispatched))
                           for message in data['messages'][:size])
            self.input_token_count_method = (f'{self.display} reported count of the first {size} messages plus a UTF-8 '
                                             'byte and framing estimate of the rest (tokenizer unavailable)' + image_method)
            return counted + replayed + self._bytes(new) + self._framing(new) + image_allowance
        self.input_token_count_method = f'{self.display} UTF-8 byte and framing estimate (tokenizer unavailable)' + image_method
        return self._bytes(data['messages']) + framing + extra_allowance + image_allowance

    def _stream_deadline(self):
        return generation_deadline(self.timeout)

    def _stream_failure(self, exc, category, progress, final_usage, output_started):
        if str(exc) in {'Proof preparation exceeded its short text allowance', 'Proof preparation exceeded its short tool-argument allowance'}:
            return exc
        if isinstance(exc, SilentStreamStart) and not final_usage:
            window = _generation_window.get()
            return DeepInfraSilentStart(progress, retry_spent=bool(window and window.retry_spent), display=self.display)
        if isinstance(exc, ProviderStreamError):
            category, message = self._stream_error(exc.detail)
        elif isinstance(exc, StreamDeadline):
            category, message = 'deadline', str(exc)
        elif isinstance(exc, (StalledStream, ToolStreamError)):
            message = str(exc)
        elif category == 'interrupted':
            message = f'The {self.display} connection ended before the completion stream finished.'
        elif str(exc) == 'Model stream ended without finish reason and token usage':
            message = str(exc)
        else:
            message = f'{self.display} returned an invalid completion stream.'
        window = _generation_window.get()
        failure = DeepInfraGenerationError(message, category=category, stream_progress=progress, stats=final_usage,
                                           confirmed_terminal=isinstance(exc, ProviderStreamError), output_started=output_started,
                                           retry_spent=bool(window and window.retry_spent))
        failure.stop_reason = 'stalled' if isinstance(exc, StalledStream) else category
        return failure

    def stream(self, payload):
        with generation_window(self):
            if payload.get('_start_seconds') is None:
                # A silent accepted stream is closed and replaced instead of waiting minutes for the provider's
                # own error. Prefill of a long prompt comes first: about 2,500 input tokens a second.
                size = sum(len(utf8_bytes(str(m.get('content') or ''), ModelNotDispatched))
                           for m in payload.get('messages') or [])
                payload = {**payload, '_start_seconds': START_SECONDS + size / 3 / 2500}
            for event in self._generation(payload):
                if event.get('done'):
                    self._remember_prompt_tokens(payload, event.get('prompt_eval_count'))
                yield event

    def _prompt_fingerprints(self, data):
        """Only reuse counts under the same request template and routing policy."""
        template = {k: data[k] for k in ('model', 'tools', 'tool_choice', 'response_format', 'reasoning',
                                         'reasoning_effort', 'provider') if k in data}
        digest = hashlib.sha256(utf8_json(template, ModelNotDispatched, sort_keys=True))
        prints = []
        for index, message in enumerate(data['messages']):
            if index == 0 and isinstance(message.get('content'), str):
                # A resent request starts with extra spaces (see _payload); the prompt is otherwise the same.
                message = {**message, 'content': message['content'].lstrip(' ')}
            digest.update(utf8_json(message, ModelNotDispatched, sort_keys=True))
            prints.append(digest.copy().hexdigest())
        return prints

    @staticmethod
    def _framing(messages):
        """The allowance for the chat template around these messages."""
        return 1024 + 128 * len(messages)

    def _extras(self, data):
        """The allowance for the tools and the answer format of a wire request."""
        extras = {key: data[key] for key in ('tools', 'response_format') if key in data}
        # Tool schemas are rendered once into the prompt: twice their JSON bytes, one fixed tool-calling
        # preamble and a small per-tool header bound them (a flat 1024 per tool was the
        # largest part of an Assistant estimate about ten times its billed prompt).
        tools = data.get('tools', [])
        return 2 * self._bytes(extras) + (1024 + 256 * len(tools) if tools else 0)

    def _image_allowance(self, payload):
        refs = getattr(self, 'image_refs', [])
        return images.input_allowance(refs, payload['messages']) if refs else 0

    def context_input_estimate(self, payload, reserved):
        """Estimate text only when the tokenizer is unavailable. The endpoint still enforces context."""
        if self._tokenize_supported is not False or '_sh_bounded_title' in payload or '_sh_bounded_routing' in payload:
            return reserved
        return self._estimated_prompt(payload, self._payload(payload, include_images=False))

    def _estimated_prompt(self, payload, data):
        from .call_policy import text_token_estimate
        size, counted = self._counted_prefix(data)
        messages = data['messages']
        # The exact prefix fingerprint covers replayed reasoning too. Its rendered cost
        # is already reflected in the provider count. Keep the extra byte allowance
        # only in count_input_tokens for conservative spending reservations.
        if counted is None:
            counted = self._extras(data)
        tail = messages[size:]
        return (counted + text_token_estimate(json.dumps(tail, ensure_ascii=False))
                + self._framing(tail) + self._image_allowance(payload))

    def _byte_bound(self, payload, data):
        """An upper bound of a request's input tokens from its UTF-8 bytes alone."""
        return (self._bytes(data['messages']) + self._framing(data['messages']) + self._extras(data)
                + self._image_allowance(payload))

    def _remember_prompt_tokens(self, payload, count):
        if type(count) is not int or count <= 0 or '_sh_bounded_title' in payload or '_sh_bounded_routing' in payload:
            return
        try:
            prints = self._prompt_fingerprints(self._payload(payload, include_images=False))
        except AgentError:
            return
        if prints:
            # The count of a request replaces those of its own prefixes: one entry remains for each
            # conversation this client is carrying, so nothing here needs a size limit.
            for earlier in prints[:-1]:
                self._counted_prompts.pop(earlier, None)
            self._counted_prompts[prints[-1]] = count

    def _counted_prefix(self, data):
        """The longest message prefix of this request that a provider has already counted, as
        (messages in the prefix, reported prompt tokens), or (0, None).

        Without a tokenizer, UTF-8 bytes bound the tokens of a text from above, by a wide margin (measured on
        OpenRouter, 2026-12-02: 3.3 to 3.8 bytes per token over 47 calls of one tool loop, so a request was
        refused as full at about 30% of the context). A tool loop resends its earlier messages unchanged, and
        the provider reported their exact count with the previous answer: only the new messages need the bound.
        """
        prints = self._prompt_fingerprints(data)
        for size in range(len(prints), 0, -1):
            count = self._counted_prompts.get(prints[size - 1])
            if count is not None:
                return size, count
        return 0, None

    def _generation(self, payload):
        from .hosted_quota import HostedQuota
        quota = HostedQuota.from_environment(self.service_tier)
        accounting_warning = None
        trace = None
        outcome = 'error'

        def record_usage(stats, progress):
            nonlocal accounting_warning
            trace.info.update(progress, usage='reported' if stats is not None else 'estimated')
            try:
                if stats is not None:
                    trace.info.update(stats)
                    inputs, outputs = stats['prompt_eval_count'], stats['eval_count']
                else:
                    # Never count base64 transport as input tokens. Unknown usage stays out of the measured totals.
                    data = self._payload(payload, include_images=False)
                    inputs = self._bytes(data['messages']) + self._framing(data['messages'])
                    inputs += images.input_allowance(getattr(self, 'image_refs', []), payload['messages'])
                    inputs = min(CONTEXT_TOKENS, inputs)
                    outputs = min(data['max_tokens'], sum(progress.values()) + 256)
                    trace.info.update(estimated_input=inputs, estimated_output=outputs)
                cost = stats.get('cost_usd') if stats else None
                if quota is not None:
                    quota.charge(inputs, outputs, cost, estimated=stats is None, fallback_prices=fallback_prices)
                if cost is None and fallback_prices:
                    try:
                        trace.info['estimated_cost_usd'] = (inputs * float(fallback_prices['prompt'])
                                                            + outputs * float(fallback_prices['completion'])) / 1e6
                    except (ValueError, OverflowError):
                        pass  # An unrepresentable estimate must not affect settlement.
            except AgentError:
                if quota is not None:
                    accounting_warning = 'The tester allowance could not record this call.'
            return accounting_warning

        try:
            request = self._payload(payload)
            trace = _GenerationTrace(self.profile, request, payload)
            fallback_prices = request.get('provider', {}).get('max_price')
            # Private routing can be restarted in full. Allow prefill before the first delta,
            # then give each new one the same grace as starting a fresh generation.
            idle = min(self.stall_seconds, START_SECONDS) if payload.get('_sh_bounded_routing') else None
            for event in self._stream(request, output_char_limit=payload.get('_output_char_limit'),
                                      start_seconds=payload.get('_start_seconds'), idle_seconds=idle,
                                      before_send=quota.admit if quota is not None else None,
                                      on_usage=record_usage, trace=trace):
                if event.get('done'):
                    outcome = 'complete'
                yield event
        except (AgentError, MeasuredStreamCancellation, _RejectedRetryCancelled) as exc:
            if isinstance(exc, DeepInfraGenerationError) and trace is not None:
                exc.provider, exc.attempt_id = trace.provider, trace.attempt_id
                if isinstance(exc, DeepInfraSilentStart):
                    exc.stop_reason = 'silent_start'
            outcome = getattr(exc, 'stop_reason', None) or getattr(exc, 'category', None) or type(exc).__name__
            if isinstance(exc, RepetitionLoop):
                trace.info.update(channel=exc.channel, kind=exc.kind)
                # The Assistant may recover inside this same window. Other owners
                # carry the provider on the next request across windows.
                if window := _generation_window.get():
                    window.failed(trace.attempt_id, outcome, exc.provider)
            if accounting_warning:
                exc.args = (str(exc) + ' ' + accounting_warning,)
            redacted = self._redact(exc)
            if redacted != str(exc):
                raise AgentError(redacted) from None
            raise
        except (KeyboardInterrupt, GeneratorExit):
            if outcome != 'complete':
                outcome = 'cancelled'
            raise
        finally:
            if trace is not None:
                cancel = getattr(self, 'cancel', None)
                trace.report('cancelled' if cancel is not None and cancel.is_set() else outcome)
