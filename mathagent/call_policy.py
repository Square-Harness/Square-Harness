# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Shared physical request allocation, independent of cumulative cost limits.

Allocations never remove prompt material. A caller decides which exact source
units belong in a request and which bounded recovery is appropriate afterward.
"""
import copy
import json
from functools import wraps

from .agent import AgentError, MIN_CALL_OUTPUT


CONTEXT_MARGIN = 512
MIN_PROOF_REVIEW_TOKENS = 128
POLICY_VERSION = 1

REPETITION_RECOVERY = ('A previous generation repeated a passage and was discarded. Work from the supplied '
                       'evidence. If a check is settled, move to the next open point. When the evidence supports '
                       'a conclusion, or an essential point remains unresolved, return the requested result.')
CALL_RECOVERY = ('The previous reply to this step held a tool call whose arguments were not valid JSON. No call of that reply ran. '
                 'Send the calls again, each with its complete arguments.')


def prefer_different_upstream(payload, provider):
    """Recovery metadata for OpenRouter; never sent as part of the model's prompt."""
    if provider:
        payload['_sh_repeated_provider'] = provider


def retry_repeated_prompt(method):
    """Re-enter admission and journaling for a fresh worker call, discarding its unfinished response."""
    @wraps(method)
    def wrapped(self, role, *args, **options):
        from .backends import RepetitionLoop
        try:
            return method(self, role, *args, **options)
        except RepetitionLoop as exc:
            self.emit('notice', f'{exc} Retrying the saved step.')
            if exc.provider:
                options['repeated_provider'] = exc.provider
        # Research calls this argument instruction. The Review workers call it prompt.
        if args:
            prompt, *rest = args
            return method(self, role, prompt + '\n\n' + REPETITION_RECOVERY, *rest, **options)
        field = 'instruction' if 'instruction' in options else 'prompt'
        options[field] += '\n\n' + REPETITION_RECOVERY
        return method(self, role, **options)
    return wrapped


def fit_replay(client, payload, allocation):
    """Refit a private round after settling the failed attempt. Never shorten the prompt.
    The client still admits and reserves the replacement under lock when it is sent.
    """
    cap = allocation['output_tokens']
    remaining = int(min(cap, getattr(client, 'remaining_tokens', cap)))
    if (remaining < allocation['minimum_output_tokens']
            or allocation['input_tokens'] > getattr(client, 'remaining_input_tokens', float('inf'))):
        return False
    payload['options']['num_predict'] = allocation['output_tokens'] = remaining
    return True


def wire_output_cap(client, payload, cap=None):
    """The output cap the provider receives for this call.

    A caller sizes its cap for its answer. A transport may add to it the room for reasoning that the selected
    model cannot turn off. A meter compares a call's usage with this figure, never with the caller's own cap.
    """
    cap = payload['options']['num_predict'] if cap is None else cap
    resolve = getattr(client, 'wire_output_cap', None)
    return resolve(payload, cap) if callable(resolve) else cap


class CallContextError(AgentError):
    def __init__(self, message, details):
        super().__init__(message)
        self.details = details


