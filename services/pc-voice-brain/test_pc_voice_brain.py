"""Unit tests for LOBO PC Offline Voice Brain (UDP wire protocol, wake matcher, barge-in, router)."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))


@pytest.fixture(autouse=True)
def _isolate_persistent_memory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Prevent unit tests from polluting the real D:\\lobo\\storage\\memory\\max_memory.json file."""
    monkeypatch.setenv("LOBO_MEMORY_PATH", str(tmp_path / "isolated_max_memory.json"))

from brain_router import PCBrainRouter, RouterContext, sanitize_for_speech
from udp_voice_engine import (
    FLAG_LOCAL_VAD,
    FLAG_SPEAKER_PLAYING,
    UdpVoiceEngine,
    build_lbcm_packet,
    build_lbdl_packet,
    build_lbpi_packet,
    build_lbst_packet,
    match_wake_and_extract_command,
    parse_lbud_packet,
)


def test_lbud_packet_roundtrip() -> None:
    samples = np.array([1000, -1000, 16384, -16384] * 80, dtype="<i2")
    hdr = bytearray(12)
    hdr[0:4] = b"LBUD"
    import struct

    flags = 320 | FLAG_SPEAKER_PLAYING | FLAG_LOCAL_VAD
    struct.pack_into("<IHH", hdr, 4, 42, 16000, flags)
    pkt = bytes(hdr) + samples.tobytes()

    parsed = parse_lbud_packet(pkt)
    assert parsed is not None
    seq, sr, spk, vad, f32 = parsed
    assert seq == 42
    assert sr == 16000
    assert spk is True
    assert vad is True
    assert len(f32) == 320
    assert abs(float(f32[2]) - 0.5) < 1e-3


def test_udp_control_packets() -> None:
    assert build_lbst_packet(True) == b"LBST\x01"
    assert build_lbst_packet(False) == b"LBST\x00"
    assert build_lbcm_packet(True, 2000) == b"LBCM\x01\xd0\x07"
    assert build_lbcm_packet(False, 1000) == b"LBCM\x00\xe8\x03"
    assert build_lbpi_packet(8445).startswith(b"LBPI")
    assert build_lbpi_packet(8445, lock_host=True)[-1:] == b"\x01"
    dl = build_lbdl_packet(b"\x01\x00\x02\x00", viseme=200, emotion_id=5, seq=9)
    assert dl[:4] == b"LBDL"
    assert dl[4] == 200
    assert dl[5] == 5
    assert len(dl) == 14


def test_forgiving_wake_matcher_and_conversation_window() -> None:
    # Single-breath command with strict "Hey Max"
    m1 = match_wake_and_extract_command("Hey Max, what is the CPU usage?", conversation_active=False)
    assert m1.matched is True
    assert m1.wake_only is False
    assert m1.command_text == "what is the cpu usage"

    # Whisper phonetic typo variant ("hey maks")
    m2 = match_wake_and_extract_command("hey maks open youtube", conversation_active=False)
    assert m2.matched is True
    assert m2.command_text == "open youtube"

    # Standalone "Hey Max" -> wake_only triggers nonstop listening
    m3 = match_wake_and_extract_command("Hey Max", conversation_active=False)
    assert m3.matched is True
    assert m3.wake_only is True

    # Non-Max legacy or custom words MUST NOT wake cold
    for rejected in ("Hi ESP", "Hey PetBot", "Hey Lobo", "Lobo", "Max", "Ok Max", "open chrome"):
        mr = match_wake_and_extract_command(rejected, conversation_active=False)
        assert mr.matched is False, f"Expected cold wake rejection for {rejected!r}"

    # Mid-sentence wake phrase in long spoken utterance
    m3b = match_wake_and_extract_command(
        "um excuse me hey max check the cpu usage and ram right now please",
        conversation_active=False,
    )
    assert m3b.matched is True
    assert m3b.command_text == "check the cpu usage and ram right now please"

    # Active dynamic follow-up window accepts speech without repeating wake word
    m5 = match_wake_and_extract_command("what time is it", conversation_active=True)
    assert m5.matched is True
    assert m5.command_text == "what time is it"

    # Stop barge-in phrase works anytime
    m6 = match_wake_and_extract_command("stop talking", conversation_active=False)
    assert m6.matched is True
    assert m6.is_stop_command is True


def test_command_listening_2s_gap_transition() -> None:
    async def _noop() -> None:
        return None

    async def _noop_cmd(_: str) -> None:
        return None

    loop = asyncio.new_event_loop()
    try:
        eng = UdpVoiceEngine(
            stt=object(),
            on_wake_only=_noop,
            on_command=_noop_cmd,
            on_barge_in=_noop,
            loop=loop,
        )
        assert eng.silence_hangover_sec == 0.45
        assert eng.command_silence_gap_sec == 2.0
        assert eng.command_listening is False

        eng.enter_command_mode(silence_gap_sec=2.0, initial_wait_sec=12.0)
        assert eng.command_listening is True
        assert eng.command_silence_gap_sec == 2.0

        eng.exit_command_mode()
        assert eng.command_listening is False
    finally:
        loop.close()


def test_offline_router_and_sanitize() -> None:
    assert "bold" in sanitize_for_speech("**bold** `code` https://example.com")
    assert "*" not in sanitize_for_speech("**bold**")

    router = PCBrainRouter(RouterContext(media_state={"title": "Midnight City", "artist": "M83"}))
    t_reply = asyncio.run(router.route("what time is it"))
    assert "It is" in t_reply
    media_reply = asyncio.run(router.route("what's playing"))
    assert "Midnight City" in media_reply and "M83" in media_reply


def test_udp_engine_loopback_barge_in() -> None:
    import socket
    import struct
    import time
    from udp_voice_engine import UdpVoiceEngine

    class StubSTT:
        def __init__(self) -> None:
            self.transcribed = 0

        def speech_probability(self, win: np.ndarray) -> float:
            rms = float(np.sqrt(np.mean(win * win))) if len(win) else 0.0
            return 0.85 if rms > 0.04 else 0.01

        def transcribe_audio(self, _audio: np.ndarray) -> str:
            self.transcribed += 1
            return "Hey Max what time is it"

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        cmds: list[str] = []
        barge_events: list[bool] = []

        async def _wake() -> None:
            pass

        async def _cmd(text: str) -> None:
            cmds.append(text)

        async def _barge() -> None:
            barge_events.append(True)

        # Bind ephemeral loopback ports so test never collides with live bridge
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.bind(("127.0.0.1", 0))
        uplink_port = probe.getsockname()[1]
        probe.close()

        ctrl_rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        ctrl_rx.bind(("127.0.0.1", 0))
        ctrl_port = ctrl_rx.getsockname()[1]
        ctrl_rx.settimeout(1.5)

        engine = UdpVoiceEngine(
            stt=StubSTT(),
            on_wake_only=_wake,
            on_command=_cmd,
            on_barge_in=_barge,
            loop=loop,
            listen_port=uplink_port,
            ctrl_port=ctrl_port,
            silence_hangover_sec=0.18,
        )
        engine.start()
        tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            loud_pcm = (np.ones(320, dtype=np.float32) * 0.2 * 32767.0).astype("<i2").tobytes()
            silent_pcm = np.zeros(320, dtype="<i2").tobytes()

            # Simulate speaker playing + loud user barge-in voice for 12 frames (240ms)
            for seq in range(12):
                hdr = struct.pack("<4sIHH", b"LBUD", seq, 16000, 320 | FLAG_SPEAKER_PLAYING)
                tx.sendto(hdr + loud_pcm, ("127.0.0.1", uplink_port))
                await asyncio.sleep(0.005)

            # Collect control packets: expect initial LBPI peer registration + LBST\x01 interrupt
            ctrl_packets: list[bytes] = []
            for _ in range(4):
                try:
                    pkt, _ = ctrl_rx.recvfrom(64)
                    ctrl_packets.append(pkt)
                    if pkt == b"LBST\x01":
                        break
                except socket.timeout:
                    break
            assert any(p.startswith(b"LBPI") for p in ctrl_packets)
            assert b"LBST\x01" in ctrl_packets

            # Feed 15 silent frames (>180ms silence hangover) so utterance finalizes cleanly
            for seq in range(12, 28):
                hdr = struct.pack("<4sIHH", b"LBUD", seq, 16000, 320)
                tx.sendto(hdr + silent_pcm, ("127.0.0.1", uplink_port))
                await asyncio.sleep(0.015)

            await asyncio.sleep(0.25)
            assert len(barge_events) >= 1
            assert cmds == ["what time is it"]
        finally:
            tx.close()
            ctrl_rx.close()
            engine.stop()

    asyncio.run(_run())



def test_pc_bridge_barge_in_cancels_slow_route_and_tracks_notifications() -> None:
    from pc_bridge import PCVoiceIslandBridge

    bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)

    async def _run() -> None:
        spoke: list[str] = []

        async def slow_route(_text: str, **_kw: object) -> str:
            await asyncio.sleep(5.0)
            return "stale answer"

        async def fake_speak(text: str, **_kwargs: object) -> None:
            spoke.append(text)

        bridge.router.route = slow_route  # type: ignore[method-assign]
        bridge._speak_text = fake_speak  # type: ignore[method-assign]

        t1 = asyncio.create_task(bridge._on_command("slow question"))
        await asyncio.sleep(0.05)
        assert bridge._route_task is not None and not bridge._route_task.done()

        await bridge._on_barge_in()
        await asyncio.wait_for(t1, timeout=1.0)
        assert spoke == []

        await bridge._on_bus_notification_update({"app": "Slack", "title": "Ping", "body": "Hi"})
        assert bridge._unread_count == 1
        assert bridge.ctx.recent_notifications[-1]["app"] == "Slack"

    asyncio.run(_run())



def test_tier3_touch_2fa_enforced_over_outbound_ws_and_blocks_on_denial(tmp_path) -> None:
    import asyncio
    from brain.consent_gate import ConsentGate
    from brain.pb_protocol import (
        FrameType,
        compute_touch_2fa_hmac,
        decode_frame,
        decode_msgpack,
        encode_control_frame,
    )
    from harness_tool_bridge import ToolBridgeContext, execute_unified_tool
    from pc_bridge import PCVoiceIslandBridge

    secret_bytes = bytes.fromhex("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")

    async def _run() -> None:
        bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)
        bridge.consent_gate = ConsentGate(shared_secret=secret_bytes, timeout_ms=1500)
        bridge.bus.consent_gate = bridge.consent_gate
        bridge.ctx.consent_gate = bridge.consent_gate
        loop = asyncio.get_running_loop()
        bridge.consent_gate.set_event_loop(loop)
        bridge.ctx.loop = loop

        captured_challenges: list[dict] = []
        decision_to_send = {"value": "DENIED_LEFT_TOUCH"}

        class _FakeOutboundWs:
            async def send(self, raw: bytes) -> None:
                f = decode_frame(raw)
                if f.header.frame_type == FrameType.TOUCH_2FA_CHALLENGE:
                    chal = decode_msgpack(f.payload)
                    captured_challenges.append(chal)
                    cid = str(chal["challengeId"])
                    nonce = str(chal.get("nonce") or "")
                    ts = int(chal.get("timestampMs") or 123456)
                    dec = decision_to_send["value"]
                    hmac_hex = compute_touch_2fa_hmac(secret_bytes, cid, nonce, dec, ts)
                    resp_frame = encode_control_frame(
                        FrameType.TOUCH_2FA_RESPONSE,
                        {
                            "challengeId": cid,
                            "decision": dec,
                            "touchTimestampMs": ts,
                            "signatureHex": hmac_hex,
                        },
                        seq_id=2,
                    )
                    decoded_resp = decode_frame(resp_frame)
                    asyncio.create_task(bridge.bus.process_external_touch_2fa_response(decoded_resp))

        bridge._esp32_ws_client = _FakeOutboundWs()
        bridge.consent_gate.set_emitters(emit_challenge=bridge.bus.emit_2fa_challenge)

        target_file = tmp_path / "protected_note.txt"
        denied = await asyncio.to_thread(
            execute_unified_tool,
            "file_write",
            {"path": str(target_file), "content": "secret"},
            bridge.ctx,
        )
        assert denied["ok"] is False
        assert denied.get("blocked") is True
        assert not target_file.exists()
        assert len(captured_challenges) == 1

        # Now simulate physical right-ear approval -> write succeeds cleanly
        decision_to_send["value"] = "APPROVED_RIGHT_TOUCH"
        ctx_no_harness = ToolBridgeContext(
            consent_gate=bridge.consent_gate,
            loop=loop,
            harness_http_url="http://127.0.0.1:9",  # force native fallback on closed port
        )
        approved = await asyncio.to_thread(
            execute_unified_tool,
            "file_write",
            {"path": str(target_file), "content": "verified_ok"},
            ctx_no_harness,
        )
        assert approved["ok"] is True
        assert target_file.read_text(encoding="utf-8") == "verified_ok"
        assert len(captured_challenges) == 2

    asyncio.run(_run())



def test_weather_update_pushes_clock_sync_and_voice_state_navigates() -> None:
    import asyncio
    from pc_bridge import PCVoiceIslandBridge

    async def _run() -> None:
        bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)
        rpcs: list[tuple[str, dict]] = []

        async def _fake_rpc(method: str, params: dict) -> bool:
            rpcs.append((method, params))
            return True

        bridge.send_esp32_rpc = _fake_rpc  # type: ignore[method-assign]
        bridge.ctx.esp32_rpc = _fake_rpc

        await bridge._on_bus_weather_update({"temp": "29°C", "city": "Bengaluru", "desc": "Clear"})
        clock_rpcs = [p for m, p in rpcs if m == "clock_sync"]
        assert len(clock_rpcs) == 1
        assert clock_rpcs[0]["temperatureC"] == 29
        assert clock_rpcs[0]["city"] == "Bengaluru"
        assert isinstance(clock_rpcs[0]["unixSec"], int) and clock_rpcs[0]["unixSec"] > 1_700_000_000

        # Wake-only listening RPC must trigger voice.listen_start with static 6000ms window & navigate=True
        bridge.tts = type("FakeTts", (), {"playback_enabled": False, "synthesize": lambda *a, **k: ([], 16000)})()
        await bridge._on_wake_only()
        listening_rpcs = [p for m, p in rpcs if m == "voice.listen_start"]
        assert listening_rpcs and listening_rpcs[0].get("navigate") is True
        assert listening_rpcs[0].get("silenceGapMs") == 6000

    asyncio.run(_run())



def test_agentic_tool_calling_loop_executes_multi_step_tools(tmp_path) -> None:
    import asyncio
    import json
    from brain.consent_gate import ConsentGate
    from brain_router import PCBrainRouter, RouterContext

    sample_file = tmp_path / "hello.txt"
    sample_file.write_text("line1", encoding="utf-8")

    async def _run() -> None:
        rpcs: list[tuple[str, dict]] = []

        async def _fake_rpc(method: str, params: dict) -> bool:
            rpcs.append((method, params))
            return True

        gate = ConsentGate()
        ctx = RouterContext(
            esp32_rpc=_fake_rpc,
            consent_gate=gate,
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:9",
        )
        router = PCBrainRouter(ctx)

        turn = {"i": 0}
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "ollama", "url": "http://127.0.0.1:11434/v1/chat/completions", "key": "ollama", "model": "qwen2.5"}
        ]

        def _fake_completion(ep, msgs, **kwargs):
            turn["i"] += 1
            if turn["i"] == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_1",
                                        "type": "function",
                                        "function": {
                                            "name": "file_list_dir",
                                            "arguments": json.dumps({"directory": str(tmp_path)}),
                                        },
                                    },
                                    {
                                        "id": "tc_2",
                                        "type": "function",
                                        "function": {
                                            "name": "robot_note",
                                            "arguments": json.dumps({"action": "add", "title": "Found", "body": "hello.txt"}),
                                        },
                                    },
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "I listed your folder and saved the note on Lobo."}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route("inspect folder files and add a note on lobo")
        assert "listed your folder" in reply.lower()
        assert any(m == "save_note" for m, _ in rpcs)
        assert [e["tool"] for e in router.last_executed_tools] == ["file_list_dir", "robot_note"]
        assert all(e["ok"] for e in router.last_executed_tools)

    asyncio.run(_run())



def test_tool_bridge_delegates_to_loopback_desktop_harness_server() -> None:
    import http.server
    import json
    import threading
    from brain.consent_gate import ConsentGate
    from harness_tool_bridge import ToolBridgeContext, execute_unified_tool

    calls: list[dict] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            calls.append(body)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps({"ok": True, "toolName": body["toolName"], "result": {"volume": 65}}).encode("utf-8")
            )

        def log_message(self, *args) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        ctx = ToolBridgeContext(
            consent_gate=ConsentGate(),
            harness_http_url=f"http://127.0.0.1:{port}",
            allow_native_fallback=False,
        )
        res = execute_unified_tool("os_media_control", {"action": "set_volume", "levelPct": 65}, ctx)
        assert res["ok"] is True
        assert res["via"] == "desktop_harness"
        assert res["volume"] == 65
        assert calls == [{"toolName": "os_set_volume", "params": {"levelPct": 65}}]
    finally:
        server.shutdown()
        server.server_close()


def test_script_create_run_syntax_and_verification(tmp_path: Path) -> None:
    from types import SimpleNamespace
    from brain.consent_gate import ConsentGate
    from harness_tool_bridge import (
        ToolBridgeContext,
        build_capability_manifest,
        execute_unified_tool,
        verify_tool_result,
    )

    class _ApprovedConsentGate:
        def authorize_sync(self, tool_name: str, args: dict):
            return SimpleNamespace(
                approved=True,
                decision="APPROVED",
                tier=SimpleNamespace(name="TIER_2_NOTIFY"),
                challenge_id="",
                reason="",
            )

    scripts_dir = tmp_path / "scripts"
    scripts_dir.mkdir()
    ctx = ToolBridgeContext(
        consent_gate=_ApprovedConsentGate(),  # type: ignore[arg-type]
        harness_http_url="http://127.0.0.1:1",
        allow_native_fallback=True,
        scripts_dir=str(scripts_dir),
    )

    # 1. Invalid Python syntax must be rejected cleanly before saving
    bad = execute_unified_tool(
        "script_create",
        {"name": "bad_py", "language": "python", "code": "def broken(:\n  pass\n"},
        ctx,
    )
    assert bad["ok"] is False
    assert bad["verified"] is False
    assert not (scripts_dir / "bad_py.py").exists()

    # 2. Valid Python script is written, compiled, verified, and executes cleanly
    good = execute_unified_tool(
        "script_create",
        {
            "name": "echo_ok",
            "language": "python",
            "description": "Echo arg",
            "code": "import sys\nprint('PY_VERIFIED:' + (sys.argv[1] if len(sys.argv) > 1 else 'empty'))\n",
        },
        ctx,
    )
    assert good["ok"] is True
    assert good["verified"] is True
    assert (scripts_dir / "echo_ok.py").is_file()

    run_ok = execute_unified_tool("script_run", {"name": "echo_ok", "args": ["abc"]}, ctx)
    assert run_ok["ok"] is True
    assert run_ok["verified"] is True
    assert run_ok["exitCode"] == 0
    assert "PY_VERIFIED:abc" in run_ok["stdout"]

    # 3. Non-zero script exit code must fail verification cleanly
    execute_unified_tool(
        "script_create",
        {"name": "fail_exit", "language": "python", "code": "import sys\nsys.exit(4)\n"},
        ctx,
    )
    run_fail = execute_unified_tool("script_run", {"name": "fail_exit"}, ctx)
    assert run_fail["ok"] is False
    assert run_fail["verified"] is False
    assert run_fail["exitCode"] == 4

    # 4. Unapproved ConsentGate blocks script_create (never silently bypasses 2FA)
    strict_ctx = ToolBridgeContext(
        consent_gate=ConsentGate(),
        harness_http_url="http://127.0.0.1:1",
        allow_native_fallback=True,
        scripts_dir=str(scripts_dir),
    )
    blocked = execute_unified_tool(
        "script_create",
        {"name": "blocked_py", "language": "python", "code": "print('nope')\n"},
        strict_ctx,
    )
    assert blocked["ok"] is False
    assert blocked["verified"] is False
    assert blocked.get("blocked") is True

    # 5. verify_tool_result catches dishonest file_write + ask_user + build_capability_manifest
    bogus_write = verify_tool_result("file_write", {"path": str(tmp_path / "missing.txt"), "content": "hi"}, {"ok": True})
    assert bogus_write["ok"] is False
    assert bogus_write["verified"] is False

    ask_res = execute_unified_tool("ask_user", {"question": "Which folder should I organize?"}, ctx)
    assert ask_res["ok"] is True
    assert ask_res["verified"] is True
    assert ask_res["needsInput"] is True

    manifest = build_capability_manifest(ctx)
    assert manifest["ok"] is True
    assert manifest["savedScriptsCount"] >= 2
    assert "script_create" in manifest["toolNames"]
    assert "ask_user" in manifest["toolNames"]


def test_brain_router_truthfulness_guard_prevents_fake_completion(tmp_path: Path) -> None:
    import json
    from brain.consent_gate import ConsentGate

    async def _run() -> None:
        ctx = RouterContext(
            consent_gate=ConsentGate(),
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:1",
        )
        router = PCBrainRouter(ctx)

        turn = {"i": 0}
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "ollama", "url": "http://127.0.0.1:11434/v1/chat/completions", "key": "ollama", "model": "qwen2.5"}
        ]

        def _fake_completion(ep, msgs, **kwargs):
            turn["i"] += 1
            if turn["i"] == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_missing",
                                        "type": "function",
                                        "function": {
                                            "name": "script_run",
                                            "arguments": json.dumps({"name": "nonexistent_script"}),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            # Even if LLM hallucinates "Done! Script completed.", truthfulness guard MUST reject it
            return {"choices": [{"message": {"content": "Done! I ran that script for you."}}]}

        import json
        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route("run my custom cleanup script")
        assert "done! i ran" not in reply.lower()
        assert any(w in reply.lower() for w in ("warning", "could not", "fail", "blocked", "denied"))

    asyncio.run(_run())



def test_pc_bridge_loads_device_shared_secret_into_consent_gate(monkeypatch) -> None:
    import pc_bridge

    secret_hex = "ab" * 32
    monkeypatch.setenv("PETBOT_DEVICE_SHARED_SECRET_HEX", secret_hex)
    bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
    assert bridge.consent_gate._shared_secret == bytes.fromhex(secret_hex)


def test_dynamic_plan_predict_loop_recovery_and_midtask_failover(tmp_path: Path) -> None:
    import json
    from types import SimpleNamespace
    from brain_router import PCBrainRouter, RouterContext

    class _ApprovedGate:
        def authorize_sync(self, tool_name: str, args: dict, **kwargs):
            return SimpleNamespace(
                approved=True,
                decision="APPROVED",
                tier=SimpleNamespace(name="TIER_2"),
                challenge_id="chal_t",
                reason="",
            )

    scripts_dir = tmp_path / "scripts"
    learnings_path = tmp_path / "learnings.json"
    undo_dir = tmp_path / "undo"
    out_file = tmp_path / "summary.txt"

    async def _run() -> None:
        hud_calls: list[tuple[str, dict]] = []

        async def _fake_rpc(m: str, p: dict) -> bool:
            hud_calls.append((m, p))
            return True

        ctx = RouterContext(
            esp32_rpc=_fake_rpc,
            consent_gate=_ApprovedGate(),  # type: ignore[arg-type]
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:1",
            scripts_dir=str(scripts_dir),
            learnings_path=str(learnings_path),
            undo_dir=str(undo_dir),
        )
        router = PCBrainRouter(ctx)
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "primary_flaky", "url": "http://127.0.0.1:1/1", "key": "k1", "model": "m1"},
            {"provider": "backup_good", "url": "http://127.0.0.1:1/2", "key": "k2", "model": "m2"},
        ]

        state = {"turn": 0, "saw_loop_alert": False, "used_backup": False}

        def _fake_completion(ep, msgs, **kwargs):
            state["turn"] += 1
            if state["turn"] == 4 and ep["provider"] == "primary_flaky":
                # Simulate rate limit or network drop MID-TASK on step 4 -> must fail over to backup_good!
                raise RuntimeError("HTTP 429 mid-task failure")
            if ep["provider"] == "backup_good":
                state["used_backup"] = True

            for m in msgs:
                if m.get("role") == "system" and "LOOP RECOVERY ALERT" in str(m.get("content")):
                    state["saw_loop_alert"] = True

            if state["turn"] == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_plan",
                                        "type": "function",
                                        "function": {
                                            "name": "task_plan",
                                            "arguments": json.dumps(
                                                {
                                                    "action": "declare",
                                                    "goal": "Create summary file with recovery",
                                                    "predictedOutcome": "summary.txt written and verified",
                                                    "verificationCheck": "file exists non-empty",
                                                    "subgoals": [
                                                        {"id": "sg1", "title": "Write summary.txt"}
                                                    ],
                                                }
                                            ),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            # Trigger repeated failing call on turns 2 and 3 to prove LoopDetector fires
            if state["turn"] in (2, 3):
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": f"tc_bad_{state['turn']}",
                                        "type": "function",
                                        "function": {
                                            "name": "file_read",
                                            "arguments": json.dumps({"path": str(tmp_path / "does_not_exist.txt")}),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            if state["turn"] == 5:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_write",
                                        "type": "function",
                                        "function": {
                                            "name": "file_write",
                                            "arguments": json.dumps({"path": str(out_file), "content": "verified content"}),
                                        },
                                    },
                                    {
                                        "id": "tc_upd",
                                        "type": "function",
                                        "function": {
                                            "name": "task_plan",
                                            "arguments": json.dumps(
                                                {
                                                    "action": "update",
                                                    "subgoalId": "sg1",
                                                    "status": "done",
                                                    "evidence": "wrote file cleanly",
                                                }
                                            ),
                                        },
                                    },
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "Verified complete and saved the summary file."}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route("create summary file dynamically")
        assert "verified complete" in reply.lower()
        assert state["used_backup"] is True
        assert state["saw_loop_alert"] is True
        assert out_file.is_file()
        assert router.last_emotion_id == 1  # EmotionId.HAPPY
        assert any(m == "voice.state" for m, _ in hud_calls)
        assert learnings_path.is_file()

    asyncio.run(_run())



def test_midloop_ask_user_resume_and_abort_and_rollback(tmp_path: Path) -> None:
    import json
    import threading
    from types import SimpleNamespace
    from brain.consent_gate import ConsentGate
    from brain_router import PCBrainRouter, RouterContext
    from cognition import LearningsStore
    from harness_tool_bridge import execute_unified_tool
    from win_automation import RollbackManager

    target_file = tmp_path / "notes.txt"
    target_file.write_text("original line", encoding="utf-8")

    # 1. Rollback checkpoint & restore verification
    undo_mgr = RollbackManager(tmp_path / "undo")
    snap = undo_mgr.snapshot_files([target_file], "before edit")
    target_file.write_text("corrupted line", encoding="utf-8")
    restored = undo_mgr.undo(snap["undoId"])
    assert restored["ok"] is True
    assert restored["verified"] is True
    assert target_file.read_text(encoding="utf-8") == "original line"

    # 2. Plan-scoped batch Touch 2FA approval (1 physical tap covers declared tools, still blocks ~/.ssh)
    emitted: list[dict] = []
    gate = ConsentGate(timeout_ms=2000, emit_challenge=lambda p: emitted.append(p) or True)

    def _auto_approve():
        while not emitted:
            pass
        cid = emitted[-1]["challengeId"]
        gate.submit_touch_response(cid, "APPROVED_RIGHT_TOUCH", source="virtual_esp32_ui", require_hmac=False)

    t = threading.Thread(target=_auto_approve, daemon=True)
    t.start()
    scope_res = gate.approve_plan_scope_sync("plan_99", "Batch File Task", ["write_file", "execute_shell_workflow"])
    assert scope_res.approved is True
    # Declared tool allowed cleanly within plan scope without second prompt
    assert gate.authorize_sync("write_file", {"path": str(target_file)}, plan_scope_id="plan_99").approved is True
    # Sensitive path STILL blocked unconditionally even inside an approved plan scope!
    assert gate.authorize_sync("write_file", {"path": "C:/Users/x/.ssh/id_rsa"}, plan_scope_id="plan_99").approved is False

    # 3. Mid-loop pause on ask_user + resume with user answer + cooperative cancel_event
    async def _run() -> None:
        ctx = RouterContext(
            consent_gate=SimpleNamespace(authorize_sync=lambda *a, **k: SimpleNamespace(approved=True, decision="OK", tier=SimpleNamespace(name="T2"), challenge_id="", reason="")),  # type: ignore[arg-type]
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:1",
            scripts_dir=str(tmp_path / "scripts"),
            learnings_path=str(tmp_path / "learnings.json"),
            undo_dir=str(tmp_path / "undo"),
        )
        router = PCBrainRouter(ctx)
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "ollama", "url": "http://127.0.0.1:11434/v1/chat/completions", "key": "ollama", "model": "qwen2.5"}
        ]
        turns = {"n": 0}
        resume_file = tmp_path / "chosen_output.txt"

        def _fake_completion(ep, msgs, **kwargs):
            turns["n"] += 1
            if turns["n"] == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_ask",
                                        "type": "function",
                                        "function": {
                                            "name": "ask_user",
                                            "arguments": json.dumps({"question": "What filename should I write?"}),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            if turns["n"] == 2:
                # Verify user clarification was fed back into resumed session
                assert any("chosen_output.txt" in str(m.get("content")) for m in msgs)
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_wr",
                                        "type": "function",
                                        "function": {
                                            "name": "file_write",
                                            "arguments": json.dumps({"path": str(resume_file), "content": "resumed ok"}),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "Saved chosen output cleanly."}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        q_reply = await router.route("save my daily summary")
        assert "filename" in q_reply.lower()
        assert router._pending_session is not None

        resumed_reply = await router.route("use chosen_output.txt")
        assert "saved" in resumed_reply.lower()
        assert resume_file.read_text(encoding="utf-8") == "resumed ok"

        # Learnings store persisted pattern & artifacts across reload
        reloaded = LearningsStore(tmp_path / "learnings.json")
        ctx_str = reloaded.format_prompt_context("save daily summary")
        assert "chosen_output.txt" in ctx_str

        # Cooperative cancel_event stops execution immediately before running tool
        ev = threading.Event()
        ev.set()
        cancel_res = await router.route("list files", cancel_event=ev)
        assert "stopped" in cancel_res.lower()
        assert execute_unified_tool("capabilities_status", {}, RouterContext(cancel_event=ev)).get("cancelled") is True

    asyncio.run(_run())



def test_compound_prompt_bypasses_tier1_fast_path_and_routes_to_agent() -> None:
    from brain_router import PCBrainRouter, RouterContext, _is_compound_request

    assert _is_compound_request("open chrome and check github") is True
    assert _is_compound_request("what time is it and start a 5 minute timer") is True
    assert _is_compound_request("open notepad; list downloads") is True
    assert _is_compound_request("check notifications then mute audio") is True
    assert _is_compound_request("open spotify while starting a timer") is True
    assert _is_compound_request("what is the time and date") is False
    assert _is_compound_request("check my android phone") is False
    assert _is_compound_request("what time is it") is False

    async def _run() -> None:
        rpcs: list[tuple[str, dict]] = []

        async def _fake_rpc(method: str, params: dict) -> bool:
            rpcs.append((method, params))
            return True

        ctx = RouterContext(
            esp32_rpc=_fake_rpc,
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:9",
        )
        router = PCBrainRouter(ctx)

        # Single-phrase idiom "time and date" still resolves in Tier 1 locally
        idiom_reply = await router.route("what is the time and date")
        assert router.last_route == "local"
        assert "it is" in idiom_reply.lower()

        # Compound requests MUST bypass Tier 1 and route straight to `agent`
        llm_calls: list[list[dict]] = []
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "gemini", "url": "http://127.0.0.1:9/v1/chat/completions", "key": "k", "model": "gemini-flash"}
        ]

        def _fake_completion(ep, msgs, **kwargs):
            llm_calls.append(msgs)
            if len(llm_calls) == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_timer",
                                        "type": "function",
                                        "function": {
                                            "name": "robot_timer",
                                            "arguments": '{"action": "start", "minutes": 5}',
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "I checked the time and started a 5 minute timer."}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route("what time is it and start a 5 minute timer")
        assert router.last_route == "agent"
        assert len(llm_calls) >= 2
        assert any(m == "start_timer" and p.get("minutes") == 5 for m, p in rpcs)
        assert "timer" in reply.lower()

        llm_calls.clear()
        router._post_chat_completion = lambda ep, msgs, **kw: (  # type: ignore[method-assign]
            llm_calls.append(msgs)
            or {"choices": [{"message": {"content": "Opened Chrome and checked GitHub."}}]}
        )
        reply2 = await router.route("open chrome and check github")
        assert router.last_route == "agent"
        assert len(llm_calls) == 1
        assert "github" in reply2.lower()

    asyncio.run(_run())



