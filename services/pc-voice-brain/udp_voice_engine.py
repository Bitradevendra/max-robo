"""Zero-irritation LAN UDP Voice Engine + forgiving wake-word & barge-in interrupt.

Receives continuous 16kHz PCM16 frames from ESP32-S3 over UDP port 8445 ('LBUD'),
maintains a pre-roll ring buffer so leading syllables are never clipped, runs
Silero VAD + faster-whisper offline, supports instant barge-in interrupt via
UDP port 8446 ('LBST'), and streams offline Kokoro TTS ('LBDL') back to ESP32.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import re
import socket
import struct
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

import numpy as np

logger = logging.getLogger(__name__)

UDP_DISCOVERY_PORT = 8444
UDP_AUDIO_UPLINK_PORT = 8445
UDP_AUDIO_CTRL_PORT = 8446
SAMPLE_RATE_HZ = 16000
FRAME_SAMPLES = 320
VAD_WINDOW_SAMPLES = 512

FLAG_SPEAKER_PLAYING = 0x1000
FLAG_LOCAL_VAD = 0x2000
SAMPLE_COUNT_MASK = 0x0FFF

# Forgiving wake-word variants (covers accents, fast speech, and common Whisper phonetics)
# Strictly locked to "Hey Lobo" and common Whisper phonetic spellings of "Hey Lobo"
WAKE_VARIANTS: tuple[str, ...] = (
    "hey lobo",
    "hey low bow",
    "hey lovo",
    "hey logo",
    "hey lo bo",
    "hey love oh",
    "hay lobo",
    "a lobo",
    "hey robo",
)

STOP_COMMANDS: frozenset[str] = frozenset(
    {
        "stop",
        "stop speaking",
        "stop talking",
        "shut up",
        "quiet",
        "be quiet",
        "cancel",
        "never mind",
        "nevermind",
        "pause",
        "hush",
    }
)

_HALLUCINATIONS: frozenset[str] = frozenset(
    {
        "",
        "you",
        "thank you",
        "thanks",
        "thank you for watching",
        "thanks for watching",
        "subtitles by",
        "bye",
        "okay",
        "hmm",
        "uh",
        "um",
        "ah",
        "oh",
        "the",
    }
)


@dataclass(slots=True)
class WakeMatchResult:
    matched: bool
    is_stop_command: bool
    command_text: str
    wake_only: bool
    raw_clean: str


def _normalize_text(text: str) -> str:
    raw = (text or "").lower()
    raw = re.sub(
        r"\b(?:hey|hay|a)\s*,?\s*(?:low\s*bow|lovo|logo|lo\s+bo|love\s+oh|lobo|robo)\b",
        "hey lobo",
        raw,
    )
    cleaned = re.sub(r"[^\w\s']", " ", raw)
    return re.sub(r"\s+", " ", cleaned).strip()


def is_hallucinated_noise(text: str) -> bool:
    norm = _normalize_text(text)
    if norm in _HALLUCINATIONS:
        return True
    if len(norm) <= 1:
        return True
    return False


def match_wake_and_extract_command(
    transcript: str,
    *,
    conversation_active: bool = False,
) -> WakeMatchResult:
    """Match forgiving wake words in any sentence position or allow follow-ups seamlessly."""
    norm = _normalize_text(transcript)
    if not norm or is_hallucinated_noise(norm):
        return WakeMatchResult(False, False, "", False, norm)

    if norm in STOP_COMMANDS:
        return WakeMatchResult(True, True, norm, False, norm)

    # Check longest wake aliases first so "hey lobo open chrome" strips "hey lobo", leaving "open chrome"
    for wake in sorted(WAKE_VARIANTS, key=len, reverse=True):
        # 1. Prefix match: "hey lobo what's the weather"
        if norm == wake:
            return WakeMatchResult(True, False, "", True, norm)
        prefix = wake + " "
        if norm.startswith(prefix):
            rest = norm[len(prefix) :].strip()
            if rest in STOP_COMMANDS:
                return WakeMatchResult(True, True, rest, False, norm)
            return WakeMatchResult(True, False, rest, len(rest) == 0, norm)

        # 2. Match wake word anywhere in utterance & extract everything following it
        m = re.search(rf"\b{re.escape(wake)}\b", norm)
        if m:
            before = norm[: m.start()].strip()
            after = norm[m.end() :].strip()
            combined = re.sub(r"\s+", " ", f"{before} {after}".strip())
            if after:
                candidate = after
            else:
                candidate = combined
            if candidate in STOP_COMMANDS:
                return WakeMatchResult(True, True, candidate, False, norm)
            return WakeMatchResult(
                True,
                False,
                candidate,
                len(candidate) == 0,
                norm,
            )

    if conversation_active:
        return WakeMatchResult(True, False, norm, False, norm)

    return WakeMatchResult(False, False, "", False, norm)


def parse_lbud_packet(data: bytes) -> Optional[tuple[int, int, bool, bool, np.ndarray]]:
    """Decode ESP32 'LBUD' UDP uplink frame -> (seq, sample_rate, spk_playing, local_vad, float32_pcm)."""
    if len(data) < 12 or data[:4] != b"LBUD":
        return None
    seq, sample_rate, flags_and_count = struct.unpack_from("<IHH", data, 4)
    sample_count = flags_and_count & SAMPLE_COUNT_MASK
    expected_bytes = 12 + sample_count * 2
    if sample_count == 0 or len(data) < expected_bytes:
        return None
    spk_playing = bool(flags_and_count & FLAG_SPEAKER_PLAYING)
    local_vad = bool(flags_and_count & FLAG_LOCAL_VAD)
    pcm_i16 = np.frombuffer(data, dtype="<i2", count=sample_count, offset=12)
    pcm_f32 = pcm_i16.astype(np.float32) / 32768.0
    return seq, sample_rate, spk_playing, local_vad, pcm_f32


def build_lbst_packet(enter_listening: bool = True) -> bytes:
    """Build instant barge-in interrupt packet ('LBST')."""
    return b"LBST" + (b"\x01" if enter_listening else b"\x00")


def build_lbcm_packet(enabled: bool = True, silence_gap_ms: int = 2000) -> bytes:
    """Build dynamic command-listening packet ('LBCM' + enabled + uint16 LE silence_gap_ms)."""
    clamped_gap = max(500, min(10000, int(silence_gap_ms)))
    return b"LBCM" + struct.pack("<BH", 1 if enabled else 0, clamped_gap)


def build_lbpi_packet(uplink_port: int = UDP_AUDIO_UPLINK_PORT, *, lock_host: bool = False) -> bytes:
    """Build peer keepalive ping packet ('LBPI' + uint16 LE uplink port + priority byte)."""
    return b"LBPI" + struct.pack("<HB", uplink_port, 1 if lock_host else 0)


def build_lbdl_packet(
    pcm16_samples: bytes,
    *,
    viseme: int = 0,
    emotion_id: int = 5,
    seq: int = 0,
) -> bytes:
    """Build fast UDP downlink audio packet ('LBDL') for ESP32 speaker."""
    sample_count = len(pcm16_samples) // 2
    hdr = struct.pack(
        "<4sBBHH",
        b"LBDL",
        max(0, min(255, int(viseme))),
        max(0, min(255, int(emotion_id))),
        sample_count,
        seq & 0xFFFF,
    )
    return hdr + pcm16_samples


def get_ipv4_broadcast_targets() -> list[str]:
    """Return ordered deduplicated LAN directed-broadcast IPv4 addresses plus 255.255.255.255."""
    targets: list[str] = []
    seen: set[str] = set()

    def _add(addr: str) -> None:
        if addr and addr not in seen:
            seen.add(addr)
            targets.append(addr)

    try:
        import psutil  # type: ignore

        for _, addrs in psutil.net_if_addrs().items():
            for entry in addrs:
                if getattr(entry, "family", None) != socket.AF_INET:
                    continue
                ip_str = str(getattr(entry, "address", "") or "")
                mask_str = str(getattr(entry, "netmask", "") or "")
                if not ip_str or ip_str.startswith("127.") or ip_str.startswith("169.254."):
                    continue
                try:
                    iface = ipaddress.IPv4Interface(f"{ip_str}/{mask_str or '255.255.255.0'}")
                    bcast = str(iface.network.broadcast_address)
                    if bcast != ip_str:
                        _add(bcast)
                except Exception:
                    continue
    except Exception:
        pass

    if not targets:
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ip_str = str(info[4][0])
                if ip_str.startswith("127.") or ip_str.startswith("169.254."):
                    continue
                try:
                    net = ipaddress.IPv4Network(f"{ip_str}/24", strict=False)
                    _add(str(net.broadcast_address))
                except Exception:
                    continue
        except Exception:
            pass

    _add("255.255.255.255")
    return targets


def discover_esp32_on_lan(timeout_sec: float = 1.2) -> Optional[dict[str, Any]]:
    """Broadcast LOBO_DISCOVER on UDP 8444 across all active IPv4 subnets and return first reply."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.settimeout(timeout_sec)
        for target in get_ipv4_broadcast_targets():
            try:
                sock.sendto(b"LOBO_DISCOVER", (target, UDP_DISCOVERY_PORT))
            except OSError:
                continue
        raw, addr = sock.recvfrom(1024)
        info = json.loads(raw.decode("utf-8", errors="replace"))
        if isinstance(info, dict):
            info.setdefault("ip", addr[0])
            return info
    except Exception:
        return None
    finally:
        sock.close()
    return None


