"""Offline reading order and semantic blocks for text-native PDFs."""

from __future__ import annotations

import io
import os
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from threading import Lock


MAX_BYTES = 16 * 1024 * 1024
MAX_PAGES = 1000
MAX_TEXT = 2_000_000
MAX_TABLE_CELLS = 50_000

_CHAPTER = re.compile(
    r"^(?:(?:chapter|book|part|volume)\s+(?:[0-9IVXLCDM]+|one|two|three|four|five|six|seven|eight|nine|ten|"
    r"eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|"
    r"sixty|seventy|eighty|ninety)(?:\b|$)|"
    r"(?:prologue|epilogue|preface|foreword|afterword|introduction)(?:$|\s*[:：.—])|"
    r"第\s*[零〇一二三四五六七八九十百千萬万兩两廿卅壹貳贰參叁肆伍陸陆柒捌玖拾佰仟\d]+\s*[章回卷部篇集]|"
    r"(?:序言|前言|後記|后记|楔子|尾聲|尾声)$)", re.IGNORECASE,
)
_NUMBERED_SUBHEADING = re.compile(r"^\d+(?:[.．]\d+)+\s+|^第\s*[零〇一二三四五六七八九十百千\d]+\s*[节節]")
_LIST = re.compile(
    r"^(?:[•●○◦▪▫‣⁃■□●◆◇✓✔]\s*|[-–—*+]\s+|"
    r"(?:\(?\d{1,4}[.)]\s+|\(?[A-Za-z][.)]\s+|\(?[IVXLCDM]{1,6}[.)]\s+|"
    r"[（(][\d一二三四五六七八九十]+[）)]\s*|[\d一二三四五六七八九十]+[、．]\s*))"
)
_CAPTION = re.compile(
    r"^(?:(?:fig(?:ure)?\.?|table|plate|illustration|chart)\s+[\dIVXLCDM]+(?:\b|[.:])|"
    r"[圖图表]\s*[\d零〇一二三四五六七八九十]+(?:\s|[.、:：－—]|$))", re.IGNORECASE,
)
_NOTE = re.compile(r"^(?:\[\d{1,3}\]|[†‡*※]|\d{1,3}[.)]\s+|(?:footnotes?|notes?)\s*[:：]|[注註]\s*[:：\d])", re.IGNORECASE)
_SIDEBAR = re.compile(r"^(?:sidebar|case study|quick facts|did you know|延伸閱讀|延伸阅读|知識補充|知识补充)\s*[:：]", re.IGNORECASE)
_PAGE_LABEL = re.compile(r"^(?:page\s+\d+(?:\s*(?:/|of)\s*\d+)?|第\s*\d+\s*[頁页])$", re.IGNORECASE)
_PAGE_NUM = re.compile(r"^[\s–—‐·-]*([0-9]{1,5}|[IVXLCDMivxlcdm]{1,10})[\s–—‐·-]*$")
_ROMAN = re.compile(r"M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$")
_SENTENCE_END = re.compile(r"[.!?;。！？；…][\s\"'”’」』）)]*$")
_STRONG_FONT = re.compile(r"bold|black|demi|heavy|semibold|[\W_]bd(?:[\W_]|$)", re.IGNORECASE)
_EM_FONT = re.compile(r"italic|oblique|kursiv|slanted|[\W_]it(?:[\W_]|$)", re.IGNORECASE)
_DOCLING_LOCK = Lock()


class InvalidPdfLayout(ValueError):
    """The original cannot be converted into bounded text blocks."""


@dataclass(frozen=True)
class _Box:
    left: float
    top: float
    right: float
    bottom: float

    @property
    def center_x(self):
        return (self.left + self.right) / 2

    @property
    def center_y(self):
        return (self.top + self.bottom) / 2

    def contains_center(self, other: _Box, tolerance: float = 0) -> bool:
        return (
            self.left - tolerance <= other.center_x <= self.right + tolerance
            and self.top - tolerance <= other.center_y <= self.bottom + tolerance
        )


@dataclass(frozen=True)
class _Span:
    start: int
    end: int
    style: str


@dataclass
class _Block:
    page: int
    text: str
    box: _Box | None = None
    size: float = 0
    role: str = "paragraph"
    uncertain: bool = False
    spans: list[_Span] = field(default_factory=list)
    columns: list[str] | None = None
    rows: list[list[str]] | None = None
    end_box: _Box | None = None
    end_page: int = 0


