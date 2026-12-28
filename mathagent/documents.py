# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A document the user asked for, saved as a new file in the workspace (the Document worker).

The worker composes the whole file as its final answer, from the delegated objective, the conversation and the
files it reads. This module tells it how (instructions), takes the file out of its answer, derives a default
name when needed and saves it without replacing an existing file. A LaTeX document is compiled and its reported
errors are repaired, passage by passage, before it is saved with its PDF, as a write-up's are.

Write-Up remains the skill for mathematics typeset as a mathematical text in the user's style (an article, a
note, a write-up of results); a document is every other requested file: drafts, reports made of many points,
remarks on something the user had checked, long code, data, plans.
"""
import csv
import io
import json
import re
import time
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

from . import notes, texcheck
from .tools import CODE, TEXT, generic_source_name, numbered_name, schema, source_suffix
from .writeup import compile_latex, document_reply, fenced_reply, renewing

# Formats with existing workspace support. Other text sources are admitted per file, never per extension.
FORMATS = frozenset(suffix.lstrip('.') for suffix in TEXT if suffix not in ('.sty', '.cls'))
FORMAT_LABELS = {'latex': 'tex', 'markdown': 'md', 'python': 'py'}
TITLE_BYTES = 60  # The generated filename stem uses only ASCII.
REPAIR_ROUNDS = 3
COMPILE_SECONDS = 60
_FORMAT_LINE = re.compile(r'\A\s*FORMAT:[ \t]*(\S+)[ \t]*\n')
_FENCE = re.compile(r'\A\s*```[^\n`]*\n(?P<body>.*)\n```\s*\Z', re.S)

FORMAT_RULE = ('Choose the format that best suits what the user asked for: md (Markdown) for notes, drafts and reports, '
               'and for any document made of many separate points (one heading or item per point, cleanly separated); '
               'the code\'s own extension (py, jl, rs, c, cpp, r, m, js, sh...) for code; csv or json for data; tex only '
               'when the user asks for LaTeX or for a typeset document; txt for plain text.')


def valid_format(value):
    """Canonicalize format fields only. An explicit filename keeps its own suffix."""
    fmt = _extension(value)
    return FORMAT_LABELS.get(fmt, fmt)


def _extension(value):
    if not isinstance(value, str):
        return None
    value = value.strip().removeprefix('.').lower()
    if not re.fullmatch(r'\w[\w+-]*', value) or len(value.encode('utf-8')) > 255 - 1 - TITLE_BYTES:
        return None  # one suffix, leaving room for the generated title
    return value if value in FORMATS or generic_source_name('source.' + value) else None


def source_format(fmt):
    """Unrecognized source formats use the same verbatim output contract as known code."""
    return bool(fmt and ('.' + fmt in CODE | {'.py'} or fmt not in FORMATS))


def output_format(name, declared):
    """An explicit suffix selects its handler. Extensionless sources keep the requested format."""
    if name and (suffix := Path(name).suffix or source_suffix(name)):
        return _extension(suffix)
    return valid_format(declared)


def planned_format(name, declared):
    """A suggested filename must not silently change the writer or enable a build."""
    fmt = output_format(name, declared)
    if declared and valid_format(declared) != valid_format(fmt):
        return None
    return fmt


def instructions(fmt):
    """What the Document worker is asked to produce, appended to its goal."""
    if source_format(fmt):
        return (f'\n\nWrite the actual source file (format .{fmt}). The entire response will be saved verbatim. '
                'Output only its raw contents, with the exact whitespace required by the format. '
                'Omit Markdown fences, titles, walkthroughs and usage notes. Follow the requested scope. '
                'Read the assigned sources before writing. Implement the requested computation without running it. '
                'Use only supplied results for any numerical claims, proofs or references. If required information '
                'is missing, call report_missing_material and mark the gap in a source comment.')
    chosen = (f'Format: {fmt}. ' if fmt else
              FORMAT_RULE + ' Start your answer with one line FORMAT: followed by the chosen extension; the harness '
              'removes that line. ')
    latex = ('For LaTeX, write a complete document that compiles on its own, from \\documentclass to \\end{document}, '
             'with standard packages (amsmath, amssymb, amsthm, ...) and a definition for every command you use; '
             'the harness compiles it and repairs reported errors. Cite a source the objective gives with \\cite{key} '
             'where it supports a sentence and list it in a thebibliography environment before \\end{document} '
             '(one \\bibitem{key} with the authors, the title, the year and the address as \\url{...} when given, '
             'with \\usepackage{url}); never list sources in an itemize or enumerate list. ') if fmt in (None, 'tex') else ''
    markdown = ('For free-form Markdown, write ' + notes.STRUCTURE) if fmt in (None, 'md') else ''
    return ('\n\nDOCUMENT TO WRITE: the user asked for a document. Write it as a file that the harness saves in their '
            'folder. The controller handles the requested filename and protects existing files. '
            'Keep the requested contents and format exact. For prose, use the language requested for the file, '
            'otherwise the language of the original user message, even if the delegated brief differs. '
            'Never read the destination as a source. '
            + chosen + latex + markdown +
            'It is the detailed version of the answer: give everything the objective asks for, in full (every point, '
            'every remark, the whole code), never "etc." or a reference to the conversation for the details. Read the '
            'files that the objective or the conversation gives you before you write; when they give none, write from '
            'the objective without looking through the folder. You only write: you cannot search, prove or compute. '
            'The results the document '
            'states come from the objective (it carries the results of the workers that ran before you), the '
            'conversation and the files: never add a proof, even an elementary one, a computed value or a '
            'citation that they do not give; where the objective asks for one that is missing, write a short TODO '
            'note in its place. Your final answer is the complete content of the file and nothing else: no '
            'introduction, closing remark, file-management notes or code fence around it. '
            'Include a title only when appropriate to the requested content. '
            'Before writing, call report_missing_material for each TODO you need to add. Do not report text the '
            'user supplied for literal reproduction as a gap. Never append a report to the file. If the file is '
            'requested only under a condition that is not met, call leave_unwritten instead of writing.')


NEED_KINDS = ('proof', 'reference', 'value', 'other')


def missing_schema():
    return schema('report_missing_material', 'Tell the Assistant what the document lacks. Then write the file with '
                  'a TODO in its place. Only for requested material absent from your sources.',
                  {'kind': {'type': 'string', 'enum': list(NEED_KINDS)}, 'what': {'type': 'string'}},
                  ['kind', 'what'])


def decline_schema():
    return schema('leave_unwritten', 'The file is requested only under a condition, and your material shows that it is not met. '
                  'No file is saved. Then end with one sentence for the Assistant.', {'reason': {'type': 'string'}}, ['reason'])


def report_missing(needs, arguments):
    """Record a writer's hand-back separately from the file. No line of user content is a control message."""
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments)
        except ValueError:
            return 'Tool error: expected a JSON object.'
    if (not isinstance(arguments, dict) or arguments.get('kind') not in NEED_KINDS
            or not isinstance(arguments.get('what'), str) or not arguments['what'].strip()):
        return 'Tool error: give the kind and a brief description of the missing material.'
    item = {'kind': arguments['kind'], 'what': arguments['what'].strip()}
    if item not in needs:
        needs.append(item)
    return 'Recorded. Write the document with a TODO where this material belongs.'


