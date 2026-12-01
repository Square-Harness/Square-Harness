# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""@tikz: one figure drawn as a standalone TikZ file, from a description or a picture.

The worker is the Document worker with its own instructions (skills/tikz/SKILL.md): the model writes the whole
standalone file as its answer, the harness compiles it (LaTeX errors are repaired as a document's are) and saves the
.tex and its PDF where the conversation's uploads go. The skill runs only when the user selects it.

The model never sees the compiled figure: a figure that compiles but looks wrong is corrected by the user's next
message (tests on a separate description call and on a review of the rendered figure did not improve the figures).
"""
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import skill_catalog

SKILL = 'tikz'
# What a model that answers with a bare picture gets around it: the preamble the skill asks for.
PREAMBLE = ('\\documentclass[tikz,border=2pt]{standalone}\n\\usepackage{amsmath,amssymb}\n'
            '\\usetikzlibrary{arrows.meta,calc}\n')
_FENCED = re.compile(r'```[^\n`]*\n(.*?)\n```', re.S)
_PICTURE = re.compile(r'\\begin\{(?:tikzpicture|tikzcd)\}.*\\end\{(?:tikzpicture|tikzcd)\}', re.S)


def instructions():
    """The skill's rules, appended to the worker's goal (the one place the model reads them)."""
    return '\n\nFIGURE TO DRAW: the user selected @tikz.\n\n' + skill_catalog.load(SKILL).body.strip()


def take_figure(answer):
    """The standalone file in the worker's answer. A fenced block is taken out of the text around it (the largest
    one that holds LaTeX), text before the file's first comment or \\documentclass is dropped, and a bare
    tikzpicture (or tikzcd) gets the skill's preamble."""
    text = answer.replace('\r\n', '\n')
    blocks = [b for b in _FENCED.findall(text) if '\\begin{' in b or '\\documentclass' in b]
    if blocks:
        text = max(blocks, key=len)
    start = re.search(r'^[ \t]*(?:%|\\documentclass)', text, re.M)
    if start:
        text = text[start.start():]
    end = text.rfind('\\end{document}')
    if end >= 0:
        text = text[:end + len('\\end{document}')]
    elif '\\documentclass' not in text:
        picture = _PICTURE.search(text)
        if picture:
            comments = re.match(r'(?:[ \t]*%[^\n]*\n)*', text).group(0)
            body = picture.group(0)
            packages = '\\usepackage{tikz-cd}\n' if '\\begin{tikzcd}' in body else ''
            text = comments + PREAMBLE + packages + '\\begin{document}\n' + body + '\n\\end{document}'
    return text.strip('\n') + '\n'


def outline(text, room=1200):
    """What the parent sees of a saved figure: its first comment, the packages and libraries it loads and its labels."""
    title = next((line.lstrip('% ').strip() for line in text.splitlines() if line.lstrip().startswith('%')
                  and line.lstrip('% ').strip()), '')
    loads = re.findall(r'\\(?:usepackage|usetikzlibrary)(?:\[[^\]]*\])?\{([^{}]*)\}', text)
    labels = list(dict.fromkeys(m.strip() for m in re.findall(r'(?<!\\)\$([^$\n]{1,60})\$', text)))
    parts = [('Comment: ' + title) if title else '', ('Loads: ' + ', '.join(loads)) if loads else '',
             ('Labels: ' + ', '.join('$' + label + '$' for label in labels)) if labels else '']
    return '\n'.join(part for part in parts if part)[:room]


def render_png(pdf, dpi=200):
    """The first page of a compiled figure as PNG bytes (poppler's pdftoppm), or None without poppler."""
    exe = shutil.which('pdftoppm')
    if exe is None or not pdf:
        return None
    with tempfile.TemporaryDirectory(prefix='square-tikz-') as folder:
        source = Path(folder, 'figure.pdf')
        source.write_bytes(pdf)
        try:
            subprocess.run([exe, '-png', '-r', str(dpi), '-singlefile', '-f', '1', '-l', '1', str(source),
                            str(Path(folder, 'figure'))], check=True, timeout=60, capture_output=True)
        except (OSError, subprocess.SubprocessError):
            return None
        image = Path(folder, 'figure.png')
        return image.read_bytes() if image.is_file() else None