@dataclass
class _Page:
    width: float
    height: float
    blocks: list[_Block] = field(default_factory=list)
    body_size: float = 0
    body_left: float = 0
    frames: list[_Box] = field(default_factory=list)


@contextmanager
def _pdf_reader(data: bytes):
    from pypdf import PdfReader, apply_configuration

    with apply_configuration(
        maximum_declared_stream_length=MAX_BYTES,
        array_based_stream_maximum_output_length=MAX_BYTES,
        zlib_maximum_output_length=MAX_BYTES,
        lzw_maximum_output_length=MAX_BYTES,
        run_length_maximum_output_length=MAX_BYTES,
        brotli_maximum_output_length=MAX_BYTES,
        stream_decoding_work_maximum_length=2 * MAX_BYTES,
        stream_parsing_work_maximum_count=500_000,
        page_tree_maximum_entries=MAX_PAGES + 1,
        xform_maximum_invocations_per_extraction=100,
    ):
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise InvalidPdfLayout("encrypted PDFs are unsupported")
        if len(reader.pages) > MAX_PAGES:
            raise InvalidPdfLayout("PDF exceeds 1,000 pages")
        yield reader


def _clean(text: str) -> str:
    visible = "".join(
        char for char in text
        if char.isspace() or (unicodedata.category(char) not in {"Cc", "Cs"} and char not in "\ufffe\uffff")
    )
    return " ".join(visible.split())


def _han(char: str) -> bool:
    return bool(char) and (
        "\u3400" <= char <= "\u9fff" or "\uf900" <= char <= "\ufaff" or "\U00020000" <= char <= "\U000323af"
    )


def _join_separator(left: str, right: str, language: str) -> str:
    if language == "zh" and (
        (_han(left[-1]) and _han(right[0]))
        or left[-1] in "，、。！？；：…“‘「『（《〈【”’」』）》〉】"
        or right[0] in "，、。！？；：….”’」』）》〉】“‘「『（《〈【"
    ):
        return ""
    if left.endswith(("-", "‐", "\u00ad")) and right[0].islower():
        return ""
    return " "


def _join(left: _Block, right: _Block, language: str) -> None:
    separator = _join_separator(left.text, right.text, language)
    offset = len(left.text) + len(separator)
    left.text += separator + right.text
    left.spans.extend(_Span(span.start + offset, span.end + offset, span.style) for span in right.spans)
    left.uncertain |= right.uncertain
    left.end_box = right.end_box or right.box
    left.end_page = right.end_page or right.page


def _style_ranges(styled_positions: dict[str, list[int]], text: str) -> list[_Span]:
    spans = []
    for style, positions in styled_positions.items():
        if not positions:
            continue
        start = previous = positions[0]
        for position in positions[1:]:
            if position > previous + 1 and not text[previous + 1:position].isspace():
                spans.append(_Span(start, previous + 1, style))
                start = position
            previous = position
        spans.append(_Span(start, previous + 1, style))
    return sorted(spans, key=lambda span: (span.start, span.end, span.style))


def _mode_float(values, default=0) -> float:
    weights = Counter()
    for value, weight in values:
        if value > 0:
            weights[round(value * 2) / 2] += weight
    return weights.most_common(1)[0][0] if weights else default


def _table_block(
    page: int, box: _Box, raw_rows: list[list[str]], header: bool, *, uncertain: bool,
) -> _Block | None:
    if not raw_rows or not raw_rows[0]:
        return None
    width = max(map(len, raw_rows))
    if width * len(raw_rows) > MAX_TABLE_CELLS:
        raise InvalidPdfLayout("PDF table exceeds layout limits")
    grid = [row + [""] * (width - len(row)) for row in raw_rows]
    text = "\n".join(" | ".join(cell for cell in row if cell) for row in grid if any(row))
    if not text:
        return None
    columns = grid[0] if header else [""] * width
    rows = grid[1:] if header else grid
    return _Block(page, text, box, role="table", uncertain=uncertain, columns=columns, rows=rows)


def _plumber_styles(page) -> tuple[list[_Box], list[_Box]]:
    highlights, frames = [], []
    for annotation in page.annots or []:
        subtype = annotation.get("data", {}).get("Subtype")
        if getattr(subtype, "name", None) == "Highlight" and all(
            field in annotation for field in ("x0", "top", "x1", "bottom")
        ):
            highlights.append(_Box(*(annotation[field] for field in ("x0", "top", "x1", "bottom"))))
    for rect in page.rects:
        box = _Box(*(rect[field] for field in ("x0", "top", "x1", "bottom")))
        width, height = box.right - box.left, box.bottom - box.top
        color = rect.get("non_stroking_color")
        if rect.get("fill") and isinstance(color, (tuple, list)) and len(color) == 3:
            if color[0] > .8 and color[1] > .8 and color[2] < .65 and height <= 42:
                highlights.append(box)
        if 50 < width < page.width * .8 and 25 < height < page.height * .7:
            frames.append(box)
    return highlights, frames