def take_document(answer, fmt, *, warnings=None):
    """The file in the worker's answer, and its format: a FORMAT line (chosen by the worker) is removed, and so is
    a single code fence around the whole file."""
    text = answer.replace('\r\n', '\n')
    declared = _FORMAT_LINE.match(text) if not fmt else None
    if declared:
        text = text[declared.end():]
        fmt = valid_format(declared.group(1))
    fenced = _FENCE.match(text)
    if fenced:
        text = fenced.group('body')
    text = text.strip('\n') + '\n'
    if not fmt:
        fmt = 'tex' if re.search(r'\\documentclass\b', text[:2000]) else 'md'
        if declared and warnings is not None:
            warnings.append(f'The writer declared an unsupported format. The draft was saved as .{fmt}.')
    return text, fmt


def title_of(text, fmt):
    """The document's title, for its file name: \\title, a first heading, or its first line."""
    if fmt == 'tex':
        match = re.search(r'\\title\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}', text)
        if match:
            return re.sub(r'\\[A-Za-z]+\*?|[{}$]', ' ', match.group(1))
    if fmt == 'md':
        match = re.search(r'^#{1,3}\s+(.+)$', text, re.M)
        if match:
            return match.group(1)
    for line in text.splitlines():
        line = re.sub(r'^\s*(?:#+|//+|%+|--+|;+|/\*+|\*+|"""|\'\'\')\s*', '', line).strip()
        if (line and re.search(r'[A-Za-z]', line)  # not a rule of dashes or a closing quote
                and not re.match(r'^[!\\]|^(?:import|from|using|package|use)\b|^(?:vim?|ex):', line)
                and not re.search(r'-\*-|\bcoding[:=]', line)):  # a shebang, an encoding or editor line
            return line
    return ''


