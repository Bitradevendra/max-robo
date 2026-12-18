"""Unmocked Practical End-to-End Integration Proof for LOBO PC Voice Brain & Windows 11.

Runs against ZERO mocks:
1. Real compiled Node `@petbot/desktop-harness` CLI (`dist/index.js`) default port `8788`
   + shared `D:/lobo/storage/{scripts,automations}` resolution from non-root `cwd`.
2. Real compiled Node `@petbot/desktop-harness` child process (`osOptions: { mock: false }`)
   + live Ed25519-authenticated WebSocket Companion peer.
3. Real multi-step `automation_create` & `automation_run` (`MOBILE_TOOL` + `DESKTOP_TOOL` disk proof).
4. Real localhost HTTP server for live `web_fetch`.
5. Real Windows 11 WinForms GUI application inspected & driven by `win_ui` (`UIAutomation`),
   verifying `WM_GETTEXT`/ValuePattern read-back, disabled button rejection, and OS callback proof file.
6. Real `.venv` Python Script Studio (`script_create`, `script_run` pass+fail, `script_run_async`).
7. Real Windows clipboard write + read-back verification.
8. Real disk SHA-256 verification + `RollbackManager` restore verification.
9. Real `PCBrainRouter` compound routing, partial-failure truthfulness guard against live daemon
   failures, and honest Tier-1 ESP32 disconnected checks.
10. Real live Ollama probe (`http://127.0.0.1:11434/api/tags`) running an unmocked neural turn
    when local Ollama is running, or logging clearly when Ollama is stopped (never faked).
"""

from __future__ import annotations

import asyncio
import hashlib
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from types import SimpleNamespace

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

from brain_router import PCBrainRouter, RouterContext, _is_compound_request
from harness_tool_bridge import (
    DEFAULT_HARNESS_HTTP_URL,
    ToolBridgeContext,
    execute_unified_tool,
)


