"""Checking a whole bibliography: every entry of a pasted reference list or an attached .bib, one by one.

No model is involved. A DOI or arXiv identifier is looked up in its registry (one request settles whether it
exists and what it names); an entry without one is matched against Crossref's bibliographic search, then
zbMATH Open. Each entry gets one verdict, and every difference with the registry record (year, authors,
title) is named. The checks share the job's request budget; entries the budget does not reach are listed as
not checked, never silently dropped.
"""

import copy
import json
import re
import unicodedata

from .author_names import latin_key, surname
from .literature import CATALOG_PAGE, LiteratureTools
from .writeup import entry_identifiers

VERDICTS = {
    'matches': 'Matches a registry record',
    'differs': 'Record found; metadata differs',
    'identifier_not_found': 'Identifier does not exist',
    'identifier_mismatch': 'Identifier names another work',
    'not_found': 'No matching record',
    'inconclusive': 'Inconclusive (insufficient registry evidence)',
    'not_checked': 'Not checked (budget)',
}
_STOP = frozenset('a an the of on in for and to with from by at as is are its into via some new note remarks über '
                  'eine einer der die das des sur les la le une un et de du'.split())


def _fold(text):
    return latin_key(text).casefold().replace('�', '')


def title_key(text):
    """Compare the whole title across scripts. Keep order, numbers and mathematical operators."""
    text = _detex(str(text or '')).replace('{', '').replace('}', '')
    return ' '.join(text.split()).strip(' .').casefold()


def _names(text):
    return set(re.findall(r'[^\W\d_]+', _fold(text)))


def _surname(author):
    author = re.sub(r'[{}]', '', str(author or '')).strip()
    name = surname(author)
    return _fold(re.sub(r'[^\w\-]', '', name))


_ACCENTS = {"'": '\u0301', '`': '\u0300', '^': '\u0302', '"': '\u0308', '~': '\u0303', '=': '\u0304', '.': '\u0307',
            'H': '\u030b', 'c': '\u0327', 'v': '\u030c', 'u': '\u0306', 'k': '\u0328', 'r': '\u030a'}
_LETTERS = {'ss': 'ß', 'o': 'ø', 'O': 'Ø', 'l': 'ł', 'L': 'Ł', 'ae': 'æ', 'AE': 'Æ', 'oe': 'œ', 'OE': 'Œ', 'aa': 'å', 'AA': 'Å', 'i': 'ı'}


def _detex(text):
    """BibTeX accents as Unicode: Erd{\\H o}s becomes Erdős, G{\\"o}del becomes Gödel."""
    text = re.sub(r'\\([`\'^"~=.])\s*\{?\s*([A-Za-z])\s*\}?', lambda m: m.group(2) + _ACCENTS[m.group(1)], text)
    text = re.sub(r'\\([Hcvukr])(?:\s+|\s*\{\s*)([A-Za-z])\s*\}?', lambda m: m.group(2) + _ACCENTS[m.group(1)], text)
    text = re.sub(r'\\(ss|ae|AE|oe|OE|aa|AA|[oOlLi])\b\s*(?:\{\})?', lambda m: _LETTERS[m.group(1)], text)
    return unicodedata.normalize('NFC', text)


def _bib_fields(body):
    fields = {}
    for match in re.finditer(r'(\w+)\s*=\s*', body):
        name, i = match.group(1).lower(), match.end()
        if i >= len(body):
            break
        if body[i] == '{':
            depth, j = 0, i
            while j < len(body):
                depth += (body[j] == '{') - (body[j] == '}')
                if depth == 0:
                    break
                j += 1
            value = body[i + 1:j]
        elif body[i] == '"':
            j = body.find('"', i + 1)
            value = body[i + 1:j if j > 0 else len(body)]
        else:
            value = re.match(r'[^,\n}]*', body[i:]).group()
        fields.setdefault(name, ' '.join(_detex(value).replace('{', '').replace('}', '').split()))
    return fields


