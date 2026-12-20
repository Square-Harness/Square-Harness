# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Light feedback: a thumb under an answer and the occasional survey.

Each event is saved privately first (beside the reports, under `events/`), then posted to Slack with
machine-readable metadata that `scripts/feedback-pull.py` reads back. What the rated turn did (its model, workers
and output files) comes from the saved conversation, never from the browser. Reasons are ids; which ones apply is
decided by the turn's structure (workers, file extensions, Markdown code fences), never by reading what anyone wrote.
"""
import contextlib
import hashlib
import json
import math
import os
import re
import threading
import time
import uuid

from ..tools import CODE, source_suffix
from . import feedback, store

# (id, label, the output it needs or None). Ids are stable: the analysis script counts them.
DOWN = (('too_long', 'Too long', None), ('off_topic', "Didn't answer my question", None),
        ('missing_file', "Didn't create the file", None), ('wrong_file', 'Used the wrong file', None), ('wrong', 'Wrong / incorrect math', None),
        ('unclear', 'Not clear', None), ('made_up_reference', 'Made-up reference', None),
        ('ignored_instructions', 'Ignored my instructions', None), ('too_slow', 'Too slow', None),
        ('doesnt_compile', "Doesn't compile", 'tex'), ('buggy_code', "Code doesn't run / buggy", 'code'),
        ('ugly_figure', 'Ugly figure', 'figure'), ('other', 'Other…', None))
UP = (('clear', 'Clear', None), ('saved_time', 'Saved me time', None), ('good_proof', 'Good proof', None),
      ('correct', 'Correct', None), ('good_file', 'Good code / file', 'file'), ('other', 'Other…', None))
REASONS = {'up': {item[0] for item in UP}, 'down': {item[0] for item in DOWN}}
# What a report from the full form is about, for the topics that offer a list (ids stable, counted by the script).
# A bug is about the interface; what the model wrote is rated as an answer (DOWN above).
TAGS = {'bug': (('error', 'Error message'), ('display', 'Display issue'), ('nothing_happens', 'A button does nothing'),
                ('stuck', 'Stuck or very slow'), ('file', 'File or download problem'), ('lost_work', 'Lost work'),
                ('other', 'Other…')),
        'math': (('false_statement', 'False statement'), ('proof_gap', 'Gap in a proof'),
                 ('wrong_computation', 'Wrong computation'), ('wrong_example', 'Wrong example or counterexample'),
                 ('misread', 'Misread the problem'), ('hidden_assumption', 'Unstated or wrong assumption'),
                 ('bad_reference', 'Wrong or made-up reference'), ('other', 'Other…')),
        'suggestion': (('new_feature', 'New feature'), ('tool_skill', 'New tool or skill'),
                       ('improve', 'Improve an existing feature'), ('interface', 'Interface and design'),
                       ('answers', 'Better answers'), ('speed', 'Speed'), ('other', 'Other…'))}
SCORES = ('bad', 'okay', 'good')
# `signal`: the survey appeared after one of SIGNALS, actions of the interface that hint something went wrong.
TRIGGERS = ('answer', 'survey', 'form', 'signal')
# The user stopped or paused the conversation's work (Stop, Pause), or reverted a revision (whole or one block).
# Read from the button pressed, never from text: the same in every language.
SIGNALS = ('stop', 'pause', 'revert')
# When the survey "How is Square Harness doing?" may appear, drawn once after each new answer. Answers are counted
# in this browser across conversations, from the first one or from the survey's last appearance: during the first
# `early_answers` the chance is `early_chance`, then `later_chance`. Each appearance divides both by `shown_divisor`
# (once seen: 1/200, then 1/50 with these values). After a signal the chance is `signal_chance`, not divided, at most
# once per conversation while it stays open. Defaults; `SH_FEEDBACK_SURVEY` overrides any of them, as JSON.
SURVEY = {'early_answers': 3, 'early_chance': 0.05, 'later_chance': 0.2, 'shown_divisor': 10, 'signal_chance': 0.5}
_SURVEY_RULES = {'early_answers': ('a whole number from 0', lambda v: isinstance(v, int) and v >= 0),
                 'early_chance': ('between 0 and 1', lambda v: 0 <= v <= 1),
                 'later_chance': ('between 0 and 1', lambda v: 0 <= v <= 1),
                 'shown_divisor': ('a finite number from 1', lambda v: v >= 1),
                 'signal_chance': ('between 0 and 1', lambda v: 0 <= v <= 1)}
_FIGURES = {'.png', '.svg', '.jpg', '.jpeg', '.gif', '.webp', '.tikz'}
_FENCE = re.compile(r'^ {0,3}(?:`{3,}|~{3,})[ \t]*([A-Za-z0-9_+#.-]*)', re.M)
_PLAIN_FENCES = {'', 'text', 'txt', 'plain', 'plaintext', 'markdown', 'md', 'math', 'katex', 'output', 'console'}


def survey_schedule():
    schedule = dict(SURVEY)
    raw = os.environ.get('SH_FEEDBACK_SURVEY', '').strip()
    if raw:
        try:
            given = json.loads(raw)
        except ValueError:
            raise ValueError('SH_FEEDBACK_SURVEY must be a JSON object') from None
        if not isinstance(given, dict) or set(given) - set(SURVEY):
            raise ValueError('SH_FEEDBACK_SURVEY accepts only ' + ', '.join(SURVEY))
        for key, value in given.items():
            wanted, valid = _SURVEY_RULES[key]
            # JSON allows 1e999 (infinity), which the browser could not read back: the whole config would fail.
            if type(value) is bool or not isinstance(value, (int, float)) or not math.isfinite(value) or not valid(value):
                raise ValueError(f'SH_FEEDBACK_SURVEY: {key} must be {wanted}')
            schedule[key] = value
    return schedule


def tags():
    return {topic: [{'id': i, 'label': label} for i, label in items] for topic, items in TAGS.items()}


def report_tags(category, chosen):
    if chosen is None:
        return []
    allowed = {item[0] for item in TAGS.get(category, ())} if isinstance(category, str) else set()
    if not isinstance(chosen, list) or any(not isinstance(tag, str) or tag not in allowed for tag in chosen):
        raise ValueError('Unknown feedback kind')
    return list(dict.fromkeys(chosen))


def reasons():
    """The lists the interface draws, with the output each contextual reason needs."""
    return {side: [{'id': i, 'label': label, **({'needs': needs} if needs else {})} for i, label, needs in items]
            for side, items in (('down', DOWN), ('up', UP))}


def tester(email):
    """An opaque id for a tester: signals never carry the address itself."""
    return hashlib.sha256(email.strip().casefold().encode()).hexdigest()[:16] if email else ''


def _final(item):
    """A reply the conversation kept: a draft withheld or replaced (`discarded`) is not an answer to rate."""
    return (isinstance(item, dict) and item.get('role') == 'assistant' and not item.get('tool_calls')
            and not item.get('discarded') and isinstance(item.get('content'), str) and bool(item['content'].strip()))


def last_answer(chat):
    items = chat['transcript']
    return next((index for index in range(len(items) - 1, -1, -1) if _final(items[index])), None)


def _suffix(value):
    return source_suffix(value) if isinstance(value, str) and '.' in value.rsplit('/', 1)[-1] else ''


def turn(root, chat, index):
    """What the turn that wrote answer `index` did, read from its saved structure: the question it answers, its model,
    its workers and output types, and which contextual reasons apply."""
    items = chat['transcript']
    if type(index) is not int or not 0 <= index < len(items) or not _final(items[index]):
        raise ValueError('Choose a final answer of this conversation')
    answer = items[index]
    chain = answer.get('chain')
    if chain:
        steps = [item for item in items[:index + 1] if isinstance(item, dict) and item.get('chain') == chain]
    else:  # Conversations saved before chains: the turn starts at the last message of the user.
        start = max((n for n in range(index) if isinstance(items[n], dict) and items[n].get('role') == 'user'), default=0)
        steps = [item for item in items[start:index + 1] if isinstance(item, dict)]
    question = next((item for item in steps if item.get('role') == 'user'), None)
    workers, suffixes = [], set()
    for item in steps:
        if item.get('role') != 'route' or not isinstance(item.get('mode'), str):
            continue
        if item['mode'] not in workers:
            workers.append(item['mode'])
        outputs = item.get('outputs') if isinstance(item.get('outputs'), dict) else {}
        for key in ('document', 'tex', 'download', 'source', 'body', 'review', 'bib'):
            suffixes.add(_suffix(outputs.get(key)))
        if outputs.get('pdf'):
            suffixes.add('.pdf')
        if item['mode'] == 'revise':  # A revision rewrites its own file.
            suffixes.update(_suffix(name) for name in item.get('files') or ())
    try:
        from . import office
        suffixes.update(_suffix(record.get('name')) for record in office.outputs(root, chat['id'])
                        if record.get('message_index') == index)
    except (OSError, ValueError):
        pass
    suffixes.discard('')
    fences = {match.group(1).lower() for match in _FENCE.finditer(answer['content'])}
    code = bool(suffixes & (CODE | {'.py'}) or 'python_lab' in workers
                or fences - _PLAIN_FENCES - {'latex', 'tex', 'tikz', 'bibtex'})
    context = {'tex': bool('.tex' in suffixes or fences & {'latex', 'tex'}),
               'code': code,
               'figure': bool('tikz' in workers or suffixes & _FIGURES or 'tikz' in fences),
               'file': bool(suffixes or code)}
    # The model the turn ran on, as saved with it. The chat's settings hold the model chosen when it was created:
    # a guess for this turn, so an unknown model stays empty (as feedback._snapshot_models does).
    model = (question or {}).get('model') or ''
    return {'answer': index, 'answer_number': sum(1 for item in items[:index + 1] if _final(item)), 'context': sorted(key for key, on in context.items() if on),
            'model': model if isinstance(model, str) else '', 'chat_mode': chat.get('mode', ''),
            'answer_mode': answer.get('mode') or '', 'workers': workers, 'outputs': sorted(suffixes),
            'done_reason': (answer.get('stats') or {}).get('done_reason') or '',
            'question': (question or {}).get('content') if isinstance((question or {}).get('content'), str) else '',
            'answer_text': answer['content']}


def answer_context(root, chat_id, index=None):
    chat = store.load_chat(root, feedback._id(chat_id))
    if index is None:
        index = last_answer(chat)
        if index is None:
            return {'answer': None, 'context': []}
    found = turn(root, chat, index)
    return {'answer': found['answer'], 'context': found['context']}


def _bounded(text, limit):
    text = text.strip()
    return text if len(text) <= limit else text[:limit] + f'\n[{len(text) - limit} more characters not included]'


def _events(root):
    return feedback._directory(feedback._storage(root, create=True) / 'events', create=True, private=True)


def _load(root, event_id):
    return json.loads(feedback._read(_events(root) / (feedback._id(event_id) + '.json'), 4 * 1024 * 1024, private=True))


def _save(root, event):
    feedback._write(_events(root) / (event['id'] + '.json'), feedback._json(event))


_ratings_lock = threading.Lock()


def _ratings_file(root, chat_id):
    return feedback._directory(_events(root) / 'chats', create=True, private=True) / (feedback._id(chat_id) + '.json')


def saved_ratings(root, chat_id):
    """The last thumb given to each answer of a conversation, so that a reopened conversation shows it.
    Kept with the private feedback copies, not in the conversation's file."""
    path = _ratings_file(root, chat_id)
    try:
        return json.loads(feedback._read(path, 4 * 1024 * 1024, private=True))
    except store.NotFound:
        return {}


