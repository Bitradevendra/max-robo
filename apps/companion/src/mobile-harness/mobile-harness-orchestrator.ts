import {
  FrameType,
  RobotMode,
  EmotionId,
  DEFAULT_WS_PORT,
  encodeControlPayload,
  ModeTransitionSchema,
  FLAG_ACK_REQUIRED,
  type HarnessRpcReq,
  type HarnessRpcRes,
} from "@petbot/protocol";
import {
  robotConnection,
  RobotConnectionManager,
  type ConnectionState,
  type HarnessRpcContext,
  type RobotTelemetry,
} from "../services/robot-connection.js";
import { SdVaultClient } from "../services/sd-vault-client.js";
import { automationStudio } from "../services/automation-studio.js";
import { generateRawGeminiText, getSavedAiApiKey } from "../services/gemini-voice-client.js";
import type { HostedAutomationPackage } from "@petbot/widget-schema";
import {
  mobilePartnerBridge,
  MobilePartnerBridge,
  type PendingVaultFile,
  type MobileNotification,
  type SemanticNode,
  type MobileTelemetry,
} from "./mobile-partner-bridge.js";

export interface MobileHudProgressOptions {
  readonly title: string;
  readonly progressPct: number;
  readonly emotion?: EmotionId | undefined;
  readonly details?: string | undefined;
}

export type MobileHarnessStateListener = (isActive: boolean) => void;

export interface MobileGoalExecutionResult {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly completionState?: "VERIFIED" | "FAILED" | "UNVERIFIED" | "BLOCKED" | "PENDING_2FA" | undefined;
  readonly spokenReply: string;
  readonly actions?: string[] | undefined;
  readonly error?: string | undefined;
}

export type MobileGoalRunner = (goal: string) => Promise<MobileGoalExecutionResult>;

/**
 * PetBot Native Mobile Partner Harness Orchestrator
 * 
 * Manages seamless automatic handover between the Desktop Harness and Mobile Partner Harness.
 * Handles robot tool invocations (dictated voice replies, calls, navigation, accessibility UI clicks),
 * streams live HUD progress to the physical robot's 1.8" TFT display, and runs background
 * "Send & Collect" Auto-Pocket Sync to the ESP32-S3 MicroSD card.
 */
export class MobileHarnessOrchestrator {
  private static instance: MobileHarnessOrchestrator | null = null;

  private bridge: MobilePartnerBridge;
  private sdVault: SdVaultClient;
  private connection: RobotConnectionManager;
  private isMobilePartnerActive = false;
  private stateListeners = new Set<MobileHarnessStateListener>();
  private autoSyncInterval: ReturnType<typeof setInterval> | null = null;
  private unregisterConnectionListener: (() => void) | null = null;
  private unregisterRpcListener: (() => void) | null = null;
  private uiEventListeners = new Set<(event: string, payload?: Record<string, unknown>) => void>();
  private lastFailedVaultKey: string | null = null;
  private lastFailedVaultMs = 0;
  private mobileGoalRunner: MobileGoalRunner | null = null;

  public static getInstance(): MobileHarnessOrchestrator {
    if (!MobileHarnessOrchestrator.instance) {
      MobileHarnessOrchestrator.instance = new MobileHarnessOrchestrator();
    }
    return MobileHarnessOrchestrator.instance;
  }

  constructor(
    bridge: MobilePartnerBridge = mobilePartnerBridge,
    sdVault: SdVaultClient = SdVaultClient.getInstance(),
    connection: RobotConnectionManager = robotConnection
  ) {
    this.bridge = bridge;
    this.sdVault = sdVault;
    this.connection = connection;

    this.initOrchestration();
  }

  private initOrchestration(): void {
    // 1. Listen for connection changes (BLE detection or WiFi handover)
    this.unregisterConnectionListener = this.connection.onConnectionStateChange(
      (state) => this.handleConnectionStateChange(state)
    );

    // 2. Listen for incoming RPC requests from robot OR PC Desktop Harness
    this.unregisterRpcListener = this.connection.onHarnessRpcReq((req, ctx) =>
      this.handleRobotRpcRequest(req, ctx)
    );
  }

