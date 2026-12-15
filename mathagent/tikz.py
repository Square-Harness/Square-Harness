# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""@tikz: one figure drawn as a standalone TikZ file, from a description or a picture.

The worker is the Document worker with its own instructions (skills/tikz/SKILL.md): the model writes the whole
standalone file as its answer, the harness compiles it (LaTeX errors are repaired as a document's are) and saves the
.tex and its PDF where the conversation's uploads go. The skill runs when the user selects it, and for each drawing
that the design of a talk or the plan of a poster specifies: the controller starts those beside the write-up of the
slides or the poster (Orchestrator._plan_drawings), and the write-up pastes each drawing where it belongs (a
drawing that does not compile leaves a framed placeholder there).

The model never sees the compiled figure: a figure that compiles but looks wrong is corrected by the user's next
message (tests on a separate description call and on a review of the rendered figure did not improve the figures).
"""
import re

from . import skill_catalog

SKILL = 'tikz'
# What a model that answers with a bare picture gets around it: the preamble the skill asks for.
PREAMBLE = ('\\documentclass[tikz,border=2pt]{standalone}\n\\usepackage{amsmath,amssymb}\n'
            '\\usetikzlibrary{arrows.meta,calc}\n')
# What a drawing for slides or a poster is compiled with, alone and inside the presentation (whose preamble loads
# these too). Everything is loaded here, never by the drawing: a frame is a group, and a library loaded inside one
# frame is lost to the next frame that loads it again. (The TikZ library babel is left out: with it, a pgfplots axis
# in a frame of a French presentation does not compile.)
DRAWING_LIBRARIES = ('arrows.meta', 'calc', 'intersections', 'positioning', 'patterns', 'decorations.pathreplacing',
                     'decorations.markings', 'decorations.pathmorphing', 'shapes.geometric', 'backgrounds', 'fit',
                     'angles', 'quotes')
DRAWING_PACKAGES = ('\\usepackage{tikz-cd}\n\\usepackage{pgfplots}\n\\pgfplotsset{compat=1.18}\n'
                    '\\usepgfplotslibrary{fillbetween}\n\\usetikzlibrary{' + ','.join(DRAWING_LIBRARIES) + '}\n')
# A drawing compiled alone gets stand-ins for the presentation's colours, which the presentation defines itself.
DRAWING_PREAMBLE = ('\\documentclass[tikz,border=2pt]{standalone}\n\\usepackage{amsmath,amssymb}\n' + DRAWING_PACKAGES
                    + '\\colorlet{accent}{blue!60!black}\n\\colorlet{alertcolour}{red!70!black}\n')
# Where a drawing of each kind of presentation goes, as its worker is told.
PLACES = {'slides': 'the slides of a talk', 'poster': 'a research poster'}
# The skill's sections (its "## " headings) for a figure the user asked for, for a drawing of a presentation, and for
# a writer that draws the pictures inside its own presentation.
_FIGURE = ('What to draw', 'Paper style', 'Construction', 'The file')
_DRAWING = ('What to draw', 'Paper style', 'Construction', 'On a slide or a poster', 'A drawing for slides or a poster')
_RULES = ('Paper style', 'Construction', 'On a slide or a poster')
_FENCED = re.compile(r'```[^\n`]*\n(.*?)\n```', re.S)
_PICTURE = re.compile(r'\\begin\{(?:tikzpicture|tikzcd)\}.*\\end\{(?:tikzpicture|tikzcd)\}', re.S)


def _sections(names, opening=True):
    """The skill's sections with these headings, in the skill's order, after its opening (title and first paragraph)."""
    opening_text, *sections = skill_catalog.load(SKILL).body.strip().split('\n## ')
    kept = ['## ' + section.strip() for section in sections if section.split('\n', 1)[0].strip() in names]
    return '\n\n'.join(([opening_text.strip()] if opening else []) + kept)


def instructions(place=None):
    """The skill's rules, appended to the worker's goal (the one place the model reads them): for a figure the user
    asked for, or (place: a key of PLACES) for one drawing of a presentation that another worker writes, with the
    packages and libraries it is compiled with."""
    if place is None:
        return '\n\nFIGURE TO DRAW: the user asked for a figure.\n\n' + _sections(_FIGURE)
    return (f'\n\nDRAWING TO MAKE: one drawing of {PLACES[place]} that the user asked for, which another worker writes '
            'at the same time. The delegated objective says what the drawing shows and where it goes.\n\n'
            + _sections(_DRAWING) + '\n\nTHE PACKAGES AND LIBRARIES OF THE PRESENTATION:\n' + DRAWING_PACKAGES)


def drawing_rules():
    """The skill's rules on how a figure is drawn (its style, its construction, what differs on a slide or a poster),
    without those on the file: what a writer that draws the pictures inside its own presentation follows."""
    return _sections(_RULES, opening=False)


def _answer_text(answer):
    """The LaTeX of a worker's answer: a fenced block is taken out of the text around it (the largest one that holds
    LaTeX), and text before the first comment or \\documentclass is dropped."""
    text = answer.replace('\r\n', '\n')
    blocks = [b for b in _FENCED.findall(text) if '\\begin{' in b or '\\documentclass' in b]
    if blocks:
        text = max(blocks, key=len)
    start = re.search(r'^[ \t]*(?:%|\\documentclass)', text, re.M)
    return text[start.start():] if start else text


def take_drawing(answer):
    """The file of a drawing for a presentation: the worker's answer (the picture alone, by the skill) inside
    DRAWING_PREAMBLE, up to the end of its last picture. An answer that is a whole file anyway is kept as it is."""
    text = _answer_text(answer)
    if '\\documentclass' in text:
        return take_figure(text)
    end = max(text.rfind(close) + len(close) if close in text else -1 for close in ('\\end{tikzpicture}', '\\end{tikzcd}'))
    body = (text[:end] if end > 0 else text).strip('\n')
    return DRAWING_PREAMBLE + '\\begin{document}\n' + body + '\n\\end{document}\n'


def picture(text):
    """What of a drawing's file is pasted into the presentation: the body of its document."""
    start, end = text.find('\\begin{document}'), text.rfind('\\end{document}')
    return text[start + len('\\begin{document}'):end].strip('\n') if 0 <= start < end else text.strip('\n')


def take_figure(answer):
    """The standalone file in the worker's answer (_answer_text), and a bare tikzpicture (or tikzcd) gets the skill's
    preamble."""
    text = _answer_text(answer)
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
