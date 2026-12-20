"""Real Text-to-Speech via kokoro-onnx + 24kHz WAV export + 16kHz ESP32 PCM16 streaming.

Supports strictly the 9 official Kokoro ONNX v1.0 languages and 54 built-in speakers.
"""

from __future__ import annotations

import asyncio
import io
import logging
import re
import threading
import urllib.request
import wave
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Iterable, Iterator, Optional

import numpy as np
import sounddevice as sd

if TYPE_CHECKING:
    from kokoro_onnx import Kokoro

from .pb_protocol import (
    AUDIO_FRAME_BYTES,
    AUDIO_SAMPLE_RATE_HZ,
    AudioCodec,
    EmotionId,
    encode_audio_downlink_payload,
)

logger = logging.getLogger(__name__)
logging.getLogger("phonemizer").setLevel(logging.ERROR)

KOKORO_SAMPLE_RATE_HZ = 24000

KOKORO_MODEL_URL = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
    "model-files-v1.0/kokoro-v1.0.onnx"
)
KOKORO_VOICES_URL = (
    "https://github.com/thewh1teagle/kokoro-onnx/releases/download/"
    "model-files-v1.0/voices-v1.0.bin"
)

# Official Kokoro ONNX v1.0 supported languages and speakers ONLY
KOKORO_OFFICIAL_CATALOG: dict[str, dict[str, Any]] = {
    "en-us": {
        "language_name": "American English",
        "default_voice": "af_heart",
        "voice_ids": [
            "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
            "af_alloy", "af_aoede", "af_jessica", "af_kore", "af_nova", "af_river",
            "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam",
            "am_michael", "am_onyx", "am_puck", "am_santa",
        ],
    },
    "en-gb": {
        "language_name": "British English",
        "default_voice": "bf_alice",
        "voice_ids": [
            "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
            "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
        ],
    },
    "hi": {
        "language_name": "Hindi",
        "default_voice": "hf_alpha",
        "voice_ids": ["hf_alpha", "hf_beta", "hm_omega", "hm_psi"],
    },
    "ja": {
        "language_name": "Japanese",
        "default_voice": "jf_alpha",
        "voice_ids": ["jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo"],
    },
    "cmn": {
        "language_name": "Mandarin Chinese",
        "default_voice": "zf_xiaobei",
        "voice_ids": [
            "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi",
            "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
        ],
    },
    "es": {
        "language_name": "Spanish",
        "default_voice": "ef_dora",
        "voice_ids": ["ef_dora", "em_alex", "em_santa"],
    },
    "fr-fr": {
        "language_name": "French",
        "default_voice": "ff_siwis",
        "voice_ids": ["ff_siwis"],
    },
    "it": {
        "language_name": "Italian",
        "default_voice": "if_sara",
        "voice_ids": ["if_sara", "im_nicola"],
    },
    "pt-br": {
        "language_name": "Brazilian Portuguese",
        "default_voice": "pf_dora",
        "voice_ids": ["pf_dora", "pm_alex", "pm_santa"],
    },
}

_LANG_ALIASES: dict[str, str] = {
    "en": "en-us",
    "en-us": "en-us",
    "en_us": "en-us",
    "en-gb": "en-gb",
    "en_gb": "en-gb",
    "hi": "hi",
    "hi-in": "hi",
    "hi_in": "hi",
    "ja": "ja",
    "ja-jp": "ja",
    "ja_jp": "ja",
    "cmn": "cmn",
    "zh": "cmn",
    "zh-cn": "cmn",
    "zh_cn": "cmn",
    "es": "es",
    "es-es": "es",
    "es_es": "es",
    "fr": "fr-fr",
    "fr-fr": "fr-fr",
    "fr_fr": "fr-fr",
    "it": "it",
    "it-it": "it",
    "it_it": "it",
    "pt": "pt-br",
    "pt-br": "pt-br",
    "pt_br": "pt-br",
}

