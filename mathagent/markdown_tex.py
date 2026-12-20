# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors.

"""Render a supplied Markdown document as LaTeX without rewriting its contents."""

import re
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path
from urllib.parse import quote

from markdown_it import MarkdownIt
from markdown_it.rules_block.table import escapedSplit, getLine, table
from markdown_it.rules_inline import StateInline, html_inline, link
from markdown_it.tree import SyntaxTreeNode


_DELIMITERS = {r'\(': r'\)', r'\[': r'\]', '$$': '$$', '$': '$'}
_DISPLAY_ENVS = frozenset('equation align alignat gather multline flalign displaymath'.split())
_MATH_ENVS = _DISPLAY_ENVS | set('aligned alignedat gathered split cases matrix pmatrix bmatrix Bmatrix '
                                 'vmatrix Vmatrix smallmatrix array'.split())
_ENV = re.compile(r'\\(begin|end)\s*\{([a-zA-Z]+\*?)\}')
# Portable math vocabulary, including composite symbols and layout macros whose definitions
# have arbitrary TeX bodies. Installed declarative symbols are added by _preview_commands().
_PREVIEW_COMMANDS = frozenset("""
Pr arccos arcsin arctan arg bmod cos cosh cot coth csc deg det dim exp gcd hom inf injlim ker lg lim
liminf limsup ln log max min mod pmod pod projlim sec sin sinh sup tan tanh varinjlim varliminf varlimsup
varprojlim
alpha angle approx ast backslash bar beta Big big bigcap bigcup Bigg bigg Biggl biggl Biggm biggm Biggr
biggr Bigl bigl Bigm bigm Bigr bigr binom boldsymbol bot bowtie Box boxed bullet cap cdot cdots cfrac chi
circ colon cong cup dbinom ddot ddots Delta delta dfrac Diamond displaystyle dot Doteq doteq dots dotsb
dotsc dotsi dotsm dotso ell emptyset epsilon equiv eta exists forall frac Gamma gamma ge geq geqslant gg
gggtr hat hbar hookleftarrow hookrightarrow iff iiint iint Im impliedby implies in infty int iota kappa
Lambda lambda langle lbrace lceil ldots le left leftarrow leftrightarrow leq leqslant lfloor limits ll
llless Longleftarrow longleftarrow Longleftrightarrow longleftrightarrow longmapsto Longrightarrow
longrightarrow lVert lvert mapsto mathbb mathbf mathbin mathcal mathclose mathfrak mathinner mathit
mathnormal mathop mathopen mathord mathpunct mathrel mathrm mathsf mathstrut mathtt mid models mp mu
nabla ne neq ni nmid nolimits nonumber not notag notin nu oint Omega omega operatorname oplus otimes
overbrace overleftarrow overleftrightarrow overline overrightarrow overset parallel partial perp Phi phi
Pi pi pm prime prod Psi psi qquad quad rangle rbrace rceil Re restriction rfloor rho right rightarrow
rVert rvert scriptscriptstyle scriptstyle setminus Sigma sigma sim simeq sqrt star subset subseteq
substack sum supset supseteq surd tau tbinom text textbf textit textnormal textrm textsf textstyle texttt
textup tfrac Theta theta tilde times to top triangle triangleq underbrace underleftarrow
underleftrightarrow underline underrightarrow underset Upsilon upsilon varepsilon varkappa varnothing
varphi varpi varrho varsigma vartheta vdots vec vee Vert vert wedge widehat widetilde Xi xi xleftarrow
xrightarrow zeta
""".split())
_TEXT_ESCAPES = str.maketrans({**{char: '\\' + char for char in '{}$&#_%'},
                               '\\': r'\textbackslash{}', '^': r'\textasciicircum{}',
                               '~': r'\textasciitilde{}'})
_PREAMBLE = r"""\documentclass{article}
\usepackage[T1]{fontenc}
\usepackage[utf8]{inputenc}
\usepackage{amsmath,amssymb,textcomp,longtable,array}
\usepackage[hidelinks]{hyperref}
"""


def _math_end(src, start, limit, opening):
    """Exclusive end of an unescaped delimiter. Ordinary currency stays text."""
    close = _DELIMITERS[opening]
    after = start + len(opening)
    if opening == '$' and (after >= limit or src[after].isspace()):
        return None
    pos = after
    while (pos := src.find(close, pos, limit)) != -1:
        slashes = 0
        while pos - slashes > after and src[pos - slashes - 1] == '\\':
            slashes += 1
        end = pos + len(close)
        if not slashes % 2:
            if opening == '$' and (src[pos - 1].isspace() or (end < limit and src[end].isdigit())):
                return None
            return end
        pos = end
    return None


