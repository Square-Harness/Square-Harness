# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Revise on a code file the routing step called supporting material (bug 40): the code is what changes, the text
it follows supports it, so the correction is accepted; a file the routing step excluded, and a supporting file that
is not code, are still refused (Orchestrator._revision_target)."""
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
        (self.root / 'schema.tex').write_text('\\documentclass{article}\\begin{document}x\\end{document}\n',
                                              encoding='utf-8')
        (self.root / 'notes.md').write_text('# notes\n', encoding='utf-8')

    def target(self, name, roles):
        orchestrator = object.__new__(Orchestrator)
        orchestrator.agent = types.SimpleNamespace(workspace=Workspace(self.root))
        orchestrator.state = {
            'query': "J'ai codé dans reaction.py le schéma de schema.tex. Corrige le fichier.",
            'files': ['reaction.py', 'schema.tex', 'notes.md'], 'workspace_paths': [],
            'proof_routing': {'tasks': [], 'later': [],
                              'source_roles': [{'source': source, 'role': role} for source, role in roles]}}
        return orchestrator._revision_target({'target': name})

    def test_code_file_called_supporting_is_revised(self):
        self.target('reaction.py', [('reaction.py', 'supporting'), ('schema.tex', 'primary')])

    def test_code_file_called_primary_is_revised(self):
        self.target('reaction.py', [('reaction.py', 'primary'), ('schema.tex', 'supporting')])

    def test_excluded_code_file_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'excluded or is supporting'):
            self.target('reaction.py', [('reaction.py', 'excluded'), ('schema.tex', 'primary')])

    def test_supporting_text_file_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'excluded or is supporting'):
            self.target('notes.md', [('notes.md', 'supporting'), ('reaction.py', 'primary')])


if __name__ == '__main__':
    unittest.main()
