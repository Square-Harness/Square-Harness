# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The tools a Proof role may use and the primary evidence it can share with the other role."""
from contextlib import contextmanager
import json
import re
from urllib.parse import parse_qs, unquote_plus, urlsplit

from .literature import PROVIDERS, LiteratureError, LiteratureTools, question_urls
from .numerics.artifacts import ExperimentStore
from .numerics.session import normalize_code
from .proof_policy import evidence_policy
from .review_position import copied_phrases
from .source_tasks import instruction_prose, scoped_literature

PAPER_TOOLS = ('search_papers', 'open_paper', 'search_paper', 'read_paper')
ADDRESS = re.compile(r'(?:https?://|\b10\.\d{4,9}/)[!-~]+')  # a web address or a DOI
SANDBOX_TOOLS = ('execute_python', 'read_experiment')
MAX_QUERIES = 8  # queries in one search_papers call
# TeX markup and relation signs: a catalogue search reads titles and abstracts, where a formula typed by the model
# never matches. L^2, Tr(A) or a one-letter name are accepted.
FORMULA = re.compile(r'[\\${}=<>≤≥≠]')
SEARCH = {'type': 'function', 'function': {
    'name': 'search_papers',
    'description': (
        'Search scholarly records for several queries at once: up to 8 short queries in plain words that together '
        'cover the topic (synonyms, the usual name of the object or inequality, related theorems and authors). '
        'A search reads titles, abstracts and catalogue data, not full text. arXiv returns only records that '
        'contain every word of a query, so keep its queries to a few words. Write words, not formulas: a query with '
        'TeX markup ($, backslash, braces) or a relation sign (=, <, >, ≤, ≥) is not run; L^2 or Tr(A) are fine. '
        'zbMATH (au: author, ti: title words) and Crossref also find books. Duplicates are merged: each record lists '
        'the queries that found it. Abstracts are not proof evidence; open and read a source before relying on it.'),
    'parameters': {'type': 'object', 'additionalProperties': False, 'properties': {
        'queries': {'type': 'array', 'minItems': 1, 'maxItems': MAX_QUERIES, 'items': {'type': 'string'}},
        'provider': {'type': 'string', 'enum': list(PROVIDERS)},
        'limit': {'type': 'integer', 'minimum': 1, 'maximum': 20, 'description': 'Records per query (default 5).'},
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
        self.conversation = ()  # Texts whose words are private too. An address or DOI they cite can be opened.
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
        request = original if isinstance(original, str) else goal or ''
        for url in question_urls(instruction_prose(request, keep_quoted_urls=True)):
            try:
                _, target, _ = self.literature._canonical(url)
            except LiteratureError:
                continue
            self.requested_urls.update((url, target))

    @contextmanager
    def replies_within(self, chars):
        """Page what the readers return to at most ``chars`` characters each."""
        readers = [r for r in (self.literature, self.numerics) if r is not None]
        before = [r.result_chars for r in readers]
        for reader in readers:
            reader.result_chars = min(reader.result_chars, chars)
        try:
            yield
        finally:
            for reader, saved in zip(readers, before):
                reader.result_chars = saved

    def check_outbound(self, url):
        """A support worker may reason about private text. Check what will actually reach each source."""
        if url in self.requested_urls:
            return
        self._check_text(outbound_terms(url), opening=True)

    def _check_text(self, values, *, opening=False):
        conversation = (ADDRESS.sub(' ', text) for text in self.conversation) if opening else self.conversation
        if any(copied_phrases({'results': values}, source) for source in (*self.private_texts, *conversation)):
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
                        self._check_text([unquote_plus(query)], opening=True)
                return library.execute(name, arguments)
            if name in SANDBOX_TOOLS and self.numerics is not None:
                if name == 'execute_python':
                    return self.numerics.execute(name, arguments, experiment_id=receipt_id)
                return self.numerics.execute(name, arguments)
            raise ValueError(f'Unavailable Proof tool: {name}')
        except (ValueError, TypeError, OSError) as exc:
            return json.dumps({'error': str(exc)})

    def _search(self, arguments):
        """Run each query in turn through the paper library and merge the records they found."""
        queries = arguments.get('queries')
        if queries is None and isinstance(arguments.get('query'), str):
            queries = [arguments['query']]  # a call written before searches were batched
        if (not isinstance(queries, list) or not 1 <= len(queries) <= MAX_QUERIES
                or not all(isinstance(q, str) and q.strip() for q in queries)):
            raise ValueError(f'Give queries: a list of 1 to {MAX_QUERIES} nonempty search strings.')
        unknown = set(arguments) - {'queries', 'query', 'provider', 'limit', 'sort'}
        if unknown:
            raise ValueError('Unknown search_papers argument: ' + ', '.join(sorted(unknown)))
        provider, limit = arguments.get('provider', 'arxiv'), arguments.get('limit', 5)
        if type(limit) is not int or not 1 <= limit <= 20:
            raise ValueError('limit is the number of records per query, from 1 to 20.')
        options = {'provider': provider, 'limit': limit, **({'sort': arguments['sort']} if 'sort' in arguments else {})}
        searches, found = [], {}
        for query in dict.fromkeys(' '.join(q.split()) for q in queries):
            search = {'query': query}
            searches.append(search)
            signs = sorted(set(FORMULA.findall(query)))
            if signs:
                search['error'] = ('Not run: write words, not a formula (remove ' + ' '.join(signs) + '). '
                                   'For example: heat kernel upper bound Riemannian manifold.')
                continue
            try:
                if self.literature.online:
                    self._check_text([unquote_plus(query)])
                value = json.loads(self.literature.execute('search_papers', {'query': query, **options}))
            except (LiteratureError, ValueError) as exc:
                value = {'error': str(exc)}
            if value.get('error'):
                search['error'] = value['error']
                continue
            records = value.get('results') or []
            search['records'] = len(records)
            for record in records:
                key = _record_key(record)
                if key is None:
                    continue
                entry = found.setdefault(key, {**_record(record), 'found_by': []})
                entry['found_by'].append(len(searches) - 1)
        # Works found by more queries first, then in the order they were found.
        results = sorted(found.values(), key=lambda r: -len(r['found_by']))
        reply = {'provider': provider, 'searches': searches, 'results': results,
                 'note': 'found_by lists the positions in searches of the queries that found a record.'}
        room = self.literature.result_chars  # one tool reply: a share of the model's context (tools.result_budget)
        while results and len(json.dumps(reply, ensure_ascii=False)) > room:
            results.pop()
            reply['omitted_records'] = reply.get('omitted_records', 0) + 1
        return json.dumps(reply, ensure_ascii=False)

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
        if not isinstance(value, dict) or value.get('error'):
            return None
        if name == 'read_paper' and all(value.get(k) for k in ('passage', 'document_id', 'text_sha256', 'citation')):
            return {'kind': 'passage', **value}
        if name == 'read_experiment' and self.numerics is not None:
            experiment_id = arguments.get('experiment_id')
            if not experiment_id or (value.get('id') or value.get('experiment_id')) != experiment_id:
                return None
            record = self._experiment(experiment_id)
            if record and record.get('status') == 'ok':
                # A summary and a paged read can both establish the identity of this native run.
                # Project the observable result into the same result allowance as the tool itself.
                observable = self.numerics._render({'experiment_id': experiment_id, 'status': 'ok',
                                                     'result': record.get('result'), 'stdout': record.get('stdout')})
                observed = json.loads(observable)
                if 'text' in value and value.get('part') in ('result', 'stdout'):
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
        evidence = {k: record.get(k) for k in ('code', 'seed', 'parameters', 'stdout_truncated', 'stderr_truncated')}
        return {'kind': 'experiment', 'experiment_id': record['id'], 'status': 'ok', **evidence,
                **{k: observed[k] for k in ('result', 'stdout', 'observed_page') if k in observed}}
