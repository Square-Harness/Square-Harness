# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Explicit DS4 deployment defaults; existing local-model limits stay unchanged.

Context capacity, per-call generation and cumulative workflow allowances are
separate settings. These are starting allowances, not measured optimal values.
Call allocation and each job's saved explicit limits still take precedence.
"""

import copy

PROFILE = 'ds4.1-flash-1017'
PROFILE_VERSION = 3
DEFAULT_TEMPERATURE = 1.0
MODEL_OUTPUT_TOKENS = 384_000
PROOF_CALL_SECONDS = 10_800

# These roles generate mathematical content. Compact control messages have separate limits.
OUTPUTS = dict.fromkeys((
    'assistant', 'assistant_final', 'assistant_recovery', 'review_check', 'review_confirm',
    'review_explain', 'review_recovery', 'review_direct', 'review_write', 'writeup',
    'research_plan', 'research_investigate', 'research_draft', 'research_review', 'research_revise',
), MODEL_OUTPUT_TOKENS)
OUTPUTS.update(review_metadata=16_384, router=4_096, writeup_min=32_768)
# Review calls that answer in JSON get a finite ceiling, three times the largest measured need: on DS4
# (November 2026) a proof check used at most 44k tokens of reasoning and answer. The ceiling never binds
# a real check; it ends a reasoning loop in minutes instead of hours (the whole ceiling is also reserved
# from the job's budget while the call runs).
OUTPUTS.update(review_check=131_072, review_confirm=131_072, review_scope=131_072, review_read=131_072,
               review_write=32_768)
INPUTS = {
    'brief_index': 24_000, 'brief_solver': 60_000,
    'source_overview': 224_000,
    'style_packet': 1_000_000, 'style_guidelines': 12_000,
    'recovery_note': 16_000,
    'router_context': 32_768,
}
DEFAULTS = {
    'ctx': 1_048_576, 'predict': MODEL_OUTPUT_TOKENS,
    'proof_solve_tokens': MODEL_OUTPUT_TOKENS, 'proof_verify_tokens': MODEL_OUTPUT_TOKENS,
    'proof_call_seconds': PROOF_CALL_SECONDS,
    'proof_tokens': 5_760_000, 'proof_seconds': 15 * PROOF_CALL_SECONDS,
    'research_tokens': 15 * MODEL_OUTPUT_TOKENS, 'research_input_tokens': 33_554_432,
    'research_seconds': 15 * PROOF_CALL_SECONDS,
    'assistant_tokens': 12_568_576, 'assistant_input_tokens': 33_554_432,
    'assistant_concurrency': 5,
}
EFFORTS = {
    'low': dict(tries=1, minutes=3 * PROOF_CALL_SECONDS // 60, tokens=3 * MODEL_OUTPUT_TOKENS, research_tokens=3 * MODEL_OUTPUT_TOKENS,
                input=1_048_576, requests=20, chars=60_000, solve_tokens=MODEL_OUTPUT_TOKENS, verify_tokens=MODEL_OUTPUT_TOKENS),
    'medium': dict(tries=3, minutes=9 * PROOF_CALL_SECONDS // 60, tokens=3_456_000, research_tokens=9 * MODEL_OUTPUT_TOKENS,
                   input=4_194_304, requests=50, chars=120_000,
                   solve_tokens=MODEL_OUTPUT_TOKENS, verify_tokens=MODEL_OUTPUT_TOKENS),
    'high': dict(tries=5, minutes=15 * PROOF_CALL_SECONDS // 60, tokens=5_760_000, research_tokens=15 * MODEL_OUTPUT_TOKENS,
                 input=8_388_608, requests=80, chars=240_000,
                 solve_tokens=MODEL_OUTPUT_TOKENS, verify_tokens=MODEL_OUTPUT_TOKENS),
}
# Paused workers retain the allowances they started with.
LEGACY_EFFORTS = {
    'xhigh': dict(tries=7, minutes=120, tokens=8_064_000, research_tokens=1_048_576,
                  input=16_777_216, requests=120, chars=400_000,
                  solve_tokens=MODEL_OUTPUT_TOKENS, verify_tokens=MODEL_OUTPUT_TOKENS),
    'poincare': dict(tries=10, minutes=240, tokens=11_520_000, research_tokens=2_097_152,
                     input=33_554_432, requests=160, chars=600_000,
                     solve_tokens=MODEL_OUTPUT_TOKENS, verify_tokens=MODEL_OUTPUT_TOKENS),
}


def proof_limits(name, args):
    """Requested per-call ceilings and the cumulative working allowance.

    One solver pass may have one review-format retry, so its durable allowance
    covers a solve and two reviews. A repair is itself another solver pass.
    """
    effort = EFFORTS.get(name, LEGACY_EFFORTS.get(name, EFFORTS['high']))
    solve = min(args.proof_solve_tokens, effort['solve_tokens'])
    verify = min(args.proof_verify_tokens, effort['verify_tokens'])
    rounds = args.proof_rounds if getattr(args, 'proof_rounds_explicit', False) else effort['tries']
    tokens = rounds * (solve + 2 * verify)
    configured = getattr(args, 'proof_tokens', None)
    if configured is not None:
        tokens = min(tokens, configured)
    seconds = 3 * rounds * getattr(args, 'proof_call_seconds', PROOF_CALL_SECONDS)
    configured_seconds = getattr(args, 'proof_seconds', None)
    if configured_seconds is not None:
        seconds = min(seconds, configured_seconds)
    return dict(rounds=rounds, tokens=tokens, seconds=seconds,
                solve_tokens=solve, verify_tokens=verify,
                repair_tokens=min(solve, getattr(args, 'proof_repair_tokens', None) or solve))


def workflow_budget(name, args=None, *, output=None):
    """Cumulative inference allowance for a hosted worker at its selected effort.

    The allowance is a number of full calls. A model that generates less per call (``output``, or the
    launch settings scoped by ``for_model``) keeps that number of calls.
    """
    effort = EFFORTS.get(name, LEGACY_EFFORTS.get(name, EFFORTS['high']))
    output = output or getattr(args, 'model_output_tokens', MODEL_OUTPUT_TOKENS)
    tokens, seconds = effort['research_tokens'] * output // MODEL_OUTPUT_TOKENS, effort['minutes'] * 60
    configured = getattr(args, 'research_tokens', None)
    if configured is not None:
        tokens = min(tokens, configured)
    if getattr(args, 'research_seconds', None) is not None:
        seconds = min(seconds, args.research_seconds)
    return dict(tokens=tokens, seconds=seconds)


def effort_presets(args):
    """Server-provided presets, keeping non-Proof budgets and times separate."""
    from .literature import UNLIMITED_SOURCE
    proof = proof_limits('high', args)
    work = workflow_budget('high', args)
    requests = getattr(args, 'research_requests', None)
    return {'high': {**EFFORTS['high'], 'research_tokens': work['tokens'], 'minutes': work['seconds'] / 60,
                     'tokens': proof['tokens'], 'solve_tokens': proof['solve_tokens'], 'verify_tokens': proof['verify_tokens'],
                     'requests': UNLIMITED_SOURCE if requests is None else requests,
                     'chars': getattr(args, 'research_chars', None) or UNLIMITED_SOURCE,
                     'repair_tokens': proof['repair_tokens'], 'proof_seconds': proof['seconds'],
                     'proof_call_seconds': getattr(args, 'proof_call_seconds', PROOF_CALL_SECONDS)}}


# The hosted API profiles that serve DS4.1 Flash with the robust transport (mathagent.deepinfra.DeepInfra and its
# subclasses): every DS4 limit, preset and hosted behaviour keys on this set, never on one provider's name.
HOSTED_DS4 = frozenset({'deepinfra', 'openrouter'})


class ProviderChanged(ValueError):
    """A saved job resumed with another model provider or endpoint. Its data is never sent elsewhere implicitly:
    the resume is refused, and the job stays resumable once the original provider is selected again."""


def hosted_profile(profile):
    """Whether an --api-profile name is a hosted DS4 profile."""
    return profile in HOSTED_DS4


def ds4_args(args):
    """Whether the launch arguments select a hosted DS4 profile."""
    return getattr(args, 'api_profile', None) in HOSTED_DS4


def is_ds4(subject):
    client = getattr(subject, 'client', subject)
    return getattr(client, 'profile', 'default') in HOSTED_DS4


def model_capacity(subject):
    """Context and output tokens of one call to the model that ``subject`` (an agent or a client) uses.

    A client that serves several models reports each one's capacity (``model_capacity``). Every other
    hosted subject has DS4's.
    """
    client = getattr(subject, 'client', subject)
    model, capacity = getattr(subject, 'model', None), getattr(client, 'model_capacity', None)
    if callable(capacity) and isinstance(model, str):
        return capacity(model)
    return DEFAULTS['ctx'], MODEL_OUTPUT_TOKENS


# Launch settings that are one call's output, and those that are a number of such calls.
_PER_CALL = ('predict', 'proof_solve_tokens', 'proof_verify_tokens', 'proof_repair_tokens')
_CUMULATIVE = ('proof_tokens', 'research_tokens', 'assistant_tokens')


def _within_context(predict, ctx):
    """An ordinary call's output leaves room in the context for a minimal prompt."""
    return min(predict, ctx - 1025)


