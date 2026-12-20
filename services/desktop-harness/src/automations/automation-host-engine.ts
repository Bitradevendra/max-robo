import * as fs from "node:fs";
import * as path from "node:path";
import cron, { type ScheduledTask } from "node-cron";
import pino from "pino";
import {
  FrameType,
  EmotionId,
  RiskTier,
  encodeFrame,
  encodeControlPayload,
  HarnessRpcReqSchema,
  Touch2FaChallengeSchema,
  Touch2FaRiskTierSchema,
  type HarnessRpcReq,
  type HarnessRpcRes,
} from "@petbot/protocol";
import {
  HostedAutomationPackageSchema,
  compileAutomationToWidgetPackage,
  compileWidgetToBytecode,
  type HostedAutomationPackage,
  type AutomationStep,
} from "@petbot/widget-schema";
import { AutomationRunner, type AutomationDryRunResult } from "./automation-runner.js";
import { isShutdownOrDeleteAction } from "../sandbox/capability-sandbox.js";
import { resolveMonorepoStorageDir } from "../scripts/script-manager.js";
import type { HeadlessPartnerToolBus } from "../partner/headless-tool-bus.js";
import type { RobotLiveHudBridge } from "../partner/robot-live-hud-bridge.js";
import type { HarnessServer } from "../transport/harness-server.js";
import type { OSAutomationAdapter } from "../os/os-adapters.js";
import type { TelemetryMonitor } from "../os/telemetry-monitor.js";

export interface AutomationHostEngineOptions {
  storageDir?: string | undefined;
  toolBus?: HeadlessPartnerToolBus | undefined;
  hudBridge?: RobotLiveHudBridge | undefined;
  server?: HarnessServer | undefined;
  osAdapter?: OSAutomationAdapter | undefined;
  telemetryMonitor?: TelemetryMonitor | undefined;
  logger?: pino.Logger | undefined;
}

function isShutdownOrDeleteStep(step: AutomationStep): boolean {
  if (isShutdownOrDeleteAction(step.title)) return true;
  if (step.fallbackTool && isShutdownOrDeleteAction(step.fallbackTool)) return true;
  if (step.payload.type === "DESKTOP_TOOL" || step.payload.type === "MOBILE_TOOL") {
    if (isShutdownOrDeleteAction(step.payload.toolName)) return true;
  }
  if (step.payload.type === "ROBOT_ACTION" && isShutdownOrDeleteAction(String(step.payload.actionType))) {
    return true;
  }
  return false;
}

export interface HostedAutomationExecutionResult {
  readonly success: boolean;
  readonly automationId: string;
  readonly triggeredAt: number;
  readonly completedAt: number;
  readonly stepsExecuted: number;
  readonly outputVariables: Record<string, any>;
  readonly error?: string;
}

/**
 * AutomationHostEngine:
 * Persistent host for zero-code conversational automations.
 * Manages storage, offline/online synchronization with the ESP32-S3,
 * cron schedules, OS event triggers, and physical 2FA-gated tool pipelines.
 */
export class AutomationHostEngine {
  private readonly storageDir: string;
  private readonly runner: AutomationRunner;
  private readonly toolBus?: HeadlessPartnerToolBus | undefined;
  private readonly hudBridge?: RobotLiveHudBridge | undefined;
  private readonly server?: HarnessServer | undefined;
  private readonly osAdapter?: OSAutomationAdapter | undefined;
  private readonly telemetryMonitor?: TelemetryMonitor | undefined;
  private readonly logger: pino.Logger;

  private readonly hostedPackages = new Map<string, HostedAutomationPackage>();
  private readonly activeCronJobs = new Map<string, ScheduledTask>();
  private sequenceCounter = 0;

