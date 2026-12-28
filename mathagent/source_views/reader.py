# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Reference implementation for sealed, in-memory observations. No I/O or model tools."""

from dataclasses import dataclass, field
from hashlib import sha256
from typing import Mapping, Protocol
from uuid import uuid4

from .comparison import compare_views
from .contracts import (Coverage, DENIED, Failure, FileVersion, INVALID, REVOKED, STALE, SourceRef,
                        SourceSet, Target, VERSION, identifier, path_valid, require, valid_digest)
from .evidence import Access, Current, EvidenceSet, Provenance, check


@dataclass(frozen=True)
class Entry:
    path: str
    kind: str
    file_version: FileVersion | None = None


@dataclass(frozen=True)
class Match:
    ref: SourceRef
    excerpt: str = field(repr=False)
    clipped: bool = False


@dataclass(frozen=True)
class Slice:
    file_version: FileVersion
    ref: SourceRef | None
    text: str = field(repr=False)
    ends_file: bool


@dataclass(frozen=True)
class Page:
    source_id: str
    items: tuple[Entry | Match | Slice, ...]
    coverage: Coverage
    next_cursor: str | None = None
    version: int = VERSION


class Reader(Protocol):
    def list(self, source_id, directory='', cursor=None) -> Page | Failure: ...
    def search(self, source_id, directory, text, cursor=None) -> Page | Failure: ...
    def read(self, source_id, path, first_line=1, last_line=None, expected_digest=None,
             cursor=None) -> Page | Failure: ...


RANGE = Failure('range', False, 'Check the requested line range.')
CURSOR = Failure('cursor', False, 'This continuation does not match the request. Start again.')
LARGE = Failure('too_large', False, 'One result exceeds the available budget.')
MISSING = Failure('missing', False, 'This path is absent from the selected version.')
INCOMPLETE = Failure('unavailable', True, 'Incomplete coverage. This path could not be verified.')
UNSUPPORTED = Failure('unsupported', False, 'This entry cannot be read as UTF-8 text.')


@dataclass(frozen=True)
class _File:
    version: FileVersion
    original: bytes = field(repr=False)
    lines: tuple[str, ...] = field(repr=False)

    def passage(self, first, last):
        return SourceRef(self.version.source_id, self.version.path, self.version.digest, first, last)


def _file(source_id, path, raw):
    text = raw.decode('utf-8-sig').replace('\r\n', '\n').replace('\r', '\n')
    # splitlines() would turn other Unicode separators into invented line numbers.
    lines = text.split('\n')
    rows = tuple(line + '\n' for line in lines[:-1])
    if lines[-1]:
        rows += (lines[-1],)
    encoding = 'utf-8-bom' if raw.startswith(b'\xef\xbb\xbf') else 'utf-8'
    return _File(FileVersion(source_id, path, 'sha256:' + sha256(raw).hexdigest(), len(raw), encoding), raw, rows)


class _View:
    """Trusted adapters supply regular files and exclusions. Never retain excluded bytes."""

    def __init__(self, source: SourceSet, files: Mapping[str, bytes], excluded: tuple[Target, ...]):
        self.source = source
        self.excluded = excluded
        self.files = {}
        self.directories = {''}
        require(isinstance(excluded, tuple) and all(isinstance(t, Target) for t in excluded))
        self._omissions = [(t.path, 'excluded') for t in excluded
                           if source.selection.includes(t.path, navigate=True)]
        for path, data in files.items():
            require(path_valid(path) and isinstance(data, bytes))
            if not self.allows(path):
                continue
            require(path not in self.directories)
            parent = path.rpartition('/')[0]
            while parent:
                require(parent not in self.files)
                self.directories.add(parent)
                parent = parent.rpartition('/')[0]
            try:
                self.files[path] = None if b'\0' in data else _file(source.source_id, path, data)
            except UnicodeDecodeError:
                self.files[path] = None
            if self.files[path] is None:
                self._omissions.append((path, 'binary'))
        # A continuation resumes at the next result, without scanning earlier pages again.
        self._paths = sorted(self.files)
        self._children = {directory: [] for directory in self.directories}
        for path in sorted(self.directories | self.files.keys()):
            if path:
                self._children[path.rpartition('/')[0]].append(path)

    def coverage_for(self, target=None):
        # Exclusions describe policy, independently of whether a hidden file exists.
        coverage = self.source.coverage
        reasons = tuple(dict.fromkeys(reason for path, reason in self._omissions
                                      if target is None or target.contains(path, navigate=True)))
        if reasons:
            coverage = coverage.combine(Coverage('partial', tuple(sorted(reasons))))
        return coverage

    def protected(self, path):
        return any(not t.path or path == t.path or path.startswith(t.path + '/') for t in self.excluded)

    def allows(self, path, *, navigate=False):
        return not self.protected(path) and self.source.selection.includes(path, navigate=navigate)

    def missing(self):
        return MISSING if self.source.coverage.state == 'complete' else INCOMPLETE

    def entries(self, directory, offset):
        # Code point order equals UTF-8 byte order for valid Unicode scalar values.
        children = self._children[directory]
        for index in range(offset, len(children)):
            path = children[index]
            yield index, Entry(path, 'directory' if path in self.directories else 'file')

    def matches(self, directory, text, offset):
        prefix = directory + '/' if directory else ''
        start, first_line = offset
        for index in range(start, len(self._paths)):
            path = self._paths[index]
            item = self.files[path]
            if item and path.startswith(prefix):
                for i in range(first_line if index == start else 0, len(item.lines)):
                    line = item.lines[i]
                    if text in line:
                        yield (index, i), Match(item.passage(i + 1, i + 1), line)


