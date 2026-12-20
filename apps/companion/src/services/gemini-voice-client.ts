import { EmotionId } from "@petbot/protocol";
import {
  isNativeSecureStorageAvailable,
  secureGetItem,
  secureRemoveItem,
  secureSetItem,
} from "./secure-storage.js";

export interface GeminiVoiceAction {
  type:
    | "OPEN_APP"
    | "PLAY_MEDIA"
    | "SEARCH_WEB"
    | "CALL"
    | "ALARM"
    | "TIMER"
    | "CREATE_CALENDAR"
    | "NAVIGATE"
    | "TORCH"
    | "RINGER"
    | "MEDIA"
    | "READ_NOTIFICATIONS"
    | "REPLY_NOTIFICATION"
    | "INSPECT_SCREEN"
    | "CLICK_ELEMENT"
    | "SET_TEXT"
    | "SCROLL"
    | "GLOBAL_NAV"
    | "RUN_AUTOMATION"
    | "ADD_HABIT"
    | "COMPLETE_HABIT"
    | "SAVE_NOTE"
    | "WIDGET"
    | "DESKTOP_TOOL"
    | "RUN_PC_SCRIPT"
    | "ASK_CLARIFICATION"
    | "NONE";
  params: Record<string, unknown>;
}

export type GeminiTargetDevice = "PHONE" | "DESKTOP" | "ROBOT" | "MULTI" | "NONE";

export interface GeminiTargetedTask extends GeminiVoiceAction {
  targetDevice?: GeminiTargetDevice;
}

export interface GeminiVoiceTurnResponse {
  transcript: string;
  spokenReply: string;
  speechText?: string;
  targetDevice?: GeminiTargetDevice;
  emotion: EmotionId;
  action: GeminiVoiceAction;
  tasks?: GeminiTargetedTask[];
  usedGemini: boolean;
  modelUsed?: string;
  continueLoop?: boolean;
  predictedOutcome?: string;
}

// Compatibility export only. Credentials must be supplied explicitly and are
// never shipped in the client bundle.
export const DEFAULT_NVIDIA_API_KEY = "";

export const NVIDIA_CHAT_COMPLETIONS_URL =
  "https://integrate.api.nvidia.com/v1/chat/completions";

export const NVIDIA_AUDIO_MODEL_PRIORITY = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
] as const;

export const NVIDIA_TEXT_MODEL_PRIORITY = [
  "nvidia/nemotron-3-ultra-550b-a55b",
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "qwen/qwen4-35b-a3b",
  "minimaxai/minimax-m3.1-flash",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "nvidia/nemotron-3.5-bolt-e4b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
] as const;

export const FREE_TIER_MODEL_PRIORITY = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite",
] as const;

let cachedWorkingModel: string | null = null;
let cachedNvidiaTextModel: string | null = null;

const NVIDIA_DEAD_MODEL_TTL_MS = 600_000;
const deadNvidiaModels = new Map<string, number>();

export function getActiveGeminiModel(): string {
  return cachedWorkingModel ?? FREE_TIER_MODEL_PRIORITY[0];
}

const pcLanSttCooldownUntil = new Map<string, number>();

export function resetPcLanSttCooldownForTest(): void {
  pcLanSttCooldownUntil.clear();
}

export function clearDeadNvidiaModelsCache(): void {
  deadNvidiaModels.clear();
}

export function isNvidiaModelMarkedDead(model: string, nowMs = Date.now()): boolean {
  const expiry = deadNvidiaModels.get(model);
  if (expiry === undefined) return false;
  if (nowMs >= expiry) {
    deadNvidiaModels.delete(model);
    return false;
  }
  return true;
}

function markNvidiaModelDead(model: string, nowMs = Date.now()): void {
  deadNvidiaModels.set(model, nowMs + NVIDIA_DEAD_MODEL_TTL_MS);
  if (cachedNvidiaTextModel === model) {
    cachedNvidiaTextModel = null;
  }
}

function isInvalidOrDeadModelError(status: number, bodyText: string): boolean {
  if (status === 404 || status === 410) return true;
  if (status !== 400) return false;
  return /\b(?:model(?:_id)?|endpoint)\b.*\b(?:not\s+found|invalid|unsupported|unavailable|does\s+not\s+exist|unknown|deprecated|decommissioned)\b|\b(?:unknown\s+model|invalid\s+model|model\s+not\s+found|not\s+supported\s+for\s+this\s+model|decommissioned)\b/i.test(
    bodyText || ""
  );
}

export function resetGeminiModelCacheForTest(): void {
  cachedWorkingModel = null;
  cachedNvidiaTextModel = null;
  pcLanSttCooldownUntil.clear();
  deadNvidiaModels.clear();
}

const NVIDIA_KEY_STORAGE = "lobo_nvidia_api_key";
const GEMINI_KEY_STORAGE = "lobo_gemini_api_key";
let memoryNvidiaKeyOverride: string | null = null;
let memoryGeminiKeyOverride: string | null = null;

export function resetVoiceKeyMemoryCacheForTest(): void {
  memoryNvidiaKeyOverride = null;
  memoryGeminiKeyOverride = null;
}

function readLegacyLocalStorageKey(storageKey: string): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(storageKey);
      return stored !== null ? stored.trim() : null;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function removeLegacyLocalStorageKey(storageKey: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(storageKey);
    }
  } catch {
    // ignore storage errors
  }
}

function isVitestUnitEnv(): boolean {
  const proc = (globalThis as unknown as {
    process?: { env?: Record<string, string | undefined> };
  }).process;
  return Boolean(proc?.env?.["VITEST"]);
}

export function isNvidiaApiKey(apiKey: string): boolean {
  return apiKey.trim().startsWith("nvapi-");
}

export function getSavedNvidiaApiKey(): string {
  if (isNativeSecureStorageAvailable()) {
    if (memoryNvidiaKeyOverride !== null) {
      return memoryNvidiaKeyOverride;
    }
    const legacy = readLegacyLocalStorageKey(NVIDIA_KEY_STORAGE);
    return legacy ?? "";
  }
  const stored = readLegacyLocalStorageKey(NVIDIA_KEY_STORAGE);
  if (stored !== null) {
    memoryNvidiaKeyOverride = stored;
    return stored;
  }
  if (memoryNvidiaKeyOverride !== null) {
    return memoryNvidiaKeyOverride;
  }
  return "";
}

export function getNvidiaApiKey(): string {
  return getSavedNvidiaApiKey();
}

export function saveNvidiaApiKey(apiKey: string): void {
  const clean = apiKey.trim();
  memoryNvidiaKeyOverride = clean;
  deadNvidiaModels.clear();
  if (isNativeSecureStorageAvailable()) {
    removeLegacyLocalStorageKey(NVIDIA_KEY_STORAGE);
    if (clean) {
      void secureSetItem(NVIDIA_KEY_STORAGE, clean);
    } else {
      void secureRemoveItem(NVIDIA_KEY_STORAGE);
    }
    return;
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(NVIDIA_KEY_STORAGE, clean);
    }
  } catch {
    // ignore storage errors
  }
}

export function setNvidiaApiKey(apiKey: string): void {
  saveNvidiaApiKey(apiKey);
}

export function resetNvidiaApiKey(): string {
  memoryNvidiaKeyOverride = null;
  deadNvidiaModels.clear();
  removeLegacyLocalStorageKey(NVIDIA_KEY_STORAGE);
  if (isNativeSecureStorageAvailable()) {
    void secureRemoveItem(NVIDIA_KEY_STORAGE);
  }
  return DEFAULT_NVIDIA_API_KEY;
}

