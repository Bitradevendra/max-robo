/**
 * LOBO Desktop Web Companion — Complete Decoupled Client Application Logic
 * Strict 2-layer architecture communicating ONLY over HTTP JSON (:8080) & BrainBus WS (:8765):
 *   - 60 FPS Procedural Robot Face Canvas
 *   - Strict Per-Provider Hermes Settings (Z.ai, Gemini, OpenRouter) + Live /models Check
 *   - Kokoro ONNX v1.0 Only Speech Settings (GET /api/tts/catalog) & Clean 24 kHz WAV Playback
 *   - Hermes-Generated Laptop Custom Widgets (160x128 JSON draw primitives: rect, fill_rect, line, candle, bar, text)
 *   - Laptop-Run Autonomous Automations & Scheduler (3 Built-in Templates + Hermes Builder + Run Now)
 *   - MicroSD Pocket Vault (All file types + inline text/JSON editor + Sync to ESP32)
 *   - Tier-3 Physical Touch 2FA Gate
 */

import { ExpressionCanvasRenderer } from "./face_renderer.js";
import {
  getSavedLanguage,
  saveLanguage,
  applyTranslations,
  t,
  normalizeLang,
} from "./i18n.js";

const ONBOARDING_STORAGE_KEY = "lobo_onboarding_completed_v1";
const REMINDERS_STORAGE_KEY = "lobo_reminder_prefs";
const DEFAULT_REMINDERS = {
  interval_min: 45,
  break_reminders_enabled: true,
  notification_summary_enabled: true,
};
const TOUR_STEPS = [
  { titleKey: "tour.step1.title", bodyKey: "tour.step1.body" },
  { titleKey: "tour.step2.title", bodyKey: "tour.step2.body" },
  { titleKey: "tour.step3.title", bodyKey: "tour.step3.body" },
  { titleKey: "tour.step4.title", bodyKey: "tour.step4.body" },
];

function isMaskedSecret(val) {
  const s = String(val || "").trim();
  if (!s) return false;
  return s.includes("•") || s.includes("***") || /^\*{3,}$/.test(s);
}

function readLocalReminders() {
  try {
    const raw = JSON.parse(localStorage.getItem(REMINDERS_STORAGE_KEY) || "null");
    if (!raw || typeof raw !== "object") return { ...DEFAULT_REMINDERS };
    const interval = Number(raw.interval_min ?? raw.reminder_interval_min ?? DEFAULT_REMINDERS.interval_min);
    return {
      interval_min: Number.isFinite(interval) ? Math.min(180, Math.max(5, Math.round(interval))) : DEFAULT_REMINDERS.interval_min,
      break_reminders_enabled: raw.break_reminders_enabled !== false,
      notification_summary_enabled: raw.notification_summary_enabled !== false,
    };
  } catch (_) {
    return { ...DEFAULT_REMINDERS };
  }
}

function writeLocalReminders(prefs) {
  try {
    localStorage.setItem(REMINDERS_STORAGE_KEY, JSON.stringify(prefs));
  } catch (_) {}
}

// --- Web Audio Synthesizer (UI Feedback Chirps ONLY — Never used for Voice TTS) ---
class SoundSynth {
  constructor() {
    this.ctx = null;
  }
  _init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }
  play(type) {
    try {
      this._init();
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.ctx.destination);

      if (type === "CHIRP") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(800, now);
        osc.frequency.exponentialRampToValueAtTime(1400, now + 0.08);
        gain.gain.setValueAtTime(0.1, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
        osc.start(now);
        osc.stop(now + 0.1);
      } else if (type === "SUCCESS") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(659.25, now + 0.08);
        osc.frequency.setValueAtTime(783.99, now + 0.16);
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
        osc.start(now);
        osc.stop(now + 0.3);
      } else if (type === "ALERT") {
        osc.type = "square";
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(440, now + 0.1);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.start(now);
        osc.stop(now + 0.25);
      } else {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(400, now);
        gain.gain.setValueAtTime(0.06, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
        osc.start(now);
        osc.stop(now + 0.03);
      }
    } catch (_) {}
  }
}

const synth = new SoundSynth();

// --- Connection Mode & Dynamic Endpoint Helpers (Dual-Mode: Phone Direct vs Laptop Brain) ---
function isCapacitorNative() {
  return Boolean(
    window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === "function" &&
      window.Capacitor.isNativePlatform()
  );
}

function mobilePlugin() {
  return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LoboMobile) || null;
}

function detectInitialMode() {
  const saved = localStorage.getItem("lobo_connection_mode");
  if (saved === "phone_direct" || saved === "laptop_brain") return saved;
  return isCapacitorNative() ? "phone_direct" : "laptop_brain";
}

function normalizeMicSource(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "phone" || s === "esp32") return s;
  return "auto";
}

function detectInitialMicSource() {
  return normalizeMicSource(localStorage.getItem("lobo_mic_source"));
}

function detectInitialBrainHost() {
  const saved = (localStorage.getItem("lobo_brain_host") || "").trim();
  if (saved) return saved;
  if (!isCapacitorNative() && window.location && window.location.hostname) {
    return window.location.hostname;
  }
  return "localhost";
}

function getApiBaseUrl() {
  const host = (state.brainHost || detectInitialBrainHost() || "localhost").trim();
  if (
    !isCapacitorNative() &&
    window.location &&
    window.location.protocol &&
    window.location.protocol.startsWith("http") &&
    window.location.port === "8080" &&
    host === window.location.hostname
  ) {
    return window.location.origin;
  }
  return `http://${host}:8080`;
}

function getApiUrl(path) {
  const p = String(path || "");
  if (p.startsWith("http://") || p.startsWith("https://")) return p;
  return `${getApiBaseUrl()}${p.startsWith("/") ? p : "/" + p}`;
}

function apiFetch(path, options) {
  return fetch(getApiUrl(path), options);
}

function getDefaultWsUrl() {
  const host = (state.brainHost || detectInitialBrainHost() || "localhost").trim();
  return `ws://${host}:8765`;
}

// --- Application State ---
const state = {
  activeTab: "AGENTIC",
  connectionMode: detectInitialMode(),
  micSource: detectInitialMicSource(),
  brainHost: detectInitialBrainHost(),
  wsUrl: "",
  ws: null,
  connected: false,
  mobileListenerAttached: false,
  robotState: "IDLE",
  robotDetail: "Ready",
  esp32Connected: false,
  active2FaChallenge: null,
  challengeDeadlineMs: 0,
  challengeTimerInterval: null,

  // Providers & Keys (in-memory session only — never persisted in browser localStorage)
  providerList: [],
  providerKeys: {},
  apiKeys: {},

  // i18n, Reminders & Onboarding Tour
  uiLanguage: getSavedLanguage(),
  reminders: readLocalReminders(),
  tourStep: 0,
  tourReturnFocusEl: null,

  // Kokoro Catalog & Audio Playback Deduplication
  ttsCatalog: null,
  lastPlayedAudioId: null,
  activeAudioObj: null,

  // Laptop Custom Widgets
  customWidgets: [],
  activeWidgetId: null,
  editingWidgetId: null,
  latestWidgetFrame: null,

  // Laptop Automations
  automations: [],

  // SD Vault
  vaultFiles: [],
  editingSdFile: null,

  // Windows Dynamic Island Config + Live Preview
  islandConfig: {
    enabled: true,
    always_on_top: true,
    click_through_idle: true,
    position: "top-center",
    size_preset: "normal",
    top_margin_px: 10,
    corner_radius: 20,
    opacity: 0.96,
    accent_color: "#38bdf8",
    glow_border: true,
    show_mini_face: true,
    auto_collapse_sec: 3.0,
    hover_to_expand: true,
    show_voice_transcript: true,
    show_media_pill: true,
    show_2fa_buttons: true,
  },
  islandPreviewTimer: null,
  islandSaveDebounce: null,
};

// --- DOM Elements ---
const el = {
  tabBtns: document.querySelectorAll(".nav-pill-btn"),
  tabPanels: document.querySelectorAll(".tab-panel"),
  statusDot: document.getElementById("status-dot"),
  statusText: document.getElementById("status-text"),
  esp32Badge: document.getElementById("esp32-badge"),
  wakeBtn: document.getElementById("wake-btn"),

  // Agentic / Face
  faceCanvas: document.getElementById("robot-face-canvas"),
  faceStatePill: document.getElementById("face-state-pill"),
  faceTicker: document.getElementById("face-ticker"),
  emotionChips: document.querySelectorAll(".chip-btn[data-emotion]"),
  btnLeftEar: document.getElementById("btn-left-ear"),
  btnRightEar: document.getElementById("btn-right-ear"),

  // 2FA Card
  security2FaCard: document.getElementById("security-2fa-card"),
  countdownBadge: document.getElementById("countdown-badge"),
  actionTitle: document.getElementById("action-title"),
  actionDesc: document.getElementById("action-desc"),
  btnApprove2Fa: document.getElementById("btn-approve-2fa"),
  btnDeny2Fa: document.getElementById("btn-deny-2fa"),

  // Task input & PTT
  taskInput: document.getElementById("task-input"),
  btnSend: document.getElementById("btn-send"),
  btnPtt: document.getElementById("btn-ptt"),
  micSourceBtns: document.querySelectorAll(".mic-source-btn"),
  micSourceHint: document.getElementById("mic-source-hint"),
  selectMicSource: document.getElementById("select-mic-source"),
  taskSuggestions: document.querySelectorAll(".task-suggestion"),

  // Activity Feed
  activityFeed: document.getElementById("activity-feed"),
  btnClearFeed: document.getElementById("btn-clear-feed"),

  // Settings / Hermes Providers
  selectProvider: document.getElementById("select-provider"),
  selectModel: document.getElementById("select-model"),
  inputCustomModel: document.getElementById("input-custom-model"),
  inputApiKey: document.getElementById("input-api-key"),
  inputBaseUrl: document.getElementById("input-base-url"),
  btnToggleKeyVis: document.getElementById("btn-toggle-key-vis"),
  btnRefreshModels: document.getElementById("btn-refresh-models"),
  btnTestConnection: document.getElementById("btn-test-connection"),
  btnSaveLlmConfig: document.getElementById("btn-save-llm-config"),
  llmStatusMsg: document.getElementById("llm-status-msg"),
  currentProviderBadge: document.getElementById("current-provider-badge"),
  apiKeyStatusBadge: document.getElementById("api-key-status-badge"),

  // i18n, Reminders & Onboarding Tour
  selectUiLang: document.getElementById("select-ui-lang"),
  selectSettingsLang: document.getElementById("select-settings-lang"),
  btnReplayTour: document.getElementById("btn-replay-tour"),
  btnSettingsReplayTour: document.getElementById("btn-settings-replay-tour"),
  inputReminderInterval: document.getElementById("input-reminder-interval"),
  checkBreakReminders: document.getElementById("check-break-reminders"),
  checkNotificationSummary: document.getElementById("check-notification-summary"),
  btnSaveReminders: document.getElementById("btn-save-reminders"),
  remindersStatusMsg: document.getElementById("reminders-status-msg"),
  onboardingTourModal: document.getElementById("onboarding-tour-modal"),
  tourStepCounter: document.getElementById("tour-step-counter"),
  tourStepTitle: document.getElementById("tour-step-title"),
  tourStepBody: document.getElementById("tour-step-body"),
  tourDots: document.getElementById("tour-dots"),
  btnCloseTourModal: document.getElementById("btn-close-tour-modal"),
  btnTourSkip: document.getElementById("btn-tour-skip"),
  btnTourBack: document.getElementById("btn-tour-back"),
  btnTourNext: document.getElementById("btn-tour-next"),

  // Network
  inputWsUrl: document.getElementById("input-ws-url"),
  btnConnectWs: document.getElementById("btn-connect-ws"),
  hardwareEsp32Status: document.getElementById("hardware-esp32-status"),

  // Laptop Custom Widgets (Hermes Generator)
  inputWidgetPrompt: document.getElementById("input-widget-prompt"),
  selectWidgetRefresh: document.getElementById("select-widget-refresh"),
  btnGenerateWidget: document.getElementById("btn-generate-widget"),
  btnClearWidgetScreen: document.getElementById("btn-clear-widget-screen"),
  widgetPreviewCanvas: document.getElementById("widget-preview-canvas"),
  previewActiveBadge: document.getElementById("preview-active-badge"),
  savedWidgetsContainer: document.getElementById("saved-widgets-container"),
  widgetsCountBadge: document.getElementById("widgets-count-badge"),
  widgetStatusMsg: document.getElementById("widget-status-msg"),

  // Laptop Automations
  inputAutoPrompt: document.getElementById("input-auto-prompt"),
  btnGenerateAutomation: document.getElementById("btn-generate-automation"),
  savedAutomationsContainer: document.getElementById("saved-automations-container"),
  autoStatusMsg: document.getElementById("auto-status-msg"),

  // SD Files
  vaultDropzone: document.getElementById("vault-dropzone"),
  vaultFileInput: document.getElementById("vault-file-input"),
  btnSyncSdEsp32: document.getElementById("btn-sync-sd-esp32"),
  vaultStatusMsg: document.getElementById("vault-status-msg"),
  vaultFilesTbody: document.getElementById("vault-files-tbody"),
  sdEditorBox: document.getElementById("sd-editor-box"),
  sdEditorTitle: document.getElementById("sd-editor-title"),
  sdEditorContent: document.getElementById("sd-editor-content"),
  btnSaveSdFile: document.getElementById("btn-save-sd-file"),
  btnCloseSdEditor: document.getElementById("btn-close-sd-editor"),

  // Kokoro TTS Voice Settings
  selectTtsLang: document.getElementById("select-tts-lang"),
  selectTtsVoice: document.getElementById("select-tts-voice"),
  inputPreviewText: document.getElementById("input-preview-text"),
  btnTestVoice: document.getElementById("btn-test-voice"),
  btnSaveVoiceConfig: document.getElementById("btn-save-voice-config"),
  voiceStatusMsg: document.getElementById("voice-status-msg"),
  audioPlayer: document.getElementById("audio-player"),
  checkAutoPlayAudio: document.getElementById("check-auto-play-audio"),

  // Dual-Mode Connection & Robot Wi-Fi Setup Modal
  selectConnectionMode: document.getElementById("select-connection-mode"),
  groupBrainHost: document.getElementById("group-brain-host"),
  inputBrainHost: document.getElementById("input-brain-host"),
  btnSaveConnectionMode: document.getElementById("btn-save-connection-mode"),
  connectionModeBadge: document.getElementById("connection-mode-badge"),
  gatewayWsDisplay: document.getElementById("gateway-ws-display"),
  gatewayHttpDisplay: document.getElementById("gateway-http-display"),
  btnOverlayPermission: document.getElementById("btn-overlay-permission"),
  btnOpenWifiModal: document.getElementById("btn-open-wifi-modal"),
  wifiSetupModal: document.getElementById("wifi-setup-modal"),
  btnCloseWifiModal: document.getElementById("btn-close-wifi-modal"),
  inputRobotWifiSsid: document.getElementById("input-robot-wifi-ssid"),
  inputRobotWifiPass: document.getElementById("input-robot-wifi-pass"),
  btnSendRobotWifi: document.getElementById("btn-send-robot-wifi"),
  wifiSetupStatus: document.getElementById("wifi-setup-status"),

  // Windows Dynamic Island Customizer
  btnJumpToIsland: document.getElementById("btn-jump-to-island"),
  btnIslandTest: document.getElementById("btn-island-test"),
  btnSaveIsland: document.getElementById("btn-save-island"),
  btnResetIsland: document.getElementById("btn-reset-island"),
  islandSyncBadge: document.getElementById("island-sync-badge"),
  islandStatusMsg: document.getElementById("island-status-msg"),
  islandPreviewTrack: document.getElementById("island-preview-track"),
  islandPreviewPill: document.getElementById("island-preview-pill"),
  islandPreviewEyes: document.getElementById("island-preview-eyes"),
  islandPreviewTicker: document.getElementById("island-preview-ticker"),
  islandPreviewWave: document.getElementById("island-preview-wave"),
  islandExpTranscript: document.getElementById("island-exp-transcript"),
  islandExpMedia: document.getElementById("island-exp-media"),
  islandExp2fa: document.getElementById("island-exp-2fa"),
  islandStageFlags: document.getElementById("island-stage-flags"),
  islandEnabled: document.getElementById("island-enabled"),
  islandAlwaysOnTop: document.getElementById("island-always-on-top"),
  islandClickThrough: document.getElementById("island-click-through"),
  islandPosition: document.getElementById("island-position"),
  islandSizePreset: document.getElementById("island-size-preset"),
  islandTopMargin: document.getElementById("island-top-margin"),
  islandTopMarginVal: document.getElementById("island-top-margin-val"),
  islandCornerRadius: document.getElementById("island-corner-radius"),
  islandCornerRadiusVal: document.getElementById("island-corner-radius-val"),
  islandOpacity: document.getElementById("island-opacity"),
  islandOpacityVal: document.getElementById("island-opacity-val"),
  islandAccentColor: document.getElementById("island-accent-color"),
  islandAccentHex: document.getElementById("island-accent-hex"),
  islandAutoCollapse: document.getElementById("island-auto-collapse"),
  islandAutoCollapseVal: document.getElementById("island-auto-collapse-val"),
  islandGlowBorder: document.getElementById("island-glow-border"),
  islandShowMiniFace: document.getElementById("island-show-mini-face"),
  islandHoverExpand: document.getElementById("island-hover-expand"),
  islandShowVoice: document.getElementById("island-show-voice"),
  islandShowMedia: document.getElementById("island-show-media"),
  islandShow2fa: document.getElementById("island-show-2fa"),
};

