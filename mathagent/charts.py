# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The chart format of an answer, and what the model is told about presenting results.

The interface draws a chart from a small JSON object: written by the model in a
```chart block for values stated in the conversation, or saved by a sandbox run as
``<name>.chart.json`` for computed values. frontend/src/chart.ts checks the same
format before drawing. Keep the two in step.
"""
import json
import math
import sys

SUFFIX = '.chart.json'
MAX_SERIES, MAX_POINTS, MAX_VIEWS, MAX_TEXT = 8, 2000, 12, 160

FORMAT = ('{"type": "line" | "scatter" | "bar", "title": "...", "x": "x-axis label", "y": "y-axis label", '
          '"series": [{"name": "...", "x": [...], "y": [...]}]}. x and y are lists of equal length; the x of a bar '
          'chart holds the category names. Line and scatter charts require numeric x coordinates. For dates '
          'use elapsed time from a labeled origin or a bar chart with date labels. Optional: "unit" (shown after values), "x_scale" and "y_scale" ("log"). '
          f'At most {MAX_SERIES} series. To let the reader switch between cases, replace "series" by '
          '"views": [{"name": "case name", "series": [...]}] and name the choice in "control".')

# Added to the Assistant's policy where the interface draws charts (the web interface).
PRESENTATION = '''
PRESENTATION. The interface renders Markdown, LaTeX, tables and charts.
Open with the conclusion in one or two sentences: no preamble, no restating the question, no announcing
what you are about to do or check. Then give what supports it, at the length the question needs.
When the answer rests on comparing quantities (which is largest, how a total splits, how something changes
or converges, the effect of a parameter), show them: a chart for relative size, trend or rate, which a table
alone hides, and a table for values the reader will look up. Keep reasoning and proofs in prose and formulas:
never turn an argument into a table or a chart, and add no visual that does not help the reader see the point.
To draw supplied or retrieved values, put ```chart on its own line, then one JSON object, then ``` on its
own line. Unfenced JSON appears as text. Use this chart format:
''' + FORMAT + '''
Plot only numbers given by the user, a source or a computation. Label partial coverage and gaps.
Use one representation per result. For computed data,
have the sandbox run save the chart (a file named <name>''' + SUFFIX + ''', same format) or a Matplotlib figure,
so that the numbers are the run's own.
Place a figure or chart file saved by a run where it supports the argument, on its own line, as
![caption](path), copying the path exactly as the run or a worker's answer gave it. A worker's answer may
already place its figures and charts this way: when your reply builds on that answer, keep those lines at the
steps they support, since a computed figure the user asked for belongs in the reply. When a run saved an
interactive chart and a static figure of the same data, place the chart. Show each plot once. Do not also
copy a saved plot into an inline chart block. Use this syntax only for a file a
run returned, never with an empty or invented path: if no file exists, draw the values with a chart block or
say nothing about a figure. Files not placed are shown with the run.
'''


def _length(text):
    """Length as the interface counts it (JavaScript .length, UTF-16 units): 𝔼 or 𝑋 count twice."""
    return len(text.encode('utf-16-le', 'surrogatepass')) // 2


def _text(value, what, required=False):
    if value is None and not required:
        return
    if not isinstance(value, str) or _length(value) > MAX_TEXT or required and not value.strip():
        raise ValueError(f'{what} must be {"nonempty " if required else ""}text of at most {MAX_TEXT} characters')


def _number(value):
    if type(value) is int:
        return -sys.float_info.max <= value <= sys.float_info.max
    return type(value) is float and math.isfinite(value)


def _series(value, kind, where, log):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SERIES:
        raise ValueError(f'{where} needs 1 to {MAX_SERIES} series')
    for index, item in enumerate(value):
        at = f'{where}[{index}]'
        if not isinstance(item, dict):
            raise ValueError(f'{at} must be an object with name, x and y')
        _text(item.get('name'), at + '.name', required=len(value) > 1)
        x, y = item.get('x'), item.get('y')
        if not isinstance(x, list) or not isinstance(y, list) or len(x) != len(y) or not 1 <= len(x) <= MAX_POINTS:
            raise ValueError(f'{at}: x and y must be lists of the same length, of 1 to {MAX_POINTS} values')
        if kind == 'bar':
            if not all(isinstance(v, str) and _length(v) <= MAX_TEXT or _number(v) for v in x):
                raise ValueError(f'{at}: x must hold the category names')
        elif not all(_number(v) for v in x):
            raise ValueError(f'{at}: x must hold finite numbers')
        if not all(v is None or _number(v) for v in y):
            raise ValueError(f'{at}: y must hold finite numbers (null for a gap)')
        if log[1] and any(v is not None and v <= 0 for v in y) or log[0] and any(v <= 0 for v in x):
            raise ValueError(f'{at}: a log scale needs positive values')


def check(spec):
    """Raise ValueError, saying what is wrong, unless ``spec`` is a chart the interface can draw."""
    if not isinstance(spec, dict):
        raise ValueError('A chart is a JSON object')
    kind = spec.get('type')
    if kind not in ('line', 'scatter', 'bar'):
        raise ValueError('type must be "line", "scatter" or "bar"')
    for key in ('title', 'x', 'y', 'unit', 'control'):
        _text(spec.get(key), key)
    for key in ('x_scale', 'y_scale'):
        if spec.get(key) not in (None, 'linear', 'log'):
            raise ValueError(f'{key} must be "linear" or "log"')
    if spec.get('scale') not in (None, 'shared', 'each'):
        raise ValueError('scale must be "shared" or "each"')
    if ('series' in spec) == ('views' in spec):
        raise ValueError('Give either series or views')
    log = kind != 'bar' and spec.get('x_scale') == 'log', spec.get('y_scale') == 'log'
    if 'series' in spec:
        return _series(spec['series'], kind, 'series', log)
    views = spec['views']
    if not isinstance(views, list) or not 1 <= len(views) <= MAX_VIEWS:
        raise ValueError(f'views needs 1 to {MAX_VIEWS} entries')
    for index, view in enumerate(views):
        if not isinstance(view, dict):
            raise ValueError(f'views[{index}] must be an object with name and series')
        _text(view.get('name'), f'views[{index}].name', required=True)
        _series(view.get('series'), kind, f'views[{index}].series', log)


def summary(data):
    """What a saved chart file shows, for the model that wrote it; raises ValueError for an invalid file."""
    try:
        spec = json.loads(data)
    except ValueError:
        raise ValueError('not valid JSON') from None
    check(spec)
    views = spec.get('views') or [{'series': spec['series']}]
    return {'chart': spec['type'], **({'title': spec['title']} if spec.get('title') else {}),
            'series': [item.get('name') or '' for item in views[0]['series']],
            **({'views': [view['name'] for view in views]} if 'views' in spec else {}),
            'points': max(len(item['x']) for view in views for item in view['series'])}