def remember_rating(root, chat_id, answer, value, reasons, comment, event_id, *, completing=False):
    """`event_id`: the thumb event a later Send may complete, or None (a rating sent with a report).
    `completing`: details of an earlier click. They are kept only while that click is still the answer's last rating,
    so a late Send never brings back a thumb the person has since changed."""
    if chat_id is None or answer is None:
        return
    with _ratings_lock:
        ratings = saved_ratings(root, chat_id)
        if completing and (ratings.get(str(answer)) or {}).get('event') != event_id:
            return
        ratings[str(answer)] = {'value': value, 'reasons': list(reasons), 'comment': comment, 'event': event_id,
                                'updated_at': time.time()}
        feedback._write(_ratings_file(root, chat_id), feedback._json(ratings))


def rating_fields(value, chosen, comment, limit):
    """Validate a thumb, its reasons and its comment (shared by the popover and the full form)."""
    if value not in REASONS:
        raise ValueError('A rating is up or down')
    if not isinstance(chosen, list) or any(not isinstance(r, str) or r not in REASONS[value] for r in chosen):
        raise ValueError('Unknown feedback reason')
    if not isinstance(comment, str) or len(comment) > limit:
        raise ValueError(f'Keep the comment under {limit} characters')
    if 'other' in chosen and not comment.strip():
        raise ValueError('Say what was wrong or right when you choose Other')
    return list(dict.fromkeys(chosen)), comment.strip()


