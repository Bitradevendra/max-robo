import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { EmotionId } from "@petbot/protocol";
import type { PartnerExecutionResult, StepExecutionRecord } from "./autonomous-partner-agent.js";

export interface HermesRunnerOptions {
  readonly httpBaseUrl?: string | undefined;
  readonly authToken?: string | undefined;
  readonly pythonBin?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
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
  private readonly httpBaseUrl: string;
  private readonly authToken: string;
  private readonly pythonBin: string;
  private readonly scriptPath: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HermesRunnerOptions = {}) {
    const repoRoot = findRepoRoot();
    this.httpBaseUrl = (
      options.httpBaseUrl ??
      process.env["PETBOT_HERMES_HTTP_URL"] ??
      "http://127.0.0.1:8447"
    ).replace(/\/$/, "");
    this.authToken = (
      options.authToken ??
      process.env["PETBOT_HERMES_BRIDGE_TOKEN"] ??
      process.env["PC_STT_AUTH_TOKEN"] ??
      ""
    ).trim();
    this.pythonBin = options.pythonBin ?? resolveDefaultPythonBin(repoRoot);
    this.scriptPath =
      options.scriptPath ??
      path.join(repoRoot, "services", "pc-voice-brain", "hermes_desktop_harness.py");
    this.timeoutMs = options.timeoutMs ?? 75_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async execute(
    command: string,
    abortSignal?: AbortSignal
  ): Promise<PartnerExecutionResult> {
    const startedAt = Date.now();
    const planId = `hermes_${startedAt}_${Math.random().toString(36).slice(2, 7)}`;

    const httpOutcome = await this.tryExecuteViaHttp(command, abortSignal);
    if (httpOutcome) {
      return mapRawToPartnerResult(command, planId, startedAt, httpOutcome);
    }

    const cliOutcome = await this.executeViaPythonCli(command, abortSignal);
    return mapRawToPartnerResult(command, planId, startedAt, cliOutcome);
  }

  private async tryExecuteViaHttp(
    command: string,
    abortSignal?: AbortSignal
  ): Promise<HermesRawOutcome | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 75_000));
    const onAbort = () => controller.abort();
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.authToken) {
        headers["Authorization"] = `Bearer ${this.authToken}`;
      }
      const res = await this.fetchFn(`${this.httpBaseUrl}/hermes/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command }),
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
    abortSignal?: AbortSignal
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
        env: { ...process.env },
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
