# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""High workflow defaults and historical allowances for saved work.

The interface's forms use the same legacy table (frontend/src/effort.ts).
DS4 presets come from model_limits and are sent to the interface by the server.
"""
from ..literature import UNLIMITED_SOURCE
from ..model_limits import EFFORTS as DS4_EFFORTS, LEGACY_EFFORTS as DS4_LEGACY_EFFORTS, proof_limits, workflow_budget, HOSTED_DS4

# Token estimates remain for older integrations. New jobs have no cumulative
# token ceiling unless one was explicitly supplied at launch or in the form.
EFFORTS = {
    'low': dict(tries=1, minutes=1, tokens=30_000, input=120_000, requests=20, chars=15_000),
    'medium': dict(tries=3, minutes=15, tokens=60_000, input=240_000, requests=50, chars=30_000),
    'high': dict(tries=5, minutes=30, tokens=100_000, input=400_000, requests=80, chars=60_000),
}
LEGACY_EFFORTS = {
    'xhigh': dict(tries=7, minutes=60, tokens=150_000, input=600_000, requests=120, chars=100_000),
    'poincare': dict(tries=10, minutes=120, tokens=200_000, input=800_000, requests=160, chars=150_000),
}
LABELS = {'low': 'Low', 'medium': 'Medium', 'high': 'High', 'xhigh': 'Extra high', 'poincare': 'Poincaré'}
# Estimates weight allocations when a finite parent budget must be shared, and
# describe plans requiring approval. They never cap an ordinary delegation.
REVIEW_MODES = ('referee', 'detailed_review', 'typo_check')


def level(mode, name, args=None, *, saved=False):
    """Work estimates and depth. Only a configured limit constrains cumulative usage."""
    table = DS4_EFFORTS if getattr(args, 'api_profile', None) in HOSTED_DS4 else EFFORTS
    legacy = DS4_LEGACY_EFFORTS if table is DS4_EFFORTS else LEGACY_EFFORTS
    name = name if saved else 'high'
    value = dict(table.get(name, legacy.get(name, table['medium'])))
    if mode in REVIEW_MODES:
        if table is DS4_EFFORTS:
            value['input'] *= 4
        else:
            value.update(tokens=2 * value['tokens'], input=2 * value['input'], minutes=2 * value['minutes'])
    if not saved:
        value['requests'] = getattr(args, 'research_requests', None)
        if value['requests'] is None:
            value['requests'] = UNLIMITED_SOURCE
        value['chars'] = getattr(args, 'research_chars', None) or UNLIMITED_SOURCE
        key = 'proof' if mode == 'prove' else 'research'
        if getattr(args, key + '_rounds_explicit', False):
            value['tries'] = getattr(args, key + '_rounds')
    return value


def limits(mode, level, args, *, saved=False):
    """Budget keyword arguments for Hub.start_route; answers in the conversation have none."""
    ds4 = getattr(args, 'api_profile', None) in HOSTED_DS4
    table = DS4_EFFORTS if ds4 else EFFORTS
    legacy = DS4_LEGACY_EFFORTS if ds4 else LEGACY_EFFORTS
    level = level if saved else 'high'
    effort = dict(table.get(level, legacy.get(level, table['high'])))
    key = 'proof' if mode == 'prove' else 'research'
    if not saved and getattr(args, key + '_rounds_explicit', False):
        effort['tries'] = getattr(args, key + '_rounds')
    def ceiling(name, value):
        configured = getattr(args, name, None)
        return min(value, configured) if configured is not None else value
    requests = ceiling('research_requests', effort['requests'] if saved else UNLIMITED_SOURCE)
    chars = ceiling('research_chars', effort['chars'] if saved else UNLIMITED_SOURCE)
    if mode == 'prove':
        if ds4:
            return proof_limits(level, args)
        return dict(rounds=effort['tries'], tokens=getattr(args, 'proof_tokens', None), seconds=args.proof_seconds,
                    solve_tokens=args.proof_solve_tokens, verify_tokens=args.proof_verify_tokens)
    if mode in ('writeup', 'summarize'):
        return workflow_budget(args)
    if mode == 'check':
        return dict(effort=level)
    if mode in (*REVIEW_MODES, 'literature', 'quick_review'):
        return dict(rounds=effort['tries'], **workflow_budget(args), requests=requests, chars=chars)
    return {}
