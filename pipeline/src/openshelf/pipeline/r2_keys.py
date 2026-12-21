"""R2 key constructors for the build-versioned layout.

Every R2 key in the pipeline goes through this module. See
pipeline/docs/step6-r2.md for the layout these keys describe, and
worker/src/utils/r2-keys.ts for the TypeScript mirror that the worker
uses to read the same keys — their tests assert identical strings.

Legacy book keys use sanitized directory names (see
openshelf/scrapers/http.py:sanitize). The reserved local account-upload
directory maps to the dedicated, UUID-scoped R2 prefix.
"""

from __future__ import annotations

import re
from pathlib import Path

from openshelf.config import R2_PREFIX_BOOKS

USER_BOOKS_DIRECTORY = ".user-books"
_UPLOAD_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")


def validate_upload_id(upload_id: str | None) -> str:
    if not isinstance(upload_id, str) or not _UPLOAD_ID.fullmatch(upload_id):
        raise ValueError("invalid document upload ID")
    return upload_id


def is_user_book_path(path: str | Path) -> bool:
    return USER_BOOKS_DIRECTORY in Path(path).resolve().parts


def book_prefix(author: str, title: str) -> str:
    """Return the R2 prefix for the specified local book directory."""
    if author == USER_BOOKS_DIRECTORY:
        return f"user-books/{validate_upload_id(title)}"
    return f"{R2_PREFIX_BOOKS}/{author}/{title}"


def book_manifest_key(author: str, title: str) -> str:
    """The single mutable per-book pointer file."""
    return f"{book_prefix(author, title)}/manifest.json"


def book_epub_key(author: str, title: str) -> str:
    """The annotated EPUB written by step1b."""
    return f"{book_prefix(author, title)}/book.epub"


def cover_key(author: str, title: str, content_type: str = "image/jpeg") -> str:
    """Cover image key. Extension is derived from `content_type` (jpg by default)."""
    ext = "png" if "png" in content_type else "jpg"
    return f"{book_prefix(author, title)}/cover.{ext}"


def build_prefix(author: str, title: str, rendition: str, build: str) -> str:
    """The per-(rendition, build) prefix that holds an atomic snapshot of output."""
    return f"{book_prefix(author, title)}/audio/{rendition}/builds/{build}"


def audio_key(author: str, title: str, rendition: str, build: str, sequence: int) -> str:
    """The m4a file for one section under a specific (rendition, build)."""
    return f"{build_prefix(author, title, rendition, build)}/section-{sequence:02d}.m4a"


def synthesis_units_key(author: str, title: str, rendition: str, build: str, sequence: int) -> str:
    """The private seam/unit audit for one section under a specific build."""
    return f"{build_prefix(author, title, rendition, build)}/section-{sequence:02d}.synthesis_units.json"


def section_data_key(author: str, title: str, rendition: str, build: str) -> str:
    """The heading/body text + word timestamps JSON for one build."""
    return f"{build_prefix(author, title, rendition, build)}/section_data.json"


def character_registry_key(author: str, title: str, rendition: str, build: str) -> str:
    """The narrator/character voice registry used by one (rendition, build)."""
    return f"{build_prefix(author, title, rendition, build)}/character_registry.json"


def voice_direction_key(author: str, title: str, rendition: str, build: str) -> str:
    """The speaker and performance-direction audit for one (rendition, build)."""
    return f"{build_prefix(author, title, rendition, build)}/voice_direction.json"


def run_context_key(author: str, title: str, rendition: str, build: str) -> str:
    """The run context used to validate local resume for one (rendition, build)."""
    return f"{build_prefix(author, title, rendition, build)}/run.json"


def rendition_manifest_key(author: str, title: str, rendition: str, build: str) -> str:
    """The per-build manifest describing chapter durations and word counts.

    Always written last in an upload so its presence on R2 signals the
    entire build is complete (single-gate idempotency).
    """
    return f"{build_prefix(author, title, rendition, build)}/rendition-manifest.json"
