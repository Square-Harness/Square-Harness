# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A file the user asked to have modified (the Revise worker), and the versions a conversation keeps of the files its
workers wrote.

The worker edits a working copy of the file (Draft); the controller checks the result (a LaTeX document is compiled
with the files beside it, Python and JSON are parsed), saves it in place and keeps the version before and the version
after in the conversation's private storage, .mathagent/revisions/<chat>/<revision>/. From those the interface shows
the changes line by line and can revert them right after the turn, and the main agent sees what the user changed in a
file since a worker last wrote it (Versions). The folder only ever holds the latest version of a file; deleting the
conversation deletes the earlier ones.
"""
import ast
import codecs
import difflib
import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .ledger import _ID, _atomic_write, _directory, _read, _regular
from .tools import FALLBACK, SKIP, decode_text, is_source_archive, schema, source_suffix, unicode_source

# Prose: its changes are explained in words, never shown line by line. Every other text format (code, LaTeX, data,
# settings) is shown as a diff, since its exact characters matter.
NOTES = frozenset({'.md', '.txt'})
MAX_BYTES = 20 * 1024 * 1024  # the largest file revised, as an upload
PDF_BYTES = 20_000_000
CHECK_ROUNDS = 2  # rounds in which the worker fixes what its changes broke
CHECKS = 8  # check_document calls in one run
COMPILE_SECONDS = 60
# What a LaTeX document may read beside it: inputs, packages, bibliographies, figures.
ASSET_SUFFIXES = frozenset({'.tex', '.sty', '.cls', '.bib', '.bst', '.bbx', '.cbx', '.def', '.clo', '.cfg',
                            '.png', '.jpg', '.jpeg', '.pdf', '.eps'})
ASSET_FILES, ASSET_BYTES, ASSET_DEPTH = 300, 50 * 1024 * 1024, 3
DIFF_ROWS = 20000
EXPANDABLE_CHARS = 1_500_000  # unchanged lines sent with a diff, so that the viewer can unfold them
CONTEXT = 3
CHANGED_SINCE = 'changed since these changes were made'


def shows_diff(path):
    """Whether the changes to this file are shown line by line (code, LaTeX, data), not only explained (notes)."""
    return source_suffix(Path(path)) not in NOTES


def _now():
    return datetime.now(timezone.utc).isoformat()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


# -- the encoding and line breaks of the file -------------------------------------------------------------------

def codec_of(original, name):
    """How a new version of a file is encoded so that it keeps the original's encoding: (codec, byte prefix)."""
    text, encoding = decode_text(original, name)
    if encoding == 'utf-16':
        prefix = original[:2]
        return ('utf-16-le' if prefix == codecs.BOM_UTF16_LE else 'utf-16-be'), prefix
    if encoding == FALLBACK:
        # Ordinary Windows-1252 files stay so; mixed legacy and UTF-8 input has no single original codec.
        return ('cp1252' if original.decode('cp1252', errors='replace') == text else 'utf-8'), b''
    if encoding is None:
        return 'utf-8', codecs.BOM_UTF8 if original.startswith(codecs.BOM_UTF8) else b''
    return encoding, b''


def crlf(text):
    """Whether the file ends its lines with CRLF throughout."""
    return '\r\n' in text and '\n' not in text.replace('\r\n', '')


def encode_as(text, original, name):
    """`text` (with \\n line breaks) as the bytes of the file's new version: the original's encoding, byte-order mark
    and line breaks."""
    codec, prefix = codec_of(original, name)
    if crlf(decode_text(original, name)[0]):
        text = text.replace('\n', '\r\n')
    try:
        return prefix + text.encode(codec)
    except UnicodeEncodeError as exc:
        raise ValueError(f'{name} is saved as {codec}, which cannot hold {text[exc.start:exc.end]!r}') from None


# -- the working copy and its tools -------------------------------------------------------------------------------

_NUMBERED = re.compile(r'^\d+: ', re.M)


