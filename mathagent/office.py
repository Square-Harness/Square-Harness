# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Bounded, deterministic readers and writers for ordinary office files.

Callers resolve paths against the active workspace and publish finished files.
This module deals with file formats only and writes to caller-owned staging paths.
"""

from collections import Counter
import csv
from datetime import date, datetime, time, timedelta
from decimal import Decimal, localcontext
import importlib
import io
from itertools import islice
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile


MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_MEMBER_BYTES = 16 * 1024 * 1024
MAX_EXPANDED_BYTES = 64 * 1024 * 1024
MAX_MEMBERS = 1024
PAGE_CHARS = 6000
PAGE_ROWS = 16
VIEW_ROWS = 50  # a page of the file viewer
PAGE_COLUMNS = 16
PREVIEW_ROWS = 8
MAX_FIELDS = 40
MAX_FORM_VALUES = 200
# Excel dimensions include the header and any generated total. A published
# workbook must also fit its editable snapshot and pass the package limits.
MAX_ROWS = 1_048_576
MAX_COLUMNS = 16_384
MAX_CELL_CHARS = 32_767
WORKBOOK_BYTES = 4 * 1024 * 1024
MAX_TOTAL_CHARS = 150_000
SAVED_RESULTS = 'Formula results are the values saved by the source workbook and may be stale or missing.'
OOXML_MAIN = {
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
}
WORKSHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
PASSWORD_ERROR = 'This Office file is password-protected. Save a copy without a password and open that copy.'
CELL = re.compile(r'\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})\Z')
FIELD = re.compile(r'[\w.-]{1,64}\Z')
PLACEHOLDER = re.compile(r'\{\{[ \t]*([\w.-]{1,64})[ \t]*\}\}')
CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')


def _library(name):
    try:
        return importlib.import_module(name)
    except ImportError as exc:
        raise ValueError(f'Office support for this format requires the optional [office] installation ({name}).') from exc


def _encrypted_office(source):
    """Encrypted Office files are compound files with two named streams, not ZIP archives."""
    if hasattr(source, 'seek'):
        source.seek(0)
        data = source.read(MAX_FILE_BYTES + 1)
    else:
        with Path(source).open('rb') as stream:
            data = stream.read(MAX_FILE_BYTES + 1)
    if not data.startswith(bytes.fromhex('d0cf11e0a1b11ae1')):
        return False
    # The 128-byte directory entries hold a UTF-16 name, its byte count and an object type.
    for name in ('EncryptionInfo', 'EncryptedPackage'):
        key = (name + '\0').encode('utf-16-le')
        entry = key.ljust(64, b'\0') + bytes((len(key), 0, 2))
        if entry not in data:
            return False
    return True


def _check_xml(package, item):
    # Scan large worksheets without expanding the entire sheet into memory.
    tail = b''
    with package.open(item) as stream:
        while chunk := stream.read(65536):
            data = tail + chunk.replace(b'\x00', b'').upper()
            if b'<!DOCTYPE' in data:
                raise ValueError('Office XML must not declare a document type.')
            tail = data[-8:]


def _office_parts(package, suffix, *, rendering):
    """Match the officeDocument relationship to its declared main content type."""
    declared = {}
    types = package.getinfo('[Content_Types].xml')
    _check_xml(package, types)
    for part in ElementTree.fromstring(package.read(types)):
        if part.get('PartName'):
            declared[part.get('PartName').lstrip('/')] = part.get('ContentType', '')
    main = [name for name, kind in declared.items() if kind == OOXML_MAIN[suffix]]
    targets = []
    for item in package.infolist():
        if not item.filename.lower().endswith('.rels'):
            continue
        _check_xml(package, item)
        for link in ElementTree.fromstring(package.read(item)):
            target = link.get('Target', '')
            kind = link.get('Type', '')
            if (link.get('TargetMode', '').lower() == 'external' or urlsplit(target).scheme
                    or target.startswith(('//', '\\'))):
                # An imported workbook can hold a saved value from another workbook.
                # The structured reader never follows those links (keep_links=False).
                if suffix == '.xlsx' and not rendering and kind.endswith('/externalLinkPath'):
                    continue
                if not kind.endswith('/hyperlink'):
                    raise ValueError('This Office file links to an external resource. Embed it or remove the link.')
            elif item.filename == '_rels/.rels' and kind.endswith('/officeDocument'):
                targets.append(str(PurePosixPath(target.lstrip('/'))))
    # Packages without a relationship manifest can still be identified at upload by a unique main part.
    if len(main) != 1 or main[0] not in package.namelist() or ('_rels/.rels' in package.namelist() and targets != main):
        raise ValueError(f'The file is missing the required {suffix[1:].upper()} main document part.')
    return declared


def validate_ooxml(source, suffix, *, rendering=False):
    """Check a Path or seekable stream before opening a DOCX or XLSX package."""
    if suffix not in OOXML_MAIN:
        raise ValueError('Expected a DOCX or XLSX package.')
    try:
        with ZipFile(source) as package:
            items = package.infolist()
            if len(items) > MAX_MEMBERS:
                raise ValueError(f'The Office file has more than {MAX_MEMBERS} parts. Split it into smaller files.')
            if sum(item.file_size for item in items) > MAX_EXPANDED_BYTES:
                raise ValueError(f'The Office file expands beyond {MAX_EXPANDED_BYTES >> 20} MiB. '
                                 'Split the document or worksheet into smaller files.')
            seen = set()
            for item in items:
                path = PurePosixPath(item.filename)
                canonical = item.filename.lower().rstrip('/')
                if item.flag_bits & 1:
                    raise ValueError(PASSWORD_ERROR)
                if (not path.parts or path.is_absolute() or '..' in path.parts or '\\' in item.filename
                        or canonical in seen or item.compress_type not in (ZIP_STORED, ZIP_DEFLATED)):
                    raise ValueError('The Office package contains an invalid path, duplicate or unsupported compression.')
                if any(part.lower() in ('vbaproject.bin', 'activex', 'embeddings') for part in path.parts):
                    raise ValueError('Office packages with macros, ActiveX, or embedded objects are unsupported.')
                if item.file_size > MAX_MEMBER_BYTES and (suffix != '.xlsx' or not canonical.endswith('.xml')
                                                         or canonical == '[content_types].xml'):
                    raise ValueError(f'An Office file part exceeds {MAX_MEMBER_BYTES >> 20} MiB when expanded. '
                                     'Split the file or reduce the size of its attachments.')
                seen.add(canonical)
            declared = _office_parts(package, suffix, rendering=rendering)
            for item in items:
                if item.file_size > MAX_MEMBER_BYTES and declared.get(item.filename) != WORKSHEET_TYPE:
                    raise ValueError(f'A workbook part exceeds {MAX_MEMBER_BYTES >> 20} MiB when expanded. '
                                     'Split the workbook into smaller files.')
                if (item.filename.lower().endswith('.xml') and item.filename != '[Content_Types].xml'
                        or declared.get(item.filename, '').endswith('+xml')):
                    _check_xml(package, item)
    except (BadZipFile, KeyError, OSError, ElementTree.ParseError, RuntimeError) as exc:
        if isinstance(exc, BadZipFile) and _encrypted_office(source):
            raise ValueError(PASSWORD_ERROR) from exc
        raise ValueError(f'The {suffix[1:].upper()} package is unreadable or damaged.') from exc


def _check_file(path):
    if not path.is_file() or not 0 < path.stat().st_size <= MAX_FILE_BYTES:
        raise ValueError('Office sources must be regular files of up to 20 MB.')


def _short(value, size=240):
    """A cell, paragraph or field value as a bounded JSON scalar."""
    if isinstance(value, datetime) and value.time() == time():
        value = value.date()  # Excel stores a plain date as midnight
    if isinstance(value, (date, time)):
        value = value.isoformat()
    elif isinstance(value, timedelta):
        value = str(value)  # an Excel duration, for example 1:30:00
    elif isinstance(value, float) and not math.isfinite(value) or not isinstance(value, (str, int, float, type(None))):
        value = str(value)
    if isinstance(value, str) and size is not None and len(value) > size:
        return value[:size - 1] + '…'
    return value


def _text(value, label, limit=2000):
    if not isinstance(value, str) or len(value) > limit or CONTROL.search(value):
        raise ValueError(f'{label} must be text of at most {limit} characters without control characters.')
    return value


def _fields(data, *, pdf=False):
    if not isinstance(data, dict) or set(data) != {'fields'}:
        raise ValueError('Supply a fields object with the names and values to fill.')
    fields = data['fields']
    if not isinstance(fields, dict) or not 1 <= len(fields) <= MAX_FORM_VALUES:
        raise ValueError(f'Supply between 1 and {MAX_FORM_VALUES} named fields.')
    for name, value in fields.items():
        if not isinstance(name, str) or not name or len(name) > 160 or CONTROL.search(name):
            raise ValueError('Field names must be printable and no more than 160 characters.')
        if not pdf and not FIELD.fullmatch(name):
            raise ValueError(f'Invalid Word placeholder name {name!r}.')
        if not (pdf and type(value) is bool):
            _text(value, f'The value for {name}')
    if sum(len(value) for value in fields.values() if isinstance(value, str)) > MAX_TOTAL_CHARS:
        raise ValueError('The field values contain too much text for one document.')
    if not pdf:
        # python-docx writes one break per CR or LF. Keep a CRLF pair as a single line break.
        return {key: value.replace('\r\n', '\n').replace('\r', '\n') for key, value in fields.items()}
    return fields


_W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_M = '{http://schemas.openxmlformats.org/officeDocument/2006/math}'
_WORD_MARKERS = {_W + name for name in ('proofErr', 'bookmarkStart', 'bookmarkEnd', 'permStart', 'permEnd',
                                        'commentRangeStart', 'commentRangeEnd')}
_WORD_WRAPPERS = {_W + name for name in ('sdt', 'sdtContent', 'customXml', 'ins', 'moveTo')}


def _word_revision(node):
    """Word can wrap changed text or mark a whole row or cell in its current properties."""
    if node.tag in (_W + 'del', _W + 'moveFrom'):
        return 'deleted'
    if node.tag in (_W + 'ins', _W + 'moveTo'):
        return 'inserted'
    if node.tag == _W + 'tr':
        props, deleted, inserted = node.find(_W + 'trPr'), 'del', 'ins'
    elif node.tag == _W + 'tc':
        props, deleted, inserted = node.find(_W + 'tcPr'), 'cellDel', 'cellIns'
    else:
        return None
    if props is not None:
        if props.find(_W + deleted) is not None:
            return 'deleted'
        if props.find(_W + inserted) is not None:
            return 'inserted'
    return None


def _word_parts(document):
    """The main story, each distinct header/footer and the notes referenced by the document."""
    from docx.oxml import parse_xml

    yield '', document.element.body
    seen = set()
    for section in document.sections:
        for label, part in (('Header', section.header), ('First page header', section.first_page_header),
                            ('Even page header', section.even_page_header), ('Footer', section.footer),
                            ('First page footer', section.first_page_footer), ('Even page footer', section.even_page_footer)):
            if not part.is_linked_to_previous and part.part.partname not in seen:
                seen.add(part.part.partname)
                yield label, part._element
    for rel in document.part.rels.values():
        kind = rel.reltype.rsplit('/', 1)[-1]
        if kind in ('footnotes', 'endnotes') and not rel.is_external:
            note = kind[:-1]
            refs = {ref.get(_W + 'id') for ref in document.element.iter(_W + note + 'Reference')
                    if not any(_word_revision(p) == 'deleted' or p.tag == _W + 'r' and _hidden_run(p)
                               for p in ref.iterancestors())}
            if refs:
                for element in parse_xml(rel.target_part.blob).iter(_W + note):
                    if (index := element.get(_W + 'id')) in refs:
                        yield f'{note.title()} {index}', element


def _word_math(node):
    """Linear OMML. Retain the arguments of unfamiliar constructs as labelled groups."""
    kind = node.tag[len(_M):]
    if kind == 't':
        return node.text or ''
    if kind.endswith('Pr'):
        return ''
    parts = [_word_math(child) for child in node if isinstance(child.tag, str) and child.tag.startswith(_M)
             and not child.tag.endswith('Pr')]
    if kind in ('oMath', 'oMathPara', 'r', 'e', 'num', 'den', 'sup', 'sub', 'deg'):
        return ''.join(parts)
    patterns = {'f': '({})/({})', 'sSup': '({})^({})', 'sSub': '({})_({})', 'sSubSup': '({})_({})^({})'}
    if kind in patterns and len(parts) == patterns[kind].count('{}'):
        return patterns[kind].format(*parts)
    if kind == 'rad' and parts and not any(parts[:-1]):
        return '√(' + parts[-1] + ')'
    # Operators and delimiters live in the object's properties rather than its text runs.
    # Omitting them makes a sum and a product over the same arguments indistinguishable.
    props = node.find(_M + kind + 'Pr')
    if props is not None:
        signs = [child.get(_M + 'val', '') for child in props
                 if child.tag in (_M + 'chr', _M + 'begChr', _M + 'sepChr', _M + 'endChr')]
        if signs:
            kind += '[' + ''.join(signs) + ']'
    return kind + '(' + ', '.join(parts) + ')'


def _hidden_run(run):
    hidden = run.find(_W + 'rPr/' + _W + 'vanish')
    return hidden is not None and hidden.get(_W + 'val') not in ('0', 'false', 'off')


def _word_text(element, warnings):
    """Read the current text, including cached field results, without executing fields or reading deleted text."""
    def visible(node):
        tag = node.tag
        if not isinstance(tag, str) or tag in (_W + 'instrText', _W + 'delText') or _word_revision(node) == 'deleted':
            return ''
        if tag == _W + 't':
            return node.text or ''
        if tag in (_M + 'oMath', _M + 'oMathPara'):
            warnings.add('Word equations are shown in linear form. Check their notation in the original.')
            return '[equation: ' + _word_math(node) + ']'
        if tag == _W + 'sym':
            warnings.add('Word symbols use font-specific codes. Check the glyphs in the original.')
            return f"[symbol: {node.get(_W + 'font', '')} {node.get(_W + 'char', '')}]"
        if tag in (_W + 'footnoteReference', _W + 'endnoteReference'):
            return f"[{tag[len(_W):].removesuffix('Reference')} {node.get(_W + 'id', '')}]"
        if tag in (_W + 'fldSimple', _W + 'fldChar') or tag == _W + 'r' and node.find(_W + 'fldChar') is not None:
            warnings.add('Word fields show saved results only. Missing or outdated results are not recalculated.')
        if tag == _W + 'pPr':
            if node.find(_W + 'numPr') is not None:
                warnings.add('Automatic list numbering is not reproduced in the text preview.')
            return ''  # A tab stop in the paragraph style is not an actual tab in its text.
        if tag == _W + 'tbl':
            warnings.add('Nested tables are shown as text inside their parent cell.')
        if tag in (_W + 'drawing', _W + 'pict'):
            warnings.add('Images and drawing layout are omitted from this text preview.')
        if tag == _W + 'txbxContent':
            warnings.add('Text boxes are shown at their anchors, not at their printed positions.')
        if tag.endswith('}AlternateContent'):
            return visible(node[0]) if len(node) else ''  # Choice and Fallback describe the same object.
        if tag in (_W + 'sdtPr', _W + 'rPr', _W + 'sectPr', _W + 'trPr', _W + 'tcPr'):
            return ''
        if tag == _W + 'r' and _hidden_run(node):
            return ''
        if not len(node):
            return {_W + 'tab': '\t', _W + 'ptab': '\t', _W + 'br': '\n', _W + 'cr': '\n', _W + 'noBreakHyphen': '-',
                    _W + 'softHyphen': '\u00ad'}.get(tag, '')
        sep = ' | ' if tag == _W + 'tr' else '\n' if tag in (_W + 'tc', _W + 'tbl', _W + 'txbxContent') else ''
        text = sep.join(filter(None, (visible(child) for child in node)))
        return '\n' + text + '\n' if tag == _W + 'txbxContent' and text else text

    return visible(element)


def _word_paragraphs(document):
    """Visit current paragraphs in document order, retaining field boundaries across paragraphs."""
    def paragraphs(parent, editable=True):
        for child in parent:
            change = _word_revision(child)
            if change == 'deleted':
                continue
            if child.tag == _W + 'p':
                yield child, editable
            elif child.tag in (_W + 'tbl', _W + 'tr', _W + 'tc'):
                yield from paragraphs(child, editable and not change)
            elif child.tag in _WORD_WRAPPERS:
                yield from paragraphs(child, False)

    for _, part in _word_parts(document):
        if part.tag in (_W + 'body', _W + 'hdr', _W + 'ftr'):
            fields = []
            for paragraph, editable in paragraphs(part):
                yield paragraph, list(_run_groups(paragraph, fields, editable))


def _run_groups(paragraph, fields, editable):
    """Only direct visible text is editable. Field delimiters apply even in hidden or read-only runs."""
    group = []
    for run in paragraph:
        if run.tag in _WORD_MARKERS:
            continue
        direct = run.tag == _W + 'r'
        writable = editable and direct and not _hidden_run(run)
        if not writable and group:
            yield group
            group = []
        if not direct:
            if run.tag in _WORD_WRAPPERS or run.tag in (_W + 'hyperlink', _W + 'smartTag'):
                yield from _run_groups(run, fields, False)
            continue
        for child in run:
            if child.tag in (_W + 'rPr', _W + 'lastRenderedPageBreak'):
                continue
            if child.tag == _W + 'fldChar':
                kind = child.get(_W + 'fldCharType')
                if kind == 'begin':
                    fields.append(child)
                elif kind == 'end' and fields:
                    fields.pop()
            elif writable and not fields and child.tag in (_W + 't', _W + 'noBreakHyphen', _W + 'tab'):
                group.append(child)
                continue
            if group:
                yield group
                group = []
    if group:
        yield group


def _replace_word_runs(nodes, fields):
    """Change only the matched text. Leave formatting, page markers, hyphens and drawings at their original positions."""
    from docx.oxml import OxmlElement
    from bisect import bisect_right

    values = [str(node) for node in nodes]
    offsets, end = [], 0
    for text in values:
        offsets.append(end)
        end += len(text)
    replaced = Counter()
    for match in reversed(list(PLACEHOLDER.finditer(''.join(values)))):
        name = match[1]
        if name not in fields:
            continue
        first = bisect_right(offsets, match.start()) - 1
        last = bisect_right(offsets, match.end() - 1) - 1
        before = values[first][:match.start() - offsets[first]]
        after = values[last][match.end() - offsets[last]:]
        values[first] = before + fields[name] + (after if first == last else '')
        if first != last:
            values[first + 1:last] = [''] * (last - first - 1)
            values[last] = after
        replaced[name] += 1
    for node, value in zip(nodes, values):
        if value != str(node):
            # Let python-docx encode whitespace, tabs and line breaks in the original run.
            replacement = OxmlElement('w:r')
            replacement.text = value
            parent = node.getparent()
            index = parent.index(node)
            parent[index:index + 1] = list(replacement)
    return replaced


def _word_children(parent, *tags):
    """Controls and tracked insertions can wrap blocks, whole rows or individual cells."""
    for node in parent:
        if node.tag in tags:
            if _word_revision(node) != 'deleted':
                yield node
        elif node.tag in _WORD_WRAPPERS:
            yield from _word_children(node, *tags)


def _word_rows(table):
    """A physical cell contributes its text once. Keep the logical grid and merge anchors across preview pages."""
    rows, previous = [], {}
    for number, row in enumerate(_word_children(table, _W + 'tr'), 1):
        col, active, cells, spans = row.grid_before + 1, {}, [], []
        for cell in _word_children(row, _W + 'tc'):
            width = cell.grid_span
            if width < 1 or col < 1 or col + width - 1 > MAX_COLUMNS:
                raise ValueError('Invalid Word table column span.')
            if cell.vMerge == 'continue' and col in previous:
                span = previous[col]
                span[3] = number
                active[col] = span
                spans.append(span)
            else:
                cells.append((col, cell))
                if width > 1 or cell.vMerge == 'restart':
                    span = [col, number, col + width - 1, number]
                    spans.append(span)
                    if cell.vMerge == 'restart':
                        active[col] = span
            col += width
        rows.append((cells, col - 1 + row.grid_after, spans))
        previous = active
    for cells, width, spans in rows:
        if not 0 <= width <= MAX_COLUMNS:
            raise ValueError('Invalid Word table width.')
        merges = [f'{_column_name(a)}{b}:{_column_name(c)}{d}' for a, b, c, d in spans if a != c or b != d]
        yield cells, width, merges


def _word_blocks(document):
    location = 0
    for label, part in _word_parts(document):
        for block in _word_children(part, _W + 'p', _W + 'tbl'):
            location += 1
            if block.tag == _W + 'p':
                yield location, label, None, block
            else:
                for row_number, row in enumerate(_word_rows(block), 1):
                    yield location, label, row_number, row


def _word_preview(document, offset, page=PAGE_ROWS, chars=PAGE_CHARS, *, inventory=False):
    from docx.text.paragraph import Paragraph

    paragraphs, locations, styles, tables = [], [], [], {}
    seen, warnings = Counter(), set()
    start, used, count, more = offset, 0, 0, False
    for location, label, row_number, value in _word_blocks(document):
        if row_number is None:
            item = _word_text(value, warnings)
            if not item.strip():
                continue
            if label:
                item = f'[{label}] ' + item
            texts = [item]
        else:
            cells, width, merges = value
            texts = [_word_text(cell, warnings) for col, cell in cells]
        if inventory:
            seen.update(match[1] for text in texts for match in PLACEHOLDER.finditer(text))
        if more:
            continue
        if offset:
            offset -= 1
            continue
        if row_number is not None:
            item = [None] * width
            for (col, _), text in zip(cells, texts):
                item[col - 1] = text
        used += len(json.dumps(item, ensure_ascii=False))
        if count == page or count and used > chars:
            more = True
            if not inventory:
                break
            continue
        if row_number is None:
            paragraphs.append(item)
            locations.append(location)
            style = Paragraph(value, document).style
            styles.append(getattr(style, 'name', '') or '')
            if style is not None and style.element.find(_W + 'pPr/' + _W + 'numPr') is not None:
                warnings.add('Automatic list numbering is not reproduced in the text preview.')
        else:
            table = tables.setdefault(location, {'block': location, 'start_row': row_number, 'rows': []})
            if label:
                table['source'] = label
            if merges:
                table.setdefault('merges', {}).update(dict.fromkeys(merges))
            table['rows'].append(item)
        count += 1
    result = {'paragraphs': paragraphs, 'paragraph_blocks': locations, 'paragraph_styles': styles,
              'tables': list(tables.values())}
    for table in result['tables']:
        if 'merges' in table:
            table['merges'] = list(table['merges'])
    if more:
        result['next_offset'] = start + count
    if seen:
        fillable = Counter(match[1] for _, groups in _word_paragraphs(document) for nodes in groups
                           for match in PLACEHOLDER.finditer(''.join(map(str, nodes))))
        result['placeholders'] = [{'name': name, 'count': total, **({'fillable': False} if not fillable[name] else {}),
                                   **({'fillable_count': fillable[name]} if fillable[name] != total else {})}
                                  for name, total in islice(seen.items(), MAX_FORM_VALUES)]
        if len(seen) > MAX_FORM_VALUES:
            warnings.add(f'Only the first {MAX_FORM_VALUES} of {len(seen)} placeholder names are listed. '
                         'Read the remaining text for other names.')
    if warnings:
        result['warnings'] = sorted(warnings)
    return result


def _read_word(path, offset, page, chars):
    validate_ooxml(path, '.docx')
    document = _library('docx').Document(path)
    return _word_preview(document, offset, page, chars, inventory=not offset)


def _write_word(destination, template, fields):
    validate_ooxml(template, '.docx')
    docx = _library('docx')
    document = docx.Document(template)
    counts, expected = Counter(), {}
    for index, (paragraph, groups) in enumerate(_word_paragraphs(document)):
        changes = Counter()
        for nodes in groups:
            changes.update(_replace_word_runs(nodes, fields))
        if changes:
            expected[index] = _word_text(paragraph, set())
            counts.update(changes)
    missing = fields.keys() - counts.keys()
    if missing:
        listed = _word_preview(document, 0, inventory=True).get('placeholders', [])
        locked = {item['name'] for item in listed if item.get('fillable') is False}
        raise ValueError('Word placeholders not found: ' + ', '.join(sorted(missing - locked)) + '. '
                         'Use the exact names the template lists.' if missing - locked else
                         'These placeholders cannot be filled safely in the template: ' + ', '.join(sorted(missing))
                         + '. Leave them out and report them.')
    document.save(destination)
    validate_ooxml(destination, '.docx')
    reopened = docx.Document(destination)
    checked = {i: _word_text(p, set()) for i, (p, _) in enumerate(_word_paragraphs(reopened)) if i in expected}
    if checked != expected:
        raise ValueError('The generated document did not preserve the filled text.')
    result = _word_preview(reopened, 0, inventory=True)
    left = [item['name'] for item in result.pop('placeholders', [])]
    # This is the saved card, not an inspection response. A paragraph or
    # table row may itself exceed the persistent metadata envelope.
    def shorten(text):
        value = _short(text)
        if value != text:
            result['preview_shortened'] = True
        return value
    result['paragraphs'] = [shorten(text) for text in result['paragraphs']]
    for table in result['tables']:
        table['rows'] = [[shorten(text) for text in row] for row in table['rows']]
    result.update(fields=[{'name': name, 'value': _short(value), 'count': counts[name]} for name, value in fields.items()])
    if left:
        result.setdefault('warnings', []).append('Placeholders still visible in the document: ' + ', '.join(sorted(left)[:MAX_FIELDS]) + '.')
    return result


def _column_name(column):
    letters = ''
    while column:
        column, position = divmod(column - 1, 26)
        letters = chr(ord('A') + position) + letters
    return letters


def _cell_coordinates(cell):
    match = CELL.fullmatch(cell)
    if not match:
        raise ValueError('Select cells using A1 notation, for example B2:F20.')
    column = 0
    for letter in match[1].upper():
        column = 26 * column + ord(letter) - ord('A') + 1
    row = int(match[2])
    if row > MAX_ROWS or column > MAX_COLUMNS:
        raise ValueError('The requested cell is outside spreadsheet dimensions.')
    return row, column


def _table_range(cell_range, width, height):
    if cell_range is None:
        return 1, 1, height, min(width, PAGE_COLUMNS)
    if not isinstance(cell_range, str) or len(cell_range) > 35:
        raise ValueError('Select cells using A1 notation, for example B2:F20.')
    first, _, last = cell_range.strip().partition(':')
    top, left = _cell_coordinates(first)
    bottom, right = _cell_coordinates(last or first)
    if bottom < top or right < left or right - left + 1 > PAGE_COLUMNS:
        raise ValueError(f'Select an ascending range of at most {PAGE_COLUMNS} columns.')
    return top, left, min(bottom, height), right


def _table_preview(name, rows, left, start, width):
    view = {'name': name, 'rows': rows, 'start_row': start}
    if rows:
        view['range'] = f'{_column_name(left)}{start}:{_column_name(left + width - 1)}{start + len(rows) - 1}'
    return view


def page_for(result_chars):
    """Rows and characters of one page for a reader whose tool replies hold ``result_chars`` characters.

    Every workspace tool sizes its reply from the model's context (tools.result_budget, on the workspace as
    result_chars). The default page here is a reply of the default size; a larger reply holds as many such
    pages as fit, so a short table arrives whole."""
    scale = max(1, (result_chars or PAGE_CHARS) // PAGE_CHARS)
    return {'rows': PAGE_ROWS * scale, 'chars': PAGE_CHARS * scale}


def _fit_rows(rows, chars):
    """The leading rows whose text fits one page (always at least one)."""
    used = 0
    for count, row in enumerate(rows):
        used += len(json.dumps(row, ensure_ascii=False, default=str))
        if used > chars and count:
            return count
    return len(rows)


def _continues(view, last, next_offset):
    """Tell the reader plainly that a table goes on: a figure computed from one page is not the table's."""
    view['last_row'] = last
    first, shown = view['start_row'], view['start_row'] + len(view['rows']) - 1
    return (f'This page holds rows {first} to {shown} of {last}. Read the remaining rows (offset {next_offset}) '
            'before computing or stating anything about the whole table.')


