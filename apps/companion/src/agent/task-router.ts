import type {
  GeminiTargetDevice,
  GeminiTargetedTask,
  GeminiVoiceAction,
  GeminiVoiceTurnResponse,
} from "../services/gemini-voice-client.js";

export type TaskTier = "T0" | "T1" | "T2" | "T3" | "CHAT" | "CLARIFY";

export type T0IntentKind =
  | "TORCH"
  | "RINGER"
  | "ALARM"
  | "TIMER"
  | "CALL"
  | "NAVIGATE"
  | "MEDIA_CONTROL"
  | "VOLUME"
  | "OPEN_APP"
  | "CREATE_CALENDAR"
  | "READ_NOTIFICATIONS"
  | "REPLY_NOTIFICATION"
  | "ROBOT_HABIT"
  | "ROBOT_NOTE"
  | "ROBOT_WIDGET"
  | "RUN_AUTOMATION";

export type T1FastPathKind =
  | "PLAY_MEDIA"
  | "SEARCH_WEB"
  | "OPEN_APP_TAB"
  | "SEND_WHATSAPP";

export type VerifySignal =
  | "TORCH"
  | "RINGER"
  | "ALARM"
  | "MEDIA_SESSION"
  | "FOREGROUND_APP"
  | "NONE";

export interface TaskPlan {
  kind:
    | "DIRECT_INTENT"
    | "FAST_PATH"
    | "ARTEMIS_AGENT"
    | "DESKTOP_DELEGATE"
    | "CROSS_DEVICE"
    | "CHAT_REPLY"
    | "ASK_CLARIFICATION";
  targetDevice: GeminiTargetDevice;
  intentKind?: T0IntentKind;
  fastPathKind?: T1FastPathKind;
  action?: GeminiVoiceAction;
  subtasks?: GeminiTargetedTask[];
  query?: string;
  app?: string;
  sortByLatest?: boolean;
  tabName?: string;
  recipient?: string;
  messageText?: string;
  question?: string;
  missingSlots?: string[];
  replyText?: string;
  volumeAction?: { direction: "up" | "down" | "set"; level?: number };
  verifySignal: VerifySignal;
}

export interface TaskClassification {
  tier: TaskTier;
  plan: TaskPlan;
  reason: string;
}

