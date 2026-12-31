# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""OpenRouter Chat Completions through the shared, metered hosted transport.

The model selected for a task determines its wire ID, allowed endpoints and price ceiling.
Every request (including a retry) requires zero data retention, forbids data collection
and context compression, and retains the required-parameter and standard-tier constraints.
"""
import json
import os
import re
import sys
from dataclasses import dataclass

from .agent import AgentError
from .deepinfra import (DeepInfra, HINTS, _BUSY, _credit_limit, _generation_failure, _mentions,
                        _provider_signals, _rate_limit, _read_error_body, deferred_providers)
from .model_limits import MODEL_OUTPUT_TOKENS

MODEL = 'deepseek/deepseek-v4.1-flash-1214'
LEGACY_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1017'


@dataclass(frozen=True)
class ModelChoice:
    name: str
    wire_id: str
    providers: tuple[str, ...]
    quantizations: tuple[str, ...]
    input_price: str
    output_price: str
    output_tokens: int = MODEL_OUTPUT_TOKENS
    context_tokens: int = 1_048_576
    image_support: bool = True
    reasoning_efforts: tuple[str, ...] = ('none', 'low', 'high', 'max')
    # Some first-party models control their own sampling.
    provider_sampling: bool = False
    automatic_routing: bool = False
    # A model that must reason can opt into a lighter first classification.
    quick_route_effort: str | None = None
    # Shown beside the model in the interface's menu: who makes it and where, and a short comment on how it
    # does in Square Harness at present. `caution` marks a comment the user should read before choosing it.
    origin: str = ''
    note: str = ''
    caution: bool = False


# First-party Mistral and Bedrock do not publish their serving precision.
# Pin the exact ZDR endpoints for these models.
_MISTRAL = 'mistralai/mistral-5-flash'
_MISTRAL_LARGE_4 = 'mistralai/mistral-large-4-0'
_ERGO = 'amazon/ergo-1.0'
_KIMI_PRO = 'moonshotai/kimi-k3.1-pro'
_KIMI_FLASH = 'moonshotai/kimi-k3.2-flash'
# Only exact, previously shipped policies may be restored by a paused Proof.
_PREVIOUS_ROUTES = {
    MODEL: (('relace/fp4', 'inferact-vllm', 'cohere/fp8', 'morph/fp8'), ('fp4', 'unknown', 'fp8'), '0.10', '0.50', True),
    _KIMI_PRO: (('morph/fp8', 'deepinfra/bf16'), ('fp8', 'bf16'), '1.90', '9.50', False),
}
_FIRST_PARTY_PRECISION = ('unknown', 'fp8', 'fp16', 'bf16', 'fp32')
MODEL_CHOICES = {
    # ZDR endpoints screened 2026-12-15. Inferact does not publish its precision.
    MODEL: ModelChoice('DeepSeek V4.1 Flash 1214', MODEL,
                       ('relace/fp4', 'inferact-vllm', 'cohere/fp8'),
                       ('fp4', 'unknown', 'fp8'), '0.10', '0.50', automatic_routing=True,
                       origin='DeepSeek, China', note='Fast and inexpensive.'),
    # OpenRouter, 2026-12-17. Cap at the standard rates before the launch discount.
    _MISTRAL: ModelChoice('Mistral 5 Flash', _MISTRAL, ('mistral/zdr',), _FIRST_PARTY_PRECISION,
                          '0.21', '0.60', output_tokens=262_144, reasoning_efforts=('low', 'high', 'max'),
                          provider_sampling=True, origin='Mistral AI, France',
                          note='Always reasons. Choose Low, High or Max.'),
    _ERGO: ModelChoice('Amazon Ergo 1.0', _ERGO, ('amazon-bedrock/global', 'amazon-bedrock/us'),
                       _FIRST_PARTY_PRECISION, '1.10', '3.30', output_tokens=131_072, context_tokens=1_048_568,
                       image_support=False, reasoning_efforts=('low', 'high', 'max'), provider_sampling=True,
                       origin='Amazon, United States', note='Does not read images.'),
    # OpenRouter ZDR endpoints checked 2026-12-08. Pro uses native MXFP4 weights.
    # Fireworks reports no precision. Parameter support is filtered per request.
    _KIMI_PRO: ModelChoice('Kimi K3.1 Pro', _KIMI_PRO,
                           ('morph/fp8', 'deepinfra/bf16', 'fireworks', 'particle-ai/mxfp4', 'inference-net/mxfp4',
                            'wafer/mxfp4', 'primalabs/mxfp4', 'pareto-inference/mxfp4', 'modal/mxfp4',
                            'baseten/fp8', 'doubleword/mxfp4'),
                           ('fp8', 'bf16', 'mxfp4', 'unknown'), '2', '10', automatic_routing=True,
                           reasoning_efforts=('low', 'high', 'max'), quick_route_effort='low',
                           origin='Moonshot AI, China', note='Available through several providers.'),
    # OpenRouter, 2026-12-30. Modal is the only zero-retention endpoint for Flash.
    _KIMI_FLASH: ModelChoice('Kimi K3.2 Flash', _KIMI_FLASH, ('modal/mxfp4',), ('mxfp4',), '0.30', '1.20',
                             reasoning_efforts=('low', 'high', 'max'), quick_route_effort='low',
                             automatic_routing=True, provider_sampling=True, origin='Moonshot AI, China',
                             note='Lower cost per token than Pro. Served by Modal.'),
}


# Saved work keeps its original model ID, wire name, provider order and price caps.
SUPPORTED_MODELS = {
    **MODEL_CHOICES,
    LEGACY_MODEL: ModelChoice('DeepSeek V4.1 Flash 1017', 'deepseek/deepseek-v4.1-flash-1017',
                              ('cohere', 'deepinfra', 'crusoe', 'parasail', 'coreweave'), ('fp8',), '0.30', '1.20'),
    _MISTRAL_LARGE_4: ModelChoice('Mistral Large 4', _MISTRAL_LARGE_4, ('mistral/zdr',), _FIRST_PARTY_PRECISION,
                                  '0.70', '2.10', output_tokens=262_144, reasoning_efforts=('low', 'high')),
}


# Omit client sampling controls when the provider handles sampling.
_SAMPLING_FIELDS = ('temperature', 'top_p', 'seed', 'min_p', 'presence_penalty', 'frequency_penalty',
                    'repetition_penalty')


def model_choices():
    return [{'id': key, 'name': choice.name, 'image_support': choice.image_support,
             'reasoning_efforts': list(choice.reasoning_efforts), 'origin': choice.origin,
             'note': choice.note, 'caution': choice.caution}
            for key, choice in MODEL_CHOICES.items()]


_SLUG = re.compile(r'^[a-z0-9][a-z0-9._-]*(/[a-z0-9._-]+)*$')
_GENERATION_ID = re.compile(r'gen-(?:[0-9]{9,13}-)?[A-Za-z0-9]{6,64}')
# OpenRouter's wording of a refusal that is worth waiting out, matched inside its fields.
_ROUTER_BUSY = _BUSY + ('rate limited upstream', 'temporarily rate limited', 'retry shortly', 'provider returned error',
                        'no available model provider', 'overloaded')
# Transient OpenRouter failures. A specific error type takes precedence over a generic busy code.
# Other 4xx responses keep their own meaning (invalid request, authorization, credit).
_BUSY_CODES = {408, 429, 500, 502, 503, 504, 524, 529}
_BUSY_TYPES = {'rate_limit_exceeded', 'provider_overloaded', 'provider_unavailable', 'timeout', 'server'}
# A request no allowed provider can ever serve (routing rules, parameters): waiting does not help. Matched in the
# normalized signals (underscores and hyphens read as spaces).
_UNSERVABLE = ('no endpoints found', 'no allowed providers', 'data policy', 'require parameters', 'requires parameters',
               'routing requirements', 'guardrail')
_ROUTING_HINT = ('No allowed provider can serve this request: check the selected model’s endpoint and routing rules '
                 '(zero data retention, precision, price cap) and the key\'s guardrails.')


def _error_fields(value):
    """The numeric code, metadata.error_type and metadata.limit_source of an OpenRouter error body or stream error."""
    error = value.get('error') if isinstance(value, dict) and isinstance(value.get('error'), dict) else value
    if not isinstance(error, dict):
        return None, None, None
    code = error.get('code')
    try:
        code = int(code) if not isinstance(code, bool) else None
    except (TypeError, ValueError):
        code = None
    metadata = error.get('metadata') if isinstance(error.get('metadata'), dict) else {}
    kind, source = metadata.get('error_type'), metadata.get('limit_source')
    return code, kind if isinstance(kind, str) else None, source if isinstance(source, str) else None


def _provider_override(model):
    return os.environ.get('SH_OPENROUTER_PROVIDERS', '').strip() if model in (MODEL, LEGACY_MODEL) else ''


def routing(model=MODEL):
    """Build a fresh policy. The legacy environment override configures the DeepSeek route."""
    choice = SUPPORTED_MODELS.get(model)
    if choice is None:
        raise AgentError('This model has no configured OpenRouter route')
    raw = _provider_override(model)
    providers = [item.strip() for item in raw.split(',') if item.strip()] if raw else list(choice.providers)
    if not 1 <= len(providers) <= 16 or any(not _SLUG.match(item) for item in providers):
        raise AgentError('SH_OPENROUTER_PROVIDERS must list 1 to 16 OpenRouter provider slugs, such as deepinfra,cohere')
    return _provider_policy(providers, choice.quantizations, choice.input_price, choice.output_price,
                            automatic=choice.automatic_routing and not raw)


def _provider_policy(providers, quantizations, input_price, output_price, *, automatic=False):
    policy = {'only': list(providers), 'allow_fallbacks': True, 'require_parameters': True,
              'data_collection': 'deny', 'zdr': True, 'quantizations': list(quantizations),
              'max_price': {'prompt': input_price, 'completion': output_price}}
    # An explicit order disables OpenRouter's automatic selection even when fallbacks are allowed.
    if not automatic:
        policy['order'] = list(providers)
    return policy


class OpenRouter(DeepInfra):
    profile = 'openrouter'
    display = 'OpenRouter'
    origin_host = 'openrouter.ai'
    api_path = '/api/v1'
    host_paths = ('', '/api/v1')
    routes = ('/api/v1/models', '/api/v1/chat/completions')
    public_routes = ('/api/v1/models',)
    tokenize_path = None
    key_file_env, key_env, loopback_env = 'OPENROUTER_API_KEY_FILE', 'OPENROUTER_API_KEY', 'OPENROUTER_ALLOW_LOOPBACK'
    default_model = MODEL
    model_ids = {key: choice.wire_id for key, choice in SUPPORTED_MODELS.items()}
    tolerate_repeated_finish = True

    @staticmethod
    def model_capacity(model):
        choice = SUPPORTED_MODELS.get(model)
        if choice is None:
            raise AgentError('This model has no configured OpenRouter route')
        return choice.context_tokens, choice.output_tokens

    routing_for = staticmethod(routing)

    @staticmethod
    def previous_routing_for(model):
        previous = _PREVIOUS_ROUTES.get(model)
        if previous and not _provider_override(model):
            providers, quantizations, input_price, output_price, automatic = previous
            return _provider_policy(providers, quantizations, input_price, output_price, automatic=automatic)

    def always_reasons(self, model):
        choice = SUPPORTED_MODELS.get(model)
        return choice is not None and 'none' not in choice.reasoning_efforts

    def quick_route_effort(self, model):
        choice = SUPPORTED_MODELS.get(model)
        return choice.quick_route_effort if choice else None

    def wire_output_cap(self, payload, cap):
        """The cap _payload sends for this call (call_policy.wire_output_cap)."""
        return self._payload({**payload, 'options': {**payload['options'], 'num_predict': cap}}, include_images=False)['max_tokens']

    def _read_service_tier(self):
        # OpenRouter is always sent the standard tier ('default'); SH_DEEPINFRA_SERVICE_TIER is DeepInfra's.
        return 'standard'

    def _generation_observer(self, data, trace):
        # Compare the response's provider name to this request's eligible providers.
        # "only" can contain a provider/endpoint slug while the stream names just the provider.
        providers = {name.partition('/')[0] for name in data.get('provider', {}).get('only', ())}
        allowed = {re.sub(r'[-._ ]', '', name): name for name in providers}
        generation_id = provider = None

        def observe(chunk):
            nonlocal generation_id, provider
            if chunk is not None:
                value = chunk.get('id')
                if generation_id is None and isinstance(value, str) and _GENERATION_ID.fullmatch(value):
                    generation_id = value
                value = chunk.get('provider')
                if provider is None and isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9._ -]{1,80}', value):
                    provider = allowed.get(re.sub(r'[-._ ]', '', value.lower()))
                if trace is not None:
                    trace.generation_id, trace.provider = generation_id, provider
                if generation_id is None or provider is None:
                    return None
            # The GUI service sends stderr to its journal. Record the receipt as soon as both
            # fields arrive, or at close with whatever OpenRouter actually reported.
            try:
                if sys.stderr is not None:
                    sys.stderr.write(f'OpenRouter generation id={generation_id or "unknown"} provider={provider or "unknown"}\n')
                    sys.stderr.flush()
            except (OSError, ValueError):
                pass  # Diagnostics must never interrupt generation or settlement.
            return {'service': 'openrouter', 'id': generation_id, 'provider': provider}

        return observe

    def _payload(self, payload, *, include_images=True):
        data = super()._payload(payload, include_images=include_images)
        data.pop('stream_options', None)  # deprecated on OpenRouter; usage is requested below
        data['usage'] = {'include': True}
        data['service_tier'] = 'default'
        choice = SUPPORTED_MODELS[payload['model']]
        data['provider'] = (self.previous_routing_for(payload['model']) if payload.get('_sh_previous_routing')
                            else self.routing_for(payload['model']))
        if not data['provider']:
            raise AgentError('This model has no previous OpenRouter route')
        effort = data['reasoning_effort']
        data['max_tokens'] = min(data['max_tokens'], choice.output_tokens)
        needs_reasoning_room = effort == 'none' and 'none' not in choice.reasoning_efforts
        if effort not in choice.reasoning_efforts:
            effort = choice.reasoning_efforts[0] if effort == 'none' else choice.reasoning_efforts[-1]
        data['reasoning_effort'] = effort
        if choice.provider_sampling:
            # Bedrock rejects sampling fields at routing time. Mistral 5 Flash
            # controls top_p through reasoning effort and rejects our default.
            for field in _SAMPLING_FIELDS:
                data.pop(field, None)
            data['reasoning'] = {'effort': data.pop('reasoning_effort')}
        if deferred := deferred_providers(payload):
            # Keep every original filter. Untried providers come first in
            # configured order, then fallbacks with the latest failure last.
            allowed = data['provider']['only']
            if any(slug.partition('/')[0] in deferred for slug in allowed):
                data['provider']['order'] = sorted(allowed, key=lambda slug: deferred.get(slug.partition('/')[0], 0))
        # Match measured prefixes against the final reasoning format and provider policy.
        if needs_reasoning_room:
            # The caller sized its cap for an answer without reasoning. This model cannot turn reasoning off:
            # it reasons at its lowest level inside the same cap, so the call is a reasoning call and gets the
            # cap of one, the model's own, as far as the context holds it beside this prompt. No smaller figure
            # is right for every call: measured 2026-12-02 on Mistral Large 4, Amazon Ergo and Kimi K3.1 Pro
            # (72 short calls), this reasoning took the same 35 to 3,243 tokens whether the cap was 4,096 or
            # 65,536, and cut the answer in half of the calls at 1,024. The guards of every reasoning call
            # apply: repetition, stalls, time and the job's allowance.
            data['max_tokens'] = self._reasoning_room(payload, data, choice.context_tokens, choice.output_tokens)
        if '_sh_output_limit' in payload:
            data['max_tokens'] = min(data['max_tokens'], payload['_sh_output_limit'])
        data['plugins'] = [{'id': 'context-compression', 'enabled': False}]
        return data

    def models(self):
        """The served model names: OpenRouter catalog, including the legacy Square Harness name for DeepSeek."""
        served = super().models()
        return [name for name, wire in self.model_ids.items() if name != wire and wire in served] + served

    def _typed_failure(self, kind):
        # A known permanent cause overrides a busy status. An unfamiliar type cannot erase that status.
        category, hint = _generation_failure({'type': kind}, self.display)
        if category in {'quota', 'auth', 'invalid_request', 'context_overflow'}:
            return category, hint
        return 'unknown', 'OpenRouter reported an unrecognized error.'

    def _request_error(self, value):
        # A router may wrap the upstream error as JSON in metadata.raw. Never retain or display it.
        error = value.get('error', value) if isinstance(value, dict) else None
        metadata = error.get('metadata') if isinstance(error, dict) else None
        if not isinstance(metadata, dict):
            return super()._request_error(value)
        if problem := super()._request_error(metadata) or super()._request_error(value):
            return problem
        raw = metadata.get('raw')
        if isinstance(raw, str):
            try:
                raw = json.loads(raw)
            except (ValueError, RecursionError):
                return None
        return super()._request_error(raw)

    def _refusal(self, exc, deadline):
        code = exc.code
        if code in {400, 401, 405, 422}:
            return super()._refusal(exc, deadline)
        value = _read_error_body(exc, deadline)
        _, kind, source = _error_fields(value)
        signals = _provider_signals(value)
        if code in {403, 404}:
            if _mentions(signals, _UNSERVABLE):
                return 'invalid_request', _ROUTING_HINT, False
            if _credit_limit(value):
                return 'quota', 'Check the OpenRouter credit balance and the key\'s credit limit.', False
            return 'fatal', HINTS[code], False
        if code == 402:
            # Only the temporary hold for concurrent requests comes with a retry instruction.
            # The transport validates the delay and checks it against the original deadline.
            if source == 'openrouter_in_flight_budget':
                instructed = bool(exc.headers and exc.headers.get('Retry-After'))
                return 'rate_limit', 'The in-flight spending budget is full. Wait for running calls to finish.', instructed
            return 'fatal', 'Check the OpenRouter credit balance and the key\'s credit limit.', False
        if code == 503 and _mentions(signals, _UNSERVABLE):
            return 'invalid_request', _ROUTING_HINT, False
        if code in _BUSY_CODES and kind and kind not in _BUSY_TYPES:
            # A definitive refusal costs no tokens, including when a gateway masks its cause.
            category, hint = self._typed_failure(kind)
            if category != 'unknown':
                return category, hint, False
        if code == 429:
            return _rate_limit(value)
        if code in _BUSY_CODES:
            return 'unavailable', None, True
        return 'fatal', 'The provider request failed; check its service status.', False

    def _stream_error(self, detail):
        # After the 200, OpenRouter sends an upstream failure as an error chunk (once every fallback has failed).
        code, kind, _ = _error_fields(detail)
        signals = _provider_signals(detail)
        if _mentions(signals, _UNSERVABLE):
            return 'invalid_request', _ROUTING_HINT
        if _credit_limit(detail):
            return 'quota', 'OpenRouter reported a credit or spending limit during generation.'
        if code in (400, 422, None) and (problem := self._request_error(detail)):
            return problem
        if code is not None and 400 <= code < 500 and code not in _BUSY_CODES:
            return _generation_failure({'code': code}, self.display)
        if kind and kind not in _BUSY_TYPES:
            category, hint = self._typed_failure(kind)
            if category != 'unknown' or code not in _BUSY_CODES:
                return category, hint
        busy = (code in _BUSY_CODES or kind in _BUSY_TYPES
                or ((code is None or code >= 500) and _mentions(signals, _ROUTER_BUSY)))
        if busy:
            return 'service_unavailable', 'OpenRouter reported that the provider is busy or failed before answering.'
        return _generation_failure(detail, self.display)
