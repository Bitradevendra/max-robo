"""Unit tests for LOBO PC Offline Voice Brain (UDP wire protocol, wake matcher, barge-in, router)."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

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
    # Single-breath command with strict "Hey Lobo"
    m1 = match_wake_and_extract_command("Hey Lobo, what is the CPU usage?", conversation_active=False)
    assert m1.matched is True
    assert m1.wake_only is False
    assert m1.command_text == "what is the cpu usage"

    # Whisper phonetic typo variant ("hey low bow")
    m2 = match_wake_and_extract_command("hey low bow open youtube", conversation_active=False)
    assert m2.matched is True
    assert m2.command_text == "open youtube"

    # Standalone "Hey Lobo" -> wake_only triggers nonstop listening
    m3 = match_wake_and_extract_command("Hey Lobo", conversation_active=False)
    assert m3.matched is True
    assert m3.wake_only is True

    # Non-Lobo legacy or custom words MUST NOT wake cold
    for rejected in ("Hi ESP", "Hey PetBot", "Lobo", "Ok Lobo", "open chrome"):
        mr = match_wake_and_extract_command(rejected, conversation_active=False)
        assert mr.matched is False, f"Expected cold wake rejection for {rejected!r}"

    # Mid-sentence wake phrase in long spoken utterance
    m3b = match_wake_and_extract_command(
        "um excuse me hey lobo check the cpu usage and ram right now please",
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
            return "Hey Lobo what time is it"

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

        async def slow_route(_text: str) -> str:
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
            self.next_transcript = "Hey Lobo play F1"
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
            assert health == {
                "ok": True,
                "whisperLoaded": True,
                "whisperModel": bridge.whisper_model,
            }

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

            # 3. POST /stt with 16kHz mono WAV payload -> "Hey Lobo play F1"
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
            assert res_wav["transcript"] == "Hey Lobo play F1"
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

            stub.next_transcript = "Hey Lobo"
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
            return "Hey Lobo what time is it"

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
        transcripts: list[str] = ["Hey Lobo", "open notepad"]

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

        # 1. Say "Hey Lobo" and pause >450ms -> wake_only triggers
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






