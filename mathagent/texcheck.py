# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Source checker of write-ups: deterministic findings on a compiled LaTeX document, with no model call.

`check(document, body_line, log, material, kind)` returns findings `{category, line, rule, message, excerpt}`:

- BLOCKER: the text cannot go into a paper as it is (a LaTeX error, an unresolved reference, a TODO, a draft
  notice, an equation number typed by hand, generated mathematics between
  % BEGIN COMPOSED and % END COMPOSED that the review has not checked, an exam's points that are missing or do
  not add up to the total asked for);
- MATH: mathematics typeset wrongly ($$, Unicode symbols, ASCII relations, operators in italics, words
  without \\text, ...);
- PROSE: leftovers of rough notes or Markdown, hand-made structure, positional references;
- LAYOUT: lines that run more than 5pt into the margin, from the log;
- FIDELITY: numbers in the mathematics that the material does not contain (a signal, never a blocker).

`log_warnings(log, body_line)` lists every warning of the log, classified as fix, hold or list (writeup's
`tidy` phase fixes, its gates hold).

Lines are lines of `document`. Only the body is read (from `body_line` to \\end{document}), so the
controller's preamble and its "Points to check" block are never findings. Comments, code listings,
mathematics and the arguments of \\ref, \\label, \\cite... are blanked before the prose rules, keeping
positions. These are heuristics: a finding is a point to look at, and the gate (`GATE`) says which ones
keep a document a draft.
"""
from bisect import bisect_left
import re

CATEGORIES = ('BLOCKER', 'MATH', 'PROSE', 'LAYOUT', 'FIDELITY')
# The gate each blocking rule belongs to (writeup.WriteupRunner._gates); PROSE and FIDELITY never block.
GATE = {'latex-error': 'G1', 'undefined-reference': 'G2', 'undefined-citation': 'G2', 'duplicate-label': 'G2',
        'todo': 'G4', 'draft-notice': 'G4', 'composed': 'G4', 'part-missing': 'G6', 'overfull': 'G7', 'tall-frame': 'G7'}
LAYOUT_POINTS = 5.0

# Formulas referred to by position or by a number typed by hand (writeup.reference_problems uses it too).
POSITIONAL = re.compile(r'\b(?:the\s+(?:equation|display|formula|identity|inequality|estimate)\s+above|the\s+(?:above|previous|preceding)\s+'
                        r'(?:equation|display|formula|identity|inequality|estimate)|(?:equation|formula|identity|inequality|estimate)s?'
                        r'\s*~?\(\d+(?:\.\d+)*\))', re.I)
_HAND_NUMBER = re.compile(r'\b(?:by|in|from|see|eq\.|(?:equation|formula|identity|inequality|estimate)s?)\s*~?\(\d+(?:\.\d+)*\)', re.I)

CODE_BLOCK = re.compile(r'\\begin\{(verbatim\*?|Verbatim\*?|lstlisting\*?|minted\*?)\}.*?\\end\{\1\}', re.S)
LISTING_INLINE = re.compile(r'\\lstinline\b\*?[ \t]*(?:\[[^\]\r\n]*\][ \t]*)?'
                            r'(?:\{([^}\r\n]*)\}|([^\s{])([^\r\n]*?)\2)')
_LITERAL_START = re.compile(r'\\begin\{(?:[vV]erbatim\*?|lstlisting\*?|minted\*?|tikzpicture|tikzcd)\}')
_INLINE_CODE = re.compile(r'\\verb(?![A-Za-z])\*?([^\s])(?:(?!\1)[^\r\n])*\1')
_DIAGRAM = re.compile(r'\\begin\{(tikzpicture|tikzcd)\}.*?\\end\{\1\}', re.S)
_TEX_SPECIAL = re.compile(r'\\(?:begin\{|verb(?![A-Za-z])|lstinline(?![A-Za-z])|[^A-Za-z])|%[^\r\n]*')
TODO = re.compile(r'%\s*TODO\b:?\s*(.*)')
_BIBLIOGRAPHY = re.compile(r'\\begin\{thebibliography\}.*?\\end\{thebibliography\}', re.S)
_MATH = re.compile(r'(?<!\\)\\\[(.*?)\\\]|\\begin\{(equation|align|gather|multline|flalign|alignat|displaymath|math)\*?\}(.*?)\\end\{\2\*?\}'
                   r'|(?<![\\$])\$(?!\$)((?:\\.|[^$\\])+?)\$|(?<!\\)\\\((.*?)\\\)', re.S)  # \\[2pt] is a line break
_ARGUMENT = re.compile(r'\\(?:eqref|ref|cref|Cref|autoref|pageref|(?:no|paren|text|auto|foot|super)?cite[pt]?|label|input|include'
                       r'|includegraphics|url|href|begin|end|usepackage|bibliography|bibliographystyle)\*?'
                       r'(?:\s*\[[^\]]*\])*\s*\{[^{}]*\}')
_IN_MATH_TEXT = re.compile(r'\\(?:text(?:normal|rm|sf|tt|up|it|sl|sc|md|bf)?|math(?:rm|sf|tt|it|bf|cal|bb|frak)'
                           r'|operatorname|mbox|hbox|label|tag|intertext|eqref|ref)\*?\s*(?=\{)'
                           r'|(?=\{\s*\\(?:rm|sf|tt|it|sl|sc|bf|cal)\b)')
_INLINE_TIKZ = re.compile(r'\\tikz\s*(?:\[[^\]]*\]\s*)?(?=[\\{])')
_DELIMITER = re.compile(r'\\.|[{};]')
_DEFINITION = re.compile(r'(?<!\\)\\(?:(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*'
                         r'(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))\s*'
                         r'(?:\[[^\]]*\]\s*(?:\[(?P<default>[^\]]*)\]\s*)?)?'
                         r'|[egx]?def\s*(?P<plain>\\[A-Za-z@]+)(?P<params>[^{}]*))(?=\{)')

_OPERATORS = 'sin|cos|tan|cot|sinh|cosh|tanh|log|ln|exp|max|min|sup|inf|lim|liminf|limsup|det|dim|ker|arg|deg|gcd|Pr'
_SHORTHAND = (r'wlog|w\.l\.o\.g\.?|s\.t\.|cts|pf|ptwise|w/o|w/|wrt|cv|cvg|seq|fct|fcts|thm|lem|prop|bdry|nbhd|RHS|LHS|IBP|C-S')
_UNICODE_MATH = '≤≥→⇒⇔←↦∞∈∉×·≠≈≡∑∏∫∂∇∀∃∅⊂⊆⊃⊇∪∩∘√−±αβγδεζηθικλμνξπρστφχψωΓΔΘΛΞΠΣΦΨΩ‖ℝℕℤℚℂ'
_HAND_HEADING = (r'\\textbf\{\s*(?:Theorem|Lemma|Proposition|Corollary|Definition|Remark|Proof|Exercise|Example|Claim'
                 r'|Question|Part|Th[ée]or[èe]me|Lemme|Preuve|D[ée]monstration|Exercice|D[ée]finition|Remarque|Partie'
                 r'|Aufgabe|Frage|Domanda|Pregunta)\b')
_DRAFT_NOTICE = re.compile(r'Points to check before using this draft|\bthis is a draft\b|\b(?:preliminary|rough) draft\b', re.I)
_OVERFULL = re.compile(r'Overfull \\hbox \(([\d.]+)pt too wide\) (?:(?:in paragraph|in alignment) at lines (\d+)--\d+'
                       r'|detected at line (\d+)|has occurred while \\output is active)')
# In a presentation, a frame whose content is taller than the slide: Beamer reports it at the frame's last line.
_TALL = re.compile(r'Overfull \\vbox \(([\d.]+)pt too high\) detected at line (\d+)')
# -file-line-error also points into listed scripts and nested source files.
LOG_FILE_ERROR = re.compile(r'^(?:\./)?((?![./])[^:\r\n]+\.[A-Za-z0-9]+):(\d+): (.+)$', re.M)
# The same for a build that reads the source's folder in place (writeup.compile_latex with `folder`): also ../file.
_PARENT_FILE_ERROR = re.compile(r'^(?:\./)?((?:\.\./)*(?![./])[^:\r\n]+\.[A-Za-z0-9]+):(\d+): (.+)$', re.M)
_MISSING_FILE = re.compile(r"File [`'‘]([^'’\n]+)['’] not found")


def file_line_errors(log, parents=False):
    """The (file, line, message) errors of a -file-line-error log. LaTeX's own errors in nonstop mode (a missing
    package or class) are printed with "! LaTeX Error: ..." while the file:line form only says "Emergency stop.":
    such a line takes the message of the "!" error before it, which names the cause. `parents`: files read through ../
    are named too."""
    out = []
    for match in (_PARENT_FILE_ERROR if parents else LOG_FILE_ERROR).finditer(log):
        name, line, message = match.groups()
        if 'Fatal error occurred' in message:
            continue
        if re.match(r'\s*(?:Emergency stop|==> Fatal error)', message):
            causes = [c.strip() for c in re.findall(r'^! (.+)$', log[:match.start()], re.M)
                      if not re.match(r'\s*(?:Emergency stop|==> Fatal error)', c)]
            if causes:
                message = causes[-1]
        out.append((name, line, message))
    return out


def missing_file(message):
    """The file a LaTeX error says is not found (a package, a class), or ''."""
    match = _MISSING_FILE.search(message or '')
    return match.group(1) if match else ''


def plain_error(message):
    """A LaTeX error in plain words, for the author: what is missing and what to do; otherwise the message itself."""
    name = missing_file(message)
    suffix = name.rsplit('.', 1)[-1].lower() if '.' in name else ''
    stem = name.rsplit('.', 1)[0]
    if suffix == 'sty':
        return (f'the package {stem} ({name}) is not installed here: install it in your TeX distribution, or remove '
                f'its \\usepackage line from the template')
    if suffix == 'cls':
        return (f'the document class {stem} ({name}) is not installed here: install it, add the .cls file to the '
                'template files, or choose another class')
    if name:
        return f'LaTeX cannot find the file {name}: add it to the files given with the template'
    return (message or '').strip()


# What pdfTeX, LaTeX and its packages print. The formats of their messages, not the words of a user.
_CAUSES = (
    (re.compile(r'fontspec.*(?:requires|XeTeX|LuaTeX)|requires? (?:either )?(?:XeTeX|LuaTeX|XeLaTeX|LuaLaTeX)|cannot-use-pdftex', re.I),
     lambda m: 'This document needs LuaLaTeX or XeLaTeX. Square uses pdfLaTeX.'),
    (re.compile(r'^Missing \$ inserted'), lambda m: 'A formula is not between $ signs, or a $ is missing.'),
    (re.compile(r'^(?:Runaway argument|File ended while scanning use of (\S+)|Paragraph ended before (\S+) was complete)'),
     lambda m: 'A brace { is not closed' + (f', in the argument of {(m[1] or m[2]).rstrip(".")}.' if m[1] or m[2] else '.')),
    (re.compile(r'^(?:Too many \}\'s|Extra \}, or forgotten)'), lambda m: 'There is one closing brace } too many.'),
    (re.compile(r"\\begin\{([^{}]+)\} on input line (\d+) ended by \\end\{([^{}]+)\}"),
     lambda m: f'\\begin{{{m[1]}}}, line {m[2]}, is not closed before \\end{{{m[3]}}}.'),
    (re.compile(r'Environment (\S+) undefined'), lambda m: f'The environment {m[1]} is not defined: its package may be missing.'),
    (re.compile(r'^TeX capacity exceeded'), lambda m: 'LaTeX ran out of room: a file or a command may include itself without end.'),
    (re.compile(r'^Emergency stop|\*\*\* \(job aborted, no legal \\end found\)'),
     lambda m: 'The document stops before \\end{document}: that line, or a closing brace, may be missing.'),
    (re.compile(r'Package minted Error|requires? .*-?shell-escape|You must invoke LaTeX with the', re.I),
     lambda m: 'This package runs another program (minted, for example), which Square does not allow from a document.'),
)
_COMMAND = re.compile(r'(\\(?:[A-Za-z@]+|.))\s*$')


def undefined_command(log):
    """(line, command) of the first unknown command: TeX breaks its line just after it, on `l.6 text \\foo`."""
    at = log.find('Undefined control sequence')
    if at < 0:
        return None
    found = re.search(r'^(?:<[^<>\n]*>|l\.\d+) ?(.*)$', log[at:], re.M)
    line = re.search(r'^l\.(\d+) ', log[at:], re.M)
    command = found and _COMMAND.search(found[1])
    return (int(line[1]), command[1]) if line and command else None


def explain(message, log='', line=None):
    """The cause of an error of LaTeX in plain words, '' for one that is not among the common ones: its own text then
    stands alone. For the file viewer, which always shows that text too."""
    if re.search(r"-eps-converted-to\.pdf['’] not found|Unknown graphics extension: \.eps", message):
        return 'EPS images need another program, which Square does not run. Save this image as PDF.'
    name = missing_file(message)
    if name:
        suffix = '.' + name.rsplit('.', 1)[-1].lower() if '.' in name else ''
        if suffix in ('.sty', '.cls'):
            what = 'package' if suffix == '.sty' else 'document class'
            return f'The {what} {name.rsplit(".", 1)[0]} is not installed here.'
        return f'The file {name} was not found.'
    if message.startswith('Undefined control sequence'):
        found = undefined_command(log)
        return f'Unknown command {found[1]}: a typing mistake, or the package that defines it is missing.' \
            if found and line in (None, found[0]) else 'Unknown command: a typing mistake, or the package that defines it is missing.'
    return next((said(match) for pattern, said in _CAUSES if (match := pattern.search(message))), '')


def fatal_cause(log):
    """What a package says when it stops LaTeX itself: that error is in the package's own file, never in the document."""
    return next((line for line in re.findall(r'^(?:! |\S+:\d+: )(.*(?:Fatal|Critical) Package .*|.*cannot-use-pdftex.*)$', log, re.M)), '')