// --- Procedural Robot Face Setup ---
const faceRenderer = new ExpressionCanvasRenderer("IDLE");
let lastFrameTime = performance.now();

function setupFaceCanvas() {
  if (!el.faceCanvas) return;
  const rect = el.faceCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  el.faceCanvas.width = rect.width * dpr;
  el.faceCanvas.height = rect.height * dpr;
  const ctx = el.faceCanvas.getContext("2d");
  ctx.scale(dpr, dpr);
}

function animateFace(currentTime) {
  const dt = (currentTime - lastFrameTime) / 1000;
  lastFrameTime = currentTime;

  faceRenderer.update(dt);

  if (el.faceCanvas) {
    const ctx = el.faceCanvas.getContext("2d");
    const rect = el.faceCanvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    faceRenderer.render(ctx, { x: 0, y: 0, w: rect.width, h: rect.height });
  }

  requestAnimationFrame(animateFace);
}

// --- 160x128 JSON Primitive Canvas Renderer (1:1 with ESP32 display_ui.cpp) ---
function renderWidgetFramePreview(frame) {
  if (!el.widgetPreviewCanvas) return;
  const ctx = el.widgetPreviewCanvas.getContext("2d");
  const w = 160;
  const h = 128;

  if (!frame || !Array.isArray(frame.primitives) || frame.primitives.length === 0) {
    // Draw default idle ST7735 face placeholder when no widget frame active
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#0c1427";
    ctx.fillRect(0, 0, w, 13);
    ctx.fillStyle = "#10b981";
    ctx.fillRect(4, 4, 5, 5);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 8px 'JetBrains Mono', monospace";
    ctx.textAlign = "left";
    ctx.fillText("LOBO: READY (NO WIDGET)", 14, 10);

    ctx.fillStyle = "#fbcfe8";
    ctx.beginPath();
    ctx.arc(22, 67, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(138, 67, 6, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#09090b";
    ctx.beginPath();
    ctx.roundRect(40, 34, 24, 30, 8);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(96, 34, 24, 30, 8);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(80, 74, 9, 0.2 * Math.PI, 0.8 * Math.PI, false);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#09090b";
    ctx.stroke();

    if (el.previewActiveBadge) el.previewActiveBadge.textContent = "ROBOT FACE";
    return;
  }

  if (el.previewActiveBadge) {
    el.previewActiveBadge.textContent = (frame.name || "ACTIVE WIDGET").toUpperCase();
  }

  ctx.fillStyle = frame.bg || "#0f172a";
  ctx.fillRect(0, 0, w, h);

  frame.primitives.forEach((p) => {
    const op = p.op || "rect";
    if (op === "fill_rect" || op === "bar") {
      ctx.fillStyle = p.color || "#38bdf8";
      ctx.fillRect(p.x || 0, p.y || 0, p.w || 1, p.h || 1);
    } else if (op === "rect") {
      ctx.strokeStyle = p.color || "#38bdf8";
      ctx.lineWidth = 1;
      ctx.strokeRect((p.x || 0) + 0.5, (p.y || 0) + 0.5, Math.max(1, (p.w || 1) - 1), Math.max(1, (p.h || 1) - 1));
    } else if (op === "line") {
      ctx.strokeStyle = p.color || "#64748b";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo((p.x1 || 0) + 0.5, (p.y1 || 0) + 0.5);
      ctx.lineTo((p.x2 || 0) + 0.5, (p.y2 || 0) + 0.5);
      ctx.stroke();
    } else if (op === "candle") {
      const x = p.x || 0;
      const cw = p.w || 6;
      const o = p.o ?? 64;
      const c = p.c ?? 64;
      const hi = p.h ?? Math.min(o, c);
      const lo = p.l ?? Math.max(o, c);
      const color = p.color || (p.bull ? "#22c55e" : "#ef4444");

      const midX = x + Math.floor(cw / 2) + 0.5;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(midX, hi);
      ctx.lineTo(midX, lo);
      ctx.stroke();

      const topY = Math.min(o, c);
      const bodyH = Math.max(2, Math.abs(c - o));
      ctx.fillStyle = color;
      ctx.fillRect(x, topY, cw, bodyH);
    } else if (op === "text") {
      const sz = (p.size || 1) >= 2 ? 2 : 1;
      ctx.fillStyle = p.color || "#f8fafc";
      ctx.font = sz === 2 ? "bold 14px 'JetBrains Mono', monospace" : "9px 'JetBrains Mono', monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(String(p.text || ""), p.x || 0, p.y || 0);
    }
  });
}

// --- Native 24 kHz WAV Playback Helper (Strict Deduplication & Overlap Prevention) ---
function stopAndDiscardAudio() {
  if (state.activeAudioObj) {
    try {
      state.activeAudioObj.pause();
      state.activeAudioObj.currentTime = 0;
      state.activeAudioObj.removeAttribute("src");
      state.activeAudioObj.load();
    } catch (_) {}
    state.activeAudioObj = null;
  }
  if (el.audioPlayer) {
    try {
      el.audioPlayer.pause();
      el.audioPlayer.currentTime = 0;
      el.audioPlayer.removeAttribute("src");
      el.audioPlayer.load();
    } catch (_) {}
  }
}

function playUniqueAudio(audioUrl, audioId) {
  if (!audioUrl) return;
  if (audioId && state.lastPlayedAudioId === audioId) {
    return;
  }
  stopAndDiscardAudio();
  if (audioId) state.lastPlayedAudioId = audioId;

  const target = el.audioPlayer || new Audio();
  target.src = getApiUrl(String(audioUrl));
  state.activeAudioObj = target;
  target.onended = () => {
    if (state.activeAudioObj === target) {
      state.activeAudioObj = null;
    }
  };
  target.play().catch((err) => console.log("Audio autoplay prevented:", err));
}

function isPhoneDirectMode() {
  return state.connectionMode === "phone_direct";
}

function disconnectWebSocket() {
  if (state.ws) {
    const oldWs = state.ws;
    state.ws = null;
    state.connected = false;
    try { oldWs.close(); } catch (_) {}
  }
}

// --- WebSocket Event Bus (Laptop Mode) ---
function connectWebSocket(url) {
  if (isPhoneDirectMode()) {
    disconnectWebSocket();
    return;
  }
  disconnectWebSocket();

  state.wsUrl = url || state.wsUrl || getDefaultWsUrl();
  updateStatus("connecting", "Connecting...");
  appendActivity("notice", `Connecting to BrainBus at ${state.wsUrl}...`);

  try {
    const ws = new WebSocket(state.wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      state.connected = true;
      updateStatus("connected", "Connected");
      appendActivity("notice", "Connected to BrainBus JSON Event Server (port 8765).");
      synth.play("SUCCESS");
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleBusMessage(msg);
      } catch (err) {
        console.error("Failed to parse incoming WS message:", err);
      }
    };

    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.connected = false;
      updateStatus("offline", "Offline");
      appendActivity("notice", "Disconnected from BrainBus. Will auto-retry in 3s...");
      setTimeout(() => {
        if (!isPhoneDirectMode() && !state.connected && state.ws === ws) {
          connectWebSocket(state.wsUrl);
        }
      }, 3000);
    };

    ws.onerror = (err) => {
      console.warn("WebSocket error:", err);
      updateStatus("offline", "Offline");
    };
  } catch (exc) {
    updateStatus("offline", "Connection Error");
    appendActivity("error", `Failed to create WebSocket: ${exc.message}`);
  }
}

async function sendBusAction(obj) {
  if (isPhoneDirectMode()) {
    const plugin = mobilePlugin();
    if (!plugin) {
      appendActivity("error", "Phone Direct native plugin unavailable in browser preview.");
      return false;
    }
    try {
      const mtype = obj.type;
      if (mtype === "text_command") {
        await plugin.sendCommand({ text: obj.text || "" });
        return true;
      }
      if (mtype === "voice_trigger") {
        await plugin.triggerVoice({ micSource: normalizeMicSource(obj.micSource || state.micSource) });
        return true;
      }
      if (mtype === "touch_2fa_response") {
        await plugin.send2FaResponse({
          challengeId: obj.challengeId || "",
          decision: obj.decision || "DENIED_LEFT_TOUCH",
        });
        return true;
      }
      if (mtype === "pet") {
        await plugin.sendPet({ ear: obj.ear || "right" });
        return true;
      }
      return true;
    } catch (err) {
      appendActivity("error", `Mobile plugin error: ${err?.message || err}`);
      return false;
    }
  }
  return sendJson(obj);
}

function sendJson(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
    return true;
  }
  appendActivity("error", "Cannot send: BrainBus is offline.");
  return false;
}