def _numeric_columns(rows, left, start, *, selected):
    """Describe the exact cells used. Never silently omit blanks, mixed data or formula results."""
    summaries = {}
    # A number in the first row could itself be a heading. Include it only
    # when the caller selected a range starting with a row of numbers.
    numeric_start = selected and bool(rows) and all(type(cell.value) in (int, float) for cell in rows[0])
    for number, cells in enumerate(zip(*rows), left):
        heading = int(cells[0].data_type in ('s', 'inlineStr') and bool(cells[0].value))
        if not heading and not numeric_start:
            continue
        values = [cell.value for cell in cells[heading:]]
        if len(values) < 2 or any(type(v) not in (int, float) or not math.isfinite(v) for v in values):
            continue
        column = _column_name(number)
        try:
            stats = {'count': len(values), 'sum': math.fsum(values), 'mean': statistics.mean(values),
                     'sample_sd': statistics.stdev(values), 'population_sd': statistics.pstdev(values)}
        except OverflowError:
            continue  # Numeric extremes must not prevent reading the original cells.
        if all(math.isfinite(v) for v in stats.values()):
            summaries[f'{column}{start + heading}:{column}{start + len(cells) - 1}'] = stats
    return summaries


def _open_workbook(path, *, data_only=False):
    """Keep inline and shared strings in the same form until reading a cell."""
    from openpyxl.cell.text import Text
    from openpyxl.reader.excel import ExcelReader
    from openpyxl.xml.constants import SHARED_STRINGS, SHEET_MAIN_NS
    from openpyxl.xml.functions import iterparse

    class Reader(ExcelReader):
        def read_strings(self):
            # openpyxl otherwise removes every occurrence of 'x005F_' from
            # shared strings, including ordinary text and escaped underscores.
            part = self.package.find(SHARED_STRINGS)
            if part is not None:
                with self.archive.open(part.PartName.lstrip('/')) as source:
                    for _, node in iterparse(source):
                        if node.tag == f'{{{SHEET_MAIN_NS}}}si':
                            self.shared_strings.append(Text.from_tree(node).content)
                            node.clear()

    reader = Reader(path, read_only=True, data_only=data_only, keep_links=False)
    try:
        reader.read()
    except Exception:
        reader.archive.close()
        raise
    return reader.wb


