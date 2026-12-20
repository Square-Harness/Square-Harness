# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Model transports with the harness's native message/event interface."""
import copy
import hashlib
import json
import math
import os
import socket
import threading
import time
from http.client import HTTPException
from urllib.parse import urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, ProxyHandler

from . import images
from .agent import AgentError, ModelNotDispatched, Ollama, _NoModelRedirects
from .jsonutil import loads_strict, utf8_json


MAX_SSE_BYTES = 4 * 1024 * 1024


def openai_thinking_budget_policy():
    """Opt-in vLLM extension, inherited by isolated workers and frozen in plans."""
    policy = {}
    for key, variable in [('ordinary', 'SQUARE_OPENAI_THINKING_FRACTION'),
                          ('structured', 'SQUARE_OPENAI_STRUCTURED_THINKING_FRACTION')]:
        raw = os.environ.get(variable)
        if raw is None:
            continue
        try:
            fraction = float(raw)
        except ValueError as exc:
            raise AgentError(variable + ' must be a fraction in [0, 1)') from exc
        if not math.isfinite(fraction) or not 0 <= fraction < 1:
            raise AgentError(variable + ' must be a fraction in [0, 1)')
        policy[key] = fraction
    return policy


class TokenBudgetError(AgentError):
    """Fatal server cap violation, retaining measured usage for durable charging."""
    def __init__(self, stats, requested_cap):
        self.stats = dict(stats)
        self.requested_cap = requested_cap
        super().__init__('Model server reported completion_tokens above the requested output cap '
                         f'({self.stats["eval_count"]} > {requested_cap})')


class RepetitionLoop(AgentError):
    """Local stop before delivery of a complete response or any executable tool calls."""

    category = 'repetition'

    def __init__(self, channel, stream_progress=None, stats=None, *, kind='exact', provider=None):
        self.channel = channel
        self.kind = kind
        self.provider = provider
        self.stream_progress = dict(stream_progress or {})
        self.stats = dict(stats or {})
        label = 'reasoning' if channel == 'thinking' else 'answer'
        super().__init__(f'The model repeated a passage in its {label}. This generation was stopped.')


class ToolStreamError(AgentError):
    """Only static protocol diagnostics, safe to show without any untrusted fragments."""


class ToolCallError(AgentError):
    """A finished response has invalid calls; none may be executed.

    Keep the exact rejected batch and measured usage for controller recovery.
    This differs from a broken stream, whose final usage is unknown.
    """
    def __init__(self, message, calls, stats):
        self.calls = copy.deepcopy(calls)
        self.stats = dict(stats)
        super().__init__(message)


class ProviderStreamError(AgentError):
    def __init__(self, detail):
        self.detail = detail
        super().__init__('The model provider reported an error during generation.')


class SilentStreamStart(AgentError):
    """An accepted completion stream sent keep-alives but no model output before its start limit."""


def _started(response, seconds, output):
    """The lines of an accepted response. A caller that sets `_start_seconds` gives up a stream that
    carries no model output by then (a provider can keep it open with comment lines for minutes),
    instead of waiting for the provider's own error. `output['started']` is set by the reader."""
    limit = time.monotonic() + seconds
    for raw in response:
        if not output['started'] and time.monotonic() >= limit:
            raise SilentStreamStart('The model server accepted the request but did not start to answer')
        yield raw


class StalledStream(AgentError):
    """A stream that had started to answer sent no model output for its idle limit."""


class StreamDeadline(AgentError):
    """The logical request's time allowance elapsed, including any previous attempts."""


def abort_response(response):
    """Wake a blocking read without acquiring the buffered reader's lock."""
    sock = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except (OSError, ValueError):
            pass


def _unstalled(lines, seconds, output):
    """A watchdog shutdown may surface as an EOF, a partial line or a socket error."""
    lines = iter(lines)
    while time.monotonic() < output['idle_deadline']:
        try:
            raw = next(lines)
        except StopIteration:
            if time.monotonic() < output['idle_deadline']:
                return
            break
        except (OSError, HTTPException):
            if time.monotonic() < output['idle_deadline']:
                raise
            break
        if time.monotonic() >= output['idle_deadline']:
            break
        yield raw
    if time.monotonic() >= output.get('stream_deadline', math.inf):
        raise StreamDeadline('Model stream exceeded its elapsed-time guard')
    if not output['started']:
        raise SilentStreamStart('The model server accepted the request but did not start to answer')
    span = f'{round(seconds / 60)} minutes' if seconds >= 120 else f'{round(seconds)} seconds'
    raise StalledStream(f'The model stopped sending output for {span} in the middle of its answer, '
                        'so the call was ended. Resume to try again.')


