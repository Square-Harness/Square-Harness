# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The guide the Assistant reads about Square Harness, and the questions it answers while its turn runs (Ask now)."""
import copy
import json
import threading
import time
from types import SimpleNamespace
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from mathagent import orchestrator, self_knowledge
from mathagent.gui import aside, store
from tests.test_gui import GuiCase, MODEL, text

QUESTION = 'Which part of the proof is being checked?'


def is_aside(request):
    messages = request.get('messages') or [{}]
    return 'ASIDE. Work is still running' in messages[0].get('content', '') or \
        'STATE OF THE RUNNING TURN' in messages[-1].get('content', '')


class GuideTests(unittest.TestCase):
    def test_sections_come_from_the_guide(self):
        self.assertIn('The skills', self_knowledge.topics())
        self.assertTrue(self_knowledge.identity().startswith('Square Harness is'))
        self.assertIn('| Prove |', self_knowledge.skills_table())
        self.assertNotIn('\n\n', self_knowledge.skills_table())

    def test_a_section_is_read_in_bounded_parts(self):
        first = self_knowledge.read('Write-up')
        self.assertGreater(first['parts'], 1)
        whole = [self_knowledge.read('Write-up', part)['text'] for part in range(1, first['parts'] + 1)]
        self.assertTrue(all(0 < len(part) <= self_knowledge.PART_CHARS for part in whole))
        self.assertEqual(' '.join('\n'.join(whole).split()), ' '.join(self_knowledge.sections()['Write-up'].split()))
        self.assertEqual(self_knowledge.read('the skills')['section'], 'The skills')
        with self.assertRaisesRegex(ValueError, 'The sections are'):
            self_knowledge.read('No such section')
        with self.assertRaisesRegex(ValueError, 'parts 1 to'):
            self_knowledge.read('Write-up', first['parts'] + 1)


class SnapshotTests(unittest.TestCase):
    def test_the_snapshot_holds_what_the_agents_panel_shows(self):
        child = {'id': 'c1', 'card_index': 1, 'status': 'running', 'action': {'mode': 'referee', 'request': 'Review paper.pdf'},
                 'progress': {'phase': 'reading', 'completed': 3, 'total': 7, 'unit': 'sections', 'scope': 'private goal'},
                 'usage': {'tokens': 1200, 'seconds': 40},
                 'agent_timeline': [{'kind': 'tool', 'text': f'Using tool_{n}'} for n in range(9)]}
        chat = {'assistant_state': {'id': 't1', 'status': 'running', 'children': [child]},
                'transcript': [{'role': 'user', 'content': 'Please review paper.pdf'},
                               {'role': 'route', 'orchestrated': True, 'mode': 'referee', 'request': 'Review paper.pdf',
                                'status': 'started', 'started_at': '2026-01-01T00:00:00+00:00'}]}
        started = 1767225600  # 2026-01-01T00:00:00Z
        state = aside.snapshot(chat, store.ROUTE_NAMES, started + 600)
        self.assertEqual(state['turn'], {'request': 'Please review paper.pdf', 'status': 'running'})
        [worker] = state['workers']
        self.assertEqual({key: worker[key] for key in ('id', 'skill', 'status', 'phase', 'completed', 'total', 'unit', 'seconds')},
                         {'id': 'c1', 'skill': 'Review', 'status': 'running', 'phase': 'reading', 'completed': 3, 'total': 7,
                          'unit': 'sections', 'seconds': 600})
        self.assertEqual(worker['recent_activity'], [f'Using tool_{n}' for n in range(3, 9)])
        self.assertNotIn('private goal', json.dumps(state))
        self.assertNotIn('"id"', aside.fallback_messages(chat, QUESTION, store.ROUTE_NAMES, started)[1]['content'])


class ScriptedClient:
    """Records each side request and answers from a script."""

    def __init__(self, *replies):
        self.payloads, self.replies = [], list(replies)

    def stream(self, payload):
        self.payloads.append(copy.deepcopy(payload))
        yield from self.replies.pop(0)


