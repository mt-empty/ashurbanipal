"""Loads the vendored `frontend/dbviewer.html`, refusing a copy whose sha256
differs from the pin.

Checked on every load because a build pipeline can silently mangle the file
(`PORTING.md`, hardening checklist item 3).
"""

from __future__ import annotations

import gzip
import hashlib
from pathlib import Path

PINNED_FRONTEND_SHA256 = "07562023c2a423c2e1fc540459fe753ab1d933be8da4ed4457f08e85f3e36eb8"

_FRONTEND_PATH = Path(__file__).resolve().parent / "frontend" / "dbviewer.html"


def _load_frontend() -> str:
    contents = _FRONTEND_PATH.read_text(encoding="utf-8")
    actual = hashlib.sha256(contents.encode("utf-8")).hexdigest()
    if actual != PINNED_FRONTEND_SHA256:
        raise RuntimeError(
            f"ashurbanipal: frontend/dbviewer.html sha256 mismatch: expected "
            f"{PINNED_FRONTEND_SHA256}, got {actual} (the vendored frontend changed "
            "upstream — re-pin deliberately, don't silently accept a mangled copy)"
        )
    return contents


DBVIEWER_HTML = _load_frontend()

DBVIEWER_HTML_GZIP = gzip.compress(DBVIEWER_HTML.encode("utf-8"), compresslevel=9, mtime=0)
