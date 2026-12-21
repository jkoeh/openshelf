import io
import unittest
from unittest.mock import patch

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from openshelf.pipeline import pdf_layout as layout


def _pdf(*texts, encrypted=False):
    writer = PdfWriter()
    for text in texts:
        page = writer.add_blank_page(width=612, height=792)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font}),
        })
        if text:
            stream = DecodedStreamObject()
            stream.set_data(f"BT /F1 12 Tf 72 712 Td ({text}) Tj ET".encode())
            page[NameObject("/Contents")] = stream
    if encrypted:
        writer.encrypt("fixture-password")
    result = io.BytesIO()
    writer.write(result)
    return result.getvalue()


def _line(page, text, x, y, size=12, width=150):
    return layout._Block(page, text, layout._Box(x, y, x + width, y + size), size)


class PdfLayoutTests(unittest.TestCase):
    def test_pypdf_only_uses_source_headings_and_stable_ids(self):
        data = _pdf("Chapter 1", "Chapter 1 explains the earlier results.", "The final page is ordinary prose.")
        with patch.object(layout, "_plumber_pages", side_effect=ImportError), patch.object(layout, "_model_path", return_value=None):
            first = layout.analyze_pdf(data, "en")
            self.assertEqual(first, layout.analyze_pdf(data, "en"))

        self.assertEqual((first["engine"], first["pages"]), ("pypdf", 3))
        self.assertEqual([block["role"] for block in first["blocks"]], ["chapter", "paragraph", "paragraph"])
        self.assertEqual([block["page"] for block in first["blocks"]], [1, 2, 3])
        self.assertEqual(first["blocks"][1]["text"], "Chapter 1 explains the earlier results.")
        self.assertTrue(all(block["id"].isascii() for block in first["blocks"]))

    def test_rejects_encrypted_blank_and_non_pdf(self):
        samples = [(_pdf("Text", encrypted=True), "encrypted"), (_pdf(""), "no extractable text"), (b"not a PDF", "not a PDF")]
        with patch.object(layout, "_plumber_pages", side_effect=ImportError), patch.object(layout, "_model_path", return_value=None):
            for data, error in samples:
                with self.subTest(error=error), self.assertRaisesRegex(layout.InvalidPdfLayout, error):
                    layout.analyze_pdf(data, "en")

    def test_geometry_distinguishes_page_numbers_from_chapters_and_joins_chinese(self):
        blocks = [
            [_line(1, "潮汐手记", 285, 26, 9, 42), _line(1, "I", 302, 105, 26, 7),
             _line(1, "她提着蓝色提灯走到潮门边，", 65, 685), _line(1, "1", 302, 746, 9, 7)],
            [_line(2, "潮汐手记", 285, 26, 9, 42), _line(2, "照亮了河堤下的水面。", 65, 85),
             _line(2, "（一）检查木门", 65, 130), _line(2, "（二）记录水位", 65, 146),
             _line(2, "2", 302, 746, 9, 7)],
        ]
        pages = {page: layout._Page(612, 792, lines, 12, 65) for page, lines in enumerate(blocks, 1)}
        blocks = layout._join_pages(layout._fallback_blocks(pages, "zh"), pages, "zh")
        self.assertEqual([(b.page, b.text) for b in blocks if b.role == "artifact"], [(1, "潮汐手记"), (1, "1"), (2, "潮汐手记"), (2, "2")])
        self.assertEqual([(b.page, b.text) for b in blocks if b.role == "chapter"], [(1, "I")])
        self.assertEqual([(b.page, b.text) for b in blocks if b.role == "paragraph"], [(1, "她提着蓝色提灯走到潮门边，照亮了河堤下的水面。")])
        self.assertEqual([b.text for b in blocks if b.role == "list"], ["（一）检查木门", "（二）记录水位"])

    def test_two_columns_read_left_first_and_keep_full_width_title(self):
        blocks = [_line(1, "Harbor Title", 49, 96, 21, 446)]
        for y, left, right in ((156, "A first column sentence begins.", "A second column sentence starts."),
                               (178, "The left column concludes.", "The right column concludes.")):
            blocks.extend((_line(1, left, 52, y, width=211), _line(1, right, 334, y, width=211)))
        pages = {1: layout._Page(612, 792, blocks, 12, 52)}
        ordered = layout._fallback_blocks(pages, "en")
        self.assertEqual([b.role for b in ordered], ["heading", "paragraph", "paragraph"])
        self.assertEqual([b.text for b in ordered], [
            "Harbor Title", "A first column sentence begins. The left column concludes.",
            "A second column sentence starts. The right column concludes.",
        ])

    def test_only_ambiguous_top_level_docling_headings_need_review(self):
        page = layout._Page(612, 792, body_size=12, body_left=65)
        for role, title, expected in (
            ("heading", "First Light", ("heading", True)),
            ("heading", "Chapter 1", ("chapter", False)),
            ("heading", "第一章", ("chapter", False)),
            ("subheading", "Tide Gate", ("subheading", False)),
        ):
            with self.subTest(title=title):
                block = _line(1, title, 65, 105, 23)
                block.role = role
                layout._classify(block, page, native_lines=False)
                self.assertEqual((block.role, block.uncertain), expected)

    def test_font_and_highlight_ranges_cover_source_phrase(self):
        glyphs = []
        for index, char in enumerate("A blue lantern at dusk"):
            font = "Times-BoldItalic" if 2 <= index < 14 else "Times-Roman"
            glyphs.append({"text": char, "x0": index * 6, "x1": index * 6 + 6,
                           "top": 10, "bottom": 22, "size": 12, "fontname": font})
        box = layout._Box(12, 9, 84, 23)
        line = layout._plumber_line(1, glyphs, [box])
        self.assertEqual({(span.style, line.text[span.start:span.end]) for span in line.spans},
                         {("strong", "blue lantern"), ("em", "blue lantern"), ("mark", "blue lantern")})


if __name__ == "__main__":
    unittest.main()
