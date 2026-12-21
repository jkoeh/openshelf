"""Local-only data and process helpers for the Windows generation monitor."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

import psutil

from openshelf.config import PROJECT_ROOT, R2_ACCESS_KEY, R2_ACCOUNT_ID, R2_SECRET_KEY


API_BASE = "https://openshelf-api.johnkoeh.workers.dev/api/v1"
REFRESH_SECONDS = 15


class MonitorError(Exception):
    """A short error safe to show in the local window."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        raise MonitorError("Queue API redirected the request; owner credentials were not forwarded.")


def _time(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def age(value: str | None, current: datetime | None = None) -> str:
    timestamp = _time(value)
    if timestamp is None:
        return "—"
    seconds = max(0, int(((current or datetime.now(timezone.utc)) - timestamp).total_seconds()))
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds < 86400:
        return f"{seconds // 3600}h"
    return f"{seconds // 86400}d"


@dataclass(frozen=True)
class MonitoredJob:
    id: str
    source_id: str
    title: str
    author: str
    mode: str
    state: str
    stage: str
    priority: int
    attempts: int
    created_at: str
    updated_at: str
    lease_until: str | None
    error_code: str | None
    rendition: str | None = None

    @classmethod
    def from_api(cls, data: dict) -> MonitoredJob:
        fields = {key: data[key] for key in cls.__dataclass_fields__ if key in data}
        if fields["source_id"] == "user-document":
            fields.update(title="Account document", author="Account upload", error_code=None, rendition=None)
        return cls(**fields)

    def status(self, current: datetime | None = None) -> str:
        if self.state == "queued":
            return "Waiting to resume" if self.stage == "resuming" else "Pending"
        if self.state == "running":
            expiry = _time(self.lease_until)
            if expiry is None or expiry <= (current or datetime.now(timezone.utc)):
                return "Stuck · lease expired"
            return "Working"
        return self.state.capitalize()


class QueueAPI:
    def __init__(self, root: Path = PROJECT_ROOT):
        self.owner_token_file = root / "worker" / ".secrets" / "prod-owner-token"

    def _request(self, path: str, payload: dict | None = None) -> dict:
        try:
            token = self.owner_token_file.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise MonitorError("Production owner token is missing from worker/.secrets.") from exc
        if len(token) < 24:
            raise MonitorError("Production owner token is invalid.")
        request = urllib.request.Request(
            API_BASE + path,
            data=json.dumps(payload).encode("utf-8") if payload is not None else None,
            method="POST" if payload is not None else "GET",
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                     "Cache-Control": "no-store",
                     "User-Agent": "OpenShelf/1.0 (+https://github.com/jkoeh/openshelf)"},
        )
        try:
            with urllib.request.build_opener(_NoRedirect()).open(request, timeout=10) as response:
                return json.load(response)
        except urllib.error.HTTPError as exc:
            message = {
                401: "Production owner token was rejected.",
                404: "The queue API is not deployed yet.",
                429: "Queue API rate limit reached; refresh again shortly.",
                503: "The production queue is temporarily unavailable.",
            }.get(exc.code, f"Queue API returned HTTP {exc.code}.")
            raise MonitorError(message) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise MonitorError("Could not reach the production queue API.") from exc

    def list_jobs(self) -> tuple[list[MonitoredJob], list[MonitoredJob]]:
        result = self._request("/admin/generation-jobs")
        try:
            return ([MonitoredJob.from_api(item) for item in result["active"]],
                    [MonitoredJob.from_api(item) for item in result["recent"]])
        except (KeyError, TypeError, ValueError) as exc:
            raise MonitorError("Queue API returned an unexpected response.") from exc

    def set_priority(self, job_id: str, high: bool) -> None:
        self._request(f"/admin/generation-jobs/{job_id}/priority",
                      {"priority": "high" if high else "normal"})

    def cancel(self, job_id: str) -> None:
        self._request(f"/generation-jobs/{job_id}/cancel", {})

    def retry(self, job_id: str) -> None:
        self._request(f"/generation-jobs/{job_id}/retry", {})


