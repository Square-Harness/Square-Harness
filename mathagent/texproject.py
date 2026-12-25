# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The files a LaTeX document is made of, and the names it defines: its labels and the entries of its bibliography.

Nothing is read here: the caller gives `read(path)`, which returns (path, text), always the same path for the same file,
or raises LookupError when there is no such file and ValueError or OSError when it may not or cannot be read; and
`folder(path)`, the LaTeX and BibTeX files directly in a folder. Paths are relative to the root the caller opens.
Each file is read once, so inclusions in a circle end. A name computed by a macro cannot be followed: it is reported.
"""

from pathlib import PurePosixPath
import re
import unicodedata

from .arxiv_source import _DOCUMENTCLASS, _INCLUDE, _TWO_ARGUMENTS, TEX_SUFFIXES, _member_name, member_path
from .author_names import surname
from .bib_inventory import inventory
from .manuscript import TEX_LABEL, _active_tex
from .typolint import label_kinds

# The comment TeXShop, TeXworks and VS Code read in a chapter.
_ROOT = re.compile(r'^[ \t]*%+[ \t]*![ \t]*TEX[ \t]+root[ \t]*=[ \t]*(.+?)[ \t\r]*$', re.M | re.I)
_BIBLIOGRAPHY = re.compile(r'\\(?:(?:no)?(bibliography)|add(?:bibresource|globalbib|sectionbib)\s*(?:\[[^\[\]]*\])?)\s*\{([^{}]*)\}')
_BIBITEM = re.compile(r'\\bibitem\s*(?:\[[^\[\]]*\])?\s*\{([^{}]+)\}(.*?)(?=\\bibitem\b|\\end\s*\{|\Z)', re.S)
_BEGIN = re.compile(r'\\begin\s*\{document\}')
_THEOREM = re.compile(r'\\newtheorem\*?\{\w+\}(?:\[\w+\])?\{[^}]*\}')
_HEADING = re.compile(r'\\(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|caption)\*?\s*(?:\[[^\[\]]*\])?\s*\{')
_ENVIRONMENT = re.compile(r'\\begin\s*\{[^{}]*\}(?:\s*\[([^\[\]]*)\])?|\\end\s*\{[^{}]*\}')
_ACCENT = re.compile(r'''\\(?:([`'^"~=.])\s*|([uvHckrdb])(?:\s+|(?=\{)))(?:\{\s*(\\?[A-Za-z])\s*\}|(\\?[A-Za-z]))''')
_ACCENTS = dict(zip('`\'^"~=.uvHckrdb', '\u0300\u0301\u0302\u0308\u0303\u0304\u0307\u0306\u030c\u030b\u0327\u0328\u030a\u0323\u0331'))
_STYLE = re.compile(r'\\(?:(?:em|it|bf|sc|rm|tt|sf)(?![A-Za-z])\s*|[A-Za-z]+\s*(?=\{))')
_LETTER = re.compile(r'\\(ss|SS|ae|AE|oe|OE|aa|AA|o|O|l|L|i|j)(?![A-Za-z])\s*')
_LETTERS = {'ss': 'ß', 'SS': 'ẞ', 'ae': 'æ', 'AE': 'Æ', 'oe': 'œ', 'OE': 'Œ', 'aa': 'å', 'AA': 'Å', 'o': 'ø', 'O': 'Ø',
            'l': 'ł', 'L': 'Ł', 'i': 'i', 'j': 'j'}
_EXCERPT = 160  # characters shown beside a label: a line of a list, cut with an ellipsis


def same(one, other):
    """Two paths that some disks take for one: they differ by the case or the Unicode form only."""
    return one == other or unicodedata.normalize('NFC', one).casefold() == unicodedata.normalize('NFC', other).casefold()


def subfile(text):
    """Whether a source starts a `subfiles` document, which is also a part of another one."""
    own = _DOCUMENTCLASS.search(text)
    return bool(own) and own[2].strip() == 'subfiles'


def _excerpt(text):
    return text if len(text) <= _EXCERPT else text[:_EXCERPT] + '…'


def _directory(path):
    parent = str(PurePosixPath(path).parent)
    return '' if parent == '.' else parent


def _reason(exc):
    if isinstance(exc, LookupError):
        return 'No such file'
    return (exc.strerror if isinstance(exc, OSError) else str(exc)) or 'This file could not be read'


def plain(text):
    """A title or a name as it is printed: accents composed, braces gone. Formulas stay as written."""
    if not re.search(r'[\\{}~]', text):
        return unicodedata.normalize('NFC', ' '.join(text.split()))
    parts = re.split(r'(?<!\\)(\$[^$]*\$)', text)
    for i in range(0, len(parts), 2):
        part = _ACCENT.sub(lambda m: (m[3] or m[4])[-1] + _ACCENTS[m[1] or m[2]], parts[i])
        part = _LETTER.sub(lambda m: _LETTERS[m[1]], part)
        part = _STYLE.sub('', part).replace('~', ' ')
        parts[i] = re.sub(r'\\([&%#_$ ])', r'\1', re.sub(r'(?<!\\)[{}]', '', part))
    return unicodedata.normalize('NFC', ' '.join(''.join(parts).split()))


def _authors(field):
    """The family names of a BibTeX list of names."""
    names, depth, start = [], 0, 0
    for token in re.finditer(r'[{}]|\s+and(?=\s)', field):
        if token[0] in '{}':
            depth += 1 if token[0] == '{' else -1
        elif depth <= 0:
            names.append(field[start:token.start()])
            start = token.end()
    names = [name.strip() for name in (*names, field[start:]) if name.strip()]
    return ['et al.' if name == 'others' else plain(name) if re.fullmatch(r'\{[^{}]*\}', name) else surname(plain(name))
            for name in names]


def entries(path, text):
    """The entries of a .bib file. One with an error keeps what could be read of it: BibTeX often accepts it."""
    found = []
    for row in inventory([{'id': path, 'content': text}]):
        if row['key'] and row['kind'] in ('bibtex', 'malformed'):
            fields = row['fields'] or row.get('recovered', {})
            found.append({'key': row['key'], 'title': plain(fields.get('title', '')),
                          'authors': _authors(fields.get('author') or fields.get('editor', '')),
                          'year': plain(fields.get('year') or fields.get('date', '')[:4]), 'file': path,
                          **({'damaged': True} if row['kind'] == 'malformed' else {})})
    return found


def _beside(lines, at, column):
    """What a label at this place names, in a few words: its title, or the text or formula it is in."""
    def words(line):
        line = _ENVIRONMENT.sub(lambda m: (m[1] or '') + ' ', _BIBLIOGRAPHY.sub(' ', _INCLUDE.sub(' ', TEX_LABEL.sub(' ', line))))
        text = plain(_HEADING.sub(' ', line)) if _HEADING.search(line) else ' '.join(line.split())
        return text if re.search(r'\w', text) else ''
    near = lines[at][max(0, column - _EXCERPT):column + _EXCERPT]  # a paragraph can be one long line
    own, opens = words(near), '\\begin' in near
    if own and not opens:
        return own
    around = []
    for step in (-1, 1):
        near = at + step
        while 0 <= near < len(lines) and not lines[near].strip():
            near += step
        around.append((lines[near][-2 * _EXCERPT:] if step < 0 else lines[near][:2 * _EXCERPT]) if 0 <= near < len(lines) else '')
    before, after = around
    if not opens and _HEADING.search(before):
        return words(before)
    after = '' if after.lstrip().startswith('\\end') else words(after)
    return ' · '.join(filter(None, (own, after))) or ('' if opens else words(before))


class Project:
    """What `read` and `folder` give, each file read once."""

    def __init__(self, read, folder):
        self._read, self._folder = read, folder
        self._paths, self._texts, self._clean, self._trees = {}, {}, {}, {}
        self.why = {}

    def open(self, path):
        """The path of the file, or None when it cannot be read (`why` then says why)."""
        if path not in self._paths:
            try:
                self._paths[path], text = self._read(path)
                self._texts[self._paths[path]] = text
            except (LookupError, ValueError, OSError) as exc:
                self._paths[path], self.why[path] = None, _reason(exc)
        return self._paths[path]

    __contains__ = open

    def active(self, path):
        """The text without its comments, verbatim and definitions, lines in place."""
        if path not in self._clean:
            self._clean[path] = '\n'.join(_active_tex(self._texts[path].split('\n')))
        return self._clean[path]

    def _missing(self, name, directory, file, tried=()):
        why = next((self.why[path] for path in tried if self.why.get(path, 'No such file') != 'No such file'), 'No such file')
        if member_path(directory, name) is None:
            why = 'its name is computed by a macro' if '\\' in name else 'it is outside the folder Square opens'
        return {'name': name, 'why': why, 'file': file}

    def _read_by_latex(self, path, head):
        """The active text of `path`; of `head`, only what comes before its \\begin{document}."""
        text = self.active(path)
        return text[:_BEGIN.search(text + '\\begin{document}').start()] if path == head else text

    def files_of(self, main, base=None, head=None):
        """`main` and the files it includes, in reading order, and the inclusions not followed. LaTeX looks for them from
        `base`, the folder of the document that is compiled. `head`: a file whose preamble alone is read."""
        top = _directory(main) if base is None else base
        if (main, top, head) in self._trees:
            return self._trees[main, top, head]
        files, missing, pending = {}, [], [(main, top)]
        while pending:
            path, base = pending.pop()
            if path in files:
                continue
            files[path] = True
            directory, found = _directory(path), []
            for match in _INCLUDE.finditer(self._read_by_latex(path, head)):
                command, name = match[1], match[2] if match[2] is not None else match[4] or ''
                searches, inner = [directory, base] if command == 'subfile' else [base, directory], base
                if command in _TWO_ARGUMENTS:
                    inner = member_path(directory if command.startswith('sub') else top, (name.strip() or '.') + '/.')
                    name, searches = match[3] or '', [inner]
                if not name.strip():
                    continue
                target = next((t for t in (_member_name(d, name, self, {}) for d in searches if d is not None) if t), None)
                if target:
                    found.append((self.open(target), inner))
                else:
                    tried = [p + end for d in searches if d is not None and (p := member_path(d, name)) for end in ('', '.tex')]
                    missing.append(self._missing(name.strip(), searches[0] or '', path, tried))
            pending.extend(reversed(found))
        self._trees[main, top, head] = list(files), missing
        return self._trees[main, top, head]

    def start(self, path):
        """Read the file asked about, and give its path. Raises as `read` does."""
        path, self._texts[path] = self._read(path)
        self._paths[path] = path
        return path

    def kind(self, path):
        """The class of the document this file starts, '' when it starts none."""
        own = _DOCUMENTCLASS.search(self.active(path))
        return own[2].strip() if own else ''

    def named(self, path):
        """(the document this file says it is a part of, or None; what it names that is not there)."""
        missing, directory = [], _directory(path)
        root, own = _ROOT.search(self._texts[path]), _DOCUMENTCLASS.search(self.active(path))
        kind = own[2].strip() if own else ''
        for name in filter(None, (root and root[1], kind == 'subfiles' and own[1])):
            place = member_path(directory, name)
            tried = [place, place + '.tex'] if place else []
            main = next((self.open(p) for p in tried if PurePosixPath(p).suffix.lower() in TEX_SUFFIXES and self.open(p)), None)
            if main:
                return main, missing
            missing.append(self._missing(name, directory, path, tried))
        return None, missing

    def mains_of(self, path):
        """The documents this file is a part of: the one it names (`% !TEX root`, `subfiles`), itself when it starts one,
        or those that include it, in its folder or in the nearest folder around it that has any. Several are all given."""
        main, missing = self.named(path)
        if main:
            return [main], missing
        kind, directory = self.kind(path), _directory(path)
        if kind and kind not in ('subfiles', 'standalone'):
            return [path], missing
        while True:
            found = []
            for other in self._folder(directory):
                if PurePosixPath(other).suffix.lower() in TEX_SUFFIXES and (other := self.open(other)) and other != path \
                        and '\\documentclass' in self._texts[other] and _DOCUMENTCLASS.search(self.active(other)) \
                        and path in self.files_of(other)[0]:
                    found.append(other)
            if found or not directory:
                return found, missing
            directory = _directory(directory)

    def _bibliographies(self, files, base, head=None):
        """The .bib files these files name (in `head`, before its \\begin{document})."""
        found, missing = [], []
        for file in files:
            for match in _BIBLIOGRAPHY.finditer(self._read_by_latex(file, head)):
                for name in filter(None, (name.strip() for name in match[2].split(','))) if match[1] else [match[2].strip()]:
                    full = name if name.lower().endswith('.bib') or not match[1] else name + '.bib'
                    tried = [p for p in (member_path(d, full) for d in dict.fromkeys((base, _directory(file)))) if p]
                    bib = full.lower().endswith('.bib') and next((self.open(p) for p in tried if self.open(p)), None)
                    if bib:
                        found.append(bib)
                    else:
                        lost = self._missing(full, base, file, tried)
                        missing.append(lost if full.lower().endswith('.bib') or not tried else {**lost, 'why': 'only .bib files are read here'})
        return found, missing

    def document(self, path):
        """The files that LaTeX and BibTeX read when `path` itself is compiled: its own, and for a `subfiles` chapter the
        preamble of the document it names, never the other chapters. A name computed by a macro is not among them."""
        own, head = _DOCUMENTCLASS.search(self.active(path)), None
        if own and own[2].strip() == 'subfiles' and (mains := self.mains_of(path)[0]) and mains[0] != path:
            head = mains[0]
        files = {}
        for main in filter(None, (path, head)):
            tree = self.files_of(main, head=head)[0]
            files.update(dict.fromkeys([*tree, *self._bibliographies(tree, _directory(main), head)[0]]))
        return list(files)

    def names(self, path):
        """What \\ref and \\cite can name in the file `path`: the labels and the bibliography of its document (of each, when
        it is part of several), and what could not be read; `document`, the files read when this one is
        compiled. Raises as `read` does when `path` itself cannot be read."""
        path = self.start(path)
        mains, missing = self.mains_of(path)
        files, bibs, lost = {}, {}, []
        for main in (*mains, path):
            if main in files:
                continue
            base = _directory(mains[0] if mains else main) if main == path else _directory(main)
            tree, unread = self.files_of(main, base)
            named, absent = self._bibliographies(tree, base)
            files.update(dict.fromkeys(tree))
            bibs.update(dict.fromkeys(named))
            missing.extend(unread)
            lost.extend(absent)
        citations = [{'key': m[1].strip(), 'title': _excerpt(plain(m[2].replace('\\newblock', ' '))), 'authors': [],
                      'year': '', 'file': file} for file in files for m in _BIBITEM.finditer(self.active(file))]
        declared = bool(bibs or citations or lost)
        directory = _directory(mains[0] if mains else path)
        while not declared and not bibs:  # none is named (yet): those beside the document
            bibs = dict.fromkeys(filter(None, map(self.open, (p for p in self._folder(directory) if p.lower().endswith('.bib')))))
            if not directory:
                break
            directory = _directory(directory)
        for bib in bibs:
            citations.extend(entries(bib, self._texts[bib]))
        theorems = '\n'.join(m[0] for file in files for m in _THEOREM.finditer(self.active(file)))
        labels = []
        for file in files:
            text = self.active(file)
            lines, kinds, line, at = text.split('\n'), label_kinds(text, theorems), 0, 0  # `at`: where `line` starts
            for m in TEX_LABEL.finditer(text):
                while (end := at + len(lines[line])) < m.start():
                    line, at = line + 1, end + 1
                labels.append({'name': m[1].strip(), 'kind': kinds.get(m[1].strip()) or '', 'file': file, 'line': line + 1,
                               'text': _excerpt(_beside(lines, line, m.start() - at))})
        return {'mains': mains, 'document': self.document(path), 'citations': citations, 'labels': labels,
                'bibliography': 'document' if declared else 'folder',
                'missing': [dict(item, kind=kind) for kind, items in (('tex', missing), ('bib', lost)) for item in items]}


def names(path, read, folder):
    return Project(read, folder).names(path)
