# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Model-authored presentation only. No action, evidence or durable permission."""
import json
import re

NAMES = ('update_plan', 'present_plan', 'report_code_findings')
STATUS = ('pending', 'in_progress', 'completed')
SEVERITY = ('high', 'medium', 'low')


def tools(*, citations=True):
    from mathagent.tools import schema
    text = {'type': 'string', 'minLength': 1}

    def rows(fields, required):
        return {'type': 'array', 'items': {'type': 'object', 'properties': fields,
                'required': required, 'additionalProperties': False}}

    finding = {'severity': {'type': 'string', 'enum': list(SEVERITY)},
               'title': text, 'location': text, 'impact': text, 'correction': text}
    if citations:
        finding['citation'] = {**text, 'description': 'Copy a finding_id from inspect_repository or omit.'}
    # What the cards of the page can draw (Literal in Markdown.tsx).
    typeset = ' The card typesets formulas between dollar signs and code, paths and names between backticks.'

    return [
        schema('update_plan', 'Progress card for your own work. Replace the whole checklist as you '
               'work. At most one step in progress. This is your assessment, not evidence of execution.' + typeset,
               {'steps': rows({'step': text, 'status': {'type': 'string', 'enum': list(STATUS)}},
                              ['step', 'status'])}, ['steps']),
        schema('present_plan', 'Plan card. Give the user the actual proposed steps once ready for discussion. '
               'Use update_plan for your work process. Does not authorize changes.' + typeset,
               {'title': text, 'steps': {'type': 'array', 'items': text}, 'validation': text}, ['title', 'steps']),
        schema('report_code_findings', 'Display the Review card in Square for any subject, including prose. '
               'Include evidence in impact. '
               'Use an empty list for no findings.' + typeset,
               {'findings': rows(finding, ['severity', 'title', 'impact', 'correction'])}, ['findings']),
    ]


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and value.encode('utf-8', 'replace').decode() == value


def _fields(row, required, optional=()):
    if not (isinstance(row, dict) and set(required) <= row.keys() <= set(required).union(optional)
            and all(_text(v) for v in row.values())):
        raise ValueError('Provide nonempty text for ' + ', '.join(required) + ' and omit unused optional fields.')


def location(ref):
    label = f"{ref['path']}:{ref['first_line']}"
    if ref['last_line'] != ref['first_line']:
        label += f"–{ref['last_line']}"
    return label


def presentation(name, args, citations, finding_ids=None):
    def label(text):
        # Cards open no link. A copied plan must make sense without session-only handles.
        return re.sub(r'#square-source-[0-9a-f]{32}\b', lambda m: location(citations[m[0]])
                      if m[0] in citations else 'source unavailable', text)

    if name not in NAMES or not isinstance(args, dict):
        raise ValueError('Unknown presentation.')
    body = dict(args)
    key = 'findings' if name == 'report_code_findings' else 'steps'
    rows = body.pop(key, None)
    if not isinstance(rows, list) or not rows and key == 'steps':
        raise ValueError('Provide a list of ' + key + '. Plans require at least one step.')
    if name == 'present_plan':
        _fields(body, ['title'], ['validation'])
        if not all(map(_text, rows)):
            raise ValueError('Each proposed step must be a nonempty string.')
        body = {k: label(v) for k, v in body.items()}
        rows = [label(s) for s in rows]
    elif body:
        raise ValueError('Supply only ' + key + '.')
    elif name == 'update_plan':
        for row in rows:
            _fields(row, ['step', 'status'])
            if row['status'] not in STATUS:
                raise ValueError('Use pending, in_progress or completed.')
        if sum(row['status'] == 'in_progress' for row in rows) > 1:
            raise ValueError('Only one step can be in progress.')
        rows = [dict(row, step=label(row['step'])) for row in rows]
    else:
        findings = []
        for row in rows:
            _fields(row, ['severity', 'title', 'impact', 'correction'], ['location', 'citation'])
            if row['severity'] not in SEVERITY:
                raise ValueError('Use high, medium or low severity.')
            item = {k: label(v) if k != 'citation' else v for k, v in row.items()}
            # Only an exact, previously delivered passage can create a button.
            if 'citation' in row:
                # Short labels only resolve inside this turn. Persist the original passage token.
                token = (finding_ids or {}).get(row['citation'], row['citation'])
                ref = citations.get(token)
                if not ref:
                    raise ValueError('Use the short finding_id from this turn as citation or omit citation.')
                item['citation'] = token
                item['location'] = location(ref)
            findings.append(item)
        rows = findings
    return {'kind': name, key: rows, **body}


def visible_history(history):
    """Keep the checklist visible in each chain before image_history drops the chain IDs."""
    view = list(history)
    progress = set()
    for index in reversed(range(len(view))):
        item = view[index]
        chain = item.get('chain')
        card = item.get('code_event')
        if (item.get('role') == 'tool' and item.get('tool_name') == 'update_plan'
                and not item.get('discarded') and isinstance(chain, str) and chain
                and isinstance(card, dict) and card.get('kind') == 'update_plan'):
            if chain in progress:
                view[index] = {k: v for k, v in item.items() if k != 'code_event'}
            progress.add(chain)
    return view


def dialogue(history):
    """Project visible cards into prior answers, keeping native archive indices and receipts intact."""
    view = list(history)
    for index, item in enumerate(view):
        name, card = item.get('tool_name'), item.get('code_event')
        if (item.get('role') != 'tool' or item.get('discarded') or name not in NAMES
                or not isinstance(card, dict) or card.get('kind') != name):
            continue
        # Only the accepted display payload from ordinary history. Never recover
        # arguments, private transcripts or citation handles from an earlier turn.
        try:
            event = presentation(name, {k: v for k, v in card.items() if k != 'kind'}, {})
        except ValueError:
            continue
        if name == 'update_plan':
            lines = ['Assistant progress card'] + [f"[{s['status']}] {s['step']}" for s in event['steps']]
        elif name == 'present_plan':
            lines = ['Proposed plan card', event['title']] + [f'{n}. {s}' for n, s in enumerate(event['steps'], 1)]
            if 'validation' in event:
                lines.extend(['How to verify', event['validation']])
        else:
            lines = ['Review card' if event['findings'] else 'Review card (no findings reported)']
            # Match the order of the rows in the UI for references by number.
            for f in sorted(event['findings'], key=lambda row: SEVERITY.index(row['severity'])):
                lines.extend([f"[{f['severity']}] {f['title']}", f.get('location', ''), f['impact'], f['correction']])
        view[index] = {'role': 'assistant', 'content': '\n'.join(filter(None, lines))}
    return view


def _unique(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError('Ambiguous review fields.')
    return data


def fixed_review(assistant):
    """One response only. Preserve an ordinary text review if structured output was unavailable."""
    text = assistant['content'].strip()
    if text.startswith(('\x60\x60\x60json\n', '\x60\x60\x60\n')) and text.endswith('\x60\x60\x60'):
        text = text.split('\n', 1)[1][:-3]
    try:
        data = json.loads(text, object_pairs_hook=_unique)
        if not isinstance(data, dict) or set(data) != {'summary', 'findings'} or not _text(data['summary']):
            return
        event = presentation('report_code_findings', {'findings': data['findings']}, {})
    except (ValueError, RecursionError):
        return
    assistant.update(content=data['summary'], code_event={**event, 'independent': True})
