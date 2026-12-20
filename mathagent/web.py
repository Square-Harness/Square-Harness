# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Read-only web pages and paginated bibliography evidence.

Retrieval, public-address validation, offline permission and budgets belong to
the existing LiteratureTools instance. Web extractions have their own immutable
identifiers and line hashes; opening a page never edits paper evidence.
"""
import copy
from bisect import bisect_right
from html.parser import HTMLParser
import json
import re
import textwrap
import unicodedata
from urllib.parse import urljoin, urlsplit

from .html_math import SCRIPTS, is_tex_script, math_text, supplied_tex, suppress_preview
from .literature import (LiteratureError, MAX_BYTES, MAX_TEXT, _digest, _schema, arxiv_abstract_id,
                         decode_page, https_url, match_page, source_page)
from .worker_errors import WorkerInputError


VERSION = 'web-v8'
DATA_KINDS = ('json', 'csv', 'tsv', 'text')
INPUT_KINDS = (*DATA_KINDS, 'html')
PAGE_ID = re.compile(r'page-[0-9a-f]{24}')
META_BYTES = 12_000_000
WEB_NAMES = frozenset({'open_url', 'read_page', 'search_page', 'read_references', 'search_web'})
_VOID = frozenset({'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'})
_BLOCK = frozenset({'p', 'div', 'section', 'article', 'main', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre',
                    'dl', 'dt', 'dd', 'details', 'summary'})
_HIDDEN = frozenset({'head', 'title', 'script', 'style', 'noscript', 'svg', 'template'})
# LaTeXML uses span elements for a tabular inside a box. Keep the actual tag for matching end tags.
_TABULAR = {'ltx_tabular': 'table', 'ltx_thead': 'thead', 'ltx_tbody': 'tbody', 'ltx_tfoot': 'tfoot',
            'ltx_tr': 'tr', 'ltx_th': 'th', 'ltx_td': 'td'}
_CELLS = frozenset({'td', 'th'})
# Page structure that a layout table's cell can hold. A row with any of it is read cell by cell as blocks.
_STRUCTURE = frozenset({'section', 'article', 'main', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'table',
                        'dl', 'dt', 'dd', 'details', 'summary'})
_GROUPS = frozenset({'thead', 'tbody', 'tfoot'})
# Containers a page can hide until the reader opens them: a pop-up, a tab, a collapsed section or table row.
# A hidden piece of a sentence (an accessible copy of a formula drawn beside it) is never shown in that sentence.
_REVEALABLE = (_BLOCK | _STRUCTURE | _GROUPS | {'ul', 'ol', 'figure'}) - {'br'}
_LINE = 180  # Width of a wrapped text line.
# The HTML table model's bounds for a cell's span; browsers clamp to the same values. A row is at most as wide
# as one cell can be: wider spans hold no text and only cost time.
_SPAN_LIMITS = {'colspan': 1000, 'rowspan': 65534}
_SPAN = re.compile(r'[ \t\n\f\r]*\+?([0-9]+)')
_HIDDEN_CLASSES = frozenset({'mw-editsection', 'mw-cite-backlink', 'navbox', 'vertical-navbox',
                            'toc', 'catlinks', 'sidebar', 'sistersitebox'})
_REFERENCE_SECTIONS = frozenset({'references', 'reference', 'bibliography', 'further reading',
    'works cited', 'sources', 'citations', 'notes and references', 'references and notes',
    'references and further reading', 'referencias', 'bibliographie', 'references bibliographiques',
    'notes et references', 'lectures complementaires'})
_REFERENCE_CLASSES = frozenset({'references', 'reflist', 'mw-references-wrap', 'refbegin', 'ref-list', 'bibliography',
                                'ltx_bibliography', 'ltx_biblist'})


class WebError(WorkerInputError):
    def __init__(self, message, *, code='web_error', retryable=False, details=None):
        super().__init__(message, code=code, details=details, scope='web')
        self.retryable = retryable

    def as_dict(self):
        value = super().as_dict()
        value['retryable'] = self.retryable or self.code == 'invalid_arguments'
        return value


def _safe_error(exc):
    if isinstance(exc, WorkerInputError):
        return exc.as_dict()
    message = str(exc) if isinstance(exc, LiteratureError) else 'Web reading failed; check source availability and arguments.'
    lower = message.lower()
    code, retryable = 'web_unavailable', False
    if isinstance(exc, LiteratureError) and exc.code == 'source_unavailable':
        code, retryable = 'retrieval_failed', True
    elif isinstance(exc, LiteratureError) and exc.code == 'invalid_arguments':
        code, retryable = 'invalid_arguments', True
    elif isinstance(exc, LiteratureError) and exc.code in ('unsupported_source_archive', 'source_access_denied', 'document_too_large'):
        code = exc.code
    elif isinstance(exc, LiteratureError) and exc.code in ('workflow_budget', 'request_budget'):
        code = 'web_budget_exhausted'
    elif 'offline' in lower:
        code = 'offline_uncached'
    elif 'robots.txt' in lower:
        code = 'source_access_denied'
    elif 'brave_search_api_key' in lower:
        code = 'missing_search_provider'
    elif 'unsupported' in lower or 'no readable' in lower or 'extraction' in lower:
        code = 'unsupported_document'
    elif 'url' in lower or 'nonpublic' in lower or 'hostname resolves' in lower:
        code = 'invalid_url'
    elif 'timed out' in lower or 'timeout' in lower:
        code, retryable = 'retrieval_timeout', True
    elif '429' in lower or 'rate limit' in lower:
        code, retryable = 'rate_limited', True
    elif 'http 404' in lower or 'http 410' in lower:
        code = 'source_not_found'
    elif 'http 401' in lower or 'http 403' in lower:
        code = 'source_access_denied'
    elif 'budget' in lower:
        code = 'web_budget_exhausted'
    elif 'could not resolve' in lower or 'https retrieval failed' in lower:
        code, retryable = 'retrieval_failed', True
    return {'code': code, 'message': message, 'retryable': retryable, 'scope': 'web', 'details': {}}


def _label(value):
    return ' '.join(value.split())


def _section_label(value):
    value = unicodedata.normalize('NFKD', value)
    value = ''.join(c for c in value if not unicodedata.combining(c)).casefold()
    value = re.sub(r'^\s*\d+(?:\.\d+)*\s*', '', value.replace('_', ' ').replace('-', ' '))
    return _label(value).strip(' .:')


def _table_shape(table):
    """How to read a table: (holds data, its width in cells, has header markup).

    A data table is read one row per line with tab-separated cells; a layout table lays out a page. After Mozilla
    Readability's data-table test, counting only the table's own rows and cells, not those of a nested table: a
    presentation role, a summary, a caption or header structure decides; then a nested table or a single row or
    column means layout; otherwise the size decides. A layout row whose cells hold page structure is read cell
    by cell as blocks, and each nested table is judged on its own. The width is the largest number of cells in a row.
    """
    if table.attrs.get('role', '').strip().lower() in ('presentation', 'none'):
        return False, 0, False
    own, nested, stack = [], False, list(table.children)
    while stack:
        node = stack.pop()
        if not isinstance(node, _Node):
            continue
        table.check()
        if node.hidden():
            if node.blank_cell:
                own.append(node)
            continue
        if node.tag == 'table':
            nested = True
            continue
        own.append(node)
        stack.extend(node.children)
    rows = [n for n in own if n.tag == 'tr']
    cells = [[c for c in r.children if isinstance(c, _Node) and c.tag in _CELLS and (c.blank_cell or not c.hidden())]
             for r in rows]
    width = max(map(len, cells), default=0)
    if table.attrs.get('summary', '').strip() or any(
            n.tag in ('col', 'colgroup', 'thead', 'tfoot', 'th') or (n.tag == 'caption' and n.text()) for n in own):
        return True, width, True
    if nested:
        return False, width, False
    # Even small inline grids need placement when a span changes the
    # position of the next cell. A blank spanning cell still occupies space.
    if any(_span(c, 'rowspan') > 1 or _span(c, 'colspan') > 1 for row in cells for c in row) and all(
            _inline_row(row) for row in rows):
        return True, width, False
    columns = max((sum(_span(c, 'colspan') for c in row) for row in cells), default=0)
    if len(rows) <= 1 or columns <= 1:
        return False, width, False
    return len(rows) >= 10 or columns > 4 or len(rows) * columns > 10, width, False


def _row_groups(table):
    """Each own row of a table, by id: (its row group's number, its index in the group, the group's size).

    Rows inside a thead, tbody or tfoot form that group. Other rows, bare or inside another element (which an
    HTML parser moves out of the table or closes before them), form an implied tbody. It ends at a caption, col,
    colgroup or row group element, even a hidden one: the boundaries at which extraction ends row spans.
    """
    groups, implied = [], None
    stack = [(child, None) for child in reversed(table.children)]  # (node, the rows of its explicit group)
    while stack:
        node, group = stack.pop()
        if not isinstance(node, _Node) or node.tag == 'table':
            continue
        table.check()
        if group is None and node.tag in ('caption', 'col', 'colgroup', *_GROUPS):
            implied = None
            if node.tag in _GROUPS and not node.hidden():
                groups.append([])
                stack.extend((child, groups[-1]) for child in reversed(node.children))
            continue
        if node.hidden():
            continue
        if node.tag == 'tr':
            if group is None and implied is None:
                implied = []
                groups.append(implied)
            (implied if group is None else group).append(node)
            continue
        stack.extend((child, group) for child in reversed(node.children))
    return {id(row): (number, index, len(rows)) for number, rows in enumerate(groups) for index, row in enumerate(rows)}


def _inline_row(row):
    """A row of a layout table that still reads as one line of cells.

    Page structure in a cell (a heading, a list item, a nested table) splits the row into blocks. So do paragraphs
    and line breaks around more text than fits on a line, as in a comment thread; around less, as in a small table
    of short cells, they only separate words. A row of inline content, such as an equation, stays one line.
    """
    stack, blocks, chars = list(row.children), False, 0
    while stack:
        node = stack.pop()
        if not isinstance(node, _Node):
            chars += len(_label(node))
        elif not node.hidden():
            row.check()
            if node.tag in _STRUCTURE:
                return False
            blocks = blocks or node.tag in _BLOCK
            alternative = node.alternative()
            if alternative is not None:
                chars += len(alternative)  # Read as its text alternative, as extraction renders it.
            else:
                stack.extend(node.children)
        if blocks and chars > _LINE:
            return False
    return True


def _span(cell, name):
    """A cell's span under the HTML rules for non-negative integers. A row span of 0 runs to the end of its row group."""
    match = _SPAN.match(cell.attrs.get(name, '')) if cell is not None else None
    digits = (match.group(1).lstrip('0') or '0') if match else '1'
    value = int(digits) if len(digits) <= 6 else _SPAN_LIMITS[name]
    if not value:
        value = _SPAN_LIMITS[name] if name == 'rowspan' and match else 1
    return min(value, _SPAN_LIMITS[name])


