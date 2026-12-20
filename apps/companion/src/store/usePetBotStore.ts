import { create } from "zustand";
import {
  EmotionId,
  RobotMode,
  type Touch2FaChallenge,
  type SdVaultEntry,
} from "@petbot/protocol";
import type { WidgetPackage, EmotionType } from "@petbot/widget-schema";
import {
  robotConnection,
  encodePcm16ToWavBytes,
  getDesktopLoopbackApiBase,
  type ConnectionState,
  type RobotTelemetry,
} from "../services/robot-connection.js";
import { aiStudioCompiler } from "../services/ai-studio-compiler.js";
import { automationStudio } from "../services/automation-studio.js";
import { BUILTIN_WIDGETS } from "./builtin-widgets.js";
import {
  CLOCK_FACE_PRESETS,
  STUDIO_WIDGET_PAGE_MAP,
  type ClockStyleId,
  type FocusStyleId,
  type FocusThemeId,
  type FocusMotionId,
  type QuoteAnimId,
  type QuotePaletteId,
  type QuoteFontId,
  type TelemetryStyleId,
  type AetherThemeId,
  type MApexPaletteId,
  type WidgetStudioPrefs,
  type PcTelemetryLive,
  type QuoteEntry,
} from "../components/simulator/widget-studio-renderer.js";
import { sdVaultClient, type VaultFileItem } from "../services/sd-vault-client.js";
import {
  mobileHarnessOrchestrator,
  mobilePartnerBridge,
  runArtemisMobileAgent,
  shouldUseArtemisMobileEngine,
  type MobilePermissionState,
  type MobileTelemetry,
} from "../mobile-harness/index.js";
import { webAudioSynth } from "../services/web-audio-synth.js";
import { getLocaleForLanguage, readStoredLanguage } from "../i18n.js";
import {
  classifyTask,
  type TaskClassifierContext,
  type TaskPlan,
} from "../agent/task-router.js";
import {
  appendConversationTurn,
  extractContextEntities,
  formatContextSummary,
  resolveCoreferences,
  type ConversationTurn,
} from "../agent/conversation-context.js";
import {
  executeT0DirectIntent,
  executeT1FastPath,
} from "../agent/fast-paths.js";
import { hydrateSecureCredentials } from "../services/secure-storage.js";
import {
  getSavedNvidiaApiKey,
  saveNvidiaApiKey,
  resetNvidiaApiKey,
  getSavedGeminiApiKey,
  saveGeminiApiKey,
  processVoiceWavWithGemini,
  processTextWithGemini,
  runGeminiFollowUpStep,
  transcribeWithPcLanStt,
  synthesizeReplyToPcm16,
  sanitizeForSpeech,
  splitTasksAndSpeechResponse,
  inferDeterministicVoiceAction,
  matchMobileWakeAndExtract,
  type GeminiVoiceAction,
  type GeminiTargetedTask,
  type GeminiVoiceTurnResponse,
  type GeminiContextSnapshot,
} from "../services/gemini-voice-client.js";

export type NavTab = "HUB" | "STUDIO" | "VAULT" | "PRO";
export type SideDoubleTapAction = "AI_BRIEFING" | "MEDIA_PLAY_PAUSE" | "NEXT_WIDGET";

/** 5-minute RPC timeout for long multi-step Hermes desktop agent tasks. */
export const DESKTOP_AGENT_RPC_TIMEOUT_MS = 300000;

export interface HermesLiveStatus {
  bridgeOnline: boolean;
  active: boolean;
  runId?: string | null;
  prompt?: string | null;
  currentTool?: string | null;
  recentSteps: Array<Record<string, unknown> | string>;
  lastResult?: string | null;
  updatedAt: number;
}

export interface HardwareSettings {
  volumePct: number;
  brightnessPct: number;
  nightDimScheduleEnabled: boolean;
  vadSensitivity: number;
  silenceReturnSec: 10 | 15 | 30;
  wakeWordEnabled: boolean;
  wakeWordPhrase: "Hey Max";
  phoneMicWakeEnabled?: boolean;
  micSource?: "HOST" | "ROBOT";
  sideDoubleTapAction: SideDoubleTapAction;
  diagnosticsOverlayEnabled: boolean;
}

export interface AndroidMirrorSettings {
  mirrorCalls: boolean;
  mirrorWhatsApp: boolean;
  mirrorCalendar: boolean;
  mirrorSlack: boolean;
}

export interface WifiProvisionConfig {
  ssid: string;
  harnessHost: string;
  harnessPort: number;
}

export interface ChatMessage {
  id: string;
  sender: "user" | "assistant";
  text: string;
  timestamp: number;
}

export interface StudioState {
  draftWidget: WidgetPackage;
  chatHistory: ChatMessage[];
  undoStack: WidgetPackage[];
  redoStack: WidgetPackage[];
  simulatorSlots: Record<string, string | number | boolean>;
  isGenerating: boolean;
}

export interface SubscriptionState {
  tier: "FREE" | "PRO";
  voicePersona: string;
  voiceAiEnabled: boolean;
  jwtToken: string | null;
}

export interface HabitItem {
  id: string;
  name: string;
  completed: boolean;
  streak: number;
}

export interface HarnessLogItem {
  id: string;
  timestamp: number;
  title: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  status: "APPROVED" | "DENIED" | "EXECUTED" | "PENDING";
  details?: string;
}

export interface PetBotStore {
  // Navigation
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
  studioTab: "WIDGETS" | "AUTOMATIONS";
  setStudioTab: (tab: "WIDGETS" | "AUTOMATIONS") => void;

  // Connection & Telemetry
  connectionState: ConnectionState;
  robotFirmwareVersion: string | null;
  desktopHarnessConnected: boolean;
  desktopHarnessHost: string | null;
  desktopHarnessPort: number;
  bridgeEsp32WifiConnected: boolean;
  bridgeEsp32Ip: string | null;
  setBridgeEsp32Status: (connected: boolean, ip?: string | null) => void;
  isAutoDiscoveringMesh: boolean;
  telemetry: RobotTelemetry;
  connect: (preferSimulator?: boolean) => Promise<void>;
  autoDiscoverMesh: () => Promise<{ robotConnected: boolean; desktopConnected: boolean }>;
  connectBle: () => Promise<boolean>;
  connectToHost: (host: string, port?: number) => Promise<boolean>;
  connectDesktopHarness: (host: string, port?: number) => Promise<boolean>;
  disconnectDesktopHarness: () => void;
  disconnect: () => void;
  wakeOrPetRobot: () => Promise<boolean>;
  setMode: (mode: RobotMode) => Promise<boolean>;

  // Installed Widgets & Screen Carousel
  installedWidgets: WidgetPackage[];
  activeWidgetId: string;
  previewEmotion: EmotionType;
  setPreviewEmotion: (emotion: EmotionType) => Promise<void>;
  setActiveWidget: (widgetId: string) => Promise<void>;
  deployWidget: (widget: WidgetPackage) => Promise<boolean>;
  removeWidget: (widgetId: string) => void;
  reorderWidgets: (fromIndex: number, toIndex: number) => void;

  // Integrated Studio Preferences & Real-Time Telemetry State
  widgetPrefs: WidgetStudioPrefs;
  pcTelemetry: PcTelemetryLive;
  updateWidgetPrefs: (
    patch: Partial<WidgetStudioPrefs>,
    opts?: { navigatePage?: string }
  ) => Promise<void>;
  setClockStyle: (style: ClockStyleId, navigate?: boolean) => Promise<void>;
  cycleClockFace: (category?: "digital" | "analog") => void;
  controlFocusTimer: (
    action: "start" | "pause" | "resume" | "reset" | "break" | "long_break" | "skip",
    minutes?: number
  ) => Promise<void>;
  logHydrationCup: (ml?: number) => void;
  undoHydration: () => void;
  deleteHydrationEntry: (entryId: string) => void;
  resetHydration: () => void;
  triggerHydrationReminder: () => void;
  setHydrationConfig: (patch: {
    targetMl?: number;
    cupMl?: number;
    reminderMin?: 0 | 30 | 45 | 60;
  }) => void;
  nextQuote: () => void;
  prevQuote: () => void;
  selectQuote: (index: number) => void;
  addQuote: (q: Omit<QuoteEntry, "id">) => void;
  updateQuote: (q: QuoteEntry) => void;
  deleteQuote: (id: string) => void;
  ingestPcTelemetry: (raw: Record<string, unknown>) => void;
  pushStudioStateToRobot: () => Promise<void>;

  // Quick Notes & Daily Habits
  quickNotes: string;
  setQuickNotes: (notes: string) => void;
  habits: HabitItem[];
  toggleHabit: (id: string) => void;
  addHabit: (name: string) => void;
  removeHabit: (id: string) => void;
  syncNotesAndHabits: () => Promise<void>;

  // Magic Studio
  studioState: StudioState;
  sendStudioPrompt: (promptText: string) => Promise<void>;
  setDraftWidget: (widget: WidgetPackage) => void;
  undoDraft: () => void;
  redoDraft: () => void;
  updateSimulatorSlot: (key: string, value: string | number | boolean) => void;

  // SD Pocket Vault
  vaultFiles: VaultFileItem[];
  isRefreshingVault: boolean;
  refreshVault: () => Promise<boolean>;
  uploadFileToVault: (file: File) => Promise<boolean>;
  deleteVaultFile: (fileId: string) => Promise<boolean>;

  // Cloud Voice & Security
  subscription: SubscriptionState;
  wakeMode: "PUSH_TO_TALK" | "VOICE_ACTIVITY";
  setWakeMode: (mode: "PUSH_TO_TALK" | "VOICE_ACTIVITY") => void;
  voiceHostLocked: boolean;
  setVoiceHostLocked: (locked: boolean) => Promise<boolean>;
  setVoicePersona: (persona: string) => void;
  setVoiceAiEnabled: (enabled: boolean) => void;
  setGatewayJwtToken: (token: string | null) => void;
  upgradeSubscription: (tier: "FREE" | "PRO") => Promise<void>;

  // Desktop Harness Security & Physical 2FA Feed & Live Hermes Control
  harnessLogs: HarnessLogItem[];
  addHarnessLog: (log: HarnessLogItem) => void;
  active2FaChallenge: Touch2FaChallenge | null;
  respondTo2Fa: (approved: boolean) => Promise<void>;
  hermesStatus: HermesLiveStatus;
  isHermesCancelling: boolean;
  fetchHermesHealth: () => Promise<boolean>;
  fetchHermesStatus: () => Promise<HermesLiveStatus>;
  cancelHermesTask: () => Promise<boolean>;

  // Native Mobile Partner Harness
  isMobilePartnerActive: boolean;
  mobileTelemetry: MobileTelemetry | null;
  triggerMobileTakeover: () => Promise<void>;
  yieldMobileToDesktop: () => Promise<void>;
  syncMobilePocketVault: () => Promise<number>;
  refreshMobileTelemetry: () => Promise<void>;

  // Hardware Ergonomics, Wi-Fi Setup, Android Mirroring & Developer Mode
  devMode: boolean;
  setDevMode: (enabled: boolean) => void;
  isProvisionModalOpen: boolean;
  setProvisionModalOpen: (open: boolean) => void;
  wifiProvisionConfig: WifiProvisionConfig;
  provisionRobotWifi: (
    ssid: string,
    password: string,
    harnessHost: string,
    harnessPort: number
  ) => Promise<boolean>;
  hardwareSettings: HardwareSettings;
  updateHardwareSettings: (patch: Partial<HardwareSettings>) => Promise<void>;
  toggleDiagnosticsOverlay: (enabled: boolean) => Promise<void>;
  remapPinOverride: (name: string, gpio: number) => Promise<void>;
  androidMirrorSettings: AndroidMirrorSettings;
  setAndroidMirrorSetting: (key: keyof AndroidMirrorSettings, value: boolean) => void;
  nvidiaApiKey: string;
  setNvidiaApiKey: (key: string) => void;
  resetNvidiaApiKey: () => void;
  geminiApiKey: string;
  setGeminiApiKey: (key: string) => void;
  lastVoiceStatus: string | null;
  lastVoiceTranscript: string | null;
  permissions: MobilePermissionState;
  refreshPermissions: () => Promise<MobilePermissionState>;
  requestAppPermission: (
    permission:
      | "ALL"
      | "MICROPHONE"
      | "BLUETOOTH"
      | "NOTIFICATIONS"
      | "BATTERY_OPTIMIZATION"
      | "OVERLAY"
      | "DND"
      | "NOTIFICATION_LISTENER"
      | "ACCESSIBILITY"
      | "APP_INFO"
  ) => Promise<boolean>;
  openAppInfoSettings: () => Promise<boolean>;
  interruptRobotPlayback: (enterListening?: boolean) => Promise<boolean>;
  executeVoiceCommand: (utterance: string) => Promise<{ spokenText: string; actions: string[] }>;
  conversationTurns: ConversationTurn[];
  clearConversationContext: () => void;
  hydrateCredentials: () => Promise<void>;
}

function computeSyncedWidgetSlots(
  habits: HabitItem[],
  quickNotes: string
): Record<string, string | number | boolean> {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const dateStr = now
    .toLocaleDateString("en-US", { weekday: "short", month: "short", day: "2-digit" })
    .toUpperCase();
  const formatHabitRow = (h?: HabitItem) =>
    h ? `${h.completed ? "[x]" : "[ ]"} ${h.name}` : "";
  const noteLines = quickNotes
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  return {
    timeStr,
    dateStr,
    clockLabel: "LOCAL TIME",
    moodScore: 98,
    habitsCompleted: habits.filter((h) => h.completed).length,
    habitsTotal: habits.length,
    habit1: formatHabitRow(habits[0]),
    habit2: formatHabitRow(habits[1]),
    habit3: formatHabitRow(habits[2]),
    note1: noteLines[0] ?? "• No notes yet",
    note2: noteLines[1] ?? "",
    note3: noteLines[2] ?? "",
    notesStr: quickNotes,
    minutesRemaining: 25,
    cupsDrank: 4,
  };
}

export class MobileLoopDetector {
  private readonly stats = new Map<string, { fails: number; count: number }>();

  public record(
    actionType: string,
    params: Record<string, unknown>,
    ok: boolean,
    detail = ""
  ): "OK" | "NUDGE" | "STOP" {
    let key = actionType;
    try {
      const sorted = Object.keys(params || {})
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = params[k];
          return acc;
        }, {});
      key = `${actionType}:${JSON.stringify(sorted)}`;
    } catch {
      key = `${actionType}:${String(detail)}`;
    }
    const cur = this.stats.get(key) ?? { fails: 0, count: 0 };
    cur.count += 1;
    if (!ok) {
      cur.fails += 1;
    } else {
      cur.fails = 0;
    }
    this.stats.set(key, cur);

    if (!ok && (cur.fails >= 2 || cur.count >= 3)) {
      return "STOP";
    }
    if (cur.count >= 3 || (!ok && cur.fails === 1)) {
      return "NUDGE";
    }
    return "OK";
  }
}

function loadStoredJson<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(key);
      if (raw) return { ...fallback, ...(JSON.parse(raw) as Partial<T>) };
    }
  } catch {}
  return fallback;
}

function loadStoredValue<T>(key: string, fallback: T): T {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    }
  } catch {}
  return fallback;
}

function saveStoredJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {}
}

function normalizeHermesStatusPayload(
  raw: Record<string, unknown>,
  fallbackOnline = true
): HermesLiveStatus {
  const active = Boolean(raw["active"]);
  const currentToolRaw = raw["current_tool"] ?? raw["currentTool"];
  const runIdRaw = raw["run_id"] ?? raw["runId"];
  const promptRaw = raw["prompt"];
  const lastResultRaw = raw["last_result"] ?? raw["lastResult"];
  const stepsRaw = raw["recent_steps"] ?? raw["recentSteps"];
  const bridgeOnline =
    raw["bridgeOnline"] !== undefined
      ? Boolean(raw["bridgeOnline"])
      : raw["hermesOnline"] !== undefined
        ? Boolean(raw["hermesOnline"])
        : raw["ok"] !== undefined
          ? Boolean(raw["ok"])
          : fallbackOnline;
  return {
    bridgeOnline,
    active,
    runId: typeof runIdRaw === "string" && runIdRaw.trim() ? runIdRaw : null,
    prompt: typeof promptRaw === "string" && promptRaw.trim() ? promptRaw : null,
    currentTool:
      typeof currentToolRaw === "string" && currentToolRaw.trim() ? currentToolRaw : null,
    recentSteps: Array.isArray(stepsRaw) ? stepsRaw : [],
    lastResult:
      typeof lastResultRaw === "string" && lastResultRaw.trim() ? lastResultRaw : null,
    updatedAt: Date.now(),
  };
}

