# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Produce a self-contained public reading copy from the owning tenant's saved conversation."""

import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import stat
from uuid import uuid4
from zipfile import ZipFile

from .. import images, project_index, questions, revisions
from ..agent import AgentError
from ..investigation import load_record
from ..numerics.artifacts import ExperimentStore
from ..style import macro_definitions
from ..tools import decode_text, generic_source_name, is_project_notebook
from . import share_outputs, store

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_SNAPSHOT = 32 * 1024 * 1024
MAX_FILES = 2048
LINKED_PASSAGE = '(A passage of a file of the linked folder, not included.)'
_UNAVAILABLE = (store.NotFound, AgentError, OSError, ValueError, KeyError, TypeError)
_MARKDOWN_URL = re.compile(r'(!?\[[^\]\n]*\]\(<?)([^\s)>]+)(>?(?:\s+"[^"\n]*")?\))')
_TEX_COMMAND = re.compile(r'\\([A-Za-z]+)')


class ShareTooLarge(Exception):
    pass


def _paragraphs(*parts):
    return '\n\n'.join(text for text in parts if isinstance(text, str) and text.strip())


def _name(path):
    return re.sub(r'[\x00-\x1f\x7f]', '_', Path(str(path).replace('\\', '/')).name) or 'file'


def _label(mode):
    return store.ROUTE_NAMES.get(mode, str(mode or 'Result').replace('_', ' ').capitalize())


def _published(chat):
    """Keep original positions (Office deliveries refer to them), but no discarded inputs or their work."""
    items = chat['transcript']
    dropped = {i['chain'] for i in items if i.get('role') == 'user' and i.get('discarded') and i.get('chain')}
    kept = [{} if i.get('discarded') or i.get('chain') in dropped or i.get('turn_id') in dropped else i
            for i in items]
    parent = chat.get('assistant_state') or {}
    if parent.get('id') in dropped:
        parent = {}
    elif dropped:
        parent = {**parent, 'children': [c for c in parent.get('children') or [] if c.get('turn_id') not in dropped]}
    title = chat.get('title')
    first = next((i for i in items if i.get('role') == 'user'), {})
    if chat.get('title_source') != 'manual' and (first.get('discarded') or first.get('starts')):
        title = next((store.one_line(i['content'], 80) for i in kept if i.get('role') == 'user' and not i.get('starts')), '')
    return {**chat, 'title': title, 'transcript': kept, 'assistant_state': parent}


