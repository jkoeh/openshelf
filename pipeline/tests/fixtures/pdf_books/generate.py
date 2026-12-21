"""Generate deterministic English and Chinese text PDFs for local integration tests."""

import argparse
import os
from pathlib import Path

from reportlab.lib.pagesizes import letter
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas


LEFT = 66
WIDTH, HEIGHT = letter
LINE_HEIGHT = 20

EN_HEADER = "The Tidal Notebook"
ZH_HEADER = "潮汐手记"
EN_SUBHEADING = "At the Tide Gate"
ZH_SUBHEADING = "在潮门边"
EN_EMPHASIS = "blue lantern"
EN_ITALICS = "still water"
ZH_EMPHASIS = "蓝色提灯"

EN_PAGE_JOIN = (
    "At dusk Mira left a folded chart at the gate so that",
    "the next keeper could read the depth marks before sunrise.",
)
ZH_PAGE_JOIN = (
    "天色暗下来以后，她把折好的水图留在门边，想让接班人",
    "清早就能读懂刻在木桩上的水位线。",
)
EN_TABLE = (("Marker", "Depth"), ("North post", "Three feet"), ("South post", "Two feet"))
ZH_TABLE = (("标记", "水深"), ("北桩", "三尺"), ("南桩", "两尺"))


def _chinese_fonts() -> tuple[str, str]:
    fonts = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    regular = os.environ.get("OPENSHELF_PDF_TEST_CJK_FONT")
    bold = os.environ.get("OPENSHELF_PDF_TEST_CJK_BOLD_FONT")
    if regular:
        pdfmetrics.registerFont(TTFont("FixtureCJK", regular))
        if bold:
            pdfmetrics.registerFont(TTFont("FixtureCJK-Bold", bold))
        return "FixtureCJK", "FixtureCJK-Bold" if bold else "FixtureCJK"
    if (fonts / "msyh.ttc").is_file() and (fonts / "msyhbd.ttc").is_file():
        pdfmetrics.registerFont(TTFont("FixtureCJK", str(fonts / "msyh.ttc")))
        pdfmetrics.registerFont(TTFont("FixtureCJK-Bold", str(fonts / "msyhbd.ttc")))
        return "FixtureCJK", "FixtureCJK-Bold"
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    return "STSong-Light", "STSong-Light"


def _furniture(pdf: Canvas, header: str, page: int, font: str) -> None:
    pdf.setFont(font, 9)
    pdf.drawCentredString(WIDTH / 2, HEIGHT - 38, header)
    pdf.drawCentredString(WIDTH / 2, 28, str(page))


def _heading(pdf: Canvas, text: str, y: int, font: str, size: int) -> None:
    pdf.setFont(font, size)
    pdf.drawString(LEFT, y, text)


def _paragraph(pdf: Canvas, lines: tuple[str, ...], y: int, font: str, *, indent: bool = True) -> None:
    pdf.setFont(font, 12)
    for index, line in enumerate(lines):
        x = LEFT + 20 if index == 0 and indent else LEFT
        pdf.drawString(x, y - LINE_HEIGHT * index, line)


def _styled_line(pdf: Canvas, segments: tuple[tuple[str, str], ...], y: int) -> None:
    line = pdf.beginText(LEFT + 20, y)
    for text, font in segments:
        line.setFont(font, 12)
        line.textOut(text)
    pdf.drawText(line)


def _table(pdf: Canvas, rows: tuple[tuple[str, str], ...], font: str, bold: str) -> None:
    top = 588
    cell_width = 146
    row_height = 27
    left = LEFT + 20
    bottom = top - row_height * len(rows)
    pdf.setLineWidth(0.7)
    for column in range(3):
        x = left + column * cell_width
        pdf.line(x, bottom, x, top)
    for boundary in range(len(rows) + 1):
        y = top - row_height * boundary
        pdf.line(left, y, left + 2 * cell_width, y)
    for row, cells in enumerate(rows):
        pdf.setFont(bold if row == 0 else font, 12)
        for column, cell in enumerate(cells):
            pdf.drawString(left + column * cell_width + 10, top - row * row_height - 18, cell)


