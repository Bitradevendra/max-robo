import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import {
  FrameType,
  RiskTier,
  SdVaultStatus,
  FLAG_PRIORITY_REALTIME,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  decodeSdVaultChunk,
  encodeSdVaultAck,
  FrameStreamParser,
  HelloHandshakeSchema,
  HeartbeatPayloadSchema,
  SdVaultStartSchema,
  Touch2FaChallengeSchema,
  Touch2FaResponseSchema,
  type HelloHandshake,
} from "@petbot/protocol";
import { DesktopHarnessDaemon } from "../src/daemon.js";
import {
  getOrCreateCompanionIdentity,
  signHandshakeChallenge,
} from "../../../apps/companion/src/services/ed25519-signer.js";
import { RobotConnectionManager } from "../../../apps/companion/src/services/robot-connection.js";
import { MobileHarnessOrchestrator } from "../../../apps/companion/src/mobile-harness/mobile-harness-orchestrator.js";
import { MobilePartnerBridge } from "../../../apps/companion/src/mobile-harness/mobile-partner-bridge.js";
import { SdVaultClient } from "../../../apps/companion/src/services/sd-vault-client.js";

function generateEd25519Identity(deviceId: string) {
  const keys = crypto.generateKeyPairSync("ed25519");
  const pubHex = keys.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("hex");
  return { deviceId, keys, pubHex };
}

async function connectAuthenticatedRobotPeer(
  wsUrl: string,
  deviceId: string,
  capabilities: string[],
  onFrame: (
    frameType: FrameType,
    payload: Uint8Array,
    ws: WebSocket,
    keys: crypto.KeyPairKeyObjectResult
  ) => void
): Promise<WebSocket> {
  const id = generateEd25519Identity(deviceId);
  const ws = new WebSocket(wsUrl);
  const parser = new FrameStreamParser();

  ws.on("message", (buf: Buffer) => {
    parser.push(new Uint8Array(buf));
  });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`WS handshake timeout for ${deviceId}`)), 5000);
    parser.onFrame((frame) => {
      if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
        const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
        const nonce = srvHello.authChallengeNonce!;
        const msg = Buffer.from(`${srvHello.deviceId}|${nonce}|${id.deviceId}|${id.pubHex}`, "utf-8");
        const sigHex = crypto.sign(null, msg, id.keys.privateKey).toString("hex");
        const reply: HelloHandshake = {
          deviceId: id.deviceId,
          firmwareVersion: "1.0.0-live-e2e",
          psramFreeBytes: 0,
          sdCardCapacityBytes: 0,
          sdCardFreeBytes: 0,
          ed25519PublicKeyHex: id.pubHex,
          authChallengeNonce: nonce,
          authSignatureHex: sigHex,
          capabilities,
        };
        ws.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, reply), 1));
        const ping = encodeControlPayload(HeartbeatPayloadSchema, {
          timestampUs: Date.now() * 1000,
          batteryPercent: 100,
          wifiRssi: -45,
        });
        ws.send(encodeFrame(FrameType.HEARTBEAT_PING, ping, 2));
      } else if (
        frame.header.frameType === FrameType.MODE_TRANSITION ||
        frame.header.frameType === FrameType.HEARTBEAT_PONG
      ) {
        clearTimeout(t);
        resolve();
      } else {
        onFrame(frame.header.frameType, frame.payload, ws, id.keys);
      }
    });
    ws.once("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
  });

  await new Promise((r) => setTimeout(r, 60));
  return ws;
}

