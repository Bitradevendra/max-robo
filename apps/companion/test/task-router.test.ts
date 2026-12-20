import { describe, expect, it, vi } from "vitest";
import { classifyTask, type TaskTier } from "../src/agent/task-router.js";
import {
  buildYouTubeSearchUrl,
  executeT0DirectIntent,
  executeT1FastPath,
  findObstructiveOverlayTarget,
  pickDeterministicYouTubeResult,
  type FastPathBridgeAdapter,
} from "../src/agent/fast-paths.js";
import type { ArtemisElement, ArtemisSnapshotResult } from "../src/mobile-harness/mobile-partner-bridge.js";
import { mobilePartnerBridge } from "../src/mobile-harness/mobile-partner-bridge.js";
import { robotConnection } from "../src/services/robot-connection.js";
import {
  processTextWithGemini,
  resetGeminiModelCacheForTest,
  resetPcLanSttCooldownForTest,
  transcribeWithPcLanStt,
  pcm16ToWavBytes,
} from "../src/services/gemini-voice-client.js";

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

function createMockFastBridge(overrides: Partial<FastPathBridgeAdapter> = {}): FastPathBridgeAdapter {
  const defaultSnap: ArtemisSnapshotResult = {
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
    artemisSnapshot: async () => defaultSnap,
    artemisTap: async () => ({ success: true, xPx: 540, yPx: 650, method: "accessibility" }),
    artemisTypeText: async () => ({ success: true, textLength: 5, submitted: false }),
    ...overrides,
  };
}

