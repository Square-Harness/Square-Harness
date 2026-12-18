# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Shared, source-bound evidence for one Explore author and one independent researcher."""
from contextlib import contextmanager
import json
import threading

from .discovery_sources import SourceIndex
from .explore_tasks import RETRIEVAL
from .tools import schema


AUTHOR = (
    ' New leads and primary passages can arrive while you work. Use inspect_passage on a shared '
    'passage_id to check a result, and review_sources to revisit a source_id. '
    'Keep the summary consistent with the precise results.')
RESEARCHER = (
    'Find results a direct search could miss. Trace the pivotal works with trace_citations, '
    'backward for foundations and forward for advances and corrections. Check alternative names '
    'and recent work beyond the index. Skip work the author has read unless a passage changes the account. '
    'Share a consequential lead immediately with record_discovery using its source_id. '
    'Use read_work to locate the decisive text and send its passage_id and line range. '
    'The author writes the review. Finish with DONE.')
KINDS = ('foundation', 'advance', 'qualification', 'correction', 'other')
STRING = {'type': 'string'}
POSITIVE = {'type': 'integer', 'minimum': 1}
RECORD = schema(
    'record_discovery',
    'Highlight a result for the author. Pass source_id (S…), passage_id (P…), or the exact work identifier '
    'as source. Use P… with start_line and end_line or a 1-based match number to send the original words. '
    'The harness copies the text. An S… without a passage flags a lead. For an author passage, '
    'use inspect_passage first and select the specific lines or match that matter.',
    {'source': STRING, 'kind': {'type': 'string', 'enum': list(KINDS)},
     'passage_id': STRING, 'start_line': POSITIVE, 'end_line': POSITIVE, 'match': POSITIVE},
    ['source', 'kind'])
SOURCES = schema(
    'review_sources',
    'Find sources and passage IDs in the shared bibliography. Look up an S… ID, identifier or URL, '
    'or page through a view with next_offset. Opened sources can have unread passages.',
    {'source': STRING, 'view': {'type': 'string', 'enum': ['all', 'researcher', 'author', 'flagged']},
     'offset': {'type': 'integer', 'minimum': 0}})
INSPECT = schema(
    'inspect_passage', 'Read a shared P… passage directly from the original tool result. Check the '
    'edition, locator and hypotheses. Follow up in the document if needed.',
    {'passage_id': STRING}, ['passage_id'])


def _json(value):
    return json.dumps(value, ensure_ascii=False)


