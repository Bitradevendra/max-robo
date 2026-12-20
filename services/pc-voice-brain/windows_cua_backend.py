"""DPI-aware Windows 11 ComputerUseBackend & provider for cloned Hermes Agent.

Implements ``tools.computer_use.backend.ComputerUseBackend`` natively via Windows
UI Automation (UIA), ``mss`` / ``Pillow`` Set-of-Marks (SoM) capture, Win32
``ctypes`` mouse/Unicode input, and ``pyautogui`` key/scroll/drag controls so
Hermes ``computer_use`` runs natively on Windows 11 without requiring ``cua-driver``.
"""

from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import io
import logging
import os
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

_VENDOR_HERMES_DIR = Path(__file__).resolve().parents[2] / "vendor" / "hermes-agent"
if _VENDOR_HERMES_DIR.is_dir():
    _vh_str = str(_VENDOR_HERMES_DIR)
    if sys.path[0:1] != [_vh_str]:
        if _vh_str in sys.path:
            sys.path.remove(_vh_str)
        sys.path.insert(0, _vh_str)

from tools.computer_use.backend import (
    ActionResult,
    CaptureResult,
    ComputerUseBackend,
    ComputerUseProvider,
    UIElement,
)

logger = logging.getLogger(__name__)

_MAX_UIA_ELEMENTS = 180
_MAX_UIA_DEPTH = 16
_MAX_UIA_WALK_SEC = 2.5

_INTERACTIVE_UIA_TYPES = {
    "ButtonControl",
    "CheckBoxControl",
    "ComboBoxControl",
    "DocumentControl",
    "EditControl",
    "HyperlinkControl",
    "ListItemControl",
    "MenuItemControl",
    "RadioButtonControl",
    "SliderControl",
    "SplitButtonControl",
    "TabItemControl",
    "TreeItemControl",
}

_KEY_MAP = {
    "cmd": "winleft",
    "command": "winleft",
    "win": "winleft",
    "super": "winleft",
    "meta": "winleft",
    "ctrl": "ctrl",
    "control": "ctrl",
    "option": "alt",
    "alt": "alt",
    "shift": "shift",
    "return": "enter",
    "enter": "enter",
    "escape": "esc",
    "esc": "esc",
    "backspace": "backspace",
    "back": "backspace",
    "del": "delete",
    "delete": "delete",
    "tab": "tab",
    "space": "space",
    "up": "up",
    "down": "down",
    "left": "left",
    "right": "right",
    "pageup": "pageup",
    "page_up": "pageup",
    "pagedown": "pagedown",
    "page_down": "pagedown",
    "home": "home",
    "end": "end",
}

_dpi_lock = threading.Lock()
_dpi_initialized = False


def _ensure_dpi_aware() -> None:
    """Enable Per-Monitor V2 DPI awareness so Win32, UIA, and mss share coordinates."""
    global _dpi_initialized
    if sys.platform != "win32":
        return
    with _dpi_lock:
        if _dpi_initialized:
            return
        try:
            # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)(-4)
            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
            _dpi_initialized = True
            return
        except Exception:
            pass
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
            _dpi_initialized = True
            return
        except Exception:
            pass
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
        _dpi_initialized = True


def _process_name_for_pid(pid: int) -> str:
    if sys.platform != "win32" or pid <= 0:
        return ""
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        size = wintypes.DWORD(len(buf))
        ok = ctypes.windll.kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size))
        if ok and buf.value:
            return os.path.basename(buf.value)
    except Exception:
        pass
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)
    return ""


def _force_foreground_hwnd(hwnd: int) -> bool:
    if sys.platform != "win32" or not hwnd:
        return False
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    SW_RESTORE = 9
    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        fg = user32.GetForegroundWindow()
        cur_tid = kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        attached = bool(fg_tid and fg_tid != cur_tid and user32.AttachThreadInput(cur_tid, fg_tid, True))
        try:
            user32.BringWindowToTop(hwnd)
            return bool(user32.SetForegroundWindow(hwnd))
        finally:
            if attached:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
    except Exception:
        return False


def _send_unicode_text_win32(text: str) -> None:
    """Inject arbitrary Unicode text cleanly via Win32 SendInput KEYEVENTF_UNICODE."""
    if sys.platform != "win32" or not text:
        return

    KEYEVENTF_KEYUP = 0x0002
    KEYEVENTF_UNICODE = 0x0004
    INPUT_KEYBOARD = 1
    ULONG_PTR = ctypes.POINTER(ctypes.c_ulong)

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", wintypes.LONG),
            ("dy", wintypes.LONG),
            ("mouseData", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ULONG_PTR),
        ]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", wintypes.WORD),
            ("wScan", wintypes.WORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ULONG_PTR),
        ]

    class HARDWAREINPUT(ctypes.Structure):
        _fields_ = [
            ("uMsg", wintypes.DWORD),
            ("wParamL", wintypes.WORD),
            ("wParamH", wintypes.WORD),
        ]

    class _INPUTunion(ctypes.Union):
        _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("union", _INPUTunion)]

    # Split UTF-16 code units cleanly for BMP + surrogate pairs
    utf16 = text.encode("utf-16-le")
    code_units = [int.from_bytes(utf16[i : i + 2], "little") for i in range(0, len(utf16), 2)]
    if not code_units:
        return

    inputs = (INPUT * (len(code_units) * 2))()
    for i, unit in enumerate(code_units):
        down = inputs[2 * i]
        down.type = INPUT_KEYBOARD
        down.union.ki.wVk = 0
        down.union.ki.wScan = unit
        down.union.ki.dwFlags = KEYEVENTF_UNICODE

        up = inputs[2 * i + 1]
        up.type = INPUT_KEYBOARD
        up.union.ki.wVk = 0
        up.union.ki.wScan = unit
        up.union.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP

    sent = ctypes.windll.user32.SendInput(len(inputs), inputs, ctypes.sizeof(INPUT))
    if sent != len(inputs):
        raise RuntimeError(f"Win32 SendInput sent {sent}/{len(inputs)} keyboard events")


