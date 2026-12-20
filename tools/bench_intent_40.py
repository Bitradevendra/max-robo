#!/usr/bin/env python3
"""R2 40-command labeled intent & argument accuracy benchmark.

Supports real recorded human `.wav` files via `--wav-dir <path>` (named `c01.wav`..`c40.wav`)
or synthesizes audio via local KokoroTTS across multiple voices, clearly labeling the report
(`recorded_wav` vs `synthetic_kokoro`).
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

# 40 labeled commands: (id, utterance, expected_tool, expected_arg_substr)
CORPUS_40: list[tuple[str, str, str, str]] = [
    ("c01", "What time is it?", "system_stats", ""),
    ("c02", "What is today's date?", "system_stats", ""),
    ("c03", "Check battery level.", "system_stats", ""),
    ("c04", "What is the CPU and RAM usage?", "system_stats", ""),
    ("c05", "Tell me the date, time, and battery.", "system_stats", ""),
    ("c06", "Open Chrome.", "desktop_app", "chrome"),
    ("c07", "Open Notepad.", "desktop_app", "notepad"),
    ("c08", "Launch Calculator.", "desktop_app", "calc"),
    ("c09", "Open Visual Studio Code.", "desktop_app", "code"),
    ("c10", "Open File Explorer.", "desktop_app", "explorer"),
    ("c11", "Open Settings.", "desktop_app", "settings"),
    ("c12", "Open Terminal.", "desktop_app", "terminal"),
    ("c13", "Open Task Manager.", "desktop_app", "task"),
    ("c14", "Set volume to 25 percent.", "os_media_control", "25"),
    ("c15", "Set volume to 50 percent.", "os_media_control", "50"),
    ("c16", "Set volume to 80 percent.", "os_media_control", "80"),
    ("c17", "Mute volume.", "os_media_control", "mute"),
    ("c18", "Unmute volume.", "os_media_control", "unmute"),
    ("c19", "Pause music.", "os_media_control", "pause"),
    ("c20", "Resume music.", "os_media_control", "play"),
    ("c21", "Play next track.", "os_media_control", "next"),
    ("c22", "Previous song.", "os_media_control", "prev"),
    ("c23", "What song is playing?", "os_media_control", ""),
    ("c24", "Set brightness to 40 percent.", "os_set_brightness", "40"),
    ("c25", "Set brightness to 70 percent.", "os_set_brightness", "70"),
    ("c26", "Set brightness to 100 percent.", "os_set_brightness", "100"),
    ("c27", "Read my notifications.", "read_notifications", ""),
    ("c28", "Do I have any notifications?", "read_notifications", ""),
    ("c29", "Lock the screen.", "os_lock_workstation", ""),
    ("c30", "Lock my PC.", "os_lock_workstation", ""),
    ("c31", "Open YouTube.", "chrome_control", "youtube"),
    ("c32", "Open GitHub.", "chrome_control", "github"),
    ("c33", "Search Google for weather today.", "chrome_control", "weather"),
    ("c34", "Search YouTube for lo-fi music.", "chrome_control", "music"),
    ("c35", "Organize my Downloads folder.", "os_organize_downloads", ""),
    ("c36", "Open DeepSeek.", "chrome_control", "deepseek"),
    ("c37", "Open Gmail.", "chrome_control", "mail"),
    ("c38", "Open Reddit.", "chrome_control", "reddit"),
    ("c39", "Increase volume.", "os_media_control", "up"),
    ("c40", "Decrease volume.", "os_media_control", "down"),
]

VOICES = ("af_heart", "am_adam", "af_bella", "am_michael", "bm_george")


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


async def run_benchmark(wav_dir: Path | None, out_path: Path) -> dict[str, Any]:
    tts = KokoroTTS(KOKORO_MODEL, KOKORO_VOICES, default_voice="af_heart", playback_enabled=False)
    stt = WhisperSTT(model_size=os.getenv("WHISPER_MODEL", "base.en"), vad_threshold=0.25, language="en")

    recorded_calls: list[tuple[str, dict[str, Any]]] = []

    orig_exec = brain_router.execute_unified_tool

    def _stub_tool(name: str, args: dict[str, Any] | None, _ctx: Any) -> dict[str, Any]:
        if name == "system_stats":
            return orig_exec(name, args, _ctx)
        a = dict(args or {})
        recorded_calls.append((name, a))
        if name == "read_notifications":
            return {"ok": True, "notifications": [{"app": "Mail", "title": "Hi", "body": "Test"}]}
        if name == "os_media_control":
            return {"ok": True, "verified": True, "volume": a.get("levelPct", 50)}
        return {"ok": True, "verified": True, "app": a.get("app_name", "")}

    brain_router.execute_unified_tool = _stub_tool  # type: ignore[assignment]
    # Force deterministic Tier-1 scoring without cloud LLM side-calls
    for var in ("NVIDIA_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY"):
        os.environ.pop(var, None)

    ctx = brain_router.RouterContext(
        media_state={"title": "Midnight City", "artist": "M83"},
        recent_notifications=[{"app": "Mail", "title": "Hi", "body": "Test"}],
    )
    router = brain_router.PCBrainRouter(ctx)
    _ = stt.transcribe_audio(np.zeros(8000, dtype=np.float32))

    rows: list[dict[str, Any]] = []
    source_used = "recorded_wav" if wav_dir else "synthetic_kokoro"
    for idx, (cid, phrase, exp_tool, exp_arg) in enumerate(CORPUS_40):
        wav_file = (wav_dir / f"{cid}.wav") if wav_dir else None
        if wav_file and wav_file.is_file():
            audio = _load_wav_16k(wav_file)
            item_src = "recorded_wav"
        else:
            voice = VOICES[idx % len(VOICES)]
            samples, sr = tts._kokoro.create(phrase, voice=voice, speed=1.0, lang="en-us")
            pcm16 = resample_to_16khz_pcm16(np.asarray(samples, dtype=np.float32), sr)
            audio = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
            item_src = "synthetic_kokoro"
            source_used = "synthetic_kokoro" if wav_dir is None else "mixed"

        recorded_calls.clear()
        heard = stt.transcribe_audio(audio, skip_vad=True)
        reply = await router.route(heard)
        actual_tools = [t["tool"] for t in router.last_executed_tools]
        tool_match = exp_tool in actual_tools or (
            exp_tool == "system_stats" and router.last_route == "local" and any(k in reply.lower() for k in ("it is", "today", "battery", "cpu", "ram"))
        ) or (
            exp_tool == "os_media_control" and not exp_arg and "midnight city" in reply.lower()
        )
        arg_blob = json.dumps(router.last_executed_tools).lower() + " " + reply.lower()
        arg_match = (not exp_arg) or (exp_arg.lower() in arg_blob)
        ok = bool(tool_match and arg_match)
        rows.append(
            {
                "id": cid,
                "source": item_src,
                "prompt": phrase,
                "heard": heard,
                "expectedTool": exp_tool,
                "expectedArg": exp_arg,
                "actualTools": actual_tools,
                "route": router.last_route,
                "reply": reply,
                "passed": ok,
            }
        )

    passed = sum(1 for r in rows if r["passed"])
    report = {
        "benchmark": "r2_intent_40_commands",
        "source": source_used,
        "passed": passed,
        "total": len(rows),
        "accuracyPct": round((passed / len(rows)) * 100.0, 1),
        "meetsRubric85Pct": passed >= 34,
        "results": rows,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="LOBO R2 40-command intent benchmark")
    parser.add_argument("--wav-dir", type=Path, default=None, help="Optional folder of c01.wav..c40.wav")
    parser.add_argument(
        "--out",
        type=Path,
        default=REPO_ROOT / "storage" / "bench" / "r2_intent_40.json",
    )
    args = parser.parse_args()
    report = asyncio.run(run_benchmark(args.wav_dir, args.out))
    print(
        f"R2_INTENT source={report['source']} passed={report['passed']}/{report['total']} "
        f"({report['accuracyPct']}%) meets85={report['meetsRubric85Pct']} out={args.out}"
    )
    for r in report["results"]:
        if not r["passed"]:
            print(f"  MISS {r['id']} prompt={r['prompt']!r} heard={r['heard']!r} exp={r['expectedTool']}({r['expectedArg']}) got={r['actualTools']} reply={r['reply']!r}")
    return 0 if report["meetsRubric85Pct"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
