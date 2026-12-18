"""Persistent Data Store for LOBO Desktop Companion & Hardware Synchronization.

Manages persistent JSON data in agentic-mode/data/:
  1. habits.json - Daily habit checklists, streaks, and check-offs.
  2. notes.json - Pinned and editable notes buffer.
  3. custom_widgets.json - Custom 160x128 widgets built in Widget Studio.
  4. screens_config.json - Active screen selection, clock format, pomodoro timer.
  5. sd_vault/ - Storage directory for ALL uploaded file types (*/*) with sha256 checksums.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DEFAULT_HABITS: list[dict[str, Any]] = [
    {"id": "habit-1", "name": "Morning Briefing", "completed": True, "done": True, "streak": 5, "icon": "calendar"},
    {"id": "habit-2", "name": "Drink 2.5L Water", "completed": True, "done": True, "streak": 12, "icon": "droplet"},
    {"id": "habit-3", "name": "Posture & Screen Break", "completed": False, "done": False, "streak": 3, "icon": "activity"},
    {"id": "habit-4", "name": "Deep Code Review", "completed": False, "done": False, "streak": 7, "icon": "code"},
]

DEFAULT_NOTES: list[dict[str, Any]] = [
    {
        "id": "note-1",
        "title": "Agentic Mode Protocol",
        "content": "Port 8443 handles binary PB frames with CRC32.\nPort 8765 handles JSON events for Desktop UI.",
        "pinned": True,
        "updated_at": int(time.time()),
    },
    {
        "id": "note-2",
        "title": "Hardware Pins Reminder",
        "content": "ST7735: SCLK=12, MOSI=11, RST=14, DC=9, CS=10, BLK=21.\nTTP223 Ears: Left=GPIO 1, Right=GPIO 2.\nNever use GPIO 33-37 (Octal PSRAM).",
        "pinned": False,
        "updated_at": int(time.time()),
    },
]

DEFAULT_CUSTOM_WIDGETS: list[dict[str, Any]] = [
    {
        "id": "widget-sys-01",
        "name": "System Health",
        "title": "CPU / RAM / TEMP",
        "metricText": "CPU 18% · RAM 42%",
        "icon": "cpu",
        "accentColor": "#16A34A",
        "refreshSource": "system_stat",
        "refreshIntervalMs": 1000,
    },
    {
        "id": "widget-pomo-01",
        "name": "25m Deep Work",
        "title": "FOCUS TIMER",
        "metricText": "25:00 REMAINING",
        "icon": "clock",
        "accentColor": "#D97706",
        "refreshSource": "clock",
        "refreshIntervalMs": 500,
    },
]

DEFAULT_ISLAND_CONFIG: dict[str, Any] = {
    "enabled": True,
    "always_on_top": True,
    "click_through_idle": True,
    "position": "top-center",
    "size_preset": "normal",
    "top_margin_px": 10,
    "corner_radius": 20,
    "opacity": 0.96,
    "accent_color": "#38bdf8",
    "glow_border": True,
    "show_mini_face": True,
    "auto_collapse_sec": 3.0,
    "hover_to_expand": True,
    "show_voice_transcript": True,
    "show_media_pill": True,
    "show_2fa_buttons": True,
}


def sanitize_island_config(
    updates: dict[str, Any] | None = None,
    base: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Normalize and validate Dynamic Island customization settings."""
    merged = dict(DEFAULT_ISLAND_CONFIG)
    if isinstance(base, dict):
        merged.update(base)
    if isinstance(updates, dict):
        merged.update(updates)

    def _as_bool(key: str, default: bool) -> bool:
        val = merged.get(key, default)
        if isinstance(val, str):
            return val.strip().lower() in ("1", "true", "yes", "on")
        return bool(val)

    def _as_int(key: str, lo: int, hi: int, default: int) -> int:
        try:
            return max(lo, min(hi, int(round(float(merged.get(key, default))))))
        except (TypeError, ValueError):
            return default

    def _as_float(key: str, lo: float, hi: float, default: float) -> float:
        try:
            return round(max(lo, min(hi, float(merged.get(key, default)))), 2)
        except (TypeError, ValueError):
            return default

    pos = str(merged.get("position") or "top-center").strip().lower().replace("_", "-")
    if pos not in ("top-center", "top-left", "top-right"):
        pos = "top-center"

    size = str(merged.get("size_preset") or "normal").strip().lower()
    if size not in ("compact", "normal", "wide"):
        size = "normal"

    color = str(merged.get("accent_color") or "#38bdf8").strip()
    if not color.startswith("#") or len(color) not in (4, 7):
        color = "#38bdf8"

    return {
        "enabled": _as_bool("enabled", True),
        "always_on_top": _as_bool("always_on_top", True),
        "click_through_idle": _as_bool("click_through_idle", True),
        "position": pos,
        "size_preset": size,
        "top_margin_px": _as_int("top_margin_px", 0, 100, 10),
        "corner_radius": _as_int("corner_radius", 4, 36, 20),
        "opacity": _as_float("opacity", 0.35, 1.0, 0.96),
        "accent_color": color,
        "glow_border": _as_bool("glow_border", True),
        "show_mini_face": _as_bool("show_mini_face", True),
        "auto_collapse_sec": _as_float("auto_collapse_sec", 0.5, 30.0, 3.0),
        "hover_to_expand": _as_bool("hover_to_expand", True),
        "show_voice_transcript": _as_bool("show_voice_transcript", True),
        "show_media_pill": _as_bool("show_media_pill", True),
        "show_2fa_buttons": _as_bool("show_2fa_buttons", True),
    }


