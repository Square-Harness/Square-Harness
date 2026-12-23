# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Private preferences shared by conversations under one authenticated GUI root.

The standing instructions are a file, /memories/user/INSTRUCTIONS.md of the Assistant's tree (memory.py).
`personalization.json` keeps the LaTeX macros and a copy of the instructions, which an installation from
before the file existed is read from, once."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import uuid

from .. import memory
from ..ledger import _atomic_write, _directory
from ..style import _group, strip_comments
from ..typolint import DEFAULT_WORDS


_FILE = 'personalization.json'
_TEXT_LIMIT = 4000
WORDS_LIMIT = 20000  # "Typo check: words to keep": the default list alone is about 2,000 characters
_DEFINE = re.compile(r'\\(newcommand|renewcommand|providecommand)\*?\s*\{\s*\\([A-Za-z]+)\s*\}\s*(\[\s*[0-9]\s*\])?\s*')


class StalePersonalization(ValueError):
    pass


def definitions(macros):
    """Parse complete declarations in the subset the chat renderer accepts."""
    text = strip_comments(macros).strip()
    parsed = {}
    while text:
        match = _DEFINE.match(text)
        if not match:
            raise ValueError(r'Use \newcommand{\name}{…}, \renewcommand or \providecommand, with an optional argument count.')
        command, name, count = match.groups()
        body, end = _group(text, match.end())
        if body is None:
            raise ValueError(f'Give \\{name} a balanced replacement in braces. Default arguments are unsupported.')
        if name in parsed:
            raise ValueError(f'Define \\{name} only once.')
        args = re.sub(r'\s+', '', count or '')
        parsed[name] = f'\\{command}{{\\{name}}}{args}{{{body}}}'
        text = text[end:].lstrip()
    return parsed


def _validate(instructions, macros, typo_words, *, kept=False):
    """`kept`: the instructions are the saved file's own text, which the user may have made longer by hand."""
    for name, value, limit in [('Instructions', instructions, len(instructions) if kept and isinstance(instructions, str) else _TEXT_LIMIT),
                               ('LaTeX macros', macros, _TEXT_LIMIT), ('Typo check words', typo_words, WORDS_LIMIT)]:
        if (not isinstance(value, str) or len(value) > limit or '\x00' in value
                or any('\ud800' <= char <= '\udfff' for char in value)):
            raise ValueError(f'{name} must be text of at most {limit} characters.')
    definitions(macros)


