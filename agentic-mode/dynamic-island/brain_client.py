"""Non-blocking QThread + asyncio WebSocket client bridging Windows Dynamic Island to LOBO BrainBus.

Runs on Windows 11 (host or KVM guest pointing at ws://192.168.122.1:8765) while keeping
pure-Python AsyncBrainConnector importable and testable on Linux without PyQt6.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from typing import Any, Callable, Optional

import websockets

logger = logging.getLogger(__name__)

DEFAULT_BRAIN_WS_URL = "ws://127.0.0.1:8765"

try:
    from PyQt6.QtCore import QThread, pyqtSignal

    HAS_PYQT6 = True
except ImportError:  # pragma: no cover - headless Linux test environment
    HAS_PYQT6 = False
    QThread = object  # type: ignore[misc,assignment]
    pyqtSignal = None  # type: ignore[assignment]


def resolve_brain_ws_url(ws_url: Optional[str] = None) -> str:
    """Resolve BrainBus WebSocket URL from explicit arg or BRAIN_WS_URL env var."""
    return (ws_url or os.getenv("BRAIN_WS_URL") or DEFAULT_BRAIN_WS_URL).strip()


def build_media_update_payload(
    title: str,
    artist: str,
    position: float,
    duration: float,
    playing: bool,
) -> dict[str, Any]:
    """Build a BrainBus-compatible media_update JSON payload.

    Includes both `pos`/`dur` (read by BrainBus & Virtual ESP32) and
    `position`/`duration` fields for clarity across consumers.
    """
    dur_val = round(max(0.0, float(duration or 0.0)), 2)
    pos_val = round(max(0.0, float(position or 0.0)), 2)
    if dur_val > 0.0:
        pos_val = min(pos_val, dur_val)
    return {
        "type": "media_update",
        "title": str(title or "")[:128],
        "artist": str(artist or "")[:128],
        "position": pos_val,
        "duration": dur_val,
        "pos": pos_val,
        "dur": dur_val,
        "playing": bool(playing),
    }


class AsyncBrainConnector:
    """Pure-asyncio resilient WebSocket client for LOBO BrainBus (auto-reconnect + 1Hz media sync)."""

    def __init__(
        self,
        ws_url: Optional[str] = None,
        *,
        media_interval_sec: float = 1.0,
        voice_debounce_sec: float = 0.6,
        on_connection: Optional[Callable[[bool], None]] = None,
        on_state: Optional[Callable[[str, str], None]] = None,
        on_challenge: Optional[Callable[[dict[str, Any]], None]] = None,
        on_resolved: Optional[Callable[[dict[str, Any]], None]] = None,
        on_transcript: Optional[Callable[[str], None]] = None,
        on_reply: Optional[Callable[[str], None]] = None,
        on_error: Optional[Callable[[str], None]] = None,
        on_island_config: Optional[Callable[[dict[str, Any]], None]] = None,
        on_island_test: Optional[Callable[[dict[str, Any]], None]] = None,
        on_passkey_challenge: Optional[Callable[[dict[str, Any]], None]] = None,
        on_passkey_status: Optional[Callable[[dict[str, Any]], None]] = None,
        on_passkey_resolved: Optional[Callable[[dict[str, Any]], None]] = None,
    ) -> None:
        self.ws_url = resolve_brain_ws_url(ws_url)
        self.media_interval_sec = max(0.2, float(media_interval_sec))
        self.voice_debounce_sec = max(0.0, float(voice_debounce_sec))

        self.on_connection = on_connection
        self.on_state = on_state
        self.on_challenge = on_challenge
        self.on_resolved = on_resolved
        self.on_transcript = on_transcript
        self.on_reply = on_reply
        self.on_error = on_error
        self.on_island_config = on_island_config
        self.on_island_test = on_island_test
        self.on_passkey_challenge = on_passkey_challenge
        self.on_passkey_status = on_passkey_status
        self.on_passkey_resolved = on_passkey_resolved

        self._voice_lock = threading.Lock()
        self._last_voice_trigger_ts = 0.0
        self._media_lock = threading.Lock()
        self._media_snapshot: dict[str, Any] = {
            "title": "",
            "artist": "",
            "position": 0.0,
            "duration": 0.0,
            "playing": False,
            "updated_at": time.monotonic(),
        }

        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._outbound_queue: Optional[asyncio.Queue[dict[str, Any]]] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._stop_requested = False
        self._connected = False

    @property
    def connected(self) -> bool:
        return self._connected

    def update_media(
        self,
        title: str,
        artist: str,
        position: float,
        duration: float,
        playing: bool,
    ) -> None:
        """Thread-safe update of current Windows SMTC media playback snapshot."""
        with self._media_lock:
            self._media_snapshot = {
                "title": str(title or "")[:128],
                "artist": str(artist or "")[:128],
                "position": max(0.0, float(position or 0.0)),
                "duration": max(0.0, float(duration or 0.0)),
                "playing": bool(playing),
                "updated_at": time.monotonic(),
            }

    def current_media_payload(self) -> dict[str, Any]:
        """Snapshot current media with live position interpolation while playing."""
        with self._media_lock:
            snap = dict(self._media_snapshot)
        pos = float(snap["position"])
        dur = float(snap["duration"])
        if snap["playing"] and snap["title"]:
            elapsed = max(0.0, time.monotonic() - float(snap["updated_at"]))
            pos += min(elapsed, 5.0)
        return build_media_update_payload(
            snap["title"],
            snap["artist"],
            pos,
            dur,
            snap["playing"],
        )

    def send_json(self, payload: dict[str, Any]) -> bool:
        """Thread-safe enqueue of an outbound JSON command (e.g. voice_trigger)."""
        loop = self._loop
        queue = self._outbound_queue
        if loop is None or queue is None or self._stop_requested or not self._connected:
            return False
        try:
            loop.call_soon_threadsafe(queue.put_nowait, dict(payload))
            return True
        except RuntimeError:
            return False

    def send_voice_trigger(self) -> bool:
        """Request Ubuntu Brain to start listening / Push-to-Talk (with debounce)."""
        now = time.monotonic()
        with self._voice_lock:
            if (now - self._last_voice_trigger_ts) < self.voice_debounce_sec:
                return False
            if not self.send_json({"type": "voice_trigger"}):
                return False
            self._last_voice_trigger_ts = now
            return True

    def send_2fa_decision(self, challenge_id: str, decision: str) -> bool:
        """Submit Touch 2FA approval or denial from Dynamic Island UI."""
        cid = (challenge_id or "").strip()
        dec = (decision or "").strip()
        if not cid or not dec:
            return False
        return self.send_json(
            {
                "type": "touch_2fa_response",
                "challengeId": cid,
                "decision": dec,
                "touchTimestampMs": int(time.time() * 1000),
                "source": "dynamic_island_ui",
            }
        )

    def send_passkey_submit(self, passkey: str) -> bool:
        """Submit desktop session passkey to BrainBus."""
        return self.send_json({"type": "passkey_submit", "passkey": str(passkey or "")})

    def send_passkey_cancel(self) -> bool:
        """Cancel pending desktop session passkey prompt."""
        return self.send_json({"type": "passkey_cancel"})

    def send_notification_event(self, app: str, title: str, body: str) -> bool:
        """Forward captured Windows toast notification metadata to BrainBus."""
        return self.send_json(
            {
                "type": "notification_update",
                "app": str(app or "Windows")[:64],
                "title": str(title or "")[:128],
                "body": str(body or "")[:256],
            }
        )

    def send_weather_update(self, temp: str, city: str, desc: str) -> bool:
        """Forward live weather telemetry from Dynamic Island Open-Meteo poller to BrainBus."""
        return self.send_json(
            {
                "type": "weather_update",
                "temp": str(temp or "")[:16],
                "city": str(city or "")[:48],
                "desc": str(desc or "")[:48],
            }
        )

    def request_stop(self) -> None:
        """Signal the async run loop to shut down promptly."""
        self._stop_requested = True
        loop = self._loop
        stop_ev = self._stop_event
        if loop is not None and stop_ev is not None:
            try:
                loop.call_soon_threadsafe(stop_ev.set)
            except RuntimeError:
                pass

    def _emit_connection(self, is_connected: bool) -> None:
        if self._connected != is_connected:
            self._connected = is_connected
            if self.on_connection is not None:
                self.on_connection(is_connected)

    async def run_forever(self) -> None:
        """Connect to BrainBus and auto-reconnect cleanly until request_stop() is called."""
        self._loop = asyncio.get_running_loop()
        self._outbound_queue = asyncio.Queue()
        self._stop_event = asyncio.Event()
        if self._stop_requested:
            self._stop_event.set()

        backoff = 1.0
        while not self._stop_requested:
            try:
                async with websockets.connect(
                    self.ws_url,
                    ping_interval=15,
                    ping_timeout=10,
                    open_timeout=5,
                ) as ws:
                    backoff = 1.0
                    self._drain_stale_queue()
                    self._emit_connection(True)
                    logger.info("Connected to LOBO BrainBus at %s", self.ws_url)
                    await self._run_session(ws)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("LOBO BrainBus reconnect pending (%s): %s", self.ws_url, exc)
            finally:
                self._emit_connection(False)

            if self._stop_requested:
                break
            await self._wait_backoff(backoff)
            backoff = min(5.0, backoff * 1.5)

    def _drain_stale_queue(self) -> None:
        if self._outbound_queue is None:
            return
        while not self._outbound_queue.empty():
            try:
                self._outbound_queue.get_nowait()
            except asyncio.QueueEmpty:
                break

    async def _wait_backoff(self, seconds: float) -> None:
        if self._stop_event is None:
            await asyncio.sleep(seconds)
            return
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    async def _run_session(self, ws: Any) -> None:
        assert self._stop_event is not None
        tasks = [
            asyncio.create_task(self._recv_loop(ws)),
            asyncio.create_task(self._send_loop(ws)),
            asyncio.create_task(self._media_loop(ws)),
            asyncio.create_task(self._stop_event.wait()),
        ]
        try:
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                if task.cancelled():
                    continue
                exc = task.exception()
                if exc is not None:
                    logger.debug("LOBO BrainBus session ended (%s): %s", type(exc).__name__, exc)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()

    async def _recv_loop(self, ws: Any) -> None:
        async for raw_msg in ws:
            if not isinstance(raw_msg, str):
                continue
            try:
                msg = json.loads(raw_msg)
            except json.JSONDecodeError:
                continue
            if isinstance(msg, dict):
                self._dispatch_message(msg)

    def _dispatch_message(self, msg: dict[str, Any]) -> None:
        mtype = str(msg.get("type") or "").strip()
        if mtype == "state":
            state = str(msg.get("state") or "IDLE").upper()
            detail = str(msg.get("detail") or "")
            if self.on_state is not None:
                self.on_state(state, detail)
        elif mtype == "touch_2fa_challenge":
            challenge = msg.get("challenge")
            if isinstance(challenge, dict) and self.on_challenge is not None:
                self.on_challenge(challenge)
        elif mtype == "touch_2fa_resolved":
            if self.on_resolved is not None:
                self.on_resolved(msg)
        elif mtype == "transcript":
            if self.on_transcript is not None:
                self.on_transcript(str(msg.get("text") or ""))
        elif mtype == "reply":
            if self.on_reply is not None:
                self.on_reply(str(msg.get("text") or ""))
        elif mtype == "error":
            if self.on_error is not None:
                self.on_error(str(msg.get("error") or ""))
        elif mtype == "island_config":
            cfg = msg.get("config")
            if isinstance(cfg, dict) and self.on_island_config is not None:
                self.on_island_config(cfg)
        elif mtype == "island_test":
            if self.on_island_test is not None:
                self.on_island_test(msg)
        elif mtype == "passkey_challenge":
            if self.on_passkey_challenge is not None:
                self.on_passkey_challenge(msg)
        elif mtype == "passkey_status":
            if self.on_passkey_status is not None:
                self.on_passkey_status(msg)
        elif mtype == "passkey_resolved":
            if self.on_passkey_resolved is not None:
                self.on_passkey_resolved(msg)

    async def _send_loop(self, ws: Any) -> None:
        assert self._outbound_queue is not None
        while not self._stop_requested:
            payload = await self._outbound_queue.get()
            await ws.send(json.dumps(payload))

    async def _media_loop(self, ws: Any) -> None:
        while not self._stop_requested:
            await ws.send(json.dumps(self.current_media_payload()))
            await asyncio.sleep(self.media_interval_sec)


if HAS_PYQT6:

    class BrainClient(QThread):
        """Non-blocking QThread wrapping AsyncBrainConnector with PyQt6 signals."""

        connection_changed = pyqtSignal(bool)
        state_changed = pyqtSignal(str, str)
        challenge_received = pyqtSignal(dict)
        challenge_resolved = pyqtSignal(dict)
        transcript_received = pyqtSignal(str)
        reply_received = pyqtSignal(str)
        error_received = pyqtSignal(str)
        island_config_received = pyqtSignal(dict)
        island_test_received = pyqtSignal(dict)
        passkey_challenge_received = pyqtSignal(dict)
        passkey_status_received = pyqtSignal(dict)
        passkey_resolved_received = pyqtSignal(dict)

        def __init__(self, ws_url: Optional[str] = None, parent: Any = None) -> None:
            super().__init__(parent)
            self.ws_url = resolve_brain_ws_url(ws_url)
            self._connector = AsyncBrainConnector(
                ws_url=self.ws_url,
                media_interval_sec=1.0,
                on_connection=self.connection_changed.emit,
                on_state=self.state_changed.emit,
                on_challenge=self.challenge_received.emit,
                on_resolved=self.challenge_resolved.emit,
                on_transcript=self.transcript_received.emit,
                on_reply=self.reply_received.emit,
                on_error=self.error_received.emit,
                on_island_config=self.island_config_received.emit,
                on_island_test=self.island_test_received.emit,
                on_passkey_challenge=self.passkey_challenge_received.emit,
                on_passkey_status=self.passkey_status_received.emit,
                on_passkey_resolved=self.passkey_resolved_received.emit,
            )

        @property
        def connected(self) -> bool:
            return self._connector.connected

        def update_media(
            self,
            title: str,
            artist: str,
            position: float,
            duration: float,
            playing: bool,
        ) -> None:
            self._connector.update_media(title, artist, position, duration, playing)

        def update_media_from_dict(self, snapshot: dict[str, Any]) -> None:
            if not isinstance(snapshot, dict):
                return
            self._connector.update_media(
                str(snapshot.get("title") or ""),
                str(snapshot.get("artist") or ""),
                float(snapshot.get("position") or 0.0),
                float(snapshot.get("duration") or 0.0),
                bool(snapshot.get("playing", False)),
            )

        def send_voice_trigger(self) -> bool:
            return self._connector.send_voice_trigger()

        def send_2fa_decision(self, challenge_id: str, decision: str) -> bool:
            return self._connector.send_2fa_decision(challenge_id, decision)

        def send_passkey_submit(self, passkey: str) -> bool:
            return self._connector.send_passkey_submit(passkey)

        def send_passkey_cancel(self) -> bool:
            return self._connector.send_passkey_cancel()

        def send_notification_event(self, app: str, title: str, body: str) -> bool:
            return self._connector.send_notification_event(app, title, body)

        def send_weather_update(self, temp: str, city: str, desc: str) -> bool:
            return self._connector.send_weather_update(temp, city, desc)

        def run(self) -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                loop.run_until_complete(self._connector.run_forever())
            finally:
                pending = asyncio.all_tasks(loop)
                for task in pending:
                    task.cancel()
                if pending:
                    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
                loop.close()

        def stop(self) -> None:
            self._connector.request_stop()
            self.wait(2500)

else:

    class BrainClient:  # type: ignore[no-redef]
        """Stub raised on instantiation if PyQt6 is unavailable in headless environments."""

        def __init__(self, *_: Any, **__: Any) -> None:
            raise RuntimeError(
                "PyQt6 is required to instantiate BrainClient(QThread). "
                "Use AsyncBrainConnector in non-Qt environments."
            )
