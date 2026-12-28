# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Share identical message strings within one atomic chat file, never across files.

Version 2 keeps the first occurrence in place. Only the designated fields below
can refer to it. Nothing inside a user's text, a tool result or a model's JSON
is interpreted as a reference. Versions 5 and 6 use the same encodings as
1 and 2 while a conversation has unfinished work: its workers' state is in
their own files, which earlier versions do not know. Versions 3 and 4 marked
unfinished work saved inside the conversation, and are still read.
The in-memory format is always version 1.
"""
import codecs
import hashlib
import io
import json
import re


UNFINISHED = 4  # added to the version of a conversation with unfinished work
_SUFFIX = '_chat_ref'
# A reference carries the position among inline long strings and a checksum.
# Eight hex digits cover even one entry per byte of a 64 MiB chat. The position
# lets us verify only referenced text, skipping large unrelated messages.
_INDEX = 8
_OVERHEAD = len(_SUFFIX) + _INDEX + 2 * hashlib.sha256().digest_size


def json_text(data):
    """Keep sparse Unicode from widening the whole JSON input to two or four bytes per character.

    Only the temporary input to json.loads changes. Use ordinary UTF-8 decoding
    for dense text, where JSON escapes would cost more than a buffer of extra space.
    """
    if len(data) <= io.DEFAULT_BUFFER_SIZE or data.isascii():
        return data.decode('utf-8')

    def escape(match):
        return json.encoder.encode_basestring_ascii(match[0])[1:-1]

    parts = []
    remaining = io.DEFAULT_BUFFER_SIZE
    blocks = (data[i:i + io.DEFAULT_BUFFER_SIZE] for i in range(0, len(data), io.DEFAULT_BUFFER_SIZE))
    for block in codecs.iterdecode(blocks, 'utf-8'):
        # Latin-1 already fits in a one-byte Python string. Count wider
        # characters without altering any of the input.
        if not block.isascii() and len(block.encode('latin-1', 'ignore')) < len(block):
            # Never turn an invalid backslash followed by a non-ASCII character into a valid escape.
            previous = parts[-1][-1:] if parts else ''
            if re.search(r'\\[^\x00-\xff]', previous + block):
                break
            escaped = re.sub(r'[^\x00-\xff]+', escape, block)
            remaining -= len(escaped) - len(block)
            if remaining < 0:
                break
            block = escaped
        parts.append(block)
    else:
        return ''.join(parts)
    parts.clear()
    return data.decode('utf-8')


def _map_text(chat, convert):
    """Visit in a fixed order independent of the order of object keys.
    Copy only the containers on the path to message text, never change the caller's state."""
    def messages(owner, key):
        if isinstance(owner.get(key), list):
            owner[key] = [convert(item, 'content') if isinstance(item, dict) else item for item in owner[key]]

    def chain(state):
        if not isinstance(state, dict):
            return state
        state = convert(state, 'answer').copy()
        messages(state, 'history')
        messages(state, 'messages')
        return state

    chat = chat.copy()
    messages(chat, 'history')
    messages(chat, 'transcript')
    if 'assistant_state' in chat:
        chat['assistant_state'] = chain(chat['assistant_state'])
    if isinstance(chat.get('chains'), dict):
        # Choose the canonical text deterministically without changing chain order.
        chains = chat['chains'] = chat['chains'].copy()
        for key in sorted(chains):
            chains[key] = chain(chains[key])
    return chat


def _fingerprint(text):
    """SHA-256 of the UTF-8 text and the savings in JSON bytes, without building another full message."""
    digest = hashlib.sha256()
    saved = -_OVERHEAD
    for start in range(0, len(text), io.DEFAULT_BUFFER_SIZE):
        piece = text[start:start + io.DEFAULT_BUFFER_SIZE]
        digest.update(piece.encode())
        saved += len(json.encoder.encode_basestring(piece).encode()) - 2
    return digest.hexdigest(), saved


def _replace(item, field, key, value):
    # Preserve the order used when reconstructing a delegated prompt.
    return {key if name == field else name: value if name == field else current for name, current in item.items()}


def pack(chat):
    """Return the on-disk object and how many bytes the original JSON needs in addition."""
    positions = {}
    fingerprints = {}
    saved = 0
    collision = False

    def share(item, field):
        nonlocal saved, collision
        if field + _SUFFIX in item:
            collision = True
        text = item.get(field)
        if not isinstance(text, str) or len(text) <= _OVERHEAD:
            return item
        if text not in positions:
            positions[text] = f'{len(positions):0{_INDEX}x}'
            return item
        index = positions[text]
        if index not in fingerprints:
            fingerprints[index] = _fingerprint(text)
        digest, delta = fingerprints[index]
        saved += delta
        return _replace(item, field, field + _SUFFIX, index + digest)

    packed = _map_text(chat, share)
    if not saved or collision:
        return chat, 0
    packed['version'] = 2
    return packed, saved


def unpack(chat, size, limit):
    """Validate references and bound the restored JSON before any consumer can expand it."""
    if isinstance(chat, dict) and chat.get('version') in (3, 4, 5, 6):
        chat = dict(chat, version=2 - chat['version'] % 2)
    if not isinstance(chat, dict) or chat.get('version') != 2:
        return chat, size
    texts = {}
    fingerprints = {}

    def restore(item, field):
        nonlocal size
        key = field + _SUFFIX
        if key in item:
            ref = item[key]
            if field in item or not isinstance(ref, str) or ref[:_INDEX] not in texts:
                raise ValueError('Invalid saved conversation text reference')
            index = ref[:_INDEX]
            text = texts[index]
            if index not in fingerprints:
                fingerprints[index] = _fingerprint(text)
            digest, delta = fingerprints[index]
            if ref[_INDEX:] != digest:
                raise ValueError('Damaged saved conversation text')
            size += delta
            if size > limit:
                raise ValueError('Restored conversation exceeds the size limit')
            return _replace(item, key, field, text)
        text = item.get(field)
        if isinstance(text, str) and len(text) > _OVERHEAD:
            texts[f'{len(texts):0{_INDEX}x}'] = text
        return item

    restored = _map_text(chat, restore)
    restored['version'] = 1
    return restored, size
