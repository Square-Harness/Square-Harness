# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Publish generated files from a chat's own saved deliveries, never from mutable workspace paths."""

import json
from pathlib import Path
from uuid import UUID

from .. import revisions
from ..tools import TEXT, generic_source_name, generic_source_text, is_project_notebook, source_suffix
from . import office, store

_UNAVAILABLE = (store.NotFound, KeyError, TypeError, ValueError, OSError, RecursionError)


def _document(snapshot, read_regular, card):
    # The worker creates its version under the UUID of its child. A revision of
    # an existing file, a draft and a version saved on attachment are not outputs.
    chat_id = snapshot.chat['id']
    child, outputs = card['child_id'], card['outputs']
    if not isinstance(outputs, dict) or not isinstance(child, str) or not child.startswith('child_'):
        raise ValueError('Missing document identity')
    version = str(UUID(child.removeprefix('child_')))
    record = revisions.load(snapshot.root, chat_id, version)
    path = Path(record['path'])
    if (record.get('kind') != 'create' or record.get('chat_id') != chat_id or record.get('child_id') != child
            or record.get('reverted') or outputs.get('reverted') or record['path'] != outputs['document']
            or path.is_absolute() or any(part.startswith('.') for part in path.parts)
            or not (source_suffix(path) in TEXT or generic_source_name(path)) or is_project_notebook(path)):
        raise ValueError('Unverified document')
    directory = Path('.mathagent', 'revisions', chat_id, version)
    files = []
    parts = [(path, 'after', 'after_sha')]
    if outputs.get('pdf'):
        pdf = path.with_suffix('.pdf')
        if outputs['pdf'] == pdf.as_posix():
            parts.append((pdf, 'after.pdf', 'after_pdf_sha'))
        else:
            snapshot.warn('A saved document PDF could not be verified.')
    for name, blob, digest in parts:
        try:
            data = read_regular(snapshot.root, directory / blob, revisions.MAX_BYTES)
            if revisions.sha256(data) != record[digest]:
                raise ValueError('Changed output')
            generic = generic_source_name(name)
            if generic:
                generic_source_text(data)
            files.append(snapshot.file(name.name, data, aliases=(name.as_posix(),), plain_text=generic))
        except _UNAVAILABLE:
            snapshot.warn(f'The saved file “{name.name}” is unavailable.')
    if files:
        snapshot.entry(snapshot.notebook, store.ROUTE_NAMES[card['mode']], '', section='Results', files=files)


def _office(snapshot, read_regular, users, receipts):
    chat_id = snapshot.chat['id']
    # Select the same versions as the private Results list. Older copies have
    # no digest, so also require the exact saved delivery receipt for this chat.
    for output in office.outputs(snapshot.root, chat_id):
        index = output['message_index']
        if type(index) is not int or index not in users:
            continue
        try:
            receipt = receipts.pop((index, output['name'].casefold()), None)
            if receipt != output:
                raise ValueError('No matching Office receipt')
            directory, record = office._artifact(snapshot.root, chat_id, output['id'])
            data = read_regular(snapshot.root, directory.relative_to(snapshot.root) / ('result.' + output['format']),
                                store.UPLOAD_BYTES)
            if 'sha256' in record and revisions.sha256(data) != record['sha256']:
                raise ValueError('Changed Office output')
            aliases = (output['url'],) + ((output['preview_url'],) if output.get('preview_url') else ())
            ident = snapshot.file(output['name'], data, aliases=aliases)
            snapshot.entry(snapshot.notebook, 'Office', '', section='Results', files=[ident])
        except _UNAVAILABLE:
            snapshot.warn('A saved Office file is unavailable.')
    if receipts:
        snapshot.warn('A saved Office file is unavailable.')


def collect(snapshot, read_regular):
    items = snapshot.chat['transcript']
    users = {i: row.get('chain') for i, row in enumerate(items) if row.get('role') == 'user' and not row.get('discarded')}
    receipts = {}
    for item in items:
        if item.get('discarded'):
            continue
        if item.get('role') == 'route' and item.get('mode') in ('document', 'tikz') and item.get('status') == 'done':
            try:
                _document(snapshot, read_regular, item)
            except _UNAVAILABLE:
                snapshot.warn('A saved document or figure is unavailable.')
        elif item.get('role') == 'tool' and item.get('tool_name') == 'create_office':
            try:
                receipt = json.loads(item['content'])
                if isinstance(receipt, dict) and receipt.get('id'):
                    index = receipt['message_index']
                    if type(index) is int and index in users and users[index] == item.get('chain'):
                        if not isinstance(receipt.get('name'), str):
                            raise ValueError('Invalid Office filename')
                        receipts[index, receipt['name'].casefold()] = receipt
            except _UNAVAILABLE:
                snapshot.warn('An Office delivery could not be verified.')
    try:
        _office(snapshot, read_regular, users, receipts)
    except _UNAVAILABLE:
        snapshot.warn('A saved Office file is unavailable.')