# Consume quoted escapes and UTF-16 pairs together, before matching individual code units.
_EXCEL_ESCAPE = re.compile(r'_x005[Ff]_(x[0-9A-Fa-f]{4}_)'
                           r'|_x([Dd][89ABab][0-9A-Fa-f]{2})__x([Dd][C-Fc-f][0-9A-Fa-f]{2})_'
                           r'|_x([0-9A-Fa-f]{4})_')


def _excel_character(match):
    quoted, high, low, single = match.groups()
    if quoted:
        return '_' + quoted
    if high:
        return bytes.fromhex(high + low).decode('utf-16-be')
    unit = int(single, 16)
    # A lone surrogate has no Unicode value. Preserve the exact source spelling.
    return match[0] if 0xD800 <= unit <= 0xDFFF else chr(unit)


def _workbook_value(cell):
    value = cell.value
    if cell.data_type == 's' and isinstance(value, str) and '_x' in value:
        value = _EXCEL_ESCAPE.sub(_excel_character, value)
    return _short(value, None)


def _sheet_layout(worksheet, top, left, bottom, right):
    """Stream actual dimensions and visible merges, absent from openpyxl's read-only API."""
    from xml.parsers.expat import ParserCreate
    from openpyxl.xml.constants import SHEET_MAIN_NS

    row_tag, cell_tag, merge_tag = (SHEET_MAIN_NS + '}' + tag for tag in ('row', 'c', 'mergeCell'))
    row = column = height = 0
    width = worksheet.max_column or 1
    merges = {}

    def start(tag, attrs):
        nonlocal row, column, height, width
        if tag == row_tag:
            row = int(float(attrs['r'])) if 'r' in attrs else row + 1
            column = 0
        elif tag == cell_tag:
            column = _cell_coordinates(attrs['r'])[1] if 'r' in attrs else column + 1
            height, width = max(height, row), max(width, column)
        elif tag == merge_tag:
            first, _, last = attrs['ref'].partition(':')
            r1, c1 = _cell_coordinates(first)
            r2, c2 = _cell_coordinates(last or first)
            height, width = max(height, r2), max(width, c2)
            if r1 <= bottom and r2 >= top and c1 <= right and c2 >= left:
                anchor = max(top, r1), max(left, c1)
                if anchor in merges or r1 > r2 or c1 > c2:
                    raise ValueError('The worksheet has invalid or overlapping merged cells.')
                merges[anchor] = f'{_column_name(c1)}{r1}:{_column_name(c2)}{r2}'

    def reject_doctype(*args):
        raise ValueError('Office XML must not declare a document type.')

    parser = ParserCreate(namespace_separator='}')
    parser.StartDoctypeDeclHandler = reject_doctype
    parser.StartElementHandler = start
    with worksheet._get_source() as source:
        parser.ParseFile(source)
    return min(MAX_ROWS, height), min(MAX_COLUMNS, width), merges


