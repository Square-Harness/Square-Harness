# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A map of a manuscript: sections, numbered statements, their proofs and what each proof uses.

Pure and deterministic: no model call, no network. The review workflows use it so
that each model call receives one proof with exactly what it needs (the statements
it refers to and the equations it cites), instead of reading the paper blindly.
Line numbers are 1-based and inclusive, as in manuscript locators [M1:L4-L9].
It reads TeX sources and plain text (Markdown, or the text extracted from a PDF);
the text heuristics can miss structure, and the map then says so in `warnings`.
"""
import re
import unicodedata
from collections import Counter

from .texcheck import literal_spans, mask_definitions, mask_tex

KNOWN = ('theorem', 'lemma', 'proposition', 'corollary', 'definition', 'assumption', 'hypothesis',
         'remark', 'claim', 'conjecture', 'example', 'notation', 'condition', 'problem', 'question')
PROVABLE = ('theorem', 'lemma', 'proposition', 'corollary', 'claim')
# Environment names used without \newtheorem in many papers and notes.
DEFAULT_ENVS = {name: name for name in KNOWN}
DEFAULT_ENVS.update({'thm': 'theorem', 'lem': 'lemma', 'prop': 'proposition', 'cor': 'corollary',
                     'defn': 'definition', 'defi': 'definition', 'dfn': 'definition', 'rem': 'remark',
                     'rmk': 'remark', 'ass': 'assumption', 'hyp': 'hypothesis', 'conj': 'conjecture',
                     'ex': 'example', 'exa': 'example', 'clm': 'claim'})
LOCAL_TYPES = {'theoreme': 'theorem', 'satz': 'theorem', 'lemme': 'lemma', 'lem': 'lemma',
               'corollaire': 'corollary', 'definition': 'definition', 'proposition': 'proposition'}


def _kind(name, fallback=''):
    words = re.findall(r'[a-z]+', unicodedata.normalize('NFKD', name.lower()).encode('ascii', 'ignore').decode())
    return next((LOCAL_TYPES.get(w, w) for w in words if w in KNOWN or w in LOCAL_TYPES),
                DEFAULT_ENVS.get(fallback, fallback or name.lower()))


TYPE_WORDS = '|'.join(name.capitalize() for name in KNOWN) + '|Théorème|Theoreme|Lemme|Corollaire|Définition|Satz'
NUMBER = r'(?:[A-Z]\.\d+(?:\.\d+)*|\d+(?:\.\d+)*|[A-Z])(?![A-Za-z0-9_])'
TEXT_STATEMENT = re.compile(r'^\s*(?:#{1,6}\s*)?[*_]{0,2}\s*(' + TYPE_WORDS + r')(?:\s+(' + NUMBER + r'))?'
                            r'(?:[*_]{0,2}\s*(\([^()]{0,90}(?:\([^()]*\)[^()]{0,40})?\))[*_]{0,2}\s*[.:]?|\.|:|[*_]{2}|\s*$)[*_]{0,2}(?=\s|$)', re.I)
PROOF_WORD = r'(?:proof|preuve|démonstration|demonstration)'
TEXT_PROOF = re.compile(r'^\s*(?:#{1,6}\s*)?[*_]{0,2}\s*(?:(?:proposed|attempted)\s+)?' + PROOF_WORD + r'\b[*_]{0,2}\s*(?=[.:(]|of\b|that\b|for\b|sketch\b|$)(.{0,160})', re.I)
INLINE_PROOF = re.compile(r'(?<!\w)[*_]{0,2}' + PROOF_WORD + r'\b[*_]{0,2}\s*[.:](?=\s*\S)', re.I)
# Numbered headings in extracted text. Question lists are disambiguated in _parse_text.
TEXT_SECTION = re.compile(r'^\s*(\d+|[A-Z](?=\.))\.?\s+([A-Z][^.]{1,89}[^.\s])\s*$')
SECTION_KEY = re.compile(r'(?:\b(?:section|chapter)\s+|§\s*)((?:\d+|[IVXLCDM]+|[A-Z])(?:\.\d+)*)\b', re.I)
NAMED_SECTION = re.compile(SECTION_KEY.pattern + r'(?:\s*[.:\-–—]\s*.*)?$', re.I)
TEXT_SUBSECTION = re.compile(r'^\s*((?:\d+|[A-Z])(?:\.\d+)+)\.?\s+([A-Z][^.]{1,90})(?:\.(?:\s|$)|$)')
MD_HEADING = re.compile(r'^\s*(#{1,6})\s+(.*\S)')
# "Appendix A. Proofs." or "Appendix B: Title" (a title is required, so that a sentence ending
# "... in Appendix B." on its own line is not a heading), or "APPENDIX A" with an optional title.
TEXT_APPENDIX = re.compile(r'^\s*(?:Appendix\s+([A-Z])\s*[.:]\s+([A-Z(].{0,90})|APPENDIX\s+([A-Z])\.?(?:\s*[.:]?\s+(\S.{0,90}))?)\s*$')
END_MARK = re.compile(r'(?:[□∎■]|\\(?:blacksquare|square|Box)\b\s*\$*|\bQ\.?E\.?D\b\.?)\s*[*_]*\s*$|\\qed\b')
TEXT_REF = re.compile(r'\b(' + TYPE_WORDS + r')s?\s+(' + NUMBER + r'(?:\s*(?:,|and|&|or)\s*' + NUMBER + r')*)', re.I)
TEXT_CITE = re.compile(r'\[(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)(?:\s*,\s*([^\[\]]{1,80}?))?\]')
TEXT_EQUATION = re.compile(r'\((\d+\.\d+|[A-Z]\.\d+)\)')
PLACE = re.compile(r'\b(?:Theorem|Thm|Lemma|Proposition|Prop|Corollary|Cor|Section|Sec|Chapter|Ch|Definition|'
                   r'Remark|Example|Equation|Eq|Appendix|Formula|Page|p|pp)\b\.?', re.I)

TEX_NEWTHEOREM = re.compile(r'\\newtheorem(\*?)\s*\{([^}]+)\}\s*(?:\[([^\]]+)\])?\s*\{([^}]+)\}\s*(?:\[([^\]]+)\])?')
TEX_DECLARE = re.compile(r'\\declaretheorem\s*(?:\[([^\]]*)\])?\s*\{([^}]+)\}')
TEX_ENV = re.compile(r'\\(begin|end)\{([A-Za-z*]+)\}')
RESTATABLE = re.compile(r'\s*(?:\[([^\]]*)\]\s*)?\{([^{}]+)\}\s*\{([A-Za-z@]+)\}')
TEX_SECTION = re.compile(r'\\(section|subsection|subsubsection)(\*?)\s*(?:\[[^\]]*\])?\s*\{')
TEX_LABEL = re.compile(r'\\label\s*(?:\[[^\]\n]*\]\s*)?\{([^{}]+)\}')
STATEMENT_TOKEN = re.compile(r'\\(begin|end)\{([^{}\n]+)\}|' + TEX_LABEL.pattern)
TEX_REF = re.compile(r'\\(?:[cC]ref|ref|autoref|eqref|namecref|vref|Cpageref|pageref)\*?\{([^}]+)\}')
TEX_CITE = re.compile(r'\\(?:cite|citep|citet|citealp|parencite|textcite|autocite)\*?\s*(?:\[([^\]]*)\])?\s*(?:\[([^\]]*)\])?\s*\{([^}]+)\}')
TEX_BIBITEM = re.compile(r'\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}')
EQUATION_ENVS = ('equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
                 'eqnarray', 'eqnarray*', 'flalign', 'flalign*')


def _strip_comment(line):
    """Keep escaped percent signs and percent signs inside inline literals."""
    for match in literal_spans(line):
        if match[0].startswith('%'):
            return line[:match.start()]
    return line


def _braced(text, start):
    """Text of the brace group opening at or after `start` (best effort, single line)."""
    begin = text.find('{', start)
    if begin < 0:
        return ''
    depth = 0
    for index in range(begin, len(text)):
        if text[index] == '{':
            depth += 1
        elif text[index] == '}':
            depth -= 1
            if depth == 0:
                return text[begin + 1:index]
    return text[begin + 1:]


def detect_format(path, lines):
    head = '\n'.join(lines[:400])
    if str(path).lower().endswith(('.tex', '.ltx', '.latex')) or re.search(r'\\begin\{(?:document|theorem|lemma|proof)\}|\\section\{', head):
        return 'tex'
    if str(path).lower().endswith('.md'):
        return 'markdown'
    return 'text'


def _unit(kind, name, number, label, title, line, section, appendix):
    return {'id': '', 'type': kind, 'name': name, 'number': number, 'label': label, 'title': title,
            'number_source': 'text' if number else '',
            'statement': [line, line], 'proofs': [], 'refs': [], 'statement_refs': [], 'cites': [],
            'equations': [], 'section': section, 'appendix': appendix, 'main': False}


def _number_index(units):
    """Only printed numbers identify a result. Numbering can restart in a later section."""
    index = {}
    for unit in units:
        if unit['number'] and unit.get('number_source') != 'inferred':
            index.setdefault((unit['type'], unit['number']), []).append(unit)
    return index


def _numbered(index, kind, number, section=None, explicit=None):
    matches = index.get((kind, number), [])
    if explicit or (len(matches) > 1 and section is not None):
        matches = [u for u in matches if u['section'] == (explicit or section)]
    return matches[0] if len(matches) == 1 else None


def _reference_section(text, end):
    # A section cited later in the proof is not a qualifier of its heading.
    stop = re.compile(r'[;:\n]|\.(?!\d)').search(text, end)
    key = SECTION_KEY.search(text, end, stop.start() if stop else len(text))
    return key[1] if key else None


def _number_refs(text, index, section=None):
    for ref in TEXT_REF.finditer(text):
        kind = _kind(ref[1])
        for number in re.findall(NUMBER, ref[2]):
            # Only consult a nearby section when a printed number recurs.
            explicit = _reference_section(text, ref.end()) if len(index.get((kind, number), [])) > 1 else None
            unit = _numbered(index, kind, number, section, explicit)
            if unit is not None:
                yield unit


def _finish(result):
    units = result['units']
    for matches in _number_index(units).values():
        if len(matches) > 1:
            for u in matches:
                place = f"section {u['section']}, " if u['section'] else ''
                u['name'] += f" ({place}line {u['statement'][0]})"
    for index, unit in enumerate(units, 1):
        unit['id'] = f'U{index}'
    result['units'] = units
    _mark_main(result)
    return result


def _mark_main(result):
    units = result['units']
    for unit in units:
        unit['main'] = False
    flagged = [u for u in units if re.search(r'\bmain\b', (u['label'] + ' ' + u['title']).lower())]
    theorems = [u for u in units if u['type'] == 'theorem']
    first = result['sections'][0]['number'] if result['sections'] else None
    intro = [u for u in theorems if first is not None and u['section'] == first]
    if flagged:
        chosen = flagged
    elif intro:
        chosen = intro
    elif theorems:
        chosen = theorems if len(theorems) <= 4 else theorems[:3]
    else:
        provable = [u for u in units if u['type'] in PROVABLE]
        chosen = provable if len(provable) <= 2 else sorted(provable, key=proof_length, reverse=True)[:2]
    for unit in chosen:
        unit['main'] = True


def proof_length(unit):
    return sum(b - a + 1 for a, b in unit['proofs'])


# -- TeX ------------------------------------------------------------------------------

def _tex_theorems(clean):
    """Environment name → (type, shared counter, within, numbered) from the preamble."""
    envs = {}
    text = '\n'.join(clean)
    for star, env, shared, name, within in TEX_NEWTHEOREM.findall(text):
        kind = _kind(name, env)
        envs[env.strip()] = {'type': kind, 'name': name.strip(), 'counter': (shared or env).strip(),
                             'within': (within or '').strip(), 'numbered': not star}
    for options, env in TEX_DECLARE.findall(text):
        opts = dict(re.findall(r'(\w+)\s*=\s*([^,]+)', options or ''))
        name = opts.get('name', env).strip()
        kind = _kind(name, env)
        counter = (opts.get('sibling') or opts.get('numberlike') or env).strip()
        envs[env.strip()] = {'type': kind, 'name': name, 'counter': counter,
                             'within': (opts.get('numberwithin') or opts.get('parent') or '').strip(),
                             'numbered': opts.get('numbered', 'yes').strip() != 'no'}
    for env, within in re.findall(r'\\(?:numberwithin|counterwithin)\s*\{([^}]+)\}\s*\{([^}]+)\}', text):
        if env in envs:
            envs[env]['within'] = within.strip()
    for env, kind in DEFAULT_ENVS.items():
        envs.setdefault(env, {'type': kind, 'name': kind.capitalize(), 'counter': env, 'within': '',
                              'numbered': None})  # no declaration, unlike an explicitly unnumbered theorem
    return envs


def _active_tex(lines, *, keep_definitions=False):
    """Mask comments, code and inactive TeX without moving source lines or columns."""
    if not lines:
        return []
    masked = mask_tex('\n'.join(lines), lambda m: re.sub(r'[^\n]', ' ', m[0]))
    # A replacement text can contain document or conditional delimiters. Even readers
    # that need the definitions themselves must not interpret those delimiters here.
    commands = mask_definitions(masked).split('\n')
    content = masked.split('\n') if keep_definitions else commands
    clean, false_depth, comment, ended = [], 0, False, False
    token = re.compile(r'\\(?:\\|if[a-zA-Z]*\b|else\b|fi\b|begin\{comment\}|end\{comment\}|end\{document\})')
    for line, scan in zip(content, commands):
        if ended:
            clean.append(' ' * len(line))
            continue
        kept, start = [], 0
        for match in token.finditer(scan):
            hidden = false_depth or comment
            kept.append(' ' * (match.start() - start) if hidden else line[start:match.start()])
            start = match.end()
            text = match.group()
            if text == r'\begin{comment}':
                comment = True
            elif text == r'\end{comment}':
                comment = False
            elif not comment:
                if text == r'\iffalse' or (false_depth and text.startswith(r'\if')):
                    false_depth += 1
                elif text == r'\fi' and false_depth:
                    false_depth -= 1
                elif text == r'\else' and false_depth == 1:
                    false_depth = 0
                elif text == r'\end{document}' and not hidden:
                    kept.append(text)
                    ended = True
                    break
            kept.append(' ' * len(text) if hidden or false_depth or comment else text)
        kept.append(' ' * (len(line) - start) if ended or false_depth or comment else line[start:])
        clean.append(''.join(kept))
    return clean


def _aux_numbers(aux):
    """Only unambiguous, plain label numbers, never arbitrary TeX from an auxiliary file."""
    numbers = {}
    for line in aux.splitlines():
        match = re.match(r'\s*\\newlabel\{([^{}]+)\}(.*)', _strip_comment(line))
        if match:
            label, entry = match.groups()
            plain = re.fullmatch(r'\{\{([^{}]*)\}\{[^{}]*\}.*\}\s*', entry)
            value = plain[1] if plain else ''
            if label in numbers or not re.fullmatch(r'(?:[A-Za-z]?\d+[A-Za-z]?|[A-Za-z]|[IVXLCDMivxlcdm]+)(?:[.-]\d+)*', value):
                numbers[label] = ''
            else:
                numbers[label] = value
    return numbers


def _statement_label(text):
    """Find a label of the statement itself, including after a nested display or list."""
    nested = []
    for action, env, label in STATEMENT_TOKEN.findall(text):
        if action == 'begin':
            nested.append(env)
        elif action == 'end':
            if nested and nested[-1] == env:
                nested.pop()
        elif not nested:
            return label
    return ''


def _parse_tex(lines, preamble='', aux=''):
    clean = _active_tex(lines)
    # Theorem declarations may sit in a package of the paper's own (\usepackage{preamble}): read them too.
    envs = _tex_theorems(clean + _active_tex(preamble.splitlines()))
    result = {'format': 'tex', 'lines': len(lines), 'sections': [], 'units': [], 'bibliography': {},
              'abstract': None, 'labels': {}, 'equations': {}, 'warnings': []}
    numbers = _aux_numbers(aux)
    labels = Counter(label for line in clean for label in TEX_LABEL.findall(line))
    restatements, restated = {}, None
    counters, section, appendix = {}, None, False
    section_numbers = {'section': 0, 'subsection': 0, 'subsubsection': 0}
    appendix_context = []
    units, open_unit, open_proofs = [], None, []
    equation_start, abstract_start, bib_key, bib_start = None, None, None, None
    body_started = not any('\\begin{document}' in line for line in clean)

    def close_statement(unit, end):
        unit['statement'][1] = end
        text = '\n'.join(clean[unit['statement'][0] - 1:end])[unit.pop('_start'):]
        text = text.partition('\\end{' + unit.pop('_env') + '}')[0]
        label = _statement_label(text)
        if label and labels[label] == 1:
            unit['label'] = label
        unit['statement_refs'] = [lab.strip() for group in TEX_REF.findall(text) for lab in group.split(',')]
        kind = unit['type'].capitalize()
        label = unit['label']
        printed = numbers.get(label) if unit.pop('_numbered') is not False else None
        if printed:
            unit.update(number=printed, number_source='aux', name=f'{kind} {printed}')
        else:
            unit['number_source'] = 'inferred' if unit['number'] else ''
            unit['name'] = f'{kind} ({label})' if label else f'{kind} at line {unit["statement"][0]}'
        units.append(unit)

    def close_proof(end):
        first, owner = open_proofs.pop()
        if owner is None:
            return  # A local step without a separate statement stays in its enclosing proof.
        owner['proofs'].append([first, end])
        for n in range(first, end + 1):
            for group in TEX_REF.findall(clean[n - 1]):
                owner['refs'] += [g.strip() for g in group.split(',')]
            for note, note2, keys in TEX_CITE.findall(clean[n - 1]):
                for key in keys.split(','):
                    owner['cites'].append({'key': key.strip(), 'note': (note2 or note).strip(), 'line': n})

    for number, line in enumerate(clean, 1):
        if not body_started:
            before, command, body = line.partition('\\begin{document}')
            if not command:
                continue
            body_started = True
            line = ' ' * (len(before) + len(command)) + body
        for marker in re.findall(r'\\(?:appendix(?![A-Za-z@])|(?:begin|end)\{appendices\})', line):
            if marker == r'\end{appendices}':
                if appendix_context:
                    section_numbers, section, appendix = appendix_context.pop()
            else:
                if marker == r'\begin{appendices}':
                    appendix_context.append((section_numbers, section, appendix))
                appendix = True
                section_numbers = dict.fromkeys(section_numbers, 0)
        for match in TEX_SECTION.finditer(line):
            if open_proofs:
                continue
            title, level = _braced(line, match.end() - 1), match.group(1)
            levels = list(section_numbers)
            if not match.group(2):
                section_numbers[level] += 1
                for child in levels[levels.index(level) + 1:]:
                    section_numbers[child] = 0
                for value in counters.values():
                    if value.get('within') in levels[levels.index(level):]:
                        value['n'] = 0
            if level == 'section':
                section = (chr(64 + section_numbers['section']) if appendix else str(section_numbers['section'])) if not match.group(2) else title
                result['sections'].append({'number': section, 'title': title, 'line': number, 'appendix': appendix})
        for label in TEX_LABEL.findall(line):
            result['labels'][label] = number
        if restatements and open_unit is None and not open_proofs:
            for command in re.findall(r'\\([A-Za-z@]+)', line):
                if command in restatements:
                    restated = restatements[command]
        # A statement can close on the line where its proof begins.
        for token in TEX_ENV.finditer(line):
            action, env = token.groups()
            if action == 'end':
                if open_unit is not None and env == open_unit['_env']:
                    close_statement(open_unit, number)
                    open_unit = None
                elif env == 'proof' and open_proofs:
                    close_proof(number)
                elif env == 'abstract' and abstract_start:
                    result['abstract'] = [abstract_start, number]
                elif env in EQUATION_ENVS and equation_start:
                    first, offset = equation_start
                    body = '\n'.join([*clean[first - 1:number - 1], line[:token.start()]])[offset:]
                    for label in TEX_LABEL.findall(body):
                        result['equations'][label] = [first, number]
                    equation_start = None
                continue
            tail = line[token.end():]
            if env == 'abstract':
                abstract_start = number
            elif env in EQUATION_ENVS:
                equation_start = (number, token.end())
            elif env == 'proof' and open_unit is None:
                # The optional proof heading may begin on the next line.
                heading = tail.lstrip() or next((clean[i].lstrip() for i in range(number, len(clean)) if clean[i].strip()), '')
                option = heading[1:].partition(']')[0] if heading.startswith('[') else ''
                named = [lab.strip() for group in TEX_REF.findall(option) for lab in group.split(',')]
                if named:
                    owner = next((u for u in units if u['label'] == named[0]), None) if len(named) == 1 else None
                elif option:
                    _mark_main({'units': units, 'sections': result['sections']})
                    owner = resolve({'units': units}, option)
                    if owner is None and re.search(r'\bmain\b', option, re.I):
                        mains = [u for u in units if u['main']]
                        owner = mains[0] if len(mains) == 1 else None
                else:
                    owner = restated or _pending_owner(units)
                    if not restated and result['sections'] and owner and owner['statement'][0] < result['sections'][-1]['line']:
                        title = result['sections'][-1]['title']
                        named_section = re.search(r'\bproofs?\s+of\s+(.+)$', title, re.I)
                        if named_section:
                            matches = _owners_named(units, named_section[1])
                            owner = matches[0] if len(matches) == 1 else None
                restated = None
                if open_proofs and (not owner or any(owner is parent for _, parent in open_proofs)
                                    or (not option and owner['statement'][0] < open_proofs[-1][0])):
                    open_proofs.append((number, None))
                    continue
                if owner is None and option:
                    result['warnings'].append(f'Line {number}: named proof {option!r} has no unambiguous statement in the map.')
                if owner is None:
                    owner = _unit('proof', f'Proof at line {number}', '', '', option.strip(), number, section, appendix)
                    owner['statement'] = None
                    units.append(owner)
                open_proofs.append((number, owner))
            elif open_unit is None and (env in envs or env in ('restatable', 'restatable*')):
                restated = None
                title = tail[tail.find('[') + 1:tail.find(']')] if tail.lstrip().startswith('[') else ''
                command = None
                name = env
                if env in ('restatable', 'restatable*'):
                    wrapper = RESTATABLE.match(tail) or RESTATABLE.match('\n'.join([tail, *clean[number:]]))
                    if wrapper:
                        title, name, command = wrapper.groups('')
                        name = name.strip()
                    if name not in envs:
                        result['warnings'].append(f'Line {number}: the restated environment could not be identified.')
                spec = envs.get(name, {'type': 'statement', 'numbered': None})
                shown = ''
                if spec['numbered'] and spec['counter'] in envs:
                    counter = counters.setdefault(spec['counter'], {'n': 0, 'within': envs[spec['counter']]['within']})
                    counter['n'] += 1
                    within = counter['within'] or spec['within']
                    if within in section_numbers:
                        levels = list(section_numbers)
                        prefix = [str(section_numbers[level]) for level in levels[:levels.index(within) + 1]]
                        if appendix and section_numbers['section']:
                            prefix[0] = chr(64 + section_numbers['section'])
                        shown = '.'.join(prefix + [str(counter['n'])])
                    else:
                        shown = str(counter['n'])
                        if within:
                            result['warnings'].append(f'Unsupported theorem counter parent {within!r}; use labels rather than inferred numbers.')
                open_unit = _unit(spec['type'], '', shown, '', title.strip(), number, section, appendix)
                if section and section_numbers['subsection']:
                    parts = [section, str(section_numbers['subsection'])]
                    if section_numbers['subsubsection']:
                        parts.append(str(section_numbers['subsubsection']))
                    open_unit['section_path'] = '.'.join(parts)
                open_unit.update(_env=env, _numbered=spec['numbered'], _start=token.end())
                if command:
                    restatements[command] = open_unit
        match = TEX_BIBITEM.search(line)
        if match or '\\end{thebibliography}' in line:
            if bib_key:
                result['bibliography'][bib_key] = ' '.join(l.strip() for l in clean[bib_start - 1:number - (0 if not match else 1)])
            bib_key, bib_start = (match.group(1).strip(), number) if match else (None, None)
    while open_proofs:
        result['warnings'].append(f'A proof starting at line {open_proofs[-1][0]} is not closed.')
        close_proof(len(lines))
    if open_unit is not None:
        result['warnings'].append(f'A statement starting at line {open_unit["statement"][0]} is not closed.')
    if any(re.search(r'\\begin\{pf\}|\\(?:textbf|emph)\{Proof[.:]', line, re.I) for line in clean):
        result['warnings'].append('Proofs outside the proof environment were detected; their ownership is not mapped. Inspect those passages separately.')
    if any(n > 1 for n in labels.values()):
        result['warnings'].append('Repeated TeX labels cannot identify a unique statement.')
    sources = {u['number_source'] for u in units if u['number']}
    if sources:
        result['numbers_from'] = next(iter(sources)) if len(sources) == 1 else 'mixed'
    if 'inferred' in sources or any(u['statement'] and not u['number'] for u in units):
        result['warnings'].append('The numbers of the statements were counted from the source, without the .aux file of a compilation, so some can differ from the printed ones. Identify those statements by label or source line.')
    _section_proofs(result, units, clean)
    by_label = {u['label']: u for u in units if u['label']}
    for unit in units:
        unit['equations'] = [result['equations'][r] for r in dict.fromkeys(unit['refs']) if r in result['equations']]
        unit['refs'] = list(dict.fromkeys(by_label[r]['label'] for r in unit['refs'] if r in by_label and by_label[r] is not unit))
        unit['statement_refs'] = list(dict.fromkeys(by_label[r]['label'] for r in unit['statement_refs'] if r in by_label and by_label[r] is not unit))
    result['units'] = units
    _finish(result)
    ids = {u['label']: u['id'] for u in units if u['label']}
    for unit in units:
        unit['refs'] = [ids[r] for r in unit['refs']]
        unit['statement_refs'] = [ids[r] for r in unit['statement_refs']]
    return result


# "In this section we prove Theorem 1.1", "This section is devoted to the proof of Theorem 2", "we conclude the
# proof of Proposition 2.1": the opening lines of a section that proves a result stated elsewhere.
SECTION_PROVES = re.compile(r'\b(?:(?:we|will)\s+(?:now\s+)?(?:prove|establish|conclude\s+the\s+proofs?\s+of|complete\s+the\s+proofs?\s+of|'
                            r'give\s+the\s+proofs?\s+of)|(?:devoted|dedicated)\s+to\s+(?:the\s+)?proofs?\s+of|'
                            r'contains?\s+the\s+proofs?\s+of|is\s+the\s+proof\s+of)\s+(.{0,160})', re.I)


def _owners_named(units, text):
    """The results a heading or sentence names: by \\ref labels, by "Theorem 1.1" / "Theorems 2 and 3", or "the main
    theorem" when exactly one result is main."""
    labels = [lab.strip() for group in TEX_REF.findall(text) for lab in group.split(',')]
    if labels:
        return [u for u in units if u['label'] and u['label'] in labels]
    owners = []
    for owner in _number_refs(text, _number_index(units)):
        if owner not in owners:
            owners.append(owner)
    if not owners and re.search(r'\bmain\s+(?:theorem|result)s?\b', text, re.I):
        mains = [u for u in units if u['main']]
        owners = mains if len(mains) == 1 else []
    return owners


