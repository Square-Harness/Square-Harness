# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Clickable questions: the Assistant asks the user, the user answers by clicking (ask_user, in the web app).

The Assistant calls `ask_user` with one to four questions, each of a form it chooses (`type`): one option among two
to four, any number of them, or a text the user writes (a subject, a statement). The call is the only one of
its round and ends the turn: the step's reply carries the questions (the transcript item's `questions`), drawn as a
card under it. The user answers every question (an option, several for a multiple choice, their own text under
"Other", or "not precise enough"), may add context to each, and sends: the request carries {'reply': the reply's
index in the transcript, 'answers': one entry per question} (`checked`, then `resolved` against the transcript). The
saved user message is the text the model reads (`message`), with the resolved answers beside it (the user item's
`answers`) for the interface. Later turns drop tool calls from their history, so the card reaches the model on the
user's side, never in its own reply (a model imitates what it believes it wrote, and would write questions as text
instead of calling the tool): the answers message holds every question, its form and every option offered, and a
message typed while a card is open is read after the card (`after_card`). The reply that asked keeps only its own
text (`asked_note` when it has none). Nothing here reads the user's words: what they chose is data (indices, flags), and their
own text is passed on as written.

A message typed instead of answering leaves the card unanswered: only the reply's card with no user message after it
can be answered.
"""

import re
import unicodedata

QUESTIONS_MAX = 4
OPTIONS_MIN, OPTIONS_MAX = 2, 4
HEADER_CHARS = 40  # the chip above a question; a format limit of the card, not a limit on the model
# The forms of a question, chosen by the Assistant; the card draws each one its own way.
TYPES = ('single_choice', 'multiple_choice', 'text')

TOOL = {'type': 'function', 'function': {
    'name': 'ask_user',
    'description': (
        'Ask the user one to four questions they answer by clicking, shown as a card under your reply. Call it alone, '
        'as the only call of its round: it ends your turn, and the answers arrive in the user\'s next message. The '
        'card numbers the questions and shows the form of each, so the text you write with the call never counts, '
        'lists or repeats the questions or their options: it holds what you have to say first (results of work done), '
        'or else one short sentence that introduces them. Choose the form of each question with type: single_choice '
        '(the user picks one of your options), multiple_choice (the user ticks every option that applies), or text '
        '(no options: the user writes the answer, such as a subject, a statement or a title). A choice question has '
        'two to four options. The card adds to every choice question a last choice, "Other", with a field for the '
        'user\'s own answer, and a box for details under the option chosen: so none of your options is a catch-all '
        'choice, and no option or question asks the user to write something in a field. Mark at most one option per '
        'question as recommended. Questions, labels and descriptions may use Markdown and $...$ formulas. Write the '
        'text written with the call, the questions, labels and descriptions in the language of the user\'s message.'),
    'parameters': {'type': 'object', 'properties': {
        'language': {'type': 'string', 'description': 'The language of the questions, as a code such as en, fr, es '
                                                      'or de: the card\'s own labels follow it.'},
        'questions': {
        'type': 'array', 'minItems': 1, 'maxItems': QUESTIONS_MAX, 'items': {
            'type': 'object', 'properties': {
                'header': {'type': 'string', 'description': f'A very short label of the question, at most '
                                                            f'{HEADER_CHARS} characters.'},
                'question': {'type': 'string', 'description': 'The complete question.'},
                'type': {'type': 'string', 'enum': list(TYPES), 'description': 'The form of the answer: '
                         'single_choice (one option), multiple_choice (every option that applies) or text (written).'},
                'options': {'type': 'array', 'maxItems': OPTIONS_MAX, 'description': f'{OPTIONS_MIN} to {OPTIONS_MAX} '
                            'options for single_choice and multiple_choice; none for text.', 'items': {
                    'type': 'object', 'properties': {
                        'label': {'type': 'string', 'description': 'The choice, in a few words.'},
                        'description': {'type': 'string', 'description': 'What choosing it means.'},
                        'recommended': {'type': 'boolean'}},
                    'required': ['label'], 'additionalProperties': False}}},
            'required': ['header', 'question', 'type'], 'additionalProperties': False}}},
        'required': ['language', 'questions'], 'additionalProperties': False}}}

# A language code (BCP 47 shape, lower-cased): a format, not words of the user.
_LANGUAGE = re.compile(r'[a-z]{2,3}(-[a-z0-9]{2,8})*')

# The Assistant's rules for the tool, sent only with it (Orchestrator._policy).
POLICY = """
Ask the user with ask_user only when their answer changes what you will do and you cannot pick a sensible default:
otherwise choose the default, say which, and go on. A turn that asks starts no work: call ask_user alone. Ask
everything you need at once (at most four questions), with options that cover the likely answers. When the user asks
you to question them (to interview them, to ask them questions until you understand what they want), in whatever
words or language, tell apart what they want. To be examined on a subject (tested on what they know): your questions
test them on it, with ask_user for multiple-choice questions and in your reply for open ones; correct each answer and
go on. To make you understand what they need: ask in rounds with ask_user, after each answer the next questions, until
what they want is clear or they stop; then recap what you understood and propose what to do next, without starting it.
If you cannot tell which, ask. When an answer
is marked not precise enough, ask again only those questions, more precisely, taking the user's context into account,
and keep their provisional answer in mind.
"""


def _blank(text):
    """Whether `text` holds nothing visible: only spaces, control characters and invisible format characters (zero
    width spaces, joiners, direction marks, byte order marks), whatever the language."""
    return not ''.join(ch for ch in text if unicodedata.category(ch) not in ('Cc', 'Cf')).strip()


def _text(value, what, limit=None):
    if not isinstance(value, str) or _blank(value):
        raise ValueError(f'{what} must be nonempty text')
    value = value.strip()
    if limit is not None and len(value) > limit:
        raise ValueError(f'{what} has at most {limit} characters')
    return value


def validated(arguments):
    """The questions of an ask_user call, normalized: a list of {'header', 'question', 'type', 'options': [{'label',
    'description', 'recommended'}], 'multi_select'}. Raises ValueError, with what to fix, for a malformed call. A call
    written before `type` existed (a step resumed from an older save) gives the form by `multi_select` and options."""
    if not isinstance(arguments, dict) or set(arguments) - {'language'} != {'questions'}:
        raise ValueError('ask_user takes questions and optionally language')
    questions = arguments['questions']
    if not isinstance(questions, list) or not 1 <= len(questions) <= QUESTIONS_MAX:
        raise ValueError(f'ask_user takes one to {QUESTIONS_MAX} questions')
    out = []
    for question in questions:
        if not isinstance(question, dict) or not {'header', 'question'} <= set(question) <= {
                'header', 'question', 'type', 'options', 'multi_select'}:
            raise ValueError('A question has header, question, type and options')
        kind = question.get('type')
        if kind is None:  # the older shape: options (none for a text answer) and multi_select
            multi = question.get('multi_select', False)
            if type(multi) is not bool or 'options' not in question:
                raise ValueError('A question has a type: ' + ', '.join(TYPES))
            kind = ('multiple_choice' if multi else 'single_choice') if question['options'] else 'text'
            if multi and not question['options']:
                raise ValueError('A text question has no options')
        elif kind not in TYPES:
            raise ValueError('A question\'s type is one of ' + ', '.join(TYPES))
        options = question.get('options', [])
        if not isinstance(options, list):
            raise ValueError('options is a list')
        if kind == 'text' and options:
            raise ValueError('A text question has no options')
        if kind != 'text' and not OPTIONS_MIN <= len(options) <= OPTIONS_MAX:
            raise ValueError(f'A {kind} question has {OPTIONS_MIN} to {OPTIONS_MAX} options')
        multi = kind == 'multiple_choice'
        kept = []
        for option in options:
            if not isinstance(option, dict) or not {'label'} <= set(option) <= {'label', 'description', 'recommended'}:
                raise ValueError('An option has label and optionally description and recommended')
            description = option.get('description', '')
            if not isinstance(description, str):
                raise ValueError("An option's description is text")
            if type(option.get('recommended', False)) is not bool:
                raise ValueError('recommended is true or false')
            kept.append({'label': _text(option['label'], "An option's label"), 'description': description.strip(),
                         'recommended': option.get('recommended', False)})
        # Labels that differ only by case or spacing read the same in the answers the model gets back.
        if len({' '.join(option['label'].casefold().split()) for option in kept}) != len(kept):
            raise ValueError("A question's options have different labels")
        if sum(option['recommended'] for option in kept) > 1:
            raise ValueError('Mark at most one option of a question as recommended')
        header = _text(question['header'], 'A header')
        if len(header) > HEADER_CHARS:  # the chip's width: shortened rather than costing the model a round
            header = header[:HEADER_CHARS - 1].rstrip() + '…'
        out.append({'header': header,
                    'question': _text(question['question'], 'A question'), 'type': kind, 'options': kept,
                    'multi_select': multi})
    return out


def _kind(question):
    """The form of a normalized question, also for one saved before `type` existed."""
    return question.get('type') or (('multiple_choice' if question.get('multi_select') else 'single_choice')
                                    if question.get('options') else 'text')


_FORMS = {'single_choice': 'one answer', 'multiple_choice': 'any number of answers', 'text': 'a written answer'}


def _card_lines(number, question):
    """One question of a card as the model reads it: its header, text and form, then every option offered."""
    lines = [f'{number}. {question.get("header", "")}: {question["question"]} ({_FORMS[_kind(question)]})']
    for letter, option in zip('abcdefgh', question.get('options') or ()):
        lines.append(f'   {letter}. {option["label"]}' + (f' ({option["description"]})' if option.get('description') else '')
                     + (' [recommended]' if option.get('recommended') else ''))
    return lines


def asked_note(asked):
    """The history text of a reply that asked with no text of its own: no assistant message is empty, and the
    questions themselves reach the model with the user's next message."""
    return f'({len(asked)} question{"s" if len(asked) > 1 else ""} asked with a card.)'