def _plumber_line(page: int, glyphs: list[dict], highlights: list[_Box]) -> _Block | None:
    text = []
    positions: dict[str, list[int]] = defaultdict(list)
    previous = None
    pending_space = False
    for glyph in glyphs:
        word = _clean(glyph["text"])
        if not word:
            pending_space |= glyph["text"].isspace()
            continue
        if previous is not None:
            gap = glyph["x0"] - previous["x1"]
            threshold = 0.23 * min(previous["size"], glyph["size"])
            if pending_space or (gap > threshold and not (_han(text[-1]) and _han(word[0]))):
                text.append(" ")
        start = len(text)
        text.extend(word)
        font = glyph.get("fontname") or ""
        box = _Box(*(glyph[field] for field in ("x0", "top", "x1", "bottom")))
        if _STRONG_FONT.search(font):
            positions["strong"].extend(range(start, len(text)))
        if _EM_FONT.search(font):
            positions["em"].extend(range(start, len(text)))
        if any(highlight.contains_center(box) for highlight in highlights):
            positions["mark"].extend(range(start, len(text)))
        previous = glyph
        pending_space = False
    if not text:
        return None
    box = _Box(min(g["x0"] for g in glyphs), min(g["top"] for g in glyphs),
               max(g["x1"] for g in glyphs), max(g["bottom"] for g in glyphs))
    size = _mode_float((glyph["size"], len(glyph["text"])) for glyph in glyphs)
    value = "".join(text)
    return _Block(page, value, box, size, spans=_style_ranges(positions, value))


def _plumber_lines(page: int, glyphs: list[dict], highlights: list[_Box], tables: list[_Block]) -> list[_Block]:
    rows = []
    glyphs = sorted(
        (g for g in glyphs if not any(table.box.contains_center(_Box(g["x0"], g["top"], g["x1"], g["bottom"])) for table in tables)),
        key=lambda g: ((g["top"] + g["bottom"]) / 2, g["x0"]),
    )
    center = float("-inf")
    for glyph in glyphs:
        midpoint = (glyph["top"] + glyph["bottom"]) / 2
        if midpoint - center > 3:
            rows.append([])
            center = midpoint
        rows[-1].append(glyph)
    lines = []
    for row in rows:
        run = []
        for glyph in sorted(row, key=lambda g: g["x0"]):
            if run and glyph["x0"] - run[-1]["x1"] > max(18, min(glyph["size"], run[-1]["size"]) * 2):
                line = _plumber_line(page, run, highlights)
                if line:
                    lines.append(line)
                run = []
            run.append(glyph)
        line = _plumber_line(page, run, highlights)
        if line:
            lines.append(line)
    return lines


def _plumber_tables(page, page_number: int) -> list[_Block]:
    tables = []
    for table in page.find_tables():
        if len(table.rows) < 2 or max(len(row.cells) for row in table.rows) < 2:
            continue
        if len(table.rows) * max(len(row.cells) for row in table.rows) > MAX_TABLE_CELLS:
            raise InvalidPdfLayout("PDF table exceeds layout limits")
        rows = [[_clean(cell or "") for cell in row] for row in table.extract()]
        if sum(any(row) for row in rows) < 2:
            continue
        # A ruled grid supplies structure even when it lacks a dependable header cue.
        first_row_boxes = [_Box(*cell) for cell in table.rows[0].cells if cell]
        first_row_letters = [glyph for glyph in page.chars if glyph["text"].isalpha() and any(
            box.contains_center(_Box(glyph["x0"], glyph["top"], glyph["x1"], glyph["bottom"]))
            for box in first_row_boxes
        )]
        header = bool(first_row_letters) and all(_STRONG_FONT.search(glyph.get("fontname") or "") for glyph in first_row_letters)
        block = _table_block(page_number, _Box(*table.bbox), rows, header, uncertain=True)
        if block:
            tables.append(block)
    return tables


