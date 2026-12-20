"""Zero-irritation LAN UDP Voice Engine + forgiving wake-word & barge-in interrupt.

Receives continuous 16kHz PCM16 frames from ESP32-S3 over UDP port 8445 ('LBUD'),
maintains a pre-roll ring buffer so leading syllables are never clipped, runs
Silero VAD + faster-whisper offline, supports instant barge-in interrupt via
UDP port 8446 ('LBST'), and streams offline Kokoro TTS ('LBDL') back to ESP32.
"""

from __future__ import annotations

import asyncio
import inspect
import ipaddress
import json
import logging
import os
import queue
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
# Strictly locked to "Hey Max" and common Whisper phonetic spellings of "Hey Max"
WAKE_VARIANTS: tuple[str, ...] = (
    "hey max",
    "hey maks",
    "hey macs",
    "hey macks",
    "hey mack",
    "hey mac",
    "hey marx",
    "hey mags",
    "hey mag",
    "hey magx",
    "hey mex",
    "hey meks",
    "hey mecs",
    "hey mecks",
    "hey mux",
    "hey mucks",
    "hey maxx",
    "hey maxs",
    "hey makx",
    "hey bex",
    "hey becks",
    "hey bax",
    "hey baks",
    "hey backs",
    "hey match",
    "hey mats",
    "hey masks",
    "hey marks",
    "hey maps",
    "hey mass",
    "hey math",
    "hay max",
    "hei max",
    "he max",
    "ey max",
    "hi max",
    "heymax",
    "haymax",
    "haimax",
    "a max",
    "హే మాక్స్",
    "హే మ్యాక్స్",
    "హేయ్ మాక్స్",
    "హే మార్క్స్",
    "హేమక్స్",
    "హై మాక్స్",
    "హై మార్క్స్",
    "ఈ మాక్స్",
    "ఈ మార్క్స్",
    "ఏ మాక్స్",
    "हे మాక్స్",
    "हे मैक्स",
    "हय मैक्स",
    "हे मॅक्स",
    "हे माक्स",
)

# Standalone-only fuzzy patterns observed in real laptop/USB mic Whisper base.en logs
# (kept anchored to avoid false triggers on normal mid-sentence phrases like "hey, back up").
_STANDALONE_FUZZY_WAKE_RE = re.compile(
    r"^(?:(?:oh|uh|um|ah)\s+)?(?:(?:here|hair)\s+(?:it\s+)?(?:max|maxx|backs|baks|bax|bex|macs|macks)|(?:hey|hay|hei|he)\s+back(?:s)?)$",
    re.IGNORECASE,
)
_LONE_GREETING_WAKE_PREFIXES: frozenset[str] = frozenset({"hey", "hay", "hei", "he"})
_WAKE_TAIL_TOKENS: frozenset[str] = frozenset(
    {
        "max",
        "maxx",
        "maxs",
        "makx",
        "maks",
        "macs",
        "macks",
        "mac",
        "mack",
        "marx",
        "mags",
        "mag",
        "magx",
        "mex",
        "meks",
        "mecs",
        "mecks",
        "bex",
        "becks",
        "bax",
        "baks",
        "backs",
        "match",
        "mats",
        "masks",
        "marks",
    }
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
        "ఆపు",
        "ఆగండి",
        "ఆపేయి",
        "ఆపివేయి",
    }
)

_HALLUCINATIONS: frozenset[str] = frozenset(
    {
        "",
        "you",
        "thank you",
        "thanks",
        "so thank you",
        "thank you for watching",
        "thanks for watching",
        "subtitles by",
        "bye",
        "goodbye",
        "good bye",
        "good bye for you",
        "see you then",
        "i love you",
        "okay",
        "ok",
        "hmm",
        "uh",
        "um",
        "ah",
        "oh",
        "the",
        "there",
        "here",
        "yeah",
        "yep",
        "well",
        "right",
        "sure",
        "and now",
        "im ready",
        "i'm ready",
    }
)

_HALLUCINATION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bsee you in the next video\b", re.IGNORECASE),
    re.compile(r"\bin the next video\b", re.IGNORECASE),
    re.compile(r"\b(?:don't\s+)?forget to subscribe\b", re.IGNORECASE),
    re.compile(r"\bsubscribe to (?:our|my|the) channel\b", re.IGNORECASE),
    re.compile(r"\bthanks?\s+for\s+watching\b", re.IGNORECASE),
    re.compile(r"\bthank\s+you\s+for\s+watching\b", re.IGNORECASE),
    re.compile(r"\btake a look at the next slide\b", re.IGNORECASE),
    re.compile(r"\b(?:subtitles|captions)\s+by\b", re.IGNORECASE),
    re.compile(r"\bgood\s*bye\s+for\s+you\b", re.IGNORECASE),
    re.compile(r"\bhello\s*,?\s*i'?m\s+(?:max|lobo)\b", re.IGNORECASE),
    re.compile(r"^(?:thank(?:s|\s+you)\s+(?:max|lobo)|my\s+pleasure(?:\s+to\s+be\s+here)?)$", re.IGNORECASE),
    re.compile(r"^(?:good\s*(?:morning|night|evening|afternoon)\s*)+$", re.IGNORECASE),
    re.compile(r"^(?:okay|ok|you|thank you|thanks|bye|um|uh|i'm max|im max)(?:\s+(?:okay|ok|you|thank you|thanks|bye|um|uh|i'm max|im max)){1,}$", re.IGNORECASE),
    re.compile(r"^([a-z]{1,2})\1{2,}$", re.IGNORECASE),
)