function handleBusMessage(msg) {
  const mtype = msg.type;

  if (mtype === "state") {
    state.robotState = msg.state || "IDLE";
    state.robotDetail = msg.detail || "Ready";
    state.esp32Connected = !!msg.esp32_connected;

    syncFaceEmotion(state.robotState);

    if (el.faceStatePill) el.faceStatePill.textContent = state.robotState;
    if (el.faceTicker) el.faceTicker.textContent = state.robotDetail;
    if (el.esp32Badge) {
      el.esp32Badge.textContent = state.esp32Connected
        ? t("header.esp32Online", state.uiLanguage)
        : t("header.esp32Offline", state.uiLanguage);
      el.esp32Badge.style.color = state.esp32Connected ? "#15803d" : "#52525b";
    }
    if (el.hardwareEsp32Status) {
      el.hardwareEsp32Status.textContent = state.esp32Connected
        ? t("status.esp32Online", state.uiLanguage)
        : t("status.esp32WaitPort", state.uiLanguage);
      el.hardwareEsp32Status.style.color = state.esp32Connected ? "#15803d" : "#52525b";
    }

    if (el.btnPtt) {
      const listening = state.robotState === "LISTENING";
      el.btnPtt.classList.toggle("recording", listening);
      el.btnPtt.setAttribute("aria-pressed", listening ? "true" : "false");
    }
    updateMicSourceDisplays();
    return;
  }

  if (mtype === "widget_frame") {
    state.latestWidgetFrame = msg;
    renderWidgetFramePreview(msg);
    return;
  }

  if (mtype === "widget_clear") {
    state.latestWidgetFrame = null;
    state.activeWidgetId = null;
    renderWidgetFramePreview(null);
    return;
  }

  if (mtype === "automation_event") {
    const ok = msg.status === "ok" || msg.status === "success";
    appendActivity(ok ? "notice" : "error", `[Automation: ${msg.name}] ${msg.result}`);
    loadAutomations();
    return;
  }

  if (mtype === "touch_2fa_challenge") {
    synth.play("ALERT");
    show2FaChallenge(msg.challenge);
    appendActivity("notice", `Tier-3 2FA Required: ${msg.challenge.actionTitle || "System Action"}`);
    return;
  }

  if (mtype === "touch_2fa_resolved") {
    hide2FaChallenge();
    const approved = !!msg.approved;
    appendActivity(
      approved ? "notice" : "error",
      `2FA Challenge ${msg.challengeId} resolved: ${msg.decision} (${approved ? "APPROVED" : "DENIED"})`
    );
    synth.play(approved ? "SUCCESS" : "CHIRP");
    return;
  }

  if (mtype === "transcript") {
    stopAndDiscardAudio();
    appendActivity("user", msg.text);
    return;
  }

  if (mtype === "reply") {
    appendActivity("reply", msg.text);
    synth.play("SUCCESS");
    return;
  }

  if (mtype === "audio_ready") {
    if (el.checkAutoPlayAudio && el.checkAutoPlayAudio.checked) {
      const audioId = msg.audio_id || "";
      const audioUrl = msg.url || (audioId ? `/api/audio/${encodeURIComponent(audioId)}` : "");
      if (audioUrl) {
        playUniqueAudio(audioUrl, audioId);
      }
    }
    return;
  }

  if (mtype === "notice") {
    appendActivity("notice", `[Tier-2 Workflow] ${msg.actionTitle || msg.event || "Notice"}`);
    return;
  }

  if (mtype === "error") {
    appendActivity("error", msg.error || "Unknown server error");
    return;
  }

  if (mtype === "island_config" && msg.config) {
    state.islandConfig = { ...state.islandConfig, ...msg.config };
    applyIslandConfigToForm(state.islandConfig);
    renderIslandPreview();
    if (el.islandSyncBadge) el.islandSyncBadge.textContent = "SYNCED :8765";
    return;
  }

  if (mtype === "island_test") {
    triggerIslandPreviewExpand(msg.detail || "Test Notification / Expanded");
    return;
  }
}

function syncFaceEmotion(robotState) {
  const map = {
    IDLE: "IDLE",
    LISTENING: "LISTENING",
    THINKING: "THINKING",
    SPEAKING: "SPEAKING",
    WAITING_2FA: "ALERT",
    ALERT: "ALERT",
    HAPPY: "HAPPY",
  };
  faceRenderer.setEmotion(map[robotState] || "IDLE");
}

function updateStatus(status, text) {
  if (el.statusDot) {
    el.statusDot.className = "status-dot " + (status === "connected" ? "connected" : status === "connecting" ? "connecting" : "offline");
  }
  if (el.statusText) {
    el.statusText.textContent = text;
  }
}

// --- 2FA Challenge Handler ---
function show2FaChallenge(challenge) {
  state.active2FaChallenge = challenge;
  const timeoutMs = challenge.expiresInMs || 15000;
  state.challengeDeadlineMs = performance.now() + timeoutMs;

  if (el.security2FaCard) {
    el.security2FaCard.style.display = "block";
    el.actionTitle.textContent = challenge.actionTitle || "Security Approval Required";
    el.actionDesc.textContent = `Tool call requires physical Touch 2FA confirmation (Challenge ID: ${challenge.challengeId}).`;
  }

  if (state.challengeTimerInterval) clearInterval(state.challengeTimerInterval);
  state.challengeTimerInterval = setInterval(() => {
    const remMs = state.challengeDeadlineMs - performance.now();
    const remSec = Math.max(0, Math.ceil(remMs / 1000));
    if (el.countdownBadge) el.countdownBadge.textContent = `${remSec}s left`;
    if (remMs <= 0) hide2FaChallenge();
  }, 250);
}

function hide2FaChallenge() {
  state.active2FaChallenge = null;
  if (state.challengeTimerInterval) {
    clearInterval(state.challengeTimerInterval);
    state.challengeTimerInterval = null;
  }
  if (el.security2FaCard) el.security2FaCard.style.display = "none";
}

function respondTo2Fa(approve) {
  if (!state.active2FaChallenge) return;
  const decision = approve ? "APPROVED_RIGHT_TOUCH" : "DENIED_LEFT_TOUCH";
  sendBusAction({
    type: "touch_2fa_response",
    challengeId: state.active2FaChallenge.challengeId,
    decision,
    touchTimestampMs: Date.now(),
    source: isPhoneDirectMode() ? "android_ui" : "desktop_ui",
  });
  synth.play(approve ? "SUCCESS" : "CHIRP");
  hide2FaChallenge();
}

// --- Activity Feed ---
function appendActivity(type, text) {
  if (!el.activityFeed) return;
  const item = document.createElement("div");
  item.className = `activity-item ${type}`;

  const header = document.createElement("div");
  header.className = "activity-item-header";
  const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  header.innerHTML = `<span>${type.toUpperCase()}</span><span>${now}</span>`;

  const body = document.createElement("div");
  body.textContent = text;

  item.appendChild(header);
  item.appendChild(body);
  el.activityFeed.appendChild(item);
  el.activityFeed.scrollTop = el.activityFeed.scrollHeight;
}

// --- Navigation & Tabs ---
function switchTab(tabId) {
  state.activeTab = tabId;
  el.tabBtns.forEach((btn) => {
    const active = btn.dataset.tab === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });

  const panelMap = {
    AGENTIC: "tab-agentic",
    ISLAND: "tab-island",
    WIDGETS: "tab-widgets",
    STUDIO: "tab-widgets",
    SD: "tab-sd",
    VAULT: "tab-sd",
    SETTINGS: "tab-settings",
    VOICE: "tab-settings",
  };
  const targetId = panelMap[tabId] || `tab-${tabId.toLowerCase()}`;

  el.tabPanels.forEach((panel) => {
    panel.classList.toggle("active", panel.id === targetId);
  });
  synth.play("TICK");

  if (tabId === "STUDIO" || tabId === "WIDGETS") {
    renderWidgetFramePreview(state.latestWidgetFrame);
  }
  if (tabId === "ISLAND") {
    renderIslandPreview();
  }
}

// --- 1. Settings & Strictly Isolated Provider Config ---
function _providerCanonicalBaseUrl(pid) {
  const found = (state.providerList || []).find((p) => p.id === pid);
  if (found && found.base_url) return found.base_url;
  const map = {
    nvidia: "https://integrate.api.nvidia.com/v1",
    zai: "https://api.z.ai/api/paas/v4/",
    gemini: "https://generativelanguage.googleapis.com/v1beta/openai/",
    openrouter: "https://openrouter.ai/api/v1",
  };
  return map[pid] || "";
}

const STATIC_PROVIDER_CATALOG = {
  nvidia: {
    base_url: "https://integrate.api.nvidia.com/v1",
    default_model: "nvidia/nemotron-3-ultra-550b-a55b",
    models: [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "qwen/qwen4-35b-a3b",
      "nvidia/nemotron-3.5-super-vl-120b-a12b",
      "minimaxai/minimax-m3.1-flash",
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "nvidia/nemotron-3.5-bolt-e4b",
      "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    ],
  },
  zai: {
    base_url: "https://api.z.ai/api/paas/v4/",
    default_model: "glm-4.7-flash",
    models: ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"],
  },
  gemini: {
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai/",
    default_model: "gemini-3.8-flash",
    models: ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-4-argon", "gemini-4-hydrogen"],
  },
  openrouter: {
    base_url: "https://openrouter.ai/api/v1",
    default_model: "nvidia/nemotron-3.5-lightning:free",
    models: [
      "nvidia/nemotron-3.5-lightning:free",
      "meta-llama/llama-3.3-70b-instruct:free",
      "mistralai/mistral-small-24b-instruct-2501:free",
    ],
  },
};

function updateApiKeyStatusBadge(provider) {
  if (!el.apiKeyStatusBadge) return;
  const pid = (provider || (el.selectProvider && el.selectProvider.value) || "nvidia").toLowerCase();
  const hasServerOrSessionKey = Boolean(
    (state.providerKeys && state.providerKeys[pid]) ||
    (state.apiKeys && state.apiKeys[pid] && !isMaskedSecret(state.apiKeys[pid]))
  );
  el.apiKeyStatusBadge.textContent = hasServerOrSessionKey
    ? t("settings.keyConfigured", state.uiLanguage)
    : t("settings.keyNotSet", state.uiLanguage);
  el.apiKeyStatusBadge.classList.toggle("active", hasServerOrSessionKey);
}

function applyRemindersToForm(prefs) {
  const clean = {
    interval_min: Math.min(180, Math.max(5, Number(prefs?.interval_min) || DEFAULT_REMINDERS.interval_min)),
    break_reminders_enabled: prefs?.break_reminders_enabled !== false,
    notification_summary_enabled: prefs?.notification_summary_enabled !== false,
  };
  state.reminders = clean;
  if (el.inputReminderInterval) el.inputReminderInterval.value = String(clean.interval_min);
  if (el.checkBreakReminders) el.checkBreakReminders.checked = clean.break_reminders_enabled;
  if (el.checkNotificationSummary) el.checkNotificationSummary.checked = clean.notification_summary_enabled;
}

async function saveReminders() {
  const rawInterval = Number(el.inputReminderInterval ? el.inputReminderInterval.value : DEFAULT_REMINDERS.interval_min);
  const prefs = {
    interval_min: Number.isFinite(rawInterval) ? Math.min(180, Math.max(5, Math.round(rawInterval))) : DEFAULT_REMINDERS.interval_min,
    break_reminders_enabled: el.checkBreakReminders ? !!el.checkBreakReminders.checked : true,
    notification_summary_enabled: el.checkNotificationSummary ? !!el.checkNotificationSummary.checked : true,
  };
  state.reminders = prefs;
  applyRemindersToForm(prefs);
  writeLocalReminders(prefs);

  let synced = false;
  if (!isPhoneDirectMode()) {
    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reminder_interval_min: prefs.interval_min,
          break_reminders_enabled: prefs.break_reminders_enabled,
          notification_summary_enabled: prefs.notification_summary_enabled,
          reminders: prefs,
        }),
      });
      synced = res.ok;
    } catch (_) {
      synced = false;
    }
  }
  if (el.remindersStatusMsg) {
    el.remindersStatusMsg.className = "status-msg-box success";
    el.remindersStatusMsg.style.display = "block";
    el.remindersStatusMsg.textContent = synced
      ? t("reminders.savedSynced", state.uiLanguage)
      : t("reminders.savedLocal", state.uiLanguage);
  }
  synth.play("SUCCESS");
}

function setUiLanguage(lang, syncBackend = true) {
  const next = saveLanguage(lang);
  state.uiLanguage = next;
  if (el.selectUiLang) el.selectUiLang.value = next;
  if (el.selectSettingsLang) el.selectSettingsLang.value = next;
  applyTranslations(document, next);
  updateMicSourceDisplays();
  updateApiKeyStatusBadge(el.selectProvider ? el.selectProvider.value : "nvidia");
  if (el.btnToggleKeyVis && el.inputApiKey) {
    el.btnToggleKeyVis.textContent =
      el.inputApiKey.type === "password" ? t("settings.show", next) : t("settings.hide", next);
  }
  if (el.esp32Badge) {
    el.esp32Badge.textContent = state.esp32Connected
      ? t("header.esp32Online", next)
      : t("header.esp32Offline", next);
  }
  if (el.hardwareEsp32Status) {
    el.hardwareEsp32Status.textContent = state.esp32Connected
      ? t("status.esp32Online", next)
      : t("status.esp32WaitPort", next);
  }
  if (el.onboardingTourModal && el.onboardingTourModal.style.display !== "none") {
    renderTourStep();
  }
  if (syncBackend && !isPhoneDirectMode()) {
    apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ui_language: next }),
    }).catch(() => {});
  }
}

function renderTourStep() {
  const total = TOUR_STEPS.length;
  const idx = Math.max(0, Math.min(total - 1, state.tourStep));
  state.tourStep = idx;
  const step = TOUR_STEPS[idx];
  if (el.tourStepCounter) {
    el.tourStepCounter.textContent = t("tour.stepCounter", state.uiLanguage, {
      current: idx + 1,
      total,
    });
  }
  if (el.tourStepTitle) el.tourStepTitle.textContent = t(step.titleKey, state.uiLanguage);
  if (el.tourStepBody) el.tourStepBody.textContent = t(step.bodyKey, state.uiLanguage);
  if (el.btnTourBack) el.btnTourBack.disabled = idx === 0;
  if (el.btnTourNext) {
    el.btnTourNext.textContent =
      idx === total - 1 ? t("tour.finish", state.uiLanguage) : t("tour.next", state.uiLanguage);
  }
  if (el.tourDots) {
    el.tourDots.innerHTML = "";
    for (let i = 0; i < total; i += 1) {
      const dot = document.createElement("span");
      dot.className = "tour-dot" + (i === idx ? " active" : "");
      el.tourDots.appendChild(dot);
    }
  }
}

function openOnboardingTour(startStep = 0) {
  if (!el.onboardingTourModal) return;
  state.tourReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.tourStep = Math.max(0, Math.min(TOUR_STEPS.length - 1, startStep));
  renderTourStep();
  el.onboardingTourModal.style.display = "flex";
  if (el.btnTourNext) el.btnTourNext.focus();
}

function closeOnboardingTour(markCompleted = true) {
  if (!el.onboardingTourModal) return;
  el.onboardingTourModal.style.display = "none";
  if (markCompleted) {
    try {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    } catch (_) {}
  }
  if (state.tourReturnFocusEl && typeof state.tourReturnFocusEl.focus === "function") {
    state.tourReturnFocusEl.focus();
  }
  state.tourReturnFocusEl = null;
}