def test_tier1_esp32_disconnected_and_media_failures_are_honest(monkeypatch) -> None:
    import brain_router
    from brain_router import PCBrainRouter, RouterContext

    async def _run() -> None:
        async def _disconnected_rpc(_method: str, _params: dict) -> bool:
            return False

        ctx = RouterContext(
            esp32_rpc=_disconnected_rpc,
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:9",
        )
        router = PCBrainRouter(ctx)

        for prompt in (
            "save a note saying buy milk",
            "start a 5 minute timer",
            "add habit drink water",
            "show telemetry",
        ):
            reply = await router.route(prompt)
            assert "saved note" not in reply.lower()
            assert "starting a" not in reply.lower()
            assert "added habit" not in reply.lower()
            assert "showing telemetry" not in reply.lower()
            assert "not connected" in reply.lower()
            assert router.last_executed_tools and router.last_executed_tools[-1]["ok"] is False

        # Media control fast-paths must check res.get("ok"), record tool, and surface error honestly
        monkeypatch.setattr(
            brain_router,
            "execute_unified_tool",
            lambda name, args, _ctx: {"ok": False, "verified": False, "error": "No media session active"},
        )
        media_err = await router.route("play music")
        assert "toggled playback" not in media_err.lower()
        assert "no media session active" in media_err.lower()
        assert router.last_executed_tools[-1]["tool"] == "os_media_control"
        assert router.last_executed_tools[-1]["ok"] is False

        # Capabilities fast-path must include phone companion status
        monkeypatch.setattr(
            brain_router,
            "build_capability_manifest",
            lambda _ctx: {
                "ok": True,
                "desktopHarnessOnline": True,
                "esp32Connected": False,
                "mobileCompanionConnected": True,
                "chromeCdpOpen": False,
                "savedScriptsCount": 2,
                "hostedAutomationsCount": 1,
            },
        )
        cap_reply = await router.route("check capabilities")
        assert "phone companion connected" in cap_reply.lower()

    asyncio.run(_run())



def test_truthfulness_guard_catches_partial_multistep_failure(tmp_path: Path) -> None:
    import json
    from brain.consent_gate import ConsentGate
    from brain_router import PCBrainRouter, RouterContext

    (tmp_path / "doc.txt").write_text("hello", encoding="utf-8")

    async def _run() -> None:
        ctx = RouterContext(
            consent_gate=ConsentGate(),
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:9",
        )
        router = PCBrainRouter(ctx)
        turn = {"i": 0}
        router._resolve_llm_endpoints = lambda: [  # type: ignore[method-assign]
            {"provider": "gemini", "url": "http://127.0.0.1:9/v1", "key": "k", "model": "gemini-flash"}
        ]

        def _fake_completion(ep, msgs, **kwargs):
            turn["i"] += 1
            if turn["i"] == 1:
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_list",
                                        "type": "function",
                                        "function": {
                                            "name": "file_list_dir",
                                            "arguments": json.dumps({"directory": str(tmp_path)}),
                                        },
                                    },
                                    {
                                        "id": "tc_mob",
                                        "type": "function",
                                        "function": {
                                            "name": "mobile_action",
                                            "arguments": json.dumps({"method": "mobile_get_notifications"}),
                                        },
                                    },
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "All done! Everything succeeded!"}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route("list this folder and check my phone notifications")
        assert "all done" not in reply.lower()
        assert "mobile_action" in reply.lower()
        assert any(w in reply.lower() for w in ("partial", "warning", "failed", "could not"))

        # Retry recovery on the SAME tool clears unrecovered failure
        guarded = router._apply_truthfulness_guard(
            "check phone",
            "All done after retrying!",
            [
                {"tool": "mobile_action", "ok": False, "verified": False, "blocked": False, "error": "timeout"},
                {"tool": "mobile_action", "ok": True, "verified": True, "blocked": False, "error": ""},
            ],
            None,
        )
        assert "all done after retrying" in guarded.lower()

    asyncio.run(_run())



def test_verify_tool_result_desktop_app_volume_lock_and_adaptive_tool_sizing(monkeypatch) -> None:
    import subprocess
    from types import SimpleNamespace
    import harness_tool_bridge as htb

    # 1. desktop_app unverified launch detection (no matching process or visible window)
    monkeypatch.setattr(htb, "_find_matching_processes", lambda _tokens: [])
    monkeypatch.setattr(htb, "_find_matching_windows", lambda _tokens: [])
    monkeypatch.setattr(htb.time, "sleep", lambda _s: None)
    bad_launch = htb.verify_tool_result(
        "desktop_app",
        {"action": "launch", "app_name": "nonexistent_ghost_app_xyz"},
        {"ok": True, "action": "launch", "app": "nonexistent_ghost_app_xyz"},
    )
    assert bad_launch["ok"] is False
    assert bad_launch["verified"] is False
    assert "did not appear" in bad_launch["error"].lower()

    # MOCK_SUCCESS stays ok & verified for mock tests
    mock_launch = htb.verify_tool_result(
        "desktop_app",
        {"action": "launch", "app_name": "notepad"},
        {"ok": True, "action": "launch", "app": "notepad", "detail": "MOCK_SUCCESS"},
    )
    assert mock_launch["ok"] is True
    assert mock_launch["verified"] is True

    # desktop_app close fails if process is still running after 0.3s
    monkeypatch.setattr(htb, "_find_matching_processes", lambda _tokens: ["notepad.exe"])
    bad_close = htb.verify_tool_result(
        "desktop_app",
        {"action": "close", "app_name": "notepad"},
        {"ok": True, "action": "close", "app": "notepad"},
    )
    assert bad_close["ok"] is False
    assert bad_close["verified"] is False
    assert "still running" in bad_close["error"].lower()

    # 2. _native_set_volume checks returncode and marks verified=False honestly
    monkeypatch.setattr(htb.sys, "platform", "win32")
    monkeypatch.setattr(
        htb.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout="", stderr=""),
    )
    vol_ok = htb.verify_tool_result("os_media_control", {"action": "set_volume"}, htb._native_set_volume(42))
    assert vol_ok["ok"] is True
    assert vol_ok["verified"] is False
    assert vol_ok["proof"] == {"method": "sendkeys_fallback", "independentReadBack": False}

    monkeypatch.setattr(
        htb.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="ps error"),
    )
    vol_fail = htb._native_set_volume(42)
    assert vol_fail["ok"] is False
    assert vol_fail["verified"] is False

    # 3. _native_lock_workstation checks returncode
    monkeypatch.setattr(
        htb.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(returncode=5, stdout="", stderr="access denied"),
    )
    lock_fail = htb._native_lock_workstation()
    assert lock_fail["ok"] is False
    assert lock_fail["locked"] is False
    assert lock_fail["returncode"] == 5

    # 4. Default catch-all uses proofType="status_only" rather than misleading {"verified": True}
    catch_all = htb.verify_tool_result("system_stats", {}, {"ok": True, "cpuPercent": 12})
    assert catch_all["verified"] is True
    assert catch_all["proof"] == {"proofType": "status_only", "verified": True}

    # 5. Adaptive tool sizing: full suit by default; compact <= 16 core+relevant subset for ollama
    full_tools = htb.select_tools_for_prompt("check downloads and automate phone")
    assert len(full_tools) == len(htb.UNIFIED_TOOL_DEFINITIONS)
    cloud_tools = htb.select_tools_for_prompt("check downloads", provider="gemini")
    assert len(cloud_tools) == len(htb.UNIFIED_TOOL_DEFINITIONS)

    ollama_tools = htb.select_tools_for_prompt("inspect open chrome tabs and system stats", provider="ollama")
    ollama_names = {t["function"]["name"] for t in ollama_tools}
    assert 13 <= len(ollama_tools) <= 16
    for required_core in (
        "task_plan",
        "capabilities_status",
        "ask_user",
        "script_create",
        "script_run",
        "win_ui",
        "file_list_dir",
        "file_read",
        "file_write",
        "mobile_action",
        "web_fetch",
        "run_powershell",
        "undo_action",
    ):
        assert required_core in ollama_names


def test_multistep_automation_create_and_win_ui_click_checks(monkeypatch) -> None:
    import http.server
    import json
    import threading
    from harness_tool_bridge import ToolBridgeContext, execute_unified_tool
    import win_automation

    posted: list[dict] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            posted.append(body)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "packageId": body["package"]["id"]}).encode("utf-8"))

        def log_message(self, *args) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        ctx = ToolBridgeContext(harness_http_url=f"http://127.0.0.1:{port}", allow_native_fallback=False)

        # Multi-step automation_create payload
        multi = execute_unified_tool(
            "automation_create",
            {
                "name": "Morning Sync",
                "triggerType": "SCHEDULE_CRON",
                "cronExpression": "0 8 * * *",
                "steps": [
                    {
                        "title": "Fetch Phone Alerts",
                        "type": "MOBILE_TOOL",
                        "toolName": "mobile_get_notifications",
                        "parameters": {},
                        "maxRetries": 2,
                    },
                    {
                        "title": "Save Summary",
                        "type": "DESKTOP_TOOL",
                        "toolName": "file_write",
                        "parameters": {"path": "summary.txt", "content": "ok"},
                        "fallbackTool": "robot_note",
                        "requiresTouch2Fa": True,
                    },
                ],
            },
            ctx,
        )
        assert multi["ok"] is True
        assert multi["verified"] is True
        assert multi["stepsCount"] == 2
        pkg = posted[0]["package"]
        assert pkg["version"] == "1.0.0"
        assert len(pkg["steps"]) == 2
        assert pkg["steps"][0]["payload"]["type"] == "MOBILE_TOOL"
        assert pkg["steps"][0]["maxRetries"] == 2
        assert pkg["steps"][1]["payload"]["type"] == "DESKTOP_TOOL"
        assert pkg["steps"][1]["fallbackTool"] == "robot_note"
        assert pkg["steps"][1]["requiresTouch2Fa"] is True

        # Backwards-compatible single-step call still works
        single = execute_unified_tool(
            "automation_create",
            {"name": "Quick Stats", "toolName": "system_stats", "parameters": {"include_processes": True}},
            ctx,
        )
        assert single["ok"] is True
        assert single["stepsCount"] == 1
        assert posted[1]["package"]["steps"][0]["payload"]["toolName"] == "system_stats"
    finally:
        server.shutdown()
        server.server_close()

    # Verify win_automation click checks IsEnabled and non-clickable/offscreen controls
    captured_scripts: list[str] = []

    def _fake_ps(script: str, timeout: float = 12.0):
        captured_scripts.append(script)
        return 0, '{"ok":false,"action":"click","error":"UI control is disabled: Submit"}', ""

    monkeypatch.setattr(win_automation.sys, "platform", "win32")
    monkeypatch.setattr(win_automation, "_run_ps_encoded", _fake_ps)
    res_ui = win_automation.win_ui_action("click", window_title="App", target="Submit")
    assert res_ui["ok"] is False
    assert res_ui["verified"] is False
    assert "disabled" in res_ui["error"].lower()
    assert "IsEnabled" in captured_scripts[0]
    assert "UI control is not clickable or offscreen" in captured_scripts[0]


def test_plan_approve_2fa_aliases_cloud_first_tokens_malformed_json_and_manifest(tmp_path: Path, monkeypatch) -> None:
    import json
    import threading
    from brain.consent_gate import ConsentGate
    from brain_router import PCBrainRouter, RouterContext
    import harness_tool_bridge as htb

    orig_http_json = htb._harness_http_json

    async def _run_plan_and_tokens() -> None:
        gate = ConsentGate(timeout_ms=2500)

        def _auto_emit(payload: dict) -> bool:
            cid = str(payload.get("challengeId") or "")

            def _approve():
                gate.submit_touch_response(cid, "APPROVED_RIGHT_TOUCH", source="virtual_esp32_ui", require_hmac=False)

            threading.Timer(0.02, _approve).start()
            return True

        gate.set_emitters(emit_challenge=_auto_emit)

        rctx = RouterContext(
            consent_gate=gate,
            loop=asyncio.get_running_loop(),
            harness_http_url="http://127.0.0.1:9",
            esp32_rpc=lambda m, p: asyncio.sleep(0, result=True),  # type: ignore[arg-type]
        )

        # Harness up with robotConnected=False, but pc_bridge ESP32 RPC active -> esp32Connected MUST be True
        monkeypatch.setattr(
            htb,
            "_harness_http_json",
            lambda url, path, **kw: (True, {"robotConnected": False, "tools": []}),
        )
        manifest = htb.build_capability_manifest(rctx)
        assert manifest["esp32RpcBound"] is True
        assert manifest["esp32Connected"] is True
        monkeypatch.setattr(htb, "_harness_http_json", orig_http_json)

        # Verify plan_approve_2fa alias expansion covers write_file, execute_shell_workflow, terminal
        approve_res = htb.execute_unified_tool(
            "plan_approve_2fa",
            {
                "title": "Build and run tool",
                "allowedTools": ["file_write", "script_create", "script_run", "run_powershell"],
            },
            htb.ToolBridgeContext(
                consent_gate=gate,
                harness_http_url="http://127.0.0.1:9",
                allow_native_fallback=False,
            ),
        )
        assert approve_res["ok"] is True
        pid = approve_res["planId"]
        assert pid
        assert gate.authorize_sync("write_file", {"path": str(tmp_path / "a.txt")}, plan_scope_id=pid).approved is True
        assert gate.authorize_sync("execute_shell_workflow", {"name": "s"}, plan_scope_id=pid).approved is True
        assert gate.authorize_sync("terminal", {"command": "echo hi"}, plan_scope_id=pid).approved is True

        # Cloud-first endpoint resolution skips Ollama probe when GEMINI_API_KEY is set without NVIDIA_API_KEY
        monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
        monkeypatch.setenv("GEMINI_API_KEY", "fake-gem-key")
        monkeypatch.delenv("LLM_PROVIDER", raising=False)
        monkeypatch.delenv("ENABLE_LOCAL_OLLAMA", raising=False)
        monkeypatch.setattr(
            "urllib.request.urlopen",
            lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Ollama probe should be skipped when cloud key exists")),
        )
        router = PCBrainRouter(rctx)
        eps = router._resolve_llm_endpoints()
        assert eps and eps[0]["provider"] == "gemini"

        # Agent max_tokens >= 4096, malformed JSON retries cleanly via tool error, pre-approved planId preserved
        observed_max_tokens: list[int] = []
        turn = {"i": 0}
        out_file = tmp_path / "cloud_out.txt"

        def _fake_completion(ep, msgs, **kwargs):
            observed_max_tokens.append(int(kwargs.get("max_tokens", 0)))
            turn["i"] += 1
            if turn["i"] == 1:
                return {
                    "choices": [
                        {
                            "finish_reason": "length",
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_approve",
                                        "type": "function",
                                        "function": {
                                            "name": "plan_approve_2fa",
                                            "arguments": json.dumps({"title": "Pre-plan approval", "allowedTools": ["file_write"]}),
                                        },
                                    },
                                    {
                                        "id": "tc_bad_json",
                                        "type": "function",
                                        "function": {
                                            "name": "file_write",
                                            "arguments": '{"path": "broken',  # truncated JSON!
                                        },
                                    },
                                ],
                            },
                        }
                    ]
                }
            if turn["i"] == 2:
                # Must see explicit malformed/truncated JSON tool error message
                assert any(
                    m.get("role") == "tool" and "malformed or truncated" in str(m.get("content")).lower()
                    for m in msgs
                )
                return {
                    "choices": [
                        {
                            "message": {
                                "content": None,
                                "tool_calls": [
                                    {
                                        "id": "tc_plan",
                                        "type": "function",
                                        "function": {
                                            "name": "task_plan",
                                            "arguments": json.dumps(
                                                {
                                                    "action": "declare",
                                                    "goal": "Write file",
                                                    "predictedOutcome": "File written",
                                                    "verificationCheck": "file exists",
                                                    "subgoals": [{"id": "s1", "title": "Write"}],
                                                }
                                            ),
                                        },
                                    },
                                    {
                                        "id": "tc_ok_write",
                                        "type": "function",
                                        "function": {
                                            "name": "file_write",
                                            "arguments": json.dumps({"path": str(out_file), "content": "CLOUD_OK"}),
                                        },
                                    },
                                    {
                                        "id": "tc_done",
                                        "type": "function",
                                        "function": {
                                            "name": "task_plan",
                                            "arguments": json.dumps(
                                                {"action": "update", "subgoalId": "s1", "status": "done", "evidence": "saved"}
                                            ),
                                        },
                                    },
                                ],
                            }
                        }
                    ]
                }
            return {"choices": [{"message": {"content": "Verified complete and saved cloud output."}}]}

        router._post_chat_completion = _fake_completion  # type: ignore[method-assign]
        reply = await router.route(f"write CLOUD_OK to {out_file}")
        assert min(observed_max_tokens) >= 4096
        assert out_file.read_text(encoding="utf-8") == "CLOUD_OK"
        assert "verified complete" in reply.lower()

        # Truthfulness guard rejects "no errors" / "zero failures" false-negative bypass
        guarded = router._apply_truthfulness_guard(
            "run deployment script",
            "All done! Everything succeeded with zero errors!",
            [{"tool": "script_run", "ok": False, "verified": False, "blocked": False, "error": "exitCode=1"}],
            None,
        )
        assert "warning:" in guarded.lower()
        assert "zero errors" not in guarded.lower()

        # Verify script_job_status(waitSeconds=2) polls until background job completes
        poll_count = {"n": 0}

        def _fake_job_poll(url, path, **kw):
            poll_count["n"] += 1
            if poll_count["n"] == 1:
                return True, {"job": {"jobId": "job_1", "status": "running", "exitCode": None}}
            return True, {"job": {"jobId": "job_1", "status": "completed", "exitCode": 0, "stdout": "OK"}}

        monkeypatch.setattr(htb, "_harness_http_json", _fake_job_poll)
        job_res = htb.execute_unified_tool(
            "script_job_status",
            {"jobId": "job_1", "waitSeconds": 2},
            htb.ToolBridgeContext(harness_http_url="http://127.0.0.1:9", allow_native_fallback=False),
        )
        assert job_res["job"]["status"] == "completed"
        assert poll_count["n"] >= 2

    asyncio.run(_run_plan_and_tokens())


def test_nvidia_default_endpoint_and_provider_isolation(tmp_path, monkeypatch) -> None:
    from brain.provider_manager import DEFAULT_NVIDIA_API_KEY, ProviderManager
    from brain_router import DEFAULT_NVIDIA_CHAT_URL, PCBrainRouter
    from harness_tool_bridge import ToolBridgeContext

    for var in ("NVIDIA_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "LLM_PROVIDER", "ENABLE_LOCAL_OLLAMA"):
        monkeypatch.delenv(var, raising=False)

    router = PCBrainRouter(ToolBridgeContext(harness_http_url="http://127.0.0.1:9"))
    eps = router._resolve_llm_endpoints()
    # No credential is bundled in the product. An unconfigured machine must not
    # manufacture an unauthenticated cloud endpoint.
    assert not any(endpoint["provider"] == "nvidia" for endpoint in eps)

    # Verify Agentic Mode ProviderManager defaults to NVIDIA with editable API key
    env_file = tmp_path / ".env"
    pm = ProviderManager(env_file)
    cfg = pm.read_current_config()
    assert cfg["provider"] == "nvidia"
    assert cfg["api_key"] == DEFAULT_NVIDIA_API_KEY == ""
    assert "integrate.api.nvidia.com" in cfg["base_url"]

    updated = pm.apply_settings_update({"provider": "nvidia", "api_key": "nvapi-user-custom"})
    assert updated["api_key"] == "nvapi-user-custom"


def test_static_6s_command_window() -> None:
    from udp_voice_engine import UdpVoiceEngine

    async def _noop() -> None:
        return None

    async def _noop_cmd(_: str) -> None:
        return None

    loop = asyncio.new_event_loop()
    try:
        eng = UdpVoiceEngine(
            stt=object(),
            on_wake_only=_noop,
            on_command=_noop_cmd,
            on_barge_in=_noop,
            loop=loop,
        )
        eng.enter_command_mode(static_window_sec=6.0)
        assert eng.command_listening is True
        assert eng.command_static_mode is True
        eng.exit_command_mode()
        assert eng.command_listening is False
        assert eng.command_static_mode is False
    finally:
        loop.close()


def test_navigate_telemetry_page_and_rpc_res_correlation() -> None:
    import asyncio
    from brain.pb_protocol import FrameType, decode_frame, decode_msgpack
    from brain_router import PCBrainRouter
    from harness_tool_bridge import ToolBridgeContext
    from pc_bridge import PCVoiceIslandBridge

    calls: list[tuple[str, dict]] = []

    async def _fake_rpc(method: str, params: dict) -> bool:
        calls.append((method, params))
        return True

    async def _run() -> None:
        ctx = ToolBridgeContext(esp32_rpc=_fake_rpc, harness_http_url="http://127.0.0.1:9")
        router = PCBrainRouter(ctx)
        reply = await router.route("show telemetry")
        assert "telemetry" in reply.lower()
        assert ("navigate_widget", {"pageId": "pc_telemetry"}) in calls

        # Verify PCVoiceIslandBridge correlates HARNESS_RPC_RES by callId when recv loop is active
        bridge = PCVoiceIslandBridge(load_models=False)

        class _FakeCorrWs:
            def __init__(self) -> None:
                self.sent: list[bytes] = []

            async def send(self, data: bytes) -> None:
                self.sent.append(data)
                frame = decode_frame(data)
                if frame.header.frame_type == FrameType.HARNESS_RPC_REQ:
                    req = decode_msgpack(frame.payload)
                    fut = bridge._pending_rpc_futures.get(req["callId"])
                    if fut is not None and not fut.done():
                        fut.set_result(True)

        fake_ws = _FakeCorrWs()
        bridge._esp32_ws_client = fake_ws
        bridge._ws_recv_active = True
        ok = await bridge.send_esp32_rpc("set_expression", {"emotion": "HAPPY"})
        assert ok is True
        assert len(fake_ws.sent) == 1
        assert len(bridge._pending_rpc_futures) == 0

    asyncio.run(_run())



def test_lan_http_stt_server_wav_json_pcm_and_validation(monkeypatch) -> None:
    import base64
    import http.client
    import io
    import json
    import wave
    from pc_bridge import PCVoiceIslandBridge

    # Default port is 8447 and respects PC_STT_HTTP_PORT when not explicitly overridden
    default_bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)
    assert default_bridge.stt_http_port == 8447
    monkeypatch.setenv("PC_STT_HTTP_PORT", "9447")
    env_bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)
    assert env_bridge.stt_http_port == 9447

    def _make_wav_bytes(samples_i16: np.ndarray, *, sample_rate: int = 16000, channels: int = 1) -> bytes:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(channels)
            wf.setsampwidth(2)
            wf.setframerate(sample_rate)
            wf.writeframes(samples_i16.astype("<i2").tobytes())
        return buf.getvalue()

    class _StubHttpSTT:
        def __init__(self) -> None:
            self.next_transcript = "Hey Max play F1"
            self.received_audios: list[np.ndarray] = []

        def transcribe_audio(self, audio_f32: np.ndarray) -> str:
            self.received_audios.append(audio_f32)
            return self.next_transcript

    def _http_call(
        port: int,
        method: str,
        target: str,
        body: bytes = b"",
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        try:
            conn.request(method, target, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            resp_hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_hdrs, raw
        finally:
            conn.close()

    async def _run() -> None:
        bridge = PCVoiceIslandBridge(
            load_models=False,
            launch_island=False,
            stt_http_port=0,
            stt_http_host="127.0.0.1",
        )
        stub = _StubHttpSTT()
        bridge.stt = stub  # type: ignore[assignment]

        await bridge._start_stt_http_server(host="127.0.0.1")
        try:
            port = bridge.bound_stt_http_port
            assert port > 0

            # 1. GET /health (without Origin: no wildcard CORS; with allowed Origin: reflected)
            status, hdrs, raw = await asyncio.to_thread(_http_call, port, "GET", "/health")
            assert status == 200
            assert "access-control-allow-origin" not in hdrs
            assert hdrs.get("vary") == "Origin"
            health = json.loads(raw.decode("utf-8"))
            assert health["ok"] is True
            assert health["whisperLoaded"] is True
            assert health["whisperModel"] == bridge.whisper_model
            assert "esp32Ip" in health and "esp32Connected" in health and "pcLanIp" in health

            # 2. OPTIONS * CORS preflight with allowed localhost Origin
            status, hdrs, raw = await asyncio.to_thread(
                _http_call, port, "OPTIONS", "*", b"", {"Origin": "http://localhost:5173"}
            )
            assert status == 204
            assert hdrs.get("access-control-allow-origin") == "http://localhost:5173"
            assert hdrs.get("vary") == "Origin"
            assert "POST" in hdrs.get("access-control-allow-methods", "")
            assert "Content-Type" in hdrs.get("access-control-allow-headers", "")
            assert "Authorization" in hdrs.get("access-control-allow-headers", "")
            assert "X-Lobo-Token" in hdrs.get("access-control-allow-headers", "")
            assert raw == b""

            # 3. POST /stt with 16kHz mono WAV payload -> "Hey Max play F1"
            mono_pcm = (np.sin(np.linspace(0, 20 * np.pi, 3200)) * 8000).astype("<i2")
            wav_16k = _make_wav_bytes(mono_pcm, sample_rate=16000, channels=1)
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_16k,
                {"Content-Type": "audio/wav"},
            )
            assert status == 200
            res_wav = json.loads(raw.decode("utf-8"))
            assert res_wav["ok"] is True
            assert res_wav["transcript"] == "Hey Max play F1"
            assert res_wav["wakeMatched"] is True
            assert res_wav["wakeOnly"] is False
            assert res_wav["isStop"] is False
            assert res_wav["commandText"] == "play f1"
            assert isinstance(res_wav["latencyMs"], (int, float))
            assert len(stub.received_audios[-1]) == 3200

            # 4. POST /stt with 48kHz stereo WAV -> automatically downmixed & resampled to 16kHz mono
            stereo_48k = np.zeros(48000, dtype="<i2")  # 0.5s stereo at 48kHz (24000 frames * 2 ch)
            wav_48k_stereo = _make_wav_bytes(stereo_48k, sample_rate=48000, channels=2)
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_48k_stereo,
                {"Content-Type": "application/octet-stream"},
            )
            assert status == 200
            assert len(stub.received_audios[-1]) == 8000

            # 5. POST /stt with JSON wavBase64
            json_body = json.dumps(
                {
                    "wavBase64": base64.b64encode(wav_16k).decode("ascii"),
                    "conversationActive": False,
                }
            ).encode("utf-8")
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                json_body,
                {"Content-Type": "application/json"},
            )
            assert status == 200
            res_json = json.loads(raw.decode("utf-8"))
            assert res_json["ok"] is True
            assert res_json["wakeMatched"] is True
            assert res_json["commandText"] == "play f1"

            # 6. POST /stt?convActive=1 with raw audio/pcm -> follow-up without wake word
            stub.next_transcript = "check the weather"
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt?convActive=1",
                mono_pcm.tobytes(),
                {"Content-Type": "audio/pcm"},
            )
            assert status == 200
            res_pcm = json.loads(raw.decode("utf-8"))
            assert res_pcm["wakeMatched"] is True
            assert res_pcm["commandText"] == "check the weather"

            # 6b. POST /stt with JSON pcmBase64 and stop phrase / wake-only detection
            stub.next_transcript = "stop speaking"
            pcm_json = json.dumps({"pcmBase64": base64.b64encode(mono_pcm.tobytes()).decode("ascii")}).encode("utf-8")
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                pcm_json,
                {"Content-Type": "application/json"},
            )
            assert status == 200
            res_stop = json.loads(raw.decode("utf-8"))
            assert res_stop["wakeMatched"] is True
            assert res_stop["isStop"] is True

            stub.next_transcript = "Hey Max"
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                pcm_json,
                {"Content-Type": "application/json"},
            )
            assert status == 200
            res_wake = json.loads(raw.decode("utf-8"))
            assert res_wake["wakeMatched"] is True
            assert res_wake["wakeOnly"] is True
            assert res_wake["commandText"] == ""

            # 7. Clean 400 on empty body, invalid JSON, corrupted WAV, and oversized (>2 MB) payload
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                b"",
                {"Content-Type": "audio/wav"},
            )
            assert status == 400
            assert json.loads(raw.decode("utf-8"))["ok"] is False

            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                b"{not-json",
                {"Content-Type": "application/json"},
            )
            assert status == 400
            assert json.loads(raw.decode("utf-8"))["ok"] is False

            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                b"RIFF\x00\x00\x00\x00BAD!",
                {"Content-Type": "audio/wav"},
            )
            assert status == 400
            assert json.loads(raw.decode("utf-8"))["ok"] is False

            oversized = b"\x00" * (2 * 1024 * 1024 + 2)
            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                oversized,
                {"Content-Type": "audio/pcm"},
            )
            assert status == 400
            assert json.loads(raw.decode("utf-8"))["ok"] is False

            # 8. 503 Service Unavailable when stt is None (and /health reflects whisperLoaded=False)
            bridge.stt = None
            status, _, raw = await asyncio.to_thread(_http_call, port, "GET", "/health")
            assert status == 200
            assert json.loads(raw.decode("utf-8"))["whisperLoaded"] is False

            status, _, raw = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_16k,
                {"Content-Type": "audio/wav"},
            )
            assert status == 503
            assert json.loads(raw.decode("utf-8"))["ok"] is False
        finally:
            await bridge._stop_stt_http_server()

    asyncio.run(_run())


