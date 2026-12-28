# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""LaTeX in the linked folder: compile a document at the user's click, and go between a source and its PDF.

The compiler is the one of the workspace (mathagent/gui/texsync.py), told of three differences by a `Place`: what stays
closed in Square is not read (nor anything outside the linked folder), the PDF is written by the journal, and the record
of a build is in the app's private folder, shared by the conversations linked to this folder. LaTeX runs in a scratch
folder, without the journal's lock: Save and Undo go on meanwhile. Only the PDF is written, once the permission has been
checked again.
"""
from contextlib import suppress
import json
import os
from pathlib import Path

from mathagent.gui import texsync
from square_files import FilesError, _secret, generated
from square_journal import MALFORMED, place as named
from square_snapshot import CLOSED, OLDER, SWITCHED, file_info

VERBS = frozenset(('tex_mains', 'tex_forward', 'tex_inverse'))


def _place(journal, changing):
    root = os.path.realpath(journal.root)

    def publish(pdf, data, digest):
        holder, inside, _ = changing(journal, Path(pdf).relative_to(root).as_posix())
        holder.publish(inside, data, digest)

    def wrote(pdf):
        with suppress(ValueError, LookupError, OSError):
            holder, inside, _ = changing(journal, pdf)
            return _by_command(holder, inside)
        return False
    # Beside the journals of the conversations (square_journal.private_folder), in the profile of the app.
    return texsync.Place(journal.directory.parent / ('tex-' + named(journal.root, journal.folder)), _secret, publish, wrote)


def _by_command(journal, path):
    """Whether a command of the Assistant's, in this conversation, was the last to write this file: while it ran. A file
    it moved here, alone or with its folder, could be the user's only copy: a move keeps the date of the text."""
    info = file_info(journal.root, path)
    if not info or info.st_mtime_ns != info.st_ctime_ns:
        return False
    for note in journal.notes('.json'):
        with suppress(*MALFORMED):
            record = json.loads(note.read_bytes())
            told = record['metadata']
            if told.get('by') != 'command' or not told.get('since', record['created']) <= info.st_mtime_ns <= record['created']:
                continue
            if path in told['ignored'] or any(row['path'] == path and row['kind'] != 'deleted' and row['reason'] not in (CLOSED, OLDER, SWITCHED)
                                              for row in told['listed']):
                return True
    return False


def facts(journal, changing, path, result):
    """What the viewer says of a source or a PDF: nothing here may keep the file from being shown."""
    if generated(path):
        return {}
    with suppress(ValueError, LookupError, OSError):
        return texsync.facts(journal.root, path, result, _place(journal, changing))
    return {}


def saved(journal, changing, path, before, after):
    with suppress(ValueError, LookupError, OSError):
        texsync.source_saved(journal.root, path, before, after, _place(journal, changing))


def answer(verb, journal, changing, reader, request):
    place, path = _place(journal, changing), request.get('path')
    try:
        if verb == 'tex_mains':
            return texsync.mains(journal.root, path, *reader, main=request.get('main'), place=place)
        try:
            at = json.loads(request.get('text') or '')
        except (ValueError, TypeError, RecursionError):
            at = None
        if not isinstance(at, dict) or not isinstance(path, str):
            raise FilesError('invalid')
        if verb == 'tex_forward':
            return texsync.forward(journal.root, path, at.get('line'), unsaved=at.get('unsaved') is True, place=place)
        return texsync.inverse(journal.root, path, *(at.get(key) for key in ('page', 'x', 'y', 'fraction')), place=place)
    except LookupError:
        raise ValueError('This file is no longer in the folder.') from None


def compile(journal, changing, reader, request):
    """The user's own click (squareFolderCompile). `main`: the document they chose; `replace`: the digest of the PDF of
    unknown origin that they were shown, and agreed to replace."""
    path, main, digest = (request.get(key) for key in ('path', 'main', 'replace'))
    if not isinstance(path, str) or not all(value is None or isinstance(value, str) for value in (main, digest)):
        raise FilesError('invalid')
    journal.authorize()
    gone = ('The folder was unlinked, or its permissions changed, while LaTeX was running. '
            'The PDF was not written.')
    try:
        result = texsync.compile_any(journal.root, path, *reader, main=main, chosen=request.get('chosen') is True,
                                     rebuild=digest is not None, confirmed_sha=digest, place=_place(journal, changing))
    except LookupError:
        raise ValueError('This file is no longer in the folder.') from None
    except (ValueError, OSError) as error:
        try:
            journal.authorize()
        except ValueError:
            raise ValueError(gone) from None
        if isinstance(error, OSError):
            raise ValueError(f'The PDF was not written: {error.strerror or error}.') from None
        raise
    if not result['compiled']:  # what a compilation says of the files is only for a folder still linked
        try:
            journal.authorize()
        except ValueError:
            raise ValueError(gone) from None
    if (result.pop('kept_out', None) or {}).get('why') == 'outside':
        result['note'] = ' '.join(filter(None, (
            'Square reads only the linked folder. To compile this document, link the folder above it.', result['note'])))
    return result