export function getSavedGeminiApiKey(): string {
  if (isNativeSecureStorageAvailable()) {
    if (memoryGeminiKeyOverride !== null) {
      return memoryGeminiKeyOverride;
    }
    const legacy = readLegacyLocalStorageKey(GEMINI_KEY_STORAGE);
    return legacy ?? "";
  }
  const stored = readLegacyLocalStorageKey(GEMINI_KEY_STORAGE);
  if (stored !== null) {
    memoryGeminiKeyOverride = stored;
    return stored;
  }
  if (memoryGeminiKeyOverride !== null) {
    return memoryGeminiKeyOverride;
  }
  return "";
}

export function getGeminiApiKey(): string {
  return getSavedGeminiApiKey();
}

export function getSavedAiApiKey(): string {
  return getSavedNvidiaApiKey() || getSavedGeminiApiKey();
}

export function saveGeminiApiKey(apiKey: string): void {
  const clean = apiKey.trim();
  memoryGeminiKeyOverride = clean;
  if (isNativeSecureStorageAvailable()) {
    removeLegacyLocalStorageKey(GEMINI_KEY_STORAGE);
    if (clean) {
      void secureSetItem(GEMINI_KEY_STORAGE, clean);
    } else {
      void secureRemoveItem(GEMINI_KEY_STORAGE);
    }
    return;
  }
  try {
    if (typeof localStorage !== "undefined") {
      if (clean) {
        localStorage.setItem(GEMINI_KEY_STORAGE, clean);
      } else {
        localStorage.removeItem(GEMINI_KEY_STORAGE);
      }
    }
  } catch {
    // ignore storage errors
  }
}

export function setGeminiApiKey(apiKey: string): void {
  saveGeminiApiKey(apiKey);
}

/**
 * Hydrates NVIDIA and Gemini API keys from Android Keystore AES-256-GCM into
 * module in-memory cache on native platforms, migrating any legacy plaintext
 * `localStorage` keys and wiping them from `localStorage`.
 */
export async function hydrateVoiceApiKeysFromSecureStorage(): Promise<{
  nvidiaApiKey: string;
  geminiApiKey: string;
}> {
  if (!isNativeSecureStorageAvailable()) {
    return {
      nvidiaApiKey: getSavedNvidiaApiKey(),
      geminiApiKey: getSavedGeminiApiKey(),
    };
  }

  const hydrateOne = async (
    storageKey: string,
    setCache: (val: string) => void
  ): Promise<void> => {
    const ksRaw = await secureGetItem(storageKey);
    const ksClean = ksRaw?.trim() ?? "";
    const legacy = readLegacyLocalStorageKey(storageKey) ?? "";

    if (ksClean) {
      setCache(ksClean);
      if (legacy) {
        removeLegacyLocalStorageKey(storageKey);
      }
      return;
    }

    if (legacy) {
      setCache(legacy);
      const saved = await secureSetItem(storageKey, legacy);
      if (saved) {
        removeLegacyLocalStorageKey(storageKey);
      }
      return;
    }

    setCache("");
  };

  await Promise.all([
    hydrateOne(NVIDIA_KEY_STORAGE, (v) => {
      memoryNvidiaKeyOverride = v;
    }),
    hydrateOne(GEMINI_KEY_STORAGE, (v) => {
      memoryGeminiKeyOverride = v;
    }),
  ]);

  return {
    nvidiaApiKey: getSavedNvidiaApiKey(),
    geminiApiKey: getSavedGeminiApiKey(),
  };
}

/**
 * Encodes 16kHz 16-bit mono PCM bytes into a standard 44-byte RIFF WAV container.
 */
export function pcm16ToWavBytes(pcmBytes: Uint8Array, sampleRate = 16000): Uint8Array {
  const dataSize = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);

  // "RIFF"
  wav[0] = 0x52;
  wav[1] = 0x49;
  wav[2] = 0x46;
  wav[3] = 0x46;
  view.setUint32(4, 36 + dataSize, true);
  // "WAVE"
  wav[8] = 0x57;
  wav[9] = 0x41;
  wav[10] = 0x56;
  wav[11] = 0x45;
  // "fmt "
  wav[12] = 0x66;
  wav[13] = 0x6d;
  wav[14] = 0x74;
  wav[15] = 0x20;
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  // "data"
  wav[36] = 0x64;
  wav[37] = 0x61;
  wav[38] = 0x74;
  wav[39] = 0x61;
  view.setUint32(40, dataSize, true);

  wav.set(pcmBytes.subarray(0, dataSize), 44);
  return wav;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x4000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    for (let j = 0; j < slice.length; j++) {
      binary += String.fromCharCode(slice[j]!);
    }
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function mapEmotionName(name: string | undefined): EmotionId {
  switch ((name || "").toUpperCase()) {
    case "FOCUSED":
      return EmotionId.FOCUSED;
    case "CURIOUS":
      return EmotionId.CURIOUS;
    case "SLEEPY":
      return EmotionId.SLEEPY;
    case "ALERT":
      return EmotionId.ALERT;
    case "SPEAKING":
      return EmotionId.SPEAKING;
    default:
      return EmotionId.HAPPY;
  }
}

export function inferActionTargetDevice(
  actionType: GeminiVoiceAction["type"]
): GeminiTargetDevice {
  switch (actionType) {
    case "DESKTOP_TOOL":
    case "RUN_PC_SCRIPT":
      return "DESKTOP";
    case "ADD_HABIT":
    case "COMPLETE_HABIT":
    case "SAVE_NOTE":
    case "WIDGET":
      return "ROBOT";
    case "NONE":
      return "NONE";
    default:
      return "PHONE";
  }
}

