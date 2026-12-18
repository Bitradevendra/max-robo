"""MicroSD Card and Local Vault Storage Manager for LOBO.

Supports:
- All file types (*/*): images, audio, binaries, documents, code, logs
- Local caching in agentic-mode/data/sd_vault/
- Online/offline synchronization tracking ('Synced' vs 'Pending ESP32')
- Inline read/write for text, JSON, and note files
- Streaming file sync to ESP32-S3 MicroSD over port 8443
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)


class SDCardManager:
    """Manages files in local SD vault and bridges to ESP32 MicroSD SPI."""

    def __init__(self, vault_dir: Optional[Path] = None, sync_state_file: Optional[Path] = None) -> None:
        root = Path(__file__).resolve().parent.parent / "data"
        self.vault_dir = vault_dir or (root / "sd_vault")
        self.vault_dir.mkdir(parents=True, exist_ok=True)
        self.sync_state_file = sync_state_file or (root / "sd_sync_state.json")
        self._init_defaults()

    def _init_defaults(self) -> None:
        # Seed an initial readme/status file if vault is empty
        readme = self.vault_dir / "LOBO_SD_README.txt"
        if not readme.is_file() and not any(self.vault_dir.iterdir()):
            readme.write_text(
                "LOBO ESP32-S3 MicroSD Storage\n"
                "Hardware SPI: CS=38, MOSI=39, MISO=40, SCK=41\n"
                "All file types (*/*) supported.\n",
                encoding="utf-8",
            )

    def _read_sync_state(self) -> dict[str, str]:
        if self.sync_state_file.is_file():
            try:
                return json.loads(self.sync_state_file.read_text(encoding="utf-8"))
            except Exception:
                pass
        return {}

    def _write_sync_state(self, state: dict[str, str]) -> None:
        try:
            self.sync_state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")
        except Exception as exc:
            logger.warning("Failed to write SD sync state: %s", exc)

    def list_files(self, esp32_online: bool = False) -> list[dict[str, Any]]:
        """List all vault files with metadata, mime category, and sync badge."""
        sync_state = self._read_sync_state()
        files: list[dict[str, Any]] = []

        for p in sorted(self.vault_dir.iterdir()):
            if p.is_file() and not p.name.startswith("."):
                size = p.stat().st_size
                mtime = int(p.stat().st_mtime)
                ext = p.suffix.lower().lstrip(".")
                ftype = "other"
                is_text = ext in ("txt", "json", "md", "csv", "log", "py", "js", "cpp", "h", "xml", "html", "css", "yaml", "ini")
                
                if ext in ("png", "jpg", "jpeg", "webp", "gif", "rgb565", "bmp"):
                    ftype = "image"
                elif ext in ("wav", "mp3", "opus", "pcm", "flac"):
                    ftype = "audio"
                elif ext in ("pdf", "txt", "md", "csv", "log"):
                    ftype = "document"
                elif ext in ("py", "js", "cpp", "c", "h", "json", "yaml"):
                    ftype = "code"
                elif ext in ("zip", "tar", "gz", "bin", "ota"):
                    ftype = "archive"

                h = hashlib.sha256()
                try:
                    with open(p, "rb") as f:
                        for chunk in iter(lambda: f.read(65536), b""):
                            h.update(chunk)
                    sha256_hex = h.hexdigest()
                except Exception:
                    sha256_hex = ""

                # Sync status: 'synced' vs 'pending_esp32'
                saved_status = sync_state.get(p.name, "pending_esp32")
                if not esp32_online and saved_status == "synced":
                    status_badge = "Synced (Cached)"
                elif saved_status == "synced":
                    status_badge = "Synced"
                else:
                    status_badge = "Pending ESP32"

                files.append({
                    "name": p.name,
                    "size": size,
                    "sizeBytes": size,
                    "modified": mtime,
                    "modifiedTimestamp": mtime,
                    "type": ftype,
                    "extension": ext,
                    "isText": is_text,
                    "sha256Hex": sha256_hex,
                    "syncStatus": status_badge,
                })
        return files

    def get_file_path(self, filename: str) -> Optional[Path]:
        clean = os.path.basename(filename).strip()
        p = self.vault_dir / clean
        return p if p.is_file() else None

    def read_text_content(self, filename: str) -> Optional[str]:
        p = self.get_file_path(filename)
        if p and p.is_file():
            try:
                return p.read_text(encoding="utf-8")
            except Exception:
                return p.read_text(encoding="latin-1")
        return None

    def write_text_content(self, filename: str, content: str) -> dict[str, Any]:
        clean = os.path.basename(filename).strip()
        p = self.vault_dir / clean
        p.write_text(content, encoding="utf-8")
        
        # Mark as pending sync to ESP32
        sync_state = self._read_sync_state()
        sync_state[clean] = "pending_esp32"
        self._write_sync_state(sync_state)

        return {
            "name": clean,
            "size": p.stat().st_size,
            "modified": int(time.time()),
            "syncStatus": "Pending ESP32",
        }

    def save_upload(self, filename: str, content_bytes: bytes) -> dict[str, Any]:
        """Save any uploaded file to the local vault."""
        clean = os.path.basename(filename).strip()
        if not clean:
            clean = f"upload_{int(time.time())}.bin"

        dest = self.vault_dir / clean
        dest.write_bytes(content_bytes)

        sync_state = self._read_sync_state()
        sync_state[clean] = "pending_esp32"
        self._write_sync_state(sync_state)

        h = hashlib.sha256(content_bytes).hexdigest()
        return {
            "name": clean,
            "size": len(content_bytes),
            "sizeBytes": len(content_bytes),
            "modified": int(time.time()),
            "sha256Hex": h,
            "syncStatus": "Pending ESP32",
        }

    def delete_file(self, filename: str) -> bool:
        clean = os.path.basename(filename).strip()
        p = self.vault_dir / clean
        if p.is_file():
            p.unlink()
            sync_state = self._read_sync_state()
            if clean in sync_state:
                del sync_state[clean]
                self._write_sync_state(sync_state)
            return True
        return False

    async def sync_all_to_esp32(self, bus: Any) -> dict[str, Any]:
        """Transmit pending files to ESP32 over port 8443."""
        connected = bool(bus and getattr(bus, "esp32_connected_count", 0) > 0)
        sync_state = self._read_sync_state()
        files = self.list_files(esp32_online=connected)

        if not connected:
            return {
                "status": "queued_offline",
                "esp32_connected": False,
                "message": "ESP32 offline. Stored locally in vault; will sync on connection.",
                "files_count": len(files),
            }

        synced_count = 0
        for f in files:
            fname = f["name"]
            p = self.vault_dir / fname
            if p.is_file():
                try:
                    data_b64 = base64.b64encode(p.read_bytes()).decode("ascii")
                    msg = {
                        "type": "sd_file_chunk",
                        "filename": fname,
                        "data_b64": data_b64,
                        "size": p.stat().st_size,
                    }
                    raw = json.dumps(msg)
                    if hasattr(bus, "broadcast_esp32_text"):
                        await bus.broadcast_esp32_text(raw)
                    elif hasattr(bus, "broadcast_esp32"):
                        await bus.broadcast_esp32(raw.encode("utf-8"))
                    sync_state[fname] = "synced"
                    synced_count += 1
                except Exception as exc:
                    logger.warning("Failed to sync %s to ESP32: %s", fname, exc)

        self._write_sync_state(sync_state)
        return {
            "status": "synced",
            "esp32_connected": True,
            "message": f"Successfully synced {synced_count} file(s) to ESP32 MicroSD.",
            "files_count": len(files),
        }
