# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Native Ollama HTTP client and bounded, backend-independent agent loop."""
import copy
import hashlib
import json
import re
import time
from contextlib import nullcontext
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

from .prompts import SYSTEM, MODES, PROJECT_SCOPE, with_notebook_evidence
from .model_limits import DEFAULT_TEMPERATURE, input_limit, is_ds4

# Minimum room for one model response, independent of any cumulative allowance.
MIN_CALL_OUTPUT = 128


class AgentError(Exception):
    pass


class ModelNotDispatched(AgentError):
    """The local admission check refused the request before any generation was sent."""


def with_worker_notes(agent, send):
    """Use the worker's private context for this attempt only, including tokenization.

    A request may wait for a slot or retry at the provider. If permission changed
    before dispatch, retry without notes and leave them out of subsequent calls.
    """
    notes = getattr(agent, 'notes_context', '')
    if notes:
        from .deepinfra import ContextWithdrawn, check_dispatch, dispatch_guard
        gate = getattr(agent, 'notes_gate', None)
        if gate is not None:
            try:
                with dispatch_guard(lambda: agent.notes_context == notes and not gate()):
                    check_dispatch()
                    return send(notes)
            except ContextWithdrawn:
                pass
        agent.notes_context = ''
    return send('')


def worker_messages(messages, notes, index=1):
    if not notes:
        return messages
    return [*messages[:index], {'role': 'user', 'content': notes}, *messages[index:]]


class _NoModelRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward a manuscript or local-only request to a redirect target.
        # Configure the final Ollama host explicitly instead.
        return None


class Ollama:
    backend = 'ollama'

    def __init__(self, host='http://localhost:11434', timeout=600):
        self.host = host.rstrip('/')
        self.timeout = timeout
        # Local model traffic should not inherit an HTTP proxy configuration.
        self.opener = build_opener(ProxyHandler({}), _NoModelRedirects())

    def request(self, endpoint, data=None):
        req = Request(self.host + endpoint,
                      data=None if data is None else json.dumps(data).encode(),
                      headers={'Content-Type': 'application/json'})
        try:
            return self.opener.open(req, timeout=self.timeout)
        except HTTPError as e:
            with e:
                detail = e.read(2000).decode(errors='replace')
            raise AgentError(f'Ollama HTTP {e.code}: {detail}') from e
        except (URLError, TimeoutError, OSError) as e:
            raise AgentError(f'Cannot reach Ollama at {self.host}: {e}. Check ollama serve.') from e

    def models(self):
        try:
            with self.request('/api/tags') as response:
                result = json.load(response)
                models = [m['name'] for m in result['models']]
                if any(not isinstance(name, str) for name in models):
                    raise ValueError('Invalid model name')
                return models
        except (OSError, HTTPException, ValueError, TypeError, KeyError) as exc:
            raise AgentError('Malformed or interrupted Ollama model-list response') from exc

    def stream(self, payload):
        deadline = time.monotonic() + self.timeout
        try:
            with self.request('/api/chat', payload) as response:
                for line in response:
                    # The socket timeout bounds idle reads, not a stream of keepalives.
                    if time.monotonic() >= deadline:
                        raise AgentError('Ollama stream exceeded its elapsed-time guard')
                    if not line.strip():
                        continue
                    event = json.loads(line)
                    if not isinstance(event, dict):
                        raise ValueError('Model event must be an object')
                    if 'error' in event:
                        raise AgentError(str(event['error']))
                    yield event
        except (OSError, HTTPException, ValueError, TypeError) as exc:
            raise AgentError('Malformed or interrupted Ollama stream: ' + str(exc)) from exc


ANSWER_NOW = ('You reached your output limit before giving an answer. Write your final answer now, from your '
              'reasoning so far: what you established, what remains open, and why. No further reasoning or tools.')
# After the tool-round limit the next call has no tools: it must report results, not plan more work.
RESULTS_ONLY = ('No further tools are available. Write your final answer now from the results above: what you '
                'established, the values your runs printed, and what remains open. Report results only; do not '
                'announce further checks, runs or reading.')
# Said once, with the tools still there. A worker asked for an edit can only make it with a tool.
REPEATED = ('The last three tool rounds repeated earlier calls or failed. Their results have not changed. Go on with '
            'what you have: make the change you were asked for, try another way, or answer and say what is missing.')


_PAGED_READS = {'read_file', 'search_text', 'list_files', 'read_page', 'search_page', 'open_url', 'read_references',
                'read_index', 'list_index', 'read_experiment', 'read_skill_reference', 'execute_python',
                'read_research_evidence'}
_CACHED_SOURCES = {'open_url', 'open_paper', 'read_page', 'read_paper', 'search_page', 'search_paper', 'read_references'}


