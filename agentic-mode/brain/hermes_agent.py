"""3-Tier Token-Saving Router + Dynamic-Tool Blank-Slate Hermes Agent for LOBO.

Tiers:
  Tier 1 (Local Fast-Path, 0 API tokens):
      - Date, time, battery, CPU/RAM status.
      - Direct app/URL opens (`open chrome`, `open youtube`, `open terminal`, `open files`, etc.).
      - Ubuntu media/volume controls (`volume up/down`, `mute`, `pause/play`, `next track`).
  Tier 2 (Lightweight Chat, <200 input tokens, ZERO tool schemas):
      - Single OpenAI-compatible completion with 22-word system prompt, max_tokens=200,
        sliding window of last 4 message pairs (8 messages), max_retries=0.
  Tier 3 (Dynamic-Tool Agentic Mode, max_iterations=10, history <= 6 msgs):
      - Loads ONLY the minimal tool subset needed per turn:
          * files   -> write_file, read_file, patch
          * browser -> chrome_control, desktop_app
          * system  -> full Blank-Slate + desktop toolset
      - Enforces ConsentGate physical 2FA, tracks executed tools, prefixes step-limit exits
        with "Task incomplete (step limit reached): ", and prevents hallucinated file/tab saves.
"""

from __future__ import annotations

import datetime as _dt
import json
import logging
import os
import re
import sys
import threading
from pathlib import Path

_VENDOR_HERMES = Path(__file__).resolve().parents[2] / "vendor" / "hermes-agent"
if _VENDOR_HERMES.is_dir():
    _vh = str(_VENDOR_HERMES)
    if sys.path[0:1] != [_vh]:
        if _vh in sys.path:
            sys.path.remove(_vh)
        sys.path.insert(0, _vh)
    _tools_ns = sys.modules.get("tools")
    if _tools_ns is not None and not hasattr(_tools_ns, "__file__"):
        for _k in list(sys.modules):
            if _k == "tools" or _k.startswith("tools."):
                del sys.modules[_k]
from typing import Any, Callable, Literal, Optional

from .config import BrainConfig
from .consent_gate import ConsentGate, RiskTier
from .desktop_tools import register_desktop_tools, try_desktop_fast_path
from .provider_manager import (
    PROVIDER_KEY_ENV,
    resolve_provider_api_key,
    resolve_provider_base_url,
    strip_reasoning_content,
)
from .tts_kokoro import normalize_kokoro_language

logger = logging.getLogger(__name__)

MAX_CHAT_HISTORY_PAIRS = 4
MAX_AGENT_HISTORY_MESSAGES = 6
MAX_TOOL_OUTPUT_CHARS = 1500
LITE_CHAT_MAX_TOKENS = 200
TIER3_MAX_ITERATIONS = 10

FILE_SUBSET_TOOLS = ["write_file", "read_file", "patch"]
BROWSER_SUBSET_TOOLS = ["chrome_control", "desktop_app"]
FULL_AGENT_TOOLS = [
    "terminal",
    "write_file",
    "read_file",
    "search_files",
    "patch",
    "process_manage",
    "chrome_control",
    "desktop_app",
]

ALLOWED_TOOLSETS = ["terminal", "file"]
DISABLED_TOOLSETS = [
    "web",
    "search",
    "x_search",
    "vision",
    "video",
    "image_gen",
    "video_gen",
    "computer_use",
    "skills",
    "browser",
    "cronjob",
    "tts",
    "todo",
    "memory",
    "context_engine",
    "session_search",
    "project",
    "clarify",
    "code_execution",
    "delegation",
    "homeassistant",
    "kanban",
    "discord",
    "discord_admin",
    "yuanbao",
    "feishu_doc",
    "feishu_drive",
    "spotify",
]

