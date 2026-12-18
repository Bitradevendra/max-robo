"""Phase 10 Verification Suite:
1. Tier-1 Zero-Token Local Fast-Path (open chrome, open youtube, open url, volume/media, date/time).
2. Compact chrome_control (CDP 127.0.0.1:9222 list/switch/close + fallback) & desktop_app + ConsentGate 2FA.
3. Tier-3 dynamic tool loading (files-only vs browser/app-only vs full system, lean system prompt, 6-msg history cap).
4. max_iterations_reached prefix & anti-hallucination file/tab verification guards.
"""

from __future__ import annotations

import asyncio
import http.server
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from brain.config import load_config
from brain.consent_gate import ConsentGate, RiskTier, classify_tool_call
from brain.desktop_tools import chrome_control, desktop_app, resolve_quick_url
from brain.hermes_agent import (
    BROWSER_SUBSET_TOOLS,
    FILE_SUBSET_TOOLS,
    FULL_AGENT_TOOLS,
    HermesBrainAgent,
    classify_prompt_route,
    select_tier3_tool_subset,
)


# ==============================================================================
# 1. TIER-1 ZERO-TOKEN LOCAL FAST-PATH (NO LLM CALLS)
# ==============================================================================

def test_tier1_zero_token_fast_path_apps_urls_media_and_clock(tmp_path: Path, monkeypatch) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join([
            "LLM_PROVIDER=zai",
            "LLM_MODEL=glm-4.7-flash",
            "ZAI_API_KEY=test_zai_key",
            f"HERMES_HOME_DIR={tmp_path / 'hermes_home'}",
        ]),
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    gate = ConsentGate(timeout_ms=500)
    hermes = HermesBrainAgent(cfg, gate)

    # Strictly fail if ANY LLM API call is attempted during Tier-1 commands
    monkeypatch.setattr(
        hermes._chat_client.chat.completions,
        "create",
        lambda **_kw: (_ for _ in ()).throw(AssertionError("Tier-1 must NOT call chat completions")),
    )
    monkeypatch.setattr(
        hermes._agent,
        "run_conversation",
        lambda **_kw: (_ for _ in ()).throw(AssertionError("Tier-1 must NOT call AIAgent")),
    )

    launched_cmds: list[list[str]] = []
    monkeypatch.setattr("brain.desktop_tools.shutil.which", lambda exe: f"/usr/bin/{exe}" if exe in {"google-chrome", "gnome-terminal", "nautilus", "xdg-open", "pactl", "playerctl"} else None)
    monkeypatch.setattr("brain.desktop_tools.launch_detached", lambda cmd: launched_cmds.append(cmd) or True)
    monkeypatch.setattr("brain.desktop_tools.subprocess.run", lambda *a, **kw: SimpleNamespace(returncode=0, stdout="", stderr=""))

    # Clock
    r_time = hermes.run_prompt("what time is it")
    assert hermes.last_route == "local"
    assert hermes.last_usage["total_tokens"] == 0
    assert any(ampm in r_time for ampm in ("AM", "PM"))

    # Simple App launch: open chrome / open terminal / open files
    r_chrome = hermes.run_prompt("open chrome")
    assert hermes.last_route == "local"
    assert hermes.last_usage["total_tokens"] == 0
    assert "Google Chrome" in r_chrome
    assert launched_cmds[-1] == ["/usr/bin/google-chrome"]

    r_term = hermes.run_prompt("open terminal")
    assert hermes.last_route == "local"
    assert "Terminal" in r_term

    # Simple URL launch: open youtube / open https://example.com
    r_yt = hermes.run_prompt("open youtube")
    assert hermes.last_route == "local"
    assert hermes.last_usage["total_tokens"] == 0
    assert "YouTube" in r_yt
    assert launched_cmds[-1][1] == "https://www.youtube.com"

    r_url = hermes.run_prompt("open https://docs.python.org/3/")
    assert hermes.last_route == "local"
    assert launched_cmds[-1][1] == "https://docs.python.org/3/"

    # Media / volume control
    r_vol = hermes.run_prompt("volume up")
    assert hermes.last_route == "local"
    assert hermes.last_usage["total_tokens"] == 0
    assert "Volume" in r_vol

    r_pause = hermes.run_prompt("pause music")
    assert hermes.last_route == "local"
    assert "playback" in r_pause.lower()

    # Normal chat still routes to Tier-2 lightweight chat (never hijacked by Tier-1)
    assert classify_prompt_route("hi") == "chat"
    assert classify_prompt_route("explain photosynthesis simply") == "chat"
    assert resolve_quick_url("github") == ("GitHub", "https://github.com")


