# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Passages of the Assistant's replies quoted in a new message (Reply, in the web app).

In a conversation the user selects a passage of an earlier reply, may comment on it, and sends it with the next
message; several passages can go with one message. The request carries each one as {'reply': the reply's index in the
transcript, 'text': the passage as the interface showed it (formulas as their TeX), 'comment': the user's words about
it, possibly empty} (`checked`, then `check_replies` against the transcript). The transcript keeps the message as typed
and the quotes beside it (the user item's `quotes`). The routing step, the Assistant and its workers read the message
with the quotes before it (`request`): that text is the turn's query, so it stays in the conversation's history for
later turns and a paused turn resumes with it.
"""


def checked(value):
    """The quotes of a request, or None: a nonempty list of {'reply', 'text', 'comment'}. Raises ValueError for a
    malformed one."""
    if value is None:
        return None
    if not isinstance(value, list) or not value:
        raise ValueError('quotes is a nonempty list')
    out = []
    for item in value:
        if not isinstance(item, dict) or not {'reply', 'text'} <= set(item) <= {'reply', 'text', 'comment'}:
            raise ValueError('A quote is an object with reply, text and comment')
        reply, text, comment = item['reply'], item['text'], item.get('comment', '')
        if type(reply) is not int or reply < 0:
            raise ValueError("A quote's reply is the index of a reply in the conversation")
        if not isinstance(text, str) or not text.strip():
            raise ValueError('A quote holds the text of a passage')
        if not isinstance(comment, str):
            raise ValueError("A quote's comment is text")
        out.append({'reply': reply, 'text': text.strip(), 'comment': comment.strip()})
    return out


def check_replies(transcript, quotes):
    """Refuses quotes that do not point at a reply of the Assistant in this conversation's transcript."""
    for quote in quotes or ():
        index = quote['reply']
        item = transcript[index] if index < len(transcript) else None
        if not item or item.get('role') != 'assistant' or not item.get('content'):
            raise ValueError('A quoted passage is not from a reply of this conversation.')


def _quoted(text):
    return '\n'.join('> ' + line if line else '>' for line in text.split('\n'))


def request(content, quotes):
    """The message as the planners read it: the quoted passages, each with the user's comment, then what the user
    wrote. Without quotes, the message itself."""
    if not quotes:
        return content
    count = len(quotes)
    parts = [f'The user quotes {"a passage" if count == 1 else f"{count} passages"} of your earlier replies '
             f'in this conversation{", with their comments" if any(q["comment"] for q in quotes) else ""}. '
             'Read their message in the light of '
             f'{"it" if count == 1 else "them"}.']
    for number, quote in enumerate(quotes, 1):
        parts.append((f'Passage {number}:\n' if count > 1 else 'Passage:\n') + _quoted(quote['text'])
                     + (f'\nTheir comment on it: {quote["comment"]}' if quote['comment'] else ''))
    parts.append('Their message:\n' + content)
    return '\n\n'.join(parts)
