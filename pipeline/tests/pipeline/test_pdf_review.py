"""Test the local review boundary independently from the optional document models."""
import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from openshelf.pipeline import job_consumer, pdf_conversion, pdf_review


class ReviewTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.session = pdf_review.start(self.root / "audio")
        self.id = self.session.name
        self.document = {
            "engine": "docling", "pages": 2, "reviewer": "qwen3:8b",
            "blocks": [
                {"id": "a", "role": "chapter", "text": "Title", "page": 1, "uncertain": False},
                {"id": "b", "role": "artifact", "text": "2", "page": 2, "uncertain": False},
                {"id": "c", "role": "paragraph", "text": "Notes", "page": 2, "uncertain": True,
                 "spans": [{"start": 0, "end": 5, "style": "strong"}]},
                {"id": "d", "role": "table", "text": "", "page": 2, "uncertain": False},
            ],
        }
        pdf_review.publish(self.session, b"fixture", self.document, "Book", "en", False)
        self.assertIsNone(pdf_review.summary(self.root))
        (self.session / "alive").touch()

    def test_lease_scope_edit_and_retire(self):
        summary = pdf_review.summary(self.root)
        self.assertEqual((summary["removed"], summary["tables"], summary["first_uncertain"]), (1, 1, 2))
        self.assertEqual([x["text"] for x in summary["chapters"]], ["Title"])
        self.assertEqual(len(pdf_review.page(self.root, self.id, 2)["blocks"]), 3)
        edits = [{"id": "c", "role": "chapter", "text": "第二章"}]
        pdf_review.approve(self.root, self.id, edits)
        result = pdf_review.apply_edits(self.document, pdf_review.read_json(self.session / "approved"))
        self.assertEqual(result["blocks"][2]["text"], "第二章")
        self.assertNotIn("spans", result["blocks"][2])
        self.assertIsNone(pdf_review.summary(self.root))
        with self.assertRaises(ValueError):
            pdf_review.approve(self.root, self.id, [])
        pdf_review.finish(self.session)
        self.assertFalse(self.session.exists())

    def test_reject_invalid_or_stale_edits(self):
        edit = {"id": "a", "role": "chapter"}
        for edits in ([edit, edit], [{**edit, "id": "unknown"}], [{**edit, "role": "table"}],
                      [{**edit, "id": "d"}], [{**edit, "text": "a\nb"}], [{**edit, "text": "a" * 301}],
                      [{**edit, "role": "paragraph", "text": "rewritten"}], [{**edit, "bogus": True}], [None]):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                pdf_review.approve(self.root, self.id, edits)
        with self.assertRaises(ValueError):
            pdf_review.page(self.root, "../other", 1)
        with self.assertRaises(ValueError):
            pdf_review.image(self.root, self.id, 3)
        os.utime(self.session / "alive", (1, 1))
        self.assertIsNone(pdf_review.summary(self.root))
        with self.assertRaises(ValueError):
            pdf_review.approve(self.root, self.id, [])

    def test_pdf_child_environment_drops_secrets(self):
        with patch.dict(os.environ, {"OPENSHELF_PC_TOKEN": "token", "R2_SECRET_KEY": "key", "OPENAI_API_KEY": "key"}):
            env = pdf_review.environment()
        self.assertEqual(env["HF_HUB_OFFLINE"], "1")
        self.assertEqual(env["CUDA_VISIBLE_DEVICES"], "-1")
        self.assertFalse({"OPENSHELF_PC_TOKEN", "R2_SECRET_KEY", "OPENAI_API_KEY"} & env.keys())

    def test_approval_reaches_packager_and_is_pinned_across_retry(self):
        original = self.root / "input.pdf"
        original.write_bytes(b"fixture")
        metadata = {"format": "pdf", "title": "Book", "language": "en",
                    "sha256": hashlib.sha256(b"fixture").hexdigest()}
        correction = [{"id": "a", "role": "chapter", "text": "The first chapter"}]
        with patch.object(pdf_conversion, "validate_pdf_input"), \
                patch.object(pdf_conversion, "analyze_pdf", return_value=self.document) as layout, \
                patch.object(pdf_conversion, "review_pdf", return_value=self.document) as qwen, \
                patch.object(pdf_conversion, "create_epub") as package, \
                patch.object(pdf_conversion.time, "sleep",
                             side_effect=lambda _: pdf_review.approve(self.root, self.id, correction)):
            for _ in range(2):
                pdf_conversion.convert(original, self.root / "reader.epub", self.session, "always", metadata)
                self.assertEqual(package.call_args.kwargs["pdf_document"]["blocks"][0]["text"], "The first chapter")
            layout.assert_called_once()
            qwen.assert_called_once()
            self.assertEqual(package.call_count, 2)

    def test_review_is_server_authorized_and_heartbeat_continues(self):
        for allowed in (True, False, "true"):
            with self.subTest(allowed=allowed), patch.dict(os.environ, {"OPENSHELF_PDF_REVIEW": "always"}), \
                    patch.object(job_consumer.subprocess, "Popen") as launch, \
                    patch.object(job_consumer.time, "monotonic", side_effect=[0, 0, 31, 32]):
                api = MagicMock()
                job = {"id": "job", "lease_token": "active", "pdf_review": allowed}
                child = launch.return_value
                child.communicate.side_effect = [subprocess.TimeoutExpired("pdf", 1), (None, None)]
                child.returncode = 0
                pending = self.root / "book.pending.epub"
                pending.write_bytes(b"book")
                job_consumer._convert_pdf(api, job, self.root / "book.original", pending, {}, self.root / "audio")
                self.assertEqual(launch.call_args.args[0][-1], "always" if allowed is True else "off")
                self.assertEqual(sum(c.args[0].endswith("/heartbeat") for c in api.post.call_args_list), 2)
                self.assertFalse(Path(launch.call_args.args[0][-2]).exists())

    def test_review_deadline_stops_child_before_release(self):
        api = MagicMock()
        job = {"id": "job", "lease_token": "active", "pdf_review": True}
        with patch.dict(os.environ, {"OPENSHELF_PDF_REVIEW": "always"}), \
                patch.object(job_consumer.subprocess, "Popen") as launch, \
                patch.object(job_consumer, "terminate_child_tree") as stop, \
                patch.object(job_consumer.time, "monotonic", side_effect=[0, 1, 3602, 3603]), \
                patch.object(pdf_review, "read_json", return_value="review"):
            child = launch.return_value
            child.poll.return_value = None
            child.communicate.side_effect = subprocess.TimeoutExpired("pdf", 1)
            with self.assertRaises(job_consumer.PauseRequested):
                job_consumer._convert_pdf(api, job, self.root / "book.original", self.root / "book.pending.epub",
                                          {}, self.root / "audio")
            stop.assert_called_once_with(child)
            self.assertFalse(Path(launch.call_args.args[0][-2]).exists())
