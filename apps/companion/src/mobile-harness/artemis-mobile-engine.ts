/**
 * Artemis Mobile Controlling & Verification Engine
 *
 * Adapted from https://github.com/google/artemis (Flash / Operator / Validator)
 * strictly for Android phone UI control & strict outcome verification.
 * Never routed for Desktop / PC commands.
 */
import {
  mobilePartnerBridge,
  type ArtemisElement,
  type ArtemisGlobalActionName,
  type ArtemisSnapshotResult,
} from "./mobile-partner-bridge.js";
import {
  callArtemisMultimodalJson,
  callArtemisPlannerJson,
  sanitizeForSpeech,
  type GeminiContextSnapshot,
  type GeminiVoiceTurnResponse,
} from "../services/gemini-voice-client.js";
import {
  formatLessonsForPrompt,
  getRelevantLessons,
  recordLesson,
  type LessonEntry,
  type LessonTaskType,
} from "../agent/lesson-memory.js";
import {
  extractMediaQueryTokens,
  inferVerifierTaskType,
  inspectMediaPlayerElements,
  verifyGoalCompletion,
  type DeviceStateSnapshotLike,
  type VerifierLlmFn,
} from "../agent/verifier.js";
import { DESKTOP_CUE_RE } from "../agent/task-router.js";
import { findObstructiveOverlayTarget } from "../agent/fast-paths.js";

export type ArtemisAgentActionType =
  | "tap"
  | "long_press"
  | "type_text"
  | "swipe"
  | "open_app"
  | "back"
  | "home"
  | "recents"
  | "wait"
  | "report_status";

export interface ArtemisDecisionParams {
  index?: number;
  xNorm?: number;
  yNorm?: number;
  text?: string;
  submit?: boolean;
  append?: boolean;
  direction?: "up" | "down" | "left" | "right";
  appName?: string;
  ms?: number;
  status?: "DONE" | "BLOCKED" | "ASK_CLARIFICATION";
  speechText?: string;
  verificationEvidence?: string;
}

export interface ArtemisStepDecision {
  thought?: string;
  expectedResult?: string;
  phase1Observation: string;
  phase2Plan: string;
  phase3VerificationCheck: string;
  action: ArtemisAgentActionType;
  params: ArtemisDecisionParams;
}

export interface ArtemisSubgoal {
  id: string;
  description: string;
  successCriteria: string;
  preferredStrategy: string;
}

export interface ArtemisExecutionPlan {
  thought: string;
  subgoals: ArtemisSubgoal[];
  risks: string[];
}

export interface ArtemisMobileRunResult {
  status: "DONE" | "BLOCKED" | "ASK_CLARIFICATION";
  spokenReply: string;
  executedActions: string[];
  stepsTaken: number;
  verificationEvidence?: string;
  needsPermission?: "ACCESSIBILITY";
  plan?: ArtemisExecutionPlan;
}

export interface ArtemisStepTraceItem {
  step: number;
  action: string;
  ok: boolean;
  detail: string;
  screenSig: string;
  expectedResult?: string;
}

export type ArtemisBridgeLike = Pick<
  typeof mobilePartnerBridge,
  | "isNative"
  | "checkPermissions"
  | "openApp"
  | "playMedia"
  | "searchWeb"
  | "artemisSnapshot"
  | "artemisTap"
  | "artemisSwipe"
  | "artemisTypeText"
  | "artemisGlobalAction"
  | "waitForScreenSettle"
> & {
  getDeviceStateSnapshot?: () => Promise<DeviceStateSnapshotLike>;
};