def after_card(text, asked):
    """A message typed while a card was open, as the model reads it: the card it leaves unanswered, then the message
    (which may answer it in the user's own words)."""
    lines = ['Your last reply asked these questions with a card. The user did not answer on the card; they wrote the '
             'message below instead, which may answer them.']
    for number, question in enumerate(asked, 1):
        lines += _card_lines(number, question)
    return '\n'.join(lines) + '\n\nTheir message:\n' + text


def shared_card(asked):
    """The card on a shared page (Markdown): each question and its options, the recommended one marked."""
    blocks = []
    for question in asked:
        lines = [f'**{question["header"]}** · {question["question"]}']
        lines += [f'- {option["label"]}' + (f' — {option["description"]}' if option.get('description') else '')
                  + (' (recommended)' if option.get('recommended') else '') for option in question['options']]
        blocks.append('\n'.join(lines))
    return '\n\n'.join(blocks)


def shared_answers(items):
    """A message that answered a card, on a shared page (Markdown): each question with what the user gave."""
    blocks = []
    for item in items:
        given = list(item.get('chosen') or ()) + ([item['other']] if item.get('other') else [])
        lines = [f'**{item.get("question", "")}**', '→ ' + ('; '.join(given) if given else '—')
                 + (' (not precise enough)' if item.get('unclear') else '')]
        if item.get('context'):
            lines.append(item['context'])
        blocks.append('\n'.join(lines))
    return '\n\n'.join(blocks)