def _read_workbook(path, sheet, cell_range, offset, page, chars=PAGE_CHARS, *, column_offset=0):
    if type(column_offset) is not int or not 0 <= column_offset < MAX_COLUMNS:
        raise ValueError('Supply a nonnegative column_offset within the spreadsheet.')
    if column_offset and cell_range is not None:
        raise ValueError('Select a cell range or a column offset, not both.')
    validate_ooxml(path, '.xlsx')
    _library('openpyxl')
    from openpyxl.cell.read_only import EMPTY_CELL

    book = _open_workbook(path)
    try:
        names = [worksheet.title for worksheet in book.worksheets]  # chart sheets have no cells
        if not names:
            raise ValueError('This workbook has no worksheet to read.')
        name = names[0] if sheet is None else sheet
        if name not in names:
            raise ValueError('Workbook sheet not found. Available sheets: ' + ', '.join(names[:30]) + '.')
        worksheet = book[name]
        top, left, bottom, right = _table_range(cell_range, PAGE_COLUMNS, MAX_ROWS)
        left, right = left + column_offset, min(MAX_COLUMNS, right + column_offset)
        start = top + offset
        height, columns, merges = _sheet_layout(worksheet, start, left, min(start + page - 1, bottom), right)
        if cell_range is None:
            if left > columns:
                raise ValueError('The column offset is beyond the end of the worksheet.')
            right = min(right, columns)
        width = right - left + 1
        last = min(height, bottom)
        end = min(start + page - 1, last)
        raw = []
        if start <= end:
            raw = list(worksheet.iter_rows(min_row=start, max_row=end, min_col=left, max_col=right))
            # A merge may extend past the last physical row in the XML.
            raw.extend([(EMPTY_CELL,) * width] * (end - start + 1 - len(raw)))
        page = _fit_rows([[cell.value for cell in row] for row in raw], chars)
        rows, formulas = [], []
        for row_number, row in enumerate(raw[:page], start):
            values = []
            for column, cell in enumerate(row, left):
                if cell.data_type == 'f':
                    formulas.append({'cell': f'{_column_name(column)}{row_number}',
                                     'formula': cell.value if isinstance(cell.value, str) else getattr(cell.value, 'text', None) or '(complex formula)',
                                     'cached_value': None})
                    values.append(None)
                else:
                    values.append(_workbook_value(cell))
            rows.append(values)
        if formulas:
            cached = _open_workbook(path, data_only=True)
            try:
                cells = {field['cell']: field for field in formulas}
                cache_rows = cached[name].iter_rows(min_row=start, max_row=start + len(rows) - 1,
                                                     min_col=left, max_col=right)
                for values, cache_row in zip(rows, cache_rows):
                    for index, cell in enumerate(cache_row):
                        field = cells.get(getattr(cell, 'coordinate', None))
                        if field is not None:
                            field['cached_value'] = values[index] = _workbook_value(cell)
            finally:
                cached.close()
        view = _table_preview(name, rows, left, start, width)
        if merges:
            view['merges'] = [ref for (row, _), ref in merges.items() if row < start + page]
        result = {'sheet_names': names, 'sheets': [view]}
        if cell_range is None:
            result.update(column_offset=column_offset, column_count=columns)
            if right < columns:
                result['next_column_offset'] = right
        if formulas:
            result['formulas'] = formulas
            result['warnings'] = [SAVED_RESULTS]
        if start + page <= last:
            result['next_offset'] = offset + page
            view['last_row'] = last
        elif not offset and not column_offset and 'next_column_offset' not in result and not formulas and not merges:
            # Only complete selections, within the same preview allowance. No second worksheet read.
            stats = _numeric_columns(raw, left, start, selected=cell_range is not None)
            if stats and len(json.dumps({**result, 'numeric_columns': stats}, ensure_ascii=False)) <= chars:
                result['numeric_columns'] = stats
        return result
    finally:
        book.close()


