# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A proof asks its coordinator for research on a single shared inference slot."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mathagent import litreview, refcheck
from mathagent.agent import Agent
from mathagent.literature import LiteratureError, LiteratureTools
from mathagent.proof import ProofRunner
from mathagent.proof_support import complete_proof_evidence
from mathagent.tools import Workspace
from test_research import FakeClient, response, tool


class SupportTests(unittest.TestCase):
    def test_reference_handoff_can_quote_the_target_but_private_outbound_searches_cannot(self):
        url = 'https://stacks.math.columbia.edu/tag/09HX'
        goal = ('Show that every finite subgroup of the multiplicative group of a field is cyclic. Ask the '
                'coordinator for a focused reference check of the Stacks Project, Fields, Lemma 9.17.1 '
                f'(Tag 09HX, {url}). Explain whether the lemma applies here.')
        question = (f'Please check the exact statement and proof of the Stacks Project, Fields, Lemma 9.17.1 '
                    f'(Tag 09HX, {url}). In particular, state its hypotheses and conclusion, and whether it '
                    'applies verbatim to every finite subgroup of the multiplicative group of an arbitrary field. '
                    'Report any differences or additional assumptions.')
        secret = 'Our private computation has an unpublished exceptional case on the final branch'
        Path(self.root, 'manuscript.txt').write_text(secret)
        transport = FakeClient([response(calls=[tool('request_evidence', kind='check', question=question)])])
        parent = ProofRunner(Agent(transport, Workspace(self.root, literature=self.library), ctx=16384), evidence_coordinator=True)
        waiting = parent.start(goal, source_files=['manuscript.txt'], max_tokens=12000, max_predict=1024, verify_tokens=1024)
        self.assertEqual(waiting['status'], 'waiting_for_evidence')
        # Capture the real child binding at admission; exercise its actual HTTP path with a fake source transport.
        with patch.object(refcheck.CheckRunner, 'start', autospec=True, side_effect=KeyboardInterrupt) as admit:
            with self.assertRaises(KeyboardInterrupt):
                complete_proof_evidence(parent, waiting)
        child, submitted = admit.call_args.args
        self.assertEqual(submitted, question)
        lib = child.literature
        self.fixture_fetch.stop()  # Exercise the native policy and replace only its final GET transport below.
        def reply(address, headers, size):
            if address.endswith('/robots.txt'):
                return 200, {}, b'User-agent: *\nAllow: /'
            if address == url:
                return 200, {'content-type': 'text/plain'}, b'An explicitly supplied public theorem locator.'
            raise AssertionError(f'Unexpected outbound URL {address}')
        with patch.object(lib, '_request_once', side_effect=reply) as wire:
            opened = lib.open_paper(url)
            self.assertIn('public theorem locator', lib.read_paper(opened['document_id'])['passage'])
            prior = (wire.call_count, lib.stats['requests'])
            for work in (lambda: lib.crossref(query=secret), lambda: lib.arxiv_search(secret),
                         lambda: lib.open_paper('https://example.org/' + secret.replace(' ', '-'))):
                with self.assertRaisesRegex(LiteratureError, 'private source text'):
                    work()
            self.assertEqual((wire.call_count, lib.stats['requests']), prior)
        private_redirect = 'https://example.org/' + secret.replace(' ', '-')
        with patch.object(lib, '_request_once', return_value=(302, {'location': private_redirect}, b'')) as wire:
            with self.assertRaisesRegex(LiteratureError, 'private source text'):
                lib._fetch('https://example.org/start', _robots=False)
            self.assertEqual([call.args[0] for call in wire.call_args_list], ['https://example.org/start'])

    def test_a_proof_cannot_start_a_literature_review(self):
        survey = response(calls=[tool('request_evidence', kind='literature', question=self.question)])
        answer = response('Equality is reflexive, so x = x for every real x.')
        with patch.object(litreview.ReviewRunner, '_start_review', side_effect=AssertionError('A review was started')):
            # A new request is refused in the same turn: the proof neither pauses nor starts a review.
            transport = FakeClient([survey, answer, self.approve])
            runner = ProofRunner(Agent(transport, Workspace(self.root, literature=self.library), ctx=16384), evidence_coordinator=True)
            result = complete_proof_evidence(runner, runner.start(self.goal, max_tokens=12000, max_predict=1024, verify_tokens=1024))
            self.assertEqual(result['status'], 'candidate_complete', result)
            offered = next(s for s in transport.requests[0]['tools'] if s['function']['name'] == 'request_evidence')
            self.assertEqual(offered['function']['parameters']['properties']['kind']['enum'], ['check'])
            refused = [runner.turns.read(e['result']) for e in runner.state['evidence'] if e['name'] == 'request_evidence']
            self.assertEqual(len(refused), 1)
            self.assertIn('literature review is unavailable', refused[0])
            # A request saved while waiting by an earlier version is answered as unavailable on resume.
            transport = FakeClient([self.ask, answer, self.approve])
            runner = ProofRunner(Agent(transport, Workspace(self.root, literature=self.library), ctx=16384), evidence_coordinator=True)
            waiting = runner.start(self.goal, max_tokens=12000, max_predict=1024, verify_tokens=1024)
            self.assertEqual(waiting['status'], 'waiting_for_evidence')
            runner.state['evidence_request']['kind'] = 'literature'
            runner._save()
            waiting['evidence_request'] = dict(runner.state['evidence_request'])
            served = []
            with patch.object(refcheck.CheckRunner, 'start', side_effect=AssertionError('A check was started')):
                result = complete_proof_evidence(runner, waiting, on_request=lambda request: served.append(request and request['kind']))
            self.assertEqual(served, ['literature', None])  # The display is told what is served, then that it ended.
            self.assertEqual(result['status'], 'candidate_complete', result)
            receipt = json.loads(runner.turns.read(runner.state['evidence'][0]['result']))
            self.assertEqual(receipt['result']['status'], 'unavailable')
            self.assertNotIn('job_id', receipt['result'])

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.library = LiteratureTools(self.root, online=True)
        self.library.restriction = 'none'
        self.fixture_fetch = patch.object(LiteratureTools, '_fetch', side_effect=LiteratureError('Fixture source unavailable'))
        self.fixture_fetch.start()
        self.addCleanup(self.fixture_fetch.stop)
        self.question = 'Which source states reflexivity of equality?'
        self.ask = response(calls=[tool('request_evidence', kind='check', question=self.question)])
        self.approve = response(calls=[tool('submit_review', schema_version=3, explanation='Reflexivity applies.',
            issues=[], notes=[], execution_claims=[], task_status='proved', critical_dependencies=[
                {'claim': 'x equals itself.', 'provenance': 'standard', 'check': 'Reflexivity holds for each x.'}])])
        self.goal = 'Prove that every real x satisfies x = x.'
