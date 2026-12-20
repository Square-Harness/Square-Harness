# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The memory review, and the import of another assistant's memory.

The review. Once an Assistant conversation is idle after a turn, one background pass reads what was said since the last
review (a stretch) for what later conversations need and the turn did not save: a fact or a preference stated in
passing, which a turn busy with the mathematics often misses. It writes through the same tree a turn uses
(mathagent.memory.Memory, author 'review'), on the model and reasoning level the user chose for the stretch. The hub
runs one review at a time and cancels it as soon as the user writes in that conversation again: what it saved stays,
and the stretch is read again with the next one.

The import. The user pastes or uploads a memory file of another assistant (CLAUDE.md, AGENTS.md, a memory export).
Its credentials are removed, the model proposes notes from it, and nothing is saved until the user ticks them.
"""
from datetime import datetime
import hashlib
import json

from .. import memory
from ..assistant_budget import BudgetClient
from ..deepinfra import busy_patience, generation_stream
from ..orchestrator import RECORD_TOOLS
from ..tools import result_budget
from . import store

REVIEW_COMMANDS = ('view', 'create', 'str_replace')


class Unfinished(RuntimeError):
    """The review ran out of output before it answered: the hub keeps the stretch for the next review."""


def review_tool(scopes=('user', 'project')):
    """The review's memory tool. `scopes`: the note folders this conversation has; a conversation without a project
    is not offered /memories/project (a live review wrote there, was refused and spent its repair on it)."""
    string, integer = {'type': 'string'}, {'type': 'integer'}
    folders = ' or '.join(f'{memory.ROOT}/{scope}/notes/<name>.md' for scope in ('user', 'project') if scope in scopes)
    return {'type': 'function', 'function': {
        'name': 'memory',
        'description': 'Read and keep the Assistant\'s notes, as files under /memories. view reads a note or lists a '
                       f'folder. create writes a new note at {folders}, with a one-line description (up to {memory.NOTE_CHARS} characters, what the note '
                       'says), a type and its text. str_replace replaces one exact passage of a note (and its description, when given). '
                       'Every create and str_replace gives user_words: words copied exactly from one of the user\'s '
                       'messages of the stretch, which state what the note keeps.',
        'parameters': {'type': 'object', 'additionalProperties': False, 'required': ['command'], 'properties': {
            'command': {'type': 'string', 'enum': list(REVIEW_COMMANDS)},
            'path': string, 'description': {'type': 'string', 'maxLength': memory.NOTE_CHARS}, 'type': {'type': 'string', 'enum': list(memory.TYPES)},
            'text': string, 'old_str': string, 'new_str': string, 'user_words': string,
            'start_line': integer, 'end_line': integer, 'start_column': integer}}}}


def import_tool():
    string = {'type': 'string'}
    return {'type': 'function', 'function': {
        'name': 'propose_note',
        'description': 'Propose one note for the user to accept or decline: a one-line description (what it says), a '
                       'type (user: about the user; feedback: how they want to be helped; project: their work and '
                       'decisions; reference: where something is), its text, and source_words copied exactly from the file.',
        'parameters': {'type': 'object', 'additionalProperties': False,
                       'required': ['description', 'type', 'text', 'source_words'], 'properties': {
                           'description': {'type': 'string', 'maxLength': memory.NOTE_CHARS}, 'type': {'type': 'string', 'enum': list(memory.TYPES)},
                           'text': string, 'source_words': string}}}}


def _cut(text, chars):
    """`text` within `chars`: its start and its end, with what was left out counted between them."""
    if len(text) <= chars:
        return text
    head = max(0, chars * 2 // 3)
    tail = max(0, chars - head)
    return text[:head] + f'\n[… {len(text) - head - tail} characters left out …]\n' + (text[-tail:] if tail else '')


def _fair(lengths, room):
    """The largest length at which every text longer than it is cut so that all fit in `room` (water filling): a long
    pasted document is cut before a short message is."""
    if sum(lengths) <= room:
        return max(lengths, default=0)
    left, count = room, len(lengths)
    for length in sorted(lengths):
        if length * count > left:
            return max(0, left // count)
        left -= length
        count -= 1
    return max(lengths, default=0)


def _users(items):
    """The user's messages the review may keep something from: not those sent while notes were switched off."""
    return [item for item in items if item.get('role') == 'user' and not item.get('discarded')
            and isinstance(item.get('content'), str) and not item.get('notes_off')]