describe("Live Unmocked Cross-Device Mesh & Real Proof Verification", () => {
  let daemon: DesktopHarnessDaemon | null = null;
  let companionConn: RobotConnectionManager | null = null;
  let mobileOrchestrator: MobileHarnessOrchestrator | null = null;
  const openSockets: WebSocket[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (mobileOrchestrator) {
      mobileOrchestrator.destroy();
      mobileOrchestrator = null;
    }
    if (companionConn) {
      companionConn.disconnectDesktopHarness();
      companionConn.disconnect();
      companionConn = null;
    }
    for (const s of openSockets.splice(0)) {
      try {
        s.close();
      } catch {}
    }
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("verifies real @petbot/companion Ed25519 WS mesh, all 7 PC->Mobile RPCs, Companion->PC script_run pass/fail honesty, 2FA disk moves, and live SD Vault ACK", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-live-e2e-"));
    const vaultDir = path.join(tmpRoot, "vault");
    const downloadsSim = path.join(tmpRoot, "downloads");
    const scriptsDir = path.join(tmpRoot, "scripts");
    const automationsDir = path.join(tmpRoot, "automations");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(downloadsSim, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(automationsDir, { recursive: true });
    tempDirs.push(tmpRoot);

    const pdfPath = path.join(downloadsSim, "invoice_apr.pdf");
    const pngPath = path.join(downloadsSim, "diagram.png");
    const beamSrcPath = path.join(tmpRoot, "beam_payload.txt");
    fs.writeFileSync(pdfPath, "PDF_DATA_123", "utf-8");
    fs.writeFileSync(pngPath, "PNG_DATA_456", "utf-8");
    fs.writeFileSync(beamSrcPath, "HELLO_ESP32_REAL_SD_PROOF_DATA", "utf-8");

    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      allowPairingMode: true,
      osOptions: { mock: false },
      vaultOptions: { baseDir: vaultDir },
      scriptsDir,
      automationsDir,
    });
    await daemon.start();
    const port = daemon.getBoundPort();
    const wsUrl = `ws://127.0.0.1:${port}`;
    const httpBase = `http://127.0.0.1:${port}`;

    // 1. Connect REAL @petbot/companion stack (ed25519-signer + RobotConnectionManager + MobileHarnessOrchestrator)
    //    over real `ws` WebSocket with NO custom test crypto bypass.
    const companionIdentity = getOrCreateCompanionIdentity();
    const bridge = new MobilePartnerBridge();
    bridge.simulateIncomingNotification({
      appName: "WhatsApp",
      packageName: "com.whatsapp",
      sender: "Alex",
      message: "Real WS proof msg",
      canReply: true,
    });

    companionConn = new RobotConnectionManager();
    mobileOrchestrator = new MobileHarnessOrchestrator(
      bridge,
      SdVaultClient.getInstance(),
      companionConn
    );

    const companionConnected = await companionConn.connectDesktopHarness(
      "127.0.0.1",
      port,
      (url) => new WebSocket(url) as unknown as globalThis.WebSocket
    );
    expect(companionConnected).toBe(true);
    expect(companionConn.isDesktopHarnessConnected()).toBe(true);

    // Verify CryptoVault registered Companion's real Ed25519 identity
    const pairedCompanion = daemon.vault.getPairedDevice(companionIdentity.deviceId);
    expect(pairedCompanion).toBeDefined();
    expect(pairedCompanion?.role).toBe("COMPANION");
    expect(pairedCompanion?.ed25519PublicKeyHex).toBe(companionIdentity.publicKeyHex);

    // Also verify signHandshakeChallenge parity directly with CryptoVault
    const directChallengeSig = await signHandshakeChallenge(
      daemon.vault.getIdentity().deviceId,
      "direct_parity_nonce_123",
      companionIdentity.deviceId,
      companionIdentity.publicKeyHex,
      companionIdentity.privateSeedHex
    );
    expect(
      daemon.vault.verifyHandshakeChallengeResponse({
        harnessDeviceId: daemon.vault.getIdentity().deviceId,
        authChallengeNonce: "direct_parity_nonce_123",
        peerDeviceId: companionIdentity.deviceId,
        peerPublicKeyHex: companionIdentity.publicKeyHex,
        signatureHex: directChallengeSig,
      })
    ).toBe(true);

    // 2. Connect real Ed25519 Robot ESP32 WebSocket peer handling TOUCH_2FA + SD_VAULT_ACK
    let receivedTransferId = 0;
    let receivedChunks = 0;
    const robotWs = await connectAuthenticatedRobotPeer(
      wsUrl,
      "esp32-s3-live-robot",
      ["ROBOT_DISPLAY", "screen_128x160", "touch_2fa", "sd_vault"],
      (ft, payload, ws, keys) => {
        if (ft === FrameType.TOUCH_2FA_CHALLENGE) {
          const ch = decodeControlPayload(Touch2FaChallengeSchema, payload);
          const ts = Date.now();
          const decision = "APPROVED_SINGLE_TAP" as const;
          const sigMsg = Buffer.from(`${ch.challengeId}:${ch.nonce}:${decision}:${ts}`, "utf-8");
          const signatureHex = crypto.sign(null, sigMsg, keys.privateKey).toString("hex");
          const respBytes = encodeControlPayload(Touch2FaResponseSchema, {
            challengeId: ch.challengeId,
            decision,
            touchTimestampMs: ts,
            signatureHex,
          });
          ws.send(encodeFrame(FrameType.TOUCH_2FA_RESPONSE, respBytes, 3));
        } else if (ft === FrameType.SD_VAULT_START) {
          const st = decodeControlPayload(SdVaultStartSchema, payload);
          receivedTransferId = st.totalChunks > 0 ? 1 : 0;
          receivedChunks = 0;
        } else if (ft === FrameType.SD_VAULT_CHUNK) {
          const ch = decodeSdVaultChunk(payload);
          receivedTransferId = ch.transferId;
          receivedChunks++;
          const ack = encodeSdVaultAck({
            transferId: ch.transferId,
            nextExpectedChunk: receivedChunks,
            status: SdVaultStatus.COMPLETED,
          });
          ws.send(encodeFrame(FrameType.SD_VAULT_ACK, ack, 4));
        }
      }
    );
    openSockets.push(robotWs);

    // Verify /api/capabilities reflects both live Companion & Robot peers
    const capsRes = await fetch(`${httpBase}/api/capabilities`);
    expect(capsRes.status).toBe(200);
    const capsJson = (await capsRes.json()) as {
      ok: boolean;
      companionConnected: boolean;
      robotConnected: boolean;
      mockMode: boolean;
    };
    expect(capsJson.ok).toBe(true);
    expect(capsJson.companionConnected).toBe(true);
    expect(capsJson.robotConnected).toBe(true);
    expect(capsJson.mockMode).toBe(false);

    // Proof 1: Real HTTP /api/mobile/rpc -> HarnessServer -> Real WS -> RobotConnectionManager -> MobileHarnessOrchestrator
    const callMobileRpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${httpBase}/api/mobile/rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, params }),
      });
      const json = (await res.json()) as Record<string, any>;
      return { status: res.status, json };
    };

    // 1a. mobile_get_notifications
    const notifRes = await callMobileRpc("mobile_get_notifications");
    expect(notifRes.status).toBe(200);
    expect(notifRes.json["ok"]).toBe(true);
    expect(notifRes.json["verified"]).toBe(true);
    expect(notifRes.json["completionState"]).toBe("VERIFIED");
    const notifList = notifRes.json["notifications"] as Array<{ sender: string; message: string }>;
    expect(notifList.some((n) => n.sender === "Alex" && n.message === "Real WS proof msg")).toBe(true);

    // 1b. mobile_dump_ui_tree
    const uiTreeRes = await callMobileRpc("mobile_dump_ui_tree");
    expect(uiTreeRes.status).toBe(200);
    expect(uiTreeRes.json["ok"]).toBe(true);
    expect(uiTreeRes.json["packageName"]).toBe("com.whatsapp");
    expect(uiTreeRes.json["root"]).toBeDefined();

    // 1c. mobile_input_text (pass + honest fail)
    const inputOk = await callMobileRpc("mobile_input_text", {
      resourceId: "com.whatsapp:id/entry",
      text: "Real E2E text",
    });
    expect(inputOk.status).toBe(200);
    expect(inputOk.json["ok"]).toBe(true);
    expect(inputOk.json["verified"]).toBe(false);

    const inputFail = await callMobileRpc("mobile_input_text", {
      resourceId: "com.whatsapp:id/nonexistent",
      text: "Should fail",
    });
    expect(inputFail.status).toBe(400);
    expect(inputFail.json["ok"]).toBe(false);

    // 1d. mobile_click_element (pass + honest fail)
    const clickOk = await callMobileRpc("mobile_click_element", {
      resourceId: "com.whatsapp:id/send",
    });
    expect(clickOk.status).toBe(200);
    expect(clickOk.json["ok"]).toBe(true);

    const clickFail = await callMobileRpc("mobile_click_element", {
      textMatch: "MissingButtonXYZ",
    });
    expect(clickFail.status).toBe(400);
    expect(clickFail.json["ok"]).toBe(false);

    // 1e. mobile_send_reply (recipient lookup + reply recorded)
    const replyOk = await callMobileRpc("mobile_send_reply", {
      recipient: "Alex",
      replyText: "Confirmed from PC Harness",
    });
    expect(replyOk.status).toBe(200);
    expect(replyOk.json["ok"]).toBe(true);
    expect(replyOk.json["delivered"]).toBe(true);
    expect(bridge.getRepliesSent().some((r) => r.text === "Confirmed from PC Harness")).toBe(true);

    // 1f. mobile_intent (torch + ringer + unknown intent honest failure)
    const torchRes = await callMobileRpc("mobile_intent", { intent: "torch", enabled: true });
    expect(torchRes.status).toBe(200);
    expect(torchRes.json["ok"]).toBe(true);

    const ringerRes = await callMobileRpc("mobile_intent", { intent: "ringer", mode: "VIBRATE" });
    expect(ringerRes.status).toBe(200);
    expect(ringerRes.json["ok"]).toBe(true);

    const badIntentRes = await callMobileRpc("mobile_intent", { intent: "unknown_intent_xyz" });
    expect(badIntentRes.status).toBe(400);
    expect(badIntentRes.json["ok"]).toBe(false);

    // 1g. mobile_get_telemetry
    const telemRes = await callMobileRpc("mobile_get_telemetry");
    expect(telemRes.status).toBe(200);
    expect(telemRes.json["ok"]).toBe(true);
    expect(telemRes.json["torchEnabled"]).toBe(true);
    expect(telemRes.json["ringerMode"]).toBe("VIBRATE");

    // Proof 2: Real Companion -> Desktop Harness `execute_partner_tool` (`script_run`)
    //          proving BOTH exitCode === 0 (success === true) AND exitCode === 1 (success === false)!
    const passScript = await daemon.scriptManager.createScript({
      name: "live_e2e_pass",
      language: "node",
      code: 'console.log("COMPANION_RPC_SCRIPT_OK"); process.exit(0);\n',
    });
    expect(passScript.ok).toBe(true);

    const failScript = await daemon.scriptManager.createScript({
      name: "live_e2e_fail",
      language: "node",
      code: 'console.error("COMPANION_RPC_SCRIPT_BOOM"); process.exit(1);\n',
    });
    expect(failScript.ok).toBe(true);

    const passRpc = await companionConn.sendDesktopHarnessRpcAndWait("execute_partner_tool", {
      toolName: "script_run",
      params: { name: "live_e2e_pass", args: [] },
    });
    expect(passRpc.success).toBe(true);
    const passOut = (passRpc.result as Record<string, any>)["output"] as Record<string, any>;
    expect(passOut["ok"]).toBe(true);
    expect(passOut["exitCode"]).toBe(0);
    expect(String(passOut["stdout"])).toContain("COMPANION_RPC_SCRIPT_OK");

    const failRpc = await companionConn.sendDesktopHarnessRpcAndWait("execute_partner_tool", {
      toolName: "script_run",
      params: { name: "live_e2e_fail", args: [] },
    });
    expect(failRpc.success).toBe(false);
    expect(failRpc.error).toBeTruthy();
    const failOut = (failRpc.result as Record<string, any>)["output"] as Record<string, any>;
    expect(failOut["ok"]).toBe(false);
    expect(failOut["exitCode"]).toBe(1);
    expect(String(failOut["stderr"])).toContain("COMPANION_RPC_SCRIPT_BOOM");

    // Direct WS ToolBus RPC path must also report success: false on exitCode=1
    const directFailRpc = await companionConn.sendDesktopHarnessRpcAndWait("script_run", {
      name: "live_e2e_fail",
      args: [],
    });
    expect(directFailRpc.success).toBe(false);
    expect(((directFailRpc.result as Record<string, any>)["output"] as Record<string, any>)["exitCode"]).toBe(1);

    // Proof 3: Real cross-device AutomationHostEngine.executeLive
    //          (Awaited MOBILE_TOOL via real Companion + Ed25519 Touch 2FA + Real disk move)
    await fetch(`${httpBase}/api/automations/host`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "live_cross_device_check",
        name: "Live Cross Device Check",
        plainEnglishSummary: "Fetch live notifications over WS then organize real temp folder with 2FA",
        triggers: [{ type: "VOICE_PHRASE", voiceShortcut: "live check", activationPhrases: ["live check"] }],
        steps: [
          {
            stepId: "step_mobile",
            title: "Fetch real phone notifications",
            plainEnglishDescription: "Await real Companion notifications",
            requiresTouch2Fa: false,
            payload: {
              type: "MOBILE_TOOL",
              toolName: "mobile_get_notifications",
              parameters: {},
              outputVariableKey: "phoneInbox",
            },
          },
          {
            stepId: "step_organize",
            title: "Organize real downloads folder",
            plainEnglishDescription: "Move files on real filesystem",
            requiresTouch2Fa: true,
            payload: {
              type: "DESKTOP_TOOL",
              toolName: "os_organize_downloads",
              parameters: { targetDir: downloadsSim },
              outputVariableKey: "diskMove",
            },
          },
        ],
      }),
    });

    const autoRes = await fetch(`${httpBase}/api/automations/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ automationId: "live_cross_device_check" }), // NO preApproved2Fa bypass
    });
    expect(autoRes.status).toBe(200);
    const autoJson = (await autoRes.json()) as {
      ok: boolean;
      stepsExecuted: number;
      outputVariables: {
        phoneInbox: { notifications: Array<{ sender: string }> };
        diskMove: { movedCount: number };
      };
    };
    expect(autoJson.ok).toBe(true);
    expect(autoJson.stepsExecuted).toBe(2);
    expect(autoJson.outputVariables.phoneInbox.notifications.some((n) => n.sender === "Maya Lin")).toBe(true);
    expect(autoJson.outputVariables.diskMove.movedCount).toBe(2);
    expect(fs.existsSync(pdfPath)).toBe(false);
    expect(fs.existsSync(pngPath)).toBe(false);
    expect(fs.existsSync(path.join(downloadsSim, "Documents", "invoice_apr.pdf"))).toBe(true);
    expect(fs.existsSync(path.join(downloadsSim, "Images", "diagram.png"))).toBe(true);

    // Proof 4: Real live WS SD_VAULT beam awaiting actual SD_VAULT_ACK from Robot
    const beamRes = (await daemon.toolBus.executeTool("file_beam_to_robot_sd", {
      localFilePath: beamSrcPath,
      remoteSdPath: "/sd/vault/live_proof.txt",
    })) as { status: string; verified: boolean };
    expect(receivedTransferId).toBeGreaterThan(0);
    expect(receivedChunks).toBe(1);
    expect(beamRes.verified).toBe(true);
    expect(beamRes.status).toBe("BEAMED_AND_VERIFIED");

    // Proof 5: Honest OS failure when launching a nonexistent desktop app (mock: false)
    if (process.platform === "win32" && daemon.osAdapter.appControl) {
      const ghostAppRes = await daemon.osAdapter.appControl(
        "launch",
        "lobo_definitely_nonexistent_app_xyz_999"
      );
      expect(ghostAppRes.ok).toBe(false);
      expect(ghostAppRes.verified).toBe(false);
    }
  });

  it("rejects unpaired @petbot/companion Ed25519 handshake cleanly when allowPairingMode is false", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-live-reject-"));
    tempDirs.push(tmpRoot);

    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      allowPairingMode: false,
      osOptions: { mock: false },
      vaultOptions: { baseDir: path.join(tmpRoot, "vault") },
      scriptsDir: path.join(tmpRoot, "scripts"),
      automationsDir: path.join(tmpRoot, "automations"),
    });
    await daemon.start();
    const port = daemon.getBoundPort();

    companionConn = new RobotConnectionManager();
    const connected = await companionConn.connectDesktopHarness(
      "127.0.0.1",
      port,
      (url) => new WebSocket(url) as unknown as globalThis.WebSocket
    );
    expect(connected).toBe(false);
    expect(companionConn.isDesktopHarnessConnected()).toBe(false);
  });

  it("auto-discovers Desktop Harness via GET / metadata & verifies Ed25519 Touch 2FA signature", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-live-discover-"));
    tempDirs.push(tmpRoot);

    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      allowPairingMode: true,
      osOptions: { mock: false },
      vaultOptions: { baseDir: path.join(tmpRoot, "vault") },
      scriptsDir: path.join(tmpRoot, "scripts"),
      automationsDir: path.join(tmpRoot, "automations"),
    });
    await daemon.start();
    const port = daemon.getBoundPort();

    // 1. Public discovery endpoint serves wsPort + CORS header while leaving /api protected elsewhere
    const discResp = await fetch(`http://127.0.0.1:${port}/`);
    expect(discResp.status).toBe(200);
    expect(discResp.headers.get("access-control-allow-origin")).toBe("*");
    const discJson = (await discResp.json()) as Record<string, unknown>;
    expect(discJson["service"]).toBe("petbot-desktop-harness");
    expect(discJson["wsPort"]).toBe(port);

    // 2. Auto-discovery mesh helper connects @petbot/companion directly without manual WS connect
    companionConn = new RobotConnectionManager();
    const meshRes = await companionConn.autoDiscoverAndConnectMesh({
      probe: async () => [{ role: "desktop", host: "127.0.0.1", port, wsPort: port }],
      wsFactory: (url) => new WebSocket(url) as unknown as globalThis.WebSocket,
    });
    expect(meshRes.desktopConnected).toBe(true);
    expect(companionConn.isDesktopHarnessConnected()).toBe(true);

    // 3. Companion respondToTouch2Fa signs real Ed25519 Touch2FaResponse verified by HarnessServer + CryptoVault
    const challengesSeen: string[] = [];
    companionConn.onTouch2FaChallenge((ch) => {
      challengesSeen.push(ch.challengeId);
    });

    const companionPeer = daemon.server
      .getSessions()
      .find((s) => s.authenticated);
    expect(companionPeer).toBeDefined();

    const challengeObj = daemon.server.cryptoVault.createTouch2FAChallenge(
      "Approve file write",
      RiskTier.TIER_3_2FA_REQUIRED,
      15000
    );
    const challengeId = challengeObj.challengeId;

    const verifiedPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      (daemon.server as any).pending2Fa.set(challengeId, {
        challenge: challengeObj,
        resolve,
        timer,
      });
    });

    const challengePayload = encodeControlPayload(
      Touch2FaChallengeSchema,
      challengeObj.protocolPayload
    );
    const frameBytes = encodeFrame(FrameType.TOUCH_2FA_CHALLENGE, challengePayload, 99, FLAG_PRIORITY_REALTIME);
    companionPeer!.socket.send(frameBytes, { binary: true });
    await new Promise((r) => setTimeout(r, 60));
    expect(challengesSeen).toContain(challengeId);

    await companionConn.respondToTouch2Fa(challengeId, true);
    const verified = await verifiedPromise;
    expect(verified).toBe(true);
  });
});