def find_consumer(root: Path = PROJECT_ROOT) -> psutil.Process | None:
    """Find the production consumer, including one started outside the window."""
    script = (root / "pipeline" / "scripts" / "openshelf-pipeline.py").resolve()
    matches = {}
    for process in psutil.process_iter(["cmdline"]):
        try:
            args = process.info["cmdline"] or []
            lowered = [str(arg).lower() for arg in args]
            if not any(arg == f"--api-base={API_BASE.lower()}" or
                       lowered[i:i + 2] == ["--api-base", API_BASE.lower()]
                       for i, arg in enumerate(lowered)):
                continue
            if any((Path(process.cwd(), arg) if not Path(arg).is_absolute() else Path(arg)).resolve() == script
                   for i, arg in enumerate(args) if Path(arg).name.lower() == "openshelf-pipeline.py"
                   and lowered[i + 1:i + 3] == ["books", "consume-jobs"]):
                matches[process.pid] = process
        except (psutil.AccessDenied, psutil.NoSuchProcess):
            continue
    if len(matches) <= 1:
        return next(iter(matches.values()), None)
    # The virtualenv launcher and Python child can have identical arguments.
    # Adopt the launcher so both are owned regardless of PID scan order.
    for process in matches.values():
        try:
            if process.ppid() not in matches and process.is_running():
                return process
        except (psutil.AccessDenied, psutil.NoSuchProcess):
            continue
    return None


