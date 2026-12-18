"""Phase 11 Verification Suite:
1. brain/main.py CORS headers (GET, POST, OPTIONS) and UDP 8444 discovery responder.
2. desktop-ui/ dual-mode (no hardcoded 127.0.0.1, LoboMobile bridge, 192.168.4.1/wifi modal).
3. desktop-ui/app_window.py _MEIPASS PyInstaller path resolution.
4. Android Capacitor + Kotlin Little Hermes project, build_apk.sh, build_lobo_windows.ps1, CI workflow, ESP32 pins safety.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import re
import socket
import sys
import urllib.request
from pathlib import Path

import websockets

from brain.bus import BrainBus
from brain.consent_gate import ConsentGate
from brain.data_store import DataStore
from brain.main import _start_virtual_esp32_http, start_udp_discovery_responder

AGENTIC_ROOT = Path(__file__).resolve().parent.parent


def test_http_cors_headers_on_api_and_options(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<html><body>OK</body></html>", encoding="utf-8")

    httpd = _start_virtual_esp32_http("127.0.0.1", 0, static_dir=tmp_path, desktop_dir=desktop_dir)
    base = f"http://127.0.0.1:{httpd.server_port}"
    try:
        with urllib.request.urlopen(f"{base}/health") as r:
            assert r.status == 200
            assert r.headers.get("Access-Control-Allow-Origin") == "*"
            assert "POST" in (r.headers.get("Access-Control-Allow-Methods") or "")

        req_opt = urllib.request.Request(f"{base}/api/settings", method="OPTIONS")
        with urllib.request.urlopen(req_opt) as r:
            assert r.status == 204
            assert r.headers.get("Access-Control-Allow-Origin") == "*"
            assert "Authorization" in (r.headers.get("Access-Control-Allow-Headers") or "")
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_udp_8444_discovery_responder_replies_with_brain_endpoint() -> None:
    async def _scenario() -> None:
        # Pick free UDP port first cleanly (fallback to ephemeral if 8444 bound in host)
        transport, _ = await start_udp_discovery_responder(
            host="127.0.0.1", udp_port=0, esp32_port=8443, ui_port=8765
        )
        assert transport is not None
        bound_port = transport.get_extra_info("sockname")[1]
        try:
            def _udp_roundtrip() -> dict:
                sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                sock.settimeout(2.0)
                try:
                    sock.sendto(b"LOBO_DISCOVER", ("127.0.0.1", bound_port))
                    raw, _ = sock.recvfrom(1024)
                    return json.loads(raw.decode("utf-8"))
                finally:
                    sock.close()

            msg = await asyncio.to_thread(_udp_roundtrip)
            assert msg["type"] == "lobo_brain"
            assert msg["port"] == 8443
            assert msg["ui_port"] == 8765
            assert msg["host"]
        finally:
            transport.close()

    asyncio.run(_scenario())


def test_desktop_ui_dual_mode_and_meipass_resolution(tmp_path: Path, monkeypatch) -> None:
    app_js = (AGENTIC_ROOT / "desktop-ui" / "app.js").read_text(encoding="utf-8")
    index_html = (AGENTIC_ROOT / "desktop-ui" / "index.html").read_text(encoding="utf-8")

    # Zero hardcoded 127.0.0.1 in app.js / index.html
    assert "127.0.0.1" not in app_js
    assert "127.0.0.1" not in index_html

    # Dual-mode & SoftAP setup present
    assert "phone_direct" in app_js and "laptop_brain" in app_js
    assert "LoboMobile" in app_js
    assert "http://192.168.4.1/wifi" in app_js
    assert 'id="wifi-setup-modal"' in index_html
    assert 'id="select-connection-mode"' in index_html
    assert 'id="mic-source-toggle"' in index_html
    assert 'data-mic-source="auto"' in index_html
    assert 'data-mic-source="phone"' in index_html
    assert 'data-mic-source="esp32"' in index_html
    assert 'id="select-mic-source"' in index_html
    assert "lobo_mic_source" in app_js and "triggerVoice" in app_js and "micSource" in app_js

    # Verify app_window.resolve_ui_dir resolves bundled PyInstaller _MEIPASS cleanly
    bundle_dir = tmp_path / "meipass_bundle"
    (bundle_dir / "desktop-ui").mkdir(parents=True)
    (bundle_dir / "desktop-ui" / "index.html").write_text("<html></html>", encoding="utf-8")

    desktop_ui_path = str(AGENTIC_ROOT / "desktop-ui")
    if desktop_ui_path not in sys.path:
        sys.path.insert(0, desktop_ui_path)
    import app_window  # type: ignore[import-not-found]

    monkeypatch.setattr(sys, "_MEIPASS", str(bundle_dir), raising=False)
    assert app_window.resolve_ui_dir() == bundle_dir / "desktop-ui"


def test_android_windows_esp32_packaging_and_zero_gpio_33_to_37() -> None:
    # 1. Android Capacitor + Kotlin Little Hermes project completeness
    android_root = AGENTIC_ROOT / "packaging" / "android"
    kt_dir = android_root / "android" / "app" / "src" / "main" / "java" / "com" / "lobo" / "mobile"
    for fname in ("PbProtocol.kt", "LittleHermesRouter.kt", "LoboMobileService.kt", "LoboMobilePlugin.kt", "MainActivity.kt"):
        assert (kt_dir / fname).is_file(), f"Missing Kotlin source: {fname}"
    assert not (kt_dir / "MainActivity.java").exists()

    manifest = (android_root / "android" / "app" / "src" / "main" / "AndroidManifest.xml").read_text(encoding="utf-8")
    for perm in (
        "INTERNET",
        "CHANGE_WIFI_MULTICAST_STATE",
        "CAMERA",
        "RECORD_AUDIO",
        "FOREGROUND_SERVICE_CONNECTED_DEVICE",
        "POST_NOTIFICATIONS",
        "SYSTEM_ALERT_WINDOW",
    ):
        assert perm in manifest
    assert 'android:usesCleartextTraffic="true"' in manifest
    assert "LoboMobileService" in manifest
    assert (android_root / "build_apk.sh").is_file()

    # Standalone Phone Mic Mode & Little Hermes Kotlin checks
    plugin_kt = (kt_dir / "LoboMobilePlugin.kt").read_text(encoding="utf-8")
    service_kt = (kt_dir / "LoboMobileService.kt").read_text(encoding="utf-8")
    router_kt = (kt_dir / "LittleHermesRouter.kt").read_text(encoding="utf-8")
    assert "@PermissionCallback" in plugin_kt
    assert "voiceAudioPermissionCallback" in plugin_kt
    assert "requestPermissionForAlias(\"audio\"" in plugin_kt
    assert "SpeechRecognizer" in service_kt and "TextToSpeech" in service_kt
    assert "triggerPhoneMic" in service_kt and "speakViaPhoneSpeaker" in service_kt
    assert "FOREGROUND_SERVICE_TYPE_MICROPHONE" in service_kt and "hasAudioPerm" in service_kt
    assert "micSource" in router_kt and "setFlashlight" in router_kt and "openPhotos" in router_kt and "openFiles" in router_kt

    # 2. Windows one-shot builder & CI workflow
    ps1 = (AGENTIC_ROOT / "packaging" / "windows" / "build_lobo_windows.ps1").read_text(encoding="utf-8")
    assert ".venv-win" in ps1
    assert "pywebview" in ps1 and "pyinstaller" in ps1
    assert "LOBO-Desktop" in ps1 and "--onefile" in ps1 and "--windowed" in ps1
    assert "Start-LOBO-Windows.ps1" in ps1

    ci = (AGENTIC_ROOT / ".github" / "workflows" / "build-clients.yml").read_text(encoding="utf-8")
    assert "LOBO-Mobile.apk" in ci and "LOBO-Desktop.exe" in ci

    # 3. ESP32 firmware: SoftAP + UDP 8444 + zero GPIO 33-37 pin assignments
    pins_h = (AGENTIC_ROOT / "esp32-firmware" / "include" / "pins.h").read_text(encoding="utf-8")
    main_cpp = (AGENTIC_ROOT / "esp32-firmware" / "src" / "main.cpp").read_text(encoding="utf-8")
    assert "LOBO-SETUP" in main_cpp and "/wifi" in main_cpp and "LOBO_DISCOVER" in main_cpp and "8444" in main_cpp
    assigned_pins = [int(m) for m in re.findall(r"constexpr\s+int\s+PIN_[A-Z0-9_]+\s*=\s*(\d+)", pins_h)]
    assert assigned_pins and not any(33 <= p <= 37 for p in assigned_pins)


def test_island_settings_persistence_and_ws_8765_broadcast(tmp_path: Path) -> None:
    async def _scenario() -> None:
        data_store = DataStore(tmp_path / "data")
        assert (tmp_path / "data" / "island_config.json").is_file()

        gate = ConsentGate()
        bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate)
        bus.latest_island_config = data_store.get_island_config()
        await bus.start()

        desktop_dir = tmp_path / "desktop-ui"
        desktop_dir.mkdir()
        (desktop_dir / "index.html").write_text("<html></html>", encoding="utf-8")
        httpd = _start_virtual_esp32_http(
            "127.0.0.1",
            0,
            static_dir=tmp_path,
            desktop_dir=desktop_dir,
            data_store=data_store,
            bus=bus,
        )
        http_base = f"http://127.0.0.1:{httpd.server_port}"
        ws_url = f"ws://127.0.0.1:{bus.bound_ui_port}"

        try:
            async with websockets.connect(ws_url) as ws:
                # Connect auto-pushes current state + current island_config
                init_msgs = []
                for _ in range(2):
                    init_msgs.append(json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0)))
                island_init = [m for m in init_msgs if m.get("type") == "island_config"]
                assert len(island_init) == 1
                assert island_init[0]["config"]["position"] == "top-center"

                def _http_get() -> dict:
                    with urllib.request.urlopen(f"{http_base}/api/island/settings") as r:
                        assert r.status == 200
                        return json.loads(r.read().decode("utf-8"))

                got = await asyncio.to_thread(_http_get)
                assert got["status"] == "ok"
                assert got["config"]["enabled"] is True

                updates = {
                    "enabled": True,
                    "always_on_top": False,
                    "click_through_idle": False,
                    "position": "top-right",
                    "size_preset": "wide",
                    "top_margin_px": 24,
                    "corner_radius": 14,
                    "opacity": 0.78,
                    "accent_color": "#22c55e",
                    "glow_border": False,
                    "show_mini_face": False,
                    "auto_collapse_sec": 6.5,
                    "hover_to_expand": False,
                    "show_voice_transcript": True,
                    "show_media_pill": False,
                    "show_2fa_buttons": False,
                }

                def _http_post(path: str, payload: dict) -> dict:
                    req = urllib.request.Request(
                        f"{http_base}{path}",
                        data=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req) as r:
                        assert r.status == 200
                        return json.loads(r.read().decode("utf-8"))

                posted = await asyncio.to_thread(_http_post, "/api/island/settings", updates)
                assert posted["status"] == "ok"
                assert posted["config"]["position"] == "top-right"
                assert posted["config"]["accent_color"] == "#22c55e"

                # Verify disk persistence
                persisted = json.loads((tmp_path / "data" / "island_config.json").read_text(encoding="utf-8"))
                assert persisted["position"] == "top-right"
                assert persisted["size_preset"] == "wide"
                assert persisted["auto_collapse_sec"] == 6.5
                assert persisted["show_mini_face"] is False

                # Verify live :8765 WS broadcast on update
                pushed = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
                assert pushed["type"] == "island_config"
                assert pushed["config"]["position"] == "top-right"
                assert pushed["config"]["opacity"] == 0.78
                assert pushed["config"]["show_2fa_buttons"] is False

                # Verify Test Notification / Expand broadcast
                await asyncio.to_thread(_http_post, "/api/island/test", {"title": "LOBO Island", "detail": "Test Expand"})
                test_ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=2.0))
                assert test_ev["type"] == "island_test"
                assert test_ev["detail"] == "Test Expand"
        finally:
            httpd.shutdown()
            httpd.server_close()
            await bus.stop()

    asyncio.run(_scenario())


def test_dynamic_island_client_and_ui_island_section() -> None:
    bc_path = AGENTIC_ROOT / "dynamic-island" / "brain_client.py"
    spec = importlib.util.spec_from_file_location("lobo_island_brain_client", bc_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    seen_cfg: list[dict] = []
    seen_test: list[dict] = []
    conn = mod.AsyncBrainConnector(
        "ws://127.0.0.1:8765",
        on_island_config=seen_cfg.append,
        on_island_test=seen_test.append,
    )
    conn._dispatch_message({"type": "island_config", "config": {"position": "top-left", "accent_color": "#22c55e"}})
    conn._dispatch_message({"type": "island_test", "title": "LOBO Island", "detail": "Expanded"})
    assert seen_cfg == [{"position": "top-left", "accent_color": "#22c55e"}]
    assert seen_test and seen_test[0]["detail"] == "Expanded"

    island_main = (AGENTIC_ROOT / "dynamic-island" / "main.py").read_text(encoding="utf-8")
    assert "apply_island_config" in island_main and "on_island_test_received" in island_main
    assert "click_through_idle" in island_main and "show_2fa_buttons" in island_main

    index_html = (AGENTIC_ROOT / "desktop-ui" / "index.html").read_text(encoding="utf-8")
    app_js = (AGENTIC_ROOT / "desktop-ui" / "app.js").read_text(encoding="utf-8")
    assert "Windows Dynamic Island (Live Preview on Linux)" in index_html
    assert 'id="tab-island"' in index_html and 'id="island-preview-pill"' in index_html
    assert 'id="btn-island-test"' in index_html
    assert "/api/island/settings" in app_js and "/api/island/test" in app_js

    ps1 = (AGENTIC_ROOT / "packaging" / "windows" / "build_lobo_windows.ps1").read_text(encoding="utf-8")
    assert "build_dynamic_island_exe.ps1" in ps1 and "LOBO-DynamicIsland.exe" in ps1
