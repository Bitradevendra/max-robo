"""Windows 11 Real-World Automation Primitives for LOBO PC Voice Brain.

Provides hardened, OS-aware primitives with zero heavy binary dependencies:
1. Windows Known Folders resolution (`SHGetKnownFolderPath`) so OneDrive-redirected
   Desktop / Documents / Pictures resolve to the user's true folder instead of an
   unused `~/Desktop` directory.
2. `RollbackManager` (`storage/undo/`) snapshotting target files before destructive writes/deletes.
3. `web_fetch` for clean SSRF-guarded HTTP/JSON/HTML retrieval without needing Chrome windows.
4. `win_ui_action` using Windows `UIAutomationClient` + `SendKeys` + `user32` click to
   inspect and automate arbitrary desktop GUI windows dynamically.
"""

from __future__ import annotations

import base64
import ctypes
import datetime
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Optional


# Windows Known Folder GUIDs for SHGetKnownFolderPath
_KNOWN_FOLDER_GUIDS: dict[str, str] = {
    "desktop": "{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}",
    "documents": "{FDD39AD0-238F-46AF-ADB4-6C85480369C7}",
    "downloads": "{374DE290-123F-4565-9164-39C4925E467B}",
    "pictures": "{33E28130-4E1E-4676-835A-98395C3BC3BB}",
    "music": "{4BD8D571-6D19-48D3-BE97-422220080E43}",
    "videos": "{18989B1D-99B5-455B-841C-AB7C74E4DDFC}",
}


def _shgetknownfolderpath_win32(guid_str: str) -> Optional[str]:
    if sys.platform != "win32":
        return None
    try:
        from uuid import UUID

        class _GUID(ctypes.Structure):
            _fields_ = [
                ("Data1", ctypes.c_uint32),
                ("Data2", ctypes.c_uint16),
                ("Data3", ctypes.c_uint16),
                ("Data4", ctypes.c_ubyte * 8),
            ]

        u = UUID(guid_str)
        raw = u.bytes_le
        guid_obj = _GUID.from_buffer_copy(raw)
        path_ptr = ctypes.c_wchar_p()
        rc = ctypes.windll.shell32.SHGetKnownFolderPath(  # type: ignore[attr-defined]
            ctypes.byref(guid_obj), 0, None, ctypes.byref(path_ptr)
        )
        if rc == 0 and path_ptr.value:
            resolved = str(path_ptr.value)
            ctypes.windll.ole32.CoTaskMemFree(path_ptr)  # type: ignore[attr-defined]
            return resolved
    except Exception:
        return None
    return None


def resolve_folder_path(raw_dir: str, *, repo_root: Optional[Path] = None) -> str:
    """Resolve user folder aliases (`desktop`, `documents`, `downloads`, etc.) honoring OneDrive redirects."""
    clean = (raw_dir or "downloads").strip()
    low = clean.lower().rstrip("?!., ")
    home = Path.home()

    if low in _KNOWN_FOLDER_GUIDS:
        kf = _shgetknownfolderpath_win32(_KNOWN_FOLDER_GUIDS[low])
        if kf and Path(kf).exists():
            return kf
        # Heuristic fallback if OneDrive env is set even outside shell32
        od = os.getenv("OneDrive") or os.getenv("OneDriveConsumer") or ""
        if od and low in ("desktop", "documents", "pictures"):
            cand = Path(od) / low.capitalize()
            if cand.exists():
                return str(cand)
        return str(home / low.capitalize())

    if low == "home":
        return str(home)
    if low in ("lobo", "workspace") and repo_root is not None:
        return str(repo_root)

    # Support prefixes like "desktop/notes.txt"
    parts = re.split(r"[\\/]+", clean, maxsplit=1)
    if parts and parts[0].lower() in _KNOWN_FOLDER_GUIDS:
        base_dir = resolve_folder_path(parts[0], repo_root=repo_root)
        return str(Path(base_dir) / parts[1]) if len(parts) > 1 else base_dir

    return os.path.expanduser(clean)


