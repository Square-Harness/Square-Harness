# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The tools a Proof role may use and the primary evidence it can share with the other role."""
import json
import re
from urllib.parse import parse_qs, unquote_plus, urlsplit

from .literature import CATALOG_PAGE, PROVIDERS, LiteratureError, LiteratureTools, question_urls
from .numerics.artifacts import ExperimentStore
from .numerics.session import normalize_code
from .proof_policy import evidence_policy
from .review_position import copied_phrases
from .source_tasks import instruction_prose, scoped_literature

PAPER_TOOLS = ('search_papers', 'open_paper', 'search_paper', 'read_paper')
SANDBOX_TOOLS = ('execute_python', 'read_experiment')
MAX_QUERIES = 8  # queries in one search_papers call
SEARCH = {'type': 'function', 'function': {
    'name': 'search_papers',
    'description': (
        'Search scholarly records for several queries at once. Results are merged with found_by giving the '
        'zero-based positions in searches. A query_index refers to a zero-based input position. '
        'Use next_search_offset as search_offset with unchanged arguments to read '
        'more merged results, then next_offset as offset for the next provider page of each query. '
        'also_found identifies a previously returned work with additional matching queries. '
        'Read a source before relying on it. If needed, try another formulation or provider.'),
    'parameters': {'type': 'object', 'additionalProperties': False, 'properties': {
        'queries': {'type': 'array', 'minItems': 1, 'maxItems': MAX_QUERIES, 'items': {'type': 'string'}},
        'provider': {'type': 'string', 'enum': list(PROVIDERS)},
        'limit': {'type': 'integer', 'minimum': 1, 'maximum': CATALOG_PAGE, 'description': 'Records per query (default 5).'},
        'offset': {'type': 'integer', 'minimum': 0},
        'search_offset': {'type': 'integer', 'minimum': 0},
        'sort': {'type': 'string', 'enum': ['relevance', 'newest'], 'description': 'newest: arXiv only.'}},
        'required': ['queries']}}}


def _record_key(record):
    """One work found by several queries: its DOI, else its arXiv or catalogue identifier, else its title."""
    for value in (record.get('doi'), record.get('identifier'), record.get('url')):
        if isinstance(value, str) and value.strip():
            return value.strip().lower()
    return ' '.join(re.findall(r'\w+', str(record.get('title') or '').lower())) or None


def _record(record):
    kept = {key: record[key] for key in ('title', 'year', 'doi', 'identifier', 'url', 'type', 'source')
            if record.get(key)}
    if isinstance(record.get('authors'), list):
        kept['authors'] = record['authors'][:4] + (['et al.'] if len(record['authors']) > 4 else [])
    abstract = record.get('abstract')
    if isinstance(abstract, str) and abstract.strip():
        abstract = ' '.join(abstract.split())
        kept['abstract'] = abstract[:300] + ('…' if len(abstract) > 300 else '')
    return kept


def outbound_terms(url):
    """Decode the lookup that will reach the provider, including arXiv field and boolean syntax."""
    values = [unquote_plus(url)]
    target = urlsplit(url)
    if target.hostname == 'export.arxiv.org' and target.path == '/api/query':
        for query in parse_qs(target.query).get('search_query', []):
            # arxiv_query formats plain words as all:"word" AND all:"word" before the HTTP request.
            query = re.sub(r'\b(?:all|ti|au|abs|co|jr|cat|rn|id|submittedDate):', '', query)
            values.append(re.sub(r'\s+(?:ANDNOT|AND|OR)\s+', ' ', query))
    return values


