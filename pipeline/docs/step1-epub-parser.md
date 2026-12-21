# Step 1: EPUB Section Parser

**Module:** `src/openshelf/pipeline/epub_parser.py`
**Test:** `tests/pipeline/test_epub_parser.py`

## Purpose

Parse an EPUB into ordered, structurally typed audiobook sections while
preserving heading display text separately from body reader text. EPUB spine
order determines playback `sequence`; it never determines chapter ordinal.

## Interface

```python
@dataclass
class ContentElement:
    id: str
    tag: str
    html: str
    text: str
    spoken: bool

@dataclass
class SectionHeading:
    display_label: str = ""
    display_title: str = ""
    spoken_text: str = ""
    element_ids: list[str] = field(default_factory=list)

@dataclass
class Section:
    sequence: int
    section_type: str
    ordinal: int | None
    heading: SectionHeading
    elements: list[ContentElement]
    body_elements: list[ContentElement]
    paragraphs: list[str]
    text: str
    word_count: int
    epub_item_name: str = ""
```

```python
def parse_epub(epub_path: str) -> list[Section]
```

Supported `section_type` values are `chapter`, `prologue`, `epilogue`,
`epigraph`, `preface`, `introduction`, `afterword`, `appendix`, `part`, and
`other`. Generated credits are added later because they depend on rendition
voice metadata.

## Document and section discovery

HTML documents are processed in EPUB spine order when available, falling back
to document order. Source title pages, half-title pages, navigation, TOCs,
covers, imprints, colophons, illustration lists, copyright/uncopyright pages,
and Gutenberg legal boilerplate are excluded from audiobook sections.

Each semantic `section` or `article` container with its own meaningful content
becomes an audiobook section. When no semantic child container exists, explicit
numbered chapter headings split the document into separate sections, even when
several chapters share one XHTML file or sit inside non-semantic wrappers.
Content before the first chapter remains a separate candidate subject to the
existing filtering rules; this preserves prose continuing from a previous file.
Without numbered chapter headings, the document body is one candidate.
Multiple sections in one XHTML document retain document order. Navigation labels
retain their fragment targets; a document-level fallback uses the first label,
never the last chapter in the file.

Classification precedence is:

1. `epub:type` tokens on the candidate container or heading;
2. explicit heading labels, including `Chapter`, Roman/Arabic ordinals,
   `Prologue`, and `Epilogue`;
3. navigation label and known filename;
4. a standalone leading title becomes an unnumbered `chapter`;
5. `other`.

Spine position never creates an ordinal. `ordinal` is populated only from a
source chapter label or ordinal. Named special sections remain unnumbered.

Recognized named sections are retained even when short. Other candidates need
at least 50 spoken body units: whitespace words for English, Han characters and
non-Han words for Chinese. Chinese chapter labels such as `第一回` retain original
speech and ordinal. Empty/decorative candidates are skipped.

## Heading extraction

The section heading is built from leading heading-like elements:

- semantic heading tags `h1`–`h6`;
- leading elements with `epub:type` containing `title`, `subtitle`, or
  `ordinal`;
- a known semantic navigation/filename label when source markup omits one.

For a chapter:

- a Roman/Arabic or `Chapter N` label becomes `display_label`;
- terminal periods and Gutenberg's `CHAPTERXXVII.` spelling are accepted;
- illustration captions embedded in headings are excluded from heading display
  and speech, while the original element HTML and text remain available for
  annotation;
- a following title/subtitle becomes `display_title`;
- a standalone non-numeric heading becomes `display_title`;
- `spoken_text` deterministically expands an English ordinal, e.g. display
  `I` becomes `Chapter One`, and then appends the display title.

For named special sections, the source label/title is spoken without adding a
chapter number. Heading elements stay in `elements` for EPUB annotation but are
excluded from `body_elements`, `paragraphs`, `text`, and `word_count`.

Display HTML and source heading text are never rewritten for TTS.

## Content extraction

Content tags are `p`, `h1`–`h6`, `blockquote`, `li`, `figcaption`, and
meaningful leaf block-level `div` elements. Nested content is not extracted
twice. `<sup>`, `<sub>`, numeric-only footnote anchors, and invisible format
controls are removed from spoken text. Elements under `footnote`, `endnote`,
`toc`, or `pagebreak` semantics are `spoken=False`.

Element IDs use `sec{sequence}-el{index:04d}` and remain stable within a parse.

There is no whole-document fallback paragraph. Div-based EPUBs preserve
meaningful leaf block boundaries and IDs.

Private article EPUBs use one semantic article section with the imported title
as the leading heading and source subheadings as body elements. The table's
header and data cells contain direct text in a figure. Only the figure's
separate narration paragraphs enter the spoken body. The attribution is
visible text in a non-spoken aside. Conversion verifies that every spoken note
paragraph appears once in source order and that a readable body survives.
Section discovery and the existing 50-unit floor for unrecognized sections
still apply.

## Semantic document imports

PDF input passes a bounded pypdf text and resource preflight before local layout
analysis. Conversion accepts ordered reviewed layout blocks from the processor
or invokes the local layout extractor for a direct conversion. A chapter block
starts a spine item. Text preceding the first chapter is retained under the
book title, which also names the single chapter when there are no chapter
blocks. Physical page boundaries do not create chapters. Heading and subheading
blocks stay in reading order and appear under their chapter in EPUB navigation.
Source page advances within a chapter have localized `pagebreak` markers
between content blocks. These markers provide reading navigation and stay out
of narration.

The generated PDF uses one chapter `section` marked `data-openshelf-document`
per spine item. Only its first `h1` enters the chapter heading region. Its
other headings enter the spoken body in their original position. Chapter
titles and body subtitles retain their formatting, and even short chapters
are included. Emphasis preserves exact inline text, including its original
spacing. Quotes, lists, captions and sidebars remain distinct XHTML blocks.
Footnotes remain visible with footnote semantics and stay out of narration.
Artifacts are omitted. Tables use the existing grid and separate table speech
paragraphs linked by `aria-describedby`, so cells do not enter narration twice.

DOCX conversion uses the same chapter, paragraph and inline markup for native
heading styles, direct bold, italic and highlight formatting. TXT and captured
articles keep their existing conversion paths.

## Alice regression

The Standard Ebooks edition parses as:

1. unnumbered `epigraph`;
2. chapter ordinal 1, label `I`, title `Down the Rabbit-Hole`;
3. chapter ordinal 2;
4. … through chapter ordinal 12.

The source title page is excluded. Chapter 1 body starts with
`Alice was beginning...`.

## Gutenberg Pride and Prejudice regression

The illustrated Gutenberg edition (1342) contains 61 numbered chapter headings
across six body XHTML files. All 61 chapter ordinals must be discovered in order;
each heading is excluded from its own body text, and each source content block
is assigned to at most one section. XHTML file boundaries can also create
unnumbered continuation sections; they must not drop narrative text. Existing
generated builds require regeneration under a fresh build ID to use this parse.