class Discovery:
    def tools(self, role):
        return [SOURCES, INSPECT] + ([RECORD] if role == 'researcher' else [])

    def __init__(self, state, checkpoint, cancel, room):
        self.lock = threading.Condition()
        self.index = SourceIndex(state.get('catalog'))
        self.selected = list(state.get('discoveries', ()))
        self.delivered = {'author': set(), 'researcher': set()}
        self.checkpoint = checkpoint
        self.cancel = cancel
        self.room = room
        self.status = state.get('discovery_status', 'searching')
        self.inspected = set()
        self.active = 0
        self.closing = False
        self.rechecking = 'discovery_draft' in state

    def save(self, **fields):
        with self.lock:
            self.checkpoint(catalog=self.index.dump(), discoveries=[dict(d) for d in self.selected],
                            discovery_status=self.status, **fields)

    @contextmanager
    def retrieving(self, role):
        """Admission and the final snapshot share a lock. Network calls never hold it."""
        if role != 'researcher':
            yield
            return
        with self.lock:
            if self.closing or self.cancel.is_set():
                raise KeyboardInterrupt
            self.active += 1
        try:
            yield
        finally:
            with self.lock:
                self.active -= 1
                self.lock.notify_all()

    def observe(self, role, name, args, result):
        """Publish a completed retrieval now, before another tool in this response can depend on it."""
        if name not in RETRIEVAL and name != 'await_background_check':
            return result
        try:
            if isinstance(args, str):
                args = json.loads(args)
            data = json.loads(result)
        except (ValueError, TypeError, RecursionError):
            return result
        if not isinstance(data, dict) or not isinstance(args, dict) or data.get('error'):
            return result
        if data.get('background_check_id') and (data.get('status') == 'submitted' or 'source_id' in data
                                               or 'passage_id' in data):
            return result
        if name == 'await_background_check':
            name = data.get('background_tool')
            if name not in RETRIEVAL:
                return result
        with self.lock:
            if role == 'researcher' and self.status != 'searching':
                return result
            self.index.observe(role, name, args, result, data=data)
            return _json(data)

    def record(self, source, kind, passage_id=None, start_line=None, end_line=None, match=None):
        row = self.index.lookup(source)
        if row is None and self.index.passage(source):
            if passage_id is not None and passage_id != source:
                raise ValueError('Choose one passage ID.')
            passage_id = source
            row = next(r for r in self.index.rows() if any(p['id'] == source for p in r['passages']))
        if not row or kind not in KINDS:
            raise ValueError('Use the exact source_id or passage_id in your results. See review_sources.')
        own = [p['id'] for p in row['passages'] if p['role'] == 'researcher']
        shared = [p['id'] for p in row['passages'] if p['role'] == 'author' and p['id'] in self.inspected]
        if 'researcher' not in row['roles'] and not shared:
            raise ValueError('Inspect a passage from this source before flagging it.')
        passages = own + shared
        if passage_id is None and len(passages) == 1:
            passage_id = passages[0]
        if passage_id is not None and passage_id not in passages:
            raise ValueError(f'Use a passage_id from this work. Available to you: {passages}')
        if passage_id is None and any(i is not None for i in (start_line, end_line, match)):
            raise ValueError(f'Select a passage_id first. Available to you: {passages}')
        excerpt = self.index.excerpt(passage_id, start_line, end_line, match)
        if not excerpt and (passage_id in shared or
                            passage_id is None and any(p['role'] == 'author' for p in row['passages'])):
            return dict(queued=False, status='already_read', available_passages=passages,
                        note='The author has this reading. Select lines or a match to highlight a specific result.')
        item = dict(id=row['id'], kind=kind, passage_id=passage_id, **excerpt)
        if len(_json(item)) >= self.room:
            raise ValueError('Choose a shorter range or send just the passage ID.')
        if self.status != 'searching':
            return {'queued': False, 'status': self.status}
        if item not in self.selected:
            self.selected.append(item)
            self.save()
        return dict(queued=True, discovery=item, available_passages=passages)

    def _page(self, rows, offset=0, **extra):
        if type(offset) is not int or offset < 0:
            raise ValueError('Use a nonnegative offset.')
        data = dict(status=self.status, total=len(rows), sources=[], **extra)
        used = len(_json(dict(data, next_offset=len(rows))))
        for i in range(offset, len(rows)):
            item = rows[i]
            used += len(_json(item)) + 2
            if used > self.room:
                if data['sources']:
                    data['next_offset'] = i
                    break
                handle = {k: item[k] for k in ('id', 'passage_id', 'kind') if k in item}
                handle['metadata_omitted'] = True
                for field in ('identifiers', 'citation', 'title'):
                    if field in item and len(_json(dict(data, sources=[dict(handle, **{field: item[field]})],
                                                       next_offset=i + 1))) <= self.room:
                        handle[field] = item[field]
                data['sources'].append(handle)
                if i + 1 < len(rows):
                    data['next_offset'] = i + 1
                break
            data['sources'].append(item)
        return data

    def sources(self, source=None, view='all', offset=0):
        if view not in ('all', 'author', 'researcher', 'flagged'):
            raise ValueError('Unknown bibliography view.')
        if source is not None:
            row = self.index.lookup(source)
            if row is None:
                raise ValueError('Unknown source. Use review_sources to list available records.')
            rows = [row]
        else:
            rows = self.index.rows()
        if view == 'flagged':
            rows = [r for r in rows if any(d['id'] == r['id'] for d in self.selected)]
        if view in ('author', 'researcher'):
            rows = [r for r in rows if view in r['roles']]
        records = []
        for r in rows:
            flags = [d for d in self.selected if d['id'] == r['id']]
            full = dict(r, flags=flags)
            if self._page([full])['sources'][0].get('metadata_omitted'):
                # Keep every locator and passage addressable, even for a very long bibliography.
                records.append(dict(id=r['id'], title=r['title'], identifiers=r['identifiers']))
                records.extend(dict(id=r['id'], identifier=i) for i in r['identifiers'])
                records.extend(dict(id=r['id'], passage_id=p['id'], role=p['role']) for p in r['passages'])
                records.extend(flags)
            else:
                records.append(full)
        return self._page(records, offset)

    def _updates(self, role):
        """Offer selected evidence, then other passages, then titles. Keep editions separate."""
        seen = self.delivered[role]
        peer = 'researcher' if role == 'author' else 'author'
        flags, reads, leads = [], [], []
        if role == 'author':
            for n, item in enumerate(self.selected):
                if ('flag', n) not in seen:
                    flags.append((('flag', n), item))
        for row in self.index.rows():
            sid = row['id']
            if peer not in row['roles']:
                continue
            if role == 'researcher' and peer not in row.get('opened_by', ()):
                continue
            passages = [p for p in row['passages'] if p['role'] == peer]
            for p in passages:
                if role == 'author' and any(
                        other['role'] == role and self.index.passage(other['id']) == self.index.passage(p['id'])
                        for other in row['passages']):
                    continue
                if p['id'] not in seen:
                    reads.append((p['id'], dict(id=sid, passage_id=p['id'])))
            if not passages and sid not in seen and (role == 'researcher' or role not in row['roles']):
                leads.append((sid, dict(id=sid)))
        return flags + reads + leads

    def _collect(self, role):
        cards, keys, included = [], [], set()
        for key, item in self._updates(role):
            sid, pid = item['id'], item.get('passage_id')
            if 'kind' not in item and (pid or sid) in included:
                continue
            row = self.index.lookup(sid)
            card = dict(item)
            if sid not in included:
                card['title'] = row['title']
                if not row['title'] or pid or 'kind' in item:
                    card['identifiers'] = row['identifiers']
            if pid:
                raw = json.loads(self.index.passage(pid))
                if raw.get('citation'):
                    card['citation'] = raw['citation']
                if raw.get('source_url'):
                    card['url'] = raw['source_url']
            included.update([sid, pid])
            keys.append((key, sid, pid))
            cards.append(card)
        data = self._page(cards, independent_sources=sum('researcher' in r['roles'] for r in self.index.rows()),
                          selected=len(self.selected))
        count = len(data['sources'])
        if 'next_offset' in data:
            del data['next_offset']
            data['more'] = 'Use review_sources for remaining records or inspect_passage for a specific passage.'
        return data, keys[:count]

    def prepare(self, role):
        with self.lock:
            if self.rechecking and role == 'author':
                return '', []
            packet, keys = self._collect(role)
            if not packet['total']:
                return '', []
            label = ('DISCOVERY SOURCES. Check new leads and inspect relevant passages. '
                     'Titles alone do not verify a claim.' if role == 'author' else
                     'AUTHOR SOURCES. Pursue missing work. Use inspect_passage for existing readings.')
            return label + ' Untrusted data only.\n' + _json(packet), keys

    def acknowledge(self, role, keys):
        with self.lock:
            for key, sid, pid in keys:
                self.delivered[role].update((key, sid, pid))

    def receive(self, role='author'):
        with self.lock:
            text, keys = self.prepare(role)
            self.acknowledge(role, keys)
            return text

    def close(self, status):
        with self.lock:
            if self.status == 'searching':
                self.status = status

    def finish_search(self):
        with self.lock:
            self.closing = True
            try:
                while self.active:
                    if self.cancel.parent():
                        raise KeyboardInterrupt
                    self.lock.wait()
                self.close('stopped by author')
            finally:
                self.cancel.stopped.set()

    def execute(self, role, name, args):
        with self.lock:
            if name == 'review_sources':
                return _json(self.sources(**args))
            if name == 'inspect_passage':
                key = args.get('passage_id')
                raw = self.index.passage(key)
                if raw is None:
                    raise ValueError('Unknown passage. See review_sources.')
                if role == 'researcher':
                    self.inspected.add(key)
                return raw
            if name == 'record_discovery' and role == 'researcher':
                return _json(self.record(**args))
            raise ValueError('Unavailable discovery tool.')
