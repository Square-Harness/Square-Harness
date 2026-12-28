# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A file the user asked to have modified (the Revise worker), and the versions a conversation keeps of the files its
workers wrote.

The worker edits a working copy of the file (Draft); the controller checks the result (a LaTeX document is compiled
with the files beside it, Python and JSON are parsed), saves it in place and keeps the version before and the version
after in the conversation's private storage, .mathagent/revisions/<chat>/<revision>/. A conversation keeps one such
pair per file: saving a new one deletes the earlier ones with their PDFs (prune). The first version of a file is the
one a Document worker created, or the one the user attached to a sent message (keep_attached). From the pair the
interface shows the changes since the version before, against the file as it is now (the user's edits included), and
can revert them right after the turn; the main agent and the next Revise worker see what changed in the file since the
conversation last had it (Versions, changes_since): the user's edits. Edits made to the file while a revision ran are
merged into it line by line when it is saved (merge). The folder only ever holds the latest version of a file;
deleting the conversation deletes the pairs.
"""
import ast
import codecs
import difflib
import errno
import gzip
import hashlib
import io
import itertools
import json
import os
import re
import shutil
import stat
import tempfile
import uuid
import zlib
from datetime import datetime, timezone
from pathlib import Path

from . import texcheck, texfiles, tools
from .ledger import _ID, _atomic_write, _directory, _read, _regular
from .tools import (FALLBACK, SKIP, TEXT, _WRITE_LOCK, _declared_encoding, compiler_source, decode_text, is_source_archive,
                    schema, source_suffix)

MAX_BYTES = 20 * 1024 * 1024  # the largest file revised, as an upload
PDF_BYTES = 20_000_000
CHECK_ROUNDS = 2  # rounds in which the worker fixes what its changes broke
CHECKS = 8  # check_document calls in one run
LOOKS = 3  # look_document calls in one run
LOOK_IMAGES = 2  # the images of one look: the page, and the picture alone when the line is in one
COMPILE_SECONDS = 60
# What a LaTeX document usually reads beside it, copied first: inputs, packages, bibliographies, figures.
ASSET_SUFFIXES = frozenset({'.tex', '.sty', '.cls', '.bib', '.bst', '.bbx', '.cbx', '.def', '.clo', '.cfg',
                            '.png', '.jpg', '.jpeg', '.pdf', '.eps'})
# How much is copied into a build. LaTeX reads the rest in place (texfiles.expose): nothing is out of its reach.
ASSET_FILES, ASSET_BYTES, ASSET_DEPTH = 300, 50 * 1024 * 1024, 3
# What LaTeX reads under the document's own name: a bibliography, index or glossary typeset by an earlier run.
JOB_SUFFIXES = ('.bbl', '.ind', '.gls', '.bib')
DIFF_ROWS = 20000
EXPANDABLE_CHARS = 1_500_000  # unchanged lines sent with a diff, so that the viewer can unfold them
CONTEXT = 3
CHANGED_SINCE = 'changed since these changes were made'
KEEP_ENV = 'SQUARE_KEEP_INTERMEDIATE'  # set (1): every version is kept, to debug or test (prune deletes none)
ATTACHED = 'attach'  # the kind of a user's file as it was attached to a sent message: the conversation's first version
SUPERSEDED = ('The file was modified again later in this conversation: only the latest changes to it are kept, '
              'on the later card.')


def keep_versions():
    """Whether every version is kept instead of the latest pair of each file (the debugging switch)."""
    return os.environ.get(KEEP_ENV, '').strip().lower() not in ('', '0', 'false', 'no', 'off')


def shows_diff(path):
    """Every revisable text format, including plain text and Markdown, has a line-by-line view."""
    return not is_source_archive(path) and (source_suffix(path) in TEXT or tools.generic_source_name(path))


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


def version_texts(original, written, name, *, legacy=False):
    """Uniform CRLF files are edited as LF. In a mixed file the individual line endings are part of the edit."""
    before, after = decode_text(original, name)[0], decode_text(written, name)[0]
    if legacy or crlf(before):
        return before.replace('\r\n', '\n'), after.replace('\r\n', '\n')
    return before, after


def saved_codec(text, original, name):
    """How the new version `text` of a file is encoded, as (codec, byte prefix): as the original (codec_of), unless
    the original was read in a legacy 8-bit encoding and the new source declares another encoding, or none any more.
    Then it is saved in the one it declares, UTF-8 when none: the bytes always match the declaration LaTeX reads."""
    codec, prefix = codec_of(original, name)
    if decode_text(original, name)[1] not in (None, 'utf-16'):
        declared = _declared_encoding(text.encode('utf-8', errors='replace'), name)
        if declared != _declared_encoding(original, name):
            return declared or 'utf-8', b''
    return codec, prefix


def mixed_endings(text, original):
    """`text` (with \\n line breaks), a new version of the decoded file `original`, with the line breaks of a file
    that mixes CRLF and LF: an unchanged line and a line rewritten in place keep their own, an added line takes that
    of the line before it. Any other file is returned as it is (encode_as gives a uniform CRLF file its breaks)."""
    if '\r\n' not in original or crlf(original):
        return text
    carriage = [line.endswith('\r') for line in original.split('\n')[:-1]]
    carriage.append(carriage[-1])  # the last line has no break of its own
    a, b, ops = _ops(original.replace('\r\n', '\n'), text)
    out, last = [], carriage[0]
    for tag, i1, i2, j1, j2 in ops:
        for k in range(j2 - j1):
            if tag == 'equal' or (tag == 'replace' and i2 - i1 == j2 - j1):
                last = carriage[i1 + k]
            out.append(b[j1 + k] + ('\r\n' if last else '\n'))
    return ''.join(out[:-1]) + b[-1]


def line_breaks(text, original):
    """`text`, a new version of the decoded file `original` typed in a page (which reads \\r\\n, \\r and \\n alike and
    gives \\n back), with the line breaks of the file: a line kept or rewritten in place has its own, an added line that
    of the line before it. A file without any leaves `text` as it is."""
    breaks = re.findall(r'\r\n?|\n', original)
    if not breaks:
        return text
    plain = lambda value: value.replace('\r\n', '\n').replace('\r', '\n')
    text = plain(text)
    if len(set(breaks)) == 1:
        return text.replace('\n', breaks[0])
    _, lines, ops = _ops(plain(original), text)
    out, last = [], len(breaks) - 1  # the last line has no break of its own: when one follows it, that of the line before
    for tag, i1, i2, j1, j2 in ops:
        for j in range(j1, j2):
            # Lines rewritten as fewer or more: the last one is followed by the break that was not touched.
            i = i1 - 1 if tag == 'insert' else i2 - 1 if tag == 'replace' and j == j2 - 1 else min(i1 + j - j1, i2 - 1)
            mark = breaks[max(0, min(i, last))]
            if mark == '\n' and not lines[j] and out and out[-1] == '\r':
                mark = '\r'  # with the one before, \r\n would be a single break: the empty line would be gone
            out += lines[j], mark
    return ''.join(out[:-1])


def typed_version(text, original, name):
    """`text`, a new version typed in a page of the file `original` (its bytes), as bytes: in the encoding, with the
    byte-order mark and with the line breaks (line_breaks) the file has. Typed back to what it was, it is the file."""
    codec, prefix = codec_of(original, name)
    try:
        return prefix + line_breaks(text, decode_text(original, name)[0]).encode(codec)
    except UnicodeEncodeError:
        raise ValueError(f'The text has characters that {codec} cannot store; '
                         'remove them or save the file as UTF-8 elsewhere') from None


def encode_as(text, original, name):
    """`text` (with \\n line breaks) as the bytes of the file's new version: the original's encoding (saved_codec),
    byte-order mark and line breaks."""
    codec, prefix = saved_codec(text, original, name)
    if crlf(decode_text(original, name)[0]):
        text = text.replace('\n', '\r\n')
    try:
        return prefix + text.encode(codec)
    except UnicodeEncodeError as exc:
        raise ValueError(f'{name} is saved as {codec}, which cannot hold {text[exc.start:exc.end]!r}') from None


# -- the working copy and its tools -------------------------------------------------------------------------------

# Formats checked without running the code. A change that breaks a passing check is refused.
PARSED_FORMATS = ('py', 'json', 'ipynb')  # a notebook is JSON


class Draft:
    """The working copy a Revise worker edits. Nothing reaches the folder until the controller saves it."""

    names = frozenset({'read_document', 'search_document', 'edit_document', 'write_document', 'check_document',
                       'look_document'})

    def __init__(self, name, text, codec='utf-8', check=None, check_note='', look=None, looks=LOOKS, slides=None,
                 guard=None):
        self.name, self.text = name, text
        # A retry names its own refusal, even when it needs a different anchor or a full rewrite.
        self.guard = guard
        self.refused = {}
        self._next_refusal = 1
        self.changed = False
        self.codec = codec  # the codec the file is saved in, or a function of the working copy's text giving it
        self.check = check  # the working copy's text -> (ok, message), or None for a format without a check
        self.check_note, self.preview = check_note, None
        # (the working copy's text, a line) -> (what the images are, [(name, PNG bytes)]), or None when the worker
        # cannot be shown a page: another format than LaTeX, no poppler, a model that does not read images.
        self.look, self.max_looks = (look if looks > 0 else None), looks
        self.result_chars = 6000
        self.checks, self.looks, self.shown = 0, 0, None
        # The working copy's text -> the frames of a presentation (slides), or None for any other file. The worker
        # has their table from its instructions, and gets it again when its frames or their pages change.
        self.slides = slides
        self._frames = self._outline(slides(text)) if slides else None

    def schemas(self):
        string, integer = {'type': 'string'}, {'type': 'integer'}
        retries = {'type': 'array', 'items': integer, 'description':
                   'Only on a correction, list the IDs of refused changes this edit actually fixes.'}
        result = [
            schema('read_document', f'Read numbered lines of your working copy of {self.name}, with your changes so far. '
                   'Without end_line, as much as fits; a longer excerpt says where to continue.',
                   {'start_line': integer, 'end_line': integer, 'start_column': integer}),
            schema('search_document', 'The lines of your working copy that contain a literal text (case-insensitive), '
                   'with their numbers.', {'text': string}, ['text']),
            schema('edit_document', 'Replace an exact passage of your working copy. old_text must appear in it exactly '
                   'once (copy it from read_document, without the line numbers) unless replace_all is true. To insert, '
                   'include a neighbouring line in both old_text and new_text; to delete, give an empty new_text.',
                   {'old_text': string, 'new_text': string, 'replace_all': {'type': 'boolean'},
                    'retry_ids': retries}, ['old_text', 'new_text']),
            schema('write_document', 'Replace the whole working copy with new content. Only for a change that rewrites '
                   'most of the file (a reorganisation, a translation); otherwise use edit_document, which leaves the '
                   'rest of the file as it is.', {'content': string, 'retry_ids': retries}, ['content']),
        ]
        if self.check:
            result.append(schema('check_document', self.check_note, {}))
        if self.look:
            result.append(schema('look_document', LOOK_NOTE + f' At most {self.max_looks} in a run.',
                                 {'line': integer}, ['line']))
        return result

    def execute(self, name, arguments):
        modifying = name in ('edit_document', 'write_document')
        before = self.text
        retries = []
        try:
            if isinstance(arguments, str):
                arguments = json.loads(arguments or '{}')
            if not isinstance(arguments, dict):
                raise ValueError('Tool arguments must be an object')
            if name == 'check_document' and not self.check:
                raise ValueError('This format has no check')
            if name == 'look_document' and not self.look:
                raise ValueError('This file cannot be shown here')
            if modifying:
                arguments = arguments.copy()
                ids = arguments.pop('retry_ids', [])
                if (not isinstance(ids, list) or any(type(i) is not int or i not in self.refused for i in ids)
                        or len(ids) != len(set(ids))):
                    raise ValueError('Give each outstanding retry ID at most once and omit retry_ids for a new edit.')
                retries = ids
            value = str(getattr(self, name)(**arguments))
            if modifying:
                if self.text == before:
                    raise ValueError('The edit did not change the working copy.')
                self.changed = True
                for i in retries:
                    del self.refused[i]
                if self.refused:
                    value = f'Outstanding IDs {list(self.refused)}. Specify retry_ids on corrections.\n' + value
            return value if len(value) <= self.result_chars else value[:self.result_chars] + '\n[TRUNCATED]'
        except (ValueError, TypeError) as exc:
            if modifying:
                self.text = before
                if not retries:
                    retries = [self._next_refusal]
                    self._next_refusal += 1
                for i in retries:
                    self.refused[i] = str(exc)
                return (f'Tool error: {exc} Correct this change with edit_document or write_document using '
                        f'retry_ids={retries}. Nothing will be saved until all refused changes are fixed. '
                        f'Outstanding IDs: {list(self.refused)}.')
            return f'Tool error: {exc}'

    @staticmethod
    def _outline(rows):
        return [(row['frame'], row['title'], row['pages']) for row in rows or ()]

    def _slides_now(self):
        """After a change or a compile: the table of the frames again when frames were added, removed or renamed,
        or when a compile gives them other pages; '' otherwise (the lines of the first table then date from before
        the changes)."""
        if not self.slides:
            return ''
        rows = self.slides(self.text)
        outline = self._outline(rows)
        paged = bool(outline) and outline[0][2] is not None
        named = lambda rows: [row[:2] for row in rows if row[0]]  # the frames of the source, whatever their pages
        same = outline == self._frames if paged else named(outline) == named(self._frames)
        if same:
            return ''
        self._frames = outline
        return ('\n\nThe frames of the presentation changed' + ('' if paged else ' (their pages are known after the next '
                'check_document)') + ':\n' + frame_table(self.name, rows).rsplit('\n', 1)[0])

    def _numbered(self, start, end):
        lines = self.text.split('\n')
        return '\n'.join(f'{n}: {lines[n - 1]}' for n in range(max(1, start), min(end, len(lines)) + 1))

    def read_document(self, start_line=1, end_line=None, start_column=1):
        lines = self.text.split('\n')
        if type(start_line) is not int or start_line < 1 or (end_line is not None and (type(end_line) is not int
                                                                                      or end_line < start_line)):
            raise ValueError('Line bounds must be positive integers with start <= end')
        if type(start_column) is not int or start_column < 1:
            raise ValueError('start_column must be a positive integer')
        end = min(end_line or len(lines), len(lines))
        head = f'{self.name} (working copy): {len(lines)} lines; lines {start_line}-{end}\n'
        room, shown = self.result_chars - len(head) - 120, []
        for n in range(start_line, end + 1):
            column = start_column if n == start_line else 1
            prefix = f'{n}: '
            line = prefix + lines[n - 1][column - 1:]
            if shown and len(line) + 1 > room:
                return head + '\n'.join(shown) + f'\n[Continue read_document at start_line={n}]'
            if len(line) > room:
                next_column = column + room - len(prefix)
                return head + line[:room] + f'\n[Continue read_document at start_line={n}, start_column={next_column}]'
            shown.append(line)
            room -= len(line) + 1
        return head + '\n'.join(shown)

    def search_document(self, text):
        if not isinstance(text, str) or not text:
            raise ValueError('Give the literal text to find')
        needle = text.casefold()
        hits = []
        width = min(600, max(len(text), 120))
        for n, line in enumerate(self.text.split('\n'), 1):
            position = line.casefold().find(needle)
            if position < 0:
                continue
            left = max(0, position - width // 3) if len(line) > width else 0
            excerpt = line[left:left + width]
            where = f', column {left + 1}' if left or len(line) > width else ''
            hits.append(f'{n}{where}: {excerpt}')
            if len(hits) == 60:
                hits.append('[Showing the first 60 matching lines]')
                break
        return '\n'.join(hits) or 'No line of the working copy contains this text.'

    def _encodable(self, text):
        codec = self.codec(text) if callable(self.codec) else self.codec
        try:
            if len(text) > MAX_BYTES or len(text.encode(codec)) > MAX_BYTES:
                raise ValueError(f'The revised file exceeds {MAX_BYTES // (1024 * 1024)} MiB.')
        except UnicodeEncodeError as exc:
            raise ValueError(f'{self.name} is saved as {codec}, which cannot hold {text[exc.start:exc.end]!r}: write '
                             'it another way (a LaTeX command, an escape) and try again. The working copy is unchanged.') from None

    def _guarded(self, text):
        """Refuse a change that makes a file that parses fail to parse. A file that did not parse before (one being
        repaired) can be changed step by step."""
        if self.guard is None or self.guard(self.text)[0] is False:
            return
        ok, message = self.guard(text)
        if ok is not True:
            raise ValueError(f'This change was refused. The syntax check for {self.name} did not pass ({message}). '
                             'The working copy is unchanged. Include all the affected lines in one edit.')

    def edit_document(self, old_text, new_text, replace_all=False):
        if not isinstance(old_text, str) or not old_text or not isinstance(new_text, str):
            raise ValueError('Give a nonempty old_text and a new_text')
        old_text, new_text = old_text.replace('\r\n', '\n'), new_text.replace('\r\n', '\n')
        count = self.text.count(old_text)
        if not count:
            raise ValueError('old_text does not appear in the working copy. Read the passage again with read_document '
                             'and copy it exactly, omitting only the line numbers added by the tool.')
        if count > 1 and not replace_all:
            raise ValueError(f'old_text appears {count} times. Include more of the surrounding text so that it appears '
                             'once, or set replace_all to change every occurrence.')
        if len(self.text) + (len(new_text) - len(old_text)) * (count if replace_all else 1) > MAX_BYTES:
            raise ValueError(f'The revised file exceeds {MAX_BYTES // (1024 * 1024)} MiB.')
        text = self.text.replace(old_text, new_text) if replace_all else self.text.replace(old_text, new_text, 1)
        self._encodable(text)
        self._guarded(text)
        start = self.text[:self.text.index(old_text)].count('\n') + 1
        self.text = text
        end = start + new_text.count('\n')
        changed = f'Replaced {count} occurrences' if replace_all and count > 1 else 'Replaced the passage'
        return changed + (f'; lines {max(1, start - 2)}-{end + 2} now read:\n' + self._numbered(start - 2, end + 2)
                          if not (replace_all and count > 1) else '.') + self._slides_now()

    def write_document(self, content):
        if not isinstance(content, str) or not content.strip():
            raise ValueError('Give the whole new content of the file')
        content = content.replace('\r\n', '\n')
        self._encodable(content)
        self._guarded(content)
        self.text = content
        return f'The working copy now has {content.count(chr(10)) + 1} lines.' + self._slides_now()

    def check_document(self):
        if self.checks >= CHECKS:
            raise ValueError('The checks of this run are used up; finish with what you have.')
        self.checks += 1
        ok, message = self.check(self.text)
        if ok is None:
            return message
        if not ok:
            return 'The check fails:\n' + message
        if self.preview and self.changed and (shown := self.preview(self.text)):
            self._show(*shown)
            message = (message or 'The check passes.') + ' See the changed slides in the next message.'
        return (message or 'The check passes.') + self._slides_now()

    def look_document(self, line):
        if type(line) is not int or not 1 <= line <= self.text.count('\n') + 1:
            raise ValueError('Give a line number of your working copy')
        if self.looks >= self.max_looks:
            raise ValueError('The looks of this run are used up; finish with what you have.')
        self.looks += 1
        said, pictures = self.look(self.text, line)
        if pictures:
            self._show(said, pictures)
            said += f' The next message shows {"it" if len(pictures) == 1 else "them"}.'
        return said + self._slides_now()

    def _show(self, said, pictures):
        # The agent hands the images to the model after this round's tool results.
        if self.shown:
            caption, previous = self.shown
            self.shown = (caption + '\n' + said, previous + pictures)
        else:
            self.shown = (said + ' Look closely where a label meets a line, a curve or another label, and where a part '
                          'meets the edge of the page or of its neighbour: that is where a layout fails.', pictures)

    def take_shown(self):
        """What the tools rendered since the last call, once: (what the images are, [(name, PNG bytes)]) or None."""
        shown, self.shown = self.shown, None
        return shown


# -- checks -------------------------------------------------------------------------------------------------------

def assets(folder, exclude=()):
    """The files a LaTeX document in `folder` may read (inputs, packages, bibliographies, figures), as (relative
    path, bytes) pairs for writeup.compile_latex: up to ASSET_FILES files and ASSET_BYTES in all, ASSET_DEPTH folders
    deep, hidden files, symbolic links and `exclude` left out. The usual kinds (ASSET_SUFFIXES) come first."""
    base, paths, found, total = Path(folder), [], [], 0
    excluded = {Path(p) for p in exclude}
    for current, dirs, files in os.walk(base, followlinks=False):
        here = Path(current)
        depth = len(here.relative_to(base).parts)
        dirs[:] = sorted(d for d in dirs if depth < ASSET_DEPTH and not d.startswith('.') and d not in SKIP
                         and not (here / d).is_symlink())
        for name in sorted(files):
            path = here / name
            if (name.startswith('.') or path in excluded or path.is_symlink() or not path.is_file()):
                continue
            paths.append(path)
    for path in sorted(paths, key=lambda path: (path.suffix.lower() not in texfiles.SOURCES, path.suffix.lower() not in ASSET_SUFFIXES)):
        if len(found) >= ASSET_FILES:
            break
        try:
            size = path.stat().st_size
            if total + size <= ASSET_BYTES:
                found.append((path.relative_to(base).as_posix(), path.read_bytes()))
                total += size
        except OSError:
            continue  # LaTeX says so if the document needs it
    return found


def job_name(path):
    """A name for the scratch document that no file beside the source has: \\input{document} reads that file."""
    taken = {name.split('.')[0].lower() for name in os.listdir(Path(path).parent)}
    return next(name for name in itertools.chain(('document',), (f'document-{n}' for n in itertools.count(1)))
                if name not in taken)


def job_files(path, name='document'):
    """The files beside a LaTeX source that LaTeX reads under the document's own name (JOB_SUFFIXES), as assets
    named after the scratch document (`name`): a folder that holds paper.bbl and no .bib keeps its citations."""
    found = []
    for suffix in JOB_SUFFIXES:
        beside = Path(path).with_suffix(suffix)
        if beside.is_file() and not beside.is_symlink() and beside.stat().st_size <= MAX_BYTES:
            found.append((name + suffix, beside.read_bytes()))
    return found


def unresolved(result):
    """The citations and references a compile left undefined, by key: a PDF that shows them as question marks."""
    found = result.get('references') or {}
    keys = sorted({*found.get('citations', ()), *found.get('labels', ())})
    if not keys and re.search(r'There were undefined references|undefined citations', result.get('log') or '', re.I):
        keys = ['not named in the log']  # the kept end of a long log has the summary without the keys
    return keys


LOOK_NOTE = ('See your working copy as its reader will: the page of the compiled PDF that holds a line, shown to you as an '
             'image in the next message. When the line is inside a tikzpicture or holds an \\includegraphics, a second '
             'image shows that picture alone, enlarged. Use it for a visual change only (a figure, the layout of a page '
             'or a slide, a table): once before you change it, to see what is wrong, and once after, to see the '
             'result. Never for a change of words or formulas.')
_PICTURE = re.compile(r'\\(begin|end)\{tikzpicture\}')
_GRAPHICS = re.compile(r'\\includegraphics\*?\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}')
# Around a picture: it is typeset in a box that is not printed, and an empty box of its size takes its place.
_HIDDEN = ('\\leavevmode\\setbox0=\\hbox\\bgroup ', '\\egroup\\hbox to\\wd0{\\vrule width0pt height\\ht0 depth\\dp0\\hss}')


def _synctex_rows(synctex):
    """Read one gzip record at a time. Reject the whole map on a gzip or checksum failure."""
    with (synctex.reader() if isinstance(synctex, texfiles.PinnedFile) else io.BytesIO(synctex or b'')) as data:
        with gzip.GzipFile(fileobj=data, mode='rb') as stream:
            # Split batches, not the whole expansion. Only the boundary record needs a second read.
            # Records carry numbers and at most one local path. Missing separators in even a full
            # copy buffer beyond that boundary indicate a malformed map, not a document size limit.
            while piece := stream.read(shutil.COPY_BUFSIZE):
                if not piece.endswith(b'\n'):
                    piece += stream.readline(shutil.COPY_BUFSIZE)
                    if not piece.endswith(b'\n') and stream.peek(1):
                        raise ValueError('Malformed SyncTeX record')
                yield from piece.decode('utf-8', errors='replace').splitlines()


def page_of(synctex, line, main='document.tex'):
    """The page (from 1) of a compiled document that holds a line of its main source, from its SyncTeX data: the last
    page with output from that line, or from the first line after it that produced any. Beamer records a whole frame
    at its \\end{frame}; of a frame shown in steps, the last page is the one with every step. None when no line from
    there on produced output."""
    record, best, page, found = None, None, 0, None
    try:
        for row in _synctex_rows(synctex):
            if record is None and row.startswith('Input:') and row.endswith('/' + main):
                tag = row.split(':', 2)[1]
                record = re.compile(r'[\[(vhxkg$]' + re.escape(tag) + r',(\d+)[,:]')
            elif row[:1] == '{' and row[1:].isdigit():
                page = int(row[1:])
            elif page and record:
                match = record.match(row)
                if match and line <= int(match.group(1)) and (best is None or int(match.group(1)) <= best):
                    best, found = int(match.group(1)), page
    except (OSError, EOFError, zlib.error, ValueError):
        return None
    return found


def picture_at(text, line):
    """The picture a line (from 1) of a LaTeX source is in, as (first line, last line, the source with that picture
    hidden): the outermost tikzpicture around the line, or the \\includegraphics commands on the line itself. Hidden,
    the picture keeps its place and its size and prints nothing, and no line moves. None when the line is in no
    picture."""
    rows = text.split('\n')
    bare = [re.sub(r'(?<!\\)%.*', '', row) for row in rows]
    depth, start = 0, None
    for number, row in enumerate(bare, 1):
        for match in _PICTURE.finditer(row):
            if match.group(1) == 'begin':
                if depth == 0:
                    start = (number, match.start())
                depth += 1
            elif depth:
                depth -= 1
                if depth == 0 and start[0] <= line <= number:
                    rows[number - 1] = rows[number - 1][:match.end()] + _HIDDEN[1] + rows[number - 1][match.end():]
                    rows[start[0] - 1] = rows[start[0] - 1][:start[1]] + _HIDDEN[0] + rows[start[0] - 1][start[1]:]
                    return start[0], number, '\n'.join(rows)
        if number >= line and depth == 0:
            break
    if _GRAPHICS.search(bare[line - 1]):
        row = _GRAPHICS.sub(lambda match: _HIDDEN[0] + match.group(0) + _HIDDEN[1], bare[line - 1])
        rows[line - 1] = row + rows[line - 1][len(bare[line - 1]):]
        return line, line, '\n'.join(rows)
    return None


# -- the frames of a presentation -----------------------------------------------------------------------------------

_FRAME = re.compile(r'\\begin\{frame\}|\\frame(?![A-Za-z@])|\\maketitle(?![A-Za-z@])')
_FRAME_TITLE = re.compile(r'\\frametitle(?![A-Za-z@])')
FRAME_ROWS = 150  # the frames listed for a model


def _group(text, at):
    """The index after the brace group that opens at text[at], or None when it is not closed."""
    depth = 0
    for index in range(at, len(text)):
        if text[index] in '{}' and (index == 0 or text[index - 1] != '\\'):
            depth += 1 if text[index] == '{' else -1
            if depth == 0:
                return index + 1
    return None


def _after_options(text, at):
    """The index after the overlay specifications <...> and options [...] that follow a frame's opening."""
    while True:
        while text[at:at + 1] in (' ', '\t') or (text[at:at + 1] == '\n' and text[at + 1:at + 2] != '\n'):
            at += 1
        close = {'<': '>', '[': ']'}.get(text[at:at + 1])
        end = text.find(close, at) if close else -1
        if end < 0:
            return at
        at = end + 1


def _frame_title(text, at, stop):
    """The title of the frame whose content is text[at:stop]: the argument after its options, or its \\frametitle."""
    head = _after_options(text, at)
    named = _FRAME_TITLE.search(text, at, stop)
    if text[head:head + 1] != '{' and named:
        head = _after_options(text, named.end())
    end = _group(text, head) if text[head:head + 1] == '{' and head < stop else None
    title = ' '.join(text[head + 1:end - 1].split()) if end and end <= stop else ''
    if not title:
        body = text[at:stop]
        return ('(title page)' if any(mark in body for mark in ('\\titlepage', '\\maketitle', '\\inserttitle')) else
                '(table of contents)' if '\\tableofcontents' in body else '(no title)')
    return title if len(title) <= 70 else title[:67] + '...'


def frames(text):
    """The frames of a Beamer source, in its order, as [(first line, last line, title)] with lines from 1: the frame
    environments, the short form \\frame{...} and a \\maketitle outside a frame; what is commented out is not a
    frame. None when the file is not a Beamer document. Frames another file holds (\\input) are not seen here."""
    bare = '\n'.join(re.sub(r'(?<!\\)%.*', '', row) for row in text.split('\n'))
    start = bare.find('\\begin{document}')
    if start < 0 or not texcheck.is_beamer(bare[:start]):
        return None
    line = lambda index: bare.count('\n', 0, index) + 1
    found, at = [], start
    while True:
        match = _FRAME.search(bare, at)
        if not match:
            return found
        at = match.end()
        if match.group(0) == '\\maketitle':
            found.append((line(match.start()), line(match.start()), '(title page)'))
            continue
        if match.group(0) == '\\begin{frame}':
            inner = bare.find('\\end{frame}', at)
            stop = inner + len('\\end{frame}') if inner >= 0 else None
        else:
            at = _after_options(bare, at)
            stop = _group(bare, at) if bare[at:at + 1] == '{' else None
            at, inner = at + 1, (stop or 0) - 1
        if stop is None:
            continue
        found.append((line(match.start()), line(stop - 1), _frame_title(bare, at, inner)))
        at = stop


def shipped(synctex, main='document.tex'):
    """[(page, file, line)]: for each page of a compiled document, the source line LaTeX was reading when it
    shipped the page, from the SyncTeX data; `file` is None for the main source, the name of an \\input file
    otherwise. Beamer ships the pages of a frame at the frame's end."""
    files, pages, page = {}, [], None
    try:
        for row in _synctex_rows(synctex):
            if row.startswith('Input:'):
                tag, _, path = row[6:].partition(':')
                files[tag] = None if path.endswith('/' + main) else path.rsplit('/', 1)[-1]
            elif row[:1] == '{' and row[1:].isdigit():
                page = int(row[1:])
            elif page is not None and row[:1] == '[':
                box = re.match(r'\[(\d+),(\d+)[,:]', row)
                if box:
                    pages.append((page, files.get(box.group(1), '?'), int(box.group(2))))
                page = None
    except (OSError, EOFError, zlib.error, ValueError):
        return []
    return pages


def slides(text, synctex=None, main='document.tex'):
    """A Beamer source as its reader sees it: one row a frame, {'frame': its number in the source (from 1), 'pages':
    its pages in the compiled PDF, 'first', 'last': its lines, 'title'}. `pages` is None without SyncTeX data (the
    file was not compiled), and a frame shown in steps (\\pause, overlays, allowframebreaks) has several. A page
    no frame of the source makes has a row without a frame number: a page LaTeX makes at a line outside a frame
    (a section page, \\againframe), or the pages of the frames of an \\input file ('file'). None when the file is
    not a Beamer document."""
    found = frames(text)
    if found is None:
        return None
    rows = [{'frame': number, 'pages': [] if synctex else None, 'first': first, 'last': last, 'title': title}
            for number, (first, last, title) in enumerate(found, 1)]
    extra = []
    for page, file, line in shipped(synctex, main) if synctex else ():
        row = None if file else next((row for row in rows if row['first'] <= line <= row['last']), None)
        if row is None:
            same = extra and extra[-1]['pages'][-1] == page - 1 and (extra[-1].get('file'), extra[-1]['first']) == (file, None if file else line)
            row = extra[-1] if same else {'frame': None, 'pages': [], 'first': None if file else line, 'last': None if file else line,
                                          'title': f'(frames of {file})' if file else '(a page made at this line, outside a frame)',
                                          **({'file': file} if file else {})}
            if not same:
                extra.append(row)
        row['pages'].append(page)
    for row in extra:  # before the first frame that comes after it
        if row['first'] is not None:
            at = next((i for i, other in enumerate(rows) if other['first'] is not None and other['first'] > row['first']), len(rows))
        else:
            at = next((i for i, other in enumerate(rows) if other['pages'] and other['pages'][0] > row['pages'][0]), len(rows))
        rows.insert(at, row)
    return rows


def _span(numbers, none='none'):
    """Page or line numbers as text: '3', '6-8', '6, 9'."""
    if not numbers:
        return '?' if numbers is None else none
    runs = []
    for number in numbers:
        if runs and number == runs[-1][1] + 1:
            runs[-1][1] = number
        else:
            runs.append([number, number])
    return ', '.join(str(a) if a == b else f'{a}-{b}' for a, b in runs)


def frame_table(name, rows, worker=True):
    """The frames of a Beamer file (slides) as the table a model is given, with what the numbers mean. For the Revise
    worker (`worker`), who resolves the slide a request names; without pages for the Assistant, who is to pass the
    user's own words on. '' when there is nothing to list."""
    if not rows:
        return ''
    paged = worker and any(row['pages'] is not None for row in rows)
    lines = [(f"{row['frame'] or '-'} | " + (f"{_span(row['pages'])} | " if paged else '')
              + ('-' if row['first'] is None else _span(list(range(row['first'], row['last'] + 1))))
              + f" | {row['title']}") for row in rows[:FRAME_ROWS]]
    if len(rows) > FRAME_ROWS:
        lines.append(f'[{len(rows) - FRAME_ROWS} more frames are not listed]')
    head = (f'SLIDES OF {name} (a Beamer presentation), one frame a line: frame number in the source | '
            + ('pages of the compiled PDF | ' if paged else '') + 'source lines | title\n' + '\n'.join(lines) + '\n')
    if not worker:
        return head + ('The pages of the PDF are not known here, and a frame shown in steps takes several: the revise '
                       'worker has them. When the user names a slide, a page or a frame by its number, keep their own '
                       'words in the request of a revise ("slide 3") and do not put a frame you counted in their place.')
    if not paged:
        return head + ('The file could not be compiled as it is, so the pages of its PDF are unknown: take a slide the '
                       'user names by its number as the frame of that number.')
    return head + ('The user reads the PDF: a slide or a page they name by its number is the frame with that PDF page in '
                   'this table, also where the objective counted the frames otherwise (the ORIGINAL USER REQUEST decides); '
                   'a slide they name by its title or its content is that frame. The lines are those of the file before '
                   'your changes.')


def changed_slides(before, after, rows):
    """Of the rows of `after` (slides), the frames that `before` does not hold as they are: changed or new."""
    texts = lambda text: {'\n'.join(text.split('\n')[first - 1:last]) for first, last, _ in frames(text) or ()}
    old, lines = texts(before), after.split('\n')
    return [row for row in rows or () if row['frame'] and '\n'.join(lines[row['first'] - 1:row['last']]) not in old]


def slide_note(rows):
    """For the call that lists a revision's changes: which frames were changed, when a frame's number in the source
    and its page in the PDF differ (or the pages are unknown), so that the account says which slide was taken. ''
    when the two numberings agree for every changed frame."""
    odd = [row for row in rows if row['pages'] != [row['frame']]]
    if not odd:
        return ''
    named = '; '.join(f"frame {row['frame']} of the source, titled \"{row['title']}\", "
                      + ('whose page in the PDF is unknown' if row['pages'] is None else 'which no page of the PDF shows'
                         if not row['pages'] else f"which is page{'s' if len(row['pages']) > 1 else ''} {_span(row['pages'])} of the PDF")
                      for row in odd[:6])
    return ('\n\nTHE SLIDE CHANGED: ' + named + '. The number of a frame in the source and its page in the PDF differ '
            'here. If the request names a slide by a number, say first which one was taken, with its frame number, '
            'its title and its pages.')


def _slide_layout(text, log):
    """Keep location, magnitude and multiplicity. Two frames can trigger the same warning."""
    from .writeup import beamer_shrink_warnings
    rows = frames(text) or []
    issues = []

    def add(kind, amount, line):
        frame = next((i for i, (a, b, _) in enumerate(rows, 1) if line and a <= line <= b), None)
        issues.append((frame, kind, amount, line))

    for width, line in texcheck.wide_lines(log):
        add('wide', width, line)
    for height, line in texcheck.tall_frames(log):
        add('tall', height, line)
    for warning in beamer_shrink_warnings(log):
        add('shrink', warning['percent'], warning['line'])
    return [title for _, _, title in rows], issues


def _worse_layout(original, current):
    """Compare within each frame so fixing one overflow cannot pay for breaking another. Match frames by
    title sequence across insertions and deletions, by position within a renamed block of equal length."""
    old, before = original
    new, after = current
    if not before or not after:
        return after
    match = {None: None}
    for _, i, j, a, b in difflib.SequenceMatcher(None, old, new).get_opcodes():
        if j - i == b - a:
            match.update(zip(range(a + 1, b + 1), range(i + 1, j + 1)))
    allowances = {}
    for frame, kind, amount, line in before:
        allowances.setdefault((frame, kind), []).append(amount)
    for amounts in allowances.values():
        amounts.sort()
    worse = []
    for issue in sorted(after, key=lambda row: row[2], reverse=True):
        frame, kind, amount, line = issue
        previous = allowances.get((match.get(frame, -1), kind))
        if not previous or amount > previous.pop():
            worse.append(issue)
    return worse


def _layout_message(issues):
    lines = []
    for frame, kind, amount, line in issues:
        where = (f'frame {frame}, ' if frame else '') + (f'line {line}' if line else 'location unknown')
        what = f'text shrunk by {amount:g}%, exceeding the requested fit' if kind == 'shrink' else f'{amount:g}pt too {kind}'
        lines.append(f'{where}: {what}')
    return '\n'.join(lines)


def _compile_errors(result):
    lines = []
    for error in result['errors'][:6]:
        where = error.get('file')
        place = ('' if not error.get('line') else f"line {error['line']}: " if where == result.get('main', 'document.tex')
                 else f"{where}, line {error['line']}: " if where else '')
        lines.append(place + error['message'])
    return '\n'.join(lines) or 'LaTeX produced no PDF'


def _invalid_constant(token):
    raise ValueError(f'{token} is not a JSON number')


def warning_texts(result):
    """What went wrong beside LaTeX (the bibliography) in a build that has its PDF."""
    return [error['message'].rstrip('.') + (f" ({error['file']}, line {error['line']})" if error['file'] else '') + '.'
            for error in result['warnings']]


class Checker:
    """The check of a file's format, run on a version of its text: a LaTeX document is compiled with the files
    beside it, Python is compiled without execution and JSON is parsed. Its last successful TeX compile keeps the PDF and
    the citations and references that PDF leaves undefined."""

    def __init__(self, path, fmt, encoding=None, cancel=None, image_refs=(), base=None):
        from . import images
        self.path, self.fmt, self.encoding, self.cancel = Path(path), fmt, encoding, cancel
        self.pdf, self.synctex_result, self.unresolved, self.warnings = None, None, [], []
        self.base = base  # the interface root, up to which the document may read ../ files
        self._assets, self._built = None, None
        self._original_layout, self._views = None, {}
        self.slots = images.MAX_IMAGES - len(image_refs)
        self._room = images.MAX_TOTAL_BYTES - sum(ref['bytes'] for ref in image_refs)

    def applies(self, text):
        return self.fmt in PARSED_FORMATS or (self.fmt == 'tex' and '\\documentclass' in text)

    def accepts_repair(self, text):
        """A syntactically valid but empty Python module cannot replace a script being repaired."""
        if not text.strip() or self(text)[0] is not True:
            return False
        if self.fmt == 'py':
            # Comments, a docstring and placeholders such as pass or ... alone do no work.
            try:
                body = ast.parse(text).body
            except (SyntaxError, RecursionError, MemoryError):
                return False
            return any(not isinstance(node, ast.Pass) and not (
                isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant))
                for node in body)
        return True

    @property
    def note(self):
        if self.fmt == 'tex':
            return ('Compile your working copy with LaTeX, with the files beside it (inputs, packages, bibliography, '
                    'figures), and see its errors.')
        return f'Check the syntax of your {"Python" if self.fmt == "py" else "JSON"} working copy without running it.'

    def __call__(self, text):
        """(ok, message): ok is None when the check could not run (no LaTeX here, a fragment of a document, or a
        file nested too deeply to parse)."""
        nested = f'{self.path.name} is too deeply nested for its syntax check here: it was not checked.'
        if self.fmt == 'py':
            try:
                compile(text, self.path.name, 'exec', dont_inherit=True)
            except SyntaxError as exc:
                return False, f'line {exc.lineno}: {exc.msg}'
            except (ValueError, OverflowError) as exc:
                return False, str(exc)
            except (RecursionError, MemoryError):
                return None, nested
            return True, ''
        if self.fmt in ('json', 'ipynb'):
            try:
                json.loads(text, parse_constant=_invalid_constant)
            except json.JSONDecodeError as exc:
                return False, f'line {exc.lineno}: {exc.msg}'
            except ValueError as exc:
                return False, str(exc)
            except (RecursionError, MemoryError):
                return None, nested
            return True, ''
        if self.fmt != 'tex':
            return None, 'This format has no check.'
        if '\\documentclass' not in text:
            return None, 'This file is part of a larger document (it has no \\documentclass): it is not compiled alone.'
        if self._assets is None:
            self._name = job_name(self.path) if self.path.is_absolute() else 'document'
            self._assets = (assets(self.path.parent, exclude=(self.path, self.path.with_suffix('.pdf')))
                            + job_files(self.path, self._name))
        result = self._compile(text, synctex=True)
        self.synctex_result = result if result['ok'] else None
        self._built = (text, result)
        if not result['available']:
            return None, 'LaTeX (latexmk) is not installed here: the file cannot be compiled.'
        if result['ok']:
            self.pdf = result['pdf'] if result['pdf'] and len(result['pdf']) <= PDF_BYTES else None
            self.unresolved, self.warnings = unresolved(result), warning_texts(result)
            return True, ''
        self.pdf = None
        return False, _compile_errors(result)

    def _compile(self, text, **options):
        """Compile a version of the document where its file is. A new document has no folder yet, only a name."""
        from .writeup import compile_latex
        source, codec = compiler_source(text, self.encoding)
        return compile_latex(source, assets=self._assets, timeout=COMPILE_SECONDS, cancel=self.cancel, codec=codec,
                             folder=self.path.parent if self.path.is_absolute() else None, base=self.base,
                             name=self._name, **options)

    def check_slides(self, text, *, original=False):
        """A successful compile can introduce a layout defect. Only those introduced by this revision fail it."""
        ok, message = self(text)
        if not ok or not texcheck.is_beamer(text):
            return ok, message
        layout = _slide_layout(text, self._built[1]['log'])
        if original:
            self._original_layout = layout
        elif self._original_layout is not None and (worse := _worse_layout(self._original_layout, layout)):
            return False, ('The PDF compiles with new or worse slide layout warnings. Reflow the affected frames '
                           'without dropping content or forcing a smaller scale.\n' + _layout_message(worse))
        return True, ('Slide layout warnings from LaTeX:\n' + _layout_message(layout[1]) if layout[1] else '')

    def _reserve_image(self, image):
        from . import images
        if not image or self.slots <= 0 or len(image) > min(self._room, images.MAX_IMAGE_BYTES):
            return False
        self.slots -= 1
        self._room -= len(image)
        return True

    def preview(self, before, text):
        """Show the working copy's changed frames on a passing check. Count real images, including crops,
        against the same attachment budget as the user's images and any explicit looks."""
        from . import pdf_figures
        if not self.pdf or not self.slots or before == text:
            return None
        def parts(source):
            lines = source.split('\n')
            body, outside, start = [], [], 0
            for first, last, _ in frames(source) or ():
                outside.extend(lines[start:first - 1])
                body.append(lines[first - 1:last])
                start = last
            return body, outside + lines[start:]
        old, preamble = parts(before)
        new, current = parts(text)
        rows = self.slides(text) or []
        # A preamble or section change may alter every page. For local edits, compare by position
        # so replacing a frame with a duplicate of another one still requests a preview.
        if current == preamble and len(old) == len(new):
            rows = [r for r in rows if r['frame'] and old[r['frame']-1] != new[r['frame']-1]]
        shown, pictures = [], []
        for page in sorted({p for row in rows for p in row['pages'] or ()}):
            if not self.slots or self._room <= 0:
                break
            image = pdf_figures.page_image(self.pdf, page)
            if not image or sha256(image) in self._views.get(page, ()):
                continue
            if self._reserve_image(image):
                self._views.setdefault(page, set()).add(sha256(image))
                shown.append(page)
                pictures.append((f'slide-page-{page}.png', image))
        if pictures:
            return (f'Compiled pages {_span(shown)} of the changed frames. Check the layout against the request. '
                    'Keep the changes as they are if they work.', pictures)

    def slide_views(self):
        """Only report pages shown in the same position, with identical pixels, in the final PDF."""
        from . import pdf_figures
        pages = self._built[1].get('page_count')
        shown = []
        for page, digests in sorted(self._views.items()):
            if not pages or page <= pages:
                image = pdf_figures.page_image(self.pdf, page)
                if image and sha256(image) in digests:
                    shown.append(page)
        return (f'Rendered pages of the revised PDF shown to the worker: {_span(shown)}'
                + (f' ({len(shown)} of {pages}).' if pages else '.'))

    def slides(self, text):
        """The frames of this version of a Beamer source (slides), with their pages when its last compile here is of
        this very text; None for any other file."""
        if self.fmt != 'tex':
            return None
        built = self._built[1] if self._built and self._built[0] == text and self._built[1].get('ok') else {}
        return slides(text, built.get('synctex'), built.get('main', 'document.tex'))

    def can_look(self, text):
        """Whether a page of this LaTeX document can be rendered here (the model must still be one that reads images)."""
        from . import pdf_figures
        return self.fmt == 'tex' and self.applies(text) and pdf_figures.available()

    def look(self, text, line):
        """What a reader sees of a line of this version of the document, for the model to look at: (what the images
        are, [(name, PNG bytes)]). The first image is the page of the compiled PDF that holds the line. When the line
        is in a picture (picture_at), the second is that picture alone, enlarged: the document is compiled once more
        with the picture hidden, and the page is cut to what that changed on it. Raises ValueError, with the reason,
        when the page cannot be shown."""
        from . import images, pdf_figures
        from .writeup import compile_latex
        rows = text.split('\n')
        body = next((n for n, row in enumerate(rows, 1) if '\\begin{document}' in re.sub(r'(?<!\\)%.*', '', row)), None)
        if body is None or line <= body:
            raise ValueError('This line is in the preamble: give a line of the text, the figure or the table to see.')
        if self._built is None or self._built[0] != text:
            self(text)
        if self._built is None or self._built[0] != text:
            raise ValueError('Your working copy is no longer a whole document (it has no \\documentclass): it is not compiled.')
        result = self._built[1]
        if not result['available']:
            raise ValueError('LaTeX (latexmk) is not installed here: the file cannot be compiled.')
        if not result['ok']:
            raise ValueError('Your working copy does not compile, so there is no page to show:\n' + _compile_errors(result))
        page = page_of(result.get('synctex') or b'', line, result['main'])
        image = pdf_figures.page_image(result['pdf'], page) if page else None
        if image is None or len(image) > images.MAX_IMAGE_BYTES:
            raise ValueError(f'No page could be shown for line {line}: it prints nothing, or its page could not be rendered.')
        stem = re.sub(r'[^A-Za-z0-9]+', '-', self.path.stem).strip('-')[:40] or 'document'
        pictures = [(f'{stem}-page-{page}.png', image)]
        pages = result.get('page_count')
        said = f'Page {page}{f" of {pages}" if pages else ""} of your working copy as compiled, which holds line {line}.'
        picture = picture_at(text, line)
        if not picture and sha256(image) in self._views.get(page, ()):
            return said + ' This exact page has already been shown.', []
        if not self._reserve_image(image):
            raise ValueError('No room for another rendered page in the current image allowance.')
        if picture and self.slots:
            first, last, hidden = picture
            other = self._compile(hidden)
            box = (pdf_figures.changed_box(result['pdf'], other['pdf'], page)
                   if other['ok'] and other.get('page_count') == pages else None)
            close = pdf_figures.page_image(result['pdf'], page, box=(box[0] - 6, box[1] - 6, box[2] + 6, box[3] + 6)) if box else None
            if self._reserve_image(close):
                pictures.append((f'{stem}-lines-{first}-{last}.png', close))
                said += (f' A second image shows the picture of line{f"s {first}-{last}" if last > first else f" {first}"}'
                         ' alone, enlarged.')
        self._views.setdefault(page, set()).add(sha256(image))
        return said, pictures