def _plumber_pages(data: bytes) -> dict[int, _Page]:
    import pdfplumber

    pages = {}
    size = 0
    with pdfplumber.open(io.BytesIO(data)) as document:
        for number, native in enumerate(document.pages, start=1):
            highlights, frames = _plumber_styles(native)
            page = native.dedupe_chars(tolerance=1)
            size += sum(len(glyph["text"]) for glyph in page.chars)
            if size > MAX_TEXT:
                raise InvalidPdfLayout("PDF extracted text exceeds limits")
            tables = _plumber_tables(page, number)
            lines = _plumber_lines(number, page.chars, highlights, tables)
            body = [line for line in lines if len(line.text) >= 14 and .08 < line.box.center_y / native.height < .92]
            body = body or lines
            body_size = _mode_float((line.size, len(line.text)) for line in body)
            typical = [line for line in body if abs(line.size - body_size) <= 1]
            body_left = min((line.box.left for line in typical), default=0)
            pages[number] = _Page(native.width, native.height, lines + tables, body_size, body_left, frames)
            native.close()
    return pages


def _edge(block: _Block, page: _Page) -> str:
    if block.box is None:
        return ""
    fraction = block.box.center_y / page.height
    if fraction <= .085:
        return "top"
    if fraction >= .915:
        return "bottom"
    return ""


def _number(text: str) -> tuple[str, int] | None:
    match = _PAGE_NUM.fullmatch(text)
    if not match:
        return None
    token = unicodedata.normalize("NFKC", match.group(1)).upper()
    if token.isdecimal():
        return "decimal", int(token)
    if not _ROMAN.fullmatch(token):
        return None
    roman = dict(zip("IVXLCDM", (1, 5, 10, 50, 100, 500, 1000)))
    values = [roman[char] for char in token]
    return "roman", sum(-value if next_value > value else value for value, next_value in zip(values, values[1:] + [0]))


def _mark_furniture(blocks: list[_Block], pages: dict[int, _Page]) -> None:
    recurring = defaultdict(list)
    pagination = defaultdict(list)
    for block in blocks:
        page = pages[block.page]
        edge = _edge(block, page)
        if not edge or block.role in {"table", "footnote", "caption", "sidebar"} or len(block.text) > 120:
            continue
        text = _clean(unicodedata.normalize("NFKC", block.text))
        if _PAGE_LABEL.fullmatch(text):
            block.role = "artifact"
            continue
        if page.body_size and block.size > page.body_size * 1.20:
            continue
        horizontal_band = round(block.box.center_x / page.width * 6)
        vertical_band = round(block.box.center_y / page.height * 35)
        number = _number(text)
        if number:
            script, value = number
            pagination[(edge, vertical_band, script, value - block.page)].append(block)
        else:
            normalized = re.sub(r"\s*[|│]\s*\d+\s*$", "", text.casefold())
            recurring[(edge, horizontal_band, vertical_band, normalized)].append(block)
    for group in (*recurring.values(), *pagination.values()):
        if len({block.page for block in group}) >= 2:
            for block in group:
                block.role = "artifact"


def _classify(block: _Block, page: _Page, *, native_lines: bool) -> None:
    if block.role in {"artifact", "table", "caption", "footnote", "list"}:
        return
    text, box = block.text, block.box
    short = len(text) <= 125 and not _SENTENCE_END.search(text)
    relative_size = block.size / page.body_size if page.body_size and block.size else 1
    chapter_label = _CHAPTER.match(text)
    chapter_tail = text[chapter_label.end():].lstrip() if chapter_label else ""
    chapter = bool(chapter_label) and len(text) <= 125 and (
        not chapter_tail or chapter_tail[0] in ":：.–—-"
        or block.role in {"heading", "subheading"} or relative_size >= 1.22
    )
    standalone_number = _number(text) and short and box is not None and .065 < box.center_y / page.height < .40
    if chapter or (standalone_number and (relative_size >= 1.30 or block.role == "heading")):
        block.role = "chapter"
        block.uncertain = not chapter
    elif _CAPTION.match(text) and len(text) <= 220 and (relative_size < 1.25 or block.role == "caption"):
        block.role = "caption"
        block.uncertain = native_lines
    elif (_edge(block, page) == "bottom" or (box is not None and box.center_y > page.height * .75)) and relative_size < .94 and _NOTE.match(text):
        block.role = "footnote"
        block.uncertain = native_lines
    elif _SIDEBAR.match(text) or (box is not None and any(frame.contains_center(box) for frame in page.frames)):
        block.role = "sidebar"
        block.uncertain = True
    elif block.role in {"heading", "subheading"}:
        if _NUMBERED_SUBHEADING.match(text):
            block.role = "subheading"
        elif block.role == "heading":
            block.uncertain = True
    elif short and (relative_size >= 1.15 or _NUMBERED_SUBHEADING.match(text)):
        block.role = "heading" if relative_size >= 1.48 and not _NUMBERED_SUBHEADING.match(text) else "subheading"
        block.uncertain = True
    elif _LIST.match(text):
        block.role = "list"
    elif box is not None and len(text) >= 8 and box.left > page.body_left + max(24, page.body_size * 2):
        if text[0] in '"“‘「『《' or (box.right - box.left < page.width * .61 and relative_size < .94):
            block.role = "quote"
            block.uncertain = True


