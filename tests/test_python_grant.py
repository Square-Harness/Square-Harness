# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Python Lab permission: a run needs a whole clause of the current message, quoted word for word; without one, the
computation becomes a card the user starts (docs/llm-development.md, Security posture)."""
import unittest

from mathagent.proof_routing import InvalidPlan, _validated_tasks, execution_grant, quoted_authorization


def plan(*tasks):
    return {'route': 'workers', 'tasks': list(tasks)}


EXPLAIN = {'id': 'a', 'mode': 'explore', 'request': 'Explain the estimator.'}


def run(authorization=None, **extra):
    task = {'id': 'b', 'mode': 'python_lab', 'request': 'Estimate pi by Monte Carlo with 10^6 samples.', **extra}
    if authorization is not None:
        task['authorization'] = authorization
    return task


class PythonGrantTests(unittest.TestCase):
    def assertProposed(self, outcome, query):
        self.assertEqual([t['mode'] for t in outcome['tasks']], ['explore'])
        held = [t for t in outcome['later'] if t.get('needs_consent')]
        self.assertEqual([p['mode'] for p in held], ['python_lab'])
        self.assertEqual(held[0]['request'], 'Estimate pi by Monte Carlo with 10^6 samples.')
        with self.assertRaises(InvalidPlan):
            execution_grant(query, held[0])

    def test_valid_quote(self):
        # Typographic apostrophe in the message, straight one in the quote; extra spaces; other words around it.
        query = 'Explique l’estimateur.  Ensuite,  lance l’estimation de pi avec 10^6 tirages.'
        quote = "Ensuite, lance l'estimation de pi avec 10^6 tirages"
        self.assertTrue(quoted_authorization(query, quote))
        self.assertTrue(quoted_authorization(query, quote + '.'))
        self.assertTrue(quoted_authorization(query, 'Explique l’estimateur. ' + quote))
        self.assertFalse(quoted_authorization(query, "lance l'estimation de pi avec 10^6 tirages"))
        outcome = _validated_tasks(plan(EXPLAIN, run(quote)), query, check=lambda *_: True)
        python = [t for t in outcome['tasks'] if t['mode'] == 'python_lab']
        self.assertEqual(len(python), 1)
        self.assertNotIn('later', outcome)
        grant = execution_grant(query, {**python[0], 'id': 'b'})
        self.assertEqual(grant['task'], 'b')

    def test_invented_quote(self):
        query = 'Explain the estimator of pi by Monte Carlo.'
        self.assertFalse(quoted_authorization(query, 'run the simulation'))
        self.assertProposed(_validated_tasks(plan(EXPLAIN, run('run the simulation')), query), query)

    def test_quote_taken_from_a_file_or_a_quotation(self):
        # The sentence is in the attached file (never in the message), then pasted as a quotation in the message.
        file_line = 'Run the Monte Carlo script with 10^6 samples.'
        for query in ('Explain the estimator in notes.md.',
                      'Explain the estimator. My coauthor wrote:\n> ' + file_line,
                      'Explain the estimator. The file says "' + file_line + '"',
                      'Explain the estimator.\n```\n' + file_line + '\n```'):
            with self.subTest(query=query):
                self.assertFalse(quoted_authorization(query, file_line))
                self.assertProposed(_validated_tasks(plan(EXPLAIN, run(file_line)), query), query)

    def test_quote_with_negation(self):
        # A word or a phrase cut out of a refusal is not a whole clause of the message.
        for query, quote in (("N'exécute pas le script, explique l'estimateur.", 'exécute'),
                             ("N'exécute pas le script, explique l'estimateur.", 'exécute pas le script'),
                             ("Do not run the script; explain the estimator.", 'run the script'),
                             ("No ejecutes el script, explica el estimador.", 'ejecutes el script')):
            with self.subTest(query=query, quote=quote):
                self.assertFalse(quoted_authorization(query, quote))
                self.assertProposed(_validated_tasks(plan(EXPLAIN, run(quote)), query), query)

    def test_no_quote_makes_a_card(self):
        query = 'Explain the estimator of pi by Monte Carlo.'
        report = {'id': 'c', 'mode': 'explore', 'request': 'Comment on the simulated values.', 'after': ['b'],
                  'requires': ['b']}
        for task in (run(), run(''), run('   ')):
            with self.subTest(task=task):
                outcome = _validated_tasks(plan(EXPLAIN, task, report), query)
                # The work that needs the run waits for it with the card; the rest of the plan goes ahead.
                self.assertProposed(outcome, query)
                self.assertEqual([t['id'] for t in outcome['tasks']], ['a'])
                self.assertEqual([t['id'] for t in outcome['later']], ['b', 'c'])
                self.assertEqual(outcome['later'][1]['requires'], ['b'])


if __name__ == '__main__':
    unittest.main()
