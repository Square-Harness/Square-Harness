# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Questions the Assistant puts to the user on a card (ask_user, in the web app).

The Assistant calls `ask_user` with a list of questions, each of a form it chooses: one option to pick, any number
of options to tick, or an answer to write. The call is the only one of its round and ends the turn. The reply that
made it carries the questions as data (the transcript item's `questions`, validated once, when the call runs), and
the interface draws them as a card under it.

The user answers by clicking and writing, and may leave questions unanswered. The request carries {'reply': the
reply's index in the transcript, 'items': one {'choices': indices of the options chosen, 'text': the user's own
words} per question} (`checked`, then `resolved` against the transcript, inside the write that saves the message).
The saved user message keeps those answers beside it (the user item's `answers`), and its `content` is only what
the user gave: the labels they chose and the words they wrote (`given`). No question is in it: whatever reads a
user's `content` reads it as the user's own words (the memory review accepts a note whose words occur there).

The routing step, the Assistant and its workers read the card with a message of the user (`request`): with the
answers, with the message typed instead of them, or with a message written before the card appeared. That text is
the turn's query, so it stays in the conversation's history, where later turns no longer see tool calls. It is
written about the Assistant and the user, never to a reader, because a worker reads it as its request. The card is
never put in the Assistant's own earlier reply as text: shown its card that way, the model wrote its next card as
text instead of calling the tool. A worker that is given the conversation as one text (store.conversation_record)
reads the card under the reply that put it (`asked`) and the answers with it (`answered`).

A message typed while a card is open is read after that card and closes it, unless it is addressed to a skill, which
receives it as written. The open card of a message is the last one before the message's own place in the transcript,
with no message of the user in between: the transcript is append-only, so a message typed while a reply was being
written is never attached to the card that reply ended with. Such a message is read with that card and the fact that
it came afterwards and is still open. A step that wakes up in another chain of the conversation while a card is
open does not read it.

A message that was not added to the conversation (a discarded item) answers nothing and closes nothing: when the
reply to a card's answers is stopped before any of it is saved, the card is open again (store.drop_message,
store.apply_runs).