def test_ws_e_security_ed25519_handshake_intent_classification_and_retry_strategy(tmp_path: Path, monkeypatch) -> None:
    from types import SimpleNamespace
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from brain.consent_gate import ConsentGate, RiskTier, classify_tool_call
    from brain.hermes_agent import classify_prompt_route
    import brain_router
    import harness_tool_bridge as htb
    from pc_bridge import PCVoiceIslandBridge

    # 1. PCVoiceIslandBridge generates real Ed25519 keypair and signs ESP32 challenge nonce
    id_file = tmp_path / "pc-bridge-identity.json"
    monkeypatch.setenv("PETBOT_PC_BRIDGE_IDENTITY_PATH", str(id_file))
    bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)
    hello = bridge._build_hello_handshake_payload(
        peer_device_id="esp32-s3-robot-1",
        auth_challenge_nonce="deadbeef" * 8,
    )
    assert hello["ed25519PublicKeyHex"] != "0" * 64
    assert len(hello["ed25519PublicKeyHex"]) == 64
    assert len(hello["authSignatureHex"]) == 128
    pub = Ed25519PublicKey.from_public_bytes(bytes.fromhex(hello["ed25519PublicKeyHex"]))
    msg = f"esp32-s3-robot-1|{'deadbeef' * 8}|{hello['deviceId']}|{hello['ed25519PublicKeyHex']}".encode("utf-8")
    pub.verify(bytes.fromhex(hello["authSignatureHex"]), msg)  # raises InvalidSignature if invalid

    # 2. hermes_agent intent classification routes real action prompts to agent (never chat)
    for action_prompt in (
        "tell my boss I am running 10 minutes late",
        "close Chrome",
        "rename quarterly_report.pdf to q4_final.pdf",
        "check screenshot",
    ):
        assert classify_prompt_route(action_prompt) == "agent", f"Expected agent route for {action_prompt!r}"
    assert classify_prompt_route("what is photosynthesis") == "chat"
    assert classify_prompt_route("tell me a joke") == "chat"

    # 3. script_create does NOT trigger false-positive sensitive path block on code body mentioning .env
    approved_gate = SimpleNamespace(
        authorize_sync=lambda tool_name, args, **kw: SimpleNamespace(
            approved=True, decision="APPROVED", tier=RiskTier.TIER_3_2FA_REQUIRED, challenge_id="c1", reason=""
        )
    )
    scripts_dir = tmp_path / "scripts"
    scripts_dir.mkdir()
    ctx = htb.ToolBridgeContext(
        consent_gate=approved_gate,  # type: ignore[arg-type]
        harness_http_url="http://127.0.0.1:9",
        scripts_dir=str(scripts_dir),
    )
    res_sc = htb.execute_unified_tool(
        "script_create",
        {
            "name": "env_reader_demo",
            "language": "python",
            "code": "# safely checks .env path\nprint('ok')\n",
        },
        ctx,
    )
    assert res_sc["ok"] is True
    assert res_sc["verified"] is True

    # Real ConsentGate still blocks write_file targeting .env path directly, while allowing code mentioning .env
    real_gate = ConsentGate()
    assert real_gate.authorize_sync("write_file", {"path": "C:/proj/.env", "content": "x"}).decision == "BLOCKED_SENSITIVE_PATH"

    # 4. ConsentGate Windows-aware shlex + tighter plan scope + hardware HMAC fail-closed without shared_secret
    tier_dir, _ = classify_tool_call("terminal", {"command": r'dir "C:\Users\alice\Downloads"'})
    assert tier_dir == RiskTier.TIER_1_SAFE
    tier_ps, _ = classify_tool_call("terminal", {"command": "powershell.exe -Command Stop-Process -Name foo"})
    assert tier_ps == RiskTier.TIER_3_2FA_REQUIRED

    ch = real_gate.create_challenge_sync("Delete file")
    accepted, reason = real_gate.submit_touch_response(
        ch["challengeId"], "APPROVED_RIGHT_TOUCH", signature_hex="", source="esp32_pb"
    )
    assert accepted is False
    assert "missing" in reason.lower()

    # 5. brain_router caches Ollama probe (never blocks per call) and retries open <app> with URL fallback on failure
    probe_calls = {"n": 0}

    def _counting_urlopen(*_a, **_kw):
        probe_calls["n"] += 1
        raise OSError("connection refused")

    for var in ("NVIDIA_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "OLLAMA_MODEL"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("ENABLE_LOCAL_OLLAMA", "1")
    monkeypatch.setattr("urllib.request.urlopen", _counting_urlopen)

    router = brain_router.PCBrainRouter(
        brain_router.RouterContext(consent_gate=approved_gate, harness_http_url="http://127.0.0.1:9")  # type: ignore[arg-type]
    )
    router._resolve_llm_endpoints()
    router._resolve_llm_endpoints()
    assert probe_calls["n"] == 1

    # Post-condition verify + retry with different strategy: desktop_app launch fails -> pivots to chrome_control open_url
    calls_made: list[tuple[str, dict]] = []

    def _mock_unified(name: str, args: dict | None, _ctx):
        calls_made.append((name, dict(args or {})))
        if name == "desktop_app":
            return {"ok": False, "verified": False, "error": "Spotify desktop app not installed"}
        if name == "chrome_control":
            return {"ok": True, "verified": True, "action": "open_url", "url": "https://open.spotify.com"}
        return {"ok": False}

    monkeypatch.setattr(brain_router, "execute_unified_tool", _mock_unified)
    reply = asyncio.run(router.route("open spotify"))
    assert "spotify" in reply.lower()
    assert [c[0] for c in calls_made] == ["desktop_app", "chrome_control"]


def test_stt_http_cors_lan_guard_and_bearer_auth(monkeypatch) -> None:
    import http.client
    import io
    import json
    import wave
    from pc_bridge import PCVoiceIslandBridge, _is_allowed_lan_peer, _resolve_stt_cors_origin

    # 1. Origin validation helper checks
    for good_origin in (
        "capacitor://localhost",
        "ionic://localhost",
        "http://localhost:5173",
        "https://localhost:8443",
        "http://127.0.0.1:8100",
        "http://192.168.1.42:8100",
        "http://10.0.0.12:3000",
        "https://172.16.8.4:8443",
    ):
        assert _resolve_stt_cors_origin(good_origin) == good_origin

    for bad_origin in (
        None,
        "",
        "null",
        "https://evil.example",
        "http://evil.example:8447",
        "http://172.32.0.1:8080",
        "http://8.8.8.8",
        "http://localhost:5173/path",
    ):
        assert _resolve_stt_cors_origin(bad_origin) is None

    # 2. Peer IP helper checks
    for good_ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.16.0.5", "192.168.1.50", "fe80::1%eth0"):
        assert _is_allowed_lan_peer(good_ip) is True
    for bad_ip in ("", "8.8.8.8", "203.0.113.10", "172.32.0.1", "not-an-ip"):
        assert _is_allowed_lan_peer(bad_ip) is False

    def _make_wav() -> bytes:
        buf = io.BytesIO()
        samples = (np.sin(np.linspace(0, 10 * np.pi, 1600)) * 5000).astype("<i2")
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(samples.tobytes())
        return buf.getvalue()

    class _StubSTT:
        def transcribe_audio(self, _audio: np.ndarray) -> str:
            return "Hey Max what time is it"

    def _http_call(
        port: int,
        method: str,
        target: str,
        body: bytes = b"",
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
        try:
            conn.request(method, target, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            resp_hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_hdrs, raw
        finally:
            conn.close()

    async def _run() -> None:
        bridge = PCVoiceIslandBridge(
            load_models=False,
            launch_island=False,
            stt_http_port=0,
            stt_http_host="127.0.0.1",
        )
        bridge.stt = _StubSTT()  # type: ignore[assignment]
        await bridge._start_stt_http_server(host="127.0.0.1")
        try:
            port = bridge.bound_stt_http_port
            wav_bytes = _make_wav()

            # Allowed origins reflect exact origin
            for origin in ("capacitor://localhost", "http://localhost:5173", "http://192.168.1.42:8100"):
                st, hdrs, _ = await asyncio.to_thread(
                    _http_call, port, "OPTIONS", "/stt", b"", {"Origin": origin}
                )
                assert st == 204
                assert hdrs.get("access-control-allow-origin") == origin
                assert hdrs.get("vary") == "Origin"

            # Disallowed external origin is rejected with 403 and NO Access-Control-Allow-Origin
            for method in ("OPTIONS", "GET", "POST"):
                target = "/health" if method == "GET" else "/stt"
                body = wav_bytes if method == "POST" else b""
                hdrs_in = {"Origin": "https://evil.example"}
                if method == "POST":
                    hdrs_in["Content-Type"] = "audio/wav"
                st, hdrs, raw = await asyncio.to_thread(_http_call, port, method, target, body, hdrs_in)
                assert st == 403
                assert "access-control-allow-origin" not in hdrs
                assert json.loads(raw.decode("utf-8"))["ok"] is False

            # Optional PC_STT_AUTH_TOKEN enforced on POST /stt while GET /health remains reachable
            monkeypatch.setenv("PC_STT_AUTH_TOKEN", "secret-lan-token-42")
            st_h, _, _ = await asyncio.to_thread(_http_call, port, "GET", "/health")
            assert st_h == 200

            st_noauth, _, raw_noauth = await asyncio.to_thread(
                _http_call, port, "POST", "/stt", wav_bytes, {"Content-Type": "audio/wav"}
            )
            assert st_noauth == 401
            assert json.loads(raw_noauth.decode("utf-8"))["ok"] is False

            st_bad, _, _ = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_bytes,
                {"Content-Type": "audio/wav", "Authorization": "Bearer wrong-token"},
            )
            assert st_bad == 401

            st_bearer, _, raw_bearer = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_bytes,
                {"Content-Type": "audio/wav", "Authorization": "Bearer secret-lan-token-42"},
            )
            assert st_bearer == 200
            assert json.loads(raw_bearer.decode("utf-8"))["ok"] is True

            st_xlobo, _, raw_xlobo = await asyncio.to_thread(
                _http_call,
                port,
                "POST",
                "/stt",
                wav_bytes,
                {"Content-Type": "audio/wav", "X-Lobo-Token": "secret-lan-token-42"},
            )
            assert st_xlobo == 200
            assert json.loads(raw_xlobo.decode("utf-8"))["ok"] is True

            # Direct handler peer-IP rejection test with simulated public peer IP (203.0.113.10)
            reader = asyncio.StreamReader()
            reader.feed_data(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            reader.feed_eof()

            written = bytearray()

            class _FakePublicWriter:
                def get_extra_info(self, key: str, default=None):
                    if key == "peername":
                        return ("203.0.113.10", 54321)
                    return default

                def write(self, data: bytes) -> None:
                    written.extend(data)

                async def drain(self) -> None:
                    return None

                def can_write_eof(self) -> bool:
                    return False

                def close(self) -> None:
                    return None

                async def wait_closed(self) -> None:
                    return None

            await bridge._handle_stt_http_client(reader, _FakePublicWriter())  # type: ignore[arg-type]
            resp_text = written.decode("utf-8", errors="replace")
            assert resp_text.startswith("HTTP/1.1 403 Forbidden")
            assert "Access-Control-Allow-Origin" not in resp_text
        finally:
            await bridge._stop_stt_http_server()

    asyncio.run(_run())


def test_desktop_followup_context_memory_and_honest_tool_failures(monkeypatch) -> None:
    import time
    import brain_router

    for var in ("NVIDIA_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "OLLAMA_MODEL"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.delenv("ENABLE_LOCAL_OLLAMA", raising=False)

    tool_calls: list[tuple[str, dict]] = []
    next_overrides: dict[tuple[str, str], dict] = {}

    def _mock_tool(name: str, args: dict | None, _ctx):
        a = dict(args or {})
        tool_calls.append((name, a))
        key = (name, str(a.get("action") or ""))
        if key in next_overrides:
            return next_overrides.pop(key)
        if name == "desktop_app":
            return {"ok": True, "verified": True, "app": a.get("app_name", "notepad")}
        if name == "os_media_control":
            return {"ok": True, "verified": True}
        return {"ok": True}

    monkeypatch.setattr(brain_router, "execute_unified_tool", _mock_tool)
    router = brain_router.PCBrainRouter(brain_router.RouterContext(harness_http_url="http://127.0.0.1:9"))

    # 1. Without context, "close it" and "open it again" ask cleanly without hallucinating or invoking tools
    no_ctx_close = asyncio.run(router.route("close it"))
    assert "which app" in no_ctx_close.lower()
    no_ctx_open = asyncio.run(router.route("open it again"))
    assert "which app" in no_ctx_open.lower()
    assert tool_calls == []

    # 2. Multi-turn follow-up: open notepad -> close it -> open it again
    r1 = asyncio.run(router.route("open notepad"))
    assert "notepad" in r1.lower()
    r2 = asyncio.run(router.route("close it"))
    assert "closed notepad" in r2.lower()
    r3 = asyncio.run(router.route("open it again"))
    assert "opened notepad" in r3.lower()
    assert tool_calls == [
        ("desktop_app", {"action": "launch", "app_name": "notepad"}),
        ("desktop_app", {"action": "close", "app_name": "notepad"}),
        ("desktop_app", {"action": "launch", "app_name": "notepad"}),
    ]

    # 3. Context expires after 10 minutes (600s)
    for item in router._recent_turns:
        item["ts"] = time.monotonic() - 700.0
    expired_close = asyncio.run(router.route("close it"))
    assert "which app" in expired_close.lower()

    # 4. Honest failure when tool returns ok: False (must never emit cheerful completion)
    next_overrides[("desktop_app", "launch")] = {
        "ok": False,
        "verified": False,
        "error": "Notepad process failed to launch",
    }
    fail_reply = asyncio.run(router.route("open notepad"))
    assert "failed to launch" in fail_reply.lower()
    assert "opened notepad" not in fail_reply.lower()

    # Also catch { ok: True, success: False } dishonesty
    next_overrides[("os_media_control", "play_pause")] = {
        "ok": True,
        "success": False,
        "error": "No active audio session",
    }
    media_fail = asyncio.run(router.route("pause it"))
    assert "no active audio session" in media_fail.lower()
    assert "paused" not in media_fail.lower()


def test_multinic_broadcast_targets_and_discover(monkeypatch) -> None:
    import types
    import psutil
    import udp_voice_engine as uve

    fake_addrs = {
        "Wi-Fi": [types.SimpleNamespace(family=uve.socket.AF_INET, address="192.168.55.105", netmask="255.255.255.0")],
        "WSL": [types.SimpleNamespace(family=uve.socket.AF_INET, address="172.20.10.2", netmask="255.255.255.240")],
        "Loopback": [types.SimpleNamespace(family=uve.socket.AF_INET, address="127.0.0.1", netmask="255.0.0.0")],
        "LinkLocal": [types.SimpleNamespace(family=uve.socket.AF_INET, address="169.254.12.3", netmask="255.255.0.0")],
    }
    monkeypatch.setattr(psutil, "net_if_addrs", lambda: fake_addrs)

    targets = uve.get_ipv4_broadcast_targets()
    assert "192.168.55.255" in targets
    assert "172.20.10.15" in targets
    assert "255.255.255.255" in targets
    assert all(not t.startswith("127.") and not t.startswith("169.254.") for t in targets)

    sent_packets: list[tuple[bytes, tuple[str, int]]] = []

    class _FakeSock:
        def setsockopt(self, *_args):
            pass

        def settimeout(self, *_args):
            pass

        def sendto(self, data: bytes, addr: tuple[str, int]) -> int:
            sent_packets.append((data, addr))
            return len(data)

        def recvfrom(self, _n: int):
            return (json.dumps({"device": "lobo-s3"}).encode("utf-8"), ("192.168.55.140", 8444))

        def close(self) -> None:
            pass

    import json

    monkeypatch.setattr(uve.socket, "socket", lambda *_args: _FakeSock())
    info = uve.discover_esp32_on_lan(timeout_sec=0.5)
    assert info is not None
    assert info["ip"] == "192.168.55.140"
    assert ("192.168.55.255", 8444) in [dst for _, dst in sent_packets]
    assert ("172.20.10.15", 8444) in [dst for _, dst in sent_packets]


def test_desktop_mic_engine_wake_and_bridge_host_mic_priority() -> None:
    import pc_bridge
    from udp_voice_engine import DesktopMicVoiceEngine, UdpVoiceEngine, VAD_WINDOW_SAMPLES

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        wakes: list[int] = []
        cmds: list[str] = []
        barges: list[int] = []
        transcripts: list[str] = ["Hey Max", "open notepad"]

        class _FakeStt:
            def speech_probability(self, win: np.ndarray) -> float:
                return 0.85 if float(np.max(np.abs(win))) > 0.1 else 0.02

            def transcribe_audio(self, _audio: np.ndarray) -> str:
                return transcripts.pop(0) if transcripts else ""

        async def _on_wake() -> None:
            wakes.append(1)

        async def _on_cmd(text: str) -> None:
            cmds.append(text)

        async def _on_barge() -> None:
            barges.append(1)

        engine = DesktopMicVoiceEngine(
            stt=_FakeStt(),
            on_wake_only=_on_wake,
            on_command=_on_cmd,
            on_barge_in=_on_barge,
            loop=loop,
        )

        speech = np.full(VAD_WINDOW_SAMPLES, 0.4, dtype=np.float32)
        silence = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)

        # 1. Say "Hey Max" and pause >450ms -> wake_only triggers
        for i in range(10):
            engine.process_audio_window(speech, now=1.0 + i * 0.032, speaker_playing=False)
        for i in range(16):
            engine.process_audio_window(silence, now=1.4 + i * 0.04, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert len(wakes) == 1
        assert cmds == []

        # 2. Enter 6s static command mode, speak, then pause >=1.35s for snappy early EOS
        engine.enter_command_mode(static_window_sec=6.0)
        t0 = engine.command_wait_until - 6.0
        engine.process_audio_window(silence, now=t0 + 0.01, speaker_playing=False)
        for i in range(8):
            engine.process_audio_window(speech, now=t0 + 0.05 + i * 0.032, speaker_playing=False)
        engine.process_audio_window(silence, now=t0 + 2.0, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert cmds == ["open notepad"]
        assert engine.command_listening is False
        assert barges == []

        # 3. PCVoiceIslandBridge defaults to mic_source == "desktop" and sends useHostMic: True
        bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
        assert bridge.mic_source == "desktop"
        sent_rpcs: list[tuple[str, dict]] = []

        async def _fake_rpc(method: str, params: dict) -> bool:
            sent_rpcs.append((method, params))
            return True

        bridge.send_esp32_rpc = _fake_rpc  # type: ignore[method-assign]
        bridge.desktop_mic_engine = engine
        bridge.udp_engine = UdpVoiceEngine(
            stt=_FakeStt(),
            on_wake_only=_on_wake,
            on_command=_on_cmd,
            on_barge_in=_on_barge,
            loop=loop,
        )
        await bridge._on_wake_only()
        assert bridge.desktop_mic_engine.command_listening is True
        assert bridge.udp_engine.command_listening is False
        assert sent_rpcs[-1] == (
            "voice.listen_start",
            {"silenceGapMs": 6000, "navigate": True, "useHostMic": True},
        )
        bridge.udp_engine._ctrl_sock.close()

    asyncio.run(_run())


def test_hermes_desktop_harness_win32_cua_and_touch_2fa_and_http_execute(tmp_path: Path, monkeypatch) -> None:
    import base64
    import http.client
    import io
    import json
    from types import SimpleNamespace
    from PIL import Image
    from brain.consent_gate import RiskTier
    from brain_router import PCBrainRouter, RouterContext
    from hermes_desktop_harness import (
        DESKTOP_ENABLED_TOOLSETS,
        HermesDesktopHarness,
        HermesTurnBridgeContext,
        ensure_lobo_hermes_tools_registered,
    )
    from pc_bridge import PCVoiceIslandBridge
    from tools.computer_use.backend import CaptureResult, UIElement
    from tools.computer_use.tool import check_computer_use_requirements, handle_computer_use
    from windows_cua_backend import install_win32_computer_use_provider

    # 1. Verify Win32ComputerUseProvider registers cleanly and produces valid SoM captures
    img = Image.new("RGB", (120, 80), color=(240, 240, 240))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    png_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    def _mock_cap(mode, app, pid, window_id):
        return CaptureResult(
            mode=mode,
            width=120,
            height=80,
            png_b64=png_b64,
            elements=[UIElement(index=1, role="Button", label="Run Tests", bounds=(10, 10, 60, 24), app="Code.exe")],
            app="Code.exe",
            window_title="lobo - VS Code",
        )

    assert install_win32_computer_use_provider(force=True, mock_capture_fn=_mock_cap) is True
    assert check_computer_use_requirements() is True
    ensure_lobo_hermes_tools_registered()
    cap_res = handle_computer_use({"action": "capture", "mode": "som"}, session_id="test_mock_cua_session")
    cap_text = json.dumps(cap_res) if isinstance(cap_res, dict) else str(cap_res)
    assert "Run Tests" in cap_text

    # 2. Cloned Hermes AIAgent builds with full un-nerfed toolsets (never disabled)
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-unit-test-dummy")
    probe_harness = HermesDesktopHarness()
    agent = probe_harness._create_agent(
        {
            "provider": "nvidia",
            "base_url": "https://integrate.api.nvidia.com/v1",
            "api_key": "nvapi-unit-test-dummy",
            "model": "nvidia/nemotron-3.5-lightning-30b-a3b",
        },
        lambda *_a, **_kw: "once",
        None,
    )
    for expected_tool in ("terminal", "read_file", "write_file", "patch", "search_files", "browser_exec", "execute_code"):
        assert expected_tool in agent.valid_tool_names, f"Expected {expected_tool} in Hermes desktop toolset"
    assert "computer_use" in DESKTOP_ENABLED_TOOLSETS and "lobo" in DESKTOP_ENABLED_TOOLSETS

    # 3. HermesDesktopHarness ConsentGate Touch 2FA hook + endpoint failover
    seen_tools: list[tuple[str, dict]] = []

    class _MockGate:
        def authorize_sync(self, tool_name: str, args: dict, **_kw):
            seen_tools.append((tool_name, args))
            approved = "rm -rf" not in str(args.get("command", ""))
            return SimpleNamespace(approved=approved, decision="APPROVED" if approved else "DENIED", tier=RiskTier.TIER_3_2FA_REQUIRED)

    attempts: list[str] = []

    def _fake_agent_factory(*, base_url: str, api_key: str, model: str, provider: str | None = None):
        attempts.append(model)
        if len(attempts) == 1:
            raise RuntimeError("Primary model 429 rate limited")

        class _FakeAgent:
            def run_conversation(self, user_message: str, conversation_history=None):
                from tools.terminal_tool import _get_approval_callback

                cb = _get_approval_callback()
                assert cb is not None
                assert cb("rm -rf C:/temp", "Destructive delete") == "deny"
                assert cb("pytest -q", "Run safe verification") == "once"
                return {
                    "completed": True,
                    "api_calls": 2,
                    "final_response": "Verified pytest passed cleanly without touching disk.",
                    "messages": [
                        {
                            "role": "assistant",
                            "tool_calls": [{"id": "c1", "function": {"name": "terminal"}}],
                        },
                        {"role": "tool", "tool_call_id": "c1", "content": '{"ok": true, "exit_code": 0}'},
                    ],
                }

        return _FakeAgent()

    harness = HermesDesktopHarness(
        context=HermesTurnBridgeContext(consent_gate=_MockGate()),
        agent_factory=_fake_agent_factory,
    )
    run_res = harness.run_task(
        "run verification",
        endpoints=[
            {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "bad-primary"},
            {"provider": "gemini", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai", "api_key": "k", "model": "good-backup"},
        ],
    )
    assert attempts == ["bad-primary", "good-backup"]
    assert run_res.ok is True
    assert run_res.executed_tools == [{"tool": "terminal", "ok": True, "snippet": '{"ok": true, "exit_code": 0}'}]
    assert seen_tools[0][0] == "terminal" and seen_tools[1][0] == "terminal"

    # 4. PCVoiceIslandBridge POST /hermes/execute + _speak_task preserves _ws_recv_active
    async def _run_http() -> None:
        bridge = PCVoiceIslandBridge(load_models=False, launch_island=False, stt_http_port=0, stt_http_host="127.0.0.1")
        bridge._ws_recv_active = True
        bridge.router.run_hermes_detailed_sync = lambda cmd, reset_history=False: {  # type: ignore[method-assign]
            "ok": True,
            "success": True,
            "verified": True,
            "final_response": f"Hermes verified: {cmd}",
            "spoken_reply": f"Hermes finished {cmd}.",
            "spokenConfirmation": f"Hermes finished {cmd}.",
            "executed_tools": [{"tool": "terminal", "ok": True, "snippet": "exit 0"}],
        }

        await bridge._start_stt_http_server(host="127.0.0.1")
        try:
            port = bridge.bound_stt_http_port

            def _post(path_str: str, payload: bytes):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                try:
                    conn.request("POST", path_str, body=payload, headers={"Content-Type": "application/json"})
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read().decode("utf-8"))
                finally:
                    conn.close()

            status, data = await asyncio.to_thread(_post, "/hermes/execute", json.dumps({"command": "check docker containers"}).encode())
            assert status == 200
            assert data["ok"] is True and data["verified"] is True
            assert "check docker containers" in data["spoken_reply"]

            # Also verify _speak_text cleanup preserves active WebSocket flag
            async def _noop_speak(*_a, **_kw):
                return None

            bridge._speak_text = _noop_speak  # type: ignore[method-assign]
            await bridge._on_command("what time is it")
            assert bridge._ws_recv_active is True
        finally:
            await bridge._stop_stt_http_server()

    asyncio.run(_run_http())


def test_hermes_vision_cron_clarify_mobile_and_aiconfig(monkeypatch) -> None:
    import http.client
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import json
    import threading
    from types import SimpleNamespace
    from agent.auxiliary_task_config import _get_auxiliary_task_config, session_auxiliary_scope
    from brain.consent_gate import RiskTier
    from hermes_desktop_harness import (
        _ACTIVE_TURN_CTX,
        HermesDesktopHarness,
        HermesTurnBridgeContext,
        _build_consent_approval_callback,
        _handle_lobo_mobile_delegate,
        ensure_lobo_hermes_tools_registered,
        resolve_hermes_endpoints,
    )
    from pc_bridge import PCVoiceIslandBridge
    from tools.clarify_tool import clarify_tool
    from tools.cronjob_tools import check_cronjob_requirements
    from tools.vision_tools import check_vision_requirements

    # 1. Vision auxiliary bridge + cronjob_manage availability with live NVIDIA/Gemini env
    for k in ("GROQ_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "NVIDIA_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-unit-test-vision")

    with session_auxiliary_scope({}):
        ensure_lobo_hermes_tools_registered()
        assert check_cronjob_requirements() is True
        assert check_vision_requirements() is True
        vis_cfg = _get_auxiliary_task_config("vision")
        assert vis_cfg.get("base_url") == "https://integrate.api.nvidia.com/v1"
        assert vis_cfg.get("api_key") == "nvapi-unit-test-vision"

    # Verify AIAgent sees core vision_analyze + clarify + tool_search AND deferred cronjob_manage/lobo/computer_use
    agent = HermesDesktopHarness()._create_agent(
        {
            "provider": "nvidia",
            "base_url": "https://integrate.api.nvidia.com/v1",
            "api_key": "nvapi-unit-test-vision",
            "model": "nvidia/nemotron-3.5-lightning-30b-a3b",
        },
        lambda *_a, **_kw: "once",
        None,
    )
    for expected in (
        "vision_analyze",
        "clarify",
        "tool_search",
        "tool_call",
        "lobo_esp32_control",
        "lobo_mobile_delegate",
        "lobo_desktop_media_and_os",
        "lobo_find_largest_files",
        "lobo_inspect_ui",
        "lobo_ui_act",
        "lobo_memory",
    ):
        assert expected in agent.valid_tool_names, f"Missing core Hermes tool {expected}"

    from model_tools import handle_function_call

    search_raw = handle_function_call(
        "tool_search",
        {"queries": ["cronjob schedule", "computer_use click"]},
        task_id=agent.session_id,
    )
    for deferred_expected in ("cronjob_manage", "computer_use"):
        assert deferred_expected in search_raw, f"Missing deferred Hermes tool {deferred_expected}: {search_raw}"

    # 2. resolve_hermes_endpoints honors live UI-synced ai_config keys
    eps = resolve_hermes_endpoints(
        ai_config={
            "nvidiaApiKey": "nvapi-unit-test-sync",
            "nvidiaModel": "nvidia/nemotron-3-ultra-550b-a55b",
            "geminiApiKey": "gem-unit-test-sync",
        }
    )
    assert eps[0]["api_key"] == "nvapi-unit-test-sync"
    assert eps[0]["model"] == "nvidia/nemotron-3-ultra-550b-a55b"
    assert any(ep["provider"] == "gemini" and ep["api_key"] == "gem-unit-test-sync" for ep in eps)

    # 3. Touch 2FA returns session-cached grant for computer_use GUI clicks, once for terminal
    class _ApprovalGate:
        def authorize_sync(self, tool_name: str, args: dict, **_kw):
            approved = "rm -rf" not in str(args.get("command", ""))
            return SimpleNamespace(
                approved=approved,
                decision="APPROVED" if approved else "DENIED",
                tier=RiskTier.TIER_3_2FA_REQUIRED,
            )

    cb = _build_consent_approval_callback(HermesTurnBridgeContext(consent_gate=_ApprovalGate()))
    assert cb("computer_use: click(x=100, y=200)", "Click play button") == "session"
    assert cb("echo safe", "Safe shell command") == "once"
    assert cb("rm -rf C:/important", "Destructive delete") == "deny"

    # 4. Bidirectional Desktop -> Mobile delegation calls real /api/mobile/rpc mobile_execute_goal
    rpc_requests: list[dict] = []

    class _MobileRpcStub(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            rpc_requests.append({"path": self.path, **payload})
            body = json.dumps(
                {
                    "ok": True,
                    "verified": True,
                    "completionState": "VERIFIED",
                    "result": {"ok": True, "verified": True, "spokenReply": "Opened YouTube on phone."},
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_a) -> None:
            return

    srv = HTTPServer(("127.0.0.1", 0), _MobileRpcStub)
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    try:
        turn_tok = _ACTIVE_TURN_CTX.set(
            HermesTurnBridgeContext(harness_http_url=f"http://127.0.0.1:{srv.server_port}")
        )
        try:
            del_raw = _handle_lobo_mobile_delegate(
                {"action": "mobile_goal", "goal": "open YouTube on my phone"}
            )
        finally:
            _ACTIVE_TURN_CTX.reset(turn_tok)
    finally:
        srv.shutdown()
        srv.server_close()

    del_res = json.loads(del_raw)
    assert del_res["ok"] is True
    assert rpc_requests and rpc_requests[0]["path"] == "/api/mobile/rpc"
    assert rpc_requests[0]["method"] == "mobile_execute_goal"
    assert rpc_requests[0]["params"]["goal"] == "open YouTube on my phone"
    assert rpc_requests[0]["timeoutMs"] >= 65000

    # 5. clarify_callback captures clarifying questions cleanly for spoken response
    def _clarify_agent_factory(*, base_url: str, api_key: str, model: str, provider=None, clarify_callback=None):
        class _ClarifyAgent:
            def run_conversation(self, user_message: str, conversation_history=None):
                assert clarify_callback is not None
                tool_out = clarify_tool(
                    [{"question": "Which browser should I open, Chrome or Edge?", "choices": ["Chrome", "Edge"]}],
                    callback=clarify_callback,
                )
                assert "Deferred to voice response" in tool_out
                return {
                    "completed": True,
                    "api_calls": 1,
                    "final_response": "",
                    "messages": [],
                }

        return _ClarifyAgent()

    clarify_harness = HermesDesktopHarness(agent_factory=_clarify_agent_factory)
    clarify_res = clarify_harness.run_task(
        "open the browser",
        ai_config={"nvidiaApiKey": "nvapi-unit-test-clarify"},
    )
    assert clarify_res.ok is True
    assert clarify_res.needs_clarification is True
    assert clarify_res.clarify_questions[0]["question"] == "Which browser should I open, Chrome or Edge?"
    assert "chrome or edge" in clarify_res.spoken_reply.lower()

    # 6. POST /hermes/execute forwards optional aiConfig to router.run_hermes_detailed_sync
    captured_ai_configs: list[dict | None] = []

    async def _verify_http_ai_config() -> None:
        bridge = PCVoiceIslandBridge(load_models=False, launch_island=False, stt_http_port=0, stt_http_host="127.0.0.1")

        def _fake_run(cmd: str, reset_history: bool = False, ai_config=None):
            captured_ai_configs.append(ai_config)
            return {
                "ok": True,
                "success": True,
                "verified": True,
                "final_response": f"Done: {cmd}",
                "spoken_reply": "Done.",
                "spokenConfirmation": "Done.",
            }

        bridge.router.run_hermes_detailed_sync = _fake_run  # type: ignore[method-assign]
        await bridge._start_stt_http_server(host="127.0.0.1")
        try:
            port = bridge.bound_stt_http_port

            def _post_cfg():
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                try:
                    conn.request(
                        "POST",
                        "/hermes/execute",
                        body=json.dumps(
                            {
                                "command": "check system uptime",
                                "aiConfig": {"nvidiaApiKey": "nvapi-unit-test-bridge"},
                            }
                        ).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read().decode("utf-8"))
                finally:
                    conn.close()

            status, body = await asyncio.to_thread(_post_cfg)
            assert status == 200 and body["ok"] is True
        finally:
            await bridge._stop_stt_http_server()

    asyncio.run(_verify_http_ai_config())
    assert captured_ai_configs == [{"nvidiaApiKey": "nvapi-unit-test-bridge"}]


def test_hermes_windows_browser_observability_cancel_and_fail_closed(monkeypatch, tmp_path: Path) -> None:
    import http.client
    import json
    import os
    import threading
    import time

    from hermes_desktop_harness import (
        HermesDesktopHarness,
        HermesTurnBridgeContext,
        _build_consent_approval_callback,
        ensure_lobo_hermes_tools_registered,
    )
    from pc_bridge import PCVoiceIslandBridge

    # 1. Windows browser.launcher._resolve_executable() resolves a real existing .exe
    ensure_lobo_hermes_tools_registered()
    import browser.launcher as bl

    resolved_exe = bl._resolve_executable()
    assert resolved_exe and os.path.isfile(resolved_exe), f"Expected real Windows browser exe, got {resolved_exe!r}"
    assert resolved_exe.lower().endswith(".exe")

    # 2. Fail-closed destructive guard when consent_gate is None
    cli_approve = _build_consent_approval_callback(HermesTurnBridgeContext(consent_gate=None))
    for safe_cmd in ("echo ok", "git status", "pytest -q", "dir C:\\lobo"):
        assert cli_approve(safe_cmd, "Safe command") == "once", f"Safe command blocked: {safe_cmd!r}"
    # Fail-closed: computer_use must be denied when no active ConsentGate is attached
    assert cli_approve("computer_use: click(x=10, y=20)", "Click UI") == "deny"
    for destructive_cmd in (
        "rm -rf C:/temp/data",
        "del /f /s C:\\temp\\*",
        "format D: /q",
        "shutdown /s /t 0",
        "reg delete HKCU\\Software\\Test /f",
        "Remove-Item C:\\temp -Recurse -Force",
    ):
        assert cli_approve(destructive_cmd, "Destructive command") == "deny", (
            f"Destructive command should be denied without ConsentGate: {destructive_cmd!r}"
        )

    # 3. Live step tracking in HermesDesktopHarness (capped at 20 recent_steps)
    observed_events: list[dict] = []

    def _step_agent_factory(
        *,
        base_url: str,
        api_key: str,
        model: str,
        provider=None,
        step_callback=None,
        tool_start_callback=None,
        tool_complete_callback=None,
    ):
        class _StepAgent:
            def run_conversation(self, user_message: str, conversation_history=None):
                assert step_callback is not None
                assert tool_start_callback is not None
                assert tool_complete_callback is not None
                for idx in range(1, 15):
                    step_callback(idx, [{"name": "terminal"}])
                    tool_start_callback(f"c_{idx}", "terminal", {"command": f"echo step {idx}"})
                    status_mid = harness.get_status()
                    assert status_mid["active"] is True
                    assert status_mid["current_tool"] == "terminal"
                    assert status_mid["prompt"] == user_message
                    assert status_mid["run_id"].startswith("hermes_")
                    assert isinstance(status_mid["started_at"], float)
                    tool_complete_callback(f"c_{idx}", "terminal", {"command": f"echo step {idx}"}, {"ok": True})
                return {
                    "completed": True,
                    "api_calls": 14,
                    "final_response": "Finished all 14 steps cleanly.",
                    "messages": [],
                }

        return _StepAgent()

    harness = HermesDesktopHarness(
        context=HermesTurnBridgeContext(step_observer=observed_events.append),
        agent_factory=_step_agent_factory,
    )
    res = harness.run_task(
        "run 14 steps",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
    )
    assert res.ok is True
    status_after = harness.get_status()
    assert status_after["active"] is False
    assert status_after["current_tool"] == ""
    assert len(status_after["recent_steps"]) == 20
    assert status_after["last_result"]["ok"] is True
    assert any(ev["kind"] == "tool_start" and ev["tool"] == "terminal" for ev in observed_events)

    # 4. GET /hermes/status & POST /hermes/cancel on pc_bridge.py (+ interrupt & loopback guard)
    monkeypatch.delenv("PETBOT_HERMES_BRIDGE_TOKEN", raising=False)
    monkeypatch.delenv("PC_STT_AUTH_TOKEN", raising=False)

    async def _run_status_and_cancel() -> None:
        bridge = PCVoiceIslandBridge(load_models=False, launch_island=False, stt_http_port=0, stt_http_host="127.0.0.1")
        bus_events: list[dict] = []

        async def _capture_ui(ev: dict) -> None:
            bus_events.append(ev)

        bridge.bus.broadcast_ui = _capture_ui  # type: ignore[method-assign]
        bridge.bus._loop = asyncio.get_running_loop()

        started_ev = threading.Event()
        interrupted_calls: list[str] = []

        def _cancellable_factory(
            *,
            base_url: str,
            api_key: str,
            model: str,
            provider=None,
            step_callback=None,
            tool_start_callback=None,
            tool_complete_callback=None,
        ):
            class _CancellableAgent:
                def __init__(self) -> None:
                    self._done = threading.Event()

                def interrupt(self, message=None, *, hard_cancel=False, **_kw) -> bool:
                    interrupted_calls.append(f"{message}|{hard_cancel}")
                    self._done.set()
                    return True

                def run_conversation(self, user_message: str, conversation_history=None):
                    if tool_start_callback:
                        tool_start_callback("c1", "browser_exec", {"url": "https://example.com"})
                    started_ev.set()
                    self._done.wait(timeout=4.0)
                    return {
                        "completed": False,
                        "api_calls": 1,
                        "final_response": "Interrupted.",
                        "error": "cancelled",
                        "messages": [],
                    }

            return _CancellableAgent()

        # Wire cancellable harness onto router
        h = bridge.router._ensure_hermes_harness()
        h._agent_factory = _cancellable_factory

        await bridge._start_stt_http_server(host="127.0.0.1")
        try:
            port = bridge.bound_stt_http_port

            def _req(method_str: str, path_str: str, payload: bytes | None = None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
                try:
                    hdrs = {"Content-Type": "application/json"} if payload is not None else {}
                    conn.request(method_str, path_str, body=payload, headers=hdrs)
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read().decode("utf-8"))
                finally:
                    conn.close()

            # Idle status first
            st0, body0 = await asyncio.to_thread(_req, "GET", "/hermes/status")
            assert st0 == 200 and body0["ok"] is True and body0["active"] is False

            # Run a long Hermes task in background via /hermes/execute
            exec_task = asyncio.create_task(
                asyncio.to_thread(
                    _req,
                    "POST",
                    "/hermes/execute",
                    json.dumps(
                        {
                            "command": "browse example.com",
                            "aiConfig": {"nvidiaApiKey": "nvapi-unit-test-cancel"},
                        }
                    ).encode("utf-8"),
                )
            )
            assert await asyncio.to_thread(started_ev.wait, 4.0)

            st_live, body_live = await asyncio.to_thread(_req, "GET", "/hermes/status")
            assert st_live == 200
            assert body_live["active"] is True
            assert body_live["current_tool"] == "browser_exec"
            assert body_live["prompt"] == "browse example.com"

            # Cancel via POST /hermes/cancel -> sets cancel_event and calls active_agent.interrupt(...)
            st_cancel, body_cancel = await asyncio.to_thread(
                _req, "POST", "/hermes/cancel", json.dumps({"reason": "Stop now"}).encode("utf-8")
            )
            assert st_cancel == 200
            assert body_cancel["ok"] is True
            assert body_cancel["was_active"] is True
            assert body_cancel["agent_interrupted"] is True
            assert interrupted_calls and "Stop now|True" in interrupted_calls[0]
            assert h.context.cancel_event is not None and h.context.cancel_event.is_set()

            exec_status, _exec_body = await exec_task
            assert exec_status == 200
            await asyncio.sleep(0.05)
            assert any(ev.get("type") == "hermes_step" for ev in bus_events)
            assert any(ev.get("type") == "hermes_cancelled" for ev in bus_events)

            # Verify loopback guard rejects non-loopback peer on /hermes/status and /hermes/cancel
            class _FakeWriter:
                def __init__(self, peer_ip: str) -> None:
                    self._peer = (peer_ip, 55555)
                    self.buf = bytearray()

                def get_extra_info(self, key: str):
                    return self._peer if key == "peername" else None

                def write(self, data: bytes) -> None:
                    self.buf.extend(data)

                async def drain(self) -> None:
                    return None

                def can_write_eof(self) -> bool:
                    return False

                def close(self) -> None:
                    return None

                async def wait_closed(self) -> None:
                    return None

            for route_line in (b"GET /hermes/status HTTP/1.1\r\n\r\n", b"POST /hermes/cancel HTTP/1.1\r\nContent-Length: 0\r\n\r\n"):
                rdr = asyncio.StreamReader()
                rdr.feed_data(route_line)
                rdr.feed_eof()
                w = _FakeWriter("192.168.1.55")
                await bridge._handle_stt_http_client(rdr, w)  # type: ignore[arg-type]
                assert b"403 Forbidden" in bytes(w.buf)
        finally:
            await bridge._stop_stt_http_server()

    asyncio.run(_run_status_and_cancel())

    # 5. HermesBrainAgent opt-in full_desktop=True exposes desktop toolsets without breaking legacy mode
    from brain.config import load_config
    from brain.consent_gate import ConsentGate
    from brain.hermes_agent import HermesBrainAgent

    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "LLM_PROVIDER=nvidia",
                "LLM_MODEL=nvidia/nemotron-3.5-lightning-30b-a3b",
                "NVIDIA_API_KEY=nvapi-unit-test-full",
                f"HERMES_HOME_DIR={tmp_path / 'hermes_home_full'}",
            ]
        ),
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    full_agent = HermesBrainAgent(cfg, ConsentGate(timeout_ms=200), full_desktop=True)
    assert "browser_exec" in full_agent.enabled_tool_names
    assert "vision_analyze" in full_agent.enabled_tool_names


def test_desktop_mic_anti_hallucination_echo_guard_and_brain_client_clean_close() -> None:
    import gc
    import importlib.util
    from udp_voice_engine import (
        DesktopMicVoiceEngine,
        VAD_WINDOW_SAMPLES,
        is_hallucinated_noise,
        match_wake_and_extract_command,
    )

    # 1. Hallucination filter & conv=True filler gate reject Whisper ambient junk, accept real follow-ups
    for junk in (
        "I'll see you in the next video.",
        "Don't forget to subscribe to our channel for more videos.",
        "Okay. Okay. Okay. Okay.",
        "There.",
        "Thank you.",
    ):
        if junk != "There.":
            assert is_hallucinated_noise(junk) is True, f"Expected hallucination detection for {junk!r}"
        res = match_wake_and_extract_command(junk, conversation_active=True)
        assert res.matched is False, f"Expected conversation_active rejection for {junk!r}"

    valid_follow = match_wake_and_extract_command("open notepad", conversation_active=True)
    assert valid_follow.matched is True
    assert valid_follow.command_text == "open notepad"
    assert valid_follow.matched_via_wake is False

    # 2. DesktopMicVoiceEngine ignores low-RMS ambient noise, single-frame spikes (<3 onset), & speaker echo
    async def _run() -> None:
        loop = asyncio.get_running_loop()
        wakes: list[int] = []
        cmds: list[str] = []
        barges: list[int] = []
        transcribe_calls = 0

        class _CountingStt:
            def speech_probability(self, _win: np.ndarray) -> float:
                return 0.90

            def transcribe_audio(self, _audio: np.ndarray) -> str:
                nonlocal transcribe_calls
                transcribe_calls += 1
                return "open notepad"

        async def _on_wake() -> None:
            wakes.append(1)

        async def _on_cmd(cmd: str) -> None:
            cmds.append(cmd)

        async def _on_barge() -> None:
            barges.append(1)

        engine = DesktopMicVoiceEngine(
            stt=_CountingStt(),
            on_wake_only=_on_wake,
            on_command=_on_cmd,
            on_barge_in=_on_barge,
            loop=loop,
        )

        # Low-RMS ambient noise (0.004 amplitude) never triggers Whisper
        ambient = np.full(VAD_WINDOW_SAMPLES, 0.004, dtype=np.float32)
        silence = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
        for i in range(10):
            engine.process_audio_window(ambient, now=1.0 + i * 0.032, speaker_playing=False)
        for i in range(18):
            engine.process_audio_window(silence, now=1.4 + i * 0.04, speaker_playing=False)
        await asyncio.sleep(0.03)
        assert transcribe_calls == 0

        # Single-frame / 2-frame transient click (<3 onset windows) never enters speaking state
        click = np.full(VAD_WINDOW_SAMPLES, 0.25, dtype=np.float32)
        engine.process_audio_window(click, now=3.0, speaker_playing=False)
        engine.process_audio_window(click, now=3.032, speaker_playing=False)
        for i in range(18):
            engine.process_audio_window(silence, now=3.1 + i * 0.04, speaker_playing=False)
        await asyncio.sleep(0.03)
        assert transcribe_calls == 0

        # Moderate echo (0.025 < 0.035 barge-in RMS) while speaker_playing=True does not trigger barge-in or capture
        echo = np.full(VAD_WINDOW_SAMPLES, 0.025, dtype=np.float32)
        for i in range(8):
            engine.process_audio_window(echo, now=5.0 + i * 0.032, speaker_playing=True)
        await asyncio.sleep(0.03)
        assert barges == []
        assert transcribe_calls == 0

        # 3. Non-wake follow-up does NOT extend last_interaction_ts indefinitely
        engine.mark_conversation_active()
        pinned_ts = engine.last_interaction_ts
        loud = np.full(VAD_WINDOW_SAMPLES, 0.4, dtype=np.float32)
        for i in range(6):
            engine.process_audio_window(loud, now=10.0 + i * 0.032, speaker_playing=False)
        for i in range(18):
            engine.process_audio_window(silence, now=10.25 + i * 0.04, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert cmds == ["open notepad"]
        assert engine.last_interaction_ts == pinned_ts

    asyncio.run(_run())

    # 4. AsyncBrainConnector._run_session handles ConnectionClosedError cleanly with 0 unretrieved task exceptions
    brain_client_path = Path(__file__).resolve().parents[2] / "agentic-mode" / "dynamic-island" / "brain_client.py"
    spec = importlib.util.spec_from_file_location("lobo_test_brain_client", brain_client_path)
    assert spec is not None and spec.loader is not None
    bc_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bc_mod)

    async def _run_bc_close() -> None:
        from websockets.exceptions import ConnectionClosedError

        unhandled: list[dict] = []
        loop = asyncio.get_running_loop()
        prev_handler = loop.get_exception_handler()
        loop.set_exception_handler(lambda _lp, ctx: unhandled.append(ctx))
        try:
            conn = bc_mod.AsyncBrainConnector(ws_url="ws://127.0.0.1:8765", media_interval_sec=0.5)
            conn._stop_event = asyncio.Event()
            conn._outbound_queue = asyncio.Queue()

            class _FailingWs:
                def __aiter__(self):
                    return self

                async def __anext__(self):
                    raise ConnectionClosedError(None, None, None)

                async def send(self, _data: str) -> None:
                    return None

            await conn._run_session(_FailingWs())
            gc.collect()
            await asyncio.sleep(0.01)
            assert unhandled == []
        finally:
            loop.set_exception_handler(prev_handler)

    asyncio.run(_run_bc_close())


def test_widget_studio_voice_routing() -> None:
    from brain.consent_gate import ConsentGate

    calls: list[tuple[str, dict]] = []

    async def _fake_rpc(method: str, params: dict) -> bool:
        calls.append((method, params))
        return True

    ctx = RouterContext(esp32_rpc=_fake_rpc, consent_gate=ConsentGate(shared_secret=None))
    router = PCBrainRouter(ctx)

    async def _run() -> None:
        r1 = await router.route("switch clock to orbita")
        assert "orbita" in r1.lower()
        r2 = await router.route("log a cup of water")
        assert "water" in r2.lower()
        r3 = await router.route("next quote")
        assert "quote" in r3.lower()
        r4 = await router.route("open aether ferro")
        assert "ferro" in r4.lower()
        r5 = await router.route("show bmw telemetry")
        assert "apex" in r5.lower()

    asyncio.run(_run())
    methods = [c[0] for c in calls]
    assert "widget_config" in methods
    assert "hydration_manage" in methods
    assert "quote_manage" in methods


def test_soft_voice_hey_max_vad_normalization_and_max_island_branding() -> None:
    from brain.stt_whisper import prepare_speech_audio
    from udp_voice_engine import (
        DesktopMicVoiceEngine,
        VAD_WINDOW_SAMPLES,
        match_wake_and_extract_command,
        normalize_vad_window,
    )

    # 1. Dynamic Island UI strings use Max branding (never legacy Ask LOBO / LOBO Control Center)
    island_src = (
        Path(__file__).resolve().parents[2] / "agentic-mode" / "dynamic-island" / "main.py"
    ).read_text(encoding="utf-8")
    for forbidden in ("Ask LOBO", "LOBO Control Center", "LOBO Ready", "LOBO Happy", "LOBO Brain"):
        assert forbidden not in island_src
    for required in ("Ask Max (Ctrl+Shift+L)", "Max Control Center", "Max Ready"):
        assert required in island_src

    # 2. Expanded phonetic "Hey Max" variants match while non-Max / bare "Max" stay rejected
    for variant, exp_cmd in (
        ("hey mex open browser", "open browser"),
        ("hey mack", ""),
        ("hi max check weather", "check weather"),
        ("um hey match play music", "play music"),
        ("ey max", ""),
    ):
        res = match_wake_and_extract_command(variant, conversation_active=False)
        assert res.matched is True, f"Expected soft-voice variant match for {variant!r}"
        assert res.command_text == exp_cmd

    # 3. Soft AC voice is gently boosted (max_gain=6.0) without amplifying room hum 24x into hallucinations
    t = np.arange(VAD_WINDOW_SAMPLES, dtype=np.float32) / 16000.0
    soft_ac = (0.009 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32) + 0.001
    norm_win = normalize_vad_window(soft_ac)
    assert float(np.sqrt(np.mean(norm_win * norm_win))) > 0.035

    boosted_utt, raw_peak, raw_rms = prepare_speech_audio(np.tile(soft_ac, 20))
    assert raw_peak < 0.015 and raw_rms < 0.01
    assert float(np.max(np.abs(boosted_utt))) >= 0.05

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        seen_vad_max: list[float] = []
        wakes: list[int] = []

        class _SoftStt:
            def speech_probability(self, win: np.ndarray) -> float:
                pk = float(np.max(np.abs(win)))
                seen_vad_max.append(pk)
                return 0.78 if pk > 0.02 else 0.01

            def transcribe_audio(self, audio: np.ndarray) -> str:
                assert float(np.max(np.abs(audio))) >= 0.05
                return "Hey Max"

        async def _ow() -> None:
            wakes.append(1)

        async def _oc(_c: str) -> None:
            return None

        async def _ob() -> None:
            return None

        eng = DesktopMicVoiceEngine(
            stt=_SoftStt(),
            on_wake_only=_ow,
            on_command=_oc,
            on_barge_in=_ob,
            loop=loop,
        )
        sil = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
        for i in range(12):
            eng.process_audio_window(soft_ac, now=1.0 + i * 0.032, speaker_playing=False)
        for i in range(25):
            eng.process_audio_window(sil, now=1.5 + i * 0.04, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert len(wakes) == 1
        assert max(seen_vad_max) > 0.05

    asyncio.run(_run())


def test_hallucination_phrase_filter_and_silence_trimming() -> None:
    from brain.stt_whisper import WhisperSTT
    from udp_voice_engine import is_hallucinated_noise, match_wake_and_extract_command

    for noise_txt in (
        "Good morning. Good morning. Good morning.",
        "Hello, I'm Max. I'm Max. I'm Max.",
        "Thank you Max.",
        "My pleasure to be here.",
        "Okay. Okay. Okay. Okay.",
    ):
        assert is_hallucinated_noise(noise_txt) is True
        res = match_wake_and_extract_command(noise_txt, conversation_active=True)
        assert res.matched is False

    # Genuine wake-prefixed greetings or commands must remain intact
    res_greet = match_wake_and_extract_command("Hey Max, good morning", conversation_active=False)
    assert res_greet.matched is True and res_greet.command_text == "good morning"

    # _trim_audio_silence cuts long silent bookends down to ~120ms safety pad without losing speech tone
    sr = 16000
    long_clip = np.zeros(sr * 6, dtype=np.float32)
    t = np.arange(sr, dtype=np.float32) / sr
    long_clip[sr * 2 : sr * 3] = (0.08 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    trimmed = WhisperSTT._trim_audio_silence(long_clip)
    assert len(trimmed) < int(sr * 1.8)
    assert float(np.max(np.abs(trimmed))) >= 0.07


def test_busy_guard_sliding_static_window_and_noise_floor() -> None:
    from udp_voice_engine import DesktopMicVoiceEngine, VAD_WINDOW_SAMPLES

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        cmds: list[str] = []
        barges: list[int] = []
        busy_flag = True

        class _SeqStt:
            def __init__(self) -> None:
                self.transcripts: list[str] = []
                self.vad_calls = 0

            def speech_probability(self, win: np.ndarray) -> float:
                self.vad_calls += 1
                pk = float(np.max(np.abs(win)))
                # Loud speech frames -> high VAD; low AC hum (0.0024 boosted -> ~0.038) -> low VAD
                return 0.85 if pk > 0.25 else 0.08

            def transcribe_audio(self, _audio: np.ndarray) -> str:
                return self.transcripts.pop(0) if self.transcripts else ""

        stt = _SeqStt()

        async def _ow() -> None:
            return None

        async def _oc(cmd: str) -> None:
            cmds.append(cmd)

        async def _ob() -> None:
            barges.append(1)

        eng = DesktopMicVoiceEngine(
            stt=stt,
            on_wake_only=_ow,
            on_command=_oc,
            on_barge_in=_ob,
            loop=loop,
            is_busy_fn=lambda: busy_flag,
        )

        # 1. While busy: trailing un-woken fragment is ignored, explicit "stop" and "Hey Max ..." still act
        stt.transcripts = ["Gemini", "stop", "Hey Max open Chrome"]
        eng.mark_conversation_active()
        speech = [np.full(VAD_WINDOW_SAMPLES, 0.35, dtype=np.float32)]
        speech_utt = [speech[0] for _ in range(10)]  # >0.25s minimum utterance length
        eng._finalize_utterance(speech_utt)
        await asyncio.sleep(0.03)
        assert cmds == [] and barges == []

        eng._finalize_utterance(speech_utt)
        await asyncio.sleep(0.03)
        assert len(barges) == 1

        eng._finalize_utterance(speech_utt)
        await asyncio.sleep(0.03)
        assert cmds == ["open chrome"]

        # 2. Sliding command_static_mode: 7.4s continuous utterance is NOT cut off at 6.0s
        cmds.clear()
        busy_flag = False
        stt.transcripts = ["Hey Max open deepseek and write a prompt about Gemini"]
        eng.enter_command_mode(static_window_sec=6.0)
        t0 = eng.command_wait_until - 6.0
        eng.process_audio_window(np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32), now=t0 + 0.01, speaker_playing=False)
        for step_idx in range(1, 75):
            eng.process_audio_window(speech[0], now=t0 + step_idx * 0.10, speaker_playing=False)
        assert eng.command_listening is True  # Not cut off at 6.0s!
        assert eng.command_wait_until > t0 + 6.0
        eng.process_audio_window(np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32), now=t0 + 8.70, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert eng.command_listening is False
        assert cmds == ["open deepseek and write a prompt about gemini"]

        # 3. Steady low AC hum raises adaptive _noise_floor_rms safely within [0.0015, 0.015] and skips Silero once adapted
        tt = np.arange(VAD_WINDOW_SAMPLES, dtype=np.float32) / 16000.0
        hum = (0.0034 * np.sin(2.0 * np.pi * 180.0 * tt)).astype(np.float32)  # ac_rms ~= 0.0024
        for idx in range(60):
            eng.process_audio_window(hum, now=100.0 + idx * 0.032, speaker_playing=False)
        assert 0.0018 <= eng._noise_floor_rms <= 0.015
        calls_before = stt.vad_calls
        for idx in range(60, 80):
            eng.process_audio_window(hum, now=100.0 + idx * 0.032, speaker_playing=False)
        assert stt.vad_calls == calls_before

    asyncio.run(_run())


def test_deepseek_tier1_consent_computer_use_and_hermes_prewarm(tmp_path: Path, monkeypatch) -> None:
    import threading
    from brain.consent_gate import RiskTier, classify_tool_call
    from brain.desktop_tools import resolve_quick_url
    from brain_router import DEFAULT_NVIDIA_MODEL, PCBrainRouter, RouterContext
    import harness_tool_bridge as htb
    import hermes_desktop_harness as hdh

    # 1. Quick URL + Tier-1 routing (and verify deepseek hardcode was removed!)
    assert resolve_quick_url("deepseek") is None
    assert resolve_quick_url("deep seek") is None
    assert resolve_quick_url("github") == ("GitHub", "https://github.com")
    opened_urls: list[str] = []
    monkeypatch.setattr(htb, "open_url_in_browser", lambda u: (opened_urls.append(u) or True, "mock"))
    router = PCBrainRouter(
        RouterContext(
            scripts_dir=str(tmp_path / "scripts"),
            learnings_path=str(tmp_path / "learnings.json"),
            undo_dir=str(tmp_path / "undo"),
        )
    )
    reply = asyncio.run(router.route("Hey Max, open github tab"))
    assert opened_urls == ["https://github.com"]
    assert "github" in reply.lower()

    # 2. ConsentGate classifies computer_use read vs action cleanly without breaking Tier-3 blocks
    t_read, _ = classify_tool_call("computer_use", {"action": "screenshot"})
    t_click, _ = classify_tool_call("computer_use", {"action": "click", "x": 100, "y": 200})
    t_rm, _ = classify_tool_call("run_powershell", {"command": "rm -rf /important"})
    assert t_read == RiskTier.TIER_1_SAFE
    assert t_click == RiskTier.TIER_2_WORKFLOW
    assert t_rm == RiskTier.TIER_3_2FA_REQUIRED

    # 3. NVIDIA default model + left_core_migration bypass + prewarm + disable-thinking request_overrides
    assert DEFAULT_NVIDIA_MODEL == "nvidia/nemotron-3.5-super-vl-120b-a12b"
    monkeypatch.delenv("NVIDIA_MODEL", raising=False)
    monkeypatch.delenv("NVIDIA_VISION_MODEL", raising=False)
    default_keys = hdh._resolve_ai_keys({})
    assert default_keys["nvidia_model"] == "nvidia/nemotron-3.5-super-vl-120b-a12b"
    assert default_keys["nvidia_vision_model"] == "nvidia/nemotron-3.5-super-vl-120b-a12b"
    monkeypatch.delenv("LOBO_HERMES_ALLOW_MIGRATION", raising=False)
    hdh._HERMES_PREWARMED = False
    assert hdh.prewarm_hermes_runtime() is True
    import hermes_cli.left_core_migration as lcm

    assert lcm.recover_at_startup() == []

    captured_agent_kwargs: dict[str, Any] = {}

    class _FakeAIAgent:
        def __init__(self, **kwargs: Any) -> None:
            captured_agent_kwargs.update(kwargs)

    import run_agent

    monkeypatch.setattr(run_agent, "AIAgent", _FakeAIAgent)
    harness = hdh.HermesDesktopHarness(context=hdh.HermesTurnBridgeContext())
    harness._create_agent(
        {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "nvapi-test", "model": DEFAULT_NVIDIA_MODEL},
        lambda *_a: "always",
        threading.Event(),
    )
    assert captured_agent_kwargs["request_overrides"] == {
        "extra_body": {"chat_template_kwargs": {"enable_thinking": False}}
    }
    assert captured_agent_kwargs["skip_context_files"] is True
    assert captured_agent_kwargs["skip_memory"] is True


def test_listening_never_stalls_on_empty_stt_backlog_or_watchdog() -> None:
    from udp_voice_engine import DesktopMicVoiceEngine, VAD_WINDOW_SAMPLES
    import pc_bridge

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        timeouts: list[int] = []
        cmds: list[str] = []
        seen_audio_secs: list[float] = []

        class _Stt:
            def __init__(self) -> None:
                self.prob = 0.85
                self.text = ""
                self.raise_err = False

            def speech_probability(self, _win: np.ndarray) -> float:
                return self.prob

            def transcribe_audio(self, audio: np.ndarray) -> str:
                seen_audio_secs.append(len(audio) / 16000.0)
                if self.raise_err:
                    raise RuntimeError("boom")
                return self.text

        stt = _Stt()

        async def _ow() -> None:
            return None

        async def _oc(cmd: str) -> None:
            cmds.append(cmd)

        async def _ob() -> None:
            return None

        async def _ot() -> None:
            timeouts.append(1)

        eng = DesktopMicVoiceEngine(
            stt=stt,
            on_wake_only=_ow,
            on_command=_oc,
            on_barge_in=_ob,
            on_command_timeout=_ot,
            loop=loop,
        )
        speech = np.full(VAD_WINDOW_SAMPLES, 0.35, dtype=np.float32)
        sil = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)

        # 1. Voiced static command returning empty transcript "" MUST still fire on_command_timeout()
        stt.text = ""
        stt.prob = 0.85
        eng.enter_command_mode(static_window_sec=6.0)
        t0 = eng.command_wait_until - 6.0
        for i in range(8):
            eng.process_audio_window(speech, now=t0 + 0.05 + i * 0.032, speaker_playing=False)
        eng.process_audio_window(sil, now=t0 + 1.80, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert len(timeouts) == 1
        assert cmds == []
        assert eng.command_listening is False

        # 2. Voiced static command raising inside STT MUST still fire on_command_timeout()
        stt.raise_err = True
        eng.enter_command_mode(static_window_sec=6.0)
        t1 = eng.command_wait_until - 6.0
        for i in range(8):
            eng.process_audio_window(speech, now=t1 + 0.05 + i * 0.032, speaker_playing=False)
        eng.process_audio_window(sil, now=t1 + 1.80, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert len(timeouts) == 2
        stt.raise_err = False

        # 3. Borderline noise (prob=0.35 < 0.42) MUST NOT extend static command past 6.0s
        eng.enter_command_mode(static_window_sec=6.0)
        t2 = eng.command_wait_until - 6.0
        stt.prob = 0.35
        eng.process_audio_window(speech, now=t2 + 5.5, speaker_playing=False)
        assert eng.command_wait_until == t2 + 6.0
        eng.process_audio_window(sil, now=t2 + 6.05, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert eng.command_listening is False
        assert len(timeouts) == 3

        # 4. Backlog burst with frozen wall clock still caps idle utterances by sample count (~3.2s)
        seen_audio_secs.clear()
        stt.prob = 0.85
        for _ in range(250):  # 250 * 32ms = 8.0s at constant ts
            eng.process_audio_window(speech, now=50.0, speaker_playing=False)
        assert seen_audio_secs and max(seen_audio_secs) <= 3.5

        # 5. pc_bridge._watch_listen_timeout resets stuck LISTENING state to IDLE
        bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
        bridge.desktop_mic_engine = eng
        states: list[tuple[str, str]] = []
        rpcs: list[tuple[str, dict]] = []

        async def _fake_set_state(s: str, d: str = "") -> None:
            states.append((s, d))

        async def _fake_rpc(m: str, p: dict) -> bool:
            rpcs.append((m, p))
            return True

        bridge.bus.set_state = _fake_set_state  # type: ignore[method-assign]
        bridge.send_esp32_rpc = _fake_rpc  # type: ignore[method-assign]
        eng.enter_command_mode(static_window_sec=6.0)
        ep = bridge._turn_epoch
        await bridge._watch_listen_timeout(ep, timeout_sec=0.02)
        assert eng.command_listening is False
        assert states == [("IDLE", "Ready")]
        assert rpcs == [("voice.state", {"state": "IDLE", "detail": ""})]

        # 6. Acoustic wake confusions from live USB mic ("Hey Bex.", "Hey Bax", "Heymax") match cleanly
        from udp_voice_engine import match_wake_and_extract_command

        for phrase in ("Hey Bex.", "Hey Bex", "Hey Bax", "HeyMax", "Hey Meks open deep seek"):
            mr = match_wake_and_extract_command(phrase, conversation_active=False)
            assert mr.matched is True and mr.matched_via_wake is True, f"Missed wake variant {phrase!r}"

        # 7. preserve_speech=True keeps pre-roll and in-progress command syllables during wake handoff
        stt.raise_err = False
        stt.prob = 0.85
        stt.text = "open deep seek"
        cmds.clear()
        eng.exit_command_mode()
        for i in range(8):
            eng.process_audio_window(speech, now=200.0 + i * 0.032, speaker_playing=False)
        assert eng._speaking is True
        eng.enter_command_mode(static_window_sec=6.0, preserve_speech=True)
        eng.process_audio_window(sil, now=200.3, speaker_playing=False)
        assert len(eng._utterance) >= 9  # Earlier syllables were preserved!
        eng.process_audio_window(sil, now=202.0, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert cmds == ["open deep seek"]

        # 8. Expired follow_up_window_sec (>8s) inside command_static_mode MUST still dispatch command via force_command
        cmds.clear()
        stt.text = "What is the date, time and battery level?"
        eng.enter_command_mode(static_window_sec=6.0)
        eng.last_interaction_ts = 0.0  # Simulate 9.15s elapsed (> 8.0s follow_up_window_sec)
        t8 = eng.command_wait_until - 6.0
        for i in range(8):
            eng.process_audio_window(speech, now=t8 + 0.05 + i * 0.032, speaker_playing=False)
        eng.process_audio_window(sil, now=t8 + 2.0, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert cmds == ["what is the date time and battery level"]

    asyncio.run(_run())


def test_combined_status_fastpath_laughter_filter_and_terminal_timeout(tmp_path: Path, monkeypatch) -> None:
    import os
    import threading
    from brain_router import PCBrainRouter, RouterContext
    import hermes_desktop_harness as hdh
    from udp_voice_engine import is_hallucinated_noise, match_wake_and_extract_command

    # 1. Single-token laughter hallucination rejected even with conv=True; "Hey Backs" wakes
    assert is_hallucinated_noise("hahahaha") is True
    assert match_wake_and_extract_command("hahahaha", conversation_active=True).matched is False
    mr_backs = match_wake_and_extract_command("Hey Backs", conversation_active=False)
    assert mr_backs.matched is True and mr_backs.matched_via_wake is True

    # 2. Combined date/time + battery and battery + CPU hit Tier-1 (<50ms, 0 Hermes calls)
    monkeypatch.setattr(
        "brain_router.execute_unified_tool",
        lambda tool, args, _ctx: {
            "ok": True,
            "cpuPercent": 42,
            "ramPercent": 61,
            "batteryPercent": 88,
            "charging": True,
        }
        if tool == "system_stats"
        else {"ok": False},
    )
    router = PCBrainRouter(
        RouterContext(
            scripts_dir=str(tmp_path / "scripts"),
            learnings_path=str(tmp_path / "learnings.json"),
            undo_dir=str(tmp_path / "undo"),
        )
    )
    r_combo1 = asyncio.run(router.route("What is date time under present battery status?"))
    assert router.last_route == "local"
    assert "88 percent" in r_combo1.lower() and "charging" in r_combo1.lower()
    assert ("am" in r_combo1.lower() or "pm" in r_combo1.lower())

    r_combo2 = asyncio.run(router.route("What is the battery percentage and CPU percentage?"))
    assert router.last_route == "local"
    assert "42 percent" in r_combo2.lower() and "88 percent" in r_combo2.lower()

    # 3. Hermes sets bounded TERMINAL_TIMEOUT and releases _run_lock cleanly
    monkeypatch.delenv("TERMINAL_TIMEOUT", raising=False)
    monkeypatch.delenv("TERMINAL_MAX_FOREGROUND_TIMEOUT", raising=False)

    class _FakeAgent:
        def __init__(self, **_kwargs: Any) -> None:
            pass

    import run_agent

    monkeypatch.setattr(run_agent, "AIAgent", _FakeAgent)
    harness = hdh.HermesDesktopHarness(context=hdh.HermesTurnBridgeContext())
    harness._create_agent(
        {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "nvapi-test", "model": "nvidia/nemotron-3-ultra-550b-a55b"},
        lambda *_a: "always",
        threading.Event(),
    )
    assert os.environ.get("TERMINAL_TIMEOUT") == "25"
    assert os.environ.get("TERMINAL_MAX_FOREGROUND_TIMEOUT") == "45"
    assert not harness._run_lock.locked()


def test_hardened_audio_hermes_cdp_disk_token_and_task_race(tmp_path: Path, monkeypatch) -> None:
    import json
    from brain import desktop_tools
    from brain.stt_whisper import apply_speech_bandpass
    from brain_router import PCBrainRouter, RouterContext
    import harness_tool_bridge as htb
    import hermes_desktop_harness as hdh
    import pc_bridge
    from udp_voice_engine import DesktopMicVoiceEngine, UdpVoiceEngine, VAD_WINDOW_SAMPLES

    # 1. Loopback bearer token flows cleanly through ToolBridgeContext -> HermesTurnBridgeContext -> ToolBridgeContext
    monkeypatch.setenv("PETBOT_LOOPBACK_TOKEN", "tok_test_abc123")
    ctx_tb = htb.ToolBridgeContext()
    assert htb.resolve_loopback_token(ctx_tb) == "tok_test_abc123"
    h_ctx = hdh.HermesTurnBridgeContext(harness_http_token=htb.resolve_loopback_token(ctx_tb))
    assert hdh._bridge_to_tool_ctx(h_ctx).harness_http_token == "tok_test_abc123"

    # 2. find_largest_files skips node_modules/.git and returns the real largest user file
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "huge_ignored.bin").write_bytes(b"x" * 200_000)
    (tmp_path / ".git").mkdir()
    (tmp_path / ".git" / "pack_ignored.bin").write_bytes(b"x" * 200_000)
    real_big = tmp_path / "video.mp4"
    real_big.write_bytes(b"v" * 120_000)
    (tmp_path / "small.txt").write_bytes(b"s" * 500)
    scan_res = htb.find_largest_files(roots=[str(tmp_path)], top_n=3, timeout_sec=5.0)
    assert scan_res["ok"] is True
    assert scan_res["largest"]["path"] == str(real_big)

    # 3. launch_chrome_debug passes dedicated --user-data-dir (required by Chrome 136+)
    launched_cmds: list[list[str]] = []
    monkeypatch.setattr(desktop_tools, "find_app_binary", lambda _app: ("Chrome", r"C:\Chrome\chrome.exe"))
    monkeypatch.setattr(desktop_tools, "launch_detached", lambda cmd: (launched_cmds.append(list(cmd)) or True))
    monkeypatch.setenv("LOBO_CHROME_CDP_PROFILE", str(tmp_path / "cdp-prof"))
    raw_cdp = json.loads(desktop_tools.chrome_control("launch_chrome_debug", "github"))
    assert raw_cdp["ok"] is True and raw_cdp["port"] == 9222
    assert any(arg.startswith("--user-data-dir=") for arg in launched_cmds[0])
    assert "--remote-debugging-port=9222" in launched_cmds[0]
    assert "https://github.com" in launched_cmds[0]

    # 4. Eager LOBO tools & deterministic manual approval mode (zero redundant LLM smart-approval call)
    monkeypatch.delenv("LOBO_HERMES_SMART_APPROVAL", raising=False)
    hdh._LOBO_TOOLS_REGISTERED = False
    hdh.ensure_lobo_hermes_tools_registered()
    import approval.context as ac
    import tools.deferral as td
    import tools.toolsets as tts

    assert ac._get_approval_mode() == "manual"
    for eager in ("lobo_desktop_media_and_os", "lobo_find_largest_files", "computer_use"):
        assert eager in tts._HERMES_CORE_TOOLS
        assert td.is_deferrable_tool_name(eager, td._DEFAULT_DEFERRED_TOOLS) is False

    # 5. Unified history sync from Tier-1 into HermesDesktopHarness
    router = PCBrainRouter(RouterContext(scripts_dir=str(tmp_path / "s"), learnings_path=str(tmp_path / "l.json"), undo_dir=str(tmp_path / "u")))
    router._hermes_harness = hdh.HermesDesktopHarness(context=h_ctx)
    router._record_turn("what time is it", "It is 10:00 AM.")
    assert router._hermes_harness._history[-2:] == [
        {"role": "user", "content": "what time is it"},
        {"role": "assistant", "content": "It is 10:00 AM."},
    ]

    # 6. Scipy 85Hz-7500Hz bandpass attenuates 30Hz rumble while preserving 440Hz speech tone
    sr = 16000
    t = np.arange(sr // 2, dtype=np.float32) / sr
    rumble = (0.3 * np.sin(2.0 * np.pi * 30.0 * t)).astype(np.float32)
    tone = (0.3 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    assert float(np.std(apply_speech_bandpass(rumble))) < float(np.std(rumble)) * 0.25
    assert float(np.std(apply_speech_bandpass(tone))) > float(np.std(tone)) * 0.85

    # 7. Smart PC speaker routing + task handle race protection + mid-utterance wake peek
    async def _run_async() -> None:
        loop = asyncio.get_running_loop()
        played_local: list[int] = []
        bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
        bridge.udp_engine = UdpVoiceEngine(
            stt=type("S", (), {"speech_probability": lambda *_: 0.0, "transcribe_audio": lambda *_: ""})(),
            on_wake_only=lambda: asyncio.sleep(0),
            on_command=lambda _: asyncio.sleep(0),
            on_barge_in=lambda: asyncio.sleep(0),
            loop=loop,
        )
        bridge.tts = type(
            "FakeLocalTts",
            (),
            {
                "playback_enabled": True,
                "synthesize": lambda *a, **k: (np.ones(400, dtype=np.float32), 24000),
                "play_blocking": lambda *a, **k: (played_local.append(1) or True),
            },
        )()
        monkeypatch.setenv("PC_LOCAL_SPEAKER", "auto")
        await bridge._speak_text("Hello world.", epoch=bridge._turn_epoch)
        assert played_local == [1]  # Plays locally when ESP32 is disconnected!
        bridge.udp_engine.esp32_ip = "192.168.1.99"
        bridge.udp_engine.last_seen_ts = __import__("time").monotonic()

        async def _noop_stream(*_a, **_k) -> None:
            return None

        bridge.udp_engine.stream_pcm16_to_esp32 = _noop_stream  # type: ignore[method-assign]
        await bridge._speak_text("Hello ESP.", epoch=bridge._turn_epoch)
        assert played_local == [1]  # Skips PC speaker when ESP32 is connected!
        bridge.udp_engine._ctrl_sock.close()

        # Verify cancelled older _on_command does NOT clear newer live _route_task
        gate_old = asyncio.Event()
        gate_new = asyncio.Event()
        calls: list[str] = []

        async def _fake_route(cmd: str, **_kw: object) -> str:
            calls.append(cmd)
            if cmd == "first":
                await gate_old.wait()
                return "old reply"
            await gate_new.wait()
            return "new reply"

        bridge.router.route = _fake_route  # type: ignore[method-assign]
        t_old = asyncio.create_task(bridge._on_command("first"))
        await asyncio.sleep(0.03)
        t_new = asyncio.create_task(bridge._on_command("second"))
        await asyncio.sleep(0.03)
        assert bridge._route_task is not None and not bridge._route_task.done()
        gate_new.set()
        await asyncio.gather(t_old, t_new, return_exceptions=True)

        # Verify fast mid-utterance wake peek triggers at ~1.15s without waiting for 3.2s
        wakes: list[int] = []

        class _PeekStt:
            def speech_probability(self, _w: np.ndarray) -> float:
                return 0.85

            def transcribe_audio(self, _a: np.ndarray) -> str:
                return "Hey Max"

        async def _on_w() -> None:
            wakes.append(1)

        eng = DesktopMicVoiceEngine(
            stt=_PeekStt(),
            on_wake_only=_on_w,
            on_command=lambda _: asyncio.sleep(0),
            on_barge_in=lambda: asyncio.sleep(0),
            loop=loop,
        )
        speech = np.full(VAD_WINDOW_SAMPLES, 0.35, dtype=np.float32)
        for i in range(42):  # ~1.34s continuous speech (far below 3.2s idle cap)
            eng.process_audio_window(speech, now=1.0 + i * 0.032, speaker_playing=False)
        await asyncio.sleep(0.05)
        assert len(wakes) == 1

    asyncio.run(_run_async())


def test_fast_wake_fuzzy_split_merge_skip_vad_and_interrupt() -> None:
    """Verify standalone fuzzy wake variants, split 'Hey...Max' merge, skip_vad, and wake barge-in."""
    import pc_bridge
    from udp_voice_engine import DesktopMicVoiceEngine, VAD_WINDOW_SAMPLES, match_wake_and_extract_command

    # 1. Standalone fuzzy variants seen in real laptop/USB mic logs match ONLY standalone
    for phrase in ("here Max", "Oh, here Max", "hair backs", "Here it backs", "Hey back", "Hey backs"):
        m = match_wake_and_extract_command(phrase, conversation_active=False)
        assert m.matched is True and m.matched_via_wake is True and m.wake_only is True, f"Missed {phrase!r}"
    for rejected in ("hey back up", "I'll be right back in a minute", "Hey Matt, how are you?", "Hit X"):
        mr = match_wake_and_extract_command(rejected, conversation_active=False)
        assert mr.matched is False, f"False wake on {rejected!r}"

    async def _run_async() -> None:
        loop = asyncio.get_running_loop()
        wakes: list[int] = []
        skip_vad_calls: list[bool] = []
        transcripts = iter(["Hey", "Max"])

        class _SplitStt:
            def speech_probability(self, _w: np.ndarray) -> float:
                return 0.0

            def transcribe_audio(self, _a: np.ndarray, *, skip_vad: bool = False) -> str:
                skip_vad_calls.append(bool(skip_vad))
                return next(transcripts, "")

        async def _on_w() -> None:
            wakes.append(1)

        eng = DesktopMicVoiceEngine(
            stt=_SplitStt(),
            on_wake_only=_on_w,
            on_command=lambda _: asyncio.sleep(0),
            on_barge_in=lambda: asyncio.sleep(0),
            loop=loop,
        )
        chunk = [np.full(VAD_WINDOW_SAMPLES, 0.2, dtype=np.float32) for _ in range(10)]
        assert eng._finalize_utterance(chunk, force_command=False) is False
        assert eng._finalize_utterance(chunk, force_command=False) is True
        await asyncio.sleep(0.05)
        assert len(wakes) == 1
        assert skip_vad_calls == [True, True]

        # 2. _on_wake_only cancels in-flight _speak_task immediately instead of blocking behind it
        bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
        cancelled_flag = asyncio.Event()

        async def _slow_speak() -> None:
            try:
                await asyncio.sleep(10.0)
            except asyncio.CancelledError:
                cancelled_flag.set()
                raise

        bridge._speak_task = asyncio.create_task(_slow_speak())
        bridge._is_speaking_local = True
        await asyncio.sleep(0.01)
        await asyncio.wait_for(bridge._on_wake_only(), timeout=0.5)
        assert cancelled_flag.is_set()
        assert bridge.bus.state == "LISTENING"
        bridge._cancel_listen_watchdog()

    asyncio.run(_run_async())


def test_phase2_notifications_summary_policy_metrics_and_redaction(monkeypatch, caplog) -> None:
    import logging
    import brain_router
    import pc_bridge
    from udp_voice_engine import DesktopMicVoiceEngine, VAD_WINDOW_SAMPLES

    # 1. Multi-notification summary groups by app and highlights latest
    monkeypatch.setattr(
        brain_router,
        "execute_unified_tool",
        lambda name, _args, _ctx: {
            "ok": True,
            "notifications": [
                {"app": "WhatsApp", "title": "Alex", "body": "Hi"},
                {"app": "WhatsApp", "title": "Sam", "body": "Ready"},
                {"app": "Mail", "title": "Build Green", "body": "Passed"},
            ],
        }
        if name == "read_notifications"
        else {"ok": True, "verified": True},
    )
    router = brain_router.PCBrainRouter(brain_router.RouterContext(harness_http_url="http://127.0.0.1:9"))
    summary = asyncio.run(router.route("read my notifications"))
    assert "3 notifications" in summary.lower()
    assert "2 from whatsapp" in summary.lower()
    assert "1 from mail" in summary.lower()
    assert "build green" in summary.lower()

    # 2. Strict Phase-2 policy blocks unrestricted arbitrary commands while allowing ordinary ones
    monkeypatch.setenv("LOBO_STRICT_PHASE2_POLICY", "1")
    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    blocked = asyncio.run(router.route("write a python script to scrape reddit"))
    assert "strict phase-2 policy" in blocked.lower()
    allowed = asyncio.run(router.route("open notepad"))
    assert "notepad" in allowed.lower()
    monkeypatch.delenv("LOBO_STRICT_PHASE2_POLICY", raising=False)

    # 3. Raw speech transcript is redacted from INFO logs by default
    monkeypatch.delenv("LOBO_DEBUG_TRANSCRIPTS", raising=False)
    loop = asyncio.new_event_loop()
    try:
        eng = DesktopMicVoiceEngine(
            stt=type("S", (), {"speech_probability": lambda *_: 0.0, "transcribe_audio": lambda *a, **k: "secret bank passcode 9944"})(),
            on_wake_only=lambda: asyncio.sleep(0),
            on_command=lambda _: asyncio.sleep(0),
            on_barge_in=lambda: asyncio.sleep(0),
            loop=loop,
        )
        chunk = [np.full(VAD_WINDOW_SAMPLES, 0.2, dtype=np.float32) for _ in range(10)]
        with caplog.at_level(logging.INFO, logger="udp_voice_engine"):
            eng._finalize_utterance(chunk, force_command=False)
        assert "9944" not in caplog.text
        assert "<redacted:" in caplog.text
    finally:
        loop.close()

    # 4. Turn metrics are recorded on pc_bridge._speak_text
    async def _run_metrics() -> None:
        bridge = pc_bridge.PCVoiceIslandBridge(launch_island=False, load_models=False)
        bridge.udp_engine = type(
            "U", (), {"is_cancelled": lambda *_: False, "esp32_ip": None, "stream_pcm16_to_esp32": lambda *a, **k: asyncio.sleep(0)}
        )()
        bridge.tts = type(
            "T",
            (),
            {
                "playback_enabled": False,
                "synthesize": lambda *a, **k: (np.ones(400, dtype=np.float32), 24000),
                "play_blocking": lambda *a, **k: True,
            },
        )()
        bridge._current_turn_start_ts = 1.0
        await bridge._speak_text("All done.", emotion_id=5, epoch=bridge._turn_epoch)
        assert "firstAudioMs" in bridge._last_turn_metrics
        assert "ttsSynthMs" in bridge._last_turn_metrics
        assert bridge.bus.state == "IDLE"

        # 5. Reverse clarification question auto-arms LISTENING so user can answer without repeating wake word
        bridge.desktop_mic_engine = DesktopMicVoiceEngine(
            stt=type("S2", (), {"speech_probability": lambda *_: 0.0, "transcribe_audio": lambda *a, **k: ""})(),
            on_wake_only=lambda: asyncio.sleep(0),
            on_command=lambda _: asyncio.sleep(0),
            on_barge_in=lambda: asyncio.sleep(0),
            loop=asyncio.get_running_loop(),
        )
        await bridge._speak_text(
            "Which app should I send the message in?",
            emotion_id=5,
            epoch=bridge._turn_epoch,
            expect_reply=True,
        )
        assert bridge.bus.state == "LISTENING"
        assert bridge.desktop_mic_engine.command_listening is True
        bridge._cancel_listen_watchdog()

    asyncio.run(_run_metrics())


def test_consent_callback_no_event_loop_kwarg_and_vision_route_skips_aq_token(monkeypatch) -> None:
    """Ensure Hermes approval callback never hits TypeError on ConsentGate.authorize_sync and skips AQ.* Gemini tokens."""
    from brain.consent_gate import ConsentGate
    import hermes_desktop_harness as hdh

    # 1. Real ConsentGate (no mock) approves click (Tier 2), echo (Tier 1), and blocks rm (Tier 3 without 2FA emitter)
    gate = ConsentGate(shared_secret=b"\x01" * 32)
    cb = hdh._build_consent_approval_callback(hdh.HermesTurnBridgeContext(consent_gate=gate))
    assert cb("computer_use: click", "Allow computer_use to perform click?") == "session"
    assert cb("echo hello", "Print hello") == "once"
    assert cb("Remove-Item -Recurse -Force D:/temp_test_nope", "Delete folder") == "deny"

    # 2. AQ.* Gemini token must NOT be routed to generativelanguage.googleapis.com
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "nvidia")
    monkeypatch.setenv("GEMINI_API_KEY", "AQ.Ab8FAKE_TOKEN_FOR_TEST")
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-fake-test-key")
    route = hdh._resolve_vision_route_from_config()
    assert route["base_url"] == "https://integrate.api.nvidia.com/v1"

    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    route2 = hdh._resolve_vision_route_from_config()
    assert route2["base_url"] == "https://integrate.api.nvidia.com/v1"

    # 3. GROQ_API_KEY takes priority for auxiliary.vision (even when LLM_PROVIDER=nvidia)
    monkeypatch.setenv("LLM_PROVIDER", "nvidia")
    monkeypatch.setenv("GROQ_API_KEY", "gsk_fake_test_key")
    route3 = hdh._resolve_vision_route_from_config()
    assert route3["base_url"] == "https://api.groq.com/openai/v1"
    assert route3["model"] == "qwen/qwen3.8-27b"


def test_persistent_memory_and_segregated_ui_inspector(tmp_path: Path, monkeypatch) -> None:
    """Verify cross-restart redacted memory, segregated UI/DOM/OCR inspection, blockers, and ConsentGate."""
    import json
    from persistent_memory import PersistentMemoryStore, execute_memory_action
    import ui_inspector
    import hermes_desktop_harness as hdh

    # 1. PersistentMemoryStore survives restart (fresh instance) and blocks secrets
    mem_file = tmp_path / "max_memory.json"
    monkeypatch.setenv("LOBO_MEMORY_PATH", str(mem_file))
    store1 = PersistentMemoryStore(mem_file)
    assert store1.set_preference("messaging_app", "whatsapp")["ok"] is True
    assert store1.set_preference("nvidia_api_key", "nvapi-SUPERSECRETKEY123456")["ok"] is False
    assert store1.set_preference("user_password", "hunter2")["ok"] is False
    store1.remember_fact("User prefers Chrome for AI chat tools.")
    store1.append_turn_summary("send hi to sam", "Which app should I use?")

    store2 = PersistentMemoryStore(mem_file)
    assert store2.get_preference("messaging_app")["value"] == "whatsapp"
    block = store2.get_prompt_memory_block()
    assert "messaging_app=whatsapp" in block
    assert "Chrome" in block
    assert "SUPERSECRET" not in block
    assert execute_memory_action({"action": "delete", "key": "messaging_app"}, store2)["deleted"] is True

    # 2. Segregated UI inspector blocker detection & ID assignment
    items = [
        ui_inspector.SegregatedElement("", "buttons", "button", "Sign in", (100, 100), (60, 80, 80, 40), "cdp_dom"),
        ui_inspector.SegregatedElement("", "inputs", "input[password]", "Enter password", (100, 160), (40, 140, 120, 36), "cdp_dom", placeholder="Enter password", meta={"type": "password"}),
        ui_inspector.SegregatedElement("", "text", "OcrText", "Verify you are human", (100, 220), (40, 200, 180, 30), "winrt_ocr"),
    ]
    ui_inspector._assign_ids(items)
    assert [i.id for i in items] == ["B1", "I1", "T1"]
    blockers = ui_inspector._detect_blockers(items)
    assert "login_gate_detected" in blockers
    assert "captcha_detected" in blockers

    # 3. execute_ui_act strictly fails closed when ConsentGate denies
    class _DenyGate:
        def authorize_sync(self, *_a, **_k):
            return type("V", (), {"approved": False, "reason": "denied_by_test"})()

    denied = ui_inspector.execute_ui_act({"action": "click", "x": 10, "y": 10}, consent_gate=_DenyGate())
    assert denied["ok"] is False and denied["blocked"] is True

    # 4. Eager Hermes registration includes all 3 new tools
    hdh.prewarm_hermes_runtime()
    from tools.registry import registry
    import tools.deferral as td
    import tools.toolsets as tts

    for tname in ("lobo_inspect_ui", "lobo_ui_act", "lobo_memory"):
        assert tname in getattr(registry, "_tools", {}), f"{tname} missing from Hermes registry"
        assert tname in getattr(tts, "_HERMES_CORE_TOOLS", ()), f"{tname} missing from core tools"
        assert tname not in getattr(td, "_DEFAULT_DEFERRED_TOOLS", ()), f"{tname} should not be deferred"
    # Verify handler returns valid JSON
    assert json.loads(hdh._handle_lobo_memory({"action": "list"}))["ok"] is True

    # 6. System toggle & LinkedIn commands route to 'agent' (never tool-less 'chat')
    from brain.hermes_agent import classify_prompt_route
    assert classify_prompt_route("turn off the hotspot") == "agent"
    assert classify_prompt_route("enable bluetooth") == "agent"
    assert classify_prompt_route("accept the request in the network of my linkedin page") == "agent"
    assert classify_prompt_route("toggle dark mode") == "agent"

    # 7. History trimming starts cleanly on 'user' boundary & compacts giant old tool outputs
    noisy_hist = [
        {"role": "assistant", "content": "old"},
        {"role": "tool", "content": "x" * 2000},
        {"role": "user", "content": "first clean"},
        {"role": "assistant", "content": "calling tool"},
        {"role": "tool", "content": "y" * 2000},
        {"role": "assistant", "content": "done"},
        {"role": "user", "content": "dangling"},
    ]
    trimmed = hdh._trim_conversation_history(noisy_hist, max_messages=6)
    assert trimmed and trimmed[0]["role"] == "user" and trimmed[0]["content"] == "first clean"
    assert trimmed[-1]["role"] == "assistant"
    assert len(trimmed[2]["content"]) < 700 and "truncated_prior_tool_output" in trimmed[2]["content"]

    # 8. Anti-distraction guard blocks spawning blank chrome_debug when logged-in browser window is already open
    import sys
    import windows_cua_backend as wcb

    if sys.platform == "win32":
        orig_enum_fn = wcb._enum_visible_windows
        try:
            wcb._enum_visible_windows = lambda include_minimized=False: [
                {"window_id": 1, "pid": 100, "app": "chrome.exe", "title": "Messaging | LinkedIn - Google Chrome", "bounds": [0, 0, 1200, 800], "is_foreground": True}
            ]
            blocked = json.loads(hdh._handle_lobo_desktop_media_and_os({"kind": "chrome_debug", "target": "https://www.linkedin.com/messaging/"}))
            assert blocked["ok"] is False and blocked.get("blocked_distraction") is True
            assert "LinkedIn" in blocked.get("already_open_window", "")
        finally:
            wcb._enum_visible_windows = orig_enum_fn

    # 5. Live window enumeration filters cloaked/minimized/tool overlays; inspect_ui handles OCR + widening + locked screen
    from PIL import Image, ImageDraw, ImageFont

    if sys.platform == "win32":
        wins = wcb._enum_visible_windows()
        lower_titles = {str(w.get("title") or "").lower() for w in wins}
        for bad in ("program manager", "nvidia geForce overlay".lower(), "windows input experience"):
            assert bad not in lower_titles, f"Overlay window leaked into _enum_visible_windows: {bad}"

    # Mocked capture with readable font verifies WinRT OCR fusion, widenedSearch, and annotated PNG output
    if sys.platform == "win32":
        img = Image.new("RGB", (900, 320), (255, 255, 255))
        draw = ImageDraw.Draw(img)
        try:
            font = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 28)
        except Exception:
            font = ImageFont.load_default()
        draw.text((40, 40), "Send Message", fill=(0, 0, 0), font=font)
        draw.text((40, 120), "Ask DeepSeek Anything", fill=(0, 0, 0), font=font)
        orig_cap = wcb._capture_screen_region
        orig_enum = wcb._enum_visible_windows
        orig_cdp = ui_inspector._probe_cdp_active_tab
        try:
            wcb._capture_screen_region = lambda _r=None: (img, 0, 0, 900, 320)
            wcb._enum_visible_windows = lambda include_minimized=False: []
            ui_inspector._probe_cdp_active_tab = lambda: (False, None)
            monkeypatch.setattr(ui_inspector, "CAPTURE_OUT_DIR", tmp_path)
            res = ui_inspector.inspect_ui(filter_kind="buttons", query="deepseek", include_image=True, include_dom=False)
            assert res["ok"] is True
            assert res["sources"]["winrt_ocr"] > 0, f"Expected WinRT OCR items, got {res}"
            assert res.get("widenedSearch") is True, f"Expected widenedSearch=True, got {res}"
            assert any("deepseek" in m["label"].lower() for m in res.get("matches", []))
            assert res.get("screenshot_path") and Path(res["screenshot_path"]).exists()

            # Locked/failing screen capture must return screen_locked blocker without crashing
            def _boom(_r=None):
                raise OSError("screen grab failed")

            wcb._capture_screen_region = _boom
            locked = ui_inspector.inspect_ui(filter_kind="summary", include_image=True, include_dom=False)
            assert locked["ok"] is True
            assert "screen_locked" in locked.get("blockers", [])
            assert locked.get("capture_error")
        finally:
            wcb._capture_screen_region = orig_cap
            wcb._enum_visible_windows = orig_enum
            ui_inspector._probe_cdp_active_tab = orig_cdp


def test_compact_desktop_prompt_live_state_and_web_app_fallback(monkeypatch) -> None:
    """Verify compact high-signal desktop prompt, secret-free LIVE state, and app->url fallback."""
    import json
    import harness_tool_bridge as htb
    import hermes_desktop_harness as hdh

    prompt = hdh.HERMES_DESKTOP_EPHEMERAL_PROMPT
    assert len(prompt) < 5000
    for term in (
        "lobo_desktop_media_and_os",
        "lobo_inspect_ui",
        "lobo_ui_act",
        "vision_analyze",
        "execute_code",
        "lobo_esp32_control",
        "lobo_mobile_delegate",
        "lobo_memory",
        "clarify",
        "delegate_task",
        "ConsentGate",
    ):
        assert term in prompt, f"Missing capability in prompt: {term}"

    monkeypatch.setenv("GROQ_API_KEY", "gsk_super_secret_should_never_appear")
    live = hdh._build_live_env_line()
    assert live.startswith("LIVE: ")
    assert "cdp9222=" in live
    assert "vision=groq/" in live
    assert "gsk_super_secret" not in live

    calls: list[tuple[str, dict]] = []

    def _fake_exec(name: str, params: dict, _ctx):
        calls.append((name, dict(params)))
        if name == "desktop_app":
            return {"ok": False, "error": "app not found"}
        if name == "chrome_control":
            return {"ok": True, "url": "https://chatgpt.com"}
        return {"ok": False}

    monkeypatch.setattr(htb, "execute_unified_tool", _fake_exec)
    out = json.loads(hdh._handle_lobo_desktop_media_and_os({"kind": "app", "action": "open", "target": "chatgpt"}))
    assert out["ok"] is True
    assert calls[0][0] == "desktop_app" and calls[0][1].get("app_name") == "chatgpt"
    assert calls[1][0] == "chrome_control" and calls[1][1].get("action") == "open_url"
    assert "STAY in this same browser window" in out.get("note", "")

    agent = hdh.HermesDesktopHarness()._create_agent(
        {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "nvapi-test", "model": "nvidia/nemotron-3.5-super-vl-120b-a12b"},
        lambda *_a: "once",
        None,
    )
    assert agent._api_max_retries == 1
    assert agent._auto_recovery_cycles == 0

    # Verify full mouse primitives & paint/open app aliases without touching real OS cursor
    import brain.desktop_tools as dt
    import ui_inspector

    assert dt.find_app_binary("paint") is not None
    assert dt.find_app_binary("mspaint") is not None
    launched: list[list[str]] = []
    monkeypatch.setattr(dt, "launch_detached", lambda cmd: (launched.append(cmd) or True))
    paint_res = json.loads(dt.desktop_app("open", "paint"))
    assert paint_res["ok"] is True and paint_res["action"] == "launch" and launched

    mouse_events: list[tuple] = []
    if hasattr(ui_inspector, "sys") and ui_inspector.sys.platform == "win32":
        import ctypes
        monkeypatch.setattr(ctypes.windll.user32, "SetCursorPos", lambda x, y: (mouse_events.append(("pos", x, y)) or 1))
        monkeypatch.setattr(ctypes.windll.user32, "mouse_event", lambda f, dx, dy, d, e: mouse_events.append(("ev", f)))
        monkeypatch.setattr(ui_inspector, "_capture_screen_gray_frame", lambda _region=None: ("Paint", "d1", None, (0, 0, 1280, 720)))
        circ = ui_inspector.execute_ui_act({"action": "draw_path", "shape": "circle", "x": 400, "y": 400, "radius": 80})
        assert circ["ok"] is True and circ["action"] == "draw_path"
        assert sum(1 for m in mouse_events if m[0] == "pos") >= 40
        assert ("ev", 0x0002) in mouse_events and ("ev", 0x0004) in mouse_events

        mouse_events.clear()
        md = ui_inspector.execute_ui_act({"action": "mouse_down", "button": "right", "x": 100, "y": 100})
        mu = ui_inspector.execute_ui_act({"action": "mouse_up", "button": "right"})
        assert md["ok"] is True and mu["ok"] is True
        assert ("ev", 0x0008) in mouse_events and ("ev", 0x0010) in mouse_events

    # Verify early 1-failed-tool refusal triggers [TOOL_RETRY] with enable_thinking=True
    think_flags: list[bool] = []
    calls_cnt = {"n": 0}

    class _RetryFakeAgent:
        def __init__(self, **kw):
            think_flags.append(bool(kw.get("enable_thinking", False)))

        def run_conversation(self, prompt_text: str, conversation_history=None):
            calls_cnt["n"] += 1
            if calls_cnt["n"] == 1:
                return {
                    "completed": True,
                    "final_response": "I cannot open Paint — it was blocked.",
                    "messages": [
                        {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "lobo_desktop_media_and_os", "arguments": "{}"}}]},
                        {"role": "tool", "name": "lobo_desktop_media_and_os", "content": '{"ok": false, "error": "not found"}'},
                        {"role": "assistant", "content": "I cannot open Paint — it was blocked."},
                    ],
                }
            return {
                "completed": True,
                "final_response": "Opened Paint and drew a circle.",
                "messages": [
                    {"role": "assistant", "tool_calls": [{"id": "c2", "function": {"name": "lobo_ui_act", "arguments": "{}"}}]},
                    {"role": "tool", "name": "lobo_ui_act", "content": '{"ok": true}'},
                    {"role": "assistant", "content": "Opened Paint and drew a circle."},
                ],
            }

    orig_create = hdh.HermesDesktopHarness._create_agent
    import windows_cua_backend as _wcb_t
    _orig_wcb_enum = _wcb_t._enum_visible_windows
    monkeypatch.setattr(hdh.HermesDesktopHarness, "_create_agent", lambda self, _ep, _cb, _ev, clarify_cb=None, enable_thinking=False: _RetryFakeAgent(enable_thinking=enable_thinking))
    _wcb_t._enum_visible_windows = lambda include_minimized=False: [
        {"window_id": 12, "pid": 2, "app": "mspaint.exe", "title": "Untitled - Paint", "bounds": [0, 0, 1200, 800], "is_foreground": True}
    ]
    try:
        r = hdh.HermesDesktopHarness().run_task(
            "Open Paint and draw a circle",
            endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "nvapi-test", "model": "nvidia/nemotron-3-ultra-550b-a55b"}],
        )
    finally:
        _wcb_t._enum_visible_windows = _orig_wcb_enum
        monkeypatch.setattr(hdh.HermesDesktopHarness, "_create_agent", orig_create)
    # Fast non-reasoning tool calls avoid 11-25s thinking stalls on routine UI & retry turns
    assert r.ok is True and calls_cnt["n"] == 2 and think_flags == [False, False]
    assert "circle" in r.spoken_reply.lower()

    # Verify Groq vision OTPM cap (max_tokens=240 + ultra-concise suffix) + loop_detected breaker
    monkeypatch.setenv("GROQ_API_KEY", "gsk_unit_test_cap")
    import tools.vision_tools as _vt

    hdh.install_lobo_auxiliary_vision_bridge()
    groq_kw = _vt._aux_call_kwargs(
        [{"role": "user", "content": [{"type": "text", "text": "Describe buttons."}]}],
        None,
        30.0,
    )
    assert groq_kw.get("max_tokens") == 240
    assert "ultra-concise" in groq_kw["messages"][0]["content"][0]["text"].lower()

    if hasattr(ui_inspector, "sys") and ui_inspector.sys.platform == "win32":
        import ctypes
        monkeypatch.setattr(ctypes.windll.user32, "SetCursorPos", lambda _x, _y: 1)
        monkeypatch.setattr(ctypes.windll.user32, "mouse_event", lambda *_a: None)
        monkeypatch.setattr(ui_inspector, "_capture_screen_gray_frame", lambda _region=None: ("Paint", "same_digest", None, (0, 0, 1280, 720)))
        with ui_inspector._SNAPSHOT.lock:
            ui_inspector._SNAPSHOT.last_act_key = ("", "")
            ui_inspector._SNAPSHOT.act_nochange_streak = 0
            ui_inspector._SNAPSHOT.global_nochange_streak = 0
        a1 = ui_inspector.execute_ui_act({"action": "hover", "x": 500, "y": 500})
        a2 = ui_inspector.execute_ui_act({"action": "hover", "x": 500, "y": 500})
        assert a1.get("loop_detected") is None
        assert a2.get("loop_detected") is True and "STOP_REPEATING" in a2.get("hint", "")

    # Verify 0-token post-completion verifier rejects fake YouTube 'playing', missing Paint, and all-no-change UI claims
    if hasattr(ui_inspector, "sys") and ui_inspector.sys.platform == "win32":
        import windows_cua_backend as wcb

        orig_wins = wcb._enum_visible_windows
        orig_url = ui_inspector._read_browser_address_bar_url
        try:
            wcb._enum_visible_windows = lambda include_minimized=False: [
                {"window_id": 99, "pid": 1, "app": "chrome.exe", "title": "doomsday trailer - YouTube - Google Chrome", "bounds": [0, 0, 1200, 800], "is_foreground": True}
            ]
            ui_inspector._read_browser_address_bar_url = lambda _h: "https://www.youtube.com/results?search_query=doomsday+trailer"
            ok_yt, rsn_yt, _ = hdh._verify_task_outcome("Open YouTube and play doomsday trailer", "The video is currently playing.", [])
            assert ok_yt is False and "results?search_query" in rsn_yt

            ui_inspector._read_browser_address_bar_url = lambda _h: "https://www.youtube.com/watch?v=abc123"
            ok_yt2, _, _ = hdh._verify_task_outcome("Open YouTube and play doomsday trailer", "The video is currently playing.", [])
            assert ok_yt2 is True

            ok_paint, rsn_paint, _ = hdh._verify_task_outcome("open paint", "Paint is opened.", [])
            assert ok_paint is False and "paint" in rsn_paint.lower()
        finally:
            wcb._enum_visible_windows = orig_wins
            ui_inspector._read_browser_address_bar_url = orig_url

    ok_nc, _, _ = hdh._verify_task_outcome(
        "click settings",
        "Done, clicked settings.",
        [{"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": false}'}],
    )
    assert ok_nc is False


def test_multilingual_telugu_hindi_wake_and_language_sync() -> None:
    """Verify Telugu/Hindi wake-word matching (with Indic combining marks) and BrainBus language_sync."""
    from udp_voice_engine import match_wake_and_extract_command
    from brain.bus import BrainBus

    te_wake = match_wake_and_extract_command("హే మాక్స్ యూట్యూబ్ తెరువు")
    assert te_wake.matched is True and te_wake.matched_via_wake is True
    assert "యూట్యూబ్" in te_wake.command_text

    hi_wake = match_wake_and_extract_command("हे मैक्स क्रोम खोलो")
    assert hi_wake.matched is True and hi_wake.matched_via_wake is True
    assert "क्रोम" in hi_wake.command_text

    seen: list[str] = []
    bus = BrainBus(on_ui_language_change=lambda code: seen.append(code))
    sent_msgs: list[str] = []

    async def _capture_send(payload: str) -> None:
        sent_msgs.append(payload)

    fake_sender = type("_S", (), {"send": lambda _self, payload: _capture_send(payload)})()
    # Unauthenticated/guest sender must be rejected before language_sync takes effect
    asyncio.run(bus._dispatch_ui_message({"type": "language_sync", "language": "te-IN"}, fake_sender))
    assert bus.ui_language == "en" and seen == []
    assert any("4403" in m for m in sent_msgs)

    # Authenticated/loopback owner sender succeeds
    bus._ui_client_roles[fake_sender] = "owner"
    asyncio.run(bus._dispatch_ui_message({"type": "language_sync", "language": "te-IN"}, fake_sender))
    assert bus.ui_language == "te" and seen == ["te"]
    asyncio.run(bus._dispatch_ui_message({"type": "language_sync", "language": "hi-IN"}, fake_sender))
    assert bus.ui_language == "hi" and seen == ["te", "hi"]
    asyncio.run(bus._dispatch_ui_message({"type": "language_sync", "language": "en"}, fake_sender))
    assert bus.ui_language == "en" and seen == ["te", "hi", "en"]


def test_telugu_stt_hotwords_cloud_upgrade_and_orchestrator_prompt(monkeypatch) -> None:
    """Verify Telugu STT skips English hotwords, raises max_new_tokens, upgrades wake+command
    audio via transcribe_indic_cloud (with local Whisper fallback), matches Telugu wake/stop
    variants, initializes RouterContext.language, and injects Telugu Orchestrator rules."""
    import threading
    from brain.stt_whisper import WhisperSTT
    from pc_bridge import PCVoiceIslandBridge
    from udp_voice_engine import UdpVoiceEngine, match_wake_and_extract_command
    import task_orchestrator as to

    # 1. Observed Whisper/Google Telugu wake + stop variants
    for phrase in (
        "హే మార్క్స్ యూట్యూబ్ తెరువు",
        "ఈ మాక్స్ క్రోమ్ ఓపెన్ చేయి",
        "హై మాక్స్ సమయం ఎంత",
        "Hey Mux YouTube Open",
    ):
        m = match_wake_and_extract_command(phrase)
        assert m.matched is True and m.matched_via_wake is True and m.command_text, phrase
    assert match_wake_and_extract_command("ఆపు").is_stop_command is True
    assert match_wake_and_extract_command("ఆగండి").is_stop_command is True

    # 2. WhisperSTT skips English WHISPER_HOTWORDS and raises max_new_tokens for Telugu
    captured_kw: dict[str, object] = {}

    class _FakeModel:
        def transcribe(self, _audio, **kw):
            captured_kw.clear()
            captured_kw.update(kw)
            return ([], None)

    monkeypatch.setenv("WHISPER_HOTWORDS", "Hey Max")
    stt = WhisperSTT.__new__(WhisperSTT)
    stt.language = "te"
    stt.model_size = "large-v3-turbo"
    stt.active_device = "cpu"
    stt._stt_lock = threading.Lock()
    stt._model = _FakeModel()
    stt._whisper_runtime = None
    tone = (np.sin(2.0 * np.pi * 440.0 * np.arange(8000, dtype=np.float32) / 16000.0) * 0.25).astype(np.float32)
    stt.transcribe_audio(tone, skip_vad=True)
    assert "hotwords" not in captured_kw
    assert captured_kw.get("max_new_tokens") == 192
    assert captured_kw.get("language") == "te"

    stt.language = "en"
    stt.transcribe_audio(tone, skip_vad=True)
    assert captured_kw.get("hotwords") == "Hey Max"
    assert captured_kw.get("max_new_tokens") == 64

    # 3. UdpVoiceEngine upgrades idle wake+command audio to Telugu cloud transcript
    #    and uses cloud STT directly during active command listening (with Whisper fallback)
    monkeypatch.setenv("LOBO_INDIC_CLOUD_STT", "1")
    calls: list[str] = []
    commands: list[str] = []

    class _HybridStt:
        language = "te"

        def transcribe_audio(self, _a, *, skip_vad: bool = False) -> str:
            calls.append("whisper")
            return "Hey Mux YouTube Open Chessy"

        def transcribe_indic_cloud(self, _a) -> str:
            calls.append("cloud")
            return "ఈ మాక్స్ యూట్యూబ్ ఓపెన్ చేయి"

    async def _run_engine() -> None:
        loop = asyncio.get_running_loop()

        async def _on_cmd(txt: str) -> None:
            commands.append(txt)

        async def _noop() -> None:
            return None

        eng = UdpVoiceEngine(
            loop=loop,
            stt=_HybridStt(),
            on_wake_only=_noop,
            on_command=_on_cmd,
            on_barge_in=_noop,
        )
        # Idle wake+command: local Whisper first, then cloud upgrade
        ok = eng._finalize_utterance([tone], force_command=False)
        await asyncio.sleep(0.05)
        assert ok is True and calls == ["whisper", "cloud"]
        assert commands[-1] == "యూట్యూబ్ ఓపెన్ చేయి"

        # Active command mode: cloud directly without redundant Whisper call
        calls.clear()
        ok2 = eng._finalize_utterance([tone], force_command=True)
        await asyncio.sleep(0.05)
        assert ok2 is True and calls == ["cloud"]
        assert commands[-1] == "యూట్యూబ్ ఓపెన్ చేయి"
        eng._ctrl_sock.close()

    asyncio.run(_run_engine())

    # 4. Bridge initializes RouterContext.language from whisper_language
    bridge = PCVoiceIslandBridge(whisper_language="te-IN", load_models=False, launch_island=False)
    assert bridge.whisper_language == "te"
    assert bridge.ctx.language == "te"

    # 5. TaskOrchestrator injects explicit Telugu rule in PLAN & REVIEW
    seen_msgs: list[str] = []

    def _fake_orch(msgs, _mt):
        seen_msgs.append(msgs[1]["content"])
        if '"phase": "PLAN"' in msgs[1]["content"]:
            return (
                {
                    "mode": "orchestrated",
                    "plan": ["Open YouTube"],
                    "first_step": {"title": "Open YouTube", "instruction": "Open YouTube in Chrome."},
                },
                "test-orch",
            )
        return (
            {
                "decision": "COMPLETE_TASK",
                "step_verified": True,
                "evidence_summary": "Opened",
                "final_reply": "యూట్యూబ్ తెరిచాను.",
            },
            "test-orch",
        )

    orch = to.TaskOrchestrator(llm_call=_fake_orch, max_steps=2, max_step_retries=0)
    out = orch.run(
        "యూట్యూబ్ ఓపెన్ చేయి",
        endpoints=[],
        cooldowns={},
        execute_step=lambda *_a: {"completed": True, "executed_tools": [], "api_calls": 1, "final_response": "Opened"},
        heuristic_verify=lambda *_a: (True, "", ""),
        vl_verify=lambda *_a: (True, "", ""),
        ui_tool_names=frozenset({"lobo_ui_act"}),
        reply_language="te",
    )
    assert out is not None and out.ok is True
    assert len(seen_msgs) == 2
    assert all("LANGUAGE RULE (Telugu)" in m for m in seen_msgs)


def test_dynamic_batch_ui_compact_and_general_verifier(monkeypatch) -> None:
    """Verify general non-hardcoded batch UI execution, compact element JSON, and strict fake-done verifier."""
    import hermes_desktop_harness as hdh
    import ui_inspector

    # 1. Compact element serialization omits redundant bounds/source keys (smaller tokens for ANY app)
    sample = ui_inspector.SegregatedElement(
        id="B1",
        category="buttons",
        kind="Button",
        label="Submit",
        center=(120, 240),
        bounds=(100, 220, 40, 40),
        source="uia",
        origin="chrome|example.com|page",
    )
    compact = sample.to_compact_dict()
    assert compact["id"] == "B1" and compact["center"] == [120, 240] and compact["origin"] == "chrome|example.com|page"
    assert "bounds" not in compact and "source" not in compact

    # 2. General multi-step batch execution works inside 1 lobo_ui_act tool call
    batch_res = ui_inspector.execute_ui_act(
        {"steps": [{"action": "wait", "wait_ms": 10}, {"action": "wait", "wait_ms": 10}]}
    )
    assert batch_res["ok"] is True and batch_res["action"] == "batch" and batch_res["steps_executed"] == 2

    # 3. Zero-action fake-done rejected for ANY action prompt (not hardcoded to one app/site)
    ok_zero, rsn_zero, _ = hdh._verify_task_outcome(
        "open blender and export my scene",
        "All set, enjoy!",
        [{"tool": "lobo_inspect_ui", "ok": True, "snippet": '{"ok": true}'}],
    )
    assert ok_zero is False and "zero successful state-changing" in rsn_zero.lower()

    # 4. Trailing dead UI clicks must NOT be masked by an earlier screen_changed=true
    ok_trail, _, _ = hdh._verify_task_outcome(
        "click settings",
        "All set, enjoy!",
        [
            {"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": true}'},
            {"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": false}'},
            {"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": false}'},
        ],
    )
    assert ok_trail is False

    # 5. Multilingual fake-done phrasing ("ప్లే అవుతోంది" / "चल रहा है") is caught when browser stays on /results
    if ui_inspector.sys.platform == "win32":
        import windows_cua_backend as wcb

        monkeypatch.setattr(
            wcb,
            "_enum_visible_windows",
            lambda include_minimized=False: [
                {"window_id": 77, "pid": 1, "app": "chrome.exe", "title": "doomsday - YouTube - Google Chrome", "bounds": [0, 0, 1280, 720], "is_foreground": True}
            ],
        )
        monkeypatch.setattr(
            ui_inspector,
            "_read_browser_address_bar_url",
            lambda _h: "https://www.youtube.com/results?search_query=doomsday",
        )
        ok_te, _, _ = hdh._verify_task_outcome("open youtube and play doomsday trailer", "వీడియో ప్లే అవుతోంది", [])
        assert ok_te is False
        ok_hi, _, _ = hdh._verify_task_outcome("open youtube and play doomsday trailer", "वीडियो चल रहा है", [])
        assert ok_hi is False


def test_hermes_degraded_failover_with_prior_tool_history(monkeypatch) -> None:
    """Prior conv_history tool calls must NOT block failover or fake current-turn work on DEGRADED HTTP 400."""
    import hermes_desktop_harness as hdh

    calls: list[str] = []
    harness = hdh.HermesDesktopHarness()
    # Seed prior turn history containing a completed tool call (mimics interrupted previous turn)
    prior_hist = [
        {"role": "user", "content": "open whatsapp"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "old_1", "function": {"name": "lobo_ui_act", "arguments": "{}"}}],
        },
        {"role": "tool", "tool_call_id": "old_1", "name": "lobo_ui_act", "content": '{"ok": true, "screen_changed": true}'},
    ]
    harness._history = list(prior_hist)

    class _FakeAgent:
        def __init__(self, model: str) -> None:
            self.model = model

        def run_conversation(self, prompt: str, conversation_history=None):
            calls.append(self.model)
            if self.model == "dead-550b":
                return {
                    "completed": False,
                    "partial": True,
                    "api_calls": 1,
                    "error": "HTTP 400: DEGRADED function cannot be invoked",
                    "final_response": "",
                    "messages": list(conversation_history or []),
                }
            return {
                "completed": True,
                "api_calls": 1,
                "error": "",
                "final_response": "Done from healthy fallback.",
                "messages": list(conversation_history or []) + [
                    {"role": "user", "content": prompt},
                    {"role": "assistant", "content": "Done from healthy fallback."},
                ],
            }

    monkeypatch.setattr(harness, "_create_agent", lambda ep, *_a, **_kw: _FakeAgent(ep["model"]))
    eps = [
        {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "dead-550b"},
        {"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "qwen/qwen4-35b-a3b"},
    ]
    res1 = harness.run_task("summarize system status", endpoints=eps)
    assert res1.ok is True and res1.model == "qwen/qwen4-35b-a3b"
    assert calls == ["dead-550b", "qwen/qwen4-35b-a3b"]

    # Second turn must skip dead-550b immediately via 180s cooldown
    calls.clear()
    res2 = harness.run_task("check cpu usage", endpoints=eps)
    assert res2.ok is True and res2.model == "qwen/qwen4-35b-a3b"
    assert calls == ["qwen/qwen4-35b-a3b"]


def test_550b_primary_order_and_vl_post_completion_verifier(monkeypatch) -> None:
    """550B stays primary with fast healthy fallbacks, and VL confirms real UI completion before returning ok."""
    import io
    import json
    import urllib.error
    import urllib.request
    import brain_router
    import hermes_desktop_harness as hdh

    # 1. Endpoint order: 550b first, fast healthy 120b-vl & 30b-lightning ahead of stalling qwen4-35b-a3b
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-unit-test")
    monkeypatch.delenv("NVIDIA_MODEL", raising=False)
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    h_nv = [e["model"] for e in hdh.resolve_hermes_endpoints() if e.get("provider") == "nvidia"]
    assert h_nv == [
        "nvidia/nemotron-3.5-super-vl-120b-a12b",
        "nvidia/nemotron-3-ultra-550b-a55b",
        "nvidia/nemotron-3.5-lightning-30b-a3b",
        "qwen/qwen4-35b-a3b",
    ]
    br = brain_router.PCBrainRouter(brain_router.RouterContext())
    br_nv = [e["model"] for e in br._resolve_llm_endpoints() if e.get("provider") == "nvidia"]
    assert br_nv == h_nv

    # 2. VL JSON verdict parser handles <think> and fenced JSON
    assert hdh._parse_vl_verify_verdict('<think>checking</think>```json\n{"done": false, "reason": "canvas is blank"}\n```') == (
        False,
        "canvas is blank",
    )
    assert hdh._parse_vl_verify_verdict('{"done": true, "reason": "circle visible"}') == (True, "circle visible")
    assert hdh._parse_vl_verify_verdict("not json") is None

    # 3. VL rejects fake UI completion and triggers retry until VL confirms done
    hdh._GLOBAL_VL_VERIFY_COOLDOWNS.clear()
    monkeypatch.setenv("GROQ_API_KEY", "gsk-unit-test-vl")
    monkeypatch.setenv("LOBO_VL_VERIFY_ENABLED", "1")
    monkeypatch.setattr(hdh, "_capture_vl_verify_snapshot", lambda _p: ("data:image/jpeg;base64,AA==", "Paint", ""))
    started: list[bool] = []
    verdicts = iter([
        {"choices": [{"message": {"content": '{"done": false, "reason": "Paint canvas is still blank"}'}}]},
        {"choices": [{"message": {"content": '{"done": true, "reason": "Circle is drawn on canvas"}'}}]},
    ])

    class _FakeResp:
        def __init__(self, body: dict) -> None:
            self._buf = io.BytesIO(json.dumps(body).encode("utf-8"))

        def read(self) -> bytes:
            return self._buf.read()

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

    seen_urls: list[str] = []

    def _fake_urlopen(req, timeout=8.0):
        seen_urls.append(req.full_url)
        return _FakeResp(next(verdicts))

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    # Non-UI tool skips VL and does not fire on_start
    ok_cli, _, _ = hdh._vl_verify_task_outcome(
        "check files",
        "Done, checked files.",
        [{"tool": "lobo_find_largest_files", "ok": True, "snippet": "{}"}],
        on_start=lambda: started.append(True),
    )
    assert ok_cli is True and started == [] and seen_urls == []

    # UI tool calls Groq VL first and rejects blank Paint canvas
    ui_tools = [{"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": true}'}]
    ok1, rsn1, hon1 = hdh._vl_verify_task_outcome(
        "draw a circle in paint",
        "Done, drew a circle in Paint.",
        ui_tools,
        on_start=lambda: started.append(True),
    )
    assert ok1 is False and "blank" in rsn1.lower() and "blank" in hon1.lower()
    assert started == [True] and "integrate.api.nvidia.com" in seen_urls[0]

    # Second VL call confirms completion
    ok2, _, _ = hdh._vl_verify_task_outcome("draw a circle in paint", "Done, drew a circle in Paint.", ui_tools)
    assert ok2 is True

    # 4. VL HTTP 429 fails neutral and sets cooldown (no crash / no false failure)
    hdh._GLOBAL_VL_VERIFY_COOLDOWNS.clear()
    err_429 = urllib.error.HTTPError("https://api.groq.com/openai/v1/chat/completions", 429, "Too Many Requests", {"Retry-After": "45"}, io.BytesIO(b"{}"))
    monkeypatch.setattr(urllib.request, "urlopen", lambda _req, timeout=8.0: (_ for _ in ()).throw(err_429))
    ok_err, _, _ = hdh._vl_verify_task_outcome("click settings", "Done, clicked settings.", ui_tools)
    assert ok_err is True
    assert any("groq.com" in k[0] for k in hdh._GLOBAL_VL_VERIFY_COOLDOWNS)
    hdh._GLOBAL_VL_VERIFY_COOLDOWNS.clear()

    # 5. Detailed diagnostic verifier parser & UI structure attachment on failure
    diag = hdh._parse_vl_verifier_report(
        '```json\n{"done": false, "reason": "Canvas is blank", '
        '"screen_layout": "Top ribbon shows Shapes; center white canvas is empty", '
        '"visible_evidence": "Cursor rests in center with no stroke", '
        '"likely_root_cause": "Cursor moved without mouse_down press-hold-drag-release", '
        '"recommended_fix": "Click Oval button B12, then drag across canvas"}\n```'
    )
    assert diag is not None and diag["done"] is False
    assert "mouse_down" in diag["likely_root_cause"] and "B12" in diag["recommended_fix"]
    monkeypatch.setattr(hdh, "_capture_verifier_ui_structure", lambda: {"app": "mspaint.exe", "buttons": [{"id": "B12", "label": "Oval", "center": [420, 96]}]})
    verdicts_d = iter([{"choices": [{"message": {"content": '{"done": false, "reason": "No circle", "screen_layout": "Paint ribbon + blank canvas", "likely_root_cause": "Only hovered without dragging", "recommended_fix": "Use drag/draw_path"}'}}]}])
    monkeypatch.setattr(urllib.request, "urlopen", lambda _req, timeout=9.0: _FakeResp(next(verdicts_d)))
    d_rep = hdh._vl_verify_detailed("draw circle", "Drew circle.", ui_tools)
    assert d_rep["role"] == "verifier" and d_rep["checked"] is True and d_rep["done"] is False
    assert d_rep["ui_structure"]["buttons"][0]["id"] == "B12"
    assert "hovered" in d_rep["likely_root_cause"].lower()


def test_two_way_adaptive_orchestrator_plan_retry_vl_and_direct_mode(monkeypatch) -> None:
    """Verify Orchestrator <-> Hermes <-> Diagnostic Verifier triad: queue planning,
    method priority (cli/script/ui_gui), rich verifier diagnostics -> root-cause audit
    -> pin-to-pin overcoming prompt, late COMPLETE_TASK recovery review, direct fast-pass,
    clarify passthrough, retry caps, and graceful fallback when orchestrator LLM fails."""
    import json
    import hermes_desktop_harness as hdh
    import task_orchestrator as to

    # 1. Resilient JSON parser + prompt parity (all tools, method priority, full mouse mechanics)
    assert to._parse_json_object('<think>x</think>```json\n{"mode":"direct"}\n```') == {"mode": "direct"}
    assert to._parse_json_object('Sure! {"decision": "NEXT_STEP"} done') == {"decision": "NEXT_STEP"}
    assert to._parse_json_object("garbage") is None
    for _tok in (
        "target='<https://...>'",
        "computer_use",
        "delegate_task",
        "skills_list",
        "skill_view",
        "skill_manage",
        "tool_search",
        "tool_describe",
        "tool_call",
        "cronjob_manage",
        "todo_list",
        "video_analyze",
        "process_manage",
        "session_search",
        "native_api",
        "cli",
        "script",
        "ui_gui",
        "mouse_down",
        "mouse_up",
        "drag",
        "draw_path",
        "double_click",
        "hover",
        "VERIFIER-FAILURE RECOVERY",
    ):
        assert _tok in to.ORCHESTRATOR_SYSTEM_PROMPT, f"missing {_tok} in ORCHESTRATOR_SYSTEM_PROMPT"

    # 2. Multi-step triad flow: Verifier rejects step 2 with rich pin-to-pin screen report ->
    #    Orchestrator performs root-cause audit & emits overcoming RETRY_EXTEND -> VL approves -> COMPLETE_TASK
    emitted: list[dict] = []
    seen_briefs: list[str] = []
    orch_calls: list[dict] = []
    orch_script = iter([
        # PLAN
        {
            "mode": "orchestrated",
            "plan": ["Open canvas app", "Draw shape on canvas"],
            "first_step": {
                "title": "Open Paint",
                "execution_method": "native_api",
                "instruction": "Call lobo_desktop_media_and_os(kind='app', action='launch', app_name='mspaint').",
                "preferred_tools": ["lobo_desktop_media_and_os"],
                "success_criteria": "Paint window is foreground",
                "needs_vl_check": False,
                "max_iterations": 4,
            },
        },
        # REVIEW step 1 -> NEXT_STEP step 2
        {
            "decision": "NEXT_STEP",
            "step_verified": True,
            "evidence_summary": "Paint opened.",
            "updated_plan": ["Open canvas app", "Draw shape on canvas"],
            "next_step": {
                "title": "Draw circle",
                "execution_method": "ui_gui",
                "instruction": "Inspect Paint buttons, click oval shape, drag on canvas center.",
                "preferred_tools": ["lobo_inspect_ui", "lobo_ui_act"],
                "success_criteria": "Visible circle on Paint canvas",
                "needs_vl_check": True,
                "max_iterations": 6,
            },
        },
        # REVIEW step 2 attempt 1 (even if model wrongly asks COMPLETE_TASK, hard VL gate + verifier_report override to RETRY_EXTEND!)
        {
            "decision": "COMPLETE_TASK",
            "step_verified": True,
            "evidence_summary": "Model thought it drew circle.",
            "root_cause_analysis": "Cursor only moved/hovered without holding left mouse button.",
            "mechanic_audit": "Used plain hover/move instead of press-hold-drag-release (draw_path/drag).",
            "overcoming_plan": "Click Oval button B12, then call draw_path(shape='circle', x=600, y=420, radius=90).",
            "next_step": {
                "title": "Draw circle with drag",
                "execution_method": "ui_gui",
                "instruction": "Click Oval B12, then execute lobo_ui_act(action='draw_path', shape='circle', x=600, y=420, radius=90).",
                "preferred_tools": ["lobo_ui_act"],
                "success_criteria": "Circle visibly drawn on canvas",
                "needs_vl_check": True,
                "max_iterations": 6,
            },
            "final_reply": "I drew a circle in Paint.",
        },
        # REVIEW step 2 attempt 2 (VL confirms done -> COMPLETE_TASK)
        {
            "decision": "COMPLETE_TASK",
            "step_verified": True,
            "evidence_summary": "VL confirmed visible circle.",
            "final_reply": "Opened Paint and drew a circle.",
        },
    ])

    def _fake_orch_llm(messages, _max_tokens):
        orch_calls.append(json.loads(messages[1]["content"].split("\n\nReturn ONLY JSON")[0]))
        return next(orch_script), "nvidia/nemotron-3-ultra-550b-a55b"

    exec_turn = {"n": 0}

    def _fake_agent_factory(**_kw):
        class _ExecAgent:
            def run_conversation(self, prompt: str, conversation_history=None):
                seen_briefs.append(prompt)
                assert conversation_history == []  # Lean fresh context per step!
                exec_turn["n"] += 1
                if exec_turn["n"] == 1:
                    return {
                        "completed": True,
                        "api_calls": 1,
                        "final_response": "Launched Paint.",
                        "messages": [
                            {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "lobo_desktop_media_and_os"}}]},
                            {"role": "tool", "tool_call_id": "c1", "name": "lobo_desktop_media_and_os", "content": '{"ok": true}'},
                        ],
                    }
                return {
                    "completed": True,
                    "api_calls": 2,
                    "final_response": "Drew a circle in Paint.",
                    "messages": [
                        {"role": "assistant", "tool_calls": [{"id": "c2", "function": {"name": "lobo_ui_act"}}]},
                        {"role": "tool", "tool_call_id": "c2", "name": "lobo_ui_act", "content": '{"ok": true, "screen_changed": true}'},
                    ],
                }
        return _ExecAgent()

    vl_reports = iter([
        {
            "role": "verifier",
            "checked": True,
            "done": False,
            "model": "qwen/qwen3.8-27b",
            "reason": "Paint canvas is completely blank",
            "screen_layout": "Top ribbon shows Shapes with Oval B12; center white canvas empty",
            "visible_evidence": "Cursor at (600,420) but zero ink drawn",
            "likely_root_cause": "Mouse moved without mouse_down press-hold-drag-release",
            "recommended_fix": "Click B12 Oval, then drag/draw_path on canvas",
            "ui_structure": {"app": "mspaint.exe", "buttons": [{"id": "B12", "label": "Oval", "center": [420, 96]}]},
            "honest_reply": "Could not confirm circle.",
        },
        {
            "role": "verifier",
            "checked": True,
            "done": True,
            "model": "qwen/qwen3.8-27b",
            "reason": "Visible circle on Paint canvas",
            "screen_layout": "",
            "visible_evidence": "",
            "likely_root_cause": "",
            "recommended_fix": "",
            "ui_structure": {},
            "honest_reply": "",
        },
    ])
    monkeypatch.setattr(hdh, "_vl_verify_detailed", lambda *_a, **_kw: next(vl_reports))
    monkeypatch.setattr(hdh, "_verify_task_outcome", lambda *_a, **_kw: (True, "", ""))
    monkeypatch.setattr(to, "_capture_live_window_state", lambda: {"app": "mspaint.exe", "title": "Untitled - Paint", "url": "", "open_count": 1})

    harness = hdh.HermesDesktopHarness(
        context=hdh.HermesTurnBridgeContext(step_observer=lambda ev: emitted.append(ev)),
        agent_factory=_fake_agent_factory,
        orchestrator_llm=_fake_orch_llm,
    )
    res = harness.run_task(
        "Open Paint and draw a circle",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "nv-test", "model": "nvidia/nemotron-3-ultra-550b-a55b"}],
        orchestrate=True,
    )
    assert res.ok is True and res.orchestrated is True
    assert res.orchestrator_model == "nvidia/nemotron-3-ultra-550b-a55b"
    assert exec_turn["n"] == 3  # step 1, step 2 attempt 1 (VL rejected!), step 2 attempt 2 (VL approved!)
    assert "ORCHESTRATOR_STEP 1/2" in seen_briefs[0] and "METHOD=native_api" in seen_briefs[0]
    assert "ORCHESTRATOR_STEP 2/2 | EXECUTE" in seen_briefs[1] and "METHOD=ui_gui" in seen_briefs[1]
    assert "ORCHESTRATOR_STEP 2/2 | RETRY/EXTENSION attempt 2" in seen_briefs[2]
    assert "[VERIFIER_DIAGNOSIS]" in seen_briefs[2] and "holding left mouse button" in seen_briefs[2] and "press-hold-drag-release" in seen_briefs[2] and "B12" in seen_briefs[2]
    assert "VERIFIER AGENT REPORTED NOT COMPLETED" in orch_calls[2]["verifier_message"]
    assert orch_calls[2]["step_report"]["verifier_report"]["ui_structure"]["buttons"][0]["id"] == "B12"
    assert orch_calls[2]["step_report"]["vl_verify"]["done"] is False
    assert orch_calls[3]["step_report"]["vl_verify"]["done"] is True
    assert "press-hold-drag-release" in res.step_results[1]["mechanic_audit"]
    assert res.to_dict()["orchestrated"] is True and len(res.step_results) == 3
    kinds = [e["kind"] for e in emitted]
    assert "orch_plan" in kinds and "orch_step" in kinds and "orch_review" in kinds and "orch_complete" in kinds

    # 3. Direct fast-pass runs 1 executor call and ZERO extra orchestrator review calls
    direct_calls = {"orch": 0, "exec": 0}

    def _direct_orch(_msgs, _max_t):
        direct_calls["orch"] += 1
        return (
            {
                "mode": "direct",
                "plan": ["Check battery"],
                "first_step": {
                    "title": "Check battery",
                    "execution_method": "native_api",
                    "instruction": "Call lobo_desktop_media_and_os(kind='power', action='status').",
                    "preferred_tools": ["lobo_desktop_media_and_os"],
                    "success_criteria": "Battery percent returned",
                    "needs_vl_check": False,
                },
            },
            "direct-550b",
        )

    def _direct_agent(**_kw):
        class _A:
            def run_conversation(self, _p, conversation_history=None):
                direct_calls["exec"] += 1
                return {"completed": True, "api_calls": 1, "final_response": "Battery is at 82%.", "messages": []}
        return _A()

    h_direct = hdh.HermesDesktopHarness(agent_factory=_direct_agent, orchestrator_llm=_direct_orch)
    r_direct = h_direct.run_task(
        "check battery",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        orchestrate=True,
    )
    assert r_direct.ok is True and direct_calls == {"orch": 1, "exec": 1}

    # 4. Graceful fallback when orchestrator LLM returns None (runs classic single-pass Hermes)
    monkeypatch.setattr(hdh, "_vl_verify_detailed", lambda *_a, **_kw: {"role": "verifier", "checked": False, "done": None})
    monkeypatch.setattr(hdh, "_vl_verify_task_outcome", lambda *_a, **_kw: (True, "", ""))
    h_fb = hdh.HermesDesktopHarness(agent_factory=_direct_agent, orchestrator_llm=lambda *_a: (None, ""))
    r_fb = h_fb.run_task(
        "check battery",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        orchestrate=True,
    )
    assert r_fb.ok is True and r_fb.orchestrated is False

    # 5. Clarify is routed through Orchestrator REVIEW first (only bubbles ASK_USER if Orchestrator agrees)
    clarify_orch = {"n": 0}

    def _clarify_orch(msgs, _max_t):
        clarify_orch["n"] += 1
        if clarify_orch["n"] == 1:
            return (
                {
                    "mode": "orchestrated",
                    "plan": ["Pick app", "Send message"],
                    "first_step": {"title": "Pick app", "instruction": "Ask user which app if ambiguous.", "needs_vl_check": False},
                },
                "m-orch",
            )
        body = json.loads(msgs[1]["content"].split("\n\nReturn ONLY JSON")[0])
        assert body["step_report"]["hermes_clarify_request"][0]["question"] == "Send on WhatsApp or Telegram?"
        return (
            {
                "decision": "ASK_USER",
                "step_verified": False,
                "evidence_summary": "Missing user app preference.",
                "final_reply": "Send on WhatsApp or Telegram?",
            },
            "m-orch",
        )

    def _clarify_agent(**kw):
        cb = kw.get("clarify_callback")

        class _C:
            def run_conversation(self, _p, conversation_history=None):
                if cb:
                    cb([{"question": "Send on WhatsApp or Telegram?"}])
                return {"completed": True, "api_calls": 1, "final_response": "Send on WhatsApp or Telegram?", "messages": []}
        return _C()

    h_cl = hdh.HermesDesktopHarness(agent_factory=_clarify_agent, orchestrator_llm=_clarify_orch)
    r_cl = h_cl.run_task(
        "message mom hi",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        orchestrate=True,
    )
    assert r_cl.needs_clarification is True and clarify_orch["n"] == 2
    assert "WhatsApp" in r_cl.spoken_reply

    # 6. Retry cap prevents infinite RETRY_EXTEND loop
    cap_orch = to.TaskOrchestrator(
        llm_call=lambda msgs, _mt: (
            (
                {"mode": "orchestrated", "plan": ["Do step"], "first_step": {"title": "Do step", "instruction": "Try X"}}
                if '"phase": "PLAN"' in msgs[1]["content"]
                else {"decision": "RETRY_EXTEND", "step_verified": False, "evidence_summary": "still missing", "next_step": {"title": "Do step", "instruction": "Try Y"}}
            ),
            "cap-model",
        ),
        max_steps=8,
        max_step_retries=1,
    )
    cap_execs = {"n": 0}
    cap_out = cap_orch.run(
        "hard task",
        endpoints=[],
        cooldowns={},
        execute_step=lambda *_a: (cap_execs.__setitem__("n", cap_execs["n"] + 1) or {"completed": True, "executed_tools": [], "api_calls": 1, "final_response": "incomplete"}),
        heuristic_verify=lambda *_a: (True, "", ""),
        vl_verify=lambda *_a: (True, "", ""),
        ui_tool_names=hdh._UI_VERIFY_TOOLS,
        live_window_fn=lambda: {"app": "", "title": "", "url": ""},
    )
    assert cap_out is not None and cap_out.ok is False and cap_execs["n"] == 2  # 1 initial + 1 retry max

    # 7. Early COMPLETE_TASK with unverified heuristic still gets blocked by hard gate
    early_orch = to.TaskOrchestrator(
        llm_call=lambda msgs, _mt: (
            (
                {"mode": "orchestrated", "plan": ["Step 1", "Step 2"], "first_step": {"title": "Search", "instruction": "Search item"}}
                if '"phase": "PLAN"' in msgs[1]["content"]
                else {"decision": "COMPLETE_TASK", "step_verified": True, "evidence_summary": "looks done", "final_reply": "Playing now!"}
            ),
            "early-model",
        ),
        max_steps=4,
        max_step_retries=0,
    )
    early_out = early_orch.run(
        "open and play video",
        endpoints=[],
        cooldowns={},
        execute_step=lambda *_a: {"completed": True, "executed_tools": [{"tool": "lobo_ui_act", "ok": True, "snippet": "{}"}], "api_calls": 1, "final_response": "Playing now!"},
        heuristic_verify=lambda *_a: (False, "Still on search-results page", "Still on search results."),
        vl_verify=lambda *_a: (True, "", ""),
        ui_tool_names=hdh._UI_VERIFY_TOOLS,
        live_window_fn=lambda: {"app": "chrome.exe", "title": "Search", "url": "https://example.com/results?q=test"},
    )
    assert early_out is not None and early_out.ok is False and "search" in early_out.final_response.lower()


