"""Offline security and process-boundary tests for the PC job consumer."""

import hashlib
import io
import json
import sys
import tempfile
import unittest
import urllib.error
import zipfile
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import MagicMock, patch

from openshelf.pipeline import job_consumer as consumer


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class FakeAPI:
    base = "https://example.com/api/v1"
    token = "test-pc-token-longer-than-twenty-four"
    def __init__(self):
        self.posts = []

    def post(self, path, payload=None):
        self.posts.append((path, payload))
        return {"ok": True}

    def source_epub_cached(self, _source_id):
        return False


class FakeChild:
    returncode = 0

    def __init__(self):
        self.polls = 0
        self.terminated = False

    def poll(self):
        self.polls += 1
        return None if self.polls == 1 else 0

    def terminate(self):
        self.terminated = True

    def wait(self, timeout=None):
        self.returncode = -15
        return self.returncode


class ConsumerTests(unittest.TestCase):
    def test_account_document_api_sends_lease_only_to_exact_upload_routes(self):
        upload_id = "11111111-1111-4111-8111-111111111111"
        api = consumer.JobAPI(FakeAPI.base, FakeAPI.token)
        with tempfile.TemporaryDirectory() as folder, patch("urllib.request.build_opener") as make_opener:
            epub = Path(folder) / "book.epub"
            epub.write_bytes(b"validated reading EPUB")
            opener = make_opener.return_value
            opener.open.side_effect = [FakeResponse(b"original"), FakeResponse(b'{"reading_ready":true}'), FakeResponse(b"legacy")]
            self.assertEqual(api.download_owner_document(upload_id, lease_token="lease"), b"original")
            api.upload_document_reading(upload_id, epub, lease_token="lease")
            self.assertEqual(api.download_owner_document(upload_id), b"legacy")
            original, reading, legacy = [call.args[0] for call in opener.open.call_args_list]
            self.assertEqual(original.full_url, f"{FakeAPI.base}/internal/uploads/{upload_id}")
            self.assertEqual(reading.full_url, original.full_url + "/reading")
            self.assertEqual((original.get_method(), reading.get_method()), ("GET", "PUT"))
            self.assertEqual(reading.data, epub.read_bytes())
            for request in (original, reading):
                self.assertEqual(request.get_header("Authorization"), f"Bearer {FakeAPI.token}")
                self.assertEqual(request.get_header("X-lease-token"), "lease")
            self.assertIsNone(legacy.get_header("X-lease-token"))
            self.assertIsInstance(make_opener.call_args.args[0], consumer.NoRedirects)

    def test_standard_ebooks_url_and_edition_isolation(self):
        from openshelf.pipeline import standard_ebooks_source as se
        source_id = "standardebooks:lewis-carroll/alice/john-tenniel"
        good = se.epub_url(source_id)
        self.assertEqual(consumer.validate_epub_url(good, source_id), good)
        for bad in (good.replace("standardebooks.org", "evil.example"),
                    good.replace("john-tenniel", "other"), good + "&evil=1",
                    good.replace("https:", "http:"), good + "#fragment"):
            with self.assertRaises(ValueError):
                consumer.validate_epub_url(bad, source_id)
        self.assertNotEqual(se.title_slug("Alice", source_id), se.title_slug("Alice", "standardebooks:lewis-carroll/alice"))
        self.assertEqual(se.title_slug("Alice", "gutenberg:11"), "alice-g11")

    def test_standard_ebooks_consumer_preserves_source_and_publication_slug(self):
        from openshelf.pipeline import standard_ebooks_source as se
        source_id = "standardebooks:lewis-carroll/alice/john-tenniel"
        job = {"id": "job-se", "source_id": source_id, "title": "Alice", "author": "Lewis Carroll",
               "epub_url": se.epub_url(source_id), "build_id": "1234567890abcdef", "lease_token": "lease"}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            api = FakeAPI()
            with patch.object(consumer, "fetch_epub") as fetch, \
                    patch.object(consumer, "validate_local_epub"), \
                    patch.object(consumer, "check_spoken_text", return_value=100), \
                    patch.object(consumer.subprocess, "Popen", return_value=FakeChild()), \
                    patch.object(consumer.time, "sleep"):
                consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio", device="cuda")
            epub = fetch.call_args.args[2]
            self.assertIn("standard-ebooks", epub.parts)
            self.epub_rights.assert_called_once_with(epub, source_id)
            self.assertEqual(api.posts[-1][1]["title_slug"], se.title_slug("Alice", source_id))

    def setUp(self):
        recovery_patcher = patch.object(consumer, "production_recovery_active", return_value=False)
        recovery_patcher.start()
        self.addCleanup(recovery_patcher.stop)
        metadata_patcher = patch("openshelf.pipeline.epub_parser.read_book_metadata", return_value={"language": "en"})
        metadata_patcher.start()
        self.addCleanup(metadata_patcher.stop)
        patcher = patch.object(consumer, "verify_public_domain")
        self.rights = patcher.start()
        self.addCleanup(patcher.stop)
        epub_patcher = patch.object(consumer, "check_epub_rights")
        self.epub_rights = epub_patcher.start()
        self.addCleanup(epub_patcher.stop)

    def test_article_conversion_and_reclaim_revalidate_private_original(self):
        uid = "11111111-1111-4111-8111-111111111111"
        data = json.dumps({
            "title": "Workshop", "author": "Tester", "language": "en",
            "source_url": "https://example.invalid/workshop", "captured_at": "2026-10-04T12:00:00Z",
            "blocks": [{"id": "table", "type": "table", "columns": ["Task", "Time"],
                        "rows": [["Drying", "8 minutes"]]}],
        }).encode()
        proof = {"upload_id": uid, "format": "article", "article_version": 1, "user_upload": True,
                 "visibility": "private", "rights_acknowledged": True, "public_publication_acknowledged": False,
                 "sha256": hashlib.sha256(data).hexdigest()}
        job = {"id": "job", "source_id": f"ownerupload:{uid}", "build_id": "0123456789abcdef",
               "title": "Workshop", "author": "Tester", "language": "en", "provenance": proof}
        api = MagicMock(base=FakeAPI.base, token=FakeAPI.token)
        api.download_owner_document.return_value = data
        popen = consumer.subprocess.Popen
        conversions = []

        def launch(command, **kwargs):
            if command[2] == "openshelf.pipeline.owner_documents":
                self.assertNotIn("OPENAI_API_KEY", kwargs["env"])
                conversions.append(command)
                return popen(command, **kwargs)
            self.assertEqual(command[command.index("--user-upload-id") + 1], uid)
            self.assertEqual(command[command.index("--performance-direction") + 1], "off")
            return SimpleNamespace(returncode=0, poll=lambda: 0)

        with tempfile.TemporaryDirectory() as folder, patch.object(consumer.subprocess, "Popen", side_effect=launch):
            root = Path(folder)
            epub = root / "download" / ".user-books" / uid / "book.epub"

            def run():
                consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio",
                                     english_python="english-python", device="cpu")

            for lease in ("first", "reclaimed"):
                api.reset_mock()
                job["lease_token"] = lease
                run()
                api.download_owner_document.assert_called_once_with(uid, lease_token=lease)
                api.upload_document_reading.assert_called_once_with(uid, epub, lease_token=lease)
                self.assertTrue(api.post.call_args.args[1]["success"])
                self.assertFalse(epub.with_suffix(".original").exists())
            self.assertEqual(len(conversions), 1)
            self.rights.assert_not_called()
            api.reset_mock()
            api.download_owner_document.return_value = b"changed"
            with self.assertRaisesRegex(ValueError, "hash mismatch"):
                run()
            api.upload_document_reading.assert_not_called()
            for change in ({"visibility": "public", "public_publication_acknowledged": True},
                           {"article_version": True}, {"article_version": 2}):
                api.reset_mock()
                job["provenance"] = {**proof, **change}
                with self.assertRaisesRegex(ValueError, "invalid private article job"):
                    run()
                api.download_owner_document.assert_not_called()

    def test_pause_while_converting_releases_after_removing_temporary_files(self):
        uid = "11111111-1111-4111-8111-111111111111"
        job = {"id": "job", "lease_token": "lease", "source_id": f"ownerupload:{uid}",
               "build_id": "0123456789abcdef", "title": "Workshop", "author": "Tester",
               "provenance": {"format": "txt", "upload_id": uid, "visibility": "private",
                              "rights_acknowledged": True, "user_upload": True,
                              "public_publication_acknowledged": False, "sha256": hashlib.sha256(b"Text").hexdigest()}}
        api = MagicMock()
        api.download_owner_document.return_value = b"Text"
        with tempfile.TemporaryDirectory() as folder, patch.object(consumer.subprocess, "Popen") as launch, \
                patch.object(consumer, "terminate_child_tree") as terminate:
            root = Path(folder)
            audio = root / "audio"
            audio.mkdir()

            def request_pause(payload, timeout):
                (audio / f"consumer-stop-{consumer.os.getpid()}.request").touch()
                raise consumer.subprocess.TimeoutExpired("extract", timeout)

            launch.return_value.communicate.side_effect = request_pause
            with self.assertRaises(consumer.PauseRequested):
                consumer.process_job(api, job, download_root=root / "download", audio_root=audio, device="cpu")
            terminate.assert_called_once_with(launch.return_value)
            self.assertFalse(list(root.rglob("*.original")))
            self.assertTrue(api.post.call_args.args[0].endswith("/release"))
            api.upload_document_reading.assert_not_called()

    def test_only_exact_gutenberg_https_url_is_accepted(self):
        good = "https://www.gutenberg.org/ebooks/11.epub3.images"
        self.assertEqual(consumer.validate_epub_url(good, "gutenberg:11"), good)
        for bad in ["http://www.gutenberg.org/ebooks/11.epub", "https://evil.example/ebooks/11.epub",
                    "https://www.gutenberg.org/ebooks/12.epub", "https://www.gutenberg.org.evil.example/ebooks/11.epub",
                    "https://www.gutenberg.org/ebooks/11.epub#fragment"]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                consumer.validate_epub_url(bad, "gutenberg:11")
        with self.assertRaises(ValueError):
            consumer.GutenbergRedirects("gutenberg:11").redirect_request(
                None, None, 302, "redirect", {}, "https://127.0.0.1/ebooks/11.epub")

    def test_download_requires_real_epub_and_size_bound(self):
        memory = io.BytesIO()
        with zipfile.ZipFile(memory, "w") as archive:
            archive.writestr("META-INF/container.xml", "<container/>")
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "book.epub"
            with patch("urllib.request.build_opener") as opener:
                opener.return_value.open.return_value = FakeResponse(memory.getvalue())
                consumer.fetch_epub("https://www.gutenberg.org/ebooks/11.epub", "gutenberg:11", target)
            self.assertTrue(zipfile.is_zipfile(target))
            with patch("urllib.request.build_opener") as opener:
                opener.return_value.open.return_value = FakeResponse(b"<html>not an EPUB</html>")
                with self.assertRaises(ValueError):
                    consumer.fetch_epub("https://www.gutenberg.org/ebooks/11.epub", "gutenberg:11", target)
            self.assertTrue(target.exists())

    def test_epub_expanded_size_is_checked_before_decompression(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "book.epub"
            with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
                archive.writestr("large.txt", "x" * 1024)
            with patch.object(consumer, "MAX_EXPANDED_BYTES", 512):
                with self.assertRaisesRegex(ValueError, "expands beyond limits"):
                    consumer.validate_local_epub(target)

    def test_zip_directory_limit_precedes_zipfile_allocation(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "book.epub"
            with zipfile.ZipFile(target, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
                archive.writestr("chapter.xhtml", "<p>words</p>")
            with patch.object(consumer, "MAX_EPUB_ENTRIES", 1), \
                    patch.object(consumer.zipfile, "ZipFile") as parser:
                with self.assertRaisesRegex(ValueError, "directory exceeds limits"):
                    consumer.validate_local_epub(target)
                parser.assert_not_called()

    def test_empty_spoken_text_is_rejected_before_pipeline(self):
        job = {"id": "job-1", "source_id": "gutenberg:11", "title": "Alice", "author": "Lewis Carroll",
               "epub_url": "https://www.gutenberg.org/ebooks/11.epub", "build_id": "1234567890abcdef", "lease_token": "lease"}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            epub = root / "download" / "gutenberg" / "lewis-carroll" / "alice-g11.epub"
            epub.parent.mkdir(parents=True)
            with zipfile.ZipFile(epub, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
            api = FakeAPI()
            with patch.object(consumer, "check_spoken_text", side_effect=ValueError("EPUB has no spoken words")), \
                    patch.object(consumer.subprocess, "Popen") as popen:
                with self.assertRaisesRegex(ValueError, "no spoken words"):
                    consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio",
                                         device="cuda")
            popen.assert_not_called()
            self.rights.assert_called_once_with("gutenberg:11")
            self.epub_rights.assert_called_once_with(epub, "gutenberg:11")
            self.assertEqual(api.posts[-1][1]["error_code"], "ValueError")

    def test_spoken_text_accepts_large_books_and_counts_headings(self):
        parser = ModuleType("openshelf.pipeline.epub_parser")
        parser.parse_epub = lambda _path: [SimpleNamespace(
            word_count=999_999, heading=SimpleNamespace(spoken_text="Chapter One"))]
        with patch.dict(sys.modules, {"openshelf.pipeline.epub_parser": parser}):
            self.assertEqual(consumer.check_spoken_text(Path("unused.epub")), 1_000_001)

    def test_unlimited_word_budget_still_rejects_empty_text(self):
        parser = ModuleType("openshelf.pipeline.epub_parser")
        parser.parse_epub = lambda _path: []
        with patch.dict(sys.modules, {"openshelf.pipeline.epub_parser": parser}):
            with self.assertRaisesRegex(ValueError, "no spoken words"):
                consumer.check_spoken_text(Path("unused.epub"))

    def test_exact_book_command_keeps_build_and_resumes_only_existing_run(self):
        job = {"id": "job-1", "source_id": "gutenberg:11", "title": "Alice", "author": "Lewis Carroll",
               "epub_url": "https://www.gutenberg.org/ebooks/11.epub", "build_id": "1234567890abcdef", "lease_token": "lease"}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            epub = root / "download" / "gutenberg" / "lewis-carroll" / "alice-g11.epub"
            epub.parent.mkdir(parents=True)
            with zipfile.ZipFile(epub, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
            api = FakeAPI()
            child = FakeChild()
            with patch.object(consumer.subprocess, "Popen", return_value=child) as popen, \
                    patch.object(consumer, "check_spoken_text", return_value=150_000) as budget, patch.object(consumer.time, "sleep"):
                consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio", device="cuda")
            budget.assert_called_once_with(epub)
            command = popen.call_args.args[0]
            self.assertIn("--epub", command)
            self.assertIn(str(epub), command)
            self.assertIn("1234567890abcdef", command)
            self.assertNotIn("--resume", command)
            self.assertEqual(api.posts[-1][1]["success"], True)
            run = root / "audio" / "lewis-carroll" / "alice-g11" / "audio" / "kokoro-af-heart" / "builds" / "1234567890abcdef" / "run.json"
            run.parent.mkdir(parents=True)
            run.write_text("{}")
            with patch.object(consumer.subprocess, "Popen", return_value=FakeChild()) as popen, \
                    patch.object(consumer, "check_spoken_text", return_value=1000), patch.object(consumer.time, "sleep"):
                consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio", device="cuda")
            self.assertIn("--resume", popen.call_args.args[0])

    def test_expressive_job_uses_chatterbox_and_local_openai_direction(self):
        job = {"id": "job-2", "source_id": "gutenberg:11", "title": "Alice", "author": "Lewis Carroll",
               "epub_url": "https://www.gutenberg.org/ebooks/11.epub", "build_id": "1234567890abcdef",
               "lease_token": "lease", "mode": "expressive"}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            epub = root / "download" / "gutenberg" / "lewis-carroll" / "alice-g11.epub"
            epub.parent.mkdir(parents=True)
            with zipfile.ZipFile(epub, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
            api = FakeAPI()
            with patch.object(consumer, "OPENAI_API_KEY", "test-local-key"), \
                    patch.object(consumer.subprocess, "Popen", return_value=FakeChild()) as popen, \
                    patch.object(consumer, "check_spoken_text", return_value=1_000_001) as budget, \
                    patch.object(consumer.time, "sleep"):
                consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio",
                                     device="cuda")
            command = popen.call_args.args[0]
            self.assertEqual(command[command.index("--engine") + 1], "chatterbox")
            self.assertEqual(command[command.index("--voice") + 1], "chatterbox-af_heart")
            self.assertEqual(command[command.index("--rendition") + 1], "chatterbox-af-heart")
            self.assertEqual(command[command.index("--performance-direction") + 1], "batched")
            self.assertEqual(popen.call_args.kwargs["env"]["LLM_PROVIDER"], "openai")
            self.assertNotIn("test-local-key", str(api.posts))
            budget.assert_called_once_with(epub)

            with patch.object(consumer, "OPENAI_API_KEY", ""), \
                    patch.object(consumer, "check_spoken_text", return_value=1000), \
                    patch.object(consumer.subprocess, "Popen") as rejected:
                with self.assertRaisesRegex(ValueError, "OpenAI direction is not configured"):
                    consumer.process_job(api, job, download_root=root / "download", audio_root=root / "audio",
                                         device="cuda")
            rejected.assert_not_called()

    def test_api_rejects_non_tls_remote_endpoint(self):
        with self.assertRaises(ValueError):
            consumer.JobAPI("http://example.com/api/v1", "a" * 32)
        consumer.JobAPI("http://localhost:8787/api/v1", "a" * 32)

    def test_claim_only_advertises_expressive_with_a_local_key(self):
        class EmptyQueue(FakeAPI):
            def post(self, path, payload=None):
                super().post(path, payload)
                return {"job": None}
        for key, expected in [("", False), ("test-local-key", True)]:
            with self.subTest(configured=expected), patch.object(consumer, "OPENAI_API_KEY", key), \
                    patch.object(consumer, "JobAPI", return_value=EmptyQueue()) as connect, \
                    patch.object(consumer, "document_runtime_ready", return_value=True), \
                    patch.object(consumer, "english_runtime", return_value=None), \
                    patch.object(consumer, "mandarin_runtime", return_value=None):
                self.assertEqual(consumer.main(["--api-base", "https://example.com/api/v1", "--once"]), 0)
                request = connect.return_value.posts[0]
                self.assertEqual(request, ("/internal/generation-jobs/claim", {"expressive": expected, "mandarin": False, "documents": True, "user_documents": True, "articles": True, "pdf_layout": True, "english": True}))
                self.assertNotIn(key or "unconfigured", str(request))

    def test_pause_stops_synthesis_before_release_and_never_finishes_job(self):
        job = {"id": "one", "source_id": "gutenberg:11", "title": "Alice", "author": "Lewis Carroll",
               "epub_url": "https://www.gutenberg.org/ebooks/11.epub", "build_id": "1234567890abcdef",
               "lease_token": "active", "attempts": 3}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            epub = root / "download" / "gutenberg" / "lewis-carroll" / "alice-g11.epub"
            epub.parent.mkdir(parents=True)
            with zipfile.ZipFile(epub, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
            (root / "audio").mkdir()
            marker = root / "audio" / f"consumer-stop-{consumer.os.getpid()}.request"
            for rejected in [False, True]:
                child = FakeChild()
                child.poll = lambda: None if not child.terminated else -15
                class PausingAPI(FakeAPI):
                    def post(self, path, payload=None):
                        super().post(path, payload)
                        if path.endswith("/release"):
                            if not child.terminated:
                                raise AssertionError("lease returned before synthesis stopped")
                            if rejected:
                                raise OSError("connection lost")
                api = PausingAPI()
                with patch.object(consumer.subprocess, "Popen", return_value=child), \
                        patch.object(consumer, "check_spoken_text", return_value=100), \
                        patch.object(consumer.time, "sleep", side_effect=lambda _: marker.touch()), \
                        self.assertRaises(consumer.PauseRequested) as error:
                    consumer.process_job(api, job, download_root=root / "download",
                                         audio_root=root / "audio", device="cpu")
                self.assertEqual(bool(error.exception.__cause__), rejected)
                self.assertFalse(marker.exists())
                self.assertTrue(child.terminated)
                self.assertEqual(api.posts[-1], ("/internal/generation-jobs/one/release", {"lease_token": "active"}))
                self.assertFalse(any(path.endswith("/finish") for path, _ in api.posts))

    def test_pause_before_claim_and_during_idle_wait(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(consumer, "PROJECT_ROOT", Path(folder)):
            audio = Path(folder) / "audio"
            audio.mkdir()
            (audio / "consumer-stop-999999999.request").touch()
            consumer.pause_point(audio)
            marker = audio / f"consumer-stop-{consumer.os.getpid()}.request"
            marker.touch()
            consumer.os.utime(marker, (1, 1))
            consumer.pause_point(audio)
            marker.touch()
            api = FakeAPI()
            with self.assertRaises(consumer.PauseRequested):
                consumer.consume(api, SimpleNamespace(once=False), None, None, True, True)
            self.assertEqual(api.posts, [])
            with patch.object(consumer.time, "sleep", side_effect=lambda _: marker.touch()), \
                    self.assertRaises(consumer.PauseRequested):
                consumer.wait_for_work(45)

    def test_rejected_heartbeat_stops_pipeline_immediately(self):
        job = {"id": "job-1", "source_id": "gutenberg:11", "title": "Alice", "author": "Lewis Carroll",
               "epub_url": "https://www.gutenberg.org/ebooks/11.epub", "build_id": "1234567890abcdef", "lease_token": "lease"}
        class RejectedAPI(FakeAPI):
            def post(self, path, payload=None):
                if path.endswith("/heartbeat"):
                    raise urllib.error.HTTPError("https://example.com", 409, "Lease lost", {}, None)
                return super().post(path, payload)
        class RunningChild(FakeChild):
            def poll(self):
                return -15 if self.terminated else None
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            epub = root / "download" / "gutenberg" / "lewis-carroll" / "alice-g11.epub"
            epub.parent.mkdir(parents=True)
            with zipfile.ZipFile(epub, "w") as archive:
                archive.writestr("META-INF/container.xml", "<container/>")
            child = RunningChild()
            with patch.object(consumer.subprocess, "Popen", return_value=child), \
                    patch.object(consumer, "check_spoken_text", return_value=1000), \
                    patch.object(consumer.time, "sleep"), \
                    patch.object(consumer.time, "monotonic", side_effect=[0, 0, 31, 31, 31]):
                with self.assertRaisesRegex(RuntimeError, "lease rejected"):
                    consumer.process_job(RejectedAPI(), job, download_root=root / "download",
                                         audio_root=root / "audio", device="cuda")
            self.assertTrue(child.terminated)

    def test_books_cli_dispatches_consumer(self):
        from openshelf.pipeline import books
        with patch.object(consumer, "main", return_value=7) as run:
            self.assertEqual(books.main(["consume-jobs", "--api-base", "https://example.com/api/v1",
                                         "--once", "--device", "cuda"]), 7)
        run.assert_called_once_with(["--api-base", "https://example.com/api/v1", "--sync-pages", "0",
                                     "--device", "cuda", "--once"])

    def test_legacy_sync_page_limit_prevents_large_d1_import(self):
        with patch("sys.stderr", new_callable=io.StringIO) as errors:
            with self.assertRaises(SystemExit) as exit_status:
                consumer.main(["--api-base", "https://example.com/api/v1", "--sync-pages", "11"])
        self.assertEqual(exit_status.exception.code, 2)
        self.assertIn("--sync-pages must be 0..10", errors.getvalue())


class RecoveryClaimGuardTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.state = self.root / "audio/source-recovery.json"
        self.state.parent.mkdir()
        self.lock = self.state.with_suffix(".json.lock")
        self.lock.write_text(json.dumps({"pid": 321, "created": 123.5}), encoding="utf-8")
        self.arguments = ["python", "-u", "pipeline/scripts/openshelf-pipeline.py", "ops", "recover-source-job",
                          "--source-build", "audio/author/title/audio/qwen3-serena/builds/aaaaaaaaaaaaaaaa",
                          "--state-file", "audio/source-recovery.json"]
        self.process = SimpleNamespace(pid=321, info={"cmdline": self.arguments, "create_time": 123.5},
                                       cwd=lambda: str(self.root), is_running=lambda: True)

    def active(self):
        with patch("psutil.process_iter", return_value=[self.process]):
            return consumer.production_recovery_active(self.root)

    def test_exact_workspace_recovery_and_pid_lock_pause_claims(self):
        self.assertTrue(self.active())
        self.lock.write_text(json.dumps({"pid": 321, "created": 100.0}), encoding="utf-8")
        self.assertFalse(self.active())

    def test_foreign_workspace_or_unrelated_process_does_not_pause(self):
        self.process.cwd = lambda: str(self.root / "foreign")
        self.assertFalse(self.active())
        self.process.cwd = lambda: str(self.root)
        self.process.info["cmdline"] = ["python", "pipeline/scripts/openshelf-pipeline.py", "ops", "doctor"]
        self.assertFalse(self.active())

    def test_foreign_entrypoint_or_state_path_does_not_pause(self):
        self.process.info["cmdline"] = [argument.replace("pipeline/scripts/", "foreign/scripts/")
                                        for argument in self.arguments]
        self.assertFalse(self.active())
        self.process.info["cmdline"] = [argument.replace("audio/source-recovery.json", "../foreign.json")
                                        for argument in self.arguments]
        self.assertFalse(self.active())

    def test_ordinary_once_consumer_does_not_claim_during_recovery(self):
        with patch.object(consumer, "JobAPI", return_value=FakeAPI()) as connect, \
                patch.object(consumer, "production_recovery_active", return_value=True), \
                patch.object(consumer, "mandarin_runtime", return_value=None), \
                patch.object(consumer, "english_runtime", return_value=None), \
                patch.object(consumer, "document_runtime_ready", return_value=True):
            self.assertEqual(consumer.main(["--api-base", "https://example.com/api/v1", "--once"]), 0)
        self.assertEqual(connect.return_value.posts, [])


class RightsTests(unittest.TestCase):
    def test_standard_ebooks_embedded_rights_require_exact_edition(self):
        source_id = "standardebooks:lewis-carroll/alice/john-tenniel"
        identity = "https://standardebooks.org/ebooks/lewis-carroll/alice/john-tenniel"
        rights = ("The source text and artwork in this ebook are believed to be in the United States public domain; "
                  "the creators dedicate their contributions to the worldwide public domain via "
                  "https://creativecommons.org/publicdomain/zero/1.0/.")
        with tempfile.TemporaryDirectory() as folder:
            epub = Path(folder) / "book.epub"
            def write(identifier, statement):
                with zipfile.ZipFile(epub, "w") as archive:
                    archive.writestr("content.opf", '<package xmlns:dc="http://purl.org/dc/elements/1.1/">'
                                     f'<dc:identifier>{identifier}</dc:identifier><dc:rights>{statement}</dc:rights></package>')
            write(identity, rights)
            consumer.check_epub_rights(epub, source_id)
            for identifier, statement in ((identity.replace("/alice/", "/other/"), rights),
                                          (identity, "CC0"), (identity, "Public domain in the USA.")):
                write(identifier, statement)
                with self.assertRaises(consumer.RightsNotVerified):
                    consumer.check_epub_rights(epub, source_id)

    def test_embedded_epub_rights_and_copyright_banner(self):
        package = ('<package xmlns:dc="http://purl.org/dc/elements/1.1/">'
                   '<dc:rights>{}</dc:rights></package>')
        with tempfile.TemporaryDirectory() as folder:
            epub = Path(folder) / "book.epub"
            def write(rights, body):
                with zipfile.ZipFile(epub, "w") as archive:
                    archive.writestr("OEBPS/content.opf", package.format(rights))
                    archive.writestr("OEBPS/chapter.xhtml", body)
            write("Public domain in the USA.", "<p>Alice went down the rabbit hole.</p>")
            consumer.check_epub_rights(epub)
            write("Copyrighted. Read the copyright notice inside this book for details.", "<p>Text</p>")
            with self.assertRaises(consumer.RightsNotVerified):
                consumer.check_epub_rights(epub)
            write("Public domain in the USA.",
                  "<p>*** This is a COPYRIGHTED Project Gutenberg eBook. Details Below. ***</p>")
            with self.assertRaises(consumer.RightsNotVerified):
                consumer.check_epub_rights(epub)

    def test_official_rdf_must_explicitly_say_public_domain(self):
        def rdf(rights):
            return (f'<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
                    f'xmlns:dcterms="http://purl.org/dc/terms/" '
                    f'xmlns:pgterms="http://www.gutenberg.org/2009/pgterms/">'
                    f'<pgterms:ebook rdf:about="ebooks/11"><dcterms:rights>{rights}</dcterms:rights>'
                    f'</pgterms:ebook><pgterms:file '
                    f'rdf:about="https://www.gutenberg.org/ebooks/11.epub.images">'
                    f'<rdf:value>application/epub+zip</rdf:value></pgterms:file></rdf:RDF>').encode()
        for rights, allowed in [("Public domain in the USA.", True), ("Copyrighted.", False),
                                ("Rights unknown", False)]:
            with self.subTest(rights=rights), patch.object(consumer.urllib.request, "build_opener") as opener:
                opener.return_value.open.return_value = FakeResponse(rdf(rights))
                if allowed:
                    consumer.verify_public_domain("gutenberg:11")
                else:
                    with self.assertRaises(consumer.RightsNotVerified):
                        consumer.verify_public_domain("gutenberg:11")
                self.assertIn("/cache/epub/11/pg11.rdf", opener.return_value.open.call_args.args[0].full_url)

    def test_malformed_or_oversized_rights_fail_closed(self):
        for payload in (b"<invalid", b"<!DOCTYPE x><rights>Public domain in the USA.</rights>",
                        b"x" * (consumer.MAX_RIGHTS_BYTES + 1)):
            with self.subTest(size=len(payload)), patch.object(consumer.urllib.request, "build_opener") as opener:
                opener.return_value.open.return_value = FakeResponse(payload)
                with self.assertRaises(consumer.RightsNotVerified):
                    consumer.verify_public_domain("gutenberg:11")

    def test_gutendex_sync_skips_copyrighted_or_unknown_books(self):
        def record(number, copyright):
            return {"id": number, "copyright": copyright, "media_type": "Text",
                    "languages": ["en"], "title": f"Book {number}", "authors": [{"name": "Writer"}],
                    "formats": {"application/epub+zip":
                                f"https://www.gutenberg.org/ebooks/{number}.epub.images"}}
        page = {"results": [record(11, False), record(12, True), record(13, None)], "next": None}
        def cache_book(api, book):
            api.post("/internal/source-books/sync", {"books": [book]})
        with patch.object(consumer.urllib.request, "urlopen", return_value=FakeResponse(json.dumps(page).encode())), \
                patch("openshelf.pipeline.source_catalog.cache_book", side_effect=cache_book), \
                patch.object(consumer, "verify_public_domain", return_value={"rights_statement": "Public domain in the USA."}):
            api = FakeAPI()
            self.assertEqual(consumer.sync_gutenberg(api, 1), 1)
        self.assertEqual([item["source_id"] for item in api.posts[0][1]["books"]], ["gutenberg:11"])


if __name__ == "__main__":
    unittest.main()
