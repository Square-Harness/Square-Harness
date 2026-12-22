# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Bounded TeX-source reading without extracting archive paths or executing TeX.

Archive members are untrusted data. Only their regular text-source contents
are decoded; no pathname is created and no TeX include or command is run.
`assemble_tex` builds a manuscript by text substitution among already decoded
members (an include names a member, resolved lexically, never a disk path).
"""
from bisect import bisect_right
import codecs
import hashlib
import io
import json
import math
from pathlib import PurePosixPath
import re
import tarfile
import time
import unicodedata
import zlib

from .manuscript import _active_tex, _strip_comment
from .texcheck import mask_definitions
from .tools import decode_text, unicode_source

MAX_ARCHIVE_BYTES = 10_000_000
MAX_UNCOMPRESSED_BYTES = 32_000_000
MAX_SOURCE_FILE_BYTES = 2_000_000
MAX_SOURCE_TEXT_BYTES = 4_000_000
MAX_MEMBERS = 512
MAX_PATH_BYTES = 500
MAX_METADATA_BYTES = 64_000
SOURCE_SUFFIXES = frozenset({'.tex', '.ltx', '.latex', '.bib', '.bbl', '.sty', '.cls', '.bst', '.def'})
TEX_SUFFIXES = frozenset({'.tex', '.ltx', '.latex'})
_CHUNK = 32_768
# Python's splitlines also breaks at these characters. An editor, grep -n and TeX do not count them as line ends.
_NOT_LINE_ENDS = str.maketrans(dict.fromkeys('\f\x85\u2028\u2029', ' '))
_TEX_SIGNATURE = re.compile(r'\\(?:documentclass|documentstyle|begin|end|input|include|section|chapter|def|newcommand|bye)\b')


class SourceArchiveError(ValueError):
    """An invalid, unsafe or over-limit source response; no archive path is written."""


class _BinaryContent(SourceArchiveError):
    """Decoded content that holds control characters no text file has."""


def is_source_archive(filename):
    return isinstance(filename, str) and filename.lower().endswith(('.tar.gz', '.tgz', '.tar', '.gz'))


def _digest(value):
    return hashlib.sha256(value.encode('utf-8') if isinstance(value, str) else value).hexdigest()


def _check(deadline, cancelled):
    if cancelled():
        raise KeyboardInterrupt
    if time.monotonic() >= deadline:
        raise SourceArchiveError('Source archive reading exceeded its time limit')


def _gunzip(body, deadline, cancelled):
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    pieces, total = [], 0
    try:
        for offset in range(0, len(body), _CHUNK):
            pending = body[offset:offset + _CHUNK]
            while pending:
                _check(deadline, cancelled)
                piece = decoder.decompress(pending, min(_CHUNK, MAX_UNCOMPRESSED_BYTES - total + 1))
                total += len(piece)
                if total > MAX_UNCOMPRESSED_BYTES:
                    raise SourceArchiveError('Source archive exceeds the 32 MB decompressed limit')
                pieces.append(piece)
                pending = decoder.unconsumed_tail
                if decoder.eof:
                    if decoder.unused_data or pending or offset + _CHUNK < len(body):
                        raise SourceArchiveError('Trailing data or concatenated gzip streams are not supported')
                    break
        if not decoder.eof:
            raise SourceArchiveError('Truncated or invalid gzip source response')
    except zlib.error as exc:
        raise SourceArchiveError('Invalid gzip source response') from exc
    _check(deadline, cancelled)
    return b''.join(pieces)


def _pax_fields(data):
    """Validate bounded PAX records before tarfile follows extension headers."""
    fields, position = {}, 0
    while position < len(data):
        space = data.find(b' ', position)
        token = data[position:space] if space >= 0 else b''
        if not token or len(token) > len(str(MAX_METADATA_BYTES)) or not token.isdigit():
            raise SourceArchiveError('Malformed tar metadata record')
        length = int(token)
        end = position + length
        if length <= space - position + 2 or end > len(data) or data[end - 1:end] != b'\n':
            raise SourceArchiveError('Malformed tar metadata record')
        record = data[space + 1:end - 1]
        key, equal, value = record.partition(b'=')
        if not equal or not key or key in fields:
            raise SourceArchiveError('Malformed or duplicate tar metadata field')
        if len(fields) >= 64:
            raise SourceArchiveError('Tar metadata contains too many fields')
        if key in (b'size', b'linkpath') or b'sparse' in key.lower() or key == b'SCHILY.realsize':
            raise SourceArchiveError('Tar size overrides, links and sparse storage are not supported')
        fields[key] = value
        position = end
    return fields


def _scan_tar(body, deadline, cancelled):
    """Check physical headers, including extension records hidden by tarfile.

    This bounds metadata-header recursion and requires complete member padding
    and the terminating zero blocks before the semantic parser is invoked.
    """
    position, members, metadata_run = 0, 0, 0
    extensions = {tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME}
    allowed = {tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE} | extensions
    while position + 512 <= len(body):
        _check(deadline, cancelled)
        header = body[position:position + 512]
        if header == b'\0' * 512:
            if len(body) - position < 1024 or any(body[position:]):
                raise SourceArchiveError('Truncated tar terminator or trailing nonzero tar data')
            return
        try:
            member = tarfile.TarInfo.frombuf(header, 'utf-8', 'surrogateescape')
        except (tarfile.HeaderError, ValueError, OverflowError) as exc:
            raise SourceArchiveError('Invalid or truncated tar source archive') from exc
        # A record describing only the next member is bounded by metadata_run. A global one still counts:
        # tarfile copies its fields to every later member.
        if member.type not in (tarfile.XHDTYPE, tarfile.GNUTYPE_LONGNAME):
            members += 1
            if members > MAX_MEMBERS:
                raise SourceArchiveError('Source archive exceeds the 512-member limit')
        if member.type not in allowed or member.sparse is not None:
            raise SourceArchiveError('Source archive contains links, sparse files or special members')
        if member.size < 0 or member.size > MAX_UNCOMPRESSED_BYTES:
            raise SourceArchiveError('Invalid or oversized archive member')
        end = position + 512 + member.size
        padded = position + 512 + ((member.size + 511) // 512) * 512
        if padded > len(body) or any(body[end:padded]):
            raise SourceArchiveError('Truncated member or invalid tar padding')
        if member.type in extensions:
            metadata_run += 1
            if metadata_run > 16 or member.size > MAX_METADATA_BYTES:
                raise SourceArchiveError('Source archive has excessive tar metadata')
            if member.type in (tarfile.XHDTYPE, tarfile.XGLTYPE):
                _pax_fields(body[position + 512:end])
            elif member.size > MAX_PATH_BYTES + 1:
                raise SourceArchiveError('Source archive pathname exceeds the length limit')
        else:
            metadata_run = 0
            if member.isdir() and member.size:
                raise SourceArchiveError('Directory members cannot contain file data')
        position = padded
    raise SourceArchiveError('Source archive has no complete tar terminator')


def _safe_name(name, directory=False):
    if not isinstance(name, str) or not name:
        raise SourceArchiveError('Source archive has an empty pathname')
    if any(unicodedata.category(char).startswith('C') for char in name):
        raise SourceArchiveError('Source archive pathname contains control or invalid characters')
    if '\\' in name or ':' in name or name.startswith('/'):
        raise SourceArchiveError('Absolute and Windows archive paths are not supported')
    while name.startswith('./'):
        name = name[2:]
    if directory:
        name = name.rstrip('/')
    if name in ('', '.') and directory:
        return None  # The harmless root-directory marker used by tar -cf archive .
    if not name or any(part in ('', '.', '..') or part.endswith((' ', '.')) for part in name.split('/')):
        raise SourceArchiveError('Source archive pathname contains traversal or ambiguous components')
    if len(name.encode('utf-8')) > MAX_PATH_BYTES or len(name.split('/')) > 32:
        raise SourceArchiveError('Source archive pathname exceeds the length or depth limit')
    return name


def _source_text(data, name):
    if len(data) > MAX_SOURCE_FILE_BYTES:
        raise SourceArchiveError(repr(name) + ' exceeds the 2 MB limit for one source file')
    try:
        text, encoding = decode_text(data, name)
    except (ValueError, UnicodeError, LookupError) as exc:
        raise SourceArchiveError('Cannot decode source member ' + repr(name) + ': ' + str(exc)) from exc
    if any(ord(char) < 32 and char not in '\r\n\t\f' for char in text):
        raise _BinaryContent('Source text member contains binary control characters: ' + repr(name))
    # Cached text is Unicode; line ranges refer to these normalized decoded
    # lines. The original archive and each raw member keep their own digest.
    # A space for each separator that is not a line end keeps the author's line
    # numbers wherever this text is split again.
    text = '\n'.join(unicode_source(text, encoding).translate(_NOT_LINE_ENDS).splitlines())
    return text, encoding


def _single_text(payload):
    """A response that is not a tar archive: one TeX file, or something else, which has no member to name."""
    problem = ('This is not a tar archive and cannot be read as TeX: it holds binary data or control characters. '
               'Check the file format, and that it was compressed only once')
    if b'\0' in payload and not payload.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        raise SourceArchiveError(problem)
    if len(payload) > MAX_SOURCE_FILE_BYTES:
        raise SourceArchiveError('This file exceeds the 2 MB limit for one source file')
    try:
        return _source_text(payload, 'main.tex')
    except _BinaryContent as exc:
        raise SourceArchiveError(problem) from exc


def _quoted(value):
    """A path or manifest entry as JSON on one line: a name may hold U+2028 or U+2029, where splitlines breaks."""
    return json.dumps(value, ensure_ascii=False).replace('\u2028', '\\u2028').replace('\u2029', '\\u2029')


def extract_source(body, *, deadline=None, cancelled=lambda: False):
    """Read a tar/gzip/plain TeX response into bounded text and a file manifest.

    Included member start_line/end_line locate the decoded source itself in
    ``text`` (one-based, excluding banners). Input bytes and normalized text
    have separate hashes. Gzip original filenames are intentionally ignored.
    """
    if not isinstance(body, bytes) or not body:
        raise SourceArchiveError('Provide a nonempty binary source response')
    if len(body) > MAX_ARCHIVE_BYTES:
        raise SourceArchiveError('Source archive exceeds the 10 MB input limit')
    if not callable(cancelled):
        raise SourceArchiveError('Invalid source cancellation callback')
    if deadline is not None and (isinstance(deadline, bool) or not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
        raise SourceArchiveError('Invalid source reading deadline')
    deadline = min(deadline, time.monotonic() + 10) if deadline is not None else time.monotonic() + 10
    _check(deadline, cancelled)
    compressed = body.startswith(b'\x1f\x8b')
    payload = _gunzip(body, deadline, cancelled) if compressed else body
    files, sources, source_bytes = [], [], 0
    archive = None
    is_tar = False
    if len(payload) >= 512:
        try:
            tarfile.TarInfo.frombuf(payload[:512], 'utf-8', 'surrogateescape')
            is_tar = True
        except tarfile.HeaderError:
            is_tar = payload[:512] == b'\0' * 512
    if is_tar:
        # Scan physical metadata before tarfile recursively consumes PAX/GNU
        # extension chains while opening even the first logical member.
        _scan_tar(payload, deadline, cancelled)
        try:
            archive = tarfile.open(fileobj=io.BytesIO(payload), mode='r:')
        except (tarfile.TarError, OSError, EOFError, ValueError, OverflowError, RecursionError) as exc:
            raise SourceArchiveError('Invalid or unsafe tar source archive') from exc
    if archive is None:
        if payload.startswith(b'%PDF'):
            raise SourceArchiveError('This source response is a PDF, not TeX source')
        text, encoding = _single_text(payload)
        if not text.strip() or not _TEX_SIGNATURE.search(text):
            raise SourceArchiveError('No readable TeX source found in this response')
        files.append({'path': 'main.tex', 'bytes': len(payload), 'sha256': _digest(payload),
                      'included': True, 'encoding': encoding})
        sources.append((files[-1], text))
        format_name = 'gzip-tex' if compressed else 'tex'
    else:
        try:
            seen, parents, spellings = {}, set(), {}
            for member in archive:
                _check(deadline, cancelled)
                if not (member.isfile() or member.isdir()) or member.issparse():
                    raise SourceArchiveError('Source archive contains links, sparse files or special members')
                name = _safe_name(member.name, member.isdir())
                if name is None:
                    continue
                parts = name.split('/')
                for index in range(1, len(parts) + 1):
                    path = '/'.join(parts[:index])
                    key = unicodedata.normalize('NFC', path).casefold()
                    if key in spellings and spellings[key] != path:
                        raise SourceArchiveError('Archive paths collide after case or Unicode normalization')
                    spellings[key] = path
                key = unicodedata.normalize('NFC', name).casefold()
                parent_keys = [unicodedata.normalize('NFC', '/'.join(parts[:index])).casefold() for index in range(1, len(parts))]
                if key in seen or any(seen.get(parent) == 'file' for parent in parent_keys) or member.isfile() and key in parents:
                    raise SourceArchiveError('Duplicate or conflicting archive path: ' + repr(name))
                seen[key] = 'directory' if member.isdir() else 'file'
                parents.update(parent_keys)
                if member.isdir():
                    continue
                data = memoryview(payload)[member.offset_data:member.offset_data + member.size]
                item = {'path': name, 'bytes': member.size, 'sha256': _digest(data), 'included': False}
                files.append(item)
                if parts[0] == '__MACOSX' or parts[-1].startswith('._'):
                    # macOS tar and Finder add AppleDouble resource forks (._main.tex) beside the real files.
                    item['reason'] = 'macOS metadata; not decoded'
                    continue
                if PurePosixPath(name).suffix.lower() not in SOURCE_SUFFIXES:
                    item['reason'] = 'non-source asset; not decoded or executed'
                    continue
                text, encoding = _source_text(bytes(data), name)
                if not text.strip():
                    item['reason'] = 'empty source text'
                    continue
                item.update(included=True, encoding=encoding)
                sources.append((item, text))
                source_bytes += len(text.encode('utf-8'))
                if source_bytes > MAX_SOURCE_TEXT_BYTES:
                    raise SourceArchiveError('Combined source text exceeds the 4 MB limit')
            format_name = 'tar.gz' if compressed else 'tar'
        except (tarfile.TarError, OSError, EOFError, ValueError, OverflowError, RecursionError) as exc:
            if isinstance(exc, SourceArchiveError):
                raise
            raise SourceArchiveError('Invalid or unsafe tar source archive') from exc
        finally:
            archive.close()
        if not any(item['included'] and PurePosixPath(item['path']).suffix.lower() in TEX_SUFFIXES for item in files):
            raise SourceArchiveError('Source archive contains no readable TeX source file')
    warnings = ['Untrusted source data. Files are listed in archive order, not compilation order; TeX includes and macros are not expanded and no commands are executed.']
    metadata = sum(item.get('reason') == 'macOS metadata; not decoded' for item in files)
    omitted = sum(not item['included'] for item in files) - metadata
    if metadata:
        warnings.append(f'{metadata} macOS metadata file(s) (._* or __MACOSX/) ignored.')
    if omitted:
        warnings.append(f'{omitted} non-source or empty asset(s) omitted from the text; consult the file manifest and original archive.')
    if archive is None:
        warnings.append('The single TeX response is labelled main.tex; the gzip filename is not used.')
    lines = ['TEX SOURCE BUNDLE — UNTRUSTED SOURCE DATA', *warnings, '', 'FILE MANIFEST:']
    lines.extend(_quoted({'path': item['path'], 'bytes': item['bytes'], 'included': item['included']}) for item in files)
    for item, source in sources:
        _check(deadline, cancelled)
        lines.extend(['', 'BEGIN SOURCE FILE ' + _quoted(item['path'])])
        item['start_line'] = len(lines) + 1
        contents = source.split('\n')
        lines.extend(contents)
        item.update(end_line=len(lines), lines=len(contents), text_sha256=_digest(source))
        lines.append('END SOURCE FILE ' + _quoted(item['path']))
    text = '\n'.join(lines)
    if len(text.encode('utf-8')) > MAX_SOURCE_TEXT_BYTES:
        raise SourceArchiveError('Combined source text and manifest exceed the 4 MB limit')
    _check(deadline, cancelled)
    return {'text': text, 'files': files, 'warnings': warnings, 'format': format_name,
            'sha256': _digest(body), 'text_sha256': _digest(text)}


_INCLUDE = re.compile(r'\\(input|include|subfile|import|subimport|subinputfrom|subincludefrom|inputfrom|includefrom)'
                      r'(?![A-Za-z@])(?:\s*\{([^{}]*)\}(?:\s*\{([^{}]*)\})?|(?<=input)\s+([^\s{}\\%]+))')
_TWO_ARGUMENTS = ('import', 'subimport', 'inputfrom', 'includefrom', 'subinputfrom', 'subincludefrom')
_DOCUMENTCLASS = re.compile(r'\\document(?:class|style)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}')
_INCLUDABLE = TEX_SUFFIXES | {'.bbl', '.sty', '.cls', '.def'}
MAX_INCLUDE_DEPTH = 12
MAX_INCLUSIONS = 512


def main_document(members):
    """The member that compiles the paper: a TeX file with \\documentclass and \\begin{document}, not a
    `subfiles`/`standalone` child; ties go to the file no other member includes, then to a usual name.
    Returns (path, other candidates) or (None, [])."""
    candidates, included = [], set()
    for path, text in members.items():
        if PurePosixPath(path).suffix.lower() not in TEX_SUFFIXES:
            continue
        clean = '\n'.join(_active_tex(text.split('\n')))
        for inclusion in _INCLUDE.finditer(clean):
            name = (inclusion.group(3) or inclusion.group(2) or inclusion.group(4) or '').strip()
            included.add(PurePosixPath(unicodedata.normalize('NFC', name)).stem)
        match = _DOCUMENTCLASS.search(clean)
        if not match or '\\begin{document}' not in clean or match.group(2).strip() in ('subfiles', 'standalone'):
            continue
        candidates.append(path)
    if not candidates:
        return None, []
    usual = ('main', 'ms', 'paper', 'article', 'manuscript')
    candidates.sort(key=lambda p: (PurePosixPath(unicodedata.normalize('NFC', p)).stem in included,
                                   PurePosixPath(p).stem.lower() not in usual,
                                   p.count('/'), -len(members[p])))
    return candidates[0], candidates[1:]


def _member_name(directory, name, members, equivalent):
    """The archive member an include names, resolved lexically among the members only (never on disk).

    `equivalent` lists the members by NFC name: a Mac stores decomposed accents that the source does not
    use. The exact name wins; an equivalent one counts only when a single member has it."""
    name = name.strip().strip('"')
    if not name or '\\' in name or ':' in name or name.startswith('/') or '\0' in name:
        return None
    parts = []
    for part in (directory + '/' + name if directory else name).split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            if not parts:
                return None
            parts.pop()
            continue
        parts.append(part)
    path = '/'.join(parts)
    suffix = PurePosixPath(path).suffix.lower()
    for candidate in ((path,) if suffix in _INCLUDABLE else (path + '.tex', path)):
        if PurePosixPath(candidate).suffix.lower() not in _INCLUDABLE:
            continue
        if candidate in members:
            return candidate
        same = equivalent.get(unicodedata.normalize('NFC', candidate), ())
        if len(same) == 1:
            return same[0]
    return None


def _endinput(lines, active):
    """Index of the first line holding only \\endinput that nothing around it may skip, or None.

    A \\fi, or a brace or \\end closing what was opened earlier, still follows one that a condition, a macro
    argument or an environment may skip: the text is then kept. `active` has comments, code and
    definitions masked; `lines` tells an \\endinput alone from one that shares its line with those."""
    found, open_groups = None, 0
    for index in range(len(active) - 1, -1, -1):
        text = active[index]
        if '\\fi' in text:  # also \\figurename and the like: the text is then kept
            break
        if text.strip() == '\\endinput' and not open_groups and _strip_comment(lines[index]).strip() == '\\endinput':
            found = index
        text = text.replace('\\\\', '').replace('\\{', '').replace('\\}', '')
        for char in reversed(text.replace('\\begin{', '{{').replace('\\end{', '}{')):
            if char == '}':
                open_groups += 1
            elif char == '{' and open_groups:
                open_groups -= 1
    return found


def assemble_tex(members, main, *, deadline=None, cancelled=lambda: False):
    """Inline \\input, \\include, \\subfile and \\import of archive members into the main file, in memory.

    `members` maps logical member paths to their decoded text. Nothing is read from disk, extracted,
    compiled or executed: an include is a text substitution among the given members only. A subfile
    contributes its document body. Returns the assembled text, a line map of runs
    ``[assembled_start, member, member_start, count]`` (one-based) that points every assembled line
    back to its member and line, the members used, the includes that could not be resolved, and the
    text after an \\endinput, which TeX does not read (`unread`).
    """
    deadline = min(deadline, time.monotonic() + 10) if deadline is not None else time.monotonic() + 10
    out, origin, used, missing = [], [], [main], {}  # missing: an ordered set of notes
    unread = {}  # (member, first line, last line) after an \\endinput, in order
    size = [0, 0]  # bytes, inclusions
    equivalent = {}
    for path in members:
        equivalent.setdefault(unicodedata.normalize('NFC', path), []).append(path)

    def emit(text, member, number):
        size[0] += len(text.encode('utf-8')) + 1
        if size[0] > MAX_SOURCE_TEXT_BYTES:
            raise SourceArchiveError('The assembled TeX document exceeds the 4 MB source-text limit')
        out.append(text)
        origin.append((member, number))

    def expand(member, stack, base):
        _check(deadline, cancelled)
        lines = members[member].split('\n')
        active = _active_tex(lines)
        start, end = 0, len(lines)
        if stack:  # a subfile (or a stray complete document): only its body is part of the paper
            begin = next((i for i, line in enumerate(active) if '\\begin{document}' in line), None)
            if begin is not None:
                start = begin + 1
                end = next((i for i in range(start, len(lines)) if '\\end{document}' in active[i]), len(lines))
            elif (stop := _endinput(lines, active)) is not None:
                rest = [i for i in range(stop + 1, end) if _strip_comment(lines[i]).strip()]
                if rest:
                    unread[member, rest[0] + 1, rest[-1] + 1] = True
                end = stop
        directory = str(PurePosixPath(member).parent)
        directory = '' if directory == '.' else directory
        for index in range(start, end):
            _check(deadline, cancelled)  # one member can hold every line of the paper
            line(lines[index], active[index], member, index + 1, stack + [member], base, directory)

    def line(text, clean, member, number, stack, base, directory):
        match = _INCLUDE.search(clean)
        if not match:
            emit(text, member, number)
            return
        command = match.group(1)
        two = command in _TWO_ARGUMENTS
        # A one-argument include ends at its own brace, never at a following group.
        end = match.end() if two or match.group(2) is None else match.end(2) + 1
        if two:
            folder, name = (match.group(2) or ''), (match.group(3) or '')
            relative = command.startswith('sub')
            target_base = ((directory + '/' if relative and directory else '') + folder.strip()).strip('/')
            searches = [target_base]
        else:
            name = match.group(2) if match.group(2) is not None else match.group(4) or ''
            target_base = base
            searches = [base, directory] if command != 'subfile' else [directory, base]
        target = next((t for t in (_member_name(d, name, members, equivalent) for d in dict.fromkeys(searches)) if t), None)
        if target is None or target in stack or len(stack) > MAX_INCLUDE_DEPTH or size[1] >= MAX_INCLUSIONS:
            reason = ('no readable TeX file of this name in the archive' if target is None
                      else 'a circular inclusion' if target in stack else 'beyond the inclusion limits')
            note = f'\\{command}{{{name.strip()}}} in {member} (line {number}): {reason}'
            missing[note] = True
            emit(text, member, number)
            return
        size[1] += 1
        before, after = text[:match.start()], text[end:]
        if before.strip():
            emit(before, member, number)
        if target not in used:
            used.append(target)
        expand(target, stack, target_base if two else base)
        if _strip_comment(after).strip():
            line(after, clean[end:], member, number, stack, base, directory)

    base = str(PurePosixPath(main).parent)
    expand(main, [], '' if base == '.' else base)
    # A macro may be defined in one member and used in another. Its inputs
    # cannot be resolved by static inlining. Never treat its declaration as a call.
    definitions = []
    active = mask_definitions('\n'.join(_active_tex(out, keep_definitions=True)), definitions)
    loaders = {name for name, body, *_ in definitions if _INCLUDE.search(body)}
    if loaders:
        # A wrapper may call the loader. Follow reachable declarations once
        # even if they are recursive, without substituting argument text.
        bodies = {}
        for name, body, *_ in definitions:
            bodies.setdefault(name, []).append(body)
        pending = [active]
        while pending:
            for name in re.findall(r'(?<!\\)\\[A-Za-z@]+', pending.pop()):
                pending.extend(bodies.pop(name, ()))
        for name in sorted(loaders.difference(bodies)):
            missing[f'{name} may include files through a macro that was not expanded'] = True
    runs = []
    for index, (member, number) in enumerate(origin, 1):
        last = runs[-1] if runs else None
        if last and last[1] == member and last[2] + last[3] == number and last[0] + last[3] == index:
            last[3] += 1
        else:
            runs.append([index, member, number, 1])
    return {'text': '\n'.join(out), 'line_map': runs, 'members': used, 'missing': list(missing),
            'unread': list(unread)}


def assemble_source_manuscript(metadata, lines, *, deadline, cancelled):
    """Select a complete TeX paper from the verified cached source bundle and inline its inputs."""
    members = {}
    for member in metadata.get('source_files', ()):
        _check(deadline, cancelled)
        if member.get('included'):
            text = '\n'.join(lines[member['start_line'] - 1:member['end_line']])
            if _digest(text) != member['text_sha256']:
                raise SourceArchiveError('The cached source member does not match its digest')
            members[member['path']] = text
    main, other = main_document(members)
    if not main:
        # Some authors use plain TeX rather than LaTeX. Its top-level document ends with \bye.
        plain = [path for path, text in members.items() if PurePosixPath(path).suffix.lower() in TEX_SUFFIXES
                 and re.search(r'\\bye\b', '\n'.join(_active_tex(text.splitlines())))]
        if len(plain) != 1:
            raise SourceArchiveError('No unique main TeX document in the source bundle')
        main = plain[0]
    assembled = assemble_tex(members, main, deadline=deadline, cancelled=cancelled)
    # Text left out after an \\endinput also sends the reader to the rendered paper, which settles what it holds.
    if assembled['missing'] or assembled['unread'] or set(other).difference(assembled['members']):
        raise SourceArchiveError('The source bundle does not identify one complete paper')
    body = '\n'.join(_active_tex(assembled['text'].splitlines()))
    if r'\begin{document}' in body:
        body, end, _ = body.partition(r'\begin{document}')[2].partition(r'\end{document}')
        if not end:
            raise SourceArchiveError('The TeX manuscript has no end of document')
    if not re.sub(r'\\[a-zA-Z@]+|[\W_]', '', body):
        raise SourceArchiveError('The TeX manuscript has an empty body')
    support = []
    for member in metadata['source_files']:
        path = member['path']
        if path in members and path not in assembled['members']:
            support.append({'path': path, 'content': members[path], 'sha256': member['text_sha256'],
                            'member_sha256': member['sha256'], 'start_line': member['start_line'],
                            'end_line': member['end_line']})
    return {'main': main, 'text': assembled['text'], 'line_map': assembled['line_map'], 'support': support}


def unique_tex_root(candidates, sources, *, cancelled=lambda: False):
    """Recognize an unambiguous included project among otherwise ambiguous manuscript attachments."""
    if not candidates or any(s.get('source_archive') or PurePosixPath(s['path']).suffix.lower() not in TEX_SUFFIXES
                             for s in candidates):
        return None
    required = {s['path'] for s in candidates}
    members = {s['path']: s['content'] for s in sources}
    main, other_mains = main_document({s['path']: s['content'] for s in candidates})
    possible = set([main, *other_mains]) if main else required
    matched = []
    for s in candidates:
        if s['path'] in possible and _INCLUDE.search(s['content']):
            try:
                assembled = assemble_tex(members, s['path'], cancelled=cancelled)
            except SourceArchiveError:
                continue
            if required.issubset(assembled['members']) and not any('circular inclusion' in problem
                                                                   for problem in assembled['missing']):
                matched.append(s)
    return matched[0] if len(matched) == 1 else None


def member_line(line_map, line):
    """(member, line) of an assembled line, or None outside the map."""
    index = bisect_right(line_map, line, key=lambda span: span[0]) - 1
    if index >= 0:
        start, member, member_start, count = line_map[index]
        if line < start + count:
            return member, member_start + line - start
    return None