def _text_deltas(delta):
    reasoning = delta.get('reasoning')
    if reasoning is None or reasoning == '':
        reasoning = delta.get('reasoning_content')
    return (('content', delta.get('content')), ('thinking', reasoning))


def _has_output(delta, calls):
    """Only fields consumed by the parser advance the clock, including the first tool ID."""
    if not isinstance(delta, dict):
        return False
    if any(value for _, value in _text_deltas(delta)):
        return True
    parts = delta.get('tool_calls')
    if isinstance(parts, list):
        for part in parts:
            if not isinstance(part, dict):
                continue
            function = part.get('function')
            if isinstance(function, dict) and (function.get('name') or function.get('arguments')):
                return True
            if part.get('id') and not calls.get(part.get('index'), {}).get('id'):
                return True
    return False


class MeasuredStreamCancellation(KeyboardInterrupt):
    """Cancellation still prevents delivery of a result, even if its provider usage arrived."""

    def __init__(self, stats):
        super().__init__()
        self.stats = dict(stats)


def create_client(backend, host, timeout=600):
    if backend == 'ollama':
        client = Ollama(host, timeout=timeout)
        client.backend = 'ollama'
        return client
    if backend == 'openai':
        return OpenAICompatible(host, timeout=timeout)
    if backend == 'llamacpp':
        return LlamaCpp(host, timeout=timeout)
    raise AgentError(f'Unknown model backend: {backend}')


def _messages(messages):
    """Convert native tool history without modifying saved harness artifacts."""
    result, pending = [], []
    for index, original in enumerate(messages):
        role = original.get('role')
        if role not in {'system', 'user', 'assistant', 'tool'}:
            raise AgentError(f'Unsupported message role: {role}')
        if role != 'tool' and pending:
            raise AgentError('Tool history has missing tool results')
        message = {'role': role, 'content': original.get('content', '')}
        if role == 'assistant':
            reasoning = original.get('thinking', original.get('reasoning', original.get('reasoning_content')))
            if reasoning is not None:
                message['reasoning'] = reasoning
            calls = []
            for number, call in enumerate(original.get('tool_calls') or []):
                function = call.get('function', {})
                name = function.get('name')
                arguments = _arguments(function.get('arguments', {}))
                call_id = call.get('id') or f'call_{index}_{number}'
                if not isinstance(name, str) or not name or not isinstance(call_id, str):
                    raise AgentError('Malformed tool call in history')
                if any(item['id'] == call_id for item in pending):
                    raise AgentError('Duplicate tool call ID in history')
                calls.append({'id': call_id, 'type': 'function', 'function': {
                    'name': name, 'arguments': json.dumps(arguments, ensure_ascii=False)}})
                pending.append({'id': call_id, 'name': name})
            if calls:
                message['tool_calls'] = calls
            elif not message['content'] or (isinstance(message['content'], str) and not message['content'].strip()):
                # Older saved turns can contain an empty response before a recovery prompt.
                continue
        elif role == 'tool':
            call_id, name = original.get('tool_call_id'), original.get('tool_name', original.get('name'))
            match = next((item for item in pending if
                          (item['id'] == call_id if call_id else name is None or item['name'] == name)), None)
            if match is None:
                raise AgentError('Tool result has no matching assistant tool call')
            message['tool_call_id'] = match['id']
            pending.remove(match)
        result.append(message)
    if pending:
        raise AgentError('Tool history has missing tool results')
    return result


def _arguments(value):
    if isinstance(value, str):
        try:
            value = loads_strict(value)
        except (ValueError, TypeError) as exc:
            raise AgentError('Malformed JSON tool arguments') from exc
    if not isinstance(value, dict):
        raise AgentError('Tool arguments must be a JSON object')
    return value


