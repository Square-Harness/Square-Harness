# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What a worker sees of the conversation that delegated it.

A request's log is written once, in the conversation: its ``history`` never changes and its ``messages`` only grow. The
saved context of a worker holds a position in that log (``seen``), never a copy. ``resolve`` reads it when it is used.

A Proof, and every worker that can open a record, get those they may read by the same rule (``fit``). The dialogue is
given exactly while it all takes at most a quarter of the window, by the estimate that admits a call. The work between
two replies (tool results and calls) has a smaller share, ``START_CHARS``. Beyond that, the longest results, then the
longest replies, become pointers to their exact text, opened with a tool the role already has. The user's own words are
never replaced. Nothing is summarized. What a task names, or uses the result of, is given apart from this.
"""
import hashlib
import json

from .call_policy import text_token_estimate
from .jsonutil import loads

FOLDER = '.conversation/'  # Never on disk: a workspace refuses hidden paths, except these saved in memory.
POINTERS = ('Entries that hold a pointer were too long to repeat here. Their exact text is saved. Open those you rely '
            'on, for example for a definition or a hypothesis. If you cannot, say what is missing.')

# The share of earlier tool results and calls in what a role starts with: each of its calls sends them again, and the rest
# is one call away. It also bounds the saved results that the index selects for a proof (briefs.for_worker). In live long
# sessions (2026-12-24), 200,000 tokens of earlier pages changed no answer, and 100,000 still held the decisive page as a
# pointer, which the solver opened. This holds the pointers to some fifty results.
START_CHARS = 30_000

# What these return was found by a public search. A reader can open the user's own file, or a page shared by a secret link.
PUBLIC_SEARCHES = frozenset({'search_papers', 'search_web', 'lookup_identifier', 'lookup_identifiers'})
WITHHELD = "The Assistant's replies and its workers' results are not given to an independent reviewer."


def _size(value):
    """What the records add to a call: they are sent as JSON inside a message, itself sent as JSON."""
    return text_token_estimate(json.dumps(json.dumps(value, ensure_ascii=False), ensure_ascii=False))


def start_tokens():
    return text_token_estimate(' ' * START_CHARS)


def without_notes(messages, only=None):
    """A worker's view of the conversation, without the Assistant's exchanges about its notes. `only`: the calls
    to leave out, by ID, instead of all (a turn whose notes were switched off: what it did with them before).

    The notes describe the user beyond this conversation: a worker has no use for the list of them or for a
    note being written, and its saved requests go into feedback reports as plain text, where nothing removes
    them (found by hand: a reference check's request held the notes of the user). A file the user wrote and
    the Assistant read with the same tool (another project's notebook) stays: work delegated from it needs it.
    The decision is taken on the call: one whose result is not in `messages` (a note written in the same message
    as the delegation) is dropped."""
    kept_ids = set()
    for message in messages:
        if message.get('role') == 'tool' and message.get('tool_name') == 'memory':
            try:
                result = loads(message.get('content', ''))
            except (TypeError, ValueError):
                result = None
            if isinstance(result, dict) and 'written_by' in result:
                kept_ids.add(message.get('tool_call_id'))
    kept = []
    for message in messages:
        if (message.get('role') == 'tool' and message.get('tool_name') == 'memory' and message.get('tool_call_id') not in kept_ids
                and (only is None or message.get('tool_call_id') in only)):
            continue
        calls = message.get('tool_calls')
        dropped = [call for call in calls or () if (call.get('function') or {}).get('name') == 'memory'
                   and call.get('id') not in kept_ids and (only is None or call.get('id') in only)]
        if dropped:
            calls = [call for call in calls if call not in dropped]
            if not calls and not (message.get('content') or '').strip():
                continue
            message = {key: value for key, value in message.items() if key != 'tool_calls'}
            if calls:
                message['tool_calls'] = calls
        kept.append(message)
    return kept


# -- one log, many positions ---------------------------------------------------------------------------------------

def asked(history, chars=200):
    """What each earlier tool result answers: the arguments of its call, by the index of the result. The index of the
    archive and the planning step name a page, a file or a computation by them."""
    calls, found = {}, {}
    for index, message in enumerate(history or ()):
        for call in message.get('tool_calls') or ():
            calls[call.get('id')] = (call.get('function') or {}).get('arguments')
        if message.get('role') == 'tool' and (given := calls.get(message.get('tool_call_id'))):
            text = given if isinstance(given, str) else json.dumps(given, ensure_ascii=False)
            found[index] = text if len(text) <= chars else f'{text[:chars]}… (+{len(text) - chars} characters)'
    return found


def _turn(state):
    """The messages of the current request: `messages` can start with a view of the earlier history."""
    return (state.get('messages') or [])[state.get('history_prefix_count', 0):]


def position(state):
    """Where the log stands for a worker delegated by its last message, which is left out."""
    return len(_turn(state)) - 1


def resolve(state, context):
    """The saved context of a worker with the conversation it refers to. Any other context is returned as it is."""
    if 'seen' not in context:
        return context
    turn = _turn(state)[:context['seen']]
    if len(turn) != context['seen']:
        raise ValueError('The conversation this worker started from is no longer saved with its request.')
    return {**{key: value for key, value in context.items() if key != 'seen'}, 'history': without_notes(state['history']),
            'messages': without_notes(turn), 'messages_scope': 'current_turn'}


def place(state, context):
    """The context with a position in place of the copy an earlier version saved, when both say exactly the same."""
    history, messages = context.get('history'), context.get('messages')
    if ('seen' in context or context.get('messages_scope') != 'current_turn' or not (history or messages)
            or history != without_notes(state.get('history') or [])):
        return context
    turn = _turn(state)
    for seen in range(len(messages), len(turn) + 1):
        found = without_notes(turn[:seen])
        if found == messages:
            return {**{k: v for k, v in context.items() if k not in ('history', 'messages', 'messages_scope')}, 'seen': seen}
        if len(found) > len(messages):
            break
    return context


# -- the exact records a role may read -----------------------------------------------------------------------------

def readable(record):
    """Text whose lines can be read and searched: a worker's answer keeps its own lines, with its saved status first."""
    text = record.get('content', '')
    if record.get('role') == 'tool':
        try:
            value = loads(text)
            result = value.get('result') if isinstance(value, dict) else None
            if isinstance(result, dict) and isinstance(result.get('answer'), str):
                metadata = {key: value[key] for key in ('run', 'job_id', 'mode') if key in value}
                metadata['status'] = result.get('status')
                for key in ('error', 'warnings', 'needs', 'document'):
                    if result.get(key):
                        metadata[key] = result[key]
                measurements = result.get('recorded_measurements')
                return (json.dumps(metadata, ensure_ascii=False) + '\n' + result['answer']
                        + ('\n\nRECORDED MEASUREMENTS:\n' + measurements if isinstance(measurements, str) else ''))
        except (ValueError, TypeError):
            pass
    return text


def _exact(record, part):
    """The saved text behind a pointer. Nothing of the record is left out: what `readable` omits comes last."""
    if part != 'content':
        return json.dumps(record[part], ensure_ascii=False, indent=1)
    text = readable(record)
    if text == record['content']:
        return text
    value = loads(record['content'])
    value['result'] = {k: v for k, v in value['result'].items() if k not in ('answer', 'recorded_measurements')
                       or not isinstance(v, str)}
    return text + '\n\nALL OTHER FIELDS OF THIS RECORD:\n' + json.dumps(value, ensure_ascii=False)


def with_proofs(context, saved=None, tool=None, name='{}'):
    """(the context, {name: whole record}) for its Proofs that returned no accepted text (proof_record).

    Each of those results names its record by the tool this role opens it with. ``saved`` reads one by its job; a role
    without it is told of none. An independent reviewer reads none of these results (``independent``, briefs.proof_reference)."""
    context, archive = dict(context), {}

    def pointed(message):
        # Only a delegation's own receipt names a Proof of this conversation. Any other text could name any job.
        if message.get('role') != 'tool' or message.get('tool_name') not in ('delegate', 'read_result'):
            return message
        try:
            value = loads(message.get('content') or '')
            result, job = value['result'], value['job_id']
            if 'record' not in result or not isinstance(job, str):
                return message
        except (ValueError, TypeError, KeyError, AttributeError):
            return message
        result = {k: v for k, v in result.items() if k != 'record'}
        if saved is not None:
            key = name.format('proof-' + job)
            try:
                archive[key] = archive.get(key) or saved(job)
            except (OSError, ValueError):
                archive[key] = ''  # deleted since: its receipt remains
            if archive[key]:
                result['record'] = {tool: key, 'characters': len(archive[key])}
            else:
                del archive[key]
        return {**message, 'content': json.dumps({**value, 'result': result}, ensure_ascii=False)}
    for group in ('history', 'messages'):
        if isinstance(context.get(group), list):
            context[group] = [pointed(message) for message in context[group]]
    return context, archive


def _bodies(context):
    """(group, number, record, field) of each result, reply and call. `history` can be the start of `messages`."""
    for group in ('history', 'messages'):
        if isinstance(context.get(group), list):
            for number, record in enumerate(context[group], 1):
                if isinstance(record, dict) and record.get('role') in ('assistant', 'tool'):
                    for part in ('content', 'tool_calls'):
                        if record.get(part) and (part != 'content' or isinstance(record[part], str)):
                            yield group, number, record, part


def _name(group, number, part='content'):
    return f'{group}-{number}' + ('' if part == 'content' else '-calls')


def records(context, name='{}'):
    """Every result, reply and call of the context, under the name `fit` gives it. Calls alone are nothing to read."""
    bodies = list(_bodies(context))
    if all(part == 'tool_calls' for *_, part in bodies):
        return {}
    return {name.format(_name(group, number, part)): _exact(record, part) for group, number, record, part in bodies}


def public(context, name='{}'):
    """The names of the records that a public search received or returned. A worker's answer can quote a file."""
    def tools(record, part):
        if part == 'tool_calls':
            return {(call.get('function') or {}).get('name') for call in record[part]}
        return {record.get('tool_name')}
    return [name.format(_name(group, number, part)) for group, number, record, part in _bodies(context)
            if tools(record, part) <= PUBLIC_SEARCHES]


def evidence(context, name='{}'):
    """The names of the sources and computations that the Assistant opened, for a reviewer. A closed list: what a worker
    answered, or a record read again, can report an earlier attempt or its verdict, and stays with the solver."""
    from .orchestrator import NUMERICS_TOOLS, READ_ONLY_TOOLS, RECORD_TOOLS
    sources = (READ_ONLY_TOOLS | NUMERICS_TOOLS | PUBLIC_SEARCHES) - RECORD_TOOLS
    return [name.format(_name(group, number, part)) for group, number, record, part in _bodies(context)
            if part == 'content' and record.get('tool_name') in sources]


def independent(context):
    """What the reviewer of a document is told of its conversation: the user's words, and the sources and computations
    that were opened, each with what was asked for. Not what the Assistant or a worker said of the work: a review that
    starts from their opinion is not independent. Whatever else it needs comes in its assignment."""
    seen, view = set(evidence(context)), dict(context)
    for group in ('history', 'messages'):
        if isinstance(context.get(group), list):
            wanted = asked(context[group])
            view[group] = [
                {k: row[k] for k in ('role', 'tool_name', 'content', 'images') if k in row}
                | ({'asked': wanted[n]} if n in wanted else {})
                for n, row in enumerate(context[group])
                if isinstance(row, dict) and (row.get('role') == 'user' or _name(group, n + 1) in seen)]
    return view


def named(context, name='{}'):
    """The same records, each result with the name it can be opened by."""
    return {**context, **{group: [{'id': name.format(_name(group, number)), **row} if row.get('role') == 'tool' else row
                                  for number, row in enumerate(context[group], 1)]
                          for group in ('history', 'messages') if isinstance(context.get(group), list)}}


def text_of(record):
    """The text of a record as it reads: a saved JSON result escapes its line breaks."""
    def strings(value):
        if isinstance(value, str):
            yield value
        elif isinstance(value, (dict, list)):
            for item in value.values() if isinstance(value, dict) else value:
                yield from strings(item)
    try:
        return '\n'.join(strings(json.loads(record, strict=False)))
    except ValueError:
        return record


def compact_history(context):
    """Only older snapshots can include history in messages. In separate turns a repeat is a new message."""
    history, messages = context.get('history'), context.get('messages')
    if (context.get('messages_scope') != 'current_turn' and isinstance(history, list) and isinstance(messages, list)
            and history and messages[:len(history)] == history):
        context['history'] = {'same_as_messages_prefix': len(history)}


def dialogue(view):
    """The two parts of a fitted context as one list, counting a shared prefix once."""
    return view['messages'] if isinstance(view['history'], dict) else view['history'] + view['messages']


def _between(row):
    """Whether a record is work between two replies, not the dialogue."""
    return row.get('role') == 'tool' or row.get('role') == 'assistant' and not row.get('content')


def fit(context, room, tool, name='{}', start=None, *, asked_now=False):
    """(the context in at most ``room`` estimated tokens, {name: exact text of what became a pointer}).

    Only the user's messages can make it longer: they always stay whole. ``tool`` is the one that opens a pointer.
    ``start``: the tokens that the work between two replies may take of it. With ``asked_now``, only the work of earlier
    turns: what the Assistant read in this one, it read for this task."""
    def between(group, row):
        return _between(row) and not (asked_now and group == 'messages')

    start = room if start is None else min(start, room)
    context, archive = dict(context), {}
    compact_history(context)
    groups = [group for group in ('history', 'messages') if isinstance(context.get(group), list)]
    size = sum(_size(context[group]) for group in groups)
    work = sum(_size(row) for group in groups for row in context[group] if between(group, row))
    if size <= room and work <= start:
        return context, archive

    def pointer(key, text):
        archive[name.format(key)] = text
        return {tool: name.format(key), 'characters': len(text), 'begins': ' '.join(text[:400].split())[:120]}

    bodies = sorted(_bodies(context), key=lambda b: (b[2]['role'] != 'tool', -len(b[2][b[3]]) if b[3] == 'content'
                                                     else -_size(b[2][b[3]])))
    for group in groups:
        # The Assistant's hidden reasoning is no evidence.
        context[group] = [{k: v for k, v in row.items() if k != 'thinking'} for row in context[group]]
    size = sum(_size(context[group]) for group in groups)
    work = sum(_size(row) for group in groups for row in context[group] if between(group, row))
    for group, number, record, part in bodies:
        if size <= room and not (work > start and between(group, record)):
            continue
        marker = pointer(_name(group, number, part), _exact(record, part))
        saved = _size(record[part]) - _size(marker)
        if saved <= 0:
            del archive[marker[tool]]
            continue
        context[group][number - 1][part] = marker
        size, work = size - saved, work - saved * between(group, record)
    for group in groups:  # Many short records can still be too long together: the oldest are then read as one.
        rows, block = [], []

        def close():
            if block:
                rows.append({'role': 'tool', 'content': pointer(f'{group}-{block[0][0]}-to-{block[-1][0]}', '\n'.join(
                    json.dumps(row, ensure_ascii=False) for _, row in block))})
                block.clear()
        for number, row in enumerate(context[group], 1):
            if size > room and row.get('role') in ('assistant', 'tool') or work > start and between(group, row):
                saved = _size(row) - (0 if block else 160)  # about the cost of the pointer that opens a block
                size, work = size - saved, work - saved * between(group, row)
                block.append((number, row))
            else:
                close()
                rows.append(row)
        close()
        context[group] = rows
    return context, archive
