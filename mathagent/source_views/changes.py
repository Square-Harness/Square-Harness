# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Pure text proposals. Only the caller can establish coverage, authorize writes or issue receipts."""

from bisect import bisect_left
from dataclasses import dataclass, field, replace
from difflib import SequenceMatcher
from hashlib import sha256
import json
import re
import unicodedata

from .contracts import identifier, path_valid


Image = tuple[bytes, int] | None
_NO_EOL = b'\\ No newline at end of file\n'
_HEADER = re.compile(rb'@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@(?: .*)?\n')


class Conflict(ValueError):
    def __init__(self, code, message, *paths):
        self.code = code
        self.paths = paths
        super().__init__(message)


def _digest(data):
    return 'sha256:' + sha256(data).hexdigest()


def _key(*values):
    return _digest(json.dumps(values, separators=(',', ':'), sort_keys=True).encode())


def _version(image):
    if image is None:
        return {'requires_absent': True}
    return {'digest': _digest(image[0]), 'mode': image[1]}


def _image(files, path):
    if path not in files:
        raise Conflict('missing_preimage', 'A full reading or verified absence is required.', path)
    image = files[path]
    if image is None:
        return None
    if (not isinstance(image, tuple) or len(image) != 2 or not isinstance(image[0], bytes)
            or type(image[1]) is not int or not 0 <= image[1] <= 0o777 or b'\0' in image[0]):
        raise Conflict('unsupported_format', 'Expected a regular UTF-8 file and ordinary permissions.', path)
    try:
        image[0].decode()
    except UnicodeError:
        raise Conflict('unsupported_format', 'Expected UTF-8 text.', path) from None
    return image


def _text(value, path):
    if not isinstance(value, str) or re.search(r'[\0\ud800-\udfff]', value):
        raise Conflict('unsupported_format', 'Expected UTF-8 text.', path)
    return value


def _lf(text):
    return text.replace('\r\n', '\n').replace('\r', '\n')


def _matcher(old, new):
    matcher = SequenceMatcher(None, old, new)
    if len(old) == len(new) and matcher.bpopular:
        # A repeated line can be suppressed as an anchor. In an aligned
        # replacement that can swallow distant independent edits and rewrite
        # unchanged separators. Anchoring by position also bounds repeated runs.
        return SequenceMatcher(None, list(enumerate(old)), list(enumerate(new)))
    return matcher


def _restore_format(original, revised, path):
    """Match the reader's LF display, carrying original separators across matching lines."""
    bom = original.startswith('\ufeff')
    text = original.removeprefix('\ufeff')
    if not text:
        return ('\ufeff' if bom else '') + revised
    revised = _lf(revised)
    if not revised:
        return '\ufeff' if bom else ''
    if text.endswith(('\n', '\r')) and not revised.endswith('\n'):
        revised += '\n'
    elif text and not text.endswith(('\n', '\r')):
        revised = revised.removesuffix('\n')
        if revised.endswith('\n'):
            raise Conflict('unsupported_format', 'Cannot preserve the missing final newline.', path)
    old = _lf(text).split('\n')
    new = revised.split('\n')
    endings = re.findall(r'\r\n?|\n', text)
    # A replaced line inherits its original ending. A new line inherits the
    # nearest local convention. U+2028 and similar characters are ordinary text.
    parts = ['\ufeff'] if bom else []
    for _, i, stop, j, end in _matcher(old, new).get_opcodes():
        for k in range(j, end):
            parts.append(new[k])
            if k + 1 < len(new):
                pos = min(i + k - j, max(i, stop - 1), len(endings) - 1)
                parts.append(endings[pos] if endings else '\n')
    return ''.join(parts)