export interface ArtemisEngineDependencies {
  bridge?: ArtemisBridgeLike;
  decideStep?: (opts: {
    apiKey: string;
    systemPrompt: string;
    userPrompt: string;
    screenshotBase64?: string;
    screenshotMime?: string;
    ctx: GeminiContextSnapshot;
  }) => Promise<{ text: string; modelUsed: string; usedScreenshot: boolean }>;
  planGoal?: (opts: {
    apiKey: string;
    systemPrompt: string;
    userPrompt: string;
    ctx: GeminiContextSnapshot;
  }) => Promise<{ text: string; modelUsed: string }>;
  verifyGoal?: VerifierLlmFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const MAX_ARTEMIS_ACTIONS = 14;
export const MAX_ARTEMIS_WALL_CLOCK_MS = 60_000;
const MAX_VERIFY_RETRIES = 2;

const INTERACTIVE_MOBILE_GOAL_RE =
  /\b(?:play|watch|stream|listen\s+to|search(?:\s+for)?|look\s+up|find|click|tap|press|select|open\s+[^\n]+\s+and\s+|message|send|dm|whatsapp|reply|scroll|swipe|toggle|turn\s+(?:on|off)|enable|disable|subscribe|like|follow|download|upload|order|book|post|share|comment)\b/i;

const DIRECT_NON_ARTEMIS_ACTIONS = new Set([
  "DESKTOP_TOOL",
  "RUN_PC_SCRIPT",
  "TORCH",
  "RINGER",
  "ALARM",
  "TIMER",
  "CREATE_CALENDAR",
  "NAVIGATE",
  "READ_NOTIFICATIONS",
  "REPLY_NOTIFICATION",
  "ADD_HABIT",
  "COMPLETE_HABIT",
  "SAVE_NOTE",
  "WIDGET",
  "RUN_AUTOMATION",
  "ASK_CLARIFICATION",
  "CALL",
]);

/**
 * Routes ONLY interactive Android phone goals to the Artemis multimodal engine.
 * Desktop actions, robot local actions, and 1-shot OS hardware intents keep their fast direct paths.
 */
export function shouldUseArtemisMobileEngine(
  goal: string,
  initialActionType?: string,
  explicitTargetDevice?: string
): boolean {
  const cleanGoal = goal.trim();
  const action = (initialActionType || "").toUpperCase();
  const target = (explicitTargetDevice || "").toUpperCase();

  if (target === "DESKTOP" || target === "ROBOT") {
    return false;
  }
  const hasExplicitPhoneOnly =
    /\bon\s+(?:my\s+)?(?:phone|android|mobile)\b/i.test(cleanGoal) &&
    !/\bon\s+(?:my\s+)?(?:pc|computer|laptop|desktop|windows)\b/i.test(cleanGoal);
  if (
    (!hasExplicitPhoneOnly && DESKTOP_CUE_RE.test(cleanGoal)) ||
    DIRECT_NON_ARTEMIS_ACTIONS.has(action)
  ) {
    return false;
  }
  if (
    action === "PLAY_MEDIA" ||
    action === "INSPECT_SCREEN" ||
    action === "CLICK_ELEMENT" ||
    action === "SET_TEXT" ||
    action === "SCROLL" ||
    action === "GLOBAL_NAV"
  ) {
    return true;
  }
  if (action === "SEARCH_WEB" || action === "OPEN_APP") {
    return INTERACTIVE_MOBILE_GOAL_RE.test(cleanGoal);
  }
  if (action === "MEDIA") {
    return /\b(?:play|watch|stream|listen\s+to)\s+\S+/i.test(cleanGoal);
  }
  if (action === "NONE" && INTERACTIVE_MOBILE_GOAL_RE.test(cleanGoal)) {
    return true;
  }
  return INTERACTIVE_MOBILE_GOAL_RE.test(cleanGoal);
}

/**
 * Formats Artemis elements cleanly with [index] + normalized [0..1000] bounds for VLM/LLM selection.
 */
export function formatArtemisElementsForPrompt(
  elements: ArtemisElement[],
  maxItems = 70
): string {
  const ranked = elements.filter((el) => {
    const hasLabel = Boolean(
      el.text?.trim() || el["content-desc"]?.trim() || el["resource-id"]?.trim()
    );
    return (
      el["visible-to-user"] !== false &&
      (hasLabel || el.clickable || el.editable || el.scrollable)
    );
  });

  const sliced = ranked.slice(0, maxItems);
  if (sliced.length === 0) {
    return "(no interactive or labeled UI elements detected)";
  }

  return sliced
    .map((el) => {
      const cls = el.class.split(".").pop() || el.class;
      const flags: string[] = [];
      if (el.clickable) flags.push("click");
      if (el.editable) flags.push("edit");
      if (el.scrollable) flags.push("scroll");
      if (el.checked) flags.push("checked");
      if (el.selected) flags.push("selected");
      const rawId = el["resource-id"]?.trim() || "";
      const shortId = rawId.includes(":id/") ? rawId.split(":id/").pop() || rawId : rawId;
      const text = (el.text || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const desc = (el["content-desc"] || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const nb = el.normBounds;
      const parts = [
        `[${el.index}] ${cls}`,
        `norm=[${nb[0]},${nb[1]},${nb[2]},${nb[3]}]`,
        text ? `text="${text}"` : "",
        desc && desc !== text ? `desc="${desc}"` : "",
        shortId ? `id="${shortId}"` : "",
        flags.length > 0 ? `(${flags.join(",")})` : "",
      ].filter(Boolean);
      return parts.join(" ");
    })
    .join("\n");
}

export function computeArtemisScreenSignature(snap: ArtemisSnapshotResult): string {
  if (!snap.success) return `ERR:${snap.error || "failed"}`;
  const elemSig = snap.elements
    .slice(0, 25)
    .map(
      (e) =>
        `${e.index}:${(e.text || "").slice(0, 24)}:${(e["content-desc"] || "").slice(0, 24)}:${(e["resource-id"] || "").split(":id/").pop() || ""}`
    )
    .join("|");
  return `${snap.packageName}/${snap.activityName}#${snap.elements.length}#${elemSig}`;
}

function isMediaPlaybackGoal(goal: string): boolean {
  const clean = goal.trim();
  if (!/\b(?:play|watch|stream|listen\s+to)\s+\S+/i.test(clean)) return false;
  if (/^(?:please\s+)?(?:pause|stop|resume|next|previous|mute)\b/i.test(clean)) return false;
  return true;
}

function isMessageSendGoal(goal: string): boolean {
  return /\b(?:send\s+(?:a\s+)?(?:message|text|reply|dm)|message\s+\S+\s+saying|whatsapp\s+\S+)\b/i.test(
    goal
  );
}

function mediaElementLabel(element: ArtemisElement): string {
  return `${element.text || ""} ${element["content-desc"] || ""} ${element["resource-id"] || ""}`
    .replace(/\s+/g, " ")
    .trim();
}

const CHROME_OR_NAV_RESOURCE_ID_RE =
  /(?:bottom_bar|tab_bar|pivot_bar|navigation_bar|nav_bar|filter_chip|chip_bar|chip_group|search_edit_text|search_box|voice_search|sign_in|account_button|shorts_shelf|reel_shelf|ad_badge|sponsored_badge)/i;

const EXACT_NAV_OR_CHIP_LABEL_RE =
  /^(?:home|shorts|subscriptions|library|you|explore|search|filters?|sort|sign in)$/i;

function isNavigationOrChromeElement(element: ArtemisElement): boolean {
  const resId = (element["resource-id"] || "").toLowerCase();
  if (CHROME_OR_NAV_RESOURCE_ID_RE.test(resId)) {
    return true;
  }

  const cleanText = (element.text || "").replace(/\s+/g, " ").trim();
  const cleanDesc = (element["content-desc"] || "").replace(/\s+/g, " ").trim();
  if (
    (cleanText && EXACT_NAV_OR_CHIP_LABEL_RE.test(cleanText) && !cleanDesc.includes(" ")) ||
    (cleanDesc && EXACT_NAV_OR_CHIP_LABEL_RE.test(cleanDesc) && !cleanText.includes(" "))
  ) {
    return true;
  }

  return false;
}

/**
 * Picks an unambiguous result card without asking the model to repeat work the
 * accessibility tree can answer deterministically. Checks structural nav/chip
 * IDs and exact chrome labels instead of substring-blacklisting video titles
 * (so titles like "Sweet Home Alabama" or "Shorts Compilation" are never dropped).
 */
export function pickDeterministicMediaResult(
  snap: ArtemisSnapshotResult,
  goal: string
): ArtemisElement | null {
  const tokens = extractMediaQueryTokens(goal);
  if (tokens.length === 0) return null;

  const candidates = snap.elements
    .filter((element) => {
      if (element["visible-to-user"] === false || !element.clickable || element.editable) {
        return false;
      }
      if (isNavigationOrChromeElement(element)) return false;
      const label = mediaElementLabel(element).toLowerCase();
      if (!label || /\b(?:sponsored|advertisement|ad\b|promoted)\b/i.test(label)) return false;
      return true;
    })
    .map((element) => {
      const label = `${element.text || ""} ${element["content-desc"] || ""}`
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const matchedTokens = tokens.filter((token) => label.includes(token));
      const exactPhrase = tokens.length > 1 && label.includes(tokens.join(" "));
      const hasMediaCue = /\b(?:video|show|song|music|watch|official|episode|highlights?)\b/i.test(
        label
      );
      const area =
        Math.max(0, element.parsed_bounds.right - element.parsed_bounds.left) *
        Math.max(0, element.parsed_bounds.bottom - element.parsed_bounds.top);
      return {
        element,
        matchedCount: matchedTokens.length,
        score:
          matchedTokens.length * 100 +
          (exactPhrase ? 80 : 0) +
          (hasMediaCue ? 15 : 0) +
          Math.min(20, Math.round(area / 100_000)),
      };
    })
    .filter((candidate) => candidate.matchedCount >= Math.min(2, tokens.length))
    .sort((a, b) => b.score - a.score || a.element.index - b.element.index);

  const best = candidates[0];
  if (!best) return null;
  const second = candidates[1];
  // Do not make a risky choice when two cards are effectively tied.
  if (second && best.score - second.score < 20 && best.matchedCount === second.matchedCount) {
    return null;
  }
  return best.element;
}

/**
 * Artemis Validator programmatic anti-fake-"Done" pre-filter.
 * Uses strict player control detection (never loose "pause" substrings in titles)
 * and requires an observed media tap/selection rather than Step-0 bootstrap alone.
 */
export function validateArtemisDoneClaim(
  goal: string,
  snap: ArtemisSnapshotResult,
  history: ArtemisStepTraceItem[],
  decision: ArtemisStepDecision
): { accepted: boolean; reason?: string } {
  const lastStep = history[history.length - 1];
  if (lastStep && !lastStep.ok && history.length <= 2) {
    return {
      accepted: false,
      reason: `Last physical UI action failed (${lastStep.detail}). Fix or pick another UI target before finishing.`,
    };
  }

  const nonSearchBlob = snap.elements
    .filter((e) => {
      if (e.editable) return false;
      const resId = (e["resource-id"] || "").toLowerCase();
      return !resId.includes("search_edit_text") && !resId.includes("search_box");
    })
    .map((e) => `${e.text || ""} ${e["content-desc"] || ""} ${e["resource-id"] || ""}`.toLowerCase())
    .join(" ");

  const allBlob = [snap.activityName, nonSearchBlob].join(" ").toLowerCase();

  if (isMediaPlaybackGoal(goal)) {
    const searchOnlySignals = [
      "search_edit_text",
      "search youtube",
      "search results",
      "sponsored",
      "filters",
    ];
    const playerCheck = inspectMediaPlayerElements(snap);
    const hasPlayer = playerCheck.hasStrictPlayer;
    const hasTapStep = history.some(
      (h) =>
        h.ok &&
        (h.action.startsWith("tap:") || h.action.startsWith("fast_media_result_tap:"))
    );
    const queryTokens = extractMediaQueryTokens(goal);
    const matchingQueryTokens = queryTokens.filter((token) => nonSearchBlob.includes(token));
    const hasMatchingMedia =
      queryTokens.length === 0 ||
      matchingQueryTokens.length >= Math.ceil(queryTokens.length * 0.5);
    const looksLikeSearchPageOnly =
      !hasPlayer && searchOnlySignals.some((sig) => allBlob.includes(sig));

    if (!hasPlayer) {
      return {
        accepted: false,
        reason: `Playback not verified yet on ${snap.packageName || "current app"} (${snap.activityName || "unknown"}). Search results or home feed alone is NOT playing media${looksLikeSearchPageOnly ? " (this is still a search-results screen)" : ""}. Tap a matching non-ad video/audio card and confirm active player controls (pause/seek/player view) on the next snapshot.`,
      };
    }
    if (hasPlayer && !hasMatchingMedia) {
      return {
        accepted: false,
        reason: `A player is visible, but the requested media is not verified in the player title or controls. Confirm a matching result for "${queryTokens.join(" ")}" before reporting DONE.`,
      };
    }
    if (hasPlayer && !hasTapStep) {
      return {
        accepted: false,
        reason:
          "Playback controls are visible, but no video/media card tap transition has been observed for this request yet. Tap or confirm the requested media item first.",
      };
    }
  }

  if (isMessageSendGoal(goal)) {
    const clickedSend = history.some(
      (h) =>
        h.ok &&
        (h.action.includes("send") || h.action.startsWith("tap:") || h.action.includes("submit=true"))
    );
    if (!clickedSend) {
      return {
        accepted: false,
        reason: "Message goal has not verified tapping Send or submitting the message yet.",
      };
    }
  }

  const evidence =
    decision.params.verificationEvidence?.trim() || decision.phase3VerificationCheck.trim();
  if (history.length === 0 || !history.some((h) => h.ok)) {
    return {
      accepted: false,
      reason: "No successful physical action has been recorded yet.",
    };
  }
  if (!evidence) {
    return {
      accepted: false,
      reason: "Provide explicit on-screen verification evidence before reporting DONE.",
    };
  }

  return { accepted: true };
}

function buildDefaultPlan(goal: string, taskType: LessonTaskType): ArtemisExecutionPlan {
  const criteriaByType: Record<LessonTaskType, string> = {
    media: "MediaSession PLAYING or strict video player controls active with matching title.",
    open_app: "Target app package is in the foreground.",
    toggle: "Target toggle switch checked state matches requested ON/OFF state.",
    message: "Sent message text is visible in the chat feed and the input box is cleared.",
    alarm_timer: "nextAlarmTriggerMs updated or active timer/alarm confirmation visible on screen.",
    navigation: "Navigation route or active turn-by-turn guidance visible.",
    general: "Requested outcome clearly visible and confirmed on screen.",
  };

  return {
    thought: `Direct 1-subgoal plan for ${taskType} goal.`,
    subgoals: [
      {
        id: "sg-1",
        description: goal,
        successCriteria: criteriaByType[taskType],
        preferredStrategy: "Use cleanest UI navigation and verify final state.",
      },
    ],
    risks: ["Sponsored ads or stale screens may block progress."],
  };
}

function parseExecutionPlan(
  rawText: string,
  goal: string,
  taskType: LessonTaskType
): ArtemisExecutionPlan {
  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const s = cleaned.indexOf("{");
  const e = cleaned.lastIndexOf("}");
  const slice = s >= 0 && e > s ? cleaned.slice(s, e + 1) : cleaned;

  try {
    const parsed = JSON.parse(slice) as Record<string, unknown>;
    const thought = String(parsed["thought"] || "").trim();
    const rawSubgoals = Array.isArray(parsed["subgoals"]) ? parsed["subgoals"] : [];
    const subgoals: ArtemisSubgoal[] = [];
    for (let i = 0; i < rawSubgoals.length; i++) {
      const item = rawSubgoals[i];
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const description = String(obj["description"] || "").trim();
      if (!description) continue;
      subgoals.push({
        id: String(obj["id"] || `sg-${i + 1}`).trim(),
        description,
        successCriteria:
          String(obj["successCriteria"] || "").trim() || "Observable completion on screen.",
        preferredStrategy:
          String(obj["preferredStrategy"] || "").trim() || "Direct UI interaction.",
      });
    }
    const risks = Array.isArray(parsed["risks"])
      ? parsed["risks"].map((r) => String(r || "").trim()).filter(Boolean)
      : [];

    if (subgoals.length === 0) {
      return buildDefaultPlan(goal, taskType);
    }
    return { thought, subgoals, risks };
  } catch {
    return buildDefaultPlan(goal, taskType);
  }
}

function buildPlannerPrompt(
  goal: string,
  taskType: LessonTaskType,
  lessons: readonly LessonEntry[]
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    "You are Artemis Task Planner for Android smartphone automation.",
    "Break down the user goal into minimal observable subgoals.",
    "Complexity decides subgoal count: use 1 subgoal for simple goals, and 2-4 subgoals only for multi-step/cross-app goals.",
    "Keep all reasoning strictly inside JSON `thought` fields (never spoken).",
    'Respond ONLY with valid JSON: {"thought":"...","subgoals":[{"id":"sg-1","description":"...","successCriteria":"observable screen or device state","preferredStrategy":"..."}],"risks":["..."]}',
  ].join("\n");

  const lessonText = formatLessonsForPrompt(lessons);
  const userPrompt = [
    `User Goal: "${goal}"`,
    `Detected Task Type: ${taskType}`,
    ...(lessonText ? [`Relevant Past Lessons:\n${lessonText}`] : []),
  ].join("\n\n");

  return { systemPrompt, userPrompt };
}

function buildArtemisSystemPrompt(opts: {
  subgoal: ArtemisSubgoal;
  risks: readonly string[];
  lessons: readonly LessonEntry[];
  retryReflection: string;
}): string {
  const lessonText = formatLessonsForPrompt(opts.lessons);
  return [
    "You are Artemis Mobile Controller for Lobo, controlling the user's Android smartphone cleanly and verifying every outcome.",
    `Active Subgoal [${opts.subgoal.id}]: ${opts.subgoal.description}`,
    `Observable Success Criteria: ${opts.subgoal.successCriteria}`,
    `Preferred Strategy: ${opts.subgoal.preferredStrategy}`,
    ...(opts.risks.length > 0 ? [`Known Risks: ${opts.risks.join("; ")}`] : []),
    ...(lessonText ? [`Relevant Past Lessons:\n${lessonText}`] : []),
    ...(opts.retryReflection ? [`RETRY REFLECTION (MUST CHANGE STRATEGY):\n${opts.retryReflection}`] : []),
    "",
    "Every turn, reason inside `thought` (NEVER spoken) and state `expectedResult` for the action you take:",
    "1. thought: Internal step-by-step reasoning (never spoken to the user).",
    "2. expectedResult: Concrete UI/state change expected right after this action.",
    "3. phase1Observation: Read the screenshot and indexed UI elements carefully. Spot ads/popups and target controls.",
    "4. phase2Plan: Choose the SINGLE fastest, cleanest physical UI action toward the subgoal. Skip Sponsored/Ad items.",
    "5. phase3VerificationCheck: Verify whether the subgoal's successCriteria is ALREADY satisfied on screen.",
    "",
    "Strict Verification & Anti-Fake-Done Rules:",
    "- NEVER return action='report_status' status='DONE' just because an app opened, a search query was entered, or search results appeared.",
    "- For 'play <video/show/song>' or 'watch <x>' goals: ONLY return status='DONE' when an actual media player / video watch screen with playback/pause/seek controls is visibly present for a matching result.",
    "- For messaging/typing goals: use `type_text` (supplying `xNorm`/`yNorm` of the EditText input and `submit:true` for search bars), then tap Send if still separate.",
    "- If the screen stays unchanged after an action, do NOT repeat or alternate between the same stuck taps — scroll, press `back`, or pick a genuinely different control.",
    "- If a permission/login/payment/captcha blocks progress, report status='BLOCKED' honestly and explain why.",
    "- Respond ONLY with valid JSON (no markdown fences):",
    '{"thought":"...","expectedResult":"...","phase1Observation":"...","phase2Plan":"...","phase3VerificationCheck":"...","action":"tap|long_press|type_text|swipe|open_app|back|home|recents|wait|report_status","params":{"index":0,"xNorm":500,"yNorm":500,"text":"","submit":true,"direction":"up","appName":"","ms":800,"status":"DONE|BLOCKED|ASK_CLARIFICATION","speechText":"Short spoken reply","verificationEvidence":"Exact visible UI text/control confirming completion"}}',
  ].join("\n");
}

function parseArtemisDecision(rawText: string): ArtemisStepDecision {
  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  const slice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;

  try {
    const parsed = JSON.parse(slice) as Record<string, unknown>;
    const rawParams =
      parsed["params"] && typeof parsed["params"] === "object"
        ? (parsed["params"] as Record<string, unknown>)
        : {};
    const validActions: ReadonlySet<string> = new Set([
      "tap",
      "long_press",
      "type_text",
      "swipe",
      "open_app",
      "back",
      "home",
      "recents",
      "wait",
      "report_status",
    ]);
    const actionRaw = String(parsed["action"] || "wait").trim().toLowerCase();
    const action: ArtemisAgentActionType = validActions.has(actionRaw)
      ? (actionRaw as ArtemisAgentActionType)
      : "wait";

    const statusRaw = String(rawParams["status"] || "").toUpperCase();
    const status =
      statusRaw === "DONE" || statusRaw === "BLOCKED" || statusRaw === "ASK_CLARIFICATION"
        ? statusRaw
        : undefined;

    const thought =
      typeof parsed["thought"] === "string" ? parsed["thought"] : undefined;
    const expectedResult =
      typeof parsed["expectedResult"] === "string" ? parsed["expectedResult"] : undefined;

    return {
      ...(thought !== undefined ? { thought } : {}),
      ...(expectedResult !== undefined ? { expectedResult } : {}),
      phase1Observation: String(parsed["phase1Observation"] || ""),
      phase2Plan: String(parsed["phase2Plan"] || ""),
      phase3VerificationCheck: String(parsed["phase3VerificationCheck"] || ""),
      action,
      params: {
        ...(typeof rawParams["index"] === "number" ? { index: rawParams["index"] } : {}),
        ...(typeof rawParams["xNorm"] === "number" ? { xNorm: rawParams["xNorm"] } : {}),
        ...(typeof rawParams["yNorm"] === "number" ? { yNorm: rawParams["yNorm"] } : {}),
        ...(typeof rawParams["text"] === "string" ? { text: rawParams["text"] } : {}),
        ...(typeof rawParams["submit"] === "boolean" ? { submit: rawParams["submit"] } : {}),
        ...(typeof rawParams["append"] === "boolean" ? { append: rawParams["append"] } : {}),
        ...(typeof rawParams["direction"] === "string"
          ? {
              direction: rawParams["direction"].toLowerCase() as
                | "up"
                | "down"
                | "left"
                | "right",
            }
          : {}),
        ...(typeof rawParams["appName"] === "string" ? { appName: rawParams["appName"] } : {}),
        ...(typeof rawParams["ms"] === "number" ? { ms: rawParams["ms"] } : {}),
        ...(status ? { status } : {}),
        ...(typeof rawParams["speechText"] === "string"
          ? { speechText: rawParams["speechText"] }
          : {}),
        ...(typeof rawParams["verificationEvidence"] === "string"
          ? { verificationEvidence: rawParams["verificationEvidence"] }
          : {}),
      },
    };
  } catch {
    return {
      thought: "Model output was not valid JSON.",
      expectedResult: "Re-observe current screen.",
      phase1Observation: "Unparseable model output.",
      phase2Plan: "Wait briefly and re-inspect screen.",
      phase3VerificationCheck: "Not verified yet.",
      action: "wait",
      params: { ms: 400 },
    };
  }
}

interface PendingExpectation {
  actionLabel: string;
  expectedResult: string;
  prevScreenSig: string;
  prevPackage: string;
}

function evaluatePostActionExpectation(
  pending: PendingExpectation,
  newSnap: ArtemisSnapshotResult,
  newScreenSig: string
): string {
  const issues: string[] = [];
  if (newScreenSig === pending.prevScreenSig) {
    issues.push(
      `Screen did not change after ${pending.actionLabel} (expected: "${pending.expectedResult}").`
    );
  }

  const expLower = pending.expectedResult.toLowerCase();
  if (
    expLower &&
    /\b(?:player|playing|playback|watch\s+screen)\b/i.test(expLower) &&
    !inspectMediaPlayerElements(newSnap).hasStrictPlayer
  ) {
    issues.push(
      `Expected playback/player screen ("${pending.expectedResult}"), but strict player controls are not visible yet.`
    );
  }

  if (
    expLower &&
    /\b(?:open|launch|switch)\b/i.test(expLower) &&
    pending.prevPackage &&
    newSnap.packageName === pending.prevPackage &&
    (pending.prevPackage.includes("launcher") || pending.prevPackage === "com.petbot.companion")
  ) {
    issues.push(
      `Expected app switch ("${pending.expectedResult}"), but foreground app stayed ${newSnap.packageName}.`
    );
  }

  return issues.join(" ");
}

async function readDeviceStateSafely(
  bridge: ArtemisBridgeLike
): Promise<{ supported: boolean; snapshot: DeviceStateSnapshotLike | null }> {
  const fn = (bridge as unknown as {
    getDeviceStateSnapshot?: () => Promise<DeviceStateSnapshotLike>;
  }).getDeviceStateSnapshot;
  if (typeof fn !== "function") {
    return { supported: false, snapshot: null };
  }
  try {
    const snapshot = await fn.call(bridge);
    return { supported: true, snapshot: snapshot ?? null };
  } catch {
    return { supported: true, snapshot: null };
  }
}

function buildRetryReflection(opts: {
  attempt: number;
  failedReason: string;
  triedStrategies: readonly string[];
  snap: ArtemisSnapshotResult;
}): string {
  const suggestions = [
    "press `back` to exit a wrong screen/ad and pick a different item",
    "scroll (`swipe` direction='up') to locate the real matching control below ads/headers",
    "re-search with cleaner keywords or tap the direct title card",
    "open an alternate app or settings menu if the current screen is unresponsive",
  ];
  const nextSuggestion = suggestions[(opts.attempt - 1) % suggestions.length]!;
  return [
    `Attempt ${opts.attempt} verification FAILED.`,
    `What failed & why: ${opts.failedReason}`,
    `Current screen: ${opts.snap.packageName || "unknown"} / ${opts.snap.activityName || "unknown"}.`,
    `Strategies already tried: ${opts.triedStrategies.join(" | ") || "initial attempt"}.`,
    `You MUST use a DIFFERENT strategy now: ${nextSuggestion}.`,
  ].join("\n");
}

function formatAppFriendlyName(pkgOrName: string): string {
  const clean = pkgOrName.trim();
  if (!clean) return "the app";
  const lower = clean.toLowerCase();
  if (lower.includes("youtube.music")) return "YouTube Music";
  if (lower.includes("youtube")) return "YouTube";
  if (lower.includes("spotify")) return "Spotify";
  if (lower.includes("whatsapp")) return "WhatsApp";
  if (lower.includes("telegram")) return "Telegram";
  if (lower.includes("chrome")) return "Chrome";
  if (lower.includes("settings")) return "Settings";
  const tail = clean.split(".").pop() || clean;
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}

function buildHonestFailureReply(opts: {
  goal: string;
  taskType: LessonTaskType;
  trace: readonly ArtemisStepTraceItem[];
  lastSnap: ArtemisSnapshotResult | null;
  openedAppName: string;
  missingReason: string;
}): string {
  const appLabel = formatAppFriendlyName(
    opts.openedAppName || opts.lastSnap?.packageName || ""
  );
  const didBootstrapOrOpen = opts.trace.some(
    (t) =>
      t.ok &&
      (t.action.startsWith("bootstrap_") || t.action.startsWith("open_app:"))
  );
  const didTap = opts.trace.some((t) => t.ok && t.action.startsWith("tap:"));
  const didType = opts.trace.some((t) => t.ok && t.action.startsWith("type_text:"));

  const achievedParts: string[] = [];
  if (didBootstrapOrOpen || (opts.lastSnap?.packageName && !opts.lastSnap.packageName.includes("launcher"))) {
    achievedParts.push(`opened ${appLabel}`);
  }
  if (didType) {
    achievedParts.push("entered the text");
  }
  if (opts.taskType === "media") {
    if (didTap) {
      achievedParts.push("found and tapped a result");
    } else if (didBootstrapOrOpen) {
      achievedParts.push("found the results");
    }
    const prefix =
      achievedParts.length > 0 ? `I ${achievedParts.join(" and ")}, ` : "I tried on your phone, ";
    return sanitizeForSpeech(`${prefix}but couldn't start playback.`);
  }

  if (achievedParts.length > 0) {
    return sanitizeForSpeech(
      `I ${achievedParts.join(" and ")}, but couldn't verify that your request completed (${opts.missingReason || "verification failed"}).`
    );
  }
  return sanitizeForSpeech(
    `I couldn't complete "${opts.goal}" on your phone (${opts.missingReason || "verification failed"}).`
  );
}

export async function runArtemisMobileAgent(
  initialTurn: GeminiVoiceTurnResponse,
  originalGoal: string,
  ctx: GeminiContextSnapshot,
  apiKey: string,
  deps: ArtemisEngineDependencies = {}
): Promise<ArtemisMobileRunResult> {
  const bridge: ArtemisBridgeLike = deps.bridge ?? mobilePartnerBridge;
  const decideStep = deps.decideStep ?? ((o) => callArtemisMultimodalJson({ ...o, ctx }));
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const startWallMs = now();

  const perms = await bridge.checkPermissions();
  if (bridge.isNative() && !perms.accessibilityService) {
    return {
      status: "BLOCKED",
      spokenReply:
        "Screen Control permission is off. Open App Info, enable Restricted Settings, and turn on Screen Control so I can control apps accurately.",
      executedActions: ["artemis_permission_blocked: ACCESSIBILITY"],
      stepsTaken: 0,
      needsPermission: "ACCESSIBILITY",
    };
  }

  const executedActions: string[] = [];
  const trace: ArtemisStepTraceItem[] = [];
  const initType = (initialTurn.action?.type || "NONE").toUpperCase();
  const initParams = (initialTurn.action?.params || {}) as Record<string, unknown>;
  const taskType = inferVerifierTaskType(originalGoal, initType);

  const baselineStateRes = await readDeviceStateSafely(bridge);
  const baselineNextAlarmTriggerMs = baselineStateRes.snapshot?.nextAlarmTriggerMs ?? null;
  let openedAppName = String(initParams["appName"] || initParams["app"] || "").trim();

  // Step 0 fast bootstrap: launch the requested deep-link/search/app right away so Artemis
  // inspects the target app rather than wasting steps on the home screen.
  if (initType === "PLAY_MEDIA") {
    const query = String(initParams["query"] || originalGoal).trim();
    const app = String(initParams["app"] || "youtube").trim();
    openedAppName = app;
    if (query) {
      const playRes = await bridge.playMedia(query, app);
      const ok = Boolean(playRes?.success);
      if (playRes?.packageName) openedAppName = playRes.packageName;
      executedActions.push(`bootstrap_play_media: ${query} (${app})`);
      trace.push({
        step: 0,
        action: `bootstrap_play_media(${app}:${query})`,
        ok,
        detail: ok ? `Opened ${app} search intent for "${query}"` : `Failed search intent`,
        screenSig: "bootstrap",
      });
      if (ok) {
        await bridge.waitForScreenSettle(playRes?.packageName, 900);

        // Native Android deterministic fast-path: inspect results and tap unambiguous card.
        // Step-0 bootstrap_play_media alone NEVER bypasses playback proof unless a real
        // MediaSession PLAYING state is confirmed by WS-C getDeviceStateSnapshot().
        if (bridge.isNative()) {
          let mediaSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
          const step0State = await readDeviceStateSafely(bridge);
          if (step0State.supported && step0State.snapshot) {
            const directVerify = await verifyGoalCompletion({
              goal: originalGoal,
              initialActionType: initType,
              baselineNextAlarmTriggerMs,
              snap: mediaSnap,
              deviceState: step0State.snapshot,
              deviceStateSupported: true,
              apiKey,
              ctx,
              ...(deps.verifyGoal ? { verifyWithLlm: deps.verifyGoal } : {}),
              allowUnmockedLlmFallback: !deps.decideStep,
            });
            if (directVerify.verified && directVerify.method === "programmatic_media_session") {
              executedActions.push("fast_media_verified: media session playing");
              recordLesson({
                appPackage: mediaSnap.packageName || openedAppName,
                taskType,
                failurePattern: "",
                fixThatWorked: `bootstrap_play_media(${app}) direct playback`,
                outcome: "winning_strategy",
                now: now(),
              });
              return {
                status: "DONE",
                spokenReply: directVerify.spokenReply,
                executedActions,
                stepsTaken: 0,
                verificationEvidence: directVerify.evidence,
              };
            }
          }

          const resultCard = pickDeterministicMediaResult(mediaSnap, originalGoal);
          if (resultCard) {
            const tapRes = await bridge.artemisTap({ index: resultCard.index });
            const tapOk = Boolean(tapRes.success);
            executedActions.push(
              `fast_media_result_tap:[${resultCard.index}]${tapOk ? "" : " (failed)"}`
            );
            trace.push({
              step: 0,
              action: `fast_media_result_tap:[${resultCard.index}]`,
              ok: tapOk,
              detail: tapOk
                ? `Tapped deterministic matching result "${mediaElementLabel(resultCard).slice(0, 100)}"`
                : tapRes.error || "Matching result tap failed",
              screenSig: computeArtemisScreenSignature(mediaSnap),
            });
            if (tapOk) {
              await bridge.waitForScreenSettle(playRes?.packageName, 1200);
              mediaSnap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: false });
              const directPlayerDecision: ArtemisStepDecision = {
                phase1Observation: "",
                phase2Plan: "",
                phase3VerificationCheck: "Native player controls and matching title are visible.",
                action: "report_status",
                params: {
                  status: "DONE",
                  verificationEvidence: "Native player controls and matching title are visible",
                },
              };
              const precheck = validateArtemisDoneClaim(
                originalGoal,
                mediaSnap,
                trace,
                directPlayerDecision
              );
              if (precheck.accepted) {
                const postTapState = await readDeviceStateSafely(bridge);
                const verified = await verifyGoalCompletion({
                  goal: originalGoal,
                  initialActionType: initType,
                  baselineNextAlarmTriggerMs,
                  snap: mediaSnap,
                  deviceState: postTapState.snapshot,
                  deviceStateSupported: postTapState.supported,
                  apiKey,
                  ctx,
                  ...(deps.verifyGoal ? { verifyWithLlm: deps.verifyGoal } : {}),
                  allowUnmockedLlmFallback: !deps.decideStep,
                });
                if (verified.verified) {
                  executedActions.push(
                    "fast_media_verified: player controls and matching title visible"
                  );
                  recordLesson({
                    appPackage: mediaSnap.packageName || openedAppName,
                    taskType,
                    failurePattern: "",
                    fixThatWorked: `fast_media_result_tap:[${resultCard.index}]`,
                    outcome: "winning_strategy",
                    now: now(),
                  });
                  return {
                    status: "DONE",
                    spokenReply: verified.spokenReply,
                    executedActions,
                    stepsTaken: 0,
                    verificationEvidence: verified.evidence,
                  };
                }
              }
            }
          }
        }
      }
    }
  } else if (initType === "SEARCH_WEB") {
    const query = String(initParams["query"] || originalGoal).trim();
    const target =
      String(initParams["target"] || "youtube").toLowerCase() === "youtube" ? "youtube" : "google";
    openedAppName = target;
    if (query) {
      const ok = await bridge.searchWeb(query, target);
      executedActions.push(`bootstrap_search_${target}: ${query}`);
      trace.push({
        step: 0,
        action: `bootstrap_search_${target}(${query})`,
        ok,
        detail: ok ? `Opened ${target} search for "${query}"` : `Search launch failed`,
        screenSig: "bootstrap",
      });
      if (ok) await bridge.waitForScreenSettle(undefined, 900);
    }
  } else if (initType === "OPEN_APP") {
    const appName = String(initParams["appName"] || "").trim();
    openedAppName = appName;
    if (appName) {
      const res = await bridge.openApp(appName);
      if (res.appName) openedAppName = res.appName;
      executedActions.push(`bootstrap_open_app: ${res.appName || appName}`);
      trace.push({
        step: 0,
        action: `bootstrap_open_app(${appName})`,
        ok: res.success,
        detail: res.success ? `Opened ${res.appName || appName}` : res.error || "Open app failed",
        screenSig: "bootstrap",
      });
      if (res.success) await bridge.waitForScreenSettle(undefined, 700);
    }
  }

