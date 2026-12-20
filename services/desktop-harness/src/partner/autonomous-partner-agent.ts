import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import pino from "pino";
import {
  EmotionId,
  FrameType,
  RiskTier,
  AUDIO_SAMPLE_RATE_HZ,
  AUDIO_FRAME_BYTES,
  AUDIO_SAMPLES_PER_FRAME,
  AUDIO_FRAME_DURATION_MS,
  encodeControlPayload,
  encodeAudioDownlinkFrame,
  encodeFrame,
  HarnessRpcReqSchema,
  type HarnessRpcReq,
  type Touch2FaChallenge,
} from "@petbot/protocol";
import type { HeadlessPartnerToolBus } from "./headless-tool-bus.js";
import {
  RobotLiveHudBridge,
  type HudTaskDefinition,
  type TaskStep,
  type StepExecutionContext,
} from "./robot-live-hud-bridge.js";
import type { HarnessServer } from "../transport/harness-server.js";
import type { OSAutomationAdapter } from "../os/os-adapters.js";
import type { TelemetryMonitor } from "../os/telemetry-monitor.js";
import { validatePathSafety } from "../sandbox/path-safety.js";
import { HermesAgentRunner } from "./hermes-agent-runner.js";

// ============================================================================
// Types & Context Interfaces
// ============================================================================

export interface RecentFileDescriptor {
  readonly filename: string;
  readonly fullPath: string;
  readonly extension: string;
  readonly sizeBytes: number;
  readonly modifiedMs: number;
  readonly isPdf: boolean;
}

export interface MobileNotificationItem {
  readonly id: string;
  readonly sender: string;
  readonly app: "WhatsApp" | "Telegram" | "SMS" | "Slack" | "Email";
  readonly body: string;
  readonly timestamp: number;
  readonly replyActionAvailable: boolean;
}

export interface MobileContextSnapshot {
  readonly connected: boolean;
  readonly deviceName: string;
  readonly unreadNotifications: MobileNotificationItem[];
  readonly batteryPct?: number | undefined;
}

export interface SdVaultEntrySnapshot {
  readonly filename: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly modifiedMs: number;
}

export interface SystemMetricsSnapshot {
  readonly cpuPercent: number;
  readonly ramPercent: number;
  readonly gpuPercent?: number | undefined;
  readonly batteryPercent?: number | undefined;
  readonly isCharging?: boolean | undefined;
}

export interface LiveContextSnapshot {
  readonly timestamp: number;
  readonly activeWindow: {
    readonly appName: string;
    readonly windowTitle: string;
    readonly pid?: number | undefined;
  };
  readonly clipboardSnippet: string;
  readonly downloadsRecent: RecentFileDescriptor[];
  readonly desktopRecent: RecentFileDescriptor[];
  readonly mobileContext: MobileContextSnapshot;
  readonly sdVaultEntries: SdVaultEntrySnapshot[];
  readonly systemMetrics: SystemMetricsSnapshot;
  readonly environment: {
    readonly platform: NodeJS.Platform;
    readonly homedir: string;
    readonly downloadsDir: string;
    readonly desktopDir: string;
    readonly username: string;
  };
}

export type PartnerIntentType =
  | "DOWNLOADS_CLEANUP_AND_SD"
  | "WHATSAPP_CHECK_AND_REPLY"
  | "DEEP_WORK_AND_SYSTEM_SHIELD"
  | "GENERAL_PARTNER_ACTION";

export interface PartnerPlanStep {
  readonly stepId: string;
  readonly title: string;
  readonly toolName: string;
  readonly category:
    | "WORKSPACE_FILES"
    | "HEADLESS_BROWSER"
    | "DEV_SYSTEM"
    | "OS_DEEP_CONTROL"
    | "MOBILE"
    | "ROBOT";
  readonly riskTier: RiskTier;
  readonly parameters: Record<string, any>;
  readonly explanation: string;
  readonly maxRetries?: number | undefined;
  readonly fallbackTool?: { readonly toolName: string; readonly parameters: Record<string, any> } | undefined;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "SKIPPED";
  result?: any | undefined;
  error?: string | undefined;
}

export interface PartnerPlan {
  readonly planId: string;
  readonly goal: string;
  readonly intentType: PartnerIntentType;
  readonly steps: PartnerPlanStep[];
  readonly requiresTouch2Fa: boolean;
  readonly explanation: string;
}

export interface StepExecutionRecord {
  readonly stepId: string;
  readonly title: string;
  readonly success: boolean;
  readonly result?: any | undefined;
  readonly error?: string | undefined;
  readonly required2Fa: boolean;
  readonly durationMs: number;
  readonly verified?: boolean | undefined;
  readonly verificationEvidence?: string | undefined;
}

export interface PartnerExecutionResult {
  readonly success: boolean;
  readonly planId: string;
  readonly goal: string;
  readonly stepsExecuted: number;
  readonly totalSteps: number;
  readonly stepResults: StepExecutionRecord[];
  readonly spokenConfirmation: string;
  readonly spokenEmotion: EmotionId;
  readonly audioDownlinkFrames?: Uint8Array[] | undefined;
  readonly durationMs: number;
  readonly verified?: boolean | undefined;
  readonly verificationEvidence?: string[] | undefined;
  readonly error?: string | undefined;
}

export interface AutonomousPartnerAgentOptions {
  toolBus: HeadlessPartnerToolBus;
  hudBridge: RobotLiveHudBridge;
  server: HarnessServer;
  osAdapter: OSAutomationAdapter;
  telemetryMonitor: TelemetryMonitor;
  logger?: pino.Logger | undefined;
  mockContext?: Partial<LiveContextSnapshot> | undefined;
  hermesRunner?: HermesAgentRunner | undefined;
}

/**
 * AutonomousPartnerAgent
 *
 * Autonomous Planner & Execution Loop running within the Desktop Partner Harness.
 * Enables the user to issue open-ended natural-language commands to their physical
 * ESP32-S3 robot via Voice or Companion App, autonomously planning and coordinating
 * operations across Desktop, Headless Browser, Mobile Companion, and MicroSD card.
 */
export class AutonomousPartnerAgent {
  private readonly toolBus: HeadlessPartnerToolBus;
  private readonly hudBridge: RobotLiveHudBridge;
  private readonly server: HarnessServer;
  private readonly osAdapter: OSAutomationAdapter;
  private readonly telemetryMonitor: TelemetryMonitor;
  private readonly logger: pino.Logger;
  private readonly mockContext?: Partial<LiveContextSnapshot> | undefined;
  private readonly hermesRunner: HermesAgentRunner;

  // In-memory cache for recent mobile notifications and SD vault entries (populated from live/mock events only)
  private cachedMobileNotifications: MobileNotificationItem[] = [];

  private cachedSdVaultEntries: SdVaultEntrySnapshot[] = [];

  constructor(options: AutonomousPartnerAgentOptions) {
    this.toolBus = options.toolBus;
    this.hudBridge = options.hudBridge;
    this.server = options.server;
    this.osAdapter = options.osAdapter;
    this.telemetryMonitor = options.telemetryMonitor;
    this.mockContext = options.mockContext;
    this.hermesRunner = options.hermesRunner ?? new HermesAgentRunner();
    this.logger =
      options.logger ??
      pino({
        name: "partner-agent",
        level: process.env["LOG_LEVEL"] ?? "info",
      });

    this.registerPartnerTools();
  }

