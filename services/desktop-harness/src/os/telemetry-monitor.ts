import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import si from "systeminformation";
import pino from "pino";

const execFileAsync = promisify(execFile);
import {
  FrameType,
  encodeControlPayload,
  HarnessRpcReqSchema,
  type HarnessRpcReq,
} from "@petbot/protocol";
import type { HarnessServer } from "../transport/harness-server.js";

export interface TelemetrySnapshot {
  actionId: "TELEMETRY_SYNC";
  cpuLoadPct: number;
  ramUsedPct: number;
  gpuLoadPct: number;
  cpuPercent: number;
  ramPercent: number;
  gpuPercent: number;
  cpuTempC: number;
  gpuTempC: number;
  cpuGhz: number;
  ramUsedGb: number;
  ramTotalGb: number;
  vramUsedGb: number;
  vramTotalGb: number;
  gpuClockMhz: number;
  gpuPowerW: number;
  fanRpm: number;
  netRxKBps: number;
  netTxKBps: number;
  batteryPct: number;
  activeWindowTitle: string;
  activeAppName: string;
  activeWindow: string;
  activeApp: string;
  inMeeting: boolean;
  meetingActive: boolean;
  inDeepWorkIde: boolean;
  deepWorkActive: boolean;
  mediaPlaying: boolean;
  mediaTrack: string;
  unreadNotifications: number;
  timestampMs: number;
}

export interface TelemetryMonitorOptions {
  pollingIntervalMs?: number | undefined;
  server?: HarnessServer | undefined;
  logger?: pino.Logger | undefined;
  mock?: boolean | undefined;
}

/**
 * Real-time PC telemetry broadcaster and Smart Meeting / Deep-Work detector.
 */
export class TelemetryMonitor extends EventEmitter {
  private readonly pollingIntervalMs: number;
  private server: HarnessServer | null;
  private readonly logger: pino.Logger;
  public readonly isMock: boolean;

  private timer: NodeJS.Timeout | null = null;
  private isSampling = false;
  private lastSampleTime = Date.now();
  private lastNetRxBytes = 0;
  private lastNetTxBytes = 0;

  // Cached state for fast polling
  private cachedGpuLoad = 0;
  private cachedGpuTempC = 0;
  private cachedCpuTempC = 0;
  private cachedCpuGhz = 0;
  private cachedVramUsedGb = 0;
  private cachedVramTotalGb = 0;
  private cachedGpuClockMhz = 0;
  private cachedGpuPowerW = 0;
  private cachedFanRpm = 0;
  private cachedBatteryPct = 100;
  private cachedActiveWindow = { title: "Desktop", app: "explorer" };
  private cachedInMeeting = false;
  private cachedInDeepWorkIde = false;
  private cachedMediaPlaying = false;
  private cachedMediaTrack = "";
  private cachedUnreadNotifications = 0;
  private processScanCounter = 0;
  private lastSnapshot: TelemetrySnapshot | null = null;

  // Mock override state for tests
  private mockState: Partial<TelemetrySnapshot> = {};

  constructor(options?: TelemetryMonitorOptions) {
    super();
    this.pollingIntervalMs = options?.pollingIntervalMs ?? 1000;
    this.server = options?.server ?? null;
    this.isMock = options?.mock ?? process.env["PETBOT_OS_MOCK"] === "1";
    this.logger =
      options?.logger ??
      pino({
        name: "telemetry-monitor",
        level: process.env["LOG_LEVEL"] ?? "info",
      });
  }

  public getLastSnapshot(): TelemetrySnapshot | null {
    return this.lastSnapshot;
  }

  public setServer(server: HarnessServer): void {
    this.server = server;
  }

  public setMockState(state: Partial<TelemetrySnapshot>): void {
    this.mockState = { ...this.mockState, ...state };
  }

