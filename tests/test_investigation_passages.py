# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Exercise source reuse at the Investigate worker boundary, with scripted model and paper contents."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from threading import Event, RLock
from unittest.mock import Mock, patch

from mathagent import briefs, cli
from mathagent.agent import Agent
from mathagent.assistant_budget import BudgetClient
from mathagent.gui import store
from mathagent.investigation import Investigation
from mathagent.ledger import ProofStore
from mathagent.literature import LiteratureTools
from mathagent.litreview import ReviewRunner
from mathagent.tools import Workspace
from mathagent.workers import run_worker
from test_research import FakeClient, response, tool


GENERIC = 'For a residual set of parameters, consecutive distinct levels are at least one apart.'
SIMPLE = 'At parameters in class S, every level is simple.'
UNRELATED = 'A theorem from a different conversation with an incompatible family of levels.'
GOAL = 'Determine what the sources imply about gaps between levels in this family.'


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def ask(question):
    return response(calls=[tool('request_evidence', kind='literature', question=question)])


class InvestigationPassages(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.chat = store.create_chat(self.root, 'free')
        self.library = LiteratureTools(self.root, online=True)
        # No fixture can silently use a real source provider.
        wire = patch.object(LiteratureTools, '_request_once', side_effect=AssertionError('Unexpected network request'))
        wire.start()
        self.addCleanup(wire.stop)
        self.parent = Investigation.__new__(Investigation)
        self.parent._state_lock = RLock()
        self.parent._save = Mock()
        self.targets = [
            {'id': 't1', 'mode': 'literature', 'after': []},
            {'id': 't2', 'mode': 'literature', 'after': []},
            {'id': 't3', 'mode': 'prove', 'effort': 'high', 'claim': 'target',
             'objective': GOAL, 'after': ['t1']},
        ]
        self.limits = {'tokens': 60000, 'input_tokens': 1000000, 'seconds': 120, 'requests': 50, 'tries': 1}
        self.parent.state = {'id': 'assistant-example', 'actions': 0, 'query': GOAL, 'files': [],
                             'children': [], 'index_view': briefs.freeze_view(self.root, self.chat),
                             'investigation': {'id': 'plan-example', 'chat_id': self.chat['id'], 'phase': 'running',
                                               'target': {'statement': GOAL}, 'plan': {'tasks': self.targets},
                                               'allowances': {'t3': self.limits}, 'tasks': {}}}
        self.generic = self.paper('The gap theorem', GENERIC)
        self.simple = self.paper('Simple levels on S', SIMPLE)
        self.foreign = self.paper('Another family', UNRELATED)
        foreign_chat = store.create_chat(self.root, 'free')
        self.publish(self.chat, self.generic)
        self.publish(self.chat, self.simple)
        self.publish(foreign_chat, self.foreign)
        self.slots = self.parent.inv['tasks']
        self.slots.update(t1={'mode': 'literature', 'status': 'complete', 'job_id': self.generic['job']},
                          t2={'mode': 'literature', 'status': 'running', 'job_id': self.simple['job']},
                          t3={'mode': 'prove', 'status': 'pending'})
        self.approve = response(calls=[tool('submit_review', schema_version=3,
            explanation='The answer preserves the stated scope.', issues=[], notes=[], task_status='proved',
            critical_dependencies=[{'claim': 'The statement concerns distinct levels.', 'provenance': 'standard',
                                    'check': 'The conclusion keeps the same convention.'}])])

    def paper(self, title, passage, *, url=None, tail=('A line outside the recorded reading range.',)):
        doc = 'doc-' + digest(title)[:24]
        text = '\n'.join((title, passage, *tail))
        url = url or 'https://example.org/papers/' + doc
        self.library._write(('documents', doc + '.txt'), text)
        self.library._write(('documents', doc + '.json'), json.dumps(
            {'document_id': doc, 'text_sha256': digest(text), 'source_url': url,
             'extractor': 'text/plain', 'title': title}))
        return {'title': title, 'doc': doc, 'passage': passage, 'url': url}

    def supply_review(self, runner, paper):
        runner.state.update(status='partial', stop_reason='The supplied reading covers one theorem.',
                            references=[{'n': 1, 'title': paper['title'], 'read': 'full_text', 'url': paper['url']}],
                            cards={'1': {'mode': 'full_text', 'passages': {'L2-L2': paper['passage']}}},
                            documents={'1': {'document_id': paper['doc'], 'extractor': 'text/plain'}})
        runner._save()

    def publish(self, chat, paper):
        # Create the predecessor through the native review store; replace its external search with fixed evidence.
        agent = Agent(FakeClient([]), Workspace(self.root, literature=self.library), ctx=32768)
        review = ReviewRunner(agent)
        with patch.object(ReviewRunner, '_run', lambda runner: self.supply_review(runner, paper)):
            review.start_companion('Locate the precise result from ' + paper['title'])
        paper['job'] = review.state['id']
        store.append_items(self.root, chat['id'], [{'role': 'route', 'mode': 'literature',
                           'status': 'done', 'job_id': paper['job']}])

    def assessment(self, paper, *, coverage='sufficient', gap='', locator='L2-L2', quote=None):
        citation = {'document_id': paper['doc'], 'locator': locator}
        if quote is not None:
            citation['quote'] = quote
        return response(json.dumps({'scope': 'specific', 'coverage': coverage,
            'answer': paper['passage'], 'hypotheses': 'The bound applies only on the stated class.',
            'missing': gap, 'citations': [citation]}))

    def prove(self, replies):
        client = FakeClient(replies)
        workspace = Workspace(self.root, literature=self.library)
        self.parent.agent = Agent(client, workspace, ctx=32768, predict=2048)
        budget = BudgetClient(client, concurrency=1, max_tokens=75000, max_seconds=120)
        host = Mock(root=self.root, chat_id=self.chat['id'], online=True, cancel=Event(), args=cli.parser().parse_args([]))
        host.args.proof_solve_tokens = host.args.proof_verify_tokens = 4096
        host.check_files.return_value = []
        host.project_context.return_value = ''
        host.engine.return_value = Agent(client, workspace, ctx=32768, predict=2048)
        child = self.parent._make_child(self.targets[-1], self.slots['t3'])
        result = run_worker(host, self.parent, budget, child['action'], child, self.parent._save)
        self.assertEqual(result['status'], 'candidate_complete', result)
        native = ProofStore.load(self.root, result['job_id'])
        retained = [(e, json.loads(native.read_artifact(e['result']))) for e in native.state['evidence']
                    if e['name'] == 'request_evidence']
        return native, retained, client.requests

    def test_fabricated_locator_and_foreign_source_cannot_close_either_request(self):
        fresh = self.paper('Additional source', 'This additional construction resolves only the exceptional example.')
        replies = [ask('What lower bound is stated for generic parameters?'), self.assessment(self.generic, locator='L7-L8'),
                   response('The report describes a restricted example.'),
                   ask('Which inequality for the residual parameters does the source actually establish?'),
                   self.assessment(self.foreign), self.approve]
        with patch.object(ReviewRunner, '_run', lambda runner: self.supply_review(runner, fresh)):
            _, receipts, _ = self.prove(replies)
        for _, receipt in receipts:
            result = receipt['result']
            self.assertEqual(result['kind'], 'literature')
            self.assertEqual(result['passage_assessment']['citations'], [])
            self.assertNotEqual(result['passage_assessment']['coverage'], 'sufficient')
            self.assertEqual([s['content'] for s in receipt['primary_sources']], [fresh['passage']])
