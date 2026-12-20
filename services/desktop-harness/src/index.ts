import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_HARNESS_PORT, DesktopHarnessDaemon, type DaemonOptions } from "./daemon.js";
import { resolveMonorepoStorageDir } from "./scripts/script-manager.js";

function loadMonorepoSecretEnv(): void {
  const allowed = new Set([
    "LLM_PROVIDER",
    "NVIDIA_API_KEY",
    "NVIDIA_MODEL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_MODEL",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "PETBOT_DEVICE_SHARED_SECRET_HEX",
    "LOBO_PYTHON_EXE",
    "OLLAMA_HOST",
    "OLLAMA_MODEL",
  ]);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../.env"),
    path.resolve(process.cwd(), ".env"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    try {
      const lines = fs.readFileSync(envPath, "utf-8").split(/\r?\n/);
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (allowed.has(key) && !process.env[key]) {
          process.env[key] = val;
        }
      }
      break;
    } catch {
      // ignore env read failures
    }
  }
}

export * from "./auth-rbac.js";
export * from "./security/crypto-vault.js";
export * from "./transport/harness-server.js";
export * from "./telemetry/system-telemetry.js";
export * from "./os/index.js";
export * from "./sandbox/index.js";
export * from "./workflows/index.js";
export * from "./integrations/oss-loader.js";
export * from "./partner/headless-tool-bus.js";
export * from "./partner/robot-live-hud-bridge.js";
export * from "./partner/autonomous-partner-agent.js";
export * from "./automations/index.js";
export * from "./scripts/script-manager.js";
export * from "./harness.js";
export * from "./daemon.js";

/**
 * Factory helper to spin up an isolated, configured Desktop Harness instance.
 * Ideal for unit, integration, and CI tests running on ephemeral ports.
 */
export async function createDesktopHarnessInstance(
  config?: DaemonOptions
): Promise<DesktopHarnessDaemon> {
  const daemon = new DesktopHarnessDaemon(config);
  await daemon.start();
  return daemon;
}

// Auto-run daemon if launched directly via CLI / tsx
const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (pathToFileURL(process.argv[1]).href === import.meta.url ||
    process.argv[1].endsWith("index.ts") ||
    process.argv[1].endsWith("index.js"));

if (isDirectEntry) {
  loadMonorepoSecretEnv();
  const args = process.argv.slice(2);
  const parsePort = (raw: string | undefined): number | undefined => {
    if (!raw || !raw.trim()) return undefined;
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  let port =
    parsePort(process.env["HARNESS_PORT"]) ??
    DEFAULT_HARNESS_PORT;
  let host = process.env["HARNESS_HOST"]?.trim() || undefined;
  let bonjourEnabled = process.env["HARNESS_NO_BONJOUR"] === "1" ? false : undefined;
  let enableTelemetryBroadcasting = process.env["HARNESS_NO_TELEMETRY"] === "1" ? false : undefined;
  let allowPairingMode = process.env["HARNESS_ALLOW_PAIRING"] === "1";
  let allowLoopbackAutoPair = process.env["HARNESS_ALLOW_LOOPBACK_AUTOPAIR"] === "1";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) {
      const cliPort = parsePort(args[i + 1]);
      if (cliPort !== undefined) {
        port = cliPort;
      }
      i++;
    } else if (args[i] === "--host" && args[i + 1]) {
      host = args[i + 1]!;
      i++;
    } else if (args[i] === "--no-bonjour") {
      bonjourEnabled = false;
    } else if (args[i] === "--no-telemetry") {
      enableTelemetryBroadcasting = false;
    } else if (args[i] === "--allow-pairing") {
      allowPairingMode = true;
    } else if (args[i] === "--allow-loopback-autopair") {
      allowLoopbackAutoPair = true;
    } else if (args[i] === "--no-loopback-autopair") {
      allowLoopbackAutoPair = false;
    }
  }

  const scriptsDir = resolveMonorepoStorageDir("scripts");
  const automationsDir = resolveMonorepoStorageDir("automations");

  const daemon = new DesktopHarnessDaemon({
    port,
    ...(host ? { host } : {}),
    ...(bonjourEnabled !== undefined ? { bonjourEnabled } : {}),
    ...(enableTelemetryBroadcasting !== undefined ? { enableTelemetryBroadcasting } : {}),
    scriptsDir,
    automationsDir,
    allowPairingMode,
    allowLoopbackAutoPair,
  });

  daemon
    .start()
    .then(() => {
      console.log(
        `[DesktopHarness] Daemon running on port ${daemon.getBoundPort()} (scripts=${scriptsDir}, automations=${automationsDir}). Press Ctrl+C to terminate.`
      );
    })
    .catch((err) => {
      console.error("[DesktopHarness] Fatal error starting daemon:", err);
      process.exit(1);
    });

  const shutdown = async () => {
    console.log("\n[DesktopHarness] Shutting down cleanly...");
    await daemon.stop();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
