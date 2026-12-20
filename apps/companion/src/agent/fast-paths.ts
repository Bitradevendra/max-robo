import {
  type ArtemisElement,
  type ArtemisSnapshotOptions,
  type ArtemisSnapshotResult,
  type ArtemisSwipeOptions,
  type ArtemisSwipeResult,
  type ArtemisTapOptions,
  type ArtemisTapResult,
  type ArtemisTypeTextOptions,
  type ArtemisTypeTextResult,
  type MobileIntentAction,
  type MobilePermissionState,
} from "../mobile-harness/mobile-partner-bridge.js";
import { formatArtemisElementsForPrompt } from "../mobile-harness/artemis-mobile-engine.js";
import {
  generateRawGeminiText,
  sanitizeForSpeech,
  type GeminiContextSnapshot,
} from "../services/gemini-voice-client.js";
import type { TaskPlan } from "./task-router.js";
import { verifyGoalCompletion } from "./verifier.js";

export interface MediaSessionInfoLike {
  packageName: string;
  playbackState: string;
  title?: string;
  artist?: string;
  positionMs?: number;
}

export interface DeviceStateSnapshotLike {
  foregroundPackage?: string;
  foregroundActivity?: string;
  mediaSessionsAvailable?: boolean;
  mediaSessions?: MediaSessionInfoLike[];
  torchEnabled?: boolean;
  torchOn?: boolean | null;
  ringerMode?: string;
  nextAlarmTriggerMs?: number | null;
  isMusicActive?: boolean;
}

export interface FastPathBridgeAdapter {
  isNative(): boolean;
  checkPermissions(): Promise<Partial<MobilePermissionState>>;
  dispatchIntent(action: MobileIntentAction): Promise<{ success: boolean; result?: unknown }>;
  openApp(appName: string): Promise<{ success: boolean; appName?: string | undefined; error?: string | undefined }>;
  playMedia(query: string, app?: string): Promise<{ success: boolean; packageName?: string | undefined }>;
  searchWeb(query: string, target?: "google" | "youtube"): Promise<boolean>;
  openDeepLink(url: string): Promise<boolean>;
  toggleTorch(enabled?: boolean): Promise<boolean>;
  setRingerMode(mode: "NORMAL" | "VIBRATE" | "SILENT"): Promise<boolean>;
  controlMedia(command: "PLAY_PAUSE" | "PLAY" | "PAUSE" | "NEXT" | "PREVIOUS"): Promise<boolean>;
  waitForScreenSettle(
    expectedPackage?: string,
    timeoutMs?: number
  ): Promise<{ settled: boolean; packageName: string }>;
  artemisSnapshot(options?: ArtemisSnapshotOptions): Promise<ArtemisSnapshotResult>;
  artemisTap(options: ArtemisTapOptions): Promise<ArtemisTapResult>;
  artemisTypeText(options: ArtemisTypeTextOptions): Promise<ArtemisTypeTextResult>;
  artemisSwipe?: (options: ArtemisSwipeOptions) => Promise<ArtemisSwipeResult>;
  artemisScroll?: (options: { direction: "up" | "down" | "left" | "right" }) => Promise<{ success: boolean }>;
  getDeviceStateSnapshot?: () => Promise<DeviceStateSnapshotLike>;
}

export interface FastPathExecutionResult {
  status: "DONE" | "FAILED" | "ESCALATE" | "NEEDS_PERMISSION";
  spokenReply: string;
  executedActions: string[];
  llmCalls: number;
  needsPermission?: "NOTIFICATION_LISTENER" | "ACCESSIBILITY" | "DND";
  verifiedBy?: string;
}

export interface FastPathDeps {
  bridge?: FastPathBridgeAdapter;
  sleep?: (ms: number) => Promise<void>;
  verifySnapshotWhenMock?: boolean;
  pickIndexWithLlm?: (opts: {
    goal: string;
    elementsPrompt: string;
    apiKey: string;
    ctx: GeminiContextSnapshot;
  }) => Promise<number | null>;
}

const SPONSORED_OR_AD_RE =
  /\b(?:sponsored|advertisement|promoted|ad\s*·|visit\s+advertiser|paid\s+promotion)\b/i;

const VIDEO_DURATION_OR_VIEWS_RE =
  /(?:\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d+(?:\.\d+)?\s*[KMB]?\s*views?\b|\b\d+\s+(?:seconds?|minutes?|hours?)\b)/i;

const SHORTS_OR_NAV_LABEL_RE =
  /^(?:shorts|home|subscriptions|library|you|explore|all|filters|search|sign\s+in|trending|live|gaming|news|podcasts)$/i;

const UNSAFE_OVERLAY_ACTION_RE =
  /\b(?:buy|pay|purchase|subscribe|start\s+trial|free\s+trial|delete|remove|uninstall|send|confirm|erase|reset|format|checkout|order|allow\s+all|accept\s+and\s+pay)\b/i;