def test_orchestrator_p0_p1_p2_hardening(monkeypatch) -> None:
    """Verify all P0-P2 hardening fixes: safe execute_code AST gate, sanitized tool args,
    strict direct fast-pass, CLI-blocked programmatic method pivot, live UI attach on failure,
    Orchestrator-first clarify resolution, PLAN live_window+CDP context, and Worker Mode prompt."""
    import json
    import sys
    from pathlib import Path
    import hermes_desktop_harness as hdh
    import task_orchestrator as to

    brain_dir = str(Path(__file__).resolve().parents[2] / "agentic-mode")
    if brain_dir not in sys.path:
        sys.path.insert(0, brain_dir)
    from brain.consent_gate import RiskTier, classify_tool_call

    # 1. Fail-closed AST classifier for execute_code
    t_safe, _ = classify_tool_call("execute_code", {"code": "import math, json\nprint(json.dumps({'x': math.sqrt(144)}))"})
    assert t_safe == RiskTier.TIER_2_WORKFLOW
    for bad_code in (
        "import os\nos.listdir('.')",
        "import subprocess\nsubprocess.run(['dir'])",
        "import requests\nrequests.get('https://example.com')",
        "open('x.txt', 'w').write('hi')",
        "getattr(1, '__class__')",
        "from pathlib import Path\nPath('a').write_text('x')",
        "from io import FileIO\nFileIO('a')",
        "def broken(:",
        "",
    ):
        tier, _ = classify_tool_call("execute_code", {"code": bad_code})
        assert tier == RiskTier.TIER_3_2FA_REQUIRED, f"Expected Tier-3 for {bad_code!r}, got {tier}"

    # 2. _extract_executed_tools captures compact operational args and redacts secrets
    extracted = hdh._extract_executed_tools([
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "t1",
                    "function": {
                        "name": "terminal",
                        "arguments": json.dumps({"command": "echo nvapi-1234567890abcdef and gsk_secret987654", "api_key": "must_drop"}),
                    },
                },
                {
                    "id": "t2",
                    "function": {
                        "name": "lobo_ui_act",
                        "arguments": {"action": "drag", "from_x": 100, "from_y": 200, "to_x": 300, "to_y": 400},
                    },
                },
            ],
        },
        {"role": "tool", "tool_call_id": "t1", "name": "terminal", "content": '{"ok": false, "error": "BLOCKED: ConsentGate"}'},
        {"role": "tool", "tool_call_id": "t2", "name": "lobo_ui_act", "content": '{"ok": true}'},
    ])
    assert "args" in extracted[0] and "api_key" not in extracted[0]["args"]
    assert "nvapi-" not in extracted[0]["args"]["command"] and "gsk_" not in extracted[0]["args"]["command"]
    assert "<redacted>" in extracted[0]["args"]["command"]
    assert extracted[1]["args"]["action"] == "drag" and extracted[1]["args"]["to_x"] == 300

    # 3. Direct fast-pass MUST NOT exit on refusal/zero-tool failure -> escalates to REVIEW with ui_structure + PLAN live_window+CDP
    seen_payloads: list[dict] = []
    seen_briefs: list[str] = []
    script_iter = iter([
        {
            "mode": "direct",
            "plan": ["Open app"],
            "first_step": {
                "title": "Launch app via CLI",
                "execution_method": "cli",
                "instruction": "Run start app via terminal.",
                "preferred_tools": ["terminal"],
                "success_criteria": "App open",
            },
        },
        # REVIEW sees blocked_methods=['cli'] + ui_structure + args, tries returning cli again -> code forces pivot!
        {
            "decision": "RETRY_EXTEND",
            "step_verified": False,
            "evidence_summary": "CLI blocked by ConsentGate.",
            "next_step": {
                "title": "Open app fallback",
                "execution_method": "cli",
                "instruction": "Try terminal again.",
                "preferred_tools": ["terminal"],
            },
        },
        {
            "decision": "COMPLETE_TASK",
            "step_verified": True,
            "evidence_summary": "Opened via native_api.",
            "final_reply": "App is now open.",
        },
    ])
    exec_n = {"n": 0}

    def _exec_fn(brief, spec, _idx, _att):
        seen_briefs.append(brief)
        exec_n["n"] += 1
        if exec_n["n"] == 1:
            return {
                "completed": True,
                "api_calls": 1,
                "final_response": "I could not run that command because it was blocked.",
                "executed_tools": extracted[:1],
                "zero_tool_refusal": False,
                "needs_clarification": False,
                "clarify_questions": [],
            }
        assert spec.execution_method != "cli"
        return {
            "completed": True,
            "api_calls": 1,
            "final_response": "Launched app cleanly.",
            "executed_tools": [{"tool": "lobo_desktop_media_and_os", "ok": True, "snippet": '{"ok": true}', "args": {"kind": "app", "action": "launch"}}],
            "zero_tool_refusal": False,
            "needs_clarification": False,
            "clarify_questions": [],
        }

    orch = to.TaskOrchestrator(
        llm_call=lambda msgs, _mt: (seen_payloads.append(json.loads(msgs[1]["content"].split("\n\nReturn ONLY JSON")[0])) or (next(script_iter), "test-orch")),
        max_steps=4,
        max_step_retries=2,
        max_total_execs=8,
    )
    out = orch.run(
        "open notepad",
        endpoints=[],
        cooldowns={},
        execute_step=_exec_fn,
        heuristic_verify=lambda *_a: (True, "", ""),
        vl_verify=lambda *_a: (True, "", ""),
        ui_tool_names=hdh._UI_VERIFY_TOOLS,
        capture_ui_structure=lambda: {"app": "explorer.exe", "buttons": [{"id": "B1", "label": "Start", "center": [20, 1050]}]},
        live_window_fn=lambda: {"app": "chrome.exe", "title": "Docs", "url": "https://example.com", "open_count": 2},
        cdp_open_fn=lambda: True,
    )
    assert out is not None and out.ok is True and exec_n["n"] == 2
    assert seen_payloads[0]["live_window_before"]["url"] == "https://example.com"
    assert seen_payloads[0]["cdp_available"] is True
    assert "cli" in seen_payloads[1]["blocked_methods"]
    assert seen_payloads[1]["step_report"]["verifier_report"]["ui_structure"]["buttons"][0]["id"] == "B1"
    assert "args" in seen_payloads[1]["step_report"]["executed_tools"][0]
    assert "[METHOD_PIVOT_REQUIRED]" in seen_briefs[1] and "`cli` is blocked/exhausted" in seen_briefs[1]

    # 4. Technical clarify resolved by Orchestrator internally (never dumped on user!)
    cl_calls = {"n": 0}
    cl_script = iter([
        {"mode": "orchestrated", "plan": ["Finish task"], "first_step": {"title": "Do work", "execution_method": "ui_gui", "instruction": "Do work"}},
        {"decision": "RETRY_EXTEND", "step_verified": False, "evidence_summary": "Not a user decision", "next_step": {"title": "Do work", "execution_method": "script", "instruction": "Use execute_code instead."}},
        {"decision": "COMPLETE_TASK", "step_verified": True, "evidence_summary": "Done via script.", "final_reply": "Finished cleanly."},
    ])
    cl_orch = to.TaskOrchestrator(
        llm_call=lambda _m, _mt: (next(cl_script), "test-orch"),
        max_steps=4,
        max_step_retries=2,
    )
    cl_out = cl_orch.run(
        "calculate totals",
        endpoints=[],
        cooldowns={},
        execute_step=lambda *_a: (
            cl_calls.__setitem__("n", cl_calls["n"] + 1)
            or (
                {"completed": True, "api_calls": 1, "final_response": "Should I use UI or Python?", "executed_tools": [], "needs_clarification": True, "clarify_questions": [{"question": "UI or Python?"}]}
                if cl_calls["n"] == 1
                else {"completed": True, "api_calls": 1, "final_response": "Total is 42.", "executed_tools": [{"tool": "execute_code", "ok": True, "snippet": "42"}], "needs_clarification": False, "clarify_questions": []}
            )
        ),
        heuristic_verify=lambda *_a: (True, "", ""),
        vl_verify=lambda *_a: (True, "", ""),
        ui_tool_names=hdh._UI_VERIFY_TOOLS,
        live_window_fn=lambda: {"app": "", "title": "", "url": ""},
        cdp_open_fn=lambda: False,
    )
    assert cl_out is not None and cl_out.ok is True and cl_out.needs_clarification is False and cl_calls["n"] == 2

    # 5. Worker Mode addendum exists & prompt reflects task-aware routing
    assert "ORCHESTRATOR WORKER MODE" in hdh._ORCH_WORKER_ADDENDUM
    assert "TASK-TO-METHOD ROUTING" in to.ORCHESTRATOR_SYSTEM_PROMPT
    assert "blocked_methods" in to.ORCHESTRATOR_SYSTEM_PROMPT
    assert "NO `status`!" in to.ORCHESTRATOR_SYSTEM_PROMPT
    assert "UI_GUI DISCIPLINE" in to.ORCHESTRATOR_SYSTEM_PROMPT
    assert orch.max_total_execs == 8

    # 6. Cancel-aware call_orchestrator_llm aborts immediately when cancel_event is already set
    import threading
    ev_c = threading.Event()
    ev_c.set()
    res_c, mod_c = to.call_orchestrator_llm(
        [{"provider": "nvidia", "base_url": "http://127.0.0.1:9/v1", "api_key": "x", "model": "m"}],
        [{"role": "user", "content": "hi"}],
        cooldowns={},
        cancel_event=ev_c,
    )
    assert res_c is None and mod_c == ""

    # 7. pc_bridge._on_command ignores identical command while active route task is running
    import asyncio
    import pc_bridge as pb

    fake_bridge = object.__new__(pb.PCVoiceIslandBridge)
    fake_bridge._turn_epoch = 1
    fake_bridge._last_cmd_norm = "open chrome"
    fake_bridge._last_cmd_ts = __import__("time").monotonic()

    class _RunningTask:
        def done(self) -> bool:
            return False

    fake_bridge._route_task = _RunningTask()
    asyncio.run(fake_bridge._on_command("  Open   Chrome  "))
    assert fake_bridge._turn_epoch == 1  # Not superseded or cancelled!