def start_consumer(root: Path = PROJECT_ROOT) -> int:
    existing = find_consumer(root)
    if existing:
        return existing.pid
    executable = root / ".venv" / "Scripts" / "python.exe" if os.name == "nt" else root / ".venv" / "bin" / "python"
    if not executable.is_file():
        raise MonitorError("Root Python .venv is missing. Run the pipeline setup first.")
    if not shutil.which("ffmpeg"):
        raise MonitorError("FFmpeg is not on PATH. Install it before starting the consumer.")
    if not all((R2_ACCOUNT_ID, R2_ACCESS_KEY, R2_SECRET_KEY)):
        raise MonitorError("R2 upload credentials are missing from pipeline/.env.")
    try:
        pc_token = (root / "worker" / ".secrets" / "prod-pc-token").read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise MonitorError("Production PC token is missing from worker/.secrets.") from exc
    if len(pc_token) < 24:
        raise MonitorError("Production PC token is invalid.")
    log_dir = root / "audio"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / f"consumer-production-{datetime.now().strftime('%Y%m%d-%H%M%S')}.log"
    child_env = os.environ.copy()
    child_env.update({"OPENSHELF_PC_TOKEN": pc_token, "R2_BUCKET": "openshelf", "PYTHONUNBUFFERED": "1"})
    child_env.setdefault("OPENSHELF_PDF_REVIEW", "always")
    command = [str(executable), "-u", str(root / "pipeline" / "scripts" / "openshelf-pipeline.py"),
               "books", "consume-jobs", "--api-base", API_BASE, "--device", "cuda"]
    with log_path.open("a", encoding="utf-8") as log:
        process = subprocess.Popen(command, cwd=root, env=child_env, stdout=log,
                                   stderr=subprocess.STDOUT,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    (log_dir / "consumer-production.pid").write_text(str(process.pid), encoding="ascii")
    return process.pid


def latest_log(root: Path = PROJECT_ROOT) -> Path | None:
    files = [*root.glob("audio/consumer-production-*.log"),
             *root.glob("audio/consumer-production-*.out.log"),
             *root.glob("audio/consumer-production-*.err.log")]
    return max(files, key=lambda path: (path.stat().st_mtime, path.stat().st_size > 0)) if files else None


_BUILD = re.compile(
    r"^R2 prefix: +books/([a-zA-Z0-9_-]+)/([a-zA-Z0-9_-]+)/audio/"
    r"(qwen3-serena|kokoro-af-heart|chatterbox-af-heart)/builds/([0-9a-f]{16})/$", re.M)
_SECTION = re.compile(r"^  \[ *(\d{1,6})/(\d{1,6})\] .* \((\d{1,6}) body chunks\)$", re.M)


def local_progress(root: Path, job: MonitoredJob) -> dict | None:
    """Join the current consumer's section markers to local, resumable saves."""
    if job.source_id == "user-document" or job.status() != "Working" or job.stage != "synthesis":
        return None
    try:
        log = latest_log(root)
        if not log:
            return None
        with log.open("rb") as stream:
            stream.seek(max(0, stream.seek(0, 2) - 4 * 1024 * 1024))
            text = stream.read(4 * 1024 * 1024).decode("utf-8", "replace").replace("\r\n", "\n")
        # A retry uses the same id. Only consider output after the last claim.
        _, marker, run = ("\n" + text).rpartition("\nProcessing ")
        identity, _, run = run.partition("\n")
        if not marker or identity != f"{job.source_id} ({job.id})":
            return None
        match = _BUILD.search(run)
        if not match:
            return None
        author, title, rendition, build = match.groups()
        if job.rendition and job.rendition != rendition:
            return None
        audio = (root / "audio").resolve()
        directory = audio / author / title / "audio" / rendition / "builds" / build
        if directory.resolve() != directory or not directory.is_dir():
            return None
        section = None
        for section in _SECTION.finditer(run, match.end()):
            pass
        if not section:
            return None
        number, total, chunks = map(int, section.groups())
        if not 1 <= number <= total:
            return None
        tail = run[section.end():]
        saved = {}
        for file in directory.glob("section-*.complete.json"):
            receipt = re.fullmatch(r"section-(\d{2,6})\.complete\.json", file.name)
            if receipt and 1 <= (index := int(receipt[1])) <= total and not file.is_symlink():
                stat = file.stat()
                if stat.st_size:
                    saved[index] = stat.st_mtime
        checkpoints = directory / f"section-{number:02d}.checkpoints"
        pairs = {}
        if checkpoints.resolve() == checkpoints and checkpoints.is_dir():
            for file in checkpoints.glob("chunk-*.json"):
                chunk = re.fullmatch(r"chunk-(\d{4,6})\.json", file.name)
                if not chunk or (index := int(chunk[1])) >= chunks:
                    continue
                wav = file.with_suffix(".wav")
                if file.is_symlink() or wav.is_symlink() or not wav.is_file():
                    continue
                stat = file.stat()
                if stat.st_size and wav.stat().st_size:
                    pairs[index] = stat.st_mtime
        last = max((*saved.values(), *pairs.values()), default=None)
        if "\nUpload complete." in tail:
            step = "verification"
        elif "\nUploading to R2 ..." in tail:
            step = "upload"
        elif len(saved) == total:
            step = "packaging"
        elif number in saved or (chunks and len(pairs) == chunks):
            step = "finishing"
        elif "    synthesizing + aligning ..." in tail:
            step = "synthesis"
        else:
            step = "direction"
        return {"step": step, "section": number, "sections": total,
                "completed": len(saved), "chunks": chunks, "saved": len(pairs),
                "save_age": age(datetime.fromtimestamp(last, timezone.utc).isoformat()) if last else None}
    except (OSError, RuntimeError, ValueError, OverflowError):
        # Concurrent writes, cleanup or a rotated log must never block queue controls.
        return None


def log_tail(root: Path = PROJECT_ROOT, lines: int = 24) -> str:
    path = latest_log(root)
    if not path:
        return "No consumer log yet."
    try:
        with path.open("rb") as handle:
            handle.seek(0, 2)
            handle.seek(max(0, handle.tell() - 32768))
            text = handle.read().decode("utf-8", errors="replace")
        return "\n".join(text.splitlines()[-lines:]) or "Consumer is idle; no log output yet."
    except OSError:
        return "Consumer log is unavailable."
