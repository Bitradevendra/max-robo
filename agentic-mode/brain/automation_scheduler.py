"""Laptop-Run Autonomous Automation Scheduler & Hermes Job Builder.

Architecture:
  - All automations live and execute STRICTLY on the Laptop (`data/automations.json`).
  - Ships ONLY 3 basic built-in templates out of the box:
      1. Daily Email Check (scheduled daily 08:00 -> check unread & summarize)
      2. Send Email (Tier-3 2FA gated autonomous Hermes task)
      3. Send WhatsApp Message (Tier-3 2FA gated autonomous Hermes task)
  - Supports natural-language Hermes generation (`POST /api/automations/generate`),
    periodic cron/daily/interval firing on the laptop, and immediate "Run Now" testing.
  - Sends status alerts and spoken TTS summaries to ESP32-S3 / Desktop UI via BrainBus.
"""

from __future__ import annotations

import asyncio
import datetime as _dt
import json
import logging
import threading
import time
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

BUILTIN_AUTOMATION_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "tpl-daily-email-check",
        "name": "Daily Email Check",
        "template": "daily_email_check",
        "prompt": "Daily at 08:00 check my inbox for unread emails and summarize them aloud via LOBO.",
        "schedule_type": "daily",
        "schedule_time": "08:00",
        "interval_minutes": 0,
        "cron": "0 8 * * *",
        "task_instruction": (
            "Check unread emails using configured local mail tools or inbox reader script, "
            "then summarize the most important unread emails in 1 to 2 clear spoken sentences."
        ),
        "notify_esp32": True,
        "requires_2fa": False,
        "enabled": True,
        "last_run_ts": 0,
        "last_run_date": "",
        "last_run_at": "",
        "last_status": "idle",
        "last_result": "",
    },
    {
        "id": "tpl-send-email",
        "name": "Send Email",
        "template": "send_email",
        "prompt": "Compose and send an email through the laptop mail utility (requires Tier-3 2FA approval).",
        "schedule_type": "manual",
        "schedule_time": "",
        "interval_minutes": 0,
        "cron": "",
        "task_instruction": (
            "Send an email via the user's configured laptop mail CLI or script using the provided recipient, "
            "subject, and body, then confirm delivery in 1 short spoken sentence."
        ),
        "notify_esp32": True,
        "requires_2fa": True,
        "enabled": True,
        "last_run_ts": 0,
        "last_run_date": "",
        "last_run_at": "",
        "last_status": "idle",
        "last_result": "",
    },
    {
        "id": "tpl-send-whatsapp",
        "name": "Send WhatsApp Message",
        "template": "send_whatsapp",
        "prompt": "Send a WhatsApp message via desktop or web automation (requires Tier-3 2FA approval).",
        "schedule_type": "manual",
        "schedule_time": "",
        "interval_minutes": 0,
        "cron": "",
        "task_instruction": (
            "Send a WhatsApp message using desktop/web automation for the requested contact and message text, "
            "then confirm whether the message was sent in 1 short spoken sentence."
        ),
        "notify_esp32": True,
        "requires_2fa": True,
        "enabled": True,
        "last_run_ts": 0,
        "last_run_date": "",
        "last_run_at": "",
        "last_status": "idle",
        "last_result": "",
    },
]

AUTOMATION_GENERATOR_SYSTEM_PROMPT = """You are an automation job planner for LOBO, an autonomous AI assistant running on the user's laptop.
Convert the user's natural language request into a clean structured JSON automation schedule.

Return ONLY valid JSON with these exact keys:
{
  "name": "Short job title (max 32 chars)",
  "schedule_type": "daily | interval | manual",
  "schedule_time": "HH:MM (24-hour local time if daily, else empty string)",
  "interval_minutes": 0,
  "cron": "0 9 * * *",
  "task_instruction": "Clear, actionable instruction for Hermes Agent to run on the laptop",
  "notify_esp32": true,
  "requires_2fa": false
}

RULES:
- Set "schedule_type" to "daily" if a time of day is specified (e.g. "every day at 9 AM" -> schedule_time="09:00", cron="0 9 * * *").
- Set "schedule_type" to "interval" with positive "interval_minutes" if a repeat interval is specified (e.g. "every 30 minutes" -> interval_minutes=30, cron="*/30 * * * *").
- Set "schedule_type" to "manual" if it's an on-demand action template.
- Set "requires_2fa": true whenever the task sends emails, sends WhatsApp/messages, deletes files, modifies files, or triggers external side effects.
- Set "requires_2fa": false for safe read-only checks/summaries (checking inbox, system status, news/weather summary).
"""

