import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  FrameStreamParser,
  FrameType,
  HelloHandshakeSchema,
  HeartbeatPayloadSchema,
  RobotMode,
  decodeControlPayload,
  encodeControlPayload,
  encodeFrame,
  type DecodedFrame,
  type HelloHandshake,
} from "@petbot/protocol";
import { DesktopHarnessDaemon } from "@petbot/desktop-harness";
import { VirtualRobotServer } from "@petbot/virtual-robot-emulator";

describe("Practical Unmocked LOBO E2E Integration", () => {
  const daemons: DesktopHarnessDaemon[] = [];
  const robotServers: VirtualRobotServer[] = [];
  const sockets: WebSocket[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      const ws = sockets.pop()!;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    while (robotServers.length > 0) {
      const srv = robotServers.pop()!;
      await srv.stop();
    }
    while (daemons.length > 0) {
      const d = daemons.pop()!;
      await d.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("verifies unmocked Ed25519 WS pairing, loopback Bearer auth on /api/automations/run, and ToolBus sandbox safety", async () => {
    const tmp = makeTempDir("lobo-unmocked-e2e-");
    const sdDir = path.join(tmp, "sd");
    fs.mkdirSync(sdDir, { recursive: true });

    // 1. Start real VirtualRobotServer & unmocked DesktopHarnessDaemon (allowPairingMode: false)
    const robotServer = new VirtualRobotServer({
      wsPort: 0,
      httpPort: 0,
      advertiseBonjour: false,
      sdDirectory: sdDir,
      initialMode: RobotMode.NORMAL_OFFLINE,
      firmwareVersion: "1.0.0-e2e",
    });
    robotServers.push(robotServer);
    await robotServer.start();

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      allowPairingMode: false,
      enableTelemetryBroadcasting: false,
      osOptions: { mock: false },
      auditLogFilePath: path.join(tmp, "audit.jsonl"),
      workflowsFilePath: path.join(tmp, "workflows.json"),
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      vaultOptions: { baseDir: path.join(tmp, "vault") },
    });
    daemons.push(daemon);
    await daemon.start();

    const boundPort = daemon.getBoundPort();
    const baseHttp = `http://127.0.0.1:${boundPort}`;
    const wsUrl = `ws://127.0.0.1:${boundPort}`;

    // Register VirtualRobot's Ed25519 public key in CryptoVault
    const robotId = robotServer.robot.getTelemetrySnapshot().deviceId;
    const robotPubHex = robotServer.robot.getPublicKeyHex();
    daemon.vault.registerPairedDevice({
      deviceId: robotId,
      deviceName: "LOBO Virtual Robot E2E",
      role: "ROBOT",
      ed25519PublicKeyHex: robotPubHex,
      sharedHmacSecretHex: "11".repeat(32),
    });
    expect(daemon.server.isPairingAllowedNow()).toBe(false);

    // 1a. Forged / untrusted Ed25519 peer MUST NOT authenticate when allowPairingMode is false
    const untrustedKeys = crypto.generateKeyPairSync("ed25519");
    const untrustedPubHex = untrustedKeys.publicKey
      .export({ type: "spki", format: "der" })
      .subarray(-32)
      .toString("hex");
    const badWs = new WebSocket(wsUrl);
    sockets.push(badWs);
    const badParser = new FrameStreamParser({ zeroCopy: true });
    badWs.on("message", (buf: Buffer) => badParser.push(new Uint8Array(buf)));

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for untrusted WS rejection")), 5000);
      badParser.onFrame((frame: DecodedFrame) => {
        if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
          const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
          const nonce = srvHello.authChallengeNonce!;
          const msg = Buffer.from(`${srvHello.deviceId}|${nonce}|rogue-device|${untrustedPubHex}`, "utf-8");
          const sigHex = crypto.sign(null, msg, untrustedKeys.privateKey).toString("hex");
          const reply: HelloHandshake = {
            deviceId: "rogue-device",
            firmwareVersion: "1.0.0",
            psramFreeBytes: 0,
            sdCardCapacityBytes: 0,
            sdCardFreeBytes: 0,
            ed25519PublicKeyHex: untrustedPubHex,
            authChallengeNonce: nonce,
            authSignatureHex: sigHex,
            capabilities: ["TFT_160X128"],
          };
          badWs.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, reply), 1));
        }
      });
      badWs.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      badWs.once("error", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(daemon.server.getActiveRobotSession()?.authenticated ?? false).toBe(false);

    // 1b. Registered VirtualRobot completes real Ed25519 challenge-response handshake over loopback WS
    const goodWs = new WebSocket(wsUrl);
    sockets.push(goodWs);
    const goodParser = new FrameStreamParser({ zeroCopy: true });
    goodWs.on("message", (buf: Buffer) => goodParser.push(new Uint8Array(buf)));

    let pongReceived = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for signed Ed25519 handshake")), 5000);
      goodParser.onFrame((frame: DecodedFrame) => {
        if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
          const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
          const nonce = srvHello.authChallengeNonce!;
          const sigHex = robotServer.robot.signHandshakeChallenge(srvHello.deviceId, nonce);
          const handshake: HelloHandshake = {
            deviceId: robotId,
            firmwareVersion: robotServer.robot.getTelemetrySnapshot().firmwareVersion,
            psramFreeBytes: 6 * 1024 * 1024,
            sdCardCapacityBytes: 32 * 1024 * 1024 * 1024,
            sdCardFreeBytes: 30 * 1024 * 1024 * 1024,
            ed25519PublicKeyHex: robotPubHex,
            capabilities: ["TFT_160X128", "TOUCH_CAP", "I2S_AUDIO"],
            authChallengeNonce: nonce,
            authSignatureHex: sigHex,
          };
          goodWs.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, handshake), 1));
          const ping = encodeControlPayload(HeartbeatPayloadSchema, {
            timestampUs: Date.now() * 1000,
            batteryPercent: 100,
            wifiRssi: -42,
          });
          goodWs.send(encodeFrame(FrameType.HEARTBEAT_PING, ping, 2));
        } else if (frame.header.frameType === FrameType.HEARTBEAT_PONG) {
          pongReceived = true;
          clearTimeout(timer);
          resolve();
        }
      });
      goodWs.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(pongReceived).toBe(true);
    expect(daemon.server.getActiveRobotSession()?.authenticated).toBe(true);
    expect(daemon.server.getActiveRobotSession()?.device?.deviceId).toBe(robotId);

    // 2. Host a 2FA-gated automation and enforce loopback Bearer token for preApproved2Fa: true
    const hostRes = await fetch(`${baseHttp}/api/automations/host`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "e2e_unmocked_sys_check",
        name: "Unmocked Sys Check",
        plainEnglishSummary: "Run real desktop_system_info with 2FA gate",
        triggers: [{ type: "VOICE_PHRASE", voiceShortcut: "e2e check", activationPhrases: ["e2e check"] }],
        steps: [
          {
            stepId: "s1",
            title: "Inspect host system",
            plainEnglishDescription: "Read live CPU/RAM metrics",
            requiresTouch2Fa: true,
            payload: {
              type: "DESKTOP_TOOL",
              toolName: "desktop_system_info",
              parameters: {},
              outputVariableKey: "sysStats",
            },
          },
        ],
      }),
    });
    expect(hostRes.status).toBe(200);

    // Without Bearer token -> rejected 403
    const unauthRunRes = await fetch(`${baseHttp}/api/automations/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ automationId: "e2e_unmocked_sys_check", preApproved2Fa: true }),
    });
    expect(unauthRunRes.status).toBe(403);
    expect(((await unauthRunRes.json()) as { ok: boolean }).ok).toBe(false);

    // With wrong Bearer token -> rejected 403
    const wrongAuthRunRes = await fetch(`${baseHttp}/api/automations/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer invalid-loopback-token",
      },
      body: JSON.stringify({ automationId: "e2e_unmocked_sys_check", preApproved2Fa: true }),
    });
    expect(wrongAuthRunRes.status).toBe(403);
    expect(((await wrongAuthRunRes.json()) as { ok: boolean }).ok).toBe(false);

    // With valid harness loopbackAuthToken -> succeeds cleanly
    const authRunRes = await fetch(`${baseHttp}/api/automations/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.getLoopbackAuthToken()}`,
      },
      body: JSON.stringify({ automationId: "e2e_unmocked_sys_check", preApproved2Fa: true }),
    });
    expect(authRunRes.status).toBe(200);
    const authRunJson = (await authRunRes.json()) as { ok: boolean; stepsExecuted: number };
    expect(authRunJson.ok).toBe(true);
    expect(authRunJson.stepsExecuted).toBe(1);

    // 3. ToolBus refuses path traversal (C:secret.txt / ../../etc) and allows safe unmocked OS inspection
    await expect(daemon.toolBus.executeTool("file_read", { path: "C:secret.txt" })).rejects.toThrow(/path|prohibited/i);
    await expect(daemon.toolBus.executeTool("file_read", { path: "../../etc" })).rejects.toThrow(/path|traversal/i);

    const httpTraversalRes = await fetch(`${baseHttp}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "file_read", params: { path: "../../etc" } }),
    });
    expect(httpTraversalRes.status).toBe(400);
    expect(((await httpTraversalRes.json()) as { ok: boolean }).ok).toBe(false);

    const safeOsOut = (await daemon.toolBus.executeTool("sys_inspect_processes", { limit: 5 })) as {
      count: number;
      processes: Array<{ name: string; pid: number }>;
    };
    expect(safeOsOut.count).toBeGreaterThan(0);
    expect(safeOsOut.processes.length).toBeGreaterThan(0);
  });
});
