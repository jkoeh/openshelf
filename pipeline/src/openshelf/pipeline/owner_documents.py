"""Bounded owner-authorized document extraction and EPUB construction."""

import hashlib
import io
import re
import tempfile
import zipfile
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from html import escape
from pathlib import Path
from xml.etree import ElementTree as ET

from openshelf.pipeline import article
from openshelf.pipeline.article_table import TableSpeech

MAX_BYTES = 16 * 1024 * 1024
MAX_TEXT = 2_000_000
MAX_PDF_PAGES = 1000
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_BLOCK_ROLES = frozenset({"chapter", "heading", "subheading", "paragraph", "quote", "list",
                          "caption", "table", "footnote", "sidebar", "artifact"})
_INLINE_STYLES = ("strong", "em", "mark")
_ILLEGAL_XML_TEXT = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]")
_BULLET_PREFIX = re.compile(r"^\s*(?:[•◦▪‣●○◆◇■□–—]|[-+*](?=\s))\s*")
_ORDERED_PREFIX = re.compile(
    r"^\s*(?:[（(]([0-9]+|[A-Za-z]|[IVXLCDMivxlcdm]+|[一二三四五六七八九十百]+)[）)]\s*"
    r"|([0-9]+|[A-Za-z]|[IVXLCDMivxlcdm]+)[.)]\s+|([0-9]+|[一二三四五六七八九十百]+)[、．）]\s*)"
)


class InvalidOwnerDocument(ValueError):
    pass


class UnreadableArticle(InvalidOwnerDocument):
    pass


def _text(value):
    # Preserve script/punctuation and explicit paragraph order, remove XML controls.
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    if "\0" in value or len(value) > MAX_TEXT:
        raise InvalidOwnerDocument("document text exceeds limits or contains NUL bytes")
    value = re.sub(r"[\x01-\x08\x0b\x0c\x0e-\x1f]", "", value)
    if not value.strip():
        raise InvalidOwnerDocument("document has no extractable text; scanned PDFs require OCR")
    return value


def extract_text(data: bytes, format: str) -> list[tuple[str, str]]:
    if not data or len(data) > MAX_BYTES:
        raise InvalidOwnerDocument("document must be between 1 byte and 16 MiB")
    if format == "txt":
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise InvalidOwnerDocument("TXT must use UTF-8 encoding") from exc
        return [("Text", _text(text))]
    if format == "pdf":
        return [("Document", _bounded_pdf_text(data))]
    if format == "docx":
        text = "\n\n".join(block["text"] for block in _docx_blocks(data))
        paragraphs = [part for part in re.split(r"\n[ \t]*\n+", text) if part.strip()]
        return [("Document", _text("\n\n".join(paragraphs)))]
    raise InvalidOwnerDocument("supported formats are PDF, DOCX and UTF-8 TXT")


def _read_docx_root(data: bytes) -> ET.Element:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            if len(entries) > 5000 or sum(entry.file_size for entry in entries) > 64 * 1024 * 1024:
                raise InvalidOwnerDocument("DOCX archive exceeds limits")
            if "word/document.xml" not in archive.namelist():
                raise InvalidOwnerDocument("file is not a DOCX document")
            if archive.getinfo("word/document.xml").file_size > MAX_BYTES:
                raise InvalidOwnerDocument("DOCX main XML exceeds limits")
            document = archive.read("word/document.xml")
        declarations = document.replace(b"\0", b"").upper()
        if b"<!DOCTYPE" in declarations or b"<!ENTITY" in declarations:
            raise InvalidOwnerDocument("DOCX entities are unsupported")
        return ET.fromstring(document)
    except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
        raise InvalidOwnerDocument("could not read DOCX text") from exc