Nothing here reads the user's words: what they chose is data (indices), and their text is passed on as written.
There is no maximum number of questions or options.
"""

# The forms of a question, chosen by the Assistant; the card draws each its own way.
TYPES = ('single_choice', 'multiple_choice', 'text')

TOOL = {'type': 'function', 'function': {
    'name': 'ask_user',
    'description': (
        'Put questions to the user on a card under your reply; they answer by clicking and writing. Call it alone, '
        'as the only call of its round: it ends your turn, and the answers come back in the user\'s next message. '
        'The card shows the questions one at a time, each with its place in the list, under the text you write with '
        'the call: that text holds what you have to say besides the questions (the result of work done, the '
        'correction of earlier answers), or nothing. Each question has a form (type): single_choice (the user picks '
        'one of your options), multiple_choice (the user ticks every option that applies) or text (no options: the '
        'user writes the answer, such as a statement, a title or a subject). Options are shown in the order you '
        'give them, and the user reads everything on the card before answering: each label, each description and the '
        'recommended mark. Every question on the card, whatever its form, has a field where the user writes their own '
        'answer: that field is the "Other" of every question, so no option stands for "other" and none asks the user '
        'to write something. recommended marks an option you would take if you had '
        'to decide yourself. The user may send the card with questions left unanswered, or '
        'write a message instead, which closes the card. Questions, option labels and option descriptions may use '
        'Markdown and $...$ formulas.'),
    'parameters': {'type': 'object', 'properties': {'questions': {'type': 'array', 'minItems': 1, 'items': {
        'type': 'object', 'properties': {
            'question': {'type': 'string', 'description': 'The complete question: all the user reads to answer it. '
                         'A question has no other text.'},
            'type': {'type': 'string', 'enum': list(TYPES)},
            'options': {'type': 'array', 'description': 'The options of a single_choice or multiple_choice '
                        'question, at least two; none for text. The card\'s own field under them is their "Other": '
                        'list only the choices themselves.', 'items': {
                'type': 'object', 'properties': {
                    'label': {'type': 'string', 'description': 'The choice, in a few words.'},
                    'description': {'type': 'string', 'description': 'Shown under the label before the user '
                                    'answers: what choosing it means.'},
                    'recommended': {'type': 'boolean'}},
                'required': ['label'], 'additionalProperties': False}}},
        'required': ['question', 'type'], 'additionalProperties': False}}},
        'required': ['questions'], 'additionalProperties': False}}}

# Why and how much to ask, sent only with the tool (Orchestrator._policy). It describes the two situations; it gives no
# number of questions and no sequence of steps.
POLICY = """
In this interface, questions for the user go on the card of ask_user: they answer there, question by question, by
clicking and writing, and their answers come back to you with the questions. Questions written in your reply instead
can only be answered by typing one message.
There are two reasons to put questions to the user with ask_user, and they call for opposite amounts.
The user asked to be questioned: to be tested on a subject, to be interviewed about what they want, to be helped to
think. The questions are then the work they asked for. Ask as many as that purpose needs, over as many cards as it
takes. After each card you receive the answers and can go on, so a question that depends on an earlier answer comes on
a later card, and questions that do not can share one. Go on until the purpose is met or the user stops. When the
questions test the user, a card that shows which option is right (in a description, or with the recommended mark) has
given the answer away.
You need something in order to do what the user asked. Each question then delays the work they came for and hands part
of it back to them. Ask only what you cannot find in the conversation, in the files or with your tools, and only where
a wrong guess would cost the user more than the question does. Decide the rest yourself and say what you decided, so
that they can correct it. Put what you must ask on one card, so that they are interrupted once.
A message that asks for nothing to be done (a preference to keep, thanks, a remark) gives neither reason: a card asking
what to do next interrupts the user for nothing, since they will ask when they want something.
What the user has said about questions (to ask before starting, or to stop asking) comes first.
"""

FORMS = {'single_choice': 'one option to pick', 'multiple_choice': 'any number of options to tick',
         'text': 'an answer to write'}


def _text(value, what):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'{what} must be nonempty text')
    return value.strip()


def _fields(value, what, required, optional):
    """Refuse an object with a field the card does not draw, or without one it needs, and name them: the Assistant
    corrects its call from this sentence."""
    if not isinstance(value, dict):
        raise ValueError(f'{what} must be an object with ' + ', '.join((*required, *optional)))
    unknown, missing = sorted(set(value) - {*required, *optional}), [name for name in required if name not in value]
    if unknown:
        raise ValueError(f'{what} has {", ".join(unknown)}, which the card does not draw. It takes '
                         + ', '.join((*required, *optional)) + '.')
    if missing:
        raise ValueError(f'{what} lacks ' + ', '.join(missing) + '.')


def _option(value, what):
    _fields(value, what + ': an option', ('label',), ('description', 'recommended'))
    description, recommended = value.get('description', ''), value.get('recommended', False)
    if not isinstance(description, str) or type(recommended) is not bool:
        raise ValueError(f'{what}: an option\'s description is text and recommended is true or false')
    return {'label': _text(value['label'], what + ': an option\'s label'), 'description': description.strip(),
            'recommended': recommended}


def validated(arguments):
    """The questions of an ask_user call: a list of {'question', 'type', 'options': [{'label', 'description',
    'recommended'}]}. Raises ValueError, saying what to fix, for a call that cannot be drawn as a card."""
    _fields(arguments, 'ask_user', ('questions',), ())
    if not isinstance(arguments['questions'], list) or not arguments['questions']:
        raise ValueError('questions is a nonempty list')
    asked = []
    for number, item in enumerate(arguments['questions'], 1):
        what = f'Question {number}'
        _fields(item, what, ('question', 'type'), ('options',))
        if item['type'] not in TYPES:
            raise ValueError(f'{what}: type is one of ' + ', '.join(TYPES))
        options = item.get('options', [])
        if not isinstance(options, list):
            raise ValueError(f'{what}: options is a list')
        if item['type'] == 'text' and options:
            raise ValueError(f'{what}: a text question has no options')
        if item['type'] != 'text' and len(options) < 2:
            raise ValueError(f'{what}: a choice needs at least two options')
        asked.append({'question': _text(item['question'], what), 'type': item['type'],
                      'options': [_option(option, what) for option in options]})
    return asked


def checked(value):
    """The answers of a request, or None: {'reply': the index of the reply whose card they answer, 'items': one
    {'choices', 'text'} per question}. Raises ValueError for a malformed one. `resolved` checks them against the card."""
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {'reply', 'items'}:
        raise ValueError('answers is an object with reply and items')
    if type(value['reply']) is not int or value['reply'] < 0:
        raise ValueError("The answers' reply is the index of a reply in the conversation")
    if not isinstance(value['items'], list) or not value['items']:
        raise ValueError("The answers' items is a nonempty list")
    items = []
    for item in value['items']:
        if not isinstance(item, dict) or not set(item) <= {'choices', 'text'}:
            raise ValueError('An answer is an object with choices and text')
        choices, text = item.get('choices', []), item.get('text', '')
        if (not isinstance(choices, list) or any(type(choice) is not int or choice < 0 for choice in choices)
                or len(set(choices)) != len(choices)):
            raise ValueError("An answer's choices are distinct indices of options")
        if not isinstance(text, str):
            raise ValueError("An answer's text is text")
        items.append({'choices': sorted(choices), 'text': text.strip()})
    return {'reply': value['reply'], 'items': items}


def open_card(transcript, before=None):
    """The index of the reply whose card is open for a message at `before` (the end of the transcript when None), or
    None: the last reply with questions before that place, with no message of the user after it. A start message (a
    card's Start, due work) is not the user's words and closes nothing; discarded items never count."""
    for index in range((len(transcript) if before is None else min(before, len(transcript))) - 1, -1, -1):
        item = transcript[index]
        if item.get('discarded'):
            continue
        if item.get('role') == 'user' and not item.get('starts'):
            return None
        if item.get('role') == 'assistant' and item.get('questions'):
            return index
    return None


def resolved(transcript, answers):
    """`answers` (from `checked`) against the card they name, which must be the open one. Raises ValueError for a card
    that is closed or unknown, and for answers that do not fit its questions. Called on the conversation as loaded
    inside the write that saves the message, so that a card is answered once."""
    if answers['reply'] != open_card(transcript):
        raise ValueError('These questions are no longer open: they were answered, or a message was sent after them.')
    card = transcript[answers['reply']]['questions']
    if len(answers['items']) != len(card):
        raise ValueError('Give one answer for each question of the card.')
    for question, item in zip(card, answers['items']):
        if any(choice >= len(question['options']) for choice in item['choices']):
            raise ValueError('An answer chooses an option the question does not have.')
        if question['type'] == 'single_choice' and len(item['choices']) > 1:
            raise ValueError('A question with one option to pick has at most one chosen.')
    if not any(item['choices'] or item['text'] for item in answers['items']):
        raise ValueError('Answer at least one question.')
    return answers


def given(card, items):
    """What the user gave on a card, as the text of their message: for each question they answered, the labels of
    the options they chose and the words they wrote. The questions themselves are not in it (see the module)."""
    blocks = []
    for question, item in zip(card, items):
        lines = [question['options'][choice]['label'] for choice in item['choices']]
        if item['text']:
            lines.append(item['text'])
        if lines:
            blocks.append('\n'.join(lines))
    return '\n\n'.join(blocks)


def _quoted(text):
    return '\n'.join('> ' + line if line else '>' for line in text.split('\n'))


def _option_line(number, option):
    line = f'{number}. {option["label"]}' + (' (marked as recommended)' if option['recommended'] else '')
    return line + ('\n' + '\n'.join('   ' + row for row in option['description'].split('\n'))
                   if option['description'] else '')


def _card(card, items=None):
    """A card as text: each question with its form and every option offered and, with `items`, what the user gave."""
    parts = []
    for number, question in enumerate(card, 1):
        lines = [(f'Question {number}' if len(card) > 1 else 'Question') + f' ({FORMS[question["type"]]}):',
                 _quoted(question['question'])]
        if question['options']:
            lines.append('Options offered:')
            lines.extend(_option_line(n, option) for n, option in enumerate(question['options'], 1))
        if items is not None:
            item = items[number - 1]
            if item['choices']:
                lines.append('The user chose:')
                lines.extend(f'{choice + 1}. {question["options"][choice]["label"]}' for choice in item['choices'])
            if item['text']:
                lines.append('The user wrote:\n' + _quoted(item['text']))
            if not item['choices'] and not item['text']:
                lines.append('The user left this question unanswered.')
        parts.append('\n'.join(lines))
    return '\n\n'.join(parts)


def asked(content, card):
    """A reply that put a card, as text for a worker that reads the conversation: what the Assistant wrote with the
    call, then the card. Not for the Assistant's own history (see the module)."""
    return ((content.rstrip() + '\n\n' if content.strip() else '')
            + '[Card of questions put to the user under this reply:]\n\n' + _card(card))


def _count(card):
    return 'a question' if len(card) == 1 else f'{len(card)} questions'


def answered(card, items):
    """The answers to a card as text: the card, with what the user gave for each question."""
    shown = 'Its question, with' if len(card) == 1 else f'Its {len(card)} questions, each with'
    return (f'The user answered the card of questions that the Assistant had put under its reply with ask_user. {shown} '
            'what the user gave:\n\n' + _card(card, items))


def _inside(text, indent):
    """`text` as the body of a Markdown list item: its later lines indented under the first."""
    return text.replace('\n', '\n' + indent)


def shared(card, items=None):
    """A card as Markdown, for a page that only shows it (a shared conversation): the questions as a numbered list
    with their options or, with `items`, the questions the user answered with the options they chose and the words
    they wrote."""
    rows = []
    for number, question in enumerate(card, 1):
        item = items[number - 1] if items is not None else None
        if item is not None and not item['choices'] and not item['text']:
            continue
        rows.append(f'{number}. ' + _inside(question['question'], '   '))
        for index, option in enumerate(question['options']):
            if item is not None and index not in item['choices']:
                continue
            said = ': ' + option['description'] if item is None and option['description'] else ''
            mark = ' (recommended)' if item is None and option['recommended'] else ''
            rows.append('    - ' + _inside(f'**{option["label"]}**{mark}{said}', '      '))
        if item is not None and item['text']:
            rows.append('\n    ' + _inside(item['text'], '    '))
    return '\n'.join(rows)


def read_with(transcript, at):
    """How the message at index `at` of the transcript stands to a card: 'answered' (it is the answers to one),
    'passed' (it was typed while one was open, and closed it) or None. `request` puts that card in what the planners
    read, and the routing step is told which case it reads (proof_routing.route_request)."""
    item = transcript[at] if at < len(transcript) else {}
    if item.get('starts'):
        return None
    if item.get('answers'):
        return 'answered'
    return None if open_card(transcript, at) is None else 'passed'


def request(text, transcript, at):
    """The message at index `at` of the transcript as the planners read it. A message that answers a card: the card,
    with what the user gave for each question. A message typed while a card was open: that card, then the message
    (`text`: the message with its quoted passages, quotes.request). A message written before the reply that put the
    card now open: that card and that fact, then the message. Any other message: `text` itself."""
    item = transcript[at] if at < len(transcript) else {}
    if item.get('starts'):
        return text
    answers = item.get('answers')
    if answers:
        return answered(transcript[answers['reply']]['questions'], answers['items'])
    index = open_card(transcript, at)
    if index is not None:
        card = transcript[index]['questions']
        return (f'A card with {_count(card)}, which the Assistant had put under its reply with ask_user, was open '
                'when the user wrote this message. They wrote it instead of answering the card, which is now closed '
                'and can no longer be answered. The card:\n\n' + _card(card) + '\n\nTheir message:\n' + text)
    index = open_card(transcript)
    if index is not None and index > at:
        card = transcript[index]['questions']
        return ("The user wrote this message while the Assistant's reply before it was still being written. That "
                f'reply then put a card with {_count(card)} under it with ask_user. The card is still open: the user '
                'has not answered it and still can. The card:\n\n' + _card(card) + '\n\nTheir message:\n' + text)
    return text
