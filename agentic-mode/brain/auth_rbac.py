"""Authentication, scrypt password hashing, HMAC-SHA256 sessions, RBAC, rate limiting, and redaction.

Uses Python standard library primitives only so no extra runtime dependencies are required.
"""

from __future__ import annotations

import base64
import collections
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Optional

VALID_ROLES = ("guest", "user", "admin", "owner")
ROLE_RANK: dict[str, int] = {
    "guest": 0,
    "user": 1,
    "admin": 2,
    "owner": 3,
}

# Scrypt parameters (interactive login, fast enough for desktop/tests, memory-hard)
_SCRYPT_N = 1 << 14
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32
_SCRYPT_SALT_BYTES = 16

_DEFAULT_SESSION_TTL_SEC = 12 * 3600
_MIN_PASSWORD_LEN = 8
_MAX_REVOKED_JTIS = 2048

_SECRET_KEY_NAME_RE = re.compile(
    r"(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|"
    r"credential|private[_-]?key|hmac|signature|sig_hex|signaturehex|auth)",
    re.IGNORECASE,
)

_INLINE_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(Bearer\s+)[A-Za-z0-9\-._~+/]+=*", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"\b(sk-(?:or-v1-|proj-|ant-)?)[A-Za-z0-9_\-]{12,}\b"), r"\1[REDACTED]"),
    (re.compile(r"\b(AIza)[A-Za-z0-9_\-]{20,}\b"), r"\1[REDACTED]"),
    (re.compile(r"\b(gh[pousr]_)[A-Za-z0-9_]{20,}\b"), r"\1[REDACTED]"),
    (
        re.compile(
            r"((?:api[_-]?key|token|secret|password|hmac_secret)\s*[:=]\s*['\"]?)([^'\"\s,&}]+)",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
]


def normalize_role(role: str | None) -> str:
    clean = (role or "").strip().lower()
    return clean if clean in ROLE_RANK else "guest"


def role_allows(role: str | None, required_role: str) -> bool:
    """Return True if `role` satisfies `required_role` privilege level."""
    return ROLE_RANK.get(normalize_role(role), -1) >= ROLE_RANK.get(
        normalize_role(required_role), 99
    )


def hash_password(password: str, *, n: int = _SCRYPT_N, r: int = _SCRYPT_R, p: int = _SCRYPT_P) -> str:
    """Hash a password with stdlib hashlib.scrypt into a self-describing string."""
    if not isinstance(password, str) or not password:
        raise ValueError("Password must be a non-empty string")
    salt = secrets.token_bytes(_SCRYPT_SALT_BYTES)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=_SCRYPT_DKLEN,
    )
    return f"scrypt${n}${r}${p}${salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded_hash: str) -> bool:
    """Constant-time verification of a password against a stored scrypt hash."""
    if not isinstance(password, str) or not isinstance(encoded_hash, str):
        return False
    parts = encoded_hash.strip().split("$")
    if len(parts) != 6 or parts[0] != "scrypt":
        return False
    try:
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        salt = bytes.fromhex(parts[4])
        expected = bytes.fromhex(parts[5])
    except ValueError:
        return False
    if n <= 1 or (n & (n - 1)) != 0 or r <= 0 or p <= 0 or not salt or not expected:
        return False
    try:
        actual = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            dklen=len(expected),
        )
    except ValueError:
        return False
    return hmac.compare_digest(actual, expected)


def mask_secret(value: str | None) -> str:
    """Return a masked representation showing only the last 4 characters."""
    clean = (value or "").strip()
    if not clean:
        return ""
    if len(clean) <= 4:
        return "****"
    return f"****{clean[-4:]}"


def redact_secrets(obj: Any) -> Any:
    """Recursively redact sensitive keys and inline credentials from strings/dicts/lists."""
    if isinstance(obj, str):
        text = obj
        for pat, repl in _INLINE_SECRET_PATTERNS:
            text = pat.sub(repl, text)
        return text
    if isinstance(obj, dict):
        redacted: dict[str, Any] = {}
        for k, v in obj.items():
            key_str = str(k)
            if _SECRET_KEY_NAME_RE.search(key_str) and not key_str.lower().endswith(
                ("_configured", "_enabled", "configured", "_count")
            ):
                if isinstance(v, bool):
                    redacted[key_str] = v
                elif isinstance(v, str) and v.startswith("****") and len(v) <= 8:
                    redacted[key_str] = v
                else:
                    redacted[key_str] = "[REDACTED]" if v else ""
            else:
                redacted[key_str] = redact_secrets(v)
        return redacted
    if isinstance(obj, list):
        return [redact_secrets(item) for item in obj]
    if isinstance(obj, tuple):
        return tuple(redact_secrets(item) for item in obj)
    return obj