def _math_inline(state, silent):
    start = state.pos
    opening = state.src[start:start + 2]
    if opening not in _DELIMITERS:
        if state.src[start] != '$':
            return False
        opening = '$'
    end = _math_end(state.src, start, state.posMax, opening)
    if end is None:
        if opening != '$' and not silent:
            raise ValueError(f'Close the Markdown math delimiter {opening} with {_DELIMITERS[opening]}.')
        return False
    if not silent:
        token = state.push('math', '', 0)
        token.content = state.src[start:end]
        token.markup = opening
    state.pos = end
    return True


def _display_env(text):
    env = _ENV.match(text)
    if env and env[1] == 'begin' and env[2].rstrip('*') in _DISPLAY_ENVS:
        return env[2]


def _display_block(state, first, last, silent):
    line = getLine(state, first).strip()
    env = _display_env(line)
    if line in (r'\[', '$$'):
        close = _DELIMITERS[line]
    elif env:
        close = r'\end{' + env + '}'
    else:
        return False
    if silent:
        return True
    stop = first
    while stop < last:
        if (stop > first or env) and getLine(state, stop).rstrip().endswith(close):
            break
        stop += 1
    if stop == last:
        raise ValueError(f'Close the displayed formula on line {first + 1} with {close}.')
    token = state.push('math', '', 0)
    token.content = state.getLines(first, stop + 1, state.blkIndent, False).strip()
    token.markup = '' if env else line
    token.map = [first, stop + 1]
    state.line = stop + 1
    return True


def _inline_literals(line, state=None):
    """Ranges in the original source. Links and HTML matter only to citation editing."""
    pos = 0
    for m in re.finditer(r'\\.|\$\$?|`+|<|\[', line):
        if m.start() < pos:
            continue
        if m[0] in _DELIMITERS:
            end = _math_end(line, m.start(), len(line), m[0])
        elif (env := _ENV.match(line, m.start())) and env[1] == 'begin' and env[2].rstrip('*') in _MATH_ENVS:
            close = r'\end{' + env[2] + '}'
            at = line.find(close, env.end())
            end = at + len(close) if at >= 0 else None
        elif m[0].startswith('`'):
            close = re.search(r'(?<!`)' + m[0] + r'(?!`)', line[m.end():])
            end = m.end() + close.end() if close else None
        elif state and m[0] in ('<', '['):
            state.pos = m.start()
            if m[0] == '[':
                if not link(state, True):
                    continue
                yield m.start(), state.pos, True
                pos = state.pos
                continue
            if not html_inline(state, True):
                continue
            end = state.pos
            literal = re.match(r'<(code|pre|kbd|samp|math|script|style|textarea)(?=[\s>])', line[m.start():end], re.I)
            if literal:
                close = re.compile(r'</' + literal[1] + r'\s*>', re.I).search(line, end)
                end = close.end() if close else len(line)
        else:
            continue
        if end:
            yield m.start(), end, False
            pos = end


def map_prose(text, transform, *, on_link=None):
    """Edit prose in place. Keep literal spans and existing Markdown links intact."""
    block = '\n' in text or '\r' in text or re.match(r'    | {0,3}(?:\t|```|~~~)', text)
    if not block and '<' not in text and '](' not in text:
        return ''.join(_prose_parts(text, transform, None, on_link))
    md, env = MarkdownIt('commonmark', {'inline_definitions': True}), {}

    def inline(chunk):
        state = StateInline(chunk, md, env, []) if '<' in chunk or '](' in chunk or env.get('references') else None
        return ''.join(_prose_parts(chunk, transform, state, on_link))

    if not block:
        return inline(text)
    lines = re.findall(r'[^\r\n]*(?:\r\n?|\n|\Z)', text)
    pieces, pos = [], 0
    for token in md.parse(text, env):
        if token.type in ('fence', 'code_block', 'definition'):
            start, end = token.map
            pieces.append(inline(''.join(lines[pos:start])))
            pieces.extend(lines[start:end])
            pos = end
    return ''.join(pieces) + inline(''.join(lines[pos:]))