def _table_row(texts, cells, table, charge):
    """Place a row's cells by the HTML table model: a column span leaves empty cells, a row span continues below.

    `table['carried']` maps a column to (text, rows left) for cells spanning down from earlier rows of the same row
    group. Their text is repeated in each row if it fits on one line (longer text is prose and stays in its own
    row). In a table without header markup, a cell spanning its whole row group labels it, as a number labels a
    multi-line equation, and is shown once; with headers it is a value of each row. The empty columns at the end
    of the row are dropped, except those a cell of the row spans within the table's width; an empty cell of the
    row is kept. `charge` counts the columns placed, so that span attributes cost no more than the text they could
    produce.
    """
    carried, out, kept = table['carried'], [], 0
    _, index, size = table['row']

    def advance(column):
        text, left = carried[column]
        if left > 1:
            carried[column] = (text, left - 1)
        else:
            del carried[column]
        return text

    def take_carried():
        nonlocal kept
        while len(out) in carried:
            value = advance(len(out))
            out.append(value or '')
            if value != '':  # None marks a reserved blank cell, even at the end of the row.
                kept = len(out)

    limit = _SPAN_LIMITS['colspan']
    for text, cell in zip(texts, cells):
        take_carried()
        start, rows = len(out), _span(cell, 'rowspan')
        columns = max(1, min(_span(cell, 'colspan'), limit - start))
        charge(columns)
        for column in range(start + 1, start + columns):
            if column in carried:  # Overlapping spans are a table error; the earlier span still ends on time.
                advance(column)
        out.extend([text] + [''] * (columns - 1))
        blank = cell is not None and cell.blank_cell
        kept = start + columns if blank else max(start + 1, min(start + columns, table['width']))
        if rows > 1:
            repeat = len(text) <= _LINE and not (index == 0 and rows >= size and not table['headed'])
            for column in range(start, start + columns):
                value = text if column == start and repeat else ''
                carried[column] = (None if blank else value, rows - 1)
    charge(len(carried))
    for column in sorted(c for c in carried if c >= len(out)):
        if column >= len(out) and column in carried:
            charge(column - len(out))
            out.extend([''] * (column - len(out)))  # Empty slots before a later spanning cell.
            take_carried()
    return out[:kept]


def _visibility(attrs):
    """Distinguish a missing box from suppressed text in a box that still occupies space."""
    if 'hidden' in attrs:
        return 'removed'
    aria_hidden = attrs.get('aria-hidden', '').strip().lower() == 'true'
    if 'style' not in attrs:
        return 'hidden' if aria_hidden else 'visible'
    declarations = {}
    for declaration in attrs['style'].lower().split(';'):
        name, _, value = declaration.partition(':')
        name = name.strip()
        if name in ('display', 'visibility', 'content-visibility'):
            value, _, priority = value.partition('!')
            important = priority.strip() == 'important'
            if important or name not in declarations or not declarations[name][1]:
                declarations[name] = (value.strip(), important)
    if 'display' in declarations and declarations['display'][0] == 'none':
        return 'removed'
    if aria_hidden or any(name != 'display' and value in ('hidden', 'collapse')
                          for name, (value, _) in declarations.items()):
        return 'hidden'
    return 'visible'


class _Node:
    def __init__(self, tag, attrs=None, parent=None, check=lambda: None):
        self.tag, self.attrs, self.parent = tag, {key: value or '' for key, value in (attrs or ())}, parent
        self.check = parent.check if parent is not None else check
        self.source_tag = tag
        if tag == 'span':
            classes = self.classes
            self.tag = next((name for token, name in _TABULAR.items() if token in classes), tag)
        visibility = _visibility(self.attrs)
        # Read a region the page hides until it is opened and report its lines. A hidden cell stays out:
        # a browser lays out the row without it.
        self.concealed = visibility == 'removed' and self.tag in _REVEALABLE
        self.invisible = visibility != 'visible' and not self.concealed
        self.blank_cell = visibility == 'hidden' and self.tag in _CELLS
        self._menu = tag == 'nav' or bool(self.classes & _HIDDEN_CLASSES)
        self.children = []
        self.start, self.end = 0, 0
        self.anchor_start, self.anchor_end = 0, 0
        self.reference_section = None

    @property
    def classes(self):
        return set(self.attrs.get('class', '').split())

    def ancestors(self):
        current = self.parent
        while current is not None:
            self.check()
            yield current
            current = current.parent

    def walk(self, *, navigation=False, shown=False):
        self.check()
        if self.hidden(navigation=navigation, shown=shown):
            return
        yield self
        for child in self.children:
            if isinstance(child, _Node):
                yield from child.walk(navigation=navigation, shown=shown)

    def hidden(self, *, navigation=False, shown=False):
        """`shown` also hides regions the page shows only when opened: they never select or classify a page."""
        return (self.invisible or shown and self.concealed or self.tag in _HIDDEN and not is_tex_script(self)
                or not navigation and self._menu)

    def bibliography(self):
        return ('doc-bibliography' in self.attrs.get('role', '').split()
                or bool(self.classes & _REFERENCE_CLASSES)
                or 'id' in self.attrs and _section_label(self.attrs['id']) in _REFERENCE_SECTIONS)

    def alternative(self):
        return self.attrs.get('alt', '') if self.tag == 'img' else math_text(self)

    def text(self, *, report_gaps=True, shown=False):
        # Keep whitespace across inline markup until the entire label is built.
        # Styling inside a word or identifier must not create another token.
        pieces = []

        def collect(node):
            node.check()
            if node.hidden(shown=shown):
                return
            alternative = (node.alternative() if report_gaps or node.tag == 'img'
                           else math_text(node, unreadable=''))
            if alternative is not None:
                pieces.extend((' ', alternative, ' '))
                return
            block = node.tag in _BLOCK or node.tag in _CELLS
            if block:
                pieces.append(' ')
            if node.tag in SCRIPTS:
                marker = len(pieces)
                pieces.append(SCRIPTS[node.tag])
            for child in node.children:
                if isinstance(child, _Node):
                    collect(child)
                else:
                    pieces.append(child)
            if node.tag in SCRIPTS:
                if any(piece.strip() for piece in pieces[marker + 1:]):
                    pieces.append('}')
                else:
                    del pieces[marker:]
            if block:
                pieces.append(' ')

        collect(self)
        return _label(''.join(pieces))


