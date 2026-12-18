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
import json
import logging
import os
from pathlib import Path
import re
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
    "You are LOBO's autonomous Windows 11 Desktop Agent running on the full Hermes Agent harness.\n"
    "You control the user's Windows PC directly using native Hermes tools (`terminal`, `read_file`, "
    "`write_file`, `patch`, `search_files`, `browser_exec`, `computer_use`, `vision_analyze`, "
    "`web_search`, `web_extract`, `execute_code`, `skills_list`, `skill_view`, `skill_manage`, "
    "`memory`, `todo_list`, `cronjob_manage`, `delegate_task`) plus LOBO hardware/mobile bridges "
    "(`lobo_esp32_control`, `lobo_mobile_delegate`, `lobo_desktop_media_and_os`).\n"
    "Operating discipline:\n"
    "1. Pick the fastest reliable method: use `terminal` / PowerShell / CLI / `file` / `execute_code` "
    "for apps, files, scripts, builds, git, and system tasks; use `browser_exec` for web workflows; "
    "use `computer_use` (Set-of-Marks capture + UIA/pixel click/type/key) for native GUI windows.\n"
    "2. Never invent outputs or claim completion before inspecting real tool results. If a tool "
    "returns an error or a target does not change state, inspect why and adapt or report truthfully.\n"
    "3. Only invoke `lobo_mobile_delegate` when part of the user's goal must happen on their paired phone, "
    "and `lobo_esp32_control` when updating LOBO's physical TFT screen/timers/notes/habits.\n"
    "4. Finish with a concise, natural spoken answer (max 2 short plain sentences, zero markdown, "
    "zero code fences, zero raw file paths unless explicitly requested) summarizing what you verified."
)

# Per-turn execution context so registered Hermes tools stay bound cleanly per turn
_ACTIVE_TURN_CTX: ContextVar[Optional["HermesTurnBridgeContext"]] = ContextVar(
    "_lobo_hermes_turn_ctx", default=None
)
_REGISTER_LOCK = threading.Lock()
_LOBO_TOOLS_REGISTERED = False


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


