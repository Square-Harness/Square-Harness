# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What the text of the human's request says about sources: web links and quoted material. A file name typed
in the request selects nothing here: the files of a message are the ones the user attached, and the planners
find a file the user names in the folder listing (tools.workspace_overview)."""
import re

from .literature import question_urls


_WEB_LINK = re.compile(r'\[[^\[\]\n]*\]\(\s*<?https?://\S+|<?https?://[^\s<>"`\]]+>?', re.I)


def without_web_links(text):
    """A URL and its Markdown label, such as [paper.pdf](...), never name a workspace file."""
    return _WEB_LINK.sub(' ', text)


def instruction_prose(query, *, keep_quoted_urls=False, mask_literals=False):
    """Hide quoted material. A length-preserving mask keeps offsets into the original request."""
    def omit(match):
        return ' ' * len(match[0]) if mask_literals else ' '

    def quoted(match):
        content = match.group()[1:-1].strip()
        return content if keep_quoted_urls and re.fullmatch(r'https?://[^\s<>]+', content, re.I) else omit(match)

    if mask_literals:
        # Keep offsets even across line breaks. An unterminated fence still encloses its contents.
        value = re.sub(r'```[\s\S]*?(?:```|\Z)|~~~[\s\S]*?(?:~~~|\Z)', omit, query)
        value = re.sub(r'(?m)^[^\S\n]*>.*$', omit, value)
        value = re.sub(r'"[^"]*"|“[^”]*”|«[^»]*»|`[^`]*`|(?<!\w)‘[^’]*’(?!\w)', omit, value)
        return re.sub(r"(?<!\w)'[^']*'(?!\w)", omit, value)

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