_PREFIX_TO_LANG: dict[str, str] = {
    "af_": "en-us",
    "am_": "en-us",
    "bf_": "en-gb",
    "bm_": "en-gb",
    "hf_": "hi",
    "hm_": "hi",
    "jf_": "ja",
    "jm_": "ja",
    "zf_": "cmn",
    "zm_": "cmn",
    "ef_": "es",
    "em_": "es",
    "ff_": "fr-fr",
    "fm_": "fr-fr",
    "if_": "it",
    "im_": "it",
    "pf_": "pt-br",
    "pm_": "pt-br",
}


def format_voice_display_name(voice_id: str) -> str:
    """Format e.g. 'af_heart' -> 'Heart (Female)'."""
    parts = voice_id.split("_", 1)
    prefix = parts[0] if len(parts) > 1 else ""
    speaker = parts[1].replace("_", " ").title() if len(parts) > 1 else voice_id
    gender = "Female" if prefix.endswith("f") else ("Male" if prefix.endswith("m") else "Speaker")
    return f"{speaker} ({gender})"


FALLBACK_LANGUAGE_CATALOG: dict[str, dict[str, Any]] = {
    "te-IN": {
        "language_code": "te-IN",
        "language_name": "Telugu",
        "default_voice": "te-IN-MohanNeural",
        "engine": "os_or_online_fallback",
        "requires_fallback": True,
        "note": (
            "Telugu (te-IN) is not bundled in local Kokoro ONNX v1.0; "
            "requires online or OS TTS voice fallback."
        ),
        "voices": [
            {
                "id": "te-IN-MohanNeural",
                "name": "Mohan (OS/Online Fallback)",
                "requires_fallback": True,
            },
            {
                "id": "te-IN-ShrutiNeural",
                "name": "Shruti (OS/Online Fallback)",
                "requires_fallback": True,
            },
        ],
    },
}

_FALLBACK_LANG_ALIASES: dict[str, str] = {
    "te": "te-IN",
    "te-in": "te-IN",
    "te_in": "te-IN",
    "telugu": "te-IN",
}


def resolve_language_with_fallback(lang: str | None) -> dict[str, Any]:
    """Resolve a requested language code and report clearly when OS/online fallback is required."""
    raw = (lang or "").strip()
    norm = raw.lower().replace("_", "-")
    if norm in _FALLBACK_LANG_ALIASES:
        canonical = _FALLBACK_LANG_ALIASES[norm]
        meta = FALLBACK_LANGUAGE_CATALOG[canonical]
        return {
            "requested": canonical,
            "kokoro_language": "en-us",
            "requires_fallback": True,
            "engine": meta["engine"],
            "note": meta["note"],
        }
    if norm in KOKORO_OFFICIAL_CATALOG:
        return {
            "requested": norm,
            "kokoro_language": norm,
            "requires_fallback": False,
            "engine": "kokoro",
            "note": "",
        }
    if norm in _LANG_ALIASES:
        mapped = _LANG_ALIASES[norm]
        return {
            "requested": mapped,
            "kokoro_language": mapped,
            "requires_fallback": False,
            "engine": "kokoro",
            "note": "",
        }
    return {
        "requested": raw or "en-us",
        "kokoro_language": "en-us",
        "requires_fallback": bool(raw and norm != "en-us"),
        "engine": "kokoro" if (not raw or norm == "en-us") else "os_or_online_fallback",
        "note": (
            ""
            if (not raw or norm == "en-us")
            else f"Language '{raw}' is not natively bundled in Kokoro ONNX v1.0; falling back to en-us unless OS/online TTS is used."
        ),
    }


def normalize_kokoro_language(lang: str | None) -> str:
    """Map language alias strictly to a supported Kokoro v1.0 language code (default 'en-us').

    Logs an explicit fallback notice for known non-Kokoro languages such as Telugu (te-IN)
    so requests are never silently dropped.
    """
    raw = (lang or "").strip().lower().replace("_", "-")
    if raw in KOKORO_OFFICIAL_CATALOG:
        return raw
    if raw in _LANG_ALIASES:
        return _LANG_ALIASES[raw]
    if raw in _FALLBACK_LANG_ALIASES:
        canonical = _FALLBACK_LANG_ALIASES[raw]
        logger.warning(
            "Requested TTS language %s requires online/OS voice fallback; "
            "Kokoro ONNX v1.0 will use 'en-us' if local Kokoro synthesis is invoked.",
            canonical,
        )
    return "en-us"


