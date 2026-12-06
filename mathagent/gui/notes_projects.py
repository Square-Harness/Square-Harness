# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The project of a notes or document conversation (store.notes_chat): asking about a file never leaves a loose
conversation in the list. The project is settled when the conversation is created, on the first question about a
file:

- notes in a project's folder: that project;
- notes that come from a project's conversation (a Document or Revise worker of it wrote or changed them, or one of
  its messages attached them): that project (the file stays where it is);
- any other notes (from conversations outside a project, or placed in the folder by hand): a new project named after
  them. The notes go into its folder with the files they link to and the files of the conversations they come from
  (their attachments and the documents their workers made or changed), and those conversations join it (one still
  working stays where it is). The notes are moved when no conversation refers to
  them; otherwise they are copied, so that the conversations that cite them keep their links and versions, and the
  notes conversation keeps the original's path (`origin`): a question asked from the original reaches it. The other
  files are always copied: other files may link to them, and the conversations' records cite their paths.

A document (a text file other than notes: LaTeX, code) gets a new project in the same cases, named after it
(document_name), and the conversations it comes from join it; but the file is never moved or copied: its inputs,
figures, PDF and the files that refer to it stay beside it.
"""
import os
import re
import stat
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

from .. import revisions
from ..ledger import _ID, _atomic_write
from ..reporting import one_line
from ..tools import decode_text, is_project_notebook
from . import projects

LINKED_FILES = 40  # files copied with the notes (those they link to, then their conversations' files)
LINKED_BYTES = 50 * 1024 * 1024
WRITER_KINDS = ('create', 'revise', 'notes')  # 'notes': records of an early version of the notes worker

_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
_INLINE = re.compile(r'(\]\(\s*)(<[^<>\n]*>|[^\s()<>]+)')
_DEFINITION = re.compile(r'^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^<>\n]*>|\S+)')
_SCHEME = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
_HEADING = re.compile(r'^ {0,3}#{1,3}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$')


def save(folder, name, data):
    """Write `data` to a new file in `folder` named `name`, or `name-2`, `name-3`... when it exists: an existing file
    is never replaced. Returns the file's path."""
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    stem, dot, suffix = name.rpartition('.')
    for number in range(1, 1000):
        candidate = folder / (name if number == 1 else f'{stem}-{number}{dot}{suffix}' if dot else f'{name}-{number}')
        try:
            with open(candidate, 'xb') as handle:
                handle.write(data)
            return candidate
        except FileExistsError:
            continue
    raise ValueError(f'Too many files named {name} in {folder.name}')


def project_of(root, relative):
    """The project whose folder holds this path (a project not deleted), or None."""
    parts = PurePosixPath(relative).parts
    if len(parts) < 3 or parts[0] != 'projects' or not _ID.fullmatch(parts[1]):
        return None
    label = projects.folder_label(Path(root) / 'projects' / parts[1])
    return parts[1] if label and not label['deleted'] else None


def writers(root, relative):
    """The conversations whose workers created or changed this file (their kept versions of it): the one that created
    it first, then by date."""
    base = Path(root) / '.mathagent' / 'revisions'
    if base.is_symlink() or not base.is_dir():
        return []
    found = []
    for folder in base.iterdir():
        if not _ID.fullmatch(folder.name) or folder.is_symlink() or not folder.is_dir():
            continue
        for record in revisions.records(root, folder.name):
            if record.get('path') == relative and record.get('kind') in WRITER_KINDS:
                found.append((record.get('kind') != 'create', record.get('created', ''), folder.name))
    return list(dict.fromkeys(chat for _, _, chat in sorted(found)))


def _code_lines(lines):
    """The indexes of the lines of fenced code blocks (fences included): links there are code, not links."""
    code, fence = set(), None
    for index, line in enumerate(lines):
        match = _FENCE.match(line)
        if fence:
            code.add(index)
            if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= len(fence) \
                    and not line[match.end():].strip():
                fence = None
        elif match:
            fence = match.group(1)
            code.add(index)
    return code


def project_name(text, relative):
    """A new project's name: the notes' first heading (outside code), or the file's name without its extension."""
    lines = text.split('\n')
    code = _code_lines(lines)
    heading = next((match.group(1) for index, line in enumerate(lines) if index not in code
                    for match in [_HEADING.match(line.rstrip('\r'))] if match), '')
    heading = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', r'\1', heading)  # a link keeps its text
    return one_line(re.sub(r'[*`]', '', heading), 100) or one_line(PurePosixPath(relative).stem, 100) or 'Notes'


_TITLE = re.compile(r'\\title\s*(?:\[[^\]]*\]\s*)?\{((?:[^{}\n]|\{[^{}\n]*\})+)\}')


