# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Public web discovery. Search snippets are leads; source reading uses WebTools."""
from datetime import date, datetime, timedelta, timezone
import json
import os
import re
from urllib.parse import urlencode

from .literature import EXA_SEARCH, LiteratureError, _plain


# Search terms reach public providers from both ordinary chat and scoped research.
_PRIVATE_QUERY = re.compile(
    r'(?i)(?:/(?:Users|home)/[^\s/]+/|[A-Z]:\\Users\\|-----BEGIN [^\n]*PRIVATE KEY-----|'
    r'\bBearer\s+[a-z0-9._~-]{8,}|\b(?:api[_-]?key|access[_-]?token|password|secret[_-]?key)\s*[:=]\s*\S+)')


def date_window(freshness, *, as_of=None):
    """Resolve a relative publication window against the turn's UTC date when supplied."""
    if freshness is None:
        return None
    days = {'day': 1, 'week': 7, 'month': 31, 'year': 365}
    if isinstance(freshness, str) and freshness in days:
        end = date.fromisoformat(as_of) if as_of else datetime.now(timezone.utc).date()
        return ((end - timedelta(days=days[freshness] - 1)).isoformat(), end.isoformat())
    if isinstance(freshness, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}/\d{4}-\d{2}-\d{2}', freshness):
        start, end = freshness.split('/')
        try:
            if date.fromisoformat(start) <= date.fromisoformat(end):
                return start, end
        except ValueError:
            pass
    raise LiteratureError('Use day, week, month, year, or an inclusive YYYY-MM-DD/YYYY-MM-DD publication range.',
                          code='invalid_arguments')


def _exa(library, query, count, window):
    args = {'query': query, 'numResults': count, 'textMaxCharacters': 500}
    if window:
        args.update(startPublishedDate=window[0] + 'T00:00:00Z', endPublishedDate=window[1] + 'T23:59:59.999Z')
    # Manuscript guards inspect the public query that will go out, including queries carried in a POST.
    if guard := getattr(library, 'outbound_guard', None):
        guard(EXA_SEARCH + '&' + urlencode({'q': query}))
    request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
               'params': {'name': 'web_search_advanced_exa', 'arguments': args}}
    body, content_type, _ = library._fetch(EXA_SEARCH, post_json=request, max_bytes=1_000_000)
    raw = body.decode('utf-8')
    if 'text/event-stream' in content_type:
        # Ignore keepalives and notifications preceding this request's result.
        response = {}
        for event in re.split(r'\r?\n\r?\n', raw):
            data = '\n'.join(line[5:].lstrip() for line in event.splitlines() if line.startswith('data:'))
            if data:
                message = json.loads(data)
                if message.get('id') == 1:
                    response = message
                    break
    else:
        response = json.loads(raw)
    if response.get('id') != 1 or 'error' in response:
        raise LiteratureError('Exa could not complete this public search.', code='source_unavailable')
    result = response['result']
    if result.get('isError'):
        message = ' '.join(item.get('text', '') for item in result.get('content', []) if item.get('type') == 'text')
        cause = 'reached its public search rate limit' if 'rate limit' in message.casefold() else 'could not perform the search'
        raise LiteratureError('Exa ' + cause + '.', code='source_unavailable')
    data = result.get('structuredContent')
    if not isinstance(data, dict) or 'results' not in data:
        text = next(item['text'] for item in result['content'] if item.get('type') == 'text')
        if text.startswith('No search results found.'):
            return []
        data = json.loads(text)
    return _records(library, data['results'], 'text', 'publishedDate')


def _records(library, rows, description, date_field=''):
    if not isinstance(rows, list):
        raise ValueError('Invalid search records')
    records = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        url = item.get('url')
        try:
            # Older homepages are still indexed as HTTP. Retain the published link as a lead;
            # the reader independently enforces public HTTPS before any page is fetched.
            library._url('https://' + url[7:] if isinstance(url, str) and url.startswith('http://') else url)
        except LiteratureError:
            continue
        record = {'title': _plain(item.get('title'), 512), 'url': url,
                  'description': _plain(item.get(description), 500)}
        if date_field and item.get(date_field):
            record['provider_date'] = _plain(item[date_field], 64)
        records.append(record)
    return records