_LOG_REFERENCE = re.compile(r"(Reference|Citation) [`'‘]([^'’\n]+)['’] on page \S+ undefined(?: on input line (\d+))?")
_LOG_LABEL = re.compile(r"Label [`'‘]([^'’\n]+)['’] multiply defined")
_LOG_GLYPH = re.compile(r'Missing character: There is no (\S+)')
_NUMBER = re.compile(r'(?<![\w.{_^\\])\d+(?:[.,]\d{3})*(?:[.,]\d+)?(?![\w}])')


def _numbers(text):
    """Compare whole printed numbers. TeX braces affect spacing, but a comma or point may be a decimal mark."""
    return _NUMBER.findall(re.sub(r'(?<=\d)\{([,.])\}(?=\d)', r'\1', text))


def literal_spans(text, *, diagrams=False):
    """TeX comments and literals in source order. A comment can contain a literal delimiter and vice versa.
    Consume control symbols in pairs, so \\% is printed and \\\\% starts a comment."""
    pos, unclosed = 0, set()
    while match := _TEX_SPECIAL.search(text, pos):
        pos = match.end()
        if match[0].startswith('%'):
            yield match
        elif len(match[0]) > 2:
            at = match.start()
            block = _LITERAL_START.match(text, at)
            if block and block[0] in unclosed:
                continue  # Its end was already sought in the whole rest of the text.
            literal = CODE_BLOCK.match(text, at) or _INLINE_CODE.match(text, at) or LISTING_INLINE.match(text, at)
            if not literal and diagrams:
                literal = _DIAGRAM.match(text, at)
            if literal:
                yield literal
                pos = literal.end()
            elif block:
                unclosed.add(block[0])