# -- what the worker is asked, and the list of changes ------------------------------------------------------------

# How a source the objective gives is added to a LaTeX file: cited where it supports a sentence and listed in the file's
# own bibliography. The worker changes no other file, so it cannot start a .bib; a list of links is not a bibliography.
LATEX_SOURCES = ('SOURCES IN LATEX: cite a source the objective gives with \\cite{key} in the sentence it supports, and '
                 'list it in a thebibliography environment before \\end{document}: one \\bibitem{key} with the authors, '
                 'the title, the year and, when given, the address as \\url{...} (add \\usepackage{url} if the file does '
                 'not load it or hyperref). If the file already has a bibliography, add to it in its own form. Never '
                 'list sources in an itemize or enumerate list.')


def instructions(name, lines, check_note='', look=False, slides=''):
    """What the Revise worker is asked to do, appended to its goal: first the table of the frames of a presentation
    (`slides`, from frame_table), then the rules."""
    check = (' Before you finish, call check_document (' + check_note[0].lower() + check_note[1:].rstrip('.') +
             ') and fix the errors your changes caused.') if check_note else ''
    if look:
        check += (' When the change is visual (a figure, the layout of a page or a slide, a table), call look_document on '
                  'a line of it before you change it, and again after your change: judge the result from the image, and '
                  'do not work a drawing out in your head when you can look at it.')
    return (('\n\n' + slides if slides else '') + ('\n\n' + LATEX_SOURCES if name.lower().endswith('.tex') else '') +
            '\n\nFILE TO MODIFY: ' + name + f' ({lines} lines). The user asked for a modification of this existing file. '
            'You work on a copy of it: read_document and search_document read your copy, edit_document and '
            'write_document change it; the harness saves it in place when you finish and shows the user every change. '
            'Make every change the objective asks for, and nothing else: keep the rest of the file exactly as it is '
            '(wording, formatting, indentation, notation, language, line breaks), and change no other file. Read each '
            'passage before you change it; use read_file only for the other files you need.' + check +
            ' You only write: you cannot search, prove or compute. What you add comes from the objective (it carries the '
            'results of the workers that ran before you), the conversation and the files. Never write a proof, the '
            'outline of a proof, a computed value or a citation that they do not give. An argument that they do give '
            'can go in, a repair proposed by a review included, once you have checked each step against the '
            'hypotheses of the file. Leave it out if a step fails or needs a hypothesis that the file does not '
            'have. Never change a statement or its hypotheses to make an argument fit unless the '
            'objective asks for it. '
            'A definition, a rewording, a reorganisation or a translation '
            'is yours to write. If part of the objective needs content they do not give, leave that part out. '
            'You cannot run the file either: never say what running it gives. When the user reports a defect (a bug, '
            'a wrong result, an error), trace the reported behaviour through the code by hand, on the user\'s own '
            'example when there is one, before concluding. If you still cannot find its cause, say what you examined '
            'and that you did not find it. Never answer that the file already works.'
            ' When you have finished, briefly say what you changed. Then add a final line for each of these that '
            'applies, with the change it concerns and why. "NOT REVIEWED: " an argument you wrote in that no reviewer '
            'has passed. "NOT NEEDED: " a requested change that the file no longer calls for (the passage it names is no '
            'longer there, or already says what was asked). "LEFT OUT: " a requested change you did not make, when '
            'the others stand without it: they are saved, and the user reads your line. "UNFINISHED: " the same when '
            'they do not stand without it: then nothing is saved. The '
            'controller reports validation and compilation separately.')


