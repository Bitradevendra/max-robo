import React, { useState, useEffect } from "react";
import {
  Volume2,
  Sun,
  Moon,
  Clock,
  Hand,
  Mic,
  Check,
  Smartphone,
  Laptop,
  Wifi,
  Radio,
} from "lucide-react";
import {
  usePetBotStore,
  type SideDoubleTapAction,
} from "../../store/usePetBotStore.js";
import { webAudioSynth } from "../../services/web-audio-synth.js";
import { getDesktopLoopbackApiBase } from "../../services/robot-connection.js";

interface HardwareAndMobilePanelsProps {
  showToast: (msg: string) => void;
}

type SettingsFilter = "SOUND" | "WAKE" | "TOUCH";

const SIDE_DOUBLE_TAP_OPTIONS: {
  value: SideDoubleTapAction;
  label: string;
}[] = [
  { value: "AI_BRIEFING", label: "Daily Summary" },
  { value: "MEDIA_PLAY_PAUSE", label: "Media Control" },
  { value: "NEXT_WIDGET", label: "Next Screen" },
];

export const HardwareAndMobilePanels: React.FC<HardwareAndMobilePanelsProps> = ({
  showToast,
}) => {
  const {
    hardwareSettings,
    updateHardwareSettings,
    isMobilePartnerActive,
    triggerMobileTakeover,
    yieldMobileToDesktop,
    desktopHarnessConnected,
    desktopHarnessHost,
    isAutoDiscoveringMesh,
    autoDiscoverMesh,
    connectDesktopHarness,
  } = usePetBotStore();

  const [activeFilter, setActiveFilter] = useState<SettingsFilter>("SOUND");
  const [pcHostInput, setPcHostInput] = useState<string>(desktopHarnessHost || "");
  const loopbackBase = getDesktopLoopbackApiBase();
  const isDesktopLoopback = loopbackBase !== null;
  const [pairingExpiresAt, setPairingExpiresAt] = useState<number>(0);
  const [pairingSecondsLeft, setPairingSecondsLeft] = useState<number>(0);
  const [isOpeningPairing, setIsOpeningPairing] = useState<boolean>(false);

  useEffect(() => {
    if (loopbackBase === null) return;
    let cancelled = false;
    void fetch(`${loopbackBase}/api/pairing/status`, {
      signal: AbortSignal.timeout(2000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { pairingAllowed?: boolean; expiresAt?: number } | null) => {
        if (cancelled || !data) return;
        if (data.pairingAllowed && typeof data.expiresAt === "number" && data.expiresAt > Date.now()) {
          setPairingExpiresAt(data.expiresAt);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [loopbackBase]);

  useEffect(() => {
    if (pairingExpiresAt <= Date.now()) {
      setPairingSecondsLeft(0);
      return;
    }
    const updateCountdown = () => {
      const remaining = Math.max(0, Math.ceil((pairingExpiresAt - Date.now()) / 1000));
      setPairingSecondsLeft(remaining);
      if (remaining === 0) {
        setPairingExpiresAt(0);
      }
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 500);
    return () => window.clearInterval(timer);
  }, [pairingExpiresAt]);

  const handleOpenPairingWindow = async () => {
    if (loopbackBase === null || isOpeningPairing) return;
    webAudioSynth.play("CHIRP");
    setIsOpeningPairing(true);
    try {
      const resp = await fetch(`${loopbackBase}/api/pairing/window`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, durationMs: 60000 }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        pairingAllowed?: boolean;
        expiresAt?: number;
        error?: string;
      };
      if (resp.ok && data.ok !== false) {
        const exp =
          typeof data.expiresAt === "number" && data.expiresAt > Date.now()
            ? data.expiresAt
            : Date.now() + 60000;
        setPairingExpiresAt(exp);
        setPairingSecondsLeft(Math.max(1, Math.ceil((exp - Date.now()) / 1000)));
        showToast("Pairing window open for 60s");
      } else {
        showToast(data.error || "Could not open pairing window");
      }
    } catch {
      showToast("Desktop Harness HTTP bridge unreachable");
    } finally {
      setIsOpeningPairing(false);
    }
  };

  const handleToggleMobilePartner = async () => {
    webAudioSynth.play("TICK");
    if (isMobilePartnerActive) {
      await yieldMobileToDesktop();
      await usePetBotStore.getState().setVoiceHostLocked(false);
      showToast("Switched host to Desktop");
    } else {
      await triggerMobileTakeover();
      await usePetBotStore.getState().setVoiceHostLocked(true);
      showToast("Phone set as active host");
    }
  };

  return (
    <div className="p-4 sm:p-5 rounded-2xl bg-white border border-zinc-200 space-y-4">
      {/* Compact Header & Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-zinc-100 border border-zinc-200">
          {(
            [
              { id: "SOUND", label: "Sound & Display" },
              { id: "WAKE", label: "Wake Word" },
              { id: "TOUCH", label: "Touch & Sync" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveFilter(tab.id)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                activeFilter === tab.id
                  ? "bg-white text-zinc-950 shadow-sm"
                  : "text-zinc-600 hover:text-zinc-950"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium flex items-center space-x-1.5 ${
              desktopHarnessConnected
                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                : "bg-zinc-50 border-zinc-200 text-zinc-600"
            }`}
          >
            <Wifi className="w-3 h-3" />
            <span>
              {desktopHarnessConnected
                ? `PC Linked${desktopHarnessHost ? ` (${desktopHarnessHost})` : ""}`
                : isAutoDiscoveringMesh
                  ? "Scanning Wi-Fi..."
                  : "PC Standby"}
            </span>
          </span>

          <button
            type="button"
            onClick={() => void handleToggleMobilePartner()}
            className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              isMobilePartnerActive
                ? "bg-zinc-950 border-zinc-950 text-white"
                : "bg-white border-zinc-300 text-zinc-800 hover:border-zinc-950"
            }`}
          >
            {isMobilePartnerActive ? (
              <>
                <Smartphone className="w-3.5 h-3.5" />
                <span>Host: Phone</span>
              </>
            ) : (
              <>
                <Laptop className="w-3.5 h-3.5" />
                <span>Host: Desktop</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* 1-Click Desktop Pairing Window & Bridge Status */}
      {isDesktopLoopback && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-zinc-50 border border-zinc-200">
          <div className="flex items-center space-x-2">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                desktopHarnessConnected ? "bg-emerald-500" : "bg-zinc-400"
              }`}
            />
            <span className="text-xs font-medium text-zinc-900">
              {desktopHarnessConnected ? "Desktop Bridge: Connected" : "Desktop Bridge: Standby"}
            </span>
            {pairingSecondsLeft > 0 && (
              <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-mono font-semibold">
                Pairing Open: {pairingSecondsLeft}s
              </span>
            )}
          </div>

          <button
            type="button"
            disabled={isOpeningPairing}
            onClick={() => void handleOpenPairingWindow()}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 text-white text-xs font-medium transition-colors"
          >
            <Radio className="w-3.5 h-3.5" />
            <span>
              {isOpeningPairing ? "Opening..." : "Pair New Phone / Robot (60s)"}
            </span>
          </button>
        </div>
      )}

      {/* Filter 1: Sound & Display */}
      {activeFilter === "SOUND" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center space-x-1.5 text-zinc-700 font-medium">
                <Volume2 className="w-3.5 h-3.5" />
                <span>Speaker Volume</span>
              </span>
              <span className="font-mono font-semibold text-zinc-950">
                {hardwareSettings.volumePct}%
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={hardwareSettings.volumePct}
              onChange={(e) => void updateHardwareSettings({ volumePct: Number(e.target.value) })}
              className="w-full accent-zinc-950 cursor-pointer"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center space-x-1.5 text-zinc-700 font-medium">
                <Sun className="w-3.5 h-3.5" />
                <span>Screen Brightness</span>
              </span>
              <span className="font-mono font-semibold text-zinc-950">
                {hardwareSettings.brightnessPct}%
              </span>
            </div>
            <input
              type="range"
              min={10}
              max={100}
              value={hardwareSettings.brightnessPct}
              onChange={(e) => void updateHardwareSettings({ brightnessPct: Number(e.target.value) })}
              className="w-full accent-zinc-950 cursor-pointer"
            />
          </div>

          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-100">
            <button
              type="button"
              onClick={() => {
                const nextDim = !hardwareSettings.nightDimScheduleEnabled;
                webAudioSynth.play("TICK");
                void updateHardwareSettings({
                  nightDimScheduleEnabled: nextDim,
                  brightnessPct: nextDim ? 25 : 100,
                });
                showToast(nextDim ? "Night Dimmer ON (25%)" : "Day Brightness (100%)");
              }}
              className="flex items-center space-x-2 text-xs text-zinc-800"
            >
              <Moon className="w-3.5 h-3.5 text-zinc-600" />
              <span className="font-medium">Night Dimmer:</span>
              <span
                className={`px-2.5 py-0.5 rounded border font-medium ${
                  hardwareSettings.nightDimScheduleEnabled
                    ? "bg-zinc-950 border-zinc-950 text-white"
                    : "bg-white border-zinc-300 text-zinc-600"
                }`}
              >
                {hardwareSettings.nightDimScheduleEnabled ? "On" : "Off"}
              </span>
            </button>

            <div className="flex items-center space-x-1.5 text-xs">
              <Clock className="w-3.5 h-3.5 text-zinc-500" />
              <span className="text-zinc-600">Idle Return:</span>
              {([10, 15, 30] as const).map((sec) => {
                const active = hardwareSettings.silenceReturnSec === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => {
                      webAudioSynth.play("TICK");
                      void updateHardwareSettings({ silenceReturnSec: sec });
                      showToast(`Return set to ${sec}s`);
                    }}
                    className={`px-2.5 py-1 rounded-md border font-medium ${
                      active
                        ? "bg-zinc-950 border-zinc-950 text-white"
                        : "bg-zinc-50 border-zinc-200 text-zinc-700"
                    }`}
                  >
                    {sec}s
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Filter 2: Wake Word */}
      {activeFilter === "WAKE" && (
        <div className="space-y-3 pt-1">
          <div className="flex items-center justify-between">
            <span className="flex items-center space-x-1.5 text-xs font-medium text-zinc-900">
              <Mic className="w-3.5 h-3.5" />
              <span>Built-in Hands-Free Wake Word</span>
            </span>
            <button
              type="button"
              onClick={() => {
                webAudioSynth.play("TICK");
                void updateHardwareSettings({
                  wakeWordEnabled: !hardwareSettings.wakeWordEnabled,
                });
                showToast(
                  hardwareSettings.wakeWordEnabled ? "Wake word off" : "Wake word on"
                );
              }}
              className={`px-3 py-1 rounded-md text-xs font-medium border ${
                hardwareSettings.wakeWordEnabled
                  ? "bg-zinc-950 border-zinc-950 text-white"
                  : "bg-white border-zinc-300 text-zinc-600"
              }`}
            >
              {hardwareSettings.wakeWordEnabled ? "Enabled" : "Off"}
            </button>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-zinc-100">
            <div>
              <div className="text-xs font-medium text-zinc-900">
                Voice Microphone Source
              </div>
              <div className="text-[11px] text-zinc-500">
                Prefer Phone / PC host mic (default) or switch back to Lobo&apos;s onboard I2S mic.
              </div>
            </div>
            <div className="flex items-center p-0.5 rounded-lg bg-zinc-100 border border-zinc-200 text-xs font-medium shrink-0 ml-2">
              <button
                type="button"
                onClick={() => {
                  webAudioSynth.play("TICK");
                  void updateHardwareSettings({ micSource: "HOST" });
                  showToast("Mic source: Host (Phone / PC)");
                }}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  (hardwareSettings.micSource ?? "HOST") !== "ROBOT"
                    ? "bg-white text-zinc-950 shadow-sm"
                    : "text-zinc-600"
                }`}
              >
                Host
              </button>
              <button
                type="button"
                onClick={() => {
                  webAudioSynth.play("TICK");
                  void updateHardwareSettings({ micSource: "ROBOT" });
                  showToast("Mic source: Lobo (ESP32)");
                }}
                className={`px-2.5 py-1 rounded-md transition-colors ${
                  (hardwareSettings.micSource ?? "HOST") === "ROBOT"
                    ? "bg-white text-zinc-950 shadow-sm"
                    : "text-zinc-600"
                }`}
              >
                Lobo
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-zinc-100">
            <div>
              <div className="text-xs font-medium text-zinc-900">
                Phone Mic Fast Wake (AudioRecord + LAN)
              </div>
              <div className="text-[11px] text-zinc-500">
                Single persistent AudioRecord + LAN Whisper/AI that wakes Lobo&apos;s screen silently without popup loops.
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                webAudioSynth.play("TICK");
                const nextVal = !(hardwareSettings.phoneMicWakeEnabled ?? true);
                void updateHardwareSettings({ phoneMicWakeEnabled: nextVal });
                showToast(nextVal ? "Phone fast wake on" : "Phone fast wake off");
              }}
              className={`px-3 py-1 rounded-md text-xs font-medium border shrink-0 ml-2 ${
                (hardwareSettings.phoneMicWakeEnabled ?? true)
                  ? "bg-zinc-950 border-zinc-950 text-white"
                  : "bg-white border-zinc-300 text-zinc-600"
              }`}
            >
              {(hardwareSettings.phoneMicWakeEnabled ?? true) ? "Enabled" : "Off"}
            </button>
          </div>

          <div className="p-2.5 rounded-lg bg-zinc-950 text-white border border-zinc-900 flex items-center justify-between">
            <div>
              <div className="text-xs font-semibold">Fixed Wake Word: &quot;Hey Max&quot;</div>
              <div className="text-[11px] text-zinc-300 mt-0.5">
                Lobo streams hands-free audio continuously and captures commands in a fast 6.0s window.
              </div>
            </div>
            <Check className="w-4 h-4 text-emerald-400 shrink-0 ml-2" />
          </div>
        </div>
      )}

      {/* Filter 3: Dual-Ear Touch & Capabilities */}
      {activeFilter === "TOUCH" && (
        <div className="space-y-3 pt-1">
          <div className="space-y-1.5">
            <div className="flex items-center space-x-1.5 text-xs font-medium text-zinc-900">
              <Hand className="w-3.5 h-3.5" />
              <span>Dual-Ear Quick Action (GPIO 1 &amp; GPIO 2)</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {SIDE_DOUBLE_TAP_OPTIONS.map((opt) => {
                const active = hardwareSettings.sideDoubleTapAction === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      webAudioSynth.play("TICK");
                      void updateHardwareSettings({ sideDoubleTapAction: opt.value });
                      showToast(`Quick action: ${opt.label}`);
                    }}
                    className={`py-2 px-2.5 rounded-lg border text-xs font-medium flex items-center justify-center space-x-1 ${
                      active
                        ? "bg-zinc-950 border-zinc-950 text-white"
                        : "bg-zinc-50 border-zinc-200 text-zinc-800 hover:border-zinc-400"
                    }`}
                  >
                    <span>{opt.label}</span>
                    {active && <Check className="w-3 h-3 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="pt-2 border-t border-zinc-100 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-zinc-900">Same-Wi-Fi PC &amp; Robot Auto-Link</span>
              <button
                type="button"
                disabled={isAutoDiscoveringMesh}
                onClick={async () => {
                  webAudioSynth.play("TICK");
                  const res = await autoDiscoverMesh();
                  showToast(
                    res.desktopConnected || res.robotConnected
                      ? "Wi-Fi mesh linked automatically"
                      : "No LAN devices answered yet; retrying automatically"
                  );
                }}
                className="px-2.5 py-1 rounded-md border border-zinc-300 bg-white hover:border-zinc-950 text-[11px] font-medium text-zinc-800 disabled:opacity-50"
              >
                {isAutoDiscoveringMesh ? "Scanning..." : "Scan Wi-Fi"}
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={pcHostInput}
                onChange={(e) => setPcHostInput(e.target.value)}
                placeholder={desktopHarnessHost || "PC IP override (auto-discovered on Wi-Fi)"}
                className="flex-1 px-2.5 py-1.5 rounded-lg border border-zinc-300 bg-zinc-50 text-xs text-zinc-900 outline-none focus:border-zinc-950"
              />
              <button
                type="button"
                onClick={async () => {
                  const targetHost = pcHostInput.trim() || desktopHarnessHost || "";
                  if (!targetHost) {
                    await autoDiscoverMesh();
                    return;
                  }
                  const ok = await connectDesktopHarness(targetHost, 8788);
                  showToast(ok ? `Connected PC (${targetHost})` : `Could not reach ${targetHost}:8788`);
                }}
                className="px-3 py-1.5 rounded-lg bg-zinc-950 text-white text-xs font-medium hover:bg-zinc-800"
              >
                Link PC
              </button>
            </div>
            <p className="text-[11px] text-zinc-500">
              Automatically discovers &amp; connects to your ESP32 robot and PC Desktop Harness when on the same Wi-Fi network.
            </p>
          </div>
        </div>
      )}
    </div>
  );
};

export default HardwareAndMobilePanels;