def mask_tex(text, replace, comments=True, *, diagrams=False):
    """Transform literal spans without interpreting their contents as commands."""
    parts, start = [], 0
    for match in literal_spans(text, diagrams=diagrams):
        if not comments and match[0].startswith('%'):
            continue
        parts.extend((text[start:match.start()], replace(match)))
        start = match.end()
    return ''.join(parts) + text[start:] if parts else text


def _blank(match):
    return re.sub(r'[^\n]', ' ', match.group(0))


def argument_end(text, start):
    """End of a braced argument or of an unbraced TikZ path. Return None at EOF and start at a stray brace."""
    closing = '}' if text.startswith('{', start) else ';'
    depth = 0
    for token in _DELIMITER.finditer(text, start):
        if token.group() == '{':
            depth += 1
        elif token.group() == '}':
            depth -= 1
        if depth < 0:
            return start
        if depth == 0 and token.group() == closing:
            return token.end()
    return None


def _blank_arguments(text, commands, *, definitions=None):
    """Mask balanced arguments without moving later diagnostics."""
    parts, start = [], 0
    for command in commands.finditer(text):
        if command.start() < start:
            continue
        end = argument_end(text, command.end())
        if end is None:
            break  # Leave an unclosed argument visible to the checker.
        if end == command.end():
            continue
        if definitions is not None:
            name = command[1] or command[2] or command['plain']
            body = command.end() + 1
            definitions.append((name, text[body:end - 1], command['default'], command['params'], body))
        parts.append(text[start:command.start()])
        parts.append(re.sub(r'[^\n]', ' ', text[command.start():end]))
        start = end
    return ''.join(parts) + text[start:]