class _HTMLPage(HTMLParser):
    """Small structural reader, with no script execution or automatic crawling."""
    def __init__(self, check=lambda: None):
        super().__init__(convert_charrefs=True)
        self.check = check
        self.root = _Node('document', check=check)
        self.stack = [self.root]
        self.nodes = 1
        self.math_skip = 0

    def handle_starttag(self, tag, attrs):
        self.check()
        if self.math_skip:
            self.math_skip += tag not in _VOID
            return
        # HTML permits omitting </head> before body content.
        if self.stack[-1].tag == 'head' and tag not in (
                'base', 'link', 'meta', 'title', 'style', 'script', 'noscript', 'template'):
            self.stack.pop()
        if tag in ('caption', 'col', 'colgroup', *_GROUPS):
            # As in an HTML parser, a table section closes what is still open in its table: sections, rows and
            # cells whose end tags are optional. A col stays in an open colgroup; template contents stay inert.
            boundary = ('table', 'template', 'colgroup') if tag == 'col' else ('table', 'template')
            for index in range(len(self.stack) - 1, 0, -1):
                if self.stack[index].tag in boundary:
                    del self.stack[index + 1:]
                    break
        implied = {'p': {'p'}, 'li': {'li'}, 'dt': {'dt', 'dd'}, 'dd': {'dt', 'dd'},
                   'tr': {'tr', 'caption', 'colgroup'}, 'td': {'td', 'th', 'caption', 'colgroup'},
                   'th': {'td', 'th', 'caption', 'colgroup'}, 'option': {'option'}}
        stops = {'li': {'ul', 'ol'}, 'dt': {'dl'}, 'dd': {'dl'},
                 'tr': {'table'}, 'td': {'tr', 'table'}, 'th': {'tr', 'table'}}
        for index in range(len(self.stack) - 1, 0, -1):
            ancestor = self.stack[index].tag
            if ancestor in implied.get(tag, set()):
                del self.stack[index:]
                break
            if ancestor in stops.get(tag, set()):
                break
        if self.nodes >= 100000 or len(self.stack) >= 128:
            raise WebError('HTML structure exceeds the bounded reader limits.', code='unsupported_document')
        if tag in ('td', 'th') and next((n.tag for n in reversed(self.stack) if n.tag in ('tr', 'table', *_GROUPS)),
                                        None) not in (None, 'tr'):
            # A cell outside a row starts one, as in an HTML parser.
            row = _Node('tr', (), self.stack[-1])
            self.stack[-1].children.append(row)
            self.stack.append(row)
            self.nodes += 1
        node = _Node(tag, attrs, self.stack[-1])
        self.stack[-1].children.append(node)
        self.nodes += 1
        if tag not in _VOID:
            self.stack.append(node)
        if tag == 'math' and supplied_tex(node.attrs):
            # The readable TeX alternative replaces its entire MathML tree.
            # Counting every hidden MathML node rejected otherwise bounded papers.
            self.math_skip = 1

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in _VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        self.check()
        if self.math_skip:
            self.math_skip -= 1
            if self.math_skip:
                return
            tag = 'math'
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].source_tag == tag:
                if tag == 'script':
                    suppress_preview(self.stack[index])
                del self.stack[index:]
                return
            if self.stack[index].tag == 'table' and tag in ('caption', 'colgroup', *_GROUPS):
                return  # As in an HTML parser, a section end tag never closes an enclosing table's section.

    def handle_data(self, data):
        self.check()
        if self.math_skip:
            return
        if self.stack[-1].tag == 'head' and data.strip():
            self.stack.pop()
        children = self.stack[-1].children
        if children and isinstance(children[-1], str):
            children[-1] += data
        else:
            children.append(data)

    def content_root(self):
        nodes = list(self.root.walk(shown=True))
        # Event programmes and news indexes often contain one <article> per item.
        # In that case the whole main region (or body) is the readable source.
        articles = [n for n in nodes if n.tag == 'article']
        # A MediaWiki page can render status badges (such as page protection) with the same class
        # before the article; the article's own output sits in #mw-content-text.
        for predicate in (lambda n: 'mw-parser-output' in n.classes
                          and any(a.attrs.get('id') == 'mw-content-text' for a in n.ancestors()),
                          lambda n: 'mw-parser-output' in n.classes,
                          lambda n: n.tag == 'main', lambda n: len(articles) == 1 and n is articles[0],
                          lambda n: n.attrs.get('id') == 'mw-content-text', lambda n: n.tag == 'body'):
            node = next((n for n in nodes if predicate(n)), None)
            if node is not None:
                return node
        return self.root

    def render_lines(self, root):
        """One renderer for the paper's selected article and the web reader's main region."""
        lines, buffer, anchor_segments, active_anchors = [], [], [], []
        tables = []  # Open tables, innermost last, each with its shape, the row spans carried down and its row group.
        spans = []  # [first line, last line, rows] of each data table read one row per line, in page order.
        hidden = []  # [first line, last line] of each outermost region the page hides until it is opened.
        buffered_chars = emitted = placed = written = 0
        hiding = hidden_in_pre = False

        def emit(new):
            nonlocal emitted
            # Stop as soon as the text passes the limit checked below, before a large page is built in memory.
            emitted += sum(len(line) + 1 for line in new)
            if emitted > MAX_TEXT:
                raise WebError('Extracted page exceeds the 4 MB text limit.', code='unsupported_document')
            lines.extend(new)

        def charge(columns):
            nonlocal placed
            # The columns that data rows place, empty ones included: span attributes may cost no more than the text.
            self.check()
            placed += columns
            if placed > MAX_TEXT:
                raise WebError('The page\'s tables exceed the 4 MB text limit.', code='unsupported_document')

        def append(value):
            nonlocal buffered_chars, written
            self.check()
            buffer.append(value)
            if value:
                anchor_segments.extend((anchor, buffered_chars, buffered_chars + len(value)) for anchor in active_anchors)
            buffered_chars += len(value)
            written += bool(value.strip())

        def flush(cells=None, table=None, *, pre=False):
            nonlocal buffered_chars
            self.check()
            if cells is not None:
                # Keep a row on one line, including empty columns and links spanning an entire cell. Text before the
                # first cell belongs to it. Spans are placed in a data table (`table`), where a row of spans alone
                # still takes its place.
                if cells:
                    bounds = [i for i, _ in cells]
                    texts = [_label(''.join(buffer[i:j])) for i, j in zip([0, *bounds[1:]], [*bounds[1:], len(buffer)])]
                    nodes = [cell for _, cell in cells]
                else:
                    stray = _label(''.join(buffer))
                    texts, nodes = ([stray], [None]) if stray else ([], [])
                text = '\t'.join(texts if table is None else _table_row(texts, nodes, table, charge))
                if text.strip():
                    emit([text])
                    if table is not None:
                        first, _, rows = table['lines'] or (len(lines), 0, 0)
                        table['lines'] = (first, len(lines), rows + 1)
                    for anchor, _, _ in anchor_segments:
                        anchor.anchor_start = anchor.anchor_start or len(lines)
                        anchor.anchor_end = len(lines)
                buffer.clear()
                anchor_segments.clear()
                buffered_chars = 0
                return
            raw = ''.join(buffer)
            buffer.clear()
            if pre:
                # The initial line break immediately after <pre> is not part of the block.
                if len(raw) > MAX_TEXT:
                    raise WebError('Extracted page exceeds the 4 MB text limit.', code='unsupported_document')
                skip = int(raw.startswith(('\n', '\r')))
                if anchor_segments:
                    ends, offset = [], 0
                    for part in raw.splitlines(keepends=True):
                        self.check()
                        offset += len(part)
                        ends.append(offset)
                    base = len(lines) + 1 - skip
                    for anchor, first, after in anchor_segments:
                        segment = raw[first:after]
                        if not segment.strip():
                            continue
                        first = after - len(segment.lstrip())
                        last = after - len(segment) + len(segment.rstrip()) - 1
                        anchor.anchor_start = anchor.anchor_start or base + bisect_right(ends, first)
                        anchor.anchor_end = base + bisect_right(ends, last)
                emit(raw.splitlines()[skip:])
                anchor_segments.clear()
                buffered_chars = 0
                return
            text = _label(raw)
            if text:
                wrapped = textwrap.wrap(text, width=_LINE, break_long_words=False, break_on_hyphens=False) or [text]
                if not anchor_segments:
                    emit(wrapped)
                    buffered_chars = 0
                    return
                # Map visible anchor characters through whitespace normalization
                # and wrapping. A pending buffer is not yet a rendered line.
                words, normalized_starts, offset = list(re.finditer(r'\S+', raw)), [], 0
                for word in words:
                    normalized_starts.append(offset)
                    offset += len(word.group()) + 1
                word_ends = [word.end() for word in words]
                word_starts = [word.start() for word in words]
                line_starts, line_ends, cursor = [], [], 0
                for line in wrapped:
                    cursor = text.find(line, cursor)
                    line_starts.append(cursor)
                    line_ends.append(cursor + len(line))
                    cursor += len(line)
                base = len(lines) + 1
                for anchor, first, after in anchor_segments:
                    start_word = bisect_right(word_ends, first)
                    last_word = bisect_right(word_starts, after - 1) - 1
                    if start_word >= len(words):
                        continue
                    last_word = min(last_word, len(words) - 1)
                    if words[start_word].start() >= after:
                        continue  # Whitespace alone has no visible anchor line.
                    first_char = normalized_starts[start_word] + max(first, words[start_word].start()) - words[start_word].start()
                    last_char = normalized_starts[last_word] + min(after, words[last_word].end()) - words[last_word].start() - 1
                    first_line = base + bisect_right(line_ends, first_char)
                    last_line = base + bisect_right(line_ends, max(first_char, last_char))
                    anchor.anchor_start = min(anchor.anchor_start or first_line, first_line)
                    anchor.anchor_end = max(anchor.anchor_end, last_line)
                emit(wrapped)
            anchor_segments.clear()
            buffered_chars = 0

        def render(node, row=None, pre=False):
            # `row` is the data row being read: (its table, its cells so far). Blocks, and the cells of a layout
            # table, start a new line; inside a data row they only separate words, as does a nested table's text.
            nonlocal hiding, hidden_in_pre
            if node.hidden():
                if node.blank_cell and row is not None and tables[-1]['node'] is row[0]:
                    append(' ')
                    row[1].append((len(buffer), node))
                return
            if node.tag in SCRIPTS and not node.text():
                return
            opened = node.concealed and not hiding
            if opened:
                hiding, before = True, written
            if node.tag == 'table':
                data, width, headed = _table_shape(node)
                tables.append({'node': node, 'data': data, 'width': width, 'headed': headed, 'carried': {},
                               'rows': _row_groups(node) if data else {}, 'row': (None, 0, 1), 'lines': None})
            table = tables[-1] if tables else None
            new_row = node.tag == 'tr' and row is None and table is not None and (table['data'] or _inline_row(node))
            own_cell = node.tag in _CELLS and row is not None and table['node'] is row[0]
            block = not pre and not own_cell and (node.tag in _BLOCK or node.tag in _CELLS)
            literal = node.tag == 'pre' and row is None
            if block:
                if row is None:
                    flush()
                else:
                    append(' ')
            if new_row:
                row = (table['node'], [])
                group = table['rows'].get(id(node), (None, 0, 1))
                if group[0] != table['row'][0]:
                    table['carried'].clear()  # A row span ends with its row group.
                table['row'] = group
            if own_cell:
                append(' ')  # Keeps text outside the cells (malformed rows) a separate word.
                row[1].append((len(buffer), node))
            node.start = len(lines) + 1
            if node.tag == 'a':
                active_anchors.append(node)
            alternative = node.alternative()
            if alternative is not None:
                append(alternative if pre else ' ' + alternative + ' ')
            elif node.tag == 'br' and pre:
                append('\n')
            else:
                if node.tag in SCRIPTS:
                    append(SCRIPTS[node.tag])
                for child in node.children:
                    if isinstance(child, _Node):
                        render(child, row, pre or literal)
                    else:
                        append(child)
                if node.tag in SCRIPTS:
                    append('}')
            if node.tag == 'a':
                active_anchors.pop()
            if new_row:
                flush(row[1], table if table['data'] else None)
            elif own_cell:
                append(' ')
            elif block:
                if row is None:
                    flush(pre=literal)
                else:
                    append(' ')
            if node.tag == 'table':
                done = tables.pop()
                if done['lines']:
                    spans.append(list(done['lines']))
            node.end = max(node.start, len(lines) + bool(buffer))
            if opened:
                hiding = False
                if written > before:
                    if pre:
                        hidden_in_pre = True  # Its lines are known once the whole preformatted block is laid out.
                    else:
                        hidden.append([node.start, node.end])
            if literal and hidden_in_pre:
                hidden.append([node.start, node.end])
                hidden_in_pre = False

        render(root)
        flush()
        self.hidden_lines = [[first, min(last, len(lines))] for first, last in hidden if first <= len(lines)]
        return lines, spans

    def extract(self, source_url):
        root = self.content_root()
        lines, spans = self.render_lines(root)
        if not lines or not any(line.strip() for line in lines):
            raise WebError('No readable static page content was found; the page may require a browser.',
                           code='unsupported_document')
        text = '\n'.join(lines)
        if len(text.encode()) > MAX_TEXT:
            raise WebError('Extracted page exceeds the 4 MB text limit.', code='unsupported_document')
        nodes = [n for n in root.walk() if n.start]
        heading_stack, headings, links = [], [], []
        bibliographies = {n for n in nodes if n.bibliography()}
        self.reference_blocks = []
        for node in nodes:
            if re.fullmatch(r'h[1-6]', node.tag):
                level, title = int(node.tag[1]), node.text()
                while heading_stack and heading_stack[-1][0]['level'] >= level:
                    previous, _, _ = heading_stack.pop()
                    previous['section_end_line'] = min(previous['section_end_line'], node.start - 1)
                # Modern Wikipedia wraps each section in a semantic <section>.
                # Its final References heading must not classify later sibling
                # navigation lists as bibliography. Generic HTML still uses
                # heading order within the selected article/body as its scope.
                owner = next((a for a in node.ancestors() if a.tag == 'section' and a.start), root)
                heading = {'title': title, 'level': level, 'anchor': node.attrs.get('id'),
                           'start_line': node.start, 'end_line': node.end, 'section_end_line': min(owner.end, len(lines))}
                heading_stack.append((heading, owner, _section_label(title) in _REFERENCE_SECTIONS))
                headings.append(heading)
            # The model may select any heading as a bibliography without another fetch.
            # Keep only nonoverlapping block ranges, in source order.
            if headings and node.tag in ('li', 'p') and node.start <= len(lines):
                if not self.reference_blocks or self.reference_blocks[-1][1] < node.start:
                    self.reference_blocks.append([node.start, node.end])
            ancestors = [node, *node.ancestors()]
            named = [h['title'] for h, owner, matches in heading_stack if matches and owner in ancestors]
            identified = next((a.attrs.get('id') or 'References' for a in ancestors if a in bibliographies), None)
            node.reference_section = named[-1] if named else identified
            if node.tag == 'a' and node.attrs.get('href'):
                links.append(self._link(node, source_url, len(links) + 1))

        def structured(node):
            if 'doc-biblioentry' in node.attrs.get('role', '').split() or 'ltx_bibitem' in node.classes:
                return True
            if node.tag != 'li':
                return False
            return (node.attrs.get('id', '').startswith(('cite_note', 'cite-note'))
                    or bool(node.reference_section)
                    or any(n.classes & {'mw-reference-text', 'reference-text'} for n in node.walk()))

        eligible = [n for n in nodes if structured(n)]
        eligible_ids = {id(n) for n in eligible}
        selected = [n for n in eligible if not any(id(a) in eligible_ids for a in n.ancestors())]
        selected_ids = {id(n) for n in selected}
        nested = len(selected) != len(eligible)
        # Bibliographies commonly use paragraph blocks rather than lists.
        selected += [n for n in nodes if n.tag == 'p' and n.reference_section and n.text()
                     and not any(id(a) in selected_ids for a in n.ancestors())]
        order = {id(n): index for index, n in enumerate(nodes)}
        selected.sort(key=lambda n: order[id(n)])
        references = []
        for node in selected:
            body = next((n for n in node.walk() if n.classes & {'mw-reference-text', 'reference-text'}), node)
            label = body.text()
            if not label:
                continue
            reference_links = [self._link(n, source_url, 0) for n in body.walk()
                               if n.start and n.tag == 'a' and n.attrs.get('href')]
            references.append({'id': f'ref-{len(references) + 1:05d}',
                'source_anchor': node.attrs.get('id'), 'text': label, 'links': reference_links,
                'section': node.reference_section or 'References',
                'start_line': node.start, 'end_line': min(len(lines), node.end)})
        detected = bool(references or bibliographies or any(
            _section_label(h['title']) in _REFERENCE_SECTIONS for h in headings))
        warning = ''
        coverage = 'structured_entries' if references else 'empty_section' if detected else 'not_detected'
        if nested:
            warning = 'Nested bibliography items were grouped; exact source-entry boundaries are uncertain.'
        # Mixed bibliographies may contain both list entries and plain blocks.
        # Check every source section, even when another section was structured;
        # otherwise an extracted list could falsely establish full coverage.
        regions = []
        for heading in headings:
            if _section_label(heading['title']) not in _REFERENCE_SECTIONS:
                continue
            first = heading['end_line'] + 1
            regions.append((first, heading['section_end_line'], heading['title'], heading['anchor']))
        regions.extend((n.start, min(n.end, len(lines)), n.reference_section or 'References', n.attrs.get('id'))
                       for n in nodes if n in bibliographies)
        claimed = {line for reference in references
                   for line in range(reference['start_line'], reference['end_line'] + 1)}
        claimed.update(line for h in headings for line in range(h['start_line'], h['end_line'] + 1))
        for first, end, section, anchor in regions:
            missing = [line for line in range(max(1, first), min(end, len(lines)) + 1)
                       if line not in claimed and lines[line - 1].strip()]
            groups = []
            for line in missing:
                if not groups or groups[-1][-1] + 1 != line:
                    groups.append([])
                groups[-1].append(line)
            for group in groups:
                start, finish = group[0], group[-1]
                references.append({'id': '', 'source_anchor': anchor,
                    'text': '\n'.join(lines[start - 1:finish]),
                    'links': [copy.deepcopy(link) for link in links
                              if link['start_line'] <= finish and link['end_line'] >= start],
                    'section': section, 'start_line': start, 'end_line': finish})
                claimed.update(group)
                coverage = 'unstructured_section'
                warning = 'Some reference-section text has no reliable entry boundaries; retained blocks may contain several sources.'
        references.sort(key=lambda reference: reference['start_line'])
        for index, reference in enumerate(references, 1):
            reference['id'] = f'ref-{index:05d}'
        # Keep menu and media destinations available even when the readable
        # article excludes them. They have no line citation in the article.
        seen = {link['url'] for link in links}
        for node in self.root.walk(navigation=True, shown=True):
            media = node.tag in ('iframe', 'video', 'audio') or (
                node.tag == 'source' and node.parent.tag in ('video', 'audio'))
            if not media and (node.tag != 'a' or node.start):
                continue
            href = node.attrs.get('src' if media else 'href', '').strip()
            if not href or href.startswith('#'):
                continue
            link = self._link(node, source_url, len(links) + 1, href=href)
            if not link['url'] or link['url'] in seen:
                continue
            seen.add(link['url'])
            link.update(text=node.attrs.get('aria-label') or node.attrs.get('title') or link['text'] or node.tag,
                        start_line=0, end_line=0, location_precision='embedded_media' if media else 'navigation')
            links.append(link)
        if not detected:
            warning = ('No bibliography structure was detected. This does not establish that the page has no references. '
                       'To select a section, pass its heading start_line as heading_line to read_references.')
        return text, headings, links, references, {'kind': coverage,
            'complete': detected and not nested and coverage != 'unstructured_section', 'warning': warning}, sorted(spans)

    @staticmethod
    def _link(node, source_url, ordinal, *, href=None):
        href = node.attrs['href'] if href is None else href
        try:
            resolved = urljoin(source_url, href)
            scheme = urlsplit(resolved).scheme.casefold()
        except ValueError:
            resolved, scheme = None, 'invalid'
        # Keep non-web reference identity as source text, without presenting an
        # executable javascript/data URI as a usable hyperlink.
        block = next((a for a in node.ancestors() if a.tag in _BLOCK), node)
        start, end = (node.anchor_start, node.anchor_end) if node.anchor_start else (block.start, block.end)
        return {'id': f'link-{ordinal:05d}' if ordinal else None, 'text': node.text(), 'href': href,
                'url': resolved if scheme in {'https', 'http'} else None, 'scheme': scheme,
                'start_line': start, 'end_line': end,
                'location_precision': 'visible_text' if node.anchor_start else 'containing_block'}