def parse_entries(text):
    """Parse both formats in source order without scanning BibTeX bodies as list items."""
    text = str(text or '')
    entries, spans = [], []
    for match in re.finditer(r'@\s*(\w+)\s*\{\s*([^,\s{}]+)\s*,', text):
        if spans and match.start() < spans[-1][1] or match.group(1).lower() in ('comment', 'string', 'preamble'):
            continue
        depth, i = 1, match.end()
        while i < len(text) and depth:
            depth += (text[i] == '{') - (text[i] == '}')
            i += 1
        spans.append((match.start(), i))
        fields = _bib_fields(text[match.end():i - 1])
        authors = [a.strip() for a in re.split(r'\s+and\s+', fields.get('author', '')) if a.strip()]
        raw = ', '.join(v for v in (fields.get('author'), fields.get('title'), fields.get('journal') or fields.get('booktitle'),
                                    fields.get('year')) if v)
        entries.append({'key': match.group(2), 'raw': raw, 'title': fields.get('title', ''), 'authors': authors,
                        'year': fields.get('year', '')[:4], 'venue': fields.get('journal') or fields.get('booktitle') or '',
                        'identifiers': sorted(entry_identifiers(' '.join(
                            [('doi:' + fields['doi']) if fields.get('doi') else '',
                             ('arXiv:' + fields['eprint']) if fields.get('eprint') else '', fields.get('url', '')])))})
    if spans:
        out, cursor = [], 0
        for (start, end), entry in zip(spans, entries):
            out.extend(_list_entries(text[cursor:start]))
            out.append(entry)
            cursor = end
        return out + _list_entries(text[cursor:])
    return _list_entries(text)


def _list_entries(text):
    entries = []
    items, current = [], None
    for line in text.splitlines():
        head = re.match(r'\s*(?:\[\d+\]|\(\d+\)|\d+[.)]|[-*•])\s+(.*)', line)
        if head:
            current = [head.group(1)]
            items.append(current)
        elif current is not None and line.strip() and line[:1].isspace():
            # Never include subsequent unindented instructions in a registry query.
            current.append(line.strip())
        else:
            current = None
    for parts in items:
        raw = ' '.join(' '.join(parts).split())
        # Registry identifiers are opaque, including any apparent years or names.
        metadata = re.sub(r'(?:https?://\S+|\b(?:doi|arxiv)\s*:\s*\S+|\b10\.\d{4,9}/\S+)', ' ', raw, flags=re.I)
        year = re.search(r'(?<![\d.])(?:1[5-9]|20)\d\d(?!\d|\.\d)', metadata)
        identifiers = sorted(i for i in entry_identifiers(raw) if i.startswith(('doi:', 'arxiv:')))
        if not (year or identifiers):
            continue
        quoted = re.search(r'[“"\'‘*_]([^“”"\'‘’*_]+)[”"\'’*_]', raw)
        if not identifiers and not quoted and ',' not in raw:
            # Keep ambiguous list items visible to the user without searching on private prose.
            entries.append({'key': '', 'raw': raw, 'title': '', 'authors': [], 'year': year.group(),
                            'venue': '', 'identifiers': [], 'ambiguous': True})
            continue
        lead = metadata.partition(quoted.group())[0] if quoted else (
            metadata.partition(',')[0] if ',' in metadata else '')
        authors = [a for a in re.findall(r'[A-ZÀ-Ý][^\W\d_]+(?:-[A-ZÀ-Ý][^\W\d_]+)?', lead)
                   if a.lower() not in _STOP and len(a) > 2]
        entries.append({'key': '', 'raw': raw, 'title': quoted.group(1).strip() if quoted else '', 'authors': authors,
                        'year': year.group() if year else '', 'venue': '', 'identifiers': identifiers})
    return entries


def attached_material(workspace, files):
    """The text of the attached reference lists (.bib, else .txt/.md files whose items parse as references), for
    the bibliography check. Unreadable files are skipped: the check then works from the question."""
    parts = []
    for name in files or ():
        if not isinstance(name, str) or not name.lower().endswith(('.bib', '.txt', '.md')):
            continue
        try:
            path = workspace.path(name)
            workspace._readable(path)
            text = workspace.text(path)
        except (OSError, ValueError, UnicodeError):
            continue
        if name.lower().endswith('.bib') or parse_entries(text):
            parts.append(text)
    return '\n\n'.join(parts)


