"""Central WebSocket Hub for Agentic Mode Brain.

Exposes two servers on WS_HOST (default 0.0.0.0 so Windows 11 KVM VM
192.168.122.1 and LAN ESP32-S3 hardware can connect directly):
  1. JSON Event Bus (port 8765): Dynamic Island + Virtual ESP32 simulator.
  2. ESP32-S3 PB Binary Server (port 8443): Hardware firmware over Wi-Fi WS.
"""

from __future__ import annotations

import asyncio
import base64
import collections
import hashlib
import hmac
import http.cookies
import json
import logging
import os
import secrets
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

import websockets
from websockets.asyncio.server import Server, ServerConnection, serve

from .auth_rbac import AuthRBACManager, SlidingWindowRateLimiter, redact_secrets, role_allows
from .consent_gate import ConsentGate
from .pb_protocol import (
    EmotionId,
    FrameType,
    ProtocolError,
    RobotMode,
    decode_audio_uplink_payload,
    decode_frame,
    decode_msgpack,
    encode_control_frame,
    encode_frame,
    verify_command_hmac,
    verify_hello_hmac,
)

logger = logging.getLogger(__name__)

_MAX_COMMAND_NONCES = 2048
_COMMAND_HMAC_MAX_SKEW_MS = 60_000
_SUPPORTED_ESP32_RPC_METHODS = frozenset({"ai_quick_briefing"})
_SIGNED_UI_COMMANDS = frozenset({"text_command", "voice_trigger", "pet", "island_test"})


@dataclass
class Esp32SessionState:
    conn: ServerConnection
    device_id: str = "esp32-s3"
    authenticated: bool = False
    hello_nonce: str = field(default_factory=lambda: secrets.token_hex(16))
    last_seen: float = field(default_factory=time.monotonic)
    seq_out: int = 0
    uplink_pcm_chunks: list[bytes] = field(default_factory=list)
    uplink_speech_seen: bool = False