class Draft:
    """The working copy a Revise worker edits. Nothing reaches the folder until the controller saves it."""

    names = frozenset({'read_document', 'search_document', 'edit_document', 'write_document', 'check_document'})

    def __init__(self, name, text, codec='utf-8', check=None, check_note=''):
        self.name, self.text, self.codec = name, text, codec
        self.check = check  # the working copy's text -> (ok, message), or None for a format without a check
        self.check_note = check_note
        self.result_chars = 6000
        self.checks = 0

    def schemas(self):
        string, integer = {'type': 'string'}, {'type': 'integer'}
        result = [
            schema('read_document', f'Read numbered lines of your working copy of {self.name}, with your changes so far. '
                   'Without end_line, as much as fits; a longer excerpt says where to continue.',
                   {'start_line': integer, 'end_line': integer}),
            schema('search_document', 'The lines of your working copy that contain a literal text (case-insensitive), '
                   'with their numbers.', {'text': string}, ['text']),
            schema('edit_document', 'Replace an exact passage of your working copy. old_text must appear in it exactly '
                   'once (copy it from read_document, without the line numbers) unless replace_all is true. To insert, '
                   'include a neighbouring line in both old_text and new_text; to delete, give an empty new_text.',
                   {'old_text': string, 'new_text': string, 'replace_all': {'type': 'boolean'}}, ['old_text', 'new_text']),
            schema('write_document', 'Replace the whole working copy with new content. Only for a change that rewrites '
                   'most of the file (a reorganisation, a translation); otherwise use edit_document, which leaves the '
                   'rest of the file as it is.', {'content': string}, ['content']),
        ]
        if self.check:
            result.append(schema('check_document', self.check_note, {}))
        return result

    def execute(self, name, arguments):
        try:
            if isinstance(arguments, str):
                arguments = json.loads(arguments or '{}')
            if not isinstance(arguments, dict):
                raise ValueError('Tool arguments must be an object')
            if name == 'check_document' and not self.check:
                raise ValueError('This format has no check')
            value = str(getattr(self, name)(**arguments))
            return value if len(value) <= self.result_chars else value[:self.result_chars] + '\n[TRUNCATED]'
        except (ValueError, TypeError) as exc:
            return f'Tool error: {exc}'

    def _numbered(self, start, end):
        lines = self.text.split('\n')
        return '\n'.join(f'{n}: {lines[n - 1]}' for n in range(max(1, start), min(end, len(lines)) + 1))

    def read_document(self, start_line=1, end_line=None):
        lines = self.text.split('\n')
        if type(start_line) is not int or start_line < 1 or (end_line is not None and (type(end_line) is not int
                                                                                      or end_line < start_line)):
            raise ValueError('Line bounds must be positive integers with start <= end')
        end = min(end_line or len(lines), len(lines))
        head = f'{self.name} (working copy): {len(lines)} lines; lines {start_line}-{end}\n'
        room, shown = self.result_chars - len(head) - 120, []
        for n in range(start_line, end + 1):
            line = f'{n}: {lines[n - 1]}'
            if shown and len(line) + 1 > room:
                return head + '\n'.join(shown) + f'\n[Continue read_document at start_line={n}]'
            shown.append(line[:room])
            room -= len(line) + 1
        return head + '\n'.join(shown)

    def search_document(self, text):
        if not isinstance(text, str) or not text:
            raise ValueError('Give the literal text to find')
        needle = text.casefold()
        hits = [f'{n}: {line}' for n, line in enumerate(self.text.split('\n'), 1) if needle in line.casefold()]
        return '\n'.join(hits[:60]) + (f'\n[{len(hits) - 60} more lines match]' if len(hits) > 60 else '') if hits else (
            'No line of the working copy contains this text.')

    def _encodable(self, text):
        try:
            text.encode(self.codec)
        except UnicodeEncodeError as exc:
            raise ValueError(f'{self.name} is saved as {self.codec}, which cannot hold {text[exc.start:exc.end]!r}: write '
                             'it another way (a LaTeX command, an escape) and try again. The working copy is unchanged.') from None

    def edit_document(self, old_text, new_text, replace_all=False):
        if not isinstance(old_text, str) or not old_text or not isinstance(new_text, str):
            raise ValueError('Give a nonempty old_text and a new_text')
        old_text, new_text = old_text.replace('\r\n', '\n'), new_text.replace('\r\n', '\n')
        count = self.text.count(old_text)
        if not count and _NUMBERED.match(old_text):
            # The line numbers of read_document were copied with the passage.
            old_text = _NUMBERED.sub('', old_text)
            new_text = _NUMBERED.sub('', new_text) if _NUMBERED.match(new_text) else new_text
            count = self.text.count(old_text)
        if not count:
            raise ValueError('old_text does not appear in the working copy. Read the passage again with read_document '
                             'and copy it exactly, with its spaces and line breaks.')
        if count > 1 and not replace_all:
            raise ValueError(f'old_text appears {count} times. Include more of the surrounding text so that it appears '
                             'once, or set replace_all to change every occurrence.')
        text = self.text.replace(old_text, new_text) if replace_all else self.text.replace(old_text, new_text, 1)
        self._encodable(text)
        start = self.text[:self.text.index(old_text)].count('\n') + 1
        self.text = text
        end = start + new_text.count('\n')
        changed = f'Replaced {count} occurrences' if replace_all and count > 1 else 'Replaced the passage'
        return changed + (f'; lines {max(1, start - 2)}-{end + 2} now read:\n' + self._numbered(start - 2, end + 2)
                          if not (replace_all and count > 1) else '.')

    def write_document(self, content):
        if not isinstance(content, str) or not content.strip():
            raise ValueError('Give the whole new content of the file')
        content = content.replace('\r\n', '\n')
        self._encodable(content)
        self.text = content
        return f'The working copy now has {content.count(chr(10)) + 1} lines.'

    def check_document(self):
        if self.checks >= CHECKS:
            raise ValueError('The checks of this run are used up; finish with what you have.')
        self.checks += 1
        ok, message = self.check(self.text)
        return message if ok is None else 'The check passes.' if ok else 'The check fails:\n' + message


