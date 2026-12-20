import React from "react";
import { usePetBotStore } from "../../store/usePetBotStore.js";
import { useI18n } from "../../i18n.js";
import { Battery, BatteryCharging, Hand, RefreshCw, WifiOff } from "lucide-react";

export const LiveRobotPill: React.FC = () => {
  const { t } = useI18n();
  const {
    connectionState,
    bridgeEsp32WifiConnected,
    bridgeEsp32Ip,
    telemetry,
    connect,
    disconnect,
    wakeOrPetRobot,
    setProvisionModalOpen,
    devMode,
  } = usePetBotStore();

  const isDirectOnline = connectionState === "AGENTIC_ONLINE";
  const isBridgeOnline = !isDirectOnline && bridgeEsp32WifiConnected;
  const isOnline = isDirectOnline || isBridgeOnline;
  const isPairing = connectionState === "BLE_FOUND";
  const isPreview = connectionState === "OFFLINE_SIMULATOR";

  const statusText = isDirectOnline
    ? `${t("pill.connected")}${telemetry.pingMs > 0 ? ` · ${telemetry.pingMs}ms` : ""}`
    : isBridgeOnline
      ? "Voice Bridge · Wi-Fi"
      : isPairing
        ? t("pill.pairing")
        : isPreview
          ? t("pill.preview")
          : t("pill.notConnected");

  const dotClass = isOnline
    ? "bg-emerald-500"
    : isPairing
      ? "bg-amber-500 animate-pulse"
      : isPreview
        ? "bg-zinc-600"
        : "bg-zinc-300";

  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* Main Connection Pill */}
      <button
        type="button"
        onClick={() => setProvisionModalOpen(true)}
        className="flex items-center space-x-2 px-3 py-1.5 rounded-full bg-white border border-zinc-200 hover:bg-zinc-50 text-xs font-medium text-zinc-900 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
        title={isBridgeOnline && bridgeEsp32Ip ? `Connected via PC Voice Bridge (${bridgeEsp32Ip})` : "Manage Lobo connection"}
      >
        <span className={`w-2 h-2 rounded-full ${dotClass}`} />
        <span>{statusText}</span>
        {isDirectOnline || isPreview ? (
          <span className="flex items-center space-x-1 pl-2 border-l border-zinc-200 text-[11px] font-mono text-zinc-600">
            {telemetry.isCharging ? (
              <BatteryCharging className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Battery className="w-3.5 h-3.5 text-zinc-500" />
            )}
            <span>{telemetry.batteryPct}%</span>
          </span>
        ) : isBridgeOnline && bridgeEsp32Ip ? (
          <span className="pl-2 border-l border-zinc-200 text-[11px] font-mono text-zinc-500 hidden sm:inline">
            {bridgeEsp32Ip}
          </span>
        ) : (
          <WifiOff className="w-3.5 h-3.5 text-zinc-500" />
        )}
      </button>

      {/* Retry Scan when disconnected, Wake/Pet when online, Exit when preview */}
      {isDirectOnline ? (
        <button
          type="button"
          onClick={() => void wakeOrPetRobot()}
          aria-label={t("pill.wake")}
          className="flex items-center space-x-1.5 px-3 py-1.5 rounded-full bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 focus-visible:ring-offset-1"
          title={t("pill.wakeTitle")}
        >
          <Hand className="w-3.5 h-3.5" strokeWidth={1.75} />
          <span className="hidden sm:inline">{t("pill.wake")}</span>
        </button>
      ) : isPreview ? (
        <button
          type="button"
          onClick={() => disconnect()}
          className="px-2.5 py-1.5 rounded-full bg-zinc-100 hover:bg-zinc-200 border border-zinc-200 text-[11px] font-medium text-zinc-800 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
          title="Exit Preview mode"
        >
          {t("pill.exit")}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void connect(false)}
          aria-label={t("pill.retry")}
          className="p-1.5 rounded-full bg-white hover:bg-zinc-50 border border-zinc-200 text-zinc-700 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
          title={t("pill.retry")}
        >
          <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.75} />
        </button>
      )}

      {/* Optional Preview Toggle only when Dev Mode is enabled */}
      {devMode && connectionState === "SEARCHING" && (
        <button
          type="button"
          onClick={() => void connect(true)}
          className="hidden sm:inline-flex px-2.5 py-1.5 rounded-full bg-zinc-100 hover:bg-zinc-200 border border-zinc-200 text-[11px] font-medium text-zinc-800 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
        >
          {t("pill.preview")}
        </button>
      )}
    </div>
  );
};

export default LiveRobotPill;