  // Retrieve top 3 relevant lessons from memory before planning
  const relevantLessons = getRelevantLessons({
    appPackage: openedAppName,
    taskType,
    goal: originalGoal,
    limit: 3,
    now: now(),
  });

  // 1. Structured Chain-of-Thought Planner
  let plan: ArtemisExecutionPlan;
  if (deps.planGoal || !deps.decideStep) {
    const planFn = deps.planGoal ?? ((o) => callArtemisPlannerJson({ ...o, ctx }));
    const prompts = buildPlannerPrompt(originalGoal, taskType, relevantLessons);
    try {
      const planRes = await planFn({
        apiKey,
        systemPrompt: prompts.systemPrompt,
        userPrompt: prompts.userPrompt,
        ctx,
      });
      plan = parseExecutionPlan(planRes.text, originalGoal, taskType);
    } catch {
      plan = buildDefaultPlan(originalGoal, taskType);
    }
  } else {
    plan = buildDefaultPlan(originalGoal, taskType);
  }

  let subgoalIndex = 0;
  let actionsExecuted = 0;
  let verifyFailuresForSubgoal = 0;
  const maxVerifyAttempts = MAX_VERIFY_RETRIES + 1; // 1 initial + 2 retries = 3 total
  let lastFailurePattern = "";
  const triedStrategies: string[] = [];