def _splice(path, original, spans):
    """Translate display offsets to the original text. Never realign an unchanged prefix."""
    text = original.removeprefix('\ufeff')
    endings, positions, extra = [], [], [0]
    for match in re.finditer(r'\r\n?|\n', text):
        endings.append(match[0])
        positions.append(match.start() - extra[-1])
        extra.append(extra[-1] + len(match[0]) - 1)

    parts = ['\ufeff'] if original.startswith('\ufeff') else []
    offset = 0
    for start, stop, new in sorted(spans, key=lambda span: span[0]):
        first, end = bisect_left(positions, start), bisect_left(positions, stop)
        left, right = start + extra[first], stop + extra[end]
        if left < offset:
            raise Conflict('overlap', 'Overlapping edits must be combined.', path)
        parts.append(text[offset:left])
        # A new line inherits the separator at the edit or, at EOF, the preceding one.
        last = min(max(first, end - 1), len(endings) - 1)
        for i, line in enumerate(new.split('\n')):
            if i:
                parts.append(endings[min(first + i - 1, last)] if endings else '\n')
            parts.append(line)
        offset = right
    parts.append(text[offset:])
    result = ''.join(parts)
    if offset == len(text) and text and result.removeprefix('\ufeff'):
        if text.endswith(('\n', '\r')) and not result.endswith(('\n', '\r')):
            result += endings[-1]
        elif not text.endswith(('\n', '\r')) and result.endswith(('\n', '\r')):
            # Never trim a separator outside the final edit.
            if not spans[-1][2].endswith('\n'):
                raise Conflict('unsupported_format', 'Include the preceding line break in the final edit.', path)
            result = result.removesuffix('\r\n') if result.endswith('\r\n') else result[:-1]
            if result.endswith(('\n', '\r')):
                raise Conflict('unsupported_format', 'Cannot preserve the missing final newline.', path)
    return result.encode()


def _focused(path, text, edits):
    if not isinstance(edits, list) or not edits:
        raise Conflict('invalid', 'Specify a nonempty list of edits.', path)
    spans = []
    for item in edits:
        if not isinstance(item, dict) or set(item) != {'old', 'new'}:
            raise Conflict('invalid', 'An edit needs old and new text.', path)
        old, new = (_lf(_text(item[k], path)) for k in ('old', 'new'))
        first = text.find(old)
        if first < 0:
            raise Conflict('stale', 'The original text does not match the selected version.', path)
        if not old or text.find(old, first + 1) >= 0:
            raise Conflict('ambiguous', 'Supply enough context to match exactly once.', path)
        spans.append((first, first + len(old), new))
    # Python string offsets cannot split a UTF-8 character. All matches refer
    # to the same preimage, even if an earlier replacement changes the length.
    return sorted(spans)


def _lines(data):
    """Git lines are separated only by LF. Retain the exact preimage bytes."""
    lines = data.split(b'\n')
    return [s + b'\n' for s in lines[:-1]] + (lines[-1:] if lines[-1] else [])


def _quote(name, *, ascii_only=True):
    data = name.encode()
    if b'"' not in data and (not ascii_only or data.isascii()):
        return data
    data = data.replace(b'"', b'\\"')
    if ascii_only:
        data = re.sub(rb'[\x80-\xff]', lambda m: b'\\%03o' % m[0][0], data)
    return b'"' + data + b'"'


def _apply_diff(path, raw, patch, *, spans=None):
    """One file, exact offsets and context. No fuzzy matching or implicit destination."""
    invalid = Conflict('invalid_patch', 'Expected an exact unified diff for this file.', path)
    lines = _lines(patch)
    if not lines:
        raise invalid
    # Compare against both spellings produced by Git's core.quotePath.
    # A patch can never introduce its own target.
    names = [(_quote('a/' + path, ascii_only=flag), _quote('b/' + path, ascii_only=flag))
             for flag in (True, False)]
    if lines[0].startswith(b'diff --git '):
        if lines.pop(0) not in [b'diff --git ' + a + b' ' + b + b'\n' for a, b in names]:
            raise invalid
        if lines and re.fullmatch(rb'index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?\n', lines[0]):
            lines.pop(0)
    if lines and lines[0].startswith(b'--- '):
        if [line.removesuffix(b'\n').removesuffix(b'\t') for line in lines[:2]] not in [
                [b'--- ' + a, b'+++ ' + b] for a, b in names]:
            raise invalid
        lines = lines[2:]
    if not lines:
        raise invalid
    old, out = _lines(raw), []
    offset = pos = 0
    while pos < len(lines):
        match = _HEADER.fullmatch(lines[pos])
        if not match:
            raise invalid
        pos += 1
        a1, n, b1, m = (int(s or b'1') for s in match.groups())
        start = a1 - int(n != 0)
        if start < offset or start > len(old):
            raise Conflict('overlap', 'Invalid or overlapping patch ranges.', path)
        out.extend(old[offset:start])
        if b1 - int(m != 0) != len(out):
            raise invalid
        before, after = [], []
        block = None
        while pos < len(lines) and not lines[pos].startswith(b'@@'):
            line = lines[pos]
            pos += 1
            if line[:1] not in (b' ', b'+', b'-') or not line.endswith(b'\n'):
                raise invalid
            data = line[1:]
            if pos < len(lines) and lines[pos] == _NO_EOL:
                data = data[:-1]
                pos += 1
            if spans is not None:
                if line.startswith(b' '):
                    block = None
                else:
                    if block is None:
                        block = [start + len(before), start + len(before), []]
                        spans.append(block)
                    if line.startswith(b'-'):
                        block[1] += 1
                    else:
                        block[2].append(data)
            if line[0] != ord('+'):
                before.append(data)
            if line[0] != ord('-'):
                after.append(data)
        if len(before) != n or len(after) != m:
            raise invalid
        if before != old[start:start+n]:
            raise Conflict('stale', 'Patch context differs from the selected version.', path)
        out.extend(after)
        offset = start + n
    out.extend(old[offset:])
    if any(not s.endswith(b'\n') for s in out[:-1]):
        raise invalid
    return b''.join(out)


