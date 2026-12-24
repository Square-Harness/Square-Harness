# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The conversation loop: one Assistant step at a time per conversation, fed by the saved inbox.

A message the user sends is saved at once with a ``message`` event (``Hub.post_message``); a run's end adds a
``run_end`` or ``run_paused`` event in the write that ends it; Resume all adds ``resume`` events; scheduled work whose
predecessors have ended adds a ``due`` event (its chain, or None: then a start message opens a chain for it, stage 3,
3.3). When no step of the
conversation is live, the loop takes the oldest event that can start and starts one step of that event's chain
with every startable event of the same chain (3.3 of the stage-2 specification). It is poked after each of those
writes and after each step; it never starts at boot and has no timer.

The loop's lock is a leaf lock: never held while calling the store, the hub or the run executor.
"""
import threading

from . import runs as _runs, store

RUN_EVENTS = ('run_end', 'run_paused', 'blocker')
STARTABLE = ('message', *RUN_EVENTS, 'resume', 'due', 'continue')
# Chains whose rules need a whole batch of results at once wake once the batch has ended (3.8, Q2).
# The required skills of Orchestrator._required_worker.
BATCH_MODES = ('explain', 'quick_review', 'referee', 'detailed_review', 'typo_check', 'literature', 'writeup', 'summarize',
               'document', 'revise', 'tikz', 'python_lab', 'sanity_check')


def _batch_open(chat, event, records):
    """Whether a run event must wait for the other runs of its batch (a review with its literature companion, or a
    chain whose required skill reads the whole batch)."""
    record = records.get(event.get('run')) or {}
    state = store.chain_state(chat, event.get('chain')) or {}
    child_id = (record.get('origin') or {}).get('child')
    children = [c for c in state.get('children') or [] if isinstance(c, dict)]
    child = next((c for c in children if c.get('id') == child_id), None)
    if child is None:
        return False
    batch = [c for c in children if c.get('batch_id') == child.get('batch_id')]
    together = (state.get('required_mode') in BATCH_MODES
                or any(c.get('companion') for c in batch))
    if not together:
        return False
    for other in batch:
        if other.get('id') == child_id:
            continue
        found = next((r for r in reversed(list(records.values()))
                      if (r.get('origin') or {}).get('child') == other.get('id')), None)
        if found is not None and found.get('state') not in _runs.FINAL:
            return True
    return False


def startable(chat, *, waiting=()):
    """(chain id, [events]) of the step to start now, or None: the oldest event that can start, and every event of
    that chain that can start, in inbox order."""
    events = store.inbox(chat)
    if not events:
        return None
    records = store.run_records(chat)

    held_any = any(state.get('held') for state in store.open_chains(chat))

    def can_start(event):
        if event.get('chain') in waiting:
            return False  # Never wake a chain in the middle of an observed native call.
        if event.get('kind') not in STARTABLE or event.get('held'):
            return False  # a message held by a pause before its first step saved anything waits for Resume all
        if event.get('kind') == 'resume' and event.get('command_ready') and (
                store.chain_state(chat, event.get('chain')) or {}).get('held'):
            return False
        if event.get('kind') in (*RUN_EVENTS, 'due', 'continue', 'resume') and store.message_pending(chat, None, waiting=waiting):
            return False  # Reconcile the user's latest instructions before acting on queued observations.
        if event.get('kind') in RUN_EVENTS:
            # A report wakes its owner while the assignment is live. Keep it through a pause.
            if event['kind'] == 'blocker':
                record = records.get(event.get('run')) or {}
                if _runs.effective(record, store.BOOT, True).get('state') in ('pausing', 'paused'):
                    return False
            state = store.chain_state(chat, event.get('chain')) or {}
            if state.get('held') or event['kind'] != 'blocker' and _batch_open(chat, event, records):
                return False
        if event.get('kind') in ('due', 'continue'):
            # Held like a run event while its chain is held (Pause all); one with no chain while any chain is held.
            if event.get('chain') is None:
                return not held_any
            return not (store.chain_state(chat, event.get('chain')) or {}).get('held')
        return True

    first = next((event for event in events if can_start(event)), None)
    if first is None:
        return None
    chain = first.get('chain')
    return chain, [event for event in events if event.get('chain') == chain and can_start(event)]


class ConversationLoop:
    def __init__(self, hub):
        self.hub = hub
        self._lock = threading.Lock()
        self._steps = {}        # chat id -> the live step Task
        self._commands = {}     # (chat, chain) -> live native observation, never restored from disk
        self._command_resumes = {}  # (chat, event) -> native wait, only until step admission
        self._deciding = set()  # chat ids whose decision thread runs
        self._again = set()     # chat ids poked while their decision ran
        self._closed = threading.Condition(self._lock)

    def poke(self, chat_id):
        """Something may be ready (a message saved, a run ended, a step ended, Resume all): decide in a short thread,
        so that the caller never waits for a model call."""
        if not chat_id:
            return
        with self._lock:
            if chat_id in self._deciding:
                self._again.add(chat_id)
                return
            self._deciding.add(chat_id)
        threading.Thread(target=self._decide, args=(chat_id,), name='square-loop-' + chat_id[:8], daemon=True).start()

    def step_task(self, chat_id):
        with self._lock:
            return self._steps.get(chat_id)

    def live(self):
        with self._lock:
            return dict(self._steps)

    def attach(self, chat_id, task):
        """Called by the hub when it registers a step, before the step's thread starts."""
        with self._lock:
            self._steps[chat_id] = task

    def commands(self, chat_id):
        with self._lock:
            return {chain: wait for (chat, chain), wait in self._commands.items() if chat == chat_id}

    def observed_chats(self):
        """Keep the original workspace and project through the handoff to the resumed step."""
        with self._lock:
            return {chat for chat, _ in self._commands} | {chat for chat, _ in self._command_resumes}

    def clear_command_resumes(self, chat_id):
        """A pause or stop has held or removed this conversation's events."""
        with self._lock:
            self._command_resumes = {k: v for k, v in self._command_resumes.items() if k[0] != chat_id}

    def command_resume(self, chat_id, chain, event_ids):
        """A saved resume event alone cannot recreate a live command handoff."""
        with self._lock:
            for event_id in event_ids:
                wait = self._command_resumes.get((chat_id, event_id))
                if wait is not None and wait.turn == chain and not wait.closed.is_set():
                    return wait

    def observe(self, chat_id, chain, wait):
        with self._lock:
            self._commands[chat_id, chain] = wait

    def release(self, chat_id, chain, wait, *, resume=None):
        with self._lock:
            if self._commands.get((chat_id, chain)) is wait:
                del self._commands[chat_id, chain]
                if resume is not None:
                    self._command_resumes[chat_id, resume] = wait
                return True
            return False

    def step_ended(self, chat_id, task):
        with self._lock:
            if self._steps.get(chat_id) is task:
                del self._steps[chat_id]
            self._closed.notify_all()
        self.poke(chat_id)

    def _decide(self, chat_id):
        while True:
            try:
                self._decide_once(chat_id)
            except Exception as exc:  # noqa: BLE001 - a loop decision must never kill the caller's thread
                import sys
                print(f'Conversation {chat_id}: no step started: {type(exc).__name__}: {exc}', file=sys.stderr, flush=True)
            with self._lock:
                if chat_id in self._again:
                    self._again.discard(chat_id)
                    continue
                self._deciding.discard(chat_id)
                self._closed.notify_all()
                return

    def _decide_once(self, chat_id):
        hub = self.hub
        if hub._closing:
            return
        with self._lock:
            if chat_id in self._steps:
                return
        try:
            chat = store.load_chat(hub.root, chat_id)
        except (OSError, ValueError, store.NotFound):
            return
        if chat.get('mode') != 'free':
            return
        found = startable(chat, waiting=self.commands(chat_id))
        if found is None:
            hub.loop_idle(chat_id)
            return
        chain, events = found
        try:
            hub._start_step(chat_id, chain, events)
        finally:
            # The step is registered or admission failed. A second command of the same
            # chain may already have finished, so retire only the selected events.
            if any(event.get('command_ready') for event in events):
                with self._lock:
                    for event in events:
                        self._command_resumes.pop((chat_id, event['id']), None)
        if self.step_task(chat_id) is None:
            # A drop, hold or investigation handoff leaves the conversation free immediately.
            # Continue only when the head changed: a busy or unavailable request must not spin.
            ready = startable(store.load_chat(hub.root, chat_id), waiting=self.commands(chat_id))
            if ready and ready[1][0]['id'] != events[0]['id']:
                self.poke(chat_id)

    def wait_closed(self, chat_id, chain_id, timeout=None):
        """Wait until a chain has closed and no step of the conversation is live (the terminal, 5.11). Returns the
        chain's saved state (or None when the conversation is gone)."""
        import time
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            try:
                chat = store.load_chat(self.hub.root, chat_id)
            except (OSError, ValueError, store.NotFound):
                return None
            state = store.chain_state(chat, chain_id)
            with self._lock:
                idle = (chat_id not in self._steps and chat_id not in self._deciding
                        and (chat_id, chain_id) not in self._commands)
                if idle and (state is None or not store.chain_open(chat, state)
                             or (state.get('status') in ('interrupted', 'incomplete', 'running')
                                 and not store.inbox(chat) and not any(
                                     r.get('state') in ('waiting', 'running', 'pausing')
                                     for r in store.run_records(chat).values() if r.get('for') == chain_id))):
                    return state
                if deadline is not None and time.monotonic() >= deadline:
                    return state
                self._closed.wait(0.2)
