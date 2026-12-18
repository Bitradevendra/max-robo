import type { ArtemisElement, ArtemisSnapshotResult } from "../mobile-harness/mobile-partner-bridge.js";
import {
  callArtemisVerifierJson,
  sanitizeForSpeech,
  type GeminiContextSnapshot,
} from "../services/gemini-voice-client.js";
import type { LessonTaskType } from "./lesson-memory.js";

export interface MediaSessionInfoLike {
  readonly packageName: string;
  readonly package?: string;
  readonly playbackState: "PLAYING" | "PAUSED" | "STOPPED" | "BUFFERING" | "NONE" | "OTHER" | string;
  readonly title: string;
  readonly artist?: string;
  readonly positionMs?: number;
}

export interface DeviceStateSnapshotLike {
  readonly packageName?: string;
  readonly foregroundPackage?: string;
  readonly activityName?: string;
  readonly foregroundActivity?: string;
  readonly mediaSessions?: readonly MediaSessionInfoLike[];
  readonly mediaSessionsAvailable?: boolean;
  readonly torchEnabled?: boolean;
  readonly torchOn?: boolean | null;
  readonly ringerMode?: "NORMAL" | "VIBRATE" | "SILENT" | string;
  readonly nextAlarmTriggerMs?: number | null;
  readonly isMusicActive?: boolean;
}

export type VerifierLlmFn = (opts: {
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
  screenshotBase64?: string;
  screenshotMime?: string;
  ctx: GeminiContextSnapshot;
}) => Promise<{ text: string; modelUsed: string; usedScreenshot: boolean }>;

export interface VerificationRequest {
  readonly goal: string;
  readonly subgoalDescription?: string;
  readonly successCriteria?: string;
  readonly initialActionType?: string;
  readonly targetAppName?: string;
  readonly lastTypedText?: string;
  readonly baselineNextAlarmTriggerMs?: number | null;
  readonly snap: ArtemisSnapshotResult;
  readonly deviceState: DeviceStateSnapshotLike | null;
  readonly deviceStateSupported: boolean;
  readonly apiKey: string;
  readonly ctx: GeminiContextSnapshot;
  readonly verifyWithLlm?: VerifierLlmFn;
  readonly allowUnmockedLlmFallback?: boolean;
}

export interface VerificationOutcome {
  readonly verified: boolean;
  readonly method:
    | "programmatic_media_session"
    | "programmatic_player_controls"
    | "programmatic_open_app"
    | "programmatic_toggle"
    | "programmatic_message"
    | "programmatic_alarm_timer"
    | "llm_verifier";
  readonly evidence: string;
  readonly missing: string;
  readonly spokenReply: string;
  readonly actualTitle?: string;
  readonly taskType: LessonTaskType;
}

const STRICT_PLAYER_RESOURCE_IDS = [
  "watch_player",
  "player_view",
  "player_fragment",
  "player_control_play_pause_replay_button",
  "player_control",
  "exo_pause",
  "exo_progress",
  "time_bar",
  "scrubber",
  "mini_player",
  "playback_speed",
  "pause_button",
  "player_seek_bar",
  "play_pause_button",
  "now_playing_bar",
  "video_player",
];

const EXACT_PLAYER_CONTROL_LABELS = new Set([
  "pause video",
  "pause",
  "pause playback",
  "pause song",
  "pause track",
  "play/pause",
  "video player",
  "seek bar",
  "video progress",
  "player scrubber",
  "minimize player",
  "enter fullscreen",
  "exit fullscreen",
]);

const KNOWN_APP_PACKAGE_HINTS: ReadonlyArray<[RegExp, string[]]> = [
  [/\byoutube\s+music\b/i, ["youtube.music", "apps.youtube.music"]],
  [/\byoutube\b/i, ["youtube"]],
  [/\bspotify\b/i, ["spotify"]],
  [/\bwhatsapp\b/i, ["whatsapp"]],
  [/\btelegram\b/i, ["telegram"]],
  [/\bchrome\b/i, ["chrome"]],
  [/\bsettings\b/i, ["settings"]],
  [/\bgmail\b/i, ["android.gm", "gmail"]],
  [/\bmaps\b/i, ["maps"]],
  [/\binstagram\b/i, ["instagram"]],
  [/\bclock\b/i, ["deskclock", "clock"]],
  [/\bcamera\b/i, ["camera"]],
  [/\bcalculator\b/i, ["calculator"]],
  [/\bmessages\b/i, ["messaging", "mms"]],
];

