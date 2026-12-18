# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Extra literature tools. Indexed neighbours are leads. Only the ordinary paper reader supplies passages."""
import http.client
import json
import re
from urllib.parse import unquote
import xml.etree.ElementTree as ET

from .literature import ARXIV_ID, CATALOG_PAGE, LiteratureError, _digest
from .source_tasks import excluded_url
from .tools import schema


NAMES = frozenset(('trace_citations', 'read_work'))
_REQUIRED = {'search_papers', 'lookup_identifier', 'open_paper', 'read_paper', 'search_paper'}


def _permitted(library):
    return (library is not None and library.online and library.assigned_sources is None
            # A public-only reader cannot open cached manuscripts. Both tools still use
            # that same scoped library and its outbound guard for every request.
            and library.allowed_local_sources in (None, frozenset())
            and getattr(library, 'restriction', None) in (None, 'none'))


def additions(library, native):
    if not _permitted(library) or not _REQUIRED.issubset(item['function']['name'] for item in native):
        return []
    string, integer = {'type': 'string'}, {'type': 'integer'}
    return [
        schema('trace_citations',
               'Follow a key paper beyond keyword matches. Use citations for later improvements, corrections '
               'or independent terminology, references for original results behind an attribution. '
               'Supply a DOI or arXiv ID. Follow next_offset on the same index, or restart at offset 0. '
               'These are discovery leads for the work across '
               'editions. Recent results may require a separate search_papers with sort=newest.',
               {'identifier': string, 'direction': {'type': 'string', 'enum': ['citations', 'references']},
                'offset': integer, 'limit': integer}, ['identifier', 'direction']),
        schema('read_work',
               'Check a claim against the original paper in one call. Give an arXiv ID, public HTTPS paper '
               'or DOI and either a literal query (e.g. a theorem label) or a numbered line range. '
               'Omit both to read from the beginning. Continue using the returned document_id with '
               'search_paper or read_paper. A DOI may only reach a landing page. Check the edition and text.',
               {'identifier_or_url': string, 'query': string, 'start_line': integer, 'end_line': integer},
               ['identifier_or_url']),
    ]


def _source(library, value, *, for_read=False):
    if not isinstance(value, str) or not value.strip() or excluded_url(library, value):
        raise LiteratureError('Supply one permitted paper identifier or URL.', code='invalid_arguments')
    canonical, url, _ = library._canonical(value)
    if canonical.startswith('https://doi.org/'):
        doi = unquote(canonical.removeprefix('https://doi.org/'))
        if not re.fullmatch(r'10\.\d{4,9}/[^\s?#\\]+', doi) or {'', '.', '..'} & set(doi.split('/')):
            raise LiteratureError('Invalid DOI.', code='invalid_arguments')
        if doi.startswith('10.48550/arxiv.') and ARXIV_ID.fullmatch(doi.removeprefix('10.48550/arxiv.')):
            canonical = 'arxiv:' + doi.removeprefix('10.48550/arxiv.')
        else:
            return 'doi:' + doi
    if excluded_url(library, canonical):
        raise LiteratureError('The user excluded this source from the current request.')
    if for_read and canonical.startswith('arxiv:') and url.startswith('https://arxiv.org/pdf/'):
        return url
    return canonical


def _links(library, provider, key, doi, direction):
    if provider == 'OpenCitations':
        return library.citations_of(doi) if direction == 'citations' else library.references_of(doi)
    if provider == 'Crossref':
        for record in library.crossref(dois=[doi], limit=1):
            if record.get('doi') == doi and record.get('references'):
                return [ref.removeprefix('doi:') for ref in record['references']]
        return []
    return library.s2_links(key, direction, limit=1000)


