# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The Proof of a famous open problem offered under a reply: whether the next request accepts it is the routing step's
answer (accepts_offer), never a comparison of words, and an accepted offer proves the statement offered."""
import copy
import json
from types import SimpleNamespace
import unittest

from mathagent.mode_calls import ModeOrchestrator
from mathagent.proof_routing import route_request

OFFERED = 'Prove the twin prime conjecture.'


class Client:
    def __init__(self, decision):
        self.decision, self.payloads = decision, []

    def stream(self, payload):
        self.payloads.append(copy.deepcopy(payload))
        yield {'message': {'content': json.dumps(self.decision)}, 'done': True, 'done_reason': 'stop',
               'eval_count': 20, 'prompt_eval_count': 200}


def decision(**extra):
    return {'route': 'prove', 'effort': 'high', 'tasks': [], 'reason': 'The user asks for the proof.',
            'open_problem': False, **extra}


class RoutingTests(unittest.TestCase):
    def route(self, client, query, **kwargs):
        return route_request(client, 'model', query, ctx=65536, **kwargs)

    def test_the_offer_is_shown_and_its_acceptance_kept(self):
        client = Client(decision(accepts_offer=True))
        routed = self.route(client, 'Yes, start it.', proof_offer=OFFERED)
        self.assertIs(routed['accepts_offer'], True)
        material = json.loads(client.payloads[0]['messages'][-1]['content'])
        self.assertEqual(material['open_proof_offer'], OFFERED)

    def test_another_open_problem_does_not_accept_the_offer(self):
        # It shares words with the offer ("prime", "conjecture"): only the routing step's answer counts.
        routed = self.route(Client(decision(open_problem=True, accepts_offer=False)),
                            'Prove the Goldbach conjecture on primes instead.', proof_offer=OFFERED)
        self.assertNotIn('accepts_offer', routed)
        self.assertIs(routed['open_problem'], True)

    def test_no_offer_no_acceptance(self):
        client = Client(decision(accepts_offer=True))
        self.assertNotIn('accepts_offer', self.route(client, 'Prove that 2 is prime.'))
        self.assertNotIn('open_proof_offer', json.loads(client.payloads[0]['messages'][-1]['content']))


class AcceptedOfferTests(unittest.TestCase):
    def orchestrator(self, accepted):
        parent = ModeOrchestrator.__new__(ModeOrchestrator)
        parent.agent = SimpleNamespace(client=SimpleNamespace())
        parent.required_mode, parent.required_effort = None, None
        parent.state = {'id': 'turn', 'query': 'Yes, start it.', 'files': [], 'history': [], 'children': [], 'proof_routing_required': True,
                        'proof_offer': {'request': OFFERED, 'files': [], 'effort': 'high'},
                        'proof_routing': {'status': 'complete', **decision(), **({'accepts_offer': True} if accepted else {})}}
        parent._save = lambda *args, **kwargs: None
        parent.emit = lambda *args, **kwargs: None
        return parent

    def test_a_handoff_after_an_accepted_offer_proves_the_offered_statement(self):
        assistant, _ = self.orchestrator(True)._handoff('Preparation input too large.')
        self.assertEqual(assistant['tool_calls'][0]['function']['arguments']['request'], OFFERED)

    def test_a_handoff_without_acceptance_proves_the_request_as_written(self):
        assistant, _ = self.orchestrator(False)._handoff('Preparation input too large.')
        self.assertEqual(assistant['tool_calls'][0]['function']['arguments']['request'], 'Yes, start it.')


if __name__ == '__main__':
    unittest.main()