  constructor(options?: AutomationHostEngineOptions) {
    this.logger =
      options?.logger ??
      pino({
        name: "petbot-automation-host",
        level: process.env["LOG_LEVEL"] ?? "info",
      });

    this.storageDir = options?.storageDir ?? resolveMonorepoStorageDir("automations");
    this.runner = new AutomationRunner(this.logger);
    this.toolBus = options?.toolBus;
    this.hudBridge = options?.hudBridge;
    this.server = options?.server;
    this.osAdapter = options?.osAdapter;
    this.telemetryMonitor = options?.telemetryMonitor;

    this.ensureStorageDir();
    this.loadPersistedAutomations();
    this.bindServerRpcHandlers();
  }

  private ensureStorageDir(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  private loadPersistedAutomations(): void {
    try {
      const files = fs.readdirSync(this.storageDir);
      for (const file of files) {
        if (file.endsWith(".json")) {
          const filePath = path.join(this.storageDir, file);
          const raw = fs.readFileSync(filePath, "utf-8");
          const parsed = HostedAutomationPackageSchema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            this.hostedPackages.set(parsed.data.id, parsed.data);
            if (parsed.data.enabled) {
              this.activateTriggers(parsed.data);
            }
          }
        }
      }
      this.logger.info(
        { count: this.hostedPackages.size },
        "[AutomationHostEngine] Loaded persisted hosted automations"
      );
    } catch (err) {
      this.logger.warn({ err }, "[AutomationHostEngine] Could not load persisted automations");
    }
  }

  private bindServerRpcHandlers(): void {
    if (!this.server) return;

    this.server.on("rpcRequest", async ({ req, session, reply }) => {
      try {
        switch (req.method) {
          case "automation_simulate_dry_run": {
            const pkg = HostedAutomationPackageSchema.parse(req.params["package"]);
            const dryRunResult = await this.simulateDryRun(pkg);
            reply({
              callId: req.callId,
              success: true,
              result: dryRunResult as unknown as Record<string, unknown>,
            });
            break;
          }

          case "automation_host_on_robot": {
            const pkg = HostedAutomationPackageSchema.parse(req.params["package"]);
            const hostResult = await this.hostOnRobot(pkg);
            reply({
              callId: req.callId,
              success: hostResult.success,
              result: hostResult as unknown as Record<string, unknown>,
            });
            break;
          }

          case "automation_list_hosted": {
            reply({
              callId: req.callId,
              success: true,
              result: { automations: this.listHostedAutomations() },
            });
            break;
          }

          case "automation_delete_hosted": {
            const id = String(req.params["automationId"] ?? "");
            const deleted = this.unhostAutomation(id);
            reply({
              callId: req.callId,
              success: deleted,
              result: { deleted, automationId: id },
            });
            break;
          }

          case "trigger_automation": {
            const automationId = String(req.params["automationId"] ?? "");
            const result = await this.executeLive(automationId, {
              source: "ROBOT_TOUCH_GESTURE",
              callerId: session?.id,
            });
            reply({
              callId: req.callId,
              success: result.success,
              result: result as unknown as Record<string, unknown>,
              ...(result.error ? { error: result.error } : {}),
            });
            break;
          }
        }
      } catch (err: any) {
        this.logger.error({ err, method: req.method }, "[AutomationHostEngine] RPC handler failed");
        reply({
          callId: req.callId,
          success: false,
          error: err?.message || String(err),
        });
      }
    });
  }

  // ==========================================================================
  // Dry-Run Simulation
  // ==========================================================================

  public async simulateDryRun(pkg: HostedAutomationPackage): Promise<AutomationDryRunResult> {
    const availableTools = this.toolBus ? this.toolBus.listTools().map((t) => t.name) : undefined;
    return this.runner.simulateDryRun(pkg, availableTools ? { availableTools } : undefined);
  }

  // ==========================================================================
  // Hosting on Robot & Harness
  // ==========================================================================