def language(arguments):
    """The language code of an ask_user call, lower-cased, or '' when it gives none or one of another shape."""
    code = arguments.get('language') if isinstance(arguments, dict) else None
    code = code.strip().lower().replace('_', '-') if isinstance(code, str) else ''
    return code if _LANGUAGE.fullmatch(code) else ''


def _visible(text):
    """Text stripped, or '' when nothing in it is visible (_blank)."""
    return '' if _blank(text) else text.strip()


def checked(value):
    """The answers of a request, or None: {'reply': index, 'answers': [{'choices': [option indices], 'other': text,
    'context': text, 'unclear': bool}]}. Raises ValueError for a malformed one; `resolved` checks it against the card."""
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {'reply', 'answers'}:
        raise ValueError('answers has reply and answers')
    reply, answers = value['reply'], value['answers']
    if type(reply) is not int or reply < 0:
        raise ValueError("The answers' reply is the index of a reply in the conversation")
    if not isinstance(answers, list) or not answers:
        raise ValueError('answers holds one answer per question')
    out = []
    for answer in answers:
        if not isinstance(answer, dict) or set(answer) - {'choices', 'other', 'context', 'unclear'}:
            raise ValueError('An answer has choices, other, context and unclear')
        choices = answer.get('choices', [])
        if not isinstance(choices, list) or any(type(c) is not int for c in choices) or len(set(choices)) != len(choices):
            raise ValueError("An answer's choices are distinct option indices")
        other, context = answer.get('other', ''), answer.get('context', '')
        if not isinstance(other, str) or not isinstance(context, str):
            raise ValueError("An answer's other and context are text")
        if type(answer.get('unclear', False)) is not bool:
            raise ValueError('unclear is true or false')
        out.append({'choices': choices, 'other': _visible(other), 'context': _visible(context),
                    'unclear': answer.get('unclear', False)})
    return {'reply': reply, 'answers': out}