class _BaseVoiceEngine:
    """Shared wake-word matching, command window state, and STT finalization."""

    def __init__(
        self,
        *,
        stt: Any,
        on_wake_only: Callable[[], Awaitable[None]],
        on_command: Callable[[str], Awaitable[None]],
        on_barge_in: Callable[[], Awaitable[None]],
        loop: asyncio.AbstractEventLoop,
        vad_threshold: float = 0.30,
        barge_in_vad_threshold: float = 0.62,
        silence_hangover_sec: float = 0.45,
        command_silence_gap_sec: float = 2.0,
        follow_up_window_sec: float = 15.0,
    ) -> None:
        self.stt = stt
        self.on_wake_only = on_wake_only
        self.on_command = on_command
        self.on_barge_in = on_barge_in
        self.loop = loop
        self.vad_threshold = vad_threshold
        self.barge_in_vad_threshold = barge_in_vad_threshold
        self.silence_hangover_sec = silence_hangover_sec
        self.command_silence_gap_sec = max(0.5, min(10.0, float(command_silence_gap_sec)))
        self.follow_up_window_sec = follow_up_window_sec

        self.command_listening: bool = False
        self.command_static_mode: bool = False
        self.command_wait_until: float = 0.0
        self._reset_vad_flag: bool = False
        self.last_interaction_ts: float = 0.0
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._cancel_speak_event = threading.Event()

    def _enter_command_state(
        self,
        *,
        silence_gap_sec: float = 2.0,
        initial_wait_sec: float = 12.0,
        static_window_sec: Optional[float] = None,
    ) -> int:
        if static_window_sec is not None:
            window_sec = max(5.0, min(8.0, float(static_window_sec)))
            self.command_static_mode = True
            self.command_listening = True
            self.command_wait_until = time.monotonic() + window_sec
            self._reset_vad_flag = True
            self.mark_conversation_active()
            return int(round(window_sec * 1000))

        self.command_static_mode = False
        self.command_silence_gap_sec = max(0.5, min(10.0, float(silence_gap_sec)))
        self.command_listening = True
        self.command_wait_until = time.monotonic() + max(2.0, float(initial_wait_sec))
        self._reset_vad_flag = True
        self.mark_conversation_active()
        return int(round(self.command_silence_gap_sec * 1000))

    def enter_command_mode(
        self,
        silence_gap_sec: float = 2.0,
        initial_wait_sec: float = 12.0,
        static_window_sec: Optional[float] = None,
    ) -> None:
        self._enter_command_state(
            silence_gap_sec=silence_gap_sec,
            initial_wait_sec=initial_wait_sec,
            static_window_sec=static_window_sec,
        )

    def exit_command_mode(self) -> None:
        self.command_listening = False
        self.command_static_mode = False
        self.command_wait_until = 0.0

    def clear_cancel(self) -> None:
        self._cancel_speak_event.clear()

    def is_cancelled(self) -> bool:
        return self._cancel_speak_event.is_set()

    def mark_conversation_active(self) -> None:
        self.last_interaction_ts = time.monotonic()

    @property
    def conversation_active(self) -> bool:
        return (time.monotonic() - self.last_interaction_ts) <= self.follow_up_window_sec

    def _on_stop_detected(self) -> None:
        asyncio.run_coroutine_threadsafe(self.on_barge_in(), self.loop)

    def _finalize_utterance(self, chunks: list[np.ndarray]) -> None:
        if not chunks:
            return
        audio = np.concatenate(chunks)
        if len(audio) < int(SAMPLE_RATE_HZ * 0.25):
            return

        # Peak-normalize quiet/off-axis clips before Whisper while leaving normal clips balanced
        peak = float(np.max(np.abs(audio)))
        if 0.005 < peak < 0.35:
            audio = np.clip(audio * min(8.0, 0.55 / peak), -0.98, 0.98)

        text = self.stt.transcribe_audio(audio)
        if not text:
            return

        match = match_wake_and_extract_command(text, conversation_active=self.conversation_active)
        logger.info(
            "Whisper heard=%r matched=%s stop=%s wake_only=%s cmd=%r conv=%s",
            text,
            match.matched,
            match.is_stop_command,
            match.wake_only,
            match.command_text,
            self.conversation_active,
        )
        if not match.matched:
            return

        if match.is_stop_command:
            self._on_stop_detected()
            return

        self.mark_conversation_active()
        if match.wake_only:
            asyncio.run_coroutine_threadsafe(self.on_wake_only(), self.loop)
        elif match.command_text:
            asyncio.run_coroutine_threadsafe(self.on_command(match.command_text), self.loop)