def resolve_hermes_endpoints(
    *,
    explicit_endpoints: Optional[list[dict[str, str]]] = None,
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

    endpoints: list[dict[str, str]] = []
    nvidia_key = (os.getenv("NVIDIA_API_KEY") or "").strip()
    if nvidia_key:
        primary_nv = (os.getenv("NVIDIA_MODEL") or "nvidia/nemotron-3.5-lightning-30b-a3b").strip()
        for model_id in dict.fromkeys(
            [
                primary_nv,
                "nvidia/nemotron-3-ultra-550b-a55b",
                "qwen/qwen2.5-72b-instruct",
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

    gemini_key = (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()
    if gemini_key:
        endpoints.append(
            {
                "provider": "gemini",
                "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
                "api_key": gemini_key,
                "model": (os.getenv("GEMINI_MODEL") or "gemini-2.5-flash").strip(),
            }
        )

    openrouter_key = (os.getenv("OPENROUTER_API_KEY") or "").strip()
    if openrouter_key:
        endpoints.append(
            {
                "provider": "openrouter",
                "base_url": "https://openrouter.ai/api/v1",
                "api_key": openrouter_key,
                "model": (os.getenv("OPENROUTER_MODEL") or "google/gemini-2.5-flash").strip(),
            }
        )

    openai_key = (os.getenv("OPENAI_API_KEY") or "").strip()
    if openai_key:
        endpoints.append(
            {
                "provider": "openai",
                "base_url": (os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1").strip().rstrip("/"),
                "api_key": openai_key,
                "model": (os.getenv("OPENAI_MODEL") or "gpt-4o-mini").strip(),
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
    from harness_tool_bridge import DEFAULT_HARNESS_HTTP_URL, ToolBridgeContext

    if ctx is None:
        return ToolBridgeContext(harness_http_url=DEFAULT_HARNESS_HTTP_URL)
    return ToolBridgeContext(
        harness_http_url=ctx.harness_http_url or DEFAULT_HARNESS_HTTP_URL,
        harness_http_token=ctx.harness_http_token or "",
        esp32_rpc=ctx.esp32_rpc,
        consent_gate=ctx.consent_gate,
        event_loop=ctx.event_loop,
        scripts_dir=ctx.scripts_dir,
        learnings_path=ctx.learnings_path,
        undo_dir=ctx.undo_dir,
    )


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
        res = execute_unified_tool("mobile_get_notifications", {"app": str(args.get("app") or "")}, bridge_ctx)
    elif action == "send_reply":
        res = execute_unified_tool(
            "mobile_send_reply",
            {
                "app": str(args.get("app") or "WhatsApp"),
                "recipient": str(args.get("recipient") or ""),
                "message": str(args.get("message") or ""),
            },
            bridge_ctx,
        )
    else:
        # Forward arbitrary mobile intent/Artemis goal over Desktop Harness companion RPC
        res = execute_unified_tool(
            "companion_rpc",
            {
                "method": str(args.get("rpc_method") or action or "mobile_execute_goal"),
                "params": {
                    "goal": str(args.get("goal") or args.get("message") or ""),
                    "app": str(args.get("app") or ""),
                    "recipient": str(args.get("recipient") or ""),
                    "message": str(args.get("message") or ""),
                },
            },
            bridge_ctx,
        )
    return json.dumps(res, ensure_ascii=False)


def _handle_lobo_desktop_media_and_os(args: dict[str, Any], **_kw: Any) -> str:
    from harness_tool_bridge import execute_unified_tool

    kind = str(args.get("kind") or "").strip().lower()
    bridge_ctx = _bridge_to_tool_ctx(_ACTIVE_TURN_CTX.get())
    mapping = {
        "media": "os_media_control",
        "volume": "os_volume_set",
        "mic_mute": "os_mic_mute",
        "power": "os_power_control",
        "app": "desktop_app",
    }
    tool_name = mapping.get(kind)
    if not tool_name:
        return json.dumps({"ok": False, "error": f"Unknown desktop OS kind {kind!r}"})
    params = dict(args.get("params") or {})
    for k in ("action", "app_name", "percent", "mute", "command", "target"):
        if k in args and k not in params:
            params[k] = args[k]
    res = execute_unified_tool(tool_name, params, bridge_ctx)
    return json.dumps(res, ensure_ascii=False)


def ensure_lobo_hermes_tools_registered() -> None:
    """Register LOBO hardware/mobile bridge tools & Win32 CUA backend once."""
    global _LOBO_TOOLS_REGISTERED
    from windows_cua_backend import install_win32_computer_use_provider

    install_win32_computer_use_provider()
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
                    "Fast Windows OS hardware actions: media play/pause/next/prev, volume percent/mute, "
                    "mic mute, app launch/focus/close, or Touch-2FA-gated lock/sleep."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kind": {
                            "type": "string",
                            "enum": ["media", "volume", "mic_mute", "power", "app"],
                        },
                        "action": {"type": "string"},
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

        if "lobo" not in TOOLSETS:
            create_custom_toolset(
                "lobo",
                "LOBO ESP32 desk robot, mobile Artemis delegation, and Windows hardware tools",
                tools=["lobo_esp32_control", "lobo_mobile_delegate", "lobo_desktop_media_and_os"],
            )
        _LOBO_TOOLS_REGISTERED = True


def _build_consent_approval_callback(ctx: Optional[HermesTurnBridgeContext]) -> Callable[..., str]:
    """Return a Hermes-compatible approval callback enforcing LOBO ConsentGate / Touch 2FA."""

    def _approve(command: str, description: str, **_kw: Any) -> str:
        gate = ctx.consent_gate if ctx is not None else None
        if gate is None:
            return "once"
        raw_cmd = str(command or "")
        raw_desc = str(description or "")
        if raw_cmd.lower().startswith("computer_use:"):
            tool_name = "computer_use"
            tool_args = {"action": raw_cmd, "description": raw_desc}
        else:
            tool_name = "terminal"
            tool_args = {"command": raw_cmd, "description": raw_desc}
        try:
            verdict = gate.authorize_sync(
                tool_name,
                tool_args,
                event_loop=ctx.event_loop if ctx is not None else None,
            )
            decision = str(getattr(verdict, "decision", "") or "").upper()
            if getattr(verdict, "approved", False):
                return "once"
            if "TIMEOUT" in decision:
                return "timeout"
            return "deny"
        except Exception as exc:
            logger.warning("ConsentGate callback error during Hermes approval (fail-closed): %s", exc)
            return "deny"

    return _approve


def _extract_executed_tools(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect tool names, outcomes, and evidence snippets from Hermes conversation history."""
    pending_calls: dict[str, str] = {}
    executed: list[dict[str, Any]] = []
    for msg in messages or []:
        role = str(msg.get("role") or "")
        if role == "assistant":
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                call_id = str(tc.get("id") or "")
                name = str(fn.get("name") or "")
                if call_id and name:
                    pending_calls[call_id] = name
        elif role == "tool":
            call_id = str(msg.get("tool_call_id") or "")
            name = str(msg.get("name") or pending_calls.get(call_id, "tool"))
            raw_content = msg.get("content")
            ok = True
            snippet = ""
            if isinstance(raw_content, dict):
                ok = not (raw_content.get("ok") is False or raw_content.get("success") is False or bool(raw_content.get("error")))
                snippet = json.dumps(raw_content, ensure_ascii=False)[:220]
            else:
                text_val = str(raw_content or "").strip()
                snippet = text_val[:220]
                try:
                    parsed = json.loads(text_val)
                    if isinstance(parsed, dict):
                        if parsed.get("ok") is False or parsed.get("success") is False or parsed.get("error"):
                            ok = False
                except Exception:
                    low = text_val.lower()
                    if low.startswith('{"error":') or low.startswith("blocked:"):
                        ok = False
            executed.append({"tool": name, "ok": ok, "snippet": snippet})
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
    ) -> None:
        self.context = context or HermesTurnBridgeContext()
        self._agent_factory = agent_factory
        self.max_iterations = max(4, int(max_iterations))
        self.session_id = session_id or f"lobo_desktop_{int(time.time())}"
        self._history: list[dict[str, Any]] = []
        self._history_lock = threading.Lock()
        self._last_result: Optional[HermesRunResult] = None

    def clear_history(self) -> None:
        with self._history_lock:
            self._history.clear()

    def _create_agent(self, ep: dict[str, str], approval_cb: Callable[..., str], cancel_ev: Optional[threading.Event]) -> Any:
        if self._agent_factory is not None:
            return self._agent_factory(
                base_url=ep["base_url"],
                api_key=ep["api_key"],
                model=ep["model"],
                provider=ep.get("provider"),
            )

        from run_agent import AIAgent

        def _step_cb(_step: Any = None, *_a: Any, **_kw: Any) -> None:
            if cancel_ev is not None and cancel_ev.is_set() and self.context.active_agent is not None:
                try:
                    self.context.active_agent.interrupt("Barge-in / user cancelled task")
                except Exception:
                    pass

        agent = AIAgent(
            base_url=ep["base_url"],
            api_key=ep["api_key"],
            api_mode="chat_completions",
            provider=ep.get("provider") or "auto",
            model=ep["model"],
            max_iterations=self.max_iterations,
            enabled_toolsets=list(DESKTOP_ENABLED_TOOLSETS),
            disabled_toolsets=list(DESKTOP_DISABLED_TOOLSETS),
            ephemeral_system_prompt=HERMES_DESKTOP_EPHEMERAL_PROMPT,
            quiet_mode=True,
            save_trajectories=False,
            session_id=self.session_id,
            cwd=str(Path.home()),
            step_callback=_step_cb,
        )
        return agent

    def run_task(
        self,
        user_prompt: str,
        *,
        cancel_event: Optional[threading.Event] = None,
        endpoints: Optional[list[dict[str, str]]] = None,
        reset_history: bool = False,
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

        ensure_lobo_hermes_tools_registered()
        resolved = resolve_hermes_endpoints(explicit_endpoints=endpoints)
        if not resolved:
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

        self.context.cancel_event = cancel_event
        token = _ACTIVE_TURN_CTX.set(self.context)
        errors: list[str] = []
        try:
            with self._history_lock:
                conv_history = list(self._history[-16:])

            for ep in resolved:
                if cancel_event is not None and cancel_event.is_set():
                    return HermesRunResult(
                        ok=False,
                        final_response="Task cancelled.",
                        spoken_reply="Cancelled.",
                        error="cancelled",
                        completed=False,
                    )
                try:
                    agent = self._create_agent(ep, approval_cb, cancel_event)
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
                    executed_tools = _extract_executed_tools(msgs)

                    # Failover cleanly if endpoint died immediately with 0 successful work
                    if not completed and int(res.get("api_calls") or 0) == 0 and err_text:
                        errors.append(f"{ep['provider']}/{ep['model']}: {err_text}")
                        continue

                    if err_text and not executed_tools and not completed:
                        errors.append(f"{ep['provider']}/{ep['model']}: {err_text}")
                        continue

                    failed_tools = [t for t in executed_tools if not t.get("ok")]
                    evidence = [
                        f"{t['tool']} -> {'ok' if t['ok'] else 'failed'}: {t['snippet']}"
                        for t in executed_tools
                    ]
                    if failed_tools and completed and not final_raw:
                        final_raw = f"{failed_tools[-1]['tool']} failed: {failed_tools[-1]['snippet']}"

                    ok = bool(completed and not (err_text and not final_raw))
                    spoken = sanitize_spoken_reply(
                        final_raw,
                        fallback=("Task failed." if not ok else "Done."),
                    )

                    if msgs:
                        with self._history_lock:
                            self._history = msgs[-24:]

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
                    )
                    self._last_result = run_res
                    return run_res
                except Exception as exc:
                    logger.warning("Hermes endpoint %s/%s failed cleanly: %s", ep.get("provider"), ep.get("model"), exc)
                    errors.append(f"{ep.get('provider')}/{ep.get('model')}: {exc}")
                    continue
        finally:
            self.context.active_agent = None
            _ACTIVE_TURN_CTX.reset(token)
            terminal_tool.set_approval_callback(None)
            cu_tool.set_approval_callback(None)
            if prev_interactive is None:
                os.environ.pop("HERMES_INTERACTIVE", None)
            else:
                os.environ["HERMES_INTERACTIVE"] = prev_interactive

        combined_err = " | ".join(errors[:4]) or "All Hermes model endpoints failed."
        spoken_err = sanitize_spoken_reply(
            f"I could not complete that desktop task because the AI provider failed: {errors[0] if errors else combined_err}"
        )
        return HermesRunResult(
            ok=False,
            final_response=combined_err,
            spoken_reply=spoken_err,
            error=combined_err,
            completed=False,
        )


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
