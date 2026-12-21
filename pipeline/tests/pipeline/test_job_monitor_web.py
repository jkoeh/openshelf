"""Offline integration tests for the local browser security boundary."""
import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openshelf.pipeline import job_monitor as monitor
from openshelf.pipeline import job_monitor_web as web
from pipeline.tests.pipeline.test_job_monitor import job


class DashboardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.api = Mock()
        self.api.list_jobs.return_value = ([monitor.MonitoredJob.from_api(job())], [])
        self.find = patch.object(monitor, "find_consumer", return_value=None)
        self.find.start()
        self.server = web.DashboardServer(self.api, self.root)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.find.stop()
        self.tmp.cleanup()

    def request(self, path="/api/status", method="GET", payload=None, **headers):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        defaults = {"X-Monitor-Token": self.server.token}
        if method == "POST":
            defaults.update({"Origin": self.server.origin, "Content-Type": "application/json"})
        defaults.update(headers)
        connection.request(method, path, json.dumps(payload) if payload is not None else None, defaults)
        response = connection.getresponse()
        status, body, response_headers = response.status, response.read(), dict(response.getheaders())
        connection.close()
        return status, body, response_headers

    def test_loopback_and_authentication(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        status, body, headers = self.request()
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["active"][0]["title"], "Alice")
        self.assertNotIn(self.server.token.encode(), body)
        self.assertNotIn("Access-Control-Allow-Origin", headers)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(self.request(**{"X-Monitor-Token": "wrong"})[0], 401)
        self.api.list_jobs.reset_mock()
        self.assertEqual(self.request(**{"X-Monitor-Token": ""})[0], 401)
        self.api.list_jobs.assert_not_called()

    def test_dns_rebinding_and_cross_origin_rejected_before_access(self):
        for headers in ({"Host": "evil.example"}, {"Origin": "https://evil.example"},
                        {"Origin": "null"}, {"Sec-Fetch-Site": "cross-site"},
                        {"Sec-Fetch-Site": "same-site"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.request(**headers)[0], 403)
        self.api.list_jobs.assert_not_called()
        self.assertEqual(self.request(method="OPTIONS")[0], 403)

    def test_status_passes_catalog_renditions_and_hides_account_renditions(self):
        row = monitor.MonitoredJob.from_api
        self.api.list_jobs.return_value = (
            [row(job(rendition="qwen3-serena")), row(job()),
             row(job(source_id="user-document", rendition="qwen3-serena"))],
            [row(job(state="completed", rendition="kokoro-af-heart"))],
        )
        status, body, _ = self.request()
        self.assertEqual(status, 200)
        snapshot = json.loads(body)
        self.assertEqual([item["rendition"] for item in snapshot["active"]], ["qwen3-serena", None, None])
        self.assertEqual(snapshot["recent"][0]["rendition"], "kokoro-af-heart")

    def test_active_local_progress_follows_only_the_current_catalog_run(self):
        current = job(state="running", stage="synthesis", attempts=1,
                      rendition="qwen3-serena", lease_until="2099-01-01T00:00:00Z")
        running = monitor.MonitoredJob.from_api(current)
        self.api.list_jobs.return_value = ([running], [])
        log = self.root / "audio" / "consumer-production-test.log"
        prefix = "author/title/audio/qwen3-serena/builds/1234567890abcdef"
        directory = log.parent / prefix
        saves = directory / "section-02.checkpoints"
        saves.mkdir(parents=True)
        (directory / "section-01.complete.json").write_text("{}")
        for name in ["heading.json", "heading.wav", "chunk-0000.json", "chunk-0000.wav",
                     "chunk-0001.wav", "chunk-0002.json", "chunk-0010.json", "chunk-0010.wav"]:
            (saves / name).write_text("never send checkpoint content")
        claim = f"Processing {running.source_id} ({running.id})\n"
        output = (f"{claim}R2 prefix:   books/{prefix}/\n"
                  "  [ 1/3] Heading (0 body chunks)\n  [ 2/3] Chapter (4 body chunks)\n"
                  "    synthesizing + aligning ... ")
        log.write_text(output)
        self.assertIsNone(json.loads(self.request()[1])["active"][0]["progress"])
        with patch.object(monitor, "find_consumer", return_value=SimpleNamespace(pid=123)):
            body = self.request()[1]
            progress = json.loads(body)["active"][0]["progress"]
            self.assertNotIn(b"never send", body)
            self.assertIsNotNone(progress.pop("save_age"))
            self.assertEqual(progress, dict(step="synthesis", section=2, sections=3,
                                            saved=1, completed=1, chunks=4))
        for key, value in [("source_id", "user-document"), ("source_id", "gutenberg:12"),
                           ("id", "another"), ("state", "failed"), ("stage", "download"),
                           ("lease_until", None), ("rendition", "kokoro-af-heart")]:
            with self.subTest(key=key):
                other = monitor.MonitoredJob.from_api({**current, key: value})
                self.assertIsNone(monitor.local_progress(self.root, other))
        for suffix, step in [("\nUploading to R2 ...", "upload"),
                             ("\nUpload complete.", "verification")]:
            log.write_text(output + suffix)
            self.assertEqual(monitor.local_progress(self.root, running)["step"], step)
        for invalid in [output + "\n" + claim, output.replace("author/", "../"),
                        output.replace("[ 2/3]", "[ 4/3]"), output.replace("R2 prefix:", "Local:")]:
            log.write_text(invalid)
            self.assertIsNone(monitor.local_progress(self.root, running))

    def test_static_assets_are_allowlisted_and_framing_blocked(self):
        for path in ("/", "/dashboard.js", "/dashboard.css", "/pdf-review.js"):
            status, body, headers = self.request(path, **{"X-Monitor-Token": ""})
            self.assertEqual(status, 200)
            self.assertTrue(body)
            self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
            self.assertNotIn(self.server.token.encode(), body)
        for path in ("/../../worker/.secrets/prod-owner-token", "/pipeline/.env", "/?token=anything"):
            self.assertEqual(self.request(path)[0], 404)

    def test_pdf_review_routes_authenticate_and_only_access_exact_review_pages(self):
        review_id = "b5c8faca-8397-4638-bb68-dfdc3841fb08"
        path = f"/api/pdf-review/{review_id}/pages/2"
        review = {"id": review_id, "title": "Private document", "pages": 3}
        png = b"\x89PNG\r\n\x1a\nfixture"
        with patch.object(web, "pdf_review") as pdf:
            pdf.summary.return_value = review
            pdf.progress.return_value = None
            pdf.page.return_value = {"page": 2, "blocks": []}
            pdf.image.return_value = png
            for route in ("/api/pdf-review", path, path + ".png"):
                self.assertEqual(self.request(route, **{"X-Monitor-Token": ""})[0], 401)
                self.assertEqual(self.request(route, **{"Sec-Fetch-Site": "cross-site"})[0], 403)
            self.assertEqual(pdf.mock_calls, [])
            for route in (f"/api/pdf-review/{review_id}/pages/0", path + ".pdf", path + "?file=secret",
                          "/api/pdf-review/../pages/1", f"/api/pdf-review/{review_id}/pages/123456"):
                self.assertEqual(self.request(route)[0], 404)
            self.assertEqual(pdf.mock_calls, [])
            self.api.list_jobs.side_effect = RuntimeError("Queue offline")
            status, body, headers = self.request("/api/pdf-review")
            self.assertEqual((status, json.loads(body)), (200, {"review": review, "progress": None}))
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.api.list_jobs.assert_not_called()
            self.assertEqual(json.loads(self.request(path)[1]), {"page": 2, "blocks": []})
            status, body, headers = self.request(path + ".png")
            self.assertEqual((status, body, headers["Content-Type"]), (200, png, "image/png"))
            self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
            pdf.page.assert_called_once_with(self.root, review_id, 2)
            pdf.image.assert_called_once_with(self.root, review_id, 2)
            pdf.page.side_effect = ValueError("Private document path")
            status, body, _ = self.request(path)
            self.assertEqual(status, 404)
            self.assertNotIn(b"Private document path", body)
            pdf.image.return_value = None
            self.assertEqual(self.request(path + ".png")[0], 404)

    def test_pdf_approval_requires_same_origin_json_and_bounded_edits(self):
        path = "/api/pdf-review/approve"
        review_id = "b5c8faca-8397-4638-bb68-dfdc3841fb08"
        edit = {"id": "page-1_heading", "role": "chapter", "text": "Chapter one"}
        payload = {"id": review_id, "edits": [edit]}
        with patch.object(web, "pdf_review") as pdf:
            for headers in ({"Origin": ""}, {"Origin": "https://foreign.example"},
                            {"X-Monitor-Token": ""}, {"Content-Type": "text/plain"}):
                self.assertIn(self.request(path, "POST", payload, **headers)[0], (401, 403))
            for edits in ("not a list", [edit] * 513, [{**edit, "id": "../../private"}],
                          [{**edit, "text": "x" * 301}], [{**edit, "text": "a\u0000b"}],
                          [{**edit, "role": "paragraph"}], [{**edit, "file": "secret"}]):
                self.assertEqual(self.request(path, "POST", {"id": review_id, "edits": edits})[0], 400)
            self.assertEqual(self.request(path, "POST", **{"Content-Length": str(256 * 1024 + 1)})[0], 400)
            pdf.approve.assert_not_called()
            self.assertEqual(self.request(path, "POST", payload)[0], 200)
            pdf.approve.assert_called_once_with(self.root, review_id, [edit])
            pdf.approve.side_effect = ValueError("Private document path")
            status, body, _ = self.request(path, "POST", payload)
            self.assertEqual(status, 409)
            self.assertNotIn(b"Private document path", body)

    def test_mutations_require_origin_token_json_and_small_object(self):
        payload = {"id": job()["id"], "action": "cancel"}
        for headers in ({"Origin": ""}, {"Origin": "https://evil.example"},
                        {"X-Monitor-Token": ""}, {"Content-Type": "text/plain"},
                        {"Content-Type": "application/x-www-form-urlencoded"}):
            self.assertIn(self.request("/api/job", "POST", payload, **headers)[0], (401, 403))
        self.assertEqual(self.request("/api/job", "POST", ["not an object"])[0], 400)
        self.assertEqual(self.request("/api/job", "POST", {"pad": "x" * 4096})[0], 400)
        self.api.cancel.assert_not_called()

    def test_action_validation_and_state_checks(self):
        job_id = job()["id"]
        self.assertEqual(self.request("/api/job", "POST", {"id": job_id, "action": "high"})[0], 200)
        self.api.set_priority.assert_called_once_with(job_id, True)
        self.assertEqual(self.request("/api/job", "POST", {"id": job_id, "action": "cancel"})[0], 200)
        self.api.cancel.assert_called_once_with(job_id)
        self.assertEqual(self.request("/api/job", "POST", {"id": job_id, "action": "retry"})[0], 409)
        self.assertEqual(self.request("/api/job", "POST", {"id": "../../secret", "action": "cancel"})[0], 400)
        self.assertEqual(self.request("/api/job", "POST", {"id": job_id, "action": "shell"})[0], 409)
        self.api.list_jobs.return_value = ([], [monitor.MonitoredJob.from_api(job(state="failed"))])
        self.assertEqual(self.request("/api/job", "POST", {"id": job_id, "action": "retry"})[0], 200)
        self.api.retry.assert_called_once_with(job_id)

    def test_retry_accepts_canceled_jobs_but_rejects_exhausted_attempts(self):
        for state in ("failed", "canceled"):
            for attempts in (2, 3):
                with self.subTest(state=state, attempts=attempts):
                    entry = job(state=state, attempts=attempts)
                    self.api.list_jobs.return_value = ([], [monitor.MonitoredJob.from_api(entry)])
                    self.api.retry.reset_mock()
                    status = self.request("/api/job", "POST", {"id": entry["id"], "action": "retry"})[0]
                    self.assertEqual(status, 200 if attempts < 3 else 409)
                    if attempts < 3:
                        self.api.retry.assert_called_once_with(entry["id"])
                    else:
                        self.api.retry.assert_not_called()

    def test_log_redaction_and_no_exception_leak(self):
        directory = self.root / "worker" / ".secrets"
        directory.mkdir(parents=True)
        secret = "owner-token-that-must-never-leak"
        (directory / "prod-owner-token").write_text(secret)
        with patch.object(monitor, "log_tail", return_value=f"secret {secret}"), patch.dict(
                web.os.environ, {"OPENAI_API_KEY": "private-openai-key"}):
            self.assertNotIn(secret, self.request()[1].decode())
            self.assertEqual(web.redact("private-openai-key", self.root), "[redacted]")
        self.api.list_jobs.side_effect = RuntimeError(secret)
        status, body, _ = self.request()
        self.assertEqual(status, 500)
        self.assertNotIn(secret.encode(), body)

    def test_start_consumer_and_unknown_route(self):
        with patch.object(monitor, "start_consumer", return_value=123) as start:
            self.assertEqual(self.request("/api/consumer/start", "POST", {})[0], 200)
            start.assert_called_once_with(self.root)
        self.assertEqual(self.request("/api/execute", "POST", {})[0], 400)

    def test_desktop_pause_and_resume_remain_available_during_queue_outage(self):
        self.server.on_start = Mock()
        self.server.on_pause = Mock()
        self.server.on_close = Mock()
        self.server.consumer_status = Mock(return_value={"running": True, "pid": 123, "state": "running"})
        self.api.list_jobs.side_effect = monitor.MonitorError("Could not reach the production queue API.")
        status, body, _ = self.request()
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["consumer"], self.server.consumer_status.return_value)
        self.assertIn("Could not reach", json.loads(body)["queue_error"])
        self.assertEqual(self.request("/api/consumer/pause", "POST", {}, Origin="https://evil.example")[0], 403)
        self.assertEqual(self.request("/api/consumer/pause", "POST", {}, **{"X-Monitor-Token": ""})[0], 401)
        self.server.on_pause.assert_not_called()
        self.assertEqual(self.request("/api/consumer/pause", "POST", {})[0], 200)
        self.assertEqual(self.request("/api/consumer/resume", "POST", {})[0], 200)
        self.assertEqual(self.request("/api/consumer/stop", "POST", {})[0], 400)
        self.server.on_pause.assert_called_once_with()
        self.server.on_start.assert_called_once_with()