export function extractMediaQueryTokens(goal: string): string[] {
  const match = goal
    .toLowerCase()
    .replace(/[?.!,]/g, " ")
    .match(/(?:play|watch|stream|listen(?:\s+to)?)\s+(.+)/i);
  if (!match?.[1]) return [];
  const query = match[1]
    .replace(/\s+(?:on|in|using)\s+(?:youtube(?:\s+music)?|spotify|music)\s*$/i, "")
    .trim();
  const ignored = new Set(["the", "a", "an", "latest", "newest", "recent", "video", "song"]);
  return query
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9]/g, ""))
    .filter((token) => token.length >= 2 && !ignored.has(token));
}

export function extractMediaQueryDisplay(goal: string): string {
  const match = goal
    .trim()
    .match(/(?:play|watch|stream|listen(?:\s+to)?)\s+(.+)/i);
  if (!match?.[1]) return goal.trim();
  return match[1]
    .replace(/\s+(?:on|in|using)\s+(?:youtube(?:\s+music)?|spotify|music)\s*$/i, "")
    .replace(/[?.!]+$/, "")
    .trim();
}

export function fuzzyTokenMatchScore(candidateText: string, queryTokens: readonly string[]): number {
  if (queryTokens.length === 0) return 1;
  const normalized = candidateText
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return 0;
  const wordSet = new Set(normalized.split(" "));
  let matched = 0;
  for (const token of queryTokens) {
    if (wordSet.has(token) || (token.length >= 3 && normalized.includes(token))) {
      matched++;
    }
  }
  return matched / queryTokens.length;
}

export function inferVerifierTaskType(goal: string, initialActionType?: string): LessonTaskType {
  const clean = goal.trim();
  const action = (initialActionType || "").toUpperCase();

  if (
    action === "PLAY_MEDIA" ||
    (/\b(?:play|watch|stream|listen\s+to)\s+\S+/i.test(clean) &&
      !/^(?:please\s+)?(?:pause|stop|resume|next|previous|mute)\b/i.test(clean))
  ) {
    return "media";
  }
  if (
    action === "SEND_WHATSAPP" ||
    /\b(?:send\s+(?:a\s+)?(?:message|text|reply|dm)|(?:message|text|whatsapp)\s+\S+(?:\s+on\s+whatsapp)?\s+(?:saying|that)\b|whatsapp\s+message\s+to)\b/i.test(
      clean
    )
  ) {
    return "message";
  }
  if (/\b(?:turn\s+(?:on|off)|enable|disable|toggle)\b/i.test(clean)) {
    return "toggle";
  }
  if (/\b(?:alarm|timer|wake\s+me\s+up|remind\s+me\s+in)\b/i.test(clean)) {
    return "alarm_timer";
  }
  if (
    (action === "OPEN_APP" && !/\band\b|\bthen\b/i.test(clean)) ||
    /^(?:open|launch|start)\s+[a-z0-9\s]{2,30}$/i.test(clean)
  ) {
    return "open_app";
  }
  if (action === "NAVIGATE" || /\b(?:navigate|directions)\s+to\b/i.test(clean)) {
    return "navigation";
  }
  return "general";
}

function isInteractiveControlElement(el: ArtemisElement): boolean {
  if (el.clickable) return true;
  const cls = (el.class || "").toLowerCase();
  return (
    cls.includes("button") ||
    cls.includes("imageview") ||
    cls.includes("imagebutton") ||
    cls.includes("seekbar")
  );
}

/**
 * Strictly detects active media player UI controls via resource-id or exact control button labels.
 * Video titles or descriptions containing substrings like "pause" NEVER trigger this.
 */