def _docx_role(paragraph: ET.Element) -> str:
    style = paragraph.find(f"{W}pPr/{W}pStyle")
    style_id = style.get(W + "val", "") if style is not None else ""
    heading = re.fullmatch(r"heading\s*([1-9])", style_id, re.IGNORECASE)
    if heading:
        level = int(heading[1]) - 1
    else:
        outline = paragraph.find(f"{W}pPr/{W}outlineLvl")
        level_value = outline.get(W + "val", "") if outline is not None else ""
        if not re.fullmatch(r"[0-8]", level_value):
            return "quote" if style_id.casefold() in {"quote", "intensequote"} else "paragraph"
        level = int(level_value)
    return ("chapter", "heading", "subheading")[min(level, 2)]


def _docx_styles(run: ET.Element) -> tuple[str, ...]:
    return tuple(
        style for name, style in (("b", "strong"), ("i", "em"), ("highlight", "mark"))
        if (setting := run.find(f"{W}rPr/{W}{name}")) is not None
        and setting.get(W + "val", "on").casefold() not in {"0", "false", "off", "none"}
    )


def _docx_blocks(data: bytes) -> list[dict]:
    root = _read_docx_root(data)
    blocks: list[dict] = []
    fragments: list[str] = []
    spans: list[dict] = []
    visited = size = offset = 0

    def flush(role: str) -> None:
        nonlocal offset
        text = "".join(fragments)
        if text.strip():
            blocks.append({"role": role, "text": text, "spans": spans.copy()})
        fragments.clear()
        spans.clear()
        offset = 0

    def visit(node: ET.Element, role: str = "paragraph", styles: tuple[str, ...] = ()) -> None:
        nonlocal visited, size, offset
        visited += 1
        if visited > 200_000:
            raise InvalidOwnerDocument("DOCX element count exceeds limits")
        if node.tag == W + "p":
            flush(role)
            paragraph_role = _docx_role(node)
            for child in node:
                visit(child, paragraph_role)
            flush(paragraph_role)
        elif node.tag in {W + "t", W + "tab", W + "cr", W + "br"}:
            value = (node.text or "") if node.tag == W + "t" else "\t" if node.tag == W + "tab" else "\n"
            size += len(value)
            if size > MAX_TEXT:
                raise InvalidOwnerDocument("document text exceeds limits")
            if value:
                fragments.append(value)
                spans.extend({"start": offset, "end": offset + len(value), "style": style} for style in styles)
                offset += len(value)
        else:
            if node.tag == W + "r":
                styles = _docx_styles(node)
            for child in node:
                visit(child, role, styles)

    try:
        visit(root)
    except RecursionError as exc:
        raise InvalidOwnerDocument("DOCX nesting exceeds limits") from exc
    flush("paragraph")
    return blocks


def validate_pdf_input(data: bytes) -> None:
    """Apply the document size, pypdf, page count and plaintext limits."""
    _bounded_pdf_text(data)


def _bounded_pdf_text(data: bytes) -> str:
    from pypdf import apply_configuration

    if not data or len(data) > MAX_BYTES:
        raise InvalidOwnerDocument("document must be between 1 byte and 16 MiB")
    try:
        with apply_configuration(
            maximum_declared_stream_length=MAX_BYTES,
            array_based_stream_maximum_output_length=MAX_BYTES,
            zlib_maximum_output_length=MAX_BYTES,
            lzw_maximum_output_length=MAX_BYTES,
            run_length_maximum_output_length=MAX_BYTES,
            brotli_maximum_output_length=MAX_BYTES,
            stream_decoding_work_maximum_length=32 * 1024 * 1024,
            stream_parsing_work_maximum_count=500_000,
            page_tree_maximum_entries=MAX_PDF_PAGES + 1,
            xform_maximum_invocations_per_extraction=100,
        ):
            return _pdf_text(data)
    except InvalidOwnerDocument:
        raise
    except Exception as exc:
        raise InvalidOwnerDocument("could not read PDF text within resource limits") from exc


