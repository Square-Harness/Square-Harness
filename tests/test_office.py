# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from mathagent.gui import store
from mathagent.gui.uploads import PendingUploads
from mathagent.tools import Workspace


class OfficeFilesTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    def test_office_upload_remains_private_until_admitted(self):
        source = BytesIO()
        with ZipFile(source, 'w') as package:
            package.writestr('[Content_Types].xml', '<Types><Override PartName="/word/document.xml" '
                             'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                             '</Types>')
            package.writestr('word/document.xml', '<document/>')
        uploads = PendingUploads()
        self.addCleanup(uploads.close)
        with self.assertRaises(ValueError):
            uploads.stage(self.root, '', 'not-a-workbook.xlsx', source.getvalue())
        attachment = uploads.stage(self.root, '', 'letter.docx', source.getvalue())
        path, key = attachment['path'], attachment['upload_id']
        self.assertEqual(store.list_files(self.root), [])
        with self.assertRaisesRegex(ValueError, 'turn refused'):
            with uploads.publish(self.root, [path], [key], lambda *_: None):
                raise ValueError('turn refused')
        self.assertEqual(store.list_files(self.root), [])
        self.assertEqual(uploads.preview(key, self.root)[1], store.OFFICE_MIME['.docx'])
        with uploads.publish(self.root, [path], [key], lambda *_: None):
            pass
        self.assertEqual(store.list_files(self.root)[0]['kind'], 'docx')
        workspace = Workspace(self.root)
        with self.assertRaises(ValueError):
            workspace.office_path(path)
        workspace.pin_files([path], selected_only=True)
        self.assertEqual(workspace.office_path(path), self.root / path)
        self.assertIn('no matches', workspace.search_text('document'))