export function inspectMediaPlayerElements(snap: ArtemisSnapshotResult): {
  hasStrictPlayer: boolean;
  signals: string[];
  extractedTitle: string;
} {
  const signals: string[] = [];
  let titleCandidate = "";

  for (const el of snap.elements) {
    if (el["visible-to-user"] === false) continue;
    const rawResId = (el["resource-id"] || "").toLowerCase();
    const shortResId = rawResId.includes(":id/") ? rawResId.split(":id/").pop() || rawResId : rawResId;

    for (const sig of STRICT_PLAYER_RESOURCE_IDS) {
      if (shortResId === sig || shortResId.includes(sig)) {
        if (!signals.includes(`id:${shortResId}`)) {
          signals.push(`id:${shortResId}`);
        }
      }
    }

    const desc = (el["content-desc"] || "").trim().toLowerCase();
    const text = (el.text || "").trim().toLowerCase();
    if (isInteractiveControlElement(el)) {
      if (EXACT_PLAYER_CONTROL_LABELS.has(desc)) {
        signals.push(`desc:${desc}`);
      } else if (EXACT_PLAYER_CONTROL_LABELS.has(text)) {
        signals.push(`text:${text}`);
      }
    }

    if (
      !el.editable &&
      /(?:^|[:_/])(?:title|video_title|track_title|song_title|player_title|media_title)$/i.test(
        shortResId
      )
    ) {
      const candidate = (el.text || el["content-desc"] || "").trim();
      if (candidate && !titleCandidate) {
        titleCandidate = candidate;
      }
    }
  }

  const isWatchActivity = /(?:WatchWhileActivity|PlayerActivity|NowPlayingActivity)/i.test(
    snap.activityName || ""
  );
  if (isWatchActivity && signals.length > 0) {
    signals.push(`activity:${snap.activityName}`);
  }

  return {
    hasStrictPlayer: signals.length > 0,
    signals,
    extractedTitle: titleCandidate,
  };
}

function collectNonSearchScreenText(snap: ArtemisSnapshotResult): string {
  return snap.elements
    .filter((el) => {
      if (el["visible-to-user"] === false) return false;
      const resId = (el["resource-id"] || "").toLowerCase();
      if (el.editable || resId.includes("search_edit_text") || resId.includes("search_box")) {
        return false;
      }
      return true;
    })
    .map((el) => `${el.text || ""} ${el["content-desc"] || ""}`)
    .join(" ");
}

function verifyMediaProgrammatically(req: VerificationRequest): VerificationOutcome {
  const tokens = extractMediaQueryTokens(req.goal);
  const sessions = req.deviceState?.mediaSessions ?? [];

  for (const session of sessions) {
    if (String(session.playbackState || "").toUpperCase() !== "PLAYING") continue;
    const sessionText = `${session.title || ""} ${session.artist || ""}`.trim();
    const matchScore = fuzzyTokenMatchScore(sessionText, tokens);
    if (matchScore >= 0.5) {
      const actualTitle = (session.title || "").trim() || extractMediaQueryDisplay(req.goal);
      const pkg = session.packageName || session.package || req.snap.packageName || "media app";
      return {
        verified: true,
        method: "programmatic_media_session",
        evidence: `MediaSession PLAYING: "${actualTitle}" on ${pkg}`,
        missing: "",
        actualTitle,
        spokenReply: sanitizeForSpeech(`Playing ${actualTitle}.`),
        taskType: "media",
      };
    }
  }

  const playerInfo = inspectMediaPlayerElements(req.snap);
  if (playerInfo.hasStrictPlayer) {
    if (req.deviceStateSupported && req.deviceState && req.deviceState.isMusicActive === false) {
      return {
        verified: false,
        method: "programmatic_player_controls",
        evidence: playerInfo.signals.join(", "),
        missing: "Watch player controls are visible, but audio is not playing yet (isMusicActive is false).",
        spokenReply: "",
        taskType: "media",
      };
    }

    const screenText = playerInfo.extractedTitle || collectNonSearchScreenText(req.snap);
    const matchScore = fuzzyTokenMatchScore(screenText, tokens);
    if (matchScore >= 0.5) {
      const actualTitle = playerInfo.extractedTitle || extractMediaQueryDisplay(req.goal);
      return {
        verified: true,
        method: "programmatic_player_controls",
        evidence: `Active player verified (${playerInfo.signals.slice(0, 3).join(", ")}) for "${actualTitle}"`,
        missing: "",
        actualTitle,
        spokenReply: sanitizeForSpeech(`Playing ${actualTitle}.`),
        taskType: "media",
      };
    }

    return {
      verified: false,
      method: "programmatic_player_controls",
      evidence: playerInfo.signals.join(", "),
      missing: `Player controls visible, but playing title does not match "${tokens.join(" ")}".`,
      spokenReply: "",
      taskType: "media",
    };
  }

  return {
    verified: false,
    method: "programmatic_media_session",
    evidence: "",
    missing: `No PLAYING MediaSession or strict player controls found on ${req.snap.packageName || "current screen"}.`,
    spokenReply: "",
    taskType: "media",
  };
}