def _compare(entry, record):
    """Report metadata differences. A missing field cannot certify agreement."""
    mine, theirs = title_key(entry['title']), title_key(record.get('title'))
    same = bool(theirs) and (mine == theirs if mine else
                             bool(re.search(r'(?<!\w)' + re.escape(theirs) + r'(?!\w)', title_key(entry['raw']))))
    differences = []
    year = str(record.get('year') or str(record.get('published') or '')[:4] or '')
    if entry['year'] and year and entry['year'] != year:
        differences.append(f'year: the registry gives {year}, the entry {entry["year"]}')
    given = {_surname(a) for a in entry['authors']} - {''}
    actual = set() if record.get('byline_review') else {_surname(a) for a in record.get('authors') or []} - {''}
    if actual and given and entry['key']:  # a .bib lists every author: compare both ways
        missing, extra = sorted(actual - given), sorted(given - actual)
        if missing or extra:
            differences.append('authors: ' + '; '.join(
                part for part in (('the registry also lists ' + ', '.join(missing)) if missing else '',
                                  ('not in the registry: ' + ', '.join(extra)) if extra else '') if part))
    elif actual and given and not (actual & (given | _names(entry['raw']))):
        differences.append('authors: the registry lists ' + ', '.join(record.get('authors')))
    if mine and theirs and not same:
        differences.append(f'title: the registry has “{record["title"]}”')
    return same, differences


def _best(entry, records):
    """Search hits need title and byline corroboration. Leave ambiguous editions unresolved."""
    names = {_surname(a) for a in entry['authors']} if entry['key'] else _names(entry['raw'])
    matches = []
    for record in records:
        if not isinstance(record, dict) or not record.get('title'):
            continue
        same, differences = _compare(entry, record)
        if same and (names - {''}) & {_surname(a) for a in record.get('authors') or []}:
            matches.append((record, differences))
    exact = [pair for pair in matches if not pair[1]]
    candidates = exact or matches
    if len(candidates) == 1:
        return candidates[0]
    return None


def check_entry(literature, entry):
    """One entry's verdict, the record it rests on, the differences and the registries asked."""
    # Legacy checks have no reader to assess notices. Scope status checks to this lookup
    # while sharing the parent job's counters, locks and source permissions.
    if isinstance(literature, LiteratureTools):
        literature = copy.copy(literature)
        literature.verify_arxiv_status = True
    result = {'entry': entry['raw'], 'key': entry['key'], 'verdict': 'not_found', 'record': None, 'differences': [],
              'notes': [], 'asked': []}
    if entry.get('ambiguous'):
        result['verdict'] = 'inconclusive'
        result['notes'].append('No unambiguous title or identifier was available for a public search.')
        return result
    failures = 0
    resolved = []
    for identifier in entry['identifiers']:
        value = json.loads(literature.execute('lookup_identifier', {'identifier': identifier}))
        result['asked'].append(identifier)
        if value.get('error'):
            failures += 1
            result['notes'].append(f'{identifier}: {value["error"][:120]}')
            continue
        if value.get('found') is False:
            result['notes'].append(f'{identifier}: {value.get("note") or "not found"}')
            resolved.append(('identifier_not_found', None, []))
            continue
        record = value.get('record') or {}
        if record.get('withdrawn'):
            result['notes'].append(f'{identifier}: withdrawn per arXiv ({record.get("comment") or "withdrawal notice"})')
        if record.get('journal_ref'):
            result['notes'].append(f'{identifier}: journal reference {record["journal_ref"]}')
        same, differences = _compare(entry, record)
        if record.get('withdrawn') or record.get('status_unverified'):
            verdict = 'inconclusive'
        elif record.get('byline_review'):
            verdict = 'differs' if differences else 'inconclusive'
            result['notes'].append(f'{identifier}: repeated author names need verification.')
        elif not record.get('title'):
            verdict = 'inconclusive'
            result['notes'].append(f'{identifier}: the registry supplied no title for comparison.')
        elif differences:
            verdict = 'differs'
        elif not same:
            verdict = 'inconclusive'
            result['notes'].append(f'{identifier}: the record was found but the entry title could not be verified.')
        else:
            verdict = 'matches'
        resolved.append((verdict, record, differences))
    if resolved:
        priority = ['identifier_not_found', 'differs', 'inconclusive', 'matches']
        verdict, record, _ = min(resolved, key=lambda row: priority.index(row[0]))
        result.update(verdict=verdict, record=record, differences=list(dict.fromkeys(d for _, _, ds in resolved for d in ds)))
        return result
    if entry['identifiers']:
        result['verdict'] = 'inconclusive'
        return result  # Never send the surrounding text of an identifier to a second registry.
    # A wrapped reference can include private commentary or instructions.
    # Legacy list jobs may retain a delimited title between the byline and year.
    # Never send the raw text or text quoted in a trailing annotation.
    query = entry['title']
    if query and not entry['key']:
        paired = (('"', '"'), ('“', '”'), ('‘', '’'), ("'", "'"), ('*', '*'), ('_', '_'))
        lead, _, year = entry['raw'].rstrip('.').rpartition(',')
        quoted = (left + query + right for left, right in paired)
        if (not entry['authors'] or not entry['year'] or year.strip() != entry['year']
                or not any(lead.endswith(t) and lead[:-len(t)].rstrip().endswith(',') for t in quoted)):
            query = ''
    if not query:
        result['verdict'] = 'inconclusive'
        result['notes'].append('A public title or identifier is needed to search the registries.')
        return result
    for provider, search in (('crossref', query), ('zbmath', 'ti:' + query)):
        value = json.loads(literature.execute('search_papers', {'query': search, 'provider': provider, 'limit': CATALOG_PAGE}))
        result['asked'].append(provider)
        if value.get('error'):
            failures += 1
            result['notes'].append(f'{provider}: {value["error"][:120]}')
            continue
        best = _best(entry, value.get('results') or [])
        if best:
            record, differences = best
            if record.get('byline_review'):
                result.update(verdict='inconclusive', record=record)
                result['notes'].append('Repeated author names need verification.')
                return result
            result.update(verdict='differs' if differences else 'matches', record=record, differences=differences)
            return result
    if failures and failures >= len(result['asked']):
        result['verdict'] = 'inconclusive'
    return result


