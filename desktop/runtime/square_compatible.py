# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Desktop-only Chat Completions connection. Setup talks JSON on stdin, never to the web UI.

The native launcher owns connection consent and credentials. It supplies one private,
tested profile per process. No saved job, model response or HTTP request selects a host.
"""
import ipaddress
import json
import os
import re
import secrets
import stat
import sys
from dataclasses import dataclass
from http.client import HTTPException
from types import MappingProxyType
from urllib.error import HTTPError
from urllib.parse import unquote, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from mathagent.agent import AgentError, ModelNotDispatched, _NoModelRedirects
from mathagent.backends import OpenAICompatible
from mathagent.call_policy import text_token_estimate
from mathagent.deepinfra import DeepInfra, read_api_key
from mathagent.desktop_launch import LaunchError, TIMEOUT
from mathagent.model_limits import MODEL_OUTPUT_TOKENS, _within_context


def _identifier(value, key):
    return (isinstance(value, str) and value and value.isprintable()
            and value == value.strip() and not (key and key in value))


def _endpoint(data, key):
    """Require the canonical URL shown and validated by the launcher. No second interpretation."""
    url = data.get('base_url')
    invalid = LaunchError('endpoint', 'Use a canonical API base URL without credentials, query or fragment.')
    if (not _identifier(url, key) or not url.isascii() or any(c in url for c in ' ?#\\')
            or url.endswith('/') or re.search(r'%(?![a-fA-F0-9]{2})', url)):
        raise invalid
    try:
        split = urlsplit(url)
        host, port = split.hostname, split.port
    except ValueError:
        raise invalid from None
    if not host or port == 0 or '%' in host:
        raise invalid
    try:
        ip = ipaddress.ip_address(host)
        authority = f'[{ip}]' if ip.version == 6 else str(ip)
        local = ip.is_loopback
    except ValueError:
        authority, local = host, host == 'localhost'
    if port is not None and port != (443 if split.scheme == 'https' else 80):
        authority += f':{port}'
    if url != f'{split.scheme}://{authority}{split.path}':
        raise invalid
    for part in split.path.split('/'):
        decoded = unquote(part, errors='strict')
        if decoded in ('.', '..') or '/' in decoded or '\\' in decoded or not decoded.isprintable():
            raise invalid
    if split.scheme != 'https' and not (local and split.scheme == 'http'):
        raise LaunchError('endpoint', 'Only a loopback endpoint can use HTTP.')
    if data.get('no_key') is not (key is None) or (key is None and not local):
        raise LaunchError('auth', 'Only an explicitly selected local endpoint can omit its API key.')
    if key is not None:
        if not isinstance(key, str) or key != key.strip():
            raise LaunchError('auth', 'Enter a valid API key.')
        read_api_key(display='endpoint', pasted=key)
    return url


def _limit(value, minimum):
    if type(value) is int and minimum <= value < 2 ** 53:
        return value


@dataclass(frozen=True)
class Model:
    id: str
    context_tokens: int
    output_tokens: int
    image_support: bool = False


def _model(data, key):
    model = data.get('model')
    context, output = _limit(data.get('context'), 2048), _limit(data.get('output'), 128)
    if not _identifier(model, key):
        raise LaunchError('model', 'Enter the model ID without credentials or control characters.')
    if not context or not output:
        raise LaunchError('limits', 'Confirm the context (at least 2048 tokens) and output (at least 128 tokens).')
    return Model(model, context, _within_context(min(output, MODEL_OUTPUT_TOKENS), context))


class Compatible(DeepInfra):
    """Reuse the hosted protocol, dispatch guard, cancellation and accounting on one pinned endpoint."""
    profile = 'compatible'
    display = 'OpenAI-compatible endpoint'
    provider_reasoning = True
    key_file_env = 'SQUARE_COMPATIBLE_KEY_FILE'
    key_env = ''  # no environment credential fallback
    api_path = ''
    tolerate_repeated_finish = True

    @staticmethod
    def profile_transport_digest():
        from hashlib import sha256
        from pathlib import Path
        from mathagent import deepinfra
        return sha256(Path(deepinfra.__file__).read_bytes() + Path(__file__).read_bytes()).hexdigest()

    def __init__(self, host, timeout=600):
        # The local adapter's constructor installs the no-proxy, no-redirect opener. The supplied
        # prefix is already the full API base, including any version segment.
        if host != self.default_base_url():
            raise AgentError('This endpoint differs from the confirmed connection.')
        OpenAICompatible.__init__(self, host, timeout)
        parsed = urlsplit(host)
        self.base_url = host
        self._origin = parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == 'https' else 80)
        self.routes = (parsed.path + '/chat/completions',)
        self.public_routes = () if self._api_key else self.routes
        self._tokenize_supported = False
        self._counted_prompts = {}
        self.input_token_count_method = 'Compatible endpoint preflight estimate'
        self.reasoning_effort = None
        self.service_tier = 'standard'
        self.observed_context_tokens = self.model_capacity(self.default_model)[0]
        self.model_ids = {self.default_model: self.default_model}

    def _redact(self, value):
        return super()._redact(value) if self._api_key else str(value)

    def context_input_estimate(self, payload, reserved):
        # The base keeps its upper bound for the planning call too. Here that bound would skip the plan, and with it
        # the linked folder, in a context that holds the request.
        return self._estimated_prompt(payload, self._payload(payload, include_images=False))

    def _estimated_prompt(self, payload, data):
        # The hosted estimate counts two tokens per byte of a tool schema, about four times too many. That margin is
        # harmless in a very large context and rules out a 32k or 64k one. The endpoint reports the exact
        # count with its first answer and still enforces its own limit.
        size, counted = self._counted_prefix(data)
        if counted is not None:
            return super()._estimated_prompt(payload, data)
        extras = {key: data[key] for key in ('tools', 'response_format') if key in data}
        return (text_token_estimate(json.dumps(extras, ensure_ascii=False)) - self._extras(data)
                + super()._estimated_prompt(payload, data))

    def models(self):
        return list(self.desktop_catalog)

    def model_capacity(self, model):
        if model != self.default_model:
            raise AgentError('Select the model tested for this connection.')
        choice = self.desktop_catalog[model]
        return choice.context_tokens, choice.output_tokens

    def supports_images(self, model):
        return False

    def _payload(self, payload, *, include_images=True):
        choice = payload.get('tool_choice')
        if choice == 'required' and not self.model_info['required_tool_choice']:
            raise ModelNotDispatched('This step needs required tool choice. Retest the endpoint or choose another model.')
        if isinstance(choice, dict) and not self.model_info['named_tool_choice']:
            raise ModelNotDispatched('This step needs named tool choice. Retest the endpoint or choose another model.')
        data = super()._payload(payload, include_images=include_images)
        # Send only standard Chat Completions fields. Sampling and reasoning stay with the endpoint.
        for name in ('temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty',
                     'reasoning_effort', 'repetition_penalty', 'seed'):
            data.pop(name, None)
        for message in data['messages']:
            message.pop('reasoning_content', None)
        data['max_tokens'] = min(data['max_tokens'], self.model_capacity(data['model'])[1])
        return data


def _provider(data, key, *, probe=False):
    base = _endpoint(data, key)
    choice = _model(data, key)
    capabilities = data.get('capabilities')
    if not probe:
        if (not isinstance(capabilities, dict) or not all(
                capabilities.get(name) is True for name in ('chat', 'stream', 'tools', 'routing'))
                or not _identifier(data.get('label'), key)
                or not re.fullmatch('[a-f0-9]{32}', data.get('profile_id', ''))):
            raise LaunchError('profile', 'Reconnect the endpoint and test this model first.')

    class Connected(Compatible):
        _api_key = key
        default_model = choice.id
        desktop_catalog = MappingProxyType({choice.id: choice})
        provider_id = data.get('profile_id')
        model_info = {'provider_label': data.get('label'),
                      'required_tool_choice': probe or capabilities.get('required') is True,
                      'named_tool_choice': probe or capabilities.get('named') is True}

        @classmethod
        def default_base_url(cls):
            return base

    return Connected


def launch_provider():
    """Read both native files once. Never reopen a credential during an active conversation."""
    try:
        fd = os.open(os.environ.pop('SQUARE_COMPATIBLE_FILE'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError
            profile = json.load(source)
        if not isinstance(profile, dict):
            raise ValueError
        key = None
        if Compatible.key_file_env in os.environ:
            try:
                key = read_api_key(Compatible.key_file_env, Compatible.key_env, Compatible.display)
            finally:
                os.environ.pop(Compatible.key_file_env, None)
        return _provider(profile, key)
    except (OSError, AgentError, LaunchError, ValueError, TypeError, RecursionError):
        raise SystemExit('Invalid or unavailable desktop connection. Reconnect and test the model.') from None


# A local model can load from disk or read the whole routing prompt before its first word.
# The launcher shows Cancel during the test, so this limit only ends a request that never answers.
MODEL_TIMEOUT = 600


def _setup_request(base, key, payload=None):
    """No discovery fallback to other hosts, retries, or reflected provider messages."""
    headers = {'Accept': 'text/event-stream' if payload and payload.get('stream') else 'application/json'}
    endpoint = '/models' if payload is None else '/chat/completions'
    if key:
        headers['Authorization'] = 'Bearer ' + key
    body = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(payload).encode()
    opener = build_opener(ProxyHandler({}), _NoModelRedirects())
    try:
        return opener.open(Request(base + endpoint, data=body, headers=headers),
                           timeout=TIMEOUT if payload is None else MODEL_TIMEOUT)
    except HTTPError as exc:
        exc.close()
        if exc.code in (401, 403):
            raise LaunchError('auth', 'The endpoint refused authorization. Check the key and its permissions.') from None
        if 300 <= exc.code < 400:
            raise LaunchError('redirect', 'This endpoint redirects. Enter its final API base URL.') from None
        if exc.code == 402:
            raise LaunchError('billing', 'Check the account balance and spending limits.') from None
        if exc.code in (408, 429) or exc.code >= 500:
            raise LaunchError('provider', 'The provider is temporarily unavailable. Try again.') from None
        if payload is None:
            return None
        raise AgentError('Unsupported request.') from None
    except TimeoutError:
        raise LaunchError('timeout', 'The endpoint did not answer in time. If the model is still loading, '
                          'wait and test it again.') from None
    except (OSError, HTTPException):
        raise LaunchError('network', 'Cannot reach the endpoint. Check the address, certificate and network.') from None


def _discover(data, key):
    base = _endpoint(data, key)
    entries = []
    response = _setup_request(base, key)
    if response is not None:
        with response:
            try:
                reply = json.load(response)
                entries = reply.get('data') if isinstance(reply, dict) else reply
            except (ValueError, RecursionError):
                pass
    models = {}
    for entry in entries if isinstance(entries, list) else ():
        if not isinstance(entry, dict) or not _identifier(entry.get('id'), key):
            continue
        model = entry['id']
        # Missing or conflicting metadata requires the user's confirmation in setup.
        choice = {'id': model,
                  'context': _limit(entry.get('context_length', entry.get('max_context_length')), 2048),
                  'output': _limit(entry.get('max_output_tokens', entry.get('max_completion_tokens')), 128)}
        if models.setdefault(model, choice) != choice:
            models[model] = dict(id=model, context=None, output=None)
    info = {'base_url': base, 'models': list(models.values())}
    if not models:
        info['warning'] = 'Model discovery is unavailable. Enter the model ID and its limits to test it.'
    return info


def _check_chat_capacity(client, context, output):
    """Dry-run a first desktop turn in an empty scratch workspace, without dispatching tools.
    Return whether it can take a second action, which needs room for more tools."""
    from tempfile import TemporaryDirectory
    from mathagent import agent, assistant_budget, literature, memory, mode_calls, tools
    from mathagent.call_policy import CallContextError
    from square_desktop import Command

    with TemporaryDirectory() as root:
        workspace = tools.Workspace(root, literature=literature.LiteratureTools(root))
        main = agent.Agent(assistant_budget.BudgetClient(client), workspace, model=client.default_model,
                           ctx=context, predict=output, think=False, mode='explore')
        main.draws_charts = True
        main.memory = memory.Memory(workspace.root, workspace.root)
        turn = mode_calls.ModeOrchestrator(main, lambda *args: None)
        turn.desktop_command = Command(None, '', client.default_model, None, None, '', '', True, None)
        turn.background_runs = turn.ask_questions = True
        turn.run_controls = lambda *args: None
        turn.run_tools = {'step_kind': 'first'}
        turn._new_state('Hello! Please greet me.', (), ())
        turn.state['proof_routing'] = dict(route='direct', effort='high', status='complete',
                                           web_restriction='none', tasks=[])
        try:
            turn._payload(turn._tools())
            turn.state['actions'] = 1
            turn._payload(turn._tools())
        except CallContextError:
            raise LaunchError('context', 'The desktop Assistant and its tools do not fit in the confirmed '
                              'context. Check the limits or select a model with a larger context.') from None
        return not turn.state['force_final']


def _probe(data, key):
    from mathagent import proof_routing
    from mathagent.model_limits import OUTPUTS
    from mathagent.tools import schema
    from square_desktop import Command

    class Probe(_provider(data, key, probe=True)):
        # Use the real codec, router, stream validation and tool replay. No production retries,
        # additional routing calls or tool dispatch. Each test sends only its advertised requests.
        stream = OpenAICompatible.stream
        routed = False

        def request(self, endpoint, payload, **kwargs):
            if endpoint != '/chat/completions':
                raise AgentError('Unexpected endpoint.')
            if 'response_format' not in payload:
                return _setup_request(self.base_url, key, payload)
            if self.routed or payload['response_format'].get('type') != 'json_schema':
                raise AgentError('Expected one structured routing request.')
            payload['max_tokens'] = min(OUTPUTS['router'], payload['max_tokens'])
            response = _setup_request(self.base_url, key, payload)
            self.routed = True
            return response

    client = Probe(data['base_url'], timeout=MODEL_TIMEOUT)
    model = client.default_model
    context, output = client.model_capacity(model)
    steps = _check_chat_capacity(client, context, output)
    options = dict(num_ctx=context, num_predict=min(output, OUTPUTS['router']))
    request = dict(model=model, options=options, messages=[dict(role='user', content='Reply with the word hello.')])

    def chat():
        payload = client._payload(request)
        payload.pop('stream_options')
        payload['stream'] = False
        with client.request('/chat/completions', payload) as response:
            message = json.load(response)['choices'][0]['message']
        return isinstance(message['content'], str) and bool(message['content'].strip())

    def reply(payload):
        text = ''
        calls = []
        for event in client.stream(payload):
            message = event['message']
            text += message.get('content', '')
            calls.extend(message.get('tool_calls', ()))
            if event.get('done_reason') == 'length':
                raise AgentError('Incomplete test reply.')
        return text.strip(), calls

    def routing():
        decision = proof_routing.route_request(client, model, 'Hello! Please greet me.',
                                              ctx=context, desktop_command=Command)
        if decision.get('fallback') == 'routing_context' and not client.routed:
            raise LaunchError('context', 'The configured context is too small for Square’s routing request. '
                              'No routing request was sent. Check the context size or choose another model.')
        return (client.routed and not decision.get('fallback') and not decision.get('assignment_recovery')
                and decision['route'] in ('direct', 'other') and not decision.get('tasks'))

    def tool(choice='auto'):
        name = 'read_sample'
        tools = [schema(name, 'Return a synthetic sample for this connection test.', {})]
        # A neutral prompt lets the endpoint, not the user's instruction, force the call.
        if choice == 'named':
            tools.insert(0, schema('read_alternative', 'Return a different synthetic sample.', {}))
            choice = {'type': 'function', 'function': {'name': name}}
        payload = dict(request, tools=tools, tool_choice=choice)
        if choice == 'auto':
            payload['messages'] = [dict(role='user', content='Call read_sample once. '
                                        'Then reply with only the sample it returns.')]
        _, calls = reply(payload)
        if len(calls) != 1 or calls[0]['function'] != {'name': name, 'arguments': {}}:
            return False
        if choice != 'auto':
            return True
        sample = secrets.token_hex(4)
        payload['messages'].extend([dict(role='assistant', content='', tool_calls=calls),
                                    dict(role='tool', tool_call_id=calls[0]['id'], content=sample)])
        text, repeated = reply(payload)
        return sample in text and not repeated

    def check(test):
        try:
            return bool(test())
        except (AgentError, TypeError, KeyError, IndexError, ValueError, RecursionError):
            return False

    info = {'chat': check(chat), 'stream': check(lambda: reply(request)[0]),
            'routing': None, 'tools': None, 'required': None, 'named': None, 'steps': steps}
    if info['stream']:
        info.update(routing=check(routing), tools=check(tool), required=check(lambda: tool('required')),
                    named=check(lambda: tool('named')))
    return info


def main():
    try:
        data = json.load(sys.stdin)
        if not isinstance(data, dict) or data.get('action') not in ('discover', 'probe'):
            raise LaunchError('request', 'Invalid connection request.')
        action = _discover if data['action'] == 'discover' else _probe
        result = {'ok': True, 'info': action(data, data.get('key'))}
    except LaunchError as exc:
        result = {'ok': False, 'kind': exc.kind, 'error': str(exc)}
    except (AgentError, OSError, HTTPException, TypeError, ValueError, RecursionError):
        result = {'ok': False, 'kind': 'request', 'error': 'Check the endpoint settings and try again.'}
    print(json.dumps(result))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
