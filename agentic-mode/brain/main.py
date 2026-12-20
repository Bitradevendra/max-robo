"""Entry point combining BrainBus + Hermes Agent + Whisper STT + Kokoro TTS + Laptop Widget/Scheduler Runtime."""

from __future__ import annotations

import asyncio
import functools
import http.cookies
import http.server
import json
import logging
import math
import os
import signal
import socket
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

# Support both `python brain/main.py` and `python -m brain.main`
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from brain.auth_rbac import (
    AuthRBACManager,
    SlidingWindowRateLimiter,
    redact_secrets,
    role_allows,
)
from brain.automation_scheduler import AutomationScheduler
from brain.bus import BrainBus
from brain.config import ConfigError, load_config
from brain.consent_gate import ConsentGate
from brain.data_store import DataStore
from brain.hermes_agent import HermesAPIError, HermesBrainAgent, classify_api_error
from brain.provider_manager import (
    ProviderManager,
    format_model_options,
    is_model_permitted,
    sort_models_for_provider,
)
from brain.sd_manager import SDCardManager
from brain.stt_whisper import WhisperSTT
from brain.tts_kokoro import KokoroTTS
from brain.tts_multi import MultiTTSManager
from brain.widget_runtime import WidgetRuntime
from brain.widgets_store import WidgetsStore

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("agentic_brain")

MAX_REQUEST_BODY_BYTES = 1 * 1024 * 1024  # 1 MiB cap for HTTP request bodies
_RAW_UPLOAD_PATHS = frozenset({"/api/sd/upload", "/api/vault/upload"})


def _safe_error_text(exc_or_msg: Any, fallback: str = "Request failed") -> str:
    cleaned = redact_secrets(str(exc_or_msg or "")).strip()
    if not cleaned:
        return fallback
    return cleaned[:240]