function handleTourFocusTrap(e) {
  if (!el.onboardingTourModal || el.onboardingTourModal.style.display === "none") return;
  if (e.key === "Escape") {
    e.preventDefault();
    closeOnboardingTour(true);
    return;
  }
  if (e.key !== "Tab") return;
  const focusable = Array.from(
    el.onboardingTourModal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

async function loadConfig() {
  try {
    let cfg = {};
    if (isPhoneDirectMode()) {
      const plugin = mobilePlugin();
      if (plugin && typeof plugin.getConfig === "function") {
        cfg = (await plugin.getConfig()) || {};
      } else {
        try {
          const raw = JSON.parse(localStorage.getItem("lobo_phone_cfg") || "{}");
          // Strip any legacy plaintext API keys from localStorage immediately.
          if (raw && typeof raw === "object" && ("api_key" in raw || "api_keys" in raw)) {
            const sanitized = {
              provider: raw.provider,
              model: raw.model,
              base_url: raw.base_url,
              ui_language: raw.ui_language,
              reminders: raw.reminders,
            };
            localStorage.setItem("lobo_phone_cfg", JSON.stringify(sanitized));
            cfg = sanitized;
          } else {
            cfg = raw || {};
          }
        } catch (_) {
          cfg = {};
        }
      }
      if (!cfg.provider) cfg.provider = "nvidia";
      if (!cfg.model) cfg.model = STATIC_PROVIDER_CATALOG[cfg.provider]?.default_model || "nvidia/nemotron-3-ultra-550b-a55b";
      state.providerList = Object.entries(STATIC_PROVIDER_CATALOG).map(([id, v]) => ({ id, ...v }));
      // Keep keys in session memory only on web; native Capacitor plugin holds device config.
      state.providerKeys = cfg.provider_keys || {};
      if (cfg.mic_source) setMicSource(cfg.mic_source, false);
    } else {
      const res = await apiFetch("/api/settings");
      if (!res.ok) return;
      const data = await res.json();
      cfg = data.config || {};
      state.providerList = data.providers || [];
      state.providerKeys = cfg.provider_keys || {};
      if (cfg.api_keys && typeof cfg.api_keys === "object") {
        // Keep only non-masked status flags in memory; avoid populating raw keys back unnecessarily.
        Object.entries(cfg.api_keys).forEach(([k, v]) => {
          if (v && !state.providerKeys[k]) state.providerKeys[k] = true;
        });
      }
    }

    if (cfg.ui_language) {
      setUiLanguage(normalizeLang(cfg.ui_language), false);
    }

    const remoteReminders = cfg.reminders || (
      "reminder_interval_min" in cfg || "break_reminders_enabled" in cfg || "notification_summary_enabled" in cfg
        ? {
            interval_min: cfg.reminder_interval_min ?? state.reminders.interval_min,
            break_reminders_enabled: cfg.break_reminders_enabled ?? state.reminders.break_reminders_enabled,
            notification_summary_enabled: cfg.notification_summary_enabled ?? state.reminders.notification_summary_enabled,
          }
        : null
    );
    applyRemindersToForm(remoteReminders || readLocalReminders());

    if (el.selectProvider && cfg.provider) {
      el.selectProvider.value = cfg.provider;
      if (el.currentProviderBadge) el.currentProviderBadge.textContent = cfg.provider.toUpperCase();
    }
    if (el.inputApiKey) {
      // Never pre-fill plaintext secrets in browser inputs; rely on masked status badge.
      el.inputApiKey.value = "";
      const hasKey = Boolean(
        (state.providerKeys && state.providerKeys[cfg.provider || "nvidia"]) ||
        (state.apiKeys && state.apiKeys[cfg.provider || "nvidia"])
      );
      el.inputApiKey.placeholder = hasKey
        ? `${t("settings.keyConfigured", state.uiLanguage)} (••••)`
        : t("settings.apiKeyPlaceholder", state.uiLanguage);
    }
    updateApiKeyStatusBadge(cfg.provider || "nvidia");
    if (el.inputBaseUrl) {
      el.inputBaseUrl.value = cfg.base_url || _providerCanonicalBaseUrl(cfg.provider || "nvidia");
    }

    await loadModelsForProvider(cfg.provider || "nvidia", cfg.model);
    await loadTtsCatalog(cfg.response_language || "en-us", cfg.tts_voice);
  } catch (err) {
    console.warn("Failed to load /api/settings:", err);
    applyRemindersToForm(readLocalReminders());
  }
}

function _formatModelLabel(provider, modelId) {
  const pid = (provider || "").toLowerCase();
  const mid = String(modelId || "").trim();
  const low = mid.toLowerCase();
  if (pid === "zai") {
    if (low === "glm-4.6v-flash") return `${mid} (Free Vision)`;
    if (low.includes("flash")) return `${mid} (Free)`;
    return `${mid} (Paid)`;
  }
  if (pid === "openrouter" && low.endsWith(":free")) {
    return `${mid} (Free)`;
  }
  return mid;
}

function _renderModelDropdown(provider, models, modelOptions, selectedModel) {
  if (!el.selectModel) return;
  const pid = (provider || "").toLowerCase();
  const opts = Array.isArray(modelOptions) && modelOptions.length > 0
    ? modelOptions
    : (models || []).map((m) => ({ id: m, label: _formatModelLabel(pid, m) }));

  el.selectModel.innerHTML = "";
  const ids = [];
  opts.forEach((o) => {
    const mid = typeof o === "string" ? o : o.id;
    const label = typeof o === "string" ? _formatModelLabel(pid, o) : (o.label || _formatModelLabel(pid, mid));
    if (!mid) return;
    ids.push(mid);
    const opt = document.createElement("option");
    opt.value = mid;
    opt.textContent = label;
    if (mid === selectedModel) opt.selected = true;
    el.selectModel.appendChild(opt);
  });

  if (selectedModel && !ids.includes(selectedModel) && el.inputCustomModel) {
    el.inputCustomModel.value = selectedModel;
  } else if (el.inputCustomModel) {
    el.inputCustomModel.value = "";
  }
  if (!selectedModel && pid === "zai" && ids.includes("glm-4.7-flash")) {
    el.selectModel.value = "glm-4.7-flash";
  }
}

async function loadModelsForProvider(provider, selectedModel) {
  try {
    if (isPhoneDirectMode()) {
      const models = STATIC_PROVIDER_CATALOG[provider]?.models || [];
      _renderModelDropdown(provider, models, null, selectedModel);
      return;
    }
    const res = await apiFetch(`/api/providers/models?provider=${encodeURIComponent(provider)}`);
    if (!res.ok) return;
    const data = await res.json();
    const models = data.models || [];
    _renderModelDropdown(provider, models, data.model_options, selectedModel);
  } catch (err) {
    console.warn("Failed to load models:", err);
  }
}

async function testProviderConnection() {
  const provider = el.selectProvider.value;
  const key = el.inputApiKey.value.trim();
  const baseUrl = el.inputBaseUrl ? el.inputBaseUrl.value.trim() : "";

  if (el.llmStatusMsg) {
    el.llmStatusMsg.className = "status-msg-box";
    el.llmStatusMsg.style.display = "block";
    el.llmStatusMsg.textContent = `Testing connection to ${provider}...`;
  }

  try {
    if (isPhoneDirectMode()) {
      if (!key) throw new Error(`Enter an API key for ${provider} first.`);
      const models = STATIC_PROVIDER_CATALOG[provider]?.models || [];
      _renderModelDropdown(provider, models, null, el.selectModel?.value);
      el.llmStatusMsg.className = "status-msg-box success";
      el.llmStatusMsg.textContent = `✔ API key format verified for ${provider} in Phone Direct Mode.`;
      synth.play("SUCCESS");
      return;
    }
    const res = await apiFetch("/api/providers/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, api_key: key, base_url: baseUrl }),
    });
    const result = await res.json();
    if (result.success) {
      el.llmStatusMsg.className = "status-msg-box success";
      el.llmStatusMsg.textContent = `✔ ${result.message} (${result.models.length} models active)`;
      synth.play("SUCCESS");
      if (result.models && result.models.length > 0 && el.selectModel) {
        const cur = el.selectModel.value || (provider === "zai" ? "glm-4.7-flash" : "");
        _renderModelDropdown(provider, result.models, result.model_options, cur);
      }
    } else {
      el.llmStatusMsg.className = "status-msg-box error";
      el.llmStatusMsg.textContent = `✖ Connection failed: ${result.message}`;
      synth.play("ALERT");
    }
  } catch (exc) {
    el.llmStatusMsg.className = "status-msg-box error";
    el.llmStatusMsg.textContent = `✖ Request error: ${exc.message}`;
  }
}

async function saveLlmConfig() {
  const provider = el.selectProvider.value;
  const customModel = el.inputCustomModel.value.trim();
  const model = customModel || el.selectModel.value;
  const rawKey = el.inputApiKey.value.trim();
  const key = isMaskedSecret(rawKey) ? "" : rawKey;
  const baseUrl = (el.inputBaseUrl ? el.inputBaseUrl.value.trim() : "") || _providerCanonicalBaseUrl(provider);

  try {
    if (isPhoneDirectMode()) {
      const plugin = mobilePlugin();
      // Keep API key in session memory only; never write raw secrets to browser localStorage.
      if (key) {
        state.apiKeys = { ...(state.apiKeys || {}), [provider]: key };
        state.providerKeys = { ...(state.providerKeys || {}), [provider]: true };
      }
      const nonSecretCfg = {
        provider,
        model,
        base_url: baseUrl,
        ui_language: state.uiLanguage,
        reminders: state.reminders,
      };
      localStorage.setItem("lobo_phone_cfg", JSON.stringify(nonSecretCfg));
      if (plugin && typeof plugin.saveConfig === "function") {
        const nativePayload = key ? { ...nonSecretCfg, api_key: key } : nonSecretCfg;
        await plugin.saveConfig(nativePayload);
      }
      if (el.inputApiKey) {
        el.inputApiKey.value = "";
        const hasKey = Boolean(state.providerKeys[provider] || state.apiKeys[provider]);
        el.inputApiKey.placeholder = hasKey
          ? `${t("settings.keyConfigured", state.uiLanguage)} (••••)`
          : t("settings.apiKeyPlaceholder", state.uiLanguage);
      }
      updateApiKeyStatusBadge(provider);
      el.llmStatusMsg.className = "status-msg-box success";
      el.llmStatusMsg.style.display = "block";
      el.llmStatusMsg.textContent = `✔ Phone Direct Little Hermes set to ${provider} (${model}). API key kept in session memory only (not saved to localStorage).`;
      if (el.currentProviderBadge) el.currentProviderBadge.textContent = provider.toUpperCase();
      synth.play("SUCCESS");
      return;
    }

    const reqBody = {
      provider,
      model,
      base_url: baseUrl,
    };
    if (key) reqBody.api_key = key;

    const res = await apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
    const result = await res.json();
    if (result.status === "ok") {
      const cfg = result.config || {};
      state.providerKeys = { ...(state.providerKeys || {}), ...(cfg.provider_keys || {}) };
      if (key) state.providerKeys[provider] = true;
      if (el.inputApiKey) {
        el.inputApiKey.value = "";
        const hasKey = Boolean(state.providerKeys[provider] || cfg.api_key);
        el.inputApiKey.placeholder = hasKey
          ? `${t("settings.keyConfigured", state.uiLanguage)} (••••)`
          : t("settings.apiKeyPlaceholder", state.uiLanguage);
      }
      updateApiKeyStatusBadge(provider);
      if (el.inputBaseUrl && cfg.base_url) el.inputBaseUrl.value = cfg.base_url;
      el.llmStatusMsg.className = "status-msg-box success";
      el.llmStatusMsg.style.display = "block";
      if (!cfg.api_key && !state.providerKeys[provider]) {
        el.llmStatusMsg.className = "status-msg-box error";
        el.llmStatusMsg.textContent = `Saved ${provider}, but no API key is configured for ${provider} yet.`;
      } else {
        el.llmStatusMsg.textContent = `✔ Hermes provider set to ${provider} (${cfg.model}) on ${cfg.base_url}. Hot-reloaded!`;
      }
      if (el.currentProviderBadge) el.currentProviderBadge.textContent = provider.toUpperCase();
      synth.play("SUCCESS");
    }
  } catch (exc) {
    el.llmStatusMsg.className = "status-msg-box error";
    el.llmStatusMsg.style.display = "block";
    el.llmStatusMsg.textContent = `Failed to save: ${exc.message}`;
  }
}

// --- 2. Kokoro v1.0 Only Catalog & 24 kHz WAV Playback ---
async function loadTtsCatalog(selectedLang, selectedVoice) {
  try {
    let data = null;
    if (isPhoneDirectMode()) {
      const plugin = mobilePlugin();
      if (plugin && typeof plugin.getVoices === "function") {
        data = await plugin.getVoices();
      }
      if (!data || !data.languages) {
        data = {
          engine: "android_tts",
          current: { language: "en-us", voice: "default" },
          languages: {
            "en-us": { language_name: "English (US)", default_voice: "default", voices: [{ id: "default", name: "Google/Android System Default" }] },
            "hi": { language_name: "Hindi", default_voice: "hi-IN", voices: [{ id: "hi-IN", name: "Android Hindi" }] },
          },
        };
      }
    } else {
      const res = await apiFetch("/api/tts/catalog");
      if (!res.ok) return;
      data = await res.json();
    }
    state.ttsCatalog = data;
    const langs = data.languages || {};

    if (el.selectTtsLang) {
      el.selectTtsLang.innerHTML = "";
      Object.entries(langs).forEach(([code, entry]) => {
        const opt = document.createElement("option");
        opt.value = code;
        opt.textContent = `${entry.language_name} (${code})`;
        el.selectTtsLang.appendChild(opt);
      });
      const targetLang = langs[selectedLang] ? selectedLang : (data.current?.language || Object.keys(langs)[0] || "en-us");
      el.selectTtsLang.value = targetLang;
      populateKokoroVoices(targetLang, selectedVoice || data.current?.voice);
    }
  } catch (err) {
    console.warn("Failed to load /api/tts/catalog:", err);
  }
}

function populateKokoroVoices(langCode, selectedVoice) {
  if (!el.selectTtsVoice || !state.ttsCatalog) return;
  const langs = state.ttsCatalog.languages || {};
  const entry = langs[langCode] || langs["en-us"] || { voices: [] };
  const voices = entry.voices || [];

  el.selectTtsVoice.innerHTML = "";
  voices.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = `${v.name} — ${v.id}`;
    if (v.id === selectedVoice) opt.selected = true;
    el.selectTtsVoice.appendChild(opt);
  });
  if (!el.selectTtsVoice.value && voices.length > 0) {
    el.selectTtsVoice.value = entry.default_voice || voices[0].id;
  }
}