_IGNORED_WINDOW_TITLES: frozenset[str] = frozenset(
    {
        "program manager",
        "nvidia geforce overlay",
        "windows input experience",
        "windows default lock screen",
        "microsoft text input application",
        "default ime",
        "msctfime ui",
    }
)


def _is_window_cloaked(hwnd: int) -> bool:
    """Return True when DWM reports a UWP/background window as cloaked (hidden off-screen)."""
    try:
        val = ctypes.c_int(0)
        # DWMWA_CLOAKED == 14
        res = ctypes.windll.dwmapi.DwmGetWindowAttribute(
            ctypes.c_void_p(hwnd),
            14,
            ctypes.byref(val),
            ctypes.sizeof(val),
        )
        return res == 0 and val.value != 0
    except Exception:
        return False


def _enum_visible_windows(include_minimized: bool = False) -> list[dict[str, Any]]:
    if sys.platform != "win32":
        return []
    import win32con
    import win32gui
    import win32process

    fg_hwnd = 0
    try:
        fg_hwnd = int(win32gui.GetForegroundWindow() or 0)
    except Exception:
        fg_hwnd = 0

    windows: list[dict[str, Any]] = []

    def _cb(hwnd: int, _extra: Any) -> bool:
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            if not include_minimized and win32gui.IsIconic(hwnd):
                return True
            if _is_window_cloaked(hwnd):
                return True
            ex_style = int(win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE))
            if ex_style & win32con.WS_EX_TOOLWINDOW:
                return True
            title = (win32gui.GetWindowText(hwnd) or "").strip()
            if not title or title.lower() in _IGNORED_WINDOW_TITLES:
                return True
            rect = win32gui.GetWindowRect(hwnd)
            w = max(0, rect[2] - rect[0])
            h = max(0, rect[3] - rect[1])
            if w < 12 or h < 12:
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            app_name = _process_name_for_pid(int(pid)) or title
            windows.append(
                {
                    "window_id": int(hwnd),
                    "pid": int(pid),
                    "app": app_name,
                    "title": title,
                    "bounds": [int(rect[0]), int(rect[1]), int(w), int(h)],
                    "is_foreground": int(hwnd) == fg_hwnd,
                }
            )
        except Exception:
            pass
        return True

    win32gui.EnumWindows(_cb, None)
    # Foreground window first, then largest real visible app windows
    windows.sort(key=lambda w: (0 if w.get("is_foreground") else 1, -(w["bounds"][2] * w["bounds"][3])))
    return windows


def _capture_screen_region(region: Optional[tuple[int, int, int, int]] = None) -> tuple[Any, int, int, int, int]:
    """Return (PIL RGB Image, origin_x, origin_y, width, height) for monitor or window rect."""
    from PIL import Image, ImageGrab

    try:
        import mss

        with mss.MSS() as sct:
            if region is not None and region[2] > 0 and region[3] > 0:
                mon = {
                    "left": int(region[0]),
                    "top": int(region[1]),
                    "width": int(region[2]),
                    "height": int(region[3]),
                }
            else:
                primary = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
                mon = dict(primary)
            grab = sct.grab(mon)
            img = Image.frombytes("RGB", grab.size, grab.bgra, "raw", "BGRX")
            return img, int(mon["left"]), int(mon["top"]), int(grab.width), int(grab.height)
    except Exception:
        if region is not None and region[2] > 0 and region[3] > 0:
            x, y, w, h = region
            img = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True).convert("RGB")
            return img, int(x), int(y), int(img.width), int(img.height)
        img = ImageGrab.grab(all_screens=False).convert("RGB")
        return img, 0, 0, int(img.width), int(img.height)


