# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Durable inference accounting shared by a concurrent Assistant tree."""
import json
import math
import threading
import time
from contextlib import contextmanager, nullcontext

from .agent import AgentError, ModelNotDispatched
from .backends import MeasuredStreamCancellation, RepetitionLoop, TokenBudgetError, ToolCallError
from .deepinfra import DeepInfraGenerationError, check_dispatch, generation_deadline, rejected_before_inference
from .call_policy import context_input, interrupted_charge, wire_output_cap
from .proof import count_input
from .model_limits import UNLIMITED_SECONDS, remaining_work_time


class AssistantBudget(AgentError):
    pass


class AssistantAdmissionRefused(AssistantBudget, ModelNotDispatched):
    pass


class _Pool:
    def __init__(self, state, checkpoint, concurrency):
        self.state = state
        self.lock = threading.RLock()
        self.slots = threading.BoundedSemaphore(concurrency)
        self.checkpoint = checkpoint
        self.started = time.monotonic()
        self.seconds_before = state['seconds']
        self.excluded_seconds = 0
        self.excluded_since = None
        self.queue_waiters = 0
        self.active_inference = 0

    def admission_change(self, *, queued=0, active=0):
        """Exclude the union of Proof queue waits only while no inference runs."""
        with self.lock:
            now = time.monotonic()
            if self.excluded_since is not None:
                self.excluded_seconds += now - self.excluded_since
            self.queue_waiters += queued
            self.active_inference += active
            self.excluded_since = now if self.queue_waiters and not self.active_inference else None

    def seconds(self):
        now = time.monotonic()
        pending = now - self.excluded_since if self.excluded_since is not None else 0
        return self.seconds_before + now - self.started - self.excluded_seconds - pending


