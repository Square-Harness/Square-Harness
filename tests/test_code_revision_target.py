# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""A file supplied for comparison remains read-only, including when both files are code."""
import shutil
import tempfile
import types
import unittest
from pathlib import Path

from mathagent.orchestrator import Orchestrator
from mathagent.tools import Workspace


class CodeRevisionTargetTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        (self.root / 'reaction.py').write_text('x = 1\n', encoding='utf-8')
        (self.root / 'reference.py').write_text('x = 2\n', encoding='utf-8')
        (self.root / 'notes.md').write_text('# notes\n', encoding='utf-8')

    def target(self, name, roles):
        orchestrator = object.__new__(Orchestrator)
        orchestrator.agent = types.SimpleNamespace(workspace=Workspace(self.root))
        orchestrator.state = {
            'query': 'Fix reaction.py only. Use reference.py for comparison.',
            'files': ['reaction.py', 'reference.py', 'notes.md'], 'workspace_paths': [],
            'proof_routing': {'tasks': [], 'later': [],
                              'source_roles': [{'source': source, 'role': role} for source, role in roles]}}
        return orchestrator._revision_target({'target': name})

    def test_supporting_code_file_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'excluded or is supporting'):
            self.target('reference.py', [('reference.py', 'supporting'), ('reaction.py', 'primary')])

    def test_code_file_called_primary_is_revised(self):
        self.target('reaction.py', [('reaction.py', 'primary'), ('reference.py', 'supporting')])

    def test_excluded_code_file_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'excluded or is supporting'):
            self.target('reaction.py', [('reaction.py', 'excluded'), ('reference.py', 'primary')])

    def test_supporting_text_file_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'excluded or is supporting'):
            self.target('notes.md', [('notes.md', 'supporting'), ('reaction.py', 'primary')])


if __name__ == '__main__':
    unittest.main()
