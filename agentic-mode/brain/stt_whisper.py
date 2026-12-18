"""Real Speech-to-Text (faster-whisper) gated by real Silero VAD.

Never transcribes silence. Uses CUDA int8_float16 on RTX 5050 (<600 MB VRAM)
with automatic CPU int8 fallback when CUDA libraries or GPU are unavailable.
"""

from __future__ import annotations

import ctypes
import logging
import os
import site
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Optional

import numpy as np
import sounddevice as sd

if TYPE_CHECKING:
    from faster_whisper import WhisperModel

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16000
VAD_WINDOW_SAMPLES = 512  # 32ms @ 16kHz (required by Silero VAD v5/v6)

_CUDA_LIBS_PRELOADED = False
_CUDA_PRELOAD_LOCK = threading.Lock()


def _preload_venv_cuda12_libs() -> None:
    """Preload pip-installed CUDA 12 cublas/cudnn shared libraries if present."""
    global _CUDA_LIBS_PRELOADED
    with _CUDA_PRELOAD_LOCK:
        if _CUDA_LIBS_PRELOADED:
            return
        _CUDA_LIBS_PRELOADED = True

        candidate_dirs: list[Path] = []
        for sp in [*site.getsitepackages(), site.getusersitepackages()]:
            if not sp:
                continue
            sp_path = Path(sp)
            for sub in (
                sp_path / "nvidia" / "cublas" / "lib",
                sp_path / "nvidia" / "cudnn" / "lib",
                sp_path / "nvidia" / "cublas" / "bin",
                sp_path / "nvidia" / "cudnn" / "bin",
            ):
                if sub.is_dir():
                    candidate_dirs.append(sub)

        if sys.platform == "win32":
            for d in candidate_dirs:
                try:
                    os.add_dll_directory(str(d))
                except OSError:
                    pass
            return

        lib_names = (
            "libcublasLt.so.12",
            "libcublas.so.12",
            "libcudnn.so.9",
            "libcudnn_ops.so.9",
            "libcudnn_cnn.so.9",
        )
        for d in candidate_dirs:
            for lib_name in lib_names:
                lib_path = d / lib_name
                if lib_path.exists():
                    try:
                        ctypes.CDLL(str(lib_path), mode=ctypes.RTLD_GLOBAL)
                    except OSError as exc:
                        logger.debug("Optional preload %s skipped: %s", lib_path, exc)


def pcm16_to_float32(pcm_bytes: bytes) -> np.ndarray:
    """Convert little-endian 16-bit signed PCM bytes to normalized float32 [-1, 1]."""
    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)
    arr = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32)
    return arr / 32768.0