class WebTools:
    def __init__(self, literature, *, max_result_chars=None):
        self.literature = literature
        self.max_result_chars = max_result_chars

    def schemas(self):
        string, integer = {'type': 'string'}, {'type': 'integer'}
        return [
            _schema('open_url', 'Read a public HTTPS URL, including HTML, PDF, plain text, JSON, CSV, TSV, Atom XML, TeX, BibTeX, Markdown, Sage and explicit arXiv /src/ sources. '
                    'arXiv source bundles are read without executing TeX, only when site access rules permit. If source download is denied, request an uploaded .tar.gz/.tgz bundle. '
                    'Pass just the URL to open a page with its index and a short passage when space permits. '
                    'Use next_link_offset or next_heading_offset to continue the index. For an oversized entry, '
                    'follow its index_cursor until next_column is null.',
                    {'url': string, 'link_offset': integer, 'heading_offset': integer,
                     'arxiv_abstract': {'type': 'boolean', 'description':
                         'For an arXiv /abs/ URL, read the abstract and status directly. Keep true for its index pages. '
                         'By default try the paper first.'},
                     'index_kind': {'type': 'string', 'enum': ['links', 'headings', 'source_files'],
                                    'description': 'Only for index_cursor. Returns one index entry without the page.'},
                     'index_offset': integer, 'index_column': integer}, ['url']),
            _schema('read_page', 'Read exact cached page lines and nearby hyperlinks. Use next_line and next_column to '
                    'read further ranges when truncated. hidden_lines lists ranges [first, last] that the page displayed '
                    'only when the reader opened them, such as a pop-up table or a collapsed section.',
                    {'page_id': string, 'start_line': integer, 'end_line': integer, 'start_column': integer}, ['page_id']),
            _schema('search_page', 'Search cached passages for a literal phrase. A match or an open_url preview can carry '
                    'hidden_lines, as in read_page. With in_links=true, find links '
                    'across the entire page index by words in their label or URL, including navigation and embedded_media.',
                    {'page_id': string, 'query': string, 'in_links': {'type': 'boolean'},
                     'offset': integer, 'limit': integer}, ['page_id', 'query']),
            _schema('read_references', 'Read all detected bibliography entries by pagination, including sources '
                    'without links. For an undetected bibliography in any language, select its heading with '
                    'heading_line from open_url (start_line). Keep the selection when using next_start and '
                    'next_column. When none is detected, the result lists the headings; continue the list with '
                    'heading_offset. Concatenate reference_json fragments. Check coverage_complete.',
                    {'page_id': string, 'start': integer, 'limit': integer, 'start_column': integer,
                     'heading_line': integer, 'heading_offset': integer}, ['page_id']),
            next(copy.deepcopy(s) for s in self.literature.schemas() if s['function']['name'] == 'search_web'),
        ]

    def execute(self, name, arguments, *, on_result=None):
        try:
            if self._cap() < 100:
                raise WebError('The evidence output budget is exhausted.', code='web_budget_exhausted')
            if name not in WEB_NAMES:
                raise WebError('Unknown web tool.', code='invalid_arguments')
            if isinstance(arguments, str):
                arguments = json.loads(arguments)
            if not isinstance(arguments, dict):
                raise WebError('Web tool arguments must be an object.', code='invalid_arguments')
            result = getattr(self, name)(**arguments)
            value = json.dumps(result, ensure_ascii=False)
            with self.literature._budget_lock:
                if len(value) > self._cap():
                    raise WebError('The requested page result exceeds the remaining evidence output budget; '
                                   'request smaller source excerpts.', code='web_budget_exhausted')
                self.literature._charge('returned_chars', len(value))
        except (WorkerInputError, LiteratureError, OSError, ValueError, TypeError, UnicodeError, AttributeError, KeyError, IndexError) as exc:
            if isinstance(exc, (ValueError, TypeError)) and not isinstance(exc, (WorkerInputError, LiteratureError)):
                exc = WebError('Invalid web tool arguments.', code='invalid_arguments')
            # Control errors contain no new source data and remain valid JSON
            # when the evidence budget is entirely exhausted.
            return json.dumps({'error': _safe_error(exc)}, ensure_ascii=False)
        # Checkpoint failures are control-plane errors. Let them propagate after
        # charging, so a caller can atomically persist result plus this counter.
        if on_result:
            on_result(result)
        else:
            self.literature._persist_usage()
        return value

    def _cap(self):
        room = self.literature.result_room()
        return room if self.max_result_chars is None else min(room, self.max_result_chars)

    @staticmethod
    def _structure(metadata):
        return {key: metadata[key] for key in ('headings', 'links', 'references', 'reference_coverage', 'tables', 'reference_blocks',
                'hidden_lines', 'source_format', 'source_files', 'source_files_total', 'source_warnings') if key in metadata}

    @staticmethod
    def _hidden_lines(metadata, first, last):
        """The ranges of lines in first..last that the page displayed only when the reader opened them."""
        return [lines for lines in metadata.get('hidden_lines', ()) if lines[0] <= last and lines[1] >= first]

    def open_url(self, url, link_offset=0, heading_offset=0, index_kind=None, index_offset=0, index_column=1,
                 arxiv_abstract=False):
        if any(type(n) is not int or n < 0 for n in (link_offset, heading_offset, index_offset)):
            raise WebError('Use nonnegative index offsets.', code='invalid_arguments')
        requested_url = url
        # Academic directories often retain an old http link. Try its HTTPS
        # counterpart under the same public-host rules as any supplied URL.
        url = https_url(url)
        parts = self.literature._url(url)  # A specified URL never needs a search-provider credential.
        if type(arxiv_abstract) is not bool:
            raise WebError('arxiv_abstract must be a boolean.', code='invalid_arguments')
        if arxiv_abstract:
            document = self.literature.open_arxiv_abstract(url)
        else:
            try:
                document = self.literature.open_paper(url)
            except LiteratureError as exc:
                # Missing full text does not establish that the specified abstract page is missing.
                if not arxiv_abstract_id(parts) or _safe_error(exc)['code'] not in ('source_not_found', 'offline_uncached'):
                    raise
                document = self.literature.open_arxiv_abstract(url)
        page_id = 'page-' + _digest(document['document_id'] + ':' + document['sha256']
                                  + ':' + document['text_sha256'] + ':' + VERSION)[:24]
        cached = self.literature._read(('web-pages', page_id + '.json'), META_BYTES)
        if cached is not None:
            metadata, lines = self._page(page_id)
        else:
            raw_path = self.literature._path('documents', document['original_file'])
            if not raw_path.is_file() or raw_path.stat().st_size > MAX_BYTES:
                raise WebError('Invalid cached original document.', code='source_integrity_error')
            body = raw_path.read_bytes()
            if len(body) > MAX_BYTES or _digest(body) != document['sha256']:
                raise WebError('Cached original document changed; extraction refused.', code='source_integrity_error')
            if document['original_file'].endswith('.html'):
                parser = _HTMLPage(self.literature._remaining_timeout)
                decoded = decode_page(body, document.get('content_type', ''))
                for offset in range(0, len(decoded), 8192):
                    self.literature._remaining_timeout()
                    parser.feed(decoded[offset:offset + 8192])
                parser.close()
                text, headings, links, references, coverage, tables = parser.extract(document['source_url'])
                self.literature._remaining_timeout()
                source_kind = document.get('source_kind', 'html')
            else:
                # Keep quoted line endings and Unicode separators intact for structured data.
                _, text = self.literature._document_text(document['document_id'])
                if document.get('source_kind') not in DATA_KINDS:
                    text = '\n'.join(text.splitlines())
                headings, links, references, tables = [], [], [], []
                source_kind = document.get('source_kind') or ('pdf' if document['original_file'].endswith('.pdf') else 'text')
                coverage = {'kind': 'not_detected', 'complete': False,
                            'warning': 'Structured bibliography extraction is available for HTML pages; read the cached text for this source.'}
            metadata = {'page_id': page_id, 'document_id': document['document_id'],
                'requested_url': document.get('requested_url', url), 'source_url': document['source_url'],
                'final_url': document['source_url'], 'retrieved_at': document['retrieved_at'],
                'source_sha256': document['sha256'], 'text_sha256': _digest(text), 'extractor': VERSION,
                'source_kind': source_kind, 'title': document.get('title', ''), 'total_lines': len(text.splitlines()),
                'headings': headings, 'links': links, 'references': references, 'reference_coverage': coverage,
                'tables': tables}
            for key in ('source_format', 'source_files', 'source_files_total', 'source_warnings'):
                if key in document:
                    metadata[key] = document[key]
            if source_kind == 'html' and parser.reference_blocks:
                metadata['reference_blocks'] = parser.reference_blocks
            if source_kind == 'html' and parser.hidden_lines:
                metadata['hidden_lines'] = parser.hidden_lines
            metadata['structure_sha256'] = _digest(json.dumps(self._structure(metadata), ensure_ascii=False, sort_keys=True))
            serialized = json.dumps(metadata, ensure_ascii=False)
            if len(serialized.encode()) > META_BYTES:
                raise WebError('Extracted page structure exceeds the cache bound.', code='unsupported_document')
            self.literature._write(('web-pages', page_id + '.txt'), text)
            self.literature._write(('web-pages', page_id + '.json'), serialized)
            lines = text.splitlines()
        if index_kind is not None:
            if index_kind not in ('links', 'headings', 'source_files') or index_offset >= len(metadata.get(index_kind, [])):
                raise WebError('Choose an existing index entry.', code='invalid_arguments')
            row = metadata[index_kind][index_offset]
            raw = json.dumps(row, ensure_ascii=False)
            page = source_page([raw], page_id, {'index_kind': index_kind, 'index_offset': index_offset},
                               1, 1, index_column, self._cap())
            return {'page_id': page_id, 'index_kind': index_kind, 'index_offset': index_offset,
                    'index_column': index_column, 'index_json': page['passage'][3:], 'next_column': page['next_column'],
                    'next_offset': index_offset + 1 if index_offset + 1 < len(metadata[index_kind]) else None}
        result = {key: metadata[key] for key in ('page_id', 'document_id', 'source_url', 'final_url',
            'retrieved_at', 'source_sha256', 'text_sha256', 'source_kind', 'title', 'total_lines')}
        result.update(requested_url=requested_url, cached=bool(document.get('cached')), stale_cache=bool(document.get('stale_cache')),
                      retrieved_at=document['retrieved_at'], headings=[],
                      headings_total=len(metadata['headings']), links=[],
                      links_total=len(metadata['links']), reference_count=len(metadata['references']),
                      reference_coverage=copy.deepcopy(metadata['reference_coverage']),
                      next_action='Read page lines or paginate read_references. A URL was read, not its linked sources.')
        for key in ('source_format', 'source_files', 'source_files_total', 'source_warnings'):
            if key in metadata:
                result[key] = copy.deepcopy(metadata[key])
        if metadata['source_kind'] == 'arxiv_abstract':
            result['next_action'] = 'Only arXiv metadata was read. Check the abstract and version history before citing it.'
            if document.get('withdrawn'):
                result['withdrawn'] = True
        elif metadata['source_kind'] == 'tex_source':
            result['next_action'] = 'Read or search the cached source lines, including FILE MANIFEST and file boundaries. TeX includes and macros were not expanded; no source commands were executed.'
        elif metadata['source_kind'] in DATA_KINDS:
            result['next_action'] = ('Check the response for data or an API error. Use read_page with next_line and '
                                     'next_column to continue the preview, including within a single long line.')
        # The full structural lists remain cached; index previews explicitly
        # advertise their limits rather than changing stored bibliography data.
        result.update(link_offset=link_offset, heading_offset=heading_offset,
                      links_returned=0, headings_returned=0, next_link_offset=None, next_heading_offset=None,
                      index_complete=False)
        if 'source_files' in result:
            files = result['source_files']
            result['source_files'] = []
            result['source_files_truncated'] = False
        else:
            files = []
        room = self._cap() - len(json.dumps(result, ensure_ascii=False)) - 256
        if not link_offset and not heading_offset and lines and room > 1200:
            preview = source_page(lines, page_id, {}, 1, min(6, len(lines)), 1, min(1600, room // 2))
            if hidden := self._hidden_lines(metadata, 1, preview['end_line']):
                preview['hidden_lines'] = hidden
            result['preview'] = preview
            room -= len(json.dumps(preview, ensure_ascii=False)) + 16
            media = [link for link in metadata['links'] if link.get('location_precision') == 'embedded_media']
            if media:
                result['media_total'] = len(media)
                result['media_links'] = []
                for link in media[:3]:
                    size = len(json.dumps(link, ensure_ascii=False)) + 2
                    if size > room // 2:
                        break
                    result['media_links'].append(link)
                    room -= size
        full_room = room
        for key, collection, offset in [('headings', metadata['headings'], heading_offset),
                                        ('links', metadata['links'], link_offset), ('source_files', files, 0)]:
            if offset > len(collection):
                raise WebError('Index offset is beyond this source.', code='invalid_arguments')
            for i in range(offset, len(collection)):
                item = collection[i]
                size = len(json.dumps(item, ensure_ascii=False)) + 2
                if size > room:
                    if size > full_room and i == offset:
                        result.setdefault('index_cursor', []).append({'index_kind': key, 'index_offset': i, 'index_column': 1})
                    break
                result[key].append(item)
                room -= size
        for key, offset, name in [('headings', heading_offset, 'heading'), ('links', link_offset, 'link')]:
            count = len(result[key])
            result[key + '_returned'] = count
            end = offset + count
            result['next_' + name + '_offset'] = end if end < len(metadata[key]) else None
        result['index_complete'] = result['next_link_offset'] is None and result['next_heading_offset'] is None
        if files:
            result['source_files_truncated'] = len(result['source_files']) < len(files)
        return result

    def data_text(self, source, tables=False):
        """Read the complete extraction tied to a public source receipt, without network access.

        With `tables`, also return where its data tables are: [first line, last line, rows] of each.
        """
        from .source_tasks import excluded_url
        if any(excluded_url(self.literature, source.get(key)) for key in ('source_url', 'requested_url')):
            raise WebError('The user excluded this source from the current request.', code='source_access_denied')
        metadata, text = self._page_text(source['page_id'])
        if (metadata.get('source_kind') not in INPUT_KINDS
                or metadata['source_kind'] != source['source_kind']
                or metadata['text_sha256'] != source.get('text_sha256')
                or metadata['source_url'].partition('#')[0] != source.get('source_url')):
            raise WebError('Data differs from the opened source.', code='source_integrity_error')
        return (text, metadata.get('tables') or []) if tables else text

    def _page(self, page_id):
        metadata, text = self._page_text(page_id)
        return metadata, text.splitlines()

    def _page_text(self, page_id):
        if not isinstance(page_id, str) or not PAGE_ID.fullmatch(page_id):
            raise WebError('Unknown page identifier; use open_url first.', code='unknown_page')
        raw = self.literature._read(('web-pages', page_id + '.json'), META_BYTES)
        text = self.literature._read(('web-pages', page_id + '.txt'))
        if raw is None or text is None:
            raise WebError('This page is not cached; use open_url first.', code='unknown_page')
        try:
            metadata = json.loads(raw)
            valid = (metadata['page_id'] == page_id and metadata['text_sha256'] == _digest(text)
                     and metadata['structure_sha256'] == _digest(json.dumps(self._structure(metadata), ensure_ascii=False, sort_keys=True)))
        except (KeyError, TypeError, ValueError):
            valid = False
        if not valid:
            raise WebError('Cached page evidence changed; hash verification failed.', code='source_integrity_error')
        excluded = getattr(self.literature, 'excluded_url_keys', None)
        if excluded or getattr(self.literature, 'permitted_pages', None) is not None:
            # A later fetch of identical bytes may have a different final URL.
            self.literature._check_source_urls(metadata.get('requested_url'),
                                               reached=(metadata.get('source_url'), metadata.get('final_url')))
        if self.literature.assigned_sources is not None or excluded:
            self.literature.document_metadata(metadata['document_id'])
        return metadata, text

    @staticmethod
    def _source(metadata):
        return {key: metadata[key] for key in ('page_id', 'source_url', 'retrieved_at', 'text_sha256', 'source_kind')}

    def read_page(self, page_id, start_line=1, end_line=None, start_column=1):
        metadata, lines = self._page(page_id)
        base = {**self._source(metadata), 'links': [], 'headings': [], 'structure_truncated': False,
                'evidence_kind': 'untrusted_cached_web_extraction'}
        page = source_page(lines, page_id, base, start_line, end_line, start_column, self._cap())
        if hidden := self._hidden_lines(metadata, start_line, page['end_line']):
            page['hidden_lines'] = hidden
        room = self._cap() - len(json.dumps(page, ensure_ascii=False))
        for key in ('links', 'headings'):
            for item in metadata[key]:
                if not (start_line <= item.get('end_line', item['start_line']) and item['start_line'] <= page['end_line']):
                    continue
                cost = len(json.dumps(item, ensure_ascii=False)) + 2
                if cost > room:
                    page['structure_truncated'] = True
                    break
                page[key].append(item)
                room -= cost
        return page

    def search_page(self, page_id, query, offset=0, limit=None, in_links=False):
        query = self._query(query, 1)
        metadata, lines = self._page(page_id)
        if type(in_links) is not bool:
            raise WebError('in_links must be a boolean.', code='invalid_arguments')
        if in_links:
            if type(offset) is not int or offset < 0 or limit is not None and (type(limit) is not int or limit < 1):
                raise WebError('Use a nonnegative offset and a positive limit.', code='invalid_arguments')
            words = query.casefold().split()
            found = []
            for link in metadata['links']:
                fields = ' '.join(str(link.get(k) or '') for k in ('text', 'url', 'location_precision')).casefold()
                if link.get('url') and all(word in fields for word in words):
                    found.append(link)
            result = {**self._source(metadata), 'query': query, 'total_matches': len(found),
                      'links': [], 'next_offset': None}
            room = self._cap() - len(json.dumps(result, ensure_ascii=False)) - 64
            for link in found[offset:offset + (limit or 10)]:
                size = len(json.dumps(link, ensure_ascii=False)) + 2
                if size > room:
                    if not result['links']:
                        raise WebError('Link exceeds the preview budget. Use open_url with its links index cursor.',
                                       code='web_budget_exhausted')
                    break
                result['links'].append(link)
                room -= size
            end = offset + len(result['links'])
            result['next_offset'] = end if end < len(found) else None
            return result
        def annotate(hit):
            if hidden := self._hidden_lines(metadata, hit['line'], hit['end_line']):
                hit['hidden_lines'] = hidden
            hit['links'] = []
            room = max(0, self._cap() - len(json.dumps(hit, ensure_ascii=False)) - 512)
            for link in metadata['links']:
                if link['start_line'] <= hit['end_line'] and link['end_line'] >= hit['line']:
                    size = len(json.dumps(link, ensure_ascii=False)) + 2
                    if size > room:
                        hit['links_truncated'] = True
                        break
                    hit['links'].append(link)
                    room -= size
        return match_page(lines, query, page_id, self._source(metadata), offset, limit, self._cap(), annotate)

    def _section_references(self, metadata, lines, heading_line):
        headings = metadata['headings']
        heading = next((h for h in headings if h['start_line'] == heading_line), None)
        if type(heading_line) is not int or heading is None:
            raise WebError('Choose a heading start_line from open_url.', code='invalid_arguments')
        start = heading['end_line'] + 1
        end = heading.get('section_end_line')
        if end is None:  # Older cached indexes do not record semantic section boundaries.
            end = next((h['start_line'] - 1 for h in headings
                        if h['start_line'] >= start and h['level'] <= heading['level']), len(lines))
        by_line = {}
        for link in metadata['links']:
            self.literature._remaining_timeout()
            by_line.setdefault(link['start_line'], []).append(link)
        entries = []

        def add(first, last):
            self.literature._remaining_timeout()
            text = '\n'.join(lines[first - 1:last])
            if text.strip():
                entries.append({'id': f'section-{heading_line}-{len(entries) + 1}', 'text': text,
                    'section': heading['title'], 'source_anchor': heading['anchor'],
                    'start_line': first, 'end_line': last,
                    'links': [link for line in range(first, last + 1) for link in by_line.get(line, ())]})

        for first, last in metadata.get('reference_blocks', ()):
            self.literature._remaining_timeout()
            if first < start or first > end:
                continue
            if first > start:
                add(start, first - 1)
            add(first, min(last, end))
            start = last + 1
        if start <= end:
            add(start, end)
        return entries

    def read_references(self, page_id, start=1, limit=None, start_column=1, heading_line=None, heading_offset=0):
        if (type(start) is not int or start < 1 or type(start_column) is not int or start_column < 1
                or limit is not None and (type(limit) is not int or limit < 1)):
            raise WebError('Use a positive start, column and optional entry count.', code='invalid_arguments')
        if type(heading_offset) is not int or heading_offset < 0:
            raise WebError('Use a nonnegative heading offset.', code='invalid_arguments')
        metadata, lines = self._page(page_id)
        references, coverage = metadata['references'], metadata['reference_coverage']
        if heading_line is not None:
            references = self._section_references(metadata, lines, heading_line)
            coverage = {'kind': 'selected_section', 'complete': False,
                        'warning': 'Selected section only. A text block may contain several entries or other material.'}
        total = len(references)
        if start > total + 1:
            raise WebError('Reference start is beyond this bibliography.', code='invalid_arguments')
        stop = min(total, start - 1 + limit) if limit is not None else total
        result = {**self._source(metadata), 'references': [], 'total': total, 'start': start, 'end': start - 1,
                  'returned': 0, 'next_start': None, 'next_column': None, 'pagination_complete': False,
                  'complete': False, 'coverage_complete': bool(coverage['complete']), 'truncated': False,
                  'coverage': coverage['kind'], 'warning': coverage['warning']}
        if heading_line is not None:
            result['heading_line'] = heading_line
        room = self._cap() - len(json.dumps(result, ensure_ascii=False)) - 48
        if not total and heading_line is None and metadata['headings']:
            if heading_offset > len(metadata['headings']):
                raise WebError('Heading offset is beyond this page.', code='invalid_arguments')
            result['headings'] = []
            for index in range(heading_offset, len(metadata['headings'])):
                heading = metadata['headings'][index]
                self.literature._remaining_timeout()
                item = {'start_line': heading['start_line'], 'title': heading['title']}
                size = len(json.dumps(item, ensure_ascii=False)) + 2
                if size > room:
                    result['next_heading_offset'] = index
                    break
                result['headings'].append(item)
                room -= size
        for i in range(start - 1, stop):
            original = references[i]
            entry = {**original, 'citation': f'{page_id}:L{original["start_line"]}-L{original["end_line"]}',
                     'links': [{'text': link['text'], 'url': link['url']} for link in original['links']]}
            raw = json.dumps(entry, ensure_ascii=False)
            if len(raw) + 2 > room or start_column > 1:
                if result['references']:
                    break
                fragment = source_page([raw], page_id, {}, 1, 1, start_column, room - 100)
                result.update(reference_json=fragment['passage'][3:], start_column=start_column,
                              citation=entry['citation'])
                if fragment['next_column'] is not None:
                    result.update(next_start=start, next_column=fragment['next_column'], truncated=True)
                    return result
                result['end'] = i + 1
                break
            result['references'].append(entry)
            room -= len(raw) + 2
            result['end'] = i + 1
        end = result['end']
        finished = end >= total
        result.update(returned=len(result['references']), next_start=None if finished else end + 1,
                      pagination_complete=finished, complete=finished and bool(coverage['complete']), truncated=end < stop)
        return result

    def search_web(self, query, limit=5, offset=0, freshness=None):
        query = self._query(query, limit)
        result = copy.deepcopy(self.literature.search_web(query, limit, offset=offset, freshness=freshness))
        # Fit descriptive fields before dropping complete identities. A normal
        # long search result must not become a false budget-exhausted error.
        cap = self._cap()
        size = lambda: len(json.dumps(result, ensure_ascii=False))
        while size() > cap:
            descriptions = [r for r in result.get('results', []) if r.get('description')]
            if descriptions:
                record = max(descriptions, key=lambda r: len(r['description']))
                record['description'] = record['description'][:len(record['description']) // 2]
                record['description_truncated'] = True
            elif result.get('results'):
                result['results'].pop()
                result['results_omitted'] = result.get('results_omitted', 0) + 1
                result['next_offset'] = offset + len(result['results'])
            else:
                break
            result['truncated'] = True
        return result

    def _query(self, query, limit):
        try:
            return self.literature._query(query, limit)
        except LiteratureError as exc:
            raise WebError(str(exc), code='invalid_arguments', retryable=True) from None