def nested_spans(units, owner, a, b):
    """Line ranges of [a, b] that hold another result's statement or proof (those are checked on their own)."""
    taken = set()
    for unit in units:
        if unit is owner:
            continue
        for x, y in ([unit['statement']] if unit.get('statement') else []) + list(unit.get('proofs') or []):
            if y >= a and x <= b and not (x <= a and b <= y):
                taken.update(range(max(a, x), min(b, y) + 1))
    spans = []
    for n in sorted(taken):
        if spans and n == spans[-1][1] + 1:
            spans[-1][1] = n
        else:
            spans.append([n, n])
    return spans


def _section_proofs(result, units, clean, inside=False):
    """A section titled "Proof of Theorem 1.1", "Existence: proof of Theorem 1" (or with \\ref{...}), or whose
    opening lines say "In this section we prove Theorem 1.1", is the proof of a result stated without one: it runs
    to the next section. Papers often prove their main theorems this way. Statements and proofs nested in that
    section are checked on their own; the result's proof is the argument around them."""
    sections = result['sections']
    _mark_main({'units': units, 'sections': sections})
    for index, sec in enumerate(sections):
        end = sections[index + 1]['line'] - 1 if index + 1 < len(sections) else len(clean)
        for n in range(sec['line'] + 1, end + 1):
            if re.search(r'\\begin\{thebibliography\}|\\bibliography\{|\\printbibliography', clean[n - 1]) or \
                    re.match(r'^\s*(?:#{1,6}\s*)?(?:\d+\.\s+)?(references|bibliography)\s*$', clean[n - 1], re.I):
                end = n - 1
                break
        while end > sec['line'] and not clean[end - 1].strip():
            end -= 1
        if end <= sec['line']:
            continue
        match = re.search(r'\bproofs?\s+of\s+(.+)$', sec['title'], re.I)
        owners = _owners_named(units, match.group(1)) if match else []
        if not owners:
            opening = ' '.join(line.strip() for line in clean[sec['line']:min(end, sec['line'] + 12)] if line.strip())
            said = SECTION_PROVES.search(opening)
            owners = _owners_named(units, said.group(1)) if said else []
        for owner in owners:
            if owner.get('statement') and sec['line'] <= owner['statement'][0] <= end:
                continue  # a result stated in this very section is proved by its own proof environment
            # A proof already mapped inside this section ("2.2. Proof of Theorem 1.") is a part of it.
            if owner['proofs'] and not (inside and all(sec['line'] <= a and b <= end for a, b in owner['proofs'])):
                continue
            owner['proofs'] = [[sec['line'] + 1, end]]
            owner['proof_from'] = 'section'
            owner['nested'] = nested_spans(units, owner, sec['line'] + 1, end)
            for a, b in owner['proofs']:
                for number in range(a, b + 1):
                    line = clean[number - 1]
                    for group in TEX_REF.findall(line):
                        owner['refs'] += [g.strip() for g in group.split(',')]
                    for note, note2, keys in TEX_CITE.findall(line):
                        for key in keys.split(','):
                            owner['cites'].append({'key': key.strip(), 'note': (note2 or note).strip(), 'line': number})


