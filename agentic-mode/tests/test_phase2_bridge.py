"""Phase 2 WebSocket bridge tests for dynamic-island/brain_client.py against real BrainBus."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from pathlib import Path

import websockets

AGENTIC_ROOT = Path(__file__).resolve().parent.parent
DYNAMIC_ISLAND_DIR = AGENTIC_ROOT / "dynamic-island"
if str(AGENTIC_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENTIC_ROOT))
if str(DYNAMIC_ISLAND_DIR) not in sys.path:
    sys.path.insert(0, str(DYNAMIC_ISLAND_DIR))

from brain.bus import BrainBus
from brain.consent_gate import ConsentGate
from brain.main import BrainTurnCoordinator
from brain_client import (
    DEFAULT_BRAIN_WS_URL,
    AsyncBrainConnector,
    build_media_update_payload,
    resolve_brain_ws_url,
)


def test_brain_client_env_url_and_media_payload(monkeypatch):
    monkeypatch.delenv("BRAIN_WS_URL", raising=False)
    assert resolve_brain_ws_url() == DEFAULT_BRAIN_WS_URL

    monkeypatch.setenv("BRAIN_WS_URL", "ws://192.168.122.1:8765")
    assert resolve_brain_ws_url() == "ws://192.168.122.1:8765"
    assert resolve_brain_ws_url("ws://10.0.0.2:8765") == "ws://10.0.0.2:8765"

    payload = build_media_update_payload("Blinding Lights", "The Weeknd", 75.5, 200.0, True)
    assert payload == {
        "type": "media_update",
        "title": "Blinding Lights",
        "artist": "The Weeknd",
        "position": 75.5,
        "duration": 200.0,
        "pos": 75.5,
        "dur": 200.0,
        "playing": True,
    }


def test_brain_client_connector_end_to_end_and_reconnect():
    async def _scenario() -> None:
        gate = ConsentGate(timeout_ms=2000)
        voice_triggers = 0

        async def _on_voice() -> None:
            nonlocal voice_triggers
            voice_triggers += 1

        bus = BrainBus(
            host="127.0.0.1",
            ui_port=0,
            esp32_port=0,
            consent_gate=gate,
            on_voice_trigger=_on_voice,
        )
        await bus.start()
        ui_port = bus.bound_ui_port
        ws_url = f"ws://127.0.0.1:{ui_port}"

        connections: list[bool] = []
        states: list[tuple[str, str]] = []
        challenges: list[dict] = []

        connector = AsyncBrainConnector(
            ws_url=ws_url,
            media_interval_sec=0.25,
            on_connection=connections.append,
            on_state=lambda s, d: states.append((s, d)),
            on_challenge=challenges.append,
        )
        connector.update_media("Levitating", "Dua Lipa", 30.0, 203.0, True)
        runner = asyncio.create_task(connector.run_forever())

        try:
            # Wait for initial connection and state + media_update delivery
            for _ in range(40):
                if connector.connected and bus.media.get("title") == "Levitating":
                    break
                await asyncio.sleep(0.05)

            assert connector.connected is True
            assert bus.media["title"] == "Levitating"
            assert bus.media["artist"] == "Dua Lipa"
            assert bus.media["dur"] == 203.0
            assert bus.media["playing"] is True
            assert ("IDLE", "Ready") in states

            # Trigger voice from Dynamic Island -> BrainBus callback fires
            assert connector.send_voice_trigger() is True
            for _ in range(30):
                if voice_triggers > 0:
                    break
                await asyncio.sleep(0.05)
            assert voice_triggers == 1

            # Broadcast THINKING and WAITING_2FA challenge -> connector receives both
            await bus.set_state("THINKING", "Hermes: list files")
            await bus.emit_2fa_challenge(
                {
                    "challengeId": "chal_p2",
                    "actionTitle": "Delete demo.txt",
                    "riskTier": "TIER_3_2FA_REQUIRED",
                    "expiresInMs": 10000,
                }
            )
            for _ in range(30):
                if challenges and any(s == "WAITING_2FA" for s, _ in states):
                    break
                await asyncio.sleep(0.05)
            assert any(s == "THINKING" for s, _ in states)
            assert any(s == "WAITING_2FA" for s, _ in states)
            assert challenges[-1]["challengeId"] == "chal_p2"

            # Simulate Brain restart on same port -> connector auto-reconnects cleanly
            await bus.stop()
            for _ in range(30):
                if not connector.connected:
                    break
                await asyncio.sleep(0.05)
            assert connector.connected is False

            bus2 = BrainBus(
                host="127.0.0.1",
                ui_port=ui_port,
                esp32_port=0,
                consent_gate=ConsentGate(timeout_ms=2000),
            )
            await bus2.start()
            try:
                for _ in range(60):
                    if connector.connected:
                        break
                    await asyncio.sleep(0.05)
                assert connector.connected is True
            finally:
                await bus2.stop()
        finally:
            connector.request_stop()
            await asyncio.wait_for(runner, timeout=3.0)

    asyncio.run(_scenario())


def test_voice_trigger_single_flight_and_2fa_from_dynamic_island():
    async def _scenario() -> None:
        secret = bytes.fromhex("22" * 32)
        gate = ConsentGate(timeout_ms=3000, shared_secret=secret)

        mic_started = threading.Event()
        mic_release = threading.Event()
        mic_calls = 0
        hermes_calls: list[str] = []
        tts_calls: list[str] = []

        class _StubSTT:
            def capture_utterance_from_mic(self) -> str:
                nonlocal mic_calls
                mic_calls += 1
                mic_started.set()
                mic_release.wait(timeout=2.0)
                if mic_calls == 1:
                    raise RuntimeError("transient mic error")
                return "list files please"

            def transcribe_pcm16(self, _pcm: bytes) -> str:
                return ""

        class _StubHermes:
            def run_prompt(self, text: str) -> str:
                hermes_calls.append(text)
                return "Done, I listed your folder."

        class _StubTTS:
            async def speak(self, text: str, **_kwargs) -> bytes:
                tts_calls.append(text)
                return b""

        bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)
        coordinator = BrainTurnCoordinator(
            bus=bus,
            stt=_StubSTT(),
            tts=_StubTTS(),
            hermes=_StubHermes(),
            voice_debounce_sec=0.05,
        )
        bus._voice_debounce_sec = 0.05
        bus.on_voice_trigger = coordinator.handle_voice_trigger
        bus.on_text_command = coordinator.process_user_text
        await bus.start()

        ws_url = f"ws://127.0.0.1:{bus.bound_ui_port}"
        challenges: list[dict] = []
        connector = AsyncBrainConnector(
            ws_url=ws_url,
            media_interval_sec=0.5,
            voice_debounce_sec=0.0,
            on_challenge=challenges.append,
        )
        runner = asyncio.create_task(connector.run_forever())

        try:
            for _ in range(40):
                if connector.connected:
                    break
                await asyncio.sleep(0.05)
            assert connector.connected is True

            # Burst of 4 voice_trigger packets while STT is blocked -> only 1 STT run!
            async with websockets.connect(ws_url) as raw_ws:
                await raw_ws.recv()
                for _ in range(4):
                    await raw_ws.send(json.dumps({"type": "voice_trigger"}))
                for _ in range(40):
                    if mic_started.is_set():
                        break
                    await asyncio.sleep(0.02)
                assert mic_started.is_set()
                await raw_ws.send(json.dumps({"type": "voice_trigger"}))
                await asyncio.sleep(0.08)
                assert mic_calls == 1

                # First call raises mic error -> _voice_busy MUST reset to False and state -> IDLE
                mic_release.set()
                for _ in range(40):
                    if not bus._voice_busy and not coordinator._voice_busy and bus.state == "IDLE":
                        break
                    await asyncio.sleep(0.03)
                assert bus._voice_busy is False
                assert coordinator._voice_busy is False
                assert bus.state == "IDLE"

                # Subsequent voice_trigger MUST succeed end-to-end (STT -> Hermes -> TTS -> IDLE)
                await asyncio.sleep(0.08)
                assert connector.send_voice_trigger() is True
                for _ in range(50):
                    if len(tts_calls) == 1 and bus.state == "IDLE":
                        break
                    await asyncio.sleep(0.05)
                assert mic_calls == 2
                assert hermes_calls == ["list files please"]
                assert tts_calls == ["Done, I listed your folder."]
                assert bus.state == "IDLE"

            # Verify unsigned UI approval is rejected when shared_secret is configured,
            # while hardware-signed ear approval resolves ConsentGate.
            from brain.pb_protocol import compute_touch_2fa_hmac

            auth_task = asyncio.create_task(
                gate.authorize_async("terminal", {"command": "rm /tmp/island_test.txt"})
            )
            for _ in range(40):
                if challenges:
                    break
                await asyncio.sleep(0.03)
            assert challenges
            ch = challenges[-1]
            cid = ch["challengeId"]
            assert connector.send_2fa_decision(cid, "APPROVED_RIGHT_TOUCH") is True
            await asyncio.sleep(0.08)
            assert not auth_task.done()

            ts_ms = int(time.time() * 1000)
            sig = compute_touch_2fa_hmac(
                secret, cid, ch["nonce"], "APPROVED_RIGHT_TOUCH", ts_ms
            )
            ok, _ = gate.submit_touch_response(
                cid,
                "APPROVED_RIGHT_TOUCH",
                touch_timestamp_ms=ts_ms,
                signature_hex=sig,
                source="esp32_pb",
            )
            assert ok is True
            res = await auth_task
            assert res.approved is True
            assert res.decision == "APPROVED_RIGHT_TOUCH"
        finally:
            mic_release.set()
            connector.request_stop()
            await asyncio.wait_for(runner, timeout=3.0)
            await bus.stop()

    asyncio.run(_scenario())
