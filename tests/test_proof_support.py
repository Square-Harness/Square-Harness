# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A proof asks its coordinator for research on a single shared inference slot."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mathagent import refcheck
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

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.library = LiteratureTools(self.root, online=True)
        self.fixture_fetch = patch.object(LiteratureTools, '_fetch', side_effect=LiteratureError('Fixture source unavailable'))
        self.fixture_fetch.start()
        self.addCleanup(self.fixture_fetch.stop)
        self.question = 'Which source states reflexivity of equality?'
        self.ask = response(calls=[tool('request_evidence', kind='check', question=self.question)])
        self.approve = response(calls=[tool('submit_review', schema_version=3, explanation='Reflexivity applies.',
            issues=[], notes=[], task_status='proved', critical_dependencies=[
                {'claim': 'x equals itself.', 'provenance': 'standard', 'check': 'Reflexivity holds for each x.'}])])
        self.goal = 'Prove that every real x satisfies x = x.'
