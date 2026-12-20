"""Layered Tool Bridge uniting Desktop Harness ToolBus, Hermes desktop_tools, ConsentGate 2FA, and ESP32 RPCs.

Architecture (Zero Reinvention):
1. Delegates PC/Windows/File/Process/Browser actions to the running `@petbot/desktop-harness`
   daemon (`HeadlessPartnerToolBus` + `WindowsAdapter` + `AutonomousPartnerAgent`) over loopback HTTP,
   with graceful native Windows/Chrome CDP fallback via `agentic-mode/brain/desktop_tools.py`.
2. Enforces `agentic-mode/brain/consent_gate.py` physical Touch 2FA (`TOUCH_2FA_CHALLENGE`) BEFORE
   any Tier-3 or mutating OS operation runs (locking workstation, killing processes, organizing
   or writing/deleting files, PowerShell writes, closing apps, or open-ended partner tasks).
3. Dispatches hardware actions directly to ESP32-S3 (`start_timer`, `save_note`, `habit_manage`,
   `navigate_widget`, `set_expression`).
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Coroutine, Optional

import psutil

from cognition import LearningsStore  # noqa: E402
from win_automation import (  # noqa: E402
    RollbackManager,
    resolve_folder_path,
    web_fetch as win_web_fetch,
    win_ui_action,
)

logger = logging.getLogger(__name__)

# Reuse agentic-mode modules cleanly
REPO_ROOT = Path(__file__).resolve().parents[2]
AGENTIC_MODE_DIR = REPO_ROOT / "agentic-mode"
if str(AGENTIC_MODE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENTIC_MODE_DIR))

from brain.consent_gate import ConsentGate, RiskTier, classify_tool_call  # type: ignore  # noqa: E402
from brain.desktop_tools import (  # type: ignore  # noqa: E402
    chrome_control,
    desktop_app,
    media_volume_control,
    open_url_in_browser,
    resolve_quick_url,
)

DEFAULT_HARNESS_HTTP_URL = os.getenv("LOBO_HARNESS_HTTP_URL", "http://127.0.0.1:8788").rstrip("/")

# Tools mapped explicitly to Tier-3 Touch 2FA check before execution
_MUTATING_ACTIONS = frozenset(
    {
        "file_write",
        "file_delete",
        "file_batch_rename",
        "os_organize_downloads",
        "os_lock_workstation",
        "sys_kill_process",
        "dev_git_commit",
        "dev_run_pipeline",
        "partner_execute",
    }
)


@dataclass
class ToolBridgeContext:
    """Shared runtime context passed across instant fast-paths and LLM agentic tool turns."""

    media_state: dict[str, Any] = field(default_factory=dict)
    recent_notifications: list[dict[str, str]] = field(default_factory=list)
    esp32_rpc: Optional[Callable[[str, dict[str, Any]], Coroutine[Any, Any, bool]]] = None
    consent_gate: Optional[ConsentGate] = None
    loop: Optional[asyncio.AbstractEventLoop] = None
    harness_http_url: str = DEFAULT_HARNESS_HTTP_URL
    harness_http_token: str = ""
    allow_native_fallback: bool = True
    scripts_dir: str = str(REPO_ROOT / "storage" / "scripts")
    learnings_path: str = str(REPO_ROOT / "storage" / "agent_learnings.json")
    undo_dir: str = str(REPO_ROOT / "storage" / "undo")
    cancel_event: Optional[threading.Event] = None
    active_plan_id: Optional[str] = None
    learnings_store: Optional[LearningsStore] = None
    rollback_mgr: Optional[RollbackManager] = None


def resolve_loopback_token(ctx: Optional[ToolBridgeContext] = None) -> str:
    """Resolve the Desktop Harness loopback bearer token from context, env, or ~/.petbot/loopback-token."""
    if ctx is not None and str(ctx.harness_http_token or "").strip():
        return str(ctx.harness_http_token).strip()
    env_tok = (os.getenv("PETBOT_LOOPBACK_TOKEN") or "").strip()
    if env_tok:
        return env_tok
    tok_path = Path.home() / ".petbot" / "loopback-token"
    if tok_path.is_file():
        try:
            return tok_path.read_text(encoding="utf-8").strip()
        except OSError:
            return ""
    return ""


def find_largest_files(
    *,
    roots: Optional[list[str]] = None,
    top_n: int = 5,
    timeout_sec: float = 10.0,
) -> dict[str, Any]:
    """Fast bounded os.scandir search for largest user files, skipping OS/cache/repo noise."""
    import heapq

    skip_names = {
        "windows",
        "program files",
        "program files (x86)",
        "programdata",
        "winsxs",
        "system volume information",
        "$recycle.bin",
        "node_modules",
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        ".cache",
        "packages",
    }
    home = Path.home()
    if roots:
        scan_roots = [Path(r).expanduser() for r in roots if str(r).strip()]
    elif sys.platform == "win32":
        scan_roots = [
            p
            for p in (
                home / "Downloads",
                home / "Documents",
                home / "Desktop",
                home / "Videos",
                home / "Pictures",
                home / "Music",
            )
            if p.is_dir()
        ]
        d_root = Path("D:/")
        if d_root.is_dir():
            try:
                for entry in os.scandir(d_root):
                    if entry.is_dir(follow_symlinks=False) and entry.name.lower() not in skip_names:
                        scan_roots.append(Path(entry.path))
            except OSError:
                pass
    else:
        scan_roots = [p for p in (home / "Downloads", home / "Documents", home / "Desktop", home / "Videos", home) if p.is_dir()]

    limit_n = max(1, min(20, int(top_n)))
    deadline = time.monotonic() + max(1.0, min(30.0, float(timeout_sec)))
    heap: list[tuple[int, str]] = []
    scanned_files = 0
    scanned_dirs = 0
    timed_out = False
    seen_roots: set[str] = set()

    for root in scan_roots:
        r_key = str(root).lower()
        if r_key in seen_roots or not root.is_dir():
            continue
        seen_roots.add(r_key)
        stack: list[tuple[str, int]] = [(str(root), 0)]
        while stack:
            if time.monotonic() >= deadline:
                timed_out = True
                break
            cur_dir, depth = stack.pop()
            if depth > 6:
                continue
            scanned_dirs += 1
            try:
                with os.scandir(cur_dir) as it:
                    for entry in it:
                        try:
                            if entry.is_dir(follow_symlinks=False):
                                if entry.name.lower() not in skip_names:
                                    stack.append((entry.path, depth + 1))
                            elif entry.is_file(follow_symlinks=False):
                                scanned_files += 1
                                sz = entry.stat(follow_symlinks=False).st_size
                                if len(heap) < limit_n:
                                    heapq.heappush(heap, (sz, entry.path))
                                elif sz > heap[0][0]:
                                    heapq.heapreplace(heap, (sz, entry.path))
                        except OSError:
                            continue
            except OSError:
                continue
        if timed_out:
            break

    results = [
        {"path": p, "bytes": sz, "sizeMB": round(sz / (1024 * 1024), 1), "sizeGB": round(sz / (1024 * 1024 * 1024), 2)}
        for sz, p in sorted(heap, reverse=True)
    ]
    return {
        "ok": True,
        "files": results,
        "largest": results[0] if results else None,
        "scannedFiles": scanned_files,
        "scannedDirs": scanned_dirs,
        "timedOut": timed_out,
        "roots": [str(r) for r in scan_roots],
    }


def get_learnings_store(ctx: ToolBridgeContext) -> LearningsStore:
    if ctx.learnings_store is None:
        ctx.learnings_store = LearningsStore(ctx.learnings_path)
    return ctx.learnings_store


def get_rollback_mgr(ctx: ToolBridgeContext) -> RollbackManager:
    if ctx.rollback_mgr is None:
        ctx.rollback_mgr = RollbackManager(ctx.undo_dir)
    return ctx.rollback_mgr


def _harness_http_json(
    base_url: str,
    path: str,
    *,
    method: str = "GET",
    body: Optional[dict[str, Any]] = None,
    headers: Optional[dict[str, str]] = None,
    timeout: float = 12.0,
) -> tuple[bool, Any]:
    """Call loopback `@petbot/desktop-harness` daemon HTTP API if reachable."""
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Content-Type": "application/json"} if data is not None else {}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw.strip() else {}
            return True, parsed
    except urllib.error.HTTPError as err:
        raw_err = err.read().decode("utf-8", errors="replace") if err.fp else str(err)
        try:
            parsed_err = json.loads(raw_err)
            return False, {"ok": False, "error": parsed_err.get("error", raw_err), "http_status": err.code}
        except Exception:
            return False, {"ok": False, "error": raw_err or str(err), "http_status": err.code}
    except Exception as exc:
        return False, {"ok": False, "unavailable": True, "error": str(exc)}


def authorize_tool_with_consent(
    ctx: ToolBridgeContext,
    consent_tool_name: str,
    consent_args: dict[str, Any],
    action_label: str,
) -> Optional[dict[str, Any]]:
    """Enforce ConsentGate (and Touch 2FA when Tier 3). Returns error dict if blocked, else None."""
    if ctx.cancel_event is not None and ctx.cancel_event.is_set():
        return {
            "ok": False,
            "cancelled": True,
            "error": "CANCELLED: Task aborted by user barge-in.",
        }

    tier, title = classify_tool_call(consent_tool_name, consent_args)
    gate = ctx.consent_gate

    if gate is None:
        if tier == RiskTier.TIER_3_2FA_REQUIRED:
            return {
                "ok": False,
                "blocked": True,
                "tier": tier.name,
                "error": f"BLOCKED: ConsentGate unavailable for Touch 2FA required on '{action_label or title}'.",
            }
        return None

    try:
        result = gate.authorize_sync(
            consent_tool_name,
            consent_args,
            plan_scope_id=ctx.active_plan_id,
        )
    except TypeError:
        result = gate.authorize_sync(consent_tool_name, consent_args)
    if not result.approved:
        return {
            "ok": False,
            "blocked": True,
            "decision": result.decision,
            "tier": result.tier.name,
            "challengeId": result.challenge_id,
            "error": result.reason or f"Action '{action_label or title}' was {result.decision} by Touch 2FA.",
        }
    return None


def _dispatch_esp32_rpc_sync(
    ctx: ToolBridgeContext,
    method: str,
    params: dict[str, Any],
    timeout: float = 4.0,
) -> dict[str, Any]:
    """Safely invoke async `ctx.esp32_rpc` from either sync worker thread or asyncio loop."""
    if ctx.esp32_rpc is None:
        return {"ok": False, "error": "ESP32 robot is not connected."}

    coro = ctx.esp32_rpc(method, params)
    if ctx.loop is not None and ctx.loop.is_running():
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None
        if running_loop is not ctx.loop:
            fut = asyncio.run_coroutine_threadsafe(coro, ctx.loop)
            ok = bool(fut.result(timeout=timeout))
            return {"ok": ok, "method": method, "params": params}

    # Direct single-thread test fallback when no running loop was provided
    ok = bool(asyncio.run(coro))
    return {"ok": ok, "method": method, "params": params}


def _harness_auth_headers(ctx: ToolBridgeContext) -> Optional[dict[str, str]]:
    tok = resolve_loopback_token(ctx)
    return {"Authorization": f"Bearer {tok}"} if tok else None


def _call_harness_or_fallback(
    ctx: ToolBridgeContext,
    harness_tool: str,
    params: dict[str, Any],
    fallback: Optional[Callable[[], dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Prefer running `@petbot/desktop-harness` ToolBus; fall back cleanly only if daemon unreachable."""
    req_headers = _harness_auth_headers(ctx)
    ok, resp = _harness_http_json(
        ctx.harness_http_url,
        "/api/tools/execute",
        method="POST",
        body={"toolName": harness_tool, "params": params},
        headers=req_headers,
    )
    if ok and isinstance(resp, dict) and resp.get("ok"):
        res_payload = resp.get("result")
        if isinstance(res_payload, dict):
            return {"ok": True, "via": "desktop_harness", **res_payload}
        return {"ok": True, "via": "desktop_harness", "result": res_payload}

    if isinstance(resp, dict) and not resp.get("unavailable"):
        # Harness reached and returned an explicit tool execution error -> do not hide it
        return {"ok": False, "via": "desktop_harness", "error": str(resp.get("error") or "Harness tool failed")}

    if fallback is not None and ctx.allow_native_fallback:
        out = fallback()
        if isinstance(out, dict):
            out.setdefault("via", "native_fallback")
            return out
        return {"ok": True, "via": "native_fallback", "result": out}

    return {
        "ok": False,
        "error": f"Desktop harness unavailable ({resp.get('error', 'offline')}) and no fallback provided.",
    }