def _page_order(page: _Page, blocks: list[_Block]) -> list[_Block]:
    def key(block):
        return block.box.top, block.box.left

    lines = [block for block in blocks if block.role in {"paragraph", "list", "quote"} and len(block.text) >= 14]
    split = None
    best = 0
    for index in range(8, 17):
        divider = page.width * index / 24
        left = [line for line in lines if line.box.right <= divider]
        right = [line for line in lines if line.box.left >= divider]
        if min(len(left), len(right)) < 2:
            continue
        if min(left[-1].box.bottom, right[-1].box.bottom) < max(left[0].box.top, right[0].box.top):
            continue
        first = max(left[0].box.top, right[0].box.top)
        last = min(left[-1].box.bottom, right[-1].box.bottom)
        crossings = sum(first <= line.box.center_y <= last and line.box.left < divider < line.box.right for line in lines)
        score = min(len(left), len(right)) - crossings * 2
        if score > best:
            best, split = score, divider
    if split is None:
        return sorted(blocks, key=key)

    ordered, left_band, right_band = [], [], []
    for block in sorted(blocks, key=key):
        if block.role == "artifact" or block.box.left < split < block.box.right:
            ordered.extend(left_band)
            ordered.extend(right_band)
            left_band.clear()
            right_band.clear()
            ordered.append(block)
        elif block.box.right <= split:
            left_band.append(block)
        else:
            right_band.append(block)
    return ordered + left_band + right_band


def _can_wrap_line(left: _Block, right: _Block, page: _Page) -> bool:
    if left.role not in {"paragraph", "quote", "list", "footnote", "sidebar"}:
        return False
    if (left.role != right.role and right.role != "paragraph") or right.role == "list":
        return False
    if right.role == "footnote" and _NOTE.match(right.text):
        return False
    end = left.end_box or left.box
    current = right.box
    size = max(8, left.size, right.size, page.body_size)
    y_gap = current.top - end.bottom
    if not -size * .18 <= y_gap <= size * .92 or current.top <= end.top:
        return False
    if left.size and right.size and abs(left.size - right.size) > size * .24:
        return False
    x_change = current.left - end.left
    if left.role == "list" and right.role == "paragraph":
        return -size * .3 <= x_change <= size * 2.2
    if x_change > size * .80 or x_change < -size * 3.6:
        return False
    return True


def _fallback_blocks(pages: dict[int, _Page], language: str) -> list[_Block]:
    blocks = [block for page in pages.values() for block in page.blocks]
    _mark_furniture(blocks, pages)
    for page in pages.values():
        for block in page.blocks:
            _classify(block, page, native_lines=True)
    ordered = []
    for page in pages.values():
        page.blocks.sort(key=lambda block: block.box.top)
        page_order = _page_order(page, page.blocks)
        for block in page_order:
            if ordered and ordered[-1].page == block.page and _can_wrap_line(ordered[-1], block, page):
                _join(ordered[-1], block, language)
            else:
                ordered.append(block)
    return ordered


def _can_wrap_page(left: _Block, right: _Block, pages: dict[int, _Page], language: str) -> bool:
    previous_page = left.end_page or left.page
    if left.role != "paragraph" or right.role != "paragraph" or previous_page + 1 != right.page:
        return False
    end = left.end_box or left.box
    start = right.box
    if end is None or start is None or _SENTENCE_END.search(left.text):
        return False
    old, new = pages[previous_page], pages[right.page]
    if end.bottom < old.height * .72 or start.top > new.height * .25:
        return False
    if new.body_size and start.left > new.body_left + new.body_size * .90:
        return False
    first = right.text[0]
    return _han(first) if language == "zh" else first.islower()


def _join_pages(blocks: list[_Block], pages: dict[int, _Page], language: str) -> list[_Block]:
    joined = []
    preceding = None
    for block in blocks:
        # Furniture and small source notes can sit physically between two halves of a paragraph.
        if block.role in {"artifact", "footnote"}:
            joined.append(block)
            continue
        if preceding and _can_wrap_page(preceding, block, pages, language):
            _join(preceding, block, language)
        else:
            joined.append(block)
            preceding = block
    return joined