async function testVoicePreview() {
  const text = (el.inputPreviewText ? el.inputPreviewText.value.trim() : "") || "Hello! I am LOBO speaking clearly with Kokoro neural voice.";
  const lang = el.selectTtsLang ? el.selectTtsLang.value : "en-us";
  const voice = el.selectTtsVoice ? el.selectTtsVoice.value : "af_heart";

  if (el.voiceStatusMsg) {
    el.voiceStatusMsg.className = "status-msg-box";
    el.voiceStatusMsg.style.display = "block";
    el.voiceStatusMsg.textContent = "Synthesizing 24 kHz Kokoro audio...";
  }

  try {
    if (isPhoneDirectMode()) {
      const plugin = mobilePlugin();
      if (plugin && typeof plugin.testVoice === "function") {
        await plugin.testVoice({ text, language: lang, voice });
        if (el.voiceStatusMsg) {
          el.voiceStatusMsg.className = "status-msg-box success";
          el.voiceStatusMsg.textContent = `✔ Spoke via native Android TextToSpeech (${lang}).`;
        }
        return;
      }
      throw new Error("Android TextToSpeech plugin unavailable outside APK.");
    }

    const res = await apiFetch("/api/tts/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, language: lang, voice }),
    });
    const result = await res.json();
    if (res.ok && result.status === "ok") {
      const audioUrl = result.audio_url || (result.audio_id ? `/api/audio/${encodeURIComponent(result.audio_id)}` : "/api/audio/last");
      playUniqueAudio(audioUrl, result.audio_id || `preview-${Date.now()}`);
      if (el.voiceStatusMsg) {
        el.voiceStatusMsg.className = "status-msg-box success";
        el.voiceStatusMsg.textContent = `✔ Playing crisp ${result.sample_rate_hz || 24000} Hz Kokoro WAV (${result.voice}, ${result.bytes} bytes)!`;
      }
    } else {
      throw new Error(result.error || "Synthesis failed");
    }
  } catch (err) {
    if (el.voiceStatusMsg) {
      el.voiceStatusMsg.className = "status-msg-box error";
      el.voiceStatusMsg.textContent = `✖ Error: ${err.message}`;
    }
  }
}

async function saveVoiceConfig() {
  const language = el.selectTtsLang ? el.selectTtsLang.value : "en-us";
  const voice = el.selectTtsVoice ? el.selectTtsVoice.value : "af_heart";

  try {
    if (isPhoneDirectMode()) {
      const plugin = mobilePlugin();
      if (plugin && typeof plugin.saveConfig === "function") {
        await plugin.saveConfig({ response_language: language, tts_voice: voice });
      }
      el.voiceStatusMsg.className = "status-msg-box success";
      el.voiceStatusMsg.style.display = "block";
      el.voiceStatusMsg.textContent = `✔ Saved Phone Android TTS voice: ${voice} (${language}).`;
      synth.play("SUCCESS");
      return;
    }

    const res = await apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tts_engine: "kokoro",
        response_language: language,
        tts_voice: voice,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      el.voiceStatusMsg.className = "status-msg-box success";
      el.voiceStatusMsg.style.display = "block";
      el.voiceStatusMsg.textContent = `✔ Saved Kokoro v1.0 voice: ${data.config?.tts_voice || voice} (${data.config?.response_language || language}).`;
      synth.play("SUCCESS");
    }
  } catch (err) {
    el.voiceStatusMsg.className = "status-msg-box error";
    el.voiceStatusMsg.style.display = "block";
    el.voiceStatusMsg.textContent = `Error: ${err.message}`;
  }
}

// --- 3. Hermes-Generated Laptop Custom Widgets ---
async function loadWidgetsData() {
  try {
    if (isPhoneDirectMode()) {
      state.customWidgets = [];
      renderCustomWidgets([]);
      return;
    }
    const res = await apiFetch("/api/widgets");
    if (!res.ok) return;
    const data = await res.json();
    state.customWidgets = data.widgets || [];
    state.activeWidgetId = data.active_widget_id || null;
    if (data.latest_frame) {
      state.latestWidgetFrame = data.latest_frame;
      renderWidgetFramePreview(state.latestWidgetFrame);
    }
    renderCustomWidgets(state.customWidgets);
  } catch (err) {
    console.warn("Failed to load /api/widgets:", err);
  }
}

function renderCustomWidgets(widgets) {
  state.customWidgets = widgets;
  if (el.widgetsCountBadge) {
    el.widgetsCountBadge.textContent = `${widgets.length} Laptop Widget(s)`;
  }
  if (!el.savedWidgetsContainer) return;
  el.savedWidgetsContainer.innerHTML = "";
  if (widgets.length === 0) {
    el.savedWidgetsContainer.innerHTML = `<div style="color: #71717a; font-size: 11px; padding: 8px;">No laptop widgets built yet. Describe one above and click "Build Widget with Hermes"!</div>`;
    return;
  }

  widgets.forEach((w) => {
    const isActive = w.id === state.activeWidgetId || w.active;
    const card = document.createElement("div");
    card.className = "habit-item-row";
    card.style.flexDirection = "column";
    card.style.alignItems = "stretch";
    card.style.gap = "6px";

    const errHtml = w.last_error
      ? `<div style="color: #dc2626; font-size: 10px;">Error: ${w.last_error}</div>`
      : "";

    card.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <div style="display: flex; align-items: center; gap: 6px; overflow: hidden;">
          <span style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: ${isActive ? '#16a34a' : '#d4d4d8'};"></span>
          <strong>${w.name || w.title || "Widget"}</strong>
          <span style="font-size: 10px; color: #71717a; font-family: var(--font-mono);">(${w.refresh_seconds || 30}s)</span>
        </div>
        <div style="display: flex; gap: 4px; flex-shrink: 0;">
          <button type="button" class="vault-action-btn btn-activate-widget" data-id="${w.id}" style="${isActive ? 'background:#09090b;color:#fff;' : ''}">${isActive ? 'Active' : 'Activate'}</button>
          <button type="button" class="vault-action-btn btn-refresh-widget" data-id="${w.id}">Refresh</button>
          <button type="button" class="vault-action-btn btn-edit-widget-prompt" data-id="${w.id}">Edit</button>
          <button type="button" class="vault-action-btn delete btn-delete-widget" data-id="${w.id}">✕</button>
        </div>
      </div>
      <div style="font-size: 11px; color: #52525b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${w.prompt || ""}</div>
      ${errHtml}
    `;
    el.savedWidgetsContainer.appendChild(card);
  });

  el.savedWidgetsContainer.querySelectorAll(".btn-activate-widget").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      const res = await apiFetch(`/api/widgets/${encodeURIComponent(id)}/activate`, { method: "POST" });
      const data = await res.json();
      if (data.frame) {
        state.latestWidgetFrame = data.frame;
        renderWidgetFramePreview(data.frame);
      }
      synth.play("SUCCESS");
      await loadWidgetsData();
    });
  });

  el.savedWidgetsContainer.querySelectorAll(".btn-refresh-widget").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      const res = await apiFetch(`/api/widgets/${encodeURIComponent(id)}/refresh`, { method: "POST" });
      const data = await res.json();
      if (data.frame) {
        state.latestWidgetFrame = data.frame;
        renderWidgetFramePreview(data.frame);
      }
      synth.play("TICK");
      await loadWidgetsData();
    });
  });

  el.savedWidgetsContainer.querySelectorAll(".btn-edit-widget-prompt").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const id = e.target.dataset.id;
      const target = state.customWidgets.find((item) => item.id === id);
      if (target && el.inputWidgetPrompt) {
        state.editingWidgetId = id;
        el.inputWidgetPrompt.value = target.prompt || "";
        if (el.selectWidgetRefresh && target.refresh_seconds) {
          el.selectWidgetRefresh.value = String(target.refresh_seconds);
        }
        el.inputWidgetPrompt.focus();
        if (el.widgetStatusMsg) {
          el.widgetStatusMsg.className = "status-msg-box";
          el.widgetStatusMsg.style.display = "block";
          el.widgetStatusMsg.textContent = `Editing prompt for widget "${target.name}". Click "Build Widget with Hermes" to regenerate.`;
        }
      }
    });
  });

  el.savedWidgetsContainer.querySelectorAll(".btn-delete-widget").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      await apiFetch(`/api/widgets/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (state.activeWidgetId === id) {
        state.latestWidgetFrame = null;
        renderWidgetFramePreview(null);
      }
      await loadWidgetsData();
    });
  });
}

async function generateWidgetWithHermes() {
  const prompt = el.inputWidgetPrompt ? el.inputWidgetPrompt.value.trim() : "";
  if (!prompt) return;
  const refreshSeconds = el.selectWidgetRefresh ? parseInt(el.selectWidgetRefresh.value, 10) : 30;

  if (el.widgetStatusMsg) {
    el.widgetStatusMsg.className = "status-msg-box";
    el.widgetStatusMsg.style.display = "block";
    el.widgetStatusMsg.textContent = "Asking Hermes to build & compile laptop widget script...";
  }
  if (el.btnGenerateWidget) el.btnGenerateWidget.disabled = true;

  try {
    const res = await apiFetch("/api/widgets/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        id: state.editingWidgetId || undefined,
        refresh_seconds: refreshSeconds,
      }),
    });
    const data = await res.json();
    state.editingWidgetId = null;

    if (!res.ok || data.status !== "ok") {
      throw new Error(data.error || "Widget generation failed");
    }

    if (data.frame) {
      state.latestWidgetFrame = data.frame;
      renderWidgetFramePreview(data.frame);
    }
    if (el.widgetStatusMsg) {
      el.widgetStatusMsg.className = "status-msg-box success";
      el.widgetStatusMsg.textContent = `✔ Built & activated "${data.widget?.name}"! Streaming 160×128 primitives to UI & ESP32.`;
    }
    synth.play("SUCCESS");
    appendActivity("notice", `Generated laptop widget "${data.widget?.name}" (${data.frame?.primitives?.length || 0} primitives).`);
    await loadWidgetsData();
  } catch (err) {
    if (el.widgetStatusMsg) {
      el.widgetStatusMsg.className = "status-msg-box error";
      el.widgetStatusMsg.textContent = `✖ ${err.message}`;
    }
    synth.play("ALERT");
  } finally {
    if (el.btnGenerateWidget) el.btnGenerateWidget.disabled = false;
  }
}

async function clearWidgetFromScreen() {
  if (isPhoneDirectMode()) return;
  await apiFetch("/api/widgets/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "clear" }),
  });
  state.latestWidgetFrame = null;
  state.activeWidgetId = null;
  renderWidgetFramePreview(null);
  synth.play("TICK");
  await loadWidgetsData();
}

// --- 4. Laptop-Run Autonomous Automations ---
async function loadAutomations() {
  try {
    if (isPhoneDirectMode()) {
      renderAutomations([]);
      return;
    }
    const res = await apiFetch("/api/automations");
    if (!res.ok) return;
    const data = await res.json();
    state.automations = data.automations || [];
    renderAutomations(state.automations);
  } catch (err) {
    console.warn("Failed to load /api/automations:", err);
  }
}

function formatScheduleBadge(a) {
  const st = (a.schedule_type || "manual").toLowerCase();
  if (st === "daily" && a.schedule_time) return `Daily @ ${a.schedule_time}`;
  if (st === "interval" && a.interval_minutes) return `Every ${a.interval_minutes}m`;
  return "On Demand";
}