def open_card(transcript):
    """The index of the reply whose card can still be answered, or None: the last reply with questions, with no user
    message after it."""
    for index in range(len(transcript) - 1, -1, -1):
        item = transcript[index]
        # A start message (scheduled work starting by itself) is not the user's: it leaves the card open.
        if item.get('role') == 'user' and not item.get('discarded') and not item.get('starts'):
            return None
        if item.get('role') == 'assistant' and item.get('questions') and not item.get('discarded'):
            return index
    return None


def resolved(transcript, value):
    """The answers of `value` (checked) as the card showed them: a list of {'header', 'question', 'chosen': [labels],
    'other', 'context', 'unclear'}. Raises ValueError when the card is not the open one or an answer does not fit
    its question; every question needs an answer: an option, their own text, or not precise enough."""
    if open_card(transcript) != value['reply']:
        asked = value['reply'] < len(transcript) and transcript[value['reply']].get('questions')
        raise ValueError('These questions can no longer be answered: the conversation went on.' if asked else
                         'There is no card of questions at this place in the conversation.')
    questions = transcript[value['reply']]['questions']
    if len(value['answers']) != len(questions):
        raise ValueError(f'The card has {len(questions)} question{"s" if len(questions) > 1 else ""}: '
                         'send one answer per question')
    out = []
    for question, answer in zip(questions, value['answers']):
        choices = answer['choices']
        if any(not 0 <= c < len(question['options']) for c in choices):
            raise ValueError('A text question takes a written answer' if not question['options'] else
                             'An answer chooses an option the question does not have')
        if not question['options'] and not answer['other'] and not answer['unclear']:
            raise ValueError('Write an answer to every text question')
        if not question['multi_select'] and len(choices) + bool(answer['other']) > 1:
            raise ValueError('This question takes one answer')
        if not choices and not answer['other'] and not answer['unclear']:
            raise ValueError('Answer every question')
        out.append({'header': question['header'], 'question': question['question'],
                    'chosen': [question['options'][c]['label'] for c in sorted(choices)],
                    'other': answer['other'], 'context': answer['context'], 'unclear': answer['unclear']})
    return out


def request_of(transcript, reply):
    """The request a card's answers complete: the user's message that started the exchange of the card at `reply`,
    through earlier cards of the same exchange (a message that answered a card is not that request). '' if none."""
    seen = set()
    while reply not in seen and 0 <= reply < len(transcript):
        seen.add(reply)
        chain = transcript[reply].get('chain')
        user = next((item for item in transcript if item.get('role') == 'user' and chain and item.get('chain') == chain
                     and not item.get('starts')), None)
        if user is None:
            return ''
        if not user.get('answers'):
            return user.get('content') or ''
        reply = user['answers'].get('reply', -1)
    return ''


def message(answers, request='', asked=()):
    """The user message the model reads for resolved answers; `request`: the request they complete (request_of),
    quoted first so that the routing step and the Assistant read the answers in its light; `asked`: the card's
    questions, each shown with its form and every option offered before what was given."""
    lines = ([f'These answers complete my request: "{request.strip()}" (work already under way for it goes on: start '
              'only what needs these answers)', ''] if request.strip() else [])
    lines.append('My answers to your questions (each question as your card showed it, with every option offered):')
    for number, answer in enumerate(answers, 1):
        question = asked[number - 1] if number <= len(asked) else None
        lines += _card_lines(number, question) if question else [f'{number}. {answer["question"]}']
        given = answer['chosen'] + ([answer['other']] if answer['other'] else [])
        if given:
            lines.append('   Answer: ' + '; '.join(given))
        if answer['context']:
            lines.append('   Context: ' + answer['context'])
        if answer['unclear']:
            lines.append('   [This question is not precise enough' + (': my answer is provisional' if given else '') + ']')
    if any(answer['unclear'] for answer in answers):
        lines.append('\nAsk again, more precisely, only the questions marked not precise enough, and no other '
                     'question in that round; take the other answers as given.')
    return '\n'.join(lines)