def language_for_kokoro_voice(voice_id: str | None) -> Optional[str]:
    """Return Kokoro language code owning the speaker ID, or None if unknown."""
    vid = (voice_id or "").strip().lower()
    for prefix, lang in _PREFIX_TO_LANG.items():
        if vid.startswith(prefix):
            return lang
    return None


def normalize_kokoro_voice(voice: str | None, lang: str = "en-us") -> str:
    """Ensure voice belongs to the Kokoro catalog (matching normalized language)."""
    norm_lang = normalize_kokoro_language(lang)
    vid = (voice or "").strip()
    allowed = KOKORO_OFFICIAL_CATALOG[norm_lang]["voice_ids"]
    if vid in allowed:
        return vid
    # If valid Kokoro voice matches selected language family, accept it
    owner = language_for_kokoro_voice(vid)
    if owner == norm_lang:
        return vid
    return KOKORO_OFFICIAL_CATALOG[norm_lang]["default_voice"]


def build_kokoro_catalog(available_voice_ids: Optional[Iterable[str]] = None) -> dict[str, dict[str, Any]]:
    """Build structured Kokoro language -> speakers catalog filtered by loaded voice pack."""
    available_set = set(available_voice_ids) if available_voice_ids is not None else None
    catalog: dict[str, dict[str, Any]] = {}

    for lang_code, meta in KOKORO_OFFICIAL_CATALOG.items():
        ids = [
            vid
            for vid in meta["voice_ids"]
            if available_set is None or vid in available_set
        ]
        if available_set is not None:
            # Also include any dynamically present voices in this language prefix
            for vid in sorted(available_set):
                if language_for_kokoro_voice(vid) == lang_code and vid not in ids:
                    ids.append(vid)

        if not ids:
            continue

        default_v = meta["default_voice"] if meta["default_voice"] in ids else ids[0]
        catalog[lang_code] = {
            "language_code": lang_code,
            "language_name": meta["language_name"],
            "default_voice": default_v,
            "voices": [
                {"id": vid, "name": format_voice_display_name(vid)}
                for vid in ids
            ],
        }
    return catalog


_MAX_SPEECH_CHARS = 280
_RE_FENCED_CODE = re.compile(r"```[\s\S]*?(?:```|$)")
_RE_MD_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_RE_RAW_URL = re.compile(
    r"\b(?:https?|ftp)://[^\s<>()\[\]\"']+|\bwww\.[^\s<>()\[\]\"']+",
    re.IGNORECASE,
)
_RE_INLINE_CODE = re.compile(r"`([^`]*)`")
_RE_WIN_PATH = re.compile(
    r"(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])(?:[^\\/\s\"'<>()\[\]{}]+[\\/])*[^\\/\s\"'<>()\[\]{}]*[\\/]?"
)
_RE_UNIX_ABS_PATH = re.compile(
    r"(?<![\w:])(?:~|\.{1,2})?(?:/[^\s\"'<>()\[\]{}/]+)+/?"
)
_RE_REL_FILE_PATH = re.compile(
    r"(?<![\w:/])(?:[\w.-]+/)+([\w.-]+\.[A-Za-z0-9]{1,8})\b"
)
_RE_MD_TABLE_SEP = re.compile(r"^\s*\|?[\s:-]+\|[\s|:-]*$", re.MULTILINE)
_RE_MD_HR = re.compile(r"^\s*([-*_])\1{2,}\s*$", re.MULTILINE)
_RE_MD_HEADER = re.compile(r"^\s*#{1,6}\s*", re.MULTILINE)
_RE_MD_QUOTE = re.compile(r"^\s*>+\s*", re.MULTILINE)
_RE_MD_BULLET = re.compile(r"^\s*[-*+]\s+", re.MULTILINE)
_RE_BOLD_UNDERSCORE = re.compile(r"(?<!\w)__(.+?)__(?!\w)")
_RE_ITALIC_UNDERSCORE = re.compile(r"(?<!\w)_(.+?)_(?!\w)")
_RE_GARBAGE_SYMBOLS = re.compile(r"[/\\#*~|{}\[\]<>`]+")
_RE_SENTENCE_END = re.compile(r"[.!?](?=\s|$)")


