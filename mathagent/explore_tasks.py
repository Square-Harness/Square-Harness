# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Turn-scoped background checks and delivery of their evidence to the working agent."""
import copy
import hashlib
import json
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed, wait
from contextlib import nullcontext
from contextvars import ContextVar, copy_context
from functools import partial
from http.client import HTTPConnection, HTTPSConnection
from itertools import groupby
from urllib.request import HTTPHandler, HTTPSHandler, OpenerDirector

from .literature import LiteratureTools, PROVIDERS, UNLIMITED_SOURCE
from .tools import schema


RETRIEVAL = frozenset(('lookup_identifiers', 'search_papers', 'search_web', 'find_quotes', 'lookup_identifier',
                       'open_paper', 'open_url', 'read_paper', 'search_paper', 'read_page',
                       'search_page', 'read_references', 'read_work', 'trace_citations'))
ELIGIBLE = RETRIEVAL | {'execute_python', 'check_reference'}
# Set only inside the worker which was explicitly asked to run this check.
active_check = ContextVar('explore_background_check', default=None)


class TurnCancellation:
    def __init__(self, cancelled):
        self.parent = cancelled
        self.stopped = threading.Event()

    def is_set(self):
        return self.stopped.is_set() or self.parent()

    def wait(self, seconds):
        end = time.monotonic() + seconds
        while not self.is_set():
            remaining = end - time.monotonic()
            if remaining <= 0:
                return False
            self.stopped.wait(min(.1, remaining))
        return True


class _PeerConnection:
    def __init__(self, *args, cancel, **kwargs):
        super().__init__(*args, **kwargs)
        self.cancel = cancel

    def getresponse(self):
        # The regular Interruptible transport takes over once the response headers have arrived.
        # A server can accept a connection and queue a generation before sending any headers.
        sock = self.sock
        done = threading.Event()
        def watch():
            while not done.wait(0.05):
                if self.cancel.is_set():
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
        watcher = threading.Thread(target=watch, daemon=True, name='explore-check-headers')
        watcher.start()
        try:
            return super().getresponse()
        finally:
            done.set()
            watcher.join()


class _PeerHTTP(_PeerConnection, HTTPConnection):
    pass


class _PeerHTTPS(_PeerConnection, HTTPSConnection):
    pass


class _PeerOpen:
    def do_open(self, connection, request, **options):
        peer = _PeerHTTPS if connection is HTTPSConnection else _PeerHTTP
        return super().do_open(partial(peer, cancel=self.cancel), request, **options)


class _PeerHTTPHandler(_PeerOpen, HTTPHandler):
    pass


class _PeerHTTPSHandler(_PeerOpen, HTTPSHandler):
    pass


def _peer_opener(opener, cancel):
    # Copy configured handlers, including redirect/proxy and TLS policies. Swap only stdlib connections.
    peer = OpenerDirector()
    peer.addheaders = list(opener.addheaders)
    for handler in opener.handlers:
        clone = copy.copy(handler)
        variant = {HTTPHandler: _PeerHTTPHandler, HTTPSHandler: _PeerHTTPSHandler}.get(type(handler))
        if variant:
            clone.__class__ = variant
            clone.cancel = cancel
        peer.add_handler(clone)
    return peer


