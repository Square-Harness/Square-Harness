# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Private evidence provenance. Only a trusted runtime can supply the live policy."""

from dataclasses import dataclass
from typing import Callable

from .contracts import (Coverage, DENIED, Failure, FileVersion, REVOKED, SourceRef, SourceSet,
                        TurnSources, VERSION, identifier, require, versioned)


@dataclass(frozen=True)
class Recipient:
    """Exact routing policy, including all permitted fallbacks. Never include a key."""
    provider: str
    endpoint: str
    model: str
    credential_revision: str
    routing_revision: str
    upstreams: frozenset[str]

    def __post_init__(self):
        require(all(map(identifier, (self.provider, self.endpoint, self.model, self.credential_revision,
                                     self.routing_revision))))
        require(isinstance(self.upstreams, frozenset) and all(map(identifier, self.upstreams)))


@dataclass(frozen=True)
class Access:
    """The generation changes on any account, permission or selection change."""
    tenant: str
    generation: str
    recipient: Recipient
    turn: TurnSources
    views: tuple[SourceSet, ...]

    def __post_init__(self):
        require(identifier(self.tenant) and identifier(self.generation))
        require(isinstance(self.recipient, Recipient) and isinstance(self.turn, TurnSources))
        require(isinstance(self.views, tuple) and all(isinstance(s, SourceSet) for s in self.views))
        require(tuple(s.source_id for s in self.views) == self.turn.sources)


Current = Callable[[], Access | Failure | None]


def check(expected: Access, current: Current):
    """Call on admission AND release. A failed or absent lookup cannot grant access."""
    try:
        live = current()
    except Exception:
        return Failure('unavailable', True, 'Cannot verify access right now.')
    if isinstance(live, Failure):
        return live
    if not isinstance(live, Access) or live != expected:
        return REVOKED
    return None


@dataclass(frozen=True)
class EvidenceSet:
    """An immutable manifest. The runtime keeps the data separate from these references."""
    evidence_id: str
    sources: tuple[str, ...]
    files: tuple[FileVersion, ...]
    passages: tuple[SourceRef, ...]
    activity: tuple
    coverage: Coverage
    version: int = VERSION

    def __post_init__(self):
        versioned(self.version)
        require(identifier(self.evidence_id) and isinstance(self.coverage, Coverage))
        # Account activity has an independent permission and observation contract in G.2.
        require(self.activity == () and isinstance(self.sources, tuple))
        require(isinstance(self.files, tuple) and all(isinstance(f, FileVersion) for f in self.files))
        require(isinstance(self.passages, tuple) and all(isinstance(p, SourceRef) for p in self.passages))
        require(len({(f.source_id, f.path) for f in self.files}) == len(self.files))
        require(len(set(self.passages)) == len(self.passages))
        members = self.files + self.passages
        require(members and self.sources == tuple(dict.fromkeys(item.source_id for item in members)))
        versions = {}
        for item in members:
            require(versions.setdefault((item.source_id, item.path), item.digest) == item.digest)


@dataclass(frozen=True)
class Provenance:
    """Keep this association on derived content, including quotations in visible answers.

    Resolve it privately before projecting history into another request. A copied
    answer in the UI is never itself a decision to share it.
    """
    access: Access
    evidence_id: str

    def __post_init__(self):
        require(isinstance(self.access, Access) and identifier(self.evidence_id))

    def allow(self, current: Current, purpose: str, *, attached: Callable[[Access, str], bool] | None = None):
        """Return a refusal or None. Only a separate trusted copy decision can allow a durable worker."""
        if failure := check(self.access, current):
            return failure
        if purpose == 'inference':
            return None
        if purpose == 'worker' and attached:
            try:
                copied = attached(self.access, self.evidence_id)
            except Exception:
                return DENIED
            if copied is True:
                return check(self.access, current)
        return DENIED
