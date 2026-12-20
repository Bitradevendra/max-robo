import { robotConnection } from "./robot-connection.js";
import { I18N_STORAGE_KEY, readStoredLanguage } from "../i18n.js";
import { usePetBotStore } from "../store/usePetBotStore.js";

const BRAIN_BUS_WS_URL = "ws://127.0.0.1:8765";
const BRIDGE_HEALTH_URL = "http://127.0.0.1:8447/health";

function isDesktopLoopback(): boolean {
  if (typeof window === "undefined") return false;
  const host = (window.location.hostname || "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Bridges the PC Voice Brain (`ws://127.0.0.1:8765`) to Max Lobo over this window's
 * active WebBLE link whenever the PC and robot cannot share a 2.4 GHz Wi-Fi network
 * (e.g., laptop connected to a 5 GHz-only campus network).
 */
export function startBrainBusRelay(): () => void {
  if (!isDesktopLoopback() || typeof WebSocket === "undefined") {
    return () => {};
  }

  let stopped = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let lastReportedConnected: boolean | null = null;
  let lastReportedLang: string | null = null;

  const sendLanguageSync = (force = false): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const lang = readStoredLanguage();
    if (!force && lastReportedLang === lang) return;
    lastReportedLang = lang;
    try {
      ws.send(JSON.stringify({ type: "language_sync", language: lang }));
    } catch {
      // ignore send errors on closing socket
    }
  };

  const onLangChanged = (): void => {
    sendLanguageSync(true);
  };
  const onStorageChanged = (e: StorageEvent): void => {
    if (e.key === I18N_STORAGE_KEY) sendLanguageSync(true);
  };
  window.addEventListener("lobo:language-changed", onLangChanged);
  window.addEventListener("storage", onStorageChanged);

  const sendRelayStatus = (force = false): void => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const connected = robotConnection.isBleConnected();
    if (!force && lastReportedConnected === connected) return;
    lastReportedConnected = connected;
    try {
      ws.send(JSON.stringify({ type: "ble_relay_status", connected }));
    } catch {
      // ignore send errors on closing socket
    }
  };

  const unsubState = robotConnection.onConnectionStateChange(() => {
    sendRelayStatus(false);
  });

  const syncBridgeWifiStatus = async (): Promise<void> => {
    if (stopped || typeof fetch === "undefined") return;
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 1400);
      const resp = await fetch(BRIDGE_HEALTH_URL, { signal: ctrl.signal });
      window.clearTimeout(timer);
      if (!resp.ok) return;
      const health = (await resp.json()) as {
        esp32WifiConnected?: boolean;
        esp32Ip?: string;
      };
      if (stopped) return;
      const wifiOk = Boolean(health.esp32WifiConnected);
      const ip = String(health.esp32Ip || "").trim() || null;
      usePetBotStore.getState().setBridgeEsp32Status(wifiOk, ip);
    } catch {
      if (!stopped) {
        usePetBotStore.getState().setBridgeEsp32Status(false, null);
      }
    }
  };

  void syncBridgeWifiStatus();

  const syncTimer = window.setInterval(() => {
    sendRelayStatus(false);
    void syncBridgeWifiStatus();
  }, 3000);

  const unsubUpstream = robotConnection.onBleRelayUpstreamFrame((rawBytes) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(
        JSON.stringify({
          type: "esp32_relay_frame",
          frameBase64: bytesToBase64(rawBytes),
        })
      );
    } catch {
      // ignore send errors on closing socket
    }
  });

  const connect = (): void => {
    if (stopped) return;
    try {
      const sock = new WebSocket(BRAIN_BUS_WS_URL);
      ws = sock;

      sock.onopen = () => {
        if (stopped) {
          sock.close();
          return;
        }
        sendRelayStatus(true);
        sendLanguageSync(true);
      };

      sock.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "esp32_status") {
          const connected = Boolean(msg.connected);
          const ip = typeof msg.esp32Ip === "string" && msg.esp32Ip.trim() ? msg.esp32Ip.trim() : null;
          usePetBotStore.getState().setBridgeEsp32Status(connected, ip);
          void syncBridgeWifiStatus();
          return;
        }
        if (msg.type === "esp32_relay_tx" && typeof msg.frameBase64 === "string") {
          try {
            const bytes = base64ToBytes(msg.frameBase64);
            void robotConnection.sendBleRelayBytes(bytes, Boolean(msg.preferNoResponse));
          } catch {
            // ignore malformed relay payload
          }
        }
      };

      sock.onclose = () => {
        if (ws === sock) {
          ws = null;
          lastReportedConnected = null;
          lastReportedLang = null;
        }
        if (!stopped && reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 2500);
        }
      };

      sock.onerror = () => {
        // onclose handles reconnect
      };
    } catch {
      if (!stopped && reconnectTimer === null) {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, 2500);
      }
    }
  };

  connect();

  return () => {
    stopped = true;
    window.clearInterval(syncTimer);
    window.removeEventListener("lobo:language-changed", onLangChanged);
    window.removeEventListener("storage", onStorageChanged);
    unsubState();
    unsubUpstream();
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ble_relay_status", connected: false }));
        }
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
  };
}