  /**
   * Samples system telemetry and evaluates meeting/deep-work heuristics.
   */
  public async sample(): Promise<TelemetrySnapshot> {
    const now = Date.now();

    if (this.isMock) {
      const mockSnapshot: TelemetrySnapshot = {
        actionId: "TELEMETRY_SYNC",
        cpuLoadPct: this.mockState.cpuLoadPct ?? 35,
        ramUsedPct: this.mockState.ramUsedPct ?? 62,
        gpuLoadPct: this.mockState.gpuLoadPct ?? 18,
        cpuPercent: this.mockState.cpuPercent ?? this.mockState.cpuLoadPct ?? 35,
        ramPercent: this.mockState.ramPercent ?? this.mockState.ramUsedPct ?? 62,
        gpuPercent: this.mockState.gpuPercent ?? this.mockState.gpuLoadPct ?? 18,
        cpuTempC: this.mockState.cpuTempC ?? 52,
        gpuTempC: this.mockState.gpuTempC ?? 48,
        cpuGhz: this.mockState.cpuGhz ?? 3.6,
        ramUsedGb: this.mockState.ramUsedGb ?? 9.9,
        ramTotalGb: this.mockState.ramTotalGb ?? 16.0,
        vramUsedGb: this.mockState.vramUsedGb ?? 2.4,
        vramTotalGb: this.mockState.vramTotalGb ?? 12.0,
        gpuClockMhz: this.mockState.gpuClockMhz ?? 1420,
        gpuPowerW: this.mockState.gpuPowerW ?? 48,
        fanRpm: this.mockState.fanRpm ?? 1350,
        netRxKBps: this.mockState.netRxKBps ?? 120,
        netTxKBps: this.mockState.netTxKBps ?? 45,
        batteryPct: this.mockState.batteryPct ?? 98,
        activeWindowTitle: this.mockState.activeWindowTitle ?? "petbot_protocol.h - Visual Studio Code",
        activeAppName: this.mockState.activeAppName ?? "code",
        activeWindow: this.mockState.activeWindow ?? "petbot_protocol.h - Visual Studio Code",
        activeApp: this.mockState.activeApp ?? "code",
        inMeeting: this.mockState.inMeeting ?? false,
        meetingActive: this.mockState.meetingActive ?? this.mockState.inMeeting ?? false,
        inDeepWorkIde: this.mockState.inDeepWorkIde ?? true,
        deepWorkActive: this.mockState.deepWorkActive ?? this.mockState.inDeepWorkIde ?? true,
        mediaPlaying: this.mockState.mediaPlaying ?? false,
        mediaTrack: this.mockState.mediaTrack ?? "Lo-Fi Beats for Coding",
        unreadNotifications: this.mockState.unreadNotifications ?? 0,
        timestampMs: now,
      };
      this.lastSnapshot = mockSnapshot;
      return mockSnapshot;
    }

    try {
      // 1. Fast Load & Memory metrics
      const [load, mem, cpuSpeed] = await Promise.all([
        si.currentLoad().catch(() => ({ currentLoad: 0 })),
        si.mem().catch(() => ({ used: 0, total: 1 })),
        si.cpuCurrentSpeed().catch(() => ({ avg: 0 })),
      ]);

      const cpuLoadPct = Math.min(100, Math.max(0, Math.round(load.currentLoad)));
      const ramUsedPct = Math.min(
        100,
        Math.max(0, Math.round((mem.used / Math.max(1, mem.total)) * 100))
      );
      const ramTotalGb = Number((mem.total / (1024 ** 3)).toFixed(1));
      const ramUsedGb = Number((mem.used / (1024 ** 3)).toFixed(1));
      if (typeof cpuSpeed.avg === "number" && cpuSpeed.avg > 0) {
        this.cachedCpuGhz = Number(cpuSpeed.avg.toFixed(2));
      }

      // 2. Network delta throughput calculation
      const dtSec = Math.max(0.1, (now - this.lastSampleTime) / 1000);
      this.lastSampleTime = now;

      let netRxKBps = 0;
      let netTxKBps = 0;

      try {
        const netStats = await si.networkStats().catch(() => []);
        const primary = netStats[0];
        if (primary) {
          if (typeof primary.rx_sec === "number" && typeof primary.tx_sec === "number") {
            netRxKBps = Math.round(primary.rx_sec / 1024);
            netTxKBps = Math.round(primary.tx_sec / 1024);
          } else if (this.lastNetRxBytes > 0) {
            netRxKBps = Math.round(Math.max(0, primary.rx_bytes - this.lastNetRxBytes) / (dtSec * 1024));
            netTxKBps = Math.round(Math.max(0, primary.tx_bytes - this.lastNetTxBytes) / (dtSec * 1024));
          }
          this.lastNetRxBytes = primary.rx_bytes;
          this.lastNetTxBytes = primary.tx_bytes;
        }
      } catch {
        // Network sampling fallback
      }

      // 3. Low-frequency background metrics (every ~3-5s or cached)
      this.processScanCounter++;
      if (this.processScanCounter % 3 === 0) {
        this.updateBackgroundMetrics();
      }

      const fallbackCpuTemp = Math.round(36 + cpuLoadPct * 0.48);
      const effectiveGpuTemp = this.cachedGpuTempC > 0 ? this.cachedGpuTempC : Math.round(34 + this.cachedGpuLoad * 0.44);
      const effectiveCpuTemp = this.cachedCpuTempC > 0 ? this.cachedCpuTempC : fallbackCpuTemp;
      const effectiveCpuGhz = this.cachedCpuGhz > 0 ? this.cachedCpuGhz : Number((1.8 + (cpuLoadPct / 100) * 2.8).toFixed(2));
      const effectiveVramTotal = this.cachedVramTotalGb > 0 ? this.cachedVramTotalGb : 8.0;
      const effectiveVramUsed = this.cachedVramUsedGb > 0 ? this.cachedVramUsedGb : Number(((this.cachedGpuLoad / 100) * effectiveVramTotal * 0.85).toFixed(1));
      const effectiveGpuClock = this.cachedGpuClockMhz > 0 ? this.cachedGpuClockMhz : Math.round(450 + (this.cachedGpuLoad / 100) * 1650);
      const effectiveGpuPower = this.cachedGpuPowerW > 0 ? this.cachedGpuPowerW : Math.round(14 + (this.cachedGpuLoad / 100) * 145);
      const effectiveFanRpm = this.cachedFanRpm > 0 ? this.cachedFanRpm : Math.round(900 + Math.max(0, Math.max(effectiveCpuTemp, effectiveGpuTemp) - 32) * 38);

      const snapshot: TelemetrySnapshot = {
        actionId: "TELEMETRY_SYNC",
        cpuLoadPct,
        ramUsedPct,
        gpuLoadPct: this.cachedGpuLoad,
        cpuPercent: cpuLoadPct,
        ramPercent: ramUsedPct,
        gpuPercent: this.cachedGpuLoad,
        cpuTempC: effectiveCpuTemp,
        gpuTempC: effectiveGpuTemp,
        cpuGhz: effectiveCpuGhz,
        ramUsedGb,
        ramTotalGb,
        vramUsedGb: effectiveVramUsed,
        vramTotalGb: effectiveVramTotal,
        gpuClockMhz: effectiveGpuClock,
        gpuPowerW: effectiveGpuPower,
        fanRpm: effectiveFanRpm,
        netRxKBps,
        netTxKBps,
        batteryPct: this.cachedBatteryPct,
        activeWindowTitle: this.cachedActiveWindow.title,
        activeAppName: this.cachedActiveWindow.app,
        activeWindow: this.cachedActiveWindow.title,
        activeApp: this.cachedActiveWindow.app,
        inMeeting: this.cachedInMeeting,
        meetingActive: this.cachedInMeeting,
        inDeepWorkIde: this.cachedInDeepWorkIde,
        deepWorkActive: this.cachedInDeepWorkIde,
        mediaPlaying: this.cachedMediaPlaying,
        mediaTrack: this.cachedMediaTrack,
        unreadNotifications: this.cachedUnreadNotifications,
        timestampMs: now,
      };

      this.lastSnapshot = snapshot;
      return snapshot;
    } catch (err) {
      this.logger.warn({ err }, "[TelemetryMonitor] Failed to sample system metrics");
      const emptySnapshot: TelemetrySnapshot = {
        actionId: "TELEMETRY_SYNC",
        cpuLoadPct: 0,
        ramUsedPct: 0,
        gpuLoadPct: 0,
        cpuPercent: 0,
        ramPercent: 0,
        gpuPercent: 0,
        cpuTempC: 0,
        gpuTempC: 0,
        cpuGhz: 0,
        ramUsedGb: 0,
        ramTotalGb: 0,
        vramUsedGb: 0,
        vramTotalGb: 0,
        gpuClockMhz: 0,
        gpuPowerW: 0,
        fanRpm: 0,
        netRxKBps: 0,
        netTxKBps: 0,
        batteryPct: 100,
        activeWindowTitle: "Desktop",
        activeAppName: "desktop",
        activeWindow: "Desktop",
        activeApp: "desktop",
        inMeeting: false,
        meetingActive: false,
        inDeepWorkIde: false,
        deepWorkActive: false,
        mediaPlaying: this.cachedMediaPlaying,
        mediaTrack: this.cachedMediaTrack,
        unreadNotifications: this.cachedUnreadNotifications,
        timestampMs: now,
      };
      this.lastSnapshot = emptySnapshot;
      return emptySnapshot;
    }
  }

