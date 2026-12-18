"""Widgets and Automations Store for LOBO Companion.

Provides zero-recompile, JSON-driven custom widget configuration and automation rules:
- Widgets: Clock, Habits, Notes, System Stats, Custom Metric
- Automations: Simple Trigger -> Action rules
- Compact JSON payload serialization for live ESP32-S3 sync over port 8443
"""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

DEFAULT_WIDGETS: list[dict[str, Any]] = [
    {
        "id": "widget-clock",
        "type": "clock",
        "title": "DIGITAL CLOCK",
        "metric": "AUTO_TIME",
        "icon": "clock",
        "color": "#00f0ff",
        "intervalMs": 1000,
        "enabled": True,
        "order": 0,
    },
    {
        "id": "widget-habits",
        "type": "habits",
        "title": "DAILY HABITS",
        "metric": "3 / 4 COMPLETED",
        "icon": "check",
        "color": "#10b981",
        "intervalMs": 5000,
        "enabled": True,
        "order": 1,
    },
    {
        "id": "widget-notes",
        "type": "notes",
        "title": "QUICK NOTE",
        "metric": "LOBO Agentic Mode Active",
        "icon": "document",
        "color": "#f59e0b",
        "intervalMs": 5000,
        "enabled": True,
        "order": 2,
    },
    {
        "id": "widget-stats",
        "type": "stats",
        "title": "SYSTEM MONITOR",
        "metric": "CPU 12% | RAM 4.2GB",
        "icon": "zap",
        "color": "#8b5cf6",
        "intervalMs": 2000,
        "enabled": True,
        "order": 3,
    },
    {
        "id": "widget-custom",
        "type": "custom",
        "title": "SPRINT GOALS",
        "metric": "8 / 10 TASKS DONE",
        "icon": "star",
        "color": "#f43f5e",
        "intervalMs": 10000,
        "enabled": True,
        "order": 4,
    },
]

from .automation_scheduler import BUILTIN_AUTOMATION_TEMPLATES

DEFAULT_AUTOMATIONS: list[dict[str, Any]] = [dict(t) for t in BUILTIN_AUTOMATION_TEMPLATES]


