"""Deterministic, cell-by-cell speech for plain-text article grids."""

from __future__ import annotations

import re
import unicodedata
from decimal import Decimal


SCHEMA = {
    "type": "object",
    "properties": {
        "shape": {"type": "string"},
        "columns": {"type": "array", "items": {"type": "string"}},
        "rows": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["shape", "columns", "rows"],
    "additionalProperties": False,
}

_EN_DIGITS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
_EN_TENS = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split()
_ZH_DIGITS = "零一二三四五六七八九"
_SCALES = ("", "thousand", "million", "billion", "trillion")

_SYMBOLS = {
    "~": ("about", "约"), "∼": ("about", "约"), "≈": ("approximately", "约"),
    "≃": ("approximately", "约"), "±": ("plus or minus", "正负"),
    "+/-": ("plus or minus", "正负"), ">=": ("at least", "大于等于"),
    "≥": ("at least", "大于等于"), "<=": ("at most", "小于等于"),
    "≤": ("at most", "小于等于"), ">": ("greater than", "大于"),
    "<": ("less than", "小于"), "=": ("equals", "等于"), "≠": ("not equal to", "不等于"),
    "+": ("plus", "加"), "-": ("hyphen", "连字符"), "−": ("minus", "减"),
    "_": ("underscore", "下划线"), "/": ("slash", "斜杠"), "\\": ("backslash", "反斜杠"),
    "#": ("number sign", "井号"), "@": ("at sign", "艾特"), "&": ("and", "与"),
    "%": ("percent", "百分比"), "‰": ("per mille", "千分比"),
    "$": ("dollar sign", "美元符号"), "€": ("euro sign", "欧元符号"),
    "£": ("pound sign", "英镑符号"), "¥": ("yen or yuan sign", "日元或人民币符号"),
    "×": ("times", "乘"), "÷": ("divided by", "除以"), "*": ("asterisk", "星号"),
    "°": ("degrees", "度"), "°C": ("degrees Celsius", "摄氏度"),
    "°F": ("degrees Fahrenheit", "华氏度"), "^": ("caret", "脱字符"),
    "|": ("vertical bar", "竖线"), ".": ("point", "点"),
    "–": ("dash", "短划线"), "—": ("dash", "长划线"),
}
_UNITS = {
    "ms": ("millisecond", "毫秒"), "s": ("second", "秒"), "sec": ("second", "秒"),
    "secs": ("second", "秒"), "second": ("second", "秒"), "seconds": ("second", "秒"),
    "min": ("minute", "分钟"), "mins": ("minute", "分钟"),
    "minute": ("minute", "分钟"), "minutes": ("minute", "分钟"),
    "h": ("hour", "小时"), "hr": ("hour", "小时"), "hour": ("hour", "小时"),
    "hours": ("hour", "小时"), "mm": ("millimeter", "毫米"), "cm": ("centimeter", "厘米"),
    "km": ("kilometer", "千米"), "m": ("meter", "米"), "kg": ("kilogram", "千克"),
    "g": ("gram", "克"), "mg": ("milligram", "毫克"),
}
_UNIT_PATTERN = "|".join(sorted(_UNITS, key=len, reverse=True))
_SIGN = r"[+\-−＋－]?"
_NUMBER = r"(?:[0-9０-９]{1,3}(?:[,，][0-9０-９]{3})+|[0-9０-９]+)(?:[.．][0-9０-９]+)?|[.．][0-9０-９]+"
_QUALIFIER = r"(?:\+/-|[~∼≈≃±<>≤≥≠=～]|[<>]=)"
_QUANTITY = rf"{_SIGN}(?:{_NUMBER})"
_RANGE = (
    rf"(?P<first>{_QUANTITY})\s*(?:-|–|—|−|\bto\b|至)\s*(?P<last>{_QUANTITY})"
    rf"(?:\s*(?P<range_unit>{_UNIT_PATTERN}|[%％‰]))?"
)
_QUANTITY_PARTS = re.compile(
    rf"(?:(?P<qualifier>{_QUALIFIER})\s*)?(?P<number>{_QUANTITY})(?:\s*(?P<unit>{_UNIT_PATTERN}|[%％‰]))?",
    re.IGNORECASE,
)
_TOKEN = re.compile(
    rf"(?P<range>{_RANGE})(?![A-Za-z0-9０-９_]|[.．][0-9０-９])"
    rf"|(?<![A-Za-z0-9０-９_.．])(?P<quantity>{_QUANTITY_PARTS.pattern})(?![A-Za-z0-9０-９_]|[.．][0-9０-９])"
    r"|(?P<identifier>[A-Za-z0-9０-９]+(?:[./_+#-][A-Za-z0-9０-９]+)*)"
    r"|(?P<unit_symbol>°[CF])"
    r"|(?P<symbol>\+/-|[<>]=|[-~∼≈≃±<>≤≥≠=+−_\/\\#@&%‰$€£¥×÷*°^|–—～％＋－])",
    re.IGNORECASE,
)
_VERSION = re.compile(r"\b(?:version|build|release|ue)\b|版本|发行版|版本号", re.IGNORECASE)


def _english_under_thousand(number: int) -> str:
    words = []
    if number >= 100:
        words.extend((_EN_DIGITS[number // 100], "hundred"))
    remainder = number % 100
    if remainder >= 20:
        words.append(_EN_TENS[remainder // 10])
        remainder %= 10
    if remainder:
        words.append(_EN_DIGITS[remainder])
    return " ".join(words)


def _chinese_under_ten_thousand(number: int, leading: bool) -> str:
    words = []
    empty_place = False
    for place, unit in ((1000, "千"), (100, "百"), (10, "十"), (1, "")):
        digit, number = divmod(number, place)
        if not digit:
            empty_place |= bool(words)
            continue
        if empty_place:
            words.append("零")
            empty_place = False
        if not (digit == 1 and place == 10 and leading and not words):
            words.append(_ZH_DIGITS[digit])
        words.append(unit)
    return "".join(words)


def _cardinal(digits: str, language: str) -> str:
    if (len(digits) > 1 and digits.startswith("0")) or len(digits) > 15:
        return _digit_words(digits, language)
    number = int(digits)
    if number == 0:
        return "zero" if language == "en" else "零"
    words = []
    if language == "en":
        for scale, unit in reversed(list(enumerate(_SCALES))):
            group, number = divmod(number, 1000 ** scale)
            if group:
                words.extend((_english_under_thousand(group), unit))
        return " ".join(word for word in words if word)
    skipped = False
    for scale, unit in reversed(list(enumerate(("", "万", "亿", "万亿")))):
        group, number = divmod(number, 10000 ** scale)
        if group:
            if words and (skipped or group < 1000):
                words.append("零")
            words.extend((_chinese_under_ten_thousand(group, not words), unit))
            skipped = False
        elif words:
            skipped = True
    return "".join(words)


def _digit_words(digits: str, language: str) -> str:
    names = _EN_DIGITS if language == "en" else _ZH_DIGITS
    return (" " if language == "en" else "").join(names[int(digit)] for digit in digits)


def _spoken_number(number: str, language: str, *, version: bool = False) -> str:
    number = unicodedata.normalize("NFKC", number).replace(",", "").replace("−", "-")
    sign = number[0] if number[0] in "+-" else ""
    if sign:
        number = number[1:]
    whole, separator, fraction = number.partition(".")
    words = _digit_words(whole or "0", language) if version else _cardinal(whole or "0", language)
    if separator:
        point = " point " if language == "en" else "点"
        words += point + _digit_words(fraction, language)
    if sign == "-":
        words = ("negative " if language == "en" else "负") + words
    if sign == "+":
        words = ("positive " if language == "en" else "正") + words
    return words


def _symbol_word(symbol: str, language: str) -> str:
    symbol = unicodedata.normalize("NFKC", symbol)
    if symbol.casefold() in {"°c", "°f"}:
        symbol = symbol.upper()
    return _SYMBOLS[symbol][language == "zh"]


def _quantity_speech(number: str, qualifier: str | None, unit: str | None,
                     language: str, version: bool) -> str:
    words = _spoken_number(number, language, version=version and unit is None)
    if unit:
        unit = unicodedata.normalize("NFKC", unit).lower()
        if unit in {"%", "‰"}:
            if language == "zh":
                sign = words[0] if words[0] in "负正" else ""
                words = sign + ("百分之" if unit == "%" else "千分之") + words[len(sign):]
            else:
                words += " " + _symbol_word(unit, language)
        else:
            english, chinese = _UNITS[unit]
            if language == "en":
                value = Decimal(unicodedata.normalize("NFKC", number).replace(",", "").replace("−", "-"))
                words += " " + english + ("" if abs(value) == 1 else "s")
            else:
                words += chinese
    separator = " " if language == "en" else ""
    return _symbol_word(qualifier, language) + separator + words if qualifier else words


def _spoken_identifier(token: str, language: str) -> str:
    if re.fullmatch(r"[A-Za-z]+(?:-[a-z]+)*", token) or (
        not any(char.isdigit() for char in token) and not any(char in _SYMBOLS for char in token)
    ):
        return token
    words = []
    for character in unicodedata.normalize("NFKC", token):
        if character.isdigit():
            words.append(_digit_words(character, language))
        elif character in _SYMBOLS:
            words.append(_symbol_word(character, language))
        else:
            words.append(character)
    return " ".join(words)


def speak_cell(text: str, language: str, *, header: str = "") -> str:
    """Read values without dropping qualifiers, units, labels or blank positions."""
    if not re.search(r"[^\s\ufeff]", text):
        return "blank" if language == "en" else "空白"
    version = bool(_VERSION.search(header) or _VERSION.search(text))

    def speak(match: re.Match) -> str:
        if match.group("range") and not version:
            first = _spoken_number(match.group("first"), language)
            last = _quantity_speech(match.group("last"), None, match.group("range_unit"), language, False)
            value = first + (" to " if language == "en" else "到") + last
        elif match.group("quantity"):
            value = _quantity_speech(match.group("number"), match.group("qualifier"),
                                     match.group("unit"), language, version)
        elif match.group("unit_symbol") or match.group("symbol"):
            value = _symbol_word(match.group("unit_symbol") or match.group("symbol"), language)
        else:
            value = _spoken_identifier(match.group(), language)
            if value == match.group():
                return value
        return f" {value} " if language == "en" else value

    return " ".join(_TOKEN.sub(speak, text).split())


def _compatible_range(values: tuple[str, ...]) -> tuple[int, int] | None:
    """Return source positions of extrema for standalone, like-unit quantities."""
    parsed = [_QUANTITY_PARTS.fullmatch(value.strip()) for value in values]
    if not all(parsed):
        return None
    readings = [
        (match.group("qualifier") or "", unicodedata.normalize("NFKC", match.group("unit") or "").lower(),
         Decimal(unicodedata.normalize("NFKC", match.group("number")).replace(",", "").replace("−", "-")))
        for match in parsed
    ]
    qualifier, unit, _ = readings[0]
    if qualifier not in {"", "~", "～", "≈", "∼", "≃"} or not unit:
        return None
    compatible_unit = _UNITS.get(unit, unit)
    if any(q != qualifier or _UNITS.get(u, u) != compatible_unit for q, u, _ in readings):
        return None
    low = min(range(len(readings)), key=lambda index: readings[index][2])
    high = max(range(len(readings)), key=lambda index: readings[index][2])
    return (low, high) if readings[low][2] != readings[high][2] else None


class TableSpeech:
    """Allow only speech grounded in this table's exact shape and positions."""

    def __init__(self, table: dict, language: str):
        headers = table["columns"]
        rows = table["rows"]
        self.language = language
        labels = [speak_cell(header, language) for header in headers]
        rendered = [
            [speak_cell(cell, language, header=header) for header, cell in zip(headers, row)]
            for row in rows
        ]
        row_count = _cardinal(str(len(rows)), language)
        column_count = _cardinal(str(len(headers)), language)
        if language == "en":
            row_label = "row" if len(rows) == 1 else "rows"
            column_label = "column" if len(headers) == 1 else "columns"
            counts = f"{row_count} data {row_label} and {column_count} {column_label}."
            self.shapes = [f"Table with {counts}", f"This table has {counts}"]
        else:
            self.shapes = [f"表格有{row_count}行数据，{column_count}列。",
                           f"此表包含{row_count}行数据和{column_count}列。"]
        self.columns = []
        for index, label in enumerate(labels):
            values = [row[index] for row in rendered]
            if language == "en":
                prefix = "Row labels, " if index == 0 else "Column "
                reading = f"{prefix}{label}, " + ", ".join(values) + "."
            else:
                prefix = "行标签" if index == 0 else "列"
                reading = f"{prefix}{label}，" + "、".join(values) + "。"
            extrema = None if index == 0 or _VERSION.search(headers[index]) else _compatible_range(
                tuple(row[index] for row in rows)
            )
            options = [reading]
            if extrema:
                low, high = (values[position] for position in extrema)
                summary = f" The range is {low} to {high}." if language == "en" else f"范围从{low}到{high}。"
                options.insert(0, reading + summary)
            self.columns.append(options)
        self.rows = []
        for index, values in enumerate(rendered, start=1):
            row_label = _cardinal(str(index), language)
            if language == "en":
                fields = [f"{label}, {value}" for label, value in zip(labels, values)]
                alternate = [f"{label} is {value}" for label, value in zip(labels, values)]
                self.rows.append([f"Row {row_label}, " + ", ".join(fields) + ".",
                                  f"In row {row_label}, " + ", ".join(alternate) + "."])
            else:
                fields = [f"{label}为{value}" for label, value in zip(labels, values)]
                alternate = [f"{label}是{value}" for label, value in zip(labels, values)]
                self.rows.append([f"第{row_label}行，" + "，".join(fields) + "。",
                                  f"在第{row_label}行，" + "，".join(alternate) + "。"])

    def fallback(self) -> dict:
        return {"shape": self.shapes[0], "columns": [options[0] for options in self.columns],
                "rows": [options[0] for options in self.rows]}

    def issue(self, answer: object) -> str | None:
        """Check ordered labels and values, returning bounded feedback without source text."""
        if not isinstance(answer, dict) or answer.keys() != SCHEMA["properties"].keys():
            return "Return exactly the shape, columns and rows fields."
        columns, rows = answer["columns"], answer["rows"]
        if not isinstance(columns, list) or len(columns) != len(self.columns):
            return f"Return exactly {len(self.columns)} column observations in source order."
        if not isinstance(rows, list) or len(rows) != len(self.rows):
            return f"Return exactly {len(self.rows)} data row sentences in source order."

        def equivalent(value: object, options: list[str]) -> bool:
            return (isinstance(value, str) and len(value) <= max(map(len, options)) + 32
                    and not any(unicodedata.category(char) == "Cc" for char in value)
                    and " ".join(value.split()) in options)

        if not equivalent(answer["shape"], self.shapes):
            return "The shape announcement must match the actual data row and column counts."
        for index, (value, options) in enumerate(zip(columns, self.columns), start=1):
            if not equivalent(value, options):
                return f"Check column {index} for the correct label and ordered source values."
        for index, (value, options) in enumerate(zip(rows, self.rows), start=1):
            if not equivalent(value, options):
                return f"Check row {index} for every ordered header, value, qualifier and blank."
        return None

    def validate(self, answer: object) -> bool:
        return self.issue(answer) is None

    def paragraphs(self, answer: dict) -> list[str]:
        if not self.validate(answer):
            raise ValueError("article table narration failed coverage checks")
        return [" ".join(line.split()) for line in [answer["shape"], *answer["columns"], *answer["rows"]]]