class UdpVoiceEngine(_BaseVoiceEngine):
    """Continuous Silero-VAD + faster-whisper engine fed by ESP32 UDP audio stream."""

    def __init__(
        self,
        *,
        stt: Any,
        on_wake_only: Callable[[], Awaitable[None]],
        on_command: Callable[[str], Awaitable[None]],
        on_barge_in: Callable[[], Awaitable[None]],
        loop: asyncio.AbstractEventLoop,
        listen_port: int = UDP_AUDIO_UPLINK_PORT,
        ctrl_port: int = UDP_AUDIO_CTRL_PORT,
        vad_threshold: float = 0.30,
        barge_in_vad_threshold: float = 0.62,
        silence_hangover_sec: float = 0.45,
        command_silence_gap_sec: float = 2.0,
        follow_up_window_sec: float = 15.0,
        lock_host: bool = False,
    ) -> None:
        super().__init__(
            stt=stt,
            on_wake_only=on_wake_only,
            on_command=on_command,
            on_barge_in=on_barge_in,
            loop=loop,
            vad_threshold=vad_threshold,
            barge_in_vad_threshold=barge_in_vad_threshold,
            silence_hangover_sec=silence_hangover_sec,
            command_silence_gap_sec=command_silence_gap_sec,
            follow_up_window_sec=follow_up_window_sec,
        )
        self.listen_port = listen_port
        self.ctrl_port = ctrl_port
        self.lock_host = lock_host

        self.esp32_ip: Optional[str] = None
        self.is_speaking_to_esp: bool = False
        self.packets_received: int = 0
        self._ctrl_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    def _on_stop_detected(self) -> None:
        self.send_interrupt(enter_listening=False)
        super()._on_stop_detected()

    def discover_and_pin(self) -> Optional[str]:
        info = discover_esp32_on_lan(timeout_sec=0.8)
        if info and info.get("ip"):
            self.esp32_ip = str(info["ip"])
            self.send_peer_ping()
            logger.info("Discovered ESP32-S3 via UDP LAN at %s", self.esp32_ip)
            return self.esp32_ip
        return None

    def send_peer_ping(self) -> None:
        if not self.esp32_ip:
            return
        try:
            self._ctrl_sock.sendto(
                build_lbpi_packet(self.listen_port, lock_host=self.lock_host),
                (self.esp32_ip, self.ctrl_port),
            )
        except Exception:
            pass

    def send_interrupt(self, enter_listening: bool = True) -> None:
        self._cancel_speak_event.set()
        if self.esp32_ip:
            try:
                self._ctrl_sock.sendto(build_lbst_packet(enter_listening), (self.esp32_ip, self.ctrl_port))
            except Exception:
                pass

    def enter_command_mode(
        self,
        silence_gap_sec: float = 2.0,
        initial_wait_sec: float = 12.0,
        static_window_sec: Optional[float] = None,
    ) -> None:
        """Enter command listening mode and forward LBCM packet to ESP32."""
        gap_ms = self._enter_command_state(
            silence_gap_sec=silence_gap_sec,
            initial_wait_sec=initial_wait_sec,
            static_window_sec=static_window_sec,
        )
        if self.esp32_ip:
            try:
                self._ctrl_sock.sendto(build_lbcm_packet(True, gap_ms), (self.esp32_ip, self.ctrl_port))
            except Exception:
                pass

    async def stream_pcm16_to_esp32(
        self,
        pcm16_bytes: bytes,
        *,
        emotion_id: int = 5,
    ) -> bool:
        """Stream 16kHz PCM16 audio to ESP32 over UDP 8446 in 20ms chunks with barge-in abort."""
        if not self.esp32_ip or not pcm16_bytes:
            return False

        self.clear_cancel()
        self.is_speaking_to_esp = True
        chunk_bytes = FRAME_SAMPLES * 2
        seq = 0
        t_start = time.monotonic()
        interrupted = False

        try:
            # Pre-buffer 3 packets (~60ms) into ESP32 jitter buffer, then pace at 20ms real-time
            for offset in range(0, len(pcm16_bytes), chunk_bytes):
                if self._cancel_speak_event.is_set() or self._stop_event.is_set():
                    interrupted = True
                    break

                chunk = pcm16_bytes[offset : offset + chunk_bytes]
                if not chunk:
                    break
                arr = np.frombuffer(chunk, dtype="<i2").astype(np.float32)
                rms = float(np.sqrt(np.mean(arr * arr))) if len(arr) else 0.0
                viseme = max(0, min(255, int((rms / 9000.0) * 255.0)))

                pkt = build_lbdl_packet(chunk, viseme=viseme, emotion_id=emotion_id, seq=seq)
                self._ctrl_sock.sendto(pkt, (self.esp32_ip, self.ctrl_port))
                seq += 1

                if seq > 3:
                    target_time = t_start + (seq - 3) * 0.0195
                    delay = target_time - time.monotonic()
                    if delay > 0:
                        await asyncio.sleep(delay)
        finally:
            self.is_speaking_to_esp = False
            if not interrupted:
                self.mark_conversation_active()
        return not interrupted

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="lobo-udp-voice", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=2.0)

    def _run_loop(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("0.0.0.0", self.listen_port))
        sock.settimeout(0.25)

        logger.info("UDP Voice Engine listening for ESP32 LBUD stream on 0.0.0.0:%d", self.listen_port)

        # Keep 480ms pre-roll (15 frames * 32ms) so beginning of "Hey Lobo" is never chopped off
        vad_buf = np.zeros((0,), dtype=np.float32)
        pre_roll: deque[np.ndarray] = deque(maxlen=15)
        utterance: list[np.ndarray] = []
        speaking = False
        last_speech_ts = 0.0
        speech_start_ts = 0.0
        barge_in_hits = 0
        last_ping_ts = 0.0
        was_speaker_active = False
        post_tts_guard_until = 0.0

        while not self._stop_event.is_set():
            now = time.monotonic()
            if self._reset_vad_flag:
                self._reset_vad_flag = False
                utterance.clear()
                pre_roll.clear()
                speaking = False
                post_tts_guard_until = max(post_tts_guard_until, now + 0.18)
            if self.command_listening and self.command_static_mode and now >= self.command_wait_until:
                self.command_listening = False
                self.command_static_mode = False
                if utterance:
                    self._finalize_utterance(utterance)
                    utterance.clear()
                speaking = False
            elif not speaking and self.command_listening and now > self.command_wait_until:
                self.command_listening = False
            if self.esp32_ip and (now - last_ping_ts) >= 4.0:
                self.send_peer_ping()
                last_ping_ts = now

            try:
                raw, addr = sock.recvfrom(2048)
            except socket.timeout:
                t_now = time.monotonic()
                if self.command_listening and self.command_static_mode:
                    if t_now >= self.command_wait_until:
                        self.command_listening = False
                        self.command_static_mode = False
                        if utterance:
                            self._finalize_utterance(utterance)
                            utterance.clear()
                        speaking = False
                    continue
                active_cmd = self.command_listening and (speaking or t_now <= self.command_wait_until)
                hangover = self.command_silence_gap_sec if active_cmd else self.silence_hangover_sec
                if speaking and (t_now - last_speech_ts) >= hangover:
                    self._finalize_utterance(utterance)
                    speaking = False
                    utterance.clear()
                    if active_cmd:
                        self.command_listening = False
                continue
            except Exception as exc:
                logger.warning("UDP recv error: %s", exc)
                continue

            parsed = parse_lbud_packet(raw)
            if parsed is None:
                continue

            if self.esp32_ip != addr[0]:
                self.esp32_ip = addr[0]
                self.send_peer_ping()
                logger.info("Pinned ESP32-S3 UDP peer at %s", self.esp32_ip)

            self.packets_received += 1
            _, _, spk_playing_flag, _, pcm_f32 = parsed
            vad_buf = np.concatenate((vad_buf, pcm_f32))

            while len(vad_buf) >= VAD_WINDOW_SAMPLES:
                win = vad_buf[:VAD_WINDOW_SAMPLES]
                vad_buf = vad_buf[VAD_WINDOW_SAMPLES:]
                now = time.monotonic()

                prob = self.stt.speech_probability(win)
                rms = float(np.sqrt(np.mean(win * win))) if len(win) else 0.0
                # Once barge-in triggers (`speaking == True`), keep recording uninterrupted
                # even while 1-3 in-flight Wi-Fi frames still carry FLAG_SPEAKER_PLAYING.
                speaker_active = (self.is_speaking_to_esp or spk_playing_flag) and not speaking

                if speaker_active:
                    was_speaker_active = True
                    # Dual guard against speaker echo: high Silero speech prob AND sustained multi-window energy
                    if prob >= self.barge_in_vad_threshold and rms >= 0.045:
                        barge_in_hits += 1
                        if barge_in_hits >= 5 and not speaking:
                            logger.info("Barge-in speech detected (prob=%.2f, rms=%.3f) -> interrupting ESP32!", prob, rms)
                            self.send_interrupt(enter_listening=True)
                            asyncio.run_coroutine_threadsafe(self.on_barge_in(), self.loop)
                            speaking = True
                            speech_start_ts = now
                            last_speech_ts = now
                            # Preserve the ~128ms onset windows that crossed the barge-in threshold
                            utterance = list(pre_roll)[-4:] + [win]
                            pre_roll.clear()
                            barge_in_hits = 0
                            was_speaker_active = False
                            post_tts_guard_until = 0.0
                            continue
                    else:
                        barge_in_hits = max(0, barge_in_hits - 1)
                    pre_roll.append(win)
                    continue

                if was_speaker_active:
                    was_speaker_active = False
                    pre_roll.clear()
                    if not speaking:
                        post_tts_guard_until = now + 0.35

                if not speaking and now < post_tts_guard_until:
                    continue

                if self.command_listening and self.command_static_mode:
                    utterance.append(win)
                    if len(utterance) * VAD_WINDOW_SAMPLES >= SAMPLE_RATE_HZ * 8 or now >= self.command_wait_until:
                        self.command_listening = False
                        self.command_static_mode = False
                        self._finalize_utterance(utterance)
                        utterance.clear()
                        speaking = False
                    continue

                barge_in_hits = 0
                active_cmd = self.command_listening and (speaking or now <= self.command_wait_until)
                hangover = self.command_silence_gap_sec if active_cmd else self.silence_hangover_sec
                max_dur = 45.0 if active_cmd else 8.0
                if prob >= self.vad_threshold:
                    if not speaking:
                        speaking = True
                        speech_start_ts = now
                        last_speech_ts = now
                        utterance = list(pre_roll)
                    last_speech_ts = now
                    if active_cmd:
                        self.command_wait_until = now + hangover + 5.0
                    utterance.append(win)
                    if (now - speech_start_ts) >= max_dur:
                        self._finalize_utterance(utterance)
                        speaking = False
                        utterance.clear()
                        if active_cmd:
                            self.command_listening = False
                elif speaking:
                    utterance.append(win)
                    if (now - last_speech_ts) >= hangover:
                        self._finalize_utterance(utterance)
                        speaking = False
                        utterance.clear()
                        if active_cmd:
                            self.command_listening = False
                else:
                    pre_roll.append(win)

        sock.close()


