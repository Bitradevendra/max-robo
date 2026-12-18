"""Dynamic Neural Cognition, Plan Prediction, Loop Recovery & Persistent Learnings for LOBO.

Layers clean autonomous rails around any LLM (local Ollama or cloud Gemini/OpenAI/OpenRouter)
without hardcoding rigid task flows:
- `PlanState`: model-declared goal, predicted outcome, verification check, and live subgoals.
- `LoopDetector`: catches repeated failing/identical tool calls and prompts dynamic strategy pivots.
- `PendingPlanSession`: preserves mid-loop `messages` + `PlanState` across `ask_user` turns.
- `LearningsStore`: persists verified strategies, error pitfalls, and touched file/script artifacts.
- `infer_speech_emotion`: chooses ESP32 facial emotion dynamically from spoken content & tool state.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional


_STOPWORDS = frozenset(
    {
        "the",
        "and",
        "for",
        "with",
        "this",
        "that",
        "from",
        "into",
        "your",
        "please",
        "lobo",
        "hey",
        "can",
        "you",
        "could",
        "would",
        "will",
        "then",
        "also",
        "make",
        "check",
        "run",
        "open",
        "file",
    }
)


def _tokenize_keywords(text: str) -> list[str]:
    words = re.findall(r"[a-z0-9_]{3,}", (text or "").lower())
    seen: set[str] = set()
    out: list[str] = []
    for w in words:
        if w not in _STOPWORDS and w not in seen:
            seen.add(w)
            out.append(w)
    return out[:12]


@dataclass
class SubGoal:
    id: str
    title: str
    status: str = "pending"  # pending | in_progress | done | failed | pivoted
    evidence: str = ""


@dataclass
class PlanState:
    plan_id: str
    goal: str
    predicted_outcome: str
    verification_check: str
    subgoals: list[SubGoal] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)

    def update_subgoal(self, subgoal_id: str, status: str, evidence: str = "") -> bool:
        valid_status = {"pending", "in_progress", "done", "failed", "pivoted"}
        clean_status = status if status in valid_status else "in_progress"
        for sg in self.subgoals:
            if sg.id == subgoal_id or sg.title.lower() == subgoal_id.lower():
                sg.status = clean_status
                if evidence:
                    sg.evidence = evidence[:240]
                return True
        if subgoal_id:
            self.subgoals.append(
                SubGoal(id=subgoal_id, title=subgoal_id, status=clean_status, evidence=evidence[:240])
            )
            return True
        return False

    def incomplete_subgoals(self) -> list[SubGoal]:
        return [sg for sg in self.subgoals if sg.status not in ("done", "pivoted")]

    def progress_counts(self) -> tuple[int, int]:
        total = max(1, len(self.subgoals))
        done = sum(1 for sg in self.subgoals if sg.status in ("done", "pivoted"))
        return done, total

    def to_prompt_summary(self) -> str:
        done, total = self.progress_counts()
        lines = [
            f"Active Plan [{self.plan_id}] ({done}/{total} subgoals done): {self.goal}",
            f"Predicted outcome: {self.predicted_outcome}",
            f"Verification check: {self.verification_check}",
        ]
        for sg in self.subgoals:
            ev = f" — {sg.evidence}" if sg.evidence else ""
            lines.append(f"  - [{sg.status.upper()}] {sg.id}: {sg.title}{ev}")
        return "\n".join(lines)


@dataclass
class PendingPlanSession:
    """Preserves full in-flight neural loop state while waiting for `ask_user` clarification."""

    original_prompt: str
    question: str
    messages: list[dict[str, Any]]
    executed: list[dict[str, Any]]
    plan: Optional[PlanState]
    remaining_iterations: int
    created_mono: float = field(default_factory=time.monotonic)
    ttl_sec: float = 180.0

    def is_expired(self) -> bool:
        return (time.monotonic() - self.created_mono) > self.ttl_sec


class LoopDetector:
    """Detects repetitive identical calls or failing streaks and requests a neural strategy pivot."""

    def __init__(self, *, max_identical: int = 2, max_failure_streak: int = 2) -> None:
        self.max_identical = max_identical
        self.max_failure_streak = max_failure_streak
        self._call_counts: dict[str, int] = {}
        self._failure_streak: int = 0
        self._failed_approaches: list[str] = []

    @staticmethod
    def fingerprint(tool_name: str, args: dict[str, Any]) -> str:
        try:
            canon = json.dumps(args or {}, sort_keys=True, default=str)
        except Exception:
            canon = str(args)
        return f"{tool_name}::{canon}"

    def record(self, tool_name: str, args: dict[str, Any], *, ok: bool, error: str = "") -> Optional[str]:
        if tool_name in ("task_plan", "capabilities_status", "ask_user", "learnings_record"):
            return None

        fp = self.fingerprint(tool_name, args)
        count = self._call_counts.get(fp, 0) + 1
        self._call_counts[fp] = count

        if not ok:
            self._failure_streak += 1
            note = f"{tool_name}: {error[:120] or 'failed'}"
            if note not in self._failed_approaches:
                self._failed_approaches.append(note)
        else:
            self._failure_streak = 0

        if count >= self.max_identical and not ok:
            return (
                f"LOOP RECOVERY ALERT: You called `{tool_name}` with the exact same failing arguments "
                f"{count} times ({error or 'failed'}). STOP repeating that call. "
                "Reflect cleanly and switch to a different approach from your live suit "
                "(e.g., `win_ui`, `browser_action`, `web_fetch`, `script_create` + `script_run`, "
                "`mobile_action`, or `ask_user` if critical input/permission is missing)."
            )

        if self._failure_streak >= self.max_failure_streak:
            recent = "; ".join(self._failed_approaches[-3:])
            return (
                f"WRONG-WAY COURSE CORRECTION: {self._failure_streak} consecutive tool attempts failed "
                f"({recent}). Step back, diagnose root cause, and try an alternative strategy "
                "(write a small Python/PowerShell script, inspect UI controls with `win_ui`, "
                "use `web_fetch`, or ask the user via `ask_user`)."
            )

        if count >= self.max_identical + 1:
            return (
                f"REPETITION WARNING: `{tool_name}` has been called {count} times with identical inputs. "
                "Verify whether the goal is already satisfied or pivot to the next subgoal."
            )

        return None


class LearningsStore:
    """Persistent cross-session playbook & working-artifact memory (`storage/agent_learnings.json`)."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._data: dict[str, Any] = {
            "version": 1,
            "patterns": [],
            "pitfalls": [],
            "artifacts": {},
        }
        self._load()

    def _load(self) -> None:
        try:
            if self.path.is_file():
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self._data["patterns"] = list(raw.get("patterns") or [])[-80:]
                    self._data["pitfalls"] = list(raw.get("pitfalls") or [])[-80:]
                    self._data["artifacts"] = dict(raw.get("artifacts") or {})
        except Exception:
            pass

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self._data, indent=2), encoding="utf-8")
        except Exception:
            pass

    def record_success_pattern(self, goal: str, tools_used: list[str], strategy_note: str) -> None:
        kws = _tokenize_keywords(goal)
        if not kws or not tools_used:
            return
        clean_tools = list(dict.fromkeys(t for t in tools_used if t not in ("task_plan", "capabilities_status")))
        if not clean_tools:
            return

        patterns: list[dict[str, Any]] = self._data["patterns"]
        for p in patterns:
            if set(p.get("keywords") or []) == set(kws[:5]) and list(p.get("tools") or []) == clean_tools[:5]:
                p["successCount"] = int(p.get("successCount", 1)) + 1
                p["note"] = (strategy_note or p.get("note") or "")[:220]
                p["updatedAt"] = int(time.time())
                self._save()
                return

        patterns.append(
            {
                "keywords": kws[:6],
                "goal": goal[:140],
                "tools": clean_tools[:6],
                "note": strategy_note[:220],
                "successCount": 1,
                "updatedAt": int(time.time()),
            }
        )
        self._data["patterns"] = patterns[-60:]
        self._save()

    def record_pitfall(self, tool_name: str, error_text: str, workaround: str = "") -> None:
        err = (error_text or "").strip()
        if not err or not tool_name:
            return
        sig = err.lower()[:90]
        pitfalls: list[dict[str, Any]] = self._data["pitfalls"]
        for pf in pitfalls:
            if pf.get("tool") == tool_name and pf.get("sig") == sig:
                pf["hits"] = int(pf.get("hits", 1)) + 1
                if workaround:
                    pf["workaround"] = workaround[:200]
                self._save()
                return
        pitfalls.append(
            {
                "tool": tool_name,
                "sig": sig,
                "error": err[:160],
                "workaround": workaround[:200],
                "hits": 1,
                "updatedAt": int(time.time()),
            }
        )
        self._data["pitfalls"] = pitfalls[-60:]
        self._save()

    def record_artifact(self, kind: str, value: str, *, extra: Optional[dict[str, Any]] = None) -> None:
        if not kind or not value:
            return
        artifacts: dict[str, Any] = self._data.setdefault("artifacts", {})
        entry: dict[str, Any] = {"value": str(value)[:300], "updatedAt": int(time.time())}
        if extra:
            entry["meta"] = {k: str(v)[:140] for k, v in extra.items()}
        artifacts[kind] = entry
        self._save()

    def get_artifacts(self) -> dict[str, Any]:
        return dict(self._data.get("artifacts") or {})

    def format_prompt_context(self, prompt: str, *, limit: int = 3) -> str:
        sections: list[str] = []

        # 1. Working-memory artifacts (fixes "edit that file / run that script again" coreference!)
        arts = self.get_artifacts()
        if arts:
            art_bits = []
            for key in ("last_script", "last_file", "last_app", "last_url", "last_undo_id", "last_job_id"):
                if key in arts and isinstance(arts[key], dict) and arts[key].get("value"):
                    art_bits.append(f"{key}={arts[key]['value']}")
            if art_bits:
                sections.append("Recent workspace artifacts: " + ", ".join(art_bits))

        # 2. Relevant past learnings
        q_tokens = set(_tokenize_keywords(prompt))
        if q_tokens:
            scored: list[tuple[int, dict[str, Any]]] = []
            for p in self._data.get("patterns") or []:
                overlap = len(q_tokens & set(p.get("keywords") or []))
                if overlap > 0:
                    scored.append((overlap * int(p.get("successCount", 1)), p))
            scored.sort(key=lambda item: item[0], reverse=True)
            if scored:
                lines = []
                for _, p in scored[:limit]:
                    tools_s = " -> ".join(p.get("tools") or [])
                    note_s = f" ({p['note']})" if p.get("note") else ""
                    lines.append(f"  * For '{p.get('goal', '')}': verified [{tools_s}]{note_s}")
                sections.append("Relevant verified learnings from past tasks:\n" + "\n".join(lines))

        # 3. Top recent error pitfalls
        pitfalls = (self._data.get("pitfalls") or [])[-3:]
        if pitfalls:
            p_lines = []
            for pf in pitfalls:
                fix = f" -> Fix: {pf['workaround']}" if pf.get("workaround") else ""
                p_lines.append(f"  * {pf.get('tool')}: avoid '{pf.get('error')}'{fix}")
            sections.append("Known environment pitfalls:\n" + "\n".join(p_lines))

        return "\n".join(sections)