def reviewable(claim):
    """Whether a stretch holds a message of the user the review may keep something from."""
    return bool(_users(claim['items']))


def read_sources(items):
    """Whether the turns of a stretch read anything beyond the conversation: attached files, a worker, a tool that is
    not a record of the harness (as Orchestrator._read_sources decides for a turn)."""
    return any((item.get('role') == 'user' and (item.get('files') or item.get('attached_files')))
               or item.get('role') == 'route'
               or (item.get('role') == 'tool' and item.get('tool_name') not in RECORD_TOOLS)
               for item in items if not item.get('discarded'))


def _path(change):
    return f'{memory.ROOT}/{change["scope"]}/notes/{change.get("name", "")}'


def _seconds(stamp):
    """An ISO time of the transcript in seconds, or None."""
    try:
        return datetime.fromisoformat(stamp).timestamp()
    except (TypeError, ValueError):
        return None


def _changes(items, *, undone):
    """{path: (line, when it was undone in seconds or None)} of the notes changed in `items` (saved or updated), done
    or undone, without those deleted after."""
    lines = {}
    for item in items:
        change = item.get('memory') if item.get('role') == 'notice' and not item.get('notes_off') else None
        if not isinstance(change, dict) or change.get('scope') not in ('user', 'project'):
            continue
        if change.get('action') == 'deleted':
            lines.pop(_path(change), None)
        elif change.get('action') in ('saved', 'updated') and bool(change.get('undone')) is undone:
            lines[_path(change)] = (f'- {_path(change)} — {item.get("content", "")}', _seconds(change.get('undone_at')))
    return lines


def removed(claim):
    """{path: (line, when in seconds or None)} of what the user removed: the changes of this conversation they undid,
    and the notes deleted since the stretch began (claim['deleted'], from the hub), whoever deleted them at their
    request. A note erased since is listed by its path alone."""
    lines = _changes(claim.get('removed', ()), undone=True)
    for note in claim.get('deleted', ()):
        path = f'{memory.ROOT}/{note["scope"]}/notes/{note["name"]}'
        lines.setdefault(path, (f'- {path} — deleted' + (f': {note["description"]}' if note.get('description') else ''),
                                note.get('at')))
    return lines


def restrict_sources(claim, available):
    """An answer or card can quote a project read earlier in its chain. Keep the user's
    messages, but leave generated context out of the review if a source is now unavailable."""
    blocked = {key for key, sources in claim['sources'].items() if not available.issuperset(sources)}
    for group in ('items', 'earlier', 'removed'):
        for item in claim[group]:
            if item.get('role') != 'user' and (item.get('chain') or item.get('run')) in blocked:
                item['notes_off'] = True