def _reading_marker(name, content, available):
    """Keep the handle returned by the tool. A URL may resolve to a different edition later."""
    if name in _CACHED_SOURCES or name == 'execute_python':
        try:
            row = json.loads(content)
        except (ValueError, RecursionError):
            return
        if not isinstance(row, dict) or row.get('error'):
            return
        if name == 'execute_python':
            if row.get('experiment_id'):
                return f"Experiment {row['experiment_id']} was delivered earlier. Use read_experiment to reopen its record."
            return
        key, tool = ('page_id', 'read_page') if row.get('page_id') else ('document_id', 'read_paper')
        if not row.get(key) or tool not in available:
            return
        saved = {k: row[k] for k in (key, 'source_url', 'text_sha256', 'start_line', 'start_column', 'end_line',
                                     'next_line', 'next_column', 'total_lines') if k in row}
        saved['message'] = f'Cached source. Use {tool} for the exact text or repeat the lookup for its index.'
        return json.dumps(saved, ensure_ascii=False, separators=(',', ':'))
    if name in ('record_audit', 'lookup_identifiers'):
        return '[Earlier audit data saved. Use read_audit to review the records and decisions.]'
    return '[Earlier reading omitted for context. Reopen the source using the preceding tool arguments.]'


def _fit_read_history(messages, projected, seen, tools, *, literature=False, shortfall=0, refit=False):
    """Release delivered reads first. To improve a valid fit, use only reopenable results."""
    from .call_policy import text_token_estimate
    available = {t['function']['name'] for t in tools}
    reads = _PAGED_READS
    if literature:
        reads = reads | {'read_audit', 'record_audit', 'lookup_identifiers', 'lookup_identifier', 'open_paper',
                         'review_sources', 'inspect_passage', 'read_work', 'search_paper', 'read_paper',
                         'trace_citations', 'search_papers', 'search_web'}
    # A mutable file or a live search might have changed. Only trade cached data
    # for extra room, and only while a tool can still retrieve it.
    if shortfall or refit:
        reads = reads & (_CACHED_SOURCES | {'read_research_evidence'}) & available
    # Prefer large indexes over passages. Never discard an unseen or updated result for extra room.
    candidates = [(i, projected.get(i, content)) for i, content in seen.items()
                  if messages[i].get('content') == content and messages[i].get('tool_name') in reads]

    def priority(entry):
        index, text = entry
        return messages[index]['tool_name'] not in ('open_url', 'open_paper'), -len(text)

    changed = False
    for i, content in sorted(candidates, key=priority):
        name = messages[i]['tool_name']
        marker = _reading_marker(name, seen[i], available)
        if marker and len(marker) < len(content):
            projected[i] = marker
            changed = True
            shortfall -= max(0, text_token_estimate(content) - text_token_estimate(marker))
            if shortfall <= 0:
                return True
    if shortfall:
        return changed
    # Even one fresh reply can exceed the space left by other turns or a tool batch. Retain a
    # prefix with a cursor into the saved original. A new execution can be reopened by ID.
    names = {'read_file', 'read_experiment', 'execute_python', 'read_skill_reference', 'read_research_evidence',
             'open_url', 'open_paper'}
    if refit:
        names &= reads
    candidates = [(len(projected.get(i, m.get('content', ''))), i) for i, m in enumerate(messages)
                  if m.get('role') == 'tool' and seen.get(i) != m.get('content') and m.get('tool_name') in names]
    for size, i in sorted(candidates, reverse=True):
        source = messages[i]['content']
        if messages[i]['tool_name'] in ('open_url', 'open_paper'):
            fitted = _reading_marker(messages[i]['tool_name'], source, available)
            if not fitted:
                continue
        elif messages[i]['tool_name'] == 'read_file':
            excerpt = source[:size // 2]
            pos = excerpt.rfind('\n') + 1
            match = re.match(r'(?:\[PDF page \d+(?:, OCR text)?\] )?(\d+)(?: \(from column (\d+)\))?: ', excerpt[pos:])
            if not match:
                continue
            column = int(match[2] or 1) + len(excerpt[pos:]) - match.end()
            fitted = excerpt + f'\n[Continue read_file at start_line={match[1]}, start_column={column}.]'
        else:
            try:
                value = json.loads(projected.get(i, source))
                if messages[i]['tool_name'] == 'execute_python':
                    fitted = json.dumps({'experiment_id': value['experiment_id'], 'status': value['status'],
                                         'message': 'Open the saved output with read_experiment.'})
                elif isinstance(value.get('text'), str) and value['text']:
                    value['text'] = value['text'][:len(value['text']) // 2]
                    if not value['text']:
                        continue
                    value['next_offset'] = value['offset'] + len(value['text'])
                    fitted = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
                elif messages[i]['tool_name'] == 'read_experiment' and value.get('id'):
                    fitted = json.dumps({'experiment_id': value['id'], 'message': 'Use read_experiment part record.'})
                else:
                    continue
            except (TypeError, KeyError, ValueError):
                continue
        if len(fitted) < size:
            projected[i] = fitted
            return True
    return False


class ActivityOnly:
    """Forward progress without publishing an unfinished response: its stage is told ('stage': thinking or
    writing, when that changes), never its text."""

    STAGES = {'thinking': 'thinking', 'text': 'writing'}

    def __init__(self, emit):
        self.emit = emit
        self.stage = None

    def __call__(self, kind, value):
        if kind in ('notice', 'tool', 'result'):
            self.stage = None  # the receiver shows this event now: the next output says its stage again
            self.emit(kind, value)
        elif kind in self.STAGES and self.stage != self.STAGES[kind]:
            self.stage = self.STAGES[kind]
            self.emit('stage', self.stage)


class Agent:
    def __init__(self, client, workspace, model='qwen3.8:27b', ctx=8192,
                 predict=4096, think=True, mode='prove', max_rounds=None,
                 seed=None, temperature=DEFAULT_TEMPERATURE, top_p=0.95):
        self.client, self.workspace = client, workspace
        self.handoff_schema = None
        self.model, self.ctx, self.predict = model, ctx, predict
        self.think, self.mode, self.max_rounds = think, mode, max_rounds
        self.seed, self.temperature, self.top_p = seed, temperature, top_p
        self.history = []
        self.last_stats = {}
        self.last_stop_reason = ''
        self.tools_withdrawn = ''
        # Helpers sometimes share their parent's client. Preserve that task's
        # frozen visual context; newly constructed clients start empty. Pages
        # the parent's reading looked at stay with that reading.
        from . import images
        images.bind(self, images.inherited(client))

    @property
    def ctx(self):
        return self._ctx

    @ctx.setter
    def ctx(self, value):
        # The workspace tools size their results from the model's context (tools.result_budget).
        self._ctx = value
        if hasattr(self.workspace, 'result_chars'):
            from .tools import result_budget
            self.workspace.result_chars = result_budget(value)
            if getattr(self.workspace, 'numerics', None) is not None:
                self.workspace.numerics.result_chars = self.workspace.result_chars
            if getattr(self.workspace, 'literature', None) is not None:
                self.workspace.literature.result_chars = self.workspace.result_chars

    def _turn_messages(self, query, instruction):
        message = {'role': 'user', 'content': query}
        if hasattr(self, 'turn_image_refs'):
            message['images'] = copy.deepcopy(self.turn_image_refs)
        if instruction is None:
            instruction = getattr(self, 'instruction', None) or MODES[self.mode]
        base = getattr(self, 'system_prompt', SYSTEM)
        system = {'role': 'system', 'content': base + '\n' + PROJECT_SCOPE + ('\nMODE: ' + instruction if instruction else '')}
        context = [{'role': 'user', 'content': value} for value in
                   (getattr(self, 'personal_context', ''), getattr(self, 'project_context', '')) if value]
        return system, context, message

    def _schemas(self):
        schemas = self.workspace.schemas()
        if self.handoff_schema:
            schemas = [*schemas, self.handoff_schema]
        if self.mode == 'explore':
            from .explore_tasks import ExploreTasks
            schemas = ExploreTasks.schemas(schemas, compact=getattr(self.workspace, 'compact_background', False))
        return schemas

    def source_fits(self, query, *, tools, minimum=MIN_CALL_OUTPUT, history=()):
        return not self.fit_refusal(query, tools=tools, minimum=minimum, history=history)

    def fit_refusal(self, query, *, tools, minimum=MIN_CALL_OUTPUT, history=()):
        """Why the actual fresh-turn request cannot be sent, or ''. It counts the schemas, the images and the current
        shared input allowance."""
        from .call_policy import CallContextError
        system, context, message = self._turn_messages(query, None)
        desired = int(min(self.predict, getattr(self.client, 'remaining_tokens', self.predict)))
        if desired < minimum:
            return f'Only {desired} output tokens remain, below the required {minimum}.'
        prior = [{key: value for key, value in row.items() if key not in ('thinking', 'reasoning', 'reasoning_content')} for row in history]
        turn = with_notebook_evidence([*prior, message], getattr(self, 'notebook_source', ''), len(prior))
        schemas = self._schemas() if tools else []
        payload = self._payload([system, *context, *turn], schemas, self.think, desired, 0)
        try:
            _, fit = self._allocate(payload, desired, context, minimum=minimum)
        except CallContextError as exc:
            return str(exc)
        left = getattr(self.client, 'remaining_input_tokens', float('inf'))
        return '' if fit['input_tokens'] <= left else (
            f'The request needs {fit["input_tokens"]} input tokens; {int(left)} remain in the input allowance.')

    def _payload(self, messages, tools, think, predict, round_no):
        payload = {'model': self.model, 'messages': messages, 'stream': True, 'think': think,
                   'options': {'num_ctx': self.ctx, 'num_predict': predict,
                               'temperature': self.temperature, 'top_p': self.top_p}}
        if self.seed is not None:
            payload['options']['seed'] = (self.seed + round_no) % (2 ** 31)
        if tools:
            payload['tools'] = tools
        return payload

    def _allocate(self, payload, predict, context, *, lead=False, **limits):
        """Count private notes, but keep every reusable fitted prompt free of them."""
        from . import images
        from .call_policy import allocate_call
        # A helper sharing this client may have bound its own images. Count the same ones we send.
        images.carry(self)

        def fit(notes):
            index = 1 + len(context) + int(lead)
            messages = worker_messages(payload['messages'], notes, index)
            fitted, allocation = allocate_call(self.client, dict(payload, messages=messages), predict, **limits)
            if notes:
                del fitted['messages'][index]
            return fitted, allocation

        return with_worker_notes(self, fit)

    def _generate(self, payload, emit, buffer_text, replay_private, context):
        """Retry one unpublished response. Tool execution and history changes belong to the caller."""
        from .call_policy import fit_replay
        from .deepinfra import generation_attempts

        def before_retry(_error):
            return fit_replay(self.client, payload, self.last_allocation)

        def generate(notes):
            index = 1 + len(context) + int(bool(getattr(self, 'optional_leads', '')))
            request = dict(payload, messages=worker_messages(payload['messages'], notes, index))
            return self._generate_once(request, emit, buffer_text)

        with generation_attempts(self.client, emit, replay=replay_private,
                                 before_retry=before_retry if replay_private else None) as attempts:
            for attempt in attempts:
                with attempt:
                    return with_worker_notes(self, generate)

    def _generate_once(self, payload, emit, buffer_text):
        assistant = {'role': 'assistant', 'content': ''}
        calls, thinking, stats = [], '', None
        # A metered client may shrink the cap on admission. Keep that mutation local to this attempt.
        request = dict(payload, options=payload['options'].copy())
        for event in self.client.stream(request):
            msg = event.get('message', {})
            if msg.get('thinking'):
                thinking += msg['thinking']
                emit('thinking', msg['thinking'])
            if msg.get('content'):
                assistant['content'] += msg['content']
                if not buffer_text:
                    emit('text', msg['content'])
            calls.extend(msg.get('tool_calls') or [])
            if event.get('done'):
                keys = ('eval_count', 'eval_duration', 'prompt_eval_count', 'done_reason')
                stats = {k: event[k] for k in keys if k in event}
        return assistant, calls, thinking, stats

    def run(self, query, emit=lambda kind, value: None, fresh=False, *, instruction=None, recover_empty_tool_answer=False,
            on_first_response=None, replay_private=False, inline_query=None):
        from .explore_tasks import ExploreTasks
        if replay_private:
            emit = ActivityOnly(emit)
        with (ExploreTasks(self.workspace) if self.mode == 'explore' else nullcontext()) as tasks:
            return self._run(query, emit, fresh, instruction, recover_empty_tool_answer, tasks, on_first_response,
                             replay_private, inline_query)

    def _run(self, query, emit, fresh, instruction, recover_empty_tool_answer, tasks, on_first_response, replay_private,
             inline_query):
        # Only commit history when a full turn completes; interruptions cannot
        # leave a dangling assistant tool call in the next API request.
        messages = copy.deepcopy([] if fresh else self.history)
        for message in messages:
            for key in ('thinking', 'reasoning', 'reasoning_content'):
                message.pop(key, None)
        self.last_stats = {}
        self.last_stop_reason = ''
        self.tools_withdrawn = ''  # why this run had to answer without its tools
        recovery_notes = ''
        system, context, message = self._turn_messages(query, instruction)
        user_index = len(messages)
        messages.append(message)
        role = getattr(self.workspace, 'review_role', None)
        compact_literature = bool(role or getattr(self.workspace, 'compact_literature', False))
        exchange = getattr(self.workspace, 'review_exchange', None) if role == 'author' else None
        discovery = getattr(self.workspace, 'discovery', None) if role else None
        handoff = getattr(self.workspace, 'review_draft', None) if role == 'researcher' else None
        notice_indexes = []

        def publish(name, args, result):
            return discovery.observe(role, name, args, result)

        schemas = self._schemas()
        seen_tools, stalled_rounds = set(), 0
        # A background receipt can be replaced in place by evidence. Acknowledgement
        # and a compacted projection belong to the exact content, never just the index.
        def tool_contents():
            return {i: m['content'] for i, m in enumerate(messages) if m.get('role') == 'tool'}

        projected, handles, seen_messages = {}, set(), tool_contents()
        review_index = getattr(self.workspace, 'review_index', None)
        author_batches = getattr(self.workspace, 'author_batches', None)
        tool_reasoning = {}
        round_no, answer_now, forced_final = -1, False, False
        continued = 0
        context_cap = None
        repetition_retry = call_retry = False
        repeated_provider = None
        while True:
            round_no += 1
            open_ended = self.max_rounds is None
            tools = schemas if (open_ended or round_no < self.max_rounds) and not (answer_now or forced_final) else []
            if tasks and context_cap is None:
                tasks.deliver(messages, final=not tools, can_revise=False)
                for i in list(projected):
                    if i in seen_messages and seen_messages[i] != messages[i]['content']:
                        del projected[i]
            # Switch only between completed requests. Keep the live task pool, tool results
            # and question. A frozen draft is required context, never a compactable notice.
            if handoff and round_no and tools and not repetition_retry and context_cap is None:
                update = handoff()
                if update:
                    instruction, draft, review_index = update
                    system = self._turn_messages(query, instruction)[0]
                    messages.append({'role': 'user', 'content': draft})
                    schemas = self._schemas()
                    tools = schemas
                    # The new assignment is progress. Keep tool history and all hard limits.
                    stalled_rounds = 0
                    handoff = None
            if review_index is not None and tools:
                # Only project delivered results at the phase boundary. Preserve the full
                # transcript, active background calls and all subsequent verification reads.
                shortened = dict(projected)
                review_index.project(messages, seen_messages, projected, author_batches)
                handles = {i for i in projected if projected[i] != shortened.get(i)}
                self.optional_leads = review_index.inventory()
                review_index = None
            if not tools and handles:
                # A request without tools cannot reopen a passage or a search result.
                for i in handles:
                    projected.pop(i, None)
                handles = set()
                if author_batches:
                    author_batches.clear()
            # A context refit is still the same round. Keep outstanding findings exactly once.
            if context_cap is None:
                pending_notice = []
                if discovery is not None:
                    findings, pending_notice = discovery.prepare(role) if tools else ('', [])
                else:
                    findings = exchange.receive() if exchange is not None else ''
                if findings:
                    messages.append({'role': 'user', 'content': findings})
            # A shared budget (an Assistant worker) shrinks every round's output to what is left of it.
            left = getattr(self.client, 'remaining_tokens', None)
            predict = self.predict if not isinstance(left, (int, float)) else int(min(self.predict, left))
            if predict < MIN_CALL_OUTPUT:
                if repetition_retry:
                    raise AgentError('The repeating response was discarded. The remaining allowance cannot fund a fresh answer.')
                self.last_stop_reason = ('Output limit reached while reasoning; no allowance remains for a final answer.'
                                         if answer_now else 'Generated-token budget exhausted before a final answer.')
                for message in messages:
                    message.pop('thinking', None)
                self.history = messages
                return next((m['content'] for m in reversed(messages) if m.get('role') == 'assistant' and m.get('content')), '')
            payload = self._payload([system, *context, *messages], tools, self.think and not answer_now, predict, round_no)
            # The complete native request is counted, including tool schemas.
            # Context fitting adjusts output room, never mathematical premises.
            from .call_policy import (CALL_RECOVERY, CallContextError, prefer_different_upstream, REPETITION_RECOVERY,
                                      wire_output_cap)
            final_request = None
            excerpts_only = False
            can_page = self.mode in ('free', 'explore', 'document', 'revise', 'tikz', 'python_lab', 'sanity_check')
            original_fit = None
            while True:
                if not tools and inline_query is not None:
                    # Every route to a tool-free answer loses access to the index and to read cursors.
                    # Restore raw results, omitting only exact duplicates of the full conversation.
                    if final_request is None:
                        final_request = list(messages)
                        final_request[user_index] = dict(message, content=inline_query())
                        included = getattr(self.workspace, 'inline_reads', ())
                        for i, row in enumerate(messages):
                            if (row.get('role') == 'tool' and row.get('tool_name') == 'read_file'
                                    and row.get('content') in included):
                                final_request[i] = dict(row, content='[Included in full in the request.]')
                    visible = final_request
                else:
                    visible = [dict(item, content=projected[i]) if i in projected else item for i, item in enumerate(messages)]
                if tools and tool_reasoning:
                    visible = [dict(item, thinking=tool_reasoning[i]) if i in tool_reasoning else item
                               for i, item in enumerate(visible)]
                # `notebook_source`: the notebook of another project that the request of a skill names (a worker
                # cannot read notebooks itself), given as a tool result after the request.
                payload['messages'] = [system, *context,
                                       *with_notebook_evidence(visible, getattr(self, 'notebook_source', ''), user_index)]
                if repetition_retry:
                    prefer_different_upstream(payload, repeated_provider)
                    payload['messages'][0] = dict(system, content=system['content'] + '\n\n' + REPETITION_RECOVERY)
                elif call_retry:
                    payload['messages'][0] = dict(system, content=system['content'] + '\n\n' + CALL_RECOVERY)
                if recovery_notes:
                    payload['messages'] = copy.deepcopy(payload['messages'])
                    payload['messages'][-1]['content'] += ('\n\nUNVERIFIED WORKING NOTES (final excerpt of generated reasoning):\n'
                                                          + recovery_notes)
                try:
                    payload, allocation = self._allocate(payload, predict, context, explicit_cap=context_cap)
                    if allocation['input_tokens'] > getattr(self.client, 'remaining_input_tokens', float('inf')):
                        raise CallContextError('The remaining input allowance does not cover this request.',
                                               dict(allocation, budget_resource='input_tokens'))
                    # A valid request can still leave almost no room to generate. Try to
                    # recover the requested output before reducing it. Editing history may
                    # lose a measured prefix, so keep the original fit until proven better.
                    if original_fit:
                        if allocation['output_tokens'] <= original_fit[1]['output_tokens']:
                            payload, allocation, projected, visible = original_fit
                    elif context_cap is None and tools and can_page and allocation['available_output_tokens'] < predict:
                        trial = projected.copy()
                        if _fit_read_history(messages, trial, seen_messages, tools, literature=compact_literature,
                                             shortfall=predict - allocation['available_output_tokens']):
                            original_fit = payload, allocation, projected, visible
                            projected = trial
                            payload = payload.copy()
                            continue
                    break
                except CallContextError:
                    if original_fit:
                        payload, allocation, projected, visible = original_fit
                        break
                    if notice_indexes:
                        projected[notice_indexes.pop(0)] = '[Shared records available through review_sources.]'
                        continue
                    if pending_notice:
                        # Preserve the question and attachment fit. Unseen leads remain pending.
                        messages.pop()
                        pending_notice = []
                        continue
                    sandbox = getattr(self.workspace, 'numerics', None)
                    if tools and getattr(sandbox, 'invocation', None) == 'automatic':
                        essential = [t for t in tools if t['function']['name'] not in sandbox.tool_names]
                        if len(essential) < len(tools):
                            schemas = tools = essential
                            if tools:
                                payload['tools'] = tools
                            else:
                                payload.pop('tools', None)
                            continue
                    if not recovery_notes:
                        if final_request is not None:
                            if excerpts_only:
                                raise
                            reduced = inline_query(messages)
                            if reduced is None:
                                raise
                            excerpts_only = True
                            final_request = list(messages)
                            final_request[user_index] = dict(message, content=reduced)
                            emit('notice', 'Only retrieved excerpts of the indexed conversation fit with the findings.')
                            continue
                        if can_page and _fit_read_history(messages, projected, seen_messages, tools,
                                                          literature=compact_literature):
                            continue
                        if tools and round_no and inline_query is not None:
                            # A lookup may leave too little room for further tools. Collect pending checks first.
                            if tasks:
                                tasks.deliver(messages, final=True, can_revise=False)
                            messages.append({'role': 'user', 'content': RESULTS_ONLY})
                            tools, forced_final = [], True
                            self.tools_withdrawn = 'no room was left for further tool results'
                            payload.pop('tools', None)
                            emit('notice', 'No room for further tools. Requesting the findings.')
                            continue
                        raise
                    # Only generated scratch notes may be omitted, never the task or source text.
                    recovery_notes = recovery_notes[len(recovery_notes) // 2:] if len(recovery_notes) > 256 else ''
            optional = getattr(self, 'optional_leads', '')
            if optional:
                extra = dict(payload, messages=[payload['messages'][0], {'role': 'user', 'content': optional},
                                                *payload['messages'][1:]])
                try:
                    extra, fit = self._allocate(extra, predict, context, lead=True, explicit_cap=context_cap)
                    if (extra['options']['num_predict'] >= payload['options']['num_predict']
                            and fit['input_tokens'] <= getattr(self.client, 'remaining_input_tokens', float('inf'))):
                        payload, allocation = extra, fit
                    else:
                        self.optional_leads = ''
                except CallContextError:
                    self.optional_leads = ''
            self.last_allocation = allocation
            emit('start', '')
            # A spontaneous final can race a result. Publish it only when all requested evidence has been seen.
            buffer_text = bool(tools and tasks and tasks.pending_receipts(messages))
            from .backends import RepetitionLoop, ToolCallError
            from .deepinfra import DeepInfraRefusal
            try:
                assistant, calls, thinking, stats = self._generate(payload, emit, buffer_text, replay_private, context)
                done = stats is not None
                if done:
                    self.last_stats = stats
            except DeepInfraRefusal as exc:
                # A provider may count more tokens than our estimate. Refit once,
                # only for a proven pre-stream overflow and a strictly smaller history.
                if (exc.category != 'context_overflow' or not exc.completion_rejected or context_cap is not None
                        or not tools or not can_page or not _fit_read_history(
                            messages, projected, seen_messages, tools, literature=compact_literature, refit=True)):
                    raise
                emit('notice', 'The provider could not fit the request. Reopening earlier readings as needed.')
                # Give freed space to the input discrepancy, not back to a larger output request.
                context_cap = wire_output_cap(self.client, payload)
                round_no -= 1
                continue
            except (RepetitionLoop, ToolCallError) as exc:
                # Nothing of such a reply was kept or run, so the same step can be asked again, once.
                self.last_stats = dict(exc.stats)
                emit('discard', '')
                if repetition_retry or call_retry:
                    raise
                emit('notice', f'{str(exc).rstrip(".")}. Retrying this step with the completed tool results.')
                if isinstance(exc, RepetitionLoop):
                    repetition_retry, repeated_provider = True, exc.provider
                else:
                    call_retry = True
                round_no -= 1
                continue
            context_cap = None
            repetition_retry = call_retry = False
            recovery_notes = ''
            if done:
                acknowledge = getattr(self.workspace, 'acknowledge_page_views', None)
                if acknowledge is not None:
                    acknowledge(payload['messages'])
                capture = getattr(self.workspace, 'capture_evidence', None)
                if capture is not None:
                    # Use the visible tool projection, without recovery notes or private reasoning.
                    # A marker for an earlier result is not a new evidence record.
                    capture([dict(row, content=None) if i in projected and i in seen_messages else row
                             for i, row in enumerate(visible) if i > user_index])
                if pending_notice:
                    discovery.acknowledge(role, pending_notice)
                    notice_indexes.append(len(messages) - 1)
                seen_messages = tool_contents()
            late_evidence = done and not calls and tools and tasks and tasks.deliver(messages, final=True)
            if buffer_text and not late_evidence and assistant['content']:
                emit('text', assistant['content'])
            emit('end', '')
            if late_evidence:
                emit('superseded', 'New evidence arrived. Checking it before delivering the answer.')
                if round_no + 1 == self.max_rounds:
                    messages.append({'role': 'user', 'content': RESULTS_ONLY})
                    forced_final = True
                continue
            if not done:
                raise AgentError('Model stream ended before its completion event. This turn was not saved.')
            if on_first_response is not None:
                on_first_response()
                on_first_response = None
            if (self.handoff_schema and self.handoff_schema in tools and len(calls) == 1
                    and self.last_stats.get('done_reason') in ('stop', 'tool_calls')):
                fn = calls[0].get('function', {})
                args = fn.get('arguments')
                if (fn.get('name') == 'return_to_assistant' and isinstance(args, dict)
                        and set(args) == {'missing'} and isinstance(args['missing'], str) and args['missing'].strip()):
                    # An incomplete result goes to the parent for synthesis. It never authorizes an action.
                    self.last_stop_reason = 'The Assistant needs to check an unavailable source.'
                    # Commit the ordinary answer path with the completed evidence trail and no dangling tool.
                    calls = []
                    assistant['content'] = 'Missing evidence: ' + args['missing'].strip()
            if calls:
                assistant['tool_calls'] = calls
                # Hosted DeepSeek consumes the preceding reasoning when continuing
                # an accepted tool call. It belongs to this active task only.
                if thinking and is_ds4(self) and self.last_stats.get('done_reason') in ('tool_calls', 'stop'):
                    tool_reasoning[len(messages)] = thinking
            # A reasoning-only or interrupted response has no assistant turn to replay.
            # A tool call, even with no prose, must stay paired with its results.
            if calls or assistant['content'].strip():
                messages.append(assistant)
            if self.last_stats.get('done_reason') == 'length':
                emit('notice', 'Generation hit its output limit; any displayed argument may be incomplete.')
            if calls:
                if not tools:
                    raise AgentError('Tool budget exceeded; this turn was not saved. Previously approved actions remain applied.')
                progress = False
                batch = tasks.batch(calls, tools, publish) if tasks else None
                for call in calls:
                    fn = call.get('function', {})
                    name = fn.get('name', '')
                    args = fn.get('arguments', {})
                    emit('tool', name + ' ' + json.dumps(args, ensure_ascii=False)[:240])
                    result = next(batch) if batch is not None else None
                    if result is None:
                        if name not in {tool['function']['name'] for tool in tools}:
                            result = 'Tool error: this tool is unavailable for the current task.'
                        else:
                            with discovery.retrieving(role) if discovery is not None else nullcontext():
                                result = tasks.execute(name, args) if tasks else self.workspace.execute(name, args)
                                if discovery is not None:
                                    result = publish(name, args, result)
                    tool_message = {'role': 'tool', 'tool_name': name, 'content': result}
                    if open_ended and not result.startswith('Tool error'):
                        # Waiting longer for the same lookup is not new evidence.
                        observation = None if tasks and tasks.pending_receipts([tool_message]) else result
                        signature = hashlib.sha256(json.dumps([name, args, observation], sort_keys=True).encode()).digest()
                        progress |= signature not in seen_tools
                        seen_tools.add(signature)
                    if call.get('id'):
                        tool_message['tool_call_id'] = call['id']
                    messages.append(tool_message)
                    emit('result', result[:200])
                feedback = getattr(self.workspace, 'tool_feedback', None)
                if feedback:
                    advice = feedback(messages[-len(calls):])
                    if advice:
                        said, repeated = advice
                        progress &= not repeated  # The workspace compares the records themselves.
                        messages.append({'role': 'user', 'content': said})
                # Images a tool of this round rendered for the model (Revise's look_document) follow the results.
                shown = getattr(self.workspace, 'take_images', None)
                shown = shown() if shown else None
                if shown:
                    from . import images
                    messages.append(images.shown(self, messages, *shown))
                stalled_rounds = 0 if progress else stalled_rounds + 1
                if open_ended and stalled_rounds == 3:
                    messages.append({'role': 'user', 'content': REPEATED})
                elif open_ended and stalled_rounds >= 6:
                    self.tools_withdrawn = 'six tool rounds in a row repeated earlier work or failed'
                    emit('notice', 'The last six tool rounds repeated earlier work or failed. Requesting the findings.')
                    messages.append({'role': 'user', 'content': RESULTS_ONLY})
                    forced_final = True
                elif round_no + 1 == self.max_rounds:
                    self.tools_withdrawn = 'the limit of tool rounds was reached'
                    emit('notice', 'Tool-round limit reached. Requesting a final answer without further tools.')
                    messages.append({'role': 'user', 'content': RESULTS_ONLY})
                    forced_final = True
                continue
            exhausted = self.last_stats.get('done_reason') == 'length'
            retry_empty = (recover_empty_tool_answer and round_no > 0) and not exhausted
            note = getattr(self, 'continue_after_length', '')
            if (note and exhausted and not assistant['content'].strip() and not answer_now
                    and (open_ended or round_no + 1 < self.max_rounds) and continued < getattr(self, 'continue_limit', 3)):
                # A tool loop (the Review's referees) whose round used its whole allowance thinking: the loop goes on
                # with its tools, given the end of that reasoning, instead of stopping with a final answer.
                continued += 1
                emit('notice', 'Output limit reached while reasoning; continuing with the tools.')
                recovery_notes = thinking[-getattr(self, 'continue_tail', input_limit(self, 'recovery_note', 4000)):]
                messages.append({'role': 'user', 'content': note})
                continue
            if not assistant['content'].strip() and not answer_now and (exhausted or retry_empty):
                # The reasoning (or an unfinished tool call) used the whole allowance, or a worker wrote
                # nothing after its tool results: one more call, without reasoning or tools, asks for
                # the answer instead of returning nothing.
                answer_now = True
                recovery_notes = thinking[-input_limit(self, 'recovery_note', 4000):]
                if retry_empty:
                    emit('notice', 'The model returned an empty answer. Requesting its conclusion.')
                    prompt = 'Give your final mathematical answer using the work above. Identify any unresolved points.'
                else:
                    emit('notice', 'Output limit reached while reasoning; asking for the answer now.')
                    prompt = ANSWER_NOW
                if discovery is not None and role == 'researcher':
                    prompt = 'Conclude the independent search with DONE. The author writes the answer.'
                messages.append({'role': 'user', 'content': prompt})
                continue
            if not assistant['content'].strip():
                # A worker's stop reason reaches the parent, which repeats it to the user: no controller terms.
                if answer_now and recover_empty_tool_answer:
                    self.last_stop_reason = 'No written conclusion was produced.'
                else:
                    self.last_stop_reason = ('Output limit reached while reasoning; no written conclusion was produced.'
                                             if answer_now else 'The model returned no final answer.')
                emit('notice', self.last_stop_reason)
            elif self.last_stats.get('done_reason') == 'length':
                self.last_stop_reason = 'Generation hit its output limit; the written answer is incomplete.'
            elif (check_answer := getattr(self.workspace, 'check_answer', None)) is not None:
                assistant['content'], feedback = check_answer(assistant['content'])
                if feedback:
                    emit('notice', 'Checking the draft against the saved evidence.')
                    messages.append({'role': 'user', 'content': feedback})
                    continue
            # Recovery notes belong only to that one request; scratch thinking is never kept in history.
            for message in messages:
                message.pop('thinking', None)
            self.history = messages
            return assistant['content']