export function splitTasksAndSpeechResponse(turn: GeminiVoiceTurnResponse): {
  tasks: GeminiTargetedTask[];
  speechText: string;
  targetSummary: GeminiTargetDevice;
} {
  const rawTasks: GeminiTargetedTask[] =
    Array.isArray(turn.tasks) && turn.tasks.length > 0
      ? turn.tasks.filter((t) => t && t.type && t.type !== "NONE")
      : turn.action && turn.action.type !== "NONE"
        ? [{ ...turn.action, targetDevice: turn.targetDevice ?? inferActionTargetDevice(turn.action.type) }]
        : [];

  const tasks: GeminiTargetedTask[] = rawTasks.map((t) => ({
    type: t.type,
    params: t.params || {},
    targetDevice: t.targetDevice ?? inferActionTargetDevice(t.type),
  }));

  let speech = sanitizeForSpeech(turn.speechText || turn.spokenReply || "");
  speech = speech
    .replace(/\{[\s\S]*?\}/g, " ")
    .replace(/[A-Za-z]:\\[^\s]+/g, " ")
    .replace(/\/(?:Users|home|tmp|var|etc)\/[^\s]+/gi, " ")
    .replace(
      /\b(?:OPEN_APP|PLAY_MEDIA|SEARCH_WEB|CREATE_CALENDAR|READ_NOTIFICATIONS|REPLY_NOTIFICATION|INSPECT_SCREEN|CLICK_ELEMENT|SET_TEXT|SCROLL|GLOBAL_NAV|RUN_AUTOMATION|ADD_HABIT|COMPLETE_HABIT|SAVE_NOTE|DESKTOP_TOOL|RUN_PC_SCRIPT|ASK_CLARIFICATION|file_list_dir|os_organize_downloads|sys_inspect_processes|chrome_control)\b/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

  if (speech.length > 220) {
    const cut = speech.slice(0, 217);
    const lastSpace = cut.lastIndexOf(" ");
    speech = (lastSpace > 100 ? cut.slice(0, lastSpace) : cut).trimEnd() + ".";
  }

  const devices = new Set(tasks.map((t) => t.targetDevice).filter((d) => d && d !== "NONE"));
  const targetSummary: GeminiTargetDevice =
    devices.size === 0 ? "NONE" : devices.size === 1 ? (Array.from(devices)[0] as GeminiTargetDevice) : "MULTI";

  return {
    tasks,
    speechText: speech || (tasks.length > 0 ? "Done." : "Okay."),
    targetSummary,
  };
}

function stripThinkingAndFences(rawText: string): string {
  return (rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function extractBalancedJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  const last = raw.lastIndexOf("}");
  return last > start ? raw.slice(start, last + 1) : null;
}

function parseGeminiJsonPayload(
  rawText: string,
  fallbackTranscript = ""
): Omit<GeminiVoiceTurnResponse, "usedGemini"> {
  let cleaned = stripThinkingAndFences(rawText);
  const extracted = extractBalancedJsonObject(cleaned);
  if (extracted) {
    cleaned = extracted;
  }

  try {
    const obj = JSON.parse(cleaned) as {
      transcript?: string;
      speechText?: string;
      spokenReply?: string;
      targetDevice?: GeminiTargetDevice;
      emotion?: string;
      continueLoop?: boolean;
      predictedOutcome?: string;
      action?: { type?: string; params?: Record<string, unknown> };
      tasks?: Array<{ type?: string; params?: Record<string, unknown>; targetDevice?: GeminiTargetDevice }>;
    };
    const parsedTasks: GeminiTargetedTask[] = Array.isArray(obj.tasks)
      ? obj.tasks
          .filter((t) => t && t.type && t.type !== "NONE")
          .map((t) => {
            const actionType = (t.type as GeminiVoiceAction["type"]) || "NONE";
            return {
              type: actionType,
              params: t.params || {},
              targetDevice: t.targetDevice ?? inferActionTargetDevice(actionType),
            };
          })
      : [];
    const primaryAction: GeminiVoiceAction =
      obj.action?.type && obj.action.type !== "NONE"
        ? {
            type: obj.action.type as GeminiVoiceAction["type"],
            params: obj.action.params || {},
          }
        : parsedTasks[0]
          ? { type: parsedTasks[0].type, params: parsedTasks[0].params }
          : { type: "NONE", params: {} };
    const speechRaw = obj.speechText || obj.spokenReply || "Done.";
    const parsed: Omit<GeminiVoiceTurnResponse, "usedGemini"> = {
      transcript: obj.transcript || fallbackTranscript,
      spokenReply: speechRaw,
      speechText: speechRaw,
      targetDevice: obj.targetDevice ?? inferActionTargetDevice(primaryAction.type),
      emotion: mapEmotionName(obj.emotion),
      ...(typeof obj.continueLoop === "boolean" ? { continueLoop: obj.continueLoop } : {}),
      ...(obj.predictedOutcome ? { predictedOutcome: String(obj.predictedOutcome) } : {}),
      action: primaryAction,
      ...(parsedTasks.length > 0 ? { tasks: parsedTasks } : {}),
    };
    const split = splitTasksAndSpeechResponse({ ...parsed, usedGemini: true });
    parsed.speechText = split.speechText;
    parsed.spokenReply = split.speechText;
    if (split.tasks.length > 0) {
      parsed.tasks = split.tasks;
      parsed.targetDevice = split.targetSummary;
    }
    return parsed;
  } catch {
    const speechMatch = cleaned.match(/"(?:speechText|spokenReply)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/);
    let safeSpeech = "Okay.";
    if (speechMatch?.[1]) {
      try {
        safeSpeech = sanitizeForSpeech(JSON.parse(`"${speechMatch[1]}"`) as string) || "Okay.";
      } catch {
        safeSpeech = sanitizeForSpeech(speechMatch[1]) || "Okay.";
      }
    } else if (
      !/^\s*[\{\[]/.test(cleaned) &&
      !/"(?:transcript|action|tasks|speechText|spokenReply|emotion|targetDevice)"\s*:/.test(cleaned)
    ) {
      safeSpeech = sanitizeForSpeech(cleaned.slice(0, 180)) || "Okay.";
    } else {
      safeSpeech = "Sorry, I had trouble parsing that response.";
    }
    return {
      transcript: fallbackTranscript,
      spokenReply: safeSpeech,
      speechText: safeSpeech,
      targetDevice: "NONE",
      emotion: EmotionId.HAPPY,
      action: { type: "NONE", params: {} },
    };
  }
}

/**
 * Handles unambiguous media requests before an LLM plan can accidentally turn
 * them into the slower OPEN_APP -> inspect -> type flow. This is intentionally
 * narrow: ordinary media controls such as "pause" and "next" stay MEDIA
 * commands and are not rewritten into a search/play request.
 */
export function inferDeterministicVoiceAction(utterance: string): GeminiVoiceAction | null {
  let clean = utterance
    .trim()
    .replace(/^(?:hey|hi|hello)\s+max\s*,?\s*/i, "")
    .replace(/[?.!]+$/g, "")
    .trim();

  const match = clean.match(
    /^(?:please\s+)?(?:play|watch|stream|listen(?:\s+to)?)\s+(.+?)\s*$/i
  );
  if (!match?.[1]) return null;

  let query = match[1].trim().replace(/[?.!]+$/g, "").trim();
  let app = "youtube";
  const appSuffix = query.match(
    /\s+(?:on|in|using)\s+(youtube(?:\s+music)?|spotify|music)\s*$/i
  );
  if (appSuffix?.[1]) {
    const requestedApp = appSuffix[1].toLowerCase();
    app = requestedApp.includes("spotify")
      ? "spotify"
      : requestedApp.includes("music") && !requestedApp.includes("youtube")
        ? "music"
        : "youtube";
    query = query.slice(0, appSuffix.index).trim();
  }

  const normalizedQuery = query.toLowerCase().replace(/\s+/g, " ").trim();
  if (
    !normalizedQuery ||
    /^(?:pause|resume|stop|next|previous|prev|skip|mute|unmute|play|music|audio)$/.test(
      normalizedQuery
    )
  ) {
    return null;
  }

  return { type: "PLAY_MEDIA", params: { query, app } };
}

function applyDeterministicVoiceRouting(
  utterance: string,
  parsed: Omit<GeminiVoiceTurnResponse, "usedGemini">
): Omit<GeminiVoiceTurnResponse, "usedGemini"> {
  const action = inferDeterministicVoiceAction(utterance);
  if (!action) return parsed;

  const task: GeminiTargetedTask = { ...action, targetDevice: "PHONE" };
  return {
    ...parsed,
    transcript: parsed.transcript || utterance,
    action,
    tasks: [task],
    targetDevice: "PHONE",
    continueLoop: true,
    predictedOutcome: `The ${String(action.params.app || "media")} player is visibly playing "${String(action.params.query)}".`,
  };
}

export interface GeminiContextSnapshot {
  habits: string[];
  widgets: string[];
  persona: string;
  automations?: string[];
  conversationContext?: string;
  capabilities?: {
    nativeAndroid?: boolean;
    robotConnected?: boolean;
    notificationListener?: boolean;
    accessibilityService?: boolean;
    dndAccess?: boolean;
  };
}

function buildSystemInstruction(ctx: GeminiContextSnapshot): string {
  const caps = ctx.capabilities ?? {};
  const capSummary = [
    `nativeAndroid=${caps.nativeAndroid ? "yes" : "web_preview"}`,
    `robotConnected=${caps.robotConnected ? "yes" : "no"}`,
    `notificationAccess=${caps.notificationListener ? "granted" : "disabled"}`,
    `accessibilityControl=${caps.accessibilityService ? "granted" : "disabled"}`,
    `dndAccess=${caps.dndAccess ? "granted" : "disabled"}`,
  ].join(", ");

  return [
    `You are Lobo (${ctx.persona}), a fast desk companion robot connected to the user's Android phone.`,
    `Live capabilities: ${capSummary}.`,
    `User habits: ${ctx.habits.join(", ") || "none"}.`,
    `Robot screens/widgets: ${ctx.widgets.join(", ")}.`,
    `Saved automations: ${(ctx.automations ?? []).join(", ") || "none"}.`,
    ...(ctx.conversationContext?.trim()
      ? [`Recent conversation context (most recent last):\n${ctx.conversationContext.trim()}`]
      : []),
    `Respond ONLY with valid JSON (no markdown fences):`,
    `{"transcript":"<what user asked>","speechText":"<short natural spoken words ONLY for Lobo speaker, max 2 short sentences, zero JSON/code/tool names/paths/URLs>","spokenReply":"<same concise speechText>","targetDevice":"PHONE|DESKTOP|ROBOT|MULTI|NONE","emotion":"HAPPY|FOCUSED|CURIOUS|ALERT","predictedOutcome":"<expected end state>","continueLoop":false,"tasks":[{"targetDevice":"PHONE|DESKTOP|ROBOT","type":"OPEN_APP|PLAY_MEDIA|SEARCH_WEB|CALL|ALARM|TIMER|CREATE_CALENDAR|NAVIGATE|TORCH|RINGER|MEDIA|READ_NOTIFICATIONS|REPLY_NOTIFICATION|INSPECT_SCREEN|CLICK_ELEMENT|SET_TEXT|SCROLL|GLOBAL_NAV|RUN_AUTOMATION|DESKTOP_TOOL|RUN_PC_SCRIPT|ADD_HABIT|COMPLETE_HABIT|SAVE_NOTE|WIDGET|ASK_CLARIFICATION|NONE","params":{}}],"action":{"type":"<primary action from tasks or NONE>","params":{}}}`,
    `Strict honesty, Task-vs-Speech separation & device routing rules:`,
    `- Put ALL executable commands inside "tasks" routed cleanly to the exact targetDevice: "PHONE" (Artemis Android agent & OS intents for phone apps, calls, alarms, UI, playback, notifications), "DESKTOP" (full Hermes Agent harness on Windows PC for apps, files, coding, git, builds, terminal, PC Chrome/GUI visual automation), or "ROBOT" (ESP32-S3 habits, notes, timers, widgets). Leave "tasks":[] when just chatting.`,
    `- Keep "speechText" strictly natural human speech ONLY for audio TTS output on Lobo — NEVER mention JSON keys, tool names, file paths, URLs, or Markdown in "speechText".`,
    `- NEVER claim completion after just opening an app (OPEN_APP / SEARCH_WEB / PLAY_MEDIA) when the user asked to PLAY, WATCH, SEND, FIND, MESSAGE, or DO something inside the app! Always set "continueLoop":true until you verify the target result/playback on screen via INSPECT_SCREEN / CLICK_ELEMENT / SET_TEXT.`,
    `- For "play <video/show/song>" requests: use PLAY_MEDIA {"query":"<title>","app":"youtube|spotify|any","sortByLatest":true|false} (set sortByLatest=true when the user asks for latest/new/today/recent) with "continueLoop":true.`,
    `- If an action fails or target isn't visible, dynamically pivot (SCROLL, INSPECT_SCREEN, SET_TEXT, or ask clarification).`,
    `- NEVER invent targets, recipients, or payment details. If required info (e.g. recipient, which app, timer duration, payment confirmation) is missing, use ASK_CLARIFICATION.`,
    `- Do NOT claim a privileged phone action worked unless the capability is granted and verified.`,
    `- PLAY_MEDIA: {"query":"f1 show","app":"youtube|spotify|music|any"}`,
    `- OPEN_APP: {"appName":"YouTube"}`,
    `- SEARCH_WEB: {"query":"...","target":"google|youtube"}`,
    `- CALL: {"phoneNumber":"..."}`,
    `- ALARM: {"hour":7,"minutes":0,"message":"..."}`,
    `- TIMER: {"seconds":300,"message":"..."}`,
    `- CREATE_CALENDAR: {"title":"..."}`,
    `- NAVIGATE: {"destination":"..."}`,
    `- TORCH: {"enabled":true}`,
    `- RINGER: {"mode":"SILENT|VIBRATE|NORMAL"}`,
    `- MEDIA: {"command":"PLAY|PAUSE|PLAY_PAUSE|NEXT|PREVIOUS"}`,
    `- READ_NOTIFICATIONS: {}`,
    `- REPLY_NOTIFICATION: {"recipient":"...","replyText":"..."}`,
    `- INSPECT_SCREEN: {}`,
    `- CLICK_ELEMENT: {"textMatch":"...","nodeId":"..."}`,
    `- SET_TEXT: {"textMatch":"...","text":"..."}`,
    `- SCROLL: {"direction":"DOWN|UP"}`,
    `- GLOBAL_NAV: {"action":"BACK|HOME|RECENTS"}`,
    `- RUN_AUTOMATION: {"name":"..."}`,
    `- DESKTOP_TOOL: {"command":"<full natural language PC goal for Hermes Agent>"} OR {"toolName":"<explicit tool>","params":{}} (delegates PC/coding/terminal/file/PC-browser/Windows-GUI goals to Hermes Agent on connected Desktop)`,
    `- RUN_PC_SCRIPT: {"name":"...","args":[]} (runs saved managed script on connected PC via Desktop Harness)`,
    `- ADD_HABIT: {"title":"..."}`,
    `- COMPLETE_HABIT: {"title":"..."}`,
    `- SAVE_NOTE: {"text":"..."}`,
    `- WIDGET: {"name":"Clock|Habits Tracker|Quick Notes|Focus Timer|Hydration|Pet Face"}`,
    `- ASK_CLARIFICATION: {"question":"..."}`,
  ].join("\n");
}

function rankDiscoveredModel(modelId: string): number {
  const m = modelId.toLowerCase();
  if (
    !m.startsWith("gemini-") ||
    m.includes("embedding") ||
    m.includes("imagen") ||
    m.includes("veo") ||
    m.includes("lyria") ||
    m.includes("tts") ||
    m.includes("live") ||
    m.includes("robotics") ||
    m.includes("decision") ||
    m.includes("deep-research") ||
    m.includes("vision")
  ) {
    return 9999;
  }
  if (m.includes("flash-lite")) return 10;
  if (m.includes("hydrogen")) return 20;
  if (m.includes("flash")) return 30;
  if (m.includes("lite")) return 40;
  if (m.includes("pro")) return 80;
  return 60;
}

async function discoverAvailableFreeModels(apiKey: string): Promise<string[]> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const candidates = (data.models ?? [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter((id) => rankDiscoveredModel(id) < 9000)
      .sort((a, b) => rankDiscoveredModel(a) - rankDiscoveredModel(b));
    return candidates;
  } catch {
    return [];
  }
}

async function tryGeminiModel(
  apiKey: string,
  model: string,
  parts: Array<Record<string, unknown>>,
  ctx: GeminiContextSnapshot,
  systemPromptOverride?: string,
  maxOutputTokens = 512,
  temperature = 0.25
): Promise<{ ok: true; text: string } | { ok: false; status: number; fatalAuth: boolean }> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 8000) : null;

  const postRequest = async (includeThinkingZero: boolean) => {
    const generationConfig: Record<string, unknown> = {
      temperature,
      maxOutputTokens,
      responseMimeType: "application/json",
    };
    if (includeThinkingZero) {
      generationConfig["thinkingConfig"] = { thinkingBudget: 0 };
    }
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPromptOverride ?? buildSystemInstruction(ctx) }],
        },
        contents: [{ role: "user", parts }],
        generationConfig,
      }),
    });
  };

  try {
    const useZeroThinking = model.startsWith("gemini-2.5-");
    let response = await postRequest(useZeroThinking);
    if (!response.ok && response.status === 400 && useZeroThinking) {
      response = await postRequest(false);
    }

    if (response.ok) {
      const json = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (text.trim()) {
        return { ok: true, text };
      }
    }

    return {
      ok: false,
      status: response.status,
      fatalAuth: response.status === 401 || response.status === 403,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      fatalAuth: false,
    };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function callGeminiGenerateContent(
  apiKey: string,
  parts: Array<Record<string, unknown>>,
  ctx: GeminiContextSnapshot,
  systemPromptOverride?: string,
  maxOutputTokens = 512,
  temperature = 0.25
): Promise<{ text: string; modelUsed: string }> {
  const tried = new Set<string>();
  const initialCandidates = cachedWorkingModel
    ? [cachedWorkingModel, ...FREE_TIER_MODEL_PRIORITY]
    : [...FREE_TIER_MODEL_PRIORITY];

  let lastStatus = 0;
  let lastModel = initialCandidates[0] ?? "gemini-2.5-flash";
  const deadlineMs = Date.now() + 18000;

  for (const model of initialCandidates) {
    if (tried.has(model)) continue;
    if (tried.size > 0 && Date.now() >= deadlineMs) break;
    tried.add(model);
    lastModel = model;

    const attempt = await tryGeminiModel(
      apiKey,
      model,
      parts,
      ctx,
      systemPromptOverride,
      maxOutputTokens,
      temperature
    );
    if (attempt.ok) {
      cachedWorkingModel = model;
      return { text: attempt.text, modelUsed: model };
    }
    lastStatus = attempt.status;
    if (cachedWorkingModel === model) {
      cachedWorkingModel = null;
    }
    if (attempt.fatalAuth) {
      throw new Error(`Invalid Gemini API key (${attempt.status})`);
    }
  }

  // Self-heal if Google rotated free-tier model IDs: query live /v1beta/models list
  if (Date.now() < deadlineMs) {
    const discovered = await discoverAvailableFreeModels(apiKey);
    for (const model of discovered.slice(0, 3)) {
      if (tried.has(model)) continue;
      if (Date.now() >= deadlineMs) break;
      tried.add(model);
      lastModel = model;

      const attempt = await tryGeminiModel(
        apiKey,
        model,
        parts,
        ctx,
        systemPromptOverride,
        maxOutputTokens,
        temperature
      );
      if (attempt.ok) {
        cachedWorkingModel = model;
        return { text: attempt.text, modelUsed: model };
      }
      lastStatus = attempt.status;
      if (attempt.fatalAuth) {
        throw new Error(`Invalid Gemini API key (${attempt.status})`);
      }
    }
  }

  throw new Error(`No available free Gemini model responded (${lastModel}: HTTP ${lastStatus || "ERR"})`);
}

export const NVIDIA_VISION_MODEL_PRIORITY = [
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "meta/llama-3.2-90b-vision-instruct",
  "nvidia/llama-3.1-nemotron-nano-vl-8b-v1",
] as const;

export interface ArtemisMultimodalCallOptions {
  apiKey?: string;
  systemPrompt: string;
  userPrompt: string;
  screenshotBase64?: string;
  screenshotMime?: string;
  ctx: GeminiContextSnapshot;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Shared multimodal JSON completion helper for the Artemis mobile controlling engine.
 * Tries image + text first when a screenshot is provided, and degrades cleanly to text+elements
 * if the selected VLM backend rejects multimodal payloads.
 */
export async function callArtemisMultimodalJson(
  options: ArtemisMultimodalCallOptions
): Promise<{ text: string; modelUsed: string; usedScreenshot: boolean }> {
  const cleanKey = (options.apiKey ?? getSavedAiApiKey()).trim();
  if (!cleanKey) {
    throw new Error("Add an NVIDIA or Gemini API key to drive multi-step mobile control.");
  }

  const maxTokens = options.maxTokens ?? 900;
  const temperature = options.temperature ?? 0.15;
  const shot = (options.screenshotBase64 ?? "").trim();
  const mime = options.screenshotMime || "image/jpeg";

  if (isNvidiaApiKey(cleanKey)) {
    if (shot) {
      try {
        const visionMessages: Array<Record<string, unknown>> = [
          { role: "system", content: options.systemPrompt },
          {
            role: "user",
            content: [
              { type: "text", text: options.userPrompt },
              {
                type: "image_url",
                image_url: { url: `data:${mime};base64,${shot}` },
              },
            ],
          },
        ];
        const res = await callNvidiaChatCompletion(
          cleanKey,
          NVIDIA_VISION_MODEL_PRIORITY,
          visionMessages,
          maxTokens,
          temperature
        );
        return { ...res, usedScreenshot: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("401") || msg.includes("403")) {
          throw err;
        }
        // Fallback to high-speed NVIDIA text reasoning over Artemis indexed elements
      }
    }

    const res = await callNvidiaChatCompletion(
      cleanKey,
      NVIDIA_TEXT_MODEL_PRIORITY,
      [
        { role: "system", content: options.systemPrompt },
        { role: "user", content: options.userPrompt },
      ],
      maxTokens,
      temperature
    );
    return { ...res, usedScreenshot: false };
  }

  if (shot) {
    try {
      const res = await callGeminiGenerateContent(
        cleanKey,
        [
          { text: options.userPrompt },
          { inlineData: { mimeType: mime, data: shot } },
        ],
        options.ctx,
        options.systemPrompt,
        maxTokens,
        temperature
      );
      return { ...res, usedScreenshot: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("401") || msg.includes("403")) {
        throw err;
      }
    }
  }

  const res = await callGeminiGenerateContent(
    cleanKey,
    [{ text: options.userPrompt }],
    options.ctx,
    options.systemPrompt,
    maxTokens,
    temperature
  );
  return { ...res, usedScreenshot: false };
}

async function postJsonCorsSafe(
  url: string,
  headers: Record<string, string>,
  bodyObj: Record<string, unknown>,
  timeoutMs = 22000
): Promise<{ ok: boolean; status: number; bodyText: string }> {
  const body = JSON.stringify(bodyObj);
  if (typeof window !== "undefined") {
    const cap = (window as unknown as {
      Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, any> };
    }).Capacitor;
    const plugin = cap?.isPluginAvailable?.("PetBotMobileHarness")
      ? cap.Plugins?.PetBotMobileHarness
      : null;
    if (plugin && typeof plugin.httpPostJson === "function") {
      try {
        const res = await plugin.httpPostJson({ url, headers, body, timeoutMs });
        if (typeof res?.status === "number") {
          return {
            ok: Boolean(res.ok),
            status: res.status,
            bodyText: String(res.body || ""),
          };
        }
      } catch {
        // fallback cleanly to proxy check below
      }
    }

    // Browser runtime (Desktop Web Preview / Playwright E2E): route integrate.api.nvidia.com
    // through loopback Desktop Harness (:8788) or Cloud Gateway (:8787) proxy when on localhost,
    // and fall through to direct fetch() for non-localhost browsers or when local proxies are offline.
    if (url.startsWith("https://integrate.api.nvidia.com/")) {
      const proxyCandidates =
        window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost"
          ? [
              "http://127.0.0.1:8788/api/nvidia/chat/completions",
              "http://127.0.0.1:8787/api/v1/nvidia/chat/completions",
            ]
          : [];
      for (const proxyUrl of proxyCandidates) {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          const response = await fetch(proxyUrl, {
            method: "POST",
            headers,
            ...(controller ? { signal: controller.signal } : {}),
            body,
          });
          if (
            response.status === 404 ||
            response.status === 502 ||
            response.status === 503 ||
            response.status === 504
          ) {
            continue;
          }
          const bodyText = await response.text();
          return { ok: response.ok, status: response.status, bodyText };
        } catch {
          // try next local proxy or fall through to direct fetch
        } finally {
          if (timeout) clearTimeout(timeout);
        }
      }
    }
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      ...(controller ? { signal: controller.signal } : {}),
      body,
    });
    const bodyText = await response.text();
    return { ok: response.ok, status: response.status, bodyText };
  } catch {
    return { ok: false, status: 0, bodyText: "" };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function callNvidiaChatCompletion(
  apiKey: string,
  candidateModels: readonly string[],
  messages: Array<Record<string, unknown>>,
  maxTokens = 700,
  temperature = 0.2,
  timeoutMs = 9000
): Promise<{ text: string; modelUsed: string }> {
  const cleanKey = apiKey.trim();
  const baseOrdered =
    cachedNvidiaTextModel && candidateModels.includes(cachedNvidiaTextModel)
      ? [cachedNvidiaTextModel, ...candidateModels.filter((m) => m !== cachedNvidiaTextModel)]
      : [...candidateModels];
  const nowMs = Date.now();
  const ordered = baseOrdered.filter((m) => !isNvidiaModelMarkedDead(m, nowMs));

  let lastStatus = 0;
  let lastModel = ordered[0] ?? baseOrdered[0] ?? NVIDIA_TEXT_MODEL_PRIORITY[0];
  if (ordered.length === 0) {
    throw new Error(`All NVIDIA models temporarily disabled (${lastModel}: HTTP 404)`);
  }
  const deadlineMs = Date.now() + Math.max(timeoutMs * 2, 18000);

  for (let i = 0; i < ordered.length; i++) {
    const model = ordered[i]!;
    if (i > 0 && Date.now() >= deadlineMs) break;
    lastModel = model;
    const remainingMs = Math.max(2500, Math.min(timeoutMs, deadlineMs - Date.now()));
    const send = (withDisableThink: boolean) =>
      postJsonCorsSafe(
        NVIDIA_CHAT_COMPLETIONS_URL,
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cleanKey}`,
        },
        {
          model,
          messages,
          max_tokens: maxTokens,
          temperature,
          ...(withDisableThink ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        },
        remainingMs
      );

    let res = await send(true);
    if (!res.ok && res.status === 400 && !isInvalidOrDeadModelError(res.status, res.bodyText)) {
      res = await send(false);
    }

    if (res.ok && res.bodyText) {
      try {
        const parsed = JSON.parse(res.bodyText) as {
          choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
        };
        const msg = parsed.choices?.[0]?.message;
        const content = stripThinkingAndFences(String(msg?.content ?? ""));
        if (content) {
          if (NVIDIA_TEXT_MODEL_PRIORITY.includes(model as any)) {
            cachedNvidiaTextModel = model;
          }
          return { text: content, modelUsed: model };
        }
        const reasoning = stripThinkingAndFences(String(msg?.reasoning_content ?? ""));
        if (reasoning) {
          const recoveredJson = extractBalancedJsonObject(reasoning);
          if (recoveredJson) {
            if (NVIDIA_TEXT_MODEL_PRIORITY.includes(model as any)) {
              cachedNvidiaTextModel = model;
            }
            return { text: recoveredJson, modelUsed: model };
          }
        }
        if (candidateModels === NVIDIA_AUDIO_MODEL_PRIORITY && maxTokens <= 64 && msg) {
          return { text: "NONE", modelUsed: model };
        }
      } catch {
        // try next candidate
      }
    }

    lastStatus = res.status;
    if (cachedNvidiaTextModel === model) {
      cachedNvidiaTextModel = null;
    }
    if (isInvalidOrDeadModelError(res.status, res.bodyText)) {
      markNvidiaModelDead(model);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Invalid NVIDIA API key (${res.status})`);
    }
  }

  throw new Error(`No NVIDIA model responded (${lastModel}: HTTP ${lastStatus || "ERR"})`);
}

