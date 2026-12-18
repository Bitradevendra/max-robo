import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EmotionId } from "@petbot/protocol";
import {
  runArtemisMobileAgent,
  validateArtemisDoneClaim,
  pickDeterministicMediaResult,
  verifyGoalCompletion,
  recordLesson,
  loadLessons,
  clearLessons,
  LESSON_MEMORY_STORAGE_KEY,
  MAX_LESSON_ENTRIES,
  MAX_ARTEMIS_ACTIONS,
  MAX_ARTEMIS_WALL_CLOCK_MS,
  type ArtemisElement,
  type ArtemisSnapshotResult,
  type ArtemisBridgeLike,
  type DeviceStateSnapshotLike,
} from "../src/mobile-harness/index.js";

function makeElement(overrides: Partial<ArtemisElement> & { index: number }): ArtemisElement {
  return {
    index: overrides.index,
    class: overrides.class ?? "android.view.ViewGroup",
    package: overrides.package ?? "com.google.android.youtube",
    "resource-id": overrides["resource-id"] ?? "",
    text: overrides.text ?? "",
    "content-desc": overrides["content-desc"] ?? "",
    bounds: overrides.bounds ?? "[40,420][1040,980]",
    parsed_bounds: overrides.parsed_bounds ?? { left: 40, top: 420, right: 1040, bottom: 980 },
    normBounds: overrides.normBounds ?? [37, 175, 963, 408],
    centerX: overrides.centerX ?? 540,
    centerY: overrides.centerY ?? 700,
    clickable: overrides.clickable ?? true,
    scrollable: overrides.scrollable ?? false,
    checkable: overrides.checkable ?? false,
    checked: overrides.checked ?? false,
    enabled: overrides.enabled ?? true,
    focusable: overrides.focusable ?? true,
    focused: overrides.focused ?? false,
    selected: overrides.selected ?? false,
    password: overrides.password ?? false,
    "long-clickable": overrides["long-clickable"] ?? false,
    "visible-to-user": overrides["visible-to-user"] ?? true,
    ...(overrides.editable !== undefined ? { editable: overrides.editable } : {}),
    ...(overrides.hint !== undefined ? { hint: overrides.hint } : {}),
  };
}

function makeMockStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeTurn(goal: string, actionType = "PLAY_MEDIA", params: Record<string, unknown> = {}) {
  return {
    transcript: goal,
    spokenReply: "Working on it.",
    speechText: "Working on it.",
    emotion: EmotionId.FOCUSED,
    action: { type: actionType as any, params },
    usedGemini: true,
  };
}