class BudgetClient:
    def __init__(self, client, *, state=None, max_tokens=None, max_input_tokens=None,
                 max_seconds=UNLIMITED_SECONDS, checkpoint=lambda: None, concurrency=2, pool=None,
                 allowance=None, usage=None, adaptive_limits=None, deadline=None, input_allowance=None, slots=None):
        self.client = client
        self.deadline = deadline
        self._admitted = threading.local()
        budget = dict(state or {'tokens': 0, 'input_tokens': 0, 'seconds': 0,
                               'max_tokens': max_tokens, 'max_input_tokens': max_input_tokens,
                               'max_seconds': max_seconds})
        if state is None and adaptive_limits:
            budget['adaptive_limits'] = dict(adaptive_limits)
        for key in ('tokens', 'input_tokens', 'seconds', 'max_tokens', 'max_input_tokens', 'max_seconds'):
            value = budget.get(key)
            if value is None and key in ('max_tokens', 'max_input_tokens'):
                continue
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
                raise ValueError('Invalid Assistant budget: ' + key)
        for key, value in budget.get('adaptive_limits', {}).items():
            if key not in ('max_tokens', 'max_input_tokens', 'max_seconds') or budget[key] is None or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < budget[key]:
                raise ValueError('Invalid adaptive Assistant ceiling: ' + key)
        reserved = budget.get('reserved_tokens', 0)
        if type(reserved) is not int or not 0 <= reserved <= budget['tokens']:
            raise ValueError('Invalid Assistant budget: reserved_tokens')
        measured = budget.setdefault('measured_tokens', 0)
        if type(measured) is not int or not 0 <= measured <= budget['tokens'] - reserved:
            raise ValueError('Invalid Assistant budget: measured_tokens')
        # A restored process cannot still own its old streams. Their charged
        # reservations remain spent, but are no longer displayed as in flight.
        budget['reserved_tokens'] = 0
        self.pool = pool or _Pool(budget, checkpoint, concurrency)
        self.allowance = allowance
        self.input_allowance = input_allowance
        # A worker with its own inference slots (the Review's referees and judges) instead of the tree's: its calls
        # still go through the interface's model-request pool and are charged to the shared budget.
        self.slots = slots if slots is not None else self.pool.slots
        self.usage = usage if usage is not None else {'tokens': 0, 'input_tokens': 0}

    def __getattr__(self, name):
        return getattr(self.client, name)

    @property
    def thinking_budget_policy(self):
        return getattr(self.client, 'thinking_budget_policy', {})

    @thinking_budget_policy.setter
    def thinking_budget_policy(self, value):
        self.client.thinking_budget_policy = value

    @property
    def reasoning_effort(self):
        return self.client.reasoning_effort

    @reasoning_effort.setter
    def reasoning_effort(self, value):
        self.client.reasoning_effort = value

    @property
    def timeout(self):
        return self.client.timeout

    @timeout.setter
    def timeout(self, value):
        self.client.timeout = value

    def fork(self, client, *, allowance, usage, max_seconds=None, input_allowance=None, slots=None):
        deadline = None if max_seconds is None else time.monotonic() + max_seconds
        return BudgetClient(client, pool=self.pool, allowance=allowance, usage=usage, deadline=deadline,
                            input_allowance=input_allowance, slots=slots)

    def adopt(self, *, tokens, input_tokens, seconds, commit=True):
        """Validate and optionally freeze the plan's absolute totals, including framing.

        Absolute limits make this idempotent across an interrupted approval checkpoint.
        """
        caps = dict(max_tokens=tokens, max_input_tokens=input_tokens,
                    max_seconds=UNLIMITED_SECONDS if seconds is None else seconds)
        with self.pool.lock:
            budget = self.pool.state
            for key, value in caps.items():
                ceiling = budget.get('adaptive_limits', {}).get(key, budget[key])
                if value is None and ceiling is None:
                    continue
                if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) or value <= 0:
                    raise ValueError('Invalid investigation ceiling: ' + key)
                if ceiling is not None and value > ceiling:
                    raise AssistantBudget(f'Plan requires {value:g} {key[4:]} in total; the configured ceiling is {ceiling:g}.')
            if commit:
                budget.update(caps)
                budget.pop('adaptive_limits', None)
        if commit:
            self.pool.checkpoint()

    @contextmanager
    def waiting(self):
        """Exclude human confirmation time when no inference is active."""
        self.pool.admission_change(queued=1)
        try:
            yield
        finally:
            self.pool.admission_change(queued=-1)

    def ensure_limits(self, **requested):
        """Promote only saved adaptive limits; explicit caps and usage never change."""
        with self.pool.lock:
            ceilings = self.pool.state.get('adaptive_limits', {})
            for key, value in requested.items():
                if key not in ('max_tokens', 'max_input_tokens', 'max_seconds') or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
                    raise ValueError('Invalid requested Assistant limit: ' + key)
                if key in ceilings and self.pool.state[key] is not None:
                    self.pool.state[key] = max(self.pool.state[key], min(value, ceilings[key]))

    def allow_investigation_time(self, seconds):
        """Enable the multi-worker time allowance only for adaptively timed turns."""
        with self.pool.lock:
            limits = self.pool.state.get('adaptive_limits', {})
            if 'max_seconds' in limits:
                limits['max_seconds'] = max(limits['max_seconds'], seconds)

    @property
    def remaining_tokens(self):
        with self.pool.lock:
            limit = self.pool.state['max_tokens']
            remaining = math.inf if limit is None else max(0, limit - self.pool.state['tokens'])
            if self.allowance is not None:
                remaining = min(remaining, max(0, self.allowance - self.usage['tokens']))
            return remaining

    @property
    def remaining_seconds(self):
        remaining = remaining_work_time(self.pool.state['max_seconds'], self.snapshot()['seconds'])
        if self.deadline is not None:
            waiting = getattr(self._admitted, 'waiting_since', None)
            extension = time.monotonic() - waiting if waiting is not None else 0
            remaining = min(remaining, self.deadline + extension - time.monotonic())
        return max(0, remaining)

    def snapshot(self):
        with self.pool.lock:
            return {**self.pool.state, 'seconds': self.pool.seconds()}

    @contextmanager
    def inference_slot(self, *, deadline=None):
        """Acquire tree capacity before GUI capacity, reentrantly per worker.

        Proof calls this before reserving a generation, without a deadline, to
        exclude capacity waiting. Ordinary calls retain their bounded wait.
        """
        if getattr(self._admitted, 'active', False):
            yield
            return
        cancel = getattr(self.client, 'cancel', None)
        if cancel is not None and cancel.is_set():
            raise KeyboardInterrupt
        if self.remaining_seconds <= 0:
            raise AssistantAdmissionRefused('Assistant time budget exhausted before inference admission.')
        exempt = deadline is None
        if exempt:
            self._admitted.waiting_since = time.monotonic()
            self.pool.admission_change(queued=1)
        acquired, active, waiting = False, False, exempt
        try:
            while not self.slots.acquire(timeout=0.05):
                if cancel is not None and cancel.is_set():
                    raise KeyboardInterrupt
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError('Assistant inference wait exceeded its deadline')
            acquired = True
            if cancel is not None and cancel.is_set():
                raise KeyboardInterrupt
            admission = getattr(self.client, 'inference_slot', None)
            with admission(deadline=deadline) if admission is not None else nullcontext():
                if exempt:
                    elapsed = time.monotonic() - self._admitted.waiting_since
                    if self.deadline is not None:
                        self.deadline += elapsed
                    self._admitted.waiting_since = None
                self.pool.admission_change(queued=-int(waiting), active=1)
                active, waiting = True, False
                self._admitted.active = True
                yield
        finally:
            self._admitted.active = False
            if waiting:
                elapsed = time.monotonic() - self._admitted.waiting_since
                if self.deadline is not None:
                    self.deadline += elapsed
                self._admitted.waiting_since = None
            self.pool.admission_change(queued=-int(waiting), active=-int(active))
            if acquired:
                self.slots.release()

    def stream(self, payload):
        admitted = False
        deadline = generation_deadline(self.remaining_seconds)
        try:
            with self.inference_slot(deadline=deadline):
                if time.monotonic() >= deadline:
                    raise AssistantAdmissionRefused('The time allowance elapsed before model dispatch.')
                check_dispatch()  # Private context may have been withdrawn while waiting for capacity.
                admitted = True
                yield from self._stream(payload)
        except TimeoutError as exc:
            if admitted:
                raise AssistantBudget('Assistant inference timed out during generation.') from exc
            raise AssistantAdmissionRefused('Assistant time budget exhausted while waiting for inference.') from exc

    @property
    def remaining_input_tokens(self):
        """Input tokens this worker may still send: the tree's input limit and the worker's own input allowance."""
        with self.pool.lock:
            limit = self.pool.state['max_input_tokens']
            remaining = math.inf if limit is None else max(0, limit - self.pool.state['input_tokens'])
            if self.input_allowance is not None:
                remaining = min(remaining, max(0, self.input_allowance - self.usage['input_tokens']))
            return remaining

    def _settle_input(self, counted, reserved):
        """Replace a call's input reservation by the provider's count once the call ends (under the pool lock).

        The reservation is an upper bound (a byte count where no tokenizer answers, about three times the real
        tokens): kept, it would exhaust the tree's input pool long before the provider's own count does. A call that
        ends without a count keeps its reservation. Returns the amount now charged for the call."""
        if type(counted) is not int or counted < 0:
            return reserved
        self.pool.state['input_tokens'] = max(0, self.pool.state['input_tokens'] + counted - reserved)
        self.usage['input_tokens'] = max(0, self.usage['input_tokens'] + counted - reserved)
        return counted

    def _settle_estimate(self, cap, streamed):
        """A call stopped here with no usage report: charge the streamed estimate, not the whole cap (call_policy)."""
        estimate = interrupted_charge(cap, streamed)
        with self.pool.lock:
            self.pool.state['reserved_tokens'] -= cap
            self.pool.state['tokens'] -= cap - estimate
            self.usage['tokens'] -= cap - estimate

    def _stream(self, payload):
        cap = payload.get('options', {}).get('num_predict')
        if type(cap) is not int or cap <= 0:
            raise AssistantAdmissionRefused('Model generation needs a positive output cap.')
        # A transport may add reasoning room beyond the requested answer size.
        wire_cap = wire_output_cap(self.client, payload, cap)
        if self.remaining_seconds <= 0:
            raise AssistantAdmissionRefused('Assistant time budget exhausted.')
        count, method = count_input(self.client, payload)
        fitted_input = context_input(self.client, payload, count, wire_cap)
        if fitted_input + cap + 1 > payload['options']['num_ctx']:
            raise ModelNotDispatched('The complete Assistant context does not fit. No hypotheses or worker results were clipped.')
        with self.pool.lock:
            # Older saved adaptive turns may have reached their initial cap
            # through source reads before delegating. Honor only their saved
            # ceilings when fitting the next complete request.
            self.ensure_limits(max_tokens=self.pool.state['tokens'] + cap,
                               max_input_tokens=self.pool.state['input_tokens'] + count)
            if type(cap) is not int or cap <= 0 or cap > self.remaining_tokens:
                raise AssistantAdmissionRefused('Assistant output budget cannot cover the next model call.')
            if wire_cap > cap:
                # Reserve reasoning room atomically with the answer, within both worker and tree limits.
                room = payload['options']['num_ctx'] - fitted_input - 1
                cap = int(min(wire_cap, self.remaining_tokens, room))
                if cap < wire_cap:
                    payload = dict(payload, _sh_output_limit=cap)
                    wire_cap = cap
            if self.input_allowance is not None and self.usage['input_tokens'] + count > self.input_allowance:
                raise AssistantAdmissionRefused('Worker input budget exhausted; no mathematical context was clipped.')
            input_limit = self.pool.state['max_input_tokens']
            if input_limit is not None and self.pool.state['input_tokens'] + count > input_limit:
                raise AssistantAdmissionRefused('Assistant input budget exhausted; no mathematical context was clipped.')
            # Reserve before dispatch. Interrupted or unaccounted calls retain
            # their allowance, so a resume cannot spend those tokens twice.
            self.pool.state['tokens'] += cap
            self.pool.state['reserved_tokens'] += cap
            self.pool.state['input_tokens'] += count
            self.usage['tokens'] += cap
            self.usage['input_tokens'] += count
        self.pool.checkpoint()
        previous_timeout = self.client.timeout
        self.client.timeout = max(0.1, min(previous_timeout, self.remaining_seconds))
        events = None
        charged = False
        reserved = True
        streamed = 0  # characters of answer, reasoning and tool calls received
        try:
            check_dispatch()  # A tokenizer or budget checkpoint may have blocked since admission.
            events = self.client.stream(payload)
            for event in events:
                message = event.get('message') if isinstance(event.get('message'), dict) else {}
                streamed += sum(len(message[k]) for k in ('content', 'thinking') if isinstance(message.get(k), str))
                streamed += len(json.dumps(message['tool_calls'], ensure_ascii=False)) if message.get('tool_calls') else 0
                if not event.get('done') and self.remaining_seconds <= 0:
                    raise AssistantBudget('Assistant time budget exhausted during generation.')
                if event.get('done'):
                    if charged:
                        raise AssistantBudget('Model stream contained duplicate completion events.')
                    charged = True
                    used = event.get('eval_count')
                    if used is not None:
                        if type(used) is not int or used < 0 or used > wire_cap:
                            raise AssistantBudget('Model usage exceeded the reserved Assistant allowance.')
                    with self.pool.lock:
                        self.pool.state['reserved_tokens'] -= cap
                        reserved = False
                        if used is not None:
                            self.pool.state['tokens'] -= cap - used
                            self.usage['tokens'] -= cap - used
                            self.pool.state['measured_tokens'] += used
                        count = self._settle_input(event.get('prompt_eval_count'), count)
                    self.pool.checkpoint()
                yield event
        except (AgentError, KeyboardInterrupt) as exc:
            if reserved and not charged and rejected_before_inference(exc):
                with self.pool.lock:
                    self.pool.state['reserved_tokens'] -= cap
                    reserved = False
                    self.pool.state['tokens'] -= cap
                    self.pool.state['input_tokens'] -= count
                    self.usage['tokens'] -= cap
                    self.usage['input_tokens'] -= count
                raise
            if (reserved and not charged and isinstance(exc, (DeepInfraGenerationError, ToolCallError, TokenBudgetError,
                                                              MeasuredStreamCancellation, RepetitionLoop)) and exc.stats):
                used = exc.stats.get('eval_count')
                if type(used) is not int or used < 0 or (used > wire_cap and not isinstance(exc, TokenBudgetError)):
                    raise AssistantBudget('Invalid token usage on a failed model call.') from exc
                with self.pool.lock:
                    self.pool.state['reserved_tokens'] -= cap
                    reserved = False
                    self.pool.state['tokens'] += used - cap
                    self.usage['tokens'] += used - cap
                    self.pool.state['measured_tokens'] += used
                    count = self._settle_input(exc.stats.get('prompt_eval_count'), count)
                raise
            repetition = exc if isinstance(exc, RepetitionLoop) else exc.__cause__
            if reserved and not charged and (isinstance(exc, KeyboardInterrupt) or isinstance(repetition, RepetitionLoop)):
                if isinstance(repetition, RepetitionLoop):
                    # The transport counted the triggering frame and partial tool arguments before closing.
                    streamed = max(streamed, sum(repetition.stream_progress.values()))
                self._settle_estimate(cap, streamed)
                reserved = False
            if isinstance(exc, AgentError) and not isinstance(exc, TokenBudgetError) and self.remaining_seconds <= 0:
                raise AssistantBudget('Assistant time budget exhausted during generation.') from (
                    repetition if isinstance(repetition, RepetitionLoop) else exc)
            raise
        except GeneratorExit:
            # The worker stopped reading (its own deadline or pause): settle what was streamed.
            if reserved and not charged:
                self._settle_estimate(cap, streamed)
                reserved = False
            raise
        finally:
            try:
                if hasattr(events, 'close'):
                    events.close()
            finally:
                with self.pool.lock:
                    if reserved:
                        self.pool.state['reserved_tokens'] -= cap
                self.client.timeout = previous_timeout
                self.pool.checkpoint()