  /**
   * Hosts and activates an automation:
   * 1. Persists definition to local disk storage
   * 2. Compiles associated 128x160 UI widget & deploys bytecode to ESP32-S3 PSRAM
   * 3. Activates local desktop schedules/triggers
   * 4. Displays live completion notification on robot screen
   */
  private resolvePackagePath(id: string): string {
    const cleanId = String(id ?? "").trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      throw new Error(`Invalid automation id '${cleanId}' (expected 1-64 [a-zA-Z0-9_-] chars).`);
    }
    fs.mkdirSync(this.storageDir, { recursive: true });
    const realBase = fs.realpathSync(this.storageDir);
    const candidate = path.resolve(realBase, `${cleanId}.json`);
    const rel = path.relative(realBase, candidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path traversal rejected for automation id '${cleanId}'.`);
    }
    if (fs.existsSync(candidate)) {
      const realTarget = fs.realpathSync(candidate);
      const realRel = path.relative(realBase, realTarget);
      if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new Error(`Symlink escape rejected for automation id '${cleanId}'.`);
      }
      return realTarget;
    }
    return candidate;
  }

  public async hostOnRobot(pkg: HostedAutomationPackage): Promise<{
    success: boolean;
    packageId: string;
    widgetId: string;
  }> {
    this.logger.info({ id: pkg.id, name: pkg.name }, "[AutomationHostEngine] Hosting automation on robot");

    // 1. Save to local storage (strictly confined inside storageDir)
    const targetFile = this.resolvePackagePath(pkg.id);
    fs.writeFileSync(targetFile, JSON.stringify(pkg, null, 2), "utf-8");
    this.hostedPackages.set(pkg.id, pkg);

    // 2. Activate Triggers
    this.activateTriggers(pkg);

    // 3. Compile Widget Package and deploy to robot if connected
    const widget = compileAutomationToWidgetPackage(pkg);
    const bytecode = compileWidgetToBytecode(widget);

    if (this.server) {
      // Deploy WIDGET_DEPLOY to robot & companions
      this.server.sendToRobot(FrameType.WIDGET_DEPLOY, bytecode);
      this.server.broadcastToCompanions(FrameType.WIDGET_DEPLOY, bytecode);

      // Register live automation metadata & triggers with ESP32 AutomationHost
      const touchTrig = pkg.triggers.find((t) => t.type === "ROBOT_TOUCH_GESTURE");
      const cronTrig = pkg.triggers.find((t) => t.type === "SCHEDULE_CRON");
      let cronHour = 8;
      let cronMinute = 30;
      if (cronTrig && cronTrig.type === "SCHEDULE_CRON") {
        const parts = cronTrig.cronExpression.trim().split(/\s+/);
        const m = parseInt(parts[0] ?? "30", 10);
        const h = parseInt(parts[1] ?? "8", 10);
        if (!Number.isNaN(m)) cronMinute = Math.max(0, Math.min(59, m));
        if (!Number.isNaN(h)) cronHour = Math.max(0, Math.min(23, h));
      }
      const regPayload = encodeControlPayload(HarnessRpcReqSchema, {
        callId: `auto_reg_${Date.now()}`,
        method: "automation_register",
        params: {
          id: pkg.id,
          name: pkg.name,
          description: pkg.description ?? pkg.plainEnglishSummary ?? pkg.name,
          triggerType: cronTrig && !touchTrig ? 1 : 0,
          touchGesture:
            touchTrig && touchTrig.type === "ROBOT_TOUCH_GESTURE"
              ? touchTrig.gesture === "DOUBLE_TAP"
                ? 2
                : touchTrig.gesture === "LONG_PRESS"
                  ? 3
                  : 1
              : 1,
          cronHour,
          cronMinute,
          runOfflineOnRtc: cronTrig && cronTrig.type === "SCHEDULE_CRON" ? cronTrig.runOfflineOnRtc : true,
          humanSchedule:
            cronTrig && cronTrig.type === "SCHEDULE_CRON" ? cronTrig.humanReadableSchedule : "Tap Robot",
          headerBadge: pkg.robotCardPreview.headerBadge,
          cardTitle: pkg.robotCardPreview.title,
          cardSubtitle: pkg.robotCardPreview.subtitle,
          emotion: pkg.robotCardPreview.emotion,
          requires2Fa: pkg.steps.some((s) => s.requiresTouch2Fa),
        },
      });
      this.server.sendToRobot(FrameType.HARNESS_RPC_REQ, regPayload);
    }

    // 4. Update Robot Live HUD
    if (this.hudBridge) {
      this.hudBridge.streamHudProgress({
        taskName: pkg.name.substring(0, 16),
        currentStep: 1,
        totalSteps: 1,
        stepDescription: "Live on Robot Screen & MicroSD",
        progressPercent: 100,
        state: "COMPLETED",
      });
    }

    return {
      success: true,
      packageId: pkg.id,
      widgetId: widget.manifest.id,
    };
  }

  public unhostAutomation(id: string): boolean {
    const existing = this.hostedPackages.get(id);
    if (!existing) return false;

    // Stop cron
    const activeCron = this.activeCronJobs.get(id);
    if (activeCron) {
      activeCron.stop();
      this.activeCronJobs.delete(id);
    }

    this.hostedPackages.delete(id);

    const filePath = this.resolvePackagePath(id);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    this.logger.info({ id }, "[AutomationHostEngine] Unhosted automation");
    return true;
  }

  public listHostedAutomations(): HostedAutomationPackage[] {
    return Array.from(this.hostedPackages.values());
  }

  public getHostedAutomation(id: string): HostedAutomationPackage | undefined {
    return this.hostedPackages.get(id);
  }

  // ==========================================================================
  // Live Trigger Activation & Execution
  // ==========================================================================

  private activateTriggers(pkg: HostedAutomationPackage): void {
    // Clear existing cron if any
    const existingCron = this.activeCronJobs.get(pkg.id);
    if (existingCron) {
      existingCron.stop();
      this.activeCronJobs.delete(pkg.id);
    }

    for (const trigger of pkg.triggers) {
      if (trigger.type === "SCHEDULE_CRON") {
        if (cron.validate(trigger.cronExpression)) {
          const task = cron.schedule(
            trigger.cronExpression,
            () => {
              this.logger.info({ id: pkg.id, cron: trigger.cronExpression }, "[AutomationHostEngine] Cron trigger fired");
              this.executeLive(pkg.id, { triggerType: "SCHEDULE_CRON" }).catch((err) => {
                this.logger.error({ err, id: pkg.id }, "[AutomationHostEngine] Cron execution failed");
              });
            },
            { timezone: trigger.timezone }
          );
          this.activeCronJobs.set(pkg.id, task);
          this.logger.info({ id: pkg.id, cron: trigger.cronExpression }, "[AutomationHostEngine] Registered cron trigger");
        }
      }
    }
  }

  private resolveDesktopToolAlias(rawToolName: string): string {
    const aliasMap: Record<string, string> = {
      desktop_read_file: "file_read",
      desktop_write_file: "file_write",
      desktop_file_search: "file_search",
      desktop_system_info: "sys_inspect_processes",
      desktop_organize_downloads: "os_organize_downloads",
      desktop_notification: "os_notification",
      desktop_clipboard_read: "os_clipboard_read",
    };
    return aliasMap[rawToolName] ?? rawToolName;
  }

  private async runLiveAiTransform(
    transformType: string,
    instruction: string,
    inputVal: unknown
  ): Promise<string> {
    const inputStr =
      typeof inputVal === "string" ? inputVal : JSON.stringify(inputVal ?? "").slice(0, 4000);
    const messages = [
      {
        role: "system",
        content: `Perform transform "${transformType}" concisely in plain text. Instruction: ${instruction}`,
      },
      {
        role: "user",
        content: inputStr || instruction,
      },
    ];

    const ollamaBase = (process.env["OLLAMA_HOST"] || "http://127.0.0.1:11434").replace(/\/$/, "");
    let ollamaModel = (process.env["OLLAMA_MODEL"] || "").trim();
    try {
      if (!ollamaModel) {
        const tagRes = await fetch(`${ollamaBase}/api/tags`, { signal: AbortSignal.timeout(800) });
        if (tagRes.ok) {
          const tags = (await tagRes.json()) as { models?: Array<{ name?: string }> };
          ollamaModel = String(tags.models?.[0]?.name || "");
        }
      }
      if (ollamaModel) {
        const chatRes = await fetch(`${ollamaBase}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: ollamaModel, messages, max_tokens: 260 }),
          signal: AbortSignal.timeout(20000),
        });
        if (chatRes.ok) {
          const data = (await chatRes.json()) as any;
          const out = String(data?.choices?.[0]?.message?.content ?? "").trim();
          if (out) return out;
        }
      }
    } catch {}

    const nvidiaKey = (
      process.env["NVIDIA_API_KEY"] !== undefined
        ? process.env["NVIDIA_API_KEY"]!
        : ""
    ).trim();
    const geminiKey = (process.env["GEMINI_API_KEY"] || process.env["GOOGLE_API_KEY"] || "").trim();
    const openrouterKey = (process.env["OPENROUTER_API_KEY"] || "").trim();
    const openaiKey = (process.env["OPENAI_API_KEY"] || "").trim();
    const endpoint = nvidiaKey
      ? {
          url: "https://integrate.api.nvidia.com/v1/chat/completions",
          key: nvidiaKey,
          model: process.env["NVIDIA_MODEL"] || "nvidia/nemotron-3-ultra-550b-a55b",
          nvidia: true,
        }
      : geminiKey
        ? {
            url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            key: geminiKey,
            model: process.env["GEMINI_MODEL"] || "gemini-2.5-flash-lite",
          }
        : openrouterKey
          ? {
              url: "https://openrouter.ai/api/v1/chat/completions",
              key: openrouterKey,
              model: process.env["OPENROUTER_MODEL"] || "nvidia/nemotron-3.5-lightning:free",
            }
          : openaiKey
            ? {
                url: "https://api.openai.com/v1/chat/completions",
                key: openaiKey,
                model: process.env["OPENAI_MODEL"] || "gpt-4o-mini",
              }
            : null;

    if (endpoint) {
      const bodyPayload: Record<string, unknown> = {
        model: endpoint.model,
        messages,
        max_tokens: 260,
      };
      if ("nvidia" in endpoint && endpoint.nvidia) {
        bodyPayload["chat_template_kwargs"] = { enable_thinking: false };
      }
      const resp = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${endpoint.key}`,
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(20000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as any;
        const out = String(data?.choices?.[0]?.message?.content ?? "")
          .replace(/<think>[\s\S]*?<\/think>/gi, "")
          .trim();
        if (out) return out;
      }
      throw new Error(`AI_TRANSFORM HTTP ${resp.status} from ${endpoint.model}`);
    }

    throw new Error("AI_TRANSFORM failed: No local Ollama or cloud LLM API key is available.");
  }

  /**
   * Executes an automation package live across the cross-device pipeline with verification & real 2FA.
   */
  public async executeLive(
    automationId: string,
    triggerContext?: Record<string, any>
  ): Promise<HostedAutomationExecutionResult> {
    const pkg = this.hostedPackages.get(automationId);
    if (!pkg) {
      return {
        success: false,
        automationId,
        triggeredAt: Date.now(),
        completedAt: Date.now(),
        stepsExecuted: 0,
        outputVariables: {},
        error: `Automation with id "${automationId}" is not hosted on this engine`,
      };
    }

    const startedAt = Date.now();
    const variables: Record<string, any> = { ...triggerContext };
    let stepsExecuted = 0;
    const isMockMode = Boolean(this.osAdapter?.isMock || (!this.toolBus && !this.server && !this.osAdapter));

    this.logger.info({ id: pkg.id, name: pkg.name, isMockMode }, "[AutomationHostEngine] Executing automation live");

    // Live HUD initiation
    if (this.hudBridge) {
      this.hudBridge.streamHudProgress({
        taskName: pkg.name.substring(0, 16),
        currentStep: 0,
        totalSteps: pkg.steps.length,
        stepDescription: "Starting execution pipeline...",
        progressPercent: 10,
        state: "RUNNING",
      });
    }

    for (let i = 0; i < pkg.steps.length; i++) {
      const step = pkg.steps[i]!;
      const pct = Math.round(((i + 1) / pkg.steps.length) * 100);

      try {
        // Real Physical Touch 2FA Gate in live mode (checked once per step, not repeated per retry)
        // Never allow preApproved2Fa bypass for shutdown/delete steps unless PETBOT_ALLOW_PREAPPROVED_HOSTED=1
        const destructiveStep = isShutdownOrDeleteStep(step);
        const allowPreApproved =
          Boolean(triggerContext?.["preApproved2Fa"]) &&
          (!destructiveStep || process.env["PETBOT_ALLOW_PREAPPROVED_HOSTED"] === "1");
        if (step.requiresTouch2Fa && !allowPreApproved && !isMockMode) {
          if (this.hudBridge) {
            this.hudBridge.streamHudProgress({
              taskName: pkg.name.substring(0, 16),
              currentStep: i + 1,
              totalSteps: pkg.steps.length,
              stepDescription: `Confirm on robot: ${step.title}`,
              progressPercent: pct,
              state: "PAUSED_2FA",
            });
          }
          if (!this.server?.getActiveRobotSession()?.authenticated) {
            throw new Error(`Touch 2FA required for "${step.title}", but no ESP32 robot is connected.`);
          }
          const approved = await this.server.requestHardwareTouch2FA(
            step.title,
            RiskTier.TIER_3_2FA_REQUIRED,
            15000
          );
          if (!approved) {
            throw new Error(`Touch 2FA denied or timed out for step "${step.title}".`);
          }
        }

        const runToolAttempt = async (toolName: string, paramsObj: Record<string, unknown>): Promise<unknown> => {
          if (!this.toolBus) {
            if (!isMockMode) {
              throw new Error("HeadlessPartnerToolBus is unavailable for DESKTOP_TOOL step.");
            }
            return { ok: true, status: "mock_dispatched", tool: toolName };
          }
          const resolvedTool = this.resolveDesktopToolAlias(toolName);
          const out = await this.toolBus.executeTool(resolvedTool, paramsObj, {
            skipTouch2Fa: true,
          });
          if (
            out &&
            typeof out === "object" &&
            ((out as any).ok === false ||
              (out as any).success === false ||
              Boolean((out as any).error) ||
              (typeof (out as any).exitCode === "number" && (out as any).exitCode !== 0))
          ) {
            throw new Error(String((out as any).error || `Tool ${resolvedTool} returned failure`));
          }
          return out;
        };

        const runPayloadOnce = async (): Promise<void> => {
          switch (step.payload.type) {
            case "DESKTOP_TOOL": {
              const out = await runToolAttempt(step.payload.toolName, step.payload.parameters);
              if (step.payload.outputVariableKey) {
                variables[step.payload.outputVariableKey] = out;
              }
              break;
            }

            case "MOBILE_TOOL": {
              if (isMockMode) {
                if (step.payload.outputVariableKey) {
                  variables[step.payload.outputVariableKey] = {
                    status: "mock_dispatched",
                    tool: step.payload.toolName,
                  };
                }
                break;
              }
              if (!this.server) {
                throw new Error(`HarnessServer unavailable for MOBILE_TOOL step "${step.payload.toolName}".`);
              }
              const rpcRes = await this.server.requestCompanionRpc(
                step.payload.toolName,
                step.payload.parameters,
                12000
              );
              if (!rpcRes.success) {
                throw new Error(
                  rpcRes.error || `Mobile Companion rejected or failed step "${step.payload.toolName}".`
                );
              }
              if (step.payload.outputVariableKey) {
                variables[step.payload.outputVariableKey] = rpcRes.result;
              }
              break;
            }

            case "AI_TRANSFORM": {
              const inputVal = variables[step.payload.inputVariableKey] ?? "";
              if (isMockMode) {
                variables[step.payload.outputVariableKey] = `[Mock Transform:${step.payload.transformType}] ${String(inputVal).substring(0, 120)}`;
                break;
              }
              const transformed = await this.runLiveAiTransform(
                step.payload.transformType,
                step.payload.instruction,
                inputVal
              );
              variables[step.payload.outputVariableKey] = transformed;
              break;
            }

            case "ROBOT_ACTION": {
              if (!isMockMode && this.server) {
                const actType = String(step.payload.actionType);
                if (actType === "SHOW_ALERT_CARD" && step.payload.parameters?.["alertTitle"]) {
                  this.hudBridge?.showToast(String(step.payload.parameters["alertTitle"]), 3000);
                } else if (step.payload.parameters?.["emotion"]) {
                  this.hudBridge?.sendExpression(
                    (EmotionId as any)[String(step.payload.parameters["emotion"]).toUpperCase()] ??
                      EmotionId.HAPPY
                  );
                }
              }
              if (this.hudBridge) {
                this.hudBridge.streamHudProgress({
                  taskName: pkg.name.substring(0, 16),
                  currentStep: i + 1,
                  totalSteps: pkg.steps.length,
                  stepDescription: step.payload.parameters.alertTitle || "Completed action",
                  progressPercent: pct,
                  state: "RUNNING",
                });
              }
              break;
            }
          }
        };

        const maxAttempts = Math.max(1, (step.maxRetries ?? 0) + 1);
        let stepErr: unknown = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            await runPayloadOnce();
            stepErr = null;
            break;
          } catch (errTry) {
            stepErr = errTry;
            if (attempt < maxAttempts) {
              this.logger.warn(
                { stepId: step.stepId, attempt, maxAttempts, err: errTry },
                "[AutomationHostEngine] Step attempt failed; retrying"
              );
            }
          }
        }

        if (stepErr && step.fallbackTool) {
          this.logger.warn(
            { stepId: step.stepId, fallbackTool: step.fallbackTool },
            "[AutomationHostEngine] Primary attempts exhausted; running fallbackTool"
          );
          const fallbackParams =
            step.fallbackParameters ??
            ("parameters" in step.payload && step.payload.parameters ? step.payload.parameters : {});
          const fallbackOut =
            !isMockMode && this.server && step.fallbackTool.startsWith("mobile_")
              ? await (async () => {
                  const rpcRes = await this.server!.requestCompanionRpc(step.fallbackTool!, fallbackParams, 12000);
                  if (!rpcRes.success) {
                    throw new Error(rpcRes.error || `Fallback mobile tool ${step.fallbackTool} failed.`);
                  }
                  return rpcRes.result;
                })()
              : await runToolAttempt(step.fallbackTool, fallbackParams);
          if ("outputVariableKey" in step.payload && step.payload.outputVariableKey) {
            variables[step.payload.outputVariableKey] = fallbackOut;
          }
          stepErr = null;
        }

        if (stepErr) {
          throw stepErr;
        }

        stepsExecuted++;
      } catch (stepErr: any) {
        this.logger.error({ stepErr, stepId: step.stepId }, "[AutomationHostEngine] Step execution failed");
        if (step.failPolicy === "ABORT") {
          return {
            success: false,
            automationId: pkg.id,
            triggeredAt: startedAt,
            completedAt: Date.now(),
            stepsExecuted,
            outputVariables: variables,
            error: `Step "${step.title}" failed: ${stepErr?.message || String(stepErr)}`,
          };
        }
      }
    }

    if (this.hudBridge) {
      this.hudBridge.streamHudProgress({
        taskName: pkg.name.substring(0, 16),
        currentStep: pkg.steps.length,
        totalSteps: pkg.steps.length,
        stepDescription: "Pipeline executed successfully",
        progressPercent: 100,
        state: "COMPLETED",
      });
    }

    return {
      success: true,
      automationId: pkg.id,
      triggeredAt: startedAt,
      completedAt: Date.now(),
      stepsExecuted,
      outputVariables: variables,
    };
  }

  public destroy(): void {
    for (const job of this.activeCronJobs.values()) {
      job.stop();
    }
    this.activeCronJobs.clear();
  }
}
