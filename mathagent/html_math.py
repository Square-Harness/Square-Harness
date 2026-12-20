# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Read a single mathematical representation as inert source text in both HTML readers."""
import json
import re


SCRIPTS = {'sup': '^{', 'sub': '_{'}
_TEX = {'application/x-tex', 'application/x-latex', 'text/x-tex', 'text/x-latex', 'math/tex', 'tex', 'latex'}
_ESCAPES = str.maketrans({ch: '\\' + ch for ch in '{}_%#$&'})
_VARIANTS = {'bold': 'mathbf', 'double-struck': 'mathbb', 'script': 'mathcal', 'fraktur': 'mathfrak',
             'normal': 'mathrm', 'italic': 'mathit', 'sans-serif': 'mathsf', 'monospace': 'mathtt'}


def _media_type(value):
    return value.partition(';')[0].strip().lower()


def supplied_tex(attrs):
    """The TeX a page gives for a whole <math> element: its alttext, or the source in Parsoid's data-mw
    (Wikipedia: {"name": "math", "body": {"extsrc": ...}}), which its MathML has no annotation for."""
    if tex := attrs.get('alttext', '').strip():
        return tex
    try:
        data = json.loads(attrs.get('data-mw') or 'null')
    except ValueError:
        return ''
    body = data.get('body') if isinstance(data, dict) and data.get('name') == 'math' else None
    tex = body.get('extsrc') if isinstance(body, dict) else None
    return tex.strip() if isinstance(tex, str) else ''


def is_tex_script(node):
    return (node.tag == 'script' and 'src' not in node.attrs
            and _media_type(node.attrs.get('type', '')) == 'math/tex')


def suppress_preview(script):
    """MathJax v2 places the transient preview just before the corresponding TeX script."""
    if not is_tex_script(script) or script.hidden() or not _characters(script):
        return
    for sibling in reversed(script.parent.children):
        if sibling is script or isinstance(sibling, str) and not sibling.strip():
            continue
        if not isinstance(sibling, str) and 'MathJax_Preview' in sibling.classes:
            sibling.invisible = True
        break


def _characters(node):
    # A token with embedded markup (e.g. mglyph) cannot be read as plain text.
    if any(not isinstance(child, str) for child in node.children):
        raise _Unsupported
    return ''.join(node.children).strip()


def _delimit(tex):
    if not tex or any(tex.startswith(left) and tex.endswith(right)
                      for left, right in (('$', '$'), (r'\(', r'\)'), (r'\[', r'\]'))):
        return tex
    return '$' + tex + '$'


def _children(node):
    for child in node.children:
        if not isinstance(child, str) and not child.hidden():
            child.check()
            yield child


def _tag(node):
    return node.tag.rpartition(':')[-1]


def math_text(node, *, unreadable='[unreadable MathML]'):
    """Return one delimited expression, or None to leave ordinary HTML to the reader."""
    if is_tex_script(node):
        return _delimit(_characters(node))
    if node.tag == 'span' and 'katex' in node.classes:
        # KaTeX puts a second drawing next to its accessible formula.
        for branch in _children(node):
            if 'katex-mathml' in branch.classes:
                for child in _children(branch):
                    if _tag(child) == 'math':
                        return math_text(child, unreadable=unreadable)
    if _tag(node) != 'math':
        return None
    try:
        text = _mathml(node).strip()
    except _Unsupported:
        # Concatenating the leaves of an unknown layout can turn a fraction into an integer.
        return unreadable
    return _delimit(text)


class _Unsupported(Exception):
    pass


def _styled(node, text):
    variant = _VARIANTS.get(node.attrs.get('mathvariant'))
    return '\\' + variant + '{' + text + '}' if variant else text


def _row(parts):
    # Keep adjacent tokens distinguishable, e.g. two number elements.
    parts = [part for part in parts if part]
    return ''.join((' ' if i and parts[i - 1][-1:].isalnum() and part[:1].isalnum() else '') + part
                   for i, part in enumerate(parts))


