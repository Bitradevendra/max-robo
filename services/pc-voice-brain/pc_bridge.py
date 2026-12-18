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
)
from brain.stt_whisper import WhisperSTT, pcm16_to_float32  # type: ignore
from brain.tts_kokoro import (  # type: ignore
    KokoroTTS,
    iter_esp32_audio_downlink_payloads,
    resample_to_16khz_pcm16,
    sanitize_for_speech,
)
from brain_router import PCBrainRouter, RouterContext  # type: ignore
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
        stt_http_host: str = "0.0.0.0",
    ) -> None:
        self.esp32_host = esp32_host
        self.whisper_model = whisper_model
        self.whisper_language = whisper_language
        self.kokoro_voice = kokoro_voice
        self.voice_speed = voice_speed
        self.launch_island = launch_island
        self.lock_host = lock_host
        norm_mic = (mic_source or "desktop").strip().lower()
        self.mic_source = norm_mic if norm_mic in ("desktop", "esp32", "auto") else "desktop"
        self.stt_http_port = _resolve_stt_http_port(stt_http_port)
        self.stt_http_host = stt_http_host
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
        self.bus = BrainBus(
            host="0.0.0.0",
            ui_port=8765,
            esp32_port=8443,
            consent_gate=self.consent_gate,
            on_media_update=self._on_bus_media_update,
            on_notification_update=self._on_bus_notification_update,
            on_weather_update=self._on_bus_weather_update,
            on_esp32_control_forward=self._forward_control_to_outbound_ws,
        )
        self.stt: Optional[WhisperSTT] = None
        self.tts: Optional[KokoroTTS] = None
        self.ctx = RouterContext(esp32_rpc=self.send_esp32_rpc, consent_gate=self.consent_gate)
        self.router = PCBrainRouter(self.ctx)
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
        self._pending_esp32_replies: list[tuple[str, int]] = []
        self._latest_weather: dict[str, Any] = {"temp": "", "city": "", "desc": ""}
        self._last_clock_sync_ts: float = 0.0
        self._latest_media: dict[str, Any] = {
            "title": "",
            "artist": "",
            "pos": 0.0,
            "dur": 0.0,
            "playing": False,
        }
        self._unread_count = 0

        if load_models:
            self.load_models()

    def load_models(self) -> None:
        """Load offline Whisper STT + Silero VAD + Kokoro ONNX models with HF snapshot check."""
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
                vad_threshold=0.30,
                language=self.whisper_language,
            )
        if self.tts is None:
            self.tts = KokoroTTS(
                KOKORO_MODEL_PATH,
                KOKORO_VOICES_PATH,
                default_voice=self.kokoro_voice,
                playback_enabled=(os.getenv("PC_LOCAL_SPEAKER", "0") == "1"),
            )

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
        self._last_clock_sync_ts = time.monotonic()
        return await self.send_esp32_rpc("clock_sync", payload)

    async def _forward_control_to_outbound_ws(self, frame_type: int, payload_obj: Any) -> None:
        """Forward control frames (e.g. TOUCH_2FA_CHALLENGE) over outbound ESP32 WS connection."""
        ws = self._esp32_ws_client
        if ws is None:
            return
        self._ws_seq = (self._ws_seq + 1) & 0xFFFF
        frame = encode_control_frame(frame_type, payload_obj, seq_id=self._ws_seq)
        try:
            await ws.send(frame)
        except Exception as exc:
            logger.debug("Outbound ESP32 control send failed: %s", exc)
            if self._esp32_ws_client is ws:
                self._esp32_ws_client = None

    async def send_esp32_rpc(self, method: str, params: dict[str, Any]) -> bool:
        """Send an authenticated/harness RPC over WS (:8443) to ESP32 if connected."""
        call_id = f"pc_{int(time.time() * 1000)}_{self._ws_seq & 0xFFFF}"
        self._ws_seq = (self._ws_seq + 1) & 0xFFFF
        if self.bus.esp32_connected_count > 0:
            await self.bus._broadcast_esp32_control(
                FrameType.HARNESS_RPC_REQ,
                {"callId": call_id, "method": method, "params": params},
            )
            return self.bus.esp32_connected_count > 0 or self._esp32_ws_client is not None
        if self._esp32_ws_client is not None:
            loop = asyncio.get_running_loop()
            fut: Optional[asyncio.Future[bool]] = None
            if self._ws_recv_active:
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

    async def _maintain_esp32_ws_client(self) -> None:
        """Auto-connect outbound WS client to ESP32 (:8443/ws) when discovered on LAN."""
        import websockets

        seq = 1
        while not self._stop_requested:
            esp_ip = self.udp_engine.esp32_ip if self.udp_engine else None
            if not esp_ip or self.bus.esp32_connected_count > 0:
                await asyncio.sleep(2.0)
                continue

            ws_url = f"ws://{esp_ip}:8443/ws"
            try:
                async with websockets.connect(ws_url, open_timeout=2.5, close_timeout=1.0) as ws:
                    self._esp32_ws_client = ws
                    logger.info("Connected outbound WebSocket to ESP32-S3 at %s", ws_url)
                    handshake_authenticated = False
                    # Wait briefly for ESP32's initial HELLO_HANDSHAKE challenge; if none arrives, initiate HELLO
                    try:
                        first_raw = await asyncio.wait_for(ws.recv(), timeout=0.6)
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

                    async def _process_ws_raw(raw_bytes: bytes) -> None:
                        nonlocal seq, handshake_authenticated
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
                            seq = (seq + 1) & 0xFFFF
                            await ws.send(
                                encode_control_frame(
                                    FrameType.MODE_TRANSITION,
                                    {
                                        "targetMode": int(RobotMode.AGENTIC_CONNECTED),
                                        "companionHost": esp_ip,
                                        "companionPort": 8443,
                                        "transitionReason": "PC_VOICE_BRIDGE_READY",
                                    },
                                    seq_id=seq,
                                )
                            )
                            if not handshake_authenticated:
                                handshake_authenticated = True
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

                    if pending_first is not None:
                        await _process_ws_raw(pending_first)

                    async for raw in ws:
                        if not isinstance(raw, (bytes, bytearray)):
                            continue
                        await _process_ws_raw(bytes(raw))
            except Exception as exc:
                logger.debug("ESP32 outbound WS client loop ended (%s): %s", ws_url, exc)
            finally:
                self._ws_recv_active = False
                for fut in self._pending_rpc_futures.values():
                    if not fut.done():
                        fut.set_result(False)
                self._pending_rpc_futures.clear()
                self._esp32_ws_client = None
            await asyncio.sleep(3.0)

    async def _speak_text(self, text: str, *, emotion_id: int = 5, epoch: int) -> None:
        clean = sanitize_for_speech(text)
        if not clean or not self.udp_engine or not self.tts:
            return
        if epoch != self._turn_epoch or self.udp_engine.is_cancelled():
            return

        await self.bus.broadcast_ui({"type": "reply", "text": clean})
        await self.bus.set_state("SPEAKING", clean[:56])
        await self.send_esp32_rpc("voice.state", {"state": "SPEAKING", "detail": clean[:32], "navigate": True})

        lang = os.getenv("KOKORO_LANG", "en-us")
        samples_f32, sr = await asyncio.to_thread(
            self.tts.synthesize,
            clean,
            voice=self.kokoro_voice,
            speed=self.voice_speed,
            lang=lang,
        )
        if len(samples_f32) == 0 or epoch != self._turn_epoch or self.udp_engine.is_cancelled():
            return

        pcm16 = resample_to_16khz_pcm16(samples_f32, sr)

        async def _stream_esp() -> None:
            assert self.udp_engine is not None
            if self.udp_engine.esp32_ip:
                await self.udp_engine.stream_pcm16_to_esp32(pcm16, emotion_id=emotion_id)
            elif self.bus.esp32_connected_count > 0:
                for payload in iter_esp32_audio_downlink_payloads(pcm16, emotion_id=emotion_id):
                    if epoch != self._turn_epoch or self.udp_engine.is_cancelled():
                        break
                    await self.bus.send_esp32_audio_downlink(payload)
                    await asyncio.sleep(0.018)

        if self.tts.playback_enabled:
            await asyncio.gather(
                asyncio.to_thread(self.tts.play_blocking, samples_f32, sr),
                _stream_esp(),
            )
        else:
            await _stream_esp()

        if epoch == self._turn_epoch and not self.udp_engine.is_cancelled():
            await self.send_esp32_rpc("voice.state", {"state": "IDLE", "detail": "Ready"})
            await self.bus.set_state("IDLE", "Ready")

    async def _on_barge_in(self) -> None:
        logger.info("Barge-in triggered: halting LLM wait & TTS playback immediately")
        self._turn_epoch += 1
        if self._route_cancel_event is not None:
            self._route_cancel_event.set()
        if self._route_task and not self._route_task.done():
            self._route_task.cancel()
        if self._speak_task and not self._speak_task.done():
            self._speak_task.cancel()
        await self.send_esp32_rpc("voice.interrupt", {"enterListening": True})
        await self.bus.set_state("LISTENING", "Listening...")

    async def _on_command_timeout(self) -> None:
        await self.send_esp32_rpc("voice.state", {"state": "IDLE", "detail": ""})
        await self.bus.set_state("IDLE", "Ready")

    async def _on_wake_only(self) -> None:
        self._turn_epoch += 1
        my_epoch = self._turn_epoch
        async with self._speak_lock:
            if my_epoch != self._turn_epoch:
                return
            use_host_mic = self.desktop_mic_engine is not None and self.mic_source != "esp32"
            if use_host_mic and self.desktop_mic_engine is not None:
                self.desktop_mic_engine.clear_cancel()
                self.desktop_mic_engine.enter_command_mode(static_window_sec=6.0)
            if self.udp_engine:
                self.udp_engine.clear_cancel()
                if not use_host_mic:
                    self.udp_engine.enter_command_mode(static_window_sec=6.0)
            await self.send_esp32_rpc(
                "voice.listen_start",
                {"silenceGapMs": 6000, "navigate": True, "useHostMic": use_host_mic},
            )
            await self.bus.set_state("LISTENING", "Listening for command (6.0s)...")

    async def _on_command(self, text: str) -> None:
        # Immediately supersede any in-flight HTTP route or previous TTS turn without blocking
        self._turn_epoch += 1
        my_epoch = self._turn_epoch
        if self._route_cancel_event is not None:
            self._route_cancel_event.set()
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

        await self.bus.broadcast_ui({"type": "transcript", "text": text})
        await self.bus.set_state("THINKING", text[:56])
        await self.send_esp32_rpc("voice.state", {"state": "THINKING", "detail": text[:24]})

        self._route_task = asyncio.create_task(self.router.route(text))
        try:
            reply = await self._route_task
        except asyncio.CancelledError:
            logger.info("Cancelled stale route task cleanly on barge-in")
            return
        finally:
            self._route_task = None

        if my_epoch != self._turn_epoch or not reply or cancel_ev.is_set():
            return

        spoken_emotion = int(getattr(self.router, "last_emotion_id", EmotionId.SPEAKING))
        esp_reachable = bool((self.udp_engine and self.udp_engine.esp32_ip) or self.bus.esp32_connected_count > 0)
        if not esp_reachable:
            self._pending_esp32_replies = [*self._pending_esp32_replies[-2:], (reply, spoken_emotion)]

        async with self._speak_lock:
            if my_epoch != self._turn_epoch:
                return
            self._speak_task = asyncio.create_task(
                self._speak_text(reply, emotion_id=spoken_emotion, epoch=my_epoch)
            )
            try:
                await self._speak_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
            finally:
                # Only clear the speech task reference; _ws_recv_active and
                # _pending_rpc_futures belong to the active ESP32 WebSocket loop.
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

    async def _telemetry_sync_loop(self) -> None:
        """Broadcast live CPU/RAM + SMTC media/notification state to connected ESP32 TFT HUD."""
        while not self._stop_requested:
            await asyncio.sleep(2.5)
            cpu = int(round(psutil.cpu_percent(interval=None)))
            ram = int(round(psutil.virtual_memory().percent))
            media = self._latest_media
            track_label = (
                f"{media.get('title', '')} - {media.get('artist', '')}".strip(" -")
                if (media.get("title") or media.get("artist"))
                else ""
            )
            await self.send_esp32_rpc(
                "telemetry_sync",
                {
                    "cpuPercent": cpu,
                    "ramPercent": ram,
                    "gpuPercent": 0,
                    "activeWindow": "Windows 11",
                    "mediaTrack": track_label[:64],
                    "mediaPlaying": bool(media.get("playing", False)),
                    "unreadNotifications": self._unread_count,
                },
            )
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
                await self._send_stt_http_response(
                    writer,
                    200,
                    "OK",
                    {
                        "ok": True,
                        "whisperLoaded": bool(self.stt is not None),
                        "whisperModel": self.whisper_model,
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

            if method == "POST" and path in ("/stt", "/hermes/execute"):
                expected_token = (
                    os.getenv("PETBOT_HERMES_BRIDGE_TOKEN", "").strip()
                    or os.getenv("PC_STT_AUTH_TOKEN", "").strip()
                )
                if path == "/hermes/execute":
                    try:
                        ip_obj = ipaddress.ip_address(peer_host.split("%", 1)[0])
                        is_loopback_peer = ip_obj.is_loopback
                    except ValueError:
                        is_loopback_peer = peer_host in ("localhost", "127.0.0.1", "::1")
                    if not is_loopback_peer and not expected_token:
                        unread_body = has_pending_body
                        raise _SttHttpError(403, "Forbidden", "Hermes HTTP execution restricted to loopback peers")
                if expected_token:
                    provided_token = _extract_stt_auth_token(headers)
                    if not provided_token or not hmac.compare_digest(
                        provided_token.encode("utf-8"), expected_token.encode("utf-8")
                    ):
                        unread_body = has_pending_body
                        raise _SttHttpError(401, "Unauthorized", "Missing or invalid bridge auth token")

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

            if method == "POST" and path == "/hermes/execute":
                if not body:
                    raise _SttHttpError(400, "Bad Request", "Empty Hermes command payload")
                try:
                    req_obj = json.loads(body.decode("utf-8"))
                except Exception as exc:
                    raise _SttHttpError(400, "Bad Request", "Invalid JSON payload") from exc
                cmd_text = str((req_obj or {}).get("command") or (req_obj or {}).get("prompt") or "").strip()
                reset_hist = bool((req_obj or {}).get("resetHistory", False))
                if not cmd_text:
                    raise _SttHttpError(400, "Bad Request", "command is required")

                t0 = time.perf_counter()
                self.ctx.loop = asyncio.get_running_loop()
                hermes_res = await asyncio.to_thread(
                    self.router.run_hermes_detailed_sync,
                    cmd_text,
                    reset_history=reset_hist,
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

            if path in ("/health", "/hermes/health", "/stt", "/hermes/execute"):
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

        self.bus.on_text_command = self._on_command
        self.bus.on_voice_trigger = self._on_wake_only

        await self.bus.start()
        try:
            if self.stt is None or self.tts is None:
                logger.info("Loading Silero VAD + Faster-Whisper + Kokoro ONNX offline models...")
                await asyncio.to_thread(self.load_models)

            await self._start_stt_http_server()

            self.udp_engine = UdpVoiceEngine(
                stt=self.stt,
                on_wake_only=self._on_wake_only,
                on_command=self._on_command,
                on_barge_in=self._on_barge_in,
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
                    on_command_timeout=self._on_command_timeout,
                    loop=loop,
                    is_speaking_fn=lambda: bool(self.udp_engine and self.udp_engine.is_speaking_to_esp),
                )
                using_desktop_mic = self.desktop_mic_engine.start()
                if using_desktop_mic:
                    self.mic_source = "desktop"
                    logger.info("Using Desktop PC microphone for 'Hey Lobo' wake & commands (ESP32 mic off)")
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
            if self.launch_island:
                asyncio.create_task(self._supervise_dynamic_island())
            else:
                asyncio.create_task(self._poll_winrt_headless())

            logger.info(
                "LOBO PC Offline Voice & Dynamic Island READY (mic=%s, UDP Ctrl :8446, STT HTTP :%d, UI WS :8765)",
                self.mic_source,
                self.bound_stt_http_port,
            )
            await asyncio.Event().wait()
        finally:
            self._stop_requested = True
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
    parser.add_argument("--whisper-model", default=os.getenv("WHISPER_MODEL", "base.en"))
    parser.add_argument("--whisper-language", default=os.getenv("WHISPER_LANGUAGE", "auto"))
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
    args = parser.parse_args()

    bridge = PCVoiceIslandBridge(
        esp32_host=args.esp32_ip,
        whisper_model=args.whisper_model,
        whisper_language=args.whisper_language,
        kokoro_voice=args.voice,
        launch_island=not args.no_island,
        lock_host=args.lock_host,
        mic_source=args.mic_source,
        stt_http_port=args.stt_http_port,
    )
    try:
        asyncio.run(bridge.run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