def file_name(text, fmt):
    """A file name from the document's title: ASCII letters, digits and dashes, at most 60 characters."""
    title = unicodedata.normalize('NFKD', title_of(text, fmt)).encode('ascii', 'ignore').decode()
    slug = re.sub(r'[^a-z0-9]+', '-', title.lower()).strip('-')[:TITLE_BYTES].rstrip('-')
    return (slug or 'document') + '.' + fmt


def output_basename(candidate):
    """A safe name for a new file. This never selects a directory or an existing file."""
    if (not isinstance(candidate, str)
            or not re.fullmatch(r'[\w-][\w .()+-]*\.\w[\w+-]*|[\w-]+', candidate)
            or len(candidate.encode('utf-8')) > 225):
        return None
    return candidate if output_format(candidate, 'txt') else None


def document_name(action):
    """Revalidate the selected basename before use, including on resumed actions."""
    name = action.get('output_name', action.get('suggested_name'))
    if name is not None and not output_basename(name):
        raise ValueError('output_name is one file name without a folder, in a text, Markdown, LaTeX or source format. Word, Excel '
                         'and form files come from create_office. Omit output_name to let the writer choose.')
    return name


def requested_name(query, candidate=None):
    """A literal name for an explicit target, distinct from a writer's suggested basename."""
    return candidate if output_basename(candidate) and _literal_path(query, candidate) else None


# Chinese, Japanese and Thai put no space around a file name, and a Korean particle follows it directly.
_WORD = r'[^\W\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]'


def _literal_path(query, path, *, leaf=False):
    start = rf'(?<!{_WORD})(?<![.~:-])' if leaf else rf'(?<!{_WORD})(?<![./\\~:-])(?:\./)?'
    return re.search(start + re.escape(path) + rf'(?!{_WORD}|[/\\-]|\.{_WORD})', query)


def mentions_basename(query, name):
    """Detect a dropped destination, including a basename stripped from its folder. Grants no path."""
    return isinstance(query, str) and name in query and _literal_path(query, name, leaf=True) is not None


def destination(query, folder, name):
    """Bind the desktop publisher to literal user-specified relative path components."""
    from . import runtime
    if not runtime.desktop or not all(isinstance(s, str) for s in (query, folder, name)):
        raise ValueError('This destination requires a desktop request.')
    combined = folder and name and _literal_path(query, folder + '/' + name)
    if folder:
        # Match complete path tokens, never a suffix of an absolute path or a parent traversal.
        if (any(not part or part.startswith('.') or part != part.strip() for part in folder.split('/'))
                or any(c in '\\:~' or not c.isprintable() for c in folder)
                or not (combined or _literal_path(query, folder) or _literal_path(query, folder + '/'))):
            raise ValueError('Use the exact visible relative directory from this message.')
    if name and not (output_basename(name) and (combined or _literal_path(query, name))):
        raise ValueError('Use the exact supported filename from this message.')
    return folder, name


def direct_target(query, path):
    """A direct write needs the entire path in one piece, including its basename."""
    if not isinstance(path, str) or not path or path not in query or Path(path).is_absolute():
        return False
    folder, _, name = path.removeprefix('./').rpartition('/')
    try:
        destination(query, folder, name)
    except ValueError:
        return False
    return bool(name and _literal_path(query, path))


def destination_key(name):
    return unicodedata.normalize('NFC', str(name)).casefold()