function extractTargetAppHint(goal: string, explicitAppName?: string): { label: string; hints: string[] } {
  const raw = (explicitAppName || "").trim() ||
    (goal.match(/(?:open|launch|start)\s+([a-z0-9\s._-]+)/i)?.[1] || "").trim();
  const cleanLabel = raw.replace(/\s+(?:app|on\s+my\s+phone)\s*$/i, "").trim();
  for (const [regex, hints] of KNOWN_APP_PACKAGE_HINTS) {
    if (regex.test(cleanLabel) || regex.test(goal)) {
      return { label: cleanLabel || hints[0]!, hints };
    }
  }
  const slug = cleanLabel.toLowerCase().replace(/[^a-z0-9]/g, "");
  return { label: cleanLabel, hints: slug ? [slug] : [] };
}

function verifyOpenAppProgrammatically(req: VerificationRequest): VerificationOutcome {
  const { label, hints } = extractTargetAppHint(req.goal, req.targetAppName);
  const fgPkg = (
    req.deviceState?.foregroundPackage ||
    req.deviceState?.packageName ||
    req.snap.packageName ||
    ""
  )
    .trim()
    .toLowerCase();

  const isLauncherOrSelf =
    !fgPkg ||
    fgPkg.includes("launcher") ||
    fgPkg === "com.petbot.companion";

  const matched =
    !isLauncherOrSelf &&
    hints.length > 0 &&
    hints.some((hint) => fgPkg.includes(hint));

  if (matched) {
    return {
      verified: true,
      method: "programmatic_open_app",
      evidence: `Foreground package is ${fgPkg}`,
      missing: "",
      spokenReply: sanitizeForSpeech(`Opened ${label || fgPkg}.`),
      taskType: "open_app",
    };
  }

  return {
    verified: false,
    method: "programmatic_open_app",
    evidence: fgPkg ? `Foreground package: ${fgPkg}` : "",
    missing: `Expected "${label || "target app"}" in foreground, but saw "${fgPkg || "unknown"}".`,
    spokenReply: "",
    taskType: "open_app",
  };
}

