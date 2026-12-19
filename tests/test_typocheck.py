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


class LanguageToolSwitch(unittest.TestCase):
    """LanguageTool runs only where the server switched it on, and the report names no program it did not use."""

    def _engine(self, monkey_env):
        import os, threading
        from unittest import mock
        from mathagent import languagetool
        check = _Check(['\\documentclass{article}', '\\begin{document}', 'The soluton is smooth.', '\\end{document}'])
        check.emit, check._mutex, check._save = (lambda *a: None), threading.Lock(), (lambda: None)
        check._line_languages = lambda: [None, None, 'en', None]
        check._keep = lambda: (set(), [])
        check._reads = lambda: [(3, 3)]
        check.state['typo_lanes'] = None  # made as a job makes it (_lanes_state)
        with mock.patch.dict(os.environ, monkey_env, clear=False), \
                mock.patch.object(languagetool, 'unavailable', return_value=''), \
                mock.patch.object(languagetool, 'languages', return_value=['en']), \
                mock.patch.object(languagetool, 'check', side_effect=AssertionError('LanguageTool was called')) as called, \
                mock.patch.object(typolint, 'speller', return_value=None):
            try:
                check._engine_job()()
            except AssertionError:
                pass
        return check, called

    def test_off_by_default_even_when_installed(self):
        check, called = self._engine({languagetool_switch(): ''})
        self.assertFalse(called.called)
        self.assertIsNone(check.state['typo_lanes']['engine']['tool'])
        self.assertEqual(check._unchecked_notes(), [])

    def test_switched_on_it_runs(self):
        _, called = self._engine({languagetool_switch(): 'on'})
        self.assertTrue(called.called)


def languagetool_switch():
    from mathagent import languagetool
    return languagetool.SWITCH


class TickBinding(unittest.TestCase):
    """A reply's rows get the action of a typo check's correction by what they show, wherever they stand."""

    REPORT_ROWS = {
        'a': [{'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 1, line 17', 'code': False}, {'text': 'allows to conclude', 'code': True},
                         {'text': 'allows us to conclude', 'code': True}]}],
        'b': [{'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 2, line 29', 'code': False}, {'text': 'an unique', 'code': True},
                         {'text': 'a unique', 'code': True}]}],
        'c': [{'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 2, line 40', 'code': False}, {'text': 'an unique', 'code': True},
                         {'text': 'a unique', 'code': True}]}]}

    def bind(self, content):
        from unittest import mock
        from mathagent.gui import store
        job = {'typo_rows': self.REPORT_ROWS, 'sources': [{'path': 'paper.tex'}]}
        state = {'children': [{'action': {'mode': 'typo_check'}, 'result': {'job_id': 'j', 'answer': ''}}]}
        item = {'role': 'assistant', 'content': content}
        with mock.patch.object(store, 'research_state', return_value=job):
            store._bind_typo_rows('/nowhere', state, [item])
        return item.get('typo_rows') or {}

    def test_rows_copied_without_the_box_column_reordered_and_cut(self):
        reply = ('The two corrections that matter most:\n\n| Where | Text | Fix |\n|---|---|---|\n'
                 '| line 29 | `an unique` | `a unique` |\n| line 17 | `allows to conclude` | `allows us to conclude` |\n')
        bound = self.bind(reply)
        self.assertEqual(sorted(bound), ['4', '5'])
        self.assertEqual(bound['5']['cells'][1]['text'], 'allows to conclude')
        self.assertEqual(bound['4']['cells'][0]['text'], 'Section 2, line 29')
        self.assertEqual(bound['4']['manuscript'], 'paper.tex')

    def test_a_changed_correction_is_not_bound(self):
        reply = '| Place | Text | Suggested |\n|---|---|---|\n| line 17 | `allows to conclude` | `allows one to conclude` |\n'
        self.assertEqual(self.bind(reply), {})

    def test_the_same_words_at_two_places_need_the_place(self):
        unnamed = '| Text | Suggested |\n|---|---|\n| `an unique` | `a unique` |\n'
        self.assertEqual(self.bind(unnamed), {})
        named = '| Place | Text | Suggested |\n|---|---|---|\n| line 40 | `an unique` | `a unique` |\n'
        self.assertEqual(self.bind(named)['2']['cells'][0]['text'], 'Section 2, line 40')

    def test_prose_and_other_tables_are_left_alone(self):
        self.assertEqual(self.bind('Write "a unique" for "an unique" on line 29.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'), {})