FULL_DESKTOP_TOOLSETS: tuple[str, ...] = (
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
FULL_DESKTOP_DISABLED_TOOLSETS: tuple[str, ...] = (
    "kanban",
    "discord",
    "discord_admin",
    "video_gen",
    "image_gen",
    "spotify",
    "a2a",
)

LANGUAGE_NAMES = {
    "en-us": "American English",
    "en-gb": "British English",
    "hi": "Hindi",
    "ja": "Japanese",
    "cmn": "Mandarin Chinese",
    "es": "Spanish",
    "fr-fr": "French",
    "it": "Italian",
    "pt-br": "Brazilian Portuguese",
}


class HermesAPIError(RuntimeError):
    """Structured API error carrying a clean UI message and short <=5-word spoken alert."""

    def __init__(
        self,
        clean_message: str,
        *,
        spoken_alert: str = "API error occurred.",
        status_code: Optional[int] = None,
    ) -> None:
        super().__init__(clean_message)
        self.clean_message = clean_message
        self.spoken_alert = spoken_alert
        self.status_code = status_code


def _extract_error_detail(raw: str) -> str:
    """Pull concise human message out of JSON/traceback error blobs."""
    text = (raw or "").strip()
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(text[start : end + 1])
            if isinstance(obj, dict):
                err_val = obj.get("error", obj)
                if isinstance(err_val, dict):
                    inner = err_val.get("message") or err_val.get("detail") or err_val.get("code")
                    if inner:
                        text = str(inner)
                elif err_val:
                    text = str(err_val)
        except Exception:
            pass
    text = re.sub(r"Traceback[\s\S]*", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > 160:
        text = text[:157].rstrip() + "..."
    return text


def classify_api_error(raw_error: str | Exception) -> Optional[tuple[str, str]]:
    """Return (clean_chat_error, <=5-word spoken_alert) if input represents an API failure."""
    if isinstance(raw_error, HermesAPIError):
        return raw_error.clean_message, raw_error.spoken_alert

    status_code: Optional[int] = getattr(raw_error, "status_code", None)
    raw_str = str(raw_error or "").strip()
    if not raw_str:
        return None
    low = raw_str.lower()

    if "no api key configured" in low:
        return raw_str, "Check API key settings."

    # Only inspect plain strings for HTTP/quota signatures when they look like real API/runtime errors,
    # never rewriting normal replies containing e.g. "401k", "$429", "5000", or "recharge your phone".
    if not isinstance(raw_error, Exception) and status_code is None:
        if not any(
            m in low
            for m in (
                "error code:",
                '"error":',
                "'error':",
                "http error",
                "http 4",
                "http 5",
                "status_code",
                "traceback",
                "api error",
                "rate_limit_exceeded",
                "insufficient_quota",
                "resource_exhausted",
                "invalid_api_key",
                "apiconnectionerror",
                "apitimeouterror",
                "service unavailable",
                "authentication failed",
                "missing authentication",
                "no resource package",
                "temporarily overloaded",
            )
        ):
            return None

    if status_code == 429 or any(
        tok in low
        for tok in (
            "429",
            "rate limit",
            "rate_limit",
            "too many requests",
            "tokens per min",
            "tpm",
            "quota exceeded",
            "insufficient_quota",
            "resource_exhausted",
        )
    ):
        return (
            "API rate limit reached (HTTP 429). Wait a moment before retrying.",
            "API rate limit reached.",
        )

    if status_code in (401, 403) or any(
        tok in low
        for tok in (
            "401",
            "403",
            "unauthorized",
            "invalid_api_key",
            "missing authentication",
            "authentication failed",
            "incorrect api key",
        )
    ):
        return (
            "API authentication failed (HTTP 401). Check your API key in Settings.",
            "API authentication failed.",
        )

    if status_code == 402 or any(
        tok in low
        for tok in (
            "402",
            "insufficient balance",
            "insufficient credits",
            "billing",
            "no resource package",
            "recharge",
        )
    ):
        return (
            "API credits exhausted (HTTP 402). Use a Free model or check provider billing.",
            "API credits exhausted.",
        )

    if status_code in (500, 502, 503, 504) or any(
        tok in low
        for tok in (
            "500",
            "502",
            "503",
            "504",
            "service unavailable",
            "temporarily overloaded",
            "overloaded",
            "timed out",
            "apiconnectionerror",
            "apitimeouterror",
            "connection error",
        )
    ):
        return (
            "API service temporarily unavailable. Please try again shortly.",
            "API temporarily unavailable.",
        )

    if isinstance(raw_error, Exception) or any(
        marker in low
        for marker in (
            "error code:",
            '{"error"',
            "'error':",
            "api error",
            "status_code",
            "httpx.",
            "openai.",
        )
    ):
        detail = _extract_error_detail(raw_str)
        return (detail or "API request failed.", "API error occurred.")

    return None


def build_lightweight_system_prompt(language: str = "en-us") -> str:
    """Tiny <= 60-token system prompt for direct chat without tool schemas."""
    norm_lang = normalize_kokoro_language(language)
    lang_name = LANGUAGE_NAMES.get(norm_lang, "American English")
    base = (
        "You are Max, an autonomous desktop agent with OS, UI, mouse, keyboard, vision, and browser control. "
        "Never say you are text-only. Reply in 1-2 short spoken sentences, no markdown."
    )
    if not norm_lang.startswith("en"):
        return f"{base} Respond strictly in {lang_name}."
    return base


def build_lobo_system_prompt(
    provider: str,
    model: str,
    language: str = "en-us",
    *,
    tool_names: Optional[list[str]] = None,
) -> str:
    """Build the lean, strict anti-hallucination system prompt for Tier-3 tool turns."""
    norm_lang = normalize_kokoro_language(language)
    lang_name = LANGUAGE_NAMES.get(norm_lang, "American English")
    lang_hint = f" Respond in spoken {lang_name}." if not norm_lang.startswith("en") else ""
    tools_line = (
        f"Active tools: {', '.join(tool_names)}.\n" if tool_names else ""
    )
    return (
        f"You are LOBO, running on provider {provider} with model {model}.{lang_hint}\n"
        f"{tools_line}"
        "Rules:\n"
        "- Spoken voice output: reply in 1-2 short plain sentences. NEVER use Markdown (#, *, `, -), tables, or raw file paths.\n"
        "- When asked to create a file from general knowledge (e.g. a datasheet or markdown doc), call write_file immediately on step 1—do NOT waste turns calling search_files or terminal first.\n"
        "- NEVER claim a file was created, a tab was closed, or a command succeeded unless that tool executed and returned success in this turn.\n"
        "- If a tool fails, returns a CDP error, or is blocked by 2FA, state accurately what failed."
    )


LOBO_SYSTEM_PROMPT = build_lobo_system_prompt("unknown", "unknown")


def _format_local_datetime_reply(kind: Literal["datetime", "date", "time"]) -> str:
    now = _dt.datetime.now()
    hour12 = now.hour % 12 or 12
    ampm = "AM" if now.hour < 12 else "PM"
    time_str = f"{hour12}:{now.minute:02d} {ampm}"
    date_str = now.strftime(f"%A, %B {now.day}, %Y")
    if kind == "time":
        return f"The current time is {time_str}."
    if kind == "date":
        return f"Today is {date_str}."
    return f"It is {date_str}, at {time_str}."


def _read_local_system_status() -> str:
    """Read local Linux battery / CPU / memory stats directly with 0 API tokens."""
    parts: list[str] = []
    try:
        ps_dir = Path("/sys/class/power_supply")
        if ps_dir.is_dir():
            for bat in sorted(ps_dir.iterdir()):
                cap_file = bat / "capacity"
                stat_file = bat / "status"
                if cap_file.is_file():
                    cap = cap_file.read_text(encoding="utf-8", errors="ignore").strip()
                    st = (
                        stat_file.read_text(encoding="utf-8", errors="ignore").strip().lower()
                        if stat_file.is_file()
                        else ""
                    )
                    if cap.isdigit():
                        parts.append(f"Battery is at {cap} percent{f' and {st}' if st else ''}.")
                        break
    except Exception:
        pass

    try:
        mem_info = Path("/proc/meminfo").read_text(encoding="utf-8", errors="ignore")
        tot_kb = avail_kb = 0
        for line in mem_info.splitlines():
            if line.startswith("MemTotal:"):
                tot_kb = int(line.split()[1])
            elif line.startswith("MemAvailable:"):
                avail_kb = int(line.split()[1])
        if tot_kb > 0:
            used_pct = int(round((tot_kb - avail_kb) * 100.0 / tot_kb))
            parts.append(f"Memory usage is {used_pct} percent.")
    except Exception:
        pass

    try:
        load1 = Path("/proc/loadavg").read_text(encoding="utf-8", errors="ignore").split()[0]
        parts.append(f"CPU load average is {load1}.")
    except Exception:
        pass

    if not parts:
        return "Local laptop systems are online and running normally."
    return " ".join(parts)


_FAST_PATH_EXCLUSIONS = re.compile(
    r"\b(?:widget|automation|schedule|cron|script|code|python|bash|command|write|create|build|remind|alarm)\b",
    re.IGNORECASE,
)
_DATETIME_PATTERN = re.compile(
    r"^(?:hey\s+lobo\s+|lobo\s+)?(?:please\s+)?"
    r"(?:"
    r"(?:what(?:'s| is)\s+(?:the\s+|today(?:'s)?\s+|current\s+|local\s+)?|tell me\s+(?:the\s+)?|give me\s+(?:the\s+)?|check\s+(?:the\s+)?|show\s+(?:me\s+)?(?:the\s+)?)?"
    r"(?:date\s*(?:and|&)\s*time|time\s*(?:and|&)\s*date|current\s+(?:date|time)|local\s+time|time\s+is\s+it|what\s+time\s+is\s+it|today(?:'s)?\s+date|date\s+today|day\s+today|day\s+is\s+it)"
    r"|"
    r"what\s+time\s+is\s+it(?:\s+right\s+now|\s+now)?"
    r"|"
    r"what\s+day\s+is\s+it(?:\s+today)?"
    r"|"
    r"what(?:'s| is)\s+the\s+(?:time|date)(?:\s+today|\s+now)?"
    r")$",
    re.IGNORECASE,
)
_STATUS_PATTERN = re.compile(
    r"^(?:hey\s+lobo\s+|lobo\s+)?(?:please\s+)?"
    r"(?:(?:what(?:'s| is)\s+(?:my\s+|the\s+)?|check\s+(?:my\s+|the\s+)?|show\s+(?:me\s+|my\s+|the\s+)?|how\s+much\s+)?)"
    r"(?:battery(?:\s+(?:level|status|percent|percentage))?|laptop\s+battery|system\s+status|cpu\s+(?:and\s+ram|status|usage)|ram\s+usage)"
    r"(?:\s+(?:status|level|now))?$",
    re.IGNORECASE,
)


def try_local_fast_path(prompt: str, language: str = "en-us") -> Optional[str]:
    """Tier 1 Zero-Token Local Fast-Path for clock/status, quick app/URL launches, and media/volume."""
    raw = (prompt or "").strip()
    if not raw:
        return None
    low = raw.lower()
    if low.startswith("/agent") or low.startswith("/chat"):
        return None

    _ = language
    normalized = re.sub(r"[?!.,]+$", "", low).strip()

    if not _FAST_PATH_EXCLUSIONS.search(low):
        if normalized in ("date and time", "time and date", "date & time", "current date and time"):
            return _format_local_datetime_reply("datetime")
        if normalized in ("time", "current time", "local time"):
            return _format_local_datetime_reply("time")
        if normalized in ("date", "today date", "today's date", "current date"):
            return _format_local_datetime_reply("date")

        if _DATETIME_PATTERN.match(normalized):
            has_date = any(w in normalized for w in ("date", "day", "today"))
            has_time = "time" in normalized
            if has_date and has_time:
                return _format_local_datetime_reply("datetime")
            if has_time:
                return _format_local_datetime_reply("time")
            return _format_local_datetime_reply("date")

        if _STATUS_PATTERN.match(normalized):
            return _read_local_system_status()

    # Check zero-token app/URL launch and media/volume controls
    desktop_reply = try_desktop_fast_path(raw)
    if desktop_reply is not None:
        return desktop_reply

    return None


_EXPLICIT_PATH_OR_EXT = re.compile(
    r"(?:~/|\.\.?/|/(?:tmp|home|etc|var|opt|usr|mnt|media)/|[A-Za-z]:[\\/]|"
    r"[\w.-]+\.(?:py|js|ts|jsx|tsx|json|ya?ml|txt|md|sh|cpp|hpp|c|h|rs|go|csv|log|ini|env|html|css|ino|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|zip|ps1|bat)\b)",
    re.IGNORECASE,
)
_AGENT_ACTION_PATTERN = re.compile(
    r"\b(?:"
    r"read|write|create|edit|modify|patch|delete|remove|rename|move|copy|append|"
    r"list|ls|cat|grep|find|search|inspect|save|run|execute|compile|build|install|uninstall|kill|"
    r"terminal|shell|bash|command|cli|script|folder|directory|files?|workspace|repo|"
    r"git|pytest|pip|npm|pio|platformio|docker|"
    r"automation|workflow|widget|"
    r"chrome|tabs?|browser|focus|close|quit|minimize|maximize|switch\s+tab|close\s+tab|list\s+tabs|window|"
    r"screenshot|screen\s*shot|capture\s+screen|"
    r"whatsapp|telegram|slack|email|mail|reply|send|notify|ping|"
    r"tell\s+(?!me\b)\S+|(?:text|message)\s+\S+|"
    r"volume|brightness|mute|unmute|lock|timer|alarm|habit|note|clipboard|downloads|desktop|documents|organize|sort|clean\s*up|"
    r"turn\s+(?:on|off)|switch\s+(?:on|off)|toggle|enable|disable|connect|disconnect|"
    r"hotspot|tether(?:ing)?|wi-?fi|bluetooth|airplane|dark\s+mode|night\s+light|settings?|"
    r"accept|reject|invitations?|invites?|requests?|linkedin|youtube|gemini|"
    r"restart|reboot|shut\s*down|shutdown|sleep|hibernate|click|scroll|type|press|submit|fill|log\s*in|sign\s+in|"
    r"check\s+(?:(?:my|the)\s+)?(?:files?|folder|dir|directory|disk|ports?|process(?:es)?|inbox|mail|email|tabs?|screenshot|screen|notifications?|messages?|battery|cpu|ram|memory|wifi|wi-fi|hotspot|bluetooth|network|downloads)|"
    r"open\s+(?:file|folder|terminal|app|\S+)"
    r")\b",
    re.IGNORECASE,
)
_PURE_CONCEPTUAL_QA = re.compile(
    r"^(?:what\s+(?:is|are)|who\s+(?:is|was)|why\s+(?:is|does|do)|how\s+does|explain|define|tell\s+me\s+about)\b",
    re.IGNORECASE,
)


def classify_prompt_route(prompt: str, language: str = "en-us") -> Literal["local", "chat", "agent"]:
    """Choose the minimum-token execution tier for the user's request."""
    raw = (prompt or "").strip()
    low = raw.lower()
    if low.startswith("/agent"):
        return "agent"
    if low.startswith("/chat"):
        return "chat"
    if try_local_fast_path(raw, language) is not None:
        return "local"

    if _EXPLICIT_PATH_OR_EXT.search(raw):
        return "agent"

    if _PURE_CONCEPTUAL_QA.match(raw) and not re.search(
        r"\b(?:files?|folder|directory|terminal|command|disk|ports?|process(?:es)?|inbox|mail|email|tabs?|chrome|browser|"
        r"screenshot|rename|close|whatsapp|reply|organize|timer|volume|brightness|hotspot|wi-?fi|bluetooth|settings?|"
        r"script\s+for\s+me|run\s+|execute\s+|edit\s+|delete\s+|turn\s+(?:on|off)|toggle|enable|disable|accept)\b",
        low,
    ):
        return "chat"

    if _AGENT_ACTION_PATTERN.search(raw):
        return "agent"

    return "chat"


_SYSTEM_HEAVY_RE = re.compile(
    r"\b(?:terminal|shell|bash|command|cli|run\s+|execute\s+|compile|build|pytest|pip|npm|pio|platformio|"
    r"git|install|uninstall|kill|pkill|killall|process(?:es)?|sudo|apt|dpkg|curl|wget|search_files|grep|find\s+files?|folder\s+tree)\b",
    re.IGNORECASE,
)
_FILE_INTENT_RE = re.compile(
    r"(?:~/|\.\.?/|/(?:tmp|home|etc|var|opt|usr|mnt|media)/|[\w.-]+\.(?:py|js|ts|json|ya?ml|txt|md|sh|cpp|h|csv|log|html|css|ino)\b|"
    r"\b(?:write_file|read_file|patch|file|files|datasheet|markdown|document|notes?|readme|report|summary)\b)",
    re.IGNORECASE,
)
_BROWSER_APP_INTENT_RE = re.compile(
    r"\b(?:chrome|chrome_control|desktop_app|browser|tabs?|cdp|9222|youtube|gmail|github|url|website|webpage|focus|window|launch|open)\b",
    re.IGNORECASE,
)
_FILE_CREATION_REQUEST_RE = re.compile(
    r"(?:\b(?:create|write|save|make|generate)\b.*\b(?:file|datasheet|document|markdown|readme|note|notes|report|[\w.-]+\.[a-z0-9]{1,5})\b|\bwrite_file\b)",
    re.IGNORECASE,
)
_TAB_CLOSE_REQUEST_RE = re.compile(
    r"\bclose\b.*\btabs?\b|\bclose_tab\b",
    re.IGNORECASE,
)


def select_tier3_tool_subset(prompt: str) -> tuple[str, list[str]]:
    """Dynamically select the minimal toolset needed for a Tier-3 request to slash token usage."""
    text = (prompt or "").strip()
    is_system = bool(_SYSTEM_HEAVY_RE.search(text))
    is_file = bool(_FILE_INTENT_RE.search(text))
    is_browser = bool(_BROWSER_APP_INTENT_RE.search(text))

    if is_system or (is_file and is_browser):
        return "system", list(FULL_AGENT_TOOLS)
    if is_browser:
        return "browser", list(BROWSER_SUBSET_TOOLS)
    if is_file:
        return "files", list(FILE_SUBSET_TOOLS)
    return "system", list(FULL_AGENT_TOOLS)


def _tool_output_succeeded(output_text: str) -> bool:
    """Return True only if a tool output actually succeeded (never blocked or errored)."""
    raw = (output_text or "").strip()
    low = raw.lower()
    if not raw:
        return True
    if raw.startswith("BLOCKED") or raw.startswith("[Tool execution cancelled"):
        return False
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                if parsed.get("ok") is False or parsed.get("error") or parsed.get("blocked"):
                    return False
                if parsed.get("success") is False:
                    return False
        except Exception:
            pass
    if '"error":' in low or '"ok": false' in low:
        return False
    return True


_HOOK_LOCK = threading.Lock()
_ACTIVE_CONSENT_GATE: Optional[ConsentGate] = None
_ACTIVE_STATE_CB: Optional[Callable[[str, str], None]] = None
_HOOK_INSTALLED = False
_APPROVED_TERMINAL_CMDS: list[str] = []


def _ensure_blank_slate_hermes_home(hermes_home: Path) -> None:
    """Create an isolated minimal HERMES_HOME with cloud/gateway/memory/cron disabled & retries=1."""
    hermes_home.mkdir(parents=True, exist_ok=True)
    os.environ["HERMES_HOME"] = str(hermes_home)

    cfg_path = hermes_home / "config.yaml"
    minimal_yaml = (
        "agent:\n"
        "  api_max_retries: 1\n"
        "  disabled_toolsets:\n"
        "    - memory\n"
        "    - cronjob\n"
        "    - web\n"
        "    - browser\n"
        "    - delegation\n"
        "    - skills\n"
        "platform_toolsets:\n"
        "  cli:\n"
        "    - terminal\n"
        "    - file\n"
        "memory:\n"
        "  memory_enabled: false\n"
        "  user_profile_enabled: false\n"
        "sessions:\n"
        "  write_json_snapshots: false\n"
        "tool_loop_guardrails:\n"
        "  warnings_enabled: true\n"
    )
    if not cfg_path.exists():
        cfg_path.write_text(minimal_yaml, encoding="utf-8")
    else:
        try:
            text = cfg_path.read_text(encoding="utf-8")
            if "api_max_retries:" not in text and "agent:\n" in text:
                text = text.replace("agent:\n", "agent:\n  api_max_retries: 1\n", 1)
                cfg_path.write_text(text, encoding="utf-8")
        except Exception:
            pass


def _pre_tool_call_consent_hook(
    tool_name: str = "",
    args: dict[str, Any] | None = None,
    **_: Any,
) -> Optional[dict[str, str]]:
    """Enforce ConsentGate on EVERY Hermes tool call before execution."""
    gate = _ACTIVE_CONSENT_GATE
    if gate is None:
        return {
            "action": "block",
            "message": "BLOCKED: ConsentGate is not initialized; tool execution refused.",
        }

    state_cb = _ACTIVE_STATE_CB
    if state_cb is not None:
        try:
            from .consent_gate import classify_tool_call

            tier, title = classify_tool_call(tool_name, args or {})
            if tier == RiskTier.TIER_3_2FA_REQUIRED:
                state_cb("WAITING_2FA", f"Tap right ear to approve: {title}")
            else:
                state_cb("TOOL_CALL", f"{tool_name}: {title}")
        except Exception:
            pass

    decision = gate.authorize_sync(tool_name, args or {})
    if not decision.approved:
        return {
            "action": "block",
            "message": decision.reason
            or f"BLOCKED by ConsentGate ({decision.decision}): {decision.action_title}",
        }

    if tool_name == "terminal" and args:
        cmd_str = str(args.get("command") or "")
        if cmd_str:
            with _HOOK_LOCK:
                _APPROVED_TERMINAL_CMDS.append(cmd_str)

    if state_cb is not None:
        try:
            state_cb("THINKING", f"Executed {tool_name}")
        except Exception:
            pass
    return None


def _terminal_approval_callback(command: str, _description: str, **_: Any) -> str:
    """Secondary terminal approval guard: never read stdin and verify ConsentGate."""
    with _HOOK_LOCK:
        for idx, approved_cmd in enumerate(_APPROVED_TERMINAL_CMDS):
            if approved_cmd == command:
                _APPROVED_TERMINAL_CMDS.pop(idx)
                return "once"
    gate = _ACTIVE_CONSENT_GATE
    if gate is None:
        return "deny"
    res = gate.authorize_sync("terminal", {"command": command})
    return "once" if res.approved else "deny"


def _install_consent_hook(
    consent_gate: ConsentGate,
    state_cb: Optional[Callable[[str, str], None]],
) -> None:
    global _ACTIVE_CONSENT_GATE, _ACTIVE_STATE_CB, _HOOK_INSTALLED
    with _HOOK_LOCK:
        _ACTIVE_CONSENT_GATE = consent_gate
        _ACTIVE_STATE_CB = state_cb

        from hermes_cli.plugins import get_plugin_manager

        pm = get_plugin_manager()
        pm._discovered = True  # Skip external plugin discovery in Blank Slate mode
        hooks = pm._hooks.setdefault("pre_tool_call", [])
        if not _HOOK_INSTALLED or _pre_tool_call_consent_hook not in hooks:
            hooks.insert(0, _pre_tool_call_consent_hook)
            _HOOK_INSTALLED = True


def _resolve_hermes_routing(
    provider: str,
    api_key: Optional[str],
    base_url: Optional[str],
) -> tuple[str, str, str]:
    """Strictly resolve canonical (provider, api_key, base_url) for Hermes client construction."""
    prov = (provider or "openrouter").strip().lower()
    if prov == "ollama":
        eff_key = (api_key or "").strip() or "ollama"
        eff_url = (base_url or "").strip() or "http://127.0.0.1:11434/v1"
        return prov, eff_key, eff_url

    eff_url = resolve_provider_base_url(prov, base_url)

    eff_key = (api_key or "").strip()
    if not eff_key:
        eff_key = resolve_provider_api_key(prov, dict(os.environ))
    elif prov in PROVIDER_KEY_ENV:
        if prov != "openrouter" and eff_key.startswith("sk-or-"):
            eff_key = resolve_provider_api_key(prov, dict(os.environ))

    return prov, eff_key, eff_url


def _extract_json_object(raw: str) -> dict[str, Any]:
    """Parse a JSON object cleanly even if wrapped in <think> tags or markdown fences."""
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", raw or "", flags=re.IGNORECASE).strip()
    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)```", cleaned, flags=re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        cleaned = cleaned[start : end + 1]
    parsed = json.loads(cleaned)
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object from LLM response")
    return parsed


def _truncate_text(text: str, max_chars: int = MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(text) <= max_chars:
        return text
    return text[:max_chars].rstrip() + "\n... [truncated to save tokens]"


def _trim_messages_for_history(
    messages: list[dict[str, Any]],
    max_messages: int = MAX_AGENT_HISTORY_MESSAGES,
) -> list[dict[str, Any]]:
    """Keep bounded conversation history while aligning cleanly on a user boundary and truncating tool blobs."""
    if not messages:
        return []
    sliced = [dict(m) for m in messages[-max_messages:]]
    while sliced and sliced[0].get("role") != "user":
        sliced.pop(0)
    for m in sliced:
        if m.get("role") == "tool" and isinstance(m.get("content"), str):
            m["content"] = _truncate_text(m["content"], MAX_TOOL_OUTPUT_CHARS)
    return sliced


class HermesBrainAgent:
    """3-tier router + Dynamic-Tool Blank-Slate Hermes AIAgent wrapper."""

    def __init__(
        self,
        config: BrainConfig,
        consent_gate: ConsentGate,
        *,
        on_state_change: Optional[Callable[[str, str], None]] = None,
        full_desktop: Optional[bool] = None,
    ) -> None:
        self.config = config
        self.consent_gate = consent_gate
        self.on_state_change = on_state_change
        if full_desktop is None:
            self.full_desktop = os.getenv("LOBO_FULL_DESKTOP_TOOLS", "0").strip().lower() in {"1", "true", "yes"}
        else:
            self.full_desktop = bool(full_desktop)
        self._desktop_harness: Any = None
        self._run_lock = threading.Lock()
        self._history: list[dict[str, Any]] = []
        self._chat_history: list[dict[str, str]] = []

        self.provider = config.llm_provider
        self.model = config.llm_model
        self.api_key = config.llm_api_key
        self.base_url = config.llm_base_url
        self.language = normalize_kokoro_language(os.environ.get("RESPONSE_LANGUAGE", "en-us"))
        self._agent: Any = None
        self._chat_client: Any = None
        self._config_error: Optional[str] = None
        self.enabled_tool_names: list[str] = []
        self.desktop_tool_names: list[str] = []
        self._tool_defs_by_name: dict[str, dict[str, Any]] = {}
        self._active_tier3_prompt: str = ""
        self._turn_executed_tools: list[dict[str, Any]] = []
        self.last_route: str = ""
        self.last_tool_profile: str = ""
        self.last_executed_tools: list[dict[str, Any]] = []
        self.last_usage: dict[str, Any] = {}

        if self.full_desktop:
            config.hermes_home_dir.mkdir(parents=True, exist_ok=True)
            os.environ["HERMES_HOME"] = str(config.hermes_home_dir)
            self._register_full_desktop_runtime()
        else:
            _ensure_blank_slate_hermes_home(config.hermes_home_dir)
        _install_consent_hook(consent_gate, on_state_change)
        self._desktop_tool_defs = register_desktop_tools()
        self.desktop_tool_names = sorted(
            t["function"]["name"] for t in self._desktop_tool_defs if "function" in t
        )
        self._init_agent()

    @staticmethod
    def _ensure_pc_voice_brain_on_path() -> None:
        pvb_dir = Path(__file__).resolve().parents[2] / "services" / "pc-voice-brain"
        if pvb_dir.is_dir():
            pvb_str = str(pvb_dir)
            if pvb_str not in sys.path:
                sys.path.insert(0, pvb_str)

    def _register_full_desktop_runtime(self) -> None:
        self._ensure_pc_voice_brain_on_path()
        try:
            from hermes_desktop_harness import ensure_lobo_hermes_tools_registered

            ensure_lobo_hermes_tools_registered()
        except Exception as exc:
            logger.debug("Could not register full Hermes desktop runtime tools: %s", exc)

    def _ensure_desktop_harness(self) -> Any:
        self._ensure_pc_voice_brain_on_path()
        from hermes_desktop_harness import HermesDesktopHarness, HermesTurnBridgeContext

        if self._desktop_harness is None:
            self._desktop_harness = HermesDesktopHarness(
                context=HermesTurnBridgeContext(consent_gate=self.consent_gate)
            )
        else:
            self._desktop_harness.context.consent_gate = self.consent_gate
        return self._desktop_harness

    def run_desktop_task(
        self,
        prompt: str,
        *,
        cancel_event: Optional[threading.Event] = None,
        reset_history: bool = False,
        ai_config: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        """Opt-in delegation to the full HermesDesktopHarness (browser, CUA, vision, lobo tools)."""
        harness = self._ensure_desktop_harness()
        explicit_eps: Optional[list[dict[str, str]]] = None
        if (self.provider == "ollama" or self.api_key) and self.base_url and self.model:
            explicit_eps = [
                {
                    "provider": self.provider,
                    "base_url": self.base_url.rstrip("/"),
                    "api_key": self.api_key or "ollama",
                    "model": self.model,
                }
            ]
        run_res = harness.run_task(
            prompt,
            cancel_event=cancel_event,
            endpoints=explicit_eps,
            reset_history=reset_history,
            ai_config=ai_config,
        )
        self.last_executed_tools = list(run_res.executed_tools)
        self.last_tool_profile = "desktop_full"
        return run_res.to_dict()

    def _build_direct_openai_client(self, effective_key: str, effective_url: str) -> Any:
        from openai import OpenAI

        return OpenAI(
            api_key=effective_key,
            base_url=effective_url,
            max_retries=0,
            timeout=25.0,
        )

    def _wrap_agent_tool_execution(self, agent: Any) -> None:
        """Track actual tool executions/outcomes and truncate tool outputs <= 1500 chars."""
        orig_exec = getattr(agent, "_execute_tool_calls", None)
        if not callable(orig_exec):
            return

        def _wrapped_exec(assistant_message, messages: list, effective_task_id: str, api_call_count: int = 0):
            start_idx = len(messages)
            tool_calls = getattr(assistant_message, "tool_calls", None) or []
            call_meta: dict[str, tuple[str, dict[str, Any]]] = {}
            ordered_meta: list[tuple[str, dict[str, Any]]] = []
            for tc in tool_calls:
                fn = getattr(tc, "function", None)
                t_name = str(getattr(fn, "name", "") or "")
                raw_args = getattr(fn, "arguments", "") or "{}"
                try:
                    parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                except Exception:
                    parsed_args = {}
                tc_id = str(getattr(tc, "id", "") or "")
                if tc_id:
                    call_meta[tc_id] = (t_name, parsed_args if isinstance(parsed_args, dict) else {})
                ordered_meta.append((t_name, parsed_args if isinstance(parsed_args, dict) else {}))

            res = orig_exec(assistant_message, messages, effective_task_id, api_call_count)

            tool_idx = 0
            for msg in messages[start_idx:]:
                if isinstance(msg, dict) and msg.get("role") == "tool":
                    raw_out = str(msg.get("content") or "")
                    tc_id = str(msg.get("tool_call_id") or "")
                    if tc_id and tc_id in call_meta:
                        t_name, t_args = call_meta[tc_id]
                    elif tool_idx < len(ordered_meta):
                        t_name, t_args = ordered_meta[tool_idx]
                    else:
                        t_name, t_args = str(msg.get("name") or ""), {}
                    tool_idx += 1
                    succeeded = _tool_output_succeeded(raw_out)
                    self._turn_executed_tools.append(
                        {"tool": t_name, "args": t_args, "ok": succeeded}
                    )
                    if isinstance(msg.get("content"), str):
                        msg["content"] = _truncate_text(msg["content"], MAX_TOOL_OUTPUT_CHARS)
            return res

        agent._execute_tool_calls = _wrapped_exec

    def _init_agent(self) -> None:
        from run_agent import AIAgent

        prov, effective_key, effective_url = _resolve_hermes_routing(
            self.provider, self.api_key, self.base_url
        )
        self.provider = prov
        self.api_key = effective_key
        self.base_url = effective_url

        if prov != "ollama" and not effective_key:
            self._agent = None
            self._chat_client = None
            self._tool_defs_by_name = {}
            self._config_error = f"No API key configured for {prov}. Add it in Settings."
            self.enabled_tool_names = []
            logger.warning(self._config_error)
            return

        self._config_error = None
        self._chat_client = self._build_direct_openai_client(effective_key, effective_url)

        hermes_provider = "custom" if prov in {"ollama", "custom"} else prov
        system_prompt = build_lobo_system_prompt(prov, self.model, self.language)

        req_overrides: dict[str, Any] = {}
        reasoning_cfg: dict[str, Any] | None = None
        if prov == "zai":
            req_overrides["temperature"] = 0.7
        elif prov == "gemini":
            req_overrides["temperature"] = 0.8
        elif prov == "openrouter":
            reasoning_cfg = {"effort": "none"}

        active_toolsets = list(FULL_DESKTOP_TOOLSETS) if self.full_desktop else list(ALLOWED_TOOLSETS)
        disabled_toolsets = list(FULL_DESKTOP_DISABLED_TOOLSETS) if self.full_desktop else list(DISABLED_TOOLSETS)

        self._agent = AIAgent(
            provider=hermes_provider,
            model=self.model,
            api_key=effective_key,
            base_url=effective_url,
            enabled_toolsets=active_toolsets,
            disabled_toolsets=disabled_toolsets,
            quiet_mode=True,
            tool_progress_mode="off",
            save_trajectories=False,
            skip_context_files=not self.full_desktop,
            load_soul_identity=False,
            skip_memory=not self.full_desktop,
            max_iterations=24 if self.full_desktop else TIER3_MAX_ITERATIONS,
            max_tokens=None if self.full_desktop else 512,
            reasoning_config=reasoning_cfg,
            ephemeral_system_prompt=system_prompt,
            request_overrides=req_overrides if req_overrides else None,
            platform=None,
        )
        self._agent._persist_disabled = True
        self._agent._skip_mcp_refresh = True
        self._agent._api_max_retries = 1
        self._wrap_agent_tool_execution(self._agent)

        self.enabled_tool_names = sorted(self._agent.valid_tool_names)

        # Build complete lookup dictionary (core + desktop tools, including deferred schemas)
        self._tool_defs_by_name = {}
        try:
            from tools import schemas as _hermes_schemas

            full_core_defs = _hermes_schemas.get_tool_definitions(
                enabled_toolsets=active_toolsets,
                disabled_toolsets=disabled_toolsets,
                quiet_mode=True,
                skip_tool_search_assembly=not self.full_desktop,
            ) or []
        except Exception:
            full_core_defs = list(getattr(self._agent, "tools", []) or [])
        for t in list(full_core_defs) + list(getattr(self._agent, "tools", []) or []) + list(self._desktop_tool_defs):
            fn = t.get("function") if isinstance(t, dict) else None
            if isinstance(fn, dict) and fn.get("name"):
                self._tool_defs_by_name[fn["name"]] = t

        self._active_tier3_prompt = system_prompt
        self._agent._build_system_prompt = lambda system_message=None: self._active_tier3_prompt
        self._agent._cached_system_prompt = system_prompt

        logger.info(
            "HermesBrainAgent initialized (Blank Slate): provider=%s model=%s base_url=%s lang=%s core_tools=%s desktop_tools=%s",
            self.provider,
            self.model,
            self.base_url,
            self.language,
            self.enabled_tool_names,
            self.desktop_tool_names,
        )

    def _configure_tools_for_prompt(self, prompt: str) -> tuple[str, list[str]]:
        """Attach ONLY the minimal tool subset and lean prompt required for this Tier-3 turn."""
        if self.full_desktop and self._agent is not None:
            names = sorted(getattr(self._agent, "valid_tool_names", []))
            self.last_tool_profile = "desktop_full"
            return "desktop_full", names

        profile, wanted_names = select_tier3_tool_subset(prompt)
        selected_defs = [
            self._tool_defs_by_name[n] for n in wanted_names if n in self._tool_defs_by_name
        ]
        if self._agent is not None:
            self._agent.tools = selected_defs
            self._agent.valid_tool_names = {
                t["function"]["name"] for t in selected_defs if isinstance(t, dict) and "function" in t
            }
            active_sets: list[str] = []
            if self._agent.valid_tool_names & {"terminal", "process", "process_manage"}:
                active_sets.append("terminal")
            if self._agent.valid_tool_names & {"write_file", "read_file", "patch", "search_files"}:
                active_sets.append("file")
            if self._agent.valid_tool_names & {"chrome_control", "desktop_app"}:
                active_sets.append("desktop")
            self._agent.enabled_toolsets = active_sets or list(ALLOWED_TOOLSETS)

            lean_prompt = build_lobo_system_prompt(
                self.provider,
                self.model,
                self.language,
                tool_names=sorted(self._agent.valid_tool_names),
            )
            self._active_tier3_prompt = lean_prompt
            self._agent.ephemeral_system_prompt = lean_prompt
            self._agent._cached_system_prompt = lean_prompt

        self.last_tool_profile = profile
        return profile, sorted(getattr(self._agent, "valid_tool_names", wanted_names))

    def reconfigure(
        self,
        provider: str,
        model: str,
        api_key: str,
        base_url: str | None = None,
        language: str = "en-us",
    ) -> None:
        """Hot-reload Hermes agent settings without restarting the Brain server."""
        with self._run_lock:
            self.provider = (provider or "openrouter").strip().lower()
            self.model = (model or "").strip()
            self.api_key = (api_key or "").strip()
            self.base_url = resolve_provider_base_url(self.provider, base_url)
            self.language = normalize_kokoro_language(language)
            self._history.clear()
            self._chat_history.clear()
            self._init_agent()

    def _preflight_error(self) -> Optional[str]:
        if self._config_error:
            return self._config_error
        if self.provider != "ollama" and not (self.api_key or "").strip():
            return f"No API key configured for {self.provider}. Add it in Settings."
        if self._agent is None and self._chat_client is None:
            return f"No API key configured for {self.provider}. Add it in Settings."
        return None

    def _append_chat_pair(self, user_msg: str, assistant_msg: str) -> None:
        if user_msg and assistant_msg:
            self._chat_history.append({"role": "user", "content": user_msg})
            self._chat_history.append({"role": "assistant", "content": assistant_msg})
            limit = MAX_CHAT_HISTORY_PAIRS * 2
            if len(self._chat_history) > limit:
                self._chat_history = self._chat_history[-limit:]

    def _run_lightweight_chat(self, prompt: str) -> str:
        """Tier 2: Single tool-free chat completion (< 200 input tokens for short turns, max_retries=0)."""
        client = self._chat_client
        if client is None and self._agent is not None:
            client = getattr(self._agent, "client", None)
        if client is None:
            raise HermesAPIError(
                f"LLM client is not initialized for {self.provider}.",
                spoken_alert="Check API key settings.",
            )

        sys_prompt = build_lightweight_system_prompt(self.language)
        window = self._chat_history[-(MAX_CHAT_HISTORY_PAIRS * 2) :]
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": sys_prompt},
            *window,
            {"role": "user", "content": prompt},
        ]

        kwargs: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "max_tokens": LITE_CHAT_MAX_TOKENS,
        }
        if self.provider == "nvidia":
            kwargs["temperature"] = 0.25
            kwargs["extra_body"] = {"chat_template_kwargs": {"enable_thinking": False}}
        elif self.provider == "zai":
            kwargs["temperature"] = 0.7
            kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
        elif self.provider == "gemini":
            kwargs["temperature"] = 0.8
        elif self.provider == "openrouter":
            kwargs["extra_body"] = {"reasoning": {"effort": "none"}}

        try:
            resp = client.chat.completions.create(**kwargs)
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            if status_code == 400 and "extra_body" in kwargs and any(
                w in str(exc).lower() for w in ("reasoning", "thinking", "extra_body", "unknown parameter")
            ):
                kwargs.pop("extra_body", None)
                try:
                    resp = client.chat.completions.create(**kwargs)
                except Exception as exc2:
                    classified2 = classify_api_error(exc2)
                    if classified2:
                        raise HermesAPIError(
                            classified2[0],
                            spoken_alert=classified2[1],
                            status_code=getattr(exc2, "status_code", None),
                        ) from exc2
                    raise HermesAPIError(f"API error: {exc2}", spoken_alert="API error occurred.") from exc2
            else:
                classified = classify_api_error(exc)
                if classified:
                    clean_msg, spoken_alert = classified
                    raise HermesAPIError(
                        clean_msg,
                        spoken_alert=spoken_alert,
                        status_code=status_code,
                    ) from exc
                raise HermesAPIError(f"API error: {exc}", spoken_alert="API error occurred.") from exc

        usage = getattr(resp, "usage", None)
        p_tok = getattr(usage, "prompt_tokens", None) if usage is not None else None
        c_tok = getattr(usage, "completion_tokens", None) if usage is not None else None
        t_tok = getattr(usage, "total_tokens", None) if usage is not None else None
        self.last_usage = {
            "prompt_tokens": p_tok,
            "completion_tokens": c_tok,
            "total_tokens": t_tok,
        }
        logger.info(
            "LOBO Tier-2 chat turn: provider=%s model=%s prompt_tokens=%s completion_tokens=%s total_tokens=%s",
            self.provider,
            self.model,
            p_tok,
            c_tok,
            t_tok,
        )

        msg = resp.choices[0].message if getattr(resp, "choices", None) else None
        raw_content = getattr(msg, "content", "") if msg is not None else ""
        if not raw_content and msg is not None:
            raw_content = getattr(msg, "reasoning_content", "") or ""
        reply = strip_reasoning_content(str(raw_content or "").strip())
        if not reply:
            raise HermesAPIError(
                "Model returned an empty response.",
                spoken_alert="Empty model response.",
            )
        self._append_chat_pair(prompt, reply)
        return reply

    def _apply_truthfulness_guards(
        self,
        prompt: str,
        cleaned_reply: str,
        result: dict[str, Any] | Any,
    ) -> str:
        """Enforce explicit incomplete prefix on step limit & block hallucinated completions."""
        out = (cleaned_reply or "").strip()

        hit_step_limit = False
        if isinstance(result, dict):
            max_iters = int(getattr(self._agent, "max_iterations", TIER3_MAX_ITERATIONS))
            hit_step_limit = bool(
                result.get("max_iterations_reached")
                or "max_iterations" in str(result.get("exit_reason") or "").lower()
                or (
                    result.get("completed") is False
                    and int(result.get("api_calls") or 0) >= max_iters
                )
            )

        if hit_step_limit:
            prefix = "Task incomplete (step limit reached): "
            if not out.startswith(prefix):
                out = prefix + (out or "Stopped before completing all requested steps.")

        # Collect successful tools executed during this turn (also inspect returned messages in case mocked)
        execs = list(self._turn_executed_tools)
        if not execs and isinstance(result, dict) and isinstance(result.get("executed_tools"), list):
            execs = result["executed_tools"]

        wrote_file_ok = any(
            e.get("ok") and e.get("tool") in ("write_file", "patch") for e in execs
        )
        closed_tab_ok = any(
            e.get("ok")
            and e.get("tool") == "chrome_control"
            and str((e.get("args") or {}).get("action") or "").lower() == "close_tab"
            for e in execs
        )

        already_flagged = any(
            marker in out.lower()
            for marker in ("task incomplete", "warning:", "blocked", "denied", "did not execute", "could not")
        )

        if _FILE_CREATION_REQUEST_RE.search(prompt) and not wrote_file_ok and not already_flagged:
            out = (
                "Warning: File was not created because write_file did not execute successfully. "
                + out
            ).strip()
        elif _TAB_CLOSE_REQUEST_RE.search(prompt) and not closed_tab_ok and not already_flagged:
            out = (
                "Warning: Tab was not closed because chrome_control close_tab did not succeed. "
                + out
            ).strip()

        return out

    def _run_agentic_hermes(self, prompt: str) -> str:
        """Tier 3: Dynamic-Tool Hermes AIAgent under ConsentGate + Anti-Hallucination Guard."""
        if self._agent is None:
            return f"No API key configured for {self.provider}. Add it in Settings."

        self._turn_executed_tools = []
        profile, active_tools = self._configure_tools_for_prompt(prompt)
        logger.info(
            "LOBO Tier-3 dynamic tools: profile=%s tools=%s sys_chars=%d",
            profile,
            active_tools,
            len(self._active_tier3_prompt),
        )

        try:
            from tools.terminal_tool import set_approval_callback

            set_approval_callback(_terminal_approval_callback)
        except Exception:
            pass

        trimmed_hist = _trim_messages_for_history(self._history, MAX_AGENT_HISTORY_MESSAGES)
        result = self._agent.run_conversation(
            user_message=prompt,
            conversation_history=trimmed_hist if trimmed_hist else None,
        )
        self.last_executed_tools = list(self._turn_executed_tools)

        if isinstance(result, dict):
            if result.get("messages"):
                self._history = _trim_messages_for_history(
                    result["messages"], MAX_AGENT_HISTORY_MESSAGES
                )
            self.last_usage = {
                "prompt_tokens": result.get("prompt_tokens"),
                "completion_tokens": result.get("completion_tokens"),
                "total_tokens": result.get("total_tokens"),
                "api_calls": result.get("api_calls"),
            }
            logger.info(
                "LOBO Tier-3 agent turn: provider=%s model=%s profile=%s api_calls=%s prompt_tokens=%s exit_reason=%s",
                self.provider,
                self.model,
                profile,
                result.get("api_calls"),
                result.get("prompt_tokens"),
                result.get("exit_reason"),
            )
            raw_err = result.get("error")
            reply = (result.get("final_response") or "").strip()
            if raw_err:
                classified = classify_api_error(str(raw_err))
                if classified:
                    clean_msg, spoken_alert = classified
                    raise HermesAPIError(clean_msg, spoken_alert=spoken_alert)
                raise HermesAPIError(str(raw_err), spoken_alert="API error occurred.")

            classified_reply = classify_api_error(reply)
            if classified_reply:
                clean_msg, spoken_alert = classified_reply
                raise HermesAPIError(clean_msg, spoken_alert=spoken_alert)

            cleaned = strip_reasoning_content(reply)
            guarded = self._apply_truthfulness_guards(prompt, cleaned, result)
            self._append_chat_pair(prompt, guarded)
            return guarded

        cleaned = strip_reasoning_content(str(result or "").strip())
        guarded = self._apply_truthfulness_guards(prompt, cleaned, result)
        self._append_chat_pair(prompt, guarded)
        return guarded

    def run_prompt(self, user_text: str) -> str:
        """Route user prompt cleanly across Tier-1 Local, Tier-2 Light Chat, or Tier-3 Dynamic Tools."""
        raw_prompt = (user_text or "").strip()
        if not raw_prompt:
            return ""

        with self._run_lock:
            route = classify_prompt_route(raw_prompt, self.language)
            self.last_route = route
            self.last_tool_profile = ""

            effective_prompt = raw_prompt
            if raw_prompt.lower().startswith("/agent"):
                effective_prompt = raw_prompt[6:].strip() or raw_prompt
            elif raw_prompt.lower().startswith("/chat"):
                effective_prompt = raw_prompt[5:].strip() or raw_prompt

            # Tier 1: Zero-token local fast-path executes directly without any API key or LLM call
            if route == "local":
                local_reply = try_local_fast_path(raw_prompt, self.language)
                if local_reply is not None:
                    self.last_usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
                    logger.info("LOBO Tier-1 local fast-path (0 API tokens): %r -> %r", raw_prompt, local_reply)
                    self._append_chat_pair(raw_prompt, local_reply)
                    return local_reply
                route = "chat"
                self.last_route = route

            preflight = self._preflight_error()
            if preflight:
                return preflight

            if route == "chat":
                return self._run_lightweight_chat(effective_prompt)

            if self.full_desktop and (
                self._agent is None or "run_conversation" not in getattr(self._agent, "__dict__", {})
            ):
                desk_res = self.run_desktop_task(effective_prompt)
                reply_text = str(desk_res.get("spoken_reply") or desk_res.get("final_response") or "").strip()
                err_text = str(desk_res.get("error") or "").strip()
                if not desk_res.get("ok") and err_text:
                    classified = classify_api_error(err_text)
                    if classified:
                        raise HermesAPIError(classified[0], spoken_alert=classified[1])
                self._append_chat_pair(raw_prompt, reply_text)
                return reply_text

            return self._run_agentic_hermes(effective_prompt)

    def generate_structured_json(self, system_prompt: str, user_prompt: str) -> dict[str, Any]:
        """Generate structured JSON via the active configured LLM client (zero retries on 429)."""
        with self._run_lock:
            preflight = self._preflight_error()
            if preflight:
                raise RuntimeError(preflight)

            client = self._chat_client or getattr(self._agent, "client", None)
            if client is None:
                raise RuntimeError(f"LLM client is not initialized for {self.provider}.")

            kwargs: dict[str, Any] = {
                "model": self.model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "temperature": 0.35,
                "max_tokens": 1024,
            }
            if self.provider == "nvidia":
                kwargs["extra_body"] = {"chat_template_kwargs": {"enable_thinking": False}}
            elif self.provider == "zai":
                kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
            elif self.provider == "openrouter":
                kwargs["extra_body"] = {"reasoning": {"effort": "none"}}
            try:
                resp = client.chat.completions.create(**kwargs)
            except Exception as exc:
                classified = classify_api_error(exc)
                if classified:
                    clean_msg, spoken_alert = classified
                    raise HermesAPIError(clean_msg, spoken_alert=spoken_alert) from exc
                raise
            content = resp.choices[0].message.content if resp.choices else ""
            return _extract_json_object(str(content or ""))
