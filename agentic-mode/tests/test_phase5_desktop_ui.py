"""Tests for Phase 5: Desktop Web UI, app_window wrapper, and dual HTTP router."""

from __future__ import annotations

import json
import subprocess
import sys
import urllib.request
from pathlib import Path

import pytest

from brain.consent_gate import ConsentGate, RiskTier
from brain.main import _start_virtual_esp32_http


def test_dual_http_server_serves_desktop_ui_and_simulator(tmp_path: Path) -> None:
    desktop_dir = tmp_path / "desktop-ui"
    desktop_dir.mkdir()
    (desktop_dir / "index.html").write_text("<!DOCTYPE html><html><body>DESKTOP_UI</body></html>", encoding="utf-8")

    sim_dir = tmp_path / "virtual-esp32"
    sim_dir.mkdir()
    (sim_dir / "index.html").write_text("<!DOCTYPE html><html><body>VIRTUAL_SIMULATOR</body></html>", encoding="utf-8")

    # Start on ephemeral port
    httpd = _start_virtual_esp32_http("127.0.0.1", 0, sim_dir, desktop_dir)
    port = httpd.server_port
    try:
        # 1. Check health endpoint
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health") as resp:
            assert resp.status == 200
            data = json.loads(resp.read().decode("utf-8"))
            assert data["status"] == "ok"
            assert data["desktop_ui"] is True
            assert data["sim"] is True

        # 2. Check root / -> Desktop UI
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/") as resp:
            assert resp.status == 200
            body = resp.read().decode("utf-8")
            assert "DESKTOP_UI" in body

        # 3. Check /sim -> Virtual Simulator
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/sim") as resp:
            assert resp.status == 200
            body = resp.read().decode("utf-8")
            assert "VIRTUAL_SIMULATOR" in body
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_desktop_ui_unsigned_approval_rejected_and_signed_ear_accepted(monkeypatch) -> None:
    import time

    from brain.consent_gate import _PendingChallenge
    from brain.pb_protocol import compute_touch_2fa_hmac

    secret = b"a" * 32
    monkeypatch.delenv("LOBO_ALLOW_UI_2FA", raising=False)
    gate = ConsentGate(
        timeout_ms=5000,
        shared_secret=secret,
    )
    challenge_id = "test_challenge_desktop"
    nonce = "nonce123"
    with gate._lock:
        gate._pending[challenge_id] = _PendingChallenge(
            challenge_id=challenge_id,
            action_title="Delete Test File",
            risk_tier=RiskTier.TIER_3_2FA_REQUIRED,
            nonce=nonce,
            expires_mono=time.monotonic() + 10.0,
        )

    # 1. Unsigned UI approval MUST be rejected when device secret is configured
    ok_unsigned, reason_unsigned = gate.submit_touch_response(
        challenge_id=challenge_id,
        decision="APPROVED_RIGHT_TOUCH",
        source="desktop_ui",
    )
    assert ok_unsigned is False
    assert "hardware-signed" in reason_unsigned.lower() or "unsigned" in reason_unsigned.lower()

    # 2. Hardware-signed ear touch MUST be accepted
    ts_ms = int(time.time() * 1000)
    sig = compute_touch_2fa_hmac(secret, challenge_id, nonce, "APPROVED_RIGHT_TOUCH", ts_ms)
    ok_signed, reason_signed = gate.submit_touch_response(
        challenge_id=challenge_id,
        decision="APPROVED_RIGHT_TOUCH",
        touch_timestamp_ms=ts_ms,
        signature_hex=sig,
        source="esp32_pb",
    )
    assert ok_signed is True
    assert "APPROVED_RIGHT_TOUCH" in reason_signed

    # 3. Explicit LOBO_ALLOW_UI_2FA=1 opt-in permits unsigned UI approval
    monkeypatch.setenv("LOBO_ALLOW_UI_2FA", "1")
    cid2 = "test_challenge_desktop_optin"
    with gate._lock:
        gate._pending[cid2] = _PendingChallenge(
            challenge_id=cid2,
            action_title="Delete Test File",
            risk_tier=RiskTier.TIER_3_2FA_REQUIRED,
            nonce="nonce456",
            expires_mono=time.monotonic() + 10.0,
        )
    ok_optin, reason_optin = gate.submit_touch_response(
        challenge_id=cid2,
        decision="APPROVED_RIGHT_TOUCH",
        source="desktop_ui",
    )
    assert ok_optin is True
    assert "APPROVED_RIGHT_TOUCH" in reason_optin


def test_app_window_test_only_mode() -> None:
    app_window_py = Path(__file__).resolve().parent.parent / "desktop-ui" / "app_window.py"
    assert app_window_py.is_file()

    res = subprocess.run(
        [sys.executable, str(app_window_py), "--test-only"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert "[LOBO Desktop] Loading interface from:" in res.stdout
    assert "--test-only flag provided" in res.stdout
