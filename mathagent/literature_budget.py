# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Meter the two independent Agent loops against a single saved Literature job."""

from contextlib import nullcontext
import json
import math
import os
import time

from .agent import AgentError
from .assistant_budget import AssistantAdmissionRefused
from .backends import TokenBudgetError, ToolCallError
from .call_policy import context_input, count_input, wire_output_cap
from .deepinfra import generation_deadline
from .explore_tasks import active_check, fork_cancellable
from .ledger import MAX_STREAM_BYTES
from .model_limits import remaining_work_time
from .research import ResearchBudget, remaining_limit, usable_completion


class LiteratureBudget:
    """Only the native job is charged here. A delegated client's own tree meter stays in place."""

    def __init__(self, runner, client, role='author'):
        self.runner, self.client, self.role = runner, client, role

    def __getattr__(self, name):
        return getattr(self.client, name)

    @property
    def timeout(self):
        return self.client.timeout

    @timeout.setter
    def timeout(self, value):
        self.client.timeout = value

    def fork_for_review(self, cancel):
        peer = fork_cancellable(self.client, cancel)
        if peer is not None:
            return type(self)(self.runner, peer, 'check' if active_check.get() else 'researcher')

    def _available(self, key):
        state = self.runner.state
        native = remaining_limit(state['settings'], 'max_' + key, state[key + '_charged'])
        return min(native, getattr(self.client, 'remaining_' + key, math.inf))

    def _for_fitting(self, key):
        # Like ReadingClient, fit the prompt before treating a sibling's temporary reservation as
        # spent. Only _reserve can admit a call and it uses the actual balance under the job lock.
        with self.runner._mutex:
            held = sum(c['reserved_' + key] for c in self.runner.state['calls'] if c['status'] == 'running')
            return self._available(key) + held

    @property
    def remaining_tokens(self):
        return self._for_fitting('tokens')

    @property
    def remaining_input_tokens(self):
        return self._for_fitting('input_tokens')

    @property
    def remaining_seconds(self):
        left = remaining_work_time(self.runner.state['settings']['max_seconds'], self.runner._elapsed())
        return max(0, min(left, getattr(self.client, 'remaining_seconds', math.inf)))

    def _check(self):
        self.runner._cancel()
        cancel = getattr(self.client, 'cancel', None)
        if cancel is not None and cancel.is_set():
            raise KeyboardInterrupt
        self.runner._check_time()

    def _reserve(self, payload):
        runner = self.runner
        count, method = count_input(self.client, payload)
        options = payload['options']
        desired = options['num_predict']
        wire = wire_output_cap(self.client, payload, desired)
        room = options['num_ctx'] - context_input(self.client, payload, count, wire) - 1
        with runner._budget_changed:
            # Another reader may have reserved its full allowance after this turn was fitted.
            while True:
                self._check()
                available, inputs = self._available('tokens'), self._available('input_tokens')
                active = sum(c['status'] == 'running' for c in runner.state['calls'])
                if not active or (active < runner.concurrency and available >= desired and inputs >= count):
                    break
                left = self.remaining_seconds
                if left <= 0:
                    raise AssistantAdmissionRefused('Time elapsed waiting for another literature call.')
                runner._budget_changed.wait(timeout=min(.5, left))
            if available < 128:
                raise ResearchBudget('The review has insufficient output tokens for another call.', resource='tokens')
            if inputs < count:
                raise ResearchBudget(f'The next literature call needs {count:,} input tokens. '
                                     f'Only {inputs:,} remain in the cumulative input allowance.', resource='input_tokens')
            cap = int(min(wire, available, room, getattr(runner.agent, 'document_output_cap', None) or wire))
            if cap < 1:
                raise AssistantAdmissionRefused('No context remains for the literature review answer.')
            options['num_predict'] = min(desired, cap)
            if wire > cap:
                payload['_sh_output_limit'] = cap
            # Private tool continuation survives only in the active Agent, never in a replay request.
            messages = [{k: v for k, v in msg.items() if k not in ('thinking', 'reasoning', 'reasoning_content')}
                        for msg in payload['messages']]
            request = runner._artifact(self.role + '-request', json.dumps(dict(payload, messages=messages),
                                                                         ensure_ascii=False))
            stream = runner._artifact(self.role + '-stream', '')
            call = dict(role=self.role, phase=runner.state['phase'], status='running', request=request,
                        stream=stream, reserved_tokens=cap, reserved_input_tokens=count,
                        allocation=dict(input_tokens=count, method=method, output_tokens=cap),
                        started=round(runner._elapsed(), 1))
            runner.state['calls'].append(call)
            runner.state['rounds_started'] = len(runner.state['calls'])
            runner.state['tokens_charged'] += cap
            runner.state['input_tokens_charged'] += count
            try:
                runner._save()
            except BaseException:
                # The request never left the machine. Do not retain an in-flight call on a failed save.
                runner._interrupt_call(call, AssistantAdmissionRefused('Could not save the model reservation.'))
                runner._budget_changed.notify_all()
                raise
            return call

    def _settle(self, call, event):
        stats = {k: event[k] for k in ('done_reason', 'eval_count', 'prompt_eval_count') if k in event}
        cap = call['reserved_tokens']
        if type(stats.get('eval_count')) is int and stats['eval_count'] > cap:
            raise TokenBudgetError(stats, cap)
        for key, counter, reserved in (('eval_count', 'tokens_charged', cap),
                                       ('prompt_eval_count', 'input_tokens_charged', call['reserved_input_tokens'])):
            if type(stats.get(key)) is int and stats[key] >= 0:
                self.runner.state[counter] += stats[key] - reserved
        call['stats'] = stats
        call['status'] = ('complete' if usable_completion(stats, cap) else
                          'truncated' if stats.get('done_reason') == 'length' else 'incomplete')

    def stream(self, payload):
        self._check()
        # Admission is reentrant on both the shared Assistant and the GUI transports. A cancelled
        # waiter has sent nothing and should have no reservation to settle.
        slot = getattr(self.client, 'inference_slot', None)
        deadline = generation_deadline(self.remaining_seconds)
        try:
            with slot(deadline=deadline) if slot else nullcontext():
                yield from self._stream(payload)
        except TimeoutError as exc:
            raise ResearchBudget('The literature review ran out of time waiting for inference.', resource='seconds') from exc

    def _stream(self, payload):
        runner, client = self.runner, self.client
        call = self._reserve(payload)
        started, events = time.monotonic(), None
        timeout = getattr(client, 'timeout', None)
        try:
            if timeout is not None:
                client.timeout = max(.1, min(timeout, self.remaining_seconds))
            fd = os.open(runner.directory / 'artifacts' / call['stream'], os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
            with os.fdopen(fd, 'wb') as output:
                size, last_sync = 0, started
                if self.remaining_seconds <= 0:
                    raise AssistantAdmissionRefused('Time elapsed before the literature call could start.')
                events = client.stream(payload)
                for event in events:
                    row = (json.dumps(event, ensure_ascii=False) + '\n').encode()
                    size += len(row)
                    if size > MAX_STREAM_BYTES:
                        raise ResearchBudget('The literature review model stream exceeded the journal limit.')
                    output.write(row)
                    output.flush()
                    if time.monotonic() - last_sync >= .5 or event.get('done'):
                        os.fsync(output.fileno())
                        last_sync = time.monotonic()
                    if event.get('done'):
                        with runner._mutex:
                            if call['status'] != 'running':
                                raise AgentError('Duplicate completion event in literature review.')
                            self._settle(call, event)
                    else:
                        self._check()
                    yield event
                if call['status'] == 'running':
                    raise AgentError('Model stream ended without completion; partial output saved')
        except BaseException as exc:
            with runner._mutex:
                if isinstance(exc, ToolCallError) and call['status'] == 'running':
                    self._settle(call, exc.stats)
                    call['status'] = 'invalid_tools'
                else:
                    runner._interrupt_call(call, exc)
            raise
        finally:
            try:
                if hasattr(events, 'close'):
                    events.close()
            finally:
                if timeout is not None:
                    client.timeout = timeout
                with runner._budget_changed:
                    call['seconds'] = round(time.monotonic() - started, 1)
                    runner._budget_changed.notify_all()
                    runner._save()
