import React, { useEffect, useState } from "react";
import {
  BatteryCharging,
  Bell,
  Bluetooth,
  ExternalLink,
  Layers,
  MessageSquare,
  Mic,
  MousePointerClick,
  ShieldAlert,
  X,
} from "lucide-react";
import { mobilePartnerBridge, type MobilePermissionState } from "../../mobile-harness/index.js";
import { usePetBotStore } from "../../store/usePetBotStore.js";

type PermissionActionKey =
  | "MICROPHONE"
  | "BLUETOOTH"
  | "NOTIFICATIONS"
  | "BATTERY_OPTIMIZATION"
  | "OVERLAY"
  | "ACCESSIBILITY"
  | "NOTIFICATION_LISTENER"
  | "APP_INFO";

interface PermissionRequirement {
  key: keyof MobilePermissionState;
  action: PermissionActionKey;
  label: string;
  reason: string;
  isRuntimeDialog: boolean;
  icon: React.FC<{ className?: string }>;
}

const REQUIREMENTS: PermissionRequirement[] = [
  {
    key: "microphone",
    action: "MICROPHONE",
    label: "Microphone",
    reason: "Required for phone PTT & voice capture",
    isRuntimeDialog: true,
    icon: Mic,
  },
  {
    key: "bluetooth",
    action: "BLUETOOTH",
    label: "Nearby Bluetooth",
    reason: "Auto-discover & pair Lobo over BLE",
    isRuntimeDialog: true,
    icon: Bluetooth,
  },
  {
    key: "notifications",
    action: "NOTIFICATIONS",
    label: "Background Service",
    reason: "Keep live wake listener running",
    isRuntimeDialog: true,
    icon: Bell,
  },
  {
    key: "batteryOptimizationExempt",
    action: "BATTERY_OPTIMIZATION",
    label: "Unrestricted Battery",
    reason: "Stop Android from sleeping Wi-Fi UDP",
    isRuntimeDialog: false,
    icon: BatteryCharging,
  },
  {
    key: "overlay",
    action: "OVERLAY",
    label: "Open Apps in Background",
    reason: "Allow launching YouTube/apps when minimized",
    isRuntimeDialog: false,
    icon: Layers,
  },
  {
    key: "accessibilityService",
    action: "ACCESSIBILITY",
    label: "Screen Control",
    reason: "Open apps, tap UI & play requested media",
    isRuntimeDialog: false,
    icon: MousePointerClick,
  },
  {
    key: "notificationListener",
    action: "NOTIFICATION_LISTENER",
    label: "Message Access",
    reason: "Read & reply to incoming chats silently",
    isRuntimeDialog: false,
    icon: MessageSquare,
  },
];

export const PermissionReadinessBanner: React.FC = () => {
  const { permissions, refreshPermissions, requestAppPermission } = usePetBotStore();
  const [loaded, setLoaded] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const isNative = mobilePartnerBridge.isNative();

  useEffect(() => {
    if (!isNative) return;
    let active = true;
    const sync = () => {
      void refreshPermissions().finally(() => {
        if (active) setLoaded(true);
      });
    };
    sync();
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        sync();
      }
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isNative, refreshPermissions]);

  if (!isNative || !loaded || dismissed) {
    return null;
  }

  const missing = REQUIREMENTS.filter((req) => !permissions[req.key]);
  if (missing.length === 0) {
    return null;
  }

  const hasMissingRuntime = missing.some((req) => req.isRuntimeDialog);
  const needsRestrictedSettingsGuide =
    permissions.accessibilityService === false || permissions.notificationListener === false;

  const handleGrant = async (target: PermissionActionKey | "ALL") => {
    setBusyKey(target);
    try {
      await requestAppPermission(target);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="mt-2.5 rounded-xl bg-amber-50/90 border border-amber-200 px-3.5 py-2.5 text-zinc-900 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
          <div>
            <p className="text-xs font-semibold text-zinc-900">
              Enable background &amp; voice permissions ({missing.length} needed)
            </p>
            <p className="text-[11px] text-zinc-600">
              Needed so &ldquo;Hey Lobo&rdquo; stays fast when locked and actions run reliably.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {hasMissingRuntime && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleGrant("ALL")}
              className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] font-medium hover:bg-zinc-800 disabled:opacity-50"
            >
              {busyKey === "ALL" ? "Asking..." : "Allow Core"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label="Dismiss permission banner"
            className="p-1 rounded-md text-zinc-500 hover:text-zinc-800 hover:bg-amber-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
        {missing.map((req) => {
          const Icon = req.icon;
          const isBusy = busyKey === req.action;
          return (
            <div
              key={req.action}
              className="flex items-center justify-between gap-2 rounded-lg bg-white/90 border border-amber-200/80 px-2.5 py-1.5"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Icon className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                <div className="min-w-0">
                  <p className="text-[11px] font-medium text-zinc-900 truncate">{req.label}</p>
                  <p className="text-[10px] text-zinc-500 truncate">{req.reason}</p>
                </div>
              </div>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleGrant(req.action)}
                className="shrink-0 px-2 py-1 rounded-md bg-amber-100 hover:bg-amber-200 text-amber-950 text-[10px] font-semibold disabled:opacity-50"
              >
                {isBusy ? "..." : "Enable"}
              </button>
            </div>
          );
        })}
      </div>

      {needsRestrictedSettingsGuide && (
        <div className="mt-2.5 rounded-lg bg-white/95 border border-amber-300/80 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold text-zinc-900">
                Android Restricted Settings (&ldquo;App was denied access&rdquo;) Guide
              </p>
              <p className="text-[10px] text-zinc-600">
                Android 13+ blocks Screen Control &amp; Message Access on sideloaded APKs until unlocked in App Info:
              </p>
            </div>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleGrant("APP_INFO")}
              className="inline-flex items-center gap-1.5 shrink-0 px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold disabled:opacity-50"
            >
              <ExternalLink className="w-3 h-3" />
              {busyKey === "APP_INFO" ? "Opening..." : "Open App Info (Allow Restricted Settings)"}
            </button>
          </div>
          <ol className="mt-2 space-y-1 text-[11px] text-zinc-700 list-decimal list-inside">
            <li>
              Tap <span className="font-semibold text-zinc-900">Screen Control</span> or{" "}
              <span className="font-semibold text-zinc-900">Message Access</span> once above (if Android shows{" "}
              <span className="font-medium">&ldquo;App was denied access&rdquo;</span>, tap Close).
            </li>
            <li>
              Tap <span className="font-semibold text-zinc-900">Open App Info</span>, tap the{" "}
              <span className="font-semibold text-zinc-900">top-right &#8942; menu &rarr; Allow restricted settings</span>, and unlock with fingerprint/PIN.
            </li>
            <li>
              Return here and tap <span className="font-semibold text-zinc-900">Enable</span> on{" "}
              <span className="font-semibold text-zinc-900">Screen Control</span> (Accessibility &rarr; Downloaded apps &rarr;{" "}
              <span className="font-semibold text-zinc-900">Lobo Companion</span> &rarr; ON).
            </li>
            <li>
              Tap <span className="font-semibold text-zinc-900">Enable</span> on{" "}
              <span className="font-semibold text-zinc-900">Message Access</span> (
              <span className="font-semibold text-zinc-900">Lobo Notification Access</span> &rarr; ON).
            </li>
          </ol>
        </div>
      )}
    </div>
  );
};