export async function processVoiceWavWithGemini(
  wavBytes: Uint8Array,
  ctx: GeminiContextSnapshot,
  apiKey = getSavedAiApiKey(),
  wakeOnlyCheck = false
): Promise<GeminiVoiceTurnResponse> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    return {
      transcript: "[Voice audio received]",
      spokenReply: "Add your NVIDIA or Gemini API key in Voice settings so I can understand voice audio.",
      emotion: EmotionId.FOCUSED,
      action: { type: "NONE", params: {} },
      usedGemini: false,
    };
  }

  if (isNvidiaApiKey(cleanKey)) {
    if (wakeOnlyCheck) {
      // Ultra-fast plain-text wake verification (~2x faster than JSON reasoning on idle clips)
      const { text: wakeTranscript, modelUsed } = await callNvidiaChatCompletion(
        cleanKey,
        NVIDIA_AUDIO_MODEL_PRIORITY,
        [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Output ONLY exact spoken English words verbatim (preserve 'Hey Max' accurately if heard, even softly spoken). Output NONE if silent or non-speech noise.",
              },
              {
                type: "input_audio",
                input_audio: {
                  data: uint8ToBase64(wavBytes),
                  format: "wav",
                },
              },
            ],
          },
        ],
        48,
        0.0,
        7500
      );
      const cleanTx = wakeTranscript.replace(/^["'`]+|["'`]+$/g, "").trim();
      const empty = !cleanTx || /^(?:none|silence|noise|n\/a|\.+)$/i.test(cleanTx);
      return {
        transcript: empty ? "" : cleanTx,
        spokenReply: "",
        speechText: "",
        targetDevice: "NONE",
        emotion: EmotionId.LISTENING,
        action: { type: "NONE", params: {} },
        tasks: [],
        usedGemini: true,
        modelUsed,
      };
    }

    const { text: rawText, modelUsed } = await callNvidiaChatCompletion(
      cleanKey,
      NVIDIA_AUDIO_MODEL_PRIORITY,
      [
        { role: "system", content: buildSystemInstruction(ctx) },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Transcribe the spoken audio accurately (preserving 'Hey Max' verbatim if spoken) and return ONLY valid JSON separating executable tasks from concise spoken speechText.",
            },
            {
              type: "input_audio",
              input_audio: {
                data: uint8ToBase64(wavBytes),
                format: "wav",
              },
            },
          ],
        },
      ],
      700,
      0.15
    );
    const parsed = parseGeminiJsonPayload(rawText);
    return {
      ...applyDeterministicVoiceRouting(parsed.transcript || parsed.spokenReply, parsed),
      usedGemini: true,
      modelUsed,
    };
  }

  const { text: rawText, modelUsed } = await callGeminiGenerateContent(
    cleanKey,
    [
      {
        inlineData: {
          mimeType: "audio/wav",
          data: uint8ToBase64(wavBytes),
        },
      },
      {
        text: "Transcribe accurately (preserving the wake phrase 'Hey Max' verbatim if spoken) and return the JSON response separating executable tasks from concise spoken speechText.",
      },
    ],
    ctx
  );

  const parsed = parseGeminiJsonPayload(rawText);
  return {
    ...applyDeterministicVoiceRouting(parsed.transcript || parsed.spokenReply, parsed),
    usedGemini: true,
    modelUsed,
  };
}