_CONV_SINGLE_WORD_FILLERS: frozenset[str] = frozenset(
    {
        "there",
        "here",
        "yeah",
        "yes",
        "no",
        "yep",
        "nope",
        "well",
        "right",
        "sure",
        "so",
        "and",
        "or",
        "but",
        "now",
        "just",
        "hey",
        "hi",
        "hello",
        "good",
        "nice",
        "fine",
        "great",
        "cool",
        "what",
        "who",
        "why",
    }
)


@dataclass(slots=True)
class WakeMatchResult:
    matched: bool
    is_stop_command: bool
    command_text: str
    wake_only: bool
    raw_clean: str
    matched_via_wake: bool = False


def _normalize_text(text: str) -> str:
    raw = (text or "").lower()
    raw = re.sub(
        r"\b(?:hey|hay|he|ei|ey|hei|hi)\s*,?\s*(?:max|maxx|maxs|makx|maks|macs|macks|mac|mack|marx|mags|mag|magx|mex|meks|mecs|mecks|mux|mucks|bex|becks|bax|baks|backs|match|mats|masks|marks|maps|mass|math)\b|\byeah\s*,?\s*(?:max|maxx|maxs|maks|macs|macks)\b|\b(?:heymax|haymax|haimax)\b|\ba\s+max\b",
        "hey max",
        raw,
    )
    cleaned = re.sub(r"[^\w\s'\u0900-\u097f\u0c00-\u0c7f]", " ", raw)
    return re.sub(r"\s+", " ", cleaned).strip()


def normalize_vad_window(
    win: np.ndarray,
    *,
    target_rms: float = 0.055,
    max_gain: float = 6.0,
) -> np.ndarray:
    """Boost quiet real AC mic windows smoothly for Silero VAD while keeping flat test signals intact."""
    arr = np.asarray(win, dtype=np.float32).reshape(-1)
    if len(arr) == 0:
        return arr
    ac_rms = float(np.std(arr))
    if ac_rms <= 1e-4:
        return arr
    centered = arr - float(np.mean(arr))
    if ac_rms < target_rms:
        gain = min(max_gain, target_rms / max(ac_rms, 1e-5))
        return np.clip(centered * gain, -0.95, 0.95).astype(np.float32)
    return centered.astype(np.float32)