def mask_definitions(text, definitions=None):
    """Hide balanced replacement texts before scanning for commands. Never execute a declaration."""
    return _blank_arguments(text, _DEFINITION, definitions=definitions)


def finding(category, rule, message, excerpt='', line=None):
    return {'category': category, 'line': line, 'rule': rule, 'message': message,
            'excerpt': ' '.join(str(excerpt).split())[:90]}


def check(document, body_line, log='', material='', kind=None, points_total=None):
    """Findings on the body of `document` (from line `body_line`), its compile `log` and the `material`. `kind` is
    the outline's kind of document; for an exam, `points_total` is the total the request asks for, if any."""
    out = []
    newlines = [m.start() for m in re.finditer(r"\n", document)]

    def add(category, rule, message, excerpt='', position=None, line=None):
        out.append(finding(category, rule, message, excerpt,
                           line if position is None else bisect_left(newlines, position) + 1))

    lines = document.split('\n')
    start = len('\n'.join(lines[:max(0, body_line - 1)])) + (1 if body_line > 1 else 0)
    end = document.find('\\end{document}', start)
    end = len(document) if end == -1 else end
    # Everything outside the body is blanked; positions (and so line numbers) stay those of the document.
    text = re.sub(r'[^\n]', ' ', document[:start]) + document[start:end] + re.sub(r'[^\n]', ' ', document[end:])
    begins, ends = [], []
    def blank_literal(match):
        if TODO.match(match[0]):
            add('BLOCKER', 'todo', 'TODO comment left in the source', match[0], match.start())
        elif re.match(r'%\s*BEGIN COMPOSED\b', match[0]):
            begins.append(match)
        elif re.match(r'%\s*END COMPOSED\b', match[0]):
            ends.append(match)
        return _blank(match)
    body = mask_tex(text, blank_literal, diagrams=True)
    prose = _ARGUMENT.sub(_blank, _BIBLIOGRAPHY.sub(_blank, _MATH.sub(_blank, body)))
    def around(source, m, before=25, after=25):
        """The match with some context, cut at whole words."""
        left, right = source[max(0, m.start() - before):m.start()], source[m.end():m.end() + after]
        left = left if m.start() <= before else re.sub(r'^\S*\s?', '', left)
        right = right if m.end() + after >= len(source) else re.sub(r'\s?\S*$', '', right)
        return left + m.group(0) + right

    # -- blockers in the text
    for m in _DRAFT_NOTICE.finditer(prose):
        add('BLOCKER', 'draft-notice', 'draft notice printed in the text', around(prose, m, 0, 0), m.start())
    for m in _HAND_NUMBER.finditer(prose):
        add('BLOCKER', 'hand-number', 'equation number typed by hand (label the formula and use \\eqref)', m.group(0), m.start())

    # -- generated mathematics (checked by the review, not by the source checker) and an exam's points
    if len(begins) != len(ends):
        add('BLOCKER', 'composed-markers', 'unbalanced % BEGIN COMPOSED and % END COMPOSED comments', '',
            (begins or ends)[0].start())
    for m in begins:
        following = next((line for line in body[m.end():m.end() + 400].split('\n') if line.strip()), '')
        add('BLOCKER', 'composed', 'generated mathematics not checked yet (between % BEGIN COMPOSED and % END COMPOSED)',
            following, m.start())
    if kind == 'exam':
        number = lambda value: float(value.replace(',', '.'))
        points = r'\\points\s*\{\s*(\d+(?:[.,]\d+)?)\s*\}'
        values = [number(v) for v in re.findall(points, body)]
        if not values:
            add('BLOCKER', 'points-missing', 'no question carries its points (\\points{n})')
        elif points_total is not None and abs(sum(values) - points_total) > 1e-6:
            sums = [sum(number(v) for v in re.findall(points, part)) for part in re.split(r'\\begin\{exercise\}', body)[1:]]
            add('BLOCKER', 'points-total', f'the points add up to {sum(values):g}, not the {points_total:g} the request asks for',
                'exercises: ' + ' + '.join(f'{v:g}' for v in sums) if len(sums) > 1 else '')

    # -- mathematics
    for m in re.finditer(r'\$\$', body):
        add('MATH', 'display-dollars', 'plain-TeX $$ display (use \\[ \\] or an equation environment)', '', m.start())
        break
    seen = set()
    for m in re.finditer('[' + _UNICODE_MATH + ']', body):
        if m.group(0) not in seen:
            seen.add(m.group(0))
            add('MATH', 'unicode-math', f'Unicode character {m.group(0)} in the source (use its LaTeX command)',
                around(body, m, 20, 20), m.start())
    relations = _blank_arguments(body, _INLINE_TIKZ)
    for m in re.finditer(r'(?<![<\-=!])(<=|>=|->|=>|!=|<->)(?![>=\-])', relations):
        add('MATH', 'ascii-relation', f'ASCII {m.group(1)} instead of a LaTeX symbol', around(body, m, 15, 15), m.start())
    for m in _MATH.finditer(body):
        inner = next(g for g in (m.group(1), m.group(3), m.group(4), m.group(5)) if g is not None)
        clean = _blank_arguments(inner, _IN_MATH_TEXT)
        operator = re.search(r'(?<![\\A-Za-z])(' + _OPERATORS + r')(?![A-Za-z])', clean)
        if operator:
            add('MATH', 'operator', f'"{operator.group(1)}" without a backslash is typeset as a product of letters', inner, m.start())
        words = re.search(r'(?<![\\A-Za-z])[A-Za-z]{3,}\s+[A-Za-z]{2,}(?![A-Za-z])', clean)
        if words:
            add('MATH', 'math-words', 'words inside mathematics without \\text', words.group(0), m.start())
        if re.search(r'(?<!\\)\.\.\.', inner):
            add('MATH', 'math-dots', '... instead of \\dots in mathematics', inner, m.start())

    # -- prose
    for m in re.finditer(r'\*\*[^*\n]+\*\*|^[ \t]*#{1,4} \S|(?<![`\\])`(?![`\s])[^`\'\n]{1,80}`(?!`)', prose, re.M):
        add('PROSE', 'markdown', 'Markdown leftover', m.group(0), m.start())
    for m in re.finditer(r'(?<![\w\\])(?:' + _SHORTHAND + r')(?![\w])', prose):
        add('PROSE', 'shorthand', 'shorthand of rough notes', around(prose, m), m.start())
    for m in re.finditer(_HAND_HEADING, body) if kind != 'poster' else ():  # a poster's lead-ins (Setting., Question.) are its form
        add('PROSE', 'hand-heading', 'heading typed by hand instead of an environment', m.group(0), m.start())
    for m in re.finditer(r'\b(?:Theorem|Lemma|Proposition|Corollary|Definition|Remark|Section|Figure|Table|Exercise'
                         r'|Th[ée]or[èe]me|Lemme|Exercice) \\ref\b', body):
        add('PROSE', 'ref-space', 'breakable space before \\ref (use ~)', m.group(0), m.start())
    for m in re.finditer(r'"[A-Za-zÀ-ÿ][^"\n]{0,60}"', prose):
        add('PROSE', 'straight-quotes', "straight double quotes (use ``...'')", m.group(0), m.start())
    for m in re.finditer(r'\\section\*?\{[^{}]*\}\s*(?:\\label\{[^{}]*\}\s*)?\\(?:sub)?section\b', body):
        add('PROSE', 'empty-section', 'a section with no text before its first subsection', m.group(0), m.start())
    for m in POSITIONAL.finditer(prose):
        if not re.search(r'\(\d', m.group(0)):  # a number typed by hand is a blocker (above)
            add('PROSE', 'positional', 'formula referred to by position (label it and use \\eqref)', m.group(0), m.start())

    # -- the compile log
    for name, number, message in file_line_errors(log):
        add('BLOCKER', 'latex-error', 'LaTeX error: ' + message.strip(), '' if name == 'document.tex' else name,
            line=int(number) if name == 'document.tex' else None)
    if not any(f['rule'] == 'latex-error' for f in out):
        for message in re.findall(r'^! (.+)$', log, re.M):
            add('BLOCKER', 'latex-error', 'LaTeX error: ' + message.strip())
    reported = set()
    for kind_name, key, number in _LOG_REFERENCE.findall(log):
        if number and int(number) < body_line:
            continue  # in the controller's block of points to check, not in the text
        if (kind_name, key) not in reported:
            reported.add((kind_name, key))
            add('BLOCKER', 'undefined-' + kind_name.lower(), f'undefined {kind_name.lower()} {key}', key,
                line=int(number) if number else None)
    for key in dict.fromkeys(_LOG_LABEL.findall(log)):
        add('BLOCKER', 'duplicate-label', f'label {key} defined twice', key)
    for glyph in dict.fromkeys(_LOG_GLYPH.findall(log)):
        add('MATH', 'missing-glyph', f'character {glyph} is missing from the font', glyph)
    page_head = False
    for width, line in wide_lines(log, body_line):
        if line is None and page_head:
            continue  # the same page head on another page
        page_head = page_head or line is None
        excerpt = lines[line - 1] if line and line <= len(lines) else 'the page head or foot (a long title?)'
        add('LAYOUT', 'overfull', f'a line runs {width:g}pt into the margin', excerpt, line=line)
    if kind == 'slides':
        for points, line in tall_frames(log, body_line):
            add('LAYOUT', 'tall-frame', f'a frame is {points:g}pt too tall: its content runs off the slide',
                lines[line - 1] if line <= len(lines) else '', line=line)

    # -- numbers the material does not contain
    if material.strip():
        known, seen = set(_numbers(material)), set()
        for m in _MATH.finditer(body):
            inner = re.sub(r'\\(?:label|ref|eqref|tag|hspace|vspace|kern)\*?\{[^{}]*\}', ' ', m.group(0))
            for number in _numbers(inner):
                if number not in known and number not in seen and number not in ('0', '1', '2'):
                    seen.add(number)
                    add('FIDELITY', 'number', f'the number {number} is not in the material', inner, m.start())
    order = {category: index for index, category in enumerate(CATEGORIES)}
    return sorted(out, key=lambda f: (order[f['category']], f['line'] or 0))


