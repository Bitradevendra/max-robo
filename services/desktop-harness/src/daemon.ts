import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { CryptoVault, type CryptoVaultOptions } from "./security/crypto-vault.js";
import { HarnessServer, type HarnessServerOptions } from "./transport/harness-server.js";
import { TelemetryMonitor, type TelemetrySnapshot } from "./os/telemetry-monitor.js";
import { createOSAdapter, type OSAutomationAdapter, type OSAdapterOptions } from "./os/os-adapters.js";
import { AuditLogger, CapabilitySandbox, isShutdownOrDeleteAction } from "./sandbox/index.js";
import {
  AuthRbacManager,
  SlidingWindowRateLimiter,
  VALID_USER_ROLES,
  hasRole,
  type UserRole,
} from "./auth-rbac.js";
import { WorkflowEngine } from "./workflows/index.js";
import { HostedAutomationPackageSchema } from "@petbot/widget-schema";
import { OssAgentEcosystemLoader, type OssLoaderOptions } from "./integrations/oss-loader.js";
import { HeadlessPartnerToolBus } from "./partner/headless-tool-bus.js";
import { RobotLiveHudBridge } from "./partner/robot-live-hud-bridge.js";
import { AutomationHostEngine } from "./automations/automation-host-engine.js";
import { AutonomousPartnerAgent } from "./partner/autonomous-partner-agent.js";
import { ScriptManager } from "./scripts/script-manager.js";

export const DEFAULT_HARNESS_PORT = 8788 as const;
const execFileAsync = promisify(execFile);

const COMPANION_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function resolveDefaultCompanionDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(cur, "apps", "companion", "dist");
    if (fs.existsSync(path.join(candidate, "index.html")) || fs.existsSync(path.join(cur, "apps", "companion", "package.json"))) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(here, "../../../apps/companion/dist");
}

function truncateRpcError(msg: string): string {
  return msg.length > 256 ? `${msg.slice(0, 253)}...` : msg;
}

// Compatibility export only. NVIDIA credentials must be supplied explicitly.
export const DEFAULT_NVIDIA_API_KEY = "";
const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";

// Strictly locked to "Hey Max" and common phonetic ASR transcriptions of "Hey Max"
const DAEMON_WAKE_ALIASES = [
  "hey max",
  "hey maks",
  "hey macs",
  "hey macks",
  "hey mac",
  "hey marx",
  "hay max",
  "a max",
];

const DAEMON_STOP_COMMANDS = new Set([
  "stop",
  "stop speaking",
  "stop talking",
  "shut up",
  "quiet",
  "be quiet",
  "cancel",
  "never mind",
  "nevermind",
  "pause",
]);