export async function generateRawGeminiText(
  prompt: string,
  systemText: string,
  apiKey = getSavedAiApiKey(),
  expectJson = false
): Promise<string | null> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) return null;

  if (isNvidiaApiKey(cleanKey)) {
    try {
      const { text } = await callNvidiaChatCompletion(
        cleanKey,
        NVIDIA_TEXT_MODEL_PRIORITY,
        [
          { role: "system", content: systemText },
          { role: "user", content: prompt },
        ],
        1024,
        0.2
      );
      if (expectJson) {
        const cleaned = stripThinkingAndFences(text);
        const s = cleaned.indexOf("{");
        const e = cleaned.lastIndexOf("}");
        return s >= 0 && e > s ? cleaned.slice(s, e + 1) : cleaned;
      }
      return text;
    } catch {
      return null;
    }
  }

  const tried = new Set<string>();
  const initialCandidates = cachedWorkingModel
    ? [cachedWorkingModel, ...FREE_TIER_MODEL_PRIORITY]
    : [...FREE_TIER_MODEL_PRIORITY];

  const attemptModel = async (model: string): Promise<string | null | "AUTH_FAIL"> => {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 15000) : null;
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const postRaw = (withZeroThink: boolean) => {
        const generationConfig: Record<string, unknown> = {
          temperature: 0.2,
          maxOutputTokens: 1024,
          ...(expectJson ? { responseMimeType: "application/json" } : {}),
        };
        if (withZeroThink) {
          generationConfig["thinkingConfig"] = { thinkingBudget: 0 };
        }
        return fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          ...(controller ? { signal: controller.signal } : {}),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemText }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig,
          }),
        });
      };
      const useZeroThink = model.startsWith("gemini-2.5-");
      let res = await postRaw(useZeroThink);
      if (!res.ok && res.status === 400 && useZeroThink) {
        res = await postRaw(false);
      }
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const txt = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
        if (txt.trim()) {
          cachedWorkingModel = model;
          return txt.trim();
        }
        return null;
      }
      if (res.status === 401 || res.status === 403) {
        return "AUTH_FAIL";
      }
    } catch {
      // try next candidate
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    return null;
  };

  for (const model of initialCandidates) {
    if (tried.has(model)) continue;
    tried.add(model);
    const out = await attemptModel(model);
    if (out === "AUTH_FAIL") return null;
    if (out !== null) return out;
    if (cachedWorkingModel === model) cachedWorkingModel = null;
  }

  const discovered = await discoverAvailableFreeModels(apiKey);
  for (const model of discovered) {
    if (tried.has(model)) continue;
    tried.add(model);
    const out = await attemptModel(model);
    if (out === "AUTH_FAIL") return null;
    if (out !== null) return out;
  }
  return null;
}

