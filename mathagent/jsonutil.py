# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Decode model JSON without depending on provider grammar support.

Extraction tolerates prose, Markdown fences and thinking blocks. Consumers
still validate their own schemas; incomplete JSON is never invented.
"""
import json
import re



def readable(text):
    """Text as the user can read it when it holds characters that are not valid UTF-8 (the surrogates by which Python
    keeps the bytes of a name read from disk in another encoding): those bytes written as \\xNN."""
    try:
        return text.encode('utf-8', 'surrogateescape').decode('utf-8', 'backslashreplace')
    except UnicodeEncodeError:
        return text.encode('utf-8', 'backslashreplace').decode('utf-8')


def utf8_json(value, error=ValueError, what='request'):
    """A request body as UTF-8 JSON. Text that is not valid UTF-8 cannot be sent: `error` says where, quoting the text
    around it as the user can read it, instead of failing inside the transport without naming it."""
    text = json.dumps(value, ensure_ascii=False)
    try:
        return text.encode('utf-8')
    except UnicodeEncodeError as exc:
        near = readable(text[max(0, exc.start - 60):exc.end + 60]).replace('\\n', ' ')
        raise error(f'This {what} holds text that is not valid UTF-8, often the name of a file saved in another '
                    f'encoding; renaming that file lets it be sent. The text: ...{near}...') from None

def _answer(text, *, allow_missing_open=False):
    """Remove reasoning outside quoted strings. A provider may omit the opening marker."""
    if '</think>' not in text and '<think>' not in text:
        return text
    parts, start, quoted = [], 0, False
    for token in re.finditer(r'\\.|"|</?think>', text, re.S):
        if token.start() < start:
            continue
        if token[0] == '"':
            quoted = not quoted
        elif not quoted and token[0] == '<think>':
            end = text.find('</think>', token.end())
            if end < 0:
                return ''.join(parts) + text[start:token.start()]
            parts.append(text[start:token.start()])
            start = end + len('</think>')
        elif not quoted and token[0] == '</think>' and allow_missing_open:
            parts.clear()
            start = token.end()
    return ''.join(parts) + text[start:]


def _decode(decoder, text):
    """Only an invalid escape needs recovery. JSON escapes can be intentional in any field."""
    try:
        return decoder.decode(text)
    except json.JSONDecodeError:
        repaired = _repair_latex(text)
        if repaired == text:
            raise
        return decoder.decode(repaired)


def loads_single(text):
    """One complete answer, allowing a preamble and a surrounding code fence.

    Multiple answers and a retraction after the JSON are ambiguous. Callers
    that make a workflow or verdict decision must reject them.
    """
    if not isinstance(text, str):
        raise TypeError('Expected JSON text')
    text = _answer(text)
    candidates = list(_objects(text))
    if len(candidates) != 1:
        raise ValueError('Expected exactly one complete JSON answer')
    candidate = candidates[0]
    end = text.find(candidate) + len(candidate)
    if text[end:].strip() not in ('', '```'):
        raise ValueError('Unexpected text after JSON answer')
    return loads_strict(candidate)


def loads_strict(text):
    """Decode the whole JSON value, sharing the model's TeX escape repair."""
    def unique_fields(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError('Duplicate JSON field: ' + key)
            value[key] = item
        return value
    decoder = json.JSONDecoder(strict=False, object_pairs_hook=unique_fields)
    return _decode(decoder, text)


def loads(text):
    if not isinstance(text, str):
        raise TypeError('Expected JSON text')
    text = _answer(text, allow_missing_open=True)
    decoder = json.JSONDecoder(strict=False)
    error, first_list = None, None
    for candidate in _objects(text):
        try:
            result = _decode(decoder, candidate)
        except ValueError as exc:
            error = exc
            continue
        if isinstance(result, dict):
            return result  # an object is the answer; "[0, 1]" in the prose before it is not
        if isinstance(result, list) and first_list is None:
            first_list = result
    if first_list is not None:
        return first_list
    raise ValueError('No complete JSON value in model response') from error


def complete_fields(text):
    """The fields of a top-level JSON object that were written completely, in order, when the
    object itself was cut off (a length stop). An unfinished list keeps its complete items; any
    other unfinished value is left out: nothing is completed or invented."""
    if not isinstance(text, str):
        return {}
    text = _answer(text)
    start = text.find('{')
    if start == -1:
        return {}
    decoder, out, index = json.JSONDecoder(strict=False), {}, start + 1
    skip = re.compile(r'[\s,]*')
    try:
        while True:
            index = skip.match(text, index).end()
            if index >= len(text) or text[index] == '}':
                return out
            key, index = decoder.raw_decode(text, index)
            index = re.compile(r'\s*:\s*').match(text, index).end()
            try:
                value, index = decoder.raw_decode(text, index)
            except ValueError:
                if text.startswith('[', index) and isinstance(key, str):
                    items, index = [], index + 1
                    while True:
                        index = skip.match(text, index).end()
                        try:
                            item, index = decoder.raw_decode(text, index)
                        except ValueError:
                            break
                        items.append(item)
                    if items:
                        out[key] = items
                raise
            if isinstance(key, str):
                out[key] = value
    except (ValueError, AttributeError):
        return out


def _objects(text):
    """Yield complete outer candidates, never salvage an unfinished child."""
    offset = 0
    while match := re.search(r'[\{\[]', text[offset:]):
        start = offset + match.start()
        stack, quoted, escaped = [], False, False
        for index in range(start, len(text)):
            char = text[index]
            if quoted:
                if escaped:
                    escaped = False
                elif char == '\\':
                    escaped = True
                elif char == '"':
                    quoted = False
                continue
            if char == '"':
                quoted = True
            elif char in '{[':
                stack.append(char)
            elif char in '}]':
                if not stack or stack.pop() != ('{' if char == '}' else '['):
                    offset = index + 1
                    break
                if not stack:
                    yield text[start:index + 1]
                    offset = index + 1
                    break
        else:
            if text[start] == '[' and re.match(r'\[\s*[-+\w.\\^{}]+\s*,\s*[-+\w.\\^{}]+\s*\)', text[start:]):
                offset = start + 1  # a half-open interval such as [0,1) in prose, not unfinished JSON
                continue
            # A nested object may be complete while the containing JSON is not.
            # Its fields must never be promoted to a standalone verdict.
            return


def _repair_latex(text):
    """Escape invalid backslashes only. Mixed control escapes in a damaged field
    could be either TeX or formatting. Leave that answer invalid for the caller."""
    chunks, start = [], 0
    invalid = control = False
    for token in re.finditer(r'"|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})?', text):
        if token[0] == '"':
            invalid = control = False
        elif token[0] == '\\':
            invalid = True
            chunks.append(text[start:token.start()] + '\\')
            start = token.start()
        elif token[0][1] in 'bfnrt':
            control = True
        if invalid and control:
            return text
    return ''.join(chunks) + text[start:]