def _model_path() -> Path | None:
    configured = os.environ.get("OPENSHELF_DOCLING_MODELS")
    defaults = (Path(sys.prefix) / "models", Path(__file__).resolve().parents[4] / ".venv-pdf" / "models",
                Path.home() / ".cache" / "docling" / "models")
    for path in (Path(configured).expanduser(),) if configured else defaults:
        if str(path).startswith(("\\\\", "//")):
            continue
        layout_names = ("docling-project--docling-layout-heron", "ds4sd--docling-layout-heron")
        table_names = (path / "docling-project--docling-models", path / "ds4sd--docling-models", path)
        layout_available = any(
            all((path / folder / filename).is_file() for filename in ("config.json", "preprocessor_config.json", "model.safetensors"))
            for folder in layout_names
        )
        table_available = any(
            all((folder / "model_artifacts/tableformer/accurate" / filename).is_file()
                for filename in ("tm_config.json", "tableformer_accurate.safetensors"))
            for folder in table_names
        )
        if layout_available and table_available:
            return path.resolve()
    return None


@contextmanager
def _offline_docling():
    # Set these before Docling can load the libraries that read them at import.
    keys = ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE")
    with _DOCLING_LOCK:
        previous = {key: os.environ.get(key) for key in keys}
        os.environ.update(dict.fromkeys(keys, "1"))
        try:
            yield
        finally:
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value


def _docling_box(bbox, height: float) -> _Box:
    position = bbox.to_top_left_origin(height)
    return _Box(min(position.l, position.r), min(position.t, position.b),
                max(position.l, position.r), max(position.t, position.b))


def _covered_lines(page: _Page, box: _Box) -> list[_Block]:
    return sorted(
        (line for line in page.blocks if line.role != "table" and box.contains_center(line.box, 2)),
        key=lambda line: (line.box.top, line.box.left),
    )


def _docling_spans(text: str, lines: list[_Block], formatting) -> list[_Span]:
    target = [index for index, char in enumerate(text) if not char.isspace()]
    source = []
    for line in lines:
        for position, char in enumerate(line.text):
            if not char.isspace():
                source.append((char, position, line.spans))
    styled: dict[str, list[int]] = defaultdict(list)
    if "".join(source_char for source_char, _, _ in source) == "".join(text[index] for index in target):
        for target_index, (_, source_index, spans) in zip(target, source):
            for span in spans:
                if span.start <= source_index < span.end:
                    styled[span.style].append(target_index)
    for style, attribute in (("strong", "bold"), ("em", "italic")):
        if not styled[style] and getattr(formatting, attribute, False):
            styled[style].extend(target)
    return _style_ranges(styled, text)


def _docling_text(text: str, language: str) -> str:
    if language == "zh":
        # Docling can insert an ASCII space between native CJK line segments.
        words = text.split()
        if not words:
            return ""
        parts = [words[0]]
        for left, right in zip(words, words[1:]):
            parts.extend((_join_separator(left, right, language), right))
        return _clean("".join(parts))
    return _clean(text)


def _docling_table(item, page: int, box: _Box) -> _Block | None:
    rows, columns = item.data.num_rows, item.data.num_cols
    if rows <= 0 or columns <= 0:
        return None
    if rows * columns > MAX_TABLE_CELLS:
        raise InvalidPdfLayout("PDF table exceeds layout limits")
    grid = [[""] * columns for _ in range(rows)]
    header = False
    for cell in item.data.table_cells:
        row, column = cell.start_row_offset_idx, cell.start_col_offset_idx
        if 0 <= row < rows and 0 <= column < columns:
            grid[row][column] = _clean(cell.text)
            header |= row == 0 and cell.column_header
    return _table_block(page, box, grid, header and rows > 1, uncertain=False)


def _docling_role(item, label: str) -> str:
    if label in {"page_header", "page_footer"}:
        return "artifact"
    if label == "list_item":
        return "list"
    if label in {"section_header", "title"}:
        return "heading" if getattr(item, "level", 1) == 1 else "subheading"
    if label in {"footnote", "caption"}:
        return label
    if item.content_layer.value == "notes":
        return "sidebar"
    return "paragraph"


