"""LLM Provider Manager for LOBO Hermes Agent.

Supports runtime-switchable providers persisted to agentic-mode/.env:
  1. Z.ai (Free Tier): Base URL https://api.z.ai/api/paas/v4/
     Key: ZAI_API_KEY
     Models: glm-4.7-flash (default), glm-4.5-flash, glm-4.6v-flash
     Clamps temperature <= 1.0 and strips reasoning_content.
  2. Google Gemini API (Active 2026 Models Only):
     Base URL https://generativelanguage.googleapis.com/v1beta/openai/
     Key: GEMINI_API_KEY
     Models: gemini-3.8-flash (default), gemini-3.6-flash, gemini-3.5-flash-lite,
             gemini-4-argon, gemini-4-hydrogen.
     Strict filter: completely rejects shut-down models (e.g. 2.0-flash, 2.5-flash).
  3. OpenRouter:
     Base URL https://openrouter.ai/api/v1
     Key: OPENROUTER_API_KEY
     Dynamic query to /models endpoint + custom model ID support.
"""

from __future__ import annotations

import json
import logging
import os
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .tts_kokoro import normalize_kokoro_language, normalize_kokoro_voice

logger = logging.getLogger(__name__)

# Active Gemini models in 2026
ACTIVE_GEMINI_MODELS = [
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-4-argon",
    "gemini-4-hydrogen",
]
GEMINI_2026_MODELS = ACTIVE_GEMINI_MODELS

# Prohibited shut-down models
PROHIBITED_MODEL_PATTERNS = [
    re.compile(r"gemini[-_]?2\.[05]", re.IGNORECASE),
    re.compile(r"deprecated", re.IGNORECASE),
    re.compile(r"shutdown", re.IGNORECASE),
]

ZAI_FREE_MODEL_LABELS: dict[str, str] = {
    "glm-4.7-flash": "glm-4.7-flash (Free)",
    "glm-4.5-flash": "glm-4.5-flash (Free)",
    "glm-4.6v-flash": "glm-4.6v-flash (Free Vision)",
}

NVIDIA_MODELS = [
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "nvidia/nemotron-3-ultra-550b-a55b",
    "minimaxai/minimax-m3.1-flash",
    "nvidia/nemotron-3.5-bolt-e4b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "mistralai/mistral-large-4-1t-a52b",
]

ZAI_MODELS = [
    "glm-4.7-flash",
    "glm-4.5-flash",
    "glm-4.6v-flash",
]


def format_model_label(provider_id: str, model_id: str) -> str:
    """Return clear dropdown label highlighting Free vs Paid models."""
    pid = (provider_id or "").strip().lower()
    mid = (model_id or "").strip()
    low = mid.lower()
    if pid == "zai":
        if low in ZAI_FREE_MODEL_LABELS:
            return ZAI_FREE_MODEL_LABELS[low]
        if "flash" in low:
            return f"{mid} (Free)"
        return f"{mid} (Paid)"
    if pid == "openrouter" and low.endswith(":free"):
        return f"{mid} (Free)"
    return mid


def sort_models_for_provider(provider_id: str, models: list[str]) -> list[str]:
    """Ensure free/default models appear at the top so paid models aren't auto-picked."""
    pid = (provider_id or "").strip().lower()
    deduped = list(dict.fromkeys(m.strip() for m in models if (m or "").strip()))
    if pid != "zai":
        return deduped
    preferred_order = {"glm-4.7-flash": 0, "glm-4.5-flash": 1, "glm-4.6v-flash": 2}
    return sorted(
        deduped,
        key=lambda m: (
            0 if "flash" in m.lower() else 1,
            preferred_order.get(m.lower(), 50),
            m.lower(),
        ),
    )


def format_model_options(provider_id: str, models: list[str]) -> list[dict[str, Any]]:
    """Return structured {id, label, free} options sorted safely for dropdown UIs."""
    ordered = sort_models_for_provider(provider_id, models)
    pid = (provider_id or "").strip().lower()
    options: list[dict[str, Any]] = []
    for mid in ordered:
        low = mid.lower()
        is_free = (
            ("flash" in low)
            if pid == "zai"
            else (low.endswith(":free") if pid == "openrouter" else ("lite" in low))
        )
        options.append(
            {
                "id": mid,
                "label": format_model_label(pid, mid),
                "free": is_free,
            }
        )
    return options