def _replace(path, raw, op):
    original = raw.decode()
    display = _lf(original.removeprefix('\ufeff'))
    if 'content' in op:
        revised = _text(op['content'], path).removeprefix('\ufeff')
        return _restore_format(original, revised, path).encode()
    if 'edits' in op:
        return _splice(path, original, _focused(path, display, op['edits']))
    patch = _text(op['patch'], path).encode()
    # Keep the ranges of the actual +/- groups. Context lines, including
    # repeated ones, must retain their exact bytes even inside the hunk.
    blocks, source = [], raw
    try:
        _apply_diff(path, source, patch, spans=blocks)
    except Conflict:
        blocks, source = [], display.encode()
        _apply_diff(path, source, patch.replace(b'\r\n', b'\n'), spans=blocks)
    offsets = [0]
    for i, line in enumerate(_lines(source)):
        text = line.decode() if i else line.decode('utf-8-sig')
        offsets.append(offsets[-1] + len(_lf(text)))
    spans = []
    for start, end, rows in blocks:
        text = _lf(b''.join(rows).decode())
        spans.append((offsets[start], offsets[end], text.removeprefix('\ufeff') if not start else text))
    return _splice(path, original, spans)


def _block(before, after, groups):
    for tag, i, stop, j, end in groups:
        rows = [(b' ', before[i:stop])] if tag == 'equal' else [(b'-', before[i:stop]), (b'+', after[j:end])]
        for prefix, lines in rows:
            for line in lines:
                yield prefix + line
                if not line.endswith(b'\n'):
                    yield b'\n' + _NO_EOL


def _span(start, stop):
    return (start + int(start != stop), stop - start)


@dataclass(frozen=True)
class Hunk:
    id: str
    old_range: tuple[int, int]
    new_range: tuple[int, int]
    old_context: tuple[int, int]
    new_context: tuple[int, int]
    context_digest: str
    body: bytes = field(repr=False)

    def shifted(self, shift):
        return replace(self, new_range=(self.new_range[0] + shift, self.new_range[1]),
                       new_context=(self.new_context[0] + shift, self.new_context[1]))

    def diff(self):
        start, n = self.old_context
        new, m = self.new_context
        return f'@@ -{start},{n} +{new},{m} @@\n'.encode() + self.body


def _hunks(key, raw, changed):
    old, new = _lines(raw), _lines(changed)
    for group in _matcher(old, new).get_grouped_opcodes(n=3):
        # A reference points at the changes. Only the Git header counts the outer context.
        first = group[1] if group[0][0] == 'equal' else group[0]
        last = group[-2] if group[-1][0] == 'equal' else group[-1]
        before, after = _span(first[1], last[2]), _span(first[3], last[4])
        data = b''.join(_block(old, new, group))
        digest = _digest(data)
        yield Hunk('hunk:' + _key(key, before, after, digest), before, after,
                   _span(group[0][1], group[-1][2]), _span(group[0][3], group[-1][4]), digest, data)


def _export(path, before, after, body):
    a, b = _quote('a/' + path), _quote('b/' + path)
    header = b'diff --git ' + a + b' ' + b + b'\n'
    if before is None or after is None:
        mode = (before or after)[1]
        header += b'new file mode ' if before is None else b'deleted file mode '
        header += b'100755\n' if mode & 0o100 else b'100644\n'
    if body:
        tab = b'\t' if b' ' in a else b''
        header += b'--- ' + (a + tab if before else b'/dev/null') + b'\n'
        header += b'+++ ' + (b + tab if after else b'/dev/null') + b'\n'
    return header + body