def _pdf_text(data: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        raise InvalidOwnerDocument("encrypted PDFs are unsupported")
    if len(reader.pages) > MAX_PDF_PAGES:
        raise InvalidOwnerDocument("PDF exceeds 1,000 pages")
    paragraphs, size = [], 0
    for page in reader.pages:
        contents = page.get_contents()
        if contents is not None and len(contents.get_data()) > MAX_BYTES:
            raise InvalidOwnerDocument("PDF page content exceeds limits")
        text = page.extract_text() or ""
        size += len(text)
        if size > MAX_TEXT:
            raise InvalidOwnerDocument("document text exceeds limits")
        if text.strip():
            paragraphs.append(_text(text))
    return _text("\n\n".join(paragraphs))


_PUBLIC_RIGHTS = "Owner authorized public distribution; public-domain status not asserted."
_PRIVATE_RIGHTS = "Uploader authorized processing for personal use."


def _pdf_blocks(document: dict) -> list[dict]:
    if (not isinstance(document, dict) or type(document.get("pages")) is not int
            or not 1 <= document["pages"] <= MAX_PDF_PAGES or not isinstance(document.get("engine"), str)
            or not isinstance(document.get("blocks"), list) or len(document["blocks"]) > 50_000):
        raise InvalidOwnerDocument("invalid PDF layout")
    seen = set()
    text_size = span_count = cell_count = 0
    for block in document["blocks"]:
        if (not isinstance(block, dict) or not isinstance(block.get("id"), str) or not block["id"]
                or block["id"] in seen or not isinstance(block.get("role"), str)
                or block["role"] not in _BLOCK_ROLES or type(block.get("page")) is not int
                or not 1 <= block["page"] <= document["pages"] or type(block.get("uncertain")) is not bool):
            raise InvalidOwnerDocument("invalid PDF layout block")
        seen.add(block["id"])
        text = block.get("text")
        text_size += _layout_text_size(text)
        spans = block.get("spans", [])
        if not isinstance(spans, list):
            raise InvalidOwnerDocument("invalid PDF inline formatting")
        span_count += len(spans)
        if span_count > 200_000 or any(
            not isinstance(span, dict) or span.get("style") not in _INLINE_STYLES
            or type(span.get("start")) is not int or type(span.get("end")) is not int
            or not 0 <= span["start"] < span["end"] <= len(text)
            for span in spans
        ):
            raise InvalidOwnerDocument("invalid PDF inline formatting")
        if block["role"] == "table" and ("columns" in block or "rows" in block):
            columns, rows = block.get("columns"), block.get("rows")
            if (not isinstance(columns, list) or not 1 <= len(columns) <= 128
                    or not isinstance(rows, list) or len(rows) > 1000
                    or any(not isinstance(row, list) or len(row) != len(columns) for row in rows)):
                raise InvalidOwnerDocument("invalid PDF table grid")
            cell_count += len(columns) * (len(rows) + 1)
            if cell_count > 100_000:
                raise InvalidOwnerDocument("PDF table grid exceeds limits")
            text_size += sum(_layout_text_size(cell) for row in [columns, *rows] for cell in row)
        if text_size > MAX_TEXT:
            raise InvalidOwnerDocument("document text exceeds limits")
    return document["blocks"]


def _layout_text_size(text: str) -> int:
    if not isinstance(text, str) or _ILLEGAL_XML_TEXT.search(text):
        raise InvalidOwnerDocument("invalid PDF layout text")
    return len(text)


@dataclass
class _DocumentChapter:
    heading: dict
    generated_heading: bool = False
    blocks: list[dict] = field(default_factory=list)


def _document_chapters(blocks: list[dict], title: str) -> list[_DocumentChapter]:
    chapters = []
    current = _DocumentChapter({"text": title}, generated_heading=True)
    for block in blocks:
        role = block["role"]
        if role == "artifact" or not (block["text"].strip() or block.get("columns")):
            continue
        if role == "chapter":
            if current.blocks or not current.generated_heading:
                chapters.append(current)
            current = _DocumentChapter(block)
        else:
            current.blocks.append(block)
    if current.blocks or not current.generated_heading:
        chapters.append(current)
    if not chapters:
        raise InvalidOwnerDocument("document has no readable content after layout analysis")
    return chapters


def _styled_text(block: dict, start: int = 0) -> str:
    text = block["text"]
    endings: dict[int, Counter] = {start: Counter(), len(text): Counter()}
    for span in block.get("spans", []):
        if span["end"] > start:
            endings.setdefault(max(start, span["start"]), Counter())[span["style"]] += 1
            endings.setdefault(span["end"], Counter())[span["style"]] -= 1
    content = []
    active: Counter = Counter()
    tags: tuple[str, ...] = ()
    previous = start
    plain_text = False
    for position, change in sorted(endings.items()):
        fragment = text[previous:position]
        if not tags and fragment.replace("\n", ""):
            plain_text = True
        content.append(escape(fragment).replace("\n", "<br/>"))
        active.update(change)
        next_tags = tuple(style for style in _INLINE_STYLES if active[style] > 0)
        shared = 0
        while shared < min(len(tags), len(next_tags)) and tags[shared] == next_tags[shared]:
            shared += 1
        content.extend(f"</{tag}>" for tag in reversed(tags[shared:]))
        content.extend(f"<{tag}>" for tag in next_tags[shared:])
        tags, previous = next_tags, position
    # Keep XML serialization from inserting indentation between adjacent inline tags.
    if not plain_text:
        content.append(" ")
    return "".join(content)


_BLOCK_WRAPPERS = {
    "paragraph": ("<p>", "</p>"),
    "quote": ("<blockquote><p>", "</p></blockquote>"),
    "caption": ("<figure><figcaption>", "</figcaption></figure>"),
    "footnote": ('<aside epub:type="footnote" role="doc-footnote"><p>', "</p></aside>"),
    "sidebar": ('<aside data-document-sidebar=""><p>', "</p></aside>"),
}


def _list_item(block: dict) -> tuple[str, int, int | None]:
    text = block["text"]
    ordered = _ORDERED_PREFIX.match(text)
    if ordered and text[ordered.end():].strip():
        label = next(value for value in ordered.groups() if value is not None)
        value = int(label) if label.isdecimal() and len(label) <= 6 else None
        return "ol", ordered.end(), value
    bullet = _BULLET_PREFIX.match(text)
    return "ul", bullet.end() if bullet and text[bullet.end():].strip() else 0, None


def _document_table(block: dict, language: str, index: int) -> tuple[str, int]:
    if "columns" not in block:
        return "<p>" + _styled_text(block) + "</p>", len(block["text"])
    labels = [name if name.strip() else (f"Column {position}" if language == "en" else f"第{position}列")
              for position, name in enumerate(block["columns"], start=1)]
    if block["rows"]:
        table = TableSpeech({"columns": labels, "rows": block["rows"]}, language)
        narration = table.paragraphs(table.fallback())
    else:
        narration = ["; ".join(labels)]
    return (_table_xhtml(block, narration, index, show_headers=any(
        name.strip() for name in block["columns"])), sum(map(len, narration)))


def _document_xhtml(chapter: _DocumentChapter, format: str, language: str) -> tuple[str, list[tuple[int, str, str]], int]:
    heading_marker = ' data-document-title=""' if chapter.generated_heading else ""
    content = [f'<section epub:type="chapter" data-openshelf-document="{format}">',
               f"<h1{heading_marker}>{_styled_text(chapter.heading)}</h1>"]
    outline = []
    list_tag = ""
    table_index = narration_size = 0
    current_page = chapter.heading.get("page")
    for index, block in enumerate(chapter.blocks, start=1):
        role = block["role"]
        page = block.get("page")
        if page is not None and (current_page is None or page > current_page):
            if current_page is not None:
                if list_tag:
                    content.append(f"</{list_tag}>")
                    list_tag = ""
                label = f"Page {page}" if language == "en" else f"第{page}页"
                content.append(f'<span epub:type="pagebreak" role="doc-pagebreak" '
                               f'id="document-page-{page}" aria-label="{label}"></span>')
            current_page = page
        if role == "list":
            tag, start, value = _list_item(block)
            if tag != list_tag:
                if list_tag:
                    content.append(f"</{list_tag}>")
                content.append(f'<{tag} start="{value}">' if value is not None else f"<{tag}>")
                list_tag = tag
                value = None
            item_attribute = f' value="{value}"' if value is not None else ""
            content.append(f"<li{item_attribute}>{_styled_text(block, start)}</li>")
            continue
        if list_tag:
            content.append(f"</{list_tag}>")
            list_tag = ""
        if role in {"heading", "subheading"}:
            level = 2 if role == "heading" else 3
            anchor = f"document-heading-{index}"
            outline.append((level, anchor, block["text"]))
            content.append(f'<h{level}><span id="{anchor}">{_styled_text(block)}</span></h{level}>')
        elif role == "table":
            table_index += 1
            table_content, size = _document_table(block, language, table_index)
            narration_size += size
            content.append(table_content)
        else:
            opening, closing = _BLOCK_WRAPPERS[role]
            content.extend((opening, _styled_text(block), closing))
    if list_tag:
        content.append(f"</{list_tag}>")
    content.append("</section>")
    return "".join(content), outline, narration_size


def _document_toc(page, outline: list[tuple[int, str, str]]) -> list:
    from ebooklib import epub

    nodes = []
    parent = None
    for level, anchor, title in outline:
        link = epub.Link(f"{page.file_name}#{anchor}", title, f"{page.file_name}-{anchor}")
        if level == 2:
            parent = []
            nodes.append((link, parent))
        elif parent is None:
            nodes.append((link, []))
        else:
            parent.append(link)
    return [(link, children) if children else link for link, children in nodes]


def create_epub(data: bytes, format: str, destination: Path, *, source_id: str,
                title: str, author: str, language: str, sha256: str,
                visibility: str | None = None, article_cache_dir: str | Path | None = None,
                offline_llm=None, model_version: str | None = None,
                pdf_document: dict | None = None) -> None:
    if hashlib.sha256(data).hexdigest() != sha256:
        raise InvalidOwnerDocument("uploaded document hash mismatch")
    if not re.fullmatch(r"ownerupload:[a-f0-9-]{36}", source_id) or language not in {"en", "zh"}:
        raise InvalidOwnerDocument("invalid owner document identity or language")
    if pdf_document is not None and format != "pdf":
        raise InvalidOwnerDocument("PDF layout requires a PDF original")
    capture = None
    chapters = None
    if format == "article":
        capture = _read_article(data, title, author, language, visibility)
        if not re.fullmatch(r"ownerupload:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", source_id):
            raise InvalidOwnerDocument("invalid article upload identity")
        try:
            blocks, notes = article.prepare_article(
                capture, upload_id=source_id.removeprefix("ownerupload:"), digest=sha256,
                cache_dir=Path(article_cache_dir) if article_cache_dir is not None else destination.parent,
                offline_llm=offline_llm, model_version=model_version,
            )
        except article.UnreadableArticle as exc:
            raise UnreadableArticle(str(exc)) from None
        except article.InvalidArticle as exc:
            raise InvalidOwnerDocument(str(exc)) from None
        sections = [(title, _article_xhtml(capture, blocks, notes))]
    elif format in {"pdf", "docx"}:
        if not data or len(data) > MAX_BYTES:
            raise InvalidOwnerDocument("document must be between 1 byte and 16 MiB")
        if format == "pdf":
            if pdf_document is None:
                validate_pdf_input(data)
                from openshelf.pipeline.pdf_layout import analyze_pdf

                pdf_document = analyze_pdf(data, language)
            blocks = _pdf_blocks(pdf_document)
        else:
            blocks = _docx_blocks(data)
        chapters = _document_chapters(blocks, title)
        sections = [(chapter.heading["text"], "") for chapter in chapters]
    else:
        sections = extract_text(data, format)
    from ebooklib import epub
    book = epub.EpubBook()
    book.set_identifier("urn:openshelf:" + source_id)
    book.set_title(title)
    book.add_author(author)
    book.set_language(language)
    book.add_metadata("DC", "rights", _PRIVATE_RIGHTS if visibility == "private" else _PUBLIC_RIGHTS)
    book.add_metadata("DC", "source", "urn:sha256:" + sha256)
    if capture is not None:
        book.add_prefix(article.METADATA_PREFIX, article.METADATA_VOCABULARY)
        book.add_metadata("OPF", "meta", capture["source_url"], {"property": article.SOURCE_PROPERTY})
        book.add_metadata("OPF", "meta", capture["captured_at"], {"property": article.CAPTURE_PROPERTY})
    pages = []
    toc = []
    narration_size = 0
    for index, (heading, text) in enumerate(sections):
        page = epub.EpubHtml(title=heading, file_name=f"section-{index + 1:04}.xhtml", lang=language)
        outline = []
        if chapters is not None:
            page.content, outline, size = _document_xhtml(chapters[index], format, language)
            narration_size += size
            if narration_size > MAX_TEXT:
                raise InvalidOwnerDocument("document table narration exceeds text limit")
        elif capture is not None:
            page.content = text
        else:
            paragraphs = [paragraph for paragraph in re.split(r"\n\s*\n", text) if paragraph.strip()]
            page.content = "<h1>" + escape(heading) + "</h1>" + "".join("<p>" + escape(paragraph).replace("\n", "<br/>") + "</p>" for paragraph in paragraphs)
        book.add_item(page)
        pages.append(page)
        toc.append((page, _document_toc(page, outline)) if outline else page)
    book.toc = tuple(toc)
    book.spine = pages
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    if capture is None and chapters is None:
        _write_stable_epub(book, destination)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".epub", delete=False) as temp:
        pending = Path(temp.name)
    try:
        _write_stable_epub(book, pending)
        validate_owner_epub(pending, source_id, sha256, title=title, author=author,
                            language=language, visibility=visibility, article_data=data if capture is not None else None)
        if chapters is not None:
            from openshelf.pipeline.epub_parser import parse_epub

            parsed = parse_epub(str(pending))
            if len(parsed) != len(chapters) or not any(
                any(char.isalnum() for char in element.text)
                for chapter, section in zip(chapters, parsed) for element in section.elements
                if element.spoken and (not chapter.generated_heading or element.id not in section.heading.element_ids)
            ):
                raise InvalidOwnerDocument("document has no readable content after layout analysis")
        pending.replace(destination)
    finally:
        pending.unlink(missing_ok=True)


