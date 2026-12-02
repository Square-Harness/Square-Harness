# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Compile a conversation write-up with figures, a table, citations and honest draft status."""
import base64
import io
import json
import shutil
import unittest
import zipfile
from urllib.request import Request, urlopen

from test_gui import GuiCase, text


# The outline call comes first; a plan with no sections leaves the writing to the request.
PLAN = json.dumps({'kind': 'notes', 'scope': 'document', 'language': 'English', 'title': 'Notes', 'short_title': 'Notes',
                   'instruction': 'A short note.', 'requirements': [], 'inventory': [], 'problems': [], 'notation': [],
                   'sections': [], 'needs': []})


class ConversationWriteupTests(GuiCase):
    extra_args = ('--ctx', '40960')

    @unittest.skipIf(shutil.which('latexmk') is None, 'latexmk is not installed')
    def test_compiled_draft_and_its_sources_can_be_downloaded(self):
        paper = self.root / 'paper'
        paper.mkdir()
        (paper / 'macros.sty').write_text('\\newcommand{\\E}{\\mathrm{E}}\n')
        (paper / 'refs.bib').write_text('@article{HS04,\n  author = {Holcman, D. and Schuss, Z.},\n'
                                        '  title = {Escape through a small opening},\n  year = {2004},\n}\n')
        (paper / 'fig.png').write_bytes(base64.b64decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='))
        (paper / 'notes.md').write_text('E[tau] ~ |Omega|/(4 eps) for a small disk window [HS04].')
        self.fake.replies = [text(PLAN), text(r"""\title{Narrow escape}
\section{Result}
The mean exit time satisfies
\begin{equation}\label{eq:exit}
\E[\tau]\sim|\Omega|/(4\varepsilon)
\end{equation}
by \cite{HS04}, see also \cite{Invented13}. By (\ref{eq:exit}) and \eqref{eq:missing}, the equation above holds.
\begin{equation}\label{eq:unused} a = b \end{equation}
% TODO: check the constant 4_x
%  against the reference.
\begin{enumerate}[(i)]
\item A window on the boundary.
\end{enumerate}
\begin{table}[h]\centering
\renewcommand{\arraystretch}{2.2}
\begin{tabular}{cc} a & b \\ \end{tabular}
\end{table}
\begin{figure}[h]\centering\includegraphics[width=1cm]{fig}\includegraphics{missing-plot}\end{figure}""")]
        started = self.ok('POST', '/api/writeup', {'goal': 'A short note. \\newcommand{\\E}{\\mathbb{E}}', 'seconds': 300,
                                                   'source_files': ['paper/notes.md'],
                                                   'template_files': ['paper/macros.sty', 'paper/refs.bib']})
        self.assertEqual(self.wait_task(timeout=240)['state'], 'done')
        job_id = started['id']
        state = self.ok('GET', f'/api/research/{job_id}')
        self.assertTrue(state['compile']['ok'], state['compile']['errors'])
        self.assertEqual(state['status'], 'partial')
        self.assertIn('Invented13', state['compile']['references']['citations'])
        self.assertIn('eq:missing', state['compile']['references']['labels'])

        def download(path):
            request = Request(f'http://127.0.0.1:{self.port}/api/research/{job_id}/{path}',
                              headers={'Authorization': 'Bearer ' + self.token})
            with urlopen(request, timeout=10) as reply:
                self.assertEqual(reply.status, 200)
                self.assertIn('attachment', reply.headers['Content-Disposition'])
                return reply.read()

        self.assertTrue(download('pdf?download=1').startswith(b'%PDF-'))
        with zipfile.ZipFile(io.BytesIO(download('source'))) as bundle:
            self.assertEqual(bundle.read('document.tex'), state['document'].encode())
            self.assertEqual(bundle.read('document-body.tex'), download('body'))
            figures = [name for name in bundle.namelist() if name.endswith('.png')]
            self.assertEqual(len(figures), 1)
            self.assertIn('{' + figures[0] + '}', state['document'])
            self.assertEqual(bundle.read(figures[0]), (paper / 'fig.png').read_bytes())

    @unittest.skipIf(shutil.which('latexmk') is None, 'latexmk is not installed')
    def test_slides_are_a_beamer_presentation(self):
        paper = self.root / 'paper'
        paper.mkdir()
        # A paper's style file: its macro is kept, the packages that break Beamer are not loaded.
        (paper / 'paper.sty').write_text('\\usepackage[colorlinks=true]{hyperref}\n\\usepackage{enumitem}\n\\usepackage{cleveref}\n'
                                         '\\newcommand{\\Keo}{\\overline{K}_\\varepsilon}\n'
                                         '\\renewcommand{\\labelenumi}{\\alph{enumi})}\n')
        (paper / 'notes.md').write_text('Theorem: lambda = C_d K (1 + O(K)) as the holes shrink.')
        plan = json.loads(PLAN) | {'kind': 'slides', 'title': 'Narrow escape', 'pages': 2,
                                  'storyline': 'How long does a particle take to find a small hole? The rate is explicit.', 'sections': [
            {'heading': 'Result', 'role': 'body', 'source': 'material', 'covers': [], 'parts': [], 'requested_by': '',
             'purpose': 'The main result.', 'thread': ['Main result: the eigenvalue expansion'], 'level': 1}]}
        self.fake.replies = [text(json.dumps(plan)), text(r"""\title{Narrow escape}
\section{Result}
A sentence outside any frame.
\begin{frame}{Main result}
\begin{theorem}\label{thm:main}
As the holes shrink, $\lambda = C_d \Keo\,(1+\mathrm{O}(\Keo))$.
\end{theorem}
\begin{itemize}[<+->]
\item One term per hole.
\end{itemize}
\end{frame}""")]
        started = self.ok('POST', '/api/writeup', {'goal': 'Slides for a 2-minute talk.', 'seconds': 300,
                                                   'source_files': ['paper/notes.md'], 'template_files': ['paper/paper.sty']})
        self.assertEqual(self.wait_task(timeout=240)['state'], 'done')
        state = self.ok('GET', f'/api/research/{started["id"]}')
        self.assertTrue(state['compile']['ok'], state['compile']['errors'])
        document = state['document']
        self.assertIn('{beamer}', document)
        self.assertIn('[Speaker]', document)  # no title frame was written: one of placeholders stands for it
        self.assertIn('\\newcommand{\\Keo}', document)
        for absent in ('hyperref}', 'enumitem', 'cleveref}', 'labelenumi', 'geometry', '\\usepackage{paper}'):
            self.assertNotIn(absent, document)
        self.assertEqual(state['compile']['pages']['thm:main'], 2)  # after the title frame; the stray sentence is not printed

    def test_a_frame_too_tall_for_its_slide_is_made_to_fit(self):
        from mathagent import texcheck
        frame = ('\\begin{frame}{Numerics}\nA line.\n\\begin{figure}\n\\includegraphics[width=0.48\\linewidth]{plot}\n'
                 '\\caption{What to see.}\n\\end{figure}\n\\end{frame}')
        log = 'Overfull \\vbox (40.5pt too high) detected at line 7\nOverfull \\vbox (2pt too high) detected at line 3'
        self.assertEqual(texcheck.tall_frames(log), [(40.5, 7)])
        limited = texcheck.fit_frame(frame, 7)  # the figure is limited in height, its width kept
        self.assertIn('\\includegraphics[width=0.48\\linewidth,height=0.55\\textheight,keepaspectratio]{plot}', limited)
        self.assertEqual(texcheck.fit_frame(limited, 7), limited)  # no frame is ever added: what is left is reported
        self.assertIn('[shrink=5]', texcheck.fit_frame('\\begin{frame}{Long}\ntext\n\\end{frame}', 3, 6))  # slightly too tall
        from mathagent.writeup import fit_slide_pictures
        bounded = fit_slide_pictures('\\begin{tikzpicture}\\draw (0,0)--(1,1);\\end{tikzpicture} \\includegraphics{plot}')
        self.assertTrue(bounded.startswith('\\fitpicture{\\begin{tikzpicture}'))
        self.assertIn('\\includegraphics[width=\\linewidth,height=0.6\\textheight,keepaspectratio]{plot}', bounded)
        self.assertEqual(fit_slide_pictures(bounded), bounded)
        from mathagent.writeup import plain_slide_text  # rule B23, what code can mend
        deck = ('\\begin{frame}{The hole does not matter.}\nThe escape time grows $\\Rightarrow$\n'
                'Small holes --- even tiny ones \\\\ ⇒\n\\[ a \\Rightarrow b \\]\n'
                '\\begin{align}x &\\to y ⇒\\end{align}\nA $\\to$ B in the middle.\n\\end{frame}')
        plain = plain_slide_text(deck)
        self.assertEqual(plain, '\\begin{frame}{The hole does not matter}\nThe escape time grows\nSmall holes, even '
                         'tiny ones \\\\\n\\[ a \\Rightarrow b \\]\n\\begin{align}x &\\to y ⇒\\end{align}\n'
                         'A $\\to$ B in the middle.\n\\end{frame}')
        self.assertEqual(plain_slide_text(plain), plain)
        # a skip alone on its line between two statements ends the first (else the lines run together)
        self.assertEqual(plain_slide_text('one\n\\medskip\ntwo\n\n\\medskip\nthree'),
                         'one\n\\par\\medskip\ntwo\n\n\\medskip\nthree')

    @unittest.skipIf(shutil.which('pdflatex') is None or shutil.which('pdftoppm') is None, 'pdflatex or poppler is not installed')
    def test_the_figures_of_a_pdf_are_cut_out_by_their_captions(self):
        import subprocess
        from mathagent import pdf_figures
        (self.root / 'p.tex').write_text(r"""\documentclass{article}\begin{document}
A paragraph of ordinary text that comes before the picture and is long enough to count as a paragraph of the page,
with a second line so that it is not mistaken for a label of the picture.
\begin{figure}[h]\centering\rule{6cm}{3cm}\caption{A black box.}\end{figure}
Some text after the figure, with no picture, and \emph{Figure 1 shows} a box.
\end{document}""")
        subprocess.run(['pdflatex', '-interaction=nonstopmode', 'p.tex'], cwd=self.root, capture_output=True, timeout=120)
        figures = pdf_figures.extract((self.root / 'p.pdf').read_bytes(), 'my paper')
        self.assertEqual([(f['number'], f['page'], f['name']) for f in figures], [(1, 1, 'my-paper-figure-1.png')])
        self.assertIn('A black box.', figures[0]['caption'])
        data = figures[0]['data']
        self.assertTrue(data.startswith(b'\x89PNG'))
        width, height = int.from_bytes(data[16:20], 'big'), int.from_bytes(data[20:24], 'big')
        self.assertAlmostEqual(width / height, 2, delta=0.25)  # the box and nothing else: no text above, no caption
        # The pages of a compiled document as numbered contact sheets, for a model to look at.
        pages = pdf_figures.page_pixels((self.root / 'p.pdf').read_bytes(), dpi=40)
        sheets = pdf_figures.contact_sheets(pages * 5)
        self.assertEqual([numbers for numbers, _ in sheets], [[1, 2, 3, 4], [5]])
        self.assertTrue(all(png.startswith(b'\x89PNG') for _, png in sheets))
