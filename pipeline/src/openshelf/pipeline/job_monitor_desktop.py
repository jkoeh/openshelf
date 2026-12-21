"""Windows Studio window and ownership of its local server/consumer tree."""
from __future__ import annotations

import ctypes
import hashlib
import os
import tempfile
import threading
from contextlib import suppress
from ctypes import wintypes
from urllib.parse import urlsplit

import psutil

from openshelf.config import PROJECT_ROOT
from openshelf.pipeline import job_monitor as monitor
from openshelf.pipeline.job_monitor_web import DashboardServer

TITLE = "OpenShelf Studio"
PAUSE_TIMEOUT = 12


class BasicLimits(ctypes.Structure):
    _fields_ = [("ProcessTime", ctypes.c_int64), ("JobTime", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSet", ctypes.c_size_t),
                ("MaximumWorkingSet", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD)]


class IOCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in
                ("ReadOperations", "WriteOperations", "OtherOperations", "ReadBytes", "WriteBytes", "OtherBytes")]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [("BasicLimits", BasicLimits), ("IOCounters", IOCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


def kernel_api():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    for name, args, result in (
        ("CreateJobObjectW", [ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE),
        ("SetInformationJobObject", [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD], wintypes.BOOL),
        ("AssignProcessToJobObject", [wintypes.HANDLE, wintypes.HANDLE], wintypes.BOOL),
        ("IsProcessInJob", [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)], wintypes.BOOL),
        ("TerminateJobObject", [wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
        ("OpenProcess", [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
        ("CloseHandle", [wintypes.HANDLE], wintypes.BOOL),
        ("CreateMutexW", [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
    ):
        function = getattr(kernel, name)
        function.argtypes, function.restype = args, result
    return kernel


class ConsumerJob:
    """Non-inheritable groups; Windows kills members when their owner exits."""
    def __init__(self, kernel=None):
        self.kernel = kernel or kernel_api()
        self.extra_handles = []
        self.handle = self._create_group()

    def _create_group(self):
        handle = self.kernel.CreateJobObjectW(None, None)
        if not handle:
            raise monitor.MonitorError("Windows could not create the consumer process group.")
        limits = ExtendedLimits()
        limits.BasicLimits.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            self.kernel.CloseHandle(handle)
            raise monitor.MonitorError("Windows could not enable automatic consumer cleanup.")
        return handle

    def attach(self, process):
        # Assign the root first so all future children inherit ownership. Then
        # attach its existing descendants, including a pre-existing synthesis.
        self._attach_process(process)
        for child in process.children(recursive=True):
            try:
                self._attach_process(child)
            except psutil.NoSuchProcess:
                pass

    def _attach_process(self, process):
        handle = self.kernel.OpenProcess(0x0100 | 0x0001 | 0x1000, False, process.pid)
        if not handle:
            if not process.is_running():
                raise psutil.NoSuchProcess(process.pid)
            raise monitor.MonitorError("Windows denied ownership of the consumer. Close it and launch Studio again.")
        try:
            if not process.is_running():
                raise psutil.NoSuchProcess(process.pid)
            for group in [self.handle, *self.extra_handles]:
                member = wintypes.BOOL()
                if not self.kernel.IsProcessInJob(handle, group, ctypes.byref(member)):
                    raise monitor.MonitorError("Windows could not check consumer ownership.")
                if member.value:
                    return
            if not self.kernel.AssignProcessToJobObject(self.handle, handle):
                # Windows may forbid merging an existing child's job hierarchy
                # into its parent's new job. Give that child its own kill-on-close
                # group instead; future descendants inherit that ownership.
                group = self._create_group()
                if not self.kernel.AssignProcessToJobObject(group, handle):
                    error = ctypes.get_last_error()
                    self.kernel.CloseHandle(group)
                    raise monitor.MonitorError(f"Windows could not own the consumer process group (error {error}).")
                self.extra_handles.append(group)
        finally:
            self.kernel.CloseHandle(handle)

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None
        for group in self.extra_handles:
            self.kernel.CloseHandle(group)
        self.extra_handles.clear()


class SingleInstance:
    def __init__(self, root=PROJECT_ROOT):
        self.kernel = kernel_api()
        suffix = hashlib.sha256(str(root.resolve()).lower().encode()).hexdigest()[:16]
        self.handle = self.kernel.CreateMutexW(None, False, "Local\\OpenShelfStudio-" + suffix)
        if not self.handle:
            raise monitor.MonitorError("Windows could not initialize the Studio launcher.")
        self.existing = ctypes.get_last_error() == 183

    def focus_existing(self):
        user = ctypes.WinDLL("user32", use_last_error=True)
        user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user.FindWindowW.restype = wintypes.HWND
        user.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user.SetForegroundWindow.argtypes = [wintypes.HWND]
        window = user.FindWindowW(None, TITLE)
        if window:
            user.ShowWindow(window, 9)
            user.SetForegroundWindow(window)

    def close(self):
        if self.handle:
            self.kernel.CloseHandle(self.handle)
            self.handle = None


def authenticate_request(request, origin, token):
    """Never forward local authority to another origin or foreign-page fetch."""
    url = urlsplit(request.url)
    local = urlsplit(origin)
    headers = request.headers
    foreign_origin = next((value for key, value in headers.items() if key.lower() == "origin"), None)
    fetch_site = next((value for key, value in headers.items() if key.lower() == "sec-fetch-site"), "none")
    if (url.scheme, url.netloc) == (local.scheme, local.netloc) and url.path.startswith("/api/"):
        if foreign_origin not in (None, origin) or fetch_site not in ("same-origin", "none"):
            return
        for key in list(headers):
            if key.lower() == "x-monitor-token":
                del headers[key]
        headers["X-Monitor-Token"] = token


class Studio:
    def __init__(self, root=PROJECT_ROOT, job=None, server=None):
        self.root = root
        self.job = job or ConsumerJob()
        try:
            self.server = server or DashboardServer(root=root)
        except Exception:
            self.job.close()
            raise
        self.server.on_start = self.start_consumer
        self.server.on_pause = self.pause_consumer
        self.server.consumer_status = self.consumer_status
        self.thread = None
        self.lock = threading.RLock()
        self.closed = False
        self.process = None
        self.stop_request = None
        self.paused = False

    def consumer_status(self):
        with self.lock:
            running = self.process is not None and self.process.is_running()
            if running and self.job is None:
                state = "stopping"
            elif running:
                state = "running"
            else:
                state = "paused" if self.paused else "offline"
            return {"running": running, "pid": self.process.pid if running else None, "state": state}

    def start_consumer(self):
        with self.lock:
            if self.closed:
                raise monitor.MonitorError("Studio is closing.")
            if self.process is not None:
                if self.process.is_running():
                    if self.job is None:
                        raise monitor.MonitorError("The previous consumer is still stopping. Try again shortly.")
                    return self.process.pid
                # The previous consumer may have died while a child was active.
                self._stop_consumer()
            if self.job is None:
                self.job = ConsumerJob()
            try:
                pid = monitor.start_consumer(self.root)
                self.process = psutil.Process(pid)
                self.job.attach(self.process)
            except (psutil.Error, OSError, monitor.MonitorError) as exc:
                self._stop_consumer()
                if isinstance(exc, monitor.MonitorError):
                    raise
                raise monitor.MonitorError("Could not start and enroll the production consumer.") from exc
            self.paused = False
            return pid

    def _forget_consumer(self):
        self.process = None
        if self.stop_request is not None:
            with suppress(OSError):
                self.stop_request.unlink(missing_ok=True)
            self.stop_request = None

    def _stop_consumer(self) -> bool:
        process, forced, exit_code = self.process, False, None
        try:
            if process is not None and process.is_running():
                request = self.root / "audio" / f"consumer-stop-{process.pid}.request"
                request.parent.mkdir(parents=True, exist_ok=True)
                # Refresh the timestamp if Windows reused a PID after a crash.
                request.touch(exist_ok=True)
                self.stop_request = request
                exit_code = process.wait(timeout=PAUSE_TIMEOUT)
        except psutil.NoSuchProcess:
            pass
        except (OSError, psutil.AccessDenied, psutil.TimeoutExpired):
            forced = True
        finally:
            if self.job is not None:
                self.job.close()
                self.job = None
        if forced:
            try:
                process.wait(timeout=2)
            except psutil.NoSuchProcess:
                pass
            except (psutil.AccessDenied, psutil.TimeoutExpired):
                return True  # Resume must wait for the old process to exit.
        self._forget_consumer()
        return forced or exit_code not in (None, 0)

    def pause_consumer(self):
        with self.lock:
            if self.closed:
                raise monitor.MonitorError("Studio is closing.")
            self.paused = True
            if self._stop_consumer():
                raise monitor.MonitorError(
                    "Studio closed the consumer process group without confirming release. "
                    "Any unreleased job can resume after its lease expires."
                )

    def start(self):
        self.start_consumer()
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self._stop_consumer()
        try:
            if self.thread:
                self.server.shutdown()
        finally:
            self.server.server_close()
            if self.thread:
                self.thread.join(timeout=3)


def _tray_available():
    user = ctypes.WinDLL("user32", use_last_error=True)
    user.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user.FindWindowW.restype = wintypes.HWND
    return bool(user.FindWindowW("Shell_TrayWnd", None))


class StudioTray:
    def __init__(self, restore, quit_studio):
        # pywebview's WebView2 backend already loads Windows Forms via pythonnet.
        from System.Drawing import SystemIcons
        from System.Windows.Forms import ContextMenuStrip, NotifyIcon, ToolStripMenuItem

        self.menu = ContextMenuStrip()
        self.icon = NotifyIcon()
        try:
            open_item = ToolStripMenuItem("Open Studio")
            open_item.Click += restore
            quit_item = ToolStripMenuItem("Quit Studio")
            quit_item.Click += quit_studio
            self.menu.Items.Add(open_item)
            self.menu.Items.Add(quit_item)
            self.icon.Icon = SystemIcons.Application
            self.icon.Text = TITLE
            self.icon.ContextMenuStrip = self.menu
            self.icon.DoubleClick += restore
            self.icon.Visible = True
        except Exception:
            self.close()
            raise

    def close(self):
        self.icon.Dispose()
        self.menu.Dispose()


class StudioWindow:
    def __init__(self, studio, window):
        self.studio = studio
        self.window = window
        self.tray = None
        self.quit_lock = threading.Lock()
        self.quitting = False
        self.allow_close = False

    def restore(self, *_):
        self.window.show()
        self.window.restore()

    def closing(self):
        # pywebview dispatches its closing event synchronously on the UI thread.
        if self.allow_close:
            if self.tray:
                self.tray.close()
                self.tray = None
            return
        if not self.quitting:
            try:
                if _tray_available():
                    if self.tray is None:
                        self.tray = StudioTray(self.restore, self.quit)
                    self.window.hide()
                    return False
            except Exception:
                pass  # Keep a visible taskbar entry if the tray cannot be created.
            self.window.minimize()
        return False

    def quit(self, *_):
        with self.quit_lock:
            if self.quitting:
                return
            self.quitting = True
        threading.Thread(target=self._quit, daemon=True).start()

    def _quit(self):
        try:
            self.studio.close()
        finally:
            self.allow_close = True
            self.window.destroy()


def main():
    if os.name != "nt":
        raise monitor.MonitorError("OpenShelf Studio currently requires Windows.")
    instance = SingleInstance()
    if instance.existing:
        instance.focus_existing()
        instance.close()
        return
    studio = None
    try:
        import webview
        from webview.event import Event
        webview.settings["ALLOW_FILE_URLS"] = False
        webview.settings["ALLOW_DOWNLOADS"] = False
        webview.settings["REMOTE_DEBUGGING_PORT"] = None
        studio = Studio()
        # An explicit temporary profile also permits deterministic cleanup tests.
        with tempfile.TemporaryDirectory(prefix="openshelf-studio-") as profile:
            window = webview.create_window(TITLE, studio.server.origin + "/", width=1180,
                                           height=820, min_size=(780, 560),
                                           background_color="#f7f8f2", text_select=True)
            def request_sent(request):
                authenticate_request(request, studio.server.origin, studio.server.token)
            # pywebview 6 dispatches request_sent asynchronously by default;
            # credentials must be attached before its renderer sends the request.
            window.events.request_sent = Event(window, True)
            window.events.request_sent += request_sent
            studio_window = StudioWindow(studio, window)
            window.events.closing += studio_window.closing
            studio.server.on_close = studio_window.quit
            studio.start()
            webview.start(gui="edgechromium", private_mode=True, storage_path=profile, debug=False)
    except Exception as exc:
        if studio:
            studio.close()
            studio = None
        message = str(exc) if isinstance(exc, monitor.MonitorError) else (
            "Studio could not start. Install pywebview>=6,<7 in the root .venv and ensure "
            "Microsoft WebView2 Runtime is installed.")
        ctypes.windll.user32.MessageBoxW(None, message, TITLE, 0x10)
    finally:
        if studio:
            studio.close()
        instance.close()
