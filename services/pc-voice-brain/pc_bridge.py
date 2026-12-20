"""Unified PC Offline Voice + Kokoro TTS + Windows 11 Dynamic Island + ESP32 Bridge.

Combines:
- ESP32-S3 continuous UDP audio receiver (port 8445) -> Silero VAD + faster-whisper (STT)
- Instant barge-in interrupt over UDP (port 8446 'LBST') cancelling both LLM wait & speech
- Offline Kokoro ONNX TTS (using D:/lobo/agentic-mode/models/kokoro/*) -> UDP fast downlink ('LBDL')
- BrainBus WebSocket hub (UI :8765, ESP32 PB :8443) + outbound WS client (:8443/ws)
- Supervised Windows 11 Dynamic Island UI pushing WinRT SMTC media & toast notifications
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import datetime
import hmac
import io
import ipaddress
import json
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

import numpy as np
import psutil
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parents[2]
AGENTIC_MODE_DIR = REPO_ROOT / "agentic-mode"
DYNAMIC_ISLAND_DIR = AGENTIC_MODE_DIR / "dynamic-island"
KOKORO_MODEL_PATH = AGENTIC_MODE_DIR / "models" / "kokoro" / "kokoro-v1.0.onnx"
KOKORO_VOICES_PATH = AGENTIC_MODE_DIR / "models" / "kokoro" / "voices-v1.0.bin"
LOCAL_WHISPER_TURBO_DIR = AGENTIC_MODE_DIR / "models" / "whisper" / "large-v3-turbo"


def resolve_default_whisper_model() -> str:
    """Prefer local offline faster-whisper large-v3-turbo when installed, else base.en."""
    env_model = (os.getenv("WHISPER_MODEL") or "").strip()
    if env_model:
        return env_model
    if (LOCAL_WHISPER_TURBO_DIR / "model.bin").is_file():
        return str(LOCAL_WHISPER_TURBO_DIR)
    return "base.en"

if str(AGENTIC_MODE_DIR) not in sys.path:
    sys.path.insert(0, str(AGENTIC_MODE_DIR))
if str(DYNAMIC_ISLAND_DIR) not in sys.path:
    sys.path.insert(0, str(DYNAMIC_ISLAND_DIR))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from brain.bus import BrainBus  # type: ignore
from brain.consent_gate import ConsentGate  # type: ignore
from brain.pb_protocol import (  # type: ignore
    EmotionId,
    FrameType,
    RobotMode,
    decode_frame,
    decode_msgpack,
    encode_control_frame,
    encode_frame,
    iter_ima_adpcm_8k_downlink_payloads,
)
from brain.stt_whisper import WhisperSTT, pcm16_to_float32  # type: ignore
from brain.tts_kokoro import (  # type: ignore
    KokoroTTS,
    iter_esp32_audio_downlink_payloads,
    resample_to_16khz_pcm16,
    sanitize_for_speech,
)
from brain_router import PCBrainRouter, RouterContext  # type: ignore
from harness_tool_bridge import resolve_loopback_token  # type: ignore
from hermes_desktop_harness import prewarm_hermes_runtime  # type: ignore
from udp_voice_engine import DesktopMicVoiceEngine, UdpVoiceEngine, match_wake_and_extract_command  # type: ignore

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("lobo-pc-bridge")

DEFAULT_STT_HTTP_PORT = 8447
STT_HTTP_MAX_BYTES = 2 * 1024 * 1024
_STT_CORS_ALLOW_METHODS = "GET, POST, OPTIONS"
_STT_CORS_ALLOW_HEADERS = "Authorization, X-Lobo-Token, Content-Type"
_RFC1918_IPV4_NETS: tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)
_LINK_LOCAL_IPV4_NET = ipaddress.IPv4Network("169.254.0.0/16")
_LINK_LOCAL_IPV6_NET = ipaddress.IPv6Network("fe80::/10")


def _resolve_stt_cors_origin(origin: Optional[str]) -> Optional[str]:
    """Validate browser Origin for :8447/stt against local Capacitor/Ionic, loopback, and RFC1918 LAN origins."""
    if not origin or not isinstance(origin, str):
        return None
    clean = origin.strip()
    if not clean or clean.lower() == "null":
        return None
    if clean.lower() in ("capacitor://localhost", "ionic://localhost"):
        return clean
    try:
        parsed = urlsplit(clean)
        port = parsed.port
    except ValueError:
        return None
    _ = port
    if parsed.scheme.lower() not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return None
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return None
    if host == "localhost":
        return clean
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback:
        return clean
    if isinstance(ip, ipaddress.IPv4Address) and any(ip in net for net in _RFC1918_IPV4_NETS):
        return clean
    return None


def _is_allowed_lan_peer(host: str) -> bool:
    """Permit only loopback, RFC1918 private LAN, and link-local peer IPs."""
    if not host or not isinstance(host, str):
        return False
    clean = host.strip()
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1]
    if "%" in clean:
        clean = clean.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(clean)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback:
        return True
    if isinstance(ip, ipaddress.IPv4Address):
        return any(ip in net for net in _RFC1918_IPV4_NETS) or ip in _LINK_LOCAL_IPV4_NET
    if isinstance(ip, ipaddress.IPv6Address):
        return ip in _LINK_LOCAL_IPV6_NET
    return False


def _is_loopback_host(host: str) -> bool:
    """Return True only when host is a loopback IPv4/IPv6 address or localhost."""
    if not host or not isinstance(host, str):
        return False
    clean = host.strip()
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1]
    if "%" in clean:
        clean = clean.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(clean)
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return ip.is_loopback
    except ValueError:
        return clean.lower() in ("localhost", "127.0.0.1", "::1")


def _extract_stt_auth_token(headers: dict[str, str]) -> str:
    auth_hdr = headers.get("authorization", "").strip()
    if auth_hdr.lower().startswith("bearer "):
        return auth_hdr[7:].strip()
    return headers.get("x-lobo-token", "").strip()


class _SttHttpError(Exception):
    """Typed HTTP error carrying status code, reason phrase, and JSON error text."""

    def __init__(self, status: int, reason: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.reason = reason
        self.message = message


def _resolve_stt_http_port(stt_http_port: Optional[int] = None) -> int:
    if stt_http_port is not None:
        return int(stt_http_port)
    raw = (os.getenv("PC_STT_HTTP_PORT") or str(DEFAULT_STT_HTTP_PORT)).strip()
    try:
        return int(raw)
    except ValueError:
        logger.warning("Invalid PC_STT_HTTP_PORT=%r ignored; defaulting to %d", raw, DEFAULT_STT_HTTP_PORT)
        return DEFAULT_STT_HTTP_PORT


def _parse_bool_value(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return val != 0
    if isinstance(val, str):
        return val.strip().lower() in {"1", "true", "yes", "on"}
    return False


def _resample_float32_mono(audio: np.ndarray, src_sr: int, target_sr: int = 16000) -> np.ndarray:
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if len(arr) == 0 or src_sr == target_sr:
        return arr
    duration = len(arr) / float(src_sr)
    target_len = max(1, int(round(duration * target_sr)))
    x_old = np.linspace(0.0, 1.0, num=len(arr), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
    return np.interp(x_new, x_old, arr).astype(np.float32)


def _wav_bytes_to_16khz_float32(wav_bytes: bytes) -> np.ndarray:
    """Decode WAV bytes (8/16/24/32-bit PCM, mono or multi-channel) to 16kHz mono float32."""
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            framerate = wf.getframerate()
            nframes = wf.getnframes()
            if channels <= 0 or framerate <= 0:
                raise _SttHttpError(400, "Bad Request", "Invalid WAV stream parameters")
            if sampwidth not in (1, 2, 3, 4):
                raise _SttHttpError(400, "Bad Request", f"Unsupported WAV sample width: {sampwidth}")
            frames = wf.readframes(nframes)
    except _SttHttpError:
        raise
    except (wave.Error, EOFError, ValueError) as exc:
        raise _SttHttpError(400, "Bad Request", f"Invalid WAV payload: {exc}") from exc

    if not frames:
        raise _SttHttpError(400, "Bad Request", "WAV payload contains no audio frames")

    frame_bytes = channels * sampwidth
    usable_len = (len(frames) // frame_bytes) * frame_bytes
    if usable_len == 0:
        raise _SttHttpError(400, "Bad Request", "WAV payload has incomplete audio frame")
    if usable_len != len(frames):
        frames = frames[:usable_len]

    if sampwidth == 2:
        audio = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    elif sampwidth == 1:
        audio = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sampwidth == 3:
        raw_u8 = np.frombuffer(frames, dtype=np.uint8).reshape(-1, 3)
        signed = (
            raw_u8[:, 0].astype(np.int32)
            | (raw_u8[:, 1].astype(np.int32) << 8)
            | (raw_u8[:, 2].astype(np.int8).astype(np.int32) << 16)
        )
        audio = signed.astype(np.float32) / 8388608.0
    else:
        audio = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0

    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1).astype(np.float32)

    return _resample_float32_mono(audio, framerate, 16000)


def _decode_base64_audio(raw_b64: Any, field_name: str) -> bytes:
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise _SttHttpError(400, "Bad Request", f"Invalid or empty {field_name}")
    s = raw_b64.strip()
    if s.startswith("data:") and "," in s:
        s = s.split(",", 1)[1]
    s = re.sub(r"\s+", "", s)
    try:
        decoded = base64.b64decode(s, validate=True)
    except Exception as exc:
        raise _SttHttpError(400, "Bad Request", f"Invalid base64 in {field_name}: {exc}") from exc
    if not decoded:
        raise _SttHttpError(400, "Bad Request", f"Empty decoded audio in {field_name}")
    if len(decoded) > STT_HTTP_MAX_BYTES:
        raise _SttHttpError(400, "Bad Request", f"Decoded {field_name} exceeds {STT_HTTP_MAX_BYTES} bytes")
    return decoded


def _pcm16_bytes_to_16khz_float32(pcm_bytes: bytes, *, sample_rate: int = 16000, channels: int = 1) -> np.ndarray:
    if len(pcm_bytes) == 0:
        raise _SttHttpError(400, "Bad Request", "Empty PCM16 audio payload")
    if len(pcm_bytes) % 2 != 0:
        raise _SttHttpError(400, "Bad Request", "PCM16 byte length must be even")
    if sample_rate <= 0:
        raise _SttHttpError(400, "Bad Request", "Invalid PCM16 sample rate")
    if channels <= 0:
        raise _SttHttpError(400, "Bad Request", "Invalid PCM16 channel count")
    audio = pcm16_to_float32(pcm_bytes)
    if channels > 1:
        usable = (len(audio) // channels) * channels
        if usable == 0:
            raise _SttHttpError(400, "Bad Request", "PCM16 payload has incomplete frame")
        audio = audio[:usable].reshape(-1, channels).mean(axis=1).astype(np.float32)
    return _resample_float32_mono(audio, sample_rate, 16000)


def _decode_stt_http_payload(
    body: bytes,
    raw_content_type: str,
    query_params: dict[str, list[str]],
) -> tuple[np.ndarray, bool]:
    """Decode WAV, raw 16kHz PCM16, or JSON (wavBase64/pcmBase64) into 16kHz mono float32."""
    conv_active = False
    for key in ("convActive", "conversationActive"):
        vals = query_params.get(key)
        if vals:
            conv_active = _parse_bool_value(vals[-1])
            break

    ctype_parts = [part.strip() for part in (raw_content_type or "").split(";") if part.strip()]
    ctype = ctype_parts[0].lower() if ctype_parts else ""

    if ctype == "application/json" or (ctype in ("", "text/plain") and body.lstrip().startswith(b"{")):
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception as exc:
            raise _SttHttpError(400, "Bad Request", f"Invalid JSON payload: {exc}") from exc
        if not isinstance(payload, dict):
            raise _SttHttpError(400, "Bad Request", "JSON payload must be an object")

        if "conversationActive" in payload and payload["conversationActive"] is not None:
            conv_active = _parse_bool_value(payload["conversationActive"])
        elif "convActive" in payload and payload["convActive"] is not None:
            conv_active = _parse_bool_value(payload["convActive"])

        if payload.get("wavBase64") not in (None, ""):
            wav_bytes = _decode_base64_audio(payload["wavBase64"], "wavBase64")
            return _wav_bytes_to_16khz_float32(wav_bytes), conv_active
        if payload.get("pcmBase64") not in (None, ""):
            pcm_bytes = _decode_base64_audio(payload["pcmBase64"], "pcmBase64")
            try:
                sr = int(payload.get("sampleRate") or 16000)
                ch = int(payload.get("channels") or 1)
            except (TypeError, ValueError) as exc:
                raise _SttHttpError(400, "Bad Request", f"Invalid audio metadata: {exc}") from exc
            return _pcm16_bytes_to_16khz_float32(pcm_bytes, sample_rate=sr, channels=ch), conv_active

        raise _SttHttpError(400, "Bad Request", "JSON payload must contain wavBase64 or pcmBase64")

    if body[:4] == b"RIFF" or ctype in ("audio/wav", "audio/wave", "audio/x-wav"):
        return _wav_bytes_to_16khz_float32(body), conv_active

    if ctype in ("audio/pcm", "audio/l16", "application/octet-stream", ""):
        sr = 16000
        for param in ctype_parts[1:]:
            k, sep, v = param.partition("=")
            if sep and k.strip().lower() == "rate":
                try:
                    sr = int(v.strip().strip('"'))
                except ValueError as exc:
                    raise _SttHttpError(400, "Bad Request", f"Invalid PCM rate parameter: {v}") from exc
        return _pcm16_bytes_to_16khz_float32(body, sample_rate=sr, channels=1), conv_active

    raise _SttHttpError(400, "Bad Request", f"Unsupported Content-Type: {ctype}")


class PCVoiceIslandBridge:
    """Coordinates ESP32 UDP voice, offline Whisper STT, offline Kokoro TTS, and Dynamic Island."""

    def __init__(
        self,
        *,
        esp32_host: Optional[str] = None,
        whisper_model: str = "base.en",
        whisper_language: str = "auto",
        kokoro_voice: str = "af_heart",
        voice_speed: float = 1.02,
        launch_island: bool = True,
        lock_host: bool = False,
        mic_source: str = "desktop",
        load_models: bool = True,
        stt_http_port: Optional[int] = None,
        stt_http_host: Optional[str] = None,
        local_only: bool = False,
    ) -> None:
        self.esp32_host = esp32_host
        self.whisper_model = whisper_model
        norm_init_lang = (whisper_language or "en").strip().lower()
        if norm_init_lang.startswith("te") or norm_init_lang == "telugu":
            norm_init_lang = "te"
        elif norm_init_lang.startswith("hi") or norm_init_lang == "hindi":
            norm_init_lang = "hi"
        elif norm_init_lang == "auto":
            norm_init_lang = "auto"
        else:
            norm_init_lang = "en"
        self.whisper_language = norm_init_lang
        self._ui_language_path = REPO_ROOT / "storage" / "ui_language.json"
        self._persist_ui_language = bool(load_models)
        self.kokoro_voice = kokoro_voice
        self.voice_speed = voice_speed
        self.launch_island = launch_island
        self.lock_host = lock_host
        self.local_only = bool(
            local_only or os.getenv("LOBO_LOCAL_ONLY", "").strip().lower() in ("1", "true", "yes")
        )
        norm_mic = (mic_source or "desktop").strip().lower()
        self.mic_source = norm_mic if norm_mic in ("desktop", "esp32", "auto") else "desktop"
        self.stt_http_port = _resolve_stt_http_port(stt_http_port)
        self.stt_http_host = stt_http_host if stt_http_host else ("127.0.0.1" if self.local_only else "0.0.0.0")
        self._stt_http_server: Optional[asyncio.AbstractServer] = None

        secret_hex = (
            os.getenv("PETBOT_DEVICE_SHARED_SECRET_HEX")
            or os.getenv("DEVICE_SHARED_SECRET_HEX")
            or ""
        ).strip()
        shared_secret: Optional[bytes] = None
        if secret_hex:
            try:
                shared_secret = bytes.fromhex(secret_hex)
            except ValueError:
                logger.warning("Invalid PETBOT_DEVICE_SHARED_SECRET_HEX ignored")
        else:
            logger.warning(
                "PETBOT_DEVICE_SHARED_SECRET_HEX is not set — hardware ESP32 Touch 2FA approvals will fail closed until configured."
            )
        self.consent_gate = ConsentGate(shared_secret=shared_secret)
        self._identity_path = Path(
            os.getenv("PETBOT_PC_BRIDGE_IDENTITY_PATH")
            or (Path.home() / ".petbot" / "pc-bridge-identity.json")
        )
        self._ed25519_private_key, self._bridge_device_id, self._bridge_pub_hex = (
            self._load_or_create_ed25519_identity()
        )
        bus_host = "127.0.0.1" if self.local_only else "0.0.0.0"
        self.bus = BrainBus(
            host=bus_host,
            ui_host="127.0.0.1" if self.local_only or os.getenv("LOBO_ALLOW_LAN_UI_WS", "").strip().lower() not in ("1", "true", "yes") else "0.0.0.0",
            ui_port=8765,
            esp32_port=8443,
            consent_gate=self.consent_gate,
            on_media_update=self._on_bus_media_update,
            on_notification_update=self._on_bus_notification_update,
            on_weather_update=self._on_bus_weather_update,
            on_esp32_control_forward=self._forward_control_to_outbound_ws,
            on_esp32_relay_rpc_res=self._on_ble_relay_rpc_res,
            on_ui_language_change=self._on_ui_language_change,
            on_passkey_submit=self._on_passkey_submit,
            on_esp32_link_changed=self._on_esp32_link_changed,
            has_direct_esp32_ws=lambda: self._esp32_ws_client is not None,
        )
        self.stt: Optional[WhisperSTT] = None
        self.tts: Optional[KokoroTTS] = None
        self.ctx = RouterContext(
            esp32_rpc=self.send_esp32_rpc,
            consent_gate=self.consent_gate,
            harness_http_token=resolve_loopback_token(None),
        )
        self.ctx.language = "en" if self.whisper_language == "auto" else self.whisper_language
        self.router = PCBrainRouter(self.ctx)
        self.router.on_hermes_step = self._on_hermes_step
        self.udp_engine: Optional[UdpVoiceEngine] = None
        self.desktop_mic_engine: Optional[DesktopMicVoiceEngine] = None

        self._island_proc: Optional[subprocess.Popen[bytes]] = None
        self._stop_requested = False
        self._esp32_ws_client: Any = None
        self._ws_recv_active: bool = False
        self._pending_rpc_futures: dict[str, asyncio.Future[bool]] = {}
        self._ws_seq: int = 10
        self._speak_lock = asyncio.Lock()
        self._turn_epoch: int = 0
        self._route_task: Optional[asyncio.Task[str]] = None
        self._route_cancel_event: Optional[threading.Event] = None
        self._speak_task: Optional[asyncio.Task[None]] = None
        self._listen_watchdog_task: Optional[asyncio.Task[None]] = None
        self._is_speaking_local: bool = False
        self._local_speak_cooldown_until: float = 0.0
        self._pending_esp32_replies: list[tuple[str, int]] = []
        self._latest_weather: dict[str, Any] = {"temp": "", "city": "", "desc": ""}
        self._last_clock_sync_ts: float = 0.0
        self._last_turn_metrics: dict[str, Any] = {}
        self._current_turn_start_ts: float = 0.0
        self._current_route_ms: float = 0.0
        self._gpu_probe_cache: dict[str, Any] = {
            "gpuPercent": 0,
            "gpuTempC": 0,
            "vramUsedGb": 0.0,
            "vramTotalGb": 0.0,
            "gpuClockMhz": 0,
            "gpuPowerW": 0,
            "fanRpm": 0,
            "last_ts": 0.0,
        }
        self._latest_media: dict[str, Any] = {
            "title": "",
            "artist": "",
            "pos": 0.0,
            "dur": 0.0,
            "playing": False,
        }
        self._unread_count = 0
        self._esp32_ws_authenticated = False
        self._is_ble_audio_streaming = False
        self._is_synthesizing_tts = False
        self._task_iteration = 0
        self._last_task_hud_ts: float = 0.0
        # Per-connection desktop session passkey gate (locked on every Max Lobo connect/disconnect)
        self._passkey_unlocked: bool = False
        self._passkey_pending: bool = False
        self._passkey_event: Optional[asyncio.Event] = None
        self._passkey_cancelled: bool = False
        self._passkey_attempts: int = 0
        self._last_esp32_linked: bool = False

        if load_models:
            self.load_models()

    def load_models(self) -> None:
        """Load offline Whisper STT + Silero VAD + Kokoro ONNX models with HF snapshot check."""
        local_dir = Path(self.whisper_model)
        if local_dir.is_dir() and (local_dir / "model.bin").is_file():
            if not os.getenv("HF_HUB_OFFLINE"):
                os.environ["HF_HUB_OFFLINE"] = "1"
            if "large-v3-turbo" in str(local_dir).lower() and not os.getenv("WHISPER_HOTWORDS"):
                # Keep hotwords minimal (wake word only) so Whisper never hallucinates specific
                # apps/sites like "DeepSeek" or "F1" during soft speech or background audio.
                os.environ["WHISPER_HOTWORDS"] = "Hey Max"
            logger.info("Using local offline Faster-Whisper model directory: %s", local_dir)
        else:
            hf_home = Path(os.getenv("HF_HOME", str(Path.home() / ".cache" / "huggingface")))
            repo_id = self.whisper_model.replace("/", "--")
            candidates = [
                hf_home / "hub" / f"models--Systran--faster-whisper-{repo_id}",
                hf_home / "hub" / f"models--{repo_id}",
            ]
            if any(any(c.glob("snapshots/*/model.bin")) for c in candidates) and not os.getenv("HF_HUB_OFFLINE"):
                os.environ["HF_HUB_OFFLINE"] = "1"
                logger.info("Using complete offline Faster-Whisper snapshot: %s", self.whisper_model)

        if self.stt is None:
            self.stt = WhisperSTT(
                model_size=self.whisper_model,
                vad_threshold=0.25,
                language=self.whisper_language,
            )
        if self.tts is None:
            speaker_mode = os.getenv("PC_LOCAL_SPEAKER", "auto").strip().lower()
            self.tts = KokoroTTS(
                KOKORO_MODEL_PATH,
                KOKORO_VOICES_PATH,
                default_voice=self.kokoro_voice,
                playback_enabled=(speaker_mode != "0"),
            )

    def _on_ui_language_change(self, lang: str) -> None:
        norm = (lang or "en").strip().lower()
        if norm.startswith("te") or norm == "telugu":
            code = "te"
        elif norm.startswith("hi") or norm == "hindi":
            code = "hi"
        else:
            code = "en"
        self.whisper_language = code
        if self.stt is not None:
            self.stt.language = code
        self.ctx.language = code
        harness = getattr(self.router, "_hermes_harness", None)
        if harness is not None and getattr(harness, "context", None) is not None:
            harness.context.language = code
        if getattr(self, "_persist_ui_language", False) and os.getenv("LOBO_PERSIST_UI_LANGUAGE", "1").strip().lower() not in ("0", "false", "no"):
            try:
                self._ui_language_path.parent.mkdir(parents=True, exist_ok=True)
                self._ui_language_path.write_text(
                    json.dumps({"language": code}, ensure_ascii=False),
                    encoding="utf-8",
                )
            except Exception as exc:
                logger.debug("Could not persist UI language: %s", exc)
        logger.info("Voice pipeline switched live to language=%s (Whisper STT + Hermes + TTS)", code)

    async def _on_bus_media_update(self, media: dict[str, Any]) -> None:
        self._latest_media = dict(media)
        self.ctx.media_state = self._latest_media

    async def _on_bus_notification_update(self, msg: dict[str, Any]) -> None:
        self._unread_count += 1
        app = str(msg.get("app") or "Windows")[:64]
        title = str(msg.get("title") or "")[:128]
        body = str(msg.get("body") or "")[:256]
        self.ctx.recent_notifications.append({"app": app, "title": title, "body": body})
        if len(self.ctx.recent_notifications) > 20:
            self.ctx.recent_notifications = self.ctx.recent_notifications[-20:]

    _TOOL_DISPLAY_LABELS: dict[str, str] = {
        "lobo_inspect_ui": "Inspecting UI",
        "lobo_ui_act": "Clicking UI",
        "lobo_memory": "Checking Memory",
        "lobo_desktop_media_and_os": "Desktop Action",
        "lobo_find_largest_files": "Scanning Files",
        "lobo_esp32_control": "Syncing Max",
        "lobo_mobile_delegate": "Phone Task",
        "terminal": "Running Shell",
        "browser_exec": "Browser Task",
        "web_search": "Web Search",
        "web_extract": "Reading Page",
        "vision_analyze": "Analyzing Screen",
        "computer_use": "GUI Control",
        "read_file": "Reading File",
        "write_file": "Writing File",
        "patch": "Editing File",
        "search_files": "Searching Files",
    }

    def _on_hermes_step(self, event: dict[str, Any]) -> None:
        """Broadcast live Hermes step/tool updates & progress bar to UI AND Max (ESP32-S3 LCD)."""
        loop = self.bus.loop or self.ctx.loop
        if loop is None or loop.is_closed():
            return

        kind = str(event.get("kind") or "")
        tool = str(event.get("tool") or "").strip()
        detail = str(event.get("detail") or "").strip()
        step_num = event.get("step")
        pretty_tool = self._TOOL_DISPLAY_LABELS.get(tool, tool.replace("_", " ").title()) if tool else ""

        hud_payload: Optional[dict[str, Any]] = None
        if kind == "run_start":
            self._task_iteration = 0
            self.bus.set_state_threadsafe("THINKING", (detail or "Starting task...")[:56])
            hud_payload = {
                "active": True,
                "iteration": 0,
                "maxIterations": 24,
                "progressPct": 8,
                "title": "Thinking...",
                "emotion": int(EmotionId.FOCUSED),
                "navigate": True,
            }
        elif kind == "orch_plan":
            total_steps = max(1, int(event.get("total_steps") or 1))
            plan_lbl = (detail or f"Plan: {total_steps} steps")[:22]
            self.bus.set_state_threadsafe("THINKING", (detail or plan_lbl)[:56])
            hud_payload = {
                "active": True,
                "iteration": 0,
                "maxIterations": total_steps,
                "progressPct": 12,
                "title": plan_lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "orch_step":
            s_idx = max(1, int(step_num) if isinstance(step_num, int) else 1)
            total_steps = max(s_idx, int(event.get("total_steps") or s_idx))
            pct = min(90, max(14, int(((s_idx - 1) / max(1, total_steps)) * 80) + 14))
            lbl = (detail or f"Step {s_idx}/{total_steps}")[:22]
            self.bus.set_state_threadsafe("THINKING", (detail or lbl)[:56])
            hud_payload = {
                "active": True,
                "iteration": s_idx,
                "maxIterations": total_steps,
                "progressPct": pct,
                "title": lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "orch_review":
            s_idx = max(1, int(step_num) if isinstance(step_num, int) else 1)
            lbl = (detail or f"Checking step {s_idx}")[:22]
            self.bus.set_state_threadsafe("THINKING", (detail or lbl)[:56])
            hud_payload = {
                "active": True,
                "iteration": s_idx,
                "maxIterations": max(s_idx, int(event.get("total_steps") or s_idx)),
                "progressPct": min(94, 25 + s_idx * 15),
                "title": lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "verifying":
            lbl = (detail or "VL checking screen")[:22]
            self.bus.set_state_threadsafe("THINKING", lbl[:56])
            hud_payload = {
                "active": True,
                "iteration": max(1, self._task_iteration),
                "maxIterations": 24,
                "progressPct": 93,
                "title": lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "orch_complete":
            done_ok = bool(event.get("ok"))
            total_steps = max(1, int(event.get("total_steps") or max(1, self._task_iteration)))
            hud_payload = {
                "active": True if done_ok else False,
                "iteration": total_steps,
                "maxIterations": total_steps,
                "progressPct": 100 if done_ok else 0,
                "title": "Verified!" if done_ok else (detail or "Stopped")[:22],
                "emotion": int(EmotionId.HAPPY if done_ok else EmotionId.IDLE),
            }
        elif kind == "tool_start" and tool:
            self._task_iteration = min(24, int(self._task_iteration) + 1)
            pct = min(92, 12 + self._task_iteration * 11)
            lbl = (pretty_tool or tool)[:22]
            self.bus.set_state_threadsafe("TOOL_CALL", (f"{lbl}: {detail}" if detail else lbl)[:56])
            hud_payload = {
                "active": True,
                "iteration": self._task_iteration,
                "maxIterations": 24,
                "progressPct": pct,
                "title": lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "tool_complete" and tool:
            pct = min(94, 15 + self._task_iteration * 11)
            lbl = f"Checked {pretty_tool}"[:22]
            self.bus.set_state_threadsafe("THINKING", lbl[:56])
            hud_payload = {
                "active": True,
                "iteration": max(1, self._task_iteration),
                "maxIterations": 24,
                "progressPct": pct,
                "title": lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "step":
            if isinstance(step_num, int) and step_num > self._task_iteration:
                self._task_iteration = min(24, step_num)
            pct = min(90, 10 + max(1, self._task_iteration) * 10)
            step_lbl = (detail or (f"Thinking #{self._task_iteration}" if self._task_iteration else "Thinking..."))[:22]
            self.bus.set_state_threadsafe("THINKING", step_lbl[:56])
            hud_payload = {
                "active": True,
                "iteration": max(1, self._task_iteration),
                "maxIterations": 24,
                "progressPct": pct,
                "title": step_lbl,
                "emotion": int(EmotionId.FOCUSED),
            }
        elif kind == "run_end":
            done_ok = detail.lower().startswith("completed")
            hud_payload = {
                "active": False,
                "iteration": max(1, self._task_iteration),
                "maxIterations": 24,
                "progressPct": 100 if done_ok else 0,
                "title": "Done!" if done_ok else "Stopped",
                "emotion": int(EmotionId.HAPPY if done_ok else EmotionId.IDLE),
            }
            if self._route_task is None and self._speak_task is None:
                self.bus.set_state_threadsafe("IDLE", "Ready")

        payload = {"type": "hermes_step", **event}
        ui_progress = {"type": "task_progress", **hud_payload} if hud_payload is not None else None
        now_m = time.monotonic()
        should_send_esp = bool(
            hud_payload is not None
            and (
                kind in ("run_start", "run_end", "tool_start", "orch_plan", "orch_step", "orch_complete", "verifying")
                or (now_m - self._last_task_hud_ts) >= 0.30
            )
        )
        if should_send_esp:
            self._last_task_hud_ts = now_m

        async def _dispatch() -> None:
            await self.bus.broadcast_ui(payload)
            if ui_progress is not None:
                await self.bus.broadcast_ui(ui_progress)
            if should_send_esp and hud_payload is not None:
                await self.send_esp32_rpc("TASK_PROGRESS_HUD", hud_payload)

        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            loop.create_task(_dispatch())
        else:
            asyncio.run_coroutine_threadsafe(_dispatch(), loop)

    async def _on_bus_weather_update(self, msg: dict[str, Any]) -> None:
        self._latest_weather = {
            "temp": str(msg.get("temp") or "").strip(),
            "city": str(msg.get("city") or "").strip(),
            "desc": str(msg.get("desc") or "").strip(),
        }
        await self.send_clock_sync()

    async def send_clock_sync(self) -> bool:
        """Push exact local PC unix time, timezone offset, and Open-Meteo weather to ESP32."""
        now_local = datetime.datetime.now().astimezone()
        utc_off = now_local.utcoffset()
        tz_offset = int(round(utc_off.total_seconds())) if utc_off is not None else 0
        payload: dict[str, Any] = {
            "unixSec": int(time.time()),
            "tzOffsetSec": tz_offset,
            "dateLabel": now_local.strftime("%a %b %d"),
        }
        raw_temp = str(self._latest_weather.get("temp") or "")
        m_temp = re.search(r"-?\d+", raw_temp)
        if m_temp:
            payload["temperatureC"] = int(m_temp.group(0))
        city = str(self._latest_weather.get("city") or "").strip()
        if city:
            payload["city"] = city[:32]
        desc = str(self._latest_weather.get("desc") or "").strip().lower()
        if desc:
            payload["weatherCondition"] = desc[:24]
        self._last_clock_sync_ts = time.monotonic()
        return await self.send_esp32_rpc("clock_sync", payload)

    async def _forward_control_to_outbound_ws(self, frame_type: int, payload_obj: Any) -> None:
        """Forward control frames (e.g. TOUCH_2FA_CHALLENGE) over outbound ESP32 WS connection."""
        ws = self._esp32_ws_client
        if ws is None:
            if (
                frame_type == FrameType.TOUCH_2FA_CHALLENGE
                and self.bus.esp32_authenticated_count == 0
                and not self.bus.ble_relay_connected
            ):
                logger.warning(
                    "TOUCH_2FA_CHALLENGE emitted, but neither ESP32-S3 Wi-Fi WS nor WebBLE relay is currently connected (Dynamic Island only)."
                )
            return
        self._ws_seq = (self._ws_seq + 1) & 0xFFFF
        frame = encode_control_frame(frame_type, payload_obj, seq_id=self._ws_seq)
        try:
            await ws.send(frame)
            if frame_type == FrameType.TOUCH_2FA_CHALLENGE:
                cid = payload_obj.get("challengeId", "") if isinstance(payload_obj, dict) else ""
                logger.info("Forwarded TOUCH_2FA_CHALLENGE %s to Max (ESP32-S3 WS).", cid)
        except Exception as exc:
            logger.debug("Outbound ESP32 control send failed: %s", exc)
            if self._esp32_ws_client is ws:
                self._esp32_ws_client = None
                self._esp32_ws_authenticated = False
                self._on_esp32_link_changed(False, "wifi_outbound")

    def _on_ble_relay_rpc_res(self, res_obj: dict[str, Any]) -> None:
        res_call_id = str(res_obj.get("callId") or "")
        fut = self._pending_rpc_futures.get(res_call_id)
        if fut is not None and not fut.done():
            fut.set_result(bool(res_obj.get("success", False)))

    async def send_esp32_rpc(self, method: str, params: dict[str, Any], *, wait_ack: Optional[bool] = None) -> bool:
        """Send an authenticated/harness RPC over Wi-Fi WS (:8443) or desktop WebBLE relay to ESP32."""
        if wait_ack is None:
            # Real-time UI/HUD updates are fire-and-forget so wake/task/speech never stalls 1.5s
            wait_ack = method not in ("voice.listen_start", "voice.state", "TASK_PROGRESS_HUD", "telemetry_sync")
        call_id = f"pc_{int(time.time() * 1000)}_{self._ws_seq & 0xFFFF}"
        self._ws_seq = (self._ws_seq + 1) & 0xFFFF
        if self.bus.esp32_authenticated_count > 0:
            await self.bus._broadcast_esp32_control(
                FrameType.HARNESS_RPC_REQ,
                {"callId": call_id, "method": method, "params": params},
            )
            return self.bus.esp32_authenticated_count > 0 or self._esp32_ws_client is not None
        if self._esp32_ws_client is not None:
            loop = asyncio.get_running_loop()
            fut: Optional[asyncio.Future[bool]] = None
            if wait_ack and self._ws_recv_active:
                fut = loop.create_future()
                self._pending_rpc_futures[call_id] = fut
            try:
                await self._esp32_ws_client.send(
                    encode_control_frame(
                        FrameType.HARNESS_RPC_REQ,
                        {"callId": call_id, "method": method, "params": params},
                        seq_id=self._ws_seq,
                    )
                )
                if fut is not None:
                    return await asyncio.wait_for(fut, timeout=1.5)
                return True
            except asyncio.TimeoutError:
                return False
            except Exception:
                self._esp32_ws_client = None
                self._esp32_ws_authenticated = False
                self._on_esp32_link_changed(False, "wifi_outbound")
                return False
            finally:
                self._pending_rpc_futures.pop(call_id, None)
        if self.bus.ble_relay_connected:
            # Keep BLE bandwidth dedicated to voice packets while TTS audio is streaming
            if method == "telemetry_sync" and self._is_ble_audio_streaming:
                return False
            frame = encode_control_frame(
                FrameType.HARNESS_RPC_REQ,
                {"callId": call_id, "method": method, "params": params},
                seq_id=self._ws_seq,
            )
            loop = asyncio.get_running_loop()
            fut_ble: Optional[asyncio.Future[bool]] = None
            if wait_ack:
                fut_ble = loop.create_future()
                self._pending_rpc_futures[call_id] = fut_ble
            try:
                sent = await self.bus.send_ble_relay_frame(frame, prefer_no_response=False)
                if not sent:
                    return False
                if fut_ble is not None:
                    return await asyncio.wait_for(fut_ble, timeout=2.0)
                return True
            except asyncio.TimeoutError:
                return False
            finally:
                self._pending_rpc_futures.pop(call_id, None)
        return False

    def _load_or_create_ed25519_identity(self) -> tuple[Ed25519PrivateKey, str, str]:
        """Load or generate a persistent Ed25519 identity keypair for ESP32 WS mutual auth."""
        if self._identity_path.is_file():
            try:
                data = json.loads(self._identity_path.read_text(encoding="utf-8"))
                seed_hex = str(data.get("privateSeedHex") or "").strip()
                dev_id = str(data.get("deviceId") or "").strip()
                if len(seed_hex) == 64:
                    priv = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(seed_hex))
                    pub_hex = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
                    if not dev_id:
                        dev_id = f"lobo-pc-bridge-{pub_hex[:12]}"
                    return priv, dev_id, pub_hex
            except Exception as exc:
                logger.warning("Failed to load PC bridge Ed25519 identity; regenerating: %s", exc)

        priv = Ed25519PrivateKey.generate()
        seed_hex = priv.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex()
        pub_hex = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        dev_id = f"lobo-pc-bridge-{pub_hex[:12]}"
        try:
            self._identity_path.parent.mkdir(parents=True, exist_ok=True)
            self._identity_path.write_text(
                json.dumps(
                    {
                        "deviceId": dev_id,
                        "ed25519PublicKeyHex": pub_hex,
                        "privateSeedHex": seed_hex,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            try:
                os.chmod(self._identity_path, 0o600)
            except OSError:
                pass
        except OSError as exc:
            logger.debug("Could not persist PC bridge identity file: %s", exc)
        return priv, dev_id, pub_hex

    def _sign_esp32_handshake_challenge(self, peer_device_id: str, nonce: str) -> str:
        """Sign ESP32 HELLO_HANDSHAKE challenge: '<espDeviceId>|<nonce>|<pcDeviceId>|<pcPubHex>'."""
        msg = f"{peer_device_id}|{nonce}|{self._bridge_device_id}|{self._bridge_pub_hex}".encode("utf-8")
        return self._ed25519_private_key.sign(msg).hex()

    def _build_hello_handshake_payload(
        self, *, peer_device_id: str = "", auth_challenge_nonce: str = ""
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "deviceId": self._bridge_device_id,
            "firmwareVersion": "1.0.0",
            "psramFreeBytes": 0,
            "sdCardCapacityBytes": 0,
            "sdCardFreeBytes": 0,
            "ed25519PublicKeyHex": self._bridge_pub_hex,
            "capabilities": ["faster_whisper", "kokoro_tts", "dynamic_island"],
        }
        if auth_challenge_nonce:
            payload["authChallengeNonce"] = auth_challenge_nonce
            payload["authSignatureHex"] = self._sign_esp32_handshake_challenge(
                peer_device_id, auth_challenge_nonce
            )
        return payload

    @staticmethod
    def _get_local_lan_ip(peer_ip: str = "8.8.8.8") -> str:
        """Resolve the PC's outbound LAN IPv4 address reaching peer_ip (never returns peer_ip)."""
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.connect((peer_ip, 80))
                local_ip = str(sock.getsockname()[0] or "").strip()
                if local_ip and not local_ip.startswith("127.") and local_ip != peer_ip:
                    return local_ip
            finally:
                sock.close()
        except OSError:
            pass
        return "127.0.0.1"

    async def _maintain_esp32_ws_client(self) -> None:
        """Auto-connect outbound WS client to ESP32 (:8443/ws) when discovered on LAN."""
        import websockets

        seq = 1
        backoff_sec = 3.0
        last_reject_warn_ts = 0.0
        last_discover_ts = 0.0
        while not self._stop_requested:
            esp_ip = self.udp_engine.esp32_ip if self.udp_engine else None
            if not esp_ip and self.udp_engine is not None and self.bus.esp32_authenticated_count == 0:
                now_d = time.monotonic()
                if (now_d - last_discover_ts) >= 5.0:
                    last_discover_ts = now_d
                    found_ip = await asyncio.to_thread(self.udp_engine.discover_and_pin)
                    if found_ip:
                        esp_ip = found_ip
            if not esp_ip or self.bus.esp32_authenticated_count > 0:
                await asyncio.sleep(2.0)
                continue

            ws_url = f"ws://{esp_ip}:8443/ws"
            t_open = time.monotonic()
            handshake_authenticated = False
            sent_signed_hello = False
            end_reason = ""
            try:
                async with websockets.connect(ws_url, open_timeout=2.5, close_timeout=1.0) as ws:
                    self._esp32_ws_client = ws
                    logger.debug("Opened TCP/WS to ESP32-S3 at %s; awaiting Ed25519 challenge...", ws_url)
                    # Wait briefly for ESP32's initial HELLO_HANDSHAKE challenge; if none arrives, initiate HELLO
                    try:
                        first_raw = await asyncio.wait_for(ws.recv(), timeout=1.0)
                        pending_first: Optional[bytes] = (
                            bytes(first_raw) if isinstance(first_raw, (bytes, bytearray)) else None
                        )
                    except asyncio.TimeoutError:
                        pending_first = None
                        seq = (seq + 1) & 0xFFFF
                        await ws.send(
                            encode_control_frame(
                                FrameType.HELLO_HANDSHAKE,
                                self._build_hello_handshake_payload(),
                                seq_id=seq,
                            )
                        )

                    self._ws_recv_active = True

                    async def _finish_authenticated_session() -> None:
                        nonlocal seq, handshake_authenticated, backoff_sec
                        if handshake_authenticated:
                            return
                        handshake_authenticated = True
                        self._esp32_ws_authenticated = True
                        self._on_esp32_link_changed(True, "wifi_outbound")
                        backoff_sec = 3.0
                        pc_lan_ip = self._get_local_lan_ip(esp_ip)
                        logger.info(
                            "Authenticated outbound WebSocket to ESP32-S3 at %s (pc=%s, pub=%s...)",
                            ws_url,
                            pc_lan_ip,
                            self._bridge_pub_hex[:12],
                        )
                        seq = (seq + 1) & 0xFFFF
                        await ws.send(
                            encode_control_frame(
                                FrameType.MODE_TRANSITION,
                                {
                                    "targetMode": int(RobotMode.AGENTIC_CONNECTED),
                                    "companionHost": pc_lan_ip,
                                    "companionPort": 8443,
                                    "transitionReason": "PC_VOICE_BRIDGE_READY",
                                },
                                seq_id=seq,
                            )
                        )
                        await self.bus.broadcast_ui({"type": "esp32_status", "connected": True, "esp32Ip": esp_ip})
                        asyncio.create_task(self.send_clock_sync())
                        use_robot_mic = self.mic_source == "esp32"
                        asyncio.create_task(
                            self.send_esp32_rpc(
                                "robot.setHardwareSettings",
                                {
                                    "remoteWakeMode": use_robot_mic,
                                    "micSource": "ROBOT" if use_robot_mic else "HOST",
                                    "silent": True,
                                },
                            )
                        )
                        if self._pending_esp32_replies and not self._stop_requested:
                            queued = list(self._pending_esp32_replies)
                            self._pending_esp32_replies.clear()
                            for q_text, q_emo in queued[-2:]:
                                asyncio.create_task(
                                    self._speak_text(q_text, emotion_id=q_emo, epoch=self._turn_epoch)
                                )

                    async def _process_ws_raw(raw_bytes: bytes) -> None:
                        nonlocal seq, sent_signed_hello
                        try:
                            frame = decode_frame(raw_bytes)
                        except Exception:
                            return
                        if frame.header.frame_type == FrameType.HARNESS_RPC_RES:
                            try:
                                try:
                                    res_obj = decode_msgpack(frame.payload)
                                except Exception:
                                    res_obj = json.loads(frame.payload.decode("utf-8"))
                                res_call_id = str(res_obj.get("callId") or "")
                                fut = self._pending_rpc_futures.get(res_call_id)
                                if fut is not None and not fut.done():
                                    fut.set_result(bool(res_obj.get("success", False)))
                            except Exception:
                                pass
                        elif frame.header.frame_type == FrameType.HEARTBEAT_PING:
                            if not handshake_authenticated:
                                await _finish_authenticated_session()
                            await ws.send(
                                encode_control_frame(
                                    FrameType.HEARTBEAT_PONG,
                                    {
                                        "timestampUs": int(time.time() * 1_000_000),
                                        "batteryPercent": 100,
                                        "wifiRssi": 0,
                                    },
                                    seq_id=frame.header.seq_id,
                                )
                            )
                        elif frame.header.frame_type == FrameType.TOUCH_2FA_RESPONSE:
                            await self.bus.process_external_touch_2fa_response(frame)
                        elif frame.header.frame_type == FrameType.HELLO_HANDSHAKE:
                            try:
                                peer_hello = decode_msgpack(frame.payload) if frame.payload else {}
                            except Exception:
                                try:
                                    peer_hello = json.loads(frame.payload.decode("utf-8"))
                                except Exception:
                                    peer_hello = {}
                            if not isinstance(peer_hello, dict):
                                peer_hello = {}
                            esp_dev_id = str(peer_hello.get("deviceId") or "")
                            nonce = str(peer_hello.get("authChallengeNonce") or "")
                            if nonce and not sent_signed_hello:
                                sent_signed_hello = True
                                seq = (seq + 1) & 0xFFFF
                                await ws.send(
                                    encode_control_frame(
                                        FrameType.HELLO_HANDSHAKE,
                                        self._build_hello_handshake_payload(
                                            peer_device_id=esp_dev_id,
                                            auth_challenge_nonce=nonce,
                                        ),
                                        seq_id=seq,
                                    )
                                )
                            elif sent_signed_hello and not nonce:
                                await _finish_authenticated_session()

                    if pending_first is not None:
                        await _process_ws_raw(pending_first)

                    async for raw in ws:
                        if not isinstance(raw, (bytes, bytearray)):
                            continue
                        await _process_ws_raw(bytes(raw))
            except Exception as exc:
                end_reason = str(exc)
            finally:
                self._ws_recv_active = False
                for fut in self._pending_rpc_futures.values():
                    if not fut.done():
                        fut.set_result(False)
                self._pending_rpc_futures.clear()
                self._esp32_ws_client = None
                self._esp32_ws_authenticated = False
                self._on_esp32_link_changed(False, "wifi_outbound")

            elapsed = time.monotonic() - t_open
            now_m = time.monotonic()
            if not handshake_authenticated:
                if (now_m - last_reject_warn_ts) >= 15.0:
                    last_reject_warn_ts = now_m
                    logger.warning(
                        "ESP32-S3 WS auth/connect failed (%s after %.1fs, pub=%s...): %s "
                        "(ensure firmware trusts PC bridge pubkey in hostKeys; backing off %.0fs)",
                        ws_url,
                        elapsed,
                        self._bridge_pub_hex[:12],
                        end_reason or "closed before auth ack",
                        backoff_sec,
                    )
                backoff_sec = min(30.0, backoff_sec * 2.0)
            else:
                logger.info("ESP32-S3 WS session ended (%s after %.1fs): %s", ws_url, elapsed, end_reason or "closed")
                await self.bus.broadcast_ui({"type": "esp32_status", "connected": False, "esp32Ip": esp_ip})
                backoff_sec = 3.0
            await asyncio.sleep(backoff_sec)

    async def _speak_text(
        self,
        text: str,
        *,
        emotion_id: int = 5,
        epoch: int,
        expect_reply: bool = False,
        navigate_home: bool = True,
    ) -> None:
        clean = sanitize_for_speech(text)
        if not clean or not self.udp_engine or not self.tts:
            return
        if epoch != self._turn_epoch or self.udp_engine.is_cancelled():
            return

        await self.bus.broadcast_ui({"type": "reply", "text": clean})
        await self.bus.set_state("SPEAKING", clean[:56])

        raw_lang = (getattr(self.ctx, "language", "") or os.getenv("KOKORO_LANG", "en-us")).strip().lower()
        if raw_lang in ("hi", "hi-in", "hindi"):
            lang = "hi"
        elif raw_lang in ("te", "te-in", "telugu"):
            lang = "te"
        else:
            lang = raw_lang or "en-us"
        # Split multi-sentence replies (incl. Hindi/Devanagari danda '।') so chunk 1 plays fast
        if len(clean) > 70:
            raw_parts = [p.strip() for p in re.split(r"(?<=[.!?।])\s+", clean) if p.strip()]
            sentences = raw_parts if len(raw_parts) >= 2 else [clean]
        else:
            sentences = [clean]

        speaker_mode = os.getenv("PC_LOCAL_SPEAKER", "auto").strip().lower()
        esp_reachable = bool(
            (self.udp_engine and self._udp_recently_reachable())
            or self.bus.esp32_authenticated_count > 0
            or self._esp32_ws_authenticated
            or self.bus.ble_relay_connected
        )
        should_play_local = bool(
            self.tts.playback_enabled
            and (speaker_mode == "1" or (speaker_mode != "0" and not esp_reachable))
        )

        def _gtts_synth_pcm24k(txt: str, gtts_lang: str) -> tuple[Any, int]:
            import av  # type: ignore
            from gtts import gTTS  # type: ignore

            mp3_buf = io.BytesIO()
            gTTS(txt, lang=gtts_lang).write_to_fp(mp3_buf)
            mp3_buf.seek(0)
            container = av.open(mp3_buf, format="mp3")
            resampler = av.AudioResampler(format="flt", layout="mono", rate=24000)
            chunks = [
                rf.to_ndarray().reshape(-1)
                for fr in container.decode(audio=0)
                for rf in resampler.resample(fr)
            ]
            if not chunks:
                raise RuntimeError("gTTS returned empty audio")
            return np.concatenate(chunks).astype(np.float32), 24000

        async def _synth_chunk(chunk_text: str) -> tuple[Any, int, float]:
            ts0 = time.monotonic()
            self._is_synthesizing_tts = True
            try:
                if lang == "te":
                    try:
                        s_f32, s_sr = await asyncio.to_thread(_gtts_synth_pcm24k, chunk_text, "te")
                        return s_f32, s_sr, round((time.monotonic() - ts0) * 1000.0, 1)
                    except Exception as exc:
                        logger.warning("Telugu gTTS failed (%s); falling back to Kokoro en-us", exc)
                if lang == "hi":
                    try:
                        s_f32, s_sr = await asyncio.to_thread(
                            self.tts.synthesize,
                            chunk_text,
                            voice="hf_alpha",
                            speed=self.voice_speed,
                            lang="hi",
                        )
                        if len(s_f32) > 0:
                            return s_f32, s_sr, round((time.monotonic() - ts0) * 1000.0, 1)
                    except Exception as exc:
                        logger.warning("Kokoro Hindi failed (%s); falling back to gTTS hi", exc)
                    s_f32, s_sr = await asyncio.to_thread(_gtts_synth_pcm24k, chunk_text, "hi")
                    return s_f32, s_sr, round((time.monotonic() - ts0) * 1000.0, 1)

                s_f32, s_sr = await asyncio.to_thread(
                    self.tts.synthesize,
                    chunk_text,
                    voice=self.kokoro_voice,
                    speed=self.voice_speed,
                    lang=("en-us" if lang == "te" else lang),
                )
                return s_f32, s_sr, round((time.monotonic() - ts0) * 1000.0, 1)
            finally:
                self._is_synthesizing_tts = False

        async def _stream_ws_paced(
            payloads_iter: Any,
            send_one: Any,
            still_ok: Any,
            *,
            preburst: int = 8,
            frame_interval_s: float = 0.020,
        ) -> None:
            """Pre-burst jitter cushion + monotonic deadline pacing with 1ms Windows timer."""
            assert self.udp_engine is not None
            winmm = None
            if sys.platform == "win32":
                try:
                    import ctypes

                    winmm = ctypes.windll.winmm
                    winmm.timeBeginPeriod(1)
                except Exception:
                    winmm = None
            try:
                t_start: Optional[float] = None
                for p_idx, payload in enumerate(payloads_iter):
                    if epoch != self._turn_epoch or self.udp_engine.is_cancelled() or not still_ok():
                        break
                    await send_one(payload)
                    if p_idx == preburst - 1:
                        t_start = time.monotonic()
                    elif p_idx >= preburst and t_start is not None:
                        target_t = t_start + (p_idx - (preburst - 1)) * frame_interval_s
                        delay_s = target_t - time.monotonic()
                        if delay_s > 0.002:
                            await asyncio.sleep(delay_s)
            finally:
                if winmm is not None:
                    try:
                        winmm.timeEndPeriod(1)
                    except Exception:
                        pass

        async def _stream_esp(pcm_bytes: bytes) -> None:
            assert self.udp_engine is not None
            if self._udp_recently_reachable():
                await self.udp_engine.stream_pcm16_to_esp32(pcm_bytes, emotion_id=emotion_id)
            elif self.bus.esp32_authenticated_count > 0:
                await _stream_ws_paced(
                    iter_esp32_audio_downlink_payloads(pcm_bytes, emotion_id=emotion_id),
                    self.bus.send_esp32_audio_downlink,
                    lambda: self.bus.esp32_authenticated_count > 0,
                )
            elif self._esp32_ws_authenticated and self._esp32_ws_client is not None:
                ws = self._esp32_ws_client

                async def _send_outbound(payload: bytes) -> None:
                    self._ws_seq = (self._ws_seq + 1) & 0xFFFF
                    await ws.send(encode_frame(FrameType.AUDIO_DOWNLINK_FRAME, payload, seq_id=self._ws_seq))

                await _stream_ws_paced(
                    iter_esp32_audio_downlink_payloads(pcm_bytes, emotion_id=emotion_id),
                    _send_outbound,
                    lambda: self._esp32_ws_client is ws,
                )
            elif self.bus.ble_relay_connected:
                # 8 kHz 4-bit IMA ADPCM fits one 32ms frame into a single 156B BLE packet (~4.8 KB/s)
                ble_payloads = iter_ima_adpcm_8k_downlink_payloads(pcm_bytes, emotion_id=emotion_id)
                self._is_ble_audio_streaming = True
                try:
                    async def _send_ble(payload: bytes) -> None:
                        self._ws_seq = (self._ws_seq + 1) & 0xFFFF
                        frame = encode_frame(FrameType.AUDIO_DOWNLINK_FRAME, payload, seq_id=self._ws_seq)
                        await self.bus.send_ble_relay_frame(frame, prefer_no_response=True)

                    await _stream_ws_paced(
                        ble_payloads,
                        _send_ble,
                        lambda: self.bus.ble_relay_connected,
                        preburst=4,
                        frame_interval_s=0.031,
                    )
                finally:
                    self._is_ble_audio_streaming = False

        total_synth_ms = 0.0
        next_task: Optional[asyncio.Task[tuple[Any, int, float]]] = asyncio.create_task(_synth_chunk(sentences[0]))
        try:
            for idx in range(len(sentences)):
                assert next_task is not None
                samples_f32, sr, chunk_ms = await next_task
                total_synth_ms += chunk_ms
                if idx + 1 < len(sentences) and epoch == self._turn_epoch and not self.udp_engine.is_cancelled():
                    next_task = asyncio.create_task(_synth_chunk(sentences[idx + 1]))
                else:
                    next_task = None
                if len(samples_f32) == 0 or epoch != self._turn_epoch or self.udp_engine.is_cancelled():
                    break
                pcm16 = resample_to_16khz_pcm16(samples_f32, sr)
                if idx == 0:
                    # Transition Max Lobo to SPEAKING right when audio PCM is ready so animation & sound start in lockstep.
                    # Keep the active widget page (clock, focus timer, monitor, notes, etc.) when an ESP32 screen command just ran.
                    await self.send_esp32_rpc(
                        "voice.state",
                        {"state": "SPEAKING", "detail": clean[:32], "navigate": bool(navigate_home)},
                    )
                    first_audio_ms = (
                        round((time.monotonic() - self._current_turn_start_ts) * 1000.0, 1)
                        if self._current_turn_start_ts > 0.0
                        else chunk_ms
                    )
                    turn_metrics = {
                        "type": "turn_metrics",
                        "epoch": epoch,
                        "route": getattr(self.router, "last_route", ""),
                        "routeMs": self._current_route_ms,
                        "ttsSynthMs": chunk_ms,
                        "firstAudioMs": first_audio_ms,
                        "lang": raw_lang or "en-us",
                        "chunks": len(sentences),
                        "ts": round(time.time(), 3),
                    }
                    self._last_turn_metrics = turn_metrics
                    await self.bus.broadcast_ui(turn_metrics)
                    logger.info(
                        "Turn metrics: route=%s routeMs=%.1f ttsSynthMs=%.1f firstAudioMs=%.1f lang=%s chunks=%d",
                        turn_metrics["route"],
                        turn_metrics["routeMs"],
                        turn_metrics["ttsSynthMs"],
                        turn_metrics["firstAudioMs"],
                        turn_metrics["lang"],
                        len(sentences),
                    )
                    if os.getenv("LOBO_LOG_TURN_METRICS", "0").strip().lower() in ("1", "true", "yes"):
                        try:
                            metrics_path = REPO_ROOT / "storage" / "bench" / "turn_latency.jsonl"
                            metrics_path.parent.mkdir(parents=True, exist_ok=True)
                            with metrics_path.open("a", encoding="utf-8") as mf:
                                mf.write(json.dumps(turn_metrics) + "\n")
                        except OSError:
                            pass
                if should_play_local:
                    self._is_speaking_local = True
                    try:
                        await asyncio.gather(
                            asyncio.to_thread(self.tts.play_blocking, samples_f32, sr),
                            _stream_esp(pcm16),
                        )
                    finally:
                        self._is_speaking_local = False
                        self._local_speak_cooldown_until = time.monotonic() + 0.65
                        if self.desktop_mic_engine is not None:
                            self.desktop_mic_engine._reset_vad_flag = True
                else:
                    await _stream_esp(pcm16)
        finally:
            if next_task is not None and not next_task.done():
                next_task.cancel()

        cancelled = bool(
            (self.udp_engine and self.udp_engine.is_cancelled())
            or (self.desktop_mic_engine and self.desktop_mic_engine.is_cancelled())
        )
        if epoch == self._turn_epoch and not cancelled:
            follow_up_always = os.getenv("LOBO_FOLLOW_UP_AFTER_SPEECH", "0").strip().lower() in ("1", "true", "yes")
            if expect_reply:
                if esp_reachable and not should_play_local:
                    await asyncio.sleep(0.18)
                use_host_mic = self.desktop_mic_engine is not None and self.mic_source != "esp32"
                if use_host_mic and self.desktop_mic_engine is not None:
                    self.desktop_mic_engine.clear_cancel()
                    self.desktop_mic_engine.enter_command_mode(static_window_sec=6.0, preserve_speech=False)
                elif self.udp_engine:
                    self.udp_engine.clear_cancel()
                    self.udp_engine.enter_command_mode(static_window_sec=6.0)
                await self.send_esp32_rpc(
                    "voice.listen_start",
                    {"silenceGapMs": 6000, "navigate": True, "useHostMic": use_host_mic},
                )
                await self.bus.set_state("LISTENING", "Listening for your answer...")
                self._cancel_listen_watchdog()
                self._listen_watchdog_task = asyncio.create_task(self._watch_listen_timeout(epoch))
            else:
                if follow_up_always:
                    if self.desktop_mic_engine:
                        self.desktop_mic_engine.mark_conversation_active()
                    if self.udp_engine:
                        self.udp_engine.mark_conversation_active()
                await self.send_esp32_rpc("voice.state", {"state": "IDLE", "detail": ""})
                await self.bus.set_state("IDLE", "Ready")

    def _cancel_listen_watchdog(self) -> None:
        if self._listen_watchdog_task and not self._listen_watchdog_task.done():
            self._listen_watchdog_task.cancel()
        self._listen_watchdog_task = None

    async def _watch_listen_timeout(self, epoch: int, timeout_sec: float = 19.5) -> None:
        try:
            await asyncio.sleep(timeout_sec)
        except asyncio.CancelledError:
            return
        if epoch != self._turn_epoch:
            return
        if self._route_task and not self._route_task.done():
            return
        if self._speak_task and not self._speak_task.done():
            return
        if self.desktop_mic_engine:
            self.desktop_mic_engine.exit_command_mode()
        if self.udp_engine:
            self.udp_engine.exit_command_mode()
        await self.send_esp32_rpc("voice.state", {"state": "IDLE", "detail": ""})
        await self.bus.set_state("IDLE", "Ready")

    async def _on_barge_in(self) -> None:
        logger.info("Barge-in triggered: halting LLM wait & TTS playback immediately")
        self._turn_epoch += 1
        self._cancel_listen_watchdog()
        if self._route_cancel_event is not None:
            self._route_cancel_event.set()
        if hasattr(self.router, "cancel_hermes"):
            self.router.cancel_hermes(reason="Barge-in triggered by user")
        if self._route_task and not self._route_task.done():
            self._route_task.cancel()
        if self._speak_task and not self._speak_task.done():
            self._speak_task.cancel()
        try:
            import sounddevice as _sd  # type: ignore

            _sd.stop()
        except Exception:
            pass
        await self.send_esp32_rpc("voice.interrupt", {"enterListening": True})
        await self.bus.set_state("LISTENING", "Listening...")

    async def _on_command_timeout(self) -> None:
        self._cancel_listen_watchdog()
        if self._route_task and not self._route_task.done():
            return
        if self._speak_task and not self._speak_task.done():
            return
        await self.send_esp32_rpc("voice.state", {"state": "IDLE", "detail": ""})
        await self.bus.set_state("IDLE", "Ready")

    async def _on_wake_only(self) -> None:
        self._turn_epoch += 1
        my_epoch = self._turn_epoch
        self._cancel_listen_watchdog()
        if self._route_cancel_event is not None:
            self._route_cancel_event.set()
        if hasattr(self.router, "cancel_hermes"):
            self.router.cancel_hermes(reason="Wake word triggered")
        if self._route_task and not self._route_task.done():
            self._route_task.cancel()
        speak_active = bool(self._speak_task and not self._speak_task.done())
        was_speaking = bool(
            self._is_speaking_local
            or (self.udp_engine and self.udp_engine.is_speaking_to_esp)
            or speak_active
        )
        if speak_active and self._speak_task is not None:
            self._speak_task.cancel()
        if was_speaking and self.udp_engine:
            self.udp_engine.send_interrupt(enter_listening=True)
        async with self._speak_lock:
            if my_epoch != self._turn_epoch:
                return
            use_host_mic = self.desktop_mic_engine is not None and self.mic_source != "esp32"
            if use_host_mic and self.desktop_mic_engine is not None:
                self.desktop_mic_engine.clear_cancel()
                self.desktop_mic_engine.enter_command_mode(
                    static_window_sec=6.0,
                    preserve_speech=not was_speaking,
                )
            if self.udp_engine:
                self.udp_engine.clear_cancel()
                if not use_host_mic:
                    self.udp_engine.enter_command_mode(static_window_sec=6.0)
            await self.send_esp32_rpc(
                "voice.listen_start",
                {"silenceGapMs": 6000, "navigate": True, "useHostMic": use_host_mic},
            )
            await self.bus.set_state("LISTENING", "Listening for command (6.0s)...")
            self._listen_watchdog_task = asyncio.create_task(self._watch_listen_timeout(my_epoch))

    def _udp_recently_reachable(self) -> bool:
        eng = self.udp_engine
        if not eng:
            return False
        fn = getattr(eng, "is_recently_reachable", None)
        if callable(fn):
            return bool(fn())
        return bool(getattr(eng, "esp32_ip", None))

    def _is_esp32_linked(self) -> bool:
        return bool(
            self.bus.esp32_authenticated_count > 0
            or self._esp32_ws_authenticated
            or self.bus.ble_relay_connected
        )

    @staticmethod
    def _expected_session_passkey() -> str:
        raw = os.getenv("LOBO_SESSION_PASSKEY")
        return raw.strip() if (raw is not None and raw.strip()) else "1234"

    def _on_esp32_link_changed(self, connected: bool, source: str = "") -> None:
        now_linked = self._is_esp32_linked() or bool(connected and source in ("wifi_inbound", "wifi_outbound", "ble_relay"))
        if source in ("wifi_inbound", "wifi_outbound", "ble_relay") and not connected:
            now_linked = self._is_esp32_linked()
        was_linked = self._last_esp32_linked
        self._last_esp32_linked = now_linked
        # Re-lock on any fresh connect (False -> True) OR full disconnect (True -> False)
        if connected or not now_linked:
            if was_linked != now_linked or connected:
                self._passkey_unlocked = False
                self._passkey_attempts = 0
                if not now_linked and self._passkey_pending and self._passkey_event is not None:
                    self._passkey_cancelled = True
                    self._passkey_event.set()
                logger.info(
                    "Session passkey gate re-locked (source=%s, esp32_linked=%s)",
                    source or "unknown",
                    now_linked,
                )

    async def _on_passkey_submit(self, raw_passkey: str, sender: Any = None) -> None:
        if not self._passkey_pending or self._passkey_event is None:
            return
        if raw_passkey == "__cancel__":
            self._passkey_cancelled = True
            self._passkey_event.set()
            await self.bus.broadcast_ui({"type": "passkey_resolved", "ok": False, "cancelled": True, "unlocked": False})
            return
        import hmac as _hmac

        expected = self._expected_session_passkey()
        entered = str(raw_passkey or "").strip()
        if entered and _hmac.compare_digest(entered.encode("utf-8"), expected.encode("utf-8")):
            self._passkey_unlocked = True
            self._passkey_attempts = 0
            self._passkey_cancelled = False
            self._passkey_event.set()
            logger.info("Session passkey unlocked for current Max Lobo connection.")
            await self.bus.broadcast_ui({"type": "passkey_resolved", "ok": True, "unlocked": True})
            return

        self._passkey_attempts += 1
        attempts_left = max(0, 3 - self._passkey_attempts)
        if attempts_left <= 0:
            self._passkey_cancelled = True
            self._passkey_event.set()
            await self.bus.broadcast_ui({
                "type": "passkey_resolved",
                "ok": False,
                "unlocked": False,
                "error": "Too many wrong passkey attempts.",
            })
        else:
            await self.bus.broadcast_ui({
                "type": "passkey_status",
                "ok": False,
                "attemptsLeft": attempts_left,
                "error": f"Wrong passkey ({attempts_left} attempt{'s' if attempts_left != 1 else ''} left).",
            })

    async def _ensure_session_passkey(self, my_epoch: int, cancel_ev: threading.Event, timeout_sec: float = 60.0) -> bool:
        if self._passkey_unlocked or not self._is_esp32_linked():
            return True
        ev = asyncio.Event()
        self._passkey_event = ev
        self._passkey_pending = True
        self._passkey_cancelled = False
        self._passkey_attempts = 0
        await self.bus.broadcast_ui({
            "type": "passkey_challenge",
            "prompt": "Enter desktop passkey to unlock Max Lobo for this session.",
            "timeoutSec": int(timeout_sec),
        })
        await self.bus.set_state("WAITING_PASSKEY", "Enter passkey on desktop to unlock Max")
        deadline = time.monotonic() + max(0.1, float(timeout_sec))
        try:
            while not ev.is_set():
                if cancel_ev.is_set() or my_epoch != self._turn_epoch or self._passkey_cancelled:
                    return False
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    await self.bus.broadcast_ui({
                        "type": "passkey_resolved",
                        "ok": False,
                        "unlocked": False,
                        "error": "Passkey timed out.",
                    })
                    return False
                try:
                    await asyncio.wait_for(ev.wait(), timeout=min(0.25, remaining))
                except asyncio.TimeoutError:
                    continue
        finally:
            self._passkey_pending = False
            self._passkey_event = None
        if cancel_ev.is_set() or my_epoch != self._turn_epoch or self._passkey_cancelled:
            return False
        return self._passkey_unlocked

    async def _on_command(self, text: str) -> None:
        # Ignore duplicate rolling-window/echo re-triggers while the exact same command is actively running
        norm_cmd = re.sub(r"\s+", " ", str(text or "").strip().lower())
        now_m = time.monotonic()
        try:
            dedupe_sec = max(0.0, float(os.getenv("LOBO_CMD_DEDUPE_SEC", "5.0")))
        except Exception:
            dedupe_sec = 5.0
        last_norm = getattr(self, "_last_cmd_norm", "")
        last_ts = float(getattr(self, "_last_cmd_ts", 0.0))
        route_running = self._route_task is not None and not self._route_task.done()
        if norm_cmd and norm_cmd == last_norm and route_running and (now_m - last_ts) < dedupe_sec:
            logger.info("Ignoring duplicate command while active turn is running (dt=%.2fs, len=%d)", now_m - last_ts, len(norm_cmd))
            return
        self._last_cmd_norm = norm_cmd
        self._last_cmd_ts = now_m

        # Immediately supersede any in-flight HTTP route or previous TTS turn without blocking
        self._turn_epoch += 1
        my_epoch = self._turn_epoch
        self._cancel_listen_watchdog()
        if self._route_cancel_event is not None:
            self._route_cancel_event.set()
        if hasattr(self.router, "cancel_hermes"):
            self.router.cancel_hermes(reason="Superseded by new user command")
        if self._route_task and not self._route_task.done():
            self._route_task.cancel()
        if self._speak_task and not self._speak_task.done():
            self._speak_task.cancel()
        if self.desktop_mic_engine:
            self.desktop_mic_engine.clear_cancel()
        if self.udp_engine:
            self.udp_engine.clear_cancel()

        cancel_ev = threading.Event()
        self._route_cancel_event = cancel_ev
        self.ctx.cancel_event = cancel_ev
        self._current_turn_start_ts = time.monotonic()
        self._current_route_ms = 0.0
        if os.getenv("LOBO_DEBUG_TRANSCRIPTS", "0").strip().lower() in ("1", "true", "yes"):
            logger.debug("Processing command text (%d chars): %r", len(text), text[:160])
        else:
            logger.info("Processing command (%d chars, epoch=%d)", len(text), my_epoch)

        await self.bus.broadcast_ui({"type": "transcript", "text": text})
        if self._is_esp32_linked() and not self._passkey_unlocked:
            unlocked = await self._ensure_session_passkey(my_epoch, cancel_ev)
            if not unlocked:
                if my_epoch != self._turn_epoch or cancel_ev.is_set():
                    return
                await self.bus.set_state("IDLE", "Locked — passkey required")
                await self.send_esp32_rpc(
                    "TASK_PROGRESS_HUD",
                    {"active": False, "iteration": 0, "maxIterations": 24, "progressPct": 0, "title": "Locked"},
                )
                return
        await self.bus.set_state("THINKING", text[:56])
        await self.send_esp32_rpc(
            "voice.state",
            {"state": "THINKING", "detail": "", "navigate": True},
        )
        await self.send_esp32_rpc(
            "TASK_PROGRESS_HUD",
            {"active": True, "iteration": 0, "maxIterations": 24, "progressPct": 5, "title": "Thinking...", "emotion": int(EmotionId.FOCUSED)},
        )

        my_route_task = asyncio.create_task(self.router.route(text, cancel_event=cancel_ev))
        self._route_task = my_route_task
        try:
            reply = await my_route_task
            self._current_route_ms = round((time.monotonic() - self._current_turn_start_ts) * 1000.0, 1)
        except asyncio.CancelledError:
            logger.info("Cancelled stale route task cleanly on barge-in")
            await self.send_esp32_rpc(
                "TASK_PROGRESS_HUD",
                {"active": False, "iteration": 0, "maxIterations": 24, "progressPct": 0, "title": "Stopped"},
            )
            return
        except Exception:
            await self.send_esp32_rpc(
                "TASK_PROGRESS_HUD",
                {"active": False, "iteration": 0, "maxIterations": 24, "progressPct": 0, "title": "Failed"},
            )
            raise
        finally:
            if self._route_task is my_route_task:
                self._route_task = None

        if my_epoch != self._turn_epoch or not reply or cancel_ev.is_set():
            await self.send_esp32_rpc(
                "TASK_PROGRESS_HUD",
                {"active": False, "iteration": 0, "maxIterations": 24, "progressPct": 0, "title": "Stopped"},
            )
            return

        # Mark task tracker 100% done (covers fast-path & chat routes that never emit Hermes run_end)
        await self.send_esp32_rpc(
            "TASK_PROGRESS_HUD",
            {"active": False, "iteration": max(1, self._task_iteration), "maxIterations": 24, "progressPct": 100, "title": "Done!", "emotion": int(EmotionId.HAPPY)},
        )

        spoken_emotion = int(getattr(self.router, "last_emotion_id", EmotionId.SPEAKING))
        esp_reachable = bool(
            (self.udp_engine and self._udp_recently_reachable())
            or self.bus.esp32_authenticated_count > 0
            or self._esp32_ws_authenticated
            or self.bus.ble_relay_connected
        )
        if not esp_reachable:
            self._pending_esp32_replies = [*self._pending_esp32_replies[-2:], (reply, spoken_emotion)]

        async with self._speak_lock:
            if my_epoch != self._turn_epoch:
                return
            expect_reply = bool(
                getattr(self.router, "last_needs_clarification", False)
                or reply.rstrip().endswith("?")
            )
            exec_tools = getattr(self.router, "last_executed_tools", None) or []
            keep_esp_screen = any(
                t.get("ok") and str(t.get("tool") or "").startswith(("robot_", "lobo_esp32_control"))
                for t in exec_tools
                if isinstance(t, dict)
            )
            my_speak_task = asyncio.create_task(
                self._speak_text(
                    reply,
                    emotion_id=spoken_emotion,
                    epoch=my_epoch,
                    expect_reply=expect_reply,
                    navigate_home=not keep_esp_screen,
                )
            )
            self._speak_task = my_speak_task
            try:
                await my_speak_task
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.warning("TTS playback failed for turn %d: %s", my_epoch, exc)
            finally:
                # Only clear our own speech handle so newer turns stay cancellable
                if self._speak_task is my_speak_task:
                    self._speak_task = None

    async def _poll_winrt_headless(self) -> None:
        """Lightweight asyncio WinRT SMTC & notification poller when --no-island is used."""
        if sys.platform != "win32":
            return
        try:
            from winsdk.windows.media.control import (  # type: ignore
                GlobalSystemMediaTransportControlsSessionManager,
                GlobalSystemMediaTransportControlsSessionPlaybackStatus,
            )

            mgr = await GlobalSystemMediaTransportControlsSessionManager.request_async()
        except Exception as exc:
            logger.warning("Headless WinRT SMTC unavailable: %s", exc)
            return

        while not self._stop_requested:
            try:
                sess = mgr.get_current_session()
                if sess is None:
                    self._latest_media = {"title": "", "artist": "", "pos": 0.0, "dur": 0.0, "playing": False}
                else:
                    pb = sess.get_playback_info()
                    playing = (
                        pb is not None
                        and pb.playback_status == GlobalSystemMediaTransportControlsSessionPlaybackStatus.PLAYING
                    )
                    props = await sess.try_get_media_properties_async()
                    title = str(props.title or "")[:128] if props else ""
                    artist = str(props.artist or "")[:128] if props else ""
                    self._latest_media = {
                        "title": title,
                        "artist": artist,
                        "pos": 0.0,
                        "dur": 0.0,
                        "playing": bool(playing),
                    }
                self.ctx.media_state = self._latest_media
                self.bus.media = self._latest_media
            except Exception:
                pass
            await asyncio.sleep(2.5)

    def _sample_gpu_metrics_sync(self) -> dict[str, Any]:
        """Fast synchronous GPU probe (NVIDIA nvidia-smi with cached fallback)."""
        try:
            proc = subprocess.run(
                [
                    "nvidia-smi",
                    "--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total,clocks.current.graphics,power.draw,fan.speed",
                    "--format=csv,noheader,nounits",
                ],
                capture_output=True,
                text=True,
                timeout=1.0,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                line = proc.stdout.strip().splitlines()[0]
                cols = [c.strip() for c in line.split(",")]
                def _num(idx: int, default: float = 0.0) -> float:
                    if idx >= len(cols):
                        return default
                    try:
                        v = float(cols[idx])
                        return v if v == v else default
                    except Exception:
                        return default
                util = int(max(0, min(100, round(_num(0, 0.0)))))
                temp = int(max(0, min(130, round(_num(1, 0.0)))))
                v_used = round(max(0.0, _num(2, 0.0)) / 1024.0, 1)
                v_total = round(max(0.0, _num(3, 0.0)) / 1024.0, 1)
                clk = int(max(0, round(_num(4, 0.0))))
                pwr = int(max(0, round(_num(5, 0.0))))
                fan_pct = _num(6, -1.0)
                fan_rpm = int(round(850 + (fan_pct / 100.0) * 2550)) if fan_pct >= 0 else 0
                return {
                    "gpuPercent": util,
                    "gpuTempC": temp,
                    "vramUsedGb": v_used,
                    "vramTotalGb": v_total,
                    "gpuClockMhz": clk,
                    "gpuPowerW": pwr,
                    "fanRpm": fan_rpm,
                    "last_ts": time.monotonic(),
                }
        except Exception:
            pass
        return self._gpu_probe_cache

    async def _telemetry_sync_loop(self) -> None:
        """Broadcast live CPU/RAM/GPU/Temp + SMTC media/notification state to ESP32 TFT & BrainBus UI."""
        while not self._stop_requested:
            await asyncio.sleep(2.5)
            cpu = int(round(psutil.cpu_percent(interval=None)))
            vm = psutil.virtual_memory()
            ram = int(round(vm.percent))
            ram_used_gb = round(vm.used / (1024.0 ** 3), 1)
            ram_total_gb = round(max(1, vm.total) / (1024.0 ** 3), 1)
            freq = psutil.cpu_freq()
            cpu_ghz = round((freq.current / 1000.0) if (freq and freq.current > 0) else (1.8 + (cpu / 100.0) * 2.6), 2)
            batt = psutil.sensors_battery() if hasattr(psutil, "sensors_battery") else None
            battery_pct = int(round(batt.percent)) if (batt and batt.percent is not None) else 100

            if (time.monotonic() - float(self._gpu_probe_cache.get("last_ts", 0.0))) >= 2.0:
                self._gpu_probe_cache = await asyncio.to_thread(self._sample_gpu_metrics_sync)

            gpu_pct = int(self._gpu_probe_cache.get("gpuPercent", 0) or 0)
            gpu_temp = int(self._gpu_probe_cache.get("gpuTempC", 0) or 0)
            cpu_temp = max(gpu_temp, int(round(36 + cpu * 0.48))) if gpu_temp > 0 else int(round(36 + cpu * 0.48))
            vram_used = float(self._gpu_probe_cache.get("vramUsedGb", 0.0) or round((gpu_pct / 100.0) * 8.0, 1))
            vram_total = float(self._gpu_probe_cache.get("vramTotalGb", 0.0) or 8.0)
            gpu_clock = int(self._gpu_probe_cache.get("gpuClockMhz", 0) or round(480 + (gpu_pct / 100.0) * 1650))
            gpu_power = int(self._gpu_probe_cache.get("gpuPowerW", 0) or round(15 + (gpu_pct / 100.0) * 145))
            fan_rpm = int(self._gpu_probe_cache.get("fanRpm", 0) or round(900 + max(0, max(cpu_temp, gpu_temp) - 32) * 38))

            media = self._latest_media
            track_label = (
                f"{media.get('title', '')} - {media.get('artist', '')}".strip(" -")
                if (media.get("title") or media.get("artist"))
                else ""
            )
            payload = {
                "cpuPercent": cpu,
                "ramPercent": ram,
                "gpuPercent": gpu_pct,
                "cpuTempC": cpu_temp,
                "gpuTempC": gpu_temp if gpu_temp > 0 else int(round(34 + gpu_pct * 0.44)),
                "cpuGhz": cpu_ghz,
                "ramUsedGb": ram_used_gb,
                "ramTotalGb": ram_total_gb,
                "vramUsedGb": vram_used,
                "vramTotalGb": vram_total,
                "gpuClockMhz": gpu_clock,
                "gpuPowerW": gpu_power,
                "fanRpm": fan_rpm,
                "batteryPct": battery_pct,
                "activeWindow": "Windows 11",
                "mediaTrack": track_label[:64],
                "mediaPlaying": bool(media.get("playing", False)),
                "unreadNotifications": self._unread_count,
            }
            await self.send_esp32_rpc("telemetry_sync", payload)
            try:
                await self.bus.broadcast_ui({"type": "pc_telemetry", **payload})
            except Exception:
                pass
            if (time.monotonic() - self._last_clock_sync_ts) >= 60.0:
                await self.send_clock_sync()

    async def _supervise_dynamic_island(self) -> None:
        """Launch & supervise the Windows 11 PyQt6 Dynamic Island UI process with clean backoff."""
        if not self.launch_island or not (DYNAMIC_ISLAND_DIR / "main.py").exists():
            return
        env = os.environ.copy()
        env["BRAIN_WS_URL"] = "ws://127.0.0.1:8765"

        restarts = 0
        while not self._stop_requested:
            self._island_proc = subprocess.Popen(
                [sys.executable, str(DYNAMIC_ISLAND_DIR / "main.py")],
                cwd=str(DYNAMIC_ISLAND_DIR),
                env=env,
            )
            logger.info("Launched Windows Dynamic Island UI (pid=%s)", self._island_proc.pid)
            rc = await asyncio.to_thread(self._island_proc.wait)
            self._island_proc = None
            if self._stop_requested or rc == 0:
                break
            restarts += 1
            wait_sec = min(15.0, 2.0 * restarts)
            logger.warning("Dynamic Island UI exited with code %s; restarting in %.1fs", rc, wait_sec)
            await asyncio.sleep(wait_sec)

    @property
    def bound_stt_http_port(self) -> int:
        """Return actual bound TCP port for the LAN HTTP STT server (resolves ephemeral :0)."""
        if self._stt_http_server and self._stt_http_server.sockets:
            try:
                return int(self._stt_http_server.sockets[0].getsockname()[1])
            except Exception:
                pass
        return self.stt_http_port

    def _transcribe_audio_sync(self, audio_f32: np.ndarray) -> str:
        """Invoke loaded WhisperSTT (or test stub) synchronously on 16kHz mono float32 audio."""
        stt = self.stt
        if stt is None:
            return ""
        indic_lang = str(getattr(stt, "language", "") or "").strip().lower()
        if (
            indic_lang.startswith(("te", "hi"))
            and callable(getattr(stt, "transcribe_indic_cloud", None))
            and os.getenv("LOBO_INDIC_CLOUD_STT", "1").strip().lower() not in ("0", "false", "no")
        ):
            cloud_txt = str(stt.transcribe_indic_cloud(audio_f32) or "").strip()
            if cloud_txt:
                return cloud_txt
        if hasattr(stt, "transcribe_audio"):
            return str(stt.transcribe_audio(audio_f32) or "").strip()
        if hasattr(stt, "transcribe_pcm16"):
            pcm16 = (np.clip(audio_f32, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            return str(stt.transcribe_pcm16(pcm16) or "").strip()
        raise RuntimeError("Configured STT backend has neither transcribe_audio nor transcribe_pcm16")

    async def _send_stt_http_response(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        payload: Optional[dict[str, Any]] = None,
        *,
        allowed_origin: Optional[str] = None,
    ) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8") if payload is not None else b""
        lines = [f"HTTP/1.1 {status} {reason}", "Vary: Origin"]
        if allowed_origin:
            lines.append(f"Access-Control-Allow-Origin: {allowed_origin}")
        lines.append(f"Access-Control-Allow-Methods: {_STT_CORS_ALLOW_METHODS}")
        lines.append(f"Access-Control-Allow-Headers: {_STT_CORS_ALLOW_HEADERS}")
        if payload is not None:
            lines.append("Content-Type: application/json; charset=utf-8")
        lines.append(f"Content-Length: {len(body)}")
        lines.append("Connection: close")
        raw_head = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")
        writer.write(raw_head + body)
        await writer.drain()

    async def _read_chunked_body(self, reader: asyncio.StreamReader) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size_line = await asyncio.wait_for(reader.readline(), timeout=10.0)
            if not size_line:
                raise _SttHttpError(400, "Bad Request", "Incomplete chunked request body")
            size_token = size_line.decode("latin-1").strip().split(";", 1)[0].strip()
            try:
                chunk_len = int(size_token, 16)
            except ValueError as exc:
                raise _SttHttpError(400, "Bad Request", "Invalid chunk size") from exc
            if chunk_len < 0:
                raise _SttHttpError(400, "Bad Request", "Negative chunk size")
            if chunk_len == 0:
                while True:
                    trailer = await asyncio.wait_for(reader.readline(), timeout=5.0)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            if total + chunk_len > STT_HTTP_MAX_BYTES:
                raise _SttHttpError(400, "Bad Request", f"Payload exceeds {STT_HTTP_MAX_BYTES} bytes limit")
            try:
                data = await asyncio.wait_for(reader.readexactly(chunk_len), timeout=15.0)
            except asyncio.IncompleteReadError as exc:
                raise _SttHttpError(400, "Bad Request", "Incomplete chunked audio data") from exc
            crlf = await asyncio.wait_for(reader.readline(), timeout=5.0)
            if crlf not in (b"\r\n", b"\n"):
                raise _SttHttpError(400, "Bad Request", "Malformed chunk terminator")
            chunks.append(data)
            total += chunk_len
        return b"".join(chunks)

    async def _drain_unread_body(self, reader: asyncio.StreamReader, max_drain_bytes: int = 4 * 1024 * 1024) -> None:
        """Briefly discard in-flight body bytes after an early 400 so TCP clients read the error before close."""
        drained = 0
        deadline = time.monotonic() + 0.35
        while drained < max_drain_bytes and time.monotonic() < deadline:
            try:
                chunk = await asyncio.wait_for(reader.read(65536), timeout=0.05)
            except asyncio.TimeoutError:
                break
            except Exception:
                break
            if not chunk:
                break
            drained += len(chunk)

    async def _handle_stt_http_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        """Serve lightweight HTTP/1.1 GET /health, OPTIONS *, and POST /stt endpoints."""
        unread_body = False
        allowed_origin: Optional[str] = None
        try:
            try:
                raw_req = await asyncio.wait_for(reader.readline(), timeout=10.0)
            except asyncio.TimeoutError:
                return
            if not raw_req:
                return

            req_line = raw_req.decode("latin-1").rstrip("\r\n")
            parts = req_line.split(" ")
            if len(parts) < 2:
                raise _SttHttpError(400, "Bad Request", "Malformed HTTP request line")
            method = parts[0].upper()
            target = parts[1]

            headers: dict[str, str] = {}
            header_bytes = 0
            for _ in range(100):
                hline_raw = await asyncio.wait_for(reader.readline(), timeout=10.0)
                if not hline_raw:
                    break
                header_bytes += len(hline_raw)
                if header_bytes > 32768:
                    raise _SttHttpError(400, "Bad Request", "Request headers too large")
                hline = hline_raw.decode("latin-1").rstrip("\r\n")
                if not hline:
                    break
                k, sep, v = hline.partition(":")
                if sep:
                    headers[k.strip().lower()] = v.strip()

            te = headers.get("transfer-encoding", "").lower()
            has_pending_body = "chunked" in te or (
                "content-length" in headers and headers.get("content-length", "0").strip() not in ("", "0")
            )

            raw_origin = headers.get("origin")
            if raw_origin is not None:
                allowed_origin = _resolve_stt_cors_origin(raw_origin)
                if allowed_origin is None:
                    unread_body = has_pending_body
                    raise _SttHttpError(403, "Forbidden", "Origin not allowed")

            peername = writer.get_extra_info("peername")
            peer_host = str(peername[0]) if isinstance(peername, (tuple, list)) and peername else ""
            if not _is_allowed_lan_peer(peer_host):
                unread_body = has_pending_body
                raise _SttHttpError(403, "Forbidden", "Access restricted to loopback and LAN peers")

            if target == "*":
                path = "*"
                query_params: dict[str, list[str]] = {}
            else:
                parsed = urlsplit(target)
                path = parsed.path or "/"
                query_params = parse_qs(parsed.query, keep_blank_values=True)

            if method == "OPTIONS":
                await self._send_stt_http_response(
                    writer, 204, "No Content", None, allowed_origin=allowed_origin
                )
                return

            if (method == "GET" and path == "/health"):
                esp_ip = str((self.udp_engine.esp32_ip if self.udp_engine else "") or "")
                wifi_connected = bool(
                    self._esp32_ws_authenticated
                    or self.bus.esp32_authenticated_count > 0
                )
                pc_ip = self._get_local_lan_ip(esp_ip or "8.8.8.8")
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    {
                        "ok": True,
                        "whisperLoaded": bool(self.stt is not None),
                        "whisperModel": self.whisper_model,
                        "esp32Ip": esp_ip,
                        "esp32WifiConnected": wifi_connected,
                        "esp32Connected": bool(
                            wifi_connected or self.bus.ble_relay_connected
                        ),
                        "bleRelayConnected": bool(self.bus.ble_relay_connected),
                        "pcLanIp": pc_ip,
                    },
                    allowed_origin=allowed_origin,
                )
                return

            if method == "GET" and path == "/hermes/health":
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    {
                        "ok": True,
                        "hermesReady": True,
                    },
                    allowed_origin=allowed_origin,
                )
                return

            if (method == "GET" and path == "/hermes/status") or (
                method == "POST" and path in ("/stt", "/hermes/execute", "/hermes/cancel")
            ):
                expected_token = (
                    os.getenv("PETBOT_HERMES_BRIDGE_TOKEN", "").strip()
                    or os.getenv("PC_STT_AUTH_TOKEN", "").strip()
                )
                is_loopback_peer = _is_loopback_host(peer_host)
                if path in ("/hermes/status", "/hermes/cancel") and not is_loopback_peer:
                    unread_body = has_pending_body
                    raise _SttHttpError(403, "Forbidden", "Hermes status/cancel restricted to loopback peers")
                if path == "/hermes/execute" and not is_loopback_peer and not expected_token:
                    unread_body = has_pending_body
                    raise _SttHttpError(403, "Forbidden", "Hermes HTTP execution restricted to loopback peers")
                allow_unauth_lan_stt = os.getenv("LOBO_ALLOW_UNAUTH_LAN_STT", "").strip().lower() in ("1", "true", "yes")
                if path == "/stt" and not is_loopback_peer and not expected_token and not allow_unauth_lan_stt:
                    unread_body = has_pending_body
                    raise _SttHttpError(401, "Unauthorized", "Configure PC_STT_AUTH_TOKEN or PETBOT_HERMES_BRIDGE_TOKEN for non-loopback /stt")
                if expected_token:
                    provided_token = _extract_stt_auth_token(headers)
                    if not provided_token or not hmac.compare_digest(
                        provided_token.encode("utf-8"), expected_token.encode("utf-8")
                    ):
                        unread_body = has_pending_body
                        raise _SttHttpError(401, "Unauthorized", "Missing or invalid bridge auth token")

            if method == "GET" and path == "/hermes/status":
                status_payload = self.router.get_hermes_status()
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    {"ok": True, **status_payload},
                    allowed_origin=allowed_origin,
                )
                return

            body = b""
            if "chunked" in te:
                if headers.get("expect", "").lower() == "100-continue":
                    writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
                    await writer.drain()
                unread_body = True
                body = await self._read_chunked_body(reader)
                unread_body = False
            elif "content-length" in headers:
                try:
                    content_length = int(headers["content-length"])
                except ValueError as exc:
                    raise _SttHttpError(400, "Bad Request", "Invalid Content-Length header") from exc
                if content_length < 0:
                    raise _SttHttpError(400, "Bad Request", "Negative Content-Length header")
                if content_length > STT_HTTP_MAX_BYTES:
                    unread_body = True
                    raise _SttHttpError(400, "Bad Request", f"Payload exceeds {STT_HTTP_MAX_BYTES} bytes limit")
                if content_length > 0:
                    if headers.get("expect", "").lower() == "100-continue":
                        writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
                        await writer.drain()
                    try:
                        body = await asyncio.wait_for(reader.readexactly(content_length), timeout=15.0)
                    except asyncio.IncompleteReadError as exc:
                        raise _SttHttpError(400, "Bad Request", "Incomplete HTTP request body") from exc

            if method == "POST" and path == "/stt":
                if not body:
                    raise _SttHttpError(400, "Bad Request", "Empty audio payload")
                if len(body) > STT_HTTP_MAX_BYTES:
                    raise _SttHttpError(400, "Bad Request", f"Payload exceeds {STT_HTTP_MAX_BYTES} bytes limit")

                audio_f32, conv_active = _decode_stt_http_payload(
                    body,
                    headers.get("content-type", ""),
                    query_params,
                )
                if self.stt is None:
                    raise _SttHttpError(503, "Service Unavailable", "Whisper STT is not loaded")

                t0 = time.perf_counter()
                transcript = await asyncio.to_thread(self._transcribe_audio_sync, audio_f32)
                match = match_wake_and_extract_command(transcript, conversation_active=conv_active)
                elapsed_ms = (time.perf_counter() - t0) * 1000.0

                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    {
                        "ok": True,
                        "transcript": transcript,
                        "wakeMatched": bool(match.matched),
                        "wakeOnly": bool(match.wake_only),
                        "isStop": bool(match.is_stop_command),
                        "commandText": str(match.command_text),
                        "latencyMs": round(elapsed_ms, 1),
                    },
                    allowed_origin=allowed_origin,
                )
                return

            if method == "POST" and path == "/hermes/cancel":
                reason = "Cancelled via HTTP /hermes/cancel"
                if body:
                    try:
                        cancel_obj = json.loads(body.decode("utf-8"))
                        if isinstance(cancel_obj, dict) and str(cancel_obj.get("reason") or "").strip():
                            reason = str(cancel_obj["reason"]).strip()
                    except Exception:
                        pass
                self._turn_epoch += 1
                if self._route_cancel_event is not None:
                    self._route_cancel_event.set()
                if self._route_task and not self._route_task.done():
                    self._route_task.cancel()
                cancel_res = self.router.cancel_hermes(reason=reason)
                if cancel_res.get("was_active"):
                    await self.bus.broadcast_ui(
                        {
                            "type": "hermes_cancelled",
                            "run_id": cancel_res.get("run_id", ""),
                            "reason": reason,
                        }
                    )
                    await self.bus.set_state("IDLE", "Cancelled")
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    cancel_res,
                    allowed_origin=allowed_origin,
                )
                return

            if method == "POST" and path == "/hermes/execute":
                if not body:
                    raise _SttHttpError(400, "Bad Request", "Empty Hermes command payload")
                try:
                    req_obj = json.loads(body.decode("utf-8"))
                except Exception as exc:
                    raise _SttHttpError(400, "Bad Request", "Invalid JSON payload") from exc
                cmd_text = str((req_obj or {}).get("command") or (req_obj or {}).get("prompt") or "").strip()
                reset_hist = bool((req_obj or {}).get("resetHistory", False))
                raw_ai = (req_obj or {}).get("aiConfig")
                ai_cfg = (
                    {str(k): str(v) for k, v in raw_ai.items() if isinstance(k, str) and v}
                    if isinstance(raw_ai, dict)
                    else None
                )
                if not cmd_text:
                    raise _SttHttpError(400, "Bad Request", "command is required")

                t0 = time.perf_counter()
                self.ctx.loop = asyncio.get_running_loop()
                run_kwargs: dict[str, Any] = {"reset_history": reset_hist}
                if ai_cfg:
                    run_kwargs["ai_config"] = ai_cfg
                hermes_res = await asyncio.to_thread(
                    self.router.run_hermes_detailed_sync,
                    cmd_text,
                    **run_kwargs,
                )
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                hermes_res["durationMs"] = round(elapsed_ms, 1)
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    hermes_res,
                    allowed_origin=allowed_origin,
                )
                return

            if path in ("/health", "/hermes/health", "/hermes/status", "/hermes/cancel", "/stt", "/hermes/execute"):
                raise _SttHttpError(405, "Method Not Allowed", f"Method {method} not allowed for {path}")
            raise _SttHttpError(404, "Not Found", f"Unknown path {path}")
        except _SttHttpError as err:
            try:
                await self._send_stt_http_response(
                    writer,
                    err.status,
                    err.reason,
                    {"ok": False, "error": err.message},
                    allowed_origin=allowed_origin,
                )
                if unread_body:
                    await self._drain_unread_body(reader)
            except Exception:
                pass
        except Exception as exc:
            logger.warning("LAN HTTP STT handler error: %s", exc)
            try:
                await self._send_stt_http_response(
                    writer,
                    500,
                    "Internal Server Error",
                    {"ok": False, "error": str(exc)},
                    allowed_origin=allowed_origin,
                )
            except Exception:
                pass
        finally:
            try:
                if writer.can_write_eof():
                    writer.write_eof()
            except Exception:
                pass
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _start_stt_http_server(self, host: Optional[str] = None) -> None:
        """Start the lightweight LAN HTTP Whisper /stt and /health server."""
        if self._stt_http_server is not None:
            return
        bind_host = host or self.stt_http_host
        self._stt_http_server = await asyncio.start_server(
            self._handle_stt_http_client,
            bind_host,
            self.stt_http_port,
        )
        logger.info("LAN HTTP Whisper STT listening on http://%s:%d/stt", bind_host, self.bound_stt_http_port)

    async def _stop_stt_http_server(self) -> None:
        """Stop the LAN HTTP Whisper server cleanly if running."""
        srv = self._stt_http_server
        self._stt_http_server = None
        if srv is not None:
            srv.close()
            try:
                await srv.wait_closed()
            except Exception:
                pass

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        self.ctx.loop = loop
        if hasattr(self.consent_gate, "set_event_loop"):
            self.consent_gate.set_event_loop(loop)

        self.bus.on_text_command = self._on_command
        self.bus.on_voice_trigger = self._on_wake_only

        await self.bus.start()
        try:
            if self.stt is None or self.tts is None:
                logger.info("Loading Silero VAD + Faster-Whisper + Kokoro ONNX offline models...")
                await asyncio.to_thread(self.load_models)

            await self._start_stt_http_server()

            def _is_route_busy() -> bool:
                return bool(self._route_task and not self._route_task.done())

            self.udp_engine = UdpVoiceEngine(
                stt=self.stt,
                on_wake_only=self._on_wake_only,
                on_command=self._on_command,
                on_barge_in=self._on_barge_in,
                is_busy_fn=_is_route_busy,
                on_command_timeout=self._on_command_timeout,
                loop=loop,
                lock_host=self.lock_host,
            )
            if self.esp32_host:
                self.udp_engine.esp32_ip = self.esp32_host
                self.udp_engine.send_peer_ping()
            else:
                await asyncio.to_thread(self.udp_engine.discover_and_pin)

            using_desktop_mic = False
            if self.mic_source in ("desktop", "auto"):
                self.desktop_mic_engine = DesktopMicVoiceEngine(
                    stt=self.stt,
                    on_wake_only=self._on_wake_only,
                    on_command=self._on_command,
                    on_barge_in=self._on_barge_in,
                    is_busy_fn=_is_route_busy,
                    on_command_timeout=self._on_command_timeout,
                    loop=loop,
                    is_speaking_fn=lambda: bool(
                        self._is_speaking_local
                        or self._is_synthesizing_tts
                        or self._is_ble_audio_streaming
                        or time.monotonic() < self._local_speak_cooldown_until
                        or (self.udp_engine and self.udp_engine.is_speaking_to_esp)
                    ),
                )
                using_desktop_mic = self.desktop_mic_engine.start()
                if using_desktop_mic:
                    self.mic_source = "desktop"
                    logger.info("Using Desktop PC microphone for 'Hey Max' wake & commands (ESP32 mic off)")
                else:
                    self.desktop_mic_engine = None
                    if self.mic_source == "auto":
                        self.mic_source = "esp32"
                        logger.warning("Desktop mic unavailable; falling back to ESP32 UDP mic (--mic-source auto)")
                    else:
                        logger.warning("Desktop mic unavailable (--mic-source desktop); keeping ESP32 mic off")

            if self.mic_source == "esp32":
                self.udp_engine.start()
            asyncio.create_task(self._maintain_esp32_ws_client())
            asyncio.create_task(self._telemetry_sync_loop())
            asyncio.create_task(asyncio.to_thread(prewarm_hermes_runtime))
            if self.tts is not None:
                def _prewarm_tts() -> None:
                    try:
                        assert self.tts is not None
                        self.tts.synthesize("Ready.", voice=self.kokoro_voice, speed=self.voice_speed, lang="en-us")
                        logger.info("Kokoro TTS + espeak phonemizer pre-warmed.")
                    except Exception as exc:
                        logger.debug("TTS prewarm skipped: %s", exc)
                asyncio.create_task(asyncio.to_thread(_prewarm_tts))
            if self.launch_island:
                asyncio.create_task(self._supervise_dynamic_island())
            else:
                asyncio.create_task(self._poll_winrt_headless())

            mic_desc = (
                "desktop (direct PC mic; ESP32 UDP audio :8445 OFF)"
                if self.mic_source == "desktop"
                else self.mic_source
            )
            logger.info(
                "LOBO PC Offline Voice & Dynamic Island READY (mic=%s, UDP Ctrl :8446, STT HTTP :%d, UI WS :8765)",
                mic_desc,
                self.bound_stt_http_port,
            )
            await asyncio.Event().wait()
        finally:
            self._stop_requested = True
            self._turn_epoch += 1
            if self._route_cancel_event is not None:
                self._route_cancel_event.set()
            if hasattr(self.router, "cancel_hermes"):
                try:
                    self.router.cancel_hermes(reason="Bridge shutdown")
                except Exception:
                    pass
            if self._route_task and not self._route_task.done():
                self._route_task.cancel()
            if self._speak_task and not self._speak_task.done():
                self._speak_task.cancel()
            await self._stop_stt_http_server()
            if self.desktop_mic_engine:
                self.desktop_mic_engine.stop()
            if self.udp_engine:
                self.udp_engine.stop()
            if self._island_proc and self._island_proc.poll() is None:
                self._island_proc.terminate()
            await self.bus.stop()