def _resolve_folder_alias(raw_dir: str) -> str:
    return resolve_folder_path(raw_dir, repo_root=REPO_ROOT)


def _native_set_volume(level_pct: int) -> dict[str, Any]:
    clamped = max(0, min(100, int(round(level_pct))))
    if sys.platform != "win32":
        ok, msg = media_volume_control("volume_up" if clamped >= 50 else "volume_down")
        return {
            "ok": ok,
            "verified": False,
            "volume": clamped,
            "detail": msg,
            "proof": {"method": "sendkeys_fallback", "independentReadBack": False},
        }
    scalar = f"{clamped / 100.0:.4f}"
    ps_script = f"""
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {{
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {{
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {{
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
}}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject {{}}
public static class CoreAudioVol {{
    public static string SetAndVerify(float scalarLevel) {{
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        IMMDevice dev;
        int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
        if (hr != 0 || dev == null) return "ERR:NO_AUDIO_ENDPOINT:" + hr;
        Guid iid = typeof(IAudioEndpointVolume).GUID;
        object epObj;
        hr = dev.Activate(ref iid, 23, IntPtr.Zero, out epObj);
        if (hr != 0 || epObj == null) return "ERR:ACTIVATE:" + hr;
        var ep = (IAudioEndpointVolume)epObj;
        Guid ctx = Guid.Empty;
        ep.SetMute(false, ref ctx);
        ep.SetMasterVolumeLevelScalar(scalarLevel, ref ctx);
        float readBack = 0f;
        ep.GetMasterVolumeLevelScalar(out readBack);
        return "VOL:" + Math.Round(readBack * 100.0);
    }}
}}
"@
[CoreAudioVol]::SetAndVerify([float]{scalar})
"""
    encoded = base64.b64encode(ps_script.encode("utf-16-le")).decode("ascii")
    res = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        capture_output=True,
        text=True,
        timeout=5.0,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    ok = res.returncode == 0
    stdout_str = str(res.stdout or "").strip()
    m_vol = re.search(r"VOL:(\d+)", stdout_str)
    if ok and m_vol:
        actual_vol = int(m_vol.group(1))
        verified = abs(actual_vol - clamped) <= 2
        return {
            "ok": True,
            "verified": verified,
            "volume": actual_vol,
            "returncode": res.returncode,
            "proof": {"method": "coreaudio_endpoint", "independentReadBack": True},
        }
    out: dict[str, Any] = {
        "ok": ok and not stdout_str.startswith("ERR:"),
        "verified": False,
        "volume": clamped,
        "returncode": res.returncode,
        "proof": {"method": "sendkeys_fallback", "independentReadBack": False},
    }
    if not out["ok"]:
        out["error"] = (stdout_str or res.stderr or f"Volume command exited with code {res.returncode}").strip()
    return out


def _native_lock_workstation() -> dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "locked": False, "error": "Workstation lock fallback is Windows-only."}
    res = subprocess.run(
        ["rundll32.exe", "user32.dll,LockWorkStation"],
        capture_output=True,
        text=True,
        timeout=4.0,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    ok = res.returncode == 0
    out: dict[str, Any] = {"ok": ok, "locked": ok, "returncode": res.returncode}
    if not ok:
        out["error"] = (res.stderr or res.stdout or f"LockWorkStation exited with code {res.returncode}").strip()
    return out


def _native_set_brightness(level_pct: int) -> dict[str, Any]:
    clamped = max(0, min(100, int(round(level_pct))))
    if sys.platform != "win32":
        return {"ok": False, "brightness": clamped, "error": "Brightness control supported on Windows only"}
    ps = (
        "try { "
        "$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1; "
        "if ($null -eq $m) { Write-Output 'NO_WMI'; exit 0 } "
        f"$null = Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{{ Timeout = 1; Brightness = {clamped} }}; "
        "Write-Output 'OK' "
        "} catch { Write-Output ('ERR:' + $_.Exception.Message) }"
    )
    res = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
        capture_output=True,
        text=True,
        timeout=4.0,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    out = res.stdout.strip()
    if out == "OK":
        return {"ok": True, "brightness": clamped, "supported": True}
    return {
        "ok": False,
        "brightness": clamped,
        "supported": False,
        "error": "Monitor does not support WMI brightness control." if out == "NO_WMI" else out,
    }


def _native_organize_downloads(target_dir: Optional[str] = None) -> dict[str, Any]:
    dir_path = Path(_resolve_folder_alias(target_dir or "Downloads"))
    if not dir_path.is_dir():
        return {"ok": False, "error": f"Directory not found: {dir_path}"}
    categories = {
        "Images": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"},
        "Documents": {".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".txt", ".csv", ".md"},
        "Archives": {".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz"},
        "Installers": {".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".iso"},
        "Code": {".ts", ".js", ".py", ".cpp", ".c", ".h", ".rs", ".go", ".json", ".yaml", ".yml"},
    }
    moved = 0
    touched_cats: set[str] = set()
    for entry in dir_path.iterdir():
        if not entry.is_file():
            continue
        ext = entry.suffix.lower()
        cat = next((c for c, exts in categories.items() if ext in exts), None)
        if not cat:
            continue
        cat_dir = dir_path / cat
        cat_dir.mkdir(exist_ok=True)
        dest = cat_dir / entry.name
        if dest.exists():
            i = 1
            while dest.exists():
                dest = cat_dir / f"{entry.stem} ({i}){entry.suffix}"
                i += 1
        entry.rename(dest)
        moved += 1
        touched_cats.add(cat)
    return {"ok": True, "movedCount": moved, "categories": sorted(touched_cats), "directory": str(dir_path)}


def _native_list_dir(directory: str, max_items: int = 20) -> dict[str, Any]:
    path = Path(_resolve_folder_alias(directory))
    if not path.is_dir():
        return {"ok": False, "error": f"Directory not found: {path}"}
    items = []
    for entry in sorted(path.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))[: max(1, min(60, max_items))]:
        if entry.name.startswith("."):
            continue
        items.append(
            {
                "name": entry.name,
                "type": "dir" if entry.is_dir() else "file",
                "sizeBytes": entry.stat().st_size if entry.is_file() else 0,
            }
        )
    return {"ok": True, "directory": str(path), "count": len(items), "items": items}


def _native_read_clipboard() -> dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "error": "Native clipboard read supported on Windows"}
    res = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard"],
        capture_output=True,
        text=True,
        timeout=3.0,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    txt = res.stdout.strip()
    return {"ok": True, "content": txt, "charCount": len(txt)}


def _native_write_clipboard(text: str) -> dict[str, Any]:
    if sys.platform != "win32":
        return {"ok": False, "error": "Native clipboard write supported on Windows"}
    import base64

    b64 = base64.b64encode((text or "").encode("utf-8")).decode("ascii")
    ps = f'Set-Clipboard -Value ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("{b64}")))'
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
        capture_output=True,
        timeout=3.0,
        check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    return {"ok": True, "writtenLength": len(text or "")}


def _search_web_action(query: str, engine: str = "google") -> dict[str, Any]:
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "Search query is empty."}
    encoded = urllib.parse.quote_plus(q)
    eng = (engine or "google").strip().lower()
    if eng == "youtube":
        url = f"https://www.youtube.com/results?search_query={encoded}"
    elif eng == "github":
        url = f"https://github.com/search?q={encoded}"
    else:
        url = f"https://www.google.com/search?q={encoded}"
    ok, via = open_url_in_browser(url)
    return {"ok": ok, "engine": eng, "query": q, "url": url, "via": via}


# ---------------------------------------------------------------------------
# Unified OpenAI-Compatible Tool Definitions (compact token budget!)
# ---------------------------------------------------------------------------