class WidgetsStore:
    """Persistent JSON storage for widgets and automation rules."""

    def __init__(self, data_root: Optional[Path] = None) -> None:
        self.data_root = data_root or (Path(__file__).resolve().parent.parent / "data")
        self.data_root.mkdir(parents=True, exist_ok=True)

        self.widgets_file = self.data_root / "widgets.json"
        self.automations_file = self.data_root / "automations.json"

        self._pending_esp32_sync = False
        self._init_defaults()

    def _init_defaults(self) -> None:
        if not self.widgets_file.is_file():
            self._write_json(self.widgets_file, DEFAULT_WIDGETS)
        if not self.automations_file.is_file():
            self._write_json(self.automations_file, DEFAULT_AUTOMATIONS)

    def _read_json(self, path: Path, fallback: Any) -> Any:
        try:
            if path.is_file():
                return json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Failed to read %s: %s", path, exc)
        return fallback

    def _write_json(self, path: Path, data: Any) -> None:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        tmp.replace(path)

    # --- Widgets API ---
    def get_widgets(self) -> list[dict[str, Any]]:
        widgets = self._read_json(self.widgets_file, DEFAULT_WIDGETS)
        widgets.sort(key=lambda w: w.get("order", 0))
        return widgets

    def save_widget(self, widget: dict[str, Any]) -> list[dict[str, Any]]:
        widgets = self.get_widgets()
        wid = widget.get("id")
        if not wid:
            wid = f"widget-{int(time.time() * 1000)}"
            widget["id"] = wid

        existing_idx = next((i for i, w in enumerate(widgets) if w.get("id") == wid), None)
        if existing_idx is not None:
            widgets[existing_idx].update(widget)
        else:
            if "order" not in widget:
                widget["order"] = len(widgets)
            widgets.append(widget)

        self._write_json(self.widgets_file, widgets)
        self._pending_esp32_sync = True
        return self.get_widgets()

    def delete_widget(self, widget_id: str) -> list[dict[str, Any]]:
        widgets = [w for w in self.get_widgets() if w.get("id") != widget_id]
        self._write_json(self.widgets_file, widgets)
        self._pending_esp32_sync = True
        return widgets

    def reorder_widgets(self, ordered_ids: list[str]) -> list[dict[str, Any]]:
        widgets = self.get_widgets()
        id_map = {w.get("id"): w for w in widgets}
        new_list = []
        for idx, wid in enumerate(ordered_ids):
            if wid in id_map:
                id_map[wid]["order"] = idx
                new_list.append(id_map[wid])
        # Append any missing
        for w in widgets:
            if w.get("id") not in ordered_ids:
                w["order"] = len(new_list)
                new_list.append(w)

        self._write_json(self.widgets_file, new_list)
        self._pending_esp32_sync = True
        return self.get_widgets()

    # --- Automations API ---
    def get_automations(self) -> list[dict[str, Any]]:
        return self._read_json(self.automations_file, DEFAULT_AUTOMATIONS)

    def save_automation(self, auto: dict[str, Any]) -> list[dict[str, Any]]:
        automations = self.get_automations()
        aid = auto.get("id")
        if not aid:
            aid = f"auto-{int(time.time() * 1000)}"
            auto["id"] = aid

        existing_idx = next((i for i, a in enumerate(automations) if a.get("id") == aid), None)
        if existing_idx is not None:
            automations[existing_idx].update(auto)
        else:
            automations.append(auto)

        self._write_json(self.automations_file, automations)
        self._pending_esp32_sync = True
        return self.get_automations()

    def delete_automation(self, auto_id: str) -> list[dict[str, Any]]:
        automations = [a for a in self.get_automations() if a.get("id") != auto_id]
        self._write_json(self.automations_file, automations)
        self._pending_esp32_sync = True
        return automations

    # --- Compact Robot JSON Payload ---
    def build_compact_robot_payload(self) -> dict[str, Any]:
        """Serialize active widgets and automations into a minimal JSON payload for ESP32-S3."""
        enabled_widgets = [w for w in self.get_widgets() if w.get("enabled", True)]
        enabled_automations = [a for a in self.get_automations() if a.get("enabled", True)]

        return {
            "type": "widget_config",
            "version": 1,
            "timestamp": int(time.time()),
            "widgets": [
                {
                    "id": w.get("id", ""),
                    "t": w.get("type", "custom")[:10],
                    "title": str(w.get("title", ""))[:20],
                    "metric": str(w.get("metric", ""))[:24],
                    "icon": str(w.get("icon", "star"))[:10],
                    "color": str(w.get("color", "#00f0ff"))[:7],
                    "interval": int(w.get("intervalMs", 5000)),
                }
                for w in enabled_widgets
            ],
            "automations": [
                {
                    "id": a.get("id", ""),
                    "trigger": a.get("trigger", "")[:20],
                    "action": a.get("action", "")[:20],
                    "target": str(a.get("actionTarget", ""))[:64],
                }
                for a in enabled_automations
            ],
        }

    async def push_to_esp32(self, bus: Any) -> dict[str, Any]:
        """Send compact JSON config to ESP32 over port 8443, or queue if offline."""
        payload = self.build_compact_robot_payload()
        connected = bool(bus and getattr(bus, "esp32_connected_count", 0) > 0)

        if connected:
            try:
                raw_json = json.dumps(payload).encode("utf-8")
                # Send text or binary JSON message to ESP32 WebSocket clients
                if hasattr(bus, "broadcast_esp32_text"):
                    await bus.broadcast_esp32_text(raw_json.decode("utf-8"))
                elif hasattr(bus, "broadcast_esp32"):
                    await bus.broadcast_esp32(raw_json)
                self._pending_esp32_sync = False
                logger.info("Pushed widget/automation config to connected ESP32-S3 (%d bytes)", len(raw_json))
                return {
                    "status": "synced",
                    "esp32_connected": True,
                    "message": "Pushed active widgets and automations to ESP32-S3 TFT.",
                    "payload": payload,
                }
            except Exception as exc:
                logger.error("Failed to push config to ESP32: %s", exc)
                return {
                    "status": "error",
                    "esp32_connected": True,
                    "message": f"Send failed: {exc}",
                }

        self._pending_esp32_sync = True
        return {
            "status": "queued_offline",
            "esp32_connected": False,
            "message": "ESP32 offline. Config queued and will push automatically on connect.",
            "payload": payload,
        }