# Every warning of the compile log, classified (log_warnings). `fix`: the controller has an automatic fix (the
# `tidy` phase of writeup); `hold`: the document stays a draft while it is there (G2, G7, G8); `list`: the report
# shows it. A fix that fails leaves the warning in the next log, where its gate holds the draft.
_WARNING_KINDS = (
    ('citation', r"(?:LaTeX|Package natbib|Package biblatex) Warning: Citation [`'‘]([^'’\n]+)['’]"),
    ('reference', r"LaTeX Warning: Reference [`'‘]([^'’\n]+)['’] on page \S+ undefined"),
    ('duplicate', r"LaTeX Warning: Label [`'‘]([^'’\n]+)['’] multiply defined"),
    ('summary', r'LaTeX Warning: There were (?:undefined references|multiply-defined labels)'),
    ('rerun', r'LaTeX Warning: Label\(s\) may have changed|Rerun to get|Package rerunfilecheck Warning'),
    ('class', r'Class (\S+) Warning: (.*)'),
    ('float', r"LaTeX Warning: [`'‘]([^'’\n]+)['’] float specifier changed"),
    ('float', r'LaTeX Warning: (Float too large) for page'),
    ('overfull', r'Overfull \\hbox \(([\d.]+)pt too wide\)'),
    ('layout', r'(?:Overfull|Underfull) \\[hv]box'),
    ('pdfstring', r'Package hyperref Warning: (Token not allowed in a PDF string)'),
    ('links', r'destination with the same identifier \(name\{([^}]*)\}\)'),
    ('font', r'LaTeX Font Warning: (.*)'),
    ('font', r'Missing character: There is no (\S+)'),
    ('package', r'Package (\S+) Warning: (.*)'),
    ('other', r'LaTeX Warning: (.*)'))