def _fetch_records(library, provider, query, count, window, page, brave_key):
    try:
        if provider == 'exa':
            return _exa(library, query, count, window)
        if provider == 'mwmbl':
            body, _, _ = library._fetch('https://api.mwmbl.org/api/v2/search/?' + urlencode({'q': query}),
                                        max_bytes=1_000_000)
            return _records(library, json.loads(body)['results'], 'content')
        params = {'q': query, 'count': count}
        if page:
            params['offset'] = page
        if window:
            params['freshness'] = 'to'.join(window)
        body, _, _ = library._fetch('https://api.search.brave.com/res/v1/web/search?' + urlencode(params),
                                    headers={'X-Subscription-Token': brave_key}, max_bytes=1_000_000)
        return _records(library, json.loads(body).get('web', {}).get('results', [])[:count], 'description', 'page_age')
    except LiteratureError:
        raise
    except (KeyError, ValueError, TypeError, AttributeError, StopIteration):
        raise LiteratureError(f'{provider} returned an unreadable search response.', code='source_unavailable') from None


def search(library, query, limit, offset, freshness):
    query = library._query(query, limit)
    if len(query.splitlines()) > 1 or _PRIVATE_QUERY.search(query):
        raise LiteratureError('Use short public search terms. Omit local paths, logs and credentials.',
                              code='invalid_arguments')
    if limit > 20 or type(offset) is not int or offset < 0:
        raise LiteratureError('Use 1–20 results and a nonnegative offset.', code='invalid_arguments')
    window = date_window(freshness)
    brave_key = os.environ.get('BRAVE_SEARCH_API_KEY')
    providers = ['brave']  # A previous Brave search remains readable after its key is removed.
    if not brave_key or not library.online:
        providers.append('exa')
        if not window:
            providers.append('mwmbl')
    failures = []
    page, skip = divmod(offset, limit)
    for provider in providers:
        if provider == 'brave' and page > 9:
            if brave_key and library.online:
                raise LiteratureError('Brave accepts page offsets 0 through 9.', code='invalid_arguments')
            continue
        # Brave pages on the server. Exa returns a ranked prefix (up to 100);
        # Mwmbl returns the entire index result set in one response.
        cached_count = limit
        cache_offset = page * limit if provider == 'brave' else 0
        if provider == 'exa':
            cached_count = min(100, 10 * ((offset + limit + 9) // 10))
        if provider == 'mwmbl':
            cached_count = 0

        def fetch():
            return _fetch_records(library, provider, query, cached_count, window, page, brave_key)

        try:
            result = library._cache_search(provider, query, cached_count, fetch, offset=cache_offset, window=window,
                                           cache_only=provider == 'brave' and not brave_key)
        except LiteratureError as exc:
            if exc.code == 'offline_uncached':
                continue
            if exc.code != 'source_unavailable' and not str(exc).startswith('Source returned HTTP '):
                raise
            failures.append(f'{provider}: {exc}')
            continue
        rows = result['results']
        start = skip if provider == 'brave' else offset
        end = min(start + limit, len(rows))
        more = end < len(rows)
        if provider == 'brave':
            more = page < 9 and len(rows) == limit
        elif provider == 'exa' and len(rows) == cached_count and end < 100:
            more = True
        next_offset = cache_offset + end
        result.update(results=rows[start:end], offset=offset,
                      next_offset=next_offset if more else None)
        if window:
            result['publication_window'] = list(window)
        if failures:
            result['provider_failures'] = failures
        return result
    if not library.online:
        raise LiteratureError('Offline mode: no cached web search matches this query and date window.', code='offline_uncached')
    raise LiteratureError('Web discovery unavailable. ' + ' '.join(failures), code='source_unavailable')