describe("WS-B Task Router & Fast Paths", () => {
  it("classifies >=25 realistic utterances accurately across T0, T1, T2, T3, CHAT, and CLARIFY", () => {
    const cases: Array<{ utterance: string; expectedTier: TaskTier; check?: (plan: ReturnType<typeof classifyTask>["plan"]) => void }> = [
      // T0 direct intents (no LLM loop)
      { utterance: "turn on the flashlight", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("TORCH") },
      { utterance: "flashlight off", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("TORCH") },
      { utterance: "put my phone on silent mode", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("RINGER") },
      { utterance: "set an alarm for 6:30 am", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("ALARM") },
      { utterance: "set a timer for 5 minutes", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("TIMER") },
      { utterance: "call 555-0199", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("CALL") },
      { utterance: "navigate to SFO airport", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("NAVIGATE") },
      { utterance: "pause music", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("MEDIA_CONTROL") },
      { utterance: "next song", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("MEDIA_CONTROL") },
      { utterance: "open Spotify", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("OPEN_APP") },
      { utterance: "read my notifications", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("READ_NOTIFICATIONS") },
      { utterance: "save a quick note buy milk", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("ROBOT_NOTE") },
      { utterance: "open Habits Tracker", expectedTier: "T0", check: (p) => expect(p.intentKind).toBe("ROBOT_WIDGET") },

      // T1 intent + deterministic finisher
      { utterance: "play F1 highlights on YouTube", expectedTier: "T1", check: (p) => expect(p.fastPathKind).toBe("PLAY_MEDIA") },
      {
        utterance: "Hey Max play the latest MKBHD video on YouTube",
        expectedTier: "T1",
        check: (p) => {
          expect(p.fastPathKind).toBe("PLAY_MEDIA");
          expect(p.sortByLatest).toBe(true);
        },
      },
      { utterance: "listen to Daft Punk on Spotify", expectedTier: "T1", check: (p) => expect(p.app).toBe("spotify") },
      { utterance: "search for mechanical keyboards on Google", expectedTier: "T1", check: (p) => expect(p.fastPathKind).toBe("SEARCH_WEB") },
      { utterance: "open YouTube and go to Subscriptions", expectedTier: "T1", check: (p) => expect(p.fastPathKind).toBe("OPEN_APP_TAB") },
      {
        utterance: "send a WhatsApp message to John saying I am 5 minutes away",
        expectedTier: "T1",
        check: (p) => {
          expect(p.fastPathKind).toBe("SEND_WHATSAPP");
          expect(p.recipient).toBe("John");
          expect(p.messageText).toBe("I am 5 minutes away");
        },
      },

      // T2 planned multi-step
      { utterance: "open Instagram and like the first post", expectedTier: "T2" },
      { utterance: "check my Gmail for flight confirmation and summarize it", expectedTier: "T2" },
      { utterance: "open YouTube and subscribe to MKBHD", expectedTier: "T2" },
      { utterance: "change my Wi-Fi settings and connect to office", expectedTier: "T2" },

      // T3 desktop & cross-device
      { utterance: "organize downloads on my PC", expectedTier: "T3", check: (p) => expect(p.kind).toBe("DESKTOP_DELEGATE") },
      { utterance: "open VSCode on my laptop", expectedTier: "T3", check: (p) => expect(p.kind).toBe("DESKTOP_DELEGATE") },
      {
        utterance: "open YouTube on my phone and check Downloads on my PC",
        expectedTier: "T3",
        check: (p) => {
          expect(p.kind).toBe("CROSS_DEVICE");
          expect(p.subtasks?.length).toBe(2);
        },
      },

      // CHAT / info questions
      { utterance: "what is the capital of France?", expectedTier: "CHAT" },
      { utterance: "explain quantum computing in one sentence", expectedTier: "CHAT" },
      { utterance: "tell me a joke", expectedTier: "CHAT" },

      // CLARIFY (missing slots & never guess recipients/payments)
      { utterance: "send a WhatsApp message", expectedTier: "CLARIFY", check: (p) => expect(p.missingSlots).toContain("recipient") },
      { utterance: "send a message to Alice saying hi", expectedTier: "CLARIFY", check: (p) => expect(p.missingSlots).toContain("app") },
      { utterance: "WhatsApp Sarah", expectedTier: "CLARIFY", check: (p) => expect(p.missingSlots).toContain("messageText") },
      { utterance: "open the app", expectedTier: "CLARIFY", check: (p) => expect(p.missingSlots).toContain("app") },
      { utterance: "pay Bob $50 on Venmo", expectedTier: "CLARIFY", check: (p) => expect(p.missingSlots).toContain("payment_confirmation") },
    ];

    expect(cases.length).toBeGreaterThanOrEqual(25);
    for (const item of cases) {
      const result = classifyTask(item.utterance);
      expect(result.tier, `Utterance "${item.utterance}"`).toBe(item.expectedTier);
      item.check?.(result.plan);
    }
  });

  it("builds YouTube search URL with sp=CAI%253D for latest/new/today/recent goals", async () => {
    const latestUrl = buildYouTubeSearchUrl("F1 highlights", true);
    expect(latestUrl).toBe("https://www.youtube.com/results?search_query=F1%20highlights&sp=CAI%253D");

    const normalUrl = buildYouTubeSearchUrl("F1 highlights", false);
    expect(normalUrl).toBe("https://www.youtube.com/results?search_query=F1%20highlights");
    expect(normalUrl).not.toContain("sp=CAI%253D");

    for (const phrase of [
      "play latest tech news on YouTube",
      "watch new F1 video on YouTube",
      "play today's space launch on YouTube",
      "play recent AI podcast on YouTube",
    ]) {
      const cls = classifyTask(phrase);
      expect(cls.tier).toBe("T1");
      expect(cls.plan.sortByLatest).toBe(true);
    }
  });

  it("deterministic picker skips Sponsored, Ad, and Shorts shelf and picks first real video", () => {
    const elements: ArtemisElement[] = [
      makeElement({
        index: 1,
        text: "Search YouTube",
        "content-desc": "Search",
        "resource-id": "com.google.android.youtube:id/menu_search",
      }),
      makeElement({
        index: 2,
        text: "Sponsored",
        "content-desc": "Sponsored · Buy Fast VPN Today 0:30 Visit advertiser",
        "resource-id": "com.google.android.youtube:id/ad_badge",
      }),
      makeElement({
        index: 3,
        text: "Shorts",
        "content-desc": "Shorts shelf",
        "resource-id": "com.google.android.youtube:id/shorts_shelf",
      }),
      makeElement({
        index: 4,
        text: "F1 Race Highlights | Latest",
        "content-desc": "F1 Race Highlights | Latest - 12:45 - 420K views",
        "resource-id": "com.google.android.youtube:id/video_card",
      }),
      makeElement({
        index: 5,
        text: "Another F1 Video",
        "content-desc": "Another F1 Video - 8:10 - 10K views",
        "resource-id": "com.google.android.youtube:id/video_card",
      }),
    ];

    const picked = pickDeterministicYouTubeResult(elements, "F1 highlights");
    expect(picked).not.toBeNull();
    expect(picked?.index).toBe(4);
    expect(picked?.text).toContain("F1 Race Highlights");
  });

  it("T1 fast path opens YouTube latest URL, taps first real video, verifies via MediaSession, and makes ZERO LLM calls", async () => {
    const deepLinks: string[] = [];
    const taps: number[] = [];
    let phase: "RESULTS" | "PLAYING" = "RESULTS";

    const bridge = createMockFastBridge({
      openDeepLink: async (url) => {
        deepLinks.push(url);
        return true;
      },
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName:
          phase === "PLAYING"
            ? "com.google.android.apps.youtube.app.WatchWhileActivity"
            : "com.google.android.apps.youtube.app.SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          phase === "RESULTS"
            ? [
                makeElement({
                  index: 1,
                  "content-desc": "Sponsored · Best Racing Game 0:15",
                  "resource-id": "com.google.android.youtube:id/promoted_video",
                }),
                makeElement({
                  index: 2,
                  "content-desc": "Shorts",
                  "resource-id": "com.google.android.youtube:id/reel_shelf",
                }),
                makeElement({
                  index: 3,
                  text: "F1 Monaco Qualifying Highlights",
                  "content-desc": "F1 Monaco Qualifying Highlights - 10:22 - 1.2M views",
                }),
              ]
            : [],
        xml: "",
      }),
      artemisTap: async (opts) => {
        if (typeof opts.index === "number") {
          taps.push(opts.index);
          if (opts.index === 3) phase = "PLAYING";
        }
        return { success: true, xPx: 540, yPx: 650, method: "accessibility" };
      },
      getDeviceStateSnapshot: async () =>
        phase === "PLAYING"
          ? {
              foregroundPackage: "com.google.android.youtube",
              isMusicActive: true,
              mediaSessionsAvailable: true,
              mediaSessions: [
                {
                  packageName: "com.google.android.youtube",
                  playbackState: "PLAYING",
                  title: "F1 Monaco Qualifying Highlights",
                },
              ],
            }
          : {
              foregroundPackage: "com.google.android.youtube",
              isMusicActive: false,
              mediaSessionsAvailable: true,
              mediaSessions: [],
            },
    });

    const llmPickerSpy = vi.fn(async () => 3);
    const cls = classifyTask("play latest F1 Monaco highlights on YouTube");
    expect(cls.tier).toBe("T1");

    const res = await executeT1FastPath(
      cls.plan,
      "play latest F1 Monaco highlights on YouTube",
      { habits: [], widgets: [], persona: "Nova" },
      "nvapi-test-key",
      {
        bridge,
        sleep: async () => {},
        pickIndexWithLlm: llmPickerSpy,
      }
    );

    expect(res.status).toBe("DONE");
    expect(res.llmCalls).toBe(0);
    expect(llmPickerSpy).not.toHaveBeenCalled();
    expect(deepLinks).toHaveLength(1);
    expect(deepLinks[0]).toContain("sp=CAI%253D");
    expect(taps).toEqual([3]);
    expect(res.spokenReply).toContain("F1 Monaco Qualifying Highlights");
  });

  it("T1 fast path invokes LLM once when heuristic finds nothing, and escalates if still unresolved", async () => {
    let phase: "RESULTS" | "PLAYING" = "RESULTS";
    const bridge = createMockFastBridge({
      artemisSnapshot: async () => ({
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
            index: 7,
            text: "Unlabeled card",
            "content-desc": "Mystery clip",
          }),
        ],
        xml: "",
      }),
      artemisTap: async () => {
        phase = "PLAYING";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        mediaSessions:
          phase === "PLAYING"
            ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "F1" }]
            : [],
      }),
    });

    const llmPickerSpy = vi.fn(async () => 7);
    const cls = classifyTask("play F1 on YouTube");
    const res = await executeT1FastPath(
      cls.plan,
      "play F1 on YouTube",
      { habits: [], widgets: [], persona: "Nova" },
      "nvapi-test-key",
      { bridge, sleep: async () => {}, pickIndexWithLlm: llmPickerSpy }
    );

    expect(llmPickerSpy).toHaveBeenCalledTimes(1);
    expect(res.llmCalls).toBe(1);
    expect(res.status).toBe("DONE");
  });

  it("T0 direct intent executes once with zero LLM calls and verifies cheap device state signal", async () => {
    const bridge = createMockFastBridge({
      toggleTorch: async () => true,
      getDeviceStateSnapshot: async () => ({ torchEnabled: true, ringerMode: "SILENT" }),
    });
    const cls = classifyTask("turn on flashlight");
    expect(cls.tier).toBe("T0");

    const res = await executeT0DirectIntent(cls.plan, bridge, { verifySnapshotWhenMock: true });
    expect(res.status).toBe("DONE");
    expect(res.llmCalls).toBe(0);
    expect(res.verifiedBy).toBe("device_state");
    expect(res.spokenReply).toContain("on");
  });

  it("never leaks raw partial JSON from parseGeminiJsonPayload and falls through non-localhost CORS fetch", async () => {
    resetGeminiModelCacheForTest();
    const prevWindow = (globalThis as any).window;
    const hadWindow = "window" in globalThis;
    const origFetch = globalThis.fetch;

    (globalThis as any).window = {
      location: { hostname: "companion.lobo.example" },
    };

    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                // Truncated invalid JSON returned by model
                content: '{"transcript":"tell me a joke","speechText":"Why did the robot',
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const turn = await processTextWithGemini(
        "tell me a joke",
        { habits: [], widgets: [], persona: "Nova" },
        "nvapi-test-key"
      );
      expect(fetchedUrls[0]).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
      expect(turn?.spokenReply).not.toContain("{");
      expect(turn?.spokenReply).not.toContain('"transcript"');
    } finally {
      globalThis.fetch = origFetch;
      if (hadWindow) {
        (globalThis as any).window = prevWindow;
      } else {
        delete (globalThis as any).window;
      }
      resetGeminiModelCacheForTest();
    }
  });

  it("applies fast cooldown on unreachable :8447/stt without stalling subsequent calls", async () => {
    resetPcLanSttCooldownForTest();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const wav = pcm16ToWavBytes(new Uint8Array(320), 16000);
    try {
      const first = await transcribeWithPcLanStt("192.168.1.99", wav, false, 800);
      expect(first).toBeNull();
      expect(fetchCalls).toBe(1);

      const second = await transcribeWithPcLanStt("192.168.1.99", wav, false, 800);
      expect(second).toBeNull();
      // Cooldown prevented a second stalling network attempt
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      resetPcLanSttCooldownForTest();
    }
  });

  it("falls back to phone speakOutLoud when ESP32 streamAudioResponsePcm returns false", async () => {
    const { usePetBotStore } = await import("../src/store/usePetBotStore.js");
    const isConnSpy = vi.spyOn(robotConnection, "isConnected").mockReturnValue(true);
    const streamSpy = vi.spyOn(robotConnection, "streamAudioResponsePcm").mockResolvedValue(false);
    const speakSpy = vi.spyOn(mobilePartnerBridge, "speakOutLoud").mockResolvedValue(true);
    const pauseSpy = vi.spyOn(mobilePartnerBridge, "pausePhoneMicWake").mockResolvedValue();

    const prevNv = usePetBotStore.getState().nvidiaApiKey;
    const prevGem = usePetBotStore.getState().geminiApiKey;
    usePetBotStore.setState({ nvidiaApiKey: "", geminiApiKey: "" });

    try {
      await usePetBotStore.getState().executeVoiceCommand("turn on flashlight");
      expect(streamSpy).toHaveBeenCalled();
      expect(pauseSpy).toHaveBeenCalled();
      expect(speakSpy).toHaveBeenCalledWith(
        expect.stringContaining("flashlight on"),
        expect.any(String),
      );
    } finally {
      isConnSpy.mockRestore();
      streamSpy.mockRestore();
      speakSpy.mockRestore();
      pauseSpy.mockRestore();
      usePetBotStore.setState({ nvidiaApiKey: prevNv, geminiApiKey: prevGem });
    }
  });

  it("findObstructiveOverlayTarget dismisses safe popups and never taps destructive/financial buttons", () => {
    const unsafeOnly: ArtemisElement[] = [
      makeElement({ index: 1, text: "Subscribe" }),
      makeElement({ index: 2, text: "Buy now" }),
      makeElement({ index: 3, text: "Pay $9.99" }),
      makeElement({ index: 4, text: "Delete account" }),
      makeElement({ index: 5, text: "Confirm" }),
      makeElement({ index: 6, text: "Send" }),
    ];
    expect(findObstructiveOverlayTarget(unsafeOnly)).toBeNull();

    const withSafe: ArtemisElement[] = [
      ...unsafeOnly,
      makeElement({ index: 7, text: "Not now" }),
    ];
    expect(findObstructiveOverlayTarget(withSafe)?.index).toBe(7);
    expect(findObstructiveOverlayTarget([makeElement({ index: 8, "content-desc": "Skip Ad" })])?.index).toBe(8);
  });

  it("T1 fast path dismisses modal popup and scrolls past Sponsored-only cards before picking real video", async () => {
    let stage: "POPUP" | "SPONSORED_TOP" | "SCROLLED_RESULTS" | "PLAYING" = "POPUP";
    const actions: string[] = [];

    const bridge = createMockFastBridge({
      artemisSnapshot: async () => ({
        success: true,
        packageName: "com.google.android.youtube",
        activityName:
          stage === "PLAYING"
            ? "com.google.android.apps.youtube.app.WatchWhileActivity"
            : "com.google.android.apps.youtube.app.SearchActivity",
        width: 1080,
        height: 2400,
        rotation: 0,
        hasScreenshot: false,
        screenshotBase64: "",
        screenshotMime: "image/jpeg",
        elements:
          stage === "POPUP"
            ? [
                makeElement({ index: 1, text: "Try YouTube Premium free" }),
                makeElement({ index: 2, text: "No thanks" }),
              ]
            : stage === "SPONSORED_TOP"
              ? [
                  makeElement({
                    index: 3,
                    "content-desc": "Sponsored · Buy Gear 0:15",
                    "resource-id": "com.google.android.youtube:id/ad_badge",
                  }),
                ]
              : stage === "SCROLLED_RESULTS"
                ? [
                    makeElement({
                      index: 4,
                      text: "F1 Full Race Highlights",
                      "content-desc": "F1 Full Race Highlights - 14:20 - 800K views",
                    }),
                  ]
                : [],
        xml: "",
      }),
      artemisTap: async (opts) => {
        actions.push(`tap:${opts.index}`);
        if (opts.index === 2) stage = "SPONSORED_TOP";
        if (opts.index === 4) stage = "PLAYING";
        return { success: true };
      },
      artemisScroll: async (opts) => {
        actions.push(`scroll:${opts.direction}`);
        if (stage === "SPONSORED_TOP") stage = "SCROLLED_RESULTS";
        return { success: true };
      },
      getDeviceStateSnapshot: async () => ({
        foregroundPackage: "com.google.android.youtube",
        mediaSessions:
          stage === "PLAYING"
            ? [{ packageName: "com.google.android.youtube", playbackState: "PLAYING", title: "F1 Full Race Highlights" }]
            : [],
      }),
    });

    const cls = classifyTask("play F1 Full Race Highlights on YouTube");
    const res = await executeT1FastPath(
      cls.plan,
      "play F1 Full Race Highlights on YouTube",
      { habits: [], widgets: [], persona: "Nova" },
      "",
      { bridge, sleep: async () => {} }
    );

    expect(res.status).toBe("DONE");
    expect(actions).toEqual(["tap:2", "scroll:down", "tap:4"]);
  });

  it("classifyTask honors desktop contextSummary/hintedTarget and inline notification replies", () => {
    const desktopVol = classifyTask("volume up", null, {
      contextSummary: '[desktop app=notepad] "open notepad on my PC" (done)',
      hintedTarget: "desktop",
    });
    expect(desktopVol.tier).toBe("T3");
    expect(desktopVol.plan.kind).toBe("DESKTOP_DELEGATE");

    const replyPlan = classifyTask("reply to Mom saying I am late");
    expect(replyPlan.tier).toBe("T0");
    expect(replyPlan.plan.intentKind).toBe("REPLY_NOTIFICATION");
    expect(replyPlan.plan.action?.params?.recipient).toBe("Mom");
    expect(replyPlan.plan.action?.params?.replyText).toBe("I am late");
  });

  it("routes arbitrary coding/git/docker desktop goals to DESKTOP (Hermes) while keeping mobile goals in Artemis", async () => {
    const { shouldUseArtemisMobileEngine } = await import("../src/mobile-harness/artemis-mobile-engine.js");

    for (const desktopPrompt of [
      "run git status and check failing tests",
      "check docker containers",
      "create a python script to parse invoices",
      "take a desktop screenshot",
    ]) {
      const cls = classifyTask(desktopPrompt);
      expect(cls.tier, desktopPrompt).toBe("T3");
      expect(cls.plan.kind, desktopPrompt).toBe("DESKTOP_DELEGATE");
      expect(cls.plan.targetDevice, desktopPrompt).toBe("DESKTOP");
      expect(shouldUseArtemisMobileEngine(desktopPrompt), desktopPrompt).toBe(false);
    }

    for (const mobilePrompt of [
      "open Instagram and scroll down to like the first post",
      "open WhatsApp on my phone and reply to Mom saying I am on the way",
      "open Uber on my mobile and check ride status",
    ]) {
      const cls = classifyTask(mobilePrompt);
      expect(cls.plan.targetDevice, mobilePrompt).toBe("PHONE");
      expect(shouldUseArtemisMobileEngine(mobilePrompt), mobilePrompt).toBe(true);
    }

    const cross = classifyTask("open YouTube on my phone and check docker containers on my PC");
    expect(cross.plan.kind).toBe("CROSS_DEVICE");
    expect(cross.plan.subtasks?.some((s) => s.targetDevice === "PHONE")).toBe(true);
    expect(cross.plan.subtasks?.some((s) => s.targetDevice === "DESKTOP")).toBe(true);
  });

  it("handles desktop-to-mobile mobile_execute_goal RPC without bouncing back to desktop and syncs API keys on change", async () => {
    const { MobileHarnessOrchestrator } = await import("../src/mobile-harness/mobile-harness-orchestrator.js");
    const { SdVaultClient } = await import("../src/services/sd-vault-client.js");
    const { usePetBotStore } = await import("../src/store/usePetBotStore.js");

    // 1. MobileHarnessOrchestrator unit test for mobile_execute_goal
    const orch = new MobileHarnessOrchestrator(mobilePartnerBridge, SdVaultClient.getInstance(), robotConnection);
    orch.setMobileGoalRunner(async (goal) => ({
      ok: true,
      verified: true,
      completionState: "VERIFIED",
      spokenReply: `Executed on phone: ${goal}`,
      actions: ["turn_on_flashlight"],
    }));

    const unitReplies: Array<{ callId: string; success: boolean; result?: Record<string, unknown> }> = [];
    await orch.handleRobotRpcRequest(
      {
        callId: "call_mobile_goal_unit",
        method: "mobile_execute_goal",
        params: { goal: "turn on flashlight" },
      },
      {
        source: "desktop_harness",
        reply: async (res) => {
          unitReplies.push(res);
          return true;
        },
      }
    );
    expect(unitReplies).toHaveLength(1);
    expect(unitReplies[0]?.success).toBe(true);
    expect(unitReplies[0]?.result?.["completionState"]).toBe("VERIFIED");
    expect(unitReplies[0]?.result?.["spokenReply"]).toBe("Executed on phone: turn on flashlight");

    // 2. Store integration: incoming Desktop RPC runs mobile_execute_goal locally and setNvidiaApiKey syncs keys
    const prevNv = usePetBotStore.getState().nvidiaApiKey;
    const prevGem = usePetBotStore.getState().geminiApiKey;
    const prevHost = usePetBotStore.getState().desktopHarnessHost;
    const origIsDesktopConnected = robotConnection.isDesktopHarnessConnected.bind(robotConnection);
    const origSendDesktopRes = robotConnection.sendDesktopHarnessRpcResponse.bind(robotConnection);
    const origSendDesktopRpc = robotConnection.sendDesktopHarnessRpcAndWait.bind(robotConnection);

    const syncedRpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
    const desktopReplies: Array<{ callId: string; success: boolean; result?: Record<string, unknown> }> = [];

    robotConnection.isDesktopHarnessConnected = () => true;
    robotConnection.sendDesktopHarnessRpcResponse = async (res) => {
      desktopReplies.push(res);
      return true;
    };
    robotConnection.sendDesktopHarnessRpcAndWait = async (method, params) => {
      syncedRpcs.push({ method, params });
      return { callId: `ack_${syncedRpcs.length}`, success: true, result: { synced: true } };
    };

    try {
      // Security: never push raw API keys over unencrypted LAN ws://
      usePetBotStore.setState({ desktopHarnessHost: "ws://192.168.1.50:8788/ws" });
      usePetBotStore.getState().setNvidiaApiKey("nvapi-should-not-leak-over-lan");
      await new Promise((r) => setTimeout(r, 15));
      expect(syncedRpcs.filter((c) => c.method === "sync_ai_settings")).toHaveLength(0);

      // Encrypted wss:// or loopback ws://127.0.0.1 is allowed
      usePetBotStore.setState({ desktopHarnessHost: "ws://127.0.0.1:8788/ws" });
      usePetBotStore.getState().setNvidiaApiKey("nvapi-unit-test-mobile-sync");
      usePetBotStore.getState().setGeminiApiKey("gem-unit-test-mobile-sync");
      await new Promise((r) => setTimeout(r, 20));

      const syncCalls = syncedRpcs.filter((c) => c.method === "sync_ai_settings");
      expect(syncCalls.length).toBeGreaterThanOrEqual(2);
      expect(syncCalls.at(-1)?.params?.["nvidiaApiKey"]).toBe("nvapi-unit-test-mobile-sync");
      expect(syncCalls.at(-1)?.params?.["geminiApiKey"]).toBe("gem-unit-test-mobile-sync");

      const listeners = Array.from(
        (robotConnection as unknown as { desktopHarnessRpcReqListeners: Set<(req: any) => Promise<void> | void> })
          .desktopHarnessRpcReqListeners
      );
      expect(listeners.length).toBeGreaterThanOrEqual(1);
      for (const listener of listeners) {
        await listener({
          callId: "call_store_mobile_goal",
          method: "mobile_execute_goal",
          params: { goal: "turn on flashlight" },
        });
      }

      expect(desktopReplies.some((r) => r.callId === "call_store_mobile_goal" && r.success === true)).toBe(true);
      expect(syncedRpcs.some((c) => c.method === "partner_agent_execute" || c.method === "voice_text_turn")).toBe(
        false
      );
    } finally {
      robotConnection.isDesktopHarnessConnected = origIsDesktopConnected;
      robotConnection.sendDesktopHarnessRpcResponse = origSendDesktopRes;
      robotConnection.sendDesktopHarnessRpcAndWait = origSendDesktopRpc;
      usePetBotStore.setState({
        nvidiaApiKey: prevNv,
        geminiApiKey: prevGem,
        desktopHarnessHost: prevHost,
      });
    }
  });

  it("autoDiscoverMesh() probes localhost and 127.0.0.1 on :8788 in desktop web mode and skips localhost on native Android", async () => {
    const { RobotConnectionManager, getDesktopLoopbackApiBase } = await import(
      "../src/services/robot-connection.js"
    );

    const prevWindow = (globalThis as any).window;
    const hadWindow = "window" in globalThis;

    const createRejectingWsFactory = (urls: string[]) => (url: string) => {
      urls.push(url);
      const sock: any = {
        readyState: 0,
        binaryType: "arraybuffer",
        addEventListener: () => {},
        close: () => {},
        send: () => {},
      };
      queueMicrotask(() => {
        sock.onclose?.({ code: 1006, reason: "test-closed" });
      });
      return sock as WebSocket;
    };

    try {
      // 1. Desktop web on http://localhost:5173 -> probes localhost:8788 and 127.0.0.1:8788
      (globalThis as any).window = {
        location: { hostname: "localhost", port: "5173" },
      };
      expect(getDesktopLoopbackApiBase()).toBe("http://127.0.0.1:8788");

      const desktopUrls: string[] = [];
      const mgr = new RobotConnectionManager();
      await mgr.autoDiscoverAndConnectMesh({
        probe: async () => [],
        wsFactory: createRejectingWsFactory(desktopUrls),
      });
      expect(desktopUrls).toContain("ws://localhost:8788/");
      expect(desktopUrls).toContain("ws://127.0.0.1:8788/");

      // 2. Desktop web hosted directly on http://127.0.0.1:8788 -> same-origin "" base + probes 127.0.0.1:8788
      (globalThis as any).window = {
        location: { hostname: "127.0.0.1", port: "8788" },
      };
      expect(getDesktopLoopbackApiBase()).toBe("");

      const sameOriginUrls: string[] = [];
      const mgr2 = new RobotConnectionManager();
      await mgr2.autoDiscoverAndConnectMesh({
        probe: async () => [],
        wsFactory: createRejectingWsFactory(sameOriginUrls),
      });
      expect(sameOriginUrls[0]).toBe("ws://127.0.0.1:8788/");

      // 3. Native Android Capacitor (hostname is "localhost", plugin available) -> never probes localhost:8788
      (globalThis as any).window = {
        location: { hostname: "localhost", port: "" },
        Capacitor: {
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
        },
      };
      expect(getDesktopLoopbackApiBase()).toBeNull();

      const androidUrls: string[] = [];
      const mgr3 = new RobotConnectionManager();
      await mgr3.autoDiscoverAndConnectMesh({
        probe: async () => [],
        wsFactory: createRejectingWsFactory(androidUrls),
      });
      expect(androidUrls).toEqual([]);
    } finally {
      if (hadWindow) {
        (globalThis as any).window = prevWindow;
      } else {
        delete (globalThis as any).window;
      }
    }
  });

  it("uses 300000ms RPC timeout for desktop tasks and handles Hermes health, status, and cancel helpers", async () => {
    const { usePetBotStore, DESKTOP_AGENT_RPC_TIMEOUT_MS } = await import(
      "../src/store/usePetBotStore.js"
    );
    expect(DESKTOP_AGENT_RPC_TIMEOUT_MS).toBe(300000);

    const prevWindow = (globalThis as any).window;
    const hadWindow = "window" in globalThis;
    const origFetch = globalThis.fetch;
    const origIsDesktopConnected = robotConnection.isDesktopHarnessConnected.bind(robotConnection);
    const origSendDesktopRpc = robotConnection.sendDesktopHarnessRpcAndWait.bind(robotConnection);
    const prevNv = usePetBotStore.getState().nvidiaApiKey;
    const prevGem = usePetBotStore.getState().geminiApiKey;

    const rpcCalls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
    const fetchCalls: Array<{ url: string; method: string }> = [];

    robotConnection.isDesktopHarnessConnected = () => true;
    robotConnection.sendDesktopHarnessRpcAndWait = async (method, params = {}, timeoutMs) => {
      rpcCalls.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      if (method === "hermes_status") {
        return {
          callId: `rpc_${rpcCalls.length}`,
          success: true,
          result: {
            bridgeOnline: true,
            active: true,
            current_tool: "computer_use",
            recent_steps: [{ tool: "computer_use", status: "running" }],
          },
        };
      }
      if (method === "hermes_cancel") {
        return {
          callId: `rpc_${rpcCalls.length}`,
          success: true,
          result: { ok: true, cancelled: true },
        };
      }
      return {
        callId: `rpc_${rpcCalls.length}`,
        success: true,
        result: { spokenConfirmation: "Desktop step verified.", ok: true },
      };
    };

    usePetBotStore.setState({ nvidiaApiKey: "", geminiApiKey: "" });

    try {
      // 1. T3 desktop task uses 300000ms partner_agent_execute timeout
      const desktopRes = await usePetBotStore
        .getState()
        .executeVoiceCommand("run git status and check failing tests");
      expect(desktopRes.spokenText).toContain("Desktop step verified.");
      const partnerCall = rpcCalls.find((c) => c.method === "partner_agent_execute");
      expect(partnerCall).toBeDefined();
      expect(partnerCall?.timeoutMs).toBe(300000);

      // 2. Fallback voice_text_turn also uses 300000ms timeout (in native/non-loopback or CHAT fallback)
      (globalThis as any).window = {
        location: { hostname: "localhost", port: "" },
        Capacitor: {
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
        },
      };
      await usePetBotStore.getState().executeVoiceCommand("what is the status of my workspace?");
      const turnCall = rpcCalls.find((c) => c.method === "voice_text_turn");
      expect(turnCall).toBeDefined();
      expect(turnCall?.timeoutMs).toBe(300000);

      // 3. Loopback HTTP Hermes health, status, and cancel helpers
      (globalThis as any).window = {
        location: { hostname: "localhost", port: "5173" },
      };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        fetchCalls.push({ url, method });
        if (url.endsWith("/api/hermes/health")) {
          return new Response(JSON.stringify({ ok: true, bridgeOnline: true }), { status: 200 });
        }
        if (url.endsWith("/api/hermes/status")) {
          return new Response(
            JSON.stringify({
              ok: true,
              bridgeOnline: true,
              active: true,
              run_id: "run-42",
              current_tool: "browser_exec",
              recent_steps: [{ tool: "browser_exec", status: "running" }],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/hermes/cancel")) {
          return new Response(JSON.stringify({ ok: true, cancelled: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const online = await usePetBotStore.getState().fetchHermesHealth();
      expect(online).toBe(true);
      expect(usePetBotStore.getState().hermesStatus.bridgeOnline).toBe(true);

      const liveStatus = await usePetBotStore.getState().fetchHermesStatus();
      expect(liveStatus.active).toBe(true);
      expect(liveStatus.currentTool).toBe("browser_exec");
      expect(liveStatus.runId).toBe("run-42");

      const cancelled = await usePetBotStore.getState().cancelHermesTask();
      expect(cancelled).toBe(true);
      expect(usePetBotStore.getState().hermesStatus.active).toBe(false);
      expect(usePetBotStore.getState().hermesStatus.currentTool).toBeNull();
      expect(fetchCalls).toEqual([
        { url: "http://127.0.0.1:8788/api/hermes/health", method: "GET" },
        { url: "http://127.0.0.1:8788/api/hermes/status", method: "GET" },
        { url: "http://127.0.0.1:8788/api/hermes/cancel", method: "POST" },
      ]);

      // 4. WebSocket fallback when not on loopback HTTP (e.g. mobile companion over LAN)
      delete (globalThis as any).window;
      const wsStatus = await usePetBotStore.getState().fetchHermesStatus();
      expect(wsStatus.active).toBe(true);
      expect(wsStatus.currentTool).toBe("computer_use");
      const wsCancel = await usePetBotStore.getState().cancelHermesTask();
      expect(wsCancel).toBe(true);
      expect(rpcCalls.some((c) => c.method === "hermes_status")).toBe(true);
      expect(rpcCalls.some((c) => c.method === "hermes_cancel")).toBe(true);
    } finally {
      robotConnection.isDesktopHarnessConnected = origIsDesktopConnected;
      robotConnection.sendDesktopHarnessRpcAndWait = origSendDesktopRpc;
      globalThis.fetch = origFetch;
      usePetBotStore.getState().setNvidiaApiKey(prevNv);
      usePetBotStore.getState().setGeminiApiKey(prevGem);
      if (hadWindow) {
        (globalThis as any).window = prevWindow;
      } else {
        delete (globalThis as any).window;
      }
    }
  });
});
