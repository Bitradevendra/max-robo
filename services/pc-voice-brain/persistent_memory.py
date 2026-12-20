"""Cross-restart persistent memory & user preference store for Max (Hermes Agent).

Stores non-secret user preferences (e.g. preferred messaging app, browser, AI chat),
concise factual notes, and bounded turn summaries atomically under
``D:/lobo/storage/memory/max_memory.json`` (overrideable via ``LOBO_MEMORY_PATH``).
Secrets/API keys/tokens/passwords are strictly redacted or rejected before persistence.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MEMORY_PATH = REPO_ROOT / "storage" / "memory" / "max_memory.json"

_MAX_PREFERENCES = 64
_MAX_FACTS = 64
_MAX_RECENT_SUMMARIES = 12
_MAX_VALUE_LEN = 240

_SENSITIVE_KEY_RE = re.compile(
    r"(?:api[_-]?key|password|passwd|secret|token|credential|auth|cookie|private[_-]?key|ssn|cvv|pin|otp)",
    re.IGNORECASE,
)
_SECRET_VALUE_RE = re.compile(
    r"(?:nvapi-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|AQ\.[A-Za-z0-9._-]{16,}|"
    r"sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}|"
    r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})",
    re.IGNORECASE,
)


def _redact_text(text: str) -> str:
    clean = str(text or "").strip()
    clean = _SECRET_VALUE_RE.sub("[REDACTED]", clean)
    clean = re.sub(
        r"\b(password|passwd|api_key|token|secret)\s*[:=]\s*\S+",
        r"\1=[REDACTED]",
        clean,
        flags=re.IGNORECASE,
    )
    return clean


def _is_sensitive_key(key: str) -> bool:
    return bool(_SENSITIVE_KEY_RE.search(str(key or "")))


class PersistentMemoryStore:
    """Thread-safe JSON memory store persisting preferences, facts, and recent summaries."""

    def __init__(self, path: Optional[Path | str] = None) -> None:
        env_path = (os.getenv("LOBO_MEMORY_PATH") or "").strip()
        self.path = Path(path) if path is not None else (Path(env_path) if env_path else DEFAULT_MEMORY_PATH)
        self._lock = threading.RLock()
        self._data: dict[str, Any] = {
            "version": 1,
            "preferences": {},
            "facts": [],
            "recent_summaries": [],
        }
        self._load()

    def _load(self) -> None:
        with self._lock:
            if not self.path.is_file():
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    prefs = raw.get("preferences")
                    facts = raw.get("facts")
                    recent = raw.get("recent_summaries")
                    self._data = {
                        "version": 1,
                        "preferences": dict(prefs) if isinstance(prefs, dict) else {},
                        "facts": list(facts) if isinstance(facts, list) else [],
                        "recent_summaries": list(recent) if isinstance(recent, list) else [],
                    }
            except Exception:
                pass

    def _save(self) -> None:
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self._data, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.path)

    def set_preference(self, key: str, value: str) -> dict[str, Any]:
        clean_key = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(key or "").strip().lower()).strip("_")[:64]
        if not clean_key:
            return {"ok": False, "error": "Preference key is required."}
        if _is_sensitive_key(clean_key):
            return {"ok": False, "error": "Refusing to persist sensitive credentials/secrets in memory."}
        clean_val = _redact_text(value)[:_MAX_VALUE_LEN]
        if not clean_val or clean_val == "[REDACTED]":
            return {"ok": False, "error": "Preference value is empty or contained only secret data."}
        with self._lock:
            prefs: dict[str, Any] = self._data.setdefault("preferences", {})
            if clean_key not in prefs and len(prefs) >= _MAX_PREFERENCES:
                oldest = next(iter(prefs))
                prefs.pop(oldest, None)
            prefs[clean_key] = {"value": clean_val, "updatedAt": round(time.time(), 1)}
            self._save()
        return {"ok": True, "key": clean_key, "value": clean_val}

    def get_preference(self, key: str) -> dict[str, Any]:
        clean_key = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(key or "").strip().lower()).strip("_")[:64]
        with self._lock:
            entry = (self._data.get("preferences") or {}).get(clean_key)
        if not isinstance(entry, dict):
            return {"ok": False, "found": False, "key": clean_key}
        return {"ok": True, "found": True, "key": clean_key, "value": entry.get("value", "")}

    def delete_preference(self, key: str) -> dict[str, Any]:
        clean_key = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(key or "").strip().lower()).strip("_")[:64]
        with self._lock:
            prefs: dict[str, Any] = self._data.setdefault("preferences", {})
            removed = prefs.pop(clean_key, None) is not None
            if removed:
                self._save()
        return {"ok": True, "deleted": removed, "key": clean_key}

    def list_preferences(self) -> dict[str, str]:
        with self._lock:
            prefs = self._data.get("preferences") or {}
            return {
                str(k): str(v.get("value", ""))
                for k, v in prefs.items()
                if isinstance(v, dict) and v.get("value")
            }

    def remember_fact(self, fact: str) -> dict[str, Any]:
        clean = _redact_text(fact)[:_MAX_VALUE_LEN]
        if not clean:
            return {"ok": False, "error": "Fact text is empty."}
        with self._lock:
            facts: list[dict[str, Any]] = self._data.setdefault("facts", [])
            norm = clean.lower()
            facts[:] = [f for f in facts if str(f.get("text", "")).lower() != norm]
            facts.append({"text": clean, "ts": round(time.time(), 1)})
            if len(facts) > _MAX_FACTS:
                del facts[:-_MAX_FACTS]
            self._save()
        return {"ok": True, "fact": clean, "count": len(facts)}

    def recall(self, query: str = "", limit: int = 10) -> dict[str, Any]:
        q = str(query or "").strip().lower()
        lim = max(1, min(30, int(limit or 10)))
        with self._lock:
            prefs = self.list_preferences()
            facts = [str(f.get("text", "")) for f in (self._data.get("facts") or []) if isinstance(f, dict)]
            recent = list(self._data.get("recent_summaries") or [])
        if q:
            prefs = {k: v for k, v in prefs.items() if q in k.lower() or q in v.lower()}
            facts = [f for f in facts if q in f.lower()]
            recent = [
                r for r in recent if q in str(r.get("user", "")).lower() or q in str(r.get("assistant", "")).lower()
            ]
        return {
            "ok": True,
            "preferences": prefs,
            "facts": facts[-lim:],
            "recent_turns": recent[-min(lim, 6) :],
        }

    def append_turn_summary(self, user_text: str, assistant_reply: str) -> None:
        if os.getenv("LOBO_PERSIST_MEMORY", "1").strip().lower() in ("0", "false", "no"):
            return
        u = _redact_text(user_text)[:140]
        a = _redact_text(assistant_reply)[:160]
        if not u and not a:
            return
        with self._lock:
            recent: list[dict[str, Any]] = self._data.setdefault("recent_summaries", [])
            recent.append({"user": u, "assistant": a, "ts": round(time.time(), 1)})
            if len(recent) > _MAX_RECENT_SUMMARIES:
                del recent[:-_MAX_RECENT_SUMMARIES]
            try:
                self._save()
            except OSError:
                pass

    def get_prompt_memory_block(self, max_chars: int = 650) -> str:
        """Return a concise memory context block injected into Hermes ephemeral prompt."""
        if os.getenv("LOBO_PERSIST_MEMORY", "1").strip().lower() in ("0", "false", "no"):
            return ""
        with self._lock:
            prefs = self.list_preferences()
            facts = [str(f.get("text", "")) for f in (self._data.get("facts") or []) if isinstance(f, dict)][-6:]
            recent = list(self._data.get("recent_summaries") or [])[-3:]
        if not prefs and not facts and not recent:
            return ""
        lines: list[str] = ["Saved user memory & preferences (use silently to avoid asking repeated questions):"]
        if prefs:
            pref_txt = "; ".join(f"{k}={v}" for k, v in list(prefs.items())[:12])
            lines.append(f"- Preferences: {pref_txt}")
        if facts:
            lines.append("- Known facts: " + "; ".join(facts))
        if recent:
            hist_txt = " | ".join(
                f"U:{r.get('user', '')[:55]} -> A:{r.get('assistant', '')[:55]}" for r in recent
            )
            lines.append(f"- Recent prior turns: {hist_txt}")
        block = "\n".join(lines)
        return block[:max_chars]


_GLOBAL_MEMORY_LOCK = threading.Lock()
_GLOBAL_MEMORY_STORE: Optional[PersistentMemoryStore] = None


def get_persistent_memory(path: Optional[Path | str] = None) -> PersistentMemoryStore:
    global _GLOBAL_MEMORY_STORE
    if path is not None:
        return PersistentMemoryStore(path)
    env_path = (os.getenv("LOBO_MEMORY_PATH") or "").strip()
    target = Path(env_path) if env_path else DEFAULT_MEMORY_PATH
    with _GLOBAL_MEMORY_LOCK:
        if _GLOBAL_MEMORY_STORE is None or _GLOBAL_MEMORY_STORE.path != target:
            _GLOBAL_MEMORY_STORE = PersistentMemoryStore(target)
        return _GLOBAL_MEMORY_STORE


def execute_memory_action(args: dict[str, Any], store: Optional[PersistentMemoryStore] = None) -> dict[str, Any]:
    mem = store or get_persistent_memory()
    action = str(args.get("action") or "list").strip().lower()
    if action in ("set", "save", "remember_pref"):
        return mem.set_preference(str(args.get("key") or ""), str(args.get("value") or ""))
    if action == "get":
        return mem.get_preference(str(args.get("key") or ""))
    if action in ("delete", "remove", "forget"):
        return mem.delete_preference(str(args.get("key") or ""))
    if action in ("remember_fact", "fact", "note"):
        return mem.remember_fact(str(args.get("value") or args.get("fact") or args.get("text") or ""))
    if action in ("recall", "search"):
        return mem.recall(str(args.get("query") or ""), int(args.get("limit") or 10))
    if action == "list":
        return mem.recall("", int(args.get("limit") or 15))
    return {"ok": False, "error": f"Unknown memory action {action!r}. Use get/set/delete/list/remember_fact/recall."}
