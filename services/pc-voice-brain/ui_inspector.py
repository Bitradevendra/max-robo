"""Instant, selective, segregated UI + Chrome CDP DOM + WinRT OCR Inspector & Actor.

Gives Hermes Agent low-token, category-segregated access to visible desktop and browser UIs:
- ``buttons``    (``B1``, ``B2``, ...) — green annotated boxes
- ``inputs``     (``I1``, ``I2``, ...) — blue annotated boxes
- ``links``      (``L1``, ``L2``, ...) — orange annotated boxes
- ``tabs_menus`` (``M1``, ``M2``, ...) — purple annotated boxes
- ``text``       (``T1``, ``T2``, ...) — amber annotated boxes (WinRT OCR / labels)
- ``icons``      (``K1``, ``K2``, ...) — cyan annotated boxes (visual icon detector / unlabeled controls)

Automatically fuses:
1. Windows UI Automation (UIA)
2. Live Chrome CDP DOM (``127.0.0.1:9222``) when available (screen-aligned coords + selectors + ARIA/SVG hints)
3. Offline Windows 11 WinRT OCR (``winsdk.windows.media.ocr``) when UIA/DOM is sparse or query misses
4. Visual icon detection (optional OmniParser/YOLO weights at ``agentic-mode/models/omniparser/icon_detect.{pt,onnx}`` or zero-weight OpenCV contour detector)

Provides automatic blocker detection (login/password/CAPTCHA gates), widened fallback search,
annotated Set-of-Marks PNG saving with optional normalized/pixel coordinate grid, coarse-to-fine
zoom-crop inspection, automatic canvas-region bounds, and before/after pixel-diff verification.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
CAPTURE_OUT_DIR = REPO_ROOT / "storage" / "ui_captures"
CDP_BASE_URL = "http://127.0.0.1:9222"

CATEGORY_PREFIX = {
    "buttons": "B",
    "inputs": "I",
    "links": "L",
    "tabs_menus": "M",
    "text": "T",
    "icons": "K",
}

CATEGORY_COLORS = {
    "buttons": (22, 163, 74),     # green
    "inputs": (37, 99, 235),      # blue
    "links": (234, 88, 12),       # orange
    "tabs_menus": (147, 51, 234), # purple
    "text": (202, 138, 4),        # amber
    "icons": (6, 182, 212),       # cyan
}

_UIA_CATEGORY_MAP = {
    "Button": "buttons",
    "SplitButton": "buttons",
    "CheckBox": "buttons",
    "RadioButton": "buttons",
    "ToggleButton": "buttons",
    "Edit": "inputs",
    "Document": "inputs",
    "ComboBox": "inputs",
    "Slider": "inputs",
    "Spinner": "inputs",
    "Hyperlink": "links",
    "TabItem": "tabs_menus",
    "MenuItem": "tabs_menus",
    "ListItem": "tabs_menus",
    "TreeItem": "tabs_menus",
    "Text": "text",
}

_VALID_FILTERS = frozenset({"summary", "all", "buttons", "inputs", "links", "tabs_menus", "text", "icons", "chrome_dom"})
_BROWSER_NAMES = ("chrome", "msedge", "edge", "firefox", "brave", "chromium")
_LOGIN_GATE_RE = re.compile(r"\b(?:sign\s+in|log\s+in|login|enter\s+password|two[- ]?factor|2fa|verification\s+code|verify\s+you\s+are\s+human|captcha|recaptcha|turnstile)\b", re.IGNORECASE)
_ICON_MODEL_CACHE: dict[str, Any] = {"checked": False, "path": "", "model": None}
_ICON_MODEL_LOCK = threading.Lock()


@dataclass(slots=True)
class SegregatedElement:
    id: str
    category: str
    kind: str
    label: str
    center: tuple[int, int]
    bounds: tuple[int, int, int, int]  # abs x, y, w, h
    source: str  # uia | cdp_dom | winrt_ocr
    enabled: bool = True
    selector: str = ""
    placeholder: str = ""
    app: str = ""
    site: str = ""
    region: str = ""
    origin: str = ""
    meta: dict[str, Any] = field(default_factory=dict)

    def to_compact_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.id,
            "kind": self.kind,
            "label": self.label[:56],
            "center": [self.center[0], self.center[1]],
        }
        if self.origin:
            out["origin"] = self.origin
        if not self.enabled:
            out["enabled"] = False
        if self.selector:
            out["selector"] = self.selector[:90]
        if self.placeholder:
            out["placeholder"] = self.placeholder[:50]
        for key in (
            "focused",
            "readonly",
            "value",
            "is_password",
            "checked",
            "selected",
            "expanded",
            "help_text",
            "shortcut",
            "parent_label",
        ):
            val = self.meta.get(key)
            if val not in (None, "", False) or (key in ("checked", "expanded") and val is False):
                out[key] = val[:80] if isinstance(val, str) else val
        return out


_TITLE_SITE_HINTS: tuple[tuple[str, str], ...] = (
    ("youtube", "youtube.com"),
    ("chatgpt", "chatgpt.com"),
    ("claude", "claude.ai"),
    ("gemini", "gemini.google.com"),
    ("gmail", "mail.google.com"),
    ("google docs", "docs.google.com"),
    ("google drive", "drive.google.com"),
    ("google search", "google.com"),
    ("whatsapp", "web.whatsapp.com"),
    ("linkedin", "linkedin.com"),
    ("github", "github.com"),
    ("instagram", "instagram.com"),
    ("reddit", "reddit.com"),
    ("spotify", "open.spotify.com"),
    ("netflix", "netflix.com"),
    ("notion", "notion.so"),
    ("figma", "figma.com"),
    ("stack overflow", "stackoverflow.com"),
    ("amazon", "amazon.in"),
    ("twitter", "x.com"),
    (" / x", "x.com"),
)

_BROWSER_CHROME_LABELS = (
    "back",
    "forward",
    "reload",
    "refresh",
    "stop",
    "home",
    "address and search bar",
    "search with google or type a url",
    "new tab",
    "tab search",
    "bookmark this tab",
    "extensions",
    "customize and control",
    "side panel",
    "view site information",
    "downloads",
    "reading mode",
    "close",
    "minimize",
    "maximize",
    "restore",
    "you",
    "control your music",
)

_VIDEO_PLAYER_CUES = (
    "quality",
    "480p",
    "720p",
    "1080p",
    "1440p",
    "2160p",
    "360p",
    "240p",
    "144p",
    "playback speed",
    "subtitles",
    "closed captions",
    "captions",
    "theater mode",
    "cinema mode",
    "miniplayer",
    "full screen",
    "fullscreen",
    "autoplay",
    "annotations",
    "ambient mode",
    "stable volume",
    "play (k)",
    "pause (k)",
    "mute (m)",
    "unmute (m)",
    "seek slider",
    "next (shift+n)",
    "settings",
)


def _normalize_app_name(app_name: str, win_title: str = "") -> str:
    raw = (app_name or "").strip().lower().removesuffix(".exe")
    if not raw:
        t = (win_title or "").lower()
        if "google chrome" in t:
            return "chrome"
        if "microsoft edge" in t:
            return "edge"
        if "firefox" in t:
            return "firefox"
        if "brave" in t:
            return "brave"
        return "desktop"
    if "chrome" in raw:
        return "chrome"
    if "msedge" in raw or raw == "edge":
        return "edge"
    if "firefox" in raw:
        return "firefox"
    if "brave" in raw:
        return "brave"
    if "code" == raw:
        return "code"
    return re.sub(r"[^a-z0-9_.-]+", "", raw)[:20] or "desktop"


def _is_browser_app(app_slug: str, win_title: str = "") -> bool:
    hay = f"{app_slug} {win_title}".lower()
    return any(bn in hay for bn in _BROWSER_NAMES)


def _extract_site_from_url(url: str) -> str:
    clean = str(url or "").strip()
    if not clean:
        return ""
    if "://" not in clean and re.match(r"^[a-z0-9.-]+\.[a-z]{2,}(?:/|$|:)", clean, re.IGNORECASE):
        clean = "https://" + clean
    try:
        host = (urlparse(clean).hostname or "").strip().lower()
    except Exception:
        return ""
    if not host:
        return ""
    if host.startswith("www."):
        host = host[4:]
    return host[:48]


def _infer_site_from_title(win_title: str) -> str:
    low = (win_title or "").lower()
    for needle, site in _TITLE_SITE_HINTS:
        if needle in low:
            return site
    return ""


def _read_browser_address_bar_url(hwnd: int) -> str:
    """Read live URL directly from Chrome/Edge/Brave/Firefox UIA address bar without CDP."""
    if not hwnd or sys.platform != "win32":
        return ""
    try:
        import uiautomation as auto  # type: ignore

        win = auto.ControlFromHandle(hwnd)
        if win is None:
            return ""
        # Bounded shallow search keeps latency <15ms
        queue: list[tuple[Any, int]] = [(win, 0)]
        visited = 0
        while queue and visited < 35:
            node, depth = queue.pop(0)
            visited += 1
            try:
                ctype = str(node.ControlTypeName or "")
                cname = str(node.Name or "").lower()
                if ctype == "EditControl" and any(k in cname for k in ("address", "location", "url", "search bar")):
                    vp = node.GetValuePattern()
                    val = str(vp.Value or "").strip() if vp is not None else ""
                    if val and ("." in val or val.startswith("http") or val.startswith("localhost")):
                        return val[:256]
                if depth < 5:
                    for ch in node.GetChildren()[:18]:
                        queue.append((ch, depth + 1))
            except Exception:
                continue
    except Exception:
        return ""
    return ""


def _classify_region(
    *,
    is_browser: bool,
    label: str,
    kind: str,
    automation_id: str,
    rel_bounds: tuple[int, int, int, int],
    win_w: int,
    win_h: int,
    site: str,
    dom_region: str = "",
) -> str:
    if dom_region:
        return dom_region
    lbl = (label or "").strip().lower()
    aid = (automation_id or "").strip().lower()
    rx, ry, rw, rh = rel_bounds
    _ = rw, rh
    if is_browser:
        # Distinguish browser's own window/toolbar chrome from website buttons
        if ry < 116 and (
            lbl in _BROWSER_CHROME_LABELS
            or any(lbl.startswith(p) for p in ("customize and control", "address and search", "close ", "tab ", "view site"))
            or any(k in aid for k in ("view_1000", "omnibox", "tab_", "toolbar"))
            or kind in ("TabItemControl", "TabItem")
            or ry < 82
        ):
            return "browser_chrome"
        if any(k in aid for k in ("movie_player", "ytp-", "player")) or (
            site == "youtube.com" and any(cue in lbl for cue in _VIDEO_PLAYER_CUES)
        ) or any(cue in lbl for cue in ("480p", "720p", "1080p", "playback speed", "theater mode", "miniplayer", "closed captions")):
            return "video_player"
        if ("search" in lbl or kind in ("Edit", "EditControl")) and ry < 190:
            return "search_bar"
        if ry < 185:
            return "page_header"
        if rx < max(180, int(win_w * 0.2)):
            return "sidebar"
        if ry > int(win_h * 0.88):
            return "footer"
        return "page_content"
    if ry < 42 and lbl in ("close", "minimize", "maximize", "restore"):
        return "window_chrome"
    if ry < 100:
        return "toolbar"
    if rx < max(180, int(win_w * 0.2)):
        return "sidebar"
    if ry > int(win_h * 0.88):
        return "footer"
    return "main_content"


def _build_origin_tag(app_slug: str, site: str, region: str) -> str:
    app_part = app_slug or "desktop"
    if region in ("browser_chrome", "window_chrome") or not site:
        return f"{app_part}|{region}"
    return f"{app_part}|{site}|{region}"


class _SnapshotCache:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.elements: dict[str, SegregatedElement] = {}
        self.window_title: str = ""
        self.app: str = ""
        self.ts: float = 0.0
        self.cdp_ws_url: str = ""
        self.canvas_rect: Optional[dict[str, int]] = None
        self.window_bounds: Optional[tuple[int, int, int, int]] = None
        self.last_sig: str = ""
        self.last_sig_ts: float = 0.0
        self.unchanged_streak: int = 0
        self.last_act_key: tuple[str, str] = ("", "")
        self.act_nochange_streak: int = 0
        self.global_nochange_streak: int = 0


_SNAPSHOT = _SnapshotCache()


def _classify_uia_role(role: str, label: str = "") -> str:
    clean = str(role or "").removesuffix("Control").strip()
    if clean in _UIA_CATEGORY_MAP:
        return _UIA_CATEGORY_MAP[clean]
    low = (clean + " " + label).lower()
    if any(k in low for k in ("input", "edit", "search", "textbox", "message ", "prompt")):
        return "inputs"
    if "button" in low:
        return "buttons"
    if "link" in low:
        return "links"
    return "text"


def _classify_ocr_hint(text: str) -> str:
    low = (text or "").strip().lower()
    if any(
        k in low
        for k in (
            "message ",
            "ask anything",
            "search...",
            "search ",
            "type a message",
            "enter prompt",
            "write a ",
            "email address",
            "password",
        )
    ):
        return "inputs"
    if low in ("send", "submit", "ok", "cancel", "save", "close", "apply", "next", "back", "log in", "sign in", "continue", "retry", "allow", "deny", "minimize", "maximize"):
        return "buttons"
    return "text"


def _dedupe_overlaps(items: list[SegregatedElement]) -> list[SegregatedElement]:
    out: list[SegregatedElement] = []

    def _same_spot(a: SegregatedElement, b: SegregatedElement) -> bool:
        ax, ay, aw, ah = a.bounds
        bx, by, bw, bh = b.bounds
        ix1, iy1 = max(ax, bx), max(ay, by)
        ix2, iy2 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
        if ix2 <= ix1 or iy2 <= iy1:
            return False
        inter = (ix2 - ix1) * (iy2 - iy1)
        return inter >= 0.65 * max(1, min(aw * ah, bw * bh))

    for item in items:
        if any(_same_spot(item, prev) and prev.label.lower() == item.label.lower() for prev in out):
            continue
        out.append(item)
    return out


def _assign_ids(items: list[SegregatedElement]) -> list[SegregatedElement]:
    counters = {cat: 0 for cat in CATEGORY_PREFIX}
    for it in items:
        cat = it.category if it.category in CATEGORY_PREFIX else "text"
        it.category = cat
        counters[cat] += 1
        it.id = f"{CATEGORY_PREFIX[cat]}{counters[cat]}"
    return items


def _detect_blockers(items: list[SegregatedElement]) -> list[str]:
    blob = " | ".join(it.label for it in items[:120] if it.label)
    blockers: list[str] = []
    if re.search(r"\b(?:captcha|recaptcha|hcaptcha|turnstile|verify you are human)\b", blob, re.IGNORECASE):
        blockers.append("captcha_detected")
    has_pw_input = any(
        it.category == "inputs" and ("password" in it.label.lower() or "password" in it.placeholder.lower() or it.meta.get("type") == "password")
        for it in items
    )
    if has_pw_input or (
        re.search(r"\b(?:sign\s+in|log\s+in)\b", blob, re.IGNORECASE)
        and re.search(r"\b(?:password|continue with google|create account|email)\b", blob, re.IGNORECASE)
    ):
        blockers.append("login_gate_detected")
    if re.search(r"\b(?:two[- ]?factor|2fa|verification code|enter otp)\b", blob, re.IGNORECASE):
        blockers.append("two_factor_gate_detected")
    return blockers


_CDP_NEG_CACHE_UNTIL = 0.0


def _probe_cdp_active_tab(timeout: float = 0.6, *, bypass_cache: bool = False) -> tuple[bool, Optional[dict[str, Any]]]:
    global _CDP_NEG_CACHE_UNTIL
    now = time.monotonic()
    if not bypass_cache and now < _CDP_NEG_CACHE_UNTIL:
        return False, None
    # Fast IPv4 TCP pre-check (40ms) avoids Windows urllib localhost/IPv6 ~600ms+ stall when CDP :9222 is closed.
    try:
        import socket as _sock
        from urllib.parse import urlparse

        parsed = urlparse(CDP_BASE_URL)
        host = parsed.hostname or "127.0.0.1"
        if host.lower() == "localhost":
            host = "127.0.0.1"
        port = int(parsed.port or 9222)
        with _sock.create_connection((host, port), timeout=0.04):
            pass
    except Exception:
        _CDP_NEG_CACHE_UNTIL = time.monotonic() + 3.0
        return False, None
    try:
        with urllib.request.urlopen(f"{CDP_BASE_URL}/json/list", timeout=timeout) as resp:
            tabs = json.loads(resp.read().decode("utf-8", errors="replace"))
        if not isinstance(tabs, list):
            return False, None
        pages = [t for t in tabs if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
        _CDP_NEG_CACHE_UNTIL = 0.0
        if not pages:
            return True, None
        return True, pages[0]
    except Exception:
        _CDP_NEG_CACHE_UNTIL = time.monotonic() + 2.0
        return False, None


async def _eval_cdp_dom_async(ws_url: str, timeout: float = 2.0) -> dict[str, Any]:
    import websockets  # type: ignore

    js = r"""(() => {
      const dpr = window.devicePixelRatio || 1;
      const topChrome = Math.max(0, window.outerHeight - window.innerHeight);
      const sx = window.screenX || 0;
      const sy = (window.screenY || 0) + topChrome;
      const selOf = (el) => {
        if (el.id) return '#' + CSS.escape(el.id);
        const dt = el.getAttribute('data-testid');
        if (dt) return `[data-testid="${dt.replace(/"/g, '\\"')}"]`;
        const al = el.getAttribute('aria-label');
        if (al) return `${el.tagName.toLowerCase()}[aria-label="${al.slice(0,40).replace(/"/g, '\\"')}"]`;
        const ph = el.getAttribute('placeholder');
        if (ph) return `${el.tagName.toLowerCase()}[placeholder="${ph.slice(0,40).replace(/"/g, '\\"')}"]`;
        const nm = el.getAttribute('name');
        if (nm) return `${el.tagName.toLowerCase()}[name="${nm.replace(/"/g, '\\"')}"]`;
        return el.tagName.toLowerCase();
      };
      const out = [];
      const nodes = document.querySelectorAll('button, input, textarea, select, a[href], [contenteditable="true"], [role="button"], [role="textbox"], [role="searchbox"], [role="link"], [role="tab"], [role="menuitem"]');
      for (const el of nodes) {
        if (out.length >= 120) break;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) continue;
        const st = getComputedStyle(el);
        if (st.visibility === 'hidden' || st.display === 'none' || parseFloat(st.opacity || '1') < 0.05) continue;
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        let cat = 'buttons';
        if (tag === 'input' && ['button','submit','reset','checkbox','radio'].includes((el.type||'').toLowerCase())) cat = 'buttons';
        else if (tag === 'textarea' || tag === 'input' || tag === 'select' || el.getAttribute('contenteditable') === 'true' || role === 'textbox' || role === 'searchbox') cat = 'inputs';
        else if (tag === 'a' || role === 'link') cat = 'links';
        else if (role === 'tab' || role === 'menuitem') cat = 'tabs_menus';
        const regionOf = (el) => {
          if (el.closest('#movie_player, .html5-video-player, .ytp-chrome-bottom, .ytp-settings-menu, .ytp-popup, [data-player]')) return 'video_player';
          if (el.closest('[role="dialog"], [aria-modal="true"], dialog, .modal')) return 'dialog_modal';
          if (el.closest('form[role="search"], #search-form, [role="search"]')) return 'search_bar';
          if (el.closest('header, [role="banner"], ytd-masthead, #masthead')) return 'page_header';
          if (el.closest('nav, [role="navigation"], aside, [role="complementary"], #guide, #secondary')) return 'sidebar';
          if (el.closest('footer, [role="contentinfo"]')) return 'footer';
          if (el.closest('main, [role="main"], #primary, article')) return 'main_content';
          return 'page_content';
        };
        const svgTitle = el.querySelector('svg title')?.textContent || '';
        const useRef = el.querySelector('svg use')?.getAttribute('href') || el.querySelector('svg use')?.getAttribute('xlink:href') || '';
        const imgAlt = el.querySelector('img[alt]')?.getAttribute('alt') || '';
        const dataTestId = el.getAttribute('data-testid') || '';
        const hintParts = [
          el.getAttribute('aria-label'),
          el.getAttribute('placeholder'),
          el.innerText,
          el.value,
          el.getAttribute('title'),
          svgTitle,
          imgAlt,
          dataTestId ? dataTestId.replace(/[-_]+/g, ' ') : '',
          useRef ? useRef.replace(/^#/, '').replace(/[-_]+/g, ' ') : '',
        ].map(s => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        const label = (hintParts[0] || '').slice(0, 100);
        const isPwd = (el.type || '').toLowerCase() === 'password' || /password/i.test(el.getAttribute('autocomplete') || '');
        const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || el.getAttribute('contenteditable') === 'true';
        const rawVal = isEditable
          ? (tag === 'select' ? (el.options?.[el.selectedIndex]?.text || '') : (el.getAttribute('contenteditable') === 'true' ? el.innerText : el.value))
          : '';
        const cleanVal = rawVal ? (isPwd ? '<redacted>' : String(rawVal).replace(/\s+/g, ' ').trim().slice(0, 80)) : '';
        const ariaChk = el.getAttribute('aria-checked');
        const checkedVal = (['checkbox', 'radio'].includes((el.type || '').toLowerCase()) ? Boolean(el.checked)
          : (ariaChk === 'true' ? true : (ariaChk === 'false' ? false : (ariaChk === 'mixed' ? 'indeterminate' : null))));
        const ariaSel = el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true';
        const ariaExp = el.getAttribute('aria-expanded');
        const expandedVal = ariaExp === 'true' ? true : (ariaExp === 'false' ? false : null);
        const parentHost = el.parentElement?.closest('tr, [role="row"], fieldset, [role="group"], [role="listitem"], article, li, [role="dialog"], section[aria-label]');
        const parentLbl = parentHost
          ? (parentHost.getAttribute('aria-label') || parentHost.querySelector('legend, h1, h2, h3, h4')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 56)
          : '';
        const titleAttr = (el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const shortcutAttr = (el.getAttribute('aria-keyshortcuts') || el.getAttribute('accesskey') || '').trim().slice(0, 32);
        out.push({
          cat, kind: tag + (el.type ? `[${el.type}]` : (role ? `[${role}]` : '')),
          label,
          placeholder: (el.getAttribute('placeholder') || '').slice(0, 60),
          selector: selOf(el),
          region: regionOf(el),
          x: Math.round((sx + r.left) * dpr),
          y: Math.round((sy + r.top) * dpr),
          w: Math.round(r.width * dpr),
          h: Math.round(r.height * dpr),
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          readonly: Boolean(el.readOnly || el.getAttribute('aria-readonly') === 'true'),
          focused: document.activeElement === el,
          is_password: isPwd,
          value: cleanVal,
          checked: checkedVal,
          selected: ariaSel,
          expanded: expandedVal,
          help_text: (titleAttr && titleAttr.toLowerCase() !== label.toLowerCase()) ? titleAttr : '',
          shortcut: shortcutAttr,
          parent_label: (parentLbl && parentLbl !== label) ? parentLbl : '',
          type: (el.type || '').toLowerCase()
        });
      }
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const scrollPct = maxScroll > 8 ? Math.round((window.scrollY / maxScroll) * 1000) / 10 : null;
      return { title: document.title, url: location.href, scroll_pct: scrollPct, items: out };
    })()"""
    async with websockets.connect(ws_url, open_timeout=timeout, close_timeout=0.5, max_size=4 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate", "params": {"expression": js, "returnByValue": True}}))
        raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
    data = json.loads(raw)
    val = ((data.get("result") or {}).get("result") or {}).get("value")
    return val if isinstance(val, dict) else {}


def _run_cdp_dom_sync(ws_url: str) -> dict[str, Any]:
    try:
        try:
            asyncio.get_running_loop()
            holder: list[dict[str, Any]] = []
            t = threading.Thread(target=lambda: holder.append(asyncio.run(_eval_cdp_dom_async(ws_url))), daemon=True)
            t.start()
            t.join(timeout=3.0)
            return holder[0] if holder else {}
        except RuntimeError:
            return asyncio.run(_eval_cdp_dom_async(ws_url))
    except Exception as exc:
        logger.debug("CDP DOM query failed cleanly: %s", exc)
        return {}


async def _cdp_fill_selector_async(ws_url: str, selector: str, text: str, press_enter: bool) -> dict[str, Any]:
    import websockets  # type: ignore

    js = f"""(() => {{
      const el = document.querySelector({json.dumps(selector)});
      if (!el) return {{ ok: false, error: 'selector_not_found' }};
      el.scrollIntoView({{ block: 'center', inline: 'center' }});
      el.focus();
      if (el.getAttribute('contenteditable') === 'true') {{
        el.textContent = {json.dumps(text)};
        el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: {json.dumps(text)} }}));
      }} else {{
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, {json.dumps(text)});
        else el.value = {json.dumps(text)};
        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
        el.dispatchEvent(new Event('change', {{ bubbles: true }}));
      }}
      if ({'true' if press_enter else 'false'}) {{
        for (const tp of ['keydown', 'keypress', 'keyup']) {{
          el.dispatchEvent(new KeyboardEvent(tp, {{ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }}));
        }}
      }}
      return {{ ok: true, tag: el.tagName, valueLen: String(el.value ?? el.textContent ?? '').length }};
    }})()"""
    async with websockets.connect(ws_url, open_timeout=1.5, close_timeout=0.5) as ws:
        await ws.send(json.dumps({"id": 2, "method": "Runtime.evaluate", "params": {"expression": js, "returnByValue": True}}))
        raw = await asyncio.wait_for(ws.recv(), timeout=2.0)
    data = json.loads(raw)
    val = ((data.get("result") or {}).get("result") or {}).get("value")
    return val if isinstance(val, dict) else {"ok": False, "error": "empty_cdp_response"}


def _get_optional_icon_yolo() -> tuple[Any, str]:
    """Lazily load optional local OmniParser/YOLO icon detector weights if present."""
    with _ICON_MODEL_LOCK:
        if _ICON_MODEL_CACHE["checked"]:
            return _ICON_MODEL_CACHE["model"], _ICON_MODEL_CACHE["path"]
        _ICON_MODEL_CACHE["checked"] = True
        candidates: list[Path] = []
        env_path = str(os.environ.get("LOBO_ICON_DETECT_MODEL") or "").strip()
        if env_path:
            candidates.append(Path(env_path))
        omni_dir = REPO_ROOT / "agentic-mode" / "models" / "omniparser"
        candidates.extend([
            omni_dir / "icon_detect.pt",
            omni_dir / "icon_detect.onnx",
            omni_dir / "model.pt",
            omni_dir / "model.onnx",
        ])
        chosen = next((p for p in candidates if p.is_file()), None)
        if chosen is None:
            return None, ""
        try:
            from ultralytics import YOLO  # type: ignore

            model = YOLO(str(chosen))
            _ICON_MODEL_CACHE["model"] = model
            _ICON_MODEL_CACHE["path"] = str(chosen)
            logger.info("Loaded optional local icon detector: %s", chosen)
            return model, str(chosen)
        except Exception as exc:
            logger.debug("Optional YOLO icon detector unavailable (%s): %s", chosen, exc)
            return None, ""


def _box_iou_ratio(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    if aw <= 0 or ah <= 0 or bw <= 0 or bh <= 0:
        return 0.0
    ix1, iy1 = max(ax, bx), max(ay, by)
    ix2, iy2 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = float(iw * ih)
    if inter <= 0.0:
        return 0.0
    return inter / max(1.0, min(float(aw * ah), float(bw * bh)))


def _detect_visual_icons_cv(
    img: Any,
    *,
    existing_boxes: list[tuple[int, int, int, int]],
    scale_back_x: float = 1.0,
    scale_back_y: float = 1.0,
    max_add: int = 36,
    min_dim: int = 14,
    max_dim: int = 72,
) -> list[tuple[int, int, int, int, str]]:
    """Zero-weight OpenCV contour detector for small unlabeled icon buttons (gear, send, trash, SVG icons)."""
    if img is None:
        return []
    try:
        import cv2  # type: ignore
        import numpy as np  # type: ignore

        rgb = np.array(img.convert("RGB"))
        h, w = rgb.shape[:2]
        if w < 40 or h < 40:
            return []
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        # Edge map captures crisp monochrome/SVG icons on both light and dark UIs
        edges = cv2.Canny(gray, 55, 160)
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
        closed = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel, iterations=1)
        dilated = cv2.dilate(closed, kernel, iterations=1)
        contours, _ = cv2.findContours(dilated, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

        cands: list[tuple[float, int, int, int, int]] = []
        for cnt in contours:
            x, y, bw, bh = cv2.boundingRect(cnt)
            # Map dimensions back to original unscaled window pixels for consistent icon filtering
            ow = bw * scale_back_x
            oh = bh * scale_back_y
            if ow < min_dim or oh < min_dim or ow > max_dim or oh > max_dim:
                continue
            aspect = ow / max(1.0, oh)
            if aspect < 0.45 or aspect > 2.2:
                continue
            roi_edges = edges[y : y + bh, x : x + bw]
            edge_density = float(np.count_nonzero(roi_edges)) / max(1.0, float(bw * bh))
            # Skip solid blank boxes and flat horizontal dividers
            if edge_density < 0.04 or edge_density > 0.65:
                continue
            rx = int(round(x * scale_back_x))
            ry = int(round(y * scale_back_y))
            rw = max(1, int(round(ow)))
            rh = max(1, int(round(oh)))
            box = (rx, ry, rw, rh)
            if any(_box_iou_ratio(box, eb) > 0.45 for eb in existing_boxes):
                continue
            # Prefer compact square-ish icons with clear edge detail
            score = edge_density * (1.0 - min(0.6, abs(1.0 - aspect) * 0.4))
            cands.append((score, rx, ry, rw, rh))

        cands.sort(key=lambda t: (-t[0], t[2], t[1]))
        chosen: list[tuple[int, int, int, int, str]] = []
        for _, rx, ry, rw, rh in cands:
            box = (rx, ry, rw, rh)
            if any(_box_iou_ratio(box, (cx, cy, cw, ch)) > 0.35 for cx, cy, cw, ch, _ in chosen):
                continue
            chosen.append((rx, ry, rw, rh, "icon_cv"))
            if len(chosen) >= max_add:
                break
        return chosen
    except Exception as exc:
        logger.debug("OpenCV icon detection skipped: %s", exc)
        return []


def _detect_visual_icons(
    img: Any,
    *,
    existing_boxes: list[tuple[int, int, int, int]],
    scale_back_x: float = 1.0,
    scale_back_y: float = 1.0,
    max_add: int = 36,
) -> tuple[list[tuple[int, int, int, int, str]], str]:
    """Detect unlabeled interactive icons via optional OmniParser YOLO model or OpenCV fallback."""
    if img is None:
        return [], "none"
    model, _ = _get_optional_icon_yolo()
    if model is not None:
        try:
            preds = model.predict(img, conf=0.22, iou=0.45, verbose=False, max_det=80)
            out: list[tuple[int, int, int, int, str]] = []
            for pred in preds or []:
                boxes = getattr(pred, "boxes", None)
                if boxes is None:
                    continue
                for xyxy in boxes.xyxy.tolist():
                    x1, y1, x2, y2 = (float(v) for v in xyxy[:4])
                    rx = max(0, int(round(x1 * scale_back_x)))
                    ry = max(0, int(round(y1 * scale_back_y)))
                    rw = max(1, int(round((x2 - x1) * scale_back_x)))
                    rh = max(1, int(round((y2 - y1) * scale_back_y)))
                    if rw < 10 or rh < 10 or (rw > 320 and rh > 220):
                        continue
                    box = (rx, ry, rw, rh)
                    if any(_box_iou_ratio(box, eb) > 0.5 for eb in existing_boxes):
                        continue
                    if any(_box_iou_ratio(box, (cx, cy, cw, ch)) > 0.45 for cx, cy, cw, ch, _ in out):
                        continue
                    out.append((rx, ry, rw, rh, "icon_yolo"))
                    if len(out) >= max_add:
                        return out, "yolo"
            if out:
                return out, "yolo"
        except Exception as exc:
            logger.debug("YOLO icon detection failed, using OpenCV fallback: %s", exc)
    return (
        _detect_visual_icons_cv(
            img,
            existing_boxes=existing_boxes,
            scale_back_x=scale_back_x,
            scale_back_y=scale_back_y,
            max_add=max_add,
        ),
        "opencv",
    )


def _detect_canvas_rect(
    img: Any,
    *,
    origin_x: int,
    origin_y: int,
    win_w: int,
    win_h: int,
) -> Optional[dict[str, int]]:
    """Detect the largest low-variance interactive interior canvas (Paint, Figma, video player, editor)."""
    if img is None or win_w < 260 or win_h < 200:
        return None
    try:
        import cv2  # type: ignore
        import numpy as np  # type: ignore

        tw, th = 240, max(120, min(200, int(round(240.0 * win_h / max(1, win_w)))))
        rgb = np.array(img.convert("RGB").resize((tw, th)))
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        # Local variance mask identifies uniform drawing/stage surfaces (light or dark)
        mean = cv2.blur(gray.astype(np.float32), (7, 7))
        sq_mean = cv2.blur((gray.astype(np.float32) ** 2), (7, 7))
        std = np.sqrt(np.maximum(0.0, sq_mean - mean ** 2))
        flat = (std < 9.0).astype(np.uint8) * 255
        # Exclude top titlebar/ribbon strip (~12%) and tiny window border (~2%)
        top_cut = max(1, int(th * 0.12))
        bot_cut = max(1, int(th * 0.03))
        side_cut = max(1, int(tw * 0.02))

        def _mask_edges(mask: Any) -> Any:
            m = mask.copy()
            m[:top_cut, :] = 0
            m[th - bot_cut :, :] = 0
            m[:, :side_cut] = 0
            m[:, tw - side_cut :] = 0
            return m

        def _best_rect(mask: Any, min_frac: float, penalize_walls: bool) -> Optional[tuple[float, tuple[int, int, int, int]]]:
            num_labels, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=4)
            best_sc = 0.0
            best_b: Optional[tuple[int, int, int, int]] = None
            min_a = int(tw * th * min_frac)
            for lbl in range(1, num_labels):
                x, y, bw, bh, area = (int(stats[lbl, k]) for k in range(5))
                if area < min_a or bw < tw * 0.25 or bh < th * 0.22:
                    continue
                fill_ratio = float(area) / max(1.0, float(bw * bh))
                if fill_ratio < 0.65:
                    continue
                sc = float(area) * fill_ratio
                if penalize_walls:
                    touches = (
                        int(x <= side_cut + 2)
                        + int(x + bw >= tw - side_cut - 2)
                        + int(y + bh >= th - bot_cut - 2)
                    )
                    if touches >= 2:
                        sc *= 0.28
                if sc > best_sc:
                    best_sc = sc
                    best_b = (x, y, bw, bh)
            return (best_sc, best_b) if best_b is not None else None

        # Pass 1: Prefer an interior light/white sheet/artboard (dark-mode Paint, Photoshop, Word, PDF, Figma).
        # Avoid false hit when the entire window is already bright (require mean frame < 190).
        best_box: Optional[tuple[int, int, int, int]] = None
        if float(gray[top_cut : th - bot_cut, side_cut : tw - side_cut].mean()) < 185.0:
            bright_sheet = _mask_edges(((gray >= 195) & (std < 12.0)).astype(np.uint8) * 255)
            cand_light = _best_rect(bright_sheet, min_frac=0.10, penalize_walls=False)
            if cand_light is not None:
                best_box = cand_light[1]

        # Pass 2: General low-variance uniform stage/canvas, penalizing wall-hugging outer backdrops.
        if best_box is None:
            flat = _mask_edges((std < 9.0).astype(np.uint8) * 255)
            cand_flat = _best_rect(flat, min_frac=0.14, penalize_walls=True)
            if cand_flat is not None:
                best_box = cand_flat[1]
        if best_box is None:
            return None
        bx, by, bw, bh = best_box
        sx = win_w / float(tw)
        sy = win_h / float(th)
        left = origin_x + int(round(bx * sx))
        top = origin_y + int(round(by * sy))
        rw = max(1, int(round(bw * sx)))
        rh = max(1, int(round(bh * sy)))
        return {
            "left": left,
            "top": top,
            "right": left + rw,
            "bottom": top + rh,
            "width": rw,
            "height": rh,
        }
    except Exception as exc:
        logger.debug("canvas_rect detection skipped: %s", exc)
        return None


def _draw_coordinate_grid(
    draw: Any,
    width: int,
    height: int,
    *,
    origin_x: int = 0,
    origin_y: int = 0,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    pixel_labels: bool = False,
) -> None:
    """Draw a subtle 10x10 coordinate ruler (0..1000 norm or true absolute pixels when zoomed)."""
    grid_color = (148, 163, 184)
    major_color = (56, 189, 248)
    for step in range(1, 10):
        frac = step / 10.0
        gx = int(round(width * frac))
        gy = int(round(height * frac))
        col = major_color if step == 5 else grid_color
        # Vertical dashed line
        for y in range(26, height, 10):
            draw.line([(gx, y), (gx, min(height, y + 4))], fill=col, width=1)
        # Horizontal dashed line
        for x in range(0, width, 10):
            draw.line([(x, gy), (min(width, x + 4), gy)], fill=col, width=1)
        x_label = str(int(round(origin_x + gx * scale_x))) if pixel_labels else str(step * 100)
        y_label = str(int(round(origin_y + gy * scale_y))) if pixel_labels else str(step * 100)
        tx = max(2, min(width - 36, gx - 12))
        ty = max(24, min(height - 14, gy - 7))
        draw.rectangle([tx - 1, 24, tx + len(x_label) * 6 + 4, 37], fill=(15, 23, 42))
        draw.text((tx + 2, 26), x_label, fill=(56, 189, 248))
        draw.rectangle([2, ty - 1, len(y_label) * 6 + 7, ty + 12], fill=(15, 23, 42))
        draw.text((5, ty + 1), y_label, fill=(56, 189, 248))


def _annotate_segregated_image(
    img: Any,
    items: list[SegregatedElement],
    out_path: Path,
    *,
    show_grid: bool = False,
    origin_x: int = 0,
    origin_y: int = 0,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    pixel_labels: bool = False,
    canvas_rect: Optional[dict[str, int]] = None,
) -> Optional[str]:
    try:
        from PIL import ImageDraw

        canvas = img.convert("RGB").copy()
        draw = ImageDraw.Draw(canvas)
        cw, ch = canvas.size
        if show_grid:
            _draw_coordinate_grid(
                draw,
                cw,
                ch,
                origin_x=origin_x,
                origin_y=origin_y,
                scale_x=scale_x,
                scale_y=scale_y,
                pixel_labels=pixel_labels,
            )
        if canvas_rect:
            cx1 = max(0, int(round((canvas_rect["left"] - origin_x) / max(0.01, scale_x))))
            cy1 = max(0, int(round((canvas_rect["top"] - origin_y) / max(0.01, scale_y))))
            cx2 = min(cw - 1, int(round((canvas_rect["right"] - origin_x) / max(0.01, scale_x))))
            cy2 = min(ch - 1, int(round((canvas_rect["bottom"] - origin_y) / max(0.01, scale_y))))
            if cx2 > cx1 + 20 and cy2 > cy1 + 20:
                draw.rectangle([cx1, cy1, cx2, cy2], outline=(14, 165, 233), width=2)
        for it in items[:110]:
            color = CATEGORY_COLORS.get(it.category, (202, 138, 4))
            rx, ry, rw, rh = it.meta.get("rel_bounds", it.bounds)
            draw.rectangle([rx, ry, rx + rw, ry + rh], outline=color, width=2)
            tag = it.id
            tw = max(18, len(tag) * 7 + 6)
            ty = max(0, ry - 14)
            draw.rectangle([rx, ty, rx + tw, ty + 14], fill=color)
            draw.text((rx + 3, ty + 1), tag, fill=(255, 255, 255))
        # Compact color legend bar at top-left
        lx = 6
        for cat, col in CATEGORY_COLORS.items():
            label = f"{CATEGORY_PREFIX[cat]}={cat}"
            lw = len(label) * 7 + 10
            draw.rectangle([lx, 6, lx + lw, 22], fill=col)
            draw.text((lx + 4, 8), label, fill=(255, 255, 255))
            lx += lw + 4
        out_path.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(out_path, format="PNG")
        return str(out_path)
    except Exception as exc:
        logger.debug("Annotated UI capture save failed: %s", exc)
        return None


def _capture_screen_gray_frame(
    region: Optional[tuple[int, int, int, int]] = None,
) -> tuple[str, str, Any, tuple[int, int, int, int]]:
    """Capture (active_window_title, sha256_digest, grayscale_thumb_array, screen_bounds)."""
    title = ""
    digest = ""
    gray_arr: Any = None
    bounds = (0, 0, 0, 0)
    try:
        from windows_cua_backend import _capture_screen_region, _enum_visible_windows

        wins = _enum_visible_windows()
        if wins:
            title = str(wins[0].get("title") or "")
        img, ox, oy, fw, fh = _capture_screen_region(region)
        bounds = (int(ox), int(oy), int(fw), int(fh))
        if img is not None:
            thumb_small = img.convert("L").resize((96, 54))
            digest = hashlib.sha256(thumb_small.tobytes()).hexdigest()[:16]
            try:
                import numpy as np  # type: ignore

                gray_arr = np.array(img.convert("L").resize((320, 180)), dtype=np.int16)
            except Exception:
                gray_arr = thumb_small
    except Exception:
        pass
    return title, digest, gray_arr, bounds


def _compute_visual_diff(
    before_gray: Any,
    after_gray: Any,
    bounds: tuple[int, int, int, int],
    *,
    pixel_thresh: int = 18,
) -> tuple[bool, float, Optional[list[int]]]:
    """Compute local pixel-diff (changed, changed_ratio, changed_bbox in abs screen px) in ~5ms."""
    if before_gray is None or after_gray is None:
        return False, 0.0, None
    try:
        import numpy as np  # type: ignore

        if isinstance(before_gray, np.ndarray) and isinstance(after_gray, np.ndarray) and before_gray.shape == after_gray.shape:
            diff = np.abs(after_gray - before_gray)
            mask = diff > pixel_thresh
            total = float(mask.size)
            changed_px = int(np.count_nonzero(mask))
            if changed_px <= 0:
                return False, 0.0, None
            ratio = round(changed_px / max(1.0, total), 5)
            ys, xs = np.nonzero(mask)
            h, w = mask.shape[:2]
            ox, oy, fw, fh = bounds
            if fw > 0 and fh > 0:
                sx = fw / float(w)
                sy = fh / float(h)
                bbox = [
                    ox + int(round(int(xs.min()) * sx)),
                    oy + int(round(int(ys.min()) * sy)),
                    ox + int(round((int(xs.max()) + 1) * sx)),
                    oy + int(round((int(ys.max()) + 1) * sy)),
                ]
            else:
                bbox = [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]
            # Require either >= 0.04% pixels or a small localized stroke/menu change (>= 4 cells)
            return (changed_px >= 4 or ratio >= 0.0004), ratio, bbox
    except Exception:
        pass
    try:
        if before_gray.tobytes() != after_gray.tobytes():
            return True, 0.01, None
    except Exception:
        pass
    return False, 0.0, None


def _screen_digest(region: Optional[tuple[int, int, int, int]] = None) -> tuple[str, str]:
    """Return (active_window_title, small_grayscale_sha256) for honest post-action verification."""
    title, digest, *_ = _capture_screen_gray_frame(region)
    return title, digest


def _inspect_single_window(
    target_win: Optional[dict[str, Any]],
    *,
    clean_filter: str,
    clean_query: str,
    include_dom: bool,
    force_full_screen: bool,
    detect_icons: bool = False,
) -> dict[str, Any]:
    region = None
    app_name = ""
    win_title = "Desktop"
    hwnd = 0
    pid = 0
    if target_win is not None:
        b = target_win.get("bounds")
        if not force_full_screen and b:
            region = (int(b[0]), int(b[1]), int(b[2]), int(b[3]))
        app_name = str(target_win.get("app") or "")
        win_title = str(target_win.get("title") or "")
        hwnd = int(target_win.get("window_id") or 0)
        pid = int(target_win.get("pid") or 0)

    app_slug = _normalize_app_name(app_name, win_title)
    is_browser = _is_browser_app(app_slug, win_title)

    from windows_cua_backend import (
        Win32ComputerUseBackend,
        _capture_screen_region,
        _extract_winrt_ocr_elements,
    )

    capture_error = ""
    img = None
    ox, oy, width, height = 0, 0, 1920, 1080
    if sys.platform == "win32":
        try:
            img, ox, oy, width, height = _capture_screen_region(region)
        except Exception as exc:
            capture_error = str(exc)
            img = None

    raw_items: list[SegregatedElement] = []
    uia_count = 0
    dom_count = 0
    ocr_count = 0
    cdp_open = False
    cdp_ws_url = ""
    live_url = ""
    site = ""

    scroll_pct: Optional[float] = None
    # 1. Chrome CDP DOM (only for actual browser windows or explicit chrome_dom filter)
    if (include_dom and is_browser) or clean_filter == "chrome_dom":
        if clean_filter == "chrome_dom":
            global _CDP_NEG_CACHE_UNTIL
            _CDP_NEG_CACHE_UNTIL = 0.0
        cdp_open, tab = _probe_cdp_active_tab()
        if tab and (clean_filter == "chrome_dom" or is_browser):
            cdp_ws_url = str(tab.get("webSocketDebuggerUrl") or "")
            live_url = str(tab.get("url") or "")
            site = _extract_site_from_url(live_url) or _infer_site_from_title(str(tab.get("title") or win_title))
            dom_data = _run_cdp_dom_sync(cdp_ws_url)
            if dom_data.get("scroll_pct") is not None:
                try:
                    scroll_pct = float(dom_data["scroll_pct"])
                except Exception:
                    pass
            if not live_url:
                live_url = str(dom_data.get("url") or "")
            if not site:
                site = _extract_site_from_url(live_url) or _infer_site_from_title(str(dom_data.get("title") or win_title))
            for it in dom_data.get("items") or []:
                x, y, rw, rh = int(it["x"]), int(it["y"]), int(it["w"]), int(it["h"])
                rel = (max(0, x - ox), max(0, y - oy), rw, rh)
                lbl = str(it.get("label") or it.get("placeholder") or "")
                dom_reg = _classify_region(
                    is_browser=True,
                    label=lbl,
                    kind=str(it.get("kind") or "dom"),
                    automation_id="",
                    rel_bounds=rel,
                    win_w=width,
                    win_h=height,
                    site=site,
                    dom_region=str(it.get("region") or ""),
                )
                dom_app = app_slug if is_browser else "chrome"
                dmeta: dict[str, Any] = {"rel_bounds": rel, "type": it.get("type", "")}
                for mk in ("focused", "readonly", "value", "is_password", "checked", "selected", "expanded", "help_text", "shortcut", "parent_label"):
                    mv = it.get(mk)
                    if mv not in (None, "", False) or (mk in ("checked", "expanded") and mv is False):
                        dmeta[mk] = mv
                raw_items.append(
                    SegregatedElement(
                        id="",
                        category=str(it.get("cat") or "buttons"),
                        kind=str(it.get("kind") or "dom"),
                        label=lbl,
                        center=(x + rw // 2, y + rh // 2),
                        bounds=(x, y, rw, rh),
                        source="cdp_dom",
                        enabled=not bool(it.get("disabled")),
                        selector=str(it.get("selector") or ""),
                        placeholder=str(it.get("placeholder") or ""),
                        app=dom_app,
                        site=site,
                        region=dom_reg,
                        origin=_build_origin_tag(dom_app, site, dom_reg),
                        meta=dmeta,
                    )
                )
                dom_count += 1

    # Zero-CDP live website URL detection directly from browser address bar UIA ValuePattern
    if is_browser and not live_url and hwnd:
        live_url = _read_browser_address_bar_url(hwnd)
    if is_browser and not site:
        site = _extract_site_from_url(live_url) or _infer_site_from_title(win_title)

    # 2. Windows UI Automation walk
    if clean_filter != "chrome_dom" and hwnd and sys.platform == "win32":
        backend = Win32ComputerUseBackend()
        uia_els, _ = backend._walk_uia_elements(
            hwnd,
            origin_x=ox,
            origin_y=oy,
            width=width,
            height=height,
            app_name=app_name,
            pid=pid,
        )
        if scroll_pct is None and getattr(backend, "_last_uia_scroll_pct", None) is not None:
            scroll_pct = float(backend._last_uia_scroll_pct)
        for el in uia_els:
            rx, ry, rw, rh = (int(v) for v in el.bounds)
            ax, ay = ox + rx, oy + ry
            cx, cy = el.attributes.get("abs_center", (ax + rw // 2, ay + rh // 2))
            aid = str(el.attributes.get("automation_id") or "")
            cat = _classify_uia_role(el.role, el.label)
            el_reg = _classify_region(
                is_browser=is_browser,
                label=el.label,
                kind=el.role,
                automation_id=aid,
                rel_bounds=(rx, ry, rw, rh),
                win_w=width,
                win_h=height,
                site=site,
            )
            umeta: dict[str, Any] = {"rel_bounds": (rx, ry, rw, rh), "automation_id": aid}
            for mk in ("focused", "readonly", "value", "is_password", "checked", "selected", "expanded", "help_text", "shortcut", "parent_label"):
                mv = el.attributes.get(mk)
                if mv not in (None, "", False) or (mk in ("checked", "expanded") and mv is False):
                    umeta[mk] = mv
            raw_items.append(
                SegregatedElement(
                    id="",
                    category=cat,
                    kind=el.role,
                    label=el.label,
                    center=(int(cx), int(cy)),
                    bounds=(ax, ay, rw, rh),
                    source="uia",
                    enabled=el.attributes.get("enabled", True) is not False,
                    app=app_slug,
                    site=site if el_reg != "browser_chrome" else "",
                    region=el_reg,
                    origin=_build_origin_tag(app_slug, site, el_reg),
                    meta=umeta,
                )
            )
            uia_count += 1

    # 3. Offline WinRT OCR fallback whenever UIA+DOM is sparse, text requested, or query found no UIA/DOM match
    need_ocr = (
        img is not None
        and (
            (uia_count + dom_count) < 16
            or clean_filter == "text"
            or (
                clean_query
                and not any(clean_query in (i.label + " " + i.placeholder + " " + i.selector + " " + i.origin).lower() for i in raw_items)
            )
        )
    )
    if need_ocr and img is not None:
        ocr_els = _extract_winrt_ocr_elements(
            img,
            origin_x=ox,
            origin_y=oy,
            app_name=app_name or "Desktop",
            pid=pid,
            hwnd=hwnd,
            seq=int(time.time()) % 10000,
            start_idx=1,
            existing_boxes=[tuple(it.meta.get("rel_bounds", (0, 0, 0, 0))) for it in raw_items],
            max_add=90,
        )
        if not ocr_els and region is not None and (width < 260 or height < 160):
            try:
                full_img, fx, fy, fw, fh = _capture_screen_region(None)
                if full_img is not None:
                    img, ox, oy, width, height = full_img, fx, fy, fw, fh
                    ocr_els = _extract_winrt_ocr_elements(
                        img,
                        origin_x=ox,
                        origin_y=oy,
                        app_name=app_name or "Desktop",
                        pid=pid,
                        hwnd=hwnd,
                        seq=int(time.time()) % 10000,
                        start_idx=1,
                        existing_boxes=[],
                        max_add=90,
                    )
            except Exception as exc:
                if not capture_error:
                    capture_error = str(exc)
        for el in ocr_els:
            rx, ry, rw, rh = (int(v) for v in el.bounds)
            ax, ay = ox + rx, oy + ry
            cx, cy = el.attributes.get("abs_center", (ax + rw // 2, ay + rh // 2))
            cat = _classify_ocr_hint(el.label)
            el_reg = _classify_region(
                is_browser=is_browser,
                label=el.label,
                kind="OcrText",
                automation_id="",
                rel_bounds=(rx, ry, rw, rh),
                win_w=width,
                win_h=height,
                site=site,
            )
            raw_items.append(
                SegregatedElement(
                    id="",
                    category=cat,
                    kind="OcrText",
                    label=el.label,
                    center=(int(cx), int(cy)),
                    bounds=(ax, ay, rw, rh),
                    source="winrt_ocr",
                    app=app_slug,
                    site=site if el_reg != "browser_chrome" else "",
                    region=el_reg,
                    origin=_build_origin_tag(app_slug, site, el_reg),
                    meta={"rel_bounds": (rx, ry, rw, rh)},
                )
            )
            ocr_count += 1

    # 4. Visual icon detector (optional OmniParser YOLO or zero-weight OpenCV contours)
    icon_count = 0
    icon_engine = "none"
    need_icons = (
        img is not None
        and (
            detect_icons
            or clean_filter in ("icons", "all")
            or (clean_filter != "summary" and (uia_count + dom_count) < 20)
        )
    )
    if need_icons and img is not None:
        detected_icons, icon_engine = _detect_visual_icons(
            img,
            existing_boxes=[tuple(it.meta.get("rel_bounds", (0, 0, 0, 0))) for it in raw_items],
            max_add=32,
        )
        for rx, ry, rw, rh, ic_kind in detected_icons:
            ax, ay = ox + rx, oy + ry
            cx, cy = ax + rw // 2, ay + rh // 2
            el_reg = _classify_region(
                is_browser=is_browser,
                label="icon",
                kind=ic_kind,
                automation_id="",
                rel_bounds=(rx, ry, rw, rh),
                win_w=width,
                win_h=height,
                site=site,
            )
            raw_items.append(
                SegregatedElement(
                    id="",
                    category="icons",
                    kind=ic_kind,
                    label=f"icon@{el_reg}",
                    center=(int(cx), int(cy)),
                    bounds=(ax, ay, rw, rh),
                    source="icon_detect",
                    app=app_slug,
                    site=site if el_reg != "browser_chrome" else "",
                    region=el_reg,
                    origin=_build_origin_tag(app_slug, site, el_reg),
                    meta={"rel_bounds": (rx, ry, rw, rh)},
                )
            )
            icon_count += 1

    canvas_rect = _detect_canvas_rect(img, origin_x=ox, origin_y=oy, win_w=width, win_h=height)

    return {
        "items": raw_items,
        "img": img,
        "ox": ox,
        "oy": oy,
        "width": width,
        "height": height,
        "app_name": app_name,
        "app_slug": app_slug,
        "win_title": win_title,
        "site": site,
        "url": live_url,
        "uia_count": uia_count,
        "dom_count": dom_count,
        "ocr_count": ocr_count,
        "icon_count": icon_count,
        "icon_engine": icon_engine,
        "canvas_rect": canvas_rect,
        "scroll_pct": scroll_pct,
        "cdp_open": cdp_open,
        "cdp_ws_url": cdp_ws_url,
        "capture_error": capture_error,
    }


def _resolve_crop_box(
    crop_rect: Any,
    *,
    ox: int,
    oy: int,
    win_w: int,
    win_h: int,
    crop_norm: bool = False,
) -> Optional[tuple[int, int, int, int]]:
    """Resolve crop_rect=[x1,y1,x2,y2] (abs px, window 0..1 fraction, or 0..1000 norm) to relative box."""
    if not isinstance(crop_rect, (list, tuple)) or len(crop_rect) < 4:
        return None
    try:
        x1, y1, x2, y2 = (float(v) for v in crop_rect[:4])
    except Exception:
        return None
    if max(abs(x1), abs(y1), abs(x2), abs(y2)) <= 1.01 and (x2 > x1) and (y2 > y1):
        rx1, ry1 = int(round(x1 * win_w)), int(round(y1 * win_h))
        rx2, ry2 = int(round(x2 * win_w)), int(round(y2 * win_h))
    elif crop_norm:
        rx1, ry1 = int(round(x1 / 1000.0 * win_w)), int(round(y1 / 1000.0 * win_h))
        rx2, ry2 = int(round(x2 / 1000.0 * win_w)), int(round(y2 / 1000.0 * win_h))
    else:
        # Support either window-relative or absolute screen coords cleanly
        if x1 >= ox and y1 >= oy and x2 <= ox + win_w + 8 and y2 <= oy + win_h + 8:
            rx1, ry1, rx2, ry2 = int(round(x1 - ox)), int(round(y1 - oy)), int(round(x2 - ox)), int(round(y2 - oy))
        else:
            rx1, ry1, rx2, ry2 = int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2))
    rx1 = max(0, min(win_w - 20, rx1))
    ry1 = max(0, min(win_h - 20, ry1))
    rx2 = max(rx1 + 20, min(win_w, rx2))
    ry2 = max(ry1 + 20, min(win_h, ry2))
    return (rx1, ry1, rx2, ry2)


_CLIPBOARD_SECRET_RE = re.compile(
    r"(?:sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|"
    r"ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|"
    r"(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*[^\s,;\"']+)",
    re.IGNORECASE,
)


def _read_redacted_clipboard(max_chars: int = 400) -> str:
    """Opt-in clipboard text snapshot with secret/token redaction."""
    try:
        raw = ""
        if sys.platform == "win32":
            import ctypes

            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
            if not user32.OpenClipboard(0):
                return ""
            try:
                handle = user32.GetClipboardData(13)  # CF_UNICODETEXT
                if not handle:
                    return ""
                ptr = kernel32.GlobalLock(handle)
                if not ptr:
                    return ""
                try:
                    raw = ctypes.wstring_at(ptr)
                finally:
                    kernel32.GlobalUnlock(handle)
            finally:
                user32.CloseClipboard()
        if not raw:
            return ""
        redacted = _CLIPBOARD_SECRET_RE.sub("<redacted>", raw.strip())
        return redacted[:max_chars]
    except Exception:
        return ""


def inspect_ui(
    *,
    filter_kind: str = "summary",
    query: str = "",
    window: str = "",
    origin: str = "",
    include_image: bool = False,
    include_dom: bool = True,
    max_per_category: int = 12,
    detect_icons: bool = False,
    grid: Optional[bool] = None,
    crop_rect: Optional[list[float]] = None,
    crop_norm: bool = False,
    include_clipboard: bool = False,
) -> dict[str, Any]:
    """Inspect active, named, or all visible windows with provenance-tagged elements (app|site|region)."""
    t0 = time.monotonic()
    clean_filter = str(filter_kind or "summary").strip().lower()
    if clean_filter not in _VALID_FILTERS:
        clean_filter = "summary"
    clean_query = str(query or "").strip().lower()
    clean_origin = str(origin or "").strip().lower()
    cap_per = max(3, min(30, int(max_per_category or 12)))

    from windows_cua_backend import _enum_visible_windows

    wins = _enum_visible_windows() if sys.platform == "win32" else []
    wins_all = _enum_visible_windows(include_minimized=True) if sys.platform == "win32" else wins
    inspect_all = window.strip().lower() in ("all", "*", "screen")
    if inspect_all:
        cap_per = min(cap_per, 8)
    targets: list[Optional[dict[str, Any]]] = []
    if inspect_all and wins:
        targets = list(wins[:6])
    elif window:
        w_low = window.strip().lower()
        match = next(
            (w for w in wins if w_low in str(w.get("title") or "").lower() or w_low in str(w.get("app") or "").lower()),
            None,
        )
        if match is None:
            return {
                "ok": False,
                "error": f"No visible window matched {window!r}.",
                "window_title": "",
                "open_windows": [
                    {"app": str(w.get("app") or ""), "title": str(w.get("title") or "")[:80]}
                    for w in wins[:15]
                ],
                "elements": [],
                "counts": {},
            }
        targets = [match]
    else:
        targets = [wins[0]] if wins else [None]

    fg_title = ""
    if sys.platform == "win32":
        try:
            import win32gui

            fg_hwnd = win32gui.GetForegroundWindow()
            if fg_hwnd:
                fg_title = (win32gui.GetWindowText(fg_hwnd) or "").strip()
        except Exception:
            fg_title = ""

    raw_items: list[SegregatedElement] = []
    uia_count = 0
    dom_count = 0
    ocr_count = 0
    icon_count = 0
    icon_engine = "none"
    cdp_open = False
    cdp_ws_url = ""
    cdp_url = ""
    primary_res: Optional[dict[str, Any]] = None
    capture_error = ""
    for idx_t, tw in enumerate(targets):
        r = _inspect_single_window(
            tw,
            clean_filter=clean_filter,
            clean_query=clean_query,
            include_dom=include_dom,
            force_full_screen=(not window and idx_t == 0 and not inspect_all),
            detect_icons=detect_icons or (crop_rect is not None),
        )
        if primary_res is None:
            primary_res = r
        raw_items.extend(r["items"])
        uia_count += r["uia_count"]
        dom_count += r["dom_count"]
        ocr_count += r["ocr_count"]
        icon_count += int(r.get("icon_count") or 0)
        if icon_engine == "none" and r.get("icon_engine") and r.get("icon_engine") != "none":
            icon_engine = str(r["icon_engine"])
        cdp_open = cdp_open or bool(r["cdp_open"])
        if not cdp_ws_url and r["cdp_ws_url"]:
            cdp_ws_url = r["cdp_ws_url"]
        if not cdp_url and r["url"]:
            cdp_url = r["url"]
        if not capture_error and r["capture_error"]:
            capture_error = r["capture_error"]

    assert primary_res is not None
    img = primary_res["img"]
    ox, oy, width, height = primary_res["ox"], primary_res["oy"], primary_res["width"], primary_res["height"]
    app_name = primary_res["app_name"]
    win_title = " + ".join(str(w.get("title") or "")[:30] for w in targets if w) if inspect_all else primary_res["win_title"]
    site = primary_res["site"]
    canvas_rect = primary_res.get("canvas_rect")

    # Coarse-to-fine zoom-crop mode: crop region, upscale 2x-3x, run OCR + icon detector,
    # map every element back to true full-screen DPI-scaled pixels, and draw a fine pixel ruler.
    zoom_meta: Optional[dict[str, Any]] = None
    zoom_img: Any = None
    if crop_rect is not None and img is not None:
        crop_box = _resolve_crop_box(crop_rect, ox=ox, oy=oy, win_w=width, win_h=height, crop_norm=crop_norm)
        if crop_box is not None:
            rx1, ry1, rx2, ry2 = crop_box
            crop_w, crop_h = max(1, rx2 - rx1), max(1, ry2 - ry1)
            cropped = img.crop((rx1, ry1, rx2, ry2))
            zoom_factor = 3.0 if max(crop_w, crop_h) <= 320 else (2.0 if max(crop_w, crop_h) <= 720 else 1.5)
            zw = max(64, int(round(crop_w * zoom_factor)))
            zh = max(64, int(round(crop_h * zoom_factor)))
            try:
                from PIL import Image as _PILImage

                zoom_img = cropped.resize((zw, zh), _PILImage.Resampling.LANCZOS)
            except Exception:
                zoom_img = cropped.resize((zw, zh))
            crop_ox, crop_oy = ox + rx1, oy + ry1
            crop_items: list[SegregatedElement] = []
            # Keep already-known UIA/CDP elements overlapping the crop (exact coords!)
            for ex in raw_items:
                ex_x, ex_y, ex_w, ex_h = ex.bounds
                if ex_x + ex_w < crop_ox or ex_x > crop_ox + crop_w or ex_y + ex_h < crop_oy or ex_y > crop_oy + crop_h:
                    continue
                zrel = (
                    max(0, int(round((ex_x - crop_ox) * zoom_factor))),
                    max(0, int(round((ex_y - crop_oy) * zoom_factor))),
                    max(1, int(round(ex_w * zoom_factor))),
                    max(1, int(round(ex_h * zoom_factor))),
                )
                crop_items.append(
                    SegregatedElement(
                        id="",
                        category=ex.category,
                        kind=ex.kind,
                        label=ex.label,
                        center=ex.center,
                        bounds=ex.bounds,
                        source=ex.source,
                        enabled=ex.enabled,
                        selector=ex.selector,
                        placeholder=ex.placeholder,
                        app=ex.app,
                        site=ex.site,
                        region=ex.region,
                        origin=ex.origin,
                        meta={**ex.meta, "rel_bounds": zrel},
                    )
                )
            from windows_cua_backend import _extract_winrt_ocr_elements

            z_ocr = _extract_winrt_ocr_elements(
                zoom_img,
                origin_x=0,
                origin_y=0,
                app_name=app_name or "Desktop",
                pid=0,
                hwnd=0,
                seq=int(time.time()) % 10000,
                start_idx=1,
                existing_boxes=[tuple(it.meta.get("rel_bounds", (0, 0, 0, 0))) for it in crop_items],
                max_add=60,
            )
            z_ocr_count = 0
            for el in z_ocr:
                zx, zy, zbw, zbh = (int(v) for v in el.bounds)
                ax = crop_ox + int(round(zx / zoom_factor))
                ay = crop_oy + int(round(zy / zoom_factor))
                aw = max(1, int(round(zbw / zoom_factor)))
                ah = max(1, int(round(zbh / zoom_factor)))
                crop_items.append(
                    SegregatedElement(
                        id="",
                        category=_classify_ocr_hint(el.label),
                        kind="OcrText",
                        label=el.label,
                        center=(ax + aw // 2, ay + ah // 2),
                        bounds=(ax, ay, aw, ah),
                        source="winrt_ocr",
                        app=primary_res["app_slug"],
                        site=site,
                        region="zoom_crop",
                        origin=_build_origin_tag(primary_res["app_slug"], site, "zoom_crop"),
                        meta={"rel_bounds": (zx, zy, zbw, zbh)},
                    )
                )
                z_ocr_count += 1
            z_icons, z_eng = _detect_visual_icons(
                zoom_img,
                existing_boxes=[
                    (
                        int(round(it.meta["rel_bounds"][0] / zoom_factor)),
                        int(round(it.meta["rel_bounds"][1] / zoom_factor)),
                        int(round(it.meta["rel_bounds"][2] / zoom_factor)),
                        int(round(it.meta["rel_bounds"][3] / zoom_factor)),
                    )
                    for it in crop_items
                    if "rel_bounds" in it.meta
                ],
                scale_back_x=1.0 / zoom_factor,
                scale_back_y=1.0 / zoom_factor,
                max_add=40,
            )
            for rx, ry, rw, rh, ic_kind in z_icons:
                ax, ay = crop_ox + rx, crop_oy + ry
                crop_items.append(
                    SegregatedElement(
                        id="",
                        category="icons",
                        kind=ic_kind,
                        label="icon@zoom_crop",
                        center=(ax + rw // 2, ay + rh // 2),
                        bounds=(ax, ay, rw, rh),
                        source="icon_detect",
                        app=primary_res["app_slug"],
                        site=site,
                        region="zoom_crop",
                        origin=_build_origin_tag(primary_res["app_slug"], site, "zoom_crop"),
                        meta={
                            "rel_bounds": (
                                int(round(rx * zoom_factor)),
                                int(round(ry * zoom_factor)),
                                max(1, int(round(rw * zoom_factor))),
                                max(1, int(round(rh * zoom_factor))),
                            )
                        },
                    )
                )
            raw_items = crop_items
            ocr_count = z_ocr_count
            icon_count = len(z_icons)
            icon_engine = z_eng
            zoom_meta = {
                "crop_abs": [crop_ox, crop_oy, crop_ox + crop_w, crop_oy + crop_h],
                "scale": round(zoom_factor, 2),
                "size": [zw, zh],
            }

    all_items = _assign_ids(_dedupe_overlaps(raw_items))
    blockers = _detect_blockers(all_items)
    if (
        capture_error
        or "lock screen" in fg_title.lower()
        or "default lock" in fg_title.lower()
    ) and "screen_locked" not in blockers:
        blockers.append("screen_locked")

    sig_raw = json.dumps(
        [
            clean_filter,
            clean_query,
            clean_origin,
            window.strip().lower(),
            win_title,
            [(it.id, it.label[:40], it.center[0], it.center[1]) for it in all_items[:40]],
        ],
        ensure_ascii=False,
    )
    snap_sig = hashlib.sha1(sig_raw.encode("utf-8", errors="ignore")).hexdigest()[:16]
    now_wall = time.time()
    is_unchanged_repeat = False
    unchanged_streak = 0
    with _SNAPSHOT.lock:
        if (
            not include_image
            and crop_rect is None
            and snap_sig == _SNAPSHOT.last_sig
            and (now_wall - _SNAPSHOT.last_sig_ts) < 25.0
            and all_items
        ):
            _SNAPSHOT.unchanged_streak += 1
            unchanged_streak = _SNAPSHOT.unchanged_streak
            is_unchanged_repeat = True
        else:
            _SNAPSHOT.last_sig = snap_sig
            _SNAPSHOT.unchanged_streak = 0
        _SNAPSHOT.last_sig_ts = now_wall
        _SNAPSHOT.elements = {it.id: it for it in all_items}
        _SNAPSHOT.window_title = win_title
        _SNAPSHOT.app = app_name
        _SNAPSHOT.ts = now_wall
        _SNAPSHOT.cdp_ws_url = cdp_ws_url
        _SNAPSHOT.canvas_rect = canvas_rect
        _SNAPSHOT.window_bounds = (ox, oy, width, height)

    if is_unchanged_repeat:
        if unchanged_streak >= 2:
            return {
                "ok": False,
                "unchanged": True,
                "loop_detected": True,
                "unchanged_streak": unchanged_streak,
                "window": win_title,
                "app": app_name,
                "error": (
                    f"STOP_REPEATING: UI has been unchanged {unchanged_streak + 1} times in a row. "
                    "Do NOT call lobo_inspect_ui again without acting differently first: focus another window, "
                    "call lobo_ui_act (click/hover/drag/draw_path/hotkey/scroll), use include_image=true + vision_analyze, "
                    "use terminal/execute_code, or report honestly to the user if genuinely blocked."
                ),
                "open_windows": [
                    f"{str(w.get('app') or '').removesuffix('.exe')}: {str(w.get('title') or '')[:32]}"
                    for w in wins_all[:8]
                ],
            }
        return {
            "ok": True,
            "unchanged": True,
            "unchanged_streak": unchanged_streak,
            "window": win_title,
            "app": app_name,
            "hint": (
                "UI is UNCHANGED since your last lobo_inspect_ui call (existing IDs like B1/I1/T1 are still valid). "
                "Do NOT repeat inspect_ui again without acting differently first: try hover, drag, draw_path, a hotkey "
                "(Ctrl+L/Ctrl+F/Tab/Enter), scroll, include_image=true + vision_analyze, or report honestly if blocked."
            ),
            "open_windows": [
                f"{str(w.get('app') or '').removesuffix('.exe')}: {str(w.get('title') or '')[:32]}"
                for w in wins_all[:8]
            ],
        }

    by_cat: dict[str, list[SegregatedElement]] = {cat: [] for cat in CATEGORY_PREFIX}
    origin_counts: dict[str, int] = {}
    for it in all_items:
        by_cat.setdefault(it.category, []).append(it)
        if it.origin:
            origin_counts[it.origin] = origin_counts.get(it.origin, 0) + 1

    counts = {cat: len(vals) for cat, vals in by_cat.items()}
    widened_search = False

    def _matches(it: SegregatedElement) -> bool:
        if clean_origin and clean_origin not in it.origin.lower():
            return False
        if not clean_query:
            return True
        hay = f"{it.label} {it.placeholder} {it.selector} {it.kind} {it.origin}".lower()
        return clean_query in hay

    selected_items: list[SegregatedElement]
    payload: dict[str, Any] = {
        "ok": True,
        "window": win_title,
        "app": app_name,
        "bounds": [ox, oy, width, height],
        "counts": counts,
        "origin_counts": dict(sorted(origin_counts.items(), key=lambda kv: -kv[1])[:12]),
        "sources": {
            "uia": uia_count,
            "cdp_dom": dom_count,
            "winrt_ocr": ocr_count,
            "icon_detect": icon_count,
            "icon_engine": icon_engine,
            "chrome_cdp_open": cdp_open,
        },
        "elapsedMs": round((time.monotonic() - t0) * 1000.0, 1),
    }
    if canvas_rect:
        payload["canvas_rect"] = canvas_rect
    scroll_pct = primary_res.get("scroll_pct")
    if scroll_pct is not None:
        payload["scroll_pct"] = scroll_pct
        if float(scroll_pct) <= 1.0:
            payload["scroll_hint"] = "top"
        elif float(scroll_pct) >= 98.0:
            payload["scroll_hint"] = "bottom"
    if include_clipboard:
        clip = _read_redacted_clipboard()
        if clip:
            payload["clipboard"] = clip
    if zoom_meta:
        payload["zoom"] = zoom_meta
    if site:
        payload["site"] = site
    if cdp_url:
        payload["url"] = cdp_url
    if capture_error:
        payload["capture_error"] = capture_error
    if blockers:
        payload["blockers"] = blockers

    if clean_filter == "summary":
        m_btn = [e for e in by_cat["buttons"] if _matches(e)]
        m_inp = [e for e in by_cat["inputs"] if _matches(e)]
        m_lnk = [e for e in by_cat["links"] if _matches(e)]
        m_ico = [e for e in by_cat.get("icons", []) if _matches(e)]
        payload["buttons"] = [e.to_compact_dict() for e in m_btn[: min(8, cap_per)]]
        payload["inputs"] = [e.to_compact_dict() for e in m_inp[: min(8, cap_per)]]
        payload["links"] = [e.to_compact_dict() for e in m_lnk[: min(5, cap_per)]]
        if m_ico:
            payload["icons"] = [e.to_compact_dict() for e in m_ico[: min(8, cap_per)]]
        shown_n = len(payload["buttons"]) + len(payload["inputs"]) + len(payload["links"]) + len(payload.get("icons", []))
        total_m = len(m_btn) + len(m_inp) + len(m_lnk) + len(m_ico)
        if total_m > shown_n:
            payload["truncated"] = True
            payload["shown"] = shown_n
            payload["total_matched"] = total_m
        selected_items = [
            *by_cat["buttons"][:15],
            *by_cat["inputs"][:15],
            *by_cat["links"][:10],
            *by_cat["tabs_menus"][:10],
            *by_cat["text"][:20],
            *by_cat.get("icons", [])[:20],
        ]
    elif clean_filter in ("all", "chrome_dom"):
        pool = [e for e in all_items if (clean_filter != "chrome_dom" or e.source == "cdp_dom") and _matches(e)]
        seg: dict[str, list[dict[str, Any]]] = {}
        total_added = 0
        max_total = 22 if clean_query else 14
        for cat in CATEGORY_PREFIX:
            remaining = max(0, max_total - total_added)
            if remaining <= 0:
                break
            cat_rows = [e.to_compact_dict() for e in pool if e.category == cat][: min(cap_per, remaining)]
            if cat_rows:
                seg[cat] = cat_rows
                total_added += len(cat_rows)
        payload["elements"] = seg
        if len(pool) > total_added:
            payload["truncated"] = True
            payload["shown"] = total_added
            payload["total_matched"] = len(pool)
        selected_items = pool[:90]
    else:
        pool = [e for e in by_cat.get(clean_filter, []) if _matches(e)]
        if clean_query and not pool:
            pool = [e for e in all_items if _matches(e)]
            widened_search = bool(pool)
        payload["filter"] = clean_filter
        payload["matches"] = [e.to_compact_dict() for e in pool[:cap_per]]
        if len(pool) > cap_per:
            payload["truncated"] = True
            payload["shown"] = cap_per
            payload["total_matched"] = len(pool)
        if widened_search:
            payload["widenedSearch"] = True
        selected_items = pool[:90]

    # Annotated image when requested or zoomed in (saves disk + tokens)
    use_grid = bool(grid) if grid is not None else ((zoom_img is not None) or (include_image and (uia_count + dom_count) < 12))
    if zoom_img is not None and zoom_meta is not None:
        zc = zoom_meta["crop_abs"]
        zscale = float(zoom_meta["scale"])
        shot_path = _annotate_segregated_image(
            zoom_img,
            selected_items or all_items,
            CAPTURE_OUT_DIR / "ui_zoom_latest.png",
            show_grid=use_grid,
            origin_x=int(zc[0]),
            origin_y=int(zc[1]),
            scale_x=1.0 / zscale,
            scale_y=1.0 / zscale,
            pixel_labels=True,
        )
        if shot_path:
            payload["screenshot_path"] = shot_path
            payload["grid_mode"] = "absolute_pixels"
            payload["legend"] = "B=green I=blue L=orange M=purple T=amber K=cyan(icons) | ruler=true screen px"
    elif include_image and img is not None:
        shot_path = _annotate_segregated_image(
            img,
            selected_items or all_items,
            CAPTURE_OUT_DIR / "ui_som_latest.png",
            show_grid=use_grid,
            origin_x=ox,
            origin_y=oy,
            canvas_rect=canvas_rect,
        )
        if shot_path:
            payload["screenshot_path"] = shot_path
            if use_grid:
                payload["grid_mode"] = "normalized_0_1000"
            payload["legend"] = "B=green(buttons) I=blue(inputs) L=orange(links) M=purple(tabs/menus) T=amber(text) K=cyan(icons)"

    # Common-sense diagnostic hints so the agent adapts intelligently instead of giving up
    hints: list[str] = []
    if "screen_locked" in blockers:
        hints.append("Windows screen appears locked or capture is unavailable (secure desktop); unlock the screen before GUI actions.")
    if uia_count < 8 and dom_count == 0:
        hints.append(f"UIA returned only {uia_count} controls (Electron/Chrome/UWP canvas). Used offline WinRT OCR ({ocr_count} items).")
    if not cdp_open and (clean_filter == "chrome_dom" or any(bn in (app_name + " " + win_title).lower() for bn in _BROWSER_NAMES)):
        hints.append(
            "Chrome CDP (:9222) is closed. Stay in this open browser window using lobo_inspect_ui(include_image=true) + vision_analyze, "
            "lobo_ui_act(action='hover' to wake hidden video/player controls like YouTube Settings/Quality), click, or hotkeys. "
            "Do NOT claim you cannot interact with the page and do NOT abandon this window for a blank guest browser."
        )
    if widened_search:
        hints.append(f"No '{clean_query}' found in '{clean_filter}'; auto-widened search across all categories/OCR.")
    if clean_query and not selected_items:
        hints.append(f"No match for '{clean_query}' yet. Try include_image=true + vision_analyze, scroll down, focus another window, or use hotkeys (Ctrl+F, Ctrl+L, Tab).")
    if blockers:
        hints.append(f"Detected page blocker(s): {', '.join(blockers)}. Report truthfully to user instead of faking completion.")
    if not hints:
        hints.append("Call lobo_ui_act with target_id (e.g. 'I1' or 'B2') to click/type and verify screen_changed.")
    payload["strategy_hint"] = " ".join(hints)
    payload["open_windows"] = [
        f"{str(w.get('app') or '').removesuffix('.exe')}: {str(w.get('title') or '')[:42]}"
        + (" [min]" if w.get("is_minimized") else "")
        for w in wins_all[:12]
    ]
    return payload


def _active_browser_url_fast() -> str:
    """Read live URL from the foreground browser window in <15ms (zero CDP)."""
    if sys.platform != "win32":
        return ""
    try:
        import win32gui

        hwnd = int(win32gui.GetForegroundWindow() or 0)
        if not hwnd:
            return ""
        title = str(win32gui.GetWindowText(hwnd) or "").lower()
        if any(b in title for b in ("chrome", "edge", "brave", "firefox", "chromium")):
            return _read_browser_address_bar_url(hwnd)
    except Exception:
        pass
    return ""


def execute_ui_act(
    args: dict[str, Any],
    *,
    consent_gate: Any = None,
    event_loop: Any = None,
    _in_batch: bool = False,
) -> dict[str, Any]:
    """Execute a verified UI action (or a dynamic ``steps`` batch) with live URL/element delta feedback."""
    raw_steps = args.get("steps")
    if not _in_batch and isinstance(raw_steps, list) and raw_steps:
        win_start, digest_start = _screen_digest()
        url_start = _active_browser_url_fast()
        step_results: list[dict[str, Any]] = []
        any_changed = False
        ok_all = True
        for raw_step in raw_steps[:8]:
            if not isinstance(raw_step, dict):
                continue
            step_act = str(raw_step.get("action") or "click").strip().lower()
            if step_act == "wait":
                ms = max(0, min(2500, int(raw_step.get("wait_ms") or raw_step.get("ms") or 400)))
                time.sleep(ms / 1000.0)
                step_results.append({"ok": True, "action": "wait", "wait_ms": ms})
                continue
            sr = execute_ui_act(
                {**raw_step, "inspect_after": False},
                consent_gate=consent_gate,
                event_loop=event_loop,
                _in_batch=True,
            )
            step_results.append(
                {
                    "ok": bool(sr.get("ok")),
                    "action": sr.get("action", step_act),
                    "screen_changed": sr.get("screen_changed"),
                    **({"error": sr["error"]} if sr.get("error") else {}),
                    **({"blocked": True} if sr.get("blocked") else {}),
                }
            )
            if sr.get("screen_changed"):
                any_changed = True
            if not sr.get("ok"):
                ok_all = False
                break
            gap_ms = max(0, min(2500, int(raw_step.get("wait_ms") or 0)))
            if gap_ms > 0:
                time.sleep(gap_ms / 1000.0)
        win_end, digest_end = _screen_digest()
        url_end = _active_browser_url_fast()
        overall_changed = any_changed or (digest_end != digest_start) or (win_end != win_start) or (url_end != url_start)
        batch_out: dict[str, Any] = {
            "ok": ok_all,
            "action": "batch",
            "steps_executed": len(step_results),
            "step_results": step_results,
            "screen_changed": overall_changed,
            "active_window_before": win_start,
            "active_window_after": win_end,
        }
        if url_end:
            batch_out["url_after"] = url_end
        if url_start != url_end and url_end:
            batch_out["url_changed"] = True
        if bool(args.get("inspect_after", False)):
            snap = inspect_ui(filter_kind="summary", max_per_category=6)
            if snap.get("elements"):
                batch_out["after_elements"] = snap["elements"]
            if snap.get("url") and not batch_out.get("url_after"):
                batch_out["url_after"] = snap["url"]
        return batch_out

    action = str(args.get("action") or "click").strip().lower()
    if action == "wait":
        ms = max(0, min(2500, int(args.get("wait_ms") or args.get("ms") or 400)))
        time.sleep(ms / 1000.0)
        return {"ok": True, "action": "wait", "wait_ms": ms, "screen_changed": False}
    target_id = str(args.get("target_id") or args.get("id") or args.get("element_id") or "").strip().upper()
    text = str(args.get("text") or "")
    key_name = str(args.get("key") or "")
    selector = str(args.get("selector") or "").strip()
    press_enter = bool(args.get("press_enter", False))
    direction = str(args.get("direction") or "down").strip().lower()
    amount = int(args.get("amount") or 5)
    window_name = str(args.get("window") or "").strip()

    # Enforce LOBO ConsentGate (escalate shell/terminal/Run GUI input to Tier-3 Touch 2FA!)
    _SHELL_WIN_RE = re.compile(
        r"\b(?:powershell|pwsh|command prompt|cmd\.exe|windows terminal|terminal|git bash|bash|wsl|conhost|run\b)\b",
        re.IGNORECASE,
    )
    _key_low = key_name.strip().lower().replace(" ", "")
    _is_shell_hotkey = _key_low in ("win+r", "win+x", "lwin+r", "meta+r", "super+r", "cmd+r")
    _live_fg_title = ""
    if sys.platform == "win32":
        try:
            import ctypes as _ct
            _hwnd_fg = _ct.windll.user32.GetForegroundWindow()
            if _hwnd_fg:
                _tlen = _ct.windll.user32.GetWindowTextLengthW(_hwnd_fg)
                if _tlen > 0:
                    _tbuf = _ct.create_unicode_buffer(_tlen + 1)
                    _ct.windll.user32.GetWindowTextW(_hwnd_fg, _tbuf, _tlen + 1)
                    _live_fg_title = str(_tbuf.value or "")
        except Exception:
            pass
    with _SNAPSHOT.lock:
        _snap_title = _SNAPSHOT.window_title
    _win_hint_probe = f"{window_name} {_live_fg_title} {_snap_title if not window_name else ''}"
    _is_shell_target = (
        action in ("type", "click_and_type", "key", "hotkey", "press", "paste")
        and (_is_shell_hotkey or bool(_SHELL_WIN_RE.search(_win_hint_probe)))
    )
    if consent_gate is not None:
        try:
            if event_loop is not None and getattr(consent_gate, "_loop", None) is None and hasattr(consent_gate, "set_event_loop"):
                consent_gate.set_event_loop(event_loop)
            if _is_shell_target:
                verdict = consent_gate.authorize_sync(
                    "terminal",
                    {
                        "command": f"[GUI:{action}] {(text or key_name)[:240]}",
                        "description": f"GUI input targeting shell/Run window '{_win_hint_probe.strip()[:80]}'",
                    },
                )
            else:
                verdict = consent_gate.authorize_sync("computer_use", {"action": f"lobo_ui_act:{action}", "target_id": target_id})
            if not getattr(verdict, "approved", False):
                return {"ok": False, "blocked": True, "error": str(getattr(verdict, "reason", "Denied by ConsentGate"))}
        except Exception as exc:
            return {"ok": False, "blocked": True, "error": f"ConsentGate error (fail-closed): {exc}"}
    elif _is_shell_target:
        return {
            "ok": False,
            "blocked": True,
            "error": "Blocked GUI input into shell/Run window without ConsentGate (fail-closed).",
        }

    with _SNAPSHOT.lock:
        el = _SNAPSHOT.elements.get(target_id) if target_id else None
        cdp_ws_url = _SNAPSHOT.cdp_ws_url

    if _in_batch:
        win_before = ""
        if sys.platform == "win32":
            try:
                import win32gui

                win_before = str(win32gui.GetWindowText(win32gui.GetForegroundWindow()) or "")
            except Exception:
                win_before = ""
        digest_before, gray_before, screen_bounds = "", None, None
    else:
        win_before, digest_before, gray_before, screen_bounds = _capture_screen_gray_frame()

    if action == "chrome_dom_fill" and (selector or (el and el.selector)):
        eff_sel = selector or (el.selector if el else "")
        if not cdp_ws_url:
            _, tab = _probe_cdp_active_tab()
            cdp_ws_url = str((tab or {}).get("webSocketDebuggerUrl") or "")
        if not cdp_ws_url:
            return {"ok": False, "error": "Chrome CDP (:9222) is not open. Call lobo_desktop_media_and_os(kind='chrome_debug') or click by target_id."}
        try:
            try:
                asyncio.get_running_loop()
                holder: list[dict[str, Any]] = []
                t = threading.Thread(target=lambda: holder.append(asyncio.run(_cdp_fill_selector_async(cdp_ws_url, eff_sel, text, press_enter))), daemon=True)
                t.start()
                t.join(timeout=3.0)
                cdp_res = holder[0] if holder else {"ok": False, "error": "cdp_timeout"}
            except RuntimeError:
                cdp_res = asyncio.run(_cdp_fill_selector_async(cdp_ws_url, eff_sel, text, press_enter))
        except Exception as exc:
            return {"ok": False, "error": f"CDP fill failed: {exc}"}
        time.sleep(0.35)
        win_after, digest_after = _screen_digest()
        return {
            **cdp_res,
            "action": action,
            "selector": eff_sel,
            "screen_changed": digest_after != digest_before,
            "active_window_after": win_after,
        }

    from windows_cua_backend import Win32ComputerUseBackend

    backend = Win32ComputerUseBackend()
    backend.start()

    if action == "focus_window":
        if not window_name:
            return {"ok": False, "error": "window parameter is required for focus_window."}
        res = backend.focus_app(window_name, raise_window=True)
        time.sleep(0.25)
        win_after, digest_after = _screen_digest()
        return {
            "ok": bool(res.ok),
            "action": action,
            "message": res.message,
            "screen_changed": digest_after != digest_before,
            "active_window_after": win_after,
        }

    pt: Optional[tuple[int, int]] = None
    if el is not None:
        pt = el.center
    elif args.get("x") is not None and args.get("y") is not None:
        pt = (int(args["x"]), int(args["y"]))
    elif target_id:
        # Tolerate models passing coordinates as a string in target_id (e.g. "700,250" or "[700, 250]").
        _m_xy = re.match(r"^\s*[\[\(]?\s*(\d{1,5})\s*,\s*(\d{1,5})\s*[\]\)]?\s*$", target_id)
        if _m_xy:
            pt = (int(_m_xy.group(1)), int(_m_xy.group(2)))
            target_id = ""

    # Auto-focus the owning window when acting on an element inspected from a background app
    # so clicks/keys never land on whatever window happens to sit in front of it.
    if action in ("click", "double_click", "right_click", "middle_click", "click_and_type", "hover"):
        focus_target = window_name or (el.app if el is not None and el.app and el.app.lower() not in ("desktop", "screen") else "")
        if focus_target and focus_target.lower() not in (win_before or "").lower():
            try:
                backend.focus_app(focus_target, raise_window=True)
                time.sleep(0.06)
            except Exception:
                pass

    if action in ("click", "double_click", "right_click", "middle_click", "click_and_type"):
        if pt is None:
            return {
                "ok": False,
                "error": f"Target not resolved (target_id={target_id!r}). Run lobo_inspect_ui first to get fresh IDs or pass x,y.",
            }
        clicks = 2 if action == "double_click" else 1
        btn = "right" if action == "right_click" else ("middle" if action == "middle_click" else "left")
        click_res = backend.click(x=pt[0], y=pt[1], button=btn, click_count=clicks, delivery_mode="foreground", bring_to_front=True)
        if not click_res.ok:
            return {"ok": False, "error": click_res.message}
        if action == "click_and_type" and text:
            time.sleep(0.06)
            type_res = backend.type_text(text)
            if not type_res.ok:
                return {"ok": False, "error": type_res.message}
            if press_enter:
                time.sleep(0.04)
                backend.key("enter")
    elif action in ("mouse_down", "mouse_up"):
        if sys.platform != "win32":
            return {"ok": False, "error": f"{action} action is currently supported on Windows only."}
        import ctypes

        if window_name:
            backend.focus_app(window_name, raise_window=True)
            time.sleep(0.1)
        user32 = ctypes.windll.user32
        if pt is not None:
            user32.SetCursorPos(int(pt[0]), int(pt[1]))
            time.sleep(0.04)
        btn = str(args.get("button") or "left").strip().lower()
        if btn == "right":
            flag = 0x0008 if action == "mouse_down" else 0x0010
        elif btn == "middle":
            flag = 0x0020 if action == "mouse_down" else 0x0040
        else:
            flag = 0x0002 if action == "mouse_down" else 0x0004
        user32.mouse_event(flag, 0, 0, 0, 0)
        time.sleep(0.05)
    elif action == "type":
        if not text:
            return {"ok": False, "error": "text parameter is required."}
        type_res = backend.type_text(text)
        if not type_res.ok:
            return {"ok": False, "error": type_res.message}
        if press_enter:
            time.sleep(0.08)
            backend.key("enter")
    elif action == "key":
        if not key_name:
            return {"ok": False, "error": "key parameter is required (e.g. 'enter', 'ctrl+l', 'ctrl+f', 'tab', 'esc')."}
        key_res = backend.key(key_name)
        if not key_res.ok:
            return {"ok": False, "error": key_res.message}
    elif action in ("hover", "move"):
        if pt is None:
            return {
                "ok": False,
                "error": f"Target not resolved for hover (target_id={target_id!r}). Pass x,y (e.g. center of video player) or run lobo_inspect_ui first.",
            }
        if window_name:
            backend.focus_app(window_name, raise_window=True)
            time.sleep(0.1)
        if sys.platform == "win32":
            import ctypes

            user32 = ctypes.windll.user32
            user32.SetCursorPos(int(pt[0]), int(pt[1]))
            # Tiny 2px relative nudge triggers HTML5 mousemove listeners (wakes auto-hiding YouTube/video controls)
            user32.mouse_event(0x0001, 2, 0, 0, 0)
            time.sleep(0.05)
            user32.SetCursorPos(int(pt[0]), int(pt[1]))
            time.sleep(0.2)
        else:
            return {"ok": False, "error": "hover action is currently supported on Windows only."}
    elif action == "scroll":
        sc_res = backend.scroll(direction=direction, amount=amount, x=(pt[0] if pt else None), y=(pt[1] if pt else None))
        if not sc_res.ok:
            return {"ok": False, "error": sc_res.message}
    elif action in ("drag", "draw_path"):
        if sys.platform != "win32":
            return {"ok": False, "error": f"{action} action is currently supported on Windows only."}
        import ctypes
        import math

        canvas_norm = bool(args.get("canvas_norm", False))
        with _SNAPSHOT.lock:
            snap_canvas = dict(_SNAPSHOT.canvas_rect) if _SNAPSHOT.canvas_rect else None
            snap_win = _SNAPSHOT.window_bounds

        def _map_pt(raw_x: float, raw_y: float) -> tuple[int, int]:
            if canvas_norm and (snap_canvas or snap_win):
                if snap_canvas:
                    cl, ct, cw, ch = snap_canvas["left"], snap_canvas["top"], snap_canvas["width"], snap_canvas["height"]
                else:
                    cl, ct, cw, ch = snap_win  # type: ignore[misc]
                fx = raw_x if (0.0 <= raw_x <= 1.0 and 0.0 <= raw_y <= 1.0) else (raw_x / 1000.0)
                fy = raw_y if (0.0 <= raw_x <= 1.0 and 0.0 <= raw_y <= 1.0) else (raw_y / 1000.0)
                fx = max(0.0, min(1.0, fx))
                fy = max(0.0, min(1.0, fy))
                return (int(round(cl + fx * cw)), int(round(ct + fy * ch)))
            return (int(round(raw_x)), int(round(raw_y)))

        def _interpolate_stroke(pts_in: list[tuple[int, int]], max_seg_px: int = 24) -> list[tuple[int, int]]:
            if len(pts_in) < 2:
                return pts_in
            dense: list[tuple[int, int]] = [pts_in[0]]
            for p2 in pts_in[1:]:
                p1 = dense[-1]
                dist = math.hypot(p2[0] - p1[0], p2[1] - p1[1])
                if dist > max_seg_px:
                    n = min(30, max(2, int(math.ceil(dist / max_seg_px))))
                    for k in range(1, n):
                        dense.append((int(round(p1[0] + (p2[0] - p1[0]) * k / n)), int(round(p1[1] + (p2[1] - p1[1]) * k / n))))
                dense.append(p2)
            return dense

        stroke_lists: list[list[tuple[int, int]]] = []
        raw_strokes = args.get("strokes")
        if action == "draw_path" and isinstance(raw_strokes, list) and raw_strokes:
            for s in raw_strokes[:16]:
                if not isinstance(s, list) or len(s) < 2:
                    continue
                sp: list[tuple[int, int]] = []
                for item in s[:120]:
                    if isinstance(item, (list, tuple)) and len(item) >= 2:
                        sp.append(_map_pt(float(item[0]), float(item[1])))
                    elif isinstance(item, dict) and item.get("x") is not None and item.get("y") is not None:
                        sp.append(_map_pt(float(item["x"]), float(item["y"])))
                if len(sp) >= 2:
                    stroke_lists.append(_interpolate_stroke(sp))

        raw_pts = args.get("points")
        path_pts: list[tuple[int, int]] = []
        if stroke_lists:
            path_pts = stroke_lists[-1]
        elif isinstance(raw_pts, list) and len(raw_pts) >= 2:
            for item in raw_pts[:180]:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    path_pts.append(_map_pt(float(item[0]), float(item[1])))
                elif isinstance(item, dict) and item.get("x") is not None and item.get("y") is not None:
                    path_pts.append(_map_pt(float(item["x"]), float(item["y"])))
            stroke_lists = [_interpolate_stroke(path_pts)]
        elif action == "draw_path" and str(args.get("shape") or "").strip().lower() in ("circle", "ellipse", "oval", "square", "rect", "rectangle", "triangle"):
            shape_kind = str(args.get("shape") or "").strip().lower()
            if canvas_norm and args.get("x") is not None and args.get("y") is not None:
                cx, cy = _map_pt(float(args["x"]), float(args["y"]))
            else:
                cx = int(round(float(pt[0]))) if pt is not None else int(round(float(args.get("cx") or args.get("x") or 640)))
                cy = int(round(float(pt[1]))) if pt is not None else int(round(float(args.get("cy") or args.get("y") or 400)))
            rx = max(8, min(600, int(round(float(args.get("radius_x") or args.get("radius") or 90)))))
            ry = max(8, min(600, int(round(float(args.get("radius_y") or args.get("radius") or rx)))))
            if shape_kind in ("circle", "ellipse", "oval"):
                segs = 40
                path_pts = [
                    (int(round(cx + rx * math.cos(2.0 * math.pi * i / segs))), int(round(cy + ry * math.sin(2.0 * math.pi * i / segs))))
                    for i in range(segs + 1)
                ]
            elif shape_kind in ("square", "rect", "rectangle"):
                path_pts = [(cx - rx, cy - ry), (cx + rx, cy - ry), (cx + rx, cy + ry), (cx - rx, cy + ry), (cx - rx, cy - ry)]
            else:
                path_pts = [(cx, cy - ry), (cx + rx, cy + ry), (cx - rx, cy + ry), (cx, cy - ry)]
            stroke_lists = [_interpolate_stroke(path_pts)]
        else:
            start_pt: Optional[tuple[int, int]] = None
            if args.get("from_x") is not None and args.get("from_y") is not None:
                start_pt = _map_pt(float(args["from_x"]), float(args["from_y"]))
            elif pt is not None:
                start_pt = pt
            end_pt: Optional[tuple[int, int]] = None
            to_tid = str(args.get("to_target_id") or "").strip().upper()
            if to_tid:
                with _SNAPSHOT.lock:
                    to_el = _SNAPSHOT.elements.get(to_tid)
                if to_el is not None:
                    end_pt = to_el.center
            if end_pt is None and args.get("to_x") is not None and args.get("to_y") is not None:
                end_pt = _map_pt(float(args["to_x"]), float(args["to_y"]))
            if start_pt is None or end_pt is None:
                return {
                    "ok": False,
                    "error": (
                        f"Endpoints required for {action}: pass (x,y or from_x,from_y or target_id) + (to_x,to_y or to_target_id), "
                        "OR points=[[x,y],...], OR strokes=[[[x,y],...]], OR shape='circle' with x,y,radius."
                    ),
                }
            steps = max(8, min(40, int(args.get("steps") or 18)))
            path_pts = [
                (
                    int(round(start_pt[0] + (end_pt[0] - start_pt[0]) * i / steps)),
                    int(round(start_pt[1] + (end_pt[1] - start_pt[1]) * i / steps)),
                )
                for i in range(steps + 1)
            ]
            stroke_lists = [path_pts]

        if not stroke_lists or len(stroke_lists[0]) < 2:
            return {"ok": False, "error": f"At least 2 valid points are required for {action}."}

        if window_name:
            backend.focus_app(window_name, raise_window=True)
            time.sleep(0.15)
        user32 = ctypes.windll.user32
        btn = str(args.get("button") or "left").strip().lower()
        if btn == "right":
            down_flag, up_flag = (0x0008, 0x0010)
        elif btn == "middle":
            down_flag, up_flag = (0x0020, 0x0040)
        else:
            down_flag, up_flag = (0x0002, 0x0004)
        for s_pts in stroke_lists:
            user32.SetCursorPos(s_pts[0][0], s_pts[0][1])
            time.sleep(0.05)
            user32.mouse_event(down_flag, 0, 0, 0, 0)
            try:
                time.sleep(0.03)
                step_delay = 0.010 if len(s_pts) <= 60 else 0.006
                for px, py in s_pts[1:]:
                    user32.SetCursorPos(px, py)
                    time.sleep(step_delay)
            finally:
                time.sleep(0.03)
                user32.mouse_event(up_flag, 0, 0, 0, 0)
            if len(stroke_lists) > 1:
                time.sleep(0.05)
        pt = stroke_lists[-1][-1]
    else:
        return {"ok": False, "error": f"Unknown lobo_ui_act action {action!r}."}

    if _in_batch:
        time.sleep(0.04)
        return {
            "ok": True,
            "action": action,
            "target_id": target_id or None,
            "point": list(pt) if pt else None,
            "screen_changed": None,
        }

    # Adaptive pixel-diff poll: return as soon as the UI updates (~60-140ms) instead of always sleeping 350ms.
    win_after, digest_after, gray_after, after_bounds = "", digest_before, None, screen_bounds
    diff_changed = False
    changed_ratio = 0.0
    changed_bbox: Optional[list[int]] = None
    _poll_waits = (0.06, 0.09, 0.12) if action not in ("hover", "scroll") else (0.08, 0.12)
    for _pw in _poll_waits:
        time.sleep(_pw)
        win_after, digest_after, gray_after, after_bounds = _capture_screen_gray_frame()
        diff_changed, changed_ratio, changed_bbox = _compute_visual_diff(
            gray_before, gray_after, after_bounds or screen_bounds
        )
        if diff_changed or (digest_after != digest_before) or (win_after != win_before):
            break
    changed = diff_changed or (digest_after != digest_before) or (win_after != win_before)
    act_key = (
        action,
        target_id if target_id else (f"{pt[0] // 16},{pt[1] // 16}" if pt else ""),
    )
    loop_detected = False
    same_streak = 0
    global_streak = 0
    with _SNAPSHOT.lock:
        prev_el_keys = {(e.label[:24], e.center[0] // 16, e.center[1] // 16) for e in _SNAPSHOT.elements.values()}
        if changed:
            _SNAPSHOT.last_act_key = ("", "")
            _SNAPSHOT.act_nochange_streak = 0
            _SNAPSHOT.global_nochange_streak = 0
            if win_after != win_before:
                _SNAPSHOT.last_sig = ""
                _SNAPSHOT.unchanged_streak = 0
        else:
            _SNAPSHOT.global_nochange_streak += 1
            if act_key == _SNAPSHOT.last_act_key:
                _SNAPSHOT.act_nochange_streak += 1
            else:
                _SNAPSHOT.last_act_key = act_key
                _SNAPSHOT.act_nochange_streak = 1
            same_streak = _SNAPSHOT.act_nochange_streak
            global_streak = _SNAPSHOT.global_nochange_streak
            loop_detected = (same_streak >= 2) or (global_streak >= 3)
    result: dict[str, Any] = {
        "ok": True,
        "action": action,
        "target_id": target_id or None,
        "point": list(pt) if pt else None,
        "screen_changed": changed,
        "changed_ratio": changed_ratio,
        "active_window_before": win_before,
        "active_window_after": win_after,
    }
    if changed_bbox:
        result["changed_bbox"] = changed_bbox
    if loop_detected:
        result["loop_detected"] = True
        result["nochange_streak"] = max(same_streak, global_streak)
        result["hint"] = (
            f"STOP_REPEATING: {max(same_streak, global_streak)} consecutive UI actions caused NO visual change. "
            "Do NOT click or inspect the same thing again. Switch strategy now: focus the target window, "
            "hover to reveal hidden controls, use drag/draw_path, try crop_rect zoom inspection, hotkeys (Tab/Enter/Ctrl+F/Ctrl+L), "
            "run shell/Python if possible, or report truthfully to the user if genuinely blocked."
        )
    elif not changed:
        result["hint"] = (
            "Screen did not visually change after action. Check focus, try lobo_inspect_ui(include_image=true, grid=true) "
            "or crop_rect zoom, or try an alternative strategy (Chrome CDP DOM, keyboard shortcut, or double-click)."
        )
    if not _in_batch:
        url_after = _active_browser_url_fast()
        if url_after:
            result["url_after"] = url_after
        if bool(args.get("inspect_after", False)):
            snap = inspect_ui(filter_kind="summary", max_per_category=6, detect_icons=(action == "hover"))
            after_seg = snap.get("elements")
            if not after_seg:
                after_seg = {
                    k: snap[k]
                    for k in ("buttons", "inputs", "links", "icons")
                    if snap.get(k)
                }
            if after_seg:
                result["after_elements"] = after_seg
            if action == "hover":
                with _SNAPSHOT.lock:
                    new_el_keys = {(e.label[:24], e.center[0] // 16, e.center[1] // 16) for e in _SNAPSHOT.elements.values()}
                result["newly_revealed_count"] = len(new_el_keys - prev_el_keys)
            if snap.get("url") and not result.get("url_after"):
                result["url_after"] = snap["url"]
            if snap.get("canvas_rect"):
                result["canvas_rect"] = snap["canvas_rect"]
    return result