def _owner_by_name(units, text, section=None):
    unnumbered = re.match(r'of\s+(?:the\s+)?(' + TYPE_WORDS + r')(?=[.:]|$)', text, re.I)
    if unnumbered and units and units[-1]['type'] == _kind(unnumbered[1]) and not units[-1]['proofs']:
        return units[-1]
    match = re.search(r'(' + TYPE_WORDS + r')\s*~?\s*(' + NUMBER + r')', text, re.I)
    if not match:
        return None
    kind, number = _kind(match.group(1)), match.group(2)
    return _numbered(_number_index(units), kind, number, section, _reference_section(text, match.end()))


def _pending_owner(units):
    """The statement a bare 'Proof' belongs to: the latest provable statement without a proof."""
    for unit in reversed(units):
        if unit['type'] in PROVABLE or (unit['number'] and unit['type'] not in KNOWN):
            return unit if not unit['proofs'] else None
        if unit['type'] in ('remark', 'example', 'definition', 'notation'):
            continue
        return None
    return None


# -- plain text (Markdown or PDF extraction) ---------------------------------------------

def _parse_text(lines, fmt):
    result = {'format': fmt, 'lines': len(lines), 'sections': [], 'units': [], 'bibliography': {},
              'abstract': None, 'labels': {}, 'equations': {}, 'warnings': []}
    units, section, appendix, top = [], None, False, 0
    letter = 'A'  # the next appendix letter: lettered headings come in order, "G. The usual ..." mid-sentence does not
    boundaries = set()  # lines where a statement, proof or section starts
    events = []
    content_lines = [(number, line) for number, line in enumerate(lines, 1) if line.strip()]
    for i, (number, line) in enumerate(content_lines):
        stripped = line.strip()
        heading = MD_HEADING.match(line) if fmt == 'markdown' else None
        if fmt == 'markdown' and not heading:
            heading = re.match(r'^\s*(#{1,6})(\d+(?:\.\d+)+\.?(?:\s+.*)?)$', line.rstrip())
        statement = TEXT_STATEMENT.match(line)
        if statement and not statement.group(2) and statement.group(1)[0].islower() and not re.match(r'^\s*(?:#|\*\*|__)', line):
            statement = None
        proof = TEXT_PROOF.match(line) if not statement else None
        if proof and re.match(r'^\s*(?:proof|preuve|démonstration|demonstration)\b', line) and len(stripped.split()) > 1:
            proof = None
        # A wrapped reference can occupy a whole line, even before its target
        # appears. Keep it in the sentence before setting structural boundaries.
        if not heading and events and ((statement and statement[2]) or SECTION_KEY.match(stripped)):
            bare = END_MARK.sub('', stripped).rstrip().removesuffix('.')
            kind, start, marker = events[-1]
            if kind in ('statement', 'proof') and (TEXT_REF.fullmatch(bare) or SECTION_KEY.fullmatch(bare)):
                previous = lines[number - 2].rstrip()
                if start == number - 1:
                    # A heading alone (e.g. Proof followed by Claim 1) starts no sentence.
                    previous = previous[marker.end() if kind == 'statement' else marker.start(1):].strip()
                if previous and not previous.endswith(('.', '!', '?', ':')) and not END_MARK.search(previous):
                    continue
        if statement:
            events.append(('statement', number, statement))
            boundaries.add(number)
            inline = INLINE_PROOF.search(line, statement.end())
            if inline:
                events.append(('proof', number, TEXT_PROOF.match(line[inline.start():])))
            continue
        if proof:
            events.append(('proof', number, proof))
            boundaries.add(number)
            continue
        if re.match(r'^\s*(?:#{1,6}\s*)?(?:\d+\.\s+)?(references|bibliography)\s*$', stripped, re.I) and not any(e[0] == 'references' for e in events):
            events.append(('references', number, None))
            boundaries.add(number)
            continue
        if re.match(r'^\s*(?:#{1,6}\s*)?abstract\b', stripped, re.I) and result['abstract'] is None:
            result['abstract'] = [number, number]
        title = heading.group(2).strip('*_ ') if heading else stripped
        named = NAMED_SECTION.fullmatch(title)
        if heading or named:
            level = len(heading.group(1)) if heading else 1
            num = SECTION_KEY.match(title) or re.match(r'^((?:\d+|[IVXLCDM]+(?=\.)|[A-Z](?=\.))(?:\.\d+)*)\.?(?:\s|$)', title)
            events.append(('section', number, (num[1] if num and level <= 2 else None, title, level)))
            boundaries.add(number)
            continue
        match = TEXT_APPENDIX.match(line)
        if match and len(stripped) < 100:
            # An appendix heading also ends the References block that often precedes it.
            label = match.group(1) or match.group(3)
            title = (match.group(2) or match.group(4) or '').strip()
            events.append(('section', number, (label, f'Appendix {label}' + (f'. {title}' if title else ''), 1)))
            boundaries.add(number)
            letter = chr(ord(label) + 1)
            continue
        match = TEXT_SECTION.match(line)
        if match and len(stripped) < 100:
            label = match.group(1)
            if label.isdigit() and (stripped.endswith('?') or not stripped.startswith(label + '.')):
                # Adjacent enumerated items lack the intervening body text of sections.
                neighbors = content_lines[max(0, i - 1):i] + content_lines[i + 1:i + 2]
                if any(re.match(r'^\s*\d+\.?\s+', other) for _, other in neighbors):
                    continue
            if (label.isdigit() and int(label) == top + 1) or (not label.isdigit() and (appendix or top >= 1) and len(label) == 1
                                                               and 0 <= ord(label) - ord(letter) <= 1):
                if label.isdigit():
                    top = int(label)
                else:
                    letter = chr(ord(label) + 1)
                events.append(('section', number, (label, match.group(2).strip(), 1)))
                boundaries.add(number)
                continue
        match = TEXT_SUBSECTION.match(line)
        if match and match.group(1).split('.')[0] in (str(top), section or ''):
            opening = TEXT_PROOF.match(re.sub(r'(?i)^proofs\b', 'Proof', match.group(2).strip()) + '.')
            if opening and re.match(r'of\b', opening.group(1), re.I):
                # "3.4.4. Proof of Proposition 18." opens the proof of that result.
                events.append(('proof', number, opening))
            else:
                events.append(('subsection', number, (match.group(1), match.group(2).strip())))
            boundaries.add(number)
    if result['abstract']:
        nxt = min([b for b in boundaries if b > result['abstract'][0]] or [len(lines) + 1])
        result['abstract'][1] = nxt - 1
    ordered = sorted(boundaries)

    def next_boundary(after):
        for b in ordered:
            if b > after:
                return b
        return len(lines) + 1

    in_references, references_line, owner, subsection = False, None, None, None
    unfinished, unmarked, possible = [], {}, []
    # Keep both candidates for the locator when missing end marks leave
    # the enclosing and nested proof ranges indistinguishable.
    for position, (kind, number, data) in enumerate(events):
        if kind in ('section', 'subsection', 'references'):
            unfinished.clear()
        if kind == 'references':
            in_references, references_line = True, number
            continue
        if in_references and kind != 'section':
            continue
        if kind == 'section':
            label, title, level = data
            in_references = False
            subsection = label
            if level == 1 or (fmt == 'markdown' and level <= 2):
                # A word-initial capital or a Roman numeral is not sufficient
                # evidence for an appendix. A lettered sequence starts at A.
                if label and label[0].isdigit():
                    appendix = False
                elif label and label.split('.')[0] == 'A' and result['sections']:
                    appendix = True
                if re.match(r'(?:[A-Z]\.\s*)?appendix\b', title, re.I):
                    appendix = True
                    letter = re.match(r'appendix\s+([A-Z])\b', title, re.I)
                    label = letter.group(1) if letter else label
                section = label or title
                result['sections'].append({'number': section, 'title': title, 'line': number, 'appendix': appendix})
            continue
        if kind == 'subsection':
            subsection = data[0]
            continue
        if kind == 'statement':
            word, num, title = _kind(data.group(1)), data.group(2) or '', (data.group(3) or '').strip('() ')
            followed_by_proof = position + 1 < len(events) and events[position + 1][0] == 'proof'
            if not followed_by_proof:
                unfinished.clear()
                if num and any(u['type'] == word and u['number'] == num and u['section'] == section for u in units):
                    continue  # A later mention in the same section is not a second statement.
            name = f'{word.capitalize()} {num}' if num else word.capitalize() + (f' ({title})' if title else '')
            unit = _unit(word, name, num, '', title, number,
                         section, appendix or bool(re.match(r'[A-Z]\.', num)))
            if subsection:
                unit['section_path'] = subsection
            end = next_boundary(number) - 1
            # Extracted PDFs can put each symbol on a separate line. Preserve
            # the full statement to its detected boundary, including all late
            # hypotheses; the request allocator handles large exact packets.
            unit['statement'] = [number, max(number, end)]
            units.append(unit)
            continue
        # a proof
        detail = data.group(1).strip(' .:*_')
        target = None
        if re.match(r'of\b', detail, re.I):
            target = _owner_by_name(units, detail, section)
            if target is None:
                result['warnings'].append(f'Line {number}: "Proof {detail[:60]}" names no statement found in the map.')
        elif re.match(r'that\b', detail, re.I) and owner is not None:
            target = owner  # a separate step of the previous proof
        if target is None and not re.match(r'of\b', detail, re.I):
            target = _pending_owner(units)
        if target is None:
            target = _unit('proof', f'Proof at line {number}', '', '', detail[:90], number, section, appendix)
            target['statement'] = None
            units.append(target)
        end = next_boundary(number) - 1
        stop = next((n for n in range(number, end + 1) if END_MARK.search(lines[n - 1])), None)
        span = [number, stop or end]
        target['proofs'].append(span)
        if stop is None:
            next_statement = position + 1 < len(events) and events[position + 1][0] == 'statement'
            unmarked[number] = (target, span)
            if unfinished and target['statement'] and unfinished[-1] < target['statement'][0]:
                possible.append((unfinished[-1], number))
            if next_statement:
                unfinished.append(number)
        else:
            # A second closing mark after a nested proof closes its enclosing
            # proof. Without that evidence leave the boundary and warning intact.
            for n in range(stop + 1, end + 1):
                if not unfinished:
                    break
                if END_MARK.search(lines[n - 1]):
                    parent, outer = unmarked.pop(unfinished.pop())
                    outer[1] = n
                    parent['nested'] = nested_spans(units, parent, *outer)
        owner = target
    if references_line:
        # The bibliography ends at the next heading, e.g. appendices placed after the references.
        after = [n for kind, n, _ in events if kind == 'section' and n > references_line]
        result['bibliography'] = _text_bibliography(lines[:after[0] - 1] if after else lines, references_line)
    _section_proofs(result, units, lines, inside=True)
    for start, (unit, _) in unmarked.items():
        if unit.get('proof_from') == 'section':
            continue
        result['warnings'].append(f'A proof starting at line {start} has no end mark before the next structural boundary; its mapped extent stops there.')
        unit['uncertain_end'] = True
    for outer, inner in possible:
        if outer in unmarked and inner in unmarked:
            parent, child = unmarked[outer][0], unmarked[inner][0]
            pair = [outer, child['statement'][0]]
            for unit in (parent, child):
                if unit.get('uncertain_end'):
                    unit.setdefault('possible_nesting', []).append(pair)
    keys = set(result['bibliography'])
    equation_index = _text_equation_index(lines)
    lookup = _number_index(units)
    for unit in units:
        for a, b in unit['proofs']:
            text = '\n'.join(lines[a - 1:b])
            # A deferred proof can cite local results in a different section from its statement.
            section = next((s['number'] for s in reversed(result['sections']) if s['line'] <= a), None)
            unit['refs'] += _text_refs(text, lookup, unit, section)
            unit['cites'] += _text_cites(lines, a, b, keys)
            unit['equations'] += _text_equations(lines, text, a, b, equation_index)
        if unit['statement']:
            a, b = unit['statement']
            unit['statement_refs'] = _text_refs('\n'.join(lines[a - 1:b]), lookup, unit, unit['section'])
            unit['equations'] += _text_equations(lines, '\n'.join(lines[a - 1:b]), a, b, equation_index)
        unit['refs'] = list(dict.fromkeys(unit['refs']))
        unit['statement_refs'] = list(dict.fromkeys(unit['statement_refs']))
        unit['equations'] = [list(r) for r in dict.fromkeys(tuple(r) for r in unit['equations'])]
    if not units:
        result['warnings'].append('No numbered statements or proofs were recognised; the review falls back to fixed-size chunks.')
    result['units'] = units
    _finish(result)
    ids = {id(u): u['id'] for u in units}
    for unit in units:
        unit['refs'] = [ids[r] for r in unit['refs']]
        unit['statement_refs'] = [ids[r] for r in unit['statement_refs']]
    return result