STATED = {'NOT REVIEWED': 'Written in, and passed by no reviewer:',
          'NOT NEEDED': 'Not changed, because the file no longer calls for it:',
          'LEFT OUT': 'Asked for and not done:'}


def stated(reply):
    """What a Revise worker declares at the end of its reply (instructions), by label. The account of a revision is written
    from its diff, where a change not made or an argument not reviewed cannot appear. These are listed beside it."""
    found, label, quoted = {}, None, False
    for line in str(reply or '').splitlines():
        if line.lstrip().startswith('```'):
            quoted, label = not quoted, None  # the reply may itself quote a file
            continue
        if quoted:
            continue
        if opened := re.match(r'\W*(?:\d+\W+)?(' + '|'.join(STATED) + r')\b[\s:：*_`|—–-]*(.*)', line):
            label = opened[1]
            found.setdefault(label, []).append(opened[2].strip('*_`| '))
        elif label and line.strip():
            found[label][-1] += ' ' + line.strip()  # a reason can take several lines, and a list can follow the label
        elif label and found[label][-1]:
            label = None
    return {label: list(dict.fromkeys(readable_summary(t) or t for t in items if t)) or ['(no detail given)'] for label, items in found.items()}


def stated_text(found):
    """These declarations as paragraphs of the account; '' when there are none."""
    return '\n\n'.join(title + '\n' + '\n'.join('- ' + item for item in found[label])
                       for label, title in STATED.items() if found.get(label))


