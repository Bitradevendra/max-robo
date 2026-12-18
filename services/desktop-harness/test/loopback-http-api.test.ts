import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { DesktopHarnessDaemon } from "../src/daemon.js";

describe("DesktopHarnessDaemon Loopback HTTP Tool Bridge", () => {
  let daemon: DesktopHarnessDaemon | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes GET /api/tools, GET /api/context, and executes Windows/ToolBus actions via POST /api/tools/execute", async () => {
    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      osOptions: { mock: true },
    });
    await daemon.start();
    const port = daemon.getBoundPort();
    const base = `http://127.0.0.1:${port}`;

    // 1. List tools
    const toolsRes = await fetch(`${base}/api/tools`);
    expect(toolsRes.status).toBe(200);
    const toolsJson = (await toolsRes.json()) as { ok: boolean; tools: Array<{ name: string }> };
    expect(toolsJson.ok).toBe(true);
    const names = toolsJson.tools.map((t) => t.name);
    expect(names).toContain("os_app_control");
    expect(names).toContain("os_set_brightness");
    expect(names).toContain("os_set_volume");
    expect(names).toContain("os_organize_downloads");
    expect(names).toContain("file_list_dir");
    expect(names).toContain("script_create");
    expect(names).toContain("script_run");

    // 2. Execute os_set_brightness & os_app_control (mocked safely)
    const brightRes = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "os_set_brightness", params: { levelPct: 80 } }),
    });
    expect(brightRes.status).toBe(200);
    const brightJson = (await brightRes.json()) as { ok: boolean; result: { brightness: number; supported: boolean } };
    expect(brightJson.ok).toBe(true);
    expect(brightJson.result.brightness).toBe(80);
    expect(brightJson.result.supported).toBe(true);

    const appRes = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "os_app_control", params: { action: "launch", appName: "vscode" } }),
    });
    expect(appRes.status).toBe(200);
    const appJson = (await appRes.json()) as { ok: boolean; result: { ok: boolean; app: string } };
    expect(appJson.ok).toBe(true);
    expect(appJson.result.ok).toBe(true);

    // 3. Live context snapshot
    const ctxRes = await fetch(`${base}/api/context`);
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { ok: boolean; context: { environment: { platform: string } } };
    expect(ctxJson.ok).toBe(true);
    expect(ctxJson.context.environment.platform).toBeTruthy();
  });

  it("exposes /api/capabilities, validates & runs managed Python scripts cleanly, and enforces 2FA on /api/automations/run", async () => {
    const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-scripts-"));
    const automationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-automations-"));
    tempDirs.push(scriptsDir, automationsDir);

    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      osOptions: { mock: false },
      scriptsDir,
      automationsDir,
    });
    await daemon.start();
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;

    // 1. Capabilities check
    const capRes = await fetch(`${base}/api/capabilities`);
    expect(capRes.status).toBe(200);
    const capJson = (await capRes.json()) as {
      ok: boolean;
      scriptsCount: number;
      environment: { pythonAvailable: boolean };
    };
    expect(capJson.ok).toBe(true);
    expect(capJson.scriptsCount).toBe(0);
    expect(capJson.environment.pythonAvailable).toBe(true);

    // 2. Reject invalid Python syntax cleanly (never saves broken code)
    const badRes = await fetch(`${base}/api/scripts/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "broken_py",
        language: "python",
        code: "def broken(:\n  print('oops')\n",
      }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { ok: boolean; syntaxOk?: boolean };
    expect(badJson.ok).toBe(false);
    expect(badJson.syntaxOk).toBe(false);

    // 3. Create & run valid Python script
    const goodRes = await fetch(`${base}/api/scripts/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "hello_arg",
        language: "python",
        description: "Verify Python execution & arg forwarding",
        code: "import sys\nprint('HELLO_SCRIPT:' + (sys.argv[1] if len(sys.argv) > 1 else 'none'))\n",
      }),
    });
    expect(goodRes.status).toBe(200);
    const goodJson = (await goodRes.json()) as { ok: boolean; syntaxOk: boolean; verified: boolean };
    expect(goodJson.ok).toBe(true);
    expect(goodJson.syntaxOk).toBe(true);
    expect(goodJson.verified).toBe(true);

    const runRes = await fetch(`${base}/api/scripts/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "hello_arg", args: ["lobo42"] }),
    });
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { ok: boolean; exitCode: number; verified: boolean; stdout: string };
    expect(runJson.ok).toBe(true);
    expect(runJson.exitCode).toBe(0);
    expect(runJson.verified).toBe(true);
    expect(runJson.stdout).toContain("HELLO_SCRIPT:lobo42");

    // 4. Failing script exit code is honestly reported as ok:false, verified:false
    await fetch(`${base}/api/scripts/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "fail_exit",
        language: "python",
        code: "import sys\nsys.exit(3)\n",
      }),
    });
    const failRunRes = await fetch(`${base}/api/scripts/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "fail_exit" }),
    });
    expect(failRunRes.status).toBe(200);
    const failRunJson = (await failRunRes.json()) as { ok: boolean; exitCode: number; verified: boolean };
    expect(failRunJson.ok).toBe(false);
    expect(failRunJson.exitCode).toBe(3);
    expect(failRunJson.verified).toBe(false);

    // 5. Automation host + non-bypassable 2FA check + preApproved2Fa execution
    const hostRes = await fetch(`${base}/api/automations/host`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "auto_sys_check",
        name: "System Inspection",
        plainEnglishSummary: "Inspect processes with 2FA gate",
        triggers: [{ type: "VOICE_PHRASE", voiceShortcut: "sys check", activationPhrases: ["sys check"] }],
        steps: [
          {
            stepId: "s1",
            title: "Inspect system",
            plainEnglishDescription: "Check top running processes",
            requiresTouch2Fa: true,
            payload: {
              type: "DESKTOP_TOOL",
              toolName: "desktop_system_info",
              parameters: {},
              outputVariableKey: "sysOut",
            },
          },
        ],
      }),
    });
    expect(hostRes.status).toBe(200);
    const hostJson = (await hostRes.json()) as { ok: boolean; packageId: string };
    expect(hostJson.ok).toBe(true);
    expect(hostJson.packageId).toBe("auto_sys_check");

    // Without robot connected & without preApproved2Fa -> MUST NOT silently bypass 2FA
    const deniedRunRes = await fetch(`${base}/api/automations/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ automationId: "auto_sys_check", preApproved2Fa: false }),
    });
    expect(deniedRunRes.status).toBe(400);
    const deniedJson = (await deniedRunRes.json()) as { ok: boolean; error?: string };
    expect(deniedJson.ok).toBe(false);
    expect((deniedJson.error || "").toLowerCase()).toMatch(/2fa|hardware|denied|robot/);

    // Unauthenticated preApproved2Fa: true MUST BE REJECTED (no unauthenticated bypass)
    const unauthPreApprovedRes = await fetch(`${base}/api/automations/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ automationId: "auto_sys_check", preApproved2Fa: true }),
    });
    expect(unauthPreApprovedRes.status).toBe(403);
    const unauthPreJson = (await unauthPreApprovedRes.json()) as { ok: boolean; error?: string };
    expect(unauthPreJson.ok).toBe(false);

    // With valid loopback bearer token & preApproved2Fa -> executes mapped tool cleanly
    const approvedRunRes = await fetch(`${base}/api/automations/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.getLoopbackAuthToken()}`,
      },
      body: JSON.stringify({ automationId: "auto_sys_check", preApproved2Fa: true }),
    });
    expect(approvedRunRes.status).toBe(200);
    const approvedJson = (await approvedRunRes.json()) as { ok: boolean; stepsExecuted: number };
    expect(approvedJson.ok).toBe(true);
    expect(approvedJson.stepsExecuted).toBe(1);

    // 6. Async background script job + missingModule detection + honest offline mobile RPC error
    await fetch(`${base}/api/scripts/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "async_echo",
        language: "python",
        code: "import time\nprint('ASYNC_JOB_OK')\n",
      }),
    });
    const asyncStartRes = await fetch(`${base}/api/scripts/run-async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "async_echo" }),
    });
    expect(asyncStartRes.status).toBe(200);
    const asyncStartJson = (await asyncStartRes.json()) as { ok: boolean; jobId: string };
    expect(asyncStartJson.ok).toBe(true);
    expect(asyncStartJson.jobId).toBeTruthy();

    let finalJob: { status: string; stdout: string; exitCode: number | null } | null = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      const jobRes = await fetch(`${base}/api/scripts/jobs?jobId=${encodeURIComponent(asyncStartJson.jobId)}`);
      const jobJson = (await jobRes.json()) as { ok: boolean; job: typeof finalJob };
      if (jobJson.job && jobJson.job.status !== "running") {
        finalJob = jobJson.job;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(finalJob?.status).toBe("completed");
    expect(finalJob?.exitCode).toBe(0);
    expect(finalJob?.stdout).toContain("ASYNC_JOB_OK");

    // 7. Missing Python module detection
    await fetch(`${base}/api/scripts/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "missing_dep",
        language: "python",
        code: "import definitely_not_a_real_pkg_xyz123\n",
      }),
    });
    const depRun = (await (
      await fetch(`${base}/api/scripts/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "missing_dep" }),
      })
    ).json()) as { ok: boolean; missingModule?: string };
    expect(depRun.ok).toBe(false);
    expect(depRun.missingModule).toBe("definitely_not_a_real_pkg_xyz123");

    // 8. Honest /api/mobile/rpc when no Companion phone is connected
    const mobRes = await fetch(`${base}/api/mobile/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method: "mobile_get_notifications" }),
    });
    expect(mobRes.status).toBe(400);
    const mobJson = (await mobRes.json()) as { ok: boolean; error?: string };
    expect(mobJson.ok).toBe(false);
    expect((mobJson.error || "").toLowerCase()).toContain("companion");
  });

  it("enforces CapabilitySandbox path safety, Tier-3 Touch 2FA, and honest error codes on POST /api/tools/execute", async () => {
    const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-sec-scripts-"));
    const automationsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lobo-sec-autos-"));
    tempDirs.push(scriptsDir, automationsDir);

    daemon = new DesktopHarnessDaemon({
      host: "127.0.0.1",
      port: 0,
      bonjourEnabled: false,
      enableTelemetryBroadcasting: false,
      osOptions: { mock: false },
      scriptsDir,
      automationsDir,
    });
    await daemon.start();
    const base = `http://127.0.0.1:${daemon.getBoundPort()}`;

    // 1. Default pairing mode MUST be false unless explicitly opted in
    expect(daemon.server.isPairingAllowedNow()).toBe(false);

    // 2. Drive-relative Windows path (C:secret.txt) MUST be blocked by CapabilitySandbox on /api/tools/execute
    const driveRelRes = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "file_read", params: { path: "C:secret.txt" } }),
    });
    expect(driveRelRes.status).toBe(400);
    const driveRelJson = (await driveRelRes.json()) as { ok: boolean; error?: string };
    expect(driveRelJson.ok).toBe(false);
    expect((driveRelJson.error || "").toLowerCase()).toContain("path");

    // 3. Tier-3 ToolBus tool (file_delete) MUST require Touch 2FA when no robot is connected
    const tier3Res = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "file_delete", params: { targetPath: path.join(scriptsDir, "nope.txt") } }),
    });
    expect(tier3Res.status).toBe(403);
    const tier3Json = (await tier3Res.json()) as { ok: boolean; error?: string };
    expect(tier3Json.ok).toBe(false);
    expect(tier3Json.error).toContain("HARDWARE_2FA_DENIED");

    // 4. Tool returning { ok: false } (e.g. mobile_relay offline) MUST NOT return HTTP 200 { ok: true }
    const toolFailRes = await fetch(`${base}/api/tools/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: "mobile_relay", params: { method: "mobile_get_notifications" } }),
    });
    expect(toolFailRes.status).toBe(400);
    const toolFailJson = (await toolFailRes.json()) as { ok: boolean; error?: string };
    expect(toolFailJson.ok).toBe(false);
    expect((toolFailJson.error || "").toLowerCase()).toContain("companion");
  });
});