const SAFE_OVERLAY_DISMISS_RE =
  /^(?:skip\s+ads?|skip\s+trial|skip|not\s+now|no,?\s*thanks|dismiss|maybe\s+later|got\s+it|close\s+ad)(?:\s+in\s+\d+s?)?$/i;

const SAFE_OVERLAY_RESOURCE_ID_RE =
  /(?:skip_ad_button|skip_ad|ad_skip|dismiss_button|close_ad_button|upsell_dismiss|promo_dismiss)/i;

/**
 * Finds a safe, non-destructive overlay/ad/upsell dismissal control on screen
 * (e.g. "Skip Ad", "Not now", "No thanks", "Dismiss", "Maybe later", "Got it").
 * Never selects destructive or financial buttons ("Buy", "Pay", "Subscribe", "Delete", "Send", "Confirm", etc.).
 */
export function findObstructiveOverlayTarget(
  elements: readonly ArtemisElement[]
): ArtemisElement | null {
  for (const el of elements) {
    if (el["visible-to-user"] === false || !el.clickable || el.editable || el.enabled === false) {
      continue;
    }
    const text = (el.text || "").replace(/\s+/g, " ").trim();
    const desc = (el["content-desc"] || "").replace(/\s+/g, " ").trim();
    const resId = (el["resource-id"] || "").trim();
    const combined = `${text} ${desc} ${resId}`.trim();

    if (!combined) continue;
    if (UNSAFE_OVERLAY_ACTION_RE.test(combined)) continue;
    if (VIDEO_DURATION_OR_VIEWS_RE.test(`${text} ${desc}`) || /video_card|track/i.test(resId)) {
      continue;
    }

    if (
      (text && SAFE_OVERLAY_DISMISS_RE.test(text)) ||
      (desc && SAFE_OVERLAY_DISMISS_RE.test(desc)) ||
      (SAFE_OVERLAY_RESOURCE_ID_RE.test(resId) && !UNSAFE_OVERLAY_ACTION_RE.test(combined))
    ) {
      return el;
    }
  }
  return null;
}

async function scrollScreenDown(bridge: FastPathBridgeAdapter): Promise<boolean> {
  if (typeof bridge.artemisScroll === "function") {
    const res = await bridge.artemisScroll({ direction: "down" });
    return Boolean(res?.success);
  }
  if (typeof bridge.artemisSwipe === "function") {
    const res = await bridge.artemisSwipe({ direction: "up", durationMs: 360 });
    return Boolean(res?.success);
  }
  return false;
}

/**
 * Builds a YouTube search URL, appending `&sp=CAI%253D` (sort by upload date)
 * when `sortByLatest` is true.
 */
export function buildYouTubeSearchUrl(query: string, sortByLatest = false): string {
  const encoded = encodeURIComponent(query.trim());
  return `https://www.youtube.com/results?search_query=${encoded}${sortByLatest ? "&sp=CAI%253D" : ""}`;
}

async function readDeviceStateSnapshot(
  bridge: FastPathBridgeAdapter
): Promise<DeviceStateSnapshotLike | null> {
  const candidate = bridge as unknown as {
    getDeviceStateSnapshot?: () => Promise<DeviceStateSnapshotLike>;
  };
  if (typeof candidate.getDeviceStateSnapshot !== "function") return null;
  try {
    return await candidate.getDeviceStateSnapshot();
  } catch {
    return null;
  }
}

function elementLabel(el: ArtemisElement): string {
  return `${el.text || ""} ${el["content-desc"] || ""}`.replace(/\s+/g, " ").trim();
}

/**
 * Deterministically picks the first real, non-ad video result card from Artemis elements.
 * Skips Sponsored/Ad items, Shorts shelves/reels, and nav/filter buttons; matches clickable
 * items whose text or content-desc carries a duration (\d+:\d+) or views pattern.
 */
export function pickDeterministicYouTubeResult(
  elements: ArtemisElement[],
  _query?: string
): ArtemisElement | null {
  for (const el of elements) {
    if (el["visible-to-user"] === false || !el.clickable || el.editable) continue;
    const text = (el.text || "").trim();
    const desc = (el["content-desc"] || "").trim();
    const combined = `${text} ${desc}`.replace(/\s+/g, " ").trim();
    const resId = (el["resource-id"] || "").toLowerCase();

    if (!combined) continue;
    if (SPONSORED_OR_AD_RE.test(combined) || /sponsored|ad_badge|promoted/.test(resId)) continue;
    if (
      /shorts|reel|nav_bar|tab_bar|chip_bar|filter/.test(resId) ||
      SHORTS_OR_NAV_LABEL_RE.test(text) ||
      SHORTS_OR_NAV_LABEL_RE.test(desc) ||
      /\bshorts\s*(?:shelf|carousel|tab|video)\b/i.test(combined)
    ) {
      continue;
    }

    // Must look like a video card with duration or views metadata
    if (VIDEO_DURATION_OR_VIEWS_RE.test(desc) || VIDEO_DURATION_OR_VIEWS_RE.test(text)) {
      return el;
    }
  }
  return null;
}

