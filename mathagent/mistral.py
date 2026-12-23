# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Direct Mistral Chat Completions. The account catalog and inference use the same pinned origin."""
import hashlib
import json
import os
import re
import stat
from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from http.client import HTTPException
from types import MappingProxyType

from .agent import AgentError
from .deepinfra import DeepInfra, _desktop_keys
from .model_limits import MODEL_OUTPUT_TOKENS, _within_context

# The account catalog can omit output limits. A 1M context does not imply 384K of output:
# https://docs.mistral.ai/models/deepseek-v4-flash-1017 lists 128K and
# https://docs.mistral.ai/models/mistral-5-flash lists 256K. Use the smaller allowance
# for an unspecified output budget. A model's explicit limit takes precedence.
UNREPORTED_OUTPUT_TOKENS = 128 * 1024


@dataclass(frozen=True)
class Model:
    id: str
    context_tokens: int
    output_tokens: int
    image_support: bool
    reasoning: bool


@dataclass(frozen=True)
class Session:
    """A GUI snapshot belongs to one credential. It never contains the key or leaves this process."""
    catalog: Mapping[str, Model]
    credential: bytes | None = field(repr=False)


def _valid_id(model, key):
    # IDs enter argv, the model picker and saved jobs. Never forward a reflected credential.
    return (isinstance(model, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:/-]*', model)
            and not (key and key in model))


def _limit(context, output):
    # The API usually supplies a context window only. Bound our allowance as for --ctx / --predict.
    if (type(context) is int and 2048 <= context < 2 ** 53 and
            type(output) is int and 128 <= output < 2 ** 53):
        return _within_context(min(output, MODEL_OUTPUT_TOKENS), context)