def _csv_delimiter(text):
    """The separator that splits the first lines into the same number (at least two) of columns.

    csv.Sniffer also guesses the quote character and takes apostrophes in ordinary
    text for quotes; CSV files quote with the double quote.
    """
    sample = text[:16_384].splitlines()[:25]
    best = (0, 0), ','
    for delimiter in ',;\t':
        try:
            widths = Counter(len(row) for row in csv.reader(sample, delimiter=delimiter) if row)
        except csv.Error:
            continue
        columns, lines = max(widths.items(), key=lambda item: (item[1], item[0]), default=(1, 0))
        if columns > 1 and (lines, columns) > best[0]:
            best = (lines, columns), delimiter
    return best[1]


def _read_csv(path, cell_range, offset, page, chars=PAGE_CHARS):
    from .tools import decode_text

    text, _ = decode_text(path.read_bytes(), path.name)
    reader = csv.reader(io.StringIO(text, newline=''), delimiter=_csv_delimiter(text), strict=True)
    top, left, bottom, right = _table_range(cell_range, PAGE_COLUMNS, 1_048_576)
    start = top + offset
    rows, width, last, wide, used = [], 1, 0, False, 0
    try:
        for number, row in enumerate(reader, 1):
            if number < start:
                continue
            if number > bottom:
                break
            last = number
            if len(rows) >= page:
                continue  # past this page: only counted
            values = row[left - 1:right]
            used += len(json.dumps(values, ensure_ascii=False))
            if used > chars and rows:
                page = len(rows)
                continue
            rows.append(values)
            width = max(width, len(values))
            wide |= len(row) > PAGE_COLUMNS
    except csv.Error as exc:
        raise ValueError('The CSV has unbalanced quotes or an oversized field. read_file shows its raw lines.') from exc
    result = {'sheets': [_table_preview(path.stem, rows, left, start, width)]}
    warnings = []
    if rows and last > start + len(rows) - 1:
        result['next_offset'] = offset + len(rows)
        warnings.append(_continues(result['sheets'][0], last, offset + len(rows)))
    if wide and cell_range is None:
        warnings.append(f'Showing the first {PAGE_COLUMNS} columns. Request a cell range to read other columns.')
    if warnings:
        result['warnings'] = warnings
    return result


