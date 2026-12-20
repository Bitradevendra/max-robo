"""Phase 2 Hardening Verification Suite.

Covers:
1. Secret hygiene (no leaked hardcoded HMAC secret, Android nonce fix, te-IN locale,
   ESP32 SoftAP WPA2 passphrase + Preferences check + honest errors + faster WS heartbeat,
   launcher script hardening, requirements.txt pytest-cov).
2. auth_rbac.py (scrypt password hashing, HMAC-SHA256 sessions, RBAC roles, rate limiter, redaction).
3. main.py HTTP hardening (/auth/*, /audit RBAC, masked settings keys, new reminder/break/notif
   settings persistence, 1MB 413 cap, non-dict JSON 400, rate limiting 429 + Retry-After,
   notification retention & summary, turn timing metrics).
4. bus.py & consent_gate.py hardening (PB HELLO HMAC auth, bad numeric WS payloads don't crash,
   per-command HMAC + freshness + replay protection, fake RPC ack fixed, WS rate limit 4429,
   JSONL redacted audit trail & admin-only live WS audit pushes, Phase-2 five-action strict policy).
5. Telugu te-IN catalog & fallback metadata in tts_multi.py / tts_kokoro.py.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
import websockets

AGENTIC_ROOT = Path(__file__).resolve().parent.parent
if str(AGENTIC_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENTIC_ROOT))

from brain.auth_rbac import (
    AuthRBACManager,
    SlidingWindowRateLimiter,
    hash_password,
    mask_secret,
    redact_secrets,
    role_allows,
    verify_password,
)
from brain.bus import BrainBus
from brain.consent_gate import ConsentGate, evaluate_phase2_policy
from brain.main import (
    MAX_REQUEST_BODY_BYTES,
    BrainTurnCoordinator,
    _start_virtual_esp32_http,
)
from brain.pb_protocol import (
    FrameType,
    compute_command_hmac,
    compute_hello_hmac,
    decode_frame,
    decode_msgpack,
    encode_control_frame,
)
from brain.provider_manager import ProviderManager
from brain.tts_kokoro import resolve_language_with_fallback
from brain.tts_multi import MultiTTSManager

LEAKED_SECRET = "b00b027352087d52523fb0d724a6dcee91694b4fc4e42511b8bdd6b8cae4ffd6"


def _http_req(
    url: str,
    *,
    method: str = "GET",
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], dict[str, Any]]:
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, dict(resp.headers), json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        try:
            raw = err.read().decode("utf-8", errors="replace")
        except (ConnectionAbortedError, ConnectionResetError, OSError):
            raw = ""
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        return err.code, dict(err.headers), parsed


def test_no_leaked_hmac_secret_and_android_esp32_launcher_hardening() -> None:
    files_to_check = [
        AGENTIC_ROOT / "esp32-firmware" / "COMMANDS.md",
        AGENTIC_ROOT / "esp32-firmware" / "include" / "config.example.h",
        AGENTIC_ROOT / "packaging" / "android" / "android" / "app" / "src" / "main" / "java" / "com" / "lobo" / "mobile" / "LittleHermesRouter.kt",
    ]
    for p in files_to_check:
        text = p.read_text(encoding="utf-8")
        assert LEAKED_SECRET not in text, f"Leaked HMAC secret remained in {p}"

    cmds_md = (AGENTIC_ROOT / "esp32-firmware" / "COMMANDS.md").read_text(encoding="utf-8")
    assert "/home/rohith/" not in cmds_md
    assert "Rotate immediately" in cmds_md or "rotate" in cmds_md.lower()

    svc_kt = (
        AGENTIC_ROOT
        / "packaging"
        / "android"
        / "android"
        / "app"
        / "src"
        / "main"
        / "java"
        / "com"
        / "lobo"
        / "mobile"
        / "LoboMobileService.kt"
    ).read_text(encoding="utf-8")
    assert 'verifyTouch2FaHmac(secret, cid, "",' not in svc_kt
    assert "pending2FaChallenges" in svc_kt
    assert 'Locale("te", "IN")' in svc_kt
    assert '"te-IN"' in svc_kt

    main_cpp = (AGENTIC_ROOT / "esp32-firmware" / "src" / "main.cpp").read_text(encoding="utf-8")
    assert "WiFi.softAP(SETUP_AP_SSID);" not in main_cpp
    assert "WiFi.softAP(SETUP_AP_SSID, apPass.c_str())" in main_cpp
    assert "if (!g_prefs.begin(\"lobo_wifi\", false))" in main_cpp
    assert "sd_chunk_write_not_implemented" in main_cpp
    assert "not_implemented_on_esp32" in main_cpp
    assert "enableHeartbeat(4000, 7000, 2)" in main_cpp
    assert "setReconnectInterval(2000)" in main_cpp

    win_ps1 = (AGENTIC_ROOT / "packaging" / "windows" / "start_lobo_windows.ps1").read_text(encoding="utf-8")
    assert "-AsSecureString" in win_ps1
    assert "LOBO_WS_PORT" in win_ps1

    island_ps1 = (AGENTIC_ROOT / "dynamic-island" / "run_windows_island.ps1").read_text(encoding="utf-8")
    assert "192.168.122.1" not in island_ps1

    reqs = (AGENTIC_ROOT / "requirements.txt").read_text(encoding="utf-8")
    assert "pytest-cov" in reqs


def test_auth_rbac_scrypt_tokens_limiter_and_redaction(tmp_path: Path) -> None:
    pw_hash = hash_password("SuperSecret#2026")
    assert pw_hash.startswith("scrypt$")
    assert verify_password("SuperSecret#2026", pw_hash) is True
    assert verify_password("WrongPassword", pw_hash) is False

    assert role_allows("owner", "admin") is True
    assert role_allows("admin", "admin") is True
    assert role_allows("user", "admin") is False
    assert role_allows("guest", "user") is False

    assert mask_secret("sk-1234567890abcd") == "****abcd"
    assert mask_secret("tiny") == "****"
    assert mask_secret("") == ""

    red = redact_secrets(
        {
            "api_key": "sk-secretvalue12345",
            "note": "Authorization: Bearer my_secret_token_xyz and sk-proj-abcdefghijklmno",
            "nested": {"password": "pw", "ok": True},
        }
    )
    assert red["api_key"] == "[REDACTED]"
    assert "my_secret_token_xyz" not in red["note"]
    assert "abcdefghijklmno" not in red["note"]
    assert red["nested"]["password"] == "[REDACTED]"
    assert red["nested"]["ok"] is True

    mgr = AuthRBACManager(state_path=tmp_path / "auth_state.json", load_env=False)
    assert mgr.is_configured() is False
    sess = mgr.setup_owner("alice", "OwnerPass#1234")
    assert mgr.is_configured() is True
    assert sess["role"] == "owner"
    raw_state = (tmp_path / "auth_state.json").read_text(encoding="utf-8")
    assert "OwnerPass#1234" not in raw_state
    assert "scrypt$" in raw_state

    verified = mgr.verify_token(sess["token"])
    assert verified is not None and verified["user"] == "alice"
    assert mgr.revoke_token(sess["token"]) is True
    assert mgr.verify_token(sess["token"]) is None

    # Env-configured owner/admin password hashes
    env_mgr = AuthRBACManager(
        owner_password_hash=hash_password("EnvOwner#123"),
        admin_password_hash=hash_password("EnvAdmin#123"),
        load_env=True,
    )
    assert env_mgr.authenticate("owner", "EnvOwner#123")["role"] == "owner"  # type: ignore[index]
    assert env_mgr.authenticate("admin", "EnvAdmin#123")["role"] == "admin"  # type: ignore[index]

    limiter = SlidingWindowRateLimiter(default_limit=2, default_window_sec=5.0)
    assert limiter.allow("k")[0] is True
    assert limiter.allow("k")[0] is True
    ok, retry = limiter.allow("k")
    assert ok is False and retry > 0


def test_http_auth_settings_masking_limits_and_audit(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<html><body>OK</body></html>", encoding="utf-8")

    env_file = tmp_path / ".env"
    raw_key = "sk-openrouter-supersecret-9f8e"
    env_file.write_text(
        f"LLM_PROVIDER=openrouter\nLLM_MODEL=openrouter/auto\nOPENROUTER_API_KEY={raw_key}\n",
        encoding="utf-8",
    )
    prov_mgr = ProviderManager(env_file)
    auth_mgr = AuthRBACManager(state_path=tmp_path / "auth.json", load_env=False)
    audit_path = tmp_path / "audit.jsonl"
    gate = ConsentGate(audit_log_path=audit_path)
    gate.authorize_sync("read_file", {"path": "notes.txt"}, actor_user="bob", actor_role="user")
    bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=gate, auth_mgr=auth_mgr)
    bus._record_notification({"app": "Mail", "title": "Build Green", "body": "CI passed"})

    httpd = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        provider_mgr=prov_mgr,
        auth_mgr=auth_mgr,
        consent_gate=gate,
        bus=bus,
        rate_limiter=SlidingWindowRateLimiter(default_limit=40, default_window_sec=60.0),
    )
    base = f"http://127.0.0.1:{httpd.server_port}"
    try:
        # 1. Unconfigured local dev: settings NEVER leaks raw API key
        code, _, settings = _http_req(f"{base}/settings")
        assert code == 200
        assert settings["config"]["configured"] is True
        assert settings["config"]["api_key"] == "****9f8e"
        assert raw_key not in json.dumps(settings)

        # 2. Setup initial owner account once; second call returns 409
        code, _, status = _http_req(f"{base}/auth/status")
        assert code == 200 and status["configured"] is False

        code, _, setup = _http_req(
            f"{base}/auth/setup",
            method="POST",
            body=json.dumps({"username": "owner", "password": "OwnerPassword#1"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        assert code == 200 and setup["role"] == "owner"
        owner_token = setup["token"]

        code, _, _ = _http_req(
            f"{base}/auth/setup",
            method="POST",
            body=json.dumps({"username": "evil", "password": "EvilPassword#1"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        assert code == 409

        # Create a regular user account
        auth_mgr.add_or_update_user("alice", "AlicePass#123", role="user")
        code, _, user_login = _http_req(
            f"{base}/auth/login",
            method="POST",
            body=json.dumps({"username": "alice", "password": "AlicePass#123"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        assert code == 200
        user_token = user_login["token"]

        # 3. Unauthenticated -> 401; wrong role on /audit -> 403; owner -> 200
        assert _http_req(f"{base}/audit")[0] == 401
        assert _http_req(f"{base}/auth/me")[0] == 401
        assert (
            _http_req(
                f"{base}/audit",
                headers={"Authorization": f"Bearer {user_token}"},
            )[0]
            == 403
        )
        code, _, audit_resp = _http_req(
            f"{base}/audit",
            headers={"Authorization": f"Bearer {owner_token}"},
        )
        assert code == 200 and audit_resp["entries"]
        assert audit_resp["entries"][0]["actorUser"] == "bob"

        # 4. Persist reminderIntervalMin, breakRemindersEnabled, notificationSummaryEnabled
        code, _, saved = _http_req(
            f"{base}/api/settings",
            method="POST",
            body=json.dumps(
                {
                    "reminderIntervalMin": 45,
                    "breakRemindersEnabled": False,
                    "notificationSummaryEnabled": True,
                }
            ).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {owner_token}",
            },
        )
        assert code == 200
        assert saved["config"]["reminderIntervalMin"] == 45
        assert saved["config"]["breakRemindersEnabled"] is False
        assert saved["config"]["notificationSummaryEnabled"] is True
        assert raw_key not in json.dumps(saved)

        # 5. Notification summary endpoint
        code, _, nsum = _http_req(
            f"{base}/api/notifications/summary",
            headers={"Authorization": f"Bearer {user_token}"},
        )
        assert code == 200 and "Build Green" in nsum["summary"]

        # 6. Non-dict JSON -> 400; oversized body -> 413
        code, _, _ = _http_req(
            f"{base}/api/settings",
            method="POST",
            body=b'["not", "a", "dict"]',
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {owner_token}",
            },
        )
        assert code == 400

        code, _, _ = _http_req(
            f"{base}/api/settings",
            method="POST",
            body=b"{" + b"a" * (MAX_REQUEST_BODY_BYTES + 16) + b"}",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {owner_token}",
            },
        )
        assert code == 413

        # 7. Logout revokes token
        assert (
            _http_req(
                f"{base}/auth/logout",
                method="POST",
                headers={"Authorization": f"Bearer {user_token}"},
            )[0]
            == 200
        )
        assert (
            _http_req(
                f"{base}/auth/me",
                headers={"Authorization": f"Bearer {user_token}"},
            )[0]
            == 401
        )
    finally:
        httpd.shutdown()
        httpd.server_close()

    # Dedicated tight rate-limit test -> 429 + Retry-After header
    httpd2 = _start_virtual_esp32_http(
        "127.0.0.1",
        0,
        static_dir=tmp_path,
        desktop_dir=desktop_dir,
        provider_mgr=prov_mgr,
        rate_limiter=SlidingWindowRateLimiter(default_limit=2, default_window_sec=30.0),
    )
    try:
        base2 = f"http://127.0.0.1:{httpd2.server_port}"
        assert _http_req(f"{base2}/api/config")[0] == 200
        assert _http_req(f"{base2}/api/config")[0] == 200
        code, hdrs, _ = _http_req(f"{base2}/api/config")
        assert code == 429
        assert "Retry-After" in hdrs
    finally:
        httpd2.shutdown()
        httpd2.server_close()


def test_bus_hello_hmac_bad_numbers_rpc_error_cmd_hmac_and_ws_ratelimit(monkeypatch) -> None:
    secret = bytes.fromhex("33" * 32)
    monkeypatch.setenv("LOBO_REQUIRE_COMMAND_HMAC", "1")

    async def _scenario() -> None:
        gate = ConsentGate(timeout_ms=1000, shared_secret=secret)
        bus = BrainBus(
            host="127.0.0.1",
            ui_port=0,
            esp32_port=0,
            consent_gate=gate,
            device_secret=secret,
            ws_rate_limit=5,
            ws_rate_window_sec=10.0,
        )
        await bus.start()
        try:
            ui_url = f"ws://127.0.0.1:{bus.bound_ui_port}"
            esp_url = f"ws://127.0.0.1:{bus.bound_esp32_port}"

            async with websockets.connect(esp_url) as esp_ws:
                host_hello = decode_frame(await esp_ws.recv())
                hello_data = decode_msgpack(host_hello.payload)
                nonce = hello_data["nonce"]

                # Unsigned HELLO must NOT authenticate and server MUST close socket (4401)
                await esp_ws.send(
                    encode_control_frame(FrameType.HELLO_HANDSHAKE, {"deviceId": "esp-unauth"}, seq_id=1)
                )
                err_txt = json.loads(await asyncio.wait_for(esp_ws.recv(), timeout=2.0))
                assert err_txt["error"] == "hello_auth_required"
                with pytest.raises(websockets.exceptions.ConnectionClosed):
                    await asyncio.wait_for(esp_ws.recv(), timeout=2.0)

            async with websockets.connect(esp_url) as esp_ws:
                host_hello = decode_frame(await esp_ws.recv())
                hello_data = decode_msgpack(host_hello.payload)
                nonce = hello_data["nonce"]

                # Signed HELLO authenticates cleanly on fresh connection
                ts_ms = int(time.time() * 1000)
                sig = compute_hello_hmac(secret, "esp-real", nonce, ts_ms)
                await esp_ws.send(
                    encode_control_frame(
                        FrameType.HELLO_HANDSHAKE,
                        {
                            "deviceId": "esp-real",
                            "nonce": nonce,
                            "timestampMs": ts_ms,
                            "signatureHex": sig,
                        },
                        seq_id=2,
                    )
                )
                mode_frame = decode_frame(await asyncio.wait_for(esp_ws.recv(), timeout=2.0))
                assert mode_frame.header.frame_type == FrameType.MODE_TRANSITION
                session = next(iter(bus._esp32_sessions.values()))
                assert session.authenticated is True

                # Unknown RPC must return ok=False, error="unsupported_method"
                await esp_ws.send(
                    encode_control_frame(
                        FrameType.HARNESS_RPC_REQ,
                        {"callId": "c1", "method": "does_not_exist"},
                        seq_id=3,
                    )
                )
                rpc_res = decode_msgpack(decode_frame(await asyncio.wait_for(esp_ws.recv(), timeout=2.0)).payload)
                assert rpc_res["success"] is False
                assert rpc_res["ok"] is False
                assert rpc_res["error"] == "unsupported_method"

            async with websockets.connect(ui_url) as ui_ws:
                await ui_ws.recv()  # initial state

                # Bad numeric media/2FA payloads must NOT kill connection
                await ui_ws.send(json.dumps({"type": "media_update", "pos": "not-a-float", "dur": "bad"}))
                err1 = json.loads(await asyncio.wait_for(ui_ws.recv(), timeout=2.0))
                assert err1["type"] == "error"

                await ui_ws.send(json.dumps({"type": "touch_2fa_response", "challengeId": "c", "touchTimestampMs": "abc"}))
                err2 = json.loads(await asyncio.wait_for(ui_ws.recv(), timeout=2.0))
                assert err2["type"] == "error"

                # Missing command HMAC rejected in strict mode
                await ui_ws.send(json.dumps({"type": "text_command", "text": "hello"}))
                err3 = json.loads(await asyncio.wait_for(ui_ws.recv(), timeout=2.0))
                assert err3["code"] == 4401

                # Valid signed command succeeds, replay of same nonce rejected
                cmd_ts = int(time.time() * 1000)
                cmd_payload: dict[str, Any] = {
                    "type": "text_command",
                    "text": "hello",
                    "timestampMs": cmd_ts,
                    "nonce": "cmd-nonce-1",
                }
                cmd_payload["hmac"] = compute_command_hmac(secret, "text_command", cmd_payload, cmd_ts, "cmd-nonce-1")
                await ui_ws.send(json.dumps(cmd_payload))
                await ui_ws.send(json.dumps(cmd_payload))
                err4 = json.loads(await asyncio.wait_for(ui_ws.recv(), timeout=2.0))
                assert "replay" in err4["error"].lower()

                # Rate limit triggers code 4429 cleanly without crashing
                await ui_ws.send(json.dumps({"type": "text_command", "text": "overflow"}))
                err5 = json.loads(await asyncio.wait_for(ui_ws.recv(), timeout=2.0))
                assert err5["code"] == 4429
                assert err5["error"] == "rate_limit_exceeded"
        finally:
            await bus.stop()

    asyncio.run(_scenario())


def test_phase2_policy_audit_jsonl_ws_audit_isolation_and_telugu(tmp_path: Path) -> None:
    audit_file = tmp_path / "audit.jsonl"
    gate = ConsentGate(timeout_ms=100, audit_log_path=audit_file)

    # Non-admin user restricted to 5 Phase-2 actions (+ hw-signed shutdown/delete)
    assert evaluate_phase2_policy("open_app", {"app": "calc"}, actor_role="user")[0] is True
    assert evaluate_phase2_policy("timer", {"seconds": 60}, actor_role="user")[0] is True
    assert evaluate_phase2_policy("reminder", {"text": "water"}, actor_role="user")[0] is True
    assert evaluate_phase2_policy("music", {"action": "pause"}, actor_role="user")[0] is True
    assert evaluate_phase2_policy("lock_screen", {}, actor_role="user")[0] is True
    assert evaluate_phase2_policy("shutdown", {}, actor_role="user")[:2] == (True, True)
    assert evaluate_phase2_policy("delete_file", {"path": "x"}, actor_role="user")[:2] == (True, True)
    assert evaluate_phase2_policy("write_file", {"path": "x"}, actor_role="user")[0] is False

    # Owner retains full capability when strict mode is off
    assert evaluate_phase2_policy("write_file", {"path": "x"}, actor_role="owner")[0] is True

    # Blocked call persisted to JSONL with required fields and secrets redacted
    res = gate.authorize_sync(
        "write_file",
        {"path": "demo.txt", "content": "api_key=sk-proj-secret1234567890"},
        actor_user="guest1",
        actor_role="guest",
    )
    assert res.approved is False
    lines = audit_file.read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 1
    rec = json.loads(lines[0])
    assert rec["actorUser"] == "guest1"
    assert rec["actorRole"] == "guest"
    assert rec["action"] == "write_file"
    assert rec["outcome"] == "PHASE2_POLICY_BLOCKED"
    assert "timestamp" in rec
    assert "secret1234567890" not in lines[0]

    with pytest.raises(PermissionError):
        gate.get_audit_log(actor_role="user")
    assert len(gate.get_audit_log(actor_role="admin")) == 1

    # Telugu te-IN fallback catalog & resolver
    info = resolve_language_with_fallback("te-IN")
    assert info["requested"] == "te-IN"
    assert info["requires_fallback"] is True
    tts = MultiTTSManager(default_language="te-IN")
    cat = tts.get_catalog()
    assert "te-IN" in cat["languages"]
    assert cat["languages"]["te-IN"]["requires_fallback"] is True
    assert cat["current"]["fallback_required"] is True


def test_coordinator_records_turn_timing_and_listening_state() -> None:
    seen_states: list[str] = []

    class _StubSTT:
        def capture_utterance_from_mic(self) -> str:
            return "hello"

        def transcribe_pcm16(self, _pcm: bytes) -> str:
            return "hello"

    class _StubHermes:
        def run_prompt(self, _txt: str) -> str:
            return "Hi there!"

    class _StubTTS:
        async def speak(self, _txt: str, *, on_wav_ready=None, **_kw) -> bytes:
            wav = b"RIFFdemo"
            if on_wav_ready is not None:
                await on_wav_ready("aud-t1", wav)
            return wav

    async def _scenario() -> None:
        bus = BrainBus(host="127.0.0.1", ui_port=0, esp32_port=0, consent_gate=ConsentGate())
        orig_set_state = bus.set_state

        async def _spy_state(state: str, detail: str = "") -> None:
            seen_states.append(state)
            await orig_set_state(state, detail)

        bus.set_state = _spy_state  # type: ignore[method-assign]
        coord = BrainTurnCoordinator(bus=bus, stt=_StubSTT(), tts=_StubTTS(), hermes=_StubHermes(), voice_debounce_sec=0.0)
        await coord.handle_voice_trigger()
        assert seen_states[0] == "LISTENING"
        assert coord.last_turn_metrics["speech_end_to_first_audio_ms"] >= 0.0
        assert coord.last_turn_metrics["total_turn_ms"] >= 0.0

    asyncio.run(_scenario())
