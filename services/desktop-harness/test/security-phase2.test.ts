import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { WebSocket } from "ws";
import {
  FrameType,
  RiskTier,
  encode,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  HelloHandshakeSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
  FrameStreamParser,
  type HelloHandshake,
} from "@petbot/protocol";
import { hashPassword } from "../src/auth-rbac.js";
import { CryptoVault } from "../src/security/crypto-vault.js";
import {
  HarnessServer,
  computeCommandHmacHex,
} from "../src/transport/harness-server.js";
import { AuditLogger, type AuditLogEntry } from "../src/sandbox/audit-logger.js";
import { CapabilitySandbox } from "../src/sandbox/capability-sandbox.js";
import { createOSAdapter } from "../src/os/os-adapters.js";
import { DesktopHarnessDaemon } from "../src/daemon.js";

async function connectAndAuth(
  port: number,
  deviceId: string,
  pubKeyHex: string,
  secretHex: string,
  capabilities: string[] = ["companion_app"]
): Promise<{ ws: WebSocket; parser: FrameStreamParser }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const parser = new FrameStreamParser();
  ws.on("message", (data: Buffer) => parser.push(new Uint8Array(data)));

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Handshake timeout")), 3000);
    parser.onFrame((frame) => {
      if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
        const serverHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
        const nonce = serverHello.authChallengeNonce!;
        const msg = `${serverHello.deviceId}|${nonce}|${deviceId}|${pubKeyHex}`;
        const sig = crypto
          .createHmac("sha256", Buffer.from(secretHex, "hex"))
          .update(msg)
          .digest("hex");

        const clientHello: HelloHandshake = {
          deviceId,
          firmwareVersion: "1.0.0",
          psramFreeBytes: 0,
          sdCardCapacityBytes: 0,
          sdCardFreeBytes: 0,
          ed25519PublicKeyHex: pubKeyHex,
          capabilities,
          authChallengeNonce: nonce,
          authSignatureHex: sig,
        };
        ws.send(
          encodeFrame(
            FrameType.HELLO_HANDSHAKE,
            encodeControlPayload(HelloHandshakeSchema, clientHello),
            1
          )
        );
        clearTimeout(timer);
        // Allow server to finish authenticating session
        setTimeout(resolve, 40);
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return { ws, parser };
}

describe("Phase 2 Security Hardening Suite", () => {
  let tempDir: string;
  const savedStrictPolicy = process.env["PETBOT_STRICT_PHASE2_POLICY"];
  const savedRequireHmac = process.env["PETBOT_REQUIRE_COMMAND_HMAC"];
  const savedAllowPreapproved = process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"];
  const savedOwnerHash = process.env["PETBOT_OWNER_PASSWORD_HASH"];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "petbot-phase2-sec-"));
    delete process.env["PETBOT_STRICT_PHASE2_POLICY"];
    delete process.env["PETBOT_REQUIRE_COMMAND_HMAC"];
    delete process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"];
    delete process.env["PETBOT_OWNER_PASSWORD_HASH"];
  });

  afterEach(() => {
    if (savedStrictPolicy !== undefined) process.env["PETBOT_STRICT_PHASE2_POLICY"] = savedStrictPolicy;
    else delete process.env["PETBOT_STRICT_PHASE2_POLICY"];
    if (savedRequireHmac !== undefined) process.env["PETBOT_REQUIRE_COMMAND_HMAC"] = savedRequireHmac;
    else delete process.env["PETBOT_REQUIRE_COMMAND_HMAC"];
    if (savedAllowPreapproved !== undefined) process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"] = savedAllowPreapproved;
    else delete process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"];
    if (savedOwnerHash !== undefined) process.env["PETBOT_OWNER_PASSWORD_HASH"] = savedOwnerHash;
    else delete process.env["PETBOT_OWNER_PASSWORD_HASH"];
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("redacts secrets/keys/passwords/tokens and records actorUser/actorRole in AuditLogger", () => {
    const logFile = path.join(tempDir, "audit.jsonl");
    const emitted: AuditLogEntry[] = [];
    const logger = new AuditLogger({ logFilePath: logFile });
    logger.on("audit", (e: AuditLogEntry) => emitted.push(e));

    const entry = logger.log({
      sourceDeviceId: "admin-cli",
      actorUser: "alice",
      actorRole: "admin",
      actionId: "sync_ai_settings",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      status: "COMPLETED",
      humanSummary: "Updated Bearer my_super_secret_token and api_key=nvapi-1234567890abcdef",
      details: {
        password: "plaintext-password-123",
        apiKey: "sk-proj-secret-value-999",
        nested: {
          token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature12345",
          sharedHmacSecretHex: "ab".repeat(32),
          safeFlag: true,
          note: "Using Authorization: Bearer topsecret99",
        },
      },
    });

    expect(entry.actorUser).toBe("alice");
    expect(entry.actorRole).toBe("admin");
    expect(entry.humanSummary).not.toContain("my_super_secret_token");
    expect(entry.humanSummary).not.toContain("nvapi-1234567890abcdef");
    expect(entry.details?.["password"]).toBe("[REDACTED]");
    expect(entry.details?.["apiKey"]).toBe("[REDACTED]");
    expect(entry.details?.["nested"]?.["token"]).toBe("[REDACTED]");
    expect(entry.details?.["nested"]?.["sharedHmacSecretHex"]).toBe("[REDACTED]");
    expect(entry.details?.["nested"]?.["safeFlag"]).toBe(true);
    expect(entry.details?.["nested"]?.["note"]).not.toContain("topsecret99");

    const diskContent = fs.readFileSync(logFile, "utf-8");
    expect(diskContent).not.toContain("plaintext-password-123");
    expect(diskContent).not.toContain("sk-proj-secret-value-999");
    expect(diskContent).not.toContain("my_super_secret_token");
    expect(diskContent).not.toContain("ab".repeat(32));
    expect(emitted[0]?.actorUser).toBe("alice");
    expect(emitted[0]?.actorRole).toBe("admin");
  });

  it("restricts live audit broadcasts strictly to ADMIN/OWNER sessions (never regular COMPANION)", async () => {
    const vault = new CryptoVault({ baseDir: tempDir });
    const server = new HarnessServer({
      host: "127.0.0.1",
      port: 0,
      cryptoVault: vault,
      bonjourEnabled: false,
    });
    const auditLogger = new AuditLogger({
      logFilePath: path.join(tempDir, "audit.jsonl"),
      server,
    });
    await server.start();
    const port = server.getBoundPort();

    const companionSecret = crypto.randomBytes(32).toString("hex");
    const companionPub = crypto.randomBytes(32).toString("hex");
    vault.registerPairedDevice({
      deviceId: "companion-regular",
      deviceName: "Regular Companion",
      role: "COMPANION",
      ed25519PublicKeyHex: companionPub,
      sharedHmacSecretHex: companionSecret,
    });

    const adminSecret = crypto.randomBytes(32).toString("hex");
    const adminPub = crypto.randomBytes(32).toString("hex");
    vault.registerPairedDevice({
      deviceId: "companion-admin",
      deviceName: "Admin Companion",
      role: "ADMIN",
      ed25519PublicKeyHex: adminPub,
      sharedHmacSecretHex: adminSecret,
    });

    const companionConn = await connectAndAuth(port, "companion-regular", companionPub, companionSecret);
    const adminConn = await connectAndAuth(port, "companion-admin", adminPub, adminSecret);

    const companionAuditEvents: unknown[] = [];
    const adminAuditEvents: unknown[] = [];
    companionConn.parser.onFrame((f) => {
      if (f.header.frameType === FrameType.HARNESS_RPC_REQ) {
        const req = decodeControlPayload(HarnessRpcReqSchema, f.payload);
        if (req.method === "audit_feed_event") companionAuditEvents.push(req);
      }
    });
    adminConn.parser.onFrame((f) => {
      if (f.header.frameType === FrameType.HARNESS_RPC_REQ) {
        const req = decodeControlPayload(HarnessRpcReqSchema, f.payload);
        if (req.method === "audit_feed_event") adminAuditEvents.push(req);
      }
    });

    auditLogger.log({
      sourceDeviceId: "system",
      actorUser: "owner",
      actorRole: "owner",
      actionId: "lock_workstation",
      riskTier: RiskTier.TIER_1_SAFE,
      status: "COMPLETED",
      humanSummary: "Locked workstation (token=supersecret)",
    });

    await new Promise((r) => setTimeout(r, 80));

    expect(companionAuditEvents).toHaveLength(0);
    expect(adminAuditEvents).toHaveLength(1);
    const received = adminAuditEvents[0] as { params: { entry: AuditLogEntry } };
    expect(received.params.entry.humanSummary).not.toContain("supersecret");

    companionConn.ws.close();
    adminConn.ws.close();
    await server.stop();
  });

  it("enforces per-command HMAC-SHA256, ±30s freshness, replay rejection, and WS 4429 rate limiting", async () => {
    const vault = new CryptoVault({ baseDir: tempDir });
    const server = new HarnessServer({
      host: "127.0.0.1",
      port: 0,
      cryptoVault: vault,
      bonjourEnabled: false,
      requireCommandHmac: true,
      rpcRateLimitMax: 4,
      rpcRateLimitWindowMs: 10_000,
    });
    await server.start();
    const port = server.getBoundPort();

    const secretHex = crypto.randomBytes(32).toString("hex");
    const pubHex = crypto.randomBytes(32).toString("hex");
    vault.registerPairedDevice({
      deviceId: "hmac-device-1",
      deviceName: "HMAC Test Device",
      role: "ROBOT",
      ed25519PublicKeyHex: pubHex,
      sharedHmacSecretHex: secretHex,
    });

    const conn = await connectAndAuth(port, "hmac-device-1", pubHex, secretHex, ["screen_128x160"]);
    const responses = new Map<string, any>();
    conn.parser.onFrame((f) => {
      if (f.header.frameType === FrameType.HARNESS_RPC_RES) {
        const res = decodeControlPayload(HarnessRpcResSchema, f.payload);
        responses.set(res.callId, res);
      }
    });

    const waitForReply = async (callId: string) => {
      for (let i = 0; i < 40; i++) {
        if (responses.has(callId)) return responses.get(callId);
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for reply ${callId}`);
    };

    // 1. Unsigned command rejected in strict mode
    conn.ws.send(
      encodeFrame(
        FrameType.HARNESS_RPC_REQ,
        encode({ callId: "cmd_unsigned", method: "media_play_pause", params: {} }),
        10
      )
    );
    const unsignedRes = await waitForReply("cmd_unsigned");
    expect(unsignedRes.success).toBe(false);
    expect(unsignedRes.error).toContain("COMMAND_HMAC_REQUIRED");

    // 2. Expired timestamp (>30s skew) rejected
    const staleTs = Date.now() - 60_000;
    const staleNonce = "nonce_stale_01";
    const staleSig = computeCommandHmacHex(secretHex, {
      callId: "cmd_stale",
      method: "media_play_pause",
      params: {},
      ts: staleTs,
      nonce: staleNonce,
    });
    conn.ws.send(
      encodeFrame(
        FrameType.HARNESS_RPC_REQ,
        encode({
          callId: "cmd_stale",
          method: "media_play_pause",
          params: { ts: staleTs, nonce: staleNonce, sig: staleSig },
        }),
        11
      )
    );
    const staleRes = await waitForReply("cmd_stale");
    expect(staleRes.success).toBe(false);
    expect(staleRes.error).toContain("COMMAND_HMAC_EXPIRED");

    // 3. Valid freshly signed command accepted
    const goodTs = Date.now();
    const goodNonce = "nonce_good_01";
    const goodSig = computeCommandHmacHex(secretHex, {
      callId: "cmd_valid",
      method: "media_play_pause",
      params: {},
      ts: goodTs,
      nonce: goodNonce,
    });
    conn.ws.send(
      encodeFrame(
        FrameType.HARNESS_RPC_REQ,
        encode({
          callId: "cmd_valid",
          method: "media_play_pause",
          params: { ts: goodTs, nonce: goodNonce, sig: goodSig },
        }),
        12
      )
    );
    const validRes = await waitForReply("cmd_valid");
    expect(validRes.success).toBe(true);

    // 4. Replay of same nonce rejected
    conn.ws.send(
      encodeFrame(
        FrameType.HARNESS_RPC_REQ,
        encode({
          callId: "cmd_replay",
          method: "media_play_pause",
          params: { ts: goodTs, nonce: goodNonce, sig: goodSig },
        }),
        13
      )
    );
    const replayRes = await waitForReply("cmd_replay");
    expect(replayRes.success).toBe(false);
    expect(replayRes.error).toContain("COMMAND_HMAC_REPLAY");

    // 5. Next command hits sliding-window rate limit (max=4) -> 4429 / RATE_LIMITED
    conn.ws.send(
      encodeFrame(
        FrameType.HARNESS_RPC_REQ,
        encode({ callId: "cmd_rl", method: "media_play_pause", params: {} }),
        14
      )
    );
    const rlRes = await waitForReply("cmd_rl");
    expect(rlRes.success).toBe(false);
    expect(rlRes.error).toContain("RATE_LIMITED");
    expect(rlRes.result?.code).toBe(4429);

    conn.ws.close();
    await server.stop();
  });

  it("enforces HTTP RBAC 401/403, /api/auth/* lifecycle, 429 Retry-After, and blocks shutdown/delete bearer bypass", async () => {
    const scriptsDir = path.join(tempDir, "scripts");
    const automationsDir = path.join(tempDir, "automations");
    const vaultDir = path.join(tempDir, "vault");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(automationsDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      osOptions: { mock: false },
      vaultOptions: { baseDir: vaultDir },
      scriptsDir,
      automationsDir,
      httpRateLimitMax: 25,
      httpRateLimitWindowMs: 10_000,
    });
    await daemon.start();
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;

    try {
      // 1. Auth unconfigured initially
      const status0 = await (await fetch(`${base}/api/auth/status`)).json() as { configured: boolean };
      expect(status0.configured).toBe(false);

      // 2. Setup owner account (requires loopback bootstrap bearer token)
      const setupNoAuth = await fetch(`${base}/api/auth/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "adminuser", password: "StrongPassword!123" }),
      });
      expect(setupNoAuth.status).toBe(401);

      const setupRes = await fetch(`${base}/api/auth/setup`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.getLoopbackAuthToken()}`,
        },
        body: JSON.stringify({ username: "adminuser", password: "StrongPassword!123" }),
      });
      expect(setupRes.status).toBe(200);
      const setupJson = await setupRes.json() as { ok: boolean; token: string; user: { role: string } };
      expect(setupJson.ok).toBe(true);
      expect(setupJson.user.role).toBe("owner");

      // Second setup must be rejected with 409
      const setupAgain = await fetch(`${base}/api/auth/setup`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.getLoopbackAuthToken()}`,
        },
        body: JSON.stringify({ username: "hacker", password: "StrongPassword!123" }),
      });
      expect(setupAgain.status).toBe(409);

      // Create a low-privilege 'user' account
      const upsertUserRes = daemon.auth.upsertUser("bob", "UserPass!123", "user");
      expect(upsertUserRes.ok).toBe(true);
      const userLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "bob", password: "UserPass!123" }),
      });
      expect(userLogin.status).toBe(200);
      const userToken = ((await userLogin.json()) as { token: string }).token;

      // /api/auth/me works with valid token, 401 without
      expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
      const meRes = await fetch(`${base}/api/auth/me`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(meRes.status).toBe(200);

      // Wrong role ('user') gets 403 on admin-only /api/audit and POST /api/tools/execute
      expect((await fetch(`${base}/api/audit`)).status).toBe(401);
      expect(
        (
          await fetch(`${base}/api/audit`, {
            headers: { Authorization: `Bearer ${userToken}` },
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${base}/api/tools/execute`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${userToken}`,
            },
            body: JSON.stringify({ toolName: "os_set_volume", params: { levelPct: 50 } }),
          })
        ).status
      ).toBe(403);

      // Owner gets 200 on /api/audit
      expect(
        (
          await fetch(`${base}/api/audit`, {
            headers: { Authorization: `Bearer ${setupJson.token}` },
          })
        ).status
      ).toBe(200);

      // Host a destructive 'delete' automation and verify bearer-only preApproved2Fa bypass is BLOCKED
      const hostRes = await fetch(`${base}/api/automations/host`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${setupJson.token}`,
        },
        body: JSON.stringify({
          id: "auto_delete_test",
          name: "Delete Temp Data",
          plainEnglishSummary: "Deletes a file",
          triggers: [{ type: "VOICE_PHRASE", voiceShortcut: "clean", activationPhrases: ["clean"] }],
          steps: [
            {
              stepId: "s_del",
              title: "Delete scratch file",
              plainEnglishDescription: "Remove temp file",
              requiresTouch2Fa: true,
              payload: {
                type: "DESKTOP_TOOL",
                toolName: "file_delete",
                parameters: { targetPath: path.join(tempDir, "missing.tmp") },
              },
            },
          ],
        }),
      });
      expect(hostRes.status).toBe(200);

      const bypassRes = await fetch(`${base}/api/automations/run`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${daemon.getLoopbackAuthToken()}`,
        },
        body: JSON.stringify({ automationId: "auto_delete_test", preApproved2Fa: true }),
      });
      expect(bypassRes.status).toBe(403);
      const bypassJson = (await bypassRes.json()) as { error?: string };
      expect(bypassJson.error).toContain("PETBOT_ALLOW_PREAPPROVED_HOSTED");

      // Direct engine call also refuses preApproved2Fa bypass for destructive step
      const directRes = await daemon.automationEngine.executeLive("auto_delete_test", {
        preApproved2Fa: true,
      });
      expect(directRes.success).toBe(false);
      expect((directRes.error ?? "").toLowerCase()).toMatch(/2fa|robot/);

      // Rate limit eventually returns 429 with Retry-After header
      let got429 = false;
      let retryAfterHeader = "";
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${base}/api/auth/status`);
        if (r.status === 429) {
          got429 = true;
          retryAfterHeader = r.headers.get("retry-after") ?? "";
          break;
        }
      }
      expect(got429).toBe(true);
      expect(Number(retryAfterHeader)).toBeGreaterThanOrEqual(1);
    } finally {
      await daemon.stop();
    }
  });

  it("enforces strict Phase-2 five-action policy when enabled or for non-admin roles", async () => {
    const osAdapter = createOSAdapter({ mock: true });
    const auditLogger = new AuditLogger({ logFilePath: path.join(tempDir, "policy-audit.jsonl") });
    const sandbox = new CapabilitySandbox({ osAdapter, auditLogger });

    // Non-admin role ('user') can run lock_workstation & set_volume (music), cannot run arbitrary workflow
    const allowedLock = await sandbox.executeSandboxedAction(
      { callId: "p2_lock", actionId: "lock_workstation" },
      "companion-user",
      { actorUser: "bob", actorRole: "user" }
    );
    expect(allowedLock.ok).toBe(true);

    const blockedWf = await sandbox.executeSandboxedAction(
      { callId: "p2_wf", actionId: "run_workflow", params: { scriptId: "git_status" } },
      "companion-user",
      { actorUser: "bob", actorRole: "user" }
    );
    expect(blockedWf.ok).toBe(false);
    expect(blockedWf.error).toBe("PHASE2_POLICY_ACTION_DENIED");

    // Destructive action still requires hardware Touch 2FA
    const shutdownRes = await sandbox.executeSandboxedAction(
      { callId: "p2_shut", actionId: "system_shutdown" },
      "companion-user",
      { actorUser: "bob", actorRole: "user" }
    );
    expect(shutdownRes.ok).toBe(false);
    expect(shutdownRes.error).toBe("HARDWARE_2FA_DENIED");

    // Unrestricted owner can execute approved workflow when flag is off
    const ownerWf = await sandbox.executeSandboxedAction(
      { callId: "p2_owner_wf", actionId: "run_workflow", params: { scriptId: "git_status" } },
      "owner-device",
      { actorUser: "owner", actorRole: "owner" }
    );
    expect(ownerWf.ok).toBe(true);

    // With PETBOT_STRICT_PHASE2_POLICY=1, workflow is blocked even without non-admin role
    process.env["PETBOT_STRICT_PHASE2_POLICY"] = "1";
    const strictWf = await sandbox.executeSandboxedAction(
      { callId: "p2_strict_wf", actionId: "run_workflow", params: { scriptId: "git_status" } },
      "owner-device"
    );
    expect(strictWf.ok).toBe(false);
    expect(strictWf.error).toBe("PHASE2_POLICY_ACTION_DENIED");
    expect(hashPassword("TestPassword123").startsWith("scrypt$")).toBe(true);
  });
});