# -- checks -------------------------------------------------------------------------------------------------------

def assets(folder, exclude=()):
    """The files a LaTeX document in `folder` may read (inputs, packages, bibliographies, figures), as (relative
    path, bytes) pairs for writeup.compile_latex: up to ASSET_FILES files and ASSET_BYTES in all, ASSET_DEPTH folders
    deep, hidden files, symbolic links and `exclude` left out."""
    base, found, total = Path(folder), [], 0
    excluded = {Path(p) for p in exclude}
    for current, dirs, files in os.walk(base, followlinks=False):
        here = Path(current)
        depth = len(here.relative_to(base).parts)
        dirs[:] = sorted(d for d in dirs if depth < ASSET_DEPTH and not d.startswith('.') and d not in SKIP
                         and not (here / d).is_symlink())
        for name in sorted(files):
            path = here / name
            if (name.startswith('.') or path in excluded or path.suffix.lower() not in ASSET_SUFFIXES
                    or path.is_symlink() or not path.is_file()):
                continue
            size = path.stat().st_size
            if len(found) >= ASSET_FILES or total + size > ASSET_BYTES:
                return found
            found.append((path.relative_to(base).as_posix(), path.read_bytes()))
            total += size
    return found


def _compile_errors(result):
    lines = []
    for error in result['errors'][:6]:
        where = error.get('file')
        place = ('' if not error.get('line') else f"line {error['line']}: " if where == 'document.tex'
                 else f"{where}, line {error['line']}: " if where else '')
        lines.append(place + error['message'])
    return '\n'.join(lines) or 'LaTeX produced no PDF'


class Checker:
    """The check of a file's format, run on a version of its text: a LaTeX document is compiled with the files
    beside it, Python and JSON are parsed; other formats have none. Its last successful compile keeps the PDF."""

    def __init__(self, path, fmt, encoding=None, cancel=None):
        self.path, self.fmt, self.encoding, self.cancel = Path(path), fmt, encoding, cancel
        self.pdf = None
        self._assets = None

    def applies(self, text):
        return self.fmt in ('py', 'json') or (self.fmt == 'tex' and '\\documentclass' in text)

    @property
    def note(self):
        if self.fmt == 'tex':
            return ('Compile your working copy with LaTeX, with the files beside it (inputs, packages, bibliography, '
                    'figures), and see its errors.')
        return f'Check that your working copy is valid {"Python" if self.fmt == "py" else "JSON"} (it is parsed, never run).'

    def __call__(self, text):
        """(ok, message): ok is None when the check could not run (no LaTeX here, or a fragment of a document)."""
        if self.fmt == 'py':
            try:
                ast.parse(text)
            except SyntaxError as exc:
                return False, f'line {exc.lineno}: {exc.msg}'
            return True, ''
        if self.fmt == 'json':
            try:
                json.loads(text)
            except ValueError as exc:
                return False, f'line {getattr(exc, "lineno", "?")}: {getattr(exc, "msg", exc)}'
            return True, ''
        if self.fmt != 'tex':
            return None, 'This format has no check.'
        if '\\documentclass' not in text:
            return None, 'This file is part of a larger document (it has no \\documentclass): it is not compiled alone.'
        from .writeup import compile_latex
        if self._assets is None:
            self._assets = assets(self.path.parent, exclude=(self.path, self.path.with_suffix('.pdf')))
        result = compile_latex(unicode_source(text, self.encoding), assets=self._assets, timeout=COMPILE_SECONDS,
                               cancel=self.cancel)
        if not result['available']:
            return None, 'LaTeX (latexmk) is not installed here: the file cannot be compiled.'
        if result['ok']:
            self.pdf = result['pdf'] if result['pdf'] and len(result['pdf']) <= PDF_BYTES else None
            return True, ''
        self.pdf = None
        return False, _compile_errors(result)


# -- what the worker is asked, and the list of changes ------------------------------------------------------------