@dataclass(frozen=True)
class Operation:
    operation_id: str
    kind: str
    path: str
    to: str | None
    before: Image = field(repr=False)
    after: Image = field(repr=False)
    hunks: tuple[Hunk, ...]
    depends_on: tuple[str, ...]

    def options(self):
        if self.kind == 'edit':
            return [h.id for h in self.hunks]
        return [self.operation_id]

    def selected(self, ids):
        active = bool(ids.intersection(self.options()))
        if active and not ids.issuperset(self.depends_on):
            raise Conflict('missing_dependency', 'Select all prerequisite changes.', self.path)
        # Omitted earlier hunks change subsequent output coordinates.
        preview, chosen, shift = [], [], 0
        for original in self.hunks:
            h = original.shifted(shift)
            include = h.id in ids if self.kind == 'edit' else active
            preview.append(dict(id=h.id, diff=h.diff().decode(), selected=include,
                                old_range=h.old_range, new_range=h.new_range,
                                context_digest=h.context_digest, depends_on=self.depends_on))
            if include:
                chosen.append(h)
            elif self.kind == 'edit':
                shift += h.old_range[1] - h.new_range[1]
        if self.kind != 'edit':
            # A move, creation or deletion is always selected in its entirety,
            # including a change whose only effect is an empty file or a new name.
            display = ''.join(h['diff'] for h in preview)
            preview = [dict(id=self.operation_id, diff=display, selected=active, depends_on=self.depends_on,
                            context_digest=_digest(display.encode()),
                            old_range=_span(0, len(_lines(self.before[0]))) if self.before else (0, 0),
                            new_range=_span(0, len(_lines(self.after[0]))) if self.after else (0, 0))]
        body = b''.join(h.diff() for h in chosen)
        view = dict(operation_id=self.operation_id, kind=self.kind, path=self.path, to=self.to, hunks=preview,
                    additions=body.count(b'\n+'), deletions=body.count(b'\n-'))
        if not active:
            return None, view, b''
        raw = self.before[0] if self.before else b''
        data = _apply_diff(self.path, raw, body) if body else raw
        if len(chosen) == len(self.hunks) and data != (self.after[0] if self.after else b''):
            raise Conflict('invalid_patch', 'The patch failed its byte-exact round trip.', self.path)
        if self.to:
            deleted = b''.join(h.diff() for h in _hunks(self.operation_id, raw, b''))
            created = b''.join(h.diff() for h in _hunks(self.operation_id, b'', data))
            patch = (_export(self.path, self.before, None, deleted)
                     + _export(self.to, None, self.after, created))
        else:
            patch = _export(self.path, self.before, self.after, body)
        after = (data, self.after[1]) if self.after else None
        return replace(self, hunks=tuple(chosen), after=after), view, patch


@dataclass(frozen=True)
class Candidate:
    proposal_id: str
    selected_ids: tuple[str, ...]
    digest: str
    ordered_operations: tuple[Operation, ...]
    files: dict[str, Image] = field(repr=False)
    patch: bytes = field(repr=False)
    view: dict = field(repr=False)


@dataclass(frozen=True)
class Proposal:
    id: str
    description: str
    source_id: str
    task_id: str
    operations: tuple[Operation, ...]

    @property
    def base_versions(self):
        result = {op.path: _version(op.before) for op in self.operations}
        result.update((op.to, _version(None)) for op in self.operations if op.to)
        return result

    def select(self, ids=None):
        options = [key for op in self.operations for key in op.options()]
        if ids is None:
            ids = options
        if (not isinstance(ids, (tuple, list)) or not all(isinstance(s, str) for s in ids)
                or len(set(ids)) != len(ids) or set(ids) - set(options)):
            raise Conflict('invalid_selection', 'Select unique identifiers from this proposal.')
        selected = set(ids)
        ordered = tuple(key for key in options if key in selected)
        files, exports, rows, operations = {}, [], [], []
        for op in self.operations:
            change, row, patch = op.selected(selected)
            rows.append(row)
            if change:
                operations.append(change)
                exports.append(patch)
                files[change.to or change.path] = change.after
                if change.to:
                    files[change.path] = None
        patch = b''.join(exports)
        digest = _key(self.id, ordered, [(p, _version(f)) for p, f in files.items()], _digest(patch))
        return Candidate(self.id, ordered, digest, tuple(operations), files, patch,
                         dict(description=self.description, files=rows))


def _validate_paths(paths):
    seen = {}
    for path in paths:
        if not path_valid(path) or not path.isprintable():
            raise Conflict('unsafe_path', 'Use a safe relative path.')
        key = unicodedata.normalize('NFC', path).casefold()
        if key in seen:
            raise Conflict('collision', 'Two operations target the same path or an alias.', path, seen[key])
        seen[key] = path
    for key, path in seen.items():
        parts = key.split('/')
        if any('/'.join(parts[:end]) in seen for end in range(1, len(parts))):
            raise Conflict('collision', 'A target is also a parent of another target.', path)