class DataStore:
    """Thread-safe persistent JSON and vault file storage."""

    def __init__(self, data_root: Path | None = None) -> None:
        self.data_root = data_root or (Path(__file__).resolve().parent.parent / "data")
        self.vault_dir = self.data_root / "sd_vault"
        self.data_root.mkdir(parents=True, exist_ok=True)
        self.vault_dir.mkdir(parents=True, exist_ok=True)

        self.habits_file = self.data_root / "habits.json"
        self.notes_file = self.data_root / "notes.json"
        self.widgets_file = self.data_root / "custom_widgets.json"
        self.screens_file = self.data_root / "screens_config.json"
        self.island_file = self.data_root / "island_config.json"

        self._init_defaults()

    def _init_defaults(self) -> None:
        if not self.habits_file.is_file():
            self._write_json(self.habits_file, DEFAULT_HABITS)
        if not self.notes_file.is_file():
            self._write_json(self.notes_file, DEFAULT_NOTES)
        if not self.widgets_file.is_file():
            self._write_json(self.widgets_file, DEFAULT_CUSTOM_WIDGETS)
        if not self.screens_file.is_file():
            self._write_json(
                self.screens_file,
                {
                    "active_screen": "clock",
                    "clock_format": "24h",
                    "pomodoro_minutes": 25,
                    "city": "Auto (Local)",
                    "esp32_sync_pending": False,
                },
            )
        if not self.island_file.is_file():
            self._write_json(self.island_file, dict(DEFAULT_ISLAND_CONFIG))

    def _read_json(self, file_path: Path, fallback: Any) -> Any:
        try:
            if file_path.is_file():
                return json.loads(file_path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Failed to read %s: %s", file_path, exc)
        return fallback

    def _write_json(self, file_path: Path, data: Any) -> None:
        tmp = file_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        tmp.replace(file_path)

    # --- Habits CRUD ---
    def get_habits(self) -> list[dict[str, Any]]:
        return self._read_json(self.habits_file, DEFAULT_HABITS)

    def save_habits(self, habits: list[dict[str, Any]]) -> None:
        self._write_json(self.habits_file, habits)

    def toggle_habit(self, habit_id: str) -> list[dict[str, Any]]:
        habits = self.get_habits()
        for h in habits:
            if h.get("id") == habit_id:
                val = not (h.get("completed", False) or h.get("done", False))
                h["completed"] = val
                h["done"] = val
                if val:
                    h["streak"] = int(h.get("streak", 0)) + 1
        self.save_habits(habits)
        return habits

    def add_habit(self, name: str, icon: str = "check") -> list[dict[str, Any]]:
        habits = self.get_habits()
        new_id = f"habit-{int(time.time() * 1000)}"
        habits.append({
            "id": new_id,
            "name": name,
            "completed": False,
            "done": False,
            "streak": 0,
            "icon": icon,
        })
        self.save_habits(habits)
        return habits

    def delete_habit(self, habit_id: str) -> list[dict[str, Any]]:
        habits = [h for h in self.get_habits() if h.get("id") != habit_id]
        self.save_habits(habits)
        return habits

    # --- Notes CRUD ---
    def get_notes(self) -> list[dict[str, Any]]:
        return self._read_json(self.notes_file, DEFAULT_NOTES)

    def save_notes(self, notes: list[dict[str, Any]]) -> None:
        self._write_json(self.notes_file, notes)

    def add_or_update_note(self, note: dict[str, Any]) -> list[dict[str, Any]]:
        notes = self.get_notes()
        nid = note.get("id") or f"note-{int(time.time() * 1000)}"
        note["id"] = nid
        note["updated_at"] = int(time.time())

        found = False
        for i, existing in enumerate(notes):
            if existing.get("id") == nid:
                notes[i] = note
                found = True
                break
        if not found:
            notes.insert(0, note)

        self.save_notes(notes)
        return notes

    def delete_note(self, note_id: str) -> list[dict[str, Any]]:
        notes = [n for n in self.get_notes() if n.get("id") != note_id]
        self.save_notes(notes)
        return notes

    # --- Custom Widgets CRUD ---
    def get_custom_widgets(self) -> list[dict[str, Any]]:
        return self._read_json(self.widgets_file, DEFAULT_CUSTOM_WIDGETS)

    def save_custom_widgets(self, widgets: list[dict[str, Any]]) -> None:
        self._write_json(self.widgets_file, widgets)

    def add_or_update_widget(self, widget: dict[str, Any]) -> list[dict[str, Any]]:
        widgets = self.get_custom_widgets()
        wid = widget.get("id") or f"widget-{int(time.time() * 1000)}"
        widget["id"] = wid

        found = False
        for i, existing in enumerate(widgets):
            if existing.get("id") == wid:
                widgets[i] = widget
                found = True
                break
        if not found:
            widgets.append(widget)

        self.save_custom_widgets(widgets)
        return widgets

    def delete_widget(self, widget_id: str) -> list[dict[str, Any]]:
        widgets = [w for w in self.get_custom_widgets() if w.get("id") != widget_id]
        self.save_custom_widgets(widgets)
        return widgets

    # --- Screens Configuration ---
    def get_screens_config(self) -> dict[str, Any]:
        return self._read_json(self.screens_file, {})

    def update_screens_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        cfg = self.get_screens_config()
        cfg.update(updates)
        self._write_json(self.screens_file, cfg)
        return cfg

    # --- SD Card Vault File Manager (All File Types) ---
    def list_vault_files(self) -> list[dict[str, Any]]:
        """List all files in agentic-mode/data/sd_vault/ with metadata and sha256."""
        files: list[dict[str, Any]] = []
        for p in sorted(self.vault_dir.iterdir()):
            if p.is_file() and not p.name.startswith("."):
                size = p.stat().st_size
                mtime = int(p.stat().st_mtime)
                ext = p.suffix.lower().lstrip(".")
                ftype = "other"
                if ext in ("png", "jpg", "jpeg", "webp", "gif", "rgb565", "bmp"):
                    ftype = "image"
                elif ext in ("wav", "mp3", "opus", "pcm", "flac"):
                    ftype = "audio"
                elif ext in ("pdf", "txt", "md", "csv", "log"):
                    ftype = "document"
                elif ext in ("py", "js", "cpp", "c", "h", "json", "yaml", "pbwg"):
                    ftype = "code"
                elif ext in ("zip", "tar", "gz", "bin"):
                    ftype = "archive"

                h = hashlib.sha256()
                try:
                    with open(p, "rb") as f:
                        for chunk in iter(lambda: f.read(65536), b""):
                            h.update(chunk)
                    sha256_hex = h.hexdigest()
                except Exception:
                    sha256_hex = ""

                files.append(
                    {
                        "name": p.name,
                        "size": size,
                        "sizeBytes": size,
                        "modified": mtime,
                        "modifiedTimestamp": mtime,
                        "type": ftype,
                        "extension": ext,
                        "sha256Hex": sha256_hex,
                    }
                )
        return files

    def save_vault_file(self, filename: str, content_bytes: bytes) -> dict[str, Any]:
        """Save any uploaded file to the SD vault."""
        clean_name = os.path.basename(filename).strip()
        if not clean_name:
            clean_name = f"upload_{int(time.time())}.bin"

        dest = self.vault_dir / clean_name
        dest.write_bytes(content_bytes)

        h = hashlib.sha256(content_bytes).hexdigest()
        return {
            "name": clean_name,
            "size": len(content_bytes),
            "sizeBytes": len(content_bytes),
            "modified": int(time.time()),
            "modifiedTimestamp": int(time.time()),
            "sha256Hex": h,
        }

    def delete_vault_file(self, filename: str) -> bool:
        clean_name = os.path.basename(filename).strip()
        target = self.vault_dir / clean_name
        if target.is_file():
            target.unlink()
            return True
        return False

    def get_vault_file_path(self, filename: str) -> Path | None:
        clean_name = os.path.basename(filename).strip()
        target = self.vault_dir / clean_name
        return target if target.is_file() else None

    # --- Dynamic Island Config CRUD ---
    def get_island_config(self) -> dict[str, Any]:
        raw = self._read_json(self.island_file, dict(DEFAULT_ISLAND_CONFIG))
        return sanitize_island_config(raw)

    def save_island_config(self, updates: dict[str, Any] | None = None) -> dict[str, Any]:
        current = self.get_island_config()
        clean = sanitize_island_config(updates, base=current)
        self._write_json(self.island_file, clean)
        return clean