function verifyToggleProgrammatically(req: VerificationRequest): VerificationOutcome | null {
  const goalLower = req.goal.toLowerCase();
  const requestedOn =
    /\b(?:turn\s+on|enable|activate|switch\s+on)\b/i.test(goalLower) &&
    !/\b(?:turn\s+off|disable|deactivate|switch\s+off)\b/i.test(goalLower);
  const requestedOff = /\b(?:turn\s+off|disable|deactivate|switch\s+off)\b/i.test(goalLower);
  if (!requestedOn && !requestedOff) return null;
  const expectedState = requestedOn;

  const torchState = req.deviceState?.torchOn ?? req.deviceState?.torchEnabled;
  if (/\b(?:torch|flashlight)\b/i.test(goalLower) && typeof torchState === "boolean") {
    const ok = torchState === expectedState;
    return {
      verified: ok,
      method: "programmatic_toggle",
      evidence: `torchOn=${torchState}`,
      missing: ok ? "" : `Flashlight is ${torchState ? "ON" : "OFF"}, expected ${expectedState ? "ON" : "OFF"}.`,
      spokenReply: ok ? sanitizeForSpeech(`Turned ${expectedState ? "on" : "off"} flashlight.`) : "",
      taskType: "toggle",
    };
  }

  const targetTokens = goalLower
    .replace(/\b(?:turn|switch|toggle|enable|disable|activate|deactivate|on|off|the|my|please)\b/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const checkableElements = req.snap.elements.filter(
    (el) =>
      el["visible-to-user"] !== false &&
      (el.checkable || /(?:switch|checkbox|togglebutton)/i.test(el.class))
  );

  if (checkableElements.length === 0) {
    return null;
  }

  // Match either direct label on the switch OR sibling label in the same horizontal row.
  let bestToggle: { el: ArtemisElement; label: string; score: number } | null = null;
  for (const sw of checkableElements) {
    const ownText = `${sw.text || ""} ${sw["content-desc"] || ""} ${sw["resource-id"] || ""}`;
    let rowText = ownText;
    if (fuzzyTokenMatchScore(ownText, targetTokens) < 0.5) {
      const siblings = req.snap.elements.filter(
        (other) =>
          other.index !== sw.index &&
          other["visible-to-user"] !== false &&
          Math.abs(other.centerY - sw.centerY) <= 100
      );
      rowText = `${ownText} ${siblings.map((s) => `${s.text || ""} ${s["content-desc"] || ""}`).join(" ")}`;
    }
    const score = fuzzyTokenMatchScore(rowText, targetTokens);
    if (score >= 0.5 && (!bestToggle || score > bestToggle.score)) {
      bestToggle = { el: sw, label: rowText.replace(/\s+/g, " ").trim().slice(0, 60), score };
    }
  }

  if (!bestToggle) {
    return {
      verified: false,
      method: "programmatic_toggle",
      evidence: "",
      missing: `Could not find a toggle matching "${targetTokens.join(" ")}" on screen.`,
      spokenReply: "",
      taskType: "toggle",
    };
  }

  const ok = bestToggle.el.checked === expectedState;
  return {
    verified: ok,
    method: "programmatic_toggle",
    evidence: `"${bestToggle.label}" checked=${bestToggle.el.checked}`,
    missing: ok
      ? ""
      : `Toggle "${bestToggle.label}" is ${bestToggle.el.checked ? "ON" : "OFF"}, expected ${expectedState ? "ON" : "OFF"}.`,
    spokenReply: ok
      ? sanitizeForSpeech(`Turned ${expectedState ? "on" : "off"} ${targetTokens.join(" ") || "the setting"}.`)
      : "",
    taskType: "toggle",
  };
}

function extractMessagePayload(goal: string, lastTypedText?: string): string {
  if (lastTypedText && lastTypedText.trim()) return lastTypedText.trim();
  const sayingMatch = goal.match(/\b(?:saying|that\s+says?)\s+["']?(.+?)["']?$/i);
  if (sayingMatch?.[1]) return sayingMatch[1].trim();
  const quotedMatch = goal.match(/["']([^"']{2,160})["']/);
  if (quotedMatch?.[1]) return quotedMatch[1].trim();
  const sendToMatch = goal.match(/\b(?:send|text|message|dm)\s+(.+?)\s+to\s+\S+/i);
  if (sendToMatch?.[1]) return sendToMatch[1].trim();
  return "";
}

function verifyMessageProgrammatically(req: VerificationRequest): VerificationOutcome {
  const payload = extractMessagePayload(req.goal, req.lastTypedText);
  const payloadLower = payload.toLowerCase();
  const payloadTokens = payloadLower
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);

  const editBoxes = req.snap.elements.filter(
    (el) =>
      el["visible-to-user"] !== false &&
      (el.editable || /EditText/i.test(el.class))
  );
  const inputStillHasDraft = editBoxes.some((box) => {
    const txt = (box.text || "").trim();
    const hint = (box.hint || box["content-desc"] || "").trim();
    if (!txt) return false;
    if (hint && txt.toLowerCase() === hint.toLowerCase()) return false;
    if (/^(?:type a message|message|text message|enter message|write a message)$/i.test(txt)) {
      return false;
    }
    if (!payloadLower) return txt.length > 0;
    return (
      txt.toLowerCase().includes(payloadLower) ||
      fuzzyTokenMatchScore(txt, payloadTokens) >= 0.7
    );
  });

  const feedElements = req.snap.elements.filter(
    (el) =>
      el["visible-to-user"] !== false &&
      !el.editable &&
      !/EditText/i.test(el.class)
  );
  const matchedFeedEl = feedElements.find((el) => {
    const txt = (el.text || "").trim();
    if (!txt) return false;
    if (!payloadLower) return false;
    return (
      txt.toLowerCase().includes(payloadLower) ||
      fuzzyTokenMatchScore(txt, payloadTokens) >= 0.75
    );
  });

  if (matchedFeedEl && !inputStillHasDraft) {
    return {
      verified: true,
      method: "programmatic_message",
      evidence: `Chat feed contains "${matchedFeedEl.text}" and input box is cleared`,
      missing: "",
      spokenReply: sanitizeForSpeech(`Sent message: ${matchedFeedEl.text}.`),
      taskType: "message",
    };
  }

  return {
    verified: false,
    method: "programmatic_message",
    evidence: inputStillHasDraft ? "Draft text still present in input box" : "",
    missing: inputStillHasDraft
      ? "Message text is still inside the input box and has not been sent."
      : `Sent message${payload ? ` "${payload}"` : ""} is not visible in the chat feed yet.`,
    spokenReply: "",
    taskType: "message",
  };
}

function verifyAlarmTimerProgrammatically(req: VerificationRequest): VerificationOutcome {
  const currentAlarm = req.deviceState?.nextAlarmTriggerMs ?? null;
  if (
    currentAlarm !== null &&
    currentAlarm !== undefined &&
    currentAlarm !== (req.baselineNextAlarmTriggerMs ?? null)
  ) {
    return {
      verified: true,
      method: "programmatic_alarm_timer",
      evidence: `nextAlarmTriggerMs changed to ${currentAlarm}`,
      missing: "",
      spokenReply: sanitizeForSpeech("Alarm confirmed set on your phone."),
      taskType: "alarm_timer",
    };
  }

  const activeTimerEl = req.snap.elements.find((el) => {
    if (el["visible-to-user"] === false) return false;
    const combined = `${el.text || ""} ${el["content-desc"] || ""} ${el["resource-id"] || ""}`;
    if (el.checkable && el.checked && /alarm/i.test(req.goal)) return true;
    return /\b(?:pause|stop|reset|remaining|alarm set|ring in)\b/i.test(combined);
  });

  if (activeTimerEl) {
    const label = (activeTimerEl.text || activeTimerEl["content-desc"] || "Active timer/alarm").trim();
    return {
      verified: true,
      method: "programmatic_alarm_timer",
      evidence: `Confirmed on screen: "${label}"`,
      missing: "",
      spokenReply: sanitizeForSpeech(`Confirmed: ${label}.`),
      taskType: "alarm_timer",
    };
  }

  return {
    verified: false,
    method: "programmatic_alarm_timer",
    evidence: "",
    missing: "Neither nextAlarmTriggerMs change nor active timer/alarm confirmation was observed.",
    spokenReply: "",
    taskType: "alarm_timer",
  };
}

function parseSkepticalVerifierResponse(rawText: string): {
  verified: boolean;
  evidence: string;
  missing: string;
  spokenReply: string;
} {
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
    const verified = parsed["verified"] === true;
    const evidence = String(parsed["evidence"] || "").trim();
    const missing = String(parsed["missing"] || "").trim();
    const spokenReply = String(parsed["spokenReply"] || "").trim();
    return {
      verified: verified && evidence.length > 0,
      evidence,
      missing: missing || (verified ? "" : "Verifier did not find concrete completion proof."),
      spokenReply,
    };
  } catch {
    return {
      verified: false,
      evidence: "",
      missing: "Verifier returned unparseable output; failing closed.",
      spokenReply: "",
    };
  }
}

function formatElementsSummary(elements: readonly ArtemisElement[]): string {
  return elements
    .filter((el) => el["visible-to-user"] !== false)
    .slice(0, 50)
    .map((el) => {
      const id = (el["resource-id"] || "").split(":id/").pop() || "";
      const txt = (el.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const desc = (el["content-desc"] || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const flags = [
        el.clickable ? "click" : "",
        el.editable ? "edit" : "",
        el.checked ? "checked" : "",
      ].filter(Boolean);
      return `[${el.index}] ${txt ? `text="${txt}"` : ""} ${desc ? `desc="${desc}"` : ""} ${id ? `id="${id}"` : ""} ${flags.length ? `(${flags.join(",")})` : ""}`.trim();
    })
    .join("\n");
}

/**
 * Independent goal verifier.
 * Runs deterministic programmatic checks first by task type using WS-C device state
 * and strict accessibility signals; falls back to a separate skeptical VLM call when needed.
 */
export async function verifyGoalCompletion(
  req: VerificationRequest
): Promise<VerificationOutcome> {
  const taskType = inferVerifierTaskType(req.goal, req.initialActionType);

  if (taskType === "media") {
    return verifyMediaProgrammatically(req);
  }
  if (taskType === "open_app") {
    return verifyOpenAppProgrammatically(req);
  }
  if (taskType === "toggle") {
    const toggleRes = verifyToggleProgrammatically(req);
    if (toggleRes) return toggleRes;
  }
  if (taskType === "message") {
    return verifyMessageProgrammatically(req);
  }
  if (taskType === "alarm_timer") {
    return verifyAlarmTimerProgrammatically(req);
  }

  // (b) Separate skeptical LLM verifier call with fresh screenshot + elements
  if (!req.verifyWithLlm && req.allowUnmockedLlmFallback === false) {
    return {
      verified: false,
      method: "llm_verifier",
      evidence: "",
      missing: "No programmatic check matched and no verifier LLM is available.",
      spokenReply: "",
      taskType,
    };
  }

  const verifyCall: VerifierLlmFn =
    req.verifyWithLlm ?? ((o) => callArtemisVerifierJson({ ...o, ctx: req.ctx }));

  const systemPrompt = [
    "You are an independent, skeptical verification judge for an Android phone controller.",
    "NEVER trust what the actor agent claimed it did. Judge ONLY from the attached screenshot, UI element list, and device state snapshot.",
    "Search bars, home screens, loading spinners, or half-typed drafts are NOT completion.",
    'Respond ONLY with valid JSON: {"verified":boolean,"evidence":"quoted exact on-screen text or state","missing":"what is missing if false","spokenReply":"concise factual reply based strictly on evidence"}',
  ].join("\n");

  const userPrompt = [
    `User Goal: "${req.goal}"`,
    ...(req.subgoalDescription ? [`Subgoal: "${req.subgoalDescription}"`] : []),
    ...(req.successCriteria ? [`Success Criteria: "${req.successCriteria}"`] : []),
    `Foreground: ${req.snap.packageName || "unknown"} / ${req.snap.activityName || "unknown"}`,
    ...(req.deviceState
      ? [
          `Device State: isMusicActive=${String(req.deviceState.isMusicActive)}, torchEnabled=${String(req.deviceState.torchEnabled)}, ringerMode=${String(req.deviceState.ringerMode)}, mediaSessions=${JSON.stringify(req.deviceState.mediaSessions ?? [])}`,
        ]
      : []),
    `Visible UI Elements:\n${formatElementsSummary(req.snap.elements)}`,
  ].join("\n\n");

  try {
    const res = await verifyCall({
      apiKey: req.apiKey,
      systemPrompt,
      userPrompt,
      ...(req.snap.hasScreenshot && req.snap.screenshotBase64
        ? { screenshotBase64: req.snap.screenshotBase64, screenshotMime: req.snap.screenshotMime }
        : {}),
      ctx: req.ctx,
    });
    const parsed = parseSkepticalVerifierResponse(res.text);
    const reply = parsed.verified
      ? sanitizeForSpeech(parsed.spokenReply || `Verified: ${parsed.evidence}.`)
      : "";
    return {
      verified: parsed.verified,
      method: "llm_verifier",
      evidence: parsed.evidence,
      missing: parsed.missing,
      spokenReply: reply,
      taskType,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Verifier call failed";
    return {
      verified: false,
      method: "llm_verifier",
      evidence: "",
      missing: `Independent verifier could not confirm completion (${msg}).`,
      spokenReply: "",
      taskType,
    };
  }
}