class _QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(
        self,
        *args: object,
        directory: str | None = None,
        desktop_dir: Path | None = None,
        sim_dir: Path | None = None,
        data_store: DataStore | None = None,
        provider_mgr: ProviderManager | None = None,
        tts_mgr: MultiTTSManager | None = None,
        hermes_agent: HermesBrainAgent | None = None,
        bus: BrainBus | None = None,
        widgets_store: WidgetsStore | None = None,
        sd_mgr: SDCardManager | None = None,
        widget_runtime: WidgetRuntime | None = None,
        scheduler: AutomationScheduler | None = None,
        auth_mgr: AuthRBACManager | None = None,
        consent_gate: ConsentGate | None = None,
        rate_limiter: SlidingWindowRateLimiter | None = None,
        **kwargs: object,
    ) -> None:
        self.desktop_dir = desktop_dir
        self.sim_dir = sim_dir
        self.data_store = data_store
        self.provider_mgr = provider_mgr
        self.tts_mgr = tts_mgr
        self.hermes_agent = hermes_agent
        self.bus = bus
        self.widgets_store = widgets_store
        self.sd_mgr = sd_mgr
        self.widget_runtime = widget_runtime
        self.scheduler = scheduler
        self.auth_mgr = auth_mgr
        self.consent_gate = consent_gate or (bus.consent_gate if bus is not None else None)
        self.rate_limiter = rate_limiter

        chosen_dir = str(
            desktop_dir
            if (desktop_dir and desktop_dir.is_dir())
            else (sim_dir if sim_dir else (directory or "."))
        )
        super().__init__(*args, directory=chosen_dir, **kwargs)

    def end_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Filename")
        super().end_headers()

    def _send_json(
        self,
        status_code: int,
        data: Any,
        *,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _client_ip(self) -> str:
        try:
            return str(self.client_address[0])
        except Exception:
            return "unknown"

    def _check_rate_limit(
        self,
        bucket: str,
        *,
        limit: int | None = None,
        window_sec: float | None = None,
    ) -> bool:
        if self.rate_limiter is None:
            return True
        allowed, retry_after = self.rate_limiter.allow(
            f"{self._client_ip()}:{bucket}",
            limit=limit,
            window_sec=window_sec,
        )
        if not allowed:
            retry_header = str(max(1, int(math.ceil(retry_after))))
            self._send_json(
                429,
                {
                    "status": "error",
                    "error": "Rate limit exceeded",
                    "retry_after_sec": retry_after,
                },
                extra_headers={"Retry-After": retry_header},
            )
            return False
        return True

    def _extract_token(self) -> str:
        auth_hdr = self.headers.get("Authorization") or ""
        if auth_hdr.lower().startswith("bearer "):
            return auth_hdr[7:].strip()
        cookie_hdr = self.headers.get("Cookie") or ""
        if cookie_hdr:
            jar = http.cookies.SimpleCookie()
            try:
                jar.load(cookie_hdr)
                if "lobo_session" in jar:
                    return jar["lobo_session"].value
            except Exception:
                pass
        return ""

    def _current_session(self) -> dict[str, Any] | None:
        if self.auth_mgr is None:
            return None
        token = self._extract_token()
        return self.auth_mgr.verify_token(token) if token else None

    def _authorize(self, required_role: str = "user") -> dict[str, Any] | None:
        """Enforce auth/RBAC when configured; return session dict (or synthetic local-dev)."""
        if self.auth_mgr is None or not self.auth_mgr.is_configured():
            return {"user": "local-dev", "role": "owner", "unconfigured": True}
        session = self._current_session()
        if session is None:
            self._send_json(401, {"status": "error", "error": "Authentication required"})
            return None
        if not role_allows(session.get("role"), required_role):
            self._send_json(
                403,
                {"status": "error", "error": f"Forbidden: requires '{required_role}' role"},
            )
            return None
        return session

    def _read_bounded_body(self) -> tuple[bool, bytes]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None or str(raw_len).strip() == "":
            return True, b""
        try:
            content_len = int(raw_len)
        except (ValueError, TypeError):
            self._send_json(400, {"status": "error", "error": "Invalid Content-Length header"})
            return False, b""
        if content_len < 0:
            self._send_json(400, {"status": "error", "error": "Negative Content-Length header"})
            return False, b""
        if content_len > MAX_REQUEST_BODY_BYTES:
            self.close_connection = True
            self._send_json(
                413,
                {
                    "status": "error",
                    "error": f"Request body exceeds {MAX_REQUEST_BODY_BYTES} byte limit",
                },
            )
            try:
                self.wfile.flush()
                import socket as _sock
                self.connection.shutdown(_sock.SHUT_WR)
            except OSError:
                pass
            return False, b""
        return True, (self.rfile.read(content_len) if content_len > 0 else b"")

    def _parse_json_dict(self, raw_body: bytes, *, required: bool = False) -> tuple[bool, dict[str, Any]]:
        if not raw_body:
            if required:
                self._send_json(400, {"status": "error", "error": "JSON object body required"})
                return False, {}
            return True, {}
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except Exception:
            self._send_json(400, {"status": "error", "error": "Invalid JSON body"})
            return False, {}
        if not isinstance(parsed, dict):
            self._send_json(400, {"status": "error", "error": "JSON body must be an object"})
            return False, {}
        return True, parsed

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.end_headers()

    def do_PUT(self) -> None:
        self.do_POST()

    def _extract_param_or_path(self, prefix: str, url_path: str, query_string: str, param_name: str) -> str:
        if url_path.startswith(prefix) and len(url_path) > len(prefix):
            sub = url_path[len(prefix):].lstrip("/")
            if sub:
                return urllib.parse.unquote(sub)
        params = dict(part.split("=", 1) for part in query_string.split("&") if "=" in part)
        val = params.get(param_name, "")
        return urllib.parse.unquote(val) if val else ""

    def _run_async(self, coro: Any, *, timeout: float = 15.0) -> Any:
        loop = self.bus.loop if (self.bus and hasattr(self.bus, "loop") and self.bus.loop) else None
        if loop and loop.is_running():
            fut = asyncio.run_coroutine_threadsafe(coro, loop)
            return fut.result(timeout=timeout)
        return asyncio.run(coro)

    def do_GET(self) -> None:
        url_path = self.path.split("?", 1)[0]
        query_string = self.path.split("?", 1)[1] if "?" in self.path else ""

        # --- Health Check ---
        if url_path == "/health":
            self._send_json(
                200,
                {
                    "status": "ok",
                    "service": "lobo-web",
                    "desktop_ui": bool(self.desktop_dir and self.desktop_dir.is_dir()),
                    "sim": bool(self.sim_dir and self.sim_dir.is_dir()),
                },
            )
            return

        # --- Auth & RBAC Endpoints ---
        if url_path == "/auth/status":
            if not self._check_rate_limit("auth_status"):
                return
            session = self._current_session()
            status_info = (
                self.auth_mgr.status(session)
                if self.auth_mgr is not None
                else {"configured": False, "auth_required": False, "authenticated": False, "user": None, "role": None}
            )
            self._send_json(200, {"status": "ok", **status_info})
            return

        if url_path == "/auth/me":
            if not self._check_rate_limit("auth_me"):
                return
            if self.auth_mgr is not None and self.auth_mgr.is_configured():
                session = self._authorize("guest")
                if session is None:
                    return
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "configured": True,
                        "authenticated": True,
                        "user": session["user"],
                        "role": session["role"],
                    },
                )
            else:
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "configured": False,
                        "authenticated": False,
                        "user": None,
                        "role": None,
                    },
                )
            return

        if url_path == "/audit":
            if not self._check_rate_limit("audit"):
                return
            session = self._authorize("admin")
            if session is None:
                return
            if self.consent_gate is None:
                self._send_json(200, {"status": "ok", "entries": []})
                return
            try:
                entries = self.consent_gate.get_audit_log(actor_role=session.get("role"))
            except PermissionError as exc:
                self._send_json(403, {"status": "error", "error": str(exc)})
                return
            self._send_json(200, {"status": "ok", "entries": entries})
            return

        if url_path == "/api/notifications":
            if not self._check_rate_limit("api_get"):
                return
            if self._authorize("user") is None:
                return
            items = list(self.bus.recent_notifications) if self.bus is not None else []
            self._send_json(200, {"status": "ok", "notifications": items})
            return

        if url_path == "/api/notifications/summary":
            if not self._check_rate_limit("api_get"):
                return
            if self._authorize("user") is None:
                return
            summary = (
                self.bus.summarize_notifications()
                if self.bus is not None
                else "You have no recent notifications."
            )
            self._send_json(200, {"status": "ok", "summary": summary})
            return

        # Enforce rate limit and auth on remaining /api/* GET endpoints
        if url_path.startswith("/api/") or url_path == "/settings":
            if not self._check_rate_limit("api_get"):
                return
            if self._authorize("user") is None:
                return

        # --- API: Config & Settings & Providers (NEVER expose raw API keys!) ---
        if url_path in ("/api/config", "/api/settings", "/settings") and self.provider_mgr:
            cfg = self.provider_mgr.public_config()
            self._send_json(
                200,
                {
                    "status": "ok",
                    "config": cfg,
                    "providers": self.provider_mgr.list_providers(),
                },
            )
            return

        if url_path == "/api/providers/models" and self.provider_mgr:
            params = dict(part.split("=", 1) for part in query_string.split("&") if "=" in part)
            pid = params.get("provider", "openrouter")
            prov = self.provider_mgr.get_provider(pid)
            models = sort_models_for_provider(
                pid, [m for m in prov.get("models", []) if is_model_permitted(m)]
            )
            self._send_json(
                200,
                {
                    "status": "ok",
                    "provider": pid,
                    "models": models,
                    "model_options": format_model_options(pid, models),
                },
            )
            return

        # --- API: Windows Dynamic Island Settings ---
        if url_path == "/api/island/settings" and self.data_store:
            self._send_json(
                200,
                {
                    "status": "ok",
                    "config": self.data_store.get_island_config(),
                },
            )
            return

        # --- API: Kokoro TTS Catalog ---
        if url_path in ("/api/tts/catalog", "/api/tts/voices") and self.tts_mgr:
            self._send_json(200, {"status": "ok", **self.tts_mgr.get_catalog()})
            return

        # --- API: Audio Stream for Web Playback (Unique audio_id + stale-safe /api/audio/last) ---
        if url_path in ("/api/audio/last", "/api/audio/last.wav") and self.tts_mgr:
            if self.tts_mgr.synthesis_in_progress:
                self._send_json(404, {"error": "Audio synthesis in progress"})
                return
            wav_data = self.tts_mgr.last_wav_bytes
            if wav_data:
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(wav_data)
                return
            self._send_json(404, {"error": "No audio synthesized yet"})
            return

        if url_path.startswith("/api/audio/") and self.tts_mgr:
            audio_id = urllib.parse.unquote(url_path[len("/api/audio/") :].strip("/"))
            wav_data = self.tts_mgr.get_wav_by_id(audio_id)
            if wav_data:
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(wav_data)
                return
            self._send_json(404, {"error": "Audio ID not ready or expired"})
            return

        # --- API: Laptop Custom Widgets ---
        if url_path == "/api/widgets":
            if self.widget_runtime is not None:
                widgets = self.widget_runtime.list_widgets()
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "widgets": widgets,
                        "custom_widgets": widgets,
                        "active_widget_id": self.widget_runtime.active_widget_id,
                        "latest_frame": self.widget_runtime.latest_frame,
                    },
                )
                return
            widgets = self.widgets_store.get_widgets() if self.widgets_store else (
                self.data_store.get_custom_widgets() if self.data_store else []
            )
            self._send_json(200, {"status": "ok", "widgets": widgets, "custom_widgets": widgets})
            return

        # --- API: Laptop Automations & Templates ---
        if url_path == "/api/automations":
            automations = (
                self.scheduler.list_automations()
                if self.scheduler is not None
                else (self.widgets_store.get_automations() if self.widgets_store else [])
            )
            self._send_json(200, {"status": "ok", "automations": automations})
            return

        if url_path == "/api/automations/templates" and self.scheduler is not None:
            self._send_json(200, {"status": "ok", "templates": self.scheduler.get_templates()})
            return

        # --- API: MicroSD Card Files & Content ---
        if url_path == "/api/sd/files":
            online = bool(self.bus and self.bus.esp32_connected_count > 0)
            files = self.sd_mgr.list_files(esp32_online=online) if self.sd_mgr else []
            self._send_json(200, {"status": "ok", "files": files, "esp32_connected": online})
            return

        if url_path.startswith("/api/sd/download"):
            fname = self._extract_param_or_path("/api/sd/download", url_path, query_string, "file")
            fpath = self.sd_mgr.get_file_path(fname) if self.sd_mgr else None
            if fpath and fpath.is_file():
                data = fpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{fpath.name}"')
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self._send_json(404, {"error": "File not found"})
            return

        if url_path.startswith("/api/sd/content"):
            fname = self._extract_param_or_path("/api/sd/content", url_path, query_string, "file")
            content = self.sd_mgr.read_text_content(fname) if self.sd_mgr else None
            if content is not None:
                self._send_json(200, {"status": "ok", "filename": fname, "content": content})
                return
            self._send_json(404, {"error": "File not found or not readable as text"})
            return

        # --- Legacy Screens, Habits, Notes, Vault ---
        if url_path == "/api/screens" and self.data_store:
            self._send_json(
                200,
                {
                    "status": "ok",
                    "habits": self.data_store.get_habits(),
                    "notes": self.data_store.get_notes(),
                    "custom_widgets": (
                        self.widget_runtime.list_widgets()
                        if self.widget_runtime is not None
                        else (self.widgets_store.get_widgets() if self.widgets_store else self.data_store.get_custom_widgets())
                    ),
                    "config": self.data_store.get_screens_config(),
                },
            )
            return

        if url_path == "/api/vault/files" and (self.sd_mgr or self.data_store):
            self._send_json(
                200,
                {
                    "status": "ok",
                    "files": self.sd_mgr.list_files() if self.sd_mgr else self.data_store.list_vault_files(),
                    "esp32_connected": bool(self.bus and self.bus.esp32_connected_count > 0),
                },
            )
            return

        if url_path == "/api/vault/download" and (self.sd_mgr or self.data_store):
            params = dict(part.split("=", 1) for part in query_string.split("&") if "=" in part)
            fname = params.get("file", "")
            fpath = (self.sd_mgr.get_file_path(fname) if self.sd_mgr else None) or (self.data_store.get_vault_file_path(fname) if self.data_store else None)
            if fpath and fpath.is_file():
                data = fpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{fpath.name}"')
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self._send_json(404, {"error": "File not found"})
            return

        # Route /sim and /virtual-esp32 to virtual simulator
        if url_path in ("/sim", "/sim/", "/virtual-esp32", "/virtual-esp32/"):
            if self.sim_dir and (self.sim_dir / "index.html").is_file():
                content = (self.sim_dir / "index.html").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return

        if self.path.startswith("/sim/"):
            subpath = self.path[5:]
            if self.sim_dir and (self.sim_dir / subpath).is_file():
                self.directory = str(self.sim_dir)
                self.path = "/" + subpath
                super().do_GET()
                return

        if self.path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self) -> None:
        url_path = self.path.split("?", 1)[0]
        query_string = self.path.split("?", 1)[1] if "?" in self.path else ""

        is_auth_write = url_path in ("/auth/setup", "/auth/login")
        if is_auth_write:
            if not self._check_rate_limit("auth_write", limit=20, window_sec=60.0):
                return
        elif not self._check_rate_limit("api_post"):
            return

        body_ok, raw_body = self._read_bounded_body()
        if not body_ok:
            return

        data: dict[str, Any] = {}
        ctype = (self.headers.get("Content-Type") or "").lower()
        if url_path not in _RAW_UPLOAD_PATHS and raw_body:
            if "application/json" in ctype or url_path.startswith("/auth/"):
                json_ok, data = self._parse_json_dict(raw_body)
                if not json_ok:
                    return

        # --- Auth Endpoints ---
        if url_path == "/auth/setup":
            if self.auth_mgr is None:
                self._send_json(503, {"status": "error", "error": "Auth manager unavailable"})
                return
            if self.auth_mgr.is_configured():
                self._send_json(409, {"status": "error", "error": "Auth is already configured"})
                return
            username = str(data.get("username") or "owner").strip()
            password = str(data.get("password") or "")
            try:
                sess = self.auth_mgr.setup_owner(username, password)
            except ValueError as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
                return
            except RuntimeError as exc:
                self._send_json(409, {"status": "error", "error": _safe_error_text(exc)})
                return
            cookie = f"lobo_session={sess['token']}; HttpOnly; SameSite=Lax; Path=/"
            self._send_json(200, {"status": "ok", **sess}, extra_headers={"Set-Cookie": cookie})
            return

        if url_path == "/auth/login":
            if self.auth_mgr is None or not self.auth_mgr.is_configured():
                self._send_json(400, {"status": "error", "error": "Auth is not configured"})
                return
            username = str(data.get("username") or "").strip()
            password = str(data.get("password") or "")
            user_info = self.auth_mgr.authenticate(username, password)
            if user_info is None:
                self._send_json(401, {"status": "error", "error": "Invalid credentials"})
                return
            sess = self.auth_mgr.create_session(user_info["user"], user_info["role"])
            cookie = f"lobo_session={sess['token']}; HttpOnly; SameSite=Lax; Path=/"
            self._send_json(200, {"status": "ok", **sess}, extra_headers={"Set-Cookie": cookie})
            return

        if url_path == "/auth/logout":
            token = self._extract_token()
            if self.auth_mgr is not None and token:
                self.auth_mgr.revoke_token(token)
            clear_cookie = "lobo_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
            self._send_json(200, {"status": "ok"}, extra_headers={"Set-Cookie": clear_cookie})
            return

        # RBAC check for API mutations when auth is configured
        if url_path in ("/api/tts/preview", "/api/tts/test"):
            if self._authorize("user") is None:
                return
        elif url_path.startswith("/api/") or url_path == "/settings":
            if self._authorize("admin") is None:
                return

        # --- POST /api/settings, /api/config, /settings (Strict Key/URL Isolation + Hot-Reload) ---
        if url_path in ("/api/config", "/api/settings", "/settings") and self.provider_mgr:
            try:
                current = self.provider_mgr.apply_settings_update(data)
            except ValueError as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
                return
            if self.hermes_agent:
                self.hermes_agent.reconfigure(
                    provider=current["provider"],
                    model=current["model"],
                    api_key=current["api_key"],
                    base_url=current["base_url"],
                    language=current["response_language"],
                )
            if self.tts_mgr:
                self.tts_mgr.reconfigure(
                    engine="kokoro",
                    language=current.get("response_language"),
                    voice=current.get("tts_voice"),
                )

            self._send_json(200, {"status": "ok", "config": self.provider_mgr.public_config(current)})
            return

        # --- POST /api/island/settings (Persist island_config.json + Broadcast on :8765) ---
        if url_path == "/api/island/settings" and self.data_store:
            island_cfg = self.data_store.save_island_config(data)
            if self.bus is not None:
                self.bus.latest_island_config = dict(island_cfg)
                try:
                    self._run_async(self.bus.broadcast_island_config(island_cfg), timeout=2.0)
                except Exception as exc:
                    logger.warning("Failed to broadcast island_config: %s", exc)
            self._send_json(200, {"status": "ok", "config": island_cfg})
            return

        # --- POST /api/island/test (Trigger Expand / Test Notification on :8765) ---
        if url_path == "/api/island/test":
            payload = {
                "type": "island_test",
                "title": str(data.get("title") or "LOBO Island"),
                "detail": str(data.get("detail") or "Test Notification / Expanded Preview"),
            }
            if self.bus is not None:
                try:
                    self._run_async(self.bus.broadcast_ui(payload), timeout=2.0)
                except Exception as exc:
                    logger.warning("Failed to broadcast island_test: %s", exc)
            self._send_json(200, {"status": "ok", "event": payload})
            return

        # --- POST /api/providers/test (Live /models Test Connection) ---
        if url_path in ("/api/providers/test", "/api/settings/test") and self.provider_mgr:
            prov = str(data.get("provider") or "openrouter").strip().lower()
            key = str(data.get("api_key") or "").strip()
            base_url = data.get("base_url")
            if not key or key.startswith("****"):
                curr = self.provider_mgr.read_current_config()
                key = (curr.get("api_keys") or {}).get(prov, "")

            ok, msg, models = self.provider_mgr.test_connection(prov, key, base_url)
            self._send_json(
                200,
                {
                    "status": "ok",
                    "success": ok,
                    "message": msg,
                    "models": models,
                    "model_options": format_model_options(prov, models),
                },
            )
            return

        # --- POST /api/tts/preview & /api/tts/test (Synchronous Kokoro 24kHz WAV Preview) ---
        if url_path in ("/api/tts/preview", "/api/tts/test") and self.tts_mgr:
            text = str(data.get("text") or "Hello! I am LOBO, speaking clearly with Kokoro neural voice.").strip()
            voice = data.get("voice")
            lang = data.get("language")
            if voice or lang:
                self.tts_mgr.reconfigure(engine="kokoro", language=lang, voice=voice)

            try:
                wav_bytes = self._run_async(
                    self.tts_mgr.speak(text, voice=voice, language=lang, play_local=False),
                    timeout=15.0,
                )
                audio_id = self.tts_mgr.current_audio_id or "last"
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "audio_id": audio_id,
                        "audio_url": f"/api/audio/{audio_id}",
                        "bytes": len(wav_bytes),
                        "sample_rate_hz": 24000,
                        "language": self.tts_mgr.language,
                        "voice": self.tts_mgr.voice,
                    },
                )
            except Exception as exc:
                logger.error("TTS preview failed: %s", _safe_error_text(exc))
                self._send_json(500, {"status": "error", "error": "TTS preview failed"})
            return

        # --- POST /api/widgets/generate (Hermes generates Laptop Widget + 160x128 primitives) ---
        if url_path == "/api/widgets/generate":
            if self.widget_runtime is None:
                self._send_json(503, {"status": "error", "error": "WidgetRuntime unavailable"})
                return
            prompt = str(data.get("prompt") or "").strip()
            wid = data.get("id")
            refresh_sec = data.get("refresh_seconds")
            try:
                pkg = self.widget_runtime.generate_widget(
                    prompt,
                    self.hermes_agent,
                    widget_id=str(wid) if wid else None,
                    refresh_seconds=int(refresh_sec) if refresh_sec else None,
                )
                frame = pkg.get("last_frame")
                if frame is not None and self.bus and self.bus.loop and self.bus.loop.is_running():
                    asyncio.run_coroutine_threadsafe(self.widget_runtime.broadcast_frame(frame), self.bus.loop)
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "widget": pkg,
                        "frame": frame,
                        "widgets": self.widget_runtime.list_widgets(),
                        "active_widget_id": self.widget_runtime.active_widget_id,
                    },
                )
            except Exception as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
            return

        # --- POST /api/widgets/<id>/activate or /api/widgets/activate ---
        if (url_path.startswith("/api/widgets/") and url_path.endswith("/activate")) or url_path == "/api/widgets/activate":
            if self.widget_runtime is None:
                self._send_json(503, {"status": "error", "error": "WidgetRuntime unavailable"})
                return
            if url_path == "/api/widgets/activate":
                wid = str(data.get("id") or "")
            else:
                wid = urllib.parse.unquote(url_path[len("/api/widgets/"):-len("/activate")].strip("/"))
            try:
                frame = self._run_async(self.widget_runtime.activate_and_push(wid or None), timeout=10.0)
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "active_widget_id": self.widget_runtime.active_widget_id,
                        "frame": frame,
                        "widgets": self.widget_runtime.list_widgets(),
                    },
                )
            except Exception as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
            return

        # --- POST /api/widgets/<id>/refresh or /api/widgets/refresh ---
        if (url_path.startswith("/api/widgets/") and url_path.endswith("/refresh")) or url_path == "/api/widgets/refresh":
            if self.widget_runtime is None:
                self._send_json(503, {"status": "error", "error": "WidgetRuntime unavailable"})
                return
            if url_path == "/api/widgets/refresh":
                wid = str(data.get("id") or "") or None
            else:
                wid = urllib.parse.unquote(url_path[len("/api/widgets/"):-len("/refresh")].strip("/")) or None
            try:
                frame = self.widget_runtime.render_widget_now(wid)
                if frame is not None and self.bus and self.bus.loop and self.bus.loop.is_running():
                    asyncio.run_coroutine_threadsafe(self.widget_runtime.broadcast_frame(frame), self.bus.loop)
                self._send_json(200, {"status": "ok", "frame": frame, "widgets": self.widget_runtime.list_widgets()})
            except Exception as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
            return

        # --- POST /api/widgets/push (Stream active draw-frame / legacy config to ESP32 over port 8443) ---
        if url_path == "/api/widgets/push":
            if self.widget_runtime is not None and self.widget_runtime.active_widget_id:
                try:
                    frame = self.widget_runtime.render_widget_now(self.widget_runtime.active_widget_id)
                    if frame is not None and self.bus and self.bus.loop and self.bus.loop.is_running():
                        asyncio.run_coroutine_threadsafe(self.widget_runtime.broadcast_frame(frame), self.bus.loop)
                    connected = bool(self.bus and self.bus.esp32_connected_count > 0)
                    self._send_json(
                        200,
                        {
                            "status": "ok",
                            "pushed": True,
                            "sync_status": "synced" if connected else "queued_offline",
                            "esp32_connected": connected,
                            "frame": frame,
                            "message": "Streamed laptop widget draw-frame JSON.",
                        },
                    )
                except Exception as exc:
                    self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
                return

            res: dict[str, Any] = {}
            if self.widgets_store:
                loop = self.bus.loop if (self.bus and hasattr(self.bus, "loop") and self.bus.loop) else None
                if loop and loop.is_running():
                    try:
                        fut = asyncio.run_coroutine_threadsafe(self.widgets_store.push_to_esp32(self.bus), loop)
                        res = fut.result(timeout=5.0)
                    except Exception as exc:
                        res = {"status": "error", "message": _safe_error_text(exc)}
                else:
                    res = {
                        "status": "queued_offline",
                        "esp32_connected": bool(self.bus and self.bus.esp32_connected_count > 0),
                        "message": "Config queued for ESP32 sync.",
                        "payload": self.widgets_store.build_compact_robot_payload(),
                    }
            payload = res.get("payload") or (self.widgets_store.build_compact_robot_payload() if self.widgets_store else {})
            self._send_json(200, {
                "status": "ok",
                "pushed": True,
                "sync_status": res.get("status", "queued_offline"),
                "esp32_connected": res.get("esp32_connected", False),
                "message": res.get("message", "Pushed active widgets and automations."),
                "compact": payload,
                "payload": payload,
            })
            return

        # --- POST /api/widgets (Direct package save or legacy store fallback) ---
        if url_path == "/api/widgets":
            if self.widget_runtime is not None and ("code" in data):
                try:
                    pkg = self.widget_runtime.save_widget_package(
                        name=str(data.get("name") or "Custom Widget"),
                        prompt=str(data.get("prompt") or ""),
                        code=str(data["code"]),
                        refresh_seconds=int(data.get("refresh_seconds") or 30),
                        widget_id=data.get("id"),
                        activate=bool(data.get("enabled", True)),
                    )
                    frame = pkg.get("last_frame")
                    if frame is not None and self.bus and self.bus.loop and self.bus.loop.is_running():
                        asyncio.run_coroutine_threadsafe(self.widget_runtime.broadcast_frame(frame), self.bus.loop)
                    self._send_json(
                        200,
                        {"status": "ok", "widget": pkg, "frame": frame, "widgets": self.widget_runtime.list_widgets()},
                    )
                except Exception as exc:
                    self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
                return

            if self.widgets_store:
                if data.get("action") == "reorder":
                    widgets = self.widgets_store.reorder_widgets(data.get("order", []))
                else:
                    widgets = self.widgets_store.save_widget(data)
            elif self.data_store:
                widgets = self.data_store.add_or_update_widget(data)
            else:
                widgets = []
            self._send_json(200, {"status": "ok", "widgets": widgets, "custom_widgets": widgets})
            return

        # --- POST /api/automations/generate (Hermes compiles natural-language laptop job) ---
        if url_path == "/api/automations/generate":
            if self.scheduler is None:
                self._send_json(503, {"status": "error", "error": "AutomationScheduler unavailable"})
                return
            prompt = str(data.get("prompt") or "").strip()
            try:
                job = self.scheduler.generate_automation(prompt, self.hermes_agent)
                self._send_json(
                    200,
                    {"status": "ok", "automation": job, "automations": self.scheduler.list_automations()},
                )
            except Exception as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
            return

        # --- POST /api/automations/<id>/run or /api/automations/run ("Run Now") ---
        if (url_path.startswith("/api/automations/") and url_path.endswith("/run")) or url_path == "/api/automations/run":
            if self.scheduler is None:
                self._send_json(503, {"status": "error", "error": "AutomationScheduler unavailable"})
                return
            if url_path == "/api/automations/run":
                aid = str(data.get("id") or "")
            else:
                aid = urllib.parse.unquote(url_path[len("/api/automations/"):-len("/run")].strip("/"))
            extra = str(data.get("extra_context") or "").strip()
            wait_flag = bool(data.get("wait", False))
            loop = self.bus.loop if (self.bus and hasattr(self.bus, "loop") and self.bus.loop) else None
            try:
                if loop and loop.is_running() and not wait_flag:
                    asyncio.run_coroutine_threadsafe(
                        self.scheduler.run_automation(aid, force=True, extra_context=extra),
                        loop,
                    )
                    self._send_json(200, {"status": "ok", "started": True, "automation_id": aid})
                else:
                    res = self._run_async(
                        self.scheduler.run_automation(aid, force=True, extra_context=extra),
                        timeout=30.0,
                    )
                    self._send_json(200, {"status": "ok", **res, "automations": self.scheduler.list_automations()})
            except Exception as exc:
                self._send_json(400, {"status": "error", "error": _safe_error_text(exc)})
            return

        # --- POST /api/automations ---
        if url_path == "/api/automations":
            if self.scheduler is not None:
                automations = self.scheduler.save_automation(data)
                self._send_json(200, {"status": "ok", "automations": automations})
                return
            if self.widgets_store:
                automations = self.widgets_store.save_automation(data)
                self._send_json(200, {"status": "ok", "automations": automations})
                return

        # --- POST /api/sd/upload (Accepts All File Types) ---
        if url_path in ("/api/sd/upload", "/api/vault/upload"):
            filename = self.headers.get("X-Filename", "")
            if not filename:
                fname_param = self._extract_param_or_path("/api/sd/upload", url_path, query_string, "filename") or self._extract_param_or_path("/api/sd/upload", url_path, query_string, "file")
                filename = fname_param

            ctype = self.headers.get("Content-Type", "")
            file_bytes = raw_body
            if "multipart/form-data" in ctype and b"filename=" in raw_body:
                import re as regex
                match = regex.search(rb'filename="([^"]+)"', raw_body)
                if match:
                    filename = match.group(1).decode("utf-8", errors="replace")
                parts = raw_body.split(b"\r\n\r\n", 1)
                if len(parts) > 1:
                    file_bytes = parts[1].rsplit(b"\r\n--", 1)[0]

            if not filename:
                filename = f"upload_{int(time.time())}.bin"

            if self.sd_mgr:
                res = self.sd_mgr.save_upload(filename, file_bytes)
                files = self.sd_mgr.list_files(esp32_online=bool(self.bus and self.bus.esp32_connected_count > 0))
            elif self.data_store:
                res = self.data_store.save_vault_file(filename, file_bytes)
                files = self.data_store.list_vault_files()
            else:
                res, files = {}, []
            self._send_json(200, {"status": "ok", "file": res, "files": files})
            return

        # --- POST /api/sd/save/<filename> ---
        if url_path.startswith("/api/sd/save") and self.sd_mgr:
            fname = self._extract_param_or_path("/api/sd/save", url_path, query_string, "file") or data.get("filename", "")
            content = str(data.get("content", ""))
            res = self.sd_mgr.write_text_content(fname, content)
            self._send_json(200, {"status": "ok", "file": res})
            return

        # --- POST /api/sd/sync ---
        if url_path in ("/api/sd/sync", "/api/vault/sync_esp32"):
            res = {}
            if self.sd_mgr:
                loop = self.bus.loop if (self.bus and hasattr(self.bus, "loop") and self.bus.loop) else None
                if loop and loop.is_running():
                    try:
                        fut = asyncio.run_coroutine_threadsafe(self.sd_mgr.sync_all_to_esp32(self.bus), loop)
                        res = fut.result(timeout=10.0)
                    except Exception as exc:
                        res = {"status": "error", "message": _safe_error_text(exc)}
                else:
                    res = {
                        "status": "queued_offline",
                        "esp32_connected": bool(self.bus and self.bus.esp32_connected_count > 0),
                        "message": "ESP32 offline; queued in vault.",
                    }
            else:
                connected = bool(self.bus and self.bus.esp32_connected_count > 0)
                res = {
                    "status": "synced" if connected else "queued_offline",
                    "esp32_connected": connected,
                    "message": "Files stored locally in vault.",
                }
            status_val = res.get("status", "queued_offline")
            self._send_json(200, {
                "status": status_val if url_path == "/api/vault/sync_esp32" else "ok",
                "synced": status_val == "synced",
                "synced_count": res.get("synced_count", 0),
                "sync_status": status_val,
                "esp32_connected": res.get("esp32_connected", False),
                "message": res.get("message", "Files stored in SD vault."),
                "details": res,
            })
            return

        # --- Legacy Habits & Notes ---
        if url_path == "/api/habits" and self.data_store:
            action = data.get("action", "toggle")
            if action == "toggle":
                habits = self.data_store.toggle_habit(str(data.get("id")))
            elif action == "add":
                habits = self.data_store.add_habit(str(data.get("name", "New Habit")), str(data.get("icon", "check")))
            else:
                habits = self.data_store.get_habits()
            self._send_json(200, {"status": "ok", "habits": habits})
            return

        if url_path == "/api/notes" and self.data_store:
            notes = self.data_store.add_or_update_note(data)
            self._send_json(200, {"status": "ok", "notes": notes})
            return

        self._send_json(404, {"error": "Not Found"})

    def do_DELETE(self) -> None:
        url_path = self.path.split("?", 1)[0]
        query_string = self.path.split("?", 1)[1] if "?" in self.path else ""

        if not self._check_rate_limit("api_delete"):
            return
        if self._authorize("admin") is None:
            return

        # --- DELETE /api/widgets and /api/widgets/<id> ---
        if url_path.startswith("/api/widgets"):
            wid = self._extract_param_or_path("/api/widgets", url_path, query_string, "id")
            if self.widget_runtime is not None:
                was_active = (wid == self.widget_runtime.active_widget_id)
                widgets = self.widget_runtime.delete_widget(wid)
                if was_active and self.bus and self.bus.loop and self.bus.loop.is_running():
                    asyncio.run_coroutine_threadsafe(self.widget_runtime.broadcast_clear(), self.bus.loop)
                self._send_json(200, {"status": "ok", "widgets": widgets, "custom_widgets": widgets})
                return
            if self.widgets_store:
                widgets = self.widgets_store.delete_widget(wid)
            elif self.data_store:
                widgets = self.data_store.delete_widget(wid)
            else:
                widgets = []
            self._send_json(200, {"status": "ok", "widgets": widgets, "custom_widgets": widgets})
            return

        # --- DELETE /api/automations and /api/automations/<id> ---
        if url_path.startswith("/api/automations"):
            aid = self._extract_param_or_path("/api/automations", url_path, query_string, "id")
            if self.scheduler is not None:
                automations = self.scheduler.delete_automation(aid)
                self._send_json(200, {"status": "ok", "automations": automations})
                return
            if self.widgets_store:
                automations = self.widgets_store.delete_automation(aid)
                self._send_json(200, {"status": "ok", "automations": automations})
                return

        # --- DELETE /api/sd/files/<filename> or ?file=<filename> ---
        if url_path.startswith("/api/sd/files") or url_path == "/api/vault/delete":
            fname = self._extract_param_or_path("/api/sd/files", url_path, query_string, "file")
            if self.sd_mgr:
                ok = self.sd_mgr.delete_file(fname)
                files = self.sd_mgr.list_files(esp32_online=bool(self.bus and self.bus.esp32_connected_count > 0))
            elif self.data_store:
                ok = self.data_store.delete_vault_file(fname)
                files = self.data_store.list_vault_files()
            else:
                ok, files = False, []
            self._send_json(200, {"status": "ok", "deleted": ok, "files": files})
            return

        # --- Legacy Habits & Notes DELETE ---
        params = dict(part.split("=", 1) for part in query_string.split("&") if "=" in part)
        if url_path == "/api/habits" and self.data_store:
            hid = params.get("id", "")
            habits = self.data_store.delete_habit(hid)
            self._send_json(200, {"status": "ok", "habits": habits})
            return

        if url_path == "/api/notes" and self.data_store:
            nid = params.get("id", "")
            notes = self.data_store.delete_note(nid)
            self._send_json(200, {"status": "ok", "notes": notes})
            return

        self._send_json(404, {"error": "Not Found"})