def _english(path: Path) -> None:
    regular, bold, italic = "Times-Roman", "Times-Bold", "Times-Italic"
    pdf = Canvas(str(path), pagesize=letter, invariant=True)
    pdf.setTitle(EN_HEADER)
    _furniture(pdf, EN_HEADER, 1, regular)
    _heading(pdf, "Chapter 1", 689, bold, 26)
    _paragraph(pdf, (
        "Mira kept a handwritten record of the small harbor. Every morning she walked from the",
        "stone steps to the crooked post. She listened for the ferry bell and counted the birds on",
        "the railing. If the wind was loud, she wrote the date twice so she would remember it.",
    ), 643, regular)
    _heading(pdf, EN_SUBHEADING, 554, "Times-BoldItalic", 16)
    _styled_line(pdf, (
        ("She held the ", regular), (EN_EMPHASIS, bold), (" over the ", regular),
        (EN_ITALICS, italic), (", then marked the tide in her book.", regular),
    ), 519)
    _paragraph(pdf, (
        "A narrow gate separated the harbor from a patch of reeds. The gate had no lock, but the",
        "hinge took both hands to move. Mira rested the notebook against her elbow while she",
        "listened to the water passing between the boards. It made a low, even sound.",
    ), 480, regular)
    _paragraph(pdf, (
        "At midday the ferry captain left a basket beside the steps. Mira took it to the shed and",
        "opened it on the workbench. Inside were three coils of string, a chipped blue cup, and a",
        "piece of wood with a row of careful notches. She copied the notches onto the next page",
        "of her notebook. After each one, she left room to write down a second measurement.",
        "When afternoon came, she took the basket back to the steps. The captain had already",
        "left, so she covered the basket with an old cloth and tied the corners to the handle.",
    ), 399, regular)
    _paragraph(pdf, (
        "The gatekeeper arrived with a roll of paper and a pencil. Together they drew the little",
        "stones at the foot of the gate. They went back twice to check where the stones ended",
        "and where the mud began. The pencil became dull, and they took turns sharpening it",
        "with a small blade. They kept the shavings in the cup so the wind could not take them.",
    ), 246, regular)
    _paragraph(pdf, (
        "By evening, the ferry had crossed again and the lamps on the far side were visible.",
        "Mira measured each mark one final time. She compared the values with her notebook",
        "and copied the results in the margin, leaving a clean line beneath the last number.",
        EN_PAGE_JOIN[0],
    ), 142, regular)
    pdf.showPage()

    _furniture(pdf, EN_HEADER, 2, regular)
    _paragraph(pdf, (EN_PAGE_JOIN[1],), 708, regular, indent=False)
    _paragraph(pdf, (
        "The ferry stayed at its mooring until the rain eased. Mira checked the rope by the steps",
        "and found a loose knot near the lantern. She retied it slowly, watching the motion of the",
        "boat so there would still be enough slack. Then she closed the notebook and took it home.",
    ), 668, regular)
    pdf.showPage()

    _furniture(pdf, EN_HEADER, 3, regular)
    _heading(pdf, "Chapter 2", 689, bold, 26)
    _paragraph(pdf, (
        "The channel was shallow the following morning. Mira recorded both measurements in a",
        "small grid so that the two posts would be easy to compare.",
    ), 643, regular)
    _table(pdf, EN_TABLE, regular, bold)
    _paragraph(pdf, (
        "By noon the ferry had started again. Mira turned the page and drew the new shoreline.",
    ), 467, regular)
    pdf.save()