export const usePetBotStore = create<PetBotStore>((set, get) => {
  // Bind connection manager events once
  robotConnection.onConnectionStateChange((state) => {
    set({
      connectionState: state,
      robotFirmwareVersion: robotConnection.getRobotFirmwareVersion(),
    });
    if (state === "AGENTIC_ONLINE") {
      const hwNow = get().hardwareSettings;
      const wantWake =
        get().wakeMode === "VOICE_ACTIVITY" && hwNow.wakeWordEnabled;
      const micSource = hwNow.micSource ?? "HOST";
      const useRobotMic = micSource === "ROBOT" && wantWake;
      robotConnection.setHostMicOnly(!useRobotMic);
      void mobilePartnerBridge.setBackgroundKeepAlive(true);
      void get().refreshPermissions();
      if (useRobotMic) {
        void robotConnection.setMobileUdpSensitivity(hwNow.vadSensitivity);
        void robotConnection.startMobileUdpVoiceListener(() => {
          set({ lastVoiceStatus: "Barge-in detected -> Listening..." });
        }, get().voiceHostLocked);
      } else {
        void robotConnection.stopMobileUdpVoiceListener();
      }
      if (!robotConnection.isSimulatorActive()) {
        void (async () => {
          const hw = get().hardwareSettings;
          const activeWake = get().wakeMode === "VOICE_ACTIVITY" && hw.wakeWordEnabled;
          const activeRobotMic = (hw.micSource ?? "HOST") === "ROBOT" && activeWake;
          await robotConnection.sendHarnessRpcRequest({
            callId: `init_hw_${Date.now()}`,
            method: "robot.setHardwareSettings",
            params: {
              volumePct: hw.volumePct,
              brightnessPct: hw.brightnessPct,
              vadSensitivity: hw.vadSensitivity,
              wakeWordEnabled: activeWake,
              wakeWordPhrase: hw.wakeWordPhrase,
              remoteWakeMode: activeRobotMic,
              micSource: hw.micSource ?? "HOST",
              silenceReturnSec: hw.silenceReturnSec,
              sideDoubleTapAction: hw.sideDoubleTapAction,
              silent: true,
            },
          });
          const stateRes = await robotConnection.sendHarnessRpcAndWait("state.get", {}, 4000);
          const ver = robotConnection.getRobotFirmwareVersion();
          if (ver) {
            set({ robotFirmwareVersion: ver });
          }
          if (stateRes.success && stateRes.result) {
            const r = stateRes.result as {
              habits?: Array<{ title: string; streakDays: number; completedToday: boolean }>;
              notes?: Array<{ title: string; body: string }>;
            };
            if (Array.isArray(r.habits) && r.habits.length > 0) {
              const syncedHabits: HabitItem[] = r.habits.map((h, i) => ({
                id: `h-rob-${i}-${h.title.slice(0, 8)}`,
                name: h.title,
                completed: Boolean(h.completedToday),
                streak: Number(h.streakDays) || 0,
              }));
              saveStoredJson("lobo_habits_v1", syncedHabits);
              set({ habits: syncedHabits });
            }
            if (Array.isArray(r.notes) && r.notes.length > 0) {
              const textNotes = r.notes.map((n) => `• ${n.body || n.title}`).join("\n");
              saveStoredJson("lobo_quick_notes_v1", textNotes);
              set({ quickNotes: textNotes });
            }
            const ext = r as Record<string, any>;
            if (ext["widgetConfig"] && typeof ext["widgetConfig"] === "object") {
              const wc = ext["widgetConfig"] as Record<string, any>;
              const patch: Partial<WidgetStudioPrefs> = {};
              if (typeof wc["clockStyle"] === "string") patch.clockStyle = wc["clockStyle"] as ClockStyleId;
              if (typeof wc["clock24H"] === "boolean") patch.clock24H = wc["clock24H"];
              if (typeof wc["digitalTimerMode"] === "boolean") patch.digitalTimerMode = wc["digitalTimerMode"];
              if (typeof wc["focusStyle"] === "string") patch.focusStyle = wc["focusStyle"] as FocusStyleId;
              if (typeof wc["focusTheme"] === "string") patch.focusTheme = wc["focusTheme"] as FocusThemeId;
              if (typeof wc["quoteAnim"] === "string") patch.quoteAnim = wc["quoteAnim"] as QuoteAnimId;
              if (typeof wc["quotePalette"] === "string") patch.quotePalette = wc["quotePalette"] as QuotePaletteId;
              if (typeof wc["telemetryStyle"] === "string") patch.telemetryStyle = wc["telemetryStyle"] as TelemetryStyleId;
              if (Object.keys(patch).length > 0) {
                set((s) => ({ widgetPrefs: { ...s.widgetPrefs, ...patch } }));
              }
            }
          }
          await get().pushStudioStateToRobot();
        })();
      }
    } else if (state === "SEARCHING" || state === "OFFLINE_SIMULATOR") {
      void mobilePartnerBridge.setBackgroundKeepAlive(false);
      void robotConnection.stopMobileUdpVoiceListener();
    }
  });

  robotConnection.onTelemetry((telemetry) => {
    set({ telemetry });
  });

  robotConnection.onUnexpectedClose(() => {
    setTimeout(() => {
      const s = get();
      if (s.connectionState === "SEARCHING") {
        void s.autoDiscoverMesh();
      }
    }, 1800);
  });

  robotConnection.onTouch2FaChallenge((challenge) => {
    set({ active2FaChallenge: challenge });
  });

  let activeRemoteMobileGoalDepth = 0;

  const syncAiKeysToDesktop = async (waitForHydration = true): Promise<void> => {
    if (!robotConnection.isDesktopHarnessConnected()) return;
    // Never push raw API keys automatically over unencrypted ws:// links.
    const hostUrl = String(get().desktopHarnessHost ?? "");
    const isEncryptedOrLoopback =
      hostUrl.startsWith("wss://") ||
      /^(?:ws:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(hostUrl);
    if (!isEncryptedOrLoopback) {
      return;
    }
    if (waitForHydration) {
      await ensureCredentialsHydrated();
    }
    if (!robotConnection.isDesktopHarnessConnected()) return;
    const st = get();
    const nvidiaApiKey = (st.nvidiaApiKey || getSavedNvidiaApiKey()).trim();
    const geminiApiKey = (st.geminiApiKey || getSavedGeminiApiKey()).trim();
    try {
      await robotConnection.sendDesktopHarnessRpcAndWait(
        "sync_ai_settings",
        {
          nvidiaApiKey,
          geminiApiKey,
        },
        4000
      );
    } catch {
      // Non-fatal: desktop harness may be restarting or disconnecting
    }
  };

  robotConnection.onDesktopHarnessStateChange((connected, host) => {
    set((state) => ({
      desktopHarnessConnected: connected,
      desktopHarnessHost: host ?? state.desktopHarnessHost,
    }));
    if (connected) {
      syncPhoneWakeListenerState();
      void syncAiKeysToDesktop(true);
    }
  });

  robotConnection.setMeshDiscoveryProbe((hosts) =>
    mobilePartnerBridge.discoverMeshNodes(hosts)
  );

  mobileHarnessOrchestrator.onStateChange((isActive) => {
    set({ isMobilePartnerActive: isActive });
  });

  mobilePartnerBridge.onNotificationReceived((notif) => {
    const mirror = get().androidMirrorSettings;
    const app = (notif.appName || "").toLowerCase();
    const pkg = (notif.packageName || "").toLowerCase();
    const isCall =
      notif.category === "call" ||
      pkg.includes("dialer") ||
      pkg.includes("incallui") ||
      pkg.includes("telecom");
    const isWhatsApp = pkg.includes("whatsapp") || app.includes("whatsapp");
    const isCalendar = pkg.includes("calendar") || app.includes("calendar");
    const isSlack = pkg.includes("slack") || app.includes("slack");

    const allowed =
      (isCall && mirror.mirrorCalls) ||
      (isWhatsApp && mirror.mirrorWhatsApp) ||
      (isCalendar && mirror.mirrorCalendar) ||
      (isSlack && mirror.mirrorSlack);

    if (!allowed || !robotConnection.isConnected()) return;
    void robotConnection.sendHarnessRpcRequest({
      callId: `notif-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      method: "show_toast",
      params: {
        title: (notif.sender || notif.appName || "Notification").slice(0, 48),
        message: (notif.message || "").slice(0, 120),
        app: notif.appName || notif.packageName || "",
        durationMs: 4500,
      },
    });
  });

  mobileHarnessOrchestrator.onUiEvent((event, payload) => {
    const p = payload || {};
    if (event === "navigate_widget") {
      const wanted = String(p.widgetId || p.page || "").trim().toLowerCase();
      if (!wanted) return;
      const match = get().installedWidgets.find(
        (w) =>
          w.manifest.id.toLowerCase() === wanted ||
          w.manifest.name.toLowerCase().includes(wanted)
      );
      if (match) {
        set({ activeWidgetId: match.manifest.id });
      }
    } else if (event === "save_note") {
      const txt = String(p.text || p.note || "").trim();
      if (txt) {
        get().setQuickNotes(`• ${txt}\n${get().quickNotes}`.trim());
      }
    } else if (event === "habit_manage") {
      const title = String(p.title || p.name || "").trim();
      const action = String(p.action || "toggle").toLowerCase();
      if (!title) return;
      const existing = get().habits.find(
        (h) => h.name.toLowerCase() === title.toLowerCase()
      );
      if (action === "add" && !existing) {
        get().addHabit(title);
      } else if (existing && (action === "toggle" || action === "complete")) {
        if (action === "toggle" || !existing.completed) {
          get().toggleHabit(existing.id);
        }
      }
    } else if (event === "TASK_PROGRESS_HUD" || event === "task_progress_hud") {
      const status = String(p.stepLabel || p.task || p.status || "").trim();
      if (status) {
        set({ lastVoiceStatus: `Task HUD: ${status}` });
      }
    } else if (event === "pomodoro_control" || event === "start_timer") {
      const label = String(p.label || p.mode || p.action || "Timer updated").trim();
      set({ lastVoiceStatus: `Focus timer: ${label}` });
    }
  });

  robotConnection.onSdVaultList((list) => {
    const files = sdVaultClient.applyRemoteVaultList(list);
    set({ vaultFiles: files, isRefreshingVault: false });
  });

  robotConnection.onHarnessRpcReq((req) => {
    if (req.method === "ui.openUpgradeSheet") {
      set({
        activeTab: "PRO",
        lastVoiceStatus: `Pro subscription required for ${String(req.params?.feature || "Voice AI")}`,
      });
      get().addHarnessLog({
        id: `log-rpc-${Date.now()}`,
        timestamp: Date.now(),
        title: "Subscription Upgrade Requested",
        risk: "LOW",
        status: "EXECUTED",
        details: String(req.params?.feature || "voice_ai"),
      });
    } else if (req.method === "ai_quick_briefing") {
      set({ lastVoiceStatus: "AI Quick Briefing requested from hardware button" });
      get().addHarnessLog({
        id: `log-rpc-${Date.now()}`,
        timestamp: Date.now(),
        title: "AI Quick Briefing Requested",
        risk: "LOW",
        status: "EXECUTED",
        details: String(req.params?.source || "robot"),
      });
    } else if (req.method === "vault.quickBeam") {
      const filename = String(req.params?.filename || req.params?.fileId || "vault_file");
      set({ lastVoiceStatus: `Received SD Vault beam request: ${filename}` });
      get().addHarnessLog({
        id: `log-rpc-${Date.now()}`,
        timestamp: Date.now(),
        title: `SD Vault Beam: ${filename}`,
        risk: "LOW",
        status: "EXECUTED",
        details: `SHA-256: ${String(req.params?.sha256 || "").slice(0, 12)}...`,
      });
    }
  });

  mobileHarnessOrchestrator.setMobileGoalRunner(async (goal: string) => {
    activeRemoteMobileGoalDepth += 1;
    try {
      const res = await get().executeVoiceCommand(goal);
      const low = res.spokenText.toLowerCase();
      const actionFailed = res.actions.some((a) =>
        /(?:_failed|_denied|_unverified|pc_tool_offline|ask_clarification|error:)/i.test(a)
      );
      const textIndicatesFailure =
        low.includes("couldn't") ||
        low.includes("could not") ||
        low.includes("failed") ||
        low.includes("unavailable") ||
        low.includes("permission") ||
        low.includes("ai error") ||
        low.includes("still finishing") ||
        low.includes("add your") ||
        (res.actions.length === 0 && low.includes("enable"));
      const failed = actionFailed || textIndicatesFailure;
      return {
        ok: !failed,
        verified: !failed,
        completionState: !failed ? "VERIFIED" : "UNVERIFIED",
        spokenReply: res.spokenText,
        actions: res.actions,
        ...(failed ? { error: res.spokenText } : {}),
      };
    } finally {
      activeRemoteMobileGoalDepth = Math.max(0, activeRemoteMobileGoalDepth - 1);
    }
  });

  robotConnection.onDesktopHarnessRpcReq(async (req, ctx) => {
    if (req.method === "telemetry_sync" || req.method === "telemetry_update") {
      get().ingestPcTelemetry(req.params ?? {});
      if (ctx) {
        ctx.reply({ callId: req.callId, success: true });
      }
      return;
    }
    await mobileHarnessOrchestrator.handleRobotRpcRequest(
      req,
      ctx ?? {
        source: "desktop_harness",
        reply: (res) => robotConnection.sendDesktopHarnessRpcResponse(res),
      }
    );
  });

  let hydrationPromise: Promise<void> | null = null;
  const ensureCredentialsHydrated = async (): Promise<void> => {
    if (!hydrationPromise) {
      hydrationPromise = hydrateSecureCredentials()
        .then(({ nvidiaApiKey, geminiApiKey }) => {
          const cur = get();
          const patch: Partial<PetBotStore> = {};
          if (nvidiaApiKey && cur.nvidiaApiKey !== nvidiaApiKey) {
            patch.nvidiaApiKey = nvidiaApiKey;
          }
          if (geminiApiKey && cur.geminiApiKey !== geminiApiKey) {
            patch.geminiApiKey = geminiApiKey;
          }
          if (Object.keys(patch).length > 0) {
            set(patch);
            void syncAiKeysToDesktop(false);
          }
        })
        .catch(() => {
          // fallback cleanly to sync values
        });
    }
    await hydrationPromise;
  };
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      void ensureCredentialsHydrated();
    });
  }

  const recordConversationTurn = (
    transcript: string,
    resolvedText: string,
    outcome: "done" | "failed" | "clarify",
    routed?: {
      targetDevice?: string;
      app?: string;
      query?: string;
      recipient?: string;
      action?: GeminiVoiceAction;
      plan?: TaskPlan;
    }
  ): void => {
    const entities = extractContextEntities(resolvedText, routed);
    const nextTurns = appendConversationTurn(get().conversationTurns, {
      transcript,
      resolvedText,
      targetDevice: entities.targetDevice ?? "phone",
      ...(entities.app ? { app: entities.app } : {}),
      ...(entities.mediaQuery ? { mediaQuery: entities.mediaQuery } : {}),
      ...(entities.contact ? { contact: entities.contact } : {}),
      outcome,
      ts: Date.now(),
    });
    set({ conversationTurns: nextTurns });
  };

  const applyT0VolumePlan = async (plan: TaskPlan): Promise<string> => {
    const curVol = get().hardwareSettings.volumePct;
    const va = plan.volumeAction;
    const nextVol =
      va?.direction === "set" && typeof va.level === "number"
        ? Math.max(0, Math.min(100, Math.round(va.level)))
        : va?.direction === "down"
          ? Math.max(0, curVol - 15)
          : Math.min(100, curVol + 15);
    await get().updateHardwareSettings({ volumePct: nextVol });
    return `Adjusted volume to ${nextVol}%.`;
  };

  const buildMobileGeminiContext = async (): Promise<GeminiContextSnapshot> => {
    const perms = await mobilePartnerBridge.checkPermissions();
    const conversationContext = formatContextSummary(get().conversationTurns);
    return {
      habits: get().habits.map((h) => `${h.name}${h.completed ? " (done)" : ""}`),
      widgets: get().installedWidgets.map((w) => w.manifest.name),
      persona: get().subscription.voicePersona,
      automations: automationStudio.listSavedAutomations().map((a) => a.name),
      ...(conversationContext ? { conversationContext } : {}),
      capabilities: {
        nativeAndroid: mobilePartnerBridge.isNative(),
        robotConnected:
          robotConnection.isConnected() || robotConnection.isDesktopHarnessConnected(),
        notificationListener: perms.notificationListener,
        accessibilityService: perms.accessibilityService,
        dndAccess: perms.dndAccess,
      },
    };
  };

  interface DispatchOutcome {
    ok: boolean;
    logTag?: string;
    detail?: string;
    needsPermission?: "NOTIFICATION_LISTENER" | "ACCESSIBILITY" | "DND";
    /** The native bridge may only dispatch an OS intent; this is not proof of the final outcome. */
    completionState?:
      | "VERIFIED"
      | "DISPATCHED"
      | "PENDING_CONFIRMATION"
      | "PENDING_VERIFICATION"
      | undefined;
  }

  const dispatchGeminiAction = async (
    action: GeminiVoiceAction
  ): Promise<DispatchOutcome> => {
    const p = action.params || {};
    switch (action.type) {
      case "OPEN_APP": {
        const appName = String(p.appName || p.app || p.name || p.packageName || "").trim();
        if (!appName) return { ok: false, detail: "Which app would you like me to open?" };
        const res = await mobilePartnerBridge.openApp(appName);
        return {
          ok: res.success,
          logTag: res.success ? `open_app: ${res.appName}` : `open_app_failed: ${appName}`,
          ...(res.success ? {} : { detail: `Could not find ${appName} on this phone.` }),
        };
      }
      case "PLAY_MEDIA": {
        const q = String(p.query || p.title || p.name || "").trim();
        if (!q) return { ok: false, detail: "What video or song should I play?" };
        const app = String(p.app || p.appName || "youtube").trim();
        const res = await mobilePartnerBridge.playMedia(q, app);
        return {
          ok: res.success,
          logTag: `play_media_${app}: ${q}`,
          completionState: res.success ? "PENDING_VERIFICATION" : undefined,
          detail: res.success
            ? `Opened ${app} for "${q}". Playback is not verified until the player and title are visible.`
            : `Could not launch ${app} to play "${q}".`,
        };
      }
      case "SEARCH_WEB": {
        const q = String(p.query || "").trim();
        if (!q) return { ok: false, detail: "What should I search for?" };
        const tgt = p.target === "youtube" ? "youtube" : "google";
        const ok = await mobilePartnerBridge.searchWeb(q, tgt);
        return {
          ok,
          logTag: `search_${tgt}: ${q}`,
          completionState: ok ? "PENDING_VERIFICATION" : undefined,
          detail: ok
            ? `Opened ${tgt} results for "${q}". I have not verified a result was selected.`
            : `Could not open ${tgt} search on this device.`,
        };
      }
      case "CALL": {
        const num = String(p.phoneNumber || "").trim();
        if (!num) return { ok: false, detail: "Which phone number should I dial?" };
        const res = await mobilePartnerBridge.dispatchIntent({
          type: "CALL",
          phoneNumber: num,
          directCall: false,
        });
        const raw = (res.result as Record<string, unknown> | undefined) ?? {};
        const pending = raw.requiresUserAction === "CONFIRM_CALL" || raw.completionState === "PENDING_CONFIRMATION" || !raw.completionState;
        return {
          ok: res.success,
          logTag: `mobile_call: ${num}`,
          completionState: res.success ? (pending ? "PENDING_CONFIRMATION" : "DISPATCHED") : undefined,
          detail: res.success
            ? "The phone dialer is open. The call still needs your confirmation; it was not placed automatically."
            : "Could not open the phone dialer.",
        };
      }
      case "ALARM": {
        const res = await mobilePartnerBridge.dispatchIntent({
          type: "ALARM",
          hour: Number(p.hour ?? 7),
          minutes: Number(p.minutes ?? 0),
          message: String(p.message || "Lobo Alarm"),
          skipUi: false,
        });
        const raw = (res.result as Record<string, unknown> | undefined) ?? {};
        return {
          ok: res.success,
          logTag: "mobile_alarm",
          completionState: res.success ? "PENDING_CONFIRMATION" : undefined,
          detail: res.success
            ? "The Clock alarm form is open. Please confirm Save; I will not claim it is scheduled before that."
            : String(raw.error || "Could not open the Clock app to set that alarm."),
        };
      }
      case "TIMER": {
        const res = await mobilePartnerBridge.dispatchIntent({
          type: "TIMER",
          seconds: Number(p.seconds ?? 60),
          message: String(p.message || "Lobo Timer"),
          skipUi: false,
        });
        const raw = (res.result as Record<string, unknown> | undefined) ?? {};
        return {
          ok: res.success,
          logTag: "mobile_timer",
          completionState: res.success ? "PENDING_CONFIRMATION" : undefined,
          detail: res.success
            ? "The Clock timer form is open. Please confirm Start; I will not claim it is running before that."
            : String(raw.error || "Could not open the Clock app to start that timer."),
        };
      }
      case "CREATE_CALENDAR": {
        const title = String(p.title || "Lobo Event").trim();
        const startTimeMs = Number(p.startTimeMs ?? Date.now() + 3600_000);
        const endTimeMs = Number(p.endTimeMs ?? startTimeMs + 3600_000);
        const res = await mobilePartnerBridge.dispatchIntent({
          type: "CALENDAR",
          title,
          startTime: startTimeMs,
          endTime: endTimeMs,
          description: String(p.description || ""),
        });
        const raw = (res.result as Record<string, unknown> | undefined) ?? {};
        return {
          ok: res.success,
          logTag: `mobile_calendar: ${title}`,
          completionState: res.success ? "PENDING_CONFIRMATION" : undefined,
          detail: res.success
            ? "The Calendar event form is open. Please confirm Save; I will not claim the event exists before that."
            : String(raw.error || "Could not open your Calendar app to create that event."),
        };
      }
      case "NAVIGATE": {
        const dest = String(p.destination || "").trim();
        if (!dest) return { ok: false, detail: "Where should I navigate to?" };
        const res = await mobilePartnerBridge.dispatchIntent({
          type: "NAVIGATION",
          destination: dest,
          mode: "driving",
        });
        return {
          ok: res.success,
          logTag: `mobile_nav: ${dest}`,
          completionState: res.success ? "DISPATCHED" : undefined,
          detail: res.success
            ? `Opened navigation to ${dest}. The map app may still require your confirmation to start guidance.`
            : `Could not launch navigation to ${dest}.`,
        };
      }
      case "TORCH": {
        const ok = await mobilePartnerBridge.toggleTorch(Boolean(p.enabled ?? true));
        return {
          ok,
          logTag: "mobile_torch",
          ...(ok ? {} : { detail: "Flashlight control failed on this device." }),
        };
      }
      case "RINGER": {
        const mode = String(p.mode || "NORMAL").toUpperCase() as "NORMAL" | "VIBRATE" | "SILENT";
        const ok = await mobilePartnerBridge.setRingerMode(mode);
        if (!ok && mode === "SILENT") {
          return {
            ok: false,
            logTag: `mobile_ringer_denied: ${mode}`,
            detail: "Silent mode needs Do Not Disturb access in Android settings. Opening settings now.",
            needsPermission: "DND",
          };
        }
        return {
          ok,
          logTag: `mobile_ringer: ${mode}`,
          ...(ok ? {} : { detail: `Could not change ringer mode to ${mode}.` }),
        };
      }
      case "MEDIA": {
        const cmd = String(p.command || "PLAY_PAUSE").toUpperCase() as
          | "PLAY"
          | "PAUSE"
          | "PLAY_PAUSE"
          | "NEXT"
          | "PREVIOUS";
        const ok = await mobilePartnerBridge.controlMedia(cmd);
        return {
          ok,
          logTag: `mobile_media: ${cmd}`,
          ...(ok ? {} : { detail: `Could not send media command ${cmd}.` }),
        };
      }
      case "READ_NOTIFICATIONS": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.notificationListener) {
          return {
            ok: false,
            logTag: "notif_permission_missing",
            detail: "Notification access is off for Lobo. Opening Android Notification Access settings so you can enable it.",
            needsPermission: "NOTIFICATION_LISTENER",
          };
        }
        const notifs = await mobilePartnerBridge.getRecentNotifications();
        if (notifs.length === 0) {
          return {
            ok: true,
            logTag: "read_notifications: 0",
            detail: "You have no active unread notifications.",
          };
        }
        const summary = notifs
          .slice(0, 3)
          .map((n) => `${n.appName} from ${n.sender || "Unknown"}: ${n.message.slice(0, 50)}`)
          .join(". ");
        return {
          ok: true,
          logTag: `read_notifications: ${notifs.length}`,
          detail: `You have ${notifs.length} notification${notifs.length === 1 ? "" : "s"}. ${summary}`,
        };
      }
      case "REPLY_NOTIFICATION": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.notificationListener) {
          return {
            ok: false,
            logTag: "reply_notif_permission_missing",
            detail: "Notification access is off for Lobo. Opening settings so you can allow reading and replying to messages.",
            needsPermission: "NOTIFICATION_LISTENER",
          };
        }
        const replyText = String(p.replyText || p.text || "").trim();
        if (!replyText) {
          return { ok: false, logTag: "reply_notif_missing_text", detail: "What reply message should I send?" };
        }
        const targetHint = String(p.target || p.sender || p.recipient || p.app || "").toLowerCase();
        const notifs = await mobilePartnerBridge.getRecentNotifications();
        const candidates = targetHint
          ? notifs.filter(
              (n) =>
                n.sender.toLowerCase().includes(targetHint) ||
                n.message.toLowerCase().includes(targetHint) ||
                n.appName.toLowerCase().includes(targetHint)
            )
          : notifs.filter((n) => n.canReply);
        const distinctSenders = Array.from(new Set(candidates.map((c) => c.sender || c.appName)));
        if (targetHint && distinctSenders.length > 1) {
          return {
            ok: false,
            logTag: "reply_notif_ambiguous",
            detail: `Multiple contacts match (${distinctSenders.slice(0, 3).join(", ")}). Which one should I reply to?`,
          };
        }
        const match = candidates[0] ?? (!targetHint ? notifs[0] : undefined);
        if (!match) {
          return { ok: false, logTag: "reply_notif_none", detail: "No recent notification found to reply to." };
        }
        const ok = await mobilePartnerBridge.sendNotificationReply(match.key, replyText);
        return {
          ok,
          logTag: `reply_notif: ${match.sender || match.appName}`,
          detail: ok
            ? `Sent reply to ${match.sender || match.appName}.`
            : `${match.appName} did not allow an inline reply for that notification.`,
        };
      }
      case "INSPECT_SCREEN": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.accessibilityService) {
          return {
            ok: false,
            logTag: "a11y_permission_missing",
            detail: "Lobo Accessibility control is off. Opening Accessibility settings so you can enable it.",
            needsPermission: "ACCESSIBILITY",
          };
        }
        const tree = await mobilePartnerBridge.dumpAccessibilityTree();
        return {
          ok: true,
          logTag: `inspect_screen: ${tree.packageName}`,
          detail: formatAccessibilitySummary(tree),
        };
      }
      case "CLICK_ELEMENT": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.accessibilityService) {
          return {
            ok: false,
            logTag: "a11y_permission_missing",
            detail: "Lobo Accessibility control is off. Opening Accessibility settings so you can allow screen taps.",
            needsPermission: "ACCESSIBILITY",
          };
        }
        const nodeId = String(p.nodeId || "").trim();
        const resourceId = String(p.resourceId || "").trim();
        const target = String(p.textMatch || p.targetText || p.text || p.target || "").trim();
        if (!nodeId && !resourceId && !target) {
          return { ok: false, detail: "Which button or item on screen should I tap?" };
        }
        const ok = await mobilePartnerBridge.performAccessibilityAction({
          ...(nodeId ? { nodeId } : {}),
          ...(resourceId ? { resourceId } : {}),
          ...(target ? { textMatch: target } : {}),
          actionType: "CLICK",
        });
        return {
          ok,
          logTag: `click_ui: ${target || nodeId || resourceId}`,
          ...(ok ? {} : { detail: `Could not find "${target || nodeId || resourceId}" on the current screen.` }),
        };
      }
      case "SET_TEXT": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.accessibilityService) {
          return {
            ok: false,
            logTag: "a11y_permission_missing",
            detail: "Lobo Accessibility control is off. Opening Accessibility settings first.",
            needsPermission: "ACCESSIBILITY",
          };
        }
        const nodeId = String(p.nodeId || "").trim();
        const target = String(p.textMatch || p.targetField || p.target || "").trim();
        const text = String(p.text || "");
        if (!text) return { ok: false, detail: "What text should I type?" };
        const ok = await mobilePartnerBridge.performAccessibilityAction({
          ...(nodeId ? { nodeId } : {}),
          ...(target ? { textMatch: target } : {}),
          actionType: "SET_TEXT",
          actionArg: text,
        });
        return {
          ok,
          logTag: `set_text: ${target || "input"}`,
          ...(ok ? {} : { detail: `Could not type into "${target || "input field"}" on the current screen.` }),
        };
      }
      case "SCROLL": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.accessibilityService) {
          return {
            ok: false,
            logTag: "a11y_permission_missing",
            detail: "Lobo Accessibility control is off. Opening Accessibility settings first.",
            needsPermission: "ACCESSIBILITY",
          };
        }
        const dir = String(p.direction || "DOWN").toUpperCase();
        const actionType = dir === "UP" || dir === "BACKWARD" ? "SCROLL_BACKWARD" : "SCROLL_FORWARD";
        const ok = await mobilePartnerBridge.performAccessibilityAction({ actionType });
        return {
          ok,
          logTag: `scroll_${dir.toLowerCase()}`,
          ...(ok ? {} : { detail: `Could not scroll ${dir.toLowerCase()} on current screen.` }),
        };
      }
      case "GLOBAL_NAV": {
        const perms = await mobilePartnerBridge.checkPermissions();
        if (mobilePartnerBridge.isNative() && !perms.accessibilityService) {
          return {
            ok: false,
            logTag: "a11y_permission_missing",
            detail: "Lobo Accessibility control is off. Opening Accessibility settings first.",
            needsPermission: "ACCESSIBILITY",
          };
        }
        const nav = String(p.action || "BACK").toUpperCase() as "BACK" | "HOME" | "RECENTS" | "NOTIFICATIONS";
        const ok = await mobilePartnerBridge.performGlobalAction(nav);
        return {
          ok,
          logTag: `global_nav: ${nav}`,
          ...(ok ? {} : { detail: `Global navigation ${nav} failed.` }),
        };
      }
      case "RUN_AUTOMATION": {
        const query = String(p.name || p.scriptName || "AI Briefing").trim();
        const autoRes = await mobileHarnessOrchestrator.executeSavedAutomation(query);
        const autoOk = Boolean(
          autoRes.success && (autoRes.totalSteps === 0 || autoRes.stepsExecuted > 0)
        );
        return {
          ok: autoOk,
          logTag: autoOk
            ? `run_automation: ${autoRes.automationName || query}`
            : `run_automation_failed: ${query}`,
          detail: autoOk
            ? `Completed ${autoRes.automationName || query} (${autoRes.stepsExecuted}/${autoRes.totalSteps} steps verified).`
            : autoRes.error || `Could not verify automation "${query}".`,
        };
      }
      case "ADD_HABIT": {
        const title = String(p.title || "").trim();
        if (title) {
          get().addHabit(title);
          return { ok: true, logTag: `add_habit: ${title}` };
        }
        return { ok: false, detail: "What habit name should I add?" };
      }
      case "COMPLETE_HABIT": {
        const title = String(p.title || "").toLowerCase().trim();
        const found = get().habits.find(
          (h) => h.name.toLowerCase().includes(title) || title.includes(h.name.toLowerCase())
        );
        if (found) {
          if (!found.completed) get().toggleHabit(found.id);
          return { ok: true, logTag: `complete_habit: ${found.name}` };
        }
        return { ok: false, detail: `No habit matching "${title}" was found.` };
      }
      case "SAVE_NOTE": {
        const txt = String(p.text || "").trim();
        if (txt) {
          get().setQuickNotes(`• ${txt}\n${get().quickNotes}`.trim());
          return { ok: true, logTag: `save_note: ${txt}` };
        }
        return { ok: false, detail: "What should I save in your note?" };
      }
      case "WIDGET": {
        const name = String(p.name || "").toLowerCase().trim();
        const w = get().installedWidgets.find((item) =>
          item.manifest.name.toLowerCase().includes(name)
        );
        if (w) {
          await get().setActiveWidget(w.manifest.id);
          return { ok: true, logTag: `switch_widget: ${w.manifest.name}` };
        }
        return { ok: false, detail: `No installed widget matched "${name}".` };
      }
      case "DESKTOP_TOOL": {
        if (!robotConnection.isDesktopHarnessConnected()) {
          return {
            ok: false,
            logTag: "pc_tool_offline",
            detail: "Desktop PC bridge is not connected right now.",
          };
        }
        const hermesCmd = String(p.command || p.goal || "").trim();
        const toolName = String(p.toolName || "").trim();
        if (hermesCmd && (!toolName || toolName === "hermes_agent" || toolName === "partner_agent_execute")) {
          const hermesRes = await robotConnection.sendDesktopHarnessRpcAndWait(
            "partner_agent_execute",
            { command: hermesCmd },
            DESKTOP_AGENT_RPC_TIMEOUT_MS
          );
          const hermesObj = (hermesRes.result || {}) as Record<string, unknown>;
          const ok = Boolean(hermesRes.success && hermesObj["ok"] !== false && hermesObj["success"] !== false);
          return {
            ok,
            logTag: ok ? `pc_hermes: ${hermesCmd.slice(0, 40)}` : `pc_hermes_failed: ${hermesCmd.slice(0, 40)}`,
            detail: String(
              hermesObj["spokenConfirmation"] ||
                hermesObj["spokenReply"] ||
                hermesRes.error ||
                (ok ? "Done on your PC." : "Desktop Hermes could not complete that task.")
            ),
          };
        }
        if (!toolName) return { ok: false, detail: "Which PC task or tool should I run?" };
        const toolParams =
          p.params && typeof p.params === "object" ? (p.params as Record<string, unknown>) : {};
        const rpcParams = {
          toolName,
          params: toolParams,
          useHud: true,
        };
        const rpcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
          "execute_partner_tool",
          rpcParams,
          45000
        );
        const rawResult = rpcRes.result || {};
        const payload =
          rawResult["output"] && typeof rawResult["output"] === "object"
            ? (rawResult["output"] as Record<string, unknown>)
            : rawResult;
        const ok = rpcRes.success && payload["ok"] !== false && payload["success"] !== false;
        return {
          ok,
          logTag: ok ? `pc_tool: ${toolName}` : `pc_tool_failed: ${toolName}`,
          detail: ok
            ? JSON.stringify(payload).slice(0, 180)
            : String(rpcRes.error || payload["error"] || `PC tool "${toolName}" failed.`),
        };
      }
      case "RUN_PC_SCRIPT": {
        if (!robotConnection.isDesktopHarnessConnected()) {
          return {
            ok: false,
            logTag: "pc_script_offline",
            detail: "Desktop PC bridge is not connected to run that script.",
          };
        }
        const sName = String(p.name || p.scriptName || "").trim();
        if (!sName) return { ok: false, detail: "Which PC script should I run?" };
        const sArgs = Array.isArray(p.args) ? p.args.map(String) : [];
        const rpcParams = {
          toolName: "script_run",
          params: { name: sName, args: sArgs },
          useHud: true,
        };
        const rpcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
          "execute_partner_tool",
          rpcParams,
          30000
        );
        const rawResult = rpcRes.result || {};
        const payload =
          rawResult["output"] && typeof rawResult["output"] === "object"
            ? (rawResult["output"] as Record<string, unknown>)
            : rawResult;
        const exitCode =
          typeof payload["exitCode"] === "number"
            ? payload["exitCode"]
            : rpcRes.success && payload["ok"] !== false
              ? 0
              : 1;
        const ok = rpcRes.success && payload["ok"] !== false && exitCode === 0;
        return {
          ok,
          logTag: ok ? `pc_script: ${sName}` : `pc_script_failed: ${sName}`,
          detail: ok
            ? `PC script ${sName} verified complete.`
            : String(
                rpcRes.error ||
                  payload["error"] ||
                  payload["stderr"] ||
                  `PC script ${sName} failed (exitCode=${exitCode}).`
              ),
        };
      }
      case "ASK_CLARIFICATION": {
        const q = String(p.question || p.reason || "Could you clarify what you want me to do?");
        return { ok: false, logTag: "ask_clarification", detail: q };
      }
      default:
        return { ok: true };
    }
  };

  let mobileTaskInFlight = false;
  const MAX_MOBILE_AGENT_STEPS = 8;

  const formatAccessibilitySummary = (
    tree: Awaited<ReturnType<typeof mobilePartnerBridge.dumpAccessibilityTree>>
  ): string => {
    const els = tree.interactiveElements;
    if (Array.isArray(els) && els.length > 0) {
      const seenKeys = new Set<string>();
      const compact = els
        .filter((e) => {
          const text = (e.text || "").trim();
          const desc = (e.contentDescription || "").trim();
          if (!text && !desc && !e.isEditable) return false;
          const key = `${text}|${desc}|${e.isEditable ? 1 : 0}`;
          if (seenKeys.has(key)) return false;
          seenKeys.add(key);
          return true;
        })
        .slice(0, 64)
        .map((e) => {
          const flags = [
            e.isClickable ? "click" : "",
            e.isEditable ? "edit" : "",
            e.isScrollable ? "scroll" : "",
          ]
            .filter(Boolean)
            .join("/");
          const lbl = e.text ? `"${e.text.slice(0, 80)}"` : "";
          const desc = e.contentDescription ? `desc="${e.contentDescription.slice(0, 80)}"` : "";
          return `[${e.nodeId}${flags ? ` ${flags}` : ""}] ${[lbl, desc].filter(Boolean).join(" ")}`;
        });
      return `package=${tree.packageName}; elements=[\n  ${compact.join("\n  ")}\n]`;
    }
    const labels: string[] = [];
    const walk = (n: typeof tree.root) => {
      if (labels.length >= 16) return;
      const lbl = (n.text || n.contentDescription || "").trim();
      if (lbl && !labels.includes(lbl)) labels.push(lbl);
      for (const c of n.children || []) walk(c);
    };
    walk(tree.root);
    return labels.length > 0
      ? `package=${tree.packageName}; labels=[${labels.join(" | ")}]`
      : `package=${tree.packageName}; no readable labels exposed`;
  };

  const goalNeedsInAppContinuation = (
    goal: string,
    actionType: GeminiVoiceAction["type"],
    actionParams: Record<string, unknown>
  ): boolean => {
    const low = goal.toLowerCase();
    // Only launching an app explicitly ("open youtube") is complete after OPEN_APP
    if (
      (actionType === "OPEN_APP" || actionType === "SEARCH_WEB" || actionType === "PLAY_MEDIA") &&
      /\b(?:play|watch|stream|listen|send|reply|message|dm|comment|like|subscribe|download|order|book|scroll|click|tap|select|check|read|open\s+.+\s+and)\b/i.test(
        low
      )
    ) {
      return true;
    }
    // If PLAY_MEDIA was called for YouTube/video, always inspect & click the video card unless just audio intent
    if (actionType === "PLAY_MEDIA" && String(actionParams["app"] || "youtube").toLowerCase().includes("youtube")) {
      return true;
    }
    return false;
  };

  const expectedPkgForAction = (action: GeminiVoiceAction): string => {
    const p = action.params || {};
    if (action.type === "PLAY_MEDIA") {
      const app = String(p.app || "youtube").toLowerCase();
      if (app.includes("spotify")) return "spotify";
      return "youtube";
    }
    if (action.type === "SEARCH_WEB" && String(p.target || "").toLowerCase() === "youtube") {
      return "youtube";
    }
    return String(p.appName || "").toLowerCase();
  };

  const syncPhoneWakeListenerState = () => {
    const hw = get().hardwareSettings;
    const perms = get().permissions;
    const micSource = hw.micSource ?? "HOST";
    const wantPhoneWake =
      mobilePartnerBridge.isNative() &&
      get().wakeMode === "VOICE_ACTIVITY" &&
      hw.wakeWordEnabled &&
      micSource !== "ROBOT" &&
      (hw.phoneMicWakeEnabled ?? true) &&
      perms.microphone;
    if (wantPhoneWake) {
      void ensureCredentialsHydrated().then(() => {
        const cur = get();
        const curHw = cur.hardwareSettings;
        const stillWant =
          mobilePartnerBridge.isNative() &&
          cur.wakeMode === "VOICE_ACTIVITY" &&
          curHw.wakeWordEnabled &&
          (curHw.micSource ?? "HOST") !== "ROBOT" &&
          (curHw.phoneMicWakeEnabled ?? true) &&
          cur.permissions.microphone;
        if (!stillWant) {
          void mobilePartnerBridge.stopContinuousPhoneWake();
          return;
        }
        const ep = robotConnection.getDesktopHarnessEndpoint();
        const hasSttPath =
          (ep.connected && Boolean(ep.host)) ||
          Boolean(cur.nvidiaApiKey.trim()) ||
          Boolean(cur.geminiApiKey.trim());
        if (!hasSttPath) {
          void mobilePartnerBridge.stopContinuousPhoneWake();
          set({
            lastVoiceStatus:
              'Hands-Free idle — link PC on Wi-Fi or add NVIDIA/Gemini key to wake on "Hey Max".',
          });
          return;
        }
        const mappedSens = Math.round(
          Math.max(0, Math.min(100, ((1500 - (curHw.vadSensitivity ?? 650)) / 1300) * 100))
        );
        void mobilePartnerBridge.setPhoneWakeSensitivity(mappedSens);
        void mobilePartnerBridge.setBackgroundKeepAlive(true);
        void mobilePartnerBridge.startContinuousPhoneWake().then((started) => {
          if (
            !started &&
            get().permissions.microphone &&
            get().hardwareSettings.phoneMicWakeEnabled !== false &&
            get().wakeMode === "VOICE_ACTIVITY" &&
            (get().hardwareSettings.micSource ?? "HOST") !== "ROBOT"
          ) {
            set({
              lastVoiceStatus:
                "Phone wake is unavailable; open Voice settings and retry microphone access.",
            });
          }
        });
      });
    } else {
      void mobilePartnerBridge.stopContinuousPhoneWake();
    }
  };

  const runSmartAgentWithArtemis = async (
    initialTurn: GeminiVoiceTurnResponse,
    originalGoal: string,
    mobileCtx: GeminiContextSnapshot,
    apiKey: string,
    speakAudioToRobot: boolean,
    classifierCtx?: TaskClassifierContext
  ): Promise<{ finalReply: string; finalEmotion: EmotionId; executedActions: string[] }> => {
    const speakIfNeeded = async (reply: string, emotion: EmotionId) => {
      if (speakAudioToRobot) {
        await speakReplyAcrossOutputs(reply, emotion);
      }
    };

    const effectiveClassifierCtx: TaskClassifierContext = classifierCtx ?? {
      contextSummary: formatContextSummary(get().conversationTurns),
    };
    const classification = classifyTask(originalGoal, initialTurn, effectiveClassifierCtx);

    if (classification.tier === "CLARIFY") {
      const q = sanitizeForSpeech(
        classification.plan.question || "Could you clarify what you want me to do?"
      );
      await speakIfNeeded(q, EmotionId.CURIOUS);
      return {
        finalReply: q,
        finalEmotion: EmotionId.CURIOUS,
        executedActions: ["ask_clarification"],
      };
    }

    if (classification.tier === "CHAT") {
      const reply =
        sanitizeForSpeech(
          classification.plan.replyText ||
            initialTurn.speechText ||
            initialTurn.spokenReply
        ) || "Okay.";
      const emotion = initialTurn.emotion ?? EmotionId.HAPPY;
      await speakIfNeeded(reply, emotion);
      return {
        finalReply: reply,
        finalEmotion: emotion,
        executedActions: [],
      };
    }

    if (classification.tier === "T3") {
      if (classification.plan.kind === "DESKTOP_DELEGATE") {
        if (
          initialTurn.action?.type === "DESKTOP_TOOL" ||
          initialTurn.action?.type === "RUN_PC_SCRIPT"
        ) {
          const outcome = await dispatchGeminiAction(initialTurn.action);
          const reply = sanitizeForSpeech(
            outcome.ok
              ? initialTurn.spokenReply || outcome.detail || "Done on your PC."
              : outcome.detail || "Desktop action failed."
          );
          const emotion = outcome.ok ? EmotionId.HAPPY : EmotionId.CURIOUS;
          await speakIfNeeded(reply, emotion);
          return {
            finalReply: reply,
            finalEmotion: emotion,
            executedActions: outcome.logTag ? [outcome.logTag] : [],
          };
        }
        if (activeRemoteMobileGoalDepth === 0 && robotConnection.isDesktopHarnessConnected()) {
          const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
            "partner_agent_execute",
            { command: originalGoal },
            DESKTOP_AGENT_RPC_TIMEOUT_MS
          );
          const pcObj = (pcRes.result || {}) as Record<string, unknown>;
          const pcReply = String(pcObj["spokenConfirmation"] || pcRes.error || "").trim();
          if (pcRes.success && pcReply) {
            const reply = sanitizeForSpeech(pcReply);
            await speakIfNeeded(reply, EmotionId.HAPPY);
            return {
              finalReply: reply,
              finalEmotion: EmotionId.HAPPY,
              executedActions: [`desktop_partner: ${originalGoal}`],
            };
          }
          const errReply = sanitizeForSpeech(
            String(pcRes.error || "Desktop task could not be verified.")
          );
          await speakIfNeeded(errReply, EmotionId.CURIOUS);
          return {
            finalReply: errReply,
            finalEmotion: EmotionId.CURIOUS,
            executedActions: [`desktop_partner_failed: ${originalGoal}`],
          };
        }
        const offlineReply = "Desktop PC bridge is not connected right now.";
        await speakIfNeeded(offlineReply, EmotionId.CURIOUS);
        return {
          finalReply: offlineReply,
          finalEmotion: EmotionId.CURIOUS,
          executedActions: ["pc_tool_offline"],
        };
      }

      // Cross-device split execution: each subtask executes and verifies on its target device
      const subtasks = classification.plan.subtasks ?? [];
      const combinedActions: string[] = [];
      const replies: string[] = [];
      for (const sub of subtasks) {
        if (
          sub.targetDevice === "DESKTOP" ||
          sub.type === "DESKTOP_TOOL" ||
          sub.type === "RUN_PC_SCRIPT"
        ) {
          if (
            (sub.type === "DESKTOP_TOOL" && sub.params?.toolName) ||
            sub.type === "RUN_PC_SCRIPT"
          ) {
            const outcome = await dispatchGeminiAction(sub);
            if (outcome.logTag) combinedActions.push(outcome.logTag);
            if (outcome.detail) replies.push(outcome.detail);
          } else if (activeRemoteMobileGoalDepth === 0 && robotConnection.isDesktopHarnessConnected()) {
            const subCmd = String(sub.params?.command || originalGoal);
            const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
              "partner_agent_execute",
              { command: subCmd },
              DESKTOP_AGENT_RPC_TIMEOUT_MS
            );
            const pcObj = (pcRes.result || {}) as Record<string, unknown>;
            const pcReply = String(pcObj["spokenConfirmation"] || pcRes.error || "").trim();
            combinedActions.push(
              pcRes.success ? `desktop_partner: ${subCmd}` : `desktop_partner_failed: ${subCmd}`
            );
            if (pcReply) replies.push(pcReply);
          } else {
            combinedActions.push("pc_tool_offline");
            replies.push("Desktop PC bridge is offline.");
          }
        } else if (sub.targetDevice === "ROBOT") {
          const outcome = await dispatchGeminiAction(sub);
          if (outcome.logTag) combinedActions.push(outcome.logTag);
          if (outcome.detail) replies.push(outcome.detail);
        } else {
          const subGoal = String(sub.params?.rawGoal || originalGoal);
          const subTurn: GeminiVoiceTurnResponse = {
            ...initialTurn,
            action: { type: sub.type, params: sub.params || {} },
            tasks: [sub],
            targetDevice: "PHONE",
          };
          const phoneSub = await runSmartAgentWithArtemis(
            subTurn,
            subGoal,
            mobileCtx,
            apiKey,
            false
          );
          combinedActions.push(...phoneSub.executedActions);
          if (phoneSub.finalReply) replies.push(phoneSub.finalReply);
        }
      }
      const combinedReply =
        sanitizeForSpeech(replies.join(" ")) || "Finished cross-device tasks.";
      await speakIfNeeded(combinedReply, EmotionId.HAPPY);
      return {
        finalReply: combinedReply,
        finalEmotion: EmotionId.HAPPY,
        executedActions: combinedActions,
      };
    }

    if (classification.tier === "T0") {
      if (classification.plan.intentKind === "VOLUME") {
        const volReply = await applyT0VolumePlan(classification.plan);
        await speakIfNeeded(volReply, EmotionId.HAPPY);
        return {
          finalReply: volReply,
          finalEmotion: EmotionId.HAPPY,
          executedActions: [`volume_${classification.plan.volumeAction?.direction ?? "up"}`],
        };
      }
      const t0Action = classification.plan.action ?? initialTurn.action;
      if (
        t0Action &&
        (t0Action.type === "TORCH" ||
          t0Action.type === "RINGER" ||
          t0Action.type === "ALARM" ||
          t0Action.type === "TIMER" ||
          t0Action.type === "CALL" ||
          t0Action.type === "NAVIGATE" ||
          t0Action.type === "MEDIA" ||
          t0Action.type === "OPEN_APP")
      ) {
        const t0Res = await executeT0DirectIntent(classification.plan, mobilePartnerBridge);
        if (t0Res.needsPermission) {
          void get().requestAppPermission(t0Res.needsPermission);
        }
        const reply =
          sanitizeForSpeech(t0Res.spokenReply || initialTurn.spokenReply) || "Done.";
        const emotion = t0Res.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS;
        await speakIfNeeded(reply, emotion);
        return {
          finalReply: reply,
          finalEmotion: emotion,
          executedActions: t0Res.executedActions,
        };
      }
      if (t0Action && t0Action.type !== "NONE") {
        const outcome = await dispatchGeminiAction(t0Action);
        if (outcome.needsPermission) {
          void get().requestAppPermission(outcome.needsPermission);
        }
        const reply =
          sanitizeForSpeech(
            outcome.ok
              ? outcome.detail || initialTurn.spokenReply || "Done."
              : outcome.detail || "I couldn't complete that action."
          ) || "Done.";
        const emotion = outcome.ok ? EmotionId.HAPPY : EmotionId.CURIOUS;
        await speakIfNeeded(reply, emotion);
        return {
          finalReply: reply,
          finalEmotion: emotion,
          executedActions: outcome.logTag ? [outcome.logTag] : [],
        };
      }
    }

    if (classification.tier === "T1") {
      if (mobileTaskInFlight) {
        return {
          finalReply: "I am still finishing the previous task. Please wait a moment.",
          finalEmotion: EmotionId.FOCUSED,
          executedActions: [],
        };
      }
      mobileTaskInFlight = true;
      await mobilePartnerBridge.setBackgroundKeepAlive(true);
      let t1Actions: string[] = [];
      let escalated = false;
      try {
        const t1Res = await executeT1FastPath(
          classification.plan,
          originalGoal,
          mobileCtx,
          apiKey,
          { bridge: mobilePartnerBridge }
        );
        t1Actions = t1Res.executedActions;
        if (t1Res.needsPermission === "ACCESSIBILITY") {
          void get().requestAppPermission("ACCESSIBILITY");
        }
        if (t1Res.status !== "ESCALATE") {
          const reply = sanitizeForSpeech(t1Res.spokenReply) || "Done.";
          const emotion = t1Res.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS;
          await speakIfNeeded(reply, emotion);
          return {
            finalReply: reply,
            finalEmotion: emotion,
            executedActions: t1Actions,
          };
        }
        escalated = true;
      } finally {
        mobileTaskInFlight = false;
        if (!escalated) {
          const keepWakeAlive =
            mobilePartnerBridge.isNative() &&
            get().hardwareSettings.wakeWordEnabled &&
            (get().hardwareSettings.phoneMicWakeEnabled ?? true) &&
            get().permissions.microphone;
          if (robotConnection.getState() !== "AGENTIC_ONLINE" && !keepWakeAlive) {
            await mobilePartnerBridge.setBackgroundKeepAlive(false);
          }
        }
      }

      // Escalate to Artemis (T2) only when T1 deterministic + 1-shot index picker did not finish
      if (apiKey) {
        mobileTaskInFlight = true;
        try {
          const artemisRes = await runArtemisMobileAgent(
            initialTurn,
            originalGoal,
            mobileCtx,
            apiKey
          );
          if (artemisRes.needsPermission === "ACCESSIBILITY") {
            void get().requestAppPermission("ACCESSIBILITY");
          }
          const emotionId =
            artemisRes.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS;
          const reply =
            sanitizeForSpeech(artemisRes.spokenReply) ||
            (artemisRes.status === "DONE"
              ? "Done."
              : "I couldn't verify that task finished on your phone.");
          await speakIfNeeded(reply, emotionId);
          return {
            finalReply: reply,
            finalEmotion: emotionId,
            executedActions: [...t1Actions, ...artemisRes.executedActions],
          };
        } finally {
          mobileTaskInFlight = false;
          const keepWakeAlive =
            mobilePartnerBridge.isNative() &&
            get().hardwareSettings.wakeWordEnabled &&
            (get().hardwareSettings.phoneMicWakeEnabled ?? true) &&
            get().permissions.microphone;
          if (robotConnection.getState() !== "AGENTIC_ONLINE" && !keepWakeAlive) {
            await mobilePartnerBridge.setBackgroundKeepAlive(false);
          }
        }
      }

      const fallbackReply = "I opened it for you, but couldn't verify completion automatically.";
      await speakIfNeeded(fallbackReply, EmotionId.CURIOUS);
      return {
        finalReply: fallbackReply,
        finalEmotion: EmotionId.CURIOUS,
        executedActions: t1Actions,
      };
    }

    const plannedTasks = initialTurn.tasks?.length ? initialTurn.tasks : [];
    const hasDesktopTask = plannedTasks.some(
      (t) =>
        t.targetDevice === "DESKTOP" ||
        t.type === "DESKTOP_TOOL" ||
        t.type === "RUN_PC_SCRIPT"
    );
    const primaryType = initialTurn.action?.type || "NONE";

    if (
      !hasDesktopTask &&
      apiKey &&
      (classification.tier === "T2" ||
        shouldUseArtemisMobileEngine(originalGoal, primaryType, initialTurn.targetDevice))
    ) {
      if (mobileTaskInFlight) {
        return {
          finalReply: "I am still finishing the previous task. Please wait a moment.",
          finalEmotion: EmotionId.FOCUSED,
          executedActions: [],
        };
      }
      mobileTaskInFlight = true;
      await mobilePartnerBridge.setBackgroundKeepAlive(true);
      try {
        const artemisRes = await runArtemisMobileAgent(
          initialTurn,
          originalGoal,
          mobileCtx,
          apiKey
        );
        if (artemisRes.needsPermission === "ACCESSIBILITY") {
          void get().requestAppPermission("ACCESSIBILITY");
        }
        const emotionId =
          artemisRes.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS;
        const reply =
          sanitizeForSpeech(artemisRes.spokenReply) ||
          (artemisRes.status === "DONE"
            ? "Done."
            : "I couldn't verify that task finished on your phone.");
        if (speakAudioToRobot) {
          await speakReplyAcrossOutputs(reply, emotionId);
        }
        return {
          finalReply: reply,
          finalEmotion: emotionId,
          executedActions: artemisRes.executedActions,
        };
      } finally {
        mobileTaskInFlight = false;
        const keepWakeAlive =
          mobilePartnerBridge.isNative() &&
          get().hardwareSettings.wakeWordEnabled &&
          (get().hardwareSettings.phoneMicWakeEnabled ?? true) &&
          get().permissions.microphone;
        if (robotConnection.getState() !== "AGENTIC_ONLINE" && !keepWakeAlive) {
          await mobilePartnerBridge.setBackgroundKeepAlive(false);
        }
      }
    }

    return await runMobileMultiStepAgent(
      initialTurn,
      originalGoal,
      mobileCtx,
      apiKey,
      speakAudioToRobot
    );
  };

  const runMobileMultiStepAgent = async (
    initialTurn: GeminiVoiceTurnResponse,
    originalGoal: string,
    mobileCtx: GeminiContextSnapshot,
    apiKey: string,
    speakAudioToRobot: boolean
  ): Promise<{ finalReply: string; finalEmotion: EmotionId; executedActions: string[] }> => {
    const executedActions: string[] = [];
    if (mobileTaskInFlight) {
      return {
        finalReply: "I am still finishing the previous task. Please wait a moment.",
        finalEmotion: EmotionId.FOCUSED,
        executedActions,
      };
    }

    mobileTaskInFlight = true;
    await mobilePartnerBridge.setBackgroundKeepAlive(true);
    const trace: string[] = [];
    const mobileLoopDetector = new MobileLoopDetector();
    const initialSplit = splitTasksAndSpeechResponse(initialTurn);
    const plannedQueue: GeminiTargetedTask[] =
      initialSplit.tasks.length > 1 ? initialSplit.tasks.slice(1) : [];
    let currentTurn: GeminiVoiceTurnResponse =
      initialSplit.tasks.length > 0 && initialTurn.action.type === "NONE"
        ? { ...initialTurn, action: initialSplit.tasks[0]! }
        : initialTurn;
    let finalReply = sanitizeForSpeech(initialTurn.spokenReply);
    let finalEmotion = initialTurn.emotion;

    try {
      for (let step = 0; step < MAX_MOBILE_AGENT_STEPS; step++) {
        const stepSplit = splitTasksAndSpeechResponse(currentTurn);
        if (currentTurn.action.type === "NONE") {
          if (plannedQueue.length > 0) {
            const nextQueued = plannedQueue.shift()!;
            currentTurn = {
              ...currentTurn,
              action: { type: nextQueued.type, params: nextQueued.params },
              continueLoop: plannedQueue.length > 0,
            };
          } else {
            finalReply = stepSplit.speechText || finalReply;
            finalEmotion = currentTurn.emotion;
            break;
          }
        }

        const autoContinueGoal = goalNeedsInAppContinuation(
          originalGoal,
          currentTurn.action.type,
          currentTurn.action.params || {}
        );
        const wantsMoreSteps =
          (Boolean(currentTurn.continueLoop) || plannedQueue.length > 0 || autoContinueGoal) &&
          step < MAX_MOBILE_AGENT_STEPS - 1;

        // PetBotForegroundService keep-alive is active; dispatch and verify real UI outcome BEFORE speaking.
        const outcome = await dispatchGeminiAction(currentTurn.action);
        if (outcome.needsPermission) {
          void mobilePartnerBridge.requestPermission(outcome.needsPermission);
        }
        if (outcome.logTag) executedActions.push(outcome.logTag);

        const uiNavAction =
          currentTurn.action.type === "OPEN_APP" ||
          currentTurn.action.type === "PLAY_MEDIA" ||
          currentTurn.action.type === "SEARCH_WEB" ||
          currentTurn.action.type === "CLICK_ELEMENT" ||
          currentTurn.action.type === "SET_TEXT" ||
          currentTurn.action.type === "SCROLL" ||
          currentTurn.action.type === "GLOBAL_NAV";

        let settleObs = "";
        if (wantsMoreSteps && outcome.ok && uiNavAction) {
          const settled = await mobilePartnerBridge.waitForScreenSettle(
            expectedPkgForAction(currentTurn.action),
            2200
          );
          if (
            currentTurn.action.type === "PLAY_MEDIA" ||
            currentTurn.action.type === "SEARCH_WEB" ||
            currentTurn.action.type === "OPEN_APP"
          ) {
            // Brief settle for async RecyclerView / YouTube feed cards to populate
            await new Promise((r) => setTimeout(r, 550));
          } else {
            await new Promise((r) => setTimeout(r, 300));
          }

          const perms = await mobilePartnerBridge.checkPermissions();
          if (perms.accessibilityService || !mobilePartnerBridge.isNative()) {
            try {
              let tree = await mobilePartnerBridge.dumpAccessibilityTree();
              const isMediaOrLaunch =
                currentTurn.action.type === "PLAY_MEDIA" ||
                currentTurn.action.type === "SEARCH_WEB" ||
                currentTurn.action.type === "OPEN_APP";
              if (isMediaOrLaunch) {
                for (let waitAttempt = 0; waitAttempt < 2; waitAttempt++) {
                  const labeledCount = (tree.interactiveElements || []).filter(
                    (el) => Boolean((el.text || "").trim() || (el.contentDescription || "").trim())
                  ).length;
                  if (labeledCount >= 5) break;
                  await new Promise((r) => setTimeout(r, 650));
                  tree = await mobilePartnerBridge.dumpAccessibilityTree();
                }
              }
              settleObs = formatAccessibilitySummary(tree);
            } catch {
              settleObs = `settledPackage=${settled.packageName}`;
            }
          } else if (autoContinueGoal) {
            void mobilePartnerBridge.requestPermission("ACCESSIBILITY");
            finalReply = sanitizeForSpeech(
              `I opened the app for you, but Lobo Screen Control is off in Accessibility settings so I cannot tap to finish.`
            );
            finalEmotion = EmotionId.CURIOUS;
            break;
          } else {
            settleObs = `settled=${settled.settled}, package=${settled.packageName}`;
          }
        }

        trace.push(
          `[Step ${step + 1}] action=${currentTurn.action.type}(${JSON.stringify(currentTurn.action.params)}) -> ok=${outcome.ok}; detail=${outcome.detail || "executed"}; ${settleObs}`.trim()
        );

        const loopVerdict = mobileLoopDetector.record(
          currentTurn.action.type,
          currentTurn.action.params,
          outcome.ok,
          outcome.detail
        );
        if (loopVerdict === "STOP") {
          finalReply = sanitizeForSpeech(
            outcome.detail || "I tried that action twice on your phone without success."
          );
          finalEmotion = EmotionId.CURIOUS;
          break;
        }
        if (loopVerdict === "NUDGE") {
          trace.push(
            `[LOOP_RECOVERY_ALERT] Action ${currentTurn.action.type} stalled or failed; pivot to scrolling, clicking an alternate visible nodeId/textMatch, or report failure honestly.`
          );
        }

        // Stop immediately on missing permissions or explicit user clarification request
        if (
          outcome.needsPermission ||
          currentTurn.action.type === "ASK_CLARIFICATION" ||
          (!wantsMoreSteps && !outcome.ok)
        ) {
          finalReply = sanitizeForSpeech(
            outcome.detail || "I couldn't complete that action on your phone."
          );
          finalEmotion = EmotionId.CURIOUS;
          break;
        }

        if (!wantsMoreSteps) {
          finalReply = sanitizeForSpeech(
            stepSplit.speechText || outcome.detail || currentTurn.spokenReply
          );
          finalEmotion = currentTurn.emotion;
          break;
        }

        if (plannedQueue.length > 0 && outcome.ok) {
          const nextQueued = plannedQueue.shift()!;
          currentTurn = {
            ...currentTurn,
            action: { type: nextQueued.type, params: nextQueued.params },
            continueLoop: plannedQueue.length > 0 || autoContinueGoal,
          };
          continue;
        }

        if (!apiKey) {
          finalReply = outcome.ok
            ? sanitizeForSpeech(stepSplit.speechText || outcome.detail || currentTurn.spokenReply)
            : sanitizeForSpeech(outcome.detail || "I couldn't complete that action on your phone.");
          if (!outcome.ok) finalEmotion = EmotionId.CURIOUS;
          break;
        }

        const nextTurn = await runGeminiFollowUpStep(
          originalGoal,
          initialTurn.predictedOutcome,
          trace,
          mobileCtx,
          apiKey
        );
        if (!nextTurn) {
          finalReply = sanitizeForSpeech(stepSplit.speechText || outcome.detail || currentTurn.spokenReply);
          break;
        }
        currentTurn = nextTurn;
      }

      if (!shouldSkipDuplicateSpeech(finalReply)) {
        if (speakAudioToRobot && robotConnection.isConnected()) {
          const replyPcm = await synthesizeReplyToPcm16(finalReply);
          if (replyPcm.byteLength > 0) {
            await robotConnection.streamAudioResponsePcm(replyPcm, finalEmotion);
          } else {
            await mobilePartnerBridge.speakOutLoud(finalReply, getLocaleForLanguage(readStoredLanguage()));
          }
        } else {
          await mobilePartnerBridge.speakOutLoud(finalReply, getLocaleForLanguage(readStoredLanguage()));
        }
      }
      return { finalReply, finalEmotion, executedActions };
    } finally {
      mobileTaskInFlight = false;
      const keepWakeAlive =
        mobilePartnerBridge.isNative() &&
        get().hardwareSettings.wakeWordEnabled &&
        (get().hardwareSettings.phoneMicWakeEnabled ?? true) &&
        get().permissions.microphone;
      if (robotConnection.getState() !== "AGENTIC_ONLINE" && !keepWakeAlive) {
        await mobilePartnerBridge.setBackgroundKeepAlive(false);
      }
    }
  };

  let lastSpokenKey = "";
  let lastSpokenMs = 0;
  const shouldSkipDuplicateSpeech = (text: string): boolean => {
    const norm = text.trim().toLowerCase().replace(/\s+/g, " ");
    if (!norm) return true;
    const now = Date.now();
    if (norm === lastSpokenKey && now - lastSpokenMs < 4000) {
      return true;
    }
    lastSpokenKey = norm;
    lastSpokenMs = now;
    return false;
  };

  const speakReplyAcrossOutputs = async (text: string, emotionId: EmotionId): Promise<void> => {
    const cleanReply = sanitizeForSpeech(text);
    if (!cleanReply || shouldSkipDuplicateSpeech(cleanReply)) return;
    const pauseMs = Math.min(9000, Math.max(2000, cleanReply.length * 75));
    if (robotConnection.isConnected()) {
      const pcm = await synthesizeReplyToPcm16(cleanReply);
      if (pcm.byteLength > 0) {
        void mobilePartnerBridge.pausePhoneMicWake(pauseMs);
        const streamed = await robotConnection.streamAudioResponsePcm(pcm, emotionId);
        if (streamed) return;
      }
    }
    void mobilePartnerBridge.pausePhoneMicWake(pauseMs);
    await mobilePartnerBridge.speakOutLoud(cleanReply, getLocaleForLanguage(readStoredLanguage()));
  };

  const uint8ToBase64Local = (bytes: Uint8Array): string => {
    let bin = "";
    const chunk = 0x2000;
    for (let i = 0; i < bytes.byteLength; i += chunk) {
      const slice = bytes.subarray(i, Math.min(i + chunk, bytes.byteLength));
      bin += String.fromCharCode(...slice);
    }
    return btoa(bin);
  };

  const base64ToUint8ArrayLocal = (b64: string): Uint8Array => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  };

  let mobileConvUntilMs = 0;
  let voiceTurnQueue: Promise<void> = Promise.resolve();
  let wakeEpoch = 0;
  let idleWakeInFlight = false;
  let pendingIdleWakeRunner: (() => Promise<void>) | null = null;
  let lastHandledCmdNorm = "";
  let lastHandledCmdMs = 0;
  let lastWakeAckMs = 0;
  let cloudGatewayCooldownUntilMs = 0;

  const isDuplicateVoiceCommand = (rawCommand: string): boolean => {
    const norm = rawCommand.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    if (!norm) return false;
    const now = Date.now();
    if (norm === lastHandledCmdNorm && now - lastHandledCmdMs < 3500) {
      return true;
    }
    lastHandledCmdNorm = norm;
    lastHandledCmdMs = now;
    return false;
  };

  const triggerSilentMobileWakeOnLobo = async (): Promise<void> => {
    mobileConvUntilMs = Date.now() + 15000;
    wakeEpoch++;
    await mobilePartnerBridge.setPhoneCommandMode(true, 6000);
    if (robotConnection.isConnected() && Date.now() - lastWakeAckMs >= 1800) {
      lastWakeAckMs = Date.now();
      await robotConnection.sendHarnessRpcRequest({
        callId: `wake_host_${Date.now()}`,
        method: "voice.listen_start",
        params: { silenceGapMs: 6000, navigate: true, useHostMic: true },
      });
    }
  };

  const enqueuePhoneMicCommand = (cmdText: string) => {
    const clean = cmdText.trim();
    if (!clean || isDuplicateVoiceCommand(clean)) return;
    mobileConvUntilMs = Date.now() + 12000;
    wakeEpoch++;
    voiceTurnQueue = voiceTurnQueue
      .catch(() => {})
      .then(async () => {
        if (robotConnection.isConnected()) {
          void robotConnection.sendHarnessRpcRequest({
            callId: `vstate_think_${Date.now()}`,
            method: "voice.state",
            params: { state: "THINKING", detail: "Thinking..." },
          });
        }
        await get().executeVoiceCommand(clean);
        mobileConvUntilMs = Date.now() + 10000;
      });
  };

  mobilePartnerBridge.onPhoneMicUtterance((evt) => {
    const s = get();
    const hw = s.hardwareSettings;
    if ((hw.micSource ?? "HOST") === "ROBOT") {
      return;
    }
    if (!evt.isCommand && (!hw.wakeWordEnabled || s.wakeMode !== "VOICE_ACTIVITY" || hw.phoneMicWakeEnabled === false)) {
      return;
    }

    void (async () => {
      try {
        const pcmBytes = base64ToUint8ArrayLocal(evt.base64Pcm);
        if (pcmBytes.byteLength < 640) return;
        const wavBytes = encodePcm16ToWavBytes(pcmBytes, evt.sampleRate || 16000);
        await ensureCredentialsHydrated();
        const convActiveNow = evt.isCommand || Date.now() <= mobileConvUntilMs;

        // Priority 1: Same-Wi-Fi PC LAN Whisper STT (fast, offline, zero cloud tokens)
        const desktopEpNow = robotConnection.getDesktopHarnessEndpoint();
        if (desktopEpNow.connected && desktopEpNow.host) {
          const lanStt = await transcribeWithPcLanStt(
            desktopEpNow.host,
            wavBytes,
            convActiveNow,
            evt.isCommand ? 2600 : 1400
          );
          if (lanStt && lanStt.ok) {
            const sttWake = matchMobileWakeAndExtract(lanStt.transcript, convActiveNow);
            const isStopNow = lanStt.isStop || sttWake.isStop;
            const wakeMatchedNow = evt.isCommand || lanStt.wakeMatched || sttWake.matched;
            const cmdNow = (
              sttWake.commandText ||
              (evt.isCommand ? lanStt.transcript : lanStt.commandText)
            ).trim();
            if (isStopNow) {
              mobileConvUntilMs = 0;
              wakeEpoch++;
              await mobilePartnerBridge.setPhoneCommandMode(false);
              await robotConnection.interruptPlayback(false);
              return;
            }
            if (!wakeMatchedNow) {
              return;
            }
            if (!cmdNow) {
              await triggerSilentMobileWakeOnLobo();
              return;
            }
            enqueuePhoneMicCommand(cmdNow);
            return;
          }
        }

        // Priority 2: Configured NVIDIA / Gemini transcription (wake-only check unless in command mode)
        const curState = get();
        const nvidiaKey = curState.nvidiaApiKey.trim();
        const geminiKey = curState.geminiApiKey.trim();
        const fastCtx: GeminiContextSnapshot = {
          habits: [],
          widgets: [],
          persona: curState.subscription.voicePersona,
          automations: [],
          capabilities: {
            nativeAndroid: mobilePartnerBridge.isNative(),
            robotConnected:
              robotConnection.isConnected() || robotConnection.isDesktopHarnessConnected(),
          },
        };
        let turn: GeminiVoiceTurnResponse | null = null;
        if (nvidiaKey) {
          try {
            turn = await processVoiceWavWithGemini(wavBytes, fastCtx, nvidiaKey, !evt.isCommand);
          } catch {
            if (geminiKey) {
              try {
                turn = await processVoiceWavWithGemini(wavBytes, fastCtx, geminiKey, !evt.isCommand);
              } catch {
                // fall through to PC relay if connected
              }
            }
          }
        } else if (geminiKey) {
          try {
            turn = await processVoiceWavWithGemini(wavBytes, fastCtx, geminiKey, !evt.isCommand);
          } catch {
            // fall through to PC relay if connected
          }
        }

        if (turn && turn.usedGemini) {
          const transcript = (turn.transcript || "").trim();
          const wakeCheck = matchMobileWakeAndExtract(transcript, convActiveNow);
          if (wakeCheck.isStop) {
            mobileConvUntilMs = 0;
            wakeEpoch++;
            await mobilePartnerBridge.setPhoneCommandMode(false);
            await robotConnection.interruptPlayback(false);
            return;
          }
          if (!evt.isCommand && !wakeCheck.matched) {
            return;
          }
          const cmdNow = (
            wakeCheck.commandText ||
            (evt.isCommand ? transcript : "")
          ).trim();
          if (!cmdNow) {
            await triggerSilentMobileWakeOnLobo();
            return;
          }
          enqueuePhoneMicCommand(cmdNow);
          return;
        }

        // Priority 3: Connected PC Relay when mobile keys are absent/failed
        if (robotConnection.isDesktopHarnessConnected()) {
          const rpcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
            "voice_audio_turn",
            {
              wavBase64: uint8ToBase64Local(wavBytes),
              source: "phone_mic",
              conversationActive: convActiveNow,
            },
            20000
          );
          const resObj = (rpcRes.result || {}) as Record<string, any>;
          const transcript = String(resObj["transcript"] || "").trim();
          const wakeCheck = matchMobileWakeAndExtract(transcript, convActiveNow);
          const isStop = Boolean(resObj["isStop"]) || wakeCheck.isStop;
          const wakeMatched = evt.isCommand || Boolean(resObj["wakeMatched"]) || wakeCheck.matched;
          const cmdNow = (
            wakeCheck.commandText ||
            String(resObj["commandText"] || (evt.isCommand ? transcript : ""))
          ).trim();
          if (isStop) {
            mobileConvUntilMs = 0;
            wakeEpoch++;
            await mobilePartnerBridge.setPhoneCommandMode(false);
            await robotConnection.interruptPlayback(false);
            return;
          }
          if (!wakeMatched) {
            return;
          }
          if (!cmdNow || Boolean(resObj["wakeOnly"])) {
            await triggerSilentMobileWakeOnLobo();
            return;
          }
          enqueuePhoneMicCommand(cmdNow);
        }
      } catch {
        // Keep background wake silent on transient audio/network errors.
      }
    })();
  });

  mobilePartnerBridge.onPhoneCommandEnded(() => {
    mobileConvUntilMs = 0;
    if (robotConnection.isConnected()) {
      void robotConnection.sendHarnessRpcRequest({
        callId: `vstate_idle_${Date.now()}`,
        method: "voice.state",
        params: { state: "IDLE", detail: "" },
      });
    }
  });

  mobilePartnerBridge.onPhoneWakeEvent((evt) => {
    const hw = get().hardwareSettings;
    if (
      (hw.micSource ?? "HOST") === "ROBOT" ||
      get().wakeMode !== "VOICE_ACTIVITY" ||
      !hw.wakeWordEnabled ||
      !(hw.phoneMicWakeEnabled ?? true)
    ) {
      return;
    }
    if (evt.type === "error") {
      if (evt.error) {
        set({ lastVoiceStatus: evt.error });
      }
      return;
    }
    if (evt.type === "wake_partial") {
      void triggerSilentMobileWakeOnLobo();
      return;
    }
    const transcript = evt.transcript.trim();
    if (!transcript) return;
    const convActive = Date.now() <= mobileConvUntilMs;
    const wake = matchMobileWakeAndExtract(transcript, convActive);
    if (wake.isStop) {
      mobileConvUntilMs = 0;
      wakeEpoch++;
      void mobilePartnerBridge.setPhoneCommandMode(false);
      void robotConnection.interruptPlayback(false);
      return;
    }
    if (!wake.matched) {
      return;
    }
    mobileConvUntilMs = Date.now() + 15000;
    wakeEpoch++;
    if (wake.wakeOnly) {
      void triggerSilentMobileWakeOnLobo();
      return;
    }
    const cmdText = wake.commandText.trim();
    if (!cmdText || isDuplicateVoiceCommand(cmdText)) return;
    enqueuePhoneMicCommand(cmdText);
  });

  robotConnection.onUdpCommandEnded((reason) => {
    if (reason === "timeout") {
      mobileConvUntilMs = 0;
      const curStatus = get().lastVoiceStatus || "";
      if (curStatus.includes("listening") || curStatus.includes("Listening")) {
        set({ lastVoiceStatus: 'Listening timed out — say "Hey Max" anytime.' });
      }
      if (robotConnection.isConnected()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `vstate_idle_${Date.now()}`,
          method: "voice.state",
          params: { state: "IDLE", detail: "" },
        });
      }
    } else if (reason === "flushed") {
      set({ lastVoiceStatus: "Captured 6s audio — thinking..." });
      if (robotConnection.isConnected()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `vstate_think_${Date.now()}`,
          method: "voice.state",
          params: { state: "THINKING", detail: "Thinking..." },
        });
      }
    }
  });

  robotConnection.onVoiceUtterance((wavBytes, pcmBytes, source = "ws_ptt", meta) => {
    const isWakeSnapshot = Boolean(meta?.isWakeSnapshot);
    const convActiveNow = Date.now() <= mobileConvUntilMs;
    if (isWakeSnapshot && convActiveNow) {
      return;
    }
    const isIdleWakeProbe = source === "udp" && !convActiveNow;
    const myEpoch = wakeEpoch;

    const runTurn = async () => {
        if (isIdleWakeProbe && (Date.now() <= mobileConvUntilMs || wakeEpoch !== myEpoch)) {
          return;
        }
        if (!isIdleWakeProbe) {
          const durationSec = (pcmBytes.byteLength / 32000).toFixed(1);
          const sizeKb = Math.max(1, Math.round(wavBytes.byteLength / 1024));
          set({
            lastVoiceStatus: `Processing ${durationSec}s ${source === "udp" ? "UDP" : "PTT"} audio (${sizeKb} KB)...`,
          });
        }

        try {
          const buildFastWakeCtx = (): GeminiContextSnapshot => ({
            habits: [],
            widgets: [],
            persona: get().subscription.voicePersona,
            automations: [],
            capabilities: {
              nativeAndroid: mobilePartnerBridge.isNative(),
              robotConnected:
                robotConnection.isConnected() || robotConnection.isDesktopHarnessConnected(),
            },
          });
          await ensureCredentialsHydrated();
          const initialCtx = isIdleWakeProbe
            ? buildFastWakeCtx()
            : await buildMobileGeminiContext();
          const nvidiaKey = get().nvidiaApiKey.trim();
          const geminiKey = get().geminiApiKey.trim();
          let activeKey = nvidiaKey || geminiKey;

          // Sub-350ms LAN PC Whisper STT offload whenever PC is linked on the same Wi-Fi (800ms fast failover)
          const desktopEpNow = robotConnection.getDesktopHarnessEndpoint();
          if (desktopEpNow.connected && desktopEpNow.host) {
            const lanStt = await transcribeWithPcLanStt(
              desktopEpNow.host,
              wavBytes,
              convActiveNow,
              800
            );
            if (isIdleWakeProbe && (Date.now() <= mobileConvUntilMs || wakeEpoch !== myEpoch)) {
              return;
            }
            if (lanStt && lanStt.ok) {
              const sttWake = matchMobileWakeAndExtract(lanStt.transcript, convActiveNow);
              const isStopNow = lanStt.isStop || sttWake.isStop;
              const wakeMatchedNow = lanStt.wakeMatched || sttWake.matched;
              const cmdNow = (sttWake.commandText || lanStt.commandText).trim();
              const wakeOnlyNow = wakeMatchedNow && !cmdNow;

              if (isStopNow) {
                await robotConnection.interruptPlayback(false);
                mobileConvUntilMs = 0;
                wakeEpoch++;
                set({ lastVoiceTranscript: lanStt.transcript, lastVoiceStatus: "Stopped speaking." });
                return;
              }
              if (source === "udp" && !wakeMatchedNow) {
                if (!isIdleWakeProbe) {
                  mobileConvUntilMs = 0;
                  if (robotConnection.isConnected()) {
                    void robotConnection.sendHarnessRpcRequest({
                      callId: `vstate_ign_${Date.now()}`,
                      method: "voice.state",
                      params: { state: "IDLE", detail: "" },
                    });
                  }
                  set({
                    lastVoiceStatus: lanStt.transcript
                      ? `Ignored ambient: "${lanStt.transcript.slice(0, 48)}"`
                      : "Ambient sound ignored.",
                  });
                }
                return;
              }
              mobileConvUntilMs = Date.now() + 15000;
              wakeEpoch++;
              if (wakeOnlyNow) {
                set({
                  lastVoiceTranscript: lanStt.transcript,
                  lastVoiceStatus: "Lobo listening (6.0s) — speak now...",
                });
                await Promise.all([
                  robotConnection.setMobileUdpCommandMode(true, 6000, 6000, isWakeSnapshot),
                  robotConnection.sendHarnessRpcRequest({
                    callId: `wake_${Date.now()}`,
                    method: "voice.listen_start",
                    params: { silenceGapMs: 6000, navigate: true, useHostMic: false },
                  }),
                ]);
                return;
              }
              if (cmdNow) {
                if (isDuplicateVoiceCommand(cmdNow)) return;
                set({
                  lastVoiceTranscript: cmdNow,
                  lastVoiceStatus: `PC LAN STT (${Math.round(lanStt.latencyMs ?? 0)}ms): "${cmdNow}"`,
                });
                const cmdRes = await get().executeVoiceCommand(cmdNow);
                set({
                  lastVoiceTranscript: cmdNow,
                  lastVoiceStatus:
                    cmdRes.actions.length > 0
                      ? `Done: ${cmdRes.actions[cmdRes.actions.length - 1]}`
                      : `Replied: "${cmdRes.spokenText.slice(0, 56)}"`,
                });
                return;
              }
            }
          }

          let turn: GeminiVoiceTurnResponse | null = null;
          if (nvidiaKey) {
            try {
              turn = await processVoiceWavWithGemini(wavBytes, initialCtx, nvidiaKey, isIdleWakeProbe);
              activeKey = nvidiaKey;
            } catch (nvErr) {
              if (geminiKey) {
                try {
                  turn = await processVoiceWavWithGemini(wavBytes, initialCtx, geminiKey, isIdleWakeProbe);
                  activeKey = geminiKey;
                } catch (gemErr) {
                  if (!robotConnection.isDesktopHarnessConnected()) {
                    throw gemErr;
                  }
                }
              } else {
                if (!robotConnection.isDesktopHarnessConnected()) {
                  throw nvErr;
                }
              }
            }
          } else if (geminiKey) {
            try {
              turn = await processVoiceWavWithGemini(wavBytes, initialCtx, geminiKey, isIdleWakeProbe);
              activeKey = geminiKey;
            } catch (err) {
              if (!robotConnection.isDesktopHarnessConnected()) {
                throw err;
              }
            }
          }

          if (isIdleWakeProbe && (Date.now() <= mobileConvUntilMs || wakeEpoch !== myEpoch)) {
            return;
          }

          // Seamless PC Relay Fallback when Mobile keys fail or are empty and PC Harness is linked
          const apiKey = activeKey;
          if ((!turn || !turn.usedGemini) && robotConnection.isDesktopHarnessConnected()) {
            const rpcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
              "voice_audio_turn",
              {
                wavBase64: uint8ToBase64Local(wavBytes),
                source,
                conversationActive: convActiveNow,
              },
              25000
            );
            const resObj = (rpcRes.result || {}) as Record<string, any>;
            const transcript = String(resObj["transcript"] || "").trim();
            const wakeMatched = Boolean(resObj["wakeMatched"]);
            const isStop = Boolean(resObj["isStop"]);
            const wakeOnly = Boolean(resObj["wakeOnly"]);
            const spokenReply = String(resObj["spokenReply"] || "").trim();
            if (isStop) {
              await robotConnection.interruptPlayback(false);
              mobileConvUntilMs = 0;
              wakeEpoch++;
              set({ lastVoiceTranscript: transcript, lastVoiceStatus: "Stopped speaking." });
              return;
            }
            if (source === "udp" && !wakeMatched) {
              if (!isIdleWakeProbe) {
                mobileConvUntilMs = 0;
                if (robotConnection.isConnected()) {
                  void robotConnection.sendHarnessRpcRequest({
                    callId: `vstate_ign_${Date.now()}`,
                    method: "voice.state",
                    params: { state: "IDLE", detail: "" },
                  });
                }
                set({
                  lastVoiceStatus: transcript
                    ? `Ignored ambient: "${transcript.slice(0, 48)}"`
                    : "Ambient sound ignored.",
                });
              }
              return;
            }
            mobileConvUntilMs = Date.now() + 15000;
            wakeEpoch++;
            if (wakeOnly) {
              set({
                lastVoiceTranscript: transcript,
                lastVoiceStatus: "Lobo listening (6.0s) — speak now...",
              });
              await Promise.all([
                robotConnection.setMobileUdpCommandMode(true, 6000, 6000, isWakeSnapshot),
                robotConnection.sendHarnessRpcRequest({
                  callId: `wake_${Date.now()}`,
                  method: "voice.listen_start",
                  params: { silenceGapMs: 6000, navigate: true },
                }),
              ]);
              return;
            }
            if (spokenReply) {
              mobileConvUntilMs = 0;
              const filteredSpeech = sanitizeForSpeech(String(resObj["speechText"] || spokenReply));
              set({
                lastVoiceTranscript: transcript,
                lastVoiceStatus: `[PC] "${filteredSpeech}"`,
              });
              await speakReplyAcrossOutputs(filteredSpeech, EmotionId.HAPPY);
              return;
            }
          }

          if (!turn) {
            const msg = "Please add your NVIDIA or Gemini API key in Voice settings to talk.";
            await speakReplyAcrossOutputs(msg, EmotionId.ALERT);
            throw new Error(msg);
          }

          const wakeCheck = matchMobileWakeAndExtract(
            turn.transcript || "",
            convActiveNow
          );
          if (wakeCheck.isStop) {
            await robotConnection.interruptPlayback(false);
            void robotConnection.setMobileUdpCommandMode(false);
            mobileConvUntilMs = 0;
            wakeEpoch++;
            set({
              lastVoiceTranscript: turn.transcript,
              lastVoiceStatus: "Stopped speaking.",
            });
            return;
          }

          if (source === "udp" && !wakeCheck.matched) {
            if (!isIdleWakeProbe) {
              mobileConvUntilMs = 0;
              if (robotConnection.isConnected()) {
                void robotConnection.sendHarnessRpcRequest({
                  callId: `vstate_ign_${Date.now()}`,
                  method: "voice.state",
                  params: { state: "IDLE", detail: "" },
                });
              }
              set({
                lastVoiceStatus: turn.transcript
                  ? `Ignored ambient: "${turn.transcript.slice(0, 48)}"`
                  : "Ambient sound ignored.",
              });
            }
            return;
          }

          mobileConvUntilMs = Date.now() + 15000;
          wakeEpoch++;

          if (wakeCheck.wakeOnly) {
            set({
              lastVoiceTranscript: turn.transcript,
              lastVoiceStatus: "Lobo listening (6.0s) — speak now...",
            });
            await Promise.all([
              robotConnection.setMobileUdpCommandMode(true, 6000, 6000, isWakeSnapshot),
              robotConnection.sendHarnessRpcRequest({
                callId: `wake_${Date.now()}`,
                method: "voice.listen_start",
                params: { silenceGapMs: 6000, navigate: true },
              }),
            ]);
            return;
          }

          // Escalate shallow audio-model plans (OPEN_APP/SEARCH_WEB/NONE on multi-word/in-app goals)
          // to the full 30B-Lightning / 550B-Ultra reasoning planner!
          const mobileCtx = isIdleWakeProbe ? await buildMobileGeminiContext() : initialCtx;
          const spokenGoal = (wakeCheck.commandText || turn.transcript || "").trim();
          const needsStrongPlanner =
            Boolean(apiKey) &&
            Boolean(spokenGoal) &&
            turn.modelUsed?.includes("omni") &&
            (isIdleWakeProbe ||
              turn.action.type === "OPEN_APP" ||
              turn.action.type === "SEARCH_WEB" ||
              (turn.action.type === "NONE" &&
                /\b(?:play|watch|stream|listen|open|launch|start|send|reply|message|check|read|call|dial|alarm|timer|remind|schedule|calendar|navigate|map|torch|flashlight|ring|silent|vibrate|mute|volume|scroll|click|tap|find|search|add|complete|save|widget|switch|note|habit|clean|organize|download|run|script|pc|desktop|laptop|computer)\b/i.test(
                  spokenGoal
                )));

          if (needsStrongPlanner) {
            try {
              const planned = await processTextWithGemini(spokenGoal, mobileCtx, apiKey);
              if (planned && planned.usedGemini) {
                turn = { ...planned, transcript: turn.transcript || spokenGoal };
              }
            } catch {
              // continue cleanly with available omni plan
            }
          }

          const rawCommandText = wakeCheck.commandText || turn.transcript || "";
          const wakeCoref = resolveCoreferences(rawCommandText, get().conversationTurns);
          if (wakeCoref.missingReferencePrompt) {
            const clarifyQ = sanitizeForSpeech(wakeCoref.missingReferencePrompt);
            recordConversationTurn(rawCommandText, rawCommandText, "clarify");
            mobileConvUntilMs = Date.now() + 12000;
            wakeEpoch++;
            await speakReplyAcrossOutputs(clarifyQ, EmotionId.CURIOUS);
            set({ lastVoiceTranscript: rawCommandText, lastVoiceStatus: clarifyQ });
            return;
          }
          const commandText = wakeCoref.resolved;
          const wakeClassifierCtx: TaskClassifierContext = {
            contextSummary: wakeCoref.contextSummary,
            ...(wakeCoref.hintedTarget ? { hintedTarget: wakeCoref.hintedTarget } : {}),
          };
          const wakeClass = classifyTask(commandText, turn, wakeClassifierCtx);
          const prefersDesktop =
            robotConnection.isDesktopHarnessConnected() &&
            wakeClass.plan.kind === "DESKTOP_DELEGATE";

          if (prefersDesktop) {
            const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
              "partner_agent_execute",
              { command: commandText },
              DESKTOP_AGENT_RPC_TIMEOUT_MS
            );
            const pcObj = (pcRes.result || {}) as Record<string, any>;
            const pcReply = String(pcObj["spokenConfirmation"] || pcRes.error || "").trim();
            if (pcRes.success && pcReply) {
              get().addHarnessLog({
                id: `log-pcvoice-${Date.now()}`,
                timestamp: Date.now(),
                title: `pc: ${commandText.slice(0, 48)}`,
                risk: "LOW",
                status: "EXECUTED",
                details: pcReply,
              });
              set({
                lastVoiceTranscript: turn.transcript,
                lastVoiceStatus: `[PC] "${pcReply}"`,
              });
              mobileConvUntilMs = 0;
              await speakReplyAcrossOutputs(pcReply, EmotionId.HAPPY);
              return;
            }
          }

          const loopOutcome = await runSmartAgentWithArtemis(
            turn,
            commandText,
            mobileCtx,
            apiKey,
            true,
            wakeClassifierCtx
          );
          recordConversationTurn(
            rawCommandText,
            commandText,
            loopOutcome.executedActions.includes("ask_clarification") ? "clarify" : "done",
            {
              ...(wakeCoref.hintedTarget
                ? { targetDevice: wakeCoref.hintedTarget.toUpperCase() }
                : {}),
              action: turn.action,
            }
          );
          const askedClarification =
            turn.action.type === "ASK_CLARIFICATION" ||
            loopOutcome.executedActions.includes("ask_clarification");
          mobileConvUntilMs = askedClarification ? Date.now() + 12000 : 0;
          if (askedClarification) {
            wakeEpoch++;
            void robotConnection.setMobileUdpCommandMode(true, 6000, 6000);
            if (robotConnection.isConnected()) {
              void robotConnection.sendHarnessRpcRequest({
                callId: `clarify_${Date.now()}`,
                method: "voice.listen_start",
                params: { silenceGapMs: 6000, navigate: true },
              });
            }
          }
          for (const tag of loopOutcome.executedActions) {
            get().addHarnessLog({
              id: `log-hwvoice-${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              timestamp: Date.now(),
              title: tag,
              risk: "LOW",
              status: tag.includes("failed") || tag.includes("missing") || tag.includes("denied") ? "DENIED" : "EXECUTED",
              details: turn.transcript,
            });
          }
          set({
            lastVoiceTranscript: turn.transcript,
            lastVoiceStatus: turn.modelUsed
              ? `[${turn.modelUsed}] "${loopOutcome.finalReply}"`
              : `Lobo: "${loopOutcome.finalReply}"`,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "Voice processing failed";
          if (!isIdleWakeProbe) {
            set({ lastVoiceStatus: errMsg });
          }
          if (!isIdleWakeProbe && robotConnection.isConnected()) {
            try {
              const shortErr = errMsg.includes("401") || errMsg.includes("403")
                ? "Please check your NVIDIA or Gemini API key in Voice settings."
                : "Sorry, the AI server could not be reached.";
              await speakReplyAcrossOutputs(shortErr, EmotionId.FOCUSED);
            } catch {
              // ignore secondary TTS failure
            }
          }
        }
    };

    if (isIdleWakeProbe) {
      pendingIdleWakeRunner = runTurn;
      if (!idleWakeInFlight) {
        idleWakeInFlight = true;
        void (async () => {
          try {
            while (pendingIdleWakeRunner) {
              const nextProbe = pendingIdleWakeRunner;
              pendingIdleWakeRunner = null;
              await nextProbe();
            }
          } finally {
            idleWakeInFlight = false;
          }
        })();
      }
    } else {
      voiceTurnQueue = voiceTurnQueue.catch(() => {}).then(runTurn);
    }
  });

  const initialWidget = BUILTIN_WIDGETS[0]!;
  const persistedHardwareRaw = loadStoredJson<HardwareSettings>("lobo_hw_settings_v1", {
    volumePct: 100,
    brightnessPct: 100,
    nightDimScheduleEnabled: true,
    vadSensitivity: 650,
    silenceReturnSec: 15,
    wakeWordEnabled: true,
    wakeWordPhrase: "Hey Max",
    phoneMicWakeEnabled: true,
    micSource: "HOST",
    sideDoubleTapAction: "AI_BRIEFING",
    diagnosticsOverlayEnabled: false,
  });
  const persistedWakeMode = loadStoredValue<"PUSH_TO_TALK" | "VOICE_ACTIVITY">(
    "lobo_wake_mode_v1",
    persistedHardwareRaw.wakeWordEnabled === false ? "PUSH_TO_TALK" : "VOICE_ACTIVITY"
  );
  const persistedHardware: HardwareSettings = {
    ...persistedHardwareRaw,
    wakeWordEnabled: persistedWakeMode === "VOICE_ACTIVITY",
    wakeWordPhrase: "Hey Max",
    phoneMicWakeEnabled: persistedHardwareRaw.phoneMicWakeEnabled ?? true,
    micSource: persistedHardwareRaw.micSource === "ROBOT" ? "ROBOT" : "HOST",
  };
  robotConnection.setHostMicOnly(persistedHardware.micSource !== "ROBOT");
  const persistedMirror = loadStoredJson<AndroidMirrorSettings>("lobo_mirror_settings_v1", {
    mirrorCalls: true,
    mirrorWhatsApp: true,
    mirrorCalendar: true,
    mirrorSlack: false,
  });
  const persistedWifi = loadStoredJson<WifiProvisionConfig>("lobo_wifi_prov_v1", {
    ssid: "Santosh",
    harnessHost: "",
    harnessPort: 8443,
  });
  const persistedNotes = loadStoredValue<string>(
    "lobo_quick_notes_v1",
    "• Review PR #42 for sub-millisecond protocol serialization\n• Stand up and stretch at 3:00 PM\n• Pet robot for 30s focus boost"
  );
  const persistedHabits = loadStoredValue<HabitItem[]>("lobo_habits_v1", [
    { id: "h-1", name: "Drink 2.5L Water", completed: true, streak: 8 },
    { id: "h-2", name: "15min Screen Break", completed: true, streak: 5 },
    { id: "h-3", name: "Posture Check", completed: false, streak: 12 },
    { id: "h-4", name: "Deep Work Sprint (45m)", completed: false, streak: 3 },
  ]);
  const initialSeededPlaceholder = true;
  void initialSeededPlaceholder;

  const todayDateKey = (): string => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  const DEFAULT_QUOTES_SEED: QuoteEntry[] = [
    { id: "q1", text: "Quiet minds hear the signals others miss.", author: "Aether Companion", tag: "MIND * CALM" },
    { id: "q2", text: "Build slowly, think clearly, stay curious.", author: "Workshop Note", tag: "FOCUS * FLOW" },
    { id: "q3", text: "Small sparks illuminate the darkest circuits.", author: "Unit 01", tag: "SPARK * AWAKE" },
    { id: "q4", text: "Stillness is where the next breakthrough begins.", author: "Studio Log", tag: "ZEN * IDLE" },
  ];

  const defaultWidgetPrefs: WidgetStudioPrefs = {
    clockStyle: "phosphor",
    clock24H: true,
    digitalTimerMode: false,
    analogPhysics: "silk",
    focusStyle: "chrono",
    focusTheme: "stealth",
    focusMotion: "smooth",
    focusMinutes: 25,
    focusRunning: false,
    focusIsBreak: false,
    focusRemainingSec: 25 * 60,
    focusTotalSec: 25 * 60,
    focusCycleIndex: 0,
    focusUpdatedAtMs: Date.now(),
    quoteAnim: "aether",
    quotePalette: "amber",
    quoteFont: "editorial",
    quoteCycleSec: 10,
    quoteIndex: 0,
    quotes: DEFAULT_QUOTES_SEED,
    quoteSwitchedAtMs: Date.now(),
    hydrationTargetMl: 3000,
    hydrationCupMl: 250,
    hydrationReminderMin: 45,
    hydrationDateKey: todayDateKey(),
    hydrationEntries: [
      { id: "h-init-1", ml: 250, timestamp: Date.now() - 10800000 },
      { id: "h-init-2", ml: 250, timestamp: Date.now() - 7200000 },
      { id: "h-init-3", ml: 250, timestamp: Date.now() - 3600000 },
      { id: "h-init-4", ml: 250, timestamp: Date.now() - 1800000 },
    ],
    hydrationLastDrinkMs: Date.now() - 1800000,
    hydrationReminderActive: false,
    telemetryStyle: "m_apex",
    aetherTheme: "cryo",
    mApexPalette: "m_carbon",
  };
  const persistedStudioRaw = loadStoredJson<Partial<WidgetStudioPrefs>>(
    "lobo_widget_studio_prefs_v1",
    defaultWidgetPrefs
  );
  const currentDay = todayDateKey();
  const hydrationRolledOver =
    persistedStudioRaw.hydrationDateKey && persistedStudioRaw.hydrationDateKey !== currentDay;
  const persistedWidgetPrefs: WidgetStudioPrefs = {
    ...defaultWidgetPrefs,
    ...persistedStudioRaw,
    quotes:
      Array.isArray(persistedStudioRaw.quotes) && persistedStudioRaw.quotes.length > 0
        ? persistedStudioRaw.quotes
        : DEFAULT_QUOTES_SEED,
    hydrationDateKey: currentDay,
    hydrationEntries: hydrationRolledOver
      ? []
      : Array.isArray(persistedStudioRaw.hydrationEntries)
        ? persistedStudioRaw.hydrationEntries
        : defaultWidgetPrefs.hydrationEntries,
    focusUpdatedAtMs: Date.now(),
    quoteSwitchedAtMs: Date.now(),
  };

  if (typeof window !== "undefined") {
    const winAny = window as unknown as Record<string, unknown>;
    if (!winAny["__loboStudioTickerStarted"]) {
      winAny["__loboStudioTickerStarted"] = true;
      let tickCounter = 0;
      setInterval(() => {
        tickCounter += 1;
        const st = get();
        const wp = st.widgetPrefs;
        const now = Date.now();
        let nextPrefs: WidgetStudioPrefs | null = null;

        if (wp.focusRunning) {
          if (wp.focusRemainingSec > 1) {
            nextPrefs = { ...(nextPrefs ?? wp), focusRemainingSec: wp.focusRemainingSec - 1, focusUpdatedAtMs: now };
          } else {
            const nextIsBreak = !wp.focusIsBreak;
            const nextDur = nextIsBreak ? 5 * 60 : wp.focusMinutes * 60;
            nextPrefs = {
              ...(nextPrefs ?? wp),
              focusIsBreak: nextIsBreak,
              focusRunning: false,
              focusTotalSec: nextDur,
              focusRemainingSec: nextDur,
              focusCycleIndex: wp.focusIsBreak ? wp.focusCycleIndex : (wp.focusCycleIndex + 1) % 4,
              focusUpdatedAtMs: now,
            };
          }
        }

        if (wp.quoteCycleSec > 0 && wp.quotes.length > 1) {
          if (now - wp.quoteSwitchedAtMs >= wp.quoteCycleSec * 1000) {
            const base = nextPrefs ?? wp;
            nextPrefs = {
              ...base,
              quoteIndex: (base.quoteIndex + 1) % base.quotes.length,
              quoteSwitchedAtMs: now,
            };
          }
        }

        const dayNow = todayDateKey();
        if (wp.hydrationDateKey !== dayNow) {
          const base = nextPrefs ?? wp;
          nextPrefs = { ...base, hydrationDateKey: dayNow, hydrationEntries: [], hydrationReminderActive: false };
        } else if (wp.hydrationReminderMin > 0 && !wp.hydrationReminderActive) {
          const elapsedMin = (now - wp.hydrationLastDrinkMs) / 60000;
          if (elapsedMin >= wp.hydrationReminderMin) {
            const base = nextPrefs ?? wp;
            nextPrefs = { ...base, hydrationReminderActive: true };
          }
        }

        if (nextPrefs) {
          set({ widgetPrefs: nextPrefs });
        }

        if (tickCounter % 2 === 1 && !mobilePartnerBridge.isNative()) {
          const baseUrl = getDesktopLoopbackApiBase();
          fetch(`${baseUrl}/api/telemetry`, { signal: AbortSignal.timeout(1200) })
            .then((r) => (r.ok ? r.json() : null))
            .then((data: any) => {
              if (data?.ok && data.telemetry) {
                get().ingestPcTelemetry(data.telemetry);
              }
            })
            .catch(() => {});
        }
        if ((tickCounter === 1 || tickCounter % 60 === 0) && !mobilePartnerBridge.isNative()) {
          const baseUrl = getDesktopLoopbackApiBase();
          fetch(`${baseUrl}/api/weather`, { signal: AbortSignal.timeout(2500) })
            .then((r) => (r.ok ? r.json() : null))
            .then((data: any) => {
              if (data?.ok && data.weather) {
                set((s) => ({
                  pcTelemetry: {
                    ...s.pcTelemetry,
                    weatherTempC: data.weather.temperatureC,
                    weatherCondition: data.weather.condition,
                    weatherCity: data.weather.city,
                  },
                }));
              }
            })
            .catch(() => {});
        }
      }, 1000);
    }
  }

  return {
    activeTab: "HUB",
    setActiveTab: (tab) => set({ activeTab: tab }),
    studioTab: "WIDGETS",
    setStudioTab: (studioTab) => set({ studioTab }),

    connectionState: robotConnection.getState(),
    robotFirmwareVersion: robotConnection.getRobotFirmwareVersion(),
    desktopHarnessConnected: robotConnection.isDesktopHarnessConnected(),
    desktopHarnessHost: robotConnection.getDesktopHarnessEndpoint().host,
    desktopHarnessPort: robotConnection.getDesktopHarnessEndpoint().port,
    bridgeEsp32WifiConnected: false,
    bridgeEsp32Ip: null,
    setBridgeEsp32Status: (connected, ip) =>
      set((state) => {
        const cleanIp = ip === undefined ? state.bridgeEsp32Ip : ip || null;
        if (state.bridgeEsp32WifiConnected === connected && state.bridgeEsp32Ip === cleanIp) {
          return state;
        }
        return {
          bridgeEsp32WifiConnected: connected,
          bridgeEsp32Ip: cleanIp,
        };
      }),
    isAutoDiscoveringMesh: false,
    telemetry: robotConnection.getTelemetry(),

    conversationTurns: [],
    clearConversationContext: () => set({ conversationTurns: [] }),
    hydrateCredentials: async () => {
      await ensureCredentialsHydrated();
    },

    connect: async (preferSimulator = false) => {
      await ensureCredentialsHydrated();
      const { harnessHost, harnessPort } = get().wifiProvisionConfig;
      if (preferSimulator) {
        await robotConnection.connect(true, harnessHost, harnessPort);
        return;
      }
      if (!mobilePartnerBridge.isNative()) {
        await get().autoDiscoverMesh();
        if (!robotConnection.isConnected()) {
          await robotConnection.connect(false, harnessHost, harnessPort);
        }
        return;
      }
      await robotConnection.connect(false, harnessHost, harnessPort);
      await get().autoDiscoverMesh();
    },

    hermesStatus: {
      bridgeOnline: false,
      active: false,
      runId: null,
      prompt: null,
      currentTool: null,
      recentSteps: [],
      lastResult: null,
      updatedAt: 0,
    },
    isHermesCancelling: false,

    fetchHermesHealth: async () => {
      const loopbackBase = getDesktopLoopbackApiBase();
      if (loopbackBase !== null) {
        try {
          const resp = await fetch(`${loopbackBase}/api/hermes/health`, {
            signal: AbortSignal.timeout(2500),
          });
          if (resp.ok) {
            const data = (await resp.json()) as Record<string, unknown>;
            const bridgeOnline =
              data["bridgeOnline"] !== undefined
                ? Boolean(data["bridgeOnline"])
                : Boolean(data["ok"]);
            set((state) => ({
              hermesStatus: {
                ...state.hermesStatus,
                bridgeOnline,
                updatedAt: Date.now(),
              },
            }));
            return bridgeOnline;
          }
        } catch {
          // Fall through to WS check or offline state
        }
      }
      if (robotConnection.isDesktopHarnessConnected()) {
        try {
          const res = await robotConnection.sendDesktopHarnessRpcAndWait("hermes_status", {}, 5000);
          if (res.success) {
            const normalized = normalizeHermesStatusPayload(res.result || {}, true);
            set({ hermesStatus: normalized });
            return normalized.bridgeOnline;
          }
        } catch {
          // ignore
        }
      }
      set((state) => ({
        hermesStatus: {
          ...state.hermesStatus,
          bridgeOnline: false,
          updatedAt: Date.now(),
        },
      }));
      return false;
    },

    fetchHermesStatus: async () => {
      const loopbackBase = getDesktopLoopbackApiBase();
      if (loopbackBase !== null) {
        try {
          const resp = await fetch(`${loopbackBase}/api/hermes/status`, {
            signal: AbortSignal.timeout(2500),
          });
          if (resp.ok) {
            const data = (await resp.json()) as Record<string, unknown>;
            const normalized = normalizeHermesStatusPayload(data, true);
            set({ hermesStatus: normalized });
            return normalized;
          }
        } catch {
          // Fall through to WS RPC if connected
        }
      }
      if (robotConnection.isDesktopHarnessConnected()) {
        try {
          const res = await robotConnection.sendDesktopHarnessRpcAndWait("hermes_status", {}, 5000);
          if (res.success) {
            const normalized = normalizeHermesStatusPayload(res.result || {}, true);
            set({ hermesStatus: normalized });
            return normalized;
          }
        } catch {
          // ignore
        }
      }
      const prev = get().hermesStatus;
      const fallback: HermesLiveStatus = {
        ...prev,
        active: false,
        updatedAt: Date.now(),
      };
      set({ hermesStatus: fallback });
      return fallback;
    },

    cancelHermesTask: async () => {
      set({ isHermesCancelling: true });
      try {
        const loopbackBase = getDesktopLoopbackApiBase();
        if (loopbackBase !== null) {
          try {
            const resp = await fetch(`${loopbackBase}/api/hermes/cancel`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({}),
              signal: AbortSignal.timeout(5000),
            });
            if (resp.ok) {
              const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
              if (data["ok"] !== false) {
                set((state) => ({
                  hermesStatus: {
                    ...state.hermesStatus,
                    active: false,
                    currentTool: null,
                    updatedAt: Date.now(),
                  },
                }));
                return true;
              }
            }
          } catch {
            // Fall through to WS cancel RPC
          }
        }
        if (robotConnection.isDesktopHarnessConnected()) {
          const res = await robotConnection.sendDesktopHarnessRpcAndWait("hermes_cancel", {}, 8000);
          if (res.success) {
            set((state) => ({
              hermesStatus: {
                ...state.hermesStatus,
                active: false,
                currentTool: null,
                updatedAt: Date.now(),
              },
            }));
            return true;
          }
        }
        return false;
      } finally {
        set({ isHermesCancelling: false });
      }
    },

    autoDiscoverMesh: async () => {
      if (get().isAutoDiscoveringMesh) {
        return {
          robotConnected: robotConnection.isConnected(),
          desktopConnected: robotConnection.isDesktopHarnessConnected(),
        };
      }
      set({ isAutoDiscoveringMesh: true });
      try {
        const { harnessHost, harnessPort } = get().wifiProvisionConfig;
        const desktopHost = get().desktopHarnessHost ?? undefined;
        const desktopPort = get().desktopHarnessPort || 8788;
        const res = await robotConnection.autoDiscoverAndConnectMesh({
          preferredRobotHost: harnessHost,
          preferredRobotPort: harnessPort,
          preferredDesktopHost: desktopHost,
          preferredDesktopPort: desktopPort,
          probe: (hosts) => mobilePartnerBridge.discoverMeshNodes(hosts),
        });
        set((state) => ({
          desktopHarnessConnected: res.desktopConnected,
          desktopHarnessHost: res.desktopHost ?? state.desktopHarnessHost,
          wifiProvisionConfig: res.robotHost
            ? { ...state.wifiProvisionConfig, harnessHost: res.robotHost }
            : state.wifiProvisionConfig,
        }));
        return {
          robotConnected: res.robotConnected,
          desktopConnected: res.desktopConnected,
        };
      } finally {
        set({ isAutoDiscoveringMesh: false });
      }
    },

    connectBle: async () => {
      return await robotConnection.connectBluetooth(true);
    },

    connectToHost: async (host: string, port = 8443) => {
      const cleanHost = host.trim() || "petbot.local";
      const ok = await robotConnection.connectWebSocket(cleanHost, port);
      if (ok) {
        try {
          if (typeof localStorage !== "undefined") {
            localStorage.setItem("petbot_saved_robot_host", cleanHost);
          }
        } catch {
          // ignore
        }
        set({
          wifiProvisionConfig: {
            ...get().wifiProvisionConfig,
            harnessHost: cleanHost,
            harnessPort: port,
          },
        });
        if (!robotConnection.isDesktopHarnessConnected()) {
          void get().autoDiscoverMesh();
        }
      }
      return ok;
    },

    connectDesktopHarness: async (host: string, port = 8788) => {
      const cleanHost = host.trim();
      if (!cleanHost) return false;
      const ok = await robotConnection.connectDesktopHarness(cleanHost, port);
      set({
        desktopHarnessConnected: ok,
        desktopHarnessHost: cleanHost,
        desktopHarnessPort: port,
      });
      if (ok) {
        try {
          if (typeof localStorage !== "undefined") {
            localStorage.setItem("petbot_saved_desktop_host", cleanHost);
            localStorage.setItem("petbot_saved_desktop_port", String(port));
          }
        } catch {
          // ignore
        }
      }
      return ok;
    },

    disconnectDesktopHarness: () => {
      robotConnection.disconnectDesktopHarness();
      set({ desktopHarnessConnected: false });
    },

    interruptRobotPlayback: async (enterListening = true) => {
      const ok = await robotConnection.interruptPlayback(enterListening);
      set({
        lastVoiceStatus: enterListening ? "Interrupted -> Listening..." : "Playback stopped.",
      });
      return ok;
    },

    setVoiceHostLocked: async (locked: boolean) => {
      const hw = get().hardwareSettings;
      const useRobotMic = (hw.micSource ?? "HOST") === "ROBOT" && hw.wakeWordEnabled;
      set({
        voiceHostLocked: locked,
        lastVoiceStatus: locked
          ? "Audio locked to phone companion."
          : "Audio unlocked for PC / Phone auto-switch.",
      });
      if (!useRobotMic) {
        await robotConnection.stopMobileUdpVoiceListener();
        return true;
      }
      return await robotConnection.startMobileUdpVoiceListener(() => {
        set({ lastVoiceStatus: "Barge-in detected -> Listening..." });
      }, locked);
    },

    disconnect: () => {
      robotConnection.disconnect();
    },

    wakeOrPetRobot: async () => {
      return await robotConnection.wakeOrPetRobot();
    },

    setMode: async (mode: RobotMode) => {
      return await robotConnection.requestModeTransition(mode);
    },

    installedWidgets: [...BUILTIN_WIDGETS],
    activeWidgetId: initialWidget.manifest.id,
    previewEmotion: "IDLE",

    setPreviewEmotion: async (emotion: EmotionType) => {
      const emotionMap: Record<EmotionType, EmotionId> = {
        IDLE: EmotionId.IDLE,
        HAPPY: EmotionId.HAPPY,
        CURIOUS: EmotionId.CURIOUS,
        SLEEPY: EmotionId.SLEEPY,
        FOCUSED: EmotionId.FOCUSED,
        SPEAKING: EmotionId.SPEAKING,
        LISTENING: EmotionId.LISTENING,
        ALERT: EmotionId.ALERT,
      };
      const nextMood = emotionMap[emotion] ?? EmotionId.IDLE;
      set((state) => ({
        previewEmotion: emotion,
        activeWidgetId: "widget-pet-face-00",
        telemetry: {
          ...state.telemetry,
          petMood: nextMood,
          activeWidgetId: "widget-pet-face-00",
        },
      }));
      await robotConnection.sendHarnessRpcRequest({
        callId: `expr_${Date.now()}`,
        method: "set_expression",
        params: { emotion, navigate: true },
      });
    },

    setActiveWidget: async (widgetId: string) => {
      const target = get().installedWidgets.find((w) => w.manifest.id === widgetId);
      if (!target) return;
      set({ activeWidgetId: widgetId });

      const nativePageId = STUDIO_WIDGET_PAGE_MAP[widgetId];
      if (nativePageId) {
        const wp = get().widgetPrefs;
        const extra: Record<string, unknown> = {};
        if (widgetId === "widget-analog-clock-01") {
          const isAlreadyAnalog = ["orbita", "kinetic_drum", "horizon", "chromatic", "squircle"].includes(wp.clockStyle);
          const nextClockStyle: ClockStyleId = isAlreadyAnalog ? wp.clockStyle : "orbita";
          if (nextClockStyle !== wp.clockStyle) {
            const nextPrefs = { ...wp, clockStyle: nextClockStyle, digitalTimerMode: false };
            saveStoredJson("lobo_widget_studio_prefs_v1", nextPrefs);
            set({ widgetPrefs: nextPrefs });
          }
          extra["clockMode"] = "analog";
          extra["clockStyle"] = nextClockStyle;
        } else if (widgetId === "widget-clock-01") {
          const isAlreadyDigital = !["orbita", "kinetic_drum", "horizon", "chromatic", "squircle"].includes(wp.clockStyle);
          const nextClockStyle: ClockStyleId = isAlreadyDigital ? wp.clockStyle : "phosphor";
          if (nextClockStyle !== wp.clockStyle) {
            const nextPrefs = { ...wp, clockStyle: nextClockStyle };
            saveStoredJson("lobo_widget_studio_prefs_v1", nextPrefs);
            set({ widgetPrefs: nextPrefs });
          }
          extra["clockMode"] = "digital";
          extra["clockStyle"] = nextClockStyle;
        } else if (widgetId === "widget-aether-ferro-06") {
          const nextPrefs: WidgetStudioPrefs = { ...wp, telemetryStyle: "aether_ferro" };
          saveStoredJson("lobo_widget_studio_prefs_v1", nextPrefs);
          set({ widgetPrefs: nextPrefs });
          extra["telemetryStyle"] = "aether_ferro";
        } else if (widgetId === "widget-m-apex-07") {
          const nextPrefs: WidgetStudioPrefs = { ...wp, telemetryStyle: "m_apex" };
          saveStoredJson("lobo_widget_studio_prefs_v1", nextPrefs);
          set({ widgetPrefs: nextPrefs });
          extra["telemetryStyle"] = "m_apex";
        }
        await robotConnection.syncNativeWidgetSelection(widgetId, nativePageId, extra);
        return;
      }

      await robotConnection.deployWidget(target);
    },

    widgetPrefs: persistedWidgetPrefs,
    pcTelemetry: {
      cpuPercent: 18,
      ramPercent: 46,
      gpuPercent: 22,
      cpuTempC: 48,
      gpuTempC: 44,
      cpuGhz: 3.4,
      ramUsedGb: 7.4,
      ramTotalGb: 16.0,
      vramUsedGb: 2.2,
      vramTotalGb: 12.0,
      gpuClockMhz: 1350,
      gpuPowerW: 42,
      fanRpm: 1250,
      batteryPct: 100,
      activeApp: "Desktop",
      mediaTrack: "",
      mediaPlaying: false,
      history: {
        cpu: [16, 18, 22, 19, 17, 20, 18, 19],
        ram: [44, 45, 45, 46, 46, 46, 46, 46],
        gpu: [14, 18, 26, 20, 19, 22, 21, 22],
        temp: [44, 45, 46, 45, 45, 46, 46, 46],
      },
    },

    updateWidgetPrefs: async (patch, opts) => {
      const merged: WidgetStudioPrefs = {
        ...get().widgetPrefs,
        ...patch,
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", merged);
      set({ widgetPrefs: merged });

      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        await robotConnection.sendHarnessRpcRequest({
          callId: `wcfg_${Date.now()}`,
          method: "widget_config",
          params: {
            clockStyle: merged.clockStyle,
            clock24H: merged.clock24H,
            digitalTimerMode: merged.digitalTimerMode,
            analogPhysics: merged.analogPhysics,
            focusStyle: merged.focusStyle,
            focusTheme: merged.focusTheme,
            focusMotion: merged.focusMotion,
            quoteAnim: merged.quoteAnim,
            quotePalette: merged.quotePalette,
            quoteCycleSec: merged.quoteCycleSec,
            telemetryStyle: merged.telemetryStyle,
            telemetryPalette:
              merged.telemetryStyle === "aether_ferro" ? merged.aetherTheme : merged.mApexPalette,
            ...(opts?.navigatePage ? { navigatePage: opts.navigatePage } : {}),
          },
        });
      }
    },

    setClockStyle: async (style, navigate = true) => {
      const isAnalog = ["orbita", "kinetic_drum", "horizon", "chromatic", "squircle"].includes(style);
      const targetWidgetId = isAnalog ? "widget-analog-clock-01" : "widget-clock-01";
      const next: WidgetStudioPrefs = {
        ...get().widgetPrefs,
        clockStyle: style,
        digitalTimerMode: false,
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next, activeWidgetId: targetWidgetId });

      if (robotConnection.isSimulatorActive()) {
        await robotConnection.syncNativeWidgetSelection(targetWidgetId, "clock", {
          clockMode: isAnalog ? "analog" : "digital",
          clockStyle: style,
        });
      }
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        await robotConnection.sendHarnessRpcRequest({
          callId: `clk_${Date.now()}`,
          method: "clock_sync",
          params: {
            unixSec: Math.floor(Date.now() / 1000),
            tzOffsetSec: -new Date().getTimezoneOffset() * 60,
            dateLabel: new Date().toLocaleDateString("en-US", { weekday: "short", day: "2-digit", month: "short" }).toUpperCase(),
            clockMode: isAnalog ? "analog" : "digital",
            clockStyle: style,
            clock24H: next.clock24H,
            digitalTimerMode: next.digitalTimerMode,
            analogPhysics: next.analogPhysics,
            ...(get().pcTelemetry.weatherTempC !== undefined ? { temperatureC: get().pcTelemetry.weatherTempC } : {}),
            ...(get().pcTelemetry.weatherCondition ? { weatherCondition: get().pcTelemetry.weatherCondition } : {}),
            ...(get().pcTelemetry.weatherCity ? { city: get().pcTelemetry.weatherCity } : {}),
          },
        });
        if (navigate) {
          await robotConnection.syncNativeWidgetSelection(targetWidgetId, "clock", {
            clockMode: isAnalog ? "analog" : "digital",
            clockStyle: style,
          });
        }
      }
    },

    cycleClockFace: (category) => {
      const pool = category
        ? CLOCK_FACE_PRESETS.filter((p) => p.category === category)
        : CLOCK_FACE_PRESETS;
      const curIdx = pool.findIndex((p) => p.id === get().widgetPrefs.clockStyle);
      const next = pool[(curIdx + 1) % pool.length]!;
      void get().setClockStyle(next.id, true);
    },

    controlFocusTimer: async (action, customMinutes) => {
      const wp = get().widgetPrefs;
      const mins = customMinutes ?? wp.focusMinutes;
      let next: WidgetStudioPrefs = { ...wp, focusMinutes: mins, focusUpdatedAtMs: Date.now() };
      if (action === "start") {
        next = { ...next, focusIsBreak: false, focusRunning: true, focusTotalSec: mins * 60, focusRemainingSec: mins * 60 };
      } else if (action === "pause") {
        next = { ...next, focusRunning: false };
      } else if (action === "resume") {
        next = { ...next, focusRunning: true };
      } else if (action === "reset") {
        const dur = wp.focusIsBreak ? 5 * 60 : mins * 60;
        next = { ...next, focusRunning: false, focusTotalSec: dur, focusRemainingSec: dur };
      } else if (action === "break" || action === "long_break") {
        const bMins = action === "long_break" ? 15 : 5;
        next = { ...next, focusIsBreak: true, focusRunning: true, focusTotalSec: bMins * 60, focusRemainingSec: bMins * 60 };
      } else if (action === "skip") {
        const toBreak = !wp.focusIsBreak;
        const dur = toBreak ? 5 * 60 : mins * 60;
        next = {
          ...next,
          focusIsBreak: toBreak,
          focusRunning: false,
          focusTotalSec: dur,
          focusRemainingSec: dur,
          focusCycleIndex: wp.focusIsBreak ? wp.focusCycleIndex : (wp.focusCycleIndex + 1) % 4,
        };
      }
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });

      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        await robotConnection.sendHarnessRpcRequest({
          callId: `fcs_${Date.now()}`,
          method: "pomodoro_control",
          params: { action, minutes: mins, navigate: true },
        });
      }
    },

    logHydrationCup: (ml) => {
      const wp = get().widgetPrefs;
      const addMl = ml ?? wp.hydrationCupMl;
      const nextEntries = [...wp.hydrationEntries, { id: `h-${Date.now()}`, ml: addMl, timestamp: Date.now() }];
      const next: WidgetStudioPrefs = {
        ...wp,
        hydrationEntries: nextEntries,
        hydrationLastDrinkMs: Date.now(),
        hydrationReminderActive: false,
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hyd_${Date.now()}`,
          method: "hydration_manage",
          params: { action: "add", ml: addMl, targetMl: next.hydrationTargetMl, cupMl: next.hydrationCupMl },
        });
      }
    },

    undoHydration: () => {
      const wp = get().widgetPrefs;
      if (wp.hydrationEntries.length === 0) return;
      const next: WidgetStudioPrefs = {
        ...wp,
        hydrationEntries: wp.hydrationEntries.slice(0, -1),
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      const totalMl = next.hydrationEntries.reduce((s, e) => s + e.ml, 0);
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hydu_${Date.now()}`,
          method: "hydration_manage",
          params: { action: "sync", totalMl, targetMl: next.hydrationTargetMl, cupMl: next.hydrationCupMl, reminderMin: next.hydrationReminderMin },
        });
      }
    },

    deleteHydrationEntry: (entryId) => {
      const wp = get().widgetPrefs;
      const next: WidgetStudioPrefs = {
        ...wp,
        hydrationEntries: wp.hydrationEntries.filter((e) => e.id !== entryId),
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      const totalMl = next.hydrationEntries.reduce((s, e) => s + e.ml, 0);
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hydd_${Date.now()}`,
          method: "hydration_manage",
          params: { action: "sync", totalMl, targetMl: next.hydrationTargetMl, cupMl: next.hydrationCupMl, reminderMin: next.hydrationReminderMin },
        });
      }
    },

    resetHydration: () => {
      const wp = get().widgetPrefs;
      const next: WidgetStudioPrefs = { ...wp, hydrationEntries: [], hydrationReminderActive: false };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hydr_${Date.now()}`,
          method: "hydration_manage",
          params: { action: "reset" },
        });
      }
    },

    triggerHydrationReminder: () => {
      const wp = get().widgetPrefs;
      const next: WidgetStudioPrefs = { ...wp, hydrationReminderActive: !wp.hydrationReminderActive };
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hydrem_${Date.now()}`,
          method: "hydration_manage",
          params: { action: "sync", reminderActive: next.hydrationReminderActive },
        });
      }
    },

    setHydrationConfig: (patch) => {
      const wp = get().widgetPrefs;
      const next: WidgetStudioPrefs = {
        ...wp,
        hydrationTargetMl: patch.targetMl ?? wp.hydrationTargetMl,
        hydrationCupMl: patch.cupMl ?? wp.hydrationCupMl,
        hydrationReminderMin: patch.reminderMin ?? wp.hydrationReminderMin,
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      const totalMl = next.hydrationEntries.reduce((s, e) => s + e.ml, 0);
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hydc_${Date.now()}`,
          method: "hydration_manage",
          params: {
            action: "sync",
            totalMl,
            targetMl: next.hydrationTargetMl,
            cupMl: next.hydrationCupMl,
            reminderMin: next.hydrationReminderMin,
          },
        });
      }
    },

    nextQuote: () => {
      const wp = get().widgetPrefs;
      if (wp.quotes.length === 0) return;
      const nextIdx = (wp.quoteIndex + 1) % wp.quotes.length;
      const next: WidgetStudioPrefs = { ...wp, quoteIndex: nextIdx, quoteSwitchedAtMs: Date.now() };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qn_${Date.now()}`,
          method: "quote_manage",
          params: { action: "set", index: nextIdx },
        });
      }
    },

    prevQuote: () => {
      const wp = get().widgetPrefs;
      if (wp.quotes.length === 0) return;
      const nextIdx = (wp.quoteIndex - 1 + wp.quotes.length) % wp.quotes.length;
      const next: WidgetStudioPrefs = { ...wp, quoteIndex: nextIdx, quoteSwitchedAtMs: Date.now() };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qp_${Date.now()}`,
          method: "quote_manage",
          params: { action: "set", index: nextIdx },
        });
      }
    },

    selectQuote: (index) => {
      const wp = get().widgetPrefs;
      if (wp.quotes.length === 0) return;
      const safeIdx = ((index % wp.quotes.length) + wp.quotes.length) % wp.quotes.length;
      const next: WidgetStudioPrefs = { ...wp, quoteIndex: safeIdx, quoteSwitchedAtMs: Date.now() };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qs_${Date.now()}`,
          method: "quote_manage",
          params: { action: "set", index: safeIdx },
        });
      }
    },

    addQuote: (q) => {
      const wp = get().widgetPrefs;
      const item: QuoteEntry = {
        id: `q-${Date.now()}`,
        text: q.text.trim(),
        author: q.author.trim() || "Aether Companion",
        tag: (q.tag.trim() || "CUSTOM").toUpperCase(),
      };
      if (!item.text) return;
      const quotes = [...wp.quotes, item].slice(-8);
      const next: WidgetStudioPrefs = {
        ...wp,
        quotes,
        quoteIndex: quotes.length - 1,
        quoteSwitchedAtMs: Date.now(),
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qsync_${Date.now()}`,
          method: "quotes.sync",
          params: { quotes, currentIndex: next.quoteIndex },
        });
      }
    },

    updateQuote: (q) => {
      const wp = get().widgetPrefs;
      const quotes = wp.quotes.map((old) => (old.id === q.id ? q : old));
      const next: WidgetStudioPrefs = { ...wp, quotes };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qupd_${Date.now()}`,
          method: "quotes.sync",
          params: { quotes, currentIndex: next.quoteIndex },
        });
      }
    },

    deleteQuote: (id) => {
      const wp = get().widgetPrefs;
      if (wp.quotes.length <= 1) return;
      const quotes = wp.quotes.filter((q) => q.id !== id);
      const next: WidgetStudioPrefs = {
        ...wp,
        quotes,
        quoteIndex: Math.min(wp.quoteIndex, quotes.length - 1),
      };
      saveStoredJson("lobo_widget_studio_prefs_v1", next);
      set({ widgetPrefs: next });
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `qdel_${Date.now()}`,
          method: "quotes.sync",
          params: { quotes, currentIndex: next.quoteIndex },
        });
      }
    },

    ingestPcTelemetry: (raw) => {
      const cur = get().pcTelemetry;
      const num = (k: string, fb: number) =>
        typeof raw[k] === "number" && Number.isFinite(raw[k] as number) ? (raw[k] as number) : fb;
      const cpu = Math.min(100, Math.max(0, Math.round(num("cpuPercent", num("cpuLoadPct", cur.cpuPercent)))));
      const ram = Math.min(100, Math.max(0, Math.round(num("ramPercent", num("ramUsedPct", cur.ramPercent)))));
      const gpu = Math.min(100, Math.max(0, Math.round(num("gpuPercent", num("gpuLoadPct", cur.gpuPercent)))));
      const cpuTempC = Math.round(num("cpuTempC", cur.cpuTempC));
      const gpuTempC = Math.round(num("gpuTempC", cur.gpuTempC));
      const peakT = Math.max(cpuTempC, gpuTempC);
      const pushHist = (arr: number[], v: number) => [...arr.slice(-47), v];
      set({
        pcTelemetry: {
          ...cur,
          cpuPercent: cpu,
          ramPercent: ram,
          gpuPercent: gpu,
          cpuTempC,
          gpuTempC,
          cpuGhz: Number(num("cpuGhz", cur.cpuGhz).toFixed(2)),
          ramUsedGb: Number(num("ramUsedGb", cur.ramUsedGb).toFixed(1)),
          ramTotalGb: Number(num("ramTotalGb", cur.ramTotalGb).toFixed(1)),
          vramUsedGb: Number(num("vramUsedGb", cur.vramUsedGb).toFixed(1)),
          vramTotalGb: Number(num("vramTotalGb", cur.vramTotalGb).toFixed(1)),
          gpuClockMhz: Math.round(num("gpuClockMhz", cur.gpuClockMhz)),
          gpuPowerW: Math.round(num("gpuPowerW", cur.gpuPowerW)),
          fanRpm: Math.round(num("fanRpm", cur.fanRpm)),
          batteryPct: Math.round(num("batteryPct", cur.batteryPct)),
          activeApp: String(raw["activeApp"] ?? raw["activeWindow"] ?? cur.activeApp),
          mediaTrack: String(raw["mediaTrack"] ?? raw["mediaState"] ?? cur.mediaTrack),
          mediaPlaying: typeof raw["mediaPlaying"] === "boolean" ? (raw["mediaPlaying"] as boolean) : cur.mediaPlaying,
          history: {
            cpu: pushHist(cur.history.cpu, cpu),
            ram: pushHist(cur.history.ram, ram),
            gpu: pushHist(cur.history.gpu, gpu),
            temp: pushHist(cur.history.temp, peakT),
          },
        },
      });
    },

    pushStudioStateToRobot: async () => {
      if (!robotConnection.isConnected() || robotConnection.isSimulatorActive()) return;
      const wp = get().widgetPrefs;
      const telem = get().pcTelemetry;
      await robotConnection.sendHarnessRpcRequest({
        callId: `init_clk_${Date.now()}`,
        method: "clock_sync",
        params: {
          unixSec: Math.floor(Date.now() / 1000),
          tzOffsetSec: -new Date().getTimezoneOffset() * 60,
          dateLabel: new Date().toLocaleDateString("en-US", { weekday: "short", day: "2-digit", month: "short" }).toUpperCase(),
          clockStyle: wp.clockStyle,
          clock24H: wp.clock24H,
          digitalTimerMode: wp.digitalTimerMode,
          analogPhysics: wp.analogPhysics,
          ...(telem.weatherTempC !== undefined ? { temperatureC: telem.weatherTempC } : {}),
          ...(telem.weatherCondition ? { weatherCondition: telem.weatherCondition } : {}),
          ...(telem.weatherCity ? { city: telem.weatherCity } : {}),
        },
      });
      await robotConnection.sendHarnessRpcRequest({
        callId: `init_cfg_${Date.now()}`,
        method: "widget_config",
        params: {
          clockStyle: wp.clockStyle,
          clock24H: wp.clock24H,
          digitalTimerMode: wp.digitalTimerMode,
          analogPhysics: wp.analogPhysics,
          focusStyle: wp.focusStyle,
          focusTheme: wp.focusTheme,
          focusMotion: wp.focusMotion,
          quoteAnim: wp.quoteAnim,
          quotePalette: wp.quotePalette,
          quoteCycleSec: wp.quoteCycleSec,
          telemetryStyle: wp.telemetryStyle,
          telemetryPalette: wp.telemetryStyle === "aether_ferro" ? wp.aetherTheme : wp.mApexPalette,
        },
      });
      const totalMl = wp.hydrationEntries.reduce((s, e) => s + e.ml, 0);
      await robotConnection.sendHarnessRpcRequest({
        callId: `init_hyd_${Date.now()}`,
        method: "hydration.sync",
        params: {
          totalMl,
          targetMl: wp.hydrationTargetMl,
          cupMl: wp.hydrationCupMl,
          reminderMin: wp.hydrationReminderMin,
        },
      });
      await robotConnection.sendHarnessRpcRequest({
        callId: `init_quo_${Date.now()}`,
        method: "quotes.sync",
        params: {
          quotes: wp.quotes,
          currentIndex: wp.quoteIndex,
        },
      });
    },

    deployWidget: async (widget: WidgetPackage) => {
      const exists = get().installedWidgets.some((w) => w.manifest.id === widget.manifest.id);
      const updatedList = exists
        ? get().installedWidgets.map((w) => (w.manifest.id === widget.manifest.id ? widget : w))
        : [...get().installedWidgets, widget];

      set({
        installedWidgets: updatedList,
        activeWidgetId: widget.manifest.id,
      });

      return await robotConnection.deployWidget(widget);
    },

    removeWidget: (widgetId: string) => {
      const currentList = get().installedWidgets;
      if (currentList.length <= 1) return; // Retain at least one widget
      const exists = currentList.some((w) => w.manifest.id === widgetId);
      if (!exists) return;

      const filtered = currentList.filter((w) => w.manifest.id !== widgetId);
      set({
        installedWidgets: filtered,
        activeWidgetId: get().activeWidgetId === widgetId ? filtered[0]!.manifest.id : get().activeWidgetId,
      });

      if (robotConnection.isConnected() || robotConnection.isSimulatorActive()) {
        void robotConnection.removeWidgetFromDevice(widgetId);
      }
    },

    reorderWidgets: (fromIndex: number, toIndex: number) => {
      const list = [...get().installedWidgets];
      if (
        fromIndex < 0 ||
        fromIndex >= list.length ||
        toIndex < 0 ||
        toIndex >= list.length ||
        fromIndex === toIndex
      ) {
        return;
      }
      const [moved] = list.splice(fromIndex, 1);
      if (moved) {
        list.splice(toIndex, 0, moved);
        set({ installedWidgets: list });
        if (robotConnection.isConnected() || robotConnection.isSimulatorActive()) {
          void robotConnection.syncWidgetOrder(list.map((w) => w.manifest.id));
        }
      }
    },

    // Quick Notes & Daily Habits
    quickNotes: persistedNotes,
    setQuickNotes: (notes: string) => {
      saveStoredJson("lobo_quick_notes_v1", notes);
      set((state) => ({
        quickNotes: notes,
        studioState: {
          ...state.studioState,
          simulatorSlots: {
            ...state.studioState.simulatorSlots,
            ...computeSyncedWidgetSlots(state.habits, notes),
          },
        },
      }));
    },

    habits: persistedHabits,

    toggleHabit: (id: string) => {
      const target = get().habits.find((h) => h.id === id);
      const nextCompleted = target ? !target.completed : true;
      const nextHabits = get().habits.map((h) =>
        h.id === id
          ? {
              ...h,
              completed: !h.completed,
              streak: !h.completed ? h.streak + 1 : Math.max(0, h.streak - 1),
            }
          : h
      );
      saveStoredJson("lobo_habits_v1", nextHabits);
      set((state) => ({
        habits: nextHabits,
        studioState: {
          ...state.studioState,
          simulatorSlots: {
            ...state.studioState.simulatorSlots,
            ...computeSyncedWidgetSlots(nextHabits, state.quickNotes),
          },
        },
      }));
      if (target) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hab_tog_${Date.now()}`,
          method: "habit_manage",
          params: {
            action: nextCompleted ? "complete" : "uncomplete",
            title: target.name,
            navigate: false,
          },
        });
      }
    },

    addHabit: (name: string) => {
      if (!name.trim()) return;
      const cleanName = name.trim();
      const newHabit: HabitItem = {
        id: `h-${Date.now()}`,
        name: cleanName,
        completed: false,
        streak: 0,
      };
      const nextHabits = [...get().habits, newHabit];
      saveStoredJson("lobo_habits_v1", nextHabits);
      set((state) => ({
        habits: nextHabits,
        studioState: {
          ...state.studioState,
          simulatorSlots: {
            ...state.studioState.simulatorSlots,
            ...computeSyncedWidgetSlots(nextHabits, state.quickNotes),
          },
        },
      }));
      void robotConnection.sendHarnessRpcRequest({
        callId: `hab_add_${Date.now()}`,
        method: "habit_manage",
        params: { action: "add", title: cleanName, navigate: false },
      });
    },

    removeHabit: (id: string) => {
      const target = get().habits.find((h) => h.id === id);
      const nextHabits = get().habits.filter((h) => h.id !== id);
      saveStoredJson("lobo_habits_v1", nextHabits);
      set((state) => ({
        habits: nextHabits,
        studioState: {
          ...state.studioState,
          simulatorSlots: {
            ...state.studioState.simulatorSlots,
            ...computeSyncedWidgetSlots(nextHabits, state.quickNotes),
          },
        },
      }));
      if (target) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `hab_del_${Date.now()}`,
          method: "habit_manage",
          params: { action: "remove", title: target.name, navigate: false },
        });
      }
    },

    syncNotesAndHabits: async () => {
      const synced = computeSyncedWidgetSlots(get().habits, get().quickNotes);
      set((state) => ({
        studioState: {
          ...state.studioState,
          simulatorSlots: {
            ...state.studioState.simulatorSlots,
            ...synced,
          },
        },
      }));

      await robotConnection.sendHarnessRpcAndWait("clock_sync", {
        unixSec: Math.floor(Date.now() / 1000),
        tzOffsetSec: -new Date().getTimezoneOffset() * 60,
        dateLabel: new Date().toLocaleDateString("en-US", { weekday: "short", day: "2-digit", month: "short" }).toUpperCase(),
      });
      await robotConnection.sendHarnessRpcAndWait("notes.sync", {
        notes: get()
          .quickNotes.split("\n")
          .filter(Boolean)
          .slice(0, 8)
          .map((line, i) => ({
            title: `Note ${i + 1}`,
            body: line.replace(/^•\s*/, "").slice(0, 150),
            pinned: i === 0,
          })),
      });
      await robotConnection.sendHarnessRpcAndWait("habits.sync", {
        habits: get()
          .habits.slice(0, 8)
          .map((h) => ({
            title: h.name,
            streakDays: h.streak,
            completedToday: h.completed,
          })),
      });

      await robotConnection.wakeOrPetRobot();
    },

    // Magic Studio
    studioState: {
      draftWidget: initialWidget,
      chatHistory: [
        {
          id: "m-welcome",
          sender: "assistant",
          text: "Hi! What would you like your robot to display or automate today? Try saying 'Create a habit tracker for reading' or 'Make an animated pet face that winks when I pet it'.",
          timestamp: Date.now(),
        },
      ],
      undoStack: [],
      redoStack: [],
      simulatorSlots: {
        timeStr: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }),
        dateStr: new Date()
          .toLocaleDateString("en-US", { weekday: "short", month: "short", day: "2-digit" })
          .toUpperCase(),
        clockLabel: "LOCAL TIME",
        moodScore: 98,
        habitsCompleted: 2,
        habitsTotal: 4,
        habit1: "[x] Drink 2.5L Water",
        habit2: "[x] 15min Screen Break",
        habit3: "[ ] Posture Check",
        note1: "• Review PR #42 for sub-millisecond protocol serialization",
        note2: "• Stand up and stretch at 3:00 PM",
        note3: "• Pet robot for 30s focus boost",
        minutesRemaining: 25,
        cupsDrank: 4,
      },
      isGenerating: false,
    },

    sendStudioPrompt: async (promptText: string) => {
      const current = get().studioState;
      const userMessage: ChatMessage = {
        id: `m-u-${Date.now()}`,
        sender: "user",
        text: promptText,
        timestamp: Date.now(),
      };

      set({
        studioState: {
          ...current,
          chatHistory: [...current.chatHistory, userMessage],
          isGenerating: true,
        },
      });

      try {
        const result = await aiStudioCompiler.generateOrRefine(
          promptText,
          current.draftWidget,
          current.chatHistory
        );

        const botMessage: ChatMessage = {
          id: `m-a-${Date.now()}`,
          sender: "assistant",
          text: result.replyExplanation,
          timestamp: Date.now(),
        };

        const nextSlots: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(result.widget.state || {})) {
          nextSlots[k] = v.initialValue;
        }

        set({
          studioState: {
            ...get().studioState,
            draftWidget: result.widget,
            simulatorSlots: { ...get().studioState.simulatorSlots, ...nextSlots },
            undoStack: [...get().studioState.undoStack, get().studioState.draftWidget],
            redoStack: [],
            chatHistory: [...get().studioState.chatHistory, botMessage],
            isGenerating: false,
          },
        });
      } catch (err) {
        const errorMessage: ChatMessage = {
          id: `m-err-${Date.now()}`,
          sender: "assistant",
          text: "I couldn't complete that adjustment. Try describing what you'd like in another way!",
          timestamp: Date.now(),
        };
        set({
          studioState: {
            ...get().studioState,
            chatHistory: [...get().studioState.chatHistory, errorMessage],
            isGenerating: false,
          },
        });
      }
    },

    setDraftWidget: (widget: WidgetPackage) => {
      const current = get().studioState;
      set({
        studioState: {
          ...current,
          draftWidget: widget,
          undoStack: [...current.undoStack, current.draftWidget],
          redoStack: [],
        },
      });
    },

    undoDraft: () => {
      const current = get().studioState;
      if (current.undoStack.length === 0) return;
      const previous = current.undoStack[current.undoStack.length - 1]!;
      const remainingUndo = current.undoStack.slice(0, -1);
      set({
        studioState: {
          ...current,
          draftWidget: previous,
          undoStack: remainingUndo,
          redoStack: [current.draftWidget, ...current.redoStack],
        },
      });
    },

    redoDraft: () => {
      const current = get().studioState;
      if (current.redoStack.length === 0) return;
      const next = current.redoStack[0]!;
      const remainingRedo = current.redoStack.slice(1);
      set({
        studioState: {
          ...current,
          draftWidget: next,
          undoStack: [...current.undoStack, current.draftWidget],
          redoStack: remainingRedo,
        },
      });
    },

    updateSimulatorSlot: (key: string, value: string | number | boolean) => {
      set({
        studioState: {
          ...get().studioState,
          simulatorSlots: {
            ...get().studioState.simulatorSlots,
            [key]: value,
          },
        },
      });
    },

    // SD Pocket Vault (populated only from connected robot MicroSD or explicit local upload)
    vaultFiles: [],
    isRefreshingVault: false,

    refreshVault: async () => {
      if (!robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        set({ isRefreshingVault: false });
        return false;
      }
      set({ isRefreshingVault: true });
      await robotConnection.requestVaultList("/sdcard");
      set({ isRefreshingVault: false });
      return true;
    },

    uploadFileToVault: async (file: File) => {
      if (!robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        return false;
      }
      const tempId = `f-up-${Date.now()}-${file.name}`;
      const ext = file.name.split(".").pop()?.toLowerCase() || "";
      let detectedType: VaultFileItem["type"] = "other";
      if (["png", "jpg", "jpeg", "webp", "gif", "rgb565"].includes(ext)) detectedType = "image";
      else if (["wav", "mp3", "opus", "pcm", "m4a"].includes(ext)) detectedType = "audio";
      else if (["pdf", "txt", "md", "docx", "csv"].includes(ext)) detectedType = "document";
      else if (["pbwg", "bin", "json", "ts", "js", "cpp", "h"].includes(ext)) detectedType = "code";
      else if (["zip", "tar", "gz", "7z"].includes(ext)) detectedType = "archive";

      const pendingEntry: VaultFileItem = {
        id: tempId,
        name: file.name,
        sizeBytes: file.size,
        modifiedTimestamp: Math.round(Date.now() / 1000),
        isDirectory: false,
        type: detectedType,
        isTransferring: true,
        transferProgress: 0,
      };

      set({ vaultFiles: [pendingEntry, ...get().vaultFiles] });

      try {
        const uploaded = await sdVaultClient.sendFileToRobotVault(file, (pct) => {
          set({
            vaultFiles: get().vaultFiles.map((item) =>
              item.id === tempId ? { ...item, transferProgress: pct } : item
            ),
          });
        });

        set({
          vaultFiles: get().vaultFiles.map((item) =>
            item.id === tempId ? { ...uploaded, isTransferring: false, transferProgress: 100 } : item
          ),
        });
        return true;
      } catch {
        set({
          vaultFiles: get().vaultFiles.filter((item) => item.id !== tempId),
        });
        return false;
      }
    },

    deleteVaultFile: async (fileId: string): Promise<boolean> => {
      const target = get().vaultFiles.find((item) => item.id === fileId);
      const deleted = await sdVaultClient.deleteFile(fileId);
      if (!deleted && (robotConnection.isConnected() || robotConnection.isSimulatorActive())) {
        const rpcDeleted = await robotConnection.deleteVaultFile(fileId, target?.name);
        if (!rpcDeleted) {
          return false;
        }
      } else if (!deleted) {
        return false;
      }
      set({ vaultFiles: get().vaultFiles.filter((item) => item.id !== fileId) });
      return true;
    },

    // Subscription & Personas
    subscription: {
      tier: "PRO",
      voicePersona: "Nova - Cheerful Cyber Pet",
      voiceAiEnabled: true,
      jwtToken: null,
    },
    wakeMode: persistedWakeMode,
    voiceHostLocked: true,

    setWakeMode: (mode) => {
      saveStoredJson("lobo_wake_mode_v1", mode);
      const wantWake = mode === "VOICE_ACTIVITY";
      const curHw = get().hardwareSettings;
      const micSource = curHw.micSource ?? "HOST";
      const useRobotMic = wantWake && micSource === "ROBOT";
      const nextHw: HardwareSettings = { ...curHw, wakeWordEnabled: wantWake };
      saveStoredJson("lobo_hw_settings_v1", nextHw);
      robotConnection.setHostMicOnly(!useRobotMic);
      set({
        wakeMode: mode,
        hardwareSettings: nextHw,
        lastVoiceStatus: wantWake
          ? `Hands-Free Wake active (${nextHw.wakeWordPhrase}, ${micSource === "ROBOT" ? "Lobo Mic" : "Phone Mic"})`
          : "Push-to-Talk mode active",
      });
      if (robotConnection.isConnected()) {
        if (useRobotMic) {
          void mobilePartnerBridge.setBackgroundKeepAlive(true);
          void robotConnection.setMobileUdpSensitivity(nextHw.vadSensitivity);
          void robotConnection.startMobileUdpVoiceListener(() => {
            set({ lastVoiceStatus: "Barge-in detected -> Listening..." });
          }, get().voiceHostLocked);
        } else {
          void robotConnection.setMobileUdpCommandMode(false);
          void robotConnection.stopMobileUdpVoiceListener();
        }
      }
      if (robotConnection.isConnected() && !robotConnection.isSimulatorActive()) {
        void robotConnection.sendHarnessRpcRequest({
          callId: `wake_${Date.now()}`,
          method: "robot.setHardwareSettings",
          params: {
            wakeWordEnabled: wantWake,
            wakeWordPhrase: nextHw.wakeWordPhrase,
            remoteWakeMode: useRobotMic,
            micSource,
            silent: true,
          },
        });
      }
      syncPhoneWakeListenerState();
    },

    setVoicePersona: (persona: string) => {
      set({
        subscription: {
          ...get().subscription,
          voicePersona: persona,
        },
      });
    },

    setVoiceAiEnabled: (enabled: boolean) => {
      set({
        subscription: {
          ...get().subscription,
          voiceAiEnabled: enabled,
        },
      });
    },

    setGatewayJwtToken: (token: string | null) => {
      const cleanToken = token && token.trim().length > 0 ? token.trim() : null;
      robotConnection.setGatewayAuthToken(cleanToken);
      set({
        subscription: {
          ...get().subscription,
          jwtToken: cleanToken,
        },
      });
    },

    upgradeSubscription: async (tier: "FREE" | "PRO") => {
      set({
        subscription: {
          ...get().subscription,
          tier,
        },
      });
      await robotConnection.syncSubscriptionEntitlement(tier, undefined, get().subscription.jwtToken);
    },

    // Desktop Harness Security & Physical 2FA Feed (live runtime events only)
    harnessLogs: [],

    addHarnessLog: (log: HarnessLogItem) => {
      set({ harnessLogs: [log, ...get().harnessLogs.slice(0, 49)] });
    },

    // Hardware Touch 2FA Modal
    active2FaChallenge: null,

    respondTo2Fa: async (approved: boolean) => {
      const challenge = get().active2FaChallenge;
      if (!challenge) return;
      await robotConnection.respondToTouch2Fa(challenge.challengeId, approved);

      // Log decision to harness feed
      get().addHarnessLog({
        id: `log-${Date.now()}`,
        timestamp: Date.now(),
        title: challenge.actionTitle,
        risk: "HIGH",
        status: approved ? "APPROVED" : "DENIED",
        details: approved
          ? "Hardware Touch 2FA confirmed via capacitive top sensor"
          : "User rejected hardware consent request",
      });

      set({ active2FaChallenge: null });
    },

    // Native Mobile Partner Harness State & Actions
    isMobilePartnerActive: mobileHarnessOrchestrator.isActive(),
    mobileTelemetry: null,

    triggerMobileTakeover: async () => {
      await mobileHarnessOrchestrator.takeoverAsActivePartner("USER_MANUAL_MOBILE_TAKEOVER");
      const telem = await mobilePartnerBridge.getMobileTelemetry();
      set({ isMobilePartnerActive: true, mobileTelemetry: telem });
    },

    yieldMobileToDesktop: async () => {
      await mobileHarnessOrchestrator.yieldToDesktop("USER_YIELD_TO_DESKTOP");
      set({ isMobilePartnerActive: false });
    },

    syncMobilePocketVault: async () => {
      const count = await mobileHarnessOrchestrator.syncPocketVault();
      await get().refreshVault();
      return count;
    },

    refreshMobileTelemetry: async () => {
      const telem = await mobilePartnerBridge.getMobileTelemetry();
      set({ mobileTelemetry: telem });
    },

    // Hardware Ergonomics, Wi-Fi Setup, Android Mirroring & Developer Mode
    devMode: false,
    setDevMode: (enabled: boolean) => set({ devMode: enabled }),

    isProvisionModalOpen: false,
    setProvisionModalOpen: (open: boolean) => set({ isProvisionModalOpen: open }),

    wifiProvisionConfig: persistedWifi,

    provisionRobotWifi: async (
      ssid: string,
      password: string,
      harnessHost: string,
      harnessPort: number
    ) => {
      const cfg = { ssid, harnessHost, harnessPort };
      saveStoredJson("lobo_wifi_prov_v1", cfg);
      set({ wifiProvisionConfig: cfg });
      return robotConnection.provisionWifi(ssid, password, harnessHost, harnessPort);
    },

    hardwareSettings: persistedHardware,

    updateHardwareSettings: async (patch: Partial<HardwareSettings>) => {
      const prev = get().hardwareSettings;
      const nextMode: "PUSH_TO_TALK" | "VOICE_ACTIVITY" =
        patch.wakeWordEnabled !== undefined
          ? patch.wakeWordEnabled
            ? "VOICE_ACTIVITY"
            : "PUSH_TO_TALK"
          : get().wakeMode;
      const next: HardwareSettings = {
        ...prev,
        ...patch,
        wakeWordEnabled: nextMode === "VOICE_ACTIVITY",
        wakeWordPhrase: "Hey Max",
        micSource: (patch.micSource ?? prev.micSource ?? "HOST") === "ROBOT" ? "ROBOT" : "HOST",
      };
      saveStoredJson("lobo_hw_settings_v1", next);
      if (patch.wakeWordEnabled !== undefined) {
        saveStoredJson("lobo_wake_mode_v1", nextMode);
      }
      const useRobotMic = next.wakeWordEnabled && next.micSource === "ROBOT";
      robotConnection.setHostMicOnly(!useRobotMic);
      set({ hardwareSettings: next, wakeMode: nextMode });

      if (patch.volumePct !== undefined) {
        webAudioSynth.setVolume(Math.max(0, Math.min(1, patch.volumePct / 100)));
      }
      if (patch.vadSensitivity !== undefined) {
        void robotConnection.setMobileUdpSensitivity(next.vadSensitivity);
        const mappedSens = Math.round(
          Math.max(0, Math.min(100, ((1500 - next.vadSensitivity) / 1300) * 100))
        );
        void mobilePartnerBridge.setPhoneWakeSensitivity(mappedSens);
      }
      if (
        (patch.wakeWordEnabled !== undefined || patch.micSource !== undefined) &&
        robotConnection.isConnected()
      ) {
        if (useRobotMic) {
          void robotConnection.setMobileUdpSensitivity(next.vadSensitivity);
          void robotConnection.startMobileUdpVoiceListener(() => {
            set({ lastVoiceStatus: "Barge-in detected -> Listening..." });
          }, get().voiceHostLocked);
        } else {
          void robotConnection.setMobileUdpCommandMode(false);
          void robotConnection.stopMobileUdpVoiceListener();
        }
      }
      if (
        patch.wakeWordEnabled !== undefined ||
        patch.phoneMicWakeEnabled !== undefined ||
        patch.micSource !== undefined
      ) {
        syncPhoneWakeListenerState();
      }

      if (robotConnection.isConnected()) {
        await robotConnection.sendHarnessRpcRequest({
          callId: `hw_${Date.now()}`,
          method: "robot.setHardwareSettings",
          params: {
            volumePct: next.volumePct,
            brightnessPct: next.brightnessPct,
            vadSensitivity: next.vadSensitivity,
            wakeWordEnabled: next.wakeWordEnabled,
            wakeWordPhrase: next.wakeWordPhrase,
            remoteWakeMode: useRobotMic,
            micSource: next.micSource,
            silenceReturnSec: next.silenceReturnSec,
            sideDoubleTapAction: next.sideDoubleTapAction,
            silent: true,
          },
        });
      }
    },

    toggleDiagnosticsOverlay: async (enabled: boolean) => {
      const nextHw = { ...get().hardwareSettings, diagnosticsOverlayEnabled: enabled };
      saveStoredJson("lobo_hw_settings_v1", nextHw);
      set({ hardwareSettings: nextHw });
      await robotConnection.sendHarnessRpcRequest({
        callId: `diag_${Date.now()}`,
        method: "robot.setTelemetryOverlay",
        params: { enabled },
      });
    },

    remapPinOverride: async (name: string, gpio: number) => {
      await robotConnection.sendHarnessRpcRequest({
        callId: `pin_${Date.now()}`,
        method: "robot.setPinOverride",
        params: { name, gpio },
      });
    },

    androidMirrorSettings: persistedMirror,

    nvidiaApiKey: getSavedNvidiaApiKey(),
    setNvidiaApiKey: (key: string) => {
      saveNvidiaApiKey(key);
      set({ nvidiaApiKey: key.trim() });
      syncPhoneWakeListenerState();
      void syncAiKeysToDesktop(false);
    },
    resetNvidiaApiKey: () => {
      const def = resetNvidiaApiKey();
      set({ nvidiaApiKey: def });
      syncPhoneWakeListenerState();
      void syncAiKeysToDesktop(false);
    },
    geminiApiKey: getSavedGeminiApiKey(),
    setGeminiApiKey: (key: string) => {
      saveGeminiApiKey(key);
      set({ geminiApiKey: key.trim() });
      syncPhoneWakeListenerState();
      void syncAiKeysToDesktop(false);
    },
    lastVoiceStatus: null,
    lastVoiceTranscript: null,
    permissions: {
      bluetooth: false,
      notifications: false,
      microphone: false,
      batteryOptimizationExempt: false,
      overlay: false,
      dndAccess: false,
      standardApisReady: false,
      notificationListener: false,
      accessibilityService: false,
      callPhone: false,
    },
    refreshPermissions: async () => {
      const perms = await mobilePartnerBridge.checkPermissions();
      set({ permissions: perms });
      syncPhoneWakeListenerState();
      return perms;
    },
    requestAppPermission: async (permission) => {
      const ok = await mobilePartnerBridge.requestPermission(permission);
      const perms = await mobilePartnerBridge.checkPermissions();
      set({ permissions: perms });
      syncPhoneWakeListenerState();
      return ok;
    },
    openAppInfoSettings: async () => {
      const ok = await mobilePartnerBridge.openAppInfoSettings();
      const perms = await mobilePartnerBridge.checkPermissions();
      set({ permissions: perms });
      return ok;
    },

    setAndroidMirrorSetting: (key: keyof AndroidMirrorSettings, value: boolean) => {
      const next = { ...get().androidMirrorSettings, [key]: value };
      saveStoredJson("lobo_mirror_settings_v1", next);
      set({ androidMirrorSettings: next });
    },

    executeVoiceCommand: async (utterance: string) => {
      await ensureCredentialsHydrated();
      const trimmed = utterance.trim();
      if (!trimmed) {
        return { spokenText: "I'm listening! Say or type a command.", actions: [] };
      }
      const wakeStrip = matchMobileWakeAndExtract(trimmed, false);
      if (wakeStrip.matched && wakeStrip.wakeOnly) {
        return { spokenText: "Yes? I'm listening.", actions: [] };
      }
      const rawClean =
        wakeStrip.matched && wakeStrip.commandText ? wakeStrip.commandText : trimmed;
      const coref = resolveCoreferences(rawClean, get().conversationTurns);
      const clean = coref.resolved;
      const classifierCtx: TaskClassifierContext = {
        contextSummary: coref.contextSummary,
        ...(coref.hintedTarget ? { hintedTarget: coref.hintedTarget } : {}),
      };

      const personaFull = get().subscription.voicePersona;
      const persona: "Nova" | "Atlas" | "Pixel" = personaFull.startsWith("Atlas")
        ? "Atlas"
        : personaFull.startsWith("Pixel")
        ? "Pixel"
        : "Nova";

      const statePatch = {
        activeWidget: get().activeWidgetId,
        habits: get().habits.map((h) => ({
          title: h.name,
          streakDays: h.streak,
          completedToday: h.completed,
        })),
        notes: get().quickNotes
          .split("\n")
          .filter(Boolean)
          .slice(0, 6)
          .map((line, i) => ({
            title: `Note ${i + 1}`,
            body: line.replace(/^•\s*/, ""),
            pinned: i === 0,
          })),
        mobileConnected: get().isMobilePartnerActive,
      };

      const executedActions: string[] = [];
      const desktopEp = robotConnection.getDesktopHarnessEndpoint();

      // Optional Cloud Gateway (:8787) fallback — ONLY used when :8788 Desktop Harness is NOT
      // connected and no local API key / T0 / T1 / offline command handled the request.
      const tryCloudGatewayFallback = async (): Promise<{ spokenText: string; actions: string[] } | null> => {
        if (
          desktopEp.connected ||
          mobilePartnerBridge.isNative() ||
          typeof window === "undefined" ||
          (window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1")
        ) {
          return null;
        }
        const now = Date.now();
        if (now < cloudGatewayCooldownUntilMs) return null;

        try {
          const controller = new AbortController();
          const timerId = setTimeout(() => controller.abort(), 600);
          const res = await fetch("http://127.0.0.1:8787/api/v1/voice/command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: clean, persona, statePatch }),
            signal: controller.signal,
          });
          clearTimeout(timerId);

          if (res.ok) {
            const data = (await res.json()) as {
              spokenText: string;
              toolCalls?: Array<{ toolName: string; resultMessage: string; data?: Record<string, any> }>;
              ecosystemState?: {
                habits?: Array<{ title: string; streakDays: number; completedToday: boolean }>;
                notes?: Array<{ title: string; body: string }>;
                activeWidget?: string;
              };
            };

            if (data.ecosystemState?.habits) {
              set({
                habits: data.ecosystemState.habits.map((h, i) => ({
                  id: `h-sync-${i}-${h.title.slice(0, 6)}`,
                  name: h.title,
                  completed: h.completedToday,
                  streak: h.streakDays,
                })),
              });
            }

            for (const tc of data.toolCalls ?? []) {
              executedActions.push(`${tc.toolName}: ${tc.resultMessage}`);
              get().addHarnessLog({
                id: `log-voice-${Date.now()}-${executedActions.length}`,
                timestamp: Date.now(),
                title: tc.toolName.replace(/_/g, " "),
                risk: "LOW",
                status: "EXECUTED",
                details: tc.resultMessage,
              });

              if (tc.toolName === "navigate_robot_widget" && tc.data?.["pageId"]) {
                const pageId = String(tc.data["pageId"]);
                await robotConnection.sendHarnessRpcRequest({
                  callId: `vnav_${Date.now()}`,
                  method: "navigate_widget",
                  params: { pageId },
                });
              } else if (tc.toolName === "manage_robot_habit" && tc.data) {
                await robotConnection.sendHarnessRpcRequest({
                  callId: `vhab_${Date.now()}`,
                  method: "habit_manage",
                  params: tc.data,
                });
              } else if (tc.toolName === "control_robot_pomodoro" || tc.toolName === "start_robot_pomodoro_timer") {
                await robotConnection.sendHarnessRpcRequest({
                  callId: `vpomo_${Date.now()}`,
                  method: "pomodoro_control",
                  params: tc.data ?? { action: "start", minutes: 25 },
                });
              } else if (tc.toolName === "save_quick_note_to_robot" && tc.data) {
                const noteText = String(tc.data["text"] ?? "");
                if (noteText) {
                  get().setQuickNotes(`• ${noteText}\n${get().quickNotes}`.trim());
                }
                await robotConnection.sendHarnessRpcRequest({
                  callId: `vnote_${Date.now()}`,
                  method: "save_note",
                  params: tc.data,
                });
              } else if (tc.toolName === "trigger_mobile_partner_action" && tc.data) {
                await mobileHarnessOrchestrator.handleRobotRpcRequest({
                  callId: `vmob_${Date.now()}`,
                  method: String(tc.data["method"] ?? "mobile_toggle_flashlight"),
                  params: (tc.data["params"] as Record<string, unknown>) ?? {},
                });
              } else if (tc.toolName === "run_cross_device_automation" && tc.data) {
                await robotConnection.sendHarnessRpcRequest({
                  callId: `vauto_${Date.now()}`,
                  method: "run_automation",
                  params: tc.data,
                });
              }
            }

            return { spokenText: data.spokenText, actions: executedActions };
          }
          cloudGatewayCooldownUntilMs = Date.now() + 30_000;
        } catch {
          cloudGatewayCooldownUntilMs = Date.now() + 30_000;
        }
        return null;
      };

      const tryOfflineQuickCommand = async (): Promise<{ spokenText: string; actions: string[] } | null> => {
        const lower = clean.toLowerCase();
        const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        // 2a. Explicit robot widget navigation ("Open Habits Tracker", "Show Quick Notes", etc.)
        const navMatch = clean.match(
          /^(?:please\s+)?(?:open|show|switch(?:\s+to)?|go\s+to)\s+(?:my\s+|the\s+)?(.+?)(?:\s+(?:widget|screen|page))?$/i
        );
        if (navMatch) {
          const phrase = (navMatch[1] ?? "").trim().toLowerCase();
          const widgets = get().installedWidgets;
          const target = widgets.find((w) => {
            const wName = w.manifest.name.toLowerCase();
            if (wName === phrase) return true;
            if ((phrase === "habits" || phrase === "habit tracker" || phrase === "habits tracker") && wName.includes("habit")) {
              return true;
            }
            if ((phrase === "clock" || phrase === "weather" || phrase === "clock weather" || phrase === "digital clock") && w.manifest.id === "widget-clock-01") {
              return true;
            }
            if ((phrase === "analog clock" || phrase === "analog watch" || phrase === "analog") && w.manifest.id === "widget-analog-clock-01") {
              return true;
            }
            if ((phrase === "water" || phrase === "hydration" || phrase === "water tracker") && wName.includes("hydrat")) {
              return true;
            }
            if ((phrase === "quote" || phrase === "quotes" || phrase === "aether quotes") && w.manifest.id === "widget-quote-05") {
              return true;
            }
            if ((phrase.includes("ferro") || phrase === "gpu telemetry") && w.manifest.id === "widget-aether-ferro-06") {
              return true;
            }
            if ((phrase.includes("bmw") || phrase.includes("m apex") || phrase.includes("m-apex") || phrase === "telemetry" || phrase === "monitor" || phrase === "pc monitor") && w.manifest.id === "widget-m-apex-07") {
              return true;
            }
            if ((phrase === "pomodoro" || phrase === "focus timer" || phrase === "focus") && wName.includes("focus")) {
              return true;
            }
            if ((phrase === "notes" || phrase === "quick notes") && wName.includes("note")) {
              return true;
            }
            if ((phrase === "pet face" || phrase === "home") && (wName.includes("pet") || wName.includes("home"))) {
              return true;
            }
            return false;
          });
          if (target) {
            await get().setActiveWidget(target.manifest.id);
            executedActions.push(`navigate_robot_widget: ${target.manifest.name}`);
            return {
              spokenText: `Switched display to ${target.manifest.name}.`,
              actions: executedActions,
            };
          }
        }

        // Explicit clock style voice selector ("set orbita clock", "switch clock to mercury", etc.)
        const matchedClockStyle = CLOCK_FACE_PRESETS.find((c) =>
          lower.includes(c.name.toLowerCase()) || lower.includes(c.id.replace("_", " "))
        );
        if (matchedClockStyle && /\b(?:clock|watch|face|style|set|switch|show|open|use)\b/i.test(lower)) {
          await get().setClockStyle(matchedClockStyle.id, true);
          executedActions.push(`set_clock_style: ${matchedClockStyle.name}`);
          return {
            spokenText: `Switched Max to ${matchedClockStyle.name} clock face.`,
            actions: executedActions,
          };
        }

        // Quick Hydration & Quote voice intents
        if (/^(?:please\s+)?(?:log\s+(?:a\s+)?(?:cup\s+of\s+)?water|drink\s+water|i\s+drank\s+water|add\s+(?:a\s+)?cup(?:\s+of\s+water)?)$/i.test(clean)) {
          get().logHydrationCup();
          await get().setActiveWidget("widget-hydration-02");
          const totalMl = get().widgetPrefs.hydrationEntries.reduce((s, e) => s + e.ml, 0);
          executedActions.push(`hydration_log: +${get().widgetPrefs.hydrationCupMl}ml`);
          return {
            spokenText: `Logged a cup of water. Today is ${totalMl} milliliters.`,
            actions: executedActions,
          };
        }
        if (/^(?:please\s+)?(?:next\s+quote|change\s+quote|show\s+(?:a\s+)?new\s+quote)$/i.test(clean)) {
          get().nextQuote();
          await get().setActiveWidget("widget-quote-05");
          const q = get().widgetPrefs.quotes[get().widgetPrefs.quoteIndex];
          executedActions.push(`quote_next`);
          return {
            spokenText: q ? q.text : "Advanced to the next quote.",
            actions: executedActions,
          };
        }

        // 2b. Add habit (anchored command + explicit habit/routine/to-do keyword)
        if (
          /^(?:please\s+)?(?:add|create|track)\b.*\b(?:habit|habits|routine|to-?do)\b/i.test(clean) ||
          /^(?:please\s+)?new\s+(?:daily\s+)?habit\b/i.test(clean)
        ) {
          const title =
            clean
              .replace(
                /^(?:please\s+)?(?:add|create|track|new)\s+(?:a\s+|new\s+|this\s+)*(?:daily\s+)?(?:task\s+|habit\s+|routine\s+)?/i,
                ""
              )
              .replace(/\s*(?:to|in|into|on)\s+(?:my\s+|the\s+)?(?:daily\s+)?(?:habit\s+tracker|habits|to-?do\s+list|to-?do|routine).*$/i, "")
              .trim() || "Daily Habit";
          get().addHabit(title);
          executedActions.push(`manage_robot_habit: Added "${title}"`);
          return { spokenText: `Added "${title}" to your Habit Tracker.`, actions: executedActions };
        }

        // 2c. Complete habit (explicit command + whole-word habit token matching)
        if (
          /^(?:please\s+)?(?:mark|complete|finish|tick|check\s+off)\b/i.test(clean) &&
          (/^(?:please\s+)?(?:complete|tick|check\s+off)\b/i.test(clean) ||
            /\b(?:complete|completed|done|finished|habit)\b/i.test(clean))
        ) {
          const stopWords = new Set(["daily", "habit", "task", "minutes", "minute"]);
          const match = get().habits.find((h) => {
            const hLower = h.name.toLowerCase();
            if (lower.includes(hLower)) return true;
            const tokens = hLower
              .split(/[^a-z0-9]+/)
              .filter((w) => w.length >= 4 && !stopWords.has(w));
            if (tokens.length === 0) return false;
            const matchedCount = tokens.filter((t) =>
              new RegExp(`\\b${escapeRegex(t)}\\b`, "i").test(clean)
            ).length;
            const needed = tokens.length >= 2 ? 2 : 1;
            return matchedCount >= needed;
          });
          if (match) {
            if (!match.completed) get().toggleHabit(match.id);
            executedActions.push(`manage_robot_habit: Marked "${match.name}" complete`);
            return {
              spokenText: `Marked "${match.name}" complete in your Habit Tracker.`,
              actions: executedActions,
            };
          }
        }

        // 2d. Flashlight / Torch (whole-word anchored action)
        if (
          /^(?:please\s+)?(?:turn|switch|toggle|put)\b.*\b(?:flashlight|torch)\b/i.test(clean) ||
          /^(?:please\s+)?(?:flashlight|torch)\s+(?:on|off)\b/i.test(clean)
        ) {
          const enabled = !/\b(?:off|disable)\b/i.test(clean);
          const flRes = await mobileHarnessOrchestrator.handleRobotRpcRequest({
            callId: `mob_fl_${Date.now()}`,
            method: "mobile_toggle_flashlight",
            params: { enabled },
          });
          if (!flRes.success) {
            executedActions.push("mobile_torch_failed");
            return {
              spokenText: flRes.error || `Could not turn phone flashlight ${enabled ? "on" : "off"}.`,
              actions: executedActions,
            };
          }
          executedActions.push(`mobile_toggle_flashlight: ${enabled ? "ON" : "OFF"}`);
          return {
            spokenText: `Turned phone flashlight ${enabled ? "on" : "off"}.`,
            actions: executedActions,
          };
        }

        // 2e. Alarm (explicit alarm-setting command)
        if (
          /^(?:please\s+)?(?:set|create|add|schedule|wake\s+me)\b.*\balarm\b/i.test(clean) ||
          /\bset\s+(?:an?\s+)?alarm\b/i.test(clean)
        ) {
          const tm = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
          let hour = tm ? parseInt(tm[1]!, 10) : 7;
          const minutes = tm && tm[2] ? parseInt(tm[2]!, 10) : 0;
          if (tm?.[3] === "pm" && hour < 12) hour += 12;
          if (tm?.[3] === "am" && hour === 12) hour = 0;
          const almRes = await mobileHarnessOrchestrator.handleRobotRpcRequest({
            callId: `mob_alm_${Date.now()}`,
            method: "mobile_set_alarm",
            params: { hour, minutes, message: "Lobo Alarm" },
          });
          if (!almRes.success) {
            executedActions.push("mobile_set_alarm_failed");
            return {
              spokenText: almRes.error || "Could not set the phone alarm.",
              actions: executedActions,
            };
          }
          executedActions.push(`mobile_set_alarm: ${hour}:${String(minutes).padStart(2, "0")}`);
          return {
            spokenText: `Opening clock to set alarm for ${hour}:${String(minutes).padStart(2, "0")}.`,
            actions: executedActions,
          };
        }

        // 2f. Ringer mode (whole-word & explicit ringer/sound mode commands; never matches "bring")
        if (
          /\b(?:ringer|ringtone|ring\s+mode)\b/i.test(clean) ||
          /^(?:please\s+)?(?:set|switch|put|change|turn)\b.*\b(?:silent|vibrate|normal)\s*(?:mode)?$/i.test(clean) ||
          /^(?:silent|vibrate|ring)\s+mode$/i.test(clean) ||
          /^(?:please\s+)?mute\s+(?:the\s+|my\s+)?phone$/i.test(clean)
        ) {
          const mode =
            /\bsilent\b|\bmute\b/i.test(clean)
              ? "SILENT"
              : /\bvibrate\b/i.test(clean)
              ? "VIBRATE"
              : "NORMAL";
          const ringRes = await mobileHarnessOrchestrator.handleRobotRpcRequest({
            callId: `mob_ring_${Date.now()}`,
            method: "mobile_set_ringer",
            params: { mode },
          });
          if (!ringRes.success) {
            executedActions.push("mobile_ringer_denied");
            return {
              spokenText: ringRes.error || `Could not change phone ringer mode to ${mode.toLowerCase()}.`,
              actions: executedActions,
            };
          }
          executedActions.push(`mobile_set_ringer: ${mode}`);
          return {
            spokenText: `Updated phone ringer mode to ${mode.toLowerCase()}.`,
            actions: executedActions,
          };
        }

        // 2g. Navigation
        if (/^(?:please\s+)?(?:navigate|directions|drive|route)\s+to\s+(.+)/i.test(clean)) {
          const destination = clean
            .replace(/^(?:please\s+)?(?:navigate|directions|drive|route)\s+to\s+/i, "")
            .trim();
          if (destination) {
            const navRes = await mobileHarnessOrchestrator.handleRobotRpcRequest({
              callId: `mob_nav_${Date.now()}`,
              method: "mobile_start_nav",
              params: { destination, mode: "driving" },
            });
            if (!navRes.success) {
              executedActions.push("mobile_start_nav_failed");
              return {
                spokenText: navRes.error || `Could not start navigation to ${destination}.`,
                actions: executedActions,
              };
            }
            executedActions.push(`mobile_start_nav: ${destination}`);
            return {
              spokenText: `Opening navigation to ${destination}.`,
              actions: executedActions,
            };
          }
        }

        // 2h. Focus / Pomodoro timer (explicit timer start)
        if (
          /^(?:please\s+)?(?:start|begin|set|run|launch)\b.*\b(?:timer|pomodoro|focus(?:\s+timer|\s+session)?)\b/i.test(
            clean
          ) ||
          /^(?:please\s+)?pomodoro\b/i.test(clean) ||
          /^\d+\s*(?:m|min|minute|minutes)\s+(?:focus|timer|pomodoro)\b/i.test(clean)
        ) {
          const mSec = lower.match(/\b(\d+)\s*(?:s|sec|secs|second|seconds)\b/);
          const mHr = lower.match(/\b(\d+)\s*(?:h|hr|hrs|hour|hours)\b/);
          const mMin = lower.match(/\b(\d+)\s*(?:m|minute|minutes|min)\b/);
          const totalSec = mSec
            ? parseInt(mSec[1]!, 10)
            : mHr
            ? parseInt(mHr[1]!, 10) * 3600
            : 0;
          if (totalSec > 0 && !/\b(?:pomodoro|focus)\b/i.test(clean)) {
            const tRes = await mobileHarnessOrchestrator.handleRobotRpcRequest({
              callId: `mob_tmr_${Date.now()}`,
              method: "mobile_set_timer",
              params: { seconds: totalSec, message: "Lobo Timer" },
            });
            if (!tRes.success) {
              executedActions.push("mobile_set_timer_failed");
              return {
                spokenText: tRes.error || `Could not start a ${totalSec}-second timer.`,
                actions: executedActions,
              };
            }
            const label = mHr ? `${mHr[1]}-hour` : `${totalSec}-second`;
            executedActions.push(`mobile_set_timer: ${label}`);
            return {
              spokenText: `Started a ${label} timer on your phone.`,
              actions: executedActions,
            };
          }
          const minutes = mMin ? parseInt(mMin[1]!, 10) : 25;
          const focusWidget = get().installedWidgets.find((w) =>
            w.manifest.name.toLowerCase().includes("focus")
          );
          if (focusWidget) {
            await get().setActiveWidget(focusWidget.manifest.id);
          }
          const pomoOk = await robotConnection.sendHarnessRpcRequest({
            callId: `vpomo_${Date.now()}`,
            method: "pomodoro_control",
            params: { action: "start", minutes, navigate: true },
          });
          if (!pomoOk) {
            executedActions.push("control_robot_pomodoro_failed");
            return {
              spokenText: "Lobo is not connected, so I could not start the focus timer.",
              actions: executedActions,
            };
          }
          executedActions.push(`control_robot_pomodoro: Started ${minutes}m focus`);
          return {
            spokenText: `Started a ${minutes}-minute focus timer on Lobo.`,
            actions: executedActions,
          };
        }

        // 2i. Save Note (strictly anchored so "open OneNote" or "do you remember..." is never hijacked)
        const noteMatch = clean.match(
          /^(?:please\s+)?(?:save\s+(?:a\s+)?(?:quick\s+)?note|take\s+(?:a\s+)?(?:quick\s+)?note|add\s+(?:a\s+)?(?:quick\s+)?note|write\s+(?:down|a\s+note)|note\s+down|jot\s+down|remind\s+me\s+to|remember\s+to)\b[:\s-]*(.+)$/i
        );
        if (noteMatch) {
          const txt = (noteMatch[1] ?? "").trim();
          if (txt) {
            const updatedNotes = `• ${txt}\n${get().quickNotes}`.trim();
            get().setQuickNotes(updatedNotes);
            await robotConnection.sendHarnessRpcRequest({
              callId: `vnote_${Date.now()}`,
              method: "save_note",
              params: { action: "add", title: "Voice Note", text: txt },
            });
            executedActions.push(`save_quick_note_to_robot: "${txt}"`);
            return { spokenText: `Saved note "${txt}" to your robot.`, actions: executedActions };
          }
        }

        // 2j. Trigger Automation or AI Briefing (anchored; never matches "run errands")
        const autoMatch = clean.match(
          /^(?:please\s+)?(?:run|execute|trigger)\s+(?:automation|workflow|script)\s+(.+)$/i
        );
        if (
          autoMatch ||
          /^(?:please\s+)?(?:give\s+me\s+(?:an?\s+)?|start\s+(?:an?\s+)?|run\s+(?:an?\s+)?)?(?:ai\s+)?briefing$/i.test(
            clean
          )
        ) {
          const scriptName = autoMatch?.[1]?.trim() || "AI Briefing";
          const autoRes = await mobileHarnessOrchestrator.executeSavedAutomation(scriptName);
          executedActions.push(
            autoRes.success ? `run_automation: ${autoRes.automationName || scriptName}` : `run_automation_failed: ${scriptName}`
          );
          return {
            spokenText: autoRes.success
              ? `Completed automation "${autoRes.automationName || scriptName}" (${autoRes.stepsExecuted}/${autoRes.totalSteps} steps verified).`
              : autoRes.error || `Could not find or run saved automation "${scriptName}".`,
            actions: executedActions,
          };
        }

        // 2k. Deterministic media fast path when no AI key is configured. Native
        // intent launch is useful offline, but it is deliberately reported as
        // unverified because playback itself still requires screen inspection.
        const deterministicMedia = inferDeterministicVoiceAction(clean);
        if (deterministicMedia?.type === "PLAY_MEDIA") {
          const query = String(deterministicMedia.params.query || "").trim();
          const app = String(deterministicMedia.params.app || "youtube").trim();
          const playRes = await mobilePartnerBridge.playMedia(query, app);
          executedActions.push(
            playRes.success
              ? `play_media_unverified_${app}: ${query}`
              : `play_media_failed_${app}: ${query}`
          );
          return {
            spokenText: playRes.success
              ? `I opened ${app} for "${query}", but playback still needs Screen Control verification.`
              : `I could not open ${app} for "${query}".`,
            actions: executedActions,
          };
        }

        // 2l. Open any phone app ("open YouTube", "open OneNote", "launch WhatsApp")
        const openAppMatch = clean.match(/^(?:please\s+)?(?:open|launch|start)\s+(.+)$/i);
        if (openAppMatch) {
          const appName = (openAppMatch[1] ?? "").trim();
          if (appName && appName.split(/\s+/).length <= 4) {
            const openRes = await mobilePartnerBridge.openApp(appName);
            if (openRes.success) {
              executedActions.push(`open_app: ${openRes.appName ?? appName}`);
              return {
                spokenText: `Opening ${openRes.appName ?? appName} on your phone.`,
                actions: executedActions,
              };
            }
            return {
              spokenText: openRes.error ?? `Could not find app "${appName}" on your phone.`,
              actions: executedActions,
            };
          }
        }

        // 2l. Web or YouTube search (explicit "play ..." routed via playMedia or AI loop instead)
        if (/^(?:please\s+)?(?:search(?:\s+for)?|google|look\s+up|youtube)\s+/i.test(clean)) {
          const isYoutube = /\byoutube\b/i.test(clean);
          const query = clean
            .replace(/^(?:please\s+)?(?:search(?:\s+for)?|google|look\s+up|youtube)\s+/i, "")
            .replace(/\s+on\s+(?:youtube|google)$/i, "")
            .trim();
          if (query) {
            const ok = await mobilePartnerBridge.searchWeb(query, isYoutube ? "youtube" : "google");
            if (ok) {
              executedActions.push(`search_${isYoutube ? "youtube" : "google"}: ${query}`);
              return {
                spokenText: `I opened ${isYoutube ? "YouTube" : "Google"} results for "${query}". I cannot verify a result without Screen Control.`,
                actions: executedActions,
              };
            }
          }
        }

        // 2m. Direct phone call / dialer
        if (/^(?:please\s+)?(?:call|dial)\s+/i.test(clean)) {
          const targetNum = clean.replace(/^(?:please\s+)?(?:call|dial)\s+/i, "").trim();
          if (targetNum) {
            const ok = await mobilePartnerBridge.makePhoneCall(targetNum, false);
            if (ok) {
              executedActions.push(`mobile_call: ${targetNum}`);
              return {
                spokenText: `Opening dialer for ${targetNum}.`,
                actions: executedActions,
              };
            }
          }
        }

        return null;
      };

      const finishCommand = async (
        spokenText: string,
        actions: string[],
        emotion: EmotionId = EmotionId.HAPPY,
        outcome: "done" | "failed" | "clarify" = "done",
        plan?: TaskPlan
      ): Promise<{ spokenText: string; actions: string[] }> => {
        recordConversationTurn(rawClean, clean, outcome, {
          ...(plan ? { plan } : {}),
          ...(coref.hintedTarget ? { targetDevice: coref.hintedTarget.toUpperCase() } : {}),
        });
        if (activeRemoteMobileGoalDepth === 0 && robotConnection.isConnected()) {
          await speakReplyAcrossOutputs(spokenText, emotion);
        }
        return { spokenText, actions };
      };

      if (coref.missingReferencePrompt) {
        return await finishCommand(
          coref.missingReferencePrompt,
          ["ask_clarification"],
          EmotionId.CURIOUS,
          "clarify"
        );
      }

      // 1. Pre-classify command for fast clarification, desktop (:8788) routing, and T0/T1 fast paths
      const preClass = classifyTask(clean, null, classifierCtx);
      if (preClass.tier === "CLARIFY") {
        return await finishCommand(
          preClass.plan.question || "Could you clarify what you want me to do?",
          ["ask_clarification"],
          EmotionId.CURIOUS,
          "clarify",
          preClass.plan
        );
      }

      const nvidiaKey = get().nvidiaApiKey.trim();
      const geminiKey = get().geminiApiKey.trim();
      const isDesktopWebAgentGoal =
        !mobilePartnerBridge.isNative() &&
        preClass.plan.kind !== "DIRECT_INTENT" &&
        preClass.plan.kind !== "FAST_PATH" &&
        preClass.plan.kind !== "CHAT_REPLY" &&
        preClass.plan.targetDevice !== "ROBOT";
      const prefersDesktopTask =
        activeRemoteMobileGoalDepth === 0 &&
        robotConnection.isDesktopHarnessConnected() &&
        ((preClass.tier === "T3" && preClass.plan.kind === "DESKTOP_DELEGATE") ||
          isDesktopWebAgentGoal);
      if (prefersDesktopTask) {
        const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
          "partner_agent_execute",
          { command: clean },
          DESKTOP_AGENT_RPC_TIMEOUT_MS
        );
        const pcObj = (pcRes.result || {}) as Record<string, any>;
        const pcReply = String(pcObj["spokenConfirmation"] || pcRes.error || "").trim();
        if (pcRes.success && pcReply) {
          executedActions.push(`desktop_partner: ${clean}`);
          return await finishCommand(pcReply, executedActions, EmotionId.HAPPY, "done", preClass.plan);
        }
        if (/cancel|interrupt|stopped/i.test(pcReply)) {
          return await finishCommand("Desktop task stopped.", [...executedActions, "desktop_partner_cancelled"], EmotionId.CURIOUS, "failed", preClass.plan);
        }
      }

      if (nvidiaKey || geminiKey) {
        try {
          const mobileCtx = await buildMobileGeminiContext();
          let usedKey = nvidiaKey || geminiKey;
          let gemTurn: GeminiVoiceTurnResponse | null = null;
          if (nvidiaKey) {
            try {
              gemTurn = await processTextWithGemini(clean, mobileCtx, nvidiaKey);
              usedKey = nvidiaKey;
            } catch (nvErr) {
              if (geminiKey) {
                gemTurn = await processTextWithGemini(clean, mobileCtx, geminiKey);
                usedKey = geminiKey;
              } else {
                throw nvErr;
              }
            }
          } else if (geminiKey) {
            gemTurn = await processTextWithGemini(clean, mobileCtx, geminiKey);
            usedKey = geminiKey;
          }
          if (gemTurn) {
            const loopRes = await runSmartAgentWithArtemis(
              gemTurn,
              clean,
              mobileCtx,
              usedKey,
              robotConnection.isConnected(),
              classifierCtx
            );
            executedActions.push(...loopRes.executedActions);
            recordConversationTurn(
              rawClean,
              clean,
              loopRes.executedActions.includes("ask_clarification") ? "clarify" : "done",
              {
                plan: preClass.plan,
                action: gemTurn.action,
                ...(coref.hintedTarget
                  ? { targetDevice: coref.hintedTarget.toUpperCase() }
                  : {}),
              }
            );
            return {
              spokenText: loopRes.finalReply,
              actions: executedActions,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "AI request failed";
          const isAuthFailure = msg.includes("401") || msg.includes("403");
          if (!isAuthFailure) {
            const offlineFallback = await tryOfflineQuickCommand();
            if (offlineFallback) {
              return await finishCommand(
                offlineFallback.spokenText,
                offlineFallback.actions,
                EmotionId.HAPPY,
                "done",
                preClass.plan
              );
            }
          }
          if (activeRemoteMobileGoalDepth === 0 && robotConnection.isDesktopHarnessConnected()) {
            const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
              "voice_text_turn",
              { command: clean },
              DESKTOP_AGENT_RPC_TIMEOUT_MS
            );
            const pcObj = (pcRes.result || {}) as Record<string, any>;
            const pcReply = String(pcObj["spokenReply"] || pcObj["spokenConfirmation"] || "").trim();
            if (pcRes.success && pcReply) {
              return await finishCommand(
                pcReply,
                [...executedActions, `desktop_fallback: ${clean}`],
                EmotionId.HAPPY,
                "done",
                preClass.plan
              );
            }
          }
          recordConversationTurn(rawClean, clean, "failed", { plan: preClass.plan });
          return {
            spokenText: `AI error: ${msg}`,
            actions: executedActions,
          };
        }
      }

      // 3. T0 (VOLUME / MEDIA_CONTROL / REPLY_NOTIFICATION) & T1 deterministic fast paths when AI key is unset
      if (preClass.tier === "T0") {
        if (preClass.plan.intentKind === "VOLUME") {
          const volReply = await applyT0VolumePlan(preClass.plan);
          return await finishCommand(
            volReply,
            [...executedActions, `volume_${preClass.plan.volumeAction?.direction ?? "up"}`],
            EmotionId.HAPPY,
            "done",
            preClass.plan
          );
        }
        const t0Act = preClass.plan.action;
        if (t0Act?.type === "MEDIA") {
          const t0Res = await executeT0DirectIntent(preClass.plan, mobilePartnerBridge);
          return await finishCommand(
            t0Res.spokenReply,
            [...executedActions, ...t0Res.executedActions],
            t0Res.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS,
            t0Res.status === "DONE" ? "done" : "failed",
            preClass.plan
          );
        }
        if (t0Act?.type === "REPLY_NOTIFICATION") {
          const outcome = await dispatchGeminiAction(t0Act);
          if (outcome.needsPermission) {
            void get().requestAppPermission(outcome.needsPermission);
          }
          return await finishCommand(
            outcome.detail || "Done.",
            outcome.logTag ? [...executedActions, outcome.logTag] : executedActions,
            outcome.ok ? EmotionId.HAPPY : EmotionId.CURIOUS,
            outcome.ok ? "done" : "failed",
            preClass.plan
          );
        }
      }

      if (preClass.tier === "T1") {
        const offlineCtx: GeminiContextSnapshot = {
          habits: get().habits.map((h) => h.name),
          widgets: get().installedWidgets.map((w) => w.manifest.name),
          persona,
        };
        const t1Res = await executeT1FastPath(preClass.plan, clean, offlineCtx, "", {
          bridge: mobilePartnerBridge,
        });
        if (t1Res.needsPermission === "ACCESSIBILITY") {
          void get().requestAppPermission("ACCESSIBILITY");
        }
        if (t1Res.status === "DONE" || t1Res.status === "FAILED" || t1Res.status === "NEEDS_PERMISSION") {
          return await finishCommand(
            t1Res.spokenReply,
            [...executedActions, ...t1Res.executedActions],
            t1Res.status === "DONE" ? EmotionId.HAPPY : EmotionId.CURIOUS,
            t1Res.status === "DONE" ? "done" : "failed",
            preClass.plan
          );
        }
      }

      const offlineMatch = await tryOfflineQuickCommand();
      if (offlineMatch) {
        return await finishCommand(
          offlineMatch.spokenText,
          offlineMatch.actions,
          EmotionId.HAPPY,
          "done",
          preClass.plan
        );
      }

      // 4. Desktop Harness (:8788) Relay when PC is paired on the same Wi-Fi
      if (activeRemoteMobileGoalDepth === 0 && robotConnection.isDesktopHarnessConnected()) {
        const pcRes = await robotConnection.sendDesktopHarnessRpcAndWait(
          "voice_text_turn",
          { command: clean },
          DESKTOP_AGENT_RPC_TIMEOUT_MS
        );
        const pcObj = (pcRes.result || {}) as Record<string, any>;
        const pcReply = String(pcObj["spokenReply"] || pcObj["spokenConfirmation"] || "").trim();
        if (pcRes.success && pcReply) {
          return await finishCommand(
            pcReply,
            [...executedActions, `desktop_agent: ${clean}`],
            EmotionId.HAPPY,
            "done",
            preClass.plan
          );
        }
      }

      // 5. Optional Cloud Gateway (:8787) fallback only when :8788 Desktop Harness is absent
      const gwFallback = await tryCloudGatewayFallback();
      if (gwFallback) {
        recordConversationTurn(rawClean, clean, "done", { plan: preClass.plan });
        return gwFallback;
      }

      recordConversationTurn(rawClean, clean, "failed", { plan: preClass.plan });
      return {
        spokenText: `Could not match "${clean}" to a phone app or built-in action. Add your NVIDIA or Gemini API key in Voice settings for full AI answers.`,
        actions: executedActions,
      };
    },
  };
});

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof WebSocket !== "undefined" &&
  !mobilePartnerBridge.isNative()
) {
  queueMicrotask(() => {
    void usePetBotStore.getState().autoDiscoverMesh();
  });
}
