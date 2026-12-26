# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What a Proof leaves to its parent, a later worker and a later Proof's solver.

The delivered text is one attempt among several. When no attempt passed its review, the work that remains
useful is spread over all of them: the last repair, the objections it still has, an unfinished idea, the
sources read. This renders that saved work once, for every reader allowed to see it. Each attempt keeps its
own review: nothing becomes better supported by being newer. A Proof's reviewer never reads this record.
"""
import json

STATUS = {'no_issue_found': 'its review found no issue', 'issues_found': 'its review found issues',
          'uncertain': 'its review is uncertain', 'review_unavailable': 'its review could not be used'}
RELATION = {'repair': 'repairs', 'continue': 'continues', 'retry': 'starts again after'}


def attempts(state):
    """Every attempt, latest first, with its own review status and objections."""
    if state.get('version') == 1:
        return []  # an earlier format, whose attempts were not classified
    rows, order = [], {call['key']: n for n, call in enumerate(state['calls'])}
    asked = {entry['call'] for entry in state.get('evidence') or ()}  # the calls that requested a tool
    before = -1
    for candidate in state.get('candidates') or []:
        reviews = [r for r in state.get('reviews') or [] if r.get('candidate') == candidate['id']
                   and r.get('candidate_sha256') == candidate['sha256'] and isinstance(r.get('response'), dict)]
        review = reviews[-1] if reviews else {}
        row = {'id': candidate['id'], 'attempt': candidate['attempt'], 'finished': candidate['transport_complete'],
               'review_status': candidate['review_status'], 'delivered': candidate['id'] == state.get('selected_candidate'),
               'artifact': candidate['artifact'], 'sha256': candidate['sha256'],
               'streams': [c['stream'] for c in state['calls'][before + 1:order.get(candidate['call'], 0)]
                           if c['role'] == 'solver' and c['key'] in asked]}
        before = order.get(candidate['call'], before)
        if candidate.get('parent'):
            row['follows'] = f'{RELATION.get(candidate["kind"], "follows")} {candidate["parent"]}'
        if candidate['review_status'] in ('issues_found', 'uncertain'):
            row['objections'] = [{k: issue[k] for k in ('kind', 'location', 'evidence') if k in issue}
                                 for issue in (review.get('response') or {}).get('issues') or []]
            if override := (review.get('controller_override') or {}).get('reason'):
                row['reason'] = override
            elif not row['objections']:
                row['reason'] = (review.get('response') or {}).get('explanation') or ''
        rows.append(row)
    pending = state.get('pending') or {}
    if pending.get('phase') == 'solve' and pending.get('solver_turns'):
        # Stopped between tool calls: its answer does not exist yet, and what it wrote beside them stays readable.
        streams = [c['stream'] for c in state['calls'] if c['key'] in pending['solver_turns']]
        rows.append({'id': f'attempt {pending["index"]}', 'attempt': pending['index'], 'finished': False,
                     'review_status': 'unreviewed', 'delivered': False, 'streams': streams})
    return rows[::-1]


def for_parent(rows):
    """The attempts as a tool result states them; the texts stay with the Proof."""
    return [{k: v for k, v in row.items() if k not in ('artifact', 'sha256', 'attempt', 'streams')} for row in rows]


def passed(rows):
    return any(row['delivered'] and row['review_status'] == 'no_issue_found' for row in rows)


def outline(rows):
    """The attempts and their own objections, without their texts."""
    lines = ['Attempts, latest first. Each status is that of the attempt it names. A later or unfinished attempt is '
             'not better supported than an earlier one, and an objection is a fallible model assessment.']
    for row in rows:
        words = [row['follows']] if row.get('follows') else []
        words += ['finished' if row['finished'] else 'unfinished', STATUS.get(row['review_status'], 'not reviewed')]
        if row['delivered']:
            words.append('delivered as the answer')
        lines.append(f'{row["id"]}: ' + ', '.join(words) + '.')
        if row.get('reason'):
            lines.append('  ' + row['reason'])
        lines += [f'  - {i.get("kind")}, {i.get("location")}: {i.get("evidence")}' for i in row.get('objections') or ()]
    return '\n'.join(lines)


def _evidence(entries, read):
    """The sources, runs and checks the attempts used, by the names a reader can open them with."""
    lines = []
    for entry in entries:
        where = f'{entry["id"]}, attempt {entry["attempt"]}, {entry["role"]}: '
        request = entry.get('request') or {}
        if entry.get('refused'):
            lines.append(where + f'{entry["name"]} was requested and did not run.')
        if entry['name'] == 'request_evidence' and request.get('question'):
            try:
                result = json.loads(read(entry['result'])).get('result') or {}
            except (OSError, ValueError, KeyError, AttributeError):
                result = {}
            lines.append(where + f'reference check "{request["question"]}": {result.get("status") or "no result"}. '
                         'This says what came back, not that the statement holds.'
                         + (f' Job {result["job_id"]}.' if result.get('job_id') else ''))
        try:
            primary = json.loads(read(entry['primary'])) if entry.get('primary') else []
        except (OSError, ValueError):
            primary = []
        for item in primary:
            if item.get('kind') == 'experiment':
                lines.append(where + f'experiment {item.get("experiment_id")}')
            elif item.get('document_id'):
                place = item.get('citation') or f'{item["document_id"]}:{item.get("locator") or ""}'
                lines.append(where + f'passage {place} {item.get("source_url") or ""}'.rstrip())
    return list(dict.fromkeys(lines))


def _files(root, state):
    """The files this Proof was given, and whether a reader who opens one now sees what its reviewer read."""
    from .proof import _digest
    from .tools import Workspace, file_digest
    lines = []
    for source in state.get('sources') or ():
        note = ''
        if source['path'] != source.get('locator'):  # a cached document cannot change under its identifier
            try:
                workspace = Workspace(root)
                path = workspace.path(source['path'], pdf=True)
                if source.get('document_id'):  # a PDF: its text was extracted, so compare the file itself
                    now, then = file_digest(path), source.get('source_sha256')
                else:
                    now, then = _digest(workspace.text(path)), source['sha256']
                if now != then:
                    note = ' (changed since: the attempts and objections are about its earlier content)'
            except (OSError, ValueError):
                note = ' (no longer readable in the folder)'
        lines.append(f'given to the solver and the reviewer: {source["path"]}{note}')
    return lines


def render(root, store, task, rows, records=None):
    """The whole record of a Proof whose delivered text did not pass its review: ``rows`` (attempts) and its first
    ``records`` evidence entries, so that a frozen view stays what it was when the Proof goes on."""
    from .proof import _digest, read_stream

    def read(name, sha256=None):
        text = store.read_artifact(name)
        if sha256 is not None and _digest(text) != sha256:
            raise ValueError('Candidate changed')
        return text
    from .proof import TERMINAL
    stopped = store.state.get('stop_reason') or store.state['status']
    over = store.state['status'] in TERMINAL or store.state.get('stop_reason')
    sections = ['EXACT TASK OF THIS PROOF\n' + task, ('HOW IT STOPPED\n' if over else 'STATE NOW\n') + stopped, outline(rows)]
    if used := _files(root, store.state) + _evidence((store.state.get('evidence') or [])[:records], read):
        sections.append('EVIDENCE USED (open it again before relying on it)\n' + '\n'.join(used))
    # The latest finished text first: it was written after the earlier objections. Then the others, latest first.
    main = next((row for row in rows if row['finished']), None)
    for row in sorted(rows, key=lambda r: r is not main):
        beside = '\n\n'.join(filter(None, (read_stream(read(name))['text'].strip() for name in row.get('streams') or ())))
        text = read(row['artifact'], row['sha256']).strip() if 'artifact' in row else beside
        sections.append(f'TEXT OF {row["id"]} ({"finished" if row["finished"] else "unfinished"}, '
                        f'{STATUS.get(row["review_status"], "not reviewed")})\n'
                        + (text or 'No text was written before this attempt stopped.'))
        if beside and beside != text:
            sections.append(f'WRITTEN BEFORE {row["id"]}, BESIDE ITS TOOL CALLS\n' + beside)
    return '\n\n'.join(sections)


def saved(root, job_id):
    """The record of a saved Proof as it stands now, or '' when its delivered text passed its review."""
    from .ledger import ProofStore
    from .proof import request_text
    store = ProofStore.load(root, job_id)
    rows = attempts(store.state)
    if not rows or passed(rows):
        return ''
    return render(root, store, request_text(store.state), rows)
