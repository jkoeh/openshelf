"""Offline desktop lifecycle and credential-boundary tests."""
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openshelf.pipeline import job_monitor as monitor
from openshelf.pipeline import job_monitor_desktop as desktop


class DesktopTests(unittest.TestCase):
    def test_native_auth_only_reaches_local_api_from_same_origin(self):
        origin, token = "http://127.0.0.1:12345", "private-session-token"
        for url, headers, expected in (
            (origin + "/api/status", {}, True),
            (origin + "/api/close", {"Origin": origin, "Sec-Fetch-Site": "same-origin"}, True),
            (origin + "/dashboard.js", {}, False),
            ("https://evil.example/api/status", {}, False),
            (origin + ".evil.example/api/status", {}, False),
            ("http://127.0.0.1:12346/api/status", {}, False),
            (origin + "/api/status", {"Origin": "https://evil.example"}, False),
            (origin + "/api/status", {"Sec-Fetch-Site": "cross-site"}, False),
        ):
            with self.subTest(url=url, headers=headers):
                request = SimpleNamespace(url=url, headers=headers.copy())
                desktop.authenticate_request(request, origin, token)
                self.assertEqual(request.headers.get("X-Monitor-Token") == token, expected)

    def test_empty_frontend_token_is_replaced_without_duplicate_headers(self):
        request = SimpleNamespace(url="http://127.0.0.1:12345/api/status",
                                  headers={"x-monitor-token": ""})
        desktop.authenticate_request(request, "http://127.0.0.1:12345", "secret")
        self.assertEqual(request.headers, {"X-Monitor-Token": "secret"})

    def test_launch_adopts_process_and_close_requests_graceful_stop_once(self):
        server, job, process = Mock(), Mock(), Mock(pid=123)
        server.serve_forever.side_effect = lambda: event.wait(5)
        server.shutdown.side_effect = lambda: event.set()
        event = threading.Event()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            request = root / "audio" / "consumer-stop-123.request"

            def wait(timeout):
                self.assertEqual(timeout, desktop.PAUSE_TIMEOUT)
                self.assertEqual(request.read_bytes(), b"")
                job.close.assert_not_called()
                return 0

            process.wait.side_effect = wait
            studio = desktop.Studio(root=root, job=job, server=server)
            with patch.object(monitor, "start_consumer", return_value=123) as start, patch.object(
                    desktop.psutil, "Process", return_value=process):
                studio.start()
                job.attach.assert_called_once_with(process)
                start.assert_called_once_with(root)
            studio.close()
            studio.close()
            self.assertFalse(request.exists())
        job.close.assert_called_once()
        server.shutdown.assert_called_once()
        server.server_close.assert_called_once()
        self.assertFalse(studio.thread.is_alive())
        with self.assertRaises(monitor.MonitorError):
            studio.start_consumer()

    def test_pause_reports_unconfirmed_release_and_resume_uses_fresh_group(self):
        previous, resumed = Mock(pid=123), Mock(pid=456)
        previous.wait.return_value = 2
        resumed.is_running.return_value = True
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            studio = desktop.Studio(root=root, job=Mock(), server=Mock())
            studio.process = previous
            with self.assertRaisesRegex(monitor.MonitorError, "without confirming release"):
                studio.pause_consumer()
            self.assertEqual(studio.consumer_status(), {"state": "paused", "running": False, "pid": None})
            self.assertFalse((root / "audio" / "consumer-stop-123.request").exists())
            with (patch.object(desktop, "ConsumerJob") as group,
                  patch.object(monitor, "start_consumer", return_value=456) as start,
                  patch.object(desktop.psutil, "Process", return_value=resumed)):
                self.assertEqual(studio.start_consumer(), 456)
                self.assertEqual(studio.start_consumer(), 456)
            start.assert_called_once_with(root)
            group.return_value.attach.assert_called_once_with(resumed)
            self.assertEqual(studio.consumer_status(), {"state": "running", "running": True, "pid": 456})

    def test_pause_timeout_closes_group_and_waits_for_previous_process_before_resume(self):
        group, process = Mock(), Mock(pid=123)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            request = root / "audio" / "consumer-stop-123.request"
            studio = desktop.Studio(root=root, job=group, server=Mock())
            studio.process = process

            def wait(timeout):
                self.assertTrue(request.exists())
                if timeout == desktop.PAUSE_TIMEOUT:
                    group.close.assert_not_called()
                else:
                    group.close.assert_called_once()
                raise desktop.psutil.TimeoutExpired(timeout)

            process.wait.side_effect = wait
            with self.assertRaisesRegex(monitor.MonitorError, "lease expires"):
                studio.pause_consumer()
            self.assertEqual(studio.consumer_status()["state"], "stopping")
            with patch.object(monitor, "start_consumer") as start:
                with self.assertRaisesRegex(monitor.MonitorError, "still stopping"):
                    studio.start_consumer()
                start.assert_not_called()
            process.is_running.return_value = False
            studio.close()
            self.assertFalse(request.exists())

    def test_restart_closes_the_old_group_when_its_consumer_has_already_exited(self):
        previous, resumed = Mock(pid=123), Mock(pid=456)
        previous.is_running.return_value = False
        group = Mock()
        studio = desktop.Studio(job=group, server=Mock())
        studio.process = previous

        def start(_):
            group.close.assert_called_once()
            return resumed.pid

        with (patch.object(desktop, "ConsumerJob") as new_group,
              patch.object(monitor, "start_consumer", side_effect=start),
              patch.object(desktop.psutil, "Process", return_value=resumed)):
            self.assertEqual(studio.start_consumer(), resumed.pid)
        new_group.return_value.attach.assert_called_once_with(resumed)

    def test_start_failure_still_cleans_resources(self):
        server, job = Mock(), Mock()
        studio = desktop.Studio(job=job, server=server)
        with patch.object(monitor, "start_consumer", side_effect=monitor.MonitorError("missing token")):
            with self.assertRaises(monitor.MonitorError):
                studio.start()
        studio.close()
        job.close.assert_called_once()
        server.shutdown.assert_not_called()
        server.server_close.assert_called_once()

    def test_server_creation_failure_closes_job_handle(self):
        job = Mock()
        with patch.object(desktop, "DashboardServer", side_effect=OSError("bind failed")):
            with self.assertRaises(OSError):
                desktop.Studio(job=job)
        job.close.assert_called_once()

    def test_windows_job_configures_kill_on_close_and_closes_handle(self):
        kernel = Mock()
        kernel.CreateJobObjectW.return_value = 123
        group = desktop.ConsumerJob(kernel)
        args = kernel.SetInformationJobObject.call_args.args
        self.assertEqual(args[:2], (123, 9))
        self.assertEqual(args[2]._obj.BasicLimits.LimitFlags, 0x2000)
        group.close()
        group.close()
        kernel.CloseHandle.assert_called_once_with(123)

    def test_windows_job_attaches_root_and_existing_descendants(self):
        kernel = Mock()
        kernel.CreateJobObjectW.return_value = 123
        kernel.OpenProcess.return_value = 456
        group = desktop.ConsumerJob(kernel)
        process = Mock(pid=10)
        process.children.return_value = [Mock(pid=11), Mock(pid=12)]
        group.attach(process)
        self.assertEqual([call.args[2] for call in kernel.OpenProcess.call_args_list], [10, 11, 12])
        self.assertEqual(kernel.AssignProcessToJobObject.call_count, 3)
        group.close()

    def test_existing_child_can_have_a_separate_cleanup_group(self):
        kernel = Mock()
        kernel.CreateJobObjectW.side_effect = [123, 124]
        kernel.OpenProcess.return_value = 456
        kernel.AssignProcessToJobObject.side_effect = [True, False, True]
        group = desktop.ConsumerJob(kernel)
        process = Mock(pid=10)
        process.children.return_value = [Mock(pid=11)]
        group.attach(process)
        self.assertEqual(group.extra_handles, [124])
        group.close()
        kernel.CloseHandle.assert_any_call(123)
        kernel.CloseHandle.assert_any_call(124)

    def test_close_to_tray_and_quit_have_separate_lifecycles(self):
        studio, window = Mock(), Mock()
        host = desktop.StudioWindow(studio, window)
        with (patch.object(desktop, "_tray_available", return_value=True),
              patch.object(desktop, "StudioTray") as tray,
              patch.object(desktop.threading, "Thread") as worker):
            self.assertIs(host.closing(), False)
            tray.assert_called_once_with(host.restore, host.quit)
            window.hide.assert_called_once()
            studio.close.assert_not_called()
            host.restore()
            window.show.assert_called_once()
            window.restore.assert_called_once()
            host.quit()
            host.quit()
            self.assertIs(host.closing(), False)
            worker.assert_called_once_with(target=host._quit, daemon=True)
            worker.return_value.start.assert_called_once()
            worker.call_args.kwargs["target"]()
            studio.close.assert_called_once()
            window.destroy.assert_called_once()
            self.assertIsNone(host.closing())
            tray.return_value.close.assert_called_once()

    def test_close_minimizes_to_taskbar_when_tray_is_unavailable(self):
        studio, window = Mock(), Mock()
        host = desktop.StudioWindow(studio, window)
        with patch.object(desktop, "_tray_available", return_value=False):
            self.assertIs(host.closing(), False)
        window.minimize.assert_called_once()
        window.hide.assert_not_called()
        studio.close.assert_not_called()


if __name__ == "__main__":
    unittest.main()
