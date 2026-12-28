# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Compare authorized observations. Resolving ancestry is the adapter's job."""

from dataclasses import dataclass

from .contracts import Coverage, FileVersion, VERSION


@dataclass(frozen=True)
class Side:
    state: str
    file_version: FileVersion | None = None
    reason: str | None = None


@dataclass(frozen=True)
class Change:
    path: str
    kind: str
    before: Side
    after: Side


@dataclass(frozen=True)
class Comparison:
    requested_base_id: str
    head_id: str
    strategy: str
    effective_base_id: str
    coverage: Coverage
    changes: tuple[Change, ...]
    version: int = VERSION


def _side(view, path):
    if path in view.directories:
        return Side('unknown', reason='directory')
    if path in view.files:
        item = view.files[path]
        return Side('present', item.version) if item else Side('unknown', reason='binary')
    if view.source.coverage.state == 'partial':
        return Side('unknown', reason='incomplete')
    return Side('absent')


def compare_views(requested, base, head, strategy, target):
    """Use only the intersection of the two allowed views, in stable path order."""
    coverage = base.coverage_for(target).combine(head.coverage_for(target))
    changes = []
    for path in sorted(base.files.keys() | head.files.keys()):
        if target and not target.contains(path):
            continue
        if not (requested.allows(path) and base.allows(path) and head.allows(path)):
            coverage = coverage.combine(Coverage('partial', ('selection',)))
            continue
        before, after = _side(base, path), _side(head, path)
        if 'unknown' in (before.state, after.state):
            kind = 'unknown'
            if 'directory' in (before.reason, after.reason):
                coverage = coverage.combine(Coverage('partial', ('directory',)))
        elif before.state == 'absent':
            kind = 'added'
        elif after.state == 'absent':
            kind = 'deleted'
        elif before.file_version.digest != after.file_version.digest:
            kind = 'modified'
        else:
            continue
        changes.append(Change(path, kind, before, after))
    return Comparison(requested.source.source_id, head.source.source_id, strategy, base.source.source_id,
                      coverage, tuple(changes))