def _read_regular(root, relative, limit):
    """Anchor every directory lookup. A renamed folder or substituted link cannot redirect the read."""
    rel = Path(relative)
    if rel.is_absolute() or not rel.parts or '..' in rel.parts:
        raise ValueError('Invalid file path')
    parent = images._directory(root, rel.parts[:-1])
    try:
        fd = os.open(rel.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Shared files must be regular files')
        if info.st_size > limit:
            raise ValueError('File exceeds the download limit')
        data = source.read(limit + 1)
        after = os.fstat(fd)
        if len(data) != info.st_size or (info.st_size, info.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise ValueError('File changed during the export')
        return data


class _Snapshot:
    def __init__(self, root, chat, archive):
        self.root = Path(root).resolve(strict=True)
        self.chat = chat
        self.archive = archive
        self.files = []
        self.messages = []
        self.notebook = []
        self.warnings = []
        self.macros = {}
        self.aliases = {}
        self.attachments_by_path = {}
        self.included = {}
        self.plan_tasks = []
        self.text_bytes = 0

    def warn(self, text):
        if text not in self.warnings:
            self.warnings.append(text)

    def file(self, name, data, *, aliases=(), plain_text=False):
        name = _name(name)
        key = (name, hashlib.sha256(data).digest())
        ident = self.included.get(key)
        if not ident:
            if len(data) > 100_000_000:
                raise ShareTooLarge('A shared file exceeds the 100 MB limit.')
            if (self.archive.fp.tell() + len(data) > MAX_ARCHIVE or len(self.files) >= MAX_FILES):
                raise ShareTooLarge('This chat exceeds the sharing limit of 128 MiB or 2,048 files.')
            ident = uuid4().hex
            self.archive.writestr('files/' + ident, data)
            mime = 'text/plain' if plain_text else mimetypes.guess_type(name)[0] or 'application/octet-stream'
            self.files.append({'id': ident, 'name': name, 'mime': mime, 'size': len(data)})
            self.included[key] = ident
        for url in aliases:
            self.aliases[url] = ident
        return ident

    def count_text(self, *parts):
        self.text_bytes += sum(len(text.encode()) for text in parts)
        if self.text_bytes > MAX_SNAPSHOT:
            raise ShareTooLarge('This conversation and notebook exceed the 32 MiB sharing limit.')

    def entry(self, group, title, text, *, section=None, role=None, time=None, files=()):
        self.count_text(title, text)
        entry = {'title': title, 'text': text}
        if section:
            entry['section'] = section
        if role:
            entry['role'] = role
        if time:
            entry['time'] = time
        if files:
            entry['files'] = list(dict.fromkeys(files))
        group.append(entry)
        return entry

    def attachments(self, item):
        files = []
        paths = item.get('attached_files')
        if paths is None:
            if item.get('files') or item.get('images') or item.get('queued_images'):
                self.warn('Some older files have no record of explicit attachment and were omitted.')
            return files
        # Older viewers added every quoted file as if the user had attached it.
        # Where the two cases cannot be distinguished, publish only the passage.
        quoted = item.get('quote_only')
        if quoted is None:
            sources = [q['file'] for q in item.get('quotes') or [] if q.get('file') and not q.get('folder')]
            quoted = [name for name in paths if any(path == name or path.endswith('/' + name) for path in sources)]
        if quoted:
            paths = [name for name in paths if name not in quoted]
        refs = [ref for ref in item.get('images') or item.get('queued_images') or []
                if ref['name'] in paths]
        snapped = {ref['name'] for ref in refs}
        for ref in refs:
            name = ref['name']
            try:
                data, _ = images.read(self.root, ref['sha256'])
                files.append(self.file(name, data, aliases=(name, '/api/images/' + ref['sha256'])))
            except _UNAVAILABLE:
                self.warn(f'The saved image “{_name(name)}” is unavailable.')
        for name in dict.fromkeys(paths):
            if name in snapped:
                continue
            if name in self.attachments_by_path:
                files.append(self.attachments_by_path[name])
                continue
            try:
                path = store.root_file(self.root, name)
                if not store._listable(self.root, path) or is_project_notebook(path):
                    raise ValueError('Unavailable attachment')
                data = _read_regular(self.root, name, store.VIEW_RAW_BYTES)
                if not store._listable(self.root, path, data=data):
                    raise ValueError('Changed attachment')
                ident = self.file(name, data, aliases=(name,), plain_text=generic_source_name(path))
                self.attachments_by_path[name] = ident
                files.append(ident)
                if path.suffix.lower() in ('.tex', '.cls', '.sty'):
                    text, _ = decode_text(data, path)
                    self.macros.update(macro_definitions(text))
            except _UNAVAILABLE:
                self.warn(f'The attached file “{_name(name)}” was unavailable when this copy was made.')
        return files

    def revision(self, item):
        outputs = item.get('outputs') or {}
        if outputs.get('reverted'):
            return 'This revision was reverted.'
        if outputs.get('partly_reverted'):
            return 'Part of this revision was reverted.'
        if not outputs.get('revision'):
            return ''
        try:
            record = revisions.load(self.root, self.chat['id'], outputs['revision'])
        except _UNAVAILABLE:
            return ''  # A newer version can replace the original pair.
        if record.get('reverted'):
            return 'This revision was reverted.'
        if record.get('partial_sha') or record.get('reverted_blocks'):
            return 'Part of this revision was reverted.'
        return ''

    def transcript(self, view):
        # Link answers to public message positions. Internal chat, chain and run IDs stay private.
        asked = {}
        for item in view['transcript']:
            role = item.get('role')
            text = item.get('content') or ''
            files = []
            if role == 'user':
                if item.get('starts'):
                    continue  # The job card already represents this action. Its request and inputs are not the author's.
                files = self.attachments(item)
                card = (self.chat['transcript'][item['answers']['reply']].get('questions')
                        if item.get('answers') else None)
                if card:
                    # What the user gave on a card of questions (questions.py), under the questions it answers.
                    text = questions.shared(card, item['answers']['items'])
                self.macros.update(macro_definitions(text))
                title = 'Chat author'
            elif role == 'assistant':
                title = 'Square Harness'
                if item.get('questions'):
                    # A reply that put questions to the user: its text, then its card as a list.
                    text = '\n\n'.join(part for part in (text, questions.shared(item['questions'])) if part)
                elif item.get('tool_calls'):
                    continue
                self.readings(item.get('readings'))
            elif role == 'review':
                title = 'Fresh-context review'
            elif role == 'route' and item.get('mode') == 'clarify':
                title = _label(item.get('mode'))
                text = item.get('question') or item.get('request') or text
            elif role == 'route' and item.get('mode') == 'revise':
                role, title, text = 'revision', 'Revision', self.revision(item)
            else:
                # Tool results (including file reads) and private controller data are never
                # reader messages. Export deliverables only from their own saved records.
                continue
            if text or files or (role == 'user' and item.get('quotes')):
                entry = self.entry(self.messages, title, text, role=role, time=item.get('time'), files=files)
                if role == 'user' and item.get('quotes'):
                    # What a linked folder holds is never published by a tool or a card either.
                    if any('folder' in q for q in item['quotes']):
                        self.warn('Passages quoted from a linked folder were omitted.')
                    entry['quotes'] = [{'text': LINKED_PASSAGE if 'folder' in q else q['text'], 'comment': q.get('comment', ''),
                                        **({'file': True} if 'file' in q else {})} for q in item['quotes']]
                    for quote in entry['quotes']:
                        self.count_text(quote['text'], quote['comment'])
                chain = item.get('chain') or item.get('turn_id')
                if chain and role == 'user':
                    asked[chain] = len(self.messages) - 1
                elif role in ('assistant', 'route', 'revision'):
                    # Null means a standalone reply. Older snapshots omit the field entirely.
                    entry['reply_to'] = asked.get(chain)

    def readings(self, record):
        for row in (record or {}).get('readings', []):
            self.entry(self.notebook, f"Independent reading {row['index']}",
                       _paragraphs(row.get('answer'), row.get('stop_reason'), row.get('receipt')), section='Results')

    def plan(self, view, investigation_view):
        current = view.get('investigation') or {}
        seen = set()
        # A private view may select the last investigation even from a discarded row.
        active = (self.chat.get('assistant_state') or {}).get('investigation') or {}
        if current.get('id') != active.get('id') and not any(
                current.get('id') in (row.get('investigation_id'), row.get('clarification_id'))
                for row in view['transcript']):
            current = {}
        for item in view['transcript']:
            ident = item.get('investigation_id') or item.get('clarification_id')
            if not ident or ident == current.get('id') or ident in seen:
                continue
            seen.add(ident)
            try:
                record = load_record(self.root, ident)
                if record.get('chat_id') == self.chat['id']:
                    self.plan_tasks.extend(investigation_view(record)['tasks'])
            except _UNAVAILABLE:
                self.warn('An earlier saved investigation plan is unavailable.')
        if current:
            self.plan_tasks.extend(current['tasks'])

    def experiment(self, job):
        runs = ExperimentStore(self.root)
        result = runs.read_saved(job)
        files = []
        for artifact in result.get('artifacts') or []:
            name = artifact.get('name') or ''
            try:
                if not store._ARTIFACT_NAME.fullmatch(name) or Path(name).suffix.lower() not in store.ARTIFACT_MIME:
                    raise ValueError('Invalid artifact name')
                path = runs.path(job, name).relative_to(self.root)
                data = _read_regular(self.root, path, 16_000_000)
                if hashlib.sha256(data).hexdigest() != artifact.get('sha256'):
                    raise ValueError('Artifact does not match its run')
                files.append(self.file(name, data, aliases=(str(path), store.artifact_url(job, name))))
            except _UNAVAILABLE:
                self.warn(f'The experiment file “{_name(name)}” is unavailable.')
        value = result.get('result')
        parts = (result.get('stdout'), result.get('stderr'),
                 json.dumps(value, ensure_ascii=False, indent=2) if value is not None else '')
        output = '\n\n'.join(part for part in parts if part)
        entry = self.entry(self.notebook, 'Numerical experiment', '', section='Results', files=files)
        entry['experiment'] = {key: result.get(key) or '' for key in ('purpose', 'status', 'code')}
        entry['experiment']['output'] = output
        self.count_text(*entry['experiment'].values())

    def research(self, job):
        detail = store.research_detail(self.root, job)
        kind, outputs = detail['kind'], detail.get('outputs') or {}
        title = _label(detail.get('variant') or kind)
        files = []
        prefix = f'/api/research/{job}/'
        if kind == 'writeup':
            if detail.get('unverified_figures'):
                self.warn('The shared write-up omits unverified figures and any PDF that could contain them.')
            main = outputs.get('download') or outputs.get('tex')
            if main and detail.get('document'):
                files.append(self.file(main, detail['document'].encode(), aliases=(prefix + 'tex',)))
            # The native job keeps the generated bytes for both folder and download deliveries.
            # The possibly nested user-facing output name is never used as a filesystem location.
            directory = Path('.mathagent', 'research', job, 'review' if detail.get('review_delivered') else 'artifacts')
            for key, filename, limit in (('pdf', 'compiled.pdf', store.UPLOAD_BYTES), ('body', 'body.tex', store.UPLOAD_BYTES),
                                         ('source', 'source.zip', store.SOURCE_BUNDLE_BYTES)):
                name = outputs.get(key)
                if not name or (key == 'pdf' and detail.get('unverified_figures')):
                    continue
                if name is True and key == 'pdf':
                    name = str(Path(_name(main or 'writeup.tex')).with_suffix('.pdf'))
                try:
                    data = _read_regular(self.root, directory / filename, limit)
                    if key == 'source':
                        data = store.delivered_bundle(data, detail.get('compile'))
                    files.append(self.file(name, data, aliases=(prefix + key,)))
                except _UNAVAILABLE:
                    self.warn(f'The {title} {key} download is unavailable.')
        for key, extension in (('review', 'md'), ('bib', 'bib')):
            if outputs.get(key):
                try:
                    name, data = store.research_review_download(self.root, job, extension)
                    files.append(self.file(name, data, aliases=(prefix + key, prefix + 'download.' + extension)))
                except _UNAVAILABLE:
                    self.warn(f'The {title} {key} download is unavailable.')
        # Generated research report.md may append a controller/search log to the delivered text.
        text = detail.get('draft') or detail.get('document') or ''
        self.entry(self.notebook, title, _paragraphs(detail.get('goal'), detail.get('status'), text), section='Results', files=files)
        if detail.get('pipeline') == store.READINGS_PIPELINE:
            self.readings(store.research_state(self.root, job).get('readings'))
        if detail.get('review_evidence_count'):
            for row in store.review_evidence(self.root, job):
                passages = [_paragraphs(p.get('locator') or p.get('lines'), p.get('text')) for p in row['passages']]
                self.entry(self.notebook, row.get('title') or 'Source', _paragraphs(*passages, row.get('abstract'), row.get('review')), section='Results')

    def proof(self, job):
        detail = store.proof_detail(self.root, job)
        answer = detail.get('answer') or ''
        files = [self.file('proof.md', answer.encode())] if answer else []
        self.entry(self.notebook, 'Proof', _paragraphs(detail.get('goal'), detail.get('claim_outcome'),
                   detail.get('selected_review_status'), answer), section='Results', files=files)
        for number, review in enumerate(detail.get('reviews') or [], 1):
            response = review.get('response') or {}
            issues = [_paragraphs(issue.get('location'), issue.get('evidence')) for issue in response.get('issues', [])]
            steps = [_paragraphs(step.get('claim'), step.get('check')) for step in response.get('critical_dependencies', [])]
            text = _paragraphs(response.get('verdict'), response.get('explanation'), *issues, *steps,
                               *(response.get('notes') or []))
            self.entry(self.notebook, f'Proof review {number}', text or 'Review unavailable.', section='Results')

    def results(self):
        share_outputs.collect(self, _read_regular)
        # Assign a separate scope to this chat even when its private Findings tab spans a project.
        chat_id = self.chat['id']
        owned = store._chat_evidence(self.chat, plan_tasks=self.plan_tasks)
        if not owned:
            return
        entries = [row for row in project_index.collect(self.root)
                   if row.get('chat_id') is None or (row['chat_id'] == chat_id and (row['folder'], row['job_id']) in owned)]
        scope = 'chat:' + chat_id
        record = project_index.scoped(entries, {key: {chat_id} for key in owned}, {chat_id: scope}, scope)
        for row in record['entries']:
            owned.add((row['folder'], row['job_id']))
        for folder, job in sorted(owned):
            try:
                if folder == 'experiments':
                    self.experiment(job)
                elif folder == 'research':
                    self.research(job)
                elif folder == 'proofs':
                    self.proof(job)
                elif folder in ('answers', 'checks'):
                    if folder == 'answers':
                        result = store.saved_chat_answer(self.root, chat_id, job)
                        answer, status = result['answer'], result['status']
                    else:
                        # The private download includes the controller log; the notebook displays its Answer.
                        directory = store._job_directory(self.root, job, 'checks')
                        result = store._read_research(directory, job)
                        if result['kind'] != 'check':
                            raise ValueError('Invalid saved check')
                        answer, status = result.get('answer') or result.get('draft') or '', result['status']
                        if not answer and (directory / 'report.md').exists():
                            report = store._read(directory / 'report.md')
                            match = re.search(r'^## Answer\n(.*?)(?=^## (?:Controller notes|Guesses and verdicts|Search and reading log)\s*$|\Z)',
                                              report, re.MULTILINE | re.DOTALL)
                            answer = match[1].strip() if match else ''
                    self.entry(self.notebook, 'Worker answer' if folder == 'answers' else 'Literature check',
                               _paragraphs(status, answer), section='Results')
            except _UNAVAILABLE:
                label = {'experiments': 'experiment', 'answers': 'worker answer', 'proofs': 'proof', 'checks': 'check',
                         'research': 'specialist output'}.get(folder, 'result')
                self.warn(f'A saved {label} is unavailable.')

    def finish(self, view, base):
        def public_link(match):
            ident = self.aliases.get(match[2].removeprefix('./'))
            if ident:
                return match[1] + 'files/' + ident + match[3]
            if match[2].startswith('/api/'):
                return match[1] + match[3]  # Omitted file. Its private URL contains internal IDs.
            return match[0]

        used = set()

        def display(text):
            text = _MARKDOWN_URL.sub(public_link, text)
            used.update(_TEX_COMMAND.findall(text))
            return text

        for entry in self.messages + self.notebook:
            entry['text'] = display(entry['text'])
            for quote in entry.get('quotes', ()):
                if not quote.get('file'):
                    quote['text'] = display(quote['text'])
                quote['comment'] = display(quote['comment'])
        # Use the display defaults plus the explicit attachments and user text collected above.
        # The private chat renderer also reads source files selected by jobs, including unshared ones.
        definitions = store.chat_macros(self.root, {'transcript': []}, base) if used else {}
        definitions.update(self.macros)
        macros = {}
        while used:
            name = used.pop()
            if name not in macros and name in definitions:
                macros[name] = definitions[name]
                used.update(_TEX_COMMAND.findall(macros[name]))
        document = {'title': self.chat['title'] or 'Shared conversation', 'mode': view['mode'],
                    'messages': self.messages, 'notebook': self.notebook, 'files': self.files,
                    'warnings': self.warnings, 'math_macros': macros}
        data = json.dumps(document, ensure_ascii=False, separators=(',', ':')).encode()
        if len(data) > MAX_SNAPSHOT:
            raise ShareTooLarge('This conversation and notebook exceed the 32 MiB sharing limit.')
        self.archive.writestr('snapshot.json', data)


def export(root, chat, view, investigation_view, output, *, base=None):
    if store.desktop_private_chains(chat):
        raise ValueError('This conversation contains a private desktop inspection and cannot be shared.')
    chat = _published(chat)
    view = {**view, 'transcript': [row for row, kept in zip(view['transcript'], chat['transcript']) if kept]}
    with ZipFile(output, 'w') as archive:
        snapshot = _Snapshot(root, chat, archive)
        snapshot.transcript(view)
        snapshot.plan(view, investigation_view)
        snapshot.results()
        snapshot.finish(view, base or root)
    if output.tell() > MAX_ARCHIVE:
        raise ShareTooLarge('This chat exceeds the sharing limit of 128 MiB.')
    return output.tell()
