# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Byline spelling is evidence. Fold letters only for comparison and citation keys."""

import re
import unicodedata


_LETTERS = str.maketrans({'ø': 'o', 'Ø': 'O', 'ł': 'l', 'Ł': 'L', 'ı': 'i',
                          'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ß': 'ss', 'ẞ': 'SS'})


def latin_key(name):
    text = unicodedata.normalize('NFKD', str(name or '').translate(_LETTERS))
    return ''.join(c for c in text if not unicodedata.combining(c))


def _suffix(token):
    # Leave single initials alone. A Roman numeral suffix has no full stop.
    return token.rstrip('.').casefold() in ('jr', 'sr') or (
        len(token) > 1 and bool(re.fullmatch(r'X*(?:IX|IV|V?I{0,3})', token)))


def bibtex_name(author):
    """Keep family-first and ordinary names intact. BibTeX expects Family, Suffix, Given."""
    name = str(author).strip()
    parts = [s.strip() for s in name.split(',')]
    if len(parts) == 2 and not _suffix(parts[1]):
        for index, field in enumerate(parts):
            words = field.rsplit(None, 1)
            if len(words) == 2 and _suffix(words[1]):
                parts[index] = words[0]
                return ', '.join((parts[0], words[1], parts[1]))
    elif len(parts) <= 2:
        words = parts[0].rsplit(None, 2) if len(parts) == 1 else [*parts[0].rsplit(None, 1), parts[1]]
        if len(words) >= 2 and _suffix(words[-1]):
            return ', '.join((words[-2], words[-1], words[0] if len(words) == 3 else ''))
    return name


def surname(author):
    name = bibtex_name(author)
    if ',' in name:
        return name.split(',', 1)[0].strip()
    return (name.split() or [''])[-1]


def _orcid(value):
    """Only a complete ORCID with a valid check digit can justify combining contributors."""
    match = re.fullmatch(r'(?:https?://orcid\.org/)?((?:\d{4}-){3}\d{3}[\dX])',
                         str(value or '').strip(), re.I | re.ASCII)
    if match:
        number = match[1].replace('-', '').upper()
        total = 0
        for digit in number[:-1]:
            total = (total + int(digit)) * 2
        if number[-1] == '0123456789X'[(12 - total % 11) % 11]:
            return match[1].upper()


def byline_review(authors, orcids=()):
    """Repeated typography warrants a check. It cannot establish that two names are one person."""
    seen = {}
    if not isinstance(authors, (list, tuple)):
        return False
    orcids = orcids if isinstance(orcids, (list, tuple)) else ()
    for i, name in enumerate(authors):
        if not isinstance(name, str) or not name.strip():
            return True
        key = re.sub(r'[\s.]+', '', unicodedata.normalize('NFKC', name).casefold())
        ident = orcids[i] if i < len(orcids) else None
        if key in seen and (not ident or not seen[key] or seen[key] == ident):
            return True
        seen[key] = ident
    return False


def crossref_byline(contributors):
    """Preserve the order and source spellings. Only an identical ORCID identifies a repeated author."""
    rows, authors, orcids = [], [], []
    seen = set()
    for contributor in contributors or ():
        if not isinstance(contributor, dict):
            continue
        name = ' '.join(' '.join(contributor[k] for k in ('given', 'family', 'suffix')
                                 if isinstance(contributor.get(k), str)).split())
        if not name:
            name = ' '.join(contributor['name'].split()) if isinstance(contributor.get('name'), str) else ''
        ident = _orcid(contributor.get('ORCID'))
        rows.append(dict(name=name, orcid=ident))
        if ident and ident in seen:
            continue
        seen.add(ident)
        authors.append(name)
        orcids.append(ident)
    result = dict(authors=authors)
    if any(orcids):
        result['author_orcids'] = orcids
    if len(rows) != len(authors):
        result['author_variants'] = rows
    if byline_review(authors, orcids):
        result['byline_review'] = True
    return result
