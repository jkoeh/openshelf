"""Bounded PDF child. All Worker credentials and lease handling stay in the parent."""
from __future__ import annotations

import hashlib
import json
import sys
import time
from pathlib import Path

from openshelf.pipeline import pdf_review
from openshelf.pipeline.owner_documents import create_epub, validate_pdf_input
from openshelf.pipeline.pdf_layout import analyze_pdf
from openshelf.pipeline.pdf_qwen import review_pdf


def convert(source: Path, destination: Path, session: Path, mode: str, metadata: dict) -> None:
    def stage(name):
        pdf_review.write_json(session / "stage", name)

    data = source.read_bytes()
    if metadata["format"] != "pdf" or hashlib.sha256(data).hexdigest() != metadata["sha256"]:
        raise ValueError("invalid source")
    validate_pdf_input(data)
    language = metadata["language"]
    cache = destination.parent / ".pdf-layout"
    cache.mkdir(mode=0o700, exist_ok=True)
    pin = cache / f"v1-{language}-{metadata['sha256']}.json"
    if pin.exists():
        document = pdf_review.read_json(pin)
    else:
        stage("layout")
        document = analyze_pdf(data, language)
        stage("qwen")
        document = review_pdf(document, language, cache)
        if mode == "always" or (mode == "auto" and any(b.get("uncertain") for b in document["blocks"])):
            stage("review")
            pdf_review.publish(session, data, document, metadata["title"], language, mode == "auto")
            approval = session / "approved"
            while not approval.is_file():
                time.sleep(0.4)
            document = pdf_review.apply_edits(document, pdf_review.read_json(approval))
    stage("write")
    create_epub(data, destination=destination, pdf_document=document, **metadata)
    if not pin.exists():
        pdf_review.write_json(pin, document)


if __name__ == "__main__":
    try:
        convert(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], json.load(sys.stdin))
    except Exception:
        # Never forward private content, document paths, or model replies to logs.
        raise SystemExit(2)