def _proposal(description, source_id, task_id, entries):
    if not identifier(source_id) or not identifier(task_id) or not description.strip():
        raise Conflict('invalid', 'Specify the task, source and purpose of the changes.')
    keys = [_key(source_id, task_id, path, to, kind, _version(before), _version(after))
            for kind, path, to, before, after, _ in entries]
    ids = {path: 'operation:' + key for key, (_, path, *_) in zip(keys, entries)}
    _validate_paths([p for _, path, to, *_ in entries for p in ([path, to] if to is not None else [path])])
    groups, choices = {}, {}
    for key, (kind, path, _, before, after, _) in zip(keys, entries):
        hunks = tuple(_hunks(key, before[0] if before else b'', after[0] if after else b''))
        groups[path] = hunks
        choices[path] = [h.id for h in hunks] if kind == 'edit' else [ids[path]]
    ops = []
    for kind, path, to, before, after, deps in entries:
        dependencies = []
        for dep in deps:
            if dep == path or dep not in ids:
                raise Conflict('missing_dependency', 'Unknown prerequisite path.', path)
            dependencies.extend(choices[dep])
        ops.append(Operation(ids[path], kind, path, to, before, after, groups[path], tuple(dependencies)))
    return Proposal(_key(description, keys, [o.depends_on for o in ops]),
                    description, source_id, task_id, tuple(ops))


def propose(description, operations, files, source_id, *, task_id=None):
    """Every touched path must have a verified preimage, including explicit None for absence."""
    if not isinstance(operations, list) or not operations or not isinstance(files, dict):
        raise Conflict('invalid', 'Specify the operations and verified file versions.')
    entries = []
    for op in operations:
        if not isinstance(op, dict) or op.get('kind') not in ('create', 'edit', 'move', 'delete'):
            raise Conflict('invalid', 'Specify a create, edit, move or delete operation.')
        kind, path, to = op['kind'], op.get('path'), op.get('to')
        _validate_paths([path, to] if kind == 'move' else [path])
        deps = op.get('depends_on', [])
        fields = set(op).intersection(('content', 'edits', 'patch'))
        if (set(op) - fields - {'kind', 'path', 'to', 'depends_on'} or ('to' in op) != (kind == 'move')
                or len(fields) > 1 or (kind == 'edit' and not fields) or (kind == 'delete' and fields)
                or not isinstance(deps, list) or not all(path_valid(p) for p in deps)):
            raise Conflict('invalid', 'Check the operation, destination and content fields.', path)
        before = _image(files, path)
        if kind == 'create':
            if before is not None:
                raise Conflict('occupied', 'The new path already exists.', path)
            if fields != {'content'}:
                raise Conflict('invalid', 'Creation requires the new file contents.', path)
            # A staged file is installed by rename, outside the process umask.
            after = _text(op['content'], path).encode(), 0o600
        else:
            if before is None:
                raise Conflict('missing_preimage', 'The original file is missing.', path)
            if to and _image(files, to) is not None:
                raise Conflict('occupied', 'The move destination already exists.', to)
            after = None if kind == 'delete' else before
            if fields:
                after = _replace(path, before[0], op), before[1]
            if kind == 'edit' and before == after:
                raise Conflict('unchanged', 'The requested edit leaves the file unchanged.', path)
        entries.append((kind, path, to, before, after, deps))
    return _proposal(_text(description, ''), source_id, task_id or source_id, entries)


def restore(description, files, originals, source_id, *, task_id=None):
    """Prepare a fresh preview of trusted inverse bytes, without model text normalization."""
    if not isinstance(files, dict) or not files or not isinstance(originals, dict) or files.keys() != originals.keys():
        raise Conflict('missing_preimage', 'Each undo path requires both verified images.')
    _validate_paths(files)
    entries = []
    for path in files:
        before, after = _image(files, path), _image(originals, path)
        if before == after:
            continue
        if before and after and before[1] != after[1]:
            raise Conflict('unsupported_format', 'Inverse changes cannot alter existing permissions.', path)
        kind = 'create' if not before else 'delete' if not after else 'edit'
        entries.append((kind, path, None, before, after, ()))
    if not entries:
        raise Conflict('unchanged', 'There is nothing to undo.')
    return _proposal(_text(description, ''), source_id, task_id or source_id, entries)
