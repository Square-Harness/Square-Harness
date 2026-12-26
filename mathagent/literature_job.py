# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Run the independent literature investigation inside a saved Literature review."""
import copy
from urllib.parse import parse_qs, urlsplit

from .agent import Agent, AgentError
from .literature import LiteratureError
from .literature_budget import LiteratureBudget
from .literature_explore import review
from .literature_sources import LiteratureSources
from .model_limits import output_limit
from .proof_tools import outbound_terms
from .reading_review import ManuscriptWorkspace
from .refcheck import nested_checker
from .research import ResearchBudget, research_assignment


def investigate(runner):
    state, base = runner.state, runner.agent
    saved = state['survey']
    sources = LiteratureSources(saved.get('visible_sources'))
    reference = state.get('reference_context')
    objective = research_assignment(reference, state['sources'], base.ctx // 2, state['goal'])

    def display(kind, text):
        # The card carries activity. Only the assembled answer belongs in the conversation.
        if kind in ('notice', 'tool'):
            runner.emit(kind, text)

    def checkpoint(**fields):
        with runner._mutex:
            saved.update(copy.deepcopy(fields), visible_sources=sources.dump())
            if 'draft' in fields:
                state['phase'] = 'check'
            if 'answer' in fields:
                state['phase'] = 'assemble'
            try:
                runner._save()
            except (OSError, ValueError, TypeError) as exc:
                raise AgentError('Could not save the literature investigation.') from exc

    def mark_read(source_id, ranges):
        with runner._mutex:
            state['manuscript_ranges'].setdefault(source_id, []).extend([list(r) for r in ranges])

    def cancelled():
        cancel = getattr(runner, 'cancel', None)
        return (runner._stop.is_set() or base.workspace.cancelled() or
                bool(cancel and (cancel.is_set() if hasattr(cancel, 'is_set') else cancel())))

    # Its own check of copied text stays empty: protect_context covers the same sources and knows what the user asked for.
    workspace = ManuscriptWorkspace(base.workspace, state['sources'], runner.literature, None, mark_read, '', archive={})
    workspace.report_blocker = getattr(base.workspace, 'report_blocker', None)
    guard = workspace.literature.outbound_guard

    def protect_context(url):
        guard(url)
        # Apply the review's private-context policy to both readers and the nested checker.
        # Check decoded parameters separately so a short query is not hidden by its URL.
        terms = outbound_terms(url)
        for values in parse_qs(urlsplit(url).query).values():
            terms.extend(values)
        if len(runner._public_queries(terms)) != len(terms):
            raise LiteratureError('This search repeats words from the user’s files. A published title can be searched once '
                                  'its DOI or arXiv number was looked up. Otherwise use public terms in your own words.')

    workspace.literature.outbound_guard = protect_context
    workspace.cancelled = workspace.literature.cancelled = cancelled
    cap = getattr(base, 'document_output_cap', None)
    predict = output_limit(base, 'assistant_final', 16384)
    client = LiteratureBudget(runner, base.client)
    author = Agent(client, workspace, base.model, base.ctx, min(predict, cap or predict),
                   saved['thinking'], 'explore', saved['tool_rounds'], seed=base.seed,
                   temperature=saved['temperature'], top_p=saved['top_p'])
    author.document_output_cap = cap
    author.turn_image_refs = state.get('images', [])
    author.notebook_source = (reference or {}).get('notebook_source', '')
    for name in ('personal_context', 'notes_context', 'notes_gate'):
        if hasattr(base, name):
            setattr(author, name, getattr(base, name))
    if workspace.literature.online:
        workspace.checker = nested_checker(author, display, share_source_budget=True,
                                           request=state['goal'], explore_request=(reference or {}).get('query'))
    files = [src['path'] for src in state['sources']]
    runner._check_time()
    try:
        answer, _ = review(author, files, state['skill'].strip() + '\n\n' + objective, display,
                           saved, checkpoint, requested=state['goal'], research_context=objective, sources=sources)
    finally:
        # Preserve evidence already shown even if a reader stops before its first checkpoint.
        saved['visible_sources'] = sources.dump()
    if 'answer' not in saved or not answer.strip():
        runner._check_time()
        if client.remaining_tokens < 128:
            raise ResearchBudget('The review needs additional output tokens to continue.')
        raise AgentError(author.last_stop_reason or 'The author did not finish a review.')
