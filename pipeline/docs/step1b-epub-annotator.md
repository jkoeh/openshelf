# Step 1b: EPUB Annotator

**Module:** `src/openshelf/pipeline/epub_annotator.py`
**Test:** `tests/pipeline/test_epub_annotator.py`

Inject `ContentElement.id` values from parsed `Section` objects back into the
source EPUB. Sections are grouped by `epub_item_name`, so multiple semantic
sections or chapters discovered from numbered headings in one XHTML document
are supported. Heading metadata may omit an embedded illustration caption;
annotation still matches the complete original element text.

The annotator replays the parser’s content-tag traversal and cleanup rules,
including meaningful leaf `div` elements, then assigns IDs in source order.
Heading IDs remain addressable separately from body IDs.

```python
def annotate_epub(epub_path: str, sections: list[Section]) -> bytes
```

Items without parsed sections are unchanged. The returned EPUB bytes are the
immutable `book.epub` uploaded to R2.

In article EPUBs the table and its note wrapper have a fixed association via
`aria-describedby`. The annotator assigns playback IDs only to content
elements, including the individual note paragraphs. It retains the grid and
the note wrapper so this association is independent of playback IDs.

Semantic PDF and DOCX heading links use anchors inside headings. Annotation
preserves these anchors, nested emphasis, and the table grid and note wrappers
when applying playback IDs. The parser and annotator normalize the same
inline text so Chinese and emphasis within a word retain accurate bindings.
