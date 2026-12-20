import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  EmotionId,
  FrameStreamParser,
  FrameType,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
  HelloHandshakeSchema,
  RiskTier,
  decodeControlPayload,
  encodeControlPayload,
  encodeFrame,
  type HelloHandshake,
} from "@petbot/protocol";
import {
  AuditLogger,
  CapabilitySandbox,
  DesktopHarnessDaemon,
  createOSAdapter,
  validatePathSafety,
  type PartnerPlan,
} from "../src/index.js";

describe("Practical Desktop Agent Scenarios & Guardrails", () => {
  const daemons: DesktopHarnessDaemon[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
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

  it("plans fast OS actions and pivots to browser URL fallback when app launch fails", async () => {
    const tmp = makeTempDir("lobo-practical-os-");
    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      auditLogFilePath: path.join(tmp, "audit.jsonl"),
      workflowsFilePath: path.join(tmp, "workflows.json"),
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: false },
    });
    daemons.push(daemon);
    await daemon.start();

    const agent = daemon.getPartnerAgent();

    // 1. Fast OS inspection executes against real host processes cleanly
    const ctx = await agent.gatherLiveContext();
    const sysPlan = await agent.generatePlan("check my cpu and memory status", ctx);
    const sysRes = await agent.executePlan(sysPlan, ctx);
    expect(sysRes.success).toBe(true);
    expect(sysRes.verified).toBe(true);
    expect(sysRes.stepResults[0]?.result?.count).toBeGreaterThan(0);

    // 2. Fast URL plan ("open youtube") maps directly to os_open_url
    const ytPlan = await agent.generatePlan("open youtube", ctx);
    expect(ytPlan.steps).toHaveLength(1);
    expect(ytPlan.steps[0]?.toolName).toBe("os_open_url");
    expect(ytPlan.steps[0]?.parameters["url"]).toBe("https://www.youtube.com");

    // 3. App launch failure ("open spotify") pivots cleanly to fallbackTool (os_open_url)
    const osAdapter = (daemon as any).osAdapter;
    const origAppControl = osAdapter.appControl.bind(osAdapter);
    const origExecTool = daemon.toolBus.executeTool.bind(daemon.toolBus);
    const callTrace: string[] = [];

    osAdapter.appControl = async (action: "launch" | "focus" | "close", appName: string) => {
      callTrace.push(`appControl:${action}:${appName}`);
      return { ok: false, action, app: appName, verified: false, detail: "Desktop app not installed" };
    };
    daemon.toolBus.executeTool = async (name: string, params: Record<string, any> = {}, options) => {
      if (name === "os_open_url") {
        const url = String(params["url"] || "");
        callTrace.push(`openUrl:${url}`);
        return { ok: true, url, via: "system-browser" };
      }
      return origExecTool(name, params, options);
    };

    try {
      const spotifyPlan = await agent.generatePlan("open spotify", ctx);
      expect(spotifyPlan.steps[0]?.toolName).toBe("os_app_control");
      expect(spotifyPlan.steps[0]?.fallbackTool?.toolName).toBe("os_open_url");
      expect(spotifyPlan.steps[0]?.fallbackTool?.parameters["url"]).toBe("https://open.spotify.com");

      const execRes = await agent.executePlan(spotifyPlan, ctx);
      expect(execRes.success).toBe(true);
      expect(execRes.verified).toBe(true);
      expect(callTrace).toEqual([
        "appControl:launch:spotify",
        "appControl:launch:spotify",
        "openUrl:https://open.spotify.com",
      ]);
    } finally {
      osAdapter.appControl = origAppControl;
      daemon.toolBus.executeTool = origExecTool;
    }
  }, 40000);

  it("blocks drive-relative and parent path traversal in CapabilitySandbox and ToolBus", async () => {
    const tmp = makeTempDir("lobo-practical-sandbox-");
    const auditLogger = new AuditLogger({ logFilePath: path.join(tmp, "audit.jsonl") });
    const osAdapter = createOSAdapter({ mock: true });
    const sandbox = new CapabilitySandbox({ osAdapter, auditLogger });

    for (const unsafePath of [
      "C:secret.txt",
      "D:relative\\file.txt",
      "../../etc/passwd",
      "..\\..\\Windows\\System32\\cmd.exe",
      "\\\\evil-host\\share\\payload.exe",
    ]) {
      const check = validatePathSafety(unsafePath);
      expect(check.safe, `Expected unsafe path rejection for ${unsafePath}`).toBe(false);

      const sandboxRes = await sandbox.executeSandboxedAction(
        {
          callId: `call_${Math.random().toString(36).slice(2)}`,
          actionId: "delete_temp_files",
          riskTier: RiskTier.TIER_3_2FA_REQUIRED,
          params: { targetPaths: [unsafePath] },
        },
        "test-device"
      );
      expect(sandboxRes.ok).toBe(false);
      expect(sandboxRes.error).toContain("PATH_TRAVERSAL_DETECTED");
    }

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: false },
    });
    daemons.push(daemon);
    await daemon.start();

    await expect(daemon.toolBus.executeTool("file_read", { path: "C:secret.txt" })).rejects.toThrow(/path|prohibited/i);
    await expect(daemon.toolBus.executeTool("file_read", { path: "../../etc/passwd" })).rejects.toThrow(
      /path|traversal/i
    );
  });

  it("enforces Touch 2FA gating on destructive actions in CapabilitySandbox and AutonomousPartnerAgent", async () => {
    const tmp = makeTempDir("lobo-practical-2fa-");
    const auditLogger = new AuditLogger({ logFilePath: path.join(tmp, "audit.jsonl") });
    const sandbox = new CapabilitySandbox({
      osAdapter: createOSAdapter({ mock: true }),
      auditLogger,
    });

    // Attempting to execute destructive Tier-3 action without connected hardware touch approval fails closed
    const deniedSandboxRes = await sandbox.executeSandboxedAction(
      {
        callId: "call_destructive_no_2fa",
        actionId: "delete_temp_files",
        riskTier: RiskTier.TIER_1_SAFE,
        params: { targetPaths: [path.join(tmp, "scratch.tmp")] },
      },
      "untrusted-caller"
    );
    expect(deniedSandboxRes.ok).toBe(false);
    expect(deniedSandboxRes.error).toBe("HARDWARE_2FA_DENIED");
    expect(deniedSandboxRes.riskTier).toBe(RiskTier.TIER_3_2FA_REQUIRED);

    // AutonomousPartnerAgent Tier-3 step records denied 2FA step honestly
    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: false },
    });
    daemons.push(daemon);
    await daemon.start();

    const agent = daemon.getPartnerAgent();
    const server = (daemon as any).server;
    const orig2fa = server.requestHardwareTouch2FA.bind(server);
    server.requestHardwareTouch2FA = async () => false;

    try {
      const ctx = await agent.gatherLiveContext();
      const destructivePlan: PartnerPlan = {
        planId: "plan_destructive_2fa_gate",
        goal: "Delete scratch file",
        intentType: "GENERAL_PARTNER_ACTION",
        requiresTouch2Fa: true,
        explanation: "Requires physical touch approval",
        steps: [
          {
            stepId: "s1",
            title: "Delete scratch file",
            toolName: "file_delete",
            category: "WORKSPACE_FILES",
            riskTier: RiskTier.TIER_3_2FA_REQUIRED,
            parameters: { targetPath: path.join(tmp, "scratch.tmp") },
            explanation: "Delete file",
            status: "PENDING",
          },
        ],
      };

      const res = await agent.executePlan(destructivePlan, ctx);
      expect(res.success).toBe(false);
      expect(res.verified).toBe(false);
      expect(res.spokenEmotion).toBe(EmotionId.ALERT);
      expect(res.stepResults).toHaveLength(1);
      expect(res.stepResults[0]?.required2Fa).toBe(true);
      expect(res.stepResults[0]?.success).toBe(false);
      expect(res.error).toContain("denied or timed out");
    } finally {
      server.requestHardwareTouch2FA = orig2fa;
    }
  }, 30000);

  it("surfaces honest partial-failure summaries when step 1 succeeds and step 2 fails in AutonomousPartnerAgent", async () => {
    const tmp = makeTempDir("lobo-practical-partial-");
    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: false },
    });
    daemons.push(daemon);
    await daemon.start();

    const osAdapter = (daemon as any).osAdapter;
    const origAppControl = osAdapter.appControl.bind(osAdapter);
    osAdapter.appControl = async (action: "launch" | "focus" | "close", appName: string) => ({
      ok: false,
      action,
      app: appName,
      verified: false,
      detail: `Target app '${appName}' not found`,
    });

    try {
      const agent = daemon.getPartnerAgent();
      const ctx = await agent.gatherLiveContext();
      const partialPlan: PartnerPlan = {
        planId: "plan_partial_failure",
        goal: "Inspect system then focus missing app",
        intentType: "GENERAL_PARTNER_ACTION",
        requiresTouch2Fa: false,
        explanation: "Step 1 succeeds, step 2 fails",
        steps: [
          {
            stepId: "step_1",
            title: "Inspect System Processes",
            toolName: "sys_inspect_processes",
            category: "DEV_SYSTEM",
            riskTier: RiskTier.TIER_1_SAFE,
            parameters: { limit: 5 },
            explanation: "Check running processes",
            status: "PENDING",
          },
          {
            stepId: "step_2",
            title: "Focus Missing App",
            toolName: "os_app_control",
            category: "OS_DEEP_CONTROL",
            riskTier: RiskTier.TIER_2_WORKFLOW,
            parameters: { action: "focus", appName: "NoSuchDesktopApp" },
            explanation: "Focus missing app",
            maxRetries: 0,
            status: "PENDING",
          },
        ],
      };

      const result = await agent.executePlan(partialPlan, ctx);
      expect(result.success).toBe(false);
      expect(result.verified).toBe(false);
      expect(result.stepsExecuted).toBe(2);
      expect(result.totalSteps).toBe(2);
      expect(result.stepResults[0]?.success).toBe(true);
      expect(result.stepResults[0]?.verified).toBe(true);
      expect(result.stepResults[1]?.success).toBe(false);
      expect(result.stepResults[1]?.verified).toBe(false);
      expect(result.spokenEmotion).toBe(EmotionId.ALERT);
      expect(result.spokenConfirmation).toContain("Partial completion");
      expect(result.spokenConfirmation).toContain("Inspect System Processes");
      expect(result.spokenConfirmation).toContain("Focus Missing App");
      expect(result.spokenConfirmation).not.toMatch(/all\s+\d+\s+steps\s+completed|all done/i);
    } finally {
      osAdapter.appControl = origAppControl;
    }
  }, 30000);

  it("delegates arbitrary live planAndExecute tasks purely to HermesAgentRunner and blocks untrusted browser Origin CSRF", async () => {
    const tmp = makeTempDir("lobo-live-hermes-runner-");
    const hermesCalls: string[] = [];
    const { HermesAgentRunner } = await import("../src/partner/hermes-agent-runner.js");

    const runner = new HermesAgentRunner({
      httpBaseUrl: "http://127.0.0.1:8447",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { command?: string };
        hermesCalls.push(String(body.command || ""));
        return new Response(
          JSON.stringify({
            ok: true,
            completed: true,
            final_response: "Checked docker containers and verified health.",
            spoken_reply: "Your docker containers are healthy.",
            executed_tools: [{ tool: "terminal", ok: true, snippet: "docker ps -> 2 running" }],
            verification_evidence: ["terminal: docker ps -> 2 running"],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: false },
    });
    daemons.push(daemon);
    await daemon.start();

    // Inject our HermesAgentRunner directly onto the live PartnerAgent
    (daemon.getPartnerAgent() as any).hermesRunner = runner;

    // 1. Live mode planAndExecute bypasses hardcoded Case 1-4 scripts and delegates purely to Hermes
    const hermesResult = await daemon
      .getPartnerAgent()
      .planAndExecute("clean downloads or check docker containers and verify health");
    expect(hermesCalls).toEqual(["clean downloads or check docker containers and verify health"]);
    expect(hermesResult.success).toBe(true);
    expect(hermesResult.verified).toBe(true);
    expect(hermesResult.spokenConfirmation).toContain("docker containers are healthy");
    expect(hermesResult.stepResults[0]?.title).toBe("terminal");

    // 2. Untrusted external browser Origin header MUST receive 403 CSRF rejection
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;
    const csrfRes = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil-attacker.example",
      },
      body: JSON.stringify({ toolName: "sys_inspect_processes", params: {} }),
    });
    expect(csrfRes.status).toBe(403);
  }, 20000);

  it("forwards live NVIDIA and Gemini aiConfig keys from HermesAgentRunner to /hermes/execute", async () => {
    const { HermesAgentRunner } = await import("../src/partner/hermes-agent-runner.js");
    const prevNv = process.env["NVIDIA_API_KEY"];
    const prevModel = process.env["NVIDIA_MODEL"];
    const prevGem = process.env["GEMINI_API_KEY"];
    const payloads: Array<{ command?: string; aiConfig?: Record<string, string> }> = [];

    process.env["NVIDIA_API_KEY"] = "nvapi-unit-test-forward";
    process.env["NVIDIA_MODEL"] = "nvidia/nemotron-3.5-lightning-30b-a3b";
    process.env["GEMINI_API_KEY"] = "gem-unit-test-forward";

    try {
      const runner = new HermesAgentRunner({
        httpBaseUrl: "http://127.0.0.1:8447",
        fetchFn: async (_url, init) => {
          payloads.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(
            JSON.stringify({
              ok: true,
              completed: true,
              final_response: "Done.",
              spoken_reply: "Done.",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });
      const res = await runner.execute("check disk usage");
      expect(res.success).toBe(true);
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.command).toBe("check disk usage");
      expect(payloads[0]?.aiConfig?.["nvidiaApiKey"]).toBe("nvapi-unit-test-forward");
      expect(payloads[0]?.aiConfig?.["nvidiaModel"]).toBe("nvidia/nemotron-3.5-lightning-30b-a3b");
      expect(payloads[0]?.aiConfig?.["geminiApiKey"]).toBe("gem-unit-test-forward");
    } finally {
      if (prevNv === undefined) delete process.env["NVIDIA_API_KEY"];
      else process.env["NVIDIA_API_KEY"] = prevNv;
      if (prevModel === undefined) delete process.env["NVIDIA_MODEL"];
      else process.env["NVIDIA_MODEL"] = prevModel;
      if (prevGem === undefined) delete process.env["GEMINI_API_KEY"];
      else process.env["GEMINI_API_KEY"] = prevGem;
    }
  });

  it("serves unified companion SPA on GET /, blocks path traversal, and exposes /api/pairing/status + /api/pairing/window", async () => {
    const tmp = makeTempDir("lobo-unified-spa-");
    const distDir = path.join(tmp, "companion-dist");
    const assetsDir = path.join(distDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><body><div id='root'>LOBO</div></body></html>", "utf-8");
    fs.writeFileSync(path.join(assetsDir, "app.js"), "console.log('lobo');", "utf-8");
    fs.writeFileSync(path.join(tmp, "secret.txt"), "TOP_SECRET", "utf-8");

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      allowPairingMode: false,
      companionDistDir: distDir,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: true },
    });
    daemons.push(daemon);
    await daemon.start();
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;

    // 1. Browser navigation (Accept: text/html) on GET / serves unified SPA index.html
    const spaRes = await fetch(`${base}/`, { headers: { Accept: "text/html" } });
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("content-type")).toContain("text/html");
    const spaHtml = await spaRes.text();
    expect(spaHtml).toContain("<div id='root'>LOBO</div>");

    // 2. Static JS asset serves with proper MIME type
    const jsRes = await fetch(`${base}/assets/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");
    expect(await jsRes.text()).toContain("console.log('lobo')");

    // 3. Path traversal is blocked with 403 (using raw http.request to prevent URL normalization)
    for (const badPath of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt"]) {
      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: daemon.getBoundPort(),
            path: badPath,
            method: "GET",
            headers: { Accept: "text/html" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      expect(traversalStatus, `Expected 403 for ${badPath}`).toBe(403);
    }

    // 4. Discovery probe without text/html still returns petbot-desktop-harness JSON
    const discRes = await fetch(`${base}/`);
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as Record<string, unknown>;
    expect(discJson["service"]).toBe("petbot-desktop-harness");

    // 5. /api/pairing/status & /api/pairing/window allow loopback Origin, block untrusted CSRF Origin
    const initialStatus = (await (await fetch(`${base}/api/pairing/status`)).json()) as {
      ok: boolean;
      pairingAllowed: boolean;
      expiresAt: number;
    };
    expect(initialStatus.ok).toBe(true);
    expect(initialStatus.pairingAllowed).toBe(false);

    const csrfWindowRes = await fetch(`${base}/api/pairing/window`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ durationMs: 60000 }),
    });
    expect(csrfWindowRes.status).toBe(403);

    const unauthNoOriginRes = await fetch(`${base}/api/pairing/window`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ durationMs: 60000 }),
    });
    expect(unauthNoOriginRes.status).toBe(401);

    const loopbackOriginRes = await fetch(`${base}/api/pairing/window`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
      body: JSON.stringify({ durationMs: 60000 }),
    });
    expect(loopbackOriginRes.status).toBe(200);
    const windowJson = (await loopbackOriginRes.json()) as {
      ok: boolean;
      pairingAllowed: boolean;
      expiresAt: number;
    };
    expect(windowJson.ok).toBe(true);
    expect(windowJson.pairingAllowed).toBe(true);
    expect(windowJson.expiresAt).toBeGreaterThan(Date.now());
  });

  it("uses 300s default timeout on HermesAgentRunner and proxies /api/hermes/health, /status, /cancel + WS RPCs", async () => {
    const { HermesAgentRunner, DEFAULT_HERMES_TIMEOUT_MS } = await import("../src/partner/hermes-agent-runner.js");
    const defaultRunner = new HermesAgentRunner();
    expect(DEFAULT_HERMES_TIMEOUT_MS).toBe(300_000);
    expect(defaultRunner.timeoutMs).toBe(300_000);

    // Mock upstream Hermes bridge server (:8447 replacement)
    let cancelCalled = false;
    const mockBridge = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/hermes/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, hermesReady: true }));
        return;
      }
      if (req.method === "GET" && req.url === "/hermes/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            active: true,
            runId: "run_123",
            currentTool: "terminal",
            recentSteps: [{ tool: "terminal", status: "running" }],
          })
        );
        return;
      }
      if (req.method === "POST" && req.url === "/hermes/cancel") {
        cancelCalled = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, cancelled: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockBridge.listen(0, "127.0.0.1", resolve));
    const bridgePort = (mockBridge.address() as { port: number }).port;

    const tmp = makeTempDir("lobo-hermes-proxy-");
    const prevHermesUrl = process.env["PETBOT_HERMES_HTTP_URL"];
    process.env["PETBOT_HERMES_HTTP_URL"] = `http://127.0.0.1:${bridgePort}`;

    const daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      allowLoopbackAutoPair: true,
      vaultOptions: { baseDir: path.join(tmp, "vault") },
      scriptsDir: path.join(tmp, "scripts"),
      automationsDir: path.join(tmp, "automations"),
      osOptions: { mock: true },
    });
    daemons.push(daemon);
    await daemon.start();
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;

    try {
      const healthJson = (await (await fetch(`${base}/api/hermes/health`)).json()) as Record<string, unknown>;
      expect(healthJson["ok"]).toBe(true);
      expect(healthJson["bridgeOnline"]).toBe(true);
      expect(healthJson["hermesReady"]).toBe(true);

      const statusJson = (await (await fetch(`${base}/api/hermes/status`)).json()) as Record<string, unknown>;
      expect(statusJson["ok"]).toBe(true);
      expect(statusJson["bridgeOnline"]).toBe(true);
      expect(statusJson["active"]).toBe(true);
      expect(statusJson["currentTool"]).toBe("terminal");

      const cancelRes = await fetch(`${base}/api/hermes/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "user_stop" }),
      });
      expect(cancelRes.status).toBe(200);
      const cancelJson = (await cancelRes.json()) as Record<string, unknown>;
      expect(cancelJson["ok"]).toBe(true);
      expect(cancelJson["cancelled"]).toBe(true);
      expect(cancelCalled).toBe(true);

      // WebSocket RPCs: hermes_status & hermes_cancel
      const keys = crypto.generateKeyPairSync("ed25519");
      const pubHex = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
      const devId = "hermes-rpc-tester";
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.getBoundPort()}`);
      const parser = new FrameStreamParser();

      const rpcResults = await new Promise<Record<string, any>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Hermes WS RPC timeout")), 4000);
        const collected: Record<string, any> = {};
        ws.on("message", (d: Buffer) => parser.push(new Uint8Array(d)));
        parser.onFrame((frame) => {
          if (frame.header.frameType === FrameType.HELLO_HANDSHAKE) {
            const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
            const nonce = srvHello.authChallengeNonce!;
            const msg = Buffer.from(`${srvHello.deviceId}|${nonce}|${devId}|${pubHex}`, "utf-8");
            const sigHex = crypto.sign(null, msg, keys.privateKey).toString("hex");
            const reply: HelloHandshake = {
              deviceId: devId,
              firmwareVersion: "1.0.0",
              psramFreeBytes: 0,
              sdCardCapacityBytes: 0,
              sdCardFreeBytes: 0,
              ed25519PublicKeyHex: pubHex,
              capabilities: ["COMPANION_APP"],
              authChallengeNonce: nonce,
              authSignatureHex: sigHex,
            };
            ws.send(encodeFrame(FrameType.HELLO_HANDSHAKE, encodeControlPayload(HelloHandshakeSchema, reply), 1));
            ws.send(
              encodeFrame(
                FrameType.HARNESS_RPC_REQ,
                encodeControlPayload(HarnessRpcReqSchema, {
                  callId: "rpc_hermes_status",
                  method: "hermes_status",
                  params: {},
                }),
                2
              )
            );
            ws.send(
              encodeFrame(
                FrameType.HARNESS_RPC_REQ,
                encodeControlPayload(HarnessRpcReqSchema, {
                  callId: "rpc_hermes_cancel",
                  method: "hermes_cancel",
                  params: {},
                }),
                3
              )
            );
          } else if (frame.header.frameType === FrameType.HARNESS_RPC_RES) {
            const res = decodeControlPayload(HarnessRpcResSchema, frame.payload);
            collected[res.callId] = res;
            if (collected["rpc_hermes_status"] && collected["rpc_hermes_cancel"]) {
              clearTimeout(timer);
              resolve(collected);
            }
          }
        });
        ws.on("error", reject);
      });
      ws.close();

      expect(rpcResults["rpc_hermes_status"].success).toBe(true);
      expect(rpcResults["rpc_hermes_status"].result["currentTool"]).toBe("terminal");
      expect(rpcResults["rpc_hermes_cancel"].success).toBe(true);
      expect(rpcResults["rpc_hermes_cancel"].result["cancelled"]).toBe(true);

      // Graceful offline health check when bridge stops
      await new Promise<void>((resolve) => mockBridge.close(() => resolve()));
      const offlineHealth = (await (await fetch(`${base}/api/hermes/health`)).json()) as Record<string, unknown>;
      expect(offlineHealth["ok"]).toBe(true);
      expect(offlineHealth["bridgeOnline"]).toBe(false);
    } finally {
      if (prevHermesUrl === undefined) delete process.env["PETBOT_HERMES_HTTP_URL"];
      else process.env["PETBOT_HERMES_HTTP_URL"] = prevHermesUrl;
      await new Promise<void>((resolve) => {
        if (mockBridge.listening) mockBridge.close(() => resolve());
        else resolve();
      });
    }
  });
});