def _docling_blocks(document, pages: dict[int, _Page], language: str, content_layers) -> list[_Block]:
    for number, page in document.pages.items():
        if number not in pages:
            pages[number] = _Page(page.size.width, page.size.height)
    blocks = []
    coverage = defaultdict(list)
    for item, _ in document.iterate_items(included_content_layers=content_layers):
        provenance = getattr(item, "prov", [])
        if not provenance:
            continue
        locations = [
            (prov.page_no, _docling_box(prov.bbox, document.pages[prov.page_no].size.height))
            for prov in provenance if prov.page_no in document.pages
        ]
        if not locations:
            continue
        number, box = locations[0]
        label = item.label.value
        if label == "table":
            block = _docling_table(item, number, box)
            if block:
                blocks.append(block)
                for page_number, region in locations:
                    coverage[page_number].append(region)
            continue
        raw_text = getattr(item, "text", "")
        text = _docling_text(raw_text, language)
        if not text:
            continue
        role = _docling_role(item, label)
        marker = _clean(getattr(item, "marker", ""))
        if role == "list" and marker and not _LIST.match(text) and not text.startswith(marker):
            text = marker + " " + text
        lines = [line for page_number, region in locations for line in _covered_lines(pages[page_number], region)]
        size = _mode_float((line.size, len(line.text)) for line in lines)
        if role == "artifact":
            page = pages[number]
            if not _edge(_Block(number, text, box), page):
                role = "paragraph"
            if page.body_size and size > page.body_size * 1.22:
                role = "heading" if _CHAPTER.match(text) or _number(text) else "paragraph"
        if label == "page_footer" and _NOTE.match(text) and len(text) > 5:
            role = "footnote"
        block = _Block(
            number, text, box, size, role, spans=_docling_spans(text, lines, getattr(item, "formatting", None)),
            end_box=locations[-1][1], end_page=locations[-1][0],
        )
        blocks.append(block)
        for page_number, region in locations:
            coverage[page_number].append(region)

    # Native glyph text outside model regions is still source content. Insert it
    # near its geometric position while keeping Docling's order for known regions.
    for page_number, page in pages.items():
        missing = [line for line in page.blocks if not any(box.contains_center(line.box, 3) for box in coverage[page_number])]
        for line in sorted(missing, key=lambda item: (item.box.top, item.box.left)):
            if any(block.page == page_number and block.text == line.text and block.box.contains_center(line.box, 12) for block in blocks):
                continue
            line = replace(line, uncertain=True)
            next_index = next((index for index, block in enumerate(blocks) if block.page > page_number or
                               (block.page == page_number and block.box.top > line.box.top)), len(blocks))
            blocks.insert(next_index, line)

    _mark_furniture(blocks, pages)
    for block in blocks:
        _classify(block, pages[block.page], native_lines=False)
    return _docling_reflow(blocks, pages, language)


def _docling_reflow(blocks: list[_Block], pages: dict[int, _Page], language: str) -> list[_Block]:
    upper, lower, content = defaultdict(list), defaultdict(list), defaultdict(list)
    for block in blocks:
        page = pages[block.page]
        edge = _edge(block, page)
        if block.role == "artifact" and edge:
            (upper if edge == "top" else lower)[block.page].append(block)
            continue
        ordered = content[block.page]
        if ordered and block.role == ordered[-1].role == "paragraph":
            previous = ordered[-1]
            end = previous.end_box or previous.box
            if (previous.end_page or previous.page) == block.page and _can_wrap_line(previous, block, page):
                indent_wrap = block.box.left < end.left - max(4, .65 * page.body_size)
                if indent_wrap or not _SENTENCE_END.search(previous.text):
                    _join(previous, block, language)
                    continue
        ordered.append(block)
    return [
        block for number in sorted(pages)
        for group in (upper[number], content[number], lower[number]) for block in group
    ]


