import * as nodeCrypto from "node:crypto";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  MobilePartnerBridge,
  mobilePartnerBridge,
  MobileHarnessOrchestrator,
  mobileHarnessOrchestrator,
  type MobileNotification,
  type SemanticNode,
} from "../src/mobile-harness/index.js";
import {
  robotConnection,
  RobotConnectionManager,
  encodePcm16ToWavBytes,
} from "../src/services/robot-connection.js";
import {
  generateEd25519KeyPair,
  ed25519GetPublicKey,
  ed25519Sign,
  getOrCreateCompanionIdentity,
  signHandshakeChallenge,
  bytesToHex,
  hexToBytes,
} from "../src/services/ed25519-signer.js";
import { SdVaultClient } from "../src/services/sd-vault-client.js";
import { usePetBotStore } from "../src/store/usePetBotStore.js";
import {
  FrameType,
  RobotMode,
  EmotionId,
  FrameStreamParser,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  HelloHandshakeSchema,
  HeartbeatPayloadSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
} from "@petbot/protocol";

describe("Native Mobile Partner Harness", () => {
  let bridge: MobilePartnerBridge;
  let orchestrator: MobileHarnessOrchestrator;

  beforeEach(() => {
    robotConnection.bootSimulator();
    bridge = new MobilePartnerBridge();
    orchestrator = new MobileHarnessOrchestrator(bridge, SdVaultClient.getInstance());
  });

  afterEach(() => {
    orchestrator.destroy();
    robotConnection.disconnect();
  });

  // ==========================================================================
  // Pillar 1: Notification & Message Interception + Silent Reply
  // ==========================================================================
  describe("Pillar 1: Notification & Message Interception + RemoteInput Silent Reply", () => {
    it("retrieves recent intercepted notifications and flags reply capability", async () => {
      const notifs = await bridge.getRecentNotifications();
      expect(notifs.length).toBeGreaterThanOrEqual(3);

      const whatsApp = notifs.find((n) => n.packageName === "com.whatsapp");
      expect(whatsApp).toBeDefined();
      expect(whatsApp?.canReply).toBe(true);
      expect(whatsApp?.sender).toBe("Maya Lin");

      const telegram = notifs.find((n) => n.packageName === "org.telegram.messenger");
      expect(telegram).toBeDefined();
      expect(telegram?.canReply).toBe(true);

      const sms = notifs.find((n) => n.packageName === "com.google.android.apps.messaging");
      expect(sms).toBeDefined();
      expect(sms?.canReply).toBe(false);
    });

    it("simulates incoming real-time notification push events to subscribers", async () => {
      let receivedNotif: MobileNotification | null = null;
      const unsubscribe = bridge.onNotificationReceived((n) => {
        receivedNotif = n;
      });

      const simulated = bridge.simulateIncomingNotification({
        packageName: "com.Slack",
        appName: "Slack",
        sender: "Dev Lead",
        message: "Firmware v2.1 OTA bundle verified by QA.",
        canReply: true,
      });

      expect(receivedNotif).not.toBeNull();
      expect(receivedNotif?.appName).toBe("Slack");
      expect(receivedNotif?.message).toBe("Firmware v2.1 OTA bundle verified by QA.");
      expect(receivedNotif?.key).toBe(simulated.key);

      unsubscribe();
    });

    it("sends silent inline background reply using RemoteInput without unlocking screen", async () => {
      const notifs = await bridge.getRecentNotifications();
      const replyable = notifs.find((n) => n.canReply);
      expect(replyable).toBeDefined();

      const success = await bridge.sendNotificationReply(
        replyable!.key,
        "Circuit is assembled and boots in 45ms!"
      );
      expect(success).toBe(true);

      const sentReplies = bridge.getRepliesSent();
      expect(sentReplies.length).toBe(1);
      expect(sentReplies[0]?.key).toBe(replyable!.key);
      expect(sentReplies[0]?.text).toBe("Circuit is assembled and boots in 45ms!");

      // Handled notification is cleared from active list
      const remainingNotifs = await bridge.getRecentNotifications();
      expect(remainingNotifs.find((n) => n.key === replyable!.key)).toBeUndefined();
    });

    it("rejects replies to notifications that lack RemoteInput or have invalid keys", async () => {
      const notifs = await bridge.getRecentNotifications();
      const nonReplyable = notifs.find((n) => !n.canReply);
      expect(nonReplyable).toBeDefined();

      const failNonReplyable = await bridge.sendNotificationReply(
        nonReplyable!.key,
        "Cannot reply to this"
      );
      expect(failNonReplyable).toBe(false);

      const failMissing = await bridge.sendNotificationReply(
        "non_existent_key_999",
        "Hello?"
      );
      expect(failMissing).toBe(false);
    });
  });

  // ==========================================================================
  // Pillar 2: Direct OS Intent Action Dispatcher (Zero GUI)
  // ==========================================================================
  describe("Pillar 2: Direct OS Intent Action Dispatcher (Zero GUI Execution)", () => {
    it("dispatches phone calls without UI interaction", async () => {
      const success = await bridge.makePhoneCall("+1-555-019-2831", true);
      expect(success).toBe(true);

      const history = bridge.getIntentHistory();
      const last = history[history.length - 1];
      expect(last).toEqual({
        type: "CALL",
        phoneNumber: "+1-555-019-2831",
        directCall: true,
      });
    });

    it("dispatches alarms and timers with skipUi enabled", async () => {
      const alarmOk = await bridge.setAlarm(6, 45, "Robot Standup", true);
      expect(alarmOk).toBe(true);

      const timerOk = await bridge.setTimer(180, "Tea Steeping", true);
      expect(timerOk).toBe(true);

      const history = bridge.getIntentHistory();
      expect(history.some((a) => a.type === "ALARM" && a.hour === 6 && a.minutes === 45)).toBe(true);
      expect(history.some((a) => a.type === "TIMER" && a.seconds === 180)).toBe(true);
    });

    it("dispatches calendar events and Google Maps navigation", async () => {
      const now = Date.now();
      const calOk = await bridge.createCalendarEvent(
        "Hardware Sync",
        now,
        now + 3600000,
        "Review ESP32 pinouts"
      );
      expect(calOk).toBe(true);

      const navOk = await bridge.startNavigation("1 Hacker Way, Menlo Park", "driving");
      expect(navOk).toBe(true);

      const history = bridge.getIntentHistory();
      expect(history.some((a) => a.type === "CALENDAR" && a.title === "Hardware Sync")).toBe(true);
      expect(history.some((a) => a.type === "NAVIGATION" && a.destination.includes("Menlo Park"))).toBe(true);
    });

    it("toggles hardware torch and ringer modes", async () => {
      const torchOn = await bridge.toggleTorch(true);
      expect(torchOn).toBe(true);

      let telemetry = await bridge.getMobileTelemetry();
      expect(telemetry.torchEnabled).toBe(true);

      const torchOff = await bridge.toggleTorch(false);
      expect(torchOff).toBe(true);

      telemetry = await bridge.getMobileTelemetry();
      expect(telemetry.torchEnabled).toBe(false);

      const ringerVibrate = await bridge.setRingerMode("VIBRATE");
      expect(ringerVibrate).toBe(true);

      telemetry = await bridge.getMobileTelemetry();
      expect(telemetry.ringerMode).toBe("VIBRATE");
    });

    it("dispatches media playback commands and deep links", async () => {
      const mediaPlay = await bridge.controlMedia("PLAY");
      expect(mediaPlay).toBe(true);

      const mediaNext = await bridge.controlMedia("NEXT");
      expect(mediaNext).toBe(true);

      const deepLink = await bridge.openDeepLink("upi://pay?pa=robot@upi&pn=PetBot&am=15.00");
      expect(deepLink).toBe(true);

      const history = bridge.getIntentHistory();
      expect(history.some((a) => a.type === "MEDIA" && a.command === "NEXT")).toBe(true);
      expect(history.some((a) => a.type === "DEEP_LINK" && a.url.startsWith("upi://"))).toBe(true);
    });
  });

  // ==========================================================================
  // Pillar 3: Headless Semantic Accessibility UI Tree & Executor
  // ==========================================================================
  describe("Pillar 3: Headless Semantic Accessibility UI Tree & Executor", () => {
    it("dumps compact semantic accessibility hierarchy of the active window", async () => {
      const tree = await bridge.dumpAccessibilityTree();
      expect(tree.packageName).toBe("com.whatsapp");
      expect(tree.root.nodeId).toBe("window_root");
      expect(tree.root.bounds.width).toBe(1080);
      expect(tree.root.bounds.height).toBe(2400);
      expect(tree.root.children?.length).toBeGreaterThanOrEqual(3);
    });

    it("finds semantic UI elements by text content or resource ID", async () => {
      const header = await bridge.findNodeByText("Maya Lin");
      expect(header).toBeDefined();
      expect(header?.text).toBe("Maya Lin");
      expect(header?.isClickable).toBe(true);

      const sendBtn = await bridge.findNodeByResourceId("com.whatsapp:id/send");
      expect(sendBtn).toBeDefined();
      expect(sendBtn?.contentDescription).toBe("Send");
      expect(sendBtn?.isClickable).toBe(true);

      const inputBox = await bridge.findNodeByResourceId("com.whatsapp:id/entry");
      expect(inputBox).toBeDefined();
      expect(inputBox?.isEditable).toBe(true);
    });

    it("executes programmatic clicks and text entry via accessibility actions", async () => {
      const clickSuccess = await bridge.performAccessibilityAction({
        resourceId: "com.whatsapp:id/send",
        actionType: "CLICK",
      });
      expect(clickSuccess).toBe(true);

      const textSuccess = await bridge.performAccessibilityAction({
        resourceId: "com.whatsapp:id/entry",
        actionType: "SET_TEXT",
        actionArg: "Autonomous response from Pet Robot!",
      });
      expect(textSuccess).toBe(true);
    });

    it("executes global OS navigation gestures (BACK, HOME, RECENTS)", async () => {
      expect(await bridge.performGlobalAction("BACK")).toBe(true);
      expect(await bridge.performGlobalAction("HOME")).toBe(true);
      expect(await bridge.performGlobalAction("RECENTS")).toBe(true);
      expect(await bridge.performGlobalAction("NOTIFICATIONS")).toBe(true);
    });
  });

  // ==========================================================================
  // Pillar 4: Mobile "Send & Collect" Auto-Pocket Sync
  // ==========================================================================
  describe("Pillar 4: Mobile 'Send & Collect' Auto-Pocket Sync", () => {
    it("stages incoming shared files and retrieves them for MicroSD upload", async () => {
      const dummyImg = new Uint8Array(2048);
      dummyImg.fill(0xaa);

      const dummyDoc = new Uint8Array(4096);
      dummyDoc.fill(0xbb);

      bridge.stageMockFile({
        fileName: "pocket_snapshot.rgb565",
        mimeType: "image/rgb565",
        bytes: dummyImg,
      });

      bridge.stageMockFile({
        fileName: "circuit_specs.pdf",
        mimeType: "application/pdf",
        bytes: dummyDoc,
      });

      const pending = await bridge.getPendingVaultFiles();
      expect(pending.length).toBe(2);
      expect(pending[0]?.fileName).toBe("pocket_snapshot.rgb565");
      expect(pending[1]?.fileName).toBe("circuit_specs.pdf");
      expect(pending[0]?.sizeBytes).toBe(2048);
      expect(pending[1]?.sizeBytes).toBe(4096);
    });

    it("syncs staged files to robot MicroSD vault in 16KB CRC32 chunks and cleans staging", async () => {
      const testBytes = new Uint8Array(34000); // ~34KB -> 3 chunks
      testBytes.fill(0x42);

      bridge.stageMockFile({
        fileName: "robot_firmware_note.txt",
        mimeType: "text/plain",
        bytes: testBytes,
      });

      expect((await bridge.getPendingVaultFiles()).length).toBe(1);

      const syncedCount = await orchestrator.syncPocketVault();
      expect(syncedCount).toBe(1);

      // Verify staged files are cleared
      const remaining = await bridge.getPendingVaultFiles();
      expect(remaining.length).toBe(0);
    });

    it("retains staged files when vault transfer fails", async () => {
      const testBytes = new Uint8Array(1024);
      testBytes.fill(0x55);

      bridge.stageMockFile({
        fileName: "retry_doc.txt",
        mimeType: "text/plain",
        bytes: testBytes,
      });

      const spy = vi.spyOn(robotConnection, "sendRawFrame").mockResolvedValue(false);
      try {
        const syncedCount = await orchestrator.syncPocketVault();
        expect(syncedCount).toBe(0);

        const remaining = await bridge.getPendingVaultFiles();
        expect(remaining.length).toBe(1);
        expect(remaining[0]?.fileName).toBe("retry_doc.txt");
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ==========================================================================
  // MobileHarnessOrchestrator: Auto-Switching & Robot Tool Bus
  // ==========================================================================
  describe("MobileHarnessOrchestrator: Auto-Switching, TFT HUD & Tool Bus", () => {
    it("triggers automatic partner takeover when mobile connection is detected", async () => {
      // First yield so we start from inactive state
      await orchestrator.yieldToDesktop();
      expect(orchestrator.isActive()).toBe(false);

      let stateActive = false;
      const unsubscribe = orchestrator.onStateChange((active) => {
        stateActive = active;
      });

      // Simulate robot connecting via BLE / Wi-Fi to phone
      await orchestrator.handleConnectionStateChange("BLE_FOUND");
      expect(orchestrator.isActive()).toBe(true);
      expect(stateActive).toBe(true);

      // Yielding to desktop
      await orchestrator.yieldToDesktop();
      expect(orchestrator.isActive()).toBe(false);

      unsubscribe();
    });

    it("streams task progress HUD frames to the robot's 1.8\" TFT display", async () => {
      const sendSpy = vi.spyOn(robotConnection, "sendHarnessRpcRequest");

      const ok = await orchestrator.streamTaskProgressHud({
        title: "Updating Pet Brain...",
        progressPct: 65,
        emotion: EmotionId.FOCUSED,
        details: "Chunk 4 of 6 verified",
      });

      expect(ok).toBe(true);
      expect(sendSpy).toHaveBeenCalled();
      const calledReq = sendSpy.mock.calls[0]![0];
      expect(calledReq.method).toBe("TASK_PROGRESS_HUD");
      expect(calledReq.params.title).toBe("Updating Pet Brain...");
      expect(calledReq.params.progressPct).toBe(65);
      expect(calledReq.params.emotion).toBe(EmotionId.FOCUSED);

      sendSpy.mockRestore();
    });

    it("executes voice-dictated replies from robot microphone silently in background", async () => {
      const notifs = await bridge.getRecentNotifications();
      const targetNotif = notifs.find((n) => n.canReply)!;

      const success = await orchestrator.replyViaVoiceDictation(
        targetNotif.key,
        "Dictated from ESP32-S3 I2S mic: On my way home!"
      );

      expect(success).toBe(true);
      const replies = bridge.getRepliesSent();
      expect(replies.length).toBe(1);
      expect(replies[0]?.text).toBe("Dictated from ESP32-S3 I2S mic: On my way home!");
    });

    it("handles robot RPC requests across all 13+ mobile tools", async () => {
      // 1. mobile_get_unread_notifications
      const resNotifs = await orchestrator.handleRobotRpcRequest({
        callId: "call_1",
        method: "mobile_get_unread_notifications",
        params: {},
      });
      expect(resNotifs.success).toBe(true);
      expect((resNotifs.result as any).count).toBeGreaterThan(0);

      // 2. mobile_make_call
      const resCall = await orchestrator.handleRobotRpcRequest({
        callId: "call_2",
        method: "mobile_make_call",
        params: { phoneNumber: "+1-800-555-0199" },
      });
      expect(resCall.success).toBe(true);

      // 3. mobile_set_alarm
      const resAlarm = await orchestrator.handleRobotRpcRequest({
        callId: "call_3",
        method: "mobile_set_alarm",
        params: { hour: 8, minutes: 30, message: "Standup" },
      });
      expect(resAlarm.success).toBe(true);

      // 4. mobile_set_timer
      const resTimer = await orchestrator.handleRobotRpcRequest({
        callId: "call_4",
        method: "mobile_set_timer",
        params: { seconds: 300, message: "Focus timer" },
      });
      expect(resTimer.success).toBe(true);

      // 5. mobile_start_nav
      const resNav = await orchestrator.handleRobotRpcRequest({
        callId: "call_5",
        method: "mobile_start_nav",
        params: { destination: "Union Square, SF", mode: "walking" },
      });
      expect(resNav.success).toBe(true);

      // 6. mobile_toggle_flashlight
      const resTorch = await orchestrator.handleRobotRpcRequest({
        callId: "call_6",
        method: "mobile_toggle_flashlight",
        params: { enabled: true },
      });
      expect(resTorch.success).toBe(true);

      // 7. mobile_set_ringer
      const resRinger = await orchestrator.handleRobotRpcRequest({
        callId: "call_7",
        method: "mobile_set_ringer",
        params: { mode: "SILENT" },
      });
      expect(resRinger.success).toBe(true);

      // 8. mobile_media_playback
      const resMedia = await orchestrator.handleRobotRpcRequest({
        callId: "call_8",
        method: "mobile_media_playback",
        params: { command: "PLAY" },
      });
      expect(resMedia.success).toBe(true);

      // 9. mobile_inspect_screen
      const resInspect = await orchestrator.handleRobotRpcRequest({
        callId: "call_9",
        method: "mobile_inspect_screen",
        params: {},
      });
      expect(resInspect.success).toBe(true);
      expect((resInspect.result as any).packageName).toBe("com.whatsapp");

      // 10. mobile_click_element
      const resClick = await orchestrator.handleRobotRpcRequest({
        callId: "call_10",
        method: "mobile_click_element",
        params: { resourceId: "com.whatsapp:id/send" },
      });
      expect(resClick.success).toBe(true);

      // 11. mobile_input_text
      const resInput = await orchestrator.handleRobotRpcRequest({
        callId: "call_11",
        method: "mobile_input_text",
        params: { resourceId: "com.whatsapp:id/entry", text: "Automated input" },
      });
      expect(resInput.success).toBe(true);

      // 12. mobile_get_telemetry
      const resTelemetry = await orchestrator.handleRobotRpcRequest({
        callId: "call_12",
        method: "mobile_get_telemetry",
        params: {},
      });
      expect(resTelemetry.success).toBe(true);
      expect((resTelemetry.result as any).batteryPct).toBeDefined();

      // 13. Unknown tool
      const resUnknown = await orchestrator.handleRobotRpcRequest({
        callId: "call_13",
        method: "mobile_unknown_method",
        params: {},
      });
      expect(resUnknown.success).toBe(false);
      expect(resUnknown.error).toContain("Unknown mobile tool method");
    });
  });

  describe("Gemini Free-Tier Model Auto-Fallback & Discovery", () => {
    it("falls back through quota/deprecated models and discovers live free models", async () => {
      const {
        processTextWithGemini,
        resetGeminiModelCacheForTest,
        FREE_TIER_MODEL_PRIORITY,
      } = await import("../src/services/gemini-voice-client.js");

      resetGeminiModelCacheForTest();
      expect(FREE_TIER_MODEL_PRIORITY[0]).toBe("gemini-2.5-flash");

      const originalFetch = globalThis.fetch;
      const calledUrls: string[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes("models?")) {
          return new Response(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-4-nano-free",
                  supportedGenerationMethods: ["generateContent"],
                },
                {
                  name: "models/text-embedding-004",
                  supportedGenerationMethods: ["embedContent"],
                },
                {
                  name: "models/gemini-future-flash-lite",
                  supportedGenerationMethods: ["generateContent"],
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes("gemini-future-flash-lite:generateContent")) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          transcript: "open youtube",
                          spokenReply: "Opening YouTube.",
                          emotion: "HAPPY",
                          action: { type: "OPEN_APP", params: { appName: "YouTube" } },
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response("Quota exceeded", { status: 429 });
      }) as typeof fetch;

      try {
        const res = await processTextWithGemini(
          "open youtube",
          { habits: [], widgets: ["Clock"], persona: "Nova" },
          "test-key-123"
        );
        expect(res?.usedGemini).toBe(true);
        expect(res?.modelUsed).toBe("gemini-future-flash-lite");
        expect(res?.action.type).toBe("OPEN_APP");
        expect(calledUrls.some((u) => u.includes("models?"))).toBe(true);

        // Next call reuses sticky working model immediately in 1 call
        const callsBeforeSecond = calledUrls.length;
        const res2 = await processTextWithGemini(
          "open youtube",
          { habits: [], widgets: ["Clock"], persona: "Nova" },
          "test-key-123"
        );
        expect(res2?.modelUsed).toBe("gemini-future-flash-lite");
        expect(calledUrls.length - callsBeforeSecond).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        resetGeminiModelCacheForTest();
      }
    });

    it("supports predictedOutcome, continueLoop, follow-up observation steps, waitForScreenSettle, and keepAlive", async () => {
      const {
        processTextWithGemini,
        runGeminiFollowUpStep,
        resetGeminiModelCacheForTest,
      } = await import("../src/services/gemini-voice-client.js");

      resetGeminiModelCacheForTest();
      const originalFetch = globalThis.fetch;
      let callCount = 0;

      globalThis.fetch = (async () => {
        callCount++;
        const payload =
          callCount === 1
            ? {
                transcript: "open whatsapp and check screen",
                spokenReply: "Checking WhatsApp.",
                emotion: "FOCUSED",
                predictedOutcome: "WhatsApp opened and screen verified",
                continueLoop: true,
                action: { type: "DESKTOP_TOOL", params: { toolName: "system_stats", params: {} } },
              }
            : {
                transcript: "open whatsapp and check screen",
                spokenReply: "Verified WhatsApp screen and stats.",
                emotion: "HAPPY",
                continueLoop: false,
                action: { type: "NONE", params: {} },
              };
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      try {
        const keepAliveOk = await bridge.setBackgroundKeepAlive(true);
        expect(keepAliveOk).toBe(true);
        const settled = await bridge.waitForScreenSettle("com.whatsapp", 200);
        expect(settled.settled).toBe(true);

        const step1 = await processTextWithGemini(
          "open whatsapp and check screen",
          { habits: [], widgets: ["Clock"], persona: "Nova" },
          "test-key-seq"
        );
        expect(step1?.continueLoop).toBe(true);
        expect(step1?.predictedOutcome).toBe("WhatsApp opened and screen verified");
        expect(step1?.action.type).toBe("DESKTOP_TOOL");

        const step2 = await runGeminiFollowUpStep(
          "open whatsapp and check screen",
          step1?.predictedOutcome,
          ["[Step 1] action=DESKTOP_TOOL -> ok=true; settledPackage=com.whatsapp"],
          { habits: [], widgets: ["Clock"], persona: "Nova" },
          "test-key-seq"
        );
        expect(step2?.continueLoop).toBe(false);
        expect(step2?.action.type).toBe("NONE");
        expect(step2?.spokenReply).toContain("Verified");
      } finally {
        await bridge.setBackgroundKeepAlive(false);
        globalThis.fetch = originalFetch;
        resetGeminiModelCacheForTest();
      }
    });
  });

  // ==========================================================================
  // Pure-TS RFC 8032 Ed25519 Signer & Node Crypto Parity
  // ==========================================================================
  describe("RFC 8032 Ed25519 Signer & CryptoVault Handshake Parity", () => {
    it("matches RFC 8032 Section 7.1 test vector 1 and passes Node crypto.verify", () => {
      const vec1Seed = hexToBytes(
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
      );
      const expectedPubHex =
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
      const expectedEmptySigHex =
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";

      const derivedPub = ed25519GetPublicKey(vec1Seed);
      expect(bytesToHex(derivedPub)).toBe(expectedPubHex);

      const emptySig = ed25519Sign(new Uint8Array(0), vec1Seed);
      expect(bytesToHex(emptySig)).toBe(expectedEmptySigHex);

      // Verify with Node native crypto.verify
      const spkiDer = Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(derivedPub),
      ]);
      const nodePubKey = nodeCrypto.createPublicKey({
        key: spkiDer,
        format: "der",
        type: "spki",
      });
      expect(
        nodeCrypto.verify(null, Buffer.alloc(0), nodePubKey, Buffer.from(emptySig))
      ).toBe(true);
    });

    it("generates Ed25519 keypairs and signs CryptoVault handshake challenges verified by Node crypto", async () => {
      const kp = generateEd25519KeyPair();
      expect(kp.seed).toHaveLength(32);
      expect(kp.publicKey).toHaveLength(32);
      expect(kp.privateSeedHex).toHaveLength(64);
      expect(kp.publicKeyHex).toHaveLength(64);

      const spkiDer = Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(kp.publicKey),
      ]);
      const nodePubKey = nodeCrypto.createPublicKey({
        key: spkiDer,
        format: "der",
        type: "spki",
      });

      const payload = "Verify direct binary & UTF-8 Ed25519 signature";
      const rawSig = ed25519Sign(payload, kp.seed);
      expect(rawSig).toHaveLength(64);
      expect(
        nodeCrypto.verify(null, Buffer.from(payload, "utf8"), nodePubKey, Buffer.from(rawSig))
      ).toBe(true);
      expect(
        nodeCrypto.verify(null, Buffer.from("tampered"), nodePubKey, Buffer.from(rawSig))
      ).toBe(false);

      // Exact CryptoVault.buildHandshakeChallengeMessage format:
      // `${harnessDeviceId}|${nonce}|${peerDeviceId}|${peerPublicKeyHex}`
      const harnessId = "harness-deadbeef1234";
      const nonce = nodeCrypto.randomBytes(32).toString("hex");
      const peerId = `companion-${kp.publicKeyHex.slice(0, 12)}`;
      const challengeSigHex = await signHandshakeChallenge(
        harnessId,
        nonce,
        peerId,
        kp.publicKeyHex,
        kp.privateSeedHex
      );
      expect(challengeSigHex).toMatch(/^[0-9a-f]{128}$/);

      const expectedChallengeMsg = `${harnessId}|${nonce}|${peerId}|${kp.publicKeyHex}`;
      expect(
        nodeCrypto.verify(
          null,
          Buffer.from(expectedChallengeMsg, "utf8"),
          nodePubKey,
          Buffer.from(challengeSigHex, "hex")
        )
      ).toBe(true);
    });

    it("persists Companion identity in memory when localStorage is absent and uses localStorage when present", () => {
      const id1 = getOrCreateCompanionIdentity();
      const id2 = getOrCreateCompanionIdentity();
      expect(id1.deviceId).toBe(id2.deviceId);
      expect(id1.publicKeyHex).toBe(id2.publicKeyHex);
      expect(id1.privateSeedHex).toBe(id2.privateSeedHex);
      expect(id1.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);

      const storageMap = new Map<string, string>();
      const prevStorage = (globalThis as any).localStorage;
      (globalThis as any).localStorage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storageMap.set(k, v);
        },
        removeItem: (k: string) => {
          storageMap.delete(k);
        },
      };
      try {
        const storedId = getOrCreateCompanionIdentity();
        expect(storageMap.size).toBe(1);
        const reloaded = getOrCreateCompanionIdentity();
        expect(reloaded).toEqual(storedId);
      } finally {
        if (prevStorage === undefined) {
          delete (globalThis as any).localStorage;
        } else {
          (globalThis as any).localStorage = prevStorage;
        }
      }
    });
  });

  // ==========================================================================
  // Unified PC <-> Mobile RPC Contract & Failure Honesty
  // ==========================================================================
  describe("Unified PC <-> Mobile RPC Contract & Failure Honesty", () => {
    it("supports all 7 unified PC->Mobile RPC methods and reports failure honestly", async () => {
      // 1. mobile_get_notifications
      const notifRes = await orchestrator.handleRobotRpcRequest({
        callId: "pc_1",
        method: "mobile_get_notifications",
        params: {},
      });
      expect(notifRes.success).toBe(true);
      const notifs = (notifRes.result as any).notifications as Array<Record<string, unknown>>;
      expect(notifs.length).toBeGreaterThanOrEqual(3);
      expect(notifs[0]).toHaveProperty("key");
      expect(notifs[0]).toHaveProperty("appName");
      expect(notifs[0]).toHaveProperty("sender");
      expect(notifs[0]).toHaveProperty("message");
      expect(notifs[0]).toHaveProperty("preview");
      expect(notifs[0]).toHaveProperty("canReply");

      // 2. mobile_send_reply (recipient lookup + failure honesty)
      const replyRes = await orchestrator.handleRobotRpcRequest({
        callId: "pc_2",
        method: "mobile_send_reply",
        params: { recipient: "Maya Lin", replyText: "Heading to the lab now!" },
      });
      expect(replyRes.success).toBe(true);
      expect((replyRes.result as any).delivered).toBe(true);

      const failedReplyRes = await orchestrator.handleRobotRpcRequest({
        callId: "pc_2_fail",
        method: "mobile_send_reply",
        params: { notificationKey: "missing_key", replyText: "Hello?" },
      });
      expect(failedReplyRes.success).toBe(false);
      expect(failedReplyRes.error).toContain("Reply delivery failed");

      // 3. mobile_dump_ui_tree
      const treeRes = await orchestrator.handleRobotRpcRequest({
        callId: "pc_3",
        method: "mobile_dump_ui_tree",
        params: {},
      });
      expect(treeRes.success).toBe(true);
      expect((treeRes.result as any).packageName).toBe("com.whatsapp");
      expect((treeRes.result as any).root).toBeDefined();

      // 4. mobile_click_element (success + failure honesty when target missing)
      const clickOk = await orchestrator.handleRobotRpcRequest({
        callId: "pc_4",
        method: "mobile_click_element",
        params: { resourceId: "com.whatsapp:id/send" },
      });
      expect(clickOk.success).toBe(true);

      const clickFail = await orchestrator.handleRobotRpcRequest({
        callId: "pc_4_fail",
        method: "mobile_click_element",
        params: { textMatch: "Nonexistent Button XYZ" },
      });
      expect(clickFail.success).toBe(false);
      expect(clickFail.error).toContain("Click element failed");

      // 5. mobile_input_text (accepts text or actionArg + failure honesty)
      const inputOk = await orchestrator.handleRobotRpcRequest({
        callId: "pc_5",
        method: "mobile_input_text",
        params: { resourceId: "com.whatsapp:id/entry", actionArg: "Typed via actionArg" },
      });
      expect(inputOk.success).toBe(true);

      const inputFail = await orchestrator.handleRobotRpcRequest({
        callId: "pc_5_fail",
        method: "mobile_input_text",
        params: { resourceId: "com.whatsapp:id/missing_box", text: "Fail" },
      });
      expect(inputFail.success).toBe(false);
      expect(inputFail.error).toContain("Input text failed");

      // 6. mobile_intent across all 9 intents + unknown intent failure
      const intentCases: Array<Record<string, unknown>> = [
        { intent: "open_app", appName: "Spotify" },
        { intent: "call", phoneNumber: "+15550100" },
        { intent: "alarm", hour: 6, minutes: 30, message: "Wake" },
        { intent: "timer", seconds: 120, message: "Brew" },
        { intent: "navigate", destination: "Caltrain Station" },
        { intent: "torch", enabled: true },
        { intent: "ringer", mode: "VIBRATE" },
        { intent: "media", command: "NEXT" },
        { intent: "search_web", query: "ESP32-S3 pinout", target: "google" },
      ];
      for (let idx = 0; idx < intentCases.length; idx++) {
        const intentRes = await orchestrator.handleRobotRpcRequest({
          callId: `pc_6_${idx}`,
          method: "mobile_intent",
          params: intentCases[idx]!,
        });
        expect(intentRes.success).toBe(true);
      }

      const unknownIntent = await orchestrator.handleRobotRpcRequest({
        callId: "pc_6_unknown",
        method: "mobile_intent",
        params: { intent: "teleport_to_mars" },
      });
      expect(unknownIntent.success).toBe(false);
      expect(unknownIntent.error).toContain("Unknown mobile intent");

      // Also fail honestly when bridge returns false on a valid intent
      const openSpy = vi
        .spyOn(bridge, "openApp")
        .mockResolvedValueOnce({ success: false, appName: "GhostApp", error: "Not installed" });
      try {
        const failIntent = await orchestrator.handleRobotRpcRequest({
          callId: "pc_6_bridge_fail",
          method: "mobile_intent",
          params: { action: "open_app", appName: "GhostApp" },
        });
        expect(failIntent.success).toBe(false);
        expect(failIntent.error).toContain("Not installed");
      } finally {
        openSpy.mockRestore();
      }

      // 7. mobile_get_telemetry
      const telemRes = await orchestrator.handleRobotRpcRequest({
        callId: "pc_7",
        method: "mobile_get_telemetry",
        params: {},
      });
      expect(telemRes.success).toBe(true);
      expect((telemRes.result as any).torchEnabled).toBe(true);
      expect((telemRes.result as any).ringerMode).toBe("VIBRATE");
    });
  });

  // ==========================================================================
  // Simultaneous Desktop Harness Ed25519 WS Link & Socket Reply Routing
  // ==========================================================================
  describe("Simultaneous Desktop Harness Ed25519 WS Link & Reply Routing", () => {
    it("authenticates Desktop Harness via Ed25519 challenge-response, keeps robot link independent, and routes RPC replies to originating socket", async () => {
      const conn = new RobotConnectionManager();
      const localOrch = new MobileHarnessOrchestrator(bridge, SdVaultClient.getInstance(), conn);
      const sendRobotResSpy = vi.spyOn(conn, "sendHarnessRpcResponse");

      const serverNonce = nodeCrypto.randomBytes(32).toString("hex");
      const harnessDeviceId = "harness-unit-test-1";
      const serverReceivedRpcRes: Array<{ callId: string; success: boolean; count?: number }> = [];

      const createMockWs = (rejectAuth = false) => {
        const serverParser = new FrameStreamParser();
        let serverAuthenticated = false;
        const wsObj: any = {
          readyState: 0, // CONNECTING
          binaryType: "arraybuffer",
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          close: () => {
            wsObj.readyState = 3;
            wsObj.onclose?.({ code: 1000, reason: "closed" });
          },
          send: (data: Uint8Array) => {
            serverParser.push(new Uint8Array(data));
          },
        };

        serverParser.onFrame((frame) => {
          if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
            const peerHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
            const msg = `${harnessDeviceId}|${serverNonce}|${peerHello.deviceId}|${peerHello.ed25519PublicKeyHex}`;
            const spkiDer = Buffer.concat([
              Buffer.from("302a300506032b6570032100", "hex"),
              Buffer.from(peerHello.ed25519PublicKeyHex, "hex"),
            ]);
            const pubKey = nodeCrypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
            const verified =
              !rejectAuth &&
              Boolean(peerHello.authSignatureHex) &&
              nodeCrypto.verify(
                null,
                Buffer.from(msg, "utf8"),
                pubKey,
                Buffer.from(peerHello.authSignatureHex!, "hex")
              );
            if (!verified) {
              wsObj.readyState = 3;
              wsObj.onclose?.({ code: 4401, reason: "Unauthorized" });
              return;
            }
            serverAuthenticated = true;
          } else if (frame.header.frameType === FrameType.HEARTBEAT_PING) {
            if (!serverAuthenticated) {
              wsObj.readyState = 3;
              wsObj.onclose?.({ code: 4401, reason: "Unauthorized" });
              return;
            }
            const pongBytes = encodeControlPayload(HeartbeatPayloadSchema, {
              timestampUs: Date.now() * 1000,
              batteryPercent: 100,
              wifiRssi: 0,
            });
            const raw = encodeFrame(FrameType.HEARTBEAT_PONG, pongBytes, 1);
            wsObj.onmessage?.({ data: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) });
          } else if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
            const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
            serverReceivedRpcRes.push({
              callId: res.callId,
              success: res.success,
              count: (res.result as any)?.count,
            });
          }
        });

        queueMicrotask(() => {
          wsObj.readyState = 1; // OPEN
          wsObj.onopen?.({});
          const helloBytes = encodeControlPayload(HelloHandshakeSchema, {
            deviceId: harnessDeviceId,
            firmwareVersion: "1.0.0-test",
            psramFreeBytes: 0,
            sdCardCapacityBytes: 0,
            sdCardFreeBytes: 0,
            ed25519PublicKeyHex: "a".repeat(64),
            capabilities: ["harness_rpc"],
            authChallengeNonce: serverNonce,
          });
          const raw = encodeFrame(FrameType.HELLO_HANDSHAKE, helloBytes, 1);
          wsObj.onmessage?.({ data: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) });
        });

        return wsObj as WebSocket;
      };

      try {
        // 1. Auth rejection never fakes connection
        const rejected = await conn.connectDesktopHarness("127.0.0.1", 8788, () =>
          createMockWs(true)
        );
        expect(rejected).toBe(false);
        expect(conn.isDesktopHarnessConnected()).toBe(false);

        // 2. Valid Ed25519 auth succeeds and remains simultaneous with robot simulator/link
        conn.bootSimulator();
        const connected = await conn.connectDesktopHarness("127.0.0.1", 8788, () =>
          createMockWs(false)
        );
        expect(connected).toBe(true);
        expect(conn.isDesktopHarnessConnected()).toBe(true);
        expect(conn.isSimulatorActive()).toBe(true);

        // 3. Incoming HARNESS_RPC_REQ on Desktop socket replies ONLY on Desktop socket
        const reqBytes = encodeControlPayload(HarnessRpcReqSchema, {
          callId: "dh_req_99",
          method: "mobile_get_notifications",
          params: {},
        });
        const frameBytes = encodeFrame(FrameType.HARNESS_RPC_REQ, reqBytes, 2);
        (conn as any).desktopSocket.onmessage({
          data: frameBytes.buffer.slice(frameBytes.byteOffset, frameBytes.byteOffset + frameBytes.byteLength),
        });

        await new Promise((r) => setTimeout(r, 30));
        expect(serverReceivedRpcRes).toHaveLength(1);
        expect(serverReceivedRpcRes[0]?.callId).toBe("dh_req_99");
        expect(serverReceivedRpcRes[0]?.success).toBe(true);
        expect(serverReceivedRpcRes[0]?.count).toBeGreaterThanOrEqual(3);
        expect(sendRobotResSpy).not.toHaveBeenCalled();

        // 4. Disconnecting robot does not drop Desktop Harness
        conn.disconnect();
        expect(conn.isDesktopHarnessConnected()).toBe(true);

        conn.disconnectDesktopHarness();
        expect(conn.isDesktopHarnessConnected()).toBe(false);
      } finally {
        sendRobotResSpy.mockRestore();
        localOrch.destroy();
        conn.disconnectDesktopHarness();
        conn.disconnect();
      }
    });
  });

  // ==========================================================================
  // Store Honesty: RUN_PC_SCRIPT Fake-Success Fix & Foreground Intent Honesty
  // ==========================================================================
  describe("Store Honesty: RUN_PC_SCRIPT & Foreground Intent Verification", () => {
    it("rejects RUN_PC_SCRIPT when result.output reports ok=false and exitCode=1 (zero fake success)", async () => {
      const { resetGeminiModelCacheForTest } = await import("../src/services/gemini-voice-client.js");
      resetGeminiModelCacheForTest();
      const prevNvKey = usePetBotStore.getState().nvidiaApiKey;
      const prevKey = usePetBotStore.getState().geminiApiKey;
      usePetBotStore.setState({ nvidiaApiKey: "", geminiApiKey: "test-key-pc-script" });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.includes("generativelanguage.googleapis.com")) {
          return new Response("Offline", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "run failing backup script",
                        spokenReply: "Running backup script.",
                        emotion: "FOCUSED",
                        continueLoop: false,
                        action: {
                          type: "RUN_PC_SCRIPT",
                          params: { name: "backup_fail", args: [] },
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const desktopConnSpy = vi
        .spyOn(robotConnection, "isDesktopHarnessConnected")
        .mockReturnValue(true);
      const rpcSpy = vi
        .spyOn(robotConnection, "sendDesktopHarnessRpcAndWait")
        .mockResolvedValue({
          callId: "dhrpc_fail_1",
          success: true,
          result: {
            output: {
              ok: false,
              exitCode: 1,
              stderr: "boom",
            },
          },
        });

      try {
        const res = await usePetBotStore.getState().executeVoiceCommand("run failing backup script");
        expect(rpcSpy).toHaveBeenCalledWith(
          "execute_partner_tool",
          {
            toolName: "script_run",
            params: { name: "backup_fail", args: [] },
            useHud: true,
          },
          30000
        );
        expect(res.actions).toContain("pc_script_failed: backup_fail");
        expect(res.actions).not.toContain("pc_script: backup_fail");
        expect(res.spokenText).toContain("boom");
        expect(res.spokenText).not.toContain("verified complete");
      } finally {
        rpcSpy.mockRestore();
        desktopConnSpy.mockRestore();
        globalThis.fetch = originalFetch;
        usePetBotStore.setState({ nvidiaApiKey: prevNvKey, geminiApiKey: prevKey });
        resetGeminiModelCacheForTest();
      }
    });

    it("dispatches foreground intents BEFORE speaking and speaks only honest failure when OPEN_APP fails", async () => {
      const { resetGeminiModelCacheForTest } = await import("../src/services/gemini-voice-client.js");
      resetGeminiModelCacheForTest();
      const prevNvKey = usePetBotStore.getState().nvidiaApiKey;
      const prevKey = usePetBotStore.getState().geminiApiKey;
      usePetBotStore.setState({ nvidiaApiKey: "", geminiApiKey: "test-key-fg-honesty" });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (!url.includes("generativelanguage.googleapis.com")) {
          return new Response("Offline", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        transcript: "open missing app",
                        spokenReply: "Opening MissingApp now!",
                        emotion: "HAPPY",
                        continueLoop: false,
                        action: {
                          type: "OPEN_APP",
                          params: { appName: "MissingApp" },
                        },
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const callOrder: string[] = [];
      const openSpy = vi
        .spyOn(mobilePartnerBridge, "openApp")
        .mockImplementation(async (appName) => {
          callOrder.push(`openApp:${appName}`);
          return { success: false, appName, error: "Not installed" };
        });
      const isConnectedSpy = vi.spyOn(robotConnection, "isConnected").mockReturnValue(true);
      const audioSpy = vi
        .spyOn(robotConnection, "streamAudioResponsePcm")
        .mockImplementation(async () => {
          callOrder.push("streamAudioResponsePcm");
          return true;
        });

      try {
        const res = await usePetBotStore.getState().executeVoiceCommand("open missing app");
        expect(callOrder).toEqual(["openApp:MissingApp", "streamAudioResponsePcm"]);
        expect(res.actions).toContain("open_app_failed: MissingApp");
        expect(res.spokenText).toContain("Could not find MissingApp");
        expect(res.spokenText).not.toContain("Opening MissingApp now");
      } finally {
        audioSpy.mockRestore();
        isConnectedSpy.mockRestore();
        openSpy.mockRestore();
        globalThis.fetch = originalFetch;
        usePetBotStore.setState({ nvidiaApiKey: prevNvKey, geminiApiKey: prevKey });
        resetGeminiModelCacheForTest();
      }
    });

    it("detects repeated failing mobile actions with MobileLoopDetector instead of looping 8 steps", async () => {
      const { MobileLoopDetector } = await import("../src/store/usePetBotStore.js");
      const detector = new MobileLoopDetector();
      expect(detector.record("CLICK_ELEMENT", { textMatch: "Next" }, false, "not found")).toBe("NUDGE");
      expect(detector.record("CLICK_ELEMENT", { textMatch: "Next" }, false, "not found")).toBe("STOP");
      expect(detector.record("SCROLL_FORWARD", {}, true, "scrolled")).toBe("OK");
    });

    it("evaluates otaUpdateClient & sha256 cleanly without circular TDZ on robotConnection", async () => {
      vi.resetModules();
      const { otaUpdateClient, computeSha256Hex } = await import("../src/services/ota-update-client.js");
      const { robotConnection: rc } = await import("../src/services/robot-connection.js");
      expect(otaUpdateClient).toBeDefined();
      expect(rc).toBeDefined();
      const digest = await computeSha256Hex(new TextEncoder().encode("lobo-ok"));
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    });

    it("exposes microphone and batteryOptimizationExempt permissions and updates store permissions", async () => {
      const perms = await bridge.checkPermissions();
      expect(typeof perms.microphone).toBe("boolean");
      expect(typeof perms.batteryOptimizationExempt).toBe("boolean");
      expect(await bridge.requestPermission("MICROPHONE")).toBe(true);
      expect(await bridge.requestPermission("BATTERY_OPTIMIZATION")).toBe(true);

      const reqSpy = vi.spyOn(mobilePartnerBridge, "requestPermission").mockResolvedValueOnce(true);
      const chkSpy = vi.spyOn(mobilePartnerBridge, "checkPermissions").mockResolvedValueOnce({
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: false,
        accessibilityService: true,
        callPhone: true,
      });
      try {
        const granted = await usePetBotStore.getState().requestAppPermission("BATTERY_OPTIMIZATION");
        expect(granted).toBe(true);
        expect(reqSpy).toHaveBeenCalledWith("BATTERY_OPTIMIZATION");
        expect(usePetBotStore.getState().permissions.batteryOptimizationExempt).toBe(true);
        expect(usePetBotStore.getState().permissions.microphone).toBe(true);
      } finally {
        reqSpy.mockRestore();
        chkSpy.mockRestore();
      }
    });

    it("ignores ambient idle UDP probes without status flicker and preserves post-wake audio on early snapshot", async () => {
      const { resetGeminiModelCacheForTest } = await import("../src/services/gemini-voice-client.js");
      resetGeminiModelCacheForTest();

      const listeners: Record<string, (evt: any) => void> = {};
      const setUdpSensSpy = vi.fn().mockResolvedValue({ success: true });
      const setUdpCmdSpy = vi.fn().mockResolvedValue({ success: true });
      const prevWindow = (globalThis as any).window;
      const hadWindow = "window" in globalThis;
      const prevNvKey = usePetBotStore.getState().nvidiaApiKey;
      const prevGemKey = usePetBotStore.getState().geminiApiKey;
      const prevStatus = usePetBotStore.getState().lastVoiceStatus;

      let fetchCall = 0;
      const capObj = {
        isNativePlatform: () => true,
        isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
        Plugins: {
          PetBotMobileHarness: {
            addListener: async (eventName: string, cb: (evt: any) => void) => {
              listeners[eventName] = cb;
              return { remove: async () => {} };
            },
            startUdpVoiceListener: async () => ({ success: true }),
            stopUdpVoiceListener: async () => ({ success: true }),
            getLocalWifiIp: async () => ({ ip: "192.168.43.10" }),
            setUdpSensitivity: setUdpSensSpy,
            setUdpCommandMode: setUdpCmdSpy,
            httpPostJson: async () => {
              fetchCall++;
              const transcript = fetchCall === 1 ? "background fan noise" : "Hey Lobo";
              return {
                ok: true,
                status: 200,
                body: JSON.stringify({
                  choices: [{ message: { content: transcript } }],
                }),
              };
            },
          },
        },
      };
      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: capObj,
      };

      const isConnSpy = vi.spyOn(robotConnection, "isConnected").mockReturnValue(true);
      const rpcSpy = vi.spyOn(robotConnection, "sendHarnessRpcRequest").mockResolvedValue(true);
      usePetBotStore.setState({
        nvidiaApiKey: "nvapi-test-key",
        geminiApiKey: "",
        lastVoiceStatus: "Hands-Free Ready",
      });

      // Tiny synthetic PCM/WAV base64 (40 bytes of zeros)
      const zeroB64 = btoa("\x00".repeat(40));

      try {
        await robotConnection.setMobileUdpSensitivity(450);
        expect(setUdpSensSpy).toHaveBeenCalledWith({ sensitivityRms: 450 });

        await robotConnection.startMobileUdpVoiceListener(undefined, true);
        expect(typeof listeners["udpVoiceUtterance"]).toBe("function");

        // 1. Ambient idle probe must NOT overwrite lastVoiceStatus
        listeners["udpVoiceUtterance"]({
          base64Wav: zeroB64,
          base64Pcm: zeroB64,
          isWakeSnapshot: false,
        });
        await vi.waitFor(() => expect(fetchCall).toBeGreaterThanOrEqual(1));
        await new Promise((r) => setTimeout(r, 30));
        expect(usePetBotStore.getState().lastVoiceStatus).toBe("Hands-Free Ready");

        // 2. Early 0.95s wake snapshot must enter command mode with preservePostWake = true
        listeners["udpVoiceUtterance"]({
          base64Wav: zeroB64,
          base64Pcm: zeroB64,
          isWakeSnapshot: true,
        });
        await vi.waitFor(() => expect(setUdpCmdSpy).toHaveBeenCalled());
        expect(setUdpCmdSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            active: true,
            silenceGapMs: 6000,
            initialWaitMs: 6000,
            preservePostWake: true,
          })
        );
      } finally {
        await robotConnection.stopMobileUdpVoiceListener();
        isConnSpy.mockRestore();
        rpcSpy.mockRestore();
        if (hadWindow) {
          (globalThis as any).window = prevWindow;
        } else {
          delete (globalThis as any).window;
        }
        usePetBotStore.setState({
          nvidiaApiKey: prevNvKey,
          geminiApiKey: prevGemKey,
          lastVoiceStatus: prevStatus,
        });
        resetGeminiModelCacheForTest();
      }
    });

    it("handles NVIDIA content:null silent wake probe and trailing-quote OPEN_APP({app}) JSON cleanly", async () => {
      const { processVoiceWavWithGemini, processTextWithGemini, resetGeminiModelCacheForTest } = await import(
        "../src/services/gemini-voice-client.js"
      );
      resetGeminiModelCacheForTest();

      const originalFetch = globalThis.fetch;
      const openSpy = vi.spyOn(mobilePartnerBridge, "openApp").mockResolvedValue({
        success: true,
        appName: "YouTube",
      });
      const speakSpy = vi.spyOn(mobilePartnerBridge, "speakOutLoud").mockResolvedValue(true);
      const prevNvKey = usePetBotStore.getState().nvidiaApiKey;
      const prevGemKey = usePetBotStore.getState().geminiApiKey;
      usePetBotStore.setState({ nvidiaApiKey: "nvapi-test-key", geminiApiKey: "" });

      try {
        // 1. Silent WAV -> NVIDIA HTTP 200 content: null must NOT throw
        globalThis.fetch = vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: null, role: "assistant" } }],
            }),
            { status: 200 }
          )
        ) as typeof fetch;

        const wakeRes = await processVoiceWavWithGemini(
          new Uint8Array(64),
          { habits: [], widgets: [], persona: "Nova" },
          "nvapi-test-key",
          true
        );
        expect(wakeRes.usedGemini).toBe(true);
        expect(wakeRes.transcript).toBe("");

        // 2. Trailing-quote JSON & params.app instead of params.appName
        const rawBrokenJson =
          '{"transcript":"open youtube","speechText":"Opening YouTube","spokenReply":"Opening YouTube","targetDevice":"PHONE","emotion":"HAPPY","continueLoop":false,"tasks":[{"targetDevice":"PHONE","type":"OPEN_APP","params":{"app":"youtube"}}],"action":{"type":"OPEN_APP","params":{"app":"youtube"}}}"}';
        globalThis.fetch = vi.fn().mockImplementation(async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: rawBrokenJson } }],
            }),
            { status: 200 }
          )
        ) as typeof fetch;

        const textTurn = await processTextWithGemini(
          "open youtube",
          { habits: [], widgets: [], persona: "Nova" },
          "nvapi-test-key"
        );
        expect(textTurn?.action.type).toBe("OPEN_APP");

        const execRes = await usePetBotStore.getState().executeVoiceCommand("open youtube");
        expect(openSpy).toHaveBeenCalledWith("youtube");
        expect(execRes.actions).toContain("open_app: YouTube");
      } finally {
        openSpy.mockRestore();
        speakSpy.mockRestore();
        globalThis.fetch = originalFetch;
        usePetBotStore.setState({ nvidiaApiKey: prevNvKey, geminiApiKey: prevGemKey });
        resetGeminiModelCacheForTest();
      }
    });

    it("isolates desktop heartbeats, sends widget order, wires native notificationPosted, and preserves host lock", async () => {
      const mgr = new RobotConnectionManager();
      const desktopSent: Uint8Array[] = [];
      const robotSent: Uint8Array[] = [];
      (mgr as any).desktopSocket = {
        readyState: 1,
        send: (buf: Uint8Array) => desktopSent.push(new Uint8Array(buf)),
      };
      (mgr as any).webSocket = {
        readyState: 1,
        send: (buf: Uint8Array) => robotSent.push(new Uint8Array(buf)),
      };

      const initialBatt = mgr.getTelemetry().batteryPct;
      const desktopPingPayload = encodeControlPayload(HeartbeatPayloadSchema, {
        timestampUs: 12345,
        batteryPercent: 42,
        wifiRssi: -91,
      });
      (mgr as any).handleDesktopInboundFrame({
        header: {
          frameType: FrameType.HEARTBEAT_PING,
          seqId: 7,
          flags: 0,
          payloadLength: desktopPingPayload.byteLength,
        },
        payload: desktopPingPayload,
      });
      await Promise.resolve();
      // Robot telemetry must NOT be overwritten by Desktop ping; PONG must go to Desktop WS only
      expect(mgr.getTelemetry().batteryPct).toBe(initialBatt);
      expect(desktopSent.length).toBe(1);
      expect(robotSent.length).toBe(0);

      // syncWidgetOrder sends both order and widgetIds
      robotSent.length = 0;
      await mgr.syncWidgetOrder(["w-clock", "w-pomodoro"]);
      expect(robotSent.length).toBe(1);
      const rpcFrameParser = new FrameStreamParser();
      let decodedRpc: { method: string; params: Record<string, unknown> } | null = null;
      rpcFrameParser.onFrame((f) => {
        if (f.header.frameType === FrameType.HARNESS_RPC_REQ) {
          decodedRpc = decodeControlPayload(HarnessRpcReqSchema, f.payload);
        }
      });
      rpcFrameParser.push(robotSent[0]!);
      const parsedRpc = decodedRpc as { method: string; params: Record<string, unknown> } | null;
      expect(parsedRpc?.method).toBe("widget.reorder");
      expect(parsedRpc?.params["order"]).toEqual(["w-clock", "w-pomodoro"]);
      expect(parsedRpc?.params["widgetIds"]).toEqual(["w-clock", "w-pomodoro"]);

      // preferredVoiceHostLock remains false once explicitly unlocked
      const capturedStartOpts: Array<Record<string, unknown>> = [];
      let registeredNotifCb: ((raw: Record<string, unknown>) => void) | null = null;
      const origWindow = (globalThis as any).window;
      (globalThis as any).window = {
        Capacitor: {
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              startUdpVoiceListener: async (opts: Record<string, unknown>) => {
                capturedStartOpts.push(opts);
                return { success: true };
              },
              getLocalWifiIp: async () => ({ ip: "192.168.1.50" }),
              addListener: async (evt: string, cb: (payload: Record<string, unknown>) => void) => {
                if (evt === "notificationPosted") registeredNotifCb = cb;
                return { remove: async () => {} };
              },
            },
          },
        },
      };
      try {
        await mgr.startMobileUdpVoiceListener(undefined, false);
        expect((mgr as any).preferredVoiceHostLock).toBe(false);
        expect(capturedStartOpts.at(-1)?.["lockHost"]).toBe(false);

        const nativeBridge = new MobilePartnerBridge();
        const received: MobileNotification[] = [];
        const unsub = nativeBridge.onNotificationReceived((n) => received.push(n));
        await Promise.resolve();
        expect(registeredNotifCb).not.toBeNull();
        registeredNotifCb?.({
          id: "live_1",
          key: "0|com.whatsapp|99|tag|1000",
          packageName: "com.whatsapp",
          appName: "WhatsApp",
          sender: "Sam",
          message: "Ping from native listener",
          postTime: 1700000000000,
          canReply: true,
        });
        expect(received.length).toBe(1);
        expect(received[0]?.sender).toBe("Sam");
        unsub();
      } finally {
        (globalThis as any).window = origWindow;
      }
    });

    it("exposes Artemis snapshot/gesture methods, APP_INFO permission, and disables synthetic sine fallback in non-Vitest runtime", async () => {
      const snap = await bridge.artemisSnapshot({ includeScreenshot: false, wantXml: true });
      expect(snap.success).toBe(true);
      expect(snap.width).toBe(1080);
      expect(snap.height).toBe(2400);
      expect(snap.elements.length).toBeGreaterThan(0);
      expect(snap.elements[0]?.index).toBe(0);
      expect(snap.elements[0]?.normBounds).toHaveLength(4);
      expect(snap.xml).toContain("<hierarchy");

      const tapByIndex = await bridge.artemisTap({ index: 0 });
      expect(tapByIndex.success).toBe(true);
      expect(typeof tapByIndex.xPx).toBe("number");

      const tapByNorm = await bridge.artemisTap({ xNorm: 500, yNorm: 500, longPress: true });
      expect(tapByNorm).toEqual({
        success: true,
        xPx: 540,
        yPx: 1200,
        method: "mock_long_press",
      });

      const swipeRes = await bridge.artemisSwipe({ direction: "up", durationMs: 320 });
      expect(swipeRes.success).toBe(true);
      expect(swipeRes.y1Px).toBeGreaterThan(swipeRes.y2Px ?? 0);

      const typeRes = await bridge.artemisTypeText({ text: "hello lobo", submit: true });
      expect(typeRes).toEqual({ success: true, textLength: 10, submitted: true });

      const globalRes = await bridge.artemisGlobalAction("quick_settings");
      expect(globalRes).toEqual({ success: true, action: "quick_settings" });

      expect(await bridge.openAppInfoSettings()).toBe(true);
      expect(await bridge.requestPermission("APP_INFO")).toBe(true);
      expect(await usePetBotStore.getState().openAppInfoSettings()).toBe(true);
      expect(await usePetBotStore.getState().requestAppPermission("APP_INFO")).toBe(true);

      const { synthesizeReplyToPcm16 } = await import("../src/services/gemini-voice-client.js");
      const prevVitest = process.env["VITEST"];
      try {
        // Under Vitest mock mode, synthetic buffer stays non-empty for unit tests
        const vitestPcm = await synthesizeReplyToPcm16("Hello Lobo");
        expect(vitestPcm.byteLength).toBeGreaterThan(0);

        // Outside Vitest (real runtime without native TTS), returns 0 bytes so ESP32 never plays synthetic beeps
        delete process.env["VITEST"];
        const runtimePcm = await synthesizeReplyToPcm16("Hello Lobo");
        expect(runtimePcm.byteLength).toBe(0);
      } finally {
        if (prevVitest !== undefined) {
          process.env["VITEST"] = prevVitest;
        }
      }
    });

    it("routes ONLY mobile UI tasks to Artemis, rejects premature DONE on search results, and confirms playback before DONE", async () => {
      const {
        shouldUseArtemisMobileEngine,
        runArtemisMobileAgent,
        EmotionId,
      } = await import("../src/mobile-harness/index.js").then(async (m) => ({
        ...m,
        ...(await import("@petbot/protocol")),
      }));

      // Strictly Mobile ONLY — never Desktop PC actions or direct hardware intents
      expect(shouldUseArtemisMobileEngine("play f1 show", "PLAY_MEDIA", "PHONE")).toBe(true);
      expect(shouldUseArtemisMobileEngine("open whatsapp and message maya hello", "OPEN_APP", "PHONE")).toBe(true);
      expect(shouldUseArtemisMobileEngine("play f1 on youtube", "NONE", "NONE")).toBe(true);
      expect(shouldUseArtemisMobileEngine("organize downloads on my pc", "DESKTOP_TOOL", "DESKTOP")).toBe(false);
      expect(shouldUseArtemisMobileEngine("open chrome on pc", "OPEN_APP", "DESKTOP")).toBe(false);
      expect(shouldUseArtemisMobileEngine("turn on flashlight", "TORCH", "PHONE")).toBe(false);
      expect(shouldUseArtemisMobileEngine("open calculator", "OPEN_APP", "PHONE")).toBe(false);

      // Simulate YouTube flow: search results first (model tries DONE -> Validator rejects!) -> tap card -> video player -> DONE
      let stepCall = 0;
      let screenPhase: "SEARCH_RESULTS" | "PLAYER_PLAYING" = "SEARCH_RESULTS";
      const tapCalls: Array<{ index?: number; xNorm?: number; yNorm?: number }> = [];
      const capturedPrompts: string[] = [];

      const searchElements = [
        {
          index: 0,
          class: "android.widget.EditText",
          package: "com.google.android.youtube",
          "resource-id": "com.google.android.youtube:id/search_edit_text",
          text: "f1 show",
          "content-desc": "Search YouTube",
          bounds: "[60,80][960,180]",
          parsed_bounds: { left: 60, top: 80, right: 960, bottom: 180 },
          normBounds: [55, 33, 889, 75] as const,
          centerX: 510,
          centerY: 130,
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
          editable: true,
        },
        {
          index: 1,
          class: "android.view.ViewGroup",
          package: "com.google.android.youtube",
          "resource-id": "com.google.android.youtube:id/results",
          text: "F1 The Official F1 Show Highlights",
          "content-desc": "F1 The Official F1 Show Highlights 14 minutes",
          bounds: "[40,420][1040,980]",
          parsed_bounds: { left: 40, top: 420, right: 1040, bottom: 980 },
          normBounds: [37, 175, 963, 408] as const,
          centerX: 540,
          centerY: 700,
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
        },
      ];

      const playerElements = [
        {
          index: 0,
          class: "android.view.View",
          package: "com.google.android.youtube",
          "resource-id": "com.google.android.youtube:id/watch_player",
          text: "",
          "content-desc": "Video player",
          bounds: "[0,80][1080,680]",
          parsed_bounds: { left: 0, top: 80, right: 1080, bottom: 680 },
          normBounds: [0, 33, 1000, 283] as const,
          centerX: 540,
          centerY: 380,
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
        },
        {
          index: 1,
          class: "android.widget.ImageView",
          package: "com.google.android.youtube",
          "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
          text: "",
          "content-desc": "Pause video",
          bounds: "[460,300][620,460]",
          parsed_bounds: { left: 460, top: 300, right: 620, bottom: 460 },
          normBounds: [426, 125, 574, 192] as const,
          centerX: 540,
          centerY: 380,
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
        },
        {
          index: 2,
          class: "android.widget.TextView",
          package: "com.google.android.youtube",
          "resource-id": "com.google.android.youtube:id/title",
          text: "The Official F1 Show",
          "content-desc": "The Official F1 Show",
          bounds: "[40,720][960,810]",
          parsed_bounds: { left: 40, top: 720, right: 960, bottom: 810 },
          normBounds: [37, 300, 889, 338] as const,
          centerX: 500,
          centerY: 765,
          clickable: false,
          scrollable: false,
          checkable: false,
          checked: false,
          enabled: true,
          focusable: false,
          focused: false,
          selected: false,
          password: false,
          "long-clickable": false,
          "visible-to-user": true,
        },
      ];

      const mockBridge = {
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
        openApp: async (appName: string) => ({ success: true, appName }),
        playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
        searchWeb: async () => true,
        artemisSnapshot: async () => ({
          success: true,
          packageName: "com.google.android.youtube",
          activityName:
            screenPhase === "PLAYER_PLAYING"
              ? "com.google.android.apps.youtube.app.WatchWhileActivity"
              : "com.google.android.apps.youtube.app.SearchActivity",
          width: 1080,
          height: 2400,
          rotation: 0,
          hasScreenshot: true,
          screenshotBase64: "ZmFrZV9qcGVn",
          screenshotMime: "image/jpeg" as const,
          elements: screenPhase === "PLAYER_PLAYING" ? playerElements : searchElements,
          xml: "",
        }),
        artemisTap: async (opts: any) => {
          tapCalls.push(opts);
          if (opts.index === 1 && screenPhase === "SEARCH_RESULTS") {
            screenPhase = "PLAYER_PLAYING";
          }
          return { success: true, xPx: 540, yPx: 700, method: "mock_gesture" };
        },
        artemisSwipe: async () => ({ success: true }),
        artemisTypeText: async () => ({ success: true, textLength: 7, submitted: true }),
        artemisGlobalAction: async (action: any) => ({ success: true, action }),
        waitForScreenSettle: async () => ({
          settled: true,
          packageName: "com.google.android.youtube",
        }),
      };

      const res = await runArtemisMobileAgent(
        {
          transcript: "play f1 show",
          spokenReply: "Searching YouTube for F1 show.",
          speechText: "Searching YouTube for F1 show.",
          emotion: EmotionId.FOCUSED,
          action: { type: "PLAY_MEDIA", params: { query: "f1 show", app: "youtube" } },
          usedGemini: true,
        },
        "play f1 show",
        { habits: [], widgets: [], persona: "Nova" },
        "nvapi-test",
        {
          bridge: mockBridge,
          sleep: async () => {},
          decideStep: async ({ userPrompt }) => {
            stepCall++;
            capturedPrompts.push(userPrompt);
            if (stepCall === 1) {
              // LLM tries premature DONE while still on search results
              return {
                modelUsed: "mock-vlm",
                usedScreenshot: true,
                text: JSON.stringify({
                  phase1Observation: "YouTube search results opened.",
                  phase2Plan: "Finish.",
                  phase3VerificationCheck: "Results visible.",
                  action: "report_status",
                  params: { status: "DONE", speechText: "Opened F1 show." },
                }),
              };
            }
            if (stepCall === 2) {
              // After validator feedback, taps the F1 result card [1]
              return {
                modelUsed: "mock-vlm",
                usedScreenshot: true,
                text: JSON.stringify({
                  phase1Observation: "Search card [1] shows F1 The Official F1 Show Highlights.",
                  phase2Plan: "Tap result card [1].",
                  phase3VerificationCheck: "Playback not started yet.",
                  action: "tap",
                  params: { index: 1 },
                }),
              };
            }
            return {
              modelUsed: "mock-vlm",
              usedScreenshot: true,
              text: JSON.stringify({
                phase1Observation: "Watch player open with Pause video control visible.",
                phase2Plan: "Report confirmed playback.",
                phase3VerificationCheck: "Pause video button and player visible.",
                action: "report_status",
                params: {
                  status: "DONE",
                  speechText: "Playing The Official F1 Show on YouTube.",
                  verificationEvidence: "watch_player and Pause video control visible",
                },
              }),
            };
          },
        }
      );

      expect(res.status).toBe("DONE");
      expect(stepCall).toBe(3);
      expect(capturedPrompts[1]).toContain("VALIDATOR FEEDBACK");
      expect(capturedPrompts[1]).toContain("Playback not verified yet");
      expect(tapCalls).toHaveLength(1);
      expect(tapCalls[0]?.index).toBe(1);
      expect(res.spokenReply).toContain("Playing The Official F1 Show");
    });

    it("uses the native deterministic media result fast path before invoking the model again", async () => {
      const { runArtemisMobileAgent } = await import("../src/mobile-harness/index.js");
      let phase: "RESULTS" | "PLAYER" = "RESULTS";
      let modelCalls = 0;
      const resultCard = {
        index: 4,
        class: "android.view.ViewGroup",
        package: "com.google.android.youtube",
        "resource-id": "com.google.android.youtube:id/result_card",
        text: "F1 The Official F1 Show",
        "content-desc": "F1 The Official F1 Show 14 minutes",
        bounds: "[40,420][1040,980]",
        parsed_bounds: { left: 40, top: 420, right: 1040, bottom: 980 },
        normBounds: [37, 175, 963, 408] as const,
        centerX: 540,
        centerY: 700,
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
      };
      const playerControls = {
        index: 1,
        class: "android.widget.ImageView",
        package: "com.google.android.youtube",
        "resource-id": "com.google.android.youtube:id/player_control_play_pause_replay_button",
        text: "",
        "content-desc": "Pause video",
        bounds: "[460,300][620,460]",
        parsed_bounds: { left: 460, top: 300, right: 620, bottom: 460 },
        normBounds: [426, 125, 574, 192] as const,
        centerX: 540,
        centerY: 380,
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
      };
      const playerTitle = {
        ...resultCard,
        index: 2,
        class: "android.widget.TextView",
        "resource-id": "com.google.android.youtube:id/title",
        text: "The Official F1 Show",
        "content-desc": "The Official F1 Show",
        clickable: false,
        focusable: false,
      };

      const bridge = {
        isNative: () => true,
        checkPermissions: async () => ({ accessibilityService: true }),
        openApp: async () => ({ success: true, appName: "YouTube" }),
        playMedia: async () => ({ success: true, packageName: "com.google.android.youtube" }),
        searchWeb: async () => true,
        waitForScreenSettle: async () => ({ settled: true, packageName: "com.google.android.youtube" }),
        artemisSnapshot: async () => ({
          success: true,
          packageName: "com.google.android.youtube",
          activityName:
            phase === "PLAYER"
              ? "com.google.android.apps.youtube.app.WatchWhileActivity"
              : "com.google.android.apps.youtube.app.SearchActivity",
          width: 1080,
          height: 2400,
          rotation: 0,
          hasScreenshot: false,
          screenshotBase64: "",
          screenshotMime: "image/jpeg" as const,
          elements: phase === "PLAYER" ? [playerControls, playerTitle] : [resultCard],
          xml: "",
        }),
        artemisTap: async (options: { index?: number }) => {
          expect(options.index).toBe(4);
          phase = "PLAYER";
          return { success: true, method: "accessibility" };
        },
        artemisSwipe: async () => ({ success: true }),
        artemisTypeText: async () => ({ success: true }),
        artemisGlobalAction: async () => ({ success: true }),
      };

      const result = await runArtemisMobileAgent(
        {
          transcript: "play f1 show",
          spokenReply: "Searching YouTube.",
          speechText: "Searching YouTube.",
          emotion: EmotionId.FOCUSED,
          action: { type: "PLAY_MEDIA", params: { query: "f1 show", app: "youtube" } },
          usedGemini: true,
        },
        "play f1 show",
        { habits: [], widgets: [], persona: "Nova" },
        "nvapi-test",
        {
          bridge,
          decideStep: async () => {
            modelCalls++;
            throw new Error("The deterministic native path should finish this unambiguous request");
          },
        }
      );

      expect(result.status).toBe("DONE");
      expect(result.stepsTaken).toBe(0);
      expect(modelCalls).toBe(0);
      expect(result.executedActions).toContain("fast_media_result_tap:[4]");
      expect(result.executedActions).toContain(
        "fast_media_verified: player controls and matching title visible"
      );
    });

    it("offloads voice WAV to PC LAN :8447/stt before falling back cleanly on unreachable/503", async () => {
      const { transcribeWithPcLanStt, pcm16ToWavBytes } = await import(
        "../src/services/gemini-voice-client.js"
      );
      const originalFetch = globalThis.fetch;
      const sampleWav = pcm16ToWavBytes(new Uint8Array(3200), 16000);
      const calls: string[] = [];

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({
            ok: true,
            transcript: "Hey Lobo play F1 show",
            wakeMatched: true,
            wakeOnly: false,
            isStop: false,
            commandText: "play f1 show",
            latencyMs: 142.5,
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      try {
        const res = await transcribeWithPcLanStt("192.168.1.50", sampleWav, false, 1500);
        expect(calls[0]).toBe("http://192.168.1.50:8447/stt?convActive=0");
        expect(res).toEqual({
          ok: true,
          transcript: "Hey Lobo play F1 show",
          wakeMatched: true,
          wakeOnly: false,
          isStop: false,
          commandText: "play f1 show",
          latencyMs: 142.5,
        });

        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ ok: false, error: "Whisper not loaded" }), {
            status: 503,
          })) as typeof fetch;
        const miss = await transcribeWithPcLanStt("192.168.1.50", sampleWav, false, 1500);
        expect(miss).toBeNull();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("wires continuous phone-mic wake bridge methods and Phone Mic Fast Wake setting cleanly", async () => {
      const listeners: Record<string, (raw: any) => void> = {};
      const startSpy = vi.fn().mockResolvedValue({ success: true, active: true });
      const stopSpy = vi.fn().mockResolvedValue({ success: true, active: false });
      const pauseSpy = vi.fn().mockResolvedValue({ success: true });
      const prevWindow = (globalThis as any).window;
      const hadWindow = "window" in globalThis;

      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: {
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              startContinuousPhoneWake: startSpy,
              stopContinuousPhoneWake: stopSpy,
              pausePhoneMicWake: pauseSpy,
              addListener: async (name: string, cb: (raw: any) => void) => {
                listeners[name] = cb;
                return { remove: async () => {} };
              },
            },
          },
        },
      };

      try {
        const nativeBridge = new MobilePartnerBridge();
        const events: Array<{ type: string; transcript: string }> = [];
        const unsub = nativeBridge.onPhoneWakeEvent((e) => events.push(e));
        await Promise.resolve();

        expect(await nativeBridge.startContinuousPhoneWake()).toBe(true);
        await nativeBridge.pausePhoneMicWake(1500);
        await nativeBridge.stopContinuousPhoneWake();

        listeners["phoneWakeEvent"]?.({ type: "wake_partial", transcript: "Hey Lobo" });
        listeners["phoneWakeEvent"]?.({ type: "final", transcript: "Hey Lobo turn on torch" });

        expect(startSpy).toHaveBeenCalledTimes(1);
        expect(pauseSpy).toHaveBeenCalledWith({ durationMs: 1500 });
        expect(stopSpy).toHaveBeenCalledTimes(1);
        expect(events).toEqual([
          { type: "wake_partial", transcript: "Hey Lobo" },
          { type: "final", transcript: "Hey Lobo turn on torch" },
        ]);
        unsub();
      } finally {
        if (hadWindow) {
          (globalThis as any).window = prevWindow;
        } else {
          delete (globalThis as any).window;
        }
      }

      const prevSetting = usePetBotStore.getState().hardwareSettings.phoneMicWakeEnabled;
      await usePetBotStore.getState().updateHardwareSettings({ phoneMicWakeEnabled: false });
      expect(usePetBotStore.getState().hardwareSettings.phoneMicWakeEnabled).toBe(false);
      await usePetBotStore
        .getState()
        .updateHardwareSettings({ phoneMicWakeEnabled: prevSetting ?? true });
    });

    it("maps native getDeviceStateSnapshot PLAYING/PAUSED sessions and SecurityException fallback cleanly", async () => {
      // 1. Deterministic mock snapshot
      await bridge.toggleTorch(true);
      await bridge.setRingerMode("SILENT");
      bridge.setMockDeviceState({
        nextAlarmTriggerMs: 1735000000000,
        mediaSessions: [
          {
            packageName: "com.spotify.music",
            playbackState: "PLAYING",
            title: "Midnight City",
            artist: "M83",
            positionMs: 42000,
          },
        ],
      });
      const mockSnap = await bridge.getDeviceStateSnapshot();
      expect(mockSnap.torchEnabled).toBe(true);
      expect(mockSnap.ringerMode).toBe("SILENT");
      expect(mockSnap.nextAlarmTriggerMs).toBe(1735000000000);
      expect(mockSnap.isMusicActive).toBe(true);
      expect(mockSnap.mediaSessionsAvailable).toBe(true);
      expect(mockSnap.mediaSessions).toHaveLength(1);
      expect(mockSnap.mediaSessions[0]?.playbackState).toBe("PLAYING");

      // 2. Native Capacitor plugin mapping (PLAYING, PAUSED, package alias, SecurityException fallback)
      const prevWindow = (globalThis as any).window;
      const hadWindow = "window" in globalThis;
      const nativeSnapshotSpy = vi
        .fn()
        .mockResolvedValueOnce({
          timestamp: 1735000001234,
          foregroundPackage: "com.google.android.youtube",
          foregroundActivity: "com.google.android.apps.youtube.app.WatchWhileActivity",
          accessibilityAvailable: true,
          mediaSessionsAvailable: true,
          mediaSessions: [
            {
              packageName: "com.google.android.youtube",
              playbackState: "PLAYING",
              title: "F1 Highlights",
              artist: "Formula 1",
              positionMs: 15200,
            },
            {
              package: "com.spotify.music",
              playbackState: "PAUSED",
              title: "Starlight",
              artist: "Muse",
              positionMs: -1,
            },
          ],
          torchEnabled: false,
          ringerMode: "VIBRATE",
          nextAlarmTriggerMs: 1735003600000,
          isMusicActive: true,
        })
        .mockResolvedValueOnce({
          timestamp: 1735000002345,
          foregroundPackage: "com.whatsapp",
          foregroundActivity: "com.whatsapp.HomeActivity",
          accessibilityAvailable: true,
          mediaSessionsAvailable: false,
          mediaSessions: [],
          torchEnabled: true,
          ringerMode: "NORMAL",
          nextAlarmTriggerMs: null,
          isMusicActive: false,
        })
        .mockRejectedValueOnce(new Error("SecurityException: missing notification listener"));

      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: {
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              getDeviceStateSnapshot: nativeSnapshotSpy,
            },
          },
        },
      };

      try {
        const nativeBridge = new MobilePartnerBridge();
        const playingSnap = await nativeBridge.getDeviceStateSnapshot();
        expect(playingSnap.foregroundPackage).toBe("com.google.android.youtube");
        expect(playingSnap.foregroundActivity).toContain("WatchWhileActivity");
        expect(playingSnap.accessibilityAvailable).toBe(true);
        expect(playingSnap.mediaSessionsAvailable).toBe(true);
        expect(playingSnap.ringerMode).toBe("VIBRATE");
        expect(playingSnap.nextAlarmTriggerMs).toBe(1735003600000);
        expect(playingSnap.isMusicActive).toBe(true);
        expect(playingSnap.mediaSessions).toEqual([
          {
            packageName: "com.google.android.youtube",
            playbackState: "PLAYING",
            title: "F1 Highlights",
            artist: "Formula 1",
            positionMs: 15200,
          },
          {
            packageName: "com.spotify.music",
            playbackState: "PAUSED",
            title: "Starlight",
            artist: "Muse",
            positionMs: 0,
          },
        ]);

        const deniedSnap = await nativeBridge.getDeviceStateSnapshot();
        expect(deniedSnap.mediaSessionsAvailable).toBe(false);
        expect(deniedSnap.mediaSessions).toEqual([]);
        expect(deniedSnap.nextAlarmTriggerMs).toBeNull();
        expect(deniedSnap.torchEnabled).toBe(true);
        expect(deniedSnap.isMusicActive).toBe(false);

        const thrownSnap = await nativeBridge.getDeviceStateSnapshot();
        expect(thrownSnap.mediaSessionsAvailable).toBe(false);
        expect(thrownSnap.mediaSessions).toEqual([]);
      } finally {
        if (hadWindow) {
          (globalThis as any).window = prevWindow;
        } else {
          delete (globalThis as any).window;
        }
      }
    });

    it("verifies expectedText/expectedDesc/bounds in artemisTap and forwards sortByDate for YouTube intents", async () => {
      const snap = await bridge.artemisSnapshot({ includeScreenshot: false });
      const mayaElem = snap.elements.find((e) => e.text === "Maya Lin");
      expect(mayaElem).toBeDefined();

      const okTap = await bridge.artemisTap({
        index: mayaElem!.index,
        expectedText: "Maya Lin",
        bounds: mayaElem!.parsed_bounds,
      });
      expect(okTap.success).toBe(true);

      const staleTextTap = await bridge.artemisTap({
        index: mayaElem!.index,
        expectedText: "Unrelated Contact",
      });
      expect(staleTextTap.success).toBe(false);
      expect(staleTextTap.error).toContain("Stale target");

      const staleBoundsTap = await bridge.artemisTap({
        index: mayaElem!.index,
        bounds: { left: 0, top: 1800, right: 200, bottom: 1900 },
      });
      expect(staleBoundsTap.success).toBe(false);
      expect(staleBoundsTap.error).toContain("Stale target");

      await bridge.playMedia("f1 highlights", "youtube", true);
      await bridge.searchWeb("spacex launch", "youtube", true);
      const history = bridge.getIntentHistory();
      expect(history).toContainEqual({
        type: "PLAY_MEDIA",
        query: "f1 highlights",
        app: "youtube",
        sortByDate: true,
      });
      expect(history).toContainEqual({
        type: "SEARCH_WEB",
        query: "spacex launch",
        target: "youtube",
        sortByDate: true,
      });
    });
  });

  describe("Android Keystore Secure Storage & PCM-only UDP Bridge", () => {
    it("encodes 16kHz PCM16 mono bytes into a valid 44-byte RIFF/WAVE header", () => {
      const pcm = new Uint8Array([0x01, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x12, 0x34]);
      const wav = encodePcm16ToWavBytes(pcm, 16000);

      expect(wav.byteLength).toBe(44 + pcm.byteLength);
      expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
      expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
      expect(String.fromCharCode(...wav.slice(12, 16))).toBe("fmt ");
      expect(String.fromCharCode(...wav.slice(36, 40))).toBe("data");

      const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
      expect(view.getUint32(4, true)).toBe(36 + pcm.byteLength);
      expect(view.getUint16(20, true)).toBe(1); // PCM
      expect(view.getUint16(22, true)).toBe(1); // mono
      expect(view.getUint32(24, true)).toBe(16000);
      expect(view.getUint32(28, true)).toBe(32000);
      expect(view.getUint16(32, true)).toBe(2);
      expect(view.getUint16(34, true)).toBe(16);
      expect(view.getUint32(40, true)).toBe(pcm.byteLength);
      expect(wav.slice(44)).toEqual(pcm);

      // Odd trailing byte is trimmed cleanly to maintain 16-bit alignment
      const oddWav = encodePcm16ToWavBytes(new Uint8Array([0x10, 0x20, 0x99]), 16000);
      expect(oddWav.byteLength).toBe(46);
      expect(oddWav.slice(44)).toEqual(new Uint8Array([0x10, 0x20]));
    });

    it("synthesizes WAV in RobotConnectionManager when udpVoiceUtterance emits PCM-only payload", async () => {
      const hadWindow = "window" in globalThis;
      const prevWindow = (globalThis as any).window;
      const listeners = new Map<string, (evt: any) => void>();

      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: {
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              addListener: vi.fn(async (eventName: string, cb: (evt: any) => void) => {
                listeners.set(eventName, cb);
                return { remove: async () => listeners.delete(eventName) };
              }),
              startUdpVoiceListener: vi.fn(async () => ({ success: true })),
              getLocalWifiIp: vi.fn(async () => ({ ip: "192.168.1.25" })),
            },
          },
        },
      };

      const mgr = new RobotConnectionManager();
      const received: Array<{
        wav: Uint8Array;
        pcm: Uint8Array;
        source: string;
        isWakeSnapshot?: boolean;
      }> = [];
      const unsub = mgr.onVoiceUtterance((wav, pcm, source, meta) => {
        received.push({ wav, pcm, source, isWakeSnapshot: meta?.isWakeSnapshot });
      });

      try {
        const started = await mgr.startMobileUdpVoiceListener(undefined, true);
        expect(started).toBe(true);

        const uttListener = listeners.get("udpVoiceUtterance");
        expect(uttListener).toBeDefined();

        const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
        const base64Pcm = Buffer.from(pcm).toString("base64");

        // PCM-only event (no base64Wav)
        uttListener!({
          base64Pcm,
          durationMs: 120,
          esp32Ip: "192.168.1.99",
          isWakeSnapshot: true,
        });

        expect(received).toHaveLength(1);
        expect(received[0]!.source).toBe("udp");
        expect(received[0]!.isWakeSnapshot).toBe(true);
        expect(received[0]!.pcm).toEqual(pcm);
        expect(received[0]!.wav).toEqual(encodePcm16ToWavBytes(pcm, 16000));
        expect(mgr.getCurrentHostIp()).toBe("192.168.1.99");

        // Backwards-compatible dual base64Wav + base64Pcm event
        const customWav = encodePcm16ToWavBytes(pcm, 8000);
        uttListener!({
          base64Pcm,
          base64Wav: Buffer.from(customWav).toString("base64"),
          esp32Ip: "192.168.1.99",
          isWakeSnapshot: false,
        });
        expect(received).toHaveLength(2);
        expect(received[1]!.wav).toEqual(customWav);
        expect(received[1]!.isWakeSnapshot).toBe(false);
      } finally {
        unsub();
        mgr.disconnect();
        if (hadWindow) {
          (globalThis as any).window = prevWindow;
        } else {
          delete (globalThis as any).window;
        }
      }
    });

    it("falls back safely in web/non-native mode and delegates secureStoreSet/Get/Remove to native plugin", async () => {
      // Non-native fallback (no Capacitor plugin)
      expect(await mobilePartnerBridge.secureStoreSet("api_key", "nvapi-test")).toEqual({
        success: false,
        error: "Native secure storage unavailable",
      });
      expect(await mobilePartnerBridge.secureStoreGet("api_key")).toEqual({
        success: false,
        value: null,
        error: "Native secure storage unavailable",
      });
      expect(await mobilePartnerBridge.secureStoreRemove("api_key")).toEqual({
        success: false,
        error: "Native secure storage unavailable",
      });

      const hadWindow = "window" in globalThis;
      const prevWindow = (globalThis as any).window;
      const store = new Map<string, string>();
      const setSpy = vi.fn(async ({ key, value }: { key: string; value: string }) => {
        store.set(key, value);
        return { success: true };
      });
      const getSpy = vi.fn(async ({ key }: { key: string }) => ({
        success: true,
        value: store.get(key) ?? null,
      }));
      const removeSpy = vi.fn(async ({ key }: { key: string }) => {
        store.delete(key);
        return { success: true };
      });

      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: {
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              secureStoreSet: setSpy,
              secureStoreGet: getSpy,
              secureStoreRemove: removeSpy,
            },
          },
        },
      };

      try {
        const nativeBridge = new MobilePartnerBridge();
        expect(await nativeBridge.secureStoreSet("lobo_nvidia_api_key", "nvapi-secret-123")).toEqual({
          success: true,
        });
        expect(setSpy).toHaveBeenCalledWith({
          key: "lobo_nvidia_api_key",
          value: "nvapi-secret-123",
        });

        expect(await nativeBridge.secureStoreGet("lobo_nvidia_api_key")).toEqual({
          success: true,
          value: "nvapi-secret-123",
        });
        expect(await nativeBridge.secureStoreGet("missing_key")).toEqual({
          success: true,
          value: null,
        });

        expect(await nativeBridge.secureStoreRemove("lobo_nvidia_api_key")).toEqual({
          success: true,
        });
        expect(await nativeBridge.secureStoreGet("lobo_nvidia_api_key")).toEqual({
          success: true,
          value: null,
        });

        getSpy.mockRejectedValueOnce(new Error("Keystore unavailable"));
          expect(await nativeBridge.secureStoreGet("lobo_nvidia_api_key")).toEqual({
          success: false,
          value: null,
          error: "Keystore unavailable",
        });
      } finally {
        if (hadWindow) {
          (globalThis as any).window = prevWindow;
        } else {
          delete (globalThis as any).window;
        }
      }
    });

    it("enforces hostMicOnly on reconnects and silently wakes Lobo via AudioRecord without mobile popups or TTS 'Yes?'", async () => {
      const listeners: Record<string, (payload: any) => void> = {};
      const startUdpSpy = vi.fn().mockResolvedValue({ success: true });
      const startPhoneSpy = vi.fn().mockResolvedValue({ success: true, active: true, engine: "audio_record" });
      const stopPhoneSpy = vi.fn().mockResolvedValue({ success: true, active: false });
      const setPhoneCmdSpy = vi.fn().mockResolvedValue({ success: true, active: true, windowMs: 6000 });
      const setPhoneSensSpy = vi.fn().mockResolvedValue({ success: true, sensitivity: 65 });
      const speakOutLoudSpy = vi.fn().mockResolvedValue({ success: true });

      const hadWindow = "window" in globalThis;
      const prevWindow = (globalThis as any).window;
      const hadFetch = "fetch" in globalThis;
      const prevFetch = (globalThis as any).fetch;

      (globalThis as any).window = {
        ...(prevWindow ?? {}),
        location: prevWindow?.location ?? { hostname: "localhost" },
        Capacitor: {
          isNativePlatform: () => true,
          isPluginAvailable: (name: string) => name === "PetBotMobileHarness",
          Plugins: {
            PetBotMobileHarness: {
              startUdpVoiceListener: startUdpSpy,
              stopUdpVoiceListener: vi.fn().mockResolvedValue({ success: true }),
              startContinuousPhoneWake: startPhoneSpy,
              stopContinuousPhoneWake: stopPhoneSpy,
              setPhoneCommandMode: setPhoneCmdSpy,
              setPhoneWakeSensitivity: setPhoneSensSpy,
              pausePhoneMicWake: vi.fn().mockResolvedValue({ success: true }),
              speakOutLoud: speakOutLoudSpy,
              setBackgroundKeepAlive: vi.fn().mockResolvedValue({ success: true }),
              getLocalWifiIp: async () => ({ ip: "192.168.55.120" }),
              addListener: async (name: string, cb: (payload: any) => void) => {
                listeners[name] = cb;
                return { remove: async () => {} };
              },
            },
          },
        },
      };

      const lanTranscripts: Array<{ transcript: string; wakeMatched: boolean; wakeOnly: boolean; commandText: string }> = [
        { transcript: "Hey Lobo", wakeMatched: true, wakeOnly: true, commandText: "" },
        { transcript: "open chrome", wakeMatched: true, wakeOnly: false, commandText: "open chrome" },
      ];
      (globalThis as any).fetch = vi.fn(async () => {
        const item = lanTranscripts.shift() ?? {
          transcript: "",
          wakeMatched: false,
          wakeOnly: false,
          commandText: "",
        };
        const payload = { ok: true, ...item, isStop: false, latencyMs: 42 };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload),
          json: async () => payload,
        };
      });

      // 1. RobotConnectionManager with hostMicOnly=true skips auto UDP startup on silent WS upgrade / handshake
      const mgr = new RobotConnectionManager();
      mgr.setHostMicOnly(true);
      vi.spyOn(mgr, "connectWebSocket").mockResolvedValue(true);
      await mgr.trySilentWsUpgradeFromBle("192.168.55.140", 8443);
      expect(startUdpSpy).not.toHaveBeenCalled();

      // 2. Store defaults to micSource HOST, synchronizes wakeMode <-> wakeWordEnabled, and executes silent wake
      const isConnSpy = vi.spyOn(robotConnection, "isConnected").mockReturnValue(true);
      const desktopEpSpy = vi
        .spyOn(robotConnection, "getDesktopHarnessEndpoint")
        .mockReturnValue({ connected: true, host: "192.168.55.205", port: 8788 });
      const rpcSpy = vi.spyOn(robotConnection, "sendHarnessRpcRequest").mockResolvedValue(true);
      const execSpy = vi
        .spyOn(usePetBotStore.getState(), "executeVoiceCommand")
        .mockResolvedValue({ spokenText: "Opened Chrome.", actions: ["open: chrome"] });

      // Attach listeners cleanly on Phone Wake Bridge
      const bridge = new MobilePartnerBridge();
      const micUtteranceCbs: Array<(e: any) => void> = [];
      const bridgeUttOrig = mobilePartnerBridge.onPhoneMicUtterance.bind(mobilePartnerBridge);
      void bridgeUttOrig;
      // Trigger phone mic listener registration in store via setWakeMode -> PUSH_TO_TALK -> VOICE_ACTIVITY
      usePetBotStore.setState({
        permissions: {
          ...usePetBotStore.getState().permissions,
          microphone: true,
        },
        lastVoiceStatus: "Initial Status",
      });
      await usePetBotStore.getState().updateHardwareSettings({ micSource: "HOST", phoneMicWakeEnabled: true });
      usePetBotStore.getState().setWakeMode("PUSH_TO_TALK");
      expect(usePetBotStore.getState().hardwareSettings.wakeWordEnabled).toBe(false);
      await vi.waitFor(() => expect(stopPhoneSpy).toHaveBeenCalled());

      startPhoneSpy.mockClear();
      usePetBotStore.getState().setWakeMode("VOICE_ACTIVITY");
      expect(usePetBotStore.getState().hardwareSettings.wakeWordEnabled).toBe(true);
      await vi.waitFor(() => expect(startPhoneSpy).toHaveBeenCalled());
      expect(startUdpSpy).not.toHaveBeenCalled();
      expect(listeners["phoneMicUtterance"]).toBeTypeOf("function");

      const pcm = new Uint8Array(6400); // 200ms @ 16kHz PCM16
      const base64Pcm = Buffer.from(pcm).toString("base64");

      // Emit "Hey Lobo" wake-only -> MUST wake Lobo screen silently without phone TTS "Yes?" or status popup!
      listeners["phoneMicUtterance"]!({
        base64Pcm,
        durationMs: 200,
        sampleRate: 16000,
        isCommand: false,
        isWakeSnapshot: false,
      });

      await vi.waitFor(() => expect(setPhoneCmdSpy).toHaveBeenCalledWith({ enabled: true, windowMs: 6000 }));
      await vi.waitFor(() =>
        expect(rpcSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "voice.listen_start",
            params: { silenceGapMs: 6000, navigate: true, useHostMic: true },
          })
        )
      );
      expect(speakOutLoudSpy).not.toHaveBeenCalled();

      // Emit follow-up command "open chrome" -> executes cleanly
      listeners["phoneMicUtterance"]!({
        base64Pcm,
        durationMs: 200,
        sampleRate: 16000,
        isCommand: true,
        isWakeSnapshot: false,
      });
      await vi.waitFor(() => expect(execSpy).toHaveBeenCalledWith("open chrome"));
      void bridge;
      void micUtteranceCbs;

      usePetBotStore.getState().setWakeMode("PUSH_TO_TALK");
      isConnSpy.mockRestore();
      desktopEpSpy.mockRestore();
      rpcSpy.mockRestore();
      execSpy.mockRestore();
      if (hadFetch) {
        (globalThis as any).fetch = prevFetch;
      } else {
        delete (globalThis as any).fetch;
      }
      if (hadWindow) {
        (globalThis as any).window = prevWindow;
      } else {
        delete (globalThis as any).window;
      }
    });
  });
});