# ==============================================================================
# 2. COMPACT CHROME CDP CONTROL + DESKTOP_APP + CONSENT_GATE 2FA
# ==============================================================================

def test_chrome_control_cdp_tabs_and_fallback_plus_consent_gate(monkeypatch) -> None:
    # 1. Verify graceful fallback when CDP 127.0.0.1:9222 is unreachable
    monkeypatch.setattr("brain.desktop_tools.CHROME_CDP_BASE", "http://127.0.0.1:59999")
    res_down = json.loads(chrome_control("list_tabs"))
    assert res_down["ok"] is False
    assert "--remote-debugging-port=9222" in res_down["error"]

    # 2. Verify live CDP list_tabs, switch_tab, close_tab against mock CDP HTTP server
    cdp_calls: list[str] = []
    fake_tabs = [
        {"id": "TAB_GH", "type": "page", "title": "GitHub - LOBO", "url": "https://github.com/lobo"},
        {"id": "TAB_YT", "type": "page", "title": "YouTube Music", "url": "https://www.youtube.com/watch?v=1"},
        {"id": "EXT_BG", "type": "background_page", "title": "Extension", "url": "chrome-extension://xyz"},
    ]

    class _MockCDPHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args: Any) -> None:
            return

        def do_GET(self) -> None:
            cdp_calls.append(self.path)
            if self.path == "/json":
                payload = json.dumps(fake_tabs).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            if self.path.startswith("/json/activate/"):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"Target activated")
                return
            if self.path.startswith("/json/close/"):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"Target is closing")
                return
            self.send_response(404)
            self.end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockCDPHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        monkeypatch.setattr("brain.desktop_tools.CHROME_CDP_BASE", f"http://127.0.0.1:{srv.server_port}")

        listed = json.loads(chrome_control("list_tabs"))
        assert listed["ok"] is True
        assert listed["count"] == 2
        assert [t["id"] for t in listed["tabs"]] == ["TAB_GH", "TAB_YT"]

        switched = json.loads(chrome_control("switch_tab", "youtube"))
        assert switched["ok"] is True
        assert switched["tab"]["id"] == "TAB_YT"
        assert "/json/activate/TAB_YT" in cdp_calls

        closed = json.loads(chrome_control("close_tab", "github"))
        assert closed["ok"] is True
        assert closed["closed_count"] == 1
        assert "/json/close/TAB_GH" in cdp_calls

        closed_all = json.loads(chrome_control("close_tab", "all"))
        assert closed_all["ok"] is True
        assert closed_all["closed_count"] == 2
    finally:
        srv.shutdown()
        srv.server_close()

    # 3. Verify ConsentGate risk tiers for chrome_control & desktop_app
    t_list, _ = classify_tool_call("chrome_control", {"action": "list_tabs"})
    assert t_list == RiskTier.TIER_1_SAFE
    t_switch, _ = classify_tool_call("chrome_control", {"action": "switch_tab", "target": "youtube"})
    assert t_switch == RiskTier.TIER_2_WORKFLOW
    t_close_all, _ = classify_tool_call("chrome_control", {"action": "close_tab", "target": "all"})
    assert t_close_all == RiskTier.TIER_3_2FA_REQUIRED
    t_app, _ = classify_tool_call("desktop_app", {"action": "launch", "app_name": "vscode"})
    assert t_app == RiskTier.TIER_2_WORKFLOW

    # Block destructive close_tab(all) cleanly when physical 2FA is not approved
    gate = ConsentGate(timeout_ms=120)
    assert asyncio.run(gate.authorize_async("chrome_control", {"action": "close_tab", "target": "all"})).approved is False


# ==============================================================================
# 3. DYNAMIC TIER-3 TOOL LOADING + STEP LIMIT + ANTI-HALLUCINATION GUARDS
# ==============================================================================

