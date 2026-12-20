#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENTIC_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${AGENTIC_ROOT}"

VENV_DIR="${AGENTIC_ROOT}/.venv"
DESKTOP_DIR="${AGENTIC_ROOT}/desktop-ui"
LOG_FILE="/tmp/lobo_brain_desktop.log"
HEALTH_URL="http://127.0.0.1:8080/health"

RESTART=0
FORWARD_ARGS=()
for arg in "$@"; do
    if [[ "${arg}" == "--restart" ]]; then
        RESTART=1
    else
        FORWARD_ARGS+=("${arg}")
    fi
done

echo "============================================================"
echo " LOBO Desktop Companion — Ubuntu Native App Launcher"
echo "============================================================"

if [[ ! -d "${VENV_DIR}" ]] || [[ ! -x "${VENV_DIR}/bin/python" ]]; then
    echo "[ERROR] Virtual environment not found at ${VENV_DIR}"
    exit 1
fi

source "${VENV_DIR}/bin/activate"

# Verify pywebview is installed
if ! python -c "import webview" >/dev/null 2>&1; then
    echo "[SETUP] Installing pywebview..."
    pip install pywebview
fi

check_health() {
    python -c "import urllib.request; urllib.request.urlopen('${HEALTH_URL}', timeout=0.6)" >/dev/null 2>&1
}

BRAIN_MATCH="${AGENTIC_ROOT}/brain/main.py"
BRAIN_PIDS="$(pgrep -f -- "${BRAIN_MATCH}" || true)"
HEALTH_OK=0
if [[ -n "${BRAIN_PIDS}" ]] && check_health; then
    HEALTH_OK=1
    echo "[STATUS] RUNNING (PID ${BRAIN_PIDS//$'\n'/, }) — ${HEALTH_URL} OK"
else
    if [[ -n "${BRAIN_PIDS}" ]]; then
        echo "[STATUS] STALE PROCESS (PID ${BRAIN_PIDS//$'\n'/, }) not responding on ${HEALTH_URL} — restarting now"
        kill ${BRAIN_PIDS} >/dev/null 2>&1 || true
        sleep 1
    else
        echo "[STATUS] NOT RUNNING — starting now"
    fi
fi

if [[ "${RESTART}" -eq 1 ]] && [[ "${HEALTH_OK}" -eq 1 ]]; then
    echo "[STATUS] --restart requested — stopping PID ${BRAIN_PIDS//$'\n'/, } and restarting now"
    kill ${BRAIN_PIDS} >/dev/null 2>&1 || true
    for _ in {1..10}; do
        if ! pgrep -f -- "${BRAIN_MATCH}" >/dev/null 2>&1; then
            break
        fi
        sleep 0.3
    done
    if pgrep -f -- "${BRAIN_MATCH}" >/dev/null 2>&1; then
        kill -9 $(pgrep -f -- "${BRAIN_MATCH}") >/dev/null 2>&1 || true
        sleep 0.3
    fi
    HEALTH_OK=0
fi

if [[ "${HEALTH_OK}" -eq 0 ]]; then
    export PYTHONUNBUFFERED=1
    export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-0}"
    : > "${LOG_FILE}"
    PYTHONUNBUFFERED=1 "${VENV_DIR}/bin/python" -u "${AGENTIC_ROOT}/brain/main.py" >>"${LOG_FILE}" 2>&1 &
    BRAIN_PID=$!
    echo "[OK] Started LOBO AI Brain PID: ${BRAIN_PID} (logs: ${LOG_FILE})"

    READY=0
    for _ in {1..30}; do
        if ! kill -0 "${BRAIN_PID}" >/dev/null 2>&1; then
            echo "[ERROR] LOBO AI Brain exited unexpectedly during startup. Recent logs:"
            tail -n 30 "${LOG_FILE}" || true
            exit 1
        fi
        if check_health; then
            READY=1
            break
        fi
        sleep 0.5
    done

    if [[ "${READY}" -eq 1 ]]; then
        echo "[STATUS] RUNNING (PID ${BRAIN_PID}) — ${HEALTH_URL} OK"
    else
        echo "[WARN] Brain process (PID ${BRAIN_PID}) still initializing; streaming live logs..."
    fi
fi

touch "${LOG_FILE}"
TAIL_PID=""
cleanup() {
    if [[ -n "${TAIL_PID}" ]] && kill -0 "${TAIL_PID}" >/dev/null 2>&1; then
        kill "${TAIL_PID}" >/dev/null 2>&1 || true
        wait "${TAIL_PID}" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

echo "------------------------------------------------------------"
echo " Streaming live backend logs (${LOG_FILE})"
echo "------------------------------------------------------------"
tail -n 20 -f "${LOG_FILE}" &
TAIL_PID=$!

echo "[INFO] Opening LOBO Desktop UI native window..."
"${VENV_DIR}/bin/python" "${DESKTOP_DIR}/app_window.py" "${FORWARD_ARGS[@]}"