_WARNING_ACTION = {'reference': 'fix', 'citation': 'fix', 'duplicate': 'fix', 'float': 'fix', 'overfull': 'fix',
                   'pdfstring': 'fix', 'class': 'hold'}
_LOG_LINE = re.compile(r'on input line (\d+)|at lines (\d+)--\d+|detected at line (\d+)')


def wide_lines(log, body_line=1):
    """The log's overflows of more than LAYOUT_POINTS, in points, with the source line where known."""
    for match in _OVERFULL.finditer(log):
        width, number = float(match[1]), match[2] or match[3]
        if width > LAYOUT_POINTS and (number is None or int(number) >= body_line):
            yield width, int(number) if number else None


def tall_frames(log, body_line=1):
    """[(points, line)]: the frames of a presentation whose content runs off the slide by more than LAYOUT_POINTS,
    by the line of the document where each ends (from `body_line`), once each."""
    found = {}
    for m in _TALL.finditer(log):
        points, line = float(m.group(1)), int(m.group(2))
        if points > LAYOUT_POINTS and line >= body_line:
            found[line] = max(points, found.get(line, 0))
    return [(points, line) for line, points in sorted(found.items())]


# -- Beamer: what every module that reads a presentation's source shares ---------------------------------------------

_BEAMER = re.compile(r'^[^%\n]*\\documentclass\s*(?:\[[^\]]*\]\s*)?\{\s*beamer\s*\}', re.M)
BEGIN_FRAME, END_FRAME = re.compile(r'\\begin\{frame\}'), re.compile(r'\\end\{frame\}')
GRAPHIC = re.compile(r'\\includegraphics\s*(?:\[([^\]]*)\])?\s*\{([^{}]*)\}')
# The height an included figure may take on a slide, as a share of the text height: when the slides are first
# assembled, and when a frame that is still too tall is made to fit.
GRAPHIC_HEIGHT, FITTED_GRAPHIC_HEIGHT = 0.6, 0.55