class AnswerAsideTests(unittest.TestCase):
    """The orchestrator's own side call, on a context with workers still running."""

    def orchestrator(self):
        agent = SimpleNamespace(client=SimpleNamespace(), model=MODEL, ctx=16384, temperature=1.0, top_p=1.0)
        parent = orchestrator.Orchestrator(agent, delegate=lambda *args: {})
        delegate = [{'id': f'call_{n}', 'type': 'function', 'function': {'name': 'delegate', 'arguments':
                     {'mode': 'referee', 'request': f'Review part {n}'}}} for n in (1, 2)]
        parent.state = {
            'status': 'running', 'required_mode': 'referee', 'history_prefix_count': 2,
            'history': [{'role': 'user', 'content': 'An earlier question.'}, {'role': 'assistant', 'content': 'An earlier answer.'}],
            'messages': [{'role': 'user', 'content': 'An earlier question.'}, {'role': 'assistant', 'content': 'An earlier answer.'},
                         {'role': 'user', 'content': 'Review paper.pdf'},
                         {'role': 'assistant', 'content': '', 'tool_calls': delegate}],
            'pending_calls': [{'call': delegate[0], 'status': 'running', 'child_id': 'child_1'},
                              {'call': delegate[1], 'status': 'running', 'child_id': 'child_2'}],
            'children': [{'id': 'child_1', 'job_id': None, 'status': 'running', 'action': {'mode': 'referee'}, 'result': None},
                         {'id': 'child_2', 'job_id': 'job_2', 'status': 'complete', 'action': {'mode': 'referee'},
                          'result': {'status': 'reviewed', 'answer': 'Part 2 holds.'}}]}
        return parent

    def test_running_delegations_get_stand_ins_and_the_turn_is_untouched(self):
        parent = self.orchestrator()
        before = copy.deepcopy(parent.state)
        status = {'workers': [{'id': 'child_1', 'skill': 'Review', 'status': 'running', 'phase': 'reading', 'completed': 3}]}
        call = {'function': {'name': 'read_result', 'arguments': {'job_id': 'job_2'}}}
        sneaky = {'function': {'name': 'delegate', 'arguments': {'mode': 'prove', 'request': 'Prove more.'}}}
        client = ScriptedClient([{'message': {'content': '', 'tool_calls': [call, sneaky]}, 'done': True}],
                                text('Part 1 is being read (3 sections); part 2 is done and holds.'))
        reply = parent.answer_aside(QUESTION, status, client)
        self.assertEqual(reply, 'Part 1 is being read (3 sections); part 2 is done and holds.')
        self.assertEqual(parent.state, before)
        first, second = client.payloads
        self.assertIn(orchestrator.POLICY, first['messages'][0]['content'])
        self.assertIn('ASIDE.', first['messages'][0]['content'])
        # Only the three reads, the guide included although a skill was picked with @.
        self.assertEqual({tool['function']['name'] for tool in first['tools']}, set(orchestrator.ASIDE_TOOLS))
        roles = [message['role'] for message in first['messages'][1:]]
        self.assertEqual(roles, ['user', 'assistant', 'user', 'assistant', 'tool', 'tool', 'user'])
        running, finished = (json.loads(message['content']) for message in first['messages'][5:7])
        self.assertEqual((running['status'], running['worker']['phase'], running['worker']['completed']), ('running', 'reading', 3))
        self.assertEqual((finished['status'], finished['job_id']), ('finished', 'job_2'))
        self.assertEqual(first['messages'][-1], {'role': 'user', 'content': QUESTION})
        read, refused = (json.loads(message['content']) for message in second['messages'][-2:])
        self.assertEqual(read['result']['answer'], 'Part 2 holds.')
        self.assertEqual(refused['status'], 'invalid_action')

    def test_a_turn_that_is_not_running_is_not_asked(self):
        parent = self.orchestrator()
        parent.state['status'] = 'complete'
        with self.assertRaises(orchestrator.AgentError):
            parent.answer_aside(QUESTION, {}, ScriptedClient())