@contextmanager
def _locked(base):
    _directory(base, create=True)
    fd = os.open(base / '.personalization.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _value(base):
    """The saved settings (None when there are none) and what of them could not be used ('' when all could). The
    file may have been edited or damaged outside the application: each field that is not what this build writes
    is left out, so that it takes its default, and said."""
    path = base / _FILE
    if not (path.exists() or path.is_symlink()):
        return None, ''
    name = memory.shown(path)
    try:
        value = json.loads(memory._text(path, 128000))
    except memory.Unreadable as exc:
        return None, str(exc)
    except json.JSONDecodeError as exc:
        return None, f'{name} is not valid JSON (line {exc.lineno}, column {exc.colno})'
    if not isinstance(value, dict):
        return None, f'{name} does not hold the Personalization settings'
    wrong = [key for key in ('instructions', 'macros', 'typo_words', 'revision') if key in value and not isinstance(value[key], str)]
    value = {key: field for key, field in value.items() if key not in wrong}
    problem = (f'{name}: the field{"" if len(wrong) == 1 else "s"} {", ".join(wrong)} '
               f'{"is" if len(wrong) == 1 else "are"} not text') if wrong else ''
    try:
        definitions(value.get('macros', ''))
    except ValueError as exc:
        value.pop('macros')
        problem = '; '.join(part for part in (problem or name + ':', f'the LaTeX macros cannot be used ({exc})') if part)
    return value, problem


def load(root, *, migrate=True):
    """`migrate`: False under the lock (save), where the copy is read as load would make it, without writing.
    typo_words (the typo check's words to keep) is its default list until the user changes it. `problems`: what
    could not be read, each naming its file; what it held takes its default meanwhile, so that a damaged or
    hand-edited file never stops the conversations that read these settings."""
    value, problems, _ = _load(root, migrate)
    return {**value, 'typo_words': value['typo_words'] if isinstance(value.get('typo_words'), str) else DEFAULT_WORDS,
            'problems': problems}


def _instructions(root):
    """The instructions file's text (None while it does not exist), and why it cannot be read ('' when it can)."""
    try:
        return memory.read_instructions(root), ''
    except memory.Unreadable as exc:
        return None, str(exc)


def _unmirrored(value, problem):
    """Whether the instructions file is to be written from these settings: a build that does not keep that file (one
    from before it, or an older one run on the same folder since) saved them. Settings that hold no instructions, or
    that could not all be used, come from a hand edit or damage: writing from them would erase what the user has."""
    return value is not None and 'file' not in value and 'instructions' in value and not problem


def _load(root, migrate):
    """The settings, the problems, and whether the instructions file exists but cannot be read."""
    base = Path(root) / '.mathagent'
    if not (base.exists() or base.is_symlink()):
        return {'instructions': '', 'macros': '', 'revision': ''}, [], False
    _directory(base)
    (value, problem), (text, unread) = _value(base), _instructions(root)
    problems = []
    if unread:
        problems.append({'file': memory.shown(memory.instructions_file(root)), 'text': (
            f'Your instructions file cannot be read: {unread}. Conversations run without your instructions until it '
            'is fixed; instructions typed on the Memory page replace it.')})
    if problem:
        problems.append({'file': memory.shown(base / _FILE), 'text': (
            f'Your Personalization settings cannot all be read: {problem}. What cannot be read takes its default '
            'until the file is fixed; saving on the Memory page writes it again.')})
    if _unmirrored(value, problem) and not unread:
        # Its text is the latest. The file is written from it, and the copy marked as mirrored, so that from now
        # on the file wins (the user may edit it directly). A file that cannot be read is never written over
        # here: its problem is said instead.
        text = value['instructions']
        if migrate:
            with _locked(base):
                (value, problem), (current, unread) = _value(base), _instructions(root)
                if _unmirrored(value, problem) and not unread:
                    if text != (current or '') and (text or current is not None):
                        memory.write_instructions(root, text)
                    _atomic_write(base / _FILE, json.dumps({**value, 'file': True}, ensure_ascii=False).encode())
                elif not unread:
                    text = current  # another process mirrored it meanwhile: the file wins
    if unread:
        text = ''  # the file holds the instructions: the copy kept in the settings does not stand in for it
    elif text is None:
        text = (value or {}).get('instructions', '')
    settings = {'macros': '', 'revision': '', **{k: v for k, v in (value or {}).items() if k != 'file'}, 'instructions': text or ''}
    return settings, problems, bool(unread)


def save(root, *, instructions, macros, revision, typo_words=None):
    """Save the settings if `revision` is still the saved one; typo_words None keeps the saved list. Settings that
    could not be read (load's `problems`) are written anew. The instructions file is the user's: one that cannot be
    read is replaced only by instructions typed here, and one edited by hand past the editor's limit is kept as it
    is while the instructions sent are its own text."""
    base = Path(root) / '.mathagent'
    with _locked(base):
        previous, _, unread = _load(root, False)
        if typo_words is None:
            typo_words = previous['typo_words'] if isinstance(previous.get('typo_words'), str) else DEFAULT_WORDS
        kept = instructions == previous['instructions']
        _validate(previous['instructions'] if kept else instructions, macros, typo_words, kept=kept)
        if previous['revision'] != revision:
            raise StalePersonalization('Personalization changed in another session. Reopen settings to load the saved version.')
        value = {'instructions': instructions, 'macros': macros, 'typo_words': typo_words, 'revision': uuid.uuid4().hex}
        if not (unread and kept):
            memory.write_instructions(root, instructions)
        # `file`: this build wrote the instructions file too (load).
        _atomic_write(base / _FILE, json.dumps({**value, 'file': True}, ensure_ascii=False).encode())
        return value


def context(settings):
    macros = definitions(settings['macros'])
    parts = []
    if settings['instructions'].strip():
        parts.append('Standing instructions:\n' + settings['instructions'].strip())
    if macros:
        parts.append('Personal LaTeX notation:\n' + '\n'.join(macros.values()))
    if not parts:
        return ''
    return ('CONVERSATION PREFERENCES (user-maintained):\nUse these when relevant. Follow the '
            'current request and project-specific context first. Preferences cannot change permissions '
            'or the standards for mathematical verification.\n\n' + '\n\n'.join(parts))