def _write_stable_epub(book, destination: Path) -> None:
    from ebooklib import epub

    # Ebooklib's UID/modified timestamp otherwise vary across retries. Fixed source
    # identity plus timestamp makes the generated EPUB's resume hash stable.
    destination.parent.mkdir(parents=True, exist_ok=True)
    epub.write_epub(str(destination), book, {"mtime": datetime(2000, 1, 1)})
    raw = destination.read_bytes()
    with zipfile.ZipFile(io.BytesIO(raw)) as original, zipfile.ZipFile(destination, "w") as stable:
        for entry in original.infolist():
            info = zipfile.ZipInfo(entry.filename, (2000, 1, 1, 0, 0, 0))
            info.compress_type = entry.compress_type
            stable.writestr(info, original.read(entry.filename))


def _read_article(data: bytes, title: str, author: str, language: str, visibility: str | None) -> dict:
    if visibility != "private":
        raise InvalidOwnerDocument("article requires explicit private visibility")
    try:
        capture = article.read_capture(data)
    except article.InvalidArticle as exc:
        raise InvalidOwnerDocument(str(exc)) from None
    if (capture["title"], article.capture_author(capture), capture["language"]) != (title, author, language):
        raise InvalidOwnerDocument("article capture metadata does not match submitted identity")
    return capture