def material(claim, standing, chars):
    """The message the review reads: the standing context (instructions, notebook, notes), what the stretch saved and
    what the user removed, the end of the exchange before it, and the stretch, within `chars` for the stretch. Every
    text of the stretch shares that room, the longest cut first, so a short message of the user is never cut for a
    reply; a reply, context only, is never given more than the length of a note. A turn whose message was sent while
    notes were switched off is left out whole (store.claim_memory_review marks its items)."""
    items = [item for item in claim['items'] if not item.get('discarded')]
    users = _users(items)
    replies = [item for item in items if item.get('role') == 'assistant' and isinstance(item.get('content'), str)
               and item['content'].strip() and not item.get('notes_off')]
    said, answered = {id(item) for item in users}, {id(item) for item in replies}
    cards = [item for item in items if item.get('role') == 'route' and isinstance(item.get('request'), str)
             and not item.get('notes_off')]
    card_lines = {id(item): f"[Skill {store.ROUTE_NAMES.get(item.get('mode'), item.get('mode'))}, {item.get('status')}: "
                            f"{store.one_line(item['request'], 400)}]" for item in cards}
    level = _fair([len(item['content']) for item in users] + [min(len(item['content']), memory.NOTE_CHARS) for item in replies]
                  + [len(line) for line in card_lines.values()], chars)
    user, assistant = '## USER', '## ASSISTANT'
    blocks = []
    for item in items:
        if id(item) in said:
            files = [name for name in item.get('attached_files') or item.get('files') or [] if isinstance(name, str)]
            blocks.append(user + (f' (attached: {", ".join(files)})' if files else '') + '\n'
                          + _cut(item['content'], level))
        elif id(item) in answered:
            blocks.append(assistant + '\n' + _cut(item['content'], min(level, memory.NOTE_CHARS)))
        elif id(item) in card_lines:
            blocks.append(_cut(card_lines[id(item)], level))
        elif item.get('role') == 'user' and item.get('notes_off'):
            blocks.append('[A message sent while notes were switched off, and its reply: left out.]')
    earlier = [f"{user if item['role'] == 'user' else assistant}\n{_cut(item['content'], memory.NOTE_CHARS)}"
               for item in claim.get('earlier', ()) if item.get('role') in ('user', 'assistant') and not item.get('discarded')
               and not item.get('notes_off') and isinstance(item.get('content'), str) and item['content'].strip()]
    saved, gone = _changes(claim['items'], undone=False), removed(claim)
    parts = [standing or '(No instructions, notebook or notes yet.)',
             'SAVED DURING THE STRETCH (do not save again):\n'
             + ('\n'.join(line for line, _ in saved.values()) if saved else '(nothing)'),
             'REMOVED BY THE USER (not to be saved again, unless a later message of the user asks for it):\n'
             + ('\n'.join(line for line, _ in gone.values()) if gone else '(nothing)')]
    previous = claim.get('description_size')
    if type(previous) is int and previous > memory.NOTE_CHARS:
        parts.append(f'A previous note description was refused ({previous} characters). '
                     f'Use at most {memory.NOTE_CHARS}. Keep the details in the note body.')
    if earlier:
        parts.append('BEFORE THE STRETCH (already read; context only):\n' + '\n\n'.join(earlier))
    parts.append('THE STRETCH TO READ:\n' + '\n\n'.join(blocks))
    return '\n\n'.join(parts)


def _arguments(call):
    """The arguments of a tool call as a dictionary; None when they are not one, and ValueError when they are not
    valid JSON (an answer cut short)."""
    arguments = (call.get('function') or {}).get('arguments') or {}
    if isinstance(arguments, str):
        arguments = json.loads(arguments)
    return arguments if isinstance(arguments, dict) else None


def _call(client, payload, done=None):
    """One model call: (content, thinking, tool calls, final event). `done['produced']` is set as soon as the model
    writes anything: a stream that dies afterwards reports no usage, and its failure is not a free one (the hub
    retries a free failure without counting it)."""
    content, thinking, calls, final = '', '', [], {}
    for event in generation_stream(client, payload, lambda *_: None):
        message = event.get('message') or {}
        if done is not None and (message.get('content') or message.get('thinking') or message.get('tool_calls')):
            done['produced'] = True
        if isinstance(message.get('content'), str):
            content += message['content']
        if isinstance(message.get('thinking'), str):
            thinking += message['thinking']
        calls.extend(call for call in message.get('tool_calls') or [] if isinstance(call, dict))
        if event.get('done'):
            final = event
    return content, thinking, calls, final


def _budget(agent, calls, output):
    """The review's own client: at most `output` tokens in all, one call at a time, and the time of `calls` model calls
    as the transport allows each."""
    return BudgetClient(agent.client, max_tokens=output, max_input_tokens=None,
                        max_seconds=calls * max(1, agent.client.timeout), concurrency=1)