class SlowOllama:
    """A model whose turn waits until released, while the call made beside it answers at once (or when let through)."""

    def __init__(self):
        self.replies, self.requests, self.asides, self.aside_replies = [], [], [], []
        self.release, self.entered = threading.Event(), threading.Event()
        self.aside_gate, self.aside_entered = threading.Event(), threading.Event()
        self.aside_gate.set()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps({'models': [{'name': MODEL}]}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                # Headers first, as a model server does once it starts generating: a pause then closes the stream.
                self.send_response(200)
                self.send_header('Content-Type', 'application/x-ndjson')
                self.end_headers()
                self.wfile.flush()
                if is_aside(request):
                    fake.asides.append(request)
                    fake.aside_entered.set()
                    fake.aside_gate.wait(15)
                    events = fake.aside_replies.pop(0) if fake.aside_replies else text('Beside the run.')
                else:
                    fake.requests.append(request)
                    fake.entered.set()
                    fake.release.wait(15)
                    events = fake.replies.pop(0) if fake.replies else text('Unexpected extra call.')
                for event in events:
                    try:
                        self.wfile.write(json.dumps(event).encode() + b'\n')
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        return

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.host = f'http://127.0.0.1:{self.server.server_port}'

    def close(self):
        self.release.set()
        self.aside_gate.set()
        self.server.shutdown()
        self.server.server_close()


class AskNowTests(GuiCase):
    fake_class = SlowOllama
    REQUEST = 'Prove that a real square is nonnegative.'

    def start(self):
        chat = self.ok('POST', '/api/chats', {'mode': 'free'})['id']
        self.fake.replies = [text('The first answer.'), text('The second answer.')]
        self.ok('POST', f'/api/chats/{chat}/route', {'content': self.REQUEST})
        self.assertTrue(self.fake.entered.wait(10))
        return chat

    def asides(self, chat):
        return [item for item in self.ok('GET', f'/api/chats/{chat}')['transcript'] if item['role'] == 'aside']

    def until(self, condition, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.05)
        self.fail('The expected state was not reached.')

    def settled(self, chat):
        self.until(lambda: self.asides(chat) and not self.asides(chat)[-1]['pending'])
        return self.asides(chat)[-1]

    def test_the_assistant_answers_beside_its_running_turn(self):
        chat = self.start()
        self.fake.aside_replies = [text('I am proving that a real square is nonnegative.')]
        answer = self.ok('POST', f'/api/chats/{chat}/aside', {'content': QUESTION})
        self.assertTrue(answer['ok'])
        item = self.settled(chat)
        self.assertEqual((item['aside_id'], item['question'], item['content'], item['model']),
                         (answer['aside'], QUESTION, 'I am proving that a real square is nonnegative.', MODEL))
        self.assertFalse(self.fake.release.is_set())  # answered while the turn was still waiting for its model
        [side] = self.fake.asides
        self.assertIn(orchestrator.POLICY, side['messages'][0]['content'])
        self.assertIn('ASIDE.', side['messages'][0]['content'])
        self.assertIn(self.REQUEST, json.dumps(side['messages']))
        self.assertEqual(side['messages'][-1], {'role': 'user', 'content': QUESTION})
        self.assertEqual({tool['function']['name'] for tool in side['tools']}, {*orchestrator.ASIDE_TOOLS, 'schedule_request'})
        # While the turn runs, its saved context never holds the question.
        saved = store.load_chat(self.root, chat)
        self.assertNotIn(QUESTION, json.dumps([store.image_history(saved), saved['assistant_state']['messages']]))
        # The side call is counted in the conversation's usage, apart from the turn records.
        self.assertEqual(saved['aside_usage']['output_tokens'], 20)
        self.assertEqual(saved['aside_usage']['input_tokens'], 200)
        without = dict(saved, aside_usage={})
        self.assertEqual(store.usage_total(saved, {})['output_tokens'] - store.usage_total(without, {})['output_tokens'], 20)
        self.fake.release.set()
        self.assertEqual(self.wait_task()['state'], 'done')
        self.assertNotIn(QUESTION, json.dumps(self.fake.requests))
        roles = [item['role'] for item in self.ok('GET', f'/api/chats/{chat}')['transcript']]
        self.assertEqual(roles, ['user', 'aside', 'assistant'])
        # Once the turn committed, later turns see the exchange after it.
        history = store.image_history(store.load_chat(self.root, chat))
        self.assertEqual([(m['role'], m['content']) for m in history[-2:]],
                         [('user', orchestrator.ASIDE_ASKED + QUESTION), ('assistant', 'I am proving that a real square is nonnegative.')])
        self.assertTrue(self.asides(chat)[0]['in_history'])
        self.ok('POST', f'/api/chats/{chat}/route', {'content': 'Now for complex numbers?'})
        self.until(lambda: len(self.fake.requests) == 2)
        self.assertIn(orchestrator.ASIDE_ASKED + QUESTION, json.dumps(self.fake.requests[1]['messages']))

    def test_what_is_going_on_is_a_preset(self):
        chat = self.start()
        self.ok('POST', f'/api/chats/{chat}/aside', {'preset': 'status'})
        item = self.settled(chat)
        self.assertEqual((item['preset'], item['question'], item['content']), ('status', '', 'Beside the run.'))
        self.assertEqual(self.fake.asides[0]['messages'][-1]['content'], orchestrator.ASIDE_STATUS)
        status, _, _ = self.request('POST', f'/api/chats/{chat}/aside', {'preset': 'progress'})
        self.assertEqual(status, 400)

    def test_a_queued_message_is_never_answered_beside_the_turn(self):
        chat = self.start()
        queued = self.ok('POST', f'/api/chats/{chat}/route', {'content': "What's up?", 'queue': True})['task']
        self.assertEqual(queued['state'], 'queued')
        time.sleep(0.3)
        self.assertEqual(self.fake.asides, [])
        self.assertEqual(self.asides(chat), [])
        self.fake.release.set()
        self.until(lambda: any(item['role'] == 'assistant' and item['content'] == 'The second answer.'
                               for item in self.ok('GET', f'/api/chats/{chat}')['transcript']))
        self.assertEqual(self.fake.asides, [])

    def test_one_question_at_a_time_and_pause_cancels_it(self):
        chat = self.start()
        self.fake.aside_gate.clear()
        self.ok('POST', f'/api/chats/{chat}/aside', {'content': QUESTION})
        self.assertTrue(self.fake.aside_entered.wait(10))
        status, value, _ = self.request('POST', f'/api/chats/{chat}/aside', {'content': 'And now?'})
        self.assertEqual(status, 409, value)
        task = self.ok('GET', '/api/task')['task']
        self.ok('POST', '/api/task/pause', {'task': task['id']})
        item = self.settled(chat)
        self.assertTrue(item['discarded'])
        self.assertIn('paused', item['error'])
        self.assertEqual(self.wait_task()['state'], 'paused')
        self.assertEqual(len(self.fake.asides), 1)

    def test_nothing_running_refuses_a_question(self):
        chat = self.ok('POST', '/api/chats', {'mode': 'free'})['id']
        status, value, _ = self.request('POST', f'/api/chats/{chat}/aside', {'content': QUESTION})
        self.assertEqual(status, 400, value)
        self.assertEqual(self.fake.asides, [])
        self.assertEqual(store.load_chat(self.root, chat)['transcript'], [])

    def test_a_failed_side_call_leaves_the_turn_unharmed(self):
        chat = self.start()
        self.fake.aside_replies = [[{'message': {'content': 'Half an ans'}}]]  # the stream ends without completing
        self.ok('POST', f'/api/chats/{chat}/aside', {'content': QUESTION})
        item = self.settled(chat)
        self.assertTrue(item['discarded'])
        self.assertTrue(item['error'])
        self.fake.release.set()
        self.assertEqual(self.wait_task()['state'], 'done')
        transcript = self.ok('GET', f'/api/chats/{chat}')['transcript']
        self.assertEqual(transcript[-1]['content'], 'The first answer.')
        self.assertNotIn(QUESTION, json.dumps(store.image_history(store.load_chat(self.root, chat))))


class ReadGuideTests(GuiCase):
    extra_args = ('--ctx', '32768')  # the policy plus one guide part does not fit the suite's 16k context

    def test_the_assistant_reads_a_guide_section_on_request(self):
        chat = self.ok('POST', '/api/chats', {'mode': 'free'})['id']
        call = [{'message': {'content': '', 'tool_calls': [{'function': {'name': 'read_guide', 'arguments': {'section': 'The skills'}}}]},
                 'done': True, 'done_reason': 'stop', 'eval_count': 20, 'prompt_eval_count': 200}]
        self.fake.replies = [call, text('Square Harness has these skills.')]
        self.ok('POST', f'/api/chats/{chat}/route', {'content': 'What can you do?'})
        self.assertEqual(self.wait_task()['state'], 'done')
        first, second = self.fake.requests[:2]
        self.assertIn('read_guide', [tool['function']['name'] for tool in first['tools']])
        self.assertIn('Assistant of Square Harness', first['messages'][0]['content'])
        result = json.loads(second['messages'][-1]['content'])
        self.assertEqual(result['section'], 'The skills')
        self.assertIn('| Prove |', result['text'])


if __name__ == '__main__':
    unittest.main()