def _trace(library, identifier, direction, offset=0, limit=10):
    if direction not in ('citations', 'references'):
        raise LiteratureError('Use citations or references.', code='invalid_arguments')
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= CATALOG_PAGE:
        raise LiteratureError(f'Use a nonnegative offset and a limit from 1 to {CATALOG_PAGE}.', code='invalid_arguments')
    seed = _source(library, identifier)
    if seed.startswith('arxiv:'):
        key = re.sub(r'v\d+$', '', seed[6:], flags=re.I)
        doi = '10.48550/arxiv.' + key.lower()
    elif seed.startswith('doi:'):
        key = doi = seed[4:]
    else:
        raise LiteratureError('Use one DOI or arXiv identifier.', code='invalid_arguments')
    result = {'identifier': seed, 'direction': direction, 'offset': offset,
              'evidence_kind': 'discovery_metadata_not_verified_full_text'}
    # Offsets belong to one ordered index. Keep only its identity on the scoped
    # library. The ordinary retrieval cache holds the records for later pages.
    indexes = vars(library).setdefault('_citation_indexes', {})
    previous = indexes.get((doi, direction)) if offset else None
    providers = ['OpenCitations', 'Semantic Scholar']
    if direction == 'references':
        providers.insert(1, 'Crossref')
    if previous:
        providers = [previous[0]]
    for provider in providers:
        try:
            links = _links(library, provider, key, doi, direction)
            if links:
                break
        except LiteratureError:
            if provider == providers[-1]:
                raise
    identities = ([(row.get('identifier'), row['title']) for row in links]
                  if provider == 'Semantic Scholar' else links)
    index = (provider, _digest(json.dumps(identities)))
    if previous and previous != index:
        raise LiteratureError('The citation index changed. Restart with offset 0.', code='citation_index_changed')
    indexes[doi, direction] = index
    size = len(links)
    page = links[offset:offset + limit]
    result['provider'] = provider
    if provider == 'Semantic Scholar':
        rows = page
        result['index_scope'] = 'Titled records in the first 1000 indexed links.'
    else:
        details = {}
        if page:
            try:
                details = {row['doi']: row for row in library.crossref(dois=page, limit=len(page))}
            except LiteratureError:
                pass  # The graph still supplies usable identifiers.
        rows = [details.get(d, {'doi': d}) for d in page]
        result['indexed_doi'] = doi
    fields = ('title', 'doi', 'arxiv_id', 'year', 'authors', 'venue', 'url', 'full_text_url')
    result['results'] = [{k: row[k] for k in fields if row.get(k)} for row in rows]
    if offset + len(rows) < size:
        result['next_offset'] = offset + len(rows)
    if not size:
        result['note'] = 'No indexed links found. Check the bibliography, journal DOI or an independent topic search.'
    room = library.result_room()
    if rows and len(json.dumps(result, ensure_ascii=False)) > room:
        fitted = json.loads(library._fit_result(result, room))
        if fitted.get('results'):
            return fitted
        # A long author list can crowd out even the first hit. Preserve a whole
        # identifier and advance by one, or report the limit without a looping cursor.
        first = result['results'][0]
        result['metadata_omitted'] = True
        if offset + 1 < size:
            result['next_offset'] = offset + 1
        for field in ('doi', 'arxiv_id', 'url', 'title'):
            if first.get(field):
                result['results'] = [{field: first[field]}]
                if len(json.dumps(result, ensure_ascii=False)) <= room:
                    return result
        raise LiteratureError('No complete citation fits the remaining evidence budget.', code='web_budget_exhausted')
    return result


def _read(library, identifier_or_url, query=None, start_line=None, end_line=None):
    if query is not None:
        if start_line is not None or end_line is not None:
            raise LiteratureError('Choose a literal query or a line range.', code='invalid_arguments')
        library._query(query, 1)
    if any(type(n) is not int or n < 1 for n in (start_line, end_line) if n is not None) or (
            start_line and end_line and start_line > end_line):
        raise LiteratureError('Use an increasing range of positive line numbers.', code='invalid_arguments')
    source = _source(library, identifier_or_url, for_read=True)
    try:
        paper = library.open_paper(source)
    except LiteratureError as exc:
        if source.startswith('doi:'):
            raise LiteratureError(f'{exc} Look up the DOI and search by title for a public copy. '
                                  'Verify its version before relying on it.', code=exc.code) from None
        raise
    if excluded_url(library, paper.get('source_url')):
        raise LiteratureError('The user excluded this source from the current request.')
    if query is not None:
        return library.search_paper(paper['document_id'], query)
    return library.read_paper(paper['document_id'], start_line or 1, end_line)


def execute(library, name, args):
    if not _permitted(library) or name not in NAMES:
        return json.dumps({'error': 'This operation is disabled for this assignment.'})
    if library.result_room() < 100:
        return json.dumps({'error': 'Literature output budget exhausted.'})
    try:
        if isinstance(args, str):
            args = json.loads(args)
        if not isinstance(args, dict):
            raise LiteratureError('Tool arguments must be an object.', code='invalid_arguments')
        result = (_trace if name == 'trace_citations' else _read)(library, **args)
    except LiteratureError as exc:
        result = {'error': str(exc), 'error_code': exc.code}
        if name == 'trace_citations' and exc.code != 'invalid_arguments':
            result['hint'] = 'Check the bibliography or search independently for successors and corrections.'
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, ET.ParseError, http.client.HTTPException):
        result = {'error': 'Literature operation failed. Check arguments, provider access and document format.'}
    return library._emit(result)
