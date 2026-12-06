# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The guide the Assistant reads about Square Harness, and the questions it answers while its turn runs (Ask now)."""
import copy
import json
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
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
                 'agent_timeline': [{'kind': 'tool', 'text': f'Using tool_{n}'} for n in range(25)]}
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
        self.assertEqual(worker['recent_activity'], [f'Using tool_{n}' for n in range(5, 25)])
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

    def test_repeated_reads_that_bring_nothing_new_end_in_words(self):
        """No fixed number of rounds: the tools are withdrawn after three rounds that make no progress."""
        parent = self.orchestrator()
        same = {'message': {'content': '', 'tool_calls': [{'function': {'name': 'read_result',
                                                                         'arguments': {'job_id': 'job_2'}}}]}, 'done': True}
        client = ScriptedClient(*[[same]] * 4, text('Part 2 holds.'))
        self.assertEqual(parent.answer_aside(QUESTION, {}, client), 'Part 2 holds.')
        self.assertEqual(['tools' in payload for payload in client.payloads], [True, True, True, True, False])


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
    # The reply during a run has the tools of an ordinary turn and their rules: they do not fit the suite's 16k context.
    extra_args = ('--ctx', '32768')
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
        # The tools of an ordinary turn, delegate replaced by the proposal and decision calls.
        names = {tool['function']['name'] for tool in side['tools']}
        self.assertLessEqual({*orchestrator.ASIDE_TOOLS, *orchestrator.ASIDE_ACTIONS, 'read_file', 'list_files'}, names)
        self.assertNotIn('delegate', names)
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

    def test_a_long_question_reaches_the_model_whole(self):
        chat = self.start()
        question = 'Which of these passages is being checked? ' + 'x' * 20000
        self.ok('POST', f'/api/chats/{chat}/aside', {'content': question})
        self.assertFalse(self.settled(chat).get('discarded'))
        self.assertEqual(self.fake.asides[0]['messages'][-1], {'role': 'user', 'content': question})

    def test_a_scheduled_request_stays_saved_until_its_turn_has_saved_it(self):
        chat = self.start()
        queued = self.ok('POST', f'/api/chats/{chat}/route', {'content': 'Then check it.', 'queue': True})['task']
        self.assertEqual([r['id'] for r in store.load_scheduled(self.root)[chat]], [queued['id']])
        original, saved_at_start = self.hub._assistant_turn, []

        def spy(chat_id, content, *args, **kwargs):
            if kwargs.get('task') is not None:
                saved_at_start.append([r['id'] for r in store.load_scheduled(self.root).get(chat_id, [])])
            return original(chat_id, content, *args, **kwargs)
        with patch.object(self.hub, '_assistant_turn', side_effect=spy):
            self.fake.release.set()
            self.until(lambda: any(item['role'] == 'assistant' and item['content'] == 'The second answer.'
                                   for item in self.ok('GET', f'/api/chats/{chat}')['transcript']))
        self.assertEqual(saved_at_start, [[queued['id']]])  # still saved as its turn began
        self.assertNotIn(chat, store.load_scheduled(self.root))  # gone once its message was saved
        [asked] = [item for item in store.load_chat(self.root, chat)['transcript'] if item.get('scheduled_id')]
        self.assertEqual((asked['content'], asked['scheduled_id']), ('Then check it.', queued['id']))

    def test_a_scheduled_request_that_cannot_be_saved_is_refused(self):
        chat = self.start()
        with patch.object(store, 'save_scheduled', side_effect=OSError('disk full')):
            status, value, _ = self.request('POST', f'/api/chats/{chat}/route', {'content': 'Then check it.', 'queue': True})
        self.assertNotEqual(status, 200, value)
        self.assertFalse(self.hub.followups.get(chat))


class ScheduledRecordTests(GuiCase):
    def test_a_request_whose_message_was_saved_is_not_restored(self):
        chat = store.create_chat(self.root, 'free')['id']
        store.append_items(self.root, chat, [{'role': 'user', 'content': 'Then check it.', 'scheduled_id': 'abcdef012345',
                                              'time': store._now()}])
        record = {'id': 'abcdef012345', 'request': 'Then check it.', 'time': time.time()}
        other = {'id': '0123456789ab', 'request': 'And then this.', 'time': time.time()}
        store.save_scheduled(self.root, chat, [record, other])
        self.hub._restore_scheduled()
        self.assertEqual([task.id for task in self.hub.followups[chat]], ['0123456789ab'])
        self.assertEqual([r['id'] for r in store.load_scheduled(self.root)[chat]], ['0123456789ab'])

    def test_an_image_of_the_folder_is_frozen_when_scheduled(self):
        import struct
        import zlib

        def png(colour):
            def chunk(kind, data):
                return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
            return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0))
                    + chunk(b'IDAT', zlib.compress(b'\x00' + colour)) + chunk(b'IEND', b''))
        (self.root / 'figure.png').write_bytes(png(b'\xff\x00\x00'))
        chat = store.create_chat(self.root, 'free')['id']
        self.hub.routing[chat] = time.time()  # its turn is being admitted: the request is scheduled
        try:
            task = self.hub._queue_followup(chat, 'Describe the figure.', ['figure.png'], None, None, None, MODEL)
        finally:
            self.hub.routing.pop(chat, None)
        [ref] = task.followup[4]
        (self.root / 'figure.png').write_bytes(png(b'\x00\x00\xff'))  # changed after scheduling
        from mathagent import images
        self.assertEqual(images.validate(self.root, ref), ref)  # the frozen copy keeps the original contents
        self.assertEqual(images.read(self.root, ref['sha256'])[0], png(b'\xff\x00\x00'))
        self.assertEqual([r['images'] for r in store.load_scheduled(self.root)[chat]], [[ref]])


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