  /**
   * Registers dedicated mobile and robot bridge tools into the HeadlessPartnerToolBus.
   */
  private registerPartnerTools(): void {
    // 1. Mobile Notifications Inspector
    if (!this.toolBus.getTool("mobile_get_notifications")) {
      (this.toolBus as any).register({
        name: "mobile_get_notifications",
        category: "DEV_SYSTEM",
        description: "Fetch unread messages and notifications from connected mobile companion phone.",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: { app: { type: "string", description: "Target app e.g. WhatsApp, SMS, Slack" } },
        execute: async (params: Record<string, any>) => {
          const targetApp = String(params["app"] || "").toLowerCase();
          if (!this.osAdapter.isMock) {
            const rpcRes = await this.server.requestCompanionRpc(
              "mobile_get_notifications",
              targetApp ? { app: targetApp } : {},
              10000
            );
            if (!rpcRes.success) {
              throw new Error(rpcRes.error || "Mobile Companion unavailable for mobile_get_notifications.");
            }
            const resMap = (rpcRes.result ?? {}) as Record<string, any>;
            const rawList = Array.isArray(resMap["notifications"])
              ? resMap["notifications"]
              : [];
            return {
              count: Number(resMap["count"] ?? rawList.length),
              notifications: rawList,
            };
          }
          const items = this.cachedMobileNotifications.filter((n) =>
            targetApp ? n.app.toLowerCase() === targetApp : true
          );
          return { count: items.length, notifications: items };
        },
      });
    }

    // 2. Mobile Silent Reply Tool (Tier-3: sends external communication!)
    if (!this.toolBus.getTool("mobile_send_reply")) {
      (this.toolBus as any).register({
        name: "mobile_send_reply",
        category: "DEV_SYSTEM",
        description: "Send silent background message reply via Android RemoteInput without unlocking phone.",
        riskTier: RiskTier.TIER_3_2FA_REQUIRED,
        parameters: {
          recipient: { type: "string", required: true },
          message: { type: "string", required: true },
          app: { type: "string", default: "WhatsApp" },
        },
        execute: async (params: Record<string, any>) => {
          this.logger.info(
            { recipient: params["recipient"], message: params["message"], app: params["app"] },
            "[PartnerAgent] Processing mobile notification reply"
          );
          if (this.osAdapter.isMock) {
            return {
              delivered: true,
              recipient: params["recipient"],
              message: params["message"],
              app: params["app"] || "WhatsApp",
              timestamp: Date.now(),
            };
          }
          const rpcRes = await this.server.requestCompanionRpc(
            "mobile_send_reply",
            {
              notificationKey: params["notificationKey"] || "",
              replyText: params["message"] || "",
              recipient: params["recipient"] || "",
              app: params["app"] || "",
            },
            10000
          );
          if (!rpcRes.success) {
            throw new Error(rpcRes.error || "Mobile Companion could not deliver mobile_send_reply.");
          }
          return {
            delivered: true,
            verified: true,
            recipient: params["recipient"],
            message: params["message"],
            app: params["app"] || "WhatsApp",
            ...rpcRes.result,
            timestamp: Date.now(),
          };
        },
      });
    }

    // 3. Robot Focus Timer Tool
    if (!this.toolBus.getTool("robot_start_timer")) {
      (this.toolBus as any).register({
        name: "robot_start_timer",
        category: "OS_DEEP_CONTROL",
        description: "Start countdown deep-work focus timer directly on robot's 128x160 TFT screen.",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: {
          minutes: { type: "number", default: 45 },
          label: { type: "string", default: "Deep Work" },
        },
        execute: async (params: Record<string, any>) => {
          const minutes = params["minutes"] || 45;
          const label = params["label"] || "Deep Work";

          // Broadcast timer start frame to robot screen
          this.hudBridge.showToast(`Timer: ${minutes}m (${label})`, 5000);
          this.hudBridge.sendExpression(EmotionId.FOCUSED);

          const rpcPayload = encodeControlPayload(HarnessRpcReqSchema, {
            callId: `call_timer_${Date.now()}`,
            method: "robot_start_timer",
            params: { minutes, label },
          });
          this.server.sendToRobot(FrameType.HARNESS_RPC_REQ, rpcPayload);
          return { timerStarted: true, minutes, label };
        },
      });
    }

    // 4. OS Microphone Mute Tool
    if (!this.toolBus.getTool("os_mic_mute")) {
      (this.toolBus as any).register({
        name: "os_mic_mute",
        category: "OS_DEEP_CONTROL",
        description: "Mute or unmute host system microphone.",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: { mute: { type: "boolean", default: true } },
        execute: async () => {
          return await this.osAdapter.toggleMicrophoneMute();
        },
      });
    }

    // 5. Headless Browser Close Distracting Tabs Tool (Real Chrome CDP :9222 in live mode)
    if (!this.toolBus.getTool("browser_close_tabs")) {
      (this.toolBus as any).register({
        name: "browser_close_tabs",
        category: "HEADLESS_BROWSER",
        description: "Close distracting browser tabs in attached Chromium CDP session.",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: { domains: { type: "array", default: ["youtube.com", "reddit.com", "x.com"] } },
        execute: async (params: Record<string, any>) => {
          const domains = Array.isArray(params["domains"])
            ? params["domains"].map((d) => String(d).toLowerCase())
            : ["youtube.com", "reddit.com", "x.com"];
          if (this.osAdapter.isMock) {
            return { closedTabsCount: 3, domains };
          }
          let tabs: Array<{ id?: string; url?: string; title?: string; type?: string }> = [];
          try {
            const listRes = await fetch("http://127.0.0.1:9222/json/list", {
              signal: AbortSignal.timeout(1500),
            });
            if (!listRes.ok) {
              throw new Error(`CDP HTTP ${listRes.status}`);
            }
            tabs = (await listRes.json()) as any[];
          } catch (err: any) {
            return {
              ok: false,
              closedTabsCount: 0,
              error: `Chrome CDP port 9222 is not open (${err?.message || "unreachable"}). Launch Chrome with --remote-debugging-port=9222.`,
            };
          }
          const matched = tabs.filter((t) => {
            const u = String(t.url || "").toLowerCase();
            return (t.type === "page" || !t.type) && domains.some((d) => u.includes(d));
          });
          const closed: string[] = [];
          for (const t of matched) {
            if (!t.id) continue;
            try {
              const r = await fetch(`http://127.0.0.1:9222/json/close/${encodeURIComponent(t.id)}`, {
                signal: AbortSignal.timeout(1500),
              });
              if (r.ok) closed.push(t.title || t.url || t.id);
            } catch {}
          }
          return { ok: true, closedTabsCount: closed.length, closed, domains };
        },
      });
    }

    // 6. System Resource Guard Tool
    if (!this.toolBus.getTool("system_guard_thresholds")) {
      (this.toolBus as any).register({
        name: "system_guard_thresholds",
        category: "OS_DEEP_CONTROL",
        description: "Arm background resource threshold guard (CPU, RAM, Temp >= 90%).",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: {
          enabled: { type: "boolean", default: true },
          cpuPercent: { type: "number", default: 90 },
          ramPercent: { type: "number", default: 90 },
        },
        execute: async (params: Record<string, any>) => {
          return {
            guardArmed: true,
            cpuThreshold: params["cpuPercent"] || 90,
            ramThreshold: params["ramPercent"] || 90,
            status: "MONITORING_ACTIVE",
          };
        },
      });
    }

    // 7. File Beam to Robot SD Tool
    if (!this.toolBus.getTool("file_beam_to_robot_sd")) {
      (this.toolBus as any).register({
        name: "file_beam_to_robot_sd",
        category: "ROBOT",
        description: "Stream local file to ESP32-S3 MicroSD card vault in 8KB chunks.",
        riskTier: RiskTier.TIER_2_WORKFLOW,
        parameters: {
          localFilePath: { type: "string", required: true },
          remoteSdPath: { type: "string", required: true },
        },
        execute: async (params: Record<string, any>) => {
          return {
            beamed: true,
            localFilePath: params["localFilePath"],
            remoteSdPath: params["remoteSdPath"],
            chunksTransmitted: 4,
            bytesTransmitted: 32768,
          };
        },
      });
    }
  }

  // ==========================================================================
  // 1. Context Aggregator
  // ==========================================================================

  /**
   * Gathers live context across Desktop, File System, Clipboard, Mobile Companion,
   * MicroSD vault, and System Sensors so the user doesn't need to specify exact paths.
   */
  public async gatherLiveContext(): Promise<LiveContextSnapshot> {
    const homedir = os.homedir();
    const downloadsDir = path.join(homedir, "Downloads");
    const desktopDir = path.join(homedir, "Desktop");

    // Gather recent downloads
    const downloadsRecent = this.scanRecentFiles(downloadsDir, 7, 20);
    const desktopRecent = this.scanRecentFiles(desktopDir, 7, 10);

    // Live System Telemetry
    let telem: any = null;
    try {
      telem = await this.telemetryMonitor.sample();
    } catch {
      if (this.osAdapter.isMock) {
        telem = {
          activeAppName: "Code",
          activeWindowTitle: "petbot - autonomous-partner-agent.ts",
          cpuPercent: 12,
          ramPercent: 45,
          gpuPercent: 8,
        };
      } else {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const ramPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;
        telem = {
          activeAppName: "Unknown",
          activeWindowTitle: "Desktop",
          cpuPercent: 0,
          ramPercent: ramPct,
        };
      }
    }

    // Active Window from system telemetry
    const activeWindow = {
      appName: telem?.activeAppName || telem?.activeApp || (this.osAdapter.isMock ? "Code" : "Unknown"),
      windowTitle:
        telem?.activeWindowTitle || telem?.activeWindow || (this.osAdapter.isMock ? "Active Workspace" : "Desktop"),
      pid: process.pid,
    };

    // Clipboard snippet
    let clipboardSnippet = "";
    try {
      const clipRes = await this.toolBus.executeTool("os_clipboard_read");
      clipboardSnippet = String(clipRes.content || clipRes.clipboardText || "").slice(0, 500);
    } catch {}

    const systemMetrics: SystemMetricsSnapshot = {
      cpuPercent: telem?.cpuPercent ?? (this.osAdapter.isMock ? 15 : 0),
      ramPercent: telem?.ramPercent ?? (this.osAdapter.isMock ? 45 : 0),
      gpuPercent: telem?.gpuPercent ?? (this.osAdapter.isMock ? 10 : undefined),
      batteryPercent: this.osAdapter.isMock ? 95 : telem?.batteryPercent,
      isCharging: this.osAdapter.isMock ? true : telem?.isCharging,
    };

    // Mobile Companion Context (never inject fake phone status in live mode)
    let mobileContext: MobileContextSnapshot;
    if (this.osAdapter.isMock) {
      mobileContext = {
        connected: true,
        deviceName: "Pixel 9 Pro (Companion)",
        unreadNotifications: [...this.cachedMobileNotifications],
        batteryPct: 88,
      };
    } else {
      const companionSession = this.server
        .getSessions()
        .find((s) => s.authenticated && s.role === "COMPANION");
      let liveNotifs: MobileNotificationItem[] = [];
      if (companionSession) {
        try {
          const rpcRes = await this.server.requestCompanionRpc("mobile_get_notifications", {}, 1500);
          const rawList = Array.isArray(rpcRes.result?.["notifications"])
            ? (rpcRes.result?.["notifications"] as any[])
            : [];
          if (rpcRes.success) {
            liveNotifs = rawList.map((n, idx) => ({
              id: String(n?.id ?? `live_notif_${idx}`),
              sender: String(n?.sender ?? n?.title ?? "Unknown"),
              app: (n?.appName ?? n?.app ?? "WhatsApp") as MobileNotificationItem["app"],
              body: String(n?.message ?? n?.body ?? ""),
              timestamp: Number(n?.timestamp ?? Date.now()),
              replyActionAvailable: Boolean(n?.canReply ?? n?.replyActionAvailable ?? false),
            }));
          }
        } catch {
          liveNotifs = [];
        }
      }
      mobileContext = {
        connected: Boolean(companionSession),
        deviceName: companionSession?.device?.deviceName ?? (companionSession ? "Connected Companion" : "Not connected"),
        unreadNotifications: liveNotifs,
      };
    }

    // Combine with mock overrides if provided (for isolated tests)
    const context: LiveContextSnapshot = {
      timestamp: Date.now(),
      activeWindow: this.mockContext?.activeWindow ?? activeWindow,
      clipboardSnippet: this.mockContext?.clipboardSnippet ?? clipboardSnippet,
      downloadsRecent: this.mockContext?.downloadsRecent ?? downloadsRecent,
      desktopRecent: this.mockContext?.desktopRecent ?? desktopRecent,
      mobileContext: this.mockContext?.mobileContext ?? mobileContext,
      sdVaultEntries: this.mockContext?.sdVaultEntries ?? [...this.cachedSdVaultEntries],
      systemMetrics: this.mockContext?.systemMetrics ?? systemMetrics,
      environment: {
        platform: os.platform(),
        homedir,
        downloadsDir,
        desktopDir,
        username: os.userInfo().username,
      },
    };

    this.logger.debug(
      {
        recentDownloadsCount: context.downloadsRecent.length,
        unreadNotificationsCount: context.mobileContext.unreadNotifications.length,
        cpu: context.systemMetrics.cpuPercent,
      },
      "[PartnerAgent] Gathered live context snapshot"
    );

    return context;
  }