def _text_refs(text, lookup, unit, section):
    return [id(other) for other in _number_refs(text, lookup, section) if other is not unit]


def _text_cites(lines, a, b, keys):
    found = []
    for number in range(a, b + 1):
        for group, note in TEXT_CITE.findall(lines[number - 1]):
            refs = [k.strip() for k in re.split(r'[,;]', group)]
            if keys and not all(k in keys for k in refs):
                continue
            if not keys and not (note and PLACE.search(note)):
                continue
            for key in refs:
                found.append({'key': key, 'note': note.strip(), 'line': number})
    return found


def _text_equation_index(lines):
    """Index displayed equation tags once, rather than rescanning per proof."""
    found = {}
    for number, line in enumerate(lines, 1):
        for match in TEXT_EQUATION.finditer(line):
            before, after = line[:match.start()], line[match.end():]
            if (not before.strip() and after[:1].isspace()) or (before[-1:].isspace() and not after.strip()):
                found.setdefault(match.group(1), []).append(number)
    return found


def _text_equations(lines, text, a, b, equation_index=None):
    """Locations of displayed equations cited outside the current passage."""
    index = _text_equation_index(lines) if equation_index is None else equation_index
    found = []
    for tag in sorted(set(TEXT_EQUATION.findall(text))):
        number = next((n for n in index.get(tag, []) if not a <= n <= b), None)
        if number is not None:
            found.append([max(1, number - 2), min(len(lines), number + 1)])
    return found