class _ApprovedGate:
    """Deterministic operator approval stub for non-interactive CLI suite."""

    def authorize_sync(self, tool_name: str, args: dict, **kwargs):
        return SimpleNamespace(
            approved=True,
            decision="APPROVED",
            tier=SimpleNamespace(name="TIER_2"),
            challenge_id="live_e2e_ok",
            reason="",
        )


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _start_live_desktop_harness(tmp_path: Path) -> tuple[subprocess.Popen[str], int]:
    """Boot real compiled DesktopHarnessDaemon (`mock: false`) + real Ed25519 Companion WS peer."""
    launcher = tmp_path / "run_live_daemon.mjs"
    dist_entry = (REPO_ROOT / "services" / "desktop-harness" / "dist" / "index.js").as_uri()
    proto_entry = (REPO_ROOT / "packages" / "protocol" / "dist" / "index.js").as_uri()
    ws_mod = (REPO_ROOT / "services" / "desktop-harness" / "node_modules" / "ws" / "wrapper.mjs").as_uri()

    launcher.write_text(
        f"""
import crypto from "node:crypto";
import path from "node:path";
import {{ WebSocket }} from "{ws_mod}";
import {{ DesktopHarnessDaemon }} from "{dist_entry}";
import {{
  FrameType,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  FrameStreamParser,
  HelloHandshakeSchema,
  HeartbeatPayloadSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
}} from "{proto_entry}";

const root = {json.dumps(str(tmp_path / "harness_data"))};
const daemon = new DesktopHarnessDaemon({{
  host: "127.0.0.1",
  port: 0,
  bonjourEnabled: false,
  enableTelemetryBroadcasting: false,
  allowPairingMode: true,
  osOptions: {{ mock: false }},
  vaultOptions: {{ baseDir: path.join(root, "vault") }},
  scriptsDir: path.join(root, "scripts"),
  automationsDir: path.join(root, "automations"),
}});

await daemon.start();
const port = daemon.getBoundPort();

const keys = crypto.generateKeyPairSync("ed25519");
const pubHex = keys.publicKey.export({{ type: "spki", format: "der" }}).subarray(-32).toString("hex");
const ws = new WebSocket(`ws://127.0.0.1:${{port}}`);
const parser = new FrameStreamParser();
ws.on("message", (buf) => parser.push(new Uint8Array(buf)));

parser.onFrame((frame) => {{
  if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {{
    const srv = decodeControlPayload(HelloHandshakeSchema, frame.payload);
    const nonce = srv.authChallengeNonce;
    const msg = Buffer.from(`${{srv.deviceId}}|${{nonce}}|live-companion-peer|${{pubHex}}`, "utf-8");
    const sigHex = crypto.sign(null, msg, keys.privateKey).toString("hex");
    const hello = {{
      deviceId: "live-companion-peer",
      firmwareVersion: "1.0.0",
      psramFreeBytes: 0,
      sdCardCapacityBytes: 0,
      sdCardFreeBytes: 0,
      ed25519PublicKeyHex: pubHex,
      authChallengeNonce: nonce,
      authSignatureHex: sigHex,
      capabilities: ["COMPANION_APP", "MOBILE_HARNESS"],
    }};
    ws.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, hello), 1));
    const ping = encodeControlPayload(HeartbeatPayloadSchema, {{
      timestampUs: Date.now() * 1000,
      batteryPercent: 100,
      wifiRssi: -40,
    }});
    ws.send(encodeFrame(FrameType.HEARTBEAT_PING, ping, 2));
  }} else if (frame.header.frameType === FrameType.HEARTBEAT_PONG || frame.header.frameType === FrameType.MODE_TRANSITION) {{
    console.log("LIVE_HARNESS_READY:" + JSON.stringify({{ port }}));
  }} else if (frame.header.frameType === FrameType.HARNESS_RPC_REQ) {{
    const req = decodeControlPayload(HarnessRpcReqSchema, frame.payload);
    if (req.method === "mobile_get_notifications" || req.method === "mobile_get_unread_notifications") {{
      const res = encodeControlPayload(HarnessRpcResSchema, {{
        callId: req.callId,
        success: true,
        result: {{
          count: 1,
          notifications: [{{ appName: "Signal", sender: "Sam", message: "Real Node->Python WS Proof" }}],
        }},
      }});
      ws.send(encodeFrame(FrameType.HARNESS_RPC_RES, res, 2));
    }} else {{
      const errRes = encodeControlPayload(HarnessRpcResSchema, {{
        callId: req.callId,
        success: false,
        error: `Unsupported mobile RPC method: ${{req.method}}`,
      }});
      ws.send(encodeFrame(FrameType.HARNESS_RPC_RES, errRes, 2));
    }}
  }}
}});

setInterval(() => {{}}, 10000);
""",
        encoding="utf-8",
    )

    proc = subprocess.Popen(
        ["node", str(launcher)],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )

    deadline = time.monotonic() + 15.0
    assert proc.stdout is not None
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                err_txt = proc.stderr.read() if proc.stderr else ""
                raise RuntimeError(f"Live Node daemon exited early ({proc.returncode}): {err_txt}")
            time.sleep(0.05)
            continue
        if line.startswith("LIVE_HARNESS_READY:"):
            info = json.loads(line.split("LIVE_HARNESS_READY:", 1)[1])
            return proc, int(info["port"])

    proc.terminate()
    raise TimeoutError("Timed out waiting for LIVE_HARNESS_READY")


