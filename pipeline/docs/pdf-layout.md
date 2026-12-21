# Local PDF layout analysis

`pdf_layout.analyze_pdf(data, language)` takes the original PDF bytes and an
`en` or `zh` language code. It returns a dictionary with the PDF page count,
the engine name (`docling`, `pdfplumber`, or `pypdf`), and ordered `blocks`.
Encrypted files and files without extractable text raise `InvalidPdfLayout`.
The caller owns the extraction subprocess and its timeout. Analysis enforces
16 MiB input, 1,000 pages, and 2 million extracted characters.

Each block has a deterministic ASCII `id`, the 1-based source `page`, `role`,
`text`, and an `uncertain` flag. IDs are stable for the same bytes, engine and
configuration. The page is the first source page for a paragraph that wraps
across a page boundary. Roles are `chapter`, `heading`, `subheading`,
`paragraph`, `quote`, `list`, `caption`, `table`, `footnote`, `sidebar`, and
`artifact`. A list block represents one source item and keeps its marker when
available. `artifact` retains running furniture and page numbers for review.
Numbered chapter labels require source evidence. PDF page breaks never create
chapter headings. Inferred roles with weak evidence stay reviewable.
An unnumbered top-level heading stays reviewable when its distinction from a
chapter depends on book structure.

Table blocks expose a rectangular `rows` grid and `columns` labels. Unlabeled
columns are represented by empty strings. The `text` field retains the
nonempty cells in reading order. Inline `spans` identify zero-based,
end-exclusive code point ranges in the block text for `strong`, `em`, or
`mark`. Ranges mark observed font emphasis or a highlight and may overlap
when a source range has more than one style. Layout normalizes whitespace
and rejoins wrapped lines without introducing words or removing source
punctuation. Chinese line joins avoid adding spaces between Han characters.

## Local models and fallback

The primary engine uses Docling's standard PDF pipeline with CPU, native PDF
text, TableFormer structure, and OCR, remote services and external plugins
disabled. Page positions and inline styles are recovered from native PDF glyphs
when pdfplumber is available. Prefetch the Docling artifacts outside the
conversion process and set `OPENSHELF_DOCLING_MODELS` to their parent folder.
Without an explicit path, analysis checks the runtime's `models` directory,
the checkout's `.venv-pdf/models` directory and `.cache/docling/models` in the
account's home directory.

```sh
docling-tools models download layout tableformer -o /local/docling/models
```

Use the downloader from the installed Docling version to match the model
architecture. See the [Docling offline setup guide](https://docling-project.github.io/docling/usage/advanced_options/).
Conversion uses the prefetched path and does not fetch models, URLs, page
images or external assets.

Absent or unusable Docling artifacts cause a local pdfplumber fallback. That
fallback uses glyph alignment, type sizes, margins, indentation, line gaps and
ruled table structure. It reads clear two-column layouts by column and
detects repeated edge lines across pages. A run of incrementing numbers at a
consistent margin or a source page-number label is evidence of pagination.
Actual chapter labels and prominent numeral headings are kept. Reduced
text-only extraction is available through pypdf if pdfplumber is unavailable
or unusable. The original PDF remains the source throughout.