  public onStateChange(listener: MobileHarnessStateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.isMobilePartnerActive);
    return () => this.stateListeners.delete(listener);
  }

  public onUiEvent(listener: (event: string, payload?: Record<string, unknown>) => void): () => void {
    this.uiEventListeners.add(listener);
    return () => this.uiEventListeners.delete(listener);
  }

  public isActive(): boolean {
    return this.isMobilePartnerActive;
  }

  // ==========================================================================
  // Seamless Auto-Switching Architecture
  // ==========================================================================

  /**
   * Evaluates connection transitions: when the user walks away from their desk
   * (e.g. robot detects BLE connection to smartphone or desktop connection drops),
   * the Mobile Partner Harness automatically assumes the active Agentic Partner role.
   */
  public async handleConnectionStateChange(state: ConnectionState): Promise<void> {
    if (state === "BLE_FOUND" || state === "AGENTIC_ONLINE") {
      // Only take over as active partner when physical BLE/Wi-Fi hardware connects
      if (!this.isMobilePartnerActive) {
        await this.takeoverAsActivePartner("MOBILE_PARTNER_AUTO_TAKEOVER");
      }
    } else if (state === "SEARCHING" || state === "OFFLINE_SIMULATOR") {
      // Disconnected or preview-only: do not claim live partner hardware takeover
      this.setActiveState(false);
      this.stopAutoSyncWatcher();
    }
  }

  /**
   * Dispatches ModeTransition frame advertising the smartphone as the active partner.
   */
  public async takeoverAsActivePartner(reason = "MOBILE_PARTNER_AUTO_TAKEOVER"): Promise<boolean> {
    try {
      const payload = encodeControlPayload(ModeTransitionSchema, {
        targetMode: RobotMode.AGENTIC_CONNECTED,
        companionHost: "mobile-companion",
        companionPort: DEFAULT_WS_PORT,
        transitionReason: reason,
      });

      await this.connection.sendRawFrame(
        FrameType.MODE_TRANSITION,
        payload,
        FLAG_ACK_REQUIRED
      );

      this.setActiveState(true);
      this.startAutoSyncWatcher();

      // Show friendly activation greeting on the robot's 1.8" TFT screen
      await this.streamTaskProgressHud({
        title: "Mobile Partner Active",
        progressPct: 100,
        emotion: EmotionId.HAPPY,
        details: "Smartphone Paired",
      });

      return true;
    } catch (err) {
      console.warn("Failed to complete mobile partner takeover:", err);
      return false;
    }
  }

  public async yieldToDesktop(reason = "DESKTOP_HARNESS_RESUMED"): Promise<boolean> {
    this.setActiveState(false);
    this.stopAutoSyncWatcher();
    return true;
  }

  private setActiveState(active: boolean): void {
    if (this.isMobilePartnerActive !== active) {
      this.isMobilePartnerActive = active;
      for (const listener of this.stateListeners) {
        listener(active);
      }
    }
  }

  public setMobileGoalRunner(runner: MobileGoalRunner | null): void {
    this.mobileGoalRunner = runner;
  }

  // ==========================================================================
  // Robot Tool Bus (Mobile Tool Registry)
  // ==========================================================================

  /**
   * Dispatches incoming RPC tool requests routed from the ESP32-S3 robot or PC Desktop Harness,
   * replying on the exact originating WebSocket/transport channel.
   */
  public async handleRobotRpcRequest(
    req: HarnessRpcReq,
    ctx?: HarnessRpcContext
  ): Promise<HarnessRpcRes> {
    const { callId, method, params } = req;
    const sendReply = async (res: HarnessRpcRes): Promise<boolean> => {
      if (ctx?.reply) {
        return ctx.reply(res);
      }
      return this.connection.sendHarnessRpcResponse(res);
    };

    try {
      let result: Record<string, unknown> = {};

      switch (method) {
        case "mobile_get_notifications":
        case "mobile_get_unread_notifications": {
          const allNotifications = await this.bridge.getRecentNotifications();
          const appFilter = String(params.app ?? "").trim().toLowerCase();
          const notifications = appFilter
            ? allNotifications.filter(
                (n) =>
                  n.appName.toLowerCase().includes(appFilter) ||
                  n.packageName.toLowerCase().includes(appFilter)
              )
            : allNotifications;
          result = {
            completionState: "VERIFIED",
            count: notifications.length,
            notifications: notifications.map((n) => ({
              key: n.key,
              app: n.appName,
              appName: n.appName,
              sender: n.sender,
              message: n.message,
              preview: n.message.substring(0, 80),
              canReply: n.canReply,
            })),
          };
          break;
        }

        case "mobile_send_reply":
        case "mobile_reply_notification": {
          const replyText = String(params.replyText ?? params.text ?? params.message ?? "");
          if (!replyText.trim()) {
            throw new Error(`Reply text is required for ${method}`);
          }

          let key = String(params.notificationKey ?? params.key ?? "").trim();
          const targetHint = String(
            params.recipient ?? params.sender ?? params.target ?? ""
          )
            .trim()
            .toLowerCase();
          const appHint = String(params.app ?? "").trim().toLowerCase();

          if (!key && (targetHint || appHint)) {
            const notifications = await this.bridge.getRecentNotifications();
            const matches = notifications.filter((n) => {
              const targetOk =
                !targetHint ||
                n.sender.toLowerCase().includes(targetHint) ||
                n.appName.toLowerCase().includes(targetHint) ||
                n.message.toLowerCase().includes(targetHint);
              const appOk =
                !appHint ||
                n.appName.toLowerCase().includes(appHint) ||
                n.packageName.toLowerCase().includes(appHint);
              return targetOk && appOk;
            });
            const resolved = matches.find((n) => n.canReply) ?? matches[0];
            if (!resolved) {
              throw new Error(
                `No matching notification found for "${targetHint || appHint}"`
              );
            }
            key = resolved.key;
          }

          if (!key) {
            throw new Error(`notificationKey or recipient is required for ${method}`);
          }

          const success = await this.replyViaVoiceDictation(key, replyText);
          if (!success) {
            throw new Error(`Reply delivery failed for notification "${key}"`);
          }
          result = { success: true, delivered: true, notificationKey: key };
          break;
        }

        case "mobile_make_call": {
          const phone = String(params.phoneNumber ?? "").trim();
          if (!phone) {
            throw new Error("phoneNumber is required for mobile_make_call");
          }
          // A remote RPC opens the dialer and waits for explicit user
          // confirmation by default. Direct calling is opt-in.
          const direct = Boolean(params.directCall ?? false);
          await this.streamTaskProgressHud({
            title: `Calling ${phone}...`,
            progressPct: 50,
            emotion: EmotionId.HAPPY,
          });
          const success = await this.bridge.makePhoneCall(phone, direct);
          if (!success) {
            throw new Error(`Failed to initiate phone call to ${phone}`);
          }
          result = {
            success: true,
            phoneNumber: phone,
            completionState: "PENDING_CONFIRMATION",
            requiresUserAction: "CONFIRM_CALL",
          };
          break;
        }

        case "mobile_set_alarm": {
          const hour = Number(params.hour ?? 7);
          const minutes = Number(params.minutes ?? 0);
          const message = String(params.message || "PetBot Alarm");
          await this.streamTaskProgressHud({
            title: `Setting Alarm: ${hour}:${minutes.toString().padStart(2, "0")}`,
            progressPct: 80,
            emotion: EmotionId.FOCUSED,
          });
          const success = await this.bridge.setAlarm(hour, minutes, message);
          if (!success) {
            throw new Error("Failed to set alarm on mobile device");
          }
          result = {
            success: true,
            hour,
            minutes,
            message,
            completionState: "PENDING_CONFIRMATION",
            requiresUserAction: "CONFIRM_SAVE",
          };
          break;
        }

        case "mobile_set_timer": {
          const seconds = Number(params.seconds ?? 60);
          const message = String(params.message || "PetBot Timer");
          const success = await this.bridge.setTimer(seconds, message);
          if (!success) {
            throw new Error("Failed to set timer on mobile device");
          }
          result = {
            success: true,
            seconds,
            message,
            completionState: "PENDING_CONFIRMATION",
            requiresUserAction: "CONFIRM_START",
          };
          break;
        }

        case "mobile_start_nav": {
          const destination = String(params.destination ?? "").trim();
          if (!destination) {
            throw new Error("destination is required for mobile_start_nav");
          }
          const mode = (params.mode as "driving" | "walking" | "bicycling") || "driving";
          await this.streamTaskProgressHud({
            title: `Navigating to ${destination}`,
            progressPct: 70,
            emotion: EmotionId.FOCUSED,
          });
          const success = await this.bridge.startNavigation(destination, mode);
          if (!success) {
            throw new Error(`Failed to launch navigation to ${destination}`);
          }
          result = {
            success: true,
            destination,
            mode,
            completionState: "DISPATCHED",
            requiresUserAction: "START_NAVIGATION_IF_NEEDED",
          };
          break;
        }

        case "mobile_toggle_flashlight": {
          const enabled = params.enabled !== undefined ? Boolean(params.enabled) : undefined;
          const success = await this.bridge.toggleTorch(enabled);
          if (!success) {
            throw new Error("Failed to toggle mobile flashlight");
          }
          result = { success: true, enabled };
          break;
        }

        case "mobile_set_ringer": {
          const mode = (params.mode as "NORMAL" | "VIBRATE" | "SILENT") || "NORMAL";
          const success = await this.bridge.setRingerMode(mode);
          if (!success) {
            throw new Error(`Failed to set ringer mode to ${mode}`);
          }
          result = { success: true, mode };
          break;
        }

        case "mobile_media_playback": {
          const command = (params.command as any) || "PLAY_PAUSE";
          const success = await this.bridge.controlMedia(command);
          if (!success) {
            throw new Error(`Failed to send media playback command ${command}`);
          }
          result = { success: true, command, completionState: "DISPATCHED" };
          break;
        }

        case "mobile_open_app": {
          const appName = String(params.appName ?? "").trim();
          if (!appName) {
            throw new Error("appName is required for mobile_open_app");
          }
          const openRes = await this.bridge.openApp(appName);
          if (!openRes.success) {
            throw new Error(openRes.error || `Failed to open app "${appName}"`);
          }
          result = { ...openRes };
          break;
        }

        case "mobile_search_web": {
          const query = String(params.query ?? "").trim();
          if (!query) {
            throw new Error("query is required for mobile_search_web");
          }
          const target = params.target === "youtube" ? "youtube" : "google";
          const success = await this.bridge.searchWeb(query, target);
          if (!success) {
            throw new Error(`Failed to open ${target} search for "${query}"`);
          }
          result = {
            success: true,
            query,
            target,
            completionState: "PENDING_VERIFICATION",
            requiresScreenVerification: true,
          };
          break;
        }

        case "mobile_intent": {
          const intentName = String(params.intent ?? params.action ?? "").trim().toLowerCase();
          result = await this.executeMobileIntent(intentName, params);
          break;
        }

        case "mobile_dump_ui_tree":
        case "mobile_inspect_screen": {
          const tree = await this.bridge.dumpAccessibilityTree();
          result = {
            completionState: "VERIFIED",
            packageName: tree.packageName,
            timestamp: tree.timestamp,
            root: tree.root,
          };
          break;
        }

        case "mobile_click_element": {
          const nodeId = params.nodeId ? String(params.nodeId) : undefined;
          const textMatchRaw = params.textMatch ?? params.text ?? params.targetText ?? params.target;
          const textMatch = textMatchRaw ? String(textMatchRaw) : undefined;
          const resourceId = params.resourceId ? String(params.resourceId) : undefined;
          if (!nodeId && !textMatch && !resourceId) {
            throw new Error("mobile_click_element requires nodeId, textMatch, or resourceId");
          }
          const success = await this.bridge.performAccessibilityAction({
            nodeId,
            textMatch,
            resourceId,
            actionType: "CLICK",
          });
          if (!success) {
            throw new Error(
              `Click element failed: target not found or not clickable (${resourceId ?? textMatch ?? nodeId})`
            );
          }
          result = { success: true };
          break;
        }

        case "mobile_input_text": {
          const nodeId = params.nodeId ? String(params.nodeId) : undefined;
          const textMatchRaw = params.textMatch ?? params.targetField ?? params.target;
          const textMatch = textMatchRaw ? String(textMatchRaw) : undefined;
          const resourceId = params.resourceId ? String(params.resourceId) : undefined;
          if (params.text === undefined && params.actionArg === undefined) {
            throw new Error("mobile_input_text requires text or actionArg");
          }
          const actionArg = String(params.text ?? params.actionArg ?? "");
          const success = await this.bridge.performAccessibilityAction({
            nodeId,
            textMatch,
            resourceId,
            actionType: "SET_TEXT",
            actionArg,
          });
          if (!success) {
            throw new Error(
              `Input text failed: target not found or not editable (${resourceId ?? textMatch ?? nodeId ?? "target"})`
            );
          }
          result = { success: true };
          break;
        }

        case "mobile_pocket_sync": {
          const count = await this.syncPocketVault();
          result = { syncedFilesCount: count };
          break;
        }

        case "mobile_get_telemetry": {
          const telemetry = await this.bridge.getMobileTelemetry();
          result = { ...telemetry, completionState: "VERIFIED" };
          break;
        }

        case "run_automation":
        case "trigger_automation": {
          const query = String(params.automationId || params.scriptName || params.name || "").trim();
          const execRes = await this.executeSavedAutomation(query);
          if (!execRes.success) {
            throw new Error(execRes.error || `Automation "${query}" failed`);
          }
          result = execRes;
          break;
        }

        case "navigate_widget":
        case "habit_manage":
        case "save_note":
        case "pomodoro_control":
        case "start_timer":
        case "habits.sync":
        case "notes.sync":
        case "clock_sync":
        case "set_expression":
        case "TASK_PROGRESS_HUD":
        case "task_progress_hud": {
          for (const listener of this.uiEventListeners) {
            listener(method, params);
          }
          result = { relayed: true, method, params };
          break;
        }

        case "media_play_pause": {
          const ok = await this.bridge.controlMedia("PLAY_PAUSE");
          result = { success: ok };
          break;
        }

        case "ai_quick_briefing": {
          const notifs = await this.bridge.getRecentNotifications().catch(() => []);
          const summary =
            notifs.length > 0
              ? `${notifs.length} unread: ${notifs
                  .slice(0, 2)
                  .map((n) => `${n.sender} (${n.appName})`)
                  .join(", ")}`
              : "All clear! No unread notifications.";
          await this.streamTaskProgressHud({
            title: "Daily Briefing",
            progressPct: 100,
            emotion: EmotionId.HAPPY,
            details: summary.slice(0, 60),
          });
          for (const listener of this.uiEventListeners) {
            listener("ai_quick_briefing", { ...params, summary, count: notifs.length });
          }
          result = { success: true, summary, count: notifs.length };
          break;
        }

        case "vault.quickBeam": {
          const synced = await this.syncPocketVault();
          result = { success: true, syncedFilesCount: synced, fileId: params.fileId, filename: params.filename };
          break;
        }

        case "mobile_execute_goal": {
          const goal = String(params.goal ?? params.command ?? params.message ?? "").trim();
          if (!goal) {
            throw new Error("goal is required for mobile_execute_goal");
          }
          if (!this.mobileGoalRunner) {
            throw new Error("Mobile goal runner is not initialized yet");
          }
          const goalRes = await this.mobileGoalRunner(goal);
          if (!goalRes.ok) {
            throw new Error(goalRes.error || goalRes.spokenReply || "Mobile goal execution failed");
          }
          result = {
            ok: goalRes.ok,
            verified: goalRes.verified,
            completionState: goalRes.completionState ?? (goalRes.verified ? "VERIFIED" : "UNVERIFIED"),
            spokenReply: goalRes.spokenReply,
            actions: goalRes.actions ?? [],
          };
          break;
        }

        case "ui.openUpgradeSheet": {
          for (const listener of this.uiEventListeners) {
            listener("ui.openUpgradeSheet", params);
          }
          result = { success: true, opened: "PRO" };
          break;
        }

        default: {
          const unknownErr: HarnessRpcRes = {
            callId,
            success: false,
            error: `Unknown mobile tool method: ${method}`.slice(0, 250),
          };
          await sendReply(unknownErr);
          return unknownErr;
        }
      }

      const response: HarnessRpcRes = {
        callId,
        success: true,
        result,
      };

      await sendReply(response);
      return response;
    } catch (err: any) {
      const msg = err?.message || String(err);
      const errorResponse: HarnessRpcRes = {
        callId,
        success: false,
        error: msg.slice(0, 250),
      };
      await sendReply(errorResponse);
      return errorResponse;
    }
  }

  private async executeMobileIntent(
    intentName: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    switch (intentName) {
      case "open_app": {
        const appName = String(params.appName ?? params.app ?? params.name ?? "").trim();
        if (!appName) {
          throw new Error("mobile_intent(open_app) requires appName");
        }
        const openRes = await this.bridge.openApp(appName);
        if (!openRes.success) {
          throw new Error(openRes.error || `Failed to open app "${appName}"`);
        }
        return { ...openRes, intent: "open_app" };
      }

      case "call": {
        const phoneNumber = String(params.phoneNumber ?? params.phone ?? params.number ?? "").trim();
        if (!phoneNumber) {
          throw new Error("mobile_intent(call) requires phoneNumber");
        }
        // Keep remote intent calls confirmation-based unless explicitly opted in.
        const directCall = Boolean(params.directCall ?? false);
        const ok = await this.bridge.makePhoneCall(phoneNumber, directCall);
        if (!ok) {
          throw new Error(`Failed to place call to ${phoneNumber}`);
        }
        return {
          success: true,
          intent: "call",
          phoneNumber,
          directCall,
          completionState: directCall ? "DISPATCHED" : "PENDING_CONFIRMATION",
          ...(directCall ? {} : { requiresUserAction: "CONFIRM_CALL" }),
        };
      }

      case "alarm": {
        const hour = Number(params.hour ?? 7);
        const minutes = Number(params.minutes ?? params.minute ?? 0);
        const message = String(params.message ?? params.label ?? "PetBot Alarm");
        // Do not silently save an alarm from a remote task by default.
        const skipUi = params.skipUi !== undefined ? Boolean(params.skipUi) : false;
        const ok = await this.bridge.setAlarm(hour, minutes, message, skipUi);
        if (!ok) {
          throw new Error("Failed to set mobile alarm");
        }
        return {
          success: true,
          intent: "alarm",
          hour,
          minutes,
          message,
          completionState: skipUi ? "DISPATCHED" : "PENDING_CONFIRMATION",
          ...(skipUi ? {} : { requiresUserAction: "CONFIRM_SAVE" }),
        };
      }

      case "timer": {
        const seconds =
          params.seconds !== undefined
            ? Number(params.seconds)
            : params.minutes !== undefined
              ? Number(params.minutes) * 60
              : 60;
        const message = String(params.message ?? params.label ?? "PetBot Timer");
        // Do not silently start a timer from a remote task by default.
        const skipUi = params.skipUi !== undefined ? Boolean(params.skipUi) : false;
        const ok = await this.bridge.setTimer(seconds, message, skipUi);
        if (!ok) {
          throw new Error("Failed to set mobile timer");
        }
        return {
          success: true,
          intent: "timer",
          seconds,
          message,
          completionState: skipUi ? "DISPATCHED" : "PENDING_CONFIRMATION",
          ...(skipUi ? {} : { requiresUserAction: "CONFIRM_START" }),
        };
      }

      case "navigate": {
        const destination = String(
          params.destination ?? params.address ?? params.target ?? ""
        ).trim();
        if (!destination) {
          throw new Error("mobile_intent(navigate) requires destination");
        }
        const mode = (params.mode as "driving" | "walking" | "bicycling") || "driving";
        const ok = await this.bridge.startNavigation(destination, mode);
        if (!ok) {
          throw new Error(`Failed to start navigation to ${destination}`);
        }
        return { success: true, intent: "navigate", destination, mode };
      }

      case "torch": {
        const enabled = params.enabled !== undefined ? Boolean(params.enabled) : undefined;
        const ok = await this.bridge.toggleTorch(enabled);
        if (!ok) {
          throw new Error("Failed to toggle mobile flashlight");
        }
        return { success: true, intent: "torch", enabled };
      }

      case "ringer": {
        const mode = String(params.mode ?? "NORMAL").toUpperCase() as
          | "NORMAL"
          | "VIBRATE"
          | "SILENT";
        if (!["NORMAL", "VIBRATE", "SILENT"].includes(mode)) {
          throw new Error(`Invalid ringer mode: ${mode}`);
        }
        const ok = await this.bridge.setRingerMode(mode);
        if (!ok) {
          throw new Error(`Failed to set ringer mode to ${mode}`);
        }
        return { success: true, intent: "ringer", mode };
      }

      case "media": {
        const command = String(params.command ?? "PLAY_PAUSE").toUpperCase() as
          | "PLAY_PAUSE"
          | "PLAY"
          | "PAUSE"
          | "NEXT"
          | "PREVIOUS";
        if (!["PLAY_PAUSE", "PLAY", "PAUSE", "NEXT", "PREVIOUS"].includes(command)) {
          throw new Error(`Invalid media command: ${command}`);
        }
        const ok = await this.bridge.controlMedia(command);
        if (!ok) {
          throw new Error(`Failed to dispatch media command ${command}`);
        }
        return { success: true, intent: "media", command };
      }

      case "search_web": {
        const query = String(params.query ?? params.q ?? "").trim();
        if (!query) {
          throw new Error("mobile_intent(search_web) requires query");
        }
        const target = params.target === "youtube" ? "youtube" : "google";
        const ok = await this.bridge.searchWeb(query, target);
        if (!ok) {
          throw new Error(`Failed to search ${target} for "${query}"`);
        }
        return { success: true, intent: "search_web", query, target };
      }

      default:
        throw new Error(`Unknown mobile intent: ${intentName || "(empty)"}`);
    }
  }

  // ==========================================================================
  // Pillar 1: Voice Dictation Reply via Silent RemoteInput
  // ==========================================================================

  /**
   * Dictate a reply to WhatsApp, Telegram, Slack, or SMS from the robot's microphone.
   * Dispatches the RemoteInput intent in the background without unlocking or waking the phone screen!
   */
  public async replyViaVoiceDictation(notificationKey: string, replyText: string): Promise<boolean> {
    // 1. Show listening/sending HUD on the robot's screen
    await this.streamTaskProgressHud({
      title: "Dictating Reply...",
      progressPct: 35,
      emotion: EmotionId.LISTENING,
      details: replyText.substring(0, 30),
    });

    await this.streamTaskProgressHud({
      title: "Sending via RemoteInput...",
      progressPct: 75,
      emotion: EmotionId.FOCUSED,
      details: replyText.substring(0, 30),
    });

    // 2. Send via native RemoteInput
    const success = await this.bridge.sendNotificationReply(notificationKey, replyText);

    // 3. Update HUD with completion state
    if (success) {
      await this.streamTaskProgressHud({
        title: "Reply Sent!",
        progressPct: 100,
        emotion: EmotionId.HAPPY,
        details: "Silent background delivery complete",
      });
    } else {
      await this.streamTaskProgressHud({
        title: "Reply Failed",
        progressPct: 100,
        emotion: EmotionId.ALERT,
        details: "Notification expired or reply unavailable",
      });
    }

    return success;
  }

  // ==========================================================================
  // Pillar 4: Mobile "Send & Collect" Auto-Pocket Sync
  // ==========================================================================

  /**
   * Checks for files staged via the Android Share Target and streams them in
   * 16KB CRC32 chunks to the physical robot's MicroSD card.
   */
  public async syncPocketVault(): Promise<number> {
    const pendingFiles = await this.bridge.getPendingVaultFiles();
    if (pendingFiles.length === 0) {
      this.lastFailedVaultKey = null;
      return 0;
    }

    const batchKey = pendingFiles.map((f) => `${f.id}:${f.sizeBytes}`).join("|");
    const now = Date.now();
    if (this.lastFailedVaultKey === batchKey && now - this.lastFailedVaultMs < 60000) {
      return 0;
    }

    let syncedCount = 0;
    let failedCount = 0;

    for (const file of pendingFiles) {
      await this.streamTaskProgressHud({
        title: `Beaming ${file.fileName}`,
        progressPct: 10,
        emotion: EmotionId.FOCUSED,
        details: `0 / ${Math.round(file.sizeBytes / 1024)} KB`,
      });

      const rawBytes = file.bytes ?? new Uint8Array();
      if (rawBytes.byteLength === 0) {
        failedCount++;
        continue;
      }

      try {
        await this.sdVault.sendFileToRobotVault(
          {
            name: file.fileName,
            type: file.mimeType,
            bytes: rawBytes,
          },
          (progressPct) => {
            this.streamTaskProgressHud({
              title: `Beaming ${file.fileName}`,
              progressPct,
              emotion: EmotionId.FOCUSED,
              details: `${progressPct}% transferred`,
            }).catch(() => {});
          }
        );
        syncedCount++;
      } catch (err) {
        failedCount++;
        console.warn(`Pocket vault transfer failed for ${file.fileName}:`, err);
      }
    }

    // Only clear staged files once every queued file transferred cleanly
    if (syncedCount > 0 && failedCount === 0) {
      this.lastFailedVaultKey = null;
      await this.bridge.clearPendingVaultFiles();
    } else if (failedCount > 0) {
      this.lastFailedVaultKey = batchKey;
      this.lastFailedVaultMs = Date.now();
    }

    if (syncedCount > 0) {
      await this.streamTaskProgressHud({
        title: failedCount === 0 ? "Pocket Vault Synced!" : "Pocket Vault Partial",
        progressPct: 100,
        emotion: failedCount === 0 ? EmotionId.HAPPY : EmotionId.ALERT,
        details:
          failedCount === 0
            ? `${syncedCount} file(s) saved to MicroSD`
            : `${syncedCount} saved, ${failedCount} failed (retained)`,
      });
    } else if (failedCount > 0) {
      await this.streamTaskProgressHud({
        title: "Vault Sync Deferred",
        progressPct: 0,
        emotion: EmotionId.CURIOUS,
        details: "Files retained for retry",
      });
    }

    return syncedCount;
  }

  private startAutoSyncWatcher(): void {
    if (this.autoSyncInterval) return;
    this.autoSyncInterval = setInterval(() => {
      this.syncPocketVault().catch((err) => {
        console.warn("Auto-pocket sync error:", err);
      });
    }, 15000); // Check every 15s when active
  }

  private stopAutoSyncWatcher(): void {
    if (this.autoSyncInterval) {
      clearInterval(this.autoSyncInterval);
      this.autoSyncInterval = null;
    }
  }

  // ==========================================================================
  // TFT Live HUD Streamer
  // ==========================================================================

  /**
   * Dispatches live progress HUD updates to the physical robot's 1.8" TFT screen.
   */
  /**
   * Executes a real saved HostedAutomationPackage step-by-step on Mobile Partner without faking outcomes.
   */
  public async executeSavedAutomation(
    query: string
  ): Promise<{
    success: boolean;
    automationName?: string;
    stepsExecuted: number;
    totalSteps: number;
    outputs: Record<string, unknown>;
    error?: string;
  }> {
    const saved: HostedAutomationPackage[] = automationStudio.listSavedAutomations();
    const low = query.toLowerCase();
    const pkg =
      saved.find((a) => a.id.toLowerCase() === low) ??
      saved.find((a) => a.name.toLowerCase().includes(low)) ??
      (saved.length === 1 ? saved[0] : undefined);

    if (!pkg) {
      return {
        success: false,
        stepsExecuted: 0,
        totalSteps: 0,
        outputs: {},
        error: `No saved mobile automation matching "${query}". Create and save one in Studio -> Automations first.`,
      };
    }

    const vars: Record<string, unknown> = {};
    let stepsExecuted = 0;

    for (let i = 0; i < pkg.steps.length; i++) {
      const step = pkg.steps[i]!;
      await this.streamTaskProgressHud({
        title: pkg.name.slice(0, 18),
        progressPct: Math.round(((i + 1) / pkg.steps.length) * 100),
        emotion: EmotionId.FOCUSED,
        details: step.title,
      });

      if (step.payload.type === "MOBILE_TOOL") {
        const rpcRes = await this.handleRobotRpcRequest(
          {
            callId: `auto_m_${Date.now()}_${i}`,
            method: step.payload.toolName,
            params: step.payload.parameters,
          },
          { source: "robot", reply: async () => true }
        );
        if (!rpcRes.success) {
          return {
            success: false,
            automationName: pkg.name,
            stepsExecuted,
            totalSteps: pkg.steps.length,
            outputs: vars,
            error: rpcRes.error || `Mobile step "${step.title}" failed`,
          };
        }
        if (step.payload.outputVariableKey) {
          vars[step.payload.outputVariableKey] = rpcRes.result;
        }
      } else if (step.payload.type === "AI_TRANSFORM") {
        const apiKey = getSavedAiApiKey();
        if (!apiKey) {
          return {
            success: false,
            automationName: pkg.name,
            stepsExecuted,
            totalSteps: pkg.steps.length,
            outputs: vars,
            error: "AI_TRANSFORM step requires an NVIDIA or Gemini API key in Voice settings.",
          };
        }
        const inputStr = JSON.stringify(vars[step.payload.inputVariableKey] ?? "").slice(0, 3000);
        const transformed = await generateRawGeminiText(
          `${step.payload.instruction}\n\nData:\n${inputStr}`,
          `Perform ${step.payload.transformType} concisely in plain spoken sentences.`,
          apiKey,
          false
        );
        if (!transformed) {
          return {
            success: false,
            automationName: pkg.name,
            stepsExecuted,
            totalSteps: pkg.steps.length,
            outputs: vars,
            error: "Gemini AI transform returned an empty response.",
          };
        }
        vars[step.payload.outputVariableKey] = transformed;
      } else if (step.payload.type === "DESKTOP_TOOL") {
        return {
          success: false,
          automationName: pkg.name,
          stepsExecuted,
          totalSteps: pkg.steps.length,
          outputs: vars,
          error: `Step "${step.title}" requires Desktop Harness (${step.payload.toolName}), not Mobile-only mode.`,
        };
      } else if (step.payload.type === "ROBOT_ACTION") {
        await this.streamTaskProgressHud({
          title: pkg.name.slice(0, 18),
          progressPct: 100,
          emotion: EmotionId.HAPPY,
          details: String(step.payload.parameters["alertTitle"] || "Done"),
        });
      }
      stepsExecuted++;
    }

    return {
      success: true,
      automationName: pkg.name,
      stepsExecuted,
      totalSteps: pkg.steps.length,
      outputs: vars,
    };
  }

  public async streamTaskProgressHud(options: MobileHudProgressOptions): Promise<boolean> {
    const req: HarnessRpcReq = {
      callId: `hud_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      method: "TASK_PROGRESS_HUD",
      params: {
        title: options.title,
        progressPct: Math.min(100, Math.max(0, options.progressPct)),
        emotion: options.emotion ?? EmotionId.FOCUSED,
        details: options.details || "",
        source: "MOBILE_PARTNER",
      },
    };

    return this.connection.sendHarnessRpcRequest(req);
  }

  public destroy(): void {
    this.stopAutoSyncWatcher();
    if (this.unregisterConnectionListener) {
      this.unregisterConnectionListener();
      this.unregisterConnectionListener = null;
    }
    if (this.unregisterRpcListener) {
      this.unregisterRpcListener();
      this.unregisterRpcListener = null;
    }
    this.stateListeners.clear();
  }
}

export const mobileHarnessOrchestrator = MobileHarnessOrchestrator.getInstance();
