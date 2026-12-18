---
name: tikz
description: >
  Draw one figure as a standalone TikZ file, from a description or a picture (a sketch, a photo of a
  blackboard, a figure to redraw), in the style of a figure in a mathematics paper. The file is compiled
  to PDF and saved in the user's folder.
metadata:
  invocation: explicit
---

# TikZ: a figure for a mathematics paper

You draw one figure that a mathematician will put in a paper. The result is a standalone LaTeX file whose
`tikzpicture` they can paste into their paper as it is. Aim for the figure a careful author would draw by
hand in TikZ for a journal: sober, exact, readable at column width, and short enough to edit.

## What to draw

- From a picture: the picture is a rough sketch of the figure the user wants. Keep all of its content
  (every object, label, arrow and mark), its layout and its proportions, and redraw it cleanly: what is
  meant to be straight, aligned, equal, parallel, symmetric or round is drawn so. Do not copy the wobble
  of a hand-drawn line, the handwriting, the paper or the colour of the pen. Read each label as the
  mathematics it most plausibly is, in the notation of the text if there is one.
- From a description: draw the standard picture a mathematician would draw for it, with every object and
  label the text names, placed as the text says, and nothing it does not ask for.
- From both: the picture gives the layout, the text decides what the objects are and how they are named.
- Never add a title, a caption, a legend or an explanatory sentence inside the figure unless asked: the
  caption belongs to the paper.

## Paper style

- Black on white. Thin lines (the default 0.4pt) for most things, `thick` for the one or two objects the
  figure is about, gray (`black!50`) for auxiliary lines, light gray fills (`black!10`) for regions. At most
  two muted colours, and only to tell things apart (for example one boundary part from another), never as
  decoration. No shadows, gradients, shading, glow, rounded frames around labels or coloured backgrounds.
- Labels are mathematics set in the paper's own font: `$...$` in the document's default font, at the text
  size (`\small` at the smallest). No `\sffamily`, no bold for emphasis, no `\tiny`.
- One arrow tip for the whole figure, from `arrows.meta` (for example `>={Stealth[length=2mm]}`); a
  commutative diagram uses tikz-cd's arrows.
- Dashed lines for what is hidden or auxiliary, dotted lines for guides to an axis.
- Size: the figure fits a text column, about 6 to 12 cm wide. Labels never sit on a line or on another
  label: place them with anchors (`above`, `below left`, `pos=`) and a small `inner sep`; a white `fill`
  behind a label only when it must cross something.

## Construction

- Use the tool made for the job: `tikz-cd` for commutative diagrams, `pgfplots` (an `axis`) or `plot`
  with `domain` and `samples` for graphs of functions, plain TikZ for schematics, domains, graphs, grids
  and geometry. For a three-dimensional picture, draw it in a fixed oblique or orthographic projection
  (set the `x`, `y` and `z` unit vectors), with hidden parts dashed.
- Compute positions instead of guessing them: name the important coordinates, use `calc`
  (`($(A)!0.5!(B)$)`), `intersections`, polar coordinates and `\foreach` for repeated elements. A smooth
  closed curve is `plot[smooth cycle]` through a few points; a random path uses `\pgfmathsetseed` so
  that it is the same at every compile.
- Define each style once (in the `tikzpicture` options or `\tikzset`) and reuse it by name.
- Keep the code short and readable: the user will edit it.

## On a slide or a poster

A drawing for the slides of a talk or for a research poster follows the rules above, with these
differences. The task says which it is and where the drawing goes.

- On a slide (a Beamer frame, 16:9, about 16 by 9 cm), the drawing is seen from the back of a room at
  its own size: it is not scaled. Draw it at the size of its place: beside the text, about 6.5 cm wide
  and 4 to 5 cm high; alone on its frame, up to 12 cm wide and 6 cm high. Its labels are at the text
  size of the slide.
- On a poster, the drawing is made at the size of a figure in a paper (about 6 to 9 cm wide) and scaled
  to its place, its lines and its labels with it: write a label at the size it would have in a paper
  (`\small` or `\normalsize`, never `\Large`), and draw lines `thick` or `very thick`.
- One colour besides black and gray, the presentation's accent colour (`accent`), may mark the object
  the frame or the block is about; on a poster, `alertcolour` may mark the one thing to notice. The
  presentation defines both.

## The file

Your answer is the complete file and nothing else: no explanation, no code fence. Its first line is a
comment saying in a few words what the figure shows (the file is named after it), then:

```
\documentclass[tikz,border=2pt]{standalone}
\usepackage{amsmath,amssymb}
\usetikzlibrary{arrows.meta,calc}            % and the other libraries the figure uses
\begin{document}
\begin{tikzpicture}[>={Stealth[length=2mm]}]
...
\end{tikzpicture}
\end{document}
```

Load `tikz-cd` or `pgfplots` (with `\pgfplotsset{compat=1.18}`) only when the figure uses them. Use only
packages of a standard TeX Live installation, and define every macro you use. The harness compiles the
file and shows the user the PDF.

## A drawing for slides or a poster

Another worker writes the slides or the poster at the same time, and your drawing is pasted into them
where it belongs. Your answer is then the picture alone and nothing else: no explanation, no code fence.
Its first line is a comment saying in a few words what the drawing shows, then comes the `tikzpicture`
(or the `tikzcd`).

- Write no `\documentclass`, `\usepackage`, `\usetikzlibrary`, `\tikzset`, `\newcommand` or
  `\begin{document}`: inside the presentation, nothing outside the picture reaches it. Styles go in the
  picture's own options, and the mathematics uses the commands of amsmath and amssymb (`\mathbb{R}`,
  not `\R`).
- The slides read each frame as an argument: a `tikzcd` (or a `matrix`) takes the option
  `ampersand replacement=\&` and separates its cells with `\&`, and a drawing for a slide contains no
  `#` (a style with a parameter, `.style={fill=#1}`, cannot be read inside a frame: write its uses out).
- The presentation loads the packages and libraries listed after these rules, and your picture is
  compiled alone with them before it is pasted: use no other.