def document_name(text, relative):
    """A new project's name for a document: a LaTeX file's \\title, or the file's name without its extension."""
    found = _TITLE.search(text) if PurePosixPath(relative).suffix.lower() == '.tex' else None
    title = re.sub(r'\\[A-Za-z]+\*?|[{}~]', ' ', found.group(1)) if found else ''
    return one_line(title, 100) or one_line(PurePosixPath(relative).stem, 100) or 'Document'


def _split(raw):
    """A link as written: (its file part, its #fragment or ?query), or None for a URL, an anchor or an absolute
    path."""
    value = raw[1:-1].strip() if raw.startswith('<') else raw
    if not value or value.startswith(('#', '/', '\\')) or _SCHEME.match(value):
        return None
    cut = min([i for i in (value.find('#'), value.find('?')) if i >= 0] or [len(value)])
    return (value[:cut], value[cut:]) if value[:cut] else None


def _resolve(root, folder, path):
    """The file of the open folder at `path` relative to `folder` (relative to `root`, POSIX), or None: never a hidden
    file, a project notebook, or a file outside the open folder."""
    base = Path(root).resolve()
    try:
        target = (base / folder / path).resolve()
        inside = target.relative_to(base)
        info = target.lstat()
    except (OSError, ValueError):
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_size > LINKED_BYTES or any(part.startswith('.') for part in inside.parts)
            or is_project_notebook(inside.as_posix())):
        return None
    return inside.as_posix()


def _links(lines, code):
    """Every link target of the notes outside code: (line index, span of the target, its text)."""
    for index, line in enumerate(lines):
        if index in code:
            continue
        found = [(m.start(2), m.end(2), m.group(2)) for m in _INLINE.finditer(line)]
        definition = _DEFINITION.match(line)
        if definition:
            found.append((definition.start(2), definition.end(2), definition.group(2)))
        for start, end, raw in found:
            yield index, (start, end), raw


def _relative(path, folder):
    """`path` written relative to `folder` (both relative to the open folder), as a link."""
    return Path(os.path.relpath(path, folder or '.')).as_posix()


def conversation_files(root, chat):
    """The files of a conversation: those attached to its messages, then those its workers created or changed."""
    attached = [name for item in chat.get('transcript') or [] if item.get('role') == 'user' and not item.get('discarded')
                for name in item.get('attached_files') or [] if isinstance(name, str)]
    made = [record['path'] for record in revisions.records(root, chat['id']) if record.get('kind') in WRITER_KINDS]
    return list(dict.fromkeys(attached + made))


def place(root, relative, project, data, move, others=()):
    """Put the notes (`relative`, whose bytes are `data`) in the folder of `project` with copies of the files they link
    to, then of `others` (paths in the open folder), rewriting the links that would no longer point to their file.
    With `move`, the original is then removed (kept when it changed meanwhile). Returns {'path': the notes' new path,
    'copied': whether the original stays, 'linked' and 'others': the copies made, 'left': the files left out}."""
    folder = Path(root) / projects.read_project(root, project)['folder']
    notes = save(folder, PurePosixPath(relative).name, data).relative_to(root).as_posix()
    text = decode_text(data, PurePosixPath(relative).name)[0].replace('\r\n', '\n')
    lines = text.split('\n')
    code = _code_lines(lines)
    old_dir, new_dir = PurePosixPath(relative).parent.as_posix(), PurePosixPath(notes).parent.as_posix()
    copies, left, size = {}, set(), 0

    def copy(source, linked=True):
        """The copy of a file in the project's folder: a file the notes link to from their folder stays beside them as
        it was, any other goes in the project's folder itself. None past the limits."""
        nonlocal size
        if source in copies or source in left:
            return copies.get(source)
        try:
            with open(Path(root, source), 'rb') as stream:
                content = stream.read(LINKED_BYTES + 1)
        except OSError:
            return None
        if len(copies) >= LINKED_FILES or size + len(content) > LINKED_BYTES:
            left.add(source)
            return None
        place_at = PurePosixPath(_relative(source, old_dir))
        if not linked or place_at.parts[0] in ('..', 'projects'):
            place_at = PurePosixPath(place_at.name)
        copies[source] = save(folder / place_at.parent, place_at.name, content).relative_to(root).as_posix()
        size += len(content)
        return copies[source]

    changed = False
    for index, (start, end), raw in sorted(_links(lines, code), key=lambda link: (link[0], -link[1][0])):
        parts = _split(raw)
        source = parts and _resolve(root, old_dir, unquote(parts[0]))
        if not source or source == relative:
            continue
        target = _relative(copy(source) or source, new_dir)
        if target != unquote(parts[0]):
            written = f'<{target}{parts[1]}>' if re.search(r'[\s()<>]', target) else target + parts[1]
            lines[index] = lines[index][:start] + written + lines[index][end:]
            changed = True
    linked = sorted(copies.values())
    for path in others:
        source = _resolve(root, '', path)
        if source and source != relative:
            copy(source, linked=False)
    if changed:
        _atomic_write(Path(root, notes), revisions.encode_as('\n'.join(lines), data, PurePosixPath(relative).name))
    copied = True
    if move:
        original = Path(root, relative)
        try:
            with open(original, 'rb') as stream:
                if stream.read() == data:
                    original.unlink()
                    copied = False
        except OSError:
            pass
    return {'path': notes, 'copied': copied, 'linked': linked,
            'others': sorted(set(copies.values()) - set(linked)), 'left': len(left)}


