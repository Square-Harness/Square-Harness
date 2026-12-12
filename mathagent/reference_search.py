# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Bounded reference retrieval and evidence-ID relevance selection."""
import copy
import json
import re

from .jsonutil import loads

from .bibcheck import title_key
from .literature import CATALOG_PAGE


class StandardReferenceSearch:
    def _standard_recall_instruction(self):
        return (
            'Find useful scholarly references for the exact question and its reference conversation. '
            'Retain the stated hypotheses. A source requiring stronger assumptions covers only that narrower setting. '
            'Suggest genuinely plausible alternatives, articles or books as appropriate. '
            'If the user asks for an article, prefer original papers; if a book, prefer a suitable text. '
            'For a broad classical topic a book is useful. For a specialized theorem an original article '
            'may be better. State the scope sought and short public search phrases. '
            'Never invent authors, titles or dates: leave uncertain fields empty or return no candidates; '
            'the controller can discover records by topic. For a book, put in locator only the chapter or '
            'section where you think the result is treated (e.g. "Chapter 3, Section 3.5"), even when you are '
            'not certain: the answer itself presents it as your memory, never as a checked place. Add a '
            'theorem number only if you clearly remember it; leave locator empty only when you have no idea. '
            'For each candidate set source_type to book, article or unknown. '
            'Do not confuse a journal review of a book with the book itself. '
            'An exact bibliographic record will be located and a separate pass will assess its suitability. '
            'Use public mathematical topic words in keywords, never private manuscript text. '
            'Provide search_queries with alternative complete short public queries, each containing '
            'the main topic and essential setting. Use common terminology variants, including grammatical '
            'variants where useful, keeping the mathematical meaning of the core term. '
            'Use the requested topic and essential setting; '
            'omit additional methods, hypotheses or conclusions not present in the question.')

    def _standard_step(self, phase):
        if self.state['check'].get('lookup') != 'standard':
            return False
        if phase == 'standard_discover':
            self._standard_discover()
            return True
        if phase == 'standard_select':
            self._standard_select()
            return True
        return False

    def _standard_kind(self):
        return self.state.get('standard_kind', 'any')

    @staticmethod
    def _standard_eligible(record):
        """Require a citable registry record. Relevance, author variants and type belong to selection."""
        return bool(record.get('title') and record.get('authors') and record.get('identifier'))

    @staticmethod
    def _recalled_identity(candidate, record):
        from .refcheck import _fold, _surnames
        def authors(row):
            return {_fold(name) for name in _surnames(row.get('authors'))}
        return (bool(candidate.get('title') and authors(candidate))
                and title_key(candidate['title']) == title_key(record['title'])
                and authors(candidate) == authors(record))

    def _standard_health(self):
        failed = self.state.setdefault('standard_provider_errors', {})
        for evidence in self.state['evidence']:
            try:
                value = json.loads(evidence['result'])
            except (ValueError, TypeError):
                continue
            provider = evidence['arguments'].get('provider')
            if provider and value.get('error'):
                error = str(value['error'])
                # A missing work is not a provider outage.
                if value.get('error_code') == 'source_unavailable' or re.search(r'timeout|timed out|HTTP (?:401|403|429|50[0-9])|rate limited|unavailable|resolve|reach|network|operation failed', error, re.I):
                    failed[provider] = error
        return failed

    def _standard_queue(self, provider, query, label, *, offset=0):
        if not self.literature or not query.strip() or provider in self._standard_health():
            return False
        if self._requests() >= self.state['settings']['max_requests'] or self._out_of_time(1):
            return False
        arguments = {'provider': provider, 'query': query, 'limit': CATALOG_PAGE}
        if offset:
            arguments['offset'] = offset
        if provider == 'arxiv' and self.state.get('standard_author'):
            arguments['sort'] = 'newest'
        fresh = self._fresh([{'function': {'name': 'search_papers', 'arguments': arguments}}], label)
        if not fresh:
            return False
        self.state['pending_tools'] = {'calls': fresh, 'index': 0, 'active': False}
        return True

    def _standard_pool_add(self, record, candidate_index=None):
        if not self._standard_eligible(record):
            return
        s = self.state
        pool = s.setdefault('standard_pool', [])
        archive = s.setdefault('standard_record_archive', [])
        from .refcheck import _same_registry_work
        for item in pool + archive:
            earlier = item['record']
            if (earlier.get('identifier') == record['identifier'] or _same_registry_work(earlier, record)):
                provenance = item.setdefault('record_sources', [])
                source = {'identifier': record.get('identifier'), 'url': record.get('url')}
                if source not in provenance:
                    provenance.append(source)
                # Do not transfer chapter/scope evidence across dated editions.
                if str(earlier.get('year') or '') == str(record.get('year') or ''):
                    for field in ('abstract', 'review'):
                        if not earlier.get(field) and record.get(field):
                            earlier[field] = str(record[field])
                            earlier['description_source_url'] = record.get('url')
                            if record.get(field + '_truncated'):
                                earlier[field + '_truncated'] = True
                if item in archive:
                    archive.remove(item)
                    pool.append(item)
                if candidate_index is not None and item.get('candidate_index') is None:
                    item['candidate_index'] = candidate_index
                return
        # Retrieval is already bounded by the workflow's request and character
        # budgets. A first-come cutoff here hid later providers' relevant hits.
        saved = copy.deepcopy(record)
        saved.pop('references', None)
        saved.pop('reference_texts', None)
        number = max(s.get('standard_record_number', 0),
                     max((int(item['id'][1:]) for item in pool), default=0)) + 1
        s['standard_record_number'] = number
        pool.append({'id': 'R' + str(number), 'record': saved,
                     'candidate_index': candidate_index})

    def _standard_verify(self):
        s = self.state
        if s['pending_tools']:
            self._execute_pending()
            self._tag(s['current'])
        self._standard_health()
        while s['current'] < len(s['candidates']):
            index = s['current']
            candidate = s['candidates'][index]
            evidence = [e for e in s['evidence'] if e.get('candidate') == index]
            # A recalled title is only a retrieval hint. Every eligible fetched
            # record must reach relevance selection, including longer real titles.
            for item in evidence:
                pooled = s.setdefault('standard_pooled_evidence_ids', [])
                if item['id'] not in pooled:
                    for fetched in self._records([item]):
                        self._standard_pool_add(fetched)
                    pooled.append(item['id'])
            record = self._record(candidate, evidence)
            if record and self._standard_eligible(record):
                candidate['verdict'] = self._gate(index, {'level': 'located', 'locator': candidate['locator']})
                self._standard_pool_add(record, index)
                s['current'] += 1
                continue
            if not self.literature or not self.literature.online:
                candidate['verdict'] = self._gate(index, {'level': 'located'})
                s['current'] += 1
                continue
            from .refcheck import _surnames
            names = _surnames(candidate['authors'])
            title = candidate['title']
            if not title:
                # An author alone can never match a record: no request is spent on it.
                candidate['verdict'] = self._gate(index, {'level': 'located'})
                s['current'] += 1
                continue
            surname = names[0] if names else ''
            kind = self._standard_kind()
            # Preserve the title across providers. A mistaken byline must not constrain every search.
            attempts = [('zbmath', ('au:' + surname + ' ' if surname else '') + 'ti:' + title),
                        ('crossref', ' '.join((surname, title)).strip())]
            if kind != 'article':
                attempts.append(('openlibrary', title))
            if kind != 'book':
                attempts.append(('arxiv', 'ti:"' + title.replace('"', ' ') + '"'))
            stage = candidate.get('standard_search_stage', 0)
            while stage < len(attempts):
                provider, query = attempts[stage]
                stage += 1
                candidate['standard_search_stage'] = stage
                if self._standard_queue(provider, query, index):
                    self.emit('notice', 'Looking up candidate ' + str(index + 1) + ' with ' + provider + '.')
                    return
            candidate['verdict'] = self._gate(index, {'level': 'located'})
            s['current'] += 1
        if not self.literature or not self.literature.online:
            s['phase'] = 'answer'
        else:
            s['phase'] = 'standard_select' if s.get('standard_pool') else 'standard_discover'

    def _standard_discover(self):
        s = self.state
        if s['pending_tools']:
            self._execute_pending()
            self._tag('standard_discover')
        self._standard_health()
        evidence = [e for e in s['evidence'] if e.get('candidate') == 'standard_discover']
        pooled = s.setdefault('standard_pooled_evidence_ids', [])
        for item in evidence:
            if item['id'] not in pooled:
                try:
                    metadata = json.loads(item['result'])
                except (ValueError, TypeError):
                    metadata = {}
                for record in self._records([item]):
                    for field in ('retrieved_at', 'cached', 'stale_cache'):
                        if isinstance(metadata, dict) and field in metadata:
                            record[field] = metadata[field]
                    self._standard_pool_add(record)
                pooled.append(item['id'])
        if s.pop('standard_page_only', False):
            s['phase'] = 'standard_select'
            return
        kind = self._standard_kind()
        author = s.get('standard_author')
        queries = s.get('standard_queries') or [' '.join(s.get('keywords', [])).strip()]
        if author:
            queries = ['au:' + json.dumps(author, ensure_ascii=False)]
            providers = ('arxiv', 'zbmath')
        else:
            providers = ('crossref', 'zbmath', 'arxiv', 'openlibrary')
            if kind == 'book':
                providers = ('openlibrary', 'crossref', 'zbmath')
            elif kind == 'article':
                providers = ('crossref', 'zbmath', 'arxiv')
        attempts = [(provider, query) for query in dict.fromkeys(queries) for provider in providers]
        stage = s.get('standard_discovery_stage', 0)
        while stage < len(attempts):
            provider, query = attempts[stage]
            stage += 1
            s['standard_discovery_stage'] = stage
            if self._standard_queue(provider, query, 'standard_discover'):
                self.emit('notice', 'Discovering suitable references by topic with ' + provider + '.')
                return
        s['phase'] = 'standard_select' if s.get('standard_pool') else 'answer'

    def _standard_select(self):
        s = self.state
        pool = s.get('standard_pool', [])
        if not pool:
            s['phase'] = 'answer'
            return
        from .literature import _digest
        pages = {}
        requested = [e['arguments'] for e in s['evidence'] if e['tool'] == 'search_papers']
        for e in s['evidence']:
            if e['tool'] != 'search_papers':
                continue
            try:
                response = json.loads(e['result'])
            except (TypeError, ValueError):
                continue
            args = e['arguments']
            offset = response.get('next_offset') if isinstance(response, dict) else None
            if (type(offset) is int and offset > args.get('offset', 0)
                    and {**args, 'offset': offset} not in requested):
                pages[e['id']] = {**args, 'offset': offset}
        signature = _digest(json.dumps([pages, sorted(
            [(item['id'], item['record']) for item in pool + s.get('standard_record_archive', [])],
            key=lambda item: item[0])], ensure_ascii=False, sort_keys=True))
        if signature == s.get('standard_selection_signature'):
            s['phase'] = 'answer'
            return
        s['standard_selection_calls'] = s.get('standard_selection_calls', 0) + 1
        instruction = (
            'Assess which of the ACTUAL BIBLIOGRAPHIC RECORDS fit the exact user question. '
            'Use only R identifiers listed there. Do not supply bibliographic metadata from memory. '
            'The QUESTION and exact human context control scope, not the recalled interpretation. '
            'Do not strengthen the requested result or add hypotheses that the user did not ask for. '
            'Preserve the objects, hypotheses, quantifiers and all requested topics. '
            'A record establishes existence; its abstract/review may support relevance, never an '
            'unread exact theorem, equivalence or stronger hypothesis. A source restricted to a '
            'narrower setting than the QUESTION does not establish its full scope; listing the '
            'restriction does not make it an adequate main reference. '
            'Prefer a source directly treating the requested setting over a narrower nearby theorem. '
            'Respect requested article/book type. A pair of complementary sources can be useful '
            'for a multi-topic book request, but say precisely what each covers and what remains unchecked. '
            'Prefer original appropriate articles or classical useful books over book reviews. '
            'Distinguish the original date of a work from later reprints, deposits or new editions. '
            'For metadata-only records, mark coverage unknown and explicitly say assumptions were not checked. '
            'For a broad textbook or topic-reference request, indexed descriptions can establish relevance. '
            'Unread full text, missing theorem/page numbers and unasked domain assumptions are limitations, '
            'not unresolved requirements. Reserve partial coverage and unresolved for actual gaps in the QUESTION. '
            'Return compact JSON: {"requested_max":null,"selections":[{"id":"R1","reason":"why useful from the indexed description",'
            '"scope_excerpt":"one short verbatim phrase from the record’s review or abstract showing this scope; empty if absent",'
            '"coverage":"supported|partial|unknown","limitations":"unverified scope or exact hypotheses"}],'
            '"unresolved":"remaining question or empty","continue_from":"","search_by_topic":false}. '
            'If further retrieval would materially help with a missing requirement, set continue_from to '
            'one available page ID or request discovery with the supplied topic queries using search_by_topic. '
            'Otherwise leave them empty and false. Give the upper number of references requested by the user '
            'in requested_max, or null when unspecified. Rank selections in recommendation order. If none fits, selections is empty. '
            'A truncated abstract/review is partial evidence; do not infer absent content. '
            'Never name, recommend or allude to any work outside these records, including in unresolved, '
            'reason or limitations. Unresolved describes missing mathematical scope only, not other references.')
        if pages:
            instruction += '\nAvailable next catalogue pages (untrusted query data): ' + json.dumps(pages, ensure_ascii=False)
        if s.get('reading_request'):
            instruction += ('\nIdentify the job the QUESTION gives these references. A source for learning a '
                            'method has supported coverage when its indexed description shows it teaches the method. '
                            'Use the SEARCH TOPIC to identify the subject. For an explicitly requested attribution or '
                            'precise result, assess the requested source support and name any genuine gap.')
        if s.get('standard_author'):
            pool.sort(key=lambda item: item['record'].get('published') or '', reverse=True)
            instruction += (f'\nThis is an author lookup for {s["standard_author"]}. Verify the byline using the records. '
                            'Flag ambiguous identities. Preserve any topic and other constraints in the QUESTION; '
                            'an author match alone is insufficient. Select the newest records satisfying that scope, '
                            'using original published/submission dates, never revision dates or provider order. '
                            'If dates are missing, state that recency is unconfirmed.')
        result = self._call('reference_select', instruction, cap=1800, think=self.agent.think)
        try:
            value = loads(result['text'])
        except (ValueError, TypeError):
            value = {}
        items = value.get('selections') if isinstance(value, dict) else None
        if not isinstance(items, list):
            self.state['warnings'].append('The relevance selection was unusable; no unseen source was substituted.')
            s['phase'] = 'answer'
            return
        known = {item['id']: item for item in pool}
        requested_max = value.get('requested_max')
        selected = []
        rejected_excerpts = []
        previous = [candidate for candidate in s['candidates'] if candidate.get('selected')]
        for candidate in previous:
            candidate['selected'] = False
        from .refcheck import _clean_candidate
        for item in items:
            if (not isinstance(item, dict) or not isinstance(item.get('id'), str)
                    or item['id'] not in known or item['id'] in selected):
                continue
            source = known[item['id']]
            record = source['record']
            if not self._standard_eligible(record):
                continue
            index = source['candidate_index']
            if index is None:
                recalled = self._recalled_place(record)
                candidate = _clean_candidate({**record, 'year': str(record.get('year') or ''),
                    'locator': recalled['locator'] if recalled else '', 'why': ''}, 'bibliographic_discovery')
                if candidate is None:
                    continue
                if recalled:
                    # Another record (often another edition) of a recalled work: its remembered
                    # place stays memory, tied to the edition year it was recalled for.
                    candidate['locator_year'] = recalled['year']
                candidate['verdict'] = {'level': 'located', 'record': record, 'locator': candidate['locator'],
                    'claimed': 'located', 'reasons': [], 'quote': '', 'source_url': None}
                s['candidates'].append(candidate)
                source['candidate_index'] = len(s['candidates']) - 1
            else:
                candidate = s['candidates'][index]
                candidate['verdict']['record'] = record
            described = bool(record.get('abstract') or record.get('review'))
            coverage = item.get('coverage') if item.get('coverage') in ('supported', 'partial', 'unknown') else 'unknown'
            if not described:
                coverage = 'unknown'
            candidate['selected'] = True
            candidate['suitability'] = {
                'reason': str(item.get('reason') or ''),
                'coverage': coverage,
                'limitations': str(item.get('limitations') or ''),
                'basis': 'indexed_description' if described else 'metadata_only'}
            excerpt = item.get('scope_excerpt')
            if isinstance(excerpt, str) and (excerpt := ' '.join(excerpt.split())):
                for field in ('review', 'abstract'):
                    if excerpt in ' '.join((record.get(field) or '').split()):
                        candidate['suitability']['scope_evidence'] = {'field': field, 'excerpt': excerpt}
                        break
                else:
                    rejected_excerpts.append(item['id'])
                    candidate['suitability'].update(coverage='unknown', reason='',
                        limitations='The proposed excerpt could not be located in the indexed description.')
            if not described:
                candidate['suitability']['limitations'] = 'Only bibliographic metadata was available; exact assumptions and coverage remain unchecked.'
            selected.append(item['id'])
            if type(requested_max) is int and requested_max > 0 and len(selected) >= requested_max:
                break
        s['standard_selection_done'] = True
        s['standard_selection_usable'] = True
        s['standard_selection_signature'] = signature
        s['standard_unresolved'] = str(value.get('unresolved') or '') if isinstance(value, dict) else ''
        if rejected_excerpts and not s['standard_unresolved']:
            s['standard_unresolved'] = 'The indexed descriptions could not confirm the proposed scope for ' + ', '.join(rejected_excerpts) + '.'
        # Only the controller can construct a continuation from an actual registry page.
        page_id = value.get('continue_from')
        page = pages.get(page_id) if isinstance(page_id, str) else None
        if page and self._standard_queue(page['provider'], page['query'], 'standard_discover', offset=page['offset']):
            s['standard_page_only'] = True
            s['phase'] = 'standard_discover'
        elif not selected or value.get('search_by_topic') is True:
            # Exhaustion of the actual query plan and the evidence signature stop repeated searches.
            s['phase'] = 'standard_discover'
        else:
            s['phase'] = 'answer'

    def _recalled_place(self, record):
        """A remembered place can follow its work, with the original edition still named."""
        return next((candidate for candidate in self.state['candidates']
                     if candidate.get('source') != 'bibliographic_discovery' and candidate.get('locator')
                     and self._recalled_identity(candidate, record)), None)

    def _compose_standard(self):
        from .refcheck import describe, _fold
        chosen = self.chosen()
        status = self.state.get('status', 'running')
        stopped = ('The check stopped early: ' + self.state.get('stop_reason', status) + '\n\n'
                   if status not in ('answered', 'partial', 'running') else '')
        if not chosen:
            out = ['No suitable scholarly reference was confirmed in this bounded search.']
            if self.state.get('standard_unresolved'):
                out.append('The returned records did not adequately support the requested scope.')
            failures = self.state.get('standard_provider_errors') or {}
            if failures:
                out.append('Unavailable sources: ' + '; '.join(provider + ': ' + error for provider, error in failures.items()) + '.')
            out.append('The search log retains the attempted candidates and queries; an unchecked title or Wikipedia page was not substituted.')
            return stopped + '\n\n'.join(out)
        author = self.state.get('standard_author')
        if author:
            chosen.sort(key=lambda candidate: candidate['verdict']['record'].get('published') or '', reverse=True)
        out = ['Matching records for ' + author + ' (ordered by first submission date where available):'] if author else []
        for index, candidate in enumerate(chosen, 1):
            verdict = candidate['verdict']
            record = verdict.get('record') or {}
            source = {**candidate, **{key: record.get(key) or '' for key in ('authors', 'title', 'year')}} if record else candidate
            suitability = candidate.get('suitability') or {}
            heading = ('Unverified recalled lead: ' if not record else
                       'Reference lead (scope unconfirmed): ' if suitability.get('coverage') != 'supported'
                       else 'Suggested reference: ')
            if len(chosen) > 1:
                heading = str(index) + '. ' + heading
            out.append(heading + '**' + describe(source) + '**.')
            if candidate.get('locator'):
                # A recalled place is never read: the answer says so, whatever the model wrote.
                out.append('By memory, I think it is in **' + candidate['locator'] + '** (not checked in the text).')
            if not record:
                out.append('Unverified suggestion from model recall; no bibliographic record was confirmed by the lookup.')
                continue
            recalled_year = candidate.get('locator_year') or candidate.get('year')
            if candidate.get('locator') and record.get('year') and recalled_year and str(record['year']) != str(recalled_year):
                out.append('That place was recalled for the ' + str(recalled_year) + ' edition; the record is dated '
                           + str(record['year']) + ', and numbering can differ between editions.')
            if author:
                out.append('Identifier: ' + record['identifier'])
                if record.get('published'):
                    out.append('First submitted: ' + record['published'])
                if record.get('updated') and record['updated'] != record.get('published'):
                    out.append('Last revised: ' + record['updated'])
                if record.get('retrieved_at'):
                    out.append('Metadata retrieved: ' + record['retrieved_at']
                               + (' (cached)' if record.get('cached') else ''))
                if not (self.literature and self.literature.online) or record.get('stale_cache'):
                    out.append('Current recency was not checked online; cached metadata may be out of date.')
                if record.get('abstract'):
                    out.append('Indexed abstract' + (' (truncated)' if record.get('abstract_truncated') else '')
                               + ': ' + record['abstract'])
            normal = lambda title: re.findall(r'\w+', _fold(title))
            if normal(record['title']) != normal(candidate['title']):
                out.append('The title is taken from the matching bibliographic record and differs from model recall.')
            if record.get('publisher'):
                out.append('Publisher in the bibliographic record: ' + record['publisher'] + '.')
            elif record.get('venue'):
                out.append('Published in: ' + record['venue'] + '.')
            if suitability.get('basis') == 'indexed_description' and suitability.get('reason'):
                out.append('Relevance assessment from the indexed description: ' + suitability['reason'])
                if record.get('description_source_url') and record['description_source_url'] != record.get('url'):
                    out.append('Indexed description source: ' + record['description_source_url'])
            elif not suitability:
                out.append('The bibliographic record was located; relevance was not assessed before the check stopped.')
            elif suitability:
                out.append('Relevance is a lead based on the title and bibliographic metadata; detailed coverage remains unverified.')
            if suitability.get('limitations'):
                out.append('Scope limits: ' + suitability['limitations'])
            if record.get('year_kind') == 'catalog_first_publication':
                out.append('The year is the catalog work date; a particular edition was not identified.')
            if record.get('url'):
                out.append('Book or paper record: ' + record['url'])
        if self.state.get('standard_unresolved'):
            out.append('Part of the requested scope remains unconfirmed; see the source-specific limits above.')
        failures = self.state.get('standard_provider_errors') or {}
        if failures:
            out.append('Unavailable sources: ' + '; '.join(provider + ': ' + error for provider, error in failures.items()) + '.')
        if any(candidate['verdict'].get('record') for candidate in chosen):
            out.append('Bibliographic identity was checked for the linked records. Exact theorem statements, locations and hypotheses were not verified in the full text.')
        return stopped + '\n\n'.join(out)
