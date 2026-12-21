"""One local, lease-scoped review. Only the consumer creates a review directory."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
_ROLES = frozenset("chapter heading subheading paragraph quote list caption footnote sidebar artifact".split())
_HEADINGS = {"chapter", "heading", "subheading"}
_RENDER = threading.Lock()
_APPROVE = threading.Lock()
STAGES = {
    "preflight": ("Checking PDF limits", 60),
    "layout": ("Recovering PDF layout and reading order", 1800),
    "qwen": ("Checking ambiguous headings with local Qwen", 120),
    "review": ("Waiting for PDF approval", 3600),
    "write": ("Building the formatted EPUB", 60),
}


def interpreter() -> Path:
    local = ROOT / ".venv-pdf" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    return local if local.is_file() else Path(sys.executable)


def environment() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL",
        "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "OPENSHELF_DOCLING_MODELS",
        "OPENSHELF_PDF_QWEN_DIGEST",
    }}
    env.update(PYTHONPATH=str(ROOT / "pipeline" / "src"), PYTHON_DOTENV_DISABLED="1",
               HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
               CUDA_VISIBLE_DEVICES="-1", OMP_NUM_THREADS="2", MKL_NUM_THREADS="2", PYTHONUTF8="1")
    env.setdefault("OPENSHELF_DOCLING_MODELS", str(ROOT / ".venv-pdf" / "models"))
    return env


def write_json(path: Path, data) -> None:
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
        pending = Path(f.name)
        json.dump(data, f, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def read_json(path: Path):
    if path.is_symlink() or path.stat().st_size > 64 * 1024 * 1024:
        raise ValueError("invalid review data")
    return json.loads(path.read_bytes())


def start(audio: Path) -> Path:
    base = audio / ".pdf-review"
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    if base.is_symlink() or base.resolve() != base.absolute():
        raise ValueError("invalid review directory")
    for old in base.iterdir():
        if re.fullmatch(r"[a-f0-9-]{36}", old.name) and not old.is_symlink() and old.is_dir():
            if time.time() - old.stat().st_mtime > 7200:
                shutil.rmtree(old, ignore_errors=True)
    folder = base / str(uuid.uuid4())
    folder.mkdir(mode=0o700)
    write_json(folder / "stage", "preflight")
    write_json(base / "active", folder.name)
    return folder


def _current(root: Path, review_id: str | None = None) -> Path | None:
    base = root / "audio" / ".pdf-review"
    try:
        current = read_json(base / "active")
        if (not isinstance(current, str) or str(uuid.UUID(current)) != current
                or (review_id is not None and review_id != current)):
            return None
        folder = base / current
        if folder.resolve() != folder.absolute() or time.time() - (folder / "alive").stat().st_mtime > 65:
            return None
        return folder
    except (FileNotFoundError, ValueError):
        return None


def finish(folder: Path) -> None:
    (folder / "alive").unlink(missing_ok=True)
    shutil.rmtree(folder, ignore_errors=True)


def progress(root: Path):
    folder = _current(root)
    if not folder:
        return None
    try:
        return STAGES[read_json(folder / "stage")][0]
    except (KeyError, FileNotFoundError):
        return None


def summary(root: Path):
    folder = _current(root)
    if not folder or (folder / "approved").exists():
        return None
    try:
        return read_json(folder / "summary")
    except FileNotFoundError:
        return None


def publish(folder: Path, data: bytes, document: dict, title: str, language: str, auto: bool) -> None:
    blocks = document["blocks"]
    (folder / "source.pdf").write_bytes(data)
    write_json(folder / "document", document)
    write_json(folder / "summary", {
        "id": folder.name, "title": title, "language": language, "pages": document["pages"],
        "chapters": [{k: block[k] for k in ("id", "page", "text")} for block in blocks if block["role"] == "chapter"],
        "removed": sum(b["role"] == "artifact" for b in blocks),
        "tables": sum(b["role"] == "table" for b in blocks),
        "uncertain": sum(bool(b.get("uncertain")) for b in blocks),
        "engine": document["engine"], "reviewer": document.get("reviewer", "layout-only"),
        "first_uncertain": next((b["page"] for b in blocks if b.get("uncertain")), 1), "auto": auto,
    })


def _require(root: Path, review_id: str, number=None) -> Path:
    folder = _current(root, review_id)
    if not folder or (folder / "approved").exists() or not (folder / "summary").is_file():
        raise ValueError("review unavailable")
    if number is not None and not 1 <= number <= read_json(folder / "summary")["pages"]:
        raise ValueError("page unavailable")
    return folder


def page(root, review_id, number):
    folder = _require(root, review_id, number)
    blocks = read_json(folder / "document")["blocks"]
    return {"page": number, "blocks": [b for b in blocks if b["page"] == number]}


def image(root, review_id, number):
    folder = _require(root, review_id, number)
    if not _RENDER.acquire(blocking=False):
        return None
    try:
        # Render on demand in a separate process, never in the dashboard.
        path = folder / f"page-{number}.png"
        if not path.exists():
            result = subprocess.run([str(interpreter()), "-B", "-m", "openshelf.pipeline.pdf_review",
                                     str(folder), str(number)], cwd=ROOT, env=environment(), timeout=10,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode:
                return None
            for old in folder.glob("page-*.png"):
                if old != path:
                    old.unlink(missing_ok=True)
        _require(root, review_id, number)
        if path.is_symlink() or path.stat().st_size > 10 * 1024 * 1024:
            return None
        return path.read_bytes()
    except (OSError, subprocess.TimeoutExpired):
        return None
    finally:
        _RENDER.release()


def _render(folder, number):
    import pypdfium2 as pdfium
    from math import isfinite
    with pdfium.PdfDocument(folder / "source.pdf") as pdf:
        source = pdf[number - 1]
        width, height = source.get_size()
        if not all(isfinite(x) and x > 0 for x in (width, height)):
            raise ValueError("invalid page bounds")
        bitmap = source.render(scale=min(2, 1600 / max(width, height)))
        pending = folder / "render.tmp"
        bitmap.to_pil().save(pending, format="PNG")
        pending.replace(folder / f"page-{number}.png")


def apply_edits(document, edits):
    if not isinstance(edits, list) or len(edits) > 512:
        raise ValueError("invalid edit list")
    changes = {}
    by_id = {b["id"]: b for b in document["blocks"]}
    for edit in edits:
        if not isinstance(edit, dict) or set(edit) not in ({"id", "role"}, {"id", "role", "text"}):
            raise ValueError("invalid edit")
        key, role = edit["id"], edit["role"]
        if (not isinstance(key, str) or key not in by_id or key in changes
                or not isinstance(role, str) or role not in _ROLES or by_id[key]["role"] == "table"):
            raise ValueError("invalid block")
        block = dict(by_id[key], role=role)
        if "text" in edit:
            value = edit["text"]
            if (role not in _HEADINGS or not isinstance(value, str) or not value.strip() or len(value) > 300
                    or any(unicodedata.category(ch) in {"Cc", "Cs"} for ch in value)):
                raise ValueError("invalid heading")
            if value != block["text"]:
                block.pop("spans", None)
                block["text"] = value.strip()
        changes[key] = block
    blocks = [changes.get(b["id"], b) for b in document["blocks"]]
    if not any(b["role"] not in _HEADINGS | {"artifact", "footnote"} for b in blocks):
        raise ValueError("document must retain readable content")
    return dict(document, blocks=blocks)


def approve(root, review_id, edits):
    with _APPROVE:
        folder = _require(root, review_id)
        apply_edits(read_json(folder / "document"), edits)
        write_json(folder / "approved", edits)


if __name__ == "__main__":
    _render(Path(sys.argv[1]), int(sys.argv[2]))
