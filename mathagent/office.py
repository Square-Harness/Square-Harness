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
    '.docx': ('word/document.xml', b'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'),
    '.xlsx': ('xl/workbook.xml', b'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'),
}
CELL = re.compile(r'\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})\Z')
FIELD = re.compile(r'[\w.-]{1,64}\Z')
PLACEHOLDER = re.compile(r'\{\{[ \t]*([\w.-]{1,64})[ \t]*\}\}')
CONTROL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')


def _library(name):
    try:
        return importlib.import_module(name)
    except ImportError as exc:
        raise ValueError(f'Office support for this format requires the optional [office] installation ({name}).') from exc


def validate_ooxml(source, suffix):
    """Check a Path or seekable stream before opening a DOCX or XLSX package."""
    if suffix not in OOXML_MAIN:
        raise ValueError('Expected a DOCX or XLSX package.')
    main, media_type = OOXML_MAIN[suffix]
    try:
        with ZipFile(source) as package:
            items = package.infolist()
            if len(items) > MAX_MEMBERS or sum(item.file_size for item in items) > MAX_EXPANDED_BYTES:
                raise ValueError('The expanded Office package exceeds the size or file-count limit.')
            seen = set()
            for item in items:
                path = PurePosixPath(item.filename)
                canonical = item.filename.lower().rstrip('/')
                if (not path.parts or path.is_absolute() or '..' in path.parts or '\\' in item.filename
                        or canonical in seen or item.flag_bits & 1
                        or item.compress_type not in (ZIP_STORED, ZIP_DEFLATED) or item.file_size > MAX_MEMBER_BYTES):
                    raise ValueError('The Office package contains an invalid, encrypted, or oversized member.')
                if any(part.lower() in ('vbaproject.bin', 'activex', 'embeddings') for part in path.parts):
                    raise ValueError('Office packages with macros, ActiveX, or embedded objects are unsupported.')
                seen.add(canonical)
            if main not in seen or '[content_types].xml' not in seen:
                raise ValueError(f'The file is missing required {suffix[1:].upper()} package parts.')
            if media_type not in package.read('[Content_Types].xml'):
                raise ValueError(f'The file is not a standard {suffix[1:].upper()} package.')
            for item in items:
                if not item.filename.lower().endswith(('.xml', '.rels')):
                    continue
                data = package.read(item)
                if b'<!DOCTYPE' in data.replace(b'\x00', b'').upper():
                    raise ValueError('Office XML must not declare a document type.')
                if suffix == '.docx' and item.filename.lower().endswith('.rels'):
                    for relationship in ElementTree.fromstring(data):
                        if (relationship.get('TargetMode', '').lower() == 'external'
                                and not relationship.get('Type', '').endswith('/hyperlink')):
                            raise ValueError('The Word document refers to an external template or embedded resource.')
    except (BadZipFile, KeyError, OSError, ElementTree.ParseError, RuntimeError) as exc:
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
    return fields


def _paragraphs(container, seen):
    yield from container.paragraphs
    for table in container.tables:
        for row in table.rows:
            for cell in row.cells:
                if cell._tc not in seen:
                    seen.add(cell._tc)
                    yield from _paragraphs(cell, seen)


def _word_paragraphs(document):
    seen_cells, seen_parts = set(), set()
    yield from _paragraphs(document, seen_cells)
    for section in document.sections:
        for container in (section.header, section.first_page_header, section.even_page_header,
                          section.footer, section.first_page_footer, section.even_page_footer):
            if not container.is_linked_to_previous and container.part.partname not in seen_parts:
                seen_parts.add(container.part.partname)
                yield from _paragraphs(container, seen_cells)


# Word leaves these markers between the runs of one typed word. They carry no text.
_WORD_MARKERS = {'proofErr', 'bookmarkStart', 'bookmarkEnd', 'permStart', 'permEnd', 'commentRangeStart', 'commentRangeEnd'}


def _run_groups(paragraph):
    """The paragraph's own runs, grouped as uninterrupted text: a placeholder is filled within one group.

    A hyperlink, a field, a tracked change or a content control holds runs of its own and ends a group."""
    from docx.text.run import Run

    runs = []
    for child in paragraph._p:
        kind = child.tag.rsplit('}', 1)[-1]
        if kind == 'r':
            runs.append(Run(child, paragraph))
        elif kind not in _WORD_MARKERS and runs:
            yield runs
            runs = []
    if runs:
        yield runs


def _word_placeholders(document):
    """Every placeholder of the document, headers and footers included, and whether each can be filled."""
    seen, fillable = Counter(), Counter()
    for paragraph in _word_paragraphs(document):
        seen.update(match[1] for match in PLACEHOLDER.finditer(paragraph.text))
        for runs in _run_groups(paragraph):
            fillable.update(match[1] for match in PLACEHOLDER.finditer(''.join(run.text for run in runs)))
    return [{'name': name, 'count': count, **({} if fillable[name] else {'fillable': False})}
            for name, count in list(seen.items())[:MAX_FORM_VALUES]]


