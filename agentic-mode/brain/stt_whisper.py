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


_BANDPASS_SOS: Any = None
_BANDPASS_INIT_FAILED = False


def apply_speech_bandpass(audio_f32: np.ndarray, sample_rate: int = SAMPLE_RATE) -> np.ndarray:
    """Apply lightweight 85Hz-7500Hz Butterworth bandpass to cut fan/desk rumble and USB hiss."""
    global _BANDPASS_SOS, _BANDPASS_INIT_FAILED
    arr = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
    if _BANDPASS_INIT_FAILED or len(arr) < 256 or float(np.std(arr)) <= 1e-4:
        return arr
    try:
        if _BANDPASS_SOS is None:
            from scipy.signal import butter

            nyq = 0.5 * float(sample_rate)
            _BANDPASS_SOS = butter(4, [85.0 / nyq, min(7500.0, nyq * 0.94) / nyq], btype="bandpass", output="sos")
        from scipy.signal import sosfiltfilt

        return np.asarray(sosfiltfilt(_BANDPASS_SOS, arr), dtype=np.float32)
    except Exception:
        _BANDPASS_INIT_FAILED = True
        return arr


def prepare_speech_audio(
    audio_f32: np.ndarray,
    *,
    target_peak: float = 0.50,
    max_gain: float = 6.0,
) -> tuple[np.ndarray, float, float]:
    """Bandpass-filter, center DC offset, and gently amplify soft speech without blowing up room noise."""
    arr = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
    if len(arr) == 0:
        return arr, 0.0, 0.0
    ac_rms = float(np.std(arr))
    if ac_rms > 1e-4:
        arr = arr - float(np.mean(arr))
        if len(arr) >= 256:
            arr = apply_speech_bandpass(arr)
    raw_peak = float(np.max(np.abs(arr)))
    raw_rms = float(np.sqrt(np.mean(arr * arr)))
    if 0.008 <= raw_peak < target_peak and raw_rms >= 0.0022:
        gain = min(max_gain, target_peak / max(raw_peak, 1e-6))
        arr = np.clip(arr * gain, -0.98, 0.98).astype(np.float32)
    return arr, raw_peak, raw_rms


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
        # Keep a dedicated Silero instance for offline clip checks so HTTP/batch calls
        # never wipe the live streaming VAD hidden state via reset_states().
        self._clip_vad_model: Any = load_silero_vad(onnx=True)
        self._clip_vad_lock = threading.Lock()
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

        clip_model = getattr(self, "_clip_vad_model", None) or self._vad_model
        clip_lock = getattr(self, "_clip_vad_lock", self._vad_lock)
        with clip_lock:
            if hasattr(clip_model, "reset_states"):
                clip_model.reset_states()
            for start in range(0, len(audio_f32), VAD_WINDOW_SAMPLES):
                win = audio_f32[start : start + VAD_WINDOW_SAMPLES]
                if len(win) < VAD_WINDOW_SAMPLES:
                    padded = np.zeros(VAD_WINDOW_SAMPLES, dtype=np.float32)
                    padded[: len(win)] = win
                    win = padded
                tensor = torch.from_numpy(np.ascontiguousarray(win, dtype=np.float32))
                prob = float(clip_model(tensor, SAMPLE_RATE).item())
                if prob > max_prob:
                    max_prob = prob
                if prob >= self.vad_threshold:
                    speech_frames += 1
            if hasattr(clip_model, "reset_states"):
                clip_model.reset_states()

        return speech_frames >= 2, max_prob

    @staticmethod
    def _trim_audio_silence(audio_f32: np.ndarray, pad_samples: int = 1920) -> np.ndarray:
        """Trim leading/trailing near-silence while keeping a ~120ms safety pad."""
        if len(audio_f32) <= int(SAMPLE_RATE * 0.65):
            return audio_f32
        frame_len = max(1, SAMPLE_RATE // 50)
        n_frames = len(audio_f32) // frame_len
        if n_frames <= 4:
            return audio_f32
        frames = audio_f32[: n_frames * frame_len].reshape(n_frames, frame_len)
        frame_rms = np.sqrt(np.mean(frames * frames, axis=1))
        frame_peak = np.max(np.abs(frames), axis=1)
        noise_floor = float(np.percentile(frame_rms, 10))
        thresh = max(noise_floor * 2.2, 0.0012)
        active = np.flatnonzero((frame_rms >= thresh) | (frame_peak >= max(thresh * 2.5, 0.0045)))
        if active.size == 0:
            return audio_f32
        start_idx = max(0, int(active[0]) * frame_len - pad_samples)
        end_idx = min(len(audio_f32), (int(active[-1]) + 1) * frame_len + pad_samples)
        if end_idx - start_idx < int(SAMPLE_RATE * 0.25) or (end_idx - start_idx) >= int(len(audio_f32) * 0.90):
            return audio_f32
        return np.ascontiguousarray(audio_f32[start_idx:end_idx], dtype=np.float32)

    def transcribe_audio(self, audio_f32: np.ndarray, *, skip_vad: bool = False) -> str:
        """Transcribe 16kHz float32 audio (Silero VAD-gated unless caller already VAD-gated)."""
        if audio_f32 is None or len(audio_f32) < SAMPLE_RATE // 10:
            return ""

        audio_f32 = self._trim_audio_silence(audio_f32)
        norm_audio, raw_peak, raw_rms = prepare_speech_audio(audio_f32)
        if raw_rms < 0.0020 or (raw_peak < 0.009 and raw_rms < 0.0030):
            logger.debug("Suppressed low-energy ambient audio (rms=%.5f, peak=%.5f)", raw_rms, raw_peak)
            return ""
        if not skip_vad:
            speech_detected, max_prob = self.has_speech(norm_audio)
            if not speech_detected:
                logger.debug("Silero VAD suppressed silence/noise (max_prob=%.3f)", max_prob)
                return ""

        audio_f32 = norm_audio

        def _collect_clean_text(segments: Any) -> str:
            parts: list[str] = []
            for seg in segments:
                seg_text = str(getattr(seg, "text", "") or "").strip()
                if not seg_text:
                    continue
                no_speech_prob = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                avg_logprob = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
                comp_ratio = float(getattr(seg, "compression_ratio", 0.0) or 0.0)
                if no_speech_prob > 0.60:
                    continue
                if avg_logprob < -0.95 and no_speech_prob > 0.28:
                    continue
                if comp_ratio > 2.4:
                    continue
                parts.append(seg_text)
            return " ".join(parts).strip()

        with self._stt_lock:
            lang_code = (self.language or "").strip().lower()
            is_indic = lang_code.startswith(("te", "hi"))
            transcribe_kwargs: dict[str, object] = {
                "beam_size": 1,
                "temperature": 0.0,
                "without_timestamps": True,
                "max_new_tokens": 192 if is_indic else 64,
                "repetition_penalty": 1.15,
                "no_repeat_ngram_size": 3,
                "vad_filter": False,
                "condition_on_previous_text": False,
                "no_speech_threshold": 0.6,
                "log_prob_threshold": -1.0,
                "compression_ratio_threshold": 2.2,
            }
            hotwords = os.getenv("WHISPER_HOTWORDS", "").strip()
            # Never pass English hotwords (e.g. "Hey Max") when decoding Telugu/Hindi:
            # they bias large-v3-turbo toward Latin/English transliteration.
            if hotwords and (not lang_code or lang_code.startswith("en")):
                transcribe_kwargs["hotwords"] = hotwords
            if self.language:
                transcribe_kwargs["language"] = self.language
            try:
                segments, _ = self._model.transcribe(
                    audio_f32,
                    **transcribe_kwargs,  # type: ignore[arg-type]
                )
                return _collect_clean_text(segments)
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
                    return _collect_clean_text(segments)
                raise

    def transcribe_indic_cloud(self, audio_f32: np.ndarray, *, timeout_sec: float = 4.0) -> str:
        """Transcribe VAD-gated Telugu/Hindi speech via Google Web Speech (speech_recognition).

        Returns "" on unsupported language, LOBO_INDIC_CLOUD_STT=0, empty audio, or network failure
        so callers can fall back seamlessly to local Whisper.
        """
        lang_code = (self.language or "").strip().lower()
        if lang_code.startswith("te"):
            locale = "te-IN"
        elif lang_code.startswith("hi"):
            locale = "hi-IN"
        else:
            return ""
        if os.getenv("LOBO_INDIC_CLOUD_STT", "1").strip().lower() in ("0", "false", "no"):
            return ""
        arr = np.asarray(audio_f32, dtype=np.float32).reshape(-1)
        if len(arr) < SAMPLE_RATE // 10:
            return ""
        try:
            import speech_recognition as sr  # type: ignore

            arr = self._trim_audio_silence(arr)
            norm_audio, raw_peak, raw_rms = prepare_speech_audio(arr)
            if raw_rms < 0.0020 or (raw_peak < 0.009 and raw_rms < 0.0030):
                return ""
            pcm16 = np.clip(norm_audio * 32767.0, -32768.0, 32767.0).astype("<i2").tobytes()
            rec = sr.Recognizer()
            rec.operation_timeout = max(1.5, float(timeout_sec))
            ad = sr.AudioData(pcm16, SAMPLE_RATE, 2)
            out = str(rec.recognize_google(ad, language=locale) or "").strip()
            if out:
                logger.info("Indic cloud STT (%s) decoded %d chars", locale, len(out))
            return out
        except Exception as exc:
            logger.debug("Indic cloud STT (%s) unavailable (%s); using local Whisper", locale, exc)
            return ""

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
