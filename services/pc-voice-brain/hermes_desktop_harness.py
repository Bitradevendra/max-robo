"""Pure cloned Hermes Agent runtime harness for LOBO Desktop control.

Wires cloned ``vendor/hermes-agent`` (``run_agent.AIAgent``) with ALL real
desktop toolsets enabled (``terminal``, ``file``, ``browser``, ``computer_use``,
``vision``, ``web``, ``code_execution``, ``skills``, ``memory``, ``todo``,
``session_search``, ``cronjob``, ``delegation``, ``clarify``, plus custom
``lobo`` hardware/mobile delegation tools).

Key guarantees:
1. Uses ``Win32ComputerUseProvider`` natively when ``cua-driver`` is absent.
2. Hooks Hermes's shared approval callback (``tools.terminal_tool`` and
   ``tools.computer_use.tool``) through LOBO's ``ConsentGate`` (Touch 2FA).
3. Fails over cleanly across configured cloud endpoints (NVIDIA NIM, Gemini,
   OpenRouter, OpenAI, optional Ollama) without hardcoded script fallbacks.
4. Supports strict truthfulness checks and clean speech sanitization so LOBO's
   speaker never receives JSON, code fences, tool names, or false praise.
"""

from __future__ import annotations

import argparse
from contextvars import ContextVar
from dataclasses import dataclass, field
import inspect
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sys
import threading
import time
from typing import Any, Awaitable, Callable, Dict, List, Optional

_SERVICE_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _SERVICE_DIR.parent.parent
_VENDOR_HERMES_DIR = _REPO_ROOT / "vendor" / "hermes-agent"
_AGENTIC_MODE_DIR = _REPO_ROOT / "agentic-mode"
# Prepend vendor/hermes-agent FIRST so repo-root folders (e.g. D:\lobo\tools)
# never shadow Hermes packages when launched with CWD = D:\lobo.
for _p in (_VENDOR_HERMES_DIR, _SERVICE_DIR, _AGENTIC_MODE_DIR):
    _sp = str(_p)
    if _sp not in sys.path:
        sys.path.insert(0, _sp)
    elif _p == _VENDOR_HERMES_DIR and sys.path[0] != _sp:
        sys.path.remove(_sp)
        sys.path.insert(0, _sp)

_tools_ns = sys.modules.get("tools")
if _tools_ns is not None and not hasattr(_tools_ns, "__file__"):
    for _k in list(sys.modules):
        if _k == "tools" or _k.startswith("tools."):
            del sys.modules[_k]

logger = logging.getLogger(__name__)


def _trim_conversation_history(msgs: list[dict[str, Any]], max_messages: int = 16) -> list[dict[str, Any]]:
    """Trim history at a clean 'user' boundary and compact giant stale tool outputs."""
    if not msgs:
        return []
    tail = msgs[-max_messages:] if len(msgs) > max_messages else list(msgs)
    # Advance to the first clean user message so assistant/tool pairs never orphan
    start_idx = -1
    for idx, m in enumerate(tail):
        if isinstance(m, dict) and m.get("role") == "user":
            start_idx = idx
            break
    if start_idx < 0:
        # Long tool-heavy turn exceeded tail window; preserve last user + final assistant text pair
        last_user = next(
            (dict(m) for m in reversed(msgs) if isinstance(m, dict) and m.get("role") == "user"),
            None,
        )
        last_asst = next(
            (
                {"role": "assistant", "content": str(m.get("content") or "")[:500]}
                for m in reversed(msgs)
                if isinstance(m, dict) and m.get("role") == "assistant" and m.get("content")
            ),
            None,
        )
        return [last_user, last_asst] if (last_user and last_asst) else []
    cleaned: list[dict[str, Any]] = []
    for m in tail[start_idx:]:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "")
        # Skip trailing orphan user messages only handled at run boundary? Keep valid turns
        if role == "tool" and isinstance(m.get("content"), str) and len(m["content"]) > 650:
            compact = dict(m)
            compact["content"] = m["content"][:600] + "...[truncated_prior_tool_output]"
            cleaned.append(compact)
        else:
            cleaned.append(dict(m))
    # Never leave a dangling user message right before the new user turn
    while cleaned and cleaned[-1].get("role") == "user":
        cleaned.pop()
    return cleaned

# Toolsets enabled for full desktop autonomy (excludes messaging/unrelated bot adapters)
DESKTOP_ENABLED_TOOLSETS: tuple[str, ...] = (
    "terminal",
    "file",
    "browser",
    "computer_use",
    "vision",
    "web",
    "code_execution",
    "skills",
    "memory",
    "todo",
    "session_search",
    "cronjob",
    "delegation",
    "clarify",
    "lobo",
)

DESKTOP_DISABLED_TOOLSETS: tuple[str, ...] = (
    "kanban",
    "discord",
    "discord_admin",
    "video_gen",
    "image_gen",
    "spotify",
    "a2a",
)

HERMES_DESKTOP_EPHEMERAL_PROMPT = (
    "You are Max, a live Windows 11 desktop-controlling agent — NEVER say you are text-based or cannot see/control the screen. "
    "You have real mouse, keyboard, drag/draw, UI tree, OCR, vision, browser, shell, Python, file, and app-launch tools. "
    "Think across all tools, pick the best path, try different approaches on failure, execute, verify, and finish.\n\n"
    "TOOLBELT (eager):\n"
    "- OS/Media: `lobo_desktop_media_and_os` (`kind`: `app|url|chrome_debug|media|volume|mic_mute|brightness|hotspot|wifi|bluetooth|dark_mode|power` — prefer over `terminal`).\n"
    "- UI/Browser: `lobo_inspect_ui` (UIA+CDP DOM+URL+OCR+icons; `filter`: `summary|all|buttons|inputs|links|tabs_menus|text|icons|chrome_dom`, "
    "`query`, `origin`, `window='all'|<name>`, `include_image`, `grid`, `detect_icons`, `crop_rect=[x1,y1,x2,y2]` zoom-crop). "
    "IDs: `B`=btn `I`=input `L`=link `M`=menu/tab `T`=OCR `K`=unlabeled icon; returns `[cx,cy]`, `origin` (`app|site|region`), `canvas_rect`. "
    "`lobo_ui_act`: `click|double_click|right_click|middle_click|hover|mouse_down|mouse_up|drag|draw_path|click_and_type|type|key|scroll|focus_window|chrome_dom_fill|wait`; "
    "supports `points`, multi-stroke `strokes`, `canvas_norm`, `shape`, `steps=[...]`, `inspect_after`.\n"
    "- Eyes: `vision_analyze` on `screenshot_path` (+ `grid=True` / `crop_rect`) on demand only.\n"
    "- Code/Files: `terminal` (OS/dev/git/builds only), "
    "`execute_code` (safe pure Python only — no `os`/`subprocess`/`pyautogui`/`open()`), `read_file`/`write_file`/`patch`/`search_files` (never search repo root for scripts), `lobo_find_largest_files`.\n"
    "- Web: `web_search`, `web_extract`, `browser_exec` (blank guest Chromium — public only; regular Start-menu Chrome has NO `:9222`, control it via `ui_gui`).\n"
    "- Ecosystem: `lobo_esp32_control` (`timer|add_habit|complete_habit|save_note|voice_state`), "
    "`lobo_mobile_delegate` (`get_notifications|send_reply|mobile_goal`), `lobo_memory`, `clarify`, "
    "`delegate_task`, `skills_list`/`skill_view`/`skill_manage`; deferred via `tool_search`/`tool_call`: `computer_use`, `cronjob_manage`, `todo_list`, `video_analyze`.\n\n"
    "ESCALATION (fastest -> deepest):\n"
    "1. Native tool (`lobo_desktop_media_and_os`, `lobo_find_largest_files`, `lobo_esp32_control`, `lobo_mobile_delegate`).\n"
    "2. CLI/Python/API (`terminal`+`powershell.exe`, `execute_code`, files, `web_search`/`web_extract`).\n"
    "3. Live UI/DOM (`lobo_inspect_ui` -> `lobo_ui_act`).\n"
    "4. Visual recovery: hover UI -> `hover(..., inspect_after=True)`; unlabeled icons -> `filter='icons', detect_icons=True` (`K#`); "
    "small/canvas targets -> `crop_rect` zoom or `include_image=True, grid=True` + `vision_analyze`; else `filter='all'`, scroll, or hotkeys.\n"
    "5. Alternate: `chrome_debug` (only if no logged-in browser open), `browser_exec` (public), `delegate_task`.\n\n"
    "INVARIANTS:\n"
    "- Try >=2 distinct paths before saying 'I can't'; regular apps/Chrome work via UIA/OCR/icons/vision/keys even without CDP :9222.\n"
    "- Never bypass ConsentGate 2FA, logins/2FA/CAPTCHAs/UAC, or leak/store secrets; report exact blockers honestly.\n"
    "- Observe -> Batch -> Verify: chain up to 8 actions in `lobo_ui_act(steps=[...], inspect_after=True)` with `wait_ms`. "
    "Check `url_after`/`active_window_after`/`screen_changed`/`changed_bbox` before replying; adapt on no-change.\n"
    "- Continuity: never abandon an open logged-in browser/app for blank `browser_exec`/`chrome_debug`, and never stop halfway on a landing/search page.\n"
    "- Direct URLs via `kind='url'`; launch any app via `kind='app', action='launch', app_name=...`.\n"
    "- Resolve minor STT typos against open windows, `LIVE` state, and `lobo_memory`. Pivot dynamically if one device/tool path fails.\n"
    "- Never recursively scan `C:\\`, `Program Files`, `Windows`, `node_modules`, `.git`. Never fake 'done'.\n"
    "- Reply: 1-2 short plain spoken sentences; no markdown, code fences, or raw paths unless asked."
)


_HONEST_FAILURE_RE = re.compile(
    r"\b(could not|couldn'?t|failed|unable|blocked|not verified|cannot|can'?t|sign in|login|captcha)\b",
    re.IGNORECASE,
)

_CLAIMS_DONE_RE = re.compile(
    r"\b(playing|now playing|started|opened|launched|navigated|done|completed|finished|all set|here is|enjoy|"
    r"ready|drew|drawn|clicked|changed|switched|set to|submitted|sent|created|saved|deleted|closed|typed|pasted)\b"
    r"|తెరువబడింది|ప్లే అవుతోంది|పూర్తయింది|చేశాను|ప్రారంభమైంది"
    r"|खोल दिया|चल रहा है|हो गया|पूरा|शुरू",
    re.IGNORECASE,
)

_UI_VERIFY_TOOLS = frozenset(
    {
        "lobo_ui_act",
        "lobo_desktop_media_and_os",
        "browser_exec",
        "computer_use",
    }
)

_GLOBAL_VL_VERIFY_COOLDOWNS: dict[tuple[str, str], float] = {}


def _verify_task_outcome(
    user_prompt: str,
    final_raw: str,
    executed_tools: list[dict[str, Any]],
) -> tuple[bool, str, str]:
    """Lightweight read-only post-completion verifier (0 LLM tokens, <60ms).

    Returns ``(verified, reason, honest_fallback_reply)``.
    Fails neutral ``(True, '', '')`` when no deterministic check applies so valid
    tasks suffer zero extra latency or false negatives.
    """
    pl = str(user_prompt or "").strip().lower()
    fl = str(final_raw or "").strip().lower()
    if not pl or not fl:
        return True, "", ""

    # Never falsely fail honest failure/blocker disclosures
    if _HONEST_FAILURE_RE.search(fl):
        return True, "", ""

    if not _CLAIMS_DONE_RE.search(fl):
        return True, "", ""

    # 0. Generic zero-action fake-done check: cannot claim an action completed when zero state-changing tools succeeded
    _ACTION_PROMPT_RE = re.compile(
        r"\b(open|launch|start|close|exit|play|watch|pause|click|press|type|send|submit|ask|search|"
        r"draw|paint|create|write|edit|save|delete|remove|move|rename|set|change|switch|turn on|turn off|toggle|download|upload|scroll|hover)\b",
        re.IGNORECASE,
    )
    _STATE_TOOL_NAMES = frozenset(
        {
            "lobo_ui_act",
            "lobo_desktop_media_and_os",
            "terminal",
            "execute_code",
            "write_file",
            "patch",
            "browser_exec",
            "lobo_esp32_control",
            "lobo_mobile_delegate",
        }
    )
    if (
        executed_tools
        and _ACTION_PROMPT_RE.search(pl)
        and not any(t.get("ok") and t.get("tool") in _STATE_TOOL_NAMES for t in executed_tools)
        and not any(t.get("tool") == "lobo_find_largest_files" for t in executed_tools)
    ):
        return (
            False,
            "Claimed completion after running only read/inspection tools with zero successful state-changing actions.",
            "I checked the screen, but I could not complete the requested action.",
        )

    # 1. Generic live browser URL state verification (no hardcoded site list):
    # If the user asked to play/watch media and a visible browser tab is still sitting on a search-results page, reject.
    wants_media_play = bool(re.search(r"\b(play|watch|put on)\b", pl)) and not re.search(r"\bsearch\s+only\b", pl)
    if wants_media_play and sys.platform == "win32":
        try:
            from ui_inspector import _read_browser_address_bar_url
            from windows_cua_backend import _enum_visible_windows

            wins = _enum_visible_windows(include_minimized=False) or []
            browser_wins = [w for w in wins if any(b in str(w.get("app") or "").lower() for b in ("chrome", "msedge", "edge", "brave", "firefox", "chromium"))]
            for bw in browser_wins[:3]:
                hwnd = int(bw.get("window_id") or 0)
                if not hwnd:
                    continue
                live_url = str(_read_browser_address_bar_url(hwnd) or "").strip()
                low_url = live_url.lower()
                if live_url and any(seg in low_url for seg in ("/results?", "/search?", "search_query=")):
                    return (
                        False,
                        f"Browser is still on a search-results page ('{live_url}'), not playing the requested item.",
                        "I opened the search results, but I could not verify that playback started.",
                    )
        except Exception:
            pass

    # 2. Dynamic desktop app-launch verification (zero hardcoded app list):
    # Checks the actual requested target token(s) against live open Windows titles/processes.
    m_app = re.match(
        r"^\s*(?:please\s+|hey\s+max[, ]+)?(?:open|launch|start)\s+(?:the\s+|my\s+)?([a-z0-9][a-z0-9 .+-]{1,32}?)(?:\s+(?:app|application|window|and\b|then\b|,)|$)",
        pl,
    )
    if m_app and sys.platform == "win32":
        target_phrase = m_app.group(1).strip()
        target_tokens = [tok for tok in re.split(r"[\s.+-]+", target_phrase) if len(tok) >= 3 and tok not in ("the", "app", "application", "new", "tab", "page", "site", "website", "file", "folder", "url")]
        # Skip pure URL/website targets (already verified by browser navigation tools)
        looks_like_url = "." in target_phrase or any(
            t.get("tool") == "lobo_desktop_media_and_os" and "url" in str(t.get("snippet") or "").lower()
            for t in executed_tools
        )
        if target_tokens and not looks_like_url and not re.search(r"\b(tab|page|site|website|link|file|folder|document|pdf|image|video|song|trailer)\b", target_phrase):
            try:
                from windows_cua_backend import _enum_visible_windows

                wins_all = _enum_visible_windows(include_minimized=True) or []
                if wins_all:
                    found = any(
                        any(
                            tok in str(w.get("app") or "").lower() or tok in str(w.get("title") or "").lower()
                            for tok in target_tokens
                        )
                        for w in wins_all
                    )
                    if not found:
                        return (
                            False,
                            f"No open window matching '{target_phrase}' was found after completion.",
                            f"I tried to open {target_phrase}, but I could not confirm its window opened.",
                        )
            except Exception:
                pass

    # 3. Trailing no-change UI action fake-done check (a single lucky pixel/clock change must not hide dead clicks)
    ui_tools = [t for t in executed_tools if t.get("tool") == "lobo_ui_act"]
    if ui_tools and not re.search(r"\b(delete|remove|send|message|email|pay|purchase|shutdown|restart)\b", pl):
        nochange_flags = ['"screen_changed": false' in str(t.get("snippet") or "").lower() for t in ui_tools]
        if all(nochange_flags) or (len(nochange_flags) >= 2 and all(nochange_flags[-2:])):
            return (
                False,
                "Final lobo_ui_act call(s) returned screen_changed=false.",
                "I tried the screen actions, but the screen did not visibly change, so I could not verify completion.",
            )

    return True, "", ""