def infer_speech_emotion(reply: str, executed_tools: Optional[list[dict[str, Any]]] = None) -> int:
    """Dynamically pick ESP32 `EmotionId` byte (from `pb_protocol.EmotionId`) matching reply & outcome."""
    # Exact values from agentic-mode/brain/pb_protocol.py EmotionId:
    # IDLE=0, HAPPY=1, CURIOUS=2, SLEEPY=3, FOCUSED=4, SPEAKING=5, LISTENING=6, ALERT=7
    low = (reply or "").lower()
    tools = executed_tools or []

    if any(e.get("blocked") for e in tools) or "touch 2fa" in low or "denied" in low or "blocked" in low:
        return 7  # ALERT
    if any(not e.get("ok", True) for e in tools) and not any(e.get("ok") and e.get("verified", True) for e in tools):
        return 7 if any(w in low for w in ("error", "failed", "warning")) else 2  # ALERT / CURIOUS
    if "?" in low or any(w in low for w in ("which ", "clarify", "what should", "would you like")):
        return 2  # CURIOUS
    if any(e.get("ok") and e.get("verified", True) for e in tools) or any(
        w in low for w in ("done", "verified", "completed", "great", "welcome", "ready", "happy", "awesome", "saved")
    ):
        return 1  # HAPPY
    if any(w in low for w in ("cpu", "memory", "ram", "battery", "running", "status", "script", "step", "percent")):
        return 4  # FOCUSED
    return 5  # SPEAKING
