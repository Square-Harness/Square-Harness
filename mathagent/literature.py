# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Bounded, opt-in literature retrieval with local, source-addressable evidence.

Network responses are untrusted source data, never agent instructions. Credentials
stay in HTTP headers. HTTPS connects to a validated address with the original
hostname for TLS, so a second DNS lookup cannot turn a public URL into localhost.
"""
from datetime import datetime, timezone
from bisect import bisect_right
from contextlib import contextmanager, nullcontext
import codecs
import hashlib
from html import unescape
from html.parser import HTMLParser
import http.client
from functools import lru_cache
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import threading
import zlib
from weakref import WeakValueDictionary
from urllib.parse import quote, unquote, unquote_plus, urlencode, urljoin, urlsplit, urlunsplit
import xml.etree.ElementTree as ET

from . import arxiv_gate
from .robots import Robots
from .author_names import byline_review, crossref_byline, latin_key
from .tools import (ENCODING_NAMES, LOCAL_PDF_BYTES, decode_text, editor_lines, file_digest as _file_digest,
                    file_fingerprint as _fingerprint, result_budget, source_file)
from .arxiv_source import SourceArchiveError, assemble_source_manuscript, extract_source, is_source_archive

BACKEND_VERSION = 'literature-v1'
CATALOG_PAGE = 100  # maximum supported search page
EXA_SEARCH = 'https://mcp.exa.ai/mcp?tools=web_search_advanced_exa'
QUOTA_HOSTS = {'api.semanticscholar.org': 'semantic_scholar', 'api.crossref.org': 'crossref',
               'api.zbmath.org': 'zbmath', 'export.arxiv.org': 'arxiv', 'arxiv.org': 'arxiv',
               'openlibrary.org': 'openlibrary', 'api.opencitations.net': 'opencitations',
               'api.search.brave.com': 'brave', 'mcp.exa.ai': 'exa', 'api.mwmbl.org': 'mwmbl'}
_RATE_LOCK = threading.Lock()
_LAST_REQUEST = {}
# Most sites that set a delay between two pages ask for 30 seconds or less. One asked for 1,200, and the reader held its
# worker that long. Beyond a minute the caller decides: read something else, or come back.
SITE_WAIT = 60
_HOST_LOCKS = {}
MAX_BYTES = 10_000_000  # a download, a cache file, a local text manuscript (a local PDF: LOCAL_PDF_BYTES)
# Scholarly hosts whose plain-HTTP links (old papers, MathSciNet exports, .bib files) are read over HTTPS.
_UPGRADABLE = re.compile(r'http://((?:www\.)?arxiv\.org|export\.arxiv\.org|(?:dx\.)?doi\.org|(?:www\.)?zbmath\.org)(?=[/?#]|$)', re.I)
ARXIV_BACKOFF = (15.0, 30.0)  # seconds after an arXiv HTTP 429 without Retry-After: at least its 15 s pacing
STRIKES = 2  # failed requests in a row (each retried once) before a provider is marked down
DOWN_COOLDOWN = 240  # seconds before a provider marked down is probed again (never for TLS failures)
MAX_TEXT = 4_000_000
DOCUMENT_META_BYTES = 1_000_000
ARXIV_HOSTS = frozenset({'arxiv.org', 'www.arxiv.org', 'export.arxiv.org'})
UNLIMITED_SOURCE = (1 << 53) - 1  # JSON-safe integer for fresh jobs without an operator quota.
TOOL_NAMES = {'search_papers', 'search_web', 'find_quotes', 'open_paper', 'read_paper', 'search_paper', 'lookup_identifier'}
PROVIDERS = ('arxiv', 'semantic_scholar', 'zbmath', 'crossref', 'openlibrary')
QUOTE_SOURCES = ('auto', 'topic', 'chain')
API_HOSTS = frozenset({'api.crossref.org', 'api.opencitations.net', 'api.search.brave.com',
                      'api.semanticscholar.org', 'api.zbmath.org', 'export.arxiv.org'})
ARXIV_ID = re.compile(r'(?:\d{4}\.\d{4,5}|[a-z][a-z.\-]*/\d{7})(?:v\d+)?', re.I)
DOC_ID = re.compile(r'doc-[0-9a-f]{24}')


def upgrade_url(value):
    """A plain-HTTP link to arXiv, doi.org or zbMATH read over HTTPS; every other value unchanged."""
    return _UPGRADABLE.sub(lambda m: 'https://' + m.group(1), value, count=1) if isinstance(value, str) and _UPGRADABLE.match(value) else value


def https_url(value):
    """Try a web link's HTTPS counterpart. The result still needs all public URL checks."""
    return 'https://' + value[7:] if isinstance(value, str) and value.lower().startswith('http://') else value


def uri_component(value):
    """Encode non-ASCII in an IRI component, preserving delimiters and existing escapes verbatim."""
    return re.sub(r'[^\x00-\x7f]+', lambda m: quote(m[0]), value) if not value.isascii() else value


def arxiv_abstract_id(parts):
    if parts.hostname in ARXIV_HOSTS and parts.path.startswith('/abs/'):
        identifier = parts.path[5:].removesuffix('/')
        if ARXIV_ID.fullmatch(identifier):
            return identifier


def _citation_token(value):
    """Strip surrounding prose punctuation, preserving balanced delimiters and internal DOI punctuation."""
    raw = value.rstrip('.,;:!?»”’。，—')
    raw = re.sub(r'^(\*{1,3}|`+|_{1,2})(.+?)\1$', r'\2', raw)
    while raw.endswith((')', ']')):
        if raw.count(raw[-1]) <= raw.count('(' if raw[-1] == ')' else '['):
            break
        raw = raw[:-1].rstrip('.,;:')
    return raw


def registry_identifier(value, kind='', *, resolve_aliases=True):
    """One typed registry ID from a complete field. Never search URL parameters for possible IDs."""
    if not isinstance(value, str):
        return None
    raw = re.sub(r'\\([_%&#])', r'\1', value.replace('\u00ad', '').strip()).lower()
    if kind == 'url':
        raw = _citation_token(raw)
    raw = re.sub(r'^(?:doi|arxiv|zbl)\s*:\s*(?=https?://)', '', raw)
    doi = re.fullmatch(r'https?://(?:dx\.)?doi\.org/([^?#]+)(?:[?#].*)?', raw)
    arxiv = re.fullmatch(r'https?://(?:(?:www|export)\.)?arxiv\.org/(?:abs|pdf|html)/'
                         r'([^?#]+?)(?:\.pdf)?/?(?:[?#].*)?', raw)
    zbl = re.fullmatch(r'https?://(?:www\.)?zbmath\.org/(?:\?q=an(?::|%3a))?([\d.]+)/?(?:[&#?].*)?', raw)
    if zbl or raw.startswith('zbl:') or kind == 'zbl':
        number = zbl[1] if zbl else raw.removeprefix('zbl:').strip()
        if re.fullmatch(r'\d+(?:\.\d+)*', number):
            return 'zbl:' + number
        # Older cached zbMATH preprints put the arXiv identifier in the Zbl field.
        if not number.startswith('arxiv:'):
            return None
        raw = number
    if doi:
        raw = 'doi:' + doi[1]
    elif kind == 'url' and re.match('https?://', raw) and not arxiv:
        # A publisher can use the DOI as a path suffix. Keep query, fragment and credentials private.
        path = re.fullmatch(r'https?://[^/@?#]+/[^/?#]+/(?:[^?#]*/)?(10\.\d{4,9}/[a-z0-9._();:+-]+)(?:[?#].*)?', raw)
        if not path:
            return None
        raw = 'doi:' + path[1]
    if arxiv:
        raw = 'arxiv:' + arxiv[1]
    number = raw.removeprefix('doi:').strip()
    if number.startswith('10.'):
        number = unquote(number).lower()
        if '?' in number or '#' in number:
            return None  # An ambiguous bare query or fragment may include private parameters.
        if not re.fullmatch(r'10\.\d{4,9}/(?:[^\s\x00-\x1f<>{}"\\]|<[^\s<>{}"\\]*>)+', number):
            return None
        preprint = number.removeprefix('10.48550/arxiv.')
        if not resolve_aliases or preprint == number or not ARXIV_ID.fullmatch(preprint):
            return 'doi:' + number
        raw = 'arxiv:' + preprint
    number = raw.removeprefix('arxiv:').strip()
    if (kind != 'doi' or raw.startswith('arxiv:')) and ARXIV_ID.fullmatch(number) and not re.search(r'v0\d*$', number):
        # Pre-2007 subject classes are optional aliases for the same archive/number.
        return 'arxiv:' + re.sub(r'\.[a-z]{2}(?=/)', '', number)


def question_urls(text):
    """Explicit URLs in a reference question, excluding surrounding prose and Markdown delimiters."""
    result = []
    # Keep brackets inside query parameters. Stop at a Markdown label's closing ](.
    for match in re.findall(r'https?://(?:[^\s<>"`\]]|\](?!\())+', text, flags=re.I):
        url = match.rstrip('.,;:\'”’')
        for left, right in [('(', ')'), ('[', ']')]:
            while url.endswith(right) and url.count(right) > url.count(left):
                url = url[:-1]
        result.append(url)
    return list(dict.fromkeys(result))


class _Gate:
    """One request at a time per host, shared by every job of this process; an urgent requester (an interactive
    check) is let through before waiting background requesters. The pacing between requests is unchanged."""

    def __init__(self):
        self.condition = threading.Condition()
        self.busy, self.urgent = False, 0

    def __enter__(self):
        return self

    def hold(self, urgent, cancelled=lambda: False):
        with self.condition:
            self.urgent += bool(urgent)
            try:
                while self.busy or (not urgent and self.urgent):
                    if cancelled():
                        raise KeyboardInterrupt  # a pause request stops waiting for another job's turn
                    self.condition.wait(0.1)
            finally:
                self.urgent -= bool(urgent)
            self.busy = True
        return self

    def __exit__(self, *exc):
        with self.condition:
            self.busy = False
            self.condition.notify_all()


class LiteratureError(ValueError):
    """A safe user-visible error (never containing request credentials)."""
    def __init__(self, message, *, code='source_error', http_status=None):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


@lru_cache(maxsize=1)
def _tls_context():
    return ssl.create_default_context()


# Mozilla-derived CA bundles that some Python builds do not read by default: a
# standalone Python on macOS reads /etc/ssl/cert.pem, which can lag behind the
# roots a source has moved to (zbMATH's HARICA chain, in November 2026).
EXTRA_CA_FILES = ('/opt/homebrew/etc/ca-certificates/cert.pem', '/usr/local/etc/ca-certificates/cert.pem',
                  '/opt/homebrew/etc/openssl@3/cert.pem', '/usr/local/etc/openssl@3/cert.pem',
                  '/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt')


@lru_cache(maxsize=1)
def _wider_tls_context():
    """The default trust plus the platform's other Mozilla-derived CA bundles, or None if there are none.

    Used only after the default store failed to verify a chain; hostname checks stay on."""
    context, loaded = ssl.create_default_context(), 0
    candidates = list(EXTRA_CA_FILES)
    try:
        import certifi  # optional: present in many environments, never required
        candidates.insert(0, certifi.where())
    except ImportError:
        pass
    for path in candidates:
        try:
            if os.path.isfile(path):
                context.load_verify_locations(cafile=path)
                loaded += 1
        except (OSError, ssl.SSLError):
            continue
    return context if loaded else None


HTML_EXTRACTOR = 'structured HTML v2'
TEXT_EXTRACTOR = 'decoded public text v2'
TEX_EXTRACTOR = 'bounded read-only TeX source reader v2'  # v2 counts lines as an editor does


def _edition_id(canonical, metadata):
    """The same bytes can resolve links differently or be served as a different kind of evidence."""
    raw, text = metadata.get('sha256'), metadata.get('text_sha256')
    if metadata.get('extractor') == 'stdlib HTMLParser with math alttext':
        # Earlier arXiv watermark evidence binds the three-field identity.
        identity = f'{canonical}:{raw}:{text}'
    else:
        identity = json.dumps([canonical, raw, text, metadata.get('extractor'),
                               metadata.get('requested_url'), metadata.get('source_url'), metadata.get('content_type')])
    return 'doc-' + _digest(identity)[:24]


_PAPER_MEDIA = frozenset({
    'text/plain', 'text/markdown', 'text/x-markdown', 'text/x-tex', 'text/tex', 'text/x-latex',
    'application/x-tex', 'application/x-latex',
})
_TEXT_MEDIA = _PAPER_MEDIA | {
    'text/x-bibtex', 'text/bibtex', 'application/x-bibtex',
    'application/bibtex', 'text/x-sage', 'application/x-sage', 'text/x-python', 'application/atom+xml',
}


def _text_kind(content_type):
    media = content_type.partition(';')[0].strip().lower()
    if media in _TEXT_MEDIA:
        return 'text'
    if media.endswith('+json') or media in ('application/json', 'text/json'):
        return 'json'
    return {'text/csv': 'csv', 'application/csv': 'csv', 'text/tab-separated-values': 'tsv', 'text/tsv': 'tsv'}.get(media)


# Use the Web interpretation of legacy labels. The Python codecs for the
# narrower encodings omit characters served by publishers under those names.
_WEB_CODECS = {'iso8859-1': 'cp1252', 'ascii': 'cp1252', 'iso8859-9': 'cp1254',
               'gb2312': 'gbk', 'shift_jis': 'cp932', 'euc_kr': 'cp949', 'iso8859-11': 'cp874'}


def _charset(media):
    match = re.search(r'(?:^|;)\s*charset\s*=\s*["\']?([\w.-]+)', media, re.I | re.ASCII)
    return match[1] if match else None


class _HTMLCharset(HTMLParser):
    """Only meta elements can declare an encoding. Ignore comments and script literals."""
    label = None

    def handle_starttag(self, tag, attrs):
        if tag == 'meta' and not self.label:
            attrs = dict(attrs)
            self.label = (attrs.get('charset') or '').strip()
            if not self.label and (attrs.get('http-equiv') or '').lower() == 'content-type':
                self.label = _charset(attrs.get('content') or '')


