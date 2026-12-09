# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A document the user asked for, saved as a new file in the workspace (the Document worker).

The worker composes the whole file as its final answer, from the delegated objective, the conversation and the
files it reads. This module tells it how (instructions), takes the file out of its answer, names the file after
its title and saves it without ever replacing an existing file. A LaTeX document is compiled and its reported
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
from pathlib import Path

from . import texcheck
from .tools import CODE, TEXT, schema
from .writeup import compile_latex, renewing

# The formats a document can have: the text kinds the workspace reads (style and class files apart).
FORMATS = tuple(sorted(suffix.lstrip('.') for suffix in TEXT if suffix not in ('.sty', '.cls')))
REPAIR_ROUNDS = 3
COMPILE_SECONDS = 60
CONTINUATIONS = 3
_FORMAT_LINE = re.compile(r'\A\s*FORMAT:\s*\.?([A-Za-z0-9]{1,8})\s*\n')
_FENCE = re.compile(r'\A\s*```[^\n`]*\n(?P<body>.*)\n```\s*\Z', re.S)

FORMAT_RULE = ('Choose the format that best suits what the user asked for: md (Markdown) for notes, drafts and reports, '
               'and for any document made of many separate points (one heading or item per point, cleanly separated); '
               'the code\'s own extension (py, jl, rs, c, cpp, r, m, js, sh...) for code; csv or json for data; tex only '
               'when the user asks for LaTeX or for a typeset document; txt for plain text.')


def valid_format(value):
    """The format a delegation names (an extension such as md or .tex), or None when it names none or another."""
    if not isinstance(value, str):
        return None
    value = value.strip().lstrip('.').lower()
    return value if value in FORMATS else None


def instructions(fmt):
    """What the Document worker is asked to produce, appended to its goal."""
    chosen = (f'Format: {fmt}. ' if fmt else
              FORMAT_RULE + ' Start your answer with one line FORMAT: followed by the chosen extension; the harness '
              'removes that line. ')
    latex = ('For LaTeX, write a complete document that compiles on its own, from \\documentclass to \\end{document}, '
             'with standard packages (amsmath, amssymb, amsthm, ...) and a definition for every command you use; '
             'the harness compiles it and repairs reported errors. ') if fmt in (None, 'tex') else ''
    return ('\n\nDOCUMENT TO WRITE: the user asked for a document. Write it as a file that the harness saves in their '
            'folder. The controller handles names and preserves existing files by numbering new ones. An existing output '
            'filename is not an input source or an obstacle. Never put file-management notes in the file. '
            + chosen + latex +
            'It is the detailed version of the answer: give everything the objective asks for, in full (every point, '
            'every remark, the whole code), never "etc." or a reference to the conversation for the details. Read the '
            'files that the objective or the conversation gives you before you write; when they give none, write from '
            'the objective without looking through the folder. You only write: you cannot search, prove or compute. '
            'The results the document '
            'states come from the objective (it carries the results of the workers that ran before you), the '
            'conversation and the files: never add a proof (beyond an elementary step), a computed value or a '
            'citation that they do not give; where the objective asks for one that is missing, write a short TODO '
            'note in its place. Your final answer is the complete content of the file and nothing else: no '
            'introduction, no closing remark, no code fence around it. Give the document a title in its own syntax '
            '(a # heading, \\title, a comment line) when the format has one: the file is named after it. '
            'Before writing, call report_missing_material for each TODO you need to add. Do not report text the '
            'user supplied for literal reproduction as a gap. Never append a report to the file.')


NEED_KINDS = ('proof', 'reference', 'value', 'other')


def missing_schema():
    return schema('report_missing_material', 'Tell the Assistant what the document lacks. Then write the file with '
                  'a TODO in its place. Only for requested material absent from your sources.',
                  {'kind': {'type': 'string', 'enum': list(NEED_KINDS)}, 'what': {'type': 'string'}},
                  ['kind', 'what'])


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


def take_document(answer, fmt):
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
    slug = re.sub(r'[^a-z0-9]+', '-', title.lower()).strip('-')[:60].rstrip('-')
    return (slug or 'document') + '.' + fmt


_TYPE = r'(?:(?:Markdown|LaTeX|Python|JSON|CSV|YAML|TOML|plain text|text)\s+)?'
_NOUN = r'(?:file|document|report|script|module|fichier|rapport)\s+'
_CALLED = r'(?:(?:named|called|nomm[ée]+|intitul[ée]+|appel[ée]+)\s+)?'
# What may stand between a cue and the name: "a new Markdown file called".
_KIND = r'(?:(?:a|an|the|un|une|le|la)\s+)?(?:new\s+)?' + _TYPE + '(?:' + _NOUN + _CALLED + ')?'
# A cue to save or create under a name: "save it as", "call it", "create".
_STATED = (r'\b(?:filename(?:\s+is)?|file\s+name(?:\s+is)?|save(?:\s+(?:it|this|the\s+\w+))?\s+(?:as|to)|'
           r'write(?:\s+it)?\s+to|(?:name|call)\s+it|create|generate|write|crée[rz]?|sous le nom(?:\s+de)?)\s*[:=]?\s*' + _KIND)
