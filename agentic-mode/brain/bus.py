"""Central WebSocket Hub for Agentic Mode Brain.

Exposes two servers on WS_HOST (default 0.0.0.0 so Windows 11 KVM VM
192.168.122.1 and LAN ESP32-S3 hardware can connect directly):
  1. JSON Event Bus (port 8765): Dynamic Island + Virtual ESP32 simulator.
  2. ESP32-S3 PB Binary Server (port 8443): Hardware firmware over Wi-Fi WS.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

import websockets
from websockets.asyncio.server import Server, ServerConnection, serve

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
)

logger = logging.getLogger(__name__)


@dataclass
class Esp32SessionState:
    conn: ServerConnection
    device_id: str = "esp32-s3"
    authenticated: bool = False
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
    ) -> None:
        self.host = host
        self.ui_port = ui_port
        self.esp32_port = esp32_port
        self.consent_gate = consent_gate if consent_gate is not None else ConsentGate()

        self.on_text_command = on_text_command
        self.on_voice_trigger = on_voice_trigger
        self.on_esp32_utterance = on_esp32_utterance
        self.on_media_update = on_media_update
        self.on_notification_update = on_notification_update
        self.on_weather_update = on_weather_update
        self.on_esp32_control_forward = on_esp32_control_forward

        self._ui_clients: set[ServerConnection] = set()
        self._esp32_sessions: dict[ServerConnection, Esp32SessionState] = {}
        self._ui_server: Optional[Server] = None
        self._esp32_server: Optional[Server] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None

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

    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self.consent_gate.set_event_loop(self._loop)
        self.consent_gate.set_emitters(
            emit_challenge=self.emit_2fa_challenge,
            emit_notice=self.emit_tier2_notice,
        )

        self._ui_server = await serve(
            self._handle_ui_client,
            self.host,
            self.ui_port,
        )
        self._esp32_server = await serve(
            self._handle_esp32_client,
            self.host,
            self.esp32_port,
        )
        logger.info(
            "BrainBus listening: JSON UI ws://%s:%d | ESP32 PB ws://%s:%d",
            self.host,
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
            "esp32_connected": self.esp32_connected_count > 0,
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
        for session in list(self._esp32_sessions.values()):
            session.seq_out = (session.seq_out + 1) & 0xFFFF
            frame = encode_control_frame(frame_type, payload_obj, seq_id=session.seq_out)
            try:
                await session.conn.send(frame)
            except Exception:
                self._esp32_sessions.pop(session.conn, None)

    async def process_external_touch_2fa_response(self, frame: Any, *, source: str = "esp32_pb_outbound") -> bool:
        """Process decoded TOUCH_2FA_RESPONSE MessagePack frame from outbound ESP32 WS connection."""
        resp = decode_msgpack(frame.payload)
        if not isinstance(resp, dict):
            return False
        challenge_id = str(resp.get("challengeId") or "")
        decision = str(resp.get("decision") or "")
        touch_ts = int(resp.get("touchTimestampMs") or 0)
        sig_hex = str(resp.get("signatureHex") or "")
        ok, reason = self.consent_gate.submit_touch_response(
            challenge_id,
            decision,
            touch_timestamp_ms=touch_ts,
            signature_hex=sig_hex,
            source=source,
        )
        if ok:
            self._active_challenge = None
            await self.broadcast_ui(
                {
                    "type": "touch_2fa_resolved",
                    "challengeId": challenge_id,
                    "decision": decision,
                    "approved": decision.upper().startswith("APPROVED"),
                }
            )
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
        for session in list(self._esp32_sessions.values()):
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

    async def _handle_ui_client(self, websocket: ServerConnection) -> None:
        self._ui_clients.add(websocket)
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
                if isinstance(msg, dict):
                    await self._dispatch_ui_message(msg, websocket)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            self._ui_clients.discard(websocket)
            logger.info("UI/Simulator client disconnected: %s", websocket.remote_address)

    async def _dispatch_ui_message(
        self, msg: dict[str, Any], sender: ServerConnection
    ) -> None:
        mtype = str(msg.get("type") or "").strip()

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

        if mtype == "touch_2fa_response":
            challenge_id = str(msg.get("challengeId") or "").strip()
            decision = str(msg.get("decision") or "").strip()
            touch_ts = int(msg.get("touchTimestampMs") or int(time.time() * 1000))
            sig_hex = str(msg.get("signatureHex") or "")
            source = str(msg.get("source") or "virtual_esp32_ui")
            ok, reason = self.consent_gate.submit_touch_response(
                challenge_id,
                decision,
                touch_timestamp_ms=touch_ts,
                signature_hex=sig_hex,
                source=source,
            )
            if ok:
                self._active_challenge = None
                await self.broadcast_ui(
                    {
                        "type": "touch_2fa_resolved",
                        "challengeId": challenge_id,
                        "decision": decision,
                        "approved": decision.upper().startswith("APPROVED"),
                    }
                )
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
            self.media = {
                "title": str(media_obj.get("title") or "")[:128],
                "artist": str(media_obj.get("artist") or "")[:128],
                "pos": float(raw_pos or 0.0),
                "dur": float(raw_dur or 0.0),
                "playing": bool(media_obj.get("playing", False)),
            }
            await self.broadcast_ui(self.current_state_event())
            await self._forward_media_to_esp32()
            if self.on_media_update is not None:
                asyncio.create_task(self.on_media_update(dict(self.media)))
            return

        if mtype == "notification_update":
            if self.on_notification_update is not None:
                asyncio.create_task(self.on_notification_update(dict(msg)))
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

        if mtype == "ping":
            await sender.send(json.dumps({"type": "pong", "ts": time.time()}))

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

        # Send host HELLO_HANDSHAKE on connect
        hello_host = {
            "deviceId": "lobo-agentic-brain",
            "firmwareVersion": "1.0.0",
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
            logger.info("ESP32-S3 client disconnected: %s", websocket.remote_address)
            await self.broadcast_ui(self.current_state_event())

    async def _handle_esp32_text_frame(self, session: Esp32SessionState, text: str) -> None:
        session.last_seen = time.monotonic()
        try:
            msg = json.loads(text)
        except Exception:
            return
        mtype = msg.get("type")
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
            touch_ts = int(resp.get("touchTimestampMs") or 0)
            sig_hex = str(resp.get("signatureHex") or "")
            ok, reason = self.consent_gate.submit_touch_response(
                challenge_id,
                decision,
                touch_timestamp_ms=touch_ts,
                signature_hex=sig_hex,
                source="esp32_pb",
            )
            if ok:
                self._active_challenge = None
                await self.broadcast_ui(
                    {
                        "type": "touch_2fa_resolved",
                        "challengeId": challenge_id,
                        "decision": decision,
                        "approved": decision.upper().startswith("APPROVED"),
                    }
                )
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
                res = {"callId": call_id, "success": True, "result": {"method": method}}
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
