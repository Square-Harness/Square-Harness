# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The typo check's report rows and what its judging calls receive, without a model."""
import types
import unittest

from mathagent import typocheck, typolint


class _Base:
    def _hidden_presentation(self):
        return {i for i, c in enumerate(self.state['presentation']) if c.get('rejected')}


class _Check(typocheck.TypoLanes, _Base):
    """The typo check's own methods on a hand-made state."""

    def __init__(self, lines, state=None, agent=None):
        self.lines, self.agent = lines, agent or types.SimpleNamespace()
        self.state = {'presentation': [], 'typo_lanes': {'edits': [], 'words': {'candidates': []}}, **(state or {})}

    def _lines(self, sid):
        return self.lines

    def _lane_source(self):
        return 'sid', 'paper.tex'

    def _tex(self):
        return True

    def _place(self, sid, a, b):
        return f'line {a}'


def language(line, text, old, new):
    """A language correction of `old` on a line, as the second look keeps it."""
    edit = typocheck.engine_edit(text, line, text.index(old), len(old), new)
    return typocheck.TypoLanes._language_comment({**edit, 'end_line': line, 'votes': 1}, 'typo')


def candidate(lines, word, fix, language_code='en'):
    """A word of the word check, judged misspelled, with the places `typolint` finds for it."""
    src = typolint._Source(lines, True)
    places = [src.starts[n] + at for n, text in enumerate(lines) for at in range(len(text)) if text.startswith(word, at)]
    return {'word': word, 'language': language_code, 'places': places, 'count': len(places),
            'lines': sorted({src.line(o) for o in places}), 'suggestions': [], 'verdict': 'error', 'fix': fix}


class ReportRows(unittest.TestCase):
    def test_a_word_misspelled_at_several_places_is_a_row_of_the_word_and_its_correction(self):
        lines = ['The soluton is smooth.', 'Each soluton decays.']
        check = _Check(lines)
        item = check._word_comment(candidate(lines, 'soluton', 'solution'))
        row = check._table([item], 'sid', 'typos')[2]
        self.assertEqual((item['quote'], item['suggestion']), ('soluton', 'solution'))
        self.assertIn('2 places: lines 1, 2', row)
        self.assertNotIn('is smooth', row.split('|')[2])

    def test_a_word_misspelled_twice_on_one_line_names_both_places(self):
        lines = ['The soluton and the other soluton agree.']
        check = _Check(lines)
        item = check._word_comment(candidate(lines, 'soluton', 'solution'))
        self.assertEqual((item['quote'], item['suggestion']), ('soluton', 'solution'))
        self.assertTrue(check._places_of(item, 'sid').startswith('2 places: line 1'))

    def test_a_repeated_correction_shows_the_changed_words_not_the_first_place(self):
        lines = ['Then the functions is bounded.', 'Hence the functions is continuous.']
        rows = typocheck.grouped([language(n, text, 'is', 'are') for n, text in enumerate(lines, 1)], lines)
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['quote'], rows[0]['suggestion'], rows[0]['lines']), ('is', 'are', [1, 2]))

    def test_the_same_mistake_twice_on_one_line_stays_two_rows(self):
        line = 'The map are linear and the form are bounded.'
        first, second = line.index('are'), line.rindex('are')
        items = []
        for at in (first, second):
            edit = typocheck.engine_edit(line, 1, at, 3, 'is')
            items.append(typocheck.TypoLanes._language_comment({**edit, 'end_line': 1, 'votes': 1}, 'typo'))
        rows = typocheck.grouped(items, [line])
        self.assertEqual(len(rows), 2)
        self.assertNotEqual(rows[0]['quote'], rows[1]['quote'])

    def test_every_place_of_a_long_list_is_written(self):
        check = _Check([])
        item = {'start_line': 1, 'end_line': 1, 'lines': list(range(1, 121)), 'quote': 'x', 'suggestion': 'y', 'lane': 'words'}
        row = check._table([item], 'sid', 'typos')[2]
        self.assertIn('120 places:', row)
        self.assertIn(', 119, 120 |', row)
        self.assertNotIn('…', row.split('|')[1])

    def test_a_long_correction_is_written_whole(self):
        check = _Check([])
        quote = ' '.join(f'word{n}' for n in range(60))
        item = {'start_line': 1, 'end_line': 1, 'quote': quote, 'suggestion': quote + ' more', 'lane': 'language'}
        row = check._table([item], 'sid', 'typos')[2]
        self.assertIn(quote + ' more', row)
        self.assertNotIn('…', row)


class HiddenRows(unittest.TestCase):
    def test_a_word_judged_in_one_language_does_not_hide_a_correction_elsewhere(self):
        lines = ['The map is continu on the set.', '', 'La fonction est continu sur cet ensemble.']
        judged = candidate(lines[:1], 'continu', 'continuous')
        elsewhere = language(3, lines[2], 'continu', 'continue')
        there = language(1, lines[0], 'continu', 'continuous')
        check = _Check(lines, {'presentation': [there, elsewhere],
                               'typo_lanes': {'edits': [], 'words': {'candidates': [judged]}}})
        self.assertEqual(check._hidden_presentation(), {0})


class Notes(unittest.TestCase):
    def test_notes_are_read_from_the_agent_and_never_kept_in_the_job(self):
        agent = types.SimpleNamespace(notes_context='NOTES\nkeep the spelling', notes_gate=lambda: False, typo_words='')
        check = _Check([], {'typo_words': ''}, agent)
        self.assertIn('keep the spelling', check._judge_notes())

    def test_notes_switched_off_leave_the_next_call_and_a_resumed_job(self):
        off = []
        agent = types.SimpleNamespace(notes_context='NOTES\nkeep the spelling', notes_gate=lambda: bool(off), typo_words='')
        check = _Check([], {'typo_words': '', 'typo_notes': 'NOTES\nkept by an earlier version'}, agent)
        self.assertIn('keep the spelling', check._judge_notes())
        self.assertNotIn('typo_notes', check.state)
        off.append(True)
        self.assertEqual(check._judge_notes(), '')
        self.assertEqual(agent.notes_context, '')
        resumed = _Check([], {'typo_words': '', 'typo_notes': 'NOTES\nkept by an earlier version'},
                         types.SimpleNamespace(notes_context='', typo_words=''))
        self.assertEqual(resumed._judge_notes(), '')


if __name__ == '__main__':
    unittest.main()
