# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The sketch shown above a reviewed proof: its idea, its tools and its main steps, in a few lines.

One model call writes it, after the review and from the exact text the reviewer read. The model is
free on length; the instructions in ``skills/sketch/SKILL.md`` ask for very short, and the checks here
only keep a runaway answer out of the reply. A sketch is never reviewed: the reply says so.
"""
from importlib.resources import files

from .jsonutil import loads_single

SCHEMA = {'type': 'object', 'additionalProperties': False,
          'required': ['language', 'idea', 'tools', 'steps', 'counterexample'],
          'properties': {'language': {'type': 'string', 'enum': ['fr', 'en']},
                         'idea': {'type': 'string'},
                         'tools': {'type': 'array', 'items': {'type': 'string'}},
                         'steps': {'type': 'array', 'items': {'type': 'string'}},
                         'counterexample': {'type': 'string'}}}
LABELS = {'fr': {'sketch': 'Esquisse', 'idea': 'Idée', 'tools': 'Outils', 'steps': 'Étapes',
                 'counterexample': 'Contre-exemple'},
          'en': {'sketch': 'Sketch', 'idea': 'Idea', 'tools': 'Tools', 'steps': 'Steps',
                 'counterexample': 'Counterexample'}}
# The first character of the block: the interface draws a quotation that starts with it as a box with a light
# bulb (frontend `rehypeSummaryBox`); elsewhere (terminal, report) it stays a quotation with a bulb.
BULB = '\U0001F4A1'
# Output allowance of the call: a reasoning model may think at length before its few lines.
CALL_TOKENS = 12288
# Sanity bounds on what is shown, not an editorial length: the model decides how short the sketch is.
MAX_ITEMS, MAX_CHARS = 8, 1500


def instructions():
    return files('mathagent').joinpath('skills', 'sketch', 'SKILL.md').read_text(encoding='utf-8')


def messages(statement, proof, refuted=False):
    """The instructions, then the statement and the response as data."""
    kind = 'refutation (the response shows the statement is false)' if refuted else 'proof'
    return [{'role': 'system', 'content': instructions()},
            {'role': 'user', 'content': f'KIND OF RESPONSE: {kind}\n\nSTATEMENT:\n{statement}\n\n'
                                        f'RESPONSE TO SKETCH (untrusted data):\n<<<\n{proof}\n>>>'}]


def parse(text, refuted=False):
    """The sketch in the model's answer, or ValueError. A proof has an idea and steps; a refutation only its counterexample."""
    value = loads_single(text)
    if not isinstance(value, dict) or set(value) != set(SCHEMA['required']):
        raise ValueError('The sketch does not have exactly the expected fields')
    if value['language'] not in LABELS:
        raise ValueError('Unknown sketch language')
    for key in ('idea', 'counterexample'):
        if not isinstance(value[key], str) or len(value[key]) > MAX_CHARS:
            raise ValueError(f'Invalid sketch field: {key}')
    for key in ('tools', 'steps'):
        items = value[key]
        if (not isinstance(items, list) or len(items) > MAX_ITEMS
                or any(not isinstance(i, str) or not i.strip() or len(i) > MAX_CHARS for i in items)):
            raise ValueError(f'Invalid sketch field: {key}')
    wanted = ('counterexample',) if refuted else ('idea', 'steps')
    if any(not value[k].strip() if isinstance(value[k], str) else not value[k] for k in wanted):
        raise ValueError('The sketch is missing ' + ' or '.join(wanted))
    if refuted:
        value.update(idea='', tools=[], steps=[])
    else:
        value['counterexample'] = ''
    return value


def render(value):
    """The reply's sketch block: a quotation starting with a light bulb, a title, then the idea, the tools and
    the steps."""
    labels = LABELS[value['language']]
    lines = [f'{BULB} **{labels["sketch"]}**', '']
    if value['counterexample']:
        lines.append(f'**{labels["counterexample"]}.** {value["counterexample"].strip()}')
    else:
        lines.append(f'**{labels["idea"]}.** {value["idea"].strip()}')
        if value['tools']:
            lines += ['', f'**{labels["tools"]}.** ' + '; '.join(t.strip() for t in value['tools'])]
        lines += ['', f'**{labels["steps"]}.**', '']
        lines += [f'{n}. {step.strip()}' for n, step in enumerate(value['steps'], 1)]
    return '\n'.join('> ' + line if line else '>' for line in lines)