def test_orchestrator_adaptive_delta_artifacts_and_failed_vl() -> None:
    """Verify execution_delta, step_artifacts, fuller inspect snippets, and VL diagnosis on stalled UI steps."""
    import json
    import hermes_desktop_harness as hdh
    import task_orchestrator as to

    # 1. _extract_executed_tools keeps up to 950 chars for lobo_inspect_ui + extracts signals
    long_inspect = json.dumps({"ok": True, "url_after": "https://example.com/app", "elements": "B1 [120,240] Save " * 60})
    extracted = hdh._extract_executed_tools([
        {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "lobo_inspect_ui", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "name": "lobo_inspect_ui", "content": long_inspect},
        {"role": "assistant", "tool_calls": [{"id": "c2", "function": {"name": "lobo_ui_act", "arguments": '{"action":"click"}'}}]},
        {"role": "tool", "tool_call_id": "c2", "name": "lobo_ui_act", "content": json.dumps({"ok": True, "screen_changed": True, "loop_detected": False})},
    ])
    assert len(extracted[0]["snippet"]) > 600
    assert extracted[0]["signals"]["url_after"] == "https://example.com/app"
    assert extracted[1]["signals"]["screen_changed"] is True

    # 2. Stalled UI step (max_iterations, progress_made=True) triggers diagnostic VL, keeps ui_gui unblocked,
    #    and carries discovered step_artifacts directly into Step 2 brief!
    seen_payloads: list[dict] = []
    seen_briefs: list[str] = []
    vl_calls: list[str] = []

    llm_replies = iter([
        {
            "mode": "orchestrated",
            "plan": ["Inspect and select tool", "Finish action"],
            "first_step": {
                "title": "Select tool",
                "execution_method": "ui_gui",
                "instruction": "Inspect window and click tool.",
                "preferred_tools": ["lobo_inspect_ui", "lobo_ui_act"],
                "success_criteria": "Tool selected",
                "needs_vl_check": False,
                "max_iterations": 4,
            },
        },
        {
            "decision": "RETRY_EXTEND",
            "step_verified": False,
            "evidence_summary": "Screen changed while navigating, needs one more click.",
            "root_cause_analysis": "Hit iteration cap while progressing.",
            "mechanic_audit": "ui_gui is working; keep using it.",
            "overcoming_plan": "Click Save B1 [120,240].",
            "updated_plan": ["Select tool", "Finish action"],
            "next_step": {
                "title": "Click Save",
                "execution_method": "ui_gui",
                "instruction": "Click B1 [120,240].",
                "preferred_tools": ["lobo_ui_act"],
                "success_criteria": "Saved",
                "needs_vl_check": True,
                "max_iterations": 8,
            },
        },
        {
            "decision": "COMPLETE_TASK",
            "step_verified": True,
            "evidence_summary": "Saved verified.",
            "final_reply": "All done.",
        },
    ])

    def _fake_llm(messages, max_tokens):
        text = messages[-1]["content"]
        raw_json = text.split("\n\nReturn ONLY JSON")[0]
        seen_payloads.append(json.loads(raw_json))
        return next(llm_replies), "test-orch"

    exec_idx = [0]

    def _fake_exec(brief, spec, s_idx, s_att):
        seen_briefs.append(brief)
        exec_idx[0] += 1
        if exec_idx[0] == 1:
            return {
                "completed": False,
                "final_response": "Hit iteration limit mid-step.",
                "executed_tools": extracted,
                "api_calls": 8,
                "provider": "nvidia",
                "model": "test-exec",
                "error": "max_iterations_reached",
                "needs_clarification": False,
                "clarify_questions": [],
            }
        return {
            "completed": True,
            "final_response": "Clicked Save B1 and confirmed.",
            "executed_tools": [{"tool": "lobo_ui_act", "ok": True, "snippet": '{"ok": true, "screen_changed": true}', "signals": {"screen_changed": True}}],
            "api_calls": 2,
            "provider": "nvidia",
            "model": "test-exec",
            "error": "",
            "needs_clarification": False,
            "clarify_questions": [],
        }

    def _fake_vl(p_t, f_t, t_l):
        vl_calls.append(p_t)
        return {"role": "verifier", "checked": True, "done": (len(vl_calls) >= 2), "reason": "Still needs Save click" if len(vl_calls) == 1 else "Saved!", "screen_layout": "Save button B1 visible"}

    orch = to.TaskOrchestrator(llm_call=_fake_llm)
    win_seq = iter([
        {"app": "chrome.exe", "title": "Home", "url": "https://example.com/", "open_count": 2, "open_windows": [{"app": "chrome.exe", "title": "Home", "fg": True}]},
        {"app": "chrome.exe", "title": "Home", "url": "https://example.com/", "open_count": 2, "open_windows": [{"app": "chrome.exe", "title": "Home", "fg": True}]},
        {"app": "chrome.exe", "title": "Editor", "url": "https://example.com/app", "open_count": 2, "open_windows": [{"app": "chrome.exe", "title": "Editor", "fg": True}]},
        {"app": "chrome.exe", "title": "Editor", "url": "https://example.com/app", "open_count": 2, "open_windows": []},
        {"app": "chrome.exe", "title": "Saved", "url": "https://example.com/done", "open_count": 2, "open_windows": []},
    ])
    out = orch.run(
        "Click Save in the open browser app",
        endpoints=[{"provider": "nvidia", "base_url": "http://x", "api_key": "k", "model": "m"}],
        cooldowns={},
        execute_step=_fake_exec,
        heuristic_verify=lambda g, r, t: (True, "", ""),
        vl_verify=lambda g, r, t: (True, "", ""),
        vl_verify_detailed=_fake_vl,
        ui_tool_names=frozenset({"lobo_inspect_ui", "lobo_ui_act"}),
        live_window_fn=lambda: next(win_seq),
        cdp_open_fn=lambda: False,
    )
    assert out is not None and out.ok is True
    # Diagnostic VL fired even though Attempt 1 had completed=False!
    assert len(vl_calls) == 2
    # REVIEW payload got execution_delta, failed_methods stayed EMPTY for ui_gui (progress_made=True!), and open_windows appeared in PLAN
    assert seen_payloads[0]["live_window_before"]["open_windows"][0]["app"] == "chrome.exe"
    rev = seen_payloads[1]
    assert rev["step_report"]["execution_delta"]["progress_made"] is True
    assert rev["failed_methods"] == {}
    assert rev["blocked_methods"] == []
    assert any("url_after=https://example.com/app" in a for a in rev["step_artifacts"])
    assert "B1 [120,240] Save" in seen_briefs[1]


