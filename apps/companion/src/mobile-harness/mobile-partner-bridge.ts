/**
 * PetBot Mobile Partner Bridge
 * 
 * TypeScript interface and runtime adapter connecting the companion app and ESP32-S3 Pet Robot
 * to native Android smartphone capabilities via Capacitor or deterministic mock fallback:
 * - Pillar 1: Intercept incoming notifications & trigger silent RemoteInput replies
 * - Pillar 2: Direct OS Intent dispatch (Calls, Alarms, Maps navigation, Torch, Ringer, Deep Links)
 * - Pillar 3: Headless semantic accessibility tree parsing and programmatic UI execution
 * - Pillar 4: Pocket Vault share receiver staging and MicroSD synchronization
 */

export interface MobileNotification {
  readonly id: string;
  readonly key: string;
  readonly packageName: string;
  readonly appName: string;
  readonly sender: string;
  readonly message: string;
  readonly postTime: number;
  readonly canReply: boolean;
  readonly category?: string | undefined;
}

export interface SemanticBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly centerX?: number | undefined;
  readonly centerY?: number | undefined;
}

export interface InteractiveUiElement {
  readonly nodeId: string;
  readonly className: string;
  readonly text?: string | undefined;
  readonly contentDescription?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly isClickable: boolean;
  readonly isEditable: boolean;
  readonly isScrollable: boolean;
  readonly bounds: SemanticBounds;
}

export interface SemanticNode {
  readonly nodeId: string;
  readonly className: string;
  readonly packageName: string;
  readonly text?: string | undefined;
  readonly contentDescription?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly isClickable: boolean;
  readonly isEditable: boolean;
  readonly isScrollable: boolean;
  readonly isVisible: boolean;
  readonly bounds: SemanticBounds;
  readonly children?: SemanticNode[] | undefined;
}

export type MobileIntentAction =
  | { readonly type: "CALL"; readonly phoneNumber: string; readonly directCall?: boolean | undefined }
  | { readonly type: "ALARM"; readonly hour: number; readonly minutes: number; readonly message?: string | undefined; readonly skipUi?: boolean | undefined }
  | { readonly type: "TIMER"; readonly seconds: number; readonly message?: string | undefined; readonly skipUi?: boolean | undefined }
  | { readonly type: "CALENDAR"; readonly title: string; readonly startTime: number; readonly endTime?: number | undefined; readonly description?: string | undefined }
  | { readonly type: "NAVIGATION"; readonly destination: string; readonly mode?: "driving" | "walking" | "bicycling" | undefined }
  | { readonly type: "MEDIA"; readonly command: "PLAY_PAUSE" | "PLAY" | "PAUSE" | "NEXT" | "PREVIOUS" }
  | { readonly type: "TORCH"; readonly enabled?: boolean | undefined }
  | { readonly type: "RINGER"; readonly mode: "NORMAL" | "VIBRATE" | "SILENT" }
  | { readonly type: "OPEN_APP"; readonly appName: string }
  | { readonly type: "PLAY_MEDIA"; readonly query: string; readonly app?: string | undefined; readonly sortByDate?: boolean | undefined }
  | { readonly type: "SEARCH_WEB"; readonly query: string; readonly target?: "google" | "youtube" | undefined; readonly sortByDate?: boolean | undefined }
  | { readonly type: "DEEP_LINK"; readonly url: string };

export interface MobilePermissionState {
  readonly bluetooth: boolean;
  readonly notifications: boolean;
  readonly microphone: boolean;
  readonly batteryOptimizationExempt: boolean;
  readonly overlay: boolean;
  readonly dndAccess: boolean;
  readonly standardApisReady: boolean;
  readonly notificationListener: boolean;
  readonly accessibilityService: boolean;
  readonly callPhone: boolean;
}

export interface MobileTelemetry {
  readonly batteryPct: number;
  readonly isCharging: boolean;
  readonly networkType: "WIFI" | "CELLULAR" | "OTHER" | "NONE";
  readonly ringerMode: "NORMAL" | "VIBRATE" | "SILENT";
  readonly torchEnabled: boolean;
  readonly permissions: MobilePermissionState;
}

export interface PendingVaultFile {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly filePath?: string | undefined;
  readonly base64Data?: string | undefined;
  readonly bytes?: Uint8Array | undefined;
  readonly stagedTimestamp: number;
}

export interface AccessibilityActionOptions {
  readonly nodeId?: string | undefined;
  readonly textMatch?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly actionType: "CLICK" | "SET_TEXT" | "SCROLL_FORWARD" | "SCROLL_BACKWARD" | "TAP_COORDS";
  readonly actionArg?: string | undefined;
}

export interface ArtemisElement {
  readonly index: number;
  readonly class: string;
  readonly package: string;
  readonly "resource-id": string;
  readonly text: string;
  readonly "content-desc": string;
  readonly bounds: string;
  readonly parsed_bounds: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  readonly normBounds: readonly [number, number, number, number];
  readonly centerX: number;
  readonly centerY: number;
  readonly clickable: boolean;
  readonly scrollable: boolean;
  readonly checkable: boolean;
  readonly checked: boolean;
  readonly enabled: boolean;
  readonly focusable: boolean;
  readonly focused: boolean;
  readonly selected: boolean;
  readonly password: boolean;
  readonly "long-clickable": boolean;
  readonly "visible-to-user": boolean;
  readonly editable?: boolean | undefined;
  readonly hint?: string | undefined;
}

export interface ArtemisSnapshotOptions {
  readonly includeScreenshot?: boolean | undefined;
  readonly wantXml?: boolean | undefined;
}

export interface ArtemisSnapshotResult {
  readonly success: boolean;
  readonly packageName: string;
  readonly activityName: string;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly hasScreenshot: boolean;
  readonly screenshotBase64: string;
  readonly screenshotMime: "image/jpeg";
  readonly elements: ArtemisElement[];
  readonly xml: string;
  readonly error?: string | undefined;
  readonly screenshotError?: string | undefined;
  readonly permissionRequired?: string | undefined;
}

