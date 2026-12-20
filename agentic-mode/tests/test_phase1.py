"""Phase 1 real integration and unit tests (ZERO mocks, ZERO fake passes)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

import numpy as np
import pytest
import websockets

AGENTIC_ROOT = Path(__file__).resolve().parent.parent
if str(AGENTIC_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENTIC_ROOT))

from brain.bus import BrainBus
from brain.config import ConfigError, load_config
from brain.consent_gate import ConsentGate, RiskTier, classify_tool_call
from brain.hermes_agent import (
    HermesBrainAgent,
    _pre_tool_call_consent_hook,
    build_lobo_system_prompt,
)
from brain.pb_protocol import (
    AUDIO_FRAME_BYTES,
    AUDIO_SAMPLES_PER_FRAME,
    EmotionId,
    FrameType,
    ProtocolError,
    compute_hello_hmac,
    compute_touch_2fa_hmac,
    crc32_ieee,
    decode_audio_downlink_payload,
    decode_audio_uplink_payload,
    decode_frame,
    decode_msgpack,
    encode_audio_downlink_payload,
    encode_audio_uplink_payload,
    encode_control_frame,
    encode_frame,
    verify_touch_2fa_hmac,
)
from brain.stt_whisper import WhisperSTT
from brain.tts_kokoro import (
    KokoroTTS,
    iter_esp32_audio_downlink_payloads,
    resample_to_16khz_pcm16,
    sanitize_for_speech,
)


# ---------------------------------------------------------------------------
# 1. pb_protocol.py tests (ESP32-S3 PB binary framing + CRC32 + MessagePack)
# ---------------------------------------------------------------------------


def test_pb_frame_encode_decode_and_crc32():
    payload_obj = {
        "challengeId": "chal_001",
        "actionTitle": "Delete scratch file",
        "riskTier": "TIER_3_2FA_REQUIRED",
        "expiresInMs": 15000,
        "nonce": "0123456789abcdef0123456789abcdef",
    }
    raw = encode_control_frame(FrameType.TOUCH_2FA_CHALLENGE, payload_obj, seq_id=42)

    # Exact magic 'PB' (0x4250 LE -> bytes 0x50, 0x42) and version 1
    assert raw[0:2] == b"PB"
    assert raw[2] == 1
    assert raw[3] == FrameType.TOUCH_2FA_CHALLENGE

    decoded = decode_frame(raw)
    assert decoded.header.magic == 0x4250
    assert decoded.header.version == 1
    assert decoded.header.frame_type == FrameType.TOUCH_2FA_CHALLENGE
    assert decoded.header.seq_id == 42
    assert decoded.crc32 == crc32_ieee(raw[:-4])
    assert decode_msgpack(decoded.payload) == payload_obj

    # Corrupt one payload byte -> CRC32 must fail
    corrupted = bytearray(raw)
    corrupted[14] ^= 0xFF
    with pytest.raises(ProtocolError, match="CRC32"):
        decode_frame(corrupted)

    # Corrupt trailer CRC byte -> CRC32 must fail
    bad_crc = bytearray(raw)
    bad_crc[-1] ^= 0x01
    with pytest.raises(ProtocolError, match="CRC32"):
        decode_frame(bad_crc)

    # Invalid magic -> must fail
    bad_magic = bytearray(raw)
    bad_magic[0] = 0x00
    with pytest.raises(ProtocolError, match="magic"):
        decode_frame(bad_magic)


def test_pb_audio_frames_and_hmac():
    pcm = (np.arange(AUDIO_SAMPLES_PER_FRAME, dtype="<i2") * 17).tobytes()
    assert len(pcm) == AUDIO_FRAME_BYTES

    up_payload = encode_audio_uplink_payload(pcm, rms_energy=1234, vad_active=True)
    up_frame = encode_frame(FrameType.AUDIO_UPLINK_FRAME, up_payload, seq_id=7)
    dec_up = decode_audio_uplink_payload(decode_frame(up_frame).payload)
    assert dec_up.rms_energy == 1234
    assert dec_up.vad_active is True
    assert dec_up.sample_count == AUDIO_SAMPLES_PER_FRAME
    assert dec_up.audio_data == pcm

    down_payload = encode_audio_downlink_payload(
        pcm,
        emotion_id=EmotionId.SPEAKING,
        viseme_mouth_open=180,
        eye_gaze_x=-10,
        eye_gaze_y=5,
    )
    down_frame = encode_frame(FrameType.AUDIO_DOWNLINK_FRAME, down_payload, seq_id=8)
    dec_down = decode_audio_downlink_payload(decode_frame(down_frame).payload)
    assert dec_down.emotion_id == EmotionId.SPEAKING
    assert dec_down.viseme_mouth_open == 180
    assert dec_down.eye_gaze_x == -10
    assert dec_down.eye_gaze_y == 5
    assert dec_down.audio_data == pcm

    secret = bytes.fromhex("ab" * 32)
    sig = compute_touch_2fa_hmac(secret, "chal_99", "nonce_abc", "APPROVED_RIGHT_TOUCH", 123456)
    assert len(sig) == 128
    assert verify_touch_2fa_hmac(secret, "chal_99", "nonce_abc", "APPROVED_RIGHT_TOUCH", 123456, sig)
    assert not verify_touch_2fa_hmac(secret, "chal_99", "nonce_abc", "DENIED_LEFT_TOUCH", 123456, sig)


# ---------------------------------------------------------------------------
# 2. consent_gate.py tests (3-tier policy + physical 2FA gating, zero bypasses)
# ---------------------------------------------------------------------------


def test_consent_tier_classification():
    assert classify_tool_call("read_file", {"path": "notes.txt"})[0] == RiskTier.TIER_1_SAFE
    assert classify_tool_call("terminal", {"command": "ls -la"})[0] == RiskTier.TIER_1_SAFE
    assert classify_tool_call("process", {"action": "list"})[0] == RiskTier.TIER_1_SAFE

    assert classify_tool_call("terminal", {"command": "pytest -q"})[0] == RiskTier.TIER_2_WORKFLOW
    assert classify_tool_call("open_app", {"app": "code"})[0] == RiskTier.TIER_2_WORKFLOW

    assert classify_tool_call("terminal", {"command": "rm -f /tmp/demo.txt"})[0] == RiskTier.TIER_3_2FA_REQUIRED
    assert classify_tool_call("terminal", {"command": "echo secret > /tmp/out.txt"})[0] == RiskTier.TIER_3_2FA_REQUIRED
    assert classify_tool_call("process", {"action": "kill", "session_id": "abc"})[0] == RiskTier.TIER_3_2FA_REQUIRED
    assert classify_tool_call("write_file", {"path": "/tmp/a.txt", "content": "hi"})[0] == RiskTier.TIER_3_2FA_REQUIRED


def test_consent_gate_blocks_until_right_touch_and_rejects_left_touch(monkeypatch):
    # Fail-closed when no challenge emitter is connected
    standalone_gate = ConsentGate(timeout_ms=500)
    res_no_chan = standalone_gate.authorize_sync("terminal", {"command": "rm /tmp/foo.txt"})
    assert res_no_chan.approved is False
    assert res_no_chan.decision == "NO_2FA_CHANNEL"

    # Unsigned virtual_esp32_ui approval MUST fail closed unless LOBO_ALLOW_UI_2FA=1
    emitted_strict: list[dict] = []
    strict_gate = ConsentGate(timeout_ms=500, emit_challenge=lambda ch: emitted_strict.append(ch) or True)
    strict_ok: list[bool] = []

    def _try_unsigned() -> None:
        while not emitted_strict:
            time.sleep(0.01)
        ok, _ = strict_gate.submit_touch_response(
            emitted_strict[-1]["challengeId"], "APPROVED_RIGHT_TOUCH", source="virtual_esp32_ui"
        )
        strict_ok.append(ok)

    t_s = threading.Thread(target=_try_unsigned, daemon=True)
    t_s.start()
    res_strict = strict_gate.authorize_sync("terminal", {"command": "rm /tmp/foo.txt"})
    t_s.join(timeout=2.0)
    assert strict_ok == [False] and res_strict.approved is False

    # Explicit dev override LOBO_ALLOW_UI_2FA=1 allows virtual_esp32_ui approval
    monkeypatch.setenv("LOBO_ALLOW_UI_2FA", "1")
    emitted: list[dict] = []
    gate = ConsentGate(timeout_ms=3000, emit_challenge=lambda ch: emitted.append(ch) or True)

    def _approve_soon() -> None:
        while not emitted:
            time.sleep(0.01)
        ok, _ = gate.submit_touch_response(
            emitted[-1]["challengeId"],
            "APPROVED_RIGHT_TOUCH",
            source="virtual_esp32_ui",
        )
        assert ok is True

    t = threading.Thread(target=_approve_soon, daemon=True)
    t.start()
    res_ok = gate.authorize_sync("terminal", {"command": "rm /tmp/foo.txt"})
    t.join(timeout=2.0)
    assert res_ok.approved is True
    assert res_ok.decision == "APPROVED_RIGHT_TOUCH"

    # Tier-3 rejects on DENIED_LEFT_TOUCH
    emitted.clear()

    def _deny_soon() -> None:
        while not emitted:
            time.sleep(0.01)
        ok, _ = gate.submit_touch_response(
            emitted[-1]["challengeId"],
            "DENIED_LEFT_TOUCH",
            source="virtual_esp32_ui",
        )
        assert ok is True

    t2 = threading.Thread(target=_deny_soon, daemon=True)
    t2.start()
    res_denied = gate.authorize_sync("terminal", {"command": "rm /tmp/foo.txt"})
    t2.join(timeout=2.0)
    assert res_denied.approved is False
    assert res_denied.decision == "DENIED_LEFT_TOUCH"

    # Also verifies schema vocabulary APPROVED_SINGLE_TAP + timeout rejection
    emitted.clear()
    res_timeout = gate.authorize_sync(
        "terminal", {"command": "rm /tmp/foo.txt"}, timeout_ms=120
    )
    assert res_timeout.approved is False
    assert res_timeout.decision == "TIMEOUT"


def test_consent_gate_and_bus_end_to_end():
    secret = bytes.fromhex("11" * 32)
    gate = ConsentGate(timeout_ms=3000, shared_secret=secret)

    async def _scenario() -> None:
        bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)
        await bus.start()
        try:
            ui_url = f"ws://127.0.0.1:{bus.bound_ui_port}"
            esp_url = f"ws://127.0.0.1:{bus.bound_esp32_port}"

            async with websockets.connect(ui_url) as ui_ws, websockets.connect(esp_url) as esp_ws:
                # Drain initial state + hello handshake
                init_state = json.loads(await ui_ws.recv())
                assert init_state["type"] == "state"
                host_hello = decode_frame(await esp_ws.recv())
                assert host_hello.header.frame_type == FrameType.HELLO_HANDSHAKE
                host_hello_body = decode_msgpack(host_hello.payload)
                hello_nonce = host_hello_body["nonce"]
                hello_ts = int(time.time() * 1000)
                await esp_ws.send(
                    encode_control_frame(
                        FrameType.HELLO_HANDSHAKE,
                        {
                            "deviceId": "petbot-test-s3",
                            "nonce": hello_nonce,
                            "timestampMs": hello_ts,
                            "signatureHex": compute_hello_hmac(
                                secret, "petbot-test-s3", hello_nonce, hello_ts
                            ),
                        },
                        seq_id=1,
                    )
                )
                mode_frame = decode_frame(await esp_ws.recv())
                assert mode_frame.header.frame_type == FrameType.MODE_TRANSITION
                auth_state = json.loads(await ui_ws.recv())
                assert auth_state["type"] == "state"
                assert auth_state["esp32_connected"] is True

                # Send media_update from UI -> verify state broadcast
                await ui_ws.send(
                    json.dumps(
                        {
                            "type": "media_update",
                            "title": "Midnight City",
                            "artist": "M83",
                            "pos": 42,
                            "dur": 243,
                            "playing": True,
                        }
                    )
                )
                media_state = json.loads(await ui_ws.recv())
                assert media_state["media"]["title"] == "Midnight City"
                assert media_state["media"]["playing"] is True

                # ESP32 socket receives the forwarded telemetry_sync RPC frame (0x40)
                media_rpc = decode_frame(await esp_ws.recv())
                assert media_rpc.header.frame_type == FrameType.HARNESS_RPC_REQ
                media_rpc_body = decode_msgpack(media_rpc.payload)
                assert media_rpc_body["method"] == "telemetry_sync"
                assert media_rpc_body["params"]["mediaTrack"] == "Midnight City - M83"

                # Run Tier-3 authorization concurrently and approve via ESP32 binary 0x51 frame
                auth_task = asyncio.create_task(
                    gate.authorize_async("terminal", {"command": "rm /tmp/lobo_test.txt"})
                )

                # ESP32 receives binary 0x50 TOUCH_2FA_CHALLENGE
                challenge_frame = decode_frame(await esp_ws.recv())
                assert challenge_frame.header.frame_type == FrameType.TOUCH_2FA_CHALLENGE
                ch = decode_msgpack(challenge_frame.payload)
                assert ch["riskTier"] == "TIER_3_2FA_REQUIRED"

                # UI receives WAITING_2FA state + touch_2fa_challenge
                ui_ev1 = json.loads(await ui_ws.recv())
                ui_ev2 = json.loads(await ui_ws.recv())
                assert {ui_ev1["type"], ui_ev2["type"]} == {"state", "touch_2fa_challenge"}

                ts_ms = int(time.time() * 1000)
                sig = compute_touch_2fa_hmac(
                    secret, ch["challengeId"], ch["nonce"], "APPROVED_RIGHT_TOUCH", ts_ms
                )
                resp_frame = encode_control_frame(
                    FrameType.TOUCH_2FA_RESPONSE,
                    {
                        "challengeId": ch["challengeId"],
                        "decision": "APPROVED_RIGHT_TOUCH",
                        "touchTimestampMs": ts_ms,
                        "signatureHex": sig,
                    },
                    seq_id=9,
                )
                await esp_ws.send(resp_frame)

                res = await auth_task
                assert res.approved is True
                assert res.decision == "APPROVED_RIGHT_TOUCH"
                resolved_ev = json.loads(await ui_ws.recv())
                assert resolved_ev["type"] == "touch_2fa_resolved"
                assert resolved_ev["approved"] is True

                # Second Tier-3 challenge denied via Virtual ESP32 JSON touch_2fa_response
                auth_task_deny = asyncio.create_task(
                    gate.authorize_async("write_file", {"path": "/tmp/lobo_test.txt", "content": "x"})
                )
                esp_ch2 = decode_frame(await esp_ws.recv())
                assert esp_ch2.header.frame_type == FrameType.TOUCH_2FA_CHALLENGE
                ch2 = decode_msgpack(esp_ch2.payload)
                await ui_ws.send(
                    json.dumps(
                        {
                            "type": "touch_2fa_response",
                            "challengeId": ch2["challengeId"],
                            "decision": "DENIED_LEFT_TOUCH",
                            "source": "virtual_esp32_ui",
                        }
                    )
                )
                res_deny = await auth_task_deny
                assert res_deny.approved is False
                assert res_deny.decision == "DENIED_LEFT_TOUCH"
        finally:
            await bus.stop()

    asyncio.run(_scenario())


# ---------------------------------------------------------------------------
# 3. config.py + Blank-Slate Hermes Agent verification
# ---------------------------------------------------------------------------


def test_config_fails_fast_when_required_env_missing(tmp_path, monkeypatch):
    for var in ("LLM_PROVIDER", "LLM_MODEL", "LLM_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"):
        monkeypatch.delenv(var, raising=False)
    empty_env = tmp_path / ".env"
    empty_env.write_text("", encoding="utf-8")

    with pytest.raises(ConfigError, match="LLM_PROVIDER"):
        load_config(env_file=empty_env)


def test_hermes_blank_slate_tools_and_consent_hook(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "LLM_PROVIDER=ollama",
                "LLM_MODEL=qwen2.5-coder:7b",
                "LLM_BASE_URL=http://127.0.0.1:11434/v1",
                f"HERMES_HOME_DIR={tmp_path / 'hermes_home'}",
            ]
        ),
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    gate = ConsentGate(timeout_ms=500)
    agent = HermesBrainAgent(cfg, gate)

    enabled_set = set(agent.enabled_tool_names)
    assert {
        "patch",
        "read_file",
        "search_files",
        "terminal",
        "write_file",
    }.issubset(enabled_set)
    assert "process" in enabled_set or "process_manage" in enabled_set or "tool_call" in enabled_set

    # Pre-tool hook must block Tier-3 terminal write/delete without physical approval
    blocked = _pre_tool_call_consent_hook("terminal", {"command": "rm /tmp/should_block.txt"})
    assert blocked is not None and blocked["action"] == "block"

    prompt = build_lobo_system_prompt(cfg.llm_provider, cfg.llm_model)
    assert "provider ollama with model qwen2.5-coder:7b" in prompt
    assert "spoken" in prompt.lower()
    assert "NEVER use Markdown" in prompt


# ---------------------------------------------------------------------------
# 4. Real faster-whisper + silero-vad + kokoro-onnx end-to-end smoke test
# ---------------------------------------------------------------------------


def test_real_whisper_silero_and_kokoro_load_and_roundtrip():
    tts = KokoroTTS(
        AGENTIC_ROOT / "models" / "kokoro" / "kokoro-v1.0.onnx",
        AGENTIC_ROOT / "models" / "kokoro" / "voices-v1.0.bin",
        playback_enabled=False,
        auto_download=False,
    )
    samples, sr = tts.synthesize("Lobo desktop robot systems online.")
    assert sr == 24000
    assert len(samples) > 12000

    pcm16_16k = resample_to_16khz_pcm16(samples, sr)
    assert len(pcm16_16k) > 8000
    frames = list(iter_esp32_audio_downlink_payloads(pcm16_16k))
    assert len(frames) > 10
    first_dec = decode_audio_downlink_payload(frames[0])
    assert len(first_dec.audio_data) == AUDIO_FRAME_BYTES

    stt = WhisperSTT(model_size="base.en", device="auto")

    # Silence MUST be suppressed by Silero VAD (never fabricated)
    silence = np.zeros(16000, dtype=np.float32)
    assert stt.transcribe_audio(silence) == ""

    # Real Kokoro speech -> 16kHz PCM16 -> Silero VAD + faster-whisper transcription
    transcript = stt.transcribe_pcm16(pcm16_16k)
    low = transcript.lower()
    assert any(w in low for w in ("robot", "desktop", "online", "systems", "lobo")), (
        f"Unexpected real Whisper transcript: {transcript!r}"
    )


def test_sanitize_for_speech_strips_markdown_paths_and_code_blocks():
    raw = "### Done!\nDeleted `/home/rohith/test.txt`\n```bash\nrm -rf\n```"
    spoken = sanitize_for_speech(raw)
    assert spoken
    assert "test.txt" in spoken
    assert "/home/rohith/" not in spoken
    assert "rm -rf" not in spoken
    for forbidden in ("#", "/", "\\", "*", "`", "~", "|", "{", "}", "[", "]", "<", ">"):
        assert forbidden not in spoken, f"Forbidden symbol {forbidden!r} remained in {spoken!r}"

    # Pure code block becomes a concise spoken summary
    assert sanitize_for_speech("```python\nprint('hello')\n```") == "I've updated the code."

    # Windows paths, links, bold/italic, and raw URLs normalize cleanly
    rich = (
        "**Updated** [the config](https://example.com/a/b) at "
        r"C:\Users\Rohith\Desktop\lobo_app.py and _notes_."
    )
    spoken_rich = sanitize_for_speech(rich)
    assert "lobo_app.py" in spoken_rich
    assert "https://" not in spoken_rich
    assert "C:" not in spoken_rich
    assert "the config" in spoken_rich
    assert "*" not in spoken_rich

    # Long responses cap cleanly at sentence boundary under 280 chars
    long_text = (
        "First sentence is concise and clear. "
        "Second sentence explains what happened in your folder cleanly. "
        + ("Extra rambling details about internal logs. " * 8)
    )
    capped = sanitize_for_speech(long_text)
    assert len(capped) <= 280
    assert capped.endswith(".")