def main() -> None:
    load_dotenv(REPO_ROOT / ".env", override=False)
    load_dotenv(AGENTIC_MODE_DIR / ".env", override=False)

    parser = argparse.ArgumentParser(description="LOBO PC Offline Voice + Kokoro TTS + Dynamic Island")
    parser.add_argument("--esp32-ip", default=None, help="Optional ESP32-S3 IP (otherwise auto-discovered)")
    parser.add_argument("--whisper-model", default=resolve_default_whisper_model())
    parser.add_argument("--whisper-language", default=None)
    parser.add_argument("--voice", default=os.getenv("KOKORO_VOICE", "af_heart"))
    parser.add_argument("--stt-http-port", type=int, default=_resolve_stt_http_port())
    parser.add_argument("--lock-host", action="store_true", help="Lock ESP32 UDP stream to this PC")
    parser.add_argument(
        "--mic-source",
        choices=["desktop", "esp32", "auto"],
        default=os.getenv("LOBO_MIC_SOURCE", "desktop"),
        help="Preferred microphone source (default: desktop; use esp32 or auto fallback)",
    )
    parser.add_argument("--no-island", action="store_true", help="Run voice bridge without launching Dynamic Island UI")
    parser.add_argument("--local-only", action="store_true", help="Bind all bridge WS/HTTP listeners to 127.0.0.1 only")
    args = parser.parse_args()

    selected_lang = (args.whisper_language or os.getenv("WHISPER_LANGUAGE") or "").strip().lower()
    if not selected_lang:
        lang_file = REPO_ROOT / "storage" / "ui_language.json"
        if lang_file.is_file():
            try:
                saved = json.loads(lang_file.read_text(encoding="utf-8"))
                cand = str((saved or {}).get("language") or "").strip().lower()
                if cand in ("en", "te", "hi"):
                    selected_lang = cand
            except Exception:
                pass
    if not selected_lang:
        selected_lang = "en"

    bridge = PCVoiceIslandBridge(
        esp32_host=args.esp32_ip,
        whisper_model=args.whisper_model,
        whisper_language=selected_lang,
        kokoro_voice=args.voice,
        launch_island=not args.no_island,
        lock_host=args.lock_host,
        mic_source=args.mic_source,
        stt_http_port=args.stt_http_port,
        local_only=args.local_only,
    )
    try:
        asyncio.run(bridge.run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
