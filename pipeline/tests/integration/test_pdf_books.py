"""Exercise real native-text PDFs through the offline document pipeline."""

import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


@unittest.skipUnless(os.environ.get("RUN_PDF_INTEGRATION") == "1", "RUN_PDF_INTEGRATION=1 required")
class PdfBooksIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from pipeline.tests.fixtures.pdf_books.generate import generate

        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.root = Path(folder.name)
        cls.paths = generate(cls.root)

    def test_english_book(self):
        from pipeline.tests.fixtures.pdf_books import generate as fixture

        self._verify_book(
            "en", ("Chapter 1", "Chapter 2"), fixture.EN_HEADER,
            fixture.EN_SUBHEADING, " ".join(fixture.EN_PAGE_JOIN), fixture.EN_TABLE,
            {"strong": fixture.EN_EMPHASIS, "em": fixture.EN_ITALICS},
        )

    def test_chinese_book(self):
        import pdfplumber

        from pipeline.tests.fixtures.pdf_books import generate as fixture

        with pdfplumber.open(self.paths["zh"]) as pdf:
            has_bold = any("bold" in char["fontname"].casefold() for char in pdf.pages[0].chars)
        self._verify_book(
            "zh", ("第一章", "第二章"), fixture.ZH_HEADER,
            fixture.ZH_SUBHEADING, "".join(fixture.ZH_PAGE_JOIN), fixture.ZH_TABLE,
            {"strong": fixture.ZH_EMPHASIS} if has_bold else {},
        )

    def _verify_book(self, language, chapters, header, subheading, joined, table, style_phrases):
        from bs4 import BeautifulSoup
        from ebooklib import epub

        from openshelf.pipeline.epub_parser import parse_epub
        from openshelf.pipeline.owner_documents import create_epub, validate_owner_epub
        from openshelf.pipeline.pdf_layout import analyze_pdf
        from openshelf.pipeline.pdf_qwen import review_pdf

        data = self.paths[language].read_bytes()
        document = analyze_pdf(data, language)
        self.assertEqual(document["engine"], "docling")
        self.assertEqual(document["pages"], 3)
        blocks = document["blocks"]
        self.assertEqual(
            [(block["page"], block["text"]) for block in blocks if block["role"] == "chapter"],
            [(1, chapters[0]), (3, chapters[1])],
        )
        self.assertEqual([block["text"] for block in blocks if block["role"] == "subheading"], [subheading])
        self.assertEqual(len({block["id"] for block in blocks}), len(blocks))
        artifacts = {block["text"] for block in blocks if block["role"] == "artifact"}
        self.assertLessEqual({header, "1", "2", "3"}, artifacts)
        content = [block for block in blocks if block["role"] != "artifact"]
        self.assertTrue(artifacts.isdisjoint(block["text"] for block in content))
        joined_blocks = [block for block in content if joined in block["text"]]
        self.assertEqual([(b["page"], b["role"]) for b in joined_blocks], [(1, "paragraph")])
        tables = [block for block in content if block["role"] == "table"]
        self.assertEqual(len(tables), 1)
        columns = tuple(tables[0]["columns"])
        body = tuple(map(tuple, tables[0]["rows"]))
        self.assertEqual(((columns,) if any(columns) else ()) + body, table)
        for style, phrase in style_phrases.items():
            glyph_spans = [
                block["text"][span["start"]:span["end"]]
                for block in content if block["role"] == "paragraph"
                for span in block.get("spans", []) if span["style"] == style
            ]
            self.assertIn(phrase, glyph_spans)

        cache = self.root / f"review-{language}"
        with patch.dict(os.environ, {"OPENSHELF_PDF_QWEN_DIGEST": ""}):
            reviewed = review_pdf(document, language, cache)
        self.assertEqual(reviewed["reviewer"], "layout-only")
        self.assertEqual(reviewed["blocks"], blocks)

        destination = self.root / f"{language}.epub"
        source_id = "ownerupload:11111111-1111-4111-8111-111111111111"
        digest = hashlib.sha256(data).hexdigest()
        identity = {"title": header, "author": "OpenShelf test fixture", "language": language,
                    "visibility": "private"}
        create_epub(data, "pdf", destination, source_id=source_id, sha256=digest,
                    pdf_document=reviewed, **identity)
        validate_owner_epub(destination, source_id, digest, **identity)
        book = epub.read_epub(str(destination))
        self.assertEqual(tuple((item[0] if isinstance(item, tuple) else item).title for item in book.toc),
                         chapters)
        _, subheading_links = book.toc[0]
        self.assertEqual([link.title for link in subheading_links], [subheading])
        documents = [BeautifulSoup(book.get_item_with_id(item_id).get_content(), "html.parser")
                     for item_id, _ in book.spine]
        self.assertEqual([page.h1.get_text(strip=True) for page in documents], list(chapters))
        first, second = documents
        self.assertEqual([tag.get_text(strip=True) for tag in first.select("h2, h3")], [subheading])
        anchor = first.find(id=subheading_links[0].href.rpartition("#")[2])
        self.assertEqual(anchor.get_text(strip=True), subheading)
        self.assertTrue(any(joined in paragraph.get_text() for paragraph in first.select("p")))
        self.assertEqual([
            tuple(cell.get_text(strip=True) for cell in row.select("th, td"))
            for row in second.select("table tr")
        ], list(table))
        for page in documents:
            self.assertNotIn(header, page.body.get_text())
            self.assertTrue({"1", "2", "3"}.isdisjoint(
                tag.get_text(strip=True) for tag in page.body.select("p, h1, h2, h3")
            ))
        for style, phrase in style_phrases.items():
            self.assertIn(phrase, [tag.get_text(strip=True) for tag in first.select(f"p {style}")])

        sections = parse_epub(str(destination))
        self.assertEqual(
            [(section.section_type, section.ordinal, section.heading.display_label) for section in sections],
            [("chapter", 1, chapters[0]), ("chapter", 2, chapters[1])],
        )
        self.assertTrue(any(joined in paragraph for paragraph in sections[0].paragraphs))