class RollbackManager:
    """Snapshots modified/deleted files cleanly to `storage/undo/` so batch steps can be undone."""

    def __init__(self, undo_dir: str | Path) -> None:
        self.undo_dir = Path(undo_dir)
        self.undo_dir.mkdir(parents=True, exist_ok=True)
        self.blobs_dir = self.undo_dir / "blobs"
        self.blobs_dir.mkdir(parents=True, exist_ok=True)

    def snapshot_files(self, paths: list[str | Path], label: str) -> dict[str, Any]:
        ts = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        undo_id = f"undo_{ts}"
        entries: list[dict[str, Any]] = []
        for idx, raw_p in enumerate(paths[:40]):
            p = Path(raw_p)
            if p.is_file():
                blob = self.blobs_dir / f"{undo_id}_{idx}_{p.name}"
                try:
                    shutil.copy2(p, blob)
                    entries.append(
                        {"originalPath": str(p.resolve()), "existed": True, "blobPath": str(blob)}
                    )
                except Exception:
                    pass
            else:
                entries.append({"originalPath": str(p), "existed": False, "blobPath": ""})

        manifest = {
            "undoId": undo_id,
            "label": label[:120],
            "createdAt": datetime.datetime.now().isoformat(),
            "entries": entries,
        }
        (self.undo_dir / f"{undo_id}.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        return {"ok": True, "undoId": undo_id, "snapshotted": len(entries)}

    def undo(self, undo_id: Optional[str] = None) -> dict[str, Any]:
        target_file: Optional[Path] = None
        if undo_id:
            cand = self.undo_dir / f"{undo_id}.json"
            if cand.is_file():
                target_file = cand
        else:
            manifests = sorted(self.undo_dir.glob("undo_*.json"))
            if manifests:
                target_file = manifests[-1]

        if target_file is None or not target_file.is_file():
            return {"ok": False, "verified": False, "error": "No rollback checkpoint found to undo."}

        try:
            manifest = json.loads(target_file.read_text(encoding="utf-8"))
        except Exception as exc:
            return {"ok": False, "verified": False, "error": f"Failed reading undo manifest: {exc}"}

        restored: list[str] = []
        removed: list[str] = []
        errors: list[str] = []

        for entry in manifest.get("entries") or []:
            orig = Path(str(entry.get("originalPath") or ""))
            blob = Path(str(entry.get("blobPath") or ""))
            try:
                if entry.get("existed"):
                    if blob.is_file():
                        orig.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(blob, orig)
                        restored.append(str(orig))
                else:
                    if orig.is_file():
                        orig.unlink()
                        removed.append(str(orig))
            except Exception as exc:
                errors.append(f"{orig}: {exc}")

        ok = len(errors) == 0
        return {
            "ok": ok,
            "verified": ok,
            "undoId": manifest.get("undoId"),
            "label": manifest.get("label"),
            "restored": restored,
            "removed": removed,
            **({"error": "; ".join(errors)} if errors else {}),
        }


class _HTMLTextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._skip = 0
        self._in_title = False
        self.title: str = ""
        self.chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg"):
            self._skip += 1
        elif t == "title":
            self._in_title = True

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg") and self._skip > 0:
            self._skip -= 1
        elif t == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._skip > 0:
            return
        clean = re.sub(r"\s+", " ", data).strip()
        if not clean:
            return
        if self._in_title:
            self.title = (self.title + " " + clean).strip()
        else:
            self.chunks.append(clean)


def _is_private_or_metadata_host(hostname: str, *, allow_localhost: bool) -> bool:
    host = (hostname or "").strip().lower()
    if not host:
        return True
    if host in ("169.254.169.254", "metadata.google.internal"):
        return True
    if host in ("localhost", "127.0.0.1", "::1"):
        return not allow_localhost
    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            addr = info[4][0].split("%")[0]
            ip = ipaddress.ip_address(addr)
            if ip.is_link_local or (ip.is_private and not allow_localhost):
                return True
    except Exception:
        # Allow DNS failure to fail naturally inside urlopen
        pass
    return False


def web_fetch(
    url: str,
    *,
    method: str = "GET",
    headers: Optional[dict[str, str]] = None,
    body: Optional[str] = None,
    max_chars: int = 4000,
    timeout: float = 15.0,
    allow_localhost: bool = True,
) -> dict[str, Any]:
    """Fetch web URL or API JSON cleanly with HTML-to-text extraction."""
    raw_url = (url or "").strip()
    if not raw_url:
        return {"ok": False, "verified": False, "error": "URL is required."}
    if not re.match(r"^https?://", raw_url, re.IGNORECASE):
        raw_url = "https://" + raw_url

    parsed = urllib.parse.urlparse(raw_url)
    if parsed.scheme.lower() not in ("http", "https"):
        return {"ok": False, "verified": False, "error": f"Unsupported URL scheme: {parsed.scheme}"}
    if _is_private_or_metadata_host(parsed.hostname or "", allow_localhost=allow_localhost):
        return {"ok": False, "verified": False, "error": f"Blocked host for security: {parsed.hostname}"}

    req_headers = {"User-Agent": "LOBO-Assistant/1.0"}
    if headers:
        req_headers.update({str(k): str(v) for k, v in headers.items()})
    data_bytes = body.encode("utf-8") if body is not None else None
    req = urllib.request.Request(raw_url, data=data_bytes, headers=req_headers, method=method.upper())

    try:
        with urllib.request.urlopen(req, timeout=max(2.0, min(30.0, float(timeout)))) as resp:
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            raw_bytes = resp.read(1_048_576)
            text = raw_bytes.decode("utf-8", errors="replace")
            title = ""
            content_out = text
            if "html" in ctype or text.lstrip().startswith("<"):
                parser = _HTMLTextExtractor()
                parser.feed(text)
                title = parser.title[:200]
                content_out = "\n".join(parser.chunks)
            elif "json" in ctype:
                try:
                    content_out = json.dumps(json.loads(text), indent=2)
                except Exception:
                    pass

            lim = max(400, min(12000, int(max_chars)))
            return {
                "ok": True,
                "verified": True,
                "status": int(getattr(resp, "status", 200)),
                "url": raw_url,
                "contentType": ctype,
                "title": title,
                "content": content_out[:lim],
                "truncated": len(content_out) > lim,
            }
    except urllib.error.HTTPError as err:
        err_body = err.read(1024).decode("utf-8", errors="replace") if err.fp else str(err)
        return {"ok": False, "verified": False, "status": err.code, "url": raw_url, "error": f"HTTP {err.code}: {err_body[:240]}"}
    except Exception as exc:
        return {"ok": False, "verified": False, "url": raw_url, "error": str(exc)}


def _run_ps_encoded(ps_script: str, timeout: float = 12.0) -> tuple[int, str, str]:
    tmp_ps1 = ""
    try:
        with tempfile.NamedTemporaryFile(
            "w",
            suffix=".ps1",
            prefix="lobo_uia_",
            delete=False,
            encoding="utf-8-sig",
        ) as tf:
            tf.write(ps_script)
            tmp_ps1 = tf.name
        res = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                tmp_ps1,
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return res.returncode, res.stdout.strip(), res.stderr.strip()
    finally:
        if tmp_ps1:
            try:
                os.remove(tmp_ps1)
            except OSError:
                pass


def win_ui_action(
    action: str,
    *,
    window_title: str = "",
    target: str = "",
    text: str = "",
    keys: str = "",
    timeout: float = 12.0,
) -> dict[str, Any]:
    """Windows 11 GUI Automation via UIAutomationClient + SendKeys (works on arbitrary desktop apps)."""
    if sys.platform != "win32":
        return {"ok": False, "verified": False, "error": "Windows UI Automation is only supported on Windows 11."}

    act = (action or "inspect").strip().lower()
    cfg_json = json.dumps(
        {
            "action": act,
            "windowTitle": window_title,
            "target": target,
            "text": text,
            "keys": keys,
        }
    )
    ps_script = f"""
$ErrorActionPreference = 'Stop'
$cfg = @'
{cfg_json}
'@ | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public class LoboWin32 {{
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, StringBuilder lParam);
  [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageStr(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {{
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }}
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {{
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }}
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION {{
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }}
  [StructLayout(LayoutKind.Sequential)] public struct INPUT {{
    public uint type;
    public INPUTUNION u;
  }}
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void ForceForeground(IntPtr hWnd) {{
    if (hWnd == IntPtr.Zero) return;
    ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curTid = GetCurrentThreadId();
    bool attached = (fgTid != 0 && fgTid != curTid) && AttachThreadInput(curTid, fgTid, true);
    try {{
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    }} finally {{
      if (attached) AttachThreadInput(curTid, fgTid, false);
    }}
  }}

  public static void ClickPoint(int x, int y) {{
    SetCursorPos(x, y);
    Thread.Sleep(40);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(40);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }}

  public static uint SendUnicodeText(string text) {{
    if (string.IsNullOrEmpty(text)) return 0;
    int n = text.Length * 2;
    INPUT[] inputs = new INPUT[n];
    for (int i = 0; i < text.Length; i++) {{
      ushort ch = (ushort)text[i];
      inputs[2 * i].type = 1;
      inputs[2 * i].u.ki.wScan = ch;
      inputs[2 * i].u.ki.dwFlags = 0x0004;
      inputs[2 * i + 1].type = 1;
      inputs[2 * i + 1].u.ki.wScan = ch;
      inputs[2 * i + 1].u.ki.dwFlags = 0x0004 | 0x0002;
    }}
    return SendInput((uint)n, inputs, Marshal.SizeOf(typeof(INPUT)));
  }}

  public static string ReadControlText(IntPtr hWnd) {{
    if (hWnd == IntPtr.Zero) return "";
    int len = (int)SendMessage(hWnd, 0x000E, IntPtr.Zero, IntPtr.Zero);
    if (len <= 0 || len > 65536) return "";
    StringBuilder sb = new StringBuilder(len + 2);
    SendMessage(hWnd, 0x000D, new IntPtr(sb.Capacity), sb);
    return sb.ToString();
  }}
}}
'@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$targetWin = $null
$openWins = New-Object System.Collections.Generic.List[string]
$winCond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
for ($i = 0; $i -lt $wins.Count; $i++) {{
  $w = $wins.Item($i)
  $n = $w.Current.Name
  if ($n) {{
    if ($openWins.Count -lt 15) {{ $openWins.Add($n) }}
    if ($cfg.windowTitle -and $n.ToLowerInvariant().Contains($cfg.windowTitle.ToLowerInvariant()) -and -not $targetWin) {{
      $targetWin = $w
    }}
  }}
}}
if (-not $targetWin) {{
  $fg = [LoboWin32]::GetForegroundWindow()
  if ($fg -ne [IntPtr]::Zero) {{
    $targetWin = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
  }} elseif ($wins.Count -gt 0) {{
    $targetWin = $wins.Item(0)
  }}
}}
if (-not $targetWin) {{
  @{{ ok = $false; error = "No active window found." }} | ConvertTo-Json -Compress
  exit 0
}}
$winName = $targetWin.Current.Name
try {{
  $hwnd = [IntPtr]$targetWin.Current.NativeWindowHandle
  if ($hwnd -ne [IntPtr]::Zero -and $cfg.action -ne 'inspect') {{
    [LoboWin32]::ForceForeground($hwnd)
    Start-Sleep -Milliseconds 120
  }}
}} catch {{}}

function Escape-LoboSendKeys([string]$raw) {{
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $raw.ToCharArray()) {{
    switch ([string]$ch) {{
      '+' {{ [void]$sb.Append('{{+}}') }}
      '^' {{ [void]$sb.Append('{{^}}') }}
      '%' {{ [void]$sb.Append('{{%}}') }}
      '~' {{ [void]$sb.Append('{{~}}') }}
      '(' {{ [void]$sb.Append('{{(}}') }}
      ')' {{ [void]$sb.Append('{{)}}') }}
      '{{' {{ [void]$sb.Append('{{{{}}') }}
      '}}' {{ [void]$sb.Append('{{}}}}') }}
      '[' {{ [void]$sb.Append('{{[}}') }}
      ']' {{ [void]$sb.Append('{{]}}') }}
      default {{ [void]$sb.Append($ch) }}
    }}
  }}
  return $sb.ToString()
}}

if ($cfg.action -eq 'send_keys') {{
  if (-not $cfg.keys) {{
    @{{ ok = $false; error = "keys parameter is required for send_keys." }} | ConvertTo-Json -Compress
    exit 0
  }}
  $sentVia = 'SendKeys'
  try {{
    [System.Windows.Forms.SendKeys]::SendWait([string]$cfg.keys)
  }} catch {{
    $sentCount = [LoboWin32]::SendUnicodeText([string]$cfg.keys)
    $sentVia = 'SendInputUnicode'
    if ($sentCount -eq 0) {{
      @{{ ok = $false; action = 'send_keys'; window = $winName; error = $_.Exception.Message }} | ConvertTo-Json -Compress
      exit 0
    }}
  }}
  @{{ ok = $true; action = 'send_keys'; method = $sentVia; window = $winName; keys = $cfg.keys }} | ConvertTo-Json -Compress
  exit 0
}}

$allEls = $targetWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
if ($cfg.action -eq 'inspect') {{
  $items = New-Object System.Collections.Generic.List[object]
  for ($j = 0; $j -lt $allEls.Count -and $items.Count -lt 35; $j++) {{
    $el = $allEls.Item($j)
    $name = $el.Current.Name
    $aid = $el.Current.AutomationId
    $cls = [string]$el.Current.ClassName
    $ctype = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    if ($name -or $aid -or $cls) {{
      $items.Add(@{{ name = $name; controlType = $ctype; className = $cls; automationId = $aid }})
    }}
  }}
  @{{ ok = $true; action = 'inspect'; activeWindow = $winName; openWindows = $openWins; elements = $items }} | ConvertTo-Json -Depth 4 -Compress
  exit 0
}}

$needle = [string]$cfg.target
$matched = $null
for ($j = 0; $j -lt $allEls.Count; $j++) {{
  $el = $allEls.Item($j)
  $n = [string]$el.Current.Name
  $aid = [string]$el.Current.AutomationId
  if ($needle -and (($n -and $n.ToLowerInvariant().Contains($needle.ToLowerInvariant())) -or ($aid -and $aid.ToLowerInvariant() -eq $needle.ToLowerInvariant()))) {{
    $matched = $el
    break
  }}
}}
if (-not $matched -and $needle) {{
  $nl = $needle.ToLowerInvariant()
  for ($j = 0; $j -lt $allEls.Count; $j++) {{
    $el = $allEls.Item($j)
    $cls = [string]$el.Current.ClassName
    $ctype = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    if (($nl -in @('edit', 'textbox', 'input') -and ($ctype -eq 'Edit' -or $cls.ToLowerInvariant().Contains('edit'))) -or
        ($nl -eq 'button' -and ($ctype -eq 'Button' -or $cls.ToLowerInvariant().Contains('button')))) {{
      $matched = $el
      break
    }}
  }}
}}
if (-not $matched) {{
  @{{ ok = $false; action = $cfg.action; window = $winName; error = "UI control not found: $needle" }} | ConvertTo-Json -Compress
  exit 0
}}

$rect = $matched.Current.BoundingRectangle
$hasRect = ($rect.Width -gt 2 -and $rect.Height -gt 2 -and -not [double]::IsInfinity($rect.Left) -and -not [double]::IsInfinity($rect.Top))
$cx = if ($hasRect) {{ [int]($rect.Left + ($rect.Width / 2)) }} else {{ 0 }}
$cy = if ($hasRect) {{ [int]($rect.Top + ($rect.Height / 2)) }} else {{ 0 }}
$ctlHwnd = [IntPtr]$matched.Current.NativeWindowHandle
$ctlCls = [string]$matched.Current.ClassName

if ($cfg.action -eq 'click') {{
  if (-not $matched.Current.IsEnabled) {{
    @{{ ok = $false; action = 'click'; target = $matched.Current.Name; window = $winName; error = "UI control is disabled: $needle" }} | ConvertTo-Json -Compress
    exit 0
  }}
  $pat = $null
  $methodUsed = ''
  if ($matched.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {{
    $pat.Invoke()
    $methodUsed = 'InvokePattern'
  }} elseif ($ctlHwnd -ne [IntPtr]::Zero -and $ctlCls.ToLowerInvariant().Contains('button')) {{
    [void][LoboWin32]::SendMessage($ctlHwnd, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    $methodUsed = 'Win32BmClick'
  }} elseif ($hasRect -and -not $matched.Current.IsOffscreen) {{
    [LoboWin32]::ClickPoint($cx, $cy)
    $methodUsed = 'BoundingRectClick'
  }} elseif ($matched.Current.IsKeyboardFocusable) {{
    $matched.SetFocus()
    Start-Sleep -Milliseconds 60
    [System.Windows.Forms.SendKeys]::SendWait('{{ENTER}}')
    $methodUsed = 'FocusEnter'
  }} else {{
    @{{ ok = $false; action = 'click'; target = $matched.Current.Name; window = $winName; error = "UI control is not clickable or offscreen: $needle" }} | ConvertTo-Json -Compress
    exit 0
  }}
  Start-Sleep -Milliseconds 120
  $postWin = $winName
  try {{
    $postHwnd = [LoboWin32]::GetForegroundWindow()
    if ($postHwnd -ne [IntPtr]::Zero) {{
      $postEl = [System.Windows.Automation.AutomationElement]::FromHandle($postHwnd)
      if ($postEl -and $postEl.Current.Name) {{ $postWin = [string]$postEl.Current.Name }}
    }}
  }} catch {{}}
  @{{ ok = $true; action = 'click'; method = $methodUsed; target = $matched.Current.Name; window = $winName; proof = @{{ target = $matched.Current.Name; preWindow = $winName; postWindow = $postWin }} }} | ConvertTo-Json -Depth 4 -Compress
  exit 0
}}

if ($cfg.action -eq 'set_text') {{
  $vpat = $null
  $methodUsed = 'SendInputUnicode'
  if ($matched.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpat) -and -not $vpat.Current.IsReadOnly) {{
    $vpat.SetValue([string]$cfg.text)
    $methodUsed = 'ValuePattern'
  }} elseif ($ctlHwnd -ne [IntPtr]::Zero -and $ctlCls.ToLowerInvariant().Contains('edit')) {{
    [void][LoboWin32]::SendMessageStr($ctlHwnd, 0x000C, [IntPtr]::Zero, [string]$cfg.text)
    $methodUsed = 'Win32WmSetText'
  }} else {{
    if ($hasRect) {{
      [LoboWin32]::ClickPoint($cx, $cy)
      Start-Sleep -Milliseconds 80
    }} else {{
      try {{ $matched.SetFocus() }} catch {{}}
      Start-Sleep -Milliseconds 60
    }}
    try {{
      [System.Windows.Forms.SendKeys]::SendWait('^a')
      Start-Sleep -Milliseconds 30
      $escapedTxt = Escape-LoboSendKeys([string]$cfg.text)
      [System.Windows.Forms.SendKeys]::SendWait($escapedTxt)
      $methodUsed = 'BoundingRectSendKeys'
    }} catch {{
      [void][LoboWin32]::SendUnicodeText([string]$cfg.text)
      $methodUsed = 'BoundingRectSendInput'
    }}
  }}
  Start-Sleep -Milliseconds 100
  $readBack = ''
  $verifyVp = $null
  if ($matched.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$verifyVp)) {{
    $readBack = [string]$verifyVp.Current.Value
  }} elseif ($ctlHwnd -ne [IntPtr]::Zero) {{
    $readBack = [LoboWin32]::ReadControlText($ctlHwnd)
    if (-not $readBack) {{ $readBack = [string]$matched.Current.Name }}
  }} else {{
    $readBack = [string]$matched.Current.Name
  }}
  $expectedTxt = [string]$cfg.text
  $readBackOk = ($expectedTxt.Length -eq 0) -or ($readBack -eq $expectedTxt) -or ($readBack.Contains($expectedTxt))
  @{{ ok = $readBackOk; action = 'set_text'; method = $methodUsed; target = $(if ($matched.Current.Name) {{ $matched.Current.Name }} else {{ $cfg.target }}); window = $winName; readBack = $readBack; proof = @{{ readBackMatched = $readBackOk; expectedLength = $expectedTxt.Length; observedLength = $readBack.Length }}; error = $(if (-not $readBackOk) {{ "Read-back mismatch: expected '$expectedTxt', observed '$readBack'" }} else {{ $null }}) }} | ConvertTo-Json -Depth 4 -Compress
  exit 0
}}

@{{ ok = $false; error = "Unknown win_ui action: $($cfg.action)" }} | ConvertTo-Json -Compress
"""
    try:
        rc, out, err = _run_ps_encoded(ps_script, timeout=timeout)
        if rc != 0 and not out:
            return {"ok": False, "verified": False, "error": err or f"PowerShell exited {rc}"}
        parsed = json.loads(out) if out.startswith("{") else {"ok": False, "error": out or err}
        parsed["verified"] = bool(parsed.get("ok"))
        return parsed
    except Exception as exc:
        return {"ok": False, "verified": False, "error": str(exc)}