def _text_bibliography(lines, start):
    entries, key, buffer = {}, None, []
    for line in lines[start:]:
        match = re.match(r'^\s*\[(\w{1,12})\]\s+(.*)', line)
        if match:
            if key:
                entries[key] = ' '.join(buffer)
            key, buffer = match.group(1), [match.group(2).strip()]
        elif key and line.strip():
            buffer.append(line.strip())
    if key:
        entries[key] = ' '.join(buffer)
    return entries


# -- public interface ---------------------------------------------------------------

def build(content, path='', preamble='', aux=''):
    """Map a manuscript; `content` is the pinned text, `path` only helps guess its format.

    preamble: the text of the paper's own packages (theorem declarations); aux: its LaTeX .aux file, whose
    \\newlabel entries give the numbers LaTeX printed."""
    lines = content.splitlines()
    if str(path).lower().endswith(('.tar.gz', '.tgz', '.tar', '.gz')):
        mapping = _parse_text(lines, 'source-archive')
        mapping['warnings'].append('This source archive is a labelled collection of files, not an assembled TeX document. Inclusion order, macros and cross-file numbering were not reconstructed.')
        return mapping
    fmt = detect_format(path, lines)
    return _parse_tex(lines, preamble, aux) if fmt == 'tex' else _parse_text(lines, fmt)