class ResumeTakesBackLoneRunsTests(GuiCase):
    """Resume of a conversation continues everything it paused: a job of its paused turn resumed by itself on its own
    page is stopped first (its record is locked by one run at a time), and Resume on that page resumes the whole
    conversation. A worker that still meets the job in use leaves its turn paused, never failed."""
    JOB = '3f1c2a4e-1111-4a2b-9c3d-0123456789ab'

    def paused_chat(self, status='interrupted', side=False):
        chat = store.create_chat(self.root, 'free')['id']
        owner = store.create_side_chat(self.root, chat)['id'] if side else chat
        store.save_assistant(self.root, owner, {'status': 'interrupted', 'query': 'Prove it.',
                                                'children': [{'id': 'child_1', 'job_id': self.JOB, 'status': status}]})
        return chat

    def lone_run(self):
        """A run of the job started by itself (Resume on its page) that stops when it is asked to."""
        started = threading.Event()

        def work(task):
            started.set()
            task.cancel.wait(10)
            return {'status': 'paused'}
        task = self.hub._begin('proof', self.JOB, 'Proof', 'Prove it.', work)
        self.assertTrue(started.wait(5))
        return task

    def test_a_job_in_use_leaves_its_turn_paused(self):
        from mathagent.ledger import LedgerError, ProofInUse
        from mathagent.worker_errors import JobInUse
        from mathagent.workers import worker_error
        for error in (ProofInUse('This proof is already in use by another operation; try again after it finishes.'),
                      JobInUse('This research job is already running')):
            found = worker_error(error, 'prove')
            self.assertEqual((found['code'], found['retryable']), ('job_in_use', True))
        self.assertTrue(issubclass(ProofInUse, LedgerError))  # callers that catch a ledger error still do
        self.assertFalse(worker_error(ValueError('bad input'), 'prove')['retryable'])

    def test_the_paused_owner_of_a_job(self):
        own = self.paused_chat()
        self.assertEqual(self.hub._paused_owner(self.JOB), own)
        store.save_assistant(self.root, own, {'status': 'interrupted', 'query': 'Prove it.',
                                              'children': [{'id': 'child_1', 'job_id': self.JOB, 'status': 'complete'}]})
        self.assertIsNone(self.hub._paused_owner(self.JOB))
        parent = self.paused_chat(side=True)  # a request run in parallel beside the conversation's work
        self.assertEqual(self.hub._paused_owner(self.JOB), parent)

    def test_resume_of_the_conversation_stops_the_lone_run_first(self):
        chat = self.paused_chat()
        task = self.lone_run()
        seen = []
        with patch.object(self.hub, '_assistant_turn', side_effect=lambda *a, **k: seen.append(task.thread.is_alive()) or 'turn'):
            self.assertEqual(self.hub.resume_assistant(chat, own=True), 'turn')
        self.assertEqual(seen, [False])  # stopped before the turn resumed
        self.assertTrue(task.killed)
        self.assertEqual(task.state, 'paused')

    def test_resume_on_the_job_page_resumes_the_conversation(self):
        chat = self.paused_chat()
        saved = {'kind': 'literature', 'goal': 'Prove it.', 'pipeline': None}
        with patch.object(store, 'research_state', return_value=saved), \
                patch.object(self.hub, 'resume_assistant', return_value='turn') as resume, \
                patch.object(self.hub, '_begin', return_value=SimpleNamespace(ready=threading.Event())) as alone:
            self.assertEqual(self.hub.resume_research(self.JOB), 'turn')
            resume.assert_called_once_with(chat)
            alone.assert_not_called()
            # Given more time on its page, the job runs by itself.
            self.hub.resume_research(self.JOB, additional_seconds=600)
            resume.assert_called_once()
            alone.assert_called_once()


if __name__ == '__main__':
    unittest.main()