def is_beamer(text):
    """Whether a LaTeX source is a Beamer presentation: its \\documentclass, outside a comment."""
    return bool(_BEAMER.search(text))


def frame_count(text):
    """How many frame environments a text opens."""
    return len(BEGIN_FRAME.findall(text))


def frame_span(body, line):
    """(first, last): the indices of the lines of the frame that ends on this line of the body, or None."""
    lines = body.split('\n')
    start = next((i for i in range(min(line, len(lines)) - 1, -1, -1) if BEGIN_FRAME.search(lines[i])), None)
    if start is None:
        return None
    return start, next((i for i in range(start, len(lines)) if END_FRAME.search(lines[i])), len(lines) - 1)


def limit_graphics(text, height, *, replace=False):
    """Every \\includegraphics of `text` limited to `height` of the text height, its aspect ratio kept. A graphic that
    sets its own height, total height or scale is left alone, and one without a size gets the line width. With
    `replace`, only a height already within the limit is left alone: any other size gives way to the limit, and the
    width stays as it is."""
    def one(match):
        options = [o.strip() for o in (match.group(1) or '').split(',') if o.strip()]
        sized = [o for o in options if re.match(r'(?:height|totalheight|scale)\b', o)]
        own = re.search(r'height\s*=\s*([\d.]+)\s*\\textheight', match.group(1) or '')
        if (sized and not replace) or (replace and own and float(own.group(1)) <= height + 0.01):
            return match.group(0)
        kept = [o for o in options if o not in sized and not re.match(r'keepaspectratio\b', o)]
        if not kept and not replace:
            kept = ['width=\\linewidth']
        return '\\includegraphics[' + ','.join(kept + [f'height={height:g}\\textheight', 'keepaspectratio']) + ']{' + match.group(2) + '}'
    return GRAPHIC.sub(one, text)