export interface ArtemisTapOptions {
  readonly index?: number | undefined;
  readonly xNorm?: number | undefined;
  readonly yNorm?: number | undefined;
  readonly xPx?: number | undefined;
  readonly yPx?: number | undefined;
  readonly expectedText?: string | undefined;
  readonly expectedDesc?: string | undefined;
  readonly bounds?:
    | { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
    | readonly [number, number, number, number]
    | undefined;
  readonly longPress?: boolean | undefined;
  readonly durationMs?: number | undefined;
}

export interface ArtemisTapResult {
  readonly success: boolean;
  readonly xPx?: number | undefined;
  readonly yPx?: number | undefined;
  readonly method?: string | undefined;
  readonly error?: string | undefined;
  readonly permissionRequired?: string | undefined;
}

export interface ArtemisSwipeOptions {
  readonly direction?: "up" | "down" | "left" | "right" | undefined;
  readonly x1Norm?: number | undefined;
  readonly y1Norm?: number | undefined;
  readonly x2Norm?: number | undefined;
  readonly y2Norm?: number | undefined;
  readonly durationMs?: number | undefined;
}

export interface ArtemisSwipeResult {
  readonly success: boolean;
  readonly x1Px?: number | undefined;
  readonly y1Px?: number | undefined;
  readonly x2Px?: number | undefined;
  readonly y2Px?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly error?: string | undefined;
  readonly permissionRequired?: string | undefined;
}

export interface ArtemisTypeTextOptions {
  readonly text: string;
  readonly xNorm?: number | undefined;
  readonly yNorm?: number | undefined;
  readonly append?: boolean | undefined;
  readonly submit?: boolean | undefined;
}

export interface ArtemisTypeTextResult {
  readonly success: boolean;
  readonly textLength?: number | undefined;
  readonly submitted?: boolean | undefined;
  readonly error?: string | undefined;
  readonly permissionRequired?: string | undefined;
}

export type ArtemisGlobalActionName =
  | "back"
  | "home"
  | "recents"
  | "notifications"
  | "quick_settings";

export interface ArtemisGlobalActionResult {
  readonly success: boolean;
  readonly action: string;
  readonly error?: string | undefined;
  readonly permissionRequired?: string | undefined;
}

export interface DiscoveredMeshNode {
  readonly role: "desktop" | "robot";
  readonly host: string;
  readonly port: number;
  readonly wsPort: number;
  readonly hostname?: string | undefined;
  readonly harnessId?: string | undefined;
  readonly source: "mdns" | "lan_http" | "lan_tcp" | "web_probe";
}

export interface PhoneWakeEvent {
  readonly type: "wake_partial" | "final" | "error";
  readonly transcript: string;
  readonly error?: string | undefined;
}

export interface PhoneMicUtteranceEvent {
  readonly base64Pcm: string;
  readonly durationMs: number;
  readonly sampleRate: number;
  readonly isCommand: boolean;
  readonly isWakeSnapshot: boolean;
}

export interface PhoneCommandEndedEvent {
  readonly reason: string;
}

export type MediaSessionPlaybackState =
  | "PLAYING"
  | "PAUSED"
  | "STOPPED"
  | "BUFFERING"
  | "NONE"
  | "OTHER";

export interface MediaSessionInfo {
  readonly packageName: string;
  readonly playbackState: MediaSessionPlaybackState;
  readonly title: string;
  readonly artist: string;
  readonly positionMs: number;
}

export interface DeviceStateSnapshot {
  readonly timestamp: number;
  readonly foregroundPackage: string;
  readonly foregroundActivity: string;
  readonly accessibilityAvailable: boolean;
  readonly mediaSessionsAvailable: boolean;
  readonly mediaSessions: MediaSessionInfo[];
  readonly torchEnabled: boolean;
  readonly ringerMode: "NORMAL" | "VIBRATE" | "SILENT";
  readonly nextAlarmTriggerMs: number | null;
  readonly isMusicActive: boolean;
}

export interface MobileHarnessPlugin {
  secureStoreSet?: (options: { key: string; value: string }) => Promise<{ success: boolean; error?: string }>;
  secureStoreGet?: (options: { key: string }) => Promise<{ success: boolean; value: string | null; error?: string }>;
  secureStoreRemove?: (options: { key: string }) => Promise<{ success: boolean; error?: string }>;
  [method: string]: any;
}

export class MobilePartnerBridge {
  private static instance: MobilePartnerBridge | null = null;

  // Mock engine state for web / test execution
  private mockNotifications = new Map<string, MobileNotification>();
  private mockRepliesSent: Array<{ key: string; text: string; timestamp: number }> = [];
  private mockIntentHistory: MobileIntentAction[] = [];
  private mockTorchState = false;
  private mockRingerState: "NORMAL" | "VIBRATE" | "SILENT" = "NORMAL";
  private mockStagedFiles = new Map<string, PendingVaultFile>();
  private mockSemanticTree: SemanticNode;
  private mockArtemisElements: ArtemisElement[] = [];
  private mockMediaSessions: MediaSessionInfo[] = [];
  private mockMediaSessionsAvailable = true;
  private mockNextAlarmTriggerMs: number | null = null;
  private mockIsMusicActiveOverride: boolean | undefined = undefined;
  private notificationListeners = new Set<(notif: MobileNotification) => void>();
  private nativeNotificationListenerAttached = false;
  private phoneWakeListeners = new Set<(event: PhoneWakeEvent) => void>();
  private attachedWakePlugin: MobileHarnessPlugin | null = null;
  private nativePhoneWakeListenerRetry: ReturnType<typeof setTimeout> | null = null;
  private phoneMicUtteranceListeners = new Set<(event: PhoneMicUtteranceEvent) => void>();
  private phoneCommandEndedListeners = new Set<(event: PhoneCommandEndedEvent) => void>();
  private attachedMicPlugin: MobileHarnessPlugin | null = null;
  private nativePhoneMicListenersRetry: ReturnType<typeof setTimeout> | null = null;

  private attachNativePhoneMicListeners(): void {
    if (this.phoneMicUtteranceListeners.size === 0 && this.phoneCommandEndedListeners.size === 0) {
      return;
    }
    const plugin = this.getNativePlugin();
    if (!plugin || typeof plugin.addListener !== "function") return;
    if (this.attachedMicPlugin === plugin) return;

    this.attachedMicPlugin = plugin;
    Promise.all([
      Promise.resolve(
        plugin.addListener("phoneMicUtterance", (raw: any) => {
          if (!raw || typeof raw !== "object") return;
          const b64 = typeof raw.base64Pcm === "string" ? raw.base64Pcm : "";
          if (!b64) return;
          const evt: PhoneMicUtteranceEvent = {
            base64Pcm: b64,
            durationMs: Number(raw.durationMs || 0),
            sampleRate: Number(raw.sampleRate || 16000),
            isCommand: Boolean(raw.isCommand),
            isWakeSnapshot: Boolean(raw.isWakeSnapshot),
          };
          for (const cb of this.phoneMicUtteranceListeners) {
            try {
              cb(evt);
            } catch {
              // Isolate subscriber errors.
            }
          }
        })
      ),
      Promise.resolve(
        plugin.addListener("phoneCommandEnded", (raw: any) => {
          const evt: PhoneCommandEndedEvent = {
            reason: String(raw?.reason || "timeout_silence"),
          };
          for (const cb of this.phoneCommandEndedListeners) {
            try {
              cb(evt);
            } catch {
              // Isolate subscriber errors.
            }
          }
        })
      ),
    ]).catch(() => {
      if (this.attachedMicPlugin === plugin) {
        this.attachedMicPlugin = null;
      }
      this.scheduleNativePhoneMicListenersRetry();
    });
  }

  private scheduleNativePhoneMicListenersRetry(): void {
    if (
      this.nativePhoneMicListenersRetry ||
      (this.phoneMicUtteranceListeners.size === 0 && this.phoneCommandEndedListeners.size === 0)
    ) {
      return;
    }
    const retryDelays = [100, 500, 1500];
    let attempt = 0;
    const retry = () => {
      this.nativePhoneMicListenersRetry = null;
      if (this.phoneMicUtteranceListeners.size === 0 && this.phoneCommandEndedListeners.size === 0) {
        return;
      }
      const pluginNow = this.getNativePlugin();
      if (pluginNow && this.attachedMicPlugin === pluginNow) {
        return;
      }
      this.attachNativePhoneMicListeners();
      const pluginAfter = this.getNativePlugin();
      if ((!pluginAfter || this.attachedMicPlugin !== pluginAfter) && attempt < retryDelays.length - 1) {
        attempt += 1;
        this.nativePhoneMicListenersRetry = setTimeout(retry, retryDelays[attempt]!);
      }
    };
    this.nativePhoneMicListenersRetry = setTimeout(retry, retryDelays[attempt]!);
  }

  private attachNativePhoneWakeListener(): void {
    if (this.phoneWakeListeners.size === 0) return;
    const plugin = this.getNativePlugin();
    if (!plugin || typeof plugin.addListener !== "function") return;
    if (this.attachedWakePlugin === plugin) return;

    this.attachedWakePlugin = plugin;
    Promise.resolve(
      plugin.addListener("phoneWakeEvent", (raw: any) => {
        if (!raw || typeof raw !== "object") return;
        const tRaw = String(raw.type || "final");
        const type: PhoneWakeEvent["type"] =
          tRaw === "wake_partial" || tRaw === "error" ? tRaw : "final";
        const evt: PhoneWakeEvent = {
          type,
          transcript: String(raw.transcript || ""),
          ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        };
        for (const cb of this.phoneWakeListeners) {
          try {
            cb(evt);
          } catch {
            // One consumer must not break delivery to the remaining listeners.
          }
        }
      })
    ).catch(() => {
      if (this.attachedWakePlugin === plugin) {
        this.attachedWakePlugin = null;
      }
      this.scheduleNativePhoneWakeListenerRetry();
    });
  }