def _capture_vl_verify_snapshot(user_prompt: str) -> tuple[Optional[str], str, str]:
    """Capture a compact <=960px RGB JPEG data URL of the active window (or screen) plus title & URL."""
    if sys.platform != "win32":
        return None, "", ""
    title = ""
    live_url = ""
    region: Optional[tuple[int, int, int, int]] = None
    try:
        from ui_inspector import _read_browser_address_bar_url
        from windows_cua_backend import _capture_screen_region, _enum_visible_windows

        wins = _enum_visible_windows(include_minimized=False) or []
        fg = next((w for w in wins if w.get("is_foreground")), wins[0] if wins else None)
        wants_full = bool(re.search(r"\b(desktop|taskbar|whole screen|full screen|fullscreen|monitor|wallpaper)\b", str(user_prompt or ""), re.IGNORECASE))
        if fg:
            title = str(fg.get("title") or "").strip()
            app_low = str(fg.get("app") or "").lower()
            hwnd = int(fg.get("window_id") or 0)
            if hwnd and any(b in app_low for b in ("chrome", "msedge", "edge", "brave", "firefox", "chromium")):
                try:
                    live_url = str(_read_browser_address_bar_url(hwnd) or "").strip()
                except Exception:
                    live_url = ""
            b = fg.get("bounds")
            if not wants_full and isinstance(b, (list, tuple)) and len(b) == 4:
                bx, by, bw, bh = int(b[0]), int(b[1]), int(b[2]), int(b[3])
                if bw >= 200 and bh >= 150:
                    region = (bx, by, bw, bh)
        img, *_ = _capture_screen_region(region)
        if img is None and region is not None:
            img, *_ = _capture_screen_region(None)
        if img is None:
            return None, title, live_url

        import base64
        import io
        from PIL import Image

        max_dim = max(512, min(1280, int(os.getenv("LOBO_VL_VERIFY_MAX_DIM", "960"))))
        jpeg_q = max(50, min(88, int(os.getenv("LOBO_VL_VERIFY_JPEG_QUALITY", "72"))))
        rgb = img.convert("RGB")
        if max(rgb.size) > max_dim:
            rgb.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        rgb.save(buf, format="JPEG", quality=jpeg_q, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        return f"data:image/jpeg;base64,{b64}", title, live_url
    except Exception as exc:
        logger.debug("VL verify screen capture skipped: %s", exc)
        return None, title, live_url


def _resolve_vl_verify_routes(ai_config: Optional[dict[str, Any]] = None) -> list[dict[str, str]]:
    """Return ordered VL endpoints for post-completion visual verification (NVIDIA 120B VL first, Groq VL fallback)."""
    routes: list[dict[str, str]] = []
    keys = _resolve_ai_keys(ai_config)
    if keys.get("nvidia_key"):
        routes.append(
            {
                "provider": "nvidia",
                "base_url": "https://integrate.api.nvidia.com/v1",
                "api_key": keys["nvidia_key"],
                "model": keys["nvidia_vision_model"] or "nvidia/nemotron-3.5-super-vl-120b-a12b",
            }
        )
    if keys.get("groq_key"):
        groq_route = {
            "provider": "custom",
            "base_url": "https://api.groq.com/openai/v1",
            "api_key": keys["groq_key"],
            "model": keys["groq_vision_model"] or "qwen/qwen3.8-27b",
            "api_mode": "chat_completions",
        }
        if not any(r.get("base_url") == groq_route["base_url"] and r.get("model") == groq_route["model"] for r in routes):
            routes.append(groq_route)
    primary = _resolve_vision_route_from_config(ai_config)
    if primary and primary.get("base_url") and primary.get("api_key") and primary.get("model"):
        if not any(r.get("base_url") == primary["base_url"] and r.get("model") == primary["model"] for r in routes):
            routes.append(primary)
    return routes


def _capture_verifier_ui_structure(max_chars: int = 1400) -> dict[str, Any]:
    """Capture a compact pin-to-pin UI element map (no extra screenshot) when verification fails."""
    if sys.platform != "win32":
        return {}
    try:
        import ui_inspector

        snap = ui_inspector.inspect_ui(
            filter_kind="summary",
            include_image=False,
            include_dom=True,
            max_per_category=8,
        )
        if not isinstance(snap, dict):
            return {}
        compact: dict[str, Any] = {
            "app": str(snap.get("app") or "")[:48],
            "window": str(snap.get("window") or "")[:100],
            "url": str(snap.get("url") or "")[:180],
        }
        for key in ("buttons", "inputs", "icons", "tabs_menus", "links", "canvas_rect", "scroll_pct", "scroll_hint", "truncated", "total_matched", "blockers", "open_windows"):
            val = snap.get(key)
            if val:
                compact[key] = val[:8] if isinstance(val, list) else val
        hint = str(snap.get("strategy_hint") or "").strip()
        if hint:
            compact["strategy_hint"] = hint[:240]
        # Hard size cap so verifier diagnostics never bloat orchestrator prompts
        encoded = json.dumps(compact, ensure_ascii=False)
        if len(encoded) > max_chars:
            for trim_k in ("links", "open_windows", "tabs_menus"):
                compact.pop(trim_k, None)
                if len(json.dumps(compact, ensure_ascii=False)) <= max_chars:
                    break
        if len(json.dumps(compact, ensure_ascii=False)) > max_chars:
            for trim_k in ("buttons", "inputs"):
                if isinstance(compact.get(trim_k), list):
                    compact[trim_k] = compact[trim_k][:4]
        return compact
    except Exception as exc:
        logger.debug("Verifier UI structure capture skipped: %s", exc)
        return {}


def _parse_vl_verifier_report(raw_text: str) -> Optional[dict[str, Any]]:
    """Parse structured VL Verifier JSON report (compact on done=True, diagnostic on done=False)."""
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", str(raw_text or ""), flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.IGNORECASE).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        obj = json.loads(cleaned[start : end + 1])
    except Exception:
        return None
    if not isinstance(obj, dict) or not isinstance(obj.get("done"), bool):
        return None
    return {
        "done": bool(obj["done"]),
        "reason": str(obj.get("reason") or "").strip()[:220],
        "screen_layout": str(obj.get("screen_layout") or "").strip()[:420],
        "visible_evidence": str(obj.get("visible_evidence") or "").strip()[:260],
        "likely_root_cause": str(obj.get("likely_root_cause") or "").strip()[:260],
        "recommended_fix": str(obj.get("recommended_fix") or "").strip()[:260],
    }


def _parse_vl_verify_verdict(raw_text: str) -> Optional[tuple[bool, str]]:
    """Parse strict JSON verdict ``{"done": bool, "reason": str}`` from VL output."""
    report = _parse_vl_verifier_report(raw_text)
    if report is None:
        return None
    return bool(report["done"]), str(report.get("reason") or "")[:180]


def _vl_verify_detailed(
    user_prompt: str,
    final_raw: str,
    executed_tools: list[dict[str, Any]],
    *,
    ai_config: Optional[dict[str, Any]] = None,
    on_start: Optional[Callable[[], None]] = None,
) -> dict[str, Any]:
    """Run fast VL visual verification and return a structured Verifier Report for the Orchestrator.

    When ``done`` is ``False``, attaches pin-to-pin ``screen_layout``, ``visible_evidence``,
    ``likely_root_cause``, ``recommended_fix``, and live ``ui_structure`` (UIA/OCR/DOM elements)
    so the Orchestrator can picture the exact screen and craft an overcoming prompt.
    Fails neutral (``{"checked": False, "done": None, ...}``) when disabled, non-UI, or unavailable.
    """
    neutral: dict[str, Any] = {
        "role": "verifier",
        "checked": False,
        "done": None,
        "model": "",
        "reason": "",
        "screen_layout": "",
        "visible_evidence": "",
        "likely_root_cause": "",
        "recommended_fix": "",
        "ui_structure": {},
        "honest_reply": "",
    }
    if (os.getenv("LOBO_VL_VERIFY_ENABLED", "1") or "1").strip().lower() in {"0", "false", "no", "off"}:
        return neutral
    pl = str(user_prompt or "").strip()
    fl = str(final_raw or "").strip()
    if not pl or not fl:
        return neutral
    if _HONEST_FAILURE_RE.search(fl.lower()) or not _CLAIMS_DONE_RE.search(fl.lower()):
        return neutral
    if not any(t.get("ok") and t.get("tool") in _UI_VERIFY_TOOLS for t in executed_tools):
        return neutral

    routes = _resolve_vl_verify_routes(ai_config)
    now = time.monotonic()
    active_routes = [
        r for r in routes
        if _GLOBAL_VL_VERIFY_COOLDOWNS.get((str(r.get("base_url") or ""), str(r.get("model") or "")), 0.0) <= now
    ]
    if not active_routes:
        return neutral

    # Give newly launched heavy GUI apps (VS Code, browsers, editors) ~1.8s to finish rendering before VL inspects.
    if sys.platform == "win32" and executed_tools:
        last_t = executed_tools[-1]
        last_args = last_t.get("args") if isinstance(last_t.get("args"), dict) else {}
        if (
            last_t.get("ok")
            and last_t.get("tool") == "lobo_desktop_media_and_os"
            and (
                str(last_args.get("kind") or "").lower() == "app"
                or '"action": "launch"' in str(last_t.get("snippet") or "").lower()
            )
        ):
            try:
                settle_s = max(0.0, min(4.0, float(os.getenv("LOBO_VL_LAUNCH_SETTLE_SEC", "1.0"))))
            except Exception:
                settle_s = 1.0
            if settle_s > 0:
                target_hint = str(last_args.get("target") or last_args.get("name") or last_args.get("app") or "").strip().lower()
                end_t = time.monotonic() + settle_s
                if target_hint:
                    while time.monotonic() < end_t:
                        try:
                            import win32gui

                            fg_t = (win32gui.GetWindowText(win32gui.GetForegroundWindow()) or "").lower()
                            if target_hint in fg_t:
                                time.sleep(0.25)
                                break
                        except Exception:
                            break
                        time.sleep(0.15)
                else:
                    time.sleep(min(0.6, settle_s))

    data_url, active_title, live_url = _capture_vl_verify_snapshot(pl)
    if not data_url:
        return neutral

    if callable(on_start):
        try:
            on_start()
        except Exception:
            pass

    tools_digest = [
        {"tool": str(t.get("tool") or ""), "ok": bool(t.get("ok")), "snippet": str(t.get("snippet") or "")[:140]}
        for t in executed_tools[-6:]
    ]
    verify_prompt = (
        "You are the Diagnostic Visual Verifier for a Windows desktop agent.\n"
        f"User task: {pl[:300]}\n"
        f"Agent claims: {fl[:220]}\n"
        f"Active window: {active_title[:120] or 'N/A'}\n"
        f"Browser URL: {live_url[:200] or 'N/A'}\n"
        f"Recent tool calls: {json.dumps(tools_digest, ensure_ascii=False)[:420]}\n"
        "Inspect the screenshot carefully. Did the EXACT requested task VISUALLY succeed?\n"
        "Strict fidelity check: NEVER mark done=true for a partial, wrong, or approximate result "
        "(e.g. a straight line/dot when asked for a circle, a rectangle instead of a triangle, a blank canvas, "
        "a script claim 'drawn/done' with wrong pixels, a search-results page when asked to play a video, or an empty input).\n"
        'If YES, reply compact JSON: {"done": true, "reason": "short evidence <=15 words"}\n'
        "If NO, send a detailed diagnostic report to the Orchestrator so it can picture the EXACT screen and fix the root cause:\n"
        '{"done": false, "reason": "exact missing/wrong result", '
        '"screen_layout": "top bar / left panel / center canvas / popup / focus / selected tool & visible labels", '
        '"visible_evidence": "what IS visible vs what is missing", '
        '"likely_root_cause": "why it likely failed (e.g. cursor moved without press-hold-drag-release, wrong tool selected, unfocused input, popup blocking, missed click, still on search results, hidden hover menu)", '
        '"recommended_fix": "concrete action sequence or strategy change to succeed next"}\n'
        "Reply ONLY raw JSON (no markdown)."
    )
    timeout_s = max(3.0, min(15.0, float(os.getenv("LOBO_VL_VERIFY_TIMEOUT_SEC", "9"))))
    max_tok = max(160, min(420, int(os.getenv("LOBO_VL_VERIFY_MAX_TOKENS", "300"))))
    for route in active_routes:
        base_url = str(route["base_url"]).rstrip("/")
        model = str(route["model"])
        cd_key = (base_url, model)
        payload = {
            "model": model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": verify_prompt},
                        {"type": "image_url", "image_url": {"url": data_url}},
                    ],
                }
            ],
            "max_tokens": max_tok,
            "temperature": 0,
        }
        try:
            import urllib.error
            import urllib.request

            t0 = time.monotonic()
            req = urllib.request.Request(
                f"{base_url}/chat/completions",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {route['api_key']}",
                    "Content-Type": "application/json",
                    "User-Agent": "lobo/1.0",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                body = json.loads(resp.read().decode("utf-8", "replace"))
            content = str((((body.get("choices") or [{}])[0] or {}).get("message") or {}).get("content") or "")
            parsed = _parse_vl_verifier_report(content)
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            if parsed is None:
                logger.debug("VL verify (%s) returned unparseable output in %.0fms: %r", model, elapsed_ms, content[:140])
                continue
            is_done = bool(parsed["done"])
            reason = str(parsed["reason"] or "")
            logger.info("VL UI verify (%s, %.0fms): done=%s reason=%s", model, elapsed_ms, is_done, reason)
            if not is_done:
                detail = reason or "Visual check did not confirm the requested state on screen."
                ui_struct = _capture_verifier_ui_structure()
                return {
                    "role": "verifier",
                    "checked": True,
                    "done": False,
                    "model": model,
                    "reason": detail,
                    "screen_layout": parsed["screen_layout"],
                    "visible_evidence": parsed["visible_evidence"],
                    "likely_root_cause": parsed["likely_root_cause"],
                    "recommended_fix": parsed["recommended_fix"],
                    "ui_structure": ui_struct,
                    "honest_reply": f"I attempted that, but visual verification did not confirm completion: {detail}",
                }
            return {
                **neutral,
                "checked": True,
                "done": True,
                "model": model,
                "reason": reason,
            }
        except Exception as exc:
            err_s = str(exc)
            cd_sec = 0.0
            code = getattr(exc, "code", None)
            if code == 429 or "429" in err_s:
                cd_sec = 30.0
                hdrs = getattr(exc, "headers", None)
                ra = hdrs.get("Retry-After") if hdrs else None
                try:
                    if ra is not None:
                        cd_sec = max(10.0, min(120.0, float(ra)))
                except Exception:
                    pass
            elif code in (502, 503, 504) or re.search(r"503|degraded|temporarily unavailable|content safety|timed out", err_s, re.IGNORECASE):
                cd_sec = 600.0
            if cd_sec > 0.0:
                _GLOBAL_VL_VERIFY_COOLDOWNS[cd_key] = time.monotonic() + cd_sec
            logger.warning("VL UI verify failed on %s (cooldown=%.0fs): %s", model, cd_sec, err_s[:160])
            continue
    return neutral


def _vl_verify_task_outcome(
    user_prompt: str,
    final_raw: str,
    executed_tools: list[dict[str, Any]],
    *,
    ai_config: Optional[dict[str, Any]] = None,
    on_start: Optional[Callable[[], None]] = None,
) -> tuple[bool, str, str]:
    """Use a fast VL model (Groq qwen/qwen3.8-27b first) to visually confirm UI task completion.

    Returns ``(verified, reason, honest_fallback_reply)``.
    Fails neutral ``(True, '', '')`` when disabled, non-UI, or VL endpoint is unavailable/errored.
    """
    report = _vl_verify_detailed(
        user_prompt,
        final_raw,
        executed_tools,
        ai_config=ai_config,
        on_start=on_start,
    )
    if not report.get("checked") or report.get("done") is not False:
        return True, "", ""
    model = str(report.get("model") or "vl")
    detail = str(report.get("reason") or "Visual check did not confirm the requested state on screen.")
    return (
        False,
        f"VL check ({model}): {detail}",
        str(report.get("honest_reply") or f"I attempted that, but visual verification did not confirm completion: {detail}"),
    )


def _build_live_env_line() -> str:
    """Build a fast (<50ms), secret-free runtime snapshot for Hermes's system prompt."""
    parts: list[str] = []
    # Foreground + open visible apps (Win32, instant)
    try:
        if sys.platform == "win32":
            import windows_cua_backend as wcb

            wins = wcb._enum_visible_windows(include_minimized=False) or []
            fg = next((w for w in wins if w.get("is_foreground")), None)
            if fg:
                title = str(fg.get("title") or "").strip().replace('"', "'")[:55]
                app = str(fg.get("app") or "").strip().removesuffix(".exe")[:24]
                if title or app:
                    parts.append(f'fg="{app}: {title}"' if app and title else f'fg="{title or app}"')
            apps_seen: list[str] = []
            for w in wins:
                a = str(w.get("app") or "").strip().removesuffix(".exe")[:20]
                if a and a.lower() not in {x.lower() for x in apps_seen}:
                    apps_seen.append(a)
                if len(apps_seen) >= 10:
                    break
            if apps_seen:
                parts.append(f"open=[{', '.join(apps_seen)}]")
    except Exception:
        pass

    # Chrome CDP :9222 TCP reachability (<=50ms, no HTTP blocking)
    cdp_open = False
    try:
        import socket

        with socket.create_connection(("127.0.0.1", 9222), timeout=0.05):
            cdp_open = True
    except OSError:
        cdp_open = False
    parts.append(f"cdp9222={'open' if cdp_open else 'closed'}")

    # Active vision route (zero network, never exposes credentials)
    try:
        vroute = _resolve_vision_route_from_config(_ACTIVE_AI_CONFIG.get() or None)
        if vroute and vroute.get("model"):
            vbase = str(vroute.get("base_url") or "").lower()
            vprov = "groq" if "groq.com" in vbase else ("nvidia" if "nvidia.com" in vbase else ("gemini" if "googleapis.com" in vbase else str(vroute.get("provider") or "vision")))
            parts.append(f"vision={vprov}/{str(vroute['model']).split('/')[-1][:28]}")
        else:
            parts.append("vision=off")
    except Exception:
        pass

    return f"LIVE: {' | '.join(parts)}" if parts else ""

# Per-turn execution context so registered Hermes tools stay bound cleanly per turn
_ACTIVE_TURN_CTX: ContextVar[Optional["HermesTurnBridgeContext"]] = ContextVar(
    "_lobo_hermes_turn_ctx", default=None
)
_ACTIVE_AI_CONFIG: ContextVar[dict[str, str]] = ContextVar(
    "_lobo_hermes_ai_config", default={}
)
_REGISTER_LOCK = threading.Lock()
_LOBO_TOOLS_REGISTERED = False
_HERMES_PREWARMED = False
# Shared cross-component endpoint cooldown map (Hermes + light chat skip DEGRADED/410 models together).
_GLOBAL_ENDPOINT_COOLDOWNS: dict[tuple[str, str], float] = {}

_DISCOVER_CACHE_HOME: Optional[str] = None
_VISION_HOOK_INSTALLED = False
_BROWSER_HOOK_INSTALLED = False
_ORIG_GET_AUX_TASK_CONFIG: Optional[Callable[..., dict[str, Any]]] = None
_ORIG_RESOLVE_EXECUTABLE: Optional[Callable[[], Optional[str]]] = None


@dataclass
class HermesTurnBridgeContext:
    """Thread/task-scoped runtime dependencies accessible to custom LOBO tools."""

    harness_http_url: str = "http://127.0.0.1:8788"
    harness_http_token: str = ""
    esp32_rpc: Optional[Callable[[str, dict[str, Any]], Awaitable[bool]]] = None
    consent_gate: Any = None
    event_loop: Any = None
    scripts_dir: Optional[str] = None
    learnings_path: Optional[str] = None
    undo_dir: Optional[str] = None
    cancel_event: Optional[threading.Event] = None
    active_agent: Any = None
    step_observer: Optional[Callable[[dict[str, Any]], None]] = None
    language: str = "en"


@dataclass
class HermesRunResult:
    """Structured outcome returned by HermesDesktopHarness."""

    ok: bool
    final_response: str
    spoken_reply: str
    executed_tools: list[dict[str, Any]] = field(default_factory=list)
    verification_evidence: list[str] = field(default_factory=list)
    api_calls: int = 0
    provider: str = ""
    model: str = ""
    error: str = ""
    completed: bool = True
    needs_clarification: bool = False
    clarify_questions: list[dict[str, Any]] = field(default_factory=list)
    orchestrated: bool = False
    orchestrator_model: str = ""
    plan: list[str] = field(default_factory=list)
    step_results: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "success": self.ok,
            "verified": self.ok and self.completed,
            "final_response": self.final_response,
            "spoken_reply": self.spoken_reply,
            "spokenReply": self.spoken_reply,
            "spokenConfirmation": self.spoken_reply,
            "executed_tools": self.executed_tools,
            "verification_evidence": self.verification_evidence,
            "api_calls": self.api_calls,
            "provider": self.provider,
            "model": self.model,
            "completed": self.completed,
            "needs_clarification": self.needs_clarification,
            "clarify_questions": self.clarify_questions,
            "orchestrated": self.orchestrated,
            "orchestrator_model": self.orchestrator_model,
            "plan": list(self.plan),
            "step_results": list(self.step_results),
            "error": self.error,
        }