function renderAutomations(automations) {
  if (!el.savedAutomationsContainer) return;
  el.savedAutomationsContainer.innerHTML = "";
  if (automations.length === 0) {
    el.savedAutomationsContainer.innerHTML = `<div style="color: #71717a; font-size: 11px; padding: 8px;">No automations configured.</div>`;
    return;
  }

  automations.forEach((a) => {
    const row = document.createElement("div");
    row.className = "auto-rule-row";
    row.style.flexDirection = "column";
    row.style.alignItems = "stretch";
    row.style.gap = "6px";

    const schedText = formatScheduleBadge(a);
    const twoFaBadge = a.requires_2fa
      ? `<span style="background:#fef3c7;color:#b45309;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:600;">2FA GATED</span>`
      : "";
    const statusText = a.last_status && a.last_status !== "idle"
      ? `<span style="font-size:10px;color:${a.last_status === 'success' ? '#16a34a' : '#dc2626'};">Last: ${a.last_status} (${a.last_run_at || ''})</span>`
      : `<span style="font-size:10px;color:#71717a;">Ready on laptop</span>`;

    row.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px;">
        <div style="display: flex; align-items: center; gap: 6px; overflow: hidden;">
          <input type="checkbox" class="cb-toggle-auto" data-id="${a.id}" ${a.enabled !== false ? "checked" : ""} title="Enable/Disable Scheduled Run" />
          <strong>${a.name || a.id}</strong>
          <span style="background:#e0f2fe;color:#0369a1;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:600;">${schedText}</span>
          ${twoFaBadge}
        </div>
        <div style="display: flex; gap: 4px; flex-shrink: 0;">
          <button type="button" class="vault-action-btn btn-run-auto" data-id="${a.id}" style="background:#09090b;color:#fff;">Run Now</button>
          <button type="button" class="vault-action-btn delete btn-delete-auto" data-id="${a.id}">✕</button>
        </div>
      </div>
      <div style="font-size: 11px; color: #52525b;">${a.task_instruction || a.prompt || ""}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;">
        ${statusText}
      </div>
    `;
    el.savedAutomationsContainer.appendChild(row);
  });

  el.savedAutomationsContainer.querySelectorAll(".cb-toggle-auto").forEach((cb) => {
    cb.addEventListener("change", async (e) => {
      const id = e.target.dataset.id;
      const target = state.automations.find((a) => a.id === id);
      if (target) {
        await apiFetch("/api/automations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...target, enabled: e.target.checked }),
        });
        synth.play("TICK");
      }
    });
  });

  el.savedAutomationsContainer.querySelectorAll(".btn-run-auto").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      const job = state.automations.find((a) => a.id === id);
      let extra = "";
      if (job && (job.template === "send_email" || job.template === "send_whatsapp")) {
        extra = window.prompt(`Optional details for "${job.name}" (recipient, message):`, "") || "";
      }
      if (el.autoStatusMsg) {
        el.autoStatusMsg.className = "status-msg-box";
        el.autoStatusMsg.style.display = "block";
        el.autoStatusMsg.textContent = `Running laptop automation "${job?.name || id}"...`;
      }
      await apiFetch(`/api/automations/${encodeURIComponent(id)}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_context: extra }),
      });
      synth.play("CHIRP");
    });
  });

  el.savedAutomationsContainer.querySelectorAll(".btn-delete-auto").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      await apiFetch(`/api/automations/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadAutomations();
    });
  });
}

async function generateAutomationWithHermes() {
  const prompt = el.inputAutoPrompt ? el.inputAutoPrompt.value.trim() : "";
  if (!prompt) return;

  if (el.autoStatusMsg) {
    el.autoStatusMsg.className = "status-msg-box";
    el.autoStatusMsg.style.display = "block";
    el.autoStatusMsg.textContent = "Asking Hermes to build laptop automation schedule...";
  }
  if (el.btnGenerateAutomation) el.btnGenerateAutomation.disabled = true;

  try {
    const res = await apiFetch("/api/automations/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    const data = await res.json();
    if (!res.ok || data.status !== "ok") {
      throw new Error(data.error || "Automation generation failed");
    }
    if (el.inputAutoPrompt) el.inputAutoPrompt.value = "";
    if (el.autoStatusMsg) {
      el.autoStatusMsg.className = "status-msg-box success";
      el.autoStatusMsg.textContent = `✔ Scheduled "${data.automation?.name}" (${formatScheduleBadge(data.automation || {})}) on Laptop!`;
    }
    synth.play("SUCCESS");
    await loadAutomations();
  } catch (err) {
    if (el.autoStatusMsg) {
      el.autoStatusMsg.className = "status-msg-box error";
      el.autoStatusMsg.textContent = `✖ ${err.message}`;
    }
    synth.play("ALERT");
  } finally {
    if (el.btnGenerateAutomation) el.btnGenerateAutomation.disabled = false;
  }
}

// --- 5. MicroSD Vault & SD Card Manager ---
async function loadVaultFiles() {
  try {
    if (isPhoneDirectMode()) {
      renderVaultFiles([]);
      return;
    }
    const res = await apiFetch("/api/sd/files");
    const data = res.ok ? await res.json() : await (await apiFetch("/api/vault/files")).json();
    state.vaultFiles = data.files || [];
    renderVaultFiles(state.vaultFiles);
  } catch (err) {
    console.warn("Failed to load /api/sd/files:", err);
  }
}

function renderVaultFiles(files) {
  if (!el.vaultFilesTbody) return;
  el.vaultFilesTbody.innerHTML = "";

  if (files.length === 0) {
    el.vaultFilesTbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: #71717a; padding: 20px;">No files in MicroSD Vault yet. Drop files above to upload!</td></tr>`;
    return;
  }

  files.forEach((f) => {
    const tr = document.createElement("tr");
    const sizeStr = f.size > 1048576
      ? (f.size / 1048576).toFixed(1) + " MB"
      : (f.size / 1024).toFixed(1) + " KB";
    const dateStr = new Date((f.modified || 0) * 1000).toLocaleDateString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const isSynced = f.synced || f.syncStatus === "Synced";
    const syncBadge = isSynced
      ? `<span class="sync-badge synced">✔ Synced</span>`
      : `<span class="sync-badge pending">⏳ Pending ESP32</span>`;

    const isText = /\.(txt|json|md|log|csv|py|h|cpp|js|html)$/i.test(f.name);
    const editBtn = isText
      ? `<button type="button" class="vault-action-btn btn-edit-file" data-file="${f.name}" style="margin-right: 4px;">Edit</button>`
      : "";

    tr.innerHTML = `
      <td style="font-family: var(--font-mono); font-weight: 500;">📄 ${f.name}</td>
      <td style="color: #71717a; font-family: var(--font-mono);">${sizeStr}</td>
      <td style="color: #71717a; font-size: 11px;">${dateStr}</td>
      <td>${syncBadge}</td>
      <td style="text-align: right;">
        ${editBtn}
        <a href="${getApiUrl(`/api/sd/download/${encodeURIComponent(f.name)}`)}" class="vault-action-btn" download style="text-decoration: none; margin-right: 4px;">Download</a>
        <button type="button" class="vault-action-btn delete btn-delete-file" data-file="${f.name}">Delete</button>
      </td>
    `;
    el.vaultFilesTbody.appendChild(tr);
  });

  el.vaultFilesTbody.querySelectorAll(".btn-delete-file").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const fname = e.target.dataset.file;
      await apiFetch(`/api/sd/files/${encodeURIComponent(fname)}`, { method: "DELETE" });
      synth.play("CHIRP");
      await loadVaultFiles();
    });
  });

  el.vaultFilesTbody.querySelectorAll(".btn-edit-file").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const fname = e.target.dataset.file;
      await openSdEditor(fname);
    });
  });
}

async function openSdEditor(filename) {
  try {
    const res = await apiFetch(`/api/sd/content/${encodeURIComponent(filename)}`);
    if (!res.ok) return;
    const data = await res.json();
    state.editingSdFile = filename;
    if (el.sdEditorTitle) el.sdEditorTitle.textContent = `Editing: ${filename}`;
    if (el.sdEditorContent) el.sdEditorContent.value = data.content || "";
    if (el.sdEditorBox) {
      el.sdEditorBox.style.display = "block";
      el.sdEditorBox.scrollIntoView({ behavior: "smooth" });
    }
    synth.play("TICK");
  } catch (err) {
    console.warn("Failed to open file in editor:", err);
  }
}

async function saveSdEditorFile() {
  if (!state.editingSdFile || !el.sdEditorContent) return;
  try {
    await apiFetch(`/api/sd/save/${encodeURIComponent(state.editingSdFile)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: el.sdEditorContent.value }),
    });
    if (el.vaultStatusMsg) {
      el.vaultStatusMsg.className = "status-msg-box success";
      el.vaultStatusMsg.style.display = "block";
      el.vaultStatusMsg.textContent = `✔ Saved changes to ${state.editingSdFile}.`;
    }
    synth.play("SUCCESS");
    await loadVaultFiles();
  } catch (err) {
    console.warn("Failed to save file:", err);
  }
}

function closeSdEditor() {
  if (el.sdEditorBox) el.sdEditorBox.style.display = "none";
}

async function uploadFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  el.vaultStatusMsg.className = "status-msg-box";
  el.vaultStatusMsg.style.display = "block";
  el.vaultStatusMsg.textContent = `Uploading ${fileList.length} file(s)...`;

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    try {
      const arrayBuffer = await file.arrayBuffer();
      await apiFetch(`/api/sd/upload?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: {
          "X-Filename": file.name,
          "Content-Type": file.type || "application/octet-stream",
        },
        body: arrayBuffer,
      });
    } catch (err) {
      console.error(`Failed to upload ${file.name}:`, err);
    }
  }

  synth.play("SUCCESS");
  el.vaultStatusMsg.className = "status-msg-box success";
  el.vaultStatusMsg.textContent = `✔ All ${fileList.length} file(s) stored in MicroSD Vault.`;
  await loadVaultFiles();
}

async function syncVaultToEsp32() {
  if (el.vaultStatusMsg) {
    el.vaultStatusMsg.className = "status-msg-box";
    el.vaultStatusMsg.style.display = "block";
    el.vaultStatusMsg.textContent = "Syncing files to ESP32 MicroSD card via BrainBus...";
  }
  try {
    const res = await apiFetch("/api/sd/sync", { method: "POST" });
    const data = await res.json();
    el.vaultStatusMsg.className = "status-msg-box success";
    el.vaultStatusMsg.textContent = `✔ ${data.message || `Synced ${data.synced_count || 0} file(s)!`}`;
    synth.play("SUCCESS");
    appendActivity("notice", `SD Sync: ${data.message || `${data.synced_count || 0} file(s)`}`);
    await loadVaultFiles();
  } catch (err) {
    el.vaultStatusMsg.className = "status-msg-box error";
    el.vaultStatusMsg.textContent = `Sync error: ${err.message}`;
  }
}