def decode_page(body, content_type=''):
    """Decode public text once, keeping the local file and TeX encoding rules separate."""
    if body.startswith((codecs.BOM_UTF8, codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return decode_text(body, 'public source')[0]
    media = content_type.partition(';')[0].strip().lower()
    xml = media.endswith('+xml') or media in ('application/xml', 'text/xml')
    label = _charset(content_type)
    if not label and (xml or not _text_kind(content_type)):
        head = body[:8192].decode('latin-1')
        if xml or head.startswith('<?xml'):
            match = re.match(r'<\?xml\s[^>]*\bencoding\s*=\s*["\']([\w.-]+)', head, re.I | re.ASCII)
            label = match[1] if match else None
        else:
            parser = _HTMLCharset()
            parser.feed(head)
            label = parser.label
            # In-band HTML declarations are already ASCII-compatible.
            if label and label.lower() in ('utf-16', 'utf-16be', 'utf-16le'):
                label = 'utf-8'
    if label:
        try:
            codec = codecs.lookup(label).name
            if codec in _WEB_CODECS:
                codec = _WEB_CODECS[codec]
            if codec.startswith(('utf-', 'iso8859-', 'cp', 'gb', 'big5', 'euc_', 'iso2022_', 'koi8-', 'mac-')):
                return body.decode(codec)
        except (UnicodeError, LookupError):
            pass
    return decode_text(body, 'public source')[0]


def _public_text(body, media, kind):
    text = decode_page(body, media)
    if '\x00' in text:
        raise LiteratureError('Unsupported binary content in a text response.')
    # Metadata, programs and data files can be read but do not constitute a paper.
    mime = media.partition(';')[0].strip().lower()
    eligible = mime in _PAPER_MEDIA
    if text.lstrip().lower().startswith(('<!doctype html', '<html')):
        eligible = False
    return text, {'source_kind': kind, 'article_body': eligible}


def line_matches(lines, query):
    """Literal, whitespace-tolerant matches with exact original line ranges."""
    text, starts, cursor = '\n'.join(lines), [], 0
    for line in lines:
        starts.append(cursor)
        cursor += len(line) + 1
    previous = -1
    pattern = r'\s+'.join(re.escape(word) for word in query.split())
    for match in re.finditer(pattern, text, re.I):
        first = bisect_right(starts, match.start()) - 1
        if first == previous:
            continue
        previous = first
        last = bisect_right(starts, match.end() - 1) - 1
        begin, end = max(starts[first], match.start() - 160), starts[last] + len(lines[last])
        yield {'line': first + 1, 'end_line': last + 1, 'passage': text[begin:min(end, begin + 500)],
               'partial_line': begin > starts[first] or end > begin + 500 or last >= first + 80}


def source_page(lines, source_id, fields, start_line, end_line, start_column, cap, *, label=""):
    """Fit a numbered source excerpt and its exact continuation into the serialized result budget."""
    if end_line is None:
        end_line = len(lines)
    if (any(type(n) is not int for n in (start_line, end_line, start_column))
            or not 1 <= start_line <= min(end_line, len(lines))
            or not 1 <= start_column <= max(1, len(lines[start_line - 1]))):
        raise LiteratureError('Read an existing range of lines and a valid starting column', code='invalid_arguments')
    requested_end = min(end_line, len(lines))
    # Reserve the real JSON envelope (including the source URL), using the longest line/column
    # numbers this page could return. Account for escaping, so _emit never clips an advanced cursor.
    result = {**fields, 'total_lines': len(lines), 'start_line': start_line, 'start_column': start_column,
              'end_line': requested_end, 'citation': f'{source_id}:L{start_line}-L{requested_end}',
              'passage': '', 'lines_complete': False, 'truncated': False,
              'next_line': requested_end + 1, 'next_column': MAX_TEXT + 1}
    available = cap - len(json.dumps(result, ensure_ascii=False)) - 2
    selected, end, column = [], start_line - 1, start_column
    next_line = next_column = None
    for number in range(start_line, requested_end + 1):
        line = lines[number - 1]
        prefix = f'{label}{number}: '
        start = column - 1
        room = available - len(prefix) - (2 if selected else 0)  # JSON's escaped newline
        count = min(max(0, room), len(line) - start)
        part = line[start:start + count]
        size = len(json.dumps(part, ensure_ascii=False)) - 2
        if size > room and room > 0:
            lo, hi = 0, count
            while lo < hi:
                mid = (lo + hi + 1) // 2
                if len(json.dumps(part[:mid], ensure_ascii=False)) - 2 <= room:
                    lo = mid
                else:
                    hi = mid - 1
            part, count = part[:lo], lo
            size = len(json.dumps(part, ensure_ascii=False)) - 2
        if room < 0 or (not count and line) or (selected and start + count < len(line)):
            next_line, next_column = number, column
            break
        selected.append(prefix + part)
        available = room - size
        end = number
        if start + count < len(line):
            next_line, next_column = number, column + count
            break
        column = 1
    if not selected:
        raise LiteratureError('The remaining evidence budget cannot fit one source character and its citation.', code='web_budget_exhausted')
    if next_line is None and end < len(lines):
        next_line, next_column = end + 1, 1
    complete = start_column == 1 and (next_line != end)
    return {**result, 'end_line': end, 'citation': f'{source_id}:L{start_line}-L{end}',
            'passage': '\n'.join(selected), 'truncated': not complete or end < requested_end, 'lines_complete': complete,
            'next_line': next_line, 'next_column': next_column}


def match_page(lines, query, source_id, fields, offset, limit, cap, annotate):
    if type(offset) is not int or offset < 0 or limit is not None and (type(limit) is not int or limit <= 0):
        raise LiteratureError('Use a nonnegative match offset and a positive limit', code='invalid_arguments')
    result = {**fields, 'query': query, 'matches': [], 'total_matches': 0, 'next_offset': None, 'truncated': False}
    room = cap - len(json.dumps(result, ensure_ascii=False)) - 30
    total, full = 0, False
    for hit in line_matches(lines, query):
        total += 1
        if total <= offset or full or limit is not None and len(result['matches']) >= limit:
            continue
        hit.update(citation=f'{source_id}:L{hit["line"]}-L{hit["end_line"]}')
        annotate(hit)
        size = len(json.dumps(hit, ensure_ascii=False)) + 2
        if size > room:
            full = True
            continue
        result['matches'].append(hit)
        room -= size
    if total > offset and not result['matches']:
        raise LiteratureError('One matching excerpt exceeds the remaining evidence budget', code='web_budget_exhausted')
    following = offset + len(result['matches'])
    result.update(total_matches=total, next_offset=following if following < total else None, truncated=following < total)
    return result


def arxiv_query(query):
    """Conjoin plain topic words, preserving explicit fields and Boolean syntax."""
    if re.search(r'\b(?:all|ti|au|abs|co|jr|cat|rn|id|submittedDate):', query):
        return query
    tokens = list(re.finditer(r'"[^"\n]*"|[()]|[^\s()"]+', query))
    parts, depth, operand, cursor = [], 0, False, 0
    for match in tokens:
        if query[cursor:match.start()].strip():
            raise LiteratureError('Unbalanced quotes in arXiv search query')
        token, cursor = match[0], match.end()
        if token == ')':
            if not depth or not operand:
                raise LiteratureError('Invalid arXiv Boolean query')
            depth -= 1
        elif token in ('AND', 'OR', 'ANDNOT'):
            if not operand:
                raise LiteratureError('Invalid arXiv Boolean query')
            operand = False
        else:
            if operand:
                parts.append('AND')
            if token == '(':
                depth += 1
                operand = False
            else:
                token = 'all:' + (token if token.startswith('"') else json.dumps(token, ensure_ascii=False))
                operand = True
        parts.append(token)
    if depth or not operand or query[cursor:].strip():
        raise LiteratureError('Unbalanced or incomplete arXiv search query')
    return ' '.join(parts)


def _stamp():
    return datetime.now(timezone.utc).isoformat()


def _digest(value):
    if isinstance(value, str):
        value = value.encode('utf-8')
    return hashlib.sha256(value).hexdigest()


def _plain(value, size=1000):
    return ' '.join(str(value or '').split())[:size]


def _crossref_key(query, filters, offset, texts, abstract):
    return json.dumps([query, filters, offset] + (['texts'] if texts else [])
                      + ([f'abstract {abstract}'] if abstract is not None and abstract != 900 else []))


def _crossref_dates(record):
    """Crossref's issued date may precede the print volume. Keep each supplied precision."""
    dates = {}
    for field in ('issue-print', 'published-print', 'issued', 'published-online'):
        date = ((record.get('journal-issue') or {}).get('published-print')
                if field == 'issue-print' else record.get(field))
        parts = ((date or {}).get('date-parts') or [[]])[0]
        if parts and all(type(part) is int for part in parts):
            dates[field.replace('-', '_')] = '-'.join(f'{part:02}' for part in parts)
            dates.setdefault('year', parts[0])
    dates.setdefault('year', None)
    return dates


def _crossref_title(raw):
    """Some records carry equivalent TeX and MathML presentations of the same inline formula."""
    title = str(raw or '')
    def choose_formula(match):
        tex = re.search(r'<(?:[\w-]+:)?tex-math\b[^>]*>(.*?)</(?:[\w-]+:)?tex-math\s*>', match[1], re.I | re.S)
        return tex[1] if tex else match[1]
    title = re.sub(r'<(?:[\w-]+:)?alternatives\b[^>]*>(.*?)</(?:[\w-]+:)?alternatives\s*>',
                   choose_formula, title, flags=re.I | re.S)
    tags = (r'</?(?:[\w-]+:)?(?:title|p|inline-formula|disp-formula|tex-math|math|semantics|annotation|'
            r'm[a-z]+|i|b|em|strong|italic|bold|sub|sup|span|scp|sc)\b[^<>]*>')
    title = _plain(unescape(re.sub(tags, '', title.replace('<![CDATA[', '').replace(']]>', ''), flags=re.I)), 1200)
    # Some feeds (and older cached records) have already flattened the two alternatives.
    title = re.sub(r'\$\$(\\math(?:bb|bf|rm)\s*\{([A-Za-z])\}\s*\^\s*\{?([A-Za-z0-9]+)\}?)\$\$'
                   r'\s+\2\s+\3(?!\w)', r'$\1$', title)
    return re.sub(r'\$\$(.+?)\$\$', r'$\1$', title)


def _schema(name, description, properties, required):
    return {'type': 'function', 'function': {'name': name, 'description': description,
        'parameters': {'type': 'object', 'properties': properties,
                       'required': required, 'additionalProperties': False}}}


PLACE_WORDS = r'(?<![A-Za-z])(?:theorem|thm|lemma|lem|proposition|prop|corollary|cor|section|sect|sec|chapter|chap|ch|remark|rem|§)'


def _fold(text):
    import unicodedata
    text = unicodedata.normalize('NFKD', str(text or ''))
    return ''.join(c for c in text if not unicodedata.combining(c)).casefold()


# Chinese, Japanese, Thai, Lao, Burmese and Khmer leave no space between words. About two of their characters make one.
_UNSPACED = '\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003ffff'


def search_words(text):
    return re.findall(rf'(?=\w)[{_UNSPACED}]|[^\W{_UNSPACED}]+', _fold(text))


def phrase(words):
    return ' ' + ' '.join(words) + ' '


def _length(words):
    """In words. A character of a script without spaces counts for half."""
    return sum(.5 if re.match(f'[{_UNSPACED}]', word) else 1 for word in words)


def private_phrases(text):
    """A private text as `repeats` reads it: as it stands, and without its LaTeX commands, which would break a sentence.
    An address or a DOI in it is not private prose."""
    from .proof_tools import ADDRESS
    text = ADDRESS.sub(' ', text)
    plain = re.sub(r'\\[`\'^"~=.]\s*\{?([A-Za-z])\}?|\\[uvHck]\s*\{([A-Za-z])\}', lambda m: m.group(1) or m.group(2), text)
    return [phrase(search_words(text)), phrase(search_words(re.sub(r'\\[a-zA-Z]+|[{}$~_]', ' ', plain)))]


def repeats(query, private, requested, public=()):
    """Whether a search copies five words in a row, or all of three or four, from a private text and not from the request.
    The texts are given as phrases. `public`: titles that a public index returned. A file that cites a work does not make
    its title private. A title of fewer than five words is too common to tell a citation from the user's own sentence."""
    if public := [title for title in public if _length(title.split()) >= 5]:
        text = phrase(search_words(query))
        for title in public:
            text = text.replace(title, ' \0 ')
        requested += ''.join(public)
        return any(repeats(part, private, requested) for part in text.split('\0'))
    words = search_words(query)
    sizes = [.5 if re.match(f'[{_UNSPACED}]', word) else 1 for word in words]
    long = min(5, sum(sizes))
    if long < 3:
        return False
    for start in range(len(words)):
        end = next((n for n in range(start + 1, len(words) + 1) if sum(sizes[start:n]) >= long), None)
        if end is None:
            return False
        run = phrase(words[start:end])
        if run not in requested and any(run in text for text in private):
            return True
    return False


LABEL_WORDS = r'(?:theorem|thm|lemma|proposition|prop|corollary|cor|remark)'


def place_number(locator):
    """The checkable part of a locator: '9.26' in 'Theorem 9.26', 'A' or 'B.2' in 'Theorem A' or 'Lemma B.2'.
    A bare integer is ambiguous. Keep its explicit label so it must also occur in the evidence. Identifiers
    ('Zbl 0276.60013', a DOI, an arXiv number) are not places."""
    text = re.sub(r'\b(?:zbl|mr|doi|arxiv)\b\.?:?\s*\S+|\b10\.\d{4,9}/\S+|\b\d{4}\.\d{4,5}(?:v\d+)?\b', ' ',
                  str(locator or ''), flags=re.I)
    named = re.findall(r'(?<![A-Za-z])(?i:' + LABEL_WORDS + r')\.?\s*(\d+(?:\.\d+)+[a-z]?|[A-Z](?:\.\d+)*(?![\w]|\.\d))', text)
    if named:
        return named[0]
    # Single-part and non-English labels must be quoted, including their heading.
    # Do not let an unrelated bare number in prose, a date or an equation validate them.
    label = re.fullmatch(r'([^\W\d_]+)\.?\s+(\d+[a-z]?|[A-Z])\.?', text.strip())
    if label:
        return ' '.join(label.groups())
    found = re.search(r'\d+(?:\.\d+)+[a-z]?', text)
    return found.group() if found else None


def _num(number):
    if ' ' in number:
        word, value = number.split()
        return r'(?<!\w)(?i:' + re.escape(word) + r')\.?\s+(?-i:' + re.escape(value) + r')(?!\w|\.\d)'
    if number[:1].isalpha():  # a lettered label: the capital itself, never a word that starts with it
        return r'(?<![\w.])(?-i:' + re.escape(number) + r')(?![\w]|\.\d)'
    return r'(?<![\d.])' + re.escape(number) + r'(?!\w|\.\d)'


def has_place(text, number):
    """Whether the text names this place. A lettered label counts only after a theorem word:
    'Theorem A', not the article 'A' or 'Appendix A'."""
    label = LABEL_WORDS + r'\.?\s*' if number[:1].isalpha() and ' ' not in number else ''
    # A full stop after a locator abbreviation need not be followed by whitespace.
    # Preserve the numeric boundary so a suffix of a longer theorem number never matches.
    text = re.sub('(' + PLACE_WORDS + r'\.)(?=\d)', r'\1 ', text or '', flags=re.I)
    return bool(number) and re.search(label + _num(number), text, re.I) is not None


def _title_identity(text):
    """Compare complete Unicode titles across punctuation and line breaks."""
    # Preserve operators and signed quantities even when the words match.
    return ' '.join(re.findall(r'[^\W_]+|[^\w\s.,;:!?“”"‘’]', _fold(text)))


def _contains_title(registered, text):
    return bool(registered) and f' {registered} ' in f' {_title_identity(text)} '


TITLE_STOP = {'theory', 'equations', 'equation', 'introduction', 'methods', 'problems', 'applications', 'second',
              'order', 'their', 'which', 'about', 'between', 'classical', 'modern', 'edition', 'volume', 'lectures'}


def title_words(title):
    """Distinctive words of a title, to tell a work from the same author's other works."""
    return [w for w in re.findall(r'[a-z]{5,}', _fold(title)) if w not in TITLE_STOP][:8]


def bibliography_entries(lines):
    """(key, text) for each bibliography entry such as "[5] D. Gilbarg …" or "[GT]" on its own line,
    the text running to the next entry (at most five lines)."""
    entries = []
    for i, line in enumerate(lines):
        match = re.match(r'\s*\[([^\[\]]{1,12})\]\s*(.*)', line)
        if not match:
            continue
        parts = [match.group(2)] if match.group(2).strip() else []
        for following in lines[i + 1:i + 6]:
            if re.match(r'\s*\[[^\[\]]{1,12}\]', following):
                break
            parts.append(following.strip())
        text = ' '.join(' '.join(parts).split())[:500]
        if text:
            entries.append((match.group(1).strip(), text))
    return entries


def bibliography_keys(lines, surname, title=''):
    """Citation keys of the bibliography entries naming the author, with a year.
    With a title, only entries sharing one of its distinctive words count (not the author's other works)."""
    name, words, keys = latin_key(surname).casefold(), title_words(title), []
    for key, text in bibliography_entries(lines):
        folded = _fold(text)
        if (name and re.search(r'(?<!\w)' + re.escape(name) + r'(?!\w)', latin_key(folded))
                and re.search(r'(?:19|20)\d\d', text) and (not words or any(w in folded for w in words))
                and key not in keys):
            keys.append(key)
    return keys


def bibliography_entry(lines, key):
    """The text of the bibliography entry for a key such as 1 or Bre11 (up to the next entry)."""
    for i, line in enumerate(lines):
        match = re.match(r'\s*\[' + re.escape(key) + r'\]\s*(.*)', line)
        if not match:
            continue
        parts = [match.group(1)] if match.group(1).strip() else []
        for following in lines[i + 1:i + 5]:
            if re.match(r'\s*\[[^\]]{1,12}\]', following):
                break
            parts.append(following.strip())
        entry = ' '.join(' '.join(parts).split())[:400]
        if entry:
            return entry
    return ''


def _named_place(number):
    return ('' if ' ' in number else PLACE_WORDS + r'\.?\s*') + _num(number)


def cited_keys(text, number, surname, keys=()):
    """The bibliography keys under which the text cites this number."""
    found = [key for key, place in keyed_citations(text, keys) if has_place(place, number)]
    for match in re.finditer(_named_place(number) + r'\s*(?:of|in)\s*\[([^\]]+)\]', text, re.I):
        if match.group(1).strip() in keys:
            found.append(match.group(1).strip())
    return list(dict.fromkeys(found))


def keyed_citations(text, keys):
    """(key, place) for in-text citations such as [5, Theorem 9.26] or [GT, Thm. 8.12; 7]."""
    found = []
    for bracket in re.findall(r'\[([^\[\]\n]+)\]', text):
        for part in bracket.split(';'):
            key, comma, place = part.partition(',')
            # A bare numeric pair could be an interval, even when its first endpoint is a bibliography key.
            if comma and key.strip() in keys and re.match(r'\s*(?:[^\W\d_]+(?:\.\s*|\s+)|§\s*)(?:\d|[A-Z]\b)', place):
                found.append((key.strip(), ' '.join(place.split())))
    return found


def page_spans(pages):
    """[[first, last], ...] for sorted page numbers."""
    spans = []
    for page in pages:
        if spans and page == spans[-1][1] + 1:
            spans[-1][1] = page
        else:
            spans.append([page, page])
    return spans


def _limit_output():
    """In a PDF extractor's process: no file larger than twice the text limit (a deflate bomb stops early)."""
    try:
        import resource
        resource.setrlimit(resource.RLIMIT_FSIZE, (2 * MAX_TEXT, 2 * MAX_TEXT))
    except (ImportError, ValueError, OSError):
        pass


def cites_place(text, number, surname, keys=()):
    """Changing attribution requires a bibliography key tied to the requested place."""
    return bool(number and cited_keys(text, number, surname, keys))


def _s2_record(p):
    ids = p.get('externalIds') or {}
    return {'identifier': 's2:' + str(p.get('paperId', '')), 'title': _plain(p.get('title'), None),
            'authors': [_plain(a.get('name'), None) for a in p.get('authors') or [] if isinstance(a, dict)],
            'year': p.get('year'), 'abstract': _plain(p.get('abstract'), None),
            'url': p.get('url'), 'external_ids': ids, 'doi': (ids.get('DOI') or '').lower() or None,
            'arxiv_id': ids.get('ArXiv'), 'cited_by': p.get('citationCount'),
            'open_access_url': (p.get('openAccessPdf') or {}).get('url')}


def _review(text):
    return _plain(re.sub(r'\\textit\{([^}]*)\}', r'\1', text or ''), None)


ZBMATH_HIDDEN = 'contents unavailable'  # zbMATH Open's placeholder for records it may not show


def _zbmath_record(r):
    source = r.get('source') or {}
    hidden = lambda value: '' if ZBMATH_HIDDEN in str(value or '') else value
    book = (source.get('book') or [{}])[0] or {}
    series = source.get('series') or []
    imprint = series[0] if len(series) == 1 and isinstance(series[0], dict) else {}
    links = [x for x in r.get('links') or [] if isinstance(x, dict)]
    doi = next((x.get('identifier') for x in links if x.get('type') == 'doi' and x.get('identifier')), None)
    reviews = [e.get('text') for e in r.get('editorial_contributions') or [] if isinstance(e, dict) and e.get('text')
               and 'contents unavailable' not in e['text']]
    label = str(r.get('identifier') or r.get('id') or '')
    identifier = registry_identifier(label, 'zbl') or ('zbl:' + label)
    return {'identifier': identifier,
            'title': _plain(hidden((r.get('title') or {}).get('title')), None),
            'authors': [_plain(a.get('name'), None) for a in (r.get('contributors') or {}).get('authors') or []
                        if isinstance(a, dict) and hidden(a.get('name'))],
            'year': r.get('year'), 'type': (r.get('document_type') or {}).get('description'),
            **{k: str(imprint[k]) for k in ('volume', 'issue') if hidden(imprint.get(k))},
            **({'page': str(source['pages'])} if hidden(source.get('pages')) and not book else {}),
            'source': _plain(hidden(source.get('source')), None), 'publisher': _plain(hidden(book.get('publisher')), None) or None,
            'doi': doi, 'url': r.get('zbmath_url'), 'review': _review(reviews[0]) if reviews else '',
            'msc': [m.get('code') for m in r.get('msc') or [] if isinstance(m, dict) and m.get('code')]}


def _withdrawal_status(root, revision):
    """Only credit unambiguous evidence in the visible downloads panel for this revision."""
    states = set()
    for node in root.walk(navigation=True, shown=True):
        if node.tag not in ('li', 'a') or not any('full-text' in parent.classes for parent in node.ancestors()):
            continue
        if node.tag == 'li' and node.text(shown=True) == 'Withdrawn':
            states.add(True)
        if node.tag == 'a' and node.attrs.get('href') == '/pdf/' + revision:
            states.add(False)
    return states.pop() if len(states) == 1 else None


class _ArxivPageHeader(HTMLParser):
    """Recognize the two site-owned revision markers preceding a LaTeXML article."""
    _VOID = frozenset('area base br col embed hr img input link meta param source track wbr'.split())
    _CLASSES = {'arxiv-html-site-chrome', 'ds-site-header', 'ds-site-header-tools', 'ltx_page_main', 'ltx_page_content'}

    def __init__(self):
        super().__init__()
        self.stack = []
        self.links, self.marks = [], []
        self.finished = self.article = False

    def handle_starttag(self, tag, attrs):
        if len(self.stack) >= 128:
            self.finished = True
        if self.finished:
            return
        attrs = dict(attrs)
        classes = (attrs.get('class') or '').split()
        path = [key for _, key in self.stack]
        main = ['html', 'body', 'div.ltx_page_main']
        if tag == 'article':
            self.finished = True
            self.article = path == main + ['div.ltx_page_content'] and 'ltx_document' in classes
            return
        key = tag
        if tag == 'div' and attrs.get('id') == 'infobox' and 'infobox' in classes:
            key = 'div#infobox'
        elif tag == 'div' and attrs.get('id') == 'watermark-tr' and path == main + ['div#infobox']:
            key = 'div#watermark-tr'
            self.marks.append('')
        else:
            key = next((tag + '.' + name for name in classes if name in self._CLASSES), tag)
        if (tag == 'a' and attrs.get('title') == 'Back to abstract page'
                and path == ['html', 'body', 'div.arxiv-html-site-chrome', 'header.ds-site-header', 'div.ds-site-header-tools']):
            self.links.append(attrs.get('href'))
        if tag not in self._VOID:
            self.stack.append((tag, key))

    def handle_endtag(self, tag):
        if not self.finished:
            for i in range(len(self.stack) - 1, -1, -1):
                if self.stack[i][0] == tag:
                    del self.stack[i:]
                    break

    def handle_data(self, data):
        if not self.finished and self.stack and self.stack[-1][1] == 'div#watermark-tr':
            self.marks[-1] += data

    def verifies(self, original, identifier):
        # Article text, bibliography entries and inline scripts are never revision evidence.
        prefix = original[:256 * 1024].decode('utf-8', errors='replace')
        for start in range(0, len(prefix), 8192):
            self.feed(prefix[start:start + 8192])
            if self.finished:
                break
        return (self.article and self.links == ['/abs/' + identifier] and len(self.marks) == 1
                and re.fullmatch(r'\s*arXiv:' + re.escape(identifier) + r'\s+\[[\w.-]+\]\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s*',
                                 self.marks[0]) is not None)


class _HTMLText:
    """Render the whole paper with the same bounded HTML renderer as web pages."""
    _CONTAINERS = ('article', 'main', 'section', 'div')
    _HEADINGS = ('h1', 'h2', 'h3', 'h4', 'h5', 'h6')
    _BODY_HEADING = re.compile(r'^(?:§?\s*\d+\b|introduction|preliminar\w*|background|methods?|'
                               r'(?:main )?results?|discussion|proofs?|conclusions?|appendi\w*)\b', re.I)
    _FRONT_BACK = re.compile(r'^(?:abstract|résumé|summary|references|bibliograph\w*|acknowledg\w*|'
                             r'author information|related articles|access options)\b', re.I)
    _ACCESS = re.compile(r'\b(?:sign in|log in|login|subscri(?:be|ption)|purchase|paywall|'
                         r'(?:buy|access|unlock|rent) (?:this|the) (?:full )?(?:text|article|content)|'
                         r'access (?:through|via|options)|institutional access)\b', re.I)

    def __init__(self, check=lambda: None, *, arxiv=False):
        from .web import _HTMLPage
        self.page = _HTMLPage(check)
        self.check = check
        self.arxiv = arxiv
        self.article_body = False

    def feed(self, data):
        self.page.feed(data)

    def close(self):
        self.page.close()

    def _head_elements(self):
        # The document head (possibly implicit) ends at the body. A nested title,
        # e.g. in an SVG, or a duplicate head in article content is not metadata.
        root = self.page.root
        for child in root.children:
            if not isinstance(child, str) and child.tag == 'html':
                root = child
                break
        if root.invisible:
            return
        for node in root.children:
            self.check()
            if isinstance(node, str):
                if node.strip():
                    break
                continue
            if node.tag == 'head':
                if not node.invisible:
                    yield from (n for n in node.children if not isinstance(n, str) and not n.invisible)
                break
            if node.tag not in ('base', 'link', 'meta', 'title', 'style', 'script', 'noscript', 'template'):
                break
            if not node.invisible:
                yield node

    @property
    def title(self):
        for node in self._head_elements():
            if node.tag == 'title':
                return [part for part in node.children if isinstance(part, str)]
        return []

    @property
    def pdf_url(self):
        for node in self._head_elements():
            if node.tag == 'meta' and node.attrs.get('name', '').lower() == 'citation_pdf_url':
                return node.attrs.get('content', '').strip()
        return ''

    def _has_body(self, root):
        # Article identification stays separate from rendering. A wrapper with
        # only an abstract, a paywall, or an embedded PDF is not the manuscript.
        heading = None

        def visit(node, active=False, marked=False):
            nonlocal heading
            self.check()
            # A region the page shows only when it is opened is read, but cannot establish a manuscript.
            if node.hidden(shown=True):
                return False
            if node.tag in self._CONTAINERS:
                if not marked and ('articleBody' in node.attrs.get('itemprop', '').split()
                                   or node.classes & {'article-body', 'ltx_section', 'ltx_document'}):
                    marked, heading = True, None
                if not active and (marked or node.tag == 'article'):
                    active, heading = True, None
            if active and node.tag in self._HEADINGS:
                title = node.text(shown=True)
                section = marked or node.tag != 'h1' and self._BODY_HEADING.match(title)
                heading = bool(section and not self._FRONT_BACK.match(title) and not self._ACCESS.search(title))
                return False
            children = [c for c in node.children if not isinstance(c, str) and not c.hidden(shown=True)]
            if any(visit(child, active, marked) for child in children):
                return True
            paragraph = node.tag == 'p' and (heading or marked and (self.arxiv or heading is None))
            leaf = (marked and node.tag in self._CONTAINERS and heading is None
                    and not any(c.tag in (*self._CONTAINERS, *self._HEADINGS, 'p') for c in children))
            if not active or not (paragraph or leaf) or node in self.page.stack:
                return False
            text = node.text(report_gaps=False, shown=True)
            if not self.arxiv:
                return bool(re.search(r'\w', text) and not self._ACCESS.search(text))
            for child in node.walk(shown=True):
                if child.tag in ('a', 'object', 'embed', 'iframe'):
                    ref = child.attrs.get('href') or child.attrs.get('data') or child.attrs.get('src') or ''
                    if ref.partition('#')[0].partition('?')[0].lower().endswith('.pdf'):
                        return False
            return bool(text)

        return visit(root)

    def _root(self):
        return self.page.root

    def text(self):
        root = self._root()
        self.article_body = self._has_body(root)
        lines, _ = self.page.render_lines(root)
        return '\n'.join(lines)


class _ArxivArticleText(_HTMLText):
    """Feed only the LaTeXML article to the same text and equation renderer as open_paper."""
    _FRAGMENTS = frozenset(('ltx_title_document', 'ltx_authors', 'ltx_abstract', 'ltx_part', 'ltx_chapter',
                            'ltx_section', 'ltx_appendix', 'ltx_bibliography', 'ltx_acknowledgements'))

    def __init__(self, check, selection):
        super().__init__(check, arxiv=True)
        self.container = None
        self.depth = 0
        self.selection = selection

    def matches(self, tag, attrs):
        classes = (attrs.get('class') or '').split()
        if self.selection == 'document':
            return tag in self._CONTAINERS and 'ltx_document' in classes
        if self.selection == 'container':
            return tag == 'article' or tag in self._CONTAINERS and (
                'ltx_page_content' in classes or 'article-body' in classes or 'articleBody' in (attrs.get('itemprop') or '').split())
        return bool(self._FRAGMENTS.intersection(classes))

    def _root(self):
        from .web import _Node
        root = _Node('document', check=self.check)
        selected = set()
        self.container, self.depth = None, 0
        for node in self.page.root.walk(shown=True):
            if not self.matches(node.tag, node.attrs) or any(a in selected for a in node.ancestors()):
                continue
            selected.add(node)
            root.children.append(node)
            self.container = node.tag
            if node in self.page.stack:
                self.depth = 1
            if self.selection != 'fragments':
                break
        return root


class LiteratureTools:
    # Discovery uses Atom metadata. A focused Check can also request the revision's status page.
    verify_arxiv_status = False

    def __init__(self, root, *, online=True, max_requests=UNLIMITED_SOURCE, max_chars=UNLIMITED_SOURCE, timeout=15):
        self.root = Path(root).resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError('Literature workspace must be a directory')
        self.result_chars = result_budget(None)
        self.online = bool(online)
        self.assigned_sources = None  # Set on a scoped view when the task explicitly limits evidence to its inputs.
        self.allowed_local_sources = None  # A scoped reader can restrict local cache access to exact document IDs.
        self.timeout = min(30, max(1, float(timeout)))
        self._last_request = {}
        self.down = set()  # sources that kept failing: not asked again until DOWN_COOLDOWN has passed
        self._down_at, self._strikes = {}, {}
        self.public_titles = set()  # of the records that public indexes returned: a search can repeat them (phrase)
        self.on_budget_change = None
        self._budget_lock = threading.RLock()
        self._budget_parent = None
        self.deadline = None
        # A pause request (the interface sets the task's flag): rate-limit waits and an open request stop at once.
        self.cancelled = lambda: False
        # An interactive check goes before background reviews at a shared rate gate (the pacing stays the same).
        self.urgent = False
        self._robots, self._robots_gates = {}, {}
        self._search_gates = WeakValueDictionary()
        self._arxiv_editions = {}
        self.paper_opening = None
        self._transport_lock = threading.Lock()
        self.reset_budget(max_requests=max_requests, max_chars=max_chars)

    def reset_budget(self, *, max_requests=UNLIMITED_SOURCE, max_chars=UNLIMITED_SOURCE):
        for value in (max_requests, max_chars):
            if type(value) is not int or value < 0:
                raise ValueError('Literature budgets must be nonnegative integers')
        self.max_requests, self.max_chars = max_requests, max_chars
        self.stats = {'requests': 0, 'returned_chars': 0}

    def share_budget_with(self, parent):
        # Independent verifiers debit their own persisted counters and the parent job on actual use.
        self._budget_parent = parent
        self._budget_lock = parent._budget_lock

    def share_findings_with(self, parent):
        """What one reader learned about the public services holds for the others: which of them refuses requests, and which
        titles are public. What it read and concluded stays its own."""
        self._transport_lock, self.public_titles = parent._transport_lock, parent.public_titles
        self.down, self._down_at, self._strikes = parent.down, parent._down_at, parent._strikes

    def _published(self, records):
        self.public_titles.update(phrase(search_words(r['title'])) for r in records if isinstance(r.get('title'), str))

    def _remaining(self, key):
        limit = self.max_requests if key == 'requests' else self.max_chars
        left = limit - self.stats[key]
        return min(left, self._budget_parent._remaining(key)) if self._budget_parent else left

    def _charge(self, key, count):
        self.stats[key] += count
        if self._budget_parent:
            self._budget_parent._charge(key, count)

    def _persist_usage(self):
        if self._budget_parent:
            self._budget_parent._persist_usage()
        if self.on_budget_change:
            self.on_budget_change()

    def snapshot(self):
        return {'backend_version': BACKEND_VERSION, 'online': self.online,
                'max_requests': self.max_requests, 'max_chars': self.max_chars,
                'timeout': self.timeout, 'stats': dict(self.stats)}

    def restore(self, snapshot):
        if not isinstance(snapshot, dict):
            raise ValueError('Invalid literature snapshot')
        # The snapshot records past usage. The current library controls access on this run.
        for name in ('max_requests', 'max_chars'):
            value = snapshot.get(name, getattr(self, name))
            if type(value) is not int or value < 0:
                raise ValueError('Invalid saved literature budget')
            setattr(self, name, min(getattr(self, name), value))
        saved = snapshot.get('stats', {})
        for name in self.stats:
            value = saved.get(name, 0)
            if type(value) is not int or value < 0:
                raise ValueError('Invalid saved literature counter')
            self.stats[name] = max(self.stats[name], value)

    def schemas(self):
        string, integer = {'type': 'string'}, {'type': 'integer'}
        offline = ' Offline: cached data only.' if not self.online else ''
        return [
            _schema('search_papers', 'Search scholarly metadata; abstracts are not proof evidence. zbmath also finds '
                    'books, and its reviews often list their chapters. Use au: for the author, ti: for title words, '
                    'an: for a Zbl number or doi: to check a journal volume and its year independently. '
                    'Crossref finds journal articles and books (plain author/title/topic query); Open Library is a book catalog. '
                    'For arXiv author searches use au:"Full Name"; sort=newest returns newest submissions first '
                    '(arXiv only). Request the number of records needed.' + offline,
                    {'query': string, 'provider': {'type': 'string', 'enum': list(PROVIDERS)}, 'limit': integer, 'offset': integer,
                     'sort': {'type': 'string', 'enum': ['relevance', 'newest']}}, ['query']),
            _schema('search_web', 'Discover public web pages with a short public query. Open candidate URLs to verify claims, links and dates. '
                    'Use freshness for a publication window; it does not filter on event dates.' + offline,
                    {'query': string, 'limit': integer, 'offset': integer,
                     'freshness': {'type': 'string', 'description': 'Optional UTC calendar window: day, week, month, year, or inclusive YYYY-MM-DD/YYYY-MM-DD.'}}, ['query']),
            _schema('find_quotes', 'Find how other papers cite a work. Give a surname and either a topic phrase '
                    'in topic or a title with a numbered locator. Auto and chain open indexed citing papers on arXiv. '
                    'Check the work and passage before relying on a match. For discovery, search_source=topic '
                    'requires a topic and returns only arXiv records. Select relevant papers with open_paper. '
                    'Use next_offset for more quotes, or next_search_offset as search_offset for the next page '
                    'of the same source with offset reset. search_limit controls the topic page size.' + offline,
                    {'author': string, 'locator': string, 'topic': string, 'title': string, 'offset': integer, 'limit': integer,
                     'search_offset': integer, 'search_source': {'type': 'string', 'enum': list(QUOTE_SOURCES)},
                     'search_limit': integer}, ['author']),
            _schema('lookup_identifier', 'Registry record of one DOI (Crossref, else the DOI registry) or arXiv ID (arXiv API: '
                    'title, authors, journal reference, comments, latest version, withdrawal notice). found=false means the '
                    'registry has no such identifier. Use it before a topic search when an identifier is given.' + offline,
                    {'identifier': string}, ['identifier']),
            _schema('open_paper', 'Cache a public HTTPS paper, arXiv ID, or DOI. An arXiv /pdf/ URL requests the PDF. Explicit arXiv /src/ or /e-print/ URLs request TeX source, including source archives, only when site access rules permit. Source files are never executed. Returns source ID/index; continue the heading index with next_section_offset. Use read_paper for full heading text.' + offline,
                    {'identifier_or_url': string, 'section_offset': integer}, ['identifier_or_url']),
            _schema('read_paper', 'Read exact numbered lines of a cached extraction. Follow next_line and next_column for the next page. Verify uncertain math against the original.',
                    {'document_id': string, 'start_line': integer, 'end_line': integer, 'start_column': integer}, ['document_id']),
            _schema('search_paper', 'Literal search within a cached paper; returns matches with citation locations. Continue with next_offset.',
                    {'document_id': string, 'query': string, 'offset': integer, 'limit': integer}, ['document_id', 'query']),
        ]

    def execute(self, name, args):
        if self._remaining('returned_chars') < 100:
            return json.dumps({'error': 'Literature returned-character budget exhausted; use existing evidence.'})
        try:
            if name not in TOOL_NAMES:
                raise LiteratureError('Unknown literature tool')
            if isinstance(args, str):
                args = json.loads(args)
            if not isinstance(args, dict):
                raise LiteratureError('Tool arguments must be an object')
            if name == 'lookup_identifier':
                if set(args) != {'identifier'}:
                    raise LiteratureError('Supply only the identifier.')
                identifier = args['identifier']
                if isinstance(identifier, str) and (registry_identifier(identifier.rstrip('.,;')) or '').startswith('arxiv:'):
                    args = dict(args, verify_status=self.verify_arxiv_status)
            result = getattr(self, name)(**args)
        except LiteratureError as exc:
            result = {'error': str(exc), 'error_code': exc.code}
        except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, UnicodeError, ET.ParseError, http.client.HTTPException):
            # Third-party exceptions can embed URLs/headers; never echo them.
            result = {'error': 'Literature operation failed. Check arguments, network availability, provider access, and document format.'}
        return self._emit(result)

    def result_room(self):
        with self._budget_lock:
            return min(self.result_chars, self._remaining('returned_chars'))

    def _emit(self, result):
        with self._budget_lock:
            cap = min(self.result_chars, self._remaining('returned_chars'))
            if cap < 100:
                return json.dumps({'error': 'Literature output budget exhausted; use existing evidence.'})
            value = self._fit_result(result, cap)
            self._charge('returned_chars', len(value))
        self._persist_usage()
        return value

    @staticmethod
    def _fit_result(result, cap):
        value = json.dumps(result, ensure_ascii=False)
        if len(value) > cap:
            # Source identity is immutable. Shorten descriptive fields first,
            # then omit whole low-ranked records rather than clipping titles,
            # author names, URLs, identifiers, queries or provenance envelopes.
            result = json.loads(value)
            result['truncated'] = True
            descriptions = {'review', 'abstract', 'description', 'summary', 'snippet',
                            'reference_texts', 'references', 'passage'}

            def descriptive_fields(value):
                found = []
                if isinstance(value, dict):
                    for key, item in value.items():
                        if key in descriptions and isinstance(item, (str, list)) and item:
                            found.append((len(json.dumps(item, ensure_ascii=False)), value, key))
                        elif isinstance(item, (dict, list)):
                            found.extend(descriptive_fields(item))
                elif isinstance(value, list):
                    for item in value:
                        found.extend(descriptive_fields(item))
                return found

            def size():
                return len(json.dumps(result, ensure_ascii=False))

            while size() > cap:
                fields = descriptive_fields(result)
                if not fields:
                    break
                _, owner, key = max(fields, key=lambda item: item[0])
                item = owner[key]
                owner[key] = item[:len(item) // 2]
                if owner is not result or key == 'passage':
                    owner[key + '_truncated'] = True
                if key == 'passage':
                    owner['lines_complete'] = False
            while size() > cap:
                lists = [(len(json.dumps(items, ensure_ascii=False)), key) for key, items in result.items()
                         if key in ('results', 'matches', 'quotes', 'sections', 'opened', 'source_files')
                         and isinstance(items, list) and items]
                if not lists:
                    break
                _, key = max(lists)
                result[key].pop()
                if key == 'source_files':
                    result['source_files_truncated'] = True
                omitted = key + '_omitted'
                result[omitted] = result.get(omitted, 0) + 1
            if result.get('sections_omitted') and 'section_offset' in result:
                result['next_section_offset'] = result['section_offset'] + len(result['sections'])
            if result.get('quotes_omitted') and 'offset' in result:
                result['next_offset'] = result['offset'] + len(result['quotes'])
            if result.get('results_omitted') and 'search_offset' in result:
                result['next_search_offset'] = result['search_offset'] + len(result['results'])
            elif result.get('results_omitted') and 'offset' in result:
                result['next_offset'] = result['offset'] + len(result['results'])
            # Never offer the same cursor again when even the first hit does not fit.
            empty_page = any(result.get(key + '_omitted') and not result[key] for key in ('results', 'quotes'))
            if empty_page or size() > cap:
                result = {'error': 'Literature result does not fit. Request a smaller page or excerpt.',
                          'truncated': True}
            value = json.dumps(result, ensure_ascii=False)
        if len(value) > cap:
            value = '{}' if cap >= 2 else ''
        return value

    def _path(self, *parts, create=False):
        p = self.root
        for part in ('.mathagent', 'literature', *parts):
            if not isinstance(part, str) or part in ('.', '..') or '/' in part or '\\' in part:
                raise LiteratureError('Invalid cache path')
            p = p / part
            if p.is_symlink():
                raise LiteratureError('Symlinks are excluded from the literature cache')
        if not p.resolve().is_relative_to(self.root):
            raise LiteratureError('Cache path escapes the workspace')
        if create:
            p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def _write(self, parts, value):
        p = self._path(*parts, create=True)
        data = value if isinstance(value, bytes) else value.encode('utf-8')
        fd, temp = tempfile.mkstemp(prefix='tmp-', dir=p.parent)
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(data)
            self._path(*parts)
            os.replace(temp, p)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)

    def _read_bytes(self, parts, limit):
        p = self._path(*parts)
        if not p.exists():
            return None
        if not p.is_file() or p.stat().st_size > limit:
            raise LiteratureError('Invalid or oversized cache file')
        with p.open('rb') as f:
            data = f.read(limit + 1)
        if len(data) > limit:
            raise LiteratureError('Oversized cache file')
        return data

    def _read(self, parts, limit=MAX_TEXT):
        data = self._read_bytes(parts, limit)
        return data.decode('utf-8') if data is not None else None

    def _check_public(self, text):
        """Refuse a query, request body or address that this application would send with a credential in it.

        A key this server holds, or a credential by its precise shape (`secret_in`). Names such as token or
        password next to a value are not credentials by themselves. Keep this independent of manuscript and
        selected-page guards. Authentication headers are supplied by the transport, never part of a public query.
        """
        from .gui.feedback import secret_in
        # Check both URL and form encoding for held keys.
        decoded = unquote(text)
        if kind := secret_in('\n'.join(dict.fromkeys((text, decoded, unquote_plus(text)))), root=self.root):
            raise LiteratureError(f'Not sent: the search terms or address contain {kind}. Remove it.',
                                  code='invalid_arguments')

    def _query(self, query, limit):
        if not isinstance(query, str) or not query.strip() or len(query) > 500:
            raise LiteratureError('Provide a nonempty search query up to 500 characters')
        if type(limit) is not int or limit < 1:
            raise LiteratureError('Search limit must be a positive integer')
        return query.strip()

    def _public_query(self, query, limit):
        query = self._query(query, limit)
        if len(query.splitlines()) > 1:
            raise LiteratureError('Give a single public search query.', code='invalid_arguments')
        self._check_public(query)
        return query

    def _cache_search(self, provider, query, limit, fetch, *, offset=0, window=None, cache_only=False):
        if self.assigned_sources is not None:
            raise LiteratureError('This request limits evidence to the assigned sources.')
        key = _digest(json.dumps([provider, query, limit] + ([offset] if offset else []) + ([window] if window else [])))
        # Distinct offsets can slice the same ranked provider page. Publish
        # it once, then let each caller read and slice its own fresh copy.
        with self._transport_lock:
            gate = self._search_gates.setdefault(key, _Gate())
        with gate.hold(self.urgent, self.cancelled):
            return self._search_page(('searches', key + '.json'), provider, query, fetch, cache_only)

    def _search_page(self, parts, provider, query, fetch, cache_only):
        try:
            raw = self._read(parts, MAX_BYTES)
        except UnicodeError:
            raw = None
        if raw is not None:
            try:
                result = json.loads(raw)
                if not isinstance(result, dict) or not isinstance(result.get('results'), list):
                    raise ValueError('Invalid search cache')
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(result['retrieved_at'])).total_seconds()
            except (ValueError, KeyError, TypeError):
                result = None
                age = float('inf')
            stale = age >= (86400 if provider in ('arxiv-recent', 'arxiv-ids', 's2-citations', 'brave', 'exa', 'mwmbl') or not (result or {}).get('results') else 7 * 86400)
            if result is not None and (not stale or not self.online):
                # Older Crossref cache entries predate contributor IDs and byline review.
                if provider == 'crossref':
                    for row in result['results']:
                        if isinstance(row, dict) and byline_review(row.get('authors'), row.get('author_orcids')):
                            row['byline_review'] = True
                result['cached'] = True
                if stale:
                    result['stale_cache'] = True
                return result
        if cache_only or not self.online:
            raise LiteratureError('Offline mode: this request uses local sources and the search has no usable cached result.', code='offline_uncached')
        results = fetch()
        result = {'provider': provider, 'query': query, 'results': results,
                  'retrieved_at': _stamp(), 'backend_version': BACKEND_VERSION,
                  'cached': False, 'evidence_kind': 'discovery_metadata_not_verified_full_text'}
        self._write(parts, json.dumps(result, ensure_ascii=False))
        return result

    def search_papers(self, query, provider='arxiv', limit=5, sort='relevance', offset=0):
        query = self._public_query(query, limit)
        if self._registry_excluded(query):
            raise LiteratureError('The user excluded this source from the current request.', code='source_access_denied')
        if limit > CATALOG_PAGE:
            raise LiteratureError(f'Catalog search pages accept up to {CATALOG_PAGE} results')
        if provider not in PROVIDERS:
            raise LiteratureError('Unknown provider; choose ' + ', '.join(PROVIDERS))
        if sort not in ('relevance', 'newest') or sort == 'newest' and provider != 'arxiv':
            raise LiteratureError('Use sort=relevance, or sort=newest with provider=arxiv')
        if type(offset) is not int or offset < 0:
            raise LiteratureError('Search offset must be a nonnegative integer')
        source = 'arxiv-recent' if sort == 'newest' else provider
        def fetch(start):
            def page():
                if not start:
                    return self._search(provider, query, limit, recent=True) if sort == 'newest' else self._search(provider, query, limit)
                return self._search(provider, query, limit, recent=sort == 'newest', offset=start)
            return self._cache_search(source, query, limit, page, offset=start)
        # zbMATH numbers pages; for an unaligned continuation return the rest of the cached page.
        start = offset // limit * limit if provider == 'zbmath' else offset
        result = fetch(start)
        fetched = len(result['results'])
        result['results'] = result['results'][offset-start:]
        result['offset'] = offset
        result['next_offset'] = start + fetched if fetched == limit else None
        # Filter after paging, before zbMATH can ask Crossref to fill a missing title.
        if getattr(self, 'excluded_url_keys', None):
            result['results'] = [r for r in result['results'] if not self._record_excluded(r)]
        if provider == 'zbmath':
            result['results'] = self._unhide(result['results'])
        self._published(result['results'])
        if provider == 'arxiv':
            for record in result['results']:
                self._arxiv_status(record, cache_only=True)
        if provider == 'crossref':
            result['results'] = [{key: value for key, value in record.items()
                                  if key not in ('references', 'reference_texts')}
                                 for record in result['results']]
        return result

    def _search(self, provider, query, limit, recent=False, offset=0):
        if provider == 'crossref':
            # Reuse the controller's normalized DOI records and its bounded
            # transport. The public search envelope is cached independently.
            return [{key: value for key, value in record.items() if key not in ('references', 'reference_texts')}
                    for record in self.crossref(query=query, limit=limit, offset=offset)]
        if provider == 'openlibrary':
            params = {'q': query, 'limit': limit, **({'offset': offset} if offset else {}),
                      'fields': 'key,title,author_name,first_publish_year,publisher'}
            body, _, _ = self._fetch('https://openlibrary.org/search.json?' + urlencode(params),
                                     max_bytes=1_000_000)
            records = []
            for entry in (json.loads(body).get('docs') or [])[:limit]:
                if not isinstance(entry, dict):
                    continue
                key = entry.get('key')
                if not isinstance(key, str) or not re.fullmatch(r'/works/OL[0-9]+W', key):
                    continue
                title = _plain(entry.get('title'), None)
                if not title:
                    continue
                names = entry.get('author_name')
                authors = [_plain(name, None) for name in names if isinstance(name, str) and name.strip()] \
                    if isinstance(names, list) else []
                publishers = entry.get('publisher')
                publishers = list(dict.fromkeys(_plain(name, None) for name in publishers
                                                if isinstance(name, str) and name.strip())) \
                    if isinstance(publishers, list) else []
                year = entry.get('first_publish_year')
                records.append({'identifier': 'openlibrary:' + key.rsplit('/', 1)[-1],
                                'title': title, 'authors': authors,
                                'year': year if type(year) is int else None,
                                'year_kind': 'catalog_first_publication', 'type': 'book',
                                'url': 'https://openlibrary.org' + key,
                                # A work record can aggregate many editions. Do
                                # not pair one edition's publisher with another's year.
                                'publisher': publishers[0] if len(publishers) == 1 else None,
                                'source': 'Open Library work catalog; edition unspecified'})
            return records
        if provider == 'arxiv':
            # An unfielded phrase is a conjunction; arXiv's implicit operators
            # otherwise broaden all but the first word to unrelated records.
            expression = arxiv_query(query)
            params = {'search_query': expression,
                      'start': offset, 'max_results': limit, 'sortBy': 'submittedDate' if recent else 'relevance', 'sortOrder': 'descending'}
            return self._arxiv_feed(params, limit)
        if provider == 'semantic_scholar':
            headers = {}
            if os.environ.get('SEMANTIC_SCHOLAR_API_KEY'):
                headers['x-api-key'] = os.environ['SEMANTIC_SCHOLAR_API_KEY']
            params = {'query': query, 'limit': limit, **({'offset': offset} if offset else {}),
                      'fields': 'title,authors,year,abstract,url,externalIds,openAccessPdf,citationCount'}
            body, _, _ = self._fetch('https://api.semanticscholar.org/graph/v1/paper/search?' + urlencode(params), headers=headers, max_bytes=1_000_000)
            return [_s2_record(p) for p in json.loads(body).get('data', [])[:limit] if isinstance(p, dict)]
        if provider == 'zbmath':
            params = {'search_string': query, 'page': offset // limit, 'results_per_page': limit}
            try:
                body, _, _ = self._fetch('https://api.zbmath.org/v1/document/_search?' + urlencode(params), max_bytes=2_000_000)
            except LiteratureError as exc:
                if 'HTTP 404' in str(exc):
                    return []  # zbMATH answers an empty search with 404
                raise
            return [_zbmath_record(r) for r in (json.loads(body).get('result') or [])[:limit] if isinstance(r, dict)]
        raise LiteratureError('Unknown provider')

    def _unhide(self, records):
        """Fill the title and authors zbMATH Open hides from Crossref's record of the same DOI.

        The cache keeps zbMATH's own records; this costs at most one (cached) Crossref
        request per search, within the usual request budget. Without it (offline,
        budget spent, Crossref down) the records stay as zbMATH gave them.
        """
        hidden = [r for r in records if r.get('doi') and not (r.get('title') and r.get('authors'))]
        if not hidden:
            return records
        try:
            found = {r['doi']: r for r in self.crossref(dois=[r['doi'] for r in hidden], limit=min(100, len(hidden)))
                     if r.get('doi')}
        except (LiteratureError, ValueError):
            return records
        for record in hidden:
            match = found.get(record['doi'].strip().lower())
            if not match:
                continue
            filled = [key for key in ('title', 'authors') if not record.get(key) and match.get(key)]
            for key in filled:
                record[key] = match[key]
            if 'authors' in filled:
                record.update({k: match[k] for k in ('author_orcids', 'author_variants', 'byline_review') if k in match})
            if filled:
                record['filled_from_crossref'] = filled
        return records

    def arxiv_recent(self, query, limit=6):
        """The newest arXiv preprints matching a query, for controller code (the research frontier)."""
        return self.search_papers(query, 'arxiv', limit, sort='newest')['results']

    def _arxiv_feed(self, params, limit, *, abstract=None, require_complete=False):
        url = 'https://export.arxiv.org/api/query?' + urlencode(params)
        body, _, final = self._fetch(url, max_bytes=4_000_000)
        atom = {'a': 'http://www.w3.org/2005/Atom', 'x': 'http://arxiv.org/schemas/atom'}
        feed = ET.fromstring(body)
        total = feed.findtext('{http://a9.com/-/spec/opensearch/1.1/}totalResults')
        entries = feed.findall('a:entry', atom)
        if not entries and total and total.isdigit() and int(total) > 0:
            raise LiteratureError('arXiv returned an incomplete search feed; try later or another provider.', code='source_unavailable')
        results, editions = [], {}
        for entry in entries[:limit]:
            link = entry.findtext('a:id', '', atom)
            identifier = link.rsplit('/abs/', 1)[-1]
            if not ARXIV_ID.fullmatch(identifier):
                continue
            doi = entry.findtext('x:doi', '', atom).strip().lower() or None
            results.append({'identifier': 'arxiv:' + identifier, 'version_checked_at': time.time(),
                'title': _plain(entry.findtext('a:title', '', atom), None),
                'authors': [_plain(e.text, None) for e in entry.findall('a:author/a:name', atom)],
                'published': entry.findtext('a:published', '', atom),
                'updated': entry.findtext('a:updated', '', atom),
                'abstract': _plain(entry.findtext('a:summary', '', atom), abstract),
                'categories': [c.get('term') for c in entry.findall('a:category', atom) if c.get('term')],
                'journal_ref': _plain(entry.findtext('x:journal_ref', '', atom), None) or None,
                **({'comment': comment} if (comment := _plain(entry.findtext('x:comment', '', atom), None)) else {}),
                **({'doi': doi} if doi and re.fullmatch(r'10\.\d{4,9}/\S+', doi) else {}),
                'url': 'https://arxiv.org/abs/' + identifier,
                'open_access_url': 'https://arxiv.org/pdf/' + identifier})
            base = 'arxiv:' + re.sub(r'v\d+$', '', identifier)
            if (base in editions or not re.search(r'v[1-9]\d*$', identifier)
                    or upgrade_url(link) != results[-1]['url']):
                editions[base] = None
            else:
                editions[base] = results[-1]['identifier']
        if params.get('id_list') and (len(entries) > limit or not results and (entries or total != '0')):
            # An error entry or an empty, uncounted response cannot prove that an ID is absent.
            raise LiteratureError('arXiv returned an invalid identifier feed.', code='source_unavailable')
        if require_complete and (not total or not total.isdigit() or int(total) != len(results)
                                 or len({re.sub(r'v\d+$', '', r['identifier']) for r in results}) != len(results)):
            raise LiteratureError('The grouped arXiv search did not return every record; retry smaller title groups.')
        # A fresh registry search or bare-ID lookup can establish the current
        # edition. Never use cached search results or an explicit edition query.
        if final == url and not re.search(r'\bid\s*:', params.get('search_query', ''), re.I):
            requested = set(params['id_list'].split(',')) if 'id_list' in params else None
            with self._transport_lock:
                checked = time.time()
                for base, edition in editions.items():
                    if requested is not None and base[6:] not in requested:
                        continue
                    previous = self._arxiv_editions.get(base)
                    if previous and checked - previous[1] < 86400 and previous[0] != edition:
                        edition = None  # Conflicting replies require an ordinary open.
                    self._arxiv_editions[base] = (edition, checked)
        return results

    def arxiv_search(self, query, *, limit=25, newest=False, categories=()):
        """An arXiv search for controller code: up to 50 records, optionally limited to categories (math.AP, ...)."""
        query = ' '.join(str(query or '').split())[:300]
        if not query or type(limit) is not int or not 1 <= limit <= 50:
            raise LiteratureError('Give a query and a limit from 1 to 50')
        cats = [c for c in categories if isinstance(c, str) and re.fullmatch(r'[a-z\-]+(?:\.[A-Za-z\-]+)?', c)]
        expression = arxiv_query(query)
        if cats:
            expression = f'({expression}) AND (' + ' OR '.join('cat:' + c for c in cats) + ')'
        params = {'search_query': expression, 'start': 0, 'max_results': limit,
                  'sortBy': 'submittedDate' if newest else 'relevance', 'sortOrder': 'descending'}
        return self._cache_search('arxiv-recent' if newest else 'arxiv', expression, limit,
                                  lambda: self._arxiv_feed(params, limit))['results']

    def _arxiv_ids(self, ids):
        params = {'id_list': ','.join(ids), 'start': 0, 'max_results': len(ids)}
        return self._arxiv_feed(params, len(ids))

    def arxiv_records(self, identifiers):
        """arXiv metadata and full abstracts for up to 100 identifiers in one request."""
        ids = list(dict.fromkeys(re.sub(r'v\d+$', '', str(i).strip()) for i in identifiers
                                 if isinstance(i, str) and ARXIV_ID.fullmatch(i.strip())))[:CATALOG_PAGE]
        if not ids:
            return []
        result = self._cache_search('arxiv-ids', ','.join(sorted(ids)), len(ids), lambda: self._arxiv_ids(ids))
        # Older cached feeds recorded the retrieval date only on the envelope.
        checked = datetime.fromisoformat(result['retrieved_at']).timestamp()
        for record in result['results']:
            record.setdefault('version_checked_at', checked)
        return result['results']

    def arxiv_lookup_key(self, identifier):
        key = registry_identifier(identifier)
        if key and key.startswith('arxiv:'):
            return re.sub(r'v\d+$', '', key[6:])

    def _registry_excluded(self, *values):
        """A registry API URL is different from the excluded paper URL, even on a cache hit."""
        blocked = getattr(self, 'excluded_url_keys', None)
        if not blocked:
            return False
        from .source_tasks import excluded_url

        def identity(value):
            # The arXiv registry fetches the latest record by base ID, even for an edition request.
            key = registry_identifier(value) or registry_identifier(value, 'url')
            return re.sub(r'v\d+$', '', key) if key and key.startswith('arxiv:') else key

        aliases = {key for source in blocked if (key := identity(source))}
        return any(excluded_url(self, value) or identity(value) in aliases for value in values if value)

    def _record_excluded(self, record):
        return self._registry_excluded(*(record.get(k) for k in (
            'identifier', 'doi', 'arxiv_id', 'url', 'open_access_url', 'full_text_url')))

    def prefetch_arxiv(self, identifiers):
        def identity(record):
            if record.get('title') and re.search(r'v[1-9]\d*$', record['identifier']):
                return self.arxiv_lookup_key(record['identifier'])
        self._prefetch('arxiv-ids', identifiers, lambda key: key, self._arxiv_ids, identity)

    def prefetch_dois(self, identifiers):
        """Use exactly the same projection and cache keys as individual DOI lookups."""
        ids = (key[4:] for raw in identifiers if (key := registry_identifier(raw)) and key.startswith('doi:')
               and ',' not in key)
        def cache_key(doi):
            return _crossref_key(None, 'doi:' + doi, 0, False, 1200)
        def identity(record):
            doi = record.get('doi')
            if doi and record.get('identifier') == 'doi:' + doi:
                return doi
        self._prefetch('crossref', ids, cache_key,
                       lambda page: self.crossref(dois=page, limit=len(page), abstract=1200), identity)

    def _prefetch(self, provider, identifiers, cache_key, fetch, identity):
        """Cache unambiguous records under their own IDs. Missing or repeated IDs need ordinary lookup."""
        if not self.online or self.assigned_sources is not None:
            return
        missing = []
        for key in dict.fromkeys(identifiers):
            if self._registry_excluded(key):
                continue
            try:
                self._cache_search(provider, cache_key(key), 1, None, cache_only=True)
            except LiteratureError as exc:
                if exc.code == 'offline_uncached':
                    missing.append(key)
            except OSError:
                return
        for start in range(0, len(missing), CATALOG_PAGE):
            ids = missing[start:start + CATALOG_PAGE]
            if len(ids) < 2:
                break
            try:
                unique = {}
                for record in fetch(ids):
                    key = identity(record)
                    if key in ids:
                        unique[key] = record if key not in unique else None
                for key, record in unique.items():
                    if record:
                        self._cache_search(provider, cache_key(key), 1, lambda: [record])
            except (ValueError, LookupError, OSError, ET.ParseError, http.client.HTTPException):
                return  # Fall back to the same per-call error and retry handling.

    def lookup_identifier(self, identifier, *, verify_status=True):
        """The registry record of one DOI or arXiv identifier, or found=false when the registry has none."""
        key = registry_identifier(identifier.rstrip('.,;') if isinstance(identifier, str) else identifier)
        if not self._registry_excluded(identifier, key):
            result = self._lookup_record(key)
            if not self._record_excluded(result.get('record') or {}):
                record = result.get('record') or {}
                self._published([record])
                if result.get('found') and record.get('latest_version'):
                    self._arxiv_status(record, cache_only=not verify_status)
                return result
        raise LiteratureError('The user excluded this source from the current request.', code='source_access_denied')

    def _arxiv_status(self, record, *, cache_only):
        # Atom advertises a PDF even for a withdrawn revision. Check the matching download panel.
        identifier = record.get('identifier', '')
        if not identifier.startswith('arxiv:'):
            return
        revision = identifier[6:]
        if record.get('latest_version'):
            revision += 'v' + str(record['latest_version'])
        if not ARXIV_ID.fullmatch(revision) or not re.search(r'v[1-9]\d*$', revision):
            return
        url = 'https://arxiv.org/abs/' + revision
        if record.get('url') != url or self._registry_excluded(url):
            record['status_unverified'] = True
            return

        def fetch():
            body, media, final = self._fetch(url, allowed_hosts=ARXIV_HOSTS)
            if final != url:
                return []
            status = self._html(body, media, abstract_id=revision)[2].get('withdrawn')
            return [status] if status is not None else []

        try:
            flags = self._cache_search('arxiv-status-v2', revision, 1, fetch, cache_only=cache_only)['results']
        except (ValueError, OSError, http.client.HTTPException):
            flags = []
        if flags and type(flags[0]) is bool:
            record.update(withdrawn=flags[0], status_url=url)
            if flags[0]:
                record.pop('open_access_url', None)
        elif not cache_only:
            record['status_unverified'] = True

    def _lookup_record(self, key):
        if key and key.startswith('arxiv:'):
            bare = key[6:]
            versioned = re.search(r'v(\d+)$', bare)
            records = self.arxiv_records([self.arxiv_lookup_key(key)])
            if not records:
                return {'identifier': 'arxiv:' + bare, 'registry': 'arXiv API', 'found': False,
                        'note': 'arXiv has no paper with this identifier.'}
            if len(records) != 1 or self.arxiv_lookup_key(records[0]['identifier']) != self.arxiv_lookup_key(bare):
                raise LiteratureError('arXiv returned an unexpected identifier.', code='source_unavailable')
            record = dict(records[0])
            latest = re.search(r'v(\d+)$', record['identifier'])
            if versioned and not latest:
                raise LiteratureError('arXiv did not confirm the requested edition.', code='source_unavailable')
            if latest:
                record['latest_version'] = int(latest.group(1))
                record['identifier'] = re.sub(r'v\d+$', '', record['identifier'])
            if versioned and latest and int(versioned.group(1)) > int(latest.group(1)):
                return {'identifier': 'arxiv:' + bare, 'registry': 'arXiv API', 'found': False,
                        'note': f'arXiv has this paper only up to version {latest.group(1)}.', 'record': record}
            result = {'identifier': key, 'registry': 'arXiv API', 'found': True, 'record': record}
            if versioned and int(versioned[1]) != record['latest_version']:
                result['note'] = 'The registry metadata describes the latest revision, not the requested older copy.'
            return result
        if not key or not key.startswith('doi:'):
            raise LiteratureError('Give one DOI (10.xxxx/...) or arXiv identifier (2303.09521, math/0601001)')
        doi = key[4:]
        records = self.crossref(dois=[doi], limit=1, abstract=1200)
        if records:
            if len(records) != 1 or records[0].get('doi') != doi or records[0].get('identifier') != key:
                raise LiteratureError('Crossref returned an unexpected identifier.', code='source_unavailable')
            return {'identifier': key, 'registry': 'Crossref', 'found': True,
                    'record': {k: v for k, v in records[0].items() if k not in ('references', 'reference_texts')}}
        # Not every DOI is Crossref's (DataCite, mEDRA): the DOI registry itself says whether it exists.
        body = self._cache_search('doi-handle', doi, 1, lambda: [self._doi_handle(doi)])['results'][0]
        if not body.get('exists'):
            return {'identifier': 'doi:' + doi, 'registry': 'DOI registry', 'found': False,
                    'note': 'The DOI registry (doi.org) has no such DOI: it does not resolve.'}
        return {'identifier': 'doi:' + doi, 'registry': 'DOI registry', 'found': True,
                'note': 'The DOI exists but Crossref has no metadata for it (another registration agency).',
                'record': {'identifier': 'doi:' + doi, 'doi': doi, 'url': body.get('url') or 'https://doi.org/' + doi}}

    def _doi_handle(self, doi):
        try:
            body, _, _ = self._fetch('https://doi.org/api/handles/' + quote(doi, safe='/():._-;<>'), max_bytes=200_000)
        except LiteratureError as exc:
            if 'HTTP 404' in str(exc):
                return {'exists': False}
            raise
        value = json.loads(body)
        if (value.get('responseCode') not in (1, 100)
                or str(value.get('handle', doi)).lower() != doi.lower()):
            raise LiteratureError('DOI registry returned an unexpected result.', code='source_unavailable')
        url = next((v.get('data', {}).get('value') for v in value.get('values') or []
                    if isinstance(v, dict) and v.get('type') == 'URL' and isinstance(v.get('data'), dict)), None)
        result = {'exists': value.get('responseCode') == 1}
        if result['exists'] and url:
            try:
                result['url'] = self._url(https_url(url)).geturl()
            except LiteratureError:
                pass  # The handle exists even when its destination is unusable.
        return result

    def zbmath_search(self, query, *, limit=25):
        """A zbMATH Open search for controller code: up to 50 records, with their open reference lists."""
        query = ' '.join(str(query or '').split())[:300]
        if not query or type(limit) is not int or not 1 <= limit <= 50:
            raise LiteratureError('Give a query and a limit from 1 to 50')

        def fetch():
            params = {'search_string': query, 'page': 0, 'results_per_page': limit}
            try:
                body, _, _ = self._fetch('https://api.zbmath.org/v1/document/_search?' + urlencode(params), max_bytes=8_000_000)
            except LiteratureError as exc:
                if 'HTTP 404' in str(exc):
                    return []  # zbMATH answers an empty search with 404
                raise
            out = []
            for r in (json.loads(body).get('result') or [])[:limit]:
                if not isinstance(r, dict):
                    continue
                record = _zbmath_record(r)
                record['zbmath_document'] = r.get('id') if type(r.get('id')) is int else None
                # Open reference lists: the cited work's internal zbMATH document number, DOI and citation text.
                record['cited_works'] = [{'zbmath_document': (x.get('zbmath') or {}).get('document_id'),
                                          'doi': str(x.get('doi') or '').lower() or None,
                                          'text': _plain(x.get('text'), None)}
                                         for x in r.get('references') or [] if isinstance(x, dict)]
                out.append(record)
            return out
        return self._unhide(self._cache_search('zbmath-full', query, limit, fetch)['results'])

    def s2_links(self, identifier, direction='citations', *, limit=500):
        """Works citing (direction='citations') or cited by ('references') a paper, from Semantic Scholar.

        The identifier is a DOI, an arXiv ID or a Semantic Scholar paper ID. Without a key the shared
        quota refuses in bursts; the transport backs off and marks the source down after repeated refusals."""
        if direction not in ('citations', 'references') or type(limit) is not int or not 1 <= limit <= 1000:
            raise LiteratureError('Give a direction (citations or references) and a limit from 1 to 1000')
        ident = str(identifier or '').strip()
        if re.fullmatch(r'10\.\d{4,9}/\S+', ident, re.I):
            key = 'DOI:' + ident.lower()
        elif ARXIV_ID.fullmatch(ident):
            key = 'ARXIV:' + re.sub(r'v\d+$', '', ident)
        elif re.fullmatch(r'[0-9a-f]{40}', ident):
            key = ident
        else:
            raise LiteratureError('Give a DOI, an arXiv ID or a Semantic Scholar paper ID')

        def fetch():
            headers = {}
            if os.environ.get('SEMANTIC_SCHOLAR_API_KEY'):
                headers['x-api-key'] = os.environ['SEMANTIC_SCHOLAR_API_KEY']
            params = {'fields': 'title,authors,year,abstract,url,externalIds,venue,publicationTypes,citationCount',
                      'limit': limit}
            body, _, _ = self._fetch(f'https://api.semanticscholar.org/graph/v1/paper/{quote(key, safe="/().-_;:")}/{direction}?'
                                     + urlencode(params), headers=headers, max_bytes=8_000_000)
            side = 'citingPaper' if direction == 'citations' else 'citedPaper'
            out = []
            for item in json.loads(body).get('data') or []:
                paper = item.get(side) if isinstance(item, dict) else None
                if isinstance(paper, dict) and paper.get('title'):
                    record = _s2_record(paper)
                    record['venue'] = _plain(paper.get('venue'), None) or None
                    out.append(record)
            return out
        return self._cache_search('s2-' + direction, key, limit, fetch)['results']

    def references_of(self, doi):
        """DOIs a DOI cites, from the OpenCitations index (open, no key)."""
        if not isinstance(doi, str) or not re.fullmatch(r'10\.\d{4,9}/\S+', doi.strip()):
            raise LiteratureError('Give a DOI')
        doi = doi.strip().lower()

        def fetch():
            body, _, _ = self._fetch('https://api.opencitations.net/index/v2/references/doi:' + quote(doi, safe='/().-_;:'),
                                     max_bytes=10_000_000)
            found = []
            for item in json.loads(body):
                match = re.search(r'(?:^|\s)doi:(\S+)', str(item.get('cited') or '')) if isinstance(item, dict) else None
                if match:
                    found.append(match.group(1).lower())
            return list(dict.fromkeys(found))
        return self._cache_search('opencitations-references', doi, 1, fetch)['results']

    def citing(self, doi, limit=10):
        """Works citing a DOI, from Semantic Scholar, for controller code ("cited by"). Without a key its
        shared quota is small; a refusal marks it unavailable for this session."""
        if not isinstance(doi, str) or not re.fullmatch(r'10\.\d{4,9}/\S+', doi.strip()) or type(limit) is not int or not 1 <= limit <= 50:
            raise LiteratureError('Give a DOI and a limit from 1 to 50')
        doi = doi.strip().lower()

        def fetch():
            headers = {}
            if os.environ.get('SEMANTIC_SCHOLAR_API_KEY'):
                headers['x-api-key'] = os.environ['SEMANTIC_SCHOLAR_API_KEY']
            params = {'fields': 'title,authors,year,abstract,url,externalIds,openAccessPdf,citationCount', 'limit': limit}
            body, _, _ = self._fetch(f'https://api.semanticscholar.org/graph/v1/paper/DOI:{quote(doi, safe="/().-_;:")}/citations?'
                                     + urlencode(params), headers=headers, max_bytes=2_000_000)
            return [_s2_record(item['citingPaper']) for item in json.loads(body).get('data', [])[:limit]
                    if isinstance(item, dict) and isinstance(item.get('citingPaper'), dict)]
        return self._cache_search('s2-citations', doi, limit, fetch)['results']

    def crossref(self, *, query=None, dois=(), limit=10, texts=False, offset=0, abstract=None, cache_only=False):
        """Crossref works for controller code: a bibliographic search, or a batch of DOIs. Free and
        uncapped; records carry open reference lists (DOIs), used to follow citations backwards."""
        if type(limit) is not int or not 1 <= limit <= 100:
            raise LiteratureError('Crossref batches hold 1 to 100 works')
        params = {'rows': limit, 'select': 'DOI,title,subtitle,author,issued,published-print,published-online,'
                                           'type,container-title,publisher,volume,issue,page,'
                                           'is-referenced-by-count,reference,abstract,link'}
        if type(offset) is int and offset > 0:
            params['offset'] = offset
        if dois:
            clean = [d.strip().lower() for d in dois if isinstance(d, str) and re.fullmatch(r'10\.\d{4,9}/\S+', d.strip())][:limit]
            if not clean:
                return []
            params['filter'] = ','.join('doi:' + d.replace(',', '') for d in clean)
        elif isinstance(query, str) and query.strip():
            params['query.bibliographic'] = query.strip()[:300]
        else:
            raise LiteratureError('Give a Crossref query or DOIs')

        def fetch():
            body, _, _ = self._fetch('https://api.crossref.org/works?' + urlencode(params), max_bytes=4_000_000)
            out = []
            for r in (json.loads(body).get('message') or {}).get('items', [])[:limit]:
                refs = [str(x['DOI']).lower() for x in r.get('reference') or [] if isinstance(x, dict) and x.get('DOI')]
                containers = [_plain(unescape(re.sub(r'<[^>]+>', '', name)), None)
                              for name in r.get('container-title') or () if isinstance(name, str) and name]
                # Chapters can list the enclosing series first, then the actual volume.
                chapter = r.get('type') in ('book-chapter', 'book-part', 'book-section', 'reference-entry')
                out.append({'identifier': 'doi:' + str(r.get('DOI', '')).lower(), 'doi': str(r.get('DOI', '')).lower() or None,
                            'title': _crossref_title((r.get('title') or [''])[0]), 'type': r.get('type'), **_crossref_dates(r),
                            **({'subtitle': _crossref_title(r['subtitle'][0])} if r.get('subtitle') else {}),
                            **({'publisher': _plain(r['publisher'], None)} if r.get('publisher') else {}),
                            **crossref_byline(r.get('author')),
                            'venue': containers[-1 if chapter else 0] if containers else None,
                            **({'container_titles': containers} if len(containers) > 1 else {}),
                            **{key: str(r[key]).strip() for key in ('volume', 'issue', 'page')
                               if type(r.get(key)) in (str, int) and str(r[key]).strip()},
                            'full_text_url': next((link['URL'] for link in r.get('link') or [] if isinstance(link, dict)
                                                   and link.get('content-type') == 'application/pdf'
                                                   and isinstance(link.get('URL'), str) and link['URL'].startswith('https://')), None),
                            'cited_by': r.get('is-referenced-by-count'), 'references': ['doi:' + d for d in refs],
                            **({'reference_texts': [_plain(' '.join(str(x.get(k) or '') for k in (
                                'unstructured', 'author', 'volume-title', 'article-title', 'year')), 300)
                                for x in r.get('reference') or [] if isinstance(x, dict)]} if texts else {}),
                            'abstract': _plain(re.sub(r'<[^>]+>', ' ', r.get('abstract') or ''), abstract),
                            'url': 'https://doi.org/' + str(r.get('DOI', ''))})
            return out
        key = _crossref_key(params.get('query.bibliographic'), params.get('filter'), offset, texts, abstract)
        return self._cache_search('crossref', key, limit, fetch, cache_only=cache_only)['results']

    def repository_versions(self, doi):
        """OpenAIRE's links to OpenDOAR deposits for an exact DOI. Read a deposit's own
        abstract and file fields, rather than the aggregator's merged description."""
        if not isinstance(doi, str) or len(doi) > 200 or not re.fullmatch(r'10\.\d{4,9}/\S+', doi):
            return []
        doi = doi.lower()
        def objects(value):
            return [x for x in (value if isinstance(value, list) else [value]) if isinstance(x, dict)]
        def first(value, key='$'):
            return next((x[key] for x in objects(value) if isinstance(x.get(key), str)), '')
        def fetch():
            params = urlencode({'doi': doi, 'format': 'json', 'size': 1})
            body, _, _ = self._fetch('https://api.openaire.eu/search/publications?' + params, max_bytes=1000000)
            result_set = json.loads(body).get('response', {}).get('results') or {}
            versions = []
            for row in objects(result_set.get('result')):
                parent = row.get('metadata', {}).get('oaf:entity', {}).get('oaf:result') or {}
                if not any(x.get('@classid') == 'doi' and str(x.get('$', '')).lower() == doi for x in objects(parent.get('pid'))):
                    continue
                for item in objects((parent.get('children') or {}).get('result')):
                    if not any(str(x.get('@id', '')).startswith('opendoar____::') for x in objects(item.get('collectedfrom'))):
                        continue
                    for inst in objects(item.get('instance')):
                        if first(inst.get('accessright'), '@classid') != 'OPEN':
                            continue
                        url = first(inst.get('fulltext'))
                        abstract = _plain(first(item.get('description')), None)
                        # OpenAIRE's legacy index clips some descriptions at 500 characters.
                        # Only complete sentences from those deposits are admissible evidence.
                        if len(abstract) >= 500 and not re.search(r'[.!?][”")]*$', abstract):
                            abstract = re.sub(r'[^.!?]*$', '', abstract)
                        versions.append({'title': first(item.get('title')),
                                         'authors': [x['$'] for x in objects(item.get('creator')) if x.get('$')],
                                         'abstract': abstract, 'url': first(inst.get('url')),
                                         'full_text_url': url if url.startswith('https://') else ''})
            return sorted(versions, key=lambda v: (bool(v['full_text_url']), bool(v['abstract'])), reverse=True)
        return self._cache_search('openaire-version', doi, 8, fetch)['results']

    def citations_of(self, doi):
        """DOIs of the works citing a DOI, from the OpenCitations index (open, no key)."""
        if not isinstance(doi, str) or not re.fullmatch(r'10\.\d{4,9}/\S+', doi.strip()):
            raise LiteratureError('Give a DOI')
        doi = doi.strip().lower()

        def fetch():
            body, _, _ = self._fetch('https://api.opencitations.net/index/v2/citations/doi:' + quote(doi, safe='/().-_;:'),
                                     max_bytes=10_000_000)
            found = []
            for item in json.loads(body):
                match = re.search(r'(?:^|\s)doi:(\S+)', str(item.get('citing') or '')) if isinstance(item, dict) else None
                if match:
                    found.append(match.group(1).lower())
            return list(dict.fromkeys(found))
        return self._cache_search('opencitations', doi, 1, fetch)['results']

    def arxiv_by_titles(self, titles, *, require_complete=False):
        """arXiv versions of several papers in one request: a few distinctive title words each."""
        groups, batches = [], []
        for title in titles:
            words = [w for w in re.findall(r'[A-Za-z]{4,}', re.sub(r'\$.*?\$', ' ', str(title)))
                     if w.lower() not in TITLE_STOP and w.lower() not in ('with', 'from', 'that', 'this', 'into')][:4]
            if not words:
                words = re.findall(r'[^\W_]+', str(title))
            if not words:
                continue
            group = '(' + ' AND '.join('ti:' + w for w in words) + ')'
            if groups and len(' OR '.join(groups + [group])) > 900:
                batches.append(groups)
                groups = []
            groups.append(group)
        if groups:
            batches.append(groups)
        results = {}
        for batch in batches:
            query = ' OR '.join(batch)
            if require_complete:
                # A broad OR can fill its page with matches to just one title. Accept a pooled
                # negative only when all records in the union actually arrived.
                limit = 100
                params = {'search_query': query, 'start': 0, 'max_results': limit,
                          'sortBy': 'relevance', 'sortOrder': 'descending'}
                hits = self._cache_search('arxiv-titles-complete', query, limit,
                                          lambda: self._arxiv_feed(params, limit, require_complete=True))['results']
            else:
                limit = max(20, min(100, len(batch) * 4))
                hits = self._cache_search('arxiv-titles', query, limit, lambda: self._search('arxiv', query, limit))['results']
            results.update((r['identifier'], r) for r in hits)
        return list(results.values())

    def _chain(self, surname, title, topic, search_offset=0):
        """Papers that cite the work and are about the topic, with an arXiv version (no full-text search).

        The work's DOI comes from Crossref; who cites it from OpenCitations and from the reference lists of
        Crossref's papers on the topic; their arXiv versions from one grouped title search."""
        info = {'work_dois': [], 'citing_known': 0, 'topic_papers': 0, 'topic_citing': 0, 'on_arxiv': 0}
        name = re.compile(r'(?<!\w)' + re.escape(latin_key(surname).casefold()) + r'(?!\w)')
        if title:
            # Search hints do not establish identity. Follow exact records only.
            info['work_dois'] = [r['doi'] for r in self.crossref(query=f'{title} {surname}', limit=CATALOG_PAGE)
                                 if r.get('doi') and _title_identity(r.get('title')) == _title_identity(title)
                                 and any(name.search(latin_key(a).casefold()) for a in r.get('authors') or [])]
        citing = set()
        for doi in info['work_dois']:
            try:
                citing.update(self.citations_of(doi))
            except LiteratureError:
                pass
        info['citing_known'] = len(citing)
        works = {'doi:' + d for d in info['work_dois']}

        def cites(r):
            if r.get('doi') in citing or works & set(r.get('references') or []):
                return True
            return any(name.search(latin_key(t).casefold()) and (not title or _contains_title(_title_identity(title), t))
                       for t in r.get('reference_texts') or [])
        papers = self.crossref(query=topic or title or surname, limit=CATALOG_PAGE, texts=True, offset=search_offset)
        info['topic_papers'] = len(papers)
        info['next_search_offset'] = search_offset + len(papers) if len(papers) == CATALOG_PAGE else None
        chosen = [r for r in papers if cites(r)]
        info['topic_citing'] = len(chosen)
        found = self.arxiv_by_titles([r['title'] for r in chosen]) if chosen else []
        # Use the actual arXiv metadata, never attach another work's DOI by word overlap.
        # The reader must still find the citation in the opened document.
        titles = {_title_identity(r.get('title')) for r in chosen} - {''}
        dois = {str(r['doi']).casefold() for r in chosen if r.get('doi')}
        hits = [{**r, 'arxiv_id': r['identifier'][6:]} for r in found
                if _title_identity(r.get('title')) in titles or str(r.get('doi') or '').casefold() in dois]
        info['on_arxiv'] = len(hits)
        return hits, info

    def find_quotes(self, author, locator='', topic='', title='', offset=0, limit=None, search_offset=0,
                    search_source='auto', search_limit=None):
        """Scan indexed citing papers. Topic searches return leads for the reader to select."""
        if not isinstance(author, str) or not author.strip() or not all(
                c.isalpha() or c in " ’'-." for c in author.strip()) or not any(c.isalpha() for c in author):
            raise LiteratureError('Give the author\'s surname, e.g. "Brezis"')
        if type(offset) is not int or offset < 0 or (limit is not None and (type(limit) is not int or limit < 1)):
            raise LiteratureError('Give a nonnegative quote offset and a positive limit', code='invalid_arguments')
        if type(search_offset) is not int or search_offset < 0:
            raise LiteratureError('Give a nonnegative search offset', code='invalid_arguments')
        surname = author.strip().split()[-1]
        locator = locator.strip() if isinstance(locator, str) else ''
        topic = ' '.join(topic.split()) if isinstance(topic, str) else ''
        title = ' '.join(title.split()) if isinstance(title, str) else ''
        # A theorem-like number wins over a section number when the locator names both.
        number = place_number(locator)
        if not number and not topic:
            raise LiteratureError('Give a numbered locator (e.g. "Theorem 9.26") or a topic phrase', code='invalid_arguments')
        if search_source not in QUOTE_SOURCES:
            raise LiteratureError('Choose auto, topic or chain for search_source', code='invalid_arguments')
        if search_source == 'topic':
            if not topic:
                raise LiteratureError('Supply a topic for arXiv discovery or use chain for indexed citations.',
                                      code='invalid_arguments')
            options = {} if search_limit is None else {'limit': search_limit}
            page = self.search_papers(topic, 'arxiv', offset=search_offset, **options)
            return {'author': surname, 'searched_with': 'arXiv topic search', 'number': number,
                    'search_source': 'topic', 'query': topic, 'search_offset': search_offset,
                    'next_search_offset': page.get('next_offset'), 'results': page['results'],
                    'papers_found': len(page['results']), 'papers_opened': [], 'unreadable_papers': 0,
                    'quotes': [], 'offset': offset, 'next_offset': None,
                    'evidence_kind': 'discovery_metadata_not_verified_full_text',
                    'note': 'These records are leads. Use open_paper and search_paper on relevant works.'}
        if not title and not topic:
            raise LiteratureError('Supply a title or topic to identify the work.', code='invalid_arguments')
        try:
            hits, chain = self._chain(surname, title, topic, search_offset)
        except LiteratureError as exc:
            hits, chain = [], {'error': str(exc)}
        quotes, opened, failures = [], [], 0
        # Prefer the primary arXiv text when its citation brackets are available.
        seen_quotes = 0
        quote_room = self.result_room()

        def add_quote(row):
            nonlocal seen_quotes, quote_room
            seen_quotes += 1
            if seen_quotes <= offset:
                return True
            size = len(json.dumps(row, ensure_ascii=False))
            if quotes and ((limit is not None and len(quotes) >= limit) or size > quote_room):
                return False
            quotes.append(row)
            quote_room -= size
            return True

        more = False
        for hit in sorted(hits, key=lambda h: not h.get('arxiv_id')):
            url = hit.get('arxiv_id') or hit.get('open_access_url')
            if not url:
                continue
            try:
                document = self.open_paper(url)
                doc = document['document_id']
                metadata, lines = self._document(doc)
            except LiteratureError:
                failures += 1
                continue
            opened.append({'document_id': doc, 'title': hit.get('title'), 'year': hit.get('year'), 'source_url': document['source_url']})
            keys = bibliography_keys(lines, surname, title)
            # Scan the whole cached text locally; only the lines returned are charged.
            hits_here = []
            words = [w for w in re.findall(r'[^\W\d_]{5,}', _fold(topic))][:4]
            for i in range(len(lines)):
                window = ' '.join(lines[max(0, i - 1):i + 2])
                if number:
                    if re.search(_num(number), lines[i]) and cites_place(window, number, surname, keys):
                        hits_here.append(i + 1)
                elif keyed_citations(lines[i], keys) or (
                        latin_key(surname).casefold() in latin_key(lines[i]).casefold() and re.search(PLACE_WORDS + r'\.?\s*\d+(?:\.\d+)+', window, re.I)
                        and not re.search(r'(?:19|20)\d\d', lines[i])):
                    hits_here.append(i + 1)
            if not number:  # citations near the topic words first
                near = lambda n: any(w in _fold(' '.join(lines[max(0, n - 3):n + 2])) for w in words)
                hits_here = sorted(hits_here, key=lambda n: not near(n))
            for line in hits_here:
                if self.cancelled():
                    raise KeyboardInterrupt
                self._remaining_timeout()
                passage = self._paper_page(doc, metadata, lines, max(1, line - 1), line + 1, 1)
                cited = [place for _, place in keyed_citations(passage['passage'], keys)]
                if not add_quote({'title': hit.get('title'), 'cited_as': cited, **{k: passage[k] for k in (
                    'document_id', 'source_url', 'citation', 'start_line', 'end_line', 'passage', 'truncated')}}):
                    more = True
                    break
            if more:
                break
            entry = bibliography_entry(lines, keys[0]) if keys else ''
            if entry:  # how this paper lists the work: its edition matters for the numbering
                if not add_quote({'title': hit.get('title'), 'document_id': doc, 'bibliography_entry': entry, 'bibliography_keys': keys}):
                    more = True
                    break
        note = ('Check each citation against the work and passage. A bibliography entry alone is only a lead.'
                if any('passage' in row for row in quotes) else
                'No citation passage on this page. Bibliography entries alone cannot verify the claim. '
                'Use search_papers for independent discovery if needed.')
        return {'author': surname, 'searched_with': 'citation chain', 'number': number,
                'search_source': 'chain', 'search_offset': search_offset,
                'next_search_offset': chain.get('next_search_offset'), 'citation_chain': chain,
                'papers_found': len(hits), 'papers_opened': opened, 'unreadable_papers': failures,
                'quotes': quotes, 'offset': offset, 'next_offset': offset + len(quotes) if more else None,
                'evidence_kind': 'untrusted_cached_extraction', 'note': note}

    def search_web(self, query, limit=5, offset=0, freshness=None):
        from .web_search import search
        return search(self, query, limit, offset, freshness)

    def _canonical(self, value):
        if not isinstance(value, str) or not value.strip() or len(value) > 2000:
            raise LiteratureError('Provide an arXiv identifier, DOI, or public HTTPS URL')
        value = upgrade_url(value.strip())
        if value.lower().startswith('arxiv-source:'):
            identifier = value[len('arxiv-source:'):]
            if not ARXIV_ID.fullmatch(identifier):
                raise LiteratureError('Provide a valid arXiv source identifier')
            return 'arxiv-source:' + identifier, 'https://arxiv.org/src/' + identifier, identifier
        if value.lower().startswith('arxiv:'):
            value = value[6:]
        if value.lower().startswith('doi:'):
            value = value[4:]
        if ARXIV_ID.fullmatch(value):
            return 'arxiv:' + value, 'https://arxiv.org/html/' + value, value
        if value.startswith('10.') and '/' in value:
            value = 'https://doi.org/' + quote(value.lower(), safe='/():._-')
        split = self._url(value)
        if split.hostname in ('doi.org', 'dx.doi.org'):
            doi = unquote(split.path).lstrip('/').lower()
            canonical = 'https://doi.org/' + quote(doi, safe='/():._-')
            return canonical, canonical, None
        if split.hostname in ARXIV_HOSTS:
            source = re.fullmatch(r'/(?:src|e-print)/(.+?)/?', split.path)
            if source:
                identifier = re.sub(r'\.(?:tar\.gz|tgz|tar|gz)$', '', source.group(1), flags=re.I)
                if not ARXIV_ID.fullmatch(identifier) or split.query:
                    raise LiteratureError('Use an arXiv /src/ or /e-print/ URL with an exact paper identifier and no query')
                host = 'export.arxiv.org' if split.hostname == 'export.arxiv.org' else 'arxiv.org'
                return 'arxiv-source:' + identifier, 'https://' + host + '/src/' + identifier, identifier
            match = re.fullmatch(r'/(?:abs|pdf|html)/(.+?)(?:\.pdf)?/?', split.path)
            if match and ARXIV_ID.fullmatch(match.group(1)):
                identifier = match.group(1)
                path = '/pdf/' if split.path.startswith('/pdf/') else '/html/'
                return 'arxiv:' + identifier, 'https://arxiv.org' + path + identifier, identifier
        if is_source_archive(split.path):
            raise LiteratureError('Remote source archives are supported only through exact arXiv source URLs; upload a downloaded source bundle to read it locally')
        host = split.hostname.lower()
        if ':' in host:
            host = '[' + host + ']'
        canonical = urlunsplit(('https', host, split.path or '/', split.query, ''))
        return canonical, canonical, None

    @staticmethod
    def _document_key(canonical, representation=None):
        key = canonical + ':' + representation if representation else canonical
        return 'doc-' + _digest(key)[:24]

    def page_key(self, url):
        """A fragment selects text within a page. A different path or query selects another page."""
        parts = self._url(url)
        return parts.hostname, parts.path or '/', parts.query

    def permit_pages(self, urls):
        """Limit reads to these pages and to this reader's own address for each (a DOI in lower case, an arXiv
        paper's HTML), under which its cached copy is kept."""
        self.permitted_pages = {self.page_key(u) for u in urls} | {self.page_key(self._canonical(u)[1]) for u in urls}
        self._granted = threading.local()

    @contextmanager
    def _granted_read(self):
        """Opening a permitted page may follow what that read needs: the site's redirects and this reader's
        own requests for the same document. Exclusions still apply to every address."""
        granted = getattr(self, '_granted', None)
        if granted is None:
            yield
            return
        granted.depth = getattr(granted, 'depth', 0) + 1
        try:
            yield
        finally:
            granted.depth -= 1

    def _check_source_urls(self, *urls, identifier=None, robots=False, reached=()):
        # Permissions apply to requested addresses, including cached origins. `reached`: where a
        # permitted read led. These destinations must still be valid public addresses.
        # Exclusions also apply to the document identity across aliases.
        pages = getattr(self, 'permitted_pages', None)
        if pages is not None:
            for url in reached:
                self._url(url)
            for url in urls:
                key = self.page_key(url)
                if robots and key[1:] == ('/robots.txt', '') and any(p[0] == key[0] for p in pages):
                    continue
                if key not in pages:
                    raise LiteratureError('Page or redirect outside the permitted sources.', code='source_access_denied')
        if getattr(self, 'excluded_url_keys', None):
            from .source_tasks import excluded_url
            if any(excluded_url(self, url) for url in (*urls, *reached, identifier)):
                raise LiteratureError('The user excluded this source from the current request.', code='source_access_denied')

    def _cached_document(self, canonical, *, representation=None, for_url=None):
        canonical_id = document_id = self._document_key(canonical, representation)
        index = self._read(('document-index', canonical_id + '.json'), 1000)
        if index is not None:
            document_id = json.loads(index).get('document_id')
            if not isinstance(document_id, str) or not DOC_ID.fullmatch(document_id):
                raise LiteratureError('Invalid cached document index')
        raw = self._read(('documents', document_id + '.json'), DOCUMENT_META_BYTES)
        metadata = json.loads(raw) if raw is not None else None
        if metadata is not None and (metadata.get('canonical_identifier') != canonical or metadata.get('document_id') != document_id):
            raise LiteratureError('Cached document does not match the requested identifier')
        if metadata:
            origin = metadata.get('requested_url')
            # Two pages can share a document key. A cached sibling is a miss
            # for an exact-page read, never permission to use its contents.
            if (for_url and getattr(self, 'permitted_pages', None) is not None
                    and origin != for_url and self._canonical(origin)[0] == canonical):
                return canonical_id, canonical_id, None
            self._check_source_urls(origin, identifier=canonical, reached=(metadata.get('source_url'),))
        return canonical_id, document_id, metadata

    def _refresh_extraction(self, key, old):
        """Upgrade only the selected legacy edition. Preserve its age, original and cited lines."""
        doc, tex = old['document_id'], old.get('source_kind') == 'tex_source' and self._earlier_lines(old)
        if not tex and old.get('extractor') not in ('stdlib HTMLParser with math alttext', 'decoded public text'):
            return old
        suffix = ('.source.' + old['source_format'] if tex else
                  '.html' if old['extractor'] == 'stdlib HTMLParser with math alttext' else '.raw')
        if old.get('original_file') != doc + suffix:
            raise LiteratureError('The cached source has an invalid filename.')
        body = self._read_bytes(('documents', doc + suffix), MAX_BYTES)
        prior = self._read(('documents', doc + '.txt'))
        if (body is None or prior is None or _digest(body) != old['sha256']
                or _digest(prior) != old['text_sha256']):
            raise LiteratureError('Cached source changed. Extraction refused.')
        canonical, media = old['canonical_identifier'], old['content_type']
        if tex:
            extracted = self._source(body)
            text, extractor, title = extracted['text'], TEX_EXTRACTOR, old['title']
            details = {'source_kind': 'tex_source', 'source_files': extracted['files'], 'source_warnings': extracted['warnings']}
        elif kind := _text_kind(media):
            text, details = _public_text(body, media, kind)
            extractor, title, suffix = TEXT_EXTRACTOR, '', '.raw'
        else:
            try:
                text, title, details = self._html(body, media, arxiv=canonical.startswith('arxiv:'))
            except LiteratureError as exc:
                if exc.code == 'document_too_large':
                    return None
                raise
            if canonical.startswith('https://doi.org/'):
                self._landing_check(unquote(canonical[len('https://doi.org/'):]), title, text, old['source_url'],
                                    cache_only=True)
            extractor = HTML_EXTRACTOR
        if not text.strip() or len(text.encode()) > MAX_TEXT:
            return None
        record = {k: v for k, v in old.items() if k not in ('article_body', 'citation_pdf_url', 'source_kind')}
        record.update(title=title, extractor=extractor, text_sha256=_digest(text),
                      total_lines=len(text.splitlines()), **details)
        updated = _edition_id(canonical, record)
        record.update(document_id=updated, original_file=updated + suffix)
        self._write(('documents', updated + suffix), body)
        self._write(('documents', updated + '.txt'), text)
        self._write(('documents', updated + '.json'), json.dumps(record, ensure_ascii=False))
        self._index_document(key, updated)
        return record

    def _earlier_lines(self, metadata):
        """Whether a cached TeX or text extraction was numbered before editor_lines."""
        if metadata.get('source_kind') == 'tex_source':
            return metadata['extractor'] != TEX_EXTRACTOR
        _, text = self._document_text(metadata['document_id'])
        return editor_lines(text) != text

    def _index_document(self, key, doc):
        self._write(('document-index', key + '.json'), json.dumps({'document_id': doc}))

    def _revision_url_matches(self, canonical, url, representation):
        # /abs/, /html/ and /pdf/ identify the same work, but only the last two supply its body.
        try:
            return (self._canonical(url)[0] == canonical and
                    (canonical.startswith('arxiv-source:') or
                     representation in ('html', 'pdf') and self._url(url).path.startswith('/' + representation + '/')))
        except (ValueError, TypeError):
            return False

    def _same_arxiv_paper(self, identifier, url, representation):
        # The current edition of an unversioned request may resolve to a versioned URL.
        _, _, final = self._canonical(url)
        return (final and re.sub(r'v\d+$', '', final) == identifier
                and self._revision_url_matches('arxiv:' + final, url, representation))

    def _confirmed_revision(self, canonical, metadata):
        # Early caches recorded the requested version even when the endpoint redirected elsewhere.
        representation = str(metadata.get('original_file', '')).rsplit('.', 1)[-1]
        if self._revision_url_matches(canonical, metadata.get('source_url'), representation):
            return True
        proof = metadata.get('revision_evidence') or {}
        return (proof.get('method') == 'arxiv-html-watermark-and-toolbar' and proof.get('identifier') == canonical
                and (DOC_ID.fullmatch(str(proof.get('original_document_id') or ''))
                     or 'original_document_id' not in proof and metadata.get('requested_url') == 'https://arxiv.org/html/' + canonical[6:])
                and metadata['document_id'] == _edition_id(canonical, metadata)
                and self._verified_html_revision(canonical, metadata) is not None)

    @staticmethod
    def _bare_html_url(canonical, url):
        bare = re.sub(r'v\d+$', '', canonical)
        return (canonical.startswith('arxiv:') and bare != canonical
                and url in {'https://' + host + '/html/' + bare[6:] for host in ARXIV_HOSTS})

    def _verified_html_revision(self, canonical, metadata):
        """Verify the public body and its saved line extraction before crediting the site's edition markers."""
        doc = metadata['document_id']
        if (metadata.get('original_file') != doc + '.html'
                or metadata.get('extractor') not in (HTML_EXTRACTOR, 'stdlib HTMLParser with math alttext')
                or not (self._bare_html_url(canonical, metadata.get('source_url'))
                        or metadata.get('source_url') == 'https://arxiv.org/html/' + canonical[6:])):
            return None
        body = self._read_bytes(('documents', doc + '.html'), MAX_BYTES)
        text = self._read(('documents', doc + '.txt'))
        if (body is None or text is None or _digest(body) != metadata.get('sha256')
                or _digest(text) != metadata.get('text_sha256') or not _ArxivPageHeader().verifies(body, canonical[6:])):
            return None
        return body, text

    def _reuse_arxiv_html(self, canonical, canonical_id, *, latest=None):
        """Publish a separately reopenable copy only after proving which edition the HTML represents."""
        bare = re.sub(r'v\d+$', '', canonical)
        edition = latest[0] if latest else canonical
        source = edition if latest else bare
        try:
            for representation in ('html', None):
                key, old_id, old = self._cached_document(source, representation=representation)
                if old and old['original_file'].endswith('.html'):
                    old = self._refresh_extraction(key, old)
                    if old:
                        old_id = old['document_id']
                data = self._verified_html_revision(edition, old) if old else None
                if data is not None:
                    break
            else:
                return None
            if latest:
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(old['retrieved_at'])).total_seconds()
                if (not 0 <= age < 86400 or old['version'] != edition[len(bare):]
                        or old_id != _edition_id(edition, old)
                        or old['source_url'] != 'https://arxiv.org/html/' + edition[6:]):
                    return None
            body, text = data
            # Two independently valid hashes are insufficient if a cache was assembled from mismatched files.
            parsed, _, article = self._html(body, old['content_type'], arxiv=True)
            if parsed != text or not article['article_body']:
                return None
        except (KeyError, TypeError, AttributeError, OSError, ValueError) as exc:
            if isinstance(exc, LiteratureError) and exc.code == 'workflow_budget':
                raise
            return None  # A damaged or old-format cache entry cannot establish a revision.
        doc = _edition_id(canonical, old)
        evidence = {'method': 'arxiv-html-watermark-and-toolbar', 'identifier': edition, 'original_document_id': old_id}
        if latest:
            with self._transport_lock:
                if self._arxiv_editions.get(bare) != latest or not 0 <= time.time() - latest[1] < 86400:
                    return None
            evidence['version_checked_at'] = latest[1]
        pinned = dict(old, **article, document_id=doc, canonical_identifier=canonical,
                      original_file=doc + '.html', version=edition[len(bare):], revision_evidence=evidence)
        self._write(('documents', doc + '.html'), body)
        self._write(('documents', doc + '.txt'), text)
        self._write(('documents', doc + '.json'), json.dumps(pinned, ensure_ascii=False))
        self._index_document(canonical_id, doc)
        return pinned

    def cached_arxiv_revision(self, identifier):
        """Return the exact local paper reference for a confirmed, immutable arXiv version."""
        if self.assigned_sources is not None or not ARXIV_ID.fullmatch(identifier) or not re.search(r'v\d+$', identifier):
            return None
        canonical = 'arxiv:' + identifier
        canonical_id, _, metadata = self._cached_document(canonical)
        if metadata and metadata['original_file'].endswith('.html'):
            metadata = self._refresh_extraction(canonical_id, metadata)
        if not metadata or metadata['original_file'].endswith('.html') and not self._has_article_body(metadata):
            _, _, metadata = self._cached_document(canonical, representation='pdf')
        if metadata is None:
            metadata = self._reuse_arxiv_html(canonical, canonical_id)
        elif not self._confirmed_revision(canonical, metadata):
            return None
        if metadata:
            return {'document_id': metadata['document_id'], 'extractor': metadata.get('extractor', '')}
        return None

    def open_paper(self, identifier_or_url, *, cache_only=False, section_offset=0, _arxiv_format=None):
        if self.assigned_sources is not None:
            raise LiteratureError('This request limits evidence to the assigned sources. Read a pinned document by ID.')
        if type(section_offset) is not int or section_offset < 0:
            raise LiteratureError('Give a nonnegative section offset', code='invalid_arguments')
        canonical, url, arxiv_id = self._canonical(identifier_or_url)
        self._check_public(url)
        self._check_source_urls(identifier_or_url, url, identifier=canonical)
        if arxiv_id and url.startswith('https://arxiv.org/pdf/'):
            _arxiv_format = 'pdf'
        with self._granted_read(), self.paper_opening(self, canonical) if self.paper_opening else nullcontext():
            return self._open_document(canonical, url, arxiv_id, cache_only, section_offset, _arxiv_format)

    def open_arxiv_abstract(self, url):
        """Read a requested metadata page without publishing it as a paper or an edition."""
        parts = self._url(url)
        identifier = arxiv_abstract_id(parts)
        if not identifier:
            raise LiteratureError('Provide an arXiv /abs/ URL for the abstract page.', code='invalid_arguments')
        if self.assigned_sources is not None:
            raise LiteratureError('This request limits evidence to the assigned sources.', code='source_access_denied')
        url = parts._replace(fragment='').geturl()
        self._check_public(url)
        self._check_source_urls(url, identifier='arxiv:' + identifier)
        # A redirect, a cached abstract, or an explicit version must never populate the paper index.
        with self._granted_read():
            return self._open_document('arxiv-abstract:' + url, url, None, False, 0, None, abstract_id=identifier)

    def _open_document(self, canonical, url, arxiv_id, cache_only, section_offset, _arxiv_format, *, abstract_id=None):
        source_request = canonical.startswith('arxiv-source:')
        versioned = bool(arxiv_id and re.search(r'v\d+$', arxiv_id))
        canonical_id, _, generic = self._cached_document(canonical, for_url=url)
        metadata = generic
        review_render = _arxiv_format is not None
        if review_render:
            alternate_key, _, alternate = self._cached_document(canonical, representation=_arxiv_format, for_url=url)
            metadata = next((m for m in (alternate, generic) if m and m['original_file'].endswith('.' + _arxiv_format)
                             and (self._confirmed_revision(canonical, m) if versioned else
                                  self._same_arxiv_paper(arxiv_id, m['source_url'], _arxiv_format))), None)
        if versioned and not source_request and metadata is None and _arxiv_format != 'pdf':
            pin_key = self._document_key(canonical, 'html') if review_render and generic else canonical_id
            pinned = self._reuse_arxiv_html(canonical, pin_key)
            if pinned is not None:
                return self._document_summary(dict(pinned, cached=True), section_offset)
        if metadata is not None and (review_render or not versioned or self._confirmed_revision(canonical, metadata)):
            try:
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(metadata['retrieved_at'])).total_seconds()
                proof = metadata.get('revision_evidence') or {}
                if not versioned and 'version_checked_at' in proof:
                    with self._transport_lock:
                        latest = self._arxiv_editions.get(canonical)
                    if (not 0 <= time.time() - proof['version_checked_at'] < 86400
                            or latest and latest[0] != proof['identifier']):
                        age = float('inf')
            except (KeyError, ValueError, TypeError):
                age = float('inf')
            stale = not versioned and age >= 86400
            if not stale or not self.online or cache_only:
                key = canonical_id if metadata is generic else alternate_key
                metadata = self._refresh_extraction(key, metadata)
                if (arxiv_id and not review_render and (not metadata or
                        metadata['original_file'].endswith('.html') and not self._has_article_body(metadata))):
                    return self._open_document(canonical, url, arxiv_id, cache_only, section_offset, 'pdf')
                if metadata:
                    metadata['cached'] = True
                    metadata['note'] = (f"This is the copy saved on {metadata.get('retrieved_at') or 'an earlier date'}. The source was not "
                                        'contacted now, so this does not show that it can still be read or is unchanged.')
                    if stale:
                        metadata['stale_cache'] = True
                    return self._document_summary(metadata, section_offset)
        if cache_only or not self.online:
            raise LiteratureError('Offline mode: paper is not cached. Online retrieval must be enabled explicitly.')
        if (arxiv_id and not versioned and not source_request and not review_render and metadata is None
                and self.allowed_local_sources is None and not getattr(self, 'outbound_guard', None)):
            with self._transport_lock:
                latest = self._arxiv_editions.get(canonical)
            if latest and latest[0] and 0 <= time.time() - latest[1] < 86400:
                current = self._reuse_arxiv_html(canonical, canonical_id, latest=latest)
                if current is not None:
                    return self._document_summary(dict(current, cached=True), section_offset)
        source_details = {}
        html = None
        try:
            if abstract_id:
                body, content_type, source_url = self._fetch(url, allowed_hosts=ARXIV_HOSTS)
                final_id = arxiv_abstract_id(self._url(source_url))
                if not final_id or abstract_id not in (final_id, re.sub(r'v\d+$', '', final_id)):
                    raise LiteratureError('arXiv abstract redirect changed the requested paper, version or representation.')
                if 'html' not in content_type or body.startswith(b'%PDF'):
                    raise LiteratureError('Expected an HTML abstract page from arXiv.', code='source_unavailable')
                html = self._html(body, content_type, abstract_id=final_id)
            elif source_request:
                body, content_type, source_url = self._fetch(url, allowed_hosts=ARXIV_HOSTS)
                final_canonical, _, final_identifier = self._canonical(source_url)
                if (not final_canonical.startswith('arxiv-source:')
                        or re.sub(r'v\d+$', '', final_identifier or '') != re.sub(r'v\d+$', '', arxiv_id)
                        or re.search(r'v\d+$', arxiv_id) and final_identifier != arxiv_id):
                    raise LiteratureError('arXiv source redirect changed the requested paper or version')
            elif _arxiv_format != 'pdf':
                body, content_type, source_url = self._fetch(url)
                if versioned and not self._revision_url_matches(canonical, source_url, 'html'):
                    if ('html' not in content_type or not self._bare_html_url(canonical, source_url)
                            or not _ArxivPageHeader().verifies(body, arxiv_id)):
                        raise LiteratureError('arXiv HTML unavailable for the requested version')
                    source_details['revision_evidence'] = {'method': 'arxiv-html-watermark-and-toolbar', 'identifier': canonical}
                if arxiv_id and not versioned and not self._same_arxiv_paper(arxiv_id, source_url, 'html'):
                    raise LiteratureError('arXiv HTML redirect changed the requested paper or representation')
                if arxiv_id:
                    if 'html' not in content_type or b'ltx_' not in body:
                        raise LiteratureError('arXiv HTML unavailable')
                    html = self._html(body, content_type, arxiv=True)
                    if not html[2]['article_body']:
                        raise LiteratureError('arXiv HTML unavailable: no recognizable article body.')
                    if len(html[0].encode('utf-8')) > MAX_TEXT:
                        raise LiteratureError('Extracted document exceeds the 4 MB text limit', code='document_too_large')
        except LiteratureError as exc:
            if source_request:
                if str(exc).startswith('Source robots.txt disallows'):
                    raise LiteratureError('arXiv robots.txt disallows this automated source download. Download the source yourself and attach its .tar.gz, .tgz or .tex file; SH can read it safely without executing it.', code='source_access_denied') from None
                raise
            unavailable = (exc.code == 'document_too_large' or 'HTTP 404' in str(exc) or 'HTML unavailable' in str(exc)
                           or versioned and str(exc).startswith('Source returned HTTP 410;'))
            if _arxiv_format == 'html' or not arxiv_id or not unavailable:
                raise
            # A different rendering may fit. Keep the requested edition and all size and request limits.
            source_details.clear()
            _arxiv_format = 'pdf'
        if _arxiv_format == 'pdf':
            try:
                body, content_type, source_url = self._fetch('https://arxiv.org/pdf/' + arxiv_id, allowed_hosts=ARXIV_HOSTS)
            except LiteratureError as pdf_error:
                if versioned and str(pdf_error).startswith(('Source returned HTTP 404;', 'Source returned HTTP 410;')):
                    raise LiteratureError(str(pdf_error), code='arxiv_revision_unavailable') from pdf_error
                raise
            if versioned:
                if not self._revision_url_matches(canonical, source_url, 'pdf'):
                    bare = re.sub(r'v\d+$', '', canonical)
                    code = 'arxiv_revision_unavailable' if self._revision_url_matches(bare, source_url, 'pdf') else 'source_error'
                    raise LiteratureError('arXiv PDF redirect changed the requested paper, version or representation',
                                          code=code)
            elif not self._same_arxiv_paper(arxiv_id, source_url, 'pdf'):
                raise LiteratureError('arXiv PDF redirect changed the requested paper or representation')
            if not body.lstrip().startswith(b'%PDF'):
                raise LiteratureError('arXiv did not return a PDF for the requested paper')
        title = ''
        if source_request:
            if 'html' in content_type or body.lstrip().lower().startswith((b'<!doctype html', b'<html')):
                raise LiteratureError('arXiv returned a webpage instead of TeX source; attach a downloaded source bundle')
            extracted = self._source(body)
            text, extractor = extracted['text'], TEX_EXTRACTOR
            suffix = '.source.' + extracted['format']
            source_details = {'source_kind': 'tex_source', 'source_format': extracted['format'],
                              'source_files': extracted['files'], 'source_warnings': extracted['warnings']}
            title = 'arXiv ' + (final_identifier or arxiv_id) + ' TeX source'
        elif body.startswith(b'%PDF') or 'application/pdf' in content_type:
            text, extractor = self._pdf(body)
            suffix = '.pdf'
        elif kind := _text_kind(content_type):
            # Keep declared text inert, even if an example in a feed or source file resembles HTML.
            # The .txt and .json names are reserved for the UTF-8 extraction and its cache metadata.
            text, source_details = _public_text(body, content_type, kind)
            extractor, suffix = TEXT_EXTRACTOR, '.raw'
        elif 'html' in content_type or body.lstrip().lower().startswith((b'<!doctype html', b'<html')):
            text, title, article = html or self._html(body, content_type)
            if review_render and not article['article_body']:
                raise LiteratureError('The arXiv HTML has no identifiable article body')
            source_details.update(article)
            extractor, suffix = HTML_EXTRACTOR, '.html'
        else:
            raise LiteratureError('Unsupported document type. Use a public HTML, PDF, plain text, tabular, JSON or Atom source.')
        if not text.strip():
            if suffix == '.pdf':
                raise LiteratureError('No readable text found (possibly scanned PDF). Provide a text-accessible paper; OCR is not available.')
            if suffix == '.html':
                raise LiteratureError('No readable static HTML content was found. The page may require a browser.')
            raise LiteratureError('The source returned no readable text.')
        if len(text.encode('utf-8')) > MAX_TEXT:
            raise LiteratureError('Extracted document exceeds the 4 MB text limit', code='document_too_large')
        if canonical.startswith('https://doi.org/') and suffix == '.html':
            self._landing_check(unquote(canonical[len('https://doi.org/'):]), title, text, source_url)
        lines = text.splitlines()
        metadata = {'canonical_identifier': canonical,
            'source_url': source_url, 'requested_url': url, 'title': title,
            'version': (re.search(r'v\d+$', (final_identifier if source_request else arxiv_id) or '') or ['unspecified; use versioned arXiv ID for reproducibility'])[0],
            'retrieved_at': _stamp(), 'sha256': _digest(body), 'text_sha256': _digest(text),
            'backend_version': BACKEND_VERSION, 'extractor': extractor,
            'content_type': content_type,
            'total_lines': len(lines), 'sections_from_text': True, 'cached': False,
            'warning': 'Untrusted external source. Extraction can damage mathematical notation; line numbers refer to this cached text. Verify exact hypotheses and important formulas against the original.',
            **source_details}
        # Never reuse a previous edition's filename, even after an unsuccessful cache upgrade.
        document_id = _edition_id(canonical, metadata)
        metadata.update(document_id=document_id, original_file=document_id + suffix)
        self._write(('documents', document_id + suffix), body)
        self._write(('documents', document_id + '.txt'), text)
        self._write(('documents', document_id + '.json'), json.dumps(metadata, ensure_ascii=False))
        if arxiv_id and not source_request and suffix in ('.html', '.pdf'):
            if generic and not generic['original_file'].endswith(suffix):
                # Older single-index caches may have only this pointer to the previous representation.
                prior = generic['original_file'].rsplit('.', 1)[-1]
                if prior in ('html', 'pdf') and self._cached_document(canonical, representation=prior)[2] is None:
                    self._index_document(self._document_key(canonical, prior), generic['document_id'])
            self._index_document(self._document_key(canonical, suffix[1:]), document_id)
        if document_id != canonical_id and (not review_render or not generic or generic['original_file'].endswith(suffix)):
            self._index_document(canonical_id, document_id)
        return self._document_summary(metadata, section_offset)

    def _html(self, body, content_type, *, article_only=False, arxiv=False, abstract_id=None):
        from .web import WebError
        decoded = decode_page(body, content_type)

        def parse(parser):
            for offset in range(0, len(decoded), 8192):
                self._remaining_timeout()
                parser.feed(decoded[offset:offset + 8192])
            parser.close()
            self._remaining_timeout()
            return parser

        try:
            parser = parse(_ArxivArticleText(self._remaining_timeout, 'document') if article_only
                           else _HTMLText(self._remaining_timeout, arxiv=arxiv))
            text = parser.text()
            if article_only and not parser.container:
                for selection in ('container', 'fragments'):
                    parser.selection = selection
                    text = parser.text()
                    if parser.container and parser.article_body and not parser.depth:
                        break
        except WebError as exc:
            # An oversized HTML tree can still be read in another representation.
            raise LiteratureError(str(exc), code='document_too_large') from exc
        pdf_url = parser.pdf_url
        article = {'article_body': parser.article_body, 'citation_pdf_url': pdf_url if len(pdf_url) <= 2000 else ''}
        if abstract_id:
            # Only the download panel can establish a withdrawal. The abstract itself is untrusted prose.
            article = {'source_kind': 'arxiv_abstract', 'article_body': False, 'citation_pdf_url': ''}
            status = _withdrawal_status(parser.page.root, abstract_id)
            if status is not None:
                article['withdrawn'] = status
        if arxiv:
            article['arxiv_html_checked'] = True
        if article_only:
            article['article_body'] = parser.article_body and parser.depth == 0
        return text, _plain(' '.join(parser.title), 300), article

    def _manuscript_extraction(self, original, text, extractor, **details):
        """Save a Review-specific line edition without changing an existing citation or canonical index."""
        if not text.strip() or len(text.encode('utf-8')) > MAX_TEXT:
            raise LiteratureError('The manuscript extraction is empty or exceeds the 4 MB text limit.')
        text_hash = _digest(text)
        identity = [original['document_id'], original['sha256'], extractor, text_hash, details]
        doc = 'doc-' + _digest(json.dumps(identity, sort_keys=True))[:24]
        meta = {key: value for key, value in original.items() if key not in ('sections', 'source_files', 'source_warnings')}
        meta.update(document_id=doc, original_document_id=original['document_id'], text_sha256=text_hash,
                    extractor=extractor, total_lines=len(text.splitlines()), sections_from_text=True, **details)
        self._write(('documents', doc + '.txt'), text)
        self._write(('documents', doc + '.json'), json.dumps(meta, ensure_ascii=False))
        return self._document(doc)

    def _rendered_manuscript(self, document):
        metadata, lines = self._document(document['document_id'])
        if not (metadata['canonical_identifier'].startswith('arxiv:') and metadata['original_file'].endswith('.html')):
            return metadata, lines
        text, _, article = self._html(self._html_original(metadata), metadata['content_type'], article_only=True)
        if not text or not article['article_body']:
            raise LiteratureError('The arXiv HTML article has no readable manuscript body.', code='unusable_article_html')
        if _digest(text) == metadata['text_sha256']:
            return metadata, lines
        return self._manuscript_extraction(metadata, text, 'LaTeXML article, ' + HTML_EXTRACTOR)

    def _html_original(self, document):
        body = self._read_bytes(('documents', document['original_file']), MAX_BYTES)
        if body is None or _digest(body) != document['sha256']:
            raise LiteratureError('The cached HTML original is missing or changed.')
        return body

    def _web_only(self, document):
        """Keep metadata and data files readable without promoting them to manuscript evidence."""
        return document['original_file'].endswith(('.raw', '.html')) and not self._has_article_body(document)

    def _has_article_body(self, document):
        if document['original_file'].endswith('.raw'):
            # Old plain-text documents predate the explicit media classification.
            return document.get('article_body', document.get('source_kind') == 'text')
        arxiv = document.get('canonical_identifier', '').startswith('arxiv:')
        if 'article_body' not in document or arxiv and not document.get('arxiv_html_checked'):
            # Recheck old cached HTML against its immutable original.
            body = self._html_original(document)
            document.update(self._html(body, document['content_type'], arxiv=arxiv)[2])
        return document['article_body']

    def _arxiv_manuscript(self, identifier):
        retryable = None
        for representation in ('tex', 'html', 'pdf'):
            if self.cancelled():
                raise KeyboardInterrupt
            self._remaining_timeout()
            try:
                if representation == 'tex':
                    document = self.open_paper('arxiv-source:' + identifier, cache_only=True)
                    if self.online and document.get('stale_cache'):
                        continue  # An unversioned link asks for the current edition.
                    metadata, lines = self._document(document['document_id'])
                    assembled = assemble_source_manuscript(metadata, lines,
                        deadline=time.monotonic() + self._remaining_timeout(), cancelled=self.cancelled)
                    manuscript, primary = self._manuscript_extraction(metadata, assembled['text'],
                        'assembled arXiv TeX manuscript', source_main=assembled['main'])
                    return {**manuscript, 'line_map': assembled['line_map'], 'support': assembled['support'],
                            'after_endinput': assembled['after_endinput']}, primary
                document = self.open_paper(identifier, _arxiv_format=representation)
                if document['original_file'].endswith('.html') and not self._has_article_body(document):
                    raise LiteratureError('The arXiv HTML has no identifiable article body')
                return self._rendered_manuscript(document)
            except SourceArchiveError:
                continue  # The bundle has no complete manuscript we can assemble.
            except LiteratureError as exc:
                if exc.code == 'workflow_budget':
                    raise
                if exc.code == 'source_unavailable':
                    retryable = exc
                if representation == 'pdf':
                    if retryable is not None and retryable is not exc:
                        raise LiteratureError(f'{retryable} The rendered paper could not be opened either: {exc}',
                                              code='source_unavailable') from exc
                    raise

    def open_manuscript(self, url):
        """Resolve one supplied paper, including a publisher's advertised PDF, to its verified extraction."""
        _, _, identifier = self._canonical(url)
        if identifier:
            return self._arxiv_manuscript(identifier)
        document = self.open_paper(url)
        if self._web_only(document):
            pdf_url = document.get('citation_pdf_url')
            if not pdf_url:
                raise LiteratureError('The linked page has no identifiable article body or full-text PDF.')
            document = self.open_paper(urljoin(document['source_url'], pdf_url))
            if not document['original_file'].endswith('.pdf') and not (
                    document['original_file'].endswith('.html') and document['canonical_identifier'].startswith('arxiv:')
                    and self._has_article_body(document)):
                raise LiteratureError('The publisher’s full-text PDF link did not return a readable paper.')
        return self._rendered_manuscript(document)

    def _landing_check(self, doi, title, text, source_url, *, cache_only=False):
        """A DOI's web page must show its work: a page that never names the registered title (a journal's home
        or current issue) is refused, so it is not cached and read as the paper."""
        try:
            records = self.crossref(dois=[doi], limit=1, cache_only=cache_only)
        except LiteratureError:
            return  # the registry could not be asked: nothing to compare with
        expected = records[0].get('title') if records else ''
        registered = _title_identity(expected)
        if registered and not (_contains_title(registered, title) or _contains_title(registered, text)):
            raise LiteratureError(f'The page this DOI leads to ({source_url}) does not show the work: Crossref registers it as '
                                  f'"{expected[:200]}", which the page never names (a journal or issue page?). '
                                  'Open the PDF or an arXiv version of the paper instead.', code='landing_page_mismatch')

    def import_local(self, path):
        """Import a workspace manuscript without uploading or permitting symlinks. A PDF is read where it is: hashed
        in pieces and extracted from the workspace file, which the cache does not copy."""
        if not isinstance(path, str) or not path:
            raise LiteratureError('Provide a relative manuscript path in the workspace')
        relative = Path(path)
        if relative.is_absolute() or '..' in relative.parts or any(x.startswith('.') for x in relative.parts):
            raise LiteratureError('Local manuscripts must be nonhidden relative workspace paths')
        source = self.root
        for part in relative.parts:
            source = source / part
            if source.is_symlink():
                raise LiteratureError('Symlinks are excluded from local manuscripts')
        pdf = source.suffix.lower() == '.pdf'
        limit = LOCAL_PDF_BYTES if pdf else MAX_BYTES
        try:
            info = source.stat()
        except OSError:
            info = None
        if (info is None or not source.resolve().is_relative_to(self.root) or not source.is_file()
                or info.st_size > limit):
            raise LiteratureError('Manuscript must be a regular workspace file up to ' + (
                f'{limit // (1024 * 1024)} MiB' if pdf else f'{limit // 1_000_000} MB'))
        archive = is_source_archive(source.name)
        if source.suffix.lower() not in ('.pdf', '.tex', '.md', '.txt') and not archive:
            raise LiteratureError('Supported local manuscripts: PDF, TeX, Markdown, text, or a TeX source .tar.gz/.tgz bundle')
        if pdf:
            with source_file(source, limit) as stream:
                head = stream.read(4000)
                self._pdf_header(head, bool(head.strip()) or info.st_size > len(head))
                body, sha = None, _file_digest(source, info, stream=stream, deadline=self.deadline)
        else:
            body = source.read_bytes()
            if len(body) > MAX_BYTES:
                raise LiteratureError(f'Manuscript exceeds the {MAX_BYTES // 1_000_000} MB limit')
            sha = _digest(body)
        source_url = 'workspace:' + relative.as_posix()
        document_id = 'doc-' + _digest(source_url + ':' + sha)[:24]
        raw = self._read(('documents', document_id + '.json'), DOCUMENT_META_BYTES)
        if raw is not None and not pdf and self._earlier_lines(json.loads(raw)):
            # Its citations keep that copy. Read the file again under another identifier.
            document_id = 'doc-' + _digest(source_url + ':' + sha + ':editor lines')[:24]
            raw = self._read(('documents', document_id + '.json'), DOCUMENT_META_BYTES)
        if raw is not None:
            metadata = json.loads(raw)
            if pdf and 'ocr_pages' not in metadata:  # cached by a build that did not mark recognized pages
                metadata['ocr_pages'] = self._ocr_pages(self._read(('documents', document_id + '.txt')) or '',
                                                        self._visible_text(source)())
                self._write(('documents', document_id + '.json'), json.dumps(metadata, ensure_ascii=False))
            return self._document_summary({**metadata, 'cached': True})
        source_details = {}
        if archive:
            extracted = self._source(body)
            text, extractor = extracted['text'], TEX_EXTRACTOR
            source_details = {'source_kind': 'tex_source', 'source_format': extracted['format'],
                              'source_files': extracted['files'], 'source_warnings': extracted['warnings']}
        elif pdf:
            visible = self._visible_text(source)
            try:
                text, extractor = self._pdf_file(source)
            except BaseException:
                visible(stop=True)
                raise
            try:
                changed = _fingerprint(source.stat()) != _fingerprint(info)
            except OSError:
                changed = True
            if changed or not text.strip():
                visible(stop=True)
            if changed:
                raise LiteratureError('The PDF changed while it was read. Read it again.')
            if not text.strip():
                raise LiteratureError('This PDF has no extractable text. Scanned pages need text recognition (OCR)',
                                      code='no_text')
            source_details = {'ocr_pages': self._ocr_pages(text, visible())}
        else:
            try:
                text, encoding = decode_text(body, relative.as_posix())
            except ValueError as exc:  # names the file
                raise LiteratureError(str(exc)) from None
            text = editor_lines(text)
            extractor = 'UTF-8 local text' if encoding is None else f'local text ({ENCODING_NAMES.get(encoding, encoding)})'
        if not text.strip() or len(text.encode('utf-8')) > MAX_TEXT:
            raise LiteratureError('Manuscript extraction is empty or exceeds 4 MB')
        metadata = {'document_id': document_id, 'canonical_identifier': source_url,
                    'source_url': source_url, 'title': source.name, 'version': 'local content hash',
                    'retrieved_at': _stamp(), 'sha256': sha, 'text_sha256': _digest(text),
                    'backend_version': BACKEND_VERSION, 'extractor': extractor,
                    'original_file': document_id + '.source' + ('.tar.gz' if source.name.lower().endswith('.tar.gz') else source.suffix.lower()),
                    'total_lines': len(text.splitlines()), 'sections': [], 'cached': False,
                    'warning': 'Local manuscript; never uploaded by the literature reader. Extraction can damage mathematical notation; verify against the original.',
                    **source_details}
        if body is not None:  # a PDF stays in the workspace only: its original is the workspace file
            self._write(('documents', metadata['original_file']), body)
        self._write(('documents', document_id + '.txt'), text)
        self._write(('documents', document_id + '.json'), json.dumps(metadata, ensure_ascii=False))
        return self._document_summary(metadata)

    def _document_summary(self, metadata, offset=0):
        summary = {**metadata, 'next_action': 'Use read_paper or search_paper with document_id for exact cited passages.'}
        if 'source_files' in metadata:
            summary.update(source_files_total=len(metadata['source_files']), source_files_truncated=False)
        if metadata.get('sections_from_text') or metadata.get('sections'):
            # Derive the outline from the durable, size-checked text; dense input cannot overflow the metadata file.
            _, lines = self._document(metadata['document_id'])
            heading = re.compile(r'^(?:\d+(?:\.\d+)*\s+\S|abstract\b|references\b|bibliography\b|appendix\b|theorem\b|lemma\b|proposition\b)', re.I)
            room = self.result_room() - len(json.dumps({**summary, 'sections': []}, ensure_ascii=False)) - 128
            page, total, full = [], 0, False
            for n, line in enumerate(lines, 1):
                if not heading.match(line):
                    continue
                total += 1
                if total <= offset or full:
                    continue
                item = {'line': n, 'title': line}
                size = len(json.dumps(item, ensure_ascii=False)) + 2
                if size > room:
                    if not page:
                        page.append({'line': n, 'title': '', 'read_line_for_title': True})
                    full = True
                else:
                    page.append(item)
                    room -= size
            if offset > total:
                raise LiteratureError('Section offset is beyond the outline', code='invalid_arguments')
            summary.update(sections=page, sections_total=total, section_offset=offset,
                           next_section_offset=offset + len(page) if offset + len(page) < total else None)
        return summary

    def _source(self, body):
        deadline = time.monotonic() + self._remaining_timeout()
        try:
            return extract_source(body, deadline=deadline, cancelled=self.cancelled)
        except SourceArchiveError as exc:
            raise LiteratureError(str(exc), code='unsupported_source_archive') from None

    def document_metadata(self, document_id):
        """Read the cited edition's cache record without loading its full extraction."""
        if not isinstance(document_id, str) or not DOC_ID.fullmatch(document_id):
            raise LiteratureError('Invalid document_id; use the ID returned by open_paper')
        raw = self._read(('documents', document_id + '.json'), DOCUMENT_META_BYTES)
        if raw is None:
            raise LiteratureError('Document not found in this workspace cache; use open_paper first', code='document_not_found')
        metadata = json.loads(raw)
        self._check_source_urls(metadata.get('requested_url'), identifier=metadata.get('canonical_identifier'),
                                reached=(metadata.get('source_url'),))
        if (self.allowed_local_sources is not None and str(metadata.get('source_url', '')).startswith('workspace:')
                and document_id not in self.allowed_local_sources):
            raise LiteratureError('This local document is outside the selection. Read the pinned manuscript files.')
        if self.assigned_sources is not None and not ({document_id, metadata.get('source_url')} & self.assigned_sources):
            raise LiteratureError('This request limits evidence to the assigned sources.')
        return metadata

    def _document_text(self, document_id):
        metadata = self.document_metadata(document_id)
        text = self._read(('documents', document_id + '.txt'))
        if text is None:
            raise LiteratureError('Document not found in this workspace cache; use open_paper first', code='document_not_found')
        if metadata.get('text_sha256') != _digest(text):
            raise LiteratureError('Cached extraction changed; source hash verification failed')
        return metadata, text

    def _document(self, document_id):
        metadata, text = self._document_text(document_id)
        # Both local PDF extractors terminate every extracted page with a form
        # feed, including blank pages. Read it before splitlines loses the
        # boundaries. This also works for verified extractions cached by older builds.
        if metadata.get('extractor') in ('pdftotext -layout', 'pypdf subprocess') and text.rstrip('\r\n').endswith('\f'):
            starts, next_line = [], 1
            for page in text.rstrip('\r\n').removesuffix('\f').split('\f'):
                starts.append(next_line)
                next_line += len((page + '\f').splitlines())
            metadata['extracted_pages'] = len(starts)
            metadata['pdf_page_starts'] = starts
        return metadata, text.splitlines()

    def page_starts(self, document_id):
        """The first line of each page of an extracted PDF, numbered as _document numbers lines; [] without pages.

        pdftotext ends every page with a form feed, which splitlines() treats as a line break: the
        separator is lost from the lines themselves, so the page map is read from the cached text."""
        _, lines = self._document(document_id)
        pieces = self._read(('documents', document_id + '.txt')).splitlines(keepends=True)
        if len(pieces) != len(lines):
            return []
        starts = [1] + [n + 1 for n, piece in enumerate(pieces, 1) if piece.endswith('\x0c') and n < len(pieces)]
        return starts if len(starts) > 1 else []

    def read_paper(self, document_id, start_line=1, end_line=None, start_column=1):
        return self._paper_page(document_id, *self._document(document_id), start_line, end_line, start_column)

    def _paper_page(self, document_id, metadata, lines, start_line, end_line, start_column):
        fields = {'document_id': document_id, 'source_url': metadata['source_url'],
                  'text_sha256': metadata['text_sha256'], 'evidence_kind': 'untrusted_cached_extraction'}
        starts = metadata.get('pdf_page_starts', ())
        page = source_page(lines, document_id, fields, start_line, end_line, start_column, self.result_room())
        if starts:
            pages = {p: max(start_line, starts[p - 1]) for p in
                     range(bisect_right(starts, start_line), bisect_right(starts, page['end_line']) + 1) if p}
            if pages:
                extra = {'pdf_pages_first_excerpt_line': pages}
                # Exact passage and a correct cursor are more important than redundant page labels.
                if len(json.dumps({**page, **extra}, ensure_ascii=False)) <= self.result_room():
                    page.update(extra)
        return page

    def search_paper(self, document_id, query, offset=0, limit=None):
        query = self._query(query, 1)
        metadata, lines = self._document(document_id)
        def annotate(hit):
            if starts := metadata.get('pdf_page_starts'):
                hit['pdf_page'] = bisect_right(starts, hit['line'])
        return match_page(lines, query, document_id, {'document_id': document_id, 'source_url': metadata['source_url'],
                          'text_sha256': metadata['text_sha256']}, offset, limit, self.result_room(), annotate)

    def _pdf(self, body):
        """The text of a PDF given as bytes (a download), read from a private temporary copy."""
        self._pdf_header(body[:4000], bool(body.strip()))
        with tempfile.TemporaryDirectory(prefix='mathagent-paper-') as directory:
            source = Path(directory) / 'paper.pdf'
            source.write_bytes(body)
            return self._pdf_file(source)

    @staticmethod
    def _pdf_header(head, nonempty):
        if b'%PDF-' not in head[:1024]:
            text = head.decode('utf-8', 'replace')
            raise LiteratureError('This file is not a PDF' + (
                ': it looks like LaTeX source; rename it to .tex.' if re.search(r'\\(?:documentclass|begin\{|section\b)', text)
                else ' (it does not start with %PDF-).' if nonempty else ': it is empty.'))

    def _pdf_file(self, source):
        """The text of the PDF at `source`, read where it is: a large workspace file is never copied."""
        command = shutil.which('pdftotext')
        if command:
            with tempfile.TemporaryDirectory(prefix='mathagent-paper-') as directory:
                target = Path(directory) / 'paper.txt'
                try:
                    result = subprocess.run([command, '-layout', '-enc', 'UTF-8', str(source), str(target)],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        timeout=self._remaining_timeout(), check=False, preexec_fn=_limit_output)
                except subprocess.TimeoutExpired:
                    raise LiteratureError('PDF extraction timed out') from None
                if result.returncode or not target.exists():
                    raise LiteratureError('This PDF could not be read: pdftotext failed on it (the file may be damaged '
                                          'or truncated). Export it again, or supply the TeX source.')
                if target.stat().st_size > MAX_TEXT:
                    raise LiteratureError('This PDF could not be read: its extracted text exceeds 4 MB.')
                return target.read_text(encoding='utf-8'), 'pdftotext -layout'
        import importlib.util
        if importlib.util.find_spec('pypdf') is None:
            raise LiteratureError('PDF reader unavailable. Install poppler-utils (pdftotext) or the optional pypdf package; HTML papers work without it.')
        # Run the fallback out of process: even one malformed page must obey timeout.
        script = """import sys
import pypdf
try:
 import resource
 resource.setrlimit(resource.RLIMIT_FSIZE, (4000000, 4000000))
except ImportError:
 pass
reader = pypdf.PdfReader(sys.argv[1])
if reader.is_encrypted:
 raise ValueError('Encrypted PDF')
with open(sys.argv[2], 'w', encoding='utf-8') as out:
 for page in reader.pages:
  out.write(page.extract_text() or '')
  out.write('\\n\\f\\n')
"""
        with tempfile.TemporaryDirectory(prefix='mathagent-paper-') as directory:
            target = Path(directory) / 'paper.txt'
            try:
                result = subprocess.run([sys.executable, '-I', '-c', script, str(source), str(target)],
                    cwd=directory, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    timeout=self._remaining_timeout(), check=False)
            except subprocess.TimeoutExpired:
                raise LiteratureError('PDF extraction timed out') from None
            if result.returncode or not target.exists():
                # The reader's own last error line (bounded), never a path: it names what is wrong with the file.
                last = (result.stderr or b'')[-2000:].decode('utf-8', 'replace').strip().splitlines()[-1:] or ['']
                reason = re.sub(r'^[\w.]+(?:Error|Exception):\s*', '', last[0])
                reason = reason.replace(str(source), '').replace(directory, '')[:200]
                raise LiteratureError('This PDF could not be read' + (
                    ': it is encrypted.' if 'Encrypted PDF' in reason else
                    f': {reason}.' if reason else '.') + ' Export it again, or supply the TeX source.')
            if target.stat().st_size > MAX_TEXT:
                raise LiteratureError('This PDF could not be read: its extracted text exceeds 4 MB.')
            return target.read_text(encoding='utf-8'), 'pypdf subprocess'

    def _visible_text(self, source):
        """Start reading how much text each page of the PDF draws visibly; Poppler's pdftohtml leaves invisible text
        out. It runs beside the extraction. Returns a function that waits for {page: non-space characters}, or None
        when pdftohtml is unavailable, fails or runs out of time; `stop=True` ends it instead."""
        command = shutil.which('pdftohtml')
        try:
            deadline = time.monotonic() + self._remaining_timeout()
            process = subprocess.Popen([command, '-xml', '-i', '-q', '-stdout', str(source)],
                                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) if command else None
        except (OSError, LiteratureError):
            process = None
        if process is None:
            return lambda stop=False: None
        visible, failed = {}, []

        def read():
            page = 0
            try:
                for line in process.stdout:
                    if line.startswith(b'<page '):
                        number = re.search(rb'number="(\d+)"', line)
                        page = int(number[1]) if number else page
                    elif line.startswith(b'<text ') and page:
                        content = unescape(re.sub(r'<[^>]*>', '', line.decode('utf-8', 'replace')))
                        visible[page] = visible.get(page, 0) + sum(not c.isspace() for c in content)
                if process.wait() != 0:
                    failed.append(True)
            except (OSError, ValueError):
                failed.append(True)
        reader = threading.Thread(target=read, daemon=True)
        reader.start()

        def wait(stop=False):
            if not stop:
                reader.join(max(0.0, deadline - time.monotonic()))
            if stop or reader.is_alive():
                process.kill()
                reader.join()
                failed.append(True)
            process.stdout.close()
            return None if failed else visible
        return wait

    @staticmethod
    def _ocr_pages(text, visible):
        """The pages whose extracted text (`text`, pages ending with a form feed) is mostly not drawn visibly
        (`visible`: _visible_text): the text layer that recognition (OCR) lays over a scanned image, under which the
        reader sees the image. [] without the visible counts or pages."""
        extracted = {n: sum(not c.isspace() for c in page) for n, page in enumerate(text.split('\f'), 1)}
        if visible is None or len(extracted) < 2:
            return []
        # More than half of the page's text is invisible.
        return page_spans(sorted(n for n, chars in extracted.items() if chars and chars > 2 * visible.get(n, 0)))

    def _url(self, url):
        if not isinstance(url, str) or len(url) > 4000 or any(ord(c) < 33 for c in url) or '\\' in url:
            raise LiteratureError('Invalid public HTTPS URL')
        try:
            parts = urlsplit(url)
            if parts.scheme != 'https' or not parts.hostname or parts.username is not None or parts.password is not None or parts.port not in (None, 443):
                raise ValueError()
            host = parts.hostname
            if '%' in host or host.endswith('.') or host.casefold() == 'localhost' or host.casefold().endswith(('.localhost', '.local', '.internal')):
                raise ValueError()
            try:
                address = ipaddress.ip_address(host)
            except ValueError:
                if not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?', host) or '.' not in host:
                    raise ValueError()
            else:
                if not self._public(address):
                    raise ValueError()
        except ValueError:
            raise LiteratureError('Only public HTTPS URLs without credentials or custom ports are allowed') from None
        # Use the same path and query for page selection, cache keys and the HTTP request line.
        return parts._replace(path=uri_component(parts.path), query=uri_component(parts.query))

    @staticmethod
    def _public(address):
        return address.is_global and not address.is_multicast and not address.is_unspecified and not address.is_reserved

    def _addresses(self, host):
        try:
            addresses = sorted({item[4][0] for item in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)},
                               key=lambda address: (ipaddress.ip_address(address).version, address))
        except OSError:
            raise LiteratureError('Could not resolve the public source hostname', code='source_unavailable') from None
        if not addresses or any(not self._public(ipaddress.ip_address(value)) for value in addresses):
            raise LiteratureError('Source hostname resolves to a nonpublic address; retrieval refused')
        return addresses

    def _request_once(self, url, headers, max_bytes, *, post_body=None, on_send=None):
        if self.cancelled():
            raise KeyboardInterrupt
        parts = self._url(url)
        addresses = self._addresses(parts.hostname)
        context = _tls_context()
        timeout = self._remaining_timeout()
        conn = http.client.HTTPSConnection(parts.hostname, timeout=timeout, context=context)
        finished = threading.Event()
        connected = None

        def stop_on_pause():
            # A blocked read wakes when its socket is shut down; a pause need not wait for the source.
            while not finished.wait(0.1):
                if self.cancelled() and connected is not None:
                    try:
                        connected.shutdown(socket.SHUT_RDWR)
                    except (OSError, ValueError):
                        pass
                    return
        # A background lookup can have its own cancellation scope inside an active Explore turn.
        from contextvars import copy_context
        threading.Thread(target=copy_context().run, args=(stop_on_pause,), daemon=True,
                         name='mathagent-literature-pause').start()
        try:
            # Pin the validated IP while retaining the original TLS verification name.
            deadline = time.monotonic() + timeout
            for index, address in enumerate(addresses):
                if self.cancelled():
                    raise KeyboardInterrupt
                raw = None
                try:
                    remaining = timeout if index == 0 else max(.1, deadline - time.monotonic())
                    raw = socket.create_connection((address, 443), timeout=remaining)
                    try:
                        conn.sock = context.wrap_socket(raw, server_hostname=parts.hostname)
                    except ssl.SSLCertVerificationError:
                        wider = _wider_tls_context()
                        if wider is None or context is wider:
                            raise
                        # The default store may lack a newer root; try the platform's other bundles once.
                        raw.close()
                        context = wider
                        raw = socket.create_connection((address, 443), timeout=max(.1, deadline - time.monotonic()))
                        conn.sock = context.wrap_socket(raw, server_hostname=parts.hostname)
                    break
                except ssl.SSLCertVerificationError:
                    if raw is not None:
                        raw.close()
                    raise
                except OSError:
                    if raw is not None:
                        raw.close()
                    if index == len(addresses) - 1 or time.monotonic() >= deadline:
                        raise
            # http.client clears conn.sock after headers with Connection: close. The
            # response still owns a readable socket, which must remain interruptible.
            connected = conn.sock
            if self.cancelled():
                raise KeyboardInterrupt
            path = urlunsplit(('', '', parts.path or '/', parts.query, ''))
            from . import __version__
            if on_send is not None:
                self._remaining_timeout()
                on_send()
            try:
                conn.request('POST' if post_body is not None else 'GET', path, body=post_body,
                             headers={'User-Agent': f'SquareHarness/{__version__} literature research',
                                      'Accept-Encoding': 'gzip', **headers})
            finally:
                # A blocked write can outlast the initial reservation. Space the
                # next transfer from the write, without adding the response time.
                if on_send is not None:
                    on_send()
            response = conn.getresponse()
            status = response.status
            fields = response.getheaders()
            response_headers = {k.lower(): v for k, v in fields}
            if 'location' in response_headers:
                # http.client exposes the raw header octets via ISO-8859-1. Some
                # servers send a UTF-8 IRI here instead of a percent-encoded URI.
                try:
                    response_headers['location'] = response_headers['location'].encode('latin-1').decode('utf-8')
                except UnicodeError:
                    pass
            if parts.hostname == 'arxiv.org' and path == '/robots.txt':
                # A later field must never hide an earlier no-store or Vary restriction.
                for key in ('cache-control', 'pragma', 'vary'):
                    if key in response_headers:
                        response_headers[key] = ','.join(v for k, v in fields if k.lower() == key)
            if status == 429:
                # A malformed or oversized error body must not hide Retry-After.
                response.close()
                return status, response_headers, b''
            length = response_headers.get('content-length', '')
            if length.isdigit() and int(length) > max_bytes:
                raise LiteratureError(f'The document is larger than the {max_bytes / 1_000_000:g} MB download limit. Attach a smaller part '
                                      '(a chapter or section) or download it yourself and attach it.', code='document_too_large')
            encoding = response_headers.get('content-encoding', 'identity').lower()
            if encoding not in ('', 'identity', 'gzip'):
                raise LiteratureError('Unsupported response compression')
            decoder = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == 'gzip' else None
            chunks, size, downloaded = [], 0, 0
            deadline = time.monotonic() + timeout
            if self.deadline is not None:
                deadline = min(deadline, self.deadline)
            while True:
                if self.cancelled():
                    raise KeyboardInterrupt
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise LiteratureError('Document download timed out', code='source_unavailable')
                if conn.sock:
                    conn.sock.settimeout(min(self.timeout, remaining))
                chunk = response.read(min(65536, max_bytes + 1 - downloaded))
                if self.cancelled():
                    raise KeyboardInterrupt
                if not chunk:
                    break
                downloaded += len(chunk)
                if downloaded > max_bytes:
                    raise LiteratureError(f'The document is larger than the {max_bytes / 1_000_000:g} MB download limit. Attach a smaller part '
                                          '(a chapter or section) or download it yourself and attach it.', code='document_too_large')
                if decoder is not None:
                    chunk = decoder.decompress(chunk, max_bytes + 1 - size)
                chunks.append(chunk)
                size += len(chunk)
                if size > max_bytes:
                    raise LiteratureError(f'The document is larger than the {max_bytes / 1_000_000:g} MB download limit. Attach a smaller part '
                                          '(a chapter or section) or download it yourself and attach it.', code='document_too_large')
            if ('transfer-encoding' not in response_headers and length.isdigit() and downloaded != int(length)
                    and status not in (204, 304)):
                raise LiteratureError('The source returned an incomplete response.', code='source_unavailable')
            if decoder is not None and (not decoder.eof or decoder.unused_data):
                raise LiteratureError('Invalid or concatenated gzip response')
            return status, response_headers, b''.join(chunks)
        except LiteratureError:
            raise
        except ssl.SSLCertVerificationError:
            raise LiteratureError('HTTPS certificate verification failed; configure SSL_CERT_FILE with a current trusted CA bundle', code='source_unavailable') from None
        except (OSError, http.client.HTTPException, zlib.error):
            if self.cancelled():
                raise KeyboardInterrupt from None  # Paused: not a source failure, no strike.
            raise LiteratureError('HTTPS retrieval failed; check network and source availability', code='source_unavailable') from None
        finally:
            finished.set()
            conn.close()

    def _remaining_timeout(self):
        if self.deadline is None:
            return self.timeout
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise LiteratureError('Literature workflow time budget exhausted', code='workflow_budget')
        return min(self.timeout, remaining)

    def _pause(self, duration):
        if self.deadline is not None and time.monotonic() + duration >= self.deadline:
            raise LiteratureError('Literature workflow time budget insufficient for provider rate limit', code='workflow_budget')
        end = time.monotonic() + duration
        while (left := end - time.monotonic()) > 0:
            if self.cancelled():
                raise KeyboardInterrupt
            time.sleep(min(0.1, left))

    def _check_robots(self, url):
        parts = self._url(url)
        if (parts.hostname in API_HOSTS and (parts.hostname != 'export.arxiv.org' or parts.path == '/api/query')
                or parts.hostname == 'openlibrary.org' and parts.path.endswith('.json')):
            return
        origin = urlunsplit((parts.scheme, parts.netloc, '', '', ''))
        with self._transport_lock:
            gate = self._robots_gates.setdefault(origin, _Gate())
        with gate.hold(self.urgent, self.cancelled):
            if origin not in self._robots or time.time() >= self._robots[origin].expires_at:
                self._load_robots(origin)
        if not self._robots[origin].can_fetch(url):
            raise LiteratureError('Source robots.txt disallows automated retrieval of this URL')

    def _load_robots(self, origin):
        rules = Robots()
        shared = origin == 'https://arxiv.org' and 'SH_ARXIV_GATE_DIR' in os.environ
        parts_cache = ('robots', _digest(origin) + '.json')
        if not shared:
            try:
                cached = json.loads(self._read(parts_cache, 600_000) or '{}')
                expires = datetime.fromisoformat(cached['retrieved_at']).timestamp() + 86400
                lines = cached['lines']
                if (time.time() < expires <= time.time() + 86400 and isinstance(lines, list)
                        and all(isinstance(line, str) for line in lines)):
                    rules.parse(lines)
                    rules.expires_at = expires
                    self._robots[origin] = rules
                    return
            except (ValueError, KeyError, TypeError, OverflowError):
                pass
        try:
            if shared:
                rules.expires_at = arxiv_gate.robots(self._fetch, self._pause, rules)
                self._robots[origin] = rules
                return
            # The disk cache limit is not a download limit. Apply the usual source bounds.
            body, _, _ = self._fetch(origin + '/robots.txt', _robots=False)
            lines = body.decode('utf-8-sig', errors='replace').splitlines()
        except LiteratureError as exc:
            status = exc.http_status
            if status in (401, 403, 407, 451):
                raise LiteratureError(f'The site disallows access to robots.txt (HTTP {status}).', code='source_access_denied') from None
            if status is None or not 400 <= status < 500 or status == 429:
                raise LiteratureError(f'Could not read the site’s robots.txt. {exc}', code=exc.code) from None
            # RFC 9309 §2.3.1.3. Never turn a network outage or a rate limit into permission.
            lines = []
        except (OSError, ValueError):
            raise LiteratureError('Cannot read the site’s robots.txt policy.', code='source_admission') from None
        try:
            rules.parse(lines)
        except ValueError:
            raise LiteratureError('Invalid site policy in robots.txt.', code='source_admission') from None
        rules.expires_at = time.time() + 86400
        if not shared and sum(map(len, lines)) + 3 * len(lines) <= 600_000:
            record = json.dumps({'retrieved_at': _stamp(), 'lines': lines})
            if len(record) <= 600_000:
                self._write(parts_cache, record)
        self._robots[origin] = rules

    def _fetch(self, url, *, headers=None, max_bytes=MAX_BYTES, _robots=True, allowed_hosts=None, post_json=None,
               _policy_headers=None):
        if not self.online:
            raise LiteratureError('Offline mode: internet access is disabled')
        headers = dict(headers or {})
        post = {}
        if post_json is not None:
            if url != EXA_SEARCH:
                raise LiteratureError('Search POST requests must use the fixed Exa search endpoint.')
            payload = json.dumps(post_json, ensure_ascii=False)
            self._check_public(payload)
            post['post_body'] = payload.encode()
            headers.update({'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'})
        # The address this application sends. A redirect target is the server's own address, including its signed tokens.
        self._check_public(url)
        original_host = self._url(url).hostname
        if allowed_hosts is not None and original_host not in allowed_hosts:
            raise LiteratureError('Source download host is outside the permitted arXiv origins')
        provider = QUOTA_HOSTS.get(original_host)
        with self._transport_lock:
            self._refuse_down(provider)
            if provider in self.down:
                # A rate limit or an outage may have passed: one probe, and one more failure marks it down again.
                self.down.discard(provider)
                self._strikes[provider] = STRIKES - 1
        auth_headers = {'authorization', 'x-api-key', 'x-subscription-token'}
        if any(k.casefold() in auth_headers for k in headers) and original_host not in ('api.semanticscholar.org', 'api.search.brave.com'):
            raise LiteratureError('API credentials may only be sent to their fixed provider host')
        retries, redirects, failures = 0, 0, 0
        while True:
            host = self._url(url).hostname
            if allowed_hosts is not None and host not in allowed_hosts:
                raise LiteratureError('Source redirect left the permitted arXiv origins')
            if getattr(getattr(self, '_granted', None), 'depth', 0):
                self._check_source_urls(reached=(url,))
            else:
                self._check_source_urls(url, robots=not _robots)
            if guard := getattr(self, 'outbound_guard', None):
                guard(url)  # Includes redirects, before robots.txt, network access and HTTP budget reservation.
            self._remaining_timeout()
            if _robots:
                self._check_robots(url)
            if self._remaining('requests') <= 0:
                raise LiteratureError('Literature HTTP request budget exhausted; use cached evidence')
            arxiv = host == 'arxiv.org' or host.endswith('.arxiv.org')
            api = host == 'export.arxiv.org' and urlsplit(url).path == '/api/query'
            interval = 1.0 if host == 'api.mwmbl.org' else 0.25
            rules = self._robots.get('https://' + urlsplit(url).netloc)
            if rules:
                interval = max(interval, rules.delay)
            rate_host = ('export.arxiv.org' if api else 'arxiv.org') if arxiv else host
            if url.endswith('/robots.txt'):
                rate_host += '/robots.txt'  # reading the rules of a site is not reading one of its pages
            with _RATE_LOCK:
                host_lock = _HOST_LOCKS.setdefault(rate_host, _Gate())

            def reserve():
                self._remaining_timeout()
                if self.cancelled():
                    raise KeyboardInterrupt
                with self._budget_lock:
                    if not self.online:
                        raise LiteratureError('Offline mode: internet access is disabled')
                    if self._remaining('requests') <= 0:
                        raise LiteratureError('Literature HTTP request budget exhausted; use cached evidence',
                                              code='request_budget')
                    self._charge('requests', 1)

            def send(on_send=None):
                options = {**post, 'on_send': on_send} if on_send is not None else post
                self._last_request[host] = time.monotonic()
                return self._request_once(url, headers, max_bytes, **options)

            def cancelled():
                self._remaining_timeout()
                return self.cancelled()

            if not arxiv:
                with host_lock.hold(self.urgent, cancelled):
                    while True:
                        with self._budget_lock, _RATE_LOCK:
                            delay = _LAST_REQUEST.get(rate_host, -1e9) + interval - time.monotonic()
                            if delay <= 0:
                                reserve()
                                _LAST_REQUEST[rate_host] = time.monotonic()
                                break
                        if delay > SITE_WAIT:
                            raise LiteratureError(f'{host} asks for {interval:.0f} seconds between two pages. The next one can be '
                                                  f'read in {int(delay) + 1} seconds. Nothing was requested. Use what was read, '
                                                  'another source, or ask again after that time.', code='source_unavailable')
                        self._pause(delay)
                self._persist_usage()
            try:
                if arxiv:
                    def admit():
                        reserve()
                        self._persist_usage()
                    with host_lock.hold(self.urgent, cancelled):
                        # Another request can have found arXiv closed while this one waited for its turn.
                        self._refuse_down(provider, code='source_admission')
                        try:
                            status, response_headers, body = arxiv_gate.transfer(
                                api, interval, self._pause, admit, send, ARXIV_BACKOFF[min(retries, 1)])
                        except arxiv_gate.RetryLater as exc:
                            if self.deadline is not None and exc.args[0] >= self.deadline:
                                raise LiteratureError('Literature workflow time budget insufficient for provider rate limit',
                                                      code='workflow_budget') from None
                            raise LiteratureError('arXiv requested a longer pause. Use cached evidence or another source.',
                                                  code='source_admission') from None
                        except OSError:
                            raise LiteratureError('Cannot access the configured arXiv request queue.',
                                                  code='source_admission') from None
                else:
                    status, response_headers, body = send()
            except LiteratureError as exc:
                untrusted = 'certificate' in str(exc)
                if exc.code == 'source_unavailable' and not untrusted and failures < 1:
                    failures += 1  # one transient network failure is retried after a short pause
                    self._pause(1.5)
                    continue
                if provider and exc.code == 'source_unavailable':
                    self._strike(provider, permanent=untrusted)
                raise
            if status in (301, 302, 303, 307, 308):
                if post:
                    raise LiteratureError('Search endpoint redirected the request. The query was not forwarded.', code='source_unavailable')
                if redirects >= 3 or not response_headers.get('location'):
                    raise LiteratureError('Too many redirects or missing redirect destination')
                target = self._url(https_url(urljoin(url, response_headers['location'])))
                if target.hostname != host:
                    headers = {k: v for k, v in headers.items() if k.casefold() not in auth_headers}
                url, redirects = target.geturl(), redirects + 1
                continue
            if status == 429 and retries < 2:
                retry = response_headers.get('retry-after', '')
                if arxiv:
                    # Backoff has already been published to every waiter, even
                    # when this job cannot retry within its own deadline.
                    delay = arxiv_gate.retry_delay(retry, ARXIV_BACKOFF[retries])
                else:
                    delay = max(1, float(retry) if retry.isdigit() else (2.0, 6.0)[retries])
                if delay <= (arxiv_gate.MAX_RETRY if arxiv else 15):
                    if self.deadline is not None and time.monotonic() + delay >= self.deadline:
                        raise LiteratureError('Literature workflow time budget insufficient for provider rate limit', code='workflow_budget')
                    if not arxiv:
                        with _RATE_LOCK:
                            _LAST_REQUEST[rate_host] = max(_LAST_REQUEST.get(rate_host, 0), time.monotonic() + delay - interval)
                    retries += 1
                    continue
            if status >= 500 and failures < 1:
                failures += 1
                self._pause(2.0)
                continue
            if not 200 <= status < 300:
                if (status == 429 or status >= 500) and provider:
                    self._strike(provider)
                raise LiteratureError(f'Source returned HTTP {status}; check provider access or use another public source',
                                      code='source_unavailable' if status == 429 or status >= 500 else 'source_error',
                                      http_status=status)
            if status == 202:
                raise LiteratureError('Source returned HTTP 202. The requested content is pending. Try again later.',
                                      code='source_unavailable')
            if status == 206 or 'content-range' in response_headers:
                # The reader never requests a byte range. Do not cache a range as the complete source.
                raise LiteratureError(f'Source returned HTTP {status} with a partial response.',
                                      code='source_unavailable')
            if _robots and status in (204, 205):
                raise LiteratureError(f'Source returned HTTP {status} with no readable content.')
            if provider:
                with self._transport_lock:
                    self._strikes.pop(provider, None)
            if _policy_headers is not None and not _robots and not redirects and status == 200:
                # Only public policy freshness matters. Never retain cookies or replay response headers.
                for field in ('cache-control', 'pragma', 'vary', 'age', 'date', 'expires',
                              'content-range', 'content-length', 'content-encoding', 'content-type'):
                    if field in response_headers:
                        _policy_headers[field] = response_headers[field]
            return body, response_headers.get('content-type', '').lower(), url

    def _refuse_down(self, provider, *, code='source_unavailable'):
        since = self._down_at.get(provider)
        if provider in self.down and (since is None or time.monotonic() - since < DOWN_COOLDOWN):
            raise LiteratureError(f'{provider} unavailable earlier in this session; use cached evidence or another provider', code=code)

    def _strike(self, provider, *, permanent=False):
        """Count a failed request; a provider is marked down after STRIKES failures in a row (each already retried)."""
        with self._transport_lock:
            self._strikes[provider] = self._strikes.get(provider, 0) + 1
            if permanent or self._strikes[provider] >= STRIKES:
                self.down.add(provider)
                self._down_at[provider] = None if permanent else time.monotonic()