def refs_in(mapping, lines, spans):
    """Ids of the results that the given lines refer to (\\ref labels in TeX, "Lemma 2.3" in text)."""
    found = []
    by_label = {u['label']: u['id'] for u in mapping['units'] if u['label']}
    by_number = _number_index(mapping['units'])
    for a, b in spans:
        text = '\n'.join(lines[max(0, a - 1):b])
        for group in TEX_REF.findall(text):
            found += [by_label[g.strip()] for g in group.split(',') if g.strip() in by_label]
        section = next((s['number'] for s in reversed(mapping['sections']) if s['line'] <= a), None)
        found += [u['id'] for u in _number_refs(text, by_number, section)]
    return list(dict.fromkeys(found))


def unit(mapping, unit_id):
    return next((u for u in mapping['units'] if u['id'] == unit_id), None)


def mentions_label(text, label):
    """Match a complete TeX label, including punctuation internal to the identifier."""
    return bool(label and re.search(r'(?<![\w:./-])' + re.escape(label) + r'(?![\w:/-]|\.\w)', text))


RESULT_KEY = re.compile(r'\b(' + TYPE_WORDS + r'|Thm|Lem|Prop|Cor)\.?\s*~?\s*(?!(?<=[a-z])[a-z])((?-i:' + NUMBER + r'))\b', re.I)


