"""Configuration loader for Agentic Mode Brain.

Loads .env strictly via python-dotenv and fails fast with a clear, actionable
error if required environment variables are missing.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ENV_PATH = PROJECT_ROOT / ".env"

PLACEHOLDER_PREFIXES = ("your-", "replace-", "changeme", "sk-xxx")


class ConfigError(RuntimeError):
    """Raised when required environment configuration is missing or invalid."""


@dataclass(frozen=True)
class BrainConfig:
    """Validated runtime configuration for the Agentic Mode Brain."""

    project_root: Path
    env_file: Path

    llm_provider: str
    llm_model: str
    llm_api_key: str
    llm_base_url: Optional[str]

    ws_host: str
    ws_ui_port: int
    ws_esp32_port: int
    http_sim_port: int

    whisper_model: str
    whisper_device: str

    kokoro_model_path: Path
    kokoro_voices_path: Path
    kokoro_voice: str
    audio_playback: bool

    mic_enabled: bool
    consent_2fa_timeout_ms: int
    device_shared_secret_hex: str
    hermes_home_dir: Path


_PROVIDER_ENV_KEYS = {
    "nvidia": ("NVIDIA_API_KEY", "LLM_API_KEY"),
    "zai": ("ZAI_API_KEY", "GLM_API_KEY", "LLM_API_KEY"),
    "openrouter": ("OPENROUTER_API_KEY", "LLM_API_KEY"),
    "openai": ("OPENAI_API_KEY", "LLM_API_KEY"),
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY"),
    "anthropic": ("ANTHROPIC_API_KEY", "LLM_API_KEY"),
    "custom": ("LLM_API_KEY", "OPENAI_API_KEY"),
    "ollama": ("LLM_API_KEY",),
}

_PROVIDER_DEFAULT_URLS = {
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "zai": "https://api.z.ai/api/paas/v4/",
    "openrouter": "https://openrouter.ai/api/v1",
    "openai": "https://api.openai.com/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "ollama": "http://127.0.0.1:11434/v1",
}

_PROVIDER_HOST_MARKERS = {
    "nvidia": ("integrate.api.nvidia.com", "api.nvidia.com"),
    "zai": ("api.z.ai", "open.bigmodel.cn"),
    "openrouter": ("openrouter.ai",),
    "gemini": ("generativelanguage.googleapis.com",),
    "openai": ("api.openai.com",),
}


def _resolve_provider_base_url(provider: str, raw_base_url: str | None) -> Optional[str]:
    """Return canonical provider URL and prevent stale cross-provider URLs from leaking."""
    clean = (raw_base_url or "").strip()
    canonical = _PROVIDER_DEFAULT_URLS.get(provider)
    if not clean:
        return canonical
    low = clean.lower()
    for owner, markers in _PROVIDER_HOST_MARKERS.items():
        if owner != provider and any(m in low for m in markers):
            return canonical or clean
    return clean


def _is_placeholder(val: str) -> bool:
    low = val.strip().lower()
    if not low:
        return True
    return any(low.startswith(p) for p in PLACEHOLDER_PREFIXES)


def _parse_bool(val: str | None, default: bool) -> bool:
    if val is None or val.strip() == "":
        return default
    return val.strip().lower() in {"1", "true", "yes", "on"}


def _parse_port(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        port = int(raw.strip())
    except ValueError as exc:
        raise ConfigError(f"Invalid integer for {name}={raw!r}") from exc
    if not (1 <= port <= 65535):
        raise ConfigError(f"Port {name}={port} out of valid range 1..65535")
    return port


def _resolve_path(raw: str, root: Path) -> Path:
    p = Path(raw)
    return p if p.is_absolute() else (root / p)


def load_config(
    env_file: Path | str | None = None,
    *,
    override: bool = False,
) -> BrainConfig:
    """Load configuration from `.env` via python-dotenv and validate required vars.

    Fails fast with ConfigError when required LLM provider/model/API-key settings
    are absent so misconfigured nodes never silently fall back to mocks.
    """
    env_path = Path(env_file) if env_file is not None else DEFAULT_ENV_PATH
    load_dotenv(dotenv_path=env_path, override=override)

    missing: list[str] = []

    llm_provider = (os.getenv("LLM_PROVIDER") or "").strip().lower()
    if not llm_provider:
        missing.append("LLM_PROVIDER (e.g. openrouter, openai, gemini, anthropic, ollama)")

    llm_model = (os.getenv("LLM_MODEL") or "").strip()
    if not llm_model:
        missing.append("LLM_MODEL (e.g. google/gemini-2.5-flash)")

    llm_api_key = ""
    if llm_provider:
        candidate_vars = _PROVIDER_ENV_KEYS.get(llm_provider, ("LLM_API_KEY",))
        for var in candidate_vars:
            val = (os.getenv(var) or "").strip()
            if val and not _is_placeholder(val):
                llm_api_key = val
                break
        if llm_provider != "ollama" and not llm_api_key:
            missing.append(
                f"API key ({' or '.join(candidate_vars)}) for LLM_PROVIDER={llm_provider!r}"
            )
        if llm_provider == "ollama" and not llm_api_key:
            llm_api_key = "ollama"

    if missing:
        example_path = PROJECT_ROOT / ".env.example"
        raise ConfigError(
            "Missing required environment configuration:\n"
            + "\n".join(f"  - {item}" for item in missing)
            + f"\nLoaded env file: {env_path} (exists={env_path.exists()}).\n"
            + f"Copy {example_path} to {DEFAULT_ENV_PATH} and set real credentials."
        )

    llm_base_url = _resolve_provider_base_url(llm_provider, os.getenv("LLM_BASE_URL"))

    ws_host = (os.getenv("WS_HOST") or "0.0.0.0").strip()
    ws_ui_port = _parse_port("WS_UI_PORT", 8765)
    ws_esp32_port = _parse_port("WS_ESP32_PORT", 8443)
    http_sim_port = _parse_port("HTTP_SIM_PORT", 8080)

    whisper_model = (os.getenv("WHISPER_MODEL") or "base.en").strip()
    whisper_device = (os.getenv("WHISPER_DEVICE") or "auto").strip().lower()

    kokoro_model_path = _resolve_path(
        (os.getenv("KOKORO_MODEL_PATH") or "models/kokoro/kokoro-v1.0.onnx").strip(),
        PROJECT_ROOT,
    )
    kokoro_voices_path = _resolve_path(
        (os.getenv("KOKORO_VOICES_PATH") or "models/kokoro/voices-v1.0.bin").strip(),
        PROJECT_ROOT,
    )
    kokoro_voice = (os.getenv("KOKORO_VOICE") or "af_heart").strip()
    audio_playback = _parse_bool(os.getenv("AUDIO_PLAYBACK"), True)
    mic_enabled = _parse_bool(os.getenv("MIC_ENABLED"), False)

    raw_timeout = (os.getenv("CONSENT_2FA_TIMEOUT_MS") or "15000").strip()
    try:
        consent_2fa_timeout_ms = int(raw_timeout)
        if consent_2fa_timeout_ms <= 0:
            raise ValueError
    except ValueError as exc:
        raise ConfigError(
            f"Invalid CONSENT_2FA_TIMEOUT_MS={raw_timeout!r}; must be a positive integer."
        ) from exc

    device_shared_secret_hex = (os.getenv("DEVICE_SHARED_SECRET_HEX") or "").strip().lower()
    if device_shared_secret_hex:
        if len(device_shared_secret_hex) != 64:
            raise ConfigError(
                "DEVICE_SHARED_SECRET_HEX must be exactly 64 hex characters (32 bytes)."
            )
        try:
            bytes.fromhex(device_shared_secret_hex)
        except ValueError as exc:
            raise ConfigError("DEVICE_SHARED_SECRET_HEX contains invalid hex characters.") from exc

    hermes_home_dir = _resolve_path(
        (os.getenv("HERMES_HOME_DIR") or ".hermes_blank").strip(),
        PROJECT_ROOT,
    )

    return BrainConfig(
        project_root=PROJECT_ROOT,
        env_file=env_path,
        llm_provider=llm_provider,
        llm_model=llm_model,
        llm_api_key=llm_api_key,
        llm_base_url=llm_base_url,
        ws_host=ws_host,
        ws_ui_port=ws_ui_port,
        ws_esp32_port=ws_esp32_port,
        http_sim_port=http_sim_port,
        whisper_model=whisper_model,
        whisper_device=whisper_device,
        kokoro_model_path=kokoro_model_path,
        kokoro_voices_path=kokoro_voices_path,
        kokoro_voice=kokoro_voice,
        audio_playback=audio_playback,
        mic_enabled=mic_enabled,
        consent_2fa_timeout_ms=consent_2fa_timeout_ms,
        device_shared_secret_hex=device_shared_secret_hex,
        hermes_home_dir=hermes_home_dir,
    )
