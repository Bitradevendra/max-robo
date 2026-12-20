"""Kokoro ONNX Text-to-Speech Manager for LOBO.

Exclusively runs local kokoro-onnx (kokoro-v1.0.onnx + voices-v1.0.bin):
  - Generates clean native 24,000 Hz mono WAV bytes for Desktop Web UI playback.
  - Cleanly resamples to 16,000 Hz PCM16 (0x11 frames) ONLY when streaming to ESP32-S3.
  - Exposes ONLY Kokoro's 9 real supported languages and 54 built-in speakers.
"""

from __future__ import annotations

import asyncio
import io
import logging
import threading
import uuid
import wave
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

import numpy as np

from .tts_kokoro import (
    FALLBACK_LANGUAGE_CATALOG,
    KOKORO_SAMPLE_RATE_HZ,
    KokoroTTS,
    build_kokoro_catalog,
    iter_esp32_audio_downlink_payloads,
    normalize_kokoro_language,
    normalize_kokoro_voice,
    resample_to_16khz_pcm16,
    resolve_language_with_fallback,
    samples_to_pcm16,
    sanitize_for_speech,
)

logger = logging.getLogger(__name__)


def pcm16_to_wav(pcm_data: bytes, sample_rate: int = KOKORO_SAMPLE_RATE_HZ) -> bytes:
    """Pack signed mono PCM16 bytes into standard RIFF WAV format."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm_data)
    return buf.getvalue()


class MultiTTSManager:
    """Kokoro-only TTS Manager producing crisp 24kHz WAV for UI and 16kHz PCM for ESP32."""

    def __init__(
        self,
        *,
        kokoro_tts: Optional[KokoroTTS] = None,
        default_engine: str = "kokoro",
        default_language: str = "en-us",
        default_voice: str = "af_heart",
        audio_cache_dir: Optional[Path] = None,
        playback_enabled: bool = True,
    ) -> None:
        self.kokoro_tts = kokoro_tts
        self.engine = "kokoro"
        lang_info = resolve_language_with_fallback(default_language)
        self.requested_language = lang_info["requested"]
        self.fallback_required = bool(lang_info["requires_fallback"])
        self.fallback_note = str(lang_info["note"] or "")
        self.language = str(lang_info["kokoro_language"])
        self.voice = normalize_kokoro_voice(default_voice, self.language)
        self.playback_enabled = playback_enabled
        self.audio_cache_dir = (
            audio_cache_dir or (Path(__file__).resolve().parent.parent / "data" / "audio")
        )
        self.audio_cache_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._audio_counter: int = 0
        self._current_audio_id: Optional[str] = None
        self._audio_buffers: dict[str, bytes] = {}
        self._last_wav_bytes: bytes = b""
        self._audio_invalidated: bool = False
        self._synthesis_in_progress: bool = False

    def _ensure_kokoro_loaded(self) -> KokoroTTS:
        if self.kokoro_tts is not None:
            return self.kokoro_tts
        root = Path(__file__).resolve().parent.parent
        model_path = root / "models" / "kokoro" / "kokoro-v1.0.onnx"
        voices_path = root / "models" / "kokoro" / "voices-v1.0.bin"
        self.kokoro_tts = KokoroTTS(
            model_path,
            voices_path,
            default_voice=self.voice,
            playback_enabled=self.playback_enabled,
        )
        return self.kokoro_tts

    def reconfigure(
        self,
        engine: str | None = None,
        language: str | None = None,
        voice: str | None = None,
    ) -> None:
        self.engine = "kokoro"
        if language:
            lang_info = resolve_language_with_fallback(language)
            self.requested_language = str(lang_info["requested"])
            self.fallback_required = bool(lang_info["requires_fallback"])
            self.fallback_note = str(lang_info["note"] or "")
            self.language = str(lang_info["kokoro_language"])
            if self.fallback_required:
                logger.warning(
                    "TTS language %s requires online/OS voice fallback: %s",
                    self.requested_language,
                    self.fallback_note,
                )
        if voice:
            self.voice = normalize_kokoro_voice(voice, self.language)
        elif language:
            self.voice = normalize_kokoro_voice(self.voice, self.language)
        logger.info(
            "MultiTTSManager (Kokoro) reconfigured: requested_lang=%s active_lang=%s voice=%s fallback=%s",
            self.requested_language,
            self.language,
            self.voice,
            self.fallback_required,
        )

    def get_catalog(self) -> dict[str, Any]:
        """Return Kokoro ONNX v1.0 languages plus fallback catalog entries (e.g. Telugu te-IN)."""
        if self.kokoro_tts is not None:
            languages = dict(self.kokoro_tts.get_supported_catalog())
        else:
            languages = dict(build_kokoro_catalog())
        for code, meta in FALLBACK_LANGUAGE_CATALOG.items():
            languages[code] = {
                "language_code": meta["language_code"],
                "language_name": meta["language_name"],
                "default_voice": meta["default_voice"],
                "engine": meta["engine"],
                "requires_fallback": True,
                "note": meta["note"],
                "voices": [dict(v) for v in meta["voices"]],
            }
        return {
            "engine": "kokoro",
            "sample_rate_hz": KOKORO_SAMPLE_RATE_HZ,
            "current": {
                "engine": "kokoro",
                "language": self.language,
                "requested_language": self.requested_language,
                "voice": self.voice,
                "fallback_required": self.fallback_required,
                "fallback_note": self.fallback_note,
            },
            "languages": languages,
        }

    def invalidate_audio(self) -> None:
        """Clear latest WAV buffer at turn start so stale prior audio is never served."""
        with self._lock:
            self._last_wav_bytes = b""
            self._current_audio_id = None
            self._audio_invalidated = True
        try:
            wav_file = self.audio_cache_dir / "latest_reply.wav"
            if wav_file.exists():
                wav_file.unlink()
        except Exception:
            pass

    @property
    def current_audio_id(self) -> Optional[str]:
        with self._lock:
            return self._current_audio_id

    @property
    def synthesis_in_progress(self) -> bool:
        with self._lock:
            return self._synthesis_in_progress

    def get_wav_by_id(self, audio_id: str) -> bytes:
        """Fetch an immutable synthesized WAV buffer by audio_id (or 'last')."""
        clean_id = (audio_id or "").strip()
        if clean_id.endswith(".wav"):
            clean_id = clean_id[:-4]
        if clean_id in ("", "last"):
            return self.last_wav_bytes
        with self._lock:
            return self._audio_buffers.get(clean_id, b"")

    @property
    def last_wav_bytes(self) -> bytes:
        with self._lock:
            if self._synthesis_in_progress or self._audio_invalidated:
                return b""
            if self._last_wav_bytes:
                return self._last_wav_bytes
        wav_file = self.audio_cache_dir / "latest_reply.wav"
        if wav_file.is_file():
            return wav_file.read_bytes()
        return b""

    async def speak(
        self,
        text: str,
        *,
        send_esp32_downlink: Optional[Callable[[bytes], Awaitable[None]]] = None,
        voice: Optional[str] = None,
        language: Optional[str] = None,
        play_local: Optional[bool] = None,
        on_wav_ready: Optional[Callable[[str, bytes], Awaitable[None]]] = None,
    ) -> bytes:
        """Synthesize via Kokoro at 24kHz, cache WAV with unique audio_id, emit ready callback, and stream 16kHz to ESP32."""
        self.invalidate_audio()
        clean_text = sanitize_for_speech(text)
        if not clean_text:
            return b""

        with self._lock:
            self._synthesis_in_progress = True

        audio_id: Optional[str] = None
        wav_bytes = b""
        try:
            kokoro = self._ensure_kokoro_loaded()
            lang_info = resolve_language_with_fallback(language or self.requested_language or self.language)
            if lang_info["requires_fallback"]:
                logger.warning(
                    "TTS speak requested %s; Kokoro cannot synthesize it natively. %s",
                    lang_info["requested"],
                    lang_info["note"],
                )
            chosen_lang = str(lang_info["kokoro_language"])
            chosen_voice = normalize_kokoro_voice(voice or self.voice, chosen_lang)

            samples, sr = await asyncio.to_thread(
                kokoro.synthesize,
                clean_text,
                voice=chosen_voice,
                lang=chosen_lang,
            )
            if len(samples) == 0:
                return b""

            # Serve native 24,000 Hz WAV for Desktop UI playback (zero downsampling)
            pcm16_native = samples_to_pcm16(samples)
            wav_bytes = pcm16_to_wav(pcm16_native, sample_rate=int(sr))

            try:
                tmp_wav = self.audio_cache_dir / f"latest_reply.{uuid.uuid4().hex[:8]}.wav.tmp"
                tmp_wav.write_bytes(wav_bytes)
                tmp_wav.replace(self.audio_cache_dir / "latest_reply.wav")
            except Exception as exc:
                logger.warning("Failed to write cached audio WAV: %s", exc)

            with self._lock:
                self._audio_counter += 1
                audio_id = f"aud-{self._audio_counter}-{uuid.uuid4().hex[:8]}"
                self._audio_buffers[audio_id] = wav_bytes
                while len(self._audio_buffers) > 12:
                    oldest_key = next(iter(self._audio_buffers))
                    if oldest_key != audio_id:
                        self._audio_buffers.pop(oldest_key, None)
                    else:
                        break
                self._current_audio_id = audio_id
                self._last_wav_bytes = wav_bytes
                self._audio_invalidated = False
                self._synthesis_in_progress = False
        finally:
            with self._lock:
                self._synthesis_in_progress = False

        if audio_id and wav_bytes and on_wav_ready is not None:
            await on_wav_ready(audio_id, wav_bytes)

        # Stream 16 kHz resampled 640-byte frames ONLY to ESP32-S3 hardware if connected
        if send_esp32_downlink is not None:
            pcm16_16k = resample_to_16khz_pcm16(samples, int(sr))
            await self._stream_to_esp32(pcm16_16k, send_esp32_downlink)

        # Native 24 kHz host speaker playback when requested
        should_play = self.playback_enabled if play_local is None else play_local
        if should_play:
            await asyncio.to_thread(self._play_locally, samples, int(sr))

        return wav_bytes

    async def _stream_to_esp32(
        self,
        pcm16_16k: bytes,
        send_esp32_downlink: Callable[[bytes], Awaitable[None]],
    ) -> None:
        for payload in iter_esp32_audio_downlink_payloads(pcm16_16k):
            await send_esp32_downlink(payload)
            await asyncio.sleep(0.018)

    def _play_locally(self, samples: np.ndarray, sample_rate: int = KOKORO_SAMPLE_RATE_HZ) -> None:
        """Play native 24kHz float32 audio on host speakers via sounddevice."""
        try:
            import sounddevice as sd

            sd.play(np.asarray(samples, dtype=np.float32), samplerate=sample_rate, blocking=False)
        except Exception:
            pass
