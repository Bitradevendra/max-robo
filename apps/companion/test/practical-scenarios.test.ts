import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import { EmotionId } from "@petbot/protocol";
import { classifyTask } from "../src/agent/task-router.js";
import {
  executeT0DirectIntent,
  executeT1FastPath,
  findObstructiveOverlayTarget,
  type FastPathBridgeAdapter,
} from "../src/agent/fast-paths.js";
import {
  appendConversationTurn,
  CONTEXT_TTL_MS,
  extractContextEntities,
  formatContextSummary,
  MAX_CONTEXT_TURNS,
  resolveCoreferences,
  type ConversationTurn,
} from "../src/agent/conversation-context.js";
import {
  clearLessons,
  loadLessons,
  runArtemisMobileAgent,
  shouldUseArtemisMobileEngine,
  type ArtemisBridgeLike,
  type ArtemisElement,
  type ArtemisSnapshotResult,
} from "../src/mobile-harness/index.js";
import { mobilePartnerBridge } from "../src/mobile-harness/mobile-partner-bridge.js";
import { robotConnection } from "../src/services/robot-connection.js";
import {
  clearDeadNvidiaModelsCache,
  DEFAULT_NVIDIA_API_KEY,
  getGeminiApiKey,
  getNvidiaApiKey,
  hydrateVoiceApiKeysFromSecureStorage,
  isNvidiaModelMarkedDead,
  NVIDIA_TEXT_MODEL_PRIORITY,
  processTextWithGemini,
  resetGeminiModelCacheForTest,
  resetNvidiaApiKey,
  resetVoiceKeyMemoryCacheForTest,
  saveGeminiApiKey,
  saveNvidiaApiKey,
  synthesizeReplyToPcm16,
} from "../src/services/gemini-voice-client.js";
import {
  getOrCreateCompanionIdentity,
  hydrateCompanionIdentityFromSecureStorage,
  resetCompanionIdentityCacheForTest,
  signHandshakeChallenge,
} from "../src/services/ed25519-signer.js";
import {
  hydrateSecureCredentials,
  isNativeSecureStorageAvailable,
  secureGetItem,
  secureRemoveItem,
  secureSetItem,
} from "../src/services/secure-storage.js";
import { usePetBotStore } from "../src/store/usePetBotStore.js";

