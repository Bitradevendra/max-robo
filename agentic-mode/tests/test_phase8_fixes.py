"""Comprehensive verification suite for Phase 8 Fixes & Laptop-Driven Runtime."""

from __future__ import annotations

import asyncio
import datetime as _dt
import io
import json
import os
import urllib.error
import urllib.request
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from brain.automation_scheduler import BUILTIN_AUTOMATION_TEMPLATES, AutomationScheduler
from brain.bus import BrainBus
from brain.config import load_config
from brain.consent_gate import ConsentGate
from brain.hermes_agent import HermesBrainAgent
from brain.main import _start_virtual_esp32_http
from brain.provider_manager import ProviderManager
from brain.sd_manager import SDCardManager
from brain.tts_kokoro import KokoroTTS, resample_to_16khz_pcm16
from brain.tts_multi import MultiTTSManager
from brain.widget_runtime import WidgetRuntime, execute_widget_code, validate_widget_code

AGENTIC_ROOT = Path(__file__).resolve().parent.parent


# ==============================================================================
# 1. HERMES 401 & STRICT PROVIDER KEY/URL ISOLATION
# ==============================================================================

def test_provider_isolation_and_preflight_no_401(tmp_path: Path, monkeypatch) -> None:
    for var in ("ZAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "LLM_API_KEY", "LLM_BASE_URL"):
        monkeypatch.delenv(var, raising=False)

    env_file = tmp_path / ".env"
    # Simulate stale OpenRouter URL left in .env while Z.ai is active
    env_file.write_text(
        "\n".join([
            "LLM_PROVIDER=zai",
            "LLM_MODEL=glm-4.7-flash",
            "LLM_BASE_URL=https://openrouter.ai/api/v1",
            "OPENROUTER_API_KEY=sk-or-v1-stale-openrouter-key",
            "ZAI_API_KEY=real-zai-test-key.secret",
            f"HERMES_HOME_DIR={tmp_path / 'hermes_home'}",
        ]),
        encoding="utf-8",
    )

    cfg = load_config(env_file=env_file, override=True)
    assert cfg.llm_provider == "zai"
    assert cfg.llm_base_url == "https://api.z.ai/api/paas/v4/"
    assert cfg.llm_api_key == "real-zai-test-key.secret"

    gate = ConsentGate(timeout_ms=500)
    hermes = HermesBrainAgent(cfg, gate)
    assert hermes.provider == "zai"
    assert hermes.base_url == "https://api.z.ai/api/paas/v4/"
    assert hermes.api_key == "real-zai-test-key.secret"
    assert "api.z.ai" in str(hermes._agent.client.base_url)

    # Switch to gemini when NO GEMINI_API_KEY is configured:
    # Must NOT leak Z.ai/OpenRouter key and must return clear pre-flight message instead of HTTP 401
    prov_mgr = ProviderManager(env_file)
    current = prov_mgr.apply_settings_update({"provider": "gemini", "model": "gemini-3.8-flash"})
    assert current["provider"] == "gemini"
    assert current["base_url"] == "https://generativelanguage.googleapis.com/v1beta/openai/"
    assert current["api_key"] == ""

    hermes.reconfigure(
        provider=current["provider"],
        model=current["model"],
        api_key=current["api_key"],
        base_url=current["base_url"],
    )
    reply = hermes.run_prompt("hello")
    assert "No API key configured for gemini" in reply

    # Now save real GEMINI_API_KEY -> updates .env, os.environ, and initializes client with Gemini URL
    current2 = prov_mgr.apply_settings_update({
        "provider": "gemini",
        "model": "gemini-3.8-flash",
        "api_key": "real-gemini-test-key",
    })
    assert os.environ["GEMINI_API_KEY"] == "real-gemini-test-key"
    assert current2["api_key"] == "real-gemini-test-key"
    assert current2["base_url"] == "https://generativelanguage.googleapis.com/v1beta/openai/"

    hermes.reconfigure(
        provider=current2["provider"],
        model=current2["model"],
        api_key=current2["api_key"],
        base_url=current2["base_url"],
    )
    assert "generativelanguage.googleapis.com" in str(hermes._agent.client.base_url)
    assert hermes._agent.client.api_key == "real-gemini-test-key"


# ==============================================================================
# 2. KOKORO v1.0 CATALOG + REAL 24KHZ WAV + ZERO SPEECHSYNTHESIS
# ==============================================================================

def test_kokoro_catalog_24khz_wav_and_no_edge_or_browser_tts(tmp_path: Path) -> None:
    kokoro = KokoroTTS(
        AGENTIC_ROOT / "models" / "kokoro" / "kokoro-v1.0.onnx",
        AGENTIC_ROOT / "models" / "kokoro" / "voices-v1.0.bin",
        playback_enabled=False,
    )
    assert hasattr(kokoro, "samples_to_pcm16")

    tts_mgr = MultiTTSManager(
        kokoro_tts=kokoro,
        audio_cache_dir=tmp_path / "audio",
        playback_enabled=False,
    )
    catalog = tts_mgr.get_catalog()
    langs = catalog["languages"]

    assert set(langs.keys()) == {"en-us", "en-gb", "hi", "ja", "cmn", "es", "fr-fr", "it", "pt-br", "te-IN"}
    assert langs["te-IN"]["requires_fallback"] is True
    for forbidden in ("ta-IN", "kn-IN", "ml-IN", "de-DE", "bn-IN"):
        assert forbidden not in langs
    assert "edge_voices" not in catalog
    assert "af_heart" in [v["id"] for v in langs["en-us"]["voices"]]
    assert "hf_alpha" in [v["id"] for v in langs["hi"]["voices"]]

    # Telugu te-IN reports fallback requirement explicitly instead of silently dropping
    tts_mgr.reconfigure(engine="edge-tts", language="te-IN", voice="te-IN-MohanNeural")
    assert tts_mgr.engine == "kokoro"
    assert tts_mgr.requested_language == "te-IN"
    assert tts_mgr.fallback_required is True
    assert "fallback" in tts_mgr.fallback_note.lower()
    assert tts_mgr.language == "en-us"
    assert tts_mgr.voice == "af_heart"

    # Speak produces native 24,000 Hz WAV cleanly via kokoro-onnx
    wav_bytes = asyncio.run(tts_mgr.speak("Kokoro neural voice test.", play_local=False))
    assert wav_bytes.startswith(b"RIFF")
    with wave.open(io.BytesIO(wav_bytes), "rb") as w:
        assert w.getnchannels() == 1
        assert w.getsampwidth() == 2
        assert w.getframerate() == 24000
        assert w.getnframes() > 2000

    # ESP32 16 kHz resampler works without clipping
    pcm16k = resample_to_16khz_pcm16(np.ones(2400, dtype=np.float32) * 1.5, 24000)
    assert len(pcm16k) == 1600 * 2

    # Confirm zero window.speechSynthesis inside desktop-ui/
    for p in (AGENTIC_ROOT / "desktop-ui").glob("*"):
        if p.is_file() and p.suffix in {".js", ".html"}:
            assert "speechSynthesis" not in p.read_text(encoding="utf-8")


# ==============================================================================
# 3. LAPTOP CUSTOM WIDGET GENERATOR + 160x128 PRIMITIVES + SANDBOX
# ==============================================================================

def test_widget_sandbox_validation_and_primitive_execution(tmp_path: Path) -> None:
    # AST sandbox blocks unsafe modules
    with pytest.raises(ValueError, match="Disallowed"):
        validate_widget_code("import subprocess\ndef render(ctx): return []")
    with pytest.raises(ValueError, match="Disallowed"):
        validate_widget_code("def render(ctx): return eval('1+1')")

    # Real candle + bar + line + text rendering for 160x128 TFT
    candle_code = '''
def render(ctx):
    return {
        "bg": "#0f172a",
        "primitives": [
            {"op": "fill_rect", "x": 0, "y": 0, "w": 160, "h": 15, "color": "#1e293b"},
            {"op": "text", "x": 4, "y": 4, "text": "AAPL $228.50 +1.4%", "color": "#38bdf8", "size": 1},
            {"op": "line", "x1": 4, "y1": 115, "x2": 156, "y2": 115, "color": "#334155"},
            {"op": "candle", "x": 14, "w": 8, "o": 76, "h": 54, "l": 92, "c": 60, "bull": True},
            {"op": "candle", "x": 28, "w": 8, "o": 60, "h": 52, "l": 88, "c": 82, "bull": False},
            {"op": "bar", "x": 120, "y": 75, "w": 10, "h": 35, "color": "#22c55e"},
            {"op": "rect", "x": 2, "y": 18, "w": 156, "h": 106, "color": "#334155"}
        ]
    }
'''
    frame = execute_widget_code(candle_code, widget_id="w_aapl", name="AAPL Chart")
    assert frame["type"] == "widget_frame"
    assert frame["width"] == 160
    assert frame["height"] == 128
    ops = [p["op"] for p in frame["primitives"]]
    assert {"fill_rect", "text", "line", "candle", "bar", "rect"} <= set(ops)
    bull_c = [p for p in frame["primitives"] if p["op"] == "candle" and p["bull"]][0]
    assert bull_c["color"] == "#22c55e"
    bear_c = [p for p in frame["primitives"] if p["op"] == "candle" and not p["bull"]][0]
    assert bear_c["color"] == "#ef4444"


def test_widget_and_automation_rest_endpoints_end_to_end(tmp_path: Path, monkeypatch) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<html><body>OK</body></html>", encoding="utf-8")

    data_dir = tmp_path / "data"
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
    gate = ConsentGate(timeout_ms=200)
    hermes = HermesBrainAgent(cfg, gate)
    prov_mgr = ProviderManager(env_file)
    tts_mgr = MultiTTSManager(audio_cache_dir=data_dir / "audio", playback_enabled=False)
    bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)
    widget_runtime = WidgetRuntime(data_dir, bus=bus)
    scheduler = AutomationScheduler(data_dir, bus=bus, consent_gate=gate, hermes=hermes, tts=tts_mgr)

    # Stub structured LLM responses on HermesBrainAgent
    def _fake_structured(sys_p: str, usr_p: str) -> dict[str, Any]:
        if "widget" in sys_p.lower():
            return {
                "name": "AAPL Live Chart",
                "refresh_seconds": 15,
                "code": (
                    "def render(ctx):\n"
                    "    return {\n"
                    "        'bg': '#0f172a',\n"
                    "        'primitives': [\n"
                    "            {'op': 'text', 'x': 4, 'y': 4, 'text': 'AAPL $229.10', 'color': '#22c55e', 'size': 1},\n"
                    "            {'op': 'candle', 'x': 20, 'w': 8, 'o': 75, 'h': 50, 'l': 95, 'c': 62, 'bull': True}\n"
                    "        ]\n"
                    "    }\n"
                ),
            }
        return {
            "name": "Internship Inbox Check",
            "schedule_type": "daily",
            "schedule_time": "09:00",
            "interval_minutes": 0,
            "cron": "0 9 * * *",
            "task_instruction": "Check inbox for internship emails and read summary aloud.",
            "notify_esp32": True,
            "requires_2fa": False,
        }

    monkeypatch.setattr(hermes, "generate_structured_json", _fake_structured)
    monkeypatch.setattr(hermes, "run_prompt", lambda txt: f"Completed: {txt[:30]}")

    httpd = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        provider_mgr=prov_mgr,
        tts_mgr=tts_mgr,
        hermes_agent=hermes,
        bus=bus,
        widget_runtime=widget_runtime,
        scheduler=scheduler,
        sd_mgr=SDCardManager(vault_dir=data_dir / "sd_vault"),
    )
    base_url = f"http://127.0.0.1:{httpd.server_port}"

    try:
        # 1. Verify GET /api/tts/catalog returns ONLY Kokoro languages
        with urllib.request.urlopen(f"{base_url}/api/tts/catalog") as resp:
            cat = json.loads(resp.read().decode("utf-8"))
            assert cat["engine"] == "kokoro"
            assert "te-IN" in cat["languages"]
            assert cat["languages"]["te-IN"]["requires_fallback"] is True
            assert "ta-IN" not in cat["languages"]
            assert "af_heart" in [v["id"] for v in cat["languages"]["en-us"]["voices"]]

        # 2. Verify POST /api/widgets/generate saves to data/custom_widgets/ & streams primitives
        req_gen_w = urllib.request.Request(
            f"{base_url}/api/widgets/generate",
            data=json.dumps({"prompt": "Create a live stock candlestick chart widget for AAPL"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_gen_w) as resp:
            wdata = json.loads(resp.read().decode("utf-8"))
            assert wdata["status"] == "ok"
            assert wdata["widget"]["name"] == "AAPL Live Chart"
            wid = wdata["widget"]["id"]
            assert (data_dir / "custom_widgets" / f"{wid}.json").is_file()
            assert wdata["frame"]["primitives"][1]["op"] == "candle"

        # 3. Verify GET /api/automations starts with ONLY the 3 basic built-in templates
        with urllib.request.urlopen(f"{base_url}/api/automations") as resp:
            adata = json.loads(resp.read().decode("utf-8"))
            names = [a["name"] for a in adata["automations"]]
            assert names == ["Daily Email Check", "Send Email", "Send WhatsApp Message"]
            tpl_send_wa = next(a for a in adata["automations"] if a["id"] == "tpl-send-whatsapp")
            assert tpl_send_wa["requires_2fa"] is True

        # 4. Verify POST /api/automations/generate creates structured laptop job
        req_gen_a = urllib.request.Request(
            f"{base_url}/api/automations/generate",
            data=json.dumps({"prompt": "Every day at 9 AM check my inbox for internship emails and read them aloud"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_gen_a) as resp:
            gdata = json.loads(resp.read().decode("utf-8"))
            assert gdata["status"] == "ok"
            assert gdata["automation"]["schedule_time"] == "09:00"
            assert gdata["automation"]["requires_2fa"] is False

        # 5. Verify Tier-3 2FA blocks Send Email / WhatsApp when not physically approved
        req_run_wa = urllib.request.Request(
            f"{base_url}/api/automations/tpl-send-whatsapp/run",
            data=json.dumps({"wait": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_run_wa) as resp:
            rdata = json.loads(resp.read().decode("utf-8"))
            assert rdata["status"] == "denied"

        # 6. Verify daily scheduler fires when clock matches 08:00 and skips second fire same day
        async def _check_sched() -> None:
            scheduler.hermes = hermes
            scheduler.tts = None
            dt_0800 = _dt.datetime(2026, 11, 30, 8, 0, 5)
            launched1 = await scheduler.check_due_jobs(dt_0800)
            assert "tpl-daily-email-check" in launched1
            await asyncio.sleep(0.15)
            launched2 = await scheduler.check_due_jobs(dt_0800)
            assert "tpl-daily-email-check" not in launched2

        asyncio.run(_check_sched())

    finally:
        httpd.shutdown()
        httpd.server_close()


def test_linux_launcher_script_has_status_restart_and_live_logs() -> None:
    script = (AGENTIC_ROOT / "packaging" / "linux" / "start_lobo_desktop.sh").read_text(encoding="utf-8")
    assert 'BRAIN_MATCH="${AGENTIC_ROOT}/brain/main.py"' in script
    assert 'pgrep -f -- "${BRAIN_MATCH}"' in script
    assert "[STATUS]" in script
    assert "--restart" in script
    assert "PYTHONUNBUFFERED=1" in script
    assert "/tmp/lobo_brain_desktop.log" in script
    assert "tail -n 20 -f" in script
    assert "trap cleanup EXIT INT TERM" in script