describe("Artemis Planner, Independent Verifier, Retry & Lesson Memory (WS-D)", () => {
  const hadLocalStorage = "localStorage" in globalThis;
  const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = makeMockStorage();
    clearLessons();
  });

  afterEach(() => {
    clearLessons();
    if (hadLocalStorage) {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it("(i) rejects actor DONE on search results, retries by tapping video, verifies MediaSession PLAYING, and speaks real session title", async () => {
    let phase: "SEARCH" | "PLAYER" = "SEARCH";
    let stepCalls = 0;
    let planCalls = 0;
    const promptsSeen: string[] = [];

    const searchElements: ArtemisElement[] = [
      makeElement({
        index: 0,
        class: "android.widget.EditText",
        "resource-id": "com.google.android.youtube:id/search_edit_text",
        text: "lofi beats",
        "content-desc": "Search YouTube",
        editable: true,
      }),
      makeElement({
        index: 1,
        "resource-id": "com.google.android.youtube:id/results",
        text: "Lofi Hip Hop Radio - Beats to Relax",
        "content-desc": "Lofi Hip Hop Radio - Beats to Relax 3:12:45",
      }),
    ];

    const playerElements: ArtemisElement[] = [
      makeElement({
        index: 0,
        "resource-id": "com.google.android.youtube:id/watch_player",
        "content-desc": "Video player",
      }),
      makeElement({
        index: 1,
        class: "android.widget.ImageView",
        "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
        "content-desc": "Pause video",
      }),
      makeElement({
        index: 2,
        class: "android.widget.TextView",
        "resource-id": "com.google.android.youtube:id/title",
        text: "Lofi Hip Hop Radio - Study Beats",
        clickable: false,
      }),
    ];

    const bridge: ArtemisBridgeLike = {
      isNative: () => false,
      checkPermissions: async () => ({
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: true,
        accessibilityService: true,
        callPhone: true,
      }),
      openApp: async (appName) => ({ success: true, appName }),
      playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
      searchWeb: async () => true,
      waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
      artemisSnapshot: async (): Promise<ArtemisSnapshotResult> => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName:
          phase === "PLAYER"
            ? "com.google.android.apps.youtube.app.WatchWhileActivity"
            : "com.google.android.apps.youtube.app.SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: true,
        screenshotBase64: "ZmFrZQ==",
        screenshotMime: "image/jpeg",
        elements: phase === "PLAYER" ? playerElements : searchElements,
        xml: "",
      }),
      artemisTap: async (opts) => {
        if (opts.index === 1) {
          phase = "PLAYER";
        }
        return { success: true, xPx: 540, yPx: 700, method: "gesture" };
      },
      artemisSwipe: async () => ({ success: true }),
      artemisTypeText: async () => ({ success: true, textLength: 10, submitted: true }),
      artemisGlobalAction: async (action) => ({ success: true, action }),
      getDeviceStateSnapshot: async (): Promise<DeviceStateSnapshotLike> => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: phase === "PLAYER",
        mediaSessionsAvailable: true,
        mediaSessions:
          phase === "PLAYER"
            ? [
                {
                  packageName: "com.google.android.youtube",
                  playbackState: "PLAYING",
                  title: "Lofi Hip Hop Radio - Chillhop Beats",
                  artist: "Lofi Girl",
                  positionMs: 1200,
                },
              ]
            : [],
      }),
    };

    const res = await runArtemisMobileAgent(
      makeTurn("play lofi beats on youtube", "PLAY_MEDIA", { query: "lofi beats", app: "youtube" }),
      "play lofi beats on youtube",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        planGoal: async () => {
          planCalls++;
          return {
            modelUsed: "mock-planner",
            text: JSON.stringify({
              thought: "Simple YouTube media request -> single observable subgoal.",
              subgoals: [
                {
                  id: "sg-1",
                  description: "Start playing Lofi Beats on YouTube",
                  successCriteria: "MediaSession PLAYING matching lofi beats",
                  preferredStrategy: "Tap matching video card from search results",
                },
              ],
              risks: ["Search results page is not playback"],
            }),
          };
        },
        decideStep: async ({ userPrompt, systemPrompt }) => {
          stepCalls++;
          promptsSeen.push(`${systemPrompt}\n${userPrompt}`);
          if (stepCalls === 1) {
            return {
              modelUsed: "mock-actor",
              usedScreenshot: true,
              text: JSON.stringify({
                thought: "Results loaded, claiming done early.",
                expectedResult: "Goal finished.",
                phase1Observation: "YouTube search results shown.",
                phase2Plan: "Report done.",
                phase3VerificationCheck: "Results visible.",
                action: "report_status",
                params: { status: "DONE", speechText: "Actor Fake Claim" },
              }),
            };
          }
          if (stepCalls === 2) {
            return {
              modelUsed: "mock-actor",
              usedScreenshot: true,
              text: JSON.stringify({
                thought: "Verifier rejected search screen; tap result [1] to start video.",
                expectedResult: "Video player opens and starts playing.",
                phase1Observation: "Result card [1] matches lofi beats.",
                phase2Plan: "Tap [1].",
                phase3VerificationCheck: "Not playing yet.",
                action: "tap",
                params: { index: 1 },
              }),
            };
          }
          return {
            modelUsed: "mock-actor",
            usedScreenshot: true,
            text: JSON.stringify({
              thought: "Video player is active now.",
              expectedResult: "Verified playback.",
              phase1Observation: "Player screen open.",
              phase2Plan: "Report done.",
              phase3VerificationCheck: "Pause video button visible.",
              action: "report_status",
              params: {
                status: "DONE",
                speechText: "Actor Hallucinated Title Should Be Ignored",
                verificationEvidence: "Pause video visible",
              },
            }),
          };
        },
      }
    );

    expect(planCalls).toBe(1);
    expect(stepCalls).toBe(3);
    expect(promptsSeen[1]).toContain("RETRY REFLECTION");
    expect(res.status).toBe("DONE");
    // Spoken reply MUST use real MediaSession title, never actor's speechText
    expect(res.spokenReply).toBe("Playing Lofi Hip Hop Radio - Chillhop Beats.");
    expect(res.spokenReply).not.toContain("Actor Hallucinated");
  });

  it("(ii) returns BLOCKED with honest partial-progress reply when verifier fails 3x", async () => {
    let verifierCalls = 0;
    let actorCalls = 0;

    const bridge: ArtemisBridgeLike = {
      isNative: () => false,
      checkPermissions: async () => ({
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: true,
        accessibilityService: true,
        callPhone: true,
      }),
      openApp: async (appName) => ({ success: true, appName }),
      playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
      searchWeb: async () => true,
      waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
      artemisSnapshot: async (): Promise<ArtemisSnapshotResult> => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: "com.google.android.apps.youtube.app.WatchWhileActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: true,
        screenshotBase64: "ZmFrZQ==",
        screenshotMime: "image/jpeg",
        elements: [
          makeElement({
            index: 0,
            "resource-id": "com.google.android.youtube:id/watch_player",
            "content-desc": "Video player",
          }),
          makeElement({
            index: 1,
            class: "android.widget.ImageView",
            "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
            "content-desc": "Pause video",
          }),
          makeElement({
            index: 2,
            class: "android.widget.TextView",
            "resource-id": "com.google.android.youtube:id/title",
            text: "Jazz Piano Live",
            clickable: false,
          }),
        ],
        xml: "",
      }),
      artemisTap: async () => ({ success: true, xPx: 540, yPx: 700, method: "gesture" }),
      artemisSwipe: async () => ({ success: true }),
      artemisTypeText: async () => ({ success: true }),
      artemisGlobalAction: async (action) => ({ success: true, action }),
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: false, // Playback never starts!
        mediaSessionsAvailable: true,
        mediaSessions: [],
      }),
    };

    const res = await runArtemisMobileAgent(
      makeTurn("play jazz piano on youtube", "PLAY_MEDIA", { query: "jazz piano", app: "youtube" }),
      "play jazz piano on youtube",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        planGoal: async () => ({
          modelUsed: "mock-planner",
          text: JSON.stringify({
            thought: "Play jazz piano.",
            subgoals: [
              {
                id: "sg-1",
                description: "Play jazz piano",
                successCriteria: "Audio actively playing",
                preferredStrategy: "Tap video",
              },
            ],
            risks: [],
          }),
        }),
        decideStep: async () => {
          actorCalls++;
          if (actorCalls === 1) {
            return {
              modelUsed: "mock-actor",
              usedScreenshot: true,
              text: JSON.stringify({
                thought: "Tap card 0.",
                expectedResult: "Player opens.",
                phase1Observation: "Screen open.",
                phase2Plan: "Tap 0.",
                phase3VerificationCheck: "Not yet.",
                action: "tap",
                params: { index: 0 },
              }),
            };
          }
          verifierCalls++;
          return {
            modelUsed: "mock-actor",
            usedScreenshot: true,
            text: JSON.stringify({
              thought: "Claim done even though audio isn't playing.",
              expectedResult: "Done.",
              phase1Observation: "Player view visible.",
              phase2Plan: "Report done.",
              phase3VerificationCheck: "Pause video button visible.",
              action: "report_status",
              params: {
                status: "DONE",
                speechText: "Playing Jazz Piano Live!",
                verificationEvidence: "Pause video visible",
              },
            }),
          };
        },
      }
    );

    expect(verifierCalls).toBe(3);
    expect(res.status).toBe("BLOCKED");
    expect(res.spokenReply.toLowerCase()).not.toContain("done");
    expect(res.spokenReply.toLowerCase()).toContain("youtube");
    expect(res.spokenReply.toLowerCase()).toContain("couldn't start playback");
  });

  it("(iii) records lessons after failure into lobo_lessons_v1, enforces 200-entry LRU cap, and injects top 3 into next run", async () => {
    // Seed 205 entries to verify LRU eviction keeps cap <= 200
    for (let i = 0; i < 205; i++) {
      recordLesson({
        appPackage: `com.example.app${i}`,
        taskType: "general",
        failurePattern: `old failure ${i}`,
        fixThatWorked: `old fix ${i}`,
        now: 1_000 + i,
      });
    }
    const afterCap = loadLessons();
    expect(afterCap.length).toBe(MAX_LESSON_ENTRIES);
    // Oldest entries (0..4) should have been evicted
    expect(afterCap.some((l) => l.failurePattern === "old failure 0")).toBe(false);
    expect(afterCap.some((l) => l.failurePattern === "old failure 204")).toBe(true);

    const rawStored = globalThis.localStorage.getItem(LESSON_MEMORY_STORAGE_KEY);
    expect(rawStored).toBeTruthy();

    // Run 1: fails verification once, then succeeds -> records lesson with fixThatWorked
    let run1Phase: "SEARCH" | "PLAYER" = "SEARCH";
    let run1ActorCall = 0;

    const makeBridge = (onTap?: () => void): ArtemisBridgeLike => ({
      isNative: () => false,
      checkPermissions: async () => ({
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: true,
        accessibilityService: true,
        callPhone: true,
      }),
      openApp: async (appName) => ({ success: true, appName }),
      playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
      searchWeb: async () => true,
      waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName:
          run1Phase === "PLAYER"
            ? "com.google.android.apps.youtube.app.WatchWhileActivity"
            : "com.google.android.apps.youtube.app.SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          run1Phase === "PLAYER"
            ? [
                makeElement({
                  index: 0,
                  "resource-id": "com.google.android.youtube:id/watch_player",
                  "content-desc": "Video player",
                }),
                makeElement({
                  index: 1,
                  "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
                  "content-desc": "Pause video",
                }),
                makeElement({
                  index: 2,
                  class: "android.widget.TextView",
                  "resource-id": "com.google.android.youtube:id/title",
                  text: "F1 Highlights",
                  clickable: false,
                }),
              ]
            : [
                makeElement({
                  index: 1,
                  "resource-id": "com.google.android.youtube:id/results",
                  text: "F1 Highlights",
                }),
              ],
        xml: "",
      }),
      artemisTap: async () => {
        onTap?.();
        return { success: true, xPx: 540, yPx: 700, method: "gesture" };
      },
      artemisSwipe: async () => ({ success: true }),
      artemisTypeText: async () => ({ success: true }),
      artemisGlobalAction: async (action) => ({ success: true, action }),
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: run1Phase === "PLAYER",
        mediaSessions:
          run1Phase === "PLAYER"
            ? [
                {
                  packageName: "com.google.android.youtube",
                  playbackState: "PLAYING",
                  title: "F1 Highlights Official",
                },
              ]
            : [],
      }),
    });

    const run1Res = await runArtemisMobileAgent(
      makeTurn("play f1 highlights", "PLAY_MEDIA", { query: "f1 highlights", app: "youtube" }),
      "play f1 highlights",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge: makeBridge(() => {
          run1Phase = "PLAYER";
        }),
        sleep: async () => {},
        planGoal: async () => ({
          modelUsed: "mock-planner",
          text: JSON.stringify({
            thought: "1 subgoal.",
            subgoals: [
              {
                id: "sg-1",
                description: "Play F1 highlights",
                successCriteria: "Playing",
                preferredStrategy: "Tap result",
              },
            ],
            risks: [],
          }),
        }),
        decideStep: async () => {
          run1ActorCall++;
          if (run1ActorCall === 1) {
            return {
              modelUsed: "mock-actor",
              usedScreenshot: false,
              text: JSON.stringify({
                action: "report_status",
                params: { status: "DONE" },
              }),
            };
          }
          if (run1ActorCall === 2) {
            return {
              modelUsed: "mock-actor",
              usedScreenshot: false,
              text: JSON.stringify({
                action: "tap",
                params: { index: 1 },
              }),
            };
          }
          return {
            modelUsed: "mock-actor",
            usedScreenshot: false,
            text: JSON.stringify({
              action: "report_status",
              params: { status: "DONE", verificationEvidence: "Player open" },
            }),
          };
        },
      }
    );
    expect(run1Res.status).toBe("DONE");

    const lessonsAfterRun1 = loadLessons();
    expect(
      lessonsAfterRun1.some(
        (l) =>
          l.taskType === "media" &&
          l.failurePattern.includes("Playback not verified yet") &&
          l.fixThatWorked.includes("tap:[1]")
      )
    ).toBe(true);

    // Run 2: Verify that relevant lessons are injected into BOTH planner and executor prompts!
    run1Phase = "PLAYER";
    let capturedPlannerPrompt = "";
    let capturedExecutorSystem = "";

    await runArtemisMobileAgent(
      makeTurn("play f1 highlights", "PLAY_MEDIA", { query: "f1 highlights", app: "youtube" }),
      "play f1 highlights",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge: makeBridge(),
        sleep: async () => {},
        planGoal: async ({ userPrompt }) => {
          capturedPlannerPrompt = userPrompt;
          return {
            modelUsed: "mock-planner",
            text: JSON.stringify({
              thought: "1 subgoal.",
              subgoals: [
                {
                  id: "sg-1",
                  description: "Play F1 highlights",
                  successCriteria: "Playing",
                  preferredStrategy: "Tap result",
                },
              ],
              risks: [],
            }),
          };
        },
        decideStep: async ({ systemPrompt }) => {
          capturedExecutorSystem = systemPrompt;
          return {
            modelUsed: "mock-actor",
            usedScreenshot: false,
            text: JSON.stringify({
              action: "report_status",
              params: { status: "BLOCKED", speechText: "Stopping test." },
            }),
          };
        },
      }
    );

    expect(capturedPlannerPrompt).toContain("Relevant Past Lessons:");
    expect(capturedPlannerPrompt).toContain("Playback not verified yet");
    expect(capturedExecutorSystem).toContain("Relevant Past Lessons:");
    expect(capturedExecutorSystem).toContain("tap:[1]");
  });

  it("(iv) enforces 14-action budget and 60s wall-clock timeout", async () => {
    let tick = 0;
    const baseBridge = (screenCounterRef: { n: number }): ArtemisBridgeLike => ({
      isNative: () => false,
      checkPermissions: async () => ({
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: true,
        accessibilityService: true,
        callPhone: true,
      }),
      openApp: async (appName) => ({ success: true, appName }),
      playMedia: async () => ({ success: true }),
      searchWeb: async () => true,
      waitForScreenSettle: async () => ({ settled: true, packageName: "com.android.settings" }),
      artemisSnapshot: async () => {
        screenCounterRef.n++;
        return {
          success: true,
          packageName: "com.android.settings",
          activityName: `SettingsScreen${screenCounterRef.n}`,
          width: 1080,
          height: 2400,
          rotation: 0,
          hasScreenshot: false,
          screenshotBase64: "",
          screenshotMime: "image/jpeg",
          elements: [
            makeElement({
              index: 0,
              text: `Scroll Item ${screenCounterRef.n}`,
              "resource-id": `com.android.settings:id/row_${screenCounterRef.n}`,
            }),
          ],
          xml: "",
        };
      },
      artemisTap: async () => ({ success: true }),
      artemisSwipe: async () => ({ success: true }),
      artemisTypeText: async () => ({ success: true }),
      artemisGlobalAction: async (action) => ({ success: true, action }),
    });

    // 1. 14-action budget enforcement
    const counter1 = { n: 0 };
    const budgetRes = await runArtemisMobileAgent(
      makeTurn("scroll through settings and check battery", "SCROLL", {}),
      "scroll through settings and check battery",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge: baseBridge(counter1),
        sleep: async () => {},
        now: () => 1000,
        planGoal: async () => ({
          modelUsed: "mock",
          text: JSON.stringify({
            thought: "Scroll",
            subgoals: [{ id: "sg-1", description: "Check battery", successCriteria: "Visible", preferredStrategy: "Swipe" }],
            risks: [],
          }),
        }),
        decideStep: async () => ({
          modelUsed: "mock",
          usedScreenshot: false,
          text: JSON.stringify({
            thought: "Swipe down",
            expectedResult: "More items appear",
            action: "swipe",
            params: { direction: "up" },
          }),
        }),
      }
    );
    expect(budgetRes.status).toBe("BLOCKED");
    expect(budgetRes.stepsTaken).toBe(MAX_ARTEMIS_ACTIONS);

    // 2. 60s wall-clock timeout enforcement
    tick = 0;
    const counter2 = { n: 0 };
    const timeoutRes = await runArtemisMobileAgent(
      makeTurn("scroll through settings and check battery", "SCROLL", {}),
      "scroll through settings and check battery",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge: baseBridge(counter2),
        sleep: async () => {},
        now: () => {
          tick += 1;
          // Jump past 60,000ms after 3 steps
          return tick <= 5 ? tick * 1000 : 1000 + MAX_ARTEMIS_WALL_CLOCK_MS + 500;
        },
        planGoal: async () => ({
          modelUsed: "mock",
          text: JSON.stringify({
            thought: "Scroll",
            subgoals: [{ id: "sg-1", description: "Check battery", successCriteria: "Visible", preferredStrategy: "Swipe" }],
            risks: [],
          }),
        }),
        decideStep: async () => ({
          modelUsed: "mock",
          usedScreenshot: false,
          text: JSON.stringify({
            thought: "Swipe",
            expectedResult: "Scrolls",
            action: "swipe",
            params: { direction: "up" },
          }),
        }),
      }
    );
    expect(timeoutRes.status).toBe("BLOCKED");
    expect(timeoutRes.stepsTaken).toBeLessThan(MAX_ARTEMIS_ACTIONS);
    expect(timeoutRes.spokenReply).toContain("60s time budget exceeded");
  });

  it("(v) regression: 'Sweet Home Alabama' is NOT blacklisted & 'How to Pause Notifications' does NOT spoof Done, plus alternating-tap stagnation aborts at 3", async () => {
    const sweetHomeSnap: ArtemisSnapshotResult = {
      success: true,
      packageName: "com.google.android.youtube",
      activityName: "com.google.android.apps.youtube.app.SearchActivity",
      width: 1080,
      height: 2400,
      rotation: 0,
      hasScreenshot: false,
      screenshotBase64: "",
      screenshotMime: "image/jpeg",
      elements: [
        makeElement({
          index: 0,
          class: "android.widget.Button",
          "resource-id": "com.google.android.youtube:id/bottom_bar_home",
          text: "Home",
          "content-desc": "Home",
        }),
        makeElement({
          index: 1,
          "resource-id": "com.google.android.youtube:id/results",
          text: "Sweet Home Alabama - Lynyrd Skynyrd",
          "content-desc": "Sweet Home Alabama - Lynyrd Skynyrd 4:45",
        }),
      ],
      xml: "",
    };

    const picked = pickDeterministicMediaResult(sweetHomeSnap, "play sweet home alabama");
    expect(picked?.index).toBe(1);
    expect(picked?.text).toContain("Sweet Home Alabama");

    // "How to Pause Notifications" on search screen MUST NOT spoof hasPlayer -> validateArtemisDoneClaim rejects!
    const pauseTitleSnap: ArtemisSnapshotResult = {
      success: true,
      packageName: "com.google.android.youtube",
      activityName: "com.google.android.apps.youtube.app.SearchActivity",
      width: 1080,
      height: 2400,
      rotation: 0,
      hasScreenshot: false,
      screenshotBase64: "",
      screenshotMime: "image/jpeg",
      elements: [
        makeElement({
          index: 0,
          "resource-id": "com.google.android.youtube:id/results",
          text: "How to Pause Notifications on Android",
          "content-desc": "How to Pause Notifications on Android 6:12",
        }),
      ],
      xml: "",
    };

    // Even with bootstrap_play_media in history, Step-0 bootstrap alone cannot bypass playback proof!
    const validation = validateArtemisDoneClaim(
      "play how to pause notifications",
      pauseTitleSnap,
      [
        {
          step: 0,
          action: "bootstrap_play_media(youtube:how to pause notifications)",
          ok: true,
          detail: "Opened search",
          screenSig: "bootstrap",
        },
      ],
      {
        phase1Observation: "Search result",
        phase2Plan: "Done",
        phase3VerificationCheck: "Pause visible in title",
        action: "report_status",
        params: { status: "DONE", verificationEvidence: "How to Pause Notifications" },
      }
    );
    expect(validation.accepted).toBe(false);
    expect(validation.reason).toContain("Playback not verified yet");

    // Independent verifier also rejects "How to Pause Notifications" search screen
    const verifyRes = await verifyGoalCompletion({
      goal: "play how to pause notifications",
      initialActionType: "PLAY_MEDIA",
      snap: pauseTitleSnap,
      deviceState: {
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: false,
        mediaSessions: [],
      },
      deviceStateSupported: true,
      apiKey: "nvapi-test",
      ctx: { habits: [], widgets: [], persona: "Lobo" },
    });
    expect(verifyRes.verified).toBe(false);

    // Alternating-tap stagnation bug fix: alternating tap [0] -> tap [1] -> tap [0] on unchanged screen aborts at consecutiveSameScreen >= 3!
    let altStep = 0;
    const altRes = await runArtemisMobileAgent(
      makeTurn("open settings and turn on dark mode", "OPEN_APP", { appName: "Settings" }),
      "open settings and turn on dark mode",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge: {
          isNative: () => false,
          checkPermissions: async () => ({
            bluetooth: true,
            notifications: true,
            microphone: true,
            batteryOptimizationExempt: true,
            overlay: true,
            dndAccess: true,
            standardApisReady: true,
            notificationListener: true,
            accessibilityService: true,
            callPhone: true,
          }),
          openApp: async (appName) => ({ success: true, appName }),
          playMedia: async () => ({ success: true }),
          searchWeb: async () => true,
          waitForScreenSettle: async () => ({ settled: true, packageName: "com.android.settings" }),
          artemisSnapshot: async () => ({
            success: true,
            packageName: "com.android.settings",
            activityName: "SettingsActivity",
            width: 1080,
            height: 2400,
            rotation: 0,
            hasScreenshot: false,
            screenshotBase64: "",
            screenshotMime: "image/jpeg",
            elements: [
              makeElement({ index: 0, text: "Display" }),
              makeElement({ index: 1, text: "Sound" }),
            ],
            xml: "",
          }),
          artemisTap: async () => ({ success: true }),
          artemisSwipe: async () => ({ success: true }),
          artemisTypeText: async () => ({ success: true }),
          artemisGlobalAction: async (action) => ({ success: true, action }),
        },
        sleep: async () => {},
        planGoal: async () => ({
          modelUsed: "mock",
          text: JSON.stringify({
            thought: "Toggle dark mode",
            subgoals: [{ id: "sg-1", description: "Turn on dark mode", successCriteria: "Switch checked", preferredStrategy: "Tap Display" }],
            risks: [],
          }),
        }),
        decideStep: async () => {
          altStep++;
          return {
            modelUsed: "mock",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Alternating tap",
              expectedResult: "Screen opens",
              action: "tap",
              params: { index: altStep % 2 },
            }),
          };
        },
      }
    );

    expect(altRes.status).toBe("BLOCKED");
    expect(altRes.stepsTaken).toBe(3);
  });

  it("verifies open-app, toggle, message, alarm/timer programmatically and falls back to skeptical verifier LLM for general goals", async () => {
    const ctx = { habits: [], widgets: [], persona: "Lobo" };

    // 1. open_app
    const openOk = await verifyGoalCompletion({
      goal: "open spotify",
      initialActionType: "OPEN_APP",
      targetAppName: "Spotify",
      snap: {
        success: true,
        packageName: "com.spotify.music",
        activityName: "MainActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [],
        xml: "",
      },
      deviceState: { foregroundPackage: "com.spotify.music" },
      deviceStateSupported: true,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(openOk.verified).toBe(true);

    // 2. toggle (Switch checked=true matching "turn on dark mode")
    const toggleOk = await verifyGoalCompletion({
      goal: "turn on dark mode",
      snap: {
        success: true,
        packageName: "com.android.settings",
        activityName: "DisplaySettings",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [
          makeElement({ index: 0, class: "android.widget.TextView", text: "Dark theme", centerY: 500, clickable: false }),
          makeElement({ index: 1, class: "android.widget.Switch", checkable: true, checked: true, centerY: 500 }),
        ],
        xml: "",
      },
      deviceState: null,
      deviceStateSupported: false,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(toggleOk.verified).toBe(true);

    // 3. message (text visible in feed AND EditText cleared)
    const msgOk = await verifyGoalCompletion({
      goal: "message Maya saying I arrived safely",
      snap: {
        success: true,
        packageName: "com.whatsapp",
        activityName: "Conversation",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [
          makeElement({ index: 0, class: "android.widget.TextView", text: "I arrived safely", clickable: false }),
          makeElement({ index: 1, class: "android.widget.EditText", text: "", editable: true, hint: "Type a message" }),
        ],
        xml: "",
      },
      deviceState: null,
      deviceStateSupported: false,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(msgOk.verified).toBe(true);

    // 4. alarm/timer (nextAlarmTriggerMs changed)
    const alarmOk = await verifyGoalCompletion({
      goal: "set an alarm for 7 am",
      baselineNextAlarmTriggerMs: null,
      snap: {
        success: true,
        packageName: "com.google.android.deskclock",
        activityName: "DeskClock",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [],
        xml: "",
      },
      deviceState: { nextAlarmTriggerMs: 1735000000000 },
      deviceStateSupported: true,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(alarmOk.verified).toBe(true);

    // 5. general goal -> skeptical verifier LLM call
    const llmVerdict = await verifyGoalCompletion({
      goal: "check my order status in amazon",
      snap: {
        success: true,
        packageName: "com.amazon.mShop.android.shopping",
        activityName: "OrdersActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: true,
        screenshotBase64: "ZmFrZQ==",
        screenshotMime: "image/jpeg",
        elements: [
          makeElement({ index: 0, text: "Arriving tomorrow by 8 PM", clickable: false }),
        ],
        xml: "",
      },
      deviceState: null,
      deviceStateSupported: false,
      apiKey: "nvapi-test",
      ctx,
      verifyWithLlm: async () => ({
        modelUsed: "mock-verifier",
        usedScreenshot: true,
        text: JSON.stringify({
          verified: true,
          evidence: "Arriving tomorrow by 8 PM",
          missing: "",
          spokenReply: "Your Amazon order is arriving tomorrow by 8 PM.",
        }),
      }),
    });
    expect(llmVerdict.verified).toBe(true);
    expect(llmVerdict.method).toBe("llm_verifier");
    expect(llmVerdict.spokenReply).toBe("Your Amazon order is arriving tomorrow by 8 PM.");
  });

  it("(vii) auto-dismisses obstructive Skip Ad / Not now overlay before invoking LLM decideStep, without tapping Buy/Subscribe", async () => {
    let stage: "AD_OVERLAY" | "VIDEO_PLAYER" = "AD_OVERLAY";
    const tapped: number[] = [];
    let decideCalls = 0;

    const bridge: ArtemisBridgeLike = {
      isNative: () => false,
      checkPermissions: async () => ({ accessibilityService: true }),
      openApp: async (appName) => ({ success: true, appName }),
      playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
      searchWeb: async () => true,
      waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
      artemisSnapshot: async (): Promise<ArtemisSnapshotResult> => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: "com.google.android.apps.youtube.app.WatchWhileActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          stage === "AD_OVERLAY"
            ? [
                makeElement({ index: 1, text: "Buy Premium Now" }),
                makeElement({ index: 2, text: "Skip Ad" }),
              ]
            : [
                makeElement({
                  index: 3,
                  "resource-id": "com.google.android.youtube:id/watch_player",
                  "content-desc": "Video player",
                }),
                makeElement({
                  index: 4,
                  class: "android.widget.ImageView",
                  "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
                  "content-desc": "Pause video",
                }),
                makeElement({
                  index: 5,
                  class: "android.widget.TextView",
                  "resource-id": "com.google.android.youtube:id/title",
                  text: "F1 Highlight Show",
                  clickable: false,
                }),
              ],
        xml: "",
      }),
      artemisTap: async (opts) => {
        if (typeof opts.index === "number") {
          tapped.push(opts.index);
          if (opts.index === 2) stage = "VIDEO_PLAYER";
        }
        return { success: true, xPx: 540, yPx: 700, method: "gesture" };
      },
      artemisSwipe: async () => ({ success: true }),
      artemisTypeText: async () => ({ success: true, textLength: 0, submitted: false }),
      artemisGlobalAction: async (action) => ({ success: true, action }),
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: stage === "VIDEO_PLAYER",
        mediaSessions:
          stage === "VIDEO_PLAYER"
            ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "F1 Highlight Show" }]
            : [],
      }),
    };

    const res = await runArtemisMobileAgent(
      makeTurn("open youtube and like F1 Highlight Show", "OPEN_APP", { appName: "YouTube" }),
      "open youtube and like F1 Highlight Show",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        planGoal: async () => ({
          modelUsed: "mock-planner",
          text: JSON.stringify({
            thought: "Single subgoal",
            subgoals: [{ id: "sg-1", description: "Watch F1 Highlight Show", successCriteria: "Player visible", preferredStrategy: "Dismiss ad" }],
            risks: [],
          }),
        }),
        decideStep: async () => {
          decideCalls++;
          return {
            modelUsed: "mock-actor",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Player visible after Skip Ad",
              expectedResult: "Done",
              phase1Observation: "Video player visible",
              phase2Plan: "Report DONE",
              phase3VerificationCheck: "Paused control and title F1 Highlight Show visible",
              action: "report_status",
              params: { status: "DONE", verificationEvidence: "F1 Highlight Show playing" },
            }),
          };
        },
        verifyGoal: async () => ({
          modelUsed: "mock-verifier",
          usedScreenshot: false,
          text: JSON.stringify({
            verified: true,
            evidence: "F1 Highlight Show playing",
            missing: "",
            spokenReply: "Liked and playing F1 Highlight Show.",
          }),
        }),
      }
    );

    expect(res.status).toBe("DONE");
    expect(tapped).toEqual([2]);
    expect(decideCalls).toBe(1);
    expect(res.executedActions).toContain("auto_dismiss_overlay:[2]");
  });

  it("(viii) rejects WhatsApp completion when unsent draft stays in compose box and supports torchOn checks", async () => {
    const ctx = { habits: [], widgets: [], persona: "Lobo" };
    const draftStuck = await verifyGoalCompletion({
      goal: "send a WhatsApp message to Maya saying I arrived safely",
      initialActionType: "SEND_WHATSAPP",
      lastTypedText: "I arrived safely",
      snap: {
        success: true,
        packageName: "com.whatsapp",
        activityName: "Conversation",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [
          makeElement({ index: 0, class: "android.widget.EditText", text: "I arrived safely", editable: true }),
        ],
        xml: "",
      },
      deviceState: null,
      deviceStateSupported: false,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(draftStuck.verified).toBe(false);
    expect(draftStuck.missing).toContain("input box");

    const torchCheck = await verifyGoalCompletion({
      goal: "turn on flashlight",
      snap: {
        success: true,
        packageName: "com.android.launcher",
        activityName: "Launcher",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [],
        xml: "",
      },
      deviceState: { torchOn: false },
      deviceStateSupported: true,
      apiKey: "nvapi-test",
      ctx,
    });
    expect(torchCheck.verified).toBe(false);
  });
});