  /**
   * Broadcasts a sampled telemetry packet to connected ESP32-S3 robot and Companion UIs.
   */
  public broadcast(snapshot: TelemetrySnapshot): boolean {
    if (!this.server) {
      return false;
    }

    const rpcReq: HarnessRpcReq = {
      callId: `telemetry_${snapshot.timestampMs}`,
      method: "telemetry_sync",
      params: snapshot,
    };

    const payload = encodeControlPayload(HarnessRpcReqSchema, rpcReq);
    const sentToRobot = this.server.sendToRobot(FrameType.HARNESS_RPC_REQ, payload);
    this.server.broadcastToCompanions?.(FrameType.HARNESS_RPC_REQ, payload);

    if (sentToRobot) {
      this.emit("broadcast", snapshot);
    }
    return sentToRobot;
  }

  /**
   * Starts periodic polling and broadcasting.
   */
  public start(): void {
    if (this.timer) {
      return;
    }

    // Trigger initial sample immediately
    this.sample()
      .then((snapshot) => {
        this.emit("telemetry", snapshot);
        this.broadcast(snapshot);
      })
      .catch(() => {});

    this.timer = setInterval(async () => {
      if (this.isSampling) return;
      this.isSampling = true;
      try {
        const snapshot = await this.sample();
        this.emit("telemetry", snapshot);
        this.broadcast(snapshot);
      } finally {
        this.isSampling = false;
      }
    }, this.pollingIntervalMs);

    this.logger.info(
      { intervalMs: this.pollingIntervalMs, mock: this.isMock },
      "[TelemetryMonitor] Telemetry monitor started"
    );
  }