def _basename_from_path_match(match: re.Match[str]) -> str:
    raw = match.group(0).rstrip("/\\")
    parts = [p for p in re.split(r"[\\/]", raw) if p]
    return parts[-1] if parts else ""


def sanitize_for_speech(text: str, *, max_chars: int = _MAX_SPEECH_CHARS) -> str:
    """Convert raw LLM/Markdown output into clean, short spoken text for Kokoro TTS."""
    raw = (text or "").strip()
    if not raw:
        return ""

    had_code_block = bool(_RE_FENCED_CODE.search(raw))
    cleaned = _RE_FENCED_CODE.sub(" ", raw)
    if had_code_block and not cleaned.strip():
        return "I've updated the code."

    cleaned = _RE_MD_LINK.sub(r"\1", cleaned)
    cleaned = _RE_RAW_URL.sub(" ", cleaned)
    cleaned = _RE_INLINE_CODE.sub(r"\1", cleaned)
    cleaned = _RE_WIN_PATH.sub(_basename_from_path_match, cleaned)
    cleaned = _RE_UNIX_ABS_PATH.sub(_basename_from_path_match, cleaned)
    cleaned = _RE_REL_FILE_PATH.sub(r"\1", cleaned)
    cleaned = _RE_MD_TABLE_SEP.sub(" ", cleaned)
    cleaned = _RE_MD_HR.sub(" ", cleaned)
    cleaned = _RE_MD_HEADER.sub("", cleaned)
    cleaned = _RE_MD_QUOTE.sub("", cleaned)
    cleaned = _RE_MD_BULLET.sub("", cleaned)
    cleaned = _RE_BOLD_UNDERSCORE.sub(r"\1", cleaned)
    cleaned = _RE_ITALIC_UNDERSCORE.sub(r"\1", cleaned)
    cleaned = _RE_GARBAGE_SYMBOLS.sub(" ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    cleaned = re.sub(r"\s+([.,!?;:])", r"\1", cleaned)

    if not cleaned:
        return "I've updated the code." if had_code_block else ""

    if len(cleaned) <= max_chars:
        return cleaned

    head = cleaned[:max_chars]
    last_boundary: Optional[int] = None
    for m in _RE_SENTENCE_END.finditer(head):
        last_boundary = m.end()
    if last_boundary is not None and last_boundary >= 20:
        return head[:last_boundary].strip()

    truncated = cleaned[: max_chars - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    if not truncated:
        truncated = cleaned[: max_chars - 1].rstrip()
    return f"{truncated}."


def ensure_kokoro_models(model_path: Path, voices_path: Path) -> None:
    """Download official Kokoro ONNX v1.0 model files if not yet present."""
    model_path.parent.mkdir(parents=True, exist_ok=True)
    voices_path.parent.mkdir(parents=True, exist_ok=True)

    if not model_path.exists():
        logger.info("Downloading Kokoro model to %s...", model_path)
        tmp = model_path.with_suffix(".onnx.part")
        urllib.request.urlretrieve(KOKORO_MODEL_URL, tmp)
        tmp.replace(model_path)

    if not voices_path.exists():
        logger.info("Downloading Kokoro voices to %s...", voices_path)
        tmp = voices_path.with_suffix(".bin.part")
        urllib.request.urlretrieve(KOKORO_VOICES_URL, tmp)
        tmp.replace(voices_path)


def samples_to_pcm16(samples: np.ndarray | tuple[np.ndarray, int]) -> bytes:
    """Convert float32 samples directly to signed PCM16 bytes at their native sample rate (24kHz)."""
    if isinstance(samples, tuple):
        samples = samples[0]
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if len(arr) == 0:
        return b""
    peak = float(np.max(np.abs(arr)))
    if peak > 0.99:
        arr = (arr * (0.99 / peak)).astype(np.float32)
    pcm16 = np.round(arr * 32767.0).astype("<i2")
    return pcm16.tobytes()


def samples_to_wav(samples: np.ndarray | tuple[np.ndarray, int], sample_rate: int = KOKORO_SAMPLE_RATE_HZ) -> bytes:
    """Pack float32 samples into native-rate RIFF WAV bytes (24kHz for Desktop UI playback)."""
    sr = sample_rate
    if isinstance(samples, tuple):
        samples, sr = samples[0], int(samples[1])
    pcm_bytes = samples_to_pcm16(samples)
    if not pcm_bytes:
        return b""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sr)
        wav.writeframes(pcm_bytes)
    return buf.getvalue()


def resample_to_16khz_pcm16(samples: np.ndarray | tuple[np.ndarray, int], src_sr: int = KOKORO_SAMPLE_RATE_HZ) -> bytes:
    """Cleanly resample float32 audio to 16kHz mono signed PCM16 bytes for ESP32-S3 streaming."""
    if isinstance(samples, tuple):
        samples, src_sr = samples[0], int(samples[1])
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if len(arr) == 0:
        return b""

    if src_sr != AUDIO_SAMPLE_RATE_HZ:
        duration = len(arr) / float(src_sr)
        target_len = max(1, int(round(duration * AUDIO_SAMPLE_RATE_HZ)))
        x_old = np.linspace(0.0, 1.0, num=len(arr), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
        arr = np.interp(x_new, x_old, arr).astype(np.float32)

    peak = float(np.max(np.abs(arr))) if len(arr) else 0.0
    if peak > 0.99:
        arr = (arr * (0.99 / peak)).astype(np.float32)
    pcm16 = np.round(arr * 32767.0).astype("<i2")
    return pcm16.tobytes()


def iter_esp32_audio_downlink_payloads(
    pcm16_16khz: bytes,
    *,
    emotion_id: int = EmotionId.SPEAKING,
) -> Iterator[bytes]:
    """Chunk 16kHz mono PCM16 into 20ms (640-byte) ESP32 AudioDownlink payloads with visemes."""
    if not pcm16_16khz:
        return

    for offset in range(0, len(pcm16_16khz), AUDIO_FRAME_BYTES):
        chunk = pcm16_16khz[offset : offset + AUDIO_FRAME_BYTES]
        if len(chunk) < AUDIO_FRAME_BYTES:
            chunk = chunk + b"\x00" * (AUDIO_FRAME_BYTES - len(chunk))

        samples = np.frombuffer(chunk, dtype="<i2").astype(np.float32)
        rms = float(np.sqrt(np.mean(samples * samples))) if len(samples) else 0.0
        mouth_open = max(0, min(255, int(round(min(1.0, rms / 6500.0) * 255.0))))

        yield encode_audio_downlink_payload(
            chunk,
            emotion_id=emotion_id,
            viseme_mouth_open=mouth_open,
            eye_gaze_x=0,
            eye_gaze_y=0,
            audio_codec=AudioCodec.PCM16,
            flags=0,
        )


class KokoroTTS:
    """Natural neural TTS using kokoro-onnx with native 24kHz output & 16kHz ESP32 streaming."""

    def __init__(
        self,
        model_path: Path | str,
        voices_path: Path | str,
        *,
        default_voice: str = "af_heart",
        playback_enabled: bool = True,
        auto_download: bool = True,
    ) -> None:
        self.model_path = Path(model_path)
        self.voices_path = Path(voices_path)
        self.default_voice = default_voice
        self.playback_enabled = playback_enabled

        if auto_download:
            ensure_kokoro_models(self.model_path, self.voices_path)

        self._lock = threading.Lock()
        # Keep catalog/sanitization helpers importable when the optional neural TTS
        # runtime is not installed. The router and its tests do not need to load a
        # 300MB+ ONNX backend just to classify a command.
        try:
            from kokoro_onnx import Kokoro as KokoroRuntime
        except ImportError as exc:
            raise RuntimeError(
                "Kokoro TTS is unavailable. Install agentic-mode/requirements.txt "
                "or disable neural TTS before constructing KokoroTTS."
            ) from exc

        self._kokoro = KokoroRuntime(str(self.model_path), str(self.voices_path))
        if self.default_voice not in self._kokoro.voices:
            available = list(self._kokoro.voices.keys())
            if not available:
                raise RuntimeError("No voices found inside Kokoro voices file")
            self.default_voice = "af_heart" if "af_heart" in available else available[0]
        logger.info(
            "KokoroTTS ready: voice=%s (%d built-in voices) model=%s",
            self.default_voice,
            len(self._kokoro.voices),
            self.model_path.name,
        )

    def get_supported_catalog(self) -> dict[str, dict[str, Any]]:
        """Inspect loaded Kokoro voice pack and return supported languages & speakers."""
        return build_kokoro_catalog(self._kokoro.voices.keys())

    @staticmethod
    def samples_to_pcm16(samples: np.ndarray | tuple[np.ndarray, int]) -> bytes:
        return samples_to_pcm16(samples)

    def synthesize(
        self,
        text: str,
        *,
        voice: Optional[str] = None,
        speed: float = 1.0,
        lang: str = "en-us",
    ) -> tuple[np.ndarray, int]:
        """Synthesize float32 audio samples and sample rate (24kHz) via kokoro-onnx."""
        clean = sanitize_for_speech(text)
        if not clean:
            return np.zeros(0, dtype=np.float32), KOKORO_SAMPLE_RATE_HZ
        if clean != (text or "").strip():
            logger.debug("Sanitized TTS text: %r -> %r", text, clean)

        norm_lang = normalize_kokoro_language(lang)
        selected_voice = normalize_kokoro_voice(voice or self.default_voice, norm_lang)
        if selected_voice not in self._kokoro.voices:
            selected_voice = self.default_voice

        with self._lock:
            samples, sr = self._kokoro.create(
                clean,
                voice=selected_voice,
                speed=speed,
                lang=norm_lang,
            )
        return np.asarray(samples, dtype=np.float32), int(sr)

    def synthesize_pcm16_16khz(
        self,
        text: str,
        *,
        voice: Optional[str] = None,
        speed: float = 1.0,
        lang: str = "en-us",
    ) -> bytes:
        """Synthesize and export 16kHz mono PCM16 bytes ready for ESP32-S3 (0x11 frames)."""
        samples, sr = self.synthesize(text, voice=voice, speed=speed, lang=lang)
        return resample_to_16khz_pcm16(samples, sr)

    def play_blocking(self, samples: np.ndarray, sample_rate: int = KOKORO_SAMPLE_RATE_HZ) -> bool:
        """Play native 24kHz samples on laptop speakers (returns False if unavailable)."""
        if not self.playback_enabled or len(samples) == 0:
            return False
        try:
            sd.play(samples, samplerate=sample_rate, blocking=True)
            return True
        except Exception as exc:
            logger.warning("Laptop audio playback unavailable: %s", exc)
            return False

    async def speak(
        self,
        text: str,
        *,
        send_esp32_downlink: Optional[Callable[[bytes], Awaitable[None]]] = None,
        voice: Optional[str] = None,
        speed: float = 1.0,
        lang: str = "en-us",
    ) -> bytes:
        """Synthesize text, play on laptop speakers at native 24kHz, and stream 16kHz to ESP32-S3."""
        samples, sr = await asyncio.to_thread(
            self.synthesize, text, voice=voice, speed=speed, lang=lang
        )
        if len(samples) == 0:
            return b""

        pcm16_16k = resample_to_16khz_pcm16(samples, sr)

        async def _stream_esp32() -> None:
            if send_esp32_downlink is None:
                return
            for payload in iter_esp32_audio_downlink_payloads(pcm16_16k):
                await send_esp32_downlink(payload)
                await asyncio.sleep(0.018)

        playback_task = asyncio.to_thread(self.play_blocking, samples, sr)
        if send_esp32_downlink is not None:
            await asyncio.gather(playback_task, _stream_esp32())
        else:
            await playback_task

        return pcm16_16k