def fix_prompt(message):
    return ('Your changes broke the file: its check passed before them and fails now:\n' + message +
            '\nFix these errors in your working copy with edit_document, changing nothing else, then check it again. '
            'Reply in one sentence when it is fixed.')


def summary_prompt(name, request, diff, slide='', user_message=''):
    """The model call that explains a revision to the user: what the document now says, not its source lines (the
    changes view shows those). `slide` (slide_note) names the frames changed in a presentation whose frame numbers
    and pages differ. `user_message`: what the user wrote, which tells the language of the reply (the request is the
    routing's, and without the user's own words a reply came out in another language)."""
    language = (' in the language of the user’s message ("' + ' '.join(user_message.split())[:300] + '")'
                if user_message.strip() else ', in the user’s language')
    return ('The file ' + name + " was changed at the user's request:\n" + request.strip() + slide +
            '\n\nDescribe the substantive edits visible in the diff' + language + '. Name the passages and '
            'what changed in each. Be brief: no title or heading (the interface already names the file and counts '
            'the lines), and nothing about how you worked or what you did not check. The controller reports any '
            'unfinished work, checks and compilation separately.\n\nSAVED DIFF (- before, + after):\n' + diff)


# A chat-template control mark (`<|im_start|>`, `<|im_end|>`, `<|tool_call|>`…): the sign of a tool call written as
# text by a model that was given no tool for this call.
_CONTROL_MARK = re.compile(r'<\|[A-Za-z_][\w ./-]{0,40}\|>')