def _prose_parts(chunk, transform, state, on_link):
    pos = 0
    for start, end, is_link in _inline_literals(chunk, state):
        if is_link and on_link:
            on_link()
        yield transform(chunk[pos:start])
        yield chunk[start:end]
        pos = end
    yield transform(chunk[pos:])


def map_citations(prose, syntax, render):
    """An explicit bracket node starts outside an identifier, subscript or Markdown escape."""
    previous = -1

    def replace(node):
        nonlocal previous
        start = node.start()
        if start and start != previous and (prose[start - 1].isalnum() or prose[start - 1] in '_\\!)]}'):
            return node[0]
        previous = node.end()  # Consecutive citations are distinct nodes.
        return render(node)

    return syntax.sub(replace, prose)


def _mask_pipes(line, marker):
    """The table parser splits rows before its inline parser can recognize math."""
    spans, pos = [], 0
    for start, end, _ in _inline_literals(line):
        spans.extend((line[pos:start], line[start:end].replace('|', marker)))
        pos = end
    return ''.join(spans) + line[pos:]


def _table(state, first, last, silent):
    if first + 1 >= last or '|' not in getLine(state, first):
        return False
    if not re.fullmatch(r'[\s:|\-]+', getLine(state, first + 1)):
        return False
    marker = state.env['pipe_marker']
    src = state.src
    changes = []
    line = first
    while line < last and getLine(state, line).strip():
        start, end = state.bMarks[line], state.eMarks[line]
        original = src[start:end]
        if '|' in original:
            masked = _mask_pipes(original, marker)
            if masked != original:
                changes.append((start, end, masked))
        line += 1
    if changes:
        # Retain every byte outside a changed row (including container prefixes)
        # and every character offset used by the block parser.
        parts, previous = [], 0
        for start, end, masked in changes:
            parts.extend((src[previous:start], masked))
            previous = end
        state.src = ''.join(parts) + src[previous:]
    before = len(state.tokens)
    try:
        matched = table(state, first, last, silent)
        if matched and not silent:
            tokens = state.tokens[before:]
            width = sum(t.type == 'th_open' for t in tokens)
            for t in tokens:
                if t.type == 'inline':
                    t.content = t.content.replace(marker, '|')
                if t.type == 'tr_open':
                    row = escapedSplit(getLine(state, t.map[0]).strip())
                    if row and not row[0]:
                        row.pop(0)
                    if row and not row[-1]:
                        row.pop()
                    if len(row) > width:
                        raise ValueError(f'Table row {t.map[0] + 1} has more cells than its header.')
        return matched
    finally:
        state.src = src


@lru_cache(maxsize=1)
def _preview_commands():
    """Add named math operators, glyphs, delimiters and accents from the installed preamble packages."""
    locator = shutil.which('kpsewhich')
    if not locator:
        return _PREVIEW_COMMANDS
    # Use the distribution tree, never a package in the document or the user's TEXMF tree.
    # Read only symbol names from declarations, without loading or expanding TeX code.
    try:
        dist = subprocess.run([locator, '-var-value=TEXMFDIST'], cwd='/', env={}, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, check=True, timeout=3).stdout.strip()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return _PREVIEW_COMMANDS
    if not Path(dist).is_absolute():
        return _PREVIEW_COMMANDS
    commands = set(_PREVIEW_COMMANDS)
    packages = Path(dist) / 'tex' / 'latex'
    for name in ('base/fontmath.ltx', 'amsfonts/amsfonts.sty', 'amsfonts/amssymb.sty', 'amsmath/amsopn.sty'):
        try:
            declarations = (packages / name).read_text(encoding='latin-1')
        except OSError:
            continue
        if name == 'amsmath/amsopn.sty':
            pattern = r'(?m)^[ \t]*(?:\\protected\s*)?\\def\s*\\([A-Za-z]+)\s*\{\\qopname\b'
        else:
            pattern = r'(?m)^[ \t]*\\DeclareMath(?:Symbol|Delimiter|Accent)\s*\{?\\([A-Za-z]+)\}?\s*\{'
        commands.update(re.findall(pattern, declarations))
    return frozenset(commands)