def instructions(name, lines, check_note=''):
    """What the Revise worker is asked to do, appended to its goal."""
    check = (' Before you finish, call check_document (' + check_note[0].lower() + check_note[1:].rstrip('.') +
             ') and fix the errors your changes caused.') if check_note else ''
    return ('\n\nFILE TO MODIFY: ' + name + f' ({lines} lines). The user asked for a modification of this existing file. '
            'You work on a copy of it: read_document and search_document read your copy, edit_document and '
            'write_document change it; the harness saves it in place when you finish and shows the user every change. '
            'Make every change the objective asks for, and nothing else: keep the rest of the file exactly as it is '
            '(wording, formatting, indentation, notation, language, line breaks), and change no other file. Read each '
            'passage before you change it; use read_file only for the other files you need.' + check +
            ' You only write: you cannot search, prove or compute. What you add comes from the objective (it carries the '
            'results of the workers that ran before you), the conversation and the files. Never write a proof, the '
            'outline of a proof, a computed value or a citation that they do not give; an elementary step, the '
            'details of a proof already in the file, a definition, a rewording, a reorganisation or a translation '
            'is yours to write. If part of the objective needs content they do not give, leave that part out.'
            ' When you have finished, reply in one or two sentences: what you changed, and any part of the objective '
            'you left out, with the reason.')


def fix_prompt(message):
    return ('Your changes broke the file: its check passed before them and fails now:\n' + message +
            '\nFix these errors in your working copy with edit_document, changing nothing else, then check it again. '
            'Reply in one sentence when it is fixed.')


def summary_prompt(name, request, diff):
    """The model call that explains a revision to the user: what the document now says, not its source lines (the
    changes view shows those)."""
    return ('The file ' + name + " was just changed at the user's request:\n" + request.strip() +
            '\n\nExplain these changes to the user in plain words, so that they can check the substance of the work '
            'without reading the source. Say what the document now contains that it did not, or no longer contains, as '
            'its reader understands it: what a new exercise asks and how its solution goes, what a new or changed proof '
            'argues and the steps it rests on, what a function now does, which statement changed and how. Group the '
            'changes by what they do and say where each one is (its section, exercise or function), never line by '
            'line. Mention minor edits (a fixed typo, a renamed variable, a repaired compilation error) together in '
            'one short sentence. Write no source: no LaTeX commands, environments or labels, no code markup, no line '
            'numbers; write a formula in plain $...$ only where the point needs it. Describe only what the changes '
            'show. One short paragraph per change, or a few bullets; no introduction and no conclusion.\n\n'
            'THE CHANGES (a unified diff: lines starting with - are the version before, + the version now):\n' + diff)


def unified(before, after, name, limit=40000, labels=('before', 'after')):
    """The changes as a unified diff for a model, cut at `limit` characters with a note of what is left out."""
    lines = list(difflib.unified_diff(before.split('\n'), after.split('\n'), f'{name} ({labels[0]})',
                                      f'{name} ({labels[1]})', n=2, lineterm=''))
    shown, size = [], 0
    for index, line in enumerate(lines):
        if size + len(line) + 1 > limit:
            rest = sum(1 for item in lines[index:] if item[:1] in '+-')
            shown.append(f'[... the diff continues with {rest} more changed lines]')
            break
        shown.append(line)
        size += len(line) + 1
    return '\n'.join(shown)


