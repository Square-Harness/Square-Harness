# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""High workflow defaults and historical allowances for saved work.

The interface's forms use the same legacy table (frontend/src/effort.ts).
DS4 presets come from model_limits and are sent to the interface by the server.
"""
from ..literature import UNLIMITED_SOURCE
from ..litreview import breadth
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
# A review reads the whole paper in each call, many calls at once: some 50 calls of 80k input tokens for a
# 3,000-line paper at Medium, each reserving about three times that while it runs (no DS4 tokenizer: UTF-8 bytes).
# Four times the input allowance of other DS4 workers. ('detailed_review' is the former name of the review; a typo
# check reads the whole paper in each call too.) A review and a typo check run at one fixed level (router.FIXED_EFFORT).
REVIEW_MODES = ('referee', 'detailed_review', 'typo_check')
REVIEW_INPUT = 4


def level(mode, name, args=None, *, saved=False):
    """Legacy workload estimates; a review (which checks every proof) allows twice the working time on a local model and
    four times the input on DS4 (every call reads the whole paper); literature uses its own search and writing budget."""
    table = DS4_EFFORTS if getattr(args, 'api_profile', None) in HOSTED_DS4 else EFFORTS
    legacy = DS4_LEGACY_EFFORTS if table is DS4_EFFORTS else LEGACY_EFFORTS
    name = name if saved else 'high'
    value = dict(table.get(name, legacy.get(name, table['medium'])))
    if table is DS4_EFFORTS:
        if mode == 'prove':
            proof = proof_limits(name, args)
            value.update(tokens=proof['tokens'], minutes=proof['seconds'] / 60)
        else:
            work = workflow_budget(name, args)
            value.update(tokens=work['tokens'], minutes=work['seconds'] / 60)
    if mode == 'literature':
        review = breadth(value['tries'])
        value['requests'] = review['requests']
        if table is not DS4_EFFORTS:
            value['minutes'] = review['seconds'] / 60
        if getattr(args, 'research_seconds_explicit', False):
            value['minutes'] = min(value['minutes'], args.research_seconds / 60)
        cap = getattr(args, 'research_requests', None)
        if cap is not None:
            value['requests'] = min(cap, value['requests'])
    if mode in REVIEW_MODES:
        if table is DS4_EFFORTS:
            value.update(input=REVIEW_INPUT * value['input'])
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
        if getattr(args, key + '_seconds_explicit', False):
            value['minutes'] = min(value['minutes'], getattr(args, key + '_seconds') / 60)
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
    seconds = effort['minutes'] * 60
    def ceiling(name, value):
        configured = getattr(args, name, None)
        return min(value, configured) if configured is not None else value
    requests = ceiling('research_requests', effort['requests'] if saved else UNLIMITED_SOURCE)
    chars = ceiling('research_chars', effort['chars'] if saved else UNLIMITED_SOURCE)
    if mode == 'prove':
        if ds4:
            return proof_limits(level, args)
        if getattr(args, 'proof_seconds_explicit', False):
            seconds = ceiling('proof_seconds', seconds)
        return dict(rounds=effort['tries'], tokens=getattr(args, 'proof_tokens', None), seconds=seconds,
                    solve_tokens=args.proof_solve_tokens, verify_tokens=args.proof_verify_tokens)
    output = getattr(args, 'research_tokens', None)
    if ds4:
        work = workflow_budget(level, args)
        output, seconds = work['tokens'], work['seconds']
    elif getattr(args, 'research_seconds_explicit', False):
        seconds = ceiling('research_seconds', seconds)
    input_tokens = ceiling('research_input_tokens', effort['input']) if ds4 else getattr(args, 'research_input_tokens', None)
    if mode in ('writeup', 'summarize'):
        return dict(tokens=output, input_tokens=input_tokens, seconds=seconds)
    if mode == 'check':
        return dict(effort=level)
    if mode in REVIEW_MODES:
        # More checking time and input, without silently increasing an explicit token cap.
        if ds4:
            input_tokens = ceiling('research_input_tokens', REVIEW_INPUT * effort['input'])
        return dict(rounds=effort['tries'], tokens=output,
                    input_tokens=input_tokens, seconds=seconds if ds4 else (ceiling('research_seconds', 2 * seconds) if getattr(args, 'research_seconds_explicit', False) else 2 * seconds),
                    requests=requests, chars=chars)
    if mode == 'literature':
        review = breadth(effort['tries'])
        if not ds4:
            seconds = ceiling('research_seconds', review['seconds']) if getattr(args, 'research_seconds_explicit', False) else review['seconds']
        return dict(rounds=effort['tries'], tokens=output, input_tokens=input_tokens, seconds=seconds,
                    requests=requests, chars=chars)
    if mode == 'quick_review':  # Explain is an Explore worker: an answer in the conversation, no job budget
        return dict(rounds=effort['tries'], tokens=output,
                    input_tokens=input_tokens, seconds=seconds,
                    requests=requests, chars=chars)
    return {}
