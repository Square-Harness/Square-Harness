# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""What a Revise worker declares on its last lines: read from its reply and listed under the account of the revision."""
import unittest

from mathagent import revisions


class NotNeeded(unittest.TestCase):
    def test_each_line_is_one_change_not_made(self):
        reply = ('Applied corrections 4 to 8.\n'
                 'NOT NEEDED: 1. `allows to conclude` -> `allows one to conclude`: the passage now reads "allows to deduce".\n'
                 '  NOT NEEDED: 3. `the datas` -> `the data`: the clause is no longer in the file.\n'
                 'NOT NEEDED:   \n')
        found = revisions.stated(reply)
        self.assertEqual(len(found['NOT NEEDED']), 2)
        self.assertTrue(found['NOT NEEDED'][0].startswith('1. `allows to conclude`'))
        self.assertIn('- 3. `the datas`', revisions.stated_text(found))

    def test_nothing_to_list(self):
        self.assertEqual(revisions.stated('Changed "teh" to "the".\nUNFINISHED: no content for the proof.'), {})
        self.assertEqual(revisions.stated_text({}), '')

    def test_the_instruction_names_the_line(self):
        self.assertIn('"NOT NEEDED: "', revisions.instructions('paper.tex', 10))


if __name__ == '__main__':
    unittest.main()
