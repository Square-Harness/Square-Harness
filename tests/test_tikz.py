# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import shutil
import unittest

from mathagent import documents, skill_catalog, tikz
from mathagent.mode_calls import validated_mode_call
from mathagent.router import EXPLICIT_MODES, JOB_MODES, OFFERED_MODES, TASK_SCHEMA

FIGURE = r"""% Two points joined by an arrow
\documentclass[tikz,border=2pt]{standalone}
\usepackage{amsmath,amssymb}
\usetikzlibrary{arrows.meta,calc}
\begin{document}
\begin{tikzpicture}[>={Stealth[length=2mm]}]
\coordinate (A) at (0,0);
\coordinate (B) at (3,0);
\draw[->] (A) node[left] {$x$} -- (B) node[right] {$y$};
\end{tikzpicture}
\end{document}
"""


class TikzSkillTest(unittest.TestCase):
    def test_skill_is_explicit_and_never_offered(self):
        skill = skill_catalog.load('tikz')
        self.assertEqual(skill.invocation, 'explicit')
        self.assertIn('tikz', JOB_MODES)
        self.assertIn('tikz', EXPLICIT_MODES)
        self.assertNotIn('tikz', OFFERED_MODES)
        self.assertNotIn('tikz', TASK_SCHEMA['properties']['mode']['enum'])
        self.assertIn('FIGURE TO DRAW', tikz.instructions())
        self.assertIn('\\documentclass[tikz,border=2pt]{standalone}', tikz.instructions())

    def test_mode_call(self):
        self.assertEqual(validated_mode_call('@tikz a pullback square', {'mode': 'tikz', 'start': 0}),
                         ('a pullback square', 'tikz'))
        with self.assertRaises(ValueError):
            validated_mode_call('@tikz', {'mode': 'tikz', 'start': 0})

    def test_take_figure(self):
        self.assertEqual(tikz.take_figure(FIGURE), FIGURE)
        fenced = 'Here is the figure.\n\n```latex\n' + FIGURE + '```\n\nIt compiles with pdflatex.'
        self.assertEqual(tikz.take_figure(fenced), FIGURE)
        bare = tikz.take_figure('% A square\n\\begin{tikzcd} A \\arrow[r] & B \\end{tikzcd}\nDone.')
        self.assertTrue(bare.startswith('% A square\n\\documentclass[tikz,border=2pt]{standalone}'))
        self.assertIn('\\usepackage{tikz-cd}', bare)
        self.assertTrue(bare.rstrip().endswith('\\end{document}'))
        self.assertEqual(documents.file_name(FIGURE, 'tex'), 'two-points-joined-by-an-arrow.tex')

    def test_outline(self):
        outline = tikz.outline(FIGURE)
        self.assertIn('Comment: Two points joined by an arrow', outline)
        self.assertIn('arrows.meta,calc', outline)
        self.assertIn('$x$, $y$', outline)

    @unittest.skipUnless(shutil.which('latexmk') and shutil.which('pdftoppm'), 'needs latexmk and poppler')
    def test_compiles_and_renders(self):
        text, result = documents.compile_document(FIGURE, lambda prompt: None)
        self.assertTrue(result['ok'], result['errors'])
        png = tikz.render_png(result['pdf'], dpi=72)
        self.assertTrue(png.startswith(b'\x89PNG'))


if __name__ == '__main__':
    unittest.main()
