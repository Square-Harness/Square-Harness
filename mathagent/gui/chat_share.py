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

from .. import images, project_index
from ..agent import AgentError
from ..investigation import load_record
from ..numerics.artifacts import ExperimentStore
from ..style import macro_definitions
from ..tools import decode_text, is_project_notebook
from . import aside, store

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_SNAPSHOT = 32 * 1024 * 1024
MAX_FILES = 2048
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


_PUBLIC_SOURCE_TOOLS = {'open_url', 'search_web', 'read_page', 'search_page', 'read_references', 'search_papers',
                        'find_quotes', 'lookup_identifier', 'open_paper', 'read_paper', 'search_paper'}


def _source_text(value):
    """Display literature passages and bibliographic records without the transport, cache or request metadata."""
    if isinstance(value, list):
        return _paragraphs(*(_source_text(row) for row in value))
    if not isinstance(value, dict):
        return ''
    fields = ('title', 'description', 'abstract', 'passage', 'text', 'quote', 'doi', 'url')
    rows = ('record', 'records', 'results', 'references', 'matches', 'sections')
    return _paragraphs(*(value.get(k) for k in fields), *(_source_text(value[k]) for k in rows if k in value))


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
        self.plan_jobs = set()
        self.text_bytes = 0

    def warn(self, text):
        if text not in self.warnings:
            self.warnings.append(text)

    def file(self, name, data, *, aliases=()):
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
            mime = mimetypes.guess_type(name)[0] or 'application/octet-stream'
            self.files.append({'id': ident, 'name': name, 'mime': mime, 'size': len(data)})
            self.included[key] = ident
        for url in aliases:
            self.aliases[url] = ident
        return ident

    def entry(self, group, title, text, *, section=None, role=None, time=None, files=()):
        self.text_bytes += len(text.encode()) + len(title.encode())
        if self.text_bytes > MAX_SNAPSHOT:
            raise ShareTooLarge('This conversation and notebook exceed the 32 MiB sharing limit.')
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
        refs = item.get('images') or []
        snapped = {ref['name'] for ref in refs}
        for ref in refs:
            name = ref['name']
            try:
                data, _ = images.read(self.root, ref['sha256'])
                files.append(self.file(name, data, aliases=(name, '/api/images/' + ref['sha256'])))
            except _UNAVAILABLE:
                self.warn(f'The saved image “{_name(name)}” is unavailable.')
        # Project files may be added automatically to "files". Only explicit attachments are public.
        paths = item.get('attached_files')
        if paths is None:
            paths = [] if self.chat.get('project_id') or item.get('project_snapshot') else item.get('files', [])
            if not paths and item.get('files'):
                self.warn('Some older attachments have no saved distinction from project files and were omitted.')
        for name in dict.fromkeys(paths or []):
            if name in snapped:
                continue
            if name in self.attachments_by_path:
                files.append(self.attachments_by_path[name])
                continue
            try:
                path = store.root_file(self.root, name)
                if not store._listable(path) or is_project_notebook(path):
                    raise ValueError('Unavailable attachment')
                data = _read_regular(self.root, name, store.VIEW_RAW_BYTES)
                ident = self.file(name, data, aliases=(name,))
                self.attachments_by_path[name] = ident
                files.append(ident)
                if path.suffix.lower() in ('.tex', '.cls', '.sty'):
                    text, _ = decode_text(data, path)
                    self.macros.update(macro_definitions(text))
            except _UNAVAILABLE:
                self.warn(f'The attached file “{_name(name)}” was unavailable when this copy was made.')
        return files

    def transcript(self, view):
        calls = []
        for item in view['transcript']:
            role = item.get('role')
            text = item.get('content') or ''
            files = []
            if role == 'user':
                files = self.attachments(item)
                self.macros.update(macro_definitions(text))
                title = 'Chat author'
            elif role == 'assistant':
                title = 'Square Harness'
                calls = [call.get('function') or {} for call in item.get('tool_calls') or []]
                self.readings(item.get('readings'))
            elif role == 'review':
                title = 'Fresh-context review'
            elif role == 'notice':
                title = 'Notice'
            elif role == 'route':
                title = _label(item.get('mode'))
                text = _paragraphs(item.get('question') or item.get('request') or text, item.get('status'), item.get('outcome'))
            elif role == 'experiment':
                title = 'Numerical experiment'
                text = _paragraphs(item.get('purpose'), item.get('run_status'))
            elif role == 'aside' and item.get('parallel_result'):
                # The end of a request run in parallel: how it ended when it did not finish, then its turn's reply
                # whenever there is one, as the page shows it (read-only: no buttons).
                name = _label(item.get('skill'))
                role, title = 'parallel_result', 'Result of the parallel ' + name
                if item.get('outcome') != 'finished' or not text.strip():
                    ended = (f'The parallel {name} was stopped before it finished.' if item.get('outcome') == 'stopped'
                             else f'The parallel {name} finished, with no reply.' if item.get('outcome') == 'finished'
                             else f'The parallel {name} did not finish' + (': ' + item['error'] if item.get('error') else '.'))
                    text = ended + ('\n\n' + text if item.get('outcome') != 'finished' and text.strip() else '')
            elif role == 'aside':
                # A message sent during a run and the reply given beside the work; one that got no answer is left out.
                if item.get('pending') or item.get('discarded') or not text.strip():
                    continue
                question = aside.ASKED_STATUS if item.get('preset') == 'status' else str(item.get('question') or '')
                self.entry(self.messages, 'Chat author', question, role='aside_question', time=item.get('time'))
                role, title = 'aside_answer', 'Square Harness'
            elif role == 'tool':
                tool = item.get('tool_name') or 'tool'
                call = calls.pop(0) if calls else {}
                title = 'Tool · ' + tool.replace('_', ' ')
                if tool in _PUBLIC_SOURCE_TOOLS:
                    try:
                        text = _source_text(json.loads(text))
                    except (ValueError, TypeError):
                        text = ''
                elif tool == 'read_file' and call.get('name') == tool:
                    args = call.get('arguments') or {}
                    if isinstance(args, str):
                        try:
                            args = json.loads(args)
                        except ValueError:
                            args = {}
                    file_id = self.aliases.get(args.get('path')) if isinstance(args, dict) else None
                    files = [file_id] if file_id else []
                    text = text if file_id else ''
                else:
                    # Workspace tools may contain other conversations' private files or findings.
                    # Native specialist and experiment results are collected separately from their real records.
                    text = ''
            else:
                continue
            if text or files or role in ('experiment', 'tool'):
                self.entry(self.messages, title, text, role=role, time=item.get('time'), files=files)

    def readings(self, record):
        for row in (record or {}).get('readings', []):
            self.entry(self.notebook, f"Independent reading {row['index']}",
                       _paragraphs(row.get('answer'), row.get('stop_reason'), row.get('receipt')), section='Results')

    def plan(self, view, investigation_view):
        current = view.get('investigation') or {}
        seen = set()
        for item in view['transcript']:
            ident = item.get('investigation_id') or item.get('clarification_id')
            if not ident or ident == current.get('id') or ident in seen:
                continue
            seen.add(ident)
            try:
                record = load_record(self.root, ident)
                if record.get('chat_id') == self.chat['id']:
                    self.plan_record(investigation_view(record))
            except _UNAVAILABLE:
                self.warn('An earlier saved investigation plan is unavailable.')
        if current:
            self.plan_record(current)
        for agent in view.get('agents') or []:
            self.entry(self.notebook, _label(agent.get('mode')), _paragraphs(agent.get('objective'),
                       agent.get('status'), agent.get('outcome'), (agent.get('error') or {}).get('code')),
                       section='Agents', time=agent.get('started_at'))

    def plan_record(self, plan):
        self.entry(self.notebook, 'Investigation', _paragraphs(plan.get('statement'), plan.get('reading'),
                   plan.get('phase'), plan.get('synthesis')), section='Plan')
        for task in plan['tasks']:
            self.entry(self.notebook, _label(task['mode']), _paragraphs(task.get('objective'), task.get('claim'),
                       task.get('status'), task.get('reason')), section='Plan')
            job = task.get('job_id')
            if isinstance(job, str) and store._ID.fullmatch(job):
                folder = {'prove': 'proofs', 'check': 'checks'}.get(task['mode'], 'research')
                self.plan_jobs.add((folder, job))

    def experiment(self, job):
        runs = ExperimentStore(self.root)
        result = runs.read_saved(job)
        files = []
        for artifact in result.get('artifacts') or []:
            name = artifact.get('name') or ''
            try:
                if not store._ARTIFACT_NAME.fullmatch(name) or Path(name).suffix.lower() not in store.ARTIFACT_MIME:
                    raise ValueError('Invalid artifact name')
                if name in ('record.json', 'code.py'):
                    raise ValueError('Private run record')
                path = runs.path(job, name).relative_to(self.root)
                data = _read_regular(self.root, path, 16_000_000)
                if hashlib.sha256(data).hexdigest() != artifact.get('sha256'):
                    raise ValueError('Artifact does not match its run')
                files.append(self.file(name, data, aliases=(str(path), store.artifact_url(job, name))))
            except _UNAVAILABLE:
                self.warn(f'The experiment file “{_name(name)}” is unavailable.')
        value = result.get('result')
        text = _paragraphs(result.get('purpose'), result.get('status'),
                           '~~~python\n' + result['code'] + '\n~~~' if result.get('code') else '',
                           result.get('stdout'), result.get('stderr'),
                           json.dumps(value, ensure_ascii=False, indent=2) if value is not None else '')
        self.entry(self.notebook, 'Numerical experiment', text, section='Results', files=files)
        return files

    def research(self, job):
        detail = store.research_detail(self.root, job)
        kind, outputs = detail['kind'], detail.get('outputs') or {}
        title = _label(detail.get('variant') or kind)
        files = []
        prefix = f'/api/research/{job}/'
        if kind == 'writeup':
            main = outputs.get('download') or outputs.get('tex')
            if main and detail.get('document'):
                files.append(self.file(main, detail['document'].encode(), aliases=(prefix + 'tex',)))
            # The native job keeps the generated bytes for both folder and download deliveries.
            # The possibly nested user-facing output name is never used as a filesystem location.
            directory = Path('.mathagent', 'research', job, 'artifacts')
            for key, filename, limit in (('pdf', 'compiled.pdf', store.UPLOAD_BYTES), ('body', 'body.tex', store.UPLOAD_BYTES),
                                         ('source', 'source.zip', store.SOURCE_BUNDLE_BYTES)):
                name = outputs.get(key)
                if not name:
                    continue
                if name is True and key == 'pdf':
                    name = str(Path(_name(main or 'writeup.tex')).with_suffix('.pdf'))
                try:
                    data = _read_regular(self.root, directory / filename, limit)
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

    def results(self, view):
        # Assign a separate scope to this chat even when its private Findings tab spans a project.
        chat_id = self.chat['id']
        owned = store._chat_evidence(self.chat) | self.plan_jobs
        # The results of the requests run in parallel, each in its hidden conversation: they belong to this one.
        for _, side_id in store.side_chats(self.chat):
            try:
                side = store._chat_evidence(store.load_chat(self.root, side_id))
                # Its turn's saved state names a worker's saved answer as that worker's job too: read it once, as an answer.
                owned |= {(folder, job) for folder, job in side if folder != 'research' or ('answers', job) not in side}
            except _UNAVAILABLE:
                self.warn('The results of a request run in parallel are unavailable.')
        if not owned:
            return
        entries = [row for row in project_index.collect(self.root) if row.get('chat_id') in (None, chat_id)]
        scope = 'chat:' + chat_id
        record = project_index.scoped(entries, {key: {chat_id} for key in owned}, {chat_id: scope}, scope)
        for row in record['entries']:
            owned.add((row['folder'], row['job_id']))
            if not project_index._carries_nothing(row):
                self.entry(self.notebook, row['summary'] if row['kind'] == 'source' and row['summary'] else _label(row['mode']),
                           _paragraphs(row['task']['text'], row['status'], row['summary']), section='Findings')
        experiment_files = {}
        for folder, job in sorted(owned):
            try:
                if folder == 'experiments':
                    experiment_files[job] = self.experiment(job)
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
        for item, msg in zip((i for i in view['transcript'] if i.get('role') == 'experiment'),
                             (m for m in self.messages if m['role'] == 'experiment')):
            if files := experiment_files.get(item['experiment']):
                msg['files'] = files

    def finish(self, view, base):
        def public_link(match):
            ident = self.aliases.get(match[2])
            return match[1] + 'files/' + ident + match[3] if ident else match[0]
        used = set()
        for entry in self.messages + self.notebook:
            entry['text'] = _MARKDOWN_URL.sub(public_link, entry['text'])
            used.update(_TEX_COMMAND.findall(entry['text']))
        definitions = store.chat_macros(self.root, self.chat, base) if used else {}
        definitions.update(self.macros)
        macros = {}
        while used:
            name = used.pop()
            if name not in macros and name in definitions:
                macros[name] = definitions[name]
                used.update(_TEX_COMMAND.findall(macros[name]))
        document = {'title': view['title'] or 'Shared conversation', 'mode': view['mode'],
                    'messages': self.messages, 'notebook': self.notebook, 'files': self.files,
                    'warnings': self.warnings, 'math_macros': macros}
        data = json.dumps(document, ensure_ascii=False, separators=(',', ':')).encode()
        if len(data) > MAX_SNAPSHOT:
            raise ShareTooLarge('This conversation and notebook exceed the 32 MiB sharing limit.')
        self.archive.writestr('snapshot.json', data)


def export(root, chat, view, investigation_view, output, *, base=None):
    with ZipFile(output, 'w') as archive:
        snapshot = _Snapshot(root, chat, archive)
        snapshot.transcript(view)
        snapshot.plan(view, investigation_view)
        snapshot.results(view)
        snapshot.finish(view, base or root)
    if output.tell() > MAX_ARCHIVE:
        raise ShareTooLarge('This chat exceeds the sharing limit of 128 MiB.')
    return output.tell()