class BrainBus:
    """Dual-protocol WebSocket hub bridging UI/Simulator (JSON) and ESP32-S3 (PB binary)."""

    def __init__(
        self,
        *,
        host: str = "0.0.0.0",
        ui_host: Optional[str] = None,
        ui_port: int = 8765,
        esp32_port: int = 8443,
        consent_gate: Optional[ConsentGate] = None,
        on_text_command: Optional[Callable[[str], Awaitable[None]]] = None,
        on_voice_trigger: Optional[Callable[[], Awaitable[None]]] = None,
        on_esp32_utterance: Optional[Callable[[bytes], Awaitable[None]]] = None,
        on_media_update: Optional[Callable[[dict[str, Any]], Awaitable[None]]] = None,
        on_notification_update: Optional[Callable[[dict[str, Any]], Awaitable[None]]] = None,
        on_weather_update: Optional[Callable[[dict[str, Any]], Awaitable[None]]] = None,
        on_esp32_control_forward: Optional[Callable[[int, Any], Awaitable[None]]] = None,
        on_esp32_relay_rpc_res: Optional[Callable[[dict[str, Any]], None]] = None,
        on_ui_language_change: Optional[Callable[[str], None]] = None,
        on_passkey_submit: Optional[Callable[[str, ServerConnection], Awaitable[None]]] = None,
        on_esp32_link_changed: Optional[Callable[[bool, str], None]] = None,
        has_direct_esp32_ws: Optional[Callable[[], bool]] = None,
        auth_mgr: Optional[AuthRBACManager] = None,
        device_secret: Optional[bytes] = None,
        ws_rate_limit: int = 30,
        ws_rate_window_sec: float = 10.0,
    ) -> None:
        self.host = host
        allow_lan_ui = os.getenv("LOBO_ALLOW_LAN_UI_WS", "").strip().lower() in ("1", "true", "yes")
        self.ui_host = ui_host if ui_host else ("127.0.0.1" if host == "0.0.0.0" and not allow_lan_ui else host)
        self.ui_port = ui_port
        self.esp32_port = esp32_port
        self.consent_gate = consent_gate if consent_gate is not None else ConsentGate()
        self.auth_mgr = auth_mgr
        self._device_secret = (
            device_secret if device_secret is not None else self.consent_gate.shared_secret
        )

        self.on_text_command = on_text_command
        self.on_voice_trigger = on_voice_trigger
        self.on_esp32_utterance = on_esp32_utterance
        self.on_media_update = on_media_update
        self.on_notification_update = on_notification_update
        self.on_weather_update = on_weather_update
        self.on_esp32_control_forward = on_esp32_control_forward
        self.on_esp32_relay_rpc_res = on_esp32_relay_rpc_res
        self.on_ui_language_change = on_ui_language_change
        self.on_passkey_submit = on_passkey_submit
        self.on_esp32_link_changed = on_esp32_link_changed
        self.has_direct_esp32_ws = has_direct_esp32_ws
        self.ui_language: str = "en"

        self._ui_clients: set[ServerConnection] = set()
        self._ble_relay_clients: set[ServerConnection] = set()
        self._ble_relay_seq: int = 1
        self._ui_client_roles: dict[ServerConnection, str] = {}
        self._ui_client_users: dict[ServerConnection, str] = {}
        self._esp32_sessions: dict[ServerConnection, Esp32SessionState] = {}
        self._ui_server: Optional[Server] = None
        self._esp32_server: Optional[Server] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._ws_rate_limiter = SlidingWindowRateLimiter(
            default_limit=max(1, int(os.getenv("LOBO_WS_RATE_LIMIT") or ws_rate_limit)),
            default_window_sec=ws_rate_window_sec,
        )
        self._used_cmd_nonces: collections.deque[str] = collections.deque(maxlen=_MAX_COMMAND_NONCES)
        self._used_cmd_nonce_set: set[str] = set()
        self.recent_notifications: collections.deque[dict[str, Any]] = collections.deque(maxlen=100)

        self.state: str = "IDLE"
        self.detail: str = "Ready"
        self.media: dict[str, Any] = {
            "title": "",
            "artist": "",
            "pos": 0.0,
            "dur": 0.0,
            "playing": False,
        }
        self._active_challenge: Optional[dict[str, Any]] = None
        self.latest_widget_frame: Optional[dict[str, Any]] = None
        self.latest_island_config: Optional[dict[str, Any]] = None
        self._voice_busy: bool = False
        self._last_voice_trigger_ts: float = 0.0
        self._voice_debounce_sec: float = 0.6

    @property
    def loop(self) -> Optional[asyncio.AbstractEventLoop]:
        return self._loop

    @property
    def bound_ui_port(self) -> int:
        if self._ui_server and self._ui_server.sockets:
            return int(self._ui_server.sockets[0].getsockname()[1])
        return self.ui_port

    @property
    def bound_esp32_port(self) -> int:
        if self._esp32_server and self._esp32_server.sockets:
            return int(self._esp32_server.sockets[0].getsockname()[1])
        return self.esp32_port

    @property
    def esp32_connected_count(self) -> int:
        return len(self._esp32_sessions)

    @property
    def esp32_authenticated_count(self) -> int:
        return sum(1 for s in self._esp32_sessions.values() if s.authenticated)

    @property
    def ble_relay_connected(self) -> bool:
        return len(self._ble_relay_clients) > 0

    def _has_direct_esp32_link(self) -> bool:
        if self._esp32_sessions:
            return True
        if self.has_direct_esp32_ws is not None:
            try:
                return bool(self.has_direct_esp32_ws())
            except Exception:
                return False
        return False

    async def send_ble_relay_frame(self, raw_pb_bytes: bytes, *, prefer_no_response: bool = False) -> bool:
        """Send a raw binary PB frame through any connected desktop/companion WebBLE relay."""
        if not self._ble_relay_clients:
            return False
        msg = json.dumps(
            {
                "type": "esp32_relay_tx",
                "frameBase64": base64.b64encode(raw_pb_bytes).decode("ascii"),
                "preferNoResponse": bool(prefer_no_response),
            }
        )
        sent = False
        stale: list[ServerConnection] = []
        for client in list(self._ble_relay_clients):
            try:
                await client.send(msg)
                sent = True
            except Exception:
                stale.append(client)
        for client in stale:
            self._ble_relay_clients.discard(client)
            self._ui_clients.discard(client)
        return sent

    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self.consent_gate.set_event_loop(self._loop)
        self.consent_gate.set_emitters(
            emit_challenge=self.emit_2fa_challenge,
            emit_notice=self.emit_tier2_notice,
            on_audit_entry=self.broadcast_audit,
        )

        self._ui_server = await serve(
            self._handle_ui_client,
            self.ui_host,
            self.ui_port,
        )
        self._esp32_server = await serve(
            self._handle_esp32_client,
            self.host,
            self.esp32_port,
        )
        logger.info(
            "BrainBus listening: JSON UI ws://%s:%d | ESP32 PB ws://%s:%d",
            self.ui_host,
            self.bound_ui_port,
            self.host,
            self.bound_esp32_port,
        )

    async def stop(self) -> None:
        for server in (self._ui_server, self._esp32_server):
            if server is not None:
                server.close()
                await server.wait_closed()
        self._ui_server = None
        self._esp32_server = None

    def current_state_event(self) -> dict[str, Any]:
        return {
            "type": "state",
            "state": self.state,
            "detail": self.detail,
            "media": dict(self.media),
            "esp32_connected": self.esp32_connected_count > 0 or self.ble_relay_connected,
            "ble_relay_connected": self.ble_relay_connected,
        }

    async def set_state(self, state: str, detail: str = "") -> None:
        self.state = state
        self.detail = detail
        await self.broadcast_ui(self.current_state_event())
        await self._sync_esp32_expression(state)

    def set_state_threadsafe(self, state: str, detail: str = "") -> None:
        if self._loop is None:
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self._loop:
            self._loop.create_task(self.set_state(state, detail))
        else:
            asyncio.run_coroutine_threadsafe(self.set_state(state, detail), self._loop)

    def _record_notification(self, notif: dict[str, Any]) -> dict[str, Any]:
        clean = redact_secrets(
            {
                "app": str(notif.get("app") or notif.get("source") or "System")[:64],
                "title": str(notif.get("title") or "")[:128],
                "body": str(notif.get("body") or notif.get("text") or notif.get("message") or "")[:280],
                "timestamp": time.time(),
            }
        )
        self.recent_notifications.append(clean)
        return clean

    def summarize_notifications(self, limit: int = 10) -> str:
        items = list(self.recent_notifications)[-max(1, int(limit)) :]
        if not items:
            return "You have no recent notifications."
        parts = [
            f"{it['app']}: {it['title'] or it['body']}".strip(": ")
            for it in items
            if it.get("title") or it.get("body")
        ]
        if not parts:
            return f"You have {len(items)} recent notification(s)."
        return f"You have {len(items)} recent notification(s): " + "; ".join(parts[:5])

    def _effective_device_secret(self) -> Optional[bytes]:
        return self._device_secret if self._device_secret is not None else self.consent_gate.shared_secret

    def _verify_command_envelope(self, mtype: str, msg: dict[str, Any]) -> tuple[bool, str]:
        """Verify per-command HMAC-SHA256 + timestamp freshness + replay nonce when active."""
        secret = self._effective_device_secret()
        has_sig_field = any(k in msg for k in ("hmac", "signatureHex", "commandSig"))
        strict_cmd = os.getenv("LOBO_REQUIRE_COMMAND_HMAC", "").strip().lower() in (
            "1",
            "true",
            "yes",
        )
        if not secret or (not strict_cmd and not has_sig_field):
            return True, ""

        sig_hex = str(msg.get("hmac") or msg.get("signatureHex") or msg.get("commandSig") or "").strip()
        nonce = str(msg.get("nonce") or "").strip()
        raw_ts = msg.get("timestampMs")
        if raw_ts is None:
            raw_ts = msg.get("ts")
        if not sig_hex or not nonce or raw_ts is None:
            return False, "Missing command HMAC envelope fields (hmac, nonce, timestampMs)"
        try:
            ts_ms = int(raw_ts)
        except (ValueError, TypeError):
            return False, "Invalid command timestampMs"

        now_ms = int(time.time() * 1000)
        if abs(now_ms - ts_ms) > _COMMAND_HMAC_MAX_SKEW_MS:
            return False, "Command timestamp expired or skewed"
        if nonce in self._used_cmd_nonce_set:
            return False, "Replay rejected: command nonce already used"
        if not verify_command_hmac(secret, mtype, msg, ts_ms, nonce, sig_hex):
            return False, "Invalid command HMAC signature"

        if len(self._used_cmd_nonces) == self._used_cmd_nonces.maxlen and self._used_cmd_nonces:
            oldest = self._used_cmd_nonces[0]
            self._used_cmd_nonce_set.discard(oldest)
        self._used_cmd_nonces.append(nonce)
        self._used_cmd_nonce_set.add(nonce)
        return True, ""

    def _extract_ws_session(self, websocket: ServerConnection) -> Optional[dict[str, Any]]:
        if self.auth_mgr is None or not self.auth_mgr.is_configured():
            return None
        token = ""
        req = getattr(websocket, "request", None)
        headers = getattr(req, "headers", None) if req is not None else getattr(websocket, "request_headers", None)
        if headers is not None:
            auth_hdr = headers.get("Authorization") or headers.get("authorization") or ""
            if auth_hdr.lower().startswith("bearer "):
                token = auth_hdr[7:].strip()
            if not token:
                cookie_hdr = headers.get("Cookie") or headers.get("cookie") or ""
                if cookie_hdr:
                    jar = http.cookies.SimpleCookie()
                    try:
                        jar.load(cookie_hdr)
                        if "lobo_session" in jar:
                            token = jar["lobo_session"].value
                    except Exception:
                        pass
        path = getattr(req, "path", "") if req is not None else getattr(websocket, "path", "")
        if not token and path and "?" in path:
            qs = urllib.parse.parse_qs(path.split("?", 1)[1])
            token = (qs.get("token") or [""])[0].strip()
        return self.auth_mgr.verify_token(token) if token else None

    async def broadcast_audit(self, entry: dict[str, Any]) -> bool:
        """Push live audit log entries ONLY to admin/owner WS clients (or all when auth unconfigured)."""
        if not self._ui_clients:
            return True
        auth_active = self.auth_mgr is not None and self.auth_mgr.is_configured()
        raw = json.dumps({"type": "audit_event", "entry": redact_secrets(entry)})
        stale: list[ServerConnection] = []
        for client in list(self._ui_clients):
            if auth_active and not role_allows(self._ui_client_roles.get(client, "guest"), "admin"):
                continue
            try:
                await client.send(raw)
            except Exception:
                stale.append(client)
        for client in stale:
            self._ui_clients.discard(client)
            self._ui_client_roles.pop(client, None)
            self._ui_client_users.pop(client, None)
        return True

    async def broadcast_ui(self, event: dict[str, Any]) -> None:
        if isinstance(event, dict):
            etype = event.get("type")
            if etype == "widget_frame":
                self.latest_widget_frame = event
            elif etype == "widget_clear":
                self.latest_widget_frame = None
        if not self._ui_clients:
            return
        raw = json.dumps(event)
        stale: list[ServerConnection] = []
        for client in list(self._ui_clients):
            try:
                await client.send(raw)
            except Exception:
                stale.append(client)
        for client in stale:
            self._ui_clients.discard(client)

    async def emit_tier2_notice(self, notice: dict[str, Any]) -> bool:
        await self.broadcast_ui({"type": "notice", **notice})
        return True

    async def broadcast_island_config(self, cfg: dict[str, Any]) -> None:
        self.latest_island_config = dict(cfg)
        await self.broadcast_ui({"type": "island_config", "config": self.latest_island_config})

    async def emit_2fa_challenge(self, challenge: dict[str, Any]) -> bool:
        """Send TOUCH_2FA_CHALLENGE (0x50) to connected ESP32-S3 AND Virtual ESP32/UI."""
        self._active_challenge = challenge
        self.state = "WAITING_2FA"
        self.detail = f"2FA Required: {challenge.get('actionTitle', 'Approve action')}"

        await self.broadcast_ui(self.current_state_event())
        await self.broadcast_ui({"type": "touch_2fa_challenge", "challenge": challenge})

        # Send binary 0x50 PB frame to all connected physical ESP32-S3 units
        await self._broadcast_esp32_control(FrameType.TOUCH_2FA_CHALLENGE, challenge)
        return True

    async def _broadcast_esp32_control(self, frame_type: int, payload_obj: Any) -> None:
        if self.on_esp32_control_forward is not None:
            try:
                await self.on_esp32_control_forward(frame_type, payload_obj)
            except Exception as exc:
                logger.warning("External ESP32 control forward failed: %s", exc)
        require_auth = bool(self._effective_device_secret())
        for session in list(self._esp32_sessions.values()):
            if require_auth and not session.authenticated:
                continue
            session.seq_out = (session.seq_out + 1) & 0xFFFF
            frame = encode_control_frame(frame_type, payload_obj, seq_id=session.seq_out)
            try:
                await session.conn.send(frame)
            except Exception:
                self._esp32_sessions.pop(session.conn, None)
        if not self._has_direct_esp32_link() and self._ble_relay_clients:
            self._ble_relay_seq = (self._ble_relay_seq + 1) & 0xFFFF
            frame = encode_control_frame(frame_type, payload_obj, seq_id=self._ble_relay_seq)
            await self.send_ble_relay_frame(frame, prefer_no_response=False)

    async def process_external_touch_2fa_response(self, frame: Any, *, source: str = "esp32_pb_outbound") -> bool:
        """Process decoded TOUCH_2FA_RESPONSE MessagePack frame from outbound ESP32 WS connection."""
        resp = decode_msgpack(frame.payload)
        if not isinstance(resp, dict):
            return False
        challenge_id = str(resp.get("challengeId") or "")
        decision = str(resp.get("decision") or "")
        try:
            touch_ts = int(resp.get("touchTimestampMs") or 0)
        except (ValueError, TypeError):
            logger.warning("Rejected external 2FA response with invalid touchTimestampMs")
            return False
        sig_hex = str(resp.get("signatureHex") or "")
        ok, reason = self.consent_gate.submit_touch_response(
            challenge_id,
            decision,
            touch_timestamp_ms=touch_ts,
            signature_hex=sig_hex,
            source=source,
        )
        if ok:
            approved = decision.upper().startswith("APPROVED")
            self._active_challenge = None
            await self.broadcast_ui(
                {
                    "type": "touch_2fa_resolved",
                    "challengeId": challenge_id,
                    "decision": decision,
                    "approved": approved,
                }
            )
            self.state = "THINKING" if approved else "IDLE"
            self.detail = "Approved — continuing..." if approved else "Action denied"
            await self.broadcast_ui(self.current_state_event())
        else:
            await self.broadcast_ui(
                {
                    "type": "error",
                    "error": reason,
                    "challengeId": challenge_id,
                }
            )
        return ok

    async def broadcast_esp32_text(self, text: str) -> None:
        """Send JSON text frame to all connected ESP32-S3 clients."""
        for ws in list(self._esp32_sessions.keys()):
            try:
                await ws.send(text)
            except Exception as exc:
                logger.debug("Failed to send text to ESP32: %s", exc)

    async def broadcast_esp32(self, payload: bytes | str) -> None:
        """Send bytes or text frame to all connected ESP32-S3 clients."""
        for ws in list(self._esp32_sessions.keys()):
            try:
                await ws.send(payload)
            except Exception as exc:
                logger.debug("Failed to broadcast to ESP32: %s", exc)

    async def send_esp32_audio_downlink(self, audio_downlink_payload: bytes) -> None:
        """Stream 8-byte AudioDownlinkHeader + PCM16 audio inside 0x11 PB binary frames."""
        require_auth = bool(self._effective_device_secret())
        for session in list(self._esp32_sessions.values()):
            if require_auth and not session.authenticated:
                continue
            session.seq_out = (session.seq_out + 1) & 0xFFFF
            frame = encode_frame(
                FrameType.AUDIO_DOWNLINK_FRAME,
                audio_downlink_payload,
                seq_id=session.seq_out,
            )
            try:
                await session.conn.send(frame)
            except Exception:
                self._esp32_sessions.pop(session.conn, None)

    async def _sync_esp32_expression(self, state: str) -> None:
        if not self._esp32_sessions:
            return
        emo_map = {
            "IDLE": "IDLE",
            "LISTENING": "LISTENING",
            "THINKING": "FOCUSED",
            "TOOL_CALL": "FOCUSED",
            "WAITING_2FA": "ALERT",
            "SPEAKING": "SPEAKING",
            "HAPPY": "HAPPY",
        }
        emo = emo_map.get(state, "IDLE")
        await self._broadcast_esp32_control(
            FrameType.HARNESS_RPC_REQ,
            {
                "callId": f"expr_{int(time.time() * 1000)}",
                "method": "set_expression",
                "params": {
                    "emotion": emo,
                    "state": state,
                    "detail": (self.detail or "")[:64],
                },
            },
        )

    @staticmethod
    def _is_loopback_peer(websocket: ServerConnection) -> bool:
        addr = getattr(websocket, "remote_address", None)
        host = str(addr[0] if isinstance(addr, (tuple, list)) and addr else "").strip().lower()
        return host in ("127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1")

    @staticmethod
    def _is_allowed_ui_origin(websocket: ServerConnection) -> bool:
        req = getattr(websocket, "request", None)
        headers = getattr(req, "headers", None) if req is not None else getattr(websocket, "request_headers", None)
        origin = str((headers.get("Origin") or headers.get("origin") or "") if headers is not None else "").strip().lower()
        if not origin:
            return True
        parsed = urllib.parse.urlparse(origin)
        if parsed.scheme in ("app", "capacitor", "tauri", "file"):
            return True
        host = (parsed.hostname or "").lower()
        return host in ("127.0.0.1", "localhost", "::1")

    def _extract_ws_bearer_token(self, websocket: ServerConnection) -> str:
        token = ""
        req = getattr(websocket, "request", None)
        headers = getattr(req, "headers", None) if req is not None else getattr(websocket, "request_headers", None)
        if headers is not None:
            auth_hdr = headers.get("Authorization") or headers.get("authorization") or ""
            if auth_hdr.lower().startswith("bearer "):
                token = auth_hdr[7:].strip()
        path = getattr(req, "path", "") if req is not None else getattr(websocket, "path", "")
        if not token and path and "?" in path:
            qs = urllib.parse.parse_qs(path.split("?", 1)[1])
            token = (qs.get("token") or [""])[0].strip()
        return token

    async def _handle_ui_client(self, websocket: ServerConnection) -> None:
        if not self._is_allowed_ui_origin(websocket):
            logger.warning("Rejected BrainBus UI WS from disallowed Origin (%s)", websocket.remote_address)
            await websocket.close(code=4403, reason="Disallowed Origin")
            return
        bus_token = os.getenv("LOBO_BRAIN_BUS_TOKEN", "").strip()
        if bus_token:
            provided = self._extract_ws_bearer_token(websocket)
            if not provided or not hmac.compare_digest(provided.encode("utf-8"), bus_token.encode("utf-8")):
                logger.warning("Rejected BrainBus UI WS with missing/invalid token (%s)", websocket.remote_address)
                await websocket.close(code=4401, reason="Unauthorized")
                return
        session = self._extract_ws_session(websocket)
        self._ui_clients.add(websocket)
        if session is not None:
            self._ui_client_roles[websocket] = session["role"]
            self._ui_client_users[websocket] = session["user"]
        elif self.auth_mgr and self.auth_mgr.is_configured():
            self._ui_client_roles[websocket] = "guest"
            self._ui_client_users[websocket] = "anonymous"
        elif self._is_loopback_peer(websocket):
            self._ui_client_roles[websocket] = "owner"
            self._ui_client_users[websocket] = "local-loopback"
        else:
            # Fail closed for non-loopback peers when auth_mgr is unconfigured.
            self._ui_client_roles[websocket] = "guest"
            self._ui_client_users[websocket] = "lan-unauthenticated"
        logger.info("UI/Simulator client connected: %s", websocket.remote_address)
        try:
            await websocket.send(json.dumps(self.current_state_event()))
            if self.latest_island_config is not None:
                await websocket.send(
                    json.dumps({"type": "island_config", "config": self.latest_island_config})
                )
            if self.latest_widget_frame is not None:
                await websocket.send(json.dumps(self.latest_widget_frame))
            if self._active_challenge is not None and self.state == "WAITING_2FA":
                await websocket.send(
                    json.dumps(
                        {
                            "type": "touch_2fa_challenge",
                            "challenge": self._active_challenge,
                        }
                    )
                )

            async for raw_msg in websocket:
                if not isinstance(raw_msg, str):
                    continue
                try:
                    msg = json.loads(raw_msg)
                except json.JSONDecodeError:
                    await websocket.send(
                        json.dumps({"type": "error", "error": "Invalid JSON payload"})
                    )
                    continue
                if not isinstance(msg, dict):
                    await websocket.send(
                        json.dumps({"type": "error", "error": "JSON payload must be an object"})
                    )
                    continue
                await self._dispatch_ui_message(msg, websocket)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            was_relay = websocket in self._ble_relay_clients
            self._ble_relay_clients.discard(websocket)
            self._ui_clients.discard(websocket)
            self._ui_client_roles.pop(websocket, None)
            self._ui_client_users.pop(websocket, None)
            self._ws_rate_limiter.reset(f"ui:{id(websocket)}")
            if was_relay:
                await self.broadcast_ui(self.current_state_event())
            logger.info("UI/Simulator client disconnected: %s", websocket.remote_address)

    async def _dispatch_ui_message(
        self, msg: dict[str, Any], sender: ServerConnection
    ) -> None:
        mtype = str(msg.get("type") or "").strip()

        if mtype == "ping":
            await sender.send(json.dumps({"type": "pong", "ts": time.time()}))
            return

        allowed, retry_after = self._ws_rate_limiter.allow(f"ui:{id(sender)}")
        if not allowed:
            await sender.send(
                json.dumps(
                    {
                        "type": "error",
                        "code": 4429,
                        "error": "rate_limit_exceeded",
                        "retryAfterSec": retry_after,
                    }
                )
            )
            return

        sender_role = self._ui_client_roles.get(sender, "guest")
        if mtype in ("language_sync", "ble_relay_status", "esp32_relay_frame", "text_command", "voice_trigger", "touch_2fa_response"):
            if sender_role not in ("owner", "admin", "operator"):
                await sender.send(json.dumps({"type": "error", "code": 4403, "error": "forbidden"}))
                return
            if mtype in ("language_sync", "ble_relay_status", "esp32_relay_frame"):
                sig_ok, sig_err = self._verify_command_envelope(mtype, msg)
                if not sig_ok:
                    await sender.send(json.dumps({"type": "error", "code": 4401, "error": sig_err}))
                    return

        if mtype == "language_sync":
            raw_lang = str(msg.get("language") or "en").strip().lower()
            if raw_lang.startswith("te") or raw_lang == "telugu":
                norm_lang = "te"
            elif raw_lang.startswith("hi") or raw_lang == "hindi":
                norm_lang = "hi"
            else:
                norm_lang = "en"
            self.ui_language = norm_lang
            logger.info("UI language synced to %s", norm_lang)
            if self.on_ui_language_change is not None:
                try:
                    self.on_ui_language_change(norm_lang)
                except Exception as exc:
                    logger.warning("on_ui_language_change failed: %s", exc)
            return

        if mtype == "ble_relay_status":
            connected = bool(msg.get("connected", False))
            changed = False
            if connected:
                if sender not in self._ble_relay_clients:
                    self._ble_relay_clients.add(sender)
                    changed = True
                    logger.info("Desktop WebBLE relay registered (%s)", sender.remote_address)
            else:
                if sender in self._ble_relay_clients:
                    self._ble_relay_clients.discard(sender)
                    changed = True
                    logger.info("Desktop WebBLE relay disconnected (%s)", sender.remote_address)
            if changed:
                await self.broadcast_ui(self.current_state_event())
                if self.on_esp32_link_changed is not None:
                    try:
                        self.on_esp32_link_changed(connected, "ble_relay")
                    except Exception:
                        pass
            return

        if mtype == "esp32_relay_frame":
            raw_b64 = str(msg.get("frameBase64") or "").strip()
            if not raw_b64:
                return
            try:
                raw_bytes = base64.b64decode(raw_b64, validate=True)
                frame = decode_frame(raw_bytes)
            except Exception as exc:
                logger.debug("Dropped invalid BLE relay upstream frame: %s", exc)
                return
            if frame.header.frame_type == FrameType.TOUCH_2FA_RESPONSE:
                await self.process_external_touch_2fa_response(frame, source="esp32_ble_relay")
            elif frame.header.frame_type == FrameType.HARNESS_RPC_RES:
                if self.on_esp32_relay_rpc_res is not None:
                    try:
                        try:
                            res_obj = decode_msgpack(frame.payload)
                        except Exception:
                            res_obj = json.loads(frame.payload.decode("utf-8"))
                        if isinstance(res_obj, dict):
                            self.on_esp32_relay_rpc_res(res_obj)
                    except Exception:
                        pass
            return

        if mtype in _SIGNED_UI_COMMANDS:
            sig_ok, sig_err = self._verify_command_envelope(mtype, msg)
            if not sig_ok:
                await sender.send(
                    json.dumps({"type": "error", "code": 4401, "error": sig_err})
                )
                return

        if mtype == "voice_trigger":
            if self.on_voice_trigger is None:
                return
            now = time.monotonic()
            if self._voice_busy or (now - self._last_voice_trigger_ts) < self._voice_debounce_sec:
                logger.debug("Ignored duplicate voice_trigger (busy=%s)", self._voice_busy)
                return
            self._voice_busy = True
            self._last_voice_trigger_ts = now
            asyncio.create_task(self._run_voice_trigger_guarded())
            return

        if mtype == "text_command":
            text = str(msg.get("text") or "").strip()
            if text and self.on_text_command is not None:
                asyncio.create_task(self.on_text_command(text))
            return

        if mtype == "island_test":
            await self.broadcast_ui({
                "type": "island_test",
                "title": str(msg.get("title") or "LOBO Island"),
                "detail": str(msg.get("detail") or "Test Notification / Expanded Preview"),
            })
            return

        if mtype == "passkey_submit":
            entered = str(msg.get("passkey") or "")
            if self.on_passkey_submit is not None:
                await self.on_passkey_submit(entered, sender)
            return

        if mtype == "passkey_cancel":
            if self.on_passkey_submit is not None:
                await self.on_passkey_submit("__cancel__", sender)
            return

        if mtype == "touch_2fa_response":
            challenge_id = str(msg.get("challengeId") or "").strip()
            decision = str(msg.get("decision") or "").strip()
            try:
                raw_ts = msg.get("touchTimestampMs")
                touch_ts = int(raw_ts) if raw_ts is not None and raw_ts != "" else int(time.time() * 1000)
            except (ValueError, TypeError):
                await sender.send(
                    json.dumps(
                        {
                            "type": "error",
                            "error": "Invalid touchTimestampMs",
                            "challengeId": challenge_id,
                        }
                    )
                )
                return
            sig_hex = str(msg.get("signatureHex") or "")
            source = str(msg.get("source") or "virtual_esp32_ui")
            ok, reason = self.consent_gate.submit_touch_response(
                challenge_id,
                decision,
                touch_timestamp_ms=touch_ts,
                signature_hex=sig_hex,
                source=source,
                actor_user=self._ui_client_users.get(sender, "ui"),
                actor_role=self._ui_client_roles.get(sender, "guest"),
            )
            if ok:
                approved = decision.upper().startswith("APPROVED")
                self._active_challenge = None
                await self.broadcast_ui(
                    {
                        "type": "touch_2fa_resolved",
                        "challengeId": challenge_id,
                        "decision": decision,
                        "approved": approved,
                    }
                )
                # Keep physical Max Lobo synced when user resolves 2FA from Dynamic Island / UI
                if source in {"virtual_esp32_ui", "dynamic_island_ui", "desktop_ui"}:
                    await self._broadcast_esp32_control(
                        FrameType.HARNESS_RPC_REQ,
                        {
                            "callId": f"2fa_dism_{int(time.time() * 1000)}",
                            "method": "touch_2fa.dismiss",
                            "params": {"challengeId": challenge_id, "approved": approved},
                        },
                    )
                self.state = "THINKING" if approved else "IDLE"
                self.detail = "Approved — continuing..." if approved else "Action denied"
                await self.broadcast_ui(self.current_state_event())
            else:
                await sender.send(
                    json.dumps(
                        {
                            "type": "error",
                            "error": reason,
                            "challengeId": challenge_id,
                        }
                    )
                )
            return

        if mtype == "media_update":
            media_obj = msg.get("media") if isinstance(msg.get("media"), dict) else msg
            raw_pos = media_obj.get("pos")
            if raw_pos is None:
                raw_pos = media_obj.get("position")
            raw_dur = media_obj.get("dur")
            if raw_dur is None:
                raw_dur = media_obj.get("duration")
            try:
                pos_val = float(raw_pos) if raw_pos is not None and raw_pos != "" else 0.0
                dur_val = float(raw_dur) if raw_dur is not None and raw_dur != "" else 0.0
            except (ValueError, TypeError):
                await sender.send(
                    json.dumps({"type": "error", "error": "Invalid numeric media position/duration"})
                )
                return
            self.media = {
                "title": str(media_obj.get("title") or "")[:128],
                "artist": str(media_obj.get("artist") or "")[:128],
                "pos": pos_val,
                "dur": dur_val,
                "playing": bool(media_obj.get("playing", False)),
            }
            await self.broadcast_ui(self.current_state_event())
            await self._forward_media_to_esp32()
            if self.on_media_update is not None:
                asyncio.create_task(self.on_media_update(dict(self.media)))
            return

        if mtype == "notification_update":
            saved = self._record_notification(msg)
            if self.on_notification_update is not None:
                asyncio.create_task(self.on_notification_update(dict(saved)))
            return

        if mtype == "weather_update":
            if self.on_weather_update is not None:
                asyncio.create_task(self.on_weather_update(dict(msg)))
            return

        if mtype == "pet":
            ear = str(msg.get("ear") or "right")
            if self.state == "IDLE":
                await self.set_state("HAPPY", f"Happy {ear} ear pet!")
                await self.broadcast_ui({"type": "pet_ack", "ear": ear})
            return

    async def _run_voice_trigger_guarded(self) -> None:
        try:
            if self.on_voice_trigger is not None:
                await self.on_voice_trigger()
        except Exception as exc:
            logger.error("voice_trigger handler failed: %s", exc)
        finally:
            self._voice_busy = False

    async def _forward_media_to_esp32(self) -> None:
        if not self._esp32_sessions:
            return
        title = self.media.get("title") or ""
        artist = self.media.get("artist") or ""
        track_label = f"{title} - {artist}".strip(" -") if (title or artist) else ""
        await self._broadcast_esp32_control(
            FrameType.HARNESS_RPC_REQ,
            {
                "callId": f"media_{int(time.time() * 1000)}",
                "method": "telemetry_sync",
                "params": {
                    "cpuPercent": 0,
                    "ramPercent": 0,
                    "gpuPercent": 0,
                    "mediaTrack": track_label[:64],
                    "mediaPlaying": bool(self.media.get("playing", False)),
                    "mediaPosSec": float(self.media.get("pos", 0.0)),
                    "mediaDurSec": float(self.media.get("dur", 0.0)),
                },
            },
        )

    async def _handle_esp32_client(self, websocket: ServerConnection) -> None:
        session = Esp32SessionState(conn=websocket)
        self._esp32_sessions[websocket] = session
        logger.info("ESP32-S3 binary client connected: %s", websocket.remote_address)

        # Send host HELLO_HANDSHAKE on connect with fresh challenge nonce
        hello_host = {
            "deviceId": "lobo-agentic-brain",
            "firmwareVersion": "1.0.0",
            "nonce": session.hello_nonce,
            "authChallengeNonce": session.hello_nonce,
            "psramFreeBytes": 0,
            "sdCardCapacityBytes": 0,
            "sdCardFreeBytes": 0,
            "ed25519PublicKeyHex": "0" * 64,
            "capabilities": ["hermes_agent", "faster_whisper", "kokoro_tts", "touch_2fa"],
        }
        try:
            await websocket.send(
                encode_control_frame(FrameType.HELLO_HANDSHAKE, hello_host, seq_id=1)
            )
            async for raw_data in websocket:
                if isinstance(raw_data, (bytes, bytearray)):
                    await self._handle_esp32_binary_frame(session, raw_data)
                elif isinstance(raw_data, str):
                    await self._handle_esp32_text_frame(session, raw_data)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            self._esp32_sessions.pop(websocket, None)
            self._ws_rate_limiter.reset(f"esp32:{id(websocket)}")
            logger.info("ESP32-S3 client disconnected: %s", websocket.remote_address)
            if self.on_esp32_link_changed is not None:
                try:
                    self.on_esp32_link_changed(False, "wifi_inbound")
                except Exception:
                    pass
            await self.broadcast_ui(self.current_state_event())

    async def _handle_esp32_text_frame(self, session: Esp32SessionState, text: str) -> None:
        session.last_seen = time.monotonic()
        allowed, retry_after = self._ws_rate_limiter.allow(f"esp32:{id(session.conn)}")
        if not allowed:
            await session.conn.send(
                json.dumps(
                    {
                        "type": "error",
                        "code": 4429,
                        "error": "rate_limit_exceeded",
                        "retryAfterSec": retry_after,
                    }
                )
            )
            return
        try:
            msg = json.loads(text)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        mtype = str(msg.get("type") or "")
        if self._effective_device_secret() and not session.authenticated:
            await session.conn.send(json.dumps({"type": "error", "code": 4401, "error": "hello_auth_required"}))
            return
        if mtype in _SIGNED_UI_COMMANDS:
            sig_ok, sig_err = self._verify_command_envelope(mtype, msg)
            if not sig_ok:
                await session.conn.send(
                    json.dumps({"type": "error", "code": 4401, "error": sig_err})
                )
                return
        if mtype == "pet":
            ear = msg.get("ear", "right")
            if ear == "right":
                await self.set_state("HAPPY", "Petted Right Ear")
            else:
                await self.set_state("CURIOUS", "Petted Left Ear")
            await self.broadcast_ui(msg)
        elif mtype == "voice_trigger":
            await self._run_voice_trigger_guarded()
        elif mtype in ("sd_status", "widget_ack", "automation_trigger"):
            logger.info("ESP32 JSON event: %s", msg)
            await self.broadcast_ui(msg)

    async def _handle_esp32_binary_frame(
        self, session: Esp32SessionState, raw_data: bytes | bytearray
    ) -> None:
        try:
            frame = decode_frame(raw_data)
        except ProtocolError as exc:
            logger.warning("Dropped invalid PB binary frame from ESP32: %s", exc)
            return

        session.last_seen = time.monotonic()
        ftype = frame.header.frame_type

        if ftype == FrameType.HELLO_HANDSHAKE:
            info = decode_msgpack(frame.payload) if frame.payload else {}
            if isinstance(info, dict):
                session.device_id = str(info.get("deviceId") or session.device_id)
            secret = self._effective_device_secret()
            if secret:
                auth_sig_hex = (
                    str(info.get("authSignatureHex") or "").strip().lower()
                    if isinstance(info, dict)
                    else ""
                )
                auth_nonce = (
                    str(info.get("authChallengeNonce") or "").strip()
                    if isinstance(info, dict)
                    else ""
                )
                esp_pub_hex = (
                    str(info.get("ed25519PublicKeyHex") or "").strip()
                    if isinstance(info, dict)
                    else ""
                )
                sig_hex = str(info.get("signatureHex") or "") if isinstance(info, dict) else ""
                client_nonce = (
                    str(info.get("nonce") or session.hello_nonce)
                    if isinstance(info, dict)
                    else ""
                )
                try:
                    ts_ms = int(info.get("timestampMs") or 0) if isinstance(info, dict) else 0
                except (ValueError, TypeError):
                    ts_ms = 0
                firmware_hmac_ok = False
                if (
                    len(auth_sig_hex) == 64
                    and auth_nonce == session.hello_nonce
                    and esp_pub_hex
                ):
                    auth_msg = f"lobo-agentic-brain|{session.hello_nonce}|{session.device_id}|{esp_pub_hex}".encode(
                        "utf-8"
                    )
                    expected_fw = hmac.new(secret, auth_msg, hashlib.sha256).hexdigest()
                    firmware_hmac_ok = hmac.compare_digest(expected_fw, auth_sig_hex)
                legacy_hmac_ok = (
                    client_nonce == session.hello_nonce
                    and verify_hello_hmac(
                        secret, session.device_id, session.hello_nonce, sig_hex, ts_ms
                    )
                )
                if firmware_hmac_ok or legacy_hmac_ok:
                    session.authenticated = True
                    logger.info(
                        "ESP32-S3 HELLO_HANDSHAKE authenticated for device=%s",
                        session.device_id,
                    )
                    if self.on_esp32_link_changed is not None:
                        try:
                            self.on_esp32_link_changed(True, "wifi_inbound")
                        except Exception:
                            pass
                else:
                    session.authenticated = False
                    logger.warning(
                        "ESP32 HELLO_HANDSHAKE failed HMAC authentication for device=%s",
                        session.device_id,
                    )
                    try:
                        await session.conn.send(
                            json.dumps({"type": "error", "code": 4401, "error": "hello_auth_required"})
                        )
                        await session.conn.close(code=4401, reason="hello_auth_required")
                    except Exception:
                        pass
                    return
            else:
                session.authenticated = True
            mode_msg = {
                "targetMode": int(RobotMode.AGENTIC_CONNECTED),
                "companionHost": self.host,
                "companionPort": self.bound_esp32_port,
                "transitionReason": "AGENTIC_BRAIN_READY",
            }
            session.seq_out = (session.seq_out + 1) & 0xFFFF
            await session.conn.send(
                encode_control_frame(
                    FrameType.MODE_TRANSITION, mode_msg, seq_id=session.seq_out
                )
            )
            await self.broadcast_ui(self.current_state_event())
            if self.latest_widget_frame is not None:
                try:
                    await session.conn.send(json.dumps(self.latest_widget_frame))
                except Exception:
                    pass
            return

        if self._effective_device_secret() and not session.authenticated:
            try:
                await session.conn.send(
                    json.dumps({"type": "error", "code": 4401, "error": "hello_auth_required"})
                )
            except Exception:
                pass
            return

        if ftype == FrameType.HEARTBEAT_PING:
            pong = {
                "timestampUs": int(time.time() * 1_000_000),
                "batteryPercent": 100,
                "wifiRssi": 0,
            }
            await session.conn.send(
                encode_control_frame(
                    FrameType.HEARTBEAT_PONG, pong, seq_id=frame.header.seq_id
                )
            )
            return

        if ftype == FrameType.HEARTBEAT_PONG:
            return

        if ftype == FrameType.TOUCH_2FA_RESPONSE:
            resp = decode_msgpack(frame.payload)
            if not isinstance(resp, dict):
                return
            challenge_id = str(resp.get("challengeId") or "")
            decision = str(resp.get("decision") or "")
            try:
                touch_ts = int(resp.get("touchTimestampMs") or 0)
            except (ValueError, TypeError):
                logger.warning("Rejected ESP32 2FA response (%s): invalid touchTimestampMs", challenge_id)
                return
            sig_hex = str(resp.get("signatureHex") or "")
            ok, reason = self.consent_gate.submit_touch_response(
                challenge_id,
                decision,
                touch_timestamp_ms=touch_ts,
                signature_hex=sig_hex,
                source="esp32_pb",
            )
            if ok:
                approved = decision.upper().startswith("APPROVED")
                self._active_challenge = None
                await self.broadcast_ui(
                    {
                        "type": "touch_2fa_resolved",
                        "challengeId": challenge_id,
                        "decision": decision,
                        "approved": approved,
                    }
                )
                self.state = "THINKING" if approved else "IDLE"
                self.detail = "Approved — continuing..." if approved else "Action denied"
                await self.broadcast_ui(self.current_state_event())
            else:
                logger.warning("Rejected ESP32 2FA response (%s): %s", challenge_id, reason)
            return

        if ftype == FrameType.AUDIO_UPLINK_FRAME:
            uplink = decode_audio_uplink_payload(frame.payload)
            if uplink.sample_count > 0 and uplink.audio_data:
                session.uplink_pcm_chunks.append(uplink.audio_data)
                if uplink.vad_active:
                    session.uplink_speech_seen = True
                # Cap buffered turn at ~10 seconds (320KB)
                if sum(len(c) for c in session.uplink_pcm_chunks) >= 320000:
                    await self._flush_esp32_audio(session)
            else:
                # End-of-turn marker (sampleCount == 0) per firmware voice_streamer.cpp
                await self._flush_esp32_audio(session)
            return

        if ftype == FrameType.HARNESS_RPC_REQ:
            req = decode_msgpack(frame.payload)
            if isinstance(req, dict):
                call_id = str(req.get("callId") or "rpc")
                method = str(req.get("method") or "")
                if method not in _SUPPORTED_ESP32_RPC_METHODS:
                    res = {
                        "callId": call_id,
                        "success": False,
                        "ok": False,
                        "error": "unsupported_method",
                        "method": method,
                    }
                    await session.conn.send(
                        encode_control_frame(
                            FrameType.HARNESS_RPC_RES, res, seq_id=frame.header.seq_id
                        )
                    )
                    return
                res = {"callId": call_id, "success": True, "ok": True, "result": {"method": method}}
                await session.conn.send(
                    encode_control_frame(
                        FrameType.HARNESS_RPC_RES, res, seq_id=frame.header.seq_id
                    )
                )
                if method == "ai_quick_briefing" and self.on_text_command is not None:
                    asyncio.create_task(
                        self.on_text_command("Give me a brief workspace status check.")
                    )

    async def _flush_esp32_audio(self, session: Esp32SessionState) -> None:
        if not session.uplink_pcm_chunks:
            return
        pcm_bytes = b"".join(session.uplink_pcm_chunks)
        session.uplink_pcm_chunks.clear()
        had_speech = session.uplink_speech_seen
        session.uplink_speech_seen = False
        if self.on_esp32_utterance is not None and (had_speech or len(pcm_bytes) >= 3200):
            asyncio.create_task(self.on_esp32_utterance(pcm_bytes))