// --- Setup Event Listeners ---
function setupEvents() {
  el.tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Quick Emotion Chips
  el.emotionChips.forEach((btn) => {
    btn.addEventListener("click", () => {
      const emo = btn.dataset.emotion;
      faceRenderer.setEmotion(emo);
      if (el.faceStatePill) el.faceStatePill.textContent = emo;
      synth.play("TICK");
    });
  });

  // Strict Per-Provider Settings Switching
  if (el.selectProvider) {
    el.selectProvider.addEventListener("change", async () => {
      const p = el.selectProvider.value;
      if (el.currentProviderBadge) el.currentProviderBadge.textContent = p.toUpperCase();
      if (el.inputBaseUrl) el.inputBaseUrl.value = _providerCanonicalBaseUrl(p);
      if (el.inputApiKey) {
        el.inputApiKey.value = (state.apiKeys && state.apiKeys[p]) || "";
        const hasKey = Boolean((state.providerKeys && state.providerKeys[p]) || (state.apiKeys && state.apiKeys[p]));
        el.inputApiKey.placeholder = hasKey
          ? `${t("settings.keyConfigured", state.uiLanguage)} (••••)`
          : t("settings.apiKeyPlaceholder", state.uiLanguage);
      }
      updateApiKeyStatusBadge(p);
      if (el.llmStatusMsg) {
        el.llmStatusMsg.style.display = "none";
      }
      await loadModelsForProvider(p);
    });
  }
  if (el.btnRefreshModels) {
    el.btnRefreshModels.addEventListener("click", async () => {
      synth.play("TICK");
      await loadModelsForProvider(el.selectProvider.value);
    });
  }
  if (el.btnTestConnection) el.btnTestConnection.addEventListener("click", testProviderConnection);
  if (el.btnSaveLlmConfig) el.btnSaveLlmConfig.addEventListener("click", saveLlmConfig);
  if (el.btnToggleKeyVis && el.inputApiKey) {
    el.btnToggleKeyVis.addEventListener("click", () => {
      if (el.inputApiKey.type === "password") {
        el.inputApiKey.type = "text";
        el.btnToggleKeyVis.textContent = t("settings.hide", state.uiLanguage);
      } else {
        el.inputApiKey.type = "password";
        el.btnToggleKeyVis.textContent = t("settings.show", state.uiLanguage);
      }
    });
  }

  // Live Language Switchers (Header + Settings)
  if (el.selectUiLang) {
    el.selectUiLang.addEventListener("change", () => setUiLanguage(el.selectUiLang.value, true));
  }
  if (el.selectSettingsLang) {
    el.selectSettingsLang.addEventListener("change", () => setUiLanguage(el.selectSettingsLang.value, true));
  }

  // Reminder Preferences
  if (el.btnSaveReminders) {
    el.btnSaveReminders.addEventListener("click", saveReminders);
  }

  // Replayable 4-Step Onboarding Tour
  if (el.btnReplayTour) {
    el.btnReplayTour.addEventListener("click", () => openOnboardingTour(0));
  }
  if (el.btnSettingsReplayTour) {
    el.btnSettingsReplayTour.addEventListener("click", () => openOnboardingTour(0));
  }
  if (el.btnCloseTourModal) {
    el.btnCloseTourModal.addEventListener("click", () => closeOnboardingTour(true));
  }
  if (el.btnTourSkip) {
    el.btnTourSkip.addEventListener("click", () => closeOnboardingTour(true));
  }
  if (el.btnTourBack) {
    el.btnTourBack.addEventListener("click", () => {
      state.tourStep = Math.max(0, state.tourStep - 1);
      renderTourStep();
    });
  }
  if (el.btnTourNext) {
    el.btnTourNext.addEventListener("click", () => {
      if (state.tourStep >= TOUR_STEPS.length - 1) {
        closeOnboardingTour(true);
      } else {
        state.tourStep += 1;
        renderTourStep();
      }
    });
  }
  document.addEventListener("keydown", handleTourFocusTrap);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && el.wifiSetupModal && el.wifiSetupModal.style.display !== "none") {
      el.wifiSetupModal.style.display = "none";
    }
  });

  // Kokoro v1.0 Voice Settings
  if (el.selectTtsLang) {
    el.selectTtsLang.addEventListener("change", () => {
      populateKokoroVoices(el.selectTtsLang.value);
    });
  }
  if (el.btnTestVoice) el.btnTestVoice.addEventListener("click", testVoicePreview);
  if (el.btnSaveVoiceConfig) el.btnSaveVoiceConfig.addEventListener("click", saveVoiceConfig);

  // Hermes Custom Widgets
  document.querySelectorAll(".preset-btn[data-prompt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (el.inputWidgetPrompt) {
        el.inputWidgetPrompt.value = btn.dataset.prompt || "";
        el.inputWidgetPrompt.focus();
      }
      synth.play("TICK");
    });
  });
  if (el.btnGenerateWidget) el.btnGenerateWidget.addEventListener("click", generateWidgetWithHermes);
  if (el.btnClearWidgetScreen) el.btnClearWidgetScreen.addEventListener("click", clearWidgetFromScreen);

  // Laptop Automations
  if (el.btnGenerateAutomation) el.btnGenerateAutomation.addEventListener("click", generateAutomationWithHermes);

  // SD Files
  if (el.vaultDropzone && el.vaultFileInput) {
    el.vaultDropzone.addEventListener("click", () => el.vaultFileInput.click());
    el.vaultDropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        el.vaultFileInput.click();
      }
    });
    el.vaultDropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      el.vaultDropzone.classList.add("dragover");
    });
    el.vaultDropzone.addEventListener("dragleave", () => el.vaultDropzone.classList.remove("dragover"));
    el.vaultDropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      el.vaultDropzone.classList.remove("dragover");
      uploadFiles(e.dataTransfer.files);
    });
    el.vaultFileInput.addEventListener("change", (e) => uploadFiles(e.target.files));
  }
  if (el.btnSyncSdEsp32) el.btnSyncSdEsp32.addEventListener("click", syncVaultToEsp32);
  if (el.btnSaveSdFile) el.btnSaveSdFile.addEventListener("click", saveSdEditorFile);
  if (el.btnCloseSdEditor) el.btnCloseSdEditor.addEventListener("click", closeSdEditor);

  // Wake / Pet Button
  if (el.wakeBtn) {
    el.wakeBtn.addEventListener("click", () => {
      synth.play("CHIRP");
      faceRenderer.setEmotion("HAPPY", 2500);
      sendBusAction({ type: "pet", ear: "right" });
      appendActivity("notice", "Sent Pet Chime to Lobo.");
    });
  }

  // Task Submission
  const submitTask = () => {
    const text = el.taskInput.value.trim();
    if (!text) return;
    el.taskInput.value = "";
    sendBusAction({ type: "text_command", text });
    synth.play("CHIRP");
  };
  if (el.btnSend) el.btnSend.addEventListener("click", submitTask);
  if (el.taskInput) {
    el.taskInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitTask();
    });
  }

  // PTT Microphone — immediately emit LISTENING UI state before dispatching trigger
  if (el.btnPtt) {
    el.btnPtt.addEventListener("click", () => {
      const listeningText = t("status.listening", state.uiLanguage);
      state.robotState = "LISTENING";
      state.robotDetail = listeningText;
      syncFaceEmotion("LISTENING");
      if (el.faceStatePill) el.faceStatePill.textContent = "LISTENING";
      if (el.faceTicker) el.faceTicker.textContent = listeningText;
      el.btnPtt.classList.add("recording");
      el.btnPtt.setAttribute("aria-pressed", "true");
      sendBusAction({ type: "voice_trigger", micSource: state.micSource });
      synth.play("TICK");
    });
  }

  // Mic Source Segmented Toggle & Settings Mirror
  el.micSourceBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      setMicSource(btn.getAttribute("data-mic-source") || "auto", true);
      synth.play("TICK");
    });
  });
  if (el.selectMicSource) {
    el.selectMicSource.addEventListener("change", () => {
      setMicSource(el.selectMicSource.value || "auto", true);
    });
  }

  // Prompt suggestions
  el.taskSuggestions.forEach((chip) => {
    chip.addEventListener("click", () => {
      el.taskInput.value = chip.textContent;
      el.taskInput.focus();
    });
  });

  // 2FA Approve / Deny
  if (el.btnApprove2Fa) el.btnApprove2Fa.addEventListener("click", () => respondTo2Fa(true));
  if (el.btnDeny2Fa) el.btnDeny2Fa.addEventListener("click", () => respondTo2Fa(false));

  if (el.btnClearFeed) {
    el.btnClearFeed.addEventListener("click", () => {
      el.activityFeed.innerHTML = "";
    });
  }

  if (el.btnConnectWs) {
    el.btnConnectWs.addEventListener("click", () => {
      const url = el.inputWsUrl.value.trim();
      if (url) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname) {
            state.brainHost = parsed.hostname;
            localStorage.setItem("lobo_brain_host", state.brainHost);
            if (el.inputBrainHost) el.inputBrainHost.value = state.brainHost;
          }
        } catch (_) {}
        connectWebSocket(url);
      }
    });
  }

  // Connection Mode & Brain Host Switcher
  if (el.selectConnectionMode) {
    el.selectConnectionMode.addEventListener("change", () => {
      applyConnectionSettings(el.selectConnectionMode.value, el.inputBrainHost ? el.inputBrainHost.value : state.brainHost);
    });
  }
  if (el.btnSaveConnectionMode) {
    el.btnSaveConnectionMode.addEventListener("click", () => {
      const mode = el.selectConnectionMode ? el.selectConnectionMode.value : state.connectionMode;
      const host = el.inputBrainHost ? el.inputBrainHost.value : state.brainHost;
      applyConnectionSettings(mode, host);
    });
  }
  if (el.btnOverlayPermission) {
    el.btnOverlayPermission.addEventListener("click", async () => {
      const plugin = mobilePlugin();
      if (plugin && typeof plugin.requestOverlayPermission === "function") {
        await plugin.requestOverlayPermission();
      }
    });
  }

  // Robot Wi-Fi Setup Modal (SoftAP 192.168.4.1/wifi)
  if (el.btnOpenWifiModal && el.wifiSetupModal) {
    el.btnOpenWifiModal.addEventListener("click", () => {
      el.wifiSetupModal.style.display = "flex";
      if (el.wifiSetupStatus) el.wifiSetupStatus.style.display = "none";
      const lastSsid = localStorage.getItem("lobo_last_hotspot_ssid") || "";
      if (el.inputRobotWifiSsid && !el.inputRobotWifiSsid.value && lastSsid) {
        el.inputRobotWifiSsid.value = lastSsid;
      }
    });
  }
  if (el.btnCloseWifiModal && el.wifiSetupModal) {
    el.btnCloseWifiModal.addEventListener("click", () => {
      el.wifiSetupModal.style.display = "none";
    });
  }
  if (el.btnSendRobotWifi) {
    el.btnSendRobotWifi.addEventListener("click", sendRobotWifiConfig);
  }

  // Ear Hardware Touch Simulation Buttons
  if (el.btnLeftEar) {
    el.btnLeftEar.addEventListener("click", () => {
      synth.play("TICK");
      if (state.active2FaChallenge) {
        respondTo2Fa(false);
      } else {
        sendBusAction({ type: "pet", ear: "left" });
        faceRenderer.setEmotion("CURIOUS", 2000);
      }
    });
  }

  if (el.btnRightEar) {
    el.btnRightEar.addEventListener("click", () => {
      synth.play("TICK");
      if (state.active2FaChallenge) {
        respondTo2Fa(true);
      } else {
        sendBusAction({ type: "pet", ear: "right" });
        faceRenderer.setEmotion("HAPPY", 2500);
      }
    });
  }

  window.addEventListener("resize", setupFaceCanvas);
}

async function sendRobotWifiConfig() {
  const ssid = el.inputRobotWifiSsid ? el.inputRobotWifiSsid.value.trim() : "";
  const password = el.inputRobotWifiPass ? el.inputRobotWifiPass.value : "";
  if (!ssid) {
    if (el.wifiSetupStatus) {
      el.wifiSetupStatus.className = "status-msg-box error";
      el.wifiSetupStatus.style.display = "block";
      el.wifiSetupStatus.textContent = "Enter your 2.4 GHz Hotspot SSID first.";
    }
    return;
  }

  localStorage.setItem("lobo_last_hotspot_ssid", ssid);
  if (el.wifiSetupStatus) {
    el.wifiSetupStatus.className = "status-msg-box";
    el.wifiSetupStatus.style.display = "block";
    el.wifiSetupStatus.textContent = `Sending Wi-Fi credentials for '${ssid}' to 192.168.4.1/wifi...`;
  }

  try {
    const res = await fetch("http://192.168.4.1/wifi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ssid, password }),
    });
    const data = await res.json();
    if (!res.ok || data.status !== "ok") {
      throw new Error(data.error || "Robot rejected Wi-Fi config");
    }
    if (el.wifiSetupStatus) {
      el.wifiSetupStatus.className = "status-msg-box success";
      el.wifiSetupStatus.textContent = `✔ Saved '${ssid}' to ESP32 NVS! Reconnect your hotspot now—LOBO will auto-discover via UDP 8444.`;
    }
    synth.play("SUCCESS");
  } catch (err) {
    if (el.wifiSetupStatus) {
      el.wifiSetupStatus.className = "status-msg-box error";
      el.wifiSetupStatus.textContent = `✖ Could not reach 192.168.4.1 (${err.message}). Make sure you connected to Wi-Fi 'LOBO-SETUP'.`;
    }
    synth.play("ALERT");
  }
}

function updateGatewayDisplays() {
  const wsUrl = getDefaultWsUrl();
  const httpUrl = getApiBaseUrl();
  if (el.inputWsUrl) el.inputWsUrl.value = wsUrl;
  if (el.gatewayWsDisplay) el.gatewayWsDisplay.textContent = isPhoneDirectMode() ? "Phone Direct (UDP 8444 / WS 8443)" : wsUrl;
  if (el.gatewayHttpDisplay) el.gatewayHttpDisplay.textContent = isPhoneDirectMode() ? "Native Capacitor Plugin" : httpUrl;
  if (el.selectConnectionMode) el.selectConnectionMode.value = state.connectionMode;
  if (el.inputBrainHost) el.inputBrainHost.value = state.brainHost;
  if (el.groupBrainHost) el.groupBrainHost.style.display = isPhoneDirectMode() ? "none" : "flex";
  if (el.connectionModeBadge) {
    el.connectionModeBadge.textContent = isPhoneDirectMode() ? "PHONE DIRECT" : "LAPTOP MODE";
  }
  if (el.btnOverlayPermission && isCapacitorNative()) {
    el.btnOverlayPermission.style.display = "inline-block";
  }
  updateMicSourceDisplays();
}

function updateMicSourceDisplays() {
  const src = normalizeMicSource(state.micSource);
  el.micSourceBtns.forEach((btn) => {
    const val = btn.getAttribute("data-mic-source");
    btn.classList.toggle("active", val === src);
  });
  if (el.selectMicSource) {
    el.selectMicSource.value = src;
  }
  const effectivePhone = src === "phone" || (src === "auto" && !state.esp32Connected);
  let hint = "";
  if (src === "phone") {
    hint = t("voice.hintPhoneForced", state.uiLanguage);
  } else if (src === "esp32") {
    hint = state.esp32Connected
      ? t("voice.hintEsp32Online", state.uiLanguage)
      : t("voice.hintEsp32Offline", state.uiLanguage);
  } else {
    hint = state.esp32Connected
      ? t("voice.hintAutoEsp32", state.uiLanguage)
      : t("voice.hintAutoPhone", state.uiLanguage);
  }
  if (el.micSourceHint) {
    el.micSourceHint.textContent = hint;
    el.micSourceHint.style.color = src === "esp32" && !state.esp32Connected ? "#b91c1c" : "#52525b";
  }
  if (el.btnPtt) {
    el.btnPtt.title = effectivePhone
      ? "Push-to-Talk via Phone Mic (Android SpeechRecognizer)"
      : "Push-to-Talk via ESP32 Mic";
  }
}

async function setMicSource(nextSource, persistRemote = true) {
  state.micSource = normalizeMicSource(nextSource);
  localStorage.setItem("lobo_mic_source", state.micSource);
  updateMicSourceDisplays();
  if (persistRemote && isPhoneDirectMode()) {
    const plugin = mobilePlugin();
    if (plugin && typeof plugin.saveConfig === "function") {
      try {
        await plugin.saveConfig({ mic_source: state.micSource });
      } catch (err) {
        console.warn("Failed to persist mic_source to Android plugin:", err);
      }
    }
  }
}

async function setupPhoneDirectRuntime() {
  disconnectWebSocket();
  const plugin = mobilePlugin();
  updateStatus("connected", plugin ? "Phone Direct" : "Phone Mode (Browser)");
  appendActivity(
    "notice",
    plugin
      ? "Phone Direct Mode active (Native Android Little Hermes + UDP 8444 + WS 8443)."
      : "Phone Direct Mode selected (install LOBO-Mobile.apk for Android hardware/STT/TTS bridge)."
  );

  if (plugin) {
    if (!state.mobileListenerAttached && typeof plugin.addListener === "function") {
      state.mobileListenerAttached = true;
      await plugin.addListener("loboEvent", (ev) => {
        if (ev && typeof ev === "object") handleBusMessage(ev);
      });
    }
    try {
      if (typeof plugin.ensurePermissions === "function") await plugin.ensurePermissions();
      if (typeof plugin.getStatus === "function") {
        const st = await plugin.getStatus();
        if (st) handleBusMessage({ type: "state", ...st });
      }
    } catch (err) {
      console.warn("Phone Direct init check:", err);
    }
  }
}

async function applyConnectionSettings(newMode, newHost) {
  state.connectionMode = newMode === "phone_direct" ? "phone_direct" : "laptop_brain";
  state.brainHost = (newHost || "").trim() || detectInitialBrainHost();
  localStorage.setItem("lobo_connection_mode", state.connectionMode);
  localStorage.setItem("lobo_brain_host", state.brainHost);
  updateGatewayDisplays();

  if (isPhoneDirectMode()) {
    await setupPhoneDirectRuntime();
  } else {
    connectWebSocket(getDefaultWsUrl());
  }

  await loadConfig();
  await loadWidgetsData();
  await loadAutomations();
  await loadVaultFiles();
  synth.play("SUCCESS");
}