def test_dynamic_tool_loading_and_token_reduction(tmp_path: Path, monkeypatch) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join([
            "LLM_PROVIDER=zai",
            "LLM_MODEL=glm-4.7-flash",
            "ZAI_API_KEY=test_zai_key",
            f"HERMES_HOME_DIR={tmp_path / 'hermes_home'}",
        ]),
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    gate = ConsentGate(timeout_ms=500)
    hermes = HermesBrainAgent(cfg, gate)

    assert select_tier3_tool_subset("Create a markdown datasheet file on the ESP32-S3")[0] == "files"
    assert select_tier3_tool_subset("Create a markdown datasheet file on the ESP32-S3")[1] == FILE_SUBSET_TOOLS
    assert select_tier3_tool_subset("List open tabs in Chrome and switch to YouTube")[0] == "browser"
    assert select_tier3_tool_subset("List open tabs in Chrome and switch to YouTube")[1] == BROWSER_SUBSET_TOOLS
    assert select_tier3_tool_subset("Run pytest in terminal and inspect process")[0] == "system"
    assert select_tier3_tool_subset("Run pytest in terminal and inspect process")[1] == FULL_AGENT_TOOLS

    captured_tool_sets: list[set[str]] = []
    captured_sys_len: list[int] = []
    captured_hist_lens: list[int] = []

    def _capture_run(user_message: str, conversation_history: Any = None):
        captured_tool_sets.append(set(hermes._agent.valid_tool_names))
        assert {t["function"]["name"] for t in hermes._agent.tools} == hermes._agent.valid_tool_names
        captured_sys_len.append(len(hermes._agent._build_system_prompt()))
        captured_hist_lens.append(len(conversation_history or []))
        return {
            "final_response": "Ok.",
            "messages": (conversation_history or []) + [
                {"role": "user", "content": user_message},
                {"role": "assistant", "content": "Ok."},
            ],
            "api_calls": 1,
            "completed": True,
        }

    monkeypatch.setattr(hermes._agent, "run_conversation", _capture_run)

    # 1. File creation prompt attaches ONLY write_file, read_file, patch (no terminal/process)
    res_file = hermes.run_prompt("Create a markdown datasheet file on the ESP32-S3")
    assert captured_tool_sets[-1] == {"write_file", "read_file", "patch"}
    assert "terminal" not in captured_tool_sets[-1]
    assert captured_sys_len[-1] < 900  # Slashed from 6687 chars down to ~600 chars!
    # Also verify anti-hallucination guard flagged missing write_file execution!
    assert "Warning: File was not created" in res_file

    # 2. Browser prompt attaches ONLY chrome_control, desktop_app
    hermes.run_prompt("List open tabs in Chrome and switch to YouTube")
    assert captured_tool_sets[-1] == {"chrome_control", "desktop_app"}

    # 3. Verify agent conversation history stays capped at <= 6 messages across many turns
    for idx in range(6):
        hermes.run_prompt(f"Run command step {idx} in terminal")
    assert max(captured_hist_lens) <= 6
    assert captured_tool_sets[-1] == set(FULL_AGENT_TOOLS)


def test_step_limit_prefix_and_successful_file_creation_no_warning(tmp_path: Path, monkeypatch) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join([
            "LLM_PROVIDER=zai",
            "LLM_MODEL=glm-4.7-flash",
            "ZAI_API_KEY=test_zai_key",
            f"HERMES_HOME_DIR={tmp_path / 'hermes_home'}",
        ]),
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    gate = ConsentGate(timeout_ms=500)
    hermes = HermesBrainAgent(cfg, gate)

    # Case A: max_iterations_reached -> MUST prefix "Task incomplete (step limit reached): "
    monkeypatch.setattr(
        hermes._agent,
        "run_conversation",
        lambda user_message, conversation_history=None: {
            "final_response": "I tried searching folders first.",
            "exit_reason": "max_iterations_reached(10/10)",
            "api_calls": 10,
            "completed": False,
            "messages": [{"role": "user", "content": user_message}],
        },
    )
    reply_incomplete = hermes.run_prompt("Create esp32_datasheet.md file")
    assert reply_incomplete.startswith("Task incomplete (step limit reached): ")

    # Case B: write_file actually executed & succeeded -> clean completion with NO warning
    def _fake_success_write(user_message: str, conversation_history=None):
        hermes._turn_executed_tools.append(
            {"tool": "write_file", "args": {"path": "esp32_datasheet.md"}, "ok": True}
        )
        return {
            "final_response": "Done, I created esp32_datasheet.md for you.",
            "exit_reason": "text_response",
            "api_calls": 2,
            "completed": True,
            "messages": [{"role": "user", "content": user_message}],
        }

    monkeypatch.setattr(hermes._agent, "run_conversation", _fake_success_write)
    reply_ok = hermes.run_prompt("Create esp32_datasheet.md file")
    assert reply_ok == "Done, I created esp32_datasheet.md for you."
    assert "Warning:" not in reply_ok
    assert "Task incomplete" not in reply_ok