function normalizeDaemonWakeText(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/\b(?:hey|hay|he|ei)\s*,?\s*(?:max|maks|macs|macks|mac|marx)\b|\ba\s+max\b/g, "hey max")
    .replace(/[^\w\s']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchDaemonWake(
  transcript: string,
  conversationActive: boolean
): { matched: boolean; isStop: boolean; wakeOnly: boolean; commandText: string } {
  const norm = normalizeDaemonWakeText(transcript);
  if (!norm || norm.length <= 1) {
    return { matched: false, isStop: false, wakeOnly: false, commandText: "" };
  }
  if (DAEMON_STOP_COMMANDS.has(norm)) {
    return { matched: true, isStop: true, wakeOnly: false, commandText: norm };
  }
  for (const wake of [...DAEMON_WAKE_ALIASES].sort((a, b) => b.length - a.length)) {
    if (norm === wake) {
      return { matched: true, isStop: false, wakeOnly: true, commandText: "" };
    }
    if (norm.startsWith(wake + " ")) {
      const rest = norm.slice(wake.length + 1).trim();
      if (DAEMON_STOP_COMMANDS.has(rest)) {
        return { matched: true, isStop: true, wakeOnly: false, commandText: rest };
      }
      return { matched: true, isStop: false, wakeOnly: rest.length === 0, commandText: rest };
    }
  }
  if (conversationActive) {
    return { matched: true, isStop: false, wakeOnly: false, commandText: norm };
  }
  return { matched: false, isStop: false, wakeOnly: false, commandText: "" };
}

export interface DaemonOptions {
  port?: number;
  host?: string;
  vaultOptions?: CryptoVaultOptions;
  osOptions?: OSAdapterOptions;
  ossOptions?: OssLoaderOptions;
  auditLogFilePath?: string;
  workflowsFilePath?: string;
  scriptsDir?: string;
  automationsDir?: string;
  approvedWorkflows?: string[];
  allowPairingMode?: boolean;
  allowLoopbackAutoPair?: boolean;
  pairingToken?: string;
  loopbackAuthToken?: string;
  companionDistDir?: string;
  bonjourEnabled?: boolean;
  enableTelemetryBroadcasting?: boolean;
  telemetryIntervalMs?: number;
  ownerUsername?: string;
  ownerPasswordHash?: string;
  authTokenSecret?: string;
  httpRateLimitMax?: number;
  httpRateLimitWindowMs?: number;
  logger?: pino.Logger;
}

/**
 * Desktop Harness Daemon: Coordinates cryptographic key vault, Bonjour discovery,
 * WebSocket server, OS automation adapter, sandbox & 2FA gate, workflow engine,
 * headless partner tool bus, and real-time PC telemetry / HUD streaming.
 */
export class DesktopHarnessDaemon {
  public readonly vault: CryptoVault;
  public readonly auth: AuthRbacManager;
  public readonly server: HarnessServer;
  public readonly osAdapter: OSAutomationAdapter;
  public readonly auditLogger: AuditLogger;
  public readonly sandbox: CapabilitySandbox;
  public readonly workflowEngine: WorkflowEngine;
  public readonly telemetryMonitor: TelemetryMonitor;
  public readonly ossLoader: OssAgentEcosystemLoader;
  public readonly toolBus: HeadlessPartnerToolBus;
  public readonly scriptManager: ScriptManager;
  public readonly hudBridge: RobotLiveHudBridge;
  public readonly automationEngine: AutomationHostEngine;
  public readonly partnerAgent: AutonomousPartnerAgent;
  private readonly logger: pino.Logger;
  private readonly enableTelemetryBroadcasting: boolean;
  private readonly loopbackAuthToken: string;
  private readonly httpRateLimiter: SlidingWindowRateLimiter;
  private readonly loginRateLimiter: SlidingWindowRateLimiter;
  private readonly companionDistDir: string;
  private cachedWeather: {
    temperatureC: number;
    condition: string;
    city: string;
    humidityPct: number;
    fetchedAtMs: number;
  } | null = null;

  constructor(options?: DaemonOptions) {
    this.logger =
      options?.logger ??
      pino({
        name: "petbot-daemon",
        level: process.env["LOG_LEVEL"] ?? "info",
      });

    this.vault = new CryptoVault(options?.vaultOptions);
    this.auth = new AuthRbacManager({
      baseDir: this.vault.getBaseDir(),
      ...(options?.ownerUsername !== undefined ? { ownerUsername: options.ownerUsername } : {}),
      ...(options?.ownerPasswordHash !== undefined ? { ownerPasswordHash: options.ownerPasswordHash } : {}),
      ...(options?.authTokenSecret !== undefined ? { tokenSecret: options.authTokenSecret } : {}),
    });
    const httpLimitMax =
      options?.httpRateLimitMax ??
      (Number.parseInt(process.env["PETBOT_HTTP_RATE_LIMIT_MAX"] ?? "", 10) || 120);
    const httpLimitWindowMs =
      options?.httpRateLimitWindowMs ??
      (Number.parseInt(process.env["PETBOT_HTTP_RATE_LIMIT_WINDOW_MS"] ?? "", 10) || 10_000);
    this.httpRateLimiter = new SlidingWindowRateLimiter(httpLimitMax, httpLimitWindowMs);
    this.loginRateLimiter = new SlidingWindowRateLimiter(
      Math.min(15, httpLimitMax),
      60_000
    );
    this.osAdapter = createOSAdapter(options?.osOptions);
    this.companionDistDir = options?.companionDistDir
      ? path.resolve(options.companionDistDir)
      : resolveDefaultCompanionDistDir();
    this.loopbackAuthToken =
      options?.loopbackAuthToken?.trim() ||
      process.env["PETBOT_LOOPBACK_TOKEN"]?.trim() ||
      crypto.randomBytes(24).toString("hex");
    try {
      const tokenPath = path.join(this.vault.getBaseDir(), "loopback-token");
      fs.writeFileSync(tokenPath, this.loopbackAuthToken, { encoding: "utf-8", mode: 0o600 });
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // Windows chmod fallback
      }
    } catch {
      // Ignore if vault dir is read-only
    }

    const serverOptions: HarnessServerOptions = {
      port: options?.port ?? DEFAULT_HARNESS_PORT,
      host: options?.host ?? "0.0.0.0",
      cryptoVault: this.vault,
      allowPairingMode: options?.allowPairingMode ?? false,
      allowLoopbackAutoPair: options?.allowLoopbackAutoPair ?? false,
      ...(options?.pairingToken !== undefined ? { pairingToken: options.pairingToken } : {}),
      bonjourEnabled: options?.bonjourEnabled ?? true,
      logger: this.logger,
      onHttpRequest: (req, res) => this.handleLoopbackHttpApi(req, res),
    };
    this.server = new HarnessServer(serverOptions);

    this.auditLogger = new AuditLogger({
      ...(options?.auditLogFilePath !== undefined ? { logFilePath: options.auditLogFilePath } : {}),
      server: this.server,
      logger: this.logger,
    });

    this.sandbox = new CapabilitySandbox({
      osAdapter: this.osAdapter,
      auditLogger: this.auditLogger,
      server: this.server,
      logger: this.logger,
      ...(options?.approvedWorkflows !== undefined ? { approvedWorkflows: options.approvedWorkflows } : {}),
    });

    this.enableTelemetryBroadcasting = options?.enableTelemetryBroadcasting ?? true;
    this.telemetryMonitor = new TelemetryMonitor({
      pollingIntervalMs: options?.telemetryIntervalMs ?? 1000,
      server: this.server,
      logger: this.logger,
      ...(options?.osOptions?.mock !== undefined ? { mock: options.osOptions.mock } : {}),
    });

    this.workflowEngine = new WorkflowEngine({
      sandbox: this.sandbox,
      auditLogger: this.auditLogger,
      server: this.server,
      telemetryMonitor: this.telemetryMonitor,
      ...(options?.workflowsFilePath !== undefined ? { workflowsFilePath: options.workflowsFilePath } : {}),
      logger: this.logger,
    });

    // Initialize headless open-source agent tools, managed script studio, and live robot HUD streaming
    this.ossLoader = new OssAgentEcosystemLoader(options?.ossOptions);
    this.scriptManager = new ScriptManager({
      ...(options?.scriptsDir !== undefined ? { scriptsDir: options.scriptsDir } : {}),
      logger: this.logger,
    });
    this.toolBus = new HeadlessPartnerToolBus(
      this.ossLoader,
      this.osAdapter,
      this.server,
      this.logger,
      this.scriptManager,
      this.sandbox
    );
    this.hudBridge = new RobotLiveHudBridge({
      server: this.server,
      toolBus: this.toolBus,
      logger: this.logger,
    });
    this.automationEngine = new AutomationHostEngine({
      ...(options?.automationsDir !== undefined ? { storageDir: options.automationsDir } : {}),
      toolBus: this.toolBus,
      hudBridge: this.hudBridge,
      server: this.server,
      osAdapter: this.osAdapter,
      telemetryMonitor: this.telemetryMonitor,
      logger: this.logger,
    });
    this.partnerAgent = new AutonomousPartnerAgent({
      toolBus: this.toolBus,
      hudBridge: this.hudBridge,
      server: this.server,
      osAdapter: this.osAdapter,
      telemetryMonitor: this.telemetryMonitor,
      logger: this.logger,
    });

    // Wire physical robot single-tap media control to OS automation adapter
    this.server.on("mediaControl", async ({ action }) => {
      this.logger.info({ action }, "[Daemon] Executing media control from robot physical touch");
      try {
        await this.osAdapter.mediaControl("PLAY_PAUSE");
      } catch (err) {
        this.logger.error({ err }, "[Daemon] Failed to execute media control");
      }
    });

    // Route incoming RPC actions from robot/companions through WorkflowEngine and CapabilitySandbox
    this.server.on("rpcRequest", async ({ req, session, reply }) => {
      const callerDeviceId = session?.device?.deviceId ?? session?.id ?? "unknown-device";
      const actorUser = session?.actorUser ?? callerDeviceId;
      const actorRole: UserRole | undefined =
        session?.accessRole ??
        (session?.role === "OWNER"
          ? "owner"
          : session?.role === "ADMIN"
            ? "admin"
            : undefined);
      this.logger.info(
        { method: req.method, callId: req.callId, callerDeviceId, actorRole },
        "[Daemon] Handling RPC request"
      );

      try {
        if (req.method === "trigger_workflow" || req.method === "run_automation") {
          const requestedId = String(req.params["workflowId"] ?? req.params["automationId"] ?? "");
          const scriptName = String(req.params["scriptName"] ?? req.params["name"] ?? requestedId);
          const wfList = this.workflowEngine.listWorkflows();
          const matchedWf =
            wfList.find((w) => w.id === requestedId) ??
            wfList.find((w) => scriptName && w.name.toLowerCase().includes(scriptName.toLowerCase()));

          if (matchedWf) {
            const wfResult = await this.workflowEngine.executeWorkflow(matchedWf.id, {
              sourceDeviceId: callerDeviceId,
            });
            reply({
              callId: req.callId,
              success: wfResult.success,
              result: wfResult as unknown as Record<string, unknown>,
              ...(wfResult.error ? { error: wfResult.error } : {}),
            });
            return;
          }

          // Fallback: execute via AutonomousPartnerAgent for open-ended automation scripts
          const execRes = await this.partnerAgent.planAndExecute(scriptName || "Execute automation");
          reply({
            callId: req.callId,
            success: execRes.success,
            result: {
              planId: execRes.planId,
              goal: execRes.goal,
              stepsExecuted: execRes.stepsExecuted,
              totalSteps: execRes.totalSteps,
              spokenConfirmation: execRes.spokenConfirmation,
            },
          });
          return;
        }

        if (req.method === "list_workflows") {
          reply({
            callId: req.callId,
            success: true,
            result: { workflows: this.workflowEngine.listWorkflows() },
          });
          return;
        }

        // --- Partner Tools & Live HUD RPC Endpoints ---
        if (req.method === "list_partner_tools") {
          reply({
            callId: req.callId,
            success: true,
            result: { tools: this.toolBus.listTools() },
          });
          return;
        }

        if (req.method === "execute_partner_tool") {
          const toolName = String(req.params["toolName"] ?? "");
          const toolParams = (req.params["params"] as Record<string, any>) ?? {};
          const useHud = Boolean(req.params["useHud"]);
          const taskName = String(req.params["taskName"] ?? toolName);

          const toolDef = this.toolBus.getTool(toolName);
          if (!toolDef) {
            reply({
              callId: req.callId,
              success: false,
              error: `Tool "${toolName}" is not registered in HeadlessPartnerToolBus.`,
            });
            return;
          }

          const sandboxCheck = await this.sandbox.validateToolCall(
            toolName,
            toolParams,
            toolDef.riskTier,
            callerDeviceId,
            { skipTouch2Fa: useHud, callId: req.callId, actorUser, actorRole }
          );
          if (!sandboxCheck.ok) {
            reply({
              callId: req.callId,
              success: false,
              error: sandboxCheck.error ?? "Blocked by CapabilitySandbox",
            });
            return;
          }

          let output: any;
          if (useHud) {
            const hudRes = await this.hudBridge.executeSteps(taskName, [
              {
                name: toolDef.name,
                description: toolDef.description,
                riskTier: toolDef.riskTier,
                execute: async () =>
                  this.toolBus.executeTool(toolName, toolParams, {
                    callerDeviceId,
                    skipTouch2Fa: true,
                    callId: req.callId,
                  }),
              },
            ]);
            if (!hudRes.success) {
              throw new Error(hudRes.error ?? `Failed to execute tool "${toolName}".`);
            }
            output = hudRes.stepResults[0]?.result;
          } else {
            output = await this.toolBus.executeTool(toolName, toolParams, {
              callerDeviceId,
              skipTouch2Fa: true,
              callId: req.callId,
            });
          }

          reply(this.buildToolRpcReply(req.callId, output));
          return;
        }

        if (req.method === "execute_hud_task") {
          const taskDef = req.params as any;
          const hudRes = await this.hudBridge.executeTaskWithHud(taskDef);
          reply({
            callId: req.callId,
            success: hudRes.success,
            result: hudRes as unknown as Record<string, any>,
            ...(hudRes.error ? { error: hudRes.error } : {}),
          });
          return;
        }

        // --- Autonomous Partner Agent & Voice Relay RPC Endpoints ---
        if (req.method === "voice_text_turn") {
          const command = String(req.params["command"] ?? "");
          const turnRes = await this.handleVoiceTextTurn(command);
          reply({
            callId: req.callId,
            success: turnRes.success,
            result: turnRes as unknown as Record<string, any>,
            ...(turnRes.error ? { error: turnRes.error } : {}),
          });
          return;
        }

        if (req.method === "voice_audio_turn") {
          const wavBase64 = String(req.params["wavBase64"] ?? "");
          const conversationActive = Boolean(req.params["conversationActive"]);
          const audioRes = await this.handleVoiceAudioTurn(wavBase64, conversationActive);
          reply({
            callId: req.callId,
            success: audioRes.success,
            result: audioRes as unknown as Record<string, any>,
            ...(audioRes.error ? { error: audioRes.error } : {}),
          });
          return;
        }

        if (req.method === "partner_agent_execute") {
          const command = String(req.params["command"] ?? "");
          const execRes = await this.partnerAgent.planAndExecute(command);
          const sanitizedResult = {
            success: execRes.success,
            planId: execRes.planId,
            goal: execRes.goal,
            stepsExecuted: execRes.stepsExecuted,
            totalSteps: execRes.totalSteps,
            spokenConfirmation: execRes.spokenConfirmation,
            spokenEmotion: execRes.spokenEmotion,
            audioFramesCount: execRes.audioDownlinkFrames?.length ?? 0,
            durationMs: execRes.durationMs,
            verified: execRes.verified === true,
            verificationEvidence: execRes.verificationEvidence ?? [],
            stepResults: execRes.stepResults,
          };
          reply({
            callId: req.callId,
            success: execRes.success,
            result: sanitizedResult as unknown as Record<string, any>,
            ...(execRes.error ? { error: execRes.error } : {}),
          });
          return;
        }

        if (req.method === "partner_agent_context") {
          const ctx = await this.partnerAgent.gatherLiveContext();
          reply({
            callId: req.callId,
            success: true,
            result: ctx as unknown as Record<string, any>,
          });
          return;
        }

        if (req.method === "sync_ai_settings") {
          const applied = this.applyAiSettings(req.params ?? {});
          reply({
            callId: req.callId,
            success: true,
            result: { synced: true, ...applied },
          });
          return;
        }

        if (req.method === "hermes_status") {
          const statusRes = await this.partnerAgent.getHermesRunner().getStatus();
          reply({
            callId: req.callId,
            success: statusRes["ok"] !== false,
            result: statusRes,
            ...(statusRes["ok"] === false && statusRes["error"]
              ? { error: truncateRpcError(String(statusRes["error"])) }
              : {}),
          });
          return;
        }

        if (req.method === "hermes_cancel") {
          const cancelRes = await this.partnerAgent.getHermesRunner().cancelActiveTask(req.params ?? {});
          reply({
            callId: req.callId,
            success: cancelRes.ok,
            result: cancelRes,
            ...(!cancelRes.ok
              ? { error: truncateRpcError(String(cancelRes["error"] || "Hermes bridge offline")) }
              : {}),
          });
          return;
        }

        // Direct tool execution fallback if tool is registered on HeadlessPartnerToolBus
        const matchedTool = this.toolBus.getTool(req.method);
        if (matchedTool) {
          const sandboxCheck = await this.sandbox.validateToolCall(
            req.method,
            req.params,
            matchedTool.riskTier,
            callerDeviceId,
            { callId: req.callId, actorUser, actorRole }
          );
          if (!sandboxCheck.ok) {
            reply({
              callId: req.callId,
              success: false,
              error: sandboxCheck.error ?? "Blocked by CapabilitySandbox",
            });
            return;
          }
          const output = await this.toolBus.executeTool(req.method, req.params, {
            callerDeviceId,
            skipTouch2Fa: true,
            callId: req.callId,
          });
          reply(this.buildToolRpcReply(req.callId, output));
          return;
        }

        if (this.workflowEngine.hasWorkflowForRobotAction(req.method)) {
          const wfResults = await this.workflowEngine.handleRobotAction(req.method, callerDeviceId);
          const lastRes = wfResults[wfResults.length - 1];
          reply({
            callId: req.callId,
            success: lastRes?.success === true,
            result: { workflowResults: wfResults },
            ...(!lastRes
              ? { error: "Workflow produced no execution result." }
              : lastRes.success || !lastRes.error
                ? {}
                : { error: lastRes.error }),
          });
          return;
        }

        if (
          req.method === "automation_simulate_dry_run" ||
          req.method === "automation_host_on_robot" ||
          req.method === "automation_list_hosted" ||
          req.method === "automation_delete_hosted" ||
          req.method === "trigger_automation"
        ) {
          // Handled exclusively by AutomationHostEngine's rpcRequest listener (prevents duplicate error response).
          return;
        }

        const response = await this.sandbox.executeSandboxedAction(
          {
            callId: req.callId,
            actionId: req.method,
            method: req.method,
            params: req.params,
          },
          callerDeviceId,
          { actorUser, actorRole }
        );

        reply({
          callId: response.callId,
          success: response.success,
          ...(response.result !== undefined ? { result: response.result } : {}),
          ...(response.error !== undefined ? { error: response.error } : {}),
        });
      } catch (err: unknown) {
        const error = err as Error;
        const msg =
          error.message.length > 256 ? `${error.message.slice(0, 253)}...` : error.message;
        reply({
          callId: req.callId,
          success: false,
          error: msg,
        });
      }
    });
  }

  /**
   * Build an honest WS RPC reply for ToolBus execution so tool-level failures
   * (`ok: false`, `success: false`, or non-zero `exitCode`) never masquerade as `success: true`.
   */
  private buildToolRpcReply(
    callId: string,
    output: unknown
  ): {
    callId: string;
    success: boolean;
    result: { output: unknown };
    error?: string;
  } {
    const outObj =
      output && typeof output === "object" ? (output as Record<string, unknown>) : null;
    const failed = Boolean(
      outObj &&
        (outObj["ok"] === false ||
          outObj["success"] === false ||
          (typeof outObj["exitCode"] === "number" && outObj["exitCode"] !== 0))
    );

    if (failed && outObj) {
      const rawErr = String(
        outObj["error"] || outObj["stderr"] || outObj["detail"] || "Tool execution failed"
      );
      // HarnessRpcResSchema caps `error` at 256 chars; truncate cleanly to avoid Zod encoding failure.
      const error = rawErr.length > 256 ? `${rawErr.slice(0, 253)}...` : rawErr;
      return {
        callId,
        success: false,
        result: { output },
        error,
      };
    }

    return {
      callId,
      success: true,
      result: { output },
    };
  }

  private applyAiSettings(body: Record<string, unknown>): {
    nvidiaKeyConfigured: boolean;
    nvidiaModel: string;
    geminiKeyConfigured: boolean;
  } {
    if (typeof body["nvidiaApiKey"] === "string") {
      process.env["NVIDIA_API_KEY"] = body["nvidiaApiKey"].trim();
    }
    if (typeof body["nvidiaModel"] === "string" && body["nvidiaModel"].trim()) {
      process.env["NVIDIA_MODEL"] = body["nvidiaModel"].trim();
    }
    if (typeof body["geminiApiKey"] === "string") {
      process.env["GEMINI_API_KEY"] = body["geminiApiKey"].trim();
    }
    if (typeof body["openaiApiKey"] === "string") {
      process.env["OPENAI_API_KEY"] = body["openaiApiKey"].trim();
    }
    if (typeof body["openrouterApiKey"] === "string") {
      process.env["OPENROUTER_API_KEY"] = body["openrouterApiKey"].trim();
    }
    return {
      nvidiaKeyConfigured: Boolean((process.env["NVIDIA_API_KEY"] ?? DEFAULT_NVIDIA_API_KEY).trim()),
      nvidiaModel: (process.env["NVIDIA_MODEL"] || "nvidia/nemotron-3-ultra-550b-a55b").trim(),
      geminiKeyConfigured: Boolean((process.env["GEMINI_API_KEY"] || "").trim()),
    };
  }

  public async start(): Promise<void> {
    const identity = this.vault.getIdentity();
    this.logger.info(
      {
        deviceId: identity.deviceId,
        publicKey: identity.ed25519PublicKeyHex,
        port: this.server.port,
        platform: this.osAdapter.platform,
        mockMode: this.osAdapter.isMock,
      },
      "[Daemon] Starting PetBot Desktop Harness Daemon"
    );

    await this.server.start();

    if (this.enableTelemetryBroadcasting) {
      this.telemetryMonitor.start();
    }
  }

  public async stop(): Promise<void> {
    this.automationEngine.destroy();
    this.telemetryMonitor.stop();
    await this.ossLoader.dispose();
    await this.server.stop();
    this.logger.info("[Daemon] Desktop Harness Daemon stopped");
  }

  public getBoundPort(): number {
    return this.server.getBoundPort();
  }

  private async getLiveWeatherSnapshot(): Promise<{
    temperatureC: number;
    condition: string;
    city: string;
    humidityPct: number;
    fetchedAtMs: number;
  }> {
    const now = Date.now();
    if (this.cachedWeather && now - this.cachedWeather.fetchedAtMs < 10 * 60 * 1000) {
      return this.cachedWeather;
    }
    if (this.osAdapter.isMock) {
      this.cachedWeather = {
        temperatureC: 24,
        condition: "clear",
        city: "Local",
        humidityPct: 52,
        fetchedAtMs: now,
      };
      return this.cachedWeather;
    }
    try {
      const geoRes = await fetch("https://ipapi.co/json/", {
        signal: AbortSignal.timeout(2500),
      });
      let lat = 28.6139;
      let lon = 77.209;
      let city = "Home";
      if (geoRes.ok) {
        const geo = (await geoRes.json()) as any;
        if (typeof geo?.latitude === "number" && typeof geo?.longitude === "number") {
          lat = geo.latitude;
          lon = geo.longitude;
        }
        if (typeof geo?.city === "string" && geo.city.trim()) {
          city = geo.city.trim().slice(0, 32);
        }
      }
      const wxRes = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (wxRes.ok) {
        const wx = (await wxRes.json()) as any;
        const cur = wx?.current;
        const tempC = Math.round(Number(cur?.temperature_2m ?? 24));
        const hum = Math.round(Number(cur?.relative_humidity_2m ?? 50));
        const code = Number(cur?.weather_code ?? 0);
        const condition =
          code === 0
            ? "sunny"
            : code <= 3
              ? "partly_cloudy"
              : code >= 95
                ? "storm"
                : code >= 51
                  ? "rain"
                  : code >= 45
                    ? "cloudy"
                    : "sunny";
        this.cachedWeather = {
          temperatureC: Number.isFinite(tempC) ? tempC : 24,
          condition,
          city,
          humidityPct: Number.isFinite(hum) ? hum : 50,
          fetchedAtMs: now,
        };
        return this.cachedWeather;
      }
    } catch {
      // Fall back to cached or default snapshot if offline
    }
    if (this.cachedWeather) return this.cachedWeather;
    return {
      temperatureC: 24,
      condition: "sunny",
      city: "Local",
      humidityPct: 50,
      fetchedAtMs: now,
    };
  }

  public getLoopbackAuthToken(): string {
    return this.loopbackAuthToken;
  }

  private hasValidLoopbackBearer(req: http.IncomingMessage): boolean {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    if (!authHeader.startsWith("Bearer ")) return false;
    const provided = authHeader.slice(7).trim();
    if (!provided) return false;
    const a = Buffer.from(provided, "utf-8");
    const b = Buffer.from(this.loopbackAuthToken, "utf-8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  public getPartnerAgent(): AutonomousPartnerAgent {
    return this.partnerAgent;
  }

  private isLoopbackAddress(addr: string | undefined): boolean {
    if (!addr) return false;
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  }

  private async readJsonBody(req: http.IncomingMessage, maxBytes = 262144): Promise<Record<string, any>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw new Error("Request body too large");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf-8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  }

  private resolveAllowedCorsOrigin(origin?: string): string | null {
    if (!origin) return null;
    const trimmed = origin.trim();
    if (/^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|(?:capacitor|ionic|https?):\/\/localhost)$/i.test(trimmed)) {
      return trimmed;
    }
    if (/^https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?::\d+)?$/i.test(trimmed)) {
      return trimmed;
    }
    return null;
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    origin?: string,
    extraHeaders?: Record<string, string>
  ): void {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(extraHeaders ?? {}),
    };
    const allowedOrigin = this.resolveAllowedCorsOrigin(origin);
    if (allowedOrigin) {
      headers["Access-Control-Allow-Origin"] = allowedOrigin;
      headers["Vary"] = "Origin";
      headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
      headers["Access-Control-Expose-Headers"] = "Retry-After";
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(payload));
  }

  private resolveRequestActor(req: http.IncomingMessage):
    | { authenticated: true; kind: "session" | "loopback_bearer"; username: string; role: UserRole }
    | { authenticated: false; kind: "none" } {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7).trim();
      const claims = this.auth.verifyToken(token);
      if (claims) {
        return { authenticated: true, kind: "session", username: claims.sub, role: claims.role };
      }
      if (this.hasValidLoopbackBearer(req)) {
        return { authenticated: true, kind: "loopback_bearer", username: "loopback-owner", role: "owner" };
      }
    }
    return { authenticated: false, kind: "none" };
  }

  private hasShutdownOrDeleteStep(automationId: string): boolean {
    const pkg = this.automationEngine.getHostedAutomation(automationId);
    if (!pkg) return false;
    return pkg.steps.some((step) => {
      if (!step.requiresTouch2Fa) return false;
      if (isShutdownOrDeleteAction(step.title)) return true;
      if (step.fallbackTool && isShutdownOrDeleteAction(step.fallbackTool)) return true;
      if (step.payload.type === "DESKTOP_TOOL" || step.payload.type === "MOBILE_TOOL") {
        if (isShutdownOrDeleteAction(step.payload.toolName)) return true;
      }
      if (step.payload.type === "ROBOT_ACTION" && isShutdownOrDeleteAction(String(step.payload.actionType))) {
        return true;
      }
      return false;
    });
  }

  private handleCompanionStaticRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): boolean {
    if (!this.isLoopbackAddress(req.socket.remoteAddress)) {
      return false;
    }
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return false;
    }

    const rawUrl = req.url ?? "/";
    const rawPathname = rawUrl.split("?")[0] ?? "/";
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPathname);
    } catch {
      this.sendJson(res, 400, { ok: false, error: "Invalid URL encoding" });
      return true;
    }

    if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden: Path traversal blocked" });
      return true;
    }

    const relPath = decodedPath.replace(/^\/+/, "");
    if (relPath.split("/").some((seg) => seg === "..")) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden: Path traversal blocked" });
      return true;
    }

    const resolvedBase = path.resolve(this.companionDistDir);
    const candidate = path.resolve(resolvedBase, relPath);
    const relToBase = path.relative(resolvedBase, candidate);
    if (relToBase.startsWith("..") || path.isAbsolute(relToBase)) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden: Path traversal blocked" });
      return true;
    }

    const indexPath = path.join(resolvedBase, "index.html");
    if (!fs.existsSync(indexPath)) {
      return false;
    }

    const acceptHeader = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
    if (
      relPath === "" &&
      !acceptHeader.includes("text/html") &&
      !acceptHeader.includes("application/xhtml+xml")
    ) {
      // Preserve JSON discovery metadata on GET / for non-browser probes (mobile-partner-bridge / tests)
      return false;
    }

    let fileToServe = candidate;
    if (relPath === "") {
      fileToServe = indexPath;
    } else {
      let isFile = false;
      try {
        isFile = fs.existsSync(candidate) && fs.statSync(candidate).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) {
        if (path.extname(relPath)) {
          this.sendJson(res, 404, { ok: false, error: "Asset not found" });
          return true;
        }
        if (!acceptHeader.includes("text/html") && !acceptHeader.includes("application/xhtml+xml")) {
          return false;
        }
        fileToServe = indexPath;
      }
    }

    const ext = path.extname(fileToServe).toLowerCase();
    const contentType = COMPANION_MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(fileToServe);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(data.byteLength),
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(data);
    }
    return true;
  }

  private async handleLoopbackHttpApi(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/api/")) {
      return this.handleCompanionStaticRequest(req, res);
    }

    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    if (
      rawHost &&
      !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(rawHost) &&
      !this.hasValidLoopbackBearer(req)
    ) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden Host header (DNS rebinding guard)" }, origin);
      return true;
    }
    if (
      origin &&
      !/^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|(?:capacitor|ionic|https?):\/\/localhost)$/i.test(
        origin
      ) &&
      !this.hasValidLoopbackBearer(req)
    ) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request" }, origin);
      return true;
    }
    if (!this.isLoopbackAddress(req.socket.remoteAddress)) {
      this.sendJson(res, 403, { ok: false, error: "Loopback access only" }, origin);
      return true;
    }

    const pathname = rawUrl.split("?")[0] ?? rawUrl;
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      this.sendJson(res, 200, { ok: true }, origin);
      return true;
    }

    const clientIp = req.socket.remoteAddress ?? "unknown";
    const rateDecision = this.httpRateLimiter.check(clientIp);
    if (!rateDecision.allowed) {
      this.sendJson(
        res,
        429,
        {
          ok: false,
          error: "RATE_LIMITED: Too many requests",
          retryAfterSec: rateDecision.retryAfterSec,
        },
        origin,
        { "Retry-After": String(rateDecision.retryAfterSec) }
      );
      return true;
    }

    const actor = this.resolveRequestActor(req);

    // --- Auth & RBAC Endpoints ---
    if (method === "GET" && pathname === "/api/auth/status") {
      this.sendJson(
        res,
        200,
        {
          ok: true,
          configured: this.auth.isConfigured(),
          roles: VALID_USER_ROLES,
          ownerUsername: this.auth.getOwnerUsername() ?? null,
        },
        origin
      );
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/setup") {
      if (!this.hasValidLoopbackBearer(req) && !actor.authenticated) {
        this.sendJson(
          res,
          401,
          { ok: false, error: "Unauthorized: loopback bootstrap bearer token required for initial owner setup" },
          origin
        );
        return true;
      }
      try {
        const body = await this.readJsonBody(req);
        const setupRes = this.auth.setupOwner(
          String(body["username"] ?? "owner"),
          String(body["password"] ?? "")
        );
        if (!setupRes.ok) {
          this.sendJson(res, setupRes.status, { ok: false, error: setupRes.error }, origin);
          return true;
        }
        this.sendJson(res, 200, setupRes, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
      const loginDecision = this.loginRateLimiter.check(`login:${clientIp}`);
      if (!loginDecision.allowed) {
        this.sendJson(
          res,
          429,
          {
            ok: false,
            error: "RATE_LIMITED: Too many login attempts",
            retryAfterSec: loginDecision.retryAfterSec,
          },
          origin,
          { "Retry-After": String(loginDecision.retryAfterSec) }
        );
        return true;
      }
      try {
        const body = await this.readJsonBody(req);
        const loginRes = this.auth.authenticate(
          String(body["username"] ?? ""),
          String(body["password"] ?? "")
        );
        if (!loginRes.ok) {
          this.sendJson(res, 401, loginRes, origin);
          return true;
        }
        this.sendJson(res, 200, loginRes, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/auth/me") {
      if (actor.authenticated) {
        this.sendJson(
          res,
          200,
          {
            ok: true,
            configured: this.auth.isConfigured(),
            authenticated: true,
            user: { username: actor.username, role: actor.role },
          },
          origin
        );
        return true;
      }
      if (this.auth.isConfigured()) {
        this.sendJson(res, 401, { ok: false, error: "Unauthorized: valid session token required" }, origin);
        return true;
      }
      this.sendJson(
        res,
        200,
        { ok: true, configured: false, authenticated: false, user: null },
        origin
      );
      return true;
    }

    // --- Admin/Owner-Only Audit Log Endpoint ---
    if (method === "GET" && pathname === "/api/audit") {
      if (!actor.authenticated) {
        this.sendJson(res, 401, { ok: false, error: "Unauthorized: admin/owner authentication required" }, origin);
        return true;
      }
      if (!hasRole(actor.role, ["owner", "admin"])) {
        this.sendJson(res, 403, { ok: false, error: "Forbidden: owner or admin role required" }, origin);
        return true;
      }
      const rawLimit = Number(new URL(rawUrl, "http://127.0.0.1").searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
      this.sendJson(
        res,
        200,
        { ok: true, entries: this.auditLogger.getRecentEntries(limit) },
        origin
      );
      return true;
    }

    // Enforce RBAC on protected API routes whenever owner/admin auth is configured
    // (preserving legacy loopback test compatibility when auth is unconfigured).
    if (this.auth.isConfigured()) {
      const adminOnly =
        method === "POST" ||
        pathname === "/api/settings/ai";
      const requiredRoles: readonly UserRole[] = adminOnly
        ? ["owner", "admin"]
        : ["owner", "admin", "user"];
      if (!actor.authenticated) {
        this.sendJson(res, 401, { ok: false, error: "Unauthorized: authentication required" }, origin);
        return true;
      }
      if (!hasRole(actor.role, requiredRoles)) {
        this.sendJson(
          res,
          403,
          { ok: false, error: `Forbidden: requires role ${requiredRoles.join(" or ")}` },
          origin
        );
        return true;
      }
    }

    if (method === "GET" && pathname === "/api/tools") {
      this.sendJson(res, 200, {
        ok: true,
        platform: this.osAdapter.platform,
        tools: this.toolBus.listTools(),
        workflows: this.workflowEngine.listWorkflows(),
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/context") {
      const context = await this.partnerAgent.gatherLiveContext();
      this.sendJson(res, 200, { ok: true, context });
      return true;
    }

    if (method === "GET" && pathname === "/api/capabilities") {
      const [envInfo, chromeCdpOpen] = await Promise.all([
        this.scriptManager.getEnvironmentInfo(),
        fetch("http://127.0.0.1:9222/json/version", {
          signal: AbortSignal.timeout(150),
        })
          .then((r) => r.ok)
          .catch(() => false),
      ]);
      const sessions = this.server.getSessions();
      const companionConnected = sessions.some((s) => s.authenticated && s.role === "COMPANION");
      const robotConnected = Boolean(this.server.getActiveRobotSession()?.authenticated);

      this.sendJson(res, 200, {
        ok: true,
        platform: this.osAdapter.platform,
        mockMode: this.osAdapter.isMock,
        robotConnected,
        companionConnected,
        chromeCdpOpen,
        environment: envInfo,
        toolsCount: this.toolBus.listTools().length,
        scriptsCount: this.scriptManager.listScripts().length,
        automationsCount: this.automationEngine.listHostedAutomations().length,
        workflowsCount: this.workflowEngine.listWorkflows().length,
      });
      return true;
    }

    if (method === "GET" && pathname === "/api/telemetry") {
      const snapshot = this.telemetryMonitor.getLastSnapshot() ?? (await this.telemetryMonitor.sample());
      this.sendJson(res, 200, { ok: true, telemetry: snapshot }, origin);
      return true;
    }

    if (method === "GET" && pathname === "/api/weather") {
      const weather = await this.getLiveWeatherSnapshot();
      this.sendJson(res, 200, { ok: true, weather }, origin);
      return true;
    }

    if (method === "GET" && pathname === "/api/scripts") {
      const scripts = this.scriptManager.listScripts();
      const envInfo = await this.scriptManager.getEnvironmentInfo();
      this.sendJson(res, 200, { ok: true, environment: envInfo, scripts });
      return true;
    }

    if (method === "POST" && pathname === "/api/scripts/create") {
      try {
        const body = await this.readJsonBody(req);
        const result = await this.scriptManager.createScript({
          name: String(body["name"] ?? ""),
          language: (String(body["language"] ?? "python").toLowerCase() as "python" | "powershell" | "node"),
          code: String(body["code"] ?? ""),
          description: body["description"] ? String(body["description"]) : undefined,
        });
        this.sendJson(res, result.ok ? 200 : 400, result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/scripts/run") {
      try {
        const body = await this.readJsonBody(req);
        const result = await this.scriptManager.runScript(
          String(body["name"] ?? ""),
          Array.isArray(body["args"]) ? body["args"].map(String) : [],
          Number(body["timeoutMs"] ?? 30000)
        );
        this.sendJson(res, 200, result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/scripts/run-async") {
      try {
        const body = await this.readJsonBody(req);
        const result = this.scriptManager.startAsyncScript(
          String(body["name"] ?? ""),
          Array.isArray(body["args"]) ? body["args"].map(String) : []
        );
        this.sendJson(res, result.ok ? 200 : 400, result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/scripts/jobs") {
      const jobId = new URL(rawUrl, "http://127.0.0.1").searchParams.get("jobId") ?? undefined;
      const status = this.scriptManager.getAsyncJobStatus(jobId);
      this.sendJson(res, status.ok ? 200 : 404, status);
      return true;
    }

    if (method === "POST" && pathname === "/api/scripts/delete") {
      const body = await this.readJsonBody(req);
      const resDel = this.scriptManager.deleteScript(String(body["name"] ?? ""));
      this.sendJson(res, resDel.ok ? 200 : 404, resDel);
      return true;
    }

    if (method === "GET" && pathname === "/api/automations") {
      this.sendJson(res, 200, {
        ok: true,
        automations: this.automationEngine.listHostedAutomations(),
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/automations/host") {
      try {
        const body = await this.readJsonBody(req);
        const rawPkg = body["package"] ?? body;
        const pkg = HostedAutomationPackageSchema.parse(rawPkg);
        const result = await this.automationEngine.hostOnRobot(pkg);
        this.sendJson(res, 200, { ...result, ok: result.success });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/pairing/status") {
      this.sendJson(
        res,
        200,
        {
          ok: true,
          pairingAllowed: this.server.isPairingAllowedNow(),
          expiresAt: this.server.getPairingWindowExpiresAt(),
        },
        origin
      );
      return true;
    }

    if (method === "POST" && pathname === "/api/pairing/window") {
      const isLoopbackDesktopOrigin = Boolean(
        origin && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin)
      );
      if (!this.hasValidLoopbackBearer(req) && !isLoopbackDesktopOrigin) {
        this.sendJson(
          res,
          401,
          { ok: false, error: "Unauthorized: valid loopback bearer token or loopback Origin required" },
          origin
        );
        return true;
      }
      try {
        const body = await this.readJsonBody(req);
        const enabled = body["enabled"] !== false;
        if (!enabled) {
          this.server.disablePairingWindow();
          this.sendJson(
            res,
            200,
            {
              ok: true,
              pairingAllowed: this.server.isPairingAllowedNow(),
              expiresAt: this.server.getPairingWindowExpiresAt(),
            },
            origin
          );
          return true;
        }
        const durationMs = Number(body["durationMs"] ?? 60000);
        const expiresAt = this.server.enablePairingWindow(Number.isFinite(durationMs) ? durationMs : 60000);
        this.sendJson(res, 200, { ok: true, pairingAllowed: true, expiresAt }, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/hermes/health") {
      const health = await this.partnerAgent.getHermesRunner().getHealth();
      this.sendJson(res, 200, health, origin);
      return true;
    }

    if (method === "GET" && pathname === "/api/hermes/status") {
      const status = await this.partnerAgent.getHermesRunner().getStatus();
      this.sendJson(res, status["ok"] === false ? 502 : 200, status, origin);
      return true;
    }

    if (method === "POST" && pathname === "/api/hermes/cancel") {
      try {
        const body = await this.readJsonBody(req);
        const result = await this.partnerAgent.getHermesRunner().cancelActiveTask(body);
        this.sendJson(res, result.ok ? 200 : 503, result, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/automations/run") {
      try {
        const body = await this.readJsonBody(req);
        const id = String(body["automationId"] ?? body["id"] ?? "").trim();
        const requestedPreApproved = Boolean(body["preApproved2Fa"]);
        const hasAuthorizedOverride =
          this.hasValidLoopbackBearer(req) ||
          (actor.authenticated && hasRole(actor.role, ["owner", "admin"]));
        if (requestedPreApproved && !hasAuthorizedOverride) {
          this.sendJson(
            res,
            403,
            {
              ok: false,
              error: "Unauthorized: preApproved2Fa requires authenticated loopback bearer token or physical Touch 2FA",
            },
            origin
          );
          return true;
        }
        if (
          requestedPreApproved &&
          this.hasShutdownOrDeleteStep(id) &&
          process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"] !== "1"
        ) {
          this.sendJson(
            res,
            403,
            {
              ok: false,
              error:
                "Physical Tier-3 robot ear Touch 2FA cannot be bypassed for shutdown/delete actions unless PETBOT_ALLOW_PREAPPROVED_HOSTED=1",
            },
            origin
          );
          return true;
        }
        const result = await this.automationEngine.executeLive(id, {
          source: "LOOPBACK_HTTP",
          preApproved2Fa: requestedPreApproved && hasAuthorizedOverride,
        });
        this.sendJson(res, result.success ? 200 : 400, { ok: result.success, ...result }, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/automations/delete") {
      const body = await this.readJsonBody(req);
      const id = String(body["automationId"] ?? body["id"] ?? "").trim();
      const deleted = this.automationEngine.unhostAutomation(id);
      this.sendJson(res, deleted ? 200 : 404, { ok: deleted, automationId: id });
      return true;
    }

    if (method === "GET" && pathname === "/api/workflows") {
      this.sendJson(res, 200, {
        ok: true,
        workflows: this.workflowEngine.listWorkflows(),
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/workflows/run") {
      try {
        const body = await this.readJsonBody(req);
        const id = String(body["workflowId"] ?? body["id"] ?? "").trim();
        const wfResult = await this.workflowEngine.executeWorkflow(id, { sourceDeviceId: "loopback-http" });
        this.sendJson(res, wfResult.success ? 200 : 400, { ok: wfResult.success, ...wfResult });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/tools/execute") {
      try {
        const body = await this.readJsonBody(req);
        const toolName = String(body["toolName"] ?? body["tool"] ?? "").trim();
        const params =
          body["params"] && typeof body["params"] === "object"
            ? (body["params"] as Record<string, any>)
            : {};
        if (!toolName) {
          this.sendJson(res, 400, { ok: false, error: "toolName is required" }, origin);
          return true;
        }
        const toolDef = this.toolBus.getTool(toolName);
        if (!toolDef) {
          this.sendJson(res, 404, { ok: false, error: `Unknown tool: ${toolName}` }, origin);
          return true;
        }

        const sandboxCheck = await this.sandbox.validateToolCall(
          toolName,
          params,
          toolDef.riskTier,
          "loopback-http",
          {
            actorUser: actor.authenticated ? actor.username : "loopback-http",
            actorRole: actor.authenticated ? actor.role : undefined,
          }
        );
        if (!sandboxCheck.ok) {
          const statusCode = sandboxCheck.error?.startsWith("PATH_TRAVERSAL_DETECTED") ? 400 : 403;
          this.sendJson(
            res,
            statusCode,
            { ok: false, toolName, error: sandboxCheck.error ?? "Blocked by CapabilitySandbox" },
            origin
          );
          return true;
        }

        const result = await this.toolBus.executeTool(toolName, params, {
          callerDeviceId: "loopback-http",
          skipTouch2Fa: true,
          callId: sandboxCheck.callId,
        });
        const outObj =
          result && typeof result === "object" ? (result as Record<string, unknown>) : null;
        const failed = Boolean(
          outObj &&
            (outObj["ok"] === false ||
              outObj["success"] === false ||
              (typeof outObj["exitCode"] === "number" && outObj["exitCode"] !== 0))
        );
        if (failed && outObj) {
          const error = String(
            outObj["error"] || outObj["stderr"] || outObj["detail"] || "Tool execution failed"
          );
          this.sendJson(res, 400, { ok: false, toolName, error, result }, origin);
          return true;
        }
        this.sendJson(res, 200, { ok: true, toolName, result }, origin);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg }, origin);
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/mobile/rpc") {
      try {
        const body = await this.readJsonBody(req);
        const rpcMethod = String(body["method"] ?? "").trim();
        if (!rpcMethod) {
          this.sendJson(res, 400, { ok: false, error: "method is required" });
          return true;
        }
        const rpcParams =
          body["params"] && typeof body["params"] === "object"
            ? (body["params"] as Record<string, unknown>)
            : {};
        const rpcRes = await this.server.requestCompanionRpc(
          rpcMethod,
          rpcParams,
          Number(body["timeoutMs"] ?? 10000)
        );
        const result = rpcRes.result ?? {};
        const verified =
          result["verified"] === true || result["completionState"] === "VERIFIED";
        this.sendJson(res, rpcRes.success ? 200 : 400, {
          ok: rpcRes.success,
          ...result,
          verified,
          ...(rpcRes.error ? { error: rpcRes.error } : {}),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/partner/execute") {
      try {
        const body = await this.readJsonBody(req);
        const command = String(body["command"] ?? "").trim();
        if (!command) {
          this.sendJson(res, 400, { ok: false, error: "command is required" });
          return true;
        }
        const result = await this.partnerAgent.planAndExecute(command);
        this.sendJson(res, 200, { ok: result.success, result });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "GET" && pathname === "/api/settings/ai") {
      const nvidiaKey = (
        process.env["NVIDIA_API_KEY"] !== undefined
          ? process.env["NVIDIA_API_KEY"]!
          : DEFAULT_NVIDIA_API_KEY
      ).trim();
      const nvidiaModel = (process.env["NVIDIA_MODEL"] || "nvidia/nemotron-3-ultra-550b-a55b").trim();
      this.sendJson(res, 200, {
        ok: true,
        provider: nvidiaKey ? "nvidia" : process.env["GEMINI_API_KEY"] ? "gemini" : "none",
        nvidiaModel,
        nvidiaKeyConfigured: Boolean(nvidiaKey),
        nvidiaKeyMasked: nvidiaKey ? "configured" : "",
        geminiKeyConfigured: Boolean((process.env["GEMINI_API_KEY"] || "").trim()),
      });
      return true;
    }

    if (method === "POST" && pathname === "/api/settings/ai") {
      try {
        const body = await this.readJsonBody(req);
        const applied = this.applyAiSettings(body);
        this.sendJson(res, 200, { ok: true, ...applied });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 400, { ok: false, error: msg });
      }
      return true;
    }

    if (method === "POST" && pathname === "/api/nvidia/chat/completions") {
      try {
        const body = await this.readJsonBody(req, 2_097_152);
        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
        const bearerKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const nvKey = (
          bearerKey ||
          (process.env["NVIDIA_API_KEY"] !== undefined ? process.env["NVIDIA_API_KEY"]! : DEFAULT_NVIDIA_API_KEY)
        ).trim();
        if (!nvKey) {
          this.sendJson(res, 401, { error: "Missing NVIDIA API key" }, origin);
          return true;
        }
        const upstream = await fetch(NVIDIA_CHAT_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${nvKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25000),
        });
        const txt = await upstream.text();
        const allowedOrigin = this.resolveAllowedCorsOrigin(origin);
        res.writeHead(upstream.status, {
          "Content-Type": upstream.headers.get("content-type") || "application/json",
          ...(allowedOrigin
            ? { "Access-Control-Allow-Origin": allowedOrigin, Vary: "Origin" }
            : {}),
        });
        res.end(txt);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 502, { ok: false, error: msg }, origin);
      }
      return true;
    }

    this.sendJson(res, 404, { ok: false, error: `Unknown API route: ${pathname}` }, origin);
    return true;
  }

  private async askCloudChatReply(prompt: string): Promise<string | null> {
    const nvidiaKey = (
      process.env["NVIDIA_API_KEY"] !== undefined
        ? process.env["NVIDIA_API_KEY"]!
        : DEFAULT_NVIDIA_API_KEY
    ).trim();
    if (nvidiaKey) {
      const models = [
        (process.env["NVIDIA_MODEL"] || "").trim() || "nvidia/nemotron-3-ultra-550b-a55b",
        "qwen/qwen4-35b-a3b",
        "minimaxai/minimax-m3.1-flash",
        "nvidia/nemotron-3.5-lightning-30b-a3b",
      ];
      for (const model of models) {
        try {
          const res = await fetch(NVIDIA_CHAT_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${nvidiaKey}`,
            },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: "system",
                  content:
                    "You are LOBO, a helpful desktop and voice pet robot assistant. Reply concisely in 1-2 short plain sentences with no Markdown.",
                },
                { role: "user", content: prompt },
              ],
              temperature: 0.25,
              max_tokens: 512,
              chat_template_kwargs: { enable_thinking: false },
            }),
            signal: AbortSignal.timeout(12000),
          });
          if (res.ok) {
            const data = (await res.json()) as any;
            const raw = String(data?.choices?.[0]?.message?.content ?? "")
              .replace(/<think>[\s\S]*?<\/think>/gi, "")
              .trim();
            if (raw) return raw.replace(/^\[[A-Z_]+\]\s*/g, "");
          }
          if (res.status === 401 || res.status === 403) break;
        } catch {
          // try next NVIDIA model or fallback
        }
      }
    }

    const geminiKey = (process.env["GEMINI_API_KEY"] || process.env["GOOGLE_API_KEY"] || "").trim();
    if (!geminiKey) return null;
    for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: {
                parts: [
                  {
                    text: "You are LOBO, a helpful desktop and voice pet robot assistant. Reply concisely in 1-2 short plain sentences with no Markdown.",
                  },
                ],
              },
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.3, maxOutputTokens: 512 },
            }),
            signal: AbortSignal.timeout(10000),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as any;
          const txt = String(
            (data?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? "").join("")
          ).trim();
          if (txt) return txt.replace(/^\[[A-Z_]+\]\s*/g, "");
        }
        if (res.status === 401 || res.status === 403) break;
      } catch {
        // try next model
      }
    }
    return null;
  }

  private async transcribeWavViaPythonWhisper(wavBase64: string): Promise<string> {
    const cleanB64 = wavBase64.trim();
    if (!cleanB64) return "";
    const wavPath = path.join(os.tmpdir(), `lobo_utt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
    try {
      fs.writeFileSync(wavPath, Buffer.from(cleanB64, "base64"));
      const pyExe = this.scriptManager.resolvePythonExecutable() || "python";
      const script =
        "import sys; from faster_whisper import WhisperModel; " +
        "m = WhisperModel('base.en', device='cpu', compute_type='int8'); " +
        "segs, _ = m.transcribe(sys.argv[1], beam_size=1, vad_filter=True); " +
        "print(' '.join(s.text.strip() for s in segs if s.text).strip())";
      const { stdout } = await execFileAsync(pyExe, ["-c", script, wavPath], {
        timeout: 25000,
        windowsHide: true,
      });
      return String(stdout || "").trim();
    } catch {
      return "";
    } finally {
      try {
        if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
      } catch {
        // ignore
      }
    }
  }

  private async transcribeWavViaGemini(wavBase64: string): Promise<string | null> {
    const nvidiaKey = (
      process.env["NVIDIA_API_KEY"] !== undefined
        ? process.env["NVIDIA_API_KEY"]!
        : DEFAULT_NVIDIA_API_KEY
    ).trim();
    if (nvidiaKey && wavBase64.trim()) {
      try {
        const res = await fetch(NVIDIA_CHAT_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${nvidiaKey}`,
          },
          body: JSON.stringify({
            model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Transcribe what was said verbatim (preserving the wake phrase 'Hey Max' verbatim if spoken). Reply ONLY with the plain transcript.",
                  },
                  {
                    type: "input_audio",
                    input_audio: { data: wavBase64.trim(), format: "wav" },
                  },
                ],
              },
            ],
            temperature: 0.0,
            max_tokens: 256,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          const txt = String(data?.choices?.[0]?.message?.content ?? "")
            .replace(/<think>[\s\S]*?<\/think>/gi, "")
            .trim();
          if (txt) return txt;
        }
      } catch {
        // fall through cleanly to Gemini/Whisper
      }
    }

    const geminiKey = (process.env["GEMINI_API_KEY"] || process.env["GOOGLE_API_KEY"] || "").trim();
    if (!geminiKey || !wavBase64.trim()) return null;
    for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    { inlineData: { mimeType: "audio/wav", data: wavBase64.trim() } },
                    {
                      text: "Transcribe what was said verbatim (preserving the wake phrase 'Hey Max' verbatim if spoken). Reply ONLY with the plain transcript.",
                    },
                  ],
                },
              ],
              generationConfig: { temperature: 0.0, maxOutputTokens: 256 },
            }),
            signal: AbortSignal.timeout(12000),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as any;
          const txt = String(
            (data?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? "").join("")
          ).trim();
          if (txt) return txt;
        }
        if (res.status === 401 || res.status === 403) break;
      } catch {
        // fallback next
      }
    }
    return null;
  }

  private async handleVoiceTextTurn(rawCommand: string): Promise<{
    success: boolean;
    spokenReply: string;
    spokenConfirmation: string;
    actions: string[];
    error?: string;
  }> {
    const wake = matchDaemonWake(rawCommand, true);
    if (wake.matched && wake.wakeOnly) {
      return {
        success: true,
        spokenReply: "Yes? I am listening.",
        spokenConfirmation: "Yes? I am listening.",
        actions: [],
      };
    }
    const clean = (wake.matched && wake.commandText ? wake.commandText : rawCommand).trim();
    if (!clean) {
      return {
        success: true,
        spokenReply: "Yes? Say a command.",
        spokenConfirmation: "Yes? Say a command.",
        actions: [],
      };
    }

    const low = clean.toLowerCase();
    if (/\bwhat\s+time\s+is\s+it\b|\bcurrent\s+time\b|\btell\s+me\s+the\s+time\b/.test(low)) {
      const nowStr = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return {
        success: true,
        spokenReply: `It is ${nowStr}.`,
        spokenConfirmation: `It is ${nowStr}.`,
        actions: ["time_check"],
      };
    }

    if (
      !this.osAdapter.isMock ||
      /^(?:please\s+)?(?:open|launch|start|focus|close|search|google|youtube|play|pause|mute|unmute|organize|clean|check|set|list|run)\b/i.test(
        clean
      ) ||
      /\b(?:downloads|invoices|whatsapp|deep work|cpu|ram|memory)\b/i.test(low)
    ) {
      const execRes = await this.partnerAgent.planAndExecute(clean);
      const replyText = (execRes.spokenConfirmation || execRes.error || "Done.")
        .replace(/^\[[A-Z_]+\]\s*/g, "")
        .trim();
      return {
        success: execRes.success,
        spokenReply: replyText,
        spokenConfirmation: replyText,
        actions: execRes.stepResults.map((s) => `${s.title}:${s.success ? "ok" : "failed"}`),
        ...(execRes.error ? { error: execRes.error } : {}),
      };
    }

    const cloudReply = await this.askCloudChatReply(clean);
    if (cloudReply) {
      return {
        success: true,
        spokenReply: cloudReply,
        spokenConfirmation: cloudReply,
        actions: ["cloud_chat"],
      };
    }

    const fallbackText =
      "I heard you on the PC, but cloud AI could not respond (check NVIDIA or Gemini API key). Ask me to open Chrome, Notepad, YouTube, check the time, or organize Downloads.";
    return {
      success: false,
      spokenReply: fallbackText,
      spokenConfirmation: fallbackText,
      actions: [],
      error: "No configured AI provider returned a response for this voice request.",
    };
  }

  private async handleVoiceAudioTurn(
    wavBase64: string,
    conversationActive: boolean
  ): Promise<{
    success: boolean;
    transcript: string;
    wakeMatched: boolean;
    isStop: boolean;
    wakeOnly: boolean;
    spokenReply: string;
    actions: string[];
    error?: string;
  }> {
    let transcript = (await this.transcribeWavViaGemini(wavBase64)) || "";
    if (!transcript) {
      transcript = await this.transcribeWavViaPythonWhisper(wavBase64);
    }

    const wake = matchDaemonWake(transcript, conversationActive);
    if (wake.isStop) {
      return {
        success: true,
        transcript,
        wakeMatched: true,
        isStop: true,
        wakeOnly: false,
        spokenReply: "",
        actions: ["stop"],
      };
    }
    if (!wake.matched) {
      return {
        success: true,
        transcript,
        wakeMatched: false,
        isStop: false,
        wakeOnly: false,
        spokenReply: "",
        actions: [],
      };
    }
    if (wake.wakeOnly) {
      return {
        success: true,
        transcript,
        wakeMatched: true,
        isStop: false,
        wakeOnly: true,
        spokenReply: "Yes?",
        actions: [],
      };
    }

    const turnRes = await this.handleVoiceTextTurn(wake.commandText || transcript);
    return {
      success: turnRes.success,
      transcript,
      wakeMatched: true,
      isStop: false,
      wakeOnly: false,
      spokenReply: turnRes.spokenReply,
      actions: turnRes.actions,
      ...(turnRes.error ? { error: turnRes.error } : {}),
    };
  }
}