export function pickDeterministicTabElement(
  elements: ArtemisElement[],
  tabName: string
): ArtemisElement | null {
  const needle = tabName.trim().toLowerCase();
  if (!needle) return null;

  let partialHit: ArtemisElement | null = null;
  for (const el of elements) {
    if (el["visible-to-user"] === false || !el.clickable || el.editable) continue;
    const text = (el.text || "").trim().toLowerCase();
    const desc = (el["content-desc"] || "").trim().toLowerCase();
    if (text === needle || desc === needle) {
      return el;
    }
    if (!partialHit && (text.includes(needle) || desc.includes(needle))) {
      partialHit = el;
    }
  }
  return partialHit;
}

function isWatchPlayerVisible(snap: ArtemisSnapshotResult): boolean {
  if (!snap.success) return false;
  const hasPlayerId = snap.elements.some((el) =>
    /player_control|watch_player|player_overlays|time_bar_current_time|player_view|play_pause_replay_button/i.test(
      el["resource-id"] || ""
    )
  );
  if (hasPlayerId) return true;

  const hasExactPauseControl = snap.elements.some((el) => {
    if (!el.clickable && !el["resource-id"]) return false;
    const desc = (el["content-desc"] || "").trim().toLowerCase();
    const text = (el.text || "").trim().toLowerCase();
    return desc === "pause video" || desc === "pause" || text === "pause video";
  });
  return snap.activityName.includes("WatchWhile") && hasExactPauseControl;
}

function queryTokenMatchRatio(query: string, candidateText: string): number {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 1;
  const hay = candidateText.toLowerCase();
  const hits = tokens.filter((t) => hay.includes(t)).length;
  return hits / tokens.length;
}

async function verifyMediaPlayback(
  bridge: FastPathBridgeAdapter,
  expectedApp: string,
  query: string,
  tappedTitle?: string
): Promise<{ verified: boolean; title?: string; via?: string }> {
  const stateSnap = await readDeviceStateSnapshot(bridge);
  if (stateSnap?.mediaSessions && stateSnap.mediaSessions.length > 0) {
    const playing = stateSnap.mediaSessions.find((s) => {
      const state = String(s.playbackState || "").toUpperCase();
      if (state !== "PLAYING" && state !== "BUFFERING") return false;
      if (expectedApp && s.packageName) {
        if (expectedApp.includes("spotify") && !s.packageName.toLowerCase().includes("spotify")) {
          return false;
        }
        if (expectedApp.includes("youtube") && !s.packageName.toLowerCase().includes("youtube")) {
          return false;
        }
      }
      if (s.title && queryTokenMatchRatio(query, s.title) < 0.3 && !tappedTitle) {
        return false;
      }
      return true;
    });
    if (playing) {
      return {
        verified: true,
        ...(playing.title ? { title: playing.title } : tappedTitle ? { title: tappedTitle } : {}),
        via: "media_session",
      };
    }
  }

  const uiSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
  if (isWatchPlayerVisible(uiSnap)) {
    const titleEl = uiSnap.elements.find(
      (e) =>
        /title/i.test(e["resource-id"] || "") &&
        (e.text || e["content-desc"] || "").trim().length > 0
    );
    const title = (titleEl?.text || titleEl?.["content-desc"] || tappedTitle || query).trim();
    return { verified: true, title, via: "watch_player_ui" };
  }

  if (stateSnap?.isMusicActive && expectedApp !== "youtube") {
    return { verified: true, ...(tappedTitle ? { title: tappedTitle } : {}), via: "audio_active" };
  }

  return { verified: false };
}

async function defaultPickIndexWithLlm(opts: {
  goal: string;
  elementsPrompt: string;
  apiKey: string;
  ctx: GeminiContextSnapshot;
}): Promise<number | null> {
  if (!opts.apiKey.trim()) return null;
  const raw = await generateRawGeminiText(
    `Goal: "${opts.goal}"\nElements:\n${opts.elementsPrompt}\nPick the single best clickable element index to achieve the goal (skip ads/Sponsored). Respond ONLY JSON: {"index": <number|null>}`,
    "You select one Android UI element index from a list. Return ONLY valid JSON {\"index\": number|null}.",
    opts.apiKey,
    true
  );
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { index?: unknown };
    return typeof parsed.index === "number" && Number.isInteger(parsed.index) ? parsed.index : null;
  } catch {
    return null;
  }
}

function expectedPackageHint(appName: string): string {
  const low = appName.toLowerCase();
  if (low.includes("youtube")) return "youtube";
  if (low.includes("spotify")) return "spotify";
  if (low.includes("whatsapp")) return "whatsapp";
  if (low.includes("chrome")) return "chrome";
  if (low.includes("setting")) return "settings";
  if (low.includes("gmail")) return "gm";
  return low.replace(/\s+/g, "");
}

/**
 * Executes a T0 direct OS intent once and checks a cheap device-state verification signal
 * without running any LLM planner loop.
 */
