from __future__ import annotations

import json
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import pytest

from brain.bus import BrainBus
from brain.config import load_config
from brain.consent_gate import ConsentGate
from brain.hermes_agent import HermesBrainAgent
from brain.main import _start_virtual_esp32_http
from brain.provider_manager import ProviderManager
from brain.sd_manager import SDCardManager
from brain.widgets_store import WidgetsStore


def test_widgets_store_crud_and_compact_payload(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    store = WidgetsStore(data_dir)

    # 1. Defaults exist (DEFAULT_WIDGETS and DEFAULT_AUTOMATIONS)
    initial_widgets = store.get_widgets()
    assert len(initial_widgets) >= 3

    # 2. Add widget
    w1 = {
        "id": "test-w1",
        "title": "CPU TEMP",
        "value": "52°C",
        "metric": "52°C",
        "icon": "zap",
        "color": "#00f0ff",
        "source": "system_stat",
        "interval": 5,
    }
    widgets = store.save_widget(w1)
    saved = [w for w in widgets if w["id"] == "test-w1"][0]
    assert saved["title"] == "CPU TEMP"
    assert saved["metric"] == "52°C"
    assert saved["color"] == "#00f0ff"

    # 3. Update widget
    w1_updated = dict(w1, metric="58°C")
    widgets = store.save_widget(w1_updated)
    updated = [w for w in widgets if w["id"] == "test-w1"][0]
    assert updated["metric"] == "58°C"

    # 4. Compact robot payload
    compact = store.build_compact_robot_payload()
    assert compact["type"] == "widget_config"
    assert "widgets" in compact
    assert any(w["title"] == "CPU TEMP" for w in compact["widgets"])

    # 5. Delete widget
    remaining = store.delete_widget("test-w1")
    assert not any(w["id"] == "test-w1" for w in remaining)

    # 6. Automations CRUD
    a1 = {
        "id": "auto-1",
        "trigger": "touch_right",
        "condition": "always",
        "action": "show_widget",
        "payload": "CPU TEMP",
        "enabled": True,
    }
    autos = store.save_automation(a1)
    assert any(a["id"] == "auto-1" for a in autos)

    rem_a = store.delete_automation("auto-1")
    assert not any(a["id"] == "auto-1" for a in rem_a)


def test_sd_card_manager_all_file_types_and_sync(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    sd = SDCardManager(data_dir)

    # 1. Default README file created
    files = sd.list_files()
    assert len(files) >= 1
    assert any("README" in f["name"] for f in files)

    # 2. Upload text file
    sd.save_upload("notes.txt", b"Hello from SD vault!")
    files = sd.list_files()
    note_file = [f for f in files if f["name"] == "notes.txt"][0]
    assert note_file["name"] == "notes.txt"
    assert note_file["isText"] is True
    assert note_file["syncStatus"] == "Pending ESP32"

    # 3. Read and write text content
    text = sd.read_text_content("notes.txt")
    assert text == "Hello from SD vault!"

    info = sd.write_text_content("notes.txt", "Updated SD text content!")
    assert info["name"] == "notes.txt"
    assert sd.read_text_content("notes.txt") == "Updated SD text content!"

    # 4. Upload binary firmware file (*/* all file types)
    bin_data = bytes([0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF] * 100)
    sd.save_upload("firmware_update.bin", bin_data)
    p = sd.get_file_path("firmware_update.bin")
    assert p is not None
    assert p.read_bytes() == bin_data

    # 5. Delete file
    deleted = sd.delete_file("firmware_update.bin")
    assert deleted is True
    assert sd.get_file_path("firmware_update.bin") is None


def test_rest_api_phase7_endpoints(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<!DOCTYPE html><html><body>UI</body></html>", encoding="utf-8")

    data_dir = tmp_path / "data"
    env_file = tmp_path / ".env"
    env_file.write_text(
        "LLM_PROVIDER=openrouter\n"
        "LLM_MODEL=openrouter/auto\n"
        "OPENROUTER_API_KEY=test_key_12345\n",
        encoding="utf-8",
    )
    cfg = load_config(env_file=env_file, override=True)
    gate = ConsentGate()
    hermes = HermesBrainAgent(cfg, gate)
    prov_mgr = ProviderManager(env_file)
    widgets_store = WidgetsStore(data_dir)
    sd_mgr = SDCardManager(data_dir)
    bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)

    httpd = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        provider_mgr=prov_mgr,
        widgets_store=widgets_store,
        sd_mgr=sd_mgr,
        bus=bus,
        hermes_agent=hermes,
    )
    port = httpd.server_port
    base_url = f"http://127.0.0.1:{port}"

    try:
        # 1. GET /api/settings
        with urllib.request.urlopen(f"{base_url}/api/settings") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert "config" in data
            assert "providers" in data

        # 2. POST /api/settings (Hot-reload LLM Provider & Kokoro Voice)
        req = urllib.request.Request(
            f"{base_url}/api/settings",
            data=json.dumps({
                "provider": "zai",
                "model": "glm-4.7-flash",
                "api_key": "zai_test_key_123",
                "response_language": "en-gb",
                "tts_engine": "kokoro",
                "tts_voice": "bf_alice",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert data["config"]["provider"] == "zai"
            assert data["config"]["model"] == "glm-4.7-flash"
            assert data["config"]["base_url"] == "https://api.z.ai/api/paas/v4/"
            assert data["config"]["response_language"] == "en-gb"
            assert data["config"]["tts_voice"] == "bf_alice"
            assert hermes.model == "glm-4.7-flash"
            assert hermes.provider == "zai"
            assert hermes.base_url == "https://api.z.ai/api/paas/v4/"

        # 3. GET /api/widgets & POST /api/widgets
        req_w = urllib.request.Request(
            f"{base_url}/api/widgets",
            data=json.dumps({
                "id": "weather-widget-test",
                "title": "WEATHER",
                "value": "29°C Sunny",
                "metric": "29°C Sunny",
                "icon": "weather",
                "color": "#00f0ff",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_w) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert any(w["id"] == "weather-widget-test" for w in data["widgets"])
            wid = "weather-widget-test"

        # 4. POST /api/widgets/push
        req_push = urllib.request.Request(
            f"{base_url}/api/widgets/push",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_push) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert data["pushed"] is True
            assert "compact" in data

        # 5. GET /api/automations & POST /api/automations
        req_auto = urllib.request.Request(
            f"{base_url}/api/automations",
            data=json.dumps({
                "id": "auto-test-1",
                "trigger": "touch_right",
                "condition": "always",
                "action": "speak_phrase",
                "payload": "Welcome home!",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req_auto) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            aid = "auto-test-1"

        # 6. DELETE /api/automations/<id>
        del_auto_req = urllib.request.Request(
            f"{base_url}/api/automations/{aid}",
            method="DELETE",
        )
        with urllib.request.urlopen(del_auto_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert not any(a.get("id") == aid for a in data["automations"])

        # 7. POST /api/sd/upload (upload file)
        file_payload = b"Sample SD Card Configuration File"
        up_req = urllib.request.Request(
            f"{base_url}/api/sd/upload?filename=config.json",
            data=file_payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(up_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert any(f["name"] == "config.json" for f in data["files"])

        # 8. GET /api/sd/content/config.json
        with urllib.request.urlopen(f"{base_url}/api/sd/content/config.json") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert data["content"] == "Sample SD Card Configuration File"

        # 9. POST /api/sd/save/config.json
        save_req = urllib.request.Request(
            f"{base_url}/api/sd/save/config.json",
            data=json.dumps({"content": "Updated Config Payload"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(save_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"

        # 10. GET /api/sd/download/config.json
        with urllib.request.urlopen(f"{base_url}/api/sd/download/config.json") as resp:
            assert resp.status == 200
            downloaded = resp.read()
            assert downloaded == b"Updated Config Payload"

        # 11. POST /api/sd/sync
        sync_req = urllib.request.Request(
            f"{base_url}/api/sd/sync",
            data=b"{}",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(sync_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert "synced_count" in data

        # 12. DELETE /api/sd/files/config.json
        del_sd_req = urllib.request.Request(
            f"{base_url}/api/sd/files/config.json",
            method="DELETE",
        )
        with urllib.request.urlopen(del_sd_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"

        # 13. DELETE /api/widgets/<id>
        del_w_req = urllib.request.Request(
            f"{base_url}/api/widgets/{wid}",
            method="DELETE",
        )
        with urllib.request.urlopen(del_w_req) as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"

    finally:
        httpd.shutdown()
        httpd.server_close()