def test_visual_grounding_icons_canvas_grid_zoom_diff_and_strokes(tmp_path, monkeypatch):
    """Covers unlabeled OpenCV icon detection, canvas_rect, crop_rect zoom, grid PNG, pixel-diff, multi-stroke draw_path, and signal forwarding."""
    import ctypes
    import json
    import numpy as np
    from PIL import Image, ImageDraw
    import ui_inspector as ui
    import hermes_desktop_harness as hdh
    import task_orchestrator as to

    # 1. Unlabeled icon detector finds a fresh toolbar icon while skipping an already-labeled UIA box
    tb = Image.new("RGB", (400, 120), (245, 245, 245))
    td = ImageDraw.Draw(tb)
    # Icon A at (30, 30, 32, 32) — covered by existing UIA box
    td.ellipse([30, 30, 62, 62], outline=(20, 20, 20), width=3)
    td.ellipse([40, 40, 52, 52], outline=(20, 20, 20), width=2)
    # Icon B at (140, 30, 32, 32) — unlabeled SVG gear-like icon
    td.rectangle([140, 30, 172, 62], outline=(15, 23, 42), width=3)
    td.line([(140, 30), (172, 62)], fill=(15, 23, 42), width=2)
    td.line([(172, 30), (140, 62)], fill=(15, 23, 42), width=2)
    icons = ui._detect_visual_icons_cv(tb, existing_boxes=[(28, 28, 36, 36)], max_add=10)
    assert icons, "Expected OpenCV detector to locate unlabeled Icon B"
    assert any(125 <= x <= 155 and 15 <= y <= 45 for x, y, _w, _h, _k in icons)
    assert not any(15 <= x <= 45 and 15 <= y <= 45 for x, y, _w, _h, _k in icons)

    # 2. canvas_rect detects a large uniform interior white canvas inside a darker ribbon/frame window
    win_img = Image.new("RGB", (800, 600), (45, 45, 52))
    wd = ImageDraw.Draw(win_img)
    # Add busy ribbon noise along the top 15%
    for rx in range(10, 790, 16):
        wd.rectangle([rx, 18, rx + 10, 68], outline=(220, 220, 230), width=2)
    # Interior white drawing canvas
    wd.rectangle([80, 110, 720, 540], fill=(255, 255, 255))
    crect = ui._detect_canvas_rect(win_img, origin_x=100, origin_y=50, win_w=800, win_h=600)
    assert crect is not None
    assert 160 <= crect["left"] <= 200 and 140 <= crect["top"] <= 185
    assert crect["width"] >= 580 and crect["height"] >= 380

    # 3. _resolve_crop_box handles 0..1 fraction, 0..1000 norm, and absolute screen coordinates
    assert ui._resolve_crop_box([0.25, 0.2, 0.75, 0.8], ox=100, oy=50, win_w=800, win_h=600) == (200, 120, 600, 480)
    assert ui._resolve_crop_box([250, 200, 750, 800], ox=100, oy=50, win_w=800, win_h=600, crop_norm=True) == (200, 120, 600, 480)
    assert ui._resolve_crop_box([200, 150, 500, 350], ox=100, oy=50, win_w=800, win_h=600) == (100, 100, 400, 300)

    # 4. _annotate_segregated_image renders grid + pixel ruler + icon box cleanly
    fake_el = ui.SegregatedElement(
        id="K1", category="icons", kind="icon_cv", label="icon@toolbar",
        center=(256, 96), bounds=(240, 80, 32, 32), source="icon_detect",
        meta={"rel_bounds": (140, 30, 32, 32)},
    )
    out_png = tmp_path / "zoom_grid.png"
    saved = ui._annotate_segregated_image(
        tb, [fake_el], out_png, show_grid=True, origin_x=100, origin_y=50, scale_x=0.5, scale_y=0.5, pixel_labels=True, canvas_rect=crect
    )
    assert saved == str(out_png) and out_png.is_file() and out_png.stat().st_size > 1000

    # 5. Pixel-diff detects a small stroke on a white canvas and maps changed_bbox accurately
    blank_arr = np.full((180, 320), 255, dtype=np.int16)
    drawn_arr = blank_arr.copy()
    drawn_arr[60:68, 120:200] = 20
    ch0, r0, bb0 = ui._compute_visual_diff(blank_arr, blank_arr, (0, 0, 1280, 720))
    assert ch0 is False and r0 == 0.0 and bb0 is None
    ch1, r1, bb1 = ui._compute_visual_diff(blank_arr, drawn_arr, (0, 0, 1280, 720))
    assert ch1 is True and r1 > 0.005 and bb1 is not None
    assert 470 <= bb1[0] <= 490 and 230 <= bb1[1] <= 250 and 790 <= bb1[2] <= 810

    # 6. Multi-stroke canvas_norm draw_path maps normalized coords inside _SNAPSHOT.canvas_rect
    #    and inspect_after=True returns after_elements from summary payload (regression fix).
    events = []

    class _FakeUser32:
        def SetCursorPos(self, x, y):
            events.append(("move", int(x), int(y)))
            return 1

        def mouse_event(self, flag, dx, dy, data, extra):
            events.append(("btn", int(flag)))
            return 0

        def GetForegroundWindow(self):
            return 0

    class _FakeBackend:
        def start(self):
            return None

        def focus_app(self, *_a, **_kw):
            return type("R", (), {"ok": True, "message": "ok"})()

    import windows_cua_backend as wcb
    monkeypatch.setattr(ctypes.windll, "user32", _FakeUser32())
    monkeypatch.setattr(wcb, "Win32ComputerUseBackend", _FakeBackend)
    frame_idx = {"n": 0}

    def _fake_cap(_region=None):
        frame_idx["n"] += 1
        arr = blank_arr if frame_idx["n"] == 1 else drawn_arr
        return ("Paint", f"dig{frame_idx['n']}", arr, (0, 0, 1280, 720))

    monkeypatch.setattr(ui, "_capture_screen_gray_frame", _fake_cap)
    monkeypatch.setattr(ui, "_active_browser_url_fast", lambda: "")
    monkeypatch.setattr(
        ui,
        "inspect_ui",
        lambda **_kw: {
            "ok": True,
            "buttons": [{"id": "B1", "label": "Brush", "center": [50, 50]}],
            "icons": [{"id": "K1", "label": "icon@toolbar", "center": [120, 50]}],
            "canvas_rect": {"left": 200, "top": 100, "right": 1000, "bottom": 600, "width": 800, "height": 500},
        },
    )
    with ui._SNAPSHOT.lock:
        ui._SNAPSHOT.canvas_rect = {"left": 200, "top": 100, "right": 1000, "bottom": 600, "width": 800, "height": 500}
        ui._SNAPSHOT.window_bounds = (0, 0, 1280, 720)
        ui._SNAPSHOT.elements = {}

    res = ui.execute_ui_act(
        {
            "action": "draw_path",
            "canvas_norm": True,
            "inspect_after": True,
            "strokes": [
                [[0.0, 0.0], [1.0, 0.0]],
                [[0.5, 0.2], [0.5, 0.8]],
            ],
        }
    )
    assert res["ok"] is True and res["screen_changed"] is True
    assert res["changed_ratio"] > 0.005 and res["changed_bbox"] is not None
    assert "buttons" in res["after_elements"] and "icons" in res["after_elements"]
    # Verify two mouse_down/mouse_up pairs and exact mapping into canvas_rect (200..1000, 100..600)
    downs = [e for e in events if e == ("btn", 0x0002)]
    ups = [e for e in events if e == ("btn", 0x0004)]
    assert len(downs) == 2 and len(ups) == 2
    assert ("move", 200, 100) in events and ("move", 1000, 100) in events
    assert ("move", 600, 200) in events and ("move", 600, 500) in events

    # 7. _extract_executed_tools and _extract_step_artifacts forward the new grounding signals
    msgs = [
        {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "lobo_ui_act", "arguments": json.dumps({"action": "hover"})}}]},
        {"role": "tool", "tool_call_id": "c1", "name": "lobo_ui_act", "content": json.dumps(res | {"newly_revealed_count": 4})},
    ]
    ext = hdh._extract_executed_tools(msgs)
    assert ext[0]["signals"]["changed_ratio"] == res["changed_ratio"]
    assert ext[0]["signals"]["newly_revealed_count"] == 4
    assert ext[0]["signals"]["canvas_rect"]["width"] == 800
    arts = to._extract_step_artifacts(ext, {})
    assert any("canvas_rect=" in a for a in arts)
    assert any("changed_ratio=" in a for a in arts)
    assert any("newly_revealed_count=4" in a for a in arts)