def describe(root, chat_id, index, metadata, *, include_answer=False):
    """The turn's metadata for an event (and, with consent, its question and answer, redacted and bounded)."""
    chat = store.load_chat(root, feedback._id(chat_id))
    found = turn(root, chat, last_answer(chat) if index is None else index)
    limit = feedback.config()['max_description_chars']
    event = {'chat_id': chat_id, 'answer': found['answer'], 'answer_number': found['answer_number'], 'model': found['model'] or metadata.get('model', ''),
             **{key: found[key] for key in ('chat_mode', 'answer_mode', 'workers', 'outputs', 'done_reason')}}
    shared = ({'question': _bounded(feedback._text(found['question']), limit),
               'answer_text': _bounded(feedback._text(found['answer_text']), limit)} if include_answer else {})
    return event, found['context'], shared


def _base(metadata):
    return {'tester': tester(metadata.get('reporter_email', '')),
            **{key: metadata.get(key, '') for key in ('version', 'build', 'api_profile')}}


_event_locks, _event_locks_guard = {}, threading.Lock()


@contextlib.contextmanager
def _event_lock(event_id):
    """One completion of a given event at a time; the lock is dropped when no request holds or waits for it."""
    with _event_locks_guard:
        lock, users = _event_locks.get(event_id, (None, 0))
        lock = lock or threading.Lock()
        _event_locks[event_id] = (lock, users + 1)
    try:
        with lock:
            yield
    finally:
        with _event_locks_guard:
            lock, users = _event_locks[event_id]
            if users == 1:
                del _event_locks[event_id]
            else:
                _event_locks[event_id] = (lock, users - 1)