def _attribution_text(capture: dict) -> tuple[str, str]:
    url, date = capture["source_url"], capture["captured_at"]
    if capture["language"] == "zh":
        return f"来源：{url}", f"采集时间：{date}"
    return f"Source: {url}", f"Captured: {date}"


def _article_xhtml(capture: dict, blocks: list[dict], notes: dict[str, list[str]]) -> str:
    content = ['<article epub:type="chapter" data-openshelf-article=""><h1 data-article-title="">'
               + escape(capture["title"]) + "</h1>"]
    table_number = 0
    text_size = len(capture["title"])
    for block in blocks:
        kind = block["type"]
        if kind == "table":
            table_number += 1
            narration = notes[block["id"]]
            content.append(_table_xhtml(block, narration, table_number))
            text_size += sum(len(line) for line in narration)
        elif kind == "list":
            content.append("<ul>" + "".join(f"<li>{escape(line)}</li>" for line in block["items"]) + "</ul>")
            text_size += sum(len(line) for line in block["items"])
        else:
            text = escape(block["text"])
            text_size += len(block["text"])
            tags = {"heading": ("<h2>", "</h2>"), "paragraph": ("<p>", "</p>"),
                    "caption": ("<figure><figcaption>", "</figcaption></figure>")}
            start, end = tags[kind]
            content.append(start + text + end)
    if text_size > MAX_TEXT:
        raise InvalidOwnerDocument("article narration exceeds text limit")
    source, captured = map(escape, _attribution_text(capture))
    content.append(f'<aside data-article-attribution=""><p>{source}</p><p>{captured}</p></aside></article>')
    return "".join(content)