def _workbook_data(data):
    if not isinstance(data, dict) or set(data) - {'headers', 'rows', 'sum_columns', 'sheet', 'total_label', 'chart'}:
        raise ValueError('A workbook needs headers and rows, with optional sum_columns, total_label, sheet and chart.')
    if 'chart' in data and type(data['chart']) is not bool:
        raise ValueError('The chart selection must be a boolean.')
    if 'total_label' in data and not _text(data['total_label'], 'Total label', MAX_CELL_CHARS).strip():
        raise ValueError('The total label must be nonempty.')
    headers, rows = data.get('headers'), data.get('rows')
    sums, name = data.get('sum_columns', []), data.get('sheet', 'Sheet1')
    if not isinstance(headers, list) or not 1 <= len(headers) <= MAX_COLUMNS:
        raise ValueError(f'Provide between 1 and {MAX_COLUMNS} column headers.')
    for header in headers:
        _text(header, 'Column header', MAX_CELL_CHARS)
    if not all(header.strip() for header in headers) or len(headers) != len(set(headers)):
        raise ValueError('Column headers must be nonempty and distinct.')
    capacity = MAX_ROWS - 1 - bool(sums)
    if not isinstance(rows, list) or not 1 <= len(rows) <= capacity:
        raise ValueError(f'Supply between 1 and {capacity} workbook data rows.')
    _text(name, 'Sheet name', 31)
    if (not name.strip() or re.search(r'[\[\]:*?/\\]', name) or name.startswith("'") or name.endswith("'")
            or name.casefold() == 'history'):
        raise ValueError('Supply a valid Excel sheet name.')
    if not isinstance(sums, list) or any(not isinstance(header, str) or header not in headers for header in sums):
        raise ValueError('Each sum column must be an exact column header.')
    if len(set(sums)) != len(sums):
        raise ValueError('Each sum column may appear once.')
    for row in rows:
        if not isinstance(row, list) or len(row) != len(headers):
            raise ValueError('Every row must have exactly the same number of cells as headers.')
        for value in row:
            if isinstance(value, str):
                _text(value, 'Workbook cell', MAX_CELL_CHARS)
            elif type(value) in (int, float):
                if (not -10**15 <= value <= 10**15 or not math.isfinite(value)
                        or value and abs(value) < sys.float_info.min):
                    raise ValueError('Workbook numbers must be finite Excel numbers of magnitude at most 10^15.')
                if len(Decimal(str(value)).normalize().as_tuple().digits) > 15:
                    raise ValueError('Workbook numbers may have up to 15 significant digits.')
            elif value is not None and type(value) is not bool:
                raise ValueError('Workbook cells must be text, numbers, booleans, or null.')
    size = 0
    for part in json.JSONEncoder(ensure_ascii=False, allow_nan=False).iterencode(data):
        size += len(part.encode('utf-8'))
        if size > WORKBOOK_BYTES:
            raise ValueError(f'The editable workbook data exceeds {WORKBOOK_BYTES} bytes.')
    return headers, rows, name, sums


def _write_workbook(destination, data):
    headers, rows, name, sums = _workbook_data(data)
    total_label = data.get('total_label', 'Σ')
    totals = {}
    columns = {name: index for index, name in enumerate(headers)}
    for header in sums:
        column = columns[header]
        values = [row[column] for row in rows if row[column] is not None]
        if not values or any(type(value) not in (int, float) for value in values):
            raise ValueError(f'The {header!r} sum column requires numeric cells or blanks.')
        # Native numeric cells are floating point. Compute the displayed/cache total
        # independently in decimal and reject totals outside its supported precision.
        with localcontext() as decimal:
            decimal.prec = 350
            total = sum((Decimal(str(value)) for value in values), Decimal(0))
            if len(total.normalize().as_tuple().digits) > 15 or total and abs(total) < Decimal(str(sys.float_info.min)):
                raise ValueError(f'The {header!r} total exceeds Excel precision.')
        totals[column] = total
    xlsxwriter = _library('xlsxwriter')
    formulas = {}
    with xlsxwriter.Workbook(destination, {'tmpdir': str(destination.parent), 'constant_memory': True,
                                          'strings_to_formulas': False,
                                          'strings_to_urls': False}) as book:
        sheet = book.add_worksheet(name)
        bold = book.add_format({'bold': True})
        # Only the writer creates formulas. XlsxWriter can interpret even an array
        # formula in braces when strings_to_formulas is off, so type all text explicitly.
        for column, header in enumerate(headers):
            sheet.write_string(0, column, header, bold)
        for row_number, row in enumerate(rows, 1):
            for column, value in enumerate(row):
                if isinstance(value, str):
                    sheet.write_string(row_number, column, value)
                else:
                    sheet.write(row_number, column, value)
        sheet.freeze_panes(1, 0)
        sheet.set_column(0, len(headers) - 1, 19)
        if totals:
            label_column = next((column for column in range(len(headers)) if column not in totals), None)
            if label_column is not None:
                sheet.write_string(len(rows) + 1, label_column, total_label, bold)
            for column, value in totals.items():
                letter = _column_name(column + 1)
                cell = f'{letter}{len(rows) + 2}'
                formula = f'=SUM({letter}2:{letter}{len(rows) + 1})'
                sheet.write_formula(len(rows) + 1, column, formula, bold, float(value))
                formulas[cell] = (formula, value)
    validate_ooxml(destination, '.xlsx')
    openpyxl = _library('openpyxl')
    for data_only in (False, True):
        reopened = openpyxl.load_workbook(destination, read_only=True, data_only=data_only, keep_links=False)
        try:
            if formulas:
                last = len(rows) + 2
                values = next(reopened[name].iter_rows(min_row=last, max_row=last, values_only=True), ())
                for column, total in totals.items():
                    cell = f'{_column_name(column + 1)}{last}'
                    expected = float(total) if data_only else formulas[cell][0]
                    if column >= len(values) or values[column] != expected:
                        raise ValueError('The generated workbook did not preserve its checked formula or result.')
        finally:
            reopened.close()
    result = {'sheet_names': [name], 'sheets': [{'name': name, 'headers': headers,
              'rows': [[_short(value, 120) for value in row] for row in rows[:PREVIEW_ROWS]], 'start_row': 2}],
              'totals': [{'label': headers[column], 'value': format(total.normalize(), 'f'),
                          'cell': f'{_column_name(column + 1)}{len(rows) + 2}',
                          'formula': f'=SUM({_column_name(column + 1)}2:{_column_name(column + 1)}{len(rows) + 1})'}
                         for column, total in totals.items()],
              'row_count': len(rows), 'total_label': total_label, 'chart': data.get('chart', False)}
    # A wide data file can be perfectly valid but larger than the chat record.
    if len(json.dumps(result, ensure_ascii=False).encode()) > MAX_TOTAL_CHARS:
        result.update(sheets=[], totals=[], column_count=len(headers),
                      warnings=['The workbook is too large for a chat preview.'])
    return result


_LIMITED_COMMAND = '''
import os, resource, sys
limit = int(sys.argv[1])
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
resource.setrlimit(resource.RLIMIT_CPU, (25, 25))
os.execv(sys.argv[2], sys.argv[2:])
'''


def _process(command, *, directory, payload=None, seconds=20, output_size=MAX_FILE_BYTES):
    # Apply limits in the child before exec, away from the multithreaded GUI.
    argv = [sys.executable, '-I', '-c', _LIMITED_COMMAND, str(output_size), *map(str, command)]
    with tempfile.TemporaryFile(dir=directory) as output:
        try:
            result = subprocess.run(argv, input=payload or b'', cwd=directory, stdout=output,
                                    stderr=subprocess.DEVNULL, timeout=seconds, check=False)
        except subprocess.TimeoutExpired as exc:
            raise ValueError(f'{Path(command[0]).name} did not finish in {seconds} seconds.') from exc
        if result.returncode:
            raise ValueError(f'{Path(command[0]).name} could not process the PDF within the office limits.')
        output.seek(0)
        return output.read(output_size)


def _pdf_fields(reader):
    form = reader.root_object.get('/AcroForm')
    if form is None or '/XFA' in form.get_object():
        return {}, {}
    details, states = {}, {}
    for name, field in (reader.get_fields() or {}).items():
        kind = field.get('/FT')
        flags = int(field.get('/Ff', 0))
        current = field.get('/V')
        active = [str(state) for state in field.get('/_States_', []) if state != '/Off']
        if kind == '/Tx' and not flags & 1:
            details[name] = {'name': name, 'type': 'text', 'value': str(current) if current is not None else None}
        elif kind == '/Btn' and not flags & ((1 << 15) | (1 << 16) | 1) and len(active) == 1:
            details[name] = {'name': name, 'type': 'checkbox', 'value': current == active[0]}
            states[name] = active[0]
    return details, states