class SlidingWindowRateLimiter:
    """Thread-safe sliding-window rate limiter returning (allowed, retry_after_sec)."""

    def __init__(self, default_limit: int = 120, default_window_sec: float = 60.0) -> None:
        self.default_limit = max(1, int(default_limit))
        self.default_window_sec = max(0.1, float(default_window_sec))
        self._lock = threading.Lock()
        self._buckets: dict[str, collections.deque[float]] = {}

    def allow(
        self,
        key: str,
        *,
        limit: int | None = None,
        window_sec: float | None = None,
    ) -> tuple[bool, float]:
        eff_limit = max(1, int(limit if limit is not None else self.default_limit))
        eff_window = max(0.1, float(window_sec if window_sec is not None else self.default_window_sec))
        now = time.monotonic()
        cutoff = now - eff_window
        with self._lock:
            dq = self._buckets.get(key)
            if dq is None:
                dq = collections.deque()
                self._buckets[key] = dq
            while dq and dq[0] <= cutoff:
                dq.popleft()
            if len(dq) >= eff_limit:
                retry_after = max(0.1, eff_window - (now - dq[0]))
                return False, round(retry_after, 3)
            dq.append(now)
            # Periodic cleanup when bucket count grows large
            if len(self._buckets) > 4096:
                stale_keys = [k for k, vals in self._buckets.items() if not vals or vals[-1] <= cutoff]
                for sk in stale_keys:
                    self._buckets.pop(sk, None)
            return True, 0.0

    def reset(self, key: str | None = None) -> None:
        with self._lock:
            if key is None:
                self._buckets.clear()
            else:
                self._buckets.pop(key, None)


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + padding).encode("ascii"))