class ProofDesk:
    def __init__(self, agent, private_texts=()):
        self.workspace = agent.workspace
        self._library = self.workspace.literature or LiteratureTools(self.workspace.root)
        self.literature = self._library
        self.assigned_documents = getattr(self.literature, 'assigned_sources', None)
        self.bind_numerics()
        self.experiments = self.numerics.store if self.numerics else ExperimentStore(agent.workspace.root)
        self.requested_urls = set()
        self._search_owner, self._search_pages = None, {}
        self.protect(private_texts)

    instructions = staticmethod(evidence_policy)
    new_receipt_id = staticmethod(ExperimentStore.new_id)

    def bind_numerics(self, saved_limit=None):
        session = self.workspace.numerics
        self.numerics = session.for_proof(saved_limit) if session is not None else None

    def protect(self, private_texts):
        self.private_texts = (private_texts,) if isinstance(private_texts, str) else tuple(private_texts)

    def scope(self, goal, statement, reference_context, sources, *, restriction=None):
        original = reference_context.get('query') if isinstance(reference_context, dict) else None
        instructions = [q for q in (goal, statement, original) if isinstance(q, str)]
        if self.workspace.literature is None:
            # A direct caller may omit the library; its page size still follows the active model context.
            self._library.result_chars = self.workspace.result_chars
        self.literature = scoped_literature(self._library, *instructions, sources=sources, restriction=restriction)
        self.assigned_documents = getattr(self.literature, 'assigned_sources', None)
        self.requested_urls = set()
        self._search_owner, self._search_pages = None, {}
        request = original if isinstance(original, str) else goal or ''
        for url in question_urls(instruction_prose(request, keep_quoted_urls=True)):
            try:
                _, target, _ = self.literature._canonical(url)
            except LiteratureError:
                continue
            self.requested_urls.update((url, target))

    def check_outbound(self, url):
        """A support worker may reason about private text. Check what will actually reach each source."""
        if url in self.requested_urls:
            return
        self._check_text(outbound_terms(url))

    def _check_text(self, values):
        if any(copied_phrases({'results': values}, source) for source in self.private_texts):
            raise LiteratureError('The query repeats private source text. Use public mathematical terms or a paper identifier.')

    def schemas(self):
        papers = PAPER_TOOLS
        if self.assigned_documents is not None:
            papers = ('search_paper', 'read_paper') if self.assigned_documents else ()
        schemas = [SEARCH if s['function']['name'] == 'search_papers' else s
                   for s in self.literature.schemas() if s['function']['name'] in papers]
        if self.numerics is not None:
            for item in self.numerics.schemas():
                name = item['function']['name']
                if name in SANDBOX_TOOLS:
                    if name == 'execute_python':
                        # The full skill also describes tools outside this role. Keep its actual parameter contract.
                        description = ('Run a calculation in the isolated Python sandbox. Returns its status, '
                                       'output and experiment_id. Cite this ID if the argument uses the calculation.')
                        item = {**item, 'function': {**item['function'], 'description': description}}
                    schemas.append(item)
        return schemas

    def execute(self, name, arguments, *, receipt_id=None):
        try:
            if isinstance(arguments, str):
                arguments = json.loads(arguments)
            if not isinstance(arguments, dict):
                raise ValueError('Tool arguments must be an object')
            if name in PAPER_TOOLS:
                library = self.literature
                if self.assigned_documents is not None and name not in ('search_paper', 'read_paper'):
                    raise ValueError('This request limits evidence to the assigned sources.')
                if name == 'search_papers':
                    return self._search(arguments)
                if name == 'open_paper' and library.online:
                    query = arguments.get('identifier_or_url')
                    if isinstance(query, str) and query not in self.requested_urls:
                        self._check_text([unquote_plus(query)])
                return library.execute(name, arguments)
            if name in SANDBOX_TOOLS and self.numerics is not None:
                if name == 'execute_python':
                    return self.numerics.execute(name, arguments, experiment_id=receipt_id)
                return self.numerics.execute(name, arguments)
            raise ValueError(f'Unavailable Proof tool: {name}')
        except (ValueError, TypeError, OSError) as exc:
            return json.dumps({'error': str(exc)})

    @staticmethod
    def _search_key(arguments):
        return json.dumps([arguments.get('provider', 'arxiv'), arguments.get('queries', [arguments.get('query')]),
                           arguments.get('limit', 5), arguments.get('sort', 'relevance')])

    def restore_searches(self, owner, saved):
        """Rebuild only this role's own cursors on resume or change of attempt."""
        if owner != self._search_owner:
            self._search_owner, self._search_pages = owner, {}
            for arguments, reply in saved:
                self._remember_search(arguments, reply)

    def _remember_search(self, arguments, reply):
        try:
            page = json.loads(reply)
        except ValueError:
            return
        if not isinstance(page, dict) or 'search_offset' not in page:
            return
        pages = self._search_pages.setdefault(self._search_key(arguments), [])
        shown = {r.get('also_found') or _record_key(r): r['found_by'] for r in page.get('results', [])}
        # Preserve reply order. An earlier provider page can be continued after a later
        # one has already issued a cursor. Resume reconstructs the same order from the journal.
        # A retry of a failed sibling could insert hits before an issued cursor.
        failures = {i: s['error'] for i, s in enumerate(page.get('searches', ())) if s.get('error')}
        pages.append((arguments.get('offset', 0), page.get('next_search_offset'), shown, failures))

    def _search(self, arguments):
        """Run each query in turn through the paper library and merge the records they found."""
        queries = arguments.get('queries')
        if queries is None and isinstance(arguments.get('query'), str):
            queries = [arguments['query']]  # a call written before searches were batched
        if (not isinstance(queries, list) or not 1 <= len(queries) <= MAX_QUERIES
                or not all(isinstance(q, str) and q.strip() for q in queries)):
            raise ValueError(f'Give queries: a list of 1 to {MAX_QUERIES} nonempty search strings.')
        unknown = set(arguments) - {'queries', 'query', 'provider', 'limit', 'sort', 'offset', 'search_offset'}
        if unknown:
            raise ValueError('Unknown search_papers argument: ' + ', '.join(sorted(unknown)))
        provider = arguments.get('provider', 'arxiv')
        options = {k: arguments[k] for k in ('limit', 'sort', 'offset') if k in arguments}
        start = arguments.get('search_offset', 0)
        if type(start) is not int or start < 0:
            raise ValueError('search_offset must be a nonnegative integer')
        offset = options.get('offset', 0)
        if type(offset) is not int or offset < 0:
            raise ValueError('offset must be a nonnegative integer')
        pages = self._search_pages.get(self._search_key(arguments), ())
        failures = {}
        if start:
            failures = next((errors for previous, cursor, _, errors in reversed(pages)
                             if previous == offset and cursor == start), None)
            if failures is None:
                raise ValueError('Use next_search_offset with the same queries, provider, ordering and page.')
        if self.literature.result_room() < 100:
            raise ValueError('Literature output budget exhausted; use existing evidence.')
        searches, found = [], {}
        unique = {}
        for index, query in enumerate(queries):
            unique.setdefault(' '.join(query.split()), (index, query.strip()))
        for position, (index, query) in enumerate(unique.values()):
            search = {}
            searches.append(search)
            if position in failures:
                search.update(query_index=index, error=failures[position])
                continue
            try:
                if self.literature.online:
                    self._check_text([unquote_plus(query)])
                # Merge full provider pages before applying one tool reply allowance. Paging the
                # merged results reuses the same scoped catalogue cache, including on resume.
                value = self.literature._run_tool('search_papers', dict(query=query, provider=provider, **options))
            except (LiteratureError, ValueError) as exc:
                value = {'error': str(exc)}
            if value.get('error'):
                if start:
                    raise ValueError('A page used for this cursor is unavailable. Restart with search_offset 0.')
                search.update(query_index=index, error=value['error'])
                continue
            records = value.get('results') or []
            search.update(query=query, records=len(records), offset=value['offset'], next_offset=value['next_offset'])
            for record in records:
                key = _record_key(record)
                if key is None:
                    continue
                entry = found.setdefault(key, {**_record(record), 'found_by': []})
                if not entry['found_by'] or entry['found_by'][-1] != len(searches) - 1:
                    entry['found_by'].append(len(searches) - 1)
        # A cursor indexes the merge as of the first reply at this provider offset.
        # Deduplicating against later reads could move an unseen hit behind that cursor.
        seen = {}
        for previous, _, shown, _ in pages:
            if previous == offset:
                break
            if previous < offset:
                for key in shown.keys() & found.keys():
                    seen.setdefault(key, set()).update(shown[key])
        for key, earlier in seen.items():
            origins = set(found[key]['found_by'])
            if origins <= earlier:
                del found[key]
            else:
                found[key] = {'also_found': key, 'found_by': sorted(origins | earlier)}
        # Works found by more queries first, then in the order they were found.
        ordered = sorted(found.items(), key=lambda pair: -len(pair[1]['found_by']))
        # Keep issued positions stable, but skip works delivered since then on any other page.
        # Report only new provenance for a work that the reader already has.
        delivered = {}
        for previous, _, shown, _ in pages:
            if previous != offset:
                for key in shown.keys() & found.keys():
                    delivered.setdefault(key, set()).update(shown[key])
        remaining = []
        for position, (key, record) in enumerate(ordered[start:], start):
            if key in delivered:
                origins = set(record['found_by'])
                if origins <= delivered[key]:
                    continue
                record = {'also_found': key, 'found_by': sorted(origins | delivered[key])}
            remaining.append((position, record))
        reply = {'provider': provider, 'searches': searches, 'search_offset': start}

        def page(end):
            value = dict(reply, results=[record for _, record in remaining[:end]])
            if end < len(remaining):
                value.update(next_search_offset=remaining[end][0], results_omitted=len(remaining) - end)
            return value

        low, high = min(1, len(remaining)), len(remaining)
        room = self.literature.result_room()
        # A long query must not crowd out its own first hit or its siblings. The
        # exact argument is already in the tool call. Never repeat rejected text.
        if len(json.dumps(page(low), ensure_ascii=False)) > room:
            for (index, query), search in zip(unique.values(), searches):
                pointer = {'query_index': index}
                if 'query' in search and len(json.dumps(pointer)) < len(json.dumps({'query': query}, ensure_ascii=False)):
                    del search['query']
                    search.update(pointer)
        while low < high:
            end = (low + high + 1) // 2
            if len(json.dumps(page(end), ensure_ascii=False)) > room:
                high = end - 1
            else:
                low = end
        reply_text = self.literature._emit(page(low))
        self._remember_search(arguments, reply_text)
        return reply_text

    def _experiment(self, experiment_id, arguments=None):
        if not experiment_id:
            return None
        try:
            record = self.experiments.read_saved(experiment_id)
        except (OSError, ValueError):
            return None
        if arguments is not None and (record.get('code') != normalize_code(arguments['code']) or
                                      record.get('parameters') != (arguments.get('parameters') or {}) or
                                      record.get('seed') != arguments.get('seed')):
            return None
        return record

    def recover(self, name, arguments, receipt_id):
        """Return a completed native run from a preallocated ID; an ambiguous dispatch stays unresolved."""
        if name != 'execute_python' or not receipt_id or not isinstance(arguments.get('code'), str):
            return None
        record = self._experiment(receipt_id, arguments)
        if record is None:
            return None
        value = {key: record.get(key) for key in ('status', 'stdout', 'stderr', 'result', 'error', 'warnings',
                                                  'stdout_truncated', 'stderr_truncated')}
        if self.numerics is None:
            return json.dumps({'experiment_id': receipt_id, 'status': record['status'],
                               'message': 'The saved run was recovered. The sandbox is currently unavailable.'})
        return self.numerics._render({'experiment_id': receipt_id, **value})

    def primary_evidence(self, name, arguments, result):
        """Return the inspectable observation. Metadata hits, opinions, and failed checks are not proof evidence."""
        try:
            value = json.loads(result)
        except (ValueError, TypeError):
            return None
        if not isinstance(value, dict):
            return None
        if name == 'execute_python' and value.get('status') and value['status'] != 'ok':
            # Expose the disposition, never the output, of an actual failed attempt.
            record = self._experiment(value.get('experiment_id'), arguments)
            if record and record.get('status') == value['status']:
                return {'kind': 'experiment', 'experiment_id': record['id'], 'status': record['status']}
            return None
        if value.get('error'):
            return None
        if name == 'read_paper' and all(value.get(k) for k in ('passage', 'document_id', 'text_sha256', 'citation')):
            return {'kind': 'passage', **value}
        if name == 'read_experiment' and self.numerics is not None:
            experiment_id = arguments.get('experiment_id')
            if not experiment_id or (value.get('id') or value.get('experiment_id')) != experiment_id:
                return None
            record = self._experiment(experiment_id)
            if record and record.get('status') == 'ok':
                # A summary proves identity only. Only a read of the value establishes its contents.
                observed = {}
                if 'text' in value and value.get('part') in ('result', 'stdout'):
                    if not value.get('offset') and not value.get('next_offset') and not value.get('record_truncated'):
                        observed[value['part']] = record.get(value['part'])
                    else:
                        observed['observed_page'] = {k: value[k] for k in ('part', 'offset', 'length', 'text', 'next_offset') if k in value}
            else:
                return None
        elif name == 'execute_python' and value.get('status') == 'ok' and isinstance(arguments.get('code'), str):
            record = self._experiment(value.get('experiment_id'), arguments)
            if not record or record.get('status') != 'ok':
                return None
            observed = {k: record[k] for k in ('result', 'stdout') if k in value}
        else:
            return None
        if record.get('truncated'):
            observed.pop('result', None)
            if observed.get('observed_page', {}).get('part') == 'result':
                observed.pop('observed_page')
        evidence = {k: record.get(k) for k in ('code', 'seed', 'parameters', 'stdout_truncated', 'stderr_truncated')}
        return {'kind': 'experiment', 'experiment_id': record['id'], 'status': 'ok', **evidence,
                **{k: observed[k] for k in ('result', 'stdout', 'observed_page') if k in observed}}