class TickBindingTwoChecks(unittest.TestCase):
    """Two typo checks of one file in a conversation: their shared corrections are one action each."""

    def test_the_same_correction_from_two_checks_is_bound_to_the_latest(self):
        from unittest import mock
        from mathagent.gui import store
        row = {'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 1, line 20', 'code': False}, {'text': 'This prove that', 'code': True},
                         {'text': 'This proves that', 'code': True}]}
        jobs = {'old': {'typo_rows': {'h': [dict(row)]}, 'sources': [{'path': 'paper.tex'}], 'tag': 'old'},
                'new': {'typo_rows': {'h': [dict(row)]}, 'sources': [{'path': 'paper.tex'}], 'tag': 'new'}}
        chat = {'transcript': [{'role': 'route', 'mode': 'typo_check', 'job_id': 'old'}]}
        state = {'children': [{'action': {'mode': 'typo_check'}, 'result': {'job_id': 'new', 'answer': ''}}]}
        item = {'role': 'assistant', 'content': '| Place | Text | Suggested |\n|---|---|---|\n| line 20 | `This prove that` | `This proves that` |\n'}
        with mock.patch.object(store, 'research_state', side_effect=lambda root, job, verify=False: jobs[job]):
            store._bind_typo_rows('/nowhere', state, [item], chat)
        self.assertEqual(list(item['typo_rows']), ['2'])

    def test_one_correction_of_two_files_is_left_unbound(self):
        from unittest import mock
        from mathagent.gui import store
        row = lambda: {'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
                       'cells': [{'text': 'Section 1, line 20', 'code': False}, {'text': 'teh', 'code': True}, {'text': 'the', 'code': True}]}
        jobs = {'a': {'typo_rows': {'h': [row()]}, 'sources': [{'path': 'a.tex'}]},
                'b': {'typo_rows': {'h': [row()]}, 'sources': [{'path': 'b.tex'}]}}
        chat = {'transcript': [{'role': 'route', 'mode': 'typo_check', 'job_id': 'a'}, {'role': 'route', 'mode': 'typo_check', 'job_id': 'b'}]}
        item = {'role': 'assistant', 'content': '| Place | Text | Suggested |\n|---|---|---|\n| line 20 | `teh` | `the` |\n'}
        with mock.patch.object(store, 'research_state', side_effect=lambda root, job, verify=False: jobs[job]):
            store._bind_typo_rows('/nowhere', {}, [item], chat)
        self.assertNotIn('typo_rows', item)


class TickBindingOtherTables(unittest.TestCase):
    """Only a table row that shows a whole correction is bound: other tables and quoted text are left alone."""

    ROWS = {
        'f': [{'headers': ['Place', 'Formula', 'What may be wrong'], 'repeated': False,
               'cells': [{'text': 'Theorem 1, line 26', 'code': False}, {'text': '$h$', 'code': True},
                         {'text': 'The symbol $h$ is never defined.', 'code': False}]}],
        't': [{'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 1, line 3', 'code': False}, {'text': 'teh', 'code': True}, {'text': 'the', 'code': True}]}],
        'p': [{'headers': ['Place', 'Text', 'Suggested'], 'repeated': False,
               'cells': [{'text': 'Section 1, line 7', 'code': False}, {'text': 'norm $\\|x\\|$ are', 'code': True},
                         {'text': 'norm $\\|x\\|$ is', 'code': True}]}]}

    def bind(self, content):
        from unittest import mock
        from mathagent.gui import store
        job = {'typo_rows': self.ROWS, 'sources': [{'path': 'paper.tex'}]}
        state = {'children': [{'action': {'mode': 'typo_check'}, 'result': {'job_id': 'j', 'answer': ''}}]}
        item = {'role': 'assistant', 'content': content}
        with mock.patch.object(store, 'research_state', return_value=job):
            store._bind_typo_rows('/nowhere', state, [item])
        return item.get('typo_rows') or {}

    def test_a_notation_table_holding_a_flagged_formula_is_not_a_correction(self):
        self.assertEqual(self.bind('| Symbol | Meaning |\n|---|---|\n| `$h$` | the barrier height |\n'), {})

    def test_a_formula_row_is_bound_with_its_remark(self):
        report = '| Place | Formula | What may be wrong |\n|---|---|---|\n| Theorem 1, line 26 | `$h$` | The symbol $h$ is never defined. |\n'
        self.assertEqual(list(self.bind(report)), ['2'])

    def test_a_table_quoted_in_a_code_block_is_text(self):
        quoted = 'Here is the Markdown of a row:\n\n```markdown\n| Place | Text | Suggested |\n|---|---|---|\n| line 3 | `teh` | `the` |\n```\n'
        self.assertEqual(self.bind(quoted), {})
        indented = '    | line 3 | `teh` | `the` |\n'
        self.assertEqual(self.bind(indented), {})

    def test_a_checklist_and_a_before_after_table_of_other_words(self):
        other = '| Task | Owner | \u2610 |\n|---|---|---|\n| Fix teh typo | me | \u2610 |\n\n| Before | After |\n|---|---|\n| `hte` | `the` |\n'
        self.assertEqual(self.bind(other), {})

    def test_a_row_with_bars_as_the_report_writes_it(self):
        from mathagent import typocheck
        cells = self.ROWS['p'][0]['cells']
        line = '| ' + ' | '.join(typocheck.cell(c['text'], c['code']) for c in cells) + ' | \u2610 |'
        self.assertEqual(list(self.bind('| Place | Text | Suggested | \u2610 |\n|---|---|---|---|\n' + line + '\n')), ['2'])


class RuleStep(unittest.TestCase):
    """The rules propose what a reading of the words does not show, and nothing a reading corrects."""

    PAPER = ['\\documentclass{article}', '\\begin{document}',
             'The rate depends of the gap, and this gives a element of the the domain. it is more easier to see.',
             'This concludes the first part of the argument .',
             'We use a second order scheme for the flow.',
             '\\begin{equation}\\label{eq:a}', '  x = y', '\\end{equation}',
             '\\begin{equation}\\label{eq:a}', '  y = z', '\\end{equation}',
             'By \\eqref{eq:b} the bound holds.', '\\end{document}']

    def test_what_a_reading_corrects_has_no_rule(self):
        found = typolint.lint(self.PAPER, group=False)
        self.assertEqual([f for f in found if f['start_line'] == 3], [])

    def test_what_a_reading_does_not_show_is_found(self):
        rules = {f['rule'] for f in typolint.lint(self.PAPER, group=False)}
        self.assertLessEqual({'space-before-punctuation', 'phrase', 'duplicate-label', 'undefined-reference'}, rules)