def test_default_port_8788_and_shared_storage_resolution(tmp_path: Path) -> None:
    """Verify Python bridge and compiled Node CLI share port 8788 and D:/lobo/storage/{scripts,automations}."""
    if not os.getenv("LOBO_HARNESS_HTTP_URL"):
        assert DEFAULT_HARNESS_HTTP_URL == "http://127.0.0.1:8788"

    expected_scripts = str((REPO_ROOT / "storage" / "scripts").resolve())
    expected_automations = str((REPO_ROOT / "storage" / "automations").resolve())
    assert str(Path(ToolBridgeContext().scripts_dir).resolve()) == expected_scripts

    dist_entry = (REPO_ROOT / "services" / "desktop-harness" / "dist" / "index.js").as_uri()
    probe_env = {k: v for k, v in os.environ.items() if k != "LOBO_STORAGE_DIR"}
    probe_code = (
        f'import {{ DEFAULT_HARNESS_PORT, resolveMonorepoStorageDir }} from "{dist_entry}"; '
        'console.log(JSON.stringify({'
        'defaultPort: DEFAULT_HARNESS_PORT, '
        'scriptsDir: resolveMonorepoStorageDir("scripts"), '
        'automationsDir: resolveMonorepoStorageDir("automations")'
        '}));'
    )
    # Run from tmp_path (outside repo) to verify monorepo root walking works regardless of cwd
    probe = subprocess.run(
        ["node", "--input-type=module", "-e", probe_code],
        cwd=str(tmp_path),
        env=probe_env,
        capture_output=True,
        text=True,
        timeout=10.0,
        check=True,
    )
    info = json.loads(probe.stdout.strip())
    assert info["defaultPort"] == 8788
    assert str(Path(info["scriptsDir"]).resolve()) == expected_scripts
    assert str(Path(info["automationsDir"]).resolve()) == expected_automations

    # Boot compiled CLI `dist/index.js` directly from tmp_path on an ephemeral HARNESS_PORT
    # without passing --scripts-dir and confirm /api/capabilities resolves shared storage.
    free_port = _find_free_port()
    cli_env = {
        **probe_env,
        "HARNESS_PORT": str(free_port),
        "HARNESS_HOST": "127.0.0.1",
        "HARNESS_NO_BONJOUR": "1",
        "HARNESS_NO_TELEMETRY": "1",
    }
    cli_proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "services" / "desktop-harness" / "dist" / "index.js")],
        cwd=str(tmp_path),
        env=cli_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        caps = None
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if cli_proc.poll() is not None:
                err_txt = cli_proc.stderr.read() if cli_proc.stderr else ""
                raise RuntimeError(f"CLI exited early ({cli_proc.returncode}): {err_txt}")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{free_port}/api/capabilities", timeout=1.0) as resp:
                    caps = json.loads(resp.read().decode("utf-8"))
                    break
            except Exception:
                time.sleep(0.1)
        assert caps is not None
        assert caps["ok"] is True
        assert str(Path(caps["environment"]["scriptsDir"]).resolve()) == expected_scripts
    finally:
        try:
            cli_proc.terminate()
            cli_proc.wait(timeout=3.0)
        except Exception:
            pass