def _run_docling(data: bytes, artifacts: Path, pages: dict[int, _Page], language: str) -> list[_Block]:
    with _offline_docling():
        from docling.datamodel.base_models import DocumentStream, InputFormat
        from docling.datamodel.pipeline_options import AcceleratorDevice, AcceleratorOptions, PdfPipelineOptions, TableFormerMode
        from docling.document_converter import DocumentConverter, PdfFormatOption
        from docling_core.types.doc import ContentLayer

        options = PdfPipelineOptions(
            artifacts_path=artifacts,
            accelerator_options=AcceleratorOptions(device=AcceleratorDevice.CPU, num_threads=4),
            do_ocr=False,
            do_table_structure=True,
            enable_remote_services=False,
            allow_external_plugins=False,
            do_code_enrichment=False,
            do_formula_enrichment=False,
            do_picture_classification=False,
            do_picture_description=False,
            generate_page_images=False,
            generate_picture_images=False,
        )
        options.table_structure_options.mode = TableFormerMode.ACCURATE
        if hasattr(options, "heading_hierarchy_options"):
            options.heading_hierarchy_options.enabled = True
        converter = DocumentConverter(
            allowed_formats=[InputFormat.PDF],
            format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=options)},
        )
        result = converter.convert(
            DocumentStream(name="source.pdf", stream=io.BytesIO(data)),
            max_file_size=MAX_BYTES, max_num_pages=MAX_PAGES,
        )
        if result.status.value != "success":
            return []
        layers = {ContentLayer.BODY, ContentLayer.FURNITURE}
        if hasattr(ContentLayer, "NOTES"):
            layers.add(ContentLayer.NOTES)
        return _docling_blocks(result.document, pages, language, layers)


def _plain_blocks(reader, language: str) -> list[_Block]:
    blocks = []
    size = 0
    for number, page in enumerate(reader.pages, start=1):
        contents = page.get_contents()
        if contents is not None and len(contents.get_data()) > MAX_BYTES:
            raise InvalidPdfLayout("PDF page content exceeds limits")
        text = page.extract_text() or ""
        size += len(text)
        if size > MAX_TEXT:
            raise InvalidPdfLayout("PDF extracted text exceeds limits")
        current = None
        for raw_line in text.splitlines():
            line = _clean(raw_line)
            if not line:
                current = None
                continue
            block = _Block(number, line, uncertain=True)
            if _PAGE_LABEL.fullmatch(line):
                block.role = "artifact"
            else:
                _classify(block, _Page(0, 0), native_lines=True)
            if current and current.role == block.role == "paragraph":
                _join(current, block, language)
            else:
                blocks.append(block)
                current = block
    return blocks


def _serialize(blocks: list[_Block], count: int, engine: str) -> dict:
    if sum(len(block.text) for block in blocks) > MAX_TEXT:
        raise InvalidPdfLayout("PDF extracted text exceeds limits")
    if not any(block.role != "artifact" and any(char.isalnum() for char in block.text) for block in blocks):
        raise InvalidPdfLayout("PDF has no extractable text; scanned PDFs require OCR")
    result = []
    for index, block in enumerate(blocks, start=1):
        output = {
            "id": f"pdf-p{block.page:04}-b{index:06}", "page": block.page,
            "role": block.role, "text": block.text, "uncertain": block.uncertain,
        }
        if block.spans:
            output["spans"] = [{"start": span.start, "end": span.end, "style": span.style} for span in block.spans]
        if block.columns is not None and block.rows is not None:
            output.update(columns=block.columns, rows=block.rows)
        result.append(output)
    return {"pages": count, "engine": engine, "blocks": result}


def analyze_pdf(data: bytes, language: str) -> dict:
    """Read an original without OCR, remote services, or model downloads."""
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_BYTES:
        raise InvalidPdfLayout("PDF must be between 1 byte and 16 MiB")
    if b"%PDF-" not in data[:1024]:
        raise InvalidPdfLayout("file is not a PDF")
    if language not in {"en", "zh"}:
        raise InvalidPdfLayout("unsupported PDF language")
    try:
        with _pdf_reader(data) as reader:
            count = len(reader.pages)
            try:
                pages = _plumber_pages(data)
            except InvalidPdfLayout:
                raise
            except Exception:
                pages = {}
            model_path = _model_path()
            if model_path is not None:
                try:
                    blocks = _run_docling(data, model_path, pages.copy(), language)
                except InvalidPdfLayout:
                    raise
                except Exception:
                    blocks = []
                if any(block.role != "artifact" for block in blocks):
                    return _serialize(_join_pages(blocks, pages or _page_sizes(reader), language), count, "docling")
            if any(page.blocks for page in pages.values()):
                blocks = _fallback_blocks(pages, language)
                if any(block.role != "artifact" for block in blocks):
                    return _serialize(_join_pages(blocks, pages, language), count, "pdfplumber")
            return _serialize(_plain_blocks(reader, language), count, "pypdf")
    except InvalidPdfLayout:
        raise
    except Exception as exc:
        raise InvalidPdfLayout("could not read PDF text within resource limits") from exc


def _page_sizes(reader) -> dict[int, _Page]:
    return {
        number: _Page(float(page.mediabox.width), float(page.mediabox.height))
        for number, page in enumerate(reader.pages, start=1)
    }