def notice(name, relative, placed, joined, busy):
    """What the new project holds, said once at the top of the notes conversation."""
    file = PurePosixPath(relative).name
    said = [f'These notes have their own project, “{name}”.']
    if placed['copied']:
        said.append(f'{file} was copied into its folder, since a conversation refers to the original, which stays at '
                    f'{relative}. This conversation works on the copy.')
    else:
        said.append(f'{file} was moved into its folder from {relative}.')
    if placed['linked']:
        count = len(placed['linked'])
        said.append(f'The {count} file{"s" if count > 1 else ""} the notes link to {"were" if count > 1 else "was"} '
                    'copied with them.')
    if placed['others']:
        count = len(placed['others'])
        whose = 'the conversations they come from' if len(joined) + len(busy) > 1 else 'the conversation they come from'
        said.append(f'Copies of {count} file{"s" if count > 1 else ""} of {whose} (attachments and documents) are in '
                    'its folder too; the originals stay where they are.')
    if placed['left']:
        count = placed['left']
        said.append(f'{count} more file{"s" if count > 1 else ""} {"were" if count > 1 else "was"} not copied: a new '
                    f'project receives at most {LINKED_FILES} files and {LINKED_BYTES // (1024 * 1024)} MB.')
    return ' '.join(said + _joined(joined, busy, 'they come'))


def _joined(joined, busy, whose):
    """What became of the conversations the file comes from: those that joined the new project, those still working."""
    said = []
    if joined:
        said.append(f'The conversation{"s" if len(joined) > 1 else ""} {whose} from '
                    f'({", ".join("“" + one_line(title, 80) + "”" for title in joined)}) joined the project.')
    if busy:
        said.append(f'{", ".join("“" + one_line(title, 80) + "”" for title in busy)} '
                    f'{"were" if len(busy) > 1 else "was"} still working and '
                    f'{"stay" if len(busy) > 1 else "stays"} where {"they are" if len(busy) > 1 else "it is"}: '
                    f'move {"them" if len(busy) > 1 else "it"} to the project from {"their" if len(busy) > 1 else "its"} '
                    'options once done.')
    return said


def _related(titles, document):
    """The conversations the file comes from, which did not join this conversation's project: still its context."""
    if not titles:
        return []
    whose = 'it comes' if document else 'they come'
    many = len(titles) > 1
    return [f'The conversation{"s" if many else ""} {whose} from '
            f'({", ".join("“" + one_line(title, 80) + "”" for title in titles)}) '
            f'{"stay" if many else "stays"} where {"they are" if many else "it is"}; this conversation knows '
            f'{"them: their" if many else "it: its"} saved work is part of this conversation\'s research record.']


def existing_notice(name, relative, placed, titles):
    """What became of the file added to an existing project (`placed`: notes put in its folder, None for a document),
    said once at the top of its conversation."""
    file = PurePosixPath(relative).name
    if placed is None:
        said = [f'This conversation of {file} is in the project “{name}”. The file stays where it is ({relative}), with '
                'the files beside it: this conversation works on it there.']
    else:
        said = [f'These notes were added to the project “{name}”.',
                f'{file} was copied into its folder, since a conversation refers to the original, which stays at '
                f'{relative}. This conversation works on the copy.' if placed['copied'] else
                f'{file} was moved into its folder from {relative}.']
        if placed['linked']:
            count = len(placed['linked'])
            said.append(f'The {count} file{"s" if count > 1 else ""} the notes link to {"were" if count > 1 else "was"} '
                        'copied with them.')
    return ' '.join(said + _related(titles, placed is None))


def outside_notice(relative, titles, document):
    """The conversation of a file kept outside projects, said once at the top of it."""
    file = PurePosixPath(relative).name
    said = [f'This conversation of {file} is in no project; the file stays where it is ({relative}).']
    return ' '.join(said + _related(titles, document))


def document_notice(name, relative, joined, busy):
    """What the new project of a document is, said once at the top of its conversation: the file is not moved."""
    said = [f'{PurePosixPath(relative).name} has its own project, “{name}”. The file stays where it is ({relative}), '
            'with the files beside it: this conversation works on it there.']
    return ' '.join(said + _joined(joined, busy, 'it comes'))