def _preview_note(formula, delimiter):
    math = formula[len(delimiter):-len(delimiter)] if delimiter else formula
    if '^^' in math:
        return 'The formula uses TeX character escapes.'
    for token in re.finditer(r'\\(?:[a-zA-Z]+|.)|[%#$]', math, re.S):
        command = token[0]
        if command[0] != '\\':
            return f'The formula contains a raw {command} character.'
        name = command[1:]
        if name in ('begin', 'end'):
            env = _ENV.match(math, token.start())
            if env and env[2].rstrip('*') in _MATH_ENVS:
                continue
        elif name in _preview_commands() or (len(name) == 1 and name in '{}|,;:! %_&#$\\'):
            continue
        return f'The PDF preview does not recognize the math command {command}. The LaTeX source preserves it.'
    return None


def _deep_container(node):
    """LaTeX permits four itemize or enumerate levels, and six lists in all (including quote)."""
    ancestors = []
    parent = node.parent
    while parent is not None:
        if parent.type in ('blockquote', 'bullet_list', 'ordered_list'):
            ancestors.append(parent.type)
        parent = parent.parent
    return len(ancestors) >= 6 or (node.type != 'blockquote' and ancestors.count(node.type) >= 4)


def convert_markdown(text, *, legacy=False):
    """Return the body, standalone document, and optional reason to omit a host PDF preview."""
    if not text.strip():
        raise ValueError('The attached Markdown document is empty.')
    if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', text):
        raise ValueError('Remove the binary control characters from the Markdown document.')
    if re.match(r'\A---[ \t]*\n.+?\n(?:---|\.\.\.)[ \t]*(?:\n|$)', text, re.S) and re.match(
            r'\A---[ \t]*\n[\w-]+:', text):
        raise ValueError('Move YAML metadata into the Markdown body before converting it.')
    parser = MarkdownIt('commonmark').enable(['table', 'strikethrough'])
    parser.inline.ruler.before('escape', 'math', _math_inline)
    parser.block.ruler.before('fence', 'math', _display_block, {'alt': ['paragraph', 'blockquote', 'list']})
    parser.block.ruler.at('table', _table, {'alt': ['paragraph', 'reference']})
    marker = next((chr(ch) for ch in range(0xE000, 0xF900) if chr(ch) not in text), None)
    if marker is None:
        raise ValueError('The document uses every table placeholder character.')
    env = {'pipe_marker': marker}
    tree = SyntaxTreeNode(parser.parse(text, env))
    if any(label.startswith('^') for label in env.get('references', {})):
        raise ValueError('Move Markdown footnotes into the body before converting this document.')
    first = tree.children[0] if tree.children else None
    title = first if first and first.type == 'heading' and first.tag == 'h1' else None
    preview_note = None

    def children(node):
        return ''.join(render(child) for child in node.children)

    def literal(text, *, code=False):
        escaped = text.translate(_TEXT_ESCAPES)
        if not legacy:
            # Separate T1 punctuation ligatures, even in typewriter fonts.
            escaped = escaped.replace('`', r'\textasciigrave{}')
            if code:
                escaped = escaped.replace("'", r'\textquotesingle{}')
            escaped = re.sub(r"([-<>,'])(?=\1)", r'\1{}', escaped)
        return escaped.replace(' ', r'\ ') if code else escaped

    def indented(content):
        return (r'\par\begingroup\addtolength{\leftskip}{1em}\setlength{\parindent}{0pt}' + '\n'
                + content + '\\par\\endgroup\n\n')

    def render(node):
        nonlocal preview_note
        kind = node.type
        if kind in ('root', 'inline'):
            return children(node)
        if kind == 'text':
            return literal(node.content)
        if kind == 'math' or (not legacy and kind == 'fence' and node.info.split()[:1] == ['math']):
            formula, delimiter = node.content, node.markup
            if kind == 'fence':
                formula, delimiter = formula.strip(), ''
                if not _display_env(formula):
                    formula, delimiter = '\\[\n' + formula + '\n\\]', r'\['
            if not legacy and node.map is not None:
                # Blank Markdown lines inside a display are whitespace, not TeX paragraph breaks.
                formula = re.sub(r'\n(?:[ \t]*\n)+', '\n', formula)
            preview_note = preview_note or _preview_note(formula, delimiter)
            return formula + ('\n\n' if node.map is not None else '')
        if kind == 'heading':
            headings = ('section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'subparagraph')
            level = max(0, int(node.tag[1]) - (2 if title else 1))
            return '\\' + headings[level] + '*{' + children(node) + '}\n\n'
        if kind == 'paragraph':
            return children(node) + '\n\n'
        if kind in ('em', 'strong', 's'):
            command = {'em': 'emph', 'strong': 'textbf', 's': 'sout'}[kind]
            return '\\' + command + '{' + children(node) + '}'
        if kind == 'softbreak':
            return '\n'
        if kind == 'hardbreak':
            return r'\newline{}' + '\n'
        if kind == 'hr':
            return r'\par\noindent\rule{\linewidth}{0.4pt}\par' + '\n\n'
        if kind == 'blockquote':
            content = children(node)
            if not legacy and _deep_container(node):
                return indented(content)
            return '\\begin{quote}\n' + content + '\\end{quote}\n\n'
        if kind in ('bullet_list', 'ordered_list'):
            env = 'enumerate' if kind == 'ordered_list' else 'itemize'
            start = int(node.attrs.get('start', 1))
            deep = not legacy and _deep_container(node)
            items = []
            for i, item in enumerate(node.children, start):
                label = f'{i}.' if kind == 'ordered_list' else ''
                if deep:
                    prefix = r'\par\noindent ' + (label or r'\textbullet') + r'\enspace{}'
                else:
                    prefix = r'\item' + (f'[{label}]' if label else '') + '{} '
                items.append(prefix + children(item).strip() + '\n')
            if deep:
                return indented(''.join(items))
            return '\\begin{' + env + '}\n' + ''.join(items) + '\\end{' + env + '}\n\n'
        if kind == 'code_inline':
            return r'\texttt{' + literal(node.content, code=True) + '}'
        if kind == 'fence' and node.info.strip() == 'chart':
            raise ValueError('The Markdown contains an interactive chart. Request an illustrated write-up for its figure.')
        if kind in ('code_block', 'fence'):
            # Explicitly escaped text also handles a literal "\end{verbatim}" in the code.
            lines = [r'\strut{}' + literal(line.expandtabs(4), code=True)
                     for line in node.content.removesuffix('\n').split('\n')]
            code = '\\\\{}\n'.join(lines) + '\n'
            if not legacy and _deep_container(node):
                return indented(r'\ttfamily\rightskip=0pt plus 1fil\relax' + '\n' + code)
            return '\\begin{quote}\\ttfamily\\raggedright\n' + code + '\\end{quote}\n\n'
        if kind == 'link':
            url = str(node.attrs['href'])
            if url.startswith('#') or node.attrs.get('title'):
                raise ValueError('Use an external link without a tooltip for this Markdown conversion.')
            url = quote(url, safe=":/?#[]@!$&'()*+,;=%~_-").replace('%', r'\%').replace('#', r'\#')
            return r'\href{' + url + '}{' + children(node) + '}'
        if kind == 'table':
            rows = [row for group in node.children for row in group.children]
            cols = []
            for cell in rows[0].children:
                align = cell.attrs.get('style', '')
                align = {'text-align:right': r'\raggedleft', 'text-align:center': r'\centering'}.get(align, r'\raggedright')
                cols.append('>{' + align + r'\arraybackslash}p{\dimexpr\linewidth/' +
                            str(len(rows[0].children)) + r'-2\tabcolsep\relax}')
            contents = [' & '.join(children(cell) for cell in row.children) + r' \\' for row in rows]
            contents.insert(1, r'\hline')
            return '\\begin{longtable}{' + ''.join(cols) + '}\n' + '\n'.join(contents) + '\n\\end{longtable}\n\n'
        if kind == 'image':
            raise ValueError('The Markdown contains an image. Supply its image files for an illustrated write-up.')
        if kind in ('html_inline', 'html_block'):
            raise ValueError('Convert embedded HTML to Markdown before requesting a formatting-only conversion.')
        raise ValueError(f'The Markdown element {kind} requires an editorial write-up.')

    front = ''
    nodes = tree.children
    if title is not None:
        front = r'\title{' + children(title) + '}\n' + r'\author{}\date{}\maketitle' + '\n\n'
        nodes = nodes[1:]
    content = ''.join(render(node) for node in nodes)
    body = content.rstrip() + '\n' if content else ''
    extra = '\\usepackage[normalem]{ulem}\n' if any(node.type == 's' for node in tree.walk()) else ''
    document = _PREAMBLE + extra + '\\begin{document}\n' + (front + content).rstrip() + '\n\\end{document}\n'
    return body, document, preview_note