def record(root, body, metadata, secrets=()):
    with feedback._redacting(root, secrets):
        completed = body.get('event') if isinstance(body, dict) else None
        if completed is None:
            return _record(root, body, metadata)
        # Two completions of one thumb at once (two tabs, a retry) would each post its details: one after the other,
        # the second then updates the message the first posted.
        with _event_lock(feedback._id(completed)):
            return _record(root, body, metadata)


def _record(root, body, metadata):
    if not isinstance(body, dict) or set(body) - {'type', 'chat_id', 'answer', 'value', 'reasons', 'comment',
                                                  'include_answer', 'event', 'trigger', 'signal'}:
        raise ValueError('Unknown feedback fields')
    kind, value, trigger = body.get('type'), body.get('value'), body.get('trigger', 'answer')
    if trigger not in TRIGGERS:
        raise ValueError('Unknown feedback trigger')
    signal = body.get('signal')
    if (trigger == 'signal') != (signal is not None) or (signal is not None and (signal not in SIGNALS or kind != 'survey')):
        raise ValueError('A signal is one of ' + ', '.join(SIGNALS) + ', given with a survey answer it triggered')
    include_answer = body.get('include_answer', False)
    if type(include_answer) is not bool:
        raise ValueError('Answer consent must be true or false')
    limit = feedback.config()['max_description_chars']
    if kind == 'rating':
        chosen, comment = rating_fields(value, body.get('reasons', []), body.get('comment', ''), limit)
    elif kind == 'survey':
        if value not in SCORES or body.get('reasons') or body.get('comment') or include_answer:
            raise ValueError('A survey answer is bad, okay or good')
        chosen, comment = [], ''
    else:
        raise ValueError('Feedback event type must be rating or survey')
    now = time.time()
    if body.get('event') is not None:  # The popover's details for the thumb clicked a moment ago.
        event = _load(root, body['event'])
        if (event.get('type') != kind or event.get('value') != value or event.get('chat_id') != body.get('chat_id')
                or event.get('answer') != body.get('answer')):
            raise ValueError('A changed rating is a new feedback event')
        event.update(reasons=chosen, comment=feedback._text(comment), include_answer=include_answer, updated_at=now)
        if include_answer and 'question' not in event:
            event.update(describe(root, event['chat_id'], event['answer'], metadata, include_answer=True)[2])
        elif not include_answer:
            event.pop('question', None), event.pop('answer_text', None)
        context = None
    else:
        chat_id = body.get('chat_id')
        if kind == 'rating' and chat_id is None:
            raise ValueError('Rate an answer of a conversation')
        answer = body.get('answer')
        if answer is not None and type(answer) is not int:
            raise ValueError('Choose a final answer of this conversation')
        described, context, shared = ({'chat_id': None, 'answer': None}, [], {})
        if chat_id is not None:
            if kind == 'survey' and answer is None and last_answer(store.load_chat(root, feedback._id(chat_id))) is None:
                # A survey after a signal can come before the conversation's first answer (work stopped early).
                described = {'chat_id': chat_id, 'answer': None}
            else:
                described, context, shared = describe(root, chat_id, answer, metadata, include_answer=include_answer)
        event = {'id': str(uuid.uuid4()), 'type': kind, 'value': value, 'reasons': chosen,
                 'comment': feedback._text(comment), 'trigger': trigger, **({'signal': signal} if signal else {}),
                 'include_answer': include_answer,
                 'created_at': now, 'updated_at': now, **_base(metadata), **described, **shared,
                 'reporter_email': metadata.get('reporter_email', ''), 'status': 'saved'}
    _save(root, event)  # Private and durable before any delivery.
    if kind == 'rating':
        remember_rating(root, event['chat_id'], event['answer'], value, chosen, event['comment'], event['id'],
                        completing=body.get('event') is not None)
    try:
        from . import feedback_slack
        delivered = feedback_slack.post_event(event, lambda: _save(root, event))
        if delivered:
            event['status'] = 'delivered'
            event.pop('delivery_error', None)
    except Exception:  # Never return Slack bodies or credentials to the browser.
        event['delivery_error'] = 'Notification failed; the feedback is saved.'
    _save(root, event)
    return {'id': event['id'], 'status': event['status'], 'context': context,
            **({'delivery_error': event['delivery_error']} if event.get('delivery_error') else {})}