def _page_fields(page):
    """Full names of the form fields drawn on one page, in page order."""
    names = []
    for annotation in page.get('/Annots') or ():
        node = annotation.get_object()
        if node.get('/Subtype') != '/Widget':
            continue
        parts = []
        while node is not None and len(parts) < 32:
            if '/T' in node:
                parts.append(str(node['/T']))
            node = node.get('/Parent')
            node = node.get_object() if node is not None else None
        names.append('.'.join(reversed(parts)))
    return names


def _check_pdf_form_actions(reader):
    """Keep the source form's layout and passive links without cloning active content."""
    from pypdf.generic import ArrayObject, DictionaryObject, IndirectObject

    actions = {'/GoTo', '/GoToR', '/GoToE', '/Launch', '/Thread', '/URI', '/Sound', '/Movie',
               '/Hide', '/Named', '/SubmitForm', '/ResetForm', '/ImportData', '/JavaScript',
               '/SetOCGState', '/Rendition', '/Trans', '/GoTo3DView', '/RichMediaExecute'}
    attachments = {'/AF', '/EF', '/EmbeddedFiles', '/JS', '/JavaScript', '/XFA'}
    media = {'/FileAttachment', '/RichMedia', '/3D', '/Movie', '/Sound', '/Screen'}
    error = 'This PDF contains actions, embedded media, or attachments outside the supported simple AcroForm format.'
    pending, references, containers = [reader.root_object], set(), set()
    while pending:
        value = pending.pop()
        if isinstance(value, IndirectObject):
            key = value.idnum, value.generation
            if key in references:
                continue
            references.add(key)
            value = value.get_object()
            if isinstance(value, IndirectObject):
                raise ValueError(error)
        if not isinstance(value, (ArrayObject, DictionaryObject)) or id(value) in containers:
            continue
        containers.add(id(value))
        if isinstance(value, DictionaryObject):
            subtype = str(value['/Subtype']) if '/Subtype' in value else ''
            kind = str(value['/Type']) if '/Type' in value else ''
            if (attachments.intersection(value) or '/AA' in value
                    or subtype in media or kind == '/EmbeddedFile'):
                raise ValueError(error)
            if '/OpenAction' in value:
                opening = value['/OpenAction']
                if isinstance(opening, DictionaryObject) and ('/S' not in opening or opening['/S'] != '/GoTo'):
                    raise ValueError(error)
            action = str(value['/S']) if '/S' in value else ''
            if action in actions or kind == '/Action':
                if '/Next' in value or action not in ('/GoTo', '/URI'):
                    raise ValueError(error)
                if action == '/URI':
                    uri = str(value['/URI']) if '/URI' in value else ''
                    if urlsplit(uri).scheme not in ('http', 'https', 'mailto'):
                        raise ValueError(error)
            children = value.values()
        else:
            children = value
        if len(references) + len(containers) + len(pending) + len(children) > 50_000:
            raise ValueError('This PDF form is too complex to verify before filling.')
        pending.extend(children)


def _pdf_child(request):
    pypdf = _library('pypdf')
    reader = pypdf.PdfReader(request['source'])
    if reader.is_encrypted:
        raise ValueError('Encrypted PDF files are unsupported.')
    page_count = len(reader.pages)
    fields, states = _pdf_fields(reader)
    if request['operation'] == 'inspect':
        page = request['page']
        if not 1 <= page <= page_count:
            raise ValueError(f'Choose a PDF page from 1 to {page_count}.')
        source_text = ''
        if request['extract']:
            source_text = reader.pages[page - 1].extract_text() or ''
        listed = list(fields.values())
        preview = {'page_count': page_count, 'native_text': source_text[:MAX_TOTAL_CHARS],
                   'native_truncated': len(source_text) > MAX_TOTAL_CHARS, 'form_supported': bool(fields),
                   'field_count': len(fields)}
        # A Form XObject can contain nested images. Unknown resource types should
        # not make otherwise readable PDF text inaccessible.
        resources = reader.pages[page - 1].get('/Resources')
        resources = resources.get_object() if resources else None
        objects = resources.get('/XObject') if isinstance(resources, dict) else None
        objects = objects.get_object() if objects else None
        preview['has_images'] = isinstance(objects, dict) and any(
            isinstance(obj, dict) and obj.get('/Subtype') in ('/Image', '/Form')
            for obj in (ref.get_object() for ref in objects.values()))
        if len(listed) > MAX_FIELDS:
            # A long form is read page by page, like its text.
            on_page = _page_fields(reader.pages[page - 1])
            listed = [fields[name] for name in dict.fromkeys(on_page) if name in fields]
            preview['fields_page'] = page
        start = request.get('field_offset', 0)
        preview['fields'] = [{**field, 'value': _short(field['value'])} for field in listed[start:start + MAX_FIELDS]]
        if start + MAX_FIELDS < len(listed):
            preview['next_field_offset'] = start + MAX_FIELDS
        return preview

    if not fields:
        raise ValueError('This PDF has no supported editable AcroForm text fields or checkboxes.')
    _check_pdf_form_actions(reader)
    values = request['fields']
    missing = values.keys() - fields.keys()
    if missing:
        raise ValueError('Unsupported or unknown PDF form fields: ' + ', '.join(sorted(missing)) + '.')
    actual = {}
    for name, value in values.items():
        if name in states:
            if type(value) is not bool:
                raise ValueError(f'PDF checkbox {name!r} needs true or false.')
            actual[name] = states[name] if value else '/Off'
        else:
            if not isinstance(value, str):
                raise ValueError(f'PDF field {name!r} needs a text value.')
            actual[name] = value
    writer = pypdf.PdfWriter(clone_from=reader)
    writer.update_page_form_field_values(None, actual, auto_regenerate=False)
    writer.write(request['destination'])
    reopened = pypdf.PdfReader(request['destination'])
    saved, _ = _pdf_fields(reopened)
    if len(reopened.pages) != page_count or any(saved.get(name, {}).get('value') != value for name, value in values.items()):
        raise ValueError('The filled PDF did not preserve the page count and requested field values.')
    result = {'page_count': page_count, 'form_supported': True,
              'fields': [{**saved[name], 'value': _short(saved[name]['value'])} for name in values]}
    # The value is saved as given. Its drawn appearance uses the form's own font,
    # which for an ordinary form covers Western European text only.
    unusual = sorted({character for value in values.values() if isinstance(value, str) for character in value
                      if not _western(character)})
    if unusual:
        result['warnings'] = ['The form\'s font may not display these characters: ' + ' '.join(unusual[:20])
                              + '. Open the PDF to check the fields that use them.']
    return result


def _western(character):
    try:
        character.encode('cp1252')
    except UnicodeEncodeError:
        return False
    return True


def _pdf_process(path, directory, **request):
    output = _process([sys.executable, '-I', Path(__file__).resolve(), '--pdf-worker'], directory=directory,
                      payload=json.dumps({'source': str(path), **request}).encode('utf-8'), seconds=25)
    try:
        result = json.loads(output)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError('Could not read the PDF parser result.') from exc
    if 'error' in result:
        raise ValueError(result['error'])
    return result