def _mathml(node):
    node.check()
    tag = _tag(node)
    if tag == 'math' and (text := supplied_tex(node.attrs)):
        return text
    if tag in ('semantics', 'math'):
        containers = [node]
        if tag == 'math':
            containers.extend(child for child in _children(node) if _tag(child) == 'semantics')
        for container in containers:
            for child in _children(container):
                if _tag(child) == 'annotation' and _media_type(child.attrs.get('encoding', '')) in _TEX:
                    if tex := _characters(child):
                        return tex
        if tag == 'math' and (label := node.attrs.get('aria-label', '').strip()):
            return label
    if tag == 'mphantom':
        return ''
    if tag == 'mspace':
        return ' '
    if tag in ('mi', 'mn', 'mo', 'mtext'):
        text = _characters(node).translate(_ESCAPES)
        if tag == 'mtext':
            return r'\text{' + text + '}'
        if tag == 'mo':
            return {'\\': r'\backslash{}', '~': r'\sim{}', '^': r'\hat{}'}.get(text, text)
        return _styled(node, text)

    parts = []
    for child in node.children:
        if isinstance(child, str):
            if child.strip():
                parts.append(child.strip())
        elif _tag(child) not in ('annotation', 'annotation-xml'):
            if child.hidden():
                raise _Unsupported  # Removing an operand or a cell changes the expression.
            parts.append(_mathml(child))
    if tag == 'mtd' and any(node.attrs.get(k, '1') != '1' for k in ('rowspan', 'columnspan')):
        raise _Unsupported  # An ordinary matrix would silently move subsequent entries.
    if tag == 'mstyle':
        return _styled(node, _row(parts))
    if tag in ('math', 'mrow', 'mpadded', 'mtd'):
        return _row(parts)
    if tag == 'semantics' and len(parts) == 1:
        return parts[0]
    if tag == 'msqrt' and parts:
        return r'\sqrt{' + _row(parts) + '}'
    if tag == 'mroot' and len(parts) == 2:
        return r'\sqrt[' + parts[1] + ']{' + parts[0] + '}'
    if tag == 'mfrac' and len(parts) == 2 and all(parts):
        # A zero-height fraction bar is a stack, as inside a binomial coefficient.
        bar = node.attrs.get('linethickness', '').strip()
        command = r'\genfrac{}{}{0pt}{}' if re.fullmatch(r'0+(?:\.0+)?[a-z%]*', bar) else r'\frac'
        return command + '{' + parts[0] + '}{' + parts[1] + '}'
    if tag in ('msup', 'msub', 'msubsup') and len(parts) == (3 if tag == 'msubsup' else 2):
        base = parts[0] if len(parts[0]) == 1 else '{' + parts[0] + '}'
        lower = '_{' + parts[1] + '}' if tag != 'msup' else ''
        upper = '^{' + parts[-1] + '}' if tag != 'msub' else ''
        return base + lower + upper
    if tag in ('munder', 'mover', 'munderover') and len(parts) == (3 if tag == 'munderover' else 2):
        base = parts[0]
        if tag != 'mover':
            base = r'\underset{' + parts[1] + '}{' + base + '}'
        if tag != 'munder':
            base = r'\overset{' + parts[-1] + '}{' + base + '}'
        return base
    if tag == 'mfenced':
        left = node.attrs.get('open', '(').translate(_ESCAPES)
        right = node.attrs.get('close', ')').translate(_ESCAPES)
        separators = ''.join(node.attrs.get('separators', ',').split())
        joined = []
        for i, part in enumerate(parts):
            if i and separators:
                joined.append(separators[min(i, len(separators)) - 1].translate(_ESCAPES))
            joined.append(part)
        return left + ''.join(joined) + right
    if tag == 'mtr':
        return ' & '.join(parts)
    if tag == 'mtable':
        return r'\begin{matrix}' + r' \\ '.join(parts) + r'\end{matrix}'
    raise _Unsupported