def readable_summary(text):
    """A model's account of a revision, or '' when it is not prose to show the user: empty, or holding chat-template
    control marks. A DS4 summary call once answered `<|im_start|>assistant to=bash<|im_end|> cat notes.md<|im_end|>`,
    which was saved and shown under "What changed, in words"; the caller then lists the changed lines instead."""
    text = str(text or '').strip()
    return '' if _CONTROL_MARK.search(text) else text


def literal_summary(before, after):
    """An exact account of a single, short, one-line replacement without asking a model to describe it."""
    a, b, ops = _ops(before, after)
    edits = [op for op in ops if op[0] != 'equal']
    if len(edits) != 1:
        return ''
    tag, i1, i2, j1, j2 = edits[0]
    if tag != 'replace' or i2 - i1 != 1 or j2 - j1 != 1:
        return ''
    old, new = a[i1].strip(), b[j1].strip()
    if max(len(old), len(new)) > 120 or not old or not new or old == new or '`' in old + new:
        return ''
    return f'`{old}` → `{new}`'


def unified(before, after, name, limit=40000, labels=('before', 'after')):
    """The changes as a unified diff for a model, cut at `limit` characters with a note of what is left out."""
    a, b, ops = _ops(before, after)
    if not any(tag != 'equal' for tag, *_ in ops):
        return ''
    def changes():
        yield f'--- {name} ({labels[0]})'
        yield f'+++ {name} ({labels[1]})'
        for index, (tag, i1, i2, j1, j2) in enumerate(ops):
            if tag == 'equal':
                continue
            previous = ops[index - 1] if index else None
            following = ops[index + 1] if index + 1 < len(ops) else None
            head = min(2, previous[2] - previous[1]) if previous and previous[0] == 'equal' else 0
            tail = min(2, following[2] - following[1]) if following and following[0] == 'equal' else 0
            yield f'@@ -{i1-head+1},{i2-i1+head+tail} +{j1-head+1},{j2-j1+head+tail} @@'
            for line in a[i1-head:i1]:
                yield ' ' + line
            for i in range(i1, i2):
                yield '-' + a[i]
            for j in range(j1, j2):
                yield '+' + b[j]
            for line in a[i2:i2+tail]:
                yield ' ' + line
    shown, size = [], 0
    for line in changes():
        if size + len(line) + 1 > limit:
            shown.append(line[:max(0, limit - size)])
            shown.append('[... the remaining changes exceed this excerpt]')
            break
        shown.append(line)
        size += len(line) + 1
    return '\n'.join(shown)


