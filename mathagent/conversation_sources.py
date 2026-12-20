# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Resolve source references from the human's current request and attachments."""
import re

from .literature import question_urls


_NAMED = re.compile(r'(?<![\w./-])([\w-][\w.-]*(?:/[\w.-]+)*\.(?:tar\.gz|tgz|tar|gz|pdf|tex|md|txt|sty|cls|bib|py|json|ya?ml|toml|csv|png|jpe?g|webp))(?![\w-]|\.\w)', re.I)
_DOCUMENTS = ('.pdf', '.tex', '.md', '.txt', '.tar.gz', '.tgz', '.tar', '.gz')
_TEMPLATES = ('.bib', '.sty', '.cls')
_IMAGES = ('.png', '.jpg', '.jpeg', '.webp')
_WEB_LINK = re.compile(r'\[[^\[\]\n]*\]\(\s*<?https?://\S+|<?https?://[^\s<>"`\]]+>?', re.I)


def without_web_links(text):
    """A URL and its Markdown label, such as [paper.pdf](...), never name a workspace file."""
    return _WEB_LINK.sub(' ', text)


def instruction_prose(query, *, keep_quoted_urls=False, mask_literals=False, quoted_object=None):
    """Hide quoted material. A length-preserving mask keeps offsets into the original request."""
    def omit(match):
        return ' ' * len(match[0]) if mask_literals else ' '

    def quoted(match):
        content = match.group()[1:-1].strip()
        if ((keep_quoted_urls and re.fullmatch(r'https?://[^\s<>]+', content, re.I))
                or (quoted_object and quoted_object(content, match.start(), match.end()))):
            return ' ' + match[0][1:-1] + ' '
        return omit(match)

    if mask_literals:
        # Keep offsets even across line breaks. An unterminated fence still encloses its contents.
        value = re.sub(r'```[\s\S]*?(?:```|\Z)|~~~[\s\S]*?(?:~~~|\Z)', omit, query)
        value = re.sub(r'(?m)^[^\S\n]*>.*$', omit, value)
        value = re.sub(r'"[^"]*"|“[^”]*”|«[^»]*»|`[^`]*`|(?<!\w)‘[^’]*’(?!\w)', quoted, value)
        return re.sub(r"(?<!\w)'[^']*'(?!\w)", quoted, value)

    value = re.sub(r'```[\s\S]*?```|~~~[\s\S]*?~~~', omit, query)
    value = re.sub(r'(?m)^\s*>.*$', omit, value)
    value = re.sub(r'"[^"\n]*"|“[^”\n]*”|«[^»]*»|`[^`\n]*`', quoted, value)
    return re.sub(r"(?<!\w)'[^'\n]*\s[^'\n]*'(?!\w)", omit, value)


def review_paper_urls(query):
    """Literal URL candidates only. The plan distinguishes primary from supporting sources."""
    return question_urls(instruction_prose(query, keep_quoted_urls=True)) if '://' in query else []


def _instruction(query):
    text = re.sub(r'```.*?```|~~~.*?~~~|\\(?:input|include|includegraphics|addbibresource)\{[^}]*\}',
                  ' ', query, flags=re.S)
    return re.sub(r'(?m)^\s*>.*$', ' ', text)


def _named_sources(query, attachments, suffixes):
    query = without_web_links(query)
    # A quoted filename can designate a source, an example sentence containing one cannot.
    def literal(match):
        value = match[0][1:-1]
        return match[0] if value in attachments or _NAMED.fullmatch(value) else ' '
    query = re.sub(r'"[^"\n]*"|“[^”\n]*”|«[^»\n]*»', literal, query)
    # A dropped file may contain spaces. Prefer the whole recorded name over
    # the last word of that name, including when the user uses inline code.
    inline = list(re.finditer(r'`([^`\n]*)`', query))
    plain = re.sub(r'`[^`\n]*`', lambda m: ' ' * len(m[0]), query)
    explicit = [(m.start(), m.end(), m[1]) for m in inline if m[1] in attachments or _NAMED.fullmatch(m[1].replace(' ', '-'))]
    for name in attachments:
        if name not in plain:
            continue
        matches = re.finditer(r'(?<![\w./-])' + re.escape(name) + r'(?![\w/-]|\.\w)', plain)
        explicit.extend((match.start(), match.end(), name) for match in matches)
    explicit = sorted(explicit, key=lambda value: (value[0], -value[1]))
    full_names = []
    for start, end, name in explicit:
        if not full_names or start >= full_names[-1][1]:
            full_names.append((start, end, name))
    matches = [(m.start(), m.end(), m[0]) for m in _NAMED.finditer(plain)
               if not any(start < m.end() and m.start() < end for start, end, _ in full_names)]
    return list(dict.fromkeys(name for _, _, name in sorted(full_names + matches)
                              if name in attachments or name.lower().endswith(suffixes)))


def check_upload_mentions(query, selected, renamed):
    """A name collision must not silently add an older manuscript alongside the attached copy."""
    if not renamed:
        return
    paths = {path for pair in renamed for path in pair}
    known = paths | {path.rsplit('/', 1)[-1] for path in paths}
    mentions = _named_sources(_instruction(query), known, ())
    for original, new in renamed:
        if original in selected:
            continue
        basename = original.rsplit('/', 1)[-1]
        for mention in (original, basename):
            if mention in mentions:
                replacement = new if mention == original else new.rsplit('/', 1)[-1]
                raise ValueError(f'The attached copy of "{basename}" is named "{new}". '
                                 f'If you mean the attachment, change "{mention}" in your message to "{replacement}". '
                                 f'To include the existing "{original}" as well, select it in Attach files.')


def conversation_sources(query, supplied, transcript, *, mode=None, inherit=True,
                         suffixes=_DOCUMENTS + _TEMPLATES + _IMAGES, known_names=()):
    """Bind explicit attachments and literal paths. The planner resolves references to earlier material."""
    if supplied:
        return list(supplied)
    attached = dict.fromkeys(known_names)
    for item in transcript:
        if item.get('role') == 'user' and not item.get('discarded'):
            attached.update(dict.fromkeys(item.get('attached_files', item.get('files', ()))))
    return _named_sources(_instruction(query), attached, suffixes)