UNIFIED_TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "desktop_app",
            "description": "Launch, focus, or close a Windows application (chrome, edge, vscode, terminal, explorer, notepad, calculator, settings, spotify, whatsapp).",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["launch", "focus", "close"]},
                    "app_name": {"type": "string"},
                },
                "required": ["action", "app_name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "chrome_control",
            "description": "Control Chrome/browser: open_url, new_tab, list_tabs, switch_tab, close_tab, search_google, search_youtube, launch_chrome_debug.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "open_url",
                            "new_tab",
                            "list_tabs",
                            "switch_tab",
                            "close_tab",
                            "search_google",
                            "search_youtube",
                            "launch_chrome_debug",
                        ],
                    },
                    "target": {"type": "string", "description": "URL, site name, search query, tab title/id, or 'all'"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_media_control",
            "description": "Control playback or volume (play_pause, next, prev, mute, unmute, volume_up, volume_down, set_volume, now_playing).",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": [
                            "play_pause",
                            "next",
                            "prev",
                            "mute",
                            "unmute",
                            "volume_up",
                            "volume_down",
                            "set_volume",
                            "now_playing",
                        ],
                    },
                    "levelPct": {"type": "integer", "description": "Volume 0-100 when action is set_volume"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_set_brightness",
            "description": "Set display brightness percentage (0-100).",
            "parameters": {
                "type": "object",
                "properties": {"levelPct": {"type": "integer"}},
                "required": ["levelPct"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_clipboard",
            "description": "Read or write the Windows system clipboard.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["read", "write"]},
                    "text": {"type": "string"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "system_stats",
            "description": "Get live PC CPU, RAM, battery, disk usage, or top running processes.",
            "parameters": {
                "type": "object",
                "properties": {"include_processes": {"type": "boolean"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_notifications",
            "description": "Read recent Windows toast notifications received by LOBO.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "file_list_dir",
            "description": "List files in Downloads, Desktop, Documents, workspace, or path.",
            "parameters": {
                "type": "object",
                "properties": {"directory": {"type": "string"}, "maxItems": {"type": "integer"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "file_read",
            "description": "Read a UTF-8 text/code file.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}, "maxLines": {"type": "integer"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "file_write",
            "description": "Create or overwrite a file on disk (requires ESP32 Touch 2FA).",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_organize_downloads",
            "description": "Sort messy Downloads files into Images, Documents, Archives, Installers, Code (requires ESP32 Touch 2FA).",
            "parameters": {"type": "object", "properties": {"targetDir": {"type": "string"}}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_lock_workstation",
            "description": "Lock Windows workstation screen (requires ESP32 Touch 2FA).",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_dnd_toggle",
            "description": "Enable or disable Windows Do Not Disturb / Focus Assist.",
            "parameters": {"type": "object", "properties": {"enabled": {"type": "boolean"}}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "os_virtual_desktop",
            "description": "Switch Windows virtual desktop LEFT or RIGHT.",
            "parameters": {
                "type": "object",
                "properties": {"direction": {"type": "string", "enum": ["LEFT", "RIGHT"]}},
                "required": ["direction"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "dev_git_status",
            "description": "Check git repository status and active branch.",
            "parameters": {"type": "object", "properties": {"repoPath": {"type": "string"}}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_powershell",
            "description": "Run a PowerShell command on Windows (read-only is immediate; mutating commands require ESP32 Touch 2FA).",
            "parameters": {
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "robot_timer",
            "description": "Control Pomodoro/focus timer on ESP32 LOBO screen (start, pause, resume, break, reset).",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["start", "pause", "resume", "break", "reset"]},
                    "minutes": {"type": "integer"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "robot_note",
            "description": "Add, delete, pin, or unpin a sticky note on ESP32 LOBO screen.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "delete", "pin", "unpin"]},
                    "title": {"type": "string"},
                    "body": {"type": "string"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "robot_habit",
            "description": "Add, complete, uncomplete, or remove a daily habit on ESP32 LOBO.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "complete", "uncomplete", "remove"]},
                    "title": {"type": "string"},
                },
                "required": ["action", "title"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "robot_widget",
            "description": "Navigate ESP32 LOBO display page (home, clock, notes, habits, telemetry, pomodoro).",
            "parameters": {
                "type": "object",
                "properties": {"pageId": {"type": "string"}},
                "required": ["pageId"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "robot_expression",
            "description": "Set ESP32 LOBO face expression (IDLE, HAPPY, CURIOUS, SLEEPY, FOCUSED, ALERT).",
            "parameters": {
                "type": "object",
                "properties": {
                    "emotion": {"type": "string", "enum": ["IDLE", "HAPPY", "CURIOUS", "SLEEPY", "FOCUSED", "ALERT"]}
                },
                "required": ["emotion"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_environment_info",
            "description": "Check Python (.venv), Node, PowerShell runtimes and saved scripts directory.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_list",
            "description": "List saved automation scripts on this PC.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_create",
            "description": "Create/save a syntax-verified Python, PowerShell, or Node script into the managed scripts folder (requires Touch 2FA).",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "language": {"type": "string", "enum": ["python", "powershell", "node"]},
                    "code": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["name", "language", "code"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_run",
            "description": "Run a saved managed script with optional arguments and return real exit code + stdout/stderr (requires Touch 2FA).",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "args": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "workflow_list",
            "description": "List built-in desktop workflows.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "workflow_run",
            "description": "Run a desktop workflow by id (e.g. wf_meeting_shield, wf_downloads_sweep).",
            "parameters": {
                "type": "object",
                "properties": {"workflowId": {"type": "string"}},
                "required": ["workflowId"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "automation_list",
            "description": "List hosted automations synced across Desktop Harness and ESP32.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "automation_create",
            "description": "Create, save, and sync a single-step or multi-step automation to Desktop Harness and ESP32 (requires Touch 2FA if steps need 2FA).",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "triggerType": {"type": "string", "enum": ["ROBOT_TOUCH_GESTURE", "SCHEDULE_CRON"]},
                    "cronExpression": {"type": "string"},
                    "gesture": {"type": "string", "enum": ["SINGLE_TAP", "DOUBLE_TAP", "LONG_PRESS"]},
                    "toolName": {"type": "string"},
                    "parameters": {"type": "object"},
                    "steps": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string"},
                                "type": {"type": "string", "enum": ["DESKTOP_TOOL", "MOBILE_TOOL"]},
                                "toolName": {"type": "string"},
                                "parameters": {"type": "object"},
                                "fallbackTool": {"type": "string"},
                                "maxRetries": {"type": "integer"},
                                "requiresTouch2Fa": {"type": "boolean"},
                                "outputVariableKey": {"type": "string"},
                            },
                            "required": ["toolName"],
                        },
                    },
                },
                "required": ["name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "automation_run",
            "description": "Execute a saved hosted automation live by automationId.",
            "parameters": {
                "type": "object",
                "properties": {"automationId": {"type": "string"}},
                "required": ["automationId"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "capabilities_status",
            "description": "Inspect live hardware, desktop harness, Chrome CDP, scripts, and automation capabilities.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ask_user",
            "description": "Ask the user for missing details or clarification before running an ambiguous action.",
            "parameters": {
                "type": "object",
                "properties": {"question": {"type": "string"}},
                "required": ["question"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "task_plan",
            "description": "Declare or update a dynamic multi-step plan with predictedOutcome, verificationCheck, and subgoals.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["declare", "update"]},
                    "goal": {"type": "string"},
                    "predictedOutcome": {"type": "string"},
                    "verificationCheck": {"type": "string"},
                    "subgoals": {"type": "array", "items": {"type": "object"}},
                    "subgoalId": {"type": "string"},
                    "status": {"type": "string", "enum": ["pending", "in_progress", "done", "failed", "pivoted"]},
                    "evidence": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "plan_approve_2fa",
            "description": "Request one physical ESP32 Touch 2FA tap covering multiple Tier-3 tools inside an active plan.",
            "parameters": {
                "type": "object",
                "properties": {
                    "planId": {"type": "string"},
                    "title": {"type": "string"},
                    "allowedTools": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["planId", "title", "allowedTools"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_fetch",
            "description": "Fetch live text or JSON from any HTTP/HTTPS URL or localhost API endpoint.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string"},
                    "method": {"type": "string", "default": "GET"},
                    "maxChars": {"type": "integer", "default": 4000},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "win_ui",
            "description": "Inspect open Windows 11 app windows/UI controls or click, type text, or send keys via UIAutomation.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["inspect", "click", "set_text", "send_keys"]},
                    "windowTitle": {"type": "string"},
                    "target": {"type": "string"},
                    "text": {"type": "string"},
                    "keys": {"type": "string"},
                },
                "required": ["action"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_action",
            "description": "Headless Playwright browser tools: fetch_page_text, screenshot, or fill_form.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["fetch_page_text", "screenshot", "fill_form"]},
                    "url": {"type": "string"},
                    "outputPath": {"type": "string"},
                    "selector": {"type": "string"},
                    "value": {"type": "string"},
                },
                "required": ["action", "url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "mobile_action",
            "description": "Execute a live action on the paired Android Companion phone (notifications, replies, UI tree, clicks, intents).",
            "parameters": {
                "type": "object",
                "properties": {
                    "method": {
                        "type": "string",
                        "enum": [
                            "mobile_get_notifications",
                            "mobile_send_reply",
                            "mobile_dump_ui_tree",
                            "mobile_click_element",
                            "mobile_input_text",
                            "mobile_intent",
                            "mobile_get_telemetry",
                            "mobile_execute_goal",
                        ],
                    },
                    "params": {"type": "object"},
                },
                "required": ["method"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_run_async",
            "description": "Start a long-running script in the background and return a jobId to monitor without timing out.",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "args": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "script_job_status",
            "description": "Check running status, stdout tail, and exitCode of an async background script job (optionally waiting up to waitSeconds).",
            "parameters": {
                "type": "object",
                "properties": {
                    "jobId": {"type": "string"},
                    "waitSeconds": {"type": "integer", "description": "Optional seconds (0-25) to wait for job completion before returning"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "undo_action",
            "description": "Rollback files modified or deleted in the previous snapshotted operation.",
            "parameters": {
                "type": "object",
                "properties": {"undoId": {"type": "string"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "learnings_record",
            "description": "Persist a verified task strategy or environment pitfall/workaround for future tasks.",
            "parameters": {
                "type": "object",
                "properties": {
                    "category": {"type": "string", "enum": ["pattern", "pitfall"]},
                    "summary": {"type": "string"},
                    "tools": {"type": "array", "items": {"type": "string"}},
                    "workaround": {"type": "string"},
                },
                "required": ["category", "summary"],
            },
        },
    },
]

_TOOL_DEF_MAP = {t["function"]["name"]: t for t in UNIFIED_TOOL_DEFINITIONS}


def build_capability_manifest(ctx: ToolBridgeContext) -> dict[str, Any]:
    """Probe live connected subsystems so the agent accurately knows its real runtime suit."""
    ok, cap_res = _harness_http_json(ctx.harness_http_url, "/api/capabilities", method="GET", headers=_harness_auth_headers(ctx), timeout=2.5)
    harness_online = bool(ok and isinstance(cap_res, dict) and cap_res.get("ok"))

    chrome_cdp = bool(cap_res.get("chromeCdpOpen")) if harness_online else False
    if not harness_online:
        try:
            with urllib.request.urlopen("http://127.0.0.1:9222/json/version", timeout=0.35) as r:
                chrome_cdp = r.status == 200
        except Exception:
            chrome_cdp = False

    scripts_count = int(cap_res.get("scriptsCount", 0)) if harness_online else len(_native_list_scripts(ctx.scripts_dir))
    return {
        "ok": True,
        "platform": sys.platform,
        "desktopHarnessOnline": harness_online,
        "esp32RpcBound": ctx.esp32_rpc is not None,
        "esp32Connected": (bool(cap_res.get("robotConnected")) if harness_online else False) or (ctx.esp32_rpc is not None),
        "mobileCompanionConnected": bool(cap_res.get("companionConnected")) if harness_online else False,
        "chromeCdpOpen": chrome_cdp,
        "touch2FaActive": ctx.consent_gate is not None,
        "windowsUiAutomation": sys.platform == "win32",
        "webFetchReady": True,
        "playwrightBrowserTools": harness_online,
        "asyncScriptJobs": True,
        "rollbackReady": True,
        "pythonEnv": str(sys.executable),
        "scriptsDir": ctx.scripts_dir,
        "savedScriptsCount": scripts_count,
        "hostedAutomationsCount": int(cap_res.get("automationsCount", 0)) if harness_online else 0,
        "workflowsCount": int(cap_res.get("workflowsCount", 0)) if harness_online else 0,
        "toolNames": sorted(_TOOL_DEF_MAP.keys()),
    }


def _resolve_script_ext(language: str) -> tuple[str, str]:
    lang = (language or "python").strip().lower()
    if lang in ("ps1", "powershell"):
        return "powershell", ".ps1"
    if lang in ("js", "mjs", "node", "javascript"):
        return "node", ".mjs"
    return "python", ".py"


def _native_validate_and_save_script(
    scripts_dir: str,
    name: str,
    language: str,
    code: str,
    description: str = "",
) -> dict[str, Any]:
    slug = re.sub(r"[^a-z0-9_-]+", "_", (name or "").strip().lower()).strip("_")[:64]
    if not slug:
        return {"ok": False, "verified": False, "syntaxOk": False, "error": "Invalid script name."}
    if not (code or "").strip():
        return {"ok": False, "verified": False, "syntaxOk": False, "error": "Script code cannot be empty."}

    norm_lang, ext = _resolve_script_ext(language)
    base_dir = Path(scripts_dir)
    base_dir.mkdir(parents=True, exist_ok=True)
    target_path = base_dir / f"{slug}{ext}"
    tmp_path = base_dir / f".check_{slug}_{os.getpid()}{ext}"
    tmp_path.write_text(code, encoding="utf-8")

    try:
        if norm_lang == "python":
            res = subprocess.run(
                [sys.executable, "-m", "py_compile", str(tmp_path)],
                capture_output=True,
                text=True,
                timeout=8.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        elif norm_lang == "node":
            node_exe = shutil.which("node")
            if not node_exe:
                return {"ok": False, "verified": False, "syntaxOk": False, "error": "Node runtime not found."}
            res = subprocess.run(
                [node_exe, "--check", str(tmp_path)],
                capture_output=True,
                text=True,
                timeout=8.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        else:
            import base64

            b64p = base64.b64encode(str(tmp_path).encode("utf-8")).decode("ascii")
            ps = (
                f'$p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("{b64p}")); '
                '$e = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$null, [ref]$e); '
                'if ($e -and $e.Count -gt 0) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }'
            )
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                capture_output=True,
                text=True,
                timeout=8.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        if res.returncode != 0:
            return {
                "ok": False,
                "verified": False,
                "syntaxOk": False,
                "error": (res.stderr or res.stdout or "Syntax error").strip(),
            }
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            pass

    target_path.write_text(code, encoding="utf-8")
    now_ms = int(datetime.datetime.now().timestamp() * 1000)
    manifest = {
        "name": slug,
        "language": norm_lang,
        "filename": target_path.name,
        "filePath": str(target_path),
        "description": (description or f"{norm_lang} script {slug}").strip(),
        "createdAt": now_ms,
        "updatedAt": now_ms,
        "syntaxVerified": True,
    }
    (base_dir / f"{slug}.meta.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    disk_ok = target_path.is_file() and target_path.stat().st_size > 0
    return {"ok": disk_ok, "verified": disk_ok, "syntaxOk": True, "script": manifest}


def _native_list_scripts(scripts_dir: str) -> list[dict[str, Any]]:
    base_dir = Path(scripts_dir)
    if not base_dir.is_dir():
        return []
    out: list[dict[str, Any]] = []
    for meta in base_dir.glob("*.meta.json"):
        try:
            obj = json.loads(meta.read_text(encoding="utf-8"))
            if Path(str(obj.get("filePath") or "")).is_file():
                out.append(obj)
        except Exception:
            continue
    return out


_NATIVE_ASYNC_JOBS: dict[str, dict[str, Any]] = {}
_NATIVE_JOBS_LOCK = threading.Lock()


def _detect_missing_module(stderr_text: str) -> Optional[str]:
    m = re.search(r"No module named ['\"]([a-zA-Z0-9_.-]+)['\"]", stderr_text or "")
    return m.group(1) if m else None


def _native_run_script(scripts_dir: str, name: str, args: list[str], *, timeout_sec: float = 90.0) -> dict[str, Any]:
    slug = re.sub(r"[^a-z0-9_-]+", "_", (name or "").strip().lower()).strip("_")
    meta_file = Path(scripts_dir) / f"{slug}.meta.json"
    if not meta_file.is_file():
        return {"ok": False, "verified": False, "exitCode": -1, "error": f"Script '{name}' does not exist."}
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    fpath = str(meta.get("filePath") or "")
    lang = str(meta.get("language") or "python")
    if lang == "python":
        cmd = [sys.executable, fpath, *[str(a) for a in args]]
    elif lang == "node":
        node_exe = shutil.which("node") or "node"
        cmd = [node_exe, fpath, *[str(a) for a in args]]
    else:
        cmd = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fpath, *[str(a) for a in args]]

    t0 = datetime.datetime.now().timestamp()
    try:
        res = subprocess.run(
            cmd,
            cwd=scripts_dir,
            capture_output=True,
            text=True,
            timeout=max(5.0, min(300.0, float(timeout_sec))),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        ok = res.returncode == 0
        stderr_clean = res.stderr.strip()[:1000]
        missing_mod = _detect_missing_module(stderr_clean) if not ok else None
        return {
            "ok": ok,
            "verified": ok,
            "name": slug,
            "language": lang,
            "exitCode": res.returncode,
            "stdout": res.stdout.strip()[:2000],
            "stderr": stderr_clean,
            "durationMs": int((datetime.datetime.now().timestamp() - t0) * 1000),
            **({"missingModule": missing_mod} if missing_mod else {}),
            **({"error": stderr_clean or f"Exited with code {res.returncode}"} if not ok else {}),
        }
    except Exception as exc:
        return {"ok": False, "verified": False, "name": slug, "exitCode": 1, "error": str(exc)}


def _native_start_async_script(scripts_dir: str, name: str, args: list[str]) -> dict[str, Any]:
    slug = re.sub(r"[^a-z0-9_-]+", "_", (name or "").strip().lower()).strip("_")
    meta_file = Path(scripts_dir) / f"{slug}.meta.json"
    if not meta_file.is_file():
        return {"ok": False, "verified": False, "error": f"Script '{name}' does not exist."}
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    fpath = str(meta.get("filePath") or "")
    lang = str(meta.get("language") or "python")
    if lang == "python":
        cmd = [sys.executable, fpath, *[str(a) for a in args]]
    elif lang == "node":
        cmd = [shutil.which("node") or "node", fpath, *[str(a) for a in args]]
    else:
        cmd = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fpath, *[str(a) for a in args]]

    job_id = f"job_{slug}_{int(time.time() * 1000) % 1000000}"
    with _NATIVE_JOBS_LOCK:
        _NATIVE_ASYNC_JOBS[job_id] = {
            "jobId": job_id,
            "name": slug,
            "status": "running",
            "stdout": "",
            "stderr": "",
            "exitCode": None,
            "startedAt": int(time.time() * 1000),
        }

    def _runner() -> None:
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=scripts_dir,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            out, err = proc.communicate(timeout=600.0)
            rc = proc.returncode
            with _NATIVE_JOBS_LOCK:
                job = _NATIVE_ASYNC_JOBS[job_id]
                job["stdout"] = (out or "").strip()[:3000]
                job["stderr"] = (err or "").strip()[:1500]
                job["exitCode"] = rc
                job["status"] = "completed" if rc == 0 else "failed"
                job["finishedAt"] = int(time.time() * 1000)
                mm = _detect_missing_module(err or "") if rc != 0 else None
                if mm:
                    job["missingModule"] = mm
        except Exception as exc:
            with _NATIVE_JOBS_LOCK:
                job = _NATIVE_ASYNC_JOBS[job_id]
                job["status"] = "failed"
                job["exitCode"] = 1
                job["stderr"] = str(exc)

    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    return {"ok": True, "verified": True, "via": "native_fallback", "jobId": job_id, "status": "running", "name": slug}


def _native_get_job_status(job_id: str = "") -> dict[str, Any]:
    with _NATIVE_JOBS_LOCK:
        if job_id:
            job = _NATIVE_ASYNC_JOBS.get(job_id)
            if not job:
                return {"ok": False, "error": f"Unknown jobId '{job_id}'."}
            return {"ok": True, "verified": True, "job": dict(job)}
        return {"ok": True, "verified": True, "jobs": [dict(v) for v in list(_NATIVE_ASYNC_JOBS.values())[-10:]]}


_CORE_LOCAL_TOOL_NAMES: tuple[str, ...] = (
    "task_plan",
    "capabilities_status",
    "ask_user",
    "script_create",
    "script_run",
    "win_ui",
    "file_list_dir",
    "file_read",
    "file_write",
    "mobile_action",
    "web_fetch",
    "run_powershell",
    "undo_action",
)

_TOOL_PROMPT_KEYWORDS: dict[str, tuple[str, ...]] = {
    "desktop_app": ("app", "open", "launch", "focus", "close", "notepad", "calc", "calculator", "chrome", "edge", "vscode", "code", "terminal", "explorer", "spotify", "whatsapp", "settings", "window"),
    "chrome_control": ("chrome", "tab", "tabs", "youtube", "google", "url", "search", "website", "site", "browser", "github"),
    "browser_action": ("playwright", "screenshot", "fill", "form", "webpage", "scrape", "browser"),
    "os_media_control": ("volume", "mute", "unmute", "play", "pause", "music", "song", "track", "audio", "media"),
    "os_set_brightness": ("brightness", "dim", "screen"),
    "os_clipboard": ("clipboard", "paste", "copy"),
    "system_stats": ("cpu", "ram", "memory", "battery", "disk", "process", "stats", "status", "usage"),
    "read_notifications": ("notification", "notifications", "toast", "alert"),
    "os_organize_downloads": ("organize", "sort", "clean", "downloads"),
    "os_lock_workstation": ("lock", "workstation", "pc"),
    "os_dnd_toggle": ("dnd", "do not disturb", "focus assist"),
    "os_virtual_desktop": ("virtual desktop", "switch desktop", "workspace"),
    "dev_git_status": ("git", "repo", "branch", "commit"),
    "robot_timer": ("timer", "pomodoro", "focus", "minute", "minutes"),
    "robot_note": ("note", "notes", "sticky"),
    "robot_habit": ("habit", "habits", "streak"),
    "robot_widget": ("widget", "clock", "weather", "telemetry", "monitor", "page"),
    "robot_expression": ("expression", "face", "emotion", "happy", "curious", "alert"),
    "script_environment_info": ("environment", "venv", "runtime", "python"),
    "script_list": ("scripts", "list scripts"),
    "script_run_async": ("async", "background", "job"),
    "script_job_status": ("job", "jobid", "status"),
    "workflow_list": ("workflow", "workflows"),
    "workflow_run": ("workflow",),
    "automation_list": ("automations", "list automation"),
    "automation_create": ("automation", "schedule", "cron", "gesture", "trigger"),
    "automation_run": ("automation", "run automation"),
    "plan_approve_2fa": ("2fa", "batch", "approve"),
    "learnings_record": ("learn", "learning", "remember", "pitfall"),
}

_APP_PROCESS_ALIASES: dict[str, tuple[str, ...]] = {
    "notepad": ("notepad",),
    "notes": ("notepad",),
    "text editor": ("notepad",),
    "editor": ("notepad",),
    "calc": ("calc", "calculator", "calculatorapp"),
    "calculator": ("calc", "calculator", "calculatorapp"),
    "chrome": ("chrome",),
    "google chrome": ("chrome",),
    "edge": ("msedge",),
    "msedge": ("msedge",),
    "microsoft edge": ("msedge",),
    "browser": ("chrome", "msedge", "firefox", "brave"),
    "code": ("code",),
    "vscode": ("code",),
    "vs code": ("code",),
    "wt": ("windowsterminal", "wt", "powershell", "pwsh", "cmd"),
    "terminal": ("windowsterminal", "wt", "powershell", "pwsh", "cmd", "openconsole"),
    "windows terminal": ("windowsterminal", "wt", "powershell", "pwsh"),
    "powershell": ("powershell", "pwsh", "windowsterminal"),
    "explorer": ("explorer",),
    "files": ("explorer",),
    "file explorer": ("explorer",),
    "file manager": ("explorer",),
    "settings": ("systemsettings",),
    "clock": ("time", "applicationframehost"),
    "camera": ("windowscamera", "applicationframehost"),
    "spotify": ("spotify",),
    "discord": ("discord",),
    "whatsapp": ("whatsapp",),
}


def _app_match_tokens(app_name: str, extra_app: str = "") -> tuple[str, ...]:
    tokens: list[str] = []
    for raw_val in (app_name, extra_app):
        val = (raw_val or "").strip().lower()
        if not val:
            continue
        clean = val.removesuffix(".exe")
        if clean and clean not in tokens:
            tokens.append(clean)
        for alias in _APP_PROCESS_ALIASES.get(val, ()):
            if alias not in tokens:
                tokens.append(alias)
        for alias in _APP_PROCESS_ALIASES.get(clean, ()):
            if alias not in tokens:
                tokens.append(alias)
    return tuple(tokens)


def _list_visible_windows_win32() -> list[str]:
    if sys.platform != "win32":
        return []
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        titles: list[str] = []
        wnd_enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _cb(hwnd: int, _lparam: int) -> bool:
            if user32.IsWindowVisible(hwnd):
                length = user32.GetWindowTextLengthW(hwnd)
                if length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    title = buf.value.strip()
                    if title:
                        titles.append(title)
            return True

        cb_ref = wnd_enum_proc(_cb)
        user32.EnumWindows(cb_ref, 0)
        return titles
    except Exception:
        return []


def _find_matching_processes(tokens: tuple[str, ...]) -> list[str]:
    if not tokens:
        return []
    matched: list[str] = []
    for pr in psutil.process_iter(["name"]):
        pname = str((pr.info or {}).get("name") or "")
        plow = pname.lower()
        if pname and any(tok in plow for tok in tokens):
            matched.append(pname)
    return matched


def _find_matching_windows(tokens: tuple[str, ...]) -> list[str]:
    if not tokens:
        return []
    matched: list[str] = []
    for title in _list_visible_windows_win32():
        tlow = title.lower()
        if any(tok in tlow for tok in tokens):
            matched.append(title)
    return matched


def select_tools_for_prompt(
    prompt: str,
    *,
    provider: str = "",
    compact_for_local: bool = False,
) -> list[dict[str, Any]]:
    """Expose full dynamic suit by default; compact core + prompt-matched subset for local Ollama models."""
    use_compact = compact_for_local or (provider or "").strip().lower() == "ollama"
    if not use_compact or len(UNIFIED_TOOL_DEFINITIONS) <= 16:
        return list(UNIFIED_TOOL_DEFINITIONS)

    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for tname in _CORE_LOCAL_TOOL_NAMES:
        tdef = _TOOL_DEF_MAP.get(tname)
        if tdef is not None and tname not in seen:
            selected.append(tdef)
            seen.add(tname)

    low = (prompt or "").lower()
    scored: list[tuple[int, str, dict[str, Any]]] = []
    for tdef in UNIFIED_TOOL_DEFINITIONS:
        tname = tdef["function"]["name"]
        if tname in seen:
            continue
        kws = _TOOL_PROMPT_KEYWORDS.get(tname, ())
        score = sum(2 if " " in kw and kw in low else 1 for kw in kws if kw in low)
        if tname.replace("_", " ") in low or tname in low:
            score += 3
        if score > 0:
            scored.append((score, tname, tdef))

    scored.sort(key=lambda item: (-item[0], item[1]))
    max_tools = 16
    for _score, tname, tdef in scored:
        if len(selected) >= max_tools:
            break
        selected.append(tdef)
        seen.add(tname)

    for fallback_name in ("desktop_app", "chrome_control", "system_stats"):
        if len(selected) >= max_tools:
            break
        tdef = _TOOL_DEF_MAP.get(fallback_name)
        if tdef is not None and fallback_name not in seen:
            selected.append(tdef)
            seen.add(fallback_name)

    return selected


def verify_tool_result(
    tool_name: str,
    args: dict[str, Any] | None,
    result: dict[str, Any],
) -> dict[str, Any]:
    """Post-execution verification gate: never claim completion unless verified on target state."""
    out = dict(result or {})
    if out.get("blocked"):
        out["ok"] = False
        out["verified"] = False
        return out
    if out.get("error"):
        out["ok"] = False
        out["verified"] = False
        return out

    name = (tool_name or "").strip()
    params = dict(args or {})

    if name == "file_write":
        fpath = _resolve_folder_alias(str(params.get("path") or out.get("path") or ""))
        expected_content = params.get("content")
        p = Path(fpath)
        if not p.is_file():
            out["ok"] = False
            out["verified"] = False
            out["error"] = f"Verification failed: '{p}' could not be verified on disk."
            return out
        disk_bytes = p.read_bytes()
        disk_sha = hashlib.sha256(disk_bytes).hexdigest()
        if expected_content is not None:
            exp_sha = hashlib.sha256(str(expected_content).encode("utf-8")).hexdigest()
            if disk_sha != exp_sha:
                out["ok"] = False
                out["verified"] = False
                out["error"] = f"Verification failed: disk SHA-256 ({disk_sha[:12]}) did not match written content ({exp_sha[:12]})."
                return out
        out["verified"] = True
        out["proof"] = {"path": str(p), "bytes": len(disk_bytes), "sha256": disk_sha[:16]}
        return out

    if name == "script_create":
        fpath = str(((out.get("script") or {}) if isinstance(out.get("script"), dict) else {}).get("filePath") or "")
        syntax_ok = bool(out.get("syntaxOk"))
        disk_ok = bool(fpath and Path(fpath).is_file())
        verified = bool(out.get("ok") and syntax_ok and disk_ok)
        out["ok"] = verified
        out["verified"] = verified
        if verified:
            out["proof"] = {"filePath": fpath, "syntaxOk": True, "sizeBytes": Path(fpath).stat().st_size}
        return out

    if name in ("script_run", "run_powershell"):
        rc = out.get("exitCode", out.get("returncode", 0 if out.get("ok") else 1))
        ok = bool(out.get("ok")) and int(rc) == 0
        out["ok"] = ok
        out["verified"] = ok
        out["proof"] = {"exitCode": int(rc), "stdoutBytes": len(str(out.get("stdout") or ""))}
        return out

    if name in ("automation_run", "workflow_run", "mobile_action", "script_run_async"):
        ok = bool(out.get("ok", out.get("success", False)))
        out["ok"] = ok
        out["verified"] = ok
        out.setdefault("proof", {"status": out.get("status", "ok" if ok else "failed"), "via": out.get("via", "direct")})
        return out

    if name == "automation_create":
        ok = bool(out.get("ok", False))
        out["verified"] = ok
        if ok:
            out.setdefault(
                "proof",
                {
                    "automationId": out.get("automationId"),
                    "stepsCount": out.get("stepsCount", 1),
                    "via": out.get("via", "desktop_harness"),
                },
            )
        return out

    if name == "desktop_app":
        act_d = str(params.get("action") or out.get("action") or "launch").strip().lower()
        q_d = str(params.get("app_name") or params.get("appName") or "").strip().lower()
        if not out.get("ok"):
            out["ok"] = False
            out["verified"] = False
            return out
        if out.get("detail") == "MOCK_SUCCESS":
            out["verified"] = True
            out["proof"] = {"action": act_d, "mock": True}
            return out

        tokens = _app_match_tokens(q_d, str(out.get("app") or ""))
        if act_d == "close":
            time.sleep(0.3)
            remaining = _find_matching_processes(tokens)
            if remaining:
                out["ok"] = False
                out["verified"] = False
                out["error"] = f"Verification failed: '{q_d}' is still running ({', '.join(remaining[:3])})."
                out["proof"] = {"action": "close", "remainingProcesses": remaining[:5]}
                return out
            out["verified"] = True
            out["proof"] = {"action": "close", "remainingProcesses": []}
            return out

        time.sleep(0.25)
        matched_procs = _find_matching_processes(tokens)
        matched_wins = _find_matching_windows(tokens)
        if act_d == "launch" and not matched_procs and not matched_wins:
            time.sleep(0.25)
            matched_procs = _find_matching_processes(tokens)
            matched_wins = _find_matching_windows(tokens)

        if not matched_procs and not matched_wins:
            out["ok"] = False
            out["verified"] = False
            out["error"] = f"Verification failed: '{q_d}' did not appear as a running process or window."
            out["proof"] = {"action": act_d, "matchedProcesses": [], "matchedWindows": []}
            return out

        out["verified"] = True
        out["proof"] = {
            "action": act_d,
            "matchedProcesses": matched_procs[:5],
            "matchedWindows": matched_wins[:5],
        }
        return out

    ok = bool(out.get("ok", False))
    if out.get("verified") is False:
        out["verified"] = False
    else:
        out["verified"] = ok
    if "proof" not in out:
        out["proof"] = {"proofType": "status_only", "verified": bool(out["verified"])}
    return out


def _build_automation_package(params: dict[str, Any]) -> tuple[Optional[dict[str, Any]], Optional[str]]:
    """Build a HostedAutomationPackage dict supporting both multi-step `steps` and single-step `toolName`."""
    auto_name = str(params.get("name") or "Custom Automation").strip() or "Custom Automation"
    trig_type = str(params.get("triggerType") or "ROBOT_TOUCH_GESTURE").strip()
    now_ms = int(datetime.datetime.now().timestamp() * 1000)
    slug = re.sub(r"[^a-z0-9]+", "_", auto_name.lower()).strip("_") or "custom"
    auto_id = f"auto_{slug}_{now_ms % 10000}"

    trigger_obj: dict[str, Any] = (
        {
            "type": "SCHEDULE_CRON",
            "cronExpression": str(params.get("cronExpression") or "0 9 * * *"),
            "humanReadableSchedule": str(params.get("cronExpression") or "Daily 9:00 AM"),
            "runOfflineOnRtc": True,
            "timezone": "UTC",
        }
        if trig_type == "SCHEDULE_CRON"
        else {
            "type": "ROBOT_TOUCH_GESTURE",
            "gesture": str(params.get("gesture") or "DOUBLE_TAP"),
            "widgetId": f"widget-{auto_id}",
            "label": "Tap Robot",
        }
    )

    built_steps: list[dict[str, Any]] = []
    raw_steps = params.get("steps")
    if isinstance(raw_steps, list) and len(raw_steps) > 0:
        for idx, raw_st in enumerate(raw_steps):
            if not isinstance(raw_st, dict):
                return None, f"Step {idx + 1} must be an object."
            st_tool = str(raw_st.get("toolName") or "").strip()
            if not st_tool:
                return None, f"Step {idx + 1} is missing toolName."
            st_type = str(raw_st.get("type") or "DESKTOP_TOOL").strip().upper()
            if st_type not in ("DESKTOP_TOOL", "MOBILE_TOOL"):
                st_type = "DESKTOP_TOOL"
            st_params = raw_st.get("parameters") if isinstance(raw_st.get("parameters"), dict) else {}
            st_title = str(raw_st.get("title") or f"Step {idx + 1}: {st_tool}").strip() or f"Step {idx + 1}"
            default_2fa = (
                st_tool in _MUTATING_ACTIONS
                or st_tool in ("script_run", "script_create", "script_delete")
                or (
                    st_type == "MOBILE_TOOL"
                    and st_tool in ("mobile_send_reply", "mobile_click_element", "mobile_input_text", "mobile_intent")
                )
            )
            st_2fa = bool(raw_st["requiresTouch2Fa"]) if "requiresTouch2Fa" in raw_st else default_2fa
            payload_obj: dict[str, Any] = {
                "type": st_type,
                "toolName": st_tool,
                "parameters": st_params,
                "outputVariableKey": str(raw_st.get("outputVariableKey") or f"step_{idx + 1}_result"),
            }
            step_obj: dict[str, Any] = {
                "stepId": str(raw_st.get("stepId") or f"step_{idx + 1}"),
                "title": st_title,
                "plainEnglishDescription": str(raw_st.get("plainEnglishDescription") or f"Runs {st_tool}"),
                "payload": payload_obj,
                "requiresTouch2Fa": st_2fa,
                "failPolicy": str(raw_st.get("failPolicy") or "ABORT"),
            }
            if raw_st.get("fallbackTool"):
                step_obj["fallbackTool"] = str(raw_st["fallbackTool"])
            if raw_st.get("maxRetries") is not None:
                step_obj["maxRetries"] = int(raw_st["maxRetries"])
            built_steps.append(step_obj)
    else:
        tool_name_target = str(params.get("toolName") or "").strip()
        tool_params_target = params.get("parameters") if isinstance(params.get("parameters"), dict) else {}
        if not tool_name_target:
            return None, "toolName or steps is required for automation_create."
        built_steps.append(
            {
                "stepId": "step_1",
                "title": auto_name,
                "plainEnglishDescription": f"Runs {tool_name_target}",
                "payload": {
                    "type": "DESKTOP_TOOL",
                    "toolName": tool_name_target,
                    "parameters": tool_params_target,
                    "outputVariableKey": "result",
                },
                "requiresTouch2Fa": tool_name_target in _MUTATING_ACTIONS or tool_name_target == "script_run",
                "failPolicy": "ABORT",
            }
        )

    tool_summary = ", ".join(s["payload"]["toolName"] for s in built_steps)
    first_tool = built_steps[0]["payload"]["toolName"]
    subtitle = f"{len(built_steps)} steps" if len(built_steps) > 1 else first_tool
    pkg: dict[str, Any] = {
        "id": auto_id,
        "name": auto_name,
        "description": f"Execute {tool_summary}",
        "plainEnglishSummary": f"Run {tool_summary}",
        "enabled": True,
        "triggers": [trigger_obj],
        "steps": built_steps,
        "robotCardPreview": {
            "headerBadge": "AUTO",
            "title": (auto_name[:18] or "Automation"),
            "subtitle": (subtitle[:22] or "Ready"),
            "accentColorRgb565": 2016,
            "emotion": "FOCUSED",
            "iconId": 1,
        },
        "createdAt": now_ms,
        "updatedAt": now_ms,
        "version": "1.0.0",
    }
    return pkg, None


def execute_unified_tool(tool_name: str, args: dict[str, Any] | None, ctx: ToolBridgeContext) -> dict[str, Any]:
    """Execute any tool under ConsentGate 2FA + mandatory post-execution verification."""
    raw = _execute_unified_tool_inner(tool_name, args, ctx)
    return verify_tool_result(tool_name, args, raw)


def _execute_unified_tool_inner(tool_name: str, args: dict[str, Any] | None, ctx: ToolBridgeContext) -> dict[str, Any]:
    if ctx.cancel_event is not None and ctx.cancel_event.is_set():
        return {"ok": False, "cancelled": True, "error": "CANCELLED: Task aborted by user barge-in."}

    name = (tool_name or "").strip()
    params = dict(args or {})

    if name == "capabilities_status":
        return build_capability_manifest(ctx)

    if name == "ask_user":
        q = str(params.get("question") or "Could you clarify the details needed to proceed?").strip()
        return {"ok": True, "needsInput": True, "question": q}

    if name == "task_plan":
        return {"ok": True, **params}

    if name == "find_largest_files":
        raw_roots = params.get("roots")
        roots_list = raw_roots if isinstance(raw_roots, list) else ([str(raw_roots)] if raw_roots else None)
        return find_largest_files(
            roots=roots_list,
            top_n=int(params.get("top_n") or 5),
            timeout_sec=float(params.get("timeout_sec") or 10.0),
        )

    # 1. Chrome CDP + Search (existing agentic-mode/brain/desktop_tools.py)
    if name == "chrome_control":
        act = str(params.get("action") or "open_url").strip().lower()
        tgt = str(params.get("target") or "").strip()
        if act == "search_google":
            return _search_web_action(tgt, "google")
        if act == "search_youtube":
            return _search_web_action(tgt, "youtube")
        if act == "open_url" and ctx.allow_native_fallback:
            resolved = resolve_quick_url(tgt)
            if resolved:
                ok, via = open_url_in_browser(resolved[1])
                return {"ok": ok, "action": "open_url", "url": resolved[1], "via": via}
        raw = chrome_control(act, tgt)
        try:
            return json.loads(raw)
        except Exception:
            return {"ok": False, "raw": raw}

    # 2. Desktop App Launch / Focus / Close (Desktop Harness -> Windows desktop_tools fallback)
    if name == "desktop_app":
        act = str(params.get("action") or "launch").strip().lower()
        app_name = str(params.get("app_name") or params.get("appName") or "").strip()
        if act == "close":
            blocked = authorize_tool_with_consent(ctx, "os_app_close", {"appName": app_name}, f"Close {app_name}")
            if blocked:
                return blocked
        return _call_harness_or_fallback(
            ctx,
            "os_app_control",
            {"action": act, "appName": app_name},
            fallback=lambda: json.loads(desktop_app(act, app_name)) if act in ("launch", "focus") else {"ok": False, "error": "Close requires desktop-harness running"},
        )

    # 3. Media & Volume Control
    if name == "os_media_control":
        act = str(params.get("action") or "play_pause").strip().lower()
        if act == "now_playing":
            title = (ctx.media_state.get("title") or "").strip()
            artist = (ctx.media_state.get("artist") or "").strip()
            return {"ok": True, "playing": bool(ctx.media_state.get("playing")), "title": title, "artist": artist}
        if act == "set_volume":
            pct = int(params.get("levelPct") or params.get("level") or 50)
            return _call_harness_or_fallback(
                ctx,
                "os_set_volume",
                {"levelPct": pct},
                fallback=lambda: _native_set_volume(pct),
            )
        if act in ("volume_up", "volume_down", "unmute"):
            ok, detail = media_volume_control(act)
            return {"ok": ok, "action": act, "detail": detail}
        harness_act = {
            "play_pause": "PLAY_PAUSE",
            "next": "NEXT",
            "prev": "PREV",
            "previous": "PREV",
            "mute": "MUTE",
        }.get(act, "PLAY_PAUSE")
        return _call_harness_or_fallback(
            ctx,
            "os_media_control",
            {"action": harness_act},
            fallback=lambda: dict(zip(("ok", "detail"), media_volume_control(act))),
        )

    # 4. Display Brightness
    if name == "os_set_brightness":
        pct = int(params.get("levelPct") or params.get("brightness") or 70)
        return _call_harness_or_fallback(
            ctx,
            "os_set_brightness",
            {"levelPct": pct},
            fallback=lambda: _native_set_brightness(pct),
        )

    # 5. Clipboard
    if name == "os_clipboard":
        act = str(params.get("action") or "read").strip().lower()
        if act == "write":
            txt = str(params.get("text") or "")
            w_res = _call_harness_or_fallback(
                ctx,
                "os_clipboard_write",
                {"text": txt},
                fallback=lambda: _native_write_clipboard(txt),
            )
            if not w_res.get("ok"):
                return w_res
            r_res = _call_harness_or_fallback(ctx, "os_clipboard_read", {}, fallback=_native_read_clipboard)
            observed = str(r_res.get("content") or r_res.get("clipboardText") or "")
            matched = observed.strip() == txt.strip()
            return {
                **w_res,
                "ok": matched,
                "proof": {"readBackMatched": matched, "observedLength": len(observed)},
                **({} if matched else {"error": "Clipboard write failed read-back proof verification."}),
            }
        return _call_harness_or_fallback(ctx, "os_clipboard_read", {}, fallback=_native_read_clipboard)

    # 6. System Stats & Processes
    if name == "system_stats":
        include_procs = bool(params.get("include_processes", False))
        cpu = int(round(psutil.cpu_percent(interval=0.1)))
        ram = int(round(psutil.virtual_memory().percent))
        bat = psutil.sensors_battery()
        disk = shutil.disk_usage(str(REPO_ROOT.drive or Path.home().drive or Path.home()))
        out: dict[str, Any] = {
            "ok": True,
            "cpuPercent": cpu,
            "ramPercent": ram,
            "batteryPercent": int(round(bat.percent)) if bat else None,
            "charging": bool(bat.power_plugged) if bat else None,
            "diskFreeGb": round(disk.free / (1024**3), 1),
        }
        if include_procs:
            res = _call_harness_or_fallback(ctx, "sys_inspect_processes", {"topN": 6})
            if res.get("ok"):
                out["topProcesses"] = res.get("processes", [])[:6]
        return out

    # 7. Notifications
    if name == "read_notifications":
        return {"ok": True, "count": len(ctx.recent_notifications), "notifications": list(ctx.recent_notifications[-5:])}

    # 8. File Operations (reads = Tier 1, writes/organize = Tier 3 Touch 2FA!)
    if name == "file_list_dir":
        directory = _resolve_folder_alias(str(params.get("directory") or "Downloads"))
        max_items = int(params.get("maxItems") or 20)
        return _call_harness_or_fallback(
            ctx,
            "file_list_dir",
            {"directory": directory, "maxItems": max_items},
            fallback=lambda: _native_list_dir(directory, max_items),
        )

    if name == "file_read":
        fpath = _resolve_folder_alias(str(params.get("path") or ""))
        max_lines = int(params.get("maxLines") or 200)
        blocked = authorize_tool_with_consent(ctx, "read_file", {"path": fpath}, f"Read {fpath}")
        if blocked:
            return blocked

        def _read_native() -> dict[str, Any]:
            p = Path(fpath)
            if not p.is_file():
                return {"ok": False, "error": f"File not found: {p}"}
            lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
            return {"ok": True, "path": str(p), "totalLines": len(lines), "content": "\n".join(lines[:max_lines])}

        return _call_harness_or_fallback(ctx, "file_read", {"path": fpath, "maxLines": max_lines}, fallback=_read_native)

    if name == "file_write":
        fpath = _resolve_folder_alias(str(params.get("path") or ""))
        content = str(params.get("content") or "")
        blocked = authorize_tool_with_consent(ctx, "write_file", {"path": fpath, "content": content}, f"Write {Path(fpath).name}")
        if blocked:
            return blocked

        snap = get_rollback_mgr(ctx).snapshot_files([fpath], f"file_write:{Path(fpath).name}")
        if snap.get("undoId"):
            get_learnings_store(ctx).record_artifact("last_undo_id", str(snap["undoId"]))
        get_learnings_store(ctx).record_artifact("last_file", fpath)

        def _write_native() -> dict[str, Any]:
            p = Path(fpath)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content, encoding="utf-8", newline="\n")
            return {"ok": True, "path": str(p), "bytesWritten": len(content.encode("utf-8")), "undoId": snap.get("undoId")}

        res_w = _call_harness_or_fallback(ctx, "file_write", {"path": fpath, "content": content}, fallback=_write_native)
        if isinstance(res_w, dict) and snap.get("undoId"):
            res_w.setdefault("undoId", snap.get("undoId"))
        return res_w

    if name == "os_organize_downloads":
        target_dir = _resolve_folder_alias(str(params.get("targetDir") or "Downloads"))
        blocked = authorize_tool_with_consent(ctx, "os_organize_downloads", {"targetDir": target_dir}, "Organize Downloads Folder")
        if blocked:
            return blocked
        return _call_harness_or_fallback(
            ctx,
            "os_organize_downloads",
            {"targetDir": target_dir},
            fallback=lambda: _native_organize_downloads(target_dir),
        )

    # 9. Tier-3 Workstation Security / Shell / Virtual Desktop / Git / Processes
    if name == "os_lock_workstation":
        blocked = authorize_tool_with_consent(ctx, "os_lock_workstation", {"action": "Lock Windows Workstation"}, "Lock Windows PC")
        if blocked:
            return blocked
        return _call_harness_or_fallback(
            ctx,
            "os_lock_workstation",
            {},
            fallback=_native_lock_workstation,
        )

    if name == "os_dnd_toggle":
        enabled = bool(params.get("enabled", True))
        return _call_harness_or_fallback(ctx, "os_dnd_toggle", {"enabled": enabled})

    if name == "os_virtual_desktop":
        direction = "LEFT" if str(params.get("direction") or "RIGHT").upper() == "LEFT" else "RIGHT"
        return _call_harness_or_fallback(ctx, "os_virtual_desktop", {"direction": direction})

    if name == "dev_git_status":
        repo = _resolve_folder_alias(str(params.get("repoPath") or REPO_ROOT))
        return _call_harness_or_fallback(ctx, "dev_git_status", {"repoPath": repo})

    if name == "run_powershell":
        cmd = str(params.get("command") or "").strip()
        if not cmd:
            return {"ok": False, "error": "Empty PowerShell command."}
        blocked = authorize_tool_with_consent(ctx, "terminal", {"command": cmd}, f"PowerShell: {cmd[:48]}")
        if blocked:
            return blocked
        try:
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmd],
                capture_output=True,
                text=True,
                timeout=12.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return {
                "ok": res.returncode == 0,
                "returncode": res.returncode,
                "stdout": res.stdout.strip()[:1200],
                "stderr": res.stderr.strip()[:400],
            }
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    if name in ("file_delete", "sys_kill_process", "dev_git_commit", "file_batch_rename", "partner_execute"):
        blocked = authorize_tool_with_consent(ctx, name, params, name)
        if blocked:
            return blocked
        if name == "partner_execute":
            ok, resp = _harness_http_json(
                ctx.harness_http_url,
                "/api/partner/execute",
                method="POST",
                body={"command": str(params.get("command") or "")},
                headers=_harness_auth_headers(ctx),
                timeout=20.0,
            )
            return resp if isinstance(resp, dict) else {"ok": ok, "result": resp}
        return _call_harness_or_fallback(ctx, name, params)

    # 10. ESP32 Hardware Robot Actions
    if name == "robot_timer":
        action = str(params.get("action") or "start").strip().lower()
        minutes = int(params.get("minutes") or 25)
        return _dispatch_esp32_rpc_sync(
            ctx,
            "start_timer",
            {"action": action, "minutes": minutes, "navigate": True},
        )

    if name == "robot_note":
        action = str(params.get("action") or "add").strip().lower()
        title = str(params.get("title") or "Voice Note").strip()
        body = str(params.get("body") or title).strip()
        return _dispatch_esp32_rpc_sync(
            ctx,
            "save_note",
            {"action": action, "title": title, "body": body, "navigate": True},
        )

    if name == "robot_habit":
        action = str(params.get("action") or "complete").strip().lower()
        title = str(params.get("title") or "").strip()
        return _dispatch_esp32_rpc_sync(
            ctx,
            "habit_manage",
            {"action": action, "title": title, "navigate": True},
        )

    if name == "robot_widget":
        page_id = str(params.get("pageId") or "home").strip().lower()
        return _dispatch_esp32_rpc_sync(ctx, "navigate_widget", {"pageId": page_id})

    if name == "robot_expression":
        emotion = str(params.get("emotion") or "HAPPY").strip().upper()
        return _dispatch_esp32_rpc_sync(ctx, "set_expression", {"emotion": emotion})

    # 11. Managed Script Studio & Environment Execution
    if name == "script_environment_info":
        ok, resp = _harness_http_json(ctx.harness_http_url, "/api/scripts", method="GET", headers=_harness_auth_headers(ctx), timeout=3.0)
        if ok and isinstance(resp, dict) and resp.get("ok"):
            return {"ok": True, "via": "desktop_harness", "environment": resp.get("environment")}
        return {
            "ok": True,
            "via": "native_fallback",
            "environment": {
                "scriptsDir": ctx.scripts_dir,
                "pythonExecutable": sys.executable,
                "pythonAvailable": True,
                "powershellAvailable": sys.platform == "win32",
            },
        }

    if name == "script_list":
        ok, resp = _harness_http_json(ctx.harness_http_url, "/api/scripts", method="GET", headers=_harness_auth_headers(ctx), timeout=4.0)
        if ok and isinstance(resp, dict) and resp.get("ok"):
            scripts = resp.get("scripts") or []
            return {"ok": True, "via": "desktop_harness", "count": len(scripts), "scripts": scripts}
        scripts = _native_list_scripts(ctx.scripts_dir)
        return {"ok": True, "via": "native_fallback", "count": len(scripts), "scripts": scripts}

    if name == "script_read":
        s_name = str(params.get("name") or "").strip()
        if not s_name:
            return {"ok": False, "error": "Script name is required."}
        return _call_harness_or_fallback(
            ctx,
            "script_read",
            {"name": s_name},
            fallback=lambda: {
                "ok": (Path(ctx.scripts_dir) / f"{s_name}.meta.json").is_file(),
                "error": f"Script '{s_name}' not found."
                if not (Path(ctx.scripts_dir) / f"{s_name}.meta.json").is_file()
                else None,
            },
        )

    if name == "script_create":
        s_name = str(params.get("name") or "").strip()
        lang = str(params.get("language") or "python").strip().lower()
        code = str(params.get("code") or "")
        desc = str(params.get("description") or "").strip()
        if not s_name or "/" in s_name or "\\" in s_name or ".." in s_name:
            return {"ok": False, "verified": False, "error": "Invalid script name."}
        blocked = authorize_tool_with_consent(
            ctx,
            "script_create",
            {"name": s_name, "language": lang},
            f"Create script {s_name}",
        )
        if blocked:
            return blocked
        if s_name:
            get_learnings_store(ctx).record_artifact("last_script", s_name)
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/scripts/create",
            method="POST",
            body={"name": s_name, "language": lang, "code": code, "description": desc},
            headers=_harness_auth_headers(ctx),
            timeout=15.0,
        )
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        if isinstance(resp, dict) and not resp.get("unavailable"):
            return {"ok": False, "via": "desktop_harness", **resp}
        return _native_validate_and_save_script(ctx.scripts_dir, s_name, lang, code, desc)

    if name == "script_run":
        s_name = str(params.get("name") or "").strip()
        s_args = [str(a) for a in (params.get("args") or [])]
        blocked = authorize_tool_with_consent(
            ctx,
            "execute_shell_workflow",
            {"script": s_name, "args": s_args},
            f"Run script {s_name}",
        )
        if blocked:
            return blocked
        if s_name:
            get_learnings_store(ctx).record_artifact("last_script", s_name)
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/scripts/run",
            method="POST",
            body={"name": s_name, "args": s_args, "timeoutMs": 120000},
            headers=_harness_auth_headers(ctx),
            timeout=125.0,
        )
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        if isinstance(resp, dict) and not resp.get("unavailable"):
            return {"ok": False, "via": "desktop_harness", **resp}
        return _native_run_script(ctx.scripts_dir, s_name, s_args)

    if name == "script_run_async":
        s_name = str(params.get("name") or "").strip()
        s_args = [str(a) for a in (params.get("args") or [])]
        blocked = authorize_tool_with_consent(
            ctx,
            "execute_shell_workflow",
            {"script": s_name, "args": s_args},
            f"Start async script {s_name}",
        )
        if blocked:
            return blocked
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/scripts/run-async",
            method="POST",
            body={"name": s_name, "args": s_args},
            headers=_harness_auth_headers(ctx),
            timeout=10.0,
        )
        if ok and isinstance(resp, dict):
            if resp.get("jobId"):
                get_learnings_store(ctx).record_artifact("last_job_id", str(resp["jobId"]))
            return {"via": "desktop_harness", **resp}
        if isinstance(resp, dict) and not resp.get("unavailable"):
            return {"ok": False, "via": "desktop_harness", **resp}
        out_job = _native_start_async_script(ctx.scripts_dir, s_name, s_args)
        if out_job.get("jobId"):
            get_learnings_store(ctx).record_artifact("last_job_id", str(out_job["jobId"]))
        return out_job

    if name == "script_job_status":
        jid = str(params.get("jobId") or "").strip()
        try:
            wait_s = min(25.0, max(0.0, float(params.get("waitSeconds") or 0.0)))
        except Exception:
            wait_s = 0.0
        deadline = time.monotonic() + wait_s
        while True:
            q = f"?jobId={urllib.parse.quote(jid)}" if jid else ""
            ok, resp = _harness_http_json(ctx.harness_http_url, f"/api/scripts/jobs{q}", method="GET", headers=_harness_auth_headers(ctx), timeout=5.0)
            res = {"via": "desktop_harness", **resp} if (ok and isinstance(resp, dict)) else _native_get_job_status(jid)
            if not jid or wait_s <= 0.0:
                return res
            job_obj = res.get("job") if isinstance(res.get("job"), dict) else res
            status_val = str(job_obj.get("status") or "").lower()
            if status_val not in ("running", "queued", "pending") or time.monotonic() >= deadline:
                return res
            time.sleep(min(0.4, max(0.05, deadline - time.monotonic())))

    if name == "plan_approve_2fa":
        plan_id = str(params.get("planId") or ctx.active_plan_id or "").strip()
        if not plan_id:
            plan_id = f"plan_{int(time.time() * 1000)}"
        title = str(params.get("title") or "Multi-step Plan").strip()
        allowed = [str(t).strip() for t in (params.get("allowedTools") or []) if str(t).strip()]
        gate = ctx.consent_gate
        if gate is None or not hasattr(gate, "approve_plan_scope_sync"):
            return {"ok": False, "blocked": True, "error": "ConsentGate does not support plan-scoped 2FA."}
        res_scope = gate.approve_plan_scope_sync(plan_id, title, allowed)
        if res_scope.approved:
            ctx.active_plan_id = plan_id
            return {"ok": True, "verified": True, "planId": plan_id, "approvedTools": allowed}
        return {"ok": False, "blocked": True, "error": res_scope.reason or "Plan Touch 2FA denied."}

    if name == "web_fetch":
        url_str = str(params.get("url") or "").strip()
        if url_str:
            get_learnings_store(ctx).record_artifact("last_url", url_str)
        return win_web_fetch(
            url_str,
            method=str(params.get("method") or "GET"),
            max_chars=int(params.get("maxChars") or 4000),
        )

    if name == "win_ui":
        act = str(params.get("action") or "inspect").strip().lower()
        if act in ("click", "set_text", "send_keys"):
            blocked = authorize_tool_with_consent(ctx, "desktop_app", params, f"Windows UI {act}")
            if blocked:
                return blocked
        return win_ui_action(
            act,
            window_title=str(params.get("windowTitle") or ""),
            target=str(params.get("target") or ""),
            text=str(params.get("text") or ""),
            keys=str(params.get("keys") or ""),
        )

    if name == "browser_action":
        b_act = str(params.get("action") or "fetch_page_text").strip().lower()
        url_str = str(params.get("url") or "").strip()
        if b_act == "fetch_page_text":
            return _call_harness_or_fallback(
                ctx,
                "browser_fetch_page_text",
                {"url": url_str},
                fallback=lambda: win_web_fetch(url_str),
            )
        if b_act == "screenshot":
            return _call_harness_or_fallback(
                ctx,
                "browser_take_screenshot",
                {"url": url_str, **({"outputPath": params["outputPath"]} if params.get("outputPath") else {})},
            )
        if b_act == "fill_form":
            blocked = authorize_tool_with_consent(ctx, "chrome_control", params, "Fill web form")
            if blocked:
                return blocked
            return _call_harness_or_fallback(
                ctx,
                "browser_fill_form",
                {
                    "url": url_str,
                    "selector": str(params.get("selector") or ""),
                    "value": str(params.get("value") or ""),
                },
            )
        return {"ok": False, "error": f"Unknown browser_action '{b_act}'."}

    if name == "mobile_action":
        m_method = str(params.get("method") or "").strip()
        m_params = params.get("params") if isinstance(params.get("params"), dict) else {}
        if not m_method:
            return {"ok": False, "error": "method is required for mobile_action."}
        if m_method in ("mobile_send_reply", "mobile_click_element", "mobile_input_text", "mobile_intent"):
            # Fail fast in <50ms before emitting a 15s Touch 2FA prompt if Desktop Harness reports no phone linked.
            try:
                cap_now = build_capability_manifest(ctx)
                if cap_now.get("desktopHarnessOnline") and not cap_now.get("mobileCompanionConnected"):
                    return {
                        "ok": False,
                        "verified": False,
                        "error": "Mobile Companion is not connected via Desktop Harness. Pivot to the desktop app/UI instead.",
                    }
            except Exception:
                pass
            blocked = authorize_tool_with_consent(
                ctx,
                "execute_shell_workflow",
                {"mobileMethod": m_method, **m_params},
                f"Phone action {m_method}",
            )
            if blocked:
                return blocked
        timeout_ms = int(m_params.get("timeoutMs") or (65000 if m_method == "mobile_execute_goal" else 10000))
        http_timeout = max(12.0, min(120.0, (timeout_ms / 1000.0) + 3.0))
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/mobile/rpc",
            method="POST",
            body={"method": m_method, "params": m_params, "timeoutMs": timeout_ms},
            headers=_harness_auth_headers(ctx),
            timeout=http_timeout,
        )
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness_mobile_relay", **resp}
        return {
            "ok": False,
            "verified": False,
            "error": str((resp or {}).get("error") or "Mobile Companion is not connected via Desktop Harness."),
        }

    if name == "undo_action":
        return get_rollback_mgr(ctx).undo(str(params.get("undoId") or "").strip() or None)

    if name == "learnings_record":
        cat = str(params.get("category") or "pattern").strip().lower()
        summary = str(params.get("summary") or "").strip()
        store = get_learnings_store(ctx)
        if cat == "pitfall":
            store.record_pitfall("agent", summary, str(params.get("workaround") or ""))
        else:
            tools_list = [str(t) for t in (params.get("tools") or [])]
            store.record_success_pattern(summary, tools_list or ["task_plan"], str(params.get("workaround") or summary))
        return {"ok": True, "verified": True, "recorded": cat}

    if name == "script_delete":
        s_name = str(params.get("name") or "").strip()
        blocked = authorize_tool_with_consent(ctx, "file_delete", {"targetPath": s_name}, f"Delete script {s_name}")
        if blocked:
            return blocked
        return _call_harness_or_fallback(ctx, "script_delete", {"name": s_name})

    # 12. Hosted Workflows & Cross-Device Automations
    if name == "workflow_list":
        ok, resp = _harness_http_json(ctx.harness_http_url, "/api/workflows", method="GET", headers=_harness_auth_headers(ctx), timeout=5.0)
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        return {"ok": False, "error": "Desktop Harness offline; workflow list unavailable."}

    if name == "workflow_run":
        wf_id = str(params.get("workflowId") or "").strip()
        if not wf_id:
            return {"ok": False, "error": "workflowId is required."}
        blocked = authorize_tool_with_consent(
            ctx,
            "execute_shell_workflow",
            {"workflowId": wf_id},
            f"Run workflow {wf_id}",
        )
        if blocked:
            return blocked
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/workflows/run",
            method="POST",
            body={"workflowId": wf_id},
            headers=_harness_auth_headers(ctx),
            timeout=25.0,
        )
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        return {"ok": False, "error": str((resp or {}).get("error") or "Workflow execution failed.")}

    if name == "automation_list":
        ok, resp = _harness_http_json(ctx.harness_http_url, "/api/automations", method="GET", headers=_harness_auth_headers(ctx), timeout=5.0)
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        return {"ok": False, "error": "Desktop Harness offline; automation list unavailable."}

    if name == "automation_create":
        pkg, err = _build_automation_package(params)
        if err or pkg is None:
            return {"ok": False, "error": err or "Invalid automation_create parameters."}

        auto_id = str(pkg["id"])
        auto_name = str(pkg["name"])
        trig_type = str(params.get("triggerType") or "ROBOT_TOUCH_GESTURE").strip()
        steps_list = list(pkg.get("steps") or [])
        first_tool = str(((steps_list[0].get("payload") or {}) if steps_list else {}).get("toolName") or "")

        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/automations/host",
            method="POST",
            body={"package": pkg},
            headers=_harness_auth_headers(ctx),
            timeout=10.0,
        )
        # Also sync over direct ESP32 RPC if pc_bridge holds the active ESP32 socket
        esp_ok = False
        if ctx.esp32_rpc is not None:
            esp_res = _dispatch_esp32_rpc_sync(
                ctx,
                "automation_register",
                {
                    "id": auto_id,
                    "name": auto_name,
                    "triggerType": 1 if trig_type == "SCHEDULE_CRON" else 0,
                    "touchGesture": 2 if str(params.get("gesture") or "") == "DOUBLE_TAP" else 1,
                    "headerBadge": "AUTO",
                    "cardTitle": auto_name[:18],
                    "cardSubtitle": (f"{len(steps_list)} steps" if len(steps_list) > 1 else first_tool)[:22],
                    "emotion": "FOCUSED",
                },
            )
            esp_ok = bool(esp_res.get("ok"))
        if ok and isinstance(resp, dict) and resp.get("ok"):
            return {
                "ok": True,
                "via": "desktop_harness",
                "automationId": auto_id,
                "stepsCount": len(steps_list),
                "esp32Synced": esp_ok,
                "package": pkg,
            }
        return {"ok": False, "error": str((resp or {}).get("error") or "Failed hosting automation on Desktop Harness.")}

    if name == "automation_run":
        auto_id = str(params.get("automationId") or "").strip()
        if not auto_id:
            return {"ok": False, "error": "automationId is required."}
        blocked = authorize_tool_with_consent(
            ctx,
            "execute_shell_workflow",
            {"automationId": auto_id},
            f"Run automation {auto_id}",
        )
        if blocked:
            return blocked
        loopback_tok = (os.getenv("PETBOT_LOOPBACK_TOKEN") or "").strip()
        if not loopback_tok:
            tok_path = Path.home() / ".petbot" / "loopback-token"
            if tok_path.is_file():
                try:
                    loopback_tok = tok_path.read_text(encoding="utf-8").strip()
                except OSError:
                    loopback_tok = ""
        req_headers = {"Authorization": f"Bearer {loopback_tok}"} if loopback_tok else None
        req_body: dict[str, Any] = {"automationId": auto_id}
        if loopback_tok:
            req_body["preApproved2Fa"] = True
        ok, resp = _harness_http_json(
            ctx.harness_http_url,
            "/api/automations/run",
            method="POST",
            body=req_body,
            headers=req_headers,
            timeout=35.0,
        )
        if ok and isinstance(resp, dict):
            return {"via": "desktop_harness", **resp}
        return {"ok": False, "error": str((resp or {}).get("error") or "Automation execution failed.")}

    # Fallback: try passing straight through to `@petbot/desktop-harness` ToolBus
    blocked = authorize_tool_with_consent(ctx, name, params, name)
    if blocked:
        return blocked
    return _call_harness_or_fallback(ctx, name, params)
