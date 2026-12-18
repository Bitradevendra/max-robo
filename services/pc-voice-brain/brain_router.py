"""Offline-first 3-Tier Agentic Brain Router for Windows 11 + ESP32-S3 LOBO.

Layered cleanly on top of:
- `agentic-mode/brain/hermes_agent.py` (prompt classification, lightweight prompts, JSON extraction, anti-hallucination guard)
- `agentic-mode/brain/desktop_tools.py` (Chrome CDP `:9222`, Windows/Linux fast-path app/URL launches)
- `services/pc-voice-brain/harness_tool_bridge.py` (`@petbot/desktop-harness` HeadlessPartnerToolBus + ConsentGate 2FA + ESP32 RPCs)
"""

from __future__ import annotations

import asyncio
import datetime
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote_plus

import psutil

from cognition import (  # noqa: E402
    LoopDetector,
    PendingPlanSession,
    PlanState,
    SubGoal,
    infer_speech_emotion,
)
from harness_tool_bridge import (  # noqa: E402
    AGENTIC_MODE_DIR,
    ToolBridgeContext,
    _dispatch_esp32_rpc_sync,
    build_capability_manifest,
    execute_unified_tool,
    get_learnings_store,
    select_tools_for_prompt,
)

if str(AGENTIC_MODE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENTIC_MODE_DIR))

from brain.desktop_tools import (  # type: ignore  # noqa: E402
    APP_BINARIES,
    WINDOWS_APP_BINARIES,
    resolve_quick_url,
)
from brain.hermes_agent import (  # type: ignore  # noqa: E402
    _extract_json_object,
    classify_prompt_route,
)
from brain.tts_kokoro import sanitize_for_speech  # type: ignore  # noqa: E402

logger = logging.getLogger(__name__)

# Backwards-compatible alias exported to callers/tests
RouterContext = ToolBridgeContext

MAX_TOOL_ITERATIONS = 20
DESKTOP_CONTEXT_TTL_SEC = 600.0


def _tool_succeeded(res: Any) -> bool:
    """Return True only when a tool output explicitly reports ok/success without error or unverified flag."""
    if not isinstance(res, dict):
        return False
    if res.get("blocked"):
        return False
    if res.get("ok") is False or res.get("success") is False or res.get("verified") is False:
        return False
    if str(res.get("error") or "").strip():
        return False
    return bool(res.get("ok") or res.get("success"))


def _tool_error_msg(res: Any, default: str) -> str:
    """Extract the most informative non-empty error/detail string from a tool output."""
    if isinstance(res, dict):
        for key in ("error", "detail", "message"):
            val = str(res.get(key) or "").strip()
            if val:
                return val
    return default

# Compatibility export only. NVIDIA credentials must be configured explicitly.
DEFAULT_NVIDIA_API_KEY = ""
DEFAULT_NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions"
DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"

_SINGLE_PHRASE_IDIOMS_RE = re.compile(
    r"\b(?:time\s+(?:and|&)\s+date|date\s+(?:and|&)\s+time|"
    r"cpu\s+(?:and|&)\s+(?:ram|memory)|(?:ram|memory)\s+(?:and|&)\s+cpu|"
    r"play\s+(?:and|&)\s+pause)\b",
    re.IGNORECASE,
)
_COMPOUND_CONNECTOR_RE = re.compile(
    r"(?:;|\b(?:and|then|after|also|before|while)\b)",
    re.IGNORECASE,
)
_OPEN_CMD_RE = re.compile(
    r"^(?:hey\s+lobo\s+|lobo\s+)?(?:please\s+)?(?:open|launch|start)\s+(.+)$",
    re.IGNORECASE,
)
_OPEN_QUALIFIER_RE = re.compile(
    r"\b(?:tabs?|files?\s+in\s+|file\s+|folder\s+|directory\s+|with\s+debug|debugging|search\s+for|navigate\s+to)\b",
    re.IGNORECASE,
)


def _is_compound_request(low: str) -> bool:
    """Detect multi-clause or multi-step prompts so Tier-1 regexes never drop secondary goals."""
    text = (low or "").strip().lower()
    if not text:
        return False
    stripped = _SINGLE_PHRASE_IDIOMS_RE.sub(" ", text)
    return bool(_COMPOUND_CONNECTOR_RE.search(stripped))