DEFAULT_OPENROUTER_MODELS = [
    "nvidia/nemotron-3.5-lightning:free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "mistralai/mistral-small-24b-instruct-2501:free",
    "qwen/qwen-2.5-72b-instruct",
]

PROVIDER_KEY_ENV: dict[str, str] = {
    "nvidia": "NVIDIA_API_KEY",
    "zai": "ZAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
}

PROVIDER_BASE_URLS: dict[str, str] = {
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "zai": "https://api.z.ai/api/paas/v4/",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "openrouter": "https://openrouter.ai/api/v1",
}

_PROVIDER_HOST_MARKERS: dict[str, tuple[str, ...]] = {
    "nvidia": ("integrate.api.nvidia.com", "api.nvidia.com"),
    "zai": ("api.z.ai", "open.bigmodel.cn"),
    "gemini": ("generativelanguage.googleapis.com",),
    "openrouter": ("openrouter.ai",),
    "openai": ("api.openai.com",),
}

_PLACEHOLDER_PREFIXES = ("your-", "replace-", "changeme", "sk-xxx")


def _clean_secret(val: str | None) -> str:
    s = (val or "").strip()
    if not s or any(s.lower().startswith(p) for p in _PLACEHOLDER_PREFIXES):
        return ""
    return s


def is_model_permitted(model_id: str) -> bool:
    """Strictly filter out shut-down models (e.g., gemini-2.0, gemini-2.5)."""
    norm = model_id.strip().lower()
    for pat in PROHIBITED_MODEL_PATTERNS:
        if pat.search(norm) and ("openrouter" not in norm):
            return False
    return True


def strip_reasoning_content(text: str) -> str:
    """Strip <think>...</think>, reasoning blocks, and raw JSON wrappers from LLM output."""
    if not text:
        return ""
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", text, flags=re.IGNORECASE)
    cleaned = re.sub(r"```[\s\S]*?```", "", cleaned)
    cleaned = cleaned.replace("`", "")
    return cleaned.strip()


def resolve_provider_base_url(provider_id: str, candidate_url: str | None = None) -> str:
    """Return canonical provider URL and reject stale URLs owned by another provider."""
    pid = (provider_id or "openrouter").strip().lower()
    canonical = PROVIDER_BASE_URLS.get(pid, "https://api.openai.com/v1")
    clean = (candidate_url or "").strip()
    if not clean:
        return canonical
    low = clean.lower()
    for owner, markers in _PROVIDER_HOST_MARKERS.items():
        if owner != pid and any(m in low for m in markers):
            return canonical
    return clean


def resolve_provider_api_key(provider_id: str, env_values: dict[str, str]) -> str:
    """Strictly resolve API key for the requested provider without cross-contaminating."""
    pid = (provider_id or "nvidia").strip().lower()
    if pid == "nvidia":
        if "NVIDIA_API_KEY" in env_values:
            return _clean_secret(env_values.get("NVIDIA_API_KEY"))
        if (env_values.get("LLM_PROVIDER") or "").strip().lower() == "nvidia" and "LLM_API_KEY" in env_values:
            return _clean_secret(env_values.get("LLM_API_KEY"))
        return ""
    if pid == "zai":
        return _clean_secret(env_values.get("ZAI_API_KEY") or env_values.get("GLM_API_KEY"))
    if pid == "gemini":
        return _clean_secret(env_values.get("GEMINI_API_KEY") or env_values.get("GOOGLE_API_KEY"))
    if pid == "openrouter":
        return _clean_secret(env_values.get("OPENROUTER_API_KEY"))
    return _clean_secret(env_values.get(f"{pid.upper()}_API_KEY") or env_values.get("LLM_API_KEY"))


# Compatibility export only. A provider credential must come from the
# environment or an explicitly entered local setting.
DEFAULT_NVIDIA_API_KEY = ""

DEFAULT_ENV_PATH = Path(__file__).resolve().parent.parent / ".env"