def text_token_estimate(material):
    """About 3–4 characters/token for English and 2.5–3 for LaTeX. Other scripts vary."""
    ascii_chars = len(material.encode('ascii', 'ignore'))
    return -(-ascii_chars * 2 // 5) + len(material) - ascii_chars


def context_input(client, payload, reserved, output):
    """Keep the conservative charge separate from the fit of an uncounted prompt."""
    estimate = getattr(client, 'context_input_estimate', None)
    if callable(estimate) and reserved + output + CONTEXT_MARGIN > payload['options']['num_ctx']:
        return min(reserved, estimate(payload, reserved))
    return reserved


def count_input(client, payload):
    """Count the complete backend request, or conservatively bound its input.

Backend counters receive messages, tools, structured output and template options
as one payload. Backends determine how their response schema affects input.
"""
    if getattr(client, 'image_refs', None):
        from . import images
        if not images.supported(client, payload.get('model')):
            raise AgentError(images.UNSUPPORTED)
    counter = getattr(client, 'count_input_tokens', None)
    count = counter(payload) if callable(counter) else None
    if count is None:
        material = json.dumps({key: payload[key] for key in ('messages', 'tools', 'format') if key in payload},
                              ensure_ascii=False)
        count = text_token_estimate(material) + 256
        return count, 'conservative character estimate (2.5 per token)'
    if type(count) is not int or count < 0:
        raise AgentError('Invalid exact input token count')
    return count, getattr(client, 'input_token_count_method', 'server token count')


def allocate_call(client, payload, desired, minimum=MIN_CALL_OUTPUT, explicit_cap=None):
    """Return ``(fitted_payload, allocation)`` with a physical output allowance.

``desired`` is a phase's requested allowance, not ordinary-chat ``--predict``.
``minimum`` expresses a role's useful/required output floor. A cumulative cost
policy can supply its remaining allowance as ``explicit_cap``; no such limit is
implied when absent. The input is never mutated or clipped.
"""
    if type(desired) is not int or desired <= 0 or type(minimum) is not int or not 0 < minimum <= desired:
        raise ValueError('Call output allowances must be positive integers with minimum <= desired')
    if explicit_cap is not None and (type(explicit_cap) is not int or explicit_cap < 0):
        raise ValueError('An explicit call output cap must be a nonnegative integer or null')
    fitted = copy.deepcopy(payload)
    options = fitted.get('options')
    context = options.get('num_ctx') if isinstance(options, dict) else None
    if type(context) is not int or context <= 0:
        raise ValueError('A model call needs a positive physical context limit')
    capacity = getattr(client, 'model_capacity', None)
    model_context, model_output = capacity(fitted['model']) if capacity else (context, desired)
    options['num_predict'] = min(desired, model_output)
    # A floor is a share of what one call can produce: a role that needs its whole ceiling needs the
    # selected model's whole ceiling, and the remaining check is that it fits the context.
    minimum = min(minimum, model_output)
    # Tokenization discovers model capacity on some backends. The configured
    # request limit is not prompt material: leave it out only for this preflight
    # so a smaller discovered server limit can be reconciled before dispatch.
    preflight = copy.deepcopy(fitted)
    preflight['options'].pop('num_ctx', None)
    count, method = count_input(client, preflight)
    server_context = getattr(client, 'observed_context_tokens', None)
    if server_context is not None and (type(server_context) is not int or server_context <= 0):
        raise AgentError('Invalid observed model context capacity')
    configured_context = context
    if server_context is not None:
        context = min(context, server_context)
    context = min(context, model_context)
    options['num_ctx'] = context
    fitted_input = context_input(client, fitted, count, options['num_predict'])
    room = max(0, context - fitted_input - CONTEXT_MARGIN)
    cap = min(desired, model_output, room, explicit_cap if explicit_cap is not None else desired)
    allocation = {'policy_version': POLICY_VERSION, 'input_tokens': count, 'method': method,
                  'requested_output_tokens': desired, 'output_tokens': cap,
                  'minimum_output_tokens': minimum, 'context_tokens': context,
                  'configured_context_tokens': configured_context,
                  'server_context_tokens': server_context,
                  'context_source': 'configured' if server_context is None else 'server_and_configured',
                  'context_margin_tokens': CONTEXT_MARGIN,
                  'available_output_tokens': room, 'explicit_cap': explicit_cap}
    if fitted_input != count:
        allocation['context_input_estimate'] = fitted_input
        method = 'character estimate with framing and schema allowances'
    if cap < minimum:
        if explicit_cap is not None and explicit_cap < minimum:
            raise CallContextError(
                f'The explicit output allowance {explicit_cap} is below the required {minimum}. '
                'No hypotheses, sources or saved work were clipped.', allocation)
        raise CallContextError(
            f'The complete request needs {fitted_input} input tokens ({method}); context {context} '
            f'leaves {room} output tokens after framing, below the required {minimum}. '
            'No hypotheses, sources or saved work were clipped.', allocation)
    options['num_predict'] = cap
    if explicit_cap is not None and callable(getattr(client, 'wire_output_cap', None)):
        # Providers that must add reasoning room may enlarge the requested answer,
        # but the total wire request still has to fit the explicit spending limit.
        fitted['_sh_output_limit'] = min(explicit_cap, room, fitted.get('_sh_output_limit', model_output))
    return fitted, allocation


# Output tokens a cut-off stream may have generated beyond what reached its journal: events the
# provider sent but the journal had not yet synchronized (at most half a second of output), and
# tokens generated while the connection was closing.
INTERRUPTED_MARGIN = 1024


def streamed_characters(lines):
    """Characters of answer, reasoning and tool-call text in journal lines (a partial last line ends it)."""
    total = 0
    for line in lines:
        try:
            event = json.loads(line)
        except ValueError:
            break  # a killed writer can leave an incomplete last event
        message = event.get('message') if isinstance(event, dict) else None
        if not isinstance(message, dict):
            continue
        for field in ('content', 'thinking'):
            if isinstance(message.get(field), str):
                total += len(message[field])
        if message.get('tool_calls'):
            total += len(json.dumps(message['tool_calls'], ensure_ascii=False))
    return total


def interrupted_charge(reserved, characters):
    """Conservative output charge for a call cut off with no provider usage report.

    Like the hosted ledger's estimated settlement: every streamed character counts as a token (a token is
    at least one character, reasoning included, since every backend streams reasoning), plus
    ``INTERRUPTED_MARGIN``; never more than the call's reservation."""
    if type(reserved) is not int or reserved < 0:
        return reserved
    return min(reserved, max(0, int(characters)) + INTERRUPTED_MARGIN)