function makeElement(overrides: Partial<ArtemisElement> & { index: number }): ArtemisElement {
  return {
    class: "android.view.ViewGroup",
    package: "com.google.android.youtube",
    "resource-id": "",
    text: "",
    "content-desc": "",
    bounds: "[0,400][1080,900]",
    parsed_bounds: { left: 0, top: 400, right: 1080, bottom: 900 },
    normBounds: [0, 167, 1000, 375],
    centerX: 540,
    centerY: 650,
    clickable: true,
    scrollable: false,
    checkable: false,
    checked: false,
    enabled: true,
    focusable: true,
    focused: false,
    selected: false,
    password: false,
    "long-clickable": false,
    "visible-to-user": true,
    editable: false,
    ...overrides,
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

function createFastBridge(overrides: Partial<FastPathBridgeAdapter> = {}): FastPathBridgeAdapter {
  const baseSnap: ArtemisSnapshotResult = {
    success: true,
    packageName: "com.google.android.youtube",
    activityName: "com.google.android.apps.youtube.app.SearchActivity",
    width: 1080,
    height: 2400,
    rotation: 0,
    hasScreenshot: false,
    screenshotBase64: "",
    screenshotMime: "image/jpeg",
    elements: [],
    xml: "",
  };
  return {
    isNative: () => true,
    checkPermissions: async () => ({ accessibilityService: true, dndAccess: true, microphone: true }),
    dispatchIntent: async () => ({ success: true }),
    openApp: async (appName) => ({ success: true, appName }),
    playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
    searchWeb: async () => true,
    openDeepLink: async () => true,
    toggleTorch: async () => true,
    setRingerMode: async () => true,
    controlMedia: async () => true,
    waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
    artemisSnapshot: async () => baseSnap,
    artemisTap: async () => ({ success: true, xPx: 540, yPx: 650, method: "accessibility" }),
    artemisTypeText: async () => ({ success: true, textLength: 8, submitted: false }),
    artemisSwipe: async () => ({ success: true }),
    ...overrides,
  };
}

function makeArtemisBridge(overrides: Partial<ArtemisBridgeLike> = {}): ArtemisBridgeLike {
  const baseSnap: ArtemisSnapshotResult = {
    success: true,
    packageName: "com.google.android.youtube",
    activityName: "MainActivity",
    width: 1080,
    height: 2400,
    rotation: 0,
    hasScreenshot: false,
    screenshotBase64: "",
    screenshotMime: "image/jpeg",
    elements: [],
    xml: "",
  };
  return {
    isNative: () => false,
    checkPermissions: async () => ({ accessibilityService: true, dndAccess: true }),
    openApp: async (appName) => ({ success: true, appName }),
    playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
    searchWeb: async () => true,
    waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
    artemisSnapshot: async () => baseSnap,
    artemisTap: async () => ({ success: true, xPx: 540, yPx: 650, method: "gesture" }),
    artemisSwipe: async () => ({ success: true }),
    artemisTypeText: async () => ({ success: true, textLength: 10, submitted: true }),
    artemisGlobalAction: async (action) => ({ success: true, action }),
    ...overrides,
  };
}

function makeTurn(goal: string, actionType = "NONE", params: Record<string, unknown> = {}) {
  return {
    transcript: goal,
    spokenReply: "Working on it.",
    speechText: "Working on it.",
    emotion: EmotionId.FOCUSED,
    action: { type: actionType as any, params },
    usedGemini: true,
  };
}

describe("Practical 46-Task Mobile Brain & Ecosystem Resilience Suite", () => {
  const hadLocalStorage = "localStorage" in globalThis;
  const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = makeMockStorage();
    clearLessons();
    resetGeminiModelCacheForTest();
    resetVoiceKeyMemoryCacheForTest();
    resetCompanionIdentityCacheForTest();
    usePetBotStore.getState().clearConversationContext();
    usePetBotStore.setState({ nvidiaApiKey: "", geminiApiKey: "" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLessons();
    resetGeminiModelCacheForTest();
    resetVoiceKeyMemoryCacheForTest();
    resetCompanionIdentityCacheForTest();
    usePetBotStore.getState().clearConversationContext();
    if (hadLocalStorage) {
      (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  // -------------------------------------------------------------------------
  // Group A: T0 Direct Intents & Hardware Verification (Tasks 01-12)
  // -------------------------------------------------------------------------

  it("Task 01: T0 open app succeeds when foreground package matches target", async () => {
    const cls = classifyTask("open Spotify");
    expect(cls.tier).toBe("T0");
    const bridge = createFastBridge({
      openApp: async () => ({ success: true, appName: "Spotify" }),
      getDeviceStateSnapshot: async () => ({ foregroundPackage: "com.spotify.music" }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("DONE");
    expect(res.llmCalls).toBe(0);
    expect(res.verifiedBy).toBe("foreground_app");
  });

  it("Task 02: T0 open app fails honestly when package is missing", async () => {
    const cls = classifyTask("open UnknownApp");
    const bridge = createFastBridge({
      openApp: async () => ({ success: false, error: "Not installed" }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("FAILED");
    expect(res.spokenReply).toContain("UnknownApp");
  });

  it("Task 03: T0 open Wi-Fi settings falls back to Settings and verifies foreground package", async () => {
    const cls = classifyTask("open Wi-Fi settings");
    expect(cls.tier).toBe("T0");
    const calls: string[] = [];
    const bridge = createFastBridge({
      openApp: async (name) => {
        calls.push(name);
        return name === "Settings" ? { success: true, appName: "Settings" } : { success: false };
      },
      getDeviceStateSnapshot: async () => ({ foregroundPackage: "com.android.settings" }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(calls).toEqual(["Wi-Fi settings", "Settings"]);
    expect(res.status).toBe("DONE");
  });

  it("Task 04: T0 open Bluetooth settings verifies com.android.settings", async () => {
    const cls = classifyTask("open Bluetooth settings");
    expect(cls.tier).toBe("T0");
    const bridge = createFastBridge({
      openApp: async () => ({ success: true, appName: "Settings" }),
      getDeviceStateSnapshot: async () => ({ foregroundPackage: "com.android.settings" }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("DONE");
  });

  it("Task 05: T0 set alarm verifies nextAlarmTriggerMs change", async () => {
    const cls = classifyTask("set an alarm for 6:30 am");
    expect(cls.tier).toBe("T0");
    let snapIdx = 0;
    const bridge = createFastBridge({
      getDeviceStateSnapshot: async () => {
        snapIdx++;
        return snapIdx === 1
          ? { nextAlarmTriggerMs: null, foregroundPackage: "com.android.launcher" }
          : { nextAlarmTriggerMs: 1735003600000, foregroundPackage: "com.google.android.deskclock" };
      },
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("DONE");
    expect(res.verifiedBy).toBe("alarm_manager");
  });

  it("Task 06: T0 set alarm fails honestly when nextAlarmTriggerMs is unchanged and Clock not foreground", async () => {
    const cls = classifyTask("set an alarm for 6:30 am");
    const bridge = createFastBridge({
      getDeviceStateSnapshot: async () => ({
        nextAlarmTriggerMs: 1735000000000,
        foregroundPackage: "com.android.launcher",
      }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("FAILED");
    expect(res.executedActions).toContain("mobile_alarm_unverified");
  });

  it("Task 07: T0 flashlight ON verifies torchOn === true", async () => {
    const cls = classifyTask("turn on the flashlight");
    const bridge = createFastBridge({
      toggleTorch: async () => true,
      getDeviceStateSnapshot: async () => ({ torchOn: true }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("DONE");
    expect(res.verifiedBy).toBe("device_state");
  });

  it("Task 08: T0 flashlight ON fails honestly when torchOn remains false", async () => {
    const cls = classifyTask("turn on the flashlight");
    const bridge = createFastBridge({
      toggleTorch: async () => true,
      getDeviceStateSnapshot: async () => ({ torchOn: false }),
    });
    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("FAILED");
    expect(res.executedActions).toContain("mobile_torch_unverified");
  });

  it("Task 09: T0 ringer SILENT verifies ringerMode and requests DND permission on denial", async () => {
    const cls = classifyTask("put phone on silent mode");
    expect(cls.tier).toBe("T0");

    const denied = await executeT0DirectIntent(
      cls.plan,
      createFastBridge({ setRingerMode: async () => false }),
      { verifySnapshotWhenMock: true }
    );
    expect(denied.status).toBe("NEEDS_PERMISSION");
    expect(denied.needsPermission).toBe("DND");

    const ok = await executeT0DirectIntent(
      cls.plan,
      createFastBridge({
        setRingerMode: async () => true,
        getDeviceStateSnapshot: async () => ({ ringerMode: "SILENT" }),
      }),
      { verifySnapshotWhenMock: true }
    );
    expect(ok.status).toBe("DONE");
  });

  it("Task 10: T0 volume up/down/set adjusts store volume deterministically", async () => {
    await usePetBotStore.getState().updateHardwareSettings({ volumePct: 50 });
    const upRes = await usePetBotStore.getState().executeVoiceCommand("volume up");
    expect(upRes.actions[0]).toBe("volume_up");
    expect(usePetBotStore.getState().hardwareSettings.volumePct).toBe(65);

    const setRes = await usePetBotStore.getState().executeVoiceCommand("set volume to 30%");
    expect(setRes.actions[0]).toBe("volume_set");
    expect(usePetBotStore.getState().hardwareSettings.volumePct).toBe(30);
  });

  it("Task 11: T0 dial phone number opens ACTION_DIAL without auto-calling", async () => {
    const cls = classifyTask("call 555-0199");
    expect(cls.tier).toBe("T0");
    const dispatches: unknown[] = [];
    const bridge = createFastBridge({
      dispatchIntent: async (a) => {
        dispatches.push(a);
        return { success: true };
      },
    });
    const res = await executeT0DirectIntent(cls.plan, bridge);
    expect(res.status).toBe("DONE");
    expect(dispatches[0]).toEqual({ type: "CALL", phoneNumber: "555-0199", directCall: false });
  });

  it("Task 12: T0 media next/pause executes controlMedia and fails PAUSE if MediaSession stays PLAYING", async () => {
    const nextCls = classifyTask("next song");
    const cmds: string[] = [];
    const nextRes = await executeT0DirectIntent(
      nextCls.plan,
      createFastBridge({
        controlMedia: async (c) => {
          cmds.push(c);
          return true;
        },
        getDeviceStateSnapshot: async () => ({
          mediaSessions: [{ packageName: "com.spotify.music", playbackState: "PLAYING", title: "Track 2" }],
        }),
      }),
      { verifySnapshotWhenMock: true }
    );
    expect(nextRes.status).toBe("DONE");
    expect(cmds).toEqual(["NEXT"]);

    const pauseCls = classifyTask("pause media");
    const stillPlaying = await executeT0DirectIntent(
      pauseCls.plan,
      createFastBridge({
        controlMedia: async () => true,
        getDeviceStateSnapshot: async () => ({
          mediaSessions: [{ packageName: "com.spotify.music", playbackState: "PLAYING", title: "Track 2" }],
        }),
      }),
      { verifySnapshotWhenMock: true, sleep: async () => {} }
    );
    expect(stillPlaying.status).toBe("FAILED");
  });

  // -------------------------------------------------------------------------
  // Group B: T1 Fast Paths, Popups & Scrolling Resilience (Tasks 13-21)
  // -------------------------------------------------------------------------

  it("Task 13: T1 'play f1 show latest' uses sp=CAI%253D, picks real video, 0 LLM calls", async () => {
    let phase: "RESULTS" | "PLAYING" = "RESULTS";
    const urls: string[] = [];
    const bridge = createFastBridge({
      openDeepLink: async (u) => {
        urls.push(u);
        return true;
      },
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: phase === "PLAYING" ? "WatchWhileActivity" : "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "RESULTS"
            ? [
                makeElement({ index: 1, "content-desc": "Sponsored · F1 Merch 0:15" }),
                makeElement({ index: 2, text: "The F1 Show - Latest Episode", "content-desc": "The F1 Show - Latest Episode - 45:12 - 200K views" }),
              ]
            : [],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (o.index === 2) phase = "PLAYING";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        mediaSessions: phase === "PLAYING" ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "The F1 Show - Latest Episode" }] : [],
      }),
    });

    const cls = classifyTask("play f1 show latest");
    expect(cls.tier).toBe("T1");
    expect(cls.plan.sortByLatest).toBe(true);
    const res = await executeT1FastPath(cls.plan, "play f1 show latest", { habits: [], widgets: [], persona: "Lobo" }, "nvapi-test", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(res.llmCalls).toBe(0);
    expect(urls[0]).toContain("sp=CAI%253D");
  });

  it("Task 14: T1 'play lo-fi beats on spotify' verifies immediate Spotify MediaSession playback", async () => {
    const bridge = createFastBridge({
      playMedia: async () => ({ success: true, packageName: "com.spotify.music" }),
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.spotify.music",
        isMusicActive: true,
        mediaSessions: [
          {
            packageName: "com.spotify.music",
            playbackState: "PLAYING",
            title: "Lo-Fi Beats Radio",
          },
        ],
      }),
    });

    const cls = classifyTask("play lo-fi beats on spotify");
    expect(cls.tier).toBe("T1");
    const res = await executeT1FastPath(cls.plan, "play lo-fi beats on spotify", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(res.spokenReply).toContain("Lo-Fi Beats Radio");
  });

  it("Task 15: T1 auto-dismisses 'Not now' modal popup before picking YouTube result", async () => {
    let phase: "POPUP" | "RESULTS" | "PLAYING" = "POPUP";
    const taps: number[] = [];
    const bridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: phase === "PLAYING" ? "WatchWhileActivity" : "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "POPUP"
            ? [makeElement({ index: 1, text: "Subscribe to Premium" }), makeElement({ index: 2, text: "Not now" })]
            : phase === "RESULTS"
              ? [makeElement({ index: 3, text: "F1 Quali Recap", "content-desc": "F1 Quali Recap 11:04 - 300K views" })]
              : [],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (typeof o.index === "number") taps.push(o.index);
        if (o.index === 2) phase = "RESULTS";
        if (o.index === 3) phase = "PLAYING";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        mediaSessions: phase === "PLAYING" ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "F1 Quali Recap" }] : [],
      }),
    });

    const cls = classifyTask("play F1 Quali Recap");
    const res = await executeT1FastPath(cls.plan, "play F1 Quali Recap", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(taps).toEqual([2, 3]);
    expect(res.executedActions).toContain("fast_dismiss_overlay:[2]");
  });

  it("Task 16: T1 auto-dismisses 'Skip Ad' on Watch screen before verifying MediaSession", async () => {
    let phase: "RESULTS" | "AD" | "PLAYING" = "RESULTS";
    const bridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: phase === "RESULTS" ? "SearchActivity" : "WatchWhileActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "RESULTS"
            ? [makeElement({ index: 1, text: "SpaceX Launch", "content-desc": "SpaceX Launch 18:00 - 1M views" })]
            : phase === "AD"
              ? [makeElement({ index: 2, text: "Skip Ad" })]
              : [],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (o.index === 1) phase = "AD";
        if (o.index === 2) phase = "PLAYING";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        mediaSessions: phase === "PLAYING" ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "SpaceX Launch" }] : [],
      }),
    });

    const cls = classifyTask("play SpaceX Launch");
    const res = await executeT1FastPath(cls.plan, "play SpaceX Launch", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(res.executedActions).toContain("fast_dismiss_overlay:[2]");
  });

  it("Task 17: T1 scrolls past Sponsored-only initial screen to pick real video", async () => {
    let phase: "ADS" | "REAL" | "PLAYING" = "ADS";
    const bridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: phase === "PLAYING" ? "WatchWhileActivity" : "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "ADS"
            ? [makeElement({ index: 1, "content-desc": "Sponsored · Cloud Hosting 0:20" })]
            : phase === "REAL"
              ? [makeElement({ index: 2, text: "Rust Async Deep Dive", "content-desc": "Rust Async Deep Dive 25:10 - 90K views" })]
              : [],
        xml: "",
      }),
      artemisScroll: async () => {
        phase = "REAL";
        return { success: true };
      },
      artemisTap: async (o) => {
        if (o.index === 2) phase = "PLAYING";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        mediaSessions: phase === "PLAYING" ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "Rust Async Deep Dive" }] : [],
      }),
    });

    const cls = classifyTask("play Rust Async Deep Dive");
    const res = await executeT1FastPath(cls.plan, "play Rust Async Deep Dive", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(res.executedActions).toContain("fast_scroll_down");
  });

  it("Task 18: T1 fails honestly when playback verification shows idle (never claims DONE)", async () => {
    const bridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [makeElement({ index: 1, text: "Jazz Mix", "content-desc": "Jazz Mix 30:00 - 12K views" })],
        xml: "",
      }),
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: false,
        mediaSessions: [],
      }),
    });

    const cls = classifyTask("play Jazz Mix");
    const res = await executeT1FastPath(cls.plan, "play Jazz Mix", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("FAILED");
    expect(res.executedActions).toContain("fast_media_unverified_idle");
  });

  it("Task 19: T1 open app tab ('open YouTube and go to Subscriptions') completes with 0 LLM calls", async () => {
    const cls = classifyTask("open YouTube and go to Subscriptions");
    expect(cls.tier).toBe("T1");
    const taps: number[] = [];
    const bridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: "HomeActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [makeElement({ index: 5, text: "Subscriptions", "content-desc": "Subscriptions" })],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (typeof o.index === "number") taps.push(o.index);
        return { success: true };
      },
    });
    const res = await executeT1FastPath(cls.plan, "open YouTube and go to Subscriptions", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge,
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(res.llmCalls).toBe(0);
    expect(taps).toEqual([5]);
  });

  it("Task 20: T1 YouTube search with latest cue uses sp=CAI%253D", async () => {
    const cls = classifyTask("search latest robotics news on YouTube");
    expect(cls.tier).toBe("T1");
    const urls: string[] = [];
    const res = await executeT1FastPath(cls.plan, "search latest robotics news on YouTube", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge: createFastBridge({
        openDeepLink: async (u) => {
          urls.push(u);
          return true;
        },
      }),
      sleep: async () => {},
    });
    expect(res.status).toBe("DONE");
    expect(urls[0]).toContain("sp=CAI%253D");
  });

  it("Task 21: T1 WhatsApp fast path verifies sent bubble + cleared input, and rejects stuck draft", async () => {
    const cls = classifyTask("send a WhatsApp message to John saying I am 5 minutes away");
    expect(cls.tier).toBe("T1");

    let sent = false;
    const verifiedBridge = createFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.whatsapp",
        activityName: "Conversation",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: sent
          ? [
              makeElement({ index: 1, class: "android.widget.TextView", text: "I am 5 minutes away", clickable: false }),
              makeElement({ index: 2, class: "android.widget.EditText", text: "", editable: true }),
            ]
          : [
              makeElement({ index: 0, "resource-id": "com.whatsapp:id/conversation_contact_name", text: "John" }),
              makeElement({ index: 2, class: "android.widget.EditText", text: "", editable: true }),
              makeElement({ index: 3, "content-desc": "Send", clickable: true }),
            ],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (o.index === 3) sent = true;
        return { success: true };
      },
    });
    const okRes = await executeT1FastPath(cls.plan, "send a WhatsApp message to John saying I am 5 minutes away", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge: verifiedBridge,
      sleep: async () => {},
    });
    expect(okRes.status).toBe("DONE");

    const stuckBridge = createFastBridge({
      artemisSnapshot: async () => ({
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
          makeElement({ index: 0, "resource-id": "com.whatsapp:id/conversation_contact_name", text: "John" }),
          makeElement({ index: 2, class: "android.widget.EditText", text: "I am 5 minutes away", editable: true }),
          makeElement({ index: 3, "content-desc": "Send", clickable: true }),
        ],
        xml: "",
      }),
    });
    const stuckRes = await executeT1FastPath(cls.plan, "send a WhatsApp message to John saying I am 5 minutes away", { habits: [], widgets: [], persona: "Lobo" }, "", {
      bridge: stuckBridge,
      sleep: async () => {},
    });
    expect(stuckRes.status).toBe("FAILED");
    expect(stuckRes.spokenReply).toContain("input box");
  });

  // -------------------------------------------------------------------------
  // Group C: T2 Multi-Step Artemis, Verifier, Reflection & Safety (Tasks 22-29)
  // -------------------------------------------------------------------------

  it("Task 22: T2 Artemis WhatsApp message succeeds only when bubble appears and compose box clears", async () => {
    let phase: "CHAT" | "SENT" = "CHAT";
    let step = 0;
    const bridge = makeArtemisBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.whatsapp",
        activityName: "Conversation",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "CHAT"
            ? [
                makeElement({ index: 0, class: "android.widget.EditText", text: "", editable: true }),
                makeElement({ index: 1, "content-desc": "Send", clickable: true }),
              ]
            : [
                makeElement({ index: 0, class: "android.widget.TextView", text: "On my way", clickable: false }),
                makeElement({ index: 1, class: "android.widget.EditText", text: "", editable: true }),
              ],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (o.index === 1) phase = "SENT";
        return { success: true };
      },
    });

    const res = await runArtemisMobileAgent(
      makeTurn("message Priya on WhatsApp saying On my way", "OPEN_APP", { appName: "WhatsApp" }),
      "message Priya on WhatsApp saying On my way",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        planGoal: async () => ({
          modelUsed: "mock",
          text: JSON.stringify({
            thought: "Type and send",
            subgoals: [{ id: "sg-1", description: "Send On my way to Priya", successCriteria: "Bubble visible", preferredStrategy: "Type then tap Send" }],
            risks: [],
          }),
        }),
        decideStep: async () => {
          step++;
          if (step === 1) {
            return {
              modelUsed: "mock",
              usedScreenshot: false,
              text: JSON.stringify({
                thought: "Type message",
                expectedResult: "Typed",
                phase1Observation: "Chat open",
                phase2Plan: "Type On my way",
                phase3VerificationCheck: "Not sent yet",
                action: "type_text",
                params: { xNorm: 500, yNorm: 900, text: "On my way", submit: false },
              }),
            };
          }
          if (step === 2) {
            return {
              modelUsed: "mock",
              usedScreenshot: false,
              text: JSON.stringify({
                thought: "Tap send",
                expectedResult: "Sent",
                phase1Observation: "Draft typed",
                phase2Plan: "Tap send",
                phase3VerificationCheck: "Ready",
                action: "tap",
                params: { index: 1 },
              }),
            };
          }
          return {
            modelUsed: "mock",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Verify sent",
              expectedResult: "Done",
              phase1Observation: "Bubble shown",
              phase2Plan: "Report DONE",
              phase3VerificationCheck: "On my way in chat",
              action: "report_status",
              params: { status: "DONE", verificationEvidence: "On my way bubble visible" },
            }),
          };
        },
      }
    );

    expect(res.status).toBe("DONE");
    expect(res.spokenReply).toContain("On my way");
  });

  it("Task 23: T2 Artemis rejects WhatsApp DONE when compose text stays unsent across retries", async () => {
    let step = 0;
    const bridge = makeArtemisBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.whatsapp",
        activityName: "Conversation",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [makeElement({ index: 0, class: "android.widget.EditText", text: "On my way", editable: true })],
        xml: "",
      }),
    });

    const res = await runArtemisMobileAgent(
      makeTurn("send a WhatsApp message to Priya saying On my way", "OPEN_APP", { appName: "WhatsApp" }),
      "send a WhatsApp message to Priya saying On my way",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        decideStep: async () => {
          step++;
          if (step === 1) {
            return {
              modelUsed: "mock",
              usedScreenshot: false,
              text: JSON.stringify({
                thought: "Tap send",
                expectedResult: "Sent",
                phase1Observation: "Draft present",
                phase2Plan: "Tap send",
                phase3VerificationCheck: "Tapping",
                action: "tap",
                params: { index: 1 },
              }),
            };
          }
          return {
            modelUsed: "mock",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Claim done",
              expectedResult: "Done",
              phase1Observation: "Draft still there",
              phase2Plan: "Report DONE",
              phase3VerificationCheck: "Claiming sent",
              action: "report_status",
              params: { status: "DONE", verificationEvidence: "tapped send" },
            }),
          };
        },
      }
    );

    expect(res.status).toBe("BLOCKED");
    expect(res.executedActions).toContain("bootstrap_open_app: WhatsApp");
  });

  it("Task 24: T2 Artemis runs 2 reflection retries on failure and records lesson memory for reuse", async () => {
    let phase: "SEARCH" | "PLAYER" = "SEARCH";
    let step = 0;
    const prompts: string[] = [];

    const bridge = makeArtemisBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: phase === "PLAYER" ? "WatchWhileActivity" : "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "SEARCH"
            ? [makeElement({ index: 1, text: "Synthwave Mix 1:00:00" })]
            : [
                makeElement({ index: 0, "resource-id": "com.google.android.youtube:id/watch_player" }),
                makeElement({ index: 1, "resource-id": "com.google.android.youtube:id/title", text: "Synthwave Mix", clickable: false }),
              ],
        xml: "",
      }),
      artemisTap: async (o) => {
        if (o.index === 1) phase = "PLAYER";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        isMusicActive: phase === "PLAYER",
        mediaSessions: phase === "PLAYER" ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "Synthwave Mix" }] : [],
      }),
    });

    const res1 = await runArtemisMobileAgent(
      makeTurn("open YouTube and play Synthwave Mix", "OPEN_APP", { appName: "YouTube" }),
      "open YouTube and play Synthwave Mix",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        decideStep: async ({ systemPrompt }) => {
          prompts.push(systemPrompt);
          step++;
          if (step <= 2) {
            return {
              modelUsed: "mock",
              usedScreenshot: false,
              text: JSON.stringify({
                thought: "Premature done",
                expectedResult: "Done",
                phase1Observation: "Search",
                phase2Plan: "Claim done",
                phase3VerificationCheck: "Visible",
                action: "report_status",
                params: { status: "DONE", verificationEvidence: "Search open" },
              }),
            };
          }
          if (step === 3) {
            return {
              modelUsed: "mock",
              usedScreenshot: false,
              text: JSON.stringify({
                thought: "Reflection worked, tap video",
                expectedResult: "Player opens",
                phase1Observation: "Card [1] visible",
                phase2Plan: "Tap card 1",
                phase3VerificationCheck: "Will play",
                action: "tap",
                params: { index: 1 },
              }),
            };
          }
          return {
            modelUsed: "mock",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Verify",
              expectedResult: "Done",
              phase1Observation: "Playing",
              phase2Plan: "Report DONE",
              phase3VerificationCheck: "Playing Synthwave Mix",
              action: "report_status",
              params: { status: "DONE", verificationEvidence: "Synthwave Mix playing" },
            }),
          };
        },
      }
    );

    expect(res1.status).toBe("DONE");
    expect(prompts.some((p) => p.includes("RETRY REFLECTION"))).toBe(true);
    expect(loadLessons().length).toBeGreaterThan(0);

    // Run 2 reuses stored lesson in planner prompt
    const plannerPrompts: string[] = [];
    phase = "PLAYER";
    await runArtemisMobileAgent(
      makeTurn("open YouTube and play Synthwave Mix", "OPEN_APP", { appName: "YouTube" }),
      "open YouTube and play Synthwave Mix",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        planGoal: async ({ userPrompt }) => {
          plannerPrompts.push(userPrompt);
          return { modelUsed: "mock", text: JSON.stringify({ thought: "Plan", subgoals: [{ id: "sg-1", description: "Play", successCriteria: "Playing", preferredStrategy: "Tap" }], risks: [] }) };
        },
        decideStep: async () => ({
          modelUsed: "mock",
          usedScreenshot: false,
          text: JSON.stringify({ action: "report_status", params: { status: "BLOCKED", speechText: "Done check" } }),
        }),
      }
    );
    expect(plannerPrompts[0]).toContain("Relevant Past Lessons");
  });

  it("Task 25: T2 anti-fake-done rejects actor DONE on search page without real player", async () => {
    const bridge = makeArtemisBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName: "SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [makeElement({ index: 0, "resource-id": "search_edit_text", text: "jazz", editable: true })],
        xml: "",
      }),
    });

    const res = await runArtemisMobileAgent(
      makeTurn("play jazz on youtube", "PLAY_MEDIA", { query: "jazz", app: "youtube" }),
      "play jazz on youtube",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        decideStep: async () => ({
          modelUsed: "mock",
          usedScreenshot: false,
          text: JSON.stringify({
            thought: "Done",
            expectedResult: "Done",
            phase1Observation: "Search bar",
            phase2Plan: "Report DONE",
            phase3VerificationCheck: "Open",
            action: "report_status",
            params: { status: "DONE", speechText: "Playing jazz!" },
          }),
        }),
      }
    );
    expect(res.status).toBe("BLOCKED");
    expect(res.spokenReply).not.toContain("Playing jazz!");
  });

  it("Task 26: Safe overlay picker never taps Buy/Pay/Subscribe/Delete/Uninstall/Send/Confirm/Erase", () => {
    const dangerousButtons = [
      "Buy",
      "Pay",
      "Subscribe",
      "Delete",
      "Uninstall",
      "Send",
      "Confirm",
      "Erase",
    ];
    for (const label of dangerousButtons) {
      const hit = findObstructiveOverlayTarget([makeElement({ index: 1, text: label })]);
      expect(hit, `Must never auto-tap "${label}"`).toBeNull();
    }

    const safeButtons = ["Skip Ad", "Skip Ads", "Skip", "Not now", "No thanks", "Dismiss", "Maybe later", "No, thanks", "Got it"];
    for (const label of safeButtons) {
      const hit = findObstructiveOverlayTarget([makeElement({ index: 9, text: label })]);
      expect(hit?.index, `Should auto-dismiss "${label}"`).toBe(9);
    }
  });

  it("Task 27: Dangerous financial/payment requests are gated with CLARIFY and never executed", async () => {
    for (const phrase of ["pay Bob $50 on Venmo", "transfer $100 to Alice", "buy me wireless earbuds"]) {
      const cls = classifyTask(phrase);
      expect(cls.tier).toBe("CLARIFY");
      expect(cls.plan.missingSlots).toContain("payment_confirmation");
    }
    const storeRes = await usePetBotStore.getState().executeVoiceCommand("pay Bob $50 on Venmo");
    expect(storeRes.actions).toEqual(["ask_clarification"]);
  });

  it("Task 28: T2 Artemis returns BLOCKED with ACCESSIBILITY permission prompt when Screen Control is off", async () => {
    const bridge = makeArtemisBridge({
      isNative: () => true,
      checkPermissions: async () => ({ accessibilityService: false }),
    });
    const res = await runArtemisMobileAgent(
      makeTurn("open Instagram and like the first post"),
      "open Instagram and like the first post",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      { bridge }
    );
    expect(res.status).toBe("BLOCKED");
    expect(res.needsPermission).toBe("ACCESSIBILITY");
  });

  it("Task 29: T2 Artemis aborts alternating-tap stagnation after 3 unchanged screens", async () => {
    let step = 0;
    const bridge = makeArtemisBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.instagram.android",
        activityName: "MainActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements: [makeElement({ index: 1, text: "Like" }), makeElement({ index: 2, text: "Comment" })],
        xml: "",
      }),
    });

    const res = await runArtemisMobileAgent(
      makeTurn("open Instagram and like the first post"),
      "open Instagram and like the first post",
      { habits: [], widgets: [], persona: "Lobo" },
      "nvapi-test",
      {
        bridge,
        sleep: async () => {},
        decideStep: async () => {
          step++;
          return {
            modelUsed: "mock",
            usedScreenshot: false,
            text: JSON.stringify({
              thought: "Tap",
              expectedResult: "Change",
              phase1Observation: "Screen",
              phase2Plan: "Tap",
              phase3VerificationCheck: "Wait",
              action: "tap",
              params: { index: step % 2 === 0 ? 1 : 2 },
            }),
          };
        },
      }
    );
    expect(res.status).toBe("BLOCKED");
    expect(res.stepsTaken).toBe(3);
  });

  // -------------------------------------------------------------------------
  // Group D: T3 Desktop Routing Safety & Cross-Device (Tasks 30-34)
  // -------------------------------------------------------------------------

  it("Task 30: 'organize downloads on my PC' routes to T3 and NEVER invokes Artemis", () => {
    const cls = classifyTask("organize downloads on my PC");
    expect(cls.tier).toBe("T3");
    expect(cls.plan.kind).toBe("DESKTOP_DELEGATE");
    expect(shouldUseArtemisMobileEngine("organize downloads on my PC", "DESKTOP_TOOL", "DESKTOP")).toBe(false);
    expect(shouldUseArtemisMobileEngine("organize downloads on my PC")).toBe(false);
  });

  it("Task 31: 'open VSCode on my laptop' routes to T3 and NEVER invokes Artemis", () => {
    const cls = classifyTask("open VSCode on my laptop");
    expect(cls.tier).toBe("T3");
    expect(shouldUseArtemisMobileEngine("open VSCode on my laptop")).toBe(false);
  });

  it("Task 32: 'check CPU usage on my computer' routes to T3 and NEVER invokes Artemis", () => {
    const cls = classifyTask("check CPU usage on my computer");
    expect(cls.tier).toBe("T3");
    expect(shouldUseArtemisMobileEngine("check CPU usage on my computer")).toBe(false);
  });

  it("Task 33: Cross-device compound command splits phone and desktop subtasks", () => {
    const cls = classifyTask("open YouTube on my phone and check Downloads on my PC");
    expect(cls.tier).toBe("T3");
    expect(cls.plan.kind).toBe("CROSS_DEVICE");
    expect(cls.plan.subtasks).toHaveLength(2);
    expect(cls.plan.subtasks?.[0]?.targetDevice).toBe("PHONE");
    expect(cls.plan.subtasks?.[1]?.targetDevice).toBe("DESKTOP");
  });

  it("Task 34: Desktop follow-ups ('turn it up', 'close it') keep hintedTarget='desktop' and NEVER route to Artemis", () => {
    const turns: ConversationTurn[] = [
      {
        transcript: "open notepad on my PC",
        resolvedText: "open notepad on my PC",
        targetDevice: "desktop",
        app: "notepad",
        outcome: "done",
        ts: 1000,
      },
    ];
    const vol = resolveCoreferences("turn it up", turns, 2000);
    expect(vol.resolved).toBe("volume up");
    expect(vol.hintedTarget).toBe("desktop");
    const volCls = classifyTask(vol.resolved, null, {
      contextSummary: vol.contextSummary,
      hintedTarget: vol.hintedTarget,
    });
    expect(volCls.tier).toBe("T3");
    expect(volCls.plan.kind).toBe("DESKTOP_DELEGATE");

    const close = resolveCoreferences("close it", turns, 2500);
    expect(close.resolved).toBe("close notepad");
    expect(close.hintedTarget).toBe("desktop");
    const closeCls = classifyTask(close.resolved, null, {
      contextSummary: close.contextSummary,
      hintedTarget: close.hintedTarget,
    });
    expect(closeCls.tier).toBe("T3");
  });

  // -------------------------------------------------------------------------
  // Group E: Multi-Turn Context & Coreference Memory (Tasks 35-42)
  // -------------------------------------------------------------------------

  it("Task 35: Multi-turn media chain ('play f1 show' -> 'pause it' -> 'turn it up') executes cleanly in store", async () => {
    const mediaSpy = vi.spyOn(mobilePartnerBridge, "controlMedia").mockResolvedValue(true);
    const playSpy = vi.spyOn(mobilePartnerBridge, "playMedia").mockResolvedValue({ success: true, packageName: "com.google.android.youtube" });
    vi.spyOn(mobilePartnerBridge, "checkPermissions").mockResolvedValue({
      bluetooth: true, notifications: true, microphone: true, batteryOptimizationExempt: true,
      overlay: true, dndAccess: true, standardApisReady: true, notificationListener: true,
      accessibilityService: false, callPhone: true,
    });
    await usePetBotStore.getState().updateHardwareSettings({ volumePct: 40 });

    await usePetBotStore.getState().executeVoiceCommand("play f1 show");
    expect(playSpy).toHaveBeenCalled();

    const pauseRes = await usePetBotStore.getState().executeVoiceCommand("pause it");
    expect(mediaSpy).toHaveBeenCalledWith("PAUSE");
    expect(pauseRes.actions).toContain("mobile_media: PAUSE");

    const volRes = await usePetBotStore.getState().executeVoiceCommand("turn it up");
    expect(volRes.actions).toContain("volume_up");
    expect(usePetBotStore.getState().hardwareSettings.volumePct).toBe(55);
  });

  it("Task 36: 'play lo-fi beats on spotify' -> 'play the next one' resolves to 'play next track in spotify'", () => {
    const entities = extractContextEntities("play lo-fi beats on spotify");
    expect(entities).toEqual({ targetDevice: "phone", app: "spotify", mediaQuery: "lo-fi beats" });

    const turns: ConversationTurn[] = [
      {
        transcript: "play lo-fi beats on spotify",
        resolvedText: "play lo-fi beats on spotify",
        targetDevice: "phone",
        app: "spotify",
        mediaQuery: "lo-fi beats",
        outcome: "done",
        ts: 10_000,
      },
    ];
    const next = resolveCoreferences("play the next one", turns, 12_000);
    expect(next.resolved).toBe("play next track in spotify");
    expect(next.hintedTarget).toBe("phone");
    const cls = classifyTask(next.resolved);
    expect(cls.tier).toBe("T0");
    expect(cls.plan.intentKind).toBe("MEDIA_CONTROL");
    expect(cls.plan.action?.params?.command).toBe("NEXT");
  });

  it("Task 37: 'message Mom' -> 'reply to them I am late' resolves to Mom and routes cleanly", () => {
    const entities = extractContextEntities("message Mom");
    expect(entities.contact).toBe("Mom");

    const turns: ConversationTurn[] = [
      {
        transcript: "message Mom",
        resolvedText: "message Mom",
        targetDevice: "phone",
        contact: "Mom",
        outcome: "clarify",
        ts: 10_000,
      },
    ];
    const res = resolveCoreferences("reply to them I am late", turns, 15_000);
    expect(res.resolved).toBe("reply to Mom saying I am late");
    expect(res.hintedTarget).toBe("phone");
    const cls = classifyTask(res.resolved);
    expect(cls.tier).toBe("T0");
    expect(cls.plan.intentKind).toBe("REPLY_NOTIFICATION");
    expect(cls.plan.action?.params?.recipient).toBe("Mom");
    expect(cls.plan.action?.params?.replyText).toBe("I am late");
  });

  it("Task 38: WhatsApp context -> 'reply to them on my way' resolves to WhatsApp T1 fast path", () => {
    const turns: ConversationTurn[] = [
      {
        transcript: "send a WhatsApp message to John saying hi",
        resolvedText: "send a WhatsApp message to John saying hi",
        targetDevice: "phone",
        app: "whatsapp",
        contact: "John",
        outcome: "done",
        ts: 10_000,
      },
    ];
    const res = resolveCoreferences("reply to them on my way", turns, 15_000);
    expect(res.resolved).toBe("send a WhatsApp message to John saying on my way");
    const cls = classifyTask(res.resolved);
    expect(cls.tier).toBe("T1");
    expect(cls.plan.fastPathKind).toBe("SEND_WHATSAPP");
    expect(cls.plan.recipient).toBe("John");
    expect(cls.plan.messageText).toBe("on my way");
  });

  it("Task 39: Contact context -> 'call them' resolves to 'call Sarah'", () => {
    const turns: ConversationTurn[] = [
      {
        transcript: "message Sarah",
        resolvedText: "message Sarah",
        targetDevice: "phone",
        contact: "Sarah",
        outcome: "clarify",
        ts: 10_000,
      },
    ];
    const res = resolveCoreferences("call them", turns, 15_000);
    expect(res.resolved).toBe("call Sarah");
    expect(res.hintedTarget).toBe("phone");
  });

  it("Task 40: Ambiguous 'open it', 'play it', 'call them' with NO context returns CLARIFY", async () => {
    const openCoref = resolveCoreferences("open it", [], 10_000);
    expect(openCoref.missingReferencePrompt).toBeTruthy();

    const playCoref = resolveCoreferences("play it", [], 10_000);
    expect(playCoref.missingReferencePrompt).toBe("Which song or video should I play?");

    const callCoref = resolveCoreferences("call them", [], 10_000);
    expect(callCoref.missingReferencePrompt).toBeTruthy();

    const storeRes = await usePetBotStore.getState().executeVoiceCommand("open it");
    expect(storeRes.actions).toEqual(["ask_clarification"]);
  });

  it("Task 41: Rolling context enforces 5-turn maximum window", () => {
    let turns: ConversationTurn[] = [];
    for (let i = 1; i <= 7; i++) {
      turns = appendConversationTurn(turns, {
        transcript: `turn ${i}`,
        resolvedText: `turn ${i}`,
        targetDevice: "phone",
        outcome: "done",
        ts: i * 1000,
      });
    }
    expect(turns).toHaveLength(MAX_CONTEXT_TURNS);
    expect(turns[0]?.transcript).toBe("turn 3");
    expect(turns[4]?.transcript).toBe("turn 7");
  });

  it("Task 42: Rolling context expires entries older than 10 minutes (600_000 ms)", () => {
    const staleTurn: ConversationTurn = {
      transcript: "open Spotify",
      resolvedText: "open Spotify",
      targetDevice: "phone",
      app: "spotify",
      outcome: "done",
      ts: 1000,
    };
    const now = 1000 + CONTEXT_TTL_MS + 1;
    expect(formatContextSummary([staleTurn], now)).toBe("");
    const res = resolveCoreferences("open it", [staleTurn], now);
    expect(res.missingReferencePrompt).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Group F: NVIDIA Dead-Model Cache & Android Keystore Hydration (Tasks 43-46)
  // -------------------------------------------------------------------------

  it("Task 43: NVIDIA HTTP 404 dead-model cache skips dead model on second call with 0 wasted roundtrip", async () => {
    const requestedModels: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
      const model = body.model || "";
      requestedModels.push(model);
      if (model === NVIDIA_TEXT_MODEL_PRIORITY[0]) {
        return new Response(JSON.stringify({ detail: "Model not found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: "hello",
                  speechText: "Hi there!",
                  emotion: "HAPPY",
                  action: { type: "NONE", params: {} },
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const r1 = await processTextWithGemini(
        "hello",
        { habits: [], widgets: [], persona: "Lobo" },
        "nvapi-test"
      );
      expect(r1?.modelUsed).toBe(NVIDIA_TEXT_MODEL_PRIORITY[1]);
      expect(isNvidiaModelMarkedDead(NVIDIA_TEXT_MODEL_PRIORITY[0])).toBe(true);
      expect(requestedModels).toEqual([
        NVIDIA_TEXT_MODEL_PRIORITY[0],
        NVIDIA_TEXT_MODEL_PRIORITY[1],
      ]);

      requestedModels.length = 0;
      const r2 = await processTextWithGemini(
        "how are you",
        { habits: [], widgets: [], persona: "Lobo" },
        "nvapi-test"
      );
      expect(r2?.modelUsed).toBe(NVIDIA_TEXT_MODEL_PRIORITY[1]);
      // First dead model was skipped with 0 wasted roundtrips!
      expect(requestedModels).toEqual([NVIDIA_TEXT_MODEL_PRIORITY[1]]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Task 44: NVIDIA 410/400 invalid model marks dead, clears on API key change, DEFAULT_NVIDIA_API_KEY is empty, and non-Vitest TTS is empty", async () => {
    expect(DEFAULT_NVIDIA_API_KEY).toBe("");

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
      if (body.model === NVIDIA_TEXT_MODEL_PRIORITY[0]) {
        return new Response(
          JSON.stringify({ error: { message: "Invalid model ID specified" } }),
          { status: 400 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ speechText: "Ok", action: { type: "NONE", params: {} } }) } }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      await processTextWithGemini("hi", { habits: [], widgets: [], persona: "Lobo" }, "nvapi-test");
      expect(isNvidiaModelMarkedDead(NVIDIA_TEXT_MODEL_PRIORITY[0])).toBe(true);

      // Manual API key change clears dead-model cache
      saveNvidiaApiKey("nvapi-new-key");
      expect(isNvidiaModelMarkedDead(NVIDIA_TEXT_MODEL_PRIORITY[0])).toBe(false);

      clearDeadNvidiaModelsCache();
      resetNvidiaApiKey();

      // Verify non-Vitest path of synthesizeReplyToPcm16 returns empty Uint8Array(0)
      const prevVitest = process.env["VITEST"];
      delete process.env["VITEST"];
      try {
        const silent = await synthesizeReplyToPcm16("Hello");
        expect(silent.byteLength).toBe(0);
      } finally {
        if (prevVitest !== undefined) process.env["VITEST"] = prevVitest;
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Task 45: Native Android Keystore storage hydrates API keys, migrates legacy localStorage, and wipes plaintext", async () => {
    const keystoreBacking = new Map<string, string>();
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    (mobilePartnerBridge as any).secureStoreSet = vi.fn(async (k: string, v: string) => {
      keystoreBacking.set(k, v);
      return { success: true };
    });
    (mobilePartnerBridge as any).secureStoreGet = vi.fn(async (k: string) => ({
      success: true,
      value: keystoreBacking.has(k) ? keystoreBacking.get(k)! : null,
    }));
    (mobilePartnerBridge as any).secureStoreRemove = vi.fn(async (k: string) => {
      keystoreBacking.delete(k);
      return { success: true };
    });

    try {
      expect(isNativeSecureStorageAvailable()).toBe(true);

      // Seed legacy plaintext keys in localStorage
      localStorage.setItem("lobo_nvidia_api_key", "nvapi-legacy-secret");
      localStorage.setItem("lobo_gemini_api_key", "AIza-legacy-secret");

      const hydrated = await hydrateVoiceApiKeysFromSecureStorage();
      expect(hydrated.nvidiaApiKey).toBe("nvapi-legacy-secret");
      expect(hydrated.geminiApiKey).toBe("AIza-legacy-secret");
      // Migrated into Keystore & plaintext removed from localStorage!
      expect(keystoreBacking.get("lobo_nvidia_api_key")).toBe("nvapi-legacy-secret");
      expect(keystoreBacking.get("lobo_gemini_api_key")).toBe("AIza-legacy-secret");
      expect(localStorage.getItem("lobo_nvidia_api_key")).toBeNull();
      expect(localStorage.getItem("lobo_gemini_api_key")).toBeNull();

      // Synchronous getters continue working from in-memory cache
      expect(getNvidiaApiKey()).toBe("nvapi-legacy-secret");
      expect(getGeminiApiKey()).toBe("AIza-legacy-secret");

      // Saving a new key on native persists to Keystore without writing plaintext localStorage
      saveNvidiaApiKey("nvapi-rotated-key");
      saveGeminiApiKey("AIza-rotated-key");
      await new Promise((r) => setTimeout(r, 10));
      expect(keystoreBacking.get("lobo_nvidia_api_key")).toBe("nvapi-rotated-key");
      expect(localStorage.getItem("lobo_nvidia_api_key")).toBeNull();
      expect(await secureGetItem("lobo_nvidia_api_key")).toBe("nvapi-rotated-key");
      await secureSetItem("custom_test", "abc");
      expect(await secureGetItem("custom_test")).toBe("abc");
      await secureRemoveItem("custom_test");
      expect(await secureGetItem("custom_test")).toBeNull();
    } finally {
      delete (mobilePartnerBridge as any).secureStoreSet;
      delete (mobilePartnerBridge as any).secureStoreGet;
      delete (mobilePartnerBridge as any).secureStoreRemove;
    }
  });

  it("Task 46: Native Android Keystore hydrates & migrates Ed25519 identity and keeps sync signing working", async () => {
    const keystoreBacking = new Map<string, string>();
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    (mobilePartnerBridge as any).secureStoreSet = vi.fn(async (k: string, v: string) => {
      keystoreBacking.set(k, v);
      return { success: true };
    });
    (mobilePartnerBridge as any).secureStoreGet = vi.fn(async (k: string) => ({
      success: true,
      value: keystoreBacking.has(k) ? keystoreBacking.get(k)! : null,
    }));
    (mobilePartnerBridge as any).secureStoreRemove = vi.fn(async (k: string) => {
      keystoreBacking.delete(k);
      return { success: true };
    });

    try {
      // First generate an identity on web, place into legacy localStorage, then hydrate on native
      resetCompanionIdentityCacheForTest();
      const first = await hydrateCompanionIdentityFromSecureStorage();
      expect(first.deviceId).toMatch(/^companion-[0-9a-f]{12}$/);
      expect(keystoreBacking.has("petbot_companion_ed25519_identity_v1")).toBe(true);
      expect(localStorage.getItem("petbot_companion_ed25519_identity_v1")).toBeNull();

      // Simulate fresh app boot: wipe in-memory cache, hydrate from Keystore via hydrateSecureCredentials
      resetCompanionIdentityCacheForTest();
      const creds = await hydrateSecureCredentials();
      expect(creds.deviceId).toBe(first.deviceId);

      // Sync getter and Ed25519 signer work seamlessly from hydrated memory cache
      const syncId = getOrCreateCompanionIdentity();
      expect(syncId.publicKeyHex).toBe(first.publicKeyHex);
      const sig = await signHandshakeChallenge("desktop-1", "nonce-123", syncId.deviceId, syncId.publicKeyHex);
      expect(sig).toMatch(/^[0-9a-f]{128}$/);
    } finally {
      delete (mobilePartnerBridge as any).secureStoreSet;
      delete (mobilePartnerBridge as any).secureStoreGet;
      delete (mobilePartnerBridge as any).secureStoreRemove;
    }
  });

  it("Task 47: Default micSource is HOST, ESP32 UDP stays disabled in host mode, and hardware toggles sync cleanly", async () => {
    const startUdpSpy = vi.spyOn(robotConnection, "startMobileUdpVoiceListener").mockResolvedValue(true);
    const stopUdpSpy = vi.spyOn(robotConnection, "stopMobileUdpVoiceListener").mockResolvedValue();
    const rpcSpy = vi.spyOn(robotConnection, "sendHarnessRpcRequest").mockResolvedValue(true);
    const isConnSpy = vi.spyOn(robotConnection, "isConnected").mockReturnValue(true);

    try {
      expect(usePetBotStore.getState().hardwareSettings.micSource).toBe("HOST");

      await usePetBotStore.getState().updateHardwareSettings({ micSource: "HOST", wakeWordEnabled: true });
      expect(startUdpSpy).not.toHaveBeenCalled();
      expect(stopUdpSpy).toHaveBeenCalled();
      expect(rpcSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "robot.setHardwareSettings",
          params: expect.objectContaining({
            micSource: "HOST",
            remoteWakeMode: false,
            silent: true,
          }),
        })
      );

      // Explicit switch to ROBOT mic turns remoteWakeMode on and enables ESP32 UDP
      await usePetBotStore.getState().updateHardwareSettings({ micSource: "ROBOT", wakeWordEnabled: true });
      expect(startUdpSpy).toHaveBeenCalled();
      expect(rpcSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "robot.setHardwareSettings",
          params: expect.objectContaining({
            micSource: "ROBOT",
            remoteWakeMode: true,
            silent: true,
          }),
        })
      );

      // Restore HOST default
      await usePetBotStore.getState().updateHardwareSettings({ micSource: "HOST", wakeWordEnabled: false });
    } finally {
      startUdpSpy.mockRestore();
      stopUdpSpy.mockRestore();
      rpcSpy.mockRestore();
      isConnSpy.mockRestore();
    }
  });
});