def _start_virtual_esp32_http(
    host: str,
    port: int,
    static_dir: Path,
    desktop_dir: Path | None = None,
    data_store: DataStore | None = None,
    provider_mgr: ProviderManager | None = None,
    tts_mgr: MultiTTSManager | None = None,
    hermes_agent: HermesBrainAgent | None = None,
    bus: BrainBus | None = None,
    widgets_store: WidgetsStore | None = None,
    sd_mgr: SDCardManager | None = None,
    widget_runtime: WidgetRuntime | None = None,
    scheduler: AutomationScheduler | None = None,
    auth_mgr: AuthRBACManager | None = None,
    consent_gate: ConsentGate | None = None,
    rate_limiter: SlidingWindowRateLimiter | None = None,
) -> http.server.ThreadingHTTPServer:
    eff_limiter = rate_limiter if rate_limiter is not None else SlidingWindowRateLimiter(
        default_limit=max(1, int(os.getenv("LOBO_HTTP_RATE_LIMIT") or 120)),
        default_window_sec=60.0,
    )
    handler = functools.partial(
        _QuietStaticHandler,
        directory=str(desktop_dir if (desktop_dir and desktop_dir.is_dir()) else static_dir),
        desktop_dir=desktop_dir,
        sim_dir=static_dir,
        data_store=data_store,
        provider_mgr=provider_mgr,
        tts_mgr=tts_mgr,
        hermes_agent=hermes_agent,
        bus=bus,
        widgets_store=widgets_store,
        sd_mgr=sd_mgr,
        widget_runtime=widget_runtime,
        scheduler=scheduler,
        auth_mgr=auth_mgr,
        consent_gate=consent_gate,
        rate_limiter=eff_limiter,
    )
    httpd = http.server.ThreadingHTTPServer((host, port), handler)
    thread = threading.Thread(target=httpd.serve_forever, name="lobo-web-http", daemon=True)
    thread.start()
    logger.info(
        "LOBO Web UI serving http://%s:%d (Desktop: / | Simulator: /sim)",
        host,
        port,
    )
    return httpd