class DesktopMicVoiceEngine(_BaseVoiceEngine):
    """Continuous local PC microphone Silero-VAD + faster-whisper wake & command capture."""

    def __init__(
        self,
        *,
        stt: Any,
        on_wake_only: Callable[[], Awaitable[None]],
        on_command: Callable[[str], Awaitable[None]],
        on_barge_in: Callable[[], Awaitable[None]],
        loop: asyncio.AbstractEventLoop,
        device: Optional[int | str] = None,
        is_speaking_fn: Optional[Callable[[], bool]] = None,
        on_command_timeout: Optional[Callable[[], Awaitable[None]]] = None,
        vad_threshold: float = 0.30,
        barge_in_vad_threshold: float = 0.72,
        silence_hangover_sec: float = 0.45,
        command_silence_gap_sec: float = 2.0,
        follow_up_window_sec: float = 15.0,
    ) -> None:
        super().__init__(
            stt=stt,
            on_wake_only=on_wake_only,
            on_command=on_command,
            on_barge_in=on_barge_in,
            loop=loop,
            vad_threshold=vad_threshold,
            barge_in_vad_threshold=barge_in_vad_threshold,
            silence_hangover_sec=silence_hangover_sec,
            command_silence_gap_sec=command_silence_gap_sec,
            follow_up_window_sec=follow_up_window_sec,
        )
        self.device = device
        self.is_speaking_fn = is_speaking_fn or (lambda: False)
        self.on_command_timeout = on_command_timeout
        self._pre_roll: deque[np.ndarray] = deque(maxlen=8)
        self._utterance: list[np.ndarray] = []
        self._speaking: bool = False
        self._speech_start_ts: float = 0.0
        self._last_speech_ts: float = 0.0
        self._barge_in_hits: int = 0
        self._spoke_in_static_cmd: bool = False
        self._static_last_speech_ts: float = 0.0
        self._static_voiced_windows: int = 0
        self._stream: Any = None

    def process_audio_window(
        self,
        win: np.ndarray,
        *,
        now: Optional[float] = None,
        speaker_playing: Optional[bool] = None,
    ) -> None:
        """Process one 512-sample float32 mono frame through VAD + wake/command capture."""
        ts = time.monotonic() if now is None else float(now)
        if self._reset_vad_flag:
            self._utterance.clear()
            self._pre_roll.clear()
            self._speaking = False
            self._barge_in_hits = 0
            self._spoke_in_static_cmd = False
            self._static_voiced_windows = 0
            self._static_last_speech_ts = ts
            self._reset_vad_flag = False

        playing_now = bool(self.is_speaking_fn()) if speaker_playing is None else bool(speaker_playing)
        prob = float(self.stt.speech_probability(win))

        if playing_now and not self.command_listening:
            if prob >= self.barge_in_vad_threshold:
                self._barge_in_hits += 1
                if self._barge_in_hits >= 3 and not self.is_cancelled():
                    logger.info("Desktop mic barge-in detected (prob=%.2f)", prob)
                    self._barge_in_hits = 0
                    self._speaking = True
                    self._speech_start_ts = ts
                    self._last_speech_ts = ts
                    self._utterance = [win]
                    asyncio.run_coroutine_threadsafe(self.on_barge_in(), self.loop)
            else:
                self._barge_in_hits = 0
            self._pre_roll.append(win)
            return

        if self.command_listening and self.command_static_mode:
            if not self._utterance and self._pre_roll:
                self._utterance = list(self._pre_roll)
                self._pre_roll.clear()
            self._utterance.append(win)
            if prob >= self.vad_threshold:
                self._spoke_in_static_cmd = True
                self._static_voiced_windows += 1
                self._static_last_speech_ts = ts

            early_eos = (
                self._spoke_in_static_cmd
                and self._static_voiced_windows >= 6
                and (ts - self._static_last_speech_ts) >= 1.35
            )
            if ts >= self.command_wait_until or early_eos:
                self.command_listening = False
                self.command_static_mode = False
                voiced = self._spoke_in_static_cmd and self._static_voiced_windows >= 4
                captured = list(self._utterance)
                self._utterance.clear()
                self._speaking = False
                self._spoke_in_static_cmd = False
                self._static_voiced_windows = 0
                if voiced:
                    self._finalize_utterance(captured)
                elif self.on_command_timeout is not None:
                    asyncio.run_coroutine_threadsafe(self.on_command_timeout(), self.loop)
            return

        self._barge_in_hits = 0
        active_cmd = self.command_listening and (self._speaking or ts <= self.command_wait_until)
        hangover = self.command_silence_gap_sec if active_cmd else self.silence_hangover_sec
        max_dur = 45.0 if active_cmd else 8.0
        if prob >= self.vad_threshold:
            if not self._speaking:
                self._speaking = True
                self._speech_start_ts = ts
                self._last_speech_ts = ts
                self._utterance = list(self._pre_roll)
            self._last_speech_ts = ts
            if active_cmd:
                self.command_wait_until = ts + hangover + 5.0
            self._utterance.append(win)
            if (ts - self._speech_start_ts) >= max_dur:
                self._finalize_utterance(self._utterance)
                self._speaking = False
                self._utterance.clear()
                if active_cmd:
                    self.command_listening = False
        elif self._speaking:
            self._utterance.append(win)
            if (ts - self._last_speech_ts) >= hangover:
                self._finalize_utterance(self._utterance)
                self._speaking = False
                self._utterance.clear()
                if active_cmd:
                    self.command_listening = False
        else:
            self._pre_roll.append(win)

    def start(self) -> bool:
        """Open local PC microphone stream synchronously; return False cleanly if unavailable."""
        if self._thread and self._thread.is_alive():
            return True
        try:
            import sounddevice as sd  # type: ignore

            stream = sd.InputStream(
                samplerate=SAMPLE_RATE_HZ,
                channels=1,
                dtype="float32",
                blocksize=VAD_WINDOW_SAMPLES,
                device=self.device,
            )
            stream.start()
            self._stream = stream
        except Exception as exc:
            logger.warning("Desktop mic unavailable: %s", exc)
            self._stream = None
            return False

        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="lobo-desktop-mic", daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.5)
        self._thread = None
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            except Exception:
                pass
            self._stream = None

    def _run_loop(self) -> None:
        stream = self._stream
        if stream is None:
            return
        try:
            while not self._stop_event.is_set():
                try:
                    data, _ = stream.read(VAD_WINDOW_SAMPLES)
                except Exception as exc:
                    if not self._stop_event.is_set():
                        logger.debug("Desktop mic read ended: %s", exc)
                    break
                win = np.asarray(data, dtype=np.float32).reshape(-1)
                if len(win) < VAD_WINDOW_SAMPLES:
                    padded = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
                    padded[: len(win)] = win
                    win = padded
                elif len(win) > VAD_WINDOW_SAMPLES:
                    win = win[:VAD_WINDOW_SAMPLES]
                self.process_audio_window(win)
        finally:
            try:
                stream.stop()
                stream.close()
            except Exception:
                pass
            if self._stream is stream:
                self._stream = None
