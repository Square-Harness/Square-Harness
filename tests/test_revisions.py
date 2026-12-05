# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import uuid

from mathagent import revisions

CHAT = str(uuid.uuid4())


class RevisionCopiesTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop('SQUARE_KEEP_INTERMEDIATE', None)

    def keep(self, before, after, kind='revise', created='2026-12-05T10:00:00+00:00', **fields):
        record = {'id': revisions.new_id(), 'kind': kind, 'chat_id': CHAT, 'path': 'notes.md', 'format': 'md',
                  'created': created, 'request': 'Shorten the introduction', 'reverted': None,
                  'before_sha': revisions.sha256(before.encode()), 'after_sha': revisions.sha256(after.encode()), **fields}
        return revisions.save_version(self.root, CHAT, record, after=after.encode(),
                                      before=before.encode() if kind == 'revise' else None)

    def test_next_revise_worker_sees_the_last_change_and_the_edits_since(self):
        before, after = 'Title\nA long introduction.\nBody\n', 'Title\nIntro.\nBody\n'
        self.assertEqual(revisions.changes_since(self.root, CHAT, 'notes.md', after), '')
        self.keep(before, after)
        unchanged = revisions.changes_since(self.root, CHAT, 'notes.md', after)
        self.assertIn('it has not changed since', unchanged)
        # The version before the change is what an undo goes back to.
        self.assertIn('THE LAST CHANGE THIS CONVERSATION MADE', unchanged)
        self.assertIn('-A long introduction.', unchanged)
        self.assertIn('+Intro.', unchanged)
        edited = revisions.changes_since(self.root, CHAT, 'notes.md', after + 'A line of mine\n')
        self.assertIn('CHANGES SINCE THIS CONVERSATION LAST MODIFIED THIS FILE', edited)
        self.assertIn('+A line of mine', edited)
        self.assertIn('-A long introduction.', edited)

    def test_created_document_has_no_change_to_undo(self):
        self.keep('', 'Title\nBody\n', kind='create')
        shown = revisions.changes_since(self.root, CHAT, 'notes.md', 'Title\nBody\n')
        self.assertIn('This conversation created this file', shown)
        self.assertNotIn('THE LAST CHANGE', shown)

    def test_conversation_keeps_one_pair_per_file(self):
        first = self.keep('a\n', 'b\n')
        other = self.keep('x\n', 'y\n', path='other.md')
        second = self.keep('b\n', 'c\n', created='2026-12-05T11:00:00+00:00')
        revisions.prune(self.root, CHAT, second['id'])
        self.assertEqual({record['id'] for record in revisions.records(self.root, CHAT)}, {other['id'], second['id']})
        self.assertIsNone(revisions.blob(self.root, CHAT, first['id'], 'before'))

    def test_debugging_switch_keeps_every_pair(self):
        first = self.keep('a\n', 'b\n')
        second = self.keep('b\n', 'c\n', created='2026-12-05T11:00:00+00:00')
        os.environ['SQUARE_KEEP_INTERMEDIATE'] = '1'
        revisions.prune(self.root, CHAT, second['id'])
        self.assertEqual(len(revisions.records(self.root, CHAT)), 2)
        self.assertEqual(revisions.blob(self.root, CHAT, first['id'], 'before'), b'a\n')

    def test_merge_keeps_edits_elsewhere_and_drops_those_on_revised_lines(self):
        base = 'one\ntwo\nthree\nfour\nfive\n'
        ours = 'one\nTWO\nthree\nfour\nfive\n'
        self.assertEqual(revisions.merge(base, ours, base), (ours, []))
        self.assertEqual(revisions.merge(base, base, ours), (ours, []))
        self.assertEqual(revisions.merge(base, ours, ours), (ours, []))
        elsewhere = 'one\ntwo\nthree\nfour\nfive\nsix\n'
        self.assertEqual(revisions.merge(base, ours, elsewhere), ('one\nTWO\nthree\nfour\nfive\nsix\n', []))
        clash = 'one\ntwo of mine\nthree\nfour\nFIVE\n'
        self.assertEqual(revisions.merge(base, ours, clash), ('one\nTWO\nthree\nfour\nFIVE\n', [(2, 2)]))
        # Both add lines at the same place: the revision's first, theirs below.
        self.assertEqual(revisions.merge('one\ntwo\n', 'one\nours\ntwo\n', 'one\ntheirs\ntwo\n'),
                         ('one\nours\ntheirs\ntwo\n', []))


if __name__ == '__main__':
    unittest.main()