class BrainTurnCoordinator:
    """Serializes voice/text/ESP32 turns with debounce and guaranteed state cleanup."""

    def __init__(
        self,
        *,
        bus: BrainBus,
        stt: object,
        tts: object,
        hermes: object,
        voice_debounce_sec: float = 0.6,
    ) -> None:
        self.bus = bus
        self.stt = stt
        self.tts = tts
        self.hermes = hermes
        self.voice_debounce_sec = voice_debounce_sec
        self.turn_lock = asyncio.Lock()
        self._voice_busy = False
        self._last_voice_trigger_ts = 0.0
        self.last_turn_metrics: dict[str, float] = {}

    def _invalidate_audio(self) -> None:
        invalidate = getattr(self.tts, "invalidate_audio", None)
        if callable(invalidate):
            invalidate()

    async def _speak_and_emit_ready(
        self,
        spoken_text: str,
        *,
        on_first_audio: Any = None,
    ) -> None:
        if not (spoken_text or "").strip():
            return

        first_audio_recorded = False

        async def _emit_audio_ready(audio_id: str, wav_bytes: bytes) -> None:
            nonlocal first_audio_recorded
            if audio_id and wav_bytes:
                if not first_audio_recorded:
                    first_audio_recorded = True
                    if callable(on_first_audio):
                        on_first_audio()
                await self.bus.broadcast_ui(
                    {
                        "type": "audio_ready",
                        "audio_id": audio_id,
                        "url": f"/api/audio/{audio_id}",
                        "sample_rate_hz": 24000,
                        "bytes": len(wav_bytes),
                    }
                )

        downlink = (
            self.bus.send_esp32_audio_downlink
            if self.bus.esp32_connected_count > 0
            else None
        )
        try:
            await self.tts.speak(
                spoken_text,
                send_esp32_downlink=downlink,
                on_wav_ready=_emit_audio_ready,
            )
        except Exception as exc:
            logger.error("TTS synthesis failed: %s", _safe_error_text(exc))

    async def _handle_api_error_turn(self, clean_err: str, spoken_alert: str) -> None:
        safe_err = _safe_error_text(clean_err, fallback="API error occurred.")
        logger.warning("Hermes API error (clean UI / short TTS alert): %s", safe_err)
        await self.bus.broadcast_ui({"type": "error", "error": safe_err})
        if spoken_alert:
            await self.bus.set_state("SPEAKING", spoken_alert[:56])
            await self._speak_and_emit_ready(spoken_alert)
        await self.bus.set_state("IDLE", "API Error")

    async def _run_turn_unlocked(
        self,
        text: str,
        *,
        turn_start_mono: float | None = None,
        speech_end_mono: float | None = None,
    ) -> None:
        now = time.monotonic()
        t_start = turn_start_mono if turn_start_mono is not None else now
        t_speech_end = speech_end_mono if speech_end_mono is not None else now
        first_audio_mono: float | None = None

        def _mark_first_audio() -> None:
            nonlocal first_audio_mono
            first_audio_mono = time.monotonic()

        self._invalidate_audio()
        await self.bus.broadcast_ui({"type": "transcript", "text": text})
        await self.bus.set_state("THINKING", f"Hermes: {text[:48]}")
        try:
            reply = await asyncio.to_thread(self.hermes.run_prompt, text)
        except Exception as exc:
            classified = classify_api_error(exc)
            if classified:
                clean_err, spoken_alert = classified
            else:
                clean_err, spoken_alert = f"API error: {_safe_error_text(exc)}", "API error occurred."
            await self._handle_api_error_turn(clean_err, spoken_alert)
            return

        if reply:
            classified_reply = classify_api_error(reply)
            if classified_reply is not None:
                clean_err, spoken_alert = classified_reply
                await self._handle_api_error_turn(clean_err, spoken_alert)
                return

            logger.info("Hermes reply: %s", redact_secrets(reply))
            # Emit text reply ONLY; frontend waits for `audio_ready` before playing WAV
            await self.bus.broadcast_ui({"type": "reply", "text": reply})
            await self.bus.set_state("SPEAKING", reply[:56])
            await self._speak_and_emit_ready(reply, on_first_audio=_mark_first_audio)

        t_done = time.monotonic()
        total_turn_ms = round((t_done - t_start) * 1000.0, 1)
        speech_end_to_first_audio_ms = (
            round((first_audio_mono - t_speech_end) * 1000.0, 1)
            if first_audio_mono is not None
            else -1.0
        )
        self.last_turn_metrics = {
            "speech_end_to_first_audio_ms": speech_end_to_first_audio_ms,
            "total_turn_ms": total_turn_ms,
        }
        logger.info(
            "Turn timing: speech_end_to_first_audio_ms=%.1f total_turn_ms=%.1f",
            speech_end_to_first_audio_ms,
            total_turn_ms,
        )
        await self.bus.set_state("IDLE", "Ready")

    async def process_user_text(self, text: str) -> None:
        t_start = time.monotonic()
        async with self.turn_lock:
            self._invalidate_audio()
            try:
                await self._run_turn_unlocked(text, turn_start_mono=t_start, speech_end_mono=t_start)
            finally:
                if self.bus.state != "IDLE":
                    await self.bus.set_state("IDLE", "Ready")

    async def handle_voice_trigger(self) -> None:
        now = time.monotonic()
        if (
            self._voice_busy
            or self.turn_lock.locked()
            or (now - self._last_voice_trigger_ts) < self.voice_debounce_sec
        ):
            logger.debug("Ignored duplicate voice trigger (busy=%s)", self._voice_busy)
            return

        self._voice_busy = True
        self._last_voice_trigger_ts = now
        try:
            await self.bus.set_state("LISTENING", "Listening (Silero VAD)...")
            async with self.turn_lock:
                self._invalidate_audio()
                try:
                    transcript = await asyncio.to_thread(self.stt.capture_utterance_from_mic)
                except Exception as exc:
                    safe_exc = _safe_error_text(exc, fallback="Microphone unavailable")
                    logger.error("Microphone capture failed: %s", safe_exc)
                    await self.bus.broadcast_ui({"type": "error", "error": f"Mic error: {safe_exc}"})
                    await self.bus.set_state("IDLE", "Mic unavailable")
                    return
                speech_end_mono = time.monotonic()
                if not transcript:
                    await self.bus.set_state("IDLE", "No speech detected")
                    return
                await self._run_turn_unlocked(
                    transcript,
                    turn_start_mono=now,
                    speech_end_mono=speech_end_mono,
                )
        finally:
            self._voice_busy = False
            if self.bus.state != "IDLE":
                await self.bus.set_state("IDLE", "Ready")

    async def handle_esp32_utterance(self, pcm16_bytes: bytes) -> None:
        if self._voice_busy or self.turn_lock.locked():
            return
        t_start = time.monotonic()
        async with self.turn_lock:
            self._invalidate_audio()
            try:
                await self.bus.set_state("LISTENING", "Processing ESP32 speech...")
                transcript = await asyncio.to_thread(self.stt.transcribe_pcm16, pcm16_bytes)
                speech_end_mono = time.monotonic()
                if not transcript:
                    await self.bus.set_state("IDLE", "No speech detected")
                    return
                await self._run_turn_unlocked(
                    transcript,
                    turn_start_mono=t_start,
                    speech_end_mono=speech_end_mono,
                )
            finally:
                if self.bus.state != "IDLE":
                    await self.bus.set_state("IDLE", "Ready")


