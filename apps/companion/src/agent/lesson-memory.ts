export const LESSON_MEMORY_STORAGE_KEY = "lobo_lessons_v1";
export const MAX_LESSON_ENTRIES = 200;

export type LessonTaskType =
  | "media"
  | "open_app"
  | "toggle"
  | "message"
  | "alarm_timer"
  | "navigation"
  | "general";

export type LessonOutcome = "failure_fix" | "winning_strategy";

export interface LessonEntry {
  readonly id: string;
  readonly appPackage: string;
  readonly taskType: LessonTaskType;
  readonly failurePattern: string;
  readonly fixThatWorked: string;
  readonly outcome: LessonOutcome;
  readonly hits: number;
  readonly createdAt: number;
  readonly lastUsedAt: number;
}

export interface RecordLessonInput {
  readonly appPackage: string;
  readonly taskType: LessonTaskType;
  readonly failurePattern: string;
  readonly fixThatWorked: string;
  readonly outcome?: LessonOutcome;
  readonly now?: number;
}

export interface QueryLessonsInput {
  readonly appPackage?: string;
  readonly taskType?: LessonTaskType;
  readonly goal?: string;
  readonly limit?: number;
  readonly now?: number;
}

let inMemoryFallback: LessonEntry[] = [];

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function resolveLocalStorage(): StorageLike | null {
  try {
    const g = globalThis as unknown as {
      localStorage?: StorageLike;
      window?: { localStorage?: StorageLike };
    };
    const ls = g.localStorage ?? g.window?.localStorage;
    if (ls && typeof ls.getItem === "function" && typeof ls.setItem === "function") {
      return ls;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

function normalizeTokenText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().toLowerCase();
}

function tokenize(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

function sanitizeLesson(raw: unknown): LessonEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const appPackage = String(obj["appPackage"] || "").trim();
  const taskType = String(obj["taskType"] || "general").trim() as LessonTaskType;
  const failurePattern = String(obj["failurePattern"] || "").trim();
  const fixThatWorked = String(obj["fixThatWorked"] || "").trim();
  if (!failurePattern && !fixThatWorked) return null;

  const outcomeRaw = String(obj["outcome"] || "");
  const outcome: LessonOutcome =
    outcomeRaw === "winning_strategy" ? "winning_strategy" : "failure_fix";
  const createdAt =
    typeof obj["createdAt"] === "number" && Number.isFinite(obj["createdAt"])
      ? obj["createdAt"]
      : Date.now();
  const lastUsedAt =
    typeof obj["lastUsedAt"] === "number" && Number.isFinite(obj["lastUsedAt"])
      ? obj["lastUsedAt"]
      : createdAt;
  const hits =
    typeof obj["hits"] === "number" && Number.isFinite(obj["hits"]) && obj["hits"] > 0
      ? Math.floor(obj["hits"])
      : 1;
  const id =
    typeof obj["id"] === "string" && obj["id"].trim()
      ? obj["id"].trim()
      : `${appPackage || "any"}:${taskType}:${createdAt}`;

  return {
    id,
    appPackage,
    taskType,
    failurePattern,
    fixThatWorked,
    outcome,
    hits,
    createdAt,
    lastUsedAt,
  };
}

function evictLru(entries: LessonEntry[], cap = MAX_LESSON_ENTRIES): LessonEntry[] {
  if (entries.length <= cap) return entries;
  // Keep the most recently used `cap` entries; tie-break by createdAt and hits.
  return [...entries]
    .sort(
      (a, b) =>
        b.lastUsedAt - a.lastUsedAt ||
        b.createdAt - a.createdAt ||
        b.hits - a.hits
    )
    .slice(0, cap);
}

/**
 * Loads persisted lessons from `localStorage` (`lobo_lessons_v1`) or in-memory fallback.
 */
export function loadLessons(): LessonEntry[] {
  const ls = resolveLocalStorage();
  if (!ls) {
    return [...inMemoryFallback];
  }
  try {
    const raw = ls.getItem(LESSON_MEMORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: LessonEntry[] = [];
    for (const item of parsed) {
      const clean = sanitizeLesson(item);
      if (clean) out.push(clean);
    }
    return evictLru(out);
  } catch {
    return [];
  }
}

function saveLessons(entries: LessonEntry[]): LessonEntry[] {
  const capped = evictLru(entries);
  const ls = resolveLocalStorage();
  if (!ls) {
    inMemoryFallback = capped;
    return capped;
  }
  try {
    ls.setItem(LESSON_MEMORY_STORAGE_KEY, JSON.stringify(capped));
  } catch {
    inMemoryFallback = capped;
  }
  return capped;
}

/**
 * Records a failure+fix or winning strategy lesson into LRU-capped `lobo_lessons_v1`.
 */
export function recordLesson(input: RecordLessonInput): LessonEntry {
  const now = input.now ?? Date.now();
  const appPackage = (input.appPackage || "").trim();
  const failurePattern = input.failurePattern.trim().slice(0, 260);
  const fixThatWorked = input.fixThatWorked.trim().slice(0, 260);
  const outcome: LessonOutcome = input.outcome ?? "failure_fix";

  const entries = loadLessons();
  const normPkg = normalizeTokenText(appPackage);
  const normFailure = normalizeTokenText(failurePattern);
  const normFix = normalizeTokenText(fixThatWorked);

  const existingIdx = entries.findIndex(
    (e) =>
      normalizeTokenText(e.appPackage) === normPkg &&
      e.taskType === input.taskType &&
      normalizeTokenText(e.failurePattern) === normFailure &&
      (normalizeTokenText(e.fixThatWorked) === normFix || (!e.fixThatWorked && Boolean(normFix)))
  );

  let savedEntry: LessonEntry;
  if (existingIdx >= 0) {
    const prev = entries[existingIdx]!;
    savedEntry = {
      ...prev,
      fixThatWorked: fixThatWorked || prev.fixThatWorked,
      outcome: outcome === "failure_fix" ? "failure_fix" : prev.outcome,
      hits: prev.hits + 1,
      lastUsedAt: now,
    };
    entries[existingIdx] = savedEntry;
  } else {
    savedEntry = {
      id: `lesson_${now}_${Math.random().toString(36).slice(2, 8)}`,
      appPackage,
      taskType: input.taskType,
      failurePattern,
      fixThatWorked,
      outcome,
      hits: 1,
      createdAt: now,
      lastUsedAt: now,
    };
    entries.push(savedEntry);
  }

  saveLessons(entries);
  return savedEntry;
}

/**
 * Retrieves top N (default 3) relevant lessons for planner/executor prompt injection
 * and bumps their LRU `lastUsedAt` timestamp.
 */
export function getRelevantLessons(query: QueryLessonsInput): LessonEntry[] {
  const limit = Math.max(1, Math.min(10, query.limit ?? 3));
  const now = query.now ?? Date.now();
  const entries = loadLessons();
  if (entries.length === 0) return [];

  const targetPkg = normalizeTokenText(query.appPackage || "");
  const goalTokens = new Set(tokenize(query.goal || ""));

  const scored = entries
    .map((entry, idx) => {
      let score = 0;
      const entryPkg = normalizeTokenText(entry.appPackage);
      if (targetPkg && entryPkg && (entryPkg === targetPkg || entryPkg.includes(targetPkg) || targetPkg.includes(entryPkg))) {
        score += 50;
      }
      if (query.taskType && entry.taskType === query.taskType) {
        score += 35;
      }
      if (goalTokens.size > 0) {
        const lessonTokens = new Set([
          ...tokenize(entry.failurePattern),
          ...tokenize(entry.fixThatWorked),
        ]);
        let overlap = 0;
        for (const tok of goalTokens) {
          if (lessonTokens.has(tok)) overlap++;
        }
        score += Math.min(30, overlap * 10);
      }
      if (entry.outcome === "failure_fix") {
        score += 5;
      } else {
        score += 3;
      }
      return { entry, idx, score };
    })
    .filter((item) => item.score >= 30 || (query.taskType === "general" && item.score >= 5))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.lastUsedAt - a.entry.lastUsedAt ||
        b.entry.hits - a.entry.hits
    );

  const selected = scored.slice(0, limit);
  if (selected.length === 0) return [];

  const selectedIds = new Set(selected.map((s) => s.entry.id));
  const updated = entries.map((e) =>
    selectedIds.has(e.id) ? { ...e, lastUsedAt: now } : e
  );
  saveLessons(updated);

  return selected.map((s) => ({ ...s.entry, lastUsedAt: now }));
}

export function formatLessonsForPrompt(lessons: readonly LessonEntry[]): string {
  if (lessons.length === 0) return "";
  return lessons
    .map((l, i) => {
      const appLabel = l.appPackage || l.taskType;
      if (l.outcome === "winning_strategy") {
        return `${i + 1}. [${appLabel}] Winning strategy: ${l.fixThatWorked}`;
      }
      const fixPart = l.fixThatWorked
        ? ` -> Fix that worked: ${l.fixThatWorked}`
        : " -> Avoid repeating this failed approach";
      return `${i + 1}. [${appLabel}] Failure pattern: ${l.failurePattern}${fixPart}`;
    })
    .join("\n");
}

export function clearLessons(): void {
  inMemoryFallback = [];
  const ls = resolveLocalStorage();
  if (ls) {
    try {
      ls.removeItem(LESSON_MEMORY_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