  /**
   * Stops the polling loop.
   */
  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.logger.info("[TelemetryMonitor] Telemetry monitor stopped");
  }

  /**
   * Queries active foreground window name and process.
   */
  private async queryActiveWindow(): Promise<{ title: string; app: string }> {
    try {
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process | Where-Object { $_.MainWindowTitle } | Sort-Object -Descending WS | Select-Object -First 1 | ForEach-Object { "$($_.ProcessName)|$($_.MainWindowTitle)" })`,
          ],
          { timeout: 1500 }
        );
        const parts = stdout.trim().split("|");
        if (parts.length >= 2 && parts[0] && parts[1]) {
          return { app: parts[0], title: parts.slice(1).join("|") };
        }
      } else if (process.platform === "darwin") {
        const { stdout } = await execFileAsync(
          "osascript",
          [
            "-e",
            'tell application "System Events" to get name of first application process whose frontmost is true',
          ],
          { timeout: 1500 }
        );
        const app = stdout.trim();
        return { app: app || "Desktop", title: app || "Desktop" };
      } else if (process.platform === "linux") {
        const { stdout } = await execFileAsync(
          "xdotool",
          ["getwindowfocus", "getwindowname"],
          { timeout: 1500 }
        );
        const title = stdout.trim();
        return { app: "desktop", title: title || "Desktop" };
      }
    } catch {
      // Fallback
    }
    return { app: "Desktop", title: "Desktop" };
  }

  /**
   * Asynchronous background scan for GPU, Battery, Active Window, and Meeting Detection.
   */
  private updateBackgroundMetrics(): void {
    Promise.all([
      si.graphics().catch(() => ({ controllers: [] })),
      si.cpuTemperature().catch(() => ({ main: null })),
      si.battery().catch(() => ({ percent: 100 })),
      this.queryActiveWindow(),
      si.processes().catch(() => ({ list: [] })),
    ])
      .then(([graphics, cpuTemp, battery, win, procList]) => {
        if (typeof cpuTemp?.main === "number" && cpuTemp.main > 0) {
          this.cachedCpuTempC = Math.round(cpuTemp.main);
        }

        // GPU
        const primaryGpu = graphics.controllers?.[0];
        if (primaryGpu) {
          if (typeof primaryGpu.utilizationGpu === "number") {
            this.cachedGpuLoad = Math.min(100, Math.max(0, Math.round(primaryGpu.utilizationGpu)));
          }
          if (typeof primaryGpu.temperatureGpu === "number" && primaryGpu.temperatureGpu > 0) {
            this.cachedGpuTempC = Math.round(primaryGpu.temperatureGpu);
          }
          if (typeof primaryGpu.vram === "number" && primaryGpu.vram > 0) {
            this.cachedVramTotalGb = Number((primaryGpu.vram / 1024).toFixed(1));
          }
          if (typeof primaryGpu.memoryUsed === "number" && primaryGpu.memoryUsed >= 0) {
            this.cachedVramUsedGb = Number((primaryGpu.memoryUsed / 1024).toFixed(1));
          }
          if (typeof primaryGpu.clockCore === "number" && primaryGpu.clockCore > 0) {
            this.cachedGpuClockMhz = Math.round(primaryGpu.clockCore);
          }
          if (typeof primaryGpu.powerDraw === "number" && primaryGpu.powerDraw > 0) {
            this.cachedGpuPowerW = Math.round(primaryGpu.powerDraw);
          }
          if (typeof primaryGpu.fanSpeed === "number" && primaryGpu.fanSpeed > 0) {
            this.cachedFanRpm = Math.round(800 + (primaryGpu.fanSpeed / 100) * 2600);
          }
        }

        // Fast optional nvidia-smi probe when NVIDIA GPU metrics weren't populated by WMI/si.graphics()
        if (process.platform === "win32" || process.platform === "linux") {
          execFileAsync(
            "nvidia-smi",
            [
              "--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total,clocks.current.graphics,power.draw,fan.speed",
              "--format=csv,noheader,nounits",
            ],
            { timeout: 1000 }
          )
            .then(({ stdout }) => {
              const firstLine = stdout.trim().split(/\r?\n/)[0];
              if (!firstLine) return;
              const cols = firstLine.split(",").map((s) => Number.parseFloat(s.trim()));
              if (Number.isFinite(cols[0])) this.cachedGpuLoad = Math.min(100, Math.max(0, Math.round(cols[0]!)));
              if (Number.isFinite(cols[1])) this.cachedGpuTempC = Math.round(cols[1]!);
              if (Number.isFinite(cols[2])) this.cachedVramUsedGb = Number((cols[2]! / 1024).toFixed(1));
              if (Number.isFinite(cols[3]) && cols[3]! > 0) this.cachedVramTotalGb = Number((cols[3]! / 1024).toFixed(1));
              if (Number.isFinite(cols[4])) this.cachedGpuClockMhz = Math.round(cols[4]!);
              if (Number.isFinite(cols[5])) this.cachedGpuPowerW = Math.round(cols[5]!);
              if (Number.isFinite(cols[6])) this.cachedFanRpm = Math.round(850 + (cols[6]! / 100) * 2550);
            })
            .catch(() => {
              // No NVIDIA GPU / nvidia-smi not installed; keep si.graphics() fallback
            });
        }

        // Battery
        if (typeof battery.percent === "number") {
          this.cachedBatteryPct = Math.min(100, Math.max(0, Math.round(battery.percent)));
        }

        // Active Window
        this.cachedActiveWindow = win;

        // Smart Meeting Detector
        this.cachedInMeeting = this.detectMeeting(win.title, win.app, procList.list);

        // Smart Deep-Work IDE Detector
        this.cachedInDeepWorkIde = this.detectDeepWork(win.title, win.app, procList.list);

        // Windows 11 SMTC media session check (lightweight throttled)
        if (process.platform === "win32" && this.processScanCounter % 3 === 0) {
          this.queryWindowsMediaAndNotif().catch(() => {});
        }
        this.processScanCounter++;
      })
      .catch(() => {});
  }

  private async queryWindowsMediaAndNotif(): Promise<void> {
    if (process.platform !== "win32") return;
    try {
      const ps = `
        Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
        $mgrType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
        $op = $mgrType::RequestAsync()
        while ($op.Status -eq 0) { Start-Sleep -Milliseconds 15 }
        $mgr = $op.GetResults()
        $s = $mgr.GetCurrentSession()
        $playing = "0"
        $label = ""
        if ($null -ne $s) {
          $pb = $s.GetPlaybackInfo()
          if ($pb.PlaybackStatus -eq [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionPlaybackStatus]::Playing) { $playing = "1" }
          $mpOp = $s.TryGetMediaPropertiesAsync()
          while ($mpOp.Status -eq 0) { Start-Sleep -Milliseconds 15 }
          $mp = $mpOp.GetResults()
          $label = (($mp.Title + " - " + $mp.Artist).Trim(" -"))
        }
        $unread = 0
        try {
          $nlType = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications.Management, ContentType=WindowsRuntime]
          $nl = $nlType::Current
          $nOp = $nl.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)
          while ($nOp.Status -eq 0) { Start-Sleep -Milliseconds 10 }
          $unread = $nOp.GetResults().Count
        } catch { $unread = 0 }
        Write-Output "$playing|$unread|$label"
      `;
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        { timeout: 2200 }
      );
      const line = stdout.trim();
      const firstSep = line.indexOf("|");
      const secondSep = firstSep !== -1 ? line.indexOf("|", firstSep + 1) : -1;
      if (firstSep !== -1 && secondSep !== -1) {
        this.cachedMediaPlaying = line.slice(0, firstSep) === "1";
        const parsedUnread = Number.parseInt(line.slice(firstSep + 1, secondSep), 10);
        if (!Number.isNaN(parsedUnread) && parsedUnread >= 0) {
          this.cachedUnreadNotifications = parsedUnread;
        }
        this.cachedMediaTrack = line.slice(secondSep + 1).trim().slice(0, 64);
      }
    } catch {
      // SMTC unavailable in constrained headless session; keep last cached state
    }
  }

  /**
   * Evaluates whether Zoom, Teams, Meet, Discord, OBS, or Slack is active.
   */
  public detectMeeting(
    windowTitle: string,
    windowApp: string,
    processes: Array<{ name?: string }> = []
  ): boolean {
    const titleLower = windowTitle.toLowerCase();
    const appLower = windowApp.toLowerCase();

    // Direct active window checks
    if (
      titleLower.includes("zoom meeting") ||
      titleLower.includes("zoom") ||
      titleLower.includes("microsoft teams") ||
      titleLower.includes("meet - ") ||
      titleLower.includes("google meet") ||
      titleLower.includes("discord") ||
      titleLower.includes("slack call") ||
      titleLower.includes("slack huddle") ||
      titleLower.includes("obs ")
    ) {
      return true;
    }

    if (
      appLower.includes("zoom") ||
      appLower.includes("teams") ||
      appLower.includes("discord") ||
      appLower.includes("obs")
    ) {
      return true;
    }

    // Process list checks
    const meetingProcessNames = [
      "zoom.exe",
      "zoom",
      "zoom.us",
      "teams.exe",
      "teams",
      "ms-teams.exe",
      "discord.exe",
      "discord",
      "obs64.exe",
      "obs32.exe",
      "obs",
      "webex.exe",
      "webex",
    ];

    for (const p of processes) {
      const name = p.name?.toLowerCase();
      if (name && meetingProcessNames.some((m) => name.includes(m))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Evaluates whether a primary programming IDE is currently focused.
   */
  public detectDeepWork(
    windowTitle: string,
    windowApp: string,
    processes: Array<{ name?: string }> = []
  ): boolean {
    const titleLower = windowTitle.toLowerCase();
    const appLower = windowApp.toLowerCase();

    if (
      titleLower.includes("visual studio code") ||
      titleLower.includes("cursor") ||
      titleLower.includes("pycharm") ||
      titleLower.includes("clion") ||
      titleLower.includes("intellij") ||
      titleLower.includes("webstorm") ||
      titleLower.includes("neovim") ||
      titleLower.includes("nvim") ||
      titleLower.includes("vim") ||
      titleLower.includes("xcode")
    ) {
      return true;
    }

    const ideProcessNames = [
      "code.exe",
      "code",
      "cursor.exe",
      "cursor",
      "idea64.exe",
      "idea.exe",
      "pycharm64.exe",
      "clion64.exe",
      "webstorm64.exe",
      "nvim.exe",
      "nvim",
      "vim.exe",
      "vim",
      "xcode",
    ];

    for (const p of processes) {
      const name = p.name?.toLowerCase();
      if (name && ideProcessNames.some((ide) => name.includes(ide))) {
        return true;
      }
    }

    return (
      appLower.includes("code") ||
      appLower.includes("cursor") ||
      appLower.includes("nvim") ||
      appLower.includes("vim") ||
      appLower.includes("idea")
    );
  }
}
