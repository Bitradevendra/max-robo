"""Phase 9 Verification Suite:
1. Stale/double audio race condition eliminated (invalidation + unique audio_id + audio_ready ordering).
2. Raw HTTP/JSON API errors never spoken verbatim by TTS (short <=5-word alert only).
3. Z.ai model labels (Free vs Paid) & 3-tier token-saving router (<250 tokens on 'hi', 0 tokens on date/time, fail-fast on 429).
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
import websockets

from brain.bus import BrainBus
from brain.config import load_config
from brain.consent_gate import ConsentGate
from brain.hermes_agent import (
    HermesAPIError,
    HermesBrainAgent,
    build_lightweight_system_prompt,
    classify_api_error,
    classify_prompt_route,
    try_local_fast_path,
)
from brain.main import BrainTurnCoordinator, _start_virtual_esp32_http
from brain.provider_manager import ProviderManager, format_model_label, sort_models_for_provider
from brain.tts_kokoro import KokoroTTS
from brain.tts_multi import MultiTTSManager

AGENTIC_ROOT = Path(__file__).resolve().parent.parent


# ==============================================================================
# 1. STALE AUDIO INVALIDATION, UNIQUE AUDIO_ID & AUDIO_READY ORDERING
# ==============================================================================

def test_audio_invalidation_unique_ids_and_http_serving(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<html><body>OK</body></html>", encoding="utf-8")

    synth_started = threading.Event()
    allow_finish = threading.Event()

    class _ControlledKokoro:
        def get_supported_catalog(self) -> dict[str, Any]:
            return {"en-us": {"language_code": "en-us", "language_name": "American English", "default_voice": "af_heart", "voices": [{"id": "af_heart", "name": "Heart (Female)"}]}}

        def synthesize(self, text: str, *, voice: str = "af_heart", lang: str = "en-us"):
            if "SLOW_SECOND_TURN" in text:
                synth_started.set()
                allow_finish.wait(timeout=3.0)
                # Return distinct waveform length/amplitude for turn 2
                return np.full(4800, 0.25, dtype=np.float32), 24000
            return np.full(2400, 0.1, dtype=np.float32), 24000

    tts_mgr = MultiTTSManager(
        kokoro_tts=_ControlledKokoro(),  # type: ignore[arg-type]
        audio_cache_dir=tmp_path / "audio",
        playback_enabled=False,
    )
    httpd = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        tts_mgr=tts_mgr,
    )
    base_url = f"http://127.0.0.1:{httpd.server_port}"

    try:
        # Turn 1 completes
        wav1 = asyncio.run(tts_mgr.speak("First turn reply", play_local=False))
        id1 = tts_mgr.current_audio_id
        assert id1 and id1.startswith("aud-1-")
        assert wav1.startswith(b"RIFF")

        with urllib.request.urlopen(f"{base_url}/api/audio/{id1}") as r:
            assert r.status == 200
            assert r.read() == wav1

        with urllib.request.urlopen(f"{base_url}/api/audio/last") as r:
            assert r.status == 200
            assert r.read() == wav1

        # Turn 2 begins in background -> immediately invalidates Turn 1 and blocks mid-synthesis
        turn2_result: dict[str, Any] = {}

        def _run_turn2() -> None:
            wav2 = asyncio.run(tts_mgr.speak("SLOW_SECOND_TURN", play_local=False))
            turn2_result["wav"] = wav2
            turn2_result["id"] = tts_mgr.current_audio_id

        t2 = threading.Thread(target=_run_turn2, daemon=True)
        t2.start()
        assert synth_started.wait(timeout=2.0)

        # Mid-synthesis: /api/audio/last MUST NOT return Turn 1's stale WAV (must return 404)
        with pytest.raises(urllib.error.HTTPError) as err_info:
            urllib.request.urlopen(f"{base_url}/api/audio/last")
        assert err_info.value.code == 404

        # Let Turn 2 finish
        allow_finish.set()
        t2.join(timeout=3.0)
        id2 = turn2_result["id"]
        wav2 = turn2_result["wav"]
        assert id2 and id2.startswith("aud-2-") and id2 != id1
        assert wav2 != wav1

        # New ID and /api/audio/last now both serve Turn 2's WAV cleanly
        with urllib.request.urlopen(f"{base_url}/api/audio/{id2}") as r:
            assert r.status == 200
            assert r.read() == wav2
        with urllib.request.urlopen(f"{base_url}/api/audio/last") as r:
            assert r.status == 200
            assert r.read() == wav2
    finally:
        allow_finish.set()
        httpd.shutdown()
        httpd.server_close()


def test_coordinator_emits_audio_ready_only_after_synthesis_and_never_speaks_raw_api_errors(tmp_path: Path) -> None:
    kokoro = KokoroTTS(
        AGENTIC_ROOT / "models" / "kokoro" / "kokoro-v1.0.onnx",
        AGENTIC_ROOT / "models" / "kokoro" / "voices-v1.0.bin",
        playback_enabled=False,
    )
    tts_mgr = MultiTTSManager(
        kokoro_tts=kokoro,
        audio_cache_dir=tmp_path / "audio",
        playback_enabled=False,
    )
    spoken_inputs: list[str] = []
    orig_speak = tts_mgr.speak

    async def _recording_speak(text: str, **kwargs: Any) -> bytes:
        spoken_inputs.append(text)
        return await orig_speak(text, **kwargs)

    tts_mgr.speak = _recording_speak  # type: ignore[method-assign]

    turn_mode = {"mode": "ok"}

    class _StubHermes:
        def run_prompt(self, text: str) -> str:
            if turn_mode["mode"] == "429":
                raise HermesAPIError(
                    "API rate limit reached (HTTP 429). Wait a moment before retrying.",
                    spoken_alert="API rate limit reached.",
                    status_code=429,
                )
            if turn_mode["mode"] == "raw_json_return":
                return 'Error code: 429 - {"error": {"code": "1302", "message": "TPM limit exceeded"}}'
            return f"Short answer to {text}"

    class _StubSTT:
        def capture_utterance_from_mic(self) -> str:
            return ""

        def transcribe_pcm16(self, _b: bytes) -> str:
            return ""

    async def _scenario() -> None:
        gate = ConsentGate(timeout_ms=500)
        bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)
        coord = BrainTurnCoordinator(bus=bus, stt=_StubSTT(), tts=tts_mgr, hermes=_StubHermes())
        await bus.start()
        try:
            async with websockets.connect(f"ws://127.0.0.1:{bus.bound_ui_port}") as ws:
                await ws.recv()  # initial state

                # 1. Normal turn: `reply` has NO stale /api/audio/last; `audio_ready` arrives AFTER WAV ready
                await coord.process_user_text("say hello")
                events = []
                while True:
                    ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                    events.append(ev)
                    if ev.get("type") == "state" and ev.get("state") == "IDLE":
                        break

                types = [e["type"] for e in events]
                assert "reply" in types
                assert "audio_ready" in types
                assert types.index("reply") < types.index("audio_ready")
                reply_ev = next(e for e in events if e["type"] == "reply")
                assert "audio_url" not in reply_ev
                ready_ev = next(e for e in events if e["type"] == "audio_ready")
                aid1 = ready_ev["audio_id"]
                assert ready_ev["url"] == f"/api/audio/{aid1}"
                assert tts_mgr.get_wav_by_id(aid1).startswith(b"RIFF")

                # 2. HTTP 429 error -> clean UI error, short <=5-word TTS alert ONLY, distinct audio_id
                turn_mode["mode"] = "429"
                await coord.process_user_text("ask again")
                events2 = []
                while True:
                    ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                    events2.append(ev)
                    if ev.get("type") == "state" and ev.get("state") == "IDLE":
                        break

                err_ev = next(e for e in events2 if e["type"] == "error")
                assert "429" in err_ev["error"]
                assert "{" not in err_ev["error"]
                assert spoken_inputs[-1] == "API rate limit reached."
                assert len(spoken_inputs[-1].split()) <= 5
                ready2 = next(e for e in events2 if e["type"] == "audio_ready")
                assert ready2["audio_id"] != aid1

                # 3. Raw JSON 429 returned as string -> NEVER spoken verbatim to Kokoro
                turn_mode["mode"] = "raw_json_return"
                await coord.process_user_text("trigger json")
                while True:
                    ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                    if ev.get("type") == "state" and ev.get("state") == "IDLE":
                        break
                assert "1302" not in spoken_inputs[-1]
                assert "TPM" not in spoken_inputs[-1]
                assert spoken_inputs[-1] == "API rate limit reached."
        finally:
            await bus.stop()

    asyncio.run(_scenario())

    # Confirm frontend JS uses audio_ready + audio_id deduplication & .pause()/currentTime=0
    app_js = (AGENTIC_ROOT / "desktop-ui" / "app.js").read_text(encoding="utf-8")
    assert 'mtype === "audio_ready"' in app_js
    assert "lastPlayedAudioId" in app_js
    assert ".pause()" in app_js
    assert "currentTime = 0" in app_js


# ==============================================================================
# 2. Z.AI FREE MODEL LABELS + 3-TIER TOKEN-SAVING ROUTER + NO 429 RETRY STORM
# ==============================================================================

def test_zai_model_labels_and_dropdown_sorting(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<html><body>OK</body></html>", encoding="utf-8")

    env_file = tmp_path / ".env"
    env_file.write_text("LLM_PROVIDER=zai\nLLM_MODEL=glm-4.7-flash\n", encoding="utf-8")
    prov_mgr = ProviderManager(env_file)

    assert format_model_label("zai", "glm-4.7-flash") == "glm-4.7-flash (Free)"
    assert format_model_label("zai", "glm-4.5-flash") == "glm-4.5-flash (Free)"
    assert format_model_label("zai", "glm-4.6v-flash") == "glm-4.6v-flash (Free Vision)"
    assert format_model_label("zai", "glm-4.5") == "glm-4.5 (Paid)"

    # Even if API returns glm-4.5 first, sorter puts free flash models at the top
    sorted_m = sort_models_for_provider("zai", ["glm-4.5", "glm-4.5-flash", "glm-4.7-flash", "glm-4.6"])
    assert sorted_m[:2] == ["glm-4.7-flash", "glm-4.5-flash"]

    httpd = _start_virtual_esp32_http("127.0.0.1", 0, static_dir=tmp_path, desktop_dir=desktop_dir, provider_mgr=prov_mgr)
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{httpd.server_port}/api/providers/models?provider=zai") as r:
            data = json.loads(r.read().decode("utf-8"))
        assert data["models"][0] == "glm-4.7-flash"
        labels = [o["label"] for o in data["model_options"]]
        assert "glm-4.7-flash (Free)" in labels
        assert "glm-4.5-flash (Free)" in labels
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_three_tier_router_saves_tokens_and_fails_fast_on_429(tmp_path: Path, monkeypatch) -> None:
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

    # Check lean Hermes config
    assert hermes._agent._api_max_retries == 1
    assert hermes._agent.max_iterations == 10
    assert hermes._chat_client.max_retries == 0

    # Check route classification
    assert classify_prompt_route("What is the date and time?") == "local"
    assert classify_prompt_route("check battery status") == "local"
    assert classify_prompt_route("hi") == "chat"
    assert classify_prompt_route("how are you?") == "chat"
    assert classify_prompt_route("list files in /tmp") == "agent"
    assert classify_prompt_route("/agent tell me a joke") == "agent"
    assert classify_prompt_route("/chat check file.py") == "chat"

    chat_calls: list[dict[str, Any]] = []
    agent_calls: list[str] = []

    def _fake_chat_create(**kwargs: Any):
        chat_calls.append(kwargs)
        # Approximate token check on messages payload (zero tools, tiny sys prompt)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="Hey! Systems are online.", reasoning_content=None))],
            usage=SimpleNamespace(prompt_tokens=34, completion_tokens=8, total_tokens=42),
        )

    def _fake_agent_run(user_message: str, conversation_history: Any = None):
        agent_calls.append(user_message)
        return {
            "final_response": "I listed the folder files.",
            "messages": [{"role": "user", "content": user_message}, {"role": "assistant", "content": "Done"}],
            "api_calls": 1,
        }

    monkeypatch.setattr(hermes._chat_client.chat.completions, "create", _fake_chat_create)
    monkeypatch.setattr(hermes._agent, "run_conversation", _fake_agent_run)

    # Tier 1: Local fast-path uses 0 API calls and 0 tokens
    dt_reply = hermes.run_prompt("What is the date and time?")
    assert hermes.last_route == "local"
    assert hermes.last_usage["total_tokens"] == 0
    assert any(w in dt_reply for w in ("Today", "It is", "AM", "PM"))
    assert len(chat_calls) == 0 and len(agent_calls) == 0

    # Tier 2: Plain "hi" uses lightweight chat with ZERO tools, tiny <=60-tok sys prompt (<250 total prompt tokens)
    hi_reply = hermes.run_prompt("hi")
    assert hermes.last_route == "chat"
    assert hi_reply == "Hey! Systems are online."
    assert len(chat_calls) == 1 and len(agent_calls) == 0
    call_kw = chat_calls[0]
    assert "tools" not in call_kw
    assert call_kw["max_tokens"] == 200
    sys_msg = call_kw["messages"][0]["content"]
    assert len(sys_msg.split()) < 35  # Well below 60-token budget
    approx_prompt_tokens = sum(len(m["content"]) for m in call_kw["messages"]) / 3.5
    assert approx_prompt_tokens < 250

    # Verify sliding window caps lightweight chat history at 4 pairs (8 history + sys + current = 10 msgs)
    for i in range(6):
        hermes.run_prompt(f"hello turn {i}")
    assert len(chat_calls[-1]["messages"]) <= 1 + (4 * 2) + 1

    # Tier 3: Explicit action routes to Hermes AIAgent with tools
    act_reply = hermes.run_prompt("list files in /tmp")
    assert hermes.last_route == "agent"
    assert act_reply == "I listed the folder files."
    assert agent_calls == ["list files in /tmp"]

    # 429 fail-fast: single attempt only, no retry storm, raises clean HermesAPIError
    retry_attempts = {"n": 0}

    def _raise_429(**_kwargs: Any):
        retry_attempts["n"] += 1
        err = RuntimeError("Error code: 429 - {'error': {'message': 'Rate limit exceeded'}}")
        setattr(err, "status_code", 429)
        raise err

    monkeypatch.setattr(hermes._chat_client.chat.completions, "create", _raise_429)
    with pytest.raises(HermesAPIError) as exc_info:
        hermes.run_prompt("hi again")
    assert retry_attempts["n"] == 1
    assert exc_info.value.spoken_alert == "API rate limit reached."
    assert classify_api_error('{"error":{"code":503,"message":"unavailable"}}')[1] == "API temporarily unavailable."