export async function processTextWithGemini(
  userText: string,
  ctx: GeminiContextSnapshot,
  apiKey = getSavedAiApiKey()
): Promise<GeminiVoiceTurnResponse | null> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) return null;

  if (isNvidiaApiKey(cleanKey)) {
    const { text: rawText, modelUsed } = await callNvidiaChatCompletion(
      cleanKey,
      NVIDIA_TEXT_MODEL_PRIORITY,
      [
        { role: "system", content: buildSystemInstruction(ctx) },
        { role: "user", content: userText },
      ],
      700,
      0.2
    );
    return {
      ...applyDeterministicVoiceRouting(userText, parseGeminiJsonPayload(rawText, userText)),
      usedGemini: true,
      modelUsed,
    };
  }

  const { text: rawText, modelUsed } = await callGeminiGenerateContent(
    cleanKey,
    [{ text: userText }],
    ctx
  );
  return {
    ...applyDeterministicVoiceRouting(userText, parseGeminiJsonPayload(rawText, userText)),
    usedGemini: true,
    modelUsed,
  };
}

export async function runGeminiFollowUpStep(
  originalGoal: string,
  predictedOutcome: string | undefined,
  observationTrace: string[],
  ctx: GeminiContextSnapshot,
  apiKey = getSavedAiApiKey()
): Promise<GeminiVoiceTurnResponse | null> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) return null;
  const stepPrompt = [
    `Original user goal: "${originalGoal}"`,
    ...(predictedOutcome ? [`Declared predicted outcome: "${predictedOutcome}"`] : []),
    `Execution & Live Screen Observation trace so far:`,
    ...observationTrace,
    `Examine the live UI elements carefully. Do NOT repeat PLAY_MEDIA, SEARCH_WEB, or OPEN_APP if that app or results page is already open on screen! Pick the exact next JSON action (e.g., CLICK_ELEMENT with nodeId or exact non-ad title textMatch, SET_TEXT, or SCROLL; set "continueLoop":true until playback/completion is visibly verified on screen!) OR set action.type="NONE" and "continueLoop":false ONLY when goal completion is visibly confirmed or blocked.`,
  ].join("\n");

  if (isNvidiaApiKey(cleanKey)) {
    const { text: rawText, modelUsed } = await callNvidiaChatCompletion(
      cleanKey,
      NVIDIA_TEXT_MODEL_PRIORITY,
      [
        { role: "system", content: buildSystemInstruction(ctx) },
        { role: "user", content: stepPrompt },
      ],
      700,
      0.2
    );
    return {
      ...parseGeminiJsonPayload(rawText, originalGoal),
      usedGemini: true,
      modelUsed,
    };
  }

  const { text: rawText, modelUsed } = await callGeminiGenerateContent(
    cleanKey,
    [{ text: stepPrompt }],
    ctx
  );
  return {
    ...parseGeminiJsonPayload(rawText, originalGoal),
    usedGemini: true,
    modelUsed,
  };
}

