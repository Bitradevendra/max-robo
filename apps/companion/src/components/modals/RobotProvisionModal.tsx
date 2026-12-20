import React, { useEffect, useState } from "react";
import { usePetBotStore } from "../../store/usePetBotStore.js";
import { robotConnection } from "../../services/robot-connection.js";
import { webAudioSynth } from "../../services/web-audio-synth.js";
import {
  Wifi,
  Bluetooth,
  CheckCircle2,
  X,
  Eye,
  EyeOff,
  Server,
  Loader2,
} from "lucide-react";

export const RobotProvisionModal: React.FC = () => {
  const {
    isProvisionModalOpen,
    setProvisionModalOpen,
    wifiProvisionConfig,
    provisionRobotWifi,
    connectBle,
    connectToHost,
    connectionState,
    bridgeEsp32WifiConnected,
    bridgeEsp32Ip,
    setBridgeEsp32Status,
  } = usePetBotStore();

  const [ssid, setSsid] = useState(wifiProvisionConfig.ssid);
  const [password, setPassword] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [harnessHost, setHarnessHost] = useState(wifiProvisionConfig.harnessHost);
  const [harnessPort, setHarnessPort] = useState(String(wifiProvisionConfig.harnessPort));
  const [showAdvancedHost, setShowAdvancedHost] = useState(false);
  const [stage, setStage] = useState<"IDLE" | "SENDING" | "DONE">("IDLE");
  const [connectStatus, setConnectStatus] = useState<string | null>(null);
  const [isLinking, setIsLinking] = useState(false);

  useEffect(() => {
    if (isProvisionModalOpen) {
      setSsid(wifiProvisionConfig.ssid);
      setHarnessHost(bridgeEsp32Ip || wifiProvisionConfig.harnessHost);
      setHarnessPort(String(wifiProvisionConfig.harnessPort));
      setStage("IDLE");
      setConnectStatus(
        bridgeEsp32WifiConnected && bridgeEsp32Ip
          ? `Lobo is already connected wirelessly via PC Voice Bridge (${bridgeEsp32Ip}) — no Bluetooth pairing needed!`
          : null
      );
      setIsLinking(false);
      void (async () => {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 1400);
          const resp = await fetch("http://127.0.0.1:8447/health", { signal: ctrl.signal });
          clearTimeout(timer);
          if (!resp.ok) return;
          const health = (await resp.json()) as { esp32WifiConnected?: boolean; esp32Ip?: string };
          const wifiOk = Boolean(health.esp32WifiConnected);
          const ip = String(health.esp32Ip || "").trim() || null;
          setBridgeEsp32Status(wifiOk, ip);
          if (wifiOk && ip) {
            setHarnessHost(ip);
            setConnectStatus(
              `Lobo is already connected wirelessly via PC Voice Bridge (${ip}) — no Bluetooth pairing needed!`
            );
          }
        } catch {
          // ignore if PC Voice Bridge is stopped
        }
      })();
    }
  }, [
    isProvisionModalOpen,
    wifiProvisionConfig.ssid,
    wifiProvisionConfig.harnessHost,
    wifiProvisionConfig.harnessPort,
    bridgeEsp32WifiConnected,
    bridgeEsp32Ip,
    setBridgeEsp32Status,
  ]);

  if (!isProvisionModalOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ssid.trim()) return;

    setStage("SENDING");
    setConnectStatus(null);
    webAudioSynth.play("CHIRP");

    const ok = await provisionRobotWifi(
      ssid.trim(),
      password,
      harnessHost.trim() || "petbot.local",
      parseInt(harnessPort, 10) || 8443
    );

    if (ok) {
      setStage("DONE");
      webAudioSynth.play("SUCCESS");
    } else {
      setStage("IDLE");
      setConnectStatus(
        "Not connected to Lobo. Connect via Scan BLE or Connect Host first."
      );
      webAudioSynth.play("WARNING");
    }
  };

  const handlePairBle = async () => {
    webAudioSynth.play("TICK");
    setIsLinking(true);
    setConnectStatus("Scanning nearby Bluetooth devices...");
    try {
      const ok = await connectBle();
      if (ok || usePetBotStore.getState().connectionState === "AGENTIC_ONLINE") {
        webAudioSynth.play("SUCCESS");
        setConnectStatus("Connected to Lobo over Bluetooth LE.");
      } else {
        webAudioSynth.play("WARNING");
        setConnectStatus(
          robotConnection.getLastConnectionError() ||
            "No nearby Lobo responded. Power on Lobo and enable Bluetooth."
        );
      }
    } finally {
      setIsLinking(false);
    }
  };

  const handleDirectConnect = async () => {
    webAudioSynth.play("TICK");
    const configuredHost = harnessHost.trim() || "petbot.local";
    const port = parseInt(harnessPort, 10) || 8443;
    setIsLinking(true);
    setConnectStatus("Checking PC Voice Bridge & LAN for Lobo...");
    try {
      // 1. Ask local PC Voice Bridge (:8447/health) for auto-discovered ESP32 IPv4 (avoids Windows mDNS failures)
      let discoveredIp = "";
      let bridgeWifiConnected = false;
      let bridgeEspConnected = false;
      let pcLanIp = "";
      let bridgeAlive = false;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 1400);
        const resp = await fetch("http://127.0.0.1:8447/health", { signal: ctrl.signal });
        clearTimeout(timer);
        if (resp.ok) {
          const health = (await resp.json()) as {
            ok?: boolean;
            esp32Ip?: string;
            esp32Connected?: boolean;
            esp32WifiConnected?: boolean;
            pcLanIp?: string;
          };
          bridgeAlive = Boolean(health.ok);
          discoveredIp = String(health.esp32Ip || "").trim();
          bridgeWifiConnected = Boolean(health.esp32WifiConnected);
          bridgeEspConnected = Boolean(health.esp32Connected);
          pcLanIp = String(health.pcLanIp || "").trim();
        }
      } catch {
        // Mobile or PC bridge not running; fall through to direct host connect
      }

      if (bridgeWifiConnected && discoveredIp) {
        // Do NOT open a second browser WebSocket using localStorage's unpaired Ed25519 key;
        // PC Voice Bridge already holds the paired key and authenticated Wi-Fi WS link.
        setHarnessHost(discoveredIp);
        webAudioSynth.play("SUCCESS");
        setConnectStatus(
          `Lobo is connected & authenticated wirelessly via PC Bridge (${discoveredIp}:${port}). Ready for voice tasks!`
        );
        return;
      }

      if (bridgeEspConnected && !bridgeWifiConnected) {
        setConnectStatus(
          "Only Bluetooth relay is active — waiting for Wi-Fi WS authentication. Ensure Lobo & laptop share the same 2.4 GHz Wi-Fi."
        );
        return;
      }

      const candidates = discoveredIp && discoveredIp !== configuredHost
        ? [discoveredIp, configuredHost]
        : [configuredHost];
      for (const cand of candidates) {
        setConnectStatus(`Connecting to ${cand}:${port}...`);
        const ok = await connectToHost(cand, port);
        if (ok) {
          setHarnessHost(cand);
          webAudioSynth.play("SUCCESS");
          setConnectStatus(`Connected to ${cand}:${port}`);
          return;
        }
      }

      webAudioSynth.play("WARNING");
      if (bridgeAlive) {
        const netHint = pcLanIp && pcLanIp !== "127.0.0.1" ? ` (PC IP: ${pcLanIp})` : "";
        setConnectStatus(
          `PC Voice Brain is running${netHint}, but Lobo wasn't found on IPv4 Wi-Fi. Connect laptop & Lobo to the same 2.4 GHz IPv4 Wi-Fi (or check robot power).`
        );
      } else {
        setConnectStatus(
          `No response at ${configuredHost}:${port}. Start PC Voice Bridge with 'pnpm start:desktop' (Windows mDNS for petbot.local often times out), or enter Lobo's IPv4 under Advanced Host.`
        );
      }
    } finally {
      setIsLinking(false);
    }
  };

  const handleClose = () => {
    setStage("IDLE");
    setConnectStatus(null);
    setProvisionModalOpen(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40">
      <div className="relative w-full max-w-md max-h-[90dvh] overflow-y-auto p-6 bg-white border border-zinc-200 rounded-2xl shadow-lg space-y-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-lg bg-zinc-100 text-zinc-900">
              <Wifi className="w-5 h-5" strokeWidth={1.75} />
            </div>
            <div>
              <h2 className="text-base font-semibold text-zinc-950">Wi-Fi &amp; Connection</h2>
              <p className="text-xs text-zinc-500">Connect directly or configure Lobo&apos;s Wi-Fi</p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close"
            className="p-2 rounded-lg text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Direct Bluetooth & LAN Host Connect */}
        <div className="p-3.5 rounded-xl bg-zinc-50 border border-zinc-200 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center space-x-2">
              <Bluetooth className="w-4 h-4 text-zinc-800" strokeWidth={1.75} />
              <div>
                <div className="text-xs font-semibold text-zinc-950">Direct Pair</div>
                <div className="text-[11px] font-mono text-zinc-500">
                  {connectionState === "AGENTIC_ONLINE"
                    ? "CONNECTED"
                    : bridgeEsp32WifiConnected
                      ? `WI-FI BRIDGE CONNECTED${bridgeEsp32Ip ? ` (${bridgeEsp32Ip})` : ""}`
                      : connectionState}
                </div>
              </div>
            </div>
            <div className="flex items-center space-x-1.5">
              <button
                type="button"
                disabled={isLinking || stage === "SENDING"}
                onClick={() => void handleDirectConnect()}
                className="px-3 py-1.5 rounded-lg bg-white hover:bg-zinc-100 border border-zinc-300 text-xs font-medium text-zinc-900 disabled:opacity-50"
              >
                Connect Host
              </button>
              <button
                type="button"
                disabled={isLinking || stage === "SENDING"}
                onClick={() => void handlePairBle()}
                className="px-3 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 text-xs font-medium text-white disabled:opacity-50"
              >
                Scan BLE
              </button>
            </div>
          </div>
          {connectStatus && (
            <div className="text-xs text-zinc-700 font-mono bg-white px-2.5 py-1.5 rounded border border-zinc-200">
              {connectStatus}
            </div>
          )}
        </div>

        {stage === "DONE" ? (
          <div className="flex flex-col items-center justify-center p-6 rounded-xl bg-zinc-50 border border-zinc-200 text-center space-y-3">
            <CheckCircle2 className="w-9 h-9 text-emerald-600" strokeWidth={1.75} />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-zinc-950">Wi-Fi Settings Sent</div>
              <p className="text-xs text-zinc-600">
                Lobo saved <span className="font-mono font-semibold text-zinc-950">{ssid}</span> and
                is connecting to that Wi-Fi network.
              </p>
            </div>
            <button
              type="button"
              onClick={handleClose}
              className="px-6 py-2.5 rounded-xl bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-semibold"
            >
              Done
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-700">
                2.4 GHz Wi-Fi Network Name (SSID)
              </label>
              <input
                type="text"
                value={ssid}
                onChange={(e) => setSsid(e.target.value)}
                required
                placeholder="lobo"
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-sm text-zinc-950 outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-700">Wi-Fi Password</label>
              <div className="relative">
                <input
                  type={showPass ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password (leave blank for open)"
                  className="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-sm text-zinc-950 outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowPass(!showPass)}
                  aria-label={showPass ? "Hide Password" : "Show Password"}
                  className="absolute right-3 top-3 text-zinc-600 hover:text-zinc-950"
                  title={showPass ? "Hide Password" : "Show Password"}
                >
                  {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setShowAdvancedHost(!showAdvancedHost)}
                className="text-[11px] font-medium text-zinc-500 hover:text-zinc-950"
              >
                {showAdvancedHost ? "Hide Advanced Host" : "Advanced Desktop/WS Host"}
              </button>
              {showAdvancedHost && (
                <div className="grid grid-cols-3 gap-3 mt-2">
                  <div className="col-span-2 space-y-1.5">
                    <label className="flex items-center space-x-1 text-xs font-medium text-zinc-700">
                      <Server className="w-3.5 h-3.5 text-zinc-600" />
                      <span>Desktop / PC IP (Optional)</span>
                    </label>
                    <input
                      type="text"
                      value={harnessHost}
                      onChange={(e) => setHarnessHost(e.target.value)}
                      disabled={stage === "SENDING"}
                      placeholder="192.168.1.50 (leave empty for phone-only)"
                      className="w-full px-3 py-2.5 rounded-xl bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-xs font-mono text-zinc-950 outline-none disabled:opacity-60"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-700">Port</label>
                    <input
                      type="number"
                      value={harnessPort}
                      onChange={(e) => setHarnessPort(e.target.value)}
                      disabled={stage === "SENDING"}
                      placeholder="8443"
                      className="w-full px-3 py-2.5 rounded-xl bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-xs font-mono text-zinc-950 outline-none disabled:opacity-60"
                    />
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={stage === "SENDING"}
              className="w-full flex items-center justify-center space-x-2 py-3 rounded-xl bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-semibold transition-colors disabled:opacity-60"
            >
              {stage === "SENDING" ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Pushing Wi-Fi to Lobo...</span>
                </>
              ) : (
                <>
                  <Wifi className="w-4 h-4" />
                  <span>Push New Wi-Fi &amp; Connect</span>
                </>
              )}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export default RobotProvisionModal;