class AuthRBACManager:
    """Manages owner/admin/user/guest credentials (scrypt hashes only) and HMAC-SHA256 sessions."""

    def __init__(
        self,
        *,
        state_path: Path | None = None,
        session_secret: str | bytes | None = None,
        session_ttl_sec: int = _DEFAULT_SESSION_TTL_SEC,
        owner_password_hash: str | None = None,
        admin_password_hash: str | None = None,
        load_env: bool = True,
    ) -> None:
        self.state_path = Path(state_path) if state_path is not None else None
        self.session_ttl_sec = max(60, int(session_ttl_sec))
        self._lock = threading.Lock()
        self._users: dict[str, dict[str, str]] = {}
        self._revoked_jtis: collections.deque[str] = collections.deque(maxlen=_MAX_REVOKED_JTIS)
        self._revoked_set: set[str] = set()

        secret_bytes = self._coerce_secret(session_secret)
        if secret_bytes is None and load_env:
            env_sec = (
                os.getenv("LOBO_SESSION_SECRET")
                or os.getenv("DEVICE_SHARED_SECRET_HEX")
                or ""
            ).strip()
            secret_bytes = self._coerce_secret(env_sec)

        self._load_state_file()

        if secret_bytes is not None:
            self._session_secret = secret_bytes
        elif not getattr(self, "_session_secret", None):
            self._session_secret = secrets.token_bytes(32)

        if load_env:
            env_owner_hash = owner_password_hash if owner_password_hash is not None else os.getenv("LOBO_OWNER_PASSWORD_HASH", "").strip()
            env_admin_hash = admin_password_hash if admin_password_hash is not None else os.getenv("LOBO_ADMIN_PASSWORD_HASH", "").strip()
            owner_user = (os.getenv("LOBO_OWNER_USERNAME") or "owner").strip() or "owner"
            admin_user = (os.getenv("LOBO_ADMIN_USERNAME") or "admin").strip() or "admin"
        else:
            env_owner_hash = (owner_password_hash or "").strip()
            env_admin_hash = (admin_password_hash or "").strip()
            owner_user = "owner"
            admin_user = "admin"

        if env_owner_hash:
            self._users[owner_user] = {"password_hash": env_owner_hash, "role": "owner"}
        if env_admin_hash:
            self._users[admin_user] = {"password_hash": env_admin_hash, "role": "admin"}

    @staticmethod
    def _coerce_secret(raw: str | bytes | None) -> bytes | None:
        if raw is None:
            return None
        if isinstance(raw, bytes):
            return raw if raw else None
        clean = raw.strip()
        if not clean:
            return None
        if len(clean) == 64:
            try:
                return bytes.fromhex(clean)
            except ValueError:
                pass
        return clean.encode("utf-8")

    def _load_state_file(self) -> None:
        self._session_secret: bytes | None = None
        if self.state_path is None or not self.state_path.is_file():
            return
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict):
            return
        raw_sec = data.get("session_secret_hex")
        if isinstance(raw_sec, str) and len(raw_sec) >= 32:
            try:
                self._session_secret = bytes.fromhex(raw_sec)
            except ValueError:
                pass
        raw_users = data.get("users")
        if isinstance(raw_users, dict):
            for uname, rec in raw_users.items():
                if not isinstance(rec, dict):
                    continue
                phash = rec.get("password_hash")
                role = normalize_role(rec.get("role"))
                if isinstance(phash, str) and phash.startswith("scrypt$"):
                    self._users[str(uname)] = {"password_hash": phash, "role": role}

    def _save_state_file(self) -> None:
        if self.state_path is None:
            return
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "session_secret_hex": self._session_secret.hex(),
            "users": {
                uname: {"password_hash": rec["password_hash"], "role": rec["role"]}
                for uname, rec in self._users.items()
            },
        }
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(self.state_path)

    def is_configured(self) -> bool:
        with self._lock:
            return bool(self._users)

    def setup_owner(self, username: str, password: str) -> dict[str, Any]:
        """Configure the initial owner account ONLY when unconfigured."""
        clean_user = (username or "owner").strip()
        if not clean_user:
            raise ValueError("Username is required")
        if len(password or "") < _MIN_PASSWORD_LEN:
            raise ValueError(f"Password must be at least {_MIN_PASSWORD_LEN} characters")
        with self._lock:
            if self._users:
                raise RuntimeError("Authentication is already configured")
            self._users[clean_user] = {
                "password_hash": hash_password(password),
                "role": "owner",
            }
            self._save_state_file()
        return self.create_session(clean_user, "owner")

    def add_or_update_user(self, username: str, password: str, role: str = "user") -> dict[str, str]:
        """Create or update a user storing ONLY its scrypt hash."""
        clean_user = (username or "").strip()
        if not clean_user:
            raise ValueError("Username is required")
        if len(password or "") < _MIN_PASSWORD_LEN:
            raise ValueError(f"Password must be at least {_MIN_PASSWORD_LEN} characters")
        norm_role = normalize_role(role)
        with self._lock:
            self._users[clean_user] = {
                "password_hash": hash_password(password),
                "role": norm_role,
            }
            self._save_state_file()
        return {"user": clean_user, "role": norm_role}

    def authenticate(self, username: str, password: str) -> Optional[dict[str, str]]:
        clean_user = (username or "").strip()
        if not clean_user or not password:
            return None
        with self._lock:
            rec = self._users.get(clean_user)
        if not rec:
            # Spend roughly equivalent work to limit username enumeration timing signal
            verify_password(password, f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${'00' * 16}${'00' * 32}")
            return None
        if not verify_password(password, rec["password_hash"]):
            return None
        return {"user": clean_user, "role": rec["role"]}

    def create_session(self, user: str, role: str, *, ttl_sec: int | None = None) -> dict[str, Any]:
        now = int(time.time())
        exp = now + max(60, int(ttl_sec if ttl_sec is not None else self.session_ttl_sec))
        norm_role = normalize_role(role)
        jti = secrets.token_hex(12)
        claims = {
            "user": str(user),
            "role": norm_role,
            "iat": now,
            "exp": exp,
            "jti": jti,
        }
        payload_b64 = _b64u_encode(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode("utf-8"))
        sig_hex = hmac.new(self._session_secret, payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
        token = f"{payload_b64}.{sig_hex}"
        return {
            "token": token,
            "user": str(user),
            "role": norm_role,
            "expires_at": exp,
        }

    def verify_token(self, token: str | None) -> Optional[dict[str, Any]]:
        if not token or not isinstance(token, str):
            return None
        clean = token.strip()
        if clean.lower().startswith("bearer "):
            clean = clean[7:].strip()
        if "." not in clean:
            return None
        payload_b64, sig_hex = clean.split(".", 1)
        if not payload_b64 or len(sig_hex) != 64:
            return None
        expected_sig = hmac.new(self._session_secret, payload_b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected_sig, sig_hex.lower()):
            return None
        try:
            claims = json.loads(_b64u_decode(payload_b64).decode("utf-8"))
        except Exception:
            return None
        if not isinstance(claims, dict):
            return None
        exp = claims.get("exp")
        if not isinstance(exp, (int, float)) or time.time() >= float(exp):
            return None
        jti = str(claims.get("jti") or "")
        if not jti:
            return None
        with self._lock:
            if jti in self._revoked_set:
                return None
        return {
            "user": str(claims.get("user") or ""),
            "role": normalize_role(str(claims.get("role") or "guest")),
            "iat": int(claims.get("iat") or 0),
            "exp": int(exp),
            "jti": jti,
        }

    def revoke_token(self, token: str | None) -> bool:
        claims = self.verify_token(token)
        if not claims:
            return False
        jti = claims["jti"]
        with self._lock:
            if len(self._revoked_jtis) == self._revoked_jtis.maxlen and self._revoked_jtis:
                oldest = self._revoked_jtis[0]
                self._revoked_set.discard(oldest)
            self._revoked_jtis.append(jti)
            self._revoked_set.add(jti)
        return True

    def status(self, session: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        configured = self.is_configured()
        return {
            "configured": configured,
            "auth_required": configured,
            "authenticated": session is not None,
            "user": session["user"] if session else None,
            "role": session["role"] if session else None,
        }