class StopTests(unittest.TestCase):
    def test_busy_consumer_is_not_terminated(self):
        consumer, child = Mock(pid=10), Mock(pid=11)
        consumer.children.return_value = [child]
        consumer.cmdline.return_value = ["consume-jobs", monitor.API_BASE]
        child.cmdline.return_value = ["books", "process"]
        with patch.object(monitor, "find_consumer", return_value=consumer):
            with self.assertRaises(monitor.MonitorError):
                web.stop_idle_consumer(Mock(), Path("."))
        consumer.terminate.assert_not_called()
        child.terminate.assert_not_called()

    def test_queue_unavailable_resumes_consumer_and_fails_closed(self):
        consumer = Mock(pid=10)
        consumer.children.return_value = []
        consumer.cmdline.return_value = ["consume-jobs", monitor.API_BASE]
        api = Mock()
        api.list_jobs.side_effect = monitor.MonitorError("Offline")
        with patch.object(monitor, "find_consumer", return_value=consumer):
            with self.assertRaises(monitor.MonitorError):
                web.stop_idle_consumer(api, Path("."))
        consumer.suspend.assert_called_once()
        consumer.resume.assert_called_once()
        consumer.terminate.assert_not_called()

    def test_idle_consumer_stops_and_running_job_blocks(self):
        consumer = Mock(pid=10)
        consumer.children.return_value = []
        consumer.cmdline.return_value = ["consume-jobs", monitor.API_BASE]
        api = Mock()
        api.list_jobs.return_value = ([], [])
        with patch.object(monitor, "find_consumer", return_value=consumer):
            web.stop_idle_consumer(api, Path("."))
            consumer.terminate.assert_called_once()
            consumer.reset_mock()
            api.list_jobs.return_value = ([SimpleNamespace(state="running")], [])
            with self.assertRaises(monitor.MonitorError):
                web.stop_idle_consumer(api, Path("."))
            consumer.terminate.assert_not_called()
            consumer.resume.assert_called_once()


if __name__ == "__main__":
    unittest.main()