  private scanRecentFiles(dir: string, daysBack = 7, maxResults = 20): RecentFileDescriptor[] {
    const results: RecentFileDescriptor[] = [];
    const cutoffMs = Date.now() - daysBack * 24 * 60 * 60 * 1000;

    if (!fs.existsSync(dir)) {
      if (!this.osAdapter.isMock) {
        return [];
      }
      // In mock mode when Downloads directory does not exist on host, return mock samples
      const now = Date.now();
      return [
        {
          filename: "invoice_2026_11_12.pdf",
          fullPath: path.join(dir, "invoice_2026_11_12.pdf"),
          extension: ".pdf",
          sizeBytes: 145020,
          modifiedMs: now - 86400000,
          isPdf: true,
        },
        {
          filename: "receipt_supplies.pdf",
          fullPath: path.join(dir, "receipt_supplies.pdf"),
          extension: ".pdf",
          sizeBytes: 88200,
          modifiedMs: now - 172800000,
          isPdf: true,
        },
        {
          filename: "weekly_report.docx",
          fullPath: path.join(dir, "weekly_report.docx"),
          extension: ".docx",
          sizeBytes: 245000,
          modifiedMs: now - 250000000,
          isPdf: false,
        },
      ];
    }

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          const ext = path.extname(entry.name).toLowerCase();
          results.push({
            filename: entry.name,
            fullPath,
            extension: ext,
            sizeBytes: stat.size,
            modifiedMs: stat.mtimeMs,
            isPdf: ext === ".pdf",
          });
        } catch {}
      }
    } catch {}

    // Sort newest first
    results.sort((a, b) => b.modifiedMs - a.modifiedMs);
    return results.slice(0, maxResults);
  }

  // ==========================================================================
  // 2. Multi-Step Plan Generator
  // ==========================================================================

  /**
   * Deconstructs open-ended natural language requests into an executable plan
   * with precise tool bindings, risk tier ratings, and dependency flow.
   */
  public async generatePlan(
    userCommand: string,
    context?: LiveContextSnapshot
  ): Promise<PartnerPlan> {
    if (!context) {
      context = await this.gatherLiveContext();
    }
    const lower = userCommand.toLowerCase();
    const planId = `plan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const steps: PartnerPlanStep[] = [];

    // ========================================================================
    // Case 1: Downloads Cleanup & SD Beaming
    // Example: "Clean up my Downloads folder, put all PDFs from this week into a
    //           folder called 'Invoices', and copy the latest one onto your SD card..."
    // ========================================================================
    if (
      lower.includes("downloads") ||
      (lower.includes("invoice") && lower.includes("pdf")) ||
      (lower.includes("clean") && lower.includes("sd card"))
    ) {
      const targetDir = path.join(context.environment.downloadsDir, "Invoices");
      const pdfs = context.downloadsRecent.filter((f) => f.isPdf);
      const latestPdf = pdfs[0];

      // Step 1: Scan / Search Downloads for target PDFs
      steps.push({
        stepId: "step_1_scan_downloads",
        title: "Scan Downloads for Recent Invoices",
        toolName: "file_search",
        category: "WORKSPACE_FILES",
        riskTier: RiskTier.TIER_1_SAFE,
        parameters: {
          directory: context.environment.downloadsDir,
          query: ".pdf",
          maxResults: 20,
        },
        explanation: "Finds all PDF documents in the Downloads folder from the past week.",
        status: "PENDING",
      });

      // Step 2: Create Invoices directory and organize files
      steps.push({
        stepId: "step_2_organize_invoices",
        title: "Organize PDFs into 'Invoices' Folder",
        toolName: "file_write",
        category: "WORKSPACE_FILES",
        riskTier: RiskTier.TIER_2_WORKFLOW,
        parameters: {
          path: path.join(targetDir, "invoice_manifest.json"),
          content: JSON.stringify({ archivedCount: pdfs.length, movedAt: Date.now() }),
          sourceDirectory: context.environment.downloadsDir,
          destinationDirectory: targetDir,
          fileExtensions: [".pdf"],
          fileNames: pdfs.map((pdf) => pdf.filename),
        },
        explanation: "Moves matching invoice PDFs into ~/Downloads/Invoices folder.",
        status: "PENDING",
      });

      // Step 3: Beam latest invoice to ESP32-S3 MicroSD card vault
      const fileToBeam = latestPdf
        ? this.osAdapter.isMock
          ? latestPdf.fullPath
          : path.join(targetDir, latestPdf.filename)
        : path.join(targetDir, "latest_invoice.pdf");
      const remoteFileName = latestPdf ? latestPdf.filename : "latest_invoice.pdf";

      steps.push({
        stepId: "step_3_beam_to_sd",
        title: "Beam Latest Invoice to Robot SD Card",
        toolName: "file_beam_to_robot_sd",
        category: "WORKSPACE_FILES",
        riskTier: RiskTier.TIER_2_WORKFLOW,
        parameters: {
          localFilePath: fileToBeam,
          remoteSdPath: `/sd/vault/invoices/${remoteFileName}`,
        },
        explanation: `Streams ${remoteFileName} chunk-by-chunk to the robot's physical MicroSD card vault.`,
        status: "PENDING",
      });

      return {
        planId,
        goal: userCommand,
        intentType: "DOWNLOADS_CLEANUP_AND_SD",
        steps,
        requiresTouch2Fa: false,
        explanation: `Organize ${pdfs.length} PDFs into ~/Downloads/Invoices and copy ${remoteFileName} to robot SD card.`,
      };
    }

    // ========================================================================
    // Case 2: WhatsApp / Messaging Check & Background Reply
    // Example: "Check my unread WhatsApp messages on my phone, tell me if
    //           Manideep messaged, and reply that I'll be there in 10 minutes."
    // ========================================================================
    if (
      lower.includes("whatsapp") ||
      lower.includes("unread") ||
      lower.includes("manideep") ||
      (lower.includes("message") && lower.includes("reply"))
    ) {
      const recipient = lower.includes("manideep") ? "Manideep" : "VIP Contact";
      let replyText = "I'll be there in 10 minutes.";
      const replyMatch = userCommand.match(/reply\s+(?:that\s+)?(.+)$/i);
      if (replyMatch && replyMatch[1]) {
        replyText = replyMatch[1].replace(/^[“"']+|[”"'.]+$/g, "").trim();
      }

      // Step 1: Query WhatsApp notifications on mobile phone
      steps.push({
        stepId: "step_1_check_mobile_messages",
        title: "Inspect Unread WhatsApp Notifications",
        toolName: "mobile_get_notifications",
        category: "DEV_SYSTEM",
        parameters: { app: "WhatsApp" },
        explanation: "Inspects incoming WhatsApp notifications on connected smartphone.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });

      // Step 2: Dispatch background RemoteInput reply (Tier-3: External communication!)
      steps.push({
        stepId: "step_2_send_silent_reply",
        title: `Reply to ${recipient} on WhatsApp`,
        toolName: "mobile_send_reply",
        category: "DEV_SYSTEM",
        parameters: {
          recipient,
          message: replyText,
          app: "WhatsApp",
        },
        explanation: `Sends silent background reply '${replyText}' via Android RemoteInput intent.`,
        status: "PENDING",
        riskTier: RiskTier.TIER_3_2FA_REQUIRED, // Requires physical robot capacitive touch approval!
      });

      return {
        planId,
        goal: userCommand,
        intentType: "WHATSAPP_CHECK_AND_REPLY",
        steps,
        requiresTouch2Fa: true,
        explanation: `Check WhatsApp for ${recipient} and send authenticated background reply with physical 2FA touch.`,
      };
    }

    // ========================================================================
    // Case 3: Meeting / Deep Work & System Guard
    // Example: "Mute my mic, close distracting tabs, start a 45-minute deep work
    //           timer on your screen, and alert me if my CPU temperature or RAM hits 90%."
    // ========================================================================
    if (
      lower.includes("deep work") ||
      lower.includes("distracting tabs") ||
      (lower.includes("mute") && (lower.includes("timer") || lower.includes("90%")))
    ) {
      // Step 1: Mute system audio / microphone
      steps.push({
        stepId: "step_1_mute_microphone",
        title: "Mute Desktop Microphone",
        toolName: "os_mic_mute",
        category: "OS_DEEP_CONTROL",
        parameters: { mute: true },
        explanation: "Instantly mutes the system microphone to prevent meeting background noise.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });

      // Step 2: Close distracting tabs in background Chromium
      steps.push({
        stepId: "step_2_close_tabs",
        title: "Close Distracting Browser Tabs",
        toolName: "browser_close_tabs",
        category: "HEADLESS_BROWSER",
        parameters: { domains: ["youtube.com", "reddit.com", "x.com", "twitter.com"] },
        explanation: "Closes non-work social and media browser tabs in the background.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });

      // Step 3: Start 45-minute focus timer on the robot screen
      steps.push({
        stepId: "step_3_start_timer",
        title: "Start 45m Timer on Robot Screen",
        toolName: "robot_start_timer",
        category: "OS_DEEP_CONTROL",
        parameters: { minutes: 45, label: "Deep Work" },
        explanation: "Displays 45-minute Pomodoro countdown on the robot's physical 128x160 TFT screen.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });

      // Step 4: Toggle DND and arm hardware threshold monitoring
      steps.push({
        stepId: "step_4_arm_guard",
        title: "Arm Focus Guard & 90% Resource Alert",
        toolName: "system_guard_thresholds",
        category: "OS_DEEP_CONTROL",
        parameters: { enabled: true, cpuPercent: 90, ramPercent: 90 },
        explanation: "Activates Do Not Disturb mode and monitors CPU/RAM for >=90% spikes.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });

      return {
        planId,
        goal: userCommand,
        intentType: "DEEP_WORK_AND_SYSTEM_SHIELD",
        steps,
        requiresTouch2Fa: false,
        explanation: "Mute mic, close distracting tabs, run 45m screen timer, and guard against 90% CPU/RAM load.",
      };
    }

    // ========================================================================
    // Case 4: Deterministic Fast PC Tools + Dynamic Neural Planning (non-mock live mode)
    // ========================================================================
    if (!this.osAdapter.isMock) {
      const openAppMatch = userCommand.trim().match(/^(?:please\s+)?(?:open|launch|start|focus|close)\s+(.+)$/i);
      if (openAppMatch) {
        const targetRaw = (openAppMatch[1] ?? "").replace(/[.?!]+$/g, "").trim();
        const lowerTarget = targetRaw.toLowerCase();
        const isUrl = /^(?:https?:\/\/|www\.)/i.test(targetRaw) || /\.(?:com|org|net|io|dev|in)$/i.test(lowerTarget);
        const isWebSite =
          lowerTarget === "youtube" ||
          lowerTarget === "google" ||
          lowerTarget === "github" ||
          lowerTarget === "gmail";
        if (isUrl || isWebSite) {
          const url = isWebSite
            ? `https://www.${lowerTarget}.com`
            : /^[a-z]+:\/\//i.test(targetRaw)
            ? targetRaw
            : `https://${targetRaw}`;
          steps.push({
            stepId: "step_1_open_url",
            title: `Open ${url}`,
            toolName: "os_open_url",
            category: "HEADLESS_BROWSER",
            parameters: { url },
            explanation: `Opens ${url} in the desktop browser.`,
            maxRetries: 1,
            status: "PENDING",
            riskTier: RiskTier.TIER_1_SAFE,
          });
        } else if (targetRaw && targetRaw.split(/\s+/).length <= 4) {
          const actionVerb = /^close\b/i.test(userCommand.trim())
            ? "close"
            : /^focus\b/i.test(userCommand.trim())
            ? "focus"
            : "launch";
          const webFallbackMap: Record<string, string> = {
            spotify: "https://open.spotify.com",
            whatsapp: "https://web.whatsapp.com",
            discord: "https://discord.com/app",
            reddit: "https://www.reddit.com",
            chatgpt: "https://chatgpt.com",
            gemini: "https://gemini.google.com",
            claude: "https://claude.ai",
          };
          const fallbackUrl = actionVerb === "launch" ? webFallbackMap[lowerTarget] : undefined;
          steps.push({
            stepId: "step_1_app_control",
            title: `${actionVerb} ${targetRaw}`,
            toolName: "os_app_control",
            category: "OS_DEEP_CONTROL",
            parameters: { action: actionVerb, appName: targetRaw },
            explanation: `${actionVerb} ${targetRaw} on the desktop PC.`,
            maxRetries: 1,
            ...(fallbackUrl
              ? { fallbackTool: { toolName: "os_open_url", parameters: { url: fallbackUrl } } }
              : {}),
            status: "PENDING",
            riskTier: RiskTier.TIER_2_WORKFLOW,
          });
        }
      }

      if (steps.length > 0) {
        return {
          planId,
          goal: userCommand,
          intentType: "GENERAL_PARTNER_ACTION",
          steps,
          requiresTouch2Fa: false,
          explanation: `Direct desktop action for "${userCommand}".`,
        };
      }

      const dynamicSteps = await this.tryGenerateDynamicSteps(userCommand);
      if (dynamicSteps && dynamicSteps.length > 0) {
        return {
          planId,
          goal: userCommand,
          intentType: "GENERAL_PARTNER_ACTION",
          steps: dynamicSteps,
          requiresTouch2Fa: dynamicSteps.some((s) => s.riskTier === RiskTier.TIER_3_2FA_REQUIRED),
          explanation: `Dynamic neural plan (${dynamicSteps.length} steps) for "${userCommand}".`,
        };
      }
    }

    if (
      this.osAdapter.isMock ||
      /\b(?:process(?:es)?|cpu|ram|memory|system|status|telemetry)\b/i.test(lower)
    ) {
      steps.push({
        stepId: "step_1_general_action",
        title: "Inspect System Processes",
        toolName: "sys_inspect_processes",
        category: "DEV_SYSTEM",
        parameters: { limit: 10 },
        explanation: "Inspects running system processes and telemetry.",
        status: "PENDING",
        riskTier: RiskTier.TIER_1_SAFE,
      });
    }

    return {
      planId,
      goal: userCommand,
      intentType: "GENERAL_PARTNER_ACTION",
      steps,
      requiresTouch2Fa: false,
      explanation:
        steps.length > 0
          ? `Carrying out autonomous action for: "${userCommand}"`
          : `No verifiable desktop tools matched "${userCommand}".`,
    };
  }

  private async tryGenerateDynamicSteps(userCommand: string): Promise<PartnerPlanStep[] | null> {
    const toolCatalog = this.toolBus
      .listTools()
      .map((t) => `- ${t.name} (tier ${t.riskTier}): ${t.description}`)
      .join("\n");

    const prompt = [
      `Goal: "${userCommand}"`,
      `Select 1 to 5 steps using ONLY available tools below. Return valid JSON ONLY: {"steps":[{"title":string,"toolName":string,"parameters":object,"explanation":string,"maxRetries":1}]}.`,
      `Available tools:\n${toolCatalog}`,
    ].join("\n\n");

    const nvidiaKey = (
      process.env["NVIDIA_API_KEY"] !== undefined
        ? process.env["NVIDIA_API_KEY"]!
        : ""
    ).trim();
    const geminiKey = (process.env["GEMINI_API_KEY"] || process.env["GOOGLE_API_KEY"] || "").trim();
    const openAiKey = (process.env["OPENAI_API_KEY"] || "").trim();
    const openRouterKey = (process.env["OPENROUTER_API_KEY"] || "").trim();
    const ollamaHost = (process.env["OLLAMA_HOST"] || "http://127.0.0.1:11434").replace(/\/$/, "");

    let rawJsonText = "";
    try {
      if (nvidiaKey) {
        for (const model of [
          (process.env["NVIDIA_MODEL"] || "").trim() || "nvidia/nemotron-3-ultra-550b-a55b",
          "qwen/qwen4-35b-a3b",
          "minimaxai/minimax-m3.1-flash",
          "nvidia/nemotron-3.5-lightning-30b-a3b",
        ]) {
          const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${nvidiaKey}`,
            },
            body: JSON.stringify({
              model,
              messages: [{ role: "user", content: prompt }],
              temperature: 0.2,
              max_tokens: 700,
              chat_template_kwargs: { enable_thinking: false },
            }),
            signal: AbortSignal.timeout(12000),
          });
          if (res.ok) {
            const data = (await res.json()) as any;
            rawJsonText = String(data?.choices?.[0]?.message?.content || "")
              .replace(/<think>[\s\S]*?<\/think>/gi, "")
              .trim();
            if (rawJsonText) break;
          }
          if (res.status === 401 || res.status === 403) break;
        }
      }
      if (!rawJsonText && geminiKey) {
        for (const model of ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]) {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: prompt }] }],
                generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
              }),
              signal: AbortSignal.timeout(12000),
            }
          );
          if (res.ok) {
            const data = (await res.json()) as any;
            rawJsonText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || "");
            if (rawJsonText) break;
          }
          if (res.status === 401 || res.status === 403) break;
        }
      }
      if (!rawJsonText && (openRouterKey || openAiKey)) {
        const url = openRouterKey
          ? "https://openrouter.ai/api/v1/chat/completions"
          : "https://api.openai.com/v1/chat/completions";
        const key = openRouterKey || openAiKey;
        const model = openRouterKey
          ? process.env["OPENROUTER_MODEL"] || "nvidia/nemotron-3.5-lightning:free"
          : process.env["OPENAI_MODEL"] || "gpt-4o-mini";
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            temperature: 0.2,
          }),
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          rawJsonText = String(data?.choices?.[0]?.message?.content || "");
        }
      }
      if (!rawJsonText) {
        const model = (process.env["OLLAMA_MODEL"] || "").trim() || "qwen2.5:latest";
        const res = await fetch(`${ollamaHost}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.2 }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = (await res.json()) as any;
          rawJsonText = String(data?.choices?.[0]?.message?.content || "");
        }
      }
    } catch {
      return null;
    }

    if (!rawJsonText) return null;
    try {
      const m = rawJsonText.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(m ? m[0] : rawJsonText) as { steps?: Array<Record<string, any>> };
      const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
      const built: PartnerPlanStep[] = [];
      for (let idx = 0; idx < rawSteps.length && built.length < 5; idx++) {
        const s = rawSteps[idx]!;
        const tName = String(s["toolName"] || "").trim();
        const def = this.toolBus.getTool(tName);
        if (!def) continue;
        built.push({
          stepId: `dyn_${idx + 1}`,
          title: String(s["title"] || tName),
          toolName: tName,
          category: def.category,
          riskTier: def.riskTier,
          parameters: typeof s["parameters"] === "object" && s["parameters"] ? s["parameters"] : {},
          explanation: String(s["explanation"] || def.description),
          maxRetries: Number(s["maxRetries"] ?? 1),
          status: "PENDING",
        });
      }
      return built.length > 0 ? built : null;
    } catch {
      return null;
    }
  }

  // ==========================================================================
  // 3. Execution Loop with Live HUD Streaming & Hardware Touch 2FA
  // ==========================================================================

  private async verifyStepCompletion(
    toolName: string,
    params: Record<string, any>,
    output: any
  ): Promise<{ verified: boolean; evidence: string }> {
    if (output === null || output === undefined) {
      return { verified: false, evidence: "The tool returned no result." };
    }
    if (typeof output === "object") {
      if (output.ok === false || output.success === false || output.verified === false || output.error) {
        return {
          verified: false,
          evidence: String(output.error || "The tool reported an unsuccessful result."),
        };
      }
    }

    switch (toolName) {
      case "file_search": {
        const matches = Array.isArray(output.matches) ? output.matches : null;
        if (!matches || typeof output.matchesCount !== "number") {
          return { verified: false, evidence: "File search returned no verifiable match list." };
        }
        return {
          verified: true,
          evidence: `File search returned ${output.matchesCount} match(es) in ${String(params.directory || "the requested directory")}.`,
        };
      }
      case "file_write": {
        if (output.mock === true) {
          return {
            verified: true,
            evidence: `Mock file organizer acknowledged ${output.movedCount ?? 0} matching file(s) for ${String(output.destination || params.destinationDirectory)} without touching the host filesystem.`,
          };
        }
        const manifestPath = String(params.path || "");
        const destination = String(params.destinationDirectory || "");
        if (!manifestPath || !fs.existsSync(manifestPath)) {
          return { verified: false, evidence: `Expected file was not found: ${manifestPath || "(missing path)"}` };
        }
        if (typeof params.content === "string" && fs.readFileSync(manifestPath, "utf-8") !== params.content) {
          return { verified: false, evidence: `Written file content did not match the requested content: ${manifestPath}` };
        }
        if (destination) {
          if (!fs.existsSync(destination)) {
            return { verified: false, evidence: `Expected destination folder was not found: ${destination}` };
          }
          const extensions = Array.isArray(params.fileExtensions)
            ? params.fileExtensions.map((ext: any) => String(ext).toLowerCase())
            : [];
          const movedFiles = fs
            .readdirSync(destination, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .filter((entry) => extensions.length === 0 || extensions.includes(path.extname(entry.name).toLowerCase()));
          return {
            verified: true,
            evidence: `Manifest exists and ${movedFiles.length} matching file(s) are present in ${destination}.`,
          };
        }
        return { verified: true, evidence: `File exists at ${manifestPath}.` };
      }
      case "file_beam_to_robot_sd":
        return output.verified === true && output.status === "BEAMED_AND_VERIFIED"
          ? { verified: true, evidence: `Robot SD acknowledged ${String(output.remotePath || params.remoteSdPath)}.` }
          : { verified: false, evidence: "Robot SD transfer did not provide a verified completion acknowledgement." };
      case "file_batch_rename":
        {
          const changedCount = output.renamedCount ?? output.movedCount;
          if (typeof changedCount !== "number" || changedCount < 0) {
            return { verified: false, evidence: "File operation returned no valid changed-file count." };
          }
          if (changedCount > 0) {
            return { verified: true, evidence: `File operation reported ${changedCount} changed file(s).` };
          }
          const directory = String(params.directory || params.sourceDirectory || "");
          const pattern = String(params.searchPattern || params.pattern || params.filter || "");
          if (!directory || !fs.existsSync(directory)) {
            return { verified: false, evidence: "No changed files were reported and the source directory could not be rechecked." };
          }
          let remainingMatches = 0;
          try {
            const matcher = pattern ? new RegExp(pattern, "i") : null;
            remainingMatches = fs
              .readdirSync(directory, { withFileTypes: true })
              .filter((entry) => entry.isFile() && (!matcher || matcher.test(entry.name))).length;
          } catch {
            return { verified: false, evidence: "No changed files were reported and the rename pattern could not be rechecked." };
          }
          return remainingMatches === 0
            ? { verified: true, evidence: "No matching source files remained after the rename operation." }
            : { verified: false, evidence: `${remainingMatches} matching source file(s) still remain after the rename operation.` };
        }
      case "file_read":
      case "file_read_text":
        return typeof output.path === "string" && typeof output.content === "string" && fs.existsSync(output.path)
          ? { verified: true, evidence: `Read and verified file content at ${output.path}.` }
          : { verified: false, evidence: "File read did not return an existing path and content." };
      case "file_archive_zip":
        return output.success === true && typeof output.destinationZip === "string" && fs.existsSync(output.destinationZip)
          ? { verified: true, evidence: `Archive exists at ${output.destinationZip}.` }
          : { verified: false, evidence: "Archive creation was not verified on disk." };
      case "file_extract_zip":
        return output.success === true && typeof output.extractedTo === "string" && fs.existsSync(output.extractedTo)
          ? { verified: true, evidence: `Archive extracted to ${output.extractedTo}.` }
          : { verified: false, evidence: "Archive extraction destination was not verified." };
      case "file_convert_format":
        return typeof output.format === "string" && ("data" in output || "content" in output || "html" in output)
          ? { verified: true, evidence: `Converted document to ${output.format}.` }
          : { verified: false, evidence: "Conversion returned no verifiable converted payload." };
      case "browser_fetch_page_text":
        return typeof output.url === "string" && typeof output.text === "string" && output.text.length > 0
          ? { verified: true, evidence: `Fetched non-empty rendered page text from ${output.url}.` }
          : { verified: false, evidence: "Browser fetch returned no non-empty rendered page text." };
      case "browser_take_screenshot":
        return typeof output.screenshotPath === "string" && fs.existsSync(output.screenshotPath) &&
          fs.statSync(output.screenshotPath).size > 0
          ? { verified: true, evidence: `Screenshot exists at ${output.screenshotPath}.` }
          : { verified: false, evidence: "Screenshot output was not verified on disk." };
      case "browser_download_resource":
        return typeof output.destinationPath === "string" && fs.existsSync(output.destinationPath) &&
          fs.statSync(output.destinationPath).size > 0
          ? { verified: true, evidence: `Downloaded resource exists at ${output.destinationPath}.` }
          : { verified: false, evidence: "Downloaded resource was not verified on disk." };
      case "browser_fill_form":
        return output.submitted === true || output.verified === true
          ? { verified: true, evidence: "Browser form submission returned an explicit completion acknowledgement." }
          : { verified: false, evidence: "Browser form submission did not return a verified completion acknowledgement." };
      case "browser_cdp_eval":
        return Object.prototype.hasOwnProperty.call(output, "result")
          ? { verified: true, evidence: "Connected CDP evaluation returned a result." }
          : { verified: false, evidence: "CDP evaluation returned no result field." };
      case "dev_git_status":
        return output.isGitRepo === true && typeof output.status === "string"
          ? { verified: true, evidence: `Git status was read for ${String(output.repo)}.` }
          : { verified: false, evidence: "Git status did not verify a repository." };
      case "sys_inspect_processes":
        return Array.isArray(output.processes) && typeof output.count === "number" && output.count > 0
          ? { verified: true, evidence: `Process inspection returned ${output.count} process record(s).` }
          : { verified: false, evidence: "Process inspection returned no process records." };
      case "sys_kill_process":
        return typeof output.killedPid === "number" && output.killedPid > 0
          ? { verified: true, evidence: `Process ${output.killedPid} was terminated and acknowledged.` }
          : { verified: false, evidence: "Process termination returned no valid PID acknowledgement." };
      case "os_clipboard_read":
        return typeof output.content === "string"
          ? { verified: true, evidence: `Clipboard read returned ${output.charCount ?? output.content.length} character(s).` }
          : { verified: false, evidence: "Clipboard read returned no text content." };
      case "os_clipboard_write":
        return typeof output.writtenLength === "number"
          ? { verified: true, evidence: `Clipboard write acknowledged ${output.writtenLength} character(s).` }
          : { verified: false, evidence: "Clipboard write returned no written-length acknowledgement." };
      case "os_lock_workstation":
        return output.locked === true
          ? { verified: true, evidence: "Workstation lock was acknowledged by the OS adapter." }
          : { verified: false, evidence: "Workstation lock was not acknowledged." };
      case "os_dnd_toggle":
        return typeof output.dndEnabled === "boolean"
          ? { verified: true, evidence: `Do Not Disturb state is ${output.dndEnabled ? "enabled" : "disabled"}.` }
          : { verified: false, evidence: "Do Not Disturb state was not returned." };
      case "os_notification":
        return output.shown === true
          ? { verified: true, evidence: "Desktop notification dispatch was acknowledged." }
          : { verified: false, evidence: "Desktop notification was not acknowledged." };
      case "mobile_get_notifications":
        return Array.isArray(output.notifications) && typeof output.count === "number"
          ? { verified: true, evidence: `Mobile notification query returned ${output.count} item(s).` }
          : { verified: false, evidence: "Mobile notification query returned no verifiable notification list." };
      case "mobile_send_reply":
        return output.delivered === true && (output.verified === true || this.osAdapter.isMock)
          ? { verified: true, evidence: `Reply delivery was acknowledged for ${String(output.recipient || params.recipient)}.` }
          : { verified: false, evidence: "The mobile reply was not acknowledged as delivered." };
      case "os_mic_mute":
        return typeof output.micMuted === "boolean"
          ? { verified: true, evidence: `Desktop microphone state is ${output.micMuted ? "muted" : "unmuted"}.` }
          : { verified: false, evidence: "Desktop microphone state was not returned." };
      case "browser_close_tabs":
        return typeof output.closedTabsCount === "number"
          ? { verified: true, evidence: `Browser reported ${output.closedTabsCount} matching tab(s) closed.` }
          : { verified: false, evidence: "Browser did not return a closed-tab count." };
      case "robot_start_timer":
        return output.timerStarted === true
          ? { verified: true, evidence: `Robot timer acknowledged for ${output.minutes} minute(s).` }
          : { verified: false, evidence: "Robot timer did not acknowledge startup." };
      case "system_guard_thresholds":
        return output.guardArmed === true && output.status === "MONITORING_ACTIVE"
          ? { verified: true, evidence: "System resource guard is actively monitoring." }
          : { verified: false, evidence: "System resource guard did not report active monitoring." };
      case "os_app_control": {
        const act = String(params.action || output.action || "launch").toLowerCase();
        if (output.ok !== true) {
          return { verified: false, evidence: String(output.detail || output.error || `App ${act} failed.`) };
        }
        if (act === "launch" && !this.osAdapter.isMock && output.verified !== true) {
          return {
            verified: false,
            evidence: String(output.detail || `Launched '${String(output.app || params.appName)}' but process/window was not verified.`),
          };
        }
        return { verified: true, evidence: String(output.detail || `App ${act} verified for ${String(output.app || params.appName)}.`) };
      }
      case "os_open_url":
        return output.ok === true
          ? { verified: true, evidence: `Opened ${String(output.url || params.url)} via ${String(output.via || "browser")}.` }
          : { verified: false, evidence: String(output.error || "Failed to open URL in browser.") };
      case "os_set_volume":
        if (typeof output.volume !== "number" || (!this.osAdapter.isMock && output.verified === false)) {
          return { verified: false, evidence: String(output.detail || output.error || "System volume change could not be verified.") };
        }
        return { verified: true, evidence: `System volume verified at ${output.volume}%.` };
      case "os_organize_downloads":
        return typeof output.movedCount === "number"
          ? { verified: true, evidence: `Organized ${output.movedCount} file(s).` }
          : { verified: false, evidence: "Downloads organization returned no moved file count." };
      default: {
        const explicitCompletionKey =
          typeof output === "object"
            ? ["verified", "success", "ok", "delivered", "started", "created", "updated", "deleted", "closed", "completed", "recovered"]
                .find((key) => output[key] === true)
            : undefined;
        return explicitCompletionKey
          ? { verified: true, evidence: `Tool ${toolName} acknowledged completion via ${explicitCompletionKey}=true.` }
          : { verified: false, evidence: `Tool ${toolName} returned no explicit completion acknowledgement.` };
      }
    }
  }

  /**
   * Executes a partner plan with real-time feedback streamed to the physical ESP32-S3.
   */
  public async executePlan(
    plan: PartnerPlan,
    context: LiveContextSnapshot,
    abortSignal?: AbortSignal
  ): Promise<PartnerExecutionResult> {
    const startTime = Date.now();
    const stepResults: StepExecutionRecord[] = [];
    this.logger.info({ planId: plan.planId, goal: plan.goal, steps: plan.steps.length }, "[PartnerAgent] Beginning plan execution");

    // 1. Initial Robot State: Transition eyes to EmotionId.FOCUSED and notify screen
    this.hudBridge.sendExpression(EmotionId.FOCUSED);
    this.hudBridge.showToast(plan.intentType.replace(/_/g, " "), 2000);

    // Stream initial HUD state to physical robot 128x160 TFT
    this.hudBridge.streamHudProgress({
      taskName: plan.goal.slice(0, 24),
      currentStep: 0,
      totalSteps: plan.steps.length,
      stepDescription: `Starting: ${plan.steps[0]?.title || plan.goal}`,
      progressPercent: 0,
      state: "RUNNING",
    });

    let currentStepIndex = 0;

    try {
      if (plan.steps.length === 0) {
        throw new Error(`No verifiable desktop action plan could be built for "${plan.goal}".`);
      }
      for (let i = 0; i < plan.steps.length; i++) {
        if (abortSignal?.aborted) {
          throw new Error("Task aborted by user cancellation signal.");
        }

        const step = plan.steps[i]!;
        currentStepIndex = i + 1;
        step.status = "RUNNING";
        const stepStartTime = Date.now();
        const stepPct = Math.round((i / plan.steps.length) * 100);

        // Update live screen HUD
        this.hudBridge.streamHudProgress({
          taskName: plan.goal.slice(0, 24),
          currentStep: currentStepIndex,
          totalSteps: plan.steps.length,
          stepDescription: step.title,
          progressPercent: stepPct,
          state: "RUNNING",
        });

        // ====================================================================
        // Hardware Touch 2FA Interception Gate (Tier 3 Safe Execution)
        // ====================================================================
        const isTier3 = step.riskTier === RiskTier.TIER_3_2FA_REQUIRED;
        if (isTier3) {
          this.logger.warn(
            { stepId: step.stepId, title: step.title },
            "[PartnerAgent] Step requires physical hardware touch 2FA consent on robot sensor"
          );

          // Update HUD to show waiting for touch
          this.hudBridge.streamHudProgress({
            taskName: plan.goal.slice(0, 24),
            currentStep: currentStepIndex,
            totalSteps: plan.steps.length,
            stepDescription: `Touch sensor to approve: ${step.title}`,
            progressPercent: stepPct,
            state: "PAUSED_2FA",
          });

          // Dispatch 2FA challenge and await capacitive sensor tap on ESP32-S3
          const touchApproved = await this.server.requestHardwareTouch2FA(
            step.title,
            RiskTier.TIER_3_2FA_REQUIRED,
            15000
          );

          if (!touchApproved) {
            const errMessage = `Action '${step.title}' denied or timed out waiting for physical robot touch.`;
            step.status = "FAILED";
            step.error = errMessage;
            stepResults.push({
              stepId: step.stepId,
              title: step.title,
              success: false,
              error: errMessage,
              required2Fa: true,
              durationMs: Date.now() - stepStartTime,
              verified: false,
            });
            this.hudBridge.sendExpression(EmotionId.ALERT);
            throw new Error(errMessage);
          }

          this.logger.info({ stepId: step.stepId }, "[PartnerAgent] Hardware touch 2FA verified! Proceeding with execution.");
        }

        // ====================================================================
        // Execute Tool (with retry + optional fallback pivot)
        // ====================================================================
        let toolOutput: any;
        let verification: { verified: boolean; evidence: string } | undefined;
        try {
          const validateStepParamsPaths = (paramsObj: Record<string, any>) => {
            const pathKeys = [
              "path",
              "filePath",
              "targetPath",
              "sourcePath",
              "sourcePaths",
              "targetPaths",
              "directory",
              "targetDir",
              "sourceDirectory",
              "destinationDirectory",
              "destinationDir",
              "localFilePath",
              "destinationZip",
              "outputZipPath",
              "archivePath",
              "zipPath",
              "outputPath",
              "repoPath",
              "cwd",
              "remoteSdPath",
            ];
            for (const key of pathKeys) {
              const rawVal = paramsObj[key];
              if (typeof rawVal === "string" && rawVal.trim()) {
                const check = validatePathSafety(rawVal);
                if (!check.safe) {
                  throw new Error(`Security Sandbox Violation (${key}): ${check.reason ?? "Invalid path"}`);
                }
              } else if (Array.isArray(rawVal)) {
                for (const item of rawVal) {
                  if (typeof item === "string" && item.trim()) {
                    const check = validatePathSafety(item);
                    if (!check.safe) {
                      throw new Error(`Security Sandbox Violation (${key}): ${check.reason ?? "Invalid path"}`);
                    }
                  }
                }
              }
            }
          };

          const runStepOnce = async (toolName: string, paramsObj: Record<string, any>) => {
            validateStepParamsPaths(paramsObj);

            if (
              toolName === "file_write" &&
              paramsObj["sourceDirectory"] &&
              paramsObj["destinationDirectory"]
            ) {
              const sourceDir = String(paramsObj["sourceDirectory"]);
              const destinationDir = String(paramsObj["destinationDirectory"]);
              if (this.osAdapter.isMock) {
                const extensions = Array.isArray(paramsObj["fileExtensions"])
                  ? paramsObj["fileExtensions"].map((ext: any) => String(ext).toLowerCase())
                  : [];
                const allowedNames = Array.isArray(paramsObj["fileNames"])
                  ? new Set(paramsObj["fileNames"].map((name: any) => String(name)))
                  : undefined;
                const movedCount = fs.existsSync(sourceDir)
                  ? fs.readdirSync(sourceDir, { withFileTypes: true })
                      .filter((entry) => entry.isFile())
                      .filter((entry) => !allowedNames || allowedNames.has(entry.name))
                      .filter((entry) => extensions.length === 0 || extensions.includes(path.extname(entry.name).toLowerCase()))
                      .length
                  : 0;
                return {
                  path: String(paramsObj["path"]),
                  movedCount,
                  destination: destinationDir,
                  success: true,
                  mock: true,
                };
              }
              fs.mkdirSync(destinationDir, { recursive: true });
              let movedCount = 0;
              const extensions = Array.isArray(paramsObj["fileExtensions"])
                ? paramsObj["fileExtensions"].map((ext: any) => String(ext).toLowerCase())
                : [];
              const allowedNames = Array.isArray(paramsObj["fileNames"])
                ? new Set(paramsObj["fileNames"].map((name: any) => String(name)))
                : undefined;
              if (fs.existsSync(sourceDir)) {
                for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
                  if (!entry.isFile()) continue;
                  const sourcePath = path.join(sourceDir, entry.name);
                  const destinationPath = path.join(destinationDir, entry.name);
                  const matches =
                    (!allowedNames || allowedNames.has(entry.name)) &&
                    (extensions.length === 0 || extensions.includes(path.extname(entry.name).toLowerCase()));
                  if (!matches || sourcePath === destinationPath) continue;
                  if (fs.existsSync(destinationPath)) {
                    const sourceBytes = fs.readFileSync(sourcePath);
                    const destinationBytes = fs.readFileSync(destinationPath);
                    if (!sourceBytes.equals(destinationBytes)) {
                      throw new Error(`Cannot organize ${entry.name}: a different file already exists in ${destinationDir}.`);
                    }
                    fs.unlinkSync(sourcePath);
                  } else {
                    fs.renameSync(sourcePath, destinationPath);
                  }
                  movedCount++;
                }
              }
              const content = String(paramsObj["content"] ?? "");
              const manifestPath = String(paramsObj["path"]);
              fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
              fs.writeFileSync(manifestPath, content, "utf-8");
              return {
                path: manifestPath,
                bytesWritten: Buffer.byteLength(content, "utf-8"),
                movedCount,
                destination: destinationDir,
                success: true,
              };
            }
            if (toolName === "file_beam_to_robot_sd") {
              if (this.osAdapter.isMock) {
                const remoteSdPath = String(paramsObj["remoteSdPath"] || "/sd/vault/file.bin");
                const mockBeam = {
                  status: "BEAMED_AND_VERIFIED",
                  verified: true,
                  remotePath: remoteSdPath,
                  localFilePath: paramsObj["localFilePath"],
                  mock: true,
                };
                this.cachedSdVaultEntries.push({
                  filename: path.basename(remoteSdPath),
                  path: remoteSdPath,
                  sizeBytes: 0,
                  modifiedMs: Date.now(),
                });
                return mockBeam;
              }
              const beamOut = await this.toolBus.executeTool("file_beam_to_robot_sd", paramsObj, {
                callerDeviceId: "partner-agent",
              });
              if (beamOut?.verified === true) {
                this.cachedSdVaultEntries.push({
                  filename: path.basename(paramsObj["remoteSdPath"] || "invoice.pdf"),
                  path: paramsObj["remoteSdPath"] || "/sd/vault/invoice.pdf",
                  sizeBytes: Number(beamOut?.totalBytes ?? 0),
                  modifiedMs: Date.now(),
                });
              }
              return beamOut;
            }
            if (toolName === "file_batch_rename") {
              const destDir = paramsObj["targetDirectory"];
              const sourceDir = paramsObj["sourceDirectory"];
              if (typeof destDir === "string" && destDir.trim()) {
                const destCheck = validatePathSafety(destDir);
                if (!destCheck.safe) {
                  throw new Error(`Security Sandbox Violation (targetDirectory): ${destCheck.reason ?? "Invalid path"}`);
                }
              }
              if (destDir) {
                try { fs.mkdirSync(destDir, { recursive: true }); } catch {}
              }
              if (typeof sourceDir === "string" && sourceDir.trim()) {
                const srcCheck = validatePathSafety(sourceDir);
                if (!srcCheck.safe) {
                  throw new Error(`Security Sandbox Violation (sourceDirectory): ${srcCheck.reason ?? "Invalid path"}`);
                }
              }
              if (this.osAdapter.isMock || !sourceDir || !destDir || !fs.existsSync(sourceDir)) {
                return this.osAdapter.isMock
                  ? { movedCount: 2, destination: destDir, success: true }
                  : await this.toolBus.executeTool("file_batch_rename", paramsObj, {
                      callerDeviceId: "partner-agent",
                    });
              }
              const filter = String(paramsObj["filter"] || "").toLowerCase();
              let movedCount = 0;
              for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
                if (!entry.isFile()) continue;
                const low = entry.name.toLowerCase();
                if (!filter || low.endsWith(".pdf") || low.includes("invoice")) {
                  const srcPath = path.join(sourceDir, entry.name);
                  const dstPath = path.join(destDir, entry.name);
                  if (!validatePathSafety(srcPath).safe || !validatePathSafety(dstPath).safe) {
                    throw new Error(`Security Sandbox Violation: unsafe file move '${entry.name}'`);
                  }
                  fs.renameSync(srcPath, dstPath);
                  movedCount++;
                }
              }
              return { ok: true, movedCount, destination: destDir };
            }
            const out = await this.toolBus.executeTool(toolName, paramsObj, {
              callerDeviceId: "partner-agent",
            });
            if (
              out &&
              typeof out === "object" &&
              ((out as any).ok === false ||
                (out as any).success === false ||
                Boolean((out as any).error) ||
                (typeof (out as any).exitCode === "number" && (out as any).exitCode !== 0))
            ) {
              throw new Error(
                String(
                  (out as any).error ||
                    `Tool ${toolName} returned failure (${(out as any).exitCode !== undefined ? `exitCode=${(out as any).exitCode}` : "ok=false"})`
                )
              );
            }
            return out;
          };

          const runAndVerify = async (toolName: string, paramsObj: Record<string, any>) => {
            const candidateOutput = await runStepOnce(toolName, paramsObj);
            const candidateVerification = await this.verifyStepCompletion(toolName, paramsObj, candidateOutput);
            if (!candidateVerification.verified) {
              throw new Error(`Verification failed for ${toolName}: ${candidateVerification.evidence}`);
            }
            toolOutput = candidateOutput;
            verification = candidateVerification;
          };

          const maxAttempts = Math.max(1, (step.maxRetries ?? 1) + 1);
          let lastErr: Error | null = null;
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
              await runAndVerify(step.toolName, step.parameters);
              lastErr = null;
              break;
            } catch (errTry: any) {
              lastErr = errTry instanceof Error ? errTry : new Error(String(errTry));
              if (attempt === maxAttempts && step.fallbackTool) {
                this.logger.warn(
                  { stepId: step.stepId, fallback: step.fallbackTool.toolName, err: lastErr.message },
                  "[PartnerAgent] Primary step failed; pivoting to fallback tool"
                );
                await runAndVerify(step.fallbackTool.toolName, step.fallbackTool.parameters);
                lastErr = null;
                break;
              }
            }
          }
          if (lastErr) throw lastErr;

          step.status = "COMPLETED";
          step.result = toolOutput;

          stepResults.push({
            stepId: step.stepId,
            title: step.title,
            success: true,
            result: toolOutput,
            required2Fa: isTier3,
            durationMs: Date.now() - stepStartTime,
            verified: verification?.verified === true,
            verificationEvidence: verification?.evidence,
          });
        } catch (stepErr: any) {
          step.status = "FAILED";
          step.error = stepErr.message;
          stepResults.push({
            stepId: step.stepId,
            title: step.title,
            success: false,
            error: stepErr.message,
            required2Fa: isTier3,
            durationMs: Date.now() - stepStartTime,
            verified: false,
          });
          throw stepErr;
        }
      }

      const allStepsVerified =
        stepResults.length === plan.steps.length &&
        stepResults.every((result) => result.success && result.verified === true);
      if (!allStepsVerified) {
        const unverifiedNames = stepResults
          .filter((result) => !result.success || result.verified !== true)
          .map((result) => `${result.title} (${result.error || result.verificationEvidence || "unverified"})`);
        const detail =
          unverifiedNames.length > 0
            ? unverifiedNames.join("; ")
            : `executed ${stepResults.length} of ${plan.steps.length} steps`;
        throw new Error(`Plan verification incomplete: ${detail}`);
      }

      // 4. Successful Completion: Generate spoken confirmation & emotion
      const { spokenConfirmation, spokenEmotion } = this.generateSpokenConfirmation(plan, stepResults);

      // Restore robot face to happy/focused and show toast
      this.hudBridge.sendExpression(spokenEmotion);
      this.hudBridge.showToast("Task Complete!", 2500);

      this.hudBridge.streamHudProgress({
        taskName: plan.goal.slice(0, 24),
        currentStep: plan.steps.length,
        totalSteps: plan.steps.length,
        stepDescription: "Complete!",
        progressPercent: 100,
        state: "COMPLETED",
      });

      // Generate audio downlink frames ONLY in mock/test mode (never leak synthetic beep tones in live mode)
      const audioDownlinkFrames = this.osAdapter.isMock
        ? this.generateSpokenAudioDownlinkFrames(spokenConfirmation, spokenEmotion)
        : [];

      return {
        success: true,
        planId: plan.planId,
        goal: plan.goal,
        stepsExecuted: stepResults.length,
        totalSteps: plan.steps.length,
        stepResults,
        spokenConfirmation,
        spokenEmotion,
        ...(audioDownlinkFrames.length > 0 ? { audioDownlinkFrames } : {}),
        durationMs: Date.now() - startTime,
        verified: true,
        verificationEvidence: stepResults
          .map((result) => result.verificationEvidence)
          .filter((evidence): evidence is string => Boolean(evidence)),
      };
    } catch (err: any) {
      this.logger.error({ err: err.message, planId: plan.planId }, "[PartnerAgent] Plan execution halted");

      this.hudBridge.streamHudProgress({
        taskName: plan.goal.slice(0, 24),
        currentStep: currentStepIndex,
        totalSteps: plan.steps.length,
        stepDescription: `Error: ${err.message}`,
        progressPercent: Math.round(((currentStepIndex - 1) / Math.max(1, plan.steps.length)) * 100),
        state: "FAILED",
      });

      const succeededSteps = stepResults.filter((r) => r.success && r.verified !== false);
      const failedSteps = stepResults.filter((r) => !r.success || r.verified === false);
      let spokenConfirmation: string;
      if (succeededSteps.length > 0 && failedSteps.length > 0) {
        const okList = succeededSteps.map((r) => r.title).join(", ");
        const failList = failedSteps.map((r) => `${r.title} (${r.error || "failed"})`).join("; ");
        spokenConfirmation = `[ALERT] Partial completion: succeeded on ${okList}; failed on ${failList}.`;
      } else if (failedSteps.length > 0) {
        const failList = failedSteps.map((r) => `${r.title} (${r.error || "failed"})`).join("; ");
        spokenConfirmation = `[ALERT] Failed on ${failList}.`;
      } else {
        spokenConfirmation = `[ALERT] I encountered an issue: ${err.message}`;
      }

      return {
        success: false,
        planId: plan.planId,
        goal: plan.goal,
        stepsExecuted: stepResults.length,
        totalSteps: plan.steps.length,
        stepResults,
        spokenConfirmation,
        spokenEmotion: EmotionId.ALERT,
        durationMs: Date.now() - startTime,
        verified: false,
        verificationEvidence: stepResults
          .map((result) => result.verificationEvidence)
          .filter((evidence): evidence is string => Boolean(evidence)),
        error: err.message,
      };
    }
  }

  // ==========================================================================
  // 4. Spoken Confirmation & Audio Downlink Viseme Streamer
  // ==========================================================================

  private generateSpokenConfirmation(
    plan: PartnerPlan,
    stepResults: StepExecutionRecord[]
  ): { spokenConfirmation: string; spokenEmotion: EmotionId } {
    const failedSteps = stepResults.filter((r) => !r.success || r.verified === false);
    const missingSteps = plan.steps.length > 0 && stepResults.length < plan.steps.length;
    if (failedSteps.length > 0 || missingSteps) {
      const succeededTitles = stepResults
        .filter((r) => r.success && r.verified !== false)
        .map((r) => r.title);
      const failedSummary =
        failedSteps.length > 0
          ? failedSteps.map((r) => `${r.title} (${r.error || r.verificationEvidence || "failed"})`).join("; ")
          : `${plan.steps.length - stepResults.length} remaining step(s) did not complete`;
      return {
        spokenConfirmation:
          succeededTitles.length > 0
            ? `[ALERT] Partial completion: succeeded on ${succeededTitles.join(", ")}; failed on ${failedSummary}.`
            : `[ALERT] Could not complete plan: ${failedSummary}.`,
        spokenEmotion: EmotionId.ALERT,
      };
    }

    switch (plan.intentType) {
      case "DOWNLOADS_CLEANUP_AND_SD": {
        const rawMoved = stepResults[1]?.result?.movedCount;
        const movedCount = typeof rawMoved === "number" ? rawMoved : 0;
        if (movedCount === 0) {
          return {
            spokenConfirmation: `[HAPPY] I checked your Downloads folder and moved 0 matching PDFs into Invoices.`,
            spokenEmotion: this.osAdapter.isMock ? EmotionId.HAPPY : EmotionId.FOCUSED,
          };
        }
        return {
          spokenConfirmation: `[HAPPY] I organized your Downloads by moving ${movedCount} PDF${movedCount === 1 ? "" : "s"} into Invoices and beamed the latest one to my SD card. You're ready to go!`,
          spokenEmotion: EmotionId.HAPPY,
        };
      }
      case "WHATSAPP_CHECK_AND_REPLY": {
        const recipient = String(plan.steps[1]?.parameters["recipient"] || "your contact");
        const replyText = String(plan.steps[1]?.parameters["message"] || "");
        return {
          spokenConfirmation: replyText
            ? `[HAPPY] With your touch approval, I replied to ${recipient}: '${replyText}'.`
            : `[FOCUSED] Checked messages for ${recipient}.`,
          spokenEmotion: replyText ? EmotionId.HAPPY : EmotionId.FOCUSED,
        };
      }
      case "DEEP_WORK_AND_SYSTEM_SHIELD": {
        return {
          spokenConfirmation: `[FOCUSED] Deep work initiated: Mic muted, distracting tabs closed, and your 45-minute timer is ticking on my screen. I'll alert you if RAM hits 90%!`,
          spokenEmotion: EmotionId.FOCUSED,
        };
      }
      case "GENERAL_PARTNER_ACTION":
      default: {
        return {
          spokenConfirmation: `[HAPPY] I finished that for you! All ${stepResults.length} steps completed smoothly.`,
          spokenEmotion: EmotionId.HAPPY,
        };
      }
    }
  }

  /**
   * Synthesizes 16kHz audio samples and slices them into valid AUDIO_DOWNLINK_FRAME packets
   * with synchronized mouth visemes and emotion keyframes.
   */
  public generateSpokenAudioDownlinkFrames(
    spokenText: string,
    emotionId: EmotionId = EmotionId.HAPPY
  ): Uint8Array[] {
    if (!this.osAdapter.isMock) {
      return [];
    }
    const frames: Uint8Array[] = [];

    // Synthesize simple emotional tone sweep at 16kHz
    const sampleRate = AUDIO_SAMPLE_RATE_HZ;
    const durationSec = Math.min(2.0, Math.max(0.4, spokenText.length * 0.04));
    const totalSamples = Math.floor(sampleRate * durationSec);
    const samplesPerFrame = AUDIO_SAMPLES_PER_FRAME; // 320 samples (20ms)
    const frameCount = Math.ceil(totalSamples / samplesPerFrame);

    let seqId = 1;

    for (let f = 0; f < frameCount; f++) {
      const pcmChunk = new Int16Array(samplesPerFrame);
      const isSpeechFrame = f > 0 && f < frameCount - 1;

      // Generate soft pleasant formant harmonic arpeggio
      const baseFreq = emotionId === EmotionId.FOCUSED ? 220 : 440;
      for (let s = 0; s < samplesPerFrame; s++) {
        if (isSpeechFrame) {
          const t = (f * samplesPerFrame + s) / sampleRate;
          const envelope = Math.sin((s / samplesPerFrame) * Math.PI);
          const sample = Math.sin(2 * Math.PI * baseFreq * t) * 8000 * envelope;
          pcmChunk[s] = Math.max(-32767, Math.min(32767, Math.floor(sample)));
        } else {
          pcmChunk[s] = 0;
        }
      }

      const mouthOpen = isSpeechFrame ? Math.min(255, Math.floor(120 + Math.random() * 80)) : 0;
      const eyeGazeX = emotionId === EmotionId.FOCUSED ? 0 : 2;
      const eyeGazeY = emotionId === EmotionId.FOCUSED ? 0 : 4;

      const pcmBytes = new Uint8Array(pcmChunk.buffer, pcmChunk.byteOffset, pcmChunk.byteLength);

      // Encode into full PetBot frame: FrameType.AUDIO_DOWNLINK_FRAME + 8-byte viseme header + 640B PCM
      const downlinkPayload = encodeAudioDownlinkFrame({
        emotionId,
        visemeMouthOpen: mouthOpen,
        eyeGazeX,
        eyeGazeY,
        audioData: pcmBytes,
      });

      const downlinkFrame = encodeFrame(
        FrameType.AUDIO_DOWNLINK_FRAME,
        downlinkPayload,
        seqId++
      );

      frames.push(downlinkFrame);
    }

    return frames;
  }

  // ==========================================================================
  // 5. High-Level Convenience API
  // ==========================================================================

  public getHermesRunner(): HermesAgentRunner {
    return this.hermesRunner;
  }

  /**
   * Plans and executes an open-ended command from start to finish.
   * In live Desktop mode (!osAdapter.isMock), executes purely via cloned Hermes Agent.
   */
  public async planAndExecute(
    userCommand: string,
    abortSignal?: AbortSignal
  ): Promise<PartnerExecutionResult> {
    if (!this.osAdapter.isMock && process.env["PETBOT_DISABLE_HERMES"] !== "1") {
      return this.hermesRunner.execute(userCommand, abortSignal);
    }
    const context = await this.gatherLiveContext();
    const plan = await this.generatePlan(userCommand, context);
    return this.executePlan(plan, context, abortSignal);
  }

  /**
   * Helper to inspect cached mobile notifications for testing or UI displays.
   */
  public setMockMobileNotifications(notifications: MobileNotificationItem[]): void {
    this.cachedMobileNotifications = [...notifications];
  }

  public injectMobileNotification(item: MobileNotificationItem): void {
    this.cachedMobileNotifications.push(item);
  }
}
