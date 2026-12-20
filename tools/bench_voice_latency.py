#!/usr/bin/env python3
"""R1 10-question full-turn latency benchmark (speech-end -> STT -> route -> TTS first audio).

Uses real local Faster-Whisper + PCBrainRouter + KokoroTTS (with stubbed OS side-effects by
default so benchmarks never spam desktop apps or leak actions). Supports real recorded WAV
clips via `--wav-dir <path>` or synthesizes the 10-question corpus via KokoroTTS and labels
the output source explicitly (`recorded_wav` vs `synthetic_kokoro`).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("HF_HUB_OFFLINE", "1")
sys.path.insert(0, str(REPO_ROOT / "agentic-mode"))
sys.path.insert(0, str(REPO_ROOT / "services" / "pc-voice-brain"))

import brain_router
from brain.stt_whisper import WhisperSTT
from brain.tts_kokoro import KokoroTTS, resample_to_16khz_pcm16

KOKORO_MODEL = REPO_ROOT / "agentic-mode" / "models" / "kokoro" / "kokoro-v1.0.onnx"
KOKORO_VOICES = REPO_ROOT / "agentic-mode" / "models" / "kokoro" / "voices-v1.0.bin"

TEN_QUESTIONS: list[tuple[str, str]] = [
    ("q01_time", "What time is it right now?"),
    ("q02_date", "What is today's date?"),
    ("q03_battery", "What is my battery level?"),
    ("q04_cpu_ram", "What is my CPU and RAM usage?"),
    ("q05_combo", "What is the date, time, and battery level?"),
    ("q06_media", "What song is playing right now?"),
    ("q07_notifs", "Read my notifications."),
    ("q08_open_chrome", "Open Chrome."),
    ("q09_volume", "Set volume to 50 percent."),
    ("q10_lock", "Lock the screen."),
]


def _load_wav_16k(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        raw = wf.readframes(wf.getnframes())
        sr = wf.getframerate()
        ch = wf.getnchannels()
    arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        arr = arr.reshape(-1, ch).mean(axis=1)
    if sr != 16000:
        pcm = resample_to_16khz_pcm16(arr, sr)
        arr = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    return arr


async def run_benchmark(wav_dir: Path | None, out_path: Path, live_tools: bool) -> dict[str, Any]:
    tts = KokoroTTS(KOKORO_MODEL, KOKORO_VOICES, default_voice="af_heart", playback_enabled=False)
    stt = WhisperSTT(model_size=os.getenv("WHISPER_MODEL", "base.en"), vad_threshold=0.25, language="en")

    if not live_tools:
        orig_exec = brain_router.execute_unified_tool

        def _stub_tool(name: str, args: dict[str, Any] | None, _ctx: Any) -> dict[str, Any]:
            if name == "system_stats":
                return orig_exec(name, args, _ctx)
            a = dict(args or {})
            if name == "read_notifications":
                return {
                    "ok": True,
                    "notifications": [
                        {"app": "WhatsApp", "title": "Team Sync", "body": "Starting in 5 minutes"},
                        {"app": "Mail", "title": "Invoice", "body": "Approved"},
                    ],
                }
            if name == "os_media_control":
                return {"ok": True, "verified": True, "volume": a.get("levelPct", 50)}
            return {"ok": True, "verified": True, "app": a.get("app_name", "chrome")}

        brain_router.execute_unified_tool = _stub_tool  # type: ignore[assignment]

    ctx = brain_router.RouterContext(
        media_state={"title": "Midnight City", "artist": "M83"},
        recent_notifications=[
            {"app": "WhatsApp", "title": "Team Sync", "body": "Starting in 5 minutes"},
            {"app": "Mail", "title": "Invoice", "body": "Approved"},
        ],
    )
    router = brain_router.PCBrainRouter(ctx)

    # Pre-warm audio pipeline once (matches live running server)
    _ = stt.transcribe_audio(np.zeros(8000, dtype=np.float32))
    _ = tts.synthesize("Ready.", voice="af_heart", speed=1.0, lang="en-us")

    rows: list[dict[str, Any]] = []
    source_used = "recorded_wav" if wav_dir else "synthetic_kokoro"
    for qid, text in TEN_QUESTIONS:
        wav_file = (wav_dir / f"{qid}.wav") if wav_dir else None
        if wav_file and wav_file.is_file():
            audio = _load_wav_16k(wav_file)
            item_source = "recorded_wav"
        else:
            samples, sr = tts._kokoro.create(text, voice="am_adam", speed=1.05, lang="en-us")
            pcm16 = resample_to_16khz_pcm16(np.asarray(samples, dtype=np.float32), sr)
            audio = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
            item_source = "synthetic_kokoro"
            source_used = "synthetic_kokoro" if wav_dir is None else "mixed"

        # Measure full post-speech-end latency: STT -> route -> TTS first sentence (time-to-first-audio)
        # and also record full blocking reply synthesis separately for honesty.
        t0 = time.monotonic()
        heard = stt.transcribe_audio(audio, skip_vad=True)
        t_stt = time.monotonic()
        reply = await router.route(heard or text)
        t_route = time.monotonic()
        first_sent = reply.split(". ", 1)[0].strip()
        if first_sent and not first_sent.endswith((".", "!", "?")):
            first_sent += "."
        first_samples, first_sr = tts.synthesize(first_sent or reply, voice="af_heart", speed=1.0, lang="en-us")
        t_first_audio = time.monotonic()
        if first_sent and first_sent != reply:
            rest = reply.split(". ", 1)[1].strip()
            rest_samples, _ = tts.synthesize(rest, voice="af_heart", speed=1.0, lang="en-us") if rest else (np.zeros(0, dtype=np.float32), first_sr)
            tts_samples = np.concatenate([first_samples, rest_samples]) if len(rest_samples) else first_samples
            tts_sr = first_sr
        else:
            tts_samples, tts_sr = first_samples, first_sr
        t_tts = time.monotonic()

        stt_ms = round((t_stt - t0) * 1000.0, 1)
        route_ms = round((t_route - t_stt) * 1000.0, 1)
        first_tts_ms = round((t_first_audio - t_route) * 1000.0, 1)
        first_audio_ms = round((t_first_audio - t0) * 1000.0, 1)
        full_tts_ms = round((t_tts - t_route) * 1000.0, 1)
        full_turn_ms = round((t_tts - t0) * 1000.0, 1)
        audio_dur_ms = round((len(tts_samples) / max(1, tts_sr)) * 1000.0, 1)
        rows.append(
            {
                "id": qid,
                "source": item_source,
                "prompt": text,
                "heard": heard,
                "route": router.last_route,
                "reply": reply,
                "sttMs": stt_ms,
                "routeMs": route_ms,
                "firstSentenceTtsMs": first_tts_ms,
                "ttsSynthMs": full_tts_ms,
                "firstAudioMs": first_audio_ms,
                "fullTurnMs": full_turn_ms,
                "replyAudioDurationMs": audio_dur_ms,
                "under4s": first_audio_ms < 4000.0,
                "fullUnder4s": full_turn_ms < 4000.0,
            }
        )

    passed = sum(1 for r in rows if r["under4s"])
    report = {
        "benchmark": "r1_voice_latency_10q",
        "source": source_used,
        "liveTools": live_tools,
        "passedUnder4s": passed,
        "total": len(rows),
        "meetsRubric8of10": passed >= 8,
        "results": rows,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="LOBO R1 10-question voice latency benchmark")
    parser.add_argument("--wav-dir", type=Path, default=None, help="Optional folder of q01_time.wav..q10_lock.wav")
    parser.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / "storage" / "bench" / "r1_voice_latency_10q.json",
    )
    parser.add_argument("--live-tools", action="store_true", help="Invoke real OS actions instead of safe stubs")
    args = parser.parse_args()
    report = asyncio.run(run_benchmark(args.wav_dir, args.out, args.live_tools))
    print(
        f"R1_BENCH source={report['source']} under4s={report['passedUnder4s']}/{report['total']} "
        f"meets8of10={report['meetsRubric8of10']} out={args.out}"
    )
    for r in report["results"]:
        print(
            f"  {r['id']:16} {r['firstAudioMs']:6.1f}ms (stt={r['sttMs']:5.1f} route={r['routeMs']:5.1f} tts={r['ttsSynthMs']:5.1f}) "
            f"ok={r['under4s']} route={r['route']}"
        )
    return 0 if report["meetsRubric8of10"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