def _replace_word_runs(runs, fields):
    text = ''.join(run.text for run in runs)
    offsets, end = [], 0
    for run in runs:
        offsets.append(end)
        end += len(run.text)
    spans = [(start, start + len(run.text)) for start, run in zip(offsets, runs)]
    replaced = Counter()
    for match in reversed(list(PLACEHOLDER.finditer(text))):
        name = match[1]
        if name not in fields:
            continue
        first = next(i for i, (start, end) in enumerate(spans) if start <= match.start() < end)
        last = next(i for i, (start, end) in enumerate(spans) if start < match.end() <= end)
        for run in runs[first:last + 1]:
            if any(child.tag.rsplit('}', 1)[-1] not in ('rPr', 't', 'tab', 'br', 'cr') for child in run._r):
                raise ValueError(f'Word placeholder {name!r} shares a run with unsupported inline content.')
        before = runs[first].text[:match.start() - offsets[first]]
        after = runs[last].text[match.end() - offsets[last]:]
        if first == last:
            runs[first].text = before + fields[name] + after
        else:
            runs[first].text = before + fields[name]
            for run in runs[first + 1:last]:
                run.text = ''
            runs[last].text = after
        replaced[name] += 1
    return replaced


def _word_blocks(document):
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    for location, block in enumerate(document.iter_inner_content(), 1):
        if isinstance(block, Paragraph) and block.text.strip():
            yield location, None, block
        elif isinstance(block, Table):
            for row_number, row in enumerate(block.rows, 1):
                yield location, row_number, row.cells


def _word_preview(document, offset, page=PAGE_ROWS, chars=PAGE_CHARS):
    paragraphs, locations, styles, tables = [], [], [], {}
    used, count = 0, 0
    for location, row_number, value in islice(_word_blocks(document), offset, None):
        if count == page:
            break
        item = value.text if row_number is None else [cell.text for cell in value]
        used += len(json.dumps(item, ensure_ascii=False))
        if count and used > chars:
            break
        if row_number is None:
            paragraphs.append(item)
            locations.append(location)
            styles.append(getattr(value.style, 'name', '') or '')
        else:
            table = tables.setdefault(location, {'block': location, 'start_row': row_number, 'rows': []})
            table['rows'].append(item)
        count += 1
    else:
        count = 0  # reached the end
    result = {'paragraphs': paragraphs, 'paragraph_blocks': locations, 'paragraph_styles': styles,
              'tables': list(tables.values())}
    if count:
        result['next_offset'] = offset + count
    return result


def _read_word(path, offset, page, chars):
    validate_ooxml(path, '.docx')
    document = _library('docx').Document(path)
    result = _word_preview(document, offset, page, chars)
    if not offset and (placeholders := _word_placeholders(document)):
        # A template: its fields, wherever they are in the document.
        result['placeholders'] = placeholders
    return result


def _write_word(destination, template, fields):
    validate_ooxml(template, '.docx')
    docx = _library('docx')
    document = docx.Document(template)
    counts, expected = Counter(), {}
    for index, paragraph in enumerate(_word_paragraphs(document)):
        changes = Counter()
        for runs in _run_groups(paragraph):
            changes.update(_replace_word_runs(runs, fields))
        if changes:
            expected[index] = paragraph.text
            counts.update(changes)
    missing = fields.keys() - counts.keys()
    if missing:
        locked = {item['name'] for item in _word_placeholders(document) if item.get('fillable') is False}
        raise ValueError('Word placeholders not found: ' + ', '.join(sorted(missing - locked)) + '. '
                         'Use the exact names the template lists.' if missing - locked else
                         'These placeholders are inside a hyperlink, a field or a tracked change and cannot be '
                         'filled: ' + ', '.join(sorted(missing)) + '. Leave them out and report them.')
    document.save(destination)
    validate_ooxml(destination, '.docx')
    reopened = docx.Document(destination)
    checked, left = {}, set()
    for index, paragraph in enumerate(_word_paragraphs(reopened)):
        if index in expected:
            checked[index] = paragraph.text
        left.update(match[1] for match in PLACEHOLDER.finditer(paragraph.text))
    if checked != expected:
        raise ValueError('The generated document did not preserve the filled text.')
    result = _word_preview(reopened, 0)
    # This is the saved card, not an inspection response. A paragraph or
    # table row may itself exceed the persistent metadata envelope.
    result['paragraphs'] = [_short(text) for text in result['paragraphs']]
    for table in result['tables']:
        table['rows'] = [[_short(text) for text in row] for row in table['rows']]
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
    if row > 1_048_576 or column > 16_384:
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


