import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { EmotionId } from "@petbot/protocol";
import type { PartnerExecutionResult, StepExecutionRecord } from "./autonomous-partner-agent.js";

export const DEFAULT_HERMES_TIMEOUT_MS = 300_000 as const;

export interface HermesRunnerOptions {
  readonly httpBaseUrl?: string | undefined;
  readonly authToken?: string | undefined;
  readonly pythonBin?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface HermesAiConfig {
  readonly nvidiaApiKey?: string | undefined;
  readonly nvidiaModel?: string | undefined;
  readonly geminiApiKey?: string | undefined;
  readonly openaiApiKey?: string | undefined;
  readonly openrouterApiKey?: string | undefined;
}

function collectAiConfig(overrides?: HermesAiConfig): Record<string, string> {
  const out: Record<string, string> = {};
  const nvidiaKey = (overrides?.nvidiaApiKey ?? process.env["NVIDIA_API_KEY"] ?? "").trim();
  const nvidiaModel = (overrides?.nvidiaModel ?? process.env["NVIDIA_MODEL"] ?? "").trim();
  const geminiKey = (
    overrides?.geminiApiKey ??
    process.env["GEMINI_API_KEY"] ??
    process.env["GOOGLE_API_KEY"] ??
    ""
  ).trim();
  const openaiKey = (overrides?.openaiApiKey ?? process.env["OPENAI_API_KEY"] ?? "").trim();
  const openrouterKey = (overrides?.openrouterApiKey ?? process.env["OPENROUTER_API_KEY"] ?? "").trim();
  if (nvidiaKey) out["nvidiaApiKey"] = nvidiaKey;
  if (nvidiaModel) out["nvidiaModel"] = nvidiaModel;
  if (geminiKey) out["geminiApiKey"] = geminiKey;
  if (openaiKey) out["openaiApiKey"] = openaiKey;
  if (openrouterKey) out["openrouterApiKey"] = openrouterKey;
  return out;
}

function buildPythonEnvOverrides(aiConfig: Record<string, string>): Record<string, string> {
  const extra: Record<string, string> = {};
  if (aiConfig["nvidiaApiKey"]) extra["NVIDIA_API_KEY"] = aiConfig["nvidiaApiKey"];
  if (aiConfig["nvidiaModel"]) extra["NVIDIA_MODEL"] = aiConfig["nvidiaModel"];
  if (aiConfig["geminiApiKey"]) extra["GEMINI_API_KEY"] = aiConfig["geminiApiKey"];
  if (aiConfig["openaiApiKey"]) extra["OPENAI_API_KEY"] = aiConfig["openaiApiKey"];
  if (aiConfig["openrouterApiKey"]) extra["OPENROUTER_API_KEY"] = aiConfig["openrouterApiKey"];
  return extra;
}

export interface HermesRawOutcome {
  readonly ok: boolean;
  readonly final_response: string;
  readonly spoken_reply: string;
  readonly executed_tools?: Array<{
    readonly tool: string;
    readonly ok: boolean;
    readonly snippet?: string;
  }>;
  readonly verification_evidence?: string[];
  readonly error?: string;
  readonly completed?: boolean;
}

function findRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (
      fs.existsSync(path.join(cur, "services", "pc-voice-brain", "hermes_desktop_harness.py")) ||
      fs.existsSync(path.join(cur, "vendor", "hermes-agent", "run_agent.py"))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(here, "../../../..");
}

function resolveDefaultPythonBin(repoRoot: string): string {
  const explicit = (process.env["PETBOT_PYTHON_BIN"] || "").trim();
  if (explicit) return explicit;
  const venvWin = path.join(repoRoot, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(venvWin)) return venvWin;
  const venvPosix = path.join(repoRoot, ".venv", "bin", "python");
  if (fs.existsSync(venvPosix)) return venvPosix;
  return process.platform === "win32" ? "python.exe" : "python3";
}

function mapRawToPartnerResult(
  command: string,
  planId: string,
  startedAt: number,
  raw: HermesRawOutcome
): PartnerExecutionResult {
  const executedTools = Array.isArray(raw.executed_tools) ? raw.executed_tools : [];
  const stepResults: StepExecutionRecord[] = executedTools.map((t, idx) => ({
    stepId: `hermes_${idx + 1}`,
    title: t.tool || `hermes_step_${idx + 1}`,
    success: Boolean(t.ok),
    result: { snippet: t.snippet || "" },
    required2Fa: false,
    durationMs: 0,
    verified: Boolean(t.ok),
    verificationEvidence: t.snippet || undefined,
    ...(t.ok ? {} : { error: t.snippet || "Hermes tool failed" }),
  }));

  const spokenConfirmation = (
    raw.spoken_reply ||
    raw.final_response ||
    raw.error ||
    (raw.ok ? "Done." : "Hermes could not complete that task.")
  ).trim();
  const evidence = Array.isArray(raw.verification_evidence)
    ? raw.verification_evidence
    : stepResults
        .filter((s) => s.verificationEvidence)
        .map((s) => `${s.title}: ${s.verificationEvidence}`);

  return {
    success: Boolean(raw.ok),
    planId,
    goal: command,
    stepsExecuted: stepResults.length,
    totalSteps: Math.max(1, stepResults.length),
    stepResults,
    spokenConfirmation,
    spokenEmotion: raw.ok ? EmotionId.HAPPY : EmotionId.CURIOUS,
    durationMs: Math.max(1, Date.now() - startedAt),
    verified: Boolean(raw.ok && raw.completed !== false),
    verificationEvidence: evidence,
    ...(raw.error ? { error: raw.error } : {}),
  };
}

/**
 * Pure Hermes Agent bridge for LOBO Desktop Harness.
 *
 * Calls the running Python `pc_bridge` daemon (`POST /hermes/execute` on `:8447`)
 * for hot-warmed cloned `vendor/hermes-agent` + `Win32ComputerUseBackend` execution,
 * and falls back cleanly to spawning `.venv/.../hermes_desktop_harness.py` directly
 * when the voice bridge process is not currently running.
 */
export class HermesAgentRunner {
  private readonly explicitHttpBaseUrl: string | undefined;
  private readonly explicitAuthToken: string | undefined;
  private readonly pythonBin: string;
  private readonly scriptPath: string;
  public readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HermesRunnerOptions = {}) {
    const repoRoot = findRepoRoot();
    this.explicitHttpBaseUrl = options.httpBaseUrl?.replace(/\/$/, "");
    this.explicitAuthToken = options.authToken?.trim();
    this.pythonBin = options.pythonBin ?? resolveDefaultPythonBin(repoRoot);
    this.scriptPath =
      options.scriptPath ??
      path.join(repoRoot, "services", "pc-voice-brain", "hermes_desktop_harness.py");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HERMES_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public resolveHttpBaseUrl(): string {
    return (
      this.explicitHttpBaseUrl ??
      (process.env["PETBOT_HERMES_HTTP_URL"] || "http://127.0.0.1:8447")
    ).replace(/\/$/, "");
  }

  private resolveAuthToken(): string {
    return (
      this.explicitAuthToken ??
      (process.env["PETBOT_HERMES_BRIDGE_TOKEN"] || process.env["PC_STT_AUTH_TOKEN"] || "")
    ).trim();
  }

  private buildBridgeHeaders(jsonBody = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (jsonBody) {
      headers["Content-Type"] = "application/json";
    }
    const token = this.resolveAuthToken();
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  public async getHealth(timeoutMs = 2500): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${this.resolveHttpBaseUrl()}/hermes/health`, {
        method: "GET",
        headers: this.buildBridgeHeaders(false),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: true,
          bridgeOnline: false,
          hermesReady: false,
          status: res.status,
          error: `Hermes bridge returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        ...data,
        ok: true,
        bridgeOnline: true,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: true,
        bridgeOnline: false,
        hermesReady: false,
        error: msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async getStatus(timeoutMs = 2500): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${this.resolveHttpBaseUrl()}/hermes/status`, {
        method: "GET",
        headers: this.buildBridgeHeaders(false),
        signal: controller.signal,
      });
      if (res.status === 404) {
        return {
          ok: true,
          bridgeOnline: true,
          active: false,
          recentSteps: [],
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          bridgeOnline: true,
          active: false,
          recentSteps: [],
          status: res.status,
          error: `Hermes status returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        ...data,
        ok: true,
        bridgeOnline: true,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: true,
        bridgeOnline: false,
        active: false,
        recentSteps: [],
        error: msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async cancelActiveTask(
    body: Record<string, unknown> = {},
    timeoutMs = 4000
  ): Promise<Record<string, unknown> & { ok: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchFn(`${this.resolveHttpBaseUrl()}/hermes/cancel`, {
        method: "POST",
        headers: this.buildBridgeHeaders(true),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      if (text.trim()) {
        try {
          const obj = JSON.parse(text);
          if (obj && typeof obj === "object") {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // ignore non-JSON body
        }
      }
      if (!res.ok) {
        return {
          ...parsed,
          ok: false,
          bridgeOnline: true,
          cancelled: false,
          status: res.status,
          error: String(parsed["error"] || `Hermes cancel returned HTTP ${res.status}`),
        };
      }
      return {
        ...parsed,
        ok: parsed["ok"] !== false,
        bridgeOnline: true,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        bridgeOnline: false,
        cancelled: false,
        error: msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async execute(
    command: string,
    abortSignal?: AbortSignal,
    aiConfigOverrides?: HermesAiConfig
  ): Promise<PartnerExecutionResult> {
    const startedAt = Date.now();
    const planId = `hermes_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;
    const aiConfig = collectAiConfig(aiConfigOverrides);

    const httpOutcome = await this.tryExecuteViaHttp(command, abortSignal, aiConfig);
    if (httpOutcome) {
      return mapRawToPartnerResult(command, planId, startedAt, httpOutcome);
    }

    const cliOutcome = await this.executeViaPythonCli(command, abortSignal, aiConfig);
    return mapRawToPartnerResult(command, planId, startedAt, cliOutcome);
  }

  private async tryExecuteViaHttp(
    command: string,
    abortSignal?: AbortSignal,
    aiConfig: Record<string, string> = {}
  ): Promise<HermesRawOutcome | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers = this.buildBridgeHeaders(true);
      const payload =
        Object.keys(aiConfig).length > 0 ? { command, aiConfig } : { command };
      const res = await this.fetchFn(`${this.resolveHttpBaseUrl()}/hermes/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok && res.status === 404) {
        return null;
      }
      const text = await res.text();
      if (!text.trim()) return null;
      const parsed = JSON.parse(text) as HermesRawOutcome;
      if (typeof parsed.ok !== "boolean") return null;
      return parsed;
    } catch {
      // Bridge offline or unreachable -> cleanly fall through to Python CLI harness
      return null;
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async executeViaPythonCli(
    command: string,
    abortSignal?: AbortSignal,
    aiConfig: Record<string, string> = {}
  ): Promise<HermesRawOutcome> {
    if (!fs.existsSync(this.scriptPath)) {
      return {
        ok: false,
        final_response: "Hermes harness script is missing.",
        spoken_reply: "Hermes desktop runtime is not installed.",
        error: `Missing ${this.scriptPath}`,
        completed: false,
      };
    }

    return new Promise<HermesRawOutcome>((resolve) => {
      const child = spawn(this.pythonBin, [this.scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...buildPythonEnvOverrides(aiConfig) },
        windowsHide: true,
      });

      const chunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const finish = (outcome: HermesRawOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        abortSignal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };

      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {}
        finish({
          ok: false,
          final_response: "Cancelled.",
          spoken_reply: "Cancelled.",
          error: "aborted",
          completed: false,
        });
      };

      abortSignal?.addEventListener("abort", onAbort, { once: true });
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
        finish({
          ok: false,
          final_response: "Hermes task timed out.",
          spoken_reply: "That desktop task took too long and timed out.",
          error: "hermes_timeout",
          completed: false,
        });
      }, this.timeoutMs);

      child.stdout?.on("data", (d: Buffer) => chunks.push(d));
      child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

      child.once("error", (err) => {
        finish({
          ok: false,
          final_response: `Could not start Hermes Python runtime: ${err.message}`,
          spoken_reply: "Could not start the Hermes desktop runtime.",
          error: err.message,
          completed: false,
        });
      });

      child.once("close", (code) => {
        const rawOut = Buffer.concat(chunks).toString("utf-8").trim();
        const lines = rawOut.split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]!;
          if (line.startsWith("{")) {
            try {
              const parsed = JSON.parse(line) as HermesRawOutcome;
              if (typeof parsed.ok === "boolean") {
                finish(parsed);
                return;
              }
            } catch {}
          }
        }
        const errTail = Buffer.concat(errChunks).toString("utf-8").trim().slice(-240);
        finish({
          ok: false,
          final_response: errTail || `Hermes exited with code ${code ?? -1}`,
          spoken_reply: "Hermes could not complete that desktop task.",
          error: errTail || `exit_${code ?? -1}`,
          completed: false,
        });
      });

      try {
        child.stdin?.write(JSON.stringify({ command }) + "\n");
        child.stdin?.end();
      } catch {}
    });
  }
}
