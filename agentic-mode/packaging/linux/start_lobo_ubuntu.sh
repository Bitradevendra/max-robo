#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENTIC_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${AGENTIC_ROOT}"

VENV_DIR="${AGENTIC_ROOT}/.venv"
ENV_FILE="${AGENTIC_ROOT}/.env"
ENV_EXAMPLE="${AGENTIC_ROOT}/.env.example"

echo "============================================================"
echo " LOBO Agentic Mode — Ubuntu AI Brain Launcher"
echo "============================================================"

if [[ ! -d "${VENV_DIR}" ]] || [[ ! -x "${VENV_DIR}/bin/python" ]]; then
    echo "[ERROR] Virtual environment not found at ${VENV_DIR}"
    echo "Create it and install dependencies:"
    echo "  python3.12 -m venv ${VENV_DIR}"
    echo "  ${VENV_DIR}/bin/pip install -r ${AGENTIC_ROOT}/requirements.txt"
    exit 1
fi

# Activate .venv
# shellcheck disable=SC1091
source "${VENV_DIR}/bin/activate"

# Verify .env exists
if [[ ! -f "${ENV_FILE}" ]]; then
    if [[ -f "${ENV_EXAMPLE}" ]]; then
        cp "${ENV_EXAMPLE}" "${ENV_FILE}"
        echo "[SETUP] Copied .env.example -> .env"
    fi
    echo "[ERROR] Please configure your real LLM credentials in ${ENV_FILE} and re-run."
    exit 1
fi

# Extract key config values from .env without leaking secrets
read_env_var() {
    local key="$1"
    local line
    line="$(grep -E "^[[:space:]]*${key}=" "${ENV_FILE}" | tail -n 1 || true)"
    echo "${line#*=}" | tr -d '"\r' | xargs || true
}

WS_UI_PORT="$(read_env_var WS_UI_PORT)"
WS_ESP32_PORT="$(read_env_var WS_ESP32_PORT)"
HTTP_SIM_PORT="$(read_env_var HTTP_SIM_PORT)"
WS_UI_PORT="${WS_UI_PORT:-8765}"
WS_ESP32_PORT="${WS_ESP32_PORT:-8443}"
HTTP_SIM_PORT="${HTTP_SIM_PORT:-8080}"

HMAC_SECRET="$(read_env_var DEVICE_SHARED_SECRET_HEX)"
if [[ -z "${HMAC_SECRET}" ]]; then
    echo "[WARN] DEVICE_SHARED_SECRET_HEX is empty in .env (ESP32 Touch 2FA HMAC signature check disabled)."
    echo "       Generate a 32-byte secret with: openssl rand -hex 32"
elif [[ ! "${HMAC_SECRET}" =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "[ERROR] DEVICE_SHARED_SECRET_HEX must be exactly 64 hex characters (32 bytes)."
    exit 1
else
    echo "[OK] DEVICE_SHARED_SECRET_HEX configured (64-hex / 32-byte HMAC-SHA256 active)."
fi

# Check UFW firewall rules for BrainBus + Simulator ports (8080, 8443, 8765)
if command -v ufw >/dev/null 2>&1; then
    UFW_STATUS="$(ufw status 2>/dev/null || true)"
    if echo "${UFW_STATUS}" | grep -qi "Status: active"; then
        MISSING_PORTS=()
        for port in "${HTTP_SIM_PORT}" "${WS_ESP32_PORT}" "${WS_UI_PORT}"; do
            if ! echo "${UFW_STATUS}" | grep -qE "\b${port}(/tcp)?\b.*ALLOW"; then
                MISSING_PORTS+=("${port}/tcp")
            fi
        done
        if [[ ${#MISSING_PORTS[@]} -gt 0 ]]; then
            echo "[WARN] UFW is active and these ports are not explicitly allowed: ${MISSING_PORTS[*]}"
            echo "       To allow Windows VM (192.168.122.x) and ESP32-S3 LAN connections, run:"
            for p in "${MISSING_PORTS[@]}"; do
                echo "         sudo ufw allow ${p}"
            done
        else
            echo "[OK] UFW allows ports ${HTTP_SIM_PORT}, ${WS_ESP32_PORT}, ${WS_UI_PORT}."
        fi
    else
        echo "[INFO] UFW inactive (ports ${HTTP_SIM_PORT}, ${WS_ESP32_PORT}, ${WS_UI_PORT} open on WS_HOST)."
    fi
else
    echo "[INFO] Required Brain ports: ${HTTP_SIM_PORT}/tcp (Sim), ${WS_ESP32_PORT}/tcp (ESP32 PB), ${WS_UI_PORT}/tcp (Dynamic Island)"
fi

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo "127.0.0.1")"
echo "[INFO] Endpoints:"
echo "       Dynamic Island WS : ws://${HOST_IP}:${WS_UI_PORT} (KVM VM: ws://192.168.122.1:${WS_UI_PORT})"
echo "       ESP32-S3 PB WS    : ws://${HOST_IP}:${WS_ESP32_PORT}"
echo "       Virtual ESP32 UI  : http://127.0.0.1:${HTTP_SIM_PORT}"
echo ""

export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-0}"
exec python "${AGENTIC_ROOT}/brain/main.py"
