# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Inventory pinned bibliography inputs by source and character range, without deciding what they cite."""

import re

from .ledger import MAX_FILE_BYTES


_BLOCK = re.compile(r'(?<![\w.])@\s*([a-zA-Z][\w-]*)\s*[{(]|(?:^|(?<=[})]))[ \t]*%[^\n]*|'
                    r'\\(?:begin\{thebibliography\}(?:\{[^{}\n]*\})?|end\{thebibliography\})', re.M)
_LABEL = re.compile(r'\\bibitem\s*(?:\[[^\]\n]*\]\s*)?\{([^{}\n]+)\}|'
                    r'(?<!\S)\[([^\s\[\]]+)\](?=\s|$)|^[ \t]*(?:\((\d+)\)|(\d+)[.)])(?=\s|$)', re.M)
_SPACE = re.compile(r'(?:\s+|%[^\n]*)*')
_KEY = re.compile(r'([^,\s(){}=]+)\s*,')
_FIELD = re.compile(r'([\w.-]+)\s*=')
_BARE = re.compile(r'[\w.:-]+')
_DELIMITER = re.compile(r'\\.|[{}()"]')


class _BibTeX:
    """String definitions and error recovery stay local to each source."""

    def __init__(self, text):
        self.text = text
        self.strings = {}
        self.expanded = 0
        self.unclosed = set()
        self.comments = []

    def _literal_end(self, start):
        """Quoted values may contain braced TeX with its own quotes."""
        close = {'"': '"', '{': '}', '(': ')'}
        stack = [start]
        for token in _DELIMITER.finditer(self.text, start + 1):
            c, pos = token[0], token.start()
            if pos in self.unclosed:
                break
            opener = self.text[stack[-1]]
            if c == close[opener]:
                stack.pop()
                if not stack:
                    return token.end()
            elif c == '{' or c == '(' and opener == '(':
                stack.append(pos)
            elif c == '}':
                break
        # A long run of malformed entries should not rescan the whole remaining file for every opener.
        self.unclosed.update(stack)
        raise ValueError('Unclosed BibTeX value')

    def _skip(self, pos):
        space = _SPACE.match(self.text, pos)
        self.comments.extend(re.findall(r'%([^\n]*)', space[0]))
        return space.end()

    def _value(self, pos):
        parts = []
        while True:
            pos = self._skip(pos)
            if self.text.startswith(('"', '{'), pos):
                end = self._literal_end(pos)
                parts.append(self.text[pos + 1:end - 1])
            else:
                token = _BARE.match(self.text, pos)
                if not token:
                    raise ValueError('Missing field value')
                name, end = token[0], token.end()
                if name.isdecimal():
                    parts.append(name)
                else:
                    # Repeated @string concatenation can grow exponentially beyond the saved file format.
                    value, size = self.strings.get(name.lower(), (None, 0))
                    if self.expanded + size > MAX_FILE_BYTES:
                        raise ValueError('String expansion cannot fit the saved job')
                    self.expanded += size
                    parts.append(value)
            pos = self._skip(end)
            if not self.text.startswith('#', pos):
                # An undefined macro leaves the original field visible in the source only.
                return (None if None in parts else ''.join(parts)), pos
            pos += 1

    def read(self, header):
        text = self.text
        self.comments, self.parsed = [], {}
        kind = header[1].lower()
        if kind in ('comment', 'preamble'):
            return self._literal_end(header.end() - 1), 'directive', '', {}
        close = '}' if text[header.end() - 1] == '{' else ')'
        pos = self._skip(header.end())
        key, fields = '', self.parsed
        if kind != 'string':
            label = _KEY.match(text, pos)
            if not label:
                raise ValueError('Missing citation key')
            key, pos = label[1], self._skip(label.end())
        while not text.startswith(close, pos):
            field = _FIELD.match(text, pos)
            if not field:
                raise ValueError(f'Expected a field or closing {close} after complete fields {list(fields)}')
            if field[1].lower() in fields:
                raise ValueError('Duplicate field')
            fields[field[1].lower()], pos = self._value(field.end())
            if text.startswith(',', pos):
                pos = self._skip(pos + 1)
            elif not text.startswith(close, pos):
                raise ValueError('Missing field separator')
        if kind == 'string':
            if len(fields) != 1:
                raise ValueError('Invalid string definition')
            name, value = fields.popitem()
            self.strings[name] = value, len(value.encode('utf-8')) if value else 0
            return pos + 1, 'directive', '', {}
        return pos + 1, 'bibtex', key, {name: v for name, v in fields.items() if v is not None}


def _lines(text, start, end):
    """Only structure defines boundaries. Let the reader join wrapped text or exclude instructions."""
    while start < end:
        newline = text.find('\n', start, end)
        stop = newline if newline >= 0 else end
        pos, key = start, ''
        for marker in _LABEL.finditer(text, start, stop):
            prefix = text[pos:marker.start()].strip()
            if prefix:
                yield pos, marker.start(), 'text', key, {}
            # Inline brackets can also be a citation inside the title or the user's request.
            # Keep their span addressable but let the reader join it to the preceding words.
            labelled = marker[1] or (pos == start and not prefix)
            pos, key = marker.start(), marker[marker.lastindex] if labelled else ''
        if text[pos:stop].strip():
            yield pos, stop, 'text', key, {}
        start = stop + 1


def _spans(bib):
    text = bib.text
    cursor = 0
    while header := _BLOCK.search(text, cursor):
        start = header.start()
        yield from _lines(text, cursor, start)
        if not header[1]:
            cursor = header.end()
            yield start, cursor, 'directive', '', {}
            continue
        try:
            cursor, kind, key, fields = bib.read(header)
        except ValueError as exc:
            # Never collect the fields of a later reference under the damaged entry's key.
            following = _BLOCK.search(text, header.end())
            end = following.start() if following else len(text)
            newline = text.find('\n', header.end(), end)
            cursor = newline if newline >= 0 else end
            label = _KEY.match(text, _SPACE.match(text, header.end(), cursor).end(), cursor)
            yield start, cursor, 'malformed', label[1] if label else '', {}, str(exc)
            continue
        yield start, cursor, kind, key, fields
    yield from _lines(text, cursor, len(text))


def inventory(sources):
    """Stable occurrence IDs, including duplicates. All ranges are half-open in the original pinned content."""
    rows = []
    for source in sources:
        bib = _BibTeX(source['content'])
        for start, end, kind, key, fields, *errors in _spans(bib):
            rows.append(dict(id=f'E{len(rows) + 1}', source=source['id'], start=start, end=end,
                             kind=kind, key=key, fields=fields))
            # Keep comments and recovered values for outbound privacy checks only.
            # Damaged fields must never serve as evidence of bibliographic agreement.
            if bib.comments:
                rows[-1]['comments'] = bib.comments
                bib.comments = []
            if kind == 'bibtex':
                unresolved = [k for k, v in bib.parsed.items() if v is None]
                if unresolved:
                    rows[-1]['unresolved_fields'] = unresolved
            if errors:
                rows[-1]['diagnostic'] = errors[0]
                if bib.parsed:
                    rows[-1]['recovered'] = {k: v for k, v in bib.parsed.items() if v}
    return rows