def result_key(match):
    """Canonical type and printed number of a result identifier."""
    word = _kind(match[1])
    return {'thm': 'theorem', 'lem': 'lemma', 'prop': 'proposition', 'cor': 'corollary'}.get(word, word), match[2]


def resolve(mapping, target):
    """The unit a request identifies by number, label or title."""
    target = (target or '').strip()
    if not target:
        return None
    units = mapping['units']
    exact = [u for u in units if target in (u['label'], u['name'])]
    if exact:
        return exact[0] if len(exact) == 1 else None
    match = RESULT_KEY.search(target)
    if match:
        word, number = result_key(match)
        section = SECTION_KEY.search(target)
        return _numbered(_number_index(units), word, number, explicit=section[1] if section else None)
    for u in units:
        if mentions_label(target, u['label']):
            return u
    titled = [u for u in units if u['title'] and u['title'].lower() in target.lower() and len(u['title']) > 3]
    if len(titled) == 1:
        return titled[0]
    return None


def checkable(mapping):
    """Units with a proof, in reading order."""
    return [u for u in mapping['units'] if u['proofs']]


def priority(mapping, depth=None, main_ids=None, appendix=True):
    """Units with proofs: the main results first, then what their proofs use (breadth first).

    depth None = then every remaining unit with a proof; appendix False leaves out the appendices
    unless a main proof depends on them.
    """
    by_id = {u['id']: u for u in mapping['units']}
    main = [by_id[i] for i in (main_ids or []) if i in by_id] or [u for u in mapping['units'] if u['main']]
    order, seen = [], set()
    frontier = [u['id'] for u in main]
    level = 0
    while frontier and (depth is None or level <= depth):
        nxt = []
        for uid in frontier:
            if uid in seen:
                continue
            seen.add(uid)
            u = by_id[uid]
            if u['proofs']:
                order.append(uid)
            nxt += [r for r in u['refs'] + u['statement_refs'] if r not in seen]
        frontier, level = nxt, level + 1
    if depth is None:
        for u in mapping['units']:
            if u['id'] not in seen and u['proofs'] and (appendix or not u['appendix']):
                order.append(u['id'])
    return order


def outline(mapping, limit=80):
    """A compact list of statements for a model prompt."""
    rows = []
    for u in mapping['units'][:limit]:  # limit None: every statement
        where = f'L{u["statement"][0]}' if u['statement'] else 'no statement'
        proof = ', proof ' + ', '.join(f'L{a}-L{b}' for a, b in u['proofs']) if u['proofs'] else ', no proof here'
        title = f' ({u["title"]})' if u['title'] else ''
        if u.get('number_source') == 'inferred':
            title += f', inferred number {u["number"]} (unverified)'
        rows.append(f'{u["id"]}: {u["name"]}{title}, section {u["section"]}, {where}{proof}{", appendix" if u["appendix"] else ""}')
    if limit is not None and len(mapping['units']) > limit:
        rows.append(f'… and {len(mapping["units"]) - limit} more statements.')
    return '\n'.join(rows)