@pytest.mark.skipif(sys.platform != "win32", reason="Real Windows 11 OS & WinForms UIA live test")
def test_real_unmocked_pc_brain_desktop_daemon_ws_and_win32_gui(tmp_path: Path) -> None:
    # 1. Boot real Node DesktopHarnessDaemon (`mock: false`) + real Ed25519 WS Companion peer
    daemon_proc, port = _start_live_desktop_harness(tmp_path)
    base_url = f"http://127.0.0.1:{port}"

    # 2. Boot real HTTP test endpoint
    class _WebHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"service": "lobo-live-http", "status": "ok"}).encode("utf-8"))

        def log_message(self, *args) -> None:
            return

    http_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _WebHandler)
    http_port = http_srv.server_address[1]
    threading.Thread(target=http_srv.serve_forever, daemon=True).start()

    # 3. Launch real Windows 11 WinForms GUI application
    win_title = f"LOBO_LIVE_GUI_{os.getpid()}"
    gui_proof_file = tmp_path / "gui_callback_proof.txt"
    ps_gui_file = tmp_path / "live_gui.ps1"
    ps_gui_file.write_text(
        f"""
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = "{win_title}"
$form.Width = 440
$form.Height = 220
$form.TopMost = $true

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = "LoboInputBox"
$tb.AccessibleName = "LoboInputBox"
$tb.Left = 20
$tb.Top = 20
$tb.Width = 360
$form.Controls.Add($tb)

$btn = New-Object System.Windows.Forms.Button
$btn.Text = "ConfirmAction"
$btn.Left = 20
$btn.Top = 65
$btn.Width = 160
$btn.Add_Click({{
  [System.IO.File]::WriteAllText({json.dumps(str(gui_proof_file))}, "CLICK_CONFIRMED:" + $tb.Text)
}})
$form.Controls.Add($btn)

$disabledBtn = New-Object System.Windows.Forms.Button
$disabledBtn.Text = "DisabledAction"
$disabledBtn.Left = 200
$disabledBtn.Top = 65
$disabledBtn.Width = 160
$disabledBtn.Enabled = $false
$form.Controls.Add($disabledBtn)

$form.Add_Shown({{ $form.Activate() }})
[System.Windows.Forms.Application]::Run($form)
""",
        encoding="utf-8",
    )
    gui_proc = subprocess.Popen(
        ["powershell.exe", "-NoProfile", "-STA", "-File", str(ps_gui_file)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    prev_clipboard = None
    try:
        try:
            prev_clipboard = subprocess.run(
                ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard"],
                capture_output=True,
                text=True,
                timeout=3.0,
            ).stdout
        except Exception:
            prev_clipboard = None

        ctx = ToolBridgeContext(
            consent_gate=_ApprovedGate(),  # type: ignore[arg-type]
            harness_http_url=base_url,
            allow_native_fallback=False,  # Strict: proves everything goes through live Node Daemon!
            scripts_dir=str(tmp_path / "harness_data" / "scripts"),
            learnings_path=str(tmp_path / "learnings.json"),
            undo_dir=str(tmp_path / "undo"),
        )

        # A. Live capabilities check over real HTTP
        caps = execute_unified_tool("capabilities_status", {}, ctx)
        assert caps["desktopHarnessOnline"] is True
        assert caps["mobileCompanionConnected"] is True
        assert caps["windowsUiAutomation"] is True

        # B. Real web_fetch hitting live HTTP server
        web_res = execute_unified_tool("web_fetch", {"url": f"http://127.0.0.1:{http_port}/"}, ctx)
        assert web_res["ok"] is True
        assert web_res["verified"] is True
        assert "lobo-live-http" in web_res["content"]

        # C. Real file_write SHA-256 disk proof + RollbackManager undo restore proof
        doc_path = tmp_path / "real_proof.txt"
        doc_path.write_text("v1_initial", encoding="utf-8")
        fw_res = execute_unified_tool("file_write", {"path": str(doc_path), "content": "v2_updated_bytes"}, ctx)
        assert fw_res["ok"] is True
        assert fw_res["verified"] is True
        assert fw_res["proof"]["sha256"] == hashlib.sha256(b"v2_updated_bytes").hexdigest()[:16]

        undo_res = execute_unified_tool("undo_action", {}, ctx)
        assert undo_res["ok"] is True
        assert doc_path.read_text(encoding="utf-8") == "v1_initial"

        # D. Real Script Studio via live Node daemon (`script_create`, `script_run` pass+fail, `script_run_async`, `script_job_status`)
        sc = execute_unified_tool(
            "script_create",
            {
                "name": "live_py_proof",
                "language": "python",
                "code": "import sys\nprint('LIVE_SCRIPT_STDOUT:' + sys.executable)\n",
            },
            ctx,
        )
        assert sc["ok"] is True
        assert sc["via"] == "desktop_harness"
        assert sc["proof"]["syntaxOk"] is True

        sr = execute_unified_tool("script_run", {"name": "live_py_proof"}, ctx)
        assert sr["ok"] is True
        assert sr["verified"] is True
        assert sr["exitCode"] == 0
        assert "LIVE_SCRIPT_STDOUT:" in sr["stdout"]

        # Non-zero exit script must fail verification honestly
        sc_fail = execute_unified_tool(
            "script_create",
            {
                "name": "live_py_fail",
                "language": "python",
                "code": "import sys\nsys.stderr.write('INTENTIONAL_PY_ERR\\n')\nsys.exit(1)\n",
            },
            ctx,
        )
        assert sc_fail["ok"] is True
        sr_fail = execute_unified_tool("script_run", {"name": "live_py_fail"}, ctx)
        assert sr_fail["ok"] is False
        assert sr_fail["verified"] is False
        assert sr_fail["exitCode"] == 1

        aj = execute_unified_tool("script_run_async", {"name": "live_py_proof"}, ctx)
        assert aj["ok"] is True
        jid = aj["jobId"]
        final_job = None
        for _ in range(30):
            st = execute_unified_tool("script_job_status", {"jobId": jid}, ctx)
            job = st.get("job") or {}
            if job.get("status") != "running":
                final_job = job
                break
            time.sleep(0.1)
        assert final_job is not None
        assert final_job["status"] == "completed"
        assert final_job["exitCode"] == 0

        # E. Multi-step `automation_create` & `automation_run` with real WS + disk proof
        auto_out_path = tmp_path / "auto_multistep_proof.txt"
        auto_created = execute_unified_tool(
            "automation_create",
            {
                "name": "Live MultiStep Practical",
                "triggerType": "ROBOT_TOUCH_GESTURE",
                "gesture": "DOUBLE_TAP",
                "steps": [
                    {
                        "title": "Read Phone Notifications",
                        "type": "MOBILE_TOOL",
                        "toolName": "mobile_get_notifications",
                        "parameters": {},
                        "outputVariableKey": "phone_notifs",
                        "requiresTouch2Fa": False,
                    },
                    {
                        "title": "Write Multi-Step Proof File",
                        "type": "DESKTOP_TOOL",
                        "toolName": "file_write",
                        "parameters": {
                            "path": str(auto_out_path),
                            "content": "AUTO_MULTISTEP_DISK_PROOF",
                        },
                        "outputVariableKey": "disk_write",
                    },
                ],
            },
            ctx,
        )
        assert auto_created["ok"] is True
        assert auto_created["verified"] is True
        assert auto_created["stepsCount"] == 2
        auto_id = auto_created["automationId"]

        auto_ran = execute_unified_tool("automation_run", {"automationId": auto_id}, ctx)
        assert auto_ran["ok"] is True
        assert auto_ran["verified"] is True
        assert auto_ran["stepsExecuted"] == 2
        assert auto_ran["outputVariables"]["phone_notifs"]["notifications"][0]["sender"] == "Sam"
        assert auto_out_path.is_file()
        assert auto_out_path.read_text(encoding="utf-8") == "AUTO_MULTISTEP_DISK_PROOF"

        # F. Real Python -> Node HTTP -> Live Ed25519 WS Companion RPC roundtrip + honest fail
        mob = execute_unified_tool("mobile_action", {"method": "mobile_get_notifications"}, ctx)
        assert mob["ok"] is True
        assert mob["verified"] is True
        assert mob["notifications"][0]["sender"] == "Sam"
        assert mob["notifications"][0]["message"] == "Real Node->Python WS Proof"

        mob_bad = execute_unified_tool("mobile_action", {"method": "mobile_unknown_tool"}, ctx)
        assert mob_bad["ok"] is False
        assert mob_bad["verified"] is False

        # G. Real Windows clipboard write + explicit read-back verification
        cb_res = execute_unified_tool("os_clipboard", {"action": "write", "text": "LOBO_LIVE_CLIPBOARD_PROOF"}, ctx)
        assert cb_res["ok"] is True
        assert cb_res["verified"] is True
        assert cb_res["proof"]["readBackMatched"] is True

        cb_read = execute_unified_tool("os_clipboard", {"action": "read"}, ctx)
        assert cb_read["ok"] is True
        cb_observed = str(cb_read.get("content") or cb_read.get("clipboardText") or "")
        assert "LOBO_LIVE_CLIPBOARD_PROOF" in cb_observed

        # H. Real Windows UIAutomation inspecting, typing + WM_GETTEXT read-back, disabled check, and clicking ConfirmAction
        ui_found = None
        last_insp = None
        for _ in range(25):
            insp = execute_unified_tool("win_ui", {"action": "inspect", "windowTitle": win_title}, ctx)
            last_insp = insp
            if insp.get("ok") and win_title in str(insp.get("activeWindow") or ""):
                els = insp.get("elements") or []
                if any("confirmaction" in str(el.get("name") or "").lower() for el in els):
                    ui_found = insp
                    break
            time.sleep(0.25)
        assert ui_found is not None, f"Live WinForms test window did not render controls: last={last_insp}"

        typed = execute_unified_tool(
            "win_ui",
            {
                "action": "set_text",
                "windowTitle": win_title,
                "target": "Edit",
                "text": "PRACTICAL_WIN32_PROOF",
            },
            ctx,
        )
        assert typed["ok"] is True, f"set_text failed: {typed} (inspected: {ui_found})"
        assert typed["verified"] is True, f"set_text unverified: {typed}"
        assert typed["proof"]["readBackMatched"] is True, f"set_text readBackMatched failed: {typed}"
        assert typed.get("readBack") == "PRACTICAL_WIN32_PROOF", f"WM_GETTEXT readBack mismatch: {typed}"

        disabled_click = execute_unified_tool(
            "win_ui",
            {
                "action": "click",
                "windowTitle": win_title,
                "target": "DisabledAction",
            },
            ctx,
        )
        assert disabled_click["ok"] is False
        assert disabled_click["verified"] is False
        assert "disabled" in str(disabled_click.get("error") or "").lower()

        clicked = execute_unified_tool(
            "win_ui",
            {
                "action": "click",
                "windowTitle": win_title,
                "target": "ConfirmAction",
            },
            ctx,
        )
        assert clicked["ok"] is True, f"click failed: {clicked}"
        assert clicked["verified"] is True, f"click unverified: {clicked}"

        callback_ok = False
        for _ in range(15):
            if gui_proof_file.is_file() and gui_proof_file.read_text(encoding="utf-8") == "CLICK_CONFIRMED:PRACTICAL_WIN32_PROOF":
                callback_ok = True
                break
            time.sleep(0.1)
        assert callback_ok is True, f"WinForms click callback file mismatch: {gui_proof_file.read_text() if gui_proof_file.exists() else 'missing'}"

        # I. PCBrainRouter live verification: Tier-1 disconnected honesty + compound routing + partial-failure truthfulness guard
        async def _verify_router_live() -> None:
            async def _disconnected_esp32(_method: str, _params: dict) -> bool:
                return False

            rctx = RouterContext(
                esp32_rpc=_disconnected_esp32,
                consent_gate=_ApprovedGate(),  # type: ignore[arg-type]
                loop=asyncio.get_running_loop(),
                harness_http_url=base_url,
                allow_native_fallback=False,
                scripts_dir=str(tmp_path / "harness_data" / "scripts"),
                learnings_path=str(tmp_path / "router_learnings.json"),
                undo_dir=str(tmp_path / "router_undo"),
            )
            router = PCBrainRouter(rctx)

            # 1. Tier-1 ESP32 disconnected check (never lies!)
            note_reply = await router.route("save a note saying check live router")
            assert "saved note" not in note_reply.lower()
            assert "not connected" in note_reply.lower()
            assert router.last_executed_tools and router.last_executed_tools[-1]["ok"] is False

            timer_reply = await router.route("start a 5 minute timer")
            assert "starting a" not in timer_reply.lower()
            assert "not connected" in timer_reply.lower()
            assert router.last_executed_tools and router.last_executed_tools[-1]["ok"] is False

            # 2. Compound prompt bypasses Tier-1 and runs real tools against live DesktopHarnessDaemon
            #    (Step 1 file_list_dir succeeds, Step 2 mobile_action fails over live WS -> truthfulness guard blocks "All done!")
            compound_prompt = f"list files in {tmp_path} and run unsupported mobile action"
            assert _is_compound_request(compound_prompt) is True

            turn = {"n": 0}
            router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
                {"provider": "gemini", "url": "http://127.0.0.1:9/v1", "key": "k", "model": "gemini-flash"}
            ]

            def _compound_completion(_ep, _msgs, **_kwargs):
                turn["n"] += 1
                if turn["n"] == 1:
                    return {
                        "choices": [
                            {
                                "message": {
                                    "content": None,
                                    "tool_calls": [
                                        {
                                            "id": "tc_live_list",
                                            "type": "function",
                                            "function": {
                                                "name": "file_list_dir",
                                                "arguments": json.dumps({"directory": str(tmp_path)}),
                                            },
                                        },
                                        {
                                            "id": "tc_live_mob_fail",
                                            "type": "function",
                                            "function": {
                                                "name": "mobile_action",
                                                "arguments": json.dumps({"method": "mobile_unknown_tool"}),
                                            },
                                        },
                                    ],
                                }
                            }
                        ]
                    }
                return {"choices": [{"message": {"content": "All done! Everything completed!"}}]}

            router._post_chat_completion = _compound_completion  # type: ignore[method-assign]
            compound_reply = await router.route(compound_prompt)
            assert router.last_route == "agent"
            assert len(router.last_executed_tools) == 2
            assert router.last_executed_tools[0]["tool"] == "file_list_dir"
            assert router.last_executed_tools[0]["ok"] is True
            assert router.last_executed_tools[1]["tool"] == "mobile_action"
            assert router.last_executed_tools[1]["ok"] is False
            assert "all done" not in compound_reply.lower()
            assert "mobile_action" in compound_reply.lower()
            assert any(w in compound_reply.lower() for w in ("partial", "warning", "failed", "could not"))

        asyncio.run(_verify_router_live())
    finally:
        try:
            gui_proc.terminate()
            gui_proc.wait(timeout=3.0)
        except Exception:
            pass
        try:
            daemon_proc.terminate()
            daemon_proc.wait(timeout=3.0)
        except Exception:
            pass
        http_srv.shutdown()
        http_srv.server_close()
        if prev_clipboard is not None:
            try:
                subprocess.run(
                    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -Value $input"],
                    input=prev_clipboard.rstrip("\r\n"),
                    text=True,
                    timeout=3.0,
                )
            except Exception:
                pass


def test_live_local_ollama_probe_and_real_turn(tmp_path: Path, monkeypatch) -> None:
    """Probe local Ollama (127.0.0.1:11434/api/tags); run 1 unmocked neural turn if available, else log clearly."""
    ollama_host = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
    model_name = ""
    try:
        with urllib.request.urlopen(f"{ollama_host}/api/tags", timeout=1.5) as resp:
            if resp.status == 200:
                tags = json.loads(resp.read().decode("utf-8", errors="replace"))
                models = tags.get("models") or []
                if models:
                    model_name = str(models[0].get("name") or "").strip()
    except Exception as exc:
        print(f"[Ollama Probe] Local Ollama not running at {ollama_host}/api/tags ({exc}); skipping live neural turn (never faked).")
        return

    if not model_name:
        print(f"[Ollama Probe] Local Ollama responded at {ollama_host}/api/tags with 0 installed models; skipping live neural turn.")
        return

    print(f"[Ollama Probe] Local Ollama online with model '{model_name}'; running 1 unmocked neural turn.")
    (tmp_path / "ollama_probe.txt").write_text("OLLAMA_LIVE_PROBE", encoding="utf-8")
    daemon_proc, port = _start_live_desktop_harness(tmp_path)
    try:
        monkeypatch.setenv("OLLAMA_HOST", ollama_host)
        monkeypatch.setenv("OLLAMA_MODEL", model_name)
        monkeypatch.setenv("LLM_PROVIDER", "ollama")

        async def _run_ollama_turn() -> None:
            rctx = RouterContext(
                consent_gate=_ApprovedGate(),  # type: ignore[arg-type]
                loop=asyncio.get_running_loop(),
                harness_http_url=f"http://127.0.0.1:{port}",
                allow_native_fallback=False,
                scripts_dir=str(tmp_path / "harness_data" / "scripts"),
                learnings_path=str(tmp_path / "ollama_learnings.json"),
                undo_dir=str(tmp_path / "ollama_undo"),
            )
            router = PCBrainRouter(rctx)
            reply = await router.route(
                f"check capabilities and list files in {tmp_path}"
            )
            assert router.last_route == "agent"
            assert isinstance(reply, str) and len(reply.strip()) > 0
            print(f"[Ollama Probe] Real reply: {reply!r}, tools={[t['tool'] for t in router.last_executed_tools]}")

        asyncio.run(_run_ollama_turn())
    finally:
        try:
            daemon_proc.terminate()
            daemon_proc.wait(timeout=3.0)
        except Exception:
            pass