def counts(before, after):
    """(lines added, lines removed)."""
    added = removed = 0
    matcher = difflib.SequenceMatcher(None, before.split('\n'), after.split('\n'), autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag != 'equal':
            removed += i2 - i1
            added += j2 - j1
    return added, removed


def fallback_summary(before, after):
    """The changed line ranges, when no model could list the changes."""
    matcher = difflib.SequenceMatcher(None, before.split('\n'), after.split('\n'), autojunk=False)
    lines = lambda start, end: f'Line {start + 1}' if end - start == 1 else f'Lines {start + 1}–{end}'
    items = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == 'insert':
            items.append(f'- {lines(j1, j2)} added.')
        elif tag == 'delete':
            items.append(f'- {lines(i1, i2)} of the version before removed.')
        elif tag == 'replace':
            items.append(f'- {lines(j1, j2)} changed ({lines(i1, i2).lower()} before).')
    return '\n'.join(items[:40]) + (f'\n- And {len(items) - 40} more changes.' if len(items) > 40 else '')


# -- the diff shown by the interface ------------------------------------------------------------------------------

_TOKEN = re.compile(r'\w+|\s+|[^\w\s]', re.U)


def _spans(old, new):
    """The changed parts of a modified line, as character ranges of the old and the new line (words, not
    characters, as a code review shows them); None when the lines have little in common."""
    if len(old) > 2000 or len(new) > 2000:
        return None, None
    a, b = _TOKEN.findall(old), _TOKEN.findall(new)
    matcher = difflib.SequenceMatcher(None, a, b, autojunk=False)
    if matcher.ratio() < 0.4:
        return None, None
    at_a = [0]
    for token in a:
        at_a.append(at_a[-1] + len(token))
    at_b = [0]
    for token in b:
        at_b.append(at_b[-1] + len(token))
    old_spans, new_spans = [], []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == 'equal':
            continue
        if i2 > i1:
            old_spans.append([at_a[i1], at_a[i2]])
        if j2 > j1:
            new_spans.append([at_b[j1], at_b[j2]])
    return old_spans, new_spans


def _ops(before, after):
    """The two versions' lines and their opcodes: the changed blocks the interface shows and reverts one by one are
    the opcodes other than 'equal', numbered in order from 0."""
    a, b = before.split('\n'), after.split('\n')
    return a, b, difflib.SequenceMatcher(None, a, b, autojunk=len(a) + len(b) > 40000).get_opcodes()


def blocks(before, after):
    """The number of changed blocks."""
    return sum(tag != 'equal' for tag, *_ in _ops(before, after)[2])


def compose(before, after, reverted=()):
    """The text after the revision with the blocks numbered in `reverted` put back as they were before it."""
    a, b, ops = _ops(before, after)
    out, block = [], 0
    for tag, i1, i2, j1, j2 in ops:
        if tag == 'equal':
            out += a[i1:i2]
            continue
        out += a[i1:i2] if block in reverted else b[j1:j2]
        block += 1
    return '\n'.join(out)


def rows(before, after, context=CONTEXT):
    """The diff as rows for the interface: unchanged lines ('context'), removed ('del') and added ('add') lines with
    their numbers in the old and the new version (and the changed words of a modified line), each changed line with
    the number of its block. With `context` None the whole document is shown; otherwise only `context` unchanged lines
    around each change, the runs between them folded into one 'skip' row, which carries them while they fit so that
    they can be unfolded. Returns (rows, truncated)."""
    a, b, ops = _ops(before, after)
    out, budget, block = [], EXPANDABLE_CHARS, -1

    def context_rows(i1, j1, n):
        for k in range(n):
            out.append({'type': 'context', 'old': i1 + k + 1, 'new': j1 + k + 1, 'text': a[i1 + k]})

    for index, (tag, i1, i2, j1, j2) in enumerate(ops):
        if tag == 'equal' and context is None:
            context_rows(i1, j1, i2 - i1)
        elif tag == 'equal':
            head = 0 if index == 0 else context
            tail = 0 if index == len(ops) - 1 else context
            if i2 - i1 <= head + tail + 1:
                context_rows(i1, j1, i2 - i1)
                continue
            context_rows(i1, j1, head)
            folded = a[i1 + head:i2 - tail]
            size = sum(len(line) + 1 for line in folded)
            skip = {'type': 'skip', 'old': i1 + head + 1, 'new': j1 + head + 1, 'count': len(folded)}
            if size <= budget:
                skip['lines'] = folded
                budget -= size
            out.append(skip)
            context_rows(i2 - tail, j2 - tail, tail)
        else:
            block += 1
            removed, added = a[i1:i2], b[j1:j2]
            pairs = {}
            if tag == 'replace':
                for k in range(min(len(removed), len(added))):
                    pairs[k] = _spans(removed[k], added[k])
            for k, line in enumerate(removed):
                row = {'type': 'del', 'old': i1 + k + 1, 'new': None, 'text': line, 'block': block}
                if pairs.get(k, (None,))[0] is not None:
                    row['spans'] = pairs[k][0]
                out.append(row)
            for k, line in enumerate(added):
                row = {'type': 'add', 'old': None, 'new': j1 + k + 1, 'text': line, 'block': block}
                if k in pairs and pairs[k][1] is not None:
                    row['spans'] = pairs[k][1]
                out.append(row)
        if len(out) > DIFF_ROWS:
            return out[:DIFF_ROWS], True
    return out, False


# -- storage ------------------------------------------------------------------------------------------------------

def _folder(root, chat_id, rev_id=None, *, create=False):
    keys = (chat_id,) if rev_id is None else (chat_id, rev_id)
    if not all(isinstance(key, str) and _ID.fullmatch(key) for key in keys):
        raise ValueError('Invalid conversation or revision ID')
    base = Path(root)
    for part in ('.mathagent', 'revisions', *keys):
        base = base / part
        if base.is_symlink() or base.exists() or create:
            _directory(base, create=create)
    return base


def new_id():
    return str(uuid.uuid4())


def save_version(root, chat_id, record, *, after, before=None, before_pdf=None):
    """Keep one version of a file the conversation wrote: `record` (its metadata, with its id) and the file's bytes
    after the change, and before it for a revision (and the PDF beside a LaTeX file before it)."""
    folder = _folder(root, chat_id, record['id'], create=True)
    for name, data in (('after', after), ('before', before), ('before.pdf', before_pdf)):
        if data is not None:
            _atomic_write(folder / name, data)
    _atomic_write(folder / 'meta.json', json.dumps(record, ensure_ascii=False, indent=1).encode('utf-8'))
    return record


def load(root, chat_id, rev_id):
    folder = _folder(root, chat_id, rev_id)
    record = json.loads(_read(folder / 'meta.json'))
    if not isinstance(record, dict) or record.get('id') != rev_id or not isinstance(record.get('path'), str):
        raise ValueError('Invalid revision record')
    return record


def update(root, chat_id, rev_id, **fields):
    record = load(root, chat_id, rev_id)
    record.update(fields)
    _atomic_write(_folder(root, chat_id, rev_id) / 'meta.json',
                  json.dumps(record, ensure_ascii=False, indent=1).encode('utf-8'))
    return record


def blob(root, chat_id, rev_id, name):
    """A kept version's bytes ('before', 'after', 'before.pdf', or 'partial': the file after some blocks were put
    back), or None."""
    path = _folder(root, chat_id, rev_id) / name
    _regular(path, optional=True)
    if not path.exists():
        return None
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        return stream.read(MAX_BYTES + 1)


def records(root, chat_id):
    """Every version this conversation kept, oldest first."""
    try:
        base = _folder(root, chat_id)
    except ValueError:
        return []
    if not base.is_dir():
        return []
    found = []
    for entry in base.iterdir():
        if _ID.fullmatch(entry.name) and entry.is_dir() and not entry.is_symlink():
            try:
                found.append(load(root, chat_id, entry.name))
            except (OSError, ValueError):
                continue
    return sorted(found, key=lambda record: record.get('created', ''))


def discard(root, chat_id, rev_id):
    """Forget a version whose file was never written (its save was refused)."""
    folder = _folder(root, chat_id, rev_id)
    if folder.exists():
        _directory(folder)
        shutil.rmtree(folder)


def earlier_changes(root, chat_id, path, limit=8000):
    """This conversation's earlier changes to a file, newest last, for the worker that changes it again: with them
    it can undo or redo one exactly. '' when there is none."""
    parts = []
    for record in [r for r in records(root, chat_id) if r['path'] == path and r.get('kind') == 'revise'][-3:]:
        name = Path(path).name
        before = decode_text(blob(root, chat_id, record['id'], 'before') or b'', name)[0].replace('\r\n', '\n')
        after = decode_text(blob(root, chat_id, record['id'], 'after') or b'', name)[0].replace('\r\n', '\n')
        head = (f"Change of {record.get('created', '')[:16].replace('T', ' ')} UTC, asked as: {record.get('request', '')}"
                + (' (the user reverted it afterwards)' if record.get('reverted') else ''))
        parts.append(head + '\n' + unified(before, after, name, limit=max(500, limit // 3)))
    if not parts:
        return ''
    return ('\n\nEARLIER CHANGES TO THIS FILE IN THIS CONVERSATION (oldest first; - the version before a change, + after '
            'it). Use them when the objective is to undo, redo or adjust one of them; the file may have changed since:\n'
            + '\n\n'.join(parts))


def delete_chat(root, chat_id):
    """Forget the earlier versions of a deleted conversation's files; the files keep their latest version."""
    base = _folder(root, chat_id)
    if base.exists():
        _directory(base)
        shutil.rmtree(base)


def replace_file(path, data, expected):
    """Replace a file's bytes atomically, keeping its permissions, if its bytes still have the digest `expected`
    (None: the file must not exist). Refused with FileExistsError otherwise: someone changed it meanwhile."""
    path = Path(path)
    try:
        info = path.lstat()
    except FileNotFoundError:
        info = None
    if info is not None and not stat.S_ISREG(info.st_mode):
        raise ValueError(f'{path.name} is not a regular file')
    current = path.read_bytes() if info is not None else None
    if (current is None) != (expected is None) or (current is not None and sha256(current) != expected):
        raise FileExistsError(f'{path.name} {CHANGED_SINCE}')
    fd, temporary = tempfile.mkstemp(prefix='.revise-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, stat.S_IMODE(info.st_mode) if info is not None else 0o644)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def _workspace_file(root, relative, pdf=False):
    from .tools import Workspace
    return Workspace(root).path(relative, pdf=pdf)


def view(root, chat_id, rev_id):
    """A revision as the interface shows it: its file, request and list of changes, the diff (for a file whose
    changes are shown line by line), and where the file stands now."""
    record = load(root, chat_id, rev_id)
    if record.get('kind') != 'revise':
        raise ValueError('This version is not a revision')
    path = _workspace_file(root, record['path'])
    try:
        current = sha256(path.read_bytes())
    except FileNotFoundError:
        current = None
    state = ('missing' if current is None else 'before' if current == record['before_sha'] else
             'after' if current in (record['after_sha'], record.get('partial_sha')) else 'changed')
    result = {key: record.get(key) for key in ('id', 'path', 'format', 'created', 'request', 'summary', 'added',
                                                 'removed', 'reverted', 'pdf')}
    result.update(diff=shows_diff(record['path']), current=state, reverted_blocks=record.get('reverted_blocks') or [])
    if result['diff']:
        name = Path(record['path']).name
        before = decode_text(blob(root, chat_id, rev_id, 'before') or b'', name)[0].replace('\r\n', '\n')
        after = decode_text(blob(root, chat_id, rev_id, 'after') or b'', name)[0].replace('\r\n', '\n')
        # The whole document, unless it is too long to show at once: then the unchanged runs are folded.
        whole = before.count('\n') + after.count('\n') < DIFF_ROWS
        result['rows'], result['truncated'] = rows(before, after, context=None if whole else CONTEXT)
    return result


def revert(root, chat_id, rev_id, *, force=False):
    """Put back the version before a revision (and the PDF beside a LaTeX file). Refused when the file changed
    since the revision unless `force`: those later changes would be lost too."""
    record = load(root, chat_id, rev_id)
    if record.get('kind') != 'revise':
        raise ValueError('This version is not a revision')
    if record.get('reverted'):
        raise ValueError('These changes were already reverted')
    path = _workspace_file(root, record['path'])
    if not path.is_file():
        raise ValueError(f'{path.name} no longer exists in the folder: nothing was reverted')
    current = sha256(path.read_bytes())
    if current not in (record['after_sha'], record.get('partial_sha')) and not force:
        raise FileExistsError(f'{path.name} {CHANGED_SINCE}: reverting would also discard those later changes')
    before = blob(root, chat_id, rev_id, 'before')
    if before is None or sha256(before) != record['before_sha']:
        raise ValueError('The version before these changes is missing')
    replace_file(path, before, current)
    if record.get('pdf'):
        pdf = _workspace_file(root, record['pdf'], pdf=True)
        now = sha256(pdf.read_bytes()) if pdf.is_file() else None
        if now is not None and (now in (record.get('after_pdf_sha'), record.get('partial_pdf_sha')) or force):
            previous = blob(root, chat_id, rev_id, 'before.pdf')
            if previous is not None:
                replace_file(pdf, previous, now)
            elif now in (record.get('after_pdf_sha'), record.get('partial_pdf_sha')):
                pdf.unlink()  # there was no PDF before: the one this revision compiled goes
    return update(root, chat_id, rev_id, reverted=_now())


def revert_block(root, chat_id, rev_id, block):
    """Put back one changed block of a revision (numbered as `rows` numbers them), leaving the others: only while the
    file is as the revision, or its earlier block reverts, left it. Putting back the last block reverts the whole
    revision (with the PDF before it). Returns (record, text): the file's text now, for a LaTeX file to recompile."""
    record = load(root, chat_id, rev_id)
    if record.get('kind') != 'revise':
        raise ValueError('This version is not a revision')
    if record.get('reverted'):
        raise ValueError('These changes were already reverted')
    path = _workspace_file(root, record['path'])
    if not path.is_file():
        raise ValueError(f'{path.name} no longer exists in the folder: nothing was reverted')
    name = path.name
    original, written = blob(root, chat_id, rev_id, 'before'), blob(root, chat_id, rev_id, 'after')
    if original is None or written is None:
        raise ValueError('The versions of these changes are missing')
    before = decode_text(original, name)[0].replace('\r\n', '\n')
    after = decode_text(written, name)[0].replace('\r\n', '\n')
    done = set(record.get('reverted_blocks') or [])
    if type(block) is not int or not 0 <= block < blocks(before, after) or block in done:
        raise ValueError('This change cannot be reverted')
    current = sha256(path.read_bytes())
    if current != (record.get('partial_sha') if done else record['after_sha']):
        raise FileExistsError(f'{name} {CHANGED_SINCE}: revert the whole revision instead, or edit the file')
    done.add(block)
    if len(done) == blocks(before, after):
        record = revert(root, chat_id, rev_id, force=False)
        return update(root, chat_id, rev_id, reverted_blocks=sorted(done)), before
    text = compose(before, after, done)
    data = encode_as(text, original, name)
    replace_file(path, data, current)
    _atomic_write(_folder(root, chat_id, rev_id) / 'partial', data)
    return update(root, chat_id, rev_id, reverted_blocks=sorted(done), partial_sha=sha256(data)), text


class Versions:
    """What the main agent sees of the files its conversation wrote: for each, whether it changed since the version
    a worker last wrote (the user's edits, a revert), and the diff on request (the file_changes tool)."""

    def __init__(self, root, chat_id):
        self.root, self.chat_id = root, chat_id

    def latest(self):
        """The last version of each file, newest first."""
        found = {}
        for record in records(self.root, self.chat_id):
            found[record['path']] = record
        return sorted(found.values(), key=lambda record: record.get('created', ''), reverse=True)

    def _baseline(self, record):
        """The version the file had when the conversation left it: after the change, or before it once reverted."""
        reverted = record.get('kind') == 'revise' and record.get('reverted')
        if not reverted and record.get('partial_sha'):
            return 'partial', record['partial_sha']  # some of its changes were put back
        return ('before' if reverted else 'after'), record['before_sha' if reverted else 'after_sha']

    def _current(self, record):
        try:
            return _workspace_file(self.root, record['path']).read_bytes()
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            return None

    def context(self, limit=20):
        """A short account of the conversation's files for the main agent's instructions; '' when there is none."""
        lines = []
        for record in self.latest()[:limit]:
            which, digest = self._baseline(record)
            current = self._current(record)
            made = ('created by a worker' if record.get('kind') == 'create' else 'modified by a worker')
            if record.get('kind') == 'revise' and record.get('reverted'):
                made += ', and the user reverted that change'
            elif record.get('kind') == 'revise' and record.get('reverted_blocks'):
                made += ', and the user reverted part of that change'
            state = ('it no longer exists' if current is None else 'unchanged since' if sha256(current) == digest
                     else 'the user changed it since: file_changes shows how')
            lines.append(f"- {record['path']}: {made} ({record.get('created', '')[:16].replace('T', ' ')} UTC); {state}.")
        if not lines:
            return ''
        return ('\nFILES THIS CONVERSATION WROTE (paths in the open folder; the latest version of each):\n'
                + '\n'.join(lines) + '\nWhen the user asks about changes they made to one of these files, call '
                'file_changes before answering.\n')

    def changes(self, path, room=6000):
        """The changes to a file since the version the conversation left it in, as a unified diff."""
        record = next((r for r in self.latest() if r['path'] == path.strip().lstrip('./')), None)
        if record is None:
            return (f'No version of {path} was kept in this conversation: its workers did not write it. Read the file '
                    'with read_file.')
        which, digest = self._baseline(record)
        current = self._current(record)
        if current is None:
            return f'{path} no longer exists in the folder.'
        if sha256(current) == digest:
            return f'{path} is unchanged since the version this conversation left it in.'
        name = Path(path).name
        old = decode_text(blob(self.root, self.chat_id, record['id'], which) or b'', name)[0].replace('\r\n', '\n')
        new = decode_text(current, name)[0].replace('\r\n', '\n')
        added, removed = counts(old, new)
        left = {'before': 'after the revert', 'partial': 'after the user reverted part of it'}.get(which, 'written by a worker')
        head = (f'{path} changed since the version this conversation left it in ({left}): '
                f'{added} lines added, {removed} removed. Lines starting with - are that version, + the file now.\n')
        return head + unified(old, new, name, limit=max(1000, room - len(head)),
                              labels=('this conversation\'s version', 'now'))


def record_created(root, chat_id, child_id, path, data, fmt, request):
    """Keep the version of a file a Document worker created, as the conversation's version of it."""
    return save_version(root, chat_id, {'id': new_id(), 'kind': 'create', 'chat_id': chat_id, 'child_id': child_id,
                                        'path': path, 'format': fmt, 'created': _now(), 'request': request,
                                        'after_sha': sha256(data)}, after=data)


def named_target(query, files, workspace, limit=5000):
    """The one file a message selecting @revise asks to change, when that is unambiguous: its only attached text
    file, or the only file of the folder whose path or name it writes. None otherwise: the main agent identifies
    the file from the conversation, or asks which one."""
    attached = []
    for name in files:
        try:
            path = workspace.path(name)
        except ValueError:
            continue
        if is_revisable(path):
            attached.append(path.relative_to(workspace.root).as_posix())
    if attached:
        return attached[0] if len(attached) == 1 else None
    found = set()
    for index, path in enumerate(workspace.files()):
        if index >= limit:
            break
        relative = path.relative_to(workspace.root).as_posix()
        if any(re.search(r'(?<![\w./-])' + re.escape(name) + r'(?![\w/-])', query) for name in {relative, path.name}):
            found.add(relative)
    return found.pop() if len(found) == 1 else None


def is_revisable(path):
    """A file the Revise worker can modify: a text file of the folder (not a source archive), of bounded size."""
    return path.is_file() and not is_source_archive(path) and path.stat().st_size <= MAX_BYTES