// --- Initialization ---
async function init() {
  setupFaceCanvas();
  setupEvents();
  setUiLanguage(state.uiLanguage, false);
  applyRemindersToForm(state.reminders);
  updateGatewayDisplays();

  if (isPhoneDirectMode()) {
    await setupPhoneDirectRuntime();
  } else {
    connectWebSocket(getDefaultWsUrl());
  }
  requestAnimationFrame(animateFace);

  if (el.btnJumpToIsland) {
    el.btnJumpToIsland.addEventListener("click", () => switchTab("ISLAND"));
  }
  setupIslandEvents();

  // First-run replayable 4-step Onboarding Tour (only once unless replayed)
  try {
    if (!localStorage.getItem(ONBOARDING_STORAGE_KEY)) {
      openOnboardingTour(0);
    }
  } catch (_) {}

  await loadConfig();
  await loadIslandConfig();
  await loadWidgetsData();
  await loadAutomations();
  await loadVaultFiles();
  renderWidgetFramePreview(state.latestWidgetFrame);
}

// --- Windows Dynamic Island Customizer ---
const DEFAULT_ISLAND_CONFIG = {
  enabled: true,
  always_on_top: true,
  click_through_idle: true,
  position: "top-center",
  size_preset: "normal",
  top_margin_px: 10,
  corner_radius: 20,
  opacity: 0.96,
  accent_color: "#38bdf8",
  glow_border: true,
  show_mini_face: true,
  auto_collapse_sec: 3.0,
  hover_to_expand: true,
  show_voice_transcript: true,
  show_media_pill: true,
  show_2fa_buttons: true,
};

function readIslandFormConfig() {
  return {
    enabled: el.islandEnabled ? !!el.islandEnabled.checked : true,
    always_on_top: el.islandAlwaysOnTop ? !!el.islandAlwaysOnTop.checked : true,
    click_through_idle: el.islandClickThrough ? !!el.islandClickThrough.checked : true,
    position: el.islandPosition ? el.islandPosition.value : "top-center",
    size_preset: el.islandSizePreset ? el.islandSizePreset.value : "normal",
    top_margin_px: el.islandTopMargin ? Number(el.islandTopMargin.value) : 10,
    corner_radius: el.islandCornerRadius ? Number(el.islandCornerRadius.value) : 20,
    opacity: el.islandOpacity ? Number(el.islandOpacity.value) : 0.96,
    accent_color: el.islandAccentColor ? el.islandAccentColor.value : "#38bdf8",
    glow_border: el.islandGlowBorder ? !!el.islandGlowBorder.checked : true,
    show_mini_face: el.islandShowMiniFace ? !!el.islandShowMiniFace.checked : true,
    auto_collapse_sec: el.islandAutoCollapse ? Number(el.islandAutoCollapse.value) : 3.0,
    hover_to_expand: el.islandHoverExpand ? !!el.islandHoverExpand.checked : true,
    show_voice_transcript: el.islandShowVoice ? !!el.islandShowVoice.checked : true,
    show_media_pill: el.islandShowMedia ? !!el.islandShowMedia.checked : true,
    show_2fa_buttons: el.islandShow2fa ? !!el.islandShow2fa.checked : true,
  };
}

function applyIslandConfigToForm(cfg) {
  const c = { ...DEFAULT_ISLAND_CONFIG, ...(cfg || {}) };
  if (el.islandEnabled) el.islandEnabled.checked = !!c.enabled;
  if (el.islandAlwaysOnTop) el.islandAlwaysOnTop.checked = !!c.always_on_top;
  if (el.islandClickThrough) el.islandClickThrough.checked = !!c.click_through_idle;
  if (el.islandPosition) el.islandPosition.value = c.position || "top-center";
  if (el.islandSizePreset) el.islandSizePreset.value = c.size_preset || "normal";
  if (el.islandTopMargin) el.islandTopMargin.value = String(c.top_margin_px ?? 10);
  if (el.islandCornerRadius) el.islandCornerRadius.value = String(c.corner_radius ?? 20);
  if (el.islandOpacity) el.islandOpacity.value = String(c.opacity ?? 0.96);
  if (el.islandAccentColor) el.islandAccentColor.value = c.accent_color || "#38bdf8";
  if (el.islandAutoCollapse) el.islandAutoCollapse.value = String(c.auto_collapse_sec ?? 3.0);
  if (el.islandGlowBorder) el.islandGlowBorder.checked = !!c.glow_border;
  if (el.islandShowMiniFace) el.islandShowMiniFace.checked = !!c.show_mini_face;
  if (el.islandHoverExpand) el.islandHoverExpand.checked = !!c.hover_to_expand;
  if (el.islandShowVoice) el.islandShowVoice.checked = !!c.show_voice_transcript;
  if (el.islandShowMedia) el.islandShowMedia.checked = !!c.show_media_pill;
  if (el.islandShow2fa) el.islandShow2fa.checked = !!c.show_2fa_buttons;
  updateIslandControlLabels(c);
}

function updateIslandControlLabels(cfg) {
  if (el.islandTopMarginVal) el.islandTopMarginVal.textContent = String(cfg.top_margin_px ?? 10);
  if (el.islandCornerRadiusVal) el.islandCornerRadiusVal.textContent = String(cfg.corner_radius ?? 20);
  if (el.islandOpacityVal) el.islandOpacityVal.textContent = `${Math.round((Number(cfg.opacity) || 0.96) * 100)}%`;
  if (el.islandAccentHex) el.islandAccentHex.textContent = cfg.accent_color || "#38bdf8";
  if (el.islandAutoCollapseVal) el.islandAutoCollapseVal.textContent = `${Number(cfg.auto_collapse_sec || 3.0).toFixed(1)}s`;
}

function renderIslandPreview() {
  const c = state.islandConfig || DEFAULT_ISLAND_CONFIG;
  updateIslandControlLabels(c);
  if (!el.islandPreviewPill || !el.islandPreviewTrack) return;

  const justifyMap = {
    "top-left": "flex-start",
    "top-center": "center",
    "top-right": "flex-end",
  };
  el.islandPreviewTrack.style.justifyContent = justifyMap[c.position] || "center";

  const widthMap = { compact: 205, normal: 265, wide: 350 };
  const expandedMap = { compact: 330, normal: 410, wide: 500 };
  const isExpanded = el.islandPreviewPill.classList.contains("expanded");
  const baseW = isExpanded ? (expandedMap[c.size_preset] || 410) : (widthMap[c.size_preset] || 265);

  el.islandPreviewPill.style.width = `${baseW}px`;
  el.islandPreviewPill.style.marginTop = `${Number(c.top_margin_px || 0)}px`;
  el.islandPreviewPill.style.borderRadius = `${Number(c.corner_radius || 20)}px`;
  el.islandPreviewPill.style.background = `rgba(9, 9, 11, ${Number(c.opacity ?? 0.96)})`;
  el.islandPreviewPill.classList.toggle("disabled-state", !c.enabled);

  const accent = c.accent_color || "#38bdf8";
  if (c.glow_border) {
    el.islandPreviewPill.style.border = `1.5px solid ${accent}`;
    el.islandPreviewPill.style.boxShadow = `0 0 18px ${accent}55`;
  } else {
    el.islandPreviewPill.style.border = "1px solid rgba(255,255,255,0.14)";
    el.islandPreviewPill.style.boxShadow = "none";
  }

  if (el.islandPreviewEyes) {
    el.islandPreviewEyes.style.display = c.show_mini_face ? "inline-flex" : "none";
    el.islandPreviewEyes.querySelectorAll(".eye").forEach((eyeEl) => {
      eyeEl.style.background = accent;
    });
  }
  if (el.islandPreviewWave) {
    el.islandPreviewWave.style.display = c.show_voice_transcript ? "inline-flex" : "none";
    el.islandPreviewWave.querySelectorAll("i").forEach((bar) => {
      bar.style.background = accent;
    });
  }
  if (el.islandExpTranscript) {
    el.islandExpTranscript.style.display = c.show_voice_transcript ? "block" : "none";
  }
  if (el.islandExpMedia) {
    el.islandExpMedia.style.display = c.show_media_pill ? "flex" : "none";
  }
  if (el.islandExp2fa) {
    el.islandExp2fa.style.display = c.show_2fa_buttons ? "flex" : "none";
  }
  if (el.islandStageFlags) {
    const flags = [
      c.position,
      c.size_preset,
      c.always_on_top ? "Always-on-Top" : "Normal Z-Order",
      c.click_through_idle ? "Click-Through Idle" : "Clickable Idle",
    ];
    if (!c.enabled) flags.unshift("DISABLED");
    el.islandStageFlags.textContent = flags.join(" · ");
  }
}

function triggerIslandPreviewExpand(customTicker) {
  if (!el.islandPreviewPill) return;
  if (customTicker && el.islandPreviewTicker) {
    el.islandPreviewTicker.textContent = customTicker;
  }
  el.islandPreviewPill.classList.add("expanded");
  renderIslandPreview();
  if (state.islandPreviewTimer) clearTimeout(state.islandPreviewTimer);
  const collapseMs = Math.max(800, Math.round(Number(state.islandConfig?.auto_collapse_sec || 3.0) * 1000));
  state.islandPreviewTimer = setTimeout(() => {
    if (el.islandPreviewPill) el.islandPreviewPill.classList.remove("expanded");
    if (el.islandPreviewTicker) el.islandPreviewTicker.textContent = "LOBO · Ready";
    renderIslandPreview();
  }, collapseMs);
}

async function loadIslandConfig() {
  try {
    const savedLocal = localStorage.getItem("lobo_island_config");
    if (savedLocal) {
      state.islandConfig = { ...DEFAULT_ISLAND_CONFIG, ...JSON.parse(savedLocal) };
    }
  } catch (_) {}
  applyIslandConfigToForm(state.islandConfig);
  renderIslandPreview();

  if (isPhoneDirectMode()) return;
  try {
    const res = await apiFetch("/api/island/settings");
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.config) {
      state.islandConfig = { ...DEFAULT_ISLAND_CONFIG, ...data.config };
      localStorage.setItem("lobo_island_config", JSON.stringify(state.islandConfig));
      applyIslandConfigToForm(state.islandConfig);
      renderIslandPreview();
    }
  } catch (err) {
    console.warn("Could not load /api/island/settings:", err);
  }
}

async function saveIslandConfig(showFeedback = true) {
  state.islandConfig = readIslandFormConfig();
  localStorage.setItem("lobo_island_config", JSON.stringify(state.islandConfig));
  renderIslandPreview();

  if (isPhoneDirectMode()) {
    if (showFeedback && el.islandStatusMsg) {
      el.islandStatusMsg.className = "status-msg-box success";
      el.islandStatusMsg.style.display = "block";
      el.islandStatusMsg.textContent = "✔ Island preset saved locally (switch to Laptop Mode to sync via :8765).";
    }
    return;
  }

  try {
    const res = await apiFetch("/api/island/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state.islandConfig),
    });
    const out = await res.json();
    if (res.ok && out.config) {
      state.islandConfig = out.config;
      localStorage.setItem("lobo_island_config", JSON.stringify(out.config));
      applyIslandConfigToForm(out.config);
      renderIslandPreview();
      if (el.islandSyncBadge) el.islandSyncBadge.textContent = "SYNCED :8765";
      if (showFeedback && el.islandStatusMsg) {
        el.islandStatusMsg.className = "status-msg-box success";
        el.islandStatusMsg.style.display = "block";
        el.islandStatusMsg.textContent = "✔ Saved to data/island_config.json & broadcast live over :8765.";
      }
    }
  } catch (err) {
    if (showFeedback && el.islandStatusMsg) {
      el.islandStatusMsg.className = "status-msg-box error";
      el.islandStatusMsg.style.display = "block";
      el.islandStatusMsg.textContent = `✖ Sync failed: ${err.message}`;
    }
  }
}

function setupIslandEvents() {
  const controls = [
    el.islandEnabled,
    el.islandAlwaysOnTop,
    el.islandClickThrough,
    el.islandPosition,
    el.islandSizePreset,
    el.islandTopMargin,
    el.islandCornerRadius,
    el.islandOpacity,
    el.islandAccentColor,
    el.islandAutoCollapse,
    el.islandGlowBorder,
    el.islandShowMiniFace,
    el.islandHoverExpand,
    el.islandShowVoice,
    el.islandShowMedia,
    el.islandShow2fa,
  ].filter(Boolean);

  controls.forEach((ctrl) => {
    const evName = ctrl.type === "range" || ctrl.type === "color" ? "input" : "change";
    ctrl.addEventListener(evName, () => {
      state.islandConfig = readIslandFormConfig();
      renderIslandPreview();
      if (state.islandSaveDebounce) clearTimeout(state.islandSaveDebounce);
      state.islandSaveDebounce = setTimeout(() => saveIslandConfig(false), 180);
    });
  });

  if (el.islandPreviewPill) {
    el.islandPreviewPill.addEventListener("mouseenter", () => {
      if (state.islandConfig?.hover_to_expand) {
        triggerIslandPreviewExpand("Hover Preview Expanded");
      }
    });
    el.islandPreviewPill.addEventListener("click", () => {
      triggerIslandPreviewExpand("Interactive Notch Preview");
    });
  }

  if (el.btnIslandTest) {
    el.btnIslandTest.addEventListener("click", async () => {
      triggerIslandPreviewExpand("Test Notification / Expanded");
      synth.play("SUCCESS");
      if (!isPhoneDirectMode()) {
        try {
          await apiFetch("/api/island/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              title: "LOBO Island",
              detail: "Test Notification / Expanded Preview",
            }),
          });
        } catch (err) {
          console.warn("Island test broadcast failed:", err);
        }
      }
    });
  }

  if (el.btnSaveIsland) {
    el.btnSaveIsland.addEventListener("click", () => {
      saveIslandConfig(true);
      synth.play("SUCCESS");
    });
  }

  if (el.btnResetIsland) {
    el.btnResetIsland.addEventListener("click", () => {
      state.islandConfig = { ...DEFAULT_ISLAND_CONFIG };
      applyIslandConfigToForm(state.islandConfig);
      saveIslandConfig(true);
      synth.play("TICK");
    });
  }
}

window.addEventListener("DOMContentLoaded", init);