# "the plan as plan.md": only for what a verb of the clause writes, never a comparison (_COMPARED).
_AS = r'\bas\s+' + _KIND
_WRITES = re.compile(r'\b(?:save|write|rewrite|export|store|create|generate|produce|output|put|convert|translate|'
                     r'enregistre\w*|sauvegarde\w*|[ée]cri\w*|cr[ée]e\w*|g[ée]n[èe]re\w*)\b', re.I)
_COMPARED = re.compile(r'\b(?:same|such|similar|identical)\b[^;:!?\n]*$|\bas\s+\w+\s*$', re.I)
# A new file announced by its noun: "a CSV file primes.csv with ...", "un fichier notes.md"; not one a verb reads.
_ANNOUNCED = (r'(?:\b(?:a|an|un|une)\s+(?:new\s+)?|\A\W*)' + _TYPE + _NOUN + r'(?:(?:CSV|JSON|Markdown|LaTeX|Python)\s+)?'
              + _CALLED)
_READ = re.compile(r'\b(?:reads?|reading|loads?|loading|opens?|opening|parses?|parsing|from|using|uses?|like|as|lit|lis|lire|'
                   r'charge\w*|depuis|ouvre\w*|comme)\s+$', re.I)


def requested_name(query, objective=None):
    """The output basename the request states, including a quoted name with spaces: after a cue to save or create
    ("save it as stats.py", "create notes.md", "the plan as plan.md") or a noun that announces a new file ("a CSV
    file primes.csv", "a script called stats.py"). A file named as an input or as a model ("reads data.csv", "the
    same options as solver.py") is not one, nor are initials that end like a one-letter extension ("J.M. Coetzee")."""
    from .conversation_sources import _instruction
    text = _instruction(query)
    extensions = '|'.join(FORMATS)
    token = (rf'(?:[`"“](?P<long>[\w][\w .()-]*\.(?:{extensions}))[`"”]|(?P<plain>[\w][\w.-]*\.(?:{extensions})))'
             r"(?![\w/-]|\.\w|['’]s\b)")
    names = set()
    for cue in (_STATED, _AS, _ANNOUNCED):
        for match in re.finditer(cue + token, text, re.I):
            before = text[:match.start()]
            clause = re.split(r'[;:!?\n]|\.(?=\s)', before)[-1]
            if (cue is _AS and (not _WRITES.search(clause) or _COMPARED.search(clause))
                    or cue is _ANNOUNCED and _READ.search(before)):
                continue
            name = match['long'] or match['plain']
            stem, _, extension = name.rpartition('.')
            if match['plain'] and len(extension) == 1 and all(len(part) == 1 for part in stem.split('.')):
                continue
            names.add(name)
    if len(names) > 1 and objective:
        names = {name for name in names if re.search(r'(?<![\w./-])' + re.escape(name) + r'(?![\w/-]|\.\w)', objective)}
    if len(names) == 1:
        name = names.pop()
        if len(name.encode('utf-8')) <= 225:
            return name
    return None


# A literal output request that the routing model can mistake for an ordinary copyable reply.
_NEW_TEXT_FILE = re.compile(
    r"^(?:(?:please|can you|could you|would you|peux-tu|pouvez-vous)\s+)*"
    r"(?:create|draft|compose|generate|write|prepare|cree[rz]?|redige[rz]?|prepare[rz]?)\s+"
    r"(?:(?:me|a|an|the|un|une|le|la|new|nouveau|nouvelle|downloadable|standalone|telechargeable)\s+)*"
    r"(?:(?P<format>markdown|csv|json|plain text)\s+(?:file|document|report|checklist|table|list)\b"
    r"|(?:file|document|fichier|rapport)\s+(?:in |en )?(?P<suffix>markdown|csv|json|plain text|texte brut)\b)")
_COPY = re.compile(r'\b(?:verbatim|unchanged|exact copy|word for word|as[- ]is|without chang\w*|exactly (?:this|the following) (?:text|content)|'
                   r'identique|mot pour mot|tel quel|sans modifi\w*|(?:previous|earlier|last) (?:answer|response))\b')
_SPECIALIST = re.compile(r'\b(?:proof|prove|theorem|lemma|demonstration|theoreme|preuve|literature|bibliograph\w*|'
                         r'citation|references?|research|compute|calculate|simulate|verif(?:y|ier)|look up|'
                         r'lecture notes|exercises?|article|write-up|https?)\b')
