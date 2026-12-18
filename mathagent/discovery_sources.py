# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Per-review index of visible source results. A lead is never proof of a claim.

The exchange serializes access. IDs are append-only, including across checkpoints.
Passage handles return the actual tool response with its locators and limitations.
"""
import copy
import json
import re
from urllib.parse import unquote

from .literature import ARXIV_ID


_REGISTRY = ('arxiv:', 'doi:', 'zbl:', 's2:', 'openlibrary:')
_SEARCH = {'search_web', 'search_papers', 'trace_citations'}
_READ = {'read_work', 'search_paper', 'read_paper', 'search_page', 'read_page'}
_TOOLS = _SEARCH | _READ | {'lookup_identifier', 'open_paper', 'open_url', 'find_quotes', 'read_references'}


def _key(value):
    """Match exact identifiers, retaining arXiv revisions and case-sensitive web paths."""
    value = value.strip()
    lower = value.lower()
    doi = re.fullmatch(r'https?://(?:dx\.)?doi\.org/([^?#]+)(?:[?#].*)?', lower)
    raw = unquote(doi[1]).lower() if doi else lower.removeprefix('doi:').strip()
    preprint = raw.removeprefix('10.48550/arxiv.')
    if raw != preprint and ARXIV_ID.fullmatch(preprint):
        return 'arxiv:' + preprint
    if re.fullmatch(r'10\.\d{4,9}/\S+', raw):
        return 'doi:' + raw
    paper = re.fullmatch(r'https?://(?:(?:www|export)\.)?arxiv\.org/(?:abs|pdf|html)/'
                         r'([^?#]+?)(?:\.pdf)?/?(?:[?#].*)?', lower)
    raw = paper[1] if paper else lower.removeprefix('arxiv:').strip()
    if ARXIV_ID.fullmatch(raw):
        return 'arxiv:' + raw
    return value


def _records(name, data):
    if name in _SEARCH:
        return data.get('results')
    if name == 'lookup_identifier':
        return [data.get('record')] if data.get('found') else []
    if name == 'find_quotes':
        return data.get('quotes')
    return [data] if data.get('document_id') or data.get('page_id') else []


def _registry(keys):
    return {k.partition(':')[0]: k for k in keys if k.startswith(_REGISTRY)}


def _identifiers(record):
    known = {}
    for field in ('document_id', 'page_id', 'canonical_identifier', 'identifier', 'arxiv_id',
                  'doi', 'source_url', 'url'):
        value = record.get(field)
        if not isinstance(value, str) or not value.strip() or value.endswith(':'):
            continue
        key = _key(value)
        # Registry lookups return a bare ID and a revision-specific URL.
        if field == 'identifier' and record.get('latest_version') and record.get('url'):
            continue
        if key.startswith(('doc-', 'page-', 'arxiv-source:', 'http://', 'https://')):
            yield value
        elif key.startswith(_REGISTRY) and known.setdefault(key.partition(':')[0], key) == key:
            yield value


class SourceIndex:
    def __init__(self, state=None):
        state = copy.deepcopy(state or {})
        self._rows = {row['id']: row for row in state.get('rows', [])}
        self._passages = state.get('passages', {})
        self._aliases = {}
        for row in self._rows.values():
            self._index(row)

    def dump(self):
        return copy.deepcopy({'rows': self.rows(), 'passages': self._passages})

    def rows(self):
        return list(self._rows.values())

    def _index(self, row):
        for identifier in row['identifiers']:
            self._aliases.setdefault(_key(identifier), {})[row['id']] = None

    def lookup(self, key):
        if not isinstance(key, str):
            return None
        if key in self._rows:
            return self._rows[key]
        canonical = _key(key)
        ids = set(self._aliases.get(canonical, ()))
        if not ids and canonical.startswith('arxiv:'):
            # Bare lookup may address a unique version. Never use this shortcut
            # to attach a read whose revision may be unspecified.
            for alias, sources in self._aliases.items():
                if re.sub(r'v\d+$', '', alias) == canonical:
                    ids.update(sources)
        return self._rows[next(iter(ids))] if len(ids) == 1 else None

    def passage(self, key):
        return self._passages.get(key) if isinstance(key, str) else None

    def _source(self, record, identities):
        keys = list(dict.fromkeys(_key(item) for item in identities))
        registry = _registry(keys)
        # A journal DOI can be common to several preprint revisions. A shared
        # title or a conflicting identifier never transfers a passage.
        for key in keys:
            candidates = []
            for sid in self._aliases.get(key, ()):
                other = self._rows[sid]
                known = _registry(_key(item) for item in other['identifiers'])
                # A DOI in a preprint record is a cross-reference. Its journal
                # text cannot stand in for the preprint (in either arrival order).
                if (known.get('arxiv') != registry.get('arxiv')
                        and not key.startswith(('doc-', 'page-'))):
                    continue
                if all(known.get(k, v) == v for k, v in registry.items()):
                    candidates.append(other)
            if len(candidates) > 1:
                candidates = [candidate for candidate in candidates
                              if _registry(_key(i) for i in candidate['identifiers']) == registry]
            if candidates:
                row = candidates[0]
                break
        else:
            sid = f'S{len(self._rows) + 1}'
            row = self._rows[sid] = dict(id=sid, roles=[], identifiers=[], title='', passages=[])
        for item in identities:
            if item not in row['identifiers']:
                row['identifiers'].append(item)
        self._index(row)
        for key in ('title', 'authors', 'year', 'venue', 'url', 'withdrawn'):
            if record.get(key) and not row.get(key):
                row[key] = record[key]
        if record.get('source_url'):
            row.setdefault('url', record['source_url'])
        if 'doi' in registry:
            row['doi'] = registry['doi'][4:]
        if 'arxiv' in registry:
            row['arxiv_id'] = registry['arxiv'][6:]
        return row

    def observe(self, role, name, arguments, result, *, data=None):
        """Return the IDs newly encountered by this role, in tool order."""
        if name not in _TOOLS or not isinstance(result, str):
            return []
        try:
            if data is None:
                data = json.loads(result)
        except (ValueError, RecursionError):
            return []
        if not isinstance(data, dict) or 'error' in data:
            return []
        records = _records(name, data)
        if not isinstance(records, list):
            return []
        fresh = []
        for record in records:
            if not isinstance(record, dict):
                continue
            identities = list(_identifiers(record))
            if not identities:
                continue
            # A successful DOI read can expose only the publisher's final URL.
            if name == 'read_work' and isinstance(arguments, dict):
                target = arguments.get('identifier_or_url')
                if isinstance(target, str) and _key(target).startswith('doi:'):
                    identities.append(_key(target))
            row = self._source(record, identities)
            if role not in row['roles']:
                row['roles'].append(role)
                fresh.append(row['id'])
            if name in _READ or name in ('open_paper', 'open_url'):
                opened = row.setdefault('opened_by', [])
                if role not in opened:
                    opened.append(role)
            # Add handles to this reply only. The stored passage is the exact original payload.
            record['source_id'] = row['id']
            if name in _READ:
                pid = self._capture(row, role, name, data, result)
                if pid:
                    record['passage_id'] = pid
            if role == 'researcher' and 'author' in row.get('opened_by', ()):
                record['opened_by_author'] = True
        return fresh

    def _capture(self, row, role, name, data, result):
        matches = data.get('matches') if isinstance(data.get('matches'), list) else []
        if not data.get('passage') and not any(isinstance(m, dict) and m.get('passage') for m in matches):
            return
        for p in row['passages']:
            if p['role'] == role and self.passage(p['id']) == result:
                return p['id']
        pid = f'P{len(self._passages) + 1}'
        self._passages[pid] = result
        entry = dict(id=pid, role=role, tool=name)
        for key in ('citation', 'truncated', 'lines_complete'):
            if key in data:
                entry[key] = data[key]
        if matches:
            entry['matches'] = len(matches)
        row['passages'].append(entry)
        return pid

    def excerpt(self, pid, start_line=None, end_line=None, match=None):
        """Copy a whole numbered range or one returned search hit. Never accept generated text."""
        data = json.loads(self.passage(pid) or '{}')
        if match is not None:
            hits = data.get('matches') or []
            if (start_line is not None or end_line is not None or type(match) is not int
                    or not 1 <= match <= len(hits) or not hits[match-1].get('passage')):
                raise ValueError('Choose a returned match by its 1-based position, without line numbers.')
            hit = hits[match-1]
            return dict(match=match, quote=hit['passage'], line=hit.get('line'),
                        partial=hit.get('partial_line', True))
        if start_line is None and end_line is None:
            return {}
        first, last = data.get('start_line'), data.get('end_line')
        if end_line is None:
            end_line = start_line
        lines = data.get('passage', '').split('\n')
        if (any(type(n) is not int for n in (first, last, start_line, end_line))
                or not first <= start_line <= end_line <= last or len(lines) != last - first + 1):
            raise ValueError('Select lines within the supplied passage. For a search hit use match.')
        return dict(start_line=start_line, end_line=end_line, partial=not data.get('lines_complete', False),
                    quote='\n'.join(lines[start_line-first:end_line-first+1]))
