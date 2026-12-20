"""Native Desktop Application Wrapper for LOBO Desktop Companion using pywebview.

Loads the Unified LOBO Companion + Agentic Desktop UI (`http://127.0.0.1:8788/`),
falling back to `apps/companion/dist/index.html` or bundled PyInstaller/local `index.html`.
Resolves `sys._MEIPASS` cleanly for --onefile .exe builds.
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
from pathlib import Path

try:
    import webview
except ImportError:
    print(
        "[ERROR] pywebview is required to run app_window.py. Install with: pip install pywebview",
        file=sys.stderr,
    )
    sys.exit(1)


def resolve_ui_dir() -> Path:
    """Resolve desktop-ui directory both when unpacked and inside PyInstaller _MEIPASS."""
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundled = Path(meipass) / "desktop-ui"
        if (bundled / "index.html").is_file():
            return bundled
        root_meipass = Path(meipass)
        if (root_meipass / "index.html").is_file():
            return root_meipass
    return Path(__file__).resolve().parent


def resolve_companion_dist_index() -> Path | None:
    """Resolve unified companion dist/index.html when running from the monorepo."""
    try:
        candidate = Path(__file__).resolve().parents[2] / "apps" / "companion" / "dist" / "index.html"
        if candidate.is_file():
            return candidate
    except Exception:
        pass
    return None


def is_server_reachable(url: str, timeout_sec: float = 0.6) -> bool:
    try:
        req = urllib.request.Request(url, method="GET", headers={"Accept": "text/html"})
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status in (200, 301, 302, 304)
    except Exception:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description="LOBO Desktop App Window")
    parser.add_argument("--url", type=str, default="", help="Target URL to load in the webview window")
    parser.add_argument("--width", type=int, default=1120, help="Initial window width")
    parser.add_argument("--height", type=int, default=780, help="Initial window height")
    parser.add_argument("--test-only", action="store_true", help="Verify import and URL resolution without opening window")
    args = parser.parse_args()

    ui_dir = resolve_ui_dir()
    local_index = ui_dir / "index.html"
    companion_dist_index = resolve_companion_dist_index()

    target_url = args.url.strip()
    if not target_url:
        http_url = "http://127.0.0.1:8788/"
        if is_server_reachable(http_url):
            target_url = http_url
        elif companion_dist_index is not None and companion_dist_index.is_file():
            target_url = companion_dist_index.as_uri()
        elif local_index.is_file():
            target_url = local_index.as_uri()
        else:
            print(f"[ERROR] Unified UI not reachable at {http_url} and index.html not found in {ui_dir}", file=sys.stderr)
            return 1

    print(f"[LOBO Desktop] Loading interface from: {target_url}")
    if args.test_only:
        print("[LOBO Desktop] --test-only flag provided; window launch skipped.")
        return 0

    webview.create_window(
        title="LOBO Desktop Companion",
        url=target_url,
        width=args.width,
        height=args.height,
        min_size=(840, 560),
        background_color="#F7F7F7",
        text_select=True,
    )

    webview.start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
