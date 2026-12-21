"""Authenticated loopback dashboard. No account credentials cross this boundary."""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psutil

from openshelf.config import PROJECT_ROOT
from openshelf.pipeline import job_monitor as monitor, pdf_review

ASSETS = Path(__file__).with_name("monitor")
FILES = {"/": ("index.html", "text/html"), "/dashboard.css": ("dashboard.css", "text/css"),
         "/dashboard.js": ("dashboard.js", "text/javascript"),
         "/pdf-review.js": ("pdf-review.js", "text/javascript")}
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
JOB_ID = re.compile(UUID)
PDF_REVIEW = "/api/pdf-review"
PDF_APPROVAL = PDF_REVIEW + "/approve"
PDF_PAGE = re.compile(rf"{PDF_REVIEW}/({UUID})/pages/([1-9][0-9]{{0,3}})(\.png)?")
PDF_BLOCK_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
PDF_HEADING_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")


def redact(text: str, root: Path) -> str:
    values = [value for key, value in os.environ.items()
              if any(word in key.upper() for word in ("TOKEN", "SECRET", "API_KEY", "ACCESS_KEY"))]
    for filename in ("prod-owner-token", "prod-pc-token"):
        try:
            values.append((root / "worker" / ".secrets" / filename).read_text().strip())
        except OSError:
            pass
    for value in sorted(set(values), key=len, reverse=True):
        if len(value) >= 8:
            text = text.replace(value, "[redacted]")
    return text


def stop_idle_consumer(api, root: Path) -> None:
    process = monitor.find_consumer(root)
    if not process:
        return
    # Freeze the exact consumer tree before inspecting it so it cannot spawn
    # synthesis between inspection and termination. Fail closed on unknown children.
    suspended = []
    try:
        processes = [process, *process.children(recursive=True)]
        for item in processes:
            args = [str(arg).lower() for arg in item.cmdline()]
            if "consume-jobs" not in args or monitor.API_BASE.lower() not in args:
                raise monitor.MonitorError("Consumer is processing a book. Cancel its job first.")
        for item in processes:
            item.suspend()
            suspended.append(item)
        allowed_pids = {item.pid for item in processes}
        if any(child.pid not in allowed_pids for item in processes for child in item.children()):
            raise monitor.MonitorError("Consumer is processing a book. Cancel its job first.")
        active, _ = api.list_jobs()
        if any(job.state == "running" for job in active):
            raise monitor.MonitorError("A job is running. Cancel it and wait for the consumer to become idle.")
        for item in reversed(processes):
            item.terminate()
    except (psutil.AccessDenied, psutil.NoSuchProcess) as exc:
        raise monitor.MonitorError("Could not stop the consumer. Refresh its status and try again.") from exc
    finally:
        for item in suspended:
            try:
                item.resume()
            except (psutil.AccessDenied, psutil.NoSuchProcess):
                pass


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, api=None, root: Path = PROJECT_ROOT, *, on_close=None, on_start=None):
        self.root = root
        self.api = api or monitor.QueueAPI(root)
        self.token = secrets.token_urlsafe(32)
        self.control_lock = threading.Lock()
        self.on_close = on_close
        self.on_start = on_start
        self.on_pause = None
        self.consumer_status = None
        super().__init__(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server_port}"

    def snapshot(self):
        queue_error = None
        try:
            active, recent = self.api.list_jobs()
        except monitor.MonitorError as exc:
            if self.consumer_status is None:
                raise
            active, recent, queue_error = [], [], str(exc)
        if self.consumer_status is not None:
            consumer = self.consumer_status()
        else:
            process = monitor.find_consumer(self.root)
            consumer = {"running": process is not None, "pid": process.pid if process else None}
        def row(job):
            return {**asdict(job), "status": job.status(), "age": monitor.age(job.created_at),
                    "heartbeat_age": monitor.age(job.updated_at),
                    "progress": monitor.local_progress(self.root, job) if consumer["running"] else None}
        return {"active": [row(job) for job in active], "recent": [row(job) for job in recent],
                "consumer": consumer, "queue_error": queue_error,
                "log": redact(monitor.log_tail(self.root, lines=70), self.root),
                "desktop": self.on_close is not None,
                "refresh_seconds": monitor.REFRESH_SECONDS}


