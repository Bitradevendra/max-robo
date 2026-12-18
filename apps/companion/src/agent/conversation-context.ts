export type ConversationTargetDevice = "phone" | "desktop";

export interface ConversationTurn {
  transcript: string;
  resolvedText: string;
  targetDevice: ConversationTargetDevice;
  app?: string;
  mediaQuery?: string;
  contact?: string;
  outcome: "done" | "failed" | "clarify";
  ts: number;
}

export interface CoreferenceResolution {
  resolved: string;
  hintedTarget?: ConversationTargetDevice;
  missingReferencePrompt?: string;
  contextSummary: string;
}

export interface ContextEntityExtraction {
  app?: string;
  mediaQuery?: string;
  contact?: string;
  targetDevice?: ConversationTargetDevice;
}

export interface RoutedContextHint {
  targetDevice?: string;
  app?: string;
  query?: string;
  recipient?: string;
  action?: { type?: string; params?: Record<string, unknown> } | undefined;
  plan?: {
    targetDevice?: string;
    app?: string;
    query?: string;
    recipient?: string;
  };
}

export const MAX_CONTEXT_TURNS = 5;
export const CONTEXT_TTL_MS = 600_000;

const KNOWN_APPS: ReadonlyArray<[RegExp, string]> = [
  [/\byoutube\s+music\b/i, "youtube_music"],
  [/\byoutube\b/i, "youtube"],
  [/\bspotify\b/i, "spotify"],
  [/\bwhatsapp\b/i, "whatsapp"],
  [/\btelegram\b/i, "telegram"],
  [/\binstagram\b/i, "instagram"],
  [/\bchrome\b/i, "chrome"],
  [/\bgmail\b/i, "gmail"],
  [/\bsettings\b/i, "settings"],
  [/\bmaps\b/i, "maps"],
  [/\bclock\b/i, "clock"],
  [/\bnetflix\b/i, "netflix"],
  [/\b(?:vs\s?code|vscode)\b/i, "vscode"],
  [/\bnotepad\b/i, "notepad"],
];

const DESKTOP_TARGET_CUE_RE =
  /\b(?:on\s+(?:my\s+)?(?:pc|computer|laptop|desktop)|pc\s+script|powershell|terminal|vs\s?code|vscode|notepad|downloads\s+folder)\b/i;

const GENERIC_NON_CONTACTS = new Set([
  "them",
  "him",
  "her",
  "someone",
  "anyone",
  "me",
  "it",
  "that",
  "message",
  "a message",
  "text",
  "notification",
  "notifications",
]);

function stripWakeAndPolitePrefix(raw: string): string {
  return (raw || "")
    .trim()
    .replace(/^(?:hey|hi|hello)\s+lobo\s*,?\s*/i, "")
    .replace(/^(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^(?:please\s+)/i, "")
    .replace(/[?.!]+$/g, "")
    .trim();
}

/**
 * Drops turns older than `CONTEXT_TTL_MS` (10 min) and retains at most the latest 5 turns.
 */
export function pruneConversationTurns(
  turns: readonly ConversationTurn[],
  nowMs = Date.now()
): ConversationTurn[] {
  const fresh = turns.filter((t) => nowMs - t.ts <= CONTEXT_TTL_MS);
  if (fresh.length <= MAX_CONTEXT_TURNS) {
    return [...fresh];
  }
  return fresh.slice(fresh.length - MAX_CONTEXT_TURNS);
}

/**
 * Appends a turn and enforces the 5-turn / 10-minute rolling window.
 */
export function appendConversationTurn(
  turns: readonly ConversationTurn[],
  turn: ConversationTurn,
  nowMs = turn.ts
): ConversationTurn[] {
  return pruneConversationTurns([...turns, turn], nowMs);
}

/**
 * Extracts obvious app, media query, contact, and target device entities from a command
 * and optional router/LLM metadata.
 */
export function extractContextEntities(
  command: string,
  routed?: RoutedContextHint | null
): ContextEntityExtraction {
  const clean = stripWakeAndPolitePrefix(command);
  const params = routed?.action?.params ?? {};

  const rawTarget = (routed?.plan?.targetDevice || routed?.targetDevice || "").toUpperCase();
  const targetDevice: ConversationTargetDevice =
    rawTarget === "DESKTOP" || DESKTOP_TARGET_CUE_RE.test(clean) ? "desktop" : "phone";

  let app = String(
    routed?.plan?.app ||
      routed?.app ||
      params["app"] ||
      params["appName"] ||
      ""
  )
    .trim()
    .toLowerCase();

  if (!app) {
    for (const [regex, canonical] of KNOWN_APPS) {
      if (regex.test(clean)) {
        app = canonical;
        break;
      }
    }
  }

  let mediaQuery = String(
    routed?.plan?.query ||
      routed?.query ||
      params["query"] ||
      params["title"] ||
      ""
  ).trim();

  if (!mediaQuery) {
    const playMatch = clean.match(/^(?:play|watch|stream|listen(?:\s+to)?)\s+(.+)$/i);
    if (playMatch?.[1]) {
      const candidate = playMatch[1]
        .replace(/\s+(?:on|in|using)\s+(?:youtube(?:\s+music)?|spotify|music|netflix)\s*$/i, "")
        .trim();
      if (
        candidate &&
        !/^(?:it|that|this|the\s+next\s+one|next\s+(?:one|song|track|video)|music|media|pause|resume|stop)$/i.test(
          candidate
        )
      ) {
        mediaQuery = candidate;
      }
    }
  }
  if (!app && mediaQuery) {
    app = "youtube";
  }

  let contact = String(
    routed?.plan?.recipient ||
      routed?.recipient ||
      params["recipient"] ||
      params["target"] ||
      params["sender"] ||
      ""
  ).trim();

  if (!contact) {
    const patterns = [
      /(?:send\s+(?:a\s+)?(?:whatsapp\s+)?(?:message|text|dm)\s+to)\s+([a-z0-9_.'-]+(?:\s+[a-z0-9_.'-]+)?)(?:\s+(?:on\s+whatsapp|saying|that|:|-)|$)/i,
      /^(?:whatsapp|message|text|dm|call|dial|reply\s+to)\s+([a-z0-9_.'-]+(?:\s+[a-z0-9_.'-]+)?)(?:\s+(?:on\s+whatsapp|saying|that|:|-)|$)/i,
    ];
    for (const re of patterns) {
      const m = clean.match(re);
      if (m?.[1]) {
        const cand = m[1].trim();
        if (!GENERIC_NON_CONTACTS.has(cand.toLowerCase()) && !/^\d[\d\s-]{2,}$/.test(cand)) {
          contact = cand;
          break;
        }
        if (/^\d[\d\s-]{2,}$/.test(cand)) {
          contact = cand;
          break;
        }
      }
    }
  }
  if (contact && GENERIC_NON_CONTACTS.has(contact.toLowerCase())) {
    contact = "";
  }

  return {
    targetDevice,
    ...(app ? { app } : {}),
    ...(mediaQuery ? { mediaQuery } : {}),
    ...(contact ? { contact } : {}),
  };
}