class WhisperSTT:
    """faster-whisper STT gated by Silero VAD (zero fabricated transcripts)."""

    def __init__(
        self,
        model_size: str = "base.en",
        device: str = "auto",
        vad_threshold: float = 0.45,
        language: Optional[str] = "auto",
    ) -> None:
        self.model_size = model_size
        self.requested_device = device
        self.vad_threshold = vad_threshold
        if language == "auto":
            self.language: Optional[str] = "en" if str(model_size).endswith(".en") else None
        else:
            self.language = (language or "").strip() or None
        self.active_device = "cpu"
        self.active_compute_type = "int8"

        self._vad_lock = threading.Lock()
        self._stt_lock = threading.Lock()
        try:
            from silero_vad import load_silero_vad
        except ImportError as exc:
            raise RuntimeError(
                "Silero VAD is unavailable. Install agentic-mode/requirements.txt "
                "before constructing WhisperSTT."
            ) from exc
        self._vad_model = load_silero_vad(onnx=True)
        self._whisper_runtime: Any = None
        self._model = self._load_whisper_model(model_size, device)

        self._mic_stop_event = threading.Event()
        self._mic_thread: Optional[threading.Thread] = None

    def _load_whisper_model(self, model_size: str, device: str) -> WhisperModel:
        try:
            from faster_whisper import WhisperModel as WhisperRuntime
        except ImportError as exc:
            raise RuntimeError(
                "faster-whisper is unavailable. Install agentic-mode/requirements.txt "
                "before constructing WhisperSTT."
            ) from exc

        self._whisper_runtime = WhisperRuntime
        if device in {"auto", "cuda"}:
            _preload_venv_cuda12_libs()
            try:
                import ctranslate2

                if ctranslate2.get_cuda_device_count() > 0:
                    model = WhisperRuntime(
                        model_size,
                        device="cuda",
                        compute_type="int8_float16",
                    )
                    # Run a tiny warmup inference to ensure cuBLAS/cuDNN actually load
                    segs, _ = model.transcribe(
                        np.zeros(SAMPLE_RATE // 2, dtype=np.float32),
                        language="en",
                        beam_size=1,
                    )
                    list(segs)
                    self.active_device = "cuda"
                    self.active_compute_type = "int8_float16"
                    logger.info(
                        "WhisperSTT ready: model=%s device=cuda compute=int8_float16",
                        model_size,
                    )
                    return model
            except Exception as exc:
                if device == "cuda":
                    logger.warning(
                        "Requested CUDA Whisper failed (%s); falling back to CPU int8",
                        exc,
                    )
                else:
                    logger.info("Whisper CUDA unavailable (%s); using CPU int8", exc)

        model = WhisperRuntime(model_size, device="cpu", compute_type="int8")
        self.active_device = "cpu"
        self.active_compute_type = "int8"
        logger.info("WhisperSTT ready: model=%s device=cpu compute=int8", model_size)
        return model

    def speech_probability(self, chunk_f32: np.ndarray) -> float:
        """Compute Silero VAD speech probability [0, 1] for a 512-sample 16kHz window."""
        if len(chunk_f32) < VAD_WINDOW_SAMPLES:
            padded = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
            padded[: len(chunk_f32)] = chunk_f32
            chunk_f32 = padded
        elif len(chunk_f32) > VAD_WINDOW_SAMPLES:
            chunk_f32 = chunk_f32[:VAD_WINDOW_SAMPLES]

        import torch

        tensor = torch.from_numpy(np.ascontiguousarray(chunk_f32, dtype=np.float32))
        with self._vad_lock:
            prob = float(self._vad_model(tensor, SAMPLE_RATE).item())
        return prob

    def has_speech(self, audio_f32: np.ndarray) -> tuple[bool, float]:
        """Gate audio through Silero VAD across 512-sample frames; reset VAD state afterward."""
        if audio_f32 is None or len(audio_f32) == 0:
            return False, 0.0

        import torch

        audio_f32 = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
        max_prob = 0.0
        speech_frames = 0

        with self._vad_lock:
            if hasattr(self._vad_model, "reset_states"):
                self._vad_model.reset_states()
            for start in range(0, len(audio_f32), VAD_WINDOW_SAMPLES):
                win = audio_f32[start : start + VAD_WINDOW_SAMPLES]
                if len(win) < VAD_WINDOW_SAMPLES:
                    padded = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
                    padded[: len(win)] = win
                    win = padded
                tensor = torch.from_numpy(np.ascontiguousarray(win, dtype=np.float32))
                prob = float(self._vad_model(tensor, SAMPLE_RATE).item())
                if prob > max_prob:
                    max_prob = prob
                if prob >= self.vad_threshold:
                    speech_frames += 1
            if hasattr(self._vad_model, "reset_states"):
                self._vad_model.reset_states()

        return speech_frames >= 2, max_prob

    def transcribe_audio(self, audio_f32: np.ndarray) -> str:
        """Transcribe 16kHz float32 audio ONLY if Silero VAD detects real speech."""
        if audio_f32 is None or len(audio_f32) < SAMPLE_RATE // 10:
            return ""

        audio_f32 = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
        speech_detected, max_prob = self.has_speech(audio_f32)
        if not speech_detected:
            logger.debug("Silero VAD suppressed silence/noise (max_prob=%.3f)", max_prob)
            return ""

        with self._stt_lock:
            transcribe_kwargs: dict[str, object] = {"beam_size": 2, "vad_filter": False}
            if self.language:
                transcribe_kwargs["language"] = self.language
            try:
                segments, _ = self._model.transcribe(
                    audio_f32,
                    **transcribe_kwargs,  # type: ignore[arg-type]
                )
                text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
                return text
            except Exception as exc:
                # If CUDA fails mid-run, transparently degrade to CPU int8 once
                if self.active_device == "cuda":
                    logger.warning("CUDA transcribe failed (%s); falling back to CPU int8", exc)
                    self._model = self._whisper_runtime(
                        self.model_size, device="cpu", compute_type="int8"
                    )
                    self.active_device = "cpu"
                    self.active_compute_type = "int8"
                    segments, _ = self._model.transcribe(
                        audio_f32,
                        **transcribe_kwargs,  # type: ignore[arg-type]
                    )
                    return " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()
                raise

    def transcribe_pcm16(self, pcm_bytes: bytes) -> str:
        """Convert 16kHz mono PCM16 bytes and transcribe if Silero VAD detects speech."""
        return self.transcribe_audio(pcm16_to_float32(pcm_bytes))

    def capture_utterance_from_mic(
        self,
        *,
        max_duration_sec: float = 8.0,
        silence_hangover_sec: float = 0.85,
        initial_wait_sec: float = 3.5,
    ) -> str:
        """Capture one spoken utterance from the laptop microphone gated by Silero VAD."""
        frames: list[np.ndarray] = []
        speech_started = False
        last_speech_time = time.monotonic()
        start_time = time.monotonic()

        with sd.InputStream(
            samplerate=SAMPLE_RATE,
            channels=1,
            dtype="float32",
            blocksize=VAD_WINDOW_SAMPLES,
        ) as stream:
            while True:
                now = time.monotonic()
                if now - start_time >= max_duration_sec:
                    break
                if not speech_started and (now - start_time) >= initial_wait_sec:
                    break
                if speech_started and (now - last_speech_time) >= silence_hangover_sec:
                    break

                data, _ = stream.read(VAD_WINDOW_SAMPLES)
                chunk = data[:, 0].copy()
                prob = self.speech_probability(chunk)

                if prob >= self.vad_threshold:
                    if not speech_started:
                        speech_started = True
                    last_speech_time = now
                    frames.append(chunk)
                elif speech_started:
                    frames.append(chunk)

        if not speech_started or not frames:
            return ""
        audio = np.concatenate(frames)
        return self.transcribe_audio(audio)

    def start_continuous_mic_loop(
        self,
        on_transcript: Callable[[str], None],
        *,
        on_speech_start: Optional[Callable[[], None]] = None,
        silence_hangover_sec: float = 0.85,
    ) -> None:
        """Start background Silero-VAD mic listener feeding utterances to on_transcript."""
        if self._mic_thread is not None and self._mic_thread.is_alive():
            return
        self._mic_stop_event.clear()

        def _worker() -> None:
            ring_pre: list[np.ndarray] = []
            utterance: list[np.ndarray] = []
            speaking = False
            last_speech_ts = 0.0

            try:
                with sd.InputStream(
                    samplerate=SAMPLE_RATE,
                    channels=1,
                    dtype="float32",
                    blocksize=VAD_WINDOW_SAMPLES,
                ) as stream:
                    while not self._mic_stop_event.is_set():
                        data, _ = stream.read(VAD_WINDOW_SAMPLES)
                        chunk = data[:, 0].copy()
                        prob = self.speech_probability(chunk)
                        now = time.monotonic()

                        if prob >= self.vad_threshold:
                            if not speaking:
                                speaking = True
                                utterance = list(ring_pre)
                                if on_speech_start:
                                    try:
                                        on_speech_start()
                                    except Exception:
                                        pass
                            last_speech_ts = now
                            utterance.append(chunk)
                        elif speaking:
                            utterance.append(chunk)
                            if (now - last_speech_ts) >= silence_hangover_sec:
                                audio = np.concatenate(utterance)
                                speaking = False
                                utterance.clear()
                                text = self.transcribe_audio(audio)
                                if text:
                                    try:
                                        on_transcript(text)
                                    except Exception as exc:
                                        logger.error("on_transcript callback error: %s", exc)
                        else:
                            ring_pre.append(chunk)
                            if len(ring_pre) > 8:
                                ring_pre.pop(0)
            except Exception as exc:
                logger.warning("Continuous mic loop stopped: %s", exc)

        self._mic_thread = threading.Thread(
            target=_worker, name="whisper-mic-vad", daemon=True
        )
        self._mic_thread.start()

    def stop_continuous_mic_loop(self) -> None:
        self._mic_stop_event.set()
        if self._mic_thread is not None and self._mic_thread.is_alive():
            self._mic_thread.join(timeout=2.0)