def _cached_models(path, key):
    """The launcher persists only validated capabilities. Check the same constraints on read."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as src:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ValueError
            entries = json.load(src)
        if not isinstance(entries, list) or not entries:
            raise ValueError
        models = {}
        for entry in entries:
            model = Model(**entry)
            limit = _limit(model.context_tokens, model.output_tokens)
            if (not _valid_id(model.id, key) or model.id in models
                    or type(model.image_support) is not bool or type(model.reasoning) is not bool
                    or limit is None or limit != model.output_tokens):
                raise ValueError
            models[model.id] = model
        return MappingProxyType(models)
    except (OSError, ValueError, TypeError, RecursionError):
        raise AgentError('Invalid Mistral model catalog. Reconnect Mistral to refresh it.') from None


def validate_key(key):
    """List usable models without sending a prompt or saving the pasted key."""
    if not isinstance(key, str) or not key.strip():
        raise AgentError('Enter a Mistral API key.')
    catalog = Mistral(timeout=30, api_key=key).discover()
    return [asdict(model) for model in catalog.values()]


def _text(block):
    if not isinstance(block, dict) or block.get('type') != 'text' or not isinstance(block.get('text'), str):
        raise AgentError('Unexpected Mistral content block')
    return block['text']


class Mistral(DeepInfra):
    profile = 'mistral'
    display = 'Mistral'
    origin_host = 'api.mistral.ai'
    api_path = '/v1'
    host_paths = ('', api_path)
    routes = ('/v1/models', '/v1/chat/completions')
    public_routes = ()
    tokenize_path = None
    key_file_env, key_env, loopback_env = 'MISTRAL_API_KEY_FILE', 'MISTRAL_API_KEY', 'MISTRAL_ALLOW_LOOPBACK'
    default_model = None
    provider_reasoning = True

    def __init__(self, host=None, timeout=600, *, api_key=None):
        super().__init__(host, timeout, api_key=api_key)
        if self._api_key.startswith('sk-or-'):
            raise AgentError('This is an OpenRouter key. Choose OpenRouter to use it.')
        self._catalog = None

    def _read_service_tier(self):
        return 'standard'

    def discover(self):
        try:
            with self.request('/models') as response:
                result = json.load(response)
            # The /models schema wraps the list in "data", its response example gives a bare array.
            entries = result.get('data') if isinstance(result, dict) else result
            if not isinstance(entries, list):
                raise ValueError
            models = {}
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                model = entry.get('id')
                features = entry.get('capabilities')
                if (not _valid_id(model, self._api_key) or entry.get('archived')
                        or not isinstance(features, dict) or features.get('completion_chat') is not True
                        or features.get('function_calling') is not True):
                    continue
                context = entry.get('max_context_length')
                output = _limit(context, entry.get('max_output_tokens', UNREPORTED_OUTPUT_TOKENS))
                if output is None:
                    continue
                choice = Model(model, context, output, features.get('vision') is True, features.get('reasoning') is True)
                if models.setdefault(model, choice) != choice:
                    raise ValueError
        except (ValueError, TypeError, OSError, HTTPException, RecursionError):
            raise AgentError('Malformed model list from Mistral') from None
        if not models:
            raise AgentError('This account lists no active Mistral models with chat, function calling and a usable context window.')
        return MappingProxyType(models)

    @classmethod
    def start_session(cls, host):
        """One immutable snapshot per GUI session. Saved work can be opened offline without a key."""
        if cls.key_env in _desktop_keys or os.environ.get(cls.key_env) or os.environ.get(cls.key_file_env):
            client = cls(host, timeout=30)
            return Session(client.catalog, client._credential())
        path = os.environ.get('MISTRAL_CATALOG_FILE')
        return Session(_cached_models(path, None) if path else MappingProxyType({}), None)

    def _credential(self):
        return hashlib.sha256(self._api_key.encode()).digest()

    def use_session(self, session):
        # Check the credential used by this worker. Never carry an old selection across an account change.
        if self._credential() != session.credential:
            raise AgentError('Mistral credentials changed. Reconnect Mistral to refresh the model list.')
        self._catalog = session.catalog

    @property
    def catalog(self):
        if self._catalog is None:
            path = os.environ.get('MISTRAL_CATALOG_FILE')
            self._catalog = _cached_models(path, self._api_key) if path else self.discover()
        return self._catalog

    @property
    def model_ids(self):
        return {key: key for key in self.catalog}

    def models(self):
        return list(self.catalog)

    @staticmethod
    def initial_model(model, catalog):
        if model is None and len(catalog) == 1:
            return next(iter(catalog))
        if model not in catalog:
            raise AgentError('Select a Mistral model with --model. Available models: ' + ', '.join(catalog))
        return model

    def model_capacity(self, model):
        choice = self.catalog.get(model)
        if not choice:
            raise AgentError('This model is unavailable on the configured Mistral account.')
        return choice.context_tokens, choice.output_tokens

    def supports_images(self, model):
        choice = self.catalog.get(model)
        return bool(choice and choice.image_support)

    def always_reasons(self, model):
        # We leave the reasoning mode to the provider, so reserve time even for a short request.
        return self.catalog[model].reasoning

    def wire_output_cap(self, payload, cap):
        return self._payload({**payload, 'options': {**payload['options'], 'num_predict': cap}}, include_images=False)['max_tokens']

    def _payload(self, payload, *, include_images=True):
        data = super()._payload(payload, include_images=include_images)
        choice = self.catalog[data['model']]
        # Leave effort and sampling to each model. The desktop has no common effort scale across providers.
        for field in ('stream_options', 'reasoning_effort', 'temperature', 'top_p', 'top_k', 'min_p',
                      'repetition_penalty', 'presence_penalty', 'frequency_penalty'):
            data.pop(field, None)
        if 'seed' in data:
            data['random_seed'] = data.pop('seed')
        # A previous turn can have used a different model. Only replay typed reasoning to a compatible one.
        for message in data['messages']:
            if (reasoning := message.pop('reasoning_content', None)) and choice.reasoning:
                blocks = [{'type': 'thinking', 'thinking': [{'type': 'text', 'text': reasoning}]}]
                if message['content']:
                    blocks.append({'type': 'text', 'text': message['content']})
                message['content'] = blocks
        context = min(choice.context_tokens, payload['options'].get('num_ctx', choice.context_tokens))
        data['max_tokens'] = min(choice.output_tokens, data['max_tokens'])
        if choice.reasoning and not payload.get('think', True):
            data['max_tokens'] = self._reasoning_room(payload, data, context, choice.output_tokens)
        if '_sh_output_limit' in payload:
            data['max_tokens'] = min(data['max_tokens'], payload['_sh_output_limit'])
        return data

    @staticmethod
    def normalize_delta(delta):
        """One transition frame can close thinking and start the visible answer."""
        # Mistral defaults the first call's index to zero and accepts an object for complete arguments.
        calls = delta.get('tool_calls')
        if isinstance(calls, list):
            for call in calls:
                if isinstance(call, dict):
                    call.setdefault('index', 0)
                    function = call.get('function')
                    if isinstance(function, dict) and isinstance(function.get('arguments'), dict):
                        function['arguments'] = json.dumps(function['arguments'], ensure_ascii=False)
        blocks = delta.get('content')
        if not isinstance(blocks, list):
            return
        thinking, text = [], []
        for block in blocks:
            if isinstance(block, dict) and block.get('type') == 'thinking':
                if not isinstance(block.get('thinking'), list):
                    raise AgentError('Malformed Mistral thinking block')
                thinking.extend(_text(part) for part in block['thinking'])
            else:
                text.append(_text(block))
        delta['content'] = ''.join(text)
        delta['reasoning'] = ''.join(thinking)
