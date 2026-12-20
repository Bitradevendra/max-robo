"""Compact Chrome & Ubuntu Desktop Assistant Tools + Zero-Token Fast-Path Helpers.

Token-efficient toolset exposed to Hermes dynamically:
  - chrome_control(action, target): open_url, new_tab, list_tabs, switch_tab, close_tab,
    launch_chrome_debug via Chrome DevTools Protocol (127.0.0.1:9222) or xdg-open/chrome.
  - desktop_app(action, app_name): launch or focus common Ubuntu desktop applications.

Also provides `try_desktop_fast_path(prompt)` so simple launches (`open chrome`,
`open youtube`, `open terminal`, `open files`, etc.) and Ubuntu media/volume commands
(`volume up/down`, `mute`, `pause/play`, `next track`) run directly in Python with 0 API tokens.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

CHROME_CDP_BASE = "http://127.0.0.1:9222"

QUICK_URLS: dict[str, tuple[str, str]] = {
    "youtube": ("YouTube", "https://www.youtube.com"),
    "yt": ("YouTube", "https://www.youtube.com"),
    "gmail": ("Gmail", "https://mail.google.com"),
    "mail": ("Gmail", "https://mail.google.com"),
    "email": ("Gmail", "https://mail.google.com"),
    "github": ("GitHub", "https://github.com"),
    "google": ("Google", "https://www.google.com"),
    "chatgpt": ("ChatGPT", "https://chatgpt.com"),
    "gemini": ("Gemini", "https://gemini.google.com"),
    "claude": ("Claude", "https://claude.ai"),
    "perplexity": ("Perplexity", "https://www.perplexity.ai"),
    "grok": ("Grok", "https://grok.com"),
    "reddit": ("Reddit", "https://www.reddit.com"),
    "whatsapp": ("WhatsApp Web", "https://web.whatsapp.com"),
    "spotify": ("Spotify Web", "https://open.spotify.com"),
    "linkedin": ("LinkedIn", "https://www.linkedin.com"),
    "instagram": ("Instagram", "https://www.instagram.com"),
    "notion": ("Notion", "https://www.notion.so"),
    "figma": ("Figma", "https://www.figma.com"),
    "x": ("X", "https://x.com"),
    "twitter": ("X", "https://x.com"),
    "localhost": ("localhost", "http://127.0.0.1:8080"),
}

APP_BINARIES: dict[str, tuple[str, list[str]]] = {
    "chrome": ("Google Chrome", ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"]),
    "google chrome": ("Google Chrome", ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"]),
    "google-chrome": ("Google Chrome", ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"]),
    "chromium": ("Chromium", ["chromium-browser", "chromium"]),
    "browser": ("Browser", ["google-chrome", "chromium-browser", "firefox", "xdg-open"]),
    "firefox": ("Firefox", ["firefox"]),
    "terminal": ("Terminal", ["gnome-terminal", "x-terminal-emulator", "konsole", "xfce4-terminal", "xterm"]),
    "files": ("Files", ["nautilus", "thunar", "dolphin", "nemo", "pcmanfm", "xdg-open"]),
    "file manager": ("Files", ["nautilus", "thunar", "dolphin", "nemo", "pcmanfm"]),
    "nautilus": ("Files", ["nautilus"]),
    "vscode": ("VS Code", ["code"]),
    "vs code": ("VS Code", ["code"]),
    "code": ("VS Code", ["code"]),
    "calculator": ("Calculator", ["gnome-calculator", "kcalc", "galculator", "xcalc"]),
    "calc": ("Calculator", ["gnome-calculator", "kcalc", "galculator"]),
    "settings": ("Settings", ["gnome-control-center"]),
    "text editor": ("Text Editor", ["gnome-text-editor", "gedit", "mousepad", "kate"]),
    "editor": ("Text Editor", ["gnome-text-editor", "gedit", "mousepad"]),
    "gedit": ("Text Editor", ["gedit", "gnome-text-editor"]),
    "vlc": ("VLC", ["vlc"]),
    "spotify": ("Spotify", ["spotify"]),
}

WINDOWS_APP_BINARIES: dict[str, tuple[str, list[str]]] = {
    "chrome": (
        "Google Chrome",
        [
            "chrome",
            # Also honor a PATH shim before falling back to fixed install paths.
            "google-chrome",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ],
    ),
    "google chrome": (
        "Google Chrome",
        [
            "chrome",
            "google-chrome",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ],
    ),
    "edge": (
        "Microsoft Edge",
        [
            "msedge",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ],
    ),
    "browser": ("Default Browser", ["chrome", "msedge"]),
    "terminal": ("Windows Terminal", ["wt.exe", "powershell.exe"]),
    "powershell": ("PowerShell", ["powershell.exe"]),
    "files": ("File Explorer", ["explorer.exe"]),
    "file manager": ("File Explorer", ["explorer.exe"]),
    "explorer": ("File Explorer", ["explorer.exe"]),
    "vscode": ("VS Code", ["code.cmd", "code"]),
    "vs code": ("VS Code", ["code.cmd", "code"]),
    "code": ("VS Code", ["code.cmd", "code"]),
    "calculator": ("Calculator", ["calc.exe"]),
    "calc": ("Calculator", ["calc.exe"]),
    "notepad": ("Notepad", ["notepad.exe"]),
    "text editor": ("Notepad", ["notepad.exe"]),
    "editor": ("Notepad", ["notepad.exe"]),
    "settings": ("Settings", ["ms-settings:"]),
    "clock": ("Clock", ["ms-clock:"]),
    "camera": ("Camera", ["microsoft.windows.camera:"]),
    "spotify": ("Spotify", ["spotify.exe"]),
    "discord": ("Discord", ["Discord.exe", "discord"]),
    "task manager": ("Task Manager", ["taskmgr.exe"]),
    "taskmgr": ("Task Manager", ["taskmgr.exe"]),
    "paint": ("Paint", ["mspaint.exe"]),
    "mspaint": ("Paint", ["mspaint.exe"]),
    "ms paint": ("Paint", ["mspaint.exe"]),
    "painting": ("Paint", ["mspaint.exe"]),
    "paint app": ("Paint", ["mspaint.exe"]),
    "cmd": ("Command Prompt", ["cmd.exe"]),
    "command prompt": ("Command Prompt", ["cmd.exe"]),
    "snipping tool": ("Snipping Tool", ["SnippingTool.exe"]),
    "snip": ("Snipping Tool", ["SnippingTool.exe"]),
    "photos": ("Photos", ["ms-photos:"]),
    "store": ("Microsoft Store", ["ms-windows-store:"]),
    "microsoft store": ("Microsoft Store", ["ms-windows-store:"]),
    "word": ("Microsoft Word", ["winword.exe"]),
    "excel": ("Microsoft Excel", ["excel.exe"]),
    "powerpoint": ("Microsoft PowerPoint", ["powerpnt.exe"]),
    "vlc": ("VLC", ["vlc.exe", r"C:\Program Files\VideoLAN\VLC\vlc.exe"]),
    "telegram": ("Telegram", ["Telegram.exe"]),
}

_DESKTOP_TOOLS_REGISTERED = False

CHROME_CONTROL_SCHEMA: dict[str, Any] = {
    "name": "chrome_control",
    "description": (
        "Control Google Chrome tabs and URLs. Supports open_url, new_tab, list_tabs, "
        "switch_tab, close_tab, and launch_chrome_debug."
    ),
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
                    "launch_chrome_debug",
                ],
                "description": "Chrome action to perform.",
            },
            "target": {
                "type": "string",
                "description": "URL/site name, tab ID, title/URL substring, or 'all' for close_tab.",
            },
        },
        "required": ["action"],
    },
}

DESKTOP_APP_SCHEMA: dict[str, Any] = {
    "name": "desktop_app",
    "description": "Launch or focus an Ubuntu desktop application (chrome, terminal, files, vscode, calculator, etc.).",
    "parameters": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["launch", "focus"],
                "description": "Whether to launch or focus the application window.",
            },
            "app_name": {
                "type": "string",
                "description": "Application name or executable.",
            },
        },
        "required": ["action", "app_name"],
    },
}


def resolve_quick_url(target: str) -> Optional[tuple[str, str]]:
    """Resolve friendly site name or raw URL into (display_label, normalized_url)."""
    raw = (target or "").strip()
    if not raw:
        return None
    low = raw.lower().rstrip("?!., ")
    if low in QUICK_URLS:
        return QUICK_URLS[low]
    if re.match(r"^https?://\S+$", raw, re.IGNORECASE):
        return raw, raw
    if re.match(r"^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/\S*)?$", low) and not re.search(
        r"\.(?:py|js|ts|txt|md|json|sh|yaml|yml|csv|log|cpp|h|c|env)$", low
    ):
        url = raw if low.startswith("http") else f"https://{raw}"
        return raw, url
    return None


def find_app_binary(app_name: str) -> Optional[tuple[str, str]]:
    """Find installed binary path (or Windows URI) for a common desktop app name or executable."""
    raw = (app_name or "").strip()
    if not raw:
        return None
    low = raw.lower()
    if sys.platform == "win32":
        if low in WINDOWS_APP_BINARIES:
            display, candidates = WINDOWS_APP_BINARIES[low]
            for exe in candidates:
                if exe.endswith(":"):
                    return display, exe
                if os.path.isabs(exe) and os.path.exists(exe):
                    return display, exe
                found = shutil.which(exe)
                if found:
                    return display, found
        # Also search Windows %LOCALAPPDATA% common install paths for VS Code / Chrome
        local_app = os.environ.get("LOCALAPPDATA", "")
        if low in ("vscode", "vs code", "code") and local_app:
            p = os.path.join(local_app, "Programs", "Microsoft VS Code", "Code.exe")
            if os.path.exists(p):
                return "VS Code", p
    if low in APP_BINARIES:
        display, candidates = APP_BINARIES[low]
        for exe in candidates:
            found = shutil.which(exe)
            if found:
                return display, found
        return None
    # Restrict direct executable lookup to single safe token
    if re.match(r"^[a-zA-Z0-9._-]+$", raw):
        found = shutil.which(raw)
        if found:
            return raw, found
    return None


def launch_detached(cmd: list[str]) -> bool:
    """Spawn a GUI desktop process detached without inheriting pipes or blocking."""
    try:
        if sys.platform == "win32" and len(cmd) == 1 and cmd[0].endswith(":"):
            os.startfile(cmd[0])  # type: ignore[attr-defined]
            return True
        kwargs: dict[str, Any] = {
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "stdin": subprocess.DEVNULL,
        }
        if sys.platform == "win32":
            kwargs["creationflags"] = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(
                subprocess, "CREATE_NO_WINDOW", 0
            )
        else:
            kwargs["start_new_session"] = True
        subprocess.Popen(cmd, **kwargs)
        return True
    except Exception as exc:
        logger.warning("Failed launching %s: %s", cmd, exc)
        return False


def _cdp_request(path: str, *, method: str = "GET", timeout: float = 2.0) -> Any:
    url = f"{CHROME_CDP_BASE}{path}"
    req = urllib.request.Request(url, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    try:
        return json.loads(raw) if raw.strip() else {}
    except Exception:
        return raw


def _cdp_list_page_tabs(timeout: float = 2.0) -> list[dict[str, str]]:
    data = _cdp_request("/json", timeout=timeout)
    if not isinstance(data, list):
        return []
    tabs: list[dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        if item.get("type") not in (None, "page"):
            continue
        tabs.append(
            {
                "id": str(item.get("id") or ""),
                "title": str(item.get("title") or "")[:80],
                "url": str(item.get("url") or "")[:160],
            }
        )
    return tabs


def _cdp_unavailable_msg() -> dict[str, Any]:
    return {
        "ok": False,
        "error": (
            "Chrome CDP port 9222 is not open. Launch Chrome with "
            "--remote-debugging-port=9222 or call chrome_control(action='launch_chrome_debug')."
        ),
    }


def open_url_in_browser(url: str) -> tuple[bool, str]:
    """Open URL via running Chrome CDP if available, otherwise google-chrome / xdg-open."""
    # Prefer CDP new tab when debug port is listening so it joins active window cleanly
    try:
        encoded = urllib.parse.quote(url, safe=":/?&=#%+-._~")
        _cdp_request(f"/json/new?{encoded}", method="PUT", timeout=1.0)
        return True, "cdp"
    except urllib.error.HTTPError:
        try:
            encoded = urllib.parse.quote(url, safe=":/?&=#%+-._~")
            _cdp_request(f"/json/new?{encoded}", method="GET", timeout=1.0)
            return True, "cdp"
        except Exception:
            pass
    except Exception:
        pass

    if sys.platform == "win32":
        # Prefer the same detached executable path used by the app-launch fast
        # path. Calling webbrowser.open first delegates to ShellExecute and can
        # return a false-positive (or raise when the URL handler is restricted),
        # which made verification and tests disagree about whether a browser was
        # actually launched.
        found_browser = find_app_binary("chrome")
        if found_browser:
            _display, exe = found_browser
            if not exe.endswith(":"):
                ok = launch_detached([exe, url])
                return ok, "chrome"
        if webbrowser.open(url):
            return True, "webbrowser"
        try:
            os.startfile(url)  # type: ignore[attr-defined]
            return True, "startfile"
        except Exception as exc:
            return False, str(exc)

    for candidate in ("google-chrome", "google-chrome-stable", "chromium-browser", "chromium", "xdg-open"):
        exe = shutil.which(candidate)
        if exe:
            ok = launch_detached([exe, url])
            return ok, candidate
    return False, "No browser or xdg-open found"


def chrome_control(action: str, target: str = "") -> str:
    """Compact Chrome & browser tab tool (CDP port 9222 + desktop Chrome launcher)."""
    act = (action or "").strip().lower()
    tgt = (target or "").strip()

    if act in ("open_url", "new_tab"):
        if not tgt:
            return json.dumps({"ok": False, "error": "Missing URL or site target."})
        resolved = resolve_quick_url(tgt)
        url = resolved[1] if resolved else (tgt if "://" in tgt else f"https://{tgt}")
        ok, via = open_url_in_browser(url)
        if not ok:
            return json.dumps({"ok": False, "action": act, "url": url, "error": via})
        return json.dumps({"ok": True, "action": act, "url": url, "via": via})

    if act == "launch_chrome_debug":
        found = find_app_binary("chrome")
        if not found:
            return json.dumps({"ok": False, "error": "Google Chrome binary is not installed."})
        _, exe = found
        # Chrome 136+ blocks --remote-debugging-port on the default profile; always pass a dedicated profile dir.
        profile_dir = (
            os.getenv("LOBO_CHROME_CDP_PROFILE")
            or str(Path(__file__).resolve().parents[2] / ".tmp" / "chrome-cdp-profile")
        )
        Path(profile_dir).mkdir(parents=True, exist_ok=True)
        cmd = [
            exe,
            "--remote-debugging-port=9222",
            f"--user-data-dir={profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
        ]
        if tgt:
            resolved = resolve_quick_url(tgt)
            cmd.append(resolved[1] if resolved else (tgt if "://" in tgt else f"https://{tgt}"))
        ok = launch_detached(cmd)
        return json.dumps({"ok": ok, "action": act, "port": 9222, "profileDir": profile_dir, "binary": exe})

    if act == "list_tabs":
        try:
            tabs = _cdp_list_page_tabs()
            return json.dumps({"ok": True, "count": len(tabs), "tabs": tabs[:15]})
        except Exception:
            return json.dumps(_cdp_unavailable_msg())

    if act == "switch_tab":
        if not tgt:
            return json.dumps({"ok": False, "error": "Provide tab ID, title, or URL to switch to."})
        try:
            tabs = _cdp_list_page_tabs()
        except Exception:
            return json.dumps(_cdp_unavailable_msg())
        low = tgt.lower()
        match = next(
            (
                t
                for t in tabs
                if t["id"].lower() == low
                or low in t["title"].lower()
                or low in t["url"].lower()
            ),
            None,
        )
        if not match:
            return json.dumps({"ok": False, "error": f"No open tab matching '{tgt}'."})
        try:
            _cdp_request(f"/json/activate/{urllib.parse.quote(match['id'])}")
            return json.dumps({"ok": True, "action": "switch_tab", "tab": match})
        except Exception as exc:
            return json.dumps({"ok": False, "error": str(exc)})

    if act == "close_tab":
        try:
            tabs = _cdp_list_page_tabs()
        except Exception:
            return json.dumps(_cdp_unavailable_msg())
        low = tgt.lower()
        if low in ("", "all", "*", "all_tabs"):
            targets = tabs
        else:
            matched = next(
                (
                    t
                    for t in tabs
                    if t["id"].lower() == low
                    or low in t["title"].lower()
                    or low in t["url"].lower()
                ),
                None,
            )
            targets = [matched] if matched else []
        if not targets:
            return json.dumps({"ok": False, "error": f"No open tab matching '{tgt or 'all'}'."})
        closed: list[str] = []
        for tab in targets:
            try:
                _cdp_request(f"/json/close/{urllib.parse.quote(tab['id'])}")
                closed.append(tab["title"] or tab["url"] or tab["id"])
            except Exception as exc:
                return json.dumps({"ok": False, "closed": closed, "error": str(exc)})
        return json.dumps({"ok": True, "action": "close_tab", "closed_count": len(closed), "closed": closed[:10]})

    return json.dumps({"ok": False, "error": f"Unknown chrome_control action: {act}"})


def desktop_app(action: str, app_name: str = "") -> str:
    """Launch or focus an Ubuntu desktop app cleanly without shell guessing."""
    act = (action or "launch").strip().lower()
    if act in ("open", "start", "run", ""):
        act = "launch"
    name = (app_name or "").strip()
    if not name:
        return json.dumps({"ok": False, "error": "app_name is required."})

    if act == "launch":
        found = find_app_binary(name)
        if not found:
            if sys.platform == "win32":
                # Try Windows Start Menu app discovery cleanly (handles WhatsApp, Spotify, Store apps)
                import base64
                b64 = base64.b64encode(name.encode("utf-8")).decode("ascii")
                ps = (
                    f'$q = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("{b64}")).ToLowerInvariant(); '
                    '$app = Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -and $_.Name.ToLowerInvariant().Contains($q) } | Select-Object -First 1; '
                    'if ($null -ne $app -and $app.AppID) { Start-Process explorer.exe ("shell:AppsFolder\\" + $app.AppID); Write-Output ("OK:" + $app.Name) }'
                )
                try:
                    res = subprocess.run(
                        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                        capture_output=True,
                        text=True,
                        timeout=8.0,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    out = res.stdout.strip()
                    if out.startswith("OK:"):
                        return json.dumps({"ok": True, "action": "launch", "app": out[3:].strip(), "via": "start_apps"})
                except Exception:
                    pass
            return json.dumps({"ok": False, "error": f"Application '{name}' not found."})
        display, exe = found
        if sys.platform == "win32" and exe.endswith(":"):
            try:
                os.startfile(exe)  # type: ignore[attr-defined]
                return json.dumps({"ok": True, "action": "launch", "app": display, "binary": exe, "via": "uri"})
            except Exception as exc:
                return json.dumps({"ok": False, "error": f"Could not open '{display}': {exc}"})
        ok = launch_detached([exe])
        return json.dumps({"ok": ok, "action": "launch", "app": display, "binary": exe})

    if act == "focus":
        if sys.platform == "win32":
            import base64
            b64 = base64.b64encode(name.encode("utf-8")).decode("ascii")
            ps_focus = (
                'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; '
                'public static class WFocus { '
                '[DllImport(\\"user32.dll\\")] public static extern bool ShowWindowAsync(IntPtr h, int c); '
                '[DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr h); '
                '[DllImport(\\"user32.dll\\")] public static extern bool IsIconic(IntPtr h); }" -ErrorAction SilentlyContinue; '
                f'$q = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("{b64}")).ToLowerInvariant(); '
                '$p = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and ($_.ProcessName.ToLowerInvariant().Contains($q) -or ($_.MainWindowTitle -and $_.MainWindowTitle.ToLowerInvariant().Contains($q))) } | Select-Object -First 1; '
                'if ($null -ne $p) { $h = $p.MainWindowHandle; if ([WFocus]::IsIconic($h)) { [void][WFocus]::ShowWindowAsync($h, 9) } else { [void][WFocus]::ShowWindowAsync($h, 5) }; [void][WFocus]::SetForegroundWindow($h); Write-Output ("OK:" + $p.ProcessName) }'
            )
            try:
                res = subprocess.run(
                    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps_focus],
                    capture_output=True,
                    text=True,
                    timeout=3.5,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                out = res.stdout.strip()
                if out.startswith("OK:"):
                    return json.dumps({"ok": True, "action": "focus", "app": out[3:].strip(), "via": "win32"})
            except Exception as exc:
                return json.dumps({"ok": False, "error": f"Could not focus '{name}': {exc}"})
            return json.dumps({"ok": False, "error": f"No open window matching '{name}'."})
        wmctrl = shutil.which("wmctrl")
        if wmctrl:
            res = subprocess.run([wmctrl, "-a", name], capture_output=True, text=True, timeout=2.5)
            if res.returncode == 0:
                return json.dumps({"ok": True, "action": "focus", "app": name, "via": "wmctrl"})
        xdotool = shutil.which("xdotool")
        if xdotool:
            res = subprocess.run(
                [xdotool, "search", "--name", name, "windowactivate"],
                capture_output=True,
                text=True,
                timeout=2.5,
            )
            if res.returncode == 0:
                return json.dumps({"ok": True, "action": "focus", "app": name, "via": "xdotool"})
        return json.dumps({"ok": False, "error": f"Could not focus window '{name}' (window not found or wmctrl/xdotool unavailable)."})

    return json.dumps({"ok": False, "error": f"Unknown desktop_app action: {act}"})


def _send_win32_vk(vk_code: int) -> bool:
    if sys.platform != "win32":
        return False
    import ctypes

    ctypes.windll.user32.keybd_event(vk_code, 0, 0, 0)
    ctypes.windll.user32.keybd_event(vk_code, 0, 0x0002, 0)
    return True


def media_volume_control(command: str) -> tuple[bool, str]:
    """Run direct audio volume or media playback actions across Windows & Linux (0 API tokens)."""
    cmd = (command or "").strip().lower()
    if sys.platform == "win32":
        try:
            if cmd == "volume_up":
                for _ in range(4):
                    _send_win32_vk(0xAF)
                return True, "Volume turned up."
            if cmd == "volume_down":
                for _ in range(4):
                    _send_win32_vk(0xAE)
                return True, "Volume turned down."
            if cmd in ("mute", "unmute"):
                _send_win32_vk(0xAD)
                return True, "Audio unmuted." if cmd == "unmute" else "Toggled audio mute."
            if cmd == "play_pause":
                _send_win32_vk(0xB3)
                return True, "Toggled media playback."
            if cmd == "next":
                _send_win32_vk(0xB0)
                return True, "Skipped to the next track."
            if cmd in ("prev", "previous"):
                _send_win32_vk(0xB1)
                return True, "Went to the previous track."
        except Exception as exc:
            return False, f"Windows media control failed: {exc}"
        return False, f"Unsupported media command: {cmd}"

    pactl = shutil.which("pactl")
    wpctl = shutil.which("wpctl")
    playerctl = shutil.which("playerctl")

    try:
        if cmd == "volume_up":
            if pactl:
                subprocess.run([pactl, "set-sink-volume", "@DEFAULT_SINK@", "+10%"], timeout=2.0, check=False)
                return True, "Volume turned up."
            if wpctl:
                subprocess.run([wpctl, "set-volume", "@DEFAULT_AUDIO_SINK@", "10%+"], timeout=2.0, check=False)
                return True, "Volume turned up."
            return False, "Audio control tools are unavailable."

        if cmd == "volume_down":
            if pactl:
                subprocess.run([pactl, "set-sink-volume", "@DEFAULT_SINK@", "-10%"], timeout=2.0, check=False)
                return True, "Volume turned down."
            if wpctl:
                subprocess.run([wpctl, "set-volume", "@DEFAULT_AUDIO_SINK@", "10%-"], timeout=2.0, check=False)
                return True, "Volume turned down."
            return False, "Audio control tools are unavailable."

        if cmd == "mute":
            if pactl:
                subprocess.run([pactl, "set-sink-mute", "@DEFAULT_SINK@", "toggle"], timeout=2.0, check=False)
                return True, "Toggled audio mute."
            if wpctl:
                subprocess.run([wpctl, "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"], timeout=2.0, check=False)
                return True, "Toggled audio mute."
            return False, "Audio control tools are unavailable."

        if cmd == "unmute":
            if pactl:
                subprocess.run([pactl, "set-sink-mute", "@DEFAULT_SINK@", "0"], timeout=2.0, check=False)
                return True, "Audio unmuted."
            if wpctl:
                subprocess.run([wpctl, "set-mute", "@DEFAULT_AUDIO_SINK@", "0"], timeout=2.0, check=False)
                return True, "Audio unmuted."
            return False, "Audio control tools are unavailable."

        if cmd in ("play_pause", "next", "previous"):
            if not playerctl:
                return False, "playerctl is not installed on this system."
            arg = "play-pause" if cmd == "play_pause" else cmd
            res = subprocess.run([playerctl, arg], capture_output=True, text=True, timeout=2.0, check=False)
            if res.returncode != 0:
                return False, "No active media player found."
            labels = {
                "play_pause": "Toggled media playback.",
                "next": "Skipped to the next track.",
                "previous": "Went to the previous track.",
            }
            return True, labels[cmd]
    except Exception as exc:
        return False, f"Media control failed: {exc}"

    return False, f"Unsupported media command: {cmd}"


_OPEN_CMD_RE = re.compile(
    r"^(?:hey\s+lobo\s+|lobo\s+)?(?:please\s+)?(?:open|launch|start)\s+(.+)$",
    re.IGNORECASE,
)
_OPEN_COMPOUND_RE = re.compile(
    r"\b(?:and\s+(?:then\s+)?|tabs?|files?\s+in\s+|with\s+debug|debugging|search\s+for|navigate\s+to)\b",
    re.IGNORECASE,
)
_MEDIA_MAP: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^(?:turn\s+)?volume\s+up$|^(?:increase|raise)\s+(?:the\s+)?volume$|^louder$"), "volume_up"),
    (re.compile(r"^(?:turn\s+)?volume\s+down$|^(?:decrease|lower)\s+(?:the\s+)?volume$|^quieter$"), "volume_down"),
    (re.compile(r"^mute(?:\s+(?:audio|volume|sound))?$|^toggle\s+mute$"), "mute"),
    (re.compile(r"^unmute(?:\s+(?:audio|volume|sound))?$"), "unmute"),
    (re.compile(r"^(?:pause|play)(?:\s+(?:the\s+)?(?:music|song|track|video|media|playback))?$|^play\s*/?\s*pause$|^resume(?:\s+(?:music|playback))?$"), "play_pause"),
    (re.compile(r"^next\s+(?:track|song)$|^skip(?:\s+(?:track|song))?$"), "next"),
    (re.compile(r"^(?:prev|previous)\s+(?:track|song)$|^go\s+back\s+(?:a\s+)?(?:track|song)$"), "previous"),
]


def try_desktop_fast_path(prompt: str) -> Optional[str]:
    """Tier-1 Zero-Token handler for simple Ubuntu app/URL opens and media/volume controls."""
    raw = (prompt or "").strip()
    if not raw:
        return None
    low = raw.lower()
    if low.startswith("/agent") or low.startswith("/chat"):
        return None

    normalized = re.sub(r"[?!.,]+$", "", low).strip()

    for pat, action in _MEDIA_MAP:
        if pat.match(normalized):
            _, reply = media_volume_control(action)
            return reply

    m_open = _OPEN_CMD_RE.match(re.sub(r"[?!.,]+$", "", raw).strip())
    if m_open:
        target = m_open.group(1).strip()
        target = re.sub(r"^(?:the|my|app|website|site)\s+", "", target, flags=re.IGNORECASE).strip()
        # Reject compound instructions ("open youtube and search...") -> let Tier-3 handle them
        if not target or _OPEN_COMPOUND_RE.search(target):
            return None

        # 1. Exact known desktop app (`open chrome`, `open terminal`, `open files`, etc.)
        t_low = target.lower()
        app_map = WINDOWS_APP_BINARIES if sys.platform == "win32" else APP_BINARIES
        if t_low in app_map or t_low in APP_BINARIES:
            res = json.loads(desktop_app("launch", t_low))
            if res.get("ok"):
                return f"Opened {res.get('app', target)}."
            return str(res.get("error") or f"Could not open {target}.")

        # 2. Quick URL / explicit URL (`open youtube`, `open gmail`, `open github`, `open https://...`)
        resolved = resolve_quick_url(target)
        if resolved is not None:
            label, url = resolved
            ok, info = open_url_in_browser(url)
            if ok:
                return f"Opened {label}."
            return f"Could not open {label}: {info}."

    return None


def _chrome_tool_handler(args: dict[str, Any], **_: Any) -> str:
    return chrome_control(
        action=str(args.get("action") or ""),
        target=str(args.get("target") or ""),
    )


def _desktop_app_tool_handler(args: dict[str, Any], **_: Any) -> str:
    return desktop_app(
        action=str(args.get("action") or "launch"),
        app_name=str(args.get("app_name") or ""),
    )


def register_desktop_tools() -> list[dict[str, Any]]:
    """Register chrome_control and desktop_app in Hermes ToolRegistry and return their schemas."""
    global _DESKTOP_TOOLS_REGISTERED
    from tools.registry import registry

    registry.register(
        name="chrome_control",
        toolset="desktop",
        schema=CHROME_CONTROL_SCHEMA,
        handler=_chrome_tool_handler,
        description=CHROME_CONTROL_SCHEMA["description"],
        override=True,
    )
    registry.register(
        name="desktop_app",
        toolset="desktop",
        schema=DESKTOP_APP_SCHEMA,
        handler=_desktop_app_tool_handler,
        description=DESKTOP_APP_SCHEMA["description"],
        override=True,
    )
    _DESKTOP_TOOLS_REGISTERED = True
    return registry.get_definitions({"chrome_control", "desktop_app"})