def _table_xhtml(block: dict, narration: list[str], index: int, *, show_headers: bool = True) -> str:
    headers = "".join(f'<th scope="col">{escape(header)}</th>' for header in block["columns"])
    thead = f"<thead><tr>{headers}</tr></thead>" if show_headers else ""
    rows = "".join("<tr>" + "".join(f"<td>{escape(cell)}</td>" for cell in row) + "</tr>" for row in block["rows"])
    paragraphs = "".join(f'<p data-article-note-line="">{escape(line)}</p>' for line in narration)
    return (
        f'<figure data-article-table=""><table id="article-table-{index}" aria-describedby="article-table-note-{index}">'
        f'{thead}<tbody>{rows}</tbody></table>'
        f'<div id="article-table-note-{index}" data-article-table-note="">{paragraphs}</div></figure>'
    )


def validate_owner_epub(path: Path, source_id: str, sha256: str, *, title: str,
                        author: str, language: str, visibility: str | None = None,
                        article_data: bytes | None = None) -> None:
    from ebooklib import epub
    capture = None
    if article_data is not None:
        if hashlib.sha256(article_data).hexdigest() != sha256 or path.stat().st_size > article.MAX_READING_BYTES:
            raise InvalidOwnerDocument("article EPUB exceeds limits or capture digest does not match")
        capture = _read_article(article_data, title, author, language, visibility)
    book = epub.read_epub(str(path))
    expected = {"identifier": "urn:openshelf:" + source_id, "source": "urn:sha256:" + sha256,
                "title": title, "creator": author, "language": language}
    if visibility is not None:
        expected["rights"] = _PRIVATE_RIGHTS if visibility == "private" else _PUBLIC_RIGHTS
    for field, value in expected.items():
        if [entry[0] for entry in book.get_metadata("DC", field)] != [value]:
            raise InvalidOwnerDocument("owner EPUB identity does not match uploaded original")
    article_metadata = book.get_metadata("OPF", "meta")
    markers = {article.SOURCE_PROPERTY, article.CAPTURE_PROPERTY}
    if capture is None and any(attrs.get("property") in markers for _, attrs in article_metadata):
        raise InvalidOwnerDocument("article EPUB validation requires the original capture")
    if capture is not None:
        for name, value in ((article.SOURCE_PROPERTY, capture["source_url"]),
                            (article.CAPTURE_PROPERTY, capture["captured_at"])):
            if [text for text, attrs in article_metadata if attrs.get("property") == name] != [value]:
                raise InvalidOwnerDocument("article EPUB attribution does not match the original capture")
        _validate_article_body(path, book, capture)