export interface PcLanSttResult {
  readonly ok: boolean;
  readonly transcript: string;
  readonly wakeMatched: boolean;
  readonly wakeOnly: boolean;
  readonly isStop: boolean;
  readonly commandText: string;
  readonly latencyMs?: number;
}

/**
 * Offloads WAV audio directly to desktop pc_bridge.py faster-whisper (:8447/stt) over LAN Wi-Fi
 * for sub-350ms wake and command transcription before falling back to cloud WAV models.
 */
export async function transcribeWithPcLanStt(
  host: string,
  wavBytes: Uint8Array,
  conversationActive = false,
  timeoutMs = 800,
  port = 8447
): Promise<PcLanSttResult | null> {
  const cleanHost = host.trim();
  if (!cleanHost || wavBytes.byteLength === 0) return null;
  const endpointKey = `${cleanHost}:${port}`;
  const cooldownUntil = pcLanSttCooldownUntil.get(endpointKey) ?? 0;
  if (Date.now() < cooldownUntil) {
    return null;
  }

  const effectiveTimeoutMs = Math.max(200, Math.min(timeoutMs, 800));
  const url = `http://${cleanHost}:${port}/stt?convActive=${conversationActive ? 1 : 0}`;
  const res = await postJsonCorsSafe(
    url,
    {},
    {
      wavBase64: uint8ToBase64(wavBytes),
      conversationActive,
    },
    effectiveTimeoutMs
  );
  if (!res.ok || !res.bodyText) {
    if (res.status === 0) {
      pcLanSttCooldownUntil.set(endpointKey, Date.now() + 30_000);
    }
    return null;
  }
  pcLanSttCooldownUntil.delete(endpointKey);
  try {
    const parsed = JSON.parse(res.bodyText) as Record<string, unknown>;
    if (!parsed["ok"]) return null;
    const transcript = String(parsed["transcript"] || "").trim();
    const wakeMatched = Boolean(parsed["wakeMatched"]);
    const wakeOnly = Boolean(parsed["wakeOnly"]);
    const isStop = Boolean(parsed["isStop"]);
    const commandText = String(parsed["commandText"] || "").trim();
    const latencyMs = typeof parsed["latencyMs"] === "number" ? parsed["latencyMs"] : undefined;
    return {
      ok: true,
      transcript,
      wakeMatched,
      wakeOnly,
      isStop,
      commandText,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    };
  } catch {
    return null;
  }
}