class PCBrainRouter:
    """3-Tier Neural Router: 0ms Fast-Path -> Light Chat -> Hardened Dynamic Multi-Step Agent Loop."""

    def __init__(self, context: Optional[RouterContext] = None) -> None:
        self.ctx = context or RouterContext()
        self._history: list[dict[str, str]] = []
        self._recent_turns: deque[dict[str, Any]] = deque(maxlen=5)
        self._pending_turn_ctx: dict[str, str] = {}
        self.last_route: str = ""
        self.last_executed_tools: list[dict[str, Any]] = []
        self.last_emotion_id: int = 5
        self.last_plan: Optional[PlanState] = None
        self._pending_session: Optional[PendingPlanSession] = None
        self._ollama_probe_cache: dict[str, tuple[float, str]] = {}
        self._hermes_harness: Any = None

    async def route(
        self,
        user_text: str,
        *,
        cancel_event: Optional[threading.Event] = None,
    ) -> str:
        raw = (user_text or "").strip()
        if not raw:
            return ""

        self.last_executed_tools = []
        self.last_emotion_id = 5
        self._pending_turn_ctx = {}
        if cancel_event is not None:
            self.ctx.cancel_event = cancel_event
        low = raw.lower().rstrip("?!., ")
        is_compound = _is_compound_request(low)

        try:
            # Allow seamless mid-plan resumption when user answers a pending `ask_user` clarification
            if self._pending_session is not None:
                if self._pending_session.is_expired():
                    self._pending_session = None
                elif low in ("cancel", "stop", "nevermind", "abort", "forget it"):
                    self._pending_session = None
                    self.last_emotion_id = 4
                    return "Cancelled the paused plan."
                elif is_compound or not any(k in low for k in ("what time", "what date", "volume ", "mute", "unmute")):
                    self.last_route = "agent_resume"
                    reply = await asyncio.to_thread(self._resume_pending_session_sync, raw)
                    clean = sanitize_for_speech(reply)
                    self.last_emotion_id = infer_speech_emotion(clean, self.last_executed_tools)
                    return clean

            # ── TIER 1: 0ms Zero-Token Deterministic Fast-Path ─────────────────
            if not is_compound:
                fast_reply = await self._try_tier1_fast_path(raw, low)
                if fast_reply is not None:
                    self.last_route = "local"
                    self._record_turn(raw, fast_reply)
                    clean = sanitize_for_speech(fast_reply)
                    self.last_emotion_id = infer_speech_emotion(clean, self.last_executed_tools)
                    return clean

            # ── TIER 2 / TIER 3: LLM Light Chat OR Multi-Step Agentic Loop ─────
            if is_compound:
                route_kind = "agent"
            else:
                route_kind = classify_prompt_route(raw, "en-us")
                if route_kind == "local":
                    route_kind = "agent"
                elif route_kind == "chat" and re.search(
                    r"\b(?:brightness|volume|downloads|desktop|documents|lock\s+(?:pc|computer|screen|workstation)|"
                    r"clipboard|notification|habit|note|timer|pomodoro|widget|youtube|google|focus|close|"
                    r"screenshot|rename|whatsapp|telegram|slack|email|reply|send|tell\s+(?!me\b)\S+|"
                    r"phone|mobile|android|fetch|web|url|script|python|window|click|type|undo|learn|plan|verify)\b",
                    low,
                ):
                    route_kind = "agent"

            self.last_route = route_kind
            if route_kind == "chat":
                reply = await asyncio.to_thread(self._ask_light_chat_sync, raw)
            else:
                reply = await asyncio.to_thread(self._run_agentic_loop_sync, raw)
            clean = sanitize_for_speech(reply)
            self.last_emotion_id = infer_speech_emotion(clean, self.last_executed_tools)
            return clean
        finally:
            self.ctx.cancel_event = None

    def _record_tier1_tool(self, tool: str, args: dict[str, Any], res: dict[str, Any]) -> None:
        succeeded = _tool_succeeded(res)
        self.last_executed_tools.append(
            {
                "tool": tool,
                "args": args,
                "ok": succeeded,
                "verified": succeeded if not isinstance(res, dict) else bool(res.get("verified", succeeded)),
                "blocked": bool(res.get("blocked")) if isinstance(res, dict) else False,
                "error": str(res.get("error") or "") if isinstance(res, dict) else "",
            }
        )

    def _set_turn_context(
        self,
        *,
        app: str = "",
        url: str = "",
        media_query: str = "",
        file_path: str = "",
    ) -> None:
        if app.strip():
            self._pending_turn_ctx["app"] = app.strip()
        if url.strip():
            self._pending_turn_ctx["url"] = url.strip()
        if media_query.strip():
            self._pending_turn_ctx["media_query"] = media_query.strip()
        if file_path.strip():
            self._pending_turn_ctx["file_path"] = file_path.strip()

    def _get_recent_context_value(self, key: str) -> Optional[str]:
        now = time.monotonic()
        for item in reversed(self._recent_turns):
            ts = float(item.get("ts") or 0.0)
            if (now - ts) > DESKTOP_CONTEXT_TTL_SEC:
                continue
            val = str(item.get(key) or "").strip()
            if val:
                return val
        return None

    def _get_most_recent_target(self) -> Optional[tuple[str, str]]:
        now = time.monotonic()
        for item in reversed(self._recent_turns):
            ts = float(item.get("ts") or 0.0)
            if (now - ts) > DESKTOP_CONTEXT_TTL_SEC:
                continue
            for key in ("app", "url", "file_path"):
                val = str(item.get(key) or "").strip()
                if val:
                    return key, val
        return None

    async def _call_esp32_tier1(self, method: str, params: dict[str, Any], tool_alias: str) -> bool:
        if self.ctx.esp32_rpc is None:
            self.last_executed_tools.append(
                {
                    "tool": tool_alias,
                    "args": params,
                    "ok": False,
                    "verified": False,
                    "blocked": False,
                    "error": "ESP32 robot is not connected right now.",
                }
            )
            return False
        try:
            ok = bool(await self.ctx.esp32_rpc(method, params))
        except Exception as exc:
            self.last_executed_tools.append(
                {
                    "tool": tool_alias,
                    "args": params,
                    "ok": False,
                    "verified": False,
                    "blocked": False,
                    "error": str(exc),
                }
            )
            return False
        self.last_executed_tools.append(
            {
                "tool": tool_alias,
                "args": params,
                "ok": ok,
                "verified": ok,
                "blocked": False,
                "error": "" if ok else "ESP32 robot is not connected right now.",
            }
        )
        return ok

    async def _try_tier1_fast_path(self, raw: str, low: str) -> Optional[str]:
        # 1. Instant Local Time / Date
        if any(p in low for p in ("time and date", "date and time", "time & date", "date & time")):
            now = datetime.datetime.now()
            return f"It is {now.strftime('%I:%M %p').lstrip('0')} on {now.strftime('%A, %B %d, %Y')}."
        if any(p in low for p in ("what time", "current time", "tell me the time")):
            now = datetime.datetime.now()
            return f"It is {now.strftime('%I:%M %p').lstrip('0')}."
        if any(p in low for p in ("what date", "today's date", "what day is")):
            now = datetime.datetime.now()
            return f"Today is {now.strftime('%A, %B %d, %Y')}."

        # 2. Instant PC Telemetry
        if any(p in low for p in ("cpu usage", "ram usage", "memory usage", "system status", "battery")):
            args_stats = {"include_processes": False}
            res = execute_unified_tool("system_stats", args_stats, self.ctx)
            self._record_tier1_tool("system_stats", args_stats, res)
            if not res.get("ok"):
                return str(res.get("error") or "Could not read system status.")
            bat_pct = res.get("batteryPercent")
            bat_str = (
                f" Battery is at {bat_pct} percent" + (" and charging." if res.get("charging") else ".")
                if bat_pct is not None
                else ""
            )
            return f"CPU is at {res['cpuPercent']} percent and memory is at {res['ramPercent']} percent.{bat_str}"

        # 3. Now Playing & Media Controls + Exact Volume/Brightness Percentages
        if any(p in low for p in ("what's playing", "what song", "current song", "now playing")):
            args_np = {"action": "now_playing"}
            res = execute_unified_tool("os_media_control", args_np, self.ctx)
            self._record_tier1_tool("os_media_control", args_np, res)
            if not _tool_succeeded(res):
                return _tool_error_msg(res, "Could not check current playback.")
            if res.get("title"):
                self._set_turn_context(media_query=str(res["title"]))
                return f"Playing {res['title']}" + (f" by {res['artist']}." if res.get("artist") else ".")
            return "Nothing is playing right now."
        if low in ("play", "pause", "play music", "pause music", "resume music", "stop music"):
            args_pp = {"action": "play_pause"}
            res = await asyncio.to_thread(execute_unified_tool, "os_media_control", args_pp, self.ctx)
            self._record_tier1_tool("os_media_control", args_pp, res)
            return "Toggled playback." if _tool_succeeded(res) else _tool_error_msg(res, "Could not toggle media playback.")
        m_media_follow = re.match(r"^(?:please\s+)?(pause|resume|stop|play)\s+(?:it|that)(?:\s+again)?$", low)
        if m_media_follow:
            verb = m_media_follow.group(1)
            recent_media = self._get_recent_context_value("media_query")
            if verb == "play" and "again" in low and recent_media:
                args_yt = {"action": "search_youtube", "target": recent_media}
                res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_yt, self.ctx)
                self._record_tier1_tool("chrome_control", args_yt, res)
                if _tool_succeeded(res):
                    self._set_turn_context(media_query=recent_media, url=str(res.get("url") or ""))
                    return f"Playing {recent_media} on YouTube."
                return _tool_error_msg(res, f"Could not play {recent_media}.")
            args_pp = {"action": "play_pause"}
            res = await asyncio.to_thread(execute_unified_tool, "os_media_control", args_pp, self.ctx)
            self._record_tier1_tool("os_media_control", args_pp, res)
            if _tool_succeeded(res):
                label = recent_media or "playback"
                return f"{'Paused' if verb in ('pause', 'stop') else 'Resumed'} {label}."
            return _tool_error_msg(res, f"Could not {verb} playback.")
        for phrases, media_act, ok_msg, fail_msg in (
            (("next song", "next track", "skip song", "skip track"), "next", "Skipped to next track.", "Could not skip to next track."),
            (("previous song", "previous track", "last song"), "prev", "Going back to previous track.", "Could not go back to previous track."),
            (("volume up", "turn it up", "louder"), "volume_up", "Turned volume up.", "Could not turn volume up."),
            (("volume down", "turn it down", "quieter"), "volume_down", "Turned volume down.", "Could not turn volume down."),
        ):
            if any(p in low for p in phrases):
                args_m = {"action": media_act}
                res = await asyncio.to_thread(execute_unified_tool, "os_media_control", args_m, self.ctx)
                self._record_tier1_tool("os_media_control", args_m, res)
                return ok_msg if _tool_succeeded(res) else _tool_error_msg(res, fail_msg)
        if low in ("mute", "mute audio", "mute pc", "unmute"):
            mute_act = "unmute" if low == "unmute" else "mute"
            args_mu = {"action": mute_act}
            res = await asyncio.to_thread(execute_unified_tool, "os_media_control", args_mu, self.ctx)
            self._record_tier1_tool("os_media_control", args_mu, res)
            if _tool_succeeded(res):
                return "Unmuted audio." if mute_act == "unmute" else "Toggled mute."
            return _tool_error_msg(res, f"Could not {mute_act} audio.")

        m_vol = re.search(r"\bvolume(?:\s+to)?\s+(\d{1,3})\s*%?", low)
        if m_vol:
            pct = max(0, min(100, int(m_vol.group(1))))
            args_v = {"action": "set_volume", "levelPct": pct}
            res = await asyncio.to_thread(execute_unified_tool, "os_media_control", args_v, self.ctx)
            self._record_tier1_tool("os_media_control", args_v, res)
            return f"Set volume to {res.get('volume', pct)} percent." if _tool_succeeded(res) else _tool_error_msg(res, "Could not set volume.")

        m_bright = re.search(r"\bbrightness(?:\s+to)?\s+(\d{1,3})\s*%?", low)
        if m_bright:
            pct = max(0, min(100, int(m_bright.group(1))))
            args_b = {"levelPct": pct}
            res = await asyncio.to_thread(execute_unified_tool, "os_set_brightness", args_b, self.ctx)
            self._record_tier1_tool("os_set_brightness", args_b, res)
            if _tool_succeeded(res) and res.get("supported", True):
                return f"Set brightness to {pct} percent."
            return _tool_error_msg(res, "Could not change brightness.")

        # 4. Notifications Check
        if "notification" in low:
            res = execute_unified_tool("read_notifications", {}, self.ctx)
            self._record_tier1_tool("read_notifications", {}, res)
            if not _tool_succeeded(res):
                return _tool_error_msg(res, "Could not read notifications.")
            notifs = res.get("notifications") or []
            if not notifs:
                return "You have no recent Windows notifications."
            latest = notifs[-1]
            return sanitize_for_speech(
                f"Latest from {latest.get('app', 'App')}: {latest.get('title', '')}. {latest.get('body', '')}"
            )[:220]

        live_hermes_active = (
            "_post_chat_completion" not in self.__dict__
            and os.getenv("LOBO_USE_HERMES_HARNESS", "1").strip().lower() not in ("0", "false", "no")
            and bool(self._resolve_llm_endpoints())
        )

        # 5. Direct Web Searches (Google / YouTube) & Chrome Tabs (offline fallback only; live mode uses Hermes)
        m_yt = re.match(r"^(?:search\s+(?:on\s+)?youtube\s+(?:for\s+)?|youtube\s+search\s+)(.+)$", low) if not live_hermes_active else None
        if m_yt:
            q = m_yt.group(1).strip()
            args_yt = {"action": "search_youtube", "target": q}
            res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_yt, self.ctx)
            self._record_tier1_tool("chrome_control", args_yt, res)
            if _tool_succeeded(res):
                self._set_turn_context(media_query=q, url=str(res.get("url") or f"https://www.youtube.com/results?search_query={quote_plus(q)}"))
                return f"Searching YouTube for {q}."
            if not res.get("blocked"):
                fb_url = f"https://www.youtube.com/results?search_query={quote_plus(q)}"
                res_fb = await asyncio.to_thread(execute_unified_tool, "chrome_control", {"action": "open_url", "target": fb_url}, self.ctx)
                self._record_tier1_tool("chrome_control", {"action": "open_url", "target": fb_url}, res_fb)
                if _tool_succeeded(res_fb):
                    self._set_turn_context(media_query=q, url=str(res_fb.get("url") or fb_url))
                    return f"Opened YouTube search for {q} in your browser."
                return _tool_error_msg(res_fb, _tool_error_msg(res, "Could not search YouTube."))
            return _tool_error_msg(res, "Could not search YouTube.")

        m_google = (
            re.match(r"^(?:google\s+(?:for\s+)?|search\s+(?:the\s+web\s+|on\s+google\s+)?(?:for\s+)?)(.+)$", low)
            if not live_hermes_active
            else None
        )
        if m_google and not any(k in low for k in ("file", "folder", "downloads", "desktop")):
            q = m_google.group(1).strip()
            args_g = {"action": "search_google", "target": q}
            res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_g, self.ctx)
            self._record_tier1_tool("chrome_control", args_g, res)
            if _tool_succeeded(res):
                self._set_turn_context(url=str(res.get("url") or f"https://www.google.com/search?q={quote_plus(q)}"))
                return f"Searching Google for {q}."
            if not res.get("blocked"):
                fb_url = f"https://www.google.com/search?q={quote_plus(q)}"
                res_fb = await asyncio.to_thread(execute_unified_tool, "chrome_control", {"action": "open_url", "target": fb_url}, self.ctx)
                self._record_tier1_tool("chrome_control", {"action": "open_url", "target": fb_url}, res_fb)
                if _tool_succeeded(res_fb):
                    self._set_turn_context(url=str(res_fb.get("url") or fb_url))
                    return f"Opened Google search for {q} in your browser."
                return _tool_error_msg(res_fb, _tool_error_msg(res, "Could not search Google."))
            return _tool_error_msg(res, "Could not search Google.")

        if not live_hermes_active and re.match(r"^(?:list|show)\s+(?:open\s+)?(?:chrome\s+)?tabs$", low):
            args_tabs = {"action": "list_tabs"}
            res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_tabs, self.ctx)
            self._record_tier1_tool("chrome_control", args_tabs, res)
            if not _tool_succeeded(res):
                return _tool_error_msg(res, "Chrome debug port is not active.")
            tabs = res.get("tabs") or []
            titles = ", ".join(t.get("title") or t.get("url") or "tab" for t in tabs[:3])
            return f"You have {res.get('count', len(tabs))} tabs open" + (f", including {titles}." if titles else ".")

        # 6. Touch-2FA Protected Direct PC Commands (runs inside worker thread cleanly!)
        if re.match(r"^(?:lock\s+(?:my\s+)?(?:pc|computer|laptop|screen|workstation)|lock\s+workstation)$", low):
            res = await asyncio.to_thread(execute_unified_tool, "os_lock_workstation", {}, self.ctx)
            self._record_tier1_tool("os_lock_workstation", {}, res)
            return "Locking your PC." if _tool_succeeded(res) else _tool_error_msg(res, "Lock request denied.")

        if not live_hermes_active and re.match(r"^(?:organize|clean\s*up|sort)\s+(?:my\s+)?downloads(?:\s+folder)?$", low):
            res = await asyncio.to_thread(execute_unified_tool, "os_organize_downloads", {}, self.ctx)
            self._record_tier1_tool("os_organize_downloads", {}, res)
            if _tool_succeeded(res):
                return f"Organized {res.get('movedCount', 0)} files in Downloads."
            return _tool_error_msg(res, "Downloads cleanup was denied.")

        # 7. ESP32 Hardware Controls (Timer, Notes, Habits, Widgets, Expressions)
        if self.ctx.esp32_rpc is not None:
            m_timer = re.search(r"(\d+)\s*(?:min|minute|minutes)", low)
            if any(k in low for k in ("pomodoro", "focus timer", "start timer", "timer")):
                mins = int(m_timer.group(1)) if m_timer else 25
                ok = await self._call_esp32_tier1(
                    "start_timer",
                    {"action": "start", "minutes": mins, "navigate": True},
                    "robot_timer",
                )
                if not ok:
                    return "ESP32 robot is not connected right now."
                return f"Starting a {mins} minute focus timer on Lobo."

            m_note = re.match(r"^(?:add|take|save|create)\s+(?:a\s+)?note(?:\s+(?:saying|that|:))?\s+(.+)$", raw, re.IGNORECASE)
            if m_note:
                body = m_note.group(1).strip().rstrip(".")
                ok = await self._call_esp32_tier1(
                    "save_note",
                    {"action": "add", "title": body[:20], "body": body, "navigate": True},
                    "robot_note",
                )
                if not ok:
                    return "ESP32 robot is not connected right now."
                return f"Saved note: {body}."

            m_habit_add = re.match(r"^(?:add|create)\s+(?:a\s+)?habit\s+(.+)$", raw, re.IGNORECASE)
            if m_habit_add:
                title = m_habit_add.group(1).strip().rstrip(".")
                ok = await self._call_esp32_tier1(
                    "habit_manage",
                    {"action": "add", "title": title, "navigate": True},
                    "robot_habit",
                )
                if not ok:
                    return "ESP32 robot is not connected right now."
                return f"Added habit {title}."

            m_habit_done = re.match(r"^(?:complete|finish|check\s+off|tick)\s+(?:habit\s+)?(.+)$", raw, re.IGNORECASE)
            if m_habit_done and any(w in low for w in ("habit", "streak")):
                title = re.sub(r"\bhabit\b", "", m_habit_done.group(1), flags=re.IGNORECASE).strip()
                ok = await self._call_esp32_tier1(
                    "habit_manage",
                    {"action": "complete", "title": title, "navigate": True},
                    "robot_habit",
                )
                if not ok:
                    return "ESP32 robot is not connected right now."
                return f"Marked {title or 'habit'} complete on Lobo."

            for page_kw, page_id in (
                ("clock", "clock"),
                ("weather", "clock"),
                ("notes", "notes"),
                ("habits", "habits"),
                ("monitor", "pc_telemetry"),
                ("telemetry", "pc_telemetry"),
                ("pomodoro", "pomodoro"),
                ("home", "home"),
            ):
                if f"open {page_kw}" in low or f"show {page_kw}" in low:
                    ok = await self._call_esp32_tier1(
                        "navigate_widget",
                        {"pageId": page_id},
                        "robot_widget",
                    )
                    if not ok:
                        return "ESP32 robot is not connected right now."
                    return f"Showing {page_kw} on Lobo."

        # 8b. Capabilities, Scripts, Automations & Workflows direct fast-paths (real verification!)
        if re.match(r"^(?:what\s+can\s+you\s+do|list\s+(?:your\s+)?capabilities|check\s+capabilities|status)$", low):
            cap = build_capability_manifest(self.ctx)
            self._record_tier1_tool("capabilities_status", {}, cap)
            parts = [
                "Desktop harness is online" if cap["desktopHarnessOnline"] else "Desktop harness offline (using native tools)",
                "ESP32 robot linked" if cap["esp32Connected"] else "ESP32 robot not connected",
                "phone companion connected" if cap.get("mobileCompanionConnected") else "phone companion offline",
                "Chrome debug ready" if cap["chromeCdpOpen"] else "Chrome debug closed",
                f"{cap['savedScriptsCount']} saved scripts",
                f"{cap['hostedAutomationsCount']} automations",
            ]
            return "Connected capabilities: " + ", ".join(parts) + "."

        if not live_hermes_active and re.match(r"^(?:list|show)\s+(?:my\s+)?scripts$", low):
            res = await asyncio.to_thread(execute_unified_tool, "script_list", {}, self.ctx)
            self._record_tier1_tool("script_list", {}, res)
            if not _tool_succeeded(res):
                return _tool_error_msg(res, "Could not list scripts.")
            scripts = res.get("scripts") or []
            if not scripts:
                return "You have no saved scripts yet."
            names = ", ".join(str(s.get("name")) for s in scripts[:5])
            return f"You have {len(scripts)} saved scripts: {names}."

        m_run_script = re.match(r"^run\s+script\s+([a-zA-Z0-9_-]+)$", low) if not live_hermes_active else None
        if m_run_script:
            sname = m_run_script.group(1)
            args_sr = {"name": sname}
            res = await asyncio.to_thread(execute_unified_tool, "script_run", args_sr, self.ctx)
            self._record_tier1_tool("script_run", args_sr, res)
            if _tool_succeeded(res) and res.get("verified"):
                out_preview = (res.get("stdout") or "").strip()[:120]
                return f"Script {sname} verified complete." + (f" Output: {out_preview}" if out_preview else "")
            return _tool_error_msg(res, f"Script {sname} did not succeed.")

        # 9. Close / Focus / Open Desktop App or URL (including pronoun follow-ups against 5-turn desktop memory)
        m_close_it = re.match(r"^(?:please\s+)?close\s+(?:it|that|this|the\s+app)$", low)
        if m_close_it:
            recent_app = self._get_recent_context_value("app")
            if not recent_app:
                return "Which app would you like me to close?"
            args_c = {"action": "close", "app_name": recent_app}
            res = await asyncio.to_thread(execute_unified_tool, "desktop_app", args_c, self.ctx)
            self._record_tier1_tool("desktop_app", args_c, res)
            if _tool_succeeded(res):
                return f"Closed {res.get('app', recent_app)}."
            return _tool_error_msg(res, f"Could not close {recent_app}.")

        m_open_again = re.match(
            r"^(?:please\s+)?(?:(?:open|launch|start)\s+(?:it|that)(?:\s+again)?|reopen\s+(?:it|that))$",
            low,
        )
        if m_open_again:
            recent_target = self._get_most_recent_target()
            if recent_target is None:
                return "Which app, website, or file would you like me to open?"
            kind, target_val = recent_target
            if kind == "url":
                args_url = {"action": "open_url", "target": target_val}
                res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_url, self.ctx)
                self._record_tier1_tool("chrome_control", args_url, res)
                if _tool_succeeded(res):
                    self._set_turn_context(url=str(res.get("url") or target_val))
                    return f"Opened {target_val}."
                return _tool_error_msg(res, f"Could not open {target_val}.")
            args_app = {"action": "launch", "app_name": target_val}
            res = await asyncio.to_thread(execute_unified_tool, "desktop_app", args_app, self.ctx)
            self._record_tier1_tool("desktop_app", args_app, res)
            if _tool_succeeded(res):
                self._set_turn_context(app=str(res.get("app") or target_val))
                return f"Opened {res.get('app', target_val)}."
            resolved_url = resolve_quick_url(target_val)
            if resolved_url is not None and not res.get("blocked"):
                label, _url = resolved_url
                args_url = {"action": "open_url", "target": target_val}
                res_url = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_url, self.ctx)
                self._record_tier1_tool("chrome_control", args_url, res_url)
                if _tool_succeeded(res_url):
                    self._set_turn_context(url=str(res_url.get("url") or _url))
                    return f"Opened {label} in your browser."
                return _tool_error_msg(res_url, _tool_error_msg(res, f"Could not open {target_val}."))
            return _tool_error_msg(res, f"Could not open {target_val}.")

        m_close = re.match(r"^(?:please\s+)?close\s+(.+)$", low)
        if m_close and "tab" not in low:
            app_name = m_close.group(1).strip()
            args_c = {"action": "close", "app_name": app_name}
            res = await asyncio.to_thread(execute_unified_tool, "desktop_app", args_c, self.ctx)
            self._record_tier1_tool("desktop_app", args_c, res)
            if _tool_succeeded(res):
                self._set_turn_context(app=str(res.get("app") or app_name))
                return f"Closed {res.get('app', app_name)}."
            return _tool_error_msg(res, f"Could not close {app_name}.")

        m_focus = re.match(r"^(?:focus|switch\s+to)\s+(.+)$", low)
        if m_focus and "tab" not in low:
            app_name = m_focus.group(1).strip()
            args_f = {"action": "focus", "app_name": app_name}
            res = await asyncio.to_thread(execute_unified_tool, "desktop_app", args_f, self.ctx)
            self._record_tier1_tool("desktop_app", args_f, res)
            if _tool_succeeded(res):
                self._set_turn_context(app=str(res.get("app") or app_name))
                return f"Focused {res.get('app', app_name)}."
            return _tool_error_msg(res, f"Could not focus {app_name}.")

        m_open = _OPEN_CMD_RE.match(re.sub(r"[?!.,]+$", "", raw).strip())
        if m_open:
            target = m_open.group(1).strip()
            target = re.sub(r"^(?:the|my|app|website|site)\s+", "", target, flags=re.IGNORECASE).strip()
            if target and not _OPEN_QUALIFIER_RE.search(target):
                t_low = target.lower()
                app_map = WINDOWS_APP_BINARIES if sys.platform == "win32" else APP_BINARIES
                resolved_url = resolve_quick_url(target)
                if t_low in app_map or t_low in APP_BINARIES:
                    args_app = {"action": "launch", "app_name": t_low}
                    res = await asyncio.to_thread(execute_unified_tool, "desktop_app", args_app, self.ctx)
                    self._record_tier1_tool("desktop_app", args_app, res)
                    if _tool_succeeded(res):
                        self._set_turn_context(app=str(res.get("app") or t_low))
                        return f"Opened {res.get('app', target)}."
                    # Retry with a different strategy (browser URL fallback) if native launch failed
                    if resolved_url is not None and not res.get("blocked"):
                        label, _url = resolved_url
                        args_url = {"action": "open_url", "target": target}
                        res_url = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_url, self.ctx)
                        self._record_tier1_tool("chrome_control", args_url, res_url)
                        if _tool_succeeded(res_url):
                            self._set_turn_context(url=str(res_url.get("url") or _url))
                            return f"Opened {label} in your browser."
                        return _tool_error_msg(res_url, _tool_error_msg(res, f"Could not verify opening {target}."))
                    return _tool_error_msg(res, f"Could not verify opening {target}.")

                if resolved_url is not None:
                    label, _url = resolved_url
                    args_url = {"action": "open_url", "target": target}
                    res = await asyncio.to_thread(execute_unified_tool, "chrome_control", args_url, self.ctx)
                    self._record_tier1_tool("chrome_control", args_url, res)
                    if _tool_succeeded(res):
                        self._set_turn_context(url=str(res.get("url") or _url))
                        return f"Opened {label}."
                    return _tool_error_msg(res, f"Could not open {label}.")

        return None

    def _record_turn(self, user_text: str, reply: str) -> None:
        self._history.append({"role": "user", "content": user_text})
        self._history.append({"role": "assistant", "content": reply})
        if len(self._history) > 12:
            self._history = self._history[-12:]
        turn_entry: dict[str, Any] = {
            "ts": time.monotonic(),
            "user_text": user_text,
            "reply": reply,
            "app": self._pending_turn_ctx.get("app", ""),
            "url": self._pending_turn_ctx.get("url", ""),
            "media_query": self._pending_turn_ctx.get("media_query", ""),
            "file_path": self._pending_turn_ctx.get("file_path", ""),
        }
        self._recent_turns.append(turn_entry)
        self._pending_turn_ctx = {}

    def _resolve_llm_endpoints(self) -> list[dict[str, str]]:
        """Ordered LLM backends: Explicit NVIDIA / Gemini / OpenRouter / OpenAI, then built-in default NVIDIA."""
        endpoints: list[dict[str, str]] = []

        nvidia_env = (os.getenv("NVIDIA_API_KEY") or "").strip()
        if nvidia_env:
            nv_primary = os.getenv("NVIDIA_MODEL", DEFAULT_NVIDIA_MODEL)
            for nv_mod in dict.fromkeys(
                [
                    nv_primary,
                    "nvidia/nemotron-3-ultra-550b-a55b",
                    "minimaxai/minimax-m3.1-flash",
                    "nvidia/nemotron-3.5-bolt-e4b",
                ]
            ):
                endpoints.append(
                    {
                        "provider": "nvidia",
                        "url": os.getenv("NVIDIA_BASE_URL", DEFAULT_NVIDIA_CHAT_URL),
                        "key": nvidia_env,
                        "model": nv_mod,
                    }
                )

        gemini_key = (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()
        if gemini_key:
            endpoints.append(
                {
                    "provider": "gemini",
                    "url": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                    "key": gemini_key,
                    "model": os.getenv("GEMINI_MODEL", "gemini-2.5-flash"),
                }
            )

        openrouter_key = (os.getenv("OPENROUTER_API_KEY") or "").strip()
        if openrouter_key:
            endpoints.append(
                {
                    "provider": "openrouter",
                    "url": "https://openrouter.ai/api/v1/chat/completions",
                    "key": openrouter_key,
                    "model": os.getenv("OPENROUTER_MODEL", "nvidia/nemotron-3.5-lightning:free"),
                }
            )

        openai_key = (os.getenv("OPENAI_API_KEY") or "").strip()
        if openai_key:
            endpoints.append(
                {
                    "provider": "openai",
                    "url": "https://api.openai.com/v1/chat/completions",
                    "key": openai_key,
                    "model": os.getenv("OPENAI_MODEL", "gpt-4o-mini"),
                }
            )

        pref = (os.getenv("LLM_PROVIDER") or "").strip().lower()
        enable_local = os.getenv("ENABLE_LOCAL_OLLAMA", "").strip().lower() in ("1", "true", "yes")
        # Do not create an unauthenticated or fake-key cloud endpoint. The
        # caller reports that a provider key is required and may still use an
        # explicitly enabled local Ollama backend.
        if pref == "ollama" or enable_local or not endpoints:
            ollama_host = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
            ollama_model = os.getenv("OLLAMA_MODEL", "").strip()
            if not ollama_model:
                now_mono = time.monotonic()
                cached = self._ollama_probe_cache.get(ollama_host)
                if cached is not None:
                    cached_ts, cached_model = cached
                    ttl = 30.0 if cached_model else 15.0
                    if (now_mono - cached_ts) < ttl:
                        ollama_model = cached_model
                if not ollama_model and (cached is None or (now_mono - cached[0]) >= (30.0 if cached[1] else 15.0)):
                    try:
                        with urllib.request.urlopen(f"{ollama_host}/api/tags", timeout=0.25) as resp:
                            tags = json.loads(resp.read().decode("utf-8", errors="replace"))
                            models = tags.get("models") or []
                            if models:
                                ollama_model = str(models[0].get("name") or "")
                    except Exception:
                        ollama_model = ""
                    self._ollama_probe_cache[ollama_host] = (now_mono, ollama_model)
            if ollama_model:
                endpoints.append(
                    {
                        "provider": "ollama",
                        "url": f"{ollama_host}/v1/chat/completions",
                        "key": "ollama",
                        "model": ollama_model,
                    }
                )

        if pref:
            endpoints.sort(key=lambda e: 0 if e["provider"] == pref else 1)
        return endpoints

    def _post_chat_completion(
        self,
        endpoint: dict[str, str],
        messages: list[dict[str, Any]],
        *,
        tools: Optional[list[dict[str, Any]]] = None,
        max_tokens: int = 1024,
    ) -> dict[str, Any]:
        payload_obj: dict[str, Any] = {
            "model": endpoint["model"],
            "messages": messages,
            "max_tokens": max_tokens,
        }
        if endpoint.get("provider") == "nvidia":
            payload_obj["chat_template_kwargs"] = {"enable_thinking": False}
        if tools:
            payload_obj["tools"] = tools
            payload_obj["tool_choice"] = "auto"

        headers = {"Content-Type": "application/json"}
        if endpoint["key"] and endpoint["key"] != "ollama":
            headers["Authorization"] = f"Bearer {endpoint['key']}"

        try:
            default_t = "8.0" if tools is None else "12.0"
            llm_timeout = max(3.0, float(os.getenv("LOBO_LLM_TIMEOUT_SEC", default_t)))
        except Exception:
            llm_timeout = 8.0 if tools is None else 12.0

        req = urllib.request.Request(
            endpoint["url"],
            data=json.dumps(payload_obj).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=llm_timeout) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as err:
            # Retry if model rejected `chat_template_kwargs` or `tools` schema
            if err.code == 400 and (tools or "chat_template_kwargs" in payload_obj):
                payload_obj.pop("chat_template_kwargs", None)
                if tools:
                    payload_obj.pop("tools", None)
                    payload_obj.pop("tool_choice", None)
                    retry_msgs = list(messages)
                    retry_msgs.append(
                        {
                            "role": "system",
                            "content": 'Tool schemas disabled on retry: reply ONLY with {"tool":"<name>","args":{...}} if calling a tool, or plain spoken text otherwise.',
                        }
                    )
                    payload_obj["messages"] = retry_msgs
                req2 = urllib.request.Request(
                    endpoint["url"],
                    data=json.dumps(payload_obj).encode("utf-8"),
                    headers=headers,
                    method="POST",
                )
                with urllib.request.urlopen(req2, timeout=llm_timeout) as resp2:
                    return json.loads(resp2.read().decode("utf-8", errors="replace"))
            raise

    def _ask_light_chat_sync(self, prompt: str) -> str:
        endpoints = self._resolve_llm_endpoints()
        if not endpoints:
            return self._offline_help_reply()

        sys_prompt = (
            "You are LOBO, a friendly desktop robot assistant. "
            "Reply in 1 to 2 short plain spoken sentences with zero Markdown, asterisks, or code blocks."
        )
        msgs: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}, *self._history[-6:], {"role": "user", "content": prompt}]

        try:
            light_tokens = max(256, min(2048, int(os.getenv("LOBO_LIGHT_MAX_TOKENS", "1024"))))
        except Exception:
            light_tokens = 1024

        for ep in endpoints:
            try:
                data = self._post_chat_completion(ep, msgs, tools=None, max_tokens=light_tokens)
                choices = data.get("choices") or []
                if choices:
                    raw = str(((choices[0] or {}).get("message") or {}).get("content") or "")
                    content = re.sub(r"<think>[\s\S]*?</think>", "", raw, flags=re.IGNORECASE).strip()
                    if content:
                        self._record_turn(prompt, content)
                        return content
            except Exception as exc:
                logger.warning("Light chat failed on %s: %s", ep["provider"], exc)
        return self._offline_help_reply()

    def _emit_hud_step(self, detail: str) -> None:
        if self.ctx.esp32_rpc is None:
            return
        try:
            _dispatch_esp32_rpc_sync(
                self.ctx,
                "voice.state",
                {"state": "THINKING", "detail": detail[:24]},
                timeout=1.5,
            )
        except Exception:
            pass

    def _chat_with_midtask_failover(
        self,
        endpoints: list[dict[str, str]],
        ep_state: dict[str, int],
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        max_tokens: int = 4096,
        prompt: str = "",
    ) -> Optional[dict[str, Any]]:
        """Invoke LLM at ANY step with seamless failover across remaining endpoints."""
        total = len(endpoints)
        start_idx = ep_state.get("idx", 0) % max(1, total)
        for offset in range(total):
            idx = (start_idx + offset) % total
            ep = endpoints[idx]
            prov = str(ep.get("provider") or "").strip().lower()
            ep_tools = (
                select_tools_for_prompt(prompt, provider=prov, compact_for_local=(prov == "ollama"))
                if prompt
                else tools
            )
            try:
                data = self._post_chat_completion(ep, messages, tools=ep_tools, max_tokens=max_tokens)
                ep_state["idx"] = idx
                return data
            except Exception as exc:
                logger.warning("Agentic step failed on %s: %s", ep.get("provider", "llm"), exc)
        return None

    def _resume_pending_session_sync(self, user_answer: str) -> str:
        session = self._pending_session
        self._pending_session = None
        if session is None:
            return self._run_agentic_loop_sync(user_answer)

        endpoints = self._resolve_llm_endpoints()
        if not endpoints:
            return self._offline_help_reply()

        messages = list(session.messages)
        # Attach user answer directly onto the pending ask_user tool call if present
        last_msg = messages[-1] if messages else {}
        if isinstance(last_msg, dict) and last_msg.get("role") == "tool" and last_msg.get("name") == "ask_user":
            messages.append({"role": "user", "content": f"Clarification from user: {user_answer}. Continue and complete your active plan."})
        else:
            messages.append({"role": "user", "content": user_answer})

        primary_prov = str(endpoints[0].get("provider") or "").strip().lower()
        return self._execute_agent_loop_core(
            prompt=session.original_prompt,
            endpoints=endpoints,
            messages=messages,
            tool_defs=select_tools_for_prompt(
                session.original_prompt,
                provider=primary_prov,
                compact_for_local=(primary_prov == "ollama"),
            ),
            executed=list(session.executed),
            plan_state=session.plan,
            max_steps=max(4, min(MAX_TOOL_ITERATIONS, session.remaining_iterations)),
        )

    def _ensure_hermes_harness(self) -> Any:
        if self._hermes_harness is None:
            from hermes_desktop_harness import HermesDesktopHarness, HermesTurnBridgeContext

            self._hermes_harness = HermesDesktopHarness(
                context=HermesTurnBridgeContext(
                    harness_http_url=self.ctx.harness_http_url,
                    harness_http_token=self.ctx.harness_http_token,
                    esp32_rpc=self.ctx.esp32_rpc,
                    consent_gate=self.ctx.consent_gate,
                    event_loop=self.ctx.loop,
                    scripts_dir=self.ctx.scripts_dir,
                    learnings_path=self.ctx.learnings_path,
                    undo_dir=self.ctx.undo_dir,
                )
            )
        else:
            # Keep live event loop / cancel_event synchronized across turns
            self._hermes_harness.context.event_loop = self.ctx.loop
            self._hermes_harness.context.esp32_rpc = self.ctx.esp32_rpc
            self._hermes_harness.context.consent_gate = self.ctx.consent_gate
        return self._hermes_harness

    def run_hermes_detailed_sync(self, prompt: str, *, reset_history: bool = False) -> dict[str, Any]:
        """Run a full desktop goal directly on cloned Hermes Agent and return structured outcome."""
        endpoints = self._resolve_llm_endpoints()
        hermes_eps = [
            {
                "provider": str(ep.get("provider") or "auto"),
                "base_url": re.sub(r"/chat/completions/?$", "", str(ep.get("url") or "").strip()),
                "api_key": str(ep.get("key") or "ollama"),
                "model": str(ep.get("model") or ""),
            }
            for ep in endpoints
            if ep.get("url")
        ]
        harness = self._ensure_hermes_harness()
        run_res = harness.run_task(
            prompt,
            cancel_event=self.ctx.cancel_event,
            endpoints=hermes_eps,
            reset_history=reset_history,
        )
        self.last_executed_tools = list(run_res.executed_tools)
        self.last_route = "agent"
        self.last_emotion_id = 1 if run_res.ok else 4
        return run_res.to_dict()

    def _run_hermes_harness_sync(self, prompt: str, endpoints: Optional[list[dict[str, str]]] = None) -> str:
        hermes_eps = [
            {
                "provider": str(ep.get("provider") or "auto"),
                "base_url": re.sub(r"/chat/completions/?$", "", str(ep.get("url") or "").strip()),
                "api_key": str(ep.get("key") or "ollama"),
                "model": str(ep.get("model") or ""),
            }
            for ep in (endpoints if endpoints is not None else self._resolve_llm_endpoints())
            if ep.get("url")
        ]
        harness = self._ensure_hermes_harness()
        run_res = harness.run_task(prompt, cancel_event=self.ctx.cancel_event, endpoints=hermes_eps)
        self.last_executed_tools = list(run_res.executed_tools)
        self.last_route = "agent"
        self.last_emotion_id = 1 if run_res.ok else 4
        reply = run_res.spoken_reply or run_res.final_response
        self._record_turn(prompt, reply)
        return reply

    def _run_agentic_loop_sync(self, prompt: str) -> str:
        endpoints = self._resolve_llm_endpoints()
        if not endpoints:
            return self._offline_help_reply()

        use_hermes = (
            "_post_chat_completion" not in self.__dict__
            and os.getenv("LOBO_USE_HERMES_HARNESS", "1").strip().lower() not in ("0", "false", "no")
        )
        if use_hermes:
            return self._run_hermes_harness_sync(prompt, endpoints=endpoints)

        primary_prov = str(endpoints[0].get("provider") or "").strip().lower()
        tool_defs = select_tools_for_prompt(
            prompt,
            provider=primary_prov,
            compact_for_local=(primary_prov == "ollama"),
        )
        tool_names = [t["function"]["name"] for t in tool_defs]
        cap = build_capability_manifest(self.ctx)
        learnings_ctx = get_learnings_store(self.ctx).format_prompt_context(prompt)

        sys_prompt = (
            "You are LOBO, an autonomous Windows 11 + Android Companion + ESP32-S3 agent sitting in your full connected suit.\n"
            f"Live state: desktopHarness={'online' if cap['desktopHarnessOnline'] else 'native_fallback'}, "
            f"esp32={'connected' if cap['esp32Connected'] else 'disconnected'}, "
            f"mobileCompanion={'connected' if cap['mobileCompanionConnected'] else 'disconnected'}, "
            f"chromeCdp9222={'open' if cap['chromeCdpOpen'] else 'closed'}, "
            f"winUIA={'ready' if cap.get('windowsUiAutomation') else 'unavailable'}, "
            f"savedScripts={cap['savedScriptsCount']}, automations={cap['hostedAutomationsCount']}.\n"
            f"Available dynamic tools: {', '.join(tool_names)}.\n"
            + (f"\n{learnings_ctx}\n" if learnings_ctx else "")
            + "\nAutonomous Reasoning & Honesty Rules:\n"
            "1. For complex or multi-step goals, call `task_plan` (action='declare') FIRST to decompose subgoals, "
            "predict your `predictedOutcome`, and define your `verificationCheck`, choosing tools dynamically.\n"
            "2. Before multi-step file edits, scripts, or PowerShell runs, call `plan_approve_2fa` ONCE with your needed tools "
            "(for example ['file_write','script_create','script_run','run_powershell']) so one physical tap covers the plan.\n"
            "3. Choose the FASTEST reliable tool for the job: direct typed tools (`desktop_app`, `browser_open`, `system_info`, `file_*`, `web_fetch`, `mobile_action`) first; "
            "`run_powershell` for fast shell/CLI tasks; `script_create` + `script_run`/`script_run_async` (poll with `script_job_status(waitSeconds=5)`) for heavy multi-step logic; "
            "`win_ui`/`browser_action` ONLY when interactive GUI control is genuinely needed.\n"
            "4. If an approach fails or errors, diagnose WHY and dynamically pivot to another strategy. Use `undo_action` if an intermediate file edit needs rollback.\n"
            "5. If missing critical input (filename, target app, choice), call `ask_user` instead of guessing; your plan will resume once answered.\n"
            "6. BEFORE saying done, verify EVERY subgoal (`task_plan` update) and compare observed tool outputs against your `predictedOutcome`. "
            "NEVER say done unless verified (`ok=true` and `verified=true`). Optionally call `learnings_record` when you discover a useful fix.\n"
            "7. Final spoken response: 1 to 2 short plain spoken sentences with ZERO Markdown, asterisks, raw file paths, or code."
        )

        messages: list[dict[str, Any]] = [
            {"role": "system", "content": sys_prompt},
            *self._history[-6:],
            {"role": "user", "content": prompt},
        ]

        return self._execute_agent_loop_core(
            prompt=prompt,
            endpoints=endpoints,
            messages=messages,
            tool_defs=tool_defs,
            executed=[],
            plan_state=None,
            max_steps=MAX_TOOL_ITERATIONS,
        )

    @staticmethod
    def _trim_agent_messages(messages: list[dict[str, Any]], max_tail: int = 18) -> list[dict[str, Any]]:
        """Compact long agent histories while keeping system prompt and intact assistant/tool boundaries."""
        if len(messages) <= max_tail + 1:
            return messages
        head = [messages[0]]
        start = max(1, len(messages) - max_tail)
        while start < len(messages) and messages[start].get("role") == "tool":
            start += 1
        if start <= 1:
            return messages
        return head + [
            {"role": "system", "content": f"[{start - 1} earlier intermediate turns omitted for context budget]"}
        ] + messages[start:]

    def _execute_agent_loop_core(
        self,
        *,
        prompt: str,
        endpoints: list[dict[str, str]],
        messages: list[dict[str, Any]],
        tool_defs: list[dict[str, Any]],
        executed: list[dict[str, Any]],
        plan_state: Optional[PlanState],
        max_steps: int,
    ) -> str:
        ep_state: dict[str, int] = {"idx": 0}
        loop_detector = LoopDetector()
        store = get_learnings_store(self.ctx)
        self.ctx.active_plan_id = plan_state.plan_id if plan_state else None
        premature_finish_nudged = False
        try:
            agent_max_tokens = max(1024, int(os.getenv("LOBO_AGENT_MAX_TOKENS", "4096")))
        except Exception:
            agent_max_tokens = 4096

        try:
            route_deadline_sec = max(5.0, float(os.getenv("LOBO_ROUTE_DEADLINE_SEC", "28.0")))
        except Exception:
            route_deadline_sec = 28.0
        route_deadline = time.monotonic() + route_deadline_sec

        try:
            for step in range(max_steps):
                if self.ctx.cancel_event is not None and self.ctx.cancel_event.is_set():
                    self.last_executed_tools = executed
                    return "Stopped."
                if step > 0 and time.monotonic() >= route_deadline:
                    logger.warning("Agentic route hit interactive deadline (%.1fs) at step %d", route_deadline_sec, step)
                    break

                req_messages = self._trim_agent_messages(messages)
                data = self._chat_with_midtask_failover(
                    endpoints, ep_state, req_messages, tool_defs, max_tokens=agent_max_tokens, prompt=prompt
                )
                if data is None:
                    break

                choice = (data.get("choices") or [{}])[0] or {}
                finish_reason = str(choice.get("finish_reason") or "").strip().lower()
                msg = choice.get("message") or {}
                tool_calls = msg.get("tool_calls") or []
                raw_content = str(msg.get("content") or "").strip()

                # Support JSON fallback tool-call if smaller local Ollama model didn't emit native `tool_calls`
                if not tool_calls and raw_content.startswith("{") and '"tool"' in raw_content:
                    try:
                        parsed = _extract_json_object(raw_content)
                        if parsed.get("tool"):
                            tool_calls = [
                                {
                                    "id": f"call_json_{step}",
                                    "type": "function",
                                    "function": {
                                        "name": str(parsed["tool"]),
                                        "arguments": json.dumps(parsed.get("args") or {}),
                                    },
                                }
                            ]
                    except Exception:
                        pass

                if not tool_calls:
                    # Predicted-vs-Observed gate: do not accept premature finish while subgoals remain open
                    if (
                        plan_state is not None
                        and plan_state.incomplete_subgoals()
                        and not premature_finish_nudged
                        and step < max_steps - 1
                        and not any(e.get("blocked") for e in executed)
                    ):
                        premature_finish_nudged = True
                        pending_titles = ", ".join(sg.title for sg in plan_state.incomplete_subgoals()[:3])
                        messages.append({"role": "assistant", "content": raw_content})
                        messages.append(
                            {
                                "role": "system",
                                "content": (
                                    f"VERIFICATION CHECK: You declared predictedOutcome='{plan_state.predicted_outcome}', "
                                    f"but subgoals [{pending_titles}] are still not marked done/pivoted. "
                                    "Execute your remaining checks, update `task_plan`, or explain accurately what could not complete."
                                ),
                            }
                        )
                        continue

                    reply = self._apply_truthfulness_guard(prompt, raw_content, executed, plan_state)
                    self.last_executed_tools = executed
                    self.last_plan = plan_state

                    ok_tools = [e["tool"] for e in executed if e.get("ok") and e.get("verified")]
                    has_fail = any(not (e.get("ok") and e.get("verified", True)) for e in executed)
                    if ok_tools and not has_fail:
                        note = plan_state.predicted_outcome if plan_state else reply[:140]
                        store.record_success_pattern(prompt, ok_tools, note)

                    self._record_turn(prompt, reply)
                    return reply

                messages.append(
                    {
                        "role": "assistant",
                        "content": raw_content or None,
                        "tool_calls": tool_calls,
                    }
                )

                for idx, tc in enumerate(tool_calls):
                    if self.ctx.cancel_event is not None and self.ctx.cancel_event.is_set():
                        self.last_executed_tools = executed
                        return "Stopped."

                    fn = tc.get("function") or {}
                    t_name = str(fn.get("name") or "").strip()
                    raw_args = fn.get("arguments") or "{}"
                    try:
                        parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                        if not isinstance(parsed_args, dict):
                            raise ValueError("Tool arguments JSON must be an object.")
                        t_args = parsed_args
                    except Exception as json_err:
                        err_msg = (
                            f"Malformed or truncated tool arguments for {t_name} ({json_err})"
                            + (f" [finish_reason={finish_reason}]" if finish_reason else "")
                            + ". Keep arguments valid JSON or split large payloads."
                        )
                        executed.append(
                            {"tool": t_name, "args": {}, "ok": False, "verified": False, "blocked": False, "error": err_msg}
                        )
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": str(tc.get("id") or f"call_{step}_{idx}"),
                                "name": t_name,
                                "content": json.dumps({"ok": False, "verified": False, "error": err_msg}),
                            }
                        )
                        nudge = loop_detector.record(t_name, {"_malformed": True}, ok=False, error=err_msg)
                        if nudge:
                            messages.append({"role": "system", "content": nudge})
                        continue

                    if t_name == "task_plan":
                        act = str(t_args.get("action") or ("update" if t_args.get("subgoalId") else "declare")).lower()
                        if act == "declare" or plan_state is None:
                            pid = str(self.ctx.active_plan_id or "").strip() or f"plan_{int(time.time()) % 100000}"
                            raw_sgs = t_args.get("subgoals") or []
                            sgs: list[SubGoal] = []
                            for s_idx, item in enumerate(raw_sgs):
                                if isinstance(item, dict):
                                    sgs.append(
                                        SubGoal(
                                            id=str(item.get("id") or f"sg_{s_idx + 1}"),
                                            title=str(item.get("title") or item.get("name") or f"Step {s_idx + 1}"),
                                            status=str(item.get("status") or "pending"),
                                        )
                                    )
                                else:
                                    sgs.append(SubGoal(id=f"sg_{s_idx + 1}", title=str(item)))
                            plan_state = PlanState(
                                plan_id=pid,
                                goal=str(t_args.get("goal") or prompt[:120]),
                                predicted_outcome=str(t_args.get("predictedOutcome") or "Goal completed cleanly."),
                                verification_check=str(t_args.get("verificationCheck") or "Verify tool outputs."),
                                subgoals=sgs,
                            )
                            self.ctx.active_plan_id = pid
                            self._emit_hud_step(f"Plan: {plan_state.goal[:18]}")
                        if t_args.get("subgoalId") and plan_state is not None:
                            plan_state.update_subgoal(
                                str(t_args.get("subgoalId")),
                                str(t_args.get("status") or "done"),
                                str(t_args.get("evidence") or ""),
                            )
                            done_c, tot_c = plan_state.progress_counts()
                            self._emit_hud_step(f"{done_c}/{tot_c}: {str(t_args.get('subgoalId'))[:16]}")

                        plan_out = {
                            "ok": True,
                            "verified": True,
                            "planId": plan_state.plan_id,
                            "summary": plan_state.to_prompt_summary(),
                        }
                        executed.append({"tool": "task_plan", "args": t_args, "ok": True, "verified": True, "blocked": False, "error": ""})
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": str(tc.get("id") or f"call_{step}_{idx}"),
                                "name": "task_plan",
                                "content": json.dumps(plan_out)[:1600],
                            }
                        )
                        continue

                    if len(executed) > 0:
                        self._emit_hud_step(f"Step {step + 1}: {t_name[:15]}")

                    result = execute_unified_tool(t_name, t_args, self.ctx)
                    if result.get("cancelled"):
                        self.last_executed_tools = executed
                        return "Stopped."

                    if result.get("needsInput") and result.get("question"):
                        q_text = str(result["question"])
                        tool_msg = {
                            "role": "tool",
                            "tool_call_id": str(tc.get("id") or f"call_{step}_{idx}"),
                            "name": t_name,
                            "content": json.dumps(result, default=str),
                        }
                        self._pending_session = PendingPlanSession(
                            original_prompt=prompt,
                            question=q_text,
                            messages=[*messages, tool_msg],
                            executed=list(executed),
                            plan=plan_state,
                            remaining_iterations=max(4, max_steps - step - 1),
                        )
                        self.last_executed_tools = executed
                        self.last_plan = plan_state
                        self._record_turn(prompt, q_text)
                        return q_text

                    ok = _tool_succeeded(result)
                    err_str = _tool_error_msg(result, "") if not ok else ""
                    if ok and isinstance(result, dict):
                        if t_name in ("desktop_app", "os_app_control"):
                            app_val = str(result.get("app") or t_args.get("app_name") or t_args.get("appName") or "").strip()
                            if app_val:
                                self._set_turn_context(app=app_val)
                        elif t_name in ("chrome_control", "browser_open", "os_open_url"):
                            url_val = str(result.get("url") or t_args.get("url") or t_args.get("target") or "").strip()
                            if url_val.startswith("http"):
                                self._set_turn_context(url=url_val)
                            if t_args.get("action") in ("search_youtube", "search_google") and t_args.get("target"):
                                self._set_turn_context(media_query=str(t_args["target"]))
                        elif t_name in ("file_write", "file_read"):
                            fp_val = str(result.get("path") or t_args.get("path") or "").strip()
                            if fp_val:
                                self._set_turn_context(file_path=fp_val)
                    if not ok and err_str and not (isinstance(result, dict) and result.get("blocked")):
                        store.record_pitfall(t_name, err_str)

                    executed.append(
                        {
                            "tool": t_name,
                            "args": t_args,
                            "ok": ok,
                            "verified": bool(result.get("verified", ok)) if isinstance(result, dict) else False,
                            "blocked": bool(result.get("blocked")) if isinstance(result, dict) else False,
                            "error": err_str,
                        }
                    )

                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": str(tc.get("id") or f"call_{step}_{idx}"),
                            "name": t_name,
                            "content": json.dumps(result, default=str)[:1600],
                        }
                    )

                    nudge = loop_detector.record(t_name, t_args, ok=ok, error=err_str)
                    if nudge:
                        messages.append({"role": "system", "content": nudge})

            self.last_executed_tools = executed
            self.last_plan = plan_state
            if executed:
                unrecovered = self._find_unrecovered_failures(executed, plan_state)
                last_ok = [e["tool"] for e in executed if e["ok"] and e["verified"] and e["tool"] != "task_plan"]
                last_blocked = [e for e in executed if e.get("blocked")]
                if last_blocked:
                    return "Action cancelled because Touch 2FA was denied or unavailable."
                if unrecovered and not last_ok:
                    return f"Could not complete {unrecovered[-1]['tool']}: {unrecovered[-1].get('error') or 'execution failed'}."
                if unrecovered and last_ok:
                    return (
                        f"Partially verified ({', '.join(last_ok[-2:])}), but "
                        f"{unrecovered[-1]['tool']} failed: {unrecovered[-1].get('error') or 'execution failed'}."
                    )
                if last_ok:
                    if plan_state and plan_state.incomplete_subgoals():
                        return f"Partially verified ({', '.join(last_ok[-2:])}), but remaining steps did not finish within limit."
                    return f"Verified complete: {', '.join(last_ok[-2:])}."
            return self._offline_help_reply()
        finally:
            self.ctx.active_plan_id = None

    @staticmethod
    def _find_unrecovered_failures(
        executed: list[dict[str, Any]],
        plan_state: Optional[PlanState] = None,
    ) -> list[dict[str, Any]]:
        """Identify failed tool executions not superseded by a later verified success."""
        meta_tools = {"task_plan", "capabilities_status", "ask_user", "learnings_record"}
        non_meta = [e for e in executed if e.get("tool") not in meta_tools]
        plan_completed_pivot = (
            plan_state is not None
            and not plan_state.incomplete_subgoals()
            and any(
                str(getattr(sg, "status", "") or "").lower() == "pivoted"
                or bool(str(getattr(sg, "evidence", "") or "").strip())
                for sg in plan_state.subgoals
            )
            and bool(non_meta)
            and bool(non_meta[-1].get("ok"))
            and bool(non_meta[-1].get("verified", True))
            and not non_meta[-1].get("blocked")
        )
        unrecovered: list[dict[str, Any]] = []
        for idx, entry in enumerate(non_meta):
            entry_ok = (
                bool(entry.get("ok"))
                and bool(entry.get("verified", True))
                and not entry.get("blocked")
            )
            if entry_ok:
                continue
            tool_name = entry.get("tool")
            later_same_ok = any(
                later.get("tool") == tool_name
                and bool(later.get("ok"))
                and bool(later.get("verified", True))
                and not later.get("blocked")
                for later in non_meta[idx + 1 :]
            )
            if later_same_ok:
                continue
            if plan_completed_pivot and idx < len(non_meta) - 1:
                continue
            unrecovered.append(entry)
        return unrecovered

    def _apply_truthfulness_guard(
        self,
        prompt: str,
        reply: str,
        executed: list[dict[str, Any]],
        plan_state: Optional[PlanState] = None,
    ) -> str:
        out = (reply or "").strip()
        if any(e.get("blocked") for e in executed) and "denied" not in out.lower() and "blocked" not in out.lower():
            return "Action blocked or denied by Touch 2FA."

        unrecovered_failures = self._find_unrecovered_failures(executed, plan_state)
        ok_non_plan_tools = [
            str(e.get("tool"))
            for e in executed
            if e.get("tool") not in ("task_plan", "capabilities_status", "ask_user", "learnings_record")
            and e.get("ok")
            and e.get("verified", True)
            and not e.get("blocked")
        ]
        honest_markers = (
            "fail",
            "could not",
            "unable",
            "error",
            "denied",
            "blocked",
            "not connected",
            "offline",
            "partial",
            "incomplete",
            "warning",
        )
        sanitized_out = re.sub(
            r"\b(?:no|zero|without(?:\s+any)?)\s+(?:errors?|failures?)\b",
            "",
            out.lower(),
        )
        claims_full_success = any(
            phrase in sanitized_out for phrase in ("all done", "everything succeeded", "all set")
        )
        if unrecovered_failures and (claims_full_success or not any(w in sanitized_out for w in honest_markers)):
            failed_summary = "; ".join(
                f"{f.get('tool')} ({f.get('error') or 'verification failed'})"
                for f in unrecovered_failures[:2]
            )
            if ok_non_plan_tools:
                completed_str = ", ".join(dict.fromkeys(ok_non_plan_tools))
                return (
                    f"Warning: Partial completion only — completed {completed_str}, "
                    f"but {failed_summary} failed."
                )
            return f"Warning: Task could not be verified complete ({failed_summary})."

        if plan_state is not None and plan_state.incomplete_subgoals() and not any(
            w in out.lower() for w in ("incomplete", "partial", "could not", "failed", "remaining", "blocked")
        ):
            rem = ", ".join(sg.title for sg in plan_state.incomplete_subgoals()[:2])
            return f"Partial progress only: still unverified on {rem}."

        wrote_ok = any(e.get("ok") and e.get("verified") and e.get("tool") in ("file_write", "script_create") for e in executed)
        if re.search(r"\b(?:create|write|save)\b.*\b(?:file|script|document|markdown|readme)\b", prompt, re.IGNORECASE):
            if not wrote_ok and not any(w in out.lower() for w in ("could not", "blocked", "denied", "warning:", "need", "which")):
                return "Warning: The file or script was not verified on disk."
        return out or self._offline_help_reply()

    def _offline_help_reply(self) -> str:
        return (
            "Offline voice engine is listening. I can check the time, CPU and memory, "
            "open or focus apps, control music, manage timers and notes, or start local Ollama for full agent chat."
        )

    # Keep backwards compatibility with tests calling `_ask_llm_sync`
    def _ask_llm_sync(self, prompt: str) -> str:
        return self._run_agentic_loop_sync(prompt)