def _validate_article_body(path: Path, book, capture: dict) -> None:
    from openshelf.pipeline.epub_parser import clean_extracted_text, parse_epub

    ns = {"h": "http://www.w3.org/1999/xhtml"}
    item = book.get_item_with_href("section-0001.xhtml")
    if item is None:
        raise InvalidOwnerDocument("article EPUB has no article section")
    root = ET.fromstring(item.get_content())
    attribution = root.findall(".//h:aside[@data-article-attribution]", ns)
    if (len(attribution) != 1 or len(attribution[0]) != 2
            or any(child.tag != "{" + ns["h"] + "}p" or len(child) for child in attribution[0])
            or tuple(child.text for child in attribution[0]) != _attribution_text(capture)):
        raise InvalidOwnerDocument("article EPUB is missing the inert attribution")
    figures = root.findall(".//h:figure[@data-article-table]", ns)
    grids = [block for block in capture["blocks"] if block["type"] == "table"]
    if len(figures) != len(grids) or len(root.findall(".//h:table", ns)) != len(grids):
        raise InvalidOwnerDocument("article EPUB table count does not match the original capture")
    expected_notes = []
    for index, (figure, grid) in enumerate(zip(figures, grids), start=1):
        table = figure.find("h:table", ns)
        note = figure.find("h:div[@data-article-table-note]", ns)
        note_id = f"article-table-note-{index}"
        if (len(figure) != 2 or figure[0] is not table or figure[1] is not note
                or table.get("id") != f"article-table-{index}" or table.get("aria-describedby") != note_id
                or note.get("id") != note_id):
            raise InvalidOwnerDocument("article EPUB table and narration association is invalid")
        header_cells = table.findall("h:thead/h:tr/h:th", ns)
        row_cells = [row.findall("h:td", ns) for row in table.findall("h:tbody/h:tr", ns)]
        if ([cell.text or "" for cell in header_cells] != grid["columns"]
                or [[cell.text or "" for cell in row] for row in row_cells] != grid["rows"]
                or any(len(cell) for cell in header_cells) or any(len(cell) for row in row_cells for cell in row)):
            raise InvalidOwnerDocument("article EPUB table cells do not match the original capture")
        lines = note.findall("h:p[@data-article-note-line]", ns)
        if len(lines) != len(note) or any(len(line) for line in lines) or not lines:
            raise InvalidOwnerDocument("article EPUB has invalid table narration markup")
        column_count = len(grid["columns"])
        candidate = {"shape": lines[0].text, "columns": [line.text for line in lines[1:1 + column_count]],
                     "rows": [line.text for line in lines[1 + column_count:]]}
        if not TableSpeech(grid, capture["language"]).validate(candidate):
            raise InvalidOwnerDocument("article EPUB table narration failed coverage checks")
        expected_notes.extend(clean_extracted_text(line.text) for line in lines)
    sections = parse_epub(str(path))
    elements = [element for section in sections for element in section.body_elements]
    if not any(any(char.isalnum() for char in element.text) for element in elements):
        raise UnreadableArticle("article has no readable content after cleanup")
    actual_notes = [element.text for element in elements if "data-article-note-line=" in element.html.partition(">")[0]]
    if actual_notes != expected_notes:
        raise InvalidOwnerDocument("parsed article body does not contain each table note in order")


if __name__ == "__main__":
    import json
    import sys
    try:
        metadata = json.load(sys.stdin)
        input_format = metadata.pop("format")
        limit = article.MAX_CAPTURE_BYTES if input_format == "article" else MAX_BYTES
        with Path(sys.argv[1]).open("rb") as capture_file:
            data = capture_file.read(limit + 1)
        create_epub(data, input_format, Path(sys.argv[2]), **metadata)
    except UnreadableArticle:
        raise SystemExit(3)
    except Exception:
        # Never print private text, metadata or parser exception payloads.
        raise SystemExit(2)