  private scheduleNativePhoneWakeListenerRetry(): void {
    if (this.nativePhoneWakeListenerRetry || this.phoneWakeListeners.size === 0) return;
    const retryDelays = [100, 500, 1500];
    let attempt = 0;
    const retry = () => {
      this.nativePhoneWakeListenerRetry = null;
      if (this.phoneWakeListeners.size === 0) return;
      const pluginNow = this.getNativePlugin();
      if (pluginNow && this.attachedWakePlugin === pluginNow) return;
      this.attachNativePhoneWakeListener();
      const pluginAfter = this.getNativePlugin();
      if ((!pluginAfter || this.attachedWakePlugin !== pluginAfter) && attempt < retryDelays.length - 1) {
        attempt += 1;
        this.nativePhoneWakeListenerRetry = setTimeout(retry, retryDelays[attempt]!);
      }
    };
    this.nativePhoneWakeListenerRetry = setTimeout(retry, retryDelays[attempt]!);
  }

  public static getInstance(): MobilePartnerBridge {
    if (!MobilePartnerBridge.instance) {
      MobilePartnerBridge.instance = new MobilePartnerBridge();
    }
    return MobilePartnerBridge.instance;
  }

  constructor() {
    this.mockSemanticTree = this.createDefaultMockSemanticTree();
    this.seedDefaultMockNotifications();
  }

  /**
   * Returns true if running within a real native Capacitor Android container.
   */
  public isNative(): boolean {
    if (typeof window === "undefined") return false;
    const cap = (window as unknown as { Capacitor?: { isPluginAvailable?: (name: string) => boolean } }).Capacitor;
    return Boolean(cap?.isPluginAvailable?.("PetBotMobileHarness"));
  }

  private getNativePlugin(): MobileHarnessPlugin | null {
    if (!this.isNative()) return null;
    return (window as any).Capacitor.Plugins.PetBotMobileHarness as MobileHarnessPlugin | null;
  }

  // ==========================================================================
  // Android Keystore AES-256-GCM Encrypted Storage
  // ==========================================================================

  public async secureStoreSet(
    key: string,
    value: string
  ): Promise<{ success: boolean; error?: string }> {
    const plugin = this.getNativePlugin();
    if (plugin?.secureStoreSet) {
      try {
        const res = await plugin.secureStoreSet({ key, value });
        return {
          success: Boolean(res?.success),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { success: false, error: "Native secure storage unavailable" };
  }

  public async secureStoreGet(
    key: string
  ): Promise<{ success: boolean; value: string | null; error?: string }> {
    const plugin = this.getNativePlugin();
    if (plugin?.secureStoreGet) {
      try {
        const res = await plugin.secureStoreGet({ key });
        return {
          success: Boolean(res?.success),
          value: typeof res?.value === "string" ? res.value : null,
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          success: false,
          value: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { success: false, value: null, error: "Native secure storage unavailable" };
  }

  public async secureStoreRemove(
    key: string
  ): Promise<{ success: boolean; error?: string }> {
    const plugin = this.getNativePlugin();
    if (plugin?.secureStoreRemove) {
      try {
        const res = await plugin.secureStoreRemove({ key });
        return {
          success: Boolean(res?.success),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { success: false, error: "Native secure storage unavailable" };
  }

  // ==========================================================================
  // Pillar 1: Notification & Message Interception + Silent Reply
  // ==========================================================================

  public async getRecentNotifications(): Promise<MobileNotification[]> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.getRecentNotifications();
      return res.notifications || [];
    }
    return Array.from(new Set(this.mockNotifications.values()));
  }

  public async sendNotificationReply(notificationKey: string, replyText: string): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.sendNotificationReply({ notificationKey, replyText });
      return Boolean(res.success);
    }

    const notif =
      this.mockNotifications.get(notificationKey) ??
      Array.from(this.mockNotifications.values()).find(
        (n) => n.key === notificationKey || n.id === notificationKey
      );
    if (!notif || !notif.canReply) {
      return false;
    }

    this.mockRepliesSent.push({
      key: notif.key,
      text: replyText,
      timestamp: Date.now(),
    });

    // Remove or mark handled
    this.mockNotifications.delete(notif.key);
    this.mockNotifications.delete(notif.id);
    return true;
  }

  public onNotificationReceived(listener: (notif: MobileNotification) => void): () => void {
    this.notificationListeners.add(listener);
    if (!this.nativeNotificationListenerAttached) {
      const plugin = this.getNativePlugin();
      if (plugin && typeof plugin.addListener === "function") {
        this.nativeNotificationListenerAttached = true;
        Promise.resolve(
          plugin.addListener("notificationPosted", (raw: any) => {
            if (!raw || typeof raw !== "object") return;
            const notif: MobileNotification = {
              id: String(raw.id || raw.key || `notif_${Date.now()}`),
              key: String(raw.key || raw.id || `notif_${Date.now()}`),
              packageName: String(raw.packageName || ""),
              appName: String(raw.appName || raw.packageName || "App"),
              sender: String(raw.sender || raw.title || ""),
              message: String(raw.message || raw.text || ""),
              postTime: typeof raw.postTime === "number" ? raw.postTime : Date.now(),
              canReply: Boolean(raw.canReply),
              category: String(raw.category || "msg"),
            };
            this.mockNotifications.set(notif.key, notif);
            for (const cb of this.notificationListeners) {
              cb(notif);
            }
          })
        ).catch(() => {
          this.nativeNotificationListenerAttached = false;
        });
      }
    }
    return () => this.notificationListeners.delete(listener);
  }

  public simulateIncomingNotification(notif: Partial<MobileNotification>): MobileNotification {
    const full: MobileNotification = {
      id: notif.id || `notif_${Date.now()}`,
      key: notif.key || `0|com.whatsapp|${Date.now()}|tag|10001`,
      packageName: notif.packageName || "com.whatsapp",
      appName: notif.appName || "WhatsApp",
      sender: notif.sender || "Alex Chen",
      message: notif.message || "Hey, are you free for a call?",
      postTime: notif.postTime || Date.now(),
      canReply: notif.canReply ?? true,
      category: notif.category || "msg",
    };
    this.mockNotifications.set(full.key, full);
    for (const listener of this.notificationListeners) {
      listener(full);
    }
    return full;
  }

  public getRepliesSent(): ReadonlyArray<{ key: string; text: string; timestamp: number }> {
    return [...this.mockRepliesSent];
  }

  // ==========================================================================
  // Pillar 2: Direct OS Intent Action Dispatcher (Zero GUI)
  // ==========================================================================

  public async dispatchIntent(action: MobileIntentAction): Promise<{ success: boolean; result?: unknown }> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      try {
        const { type, ...params } = action;
        const res = await plugin.dispatchIntentAction({ actionType: type, params });
        return { success: Boolean(res?.success), result: res };
      } catch (err) {
        return {
          success: false,
          result: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    // Mock Dispatcher Execution
    this.mockIntentHistory.push(action);

    switch (action.type) {
      case "TORCH": {
        this.mockTorchState = action.enabled ?? !this.mockTorchState;
        return { success: true, result: { torchEnabled: this.mockTorchState } };
      }
      case "RINGER": {
        this.mockRingerState = action.mode;
        return { success: true, result: { ringerMode: this.mockRingerState } };
      }
      case "CALL":
      case "ALARM":
      case "TIMER":
      case "CALENDAR":
      case "NAVIGATION":
      case "MEDIA":
      case "OPEN_APP":
      case "PLAY_MEDIA":
      case "SEARCH_WEB":
      case "DEEP_LINK":
        return { success: true, result: { executed: true, action: action.type } };
    }
  }

  public async makePhoneCall(phoneNumber: string, directCall = false): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "CALL", phoneNumber, directCall });
    return res.success;
  }

  public async setAlarm(hour: number, minutes: number, message = "PetBot Alarm", skipUi = false): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "ALARM", hour, minutes, message, skipUi });
    return res.success;
  }