class OpenAICompatible:
    """Local vLLM /v1 adapter; no credentials, redirects or ambient proxies."""
    backend = 'openai'

    def __init__(self, host='http://localhost:8000', timeout=600):
        self.host = host.rstrip('/')
        parsed = urlsplit(self.host)
        if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise AgentError('Model host must be an HTTP(S) URL without credentials, query or fragment')
        self.base_url = self.host if parsed.path.rstrip('/').endswith('/v1') else self.host + '/v1'
        self.timeout = timeout
        self.thinking_budget_policy = openai_thinking_budget_policy() if self.backend == 'openai' else {}
        self._tokenize_supported = None
        self._token_count_cache = {}
        self.opener = build_opener(ProxyHandler({}), _NoModelRedirects())

    def request(self, endpoint, data=None, **options):
        return self._request_url(self.base_url + endpoint, data, **options)

    def _request_url(self, url, data=None, *, optional=False):
        request = Request(url,
                          data=None if data is None else utf8_json(data, ModelNotDispatched),
                          headers={'Content-Type': 'application/json', 'Accept': 'text/event-stream' if data else 'application/json'})
        try:
            return self.opener.open(request, timeout=self.timeout)
        except HTTPError as exc:
            with exc:
                detail = exc.read(2000).decode(errors='replace')
                if optional and exc.code in {404, 405}:
                    return None
            raise AgentError(f'Model server HTTP {exc.code}: {detail}') from exc
        except (URLError, TimeoutError, OSError, HTTPException) as exc:
            raise AgentError(f'Cannot reach model server at {self.host}: {exc}') from exc

    def models(self):
        try:
            with self.request('/models') as response:
                data = json.load(response)
            models = data['data']
            if not isinstance(models, list) or any(not isinstance(item.get('id'), str) for item in models):
                raise ValueError('Invalid model list')
            return [item['id'] for item in models]
        except (ValueError, KeyError, TypeError, AttributeError, OSError, HTTPException) as exc:
            raise AgentError('Malformed model list from server') from exc

    def count_input_tokens(self, payload):
        """Use vLLM's chat-template tokenizer; other compatible hosts may lack it.

        No generation is performed. None means the endpoint is unavailable,
        not that an empty prompt was measured. Invalid successful replies and
        server/network failures remain errors rather than bypassing the check.
        """
        if self._tokenize_supported is False:
            return None
        data = self._payload(payload)
        request = {key: data[key] for key in ('model', 'messages', 'chat_template_kwargs', 'tools') if key in data}
        request.update(add_generation_prompt=True, add_special_tokens=False)
        cached = self._cached_token_count(request)
        if cached is not None:
            requested = payload.get('options', {}).get('num_ctx')
            if type(requested) is int and requested > self.observed_context_tokens:
                raise AgentError(f'Requested context {requested} exceeds server context {self.observed_context_tokens}')
            return cached
        root = self.base_url[:-3]  # base_url always ends in /v1, retain proxy path prefixes
        response = self._request_url(root + '/tokenize', request, optional=True)
        if response is None:
            self._tokenize_supported = False
            return None
        self._tokenize_supported = True
        try:
            with response:
                result = json.load(response)
            count, context = result['count'], result['max_model_len']
            if type(count) is not int or count < 0 or type(context) is not int or context <= 0:
                raise ValueError('Invalid count or model context')
        except (ValueError, KeyError, TypeError, OSError, HTTPException) as exc:
            raise AgentError('Malformed tokenizer response from model server') from exc
        self.observed_context_tokens = context
        self._remember_token_count(request, count)
        requested = payload.get('options', {}).get('num_ctx')
        if type(requested) is int and requested > context:
            raise AgentError(f'Requested context {requested} exceeds server context {context}')
        return count

    def _cached_token_count(self, request):
        key = hashlib.sha256(utf8_json(request, ModelNotDispatched, sort_keys=True)).hexdigest()
        cached = self._token_count_cache.get(key)
        if cached is not None and cached[1] == getattr(self, 'observed_context_tokens', None):
            return cached[0]
        return None

    def _remember_token_count(self, request, count):
        key = hashlib.sha256(utf8_json(request, ModelNotDispatched, sort_keys=True)).hexdigest()
        if len(self._token_count_cache) >= 8:
            self._token_count_cache.clear()
        self._token_count_cache[key] = (count, getattr(self, 'observed_context_tokens', None))

    def _payload(self, payload):
        if getattr(self, 'image_refs', None) and not images.supported(self, payload.get('model')):
            raise AgentError(images.UNSUPPORTED)
        options = payload.get('options', {})
        data = {'model': payload['model'], 'messages': _messages(payload['messages']),
                'stream': True, 'stream_options': {'include_usage': True},
                'chat_template_kwargs': {'enable_thinking': payload.get('think', True), 'preserve_thinking': True}}
        cap = options.get('num_predict')
        if cap is not None:
            if type(cap) is not int or cap <= 0:
                raise AgentError('OpenAI-compatible generation needs a positive output token cap')
            data['max_completion_tokens'] = cap
        for field in ('temperature', 'seed', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'stop'):
            if field in options:
                data[field] = options[field]
        if 'repeat_penalty' in options:
            data['repetition_penalty'] = options['repeat_penalty']
        if payload.get('reasoning_effort') is not None:
            data['reasoning_effort'] = payload['reasoning_effort']
        if payload.get('tools'):
            data['tools'] = copy.deepcopy(payload['tools'])
            data['tool_choice'] = copy.deepcopy(payload.get('tool_choice', 'auto'))
        schema = payload.get('format')
        if schema == 'json':
            data['response_format'] = {'type': 'json_object'}
        elif isinstance(schema, dict):
            data['structured_outputs'] = {'json': copy.deepcopy(schema)}
        elif schema is not None:
            raise AgentError('Unsupported structured output format')
        fraction = self.thinking_budget_policy.get('structured' if schema else 'ordinary')
        if fraction is not None and payload.get('think', True):
            if type(cap) is not int or cap <= 0:
                raise AgentError('A thinking budget requires an explicit total output cap')
            data['thinking_token_budget'] = int(cap * fraction)
        return data

    # Seconds without model output, once a stream has started, before the call is ended. None for
    # local servers, whose scheduler may hold a started request for a long time; set by hosted profiles.
    stall_seconds = None
    detect_repetition = False
    normalize_delta = None  # A provider may encode text and thinking as typed blocks.

    @staticmethod
    def _sse(response, deadline=None):
        lines, size = [], 0
        for raw in response:
            # Check even comment/keepalive lines that do not yield model events.
            # Blocking reads still obey the socket's idle timeout; this is a
            # best-effort elapsed guard, not a hard process-level deadline.
            if deadline is not None and time.monotonic() >= deadline:
                raise StreamDeadline('Model stream exceeded its elapsed-time guard')
            line = raw.decode('utf-8').rstrip('\r\n')
            if not line:
                if lines:
                    yield '\n'.join(lines)
                    lines, size = [], 0
            elif line.startswith('data:'):
                value = line[5:]
                lines.append(value[1:] if value.startswith(' ') else value)
                size += len(raw)
                if size > MAX_SSE_BYTES:
                    raise AgentError('Model server SSE event exceeds 4 MiB')
            # Comments and event/id/retry fields do not carry model output.
        if lines:
            yield '\n'.join(lines)

    def stream(self, payload):
        data = self._payload(payload)
        yield from self._stream(data, output_char_limit=payload.get('_output_char_limit'),
                                start_seconds=payload.get('_start_seconds'))

    def _stream_failure(self, exc, category, progress, final_usage, output_started):
        return exc

    def _first_model_output(self):
        """Transport hook for an observer monitoring a silent, accepted stream."""

    def _watch_idle(self, response, output):
        """Terminal clients have no GUI monitor. A socket timeout alone resets on every byte."""
        finished = threading.Event()

        def monitor():
            while not finished.wait(0.05):
                if time.monotonic() >= output['idle_deadline']:
                    abort_response(response)
                    return

        threading.Thread(target=monitor, daemon=True, name='mathagent-stream-idle').start()
        return finished

    def _generation_observer(self, data, trace):
        """A per-response metadata observer, when the service identifies its upstream."""
        return None

    def _stream_deadline(self):
        return time.monotonic() + self.timeout

    def _stream(self, data, output_char_limit=None, start_seconds=None, *, before_send=None, on_usage=None,
                idle_seconds=None, trace=None):
        calls, finish, usage = {}, None, None
        accepted, output_started, final_usage = False, False, None
        observe, receipt, observed_provider = None, None, None
        watcher = None
        progress = {'content_chars': 0, 'thinking_chars': 0, 'tool_chars': 0}
        detectors = {}
        if self.detect_repetition:
            from .repetition import RepetitionDetector
            detectors = {field: RepetitionDetector() for field in ('content', 'thinking')}
        generated_chars = tool_bytes = 0
        requested_cap = data.get('max_completion_tokens', data.get('max_tokens', float('inf')))
        deadline = self._stream_deadline()
        # The hosted tester ledger checks each HTTP send and charges each accepted response exactly once.
        request_options = {'before_send': before_send} if before_send is not None else {}
        if trace is not None:
            request_options['trace'] = trace
        try:
            with self.request('/chat/completions', data, **request_options) as response:
                accepted = True
                observe = self._generation_observer(data, trace)
                output = {'started': False, 'stream_deadline': deadline}
                idle_seconds = self.stall_seconds if idle_seconds is None else idle_seconds
                if idle_seconds:
                    output['idle_deadline'] = min(deadline, time.monotonic() + (start_seconds or idle_seconds))
                    watcher = self._watch_idle(response, output)
                    lines = _unstalled(response, idle_seconds, output)
                else:
                    lines = response if start_seconds is None else _started(response, start_seconds, output)
                for raw in self._sse(lines, deadline):
                    if raw.strip() == '[DONE]':
                        if finish is None or usage is None or (getattr(self, 'require_terminal_usage', False) and final_usage is None):
                            raise AgentError('Model stream ended without finish reason and token usage')
                        complete_calls, ids = [], set()
                        # Fragments can arrive out of order. Never execute a batch with a missing call.
                        if finish != 'length' and calls and max(calls) != len(calls) - 1:
                            raise ToolStreamError('Missing streamed tool call index')
                        raw_calls = [calls[index] for index in sorted(calls)]
                        stats = {'done_reason': finish, **usage}
                        # A capped tool request can end inside JSON arguments.
                        # Preserve the length result/usage for controller recovery,
                        # but never expose unfinished calls to a tool executor.
                        for index in sorted(calls) if finish != 'length' else []:
                            call = calls[index]
                            if not call['id'].strip() or not call['function']['name'].strip() or call['id'] in ids:
                                raise ToolStreamError('Malformed or duplicate streamed tool call')
                            ids.add(call['id'])
                            try:
                                arguments = _arguments(call['function']['arguments'])
                            except AgentError as exc:
                                raise ToolCallError(str(exc), raw_calls, stats) from exc
                            call = copy.deepcopy(call)
                            call['function']['arguments'] = arguments
                            complete_calls.append(call)
                        if finish == 'tool_calls' and not complete_calls:
                            raise ToolStreamError('Model finished with tool_calls but supplied no calls')
                        event = {'message': {'tool_calls': complete_calls} if complete_calls else {},
                                 'done': True, **stats}
                        if observe is not None:
                            receipt = observe(None)
                            observe = None
                        if receipt is not None:
                            event['generation'] = receipt
                        if on_usage is not None:
                            warning = on_usage(usage, progress)
                            on_usage = None
                            if warning:
                                event['accounting_warning'] = warning
                        yield event
                        return
                    chunk = json.loads(raw)
                    if not isinstance(chunk, dict):
                        raise AgentError('Malformed SSE model event')
                    if observe is not None:
                        receipt = observe(chunk)
                        if receipt is not None:
                            observed_provider = receipt.get('provider')
                            observe = None
                    # A tool ID or an unfinished function fragment is model output
                    # even if no complete tool call has reached the caller. Inspect
                    # co-located deltas before an error in that same frame.
                    for choice in chunk.get('choices') or []:
                        delta = choice.get('delta') if isinstance(choice, dict) else None
                        if self.normalize_delta and isinstance(delta, dict):
                            self.normalize_delta(delta)
                        if _has_output(delta, calls):
                            now = time.monotonic()
                            if trace is not None:
                                trace.advance(now)
                            if idle_seconds:
                                output['idle_deadline'] = min(deadline, now + idle_seconds)
                            if not output_started:
                                output_started = output['started'] = True
                                self._first_model_output()
                            break
                    current = chunk.get('usage')
                    reported = None
                    if current is not None:
                        if not isinstance(current, dict) or any(type(current.get(key)) is not int or current[key] < 0 for key in ('prompt_tokens', 'completion_tokens')):
                            if 'error' in chunk:
                                raise ProviderStreamError(chunk['error'])
                            raise AgentError('Missing or invalid token usage in model stream')
                        reported = {'eval_count': current['completion_tokens'], 'prompt_eval_count': current['prompt_tokens']}
                        prompt_details = current.get('prompt_tokens_details')
                        cached = prompt_details.get('cached_tokens') if isinstance(prompt_details, dict) else None
                        if type(cached) is int and 0 <= cached <= current['prompt_tokens']:
                            reported['cached_tokens'] = cached  # prompt tokens the provider served from its cache
                        details = current.get('completion_tokens_details')
                        if trace is not None and isinstance(details, dict):
                            reasoning = details.get('reasoning_tokens')
                            if type(reasoning) is int and 0 <= reasoning <= reported['eval_count']:
                                trace.info['reasoning_tokens'] = reasoning
                        cost = current.get('cost')
                        if type(cost) in (int, float) and math.isfinite(cost) and cost >= 0:
                            reported['cost_usd'] = cost
                        if reported['eval_count'] > requested_cap:
                            final_usage = reported
                            raise TokenBudgetError(reported, requested_cap)
                        usage = reported
                    choices = chunk.get('choices', [])
                    if not isinstance(choices, list) or len(choices) > 1:
                        raise AgentError('Expected one streamed completion choice')
                    if 'error' in chunk:
                        # An error can accompany the provider's empty-choice usage
                        # trailer or an explicit terminal choice. A prior partial
                        # count cannot settle a later failure.
                        choice = choices[0] if choices and isinstance(choices[0], dict) else {}
                        terminal_choice = choice.get('index', 0) == 0 and choice.get('finish_reason') in ('stop', 'length', 'tool_calls', 'error')
                        if terminal_choice and trace is not None:
                            trace.finish = choice['finish_reason']
                        if reported and (chunk.get('choices') == [] or terminal_choice):
                            final_usage = reported
                        raise ProviderStreamError(chunk['error'])
                    for choice in choices:
                        if not isinstance(choice, dict) or choice.get('index', 0) != 0:
                            raise AgentError('Unexpected streamed completion index')
                        delta = choice.get('delta') or {}
                        if not isinstance(delta, dict):
                            raise AgentError('Malformed streamed completion delta')
                        # A provider that repeats an empty finish frame to carry the usage (OpenRouter) is accepted
                        # only when the class says so; any output after the finish is still refused.
                        repeat = (getattr(self, 'tolerate_repeated_finish', False) and finish is not None
                                  and not any(delta.get(key) for key in
                                              ('content', 'reasoning', 'reasoning_content', 'tool_calls', 'function_call'))
                                  and choice.get('finish_reason') in (None, finish))
                        if finish is not None and delta and not repeat:
                            final_usage = None
                            raise AgentError('Model output received after finish reason')
                        message = {}
                        for target, value in _text_deltas(delta):
                            if value is not None and not isinstance(value, str):
                                raise AgentError('Non-text content in model stream')
                            if value:
                                progress[target + '_chars'] += len(value)
                                generated_chars += len(value)
                                if output_char_limit is not None and generated_chars > output_char_limit:
                                    raise AgentError('Proof preparation exceeded its short text allowance')
                                message[target] = value
                        parts = delta.get('tool_calls')
                        if parts is not None and not isinstance(parts, list):
                            raise ToolStreamError('Malformed streamed tool call list')
                        for part in parts or ():
                            index = part.get('index') if isinstance(part, dict) else None
                            # Each call needs output tokens. Use the actual request allowance, not a batch count.
                            if type(index) is not int or not 0 <= index < requested_cap:
                                raise ToolStreamError('Invalid streamed tool call index')
                            if index not in calls:
                                calls[index] = {'id': '', 'type': 'function', 'function': {'name': '', 'arguments': ''}}
                                # The whole batch is retained and emitted in one event. Count its framing once
                                # per call, then its actual fields, regardless of provider fragmentation.
                                tool_bytes += len(json.dumps(calls[index]))
                            call = calls[index]
                            # OpenAI-compatible providers may send null in later
                            # fragments instead of repeating the tool's type.
                            if part.get('type') not in (None, 'function'):
                                raise ToolStreamError('Unsupported streamed tool type')
                            if part.get('function') is not None and not isinstance(part['function'], dict):
                                raise ToolStreamError('Malformed streamed tool call function')
                            function = part.get('function') or {}
                            for container, key, value in [(call, 'id', part.get('id')),
                                                          (call['function'], 'name', function.get('name')),
                                                          (call['function'], 'arguments', function.get('arguments'))]:
                                if value is not None:
                                    if not isinstance(value, str):
                                        raise ToolStreamError('Malformed streamed tool call fragment')
                                    tool_bytes += len(value.encode('utf-8'))
                                    if key != 'id':
                                        progress['tool_chars'] += len(value)
                                        generated_chars += len(value)
                                        if output_char_limit is not None and generated_chars > output_char_limit:
                                            raise AgentError('Proof preparation exceeded its short tool-argument allowance')
                                    container[key] += value
                            if tool_bytes > MAX_SSE_BYTES:
                                raise ToolStreamError('Streamed tool batch exceeds 4 MiB')
                        reason = choice.get('finish_reason')
                        if reason is not None:
                            if trace is not None and reason in ('stop', 'length', 'tool_calls', 'error'):
                                trace.finish = reason
                            if reason == 'error':
                                if reported:
                                    final_usage = reported
                                raise ProviderStreamError(choice.get('error') or {})
                            if (reason not in {'stop', 'length', 'tool_calls'}
                                    or finish is not None and not (repeat and reason == finish)):
                                raise AgentError(f'Unsupported or repeated model finish reason: {reason}')
                            finish = reason
                        if finish is not None and reported:
                            final_usage = reported
                        # Tool arguments can legitimately contain large repeated datasets. Keep their
                        # fragments private until the whole call finishes, even if a text channel loops.
                        for channel, value in message.items():
                            if channel in detectors and detectors[channel].feed(value):
                                if observe is not None:
                                    observed_provider = (observe(None) or {}).get('provider')
                                    observe = None
                                raise RepetitionLoop(channel, progress, final_usage, kind=detectors[channel].kind,
                                                     provider=observed_provider)
                        if message:
                            event = {'message': message, 'done': False}
                            if receipt is not None:
                                event['generation'] = receipt
                                receipt = None
                            yield event
                    if not choices and finish is not None and reported:
                        final_usage = reported
            error = AgentError('Model stream ended before [DONE]; partial output is incomplete')
        except (ToolCallError, TokenBudgetError, RepetitionLoop):
            raise
        except KeyboardInterrupt:
            if final_usage:
                raise MeasuredStreamCancellation(final_usage) from None
            raise
        except (SilentStreamStart, StalledStream) as exc:
            raise self._stream_failure(exc, 'interrupted', progress, final_usage, output_started) from None
        except AgentError as exc:
            if not accepted:
                raise
            raise self._stream_failure(exc, 'protocol', progress, final_usage, output_started) from None
        except (ValueError, UnicodeError, TypeError, KeyError, AttributeError, OSError, HTTPException) as exc:
            error = AgentError(f'Malformed or interrupted model stream: {exc}')
            category = 'interrupted' if isinstance(exc, (OSError, HTTPException)) else 'protocol'
            raise self._stream_failure(error, category, progress, final_usage, output_started) from None
        finally:
            if watcher is not None:
                watcher.set()
            if accepted and on_usage is not None:
                # Includes early close, local guards, model errors and cancellation before a usage trailer.
                on_usage(final_usage, progress)
            if observe is not None:
                observe(None)
        raise self._stream_failure(error, 'interrupted', progress, final_usage, output_started)