def _hunks(base, other):
    """The changes from `base` to `other` (lists of lines) as blocks: (start, end, lines, first, last), the base lines
    [start, end) replaced by `lines`, which are other[first:last]; an insertion has start == end. Adjacent changes
    form one block: what the user changed in one place (a formula over several lines) is kept or dropped as a whole."""
    blocks = []
    for tag, i1, i2, j1, j2 in _ops('\n'.join(base), '\n'.join(other))[2]:
        if tag == 'equal':
            continue
        if blocks and blocks[-1][1] == i1 and blocks[-1][4] == j1:
            start, _, lines, first, _ = blocks.pop()
            blocks.append((start, i2, lines + other[j1:j2], first, j2))
        else:
            blocks.append((i1, i2, other[j1:j2], j1, j2))
    return blocks


def merge(base, ours, theirs):
    """Three-way merge, line by line, of a revision (`ours`, the worker's version of `base`) with the changes made to
    the file meanwhile (`theirs`, by the user or another program). Changes in different places are all kept; when both
    add lines at the same place, theirs come below ours. A block of theirs that touches lines the revision changed,
    or that a change of the revision falls inside, is dropped whole. Returns (text, dropped): the lines of `theirs`,
    as (first, last) numbers from 1, whose changes were dropped."""
    a, w, u = base.split('\n'), ours.split('\n'), theirs.split('\n')
    kept, dropped = [(start, end, lines, 0) for start, end, lines, _, _ in _hunks(a, w)], []
    mine = list(kept)
    for start, end, lines, first, last in _hunks(a, u):
        if any(start == s and end == e and lines == l for s, e, l, _ in mine):
            continue  # the same change on both sides
        clash = False
        for s, e, _, _ in mine:
            if s < e and start < end:
                clash = start < e and s < end  # both change some of the same lines
            elif s < e:
                clash = s < start < e  # theirs inserted inside lines the revision changed
            elif start < end:
                clash = start < s < end  # the revision inserted inside lines they changed
            if clash:
                break
        if clash:
            dropped.append((first + 1, max(first + 1, last)))
        else:
            kept.append((start, end, lines, 1))
    out, at = [], 0
    # In base order; at one place an insertion comes before a replacement, and ours before theirs.
    for start, end, lines, owner in sorted(kept, key=lambda k: (k[0], k[1] > k[0], k[3])):
        out += a[at:start] + lines
        at = max(at, end)
    out += a[at:]
    return '\n'.join(out), dropped


def counts(before, after):
    """(lines added, lines removed)."""
    added = removed = 0
    for tag, i1, i2, j1, j2 in _ops(before, after)[2]:
        if tag != 'equal':
            removed += i2 - i1
            added += j2 - j1
    return added, removed


def fallback_summary(before, after):
    """The changed line ranges, when no model could list the changes."""
    lines = lambda start, end: f'Line {start + 1}' if end - start == 1 else f'Lines {start + 1}–{end}'
    items = []
    for tag, i1, i2, j1, j2 in _ops(before, after)[2]:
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
    matcher = difflib.SequenceMatcher(None, a, b, autojunk=len(a) + len(b) > 400)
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