class Handler(BaseHTTPRequestHandler):
    server: DashboardServer

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *_):
        pass  # Never log request URLs, headers, or tokens.

    def send(self, status, body, content_type="application/json"):
        data = json.dumps(body).encode() if content_type == "application/json" else body
        self.send_response(status)
        self.send_header("Content-Type", content_type if content_type == "image/png"
                         else content_type + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
                         "style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; "
                         "object-src 'none'; "
                         "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(data)

    def boundary(self, api=False):
        if self.headers.get("Host") != self.server.origin.removeprefix("http://"):
            self.send(403, {"error": "Invalid local host."})
            return False
        origin = self.headers.get("Origin")
        if ((origin is not None and origin != self.server.origin)
                or self.headers.get("Sec-Fetch-Site", "none") not in {"same-origin", "none"}):
            self.send(403, {"error": "Only this dashboard may access the monitor."})
            return False
        if api and not secrets.compare_digest(self.headers.get("X-Monitor-Token", "").encode(), self.server.token.encode()):
            self.send(401, {"error": "Session expired. Launch the monitor again with open-job-monitor.cmd."})
            return False
        return True

    def do_GET(self):
        if not self.boundary(api=self.path.startswith("/api/")):
            return
        if self.path in FILES:
            filename, content_type = FILES[self.path]
            self.send(200, (ASSETS / filename).read_bytes(), content_type)
        elif self.path == "/api/status":
            try:
                with self.server.control_lock:
                    self.send(200, self.server.snapshot())
            except monitor.MonitorError as exc:
                self.send(502, {"error": str(exc)})
            except Exception:
                self.send(500, {"error": "Could not load the monitor. Try refreshing."})
        elif self.path == PDF_REVIEW:
            try:
                self.send(200, {"review": pdf_review.summary(self.server.root),
                                "progress": pdf_review.progress(self.server.root)})
            except (ValueError, OSError):
                self.send(503, {"error": "PDF review is temporarily unavailable."})
        elif match := PDF_PAGE.fullmatch(self.path):
            self.get_pdf_page(*match.groups())
        else:
            self.send(404, {"error": "Not found."})

    def get_pdf_page(self, review_id, number, png):
        try:
            if png:
                data = pdf_review.image(self.server.root, review_id, int(number))
                if data is not None:
                    self.send(200, data, "image/png")
                    return
            else:
                self.send(200, pdf_review.page(self.server.root, review_id, int(number)))
                return
        except ValueError:
            pass
        except OSError:
            self.send(503, {"error": "PDF page is temporarily unavailable."})
            return
        self.send(404, {"error": "This PDF page is no longer available."})

    def do_POST(self):
        if not self.boundary(api=True):
            return
        if (self.headers.get("Origin") != self.server.origin
                or self.headers.get("Content-Type", "").split(";")[0] != "application/json"
                or self.headers.get("Transfer-Encoding")):
            self.send(403, {"error": "Same-origin JSON requests are required."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            limit = 256 * 1024 if self.path == PDF_APPROVAL else 4096
            if not 0 < length <= limit:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, OSError, RecursionError):
            self.send(400, {"error": "Invalid request."})
            return
        if self.path == PDF_APPROVAL:
            self.approve_pdf(data)
            return
        try:
            with self.server.control_lock:
                if self.path == "/api/close" and not data:
                    self.send(200, {"ok": True})
                    threading.Thread(target=self.server.on_close or self.server.shutdown, daemon=True).start()
                    return
                if self.path in {"/api/consumer/start", "/api/consumer/resume"} and not data:
                    if self.server.on_start:
                        self.server.on_start()
                    else:
                        monitor.start_consumer(self.server.root)
                elif self.path == "/api/consumer/pause" and not data and self.server.on_pause:
                    self.server.on_pause()
                elif self.path == "/api/consumer/stop" and not data and not self.server.on_pause:
                    stop_idle_consumer(self.server.api, self.server.root)
                elif self.path == "/api/job" and set(data) == {"id", "action"}:
                    job_id, action = data["id"], data["action"]
                    if not isinstance(job_id, str) or not JOB_ID.fullmatch(job_id):
                        raise ValueError
                    active, recent = self.server.api.list_jobs()
                    job = next((job for job in [*active, *recent] if job.id == job_id), None)
                    if job is None:
                        raise monitor.MonitorError("Job no longer appears in the queue. Refresh and try again.")
                    if job.source_id == "user-document":
                        raise monitor.MonitorError("This job is managed by its uploader.")
                    if action in {"high", "normal"} and job.state == "queued":
                        self.server.api.set_priority(job_id, action == "high")
                    elif action == "cancel" and job.state in {"queued", "running"}:
                        self.server.api.cancel(job_id)
                    elif action == "retry" and job.state in {"failed", "canceled"} and job.attempts < 3:
                        self.server.api.retry(job_id)
                    else:
                        raise monitor.MonitorError("That action is unavailable for this job's current state.")
                else:
                    raise ValueError
                self.send(200, {"ok": True})
        except ValueError:
            self.send(400, {"error": "Invalid action."})
        except monitor.MonitorError as exc:
            self.send(409, {"error": str(exc)})
        except Exception:
            self.send(500, {"error": "Action failed. Refresh the dashboard and try again."})

    def approve_pdf(self, data):
        if (set(data) != {"id", "edits"} or not isinstance(data["id"], str)
                or not JOB_ID.fullmatch(data["id"]) or not isinstance(data["edits"], list)
                or len(data["edits"]) > 512 or not all(valid_pdf_edit(edit) for edit in data["edits"])):
            self.send(400, {"error": "Invalid PDF review approval."})
            return
        try:
            pdf_review.approve(self.server.root, data["id"], data["edits"])
        except ValueError:
            self.send(409, {"error": "This PDF review or its edits are no longer valid. Refresh and try again."})
        except OSError:
            self.send(503, {"error": "Could not save the PDF review. Try again."})
        else:
            self.send(200, {"ok": True})

    def do_OPTIONS(self):
        self.send(403, {"error": "Cross-origin access is disabled."})


def valid_pdf_edit(edit):
    if (not isinstance(edit, dict) or set(edit) not in ({"id", "role"}, {"id", "role", "text"})
            or not isinstance(edit["id"], str) or not PDF_BLOCK_ID.fullmatch(edit["id"])
            or not isinstance(edit["role"], str)):
        return False
    if "text" not in edit:
        return True
    text = edit["text"]
    return (edit["role"] in {"chapter", "heading", "subheading"} and isinstance(text, str)
            and 0 < len(text) <= 300 and bool(text.strip()) and not PDF_HEADING_CONTROL.search(text))


def main():
    from openshelf.pipeline.job_monitor_desktop import main as desktop_main
    desktop_main()