def fit_frame(body, line, points=None):
    """The frame that ends on this line of the body, made to fit its slide by a change the audience does not see,
    and never by adding a frame. Too tall by at most 25pt (`points`): set a few per cent smaller (Beamer's shrink).
    Otherwise its graphics are limited once to FITTED_GRAPHIC_HEIGHT of the text height, keeping their width and
    aspect ratio. A frame that neither step settles is returned unchanged: the report lists it."""
    span = frame_span(body, line)
    if span is None:
        return body
    lines = body.split('\n')
    start, end = span
    chunk = '\n'.join(lines[start:end + 1])
    if points is not None and points <= 25 and 'shrink' not in chunk:
        fitted = re.sub(r'\\begin\{frame\}(?:\[([^\]]*)\])?', lambda m: '\\begin{frame}[' + (m.group(1) + ',' if m.group(1) else '')
                        + f'shrink={min(12, int(points / 2.5) + 3)}]', chunk, count=1)
    else:
        fitted = limit_graphics(chunk, FITTED_GRAPHIC_HEIGHT, replace=True)
    lines[start:end + 1] = fitted.split('\n')
    return '\n'.join(lines)


def log_warnings(log, body_line=1):
    """Every distinct warning of the compile log, as {kind, key, message, line, count, action}, in the order of the
    log. `line` is a line of the document (None when the log gives none). An overfull line is fixable only in the
    body (from `body_line`); one in the head, or without a line, is held (G7 reads it from `check`); one of at most
    LAYOUT_POINTS is only listed."""
    out, seen = [], {}
    lines = log.split('\n')
    for index, line in enumerate(lines):
        text = line.strip()
        # A package continues its warning on lines that start with its name in parentheses.
        for following in lines[index + 1:index + 4]:
            if not re.match(r'\([A-Za-z@.-]+\)\s', following.strip()):
                break
            text += ' ' + re.sub(r'^\([A-Za-z@.-]+\)\s+', '', following.strip())
        for kind, pattern in _WARNING_KINDS:
            m = re.search(pattern, text)
            if not m:
                continue
            if kind == 'summary':
                break
            number = _LOG_LINE.search(text)
            at = int(next(g for g in number.groups() if g)) if number else None
            key = ' '.join(g for g in m.groups() if g)[:120] if m.groups() else m.group(0)
            action = _WARNING_ACTION.get(kind, 'list')
            if kind == 'overfull':
                if float(m.group(1)) <= LAYOUT_POINTS:
                    kind, action = 'layout', 'list'
                elif at is None or at < body_line:
                    action = 'hold' if at is None else 'list'
                key = str(at)
            elif kind == 'float' and key == 'Float too large':
                key = f'too large at {at}'
            elif kind in ('class', 'package', 'font', 'other', 'pdfstring'):
                key = re.sub(r'[;,]?\s*(?:reported )?on input line \d+\.?', '', key)[:120]
            record = seen.get((kind, key))
            if record:
                record['count'] += 1
            else:
                record = seen[(kind, key)] = {'kind': kind, 'key': key, 'message': text[:300], 'line': at, 'count': 1,
                                              'action': action}
                out.append(record)
            break
    return out


def counts(findings):
    """{category: number of findings}, in the order of CATEGORIES."""
    return {category: n for category in CATEGORIES if (n := sum(f['category'] == category for f in findings))}


def gate(found):
    """The gate a finding fails: G1 compile, G2 references, G4 draft markers, G7 layout, G3 any other BLOCKER or
    MATH finding; None for PROSE and FIDELITY."""
    if found['rule'] in GATE:
        return GATE[found['rule']]
    return 'G3' if found['category'] in ('BLOCKER', 'MATH') else None