def sanitize_spoken_reply(text: str, *, fallback: str = "Done.") -> str:
    """Normalize agent output into clean TTS-safe natural speech for LOBO."""
    cleaned = re.sub(r"```[\s\S]*?```", " ", str(text or ""))
    cleaned = re.sub(r"`([^`]+)`", r"\1", cleaned)
    cleaned = re.sub(r"https?://\S+", "", cleaned)
    cleaned = re.sub(r"[A-Za-z]:\\[^\s,;]+", "", cleaned)
    cleaned = re.sub(r"[\*#_~>|]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return fallback
    if len(cleaned) > 360:
        cut = cleaned[:357]
        if "." in cut:
            cut = cut.rsplit(".", 1)[0] + "."
        else:
            cut = cut.rstrip() + "..."
        return cut
    return cleaned


def _resolve_ai_keys(ai_config: Optional[dict[str, Any]] = None) -> dict[str, str]:
    """Merge per-turn UI/companion `aiConfig` keys over environment variables."""
    cfg = ai_config if isinstance(ai_config, dict) else {}

    def _pick(*names: str, default: str = "") -> str:
        for name in names:
            val = str(cfg.get(name) or "").strip()
            if val:
                return val
        for name in names:
            if name.isupper():
                val = (os.getenv(name) or "").strip()
                if val:
                    return val
        return default

    return {
        "nvidia_key": _pick("nvidiaApiKey", "nvidia_api_key", "NVIDIA_API_KEY"),
        "nvidia_model": _pick("nvidiaModel", "nvidia_model", "NVIDIA_MODEL", default="nvidia/nemotron-3.5-super-vl-120b-a12b"),
        "nvidia_vision_model": _pick("nvidiaVisionModel", "nvidia_vision_model", "NVIDIA_VISION_MODEL", default="nvidia/nemotron-3.5-super-vl-120b-a12b"),
        "groq_key": _pick("groqApiKey", "groq_api_key", "GROQ_API_KEY"),
        "groq_vision_model": _pick("groqVisionModel", "groq_vision_model", "GROQ_VISION_MODEL", default="qwen/qwen3.8-27b"),
        "gemini_key": _pick("geminiApiKey", "gemini_api_key", "GEMINI_API_KEY", "GOOGLE_API_KEY"),
        "gemini_model": _pick("geminiModel", "gemini_model", "GEMINI_MODEL", default="gemini-2.5-flash"),
        "openrouter_key": _pick("openrouterApiKey", "openrouter_api_key", "OPENROUTER_API_KEY"),
        "openrouter_model": _pick("openrouterModel", "openrouter_model", "OPENROUTER_MODEL", default="google/gemini-2.5-flash"),
        "openai_key": _pick("openaiApiKey", "openai_api_key", "OPENAI_API_KEY"),
        "openai_base_url": _pick("openaiBaseUrl", "openai_base_url", "OPENAI_BASE_URL", default="https://api.openai.com/v1").rstrip("/"),
        "openai_model": _pick("openaiModel", "openai_model", "OPENAI_MODEL", default="gpt-4o-mini"),
    }


def _resolve_vision_route_from_config(ai_config: Optional[dict[str, Any]] = None) -> dict[str, str]:
    """Build an auxiliary.vision route from active LOBO API keys for headless Hermes runs."""
    keys = _resolve_ai_keys(ai_config)
    pref = (os.getenv("LLM_PROVIDER") or "").strip().lower()
    g_key = keys["gemini_key"]
    # AI Studio OpenAI-compat endpoint rejects OAuth/Vertex `AQ.*` keys with 401 ACCESS_TOKEN_TYPE_UNSUPPORTED.
    gemini_ok = bool(g_key and not g_key.startswith("AQ."))

    def _nvidia_route() -> dict[str, str]:
        return {
            "provider": "custom",
            "base_url": "https://integrate.api.nvidia.com/v1",
            "api_key": keys["nvidia_key"],
            "model": keys["nvidia_vision_model"] or "nvidia/nemotron-3.5-super-vl-120b-a12b",
            "api_mode": "chat_completions",
        }

    def _gemini_route() -> dict[str, str]:
        return {
            "provider": "custom",
            "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
            "api_key": g_key,
            "model": keys["gemini_model"] or "gemini-2.5-flash",
            "api_mode": "chat_completions",
        }

    def _groq_route() -> dict[str, str]:
        return {
            "provider": "custom",
            "base_url": "https://api.groq.com/openai/v1",
            "api_key": keys["groq_key"],
            "model": keys["groq_vision_model"] or "qwen/qwen3.8-27b",
            "api_mode": "chat_completions",
        }

    # Prefer Groq vision (fast multimodal, ~1.8k tok/call) ahead of NVIDIA when configured.
    if keys["groq_key"]:
        return _groq_route()
    if pref == "nvidia" and keys["nvidia_key"]:
        return _nvidia_route()
    if gemini_ok:
        return _gemini_route()
    if keys["nvidia_key"]:
        return _nvidia_route()
    if keys["openai_key"]:
        return {
            "provider": "custom",
            "base_url": keys["openai_base_url"] or "https://api.openai.com/v1",
            "api_key": keys["openai_key"],
            "model": keys["openai_model"] or "gpt-4o-mini",
            "api_mode": "chat_completions",
        }
    if keys["openrouter_key"]:
        return {
            "provider": "openrouter",
            "api_key": keys["openrouter_key"],
            "model": keys["openrouter_model"] or "google/gemini-2.5-flash",
        }
    return {}


def install_lobo_auxiliary_vision_bridge(ai_config: Optional[dict[str, Any]] = None) -> None:
    """Bridge LOBO cloud API keys into Hermes `auxiliary.vision` without editing user YAML."""
    global _VISION_HOOK_INSTALLED, _ORIG_GET_AUX_TASK_CONFIG
    if isinstance(ai_config, dict) and ai_config:
        _ACTIVE_AI_CONFIG.set({str(k): str(v) for k, v in ai_config.items() if isinstance(v, str) and v.strip()})
    with _REGISTER_LOCK:
        if _VISION_HOOK_INSTALLED:
            return
        try:
            import agent.auxiliary_task_config as aux_cfg
            import agent.auxiliary_client as aux_client
        except Exception as exc:
            logger.debug("Could not install Hermes vision auxiliary bridge: %s", exc)
            return

        orig_task_config = aux_cfg._task_config
        _ORIG_GET_AUX_TASK_CONFIG = orig_task_config

        def _lobo_task_config(task: str, _seen: frozenset) -> dict[str, Any]:
            base = dict(orig_task_config(task, _seen) or {})
            if str(task or "").strip() != "vision":
                return base
            explicit_provider = str(base.get("provider") or "").strip().lower()
            has_pin = (
                (explicit_provider not in ("", "auto"))
                or bool(str(base.get("base_url") or "").strip())
                or bool(str(base.get("api_key") or "").strip())
                or bool(str(base.get("model") or "").strip())
            )
            if has_pin:
                return base
            route = _resolve_vision_route_from_config(_ACTIVE_AI_CONFIG.get() or None)
            if route:
                return {**base, **route}
            return base

        aux_cfg._task_config = _lobo_task_config
        # Hermes' auxiliary_client._forwards_max_tokens omits api.groq.com, silently dropping
        # LOBO's max_tokens=240 cap so Groq defaults to 2048 and 429s every vision call
        # ("OTPM Limit 1000, Requested 2048"). Forward explicit max_tokens on Groq routes.
        _orig_forwards_max_tokens = getattr(aux_client, "_forwards_max_tokens", None)
        if callable(_orig_forwards_max_tokens) and not getattr(_orig_forwards_max_tokens, "_lobo_groq_max", False):
            def _lobo_forwards_max_tokens(
                provider: str,
                provider_norm: str,
                model: str,
                effective_base: str,
                task: Optional[str],
            ) -> bool:
                if "groq.com" in str(effective_base or "").lower():
                    return True
                return bool(_orig_forwards_max_tokens(provider, provider_norm, model, effective_base, task))

            _lobo_forwards_max_tokens._lobo_groq_max = True  # type: ignore[attr-defined]
            aux_client._forwards_max_tokens = _lobo_forwards_max_tokens
        # Wrap vision_tools._run_analysis with a 60s circuit-breaker for transient 503/404 outages
        # so dead cloud vision never stalls turns 5s/call or dumps repeated tracebacks.
        try:
            import tools.vision_tools as _vt

            # Never let vision-capable NVIDIA main models (e.g. qwen4-35b-a3b, nemotron-3.5-super-vl-120b)
            # bypass auxiliary.vision (Groq qwen/qwen3.8-27b) via the native fast path: inline base64 PNGs
            # sent to NVIDIA trigger HTTP 503 "content safety screening is temporarily unavailable" and blow up context (37-63 KB).
            _orig_native_fast = getattr(_vt, "_should_use_native_vision_fast_path", None)
            if callable(_orig_native_fast) and not getattr(_orig_native_fast, "_lobo_wrapped", False):
                def _lobo_should_use_native_vision_fast_path() -> bool:
                    vroute = _resolve_vision_route_from_config(_ACTIVE_AI_CONFIG.get() or None)
                    vbase = str((vroute or {}).get("base_url") or "").lower()
                    if "groq.com" in vbase:
                        return False
                    return bool(_orig_native_fast())

                _lobo_should_use_native_vision_fast_path._lobo_wrapped = True  # type: ignore[attr-defined]
                _vt._should_use_native_vision_fast_path = _lobo_should_use_native_vision_fast_path

            _orig_aux_kwargs = getattr(_vt, "_aux_call_kwargs", None)
            if callable(_orig_aux_kwargs) and not getattr(_orig_aux_kwargs, "_lobo_groq_cap", False):
                def _shrink_data_url_for_groq(url: str, max_dim: int = 1024, quality: int = 75) -> str:
                    if not isinstance(url, str) or not url.startswith("data:image/"):
                        return url
                    comma = url.find(",")
                    if comma < 0:
                        return url
                    try:
                        import base64
                        import io
                        from PIL import Image

                        raw = base64.b64decode(url[comma + 1 :])
                        with Image.open(io.BytesIO(raw)) as im:
                            if max(im.size) <= max_dim and url.startswith("data:image/jpeg;") and len(raw) <= 140_000:
                                return url
                            rgb = im.convert("RGB")
                            if max(rgb.size) > max_dim:
                                rgb.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
                            buf = io.BytesIO()
                            rgb.save(buf, format="JPEG", quality=quality, optimize=True)
                            jpeg_bytes = buf.getvalue()
                        if len(jpeg_bytes) < len(raw):
                            return "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes).decode("ascii")
                    except Exception:
                        pass
                    return url

                def _lobo_aux_call_kwargs(messages: Any, model: Any, default_timeout: Any, **kw: Any) -> dict[str, Any]:
                    out = dict(_orig_aux_kwargs(messages, model, default_timeout, **kw) or {})
                    try:
                        vroute = _resolve_vision_route_from_config(_ACTIVE_AI_CONFIG.get() or None)
                        vbase = str((vroute or {}).get("base_url") or "").lower()
                        if "groq.com" in vbase:
                            # Groq free tier enforces strict 1,000 OTPM & 7,000 ITPM caps on qwen/qwen3.8-27b;
                            # downscale screenshots to <=1024px JPEG q=75 and cap max_tokens=240.
                            out["max_tokens"] = int(os.getenv("LOBO_GROQ_VISION_MAX_TOKENS", "240"))
                            max_dim = max(512, min(1536, int(os.getenv("LOBO_GROQ_VISION_MAX_DIM", "1024"))))
                            jpeg_q = max(50, min(90, int(os.getenv("LOBO_GROQ_VISION_JPEG_QUALITY", "75"))))
                            msgs = out.get("messages")
                            if isinstance(msgs, list) and msgs and isinstance(msgs[0], dict):
                                content = msgs[0].get("content")
                                if isinstance(content, list) and content:
                                    new_c: list[Any] = []
                                    for item in content:
                                        if isinstance(item, dict) and item.get("type") == "text":
                                            txt = str(item.get("text") or "")
                                            if "ultra-concise" not in txt.lower():
                                                txt = f"{txt}\nBe ultra-concise (<=6 short bullet lines, exact visible labels/positions only)."
                                            new_c.append(dict(item, text=txt))
                                        elif isinstance(item, dict) and item.get("type") == "image_url" and isinstance(item.get("image_url"), dict):
                                            old_url = str(item["image_url"].get("url") or "")
                                            new_url = _shrink_data_url_for_groq(old_url, max_dim=max_dim, quality=jpeg_q)
                                            new_c.append(dict(item, image_url=dict(item["image_url"], url=new_url)))
                                        else:
                                            new_c.append(item)
                                    out["messages"] = [dict(msgs[0], content=new_c), *msgs[1:]]
                    except Exception:
                        pass
                    return out

                _lobo_aux_call_kwargs._lobo_groq_cap = True  # type: ignore[attr-defined]
                _vt._aux_call_kwargs = _lobo_aux_call_kwargs

            _orig_run_analysis = getattr(_vt, "_run_analysis", None)
            if callable(_orig_run_analysis) and not getattr(_orig_run_analysis, "_lobo_cb_wrapped", False):
                _cb_state: dict[str, Any] = {"open_until": 0.0, "last_err": ""}
                _vision_cache: dict[str, tuple[float, str]] = {}
                _vision_dedupe_ttl = float(os.getenv("LOBO_VISION_DEDUPE_TTL_SEC", "15"))

                def _vision_cache_key(kind: Any, source: Any, prompt: Any) -> Optional[str]:
                    src_s = str(source or "").strip()
                    if not src_s:
                        return None
                    try:
                        import hashlib

                        if src_s.startswith("data:image/"):
                            src_sig = hashlib.sha1(src_s.encode("utf-8", errors="ignore")).hexdigest()
                        elif not src_s.startswith(("http://", "https://")) and Path(src_s).is_file():
                            src_sig = hashlib.sha1(Path(src_s).read_bytes()).hexdigest()
                        else:
                            src_sig = hashlib.sha1(src_s.encode("utf-8", errors="ignore")).hexdigest()
                        p_norm = str(prompt or "").strip().lower()[:240]
                        return f"{kind}:{src_sig}:{hashlib.sha1(p_norm.encode('utf-8', errors='ignore')).hexdigest()[:12]}"
                    except Exception:
                        return None

                def _parse_retry_after_sec(text: str, default: float = 20.0) -> float:
                    m_ms = re.search(r"try again in\s+(\d+(?:\.\d+)?)\s*ms", text, re.IGNORECASE)
                    if m_ms:
                        return max(5.0, min(65.0, float(m_ms.group(1)) / 1000.0 + 1.0))
                    m_s = re.search(r"try again in\s+(\d+(?:\.\d+)?)\s*s", text, re.IGNORECASE)
                    if m_s:
                        return max(5.0, min(65.0, float(m_s.group(1)) + 1.0))
                    return default

                async def _guarded_run_analysis(*args: Any, **kwargs: Any) -> Any:
                    kind_arg = args[0] if len(args) > 0 else kwargs.get("kind", "image")
                    src_arg = args[1] if len(args) > 1 else kwargs.get("source", "")
                    prompt_arg = args[2] if len(args) > 2 else kwargs.get("user_prompt", "")
                    cache_key = _vision_cache_key(kind_arg, src_arg, prompt_arg)
                    now_m = time.monotonic()
                    if cache_key and _vision_dedupe_ttl > 0:
                        cached = _vision_cache.get(cache_key)
                        if cached and (now_m - cached[0]) < _vision_dedupe_ttl:
                            logger.info("vision_analyze cache hit (saved duplicate cloud vision call)")
                            return cached[1]
                    if now_m < float(_cb_state["open_until"]):
                        wait_s = max(1, int(float(_cb_state["open_until"]) - now_m + 0.99))
                        return json.dumps(
                            {
                                "success": False,
                                "error": "vision_temporarily_unavailable_circuit_open",
                                "analysis": (
                                    f"Cloud vision is temporarily unavailable ({_cb_state['last_err'] or '503'}). "
                                    f"Do NOT retry vision_analyze for ~{wait_s}s — use lobo_inspect_ui(filter='buttons'|'all', query=...) "
                                    "with origin tags, lobo_ui_act(hover/click/key), or hotkeys instead."
                                ),
                            }
                        )
                    raw_res = await _orig_run_analysis(*args, **kwargs)
                    try:
                        res_str = str(raw_res or "")
                        low = res_str.lower()
                        if cache_key and _vision_dedupe_ttl > 0 and '"success": true' in low:
                            _vision_cache[cache_key] = (time.monotonic(), res_str)
                            if len(_vision_cache) > 24:
                                oldest = min(_vision_cache.items(), key=lambda kv: kv[1][0])[0]
                                _vision_cache.pop(oldest, None)
                        if '"success": false' in low and any(
                            k in low for k in ("429", "rate_limit", "rate limit", "tokens per minute")
                        ):
                            cooldown = _parse_retry_after_sec(res_str, default=20.0)
                            _cb_state["open_until"] = time.monotonic() + cooldown
                            _cb_state["last_err"] = f"Groq/vision 429 rate limit ({cooldown:.0f}s)"
                            logger.warning("Tripped vision_analyze %.0fs circuit-breaker after rate limit.", cooldown)
                            return json.dumps(
                                {
                                    "success": False,
                                    "error": "vision_rate_limited_circuit_tripped",
                                    "analysis": (
                                        f"Cloud vision hit a short rate limit (429). Wait ~{int(cooldown)}s before calling vision_analyze again — "
                                        "use lobo_inspect_ui(filter='buttons'|'all', query=...) with origin tags, "
                                        "lobo_ui_act(hover/click/key), or hotkeys right now."
                                    ),
                                }
                            )
                        if '"success": false' in low and any(
                            k in low for k in ("503", "content safety screening", "404", "not found for account")
                        ):
                            _cb_state["open_until"] = time.monotonic() + 180.0
                            _cb_state["last_err"] = "cloud vision 503/404"
                            logger.warning("Tripped vision_analyze 180s circuit-breaker after cloud vision outage.")
                            return json.dumps(
                                {
                                    "success": False,
                                    "error": "vision_temporarily_unavailable_circuit_tripped",
                                    "analysis": (
                                        "Cloud vision returned 503/404 (temporarily down). Stop calling vision_analyze — "
                                        "use lobo_inspect_ui(filter='buttons'|'all', query=...) with origin tags, "
                                        "lobo_ui_act(hover/click/key), or hotkeys instead."
                                    ),
                                }
                            )
                    except Exception:
                        pass
                    return raw_res

                _guarded_run_analysis._lobo_cb_wrapped = True  # type: ignore[attr-defined]
                _vt._run_analysis = _guarded_run_analysis
        except Exception as exc:
            logger.debug("Could not install vision_analyze circuit-breaker: %s", exc)
        _VISION_HOOK_INSTALLED = True


def _find_windows_browser_executable() -> Optional[str]:
    """Resolve an installed Chromium/Chrome/Edge binary on Windows (Playwright first)."""
    if sys.platform != "win32" and os.name != "nt":
        return None

    # 1. Playwright Chromium installs (e.g. %LOCALAPPDATA%\ms-playwright\chromium-1208\chrome-win64\chrome.exe)
    pw_roots: list[Path] = []
    env_pw = (os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or "").strip()
    if env_pw and env_pw != "0":
        pw_roots.append(Path(env_pw))
    local_app = (os.environ.get("LOCALAPPDATA") or "").strip()
    if local_app:
        pw_roots.append(Path(local_app) / "ms-playwright")
    pw_roots.append(Path.home() / "AppData" / "Local" / "ms-playwright")

    seen_roots: set[Path] = set()
    pw_candidates: list[tuple[int, Path]] = []
    for root in pw_roots:
        try:
            resolved_root = root.resolve()
        except OSError:
            resolved_root = root
        if resolved_root in seen_roots or not root.is_dir():
            continue
        seen_roots.add(resolved_root)
        try:
            for entry in root.iterdir():
                if not entry.is_dir() or not entry.name.startswith("chromium-"):
                    continue
                rev_str = entry.name.split("-", 1)[1]
                rev = int(rev_str) if rev_str.isdigit() else 0
                for sub in ("chrome-win64/chrome.exe", "chrome-win/chrome.exe"):
                    exe = entry / sub
                    if exe.is_file():
                        pw_candidates.append((rev, exe))
        except OSError:
            continue
    if pw_candidates:
        pw_candidates.sort(key=lambda item: item[0], reverse=True)
        return str(pw_candidates[0][1])

    # 2. System Google Chrome & Microsoft Edge installations
    prog_files = (os.environ.get("ProgramFiles") or r"C:\Program Files").strip()
    prog_files_x86 = (os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)").strip()
    candidate_paths: list[Path] = [
        Path(prog_files) / "Google" / "Chrome" / "Application" / "chrome.exe",
        Path(prog_files_x86) / "Google" / "Chrome" / "Application" / "chrome.exe",
    ]
    if local_app:
        candidate_paths.append(Path(local_app) / "Google" / "Chrome" / "Application" / "chrome.exe")
    candidate_paths.extend(
        [
            Path(prog_files_x86) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            Path(prog_files) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
        ]
    )
    if local_app:
        candidate_paths.append(Path(local_app) / "Microsoft" / "Edge" / "Application" / "msedge.exe")

    for cand in candidate_paths:
        try:
            if cand.is_file():
                return str(cand)
        except OSError:
            continue

    for cmd_name in ("chrome", "google-chrome", "msedge", "chromium", "chromium-browser"):
        found = shutil.which(cmd_name)
        if found and os.path.isfile(found):
            return found
    return None


def install_lobo_browser_executable_bridge() -> None:
    """Bridge ``browser.launcher._resolve_executable`` so Windows uses Playwright/Chrome/Edge cleanly."""
    global _BROWSER_HOOK_INSTALLED, _ORIG_RESOLVE_EXECUTABLE
    with _REGISTER_LOCK:
        try:
            import browser.launcher as launcher
        except Exception as exc:
            logger.debug("Could not import browser.launcher for Windows bridge: %s", exc)
            return

        current = getattr(launcher, "_resolve_executable", None)
        if _BROWSER_HOOK_INSTALLED and getattr(current, "_lobo_patched", False):
            return

        orig_resolve = current
        _ORIG_RESOLVE_EXECUTABLE = orig_resolve

        def _lobo_resolve_executable() -> Optional[str]:
            if callable(orig_resolve):
                try:
                    exe = orig_resolve()
                    if exe and os.path.isfile(exe):
                        return exe
                except Exception as exc:
                    logger.debug("Original browser.launcher._resolve_executable failed: %s", exc)
            return _find_windows_browser_executable()

        setattr(_lobo_resolve_executable, "_lobo_patched", True)
        launcher._resolve_executable = _lobo_resolve_executable
        _BROWSER_HOOK_INSTALLED = True


def resolve_hermes_endpoints(
    *,
    explicit_endpoints: Optional[list[dict[str, str]]] = None,
    ai_config: Optional[dict[str, Any]] = None,
) -> list[dict[str, str]]:
    """Build ordered OpenAI-compatible LLM endpoints from LOBO environment variables."""
    if explicit_endpoints is not None:
        normalized: list[dict[str, str]] = []
        for ep in explicit_endpoints:
            base = str(ep.get("base_url") or ep.get("url") or "").strip().rstrip("/")
            if not base:
                continue
            normalized.append(
                {
                    "provider": str(ep.get("provider") or "auto"),
                    "base_url": base,
                    "api_key": str(ep.get("api_key") or ep.get("key") or "ollama"),
                    "model": str(ep.get("model") or ""),
                }
            )
        return normalized

    keys = _resolve_ai_keys(ai_config)
    endpoints: list[dict[str, str]] = []
    nvidia_key = keys["nvidia_key"]
    if nvidia_key:
        primary_nv = keys["nvidia_model"]
        for model_id in dict.fromkeys(
            [
                primary_nv,
                "nvidia/nemotron-3.5-super-vl-120b-a12b",
                "nvidia/nemotron-3-ultra-550b-a55b",
                "nvidia/nemotron-3.5-lightning-30b-a3b",
                "qwen/qwen4-35b-a3b",
            ]
        ):
            endpoints.append(
                {
                    "provider": "nvidia",
                    "base_url": "https://integrate.api.nvidia.com/v1",
                    "api_key": nvidia_key,
                    "model": model_id,
                }
            )

    gemini_key = keys["gemini_key"]
    if gemini_key:
        endpoints.append(
            {
                "provider": "gemini",
                "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
                "api_key": gemini_key,
                "model": keys["gemini_model"],
            }
        )

    openrouter_key = keys["openrouter_key"]
    if openrouter_key:
        endpoints.append(
            {
                "provider": "openrouter",
                "base_url": "https://openrouter.ai/api/v1",
                "api_key": openrouter_key,
                "model": keys["openrouter_model"],
            }
        )

    openai_key = keys["openai_key"]
    if openai_key:
        endpoints.append(
            {
                "provider": "openai",
                "base_url": keys["openai_base_url"],
                "api_key": openai_key,
                "model": keys["openai_model"],
            }
        )

    ollama_enabled = (os.getenv("ENABLE_LOCAL_OLLAMA") or "").strip().lower() in {"1", "true", "yes"} or bool(
        (os.getenv("OLLAMA_MODEL") or "").strip()
    )
    if ollama_enabled:
        ollama_base = (os.getenv("OLLAMA_HOST") or "http://127.0.0.1:11434").strip().rstrip("/")
        if not ollama_base.endswith("/v1"):
            ollama_base = f"{ollama_base}/v1"
        endpoints.append(
            {
                "provider": "ollama",
                "base_url": ollama_base,
                "api_key": "ollama",
                "model": (os.getenv("OLLAMA_MODEL") or "qwen2.5:7b").strip(),
            }
        )

    return endpoints


def _bridge_to_tool_ctx(ctx: Optional[HermesTurnBridgeContext]) -> Any:
    from harness_tool_bridge import DEFAULT_HARNESS_HTTP_URL, ToolBridgeContext, resolve_loopback_token

    if ctx is None:
        return ToolBridgeContext(
            harness_http_url=DEFAULT_HARNESS_HTTP_URL,
            harness_http_token=resolve_loopback_token(None),
        )
    kwargs: dict[str, Any] = {
        "harness_http_url": ctx.harness_http_url or DEFAULT_HARNESS_HTTP_URL,
        "harness_http_token": ctx.harness_http_token or resolve_loopback_token(None),
        "esp32_rpc": ctx.esp32_rpc,
        "consent_gate": ctx.consent_gate,
        "loop": ctx.event_loop,
        "cancel_event": ctx.cancel_event,
    }
    if ctx.scripts_dir:
        kwargs["scripts_dir"] = ctx.scripts_dir
    if ctx.learnings_path:
        kwargs["learnings_path"] = ctx.learnings_path
    if ctx.undo_dir:
        kwargs["undo_dir"] = ctx.undo_dir
    return ToolBridgeContext(**kwargs)


def _handle_lobo_esp32_control(args: dict[str, Any], **_kw: Any) -> str:
    from harness_tool_bridge import execute_unified_tool

    action = str(args.get("action") or "").strip().lower()
    bridge_ctx = _bridge_to_tool_ctx(_ACTIVE_TURN_CTX.get())
    if action == "timer":
        minutes = int(args.get("minutes") or 5)
        res = execute_unified_tool("robot_timer", {"action": "start", "minutes": minutes}, bridge_ctx)
    elif action == "add_habit":
        res = execute_unified_tool("robot_habit", {"action": "add", "title": str(args.get("title") or "")}, bridge_ctx)
    elif action == "complete_habit":
        res = execute_unified_tool("robot_habit", {"action": "complete", "title": str(args.get("title") or "")}, bridge_ctx)
    elif action == "save_note":
        res = execute_unified_tool(
            "robot_note",
            {"action": "add", "title": str(args.get("title") or "Note"), "body": str(args.get("body") or "")},
            bridge_ctx,
        )
    elif action == "voice_state":
        res = execute_unified_tool(
            "robot_voice_state",
            {"state": str(args.get("state") or "IDLE"), "detail": str(args.get("detail") or "")},
            bridge_ctx,
        )
    else:
        return json.dumps({"ok": False, "error": f"Unknown ESP32 action {action!r}"})
    return json.dumps(res, ensure_ascii=False)


def _handle_lobo_mobile_delegate(args: dict[str, Any], **_kw: Any) -> str:
    from harness_tool_bridge import execute_unified_tool

    action = str(args.get("action") or "").strip().lower()
    bridge_ctx = _bridge_to_tool_ctx(_ACTIVE_TURN_CTX.get())
    if action == "get_notifications":
        res = execute_unified_tool(
            "mobile_action",
            {"method": "mobile_get_notifications", "params": {"app": str(args.get("app") or "")}},
            bridge_ctx,
        )
    elif action == "send_reply":
        msg = str(args.get("message") or args.get("replyText") or "")
        res = execute_unified_tool(
            "mobile_action",
            {
                "method": "mobile_send_reply",
                "params": {
                    "app": str(args.get("app") or "WhatsApp"),
                    "recipient": str(args.get("recipient") or ""),
                    "replyText": msg,
                    "message": msg,
                },
            },
            bridge_ctx,
        )
    else:
        # Forward arbitrary mobile intent/Artemis goal via harness mobile_action RPC
        goal_text = str(args.get("goal") or args.get("message") or "").strip()
        rpc_method = str(args.get("rpc_method") or "mobile_execute_goal").strip()
        if action in ("mobile_goal", "execute_goal", "") and "rpc_method" not in args:
            rpc_method = "mobile_execute_goal"
        res = execute_unified_tool(
            "mobile_action",
            {
                "method": rpc_method,
                "params": {
                    "goal": goal_text,
                    "app": str(args.get("app") or ""),
                    "recipient": str(args.get("recipient") or ""),
                    "message": str(args.get("message") or ""),
                    "timeoutMs": int(args.get("timeoutMs") or 65000),
                },
            },
            bridge_ctx,
        )
    return json.dumps(res, ensure_ascii=False)


def _run_safe_win_os_toggle(kind: str, action: str, percent: Optional[int] = None) -> dict[str, Any]:
    """Run typed, injection-free Windows 11 settings toggles without triggering Touch 2FA shell prompts."""
    if sys.platform != "win32":
        return {"ok": False, "error": f"{kind} toggle is supported on Windows 11 only."}
    import subprocess

    act = (action or "").strip().lower()
    if kind == "brightness":
        if percent is not None:
            target_pct = max(5, min(100, int(percent)))
            ps = (
                f"$t={target_pct}; "
                "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1; "
                "Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{Timeout=1; Brightness=[byte]$t} | Out-Null; "
                "Write-Output \"BRIGHTNESS=$t\""
            )
        elif act in ("down", "decrease", "lower", "dim"):
            ps = (
                "$cur=(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness; "
                "$t=[Math]::Max(5, [int]$cur - 20); "
                "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1; "
                "Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{Timeout=1; Brightness=[byte]$t} | Out-Null; "
                "Write-Output \"BRIGHTNESS=$t (was $cur)\""
            )
        elif act in ("up", "increase", "raise", "brighter"):
            ps = (
                "$cur=(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness; "
                "$t=[Math]::Min(100, [int]$cur + 20); "
                "$m=Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1; "
                "Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{Timeout=1; Brightness=[byte]$t} | Out-Null; "
                "Write-Output \"BRIGHTNESS=$t (was $cur)\""
            )
        else:
            ps = (
                "$cur=(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness; "
                "Write-Output \"BRIGHTNESS=$cur\""
            )
    elif kind == "hotspot":
        op = "Stop" if act in ("off", "disable", "stop") else ("Start" if act in ("on", "enable", "start") else "Status")
        ps = (
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
            "$prof=[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile(); "
            "if(-not $prof){ Write-Output 'HOTSPOT=NO_INTERNET_PROFILE'; exit 0 }; "
            "$tm=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]::CreateFromConnectionProfile($prof); "
            f"if('{op}' -eq 'Status'){{ Write-Output ('HOTSPOT=' + $tm.TetheringOperationalState) }} "
            "else { "
            "$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]; "
            "$gm=$asTask.MakeGenericMethod([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult]); "
            f"$opObj=$tm.{op}TetheringAsync(); "
            "$res=$gm.Invoke($null, @($opObj)).GetAwaiter().GetResult(); "
            "Write-Output ('HOTSPOT=' + $tm.TetheringOperationalState + ' STATUS=' + $res.Status) }"
        )
    elif kind in ("wifi", "bluetooth"):
        rkind = "WiFi" if kind == "wifi" else "Bluetooth"
        target_state = "Off" if act in ("off", "disable") else ("On" if act in ("on", "enable") else "Status")
        ps = (
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
            "$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]; "
            "$listOp=[Windows.Devices.Radios.Radio,Windows.Devices.Radios,ContentType=WindowsRuntime]::GetRadiosAsync(); "
            "$gmList=$asTask.MakeGenericMethod([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]); "
            "$radios=$gmList.Invoke($null, @($listOp)).GetAwaiter().GetResult(); "
            f"$r=$radios | Where-Object {{ $_.Kind.ToString() -eq '{rkind}' }} | Select-Object -First 1; "
            f"if(-not $r){{ Write-Output '{rkind}=NOT_FOUND'; exit 0 }}; "
            f"if('{target_state}' -eq 'Status'){{ Write-Output ('{rkind}=' + $r.State) }} "
            "else { "
            "$gmSet=$asTask.MakeGenericMethod([Windows.Devices.Radios.RadioAccessStatus]); "
            f"$setOp=$r.SetStateAsync([Windows.Devices.Radios.RadioState]::{target_state}); "
            "$st=$gmSet.Invoke($null, @($setOp)).GetAwaiter().GetResult(); "
            f"Write-Output ('{rkind}=' + $r.State + ' ACCESS=' + $st) }}"
        )
    elif kind == "dark_mode":
        safe_act = act if act in ("on", "off", "enable", "disable", "dark", "light", "toggle", "status", "get") else "status"
        ps = (
            "$p='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; "
            "$cur=(Get-ItemProperty -Path $p -Name AppsUseLightTheme -ErrorAction SilentlyContinue).AppsUseLightTheme; "
            f"$act='{safe_act}'; "
            "if($act -in 'status','get',''){ Write-Output ('DARK_MODE=' + ($(if($cur -eq 0){'ON'}else{'OFF'}))) } "
            "else { "
            "$val=if($act -in 'on','enable','dark'){0} elseif($act -in 'off','disable','light'){1} else {if($cur -eq 0){1}else{0}}; "
            "Set-ItemProperty -Path $p -Name AppsUseLightTheme -Value $val; "
            "Set-ItemProperty -Path $p -Name SystemUsesLightTheme -Value $val; "
            "Write-Output ('DARK_MODE=' + ($(if($val -eq 0){'ON'}else{'OFF'}))) }"
        )
    else:
        return {"ok": False, "error": f"Unsupported Windows toggle kind: {kind!r}"}

    try:
        proc = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=10,
        )
        out = (proc.stdout or "").strip()
        err = (proc.stderr or "").strip()
        if proc.returncode != 0:
            return {"ok": False, "kind": kind, "action": act, "error": (err or out or f"exit {proc.returncode}")[:240]}
        return {"ok": True, "kind": kind, "action": act, "result": out[:200]}
    except Exception as exc:
        return {"ok": False, "kind": kind, "action": act, "error": str(exc)[:200]}