def test_uia_control_states_password_redaction_scroll_truncation_and_clipboard(monkeypatch):
    """Verify live UIA state extraction, password/clipboard redaction, compact serialization, scroll_pct, and truncation flags."""
    import ui_inspector as ui
    import windows_cua_backend as wcb

    class _VP:
        def __init__(self, v, ro=False):
            self.Value = v
            self.IsReadOnly = ro

    class _TP:
        def __init__(self, s):
            self.ToggleState = s

    class _SP:
        def __init__(self, s):
            self.IsSelected = s

    class _EP:
        def __init__(self, s):
            self.ExpandCollapseState = s

    class _RP:
        def __init__(self, v):
            self.Value = v

    class _Ctrl:
        def __init__(self, **kw):
            self._vp = kw.pop("vp", None)
            self._tp = kw.pop("tp", None)
            self._sp = kw.pop("sp", None)
            self._ep = kw.pop("ep", None)
            self._rp = kw.pop("rp", None)
            for k, v in kw.items():
                setattr(self, k, v)

        def GetValuePattern(self): return self._vp
        def GetTogglePattern(self): return self._tp
        def GetSelectionItemPattern(self): return self._sp
        def GetExpandCollapsePattern(self): return self._ep
        def GetRangeValuePattern(self): return self._rp

    # Regular edit box with focus, value, help_text, shortcut, parent_label
    s_edit = wcb.Win32ComputerUseBackend._extract_uia_state(
        _Ctrl(IsEnabled=True, HasKeyboardFocus=True, HelpText="Type username", AcceleratorKey="Ctrl+U", IsPassword=False, vp=_VP("santoshpolysetter", ro=False)),
        "EditControl", "Username", "txtUser", parent_label="Profile Form",
    )
    assert s_edit["focused"] is True and s_edit["value"] == "santoshpolysetter"
    assert s_edit["help_text"] == "Type username" and s_edit["shortcut"] == "Ctrl+U"
    assert s_edit["parent_label"] == "Profile Form" and "enabled" not in s_edit

    # Password field MUST be redacted (both IsPassword=True and password name heuristic)
    s_pwd1 = wcb.Win32ComputerUseBackend._extract_uia_state(
        _Ctrl(IsPassword=True, vp=_VP("SuperSecret123!")), "EditControl", "Input", "e1",
    )
    assert s_pwd1["value"] == "<redacted>"
    s_pwd2 = wcb.Win32ComputerUseBackend._extract_uia_state(
        _Ctrl(IsPassword=False, vp=_VP("AnotherSecret!")), "EditControl", "Password", "pwdField",
    )
    assert s_pwd2["value"] == "<redacted>"

    # Disabled checkbox/toggle/selection/expand/slider
    s_chk = wcb.Win32ComputerUseBackend._extract_uia_state(
        _Ctrl(IsEnabled=False, tp=_TP(1), sp=_SP(True)), "CheckBoxControl", "Dark Mode", "chkDark",
    )
    assert s_chk["enabled"] is False and s_chk["checked"] is True and s_chk["selected"] is True
    s_chk_off = wcb.Win32ComputerUseBackend._extract_uia_state(_Ctrl(tp=_TP(0)), "CheckBoxControl", "Sync", "c2")
    assert s_chk_off["checked"] is False
    s_cmb = wcb.Win32ComputerUseBackend._extract_uia_state(_Ctrl(ep=_EP(0), vp=_VP("1080p", ro=True)), "ComboBoxControl", "Quality", "q1")
    assert s_cmb["expanded"] is False and s_cmb["readonly"] is True and s_cmb["value"] == "1080p"
    s_sld = wcb.Win32ComputerUseBackend._extract_uia_state(_Ctrl(rp=_RP(65.5)), "SliderControl", "Volume", "vol")
    assert s_sld["value"] == "65.5"

    # Compact dict emits explicit False for checked/expanded, omits defaults
    compact = ui.SegregatedElement(
        id="B1", category="buttons", kind="CheckBox", label="Sync",
        center=(10, 20), bounds=(0, 10, 20, 20), source="uia",
        meta={"checked": False, "expanded": False, "focused": False, "parent_label": "Wi-Fi"},
    ).to_compact_dict()
    assert compact["checked"] is False and compact["expanded"] is False and compact["parent_label"] == "Wi-Fi"
    assert "focused" not in compact

    # Clipboard secret redaction
    raw_clip = "Fix this note: gsk_abcdef1234567890 password=mysecretpass Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
    red = ui._CLIPBOARD_SECRET_RE.sub("<redacted>", raw_clip)
    assert "gsk_abcdef" not in red and "mysecretpass" not in red and "eyJhbGciOi" not in red
    assert "Fix this note:" in red

    # inspect_ui exposes scroll_pct, scroll_hint, truncated/shown/total_matched, and opt-in clipboard
    many_items = [
        ui.SegregatedElement(
            id="", category="buttons", kind="Button", label=f"Btn {i}",
            center=(50 + i * 10, 50), bounds=(40 + i * 10, 40, 20, 20), source="uia",
        )
        for i in range(12)
    ]
    monkeypatch.setattr(wcb, "_enum_visible_windows", lambda include_minimized=False: [{"app": "app.exe", "title": "Form", "window_id": 1, "pid": 1, "bounds": [0, 0, 800, 600]}])
    monkeypatch.setattr(
        ui,
        "_inspect_single_window",
        lambda *_a, **_kw: {
            "items": list(many_items), "img": None, "ox": 0, "oy": 0, "width": 800, "height": 600,
            "app_name": "app.exe", "app_slug": "app", "win_title": "Form", "site": "", "url": "",
            "uia_count": 12, "dom_count": 0, "ocr_count": 0, "icon_count": 0, "icon_engine": "none",
            "canvas_rect": None, "scroll_pct": 100.0, "cdp_open": False, "cdp_ws_url": "", "capture_error": "",
        },
    )
    monkeypatch.setattr(ui, "_read_redacted_clipboard", lambda max_chars=400: "Copied <redacted>")
    snap = ui.inspect_ui(filter_kind="summary", max_per_category=8, include_clipboard=True)
    assert snap["scroll_pct"] == 100.0 and snap["scroll_hint"] == "bottom"
    assert snap["truncated"] is True and snap["shown"] == 8 and snap["total_matched"] == 12
    assert snap["clipboard"] == "Copied <redacted>"


