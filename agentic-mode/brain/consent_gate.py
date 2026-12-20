"""3-Tier Capability Sandbox & Physical Touch 2FA Consent Gate.

Every tool call from Hermes Agent (or external RPC) MUST pass through this gate
before execution. There are NO bypasses:
  - TIER_1_SAFE: Read-only / safe inspection / media status -> execute immediately.
  - TIER_2_WORKFLOW: Safe workflow / app launch / test run -> notify UI & ESP32, then execute.
  - TIER_3_2FA_REQUIRED: File deletion, file writes/patches, process kill, shell writes,
    destructive or unrecognized commands -> MUST block, emit TOUCH_2FA_CHALLENGE (0x50)
    to ESP32-S3 and Virtual ESP32, and wait for physical touch approval before timeout.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import re
import secrets
import shlex
import threading
import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any, Awaitable, Callable, Optional

from .auth_rbac import redact_secrets, role_allows
from .pb_protocol import (
    APPROVED_TOUCH_DECISIONS,
    DENIED_TOUCH_DECISIONS,
    VALID_TOUCH_DECISIONS,
    verify_touch_2fa_hmac,
)

logger = logging.getLogger(__name__)


class RiskTier(str, Enum):
    TIER_1_SAFE = "TIER_1_SAFE"
    TIER_2_WORKFLOW = "TIER_2_WORKFLOW"
    TIER_3_2FA_REQUIRED = "TIER_3_2FA_REQUIRED"


# Hardline catastrophic patterns that are ALWAYS refused even with touch approval
_HARDLINE_PATTERNS = [
    re.compile(r"(?:^|[;&|`\n]|\$\()\s*(?:sudo\s+)?rm\s+(-[^\s]*\s+)*(/|/\*|~|\$HOME|\$\{HOME\})\s*(?:$|[;&|`\n)])", re.IGNORECASE),
    re.compile(r"\bmkfs(?:\.[a-z0-9]+)?\b", re.IGNORECASE),
    re.compile(r"\bdd\b[^\n]*\bof=/dev/(?:sd|nvme|hd|mmcblk|vd|xvd)[a-z0-9]*", re.IGNORECASE),
    re.compile(r":\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:"),
]

# Sensitive paths blocked from unapproved reads / all writes
_SENSITIVE_PATH_PATTERNS = [
    re.compile(r"(?:^|[\\/])\.ssh(?:[\\/]|$)", re.IGNORECASE),
    re.compile(r"(?:^|[\\/])\.aws(?:[\\/]|$)", re.IGNORECASE),
    re.compile(r"(?:^|[\\/])\.gnupg(?:[\\/]|$)", re.IGNORECASE),
    re.compile(r"(?:^|[\\/])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$", re.IGNORECASE),
    re.compile(r"(?:^|[\\/])\.env(?:\.local|\.prod)?$", re.IGNORECASE),
]

# Read-only safe shell commands (segment base executable)
_TIER1_READONLY_CMDS = frozenset(
    {
        "ls",
        "dir",
        "pwd",
        "whoami",
        "id",
        "date",
        "uptime",
        "uname",
        "hostname",
        "df",
        "free",
        "ps",
        "top",
        "htop",
        "nvidia-smi",
        "which",
        "where",
        "whereis",
        "echo",
        "printf",
        "cat",
        "head",
        "tail",
        "wc",
        "grep",
        "egrep",
        "fgrep",
        "rg",
        "stat",
        "file",
        "du",
        "lscpu",
        "lsusb",
        "lsblk",
    }
)

_TIER1_GIT_SUBCMDS = frozenset({"status", "log", "diff", "show", "branch", "tag", "rev-parse"})

_TIER2_WORKFLOW_CMDS = frozenset(
    {
        "xdg-open",
        "open",
        "start",
        "playerctl",
        "pactl",
        "wpctl",
        "notify-send",
        "pytest",
        "code",
        "gedit",
        "gnome-calculator",
        "calc",
        "notepad",
        "rhythmbox",
        "spotify",
    }
)

_TIER3_DANGEROUS_CMDS = frozenset(
    {
        "rm",
        "rmdir",
        "unlink",
        "shred",
        "del",
        "erase",
        "remove-item",
        "kill",
        "pkill",
        "killall",
        "taskkill",
        "stop-process",
        "mv",
        "cp",
        "touch",
        "mkdir",
        "tee",
        "chmod",
        "chown",
        "chgrp",
        "ln",
        "truncate",
        "dd",
        "mkfs",
        "fdisk",
        "parted",
        "shutdown",
        "reboot",
        "halt",
        "poweroff",
        "systemctl",
        "service",
        "sudo",
        "su",
        "doas",
        "apt",
        "apt-get",
        "dpkg",
        "yum",
        "dnf",
        "pacman",
        "pip",
        "pip3",
        "uv",
        "npm",
        "pnpm",
        "yarn",
        "curl",
        "wget",
        "python",
        "python3",
        "node",
        "bash",
        "sh",
        "zsh",
        "dash",
        "powershell",
        "pwsh",
        "cmd",
        "eval",
        "exec",
        "env",
        "printenv",
    }
)

_TIER1_EXPLICIT_ACTIONS = frozenset(
    {
        "read_file",
        "search_files",
        "system_info",
        "media_play_pause",
        "media_next",
        "media_prev",
        "media_control",
        "set_volume",
        "toggle_system_mute",
        "toggle_mic_mute",
        "get_status",
        "telemetry_sync",
    }
)

_TIER2_EXPLICIT_ACTIONS = frozenset(
    {
        "open_app",
        "launch_app",
        "run_safe_script",
        "show_notification",
        "switch_desktop",
    }
)

_TIER3_EXPLICIT_ACTIONS = frozenset(
    {
        "write_file",
        "patch",
        "delete_file",
        "file_delete",
        "file_write",
        "file_write_text",
        "file_batch_rename",
        "empty_trash",
        "delete_temp_files",
        "kill_process",
        "process_kill",
        "sys_kill_process",
        "shell_write",
        "run_powershell",
        "dev_run_pipeline",
        "dev_git_commit",
        "execute_shell_workflow",
        "script_create",
        "script_run",
        "script_run_async",
        "script_delete",
        "system_shutdown",
        "system_reboot",
        "os_lock_workstation",
        "os_organize_downloads",
        "os_app_close",
        "partner_execute",
    }
)

_NON_PATH_TEXT_KEYS = frozenset(
    {
        "content",
        "code",
        "script",
        "description",
        "commitMessage",
        "body",
        "message",
        "title",
        "explanation",
    }
)


def _has_sensitive_path(value: Any) -> Optional[str]:
    if isinstance(value, str):
        if "\x00" in value:
            return "Null byte in path"
        if any(pat.search(value) for pat in _SENSITIVE_PATH_PATTERNS):
            return f"Access to sensitive path blocked: {value}"
        return None
    if isinstance(value, dict):
        for k, v in value.items():
            if str(k) in _NON_PATH_TEXT_KEYS:
                continue
            err = _has_sensitive_path(v)
            if err:
                return err
    elif isinstance(value, (list, tuple)):
        for v in value:
            err = _has_sensitive_path(v)
            if err:
                return err
    return None


def _is_hardline_command(command: str) -> Optional[str]:
    for pat in _HARDLINE_PATTERNS:
        if pat.search(command):
            return f"Hardline destructive command unconditionally refused: {command[:80]}"
    return None


def _classify_shell_command(command: str) -> tuple[RiskTier, str]:
    cmd = (command or "").strip()
    if not cmd:
        return RiskTier.TIER_3_2FA_REQUIRED, "Empty shell command"

    # Any redirection, subshell substitution, or inline write operator -> Tier 3
    if any(tok in cmd for tok in (">", ">>", "$(", "`", "<<")):
        return RiskTier.TIER_3_2FA_REQUIRED, f"Shell write/subshell: {cmd[:48]}"

    # Split compound command lines by ;, &&, ||, |, newline
    segments = [seg.strip() for seg in re.split(r"(?:&&|\|\||[;|\n])", cmd) if seg.strip()]
    if not segments:
        return RiskTier.TIER_3_2FA_REQUIRED, f"Shell command: {cmd[:48]}"

    highest = RiskTier.TIER_1_SAFE
    is_windows = os.name == "nt"
    for seg in segments:
        try:
            tokens = shlex.split(seg, posix=not is_windows)
            if is_windows:
                tokens = [
                    tok[1:-1]
                    if len(tok) >= 2 and ((tok[0] == '"' and tok[-1] == '"') or (tok[0] == "'" and tok[-1] == "'"))
                    else tok
                    for tok in tokens
                ]
        except ValueError:
            return RiskTier.TIER_3_2FA_REQUIRED, f"Unparsed shell syntax: {cmd[:48]}"

        if not tokens:
            continue

        # Skip leading VAR=val env prefixes
        idx = 0
        while idx < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=.*", tokens[idx]):
            idx += 1
        if idx >= len(tokens):
            continue

        exe_raw = tokens[idx].replace("\\", "/").rsplit("/", 1)[-1].lower()
        exe = re.sub(r"\.(?:exe|cmd|bat|ps1)$", "", exe_raw)
        rest = tokens[idx + 1 :]

        if exe in _TIER3_DANGEROUS_CMDS:
            return RiskTier.TIER_3_2FA_REQUIRED, f"Shell {exe}: {cmd[:48]}"

        if exe == "find":
            if any(
                flag in rest
                for flag in ("-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls")
            ):
                return RiskTier.TIER_3_2FA_REQUIRED, f"Destructive find: {cmd[:48]}"
            continue

        if exe == "sed":
            if any(
                arg == "-i" or arg.startswith("-i") or arg == "--in-place" or arg.startswith("--in-place=")
                or re.search(r"(?:^|[;/\s])e\s*$", arg)
                for arg in rest
            ):
                return RiskTier.TIER_3_2FA_REQUIRED, f"In-place/exec sed edit: {cmd[:48]}"
            continue

        if exe == "rg":
            if any(arg == "--pre" or arg.startswith("--pre=") or arg == "--pre-glob" or arg.startswith("--pre-glob=") for arg in rest):
                return RiskTier.TIER_3_2FA_REQUIRED, f"ripgrep preprocessor exec: {cmd[:48]}"
            continue

        if exe == "git":
            if any(arg == "--output" or arg.startswith("--output=") for arg in rest):
                return RiskTier.TIER_3_2FA_REQUIRED, f"Git file output: {cmd[:48]}"
            sub = rest[0].lower() if rest else ""
            if sub in _TIER1_GIT_SUBCMDS:
                continue
            if sub in {"fetch", "status"}:
                highest = RiskTier.TIER_2_WORKFLOW
                continue
            return RiskTier.TIER_3_2FA_REQUIRED, f"Git mutation ({sub}): {cmd[:48]}"

        if exe in _TIER1_READONLY_CMDS:
            continue

        if exe in _TIER2_WORKFLOW_CMDS:
            highest = RiskTier.TIER_2_WORKFLOW
            continue

        # Fail-closed: unrecognized commands require physical Tier-3 approval
        return RiskTier.TIER_3_2FA_REQUIRED, f"Shell command ({exe}): {cmd[:48]}"

    label = f"Safe info: {cmd[:44]}" if highest == RiskTier.TIER_1_SAFE else f"Workflow: {cmd[:44]}"
    return highest, label


_SAFE_PY_MODULES = frozenset(
    {
        "math",
        "cmath",
        "statistics",
        "decimal",
        "fractions",
        "numbers",
        "datetime",
        "time",
        "calendar",
        "re",
        "json",
        "csv",
        "collections",
        "itertools",
        "functools",
        "operator",
        "string",
        "textwrap",
        "random",
        "hashlib",
        "base64",
        "uuid",
        "unicodedata",
        "difflib",
        "bisect",
        "heapq",
        "copy",
        "dataclasses",
        "typing",
        "enum",
        "array",
        "struct",
        "zlib",
        "gzip",
        "bz2",
        "lzma",
        "html",
        "ipaddress",
        "pprint",
        "urllib.parse",
    }
)

_BLOCKED_PY_CALL_NAMES = frozenset(
    {
        "open",
        "FileIO",
        "eval",
        "exec",
        "compile",
        "__import__",
        "input",
        "breakpoint",
        "globals",
        "locals",
        "vars",
        "getattr",
        "setattr",
        "delattr",
        "dir",
        "memoryview",
        "type",
    }
)

_BLOCKED_PY_ATTR_NAMES = frozenset(
    {
        "open",
        "write",
        "writelines",
        "write_text",
        "write_bytes",
        "truncate",
        "unlink",
        "remove",
        "rmdir",
        "mkdir",
        "makedirs",
        "touch",
        "rename",
        "replace",
        "rmtree",
        "chmod",
        "chown",
        "symlink_to",
        "hardlink_to",
        "system",
        "popen",
        "kill",
        "terminate",
        "execv",
        "execl",
        "spawn",
    }
)


def _classify_execute_code(code: str) -> tuple[RiskTier, str]:
    """Fail-closed AST classifier for Python ``execute_code``.

    Pure math/data/read-only inspection scripts using whitelisted stdlib modules
    run at TIER_2_WORKFLOW; any mutation, I/O write, subprocess, network, unknown
    import, dunder access, or syntax error requires TIER_3_2FA_REQUIRED.
    """
    import ast

    raw = str(code or "").strip()
    if not raw or len(raw) > 20_000:
        return RiskTier.TIER_3_2FA_REQUIRED, "execute_code: empty/oversized"
    try:
        tree = ast.parse(raw)
    except SyntaxError:
        return RiskTier.TIER_3_2FA_REQUIRED, "execute_code: unparsed Python"

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                mod = str(alias.name or "").strip()
                root = mod.split(".")[0]
                if mod not in _SAFE_PY_MODULES and root not in _SAFE_PY_MODULES:
                    return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code import ({mod[:28]})"
        elif isinstance(node, ast.ImportFrom):
            mod = str(node.module or "").strip()
            if node.level or not mod:
                return RiskTier.TIER_3_2FA_REQUIRED, "execute_code relative import"
            root = mod.split(".")[0]
            if mod not in _SAFE_PY_MODULES and root not in _SAFE_PY_MODULES:
                return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code import ({mod[:28]})"
        elif isinstance(node, ast.Attribute):
            attr = str(node.attr or "")
            if attr.startswith("_") or attr in _BLOCKED_PY_ATTR_NAMES:
                return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code attr ({attr[:28]})"
        elif isinstance(node, ast.Name):
            if str(node.id or "").startswith("__"):
                return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code dunder ({node.id[:28]})"
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in _BLOCKED_PY_CALL_NAMES:
                return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code call ({node.func.id})"
            if isinstance(node.func, ast.Attribute) and node.func.attr in _BLOCKED_PY_ATTR_NAMES:
                return RiskTier.TIER_3_2FA_REQUIRED, f"execute_code method ({node.func.attr})"

    return RiskTier.TIER_2_WORKFLOW, "Safe Python computation/inspection"


def classify_tool_call(
    tool_name: str, args: dict[str, Any] | None = None
) -> tuple[RiskTier, str]:
    """Deterministically classify a tool call into TIER_1_SAFE / TIER_2_WORKFLOW / TIER_3_2FA_REQUIRED."""
    args = args or {}
    name = (tool_name or "").strip()

    if name in {"read_file", "search_files"}:
        target = args.get("path") or args.get("target") or args.get("directory") or ""
        return RiskTier.TIER_1_SAFE, f"{name}: {str(target)[:40]}"

    if name in {"write_file", "patch"}:
        target = args.get("path") or args.get("file_path") or "file"
        short_name = PurePosixPath(str(target).replace("\\", "/")).name or str(target)
        return RiskTier.TIER_3_2FA_REQUIRED, f"{name}: {short_name}"[:60]

    if name == "process":
        action = str(args.get("action") or "list").strip().lower()
        if action in {"list", "poll", "log"}:
            return RiskTier.TIER_1_SAFE, f"process.{action}"
        sid = str(args.get("session_id") or args.get("pid") or "")
        return RiskTier.TIER_3_2FA_REQUIRED, f"Process {action} {sid}".strip()[:60]

    if name == "terminal":
        command = str(args.get("command") or "")
        return _classify_shell_command(command)

    if name == "execute_code":
        return _classify_execute_code(str(args.get("code") or ""))

    if name == "chrome_control":
        action = str(args.get("action") or "").strip().lower()
        target = str(args.get("target") or "").strip()
        if action == "list_tabs":
            return RiskTier.TIER_1_SAFE, "Chrome: list tabs"
        if action == "close_tab":
            if target.lower() in ("", "all", "*", "all_tabs"):
                return RiskTier.TIER_3_2FA_REQUIRED, "Close all Chrome tabs"
            return RiskTier.TIER_2_WORKFLOW, f"Chrome close_tab: {target[:36]}"
        if action in {"open_url", "new_tab", "switch_tab", "launch_chrome_debug"}:
            return RiskTier.TIER_2_WORKFLOW, f"Chrome {action}: {target[:36]}".strip(": ")
        return RiskTier.TIER_3_2FA_REQUIRED, f"Chrome {action or 'unknown'}"

    if name == "desktop_app":
        action = str(args.get("action") or "launch").strip().lower()
        app_name = str(args.get("app_name") or "").strip()
        if action in {"launch", "focus"} and app_name:
            return RiskTier.TIER_2_WORKFLOW, f"App {action}: {app_name[:40]}"
        return RiskTier.TIER_3_2FA_REQUIRED, f"Desktop app {action} {app_name}".strip()[:60]

    if name in _TIER1_EXPLICIT_ACTIONS:
        return RiskTier.TIER_1_SAFE, name[:60]

    if name in _TIER2_EXPLICIT_ACTIONS:
        target = args.get("app") or args.get("appSlug") or args.get("script") or name
        return RiskTier.TIER_2_WORKFLOW, f"{name}: {str(target)[:40]}"

    if name in _TIER3_EXPLICIT_ACTIONS:
        return RiskTier.TIER_3_2FA_REQUIRED, f"{name}"[:60]

    if name == "computer_use":
        act = str(args.get("action") or args.get("description") or "").strip().lower()
        if any(k in act for k in ("screenshot", "observe", "inspect", "list_windows", "cursor")):
            return RiskTier.TIER_1_SAFE, f"Inspect screen: {act[:36]}"
        return RiskTier.TIER_2_WORKFLOW, f"Desktop UI: {(act or 'interact')[:42]}"

    if name == "automation":
        title = str(args.get("title") or args.get("name") or "Automation Task")
        return RiskTier.TIER_3_2FA_REQUIRED, title[:60]

# Fail-closed default for any unknown action
    return RiskTier.TIER_3_2FA_REQUIRED, f"Approve {name}"[:60]


# Phase-2 strict five-action policy (+ hardware-signed shutdown/delete)
PHASE2_ALLOWED_ACTIONS = frozenset(
    {"open_app", "timer", "reminder", "music", "lock_screen"}
)
PHASE2_HARDWARE_2FA_ACTIONS = frozenset({"shutdown", "delete"})


def _map_to_phase2_action(tool_name: str, args: dict[str, Any] | None = None) -> Optional[str]:
    """Map a tool invocation onto the canonical Phase-2 policy action name, if any."""
    args = args or {}
    name = (tool_name or "").strip().lower()
    if name in {"open_app", "launch_app", "desktop_app"}:
        act = str(args.get("action") or "launch").strip().lower()
        return "open_app" if act in {"launch", "focus", ""} else None
    if name in {"timer", "set_timer", "start_timer", "cancel_timer"}:
        return "timer"
    if name in {"reminder", "set_reminder", "add_reminder", "list_reminders"}:
        return "reminder"
    if name in {
        "music",
        "media_play_pause",
        "media_next",
        "media_prev",
        "media_control",
        "set_volume",
        "toggle_system_mute",
    }:
        return "music"
    if name in {"lock_screen", "os_lock_workstation"}:
        return "lock_screen"
    if name in {"shutdown", "system_shutdown", "system_reboot", "reboot"}:
        return "shutdown"
    if name in {
        "delete",
        "delete_file",
        "file_delete",
        "empty_trash",
        "delete_temp_files",
        "script_delete",
    }:
        return "delete"
    if name == "terminal":
        cmd = str(args.get("command") or "").strip().lower()
        first = cmd.split()[0] if cmd else ""
        if first in {"shutdown", "reboot", "poweroff", "halt"}:
            return "shutdown"
        if first in {"rm", "del", "erase", "unlink", "rmdir", "remove-item"}:
            return "delete"
    return None


def is_phase2_strict_mode(actor_role: str = "owner", strict_policy: bool | None = None) -> bool:
    """Return True when the Phase-2 strict five-action policy should be enforced."""
    if strict_policy is not None:
        return bool(strict_policy)
    env_flag = os.getenv("LOBO_STRICT_PHASE2_POLICY", "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
    if env_flag:
        return True
    role = (actor_role or "owner").strip().lower()
    return role in {"user", "guest"}


def evaluate_phase2_policy(
    tool_name: str,
    args: dict[str, Any] | None = None,
    *,
    actor_role: str = "owner",
    strict_policy: bool | None = None,
) -> tuple[bool, bool, str]:
    """Evaluate Phase-2 strict policy.

    Returns (allowed, requires_hw_2fa, reason).
    When strict mode is inactive (owner/admin without LOBO_STRICT_PHASE2_POLICY=1),
    full existing capabilities remain enabled.
    """
    if not is_phase2_strict_mode(actor_role=actor_role, strict_policy=strict_policy):
        return True, False, ""
    canonical = _map_to_phase2_action(tool_name, args)
    if canonical in PHASE2_ALLOWED_ACTIONS:
        return True, False, f"phase2_allowed:{canonical}"
    if canonical in PHASE2_HARDWARE_2FA_ACTIONS:
        return True, True, f"phase2_hw_2fa_required:{canonical}"
    return (
        False,
        False,
        f"BLOCKED by Phase-2 strict policy: '{tool_name}' is outside the allowed "
        "five-action set (open_app, timer, reminder, music, lock_screen) and "
        "hardware-signed shutdown/delete.",
    )


@dataclass
class ConsentResult:
    approved: bool
    tier: RiskTier
    decision: str
    action_title: str
    challenge_id: Optional[str] = None
    reason: Optional[str] = None


@dataclass
class _PendingChallenge:
    challenge_id: str
    action_title: str
    risk_tier: RiskTier
    nonce: str
    expires_mono: float
    event: threading.Event = field(default_factory=threading.Event)
    resolved: bool = False
    approved: bool = False
    decision: str = "TIMEOUT"
    source: str = ""


class ConsentGate:
    """Thread-safe & async-safe 3-Tier capability sandbox + physical Touch 2FA gate."""

    def __init__(
        self,
        *,
        timeout_ms: int = 15000,
        shared_secret: bytes | None = None,
        loop: asyncio.AbstractEventLoop | None = None,
        emit_challenge: Optional[Callable[[dict[str, Any]], Any]] = None,
        emit_notice: Optional[Callable[[dict[str, Any]], Any]] = None,
        allow_missing_shared_secret: bool | None = None,
        audit_log_path: Path | str | None = None,
        on_audit_entry: Optional[Callable[[dict[str, Any]], Any]] = None,
    ) -> None:
        self.timeout_ms = timeout_ms
        self._shared_secret = shared_secret
        self._loop = loop
        self._emit_challenge = emit_challenge
        self._emit_notice = emit_notice
        self._on_audit_entry = on_audit_entry
        env_audit_path = os.getenv("LOBO_AUDIT_LOG_PATH", "").strip()
        resolved_audit = audit_log_path if audit_log_path is not None else (env_audit_path or None)
        self.audit_log_path: Optional[Path] = Path(resolved_audit) if resolved_audit else None
        self._allow_missing_shared_secret = (
            bool(allow_missing_shared_secret)
            if allow_missing_shared_secret is not None
            else os.getenv("PETBOT_ALLOW_UNVERIFIED_2FA", "").strip().lower() in ("1", "true", "yes")
        )
        if self._shared_secret is None and not self._allow_missing_shared_secret:
            logger.warning(
                "ConsentGate initialized without shared_secret (DEVICE_SHARED_SECRET_HEX); "
                "hardware 2FA HMAC responses will be rejected unless PETBOT_ALLOW_UNVERIFIED_2FA=1 is set."
            )

        self._lock = threading.Lock()
        self._pending: dict[str, _PendingChallenge] = {}
        self._used_nonces: set[str] = set()
        self._audit_log: list[dict[str, Any]] = []
        self._plan_scopes: dict[str, dict[str, Any]] = {}

    @property
    def shared_secret(self) -> Optional[bytes]:
        return self._shared_secret

    def set_event_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def set_emitters(
        self,
        *,
        emit_challenge: Optional[Callable[[dict[str, Any]], Any]] = None,
        emit_notice: Optional[Callable[[dict[str, Any]], Any]] = None,
        on_audit_entry: Optional[Callable[[dict[str, Any]], Any]] = None,
    ) -> None:
        if emit_challenge is not None:
            self._emit_challenge = emit_challenge
        if emit_notice is not None:
            self._emit_notice = emit_notice
        if on_audit_entry is not None:
            self._on_audit_entry = on_audit_entry

    def _record_audit(
        self,
        entry: dict[str, Any],
        *,
        actor_user: str = "system",
        actor_role: str = "system",
    ) -> None:
        raw_entry = {
            **entry,
            "actorUser": str(entry.get("actorUser") or actor_user or "system"),
            "actorRole": str(entry.get("actorRole") or actor_role or "system"),
            "timestamp": time.time(),
            "action": str(entry.get("action") or entry.get("tool") or entry.get("title") or ""),
            "outcome": str(entry.get("outcome") or entry.get("decision") or ""),
        }
        redacted_entry = redact_secrets(raw_entry)
        with self._lock:
            self._audit_log.append(redacted_entry)
            if len(self._audit_log) > 500:
                self._audit_log = self._audit_log[-500:]
            if self.audit_log_path is not None:
                try:
                    self.audit_log_path.parent.mkdir(parents=True, exist_ok=True)
                    with open(self.audit_log_path, "a", encoding="utf-8") as fh:
                        fh.write(json.dumps(redacted_entry, separators=(",", ":")) + "\n")
                except OSError as exc:
                    logger.warning("Failed persisting audit JSONL entry: %s", exc)
        cb = self._on_audit_entry
        if cb is not None:
            try:
                self._dispatch_cb(cb, dict(redacted_entry))
            except Exception as exc:
                logger.debug("Audit callback dispatch skipped: %s", exc)

    def get_audit_log(self, *, actor_role: str | None = None) -> list[dict[str, Any]]:
        if actor_role is not None and not role_allows(actor_role, "admin"):
            raise PermissionError("Admin or owner role required to read audit log")
        with self._lock:
            return list(self._audit_log)

    def _dispatch_cb(self, cb: Optional[Callable[[dict[str, Any]], Any]], payload: dict[str, Any]) -> bool:
        if cb is None:
            return False
        res = cb(payload)
        if inspect.isawaitable(res):
            if self._loop is None:
                raise RuntimeError("Async emitter callback configured without an event loop")
            try:
                running_loop = asyncio.get_running_loop()
            except RuntimeError:
                running_loop = None
            if running_loop is self._loop:
                # We are inside the event loop thread; schedule task
                self._loop.create_task(res)
                return True
            fut = asyncio.run_coroutine_threadsafe(res, self._loop)
            return bool(fut.result(timeout=5.0))
        return bool(res) if isinstance(res, bool) else True

    def create_challenge_sync(
        self,
        action_title: str,
        *,
        timeout_ms: int | None = None,
        risk_tier: RiskTier = RiskTier.TIER_3_2FA_REQUIRED,
    ) -> dict[str, Any]:
        """Create and register a cryptographic 2FA challenge without waiting."""
        eff_timeout = timeout_ms if timeout_ms is not None else self.timeout_ms
        challenge_id = f"chal_{secrets.token_hex(12)}"
        nonce = secrets.token_hex(32)
        pending = _PendingChallenge(
            challenge_id=challenge_id,
            action_title=action_title[:64] or "System Action",
            risk_tier=risk_tier,
            nonce=nonce,
            expires_mono=time.monotonic() + (eff_timeout / 1000.0),
        )
        with self._lock:
            self._pending[challenge_id] = pending
        return {
            "challengeId": challenge_id,
            "actionTitle": pending.action_title,
            "riskTier": risk_tier.value,
            "expiresInMs": eff_timeout,
            "nonce": nonce,
        }

    def approve_plan_scope_sync(
        self,
        plan_id: str,
        action_title: str,
        allowed_tools: list[str],
        *,
        max_uses: int = 10,
        ttl_sec: float = 120.0,
        timeout_ms: int | None = None,
    ) -> ConsentResult:
        """Obtain ONE cryptographic physical Touch 2FA approval for a bounded multi-step plan."""
        alias_map = {
            "file_write": {"file_write", "write_file"},
            "write_file": {"write_file", "file_write"},
            "script_create": {"script_create"},
            "script_run": {"script_run", "script_run_async", "execute_shell_workflow"},
            "script_run_async": {"script_run_async", "script_run", "execute_shell_workflow"},
            "workflow_run": {"workflow_run"},
            "automation_run": {"automation_run"},
            "mobile_action": {"mobile_action"},
            "execute_shell_workflow": {"execute_shell_workflow"},
            "run_powershell": {"run_powershell", "terminal"},
            "powershell": {"powershell", "terminal"},
            "terminal": {"terminal", "run_powershell", "powershell"},
            "desktop_app": {"desktop_app"},
            "win_ui": {"win_ui"},
            "os_app_close": {"os_app_close"},
            "robot_motion": {"robot_motion", "robot_play"},
        }
        raw_tools = {str(t).strip() for t in (allowed_tools or []) if str(t).strip() and str(t).strip() != "*"}
        clean_tools: set[str] = set()
        for t in raw_tools:
            clean_tools.add(t)
            clean_tools.update(alias_map.get(t, ()))
        if not plan_id or not clean_tools:
            return ConsentResult(
                approved=False,
                tier=RiskTier.TIER_3_2FA_REQUIRED,
                decision="INVALID_PLAN_SCOPE",
                action_title=action_title or "Plan Approval",
                reason="plan_id and explicit allowed_tools list are required for plan-scoped 2FA.",
            )
        res = self.authorize_sync(
            "execute_shell_workflow",
            {"planId": plan_id, "tools": sorted(clean_tools)},
            timeout_ms=timeout_ms,
        )
        if not res.approved:
            return res
        with self._lock:
            self._plan_scopes[plan_id] = {
                "title": f"Plan [{plan_id}]: {action_title[:42]}",
                "allowedTools": clean_tools,
                "remainingUses": max(1, min(15, int(max_uses))),
                "expiresMono": time.monotonic() + max(30.0, min(300.0, float(ttl_sec))),
                "challengeId": res.challenge_id,
            }
        self._record_audit(
            {
                "tool": "plan_scope_register",
                "planId": plan_id,
                "tools": sorted(clean_tools),
                "challengeId": res.challenge_id,
                "decision": "PLAN_SCOPE_APPROVED",
            }
        )
        return res

    def authorize_sync(
        self,
        tool_name: str,
        args: dict[str, Any] | None = None,
        *,
        timeout_ms: int | None = None,
        plan_scope_id: str | None = None,
        actor_user: str = "system",
        actor_role: str = "owner",
        strict_policy: bool | None = None,
    ) -> ConsentResult:
        """Synchronously enforce 3-Tier consent before any tool executes.

        Safe to call from worker threads (e.g. Hermes AIAgent pre_tool_call hook).
        """
        args = args or {}

        # 0. Phase-2 strict five-action policy (active for non-admin roles or LOBO_STRICT_PHASE2_POLICY=1)
        p2_allowed, p2_hw_2fa, p2_reason = evaluate_phase2_policy(
            tool_name, args, actor_role=actor_role, strict_policy=strict_policy
        )
        if not p2_allowed:
            self._record_audit(
                {
                    "tool": tool_name,
                    "tier": "BLOCKED",
                    "decision": "PHASE2_POLICY_BLOCKED",
                    "reason": p2_reason,
                },
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=False,
                tier=RiskTier.TIER_3_2FA_REQUIRED,
                decision="PHASE2_POLICY_BLOCKED",
                action_title=tool_name,
                reason=p2_reason,
            )

        # 1. Sensitive path & hardline checks
        sensitive_err = _has_sensitive_path(args)
        if sensitive_err:
            self._record_audit(
                {"tool": tool_name, "tier": "BLOCKED", "decision": "SENSITIVE_PATH", "reason": sensitive_err},
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=False,
                tier=RiskTier.TIER_3_2FA_REQUIRED,
                decision="BLOCKED_SENSITIVE_PATH",
                action_title=tool_name,
                reason=sensitive_err,
            )

        if tool_name == "terminal":
            hardline_err = _is_hardline_command(str(args.get("command") or ""))
            if hardline_err:
                self._record_audit(
                    {"tool": tool_name, "tier": "BLOCKED", "decision": "HARDLINE", "reason": hardline_err},
                    actor_user=actor_user,
                    actor_role=actor_role,
                )
                return ConsentResult(
                    approved=False,
                    tier=RiskTier.TIER_3_2FA_REQUIRED,
                    decision="HARDLINE_BLOCKED",
                    action_title="Hardline Block",
                    reason=hardline_err,
                )

        tier, action_title = classify_tool_call(tool_name, args)
        if p2_hw_2fa:
            tier = RiskTier.TIER_3_2FA_REQUIRED

        # 2. Tier 1: Execute immediately
        if tier == RiskTier.TIER_1_SAFE:
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": "AUTO_SAFE", "title": action_title},
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=True,
                tier=tier,
                decision="AUTO_SAFE",
                action_title=action_title,
            )

        # 3. Tier 2: Notify UI/ESP32 and execute
        if tier == RiskTier.TIER_2_WORKFLOW:
            if self._emit_notice is not None:
                try:
                    self._dispatch_cb(
                        self._emit_notice,
                        {
                            "event": "tier2_workflow_notice",
                            "tool": tool_name,
                            "actionTitle": action_title,
                            "riskTier": tier.value,
                        },
                    )
                except Exception as exc:
                    logger.warning("Tier-2 notice emit error: %s", exc)
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": "WORKFLOW_NOTIFIED", "title": action_title},
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=True,
                tier=tier,
                decision="WORKFLOW_NOTIFIED",
                action_title=action_title,
            )

        # 4. Tier 3: Check pre-approved finite PlanScope (requires explicit tool & non-expired quota), else Physical Touch 2FA
        if plan_scope_id and not p2_hw_2fa:
            with self._lock:
                scope = self._plan_scopes.get(plan_scope_id)
                if scope is not None:
                    now_m = time.monotonic()
                    if now_m > float(scope["expiresMono"]) or int(scope["remainingUses"]) <= 0:
                        self._plan_scopes.pop(plan_scope_id, None)
                    elif tool_name in scope["allowedTools"]:
                        scope["remainingUses"] = int(scope["remainingUses"]) - 1
                        chal_id = str(scope.get("challengeId") or "")
                        self._audit_log.append(
                            {
                                "tool": tool_name,
                                "tier": tier.value,
                                "decision": "PLAN_SCOPED_APPROVED",
                                "planId": plan_scope_id,
                                "challengeId": chal_id,
                                "timestamp": time.time(),
                                "actorUser": actor_user,
                                "actorRole": actor_role,
                                "action": tool_name,
                                "outcome": "PLAN_SCOPED_APPROVED",
                            }
                        )
                        return ConsentResult(
                            approved=True,
                            tier=tier,
                            decision="PLAN_SCOPED_APPROVED",
                            action_title=action_title,
                            challenge_id=chal_id,
                        )

        eff_timeout = timeout_ms if timeout_ms is not None else self.timeout_ms
        if self._emit_challenge is None:
            reason = (
                f"BLOCKED: Tier-3 action '{action_title}' requires physical Touch 2FA, "
                "but no challenge emitter is connected."
            )
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": "NO_2FA_CHANNEL", "title": action_title},
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=False,
                tier=tier,
                decision="NO_2FA_CHANNEL",
                action_title=action_title,
                reason=reason,
            )

        challenge_payload = self.create_challenge_sync(
            action_title, timeout_ms=eff_timeout, risk_tier=tier
        )
        challenge_id = challenge_payload["challengeId"]

        try:
            emitted = self._dispatch_cb(self._emit_challenge, challenge_payload)
        except Exception as exc:
            emitted = False
            logger.error("Failed to emit TOUCH_2FA_CHALLENGE %s: %s", challenge_id, exc)

        if not emitted:
            with self._lock:
                pending = self._pending.pop(challenge_id, None)
                if pending:
                    self._used_nonces.add(pending.nonce)
            reason = (
                f"BLOCKED: Unable to deliver physical 2FA challenge for '{action_title}' "
                "to ESP32-S3 or Virtual ESP32."
            )
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": "CHALLENGE_DELIVERY_FAILED", "challengeId": challenge_id},
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return ConsentResult(
                approved=False,
                tier=tier,
                decision="CHALLENGE_DELIVERY_FAILED",
                action_title=action_title,
                challenge_id=challenge_id,
                reason=reason,
            )

        with self._lock:
            pending = self._pending.get(challenge_id)

        if pending is None:
            return ConsentResult(
                approved=False,
                tier=tier,
                decision="INTERNAL_ERROR",
                action_title=action_title,
                challenge_id=challenge_id,
                reason="BLOCKED: Pending 2FA challenge disappeared before wait.",
            )

        signaled = pending.event.wait(timeout=eff_timeout / 1000.0)
        with self._lock:
            finished = self._pending.pop(challenge_id, pending)
            self._used_nonces.add(finished.nonce)

        if not signaled or not finished.resolved:
            reason = (
                f"BLOCKED: Physical 2FA approval timed out after {eff_timeout}ms "
                f"for '{action_title}'."
            )
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": "TIMEOUT", "challengeId": challenge_id}
            )
            return ConsentResult(
                approved=False,
                tier=tier,
                decision="TIMEOUT",
                action_title=action_title,
                challenge_id=challenge_id,
                reason=reason,
            )

        if not finished.approved:
            reason = (
                f"BLOCKED: User denied '{action_title}' via physical touch "
                f"({finished.decision})."
            )
            self._record_audit(
                {"tool": tool_name, "tier": tier.value, "decision": finished.decision, "challengeId": challenge_id}
            )
            return ConsentResult(
                approved=False,
                tier=tier,
                decision=finished.decision,
                action_title=action_title,
                challenge_id=challenge_id,
                reason=reason,
            )

        self._record_audit(
            {
                "tool": tool_name,
                "tier": tier.value,
                "decision": finished.decision,
                "challengeId": challenge_id,
                "source": finished.source,
            }
        )
        return ConsentResult(
            approved=True,
            tier=tier,
            decision=finished.decision,
            action_title=action_title,
            challenge_id=challenge_id,
        )

    async def authorize_async(
        self,
        tool_name: str,
        args: dict[str, Any] | None = None,
        *,
        timeout_ms: int | None = None,
        actor_user: str = "system",
        actor_role: str = "owner",
        strict_policy: bool | None = None,
    ) -> ConsentResult:
        """Async wrapper around authorize_sync so the asyncio bus never blocks."""
        return await asyncio.to_thread(
            self.authorize_sync,
            tool_name,
            args,
            timeout_ms=timeout_ms,
            actor_user=actor_user,
            actor_role=actor_role,
            strict_policy=strict_policy,
        )

    def submit_touch_response(
        self,
        challenge_id: str,
        decision: str,
        *,
        touch_timestamp_ms: int = 0,
        signature_hex: str = "",
        source: str = "esp32_pb",
        require_hmac: bool | None = None,
        actor_user: str = "device",
        actor_role: str = "device",
    ) -> tuple[bool, str]:
        """Resolve an active 2FA challenge from ESP32-S3 (0x51) or Virtual ESP32 UI.

        Accepts BOTH firmware vocabulary (APPROVED_RIGHT_TOUCH, APPROVED_RIGHT_PINCH,
        DENIED_LEFT_TOUCH) AND schema vocabulary (APPROVED_SINGLE_TAP,
        DENIED_LONG_PRESS, TIMEOUT).
        Returns (accepted_by_gate, reason).
        """
        norm_decision = (decision or "").strip().upper()
        if norm_decision not in VALID_TOUCH_DECISIONS:
            return False, f"Unrecognized 2FA decision vocabulary: {decision!r}"

        reject_reason: Optional[str] = None
        action_title = challenge_id
        with self._lock:
            pending = self._pending.get(challenge_id)
            if pending is None:
                return False, f"Unknown or already-resolved challengeId: {challenge_id!r}"
            action_title = pending.action_title
            if pending.nonce in self._used_nonces:
                return False, "Replay rejected: nonce already consumed"
            if time.monotonic() > pending.expires_mono:
                self._pending.pop(challenge_id, None)
                self._used_nonces.add(pending.nonce)
                pending.resolved = True
                pending.approved = False
                pending.decision = "TIMEOUT"
                pending.event.set()
                return False, "Challenge already expired"

            is_local_ui_source = source in {"virtual_esp32_ui", "dynamic_island_ui", "desktop_ui"}
            is_approval = norm_decision in APPROVED_TOUCH_DECISIONS
            allow_ui_2fa = os.getenv("LOBO_ALLOW_UI_2FA", "").strip().lower() in (
                "1",
                "true",
                "yes",
            )
            require_ui_hmac_env = os.getenv("PETBOT_REQUIRE_UI_HMAC", "").strip().lower() in (
                "1",
                "true",
                "yes",
            )

            if require_hmac is not None:
                enforce_hmac = require_hmac
            elif is_local_ui_source:
                if is_approval and not allow_ui_2fa and not self._allow_missing_shared_secret:
                    enforce_hmac = True
                else:
                    enforce_hmac = require_ui_hmac_env
            else:
                enforce_hmac = not self._allow_missing_shared_secret

            if enforce_hmac:
                if self._shared_secret is None:
                    reject_reason = "Shared secret missing for HMAC verification"
                elif is_local_ui_source and is_approval and not allow_ui_2fa and not signature_hex:
                    reject_reason = (
                        "Unsigned UI 2FA approval rejected; hardware-signed ear touch required "
                        "(or set LOBO_ALLOW_UI_2FA=1)."
                    )
                elif not verify_touch_2fa_hmac(
                    self._shared_secret,
                    challenge_id,
                    pending.nonce,
                    norm_decision,
                    touch_timestamp_ms,
                    signature_hex,
                ):
                    reject_reason = "Invalid or forged 2FA HMAC signature"

            if reject_reason is None:
                self._used_nonces.add(pending.nonce)
                pending.resolved = True
                pending.approved = is_approval
                pending.decision = norm_decision
                pending.source = source
                pending.event.set()

        if reject_reason is not None:
            self._record_audit(
                {
                    "tool": "touch_2fa_response",
                    "action": f"2fa_response:{action_title}",
                    "outcome": "REJECTED",
                    "decision": norm_decision,
                    "challengeId": challenge_id,
                    "source": source,
                    "reason": reject_reason,
                },
                actor_user=actor_user,
                actor_role=actor_role,
            )
            return False, reject_reason

        return True, f"Resolved {challenge_id} with {norm_decision}"

    def active_challenge_ids(self) -> list[str]:
        with self._lock:
            return list(self._pending.keys())