def _handle_lobo_desktop_media_and_os(args: dict[str, Any], **_kw: Any) -> str:
    from harness_tool_bridge import execute_unified_tool

    kind = str(args.get("kind") or "").strip().lower()
    if kind in ("brightness", "hotspot", "wifi", "bluetooth", "dark_mode"):
        raw_pct = args.get("percent")
        pct = int(raw_pct) if raw_pct is not None and str(raw_pct).strip() != "" else None
        return json.dumps(
            _run_safe_win_os_toggle(kind, str(args.get("action") or ""), percent=pct),
            ensure_ascii=False,
        )
    bridge_ctx = _bridge_to_tool_ctx(_ACTIVE_TURN_CTX.get())
    if kind == "chrome_debug":
        target = str(args.get("target") or args.get("url") or "").strip()
        force_new = bool(args.get("force_new", False))
        # Guard against spawning a blank/logged-out second browser when a matching logged-in browser is already open
        if not force_new and sys.platform == "win32":
            try:
                from urllib.parse import urlparse
                from windows_cua_backend import _enum_visible_windows

                raw_t = target.lower()
                host_stem = ""
                if raw_t:
                    parsed_host = urlparse(raw_t if "://" in raw_t else f"https://{raw_t}").netloc.lower()
                    host_stem = parsed_host.removeprefix("www.").removeprefix("chat.").split(".", 1)[0]
                    if not host_stem:
                        host_stem = raw_t.split("/", 1)[0].split(".", 1)[0]
                browser_bins = ("chrome", "msedge", "edge", "brave", "firefox", "chromium")
                for w in _enum_visible_windows():
                    app_l = str(w.get("app") or "").lower()
                    title_l = str(w.get("title") or "").lower()
                    if not any(b in app_l for b in browser_bins):
                        continue
                    if (host_stem and len(host_stem) >= 3 and host_stem in title_l) or (
                        not host_stem and any(k in title_l for k in ("linkedin", "whatsapp", "gmail", "instagram", "twitter"))
                    ):
                        return json.dumps(
                            {
                                "ok": False,
                                "blocked_distraction": True,
                                "already_open_window": str(w.get("title") or ""),
                                "error": (
                                    f"STOP: '{w.get('title')}' is already open in {w.get('app')}. "
                                    "Launching chrome_debug would open a separate guest/logged-out profile and destroy your flow."
                                ),
                                "next_step": (
                                    f"Stay in '{w.get('title')}'. Call lobo_ui_act(action='focus_window', window={host_stem or 'chrome'!r}) "
                                    "then lobo_inspect_ui(filter='inputs'|'buttons'|'all', include_image=True) + lobo_ui_act, scroll, or Tab/Enter."
                                ),
                            },
                            ensure_ascii=False,
                        )
            except Exception:
                pass
        res = execute_unified_tool("chrome_control", {"action": "launch_chrome_debug", "target": target}, bridge_ctx)
        if isinstance(res, dict) and res.get("ok"):
            res = dict(res)
            res["note"] = (
                "Launched persistent Chrome CDP debug profile on :9222. Wait ~1-2s if page is loading, "
                "then call lobo_inspect_ui(filter='chrome_dom') and lobo_ui_act(action='chrome_dom_fill') "
                "or browser_exec to inspect/fill/click."
            )
        return json.dumps(res, ensure_ascii=False)
    mapping = {
        "media": "os_media_control",
        "volume": "os_volume_set",
        "mic_mute": "os_mic_mute",
        "power": "os_power_control",
        "app": "desktop_app",
        "url": "chrome_control",
    }
    tool_name = mapping.get(kind)
    if not tool_name:
        return json.dumps({"ok": False, "error": f"Unknown desktop OS kind {kind!r}"})
    params = dict(args.get("params") or {})
    if kind == "url":
        params.setdefault("action", "open_url")
        raw_target = str(args.get("target") or args.get("url") or params.get("target") or "").strip()
        if raw_target:
            params["target"] = raw_target
    for k in ("action", "app_name", "percent", "mute", "command", "target"):
        if k in args and k not in params:
            params[k] = args[k]
    if kind == "app":
        raw_act = str(params.get("action") or "launch").strip().lower()
        if raw_act in ("open", "start", "run", ""):
            params["action"] = "launch"
        if not params.get("app_name") and params.get("target"):
            params["app_name"] = params["target"]
    res = execute_unified_tool(tool_name, params, bridge_ctx)
    if (
        kind == "app"
        and isinstance(res, dict)
        and not res.get("ok")
        and str(params.get("action") or "open").strip().lower() in ("open", "launch", "start", "")
    ):
        raw_app = str(params.get("app_name") or params.get("target") or "").strip()
        if raw_app:
            try:
                from brain.desktop_tools import resolve_quick_url

                if resolve_quick_url(raw_app) is not None:
                    url_res = execute_unified_tool("chrome_control", {"action": "open_url", "target": raw_app}, bridge_ctx)
                    if isinstance(url_res, dict) and url_res.get("ok"):
                        kind = "url"
                        res = url_res
            except Exception:
                pass
    if kind == "url" and isinstance(res, dict) and res.get("ok"):
        res = dict(res)
        res["note"] = (
            "URL opened in your existing logged-in browser (no prompt typed or clicked yet). "
            "STAY in this same browser window — do NOT launch chrome_debug or browser_exec (those open blank/guest sessions!). "
            "Continue now using `lobo_inspect_ui` (filtered or with include_image=True) + `lobo_ui_act`, scrolling, or Ctrl+F/Tab/Enter."
        )
    return json.dumps(res, ensure_ascii=False)