/**
 * Formats recent non-expired turns into a compact summary for router/LLM prompts.
 */
export function formatContextSummary(
  turns: readonly ConversationTurn[],
  nowMs = Date.now()
): string {
  const active = pruneConversationTurns(turns, nowMs);
  if (active.length === 0) return "";

  return active
    .map((t) => {
      const tags = [
        t.targetDevice,
        t.app ? `app=${t.app}` : "",
        t.mediaQuery ? `media="${t.mediaQuery}"` : "",
        t.contact ? `contact="${t.contact}"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `[${tags}] "${t.resolvedText}" (${t.outcome})`;
    })
    .join("\n");
}

function findLastMatching(
  turns: readonly ConversationTurn[],
  predicate: (turn: ConversationTurn) => boolean
): ConversationTurn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (predicate(t)) return t;
  }
  return undefined;
}

const MEDIA_APPS = new Set(["youtube", "youtube_music", "spotify", "music", "netflix"]);

/**
 * Resolves pronoun/anaphoric follow-ups against the rolling 5-turn / 10-minute
 * conversation context, or returns a clear clarification prompt when ambiguous.
 */
export function resolveCoreferences(
  rawCommand: string,
  turns: readonly ConversationTurn[],
  nowMs = Date.now()
): CoreferenceResolution {
  const trimmed = (rawCommand || "").trim();
  const clean = stripWakeAndPolitePrefix(trimmed);
  const active = pruneConversationTurns(turns, nowMs);
  const contextSummary = formatContextSummary(active, nowMs);

  if (!clean) {
    return {
      resolved: trimmed,
      contextSummary,
    };
  }

  const lastTurn = active[active.length - 1];
  const lastMediaTurn = findLastMatching(
    active,
    (t) =>
      Boolean(t.mediaQuery) ||
      (Boolean(t.app) && MEDIA_APPS.has(t.app!.toLowerCase())) ||
      /^(?:play|watch|stream|listen)\b/i.test(t.resolvedText)
  );
  const lastAppTurn = findLastMatching(active, (t) => Boolean(t.app));
  const lastContactTurn = findLastMatching(active, (t) => Boolean(t.contact));

  // 1. "play the next one" / "next video" / "next song"
  if (/^(?:play\s+)?(?:the\s+)?next\s+(?:one|video|song|track)$/i.test(clean) || /^play\s+next$/i.test(clean)) {
    if (lastMediaTurn) {
      const mediaApp = (lastMediaTurn.app || "").toLowerCase();
      let resolvedNext = "next song";
      if (mediaApp === "youtube") {
        resolvedNext = /\b(?:song|track)\b/i.test(clean)
          ? "play next track in youtube"
          : "next video on youtube";
      } else if (mediaApp) {
        resolvedNext = `play next track in ${mediaApp}`;
      } else if (/\bvideo\b/i.test(clean)) {
        resolvedNext = "next video";
      }
      return {
        resolved: resolvedNext,
        hintedTarget: lastMediaTurn.targetDevice,
        contextSummary,
      };
    }

    if (/^(?:play\s+)?(?:the\s+)?next\s+one$/i.test(clean) || /^play\s+next$/i.test(clean)) {
      return {
        resolved: trimmed,
        missingReferencePrompt: "Which song or video should I play?",
        contextSummary,
      };
    }

    return {
      resolved: clean,
      contextSummary,
    };
  }

  // 2. Ambiguous "play it" / "watch it" / "listen to it"
  if (/^(?:play|watch|stream|listen(?:\s+to)?)\s+(?:it|that|this)$/i.test(clean)) {
    if (lastMediaTurn?.mediaQuery) {
      const appSuffix = lastMediaTurn.app ? ` on ${lastMediaTurn.app}` : "";
      return {
        resolved: `play ${lastMediaTurn.mediaQuery}${appSuffix}`,
        hintedTarget: lastMediaTurn.targetDevice,
        contextSummary,
      };
    }
    if (lastMediaTurn?.app) {
      return {
        resolved: "resume media",
        hintedTarget: lastMediaTurn.targetDevice,
        contextSummary,
      };
    }
    return {
      resolved: trimmed,
      missingReferencePrompt: "Which song or video should I play?",
      contextSummary,
    };
  }

  // 3. "pause it" / "resume it" / "stop it"
  if (/^(?:pause|resume|stop)\s+(?:it|that|this)$/i.test(clean)) {
    const verb = /^pause/i.test(clean)
      ? "pause"
      : /^resume/i.test(clean)
        ? "resume"
        : "stop";
    const hintedTarget = lastMediaTurn?.targetDevice ?? lastTurn?.targetDevice;
    return {
      resolved: `${verb} media`,
      ...(hintedTarget ? { hintedTarget } : {}),
      contextSummary,
    };
  }

  // 4. "turn it up" / "turn it down" / "louder" / "quieter"
  if (
    /^(?:turn\s+(?:it|the\s+volume|volume)\s+(?:up|down)|louder|quieter|volume\s+(?:up|down))$/i.test(
      clean
    )
  ) {
    const isUp = /\b(?:up|louder)\b/i.test(clean);
    const hintedTarget = lastTurn?.targetDevice;
    return {
      resolved: isUp ? "volume up" : "volume down",
      ...(hintedTarget ? { hintedTarget } : {}),
      contextSummary,
    };
  }

  // 5. "open it" / "close it"
  if (/^(?:open|launch|close)\s+(?:it|that|this)$/i.test(clean)) {
    const isClose = /^close\b/i.test(clean);
    if (lastAppTurn?.app) {
      return {
        resolved: `${isClose ? "close" : "open"} ${lastAppTurn.app}`,
        hintedTarget: lastAppTurn.targetDevice,
        contextSummary,
      };
    }
    return {
      resolved: trimmed,
      missingReferencePrompt: isClose
        ? "Which app should I close?"
        : "Which app would you like me to open?",
      contextSummary,
    };
  }

  // 6. "reply to them <msg>" / "message them <msg>" / "call them"
  const callThemMatch = clean.match(/^call\s+(?:them|him|her)$/i);
  if (callThemMatch) {
    if (lastContactTurn?.contact) {
      return {
        resolved: `call ${lastContactTurn.contact}`,
        hintedTarget: lastContactTurn.targetDevice,
        contextSummary,
      };
    }
    return {
      resolved: trimmed,
      missingReferencePrompt: "Who would you like me to call?",
      contextSummary,
    };
  }

  const msgThemMatch = clean.match(
    /^(reply\s+to|message|text|whatsapp|dm)\s+(?:them|him|her)(?:\s+(?:saying|that|:|-)\s+|\s+)?(.*)$/i
  );
  if (msgThemMatch) {
    const verb = msgThemMatch[1]!.toLowerCase();
    const rawMsg = (msgThemMatch[2] || "").replace(/^(?:saying|that|:|-)\s+/i, "").trim();

    if (!lastContactTurn?.contact) {
      return {
        resolved: trimmed,
        missingReferencePrompt: "Who would you like me to message?",
        contextSummary,
      };
    }

    const contact = lastContactTurn.contact;
    const isWhatsApp =
      verb === "whatsapp" || lastContactTurn.app?.toLowerCase() === "whatsapp";

    let resolvedMsg: string;
    if (isWhatsApp) {
      resolvedMsg = rawMsg
        ? `send a WhatsApp message to ${contact} saying ${rawMsg}`
        : `send a WhatsApp message to ${contact}`;
    } else if (verb.startsWith("reply")) {
      resolvedMsg = rawMsg
        ? `reply to ${contact} saying ${rawMsg}`
        : `reply to ${contact}`;
    } else {
      resolvedMsg = rawMsg ? `message ${contact} saying ${rawMsg}` : `message ${contact}`;
    }

    return {
      resolved: resolvedMsg,
      hintedTarget: lastContactTurn.targetDevice,
      contextSummary,
    };
  }

  return {
    resolved: trimmed,
    contextSummary,
  };
}