def _ocr_page(path, page, directory):
    renderer, ocr = shutil.which('pdftoppm'), shutil.which('tesseract')
    if not renderer or not ocr:
        return '', ['Local OCR needs Poppler (pdftoppm) and Tesseract.']
    try:
        available = _process([ocr, '--list-langs'], directory=directory, seconds=5).decode('utf-8', 'replace').splitlines()
        languages = '+'.join(code for code in ('fra', 'eng') if code in available)
        if not languages:
            return '', ['Local OCR needs the French or English Tesseract language data.']
        image = directory / 'page'
        _process([renderer, '-f', page, '-l', page, '-singlefile', '-scale-to', '2400', '-png', path, image], directory=directory)
        data = _process([ocr, image.with_suffix('.png'), 'stdout', '-l', languages, 'tsv'], directory=directory, seconds=25)
    except ValueError as exc:
        return '', [f'Local OCR could not read this page. {exc}']
    lines, uncertain = {}, 0
    for row in csv.DictReader(io.StringIO(data.decode('utf-8', 'replace')), delimiter='\t', quoting=csv.QUOTE_NONE):
        word = (row.get('text') or '').strip()
        if not word:
            continue
        confidence = float(row.get('conf') or '-1')
        if confidence < 70:
            word = f'[? {word}]'
            uncertain += 1
        key = (row.get('block_num'), row.get('par_num'), row.get('line_num'))
        lines.setdefault(key, []).append(word)
    text = '\n'.join(' '.join(words) for words in lines.values())
    if not text:
        return '', ['This page has no text, and OCR found none in its image.']
    warnings = ['OCR text is an estimate. Check important dates and amounts against the original page.']
    if uncertain:
        warnings.append(f'{uncertain} low-confidence OCR words are marked [? …].')
    return text, warnings


def _read_pdf(path, page, offset, chars=PAGE_CHARS, *, field_offset=0, ocr=None):
    if page is None:
        page = 1
    if type(page) is not int or page < 1:
        raise ValueError('Choose a positive PDF page number.')
    poppler = shutil.which('pdftotext')
    with tempfile.TemporaryDirectory(prefix='square-office-pdf-') as name:
        directory = Path(name)
        info = _pdf_process(path, directory, operation='inspect', page=page, extract=not poppler,
                            field_offset=field_offset)
        text = info.pop('native_text')
        truncated = info.pop('native_truncated')
        if poppler:
            try:
                data = _process([poppler, '-f', page, '-l', page, '-layout', '-enc', 'UTF-8', path, '-'],
                                directory=directory, output_size=4 * 1024 * 1024)
                text = data.decode('utf-8', 'replace')
            except ValueError:
                fallback = _pdf_process(path, directory, operation='inspect', page=page, extract=True)
                text, truncated = fallback['native_text'], fallback['native_truncated']
        text = text.strip().replace('\x0c', '\n')
        warnings, method = [], 'native'
        # Scan the rendered page when it contains image content, even with a
        # native header. Keep both readings separate so discrepancies are visible.
        if ocr is True or ocr is None and (not text or info['has_images']):
            reading, warnings = _ocr_page(path, page, directory)
            if reading and text and reading.strip() != text:
                info['ocr_text'] = reading[offset:offset + chars]
                if len(reading) > offset + chars:
                    info['next_offset'] = offset + chars
            elif reading and not text:
                text, method = reading, 'ocr'
            if not reading and info['has_images']:
                warnings.append('Image content may be missing from the native text.')
        elif info['has_images']:
            warnings.append('Only the native text was read. Request ocr=true to inspect image content.')
        if truncated:
            warnings.append('Native text was truncated by the fallback PDF parser.')
        if 'next_field_offset' in info:
            warnings.append('More fields on this page. Use next_field_offset as field_offset with the same page.')
        if 'fields_page' in info and info['page_count'] > 1:
            warnings.append('Fields on other pages can be read by selecting those pages.')
        if not text:
            method = 'missing'
        info['pages'] = [{'number': page, 'text': text[offset:offset + chars], 'method': method,
                          'start_character': offset}]
        if len(text) > offset + chars:
            info['next_offset'] = offset + chars
        if warnings:
            info['warnings'] = warnings
        return info


def inspect_file(path: Path, *, page=None, sheet=None, cell_range=None, offset=0, rows=PAGE_ROWS, chars=PAGE_CHARS,
                 field_offset=0, ocr=None, column_offset=0, snapshot=None):
    """Return a bounded preview and continuation for an authorized local source.

    rows is the number of table rows, or Word paragraphs and table rows, in one preview; chars bounds the text
    of a table preview and of a PDF page excerpt. page_for gives both for a model's context."""
    path = Path(path).absolute()
    suffix = path.suffix.lower()
    if snapshot is None:
        _check_file(path)
        source = path
    elif suffix in OOXML_MAIN and 0 < len(snapshot) <= MAX_FILE_BYTES:
        # The viewer acquired these bytes under the file publication lock.
        source = io.BytesIO(snapshot)
    else:
        raise ValueError('Invalid Office preview snapshot.')
    if column_offset and suffix != '.xlsx':
        raise ValueError('Only workbooks accept a column offset.')
    if type(field_offset) is not int or field_offset < 0 or (ocr is not None and type(ocr) is not bool):
        raise ValueError('Supply a nonnegative field_offset and a boolean ocr selection.')
    if suffix != '.pdf' and (field_offset or ocr is not None):
        raise ValueError('Only PDF files accept field_offset and ocr.')
    if type(offset) is not int or not 0 <= offset <= 1_048_576:
        raise ValueError('Office preview offset must be a nonnegative integer.')
    if type(rows) is not int or rows < 1 or type(chars) is not int or chars < 1:
        raise ValueError('Unsupported Office preview size.')
    if suffix == '.xlsx' and isinstance(cell_range, str) and '!' in cell_range:
        # Excel's own notation, Sheet1!B2:F20, names the sheet with the range.
        named, _, cell_range = cell_range.rpartition('!')
        named = named.strip().removeprefix("'").removesuffix("'").replace("''", "'")
        if sheet not in (None, named):
            raise ValueError('The cell range names a different sheet from the sheet argument.')
        sheet = named
    if sheet is not None and (not isinstance(sheet, str) or not sheet or len(sheet) > 31):
        raise ValueError('Supply a valid workbook sheet name.')
    if (page is not None and suffix != '.pdf' or sheet is not None and suffix != '.xlsx'
            or cell_range is not None and suffix not in ('.csv', '.xlsx')):
        raise ValueError('Pages select PDFs, while sheet names and cell ranges select spreadsheets.')
    try:
        if suffix == '.docx':
            result = _read_word(source, offset, rows, chars)
        elif suffix == '.xlsx':
            result = _read_workbook(source, sheet, cell_range, offset, rows, chars, column_offset=column_offset)
        elif suffix == '.csv':
            result = _read_csv(path, cell_range, offset, rows, chars)
        elif suffix == '.pdf':
            result = _read_pdf(path, page, offset, chars, field_offset=field_offset, ocr=ocr)
        else:
            raise ValueError('Office inspection supports PDF, DOCX, XLSX, and CSV.')
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f'The {suffix[1:].upper()} file could not be read.') from exc
    return {'kind': suffix[1:], 'source': path.name, **result}


def create_file(destination: Path, *, data, template: Path | None = None):
    """Create and verify an output at a caller-owned staging path."""
    destination = Path(destination).absolute()
    suffix = destination.suffix.lower()
    if suffix not in ('.docx', '.xlsx', '.pdf'):
        raise ValueError('Office generation supports DOCX, XLSX, and fillable PDF outputs.')
    if template is not None:
        template = Path(template).absolute()
        _check_file(template)
        if destination.resolve() == template.resolve():
            raise ValueError('Office outputs require a separate staging file.')
    if suffix == '.xlsx' and template is not None:
        raise ValueError('Choose a new workbook for XLSX generation.')
    if suffix in ('.docx', '.pdf') and (template is None or template.suffix.lower() != suffix):
        raise ValueError(f'Supply a {suffix[1:].upper()} template for this output.')
    try:
        if suffix == '.xlsx':
            result = _write_workbook(destination, data)
        elif suffix == '.docx':
            result = _write_word(destination, template, _fields(data))
        else:
            fields = _fields(data, pdf=True)
            with tempfile.TemporaryDirectory(prefix='square-office-pdf-') as name:
                result = _pdf_process(template, Path(name), operation='fill', fields=fields, destination=str(destination))
        _check_file(destination)
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f'The {suffix[1:].upper()} output could not be generated.') from exc
    return {'kind': suffix[1:], **result}


if __name__ == '__main__' and sys.argv[1:] == ['--pdf-worker']:
    try:
        response = _pdf_child(json.load(sys.stdin))
    except ValueError as error:
        response = {'error': str(error)}
    except Exception:
        response = {'error': 'The PDF is damaged or its form structure could not be read.'}
    json.dump(response, sys.stdout, ensure_ascii=True)