_LEGACY_AUTO_IDS = {"auto-morning-brief", "auto-touch-pet", "auto-battery-low"}


class AutomationScheduler:
    """Stores, generates, and executes scheduled & on-demand laptop automations."""

    def __init__(
        self,
        data_root: Optional[Path] = None,
        *,
        bus: Any = None,
        consent_gate: Any = None,
        hermes: Any = None,
        tts: Any = None,
        coordinator: Any = None,
        tick_interval_sec: float = 10.0,
    ) -> None:
        self.data_root = data_root or (Path(__file__).resolve().parent.parent / "data")
        self.data_root.mkdir(parents=True, exist_ok=True)
        self.automations_file = self.data_root / "automations.json"

        self.bus = bus
        self.consent_gate = consent_gate
        self.hermes = hermes
        self.tts = tts
        self.coordinator = coordinator
        self.tick_interval_sec = float(tick_interval_sec)

        self._running_ids: set[str] = set()
        self._file_lock = threading.RLock()
        self._task: Optional[asyncio.Task[None]] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._init_defaults()

    def _init_defaults(self) -> None:
        if not self.automations_file.is_file():
            self._write(BUILTIN_AUTOMATION_TEMPLATES)
            return
        try:
            existing = json.loads(self.automations_file.read_text(encoding="utf-8"))
            # Replace empty or pre-Phase-8 ESP32-centric legacy rules with the 3 clean templates
            if not existing or all(a.get("id") in _LEGACY_AUTO_IDS for a in existing if isinstance(a, dict)):
                self._write(BUILTIN_AUTOMATION_TEMPLATES)
        except Exception:
            self._write(BUILTIN_AUTOMATION_TEMPLATES)

    def _read(self) -> list[dict[str, Any]]:
        with self._file_lock:
            try:
                if self.automations_file.is_file():
                    data = json.loads(self.automations_file.read_text(encoding="utf-8"))
                    if isinstance(data, list):
                        return data
            except Exception as exc:
                logger.warning("Failed to read automations.json: %s", exc)
            return [dict(t) for t in BUILTIN_AUTOMATION_TEMPLATES]

    def _write(self, automations: list[dict[str, Any]]) -> None:
        with self._file_lock:
            tmp = self.automations_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(automations, indent=2), encoding="utf-8")
            tmp.replace(self.automations_file)

    def list_automations(self) -> list[dict[str, Any]]:
        return self._read()

    def get_templates(self) -> list[dict[str, Any]]:
        return [dict(t) for t in BUILTIN_AUTOMATION_TEMPLATES]

    def save_automation(self, item: dict[str, Any]) -> list[dict[str, Any]]:
        with self._file_lock:
            automations = self._read()
            aid = str(item.get("id") or "").strip() or f"auto-{int(time.time() * 1000)}"
            item = {**item, "id": aid}
            item.setdefault("enabled", True)
            item.setdefault("notify_esp32", True)
            item.setdefault("requires_2fa", False)
            item.setdefault("schedule_type", "manual")
            item.setdefault("schedule_time", "")
            item.setdefault("interval_minutes", 0)
            item.setdefault("last_status", "idle")

            idx = next((i for i, a in enumerate(automations) if a.get("id") == aid), None)
            if idx is not None:
                automations[idx].update(item)
            else:
                automations.append(item)

            self._write(automations)
            return automations

    def delete_automation(self, auto_id: str) -> list[dict[str, Any]]:
        with self._file_lock:
            automations = [a for a in self._read() if a.get("id") != auto_id]
            self._write(automations)
            return automations

    def generate_automation(self, prompt: str, hermes_agent: Any = None) -> dict[str, Any]:
        """Use Hermes to compile a natural language automation prompt into a laptop scheduler job."""
        clean_prompt = (prompt or "").strip()
        if not clean_prompt:
            raise ValueError("Automation prompt cannot be empty")
        agent = hermes_agent or self.hermes
        if agent is None:
            raise RuntimeError("Hermes agent is not initialized")

        spec = agent.generate_structured_json(
            AUTOMATION_GENERATOR_SYSTEM_PROMPT,
            clean_prompt,
        )
        aid = f"auto-{int(time.time() * 1000)}"
        sched_type = str(spec.get("schedule_type") or "manual").strip().lower()
        if sched_type not in ("daily", "interval", "manual", "once"):
            sched_type = "manual"
        sched_time = str(spec.get("schedule_time") or "").strip()
        try:
            interval_min = max(0, int(spec.get("interval_minutes") or 0))
        except Exception:
            interval_min = 0

        job: dict[str, Any] = {
            "id": aid,
            "name": str(spec.get("name") or clean_prompt[:32]).strip(),
            "prompt": clean_prompt,
            "schedule_type": sched_type,
            "schedule_time": sched_time,
            "interval_minutes": interval_min,
            "cron": str(spec.get("cron") or "").strip(),
            "task_instruction": str(spec.get("task_instruction") or clean_prompt).strip(),
            "notify_esp32": bool(spec.get("notify_esp32", True)),
            "requires_2fa": bool(spec.get("requires_2fa", False)),
            "enabled": True,
            "last_run_ts": 0,
            "last_run_date": "",
            "last_run_at": "",
            "last_status": "idle",
            "last_result": "",
        }
        self.save_automation(job)
        return job

    def _record_run(
        self,
        auto_id: str,
        status: str,
        result: str,
        *,
        now_dt: Optional[_dt.datetime] = None,
    ) -> None:
        ref_dt = now_dt or _dt.datetime.now()
        automations = self._read()
        for a in automations:
            if a.get("id") == auto_id:
                a["last_run_ts"] = int(ref_dt.timestamp())
                a["last_run_date"] = ref_dt.strftime("%Y-%m-%d")
                a["last_run_at"] = ref_dt.strftime("%Y-%m-%d %H:%M:%S")
                a["last_status"] = status
                a["last_result"] = (result or "")[:300]
                break
        self._write(automations)

    async def run_automation(
        self,
        auto_id: str,
        *,
        force: bool = True,
        extra_context: str = "",
        run_at: Optional[_dt.datetime] = None,
    ) -> dict[str, Any]:
        """Execute a laptop automation job under 2FA consent gate + notify ESP32/UI."""
        automations = self._read()
        job = next((a for a in automations if a.get("id") == auto_id), None)
        if not job:
            raise KeyError(f"Automation not found: {auto_id}")

        if auto_id in self._running_ids:
            return {"status": "busy", "message": "Automation is already running"}

        self._running_ids.add(auto_id)
        try:
            inv = getattr(self.tts, "invalidate_audio", None)
            if callable(inv):
                inv()
            job_name = str(job.get("name") or auto_id)
            instruction = str(job.get("task_instruction") or job.get("prompt") or "").strip()
            if extra_context and extra_context.strip():
                instruction = f"{instruction}\nUser details: {extra_context.strip()}"

            requires_2fa = bool(job.get("requires_2fa", False))
            if requires_2fa and self.consent_gate is not None:
                decision = await self.consent_gate.authorize_async(
                    "automation",
                    {"title": f"Automation: {job_name}", "automation_id": auto_id},
                )
                if not decision.approved:
                    msg = f"Automation '{job_name}' blocked ({decision.decision})."
                    self._record_run(auto_id, "denied", msg, now_dt=run_at)
                    if self.bus is not None:
                        await self.bus.broadcast_ui({
                            "type": "automation_event",
                            "automation_id": auto_id,
                            "name": job_name,
                            "status": "denied",
                            "result": msg,
                        })
                    return {"status": "denied", "automation_id": auto_id, "result": msg}

            if self.bus is not None:
                await self.bus.set_state("THINKING", f"Auto: {job_name[:32]}")

            if self.coordinator is not None:
                await self.coordinator.process_user_text(instruction)
                reply = f"Executed automation '{job_name}'."
                # Check if hermes recorded a final response cleanly or rely on coordinator broadcast
            elif self.hermes is not None:
                reply = await asyncio.to_thread(self.hermes.run_prompt, instruction)
                if job.get("notify_esp32", True) and reply:
                    from .hermes_agent import classify_api_error

                    err_info = classify_api_error(reply)
                    if err_info is not None:
                        clean_err, short_alert = err_info
                        self._record_run(auto_id, "error", clean_err, now_dt=run_at)
                        if self.bus is not None:
                            await self.bus.broadcast_ui({"type": "error", "error": clean_err})
                            await self.bus.set_state("SPEAKING", short_alert[:56])
                        if self.tts is not None and short_alert:
                            async def _emit_err_audio(audio_id: str, wav_bytes: bytes) -> None:
                                if self.bus is not None and audio_id and wav_bytes:
                                    await self.bus.broadcast_ui({
                                        "type": "audio_ready",
                                        "audio_id": audio_id,
                                        "url": f"/api/audio/{audio_id}",
                                        "sample_rate_hz": 24000,
                                        "bytes": len(wav_bytes),
                                    })

                            downlink = (
                                self.bus.send_esp32_audio_downlink
                                if (self.bus and self.bus.esp32_connected_count > 0)
                                else None
                            )
                            await self.tts.speak(
                                short_alert,
                                send_esp32_downlink=downlink,
                                on_wav_ready=_emit_err_audio,
                            )
                        if self.bus is not None:
                            await self.bus.set_state("IDLE", "Ready")
                        return {"status": "error", "automation_id": auto_id, "result": clean_err}

                    if self.bus is not None:
                        await self.bus.broadcast_ui({"type": "reply", "text": reply})
                        await self.bus.set_state("SPEAKING", reply[:56])
                    if self.tts is not None:
                        async def _emit_auto_audio(audio_id: str, wav_bytes: bytes) -> None:
                            if self.bus is not None and audio_id and wav_bytes:
                                await self.bus.broadcast_ui({
                                    "type": "audio_ready",
                                    "audio_id": audio_id,
                                    "url": f"/api/audio/{audio_id}",
                                    "sample_rate_hz": 24000,
                                    "bytes": len(wav_bytes),
                                })

                        downlink = (
                            self.bus.send_esp32_audio_downlink
                            if (self.bus and self.bus.esp32_connected_count > 0)
                            else None
                        )
                        await self.tts.speak(
                            reply,
                            send_esp32_downlink=downlink,
                            on_wav_ready=_emit_auto_audio,
                        )
                    if self.bus is not None:
                        await self.bus.set_state("IDLE", "Ready")
            else:
                reply = f"Automation '{job_name}' completed (no Hermes attached)."

            self._record_run(auto_id, "success", reply, now_dt=run_at)
            if self.bus is not None:
                await self.bus.broadcast_ui({
                    "type": "automation_event",
                    "automation_id": auto_id,
                    "name": job_name,
                    "status": "success",
                    "result": reply,
                })
            return {"status": "ok", "automation_id": auto_id, "result": reply}
        except Exception as exc:
            from .hermes_agent import classify_api_error

            classified = classify_api_error(exc)
            err_msg = classified[0] if classified else str(exc)
            logger.error("Automation '%s' failed: %s", auto_id, err_msg)
            self._record_run(auto_id, "error", err_msg, now_dt=run_at)
            if self.bus is not None:
                await self.bus.broadcast_ui({
                    "type": "automation_event",
                    "automation_id": auto_id,
                    "name": job.get("name", auto_id),
                    "status": "error",
                    "result": err_msg,
                })
                await self.bus.set_state("IDLE", "Ready")
            return {"status": "error", "automation_id": auto_id, "result": err_msg}
        finally:
            self._running_ids.discard(auto_id)

    async def check_due_jobs(self, now_dt: Optional[_dt.datetime] = None) -> list[str]:
        """Evaluate scheduled automations once and return IDs of jobs launched."""
        dt = now_dt or _dt.datetime.now()
        hhmm = dt.strftime("%H:%M")
        today = dt.strftime("%Y-%m-%d")
        now_ts = dt.timestamp()

        automations = self._read()
        launched: list[str] = []
        changed = False
        for job in automations:
            aid = str(job.get("id") or "")
            if not aid or not job.get("enabled", True) or aid in self._running_ids:
                continue

            stype = str(job.get("schedule_type") or "manual").lower()
            due = False
            if stype == "daily":
                target_time = str(job.get("schedule_time") or "").strip()
                if target_time and target_time == hhmm and job.get("last_run_date") != today:
                    due = True
            elif stype == "interval":
                try:
                    interval_min = int(job.get("interval_minutes") or 0)
                except Exception:
                    interval_min = 0
                last_ts = float(job.get("last_run_ts") or 0)
                if interval_min > 0 and (now_ts - last_ts) >= interval_min * 60:
                    due = True

            if due:
                # Stamp run time up-front so back-to-back scheduler ticks cannot double-fire
                job["last_run_ts"] = int(now_ts)
                job["last_run_date"] = today
                changed = True
                launched.append(aid)

        if changed:
            self._write(automations)
        for aid in launched:
            asyncio.create_task(self.run_automation(aid, force=False, run_at=dt))
        return launched

    async def _loop(self) -> None:
        assert self._stop_event is not None
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=self.tick_interval_sec)
                break
            except asyncio.TimeoutError:
                pass
            try:
                await self.check_due_jobs()
            except Exception as exc:
                logger.warning("Scheduler tick error: %s", exc)

    def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._loop(), name="lobo-automation-scheduler")

    async def stop(self) -> None:
        if self._stop_event is not None:
            self._stop_event.set()
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, timeout=2.0)
            except Exception:
                self._task.cancel()
        self._task = None