def available_path(folder, name, with_pdf, *, extra_suffixes=(), reserved=()):
    """Choose one available stem for all the outputs of a document."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    for number in range(1, 1000):
        candidate = folder / (name if number == 1 else numbered_name(name, number))
        paths = [candidate]
        if with_pdf:
            paths.extend(candidate.with_suffix(ext) for ext in ('.pdf', *extra_suffixes))
        if all(not p.exists() and not p.is_symlink() and destination_key(p.name) not in reserved for p in paths):
            return candidate
    raise ValueError('Too many documents with this name in the folder')


def csv_shape(text):
    """Check record framing, including quoted separators and multiline fields."""
    first = text.split('\n', 1)[0]
    try:
        dialect = csv.Sniffer().sniff(first, delimiters=',;\t|')
    except csv.Error:
        dialect = csv.excel
    reader = csv.reader(io.StringIO(text, newline=''), delimiter=dialect.delimiter, strict=True)
    width = count = 0
    try:
        for record in reader:
            if not record:
                continue
            if count and len(record) != width:
                raise ValueError(f'CSV record ending on line {reader.line_num} has {len(record)} fields. '
                                 f'The first record has {width}.')
            width = len(record)
            count += 1
    except csv.Error as exc:
        raise ValueError(f'CSV line {reader.line_num}: {exc}') from exc
    if not count:
        raise ValueError('The CSV contains no records.')
    return count, width


def outline(text, fmt, room=1500):
    """What the parent sees of a saved document: its headings (or first lines), within `room` characters."""
    if fmt == 'csv':
        count, width = csv_shape(text)
        return f'{count} records in total, {width} fields per record. First record: ' + text.split('\n', 1)[0][:room]
    if fmt == 'tex':
        heads = re.findall(r'\\(?:title|section|subsection)\*?\s*\{([^{}\n]*)\}', text)
    elif fmt == 'md':
        heads = re.findall(r'^#{1,4}\s+(.+)$', text, re.M)
    else:
        heads = []
    lines = heads or [line for line in text.splitlines() if line.strip()][:30]
    shown, size = [], 0
    for line in lines:
        if size + len(line) + 1 > room:
            shown.append('...')
            break
        shown.append(line)
        size += len(line) + 1
    return '\n'.join(shown)


# -- LaTeX: compile, and repair what LaTeX reports -------------------------------------------------------------

def _renewed(text):
    """\\renewcommand of a command LaTeX may not have (\\C) gets an empty \\providecommand first (writeup.renewing)."""
    head, mark, rest = text.partition('\\begin{document}')
    if not mark:
        return text
    return '\n'.join(renewing(line) if line.lstrip().startswith('\\renewcommand') else line
                     for line in head.split('\n')) + mark + rest


def _parse_repair(reply):
    """(preamble additions, passage) from a repair reply: "PREAMBLE:" ... "PASSAGE:" ... (in any case), or the passage
    alone. Each part is read without the Markdown fence around it (writeup.fenced_reply); a preamble part with no LaTeX
    command in it adds nothing. The passage is None when it cannot be told apart (several fenced blocks)."""
    text = reply.replace('\r\n', '\n')
    marker = lambda name: rf'^[ \t]*(?:`{{3,}}[^\n`]*\n[ \t]*)?{name}:[ \t]*\n'
    match = re.search(marker('PREAMBLE') + r'(?P<pre>.*?)' + marker('PASSAGE') + r'(?P<passage>.*)\Z', text, re.S | re.M | re.I)
    if match:
        pre, passage = fenced_reply(match.group('pre')) or '', fenced_reply(match.group('passage'))
    else:
        alone = re.search(marker('PASSAGE') + r'(?P<passage>.*)\Z', text, re.S | re.M | re.I)
        pre, passage = '', fenced_reply(alone.group('passage') if alone else text)
    return (pre if '\\' in pre else ''), (passage.rstrip('\n') if passage is not None else None)


def _whole_document(answer, text):
    """The corrected document a reply gives in place of `text` (writeup.document_reply: without a fence or the words
    around it), followed by what follows \\end{document} in `text` (a note of the user's is not the model's to drop).
    None when the reply is not a whole document, drops much of it, or gives it back unchanged (compiling it again
    would give the same errors)."""
    fixed = document_reply(answer, text)
    if fixed is None:
        return None
    lines = text.split('\n')
    last = max((i for i, line in enumerate(lines) if line.strip() == '\\end{document}'), default=len(lines) - 1)
    fixed += '\n' + '\n'.join(lines[last + 1:])
    same = [line.rstrip() for line in fixed.strip().split('\n')] == [line.rstrip() for line in text.strip().split('\n')]
    return None if same or len(fixed) < 0.8 * len(text) else fixed


def repair(text, errors, call):
    """The document with its first located error repaired by `call(prompt)` (the model; it returns its reply or
    None), or None when no repair applies. Only the lines around the error are rewritten, and definitions the
    error lacks go into the preamble; a reply that drops much of the passage is refused."""
    lines = text.split('\n')
    begin = next((i for i, line in enumerate(lines) if '\\begin{document}' in line), None)
    located = [e for e in errors if e.get('file') == 'document.tex' and e.get('line')]
    if located:
        at = min(max(1, located[0]['line']), len(lines)) - 1
        start, end = max(0, at - 12), min(len(lines), at + 13)
        if begin is not None and at > begin:
            start = max(start, begin + 1)  # the passage stays in the body; the preamble is given apart
        passage = '\n'.join(lines[start:end])
        preamble = '\n'.join(lines[:begin][:300]) if begin is not None else ''
        messages = '\n'.join(f"line {e['line']}: {e['message']}" for e in located[:5])
        prompt = ('This LaTeX document does not compile. Fix the error below in the passage and change nothing else: '
                  'the same text, mathematics and notation. Reply with PASSAGE: on its own line, then the corrected '
                  'passage, all of its lines in the same order. If the error is a command or environment that is not '
                  'defined, write first PREAMBLE: on its own line and the definitions to add to the preamble, then '
                  'PASSAGE: and the passage. No other text.\n\nERRORS:\n' + messages +
                  ('\n\nPREAMBLE (for reference):\n' + preamble if preamble else '') +
                  f'\n\nPASSAGE (lines {start + 1} to {end}):\n' + passage)
        reply = call(prompt)
        if not reply:
            return None
        additions, fixed = _parse_repair(reply)
        whole = lambda t: '\\begin{document}' in t and '\\end{document}' in t
        if fixed is not None and whole(fixed) and not whole(passage):
            # The whole document instead of the passage: it replaces the document, never the passage, and only when
            # it changes nothing but the passage and the preamble (the lines around the error were all it was asked for).
            document = _whole_document(fixed, text)
            if document is None:
                return None
            codes = SequenceMatcher(None, lines, document.split('\n'), autojunk=False).get_opcodes()
            outside = any(tag != 'equal' and not (begin is not None and i2 <= begin or start <= i1 and i2 <= end)
                          for tag, i1, i2, _, _ in codes)
            return None if outside else document
        if not fixed or not fixed.strip() or len(fixed) < 0.5 * len(passage) or len(fixed) > 3 * len(passage) + 2000:
            return None
        lines[start:end] = fixed.split('\n')
        if additions and begin is not None:
            lines[begin:begin] = additions.split('\n')
        repaired = '\n'.join(lines)
        return repaired if repaired != text else None
    messages = '\n'.join(e['message'] for e in errors[:5])
    reply = call('This LaTeX document does not compile. Fix these errors and change nothing else: the same text, '
                 'mathematics and notation. Reply with the whole corrected document and no other text.\n\nERRORS:\n'
                 + messages + '\n\nDOCUMENT:\n' + text)
    return _whole_document(reply, text) if reply else None


def compile_document(text, call, emit=lambda kind, value: None, cancel=None, deadline=None):
    """Compile a LaTeX document and repair what LaTeX reports, at most REPAIR_ROUNDS times.

    Returns (text, result): the document as last compiled and compile_latex's result (result['available'] is
    False without latexmk, result['ok'] when a PDF was made)."""
    text = _renewed(text)
    result = None
    for round_no in range(REPAIR_ROUNDS + 1):
        remaining = COMPILE_SECONDS if deadline is None else min(COMPILE_SECONDS, deadline - time.monotonic())
        if remaining <= 0:
            break
        emit('document_step', ('compile', 'Compiling the document with latexmk' if not round_no
                              else f'Compiling the repaired document ({round_no})'))
        result = compile_latex(text, timeout=remaining, cancel=cancel, synctex=True)
        if not result['available'] or result['ok'] or round_no == REPAIR_ROUNDS:
            break
        emit('document_step', ('repair', 'Repairing the LaTeX errors'))
        repaired = repair(text, result['errors'], call)
        if repaired is None:
            break
        text = repaired
    return text, result


def compile_note(result):
    """One sentence on the compile, for the card and the parent; '' when it went well."""
    if result is None:
        return 'No time was left to compile the LaTeX.'
    if not result['available']:
        return 'LaTeX (latexmk) is not installed here, so the document was not compiled.'
    if result['ok']:
        return ''
    first = result['errors'][0]['message'] if result['errors'] else 'no PDF was produced'
    return 'The LaTeX still does not compile after repair: ' + texcheck.plain_error(first)