def for_model(args, context, output):
    """The hosted launch settings as they apply to a model with this context and output per call.

    The DS4 defaults are multiples of DS4's output per call. A model that generates less per call gets
    the same number of calls: a per-call ceiling is capped at its output, a cumulative output allowance
    keeps its ratio to it. A model with DS4's capacity or more gets ``args`` itself, unchanged.
    """
    if not ds4_args(args) or (output >= MODEL_OUTPUT_TOKENS and context >= args.ctx):
        return args
    scoped = copy.copy(args)
    scoped.model_output_tokens = output = min(output, MODEL_OUTPUT_TOKENS)
    scoped.ctx = min(args.ctx, context)
    for name in _PER_CALL:
        if getattr(args, name, None) is not None:
            setattr(scoped, name, min(getattr(args, name), output))
    scoped.predict = _within_context(scoped.predict, scoped.ctx)
    for name in _CUMULATIVE:
        if getattr(args, name, None) is not None:
            setattr(scoped, name, getattr(args, name) * output // MODEL_OUTPUT_TOKENS)
    return scoped


def substantive_output(subject, fallback):
    return model_capacity(subject)[1] if is_ds4(subject) else fallback


def output_limit(subject, name, fallback):
    return min(OUTPUTS.get(name, fallback), model_capacity(subject)[1]) if is_ds4(subject) else fallback


def input_limit(subject, name, fallback):
    return INPUTS.get(name, fallback) if is_ds4(subject) else fallback


def apply_defaults(args, arguments):
    """Apply only to flags the user omitted; manual allowances are authoritative."""
    if not ds4_args(args):
        return
    explicit = {value.split('=', 1)[0] for value in arguments if value.startswith('--')}
    for name, value in DEFAULTS.items():
        if '--' + name.replace('_', '-') not in explicit:
            setattr(args, name, value)
    if '--predict' not in explicit:
        args.predict = _within_context(args.predict, args.ctx)
    if '--request-timeout' not in explicit:
        args.request_timeout = args.proof_call_seconds
    # Both entry points derive their cumulative ceiling from the actual pass count.
    rounds = args.proof_rounds
    if '--proof-tokens' not in explicit:
        args.proof_tokens = rounds * (args.proof_solve_tokens + 2 * args.proof_verify_tokens)
    if '--proof-seconds' not in explicit:
        args.proof_seconds = 3 * rounds * args.proof_call_seconds