def is_hallucinated_noise(text: str) -> bool:
    norm = _normalize_text(text)
    if norm in _HALLUCINATIONS:
        return True
    if len(norm) <= 1:
        return True
    for pat in _HALLUCINATION_PATTERNS:
        if pat.search(norm):
            return True
    # Catch Whisper repetition loops (single word >=4 times or consecutive 2-4 word n-gram repeats)
    tokens = norm.split()
    if len(tokens) >= 4:
        run = 1
        for i in range(1, len(tokens)):
            if tokens[i] == tokens[i - 1]:
                run += 1
                if run >= 4:
                    return True
            else:
                run = 1
        starts_with_wake = any(norm == w or norm.startswith(w + " ") for w in WAKE_VARIANTS)
        if not starts_with_wake:
            total = len(tokens)
            for n in (2, 3, 4):
                if total < n * 2:
                    continue
                for i in range(0, total - n * 2 + 1):
                    gram = tokens[i : i + n]
                    reps = 1
                    j = i + n
                    while j + n <= total and tokens[j : j + n] == gram:
                        reps += 1
                        j += n
                    if reps >= 3 or (reps >= 2 and (reps * n) >= max(4, int(total * 0.65))):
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

    if _STANDALONE_FUZZY_WAKE_RE.match(norm):
        return WakeMatchResult(True, False, "", True, "hey max", matched_via_wake=True)

    # Check longest wake aliases first so "hey lobo open chrome" strips "hey lobo", leaving "open chrome"
    for wake in sorted(WAKE_VARIANTS, key=len, reverse=True):
        # 1. Prefix match: "hey lobo what's the weather"
        if norm == wake:
            return WakeMatchResult(True, False, "", True, norm, matched_via_wake=True)
        prefix = wake + " "
        if norm.startswith(prefix):
            rest = norm[len(prefix) :].strip()
            if rest in STOP_COMMANDS:
                return WakeMatchResult(True, True, rest, False, norm, matched_via_wake=True)
            return WakeMatchResult(True, False, rest, len(rest) == 0, norm, matched_via_wake=True)

        # 2. Match wake word anywhere in utterance & extract everything following it
        # Use whitespace boundaries so Telugu/Devanagari combining marks never break \b.
        m = re.search(rf"(?:^|\s){re.escape(wake)}(?=$|\s)", norm)
        if m:
            before = norm[: m.start()].strip()
            after = norm[m.end() :].strip()
            combined = re.sub(r"\s+", " ", f"{before} {after}".strip())
            if after:
                candidate = after
            else:
                candidate = combined
            if candidate in STOP_COMMANDS:
                return WakeMatchResult(True, True, candidate, False, norm, matched_via_wake=True)
            return WakeMatchResult(
                True,
                False,
                candidate,
                len(candidate) == 0,
                norm,
                matched_via_wake=True,
            )

    if conversation_active:
        words = norm.split()
        if len(words) == 1 and words[0] in _CONV_SINGLE_WORD_FILLERS:
            return WakeMatchResult(False, False, "", False, norm, matched_via_wake=False)
        return WakeMatchResult(True, False, norm, False, norm, matched_via_wake=False)

    return WakeMatchResult(False, False, "", False, norm, matched_via_wake=False)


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
        is_busy_fn: Optional[Callable[[], bool]] = None,
        on_command_timeout: Optional[Callable[[], Awaitable[None]]] = None,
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
        self.is_busy_fn = is_busy_fn or (lambda: False)
        self.on_command_timeout = on_command_timeout
        self.vad_threshold = vad_threshold
        self.barge_in_vad_threshold = barge_in_vad_threshold
        self.silence_hangover_sec = silence_hangover_sec
        self.command_silence_gap_sec = max(0.5, min(10.0, float(command_silence_gap_sec)))
        self.follow_up_window_sec = follow_up_window_sec

        self.command_listening: bool = False
        self.command_static_mode: bool = False
        self.command_wait_until: float = 0.0
        self._static_session_start_ts: float = 0.0
        self._reset_vad_flag: bool = False
        self._preserve_vad_on_reset: bool = False
        self.last_interaction_ts: float = 0.0
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._cancel_speak_event = threading.Event()
        self._pending_hey_ts: float = 0.0
        self._stt_supports_skip_vad: Optional[bool] = None

    def _transcribe_vad_gated(self, audio: np.ndarray) -> str:
        """Call STT directly without redundant Silero re-scan when supported."""
        if self._stt_supports_skip_vad is None:
            try:
                sig = inspect.signature(self.stt.transcribe_audio)
                self._stt_supports_skip_vad = "skip_vad" in sig.parameters or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                )
            except (TypeError, ValueError, AttributeError):
                self._stt_supports_skip_vad = False
        if self._stt_supports_skip_vad:
            return self.stt.transcribe_audio(audio, skip_vad=True)
        return self.stt.transcribe_audio(audio)

    def _enter_command_state(
        self,
        *,
        silence_gap_sec: float = 2.0,
        initial_wait_sec: float = 12.0,
        static_window_sec: Optional[float] = None,
        preserve_speech: bool = False,
    ) -> int:
        if static_window_sec is not None:
            window_sec = max(5.0, min(8.0, float(static_window_sec)))
            now_ts = time.monotonic()
            self.command_static_mode = True
            self.command_listening = True
            self._static_session_start_ts = now_ts
            self.command_wait_until = now_ts + window_sec
            self._preserve_vad_on_reset = bool(preserve_speech)
            self._reset_vad_flag = True
            self.mark_conversation_active()
            return int(round(window_sec * 1000))

        self.command_static_mode = False
        self.command_silence_gap_sec = max(0.5, min(10.0, float(silence_gap_sec)))
        self.command_listening = True
        self.command_wait_until = time.monotonic() + max(2.0, float(initial_wait_sec))
        self._preserve_vad_on_reset = bool(preserve_speech)
        self._reset_vad_flag = True
        self.mark_conversation_active()
        return int(round(self.command_silence_gap_sec * 1000))

    def enter_command_mode(
        self,
        silence_gap_sec: float = 2.0,
        initial_wait_sec: float = 12.0,
        static_window_sec: Optional[float] = None,
        preserve_speech: bool = False,
    ) -> None:
        self._enter_command_state(
            silence_gap_sec=silence_gap_sec,
            initial_wait_sec=initial_wait_sec,
            static_window_sec=static_window_sec,
            preserve_speech=preserve_speech,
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

    def _finalize_utterance(self, chunks: list[np.ndarray], *, force_command: bool = False) -> bool:
        """Transcribe utterance and dispatch callback; return True only if an action fired."""
        if not chunks:
            return False
        audio = np.concatenate(chunks)
        if len(audio) < int(SAMPLE_RATE_HZ * 0.25):
            return False

        # Center DC offset on real audio while preserving synthetic constant test vectors
        ac_std = float(np.std(audio))
        if ac_std > 1e-4:
            audio = audio - float(np.mean(audio))

        # Drop ultra-quiet ambient/fan clips before Whisper so room hum never hallucinates
        peak = float(np.max(np.abs(audio)))
        rms = float(np.sqrt(np.mean(audio * audio)))
        if peak < 0.005 and rms < 0.0015:
            return False

        # Smoothly normalize soft/quiet speech so Whisper base.en decodes whispers accurately
        # Gently normalize soft speech without amplifying quiet room/fan hum 24x into hallucinations
        if 0.008 <= peak < 0.45 and rms >= 0.0022:
            audio = np.clip(audio * min(6.0, 0.50 / max(peak, 1e-6)), -0.98, 0.98).astype(np.float32)

        indic_lang = str(getattr(self.stt, "language", "") or "").strip().lower()
        use_indic_cloud = bool(
            indic_lang.startswith(("te", "hi"))
            and callable(getattr(self.stt, "transcribe_indic_cloud", None))
            and os.getenv("LOBO_INDIC_CLOUD_STT", "1").strip().lower() not in ("0", "false", "no")
        )
        effective_conv_pre = bool(force_command or self.command_listening or self.conversation_active)
        text = ""
        used_indic_cloud = False
        if use_indic_cloud and effective_conv_pre:
            text = str(self.stt.transcribe_indic_cloud(audio) or "").strip()
            if text:
                used_indic_cloud = True
        if not text:
            text = self._transcribe_vad_gated(audio)
        if not text:
            return False

        now_ts = time.monotonic()
        effective_conv = bool(force_command or self.conversation_active)
        norm_raw = _normalize_text(text)
        merged_text = text
        if (
            not force_command
            and not self.command_listening
            and self._pending_hey_ts > 0.0
            and (now_ts - self._pending_hey_ts) <= 1.25
        ):
            first_tok = norm_raw.split(" ", 1)[0] if norm_raw else ""
            if first_tok in _WAKE_TAIL_TOKENS:
                merged_text = f"hey {text}"
                logger.info("Merged split wake pause: 'hey' + %r -> %r", text, merged_text)
        self._pending_hey_ts = 0.0

        match = match_wake_and_extract_command(merged_text, conversation_active=effective_conv)
        # Idle wake scan stays 100% local on Whisper; once wake + command is detected in Telugu/Hindi,
        # re-decode that exact command clip via Google Web Speech for accurate Telugu/Hindi script.
        if (
            use_indic_cloud
            and not used_indic_cloud
            and match.matched
            and not match.wake_only
            and not match.is_stop_command
            and match.command_text
        ):
            cloud_text = str(self.stt.transcribe_indic_cloud(audio) or "").strip()
            if cloud_text:
                cloud_match = match_wake_and_extract_command(cloud_text, conversation_active=True)
                if cloud_match.matched and cloud_match.command_text:
                    text = cloud_text
                    match = WakeMatchResult(
                        matched=True,
                        is_stop_command=cloud_match.is_stop_command,
                        command_text=cloud_match.command_text,
                        wake_only=cloud_match.wake_only,
                        raw_clean=cloud_match.raw_clean,
                        matched_via_wake=match.matched_via_wake or cloud_match.matched_via_wake,
                    )
        suppressed_busy = bool(
            match.matched
            and not match.is_stop_command
            and self.is_busy_fn()
            and (
                not (force_command or match.matched_via_wake)
                or (
                    match.matched_via_wake
                    and not match.wake_only
                    and not force_command
                    and (
                        len(match.command_text.split()) < 2
                        or len(match.command_text.strip()) < 9
                    )
                )
            )
        )
        debug_transcripts = os.getenv("LOBO_DEBUG_TRANSCRIPTS", "0").strip().lower() in ("1", "true", "yes")
        logger.info(
            "Whisper heard=%s matched=%s stop=%s wake_only=%s cmd_len=%d conv=%s%s",
            repr(text) if debug_transcripts else f"<redacted:{len(text)}ch>",
            False if suppressed_busy else match.matched,
            match.is_stop_command,
            match.wake_only,
            0 if suppressed_busy else len(match.command_text),
            effective_conv,
            " suppressed_busy=True" if suppressed_busy else "",
        )
        if not match.matched:
            if not force_command and not self.command_listening and norm_raw in _LONE_GREETING_WAKE_PREFIXES:
                self._pending_hey_ts = now_ts
            return False

        if match.is_stop_command:
            self._on_stop_detected()
            return True

        if suppressed_busy:
            logger.debug("Ignored un-woken follow-up utterance while agent task is active: %r", text)
            return False

        # Only re-arm follow-up conversation window on explicit wake phrase (prevents infinite noise loops)
        if match.matched_via_wake:
            self.mark_conversation_active()
        if match.wake_only:
            asyncio.run_coroutine_threadsafe(self.on_wake_only(), self.loop)
            return True
        if match.command_text:
            asyncio.run_coroutine_threadsafe(self.on_command(match.command_text), self.loop)
            return True
        return False

    def _emit_command_timeout(self) -> None:
        if self.on_command_timeout is not None:
            asyncio.run_coroutine_threadsafe(self.on_command_timeout(), self.loop)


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
        is_busy_fn: Optional[Callable[[], bool]] = None,
        on_command_timeout: Optional[Callable[[], Awaitable[None]]] = None,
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
            is_busy_fn=is_busy_fn,
            on_command_timeout=on_command_timeout,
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
        self.last_seen_ts: float = 0.0
        self.is_speaking_to_esp: bool = False
        self.packets_received: int = 0
        self._dl_seq: int = 0
        self._ctrl_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            # WMM low-latency voice priority (EF/CS5) + roomy TX buffer so Windows Wi-Fi never lags speech
            self._ctrl_sock.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, 0xB8)
            self._ctrl_sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
        except OSError:
            pass

    def _on_stop_detected(self) -> None:
        self.send_interrupt(enter_listening=False)
        super()._on_stop_detected()

    def discover_and_pin(self) -> Optional[str]:
        info = discover_esp32_on_lan(timeout_sec=0.8)
        if info and info.get("ip"):
            self.esp32_ip = str(info["ip"])
            self.last_seen_ts = time.monotonic()
            self.send_peer_ping()
            logger.info("Discovered ESP32-S3 via UDP LAN at %s", self.esp32_ip)
            return self.esp32_ip
        return None

    def is_recently_reachable(self, max_age_sec: float = 15.0) -> bool:
        """True only when an ESP32 UDP peer has responded recently (prevents stale IP muting)."""
        if not self.esp32_ip:
            return False
        if self.last_seen_ts <= 0.0:
            return False
        return (time.monotonic() - self.last_seen_ts) <= max_age_sec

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
        sent_count = 0
        t_start = time.monotonic()
        interrupted = False

        try:
            # Pre-buffer 6 packets (~120ms) into ESP32's 8s PSRAM ring buffer to absorb Wi-Fi power-save
            # jitter cleanly, then pace monotonically at ~20ms real-time. Sequence numbers persist across
            # sentences so dropping packet #0 of sentence 2 never causes stale-seq rejection.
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

                self._dl_seq = (self._dl_seq + 1) & 0xFFFF
                pkt = build_lbdl_packet(chunk, viseme=viseme, emotion_id=emotion_id, seq=self._dl_seq)
                self._ctrl_sock.sendto(pkt, (self.esp32_ip, self.ctrl_port))
                sent_count += 1

                if sent_count > 6:
                    target_time = t_start + (sent_count - 6) * 0.0195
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

        # Keep 480ms pre-roll (15 frames * 32ms) so beginning of "Hey Max" is never chopped off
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
                dispatched = False
                if utterance:
                    try:
                        dispatched = self._finalize_utterance(utterance, force_command=True)
                    except Exception:
                        logger.exception("UDP static command finalization failed")
                    utterance.clear()
                if not dispatched:
                    self._emit_command_timeout()
                speaking = False
            elif not speaking and self.command_listening and now > self.command_wait_until:
                self.command_listening = False
                self._emit_command_timeout()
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
                        dispatched = False
                        if utterance:
                            try:
                                dispatched = self._finalize_utterance(utterance, force_command=True)
                            except Exception:
                                logger.exception("UDP static command timeout finalization failed")
                            utterance.clear()
                        if not dispatched:
                            self._emit_command_timeout()
                        speaking = False
                    continue
                active_cmd = self.command_listening and (speaking or t_now <= self.command_wait_until)
                hangover = self.command_silence_gap_sec if active_cmd else self.silence_hangover_sec
                if speaking and (t_now - last_speech_ts) >= hangover:
                    self._finalize_utterance(utterance, force_command=active_cmd)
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
            self.last_seen_ts = time.monotonic()
            _, _, spk_playing_flag, _, pcm_f32 = parsed
            vad_buf = np.concatenate((vad_buf, pcm_f32))

            while len(vad_buf) >= VAD_WINDOW_SAMPLES:
                win = vad_buf[:VAD_WINDOW_SAMPLES]
                vad_buf = vad_buf[VAD_WINDOW_SAMPLES:]
                now = time.monotonic()

                vad_win = normalize_vad_window(win)
                prob = self.stt.speech_probability(vad_win)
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
                        dispatched = False
                        try:
                            dispatched = self._finalize_utterance(utterance, force_command=True)
                        except Exception:
                            logger.exception("UDP static command capture finalization failed")
                        utterance.clear()
                        speaking = False
                        if not dispatched:
                            self._emit_command_timeout()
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
                        self._finalize_utterance(utterance, force_command=active_cmd)
                        speaking = False
                        utterance.clear()
                        if active_cmd:
                            self.command_listening = False
                elif speaking:
                    utterance.append(win)
                    if (now - last_speech_ts) >= hangover:
                        self._finalize_utterance(utterance, force_command=active_cmd)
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
        is_busy_fn: Optional[Callable[[], bool]] = None,
        on_command_timeout: Optional[Callable[[], Awaitable[None]]] = None,
        vad_threshold: float = 0.44,
        barge_in_vad_threshold: float = 0.72,
        silence_hangover_sec: float = 0.62,
        command_silence_gap_sec: float = 2.0,
        follow_up_window_sec: float = 8.0,
        min_speech_rms: float = 0.0060,
        min_onset_windows: int = 4,
    ) -> None:
        super().__init__(
            stt=stt,
            on_wake_only=on_wake_only,
            on_command=on_command,
            on_barge_in=on_barge_in,
            loop=loop,
            is_busy_fn=is_busy_fn,
            vad_threshold=vad_threshold,
            barge_in_vad_threshold=barge_in_vad_threshold,
            silence_hangover_sec=silence_hangover_sec,
            command_silence_gap_sec=command_silence_gap_sec,
            follow_up_window_sec=follow_up_window_sec,
        )
        self.device = device
        self.is_speaking_fn = is_speaking_fn or (lambda: False)
        self.on_command_timeout = on_command_timeout
        self.min_speech_rms = max(0.0, float(min_speech_rms))
        self.min_onset_windows = max(1, int(min_onset_windows))
        self.keep_vad_threshold = min(self.vad_threshold, max(0.20, self.vad_threshold - 0.06))
        self._noise_floor_rms: float = 0.0015
        self._pre_roll: deque[np.ndarray] = deque(maxlen=15)
        self._utterance: list[np.ndarray] = []
        self._speaking: bool = False
        self._onset_hits: int = 0
        self._speech_start_ts: float = 0.0
        self._last_speech_ts: float = 0.0
        self._barge_in_hits: int = 0
        self._spoke_in_static_cmd: bool = False
        self._static_last_speech_ts: float = 0.0
        self._static_voiced_windows: int = 0
        self._stream: Any = None
        self._capture_rate_hz: int = SAMPLE_RATE_HZ
        self._reader_thread: Optional[threading.Thread] = None
        self._audio_queue: queue.Queue[Optional[np.ndarray]] = queue.Queue(maxsize=96)
        self._did_finalize_recent: bool = False
        self._wake_peek_stage: int = 0

    def process_audio_window(
        self,
        win: np.ndarray,
        *,
        now: Optional[float] = None,
        speaker_playing: Optional[bool] = None,
    ) -> None:
        """Process one 512-sample float32 mono frame through VAD + wake/command capture."""
        ts = time.monotonic() if now is None else float(now)
        playing_now = bool(self.is_speaking_fn()) if speaker_playing is None else bool(speaker_playing)
        if self._reset_vad_flag:
            preserve = self._preserve_vad_on_reset and not playing_now
            self._preserve_vad_on_reset = False
            if preserve and (self._speaking or self._utterance):
                # Keep early command syllables spoken during the wake decode handoff
                self._spoke_in_static_cmd = bool(self._speaking)
                self._static_voiced_windows = min(8, len(self._utterance)) if self._speaking else 0
                self._static_last_speech_ts = self._last_speech_ts if self._speaking else ts
            else:
                self._utterance.clear()
                if not preserve:
                    self._pre_roll.clear()
                self._spoke_in_static_cmd = False
                self._static_voiced_windows = 0
                self._static_last_speech_ts = ts
            self._speaking = False
            self._onset_hits = 0
            self._barge_in_hits = 0
            self._wake_peek_stage = 0
            self._static_session_start_ts = ts
            self._reset_vad_flag = False
        win_rms = float(np.sqrt(np.mean(win * win))) if len(win) else 0.0
        ac_rms = float(np.std(win)) if len(win) else 0.0
        effective_ac_gate = max(min(self.min_speech_rms, 0.0018), self._noise_floor_rms * 1.45)
        if win_rms >= self.min_speech_rms or ac_rms >= effective_ac_gate:
            prob = float(self.stt.speech_probability(normalize_vad_window(win, target_rms=0.055, max_gain=6.0)))
        else:
            prob = 0.0

        # Track steady room/mic noise floor slowly only when truly idle and Silero sees non-speech
        if (
            not self._speaking
            and not self.command_listening
            and self._onset_hits == 0
            and ac_rms > 1e-4
            and prob < 0.25
        ):
            rate = 0.03 if ac_rms > self._noise_floor_rms else 0.05
            self._noise_floor_rms = min(
                0.015,
                max(0.0015, self._noise_floor_rms * (1.0 - rate) + min(ac_rms, 0.020) * rate),
            )

        if playing_now and not self.command_listening:
            # While PC/ESP32 speaker is playing, ignore acoustic echo; require loud deliberate speech for barge-in
            barge_prob = max(0.75, float(self.barge_in_vad_threshold))
            barge_rms = max(0.065, self.min_speech_rms * 3.5)
            if prob >= barge_prob and win_rms >= barge_rms:
                self._barge_in_hits += 1
                if self._barge_in_hits >= 6 and not self.is_cancelled():
                    logger.info("Desktop mic barge-in detected (prob=%.2f, rms=%.3f)", prob, win_rms)
                    self._barge_in_hits = 0
                    self._speaking = True
                    self._onset_hits = 0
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
            static_thresh = self.keep_vad_threshold if self._spoke_in_static_cmd else self.vad_threshold
            static_extend_thresh = max(self.vad_threshold, 0.42)
            if prob >= static_thresh:
                self._spoke_in_static_cmd = True
                self._static_voiced_windows += 1
                self._static_last_speech_ts = ts
                # Extend past the 6s window only on clear speech (never room hum), capped at 18s total
                if prob >= static_extend_thresh:
                    base_start = self._static_session_start_ts or ts
                    self.command_wait_until = max(self.command_wait_until, min(base_start + 18.0, ts + 1.45))

            early_eos = (
                self._spoke_in_static_cmd
                and (
                    (self._static_voiced_windows >= 10 and (ts - self._static_last_speech_ts) >= 1.28)
                    or (self._static_voiced_windows >= 6 and (ts - self._static_last_speech_ts) >= 1.45)
                )
            )
            sample_limit_hit = len(self._utterance) * VAD_WINDOW_SAMPLES >= SAMPLE_RATE_HZ * 18
            if ts >= self.command_wait_until or early_eos or sample_limit_hit:
                self.command_listening = False
                self.command_static_mode = False
                voiced = self._spoke_in_static_cmd and self._static_voiced_windows >= 4
                captured = list(self._utterance)
                self._utterance.clear()
                self._speaking = False
                self._spoke_in_static_cmd = False
                self._static_voiced_windows = 0
                dispatched = False
                if voiced:
                    try:
                        dispatched = self._finalize_utterance(captured, force_command=True)
                        self._did_finalize_recent = True
                    except Exception:
                        logger.exception("Desktop static command finalization failed")
                if not dispatched:
                    self._emit_command_timeout()
            return

        self._barge_in_hits = 0
        active_cmd = self.command_listening and (self._speaking or ts <= self.command_wait_until)
        hangover = self.command_silence_gap_sec if active_cmd else self.silence_hangover_sec
        max_dur = 45.0 if active_cmd else 3.2
        max_samples = int(SAMPLE_RATE_HZ * max_dur)
        active_thresh = self.keep_vad_threshold if self._speaking else self.vad_threshold
        if prob >= active_thresh:
            if not self._speaking:
                self._onset_hits += 1
                self._pre_roll.append(win)
                if self._onset_hits < self.min_onset_windows:
                    return
                self._speaking = True
                self._wake_peek_stage = 0
                self._onset_hits = 0
                self._speech_start_ts = ts
                self._last_speech_ts = ts
                self._utterance = list(self._pre_roll)
                self._pre_roll.clear()
            else:
                self._last_speech_ts = ts
                self._utterance.append(win)
            if active_cmd:
                self.command_wait_until = ts + hangover + 5.0
            elif (
                self._wake_peek_stage < 2
                and len(self._utterance) >= (28 if self._wake_peek_stage == 0 else 44)
                and (len(self._utterance) * VAD_WINDOW_SAMPLES) < max_samples
            ):
                # Fast two-stage mid-utterance wake peek (~0.90s, then ~1.41s) so room noise tail never stalls "Hey Max"
                self._wake_peek_stage += 1
                if self._try_wake_peek(self._utterance):
                    self._did_finalize_recent = True
                    self._speaking = False
                    self._onset_hits = 0
                    self._wake_peek_stage = 0
                    self._utterance.clear()
                    return
            if (ts - self._speech_start_ts) >= max_dur or (len(self._utterance) * VAD_WINDOW_SAMPLES) >= max_samples:
                self._finalize_utterance(self._utterance, force_command=active_cmd)
                self._did_finalize_recent = True
                self._speaking = False
                self._onset_hits = 0
                self._wake_peek_stage = 0
                self._utterance.clear()
                if active_cmd:
                    self.command_listening = False
        elif self._speaking:
            self._utterance.append(win)
            if (ts - self._last_speech_ts) >= hangover or (len(self._utterance) * VAD_WINDOW_SAMPLES) >= max_samples:
                self._finalize_utterance(self._utterance, force_command=active_cmd)
                self._did_finalize_recent = True
                self._speaking = False
                self._onset_hits = 0
                self._wake_peek_stage = 0
                self._utterance.clear()
                if active_cmd:
                    self.command_listening = False
        else:
            self._onset_hits = 0
            self._pre_roll.append(win)

    def _try_wake_peek(self, chunks: list[np.ndarray]) -> bool:
        """Peek mid-utterance for an explicit 'Hey Max' wake_only trigger to eliminate tail lag."""
        if not chunks:
            return False
        audio = np.concatenate(chunks)
        if len(audio) < int(SAMPLE_RATE_HZ * 0.45):
            return False
        if float(np.std(audio)) > 1e-4:
            audio = audio - float(np.mean(audio))
        peak = float(np.max(np.abs(audio)))
        rms = float(np.sqrt(np.mean(audio * audio)))
        if peak < 0.005 and rms < 0.0015:
            return False
        # Gently normalize soft speech without amplifying quiet room/fan hum 24x into hallucinations
        if 0.008 <= peak < 0.45 and rms >= 0.0022:
            audio = np.clip(audio * min(6.0, 0.50 / max(peak, 1e-6)), -0.98, 0.98).astype(np.float32)
        try:
            text = self._transcribe_vad_gated(audio)
        except Exception:
            return False
        if not text:
            return False
        match = match_wake_and_extract_command(text, conversation_active=False)
        if match.matched and match.matched_via_wake and match.wake_only:
            logger.info("Fast mid-utterance wake peek matched %r", text)
            self.mark_conversation_active()
            asyncio.run_coroutine_threadsafe(self.on_wake_only(), self.loop)
            return True
        return False

    def start(self) -> bool:
        """Open local PC microphone stream synchronously; return False cleanly if unavailable."""
        if self._thread and self._thread.is_alive():
            return True
        try:
            import sounddevice as sd  # type: ignore

            capture_rate = SAMPLE_RATE_HZ
            dev_info = sd.query_devices(self.device, "input")
            dev_name = str((dev_info or {}).get("name") or "default input")
            native_rate = int(round(float((dev_info or {}).get("default_samplerate") or SAMPLE_RATE_HZ)))
            try:
                stream = sd.InputStream(
                    samplerate=SAMPLE_RATE_HZ,
                    channels=1,
                    dtype="float32",
                    blocksize=VAD_WINDOW_SAMPLES,
                    device=self.device,
                )
            except Exception:
                capture_rate = max(SAMPLE_RATE_HZ, native_rate)
                block = max(VAD_WINDOW_SAMPLES, int(round(capture_rate * (VAD_WINDOW_SAMPLES / SAMPLE_RATE_HZ))))
                stream = sd.InputStream(
                    samplerate=capture_rate,
                    channels=1,
                    dtype="float32",
                    blocksize=block,
                    device=self.device,
                )
            stream.start()
            self._stream = stream
            self._capture_rate_hz = capture_rate
            logger.info("Desktop mic active: %s (%d Hz -> 16000 Hz)", dev_name, capture_rate)
        except Exception as exc:
            logger.warning("Desktop mic unavailable: %s", exc)
            self._stream = None
            return False

        self._stop_event.clear()
        self._audio_queue = queue.Queue(maxsize=96)
        self._reader_thread = threading.Thread(target=self._mic_reader_loop, name="lobo-mic-reader", daemon=True)
        self._thread = threading.Thread(target=self._run_loop, name="lobo-desktop-mic", daemon=True)
        self._reader_thread.start()
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop_event.set()
        try:
            self._audio_queue.put_nowait(None)
        except queue.Full:
            pass
        if self._reader_thread and self._reader_thread.is_alive():
            self._reader_thread.join(timeout=1.5)
        self._reader_thread = None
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

    def _mic_reader_loop(self) -> None:
        stream = self._stream
        if stream is None:
            return
        rate = max(SAMPLE_RATE_HZ, self._capture_rate_hz)
        read_samples = (
            VAD_WINDOW_SAMPLES
            if rate == SAMPLE_RATE_HZ
            else max(VAD_WINDOW_SAMPLES, int(round(rate * (VAD_WINDOW_SAMPLES / SAMPLE_RATE_HZ))))
        )
        try:
            while not self._stop_event.is_set():
                try:
                    data, _ = stream.read(read_samples)
                except Exception as exc:
                    if not self._stop_event.is_set():
                        logger.debug("Desktop mic read ended: %s", exc)
                    break
                win = np.asarray(data, dtype=np.float32).reshape(-1)
                if rate != SAMPLE_RATE_HZ and len(win) > 1:
                    target_len = max(1, int(round(len(win) * (SAMPLE_RATE_HZ / rate))))
                    xp = np.linspace(0.0, 1.0, num=len(win), dtype=np.float32)
                    x = np.linspace(0.0, 1.0, num=target_len, dtype=np.float32)
                    win = np.interp(x, xp, win).astype(np.float32)
                if self._audio_queue.full():
                    try:
                        self._audio_queue.get_nowait()
                    except queue.Empty:
                        pass
                try:
                    self._audio_queue.put_nowait(win)
                except queue.Full:
                    pass
        finally:
            try:
                self._audio_queue.put_nowait(None)
            except queue.Full:
                pass
            try:
                stream.stop()
                stream.close()
            except Exception:
                pass
            if self._stream is stream:
                self._stream = None

    def _run_loop(self) -> None:
        buf = np.zeros((0,), dtype=np.float32)
        while not self._stop_event.is_set():
            try:
                chunk = self._audio_queue.get(timeout=0.25)
            except queue.Empty:
                continue
            if chunk is None:
                break
            buf = np.concatenate((buf, chunk))
            while len(buf) >= VAD_WINDOW_SAMPLES and not self._stop_event.is_set():
                win = buf[:VAD_WINDOW_SAMPLES]
                buf = buf[VAD_WINDOW_SAMPLES:]
                self._did_finalize_recent = False
                self.process_audio_window(win)
                # Drop stale backlog accumulated during STT decoding so idle wake stays real-time
                if self._did_finalize_recent and not self.command_listening and self._audio_queue.qsize() > 20:
                    buf = np.zeros((0,), dtype=np.float32)
                    while self._audio_queue.qsize() > 6:
                        try:
                            dropped = self._audio_queue.get_nowait()
                            if dropped is None:
                                self._audio_queue.put_nowait(None)
                                break
                        except queue.Empty:
                            break
                    break
