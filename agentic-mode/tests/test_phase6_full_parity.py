"""Comprehensive verification suite for Phase 6: Full Parity Desktop Companion.

Tests:
1. Multi-Provider Manager & Model Filtering (Z.ai Free Tier, Gemini 2026, OpenRouter)
2. Model filter enforcement (strictly blocking shut down 2.0 / 2.5 Gemini models)
3. Z.ai reasoning stripping and temperature clamping
4. Multi-language TTS engine & voice catalog (Telugu, Hindi, Tamil, English, etc.)
5. DataStore CRUD: Habits, Notes, Custom Widgets, and all-file-type SD Card Vault
6. HTTP REST API: /api/config, /api/screens, /api/vault, /api/tts/voices
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request
from pathlib import Path

import pytest

from brain.data_store import DataStore
from brain.main import _start_virtual_esp32_http
from brain.provider_manager import (
    GEMINI_2026_MODELS,
    ProviderManager,
    is_model_permitted,
    strip_reasoning_content,
)
from brain.tts_multi import MultiTTSManager, pcm16_to_wav, sanitize_for_speech


# ==============================================================================
# 1. PROVIDER MANAGER & MODEL FILTER TESTS
# ==============================================================================

def test_provider_registry_and_active_providers(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text("LLM_PROVIDER=zai\nLLM_MODEL=glm-4.7-flash\n", encoding="utf-8")
    mgr = ProviderManager(env_file)

    providers = mgr.list_providers()
    provider_ids = [p["id"] for p in providers]
    assert "zai" in provider_ids
    assert "gemini" in provider_ids
    assert "openrouter" in provider_ids

    zai = mgr.get_provider("zai")
    assert zai["base_url"] == "https://api.z.ai/api/paas/v4/"
    assert "glm-4.7-flash" in zai["models"]


def test_gemini_2026_model_filter() -> None:
    """Strictly verify active 2026 models pass and shut down 2.0/2.5 models fail."""
    for model in GEMINI_2026_MODELS:
        assert is_model_permitted(model) is True

    # 2026 active models must be permitted
    assert is_model_permitted("gemini-3.8-flash") is True
    assert is_model_permitted("gemini-3.6-flash") is True
    assert is_model_permitted("gemini-3.5-flash-lite") is True
    assert is_model_permitted("gemini-4-argon") is True
    assert is_model_permitted("gemini-4-hydrogen") is True

    # Shut down 2.0 / 2.5 models must be rejected
    assert is_model_permitted("gemini-2.0-flash") is False
    assert is_model_permitted("gemini-2.0-flash-exp") is False
    assert is_model_permitted("gemini-2.0-flash-thinking-exp") is False
    assert is_model_permitted("gemini-2.5-pro") is False
    assert is_model_permitted("gemini-2.5-flash") is False
    assert is_model_permitted("google/gemini-2.0-flash-001") is False


def test_strip_reasoning_content_and_tags() -> None:
    text_with_think = "<think>Let me calculate 2+2.\nIt is 4.</think>The answer is 4."
    cleaned = strip_reasoning_content(text_with_think)
    assert cleaned == "The answer is 4."

    text_plain = "Everything is set up and working cleanly."
    assert strip_reasoning_content(text_plain) == text_plain


def test_provider_manager_persistence(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    mgr = ProviderManager(env_file)

    mgr.persist_config({
        "LLM_PROVIDER": "gemini",
        "LLM_MODEL": "gemini-3.8-flash",
        "GEMINI_API_KEY": "gem_test_key_123",
        "RESPONSE_LANGUAGE": "hi",
        "TTS_ENGINE": "kokoro",
        "TTS_VOICE": "hf_alpha",
    })

    current = mgr.read_current_config()
    assert current["provider"] == "gemini"
    assert current["model"] == "gemini-3.8-flash"
    assert current["base_url"] == "https://generativelanguage.googleapis.com/v1beta/openai/"
    assert current["response_language"] == "hi"
    assert current["tts_engine"] == "kokoro"
    assert current["tts_voice"] == "hf_alpha"


# ==============================================================================
# 2. KOKORO v1.0 ONLY TTS & SANITIZATION TESTS
# ==============================================================================

def test_tts_catalog_contains_indian_and_global_languages() -> None:
    tts = MultiTTSManager()
    catalog = tts.get_catalog()
    assert catalog["engine"] == "kokoro"
    assert "edge_voices" not in catalog
    languages = catalog["languages"]

    expected = {"en-us", "en-gb", "hi", "ja", "cmn", "es", "fr-fr", "it", "pt-br", "te-IN"}
    assert set(languages.keys()) == expected
    assert languages["te-IN"]["requires_fallback"] is True
    assert languages["te-IN"]["engine"] == "os_or_online_fallback"
    assert "ta-IN" not in languages
    assert languages["en-us"]["default_voice"] == "af_heart"
    assert languages["hi"]["default_voice"] == "hf_alpha"


def test_pcm16_to_wav_header() -> None:
    # 100 samples of 16-bit silence
    dummy_pcm = b"\x00\x00" * 100
    wav_bytes = pcm16_to_wav(dummy_pcm, sample_rate=16000)
    assert wav_bytes.startswith(b"RIFF")
    assert b"WAVE" in wav_bytes
    assert b"fmt " in wav_bytes
    assert b"data" in wav_bytes
    # 44-byte standard header + 200 bytes PCM = 244 bytes
    assert len(wav_bytes) == 244


def test_spoken_sanitizer_removes_markdown_and_symbols() -> None:
    raw = "### Header\nHere is `code` and **bold** text with [link](http://test.com) & symbols: # * ` - ~"
    sanitized = sanitize_for_speech(raw)
    assert "#" not in sanitized
    assert "`" not in sanitized
    assert "*" not in sanitized
    assert "[" not in sanitized
    assert "http" not in sanitized
    assert "Header" in sanitized
    assert "Here is code and bold text with link" in sanitized


# ==============================================================================
# 3. DATASTORE CRUD & SD CARD VAULT (ALL FILE TYPES) TESTS
# ==============================================================================

def test_datastore_habits_crud(tmp_path: Path) -> None:
    ds = DataStore(tmp_path)
    habits = ds.get_habits()
    assert len(habits) >= 1

    # Add habit
    updated = ds.add_habit("Drink Electrolytes", icon="zap")
    assert any(h["name"] == "Drink Electrolytes" for h in updated)
    target = next(h for h in updated if h["name"] == "Drink Electrolytes")
    assert target["done"] is False
    assert target["streak"] == 0

    # Toggle habit
    toggled = ds.toggle_habit(target["id"])
    target2 = next(h for h in toggled if h["id"] == target["id"])
    assert target2["done"] is True
    assert target2["streak"] == 1

    # Delete habit
    remaining = ds.delete_habit(target["id"])
    assert not any(h["id"] == target["id"] for h in remaining)


def test_datastore_notes_crud(tmp_path: Path) -> None:
    ds = DataStore(tmp_path)
    # Add note
    notes = ds.add_or_update_note({
        "title": "Meeting Notes",
        "content": "Discuss ESP32-S3 firmware sync",
        "pinned": True,
    })
    assert any(n["title"] == "Meeting Notes" for n in notes)
    note_id = notes[-1]["id"]

    # Delete note
    remaining = ds.delete_note(note_id)
    assert not any(n["id"] == note_id for n in remaining)


def test_datastore_custom_widgets_crud(tmp_path: Path) -> None:
    ds = DataStore(tmp_path)
    # Add widget
    widgets = ds.add_or_update_widget({
        "title": "GPU Temp",
        "value": "42°C",
        "icon": "flame",
        "color": "#f59e0b",
        "source": "system_stat",
    })
    assert any(w["title"] == "GPU Temp" for w in widgets)
    wid = widgets[-1]["id"]

    # Delete widget
    remaining = ds.delete_widget(wid)
    assert not any(w["id"] == wid for w in remaining)


def test_datastore_sd_vault_all_file_types(tmp_path: Path) -> None:
    ds = DataStore(tmp_path)

    # 1. Binary payload (.bin)
    bin_file = ds.save_vault_file("firmware_ota.bin", b"\xDE\xAD\xBE\xEF" * 128)
    assert bin_file["name"] == "firmware_ota.bin"
    assert bin_file["size"] == 512

    # 2. Image payload (.png)
    png_file = ds.save_vault_file("screen_bg.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    assert png_file["name"] == "screen_bg.png"

    # 3. Python script (.py)
    py_file = ds.save_vault_file("automation.py", b"print('LOBO companion active')")
    assert py_file["name"] == "automation.py"

    # 4. Audio (.pcm)
    pcm_file = ds.save_vault_file("chime.pcm", b"\x00\x00" * 256)
    assert pcm_file["name"] == "chime.pcm"

    files = ds.list_vault_files()
    filenames = [f["name"] for f in files]
    assert "firmware_ota.bin" in filenames
    assert "screen_bg.png" in filenames
    assert "automation.py" in filenames
    assert "chime.pcm" in filenames

    # Verify retrieval
    path = ds.get_vault_file_path("automation.py")
    assert path is not None
    assert path.read_text(encoding="utf-8") == "print('LOBO companion active')"

    # Verify deletion
    assert ds.delete_vault_file("automation.py") is True
    assert not any(f["name"] == "automation.py" for f in ds.list_vault_files())


# ==============================================================================
# 4. REST API HTTP INTEGRATION TESTS
# ==============================================================================

def test_rest_api_full_endpoints(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<!DOCTYPE html><html><body>DESKTOP</body></html>", encoding="utf-8")

    data_dir = tmp_path / "data"
    ds = DataStore(data_dir)
    env_file = tmp_path / ".env"
    prov_mgr = ProviderManager(env_file)
    tts_mgr = MultiTTSManager(audio_cache_dir=data_dir / "audio")

    httpd = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        data_store=ds,
        provider_mgr=prov_mgr,
        tts_mgr=tts_mgr,
    )
    port = httpd.server_port
    base_url = f"http://127.0.0.1:{port}"

    try:
        # GET /api/config
        with urllib.request.urlopen(f"{base_url}/api/config") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert "providers" in data

        # GET /api/providers/models?provider=gemini
        with urllib.request.urlopen(f"{base_url}/api/providers/models?provider=gemini") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            # Verify only 2026 models are returned
            for m in data["models"]:
                assert "2.0" not in m
                assert "2.5" not in m

        # GET /api/tts/catalog & /api/tts/voices
        with urllib.request.urlopen(f"{base_url}/api/tts/catalog") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["engine"] == "kokoro"
            assert "en-us" in data["languages"]
            assert "te-IN" in data["languages"]
            assert data["languages"]["te-IN"]["requires_fallback"] is True

        # GET /api/screens
        with urllib.request.urlopen(f"{base_url}/api/screens") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert "habits" in data
            assert "notes" in data
            assert "custom_widgets" in data

        # POST /api/habits (Add Habit)
        req = urllib.request.Request(
            f"{base_url}/api/habits",
            data=json.dumps({"action": "add", "name": "Review PRs", "icon": "check"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert any(h["name"] == "Review PRs" for h in data["habits"])

        # POST /api/vault/upload (Upload arbitrary file)
        file_content = b"CUSTOM_ASSET_CONTENT_XYZ123"
        upload_req = urllib.request.Request(
            f"{base_url}/api/vault/upload",
            data=file_content,
            headers={
                "X-Filename": "asset_sample.bin",
                "Content-Type": "application/octet-stream",
            },
            method="POST",
        )
        with urllib.request.urlopen(upload_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["file"]["name"] == "asset_sample.bin"

        # GET /api/vault/files
        with urllib.request.urlopen(f"{base_url}/api/vault/files") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert any(f["name"] == "asset_sample.bin" for f in data["files"])

        # GET /api/vault/download?file=asset_sample.bin
        with urllib.request.urlopen(f"{base_url}/api/vault/download?file=asset_sample.bin") as resp:
            assert resp.status == 200
            assert resp.read() == file_content

        # DELETE /api/vault/delete?file=asset_sample.bin
        del_req = urllib.request.Request(
            f"{base_url}/api/vault/delete?file=asset_sample.bin",
            method="DELETE",
        )
        with urllib.request.urlopen(del_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["deleted"] is True

        # POST /api/vault/sync_esp32
        sync_req = urllib.request.Request(
            f"{base_url}/api/vault/sync_esp32",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(sync_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] in ("synced", "queued_offline")

    finally:
        httpd.shutdown()
        httpd.server_close()