def _chinese(path: Path) -> None:
    regular, bold = _chinese_fonts()
    pdf = Canvas(str(path), pagesize=letter, invariant=True)
    pdf.setTitle(ZH_HEADER)
    _furniture(pdf, ZH_HEADER, 1, regular)
    _heading(pdf, "第一章", 689, bold, 26)
    _paragraph(pdf, (
        "阿岚每天都在薄薄的笔记本上记下港口的情形。清早，她从石阶一路走到歪木桩旁。",
        "她听渡船的铃声，也数一数栏杆上的水鸟。碰到风大的日子，她就把日期写两遍。",
        "下次翻到这一页，即使记不起铃响了几次，她也能想起那天的风。",
    ), 643, regular)
    _heading(pdf, ZH_SUBHEADING, 554, bold, 16)
    _styled_line(pdf, (
        ("她提起", regular), (ZH_EMPHASIS, bold), ("照亮平静的水面，又在本子上记下一行。", regular),
    ), 519)
    _paragraph(pdf, (
        "一道细窄的木门把港湾与芦苇隔开。门上没有锁，合页却要用两只手才能推开。",
        "阿岚把本子夹在胳膊下，站在门边听水缓缓穿过木板，声音平稳得像长长的呼吸。",
    ), 480, regular)
    _paragraph(pdf, (
        "中午，船长在石阶旁放了一只篮子。阿岚把篮子带进小屋，在长桌上慢慢打开。",
        "里面有三卷细绳，一只磕掉了边的蓝杯子，还有一块刻着整齐小痕的旧木板。",
        "她把木板上的刻痕抄在本子上，每一条后面都特意空出一格，可以再写一个数字。",
        "下午她提着篮子回到石阶，船长已经开船走了。她找来一块旧布盖好篮子。",
        "她把布的四个角都系到提手上，看着风从水面吹来，才放心地松开了手。",
    ), 408, regular)
    _paragraph(pdf, (
        "看门人带来一卷纸和一支铅笔。他们一起画出木门底下的小石头，又回到岸边两次，",
        "仔细看石头在哪里结束，软泥又从哪里开始。铅笔钝了，他们就轮流用小刀削尖。",
        "他们把细碎的木屑收在蓝杯子里，免得风吹过来把木屑散到还没画完的纸上。",
    ), 276, regular)
    _paragraph(pdf, (
        "等到傍晚，渡船又渡了一趟，河对岸渐渐亮起几盏灯。阿岚最后量了一遍刻痕，",
        "把数字同本子上的记录一一比较。她将结果写在页边，在最后一个数字下面留出空行。",
        "随后，她折好记着水深的纸，又检查了一遍木桩旁的绳结。",
        ZH_PAGE_JOIN[0],
    ), 142, regular)
    pdf.showPage()

    _furniture(pdf, ZH_HEADER, 2, regular)
    _paragraph(pdf, (ZH_PAGE_JOIN[1],), 708, regular, indent=False)
    _paragraph(pdf, (
        "渡船停在旧石阶附近，等雨势变小才离开。阿岚沿着岸边的绳子摸索过去，",
        "摸到提灯旁有个松动的绳结。她看着船随水面摇动，慢慢把绳结再系牢一些。",
        "等船和岸之间还能留出一段松绳，她才合起本子，从门边的小路走回家。",
    ), 668, regular)
    pdf.showPage()

    _furniture(pdf, ZH_HEADER, 3, regular)
    _heading(pdf, "第二章", 689, bold, 26)
    _paragraph(pdf, (
        "第二天清早，航道里的水很浅。阿岚把两次测量的结果记在同一个小表格里，",
        "这样只要看一眼本子，就能比较两根木桩旁边各有多深的水。",
    ), 643, regular)
    _table(pdf, ZH_TABLE, regular, bold)
    _paragraph(pdf, ("将近中午，渡船又开动了。阿岚翻开新的一页，用铅笔画出沙岸的边缘。",), 467, regular)
    pdf.save()


def generate(directory: Path) -> dict[str, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    paths = {language: directory / f"{language}.pdf" for language in ("en", "zh")}
    _english(paths["en"])
    _chinese(paths["zh"])
    return paths


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    for path in generate(parser.parse_args().directory).values():
        print(path)


if __name__ == "__main__":
    main()