class MemoryReader:
    """One reader per admitted turn. Budgets come from the caller. Discard on revocation.

    Only previously returned ranges can be handed off. Keep the opaque cursors
    and evidence tables here, never in the conversation or an exported receipt.
    """

    def __init__(self, access: Access, current: Current, files: Mapping[str, Mapping[str, bytes]], *,
                 page_size: int, byte_budget: int | None = None,
                 exclusions: Mapping[str, tuple[Target, ...]] | None = None,
                 merge_bases: Mapping[tuple[str, str], str] | None = None):
        require(isinstance(access, Access) and callable(current))
        require(type(page_size) is int and page_size > 0)
        require(byte_budget is None or (type(byte_budget) is int and byte_budget > 0))
        require(set(files) == set(access.turn.sources) and set(exclusions or ()) <= set(files))
        self._access, self._current = access, current
        self._size, self._budget = page_size, byte_budget
        self._cursors = {}
        self._evidence = {}
        self._observed = set()
        self._merge_bases = dict(merge_bases or {})
        self._closed = None
        self._views = {}
        if failure := self._check():
            self._closed = failure
            return
        self._views = {s.source_id: _View(s, files[s.source_id], (exclusions or {}).get(s.source_id, ()))
                       for s in access.views}

    def close(self):
        self._closed = REVOKED
        self._views.clear()
        self._cursors.clear()
        self._evidence.clear()
        self._observed.clear()

    def _check(self):
        if self._closed:
            return self._closed
        failure = check(self._access, self._current)
        if failure and failure.code in ('denied', 'revoked', 'cancelled'):
            self.close()
            self._closed = failure
        return failure

    def _live(self):
        return self._check() or self._access

    def _open(self, source_id, operation, path):
        if failure := self._check():
            return failure
        view = self._views.get(source_id) if isinstance(source_id, str) else None
        if not view or operation not in view.source.operations:
            return DENIED
        directory = operation != 'read'
        if not path_valid(path, root=directory):
            return INVALID
        if not view.allows(path, navigate=directory):
            return DENIED
        if directory and path not in view.directories:
            return self._check() or (view.missing() if path not in view.files else INVALID)
        return view

    def list(self, source_id, directory='', cursor=None):
        return self._page('list', source_id, directory, (), cursor)

    def search(self, source_id, directory, text, cursor=None):
        if not isinstance(text, str) or not text or '\n' in text or '\r' in text:
            return INVALID
        return self._page('search', source_id, directory, (text,), cursor)

    def read(self, source_id, path, first_line=1, last_line=None, expected_digest=None, cursor=None):
        if type(first_line) is not int or first_line < 1 or (
                last_line is not None and (type(last_line) is not int or last_line < first_line)):
            return RANGE
        if expected_digest is not None and not valid_digest(expected_digest):
            return INVALID
        return self._page('read', source_id, path, (first_line, last_line, expected_digest), cursor)

    def compare(self, requested_base_id, head_id, *, strategy='tips', target=None):
        """Only a trusted adapter can supply a resolved merge base at admission."""
        if failure := self._check():
            return failure
        if not (identifier(requested_base_id) and identifier(head_id) and strategy in ('tips', 'merge_base')):
            return INVALID
        if target is not None and not isinstance(target, Target):
            return INVALID
        effective = requested_base_id
        if strategy == 'merge_base':
            effective = self._merge_bases.get((requested_base_id, head_id))
        for key in (requested_base_id, head_id, effective):
            if key is None:
                return Failure('unavailable', False, 'No verified common ancestor. Choose a direct comparison.')
            view = self._views.get(key)
            if not view or not {'list', 'read'} <= view.source.operations or not view.source.selection.targets:
                return DENIED
            if target and not view.allows(target.path, navigate=target.kind == 'tree'):
                return DENIED
        result = compare_views(self._views[requested_base_id], self._views[effective], self._views[head_id],
                               strategy, target)
        return self._check() or result

    def _page(self, op, source_id, path, args, cursor):
        view = self._open(source_id, op, path)
        if isinstance(view, Failure):
            return view
        request = op, source_id, path, args
        offset = (0, 0) if op == 'search' else 0
        if cursor is not None:
            saved = self._cursors.get(cursor) if isinstance(cursor, str) else None
            if not saved or saved[0] != request:
                return CURSOR
            offset = saved[1]
        if op == 'read':
            result = self._slices(view, path, offset, *args)
        else:
            rows = view.entries(path, offset) if op == 'list' else view.matches(path, *args, offset)
            result = self._rows(rows)
        if failure := self._check():
            return failure
        if isinstance(result, Failure):
            return result
        items, following = result
        token = None
        if following is not None:
            token = uuid4().hex
            self._cursors[token] = (request, following)
        for item in items:
            if isinstance(item, (Match, Slice)) and item.ref:
                self._observed.add(item.ref)
            # A complete read started at 1 and reached EOF on this cursor
            # chain. A citation or a listing alone never supplies a preimage.
            if isinstance(item, Slice) and args[0] == 1 and item.ends_file:
                self._observed.add(item.file_version)
        scope = Target(path, 'file' if op == 'read' else 'tree')
        return Page(source_id, items, view.coverage_for(scope), token)

    def _rows(self, rows):
        items = []
        available = self._budget
        for position, row in rows:
            if len(items) == self._size:
                return tuple(items), position
            if available is not None:
                text = row.path if isinstance(row, Entry) else row.excerpt
                available -= len(text.encode('utf-8'))
                if available < 0:
                    return (tuple(items), position) if items else LARGE
            items.append(row)
        return tuple(items), None

    def _slices(self, view, path, offset, first, last, expected):
        if path not in view.files:
            return INVALID if path in view.directories else view.missing()
        item = view.files[path]
        if not item:
            return UNSUPPORTED
        if expected and expected != item.version.digest:
            return STALE
        count = len(item.lines)
        if count == 0 and first == 1:
            return (Slice(item.version, None, '', True),), None
        if first > count:
            return RANGE
        end = min(last, count) if last else count
        start = first - 1 + offset
        stop = min(end, start + self._size)
        if self._budget is not None:
            available = self._budget
            for index in range(start, stop):
                available -= len(item.lines[index].encode('utf-8'))
                if available < 0:
                    stop = index
                    break
            if start == stop:
                return LARGE
        part = Slice(item.version, item.passage(start + 1, stop), ''.join(item.lines[start:stop]), stop == count)
        return (part,), stop - first + 1 if stop < end else None

    def seal(self, *, files=(), passages=()):
        """Bind only observed, exact references to a fresh immutable manifest."""
        if failure := self._check():
            return failure
        if not (isinstance(files, tuple) and isinstance(passages, tuple) and (files or passages)):
            return INVALID
        if not (all(isinstance(f, FileVersion) and f in self._observed for f in files)
                and all(isinstance(p, SourceRef) and p in self._observed for p in passages)):
            return DENIED
        if len(set(files)) != len(files) or len(set(passages)) != len(passages):
            return INVALID
        sources = tuple(dict.fromkeys(item.source_id for item in files + passages))
        coverage = Coverage()
        for source in sources:
            coverage = coverage.combine(self._views[source].coverage_for())
        manifest = EvidenceSet(uuid4().hex, sources, files, passages, (), coverage)
        if failure := self._check():
            return failure
        self._evidence[manifest.evidence_id] = manifest
        return manifest

    def _member(self, evidence_id, reference, purpose, attached):
        if not identifier(evidence_id):
            return INVALID
        if failure := self._check():
            return failure
        evidence = self._evidence.get(evidence_id)
        if not evidence or reference not in evidence.files + evidence.passages:
            return DENIED
        if failure := Provenance(self._access, evidence_id).allow(self._live, purpose, attached=attached):
            return failure
        item = self._views[reference.source_id].files[reference.path]
        if item.version.digest != reference.digest:
            return STALE
        return item

    def bytes_for(self, evidence_id, file_version, *, purpose='inference', attached=None):
        """Private runtime method. A partial reading cannot authorize the complete file."""
        if not isinstance(file_version, FileVersion):
            return INVALID
        item = self._member(evidence_id, file_version, purpose, attached)
        if isinstance(item, Failure):
            return item
        raw = item.original
        if len(raw) != file_version.byte_count or 'sha256:' + sha256(raw).hexdigest() != file_version.digest:
            return STALE
        return Provenance(self._access, evidence_id).allow(self._live, purpose, attached=attached) or raw

    def passage_for(self, evidence_id, ref, *, purpose='inference', attached=None):
        if not isinstance(ref, SourceRef):
            return INVALID
        item = self._member(evidence_id, ref, purpose, attached)
        if isinstance(item, Failure):
            return item
        text = ''.join(item.lines[ref.first_line - 1:ref.last_line])
        return Provenance(self._access, evidence_id).allow(self._live, purpose, attached=attached) or text