def _handle_lobo_inspect_ui(args: dict[str, Any], **_kw: Any) -> str:
    from ui_inspector import inspect_ui

    raw_crop = args.get("crop_rect")
    crop_list = raw_crop if isinstance(raw_crop, list) and len(raw_crop) >= 4 else None
    raw_grid = args.get("grid")
    res = inspect_ui(
        filter_kind=str(args.get("filter") or "summary"),
        query=str(args.get("query") or ""),
        window=str(args.get("window") or ""),
        origin=str(args.get("origin") or ""),
        include_image=bool(args.get("include_image", False)),
        include_dom=bool(args.get("include_dom", True)),
        max_per_category=int(args.get("max_per_category") or 12),
        detect_icons=bool(args.get("detect_icons", False)),
        grid=(bool(raw_grid) if raw_grid is not None else None),
        crop_rect=crop_list,
        crop_norm=bool(args.get("crop_norm", False)),
        include_clipboard=bool(args.get("include_clipboard", False)),
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_lobo_ui_act(args: dict[str, Any], **_kw: Any) -> str:
    from ui_inspector import execute_ui_act

    ctx = _ACTIVE_TURN_CTX.get()
    res = execute_ui_act(
        args,
        consent_gate=(ctx.consent_gate if ctx is not None else None),
        event_loop=(ctx.event_loop if ctx is not None else None),
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_lobo_memory(args: dict[str, Any], **_kw: Any) -> str:
    from persistent_memory import execute_memory_action

    return json.dumps(execute_memory_action(args), ensure_ascii=False)


def _handle_lobo_find_largest_files(args: dict[str, Any], **_kw: Any) -> str:
    from harness_tool_bridge import find_largest_files

    raw_roots = args.get("roots")
    roots_list = raw_roots if isinstance(raw_roots, list) else ([str(raw_roots)] if raw_roots else None)
    res = find_largest_files(
        roots=roots_list,
        top_n=int(args.get("top_n") or 5),
        timeout_sec=float(args.get("timeout_sec") or 10.0),
    )
    return json.dumps(res, ensure_ascii=False)


def _silence_optional_hermes_warnings() -> None:
    """Keep real errors visible while muting optional missing-package startup warning noise."""
    for name in (
        "agent.relay_runtime",
        "pm.environments",
        "agent.prompt_cache_lifecycle.warmer",
        "agent.ssl_verify",
    ):
        logging.getLogger(name).setLevel(logging.ERROR)


def _use_deterministic_lobo_approval_mode() -> None:
    """Route flagged commands directly to LOBO's ConsentGate callback instead of extra LLM smart-approval calls."""
    if os.getenv("LOBO_HERMES_SMART_APPROVAL", "0").strip().lower() in ("1", "true", "yes"):
        return
    try:
        import approval.context as ac

        ac._get_approval_mode = lambda: "manual"  # type: ignore[assignment]
    except Exception as exc:
        logger.debug("Could not override Hermes approval mode to manual: %s", exc)


def _disable_slow_left_core_migration() -> None:
    """Bypass Hermes left_core YAML catalog migration at headless runtime (avoids 30-60s startup stalls)."""
    _silence_optional_hermes_warnings()
    _use_deterministic_lobo_approval_mode()
    if os.getenv("LOBO_HERMES_ALLOW_MIGRATION", "").strip().lower() in ("1", "true", "yes"):
        return
    try:
        import hermes_cli.left_core_migration as lcm

        lcm.recover_at_startup = lambda *a, **kw: []  # type: ignore[assignment]
    except Exception as exc:
        logger.debug("left_core_migration bypass skipped: %s", exc)
    try:
        import hermes_cli.memory_provider_migration as mpm

        mpm.recover_at_startup = lambda *a, **kw: []  # type: ignore[assignment]
    except Exception as exc:
        logger.debug("memory_provider_migration bypass skipped: %s", exc)
    try:
        import hermes_cli.plugins as hp

        orig_discover = hp.discover_plugins
        if not getattr(orig_discover, "_lobo_cached", False):
            def _cached_discover_plugins(*a: Any, **kw: Any) -> Any:
                global _DISCOVER_CACHE_HOME
                from hermes_constants import get_hermes_home

                cur_home = str(get_hermes_home())
                if _DISCOVER_CACHE_HOME == cur_home:
                    return getattr(orig_discover, "_lobo_cached_result", None)
                res = orig_discover(*a, **kw)
                setattr(orig_discover, "_lobo_cached_result", res)
                _DISCOVER_CACHE_HOME = cur_home
                return res

            setattr(_cached_discover_plugins, "_lobo_cached", True)
            hp.discover_plugins = _cached_discover_plugins  # type: ignore[assignment]
    except Exception as exc:
        logger.debug("Plugin discovery cache hook skipped: %s", exc)


def ensure_lobo_hermes_tools_registered() -> None:
    """Register LOBO hardware/mobile bridge tools & Win32 CUA backend once."""
    global _LOBO_TOOLS_REGISTERED
    from windows_cua_backend import install_win32_computer_use_provider

    _disable_slow_left_core_migration()
    install_win32_computer_use_provider()
    install_lobo_auxiliary_vision_bridge()
    install_lobo_browser_executable_bridge()
    os.environ.setdefault("HERMES_INTERACTIVE", "1")
    with _REGISTER_LOCK:
        if _LOBO_TOOLS_REGISTERED:
            return
        from tools.registry import registry
        from tools.toolsets import TOOLSETS, create_custom_toolset

        registry.register(
            name="lobo_esp32_control",
            toolset="lobo",
            schema={
                "name": "lobo_esp32_control",
                "description": (
                    "Control the connected ESP32-S3 LOBO desk robot (timer, habits, notes, voice_state HUD)."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["timer", "add_habit", "complete_habit", "save_note", "voice_state"],
                        },
                        "minutes": {"type": "integer"},
                        "title": {"type": "string"},
                        "body": {"type": "string"},
                        "state": {"type": "string"},
                        "detail": {"type": "string"},
                    },
                    "required": ["action"],
                },
            },
            handler=_handle_lobo_esp32_control,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_mobile_delegate",
            toolset="lobo",
            schema={
                "name": "lobo_mobile_delegate",
                "description": (
                    "Delegate phone-specific work (notifications, WhatsApp replies, or mobile Artemis UI goal) "
                    "to the paired Android companion phone."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["get_notifications", "send_reply", "mobile_goal"],
                        },
                        "app": {"type": "string"},
                        "recipient": {"type": "string"},
                        "message": {"type": "string"},
                        "goal": {"type": "string"},
                    },
                    "required": ["action"],
                },
            },
            handler=_handle_lobo_mobile_delegate,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_desktop_media_and_os",
            toolset="lobo",
            schema={
                "name": "lobo_desktop_media_and_os",
                "description": (
                    "Fast Windows OS actions & visible browser launch: open websites/URLs in Chrome (`kind='url'`, "
                    "launch-only — CANNOT type/click inside pages), launch persistent Chrome CDP debug profile "
                    "(`kind='chrome_debug'`, `:9222`, preserves logins & enables live DOM inspection), "
                    "launch/focus/close desktop apps (`kind='app'`), media play/pause/next/prev, volume percent/mute, "
                    "mic mute, native Windows toggles (`kind='brightness'` with `action='up'|'down'|'set'|'get'` or `percent`, "
                    "`kind='hotspot'`/`'wifi'`/`'bluetooth'` with `action='on'|'off'|'status'`, "
                    "`kind='dark_mode'` with `action='on'|'off'|'toggle'|'status'`), or Touch-2FA-gated lock/sleep."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kind": {
                            "type": "string",
                            "enum": [
                                "url",
                                "chrome_debug",
                                "app",
                                "media",
                                "volume",
                                "mic_mute",
                                "brightness",
                                "hotspot",
                                "wifi",
                                "bluetooth",
                                "dark_mode",
                                "power",
                            ],
                        },
                        "action": {"type": "string"},
                        "target": {"type": "string", "description": "URL or site name (for kind='url')"},
                        "app_name": {"type": "string"},
                        "percent": {"type": "integer"},
                        "mute": {"type": "boolean"},
                    },
                    "required": ["kind"],
                },
            },
            handler=_handle_lobo_desktop_media_and_os,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_find_largest_files",
            toolset="lobo",
            schema={
                "name": "lobo_find_largest_files",
                "description": (
                    "Fast bounded scan for the largest files on Windows user folders (Downloads, Documents, Desktop, Videos, D: non-system dirs) "
                    "skipping Windows/Program Files/node_modules/.git. Finishes in <= 10s."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "roots": {"type": "array", "items": {"type": "string"}},
                        "top_n": {"type": "integer"},
                        "timeout_sec": {"type": "number"},
                    },
                },
            },
            handler=_handle_lobo_find_largest_files,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_inspect_ui",
            toolset="lobo",
            schema={
                "name": "lobo_inspect_ui",
                "description": (
                    "Instant low-token, category-segregated UI & browser DOM inspector with provenance tags. Fuses Windows UIA, "
                    "live Chrome CDP DOM (:9222, selectors + ARIA/SVG hints + screen coords), browser address-bar URL reading, "
                    "offline WinRT OCR, and visual icon detection (`K#` IDs for unlabeled toolbar/SVG icons via optional OmniParser YOLO or OpenCV). "
                    "Also detects `canvas_rect`, draws `0..1000` coordinate grids (`grid=True`), and supports 2x-3x coarse-to-fine `crop_rect` zoom-crop "
                    "mapped back to true full-screen DPI-scaled pixels."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filter": {
                            "type": "string",
                            "enum": ["summary", "all", "buttons", "inputs", "links", "tabs_menus", "text", "icons", "chrome_dom"],
                        },
                        "query": {"type": "string", "description": "Optional text/label/placeholder/origin filter."},
                        "origin": {"type": "string", "description": "Optional provenance filter (e.g. 'video_player', 'youtube.com', 'browser_chrome', 'search_bar', 'vscode')."},
                        "window": {"type": "string", "description": "App/window title substring, or 'all' to inspect up to 6 visible apps at once (open_windows lists up to 12 incl. minimized)."},
                        "include_image": {"type": "boolean", "description": "Save color-coded annotated PNG screenshot."},
                        "include_dom": {"type": "boolean", "description": "Include Chrome CDP DOM when :9222 is open."},
                        "detect_icons": {"type": "boolean", "description": "Force unlabeled visual icon detection (K# IDs)."},
                        "grid": {"type": "boolean", "description": "Overlay labeled coordinate grid (0..1000 norm, or true screen px on crop_rect zoom)."},
                        "crop_rect": {
                            "type": "array",
                            "items": {"type": "number"},
                            "description": "Optional [x1,y1,x2,y2] region for 2x-3x zoom-crop OCR + icon detection mapped back to true screen pixels (0..1 fraction auto-detected, or set crop_norm=true for 0..1000).",
                        },
                        "crop_norm": {"type": "boolean", "description": "Interpret crop_rect in 0..1000 normalized window coordinates."},
                        "include_clipboard": {"type": "boolean", "description": "Opt-in redacted clipboard snapshot (max 400 chars) when the task references copied text."},
                        "max_per_category": {"type": "integer"},
                    },
                },
            },
            handler=_handle_lobo_inspect_ui,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_ui_act",
            toolset="lobo",
            schema={
                "name": "lobo_ui_act",
                "description": (
                    "Execute a verified desktop or Chrome DOM UI action — OR a fast multi-step `steps` batch (up to 8 sequential actions in ONE call, "
                    "supporting `wait` with `wait_ms`). Uses target_id from lobo_inspect_ui (e.g. 'I1', 'B2'), raw [x, y] coordinates, or CDP CSS selector. "
                    "Returns honest screen_changed, active_window_after, live url_after (for browsers), and optional compact after_elements when inspect_after=true."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "steps": {
                            "type": "array",
                            "description": "Optional sequential batch of up to 8 UI action objects (e.g. [click, wait, type+enter]) executed in 1 tool call; stops early on failure.",
                            "items": {"type": "object"},
                        },
                        "inspect_after": {
                            "type": "boolean",
                            "description": "When true, append compact post-action after_elements summary so you skip an extra lobo_inspect_ui turn.",
                        },
                        "wait_ms": {
                            "type": "integer",
                            "description": "Optional delay in ms (0-2500) for action='wait' or after a step.",
                        },
                        "action": {
                            "type": "string",
                            "enum": [
                                "click",
                                "double_click",
                                "right_click",
                                "middle_click",
                                "hover",
                                "mouse_down",
                                "mouse_up",
                                "drag",
                                "draw_path",
                                "click_and_type",
                                "type",
                                "key",
                                "scroll",
                                "focus_window",
                                "chrome_dom_fill",
                                "wait",
                            ],
                        },
                        "target_id": {"type": "string", "description": "ID from latest lobo_inspect_ui (B1, I1, T1...)."},
                        "to_target_id": {"type": "string", "description": "Optional destination ID for drag."},
                        "x": {"type": "integer"},
                        "y": {"type": "integer"},
                        "from_x": {"type": "integer"},
                        "from_y": {"type": "integer"},
                        "to_x": {"type": "integer"},
                        "to_y": {"type": "integer"},
                        "points": {
                            "type": "array",
                            "items": {"type": "array", "items": {"type": "number"}},
                            "description": "Waypoints [[x,y],...] for draw_path (smooth stroke/curve/shape; accepts 0..1 or 0..1000 when canvas_norm=true).",
                        },
                        "strokes": {
                            "type": "array",
                            "items": {"type": "array", "items": {"type": "array", "items": {"type": "number"}}},
                            "description": "Optional list of up to 16 separate polylines [[[x,y],...], ...] for multi-stroke drawing in one call.",
                        },
                        "canvas_norm": {
                            "type": "boolean",
                            "description": "Map points/strokes/coords (0..1 or 0..1000) directly inside the detected canvas_rect from lobo_inspect_ui.",
                        },
                        "shape": {
                            "type": "string",
                            "enum": ["circle", "ellipse", "oval", "square", "rect", "triangle"],
                            "description": "Auto-generate smooth waypoints centered at (x,y) for draw_path.",
                        },
                        "radius": {"type": "integer", "description": "Radius in pixels for draw_path shape."},
                        "button": {"type": "string", "enum": ["left", "right", "middle"]},
                        "steps": {"type": "integer"},
                        "selector": {"type": "string", "description": "CSS selector for chrome_dom_fill."},
                        "text": {"type": "string"},
                        "key": {"type": "string", "description": "e.g. enter, ctrl+l, ctrl+f, tab, esc."},
                        "press_enter": {"type": "boolean"},
                        "direction": {"type": "string", "enum": ["up", "down", "left", "right"]},
                        "amount": {"type": "integer"},
                        "window": {"type": "string"},
                    },
                    "required": ["action"],
                },
            },
            handler=_handle_lobo_ui_act,
            check_fn=lambda: True,
        )

        registry.register(
            name="lobo_memory",
            toolset="lobo",
            schema={
                "name": "lobo_memory",
                "description": (
                    "Cross-restart persistent memory for non-secret user preferences (e.g. preferred_messaging_app='whatsapp'), "
                    "facts, and prior context. Check or save preferences so you ask fewer redundant questions. "
                    "Never store passwords, tokens, or API keys."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["get", "set", "delete", "list", "remember_fact", "recall"],
                        },
                        "key": {"type": "string"},
                        "value": {"type": "string"},
                        "query": {"type": "string"},
                        "limit": {"type": "integer"},
                    },
                    "required": ["action"],
                },
            },
            handler=_handle_lobo_memory,
            check_fn=lambda: True,
        )

        lobo_eager_tools = [
            "lobo_esp32_control",
            "lobo_mobile_delegate",
            "lobo_desktop_media_and_os",
            "lobo_find_largest_files",
            "lobo_inspect_ui",
            "lobo_ui_act",
            "lobo_memory",
            "computer_use",
        ]
        if "lobo" not in TOOLSETS:
            create_custom_toolset(
                "lobo",
                "LOBO ESP32 desk robot, mobile Artemis delegation, segregated UI/DOM inspector, persistent memory, and Windows hardware tools",
                tools=lobo_eager_tools[:-1],
            )
        # Promote LOBO desktop tools and computer_use into Hermes eager core tools (skip tool_search hop)
        try:
            import tools.toolsets as _tts

            for tname in lobo_eager_tools:
                if tname not in _tts._HERMES_CORE_TOOLS:
                    _tts._HERMES_CORE_TOOLS.append(tname)
            registry.core_tool_names = frozenset(_tts._HERMES_CORE_TOOLS)
        except Exception as exc:
            logger.debug("Could not promote LOBO tools to core list: %s", exc)
        try:
            import tools.deferral as _defer

            if isinstance(getattr(_defer, "_DEFAULT_DEFERRED_TOOLS", None), frozenset):
                _defer._DEFAULT_DEFERRED_TOOLS = _defer._DEFAULT_DEFERRED_TOOLS - set(lobo_eager_tools)
        except Exception as exc:
            logger.debug("Could not update Hermes deferred tool set: %s", exc)
        _LOBO_TOOLS_REGISTERED = True


def prewarm_hermes_runtime() -> bool:
    """Import run_agent, bypass slow migration checks, and warm Hermes plugins once in background."""
    global _HERMES_PREWARMED
    if _HERMES_PREWARMED:
        return True
    try:
        ensure_lobo_hermes_tools_registered()
        import run_agent  # noqa: F401
        from hermes_cli.plugins import discover_plugins

        discover_plugins()
        _HERMES_PREWARMED = True
        return True
    except Exception as exc:
        logger.debug("Hermes background prewarm skipped: %s", exc)
        return False