def fork_cancellable(client, cancel):
    """A private stream transport with independent cancellation but the same provider and quota accounting.

    Known CLI transports acquire the GUI's existing interruptible stream implementation. Unknown/custom
    adapters can supply fork_for_review(cancel) to preserve their own metering and cancellation semantics.
    """
    from .assistant_budget import BudgetClient
    from .agent import Ollama
    from .api_profiles import MLX
    from .backends import LlamaCpp, OpenAICompatible
    from .deepinfra import DeepInfra
    from .openrouter import OpenRouter
    from .gui.hub import (Interruptible, InterruptibleDeepInfra, InterruptibleLlamaCpp, InterruptibleMLX,
                          InterruptibleOllama, InterruptibleOpenAI, InterruptibleOpenRouter)

    if isinstance(client, BudgetClient):
        transport = fork_cancellable(client.client, cancel)
        if transport is None:
            return None
        sibling = client.fork(transport, allowance=client.allowance, usage=client.usage,
                              input_allowance=client.input_allowance, slots=client.slots)
        sibling.deadline = client.deadline
        return sibling
    factory = getattr(client, 'fork_for_review', None)
    if factory:
        return factory(cancel)
    if isinstance(client, Interruptible):
        sibling = copy.copy(client)
    else:
        adapters = {Ollama: InterruptibleOllama, DeepInfra: InterruptibleDeepInfra, OpenRouter: InterruptibleOpenRouter,
                    OpenAICompatible: InterruptibleOpenAI, LlamaCpp: InterruptibleLlamaCpp, MLX: InterruptibleMLX}
        adapter = adapters.get(type(client))
        if adapter is None:
            return None
        # Carry the configured transport, including its provider allowlist, privacy/usage settings and opener.
        # Reconstructing it from the environment could silently change the provider for a saved job.
        sibling = adapter.__new__(adapter)
        vars(sibling).update(vars(client))
        sibling.owner = sibling.pool = sibling.on_model_wait = None
    sibling.cancel = cancel
    sibling._active_responses = {}
    sibling._response_lock = threading.Lock()
    sibling._admitted = threading.local()
    sibling.opener = _peer_opener(client.opener, cancel)
    return sibling


