# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

from importlib.util import find_spec
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from mathagent.gui import store
from mathagent.gui.office import OfficeTurn, download, outputs
from mathagent.gui.uploads import PendingUploads
from mathagent.office import create_file
from mathagent.tools import Workspace


class OfficeFilesTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    @unittest.skipUnless(find_spec('docx'), 'install the [office] extra to run Word tests')
    def test_fill_word_placeholder_split_across_styled_runs(self):
        from docx import Document

        template, output = self.root / 'template.docx', self.root / 'letter.docx'
        document = Document()
        paragraph = document.add_paragraph('Attendee: ')
        paragraph.add_run('{{travel').bold = True
        paragraph.add_run('ler}}')
        paragraph.add_run(' will attend.').italic = True
        document.save(template)
        original = template.read_bytes()

        create_file(output, template=template, data={'fields': {'traveller': 'Camille Évrard'}})
        revised = Document(output).paragraphs[0]
        self.assertEqual(revised.text, 'Attendee: Camille Évrard will attend.')
        self.assertTrue(revised.runs[1].bold)
        self.assertTrue(revised.runs[-1].italic)
        self.assertEqual(template.read_bytes(), original)
        self.assertEqual(store.view_file(self.root, output.name)['office']['paragraphs'], [revised.text])

    @unittest.skipUnless(find_spec('openpyxl') and find_spec('xlsxwriter'),
                         'install the [office] extra to run Excel tests')
    def test_workbook_stores_checked_total_and_literal_formula_like_text(self):
        from openpyxl import load_workbook

        output = self.root / 'expenses.xlsx'
        create_file(output, data={'sheet': 'Expenses', 'headers': ['Label', 'Amount'],
                                  'rows': [['=1+1', 2.50], ['Train', 3.25]], 'sum_columns': ['Amount']})
        for data_only, expected in ((False, '=SUM(B2:B3)'), (True, 5.75)):
            book = load_workbook(output, read_only=True, data_only=data_only)
            self.addCleanup(book.close)
            sheet = book['Expenses']
            self.assertEqual((sheet['A2'].value, sheet['A2'].data_type), ('=1+1', 's'))
            self.assertEqual(sheet['B4'].value, expected)
        preview = store.view_file(self.root, output.name, sheet='Expenses', offset=1)['office']
        self.assertEqual(preview['sheets'][0]['start_row'], 2)
        self.assertEqual(preview['formulas'], [{'cell': 'B4', 'formula': '=SUM(B2:B3)', 'cached_value': 5.75}])
        duplicate = self.root / 'double-total.xlsx'
        with self.assertRaisesRegex(ValueError, 'only data rows'):
            create_file(duplicate, data={'headers': ['Label', 'Amount'], 'sum_columns': ['Amount'],
                                         'rows': [['Train', 3.25], ['Total', 3.25]]})
        self.assertFalse(duplicate.exists())

    @unittest.skipUnless(find_spec('pypdf'), 'install the [office] extra to run PDF tests')
    def test_fill_pdf_preserves_pages_and_saves_text_value(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject, TextStringObject

        template, output = self.root / 'template.pdf', self.root / 'form.pdf'
        writer = PdfWriter()
        page = writer.add_blank_page(width=595, height=842)
        writer.add_annotation(page, {
            '/Type': NameObject('/Annot'), '/Subtype': NameObject('/Widget'), '/FT': NameObject('/Tx'),
            '/T': TextStringObject('Traveller'), '/V': TextStringObject(''),
            '/Rect': ArrayObject([NumberObject(n) for n in (24, 700, 400, 725)]),
            '/DA': TextStringObject('/Helv 12 Tf 0 g'),
        })
        writer.root_object[NameObject('/AcroForm')] = DictionaryObject({NameObject('/Fields'): page.annotations})
        writer.write(template)
        original = template.read_bytes()

        create_file(output, template=template, data={'fields': {'Traveller': 'Camille Évrard'}})
        with output.open('rb') as stream:
            reader = PdfReader(stream)
            self.assertEqual(len(reader.pages), 1)
            self.assertEqual(reader.get_fields()['Traveller']['/V'], 'Camille Évrard')
        self.assertEqual(template.read_bytes(), original)

    @unittest.skipUnless(find_spec('openpyxl') and find_spec('xlsxwriter'),
                         'install the [office] extra to run Excel tests')
    def test_revision_changes_only_requested_cells_and_preserves_prior_download(self):
        from openpyxl import load_workbook

        chat = store.create_chat(self.root, 'free', False, 'test-model')['id']
        workspace = Workspace(self.root)
        first = OfficeTurn(workspace, chat, 0, 'Could you send me the Excel workbook?', [], lambda: False)
        arguments = {'name': 'expenses.xlsx', 'headers': ['Item', 'EUR'], 'sum_columns': ['EUR'],
                     'rows': [['Train', 20], ['Hotel', 100]]}
        original = first.execute('create_office', arguments, 'first')
        self.assertEqual(first.execute('create_office', arguments, 'first')['id'], original['id'])
        _, before, _ = download(self.root, chat, original['id'])

        followup = OfficeTurn(workspace, chat, 2, 'In that workbook, change Hotel to 125 EUR.', [], lambda: False)
        revised = followup.execute('create_office', {'name': 'expenses.xlsx', 'previous_id': original['id'],
                                                   'changes': [{'cell': 'B3', 'value': 125}]}, 'second')
        _, updated, _ = download(self.root, chat, revised['id'])
        book = load_workbook(BytesIO(updated), read_only=True, data_only=True)
        self.addCleanup(book.close)
        self.assertEqual(list(book.active.values), [('Item', 'EUR'), ('Train', 20), ('Hotel', 125), ('Total', 145)])
        self.assertEqual(download(self.root, chat, original['id'])[1], before)
        self.assertEqual([item['id'] for item in outputs(self.root, chat)], [original['id'], revised['id']])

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