def _budget_left(literature):
    return literature.max_chars - literature.stats['returned_chars'] >= 100


def check_entries(literature, entries, *, stop=lambda: False):
    results = []
    for entry in entries:
        if stop() or not _budget_left(literature):
            results.append({'entry': entry['raw'], 'key': entry['key'], 'verdict': 'not_checked', 'record': None,
                            'differences': [], 'notes': [], 'asked': []})
            continue
        results.append(check_entry(literature, entry))
    return results


def compose(results, *, online=True):
    counts = {}
    for r in results:
        counts[r['verdict']] = counts.get(r['verdict'], 0) + 1
    out = [f'**Bibliography check: {len(results)} entries.** ' + '; '.join(
        f'{VERDICTS[k].lower()}: {v}' for k, v in counts.items()) + '.', '']
    if not online:
        out += ['*Web research is off: only registry answers already in the local cache were used.*', '']
    for n, r in enumerate(results, 1):
        label = f'`{r["key"]}` ' if r['key'] else ''
        out.append(f'{n}. {label}{r["entry"]}')
        out.append(f'   - **{VERDICTS[r["verdict"]]}**')
        record = r.get('record') or {}
        if record.get('title'):
            who = '' if record.get('byline_review') else ', '.join(record.get('authors') or [])
            year = record.get('year') or str(record.get('published') or '')[:4]
            ident = record.get('identifier') or (('doi:' + record['doi']) if record.get('doi') else '')
            link = record.get('url') or ''
            out.append('   - Registry record: ' + (who + ', ' if who else '') + f'*{record["title"]}*' + (f' ({year})' if year else '')
                       + (f', {record.get("venue") or record.get("source")}' if record.get('venue') or record.get('source') else '')
                       + (f' — [{ident}]({link})' if link.startswith('https://') and ident else f' — {ident}' if ident else ''))
        for difference in r['differences']:
            out.append(f'   - Differs: {difference}')
        for note in r['notes']:
            out.append(f'   - {note}')
    out += ['', '*Verification covers registry metadata. A missing identifier leaves the publication unconfirmed. '
            '“No matching record” describes the results of the registries searched.*']
    return '\n'.join(out)