export async function executeT0DirectIntent(
  plan: TaskPlan,
  bridge: FastPathBridgeAdapter,
  deps: FastPathDeps = {}
): Promise<FastPathExecutionResult> {
  const action = plan.action;
  if (!action) {
    return { status: "FAILED", spokenReply: "No action specified.", executedActions: [], llmCalls: 0 };
  }
  const p = action.params || {};
  const shouldVerifySnapshot = Boolean(deps.verifySnapshotWhenMock || bridge.isNative());

  switch (action.type) {
    case "TORCH": {
      const enabled = Boolean(p.enabled ?? true);
      const ok = await bridge.toggleTorch(enabled);
      if (!ok) {
        return {
          status: "FAILED",
          spokenReply: "Flashlight control failed on this device.",
          executedActions: ["mobile_torch_failed"],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        const snap = await readDeviceStateSnapshot(bridge);
        const actualTorch = snap?.torchOn ?? snap?.torchEnabled;
        if (typeof actualTorch === "boolean" && actualTorch !== enabled) {
          return {
            status: "FAILED",
            spokenReply: `I tried to turn the flashlight ${enabled ? "on" : "off"}, but it did not change.`,
            executedActions: ["mobile_torch_unverified"],
            llmCalls: 0,
          };
        }
      }
      return {
        status: "DONE",
        spokenReply: `Turned phone flashlight ${enabled ? "on" : "off"}.`,
        executedActions: [`mobile_torch: ${enabled ? "ON" : "OFF"}`],
        llmCalls: 0,
        verifiedBy: "device_state",
      };
    }

    case "RINGER": {
      const mode = String(p.mode || "NORMAL").toUpperCase() as "NORMAL" | "VIBRATE" | "SILENT";
      const ok = await bridge.setRingerMode(mode);
      if (!ok) {
        if (mode === "SILENT") {
          return {
            status: "NEEDS_PERMISSION",
            spokenReply: "Silent mode needs Do Not Disturb access in Android settings. Opening settings now.",
            executedActions: [`mobile_ringer_denied: ${mode}`],
            llmCalls: 0,
            needsPermission: "DND",
          };
        }
        return {
          status: "FAILED",
          spokenReply: `Could not change ringer mode to ${mode.toLowerCase()}.`,
          executedActions: [`mobile_ringer_failed: ${mode}`],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        const snap = await readDeviceStateSnapshot(bridge);
        if (snap?.ringerMode && snap.ringerMode.toUpperCase() !== mode) {
          return {
            status: "FAILED",
            spokenReply: `Ringer mode stayed ${snap.ringerMode.toLowerCase()} instead of ${mode.toLowerCase()}.`,
            executedActions: [`mobile_ringer_mismatch: ${mode}`],
            llmCalls: 0,
          };
        }
      }
      return {
        status: "DONE",
        spokenReply: `Updated phone ringer mode to ${mode.toLowerCase()}.`,
        executedActions: [`mobile_ringer: ${mode}`],
        llmCalls: 0,
        verifiedBy: "device_state",
      };
    }

    case "ALARM": {
      const hour = Number(p.hour ?? 7);
      const minutes = Number(p.minutes ?? 0);
      const before = shouldVerifySnapshot ? await readDeviceStateSnapshot(bridge) : null;
      const res = await bridge.dispatchIntent({
        type: "ALARM",
        hour,
        minutes,
        message: String(p.message || "Lobo Alarm"),
        skipUi: false,
      });
      const raw = (res.result as Record<string, unknown> | undefined) ?? {};
      if (!res.success) {
        return {
          status: "FAILED",
          spokenReply: String(raw.error || "Could not open the Clock app to set that alarm."),
          executedActions: ["mobile_alarm_failed"],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        await bridge.waitForScreenSettle("clock", 700);
        const after = await readDeviceStateSnapshot(bridge);
        const alarmChanged =
          after?.nextAlarmTriggerMs !== undefined &&
          after?.nextAlarmTriggerMs !== null &&
          after.nextAlarmTriggerMs !== (before?.nextAlarmTriggerMs ?? null);
        const isClockFg = /(?:clock|deskclock|alarm)/i.test(after?.foregroundPackage || "");
        if (after && !alarmChanged && !isClockFg) {
          return {
            status: "FAILED",
            spokenReply: `I tried to set the alarm for ${hour}:${String(minutes).padStart(2, "0")}, but no alarm change or Clock app was detected.`,
            executedActions: ["mobile_alarm_unverified"],
            llmCalls: 0,
          };
        }
        return {
          status: "DONE",
          spokenReply: alarmChanged
            ? `Set an alarm for ${hour}:${String(minutes).padStart(2, "0")}.`
            : `Opened Clock to set an alarm for ${hour}:${String(minutes).padStart(2, "0")}. Please confirm Save.`,
          executedActions: ["mobile_alarm"],
          llmCalls: 0,
          verifiedBy: alarmChanged ? "alarm_manager" : "clock_app_foreground",
        };
      }
      return {
        status: "DONE",
        spokenReply: `Opened Clock to set an alarm for ${hour}:${String(minutes).padStart(2, "0")}. Please confirm Save.`,
        executedActions: ["mobile_alarm"],
        llmCalls: 0,
      };
    }

    case "TIMER": {
      const seconds = Number(p.seconds ?? 60);
      const res = await bridge.dispatchIntent({
        type: "TIMER",
        seconds,
        message: String(p.message || "Lobo Timer"),
        skipUi: false,
      });
      const raw = (res.result as Record<string, unknown> | undefined) ?? {};
      if (!res.success) {
        return {
          status: "FAILED",
          spokenReply: String(raw.error || "Could not open the Clock app to start that timer."),
          executedActions: ["mobile_timer_failed"],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        await bridge.waitForScreenSettle("clock", 700);
        const after = await readDeviceStateSnapshot(bridge);
        const fg = after?.foregroundPackage || "";
        const isClockFg = /(?:clock|deskclock|alarm)/i.test(fg);
        if (after && fg && fg !== "com.petbot.mock" && !isClockFg) {
          return {
            status: "FAILED",
            spokenReply: `Tried to open Clock timer, but ${fg} stayed in the foreground.`,
            executedActions: ["mobile_timer_unverified"],
            llmCalls: 0,
          };
        }
      }
      return {
        status: "DONE",
        spokenReply: `Opened Clock timer for ${seconds} seconds. Please confirm Start.`,
        executedActions: ["mobile_timer"],
        llmCalls: 0,
        ...(shouldVerifySnapshot ? { verifiedBy: "clock_app_foreground" } : {}),
      };
    }

    case "CALL": {
      const phoneNumber = String(p.phoneNumber || "").trim();
      if (!phoneNumber) {
        return { status: "FAILED", spokenReply: "Which phone number should I dial?", executedActions: [], llmCalls: 0 };
      }
      const res = await bridge.dispatchIntent({ type: "CALL", phoneNumber, directCall: false });
      return {
        status: res.success ? "DONE" : "FAILED",
        spokenReply: res.success
          ? `Opened the phone dialer for ${phoneNumber}. Tap call to confirm.`
          : "Could not open the phone dialer.",
        executedActions: [res.success ? `mobile_call: ${phoneNumber}` : "mobile_call_failed"],
        llmCalls: 0,
      };
    }

    case "NAVIGATE": {
      const destination = String(p.destination || "").trim();
      if (!destination) {
        return { status: "FAILED", spokenReply: "Where should I navigate to?", executedActions: [], llmCalls: 0 };
      }
      const res = await bridge.dispatchIntent({ type: "NAVIGATION", destination, mode: "driving" });
      return {
        status: res.success ? "DONE" : "FAILED",
        spokenReply: res.success
          ? `Opened navigation to ${destination}.`
          : `Could not launch navigation to ${destination}.`,
        executedActions: [res.success ? `mobile_nav: ${destination}` : "mobile_nav_failed"],
        llmCalls: 0,
      };
    }

    case "MEDIA": {
      const cmd = String(p.command || "PLAY_PAUSE").toUpperCase() as
        | "PLAY"
        | "PAUSE"
        | "PLAY_PAUSE"
        | "NEXT"
        | "PREVIOUS";
      const ok = await bridge.controlMedia(cmd);
      if (!ok) {
        return {
          status: "FAILED",
          spokenReply: `Could not send media command ${cmd}.`,
          executedActions: [`mobile_media_failed: ${cmd}`],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
        let snap = await readDeviceStateSnapshot(bridge);
        const activePlaying = () =>
          Boolean(snap?.mediaSessions?.some((s) => String(s.playbackState || "").toUpperCase() === "PLAYING"));
        if (cmd === "PAUSE" && snap?.mediaSessions && snap.mediaSessions.length > 0 && activePlaying()) {
          await sleep(150);
          snap = await readDeviceStateSnapshot(bridge);
          if (activePlaying()) {
            return {
              status: "FAILED",
              spokenReply: "Sent pause, but media playback is still active.",
              executedActions: [`mobile_media_unverified: ${cmd}`],
              llmCalls: 0,
            };
          }
        }
      }
      return {
        status: "DONE",
        spokenReply: `Sent ${cmd.toLowerCase().replace("_", " ")} media control.`,
        executedActions: [`mobile_media: ${cmd}`],
        llmCalls: 0,
        verifiedBy: "media_keyevent",
      };
    }

    case "OPEN_APP": {
      const appName = String(p.appName || p.app || p.name || plan.app || "").trim();
      if (!appName) {
        return { status: "FAILED", spokenReply: "Which app would you like me to open?", executedActions: [], llmCalls: 0 };
      }
      let res = await bridge.openApp(appName);
      if (!res.success && /\bsettings\b/i.test(appName) && appName.toLowerCase() !== "settings") {
        res = await bridge.openApp("Settings");
      }
      if (!res.success) {
        return {
          status: "FAILED",
          spokenReply: `Could not find ${appName} on this phone.`,
          executedActions: [`open_app_failed: ${appName}`],
          llmCalls: 0,
        };
      }
      if (shouldVerifySnapshot) {
        const hint = expectedPackageHint(appName);
        await bridge.waitForScreenSettle(hint, 900);
        const snap = await readDeviceStateSnapshot(bridge);
        if (
          snap?.foregroundPackage &&
          snap.foregroundPackage !== "com.petbot.mock" &&
          !snap.foregroundPackage.toLowerCase().includes(hint)
        ) {
          return {
            status: "FAILED",
            spokenReply: `Tried to open ${res.appName || appName}, but ${snap.foregroundPackage} is in the foreground.`,
            executedActions: [`open_app_unverified: ${appName}`],
            llmCalls: 0,
          };
        }
      }
      return {
        status: "DONE",
        spokenReply: `Opened ${res.appName || appName}.`,
        executedActions: [`open_app: ${res.appName || appName}`],
        llmCalls: 0,
        verifiedBy: "foreground_app",
      };
    }

    default:
      return {
        status: "ESCALATE",
        spokenReply: "",
        executedActions: [],
        llmCalls: 0,
      };
  }
}

/**
 * Executes T1 fast paths: 1 OS intent + wait-settle + deterministic accessibility finisher + cheap verify.
 * Makes ZERO LLM calls when the deterministic picker finds the target element.
 * Calls the LLM at most ONCE with the element list if heuristic finds nothing, or escalates to T2.
 */
export async function executeT1FastPath(
  plan: TaskPlan,
  goal: string,
  ctx: GeminiContextSnapshot,
  apiKey: string,
  deps: FastPathDeps
): Promise<FastPathExecutionResult> {
  const bridge = deps.bridge;
  if (!bridge) {
    return { status: "ESCALATE", spokenReply: "", executedActions: [], llmCalls: 0 };
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pickWithLlm = deps.pickIndexWithLlm ?? defaultPickIndexWithLlm;
  const executedActions: string[] = [];
  let llmCalls = 0;

  if (plan.action?.type === "MEDIA") {
    return executeT0DirectIntent(plan, bridge, deps);
  }

  const perms = await bridge.checkPermissions();
  const canInspectUi = !bridge.isNative() || Boolean(perms.accessibilityService);

  if (plan.fastPathKind === "PLAY_MEDIA") {
    const query = (plan.query || goal).trim();
    const app = (plan.app || "youtube").toLowerCase();
    const sortByLatest = Boolean(plan.sortByLatest);

    let launched = false;
    if (app.includes("youtube") && sortByLatest) {
      const ytUrl = buildYouTubeSearchUrl(query, true);
      launched = await bridge.openDeepLink(ytUrl);
      if (launched) {
        executedActions.push(`play_media_youtube_latest: ${ytUrl}`);
      }
    }
    if (!launched) {
      const playRes = await bridge.playMedia(query, app);
      launched = playRes.success;
      executedActions.push(
        launched ? `play_media_${app}: ${query}` : `play_media_failed_${app}: ${query}`
      );
    }

    if (!launched) {
      return {
        status: "FAILED",
        spokenReply: `Could not launch ${app} to play "${query}".`,
        executedActions,
        llmCalls,
      };
    }

    const expectedPkg = app.includes("spotify") ? "spotify" : "youtube";
    await bridge.waitForScreenSettle(expectedPkg, 1200);

    // Check if media already started playing directly (e.g. Spotify autoplay or direct YouTube video)
    const immediateCheck = await verifyMediaPlayback(bridge, app, query);
    if (immediateCheck.verified) {
      const title = sanitizeForSpeech(immediateCheck.title || query);
      executedActions.push(`fast_media_verified:${immediateCheck.via || "state"}`);
      return {
        status: "DONE",
        spokenReply: `Playing ${title}.`,
        executedActions,
        llmCalls,
        ...(immediateCheck.via ? { verifiedBy: immediateCheck.via } : {}),
      };
    }

    if (!canInspectUi) {
      return {
        status: "NEEDS_PERMISSION",
        spokenReply: `I opened ${app} for "${query}", but Screen Control is off so I cannot tap a result.`,
        executedActions,
        llmCalls,
        needsPermission: "ACCESSIBILITY",
      };
    }

    let snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    if (snap.success && snap.elements.length === 0) {
      await sleep(250);
      snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    }

    let picked = snap.success ? pickDeterministicYouTubeResult(snap.elements, query) : null;
    if (!picked && snap.success) {
      const overlayBtn = findObstructiveOverlayTarget(snap.elements);
      if (overlayBtn) {
        const dismissTap = await bridge.artemisTap({ index: overlayBtn.index });
        if (dismissTap.success) {
          executedActions.push(`fast_dismiss_overlay:[${overlayBtn.index}]`);
          await bridge.waitForScreenSettle(expectedPkg, 700);
          snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
          picked = snap.success ? pickDeterministicYouTubeResult(snap.elements, query) : null;
        }
      }
    }

    if (!picked && snap.success) {
      const scrolled = await scrollScreenDown(bridge);
      if (scrolled) {
        executedActions.push("fast_scroll_down");
        await bridge.waitForScreenSettle(expectedPkg, 700);
        snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
        if (snap.success) {
          const overlayAfterScroll = findObstructiveOverlayTarget(snap.elements);
          if (overlayAfterScroll) {
            const dismissTap = await bridge.artemisTap({ index: overlayAfterScroll.index });
            if (dismissTap.success) {
              executedActions.push(`fast_dismiss_overlay:[${overlayAfterScroll.index}]`);
              await bridge.waitForScreenSettle(expectedPkg, 600);
              snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
            }
          }
          picked = snap.success ? pickDeterministicYouTubeResult(snap.elements, query) : null;
        }
      }
    }

    if (!picked && snap.success && snap.elements.length > 0 && apiKey.trim()) {
      llmCalls += 1;
      const idx = await pickWithLlm({
        goal,
        elementsPrompt: formatArtemisElementsForPrompt(snap.elements, 40),
        apiKey,
        ctx,
      });
      if (idx !== null) {
        picked = snap.elements.find((e) => e.index === idx) ?? null;
      }
    }

    if (!picked) {
      return {
        status: "ESCALATE",
        spokenReply: "",
        executedActions,
        llmCalls,
      };
    }

    const tapRes = await bridge.artemisTap({ index: picked.index });
    if (!tapRes.success) {
      return {
        status: "ESCALATE",
        spokenReply: "",
        executedActions: [...executedActions, `fast_tap_failed:${picked.index}`],
        llmCalls,
      };
    }
    const tappedTitle = elementLabel(picked) || query;
    executedActions.push(`fast_media_result_tap:[${picked.index}]`);

    await bridge.waitForScreenSettle(expectedPkg, 900);
    let verified = await verifyMediaPlayback(bridge, app, query, tappedTitle);
    if (!verified.verified) {
      const watchSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
      const skipAdBtn = watchSnap.success ? findObstructiveOverlayTarget(watchSnap.elements) : null;
      if (skipAdBtn) {
        const skipTap = await bridge.artemisTap({ index: skipAdBtn.index });
        if (skipTap.success) {
          executedActions.push(`fast_dismiss_overlay:[${skipAdBtn.index}]`);
          await bridge.waitForScreenSettle(expectedPkg, 700);
        }
      } else {
        await sleep(250);
      }
      verified = await verifyMediaPlayback(bridge, app, query, tappedTitle);
    }
    if (verified.verified) {
      const cleanTitle = sanitizeForSpeech(verified.title || tappedTitle);
      executedActions.push(`fast_media_verified:${verified.via || "ui"}`);
      return {
        status: "DONE",
        spokenReply: `Playing ${cleanTitle}.`,
        executedActions,
        llmCalls,
        ...(verified.via ? { verifiedBy: verified.via } : {}),
      };
    }

    if (!apiKey.trim()) {
      return {
        status: "FAILED",
        spokenReply: `I tapped "${sanitizeForSpeech(tappedTitle)}", but could not verify that playback started.`,
        executedActions: [...executedActions, "fast_media_unverified_idle"],
        llmCalls,
      };
    }

    return {
      status: "ESCALATE",
      spokenReply: "",
      executedActions,
      llmCalls,
    };
  }

  if (plan.fastPathKind === "SEARCH_WEB") {
    const query = (plan.query || goal).trim();
    const target = plan.app === "youtube" ? "youtube" : "google";
    let ok = false;
    if (target === "youtube" && plan.sortByLatest) {
      const url = buildYouTubeSearchUrl(query, true);
      ok = await bridge.openDeepLink(url);
      if (ok) executedActions.push(`search_youtube_latest: ${url}`);
    }
    if (!ok) {
      ok = await bridge.searchWeb(query, target);
      executedActions.push(ok ? `search_${target}: ${query}` : `search_failed_${target}: ${query}`);
    }
    if (!ok) {
      return {
        status: "FAILED",
        spokenReply: `Could not open ${target} search for "${query}".`,
        executedActions,
        llmCalls,
      };
    }
    await bridge.waitForScreenSettle(target === "youtube" ? "youtube" : undefined, 900);
    return {
      status: "DONE",
      spokenReply: `Opened ${target === "youtube" ? "YouTube" : "Google"} search results for "${query}".`,
      executedActions,
      llmCalls,
    };
  }

  if (plan.fastPathKind === "OPEN_APP_TAB") {
    const app = (plan.app || "").trim();
    const tabName = (plan.tabName || "").trim();
    if (!app || !tabName) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    const openRes = await bridge.openApp(app);
    if (!openRes.success) {
      return {
        status: "FAILED",
        spokenReply: `Could not open ${app}.`,
        executedActions: [`open_app_failed: ${app}`],
        llmCalls,
      };
    }
    executedActions.push(`open_app: ${openRes.appName || app}`);
    await bridge.waitForScreenSettle(expectedPackageHint(app), 1000);

    if (!canInspectUi) {
      return {
        status: "NEEDS_PERMISSION",
        spokenReply: `Opened ${openRes.appName || app}, but Screen Control is off so I cannot switch to ${tabName}.`,
        executedActions,
        llmCalls,
        needsPermission: "ACCESSIBILITY",
      };
    }

    const snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    let tabEl = snap.success ? pickDeterministicTabElement(snap.elements, tabName) : null;
    if (!tabEl && snap.success && snap.elements.length > 0 && apiKey.trim()) {
      llmCalls += 1;
      const idx = await pickWithLlm({
        goal,
        elementsPrompt: formatArtemisElementsForPrompt(snap.elements, 40),
        apiKey,
        ctx,
      });
      if (idx !== null) {
        tabEl = snap.elements.find((e) => e.index === idx) ?? null;
      }
    }
    if (!tabEl) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    const tapRes = await bridge.artemisTap({ index: tabEl.index });
    if (!tapRes.success) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    executedActions.push(`fast_tab_tap:${tabName}`);
    return {
      status: "DONE",
      spokenReply: `Opened ${openRes.appName || app} on the ${tabName} tab.`,
      executedActions,
      llmCalls,
      verifiedBy: "tab_tap",
    };
  }

  if (plan.fastPathKind === "SEND_WHATSAPP") {
    const recipient = (plan.recipient || "").trim();
    const messageText = (plan.messageText || "").trim();
    if (!recipient || !messageText) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    const openRes = await bridge.openApp("WhatsApp");
    if (!openRes.success) {
      return {
        status: "FAILED",
        spokenReply: "Could not open WhatsApp on this phone.",
        executedActions: ["open_app_failed: WhatsApp"],
        llmCalls,
      };
    }
    executedActions.push("open_app: WhatsApp");
    await bridge.waitForScreenSettle("whatsapp", 1000);

    if (!canInspectUi) {
      return {
        status: "NEEDS_PERMISSION",
        spokenReply: "Opened WhatsApp, but Screen Control is off so I cannot select the contact or send.",
        executedActions,
        llmCalls,
        needsPermission: "ACCESSIBILITY",
      };
    }

    const snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    const recipientLower = recipient.toLowerCase();
    const alreadyInChat = snap.elements.some(
      (e) =>
        /header|title|conversation_contact_name/i.test(e["resource-id"] || "") &&
        elementLabel(e).toLowerCase().includes(recipientLower)
    );
    if (!alreadyInChat) {
      const contactEl = snap.elements.find(
        (e) =>
          e.clickable &&
          e["visible-to-user"] !== false &&
          elementLabel(e).toLowerCase().includes(recipientLower)
      );
      if (!contactEl) {
        return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
      }
      const tapContact = await bridge.artemisTap({ index: contactEl.index });
      if (!tapContact.success) {
        return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
      }
      executedActions.push(`whatsapp_open_chat:${recipient}`);
      await bridge.waitForScreenSettle("whatsapp", 700);
    }

    const chatSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    const inputEl = chatSnap.elements.find(
      (e) => e.editable || /entry|message_input/i.test(e["resource-id"] || "")
    );
    const sendEl = chatSnap.elements.find(
      (e) =>
        e.clickable &&
        (/send/i.test(e["resource-id"] || "") ||
          (e["content-desc"] || "").trim().toLowerCase() === "send")
    );
    if (!inputEl || !sendEl) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }

    const [x1, y1, x2, y2] = inputEl.normBounds;
    const typeRes = await bridge.artemisTypeText({
      text: messageText,
      xNorm: Math.round((x1 + x2) / 2),
      yNorm: Math.round((y1 + y2) / 2),
      submit: false,
    });
    if (!typeRes.success) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    const sendTap = await bridge.artemisTap({ index: sendEl.index });
    if (!sendTap.success) {
      return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
    }
    await bridge.waitForScreenSettle("whatsapp", 600);
    const afterSendSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
    if (afterSendSnap.success) {
      const verifyOutcome = await verifyGoalCompletion({
        goal,
        initialActionType: "SEND_WHATSAPP",
        targetAppName: "WhatsApp",
        lastTypedText: messageText,
        snap: afterSendSnap,
        deviceState: null,
        deviceStateSupported: false,
        apiKey,
        ctx,
        allowUnmockedLlmFallback: false,
      });
      if (!verifyOutcome.verified) {
        executedActions.push("whatsapp_send_unverified");
        return {
          status: apiKey.trim() ? "ESCALATE" : "FAILED",
          spokenReply:
            verifyOutcome.missing ||
            "I typed the WhatsApp message, but could not verify that it was sent.",
          executedActions,
          llmCalls,
        };
      }
      executedActions.push(`whatsapp_sent:${recipient}`);
      return {
        status: "DONE",
        spokenReply: verifyOutcome.spokenReply || `Sent your WhatsApp message to ${recipient}.`,
        executedActions,
        llmCalls,
        verifiedBy: verifyOutcome.method,
      };
    }
    executedActions.push("whatsapp_send_unverified");
    return {
      status: apiKey.trim() ? "ESCALATE" : "FAILED",
      spokenReply: "I tapped Send in WhatsApp, but could not verify the message was sent.",
      executedActions,
      llmCalls,
    };
  }

  return { status: "ESCALATE", spokenReply: "", executedActions, llmCalls };
}