class LlamaCpp(OpenAICompatible):
    """llama-server chat API with exact, template-aware per-slot context checks.

    The supported server contract is pinned in the deployment files. Its
    /chat/completions/input_tokens route applies the same template, tool/schema
    handling and special-token policy as generation, without running inference.
    """
    backend = 'llamacpp'

    def __init__(self, host='http://localhost:8000', timeout=600):
        super().__init__(host, timeout)
        self.root_url = self.base_url[:-len('/v1')]
        self._properties = None

    def _payload(self, payload):
        if payload.get('reasoning_effort') is not None:
            raise AgentError('The llama.cpp preset uses think on/off, not reasoning_effort levels')
        if type(payload.get('think', True)) is not bool:
            raise AgentError('llama.cpp thinking must be a boolean')
        data = super()._payload(payload)
        if 'max_completion_tokens' not in data:
            raise AgentError('llama.cpp requires a positive output token cap')
        data['max_tokens'] = data.pop('max_completion_tokens')
        data['reasoning_format'] = 'deepseek'
        data['chat_template_kwargs'] = {'enable_thinking': payload.get('think', True),
                                        'preserve_reasoning': True}
        for message in data['messages']:
            if 'reasoning' in message:
                message['reasoning_content'] = message.pop('reasoning')
        if 'repetition_penalty' in data:
            data['repeat_penalty'] = data.pop('repetition_penalty')
        if 'structured_outputs' in data:
            schema = data.pop('structured_outputs')['json']
            data['response_format'] = {'type': 'json_schema', 'json_schema': {
                'name': 'square_harness_response', 'strict': True, 'schema': schema}}
        return data

    def _json(self, endpoint, data=None, *, root=False):
        try:
            request = self._request_url(self.root_url + endpoint, data) if root else self.request(endpoint, data)
            with request as response:
                result = json.load(response)
            if not isinstance(result, dict):
                raise ValueError('Expected a JSON object')
            return result
        except (ValueError, KeyError, TypeError, AttributeError, OSError, HTTPException) as exc:
            raise AgentError(f'Malformed llama.cpp response from {endpoint}: {exc}') from exc

    def properties(self, *, refresh=False):
        if refresh or self._properties is None:
            props = self._json('/props', root=True)
            settings = props.get('default_generation_settings')
            context = settings.get('n_ctx') if isinstance(settings, dict) else None
            if type(context) is not int or context <= 0:
                raise AgentError('llama.cpp /props must report a positive per-slot n_ctx')
            if not isinstance(props.get('chat_template'), str) or not props['chat_template'].strip():
                raise AgentError('llama.cpp must expose its configured chat template through /props')
            self._properties = props
            self.observed_context_tokens = context
        return copy.deepcopy(self._properties)

    def _count_input_tokens(self, data):
        # Output and sampling controls do not change the rendered input. Keep
        # the server's exact count for repeated preflight/dispatch checks.
        request = {k: v for k, v in data.items() if k not in {
            'max_tokens', 'temperature', 'top_p', 'top_k', 'min_p', 'seed',
            'presence_penalty', 'frequency_penalty', 'repeat_penalty', 'repetition_penalty',
            'stop', 'stream', 'stream_options'}}
        cached = self._cached_token_count(request)
        if cached is not None:
            return cached
        count = self._json('/chat/completions/input_tokens', data).get('input_tokens')
        if type(count) is not int or count < 0:
            raise AgentError('llama.cpp must return an integer input_tokens count')
        self._remember_token_count(request, count)
        return count

    def count_input_tokens(self, payload):
        """Count a native request after the server applies its exact chat template."""
        self.properties()
        return self._count_input_tokens(self._payload(payload))

    def stream(self, payload):
        data = self._payload(payload)
        context = payload.get('options', {}).get('num_ctx')
        if type(context) is not int or context <= 0:
            raise AgentError('llama.cpp requires an explicit positive num_ctx context budget')
        timeout, started = self.timeout, time.monotonic()

        def remaining_timeout():
            remaining = timeout - (time.monotonic() - started)
            if remaining <= 0:
                raise AgentError('llama.cpp request exceeded its elapsed-time guard before generation')
            self.timeout = remaining

        try:
            remaining_timeout()
            slot_context = self.properties()['default_generation_settings']['n_ctx']
            if context > slot_context:
                raise AgentError(f'Requested context {context} exceeds llama.cpp per-slot context {slot_context}; '
                                 'restart the server with the required slot capacity or explicitly lower --ctx')
            remaining_timeout()
            prompt_tokens = self._count_input_tokens(data)
            # llama-server stops at prompt.n_tokens()+1 >= slot.n_ctx. Reserve
            # that boundary token as well as every requested output token.
            if prompt_tokens + data['max_tokens'] + 1 > context:
                raise AgentError(f'Context budget exceeded: {prompt_tokens} prompt tokens + '
                                 f'{data["max_tokens"]} output tokens + 1 boundary token > {context}; '
                                 'the statement and output allowance were not truncated')
            remaining_timeout()
            for event in self._stream(data):
                if event.get('done') and event.get('prompt_eval_count') != prompt_tokens:
                    raise AgentError('llama.cpp prompt token count changed between validation and generation; '
                                     'refusing a potentially truncated or differently formatted completion')
                yield event
        finally:
            self.timeout = timeout