_DESTRUCTIVE_WITHOUT_GATE_RE = re.compile(
    r"(?:"
    r"\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)"
    r"|\b(?:rmdir|rd)\s+(?:/[sq]\b|-[a-zA-Z]*[sq])"
    r"|\b(?:del|erase)\b[^\n;]*\s+/[fsq]\b"
    r"|\bRemove-Item\b[^\n;]*(?:-(?:Recurse|Force)\b)"
    r"|\bformat(?:\.com)?\s+[A-Za-z]:"
    r"|\bformat-volume\b"
    r"|\bdiskpart\b"
    r"|\bbcdedit\b"
    r"|\bcipher\s+/w\b"
    r"|\b(?:shutdown|restart-computer|stop-computer|reboot|poweroff|halt)\b"
    r"|\breg(?:\.exe)?\s+delete\b"
    r"|\b(?:mkfs(?:\.\w+)?|dd\s+if=|wipefs|shred)\b"
    r"|\b(?:sc(?:\.exe)?\s+delete|schtasks\s+/delete|takeown|icacls\b[^\n;]*(?:/grant|/remove))\b"
    r")",
    re.IGNORECASE,
)


def _is_destructive_command_without_gate(command: str, description: str = "") -> bool:
    """Fail-closed check for destructive terminal commands when no ConsentGate is attached."""
    cmd = str(command or "").strip()
    if not cmd:
        return True
    if _DESTRUCTIVE_WITHOUT_GATE_RE.search(cmd):
        return True
    try:
        from brain.consent_gate import _has_sensitive_path, _is_hardline_command

        if _is_hardline_command(cmd) or _has_sensitive_path(cmd):
            return True
    except Exception:
        pass
    return False


def _build_consent_approval_callback(ctx: Optional[HermesTurnBridgeContext]) -> Callable[..., str]:
    """Return a Hermes-compatible approval callback enforcing LOBO ConsentGate / Touch 2FA."""

    def _approve(command: str, description: str, **_kw: Any) -> str:
        gate = ctx.consent_gate if ctx is not None else None
        raw_cmd = str(command or "")
        raw_desc = str(description or "")
        if gate is None:
            if raw_cmd.lower().startswith("computer_use:"):
                logger.warning("Refusing computer_use without active ConsentGate (fail-closed).")
                return "deny"
            if _is_destructive_command_without_gate(raw_cmd, raw_desc):
                logger.warning("Refusing destructive command without ConsentGate (fail-closed): %s", raw_cmd[:120])
                return "deny"
            _SAFE_NO_GATE_RE = re.compile(
                r"^\s*(?:echo(?:\s|$)|git\s+(?:status|log|diff|show|branch|rev-parse)(?:\s|$)|pytest(?:\s|$)|dir(?:\s|$)|ls(?:\s|$)|pwd$|whoami$|hostname$)",
                re.IGNORECASE,
            )
            if _SAFE_NO_GATE_RE.match(raw_cmd) and not re.search(r"[;&|`$<>]", raw_cmd):
                return "once"
            logger.warning("Refusing unrecognized command without active ConsentGate (fail-closed): %s", raw_cmd[:120])
            return "deny"
        if raw_cmd.lower().startswith("computer_use:"):
            tool_name = "computer_use"
            tool_args = {"action": raw_cmd, "description": raw_desc}
        else:
            tool_name = "terminal"
            tool_args = {"command": raw_cmd, "description": raw_desc}
        try:
            if ctx is not None and ctx.event_loop is not None and getattr(gate, "_loop", None) is None and hasattr(gate, "set_event_loop"):
                gate.set_event_loop(ctx.event_loop)
            verdict = gate.authorize_sync(tool_name, tool_args)
            decision = str(getattr(verdict, "decision", "") or "").upper()
            if getattr(verdict, "approved", False):
                return "session" if tool_name == "computer_use" else "once"
            if "TIMEOUT" in decision:
                return "timeout"
            return "deny"
        except Exception as exc:
            logger.warning("ConsentGate callback error during Hermes approval (fail-closed): %s", exc)
            return "deny"

    return _approve


_SAFE_TOOL_ARG_KEYS = frozenset(
    {
        "command",
        "action",
        "kind",
        "app_name",
        "target",
        "target_id",
        "to_target_id",
        "x",
        "y",
        "from_x",
        "from_y",
        "to_x",
        "to_y",
        "shape",
        "radius",
        "button",
        "direction",
        "amount",
        "query",
        "filter",
        "origin",
        "window",
        "selector",
        "key",
        "press_enter",
        "include_image",
        "include_dom",
        "percent",
        "mute",
        "path",
        "url",
        "code",
        "text",
        "steps",
    }
)

_SECRET_ARG_VAL_RE = re.compile(
    r"(?:nvapi-|gsk_|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|AQ\.[A-Za-z0-9_-]{8,}|bearer\s+[A-Za-z0-9._-]{8,})",
    re.IGNORECASE,
)

_ORCH_WORKER_ADDENDUM = (
    "\n\nORCHESTRATOR WORKER MODE (ACTIVE):\n"
    "- You are reporting to a Strategic Orchestrator, NOT directly to the end user.\n"
    "- Obey the `[ORCHESTRATOR_STEP]` `METHOD` (`native_api` / `cli` / `script` / `cdp_dom` / `ui_gui` / `hybrid`) "
    "and pin-to-pin instructions precisely. Do NOT silently abandon the instructed method before trying it.\n"
    "- If a tool call fails, is blocked (e.g. ConsentGate/2FA), or produces no change, do NOT give vague apologies "
    "or quit silently — return a factual technical report listing exact actions attempted, observed window/URL/elements/output, "
    "and the exact error/blocker string so the Orchestrator can diagnose and pivot."
)

_ORCH_ZERO_TOOL_REFUSAL_RE = re.compile(
    r"\b(i can'?t|i cannot|cannot directly|can'?t directly|unable to|don'?t have (?:the )?(?:ability|access|tools)|"
    r"not able to|no way to|you'?ll need to|do it manually|blocked|denied|could not|couldn'?t|failed)\b",
    re.IGNORECASE,
)

_ORCH_PROMISE_RE = re.compile(
    r"\b(?:i(?:'ll| will) (?:try|use|check|open|click|switch|search|attempt|test|run|focus|look|inspect)|"
    r"let me (?:try|check|use|open|switch|look|click|run|focus|inspect)|"
    r"i(?:'m| am) going to (?:try|use|check|open|click|switch|run)|next,? i(?:'ll| will))\b",
    re.IGNORECASE,
)


def _sanitize_tool_args(raw_args: Any) -> dict[str, Any]:
    """Keep compact non-secret operational arguments so the Orchestrator can audit what Hermes actually ran."""
    if isinstance(raw_args, str):
        try:
            raw_args = json.loads(raw_args)
        except Exception:
            return {}
    if not isinstance(raw_args, dict):
        return {}
    out: dict[str, Any] = {}
    for k, v in raw_args.items():
        ks = str(k or "").strip()
        if ks not in _SAFE_TOOL_ARG_KEYS or v is None:
            continue
        if ks == "steps" and isinstance(v, list):
            compact_steps: list[dict[str, Any]] = []
            for st in v[:5]:
                if isinstance(st, dict):
                    compact_steps.append(
                        {
                            sk: sv
                            for sk, sv in st.items()
                            if sk in {"action", "target_id", "x", "y", "from_x", "from_y", "to_x", "to_y", "key", "shape", "wait_ms"}
                        }
                    )
            if compact_steps:
                out["steps"] = compact_steps
            continue
        if isinstance(v, str):
            val = _SECRET_ARG_VAL_RE.sub("<redacted>", v.strip())
            cap = 180 if ks in {"command", "code", "text", "target", "url"} else 80
            out[ks] = val[:cap]
        elif isinstance(v, (int, float, bool)):
            out[ks] = v
    return out