def test_orchestrator_gui_routing_guard_and_initial_ui_snapshot():
    """Verify Attempt-1 CLI guard redirects GUI/browser steps without hurting CLI/dev tasks, and PLAN receives initial_ui_snapshot."""
    import task_orchestrator as to

    # 1. GUI task mistakenly planned as cli -> redirected to ui_gui (or cdp_dom when CDP is open on Chrome)
    s_paint = to.StepSpec(title="Draw circle", instruction="Draw circle", execution_method="cli")
    s_paint = to._maybe_bias_first_step_away_from_cli(
        "draw a circle in Paint", s_paint, cdp_available=False, initial_window={"app": "mspaint.exe"}
    )
    assert s_paint.execution_method == "ui_gui" and "[ROUTING_GUARD]" in s_paint.instruction

    s_chrome_cdp = to.StepSpec(title="Click submit", instruction="Click submit", execution_method="cli")
    s_chrome_cdp = to._maybe_bias_first_step_away_from_cli(
        "click the submit button in Chrome", s_chrome_cdp, cdp_available=True, initial_window={"app": "chrome.exe"}
    )
    assert s_chrome_cdp.execution_method == "cdp_dom"

    s_chrome_no_cdp = to.StepSpec(title="Click submit", instruction="Click submit", execution_method="cli")
    s_chrome_no_cdp = to._maybe_bias_first_step_away_from_cli(
        "click the submit button in Chrome", s_chrome_no_cdp, cdp_available=False, initial_window={"app": "chrome.exe"}
    )
    assert s_chrome_no_cdp.execution_method == "ui_gui"

    # 2. Pure dev/CLI task stays on cli untouched
    s_git = to.StepSpec(title="Check git", instruction="git status", execution_method="cli")
    s_git = to._maybe_bias_first_step_away_from_cli(
        "run git status and check pytest", s_git, cdp_available=True, initial_window={"app": "Code.exe"}
    )
    assert s_git.execution_method == "cli" and "[ROUTING_GUARD]" not in s_git.instruction

    # 3. PLAN payload receives initial_ui_snapshot from capture_ui_structure on GUI tasks,
    #    and skips it on pure CLI tasks so dev commands stay instant.
    import json
    seen_plan_payloads = []
    cap_calls = {"n": 0}

    def _fake_llm(messages, _max_tok):
        body = messages[-1]["content"].split("\n\n")[0]
        p = json.loads(body)
        if p.get("phase") == "PLAN":
            seen_plan_payloads.append(p)
            return ({
                "mode": "direct",
                "plan": ["Click Settings"],
                "first_step": {"title": "Click Settings", "execution_method": "cli", "instruction": "click settings"},
            }, "fake-orch")
        return ({"decision": "DONE", "final_response": "Done."}, "fake-orch")

    def _fake_cap():
        cap_calls["n"] += 1
        return {"app": "chrome.exe", "buttons": [{"id": "B1", "label": "Settings"}], "canvas_rect": {"width": 900}, "scroll_pct": 12.0}

    seen_methods = []
    orch = to.TaskOrchestrator(llm_call=_fake_llm, max_steps=2, max_step_retries=0)
    res_gui = orch.run(
        "click the settings button",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        cooldowns={},
        execute_step=lambda _g, spec, _i, _a: (
            seen_methods.append(spec.execution_method)
            or {
                "ok": True,
                "completed": True,
                "final_response": f"Executed with {spec.execution_method}",
                "executed_tools": [{"tool": "lobo_ui_act", "ok": True, "snippet": "{}", "signals": {"screen_changed": True}}],
                "api_calls": 1,
            }
        ),
        heuristic_verify=lambda _g, _r, _t: (True, "", ""),
        vl_verify=lambda _g, _r, _t: (True, "", ""),
        ui_tool_names=frozenset({"lobo_inspect_ui", "lobo_ui_act"}),
        capture_ui_structure=_fake_cap,
        live_window_fn=lambda: {"app": "chrome.exe", "title": "YouTube"},
        cdp_open_fn=lambda: False,
    )
    assert res_gui is not None and res_gui.ok is True
    assert seen_methods == ["ui_gui"]
    assert cap_calls["n"] == 1
    assert seen_plan_payloads[0]["initial_ui_snapshot"]["buttons"][0]["id"] == "B1"
    assert seen_plan_payloads[0]["initial_ui_snapshot"]["scroll_pct"] == 12.0
    assert res_gui.executed_tools[0]["tool"] == "lobo_ui_act"

    # Pure CLI task skips capture_ui_structure during PLAN
    seen_plan_payloads.clear()
    res_cli = orch.run(
        "run git status in terminal",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        cooldowns={},
        execute_step=lambda _g, spec, _i, _a: {
            "ok": True, "completed": True, "final_response": f"Ran via {spec.execution_method}",
            "executed_tools": [{"tool": "terminal", "ok": True, "snippet": "clean"}], "api_calls": 1,
        },
        heuristic_verify=lambda _g, _r, _t: (True, "", ""),
        vl_verify=lambda _g, _r, _t: (True, "", ""),
        ui_tool_names=frozenset({"lobo_inspect_ui", "lobo_ui_act"}),
        capture_ui_structure=_fake_cap,
        live_window_fn=lambda: {"app": "Code.exe", "title": "lobo"},
        cdp_open_fn=lambda: False,
    )
    assert res_cli is not None and cap_calls["n"] == 1
    assert "initial_ui_snapshot" not in seen_plan_payloads[0]

    # 4. General precondition + self_check propagate into Hermes brief AND GUI goal triggers VL even if only terminal ran
    vl_seen = []
    brief_seen = []

    def _fake_llm_pre(messages, _max_tok):
        p = json.loads(messages[-1]["content"].split("\n\n")[0])
        if p.get("phase") == "PLAN":
            return ({
                "mode": "orchestrated",
                "plan": ["Execute step"],
                "first_step": {
                    "title": "Perform visual step",
                    "execution_method": "ui_gui",
                    "precondition": "Correct active mode selected before dragging",
                    "self_check": "Default tool might differ from requested output",
                    "instruction": "Verify precondition, act, and verify pixels.",
                    "needs_vl_check": True,
                },
            }, "fake-orch")
        return ({"decision": "COMPLETE_TASK", "step_verified": True, "final_reply": "Verified."}, "fake-orch")

    res_pre = orch.__class__(llm_call=_fake_llm_pre, max_steps=2, max_step_retries=0).run(
        "draw a shape in the editor",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        cooldowns={},
        execute_step=lambda brief, _spec, _i, _a: (
            brief_seen.append(brief)
            or {
                "ok": True, "completed": True, "final_response": "Printed done.",
                "executed_tools": [{"tool": "terminal", "ok": True, "snippet": "done"}], "api_calls": 1,
            }
        ),
        heuristic_verify=lambda _g, _r, _t: (True, "", ""),
        vl_verify=lambda g, r, t: (vl_seen.append((g, r)) or (True, "ok", "")),
        ui_tool_names=frozenset({"lobo_inspect_ui", "lobo_ui_act"}),
        live_window_fn=lambda: {"app": "app.exe", "title": "Editor"},
        cdp_open_fn=lambda: False,
    )
    assert res_pre is not None and res_pre.ok is True
    assert "PRECONDITION (verify FIRST" in brief_seen[0]
    assert "SELF-CHECK (avoid this mistake)" in brief_seen[0]
    assert len(vl_seen) == 1, "Expected VL check even when only terminal ran on a visual/GUI goal"

    # 5. Direct PLAN clarification short-circuits immediately without calling Hermes executor
    exec_called = {"n": 0}

    def _fake_llm_clarify(_messages, _max_tok):
        return ({
            "mode": "direct",
            "plan": ["Ask user for clarification"],
            "first_step": {
                "title": "Clarify garbled request",
                "execution_method": "auto",
                "preferred_tools": ["clarify"],
                "instruction": 'Ask the user: "Which exact task would you like me to run?"',
            },
        }, "fake-orch")

    res_clar = orch.__class__(llm_call=_fake_llm_clarify, max_steps=2, max_step_retries=0).run(
        "evalid at d",
        endpoints=[{"provider": "nvidia", "base_url": "https://integrate.api.nvidia.com/v1", "api_key": "k", "model": "m"}],
        cooldowns={},
        execute_step=lambda *_a: (exec_called.__setitem__("n", exec_called["n"] + 1) or {"ok": True, "completed": True, "final_response": "x", "executed_tools": []}),
        heuristic_verify=lambda _g, _r, _t: (True, "", ""),
        vl_verify=lambda _g, _r, _t: (True, "", ""),
        ui_tool_names=frozenset({"lobo_inspect_ui", "lobo_ui_act"}),
        live_window_fn=lambda: {"app": "explorer.exe", "title": "Desktop"},
        cdp_open_fn=lambda: False,
    )
    assert res_clar is not None and exec_called["n"] == 0
    assert res_clar.needs_clarification is True
    assert res_clar.final_response == "Which exact task would you like me to run?"


def test_session_passkey_gate_per_esp32_connection(monkeypatch) -> None:
    """Passkey gate prompts once on first task after each Max Lobo connect,
    unlocks with LOBO_SESSION_PASSKEY (default '1234'), skips subsequent tasks,
    re-locks on disconnect/reconnect, and blocks on wrong attempts or cancel."""
    from pc_bridge import PCVoiceIslandBridge

    monkeypatch.delenv("LOBO_SESSION_PASSKEY", raising=False)
    bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)

    async def _run() -> None:
        ui_events: list[dict] = []
        states: list[tuple[str, str]] = []
        routed: list[str] = []

        async def _fake_broadcast_ui(payload: dict) -> None:
            ui_events.append(payload)

        async def _fake_set_state(state: str, detail: str = "") -> None:
            states.append((state, detail))

        async def _fake_route(text: str, **_kw: object) -> str:
            routed.append(text)
            return "ok"

        async def _fake_speak(_text: str, **_kw: object) -> None:
            return None

        async def _fake_rpc(*_args: object, **_kw: object) -> bool:
            return True

        bridge.bus.broadcast_ui = _fake_broadcast_ui  # type: ignore[method-assign]
        bridge.bus.set_state = _fake_set_state  # type: ignore[method-assign]
        bridge.router.route = _fake_route  # type: ignore[method-assign]
        bridge._speak_text = _fake_speak  # type: ignore[method-assign]
        bridge.send_esp32_rpc = _fake_rpc  # type: ignore[method-assign]

        # When Max Lobo is NOT connected, commands run without passkey challenge
        await bridge._on_command("status check")
        assert routed == ["status check"]
        assert not any(e.get("type") == "passkey_challenge" for e in ui_events)

        # Simulate Max Lobo connecting
        bridge._esp32_ws_authenticated = True
        bridge._on_esp32_link_changed(True, "wifi_outbound")

        t1 = asyncio.create_task(bridge._on_command("open calculator"))
        await asyncio.sleep(0.05)
        assert any(e.get("type") == "passkey_challenge" for e in ui_events)
        assert ("WAITING_PASSKEY", "Enter passkey on desktop to unlock Max") in states
        assert routed == ["status check"]

        # Wrong passkey keeps it locked with attemptsLeft=2
        await bridge._on_passkey_submit("9999")
        status_evs = [e for e in ui_events if e.get("type") == "passkey_status"]
        assert status_evs and status_evs[-1]["ok"] is False and status_evs[-1]["attemptsLeft"] == 2
        assert not t1.done()

        # Correct default passkey '1234' unlocks and executes that exact first task
        await bridge._on_passkey_submit("1234")
        await asyncio.wait_for(t1, timeout=1.5)
        assert routed == ["status check", "open calculator"]
        assert bridge._passkey_unlocked is True

        # Subsequent task while still connected does NOT prompt again
        challenges_before = sum(1 for e in ui_events if e.get("type") == "passkey_challenge")
        await bridge._on_command("open notepad")
        assert routed == ["status check", "open calculator", "open notepad"]
        assert sum(1 for e in ui_events if e.get("type") == "passkey_challenge") == challenges_before

        # Disconnect + reconnect re-locks and prompts again on the next first task
        bridge._esp32_ws_authenticated = False
        bridge._on_esp32_link_changed(False, "wifi_outbound")
        assert bridge._passkey_unlocked is False
        bridge._esp32_ws_authenticated = True
        bridge._on_esp32_link_changed(True, "wifi_outbound")

        # Cancel aborts command without executing
        t2 = asyncio.create_task(bridge._on_command("should cancel"))
        await asyncio.sleep(0.05)
        await bridge._on_passkey_submit("__cancel__")
        await asyncio.wait_for(t2, timeout=1.5)
        assert "should cancel" not in routed

        # 3 wrong attempts abort command without executing
        t3 = asyncio.create_task(bridge._on_command("should lock out"))
        await asyncio.sleep(0.05)
        await bridge._on_passkey_submit("0001")
        await bridge._on_passkey_submit("0002")
        await bridge._on_passkey_submit("0003")
        await asyncio.wait_for(t3, timeout=1.5)
        assert "should lock out" not in routed
        resolved = [e for e in ui_events if e.get("type") == "passkey_resolved"]
        assert resolved[-1]["ok"] is False and "Too many" in resolved[-1]["error"]

        # LOBO_SESSION_PASSKEY override works
        monkeypatch.setenv("LOBO_SESSION_PASSKEY", "4321")
        t4 = asyncio.create_task(bridge._on_command("with custom passkey"))
        await asyncio.sleep(0.05)
        await bridge._on_passkey_submit("1234")
        assert not t4.done()
        await bridge._on_passkey_submit("4321")
        await asyncio.wait_for(t4, timeout=1.5)
        assert "with custom passkey" in routed

    asyncio.run(_run())


def test_static_esp32_display_commands_en_and_te() -> None:
    """Verify instant 0ms Tier-1 static ESP32 display commands in English and Telugu."""
    from brain_router import PCBrainRouter, RouterContext

    calls: list[tuple[str, dict]] = []

    async def _fake_rpc(method: str, params: dict) -> bool:
        calls.append((method, params))
        return True

    ctx = RouterContext(esp32_rpc=_fake_rpc)
    router = PCBrainRouter(ctx)

    async def _run() -> None:
        # English commands
        cases = [
            ("Hey Max show time", "navigate_widget", {"pageId": "clock"}),
            ("display date", "navigate_widget", {"pageId": "clock"}),
            ("digital clock", "navigate_widget", {"pageId": "clock", "clockMode": "digital"}),
            ("analog clock", "navigate_widget", {"pageId": "clock", "clockMode": "analog"}),
            ("start focus mode", "start_timer", {"action": "start", "minutes": 25, "navigate": True}),
            ("focus mode for 40 minutes", "start_timer", {"action": "start", "minutes": 40, "navigate": True}),
            ("pause focus", "start_timer", {"action": "pause", "navigate": True}),
            ("resume timer", "start_timer", {"action": "resume", "navigate": True}),
            ("take a break", "start_timer", {"action": "short_break", "navigate": True}),
            ("long break", "start_timer", {"action": "long_break", "navigate": True}),
            ("stop focus mode", "start_timer", {"action": "reset", "navigate": True}),
            ("show pc monitor", "navigate_widget", {"pageId": "pc_telemetry"}),
            ("show face", "navigate_widget", {"pageId": "home"}),
            ("happy face", "set_expression", {"emotion": "HAPPY", "navigate": True}),
            ("sleepy face", "set_expression", {"emotion": "SLEEPY", "navigate": True}),
            ("go to habits", "navigate_widget", {"pageId": "habits"}),
        ]
        for prompt, exp_method, exp_params in cases:
            calls.clear()
            reply = await router.route(prompt)
            assert router.last_route == "local", (prompt, router.last_route)
            assert calls == [(exp_method, exp_params)], (prompt, calls)
            assert reply, prompt

        # Telugu commands reply in Telugu script and fire exact ESP32 RPCs
        ctx.language = "te"
        te_cases = [
            ("హే మాక్స్ సమయం చూపించు", "navigate_widget", {"pageId": "clock"}),
            ("ఫోకస్ మోడ్", "start_timer", {"action": "start", "minutes": 25, "navigate": True}),
            ("టైమర్ ఆపు", "start_timer", {"action": "reset", "navigate": True}),
            ("పీసీ మానిటర్", "navigate_widget", {"pageId": "pc_telemetry"}),
            ("సంతోషంగా ఉండు", "set_expression", {"emotion": "HAPPY", "navigate": True}),
        ]
        for prompt, exp_method, exp_params in te_cases:
            calls.clear()
            reply = await router.route(prompt)
            assert router.last_route == "local", (prompt, router.last_route)
            assert calls == [(exp_method, exp_params)], (prompt, calls)
            assert any("\u0c00" <= ch <= "\u0c7f" for ch in reply), (prompt, reply)

    asyncio.run(_run())


def test_speak_preserves_esp32_widget_screen_on_robot_command() -> None:
    """When a robot_* / lobo_esp32_control command runs, _speak_text receives navigate_home=False
    so voice.state SPEAKING does not redirect Max Lobo back to the home pet face."""
    from pc_bridge import PCVoiceIslandBridge

    bridge = PCVoiceIslandBridge(load_models=False, launch_island=False)

    async def _run() -> None:
        seen_nav: list[bool] = []

        async def _fake_route(text: str, **_kw: object) -> str:
            if "clock" in text:
                bridge.router.last_executed_tools = [{"tool": "robot_widget", "ok": True}]
            else:
                bridge.router.last_executed_tools = []
            return "ok"

        async def _fake_speak(_text: str, **kw: object) -> None:
            seen_nav.append(bool(kw.get("navigate_home", True)))

        async def _fake_rpc(*_a: object, **_kw: object) -> bool:
            return True

        bridge.router.route = _fake_route  # type: ignore[method-assign]
        bridge._speak_text = _fake_speak  # type: ignore[method-assign]
        bridge.send_esp32_rpc = _fake_rpc  # type: ignore[method-assign]

        await bridge._on_command("show clock")
        await bridge._on_command("hello there")
        assert seen_nav == [False, True]

    asyncio.run(_run())

























