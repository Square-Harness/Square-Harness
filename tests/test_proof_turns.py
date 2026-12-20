# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import json
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from mathagent.agent import Agent
from mathagent.literature import LiteratureTools
from mathagent.proof import ProofRunner
from mathagent.proof_tools import ProofDesk
from mathagent.tools import Workspace
from test_gui import APPROVAL, PROOF
from test_research import FakeClient, response, tool


def search_workspace(root):
    library = LiteratureTools(root)
    library.restriction = 'none'
    return Workspace(root, literature=library)


class ProofTurnTests(unittest.TestCase):
    def test_truncated_surplus_turn_finishes_the_same_role_and_attempt(self):
        read = tool('search_papers', query='example')
        limited_solver = response(complete=False, count=450)
        limited_solver[0]['message']['thinking'] = 'solver-only unfinished calculation'
        limited_review = response('{"schema_version":', complete=False, count=400)
        client = FakeClient([response(calls=[read], count=750), limited_solver, response(PROOF, count=300),
                             response(calls=[read], count=500), limited_review, response(json.dumps(APPROVAL))])
        with TemporaryDirectory() as root:
            agent = Agent(client, search_workspace(root), ctx=16384)
            runner = ProofRunner(agent)
            def pause_after_journal(kind, value):
                if kind == 'end' and len(runner.state['calls']) == 2:
                    raise KeyboardInterrupt
            runner.emit = pause_after_journal
            with patch.object(runner.turns.desk, 'execute', return_value='{"results": []}'):
                paused = runner.start('Show x=x.', max_predict=1200, verify_tokens=1200, max_tokens=3600, max_rounds=1)
            self.assertEqual(paused['status'], 'paused')
            self.assertIsNone(paused['initial_candidate'])
            runner = ProofRunner(agent)
            with patch.object(runner.turns.desk, 'execute', return_value='{"results": []}'):
                out = runner.resume(paused['id'])
            self.assertEqual(out['status'], 'candidate_complete', out['stop_reason'])
            self.assertEqual((out['rounds_started'], len(runner.state['candidates']), len(runner.state['reviews'])), (1, 1, 1))
            self.assertEqual([c['reserved_tokens'] for c in runner.state['calls']], [1200, 450, 1200, 1200, 400, 1200])
            for limited, final in [(1, 2), (4, 5)]:
                self.assertTrue(runner.state['calls'][limited]['evidence_surplus_limited'])
                self.assertNotIn('tools', client.requests[final])
                self.assertIn('-final', runner.state['calls'][final]['key'])
            self.assertIn('solver-only unfinished calculation', json.dumps(client.requests[2]))
            self.assertNotIn('solver-only unfinished calculation', json.dumps(client.requests[3:]))
            self.assertIn('task_status', client.requests[5]['format']['properties'])

    def test_one_search_runs_several_queries_merges_them_and_preserves_formulas(self):
        asked = []

        def catalogue(library, provider, query, limit, recent=False, offset=0):
            asked.append(query)
            shared = {'title': 'Heat kernel bounds on manifolds', 'doi': '10.1000/shared',
                      'authors': ['A. One', 'B. Two', 'C. Three', 'D. Four', 'E. Five'], 'abstract': 'word ' * 200}
            return [shared, {'title': 'Only for ' + query, 'doi': '10.1000/' + str(len(asked))}]
        with TemporaryDirectory() as root:
            desk = ProofDesk(Agent(FakeClient([]), Workspace(root), ctx=16384))
            with patch.object(LiteratureTools, '_search', autospec=True, side_effect=catalogue):
                reply = json.loads(desk.execute('search_papers', {'provider': 'crossref', 'queries': [
                    'heat kernel upper bound', 'L^2 estimates Tr(A) C', r'u \\in H^1 Sobolev embedding',
                    'E(u) = E(v) energy', 'heat kernel  upper bound']}))
        # The provider decides how to handle notation. A repeated query runs once.
        self.assertEqual(asked, ['heat kernel upper bound', 'L^2 estimates Tr(A) C',
                                 r'u \\in H^1 Sobolev embedding', 'E(u) = E(v) energy'])
        self.assertEqual([s.get('records') for s in reply['searches']], [2, 2, 2, 2])
        self.assertEqual([r['doi'] for r in reply['results']],
                         ['10.1000/shared', '10.1000/1', '10.1000/2', '10.1000/3', '10.1000/4'])
        self.assertEqual(reply['results'][0]['found_by'], [0, 1, 2, 3])
        self.assertEqual(reply['results'][0]['authors'][-1], 'et al.')
        self.assertLessEqual(len(reply['results'][0]['abstract']), 301)

    def test_a_new_attempt_and_the_reviewer_see_the_searches_already_made(self):
        search = tool('search_papers', queries=['heat kernel upper bound'], provider='crossref')
        issue = {**APPROVAL, 'task_status': 'incomplete', 'issues': [
            {'location': 'second sentence', 'kind': 'missing_justification', 'evidence': 'Reflexivity is not stated.'}]}
        client = FakeClient([response(calls=[search]), response(PROOF), response(json.dumps(issue)),
                             response(PROOF), response(json.dumps(APPROVAL))])
        records = [{'title': 'Heat kernel bounds on manifolds', 'doi': '10.1000/shared'}]
        with TemporaryDirectory() as root:
            runner = ProofRunner(Agent(client, search_workspace(root), ctx=16384))
            with patch.object(LiteratureTools, '_search', return_value=records):
                out = runner.start('Show x=x.', max_predict=1200, verify_tokens=1200, max_tokens=12000, max_rounds=2)
        self.assertEqual(out['status'], 'candidate_complete', out['stop_reason'])
        self.assertEqual(out['rounds_started'], 2)
        log = 'Searches already made in this proof'
        line = 'E1 (attempt 1, solver) crossref: heat kernel upper bound → 1 records'
        # The solver's own next turn has the search in its history; the reviewer and the repair attempt get the log.
        self.assertNotIn(log, json.dumps(client.requests[:2], ensure_ascii=False))
        for request in (client.requests[2], client.requests[3]):
            text = json.dumps(request['messages'], ensure_ascii=False)
            self.assertIn(log, text)
            self.assertIn(line, text)
            self.assertIn('Heat kernel bounds on manifolds', text)