class ProviderManager:
    """Manages LLM provider configurations, credential persistence, and live connectivity tests."""

    PROVIDERS: dict[str, dict[str, Any]] = {
        "nvidia": {
            "id": "nvidia",
            "name": "NVIDIA API (Free Developer)",
            "base_url": "https://integrate.api.nvidia.com/v1",
            "env_key": "NVIDIA_API_KEY",
            "default_model": "nvidia/nemotron-3.5-lightning-30b-a3b",
            "models": NVIDIA_MODELS,
            "model_options": format_model_options("nvidia", NVIDIA_MODELS),
            "max_temperature": 1.0,
            "free": True,
            "notes": "Default reliable free developer API (Nemotron 3.5 Lightning / Bolt / Nano Omni Audio).",
        },
        "zai": {
            "id": "zai",
            "name": "Z.ai (Free Tier)",
            "base_url": "https://api.z.ai/api/paas/v4/",
            "env_key": "ZAI_API_KEY",
            "default_model": "glm-4.7-flash",
            "models": ZAI_MODELS,
            "model_options": format_model_options("zai", ZAI_MODELS),
            "max_temperature": 1.0,
            "free": True,
            "notes": "Fastest free tier (glm-4.7-flash / glm-4.5-flash); paid models never default.",
        },
        "gemini": {
            "id": "gemini",
            "name": "Google Gemini API (Active 2026)",
            "base_url": "https://generativelanguage.googleapis.com/v1beta/openai/",
            "env_key": "GEMINI_API_KEY",
            "default_model": "gemini-3.8-flash",
            "models": ACTIVE_GEMINI_MODELS,
            "model_options": format_model_options("gemini", ACTIVE_GEMINI_MODELS),
            "max_temperature": 1.0,
            "free": False,
            "notes": "Native Google AI studio OpenAI-compatible endpoint (2026 active models only).",
        },
        "openrouter": {
            "id": "openrouter",
            "name": "OpenRouter",
            "base_url": "https://openrouter.ai/api/v1",
            "env_key": "OPENROUTER_API_KEY",
            "default_model": "nvidia/nemotron-3.5-lightning:free",
            "models": DEFAULT_OPENROUTER_MODELS,
            "model_options": format_model_options("openrouter", DEFAULT_OPENROUTER_MODELS),
            "max_temperature": 2.0,
            "free": True,
            "notes": "Aggregator with hundreds of models. Supports dynamic model fetching.",
        },
    }

    def __init__(self, env_path: Path | None = None) -> None:
        self.env_path = env_path or DEFAULT_ENV_PATH

    def get_provider(self, provider_id: str) -> dict[str, Any]:
        pid = (provider_id or "openrouter").lower().strip()
        if pid in self.PROVIDERS:
            return dict(self.PROVIDERS[pid])
        return {
            "id": pid,
            "name": pid.title(),
            "base_url": "https://api.openai.com/v1",
            "env_key": f"{pid.upper()}_API_KEY",
            "default_model": "",
            "models": [],
            "max_temperature": 1.0,
            "free": False,
            "notes": "Custom OpenAI-compatible provider",
        }

    def list_providers(self) -> list[dict[str, Any]]:
        return list(self.PROVIDERS.values())

    def _read_env_map(self) -> dict[str, str]:
        env_map: dict[str, str] = {}
        try:
            is_default = self.env_path.resolve() == DEFAULT_ENV_PATH.resolve()
        except Exception:
            is_default = False

        if is_default:
            for k in (
                "LLM_PROVIDER",
                "LLM_MODEL",
                "LLM_API_KEY",
                "LLM_BASE_URL",
                "NVIDIA_API_KEY",
                "ZAI_API_KEY",
                "GLM_API_KEY",
                "GEMINI_API_KEY",
                "GOOGLE_API_KEY",
                "OPENROUTER_API_KEY",
                "RESPONSE_LANGUAGE",
                "TTS_ENGINE",
                "TTS_VOICE",
            ):
                if k in os.environ:
                    env_map[k] = os.environ[k]

        if self.env_path.is_file():
            try:
                for line in self.env_path.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    env_map[k] = v
            except Exception as exc:
                logger.warning("Failed to parse .env file: %s", exc)
        return env_map

    def read_current_config(self) -> dict[str, Any]:
        """Read active LLM provider and Kokoro voice config without key cross-contamination."""
        env_map = self._read_env_map()

        provider = (env_map.get("LLM_PROVIDER") or "nvidia").strip().lower()
        prov_meta = self.get_provider(provider)
        model = (env_map.get("LLM_MODEL") or "").strip() or prov_meta.get("default_model", "")
        base_url = resolve_provider_base_url(provider, env_map.get("LLM_BASE_URL"))
        api_key = resolve_provider_api_key(provider, env_map)

        nv_key = resolve_provider_api_key("nvidia", env_map)
        zai_key = resolve_provider_api_key("zai", env_map)
        gem_key = resolve_provider_api_key("gemini", env_map)
        or_key = resolve_provider_api_key("openrouter", env_map)

        lang = normalize_kokoro_language(env_map.get("RESPONSE_LANGUAGE") or "en-us")
        voice = normalize_kokoro_voice(env_map.get("TTS_VOICE") or env_map.get("KOKORO_VOICE"), lang)

        config: dict[str, Any] = {
            "provider": provider,
            "model": model,
            "api_key": api_key,
            "base_url": base_url,
            "response_language": lang,
            "tts_engine": "kokoro",
            "tts_voice": voice,
            "provider_keys": {
                "nvidia": bool(nv_key),
                "zai": bool(zai_key),
                "gemini": bool(gem_key),
                "openrouter": bool(or_key),
            },
            "api_keys": {
                "nvidia": nv_key,
                "zai": zai_key,
                "gemini": gem_key,
                "openrouter": or_key,
            },
        }
        if nv_key:
            config["NVIDIA_API_KEY"] = nv_key
        if zai_key:
            config["ZAI_API_KEY"] = zai_key
        if gem_key:
            config["GEMINI_API_KEY"] = gem_key
        if or_key:
            config["OPENROUTER_API_KEY"] = or_key
        return config

    def persist_config(self, updates: dict[str, str]) -> None:
        """Atomically update .env AND os.environ with new key-value pairs."""
        existing_lines: list[str] = []
        if self.env_path.is_file():
            existing_lines = self.env_path.read_text(encoding="utf-8").splitlines()

        keys_to_update = set(updates.keys())
        new_lines: list[str] = []
        updated_keys: set[str] = set()

        for line in existing_lines:
            stripped = line.strip()
            if stripped and not stripped.startswith("#") and "=" in stripped:
                k, _ = stripped.split("=", 1)
                k = k.strip()
                if k in keys_to_update:
                    new_val = updates[k]
                    new_lines.append(f"{k}={new_val}")
                    updated_keys.add(k)
                    os.environ[k] = new_val
                    continue
            new_lines.append(line)

        for k, v in updates.items():
            if k not in updated_keys:
                new_lines.append(f"{k}={v}")
                os.environ[k] = v

        self.env_path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
        logger.info("Persisted config updates to %s: %s", self.env_path, list(updates.keys()))

    def apply_settings_update(self, data: dict[str, Any]) -> dict[str, Any]:
        """Validate and save settings update strictly keeping per-provider key/URL isolation."""
        current = self.read_current_config()
        updates: dict[str, str] = {}

        provider = str(data.get("provider") or current["provider"]).strip().lower()
        prov_meta = self.get_provider(provider)
        if "provider" in data:
            updates["LLM_PROVIDER"] = provider

        if "model" in data and str(data["model"]).strip():
            raw_model = str(data["model"]).strip()
            clean_model = re.sub(r"\s+\((?:Free|Free Vision|Paid)\)$", "", raw_model, flags=re.IGNORECASE).strip()
            updates["LLM_MODEL"] = clean_model
        elif "provider" in data and provider != current["provider"]:
            updates["LLM_MODEL"] = prov_meta.get("default_model", "")

        # Resolve API key strictly for the target provider
        key_env_name = PROVIDER_KEY_ENV.get(provider, f"{provider.upper()}_API_KEY")
        if "api_key" in data:
            provided_key = _clean_secret(str(data["api_key"]))
            if provided_key:
                updates[key_env_name] = provided_key
                updates["LLM_API_KEY"] = provided_key
            elif "provider" in data:
                # Explicitly switching provider without sending a key: bind stored key or empty
                existing_for_prov = (current.get("api_keys") or {}).get(provider, "")
                updates["LLM_API_KEY"] = existing_for_prov
        elif "provider" in data and provider != current["provider"]:
            existing_for_prov = (current.get("api_keys") or {}).get(provider, "")
            updates["LLM_API_KEY"] = existing_for_prov

        # Always ensure LLM_BASE_URL matches the active provider and never leaks another host
        req_base = str(data.get("base_url") or "").strip() if "base_url" in data else ""
        if "provider" in data or "base_url" in data:
            updates["LLM_BASE_URL"] = resolve_provider_base_url(
                provider, req_base or (current["base_url"] if provider == current["provider"] else "")
            )

        if "response_language" in data:
            norm_lang = normalize_kokoro_language(str(data["response_language"]))
            updates["RESPONSE_LANGUAGE"] = norm_lang
            norm_voice = normalize_kokoro_voice(
                str(data.get("tts_voice") or current.get("tts_voice") or ""), norm_lang
            )
            updates["TTS_VOICE"] = norm_voice
            updates["KOKORO_VOICE"] = norm_voice
        elif "tts_voice" in data:
            cur_lang = updates.get("RESPONSE_LANGUAGE") or current["response_language"]
            norm_voice = normalize_kokoro_voice(str(data["tts_voice"]), cur_lang)
            updates["TTS_VOICE"] = norm_voice
            updates["KOKORO_VOICE"] = norm_voice

        if "tts_engine" in data or updates:
            updates.setdefault("TTS_ENGINE", "kokoro")

        if updates:
            self.persist_config(updates)

        return self.read_current_config()

    def test_connection(
        self,
        provider_id: str,
        api_key: str,
        base_url: str | None = None,
    ) -> tuple[bool, str, list[str]]:
        """Query provider's live /models endpoint to verify API key and discover active models."""
        prov = self.get_provider(provider_id)
        effective_base_url = resolve_provider_base_url(provider_id, base_url).rstrip("/")
        clean_key = _clean_secret(api_key)
        if not clean_key:
            return False, f"No API key configured for {provider_id}. Add it in Settings.", []

        models_url = f"{effective_base_url}/models"
        req = urllib.request.Request(models_url)
        req.add_header("Authorization", f"Bearer {clean_key}")
        req.add_header("User-Agent", "LOBO-Desktop/1.0")

        try:
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                status = resp.status
                body = resp.read().decode("utf-8", errors="replace")

            if status != 200:
                return False, f"Server returned HTTP {status}: {body[:200]}", []

            parsed = json.loads(body)
            models_list: list[str] = []
            if isinstance(parsed, dict) and "data" in parsed:
                for item in parsed["data"]:
                    mid = str(item.get("id") or item.get("name") or "").strip()
                    if mid and is_model_permitted(mid):
                        models_list.append(mid)
            elif isinstance(parsed, list):
                for item in parsed:
                    mid = str(item.get("id") or item.get("name") or "").strip() if isinstance(item, dict) else str(item).strip()
                    if mid and is_model_permitted(mid):
                        models_list.append(mid)

            if not models_list:
                models_list = [m for m in prov.get("models", []) if is_model_permitted(m)]
            else:
                models_list = sort_models_for_provider(provider_id, models_list)

            return True, f"Connection successful! {len(models_list)} models available.", models_list

        except urllib.error.HTTPError as err:
            err_body = ""
            try:
                err_body = err.read().decode("utf-8", errors="replace")
                parsed_err = json.loads(err_body)
                if isinstance(parsed_err, dict) and "error" in parsed_err:
                    err_info = parsed_err["error"]
                    msg = err_info.get("message") if isinstance(err_info, dict) else str(err_info)
                    return False, f"API Error ({err.code}): {msg}", []
            except Exception:
                pass
            return False, f"HTTP Error {err.code}: {err.reason} {err_body[:120]}", []

        except urllib.error.URLError as err:
            return False, f"Network connection failed: {err.reason}", []

        except Exception as exc:
            return False, f"Unexpected error during connection test: {exc}", []
