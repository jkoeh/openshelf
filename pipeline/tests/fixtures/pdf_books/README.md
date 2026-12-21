# Synthetic PDF books

Each fixture contains three pages of original prose, two chapter headings, a
subheading, running headers and page numbers, a paragraph that continues onto
page two, and a ruled two-column table. The English book uses bold and italic
type within a paragraph. The Chinese book uses selectable Simplified Chinese
text and a bold phrase when an embedded bold CJK font is available.

Install `reportlab` in the test environment to generate the PDFs. The generator
embeds Microsoft YaHei on Windows when available. On other systems it can embed
TrueType CJK fonts selected with `OPENSHELF_PDF_TEST_CJK_FONT` and
`OPENSHELF_PDF_TEST_CJK_BOLD_FONT`, and uses ReportLab's Simplified Chinese CID
font when no system font is configured.

From the repository root, run the generator or the integration test with the
same Python interpreter used for the pipeline. The integration test generates
its own copies and requires Docling and the prefetched layout and table models
described in [the PDF layout setup](../../../docs/pdf-layout.md). It runs
locally without an OCR model.

```sh
python -m pipeline.tests.fixtures.pdf_books.generate /path/to/output
RUN_PDF_INTEGRATION=1 python -m unittest pipeline.tests.integration.test_pdf_books -v
```

In PowerShell, set `$env:RUN_PDF_INTEGRATION = '1'` before running the
`python -m unittest` command.