const LATEST_CUE_RE = /\b(?:latest|newest|new|today(?:'s)?|recent(?:ly)?)\b/i;

export const DESKTOP_CUE_RE =
  /\b(?:on\s+(?:my\s+)?(?:pc|computer|laptop|desktop|windows)|pc\s+script|organize\s+downloads|clean\s+downloads|downloads\s+folder|desktop\s+(?:folder|files|screenshot)|windows\s+app|powershell|terminal|command\s+prompt|cmd\b|vs\s?code|vscode|notepad|task\s+manager|processes|cpu\s+usage|ram\s+usage|memory\s+usage|disk\s+space|chrome\s+on\s+pc|chrome\s+tabs|list\s+files|docker|kubectl|kubernetes|pytest|pnpm|npm|cargo|pip\b|git\s+(?:status|commit|push|pull|diff|branch|clone|log)|python\s+script|(?:create|write|edit|run)\s+(?:a\s+)?(?:python|node|shell|powershell)?\s*script)\b/i;

const EXPLICIT_PHONE_ONLY_RE =
  /\bon\s+(?:my\s+)?(?:phone|android|mobile)\b/i;

const DESKTOP_WORD_ACTION_RE =
  /\b(?:pc|laptop|computer|desktop)\b/i;

const PAYMENT_CUE_RE =
  /\b(?:pay\s+(?:for\s+)?|\$\s*\d+|\d+\s*(?:dollars|bucks|usd|inr|rupees)|transfer\s+(?:money|funds|\$?\d+)|send\s+(?:money|\$?\d+)|venmo|paypal|upi|wire\s+money|checkout|purchase|buy\s+(?:me|a|the|some))\b/i;

const INTERACTIVE_PHONE_GOAL_RE =
  /\b(?:like|comment|subscribe|follow|book|order|dm|post|share|scroll|swipe|toggle|enable|disable|download|upload|select|tap|click|check\s+(?:my\s+)?(?:gmail|email|messages|whatsapp|instagram|uber)|change\s+(?:my\s+)?(?:wi-?fi|bluetooth|settings|wallpaper)|open\s+[^\n]+\s+and\s+)\b/i;

/**
 * Strips leading wake-word and polite request wrappers so slot extraction
 * and intent classification stay consistent across typed and spoken turns.
 */
function normalizeGoalText(goal: string): string {
  return (goal || "")
    .trim()
    .replace(/^(?:hey|hi|hello)\s+lobo\s*,?\s*/i, "")
    .replace(/^(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^(?:please\s+)/i, "")
    .replace(/[?.!]+$/g, "")
    .trim();
}

export function hasSortByLatestCue(goal: string): boolean {
  return LATEST_CUE_RE.test(goal || "");
}

function stripLatestFillerFromQuery(query: string): string {
  const stripped = query
    .replace(/\b(?:the\s+)?(?:latest|newest|most\s+recent|today(?:'s)?|recent)\s+(?:video|videos|episode|episodes|highlights|news|song|songs)?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length >= 2 ? stripped : query.trim();
}

function parseAlarmParams(clean: string): { hour: number; minutes: number; hasExplicitTime: boolean } {
  const tm = clean.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!tm) {
    return { hour: 7, minutes: 0, hasExplicitTime: false };
  }
  let hour = parseInt(tm[1]!, 10);
  const minutes = tm[2] ? parseInt(tm[2], 10) : 0;
  const meridiem = tm[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  return { hour, minutes, hasExplicitTime: true };
}

function parseTimerSeconds(clean: string): number | null {
  const match = clean.match(/\b(\d+)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/i);
  if (!match) return null;
  const amount = parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  if (unit.startsWith("h")) return amount * 3600;
  if (unit.startsWith("m")) return amount * 60;
  return amount;
}

function parsePlayMediaGoal(clean: string): { query: string; app: string; sortByLatest: boolean } | null {
  const match = clean.match(/^(?:play|watch|stream|listen(?:\s+to)?)\s+(.+)$/i);
  if (!match?.[1]) return null;
  let query = match[1].trim();
  let app = "youtube";
  const appSuffix = query.match(/\s+(?:on|in|using)\s+(youtube(?:\s+music)?|spotify|music)\s*$/i);
  if (appSuffix?.[1]) {
    const reqApp = appSuffix[1].toLowerCase();
    app = reqApp.includes("spotify")
      ? "spotify"
      : reqApp.includes("youtube music")
        ? "youtube_music"
        : reqApp.includes("music")
          ? "music"
          : "youtube";
    query = query.slice(0, appSuffix.index).trim();
  }
  const norm = query.toLowerCase().replace(/\s+/g, " ").trim();
  if (
    !norm ||
    /^(?:pause|resume|stop|next|previous|prev|skip|mute|unmute|play|music|audio|something|anything|a\s+video|a\s+song|video|song|it|that|this|(?:the\s+)?next\s+(?:one|song|track|video)|(?:the\s+)?prev(?:ious)?\s+(?:one|song|track|video))$/.test(
      norm
    )
  ) {
    return null;
  }
  const sortByLatest = hasSortByLatestCue(clean);
  return {
    query: sortByLatest ? stripLatestFillerFromQuery(query) : query,
    app,
    sortByLatest,
  };
}

function parseSearchGoal(clean: string): { query: string; target: "google" | "youtube"; sortByLatest: boolean } | null {
  const match = clean.match(
    /^(?:search(?:\s+for)?|google|look\s+up|find\s+on\s+(?:youtube|google)|youtube\s+search(?:\s+for)?)\s+(.+)$/i
  );
  if (!match?.[1]) return null;
  const raw = match[1].trim();
  const isYt = /\byoutube\b/i.test(clean);
  const query = raw.replace(/\s+(?:on|in)\s+(?:youtube|google)\s*$/i, "").trim();
  if (!query || /^(?:for|something|it)$/i.test(query)) return null;
  return {
    query,
    target: isYt ? "youtube" : "google",
    sortByLatest: hasSortByLatestCue(clean),
  };
}

function parseOpenAppTabGoal(clean: string): { app: string; tabName: string } | null {
  const andGoMatch = clean.match(
    /^(?:open|launch|go\s+to)\s+([a-z0-9][a-z0-9\s.+_-]{0,24}?)\s+(?:and\s+)?(go\s+to|switch\s+to|open|show|tap)\s+(?:the\s+)?([a-z0-9][a-z0-9\s-]{0,24}?)(?:\s+(tab|page|section))?$/i
  );
  if (andGoMatch?.[1] && andGoMatch[2] && andGoMatch[3]) {
    const app = andGoMatch[1].trim();
    const verb = andGoMatch[2].trim().toLowerCase();
    const tabName = andGoMatch[3].trim();
    const hasExplicitTabNoun = Boolean(andGoMatch[4]);
    const isKnownTab =
      /^(?:home|shorts|subscriptions|library|you|explore|search|notifications|chats|status|calls|updates|settings|wi-?fi|bluetooth|inbox|sent|drafts|profile|feed|reels)$/i.test(
        tabName
      );
    if (
      !/\b(?:and|then)\b/i.test(tabName) &&
      tabName.split(/\s+/).length <= 3 &&
      (verb === "go to" || verb === "switch to" || verb === "tap" || hasExplicitTabNoun || isKnownTab)
    ) {
      return { app, tabName };
    }
  }
  const directTabMatch = clean.match(
    /^(?:open|go\s+to)\s+(youtube|spotify|whatsapp|instagram|settings|gmail|chrome)\s+([a-z0-9-]+)\s+tab$/i
  );
  if (directTabMatch?.[1] && directTabMatch[2]) {
    return { app: directTabMatch[1].trim(), tabName: directTabMatch[2].trim() };
  }
  return null;
}

function parseWhatsAppGoal(clean: string): {
  isWhatsApp: boolean;
  recipient?: string;
  messageText?: string;
} | null {
  if (!/\bwhatsapp\b/i.test(clean)) return null;
  if (/^(?:open|launch)\s+whatsapp$/i.test(clean)) return null;

  const patterns = [
    /(?:send|write)\s+(?:a\s+)?whatsapp(?:\s+message)?\s+to\s+(.+?)\s+(?:saying|that|:|-)\s+(.+)$/i,
    /(?:whatsapp|message|text)\s+(.+?)\s+on\s+whatsapp\s+(?:saying|that|:|-)\s+(.+)$/i,
    /open\s+whatsapp\s+and\s+(?:send|message|text)\s+(?:a\s+message\s+to\s+|to\s+)?(.+?)\s+(?:saying|that|:|-)\s+(.+)$/i,
    /^whatsapp\s+([a-z0-9_.'-]+(?:\s+[a-z0-9_.'-]+)?)\s+(?:saying|that|:)\s+(.+)$/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m?.[1] && m[2]) {
      return {
        isWhatsApp: true,
        recipient: m[1].trim(),
        messageText: m[2].trim(),
      };
    }
  }

  const recipientOnly = clean.match(
    /(?:whatsapp(?:\s+message)?\s+(?:to\s+)?|message\s+|text\s+)([a-z0-9_.'-]+(?:\s+[a-z0-9_.'-]+)?)(?:\s+on\s+whatsapp)?$/i
  );
  if (
    recipientOnly?.[1] &&
    !/^(?:someone|anyone|message|a\s+message|to|text)$/i.test(recipientOnly[1].trim())
  ) {
    return { isWhatsApp: true, recipient: recipientOnly[1].trim() };
  }

  const textOnly = clean.match(/\b(?:saying|that)\s+(.+)$/i);
  return {
    isWhatsApp: true,
    ...(textOnly?.[1] ? { messageText: textOnly[1].trim() } : {}),
  };
}

function isPureChatOrInfoQuestion(clean: string): boolean {
  if (!clean) return true;
  if (DESKTOP_CUE_RE.test(clean) || INTERACTIVE_PHONE_GOAL_RE.test(clean)) return false;
  if (
    /^(?:what|who|where|when|why|how|explain|define|summarize|translate|calculate|convert|tell\s+me\s+(?:a\s+joke|about)|is\s+there|are\s+there|do\s+you\s+know|hello|hi|hey|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you)\b/i.test(
      clean
    )
  ) {
    // Exclude action requests disguised as questions, e.g. "what are my notifications"
    if (/\bnotifications?\b/i.test(clean)) return false;
    return true;
  }
  return false;
}

export interface TaskClassifierContext {
  contextSummary?: string;
  hintedTarget?: "phone" | "desktop";
}

function isDesktopFollowUpContext(
  clean: string,
  contextArg?: string | TaskClassifierContext | null
): boolean {
  const ctxObj: TaskClassifierContext =
    typeof contextArg === "string"
      ? { contextSummary: contextArg }
      : contextArg ?? {};
  if (/\bon\s+(?:my\s+)?phone\b/i.test(clean)) return false;

  const isFollowUpAction =
    /^(?:volume\s+(?:up|down)|turn\s+(?:the\s+)?volume\s+(?:up|down)|louder|quieter|close\s+\S+|pause\s+media|resume\s+media|stop\s+media)$/i.test(
      clean
    );
  if (!isFollowUpAction) return false;

  if (ctxObj.hintedTarget === "desktop") return true;
  const summaryLines = (ctxObj.contextSummary || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = summaryLines[summaryLines.length - 1] || "";
  return /^\[desktop\b/i.test(lastLine);
}

/**
 * Classifies any user utterance + optional LLM turn into an execution tier:
 * - T0: direct single OS intent + cheap signal verify (no LLM loop)
 * - T1: direct intent + deterministic accessibility finisher (1 LLM index fallback max)
 * - T2: full Artemis multi-step planner/executor (WS-D)
 * - T3: desktop harness or split cross-device orchestration
 * - CHAT: pure conversational/info reply, zero device actions
 * - CLARIFY: required slot missing or unsafe payment guard
 */
export function classifyTask(
  goal: string,
  turn?: Partial<GeminiVoiceTurnResponse> | null,
  contextSummaryOrHint?: string | TaskClassifierContext | null
): TaskClassification {
  const rawGoal = (goal || "").trim();
  const clean = normalizeGoalText(rawGoal);
  const replyText = turn?.speechText || turn?.spokenReply;

  if (!clean) {
    return {
      tier: "CLARIFY",
      reason: "Empty utterance",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "NONE",
        question: "What would you like me to do?",
        missingSlots: ["goal"],
        verifySignal: "NONE",
      },
    };
  }

  // 0. Honor explicit ASK_CLARIFICATION from LLM turn
  if (turn?.action?.type === "ASK_CLARIFICATION") {
    return {
      tier: "CLARIFY",
      reason: "LLM requested clarification",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "NONE",
        action: turn.action,
        question: String(turn.action.params?.question || "Could you clarify what you want me to do?"),
        verifySignal: "NONE",
      },
    };
  }

  // 1. Never guess payments or money transfers
  if (PAYMENT_CUE_RE.test(clean) && !/^(?:open|launch)\s+/i.test(clean)) {
    return {
      tier: "CLARIFY",
      reason: "Payment actions require explicit user confirmation",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "NONE",
        question: "I never send money or complete payments automatically. Please confirm the app, recipient, and amount yourself.",
        missingSlots: ["payment_confirmation"],
        verifySignal: "NONE",
      },
    };
  }

  // 2. Slot validation for generic messaging / calling / vague app / vague play
  const waParsed = parseWhatsAppGoal(clean);
  if (waParsed) {
    if (!waParsed.recipient) {
      return {
        tier: "CLARIFY",
        reason: "Missing WhatsApp recipient",
        plan: {
          kind: "ASK_CLARIFICATION",
          targetDevice: "PHONE",
          app: "WhatsApp",
          missingSlots: ["recipient"],
          question: "Who would you like me to message on WhatsApp?",
          verifySignal: "NONE",
        },
      };
    }
    if (!waParsed.messageText) {
      return {
        tier: "CLARIFY",
        reason: "Missing WhatsApp message text",
        plan: {
          kind: "ASK_CLARIFICATION",
          targetDevice: "PHONE",
          app: "WhatsApp",
          recipient: waParsed.recipient,
          missingSlots: ["messageText"],
          question: `What message should I send to ${waParsed.recipient} on WhatsApp?`,
          verifySignal: "NONE",
        },
      };
    }
    return {
      tier: "T1",
      reason: "WhatsApp message with known recipient and text",
      plan: {
        kind: "FAST_PATH",
        fastPathKind: "SEND_WHATSAPP",
        targetDevice: "PHONE",
        app: "WhatsApp",
        recipient: waParsed.recipient,
        messageText: waParsed.messageText,
        verifySignal: "FOREGROUND_APP",
      },
    };
  }

  if (
    /^(?:send|write)\s+(?:a\s+)?(?:message|text|dm)(?:\s+to\s+([a-z0-9_.'-]+))?(?:\s+(?:saying|that)\s+(.+))?$/i.test(
      clean
    ) &&
    turn?.action?.type !== "REPLY_NOTIFICATION"
  ) {
    const m = clean.match(
      /^(?:send|write)\s+(?:a\s+)?(?:message|text|dm)(?:\s+to\s+([a-z0-9_.'-]+))?(?:\s+(?:saying|that)\s+(.+))?$/i
    );
    const recipient = m?.[1]?.trim();
    const hasValidRecipient = Boolean(recipient && !/^(?:someone|anyone)$/i.test(recipient));
    if (!hasValidRecipient) {
      return {
        tier: "CLARIFY",
        reason: "Missing message recipient and app",
        plan: {
          kind: "ASK_CLARIFICATION",
          targetDevice: "PHONE",
          missingSlots: ["recipient", "app"],
          question: "Who would you like to message, and which app should I use (like WhatsApp)?",
          verifySignal: "NONE",
        },
      };
    }
    return {
      tier: "CLARIFY",
      reason: "Missing messaging app",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "PHONE",
        ...(recipient ? { recipient } : {}),
        missingSlots: ["app"],
        question: `Which app should I use to message ${recipient} (for example, WhatsApp)?`,
        verifySignal: "NONE",
      },
    };
  }

  if (/^(?:open|launch|start|close)\s+(?:the\s+)?(?:app|it|that|this)$/i.test(clean)) {
    const isClose = /^close\b/i.test(clean);
    return {
      tier: "CLARIFY",
      reason: "Missing app name",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "PHONE",
        missingSlots: ["app"],
        question: isClose ? "Which app should I close?" : "Which app would you like me to open?",
        verifySignal: "NONE",
      },
    };
  }

  if (/^(?:play|watch|stream|listen(?:\s+to)?)\s*(?:something|anything|a\s+video|video|it|that|this)$/i.test(clean)) {
    return {
      tier: "CLARIFY",
      reason: "Missing media title/query",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "PHONE",
        missingSlots: ["query"],
        question: "What video or song would you like me to play?",
        verifySignal: "NONE",
      },
    };
  }

  if (/^(?:call|dial|make\s+a\s+call)(?:\s+(?:someone|anyone|a\s+number))?$/i.test(clean)) {
    return {
      tier: "CLARIFY",
      reason: "Missing call recipient",
      plan: {
        kind: "ASK_CLARIFICATION",
        targetDevice: "PHONE",
        missingSlots: ["recipient"],
        question: "Who or what phone number would you like me to call?",
        verifySignal: "NONE",
      },
    };
  }

  // 3. T3 Desktop & Cross-Device (check structured turn.tasks first, then goal cues)
  const turnTasks = Array.isArray(turn?.tasks)
    ? turn.tasks.filter((t) => t && t.type && t.type !== "NONE")
    : [];
  const turnDevices = new Set(
    turnTasks.map((t) => t.targetDevice).filter((d): d is GeminiTargetDevice => Boolean(d && d !== "NONE"))
  );

  if (
    turnDevices.size > 1 ||
    (turnDevices.has("DESKTOP") && (turnDevices.has("PHONE") || turnDevices.has("ROBOT")))
  ) {
    return {
      tier: "T3",
      reason: "Multi-device tasks from turn",
      plan: {
        kind: "CROSS_DEVICE",
        targetDevice: "MULTI",
        subtasks: turnTasks,
        verifySignal: "NONE",
      },
    };
  }

  if (
    turn?.targetDevice === "DESKTOP" ||
    turn?.action?.type === "DESKTOP_TOOL" ||
    turn?.action?.type === "RUN_PC_SCRIPT" ||
    turnDevices.has("DESKTOP")
  ) {
    return {
      tier: "T3",
      reason: "Desktop tool/script action from turn",
      plan: {
        kind: "DESKTOP_DELEGATE",
        targetDevice: "DESKTOP",
        ...(turn?.action ? { action: turn.action } : {}),
        ...(turnTasks.length > 0 ? { subtasks: turnTasks } : {}),
        verifySignal: "NONE",
      },
    };
  }

  // Split cross-device goals expressed in natural language ("open YouTube on my phone and check Downloads on my PC")
  if (DESKTOP_CUE_RE.test(clean) && /\s+(?:and\s+then|and|then)\s+/i.test(clean)) {
    const clauses = clean.split(/\s+(?:and\s+then|and|then)\s+/i).map((c) => c.trim()).filter(Boolean);
    if (clauses.length >= 2) {
      const isDesktopClause = (c: string) =>
        DESKTOP_CUE_RE.test(c) || DESKTOP_WORD_ACTION_RE.test(c);
      const isExplicitMobileOrRobotClause = (c: string) =>
        EXPLICIT_PHONE_ONLY_RE.test(c) ||
        /\b(?:youtube|spotify|whatsapp|instagram|gmail|alarm|timer|flashlight|torch|ringer|call\s+|dial\s+|habit|quick\s*note|widget)\b/i.test(
          c
        );
      const hasDesktopClause = clauses.some((c) => isDesktopClause(c));
      const hasMobileClause = clauses.some(
        (c) => !isDesktopClause(c) && isExplicitMobileOrRobotClause(c)
      );
      if (hasDesktopClause && hasMobileClause) {
        const subtasks: GeminiTargetedTask[] = clauses.map((clause) => {
          if (isDesktopClause(clause)) {
            return {
              type: "DESKTOP_TOOL",
              params: { command: clause },
              targetDevice: "DESKTOP",
            };
          }
          const subClass = classifyTask(clause);
          if (subClass.plan.action) {
            return { ...subClass.plan.action, targetDevice: subClass.plan.targetDevice };
          }
          return {
            type: "OPEN_APP",
            params: { rawGoal: clause },
            targetDevice: "PHONE",
          };
        });
        return {
          tier: "T3",
          reason: "Cross-device compound command",
          plan: {
            kind: "CROSS_DEVICE",
            targetDevice: "MULTI",
            subtasks,
            verifySignal: "NONE",
          },
        };
      }
    }
  }

  const hasExplicitPhoneWithoutDesktop =
    EXPLICIT_PHONE_ONLY_RE.test(clean) &&
    !/\bon\s+(?:my\s+)?(?:pc|computer|laptop|desktop|windows)\b/i.test(clean);

  if (
    !hasExplicitPhoneWithoutDesktop &&
    (DESKTOP_CUE_RE.test(clean) ||
      isDesktopFollowUpContext(clean, contextSummaryOrHint) ||
      (DESKTOP_WORD_ACTION_RE.test(clean) &&
        /\b(?:open|launch|start|check|run|clean|organize|list|close|kill|find|delete|move|build|edit|create)\b/i.test(
          clean
        )))
  ) {
    return {
      tier: "T3",
      reason: "Desktop target detected",
      plan: {
        kind: "DESKTOP_DELEGATE",
        targetDevice: "DESKTOP",
        verifySignal: "NONE",
      },
    };
  }

  // 4. T1 Fast Paths (Play Media, Search Web, Open App + Tab, Send WhatsApp handled above)
  const playGoal = parsePlayMediaGoal(clean);
  if (playGoal || turn?.action?.type === "PLAY_MEDIA") {
    const p = turn?.action?.params ?? {};
    const query = String(p.query || p.title || playGoal?.query || clean).trim();
    const app = String(p.app || p.appName || playGoal?.app || "youtube").trim();
    const sortByLatest = playGoal?.sortByLatest ?? hasSortByLatestCue(clean);
    return {
      tier: "T1",
      reason: "Play media with deterministic result finisher",
      plan: {
        kind: "FAST_PATH",
        fastPathKind: "PLAY_MEDIA",
        targetDevice: "PHONE",
        query: sortByLatest ? stripLatestFillerFromQuery(query) : query,
        app,
        sortByLatest,
        action: { type: "PLAY_MEDIA", params: { query, app, sortByLatest } },
        verifySignal: "MEDIA_SESSION",
      },
    };
  }

  const searchGoal = parseSearchGoal(clean);
  if (searchGoal || turn?.action?.type === "SEARCH_WEB") {
    const p = turn?.action?.params ?? {};
    const query = String(p.query || searchGoal?.query || "").trim();
    const target = (String(p.target || searchGoal?.target || "google").toLowerCase() === "youtube"
      ? "youtube"
      : "google") as "google" | "youtube";
    if (query) {
      return {
        tier: "T1",
        reason: "Web/YouTube search fast path",
        plan: {
          kind: "FAST_PATH",
          fastPathKind: "SEARCH_WEB",
          targetDevice: "PHONE",
          query,
          app: target,
          sortByLatest: searchGoal?.sortByLatest ?? hasSortByLatestCue(clean),
          action: { type: "SEARCH_WEB", params: { query, target } },
          verifySignal: "FOREGROUND_APP",
        },
      };
    }
  }

  const tabGoal = parseOpenAppTabGoal(clean);
  if (tabGoal) {
    return {
      tier: "T1",
      reason: "Open app and tap target tab",
      plan: {
        kind: "FAST_PATH",
        fastPathKind: "OPEN_APP_TAB",
        targetDevice: "PHONE",
        app: tabGoal.app,
        tabName: tabGoal.tabName,
        action: { type: "OPEN_APP", params: { appName: tabGoal.app } },
        verifySignal: "FOREGROUND_APP",
      },
    };
  }

  // 5. T0 Direct OS Intents & Robot-local intents (no LLM loop)
  if (
    /^(?:turn|switch|toggle|put)\b.*\b(?:flashlight|torch)\b/i.test(clean) ||
    /^(?:flashlight|torch)\s+(?:on|off)\b/i.test(clean) ||
    turn?.action?.type === "TORCH"
  ) {
    const enabled =
      turn?.action?.type === "TORCH" && typeof turn.action.params?.enabled === "boolean"
        ? turn.action.params.enabled
        : !/\b(?:off|disable)\b/i.test(clean);
    return {
      tier: "T0",
      reason: "Direct torch hardware intent",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "TORCH",
        targetDevice: "PHONE",
        action: { type: "TORCH", params: { enabled } },
        verifySignal: "TORCH",
      },
    };
  }

  if (
    /\b(?:ringer|ringtone|ring\s+mode)\b/i.test(clean) ||
    /^(?:set|switch|put|change|turn)\b.*\b(?:silent|vibrate|normal)\s*(?:mode)?$/i.test(clean) ||
    /^(?:silent|vibrate|ring)\s+mode$/i.test(clean) ||
    /^mute\s+(?:the\s+|my\s+)?phone$/i.test(clean) ||
    turn?.action?.type === "RINGER"
  ) {
    const mode =
      turn?.action?.type === "RINGER" && turn.action.params?.mode
        ? String(turn.action.params.mode).toUpperCase()
        : /\bsilent\b|\bmute\b/i.test(clean)
          ? "SILENT"
          : /\bvibrate\b/i.test(clean)
            ? "VIBRATE"
            : "NORMAL";
    return {
      tier: "T0",
      reason: "Direct ringer mode intent",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "RINGER",
        targetDevice: "PHONE",
        action: { type: "RINGER", params: { mode } },
        verifySignal: "RINGER",
      },
    };
  }

  if (
    /^(?:set|create|add|schedule|wake\s+me(?:\s+up)?)\b.*\balarm\b/i.test(clean) ||
    /\bset\s+(?:an?\s+)?alarm\b/i.test(clean) ||
    turn?.action?.type === "ALARM"
  ) {
    const parsedTime = parseAlarmParams(clean);
    if (!parsedTime.hasExplicitTime && turn?.action?.type !== "ALARM") {
      return {
        tier: "CLARIFY",
        reason: "Missing alarm time",
        plan: {
          kind: "ASK_CLARIFICATION",
          targetDevice: "PHONE",
          missingSlots: ["time"],
          question: "What time should I set the alarm for?",
          verifySignal: "NONE",
        },
      };
    }
    const hour = Number(turn?.action?.params?.hour ?? parsedTime.hour);
    const minutes = Number(turn?.action?.params?.minutes ?? parsedTime.minutes);
    return {
      tier: "T0",
      reason: "Direct alarm intent",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "ALARM",
        targetDevice: "PHONE",
        action: { type: "ALARM", params: { hour, minutes, message: "Lobo Alarm" } },
        verifySignal: "ALARM",
      },
    };
  }

  if (
    /^(?:start|begin|set|run|launch)\b.*\b(?:pomodoro|focus(?:\s+timer|\s+session)?)\b/i.test(clean) ||
    /^pomodoro\b/i.test(clean) ||
    /^\d+\s*(?:m|min|minute|minutes)\s+(?:focus|pomodoro)\b/i.test(clean)
  ) {
    const sec = parseTimerSeconds(clean) ?? 25 * 60;
    return {
      tier: "T0",
      reason: "Robot focus timer",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "ROBOT_WIDGET",
        targetDevice: "ROBOT",
        action: { type: "WIDGET", params: { name: "Focus Timer", minutes: Math.max(1, Math.round(sec / 60)) } },
        verifySignal: "NONE",
      },
    };
  }

  if (
    /^(?:set|start|create)\b.*\btimer\b/i.test(clean) ||
    /^\d+\s*(?:s|sec|second|seconds|m|min|minute|minutes|h|hr|hour|hours)\s+timer\b/i.test(clean) ||
    turn?.action?.type === "TIMER"
  ) {
    const parsedSec = parseTimerSeconds(clean);
    if (!parsedSec && turn?.action?.type !== "TIMER") {
      return {
        tier: "CLARIFY",
        reason: "Missing timer duration",
        plan: {
          kind: "ASK_CLARIFICATION",
          targetDevice: "PHONE",
          missingSlots: ["duration"],
          question: "How long should I set the timer for?",
          verifySignal: "NONE",
        },
      };
    }
    const seconds = Number(turn?.action?.params?.seconds ?? parsedSec ?? 60);
    return {
      tier: "T0",
      reason: "Direct timer intent",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "TIMER",
        targetDevice: "PHONE",
        action: { type: "TIMER", params: { seconds, message: "Lobo Timer" } },
        verifySignal: "NONE",
      },
    };
  }

  if (/^(?:navigate|directions|drive|route)\s+to\s+(.+)/i.test(clean) || turn?.action?.type === "NAVIGATE") {
    const destMatch = clean.match(/^(?:navigate|directions|drive|route)\s+to\s+(.+)/i);
    const destination = String(turn?.action?.params?.destination || destMatch?.[1] || "").trim();
    if (destination) {
      return {
        tier: "T0",
        reason: "Direct navigation intent",
        plan: {
          kind: "DIRECT_INTENT",
          intentKind: "NAVIGATE",
          targetDevice: "PHONE",
          action: { type: "NAVIGATE", params: { destination } },
          verifySignal: "FOREGROUND_APP",
        },
      };
    }
  }

  if (
    /^(?:(?:pause|resume|stop)(?:\s+(?:music|media|playback|song|track|video))?(?:\s+(?:on|in)\s+[a-z0-9\s._-]+)?|(?:play\s+)?(?:the\s+)?(?:next|skip|previous|prev)(?:\s+(?:one|song|track|video))?(?:\s+(?:on|in)\s+[a-z0-9\s._-]+)?|play\s+pause)$/i.test(
      clean
    ) ||
    turn?.action?.type === "MEDIA"
  ) {
    const cmdRaw = String(turn?.action?.params?.command || "").toUpperCase();
    const command =
      cmdRaw ||
      (/\bpause\b/i.test(clean)
        ? "PAUSE"
        : /\bnext|skip\b/i.test(clean)
          ? "NEXT"
          : /\bprev(?:ious)?\b/i.test(clean)
            ? "PREVIOUS"
            : /\bresume\b/i.test(clean)
              ? "PLAY"
              : "PLAY_PAUSE");
    const appMatch = clean.match(/\s+(?:on|in)\s+([a-z0-9\s._-]+)$/i);
    const mediaApp = String(turn?.action?.params?.app || appMatch?.[1] || "").trim();
    return {
      tier: "T0",
      reason: "Direct media transport control",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "MEDIA_CONTROL",
        targetDevice: "PHONE",
        ...(mediaApp ? { app: mediaApp } : {}),
        action: { type: "MEDIA", params: { command, ...(mediaApp ? { app: mediaApp } : {}) } },
        verifySignal: "MEDIA_SESSION",
      },
    };
  }

  const volumeMatch = clean.match(
    /^(?:turn\s+(?:the\s+)?volume\s+(up|down)|volume\s+(up|down)|(?:set|change)\s+(?:the\s+)?volume\s+(?:to\s+)?(\d{1,3})%?|louder|quieter)$/i
  );
  if (volumeMatch) {
    const dirToken = (volumeMatch[1] || volumeMatch[2] || "").toLowerCase();
    const levelRaw = volumeMatch[3] ? Number(volumeMatch[3]) : undefined;
    const direction: "up" | "down" | "set" =
      levelRaw !== undefined && Number.isFinite(levelRaw)
        ? "set"
        : dirToken === "down" || /\bquieter\b/i.test(clean)
          ? "down"
          : "up";
    return {
      tier: "T0",
      reason: "Direct volume adjustment",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "VOLUME",
        targetDevice: "ROBOT",
        volumeAction: {
          direction,
          ...(levelRaw !== undefined && Number.isFinite(levelRaw)
            ? { level: Math.max(0, Math.min(100, levelRaw)) }
            : {}),
        },
        verifySignal: "NONE",
      },
    };
  }

  const callMatch = clean.match(/^(?:call|dial)\s+(.+)$/i);
  if (callMatch?.[1] || turn?.action?.type === "CALL") {
    const targetNum = String(turn?.action?.params?.phoneNumber || callMatch?.[1] || "").trim();
    const hasDigits = /\d{3,}/.test(targetNum);
    if (hasDigits) {
      return {
        tier: "T0",
        reason: "Direct phone number call intent",
        plan: {
          kind: "DIRECT_INTENT",
          intentKind: "CALL",
          targetDevice: "PHONE",
          action: { type: "CALL", params: { phoneNumber: targetNum } },
          verifySignal: "FOREGROUND_APP",
        },
      };
    }
    return {
      tier: "T2",
      reason: "Named contact call needs phone UI lookup",
      plan: {
        kind: "ARTEMIS_AGENT",
        targetDevice: "PHONE",
        recipient: targetNum,
        verifySignal: "FOREGROUND_APP",
      },
    };
  }

  if (turn?.action?.type === "CREATE_CALENDAR") {
    return {
      tier: "T0",
      reason: "Direct calendar intent",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "CREATE_CALENDAR",
        targetDevice: "PHONE",
        action: turn.action,
        verifySignal: "FOREGROUND_APP",
      },
    };
  }

  if (
    /^(?:read|check)\s+(?:my\s+)?notifications?$/i.test(clean) ||
    turn?.action?.type === "READ_NOTIFICATIONS"
  ) {
    return {
      tier: "T0",
      reason: "Direct notification readout",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "READ_NOTIFICATIONS",
        targetDevice: "PHONE",
        action: { type: "READ_NOTIFICATIONS", params: {} },
        verifySignal: "NONE",
      },
    };
  }

  if (turn?.action?.type === "REPLY_NOTIFICATION") {
    return {
      tier: "T0",
      reason: "Direct inline notification reply",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "REPLY_NOTIFICATION",
        targetDevice: "PHONE",
        action: turn.action,
        verifySignal: "NONE",
      },
    };
  }

  const replyGoalMatch =
    clean.match(
      /^reply\s+to\s+([a-z0-9_.'-]+(?:\s+[a-z0-9_.'-]+)?)\s+(?:saying|that|:|-)\s+(.+)$/i
    ) ||
    clean.match(/^reply\s+to\s+([a-z0-9_.'-]+)(?:\s+(.+))?$/i);
  if (replyGoalMatch?.[1]) {
    const recipient = replyGoalMatch[1].trim();
    const replyTextVal = (replyGoalMatch[2] || "").replace(/^(?:saying|that|:|-)\s+/i, "").trim();
    if (!/^(?:them|him|her|someone|anyone)$/i.test(recipient)) {
      if (!replyTextVal) {
        return {
          tier: "CLARIFY",
          reason: "Missing reply message text",
          plan: {
            kind: "ASK_CLARIFICATION",
            targetDevice: "PHONE",
            recipient,
            missingSlots: ["messageText"],
            question: `What should I reply to ${recipient}?`,
            verifySignal: "NONE",
          },
        };
      }
      return {
        tier: "T0",
        reason: "Direct inline notification reply",
        plan: {
          kind: "DIRECT_INTENT",
          intentKind: "REPLY_NOTIFICATION",
          targetDevice: "PHONE",
          recipient,
          messageText: replyTextVal,
          action: { type: "REPLY_NOTIFICATION", params: { recipient, replyText: replyTextVal } },
          verifySignal: "NONE",
        },
      };
    }
  }

  if (
    turn?.action?.type === "ADD_HABIT" ||
    turn?.action?.type === "COMPLETE_HABIT" ||
    /^(?:add|create|track)\b.*\b(?:habit|habits|routine)\b/i.test(clean)
  ) {
    return {
      tier: "T0",
      reason: "Robot habit update",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "ROBOT_HABIT",
        targetDevice: "ROBOT",
        ...(turn?.action ? { action: turn.action } : {}),
        verifySignal: "NONE",
      },
    };
  }

  if (
    turn?.action?.type === "SAVE_NOTE" ||
    /^(?:save\s+(?:a\s+)?(?:quick\s+)?note|take\s+(?:a\s+)?(?:quick\s+)?note|note\s+down|jot\s+down|remind\s+me\s+to)\b/i.test(
      clean
    )
  ) {
    return {
      tier: "T0",
      reason: "Robot note save",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "ROBOT_NOTE",
        targetDevice: "ROBOT",
        ...(turn?.action ? { action: turn.action } : {}),
        verifySignal: "NONE",
      },
    };
  }

  const widgetNavMatch = clean.match(
    /^(?:open|show|switch(?:\s+to)?|go\s+to)\s+(?:my\s+|the\s+)?(habits?\s*tracker|quick\s*notes?|focus\s*timer|hydration|pet\s*face|clock(?:\s*weather)?)(?:\s+(?:widget|screen|page))?$/i
  );
  if (turn?.action?.type === "WIDGET" || widgetNavMatch) {
    const widgetName = String(turn?.action?.params?.name || widgetNavMatch?.[1] || "").trim();
    return {
      tier: "T0",
      reason: "Robot widget navigation",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "ROBOT_WIDGET",
        targetDevice: "ROBOT",
        action: turn?.action?.type === "WIDGET" ? turn.action : { type: "WIDGET", params: { name: widgetName } },
        verifySignal: "NONE",
      },
    };
  }

  if (
    turn?.action?.type === "RUN_AUTOMATION" ||
    /^(?:run|execute|trigger)\s+(?:automation|workflow)\s+/i.test(clean)
  ) {
    return {
      tier: "T0",
      reason: "Saved automation execution",
      plan: {
        kind: "DIRECT_INTENT",
        intentKind: "RUN_AUTOMATION",
        targetDevice: "PHONE",
        ...(turn?.action ? { action: turn.action } : {}),
        verifySignal: "NONE",
      },
    };
  }

  // Open app ONLY (no "and ...", no in-app actions)
  const openOnlyMatch = clean.match(/^(?:open|launch|start)\s+(.+)$/i);
  if (
    (turn?.action?.type === "OPEN_APP" && !INTERACTIVE_PHONE_GOAL_RE.test(clean)) ||
    (openOnlyMatch?.[1] &&
      openOnlyMatch[1].trim().split(/\s+/).length <= 4 &&
      !INTERACTIVE_PHONE_GOAL_RE.test(clean) &&
      !/\b(?:and|then)\b/i.test(openOnlyMatch[1]))
  ) {
    const p = turn?.action?.params ?? {};
    const appName = String(p.appName || p.app || p.name || openOnlyMatch?.[1] || "").trim();
    if (appName) {
      return {
        tier: "T0",
        reason: "Direct open-app intent",
        plan: {
          kind: "DIRECT_INTENT",
          intentKind: "OPEN_APP",
          targetDevice: "PHONE",
          app: appName,
          action: { type: "OPEN_APP", params: { appName } },
          verifySignal: "FOREGROUND_APP",
        },
      };
    }
  }

  // 6. Pure chat / info question (zero device actions)
  if (
    (turn && (!turn.action || turn.action.type === "NONE") && turnTasks.length === 0 && !INTERACTIVE_PHONE_GOAL_RE.test(clean)) ||
    isPureChatOrInfoQuestion(clean)
  ) {
    return {
      tier: "CHAT",
      reason: "Conversational or informational query",
      plan: {
        kind: "CHAT_REPLY",
        targetDevice: "NONE",
        ...(replyText ? { replyText } : {}),
        verifySignal: "NONE",
      },
    };
  }

  // 7. Everything else on phone -> T2 Artemis planner/executor (WS-D)
  return {
    tier: "T2",
    reason: "Multi-step interactive phone task",
    plan: {
      kind: "ARTEMIS_AGENT",
      targetDevice: "PHONE",
      ...(turn?.action ? { action: turn.action } : {}),
      verifySignal: "NONE",
    },
  };
}