def _resolve_outbound_ip(target_ip: str) -> str:
    """Determine local IPv4 address reachable from the discovering ESP32."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect((target_ip, 8444))
        local_ip = sock.getsockname()[0]
        if local_ip and local_ip != "0.0.0.0":
            return local_ip
    except Exception:
        pass
    finally:
        sock.close()
    return "127.0.0.1"


class _DiscoveryUdpProtocol(asyncio.DatagramProtocol):
    """Responds to ESP32-S3 UDP 8444 LOBO_DISCOVER broadcasts with Brain IP + WS port."""

    def __init__(self, esp32_port: int, ui_port: int) -> None:
        self.esp32_port = esp32_port
        self.ui_port = ui_port
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, addr: tuple[str, int]) -> None:
        text = data.decode("utf-8", errors="ignore").strip()
        if "LOBO_DISCOVER" not in text:
            return
        host_ip = _resolve_outbound_ip(addr[0])
        reply = json.dumps(
            {
                "type": "lobo_brain",
                "host": host_ip,
                "port": self.esp32_port,
                "ui_port": self.ui_port,
                "service": "lobo-agentic-brain",
            }
        ).encode("utf-8")
        if self.transport is not None:
            self.transport.sendto(reply, addr)
            logger.info("UDP 8444 discovery reply -> %s:%s (brain=%s:%d)", addr[0], addr[1], host_ip, self.esp32_port)


async def start_udp_discovery_responder(
    host: str = "0.0.0.0",
    udp_port: int = 8444,
    esp32_port: int = 8443,
    ui_port: int = 8765,
) -> tuple[asyncio.DatagramTransport | None, _DiscoveryUdpProtocol | None]:
    loop = asyncio.get_running_loop()
    try:
        transport, proto = await loop.create_datagram_endpoint(
            lambda: _DiscoveryUdpProtocol(esp32_port=esp32_port, ui_port=ui_port),
            local_addr=(host, udp_port),
            allow_broadcast=True,
        )
        bound = transport.get_extra_info("sockname")
        logger.info("UDP discovery responder listening on %s:%s", bound[0], bound[1])
        return transport, proto
    except OSError as exc:
        logger.warning("Could not bind UDP discovery port %d: %s", udp_port, exc)
        return None, None


async def run_brain() -> None:
    config = load_config()
    data_dir = config.project_root / "data"
    data_store = DataStore(data_dir)
    widgets_store = WidgetsStore(data_dir)
    sd_mgr = SDCardManager(vault_dir=data_dir / "sd_vault")
    env_path = config.project_root / ".env"
    provider_mgr = ProviderManager(env_path)
    current_cfg = provider_mgr.read_current_config()

    shared_secret = (
        bytes.fromhex(config.device_shared_secret_hex)
        if config.device_shared_secret_hex
        else None
    )
    auth_mgr = AuthRBACManager(state_path=data_dir / "auth_state.json")
    consent_gate = ConsentGate(
        timeout_ms=config.consent_2fa_timeout_ms,
        shared_secret=shared_secret,
        audit_log_path=data_dir / "audit_log.jsonl",
    )

    logger.info("Loading Whisper STT (%s, device=%s)...", config.whisper_model, config.whisper_device)
    stt = WhisperSTT(model_size=config.whisper_model, device=config.whisper_device)

    logger.info("Loading Kokoro TTS (%s)...", config.kokoro_model_path.name)
    kokoro = KokoroTTS(
        config.kokoro_model_path,
        config.kokoro_voices_path,
        default_voice=current_cfg.get("tts_voice", config.kokoro_voice),
        playback_enabled=config.audio_playback,
    )

    tts_mgr = MultiTTSManager(
        kokoro_tts=kokoro,
        default_engine="kokoro",
        default_language=current_cfg.get("response_language", "en-us"),
        default_voice=current_cfg.get("tts_voice", config.kokoro_voice),
        audio_cache_dir=data_dir / "audio",
        playback_enabled=config.audio_playback,
    )

    bus: BrainBus
    coordinator: BrainTurnCoordinator

    def _on_agent_state(state: str, detail: str) -> None:
        bus.set_state_threadsafe(state, detail)

    hermes = HermesBrainAgent(
        config,
        consent_gate,
        on_state_change=_on_agent_state,
    )

    async def _on_notification_update(notif: dict[str, Any]) -> None:
        logger.info(
            "Retained notification from %s: %s",
            notif.get("app", "System"),
            redact_secrets(str(notif.get("title") or notif.get("body") or ""))[:80],
        )

    bus = BrainBus(
        host=config.ws_host,
        ui_port=config.ws_ui_port,
        esp32_port=config.ws_esp32_port,
        consent_gate=consent_gate,
        auth_mgr=auth_mgr,
        device_secret=shared_secret,
        on_notification_update=_on_notification_update,
    )
    bus.latest_island_config = data_store.get_island_config()
    coordinator = BrainTurnCoordinator(bus=bus, stt=stt, tts=tts_mgr, hermes=hermes)
    bus.on_text_command = coordinator.process_user_text
    bus.on_voice_trigger = coordinator.handle_voice_trigger
    bus.on_esp32_utterance = coordinator.handle_esp32_utterance

    widget_runtime = WidgetRuntime(data_dir, bus=bus)
    scheduler = AutomationScheduler(
        data_dir,
        bus=bus,
        consent_gate=consent_gate,
        hermes=hermes,
        tts=tts_mgr,
        coordinator=coordinator,
    )

    await bus.start()
    udp_transport, _ = await start_udp_discovery_responder(
        host=config.ws_host,
        udp_port=8444,
        esp32_port=bus.bound_esp32_port,
        ui_port=bus.bound_ui_port,
    )
    widget_runtime.start()
    scheduler.start()

    sim_dir = config.project_root / "virtual-esp32"
    desktop_dir = config.project_root / "desktop-ui"
    httpd = _start_virtual_esp32_http(
        config.ws_host,
        config.http_sim_port,
        sim_dir,
        desktop_dir,
        data_store=data_store,
        provider_mgr=provider_mgr,
        tts_mgr=tts_mgr,
        hermes_agent=hermes,
        bus=bus,
        widgets_store=widgets_store,
        sd_mgr=sd_mgr,
        widget_runtime=widget_runtime,
        scheduler=scheduler,
        auth_mgr=auth_mgr,
        consent_gate=consent_gate,
    )

    loop = asyncio.get_running_loop()
    if config.mic_enabled:
        stt.start_continuous_mic_loop(
            on_transcript=lambda txt: asyncio.run_coroutine_threadsafe(
                coordinator.process_user_text(txt), loop
            ),
            on_speech_start=lambda: bus.set_state_threadsafe("LISTENING", "Voice detected..."),
        )

    stop_event = asyncio.Event()

    def _signal_stop(*_: object) -> None:
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _signal_stop)
        except NotImplementedError:
            pass

    logger.info(
        "LOBO Agentic Mode Brain ONLINE | UI WS: ws://%s:%d | ESP32 PB: ws://%s:%d | Web: http://%s:%d",
        config.ws_host,
        bus.bound_ui_port,
        config.ws_host,
        bus.bound_esp32_port,
        config.ws_host,
        config.http_sim_port,
    )

    try:
        await stop_event.wait()
    finally:
        stt.stop_continuous_mic_loop()
        await scheduler.stop()
        await widget_runtime.stop()
        if udp_transport is not None:
            udp_transport.close()
        httpd.shutdown()
        httpd.server_close()
        await bus.stop()


def main() -> int:
    try:
        asyncio.run(run_brain())
    except ConfigError as exc:
        print(f"\n[CONFIG ERROR]\n{exc}\n", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
