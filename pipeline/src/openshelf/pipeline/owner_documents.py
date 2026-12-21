"""Bounded owner-authorized document extraction; no OCR or external fetches."""

import hashlib
import io
import re
import tempfile
import zipfile
from html import escape
from pathlib import Path
from datetime import datetime
from xml.etree import ElementTree as ET

from openshelf.pipeline import article
from openshelf.pipeline.article_table import TableSpeech

MAX_BYTES = 16 * 1024 * 1024
MAX_TEXT = 2_000_000
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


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
        from pypdf import apply_configuration
        try:
            with apply_configuration(maximum_declared_stream_length=16*1024*1024,
                    array_based_stream_maximum_output_length=16*1024*1024,
                    zlib_maximum_output_length=16*1024*1024, lzw_maximum_output_length=16*1024*1024,
                    run_length_maximum_output_length=16*1024*1024, brotli_maximum_output_length=16*1024*1024,
                    stream_decoding_work_maximum_length=32*1024*1024,
                    stream_parsing_work_maximum_count=500_000,
                    page_tree_maximum_entries=1001, xform_maximum_invocations_per_extraction=100):
                return _pdf_sections(data)
        except InvalidOwnerDocument:
            raise
        except Exception as exc:
            raise InvalidOwnerDocument("could not read PDF text within resource limits") from exc
    if format == "docx":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entries = archive.infolist()
                if len(entries) > 5000 or sum(entry.file_size for entry in entries) > 64 * 1024 * 1024:
                    raise InvalidOwnerDocument("DOCX archive exceeds limits")
                if "word/document.xml" not in archive.namelist():
                    raise InvalidOwnerDocument("file is not a DOCX document")
                if archive.getinfo("word/document.xml").file_size > 16 * 1024 * 1024:
                    raise InvalidOwnerDocument("DOCX main XML exceeds limits")
                document = archive.read("word/document.xml")
            declarations = document.replace(b"\0", b"").upper()
            if b"<!DOCTYPE" in declarations or b"<!ENTITY" in declarations:
                raise InvalidOwnerDocument("DOCX entities are unsupported")
            root = ET.fromstring(document)
            parts = []
            visited = 0
            text_size = 0
            def visit(node):
                nonlocal visited, text_size
                visited += 1
                if visited > 200_000:
                    raise InvalidOwnerDocument("DOCX element count exceeds limits")
                if node.tag == W + "p": parts.append("\n\n")
                if node.tag == W + "t":
                    text_size += len(node.text or "")
                    if text_size > MAX_TEXT:
                        raise InvalidOwnerDocument("document text exceeds limits")
                    parts.append(node.text or "")
                elif node.tag == W + "tab": parts.append("\t")
                elif node.tag in {W + "br", W + "cr"}: parts.append("\n")
                else:
                    for child in node: visit(child)
                if node.tag == W + "p": parts.append("\n\n")
            visit(root)
            paragraphs = [part for part in re.split(r"\n[ \t]*\n+", "".join(parts)) if part.strip()]
            return [("Document", _text("\n\n".join(paragraphs)))]
        except InvalidOwnerDocument:
            raise
        except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
            raise InvalidOwnerDocument("could not read DOCX text") from exc
    raise InvalidOwnerDocument("supported formats are PDF, DOCX and UTF-8 TXT")


def _pdf_sections(data):
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(data))
    if reader.is_encrypted:
        raise InvalidOwnerDocument("encrypted PDFs are unsupported")
    if len(reader.pages) > 1000:
        raise InvalidOwnerDocument("PDF exceeds 1,000 pages")
    sections, size = [], 0
    for index, page in enumerate(reader.pages):
        contents = page.get_contents()
        if contents is not None and len(contents.get_data()) > 16 * 1024 * 1024:
            raise InvalidOwnerDocument("PDF page content exceeds limits")
        text = page.extract_text() or ""
        size += len(text)
        if size > MAX_TEXT:
            raise InvalidOwnerDocument("document text exceeds limits")
        if text.strip(): sections.append((f"Page {index + 1}", _text(text)))
    if not sections:
        raise InvalidOwnerDocument("PDF has no extractable text; scanned PDFs require OCR")
    return sections


_PUBLIC_RIGHTS = "Owner authorized public distribution; public-domain status not asserted."
_PRIVATE_RIGHTS = "Uploader authorized processing for personal use."


def create_epub(data: bytes, format: str, destination: Path, *, source_id: str,
                title: str, author: str, language: str, sha256: str,
                visibility: str | None = None, article_cache_dir: str | Path | None = None,
                offline_llm=None, model_version: str | None = None) -> None:
    if hashlib.sha256(data).hexdigest() != sha256:
        raise InvalidOwnerDocument("uploaded document hash mismatch")
    if not re.fullmatch(r"ownerupload:[a-f0-9-]{36}", source_id) or language not in {"en", "zh"}:
        raise InvalidOwnerDocument("invalid owner document identity or language")
    capture = None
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
    for index, (heading, text) in enumerate(sections):
        page = epub.EpubHtml(title=heading, file_name=f"section-{index + 1:04}.xhtml", lang=language)
        if capture is not None:
            page.content = text
        else:
            paragraphs = [paragraph for paragraph in re.split(r"\n\s*\n", text) if paragraph.strip()]
            page.content = "<h1>" + escape(heading) + "</h1>" + "".join("<p>" + escape(paragraph).replace("\n", "<br/>") + "</p>" for paragraph in paragraphs)
        book.add_item(page)
        pages.append(page)
    book.toc = tuple(pages)
    book.spine = pages
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    if capture is None:
        _write_stable_epub(book, destination)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".epub", delete=False) as temp:
        pending = Path(temp.name)
    try:
        _write_stable_epub(book, pending)
        validate_owner_epub(pending, source_id, sha256, title=title, author=author,
                            language=language, visibility=visibility, article_data=data)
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


def _table_xhtml(block: dict, narration: list[str], index: int) -> str:
    headers = "".join(f'<th scope="col">{escape(header)}</th>' for header in block["columns"])
    rows = "".join("<tr>" + "".join(f"<td>{escape(cell)}</td>" for cell in row) + "</tr>" for row in block["rows"])
    paragraphs = "".join(f'<p data-article-note-line="">{escape(line)}</p>' for line in narration)
    return (
        f'<figure data-article-table=""><table id="article-table-{index}" aria-describedby="article-table-note-{index}">'
        f'<thead><tr>{headers}</tr></thead><tbody>{rows}</tbody></table>'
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
