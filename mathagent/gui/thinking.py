# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The DS4 thinking level chosen in the interface, shared by every folder under one GUI root.

It replaces only the client's default reasoning effort. Calls that the harness
runs without thinking, or with an explicit effort, keep their own setting, and
saved work resumes with the effort it recorded.
"""
import json
import os
from pathlib import Path

from ..ledger import _atomic_write, _directory, _read

LEVELS = ('low', 'high', 'max')
_FILE = 'thinking.json'


def default():
    """The server's default before anyone picks a level (the provider client's own default)."""
    return os.environ.get('SH_DEEPINFRA_REASONING_EFFORT', 'high')


def load(root):
    path = Path(root) / '.mathagent' / _FILE
    if path.exists() or path.is_symlink():
        _directory(path.parent)
        try:
            value = json.loads(_read(path, limit=4096)).get('level')
        except (ValueError, AttributeError):
            value = None
        if value in LEVELS:
            return value
    return default()


def save(root, level):
    if level not in LEVELS:
        raise ValueError('Thinking must be low, high or max')
    base = Path(root) / '.mathagent'
    _directory(base, create=True)
    _atomic_write(base / _FILE, json.dumps({'level': level}).encode())
    return level
