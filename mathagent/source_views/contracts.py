# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Immutable contract shared by trusted adapters. References never confer access."""

from dataclasses import dataclass
import re


VERSION = 1
OPERATIONS = frozenset(('list', 'search', 'read'))


def require(condition):
    if not condition:
        raise ValueError('Invalid source record.')


def identifier(value):
    return isinstance(value, str) and bool(value.strip()) and value.isprintable()


def path_valid(path, *, root=False):
    """Transport decoding and physical alias checks belong to the adapter."""
    if not isinstance(path, str):
        return False
    if not path:
        return root
    return (not re.match(r'[A-Za-z]:', path) and '\\' not in path and '\0' not in path
            and not re.search(r'[\ud800-\udfff]', path)
            and all(part not in ('', '.', '..') for part in path.split('/')))


def valid_digest(value):
    return isinstance(value, str) and re.fullmatch(r'sha256:[a-f0-9]{64}', value) is not None


def _records(items, cls):
    return isinstance(items, tuple) and all(isinstance(item, cls) for item in items)


def versioned(version):
    require(type(version) is int and version == VERSION)


@dataclass(frozen=True)
class Revision:
    kind: str
    revision_id: str
    repo_id: str | None = None
    base_commit: str | None = None
    display_ref: str | None = None

    def __post_init__(self):
        require(self.kind in ('working', 'selection', 'commit') and identifier(self.revision_id))
        require(all(v is None or identifier(v) for v in (self.repo_id, self.base_commit, self.display_ref)))
        if self.kind == 'commit':
            require(self.repo_id is not None and _commit(self.revision_id))
        if self.base_commit is not None:
            require(_commit(self.base_commit))


def _commit(value):
    return re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', value) is not None


@dataclass(frozen=True)
class Target:
    path: str
    kind: str

    def __post_init__(self):
        require(self.kind in ('file', 'tree') and path_valid(self.path, root=self.kind == 'tree'))

    def contains(self, path, *, navigate=False):
        if self.path == path:
            return self.kind == 'file' or navigate
        return self.kind == 'tree' and (not self.path or path.startswith(self.path + '/'))


@dataclass(frozen=True)
class Selection:
    selection_id: str
    targets: tuple[Target, ...]

    def __post_init__(self):
        require(identifier(self.selection_id) and _records(self.targets, Target))

    def includes(self, path, *, navigate=False):
        return any(t.contains(path, navigate=navigate) or (navigate and (not path or t.path.startswith(path + '/')))
                   for t in self.targets)


@dataclass(frozen=True)
class Coverage:
    state: str = 'complete'
    reasons: tuple[str, ...] = ()
    omitted_count: int | None = None

    def __post_init__(self):
        require(self.state in ('complete', 'partial') and _records(self.reasons, str))
        require((self.state == 'partial') == bool(self.reasons))
        require(all(re.fullmatch('[a-z][a-z0-9_]*', r) for r in self.reasons))
        if self.omitted_count is not None:
            require(type(self.omitted_count) is int and self.omitted_count >= 0)
            require(self.state == 'partial' or self.omitted_count == 0)

    def combine(self, other):
        # Omissions may overlap or reveal names or counts. Never sum them.
        if self.state == 'complete':
            return other
        if other.state == 'complete':
            return self
        return Coverage('partial', tuple(dict.fromkeys(self.reasons + other.reasons)))


@dataclass(frozen=True)
class SourceSet:
    source_id: str
    origin: str
    label: str
    revision: Revision
    selection: Selection
    operations: frozenset[str]
    coverage: Coverage = Coverage()
    version: int = VERSION

    def __post_init__(self):
        versioned(self.version)
        require(identifier(self.source_id) and identifier(self.label))
        require(isinstance(self.revision, Revision) and isinstance(self.selection, Selection))
        require(isinstance(self.coverage, Coverage))
        require(isinstance(self.operations, frozenset) and self.operations <= OPERATIONS)
        kinds = {'desktop': ('working', 'commit', 'selection'), 'github': ('commit',), 'supplied': ('selection',)}
        require(isinstance(self.origin, str) and self.revision.kind in kinds.get(self.origin, ()))


@dataclass(frozen=True)
class FileVersion:
    source_id: str
    path: str
    digest: str
    byte_count: int
    encoding: str
    object_id: str | None = None

    def __post_init__(self):
        require(identifier(self.source_id) and path_valid(self.path) and valid_digest(self.digest))
        require(type(self.byte_count) is int and self.byte_count >= 0)
        require(self.encoding in ('utf-8', 'utf-8-bom'))
        require(self.object_id is None or identifier(self.object_id))


@dataclass(frozen=True)
class SourceRef:
    source_id: str
    path: str
    digest: str
    first_line: int
    last_line: int
    symbol: str | None = None

    def __post_init__(self):
        require(identifier(self.source_id) and path_valid(self.path) and valid_digest(self.digest))
        require(type(self.first_line) is int and type(self.last_line) is int and 1 <= self.first_line <= self.last_line)
        require(self.symbol is None or identifier(self.symbol))


@dataclass(frozen=True)
class TurnSources:
    chat_id: str
    chain_id: str
    sources: tuple[str, ...]
    roles: tuple[tuple[str, str], ...]
    version: int = VERSION

    def __post_init__(self):
        versioned(self.version)
        require(identifier(self.chat_id) and identifier(self.chain_id))
        require(_records(self.sources, str) and all(map(identifier, self.sources)))
        require(len(self.sources) == len(set(self.sources)))
        require(_records(self.roles, tuple) and all(len(pair) == 2 for pair in self.roles))
        require(tuple(source for source, _ in self.roles) == self.sources)
        require(all(role in ('primary', 'base', 'comparison', 'reference') for _, role in self.roles))


@dataclass(frozen=True)
class Failure:
    code: str
    retryable: bool
    safe_message: str
    version: int = VERSION

    def __post_init__(self):
        versioned(self.version)
        require(self.code in ('invalid', 'range', 'cursor', 'denied', 'revoked', 'missing', 'stale',
                              'unsupported', 'too_large', 'unavailable', 'rate_limited', 'cancelled'))
        require(type(self.retryable) is bool and identifier(self.safe_message))


DENIED = Failure('denied', False, 'This operation is outside the authorized selection.')
INVALID = Failure('invalid', False, 'Check the source request.')
STALE = Failure('stale', False, 'The requested version is no longer available.')
REVOKED = Failure('revoked', False, 'Access changed. Confirm the selection and destination again.')
