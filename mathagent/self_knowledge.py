# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What Square Harness can say about itself, read from its own user guide.

The guide (``docs/guide.md``, shipped as ``mathagent/guide.md``) is the one
description of the product: what it is, the skills and what each gives, how the
web app works, the limits. Nothing here restates it. The Assistant reads a
section with its ``read_guide`` tool when the user asks about Square Harness.
Without the guide (a partial install) every function returns an empty value and
the tool is not offered.
"""
from functools import lru_cache
from importlib.resources import files
from pathlib import Path
import re

from . import runtime

# One part of a section returned to the model: a long section (Write-up) is read in several calls.
PART_CHARS = 6000
HEADING = re.compile(r'^(#{2,3}) +(.+?)\s*$')


# Headings every copy of the guide has: a file without them is not the guide.
REQUIRED = ('What it is', 'The skills')


@lru_cache(maxsize=1)
def _guide():
    # ``mathagent/guide.md`` is a symbolic link to ``docs/guide.md``. A checkout without symbolic links (Windows by
    # default) holds instead a one-line file naming the target, which reads without error: it is passed over.
    for path in (files('mathagent').joinpath('guide.md'), Path(__file__).resolve().parent.parent / 'docs' / 'guide.md'):
        try:
            text = path.read_text(encoding='utf-8')
        except OSError:
            continue
        titles = {match[2] for match in map(HEADING.match, text.splitlines()) if match}
        if all(title in titles for title in REQUIRED):
            return runtime.instructions(text)
    return ''


@lru_cache(maxsize=1)
def sections():
    """The guide's ``##`` and ``###`` sections, in order: title -> its own text (subsections apart)."""
    found, title, lines, fenced = {}, None, [], False
    for line in _guide().splitlines():
        if line.startswith('```'):
            fenced = not fenced
        match = None if fenced else HEADING.match(line)
        if match:
            if title is not None:
                found.setdefault(title, '\n'.join(lines).strip())
            title, lines = match[2], []
        elif title is not None:
            lines.append(line)
    if title is not None:
        found.setdefault(title, '\n'.join(lines).strip())
    return found


def topics():
    return tuple(sections())


def _find(topic):
    """The section a model named: exact title first, then ignoring case, punctuation and a leading article."""
    known = sections()
    if topic in known:
        return topic

    def key(text):
        return re.sub(r'^(?:the|a|an) ', '', ' '.join(re.sub(r'[^a-z0-9]+', ' ', text.lower()).split()))
    wanted = key(topic)
    matches = [title for title in known if key(title) == wanted]
    return matches[0] if len(matches) == 1 else None


def _parts(text):
    """Whole paragraphs grouped into parts of at most PART_CHARS; a longer paragraph is divided between lines."""
    blocks = []
    for block in re.split(r'\n{2,}', text):
        lines = ''
        for line in block.splitlines():
            line = line[:PART_CHARS]
            if lines and len(lines) + 1 + len(line) > PART_CHARS:
                blocks.append(lines)
                lines = line
            else:
                lines = lines + '\n' + line if lines else line
        blocks.append(lines)
    parts, current = [], ''
    for block in blocks:
        if current and len(current) + 2 + len(block) > PART_CHARS:
            parts.append(current)
            current = block
        else:
            current = current + '\n\n' + block if current else block
    if current:
        parts.append(current)
    return parts or ['']


def read(topic, part=1):
    """One part of a guide section, for the model. Raises ValueError naming the sections on an unknown one."""
    title = _find(topic) if isinstance(topic, str) else None
    if title is None:
        raise ValueError('Unknown guide section. The sections are: ' + '; '.join(topics()))
    parts = _parts(sections()[title])
    if type(part) is not int or not 1 <= part <= len(parts):
        raise ValueError(f'The section {title!r} has parts 1 to {len(parts)}')
    return {'section': title, 'part': part, 'parts': len(parts), 'text': parts[part - 1]}


def available():
    return all(title in sections() for title in REQUIRED)