  let validatorFeedback = "";
  let retryReflection = "";
  let pendingExpectation: PendingExpectation | null = null;
  let consecutiveSameScreen = 0;
  let lastScreenSig = "";
  let lastActionWasPhysical = false;
  let lastTypedText = "";
  let lastSnap: ArtemisSnapshotResult | null = null;
  let lastMissingReason = "";
  let overlayDismissals = 0;
  const dismissedOverlayKeys = new Set<string>();

  for (let loopStep = 1; loopStep <= MAX_ARTEMIS_ACTIONS * 2; loopStep++) {
    const activeSubgoal = plan.subgoals[subgoalIndex] ?? plan.subgoals[plan.subgoals.length - 1]!;
    const activeGoal =
      plan.subgoals.length > 1 ? activeSubgoal.description : originalGoal;

    const elapsedMs = now() - startWallMs;
    if (actionsExecuted >= MAX_ARTEMIS_ACTIONS || elapsedMs >= MAX_ARTEMIS_WALL_CLOCK_MS) {
      const budgetReason =
        elapsedMs >= MAX_ARTEMIS_WALL_CLOCK_MS
          ? "60s time budget exceeded"
          : `${MAX_ARTEMIS_ACTIONS}-action budget reached`;
      if (lastFailurePattern || lastMissingReason) {
        recordLesson({
          appPackage: lastSnap?.packageName || openedAppName,
          taskType,
          failurePattern: lastFailurePattern || lastMissingReason || budgetReason,
          fixThatWorked: "",
          outcome: "failure_fix",
          now: now(),
        });
      }
      return {
        status: "BLOCKED",
        spokenReply: buildHonestFailureReply({
          goal: originalGoal,
          taskType,
          trace,
          lastSnap,
          openedAppName,
          missingReason: budgetReason,
        }),
        executedActions,
        stepsTaken: actionsExecuted,
        plan,
      };
    }

    let snap = await bridge.artemisSnapshot({ includeScreenshot: true, wantXml: false });
    lastSnap = snap;
    if (snap.packageName && !snap.packageName.includes("launcher") && snap.packageName !== "com.petbot.companion") {
      openedAppName = snap.packageName;
    }

    if (snap.permissionRequired === "ACCESSIBILITY") {
      return {
        status: "BLOCKED",
        spokenReply: "Screen Control permission is disabled on your phone.",
        executedActions,
        stepsTaken: actionsExecuted,
        needsPermission: "ACCESSIBILITY",
        plan,
      };
    }

    let screenSig = computeArtemisScreenSignature(snap);

    // Evaluate post-action expectation against new snapshot before deciding next action
    let expectationFeedback = "";
    if (pendingExpectation) {
      expectationFeedback = evaluatePostActionExpectation(pendingExpectation, snap, screenSig);
      pendingExpectation = null;
    }

    if (lastActionWasPhysical) {
      if (screenSig === lastScreenSig) {
        consecutiveSameScreen += 1;
      } else {
        consecutiveSameScreen = 0;
        lastScreenSig = screenSig;
      }
      lastActionWasPhysical = false;
    } else if (!lastScreenSig) {
      lastScreenSig = screenSig;
    }

    // Safely auto-dismiss obstructive ads/upsells ("Skip Ad", "Not now", "Dismiss", etc.)
    // before spending an LLM step, unless that control is part of the user's explicit intent.
    if (overlayDismissals < 2 && actionsExecuted < MAX_ARTEMIS_ACTIONS) {
      const overlayBtn = findObstructiveOverlayTarget(snap.elements);
      if (overlayBtn) {
        const overlayLabel = `${overlayBtn.text || ""} ${overlayBtn["content-desc"] || ""}`
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        const goalLower = originalGoal.toLowerCase();
        const isUserIntent = Boolean(overlayLabel && goalLower.includes(overlayLabel));
        const overlayKey = `${screenSig}:${overlayBtn.index}`;
        if (!isUserIntent && !dismissedOverlayKeys.has(overlayKey)) {
          dismissedOverlayKeys.add(overlayKey);
          const dismissRes = await bridge.artemisTap({ index: overlayBtn.index });
          if (dismissRes.success) {
            overlayDismissals += 1;
            actionsExecuted += 1;
            const actionLabel = `auto_dismiss_overlay:[${overlayBtn.index}]`;
            executedActions.push(actionLabel);
            trace.push({
              step: actionsExecuted,
              action: actionLabel,
              ok: true,
              detail: `Dismissed obstructive overlay "${overlayLabel || "dialog"}"`,
              screenSig,
            });
            await bridge.waitForScreenSettle(undefined, 600);
            snap = await bridge.artemisSnapshot({ includeScreenshot: true, wantXml: false });
            lastSnap = snap;
            screenSig = computeArtemisScreenSignature(snap);
            lastScreenSig = screenSig;
          }
        }
      }
    }

    // Alternating-tap stagnation fix: count consecutive unchanged screens regardless of alternating 2 actions.
    if (consecutiveSameScreen >= 3) {
      const stagnationReason = "Screen remained unchanged for 3 consecutive transitions.";
      recordLesson({
        appPackage: snap.packageName || openedAppName,
        taskType,
        failurePattern: stagnationReason,
        fixThatWorked: "",
        outcome: "failure_fix",
        now: now(),
      });
      return {
        status: "BLOCKED",
        spokenReply: buildHonestFailureReply({
          goal: originalGoal,
          taskType,
          trace,
          lastSnap: snap,
          openedAppName,
          missingReason: stagnationReason,
        }),
        executedActions,
        stepsTaken: actionsExecuted,
        plan,
      };
    }

    const stagnationNote =
      consecutiveSameScreen >= 1
        ? `WARNING: The UI screen stayed unchanged for ${consecutiveSameScreen + 1} observations. Pick a different control, scroll, or navigate back instead of repeating or alternating between the same actions.`
        : "";

    const historyLines =
      trace.length > 0
        ? trace
            .slice(-6)
            .map(
              (t) =>
                `Step ${t.step}: ${t.action} -> ${t.ok ? "OK" : "FAILED"} (${t.detail})`
            )
        : ["(none yet — inspect current phone screen first)"];

    const userPrompt = [
      `Goal: "${originalGoal}"`,
      ...(plan.subgoals.length > 1
        ? [`Subgoal (${subgoalIndex + 1}/${plan.subgoals.length}): "${activeSubgoal.description}"`]
        : []),
      `Budget: ${actionsExecuted}/${MAX_ARTEMIS_ACTIONS} actions used`,
      `Current App: ${snap.packageName || "unknown"} | Activity: ${snap.activityName || "unknown"} | Screen: ${snap.width}x${snap.height}`,
      `Recent Action Trace:\n${historyLines.join("\n")}`,
      ...(stagnationNote ? [stagnationNote] : []),
      ...(expectationFeedback
        ? [`POST-ACTION EXPECTATION CHECK: ${expectationFeedback}`]
        : []),
      ...(validatorFeedback ? [`VALIDATOR FEEDBACK (MUST ADDRESS): ${validatorFeedback}`] : []),
      `Interactive & Labeled Elements (normalized [0..1000]):\n${formatArtemisElementsForPrompt(snap.elements)}`,
    ].join("\n\n");

    validatorFeedback = "";

    const llmRes = await decideStep({
      apiKey,
      systemPrompt: buildArtemisSystemPrompt({
        subgoal: activeSubgoal,
        risks: plan.risks,
        lessons: relevantLessons,
        retryReflection,
      }),
      userPrompt,
      ...(snap.hasScreenshot && snap.screenshotBase64
        ? { screenshotBase64: snap.screenshotBase64, screenshotMime: snap.screenshotMime }
        : {}),
      ctx,
    });

    const decision = parseArtemisDecision(llmRes.text);

    if (decision.action === "report_status") {
      const claimStatus = decision.params.status || "DONE";
      if (claimStatus === "DONE") {
        // Pre-filter with validateArtemisDoneClaim first
        const prefilter = validateArtemisDoneClaim(activeGoal, snap, trace, decision);
        if (!prefilter.accepted) {
          verifyFailuresForSubgoal += 1;
          const failReason = prefilter.reason || "Completion not verified on screen.";
          lastFailurePattern = failReason;
          lastMissingReason = failReason;
          triedStrategies.push(decision.phase2Plan || "claimed DONE prematurely");

          recordLesson({
            appPackage: snap.packageName || openedAppName,
            taskType,
            failurePattern: failReason,
            fixThatWorked: "",
            outcome: "failure_fix",
            now: now(),
          });

          trace.push({
            step: actionsExecuted,
            action: "validator_rejected_done",
            ok: false,
            detail: failReason,
            screenSig,
          });

          if (verifyFailuresForSubgoal >= maxVerifyAttempts) {
            return {
              status: "BLOCKED",
              spokenReply: buildHonestFailureReply({
                goal: originalGoal,
                taskType,
                trace,
                lastSnap: snap,
                openedAppName,
                missingReason: failReason,
              }),
              executedActions,
              stepsTaken: actionsExecuted,
              plan,
            };
          }

          validatorFeedback = failReason;
          retryReflection = buildRetryReflection({
            attempt: verifyFailuresForSubgoal,
            failedReason: failReason,
            triedStrategies,
            snap,
          });
          continue;
        }

        // Independent verification (programmatic WS-C checks OR skeptical verifier LLM)
        const deviceStateRes = await readDeviceStateSafely(bridge);
        const verifyOutcome = await verifyGoalCompletion({
          goal: activeGoal,
          subgoalDescription: activeSubgoal.description,
          successCriteria: activeSubgoal.successCriteria,
          initialActionType: initType,
          targetAppName: openedAppName,
          lastTypedText,
          baselineNextAlarmTriggerMs,
          snap,
          deviceState: deviceStateRes.snapshot,
          deviceStateSupported: deviceStateRes.supported,
          apiKey,
          ctx,
          ...(deps.verifyGoal ? { verifyWithLlm: deps.verifyGoal } : {}),
          allowUnmockedLlmFallback: !deps.decideStep,
        });

        if (!verifyOutcome.verified) {
          verifyFailuresForSubgoal += 1;
          const failReason =
            verifyOutcome.missing || "Independent verifier could not confirm completion.";
          lastFailurePattern = failReason;
          lastMissingReason = failReason;
          triedStrategies.push(decision.phase2Plan || verifyOutcome.method);

          recordLesson({
            appPackage: snap.packageName || openedAppName,
            taskType,
            failurePattern: failReason,
            fixThatWorked: "",
            outcome: "failure_fix",
            now: now(),
          });

          trace.push({
            step: actionsExecuted,
            action: "verifier_rejected_done",
            ok: false,
            detail: failReason,
            screenSig,
          });

          if (verifyFailuresForSubgoal >= maxVerifyAttempts) {
            return {
              status: "BLOCKED",
              spokenReply: buildHonestFailureReply({
                goal: originalGoal,
                taskType,
                trace,
                lastSnap: snap,
                openedAppName,
                missingReason: failReason,
              }),
              executedActions,
              stepsTaken: actionsExecuted,
              plan,
            };
          }

          validatorFeedback = failReason;
          retryReflection = buildRetryReflection({
            attempt: verifyFailuresForSubgoal,
            failedReason: failReason,
            triedStrategies,
            snap,
          });
          continue;
        }

        // Verified! Record winning strategy or fixThatWorked in lesson memory.
        const winningActionsSummary = trace
          .filter((t) => t.ok)
          .slice(-3)
          .map((t) => t.action)
          .join(" -> ");

        if (lastFailurePattern) {
          recordLesson({
            appPackage: snap.packageName || openedAppName,
            taskType,
            failurePattern: lastFailurePattern,
            fixThatWorked: winningActionsSummary || activeSubgoal.preferredStrategy,
            outcome: "failure_fix",
            now: now(),
          });
        } else {
          recordLesson({
            appPackage: snap.packageName || openedAppName,
            taskType,
            failurePattern: "",
            fixThatWorked: winningActionsSummary || activeSubgoal.preferredStrategy,
            outcome: "winning_strategy",
            now: now(),
          });
        }

        executedActions.push(
          `artemis_verified_${verifyOutcome.method}: ${verifyOutcome.evidence.slice(0, 80)}`
        );

        // Advance to next subgoal if multi-subgoal plan
        if (subgoalIndex + 1 < plan.subgoals.length) {
          subgoalIndex += 1;
          verifyFailuresForSubgoal = 0;
          lastFailurePattern = "";
          retryReflection = "";
          triedStrategies.length = 0;
          continue;
        }

        // Spoken reply generated strictly from verifier result — NEVER from actor claim!
        const finalSpokenReply =
          sanitizeForSpeech(verifyOutcome.spokenReply) ||
          sanitizeForSpeech(`Verified: ${verifyOutcome.evidence}.`);

        return {
          status: "DONE",
          spokenReply: finalSpokenReply,
          executedActions,
          stepsTaken: actionsExecuted,
          verificationEvidence: verifyOutcome.evidence,
          plan,
        };
      }

      // Actor explicitly reported BLOCKED or ASK_CLARIFICATION
      const evidence =
        decision.params.verificationEvidence?.trim() ||
        decision.phase3VerificationCheck.trim();
      const rawReply =
        decision.params.speechText?.trim() ||
        buildHonestFailureReply({
          goal: originalGoal,
          taskType,
          trace,
          lastSnap: snap,
          openedAppName,
          missingReason: evidence,
        });
      executedActions.push(
        `artemis_${claimStatus.toLowerCase()}${evidence ? `: ${evidence.slice(0, 80)}` : ""}`
      );
      return {
        status: claimStatus,
        spokenReply: sanitizeForSpeech(rawReply),
        executedActions,
        stepsTaken: actionsExecuted,
        ...(evidence ? { verificationEvidence: evidence } : {}),
        plan,
      };
    }

    // Physical action execution
    actionsExecuted += 1;
    lastActionWasPhysical = true;
    let actionOk = false;
    let actionDetail = "";
    let actionLabel: string = decision.action;

    switch (decision.action) {
      case "tap":
      case "long_press": {
        const longPress = decision.action === "long_press";
        const tapRes = await bridge.artemisTap({
          ...(typeof decision.params.index === "number" ? { index: decision.params.index } : {}),
          ...(typeof decision.params.xNorm === "number" ? { xNorm: decision.params.xNorm } : {}),
          ...(typeof decision.params.yNorm === "number" ? { yNorm: decision.params.yNorm } : {}),
          longPress,
        });
        actionOk = tapRes.success;
        actionLabel =
          typeof decision.params.index === "number"
            ? `${longPress ? "long_press" : "tap"}:[${decision.params.index}]`
            : `${longPress ? "long_press" : "tap"}:(${decision.params.xNorm ?? "?"},${decision.params.yNorm ?? "?"})`;
        actionDetail = actionOk
          ? `Tapped via ${tapRes.method || "gesture"} at (${tapRes.xPx ?? "?"},${tapRes.yPx ?? "?"})`
          : tapRes.error || "Tap failed";
        break;
      }
      case "type_text": {
        const txt = String(decision.params.text || "");
        if (txt) lastTypedText = txt;
        const typeRes = await bridge.artemisTypeText({
          text: txt,
          ...(typeof decision.params.xNorm === "number" ? { xNorm: decision.params.xNorm } : {}),
          ...(typeof decision.params.yNorm === "number" ? { yNorm: decision.params.yNorm } : {}),
          ...(typeof decision.params.append === "boolean" ? { append: decision.params.append } : {}),
          submit: decision.params.submit !== false,
        });
        actionOk = typeRes.success;
        actionLabel = `type_text:"${txt.slice(0, 32)}" submit=${typeRes.submitted ?? (decision.params.submit !== false)}`;
        actionDetail = actionOk
          ? `Entered ${typeRes.textLength ?? txt.length} chars`
          : typeRes.error || "Type text failed";
        break;
      }
      case "swipe": {
        const dir = decision.params.direction || "up";
        const swipeRes = await bridge.artemisSwipe({ direction: dir, durationMs: 360 });
        actionOk = swipeRes.success;
        actionLabel = `swipe:${dir}`;
        actionDetail = actionOk ? `Swiped ${dir}` : swipeRes.error || "Swipe failed";
        break;
      }
      case "open_app": {
        const appName = String(decision.params.appName || "").trim();
        if (appName) openedAppName = appName;
        const openRes = await bridge.openApp(appName);
        actionOk = openRes.success;
        actionLabel = `open_app:${openRes.appName || appName}`;
        actionDetail = actionOk
          ? `Opened ${openRes.appName || appName}`
          : openRes.error || `App "${appName}" failed to open`;
        break;
      }
      case "back":
      case "home":
      case "recents": {
        const navName: ArtemisGlobalActionName = decision.action;
        const navRes = await bridge.artemisGlobalAction(navName);
        actionOk = navRes.success;
        actionLabel = `global:${navName}`;
        actionDetail = actionOk ? `Pressed ${navName}` : navRes.error || `Global ${navName} failed`;
        break;
      }
      case "wait": {
        const waitMs = Math.max(250, Math.min(2500, decision.params.ms ?? 750));
        await sleep(waitMs);
        actionOk = true;
        actionLabel = `wait:${waitMs}ms`;
        actionDetail = `Waited ${waitMs}ms`;
        break;
      }
    }

    const expectedResult = decision.expectedResult?.trim() || decision.phase2Plan.trim();
    if (expectedResult && decision.action !== "wait") {
      pendingExpectation = {
        actionLabel,
        expectedResult,
        prevScreenSig: screenSig,
        prevPackage: snap.packageName || "",
      };
    }

    executedActions.push(`${actionLabel}${actionOk ? "" : " (failed)"}`);
    trace.push({
      step: actionsExecuted,
      action: actionLabel,
      ok: actionOk,
      detail: actionDetail,
      screenSig,
      ...(expectedResult ? { expectedResult } : {}),
    });

    if (decision.action !== "wait") {
      await bridge.waitForScreenSettle(undefined, actionOk ? 750 : 350);
    }
  }

  return {
    status: "BLOCKED",
    spokenReply: buildHonestFailureReply({
      goal: originalGoal,
      taskType,
      trace,
      lastSnap,
      openedAppName,
      missingReason: lastMissingReason || "action budget reached",
    }),
    executedActions,
    stepsTaken: actionsExecuted,
    plan,
  };
}