def review(agent, claim, standing, execute, done=None):
    """Read one stretch and keep what it holds. `agent`: the engine of the stretch's model. `standing`: the standing
    context a turn of the conversation receives now (memory.standing). `execute(args)`: runs one memory command for
    the review (the hub's, which stops at once when the conversation goes on). `done`: filled as the review goes
    with what it did and cost, also when it stops on an error. Raises Unfinished when the model ran out of output
    before it answered."""
    done = {} if done is None else done
    users = [(item['content'], _seconds(item.get('time'))) for item in _users(claim['items'])]
    gone = {path: when for path, (_, when) in removed(claim).items()}
    # A note is at most NOTE_CHARS long; a stretch rarely holds more than one per message. The output allowance is
    # that much text per message and one more, twice over when the model reasons first. It bounds the review, with
    # the time of one call per message and of two more (one to read notes, one to correct a refused write).
    output = (len(users) + 1) * memory.NOTE_CHARS * (2 if agent.think else 1)
    # The client holds that allowance twice: a call the provider accepted and never answered keeps what was reserved
    # for it (assistant_budget), and the call that replaces it must still find room. What the review may spend stays
    # `output` (_calls).
    client = _budget(agent, len(users) + 2, 2 * output)
    tool = review_tool(claim.get('scopes') or ('user', 'project'))
    messages = [{'role': 'system', 'content': memory.REVIEW},
                {'role': 'user', 'content': material(claim, standing, result_budget(agent.ctx))}]
    done.update(calls=0, writes=0, refused=0, reasons=[], usage=store._turn_usage(client.snapshot()))
    try:
        with busy_patience(0):  # in the background: a busy provider is not waited for; the next stretch brings it back
            _calls(agent, client, messages, tool, users, gone, execute, done, output)
    finally:
        done['usage'] = store._turn_usage(client.snapshot())
    return done