class ExploreTasks:
    def __init__(self, workspace):
        self.workspace = workspace
        self.cancel = TurnCancellation(getattr(workspace, 'cancelled', lambda: False))
        self.pool = ThreadPoolExecutor(thread_name_prefix='explore-check')
        self.records = {}
        self.delivered = {}
        self.futures = {}
        self.cancellations = {}
        self.lock = threading.RLock()
        # Size a page, choose its continuation and charge it against one balance.
        # The two roles can retrieve independently when neither has a finite source allowance.
        library = getattr(workspace, 'literature', None)
        exchange = getattr(workspace, 'review_exchange', None)
        self.ordered_sources = (isinstance(library, LiteratureTools)
                                and (library._budget_parent is not None or library.max_requests != UNLIMITED_SOURCE
                                     or library.max_chars != UNLIMITED_SOURCE))
        self.library_lock = exchange.library_lock if self.ordered_sources and exchange is not None else threading.RLock()
        self.search_lock = threading.RLock()

    def __enter__(self):
        library = getattr(self.workspace, 'literature', None)
        if library is not None:
            self.original_cancelled = library.cancelled
            def cancelled():
                slot = active_check.get()
                if slot and slot[0] is self and self.cancellations[slot[1]].is_set():
                    return True
                return self.cancel.is_set() or self.original_cancelled()
            library.cancelled = cancelled
        return self

    def __exit__(self, *exc):
        # A failed or paused turn must release every inference and sandbox worker before its job lock.
        self.cancel.stopped.set()
        try:
            self.pool.shutdown(wait=True, cancel_futures=True)
        finally:
            library = getattr(self.workspace, 'literature', None)
            if library is not None:
                library.cancelled = self.original_cancelled

    @staticmethod
    def schemas(original, *, compact=False, deferred=False):
        offered = copy.deepcopy(original)
        available = False
        shared = ''
        for spec in offered:
            fn = spec['function']
            if fn['name'] in ELIGIBLE:
                available = True
                fn['parameters']['properties']['background'] = {
                    'type': 'boolean', 'description': 'Set true when independent work remains. Returns a check ID '
                    'immediately. Its evidence is delivered at a model boundary. Omit to use the result immediately.'}
                fn['parameters']['properties']['required_for_report'] = {
                    'type': 'boolean', 'description': 'For a background check, default true: join before writing the '
                    'final answer. Set false only for optional exploration that can be dropped without compromising '
                    'the requested scope or your verdict. An explicitly requested verification is required.'}
                if compact and fn['name'] != 'check_reference':
                    # Keep every tool and option. Describe common flags once when space is scarce.
                    props = fn['parameters']['properties']
                    shared = ''.join(f" {k}: {props[k].pop('description')}" for k in ('background', 'required_for_report'))
                if fn['name'] == 'check_reference':
                    fn['parameters']['required'].append('required_for_report')
                    fn['parameters']['properties']['required_for_report']['description'] = (
                        'Would omitting or qualifying this specific citation leave the user’s request unanswered '
                        'or a central claim unsupported? If yes, true. If another source already supports the '
                        'claim and this citation would add only context, false. Optional checks run in the '
                        'background and supply evidence only if finished before delivery.')
        if available:
            options = {'check_id': {'type': 'string'}}
            if deferred:
                options['optional'] = {'type': 'boolean', 'description':
                    'For deferred batch reads only, set true to stop waiting if this lead is no longer needed. '
                    'Never drop a requested verification.'}
            offered.append(schema('await_background_check', 'Wait for one submitted check when further work depends '
                                  'on it. Completed checks arrive automatically; do not poll.' + shared,
                                  options, ['check_id']))
        return offered

    def _parallel_sources(self, library):
        return (isinstance(library, LiteratureTools) and library.online and not self.ordered_sources
                and library.assigned_sources is None and getattr(library, 'permitted_pages', None) is None)

    def _access(self, name, arguments):
        # PDF extraction and text search can change a shared LiteratureTools deadline.
        if getattr(self.workspace, 'immutable_excerpts', False) and name in ('read_file', 'search_text'):
            return nullcontext()
        # A background read can use arXiv and Crossref (also used by zbMATH).
        # Only split out indexes that the frozen reader never consults internally.
        if name == 'search_web' or (name == 'search_papers'
                                    and arguments.get('provider') in ('semantic_scholar', 'openlibrary')):
            library = getattr(self.workspace, 'literature', None)
            if (type(library) is LiteratureTools and self._parallel_sources(library)
                    and getattr(self.workspace, 'parallel_metadata', False)
                    and not getattr(self.workspace, 'review_role', None)
                    and getattr(self.workspace, 'discovery', None) is None and library.paper_opening is None):
                return self.search_lock
        uses_library = (name in RETRIEVAL or (self.ordered_sources and name == 'check_reference') or
                        name == 'search_text' and
                        ('.pdf' in getattr(self.workspace, 'readable', ()) or
                         any(str(p).lower().endswith('.pdf') for p in getattr(self.workspace, 'pinned', ()))) or
                        name == 'read_file' and str(arguments.get('path', '')).lower().endswith('.pdf'))
        return self.library_lock if uses_library else nullcontext()

    def batch(self, calls, tools, publish, *, response_seconds=None):
        """Yield one result per call, or None for a barrier the agent must run itself."""
        shelf = getattr(self.workspace, 'discovery', None)
        role = getattr(self.workspace, 'review_role', None)
        library = getattr(self.workspace, 'literature', None)
        if (not self._parallel_sources(library)
                or (shelf is not None and role not in ('author', 'researcher'))):
            yield from (None for _ in calls)
            return
        guarded = library.allowed_local_sources is not None or getattr(library, 'outbound_guard', None) is not None
        if guarded and (type(library) is not LiteratureTools or not getattr(self.workspace, 'parallel_metadata', False)):
            yield from (None for _ in calls)
            return
        # These operations use the existing transport gates, atomic cache and locked
        # counters. They never open a new document or change a shared PDF deadline.
        allowed = {'lookup_identifier', 'search_papers', 'search_web'}
        # A batch made entirely of opens can progress in order, never in parallel.
        opens = {'open_paper', 'open_url'}
        if guarded and all(c.get('function', {}).get('name') in opens for c in calls):
            allowed = opens.copy()
        if not guarded:
            allowed.update(('read_paper', 'search_paper'))
        allowed.intersection_update(t['function']['name'] for t in tools)

        def independent(call):
            nonlocal response_seconds
            fn = call.get('function', {})
            name = fn.get('name')
            if name not in allowed:
                return None
            args = fn.get('arguments', {})
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    return None
            if not isinstance(args, dict):
                return None
            args = dict(args)
            if 'background' in args or 'required_for_report' in args:
                response_seconds = None  # Respect explicit scheduling for the entire batch.
            if args.pop('background', False) is not False or args.pop('required_for_report', True) is not True:
                return None
            if guarded and name == 'search_papers' and args.get('provider', 'arxiv') not in PROVIDERS:
                return None
            return name, args

        def run(indices, results):
            stream = shelf is not None and not guarded
            with shelf.retrieving(role) if stream else nullcontext():
                if self.cancel.is_set():
                    raise KeyboardInterrupt
                if not guarded and len(indices) > 1 and any(
                        t['function']['name'] == 'lookup_identifier' for t in self.workspace.schemas()):
                    library.prefetch_arxiv(lookups.values())
                for i in indices:
                    if self.cancel.is_set():
                        raise KeyboardInterrupt
                    if guarded and role == 'researcher' and shelf is not None and shelf.closing:
                        # The author waits for admitted requests. Do not start the
                        # rest of a queue while the final snapshot is pending.
                        break
                    name, args = items[i]
                    result = self.workspace.execute(name, args)
                    results[i] = publish(name, args, result) if stream else result
                return results

        def submit(indices, results=None):
            return self.pool.submit(copy_context().run, run, indices, {} if results is None else results)

        for safe, group in groupby(map(independent, calls), key=bool):
            items = list(group)
            if not safe or len(items) == 1 or any(not f.done() for f in self.futures.values()):
                yield from (None for _ in items)
                continue
            keys = {self._check_id(*item) for item in items}
            if len(keys) != len(items) or not keys.isdisjoint(self.records):
                # Respect repeated calls and reuse any prior background receipt.
                yield from (None for _ in items)
                continue
            if guarded:
                # One serial queue per catalog and one for web. Keep individual guards,
                # rate gates and retries, and assign source IDs in the requested order.
                queues = {}
                for i, (name, args) in enumerate(items):
                    provider = name
                    if name in opens:
                        provider = 'documents'
                    elif name == 'search_papers':
                        provider = args.get('provider', 'arxiv')
                    elif name == 'lookup_identifier':
                        raw = args.get('identifier')
                        key = library.arxiv_lookup_key(raw.rstrip('.,;')) if isinstance(raw, str) else None
                        provider = 'arxiv' if key else 'crossref'
                    queues.setdefault(provider, []).append(i)
                if len(queues) == 1:
                    if response_seconds is not None and len(items) == len(calls):
                        yield from self._serial_reads(items, response_seconds)
                    else:
                        yield from (None for _ in items)
                    continue
                with shelf.retrieving(role) if shelf is not None else nullcontext():
                    # Each queue owns disjoint slots. Drain before releasing the author's
                    # snapshot, including successes preceding an error in the same queue.
                    results = [None] * len(items)
                    pending = []
                    try:
                        for indices in queues.values():
                            pending.append(submit(indices, results))
                        for future in as_completed(pending):
                            future.result()
                    except BaseException:
                        self.cancel.stopped.set()
                        wait(pending)
                        raise
                    finally:
                        if shelf is not None:
                            for i, result in enumerate(results):
                                if result is not None:
                                    results[i] = publish(*items[i], result)
                    if None in results:
                        raise KeyboardInterrupt
                yield from results
                continue
            # Publish at completion, retain native tool reply order. An exception
            # unwinds through __exit__, cancelling and joining this same turn pool.
            lookups = {i: key for i, (name, args) in enumerate(items)
                       if name == 'lookup_identifier' and args.keys() == {'identifier'}
                       and (key := library.arxiv_lookup_key(args['identifier']))}
            grouped = submit(tuple(lookups)) if lookups else None
            futures = [grouped if i in lookups else submit((i,)) for i in range(len(items))]
            for i, future in enumerate(futures):
                yield future.result()[i]

    def _serial_reads(self, items, response_seconds):
        # Once the reader has a result and this queue has taken a whole model
        # step, overlap the remaining reads with its next decision. Keep each
        # accepted request required, in order, under the usual turn cancellation.
        start = time.monotonic()
        previous = None
        for i, (name, args) in enumerate(items):
            elapsed = time.monotonic() - start
            if not i or elapsed < response_seconds:
                yield None
                continue
            yield self.submit(name, args, True, after=previous, elapsed=elapsed)
            previous = self.futures[self._check_id(name, args)]

    def execute(self, name, raw):
        try:
            args = json.loads(raw) if isinstance(raw, str) else raw
            if not isinstance(args, dict):
                raise ValueError('Tool arguments must be an object')
            args = dict(args)
            if name == 'await_background_check':
                return self.await_result(args.get('check_id'), optional=args.get('optional', False))
            if name in ELIGIBLE:
                if name == 'check_reference' and 'required_for_report' not in args:
                    raise ValueError('Choose required_for_report for this citation: true if needed by the user '
                                     'or to support the answer, false if you can omit or qualify it.')
                background = args.pop('background', False)
                required = args.pop('required_for_report', True)
                if not isinstance(background, bool) or not isinstance(required, bool):
                    raise ValueError('background and required_for_report must be booleans')
                if background or (name == 'check_reference' and not required):
                    allowed = {s['function']['name'] for s in self.workspace.schemas()}
                    if name not in allowed:
                        raise ValueError(f'Unknown or disabled tool: {name}')
                    return self.submit(name, args, required)
                if self.records:
                    ident = self._check_id(name, args)
                    if ident in self.records:
                        if required:
                            self.records[ident]['required_for_report'] = True
                        return self.await_result(ident)
            with self._access(name, args):
                return self.workspace.execute(name, args)
        except (TypeError, ValueError) as exc:
            return f'Tool error: {exc}'

    def _check_id(self, name, args):
        key = json.dumps([name, args], ensure_ascii=False, sort_keys=True, separators=(',', ':'))
        ident = 'check-' + hashlib.sha256(key.encode()).hexdigest()[:24]
        # A retry gets a fresh ID. A late await of the old one must still
        # resolve to the exact result already delivered in this turn.
        while ident in self.delivered:
            ident = 'check-' + hashlib.sha256(ident.encode()).hexdigest()[:24]
        return ident

    def submit(self, name, args, required, *, after=None, elapsed=None):
        ident = self._check_id(name, args)
        with self.lock:
            if ident not in self.records:
                if self.cancel.is_set():
                    raise KeyboardInterrupt
                self.records[ident] = {'tool': name, 'required_for_report': required, 'deferred': elapsed is not None}
                self.cancellations[ident] = TurnCancellation(self.cancel.is_set)
                self.futures[ident] = self.pool.submit(copy_context().run, self._run, ident, name, args, after)
            elif required:
                self.records[ident].update(required_for_report=True, deferred=False)
        receipt = {'background_check_id': ident, 'status': 'submitted',
                   'required_for_report': self.records[ident]['required_for_report'],
                   'note': 'Pending; this receipt supplies no evidence.'}
        if elapsed is not None:
            receipt['batch_elapsed_seconds'] = round(elapsed, 2)
            receipt['deferred'] = True
        return json.dumps(receipt)

    def _run(self, ident, name, args, after):
        if after is not None:
            after.result()
        ctx = active_check.set((self, ident))
        cancel = self.cancellations[ident]
        try:
            if cancel.is_set():
                raise KeyboardInterrupt
            shelf = getattr(self.workspace, 'discovery', None) if name in RETRIEVAL else None
            role = getattr(self.workspace, 'review_role', None)
            with shelf.retrieving(role) if shelf is not None else nullcontext():
                with self._access(name, args):
                    if cancel.is_set():
                        raise KeyboardInterrupt
                    result = self.workspace.execute(name, args)
                if shelf is not None:
                    # Do not let finalization race a completed background read. A cancelled
                    # optional job has already been resolved without evidence by deliver().
                    with self.lock:
                        row = self.records[ident]
                        if 'result' not in row:
                            row['result'] = shelf.observe(role, name, args, result)
                    return
        except KeyboardInterrupt:
            if self.records[ident]['deferred']:
                raise
            result = 'Check interrupted; no completed evidence was returned.'
        except Exception as exc:
            if self.records[ident]['deferred']:
                raise
            result = f'Check failed ({type(exc).__name__}): {exc}'
        finally:
            active_check.reset(ctx)
        with self.lock:
            row = self.records[ident]
            row.setdefault('result', result)  # A cancelled optional result is never promoted back into evidence.

    def await_result(self, ident, *, optional=False):
        if not isinstance(optional, bool):
            return 'Tool error: optional must be a boolean'
        if not isinstance(ident, str):
            return 'Tool error: unknown background check ID'
        if ident not in self.records:
            return self.delivered.get(ident, 'Tool error: unknown background check ID')
        if optional:
            if not self.records[ident]['deferred']:
                return 'Tool error: only a deferred batch lead can be made optional'
            self.records[ident]['required_for_report'] = False
        future = self.futures[ident]
        if not future.done() and not self.records[ident]['required_for_report']:
            return ('Optional check is still running and supplies no evidence yet. Continue with independent work. '
                    'If it has become necessary for the requested answer, submit the same tool arguments with '
                    'background=true and required_for_report=true to join the existing check.')
        if not future.cancelled():
            future.result()
        return self._evidence(ident)

    def _evidence(self, ident):
        row = self.records[ident]
        value = row['result']
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            pass
        data = dict(value) if isinstance(value, dict) else {'result': value}
        data.update(background_check_id=ident, background_tool=row['tool'])
        return json.dumps(data, ensure_ascii=False)

    @staticmethod
    def pending_receipts(messages):
        for message in messages:
            if message['role'] == 'tool' and 'background_check_id' in message.get('content', ''):
                try:
                    data = json.loads(message['content'])
                except (ValueError, RecursionError):
                    continue
                if isinstance(data, dict) and data.get('status') == 'submitted':
                    return True
        return False

    def deliver(self, messages, final, *, can_revise=True):
        """Replace submitted receipts by the corresponding real tool output, retaining native tool roles/IDs."""
        if not self.records:
            return False
        if final:
            # Let optional work finish while waiting for any required results.
            for ident in self.futures:
                if self.records[ident].get('required_for_report', True):
                    self.futures[ident].result()
        changed = False
        pending = []
        delivered = set()
        with self.lock:
            for msg in messages:
                if msg['role'] != 'tool' or 'background_check_id' not in msg.get('content', ''):
                    continue
                try:
                    data = json.loads(msg['content'])
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                ident = data.get('background_check_id')
                if not isinstance(ident, str) or ident not in self.records:
                    continue
                if data.get('status') != 'submitted':
                    continue
                if 'result' in self.records[ident]:
                    msg['content'] = self._evidence(ident)
                    if self.records[ident].get('deferred'):
                        self.delivered[ident] = msg['content']
                        delivered.add(ident)
                    changed = True
                else:
                    if data.get('required_for_report') != self.records[ident]['required_for_report']:
                        data['required_for_report'] = self.records[ident]['required_for_report']
                        msg['content'] = json.dumps(data)
                    pending.append((msg, ident))
            # New evidence invalidates this draft and may make another ongoing check necessary.
            # Keep it promotable until the actual final answer, or until the last tool-free call.
            if final and not (changed and can_revise):
                for ident, future in self.futures.items():
                    row = self.records[ident]
                    if 'result' not in row and not row['required_for_report']:
                        self.cancellations[ident].stopped.set()
                        row['result'] = 'Optional check was unfinished at finalization; it supplies no evidence.'
                        future.cancel()
                for msg, ident in pending:
                    msg['content'] = self._evidence(ident)
            # Foreground reads must remain retryable after delivery, including failed attempts.
            for ident in delivered:
                del self.records[ident], self.futures[ident], self.cancellations[ident]
        return changed
