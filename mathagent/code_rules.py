# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Language rules for scientific code, shown to the model the first time it reads or writes a file of that language.

The rules live in ``skills/code-languages/references/<language>.md`` (one file per language, short). The language is
decided by the file's extension only (``tools.source_suffix``), never by the words of a message. A file's text up to
its ``## Sources`` heading is what the model sees; the sources section is for the maintainers (every rule cites where
it comes from, or says that it has no existing source).

The rules are appended to the result of ``read_file``, ``write_file`` and ``replace_text``, once per language and per
workspace (one task), as OpenCode and OpenHands attach instructions to a tool result. ``Workspace.execute`` runs the
tool on the tool result budget (``Workspace.result_chars``, a share of the model's context) minus the size of the
rules, so that a long excerpt still leaves them room; rules longer than half that budget are not shown.
"""
from functools import lru_cache
from importlib.resources import files

SKILL = 'code-languages'
# extension (as returned by tools.source_suffix) -> rules file name, for the languages that have one
LANGUAGES = {
    '.jl': 'julia',
    '.c': 'c-cpp', '.h': 'c-cpp', '.cpp': 'c-cpp', '.cc': 'c-cpp', '.cxx': 'c-cpp',
    '.hpp': 'c-cpp', '.hh': 'c-cpp', '.hxx': 'c-cpp',
    '.edp': 'freefem', '.idp': 'freefem',
    '.r': 'r',
}
TITLES = {'julia': 'Julia', 'c-cpp': 'C and C++', 'freefem': 'FreeFEM', 'r': 'R'}
TOOLS = ('read_file', 'write_file', 'replace_text')


@lru_cache(maxsize=None)
def rules(language):
    """The model-facing text of one language's rules ('' when the language has no rules file yet)."""
    path = files('mathagent').joinpath('skills', SKILL, 'references', language + '.md')
    try:
        text = path.read_text(encoding='utf-8')
    except (FileNotFoundError, NotADirectoryError):
        return ''
    return text.split('\n## Sources', 1)[0].strip()


def pending(suffix, shown, room):
    """(language, block) to append for a file with this suffix, or (None, ''). `shown` holds the languages already
    given in this workspace; `room` is the most characters the block may take. The caller adds the language to
    `shown` once the tool has succeeded."""
    language = LANGUAGES.get(suffix)
    if language is None or language in shown:
        return None, ''
    text = rules(language)
    if not text:
        return None, ''
    block = (f'\n\n[Rules for {TITLES[language]} code, shown once in this task: apply them when you read, review '
             f'or write {TITLES[language]} files]\n{text}')
    return (language, block) if len(block) <= room else (None, '')