  public async setTimer(seconds: number, message = "PetBot Timer", skipUi = false): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "TIMER", seconds, message, skipUi });
    return res.success;
  }

  public async createCalendarEvent(title: string, startTime: number, endTime?: number, description?: string): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "CALENDAR", title, startTime, endTime, description });
    return res.success;
  }

  public async startNavigation(destination: string, mode?: "driving" | "walking" | "bicycling"): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "NAVIGATION", destination, mode });
    return res.success;
  }

  public async controlMedia(command: "PLAY_PAUSE" | "PLAY" | "PAUSE" | "NEXT" | "PREVIOUS"): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "MEDIA", command });
    return res.success;
  }

  public async toggleTorch(enabled?: boolean): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "TORCH", enabled });
    return res.success;
  }

  public async setRingerMode(mode: "NORMAL" | "VIBRATE" | "SILENT"): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "RINGER", mode });
    return res.success;
  }

  public async openDeepLink(url: string): Promise<boolean> {
    const res = await this.dispatchIntent({ type: "DEEP_LINK", url });
    return res.success;
  }

  public async openApp(
    appName: string
  ): Promise<{ success: boolean; appName?: string | undefined; error?: string | undefined }> {
    const res = await this.dispatchIntent({ type: "OPEN_APP", appName });
    const raw = (res.result as Record<string, any> | undefined) ?? {};
    return {
      success: res.success,
      appName: typeof raw.appName === "string" ? raw.appName : appName,
      ...(typeof raw.error === "string" ? { error: raw.error } : {}),
    };
  }

  public async searchWeb(
    query: string,
    target: "google" | "youtube" = "google",
    sortByDate?: boolean
  ): Promise<boolean> {
    const res = await this.dispatchIntent({
      type: "SEARCH_WEB",
      query,
      target,
      ...(sortByDate !== undefined ? { sortByDate } : {}),
    });
    return res.success;
  }

  public async playMedia(
    query: string,
    app = "youtube",
    sortByDate?: boolean
  ): Promise<{ success: boolean; packageName?: string | undefined }> {
    const res = await this.dispatchIntent({
      type: "PLAY_MEDIA",
      query,
      app,
      ...(sortByDate !== undefined ? { sortByDate } : {}),
    });
    const raw = (res.result as Record<string, any> | undefined) ?? {};
    return {
      success: res.success,
      ...(typeof raw.packageName === "string" ? { packageName: raw.packageName } : {}),
    };
  }

  public getIntentHistory(): ReadonlyArray<MobileIntentAction> {
    return [...this.mockIntentHistory];
  }

  // ==========================================================================
  // Pillar 3: Headless Semantic Accessibility UI Tree & Actions
  // ==========================================================================

  public async dumpAccessibilityTree(): Promise<{
    root: SemanticNode;
    packageName: string;
    timestamp: number;
    interactiveElements?: InteractiveUiElement[];
  }> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      try {
        const res = await plugin.dumpAccessibilityTree();
        if (res?.tree) {
          return res.tree;
        }
      } catch {
        // fallback empty inaccessible tree instead of uncaught rejection
      }
      return {
        root: {
          nodeId: "unavailable",
          className: "android.widget.FrameLayout",
          packageName: "unavailable",
          isClickable: false,
          isEditable: false,
          isScrollable: false,
          isVisible: false,
          bounds: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
        },
        packageName: "unavailable",
        timestamp: Date.now(),
      };
    }
    return {
      root: this.mockSemanticTree,
      packageName: this.mockSemanticTree.packageName,
      timestamp: Date.now(),
    };
  }

  public async findNode(predicate: (node: SemanticNode) => boolean): Promise<SemanticNode | null> {
    const tree = await this.dumpAccessibilityTree();
    const search = (node: SemanticNode): SemanticNode | null => {
      if (predicate(node)) return node;
      if (node.children) {
        for (const child of node.children) {
          const found = search(child);
          if (found) return found;
        }
      }
      return null;
    };
    return search(tree.root);
  }

  public async findNodeByText(text: string): Promise<SemanticNode | null> {
    const lower = text.toLowerCase();
    return this.findNode(
      (n) =>
        (n.text?.toLowerCase().includes(lower) || n.contentDescription?.toLowerCase().includes(lower)) ?? false
    );
  }

  public async findNodeByResourceId(resourceId: string): Promise<SemanticNode | null> {
    return this.findNode((n) => n.resourceId === resourceId);
  }

  public async performAccessibilityAction(options: AccessibilityActionOptions): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      try {
        const res = await plugin.performAccessibilityAction(options);
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }

    // Mock Execution
    const target = options.resourceId
      ? await this.findNodeByResourceId(options.resourceId)
      : options.textMatch
      ? await this.findNodeByText(options.textMatch)
      : await this.findNode((n) => n.nodeId === options.nodeId);

    if (!target) return false;

    if (options.actionType === "CLICK" && target.isClickable) {
      return true;
    }
    if (options.actionType === "SET_TEXT" && target.isEditable) {
      return true;
    }
    if (options.actionType.startsWith("SCROLL") && target.isScrollable) {
      return true;
    }
    return false;
  }

  public async performGlobalAction(action: "BACK" | "HOME" | "RECENTS" | "NOTIFICATIONS"): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      try {
        const res = await plugin.performGlobalAction({ action });
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }
    return true;
  }

  public setMockSemanticTree(root: SemanticNode): void {
    this.mockSemanticTree = root;
    this.mockArtemisElements = [];
  }

  private buildMockArtemisElements(width = 1080, height = 2400): ArtemisElement[] {
    const elements: ArtemisElement[] = [];
    const visit = (node: SemanticNode) => {
      const hasContent = Boolean(node.text || node.contentDescription || node.resourceId);
      const isInteractive = node.isClickable || node.isEditable || node.isScrollable;
      if (hasContent || isInteractive) {
        const { left, top, right, bottom } = node.bounds;
        const centerX = Math.round((left + right) / 2);
        const centerY = Math.round((top + bottom) / 2);
        const normBounds: readonly [number, number, number, number] = [
          Math.max(0, Math.min(1000, Math.round((left * 1000) / width))),
          Math.max(0, Math.min(1000, Math.round((top * 1000) / height))),
          Math.max(0, Math.min(1000, Math.round((right * 1000) / width))),
          Math.max(0, Math.min(1000, Math.round((bottom * 1000) / height))),
        ];
        elements.push({
          index: elements.length,
          class: node.className,
          package: node.packageName,
          "resource-id": node.resourceId ?? "",
          text: node.text ?? "",
          "content-desc": node.contentDescription ?? "",
          bounds: `[${left},${top}][${right},${bottom}]`,
          parsed_bounds: { left, top, right, bottom },
          normBounds,
          centerX,
          centerY,
          clickable: node.isClickable,
          scrollable: node.isScrollable,
          checkable: false,
          checked: false,
          enabled: true,
          focusable: node.isClickable || node.isEditable,
          focused: false,
          selected: false,
          password: false,
          "long-clickable": false,
          "visible-to-user": node.isVisible,
          ...(node.isEditable ? { editable: true } : {}),
        });
      }
      if (node.children) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(this.mockSemanticTree);
    this.mockArtemisElements = elements;
    return elements;
  }

  public async artemisSnapshot(options: ArtemisSnapshotOptions = {}): Promise<ArtemisSnapshotResult> {
    const includeScreenshot = options.includeScreenshot ?? true;
    const wantXml = options.wantXml ?? false;
    const plugin = this.getNativePlugin();
    if (plugin?.artemisSnapshot) {
      try {
        const res = await plugin.artemisSnapshot({ includeScreenshot, wantXml });
        return {
          success: Boolean(res?.success),
          packageName: String(res?.packageName || ""),
          activityName: String(res?.activityName || ""),
          width: Number(res?.width || 0),
          height: Number(res?.height || 0),
          rotation: Number(res?.rotation || 0),
          hasScreenshot: Boolean(res?.hasScreenshot),
          screenshotBase64: String(res?.screenshotBase64 || ""),
          screenshotMime: "image/jpeg",
          elements: Array.isArray(res?.elements) ? (res.elements as ArtemisElement[]) : [],
          xml: String(res?.xml || ""),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
          ...(typeof res?.screenshotError === "string"
            ? { screenshotError: res.screenshotError }
            : {}),
          ...(typeof res?.permissionRequired === "string"
            ? { permissionRequired: res.permissionRequired }
            : {}),
        };
      } catch (err) {
        return {
          success: false,
          packageName: "",
          activityName: "",
          width: 0,
          height: 0,
          rotation: 0,
          hasScreenshot: false,
          screenshotBase64: "",
          screenshotMime: "image/jpeg",
          elements: [],
          xml: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const width = 1080;
    const height = 2400;
    const elements = this.buildMockArtemisElements(width, height);
    return {
      success: true,
      packageName: this.mockSemanticTree.packageName,
      activityName: `${this.mockSemanticTree.packageName}.MainActivity`,
      width,
      height,
      rotation: 0,
      hasScreenshot: false,
      screenshotBase64: "",
      screenshotMime: "image/jpeg",
      elements,
      xml: wantXml ? '<hierarchy rotation="0"></hierarchy>' : "",
    };
  }

  private resolveTapBoundsRect(
    bounds: NonNullable<ArtemisTapOptions["bounds"]>
  ): { left: number; top: number; right: number; bottom: number } {
    if (Array.isArray(bounds)) {
      return { left: bounds[0], top: bounds[1], right: bounds[2], bottom: bounds[3] };
    }
    return bounds as { left: number; top: number; right: number; bottom: number };
  }

  public async artemisTap(options: ArtemisTapOptions): Promise<ArtemisTapResult> {
    const plugin = this.getNativePlugin();
    if (plugin?.artemisTap) {
      try {
        const res = await plugin.artemisTap(options);
        return {
          success: Boolean(res?.success),
          ...(typeof res?.xPx === "number" ? { xPx: res.xPx } : {}),
          ...(typeof res?.yPx === "number" ? { yPx: res.yPx } : {}),
          ...(typeof res?.method === "string" ? { method: res.method } : {}),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
          ...(typeof res?.permissionRequired === "string"
            ? { permissionRequired: res.permissionRequired }
            : {}),
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const width = 1080;
    const height = 2400;
    let xPx: number | undefined;
    let yPx: number | undefined;
    if (typeof options.xPx === "number" && typeof options.yPx === "number") {
      xPx = Math.round(options.xPx);
      yPx = Math.round(options.yPx);
    } else if (typeof options.xNorm === "number" && typeof options.yNorm === "number") {
      xPx = Math.round((Math.max(0, Math.min(1000, options.xNorm)) / 1000) * width);
      yPx = Math.round((Math.max(0, Math.min(1000, options.yNorm)) / 1000) * height);
    } else if (typeof options.index === "number") {
      const elements =
        this.mockArtemisElements.length > 0
          ? this.mockArtemisElements
          : this.buildMockArtemisElements(width, height);
      const hit = elements.find((e) => e.index === options.index);
      if (!hit) {
        return { success: false, error: `Element index ${options.index} not found` };
      }
      if (options.expectedText) {
        const exp = options.expectedText.toLowerCase();
        if (!hit.text.toLowerCase().includes(exp) && !hit["content-desc"].toLowerCase().includes(exp)) {
          return {
            success: false,
            error: `Stale target at index ${options.index}: expected text '${options.expectedText}'`,
          };
        }
      }
      if (options.expectedDesc) {
        const expDesc = options.expectedDesc.toLowerCase();
        if (!hit["content-desc"].toLowerCase().includes(expDesc)) {
          return {
            success: false,
            error: `Stale target at index ${options.index}: expected desc '${options.expectedDesc}'`,
          };
        }
      }
      if (options.bounds) {
        const b = this.resolveTapBoundsRect(options.bounds);
        const expCx = (b.left + b.right) / 2;
        const expCy = (b.top + b.bottom) / 2;
        if (Math.abs(hit.centerX - expCx) > 48 || Math.abs(hit.centerY - expCy) > 48) {
          return {
            success: false,
            error: `Stale target at index ${options.index}: bounds shifted`,
          };
        }
      }
      xPx = hit.centerX;
      yPx = hit.centerY;
    } else if (options.bounds) {
      const b = this.resolveTapBoundsRect(options.bounds);
      xPx = Math.round((b.left + b.right) / 2);
      yPx = Math.round((b.top + b.bottom) / 2);
    } else {
      return { success: false, error: "Provide index, xNorm/yNorm, xPx/yPx, or bounds" };
    }

    return {
      success: true,
      xPx,
      yPx,
      method: options.longPress ? "mock_long_press" : "mock_tap",
    };
  }

  public async artemisSwipe(options: ArtemisSwipeOptions): Promise<ArtemisSwipeResult> {
    const plugin = this.getNativePlugin();
    if (plugin?.artemisSwipe) {
      try {
        const res = await plugin.artemisSwipe(options);
        return {
          success: Boolean(res?.success),
          ...(typeof res?.x1Px === "number" ? { x1Px: res.x1Px } : {}),
          ...(typeof res?.y1Px === "number" ? { y1Px: res.y1Px } : {}),
          ...(typeof res?.x2Px === "number" ? { x2Px: res.x2Px } : {}),
          ...(typeof res?.y2Px === "number" ? { y2Px: res.y2Px } : {}),
          ...(typeof res?.durationMs === "number" ? { durationMs: res.durationMs } : {}),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
          ...(typeof res?.permissionRequired === "string"
            ? { permissionRequired: res.permissionRequired }
            : {}),
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const width = 1080;
    const height = 2400;
    const durationMs = options.durationMs ?? 350;
    let norm: readonly [number, number, number, number] | null = null;
    if (
      typeof options.x1Norm === "number" &&
      typeof options.y1Norm === "number" &&
      typeof options.x2Norm === "number" &&
      typeof options.y2Norm === "number"
    ) {
      norm = [options.x1Norm, options.y1Norm, options.x2Norm, options.y2Norm];
    } else if (options.direction === "up") {
      norm = [500, 780, 500, 240];
    } else if (options.direction === "down") {
      norm = [500, 240, 500, 780];
    } else if (options.direction === "left") {
      norm = [820, 500, 180, 500];
    } else if (options.direction === "right") {
      norm = [180, 500, 820, 500];
    }
    if (!norm) {
      return {
        success: false,
        error: "Provide direction (up/down/left/right) or x1Norm/y1Norm/x2Norm/y2Norm",
      };
    }

    return {
      success: true,
      x1Px: Math.round((Math.max(0, Math.min(1000, norm[0])) / 1000) * width),
      y1Px: Math.round((Math.max(0, Math.min(1000, norm[1])) / 1000) * height),
      x2Px: Math.round((Math.max(0, Math.min(1000, norm[2])) / 1000) * width),
      y2Px: Math.round((Math.max(0, Math.min(1000, norm[3])) / 1000) * height),
      durationMs,
    };
  }

  public async artemisTypeText(options: ArtemisTypeTextOptions): Promise<ArtemisTypeTextResult> {
    const plugin = this.getNativePlugin();
    if (plugin?.artemisTypeText) {
      try {
        const res = await plugin.artemisTypeText(options);
        return {
          success: Boolean(res?.success),
          ...(typeof res?.textLength === "number" ? { textLength: res.textLength } : {}),
          ...(typeof res?.submitted === "boolean" ? { submitted: res.submitted } : {}),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
          ...(typeof res?.permissionRequired === "string"
            ? { permissionRequired: res.permissionRequired }
            : {}),
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const editable = await this.findNode((n) => n.isEditable);
    if (!editable) {
      return { success: false, error: "No editable input node found" };
    }
    return {
      success: true,
      textLength: options.text.length,
      submitted: Boolean(options.submit),
    };
  }

  public async artemisGlobalAction(
    action: ArtemisGlobalActionName
  ): Promise<ArtemisGlobalActionResult> {
    const plugin = this.getNativePlugin();
    if (plugin?.artemisGlobalAction) {
      try {
        const res = await plugin.artemisGlobalAction({ action });
        return {
          success: Boolean(res?.success),
          action: String(res?.action || action),
          ...(typeof res?.error === "string" ? { error: res.error } : {}),
          ...(typeof res?.permissionRequired === "string"
            ? { permissionRequired: res.permissionRequired }
            : {}),
        };
      } catch (err) {
        return {
          success: false,
          action,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { success: true, action };
  }

  // ==========================================================================
  // Pillar 4: Pocket Vault Auto-Sync & Staging
  // ==========================================================================

  public async getPendingVaultFiles(): Promise<PendingVaultFile[]> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.getPendingShareFiles();
      const files: PendingVaultFile[] = [];
      for (const f of res.files || []) {
        let bytes: Uint8Array | undefined;
        if (f.base64Data) {
          bytes = this.base64ToBytes(f.base64Data);
        }
        files.push({
          id: f.id,
          fileName: f.fileName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          filePath: f.filePath,
          base64Data: f.base64Data,
          bytes,
          stagedTimestamp: f.stagedTimestamp,
        });
      }
      return files;
    }

    return Array.from(this.mockStagedFiles.values());
  }

  public async clearPendingVaultFiles(): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.clearPendingShareFiles();
      return Boolean(res.cleared);
    }
    this.mockStagedFiles.clear();
    return true;
  }

  public stageMockFile(file: { fileName: string; mimeType: string; bytes: Uint8Array }): PendingVaultFile {
    const id = `vault_staged_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const base64 = this.bytesToBase64(file.bytes);
    const item: PendingVaultFile = {
      id,
      fileName: file.fileName,
      mimeType: file.mimeType,
      sizeBytes: file.bytes.byteLength,
      bytes: file.bytes,
      base64Data: base64,
      stagedTimestamp: Date.now(),
    };
    this.mockStagedFiles.set(id, item);
    return item;
  }

  // ==========================================================================
  // Telemetry & Standard Runtime Permissions
  // ==========================================================================

  public async checkPermissions(): Promise<MobilePermissionState> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const raw = await plugin.checkPermissions();
      return {
        bluetooth: Boolean(raw.bluetooth),
        notifications: Boolean(raw.notifications),
        microphone: raw.microphone !== undefined ? Boolean(raw.microphone) : true,
        batteryOptimizationExempt:
          raw.batteryOptimizationExempt !== undefined
            ? Boolean(raw.batteryOptimizationExempt)
            : true,
        overlay: raw.overlay !== undefined ? Boolean(raw.overlay) : true,
        dndAccess: Boolean(raw.dndAccess),
        standardApisReady: raw.standardApisReady !== false,
        notificationListener: Boolean(raw.notificationListener),
        accessibilityService: Boolean(raw.accessibilityService),
        callPhone: Boolean(raw.callPhone),
      };
    }
    return {
      bluetooth: true,
      notifications: true,
      microphone: true,
      batteryOptimizationExempt: true,
      overlay: true,
      dndAccess: true,
      standardApisReady: true,
      notificationListener: false,
      accessibilityService: false,
      callPhone: false,
    };
  }

  public async requestPermission(
    type:
      | "BLUETOOTH"
      | "NOTIFICATIONS"
      | "MICROPHONE"
      | "BATTERY_OPTIMIZATION"
      | "OVERLAY"
      | "DND"
      | "NOTIFICATION_LISTENER"
      | "ACCESSIBILITY"
      | "APP_INFO"
      | "ALL"
  ): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.requestPermission({ permission: type });
      return Boolean(res.granted ?? res.opened);
    }
    return true;
  }

  public async openAppInfoSettings(): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.openAppInfoSettings) {
      try {
        const res = await plugin.openAppInfoSettings();
        return Boolean(res?.opened ?? res?.success);
      } catch {
        return false;
      }
    }
    if (plugin?.requestPermission) {
      return this.requestPermission("APP_INFO");
    }
    return true;
  }

  public async postLocalNotification(
    title: string,
    body: string,
    id?: number
  ): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.postLocalNotification) {
      const res = await plugin.postLocalNotification({ title, body, id });
      return Boolean(res.success);
    }
    return true;
  }

  public async setBackgroundKeepAlive(enabled: boolean): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.setBackgroundKeepAlive) {
      try {
        const res = await plugin.setBackgroundKeepAlive({ enabled });
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }
    return true;
  }

  public async recognizeSpeech(
    timeoutMs = 7000,
    lang?: string
  ): Promise<{ success: boolean; transcript: string; error?: string }> {
    const plugin = this.getNativePlugin();
    if (plugin?.recognizeSpeech) {
      try {
        const res = await plugin.recognizeSpeech({
          timeoutMs,
          ...(lang ? { lang, language: lang } : {}),
        });
        return {
          success: Boolean(res?.success),
          transcript: String(res?.transcript || ""),
          ...(res?.error ? { error: String(res.error) } : {}),
        };
      } catch (err) {
        return {
          success: false,
          transcript: "",
          error: err instanceof Error ? err.message : "Speech recognition failed",
        };
      }
    }
    return { success: false, transcript: "", error: "Native speech recognizer unavailable" };
  }

  public async cancelSpeechRecognition(): Promise<void> {
    const plugin = this.getNativePlugin();
    if (plugin?.cancelSpeechRecognition) {
      try {
        await plugin.cancelSpeechRecognition();
      } catch {
        // ignore
      }
    }
  }

  public async startContinuousPhoneWake(): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.startContinuousPhoneWake) {
      try {
        // Capacitor can expose the plugin a tick after the web bundle has
        // initialized. Attach immediately before starting recognition so a
        // successful Android recognizer cannot lose its events in that window.
        this.attachNativePhoneWakeListener();
        this.attachNativePhoneMicListeners();
        const res = await plugin.startContinuousPhoneWake();
        if (!res?.success && this.attachedWakePlugin !== plugin) {
          this.scheduleNativePhoneWakeListenerRetry();
        }
        if (!res?.success && this.attachedMicPlugin !== plugin) {
          this.scheduleNativePhoneMicListenersRetry();
        }
        return Boolean(res?.success);
      } catch {
        this.scheduleNativePhoneWakeListenerRetry();
        this.scheduleNativePhoneMicListenersRetry();
        return false;
      }
    }
    return false;
  }

  public async stopContinuousPhoneWake(): Promise<void> {
    const plugin = this.getNativePlugin();
    if (plugin?.stopContinuousPhoneWake) {
      try {
        await plugin.stopContinuousPhoneWake();
      } catch {
        // ignore
      }
    }
  }

  public async pausePhoneMicWake(durationMs = 2500): Promise<void> {
    const plugin = this.getNativePlugin();
    if (plugin?.pausePhoneMicWake) {
      try {
        await plugin.pausePhoneMicWake({ durationMs });
      } catch {
        // ignore
      }
    }
  }

  public async setPhoneCommandMode(enabled: boolean, windowMs = 6000): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.setPhoneCommandMode) {
      try {
        const res = await plugin.setPhoneCommandMode({ enabled, windowMs });
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }
    return false;
  }

  public async setPhoneWakeSensitivity(sensitivity: number): Promise<boolean> {
    const plugin = this.getNativePlugin();
    if (plugin?.setPhoneWakeSensitivity) {
      try {
        const res = await plugin.setPhoneWakeSensitivity({ sensitivity });
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }
    return false;
  }

  public onPhoneWakeEvent(listener: (event: PhoneWakeEvent) => void): () => void {
    this.phoneWakeListeners.add(listener);
    this.attachNativePhoneWakeListener();
    this.scheduleNativePhoneWakeListenerRetry();
    return () => this.phoneWakeListeners.delete(listener);
  }

  public onPhoneMicUtterance(listener: (event: PhoneMicUtteranceEvent) => void): () => void {
    this.phoneMicUtteranceListeners.add(listener);
    this.attachNativePhoneMicListeners();
    this.scheduleNativePhoneMicListenersRetry();
    return () => this.phoneMicUtteranceListeners.delete(listener);
  }

  public onPhoneCommandEnded(listener: (event: PhoneCommandEndedEvent) => void): () => void {
    this.phoneCommandEndedListeners.add(listener);
    this.attachNativePhoneMicListeners();
    this.scheduleNativePhoneMicListenersRetry();
    return () => this.phoneCommandEndedListeners.delete(listener);
  }

  public async speakOutLoud(text: string, lang?: string): Promise<boolean> {
    const clean = text.trim();
    if (!clean) return false;
    const plugin = this.getNativePlugin();
    if (plugin?.speakOutLoud) {
      try {
        const res = await plugin.speakOutLoud({
          text: clean,
          ...(lang ? { lang, language: lang } : {}),
        });
        return Boolean(res?.success);
      } catch {
        return false;
      }
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(clean);
        if (lang) utterance.lang = lang;
        window.speechSynthesis.speak(utterance);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public async waitForScreenSettle(
    expectedPackage?: string,
    timeoutMs = 1500
  ): Promise<{ settled: boolean; packageName: string }> {
    const plugin = this.getNativePlugin();
    if (plugin?.waitForScreenSettle) {
      try {
        const res = await plugin.waitForScreenSettle({
          ...(expectedPackage ? { expectedPackage } : {}),
          timeoutMs,
        });
        return {
          settled: Boolean(res?.settled),
          packageName: String(res?.packageName || ""),
        };
      } catch {
        return { settled: false, packageName: "" };
      }
    }
    await new Promise((r) => setTimeout(r, Math.min(250, timeoutMs)));
    const tree = await this.dumpAccessibilityTree();
    return { settled: true, packageName: tree.packageName };
  }

  public async getMobileTelemetry(): Promise<MobileTelemetry> {
    const plugin = this.getNativePlugin();
    if (plugin) {
      const res = await plugin.getMobileTelemetry();
      const perms = res.permissions ?? (await this.checkPermissions());
      return {
        batteryPct: res.batteryPct ?? 88,
        isCharging: Boolean(res.isCharging),
        networkType: res.networkType || "WIFI",
        ringerMode: res.ringerMode || "NORMAL",
        torchEnabled: Boolean(res.torchEnabled),
        permissions: {
          bluetooth: Boolean(perms.bluetooth),
          notifications: Boolean(perms.notifications),
          microphone: Boolean(perms.microphone),
          batteryOptimizationExempt: Boolean(perms.batteryOptimizationExempt),
          overlay: Boolean(perms.overlay),
          dndAccess: Boolean(perms.dndAccess),
          standardApisReady: perms.standardApisReady !== false,
          notificationListener: Boolean(perms.notificationListener),
          accessibilityService: Boolean(perms.accessibilityService),
          callPhone: Boolean(perms.callPhone),
        },
      };
    }

    return {
      batteryPct: 88,
      isCharging: false,
      networkType: "WIFI",
      ringerMode: this.mockRingerState,
      torchEnabled: this.mockTorchState,
      permissions: {
        bluetooth: true,
        notifications: true,
        microphone: true,
        batteryOptimizationExempt: true,
        overlay: true,
        dndAccess: true,
        standardApisReady: true,
        notificationListener: false,
        accessibilityService: false,
        callPhone: false,
      },
    };
  }

  public setMockDeviceState(
    patch: Partial<
      Pick<
        DeviceStateSnapshot,
        "mediaSessions" | "mediaSessionsAvailable" | "nextAlarmTriggerMs" | "isMusicActive"
      >
    >
  ): void {
    if (patch.mediaSessions !== undefined) {
      this.mockMediaSessions = patch.mediaSessions.map((s) => ({ ...s }));
    }
    if (patch.mediaSessionsAvailable !== undefined) {
      this.mockMediaSessionsAvailable = patch.mediaSessionsAvailable;
    }
    if (patch.nextAlarmTriggerMs !== undefined) {
      this.mockNextAlarmTriggerMs = patch.nextAlarmTriggerMs;
    }
    if ("isMusicActive" in patch) {
      this.mockIsMusicActiveOverride = patch.isMusicActive;
    }
  }

  private normalizePlaybackState(raw: unknown): MediaSessionPlaybackState {
    const upper = String(raw || "").trim().toUpperCase();
    if (
      upper === "PLAYING" ||
      upper === "PAUSED" ||
      upper === "STOPPED" ||
      upper === "BUFFERING" ||
      upper === "NONE" ||
      upper === "OTHER"
    ) {
      return upper;
    }
    return "OTHER";
  }

  public async getDeviceStateSnapshot(): Promise<DeviceStateSnapshot> {
    const plugin = this.getNativePlugin();
    if (plugin?.getDeviceStateSnapshot) {
      try {
        const res = await plugin.getDeviceStateSnapshot();
        const mediaSessionsAvailable = res?.mediaSessionsAvailable !== false;
        const rawSessions =
          mediaSessionsAvailable && Array.isArray(res?.mediaSessions) ? res.mediaSessions : [];
        const mediaSessions: MediaSessionInfo[] = rawSessions.map((item: any) => ({
          packageName: String(item?.packageName ?? item?.package ?? ""),
          playbackState: this.normalizePlaybackState(item?.playbackState),
          title: String(item?.title ?? ""),
          artist: String(item?.artist ?? ""),
          positionMs:
            typeof item?.positionMs === "number" && Number.isFinite(item.positionMs)
              ? Math.max(0, item.positionMs)
              : 0,
        }));
        const rawRinger = String(res?.ringerMode || "NORMAL").toUpperCase();
        const ringerMode: DeviceStateSnapshot["ringerMode"] =
          rawRinger === "SILENT" || rawRinger === "VIBRATE" ? rawRinger : "NORMAL";
        return {
          timestamp: typeof res?.timestamp === "number" ? res.timestamp : Date.now(),
          foregroundPackage: String(res?.foregroundPackage ?? ""),
          foregroundActivity: String(res?.foregroundActivity ?? ""),
          accessibilityAvailable: Boolean(res?.accessibilityAvailable),
          mediaSessionsAvailable,
          mediaSessions,
          torchEnabled: Boolean(res?.torchEnabled),
          ringerMode,
          nextAlarmTriggerMs:
            typeof res?.nextAlarmTriggerMs === "number" && Number.isFinite(res.nextAlarmTriggerMs)
              ? res.nextAlarmTriggerMs
              : null,
          isMusicActive: Boolean(res?.isMusicActive),
        };
      } catch {
        return {
          timestamp: Date.now(),
          foregroundPackage: "",
          foregroundActivity: "",
          accessibilityAvailable: false,
          mediaSessionsAvailable: false,
          mediaSessions: [],
          torchEnabled: false,
          ringerMode: "NORMAL",
          nextAlarmTriggerMs: null,
          isMusicActive: false,
        };
      }
    }

    const mediaSessions = this.mockMediaSessionsAvailable ? [...this.mockMediaSessions] : [];
    const isMusicActive =
      this.mockIsMusicActiveOverride ??
      mediaSessions.some((s) => s.playbackState === "PLAYING");
    return {
      timestamp: Date.now(),
      foregroundPackage: this.mockSemanticTree.packageName,
      foregroundActivity: `${this.mockSemanticTree.packageName}.MainActivity`,
      accessibilityAvailable: true,
      mediaSessionsAvailable: this.mockMediaSessionsAvailable,
      mediaSessions,
      torchEnabled: this.mockTorchState,
      ringerMode: this.mockRingerState,
      nextAlarmTriggerMs: this.mockNextAlarmTriggerMs,
      isMusicActive,
    };
  }

  // ==========================================================================
  // Utilities & Seed Data
  // ==========================================================================

  private seedDefaultMockNotifications(): void {
    const now = Date.now();
    const notifs: MobileNotification[] = [
      {
        id: "101",
        key: "0|com.whatsapp|101|null|10001",
        packageName: "com.whatsapp",
        appName: "WhatsApp",
        sender: "Maya Lin",
        message: "Hey! Did you finish the ESP32 circuit assembly?",
        postTime: now - 120000,
        canReply: true,
        category: "msg",
      },
      {
        id: "102",
        key: "0|org.telegram.messenger|102|null|10002",
        packageName: "org.telegram.messenger",
        appName: "Telegram",
        sender: "Robotics Club",
        message: "Live demo starts in 15 minutes in Lab B.",
        postTime: now - 300000,
        canReply: true,
        category: "msg",
      },
      {
        id: "103",
        key: "0|com.google.android.apps.messaging|103|null|10003",
        packageName: "com.google.android.apps.messaging",
        appName: "Messages",
        sender: "+1 (555) 019-2831",
        message: "Your verification code is 492018.",
        postTime: now - 600000,
        canReply: false,
        category: "msg",
      },
    ];

    for (const notif of notifs) {
      this.mockNotifications.set(notif.key, notif);
      this.mockNotifications.set(notif.id, notif);
    }
  }

  private createDefaultMockSemanticTree(): SemanticNode {
    return {
      nodeId: "window_root",
      className: "android.widget.FrameLayout",
      packageName: "com.whatsapp",
      isClickable: false,
      isEditable: false,
      isScrollable: false,
      isVisible: true,
      bounds: { left: 0, top: 0, right: 1080, bottom: 2400, width: 1080, height: 2400 },
      children: [
        {
          nodeId: "header_title",
          className: "android.widget.TextView",
          packageName: "com.whatsapp",
          text: "Maya Lin",
          isClickable: true,
          isEditable: false,
          isScrollable: false,
          isVisible: true,
          bounds: { left: 160, top: 120, right: 600, bottom: 200, width: 440, height: 80 },
        },
        {
          nodeId: "message_list",
          className: "androidx.recyclerview.widget.RecyclerView",
          packageName: "com.whatsapp",
          resourceId: "com.whatsapp:id/conversation_list",
          isClickable: false,
          isEditable: false,
          isScrollable: true,
          isVisible: true,
          bounds: { left: 0, top: 220, right: 1080, bottom: 2150, width: 1080, height: 1930 },
          children: [
            {
              nodeId: "bubble_1",
              className: "android.widget.TextView",
              packageName: "com.whatsapp",
              text: "Hey! Did you finish the ESP32 circuit assembly?",
              isClickable: true,
              isEditable: false,
              isScrollable: false,
              isVisible: true,
              bounds: { left: 40, top: 1800, right: 800, bottom: 1950, width: 760, height: 150 },
            },
          ],
        },
        {
          nodeId: "input_box",
          className: "android.widget.EditText",
          packageName: "com.whatsapp",
          resourceId: "com.whatsapp:id/entry",
          text: "",
          contentDescription: "Type a message",
          isClickable: true,
          isEditable: true,
          isScrollable: false,
          isVisible: true,
          bounds: { left: 40, top: 2180, right: 900, bottom: 2320, width: 860, height: 140 },
        },
        {
          nodeId: "send_button",
          className: "android.widget.ImageButton",
          packageName: "com.whatsapp",
          resourceId: "com.whatsapp:id/send",
          contentDescription: "Send",
          isClickable: true,
          isEditable: false,
          isScrollable: false,
          isVisible: true,
          bounds: { left: 920, top: 2180, right: 1040, bottom: 2320, width: 120, height: 140 },
        },
      ],
    };
  }

  private bytesToBase64(bytes: Uint8Array): string {
    const maybeBuffer = (globalThis as any).Buffer;
    if (typeof maybeBuffer !== "undefined") {
      return maybeBuffer.from(bytes).toString("base64");
    }
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]!);
    }
    return btoa(binary);
  }

  private base64ToBytes(base64: string): Uint8Array {
    const maybeBuffer = (globalThis as any).Buffer;
    if (typeof maybeBuffer !== "undefined") {
      return new Uint8Array(maybeBuffer.from(base64, "base64"));
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  public async discoverMeshNodes(
    knownHosts: string[] = [],
    timeoutMs = 2000
  ): Promise<DiscoveredMeshNode[]> {
    const plugin = this.getNativePlugin();
    if (plugin?.discoverMeshNodes) {
      try {
        const res = await plugin.discoverMeshNodes({ knownHosts, timeoutMs });
        const rawNodes = Array.isArray(res?.nodes) ? res.nodes : [];
        const normalized: DiscoveredMeshNode[] = [];
        for (const item of rawNodes) {
          if (!item || typeof item.host !== "string" || !item.host.trim()) continue;
          const role = item.role === "desktop" ? "desktop" : "robot";
          const port = Number(item.port || (role === "desktop" ? 8788 : 8443));
          const wsPort = Number(item.wsPort || port);
          normalized.push({
            role,
            host: item.host.trim(),
            port,
            wsPort,
            hostname: typeof item.hostname === "string" ? item.hostname : undefined,
            harnessId: typeof item.harnessId === "string" ? item.harnessId : undefined,
            source:
              item.source === "mdns" || item.source === "lan_http" || item.source === "lan_tcp"
                ? item.source
                : "lan_http",
          });
        }
        return normalized;
      } catch {
        return [];
      }
    }

    // Web / non-native fallback: probe knownHosts and localhost Desktop Harness discovery HTTP endpoints
    if (typeof fetch !== "function" || typeof window === "undefined") {
      return [];
    }
    const candidates = Array.from(
      new Set(
        [...knownHosts, window.location?.hostname || "", "127.0.0.1", "localhost"]
          .map((h) => h.trim())
          .filter(Boolean)
      )
    );
    const results: DiscoveredMeshNode[] = [];
    await Promise.all(
      candidates.map(async (host) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(600, timeoutMs));
        try {
          const resp = await fetch(`http://${host}:8788/`, {
            method: "GET",
            signal: controller.signal,
          });
          if (!resp.ok) return;
          const data = (await resp.json()) as Record<string, unknown>;
          if (data?.service === "petbot-desktop-harness") {
            const wsPort = Number(data.wsPort || data.port || 8788);
            const resolvedHost =
              typeof data.localIp === "string" && data.localIp.trim() && host === "petbot.local"
                ? data.localIp.trim()
                : host;
            results.push({
              role: "desktop",
              host: resolvedHost,
              port: wsPort,
              wsPort,
              hostname: typeof data.hostname === "string" ? data.hostname : undefined,
              harnessId: typeof data.harnessId === "string" ? data.harnessId : undefined,
              source: "web_probe",
            });
          }
        } catch {
          // Host not reachable
        } finally {
          clearTimeout(timer);
        }
      })
    );
    return results;
  }
}

export const mobilePartnerBridge = MobilePartnerBridge.getInstance();
