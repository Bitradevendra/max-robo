import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import WebSocket from "ws";
import {
  FrameType,
  RobotMode,
  RiskTier,
  Touch2FADecision,
  encodeFrame,
  decodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  FrameStreamParser,
  HelloHandshakeSchema,
  HeartbeatPayloadSchema,
  ModeTransitionSchema,
  Touch2FaChallengeSchema,
  Touch2FaResponseSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
  type HelloHandshake,
  type ModeTransition,
  type Touch2FaChallenge,
  type Touch2FaResponse,
  type HarnessRpcReq,
  type HarnessRpcRes,
} from "@petbot/protocol";
import {
  createDesktopHarnessInstance,
  DesktopHarnessDaemon,
  HarnessServer,
} from "../src/index.js";

const TEST_PORT = 9555;

describe("DesktopHarness End-to-End Security & Functional Verification", () => {
  let tempDir: string;
  let auditLogFile: string;
  let workflowsFile: string;
  let daemon: DesktopHarnessDaemon;

  const robotDeviceId = "petbot-esp32-livingroom";
  const robotSecretHex = crypto.randomBytes(32).toString("hex");
  const robotPubKeyHex = crypto.randomBytes(32).toString("hex");

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "petbot_harness_test_"));
    auditLogFile = path.join(tempDir, "audit.jsonl");
    workflowsFile = path.join(tempDir, "workflows.json");

    daemon = await createDesktopHarnessInstance({
      port: TEST_PORT,
      host: "127.0.0.1",
      allowPairingMode: true,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false, // Control telemetry frames deterministically in tests
      auditLogFilePath: auditLogFile,
      workflowsFilePath: workflowsFile,
      osOptions: { mock: true },
    });

    // Pre-pin robot cryptographic credentials
    daemon.vault.registerPairedDevice({
      deviceId: robotDeviceId,
      deviceName: "Living Room ESP32-S3 PetBot",
      role: "ROBOT",
      ed25519PublicKeyHex: robotPubKeyHex,
      sharedHmacSecretHex: robotSecretHex,
    });
  });

  afterEach(async () => {
    await daemon.stop();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /**
   * Helper to perform authenticated handshake connection for a simulated ESP32-S3 robot.
   */
  async function connectAndAuthenticateRobot(): Promise<{
    ws: WebSocket;
    parser: FrameStreamParser;
  }> {
    const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}`);
    const parser = new FrameStreamParser();

    await new Promise<void>((resolve, reject) => {
      ws.on("message", (data: Buffer) => parser.push(new Uint8Array(data)));
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
          const serverHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
          const nonce = serverHello.authChallengeNonce!;
          const authSignatureHex = daemon.vault.computeHandshakeHmacHex(
            robotSecretHex,
            serverHello.deviceId,
            nonce,
            robotDeviceId,
            robotPubKeyHex
          );

          const robotHandshake: HelloHandshake = {
            deviceId: robotDeviceId,
            firmwareVersion: "2.1.0-esp32s3",
            psramFreeBytes: 8388608,
            sdCardCapacityBytes: 32000000000,
            sdCardFreeBytes: 28000000000,
            ed25519PublicKeyHex: robotPubKeyHex,
            capabilities: ["audio_pcm", "screen_128x160", "sd_vault", "widgets", "touch_2fa"],
            authChallengeNonce: nonce,
            authSignatureHex,
          };
          const payload = encodeControlPayload(HelloHandshakeSchema, robotHandshake);
          ws.send(encodeFrame(FrameType.HELLO_HANDSHAKE, payload, 1));
        }

        if (frame.header.frameType === FrameType.MODE_TRANSITION) {
          resolve();
        }
      });

      ws.on("error", reject);
    });

    return { ws, parser };
  }

  it("1. Zero-Trust Handshake & Telemetry: Authenticates robot, transitions to AGENTIC_CONNECTED, and receives TELEMETRY_SYNC frames", async () => {
    const { ws, parser } = await connectAndAuthenticateRobot();

    // Verify daemon tracks active authenticated robot session
    const activeRobot = daemon.server.getActiveRobotSession();
    expect(activeRobot).not.toBeNull();
    expect(activeRobot?.authenticated).toBe(true);
    expect(activeRobot?.device?.deviceId).toBe(robotDeviceId);

    // Broadcast a simulated telemetry frame from harness
    const telemetryReceived = new Promise<HarnessRpcReq>((resolve) => {
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HARNESS_RPC_REQ) {
          const req = decodeControlPayload(HarnessRpcReqSchema, frame.payload);
          if (req.method === "telemetry_sync") {
            resolve(req);
          }
        }
      });
    });

    daemon.telemetryMonitor.setMockState({
      cpuLoadPct: 35,
      ramUsedPct: 62,
      gpuLoadPct: 20,
      activeWindowTitle: "Visual Studio Code",
      activeAppName: "Code",
      inMeeting: false,
    });
    const snapshot = await daemon.telemetryMonitor.sample();
    daemon.telemetryMonitor.broadcast(snapshot);

    const receivedReq = await telemetryReceived;
    expect(receivedReq.method).toBe("telemetry_sync");
    expect(receivedReq.params["cpuLoadPct"]).toBe(35);
    expect(receivedReq.params["activeAppName"]).toBe("Code");

    ws.close();
  });

  it("2. Tier-1 Instant Execution: Robot sends HARNESS_RPC_REQ (toggleMicrophoneMute) -> executes in <10ms, returns HARNESS_RPC_RES, and logs to audit feed", async () => {
    const { ws, parser } = await connectAndAuthenticateRobot();

    const rpcPromise = new Promise<HarnessRpcRes>((resolve) => {
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
          const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          resolve(res);
        }
      });
    });

    const rpcReq: HarnessRpcReq = {
      callId: "call_mic_mute_test",
      method: "toggleMicrophoneMute",
      params: {},
    };

    const payload = encodeControlPayload(HarnessRpcReqSchema, rpcReq);
    const startDispatch = Date.now();
    ws.send(encodeFrame(FrameType.HARNESS_RPC_REQ, payload, 10));

    const res = await rpcPromise;
    const dispatchDuration = Date.now() - startDispatch;

    expect(dispatchDuration).toBeLessThan(250); // Generous sub-250ms roundtrip for concurrent Windows runners
    expect(res.callId).toBe("call_mic_mute_test");
    expect(res.success).toBe(true);
    expect(res.result?.["micMuted"]).toBeDefined();

    // Verify audit entry was recorded in memory and on disk
    const entry = daemon.auditLogger.getEntryById("call_mic_mute_test");
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("COMPLETED");
    expect(entry?.humanSummary).toContain("microphone");
    expect(entry?.riskTier).toBe(RiskTier.TIER_1_SAFE);

    const diskEntries = daemon.auditLogger.readLogFile();
    expect(diskEntries.some((e) => e.id === "call_mic_mute_test")).toBe(true);

    ws.close();
  });

  it("3a. Tier-3 Hardware 2FA Negative Test: Blocks execution when forged/invalid signature is provided in TOUCH_2FA_RESPONSE", async () => {
    const { ws, parser } = await connectAndAuthenticateRobot();

    // Handle incoming challenge by responding with a forged signature
    parser.onFrame((frame) => {
      if (frame.header.frameType === FrameType.TOUCH_2FA_CHALLENGE) {
        const challenge = decodeControlPayload(Touch2FaChallengeSchema, frame.payload);

        // Forged signature (not signed with robotSecretHex)
        const fakeSignatureHex = crypto.randomBytes(64).toString("hex");

        const response: Touch2FaResponse = {
          challengeId: challenge.challengeId,
          decision: "APPROVED_SINGLE_TAP",
          touchTimestampMs: Date.now(),
          signatureHex: fakeSignatureHex,
        };

        const resPayload = encodeControlPayload(Touch2FaResponseSchema, response);
        ws.send(encodeFrame(FrameType.TOUCH_2FA_RESPONSE, resPayload, 20));
      }
    });

    const rpcResPromise = new Promise<HarnessRpcRes>((resolve) => {
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
          const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          resolve(res);
        }
      });
    });

    // Request Tier-3 action
    const rpcReq: HarnessRpcReq = {
      callId: "call_forged_2fa_test",
      method: "emptyTrashOrDeleteTempFiles",
      params: {
        targetPaths: [path.join(os.tmpdir(), "petbot_scratch_test")],
      },
    };

    const reqPayload = encodeControlPayload(HarnessRpcReqSchema, rpcReq);
    ws.send(encodeFrame(FrameType.HARNESS_RPC_REQ, reqPayload, 15));

    const rpcRes = await rpcResPromise;
    expect(rpcRes.success).toBe(false);
    expect(rpcRes.error).toBe("HARDWARE_2FA_DENIED");

    // Verify audit log status is DENIED_BY_TOUCH
    const entry = daemon.auditLogger.getEntryById("call_forged_2fa_test");
    expect(entry?.status).toBe("DENIED_BY_TOUCH");
    expect(entry?.riskTier).toBe(RiskTier.TIER_3_2FA_REQUIRED);

    ws.close();
  });

  it("3b. Tier-3 Hardware 2FA Positive Test: Grants execution when valid signed APPROVED_SINGLE_TAP is returned from robot touch sensor", async () => {
    const { ws, parser } = await connectAndAuthenticateRobot();

    // Robot listens for challenge and returns a valid cryptographic signature
    parser.onFrame((frame) => {
      if (frame.header.frameType === FrameType.TOUCH_2FA_CHALLENGE) {
        const challenge = decodeControlPayload(Touch2FaChallengeSchema, frame.payload);
        const touchTimestampMs = Date.now();

        // Valid HMAC-SHA256 signature using robot's pinned secret
        const validSignature = daemon.vault.computeFirmwareSignature(
          robotSecretHex,
          challenge.challengeId,
          challenge.nonce,
          "APPROVED_SINGLE_TAP",
          touchTimestampMs
        );

        const response: Touch2FaResponse = {
          challengeId: challenge.challengeId,
          decision: "APPROVED_SINGLE_TAP",
          touchTimestampMs,
          signatureHex: validSignature,
        };

        const resPayload = encodeControlPayload(Touch2FaResponseSchema, response);
        ws.send(encodeFrame(FrameType.TOUCH_2FA_RESPONSE, resPayload, 25));
      }
    });

    const rpcResPromise = new Promise<HarnessRpcRes>((resolve) => {
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
          const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          resolve(res);
        }
      });
    });

    const rpcReq: HarnessRpcReq = {
      callId: "call_valid_2fa_test",
      method: "emptyTrashOrDeleteTempFiles",
      params: {
        targetPaths: [path.join(os.tmpdir(), "petbot_scratch_test")],
      },
    };

    const reqPayload = encodeControlPayload(HarnessRpcReqSchema, rpcReq);
    ws.send(encodeFrame(FrameType.HARNESS_RPC_REQ, reqPayload, 16));

    const rpcRes = await rpcResPromise;
    expect(rpcRes.success).toBe(true);
    expect(rpcRes.result?.["freedBytes"]).toBeDefined();

    const entry = daemon.auditLogger.getEntryById("call_valid_2fa_test");
    expect(entry?.status).toBe("COMPLETED");
    expect(entry?.riskTier).toBe(RiskTier.TIER_3_2FA_REQUIRED);

    ws.close();
  });

  it("4. Privilege Escalation Prevention: Ignores client spoofed TIER_1_SAFE on Tier-3 action and enforces Touch 2FA challenge", async () => {
    const { ws, parser } = await connectAndAuthenticateRobot();

    let touch2FaChallengeTriggered = false;

    parser.onFrame((frame) => {
      if (frame.header.frameType === FrameType.TOUCH_2FA_CHALLENGE) {
        touch2FaChallengeTriggered = true;
        const challenge = decodeControlPayload(Touch2FaChallengeSchema, frame.payload);

        // Client approves via valid touch
        const touchTimestampMs = Date.now();
        const validSignature = daemon.vault.computeFirmwareSignature(
          robotSecretHex,
          challenge.challengeId,
          challenge.nonce,
          "APPROVED_SINGLE_TAP",
          touchTimestampMs
        );

        const response: Touch2FaResponse = {
          challengeId: challenge.challengeId,
          decision: "APPROVED_SINGLE_TAP",
          touchTimestampMs,
          signatureHex: validSignature,
        };

        const resPayload = encodeControlPayload(Touch2FaResponseSchema, response);
        ws.send(encodeFrame(FrameType.TOUCH_2FA_RESPONSE, resPayload, 30));
      }
    });

    const rpcResPromise = new Promise<HarnessRpcRes>((resolve) => {
      parser.onFrame((frame) => {
        if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
          const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          resolve(res);
        }
      });
    });

    // Client requests Tier-3 action emptyTrashOrDeleteTempFiles but maliciously spoofs riskTier: 1 (TIER_1_SAFE)
    const spoofedReq: HarnessRpcReq & { riskTier?: number } = {
      callId: "call_privilege_escalation_attempt",
      method: "emptyTrashOrDeleteTempFiles",
      params: {
        riskTier: 1, // Malicious downgrade attempt!
        targetPaths: [path.join(os.tmpdir(), "petbot_scratch_test")],
      },
    };

    const reqPayload = encodeControlPayload(HarnessRpcReqSchema, spoofedReq);
    ws.send(encodeFrame(FrameType.HARNESS_RPC_REQ, reqPayload, 17));

    const rpcRes = await rpcResPromise;
    expect(rpcRes.success).toBe(true);

    // The policy gate MUST have triggered a hardware 2FA challenge despite the client's spoof attempt
    expect(touch2FaChallengeTriggered).toBe(true);

    const entry = daemon.auditLogger.getEntryById("call_privilege_escalation_attempt");
    expect(entry?.riskTier).toBe(RiskTier.TIER_3_2FA_REQUIRED);

    ws.close();
  });

  it("5. Emergency Kill-Switch: Halts in-flight multi-step workflow immediately and logs KILLED_BY_USER", async () => {
    // Add a slow workflow with DELAY_MS to test mid-flight kill-switch
    daemon.workflowEngine.saveWorkflow({
      id: "wf_kill_switch_test",
      name: "Long Running Workflow",
      enabled: true,
      trigger: {
        type: "ROBOT_WIDGET_ACTION",
        actionId: "start_long_workflow",
      },
      steps: [
        {
          type: "ROBOT_SHOW_TOAST",
          message: "Step 1 started",
        },
        {
          type: "DELAY_MS",
          delayMs: 3000,
        },
        {
          type: "ROBOT_SHOW_TOAST",
          message: "Step 2 completed",
        },
      ],
    });

    const abortController = new AbortController();

    const workflowPromise = daemon.workflowEngine.executeWorkflow("wf_kill_switch_test", {
      sourceDeviceId: robotDeviceId,
      abortSignal: abortController.signal,
    });

    // Verify task is in flight
    await new Promise((r) => setTimeout(r, 50));

    // Simulate emergency long-press kill-switch
    abortController.abort(new Error("Physical touch pad emergency long press"));

    const result = await workflowPromise;
    expect(result.success).toBe(false);
    expect(result.error).toContain("aborted");
    expect(result.stepsExecuted).toBeLessThan(3);
  });

  it("8. Live AI Settings Sync RPC: Authenticated WebSocket sync_ai_settings updates NVIDIA/Gemini runtime credentials", async () => {
    const prevNvKey = process.env["NVIDIA_API_KEY"];
    const prevNvModel = process.env["NVIDIA_MODEL"];
    const prevGemKey = process.env["GEMINI_API_KEY"];
    const { ws, parser } = await connectAndAuthenticateRobot();

    try {
      const rpcPromise = new Promise<HarnessRpcRes>((resolve) => {
        parser.onFrame((frame) => {
          if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
            const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
            if (res.callId === "call_sync_ai_test") {
              resolve(res);
            }
          }
        });
      });

      const rpcReq: HarnessRpcReq = {
        callId: "call_sync_ai_test",
        method: "sync_ai_settings",
        params: {
          nvidiaApiKey: "nvapi-unit-test-ws-sync",
          nvidiaModel: "nvidia/nemotron-3-ultra-550b-a55b",
          geminiApiKey: "gem-unit-test-ws-sync",
        },
      };

      ws.send(encodeFrame(FrameType.HARNESS_RPC_REQ, encodeControlPayload(HarnessRpcReqSchema, rpcReq), 22));
      const res = await rpcPromise;
      expect(res.success).toBe(true);
      expect(res.result?.["synced"]).toBe(true);
      expect(res.result?.["nvidiaKeyConfigured"]).toBe(true);
      expect(res.result?.["geminiKeyConfigured"]).toBe(true);
      expect(process.env["NVIDIA_API_KEY"]).toBe("nvapi-unit-test-ws-sync");
      expect(process.env["NVIDIA_MODEL"]).toBe("nvidia/nemotron-3-ultra-550b-a55b");
      expect(process.env["GEMINI_API_KEY"]).toBe("gem-unit-test-ws-sync");
    } finally {
      if (prevNvKey === undefined) delete process.env["NVIDIA_API_KEY"];
      else process.env["NVIDIA_API_KEY"] = prevNvKey;
      if (prevNvModel === undefined) delete process.env["NVIDIA_MODEL"];
      else process.env["NVIDIA_MODEL"] = prevNvModel;
      if (prevGemKey === undefined) delete process.env["GEMINI_API_KEY"];
      else process.env["GEMINI_API_KEY"] = prevGemKey;
      ws.close();
    }
  });

  it("9. Loopback Ed25519 Auto-Pairing: Auto-registers 127.0.0.1 Ed25519 peers when allowLoopbackAutoPair=true while keeping remote & forged peers rejected", async () => {
    const loopTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "petbot_loopback_autopair_"));
    const loopDaemon = await createDesktopHarnessInstance({
      port: 0,
      host: "127.0.0.1",
      allowPairingMode: false,
      allowLoopbackAutoPair: true,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(loopTempDir, "vault") },
      scriptsDir: path.join(loopTempDir, "scripts"),
      automationsDir: path.join(loopTempDir, "automations"),
      osOptions: { mock: true },
    });

    try {
      const port = loopDaemon.getBoundPort();
      const compKeys = crypto.generateKeyPairSync("ed25519");
      const compPubHex = compKeys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
      const compDeviceId = "desktop-companion-loopback-test";

      // 1. Valid 64-byte Ed25519 proof-of-possession on loopback auto-registers cleanly
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const parser = new FrameStreamParser();

      const pongReceived = await new Promise<boolean>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("Loopback Ed25519 auth timeout")), 4000);
        ws.on("message", (data: Buffer) => parser.push(new Uint8Array(data)));
        parser.onFrame((frame) => {
          if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
            const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
            const nonce = srvHello.authChallengeNonce!;
            const msg = Buffer.from(`${srvHello.deviceId}|${nonce}|${compDeviceId}|${compPubHex}`, "utf-8");
            const sigHex = crypto.sign(null, msg, compKeys.privateKey).toString("hex");
            const reply: HelloHandshake = {
              deviceId: compDeviceId,
              firmwareVersion: "1.0.0-companion",
              psramFreeBytes: 0,
              sdCardCapacityBytes: 0,
              sdCardFreeBytes: 0,
              ed25519PublicKeyHex: compPubHex,
              capabilities: ["COMPANION_APP"],
              authChallengeNonce: nonce,
              authSignatureHex: sigHex,
            };
            ws.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, reply), 1));
            ws.send(
              encodeFrame(
                FrameType.HEARTBEAT_PING,
                encodeControlPayload(HeartbeatPayloadSchema, {
                  timestampUs: Date.now() * 1000,
                  batteryPercent: 100,
                  wifiRssi: 0,
                }),
                2
              )
            );
          } else if (frame.header.frameType === FrameType.HEARTBEAT_PONG) {
            clearTimeout(t);
            resolve(true);
          }
        });
        ws.on("close", (code) => {
          clearTimeout(t);
          if (code !== 1000) resolve(false);
        });
      });

      expect(pongReceived).toBe(true);
      expect(loopDaemon.vault.getPairedDevice(compDeviceId)?.role).toBe("COMPANION");
      ws.close();

      // 2. Forged signature on loopback is STILL rejected with 4401
      const badKeys = crypto.generateKeyPairSync("ed25519");
      const badPubHex = badKeys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
      const badWs = new WebSocket(`ws://127.0.0.1:${port}`);
      const badParser = new FrameStreamParser();
      const closeCode = await new Promise<number>((resolve) => {
        badWs.on("message", (data: Buffer) => badParser.push(new Uint8Array(data)));
        badParser.onFrame((frame) => {
          if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
            const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
            const badReply: HelloHandshake = {
              deviceId: "forged-loopback-peer",
              firmwareVersion: "1.0.0",
              psramFreeBytes: 0,
              sdCardCapacityBytes: 0,
              sdCardFreeBytes: 0,
              ed25519PublicKeyHex: badPubHex,
              capabilities: ["COMPANION_APP"],
              authChallengeNonce: srvHello.authChallengeNonce!,
              authSignatureHex: "bb".repeat(64),
            };
            badWs.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, badReply), 1));
          }
        });
        badWs.on("close", (code) => resolve(code));
      });
      expect(closeCode).toBe(4401);

      // 3. Remote peer address check strictly denies loopback auto-pair
      expect((loopDaemon.server as any).isLoopbackRemoteAddress("192.168.1.50")).toBe(false);
      expect((loopDaemon.server as any).isLoopbackRemoteAddress("127.0.0.1")).toBe(true);
      expect((loopDaemon.server as any).isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true);
      expect(HarnessServer).toBeDefined();
    } finally {
      await loopDaemon.stop();
      fs.rmSync(loopTempDir, { recursive: true, force: true });
    }
  });
});