def _numeric_columns(rows, left, start):
    """Describe the exact cells used. Never silently omit blanks, mixed data or formula results."""
    summaries = {}
    for number, cells in enumerate(zip(*rows), left):
        heading = int(cells[0].data_type in ('s', 'inlineStr'))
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


def _read_workbook(path, sheet, cell_range, offset, page, chars=PAGE_CHARS):
    validate_ooxml(path, '.xlsx')
    openpyxl = _library('openpyxl')
    book = openpyxl.load_workbook(path, read_only=True, keep_links=False)
    try:
        names = [worksheet.title for worksheet in book.worksheets]  # chart sheets have no cells
        if not names:
            raise ValueError('This workbook has no worksheet to read.')
        name = names[0] if sheet is None else sheet
        if name not in names:
            raise ValueError('Workbook sheet not found. Available sheets: ' + ', '.join(names[:30]) + '.')
        worksheet = book[name]
        # Some exporters record a wrong sheet dimension. Read the requested window
        # itself and use the recorded size only to keep trailing blank columns.
        declared = min(worksheet.max_column or 1, PAGE_COLUMNS)
        top, left, bottom, right = _table_range(cell_range, PAGE_COLUMNS, 1_048_576)
        start = top + offset
        raw = list(worksheet.iter_rows(min_row=start, max_row=min(start + page, bottom), min_col=left,
                                       max_col=right + (cell_range is None))) if start <= bottom else []
        wide = False
        if cell_range is None:
            wide = (worksheet.max_column or 0) > PAGE_COLUMNS or any(
                len(row) > PAGE_COLUMNS and row[PAGE_COLUMNS].value is not None for row in raw[:page])
            used = max((index for row in raw[:page] for index, cell in enumerate(row[:PAGE_COLUMNS], 1)
                        if cell.value is not None), default=1)
            right = max(used, declared)
            raw = [row[:right] for row in raw]
        width = right - left + 1
        fitted = _fit_rows([[cell.value for cell in row] for row in raw[:page]], chars)
        if fitted < min(page, len(raw)):
            page = fitted  # the next page starts at the first row left out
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
                    values.append(_short(cell.value, None))
            rows.append(values)
        warnings = []
        if formulas:
            cached = openpyxl.load_workbook(path, read_only=True, data_only=True, keep_links=False)
            try:
                cells = {field['cell']: field for field in formulas}
                cache_rows = cached[name].iter_rows(min_row=start, max_row=start + len(rows) - 1,
                                                     min_col=left, max_col=right)
                for values, cache_row in zip(rows, cache_rows):
                    for index, cell in enumerate(cache_row):
                        field = cells.get(getattr(cell, 'coordinate', None))
                        if field is not None:
                            field['cached_value'] = values[index] = _short(cell.value, None)
            finally:
                cached.close()
            warnings.append(SAVED_RESULTS)
        if wide:
            warnings.append(f'Showing the first {PAGE_COLUMNS} columns. Request a cell range to read other columns.')
        result = {'sheet_names': names, 'sheets': [_table_preview(name, rows, left, start, width)]}
        if formulas:
            result['formulas'] = formulas
        if warnings:
            result['warnings'] = warnings
        if len(raw) > page:
            result['next_offset'] = offset + page
            # The recorded sheet size can be wrong, so the rows after this page are counted.
            last = start + len(rows) - 1
            for number, row in enumerate(worksheet.iter_rows(min_row=last + 1, max_row=bottom, min_col=left,
                                                             max_col=right, values_only=True), last + 1):
                if any(value is not None for value in row):
                    last = number
            result.setdefault('warnings', []).append(_continues(result['sheets'][0], last, offset + page))
        elif not offset and not wide and not formulas:
            # Only complete selections, within the same preview allowance. No second worksheet read.
            stats = _numeric_columns(raw, left, start)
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
    if not isinstance(data, dict) or set(data) - {'headers', 'rows', 'sum_columns', 'sheet'}:
        raise ValueError('A workbook needs headers and rows, with optional sum_columns and sheet.')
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
                sheet.write_string(len(rows) + 1, label_column, 'Total', bold)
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
              'row_count': len(rows)}
    # A wide data file can be perfectly valid but larger than the chat record.
    if len(json.dumps(result, ensure_ascii=False).encode()) > MAX_TOTAL_CHARS:
        result.update(sheets=[], totals=[], column_count=len(headers),
                      warnings=['Large preview omitted. Inspect the saved workbook by sheet and cell range.'])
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
                 field_offset=0, ocr=None):
    """Return a bounded preview and continuation for an authorized local source.

    rows is the number of table rows, or Word paragraphs and table rows, in one preview; chars bounds the text
    of a table preview and of a PDF page excerpt. page_for gives both for a model's context."""
    path = Path(path).absolute()
    _check_file(path)
    suffix = path.suffix.lower()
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
            result = _read_word(path, offset, rows, chars)
        elif suffix == '.xlsx':
            result = _read_workbook(path, sheet, cell_range, offset, rows, chars)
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
