# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Passages quoted in a new message (Reply, in the web app): passages of the Assistant's replies, and passages of text
files shown in the viewer beside the conversation.

In a conversation the user selects a passage of an earlier reply, or of a text file open in the viewer, may comment on
it, and sends it with the next message; several passages can go with one message. The request carries each one as
{'reply': the reply's index in the transcript, 'text': the passage as the interface showed it (formulas as their TeX),
'comment': the user's words about it, possibly empty}, or for a file {'file': its path under the interface root,
'start', 'end': [line, column] bounds as notes.checked_selections takes them, 'text', 'comment'} (`checked`, then
`check_replies` against the transcript). The transcript keeps the message as typed and the quotes beside it (the user
item's `quotes`). The routing step, the Assistant and its workers read the message with the quotes before it
(`request`): that text is the turn's query, so it stays in the conversation's history for later turns and a paused
turn resumes with it. A passage of a file is given with where it is in the file as saved when the turn starts
(notes.locate), or said to be no longer in it.

In the desktop app, a passage can also come from the folder linked to the conversation. The request then carries only
{'receipt', 'comment'}: the runtime found the passage in that folder as the message was sent (square_folder.py), and
gives it back here with `folder`, the revision of the link, and `folder_name`. Such a path is never read in the
workspace.
"""
import json

from . import notes

# Set by the desktop runtime: the passage of the linked folder kept for a conversation under a receipt, or None. Elsewhere there are none.
linked = None

REPLY_KEYS = {'reply', 'text', 'comment'}
FILE_KEYS = {'file', 'start', 'end', 'text', 'comment'}


def _file_quote(item, comment):
    file = item['file']
    if not isinstance(file, str) or not file.strip('/') or len(file) > 1000:
        raise ValueError("A quote's file is a path under the interface root")
    passage = notes.checked_selections([{key: item[key] for key in ('start', 'end', 'text')}])[0]
    return {'file': file.strip('/'), **passage, 'comment': comment.strip()}


def checked(value, chat=None):
    """The quotes of a request, or None: a nonempty list of {'reply', 'text', 'comment'} or {'file', 'start', 'end',
    'text', 'comment'}. `chat`: the conversation it is for. Raises ValueError for a malformed one."""
    if value is None:
        return None
    if not isinstance(value, list) or not value:
        raise ValueError('quotes is a nonempty list')
    out = []
    for item in value:
        keys = set(item) if isinstance(item, dict) else set()
        comment = item.get('comment', '') if keys else ''
        if not isinstance(comment, str):
            raise ValueError("A quote's comment is text")
        if linked is not None and 'receipt' in keys <= {'receipt', 'comment'}:
            found = linked(chat, item['receipt']) if isinstance(item['receipt'], str) else None
            if found is None:
                raise ValueError('A passage of the linked folder could not be checked. Send the message again.')
            out.append({**found, 'comment': comment.strip()})
            continue
        if {'file', 'start', 'end', 'text'} <= keys <= FILE_KEYS:
            out.append(_file_quote(item, comment))
            continue
        if not {'reply', 'text'} <= keys <= REPLY_KEYS:
            raise ValueError('A quote is an object with reply, text and comment, or file, start, end, text and comment')
        reply, text = item['reply'], item['text']
        if type(reply) is not int or reply < 0:
            raise ValueError("A quote's reply is the index of a reply in the conversation")
        if not isinstance(text, str) or not text.strip():
            raise ValueError('A quote holds the text of a passage')
        out.append({'reply': reply, 'text': text.strip(), 'comment': comment.strip()})
    return out


def check_replies(transcript, quotes):
    """Refuses quotes of replies that do not point at a reply of the Assistant in this conversation's transcript."""
    for quote in quotes or ():
        if 'file' in quote:
            continue
        index = quote['reply']
        item = transcript[index] if index < len(transcript) else None
        if not item or item.get('role') != 'assistant' or not item.get('content'):
            raise ValueError('A quoted passage is not from a reply of this conversation.')


def _quoted(text):
    return '\n'.join('> ' + line if line else '>' for line in text.split('\n'))


def _lines(start, end):
    return f'line {start}' if start == end else f'lines {start}-{end}'


# Read in the comparison of two versions that Git has: `version` of a quote, given by the desktop runtime.
_VERSIONS = {
    'changes:before': 'of its version before the changes not staged yet (the file on disk differs)',
    'staged:before': 'of its version in the last commit (the file on disk may differ)',
    'staged:after': 'of its staged version (the file on disk may differ)',
}


def _where(quote, read):
    """Where a quoted passage of a file is: its file, and its lines in the file as saved now (`read(path)`: the file's
    text, or None when it cannot be read, and its path as the model's tools name it)."""
    if 'folder' in quote:
        return (f'from the file {json.dumps(quote["file"], ensure_ascii=False)} of the linked folder '
                f'{json.dumps(quote["folder_name"], ensure_ascii=False)}, '
                f'{_lines(quote["start"][0], quote["end"][0])} ' + _VERSIONS.get(quote.get('version'), 'as saved when the user sent this message'))
    text, path = read(quote['file']) if read else (None, quote['file'])
    if text is None:
        return f'from the file {path} ({_lines(quote["start"][0], quote["end"][0])} when quoted; '\
               'the file cannot be read now)'
    found, _missing = notes.locate(text, [quote])
    if not found:
        return f'from the file {path} (no longer in the file as saved: it changed after the user quoted it)'
    return f'from the file {path}, {_lines(found[0]["start"][0], found[0]["end"][0])} as saved'


def request(content, quotes, read=None):
    """The message as the planners read it: the quoted passages, each with where it comes from and the user's comment,
    then what the user wrote. Without quotes, the message itself. `read(path)`: the text of a quoted file as saved now
    (None when it cannot be read) and its path as the model's tools name it, to say where its passage is."""
    if not quotes:
        return content
    count = len(quotes)
    replies, files = sum('file' not in q for q in quotes), sum('file' in q for q in quotes)
    sources = ' and '.join(part for part in ('of your earlier replies in this conversation' if replies else '',
                                             ('of a file' if files == 1 else 'of files') if files else '') if part)
    commented = any(q['comment'] for q in quotes)
    parts = [f'The user quotes {"a passage" if count == 1 else f"{count} passages"} {sources}'
             f'{", with their comments" if commented else ""}. '
             'Read their message in the light of '
             f'{"it" if count == 1 else "them"}.'
             # The user's comments are their request as much as their message: each asked question gets its answer, each
             # asked change is made, and a message that refers to the comments as a whole leaves none of them out.
             + (' Each comment is their own words about its passage and part of their request, as if typed in their '
                'message: a question in a comment asks for an answer, a change it asks for is to be made. When their '
                'message refers to the comments as a whole, it asks for every one of them.' if commented else '')]
    for number, quote in enumerate(quotes, 1):
        where = ', ' + _where(quote, read) if 'file' in quote else ''
        parts.append((f'Passage {number}{where}:\n' if count > 1 else f'Passage{where}:\n') + _quoted(quote['text'])
                     + (f'\nTheir comment on it: {quote["comment"]}' if quote['comment'] else ''))
    if any('folder' in q for q in quotes):
        parts.append('The linked folder is the one linked to this conversation when this message was sent. A file of the '
                     'same name in the Square workspace, or in a folder linked later, is another file.')
    parts.append('Their message:\n' + content)
    return '\n\n'.join(parts)