def _calls(agent, client, messages, tool, users, gone, execute, done, output):
    """The calls of one review. It goes on while a round gives the model something to act on that it has not had
    before (a note it read, a write that was refused and can be corrected) and stops when it calls no tool, when a
    round only wrote, or when a round only repeats earlier commands. Three things bound it: the output allowance
    (`output` tokens), the time (review), and the rounds. The rounds follow the same count as the allowance, one
    note per message and one more: for each, a round to read and a round to write or correct, after the first.
    Without that bound a model that viewed something else each round sent the whole growing context again every
    time, for as long as its short answers left output (267 calls with a scripted model)."""
    asked = {}  # each command sent, by its arguments: the command's name
    rounds = 2 * (len(users) + 1) + 1
    while True:
        if done['calls'] >= rounds:
            raise Unfinished('the review did not finish in the rounds a stretch of this length is given')
        cap = int(min(output - store._turn_usage(client.snapshot())['output_tokens'], client.remaining_tokens, agent.predict))
        if cap <= 0:
            raise Unfinished('the review used its output allowance before it finished')
        payload = {'model': agent.model, 'stream': True, 'think': agent.think, 'messages': messages,
                   'tools': [tool], 'options': {'num_ctx': agent.ctx, 'num_predict': cap,
                                                         'temperature': agent.temperature, 'top_p': agent.top_p}}
        done['calls'] += 1
        content, thinking, calls, final = _call(client, payload, done)
        calls = [call for call in calls if (call.get('function') or {}).get('name') == 'memory']
        if final.get('done_reason') == 'length':
            raise Unfinished('the model ran out of output before it answered')
        if not calls:
            break
        messages.append({'role': 'assistant', 'content': content, **({'thinking': thinking} if thinking else {}),
                         'tool_calls': calls})
        pending = False  # whether this round leaves the model something new to act on
        for call in calls:
            args, reason, final_refusal = None, '', False
            # The same call sent again brings nothing new, whatever it is: a round of such calls ends the review.
            # The command is compared as the tree reads it, not as it is spelled (spacing, the order of its fields).
            try:
                sent = _arguments(call)
                sent = {**sent, 'path': memory.canonical(sent.get('path'))} if isinstance(sent, dict) else sent
            except ValueError:
                sent = (call.get('function') or {}).get('arguments')
            key = hashlib.sha256(json.dumps(sent, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest()
            known = key in asked
            asked.setdefault(key, None)
            try:
                if known:
                    reason = 'the same command again'
                    raise ValueError('You already sent this exact command, and its result is above.')
                try:
                    args = _arguments(call)
                except ValueError:
                    reason = 'arguments that are not valid JSON'
                    raise ValueError('The arguments of this call were not valid JSON. Send the call again, whole.') from None
                if args is None or args.get('command') not in REVIEW_COMMANDS:
                    reason = 'not a command of the review'
                    raise ValueError('The commands here are ' + ', '.join(REVIEW_COMMANDS))
                args, asked[key] = dict(args), args['command']
                words = args.pop('user_words', None)
                if args['command'] != 'view':
                    path = memory.canonical(args.get('path'))
                    if not memory.grounded(words, [text for text, _ in users]):
                        reason = 'user_words that are in no message of the stretch'  # the words stay out of the log
                        raise ValueError(f'user_words {json.dumps(words, ensure_ascii=False)} must be copied exactly from '
                                         'one of the user\'s messages of the stretch. Keep only what the user said.')
                    if path in gone and not memory.grounded(words, [text for text, sent in users if gone[path] is not None
                                                                     and sent is not None and sent > gone[path]]):
                        reason, final_refusal = f'{path}, which the user removed', True
                        raise ValueError(f'The user removed {path}: what it said is not to be saved again, there or '
                                         'in any other note, unless a message the user sent after removing it asks '
                                         'for it (then quote that message in user_words).')
                    # Reject an oversized field before resubmitting a known-invalid write.
                    description = args.get('description')
                    if isinstance(description, str) and len(description) > memory.NOTE_CHARS:
                        try:
                            memory.check_description(description)
                        except ValueError:
                            done['description_size'] = len(memory._line(description, len(description)))
                            raise
                result = execute(args)
                if args['command'] == 'view':
                    pending = True
                else:
                    done['writes'] += 1
                    done.pop('description_size', None)
                    # What a note holds changed: reading it again is a new question.
                    asked = {sent: command for sent, command in asked.items() if command != 'view'}
            except ValueError as exc:
                # A write at a path the user removed is not something to correct: it gives no further round.
                pending = pending or not (known or final_refusal)
                done['refused'] += 1
                done['reasons'].append(f'{(args or {}).get("command")}: {reason or exc}')
                result = {'error': str(exc)}
            messages.append({'role': 'tool', 'tool_name': 'memory', 'content': json.dumps(result, ensure_ascii=False)})
        if not pending:
            break


def _parts(text, chars):
    """`text` in parts of at most `chars`, cut between paragraphs where it can be."""
    parts, start = [], 0
    while start < len(text):
        end = min(len(text), start + chars)
        if end < len(text):
            cut = text.rfind('\n\n', start, end)
            end = cut + 2 if cut > start else end
        parts.append(text[start:end])
        start = end
    return [part for part in parts if part.strip()]


def propose(agent, text):
    """Notes proposed from another assistant's memory file, for the user to tick: [{description, type, text}], with the
    cost. Credentials are removed before the model reads the file; a proposal must quote the file (source_words) and
    pass the checks of a note."""
    from .feedback import scrub
    clean = scrub(text)
    proposals, refused, usage = [], 0, {'input_tokens': 0, 'output_tokens': 0, 'seconds': 0}
    for part in _parts(clean, result_budget(agent.ctx)):
        # What is proposed is drawn from the part: its length, and a note more, bounds the answer (twice when reasoning).
        output = (len(part) + memory.NOTE_CHARS) * (2 if agent.think else 1)
        client = _budget(agent, 1, min(output, agent.predict))
        payload = {'model': agent.model, 'stream': True, 'think': agent.think,
                   'messages': [{'role': 'system', 'content': memory.IMPORT},
                                {'role': 'user', 'content': 'THE FILE' + (' (one part of it)' if len(part) < len(clean) else '')
                                                            + ':\n\n' + part}],
                   'tools': [import_tool()], 'options': {'num_ctx': agent.ctx, 'num_predict': int(min(output, agent.predict)),
                                                          'temperature': agent.temperature, 'top_p': agent.top_p}}
        _, _, calls, _ = _call(client, payload)
        for call in calls:
            try:
                args = _arguments(call) if (call.get('function') or {}).get('name') == 'propose_note' else None
                if args is None or not memory.grounded(args.get('source_words'), [part]):
                    raise ValueError('not quoted from the file')
                memory._checked(args.get('description'), args.get('type'), args.get('text'))
            except ValueError:
                refused += 1
                continue
            proposals.append({'description': memory._line(args['description'], memory.NOTE_CHARS),
                              'type': args['type'], 'text': args['text'].strip()})
        for key, value in store._turn_usage(client.snapshot()).items():
            usage[key] = round(usage[key] + value, 1) if key == 'seconds' else usage[key] + value
    return {'proposals': proposals, 'refused': refused, 'usage': usage, 'redacted': clean != text}