// Strictly locked to "Hey Max" and common phonetic ASR transcriptions of "Hey Max"
const MOBILE_WAKE_VARIANTS = [
  "hey max",
  "hey maks",
  "hey macs",
  "hey macks",
  "hey mack",
  "hey mac",
  "hey marx",
  "hey mags",
  "hey mag",
  "hey mex",
  "hey match",
  "hey mats",
  "hey masks",
  "hey marks",
  "hey maps",
  "hey mass",
  "hey math",
  "hay max",
  "hei max",
  "he max",
  "ey max",
  "hi max",
  "a max",
];

const MOBILE_STOP_COMMANDS = new Set([
  "stop",
  "stop speaking",
  "stop talking",
  "shut up",
  "quiet",
  "be quiet",
  "cancel",
  "never mind",
  "nevermind",
  "pause",
]);

/**
 * Strip Markdown, code fences, URLs, and symbols before TTS playback.
 */
export function sanitizeForSpeech(text: string): string {
  if (!text) return "";
  let s = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*{1,3}|_{1,3}|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > 480) {
    s = s.slice(0, 477).trimEnd() + ".";
  }
  return s;
}

/**
 * Strict wake-word ("Hey Max") + stop-interrupt matcher for mobile UDP/Gemini voice turns.
 */
export function normalizeWakeTranscript(transcript: string): string {
  return (transcript || "")
    .toLowerCase()
    .replace(
      /\b(?:hey|hay|he|ei|ey|hei|hi)\s*,?\s*(?:max|maks|macs|macks|mac|mack|marx|mags|mag|mex|match|mats|masks|marks|maps|mass|math)\b|\ba\s+max\b/g,
      "hey max"
    )
    .replace(/[^\w\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchMobileWakeAndExtract(
  transcript: string,
  conversationActive = false
): { matched: boolean; isStop: boolean; wakeOnly: boolean; commandText: string } {
  const norm = normalizeWakeTranscript(transcript);
  if (!norm || norm.length <= 1) {
    return { matched: false, isStop: false, wakeOnly: false, commandText: "" };
  }
  if (MOBILE_STOP_COMMANDS.has(norm)) {
    return { matched: true, isStop: true, wakeOnly: false, commandText: norm };
  }
  const sorted = [...MOBILE_WAKE_VARIANTS].sort((a, b) => b.length - a.length);
  for (const wake of sorted) {
    if (norm === wake) {
      return { matched: true, isStop: false, wakeOnly: true, commandText: "" };
    }
    if (norm.startsWith(wake + " ")) {
      const rest = norm.slice(wake.length + 1).trim();
      if (MOBILE_STOP_COMMANDS.has(rest)) {
        return { matched: true, isStop: true, wakeOnly: false, commandText: rest };
      }
      return { matched: true, isStop: false, wakeOnly: rest.length === 0, commandText: rest };
    }
    const escaped = wake.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`\\b${escaped}\\b`).exec(norm);
    if (m) {
      const before = norm.slice(0, m.index).trim();
      const after = norm.slice(m.index + m[0].length).trim();
      const candidate = (after || `${before} ${after}`).replace(/\s+/g, " ").trim();
      if (MOBILE_STOP_COMMANDS.has(candidate)) {
        return { matched: true, isStop: true, wakeOnly: false, commandText: candidate };
      }
      return { matched: true, isStop: false, wakeOnly: candidate.length === 0, commandText: candidate };
    }
  }
  if (conversationActive) {
    return { matched: true, isStop: false, wakeOnly: false, commandText: norm };
  }
  return { matched: false, isStop: false, wakeOnly: false, commandText: "" };
}

/**
 * Generates clean 16kHz 16-bit mono speech PCM bytes via native Android TextToSpeech WAV
 * synthesis when running in Capacitor. Returns empty bytes in real non-TTS runtimes so
 * ESP32 never plays synthetic sine-wave beep audio; Vitest unit tests retain the mock envelope.
 */
export async function synthesizeReplyToPcm16(text: string): Promise<Uint8Array> {
  const cleanText = sanitizeForSpeech(text) || "Ready.";

  if (typeof window !== "undefined") {
    const cap = (window as unknown as {
      Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, any> };
    }).Capacitor;
    const plugin = cap?.isPluginAvailable?.("PetBotMobileHarness")
      ? cap.Plugins?.PetBotMobileHarness
      : null;

    if (plugin && typeof plugin.synthesizeSpeechToWav === "function") {
      try {
        const res = await plugin.synthesizeSpeechToWav({ text: cleanText });
        if (res?.success && typeof res.base64Pcm === "string" && res.base64Pcm.length > 0) {
          return base64ToUint8(res.base64Pcm);
        }
      } catch (err) {
        console.warn("Native TTS WAV synthesis failed; skipping ESP32 audio stream:", err);
      }
    }
  }

  // Only emit synthetic cadence audio under Vitest unit tests so real devices never beam beeps to ESP32
  if (!isVitestUnitEnv()) {
    return new Uint8Array(0);
  }

  const words = Math.max(1, Math.min(8, cleanText.split(/\s+/).length));
  const durationSec = Math.max(0.32, Math.min(1.8, words * 0.16));
  const sampleCount = Math.floor(durationSec * 16000);
  const pcm = new Int16Array(sampleCount);
  const syllableSamples = Math.max(1200, Math.floor(sampleCount / words));

  for (let i = 0; i < sampleCount; i++) {
    const t = i / 16000;
    const sylIdx = Math.floor(i / syllableSamples);
    const localPos = (i % syllableSamples) / syllableSamples;
    const env = Math.sin(localPos * Math.PI);
    const baseFreq = 210 + ((sylIdx * 47) % 95);
    const sample =
      (Math.sin(2 * Math.PI * baseFreq * t) * 0.55 +
        Math.sin(2 * Math.PI * (baseFreq * 2.02) * t) * 0.3 +
        Math.sin(2 * Math.PI * (baseFreq * 3.1) * t) * 0.15) *
      env *
      22000;
    pcm[i] = Math.max(-32767, Math.min(32767, Math.round(sample)));
  }

  return new Uint8Array(pcm.buffer);
}

export interface ArtemisPlannerCallOptions {
  apiKey?: string;
  systemPrompt: string;
  userPrompt: string;
  ctx: GeminiContextSnapshot;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Structured chain-of-thought planner completion helper for Artemis.
 * Keeps reasoning strictly inside JSON `thought` fields and never emits spoken output.
 */
export async function callArtemisPlannerJson(
  options: ArtemisPlannerCallOptions
): Promise<{ text: string; modelUsed: string }> {
  const res = await callArtemisMultimodalJson({
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    systemPrompt: options.systemPrompt,
    userPrompt: options.userPrompt,
    ctx: options.ctx,
    maxTokens: options.maxTokens ?? 750,
    temperature: options.temperature ?? 0.1,
  });
  return { text: res.text, modelUsed: res.modelUsed };
}

export interface ArtemisVerifierCallOptions {
  apiKey?: string;
  systemPrompt: string;
  userPrompt: string;
  screenshotBase64?: string;
  screenshotMime?: string;
  ctx: GeminiContextSnapshot;
  maxTokens?: number;
  temperature?: number;
}

/**
 * Independent skeptical verifier completion helper for Artemis.
 * Evaluates a fresh screenshot + UI elements separately from the actor model.
 */
export async function callArtemisVerifierJson(
  options: ArtemisVerifierCallOptions
): Promise<{ text: string; modelUsed: string; usedScreenshot: boolean }> {
  return callArtemisMultimodalJson({
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    systemPrompt: options.systemPrompt,
    userPrompt: options.userPrompt,
    ...(options.screenshotBase64 ? { screenshotBase64: options.screenshotBase64 } : {}),
    ...(options.screenshotMime ? { screenshotMime: options.screenshotMime } : {}),
    ctx: options.ctx,
    maxTokens: options.maxTokens ?? 500,
    temperature: options.temperature ?? 0.05,
  });
}