# What code is written to do, as opposed to work asked of the harness: "a script that computes the mean".
_CODE_VERBS = re.compile(r'\b(?:compute|calculate|simulate|verif(?:y|ier))\b')
# New content to compose now ("write a script", "create notes.md", "a CSV file ..."), as opposed to text of the
# conversation to save as it is ("save this as notes.tex"), which the approved copy tool writes.
_COMPOSES = re.compile(r"\b(?:write|draft|compose|generate|create|prepare|produce|make|cree[rz]?|redige[rz]?|ecri(?:s|re|vez)|"
                       r"genere[rz]?|prepare[rz]?)\s+(?:(?:me|us|moi|nous)\s+)?(?:(?:a|an|un|une)\b|[\w-]+\.\w{1,5}\b)"
                       r"|^(?:(?:please|can you|could you|would you|peux-tu|pouvez-vous)\s+)*(?:a|an|un|une)\s+(?:\w+\s+){0,2}"
                       r"(?:file|document|report|script|module|fichier|rapport)\b")
# A change to an existing file is a revision, and correspondence is the Assistant's email draft.
_NOT_A_NEW_FILE = re.compile(r"\b(?:fix|correct|edit|update|modify|revise|rename|shorten|append|reformat|rewrite|improve|"
                             r"corrige\w*|modifie\w*|renomme\w*|raccourci\w*|e-?mails?|courriels?|mail)\b")


def composed_text_format(query):
    """Recognize straightforward text-file composition when the planner sees no independent research task: a new
    Markdown, CSV, JSON or plain-text file, or new content of any text format to save under a stated name
    (requested_name: "write a script that ...; save it as stats.py"). Returns the file's format, or None."""
    from .source_tasks import _instruction_text
    text = _instruction_text(query).strip()
    if (_COPY.search(text)
            or re.search(r"\b(?:only if|seulement si|ask me first|attends? ma confirmation|"
                         r"(?:do not|don.t|never) (?:create|save|write)|(?:and|then|also|et|puis) "
                         r"(?:create|write|generate|send|run|envoie|cree|redige))\b", text)):
        return None
    match = _NEW_TEXT_FILE.match(text)
    if match and not _SPECIALIST.search(text):
        fmt = match['format'] or match['suffix']
        return {'markdown': 'md', 'plain text': 'txt', 'texte brut': 'txt'}.get(fmt, fmt)
    name = requested_name(query)
    fmt = valid_format(Path(name).suffix) if name else None
    if not fmt or not _COMPOSES.search(text) or _NOT_A_NEW_FILE.search(text):
        return None
    code = fmt == 'py' or '.' + fmt in CODE
    return None if _SPECIALIST.search(_CODE_VERBS.sub(' ', text) if code else text) else fmt


def available_path(folder, name, with_pdf):
    """Choose one available stem for all the outputs of a document."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    for number in range(1, 1000):
        candidate = folder / name
        if number > 1:
            candidate = candidate.with_name(f'{candidate.stem}-{number}{candidate.suffix}')
        paths = (candidate, candidate.with_suffix('.pdf')) if with_pdf else (candidate,)
        if all(not p.exists() and not p.is_symlink() for p in paths):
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
    """(preamble additions, passage) from a repair reply: "PREAMBLE:" ... "PASSAGE:" ..., or the passage alone."""
    text = reply.replace('\r\n', '\n')
    fenced = _FENCE.match(text)
    if fenced:
        text = fenced.group('body')
    match = re.search(r'^PREAMBLE:\s*\n(?P<pre>.*?)^PASSAGE:\s*\n(?P<passage>.*)\Z', text, re.S | re.M)
    if match:
        return match.group('pre').strip(), match.group('passage').rstrip('\n')
    passage = re.sub(r'\A\s*PASSAGE:\s*\n', '', text)
    return '', passage.rstrip('\n')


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
        if not fixed.strip() or len(fixed) < 0.5 * len(passage) or len(fixed) > 3 * len(passage) + 2000:
            return None
        lines[start:end] = fixed.split('\n')
        if additions and begin is not None:
            lines[begin:begin] = additions.split('\n')
        repaired = '\n'.join(lines)
        return repaired if repaired != text else None
    if len(text) > 60_000:
        return None  # an error without a line in a long document: no whole rewrite
    messages = '\n'.join(e['message'] for e in errors[:5])
    reply = call('This LaTeX document does not compile. Fix these errors and change nothing else: the same text, '
                 'mathematics and notation. Reply with the whole corrected document and no other text.\n\nERRORS:\n'
                 + messages + '\n\nDOCUMENT:\n' + text)
    if not reply:
        return None
    fixed = _parse_repair(reply)[1]
    if len(fixed) < 0.8 * len(text) or '\\begin{document}' not in fixed:
        return None
    return fixed + '\n'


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
        emit('notice', 'Compiling the document with latexmk' if not round_no else f'Compiling the repaired document ({round_no})')
        result = compile_latex(text, timeout=remaining, cancel=cancel, synctex=True)
        if not result['available'] or result['ok'] or round_no == REPAIR_ROUNDS:
            break
        emit('notice', 'Repairing the LaTeX errors')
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