def _ops(before, after, *, legacy=False):
    """The two versions' lines and their opcodes: the changed blocks the interface shows and reverts one by one are
    the opcodes other than 'equal', numbered in order from 0."""
    a, b = before.split('\n'), after.split('\n')
    if legacy:
        # A saved block number identifies an opcode produced by this exact historical matcher.
        return a, b, difflib.SequenceMatcher(None, a, b, autojunk=len(a) + len(b) > 40000).get_opcodes()
    ops = []
    positions = None

    def equal(i, j, n):
        if n:
            if ops and ops[-1][0] == 'equal':
                _, first_i, _, first_j, _ = ops.pop()
                ops.append(('equal', first_i, i+n, first_j, j+n))
            else:
                ops.append(('equal', i, i+n, j, j+n))

    def compare(i, end_a, j, end_b):
        nonlocal positions
        start_i, start_j = i, j
        while i < end_a and j < end_b and a[i] == b[j]:
            i, j = i + 1, j + 1
        equal(start_i, start_j, i - start_i)
        tail = 0
        while i < end_a and j < end_b and a[end_a - 1] == b[end_b - 1]:
            end_a, end_b, tail = end_a - 1, end_b - 1, tail + 1
        na, nb = end_a - i, end_b - j
        if na * nb <= 4_000_000:
            matcher = difflib.SequenceMatcher(None, a[i:end_a], b[j:end_b])
            for tag, i1, i2, j1, j2 in matcher.get_opcodes():
                ops.append((tag, i+i1, i+i2, j+j1, j+j2))
        else:
            # Split at a line unique in the new text, in the middle half of the old text.
            # This keeps distant edits separate while bounding the work on repetitive documents.
            if positions is None:
                positions = {}
                for k, line in enumerate(b):
                    positions[line] = -1 if line in positions else k
            anchor = next((k for k in range(i + na//4, end_a - na//4)
                           if j <= positions.get(a[k], -1) < end_b), None)
            if anchor is not None:
                other = positions[a[anchor]]
                compare(i, anchor, j, other)
                equal(anchor, other, 1)
                compare(anchor + 1, end_a, other + 1, end_b)
            elif na == nb:
                start = i
                for k in range(i + 1, end_a + 1):
                    same = a[start] == b[j + start - i]
                    if k == end_a or (a[k] == b[j + k - i]) != same:
                        ops.append(('equal' if same else 'replace', start, k, j+start-i, j+k-i))
                        start = k
            else:
                ops.append(('replace', i, end_a, j, end_b))
        equal(end_a, end_b, tail)

    compare(0, len(a), 0, len(b))
    return a, b, ops


def lines_in(old, new):
    """Where each line of `old` is in `new`, as a range of line indices: one line, unless lines were added or removed
    there."""
    found = []
    for _, i1, i2, j1, j2 in _ops(old, new)[2]:
        one = i2 - i1 == j2 - j1
        found += [range(j1 + n, j1 + n + 1) if one else range(j1, j2) for n in range(i2 - i1)]
    return found


def blocks(before, after):
    """Number of separately reversible changes in a new revision."""
    return sum(tag != 'equal' for tag, *_ in _ops(before, after)[2])


def compose(before, after, reverted=(), *, comparison=None):
    """The text after the revision with the blocks numbered in `reverted` put back as they were before it."""
    a, b, ops = _ops(before, after) if comparison is None else comparison
    out, block = [], 0
    for tag, i1, i2, j1, j2 in ops:
        if tag == 'equal':
            out += a[i1:i2]
            continue
        out += a[i1:i2] if block in reverted else b[j1:j2]
        block += 1
    return '\n'.join(out)


def rows(before, after, context=CONTEXT, *, legacy=False):
    """The diff as rows for the interface: unchanged lines ('context'), removed ('del') and added ('add') lines with
    their numbers in the old and the new version (and the changed words of a modified line), each changed line with
    the number of its block. Only `context` unchanged lines are shown around each change, the runs between them
    folded into one 'skip' row, which carries them while they fit so that they can be unfolded. Returns
    (rows, truncated)."""
    a, b, ops = _ops(before, after, legacy=legacy)
    out, budget, block = [], EXPANDABLE_CHARS, -1

    def context_rows(i1, j1, n):
        for k in range(min(n, DIFF_ROWS + 1 - len(out))):
            out.append({'type': 'context', 'old': i1 + k + 1, 'new': j1 + k + 1, 'text': a[i1 + k]})

    for index, (tag, i1, i2, j1, j2) in enumerate(ops):
        if tag == 'equal':
            head = 0 if index == 0 else context
            tail = 0 if index == len(ops) - 1 else context
            if i2 - i1 <= head + tail + 1:
                context_rows(i1, j1, i2 - i1)
                if len(out) > DIFF_ROWS:
                    return out[:DIFF_ROWS], True
                continue
            context_rows(i1, j1, head)
            count = i2 - tail - i1 - head
            skip = {'type': 'skip', 'old': i1 + head + 1, 'new': j1 + head + 1, 'count': count}
            if count <= min(budget, DIFF_ROWS):
                folded = a[i1 + head:i2 - tail]
                size = sum(len(line) + 1 for line in folded)
                if size <= budget:
                    skip['lines'] = folded
                    budget -= size
            out.append(skip)
            context_rows(i2 - tail, j2 - tail, tail)
        else:
            block += 1
            remaining = DIFF_ROWS + 1 - len(out)
            removed = a[i1:min(i2, i1 + remaining)]
            added = b[j1:min(j2, j1 + remaining - len(removed))]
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


def save_build(root, chat_id, rev_id, side, build, *, merged_pdf=None):
    """Keep the build alongside the version so undo and interrupted saves retain their exact source links."""
    if build or merged_pdf is not None:
        folder = _folder(root, chat_id, rev_id)
    if merged_pdf is not None:
        _atomic_write(folder / 'merged.pdf', merged_pdf)
    if build:
        meta, data = build
        _atomic_write(folder / (side + '.synctex.gz'), data)
        _atomic_write(folder / (side + '.build.json'), json.dumps(meta).encode('utf-8'))


def restore_build(root, chat_id, record, path, side):
    """A legacy before.pdf alone is not evidence that the source produced it."""
    from .gui import texsync
    # A merge may publish the PDF checked before the concurrent edits. Keep the actual build's digest
    # and map, just as when the user saved the merged text in the editor after that build.
    earlier = side == 'merged' and not record.get('merged_pdf_current')
    if earlier:
        side = 'after'
    try:
        folder = _folder(root, chat_id, record['id'])
        meta = json.loads(_read(folder / (side + '.build.json')))
        if (not isinstance(meta, dict) or not isinstance(meta.get('tex'), str)
                or meta.get('pdf_sha') != record.get(side + '_pdf_sha')
                or record.get(side + '_sha') not in (meta.get('tex_sha'), meta.get('saved_sha'))):
            return
        if earlier and record.get('merged_pdf_sha') == meta.get('pdf_sha'):
            meta['saved_sha'] = record.get('merged_sha')
        texsync.restore(path, meta, texfiles.PinnedFile(folder / (side + '.synctex.gz')))
    except (OSError, ValueError):
        pass  # The files are durable. A missing or unreadable map does not authorize replacement.


def save_version(root, chat_id, record, *, after, before=None, before_pdf=None, after_pdf=None, draft=None,
                 before_build=None, after_build=None):
    """Keep one version of a file the conversation wrote: `record` (its metadata, with its id) and the file's bytes
    after the change, and before it for a revision (with any associated PDFs). When a syntax repair replaced
    a newly generated draft, keep the first draft alongside the final version for recovery."""
    folder = _folder(root, chat_id, record['id'], create=True)
    for name, data in (('after', after), ('before', before), ('before.pdf', before_pdf), ('after.pdf', after_pdf),
                       ('draft', draft)):
        if data is not None:
            _atomic_write(folder / name, data)
    save_build(root, chat_id, record['id'], 'before', before_build)
    save_build(root, chat_id, record['id'], 'after', after_build)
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
    """A kept version's bytes ('before', 'after', 'before.pdf', 'after.pdf', 'draft' the first draft; 'partial', the
    file after some blocks were put back, only in versions saved before block reverts counted as the user's edits), or
    None."""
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
                record = load(root, chat_id, entry.name)
                if record.get('kind') in ('create', 'revise', ATTACHED):
                    found.append(record)
            except (OSError, ValueError):
                continue
    return sorted(found, key=lambda record: record.get('created', ''))


def discard(root, chat_id, rev_id):
    """Forget a version whose file was never written (its save was refused)."""
    folder = _folder(root, chat_id, rev_id)
    if folder.exists():
        _directory(folder)
        shutil.rmtree(folder)


def prune(root, chat_id, keep):
    """Once the version `keep` of a file is published, delete the conversation's earlier versions of the same file
    with their PDFs: a conversation keeps one pair per file (the version before its latest change, and after it). A
    save that did not finish is not a version yet (records) and stays for its resume. With the debugging switch
    (KEEP_ENV), every version is kept."""
    if keep_versions():
        return
    current = load(root, chat_id, keep)
    if current.get('kind') in ('create', 'revise') and current.get('format') == 'tex':
        # Only the previous map is needed for undo. The active one now lives with the viewer.
        folder = _folder(root, chat_id, keep)
        for name in ('after.synctex.gz', 'after.build.json', 'merged.synctex.gz', 'merged.build.json', 'merged.pdf'):
            try:
                (folder / name).unlink(missing_ok=True)
            except OSError:
                pass  # The version is already published.
    for record in records(root, chat_id):
        if record['id'] != keep and record['path'] == current['path']:
            try:
                discard(root, chat_id, record['id'])
            except (OSError, ValueError):
                continue


def saved_since(root, path, since, exclude):
    """Whether a version of `path` was published by another revision or document (in any conversation) after
    `since` (an ISO time): a revision of a file another one changed meanwhile is not merged but refused."""
    base = Path(root) / '.mathagent' / 'revisions'
    if not since or not base.is_dir():
        return False
    try:
        cutoff = datetime.fromisoformat(since).timestamp() - 1
    except ValueError:
        cutoff = 0
    for meta in base.glob('*/*/meta.json'):
        try:
            if meta.is_symlink() or meta.stat().st_mtime < cutoff:
                continue  # unchanged since: published before
            record = json.loads(meta.read_text('utf-8'))
        except (OSError, ValueError):
            continue
        if (isinstance(record, dict) and record.get('id') != exclude and record.get('path') == path
                and record.get('kind') in ('create', 'revise')
                and (record.get('published_at') or record.get('created') or '') > since):
            return True
    return False


def keep_attached(root, chat_id, paths):
    """Keep, as the conversation's first version of it, each text file the user gave it (attached to a message it
    was sent, or the notes of a notes conversation) that it has no version of yet. From that version the first Revise
    of the file sees the edits the user made since (changes_since), as for a file a worker wrote, and the main agent
    can show them (Versions). A later version of the file replaces it (prune). Returns the paths kept; a file that is
    not a revisable text file, or cannot be read, is skipped."""
    try:
        workspace = tools.Workspace(root)
        known = {record['path'] for record in records(root, chat_id)}
    except (OSError, ValueError):
        return []
    kept = []
    for name in dict.fromkeys(paths):
        try:
            path = workspace.path(name)
            relative = path.relative_to(workspace.root).as_posix()
            if relative in known or not is_revisable(path):
                continue
            data = revision_bytes(root, path)
            save_version(root, chat_id, {'id': new_id(), 'kind': ATTACHED, 'chat_id': chat_id, 'path': relative,
                                         'format': path.suffix.lower().lstrip('.'), 'created': _now(),
                                         'after_sha': sha256(data)}, after=data)
        except (OSError, ValueError):
            continue
        known.add(relative)
        kept.append(relative)
    return kept


def changes_since(root, chat_id, path, current, limit=8000):
    """For the Revise worker about to change `path`: what changed in the file since this conversation last had it,
    as a diff from that version to `current`, the text it edits. That version is the one its workers left (a document
    created, a file revised) or the one the user attached (keep_attached); what changed since is the user's edits (or
    a revert). Then the last change the conversation made (the kept pair, before to after), to undo or adjust it. ''
    when the conversation has no version of the file."""
    record = next((r for r in reversed(records(root, chat_id)) if r['path'] == path), None)
    if record is None:
        return ''
    name = Path(path).name
    left = decode_text(blob(root, chat_id, record['id'], 'after') or b'', name)[0].replace('\r\n', '\n')
    when = record.get('created', '')[:16].replace('T', ' ')
    if record.get('kind') == ATTACHED:
        had, side = f'The user attached this file to this conversation ({when} UTC)', 'the file as the user attached it'
        heading = f'CHANGES THE USER MADE TO THIS FILE SINCE ATTACHING IT TO THIS CONVERSATION ({when} UTC)'
    else:
        made = 'created' if record.get('kind') == 'create' else 'last modified'
        asked = f", asked as: {record['request']}" if record.get('request') else ''
        had, side = f'This conversation {made} this file ({when} UTC{asked})', 'the version this conversation left'
        heading = f'CHANGES SINCE THIS CONVERSATION {made.upper()} THIS FILE ({when} UTC{asked})'
    # The change itself, from the kept pair: without it a request to undo or adjust it has no version to go back to.
    last = ''
    if record.get('kind') == 'revise':
        before = decode_text(blob(root, chat_id, record['id'], 'before') or b'', name)[0].replace('\r\n', '\n')
        shown = unified(before, left, name, limit=max(500, limit // 2), labels=('before that change', 'as it left the file'))
        if shown:
            last = ('\n\nTHE LAST CHANGE THIS CONVERSATION MADE TO THIS FILE'
                    + (' (the user reverted it afterwards)' if record.get('reverted') else '')
                    + ': lines starting with - are the version before it, + the version it left. Use it when the '
                    'objective is to undo, redo or adjust that change; earlier changes are no longer kept.\n' + shown)
            limit = max(500, limit // 2)
    if left == current:
        return f'\n\n{had}; it has not changed since.' + last
    return (f'\n\n{heading}: lines starting with - are {side}, + the file now. They are the user\'s own edits (or a '
            'revert): keep them unless the objective asks otherwise. When the objective refers to what the user added '
            'or asked in the file, it is in these lines.\n'
            + unified(left, current, name, limit=limit, labels=(side, 'now')) + last)


def delete_chat(root, chat_id):
    """Forget the earlier versions of a deleted conversation's files; the files keep their latest version."""
    base = _folder(root, chat_id)
    if base.exists():
        _directory(base)
        shutil.rmtree(base)


def _create(path, data):
    """Create a file that must not exist yet, where hard links are unavailable: still exclusive, and removed again
    if its bytes cannot all be written."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def replace_file(path, data, expected):
    """Compare and replace, create, or delete (data=None) under the workspace writers' shared lock."""
    path = Path(path)
    temporary = None
    try:
        if data is not None:
            fd, temporary = tempfile.mkstemp(prefix='.revise-', dir=path.parent)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        with _WRITE_LOCK:
            try:
                info = path.lstat()
            except FileNotFoundError:
                info = None
            if info is not None and not stat.S_ISREG(info.st_mode):
                raise ValueError(f'{path.name} is not a regular file')
            current = None
            if info is not None and expected is not None:
                digest = hashlib.sha256()
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(chunk)
                current = digest.hexdigest()
                try:
                    final = path.lstat()
                except FileNotFoundError:
                    final = None
                if (final is None or (info.st_ino, info.st_dev, info.st_size, info.st_mtime_ns) !=
                        (final.st_ino, final.st_dev, final.st_size, final.st_mtime_ns)):
                    raise FileExistsError(f'{path.name} {CHANGED_SINCE}')
            if (info is None) != (expected is None) or current != expected:
                raise FileExistsError(f'{path.name} {CHANGED_SINCE}')
            if data is None:
                path.unlink()
            else:
                os.chmod(temporary, stat.S_IMODE(info.st_mode) if info else 0o644)
                if info is None:
                    try:
                        os.link(temporary, path)  # Atomic no-clobber creation, even against an external writer.
                    except OSError as exc:
                        if exc.errno not in (errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):
                            raise
                        _create(path, data)  # a file system without hard links
                else:
                    os.replace(temporary, path)
    finally:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)


def _workspace_file(root, relative, pdf=False):
    return tools.Workspace(root).path(relative, pdf=pdf)


def revision_bytes(root, path):
    """Recheck the bytes used for a revision even if the file changed after path resolution."""
    data = tools.source_bytes(path, limit=MAX_BYTES)
    if tools.generic_source_name(path) and not tools.admitted_source(root, path, data=data):
        raise ValueError(f'{path.name} changed. Attach its current version before editing it.')
    return data


def replace_source(root, path, data, expected):
    """A revision or undo places a new version of the selected source under the same name."""
    if not tools.generic_source_name(path):
        return replace_file(path, data, expected)
    tools.generic_source_text(data)
    owner = tools.source_owner(root, path)
    if owner is None:
        raise ValueError(f'{path.name} changed. Attach its current version before editing it.')
    replace_file(path, data, expected)
    try:
        tools.register_source(owner, path, data)
    except ValueError as exc:
        # A refusal before replacement discards the pending record. Keep it after a successful write.
        raise OSError(f'{path.name} was saved but could not be registered. Attach the saved file again if it is missing.') from exc


def recover_source(root, chat_id, child):
    """Recover a revision interrupted between replacing a source and registering its new bytes."""
    action = child.get('action') or {}
    target = action.get('target')
    if (action.get('mode') != 'revise' or not child.get('revision') or child.get('revision_result')
            or not isinstance(target, str) or not tools.generic_source_name(target)):
        return
    workspace = tools.Workspace(root)
    path = workspace.path(target, publish=True)
    if tools.admitted_source(root, path):
        return
    record = load(root, chat_id, child['revision']['id'])
    if (record.get('kind') != 'revising' or record.get('child_id') != child['id']
            or record.get('chat_id') != chat_id or record['path'] != target):
        return
    before = blob(root, chat_id, record['id'], 'before')
    after = blob(root, chat_id, record['id'], 'after')
    if (before is None or after is None or sha256(before) != record['before_sha']
            or sha256(after) != record['after_sha']):
        return
    owner = tools.source_owner(root, path, data=before)
    if owner is not None and tools.source_bytes(path) == after:
        tools.register_source(owner, path, after)


def _now_of(root, record):
    """The file as it is now (bytes), or None when it is gone or too large to compare."""
    try:
        return revision_bytes(root, _workspace_file(root, record['path']))
    except (OSError, ValueError):
        return None


def view(root, chat_id, rev_id):
    """A revision as the interface shows it: its file, request and list of changes, the diff (for a file whose
    changes are shown line by line), and where the file stands now. The diff goes from the version before the
    revision to the file as it is now, the user's later edits and block reverts included (`compared` 'now', with
    `digest`, the digest of the file it was computed from, which a block revert must name). When the file is gone
    or back to the version before, it is the change as the revision saved it (`compared` 'saved'). FileNotFoundError
    (SUPERSEDED) when a later version of the file in the conversation replaced its pair (prune)."""
    if not (_folder(root, chat_id, rev_id) / 'meta.json').exists():
        raise FileNotFoundError(SUPERSEDED)
    record = load(root, chat_id, rev_id)
    if record.get('kind') != 'revise':
        raise ValueError('This version is not a revision')
    data = _now_of(root, record)
    current = None if data is None else sha256(data)
    # A block put back from here is not an edit of the user's: the file is 'changed' once someone else changed it.
    state = ('missing' if current is None else 'before' if current == record['before_sha'] else
             'after' if current in _ours(record) else 'changed')
    result = {key: record.get(key) for key in ('id', 'path', 'format', 'created', 'request', 'summary', 'added',
                                                 'removed', 'reverted', 'pdf')}
    result.update(diff=shows_diff(record['path']), current=state, partly_reverted=bool(record.get('partial_sha')) and not record.get('reverted'))
    name, legacy = Path(record['path']).name, not record.get('diff_version')
    original = blob(root, chat_id, rev_id, 'before') or b''
    saved = state in ('missing', 'before')
    before, after = version_texts(original, blob(root, chat_id, rev_id, 'after') or b'' if saved else data, name,
                                  legacy=legacy)
    if not saved:
        result['added'], result['removed'] = counts(before, after)
        result['digest'] = current
    result['compared'] = 'saved' if saved else 'now'
    # Long unchanged runs are always folded, with their lines while they fit so that the viewer can unfold them.
    result['rows'], result['truncated'] = rows(before, after, legacy=legacy)
    return result


def _ours(record):
    """The versions of the file nobody edited by hand since the revision: its own, and what putting blocks of it back
    left (`partial_own`)."""
    return {record['after_sha'], *([record['partial_sha']] if record.get('partial_own') else [])}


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
    current = sha256(revision_bytes(root, path) if tools.generic_source_name(path) else path.read_bytes())
    if current not in _ours(record) | {record['before_sha']} and not force:
        raise FileExistsError(f'{path.name} {CHANGED_SINCE}: reverting would also discard those later changes')
    before = blob(root, chat_id, rev_id, 'before')
    if before is None or sha256(before) != record['before_sha']:
        raise ValueError('The version before these changes is missing')
    if current != record['before_sha']:
        replace_source(root, path, before, current)
    if record.get('pdf'):
        pdf = _workspace_file(root, record['pdf'], pdf=True)
        now = sha256(pdf.read_bytes()) if pdf.is_file() else None
        ours = (record.get('after_pdf_sha'), record.get('partial_pdf_sha'), record.get('merged_pdf_sha'))
        if now is not None and now in ours:  # force concerns later edits to the source alone
            previous = blob(root, chat_id, rev_id, 'before.pdf')
            if previous is not None or record.get('before_pdf_sha') is None:
                replace_file(pdf, previous, now)
    if record.get('before_pdf_sha'):
        restore_build(root, chat_id, record, path, 'before')
    return update(root, chat_id, rev_id, reverted=_now())


def revert_block(root, chat_id, rev_id, block, expected):
    """Put back one changed block of the diff `view` shows (the version before the revision against the file now,
    numbered as `rows` numbers them), leaving the others. `expected` is the digest of the file that diff was read
    from: a file changed since is refused, its blocks are numbered differently. Nothing is kept of the result but its
    digest (`partial_sha`), for the PDF compiled after it (Hub._recompile_revision), and whether the file held only
    this revision's own versions (`partial_own`): Revert all then discards nobody's edits. Putting back the last block that
    differs reverts the whole revision, with the PDF before it. Returns (record, text, back): the file's text now, for
    a LaTeX file to recompile, and the text before the revision with the range of its lines that were put back
    (None when the whole revision was reverted)."""
    record = load(root, chat_id, rev_id)
    if record.get('kind') != 'revise':
        raise ValueError('This version is not a revision')
    if record.get('reverted'):
        raise ValueError('These changes were already reverted')
    name = Path(record['path']).name
    data = _now_of(root, record)
    if data is None:
        raise ValueError(f'{name} no longer exists in the folder: nothing was reverted')
    current = sha256(data)
    if current != expected:
        raise FileExistsError(f'{name} changed after these changes were shown: they were read again. Revert the change '
                              'once more if it is still there.')
    original = blob(root, chat_id, rev_id, 'before')
    if original is None or sha256(original) != record['before_sha']:
        raise ValueError('The version before these changes is missing')
    legacy = not record.get('diff_version')
    before, now = version_texts(original, data, name, legacy=legacy)
    a, b, ops = _ops(before, now, legacy=legacy)
    changed = [op for op in ops if op[0] != 'equal']
    if type(block) is not int or not 0 <= block < len(changed):
        raise ValueError('This change cannot be reverted')
    put = changed[block]
    text = compose(before, now, {block}, comparison=(a, b, ops))
    if text == before:
        # The last difference: the file is the version before again, and so is its PDF.
        return revert(root, chat_id, rev_id, force=True), before, None
    written = encode_as(text, original, name)
    replace_source(root, _workspace_file(root, record['path']), written, current)
    return update(root, chat_id, rev_id, partial_sha=sha256(written), partial_own=current in _ours(record)), text, (before, range(*put[1:3]))


class Versions:
    """What the main agent sees of the files of its conversation (written by its workers, or attached by the user:
    keep_attached): for each, whether it changed since the version the conversation last had (the user's edits, a
    revert), and the diff on request (the file_changes tool)."""

    def __init__(self, root, chat_id, workspace=None):
        self.root, self.chat_id, self.workspace = root, chat_id, workspace

    def latest(self):
        """The last version of each file, newest first."""
        found = {}
        for record in records(self.root, self.chat_id):
            if self.workspace is not None:
                try:
                    self.workspace._readable(self.workspace.path(record['path']))
                except ValueError:
                    continue
            found[record['path']] = record
        return sorted(found.values(), key=lambda record: record.get('created', ''), reverse=True)

    def _baseline(self, record):
        """The version the file had when the conversation left it: after the change, or before it once reverted. A
        block put back is the user's own change to that version."""
        reverted = record.get('kind') == 'revise' and record.get('reverted')
        return ('before' if reverted else 'after'), record['before_sha' if reverted else 'after_sha']

    def saved_format(self, path, digest):
        """Recover an extensionless document's format only for this chat's matching version."""
        record = next((r for r in reversed(records(self.root, self.chat_id)) if r['path'] == path), None)
        if record and record.get('format') and self._baseline(record)[1] == digest:
            return record['format']
        return ''

    def _current(self, record):
        try:
            path = _workspace_file(self.root, record['path'])
            if tools.generic_source_name(path):
                return revision_bytes(self.root, path)
            with path.open('rb') as stream:
                return stream.read(MAX_BYTES + 1)
        except (OSError, ValueError):
            return None

    def listing(self, limit=20):
        """One line for each file the conversation wrote, newest first: how it was written and whether the user
        changed it since; [] when there is none."""
        lines = []
        for record in self.latest()[:limit]:
            which, digest = self._baseline(record)
            current = self._current(record)
            made = ('copied by the user from a write-up of the conversation' if record.get('origin') == 'writeup'
                    else 'created by the user from a code block of a reply' if record.get('origin') == 'block'
                    else {'create': 'created by a worker', ATTACHED: 'attached by the user'}.get(record.get('kind'),
                                                                                               'modified by a worker'))
            if record.get('kind') == 'revise' and record.get('reverted'):
                made += ', and the user reverted that change'
            state = ('it no longer exists' if current is None else 'unchanged since' if sha256(current) == digest
                     else 'the user changed it since: file_changes shows how')
            lines.append(f"- {record['path']}: {made} ({record.get('created', '')[:16].replace('T', ' ')} UTC); {state}.")
        return lines

    def context(self, limit=20):
        """A short account of the conversation's files for the main agent's instructions; '' when there is none."""
        lines = self.listing(limit)
        if not lines:
            return ''
        return ('\nFILES OF THIS CONVERSATION (its workers wrote them or the user attached them; paths in the open '
                'folder, the latest version of each):\n'
                + '\n'.join(lines) + '\nWhen the user asks about changes they made to one of these files, call '
                'file_changes before answering.\n')

    def changes(self, path, room=6000):
        """The changes to a file since the version the conversation left it in, as a unified diff."""
        record = next((r for r in self.latest() if r['path'] == path.strip().lstrip('./')), None)
        if record is None:
            return (f'No version of {path} was kept in this conversation: its workers did not write it and it was not '
                    'attached to a message. Read the file '
                    'with read_file.')
        which, digest = self._baseline(record)
        current = self._current(record)
        if current is None:
            return f'{path} no longer exists in the folder.'
        if len(current) > MAX_BYTES:
            return f'{path} is now larger than {MAX_BYTES // (1024 * 1024)} MiB. Its changes could not be compared.'
        if sha256(current) == digest:
            return f'{path} is unchanged since the version this conversation left it in.'
        name = Path(path).name
        old = decode_text(blob(self.root, self.chat_id, record['id'], which) or b'', name)[0].replace('\r\n', '\n')
        new = decode_text(current, name)[0].replace('\r\n', '\n')
        added, removed = counts(old, new)
        left = ('after the revert' if which == 'before' else
                'as the user attached it' if record.get('kind') == ATTACHED else 'written by a worker')
        head = (f'{path} changed since the version this conversation left it in ({left}): '
                f'{added} lines added, {removed} removed. Lines starting with - are that version, + the file now.\n')
        return head + unified(old, new, name, limit=max(1000, room - len(head)),
                              labels=('this conversation\'s version', 'now'))


def named_target(query, files, workspace, *, explicit=False):
    """An attachment fallback only. The plan supplies target and supporting roles."""
    if explicit:
        return None
    attached = set()
    for name in files:
        try:
            path = workspace.path(name)
        except (ValueError, OSError):
            continue
        if path not in workspace.excluded_files and is_revisable(path):
            attached.add(path.relative_to(workspace.root).as_posix())
    return next(iter(attached)) if len(attached) == 1 else None


def is_revisable(path):
    """A file the Revise worker can modify: a text file of the folder (not a source archive), of bounded size."""
    try:
        return path.is_file() and shows_diff(path) and path.stat().st_size <= MAX_BYTES
    except OSError:  # a name the file system cannot hold names no file
        return False