def export(root):
    """Every thumb and survey answer saved in this workspace, as a ZIP of their private copies. The desktop app keeps
    feedback on the computer: its user reviews this archive and shares it by hand."""
    files = {}
    try:
        directory = feedback._directory(feedback._storage(root) / 'events', private=True)
    except store.NotFound:
        directory = None
    for path in sorted(directory.glob('*.json')) if directory else ():
        try:
            feedback._id(path.stem)
        except ValueError:
            continue  # Only the event files this module writes, named by their id.
        files['events/' + path.name] = feedback._read(path, 4 * 1024 * 1024, private=True)
    return feedback._zip(files)


def payload(event):
    """The flat machine-readable record Slack keeps with each message (strings, numbers and booleans only)."""
    flat = {'v': 1}
    for key in ('id', 'type', 'value', 'trigger', 'signal', 'comment', 'tester', 'chat_id', 'answer', 'answer_number', 'model', 'api_profile',
                'version', 'build', 'chat_mode', 'answer_mode', 'done_reason', 'category', 'rating'):
        value = event.get(key)
        if isinstance(value, (str, int, float, bool)) and value != '':
            flat[key] = value
    for key in ('reasons', 'tags', 'workers', 'outputs'):
        flat[key] = ','.join(event.get(key) or ())
    # To the millisecond: two thumbs on one answer in the same second must keep their order.
    flat['created_at'] = round(float(event.get('created_at') or 0), 3)
    flat['updated_at'] = round(float(event.get('updated_at') or event.get('created_at') or 0), 3)
    return flat