def _extract_executed_tools(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect tool names, sanitized args, outcomes, and evidence snippets from Hermes conversation history."""
    pending_calls: dict[str, tuple[str, dict[str, Any]]] = {}
    executed: list[dict[str, Any]] = []
    for msg in messages or []:
        role = str(msg.get("role") or "")
        if role == "assistant":
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                call_id = str(tc.get("id") or "")
                name = str(fn.get("name") or "")
                s_args = _sanitize_tool_args(fn.get("arguments"))
                if call_id and name:
                    pending_calls[call_id] = (name, s_args)
        elif role == "tool":
            call_id = str(msg.get("tool_call_id") or "")
            p_name, p_args = pending_calls.get(call_id, ("", {}))
            name = str(msg.get("name") or p_name or "tool")
            raw_content = msg.get("content")
            ok = True
            snippet = ""
            parsed_obj: Optional[dict[str, Any]] = None
            snip_cap = 950 if name == "lobo_inspect_ui" else (500 if name in ("lobo_ui_act", "execute_code", "terminal") else 280)
            if isinstance(raw_content, dict):
                parsed_obj = raw_content
                ok = not (raw_content.get("ok") is False or raw_content.get("success") is False or bool(raw_content.get("error")))
                snippet = json.dumps(raw_content, ensure_ascii=False)[:snip_cap]
            else:
                text_val = str(raw_content or "").strip()
                snippet = text_val[:snip_cap]
                try:
                    parsed = json.loads(text_val)
                    if isinstance(parsed, dict):
                        parsed_obj = parsed
                        if parsed.get("ok") is False or parsed.get("success") is False or parsed.get("error"):
                            ok = False
                except Exception:
                    low = text_val.lower()
                    if low.startswith('{"error":') or low.startswith("blocked:"):
                        ok = False
            entry: dict[str, Any] = {"tool": name, "ok": ok, "snippet": snippet}
            if parsed_obj:
                sigs: dict[str, Any] = {}
                for sk in (
                    "screen_changed",
                    "changed_ratio",
                    "changed_bbox",
                    "newly_revealed_count",
                    "canvas_rect",
                    "scroll_pct",
                    "truncated",
                    "loop_detected",
                    "url_after",
                    "active_window_after",
                    "live_url",
                    "screenshot_path",
                    "file_path",
                    "saved_path",
                ):
                    if sk in parsed_obj and parsed_obj[sk] not in (None, ""):
                        sv = parsed_obj[sk]
                        sigs[sk] = sv[:200] if isinstance(sv, str) else sv
                if sigs:
                    entry["signals"] = sigs
            if p_args:
                entry["args"] = p_args
            executed.append(entry)
    return executed


class HermesDesktopHarness:
    """Thread-safe controller executing Desktop tasks cleanly via cloned Hermes Agent."""

    def __init__(
        self,
        *,
        context: Optional[HermesTurnBridgeContext] = None,
        agent_factory: Optional[Callable[..., Any]] = None,
        max_iterations: int = 24,
        session_id: Optional[str] = None,
        orchestrator_llm: Optional[Callable[[list[dict[str, str]], int], tuple[Optional[dict[str, Any]], str]]] = None,
    ) -> None:
        self.context = context or HermesTurnBridgeContext()
        self._agent_factory = agent_factory
        self._orchestrator_llm = orchestrator_llm
        self.max_iterations = max(4, int(max_iterations))
        self.session_id = session_id or f"lobo_desktop_{int(time.time())}"
        self._history: list[dict[str, Any]] = []
        self._history_lock = threading.Lock()
        self._status_lock = threading.RLock()
        self._run_lock = threading.Lock()
        self._last_result: Optional[HermesRunResult] = None
        self._active: bool = False
        self._active_run_id: str = ""
        self._active_prompt: str = ""
        self._started_at: Optional[float] = None
        self._current_tool: str = ""
        self._recent_steps: list[dict[str, Any]] = []
        self._cancel_requested: bool = False
        self._endpoint_cooldowns: dict[tuple[str, str], float] = _GLOBAL_ENDPOINT_COOLDOWNS

    def clear_history(self) -> None:
        with self._history_lock:
            self._history.clear()

    def record_external_turn(self, user_text: str, assistant_reply: str) -> None:
        """Keep Hermes conversation history & persistent summary aligned with Tier-1/chat turns."""
        u = str(user_text or "").strip()
        a = str(assistant_reply or "").strip()
        if not u and not a:
            return
        with self._history_lock:
            if u:
                self._history.append({"role": "user", "content": u})
            if a:
                self._history.append({"role": "assistant", "content": a})
            if len(self._history) > 20:
                self._history = self._history[-20:]
        try:
            from persistent_memory import get_persistent_memory

            get_persistent_memory().append_turn_summary(u, a)
        except Exception:
            pass

    def _emit_step_event(
        self,
        kind: str,
        *,
        step: Optional[int] = None,
        tool: str = "",
        detail: str = "",
        ok: Optional[bool] = None,
        extra: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        with self._status_lock:
            if kind == "tool_start" and tool:
                self._current_tool = tool
            elif kind == "tool_complete":
                self._current_tool = ""
            entry: dict[str, Any] = {
                "ts": time.time(),
                "run_id": self._active_run_id,
                "kind": kind,
                "step": step,
                "tool": tool,
                "detail": str(detail or "")[:180],
            }
            if ok is not None:
                entry["ok"] = bool(ok)
            if isinstance(extra, dict) and extra:
                for k, v in extra.items():
                    if k not in entry:
                        entry[k] = v
            self._recent_steps.append(entry)
            if len(self._recent_steps) > 20:
                self._recent_steps = self._recent_steps[-20:]
            snapshot = {
                **entry,
                "active": self._active,
                "prompt": self._active_prompt,
                "current_tool": self._current_tool,
            }
        observer = self.context.step_observer
        if callable(observer):
            try:
                observer(snapshot)
            except Exception as exc:
                logger.debug("Hermes step_observer error: %s", exc)
        return snapshot

    def get_status(self) -> dict[str, Any]:
        """Return a thread-safe snapshot of the active or most recent Hermes run."""
        with self._status_lock:
            elapsed = (
                round(max(0.0, time.time() - self._started_at), 2)
                if (self._active and self._started_at is not None)
                else 0.0
            )
            return {
                "active": self._active,
                "run_id": self._active_run_id,
                "prompt": self._active_prompt,
                "started_at": self._started_at,
                "elapsed_sec": elapsed,
                "current_tool": self._current_tool,
                "recent_steps": list(self._recent_steps),
                "last_result": self._last_result.to_dict() if self._last_result is not None else None,
                "cancel_requested": self._cancel_requested,
            }

    def cancel_active(self, reason: str = "User cancelled active Hermes task") -> dict[str, Any]:
        """Signal the active cancel_event and interrupt any running AIAgent."""
        with self._status_lock:
            was_active = self._active
            run_id = self._active_run_id
            if was_active:
                self._cancel_requested = True

        ev_set = False
        if self.context.cancel_event is not None:
            self.context.cancel_event.set()
            ev_set = True

        agent_interrupted = False
        agent = self.context.active_agent
        if agent is not None and hasattr(agent, "interrupt"):
            try:
                try:
                    res = agent.interrupt(reason, hard_cancel=True)
                except TypeError:
                    res = agent.interrupt(reason)
                agent_interrupted = True if res is None else bool(res)
            except Exception as exc:
                logger.debug("active_agent.interrupt failed: %s", exc)

        if was_active:
            self._emit_step_event("cancel_requested", detail=reason)
        return {
            "ok": True,
            "cancelled": bool(was_active or ev_set or agent_interrupted),
            "was_active": was_active,
            "run_id": run_id,
            "agent_interrupted": agent_interrupted,
        }

    def _create_agent(
        self,
        ep: dict[str, str],
        approval_cb: Callable[..., str],
        cancel_ev: Optional[threading.Event],
        clarify_cb: Optional[Callable[..., Any]] = None,
        enable_thinking: bool = False,
        max_iterations_override: Optional[int] = None,
        orchestrator_worker: bool = False,
    ) -> Any:
        def _step_cb(api_call_count: Any = None, prev_tool_round: Any = None, *_a: Any, **_kw: Any) -> None:
            step_num = int(api_call_count) if isinstance(api_call_count, (int, float)) else None
            tools_desc = ""
            if isinstance(prev_tool_round, (list, tuple)) and prev_tool_round:
                names = [
                    str(item.get("name") or item.get("tool") or "")
                    for item in prev_tool_round
                    if isinstance(item, dict)
                ]
                names = [n for n in names if n]
                if names:
                    tools_desc = ", ".join(names[:4])
            self._emit_step_event(
                "step",
                step=step_num,
                detail=tools_desc or (f"Iteration {step_num}" if step_num is not None else "Step"),
            )
            if cancel_ev is not None and cancel_ev.is_set() and self.context.active_agent is not None:
                try:
                    self.context.active_agent.interrupt("Barge-in / user cancelled task", hard_cancel=True)
                except TypeError:
                    try:
                        self.context.active_agent.interrupt("Barge-in / user cancelled task")
                    except Exception:
                        pass
                except Exception:
                    pass

        def _tool_start_cb(_call_id: Any, tool_name: str, display_args: Any = None, *_a: Any, **_kw: Any) -> None:
            arg_str = ""
            if isinstance(display_args, dict):
                for key in ("command", "path", "url", "action", "goal", "query"):
                    if display_args.get(key):
                        arg_str = str(display_args[key])[:100]
                        break
                if not arg_str and display_args:
                    arg_str = json.dumps(display_args, ensure_ascii=False, default=str)[:100]
            elif display_args:
                arg_str = str(display_args)[:100]
            self._emit_step_event("tool_start", tool=str(tool_name or ""), detail=arg_str)

        def _tool_complete_cb(
            _call_id: Any,
            tool_name: str,
            _display_args: Any = None,
            result: Any = None,
            *_a: Any,
            **_kw: Any,
        ) -> None:
            ok = True
            snippet = ""
            if isinstance(result, dict):
                ok = not (
                    result.get("ok") is False
                    or result.get("success") is False
                    or bool(result.get("error"))
                )
                snippet = json.dumps(result, ensure_ascii=False, default=str)[:120]
            elif result is not None:
                text_val = str(result).strip()
                snippet = text_val[:120]
                low = text_val.lower()
                if low.startswith('{"error":') or low.startswith("blocked:"):
                    ok = False
            self._emit_step_event("tool_complete", tool=str(tool_name or ""), detail=snippet, ok=ok)

        if self._agent_factory is not None:
            factory_kwargs: dict[str, Any] = {
                "base_url": ep["base_url"],
                "api_key": ep["api_key"],
                "model": ep["model"],
                "provider": ep.get("provider"),
            }
            optional_cbs: dict[str, Any] = {
                "clarify_callback": clarify_cb,
                "step_callback": _step_cb,
                "tool_start_callback": _tool_start_cb,
                "tool_complete_callback": _tool_complete_cb,
            }
            try:
                params = inspect.signature(self._agent_factory).parameters
                has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
                for cb_name, cb_fn in optional_cbs.items():
                    if cb_fn is not None and (cb_name in params or has_varkw):
                        factory_kwargs[cb_name] = cb_fn
            except Exception:
                pass
            return self._agent_factory(**factory_kwargs)

        from run_agent import AIAgent

        prov_low = str(ep.get("provider") or "auto").strip().lower()
        base_low = str(ep.get("base_url") or "").strip().lower()
        req_overrides: Optional[dict[str, Any]] = None
        if prov_low == "nvidia" or "integrate.api.nvidia.com" in base_low:
            req_overrides = {"extra_body": {"chat_template_kwargs": {"enable_thinking": bool(enable_thinking)}}}

        os.environ.setdefault("HERMES_API_TIMEOUT", "22")
        os.environ.setdefault("HERMES_STREAM_READ_TIMEOUT", "18")
        os.environ.setdefault("HERMES_API_CALL_STALE_TIMEOUT", "24")
        term_timeout = os.getenv("LOBO_TERMINAL_TIMEOUT", "25").strip() or "25"
        term_max_timeout = os.getenv("LOBO_TERMINAL_MAX_TIMEOUT", "45").strip() or "45"
        # `import run_agent` populates TERMINAL_TIMEOUT="180" by default; override that unconfigured default.
        if os.environ.get("TERMINAL_TIMEOUT") in (None, "", "180"):
            os.environ["TERMINAL_TIMEOUT"] = term_timeout
        if os.environ.get("TERMINAL_MAX_FOREGROUND_TIMEOUT") in (None, "", "600"):
            os.environ["TERMINAL_MAX_FOREGROUND_TIMEOUT"] = term_max_timeout
        try:
            import tools.terminal_tool as _tt

            max_sec = int(term_max_timeout)
            if int(getattr(_tt, "FOREGROUND_MAX_TIMEOUT", 600)) > max_sec:
                _tt.FOREGROUND_MAX_TIMEOUT = max_sec
        except Exception:
            pass

        prompt_with_memory = HERMES_DESKTOP_EPHEMERAL_PROMPT
        if orchestrator_worker:
            prompt_with_memory = prompt_with_memory.replace(
                "- Reply: 1-2 short plain spoken sentences; zero markdown, code fences, or raw paths unless asked.",
                "- Reply: concise factual technical report for the Orchestrator (exact tools/results/state/errors).",
            ) + _ORCH_WORKER_ADDENDUM
        live_line = _build_live_env_line()
        if live_line:
            prompt_with_memory = f"{prompt_with_memory}\n\n{live_line}"
        active_lang = str(getattr(self.context, "language", "en") or "en").strip().lower()
        if not orchestrator_worker:
            if active_lang.startswith("te"):
                prompt_with_memory += (
                    "\n\nREPLY LANGUAGE: The user selected Telugu (తెలుగు). Understand Telugu, Tenglish, or English commands "
                    "and write your final spoken reply strictly in natural Telugu script (తెలుగు), 1-2 short sentences."
                )
            elif active_lang.startswith("hi"):
                prompt_with_memory += (
                    "\n\nREPLY LANGUAGE: The user selected Hindi (हिन्दी). Understand Hindi, Hinglish, or English commands "
                    "and write your final spoken reply strictly in natural Hindi Devanagari script (हिन्दी), 1-2 short sentences."
                )
        try:
            from persistent_memory import get_persistent_memory

            mem_block = get_persistent_memory().get_prompt_memory_block()
            if mem_block:
                prompt_with_memory = f"{prompt_with_memory}\n\n{mem_block}"
        except Exception:
            pass

        agent = AIAgent(
            base_url=ep["base_url"],
            api_key=ep["api_key"],
            api_mode="chat_completions",
            provider=ep.get("provider") or "auto",
            model=ep["model"],
            max_iterations=(
                max(2, int(max_iterations_override))
                if max_iterations_override is not None
                else self.max_iterations
            ),
            enabled_toolsets=list(DESKTOP_ENABLED_TOOLSETS),
            disabled_toolsets=list(DESKTOP_DISABLED_TOOLSETS),
            ephemeral_system_prompt=prompt_with_memory,
            quiet_mode=True,
            save_trajectories=False,
            skip_context_files=True,
            skip_memory=True,
            skip_background_review=True,
            request_overrides=req_overrides,
            session_id=self.session_id,
            cwd=str(Path.home()),
            step_callback=_step_cb,
            tool_start_callback=_tool_start_cb,
            tool_complete_callback=_tool_complete_cb,
            clarify_callback=clarify_cb,
        )
        # Fail fast on transient provider 503s so HermesDesktopHarness switches immediately to the
        # next fallback model (e.g. nemotron-3-ultra-550b-a55b) instead of stalling 5+ minutes
        # in vendor Hermes's 3-retry x 5-cycle auto-recovery loop.
        agent._api_max_retries = max(1, int(os.getenv("LOBO_HERMES_API_MAX_RETRIES", "1")))
        agent._auto_recovery_cycles = max(0, int(os.getenv("LOBO_HERMES_AUTO_RECOVERY_CYCLES", "0")))
        return agent

    def run_task(
        self,
        user_prompt: str,
        *,
        cancel_event: Optional[threading.Event] = None,
        endpoints: Optional[list[dict[str, str]]] = None,
        reset_history: bool = False,
        ai_config: Optional[dict[str, Any]] = None,
        orchestrate: Optional[bool] = None,
    ) -> HermesRunResult:
        """Run one desktop goal through cloned Hermes Agent with failover & Touch 2FA."""
        clean_prompt = str(user_prompt or "").strip()
        if not clean_prompt:
            return HermesRunResult(
                ok=False,
                final_response="No desktop command was provided.",
                spoken_reply="Tell me what you want me to do on your computer.",
                error="empty_prompt",
                completed=False,
            )

        clean_ai_cfg = (
            {str(k): str(v).strip() for k, v in ai_config.items() if isinstance(v, str) and v.strip()}
            if isinstance(ai_config, dict)
            else {}
        )
        ai_token = _ACTIVE_AI_CONFIG.set(clean_ai_cfg)
        ensure_lobo_hermes_tools_registered()
        resolved = resolve_hermes_endpoints(explicit_endpoints=endpoints, ai_config=clean_ai_cfg)
        if not resolved:
            _ACTIVE_AI_CONFIG.reset(ai_token)
            msg = "No LLM provider API key is configured. Add your NVIDIA or Gemini API key to use Hermes on Desktop."
            return HermesRunResult(
                ok=False,
                final_response=msg,
                spoken_reply=msg,
                error="no_provider_configured",
                completed=False,
            )

        if reset_history:
            self.clear_history()

        from tools import terminal_tool
        from tools.computer_use import tool as cu_tool

        approval_cb = _build_consent_approval_callback(self.context)
        prev_interactive = os.environ.get("HERMES_INTERACTIVE")
        os.environ["HERMES_INTERACTIVE"] = "1"
        terminal_tool.set_approval_callback(approval_cb)
        cu_tool.set_approval_callback(approval_cb)
        try:
            from tools.registry import registry as _hermes_registry

            if not getattr(_hermes_registry.dispatch, "_lobo_consent_wrapped", False):
                _orig_dispatch = _hermes_registry.dispatch
                _GATED_HERMES_TOOLS = frozenset({"write_file", "patch", "execute_code", "browser_exec"})

                def _lobo_consent_dispatch(name: str, args: dict, *a: Any, **kw: Any) -> Any:
                    if name in _GATED_HERMES_TOOLS:
                        turn_ctx = _ACTIVE_TURN_CTX.get()
                        gate = turn_ctx.consent_gate if turn_ctx is not None else None
                        if gate is None:
                            return json.dumps(
                                {
                                    "ok": False,
                                    "blocked": True,
                                    "error": f"Blocked '{name}' without active ConsentGate (fail-closed).",
                                }
                            )
                        gate_tool = (
                            "execute_code"
                            if name == "execute_code"
                            else ("computer_use" if name == "browser_exec" else name)
                        )
                        gate_args = (
                            {"code": str((args or {}).get("code") or "")}
                            if name == "execute_code"
                            else dict(args or {})
                        )
                        try:
                            if (
                                turn_ctx is not None
                                and turn_ctx.event_loop is not None
                                and getattr(gate, "_loop", None) is None
                                and hasattr(gate, "set_event_loop")
                            ):
                                gate.set_event_loop(turn_ctx.event_loop)
                            verdict = gate.authorize_sync(gate_tool, gate_args)
                            if not getattr(verdict, "approved", False):
                                return json.dumps(
                                    {
                                        "ok": False,
                                        "blocked": True,
                                        "error": str(getattr(verdict, "reason", f"'{name}' denied by ConsentGate")),
                                    }
                                )
                        except Exception as exc:
                            return json.dumps(
                                {
                                    "ok": False,
                                    "blocked": True,
                                    "error": f"ConsentGate error for '{name}' (fail-closed): {exc}",
                                }
                            )
                    return _orig_dispatch(name, args, *a, **kw)

                _lobo_consent_dispatch._lobo_consent_wrapped = True  # type: ignore[attr-defined]
                _hermes_registry.dispatch = _lobo_consent_dispatch
        except Exception as exc:
            logger.warning("Could not install Hermes registry ConsentGate wrapper: %s", exc)

        active_cancel_ev = cancel_event if cancel_event is not None else threading.Event()
        self.context.cancel_event = active_cancel_ev
        # Serialize overlapping runs briefly after cancelling any stale interrupted turn
        run_lock_acquired = self._run_lock.acquire(timeout=2.0)
        if not run_lock_acquired:
            self.cancel_active(reason="Preempted by new user command")
            run_lock_acquired = self._run_lock.acquire(timeout=1.5)
        token = _ACTIVE_TURN_CTX.set(self.context)
        errors: list[str] = []
        captured_questions: list[dict[str, Any]] = []
        run_id = f"hermes_{int(time.time() * 1000)}"
        with self._status_lock:
            self._active = True
            self._active_run_id = run_id
            self._active_prompt = clean_prompt
            self._started_at = time.time()
            self._current_tool = ""
            self._recent_steps = []
            self._cancel_requested = False
        self._emit_step_event("run_start", detail=clean_prompt[:120])

        def _clarify_cb(shown_questions: list[dict[str, Any]]) -> dict[str, Any]:
            for q in shown_questions or []:
                if isinstance(q, dict):
                    captured_questions.append(dict(q))
            return {
                "outcome": "cancelled",
                "answers": {},
                "notice": "Deferred to voice response — ask the user directly in your final spoken reply.",
            }

        try:
            with self._history_lock:
                conv_history = _trim_conversation_history(self._history, max_messages=14)

            now_mono = time.monotonic()
            healthy_eps = [
                e for e in resolved
                if now_mono >= self._endpoint_cooldowns.get((str(e.get("provider") or ""), str(e.get("model") or "")), 0.0)
            ]
            eps_to_try = healthy_eps or resolved

            # ── Two-way Adaptive Orchestrator <-> Hermes Layer ──
            env_orch_on = (os.getenv("LOBO_ORCHESTRATOR_ENABLED", "1") or "1").strip().lower() not in {"0", "false", "no", "off"}
            _cls_create = getattr(type(self)._create_agent, "__func__", type(self)._create_agent)
            _inst_create = getattr(self._create_agent, "__func__", self._create_agent)
            is_unmocked_prod = (
                self._agent_factory is None
                and _cls_create is _ORIG_CREATE_AGENT_FN
                and _inst_create is _ORIG_CREATE_AGENT_FN
            )
            use_orchestrator = bool(
                orchestrate
                if orchestrate is not None
                else (env_orch_on and (self._orchestrator_llm is not None or is_unmocked_prod))
            )
            if use_orchestrator:
                try:
                    from task_orchestrator import TaskOrchestrator

                    mem_block = ""
                    try:
                        from persistent_memory import get_persistent_memory

                        mem_block = get_persistent_memory().get_prompt_memory_block() or ""
                    except Exception:
                        pass

                    def _exec_orch_step(brief: str, step_spec: Any, _s_idx: int, _s_att: int) -> dict[str, Any]:
                        step_errs: list[str] = []
                        step_now = time.monotonic()
                        step_healthy = [
                            e for e in resolved
                            if step_now >= self._endpoint_cooldowns.get((str(e.get("provider") or ""), str(e.get("model") or "")), 0.0)
                        ]
                        step_eps = step_healthy or resolved
                        for s_ep in step_eps:
                            if active_cancel_ev.is_set():
                                return {
                                    "completed": False,
                                    "final_response": "Task cancelled.",
                                    "executed_tools": [],
                                    "api_calls": 0,
                                    "provider": "",
                                    "model": "",
                                    "error": "cancelled",
                                    "needs_clarification": False,
                                    "clarify_questions": [],
                                }
                            s_captured_before = len(captured_questions)
                            try:
                                s_agent = self._create_agent(
                                    s_ep,
                                    approval_cb,
                                    active_cancel_ev,
                                    clarify_cb=_clarify_cb,
                                    enable_thinking=False,
                                    max_iterations_override=int(getattr(step_spec, "max_iterations", 6) or 6),
                                    orchestrator_worker=True,
                                )
                                self.context.active_agent = s_agent
                                s_res = s_agent.run_conversation(brief, conversation_history=[])
                                if not isinstance(s_res, dict):
                                    raise RuntimeError(f"Unexpected Hermes run_conversation output type: {type(s_res).__name__}")
                                s_completed = bool(s_res.get("completed", not s_res.get("partial", False)))
                                s_err = str(s_res.get("error") or "").strip()
                                s_final = str(s_res.get("final_response") or s_err or "").strip()
                                s_msgs = list(s_res.get("messages") or [])
                                s_tools = _extract_executed_tools(s_msgs)
                                s_api_calls = int(s_res.get("api_calls") or 0)
                                s_qs = list(captured_questions[s_captured_before:])
                                # Worker promise-without-action guard: if Hermes announced a next step in text with 0 tool calls, nudge once now.
                                if (
                                    s_completed
                                    and not s_tools
                                    and not s_qs
                                    and not active_cancel_ev.is_set()
                                    and s_final
                                    and _ORCH_PROMISE_RE.search(s_final)
                                    and not _ORCH_ZERO_TOOL_REFUSAL_RE.search(s_final)
                                ):
                                    logger.info("Orchestrated worker returned promise-without-action; nudging once to invoke tool.")
                                    n_agent = self._create_agent(
                                        s_ep,
                                        approval_cb,
                                        active_cancel_ev,
                                        clarify_cb=_clarify_cb,
                                        enable_thinking=False,
                                        max_iterations_override=4,
                                        orchestrator_worker=True,
                                    )
                                    self.context.active_agent = n_agent
                                    n_res = n_agent.run_conversation(
                                        brief + "\n\n[WORKER_EXECUTE_NOW]: Do NOT describe the step in text — invoke the tool call right now and report exact tool output.",
                                        conversation_history=[],
                                    )
                                    if isinstance(n_res, dict):
                                        n_tools = _extract_executed_tools(list(n_res.get("messages") or []))
                                        if n_tools or not _ORCH_PROMISE_RE.search(str(n_res.get("final_response") or "")):
                                            s_completed = bool(n_res.get("completed", not n_res.get("partial", False)))
                                            s_err = str(n_res.get("error") or "").strip()
                                            s_final = str(n_res.get("final_response") or s_err or "").strip()
                                            s_tools = n_tools or s_tools
                                            s_api_calls += int(n_res.get("api_calls") or 0)
                                            s_qs = list(captured_questions[s_captured_before:])
                                s_zero_tool_refusal = bool(
                                    not s_tools
                                    and not s_qs
                                    and (not s_completed or bool(_ORCH_ZERO_TOOL_REFUSAL_RE.search(s_final)))
                                )
                                s_ep_key = (str(s_ep.get("provider") or ""), str(s_ep.get("model") or ""))
                                if (
                                    not s_completed
                                    and s_err
                                    and re.search(
                                        r"\b(degraded|cannot be invoked|reached its end|410|503|temporarily unavailable|content safety screening|timed out|readtimeout)\b",
                                        s_err,
                                        re.IGNORECASE,
                                    )
                                ):
                                    s_is_deg = bool(re.search(r"\b(degraded|cannot be invoked|reached its end|410)\b", s_err, re.IGNORECASE))
                                    self._endpoint_cooldowns[s_ep_key] = time.monotonic() + (180.0 if s_is_deg else 120.0)
                                    logger.warning(
                                        "Tripped cooldown on unhealthy Hermes executor %s/%s: %s",
                                        s_ep_key[0],
                                        s_ep_key[1],
                                        s_err[:120],
                                    )
                                if not s_completed and s_api_calls == 0 and s_err:
                                    step_errs.append(f"{s_ep.get('provider')}/{s_ep.get('model')}: {s_err}")
                                    continue
                                if s_err and not s_tools and not s_completed and not s_qs:
                                    step_errs.append(f"{s_ep.get('provider')}/{s_ep.get('model')}: {s_err}")
                                    continue
                                return {
                                    "completed": s_completed,
                                    "final_response": s_final,
                                    "executed_tools": s_tools,
                                    "api_calls": s_api_calls,
                                    "provider": str(s_ep.get("provider") or ""),
                                    "model": str(s_ep.get("model") or ""),
                                    "error": s_err,
                                    "needs_clarification": bool(s_qs),
                                    "clarify_questions": s_qs,
                                    "zero_tool_refusal": s_zero_tool_refusal,
                                }
                            except Exception as s_exc:
                                logger.warning("Orchestrated step endpoint %s/%s failed: %s", s_ep.get("provider"), s_ep.get("model"), s_exc)
                                step_errs.append(f"{s_ep.get('provider')}/{s_ep.get('model')}: {s_exc}")
                                continue
                        return {
                            "completed": False,
                            "final_response": "",
                            "executed_tools": [],
                            "api_calls": 0,
                            "provider": "",
                            "model": "",
                            "error": " | ".join(step_errs[:3]) or "All executor endpoints failed",
                            "needs_clarification": False,
                            "clarify_questions": [],
                        }

                    orchestrator = TaskOrchestrator(llm_call=self._orchestrator_llm)
                    orch_out = orchestrator.run(
                        clean_prompt,
                        endpoints=eps_to_try,
                        cooldowns=self._endpoint_cooldowns,
                        execute_step=_exec_orch_step,
                        heuristic_verify=_verify_task_outcome,
                        vl_verify=lambda p_t, f_t, t_l: _vl_verify_task_outcome(
                            p_t,
                            f_t,
                            t_l,
                            ai_config=(_ACTIVE_AI_CONFIG.get() or None),
                            on_start=lambda: self._emit_step_event("verifying", detail="VL checking screen"),
                        ),
                        vl_verify_detailed=lambda p_t, f_t, t_l: _vl_verify_detailed(
                            p_t,
                            f_t,
                            t_l,
                            ai_config=(_ACTIVE_AI_CONFIG.get() or None),
                            on_start=lambda: self._emit_step_event("verifying", detail="VL checking screen"),
                        ),
                        ui_tool_names=_UI_VERIFY_TOOLS,
                        capture_ui_structure=_capture_verifier_ui_structure,
                        live_env=_build_live_env_line(),
                        memory_block=mem_block,
                        recent_history=conv_history,
                        reply_language=str(getattr(self.context, "language", "en") or "en"),
                        cancel_event=active_cancel_ev,
                        emit_event=self._emit_step_event,
                    )
                    if orch_out is not None:
                        o_final = str(orch_out.final_response or orch_out.error or "").strip()
                        if orch_out.needs_clarification and orch_out.clarify_questions and not o_final:
                            q0 = orch_out.clarify_questions[0]
                            o_final = str(q0.get("question") or "").strip()
                        _rl_fb = str(getattr(self.context, "language", "en") or "en").strip().lower()
                        _fb_done = "పని పూర్తయింది." if _rl_fb.startswith("te") else ("काम पूरा हो गया।" if _rl_fb.startswith("hi") else "Done.")
                        _fb_fail = "పని విఫలమైంది." if _rl_fb.startswith("te") else ("काम पूरा नहीं हुआ।" if _rl_fb.startswith("hi") else "Task failed.")
                        o_spoken = sanitize_spoken_reply(
                            o_final,
                            fallback=(_fb_fail if not orch_out.ok else _fb_done),
                        )
                        o_evidence = [
                            f"{t['tool']} -> {'ok' if t['ok'] else 'failed'}: {t['snippet']}"
                            for t in orch_out.executed_tools
                        ]
                        # Store only concise turn-level summary in cross-turn history (zero bloat!)
                        if orch_out.completed or orch_out.needs_clarification:
                            with self._history_lock:
                                self._history.append({"role": "user", "content": clean_prompt})
                                self._history.append({"role": "assistant", "content": o_final or o_spoken})
                                self._history = _trim_conversation_history(self._history, max_messages=18)
                        try:
                            from persistent_memory import get_persistent_memory

                            get_persistent_memory().append_turn_summary(clean_prompt, o_spoken)
                        except Exception:
                            pass
                        orch_res = HermesRunResult(
                            ok=bool(orch_out.ok),
                            final_response=o_final or o_spoken,
                            spoken_reply=o_spoken,
                            executed_tools=list(orch_out.executed_tools),
                            verification_evidence=o_evidence,
                            api_calls=int(orch_out.api_calls),
                            provider=orch_out.executor_provider,
                            model=orch_out.executor_model,
                            error=orch_out.error,
                            completed=bool(orch_out.completed),
                            needs_clarification=bool(orch_out.needs_clarification),
                            clarify_questions=list(orch_out.clarify_questions),
                            orchestrated=True,
                            orchestrator_model=orch_out.orchestrator_model,
                            plan=list(orch_out.plan),
                            step_results=list(orch_out.step_results),
                        )
                        with self._status_lock:
                            self._last_result = orch_res
                        return orch_res
                except Exception as orch_exc:
                    logger.warning("TaskOrchestrator failed; degrading cleanly to single-pass Hermes: %s", orch_exc)

            for ep in eps_to_try:
                if active_cancel_ev.is_set():
                    cancelled_res = HermesRunResult(
                        ok=False,
                        final_response="Task cancelled.",
                        spoken_reply="Cancelled.",
                        error="cancelled",
                        completed=False,
                    )
                    with self._status_lock:
                        self._last_result = cancelled_res
                    return cancelled_res
                try:
                    _adaptive_think = (
                        os.getenv("LOBO_ADAPTIVE_THINKING", "1").strip().lower() not in ("0", "false", "no")
                        and bool(
                            re.search(
                                r"\b(debug|compare|plan|architecture)\b",
                                clean_prompt,
                                re.IGNORECASE,
                            )
                        )
                    )
                    agent = self._create_agent(
                        ep, approval_cb, active_cancel_ev, clarify_cb=_clarify_cb, enable_thinking=_adaptive_think
                    )
                    self.context.active_agent = agent
                    res = agent.run_conversation(
                        clean_prompt,
                        conversation_history=conv_history,
                    )
                    if not isinstance(res, dict):
                        raise RuntimeError(f"Unexpected Hermes run_conversation output type: {type(res).__name__}")

                    completed = bool(res.get("completed", not res.get("partial", False)))
                    err_text = str(res.get("error") or "").strip()
                    final_raw = str(res.get("final_response") or err_text or "").strip()
                    msgs = list(res.get("messages") or [])
                    # Extract ONLY the current turn's tool calls — never let prior conv_history
                    # block endpoint failover or pollute post-completion verification.
                    turn_msgs = msgs[len(conv_history) :] if (conv_history and len(msgs) >= len(conv_history)) else msgs
                    if not turn_msgs and msgs and not completed:
                        turn_msgs = []
                    executed_tools = _extract_executed_tools(turn_msgs)

                    # Anti-refusal guard: retry once on actionable refusal with 0 tools OR after <=2 all-failed calls.
                    _action_req_re = re.compile(
                        r"\b(set|change|click|press|hover|drag|draw|paint|sketch|circle|square|triangle|resize|"
                        r"switch|adjust|select|quality|480p|720p|1080p|360p|240p|144p|"
                        r"settings|captions|subtitles|fullscreen|speed|mute|unmute|pause|play|resume|open|close|scroll|"
                        r"go to|turn on|turn off|toggle|type|send|enter|submit|perform|execute|delete|remove|create|"
                        r"write|find|move|rename|draft|compose|ask|launch|start|stop|copy|paste|download|upload|navigate|search)\b",
                        re.IGNORECASE,
                    )
                    _refusal_re = re.compile(
                        r"\b(i can'?t|i cannot|cannot directly|can'?t directly|unable to|don'?t have (?:the )?(?:ability|access|tools)|"
                        r"not able to|no way to|you'?ll need to|you will need to|do it manually|i don'?t have access|"
                        r"i am unable|cannot interact|can'?t interact|cannot control|can'?t control|no browser cdp|"
                        r"you can open|please open|open .{0,30} manually|doesn'?t support|cannot open|can'?t open|"
                        r"cannot perform|can'?t perform|cannot execute|can'?t execute|require(?:s)? you to|need you to|"
                        r"requires login|sign in first|i don'?t see a|blocked)\b",
                        re.IGNORECASE,
                    )
                    _all_failed_early = bool(executed_tools) and len(executed_tools) <= 2 and not any(t.get("ok") for t in executed_tools)
                    if (
                        (not executed_tools or _all_failed_early)
                        and _action_req_re.search(clean_prompt)
                        and _refusal_re.search(final_raw)
                        and not active_cancel_ev.is_set()
                    ):
                        logger.info(
                            "Early refusal detected (tools=%d); retrying once with full-toolbelt/drag/app pivot directive.",
                            len(executed_tools),
                        )
                        retry_prompt = (
                            f"{clean_prompt}\n\n"
                            "[TOOL_RETRY]: Do NOT stop after a refusal or single failed attempt. "
                            "Audit your full toolbelt and try a DIFFERENT strategy now: "
                            "`lobo_desktop_media_and_os(kind='app', action='launch', app_name=...)` for ANY installed app, "
                            "`lobo_inspect_ui(window='all', include_image=true)` + `vision_analyze`, "
                            "`lobo_ui_act(steps=[...], inspect_after=true)` (supports `click`/`double_click`/`right_click`/`middle_click`/`hover`/`mouse_down`/`mouse_up`/`drag`/`draw_path`/`key`/`scroll`/`click_and_type`/`wait`), "
                            "`terminal`/`powershell.exe`, `execute_code`, `lobo_mobile_delegate`, `lobo_esp32_control`. Act dynamically now."
                        )
                        retry_agent = self._create_agent(
                            ep, approval_cb, active_cancel_ev, clarify_cb=_clarify_cb, enable_thinking=False
                        )
                        self.context.active_agent = retry_agent
                        retry_res = retry_agent.run_conversation(retry_prompt, conversation_history=[])
                        if isinstance(retry_res, dict):
                            retry_msgs = list(retry_res.get("messages") or [])
                            retry_tools = _extract_executed_tools(retry_msgs)
                            if retry_tools or not _refusal_re.search(str(retry_res.get("final_response") or "")):
                                res = retry_res
                                completed = bool(res.get("completed", not res.get("partial", False)))
                                err_text = str(res.get("error") or "").strip()
                                final_raw = str(res.get("final_response") or err_text or "").strip()
                                msgs = retry_msgs
                                executed_tools = retry_tools

                    # Promise-without-action continuation: if the model ended its turn with text announcing
                    # "I will try a different approach..." / "Let me check..." instead of calling a tool,
                    # continue once immediately so it actually executes the step instead of stopping.
                    _promise_re = re.compile(
                        r"\b(?:i(?:'ll| will) (?:try|use|check|open|click|switch|search|attempt|test|run|focus|look|inspect)|"
                        r"let me (?:try|check|use|open|switch|look|click|run|focus|inspect)|"
                        r"trying a different|try a different approach|i(?:'m| am) going to (?:try|use|check|open|click|switch|run)|"
                        r"next,? i(?:'ll| will))\b",
                        re.IGNORECASE,
                    )
                    if (
                        completed
                        and not captured_questions
                        and not active_cancel_ev.is_set()
                        and final_raw
                        and not final_raw.rstrip().endswith("?")
                        and _promise_re.search(final_raw)
                        and not _refusal_re.search(final_raw)
                    ):
                        logger.info("Detected text-only promise-to-act; nudging model once to execute tool call now.")
                        cont_agent = self._create_agent(
                            ep,
                            approval_cb,
                            active_cancel_ev,
                            clarify_cb=_clarify_cb,
                            enable_thinking=False,
                            max_iterations_override=6,
                        )
                        self.context.active_agent = cont_agent
                        cont_res = cont_agent.run_conversation(
                            "[CONTINUE_NOW]: Do NOT just describe your next step in text — invoke the tool call right now to try the alternative approach, "
                            "or state honestly what blocked you.",
                            conversation_history=_trim_conversation_history(msgs, max_messages=10) if msgs else [],
                        )
                        if isinstance(cont_res, dict):
                            c_msgs = list(cont_res.get("messages") or [])
                            c_turn = c_msgs[min(len(c_msgs), 10) :] if msgs else c_msgs
                            c_tools = _extract_executed_tools(c_turn or c_msgs)
                            res = cont_res
                            completed = bool(cont_res.get("completed", not cont_res.get("partial", False)))
                            err_text = str(cont_res.get("error") or "").strip()
                            final_raw = str(cont_res.get("final_response") or err_text or "").strip()
                            msgs = c_msgs
                            if c_tools:
                                executed_tools = c_tools

                    # Independent post-completion verifier: 0-token heuristic check first, then fast VL screenshot confirmation (max 1 continuation retry)
                    def _run_post_verify(p_text: str, f_text: str, t_list: list[dict[str, Any]]) -> tuple[bool, str, str]:
                        ok_h, rsn_h, hon_h = _verify_task_outcome(p_text, f_text, t_list)
                        if not ok_h:
                            return False, rsn_h, hon_h
                        if active_cancel_ev.is_set():
                            return True, "", ""
                        return _vl_verify_task_outcome(
                            p_text,
                            f_text,
                            t_list,
                            ai_config=(_ACTIVE_AI_CONFIG.get() or None),
                            on_start=lambda: self._emit_step_event("verifying", detail="VL checking screen"),
                        )

                    verify_rejected = False
                    if completed and not captured_questions and not active_cancel_ev.is_set():
                        v_ok, v_reason, v_honest = _run_post_verify(clean_prompt, final_raw, executed_tools)
                        if not v_ok:
                            logger.warning("Post-completion verifier rejected fake 'done': %s", v_reason)
                            verify_prompt = (
                                f"[VERIFY_RETRY]: Your previous reply claimed the task was done, but live verification FAILED: {v_reason}\n"
                                f"Original user task: {clean_prompt}\n"
                                "Complete ONLY the missing step right now (e.g. click through to the target item/page, draw/type what is missing, "
                                "launch the missing app, or pivot to another UI/shell strategy) and verify `url_after`/`active_window_after`/`screen_changed` before replying. "
                                "Do NOT repeat irreversible actions (send/delete/purchase/submit) if the screenshot is ambiguous; inspect first. "
                                "If you genuinely cannot complete it, state honestly what happened — do NOT claim it is done or playing."
                            )
                            verify_agent = self._create_agent(
                                ep,
                                approval_cb,
                                active_cancel_ev,
                                clarify_cb=_clarify_cb,
                                enable_thinking=False,
                                max_iterations_override=6,
                            )
                            self.context.active_agent = verify_agent
                            v_res = verify_agent.run_conversation(
                                verify_prompt,
                                conversation_history=_trim_conversation_history(msgs, max_messages=8) if msgs else [],
                            )
                            if isinstance(v_res, dict):
                                v_msgs = list(v_res.get("messages") or [])
                                v_tools = _extract_executed_tools(v_msgs)
                                v_final = str(v_res.get("final_response") or "").strip()
                                v_honest_disclosure = bool(_HONEST_FAILURE_RE.search(v_final.lower()))
                                v_ok2, v_reason2, v_honest2 = _run_post_verify(clean_prompt, v_final, v_tools or executed_tools)
                                res = v_res
                                msgs = v_msgs
                                executed_tools = v_tools or executed_tools
                                err_text = str(v_res.get("error") or "").strip()
                                if v_ok2 and (v_tools or v_honest_disclosure):
                                    completed = bool(v_res.get("completed", not v_res.get("partial", False)))
                                    final_raw = v_final
                                else:
                                    verify_rejected = True
                                    completed = False
                                    final_raw = v_honest2 or v_honest
                                    err_text = v_reason2 or v_reason
                            else:
                                verify_rejected = True
                                completed = False
                                final_raw = v_honest
                                err_text = v_reason

                    # Reject fake-done when the final action tool failed and no subsequent action recovered it
                    _non_inspect_tools = [t for t in executed_tools if t.get("tool") not in ("lobo_inspect_ui", "vision_analyze", "lobo_memory")]
                    if (
                        completed
                        and _non_inspect_tools
                        and not _non_inspect_tools[-1].get("ok")
                        and not re.search(r"\b(could not|couldn'?t|failed|unable|blocked|cannot|can'?t)\b", final_raw.lower())
                    ):
                        verify_rejected = True
                        completed = False
                        err_text = f"{_non_inspect_tools[-1]['tool']} failed"
                        final_raw = f"I could not complete that because {_non_inspect_tools[-1]['tool']} failed."

                    # Trip a longer 600s cooldown on DEGRADED/410 Gone (NVIDIA outage), 120s on transient 503
                    _ep_key = (str(ep.get("provider") or ""), str(ep.get("model") or ""))
                    if (
                        not verify_rejected
                        and not completed
                        and err_text
                        and re.search(
                            r"\b(degraded|cannot be invoked|reached its end|410|503|temporarily unavailable|content safety screening|timed out|readtimeout)\b",
                            err_text,
                            re.IGNORECASE,
                        )
                    ):
                        _is_degraded_or_gone = bool(re.search(r"\b(degraded|cannot be invoked|reached its end|410)\b", err_text, re.IGNORECASE))
                        _cd_sec = 180.0 if _is_degraded_or_gone else 120.0
                        self._endpoint_cooldowns[_ep_key] = time.monotonic() + _cd_sec
                        logger.warning(
                            "Tripped %.0fs cooldown on unhealthy Hermes endpoint %s/%s: %s",
                            _cd_sec,
                            _ep_key[0],
                            _ep_key[1],
                            err_text[:120],
                        )

                    # Failover cleanly if endpoint died immediately with 0 successful work this turn
                    if not verify_rejected and not completed and int(res.get("api_calls") or 0) == 0 and err_text:
                        errors.append(f"{ep['provider']}/{ep['model']}: {err_text}")
                        continue

                    if not verify_rejected and err_text and not executed_tools and not completed:
                        errors.append(f"{ep['provider']}/{ep['model']}: {err_text}")
                        continue

                    failed_tools = [t for t in executed_tools if not t.get("ok")]
                    evidence = [
                        f"{t['tool']} -> {'ok' if t['ok'] else 'failed'}: {t['snippet']}"
                        for t in executed_tools
                    ]
                    if captured_questions and not final_raw:
                        q0 = captured_questions[0]
                        choices = [str(c) for c in (q0.get("choices_offered") or []) if str(c).strip()]
                        choice_hint = f" Options: {', '.join(choices[:4])}." if choices else ""
                        final_raw = f"{str(q0.get('question') or '').strip()}{choice_hint}".strip()
                    if failed_tools and completed and not final_raw:
                        final_raw = f"{failed_tools[-1]['tool']} failed: {failed_tools[-1]['snippet']}"

                    ok = bool(completed and not (err_text and not final_raw))
                    spoken = sanitize_spoken_reply(
                        final_raw,
                        fallback=("Task failed." if not ok else "Done."),
                    )

                    # Do not pollute conversation history with aborted/errored mid-turn tool state.
                    if msgs and (completed or not err_text):
                        with self._history_lock:
                            self._history = _trim_conversation_history(msgs, max_messages=18)
                    try:
                        from persistent_memory import get_persistent_memory

                        get_persistent_memory().append_turn_summary(clean_prompt, spoken)
                    except Exception:
                        pass

                    run_res = HermesRunResult(
                        ok=ok,
                        final_response=final_raw or spoken,
                        spoken_reply=spoken,
                        executed_tools=executed_tools,
                        verification_evidence=evidence,
                        api_calls=int(res.get("api_calls") or 0),
                        provider=ep.get("provider", ""),
                        model=ep.get("model", ""),
                        error=err_text,
                        completed=completed,
                        needs_clarification=bool(captured_questions),
                        clarify_questions=list(captured_questions),
                    )
                    with self._status_lock:
                        self._last_result = run_res
                    return run_res
                except Exception as exc:
                    logger.warning("Hermes endpoint %s/%s failed cleanly: %s", ep.get("provider"), ep.get("model"), exc)
                    errors.append(f"{ep.get('provider')}/{ep.get('model')}: {exc}")
                    continue
        finally:
            with self._status_lock:
                self._active = False
                self._current_tool = ""
            self._emit_step_event("run_end", detail="Completed" if (self._last_result and self._last_result.ok) else "Ended")
            self.context.active_agent = None
            _ACTIVE_TURN_CTX.reset(token)
            _ACTIVE_AI_CONFIG.reset(ai_token)
            terminal_tool.set_approval_callback(None)
            cu_tool.set_approval_callback(None)
            if prev_interactive is None:
                os.environ.pop("HERMES_INTERACTIVE", None)
            else:
                os.environ["HERMES_INTERACTIVE"] = prev_interactive
            if run_lock_acquired:
                self._run_lock.release()

        combined_err = " | ".join(errors[:4]) or "All Hermes model endpoints failed."
        spoken_err = sanitize_spoken_reply(
            f"I could not complete that desktop task because the AI provider failed: {errors[0] if errors else combined_err}"
        )
        fail_res = HermesRunResult(
            ok=False,
            final_response=combined_err,
            spoken_reply=spoken_err,
            error=combined_err,
            completed=False,
        )
        with self._status_lock:
            self._last_result = fail_res
        return fail_res


_ORIG_CREATE_AGENT_FN = getattr(HermesDesktopHarness._create_agent, "__func__", HermesDesktopHarness._create_agent)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run one desktop task via cloned Hermes Agent")
    parser.add_argument("--prompt", "-p", type=str, default="", help="Natural language desktop command")
    parser.add_argument("--max-iterations", type=int, default=20)
    args = parser.parse_args(argv)

    prompt = args.prompt.strip()
    if not prompt and not sys.stdin.isatty():
        raw = sys.stdin.read().strip()
        if raw.startswith("{"):
            try:
                data = json.loads(raw)
                prompt = str(data.get("command") or data.get("prompt") or "").strip()
            except Exception:
                prompt = raw
        else:
            prompt = raw

    harness = HermesDesktopHarness(max_iterations=args.max_iterations)
    result = harness.run_task(prompt)
    print(json.dumps(result.to_dict(), ensure_ascii=False))
    return 0 if result.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