def _extract_winrt_ocr_elements(
    img: Any,
    *,
    origin_x: int,
    origin_y: int,
    app_name: str,
    pid: int,
    hwnd: int,
    seq: int,
    start_idx: int,
    existing_boxes: list[tuple[int, int, int, int]],
    max_add: int = 80,
) -> list[UIElement]:
    """Extract offline clickable text bounding boxes via Windows 11 WinRT OCR (~150ms, zero VRAM)."""
    if sys.platform != "win32" or img is None or max_add <= 0:
        return []
    try:
        import asyncio
        import winsdk.windows.graphics.imaging as wimg  # type: ignore
        import winsdk.windows.media.ocr as wocr  # type: ignore
        import winsdk.windows.storage.streams as wstream  # type: ignore
    except Exception:
        return []

    def _overlaps(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> bool:
        ax1, ay1, aw, ah = a
        bx1, by1, bw, bh = b
        ix1, iy1 = max(ax1, bx1), max(ay1, by1)
        ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
        if ix2 <= ix1 or iy2 <= iy1:
            return False
        inter = (ix2 - ix1) * (iy2 - iy1)
        return inter >= 0.55 * max(1, min(aw * ah, bw * bh))

    async def _run_ocr() -> list[tuple[str, int, int, int, int]]:
        buf = io.BytesIO()
        # Uncompressed BMP eliminates expensive 1920x1080 zlib PNG encode/decode overhead in WinRT OCR.
        img.convert("RGB").save(buf, format="BMP")
        raw_bmp = buf.getvalue()
        ras = wstream.InMemoryRandomAccessStream()
        writer = wstream.DataWriter(ras)
        writer.write_bytes(raw_bmp)
        await writer.store_async()
        await writer.flush_async()
        ras.seek(0)
        decoder = await wimg.BitmapDecoder.create_async(ras)
        bmp = await decoder.get_software_bitmap_async()
        engine = wocr.OcrEngine.try_create_from_user_profile_languages()
        if engine is None:
            return []
        result = await engine.recognize_async(bmp)
        rows: list[tuple[str, int, int, int, int]] = []
        for line in result.lines:
            words = list(line.words)
            if not words:
                continue
            text = str(line.text or "").strip()
            if len(text) < 2:
                continue
            x1 = min(int(w.bounding_rect.x) for w in words)
            y1 = min(int(w.bounding_rect.y) for w in words)
            x2 = max(int(w.bounding_rect.x + w.bounding_rect.width) for w in words)
            y2 = max(int(w.bounding_rect.y + w.bounding_rect.height) for w in words)
            rw, rh = max(1, x2 - x1), max(1, y2 - y1)
            rows.append((text[:120], x1, y1, rw, rh))
        return rows

    try:
        try:
            asyncio.get_running_loop()
            # Avoid nested event-loop collision if invoked directly on an asyncio thread
            box: list[list[tuple[str, int, int, int, int]]] = []
            t = threading.Thread(target=lambda: box.append(asyncio.run(_run_ocr())), daemon=True)
            t.start()
            t.join(timeout=3.0)
            ocr_rows = box[0] if box else []
        except RuntimeError:
            ocr_rows = asyncio.run(_run_ocr())
    except Exception as exc:
        logger.debug("WinRT OCR fallback skipped cleanly: %s", exc)
        return []

    added: list[UIElement] = []
    idx = start_idx
    for text, rx, ry, rw, rh in ocr_rows:
        if len(added) >= max_add:
            break
        rect_rel = (rx, ry, rw, rh)
        if any(_overlaps(rect_rel, eb) for eb in existing_boxes):
            continue
        existing_boxes.append(rect_rel)
        abs_cx = int(origin_x + rx + rw // 2)
        abs_cy = int(origin_y + ry + rh // 2)
        added.append(
            UIElement(
                index=idx,
                role="Text",
                label=text,
                bounds=(max(0, rx), max(0, ry), rw, rh),
                app=app_name,
                pid=pid,
                window_id=hwnd,
                attributes={
                    "abs_center": (abs_cx, abs_cy),
                    "source": "winrt_ocr",
                },
                element_token=f"ocr_{seq}_{idx}",
            )
        )
        idx += 1
    return added


def _draw_som_annotations(img: Any, elements: list[UIElement]) -> Any:
    """Draw numbered Set-of-Marks boxes onto a copy of ``img``."""
    from PIL import ImageDraw, ImageFont

    annotated = img.copy()
    draw = ImageDraw.Draw(annotated)
    font = ImageFont.load_default()
    palette = [
        (220, 38, 38),
        (37, 99, 235),
        (5, 150, 105),
        (217, 119, 6),
        (124, 58, 237),
    ]
    for el in elements:
        x, y, w, h = el.bounds
        if w <= 2 or h <= 2:
            continue
        color = palette[(el.index - 1) % len(palette)]
        x2 = max(x + 1, min(annotated.width - 1, x + w))
        y2 = max(y + 1, min(annotated.height - 1, y + h))
        draw.rectangle([x, y, x2, y2], outline=color, width=2)
        badge = str(el.index)
        bw = 7 * len(badge) + 6
        bh = 13
        bx = max(0, min(annotated.width - bw - 1, x))
        by = max(0, y - bh if y >= bh else y)
        draw.rectangle([bx, by, bx + bw, by + bh], fill=color)
        draw.text((bx + 3, by + 1), badge, fill=(255, 255, 255), font=font)
    return annotated


class Win32ComputerUseBackend(ComputerUseBackend):
    """Windows 11 UIA + Set-of-Marks visual/pixel backend for Hermes ``computer_use``."""

    def __init__(self, *, permission_mode: str = "standard", mock_capture_fn: Optional[Callable[[], Any]] = None) -> None:
        self.permission_mode = permission_mode
        self._mock_capture_fn = mock_capture_fn
        self._started = False
        self._lock = threading.RLock()
        self._elements: dict[int, UIElement] = {}
        self._uia_handles: dict[int, Any] = {}
        self._capture_seq = 0
        self._capture_origin: tuple[int, int] = (0, 0)
        self._last_app: str = ""
        self._last_target: dict[str, Any] = {}

    def start(self) -> None:
        _ensure_dpi_aware()
        with self._lock:
            self._started = True
            self._elements.clear()
            self._uia_handles.clear()

    def stop(self) -> None:
        with self._lock:
            self._started = False
            self._elements.clear()
            self._uia_handles.clear()

    def is_available(self) -> bool:
        return sys.platform == "win32" or self._mock_capture_fn is not None

    def list_apps(self) -> list[dict[str, Any]]:
        grouped: dict[tuple[str, int], dict[str, Any]] = {}
        for win in _enum_visible_windows():
            key = (str(win["app"]), int(win["pid"]))
            bucket = grouped.get(key)
            if bucket is None:
                bucket = {
                    "app": key[0],
                    "pid": key[1],
                    "windows": 0,
                    "titles": [],
                }
                grouped[key] = bucket
            bucket["windows"] += 1
            if len(bucket["titles"]) < 5:
                bucket["titles"].append(win["title"])
        return list(grouped.values())

    def list_windows(self) -> list[dict[str, Any]]:
        return _enum_visible_windows()

    def _find_window(
        self,
        *,
        app: Optional[str] = None,
        pid: Optional[int] = None,
        window_id: Optional[int] = None,
    ) -> Optional[dict[str, Any]]:
        windows = _enum_visible_windows()
        if window_id is not None:
            for w in windows:
                if int(w["window_id"]) == int(window_id):
                    return w
        if pid is not None:
            for w in windows:
                if int(w["pid"]) == int(pid):
                    return w
        if app:
            needle = app.strip().lower()
            for w in windows:
                if needle in w["app"].lower() or needle in w["title"].lower():
                    return w
            # Try stem without .exe
            stem = needle.removesuffix(".exe")
            for w in windows:
                if stem and (stem in w["app"].lower() or stem in w["title"].lower()):
                    return w
            return None
        if window_id is not None or pid is not None:
            return None
        if sys.platform == "win32":
            fg_hwnd = int(ctypes.windll.user32.GetForegroundWindow() or 0)
            for w in windows:
                if int(w["window_id"]) == fg_hwnd:
                    return w
        return windows[0] if windows else None

    def focus_app(self, app: str, raise_window: bool = False) -> ActionResult:
        win = self._find_window(app=app)
        if not win:
            return ActionResult(
                ok=False,
                action="focus_app",
                code="target_not_found",
                message=f"No visible window found matching {app!r}.",
            )
        focused = _force_foreground_hwnd(int(win["window_id"]))
        with self._lock:
            self._last_app = str(win["app"])
            self._last_target = {
                "app": str(win["app"]),
                "pid": int(win["pid"]),
                "window_id": int(win["window_id"]),
                "title": str(win["title"]),
                "bounds": list(win["bounds"]),
            }
        return ActionResult(
            ok=focused,
            action="focus_app",
            verified=focused,
            effect="confirmed" if focused else "suspected_noop",
            path="win32_foreground",
            message=f"Focused {win['app']} ({win['title']})." if focused else f"Could not focus {win['app']}.",
        )

    _PARENT_CONTEXT_TYPES = frozenset(
        {
            "ListItem",
            "DataItem",
            "TreeItem",
            "Group",
            "Pane",
            "TabItem",
            "ToolBar",
            "Menu",
            "MenuBar",
            "Table",
            "DataGrid",
        }
    )
    _PASSWORD_HINT_RE = re.compile(r"\b(?:password|passwd|pwd|passcode|pin\s*code|secret\s*key|api\s*key|token)\b", re.IGNORECASE)

    @classmethod
    def _extract_uia_state(
        cls,
        ctrl: Any,
        ctype: str,
        name: str,
        automation_id: str,
        *,
        parent_label: str = "",
    ) -> dict[str, Any]:
        """Read compact live UIA control state safely with strict password redaction."""
        short_type = ctype.removesuffix("Control")
        state: dict[str, Any] = {}
        if parent_label and parent_label != name:
            state["parent_label"] = parent_label[:56]

        try:
            is_en = getattr(ctrl, "IsEnabled", True)
            if is_en is False:
                state["enabled"] = False
        except Exception:
            pass
        try:
            if getattr(ctrl, "HasKeyboardFocus", False) is True:
                state["focused"] = True
        except Exception:
            pass
        try:
            ht = str(getattr(ctrl, "HelpText", "") or "").strip()
            if ht and ht.lower() != name.lower():
                state["help_text"] = ht[:80]
        except Exception:
            pass
        try:
            acc = str(getattr(ctrl, "AcceleratorKey", "") or "").strip()
            if acc:
                state["shortcut"] = acc[:32]
        except Exception:
            pass

        is_pwd = False
        try:
            is_pwd = bool(getattr(ctrl, "IsPassword", False))
        except Exception:
            is_pwd = False
        if not is_pwd and short_type in ("Edit", "Document") and cls._PASSWORD_HINT_RE.search(f"{name} {automation_id}"):
            is_pwd = True

        if short_type in ("Edit", "Document", "ComboBox", "Text"):
            try:
                vp = ctrl.GetValuePattern()
                if vp is not None:
                    if getattr(vp, "IsReadOnly", False) is True:
                        state["readonly"] = True
                    raw_val = getattr(vp, "Value", None)
                    if raw_val not in (None, ""):
                        state["value"] = "<redacted>" if is_pwd else str(raw_val).replace("\r", " ").replace("\n", " ")[:80]
                    elif is_pwd:
                        state["is_password"] = True
            except Exception:
                if is_pwd:
                    state["is_password"] = True

        if short_type in ("CheckBox", "ToggleButton", "RadioButton", "Button"):
            try:
                tp = ctrl.GetTogglePattern()
                if tp is not None:
                    ts = getattr(tp, "ToggleState", None)
                    if ts == 1:
                        state["checked"] = True
                    elif ts == 0:
                        state["checked"] = False
                    elif ts == 2:
                        state["checked"] = "indeterminate"
            except Exception:
                pass

        if short_type in ("TabItem", "ListItem", "TreeItem", "RadioButton", "CheckBox", "Button", "DataItem", "MenuItem"):
            try:
                sp = ctrl.GetSelectionItemPattern()
                if sp is not None and getattr(sp, "IsSelected", False) is True:
                    state["selected"] = True
            except Exception:
                pass

        if short_type in ("ComboBox", "MenuItem", "TreeItem", "SplitButton", "Button"):
            try:
                ep = ctrl.GetExpandCollapsePattern()
                if ep is not None:
                    es = getattr(ep, "ExpandCollapseState", None)
                    # UIA ExpandCollapseState: 0=Collapsed, 1=Expanded, 2=PartiallyExpanded, 3=LeafNode
                    if es in (1, 2):
                        state["expanded"] = True
                    elif es == 0:
                        state["expanded"] = False
            except Exception:
                pass

        if short_type in ("Slider", "Spinner", "ProgressBar"):
            try:
                rp = ctrl.GetRangeValuePattern()
                if rp is not None:
                    rv = getattr(rp, "Value", None)
                    if rv is not None:
                        state["value"] = str(round(float(rv), 2))
            except Exception:
                pass

        return state


    def _walk_uia_elements(
        self,
        hwnd: int,
        *,
        origin_x: int,
        origin_y: int,
        width: int,
        height: int,
        app_name: str,
        pid: int,
    ) -> tuple[list[UIElement], dict[int, Any]]:
        self._last_uia_scroll_pct: Optional[float] = None
        if sys.platform != "win32" or not hwnd:
            return [], {}
        import uiautomation as auto

        elements: list[UIElement] = []
        handles: dict[int, Any] = {}
        seen_rects: set[tuple[int, int, int, int, str]] = set()
        deadline = time.monotonic() + _MAX_UIA_WALK_SEC
        self._capture_seq += 1
        seq = self._capture_seq

        try:
            with auto.UIAutomationInitializerInThread():
                root = auto.ControlFromHandle(hwnd)
                if root is None:
                    return [], {}
                queue: list[tuple[Any, int, str]] = [(root, 0, "")]
                while queue and len(elements) < _MAX_UIA_ELEMENTS and time.monotonic() < deadline:
                    ctrl, depth, parent_label = queue.pop(0)
                    if depth > _MAX_UIA_DEPTH:
                        continue
                    try:
                        next_parent = parent_label
                        if depth > 0:
                            ctype = str(getattr(ctrl, "ControlTypeName", "") or "")
                            short_type = ctype.removesuffix("Control")
                            name = str(getattr(ctrl, "Name", "") or "").strip()
                            if short_type in self._PARENT_CONTEXT_TYPES and name and len(name) <= 64:
                                next_parent = name
                            if self._last_uia_scroll_pct is None and short_type in ("Document", "Pane", "List", "DataGrid", "Tree"):
                                try:
                                    scr = ctrl.GetScrollPattern()
                                    if scr is not None and getattr(scr, "VerticallyScrollable", False):
                                        vpct = float(getattr(scr, "VerticalScrollPercent", -1.0))
                                        if 0.0 <= vpct <= 100.0:
                                            self._last_uia_scroll_pct = round(vpct, 1)
                                except Exception:
                                    pass
                            rect = getattr(ctrl, "BoundingRectangle", None)
                            if rect is not None and not getattr(ctrl, "IsOffscreen", False):
                                rw = int(rect.right - rect.left)
                                rh = int(rect.bottom - rect.top)
                                rx = int(rect.left - origin_x)
                                ry = int(rect.top - origin_y)
                                in_bounds = (
                                    rw >= 6
                                    and rh >= 6
                                    and rw < width * 0.99
                                    and rh < height * 0.99
                                    and rx + rw > 0
                                    and ry + rh > 0
                                    and rx < width
                                    and ry < height
                                )
                                if in_bounds and (ctype in _INTERACTIVE_UIA_TYPES or name):
                                    sig = (rx, ry, rw, rh, name[:40])
                                    if sig not in seen_rects and (ctype in _INTERACTIVE_UIA_TYPES or len(elements) < 50):
                                        seen_rects.add(sig)
                                        idx = len(elements) + 1
                                        aid = str(getattr(ctrl, "AutomationId", "") or "")[:80]
                                        ui_state = self._extract_uia_state(
                                            ctrl,
                                            ctype,
                                            name,
                                            aid,
                                            parent_label=parent_label,
                                        )
                                        attrs: dict[str, Any] = {
                                            "abs_center": (
                                                int(rect.left + rw // 2),
                                                int(rect.top + rh // 2),
                                            ),
                                            "automation_id": aid,
                                        }
                                        attrs.update(ui_state)
                                        el = UIElement(
                                            index=idx,
                                            role=short_type or "Element",
                                            label=name[:120],
                                            bounds=(max(0, rx), max(0, ry), rw, rh),
                                            app=app_name,
                                            pid=pid,
                                            window_id=hwnd,
                                            attributes=attrs,
                                            element_token=f"w32_{seq}_{idx}",
                                        )
                                        elements.append(el)
                                        handles[idx] = {
                                            "abs_center": el.attributes["abs_center"],
                                            "automation_id": aid,
                                            "name": name[:120],
                                            "hwnd": hwnd,
                                        }
                        if depth < _MAX_UIA_DEPTH:
                            children = ctrl.GetChildren() or []
                            for child in children[:100]:
                                queue.append((child, depth + 1, next_parent))
                    except Exception:
                        continue
        except Exception as exc:
            logger.debug("Win32 UIA walk aborted cleanly: %s", exc)
        return elements, handles

    def capture(
        self,
        mode: str = "som",
        app: Optional[str] = None,
        pid: Optional[int] = None,
        window_id: Optional[int] = None,
    ) -> CaptureResult:
        if not self._started:
            self.start()
        clean_mode = (mode or "som").strip().lower()
        if clean_mode not in {"som", "vision", "ax"}:
            clean_mode = "som"

        if self._mock_capture_fn is not None:
            mock_cap = self._mock_capture_fn(clean_mode, app, pid, window_id)
            with self._lock:
                self._elements = {el.index: el for el in mock_cap.elements}
                self._last_app = mock_cap.app
            return mock_cap

        target_win = self._find_window(app=app, pid=pid, window_id=window_id)
        if target_win is None and (app or pid is not None or window_id is not None):
            # Requested app/window wasn't found — still fall back cleanly to full primary screen with note
            region = None
            target_app = ""
            target_title = "Desktop"
            target_hwnd = 0
            target_pid = 0
        elif target_win is not None:
            b = target_win["bounds"]
            region = (int(b[0]), int(b[1]), int(b[2]), int(b[3])) if (app or pid or window_id) else None
            target_app = str(target_win["app"])
            target_title = str(target_win["title"])
            target_hwnd = int(target_win["window_id"])
            target_pid = int(target_win["pid"])
        else:
            region = None
            target_app = ""
            target_title = "Desktop"
            target_hwnd = 0
            target_pid = 0

        img, ox, oy, w, h = _capture_screen_region(region)
        elements: list[UIElement] = []
        handles: dict[int, Any] = {}
        if clean_mode in {"som", "ax"} and target_hwnd:
            elements, handles = self._walk_uia_elements(
                target_hwnd,
                origin_x=ox,
                origin_y=oy,
                width=w,
                height=h,
                app_name=target_app,
                pid=target_pid,
            )

        # Fuse offline Windows 11 WinRT OCR bounding boxes when UIA is sparse (Electron, UWP,
        # Chrome, Settings, WhatsApp) so click(element=N) works even if cloud vision is down.
        if clean_mode in {"som", "ax"} and len(elements) < 35 and img is not None:
            existing_boxes = [tuple(int(v) for v in el.bounds) for el in elements]
            ocr_elements = _extract_winrt_ocr_elements(
                img,
                origin_x=ox,
                origin_y=oy,
                app_name=target_app or "Desktop",
                pid=target_pid,
                hwnd=target_hwnd,
                seq=self._capture_seq,
                start_idx=len(elements) + 1,
                existing_boxes=existing_boxes,
                max_add=max(0, _MAX_UIA_ELEMENTS - len(elements)),
            )
            if ocr_elements:
                elements.extend(ocr_elements)

        with self._lock:
            self._capture_origin = (ox, oy)
            self._elements = {el.index: el for el in elements}
            self._uia_handles = handles
            if target_app:
                self._last_app = target_app
                self._last_target = {
                    "app": target_app,
                    "pid": target_pid,
                    "window_id": target_hwnd,
                    "title": target_title,
                }

        png_b64: Optional[str] = None
        png_len = 0
        if clean_mode in {"som", "vision"}:
            render_img = _draw_som_annotations(img, elements) if (clean_mode == "som" and elements) else img
            buf = io.BytesIO()
            render_img.save(buf, format="PNG")
            raw = buf.getvalue()
            png_len = len(raw)
            png_b64 = base64.b64encode(raw).decode("ascii")

        return CaptureResult(
            mode=clean_mode,
            width=w,
            height=h,
            png_b64=png_b64,
            elements=elements,
            app=target_app,
            window_title=target_title,
            png_bytes_len=png_len,
            image_mime_type="image/png" if png_b64 else None,
            ax_max_elements=_MAX_UIA_ELEMENTS,
        )

    def _resolve_abs_point(
        self,
        *,
        element: Optional[int] = None,
        x: Optional[int] = None,
        y: Optional[int] = None,
    ) -> Optional[tuple[int, int]]:
        with self._lock:
            if element is not None:
                el = self._elements.get(int(element))
                if el is None:
                    return None
                abs_center = el.attributes.get("abs_center")
                if isinstance(abs_center, (tuple, list)) and len(abs_center) == 2:
                    return int(abs_center[0]), int(abs_center[1])
                ox, oy = self._capture_origin
                return int(ox + el.bounds[0] + el.bounds[2] // 2), int(oy + el.bounds[1] + el.bounds[3] // 2)
            if x is not None and y is not None:
                ox, oy = self._capture_origin
                return int(ox + x), int(oy + y)
        return None

    def _try_uia_invoke(self, element: int) -> Optional[str]:
        if sys.platform != "win32":
            return None
        with self._lock:
            meta = self._uia_handles.get(int(element))
        if not meta or not meta.get("hwnd"):
            return None
        import uiautomation as auto

        try:
            with auto.UIAutomationInitializerInThread():
                root = auto.ControlFromHandle(int(meta["hwnd"]))
                if root is None:
                    return None
                target = None
                aid = meta.get("automation_id")
                name = meta.get("name")
                if aid:
                    target = root.Control(AutomationId=aid, searchDepth=_MAX_UIA_DEPTH)
                if (target is None or not target.Exists(0, 0)) and name:
                    target = root.Control(Name=name, searchDepth=_MAX_UIA_DEPTH)
                if target is None or not target.Exists(0, 0):
                    return None
                try:
                    inv = target.GetInvokePattern()
                    if inv:
                        inv.Invoke()
                        return "uia_invoke"
                except Exception:
                    pass
                try:
                    tog = target.GetTogglePattern()
                    if tog:
                        tog.Toggle()
                        return "uia_toggle"
                except Exception:
                    pass
                try:
                    sel = target.GetSelectionItemPattern()
                    if sel:
                        sel.Select()
                        return "uia_select"
                except Exception:
                    pass
        except Exception:
            return None
        return None

    def _maybe_prepare_foreground(self, delivery_mode: Optional[str], bring_to_front: bool) -> None:
        if bring_to_front or (delivery_mode or "").lower() == "foreground":
            with self._lock:
                hwnd = int((self._last_target or {}).get("window_id") or 0)
            if hwnd:
                already_fg = False
                try:
                    import win32gui

                    already_fg = int(win32gui.GetForegroundWindow() or 0) == hwnd
                except Exception:
                    already_fg = False
                if not already_fg:
                    _force_foreground_hwnd(hwnd)
                    time.sleep(0.05)

    def click(
        self,
        *,
        element: Optional[int] = None,
        x: Optional[int] = None,
        y: Optional[int] = None,
        button: str = "left",
        click_count: int = 1,
        modifiers: Optional[list[str]] = None,
        delivery_mode: Optional[str] = None,
        bring_to_front: bool = False,
    ) -> ActionResult:
        if (
            element is not None
            and x is None
            and y is None
            and button == "left"
            and click_count == 1
            and not modifiers
            and (delivery_mode or "background").lower() != "foreground"
        ):
            ax_path = self._try_uia_invoke(element)
            if ax_path:
                return ActionResult(
                    ok=True,
                    action="click",
                    verified=True,
                    effect="confirmed",
                    path=ax_path,
                    delivery_mode=delivery_mode or "background",
                    message=f"Invoked element [{element}] via {ax_path}.",
                )

        pt = self._resolve_abs_point(element=element, x=x, y=y)
        if pt is None:
            return ActionResult(
                ok=False,
                action="click",
                code="target_not_found",
                message=f"Could not resolve click target (element={element}, x={x}, y={y}).",
            )
        self._maybe_prepare_foreground(delivery_mode, bring_to_front)
        import pyautogui

        held: list[str] = []
        try:
            for mod in modifiers or []:
                mapped = _KEY_MAP.get(mod.strip().lower(), mod.strip().lower())
                pyautogui.keyDown(mapped)
                held.append(mapped)
            if sys.platform == "win32":
                ctypes.windll.user32.SetCursorPos(int(pt[0]), int(pt[1]))
            pyautogui.click(x=pt[0], y=pt[1], clicks=max(1, int(click_count)), button=button)
            return ActionResult(
                ok=True,
                action="click",
                verified=True,
                effect="confirmed",
                path="win32_pixel",
                delivery_mode=delivery_mode or "foreground",
                message=f"Clicked {button} x{click_count} at ({pt[0]}, {pt[1]}).",
            )
        finally:
            for mapped in reversed(held):
                try:
                    pyautogui.keyUp(mapped)
                except Exception:
                    pass

    def drag(
        self,
        *,
        from_element: Optional[int] = None,
        to_element: Optional[int] = None,
        from_xy: Optional[tuple[int, int]] = None,
        to_xy: Optional[tuple[int, int]] = None,
        button: str = "left",
        modifiers: Optional[list[str]] = None,
        delivery_mode: Optional[str] = None,
        bring_to_front: bool = False,
    ) -> ActionResult:
        p1 = self._resolve_abs_point(
            element=from_element,
            x=from_xy[0] if from_xy else None,
            y=from_xy[1] if from_xy else None,
        )
        p2 = self._resolve_abs_point(
            element=to_element,
            x=to_xy[0] if to_xy else None,
            y=to_xy[1] if to_xy else None,
        )
        if p1 is None or p2 is None:
            return ActionResult(ok=False, action="drag", code="target_not_found", message="Invalid drag endpoints.")
        self._maybe_prepare_foreground(delivery_mode, bring_to_front)
        import pyautogui

        pyautogui.moveTo(p1[0], p1[1])
        pyautogui.dragTo(p2[0], p2[1], duration=0.25, button=button)
        return ActionResult(
            ok=True,
            action="drag",
            verified=True,
            effect="confirmed",
            path="win32_pixel",
            message=f"Dragged from {p1} to {p2}.",
        )

    def scroll(
        self,
        *,
        direction: str,
        amount: int = 3,
        element: Optional[int] = None,
        x: Optional[int] = None,
        y: Optional[int] = None,
        modifiers: Optional[list[str]] = None,
        delivery_mode: Optional[str] = None,
        bring_to_front: bool = False,
    ) -> ActionResult:
        pt = self._resolve_abs_point(element=element, x=x, y=y)
        self._maybe_prepare_foreground(delivery_mode, bring_to_front)
        import pyautogui

        if pt is not None:
            if sys.platform == "win32":
                ctypes.windll.user32.SetCursorPos(int(pt[0]), int(pt[1]))
            else:
                pyautogui.moveTo(pt[0], pt[1])
        ticks = max(1, int(amount)) * 120
        d = (direction or "down").strip().lower()
        if d == "up":
            pyautogui.scroll(ticks)
        elif d == "down":
            pyautogui.scroll(-ticks)
        elif d == "left":
            pyautogui.hscroll(-ticks)
        elif d == "right":
            pyautogui.hscroll(ticks)
        else:
            return ActionResult(ok=False, action="scroll", message=f"Unsupported scroll direction {direction!r}")
        return ActionResult(
            ok=True,
            action="scroll",
            verified=True,
            effect="confirmed",
            path="win32_pixel",
            message=f"Scrolled {direction} x{amount}.",
        )

    def type_text(
        self,
        text: str,
        *,
        delivery_mode: Optional[str] = None,
        bring_to_front: bool = False,
    ) -> ActionResult:
        self._maybe_prepare_foreground(delivery_mode, bring_to_front)
        if sys.platform == "win32":
            lines = str(text).replace("\r\n", "\n").split("\n")
            for idx, segment in enumerate(lines):
                if segment:
                    _send_unicode_text_win32(segment)
                if idx < len(lines) - 1:
                    self.key("enter", delivery_mode=delivery_mode, bring_to_front=False)
            return ActionResult(
                ok=True,
                action="type",
                verified=True,
                effect="confirmed",
                path="win32_sendinput",
                message=f"Typed {len(text)} character(s).",
            )
        import pyautogui

        pyautogui.write(text, interval=0.01)
        return ActionResult(ok=True, action="type", verified=True, effect="confirmed", message=f"Typed {len(text)} chars.")

    def key(
        self,
        keys: str,
        *,
        delivery_mode: Optional[str] = None,
        bring_to_front: bool = False,
    ) -> ActionResult:
        self._maybe_prepare_foreground(delivery_mode, bring_to_front)
        import pyautogui

        parts = [p.strip().lower() for p in keys.replace("-", "+").split("+") if p.strip()]
        mapped = [_KEY_MAP.get(p, p) for p in parts]
        if not mapped:
            return ActionResult(ok=False, action="key", message="Empty key combo")
        if len(mapped) == 1:
            pyautogui.press(mapped[0])
        else:
            pyautogui.hotkey(*mapped)
        return ActionResult(
            ok=True,
            action="key",
            verified=True,
            effect="confirmed",
            path="win32_hotkey",
            message=f"Pressed {'+'.join(mapped)}.",
        )

    def set_value(self, value: str, element: Optional[int] = None) -> ActionResult:
        if sys.platform == "win32" and element is not None:
            with self._lock:
                meta = self._uia_handles.get(int(element))
            if meta and meta.get("hwnd"):
                import uiautomation as auto

                try:
                    with auto.UIAutomationInitializerInThread():
                        root = auto.ControlFromHandle(int(meta["hwnd"]))
                        aid = meta.get("automation_id")
                        name = meta.get("name")
                        target = root.Control(AutomationId=aid, searchDepth=_MAX_UIA_DEPTH) if aid else None
                        if (target is None or not target.Exists(0, 0)) and name:
                            target = root.Control(Name=name, searchDepth=_MAX_UIA_DEPTH)
                        if target is not None and target.Exists(0, 0):
                            vp = target.GetValuePattern()
                            if vp:
                                vp.SetValue(str(value))
                                return ActionResult(
                                    ok=True,
                                    action="set_value",
                                    verified=True,
                                    effect="confirmed",
                                    path="uia_value",
                                    message=f"Set value of [{element}] via UIA ValuePattern.",
                                )
                except Exception:
                    pass
        if element is not None:
            clk = self.click(element=element, bring_to_front=True, delivery_mode="foreground")
            if not clk.ok:
                return clk
            self.key("ctrl+a")
        return self.type_text(str(value), delivery_mode="foreground", bring_to_front=True)


class Win32ComputerUseProvider(ComputerUseProvider):
    """Hermes ``ComputerUseProvider`` serving ``Win32ComputerUseBackend`` on Windows."""

    def __init__(self, *, mock_capture_fn: Optional[Callable[..., Any]] = None) -> None:
        self._mock_capture_fn = mock_capture_fn

    @property
    def name(self) -> str:
        return "win32_lobo"

    @property
    def display_name(self) -> str:
        return "Windows 11 UIA + Vision (Lobo)"

    def create_backend(self, *, permission_mode: str) -> ComputerUseBackend:
        return Win32ComputerUseBackend(
            permission_mode=permission_mode,
            mock_capture_fn=self._mock_capture_fn,
        )

    def is_available(self) -> bool:
        return sys.platform == "win32" or self._mock_capture_fn is not None


_provider_hook_lock = threading.Lock()
_orig_get_active_provider = None
_active_win32_provider: Optional[Win32ComputerUseProvider] = None


def install_win32_computer_use_provider(
    *,
    force: bool = False,
    mock_capture_fn: Optional[Callable[..., Any]] = None,
) -> bool:
    """Register ``Win32ComputerUseProvider`` fallback into cloned Hermes ``plugins.computer_use``.

    Preserves upstream ``cua-driver`` whenever ``cua-driver`` is actually installed
    (unless ``force=True`` or ``mock_capture_fn`` is provided), and preserves any
    non-default user-configured ``computer_use.backend`` plugin.
    """
    global _orig_get_active_provider, _active_win32_provider
    import plugins.computer_use as cu_plugins
    from tools.computer_use.cua_backend_driver import cua_driver_binary_available

    if sys.platform != "win32" and mock_capture_fn is None and not force:
        return False

    with _provider_hook_lock:
        if _active_win32_provider is not None and not force and mock_capture_fn is None:
            return True
        if _orig_get_active_provider is None:
            _orig_get_active_provider = cu_plugins.get_active_provider
        _active_win32_provider = Win32ComputerUseProvider(mock_capture_fn=mock_capture_fn)
        orig = _orig_get_active_provider

        def _lobo_get_active_provider() -> ComputerUseProvider:
            name = cu_plugins.configured_backend_name()
            if name == cu_plugins.DEFAULT_BACKEND and (force or mock_capture_fn is not None or not cua_driver_binary_available()):
                assert _active_win32_provider is not None
                return _active_win32_provider
            return orig()

        cu_plugins.get_active_provider = _lobo_get_active_provider  # type: ignore[assignment]
        if force or mock_capture_fn is not None:
            try:
                from tools.computer_use import tool as cu_tool

                with cu_tool._backend_lock:
                    stale = list(cu_tool._backends.keys())
                for sid in stale:
                    cu_tool.release_computer_use_session(sid.split("#", 1)[0].split("@", 1)[0])
            except Exception:
                pass
        return True
