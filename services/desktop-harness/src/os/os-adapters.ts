import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { validatePathSafety } from "../sandbox/path-safety.js";

const execFileAsync = promisify(execFile);

export type WhitelistedAppSlug =
  | "browser"
  | "terminal"
  | "notes"
  | "music"
  | "code"
  | "calculator";

export type MediaControlCommand = "PLAY_PAUSE" | "NEXT" | "PREV";

export interface RecordedCommand {
  file: string;
  args: string[];
  timestamp: number;
}

export interface OSAdapterOptions {
  mock?: boolean;
}

export type AppControlAction = "launch" | "focus" | "close";

export interface AppControlResult {
  ok: boolean;
  action: AppControlAction;
  app: string;
  verified?: boolean | undefined;
  detail?: string | undefined;
}

export interface BrightnessResult {
  brightness: number;
  supported: boolean;
  detail?: string | undefined;
}

/**
 * Unified cross-platform OS automation adapter interface.
 */
export interface OSAutomationAdapter {
  readonly platform: NodeJS.Platform;
  readonly isMock: boolean;

  // Tier 1 Safe Instant Controls
  setSystemVolume(levelPct: number): Promise<{ volume: number; muted?: boolean; verified?: boolean; method?: string; detail?: string; ok?: boolean }>;
  setDisplayBrightness?(levelPct: number): Promise<BrightnessResult>;
  toggleSystemMute(): Promise<{ muted: boolean }>;
  toggleMicrophoneMute(): Promise<{ micMuted: boolean }>;
  mediaControl(cmd: MediaControlCommand): Promise<{ action: string; success: boolean }>;
  lockWorkstation(): Promise<void>;
  switchVirtualDesktop(direction: "LEFT" | "RIGHT"): Promise<{ switched: string }>;
  launchWhitelistedApp(appSlug: WhitelistedAppSlug): Promise<{ launched: string; pid?: number }>;
  appControl?(action: AppControlAction, appName: string): Promise<AppControlResult>;
  showDesktopNotification(title: string, body: string): Promise<void>;

  // Tier 2 Productivity Controls
  organizeDownloadsFolder(targetDir?: string): Promise<{ movedCount: number; categories: string[] }>;
  captureAndSummarizeClipboard(): Promise<{ textPreview: string; charCount: number; wordCount: number }>;
  setDoNotDisturb(enabled: boolean): Promise<void>;

  // Tier 3 High-Privilege Controls (Strictly gated by Sandbox + Physical Robot Touch 2FA)
  emptyTrashOrDeleteTempFiles(targetPaths: string[]): Promise<{ freedBytes: number }>;
  executeApprovedShellWorkflow(
    scriptId: string,
    args: string[],
    abortSignal?: AbortSignal
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  stageFileForRobotVault(filePath: string): Promise<{ fileName: string; sizeBytes: number; sha256Hex: string }>;

  getRecordedCommands(): RecordedCommand[];
  clearRecordedCommands(): void;
}

/**
 * Base adapter holding common state, mock recording, and platform-independent utilities.
 */
abstract class BaseOSAdapter implements OSAutomationAdapter {
  public abstract readonly platform: NodeJS.Platform;
  public readonly isMock: boolean;
  protected recordedCommands: RecordedCommand[] = [];

  // Internal state for deterministic mock mode
  protected currentVolume = 50;
  protected isMuted = false;
  protected isMicMuted = false;
  protected isDndEnabled = false;
  protected mockClipboardContent = "https://github.com/petbot/ecosystem - Desktop Pet Robot";

  constructor(options?: OSAdapterOptions) {
    this.isMock = options?.mock ?? process.env["PETBOT_OS_MOCK"] === "1";
  }

  public getRecordedCommands(): RecordedCommand[] {
    return [...this.recordedCommands];
  }

  public clearRecordedCommands(): void {
    this.recordedCommands = [];
  }

  public setMockClipboard(content: string): void {
    this.mockClipboardContent = content;
  }

  protected recordCommand(file: string, args: string[]): void {
    this.recordedCommands.push({
      file,
      args,
      timestamp: Date.now(),
    });
  }

  /**
   * Executes a command using parameterized execFile (never unsanitized shell strings).
   * In mock mode, records command without spawning process.
   */
  protected async runParameterized(
    file: string,
    args: string[],
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{ stdout: string; stderr: string }> {
    this.recordCommand(file, args);

    if (this.isMock) {
      return { stdout: "MOCK_SUCCESS", stderr: "" };
    }

    try {
      const res = await execFileAsync(file, args, {
        timeout: options?.timeoutMs ?? 10000,
        signal: options?.signal,
      });
      return {
        stdout: String(res.stdout),
        stderr: String(res.stderr),
      };
    } catch (err: unknown) {
      const error = err as Error & { stdout?: string; stderr?: string };
      return {
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? error.message,
      };
    }
  }

  // --- Abstract methods to implement per platform ---
  public abstract setSystemVolume(levelPct: number): Promise<{ volume: number }>;
  public abstract toggleSystemMute(): Promise<{ muted: boolean }>;
  public abstract toggleMicrophoneMute(): Promise<{ micMuted: boolean }>;
  public abstract mediaControl(cmd: MediaControlCommand): Promise<{ action: string; success: boolean }>;
  public abstract lockWorkstation(): Promise<void>;
  public abstract switchVirtualDesktop(direction: "LEFT" | "RIGHT"): Promise<{ switched: string }>;
  public abstract launchWhitelistedApp(appSlug: WhitelistedAppSlug): Promise<{ launched: string; pid?: number }>;
  public abstract showDesktopNotification(title: string, body: string): Promise<void>;
  public abstract setDoNotDisturb(enabled: boolean): Promise<void>;
  protected abstract getSystemClipboardText(): Promise<string>;

  public async setDisplayBrightness(levelPct: number): Promise<BrightnessResult> {
    const clamped = Math.max(0, Math.min(100, Math.round(levelPct)));
    this.recordCommand("setDisplayBrightness", [String(clamped)]);
    if (this.isMock) {
      return { brightness: clamped, supported: true };
    }
    return {
      brightness: clamped,
      supported: false,
      detail: `Display brightness control not implemented for ${this.platform}`,
    };
  }

  public async appControl(action: AppControlAction, appName: string): Promise<AppControlResult> {
    const clean = appName.trim();
    this.recordCommand("appControl", [action, clean]);
    if (this.isMock) {
      return { ok: true, action, app: clean, detail: "MOCK_SUCCESS" };
    }
    if (action === "launch") {
      const slugMap: Record<string, WhitelistedAppSlug> = {
        browser: "browser",
        chrome: "browser",
        edge: "browser",
        terminal: "terminal",
        powershell: "terminal",
        notes: "notes",
        notepad: "notes",
        music: "music",
        spotify: "music",
        code: "code",
        vscode: "code",
        calculator: "calculator",
        calc: "calculator",
      };
      const slug = slugMap[clean.toLowerCase()];
      if (slug) {
        await this.launchWhitelistedApp(slug);
        return { ok: true, action, app: clean };
      }
    }
    return {
      ok: false,
      action,
      app: clean,
      detail: `App action '${action}' for '${clean}' unsupported on ${this.platform}`,
    };
  }

  // --- Common Tier 2 & Tier 3 Implementations ---

  public async organizeDownloadsFolder(
    targetDir?: string
  ): Promise<{ movedCount: number; categories: string[] }> {
    const dir = targetDir ?? path.join(os.homedir(), "Downloads");

    if (this.isMock) {
      this.recordCommand("organizeDownloadsFolder", [dir]);
      return {
        movedCount: 7,
        categories: ["Images", "Documents", "Archives", "Code"],
      };
    }

    if (!fs.existsSync(dir)) {
      return { movedCount: 0, categories: [] };
    }

    const categoriesMap: Record<string, string[]> = {
      Images: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"],
      Documents: [".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".txt", ".csv", ".md"],
      Archives: [".zip", ".tar", ".gz", ".7z", ".rar", ".bz2", ".xz"],
      Installers: [".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".iso"],
      Code: [".ts", ".js", ".py", ".cpp", ".c", ".h", ".rs", ".go", ".json", ".yaml", ".yml"],
    };

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    let movedCount = 0;
    const affectedCategories = new Set<string>();

    for (const entry of entries) {
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      let matchedCategory: string | null = null;

      for (const [category, exts] of Object.entries(categoriesMap)) {
        if (exts.includes(ext)) {
          matchedCategory = category;
          break;
        }
      }

      if (!matchedCategory) continue;

      const categoryDir = path.join(dir, matchedCategory);
      if (!fs.existsSync(categoryDir)) {
        fs.mkdirSync(categoryDir, { recursive: true });
      }

      const sourcePath = path.join(dir, entry.name);
      let targetPath = path.join(categoryDir, entry.name);

      // Handle collision safely without deleting
      if (fs.existsSync(targetPath)) {
        const parsed = path.parse(entry.name);
        let counter = 1;
        while (fs.existsSync(targetPath)) {
          targetPath = path.join(categoryDir, `${parsed.name} (${counter})${parsed.ext}`);
          counter++;
        }
      }

      fs.renameSync(sourcePath, targetPath);
      if (!fs.existsSync(targetPath)) {
        throw new Error(`Verification failed: ${targetPath} missing after rename`);
      }
      movedCount++;
      affectedCategories.add(matchedCategory);
    }

    return {
      movedCount,
      categories: Array.from(affectedCategories),
    };
  }

  public async captureAndSummarizeClipboard(): Promise<{
    textPreview: string;
    charCount: number;
    wordCount: number;
  }> {
    let text = "";
    if (this.isMock) {
      this.recordCommand("captureAndSummarizeClipboard", []);
      text = this.mockClipboardContent;
    } else {
      text = await this.getSystemClipboardText();
    }

    const trimmed = text.trim();
    const sanitized = trimmed.replace(/[\r\n\t]+/g, " ");
    const textPreview = sanitized.length > 60 ? `${sanitized.slice(0, 57)}...` : sanitized;
    const charCount = text.length;
    const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).filter(Boolean).length;

    return {
      textPreview,
      charCount,
      wordCount,
    };
  }

  public async emptyTrashOrDeleteTempFiles(targetPaths: string[]): Promise<{ freedBytes: number }> {
    this.recordCommand("emptyTrashOrDeleteTempFiles", targetPaths);

    if (this.isMock) {
      return { freedBytes: targetPaths.length * 1024 * 1024 };
    }

    const rawTempRoot = path.resolve(os.tmpdir());
    const realTempRoot = fs.existsSync(rawTempRoot)
      ? (fs.realpathSync.native ? fs.realpathSync.native(rawTempRoot) : fs.realpathSync(rawTempRoot))
      : rawTempRoot;
    const isWin = process.platform === "win32";
    const normCase = (p: string): string => (isWin ? p.toLowerCase() : p);

    const isStrictlyInsideTemp = (candidateResolved: string): boolean => {
      const rel = path.relative(normCase(realTempRoot), normCase(candidateResolved));
      return rel !== "" && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel);
    };

    let freedBytes = 0;

    for (const target of targetPaths) {
      const resolved = path.resolve(target);

      // Must be strictly nested beneath os.tmpdir() (never os.tmpdir() itself)
      const relRaw = path.relative(normCase(rawTempRoot), normCase(resolved));
      if (
        relRaw === "" ||
        relRaw === "." ||
        relRaw.startsWith("..") ||
        path.isAbsolute(relRaw)
      ) {
        throw new Error(
          `Security Sandbox Violation: Path "${target}" must be strictly inside system temp directory.`
        );
      }

      if (!fs.existsSync(resolved)) continue;

      const lstat = fs.lstatSync(resolved);
      if (lstat.isSymbolicLink()) {
        throw new Error(
          `Security Sandbox Violation: Refusing to follow symbolic link "${target}".`
        );
      }

      const realTarget = fs.realpathSync.native
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
      if (!isStrictlyInsideTemp(realTarget)) {
        throw new Error(
          `Security Sandbox Violation: Real path "${realTarget}" escapes system temp directory.`
        );
      }

      try {
        freedBytes += lstat.size;
        if (lstat.isDirectory()) {
          fs.rmSync(realTarget, { recursive: true, force: true });
        } else {
          fs.unlinkSync(realTarget);
        }
      } catch {
        // Continue cleaning other paths
      }
    }

    return { freedBytes };
  }

  public async executeApprovedShellWorkflow(
    scriptId: string,
    args: string[],
    abortSignal?: AbortSignal
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    // Whitelist of approved workflow scripts
    const approvedWorkflows: Record<string, { cmd: string; defaultArgs: string[] }> = {
      git_status: { cmd: "git", defaultArgs: ["status", "--short"] },
      pnpm_test: { cmd: "pnpm", defaultArgs: ["test"] },
      npm_test: { cmd: "npm", defaultArgs: ["test"] },
      system_info: { cmd: "node", defaultArgs: ["-v"] },
      cargo_check: { cmd: "cargo", defaultArgs: ["check"] },
      docker_ps: { cmd: "docker", defaultArgs: ["ps", "--format", "json"] },
    };

    const workflow = approvedWorkflows[scriptId];
    if (!workflow) {
      throw new Error(`Security Exception: Shell workflow "${scriptId}" is not whitelisted.`);
    }

    // Sanitize arguments: no shell control characters allowed in parameterized invocation
    for (const arg of args) {
      if (/[;&|`$\n\r]/.test(arg)) {
        throw new Error(`Security Exception: Argument contains prohibited characters: ${arg}`);
      }
    }

    const finalArgs = [...workflow.defaultArgs, ...args];
    this.recordCommand(workflow.cmd, finalArgs);

    if (this.isMock) {
      return {
        exitCode: 0,
        stdout: `[MOCK_WORKFLOW:${scriptId}] Executed successfully with args: ${args.join(" ")}`,
        stderr: "",
      };
    }

    try {
      const res = await execFileAsync(workflow.cmd, finalArgs, {
        signal: abortSignal,
        timeout: 30000,
      });
      return {
        exitCode: 0,
        stdout: String(res.stdout),
        stderr: String(res.stderr),
      };
    } catch (err: unknown) {
      const error = err as Error & { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: typeof error.code === "number" ? error.code : 1,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? error.message,
      };
    }
  }

  public async stageFileForRobotVault(
    filePath: string
  ): Promise<{ fileName: string; sizeBytes: number; sha256Hex: string }> {
    this.recordCommand("stageFileForRobotVault", [filePath]);

    if (this.isMock) {
      return {
        fileName: path.basename(filePath),
        sizeBytes: 16384,
        sha256Hex: crypto.createHash("sha256").update(filePath).digest("hex"),
      };
    }

    if (!fs.existsSync(filePath)) {
      throw new Error(`File does not exist: ${filePath}`);
    }

    const stat = fs.statSync(filePath);
    const fileName = path.basename(filePath);
    const sizeBytes = stat.size;

    const fileBuffer = fs.readFileSync(filePath);
    const sha256Hex = crypto.createHash("sha256").update(fileBuffer).digest("hex");

    return {
      fileName,
      sizeBytes,
      sha256Hex,
    };
  }
}

// ============================================================================
// Windows Driver (win32)
// ============================================================================
export class WindowsAdapter extends BaseOSAdapter {
  public readonly platform: NodeJS.Platform = "win32";

  public async setSystemVolume(
    levelPct: number
  ): Promise<{ volume: number; muted?: boolean; verified?: boolean; method?: string; detail?: string; ok?: boolean }> {
    const clamped = Math.max(0, Math.min(100, Math.round(levelPct)));
    this.currentVolume = clamped;
    this.isMuted = false;

    const scalar = (clamped / 100).toFixed(4);
    const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject {}

public static class CoreAudioVol {
    public static string SetAndVerify(float scalarLevel) {
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        IMMDevice dev;
        int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
        if (hr != 0 || dev == null) return "ERR:NO_AUDIO_ENDPOINT:" + hr;
        Guid iid = typeof(IAudioEndpointVolume).GUID;
        object epObj;
        hr = dev.Activate(ref iid, 23, IntPtr.Zero, out epObj);
        if (hr != 0 || epObj == null) return "ERR:ACTIVATE:" + hr;
        var ep = (IAudioEndpointVolume)epObj;
        Guid ctx = Guid.Empty;
        ep.SetMute(false, ref ctx);
        ep.SetMasterVolumeLevelScalar(scalarLevel, ref ctx);
        float readBack = 0f;
        bool muted = false;
        ep.GetMasterVolumeLevelScalar(out readBack);
        ep.GetMute(out muted);
        return "VOL:" + Math.Round(readBack * 100.0) + "|MUTE:" + (muted ? "1" : "0");
    }
}
"@
[CoreAudioVol]::SetAndVerify([float]${scalar})
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encoded,
    ]);

    if (this.isMock) {
      return { volume: clamped };
    }

    const out = res.stdout.trim();
    const m = out.match(/VOL:(\d+)\|MUTE:([01])/);
    if (m) {
      const actualVol = Number(m[1]);
      const actualMuted = m[2] === "1";
      this.currentVolume = actualVol;
      this.isMuted = actualMuted;
      const verified = Math.abs(actualVol - clamped) <= 2 && !actualMuted;
      return {
        ok: true,
        volume: actualVol,
        muted: actualMuted,
        verified,
        method: "coreaudio_endpoint",
      };
    }

    return {
      ok: false,
      volume: clamped,
      verified: false,
      method: "coreaudio_endpoint",
      detail: out || res.stderr.trim() || "CoreAudio endpoint volume adjustment failed",
    };
  }

  public async toggleSystemMute(): Promise<{ muted: boolean; verified?: boolean; method?: string }> {
    this.isMuted = !this.isMuted;
    const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject {}
public static class CoreAudioMute {
    public static string Toggle() {
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        IMMDevice dev;
        int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
        if (hr != 0 || dev == null) return "ERR:NO_AUDIO_ENDPOINT:" + hr;
        Guid iid = typeof(IAudioEndpointVolume).GUID;
        object epObj;
        hr = dev.Activate(ref iid, 23, IntPtr.Zero, out epObj);
        if (hr != 0 || epObj == null) return "ERR:ACTIVATE:" + hr;
        var ep = (IAudioEndpointVolume)epObj;
        bool cur = false;
        ep.GetMute(out cur);
        bool next = !cur;
        Guid ctx = Guid.Empty;
        ep.SetMute(next, ref ctx);
        bool readBack = next;
        ep.GetMute(out readBack);
        return "MUTE:" + (readBack ? "1" : "0");
    }
}
"@
[CoreAudioMute]::Toggle()
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encoded,
    ]);
    if (this.isMock) {
      return { muted: this.isMuted };
    }
    const m = res.stdout.trim().match(/MUTE:([01])/);
    if (m) {
      this.isMuted = m[1] === "1";
      return { muted: this.isMuted, verified: true, method: "coreaudio_endpoint" };
    }
    return { muted: this.isMuted, verified: false, method: "coreaudio_endpoint" };
  }

  public async toggleMicrophoneMute(): Promise<{ micMuted: boolean }> {
    this.isMicMuted = !this.isMicMuted;
    // Toggle microphone capture mute via WM_APPCOMMAND APPCOMMAND_MICROPHONE_VOLUME_MUTE (0x180000)
    const script = `
      try {
        $Win = Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -Name "WinAppCmd" -PassThru;
        $res = [UIntPtr]::Zero;
        [WinAppCmd]::SendMessageTimeout([IntPtr]0xffff, 0x0319, [IntPtr]::Zero, [IntPtr]0x180000, 2, 200, [ref]$res) | Out-Null;
      } catch {}
    `;
    await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    return { micMuted: this.isMicMuted };
  }

  public async mediaControl(cmd: MediaControlCommand): Promise<{ action: string; success: boolean }> {
    // 179 = VK_MEDIA_PLAY_PAUSE, 176 = VK_MEDIA_NEXT_TRACK, 177 = VK_MEDIA_PREV_TRACK
    const keyMap: Record<MediaControlCommand, number> = {
      PLAY_PAUSE: 179,
      NEXT: 176,
      PREV: 177,
    };
    const code = keyMap[cmd];
    const script = `$w = New-Object -ComObject WScript.Shell; $w.SendKeys([char]${code})`;
    await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    return { action: cmd, success: true };
  }

  public async lockWorkstation(): Promise<void> {
    await this.runParameterized("rundll32.exe", ["user32.dll,LockWorkStation"]);
  }

  public async switchVirtualDesktop(direction: "LEFT" | "RIGHT"): Promise<{ switched: string }> {
    // Win + Ctrl + Left/Right key combination
    const script = `
      Add-Type -AssemblyName System.Windows.Forms;
      [System.Windows.Forms.SendKeys]::SendWait("^%{${direction === "LEFT" ? "LEFT" : "RIGHT"}}");
    `;
    await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    return { switched: direction };
  }

  public async launchWhitelistedApp(
    appSlug: WhitelistedAppSlug
  ): Promise<{ launched: string; pid?: number }> {
    const appMap: Record<WhitelistedAppSlug, { exe: string; args: string[] }> = {
      browser: { exe: "explorer.exe", args: ["https://www.google.com"] },
      terminal: { exe: "cmd.exe", args: ["/c", "start", "powershell.exe"] },
      notes: { exe: "notepad.exe", args: [] },
      music: { exe: "explorer.exe", args: ["ms-windows-store://"] },
      code: { exe: "cmd.exe", args: ["/c", "code"] },
      calculator: { exe: "calc.exe", args: [] },
    };

    const target = appMap[appSlug];
    if (!target) {
      throw new Error(`Unauthorized application slug: ${appSlug}`);
    }

    await this.runParameterized(target.exe, target.args);
    return { launched: appSlug };
  }

  public async showDesktopNotification(title: string, body: string): Promise<void> {
    const titleB64 = Buffer.from(title.replace(/\0/g, ""), "utf-8").toString("base64");
    const bodyB64 = Buffer.from(body.replace(/\0/g, ""), "utf-8").toString("base64");
    const script = `
      [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;
      [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlCommands, ContentType = WindowsRuntime] | Out-Null;
      $titleText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${titleB64}"));
      $bodyText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${bodyB64}"));
      $escapedTitle = [System.Security.SecurityElement]::Escape($titleText);
      $escapedBody = [System.Security.SecurityElement]::Escape($bodyText);
      $template = "<toast><visual><binding template='ToastGeneric'><text>$escapedTitle</text><text>$escapedBody</text></binding></visual></toast>";
      $xml = New-Object Windows.Data.Xml.Dom.XmlDocument;
      $xml.LoadXml($template);
      $toast = [Windows.UI.Notifications.ToastNotification]::new($xml);
      [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("PetBot Desktop").Show($toast);
    `;
    await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
  }

  public async setDoNotDisturb(enabled: boolean): Promise<void> {
    this.isDndEnabled = enabled;
    // Set Windows Focus Assist state
    const expectedVal = enabled ? 0 : 1;
    const script = `
      try {
        $regPath = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings";
        if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null; }
        Set-ItemProperty -Path $regPath -Name "NOC_GLOBAL_SETTING_TOASTS_ENABLED" -Value ${expectedVal} -ErrorAction Stop;
        $actual = (Get-ItemProperty -Path $regPath -Name "NOC_GLOBAL_SETTING_TOASTS_ENABLED" -ErrorAction Stop).NOC_GLOBAL_SETTING_TOASTS_ENABLED;
        Write-Output ("VERIFY:" + $actual);
      } catch {
        Write-Output ("ERR:" + $_.Exception.Message);
      }
    `;
    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    if (this.isMock) {
      return;
    }
    const out = res.stdout.trim();
    if (out.startsWith("ERR:")) {
      throw new Error(out);
    }
    const expectedToken = `VERIFY:${expectedVal}`;
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!res.stdout.includes(expectedToken) || !lines.includes(expectedToken)) {
      throw new Error(
        `Do Not Disturb registry read-back mismatch: expected ${expectedToken}, got "${out || res.stderr.trim() || "empty"}"`
      );
    }
  }

  public override async setDisplayBrightness(levelPct: number): Promise<BrightnessResult> {
    const clamped = Math.max(0, Math.min(100, Math.round(levelPct)));
    this.recordCommand("setDisplayBrightness", [String(clamped)]);
    if (this.isMock) {
      return { brightness: clamped, supported: true };
    }

    const script = `
      try {
        $m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1;
        if ($null -eq $m) { Write-Output "NO_WMI_BRIGHTNESS"; exit 0 }
        $null = Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = 1; Brightness = ${clamped} };
        Write-Output "OK";
      } catch {
        Write-Output ("ERR:" + $_.Exception.Message);
      }
    `;
    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    const out = res.stdout.trim();
    if (out === "OK") {
      return { brightness: clamped, supported: true };
    }
    return {
      brightness: clamped,
      supported: false,
      detail:
        out === "NO_WMI_BRIGHTNESS"
          ? "Display does not expose WMI brightness control (common on external desktop monitors)."
          : out || res.stderr.trim() || "Brightness adjustment failed",
    };
  }

  private async launchAndVerifyWindowsApp(clean: string): Promise<AppControlResult> {
    const low = clean.toLowerCase();
    const quickLaunch: Record<
      string,
      { filePath: string; args?: string[]; matchTerms: string[]; allowExplorerPid?: boolean }
    > = {
      chrome: { filePath: "chrome", matchTerms: ["chrome"] },
      "google chrome": { filePath: "chrome", matchTerms: ["chrome"] },
      edge: { filePath: "msedge", matchTerms: ["msedge", "edge"] },
      "microsoft edge": { filePath: "msedge", matchTerms: ["msedge", "edge"] },
      browser: {
        filePath: "explorer.exe",
        args: ["https://www.google.com"],
        matchTerms: ["chrome", "msedge", "firefox", "brave", "opera", "browser"],
      },
      terminal: { filePath: "wt.exe", matchTerms: ["windowsterminal", "wt", "powershell", "cmd"] },
      "windows terminal": { filePath: "wt.exe", matchTerms: ["windowsterminal", "wt"] },
      powershell: { filePath: "powershell.exe", matchTerms: ["powershell", "pwsh"] },
      notepad: { filePath: "notepad.exe", matchTerms: ["notepad"] },
      notes: { filePath: "notepad.exe", matchTerms: ["notepad"] },
      calculator: {
        filePath: "calc.exe",
        matchTerms: ["calculator", "calculatorapp", "calc"],
      },
      calc: {
        filePath: "calc.exe",
        matchTerms: ["calculator", "calculatorapp", "calc"],
      },
      code: { filePath: "code", matchTerms: ["code"] },
      vscode: { filePath: "code", matchTerms: ["code"] },
      "vs code": { filePath: "code", matchTerms: ["code"] },
      explorer: { filePath: "explorer.exe", matchTerms: ["explorer"], allowExplorerPid: true },
      "file explorer": { filePath: "explorer.exe", matchTerms: ["explorer"], allowExplorerPid: true },
      files: { filePath: "explorer.exe", matchTerms: ["explorer"], allowExplorerPid: true },
      settings: {
        filePath: "explorer.exe",
        args: ["ms-settings:"],
        matchTerms: ["systemsettings", "settings"],
      },
      clock: {
        filePath: "explorer.exe",
        args: ["ms-clock:"],
        matchTerms: ["time", "clock"],
      },
      camera: {
        filePath: "explorer.exe",
        args: ["microsoft.windows.camera:"],
        matchTerms: ["windowscamera", "camera"],
      },
      paint: { filePath: "mspaint.exe", matchTerms: ["mspaint", "paint"] },
      mspaint: { filePath: "mspaint.exe", matchTerms: ["mspaint", "paint"] },
      "ms paint": { filePath: "mspaint.exe", matchTerms: ["mspaint", "paint"] },
      painting: { filePath: "mspaint.exe", matchTerms: ["mspaint", "paint"] },
      "paint app": { filePath: "mspaint.exe", matchTerms: ["mspaint", "paint"] },
      cmd: { filePath: "cmd.exe", matchTerms: ["cmd"] },
      "command prompt": { filePath: "cmd.exe", matchTerms: ["cmd"] },
      "snipping tool": { filePath: "SnippingTool.exe", matchTerms: ["snippingtool", "screenclippinghost", "snip"] },
      photos: { filePath: "explorer.exe", args: ["ms-photos:"], matchTerms: ["photos", "microsoft.photos"] },
      store: { filePath: "explorer.exe", args: ["ms-windows-store:"], matchTerms: ["winstore", "store"] },
      word: { filePath: "winword.exe", matchTerms: ["winword", "word"] },
      excel: { filePath: "excel.exe", matchTerms: ["excel"] },
      powerpoint: { filePath: "powerpnt.exe", matchTerms: ["powerpnt", "powerpoint"] },
      vlc: { filePath: "vlc.exe", matchTerms: ["vlc"] },
    };

    const mapped = quickLaunch[low];
    const specB64 = Buffer.from(
      JSON.stringify({
        query: clean,
        mappedFile: mapped?.filePath ?? "",
        mappedArgs: mapped?.args ?? [],
        matchTerms: Array.from(
          new Set([low, ...(mapped?.matchTerms ?? [])].map((t) => t.trim().toLowerCase()).filter(Boolean))
        ),
        allowExplorerPid: Boolean(mapped?.allowExplorerPid),
      }),
      "utf-8"
    ).toString("base64");

    // Launch via quickLaunch/Start-Process/StartApps/Get-Command, then poll up to ~500ms for a matching process or visible window.
    const psLaunch = `
      $spec = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${specB64}")) | ConvertFrom-Json;
      $q = [string]$spec.query;
      $ql = $q.Trim().ToLowerInvariant();
      $terms = New-Object System.Collections.Generic.List[string];
      foreach ($t in @($spec.matchTerms)) { if ($t) { $terms.Add([string]$t) } }
      $launched = $false;
      $launchedName = $q;
      $spawnedPid = 0;
      $spawnedIsExplorer = [bool]$spec.allowExplorerPid;
      $launchErr = "";

      if ($spec.mappedFile) {
        $exe = [string]$spec.mappedFile;
        $argList = @($spec.mappedArgs | Where-Object { $_ -ne $null -and [string]$_ -ne "" });
        try {
          $isScript = $exe.ToLowerInvariant().EndsWith(".cmd") -or $exe.ToLowerInvariant().EndsWith(".bat");
          if ($argList.Count -gt 0) {
            $p = Start-Process -FilePath $exe -ArgumentList $argList -PassThru -ErrorAction Stop;
          } elseif ($isScript) {
            $p = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru -ErrorAction Stop;
          } else {
            $p = Start-Process -FilePath $exe -PassThru -ErrorAction Stop;
          }
          if ($null -ne $p) {
            $spawnedPid = [int]$p.Id;
            if ($exe.ToLowerInvariant() -eq "explorer.exe" -and -not $spec.allowExplorerPid) {
              $spawnedPid = 0;
            }
          }
          $launched = $true;
        } catch {
          $launchErr = $_.Exception.Message;
        }
      }

      if (-not $launched) {
        $apps = @(Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -and $_.Name.ToLowerInvariant().Contains($ql) });
        $app = $apps | Sort-Object @{ Expression = { $_.Name.ToLowerInvariant() -eq $ql }; Descending = $true } | Select-Object -First 1;
        if ($null -ne $app -and $app.AppID) {
          try {
            [void](Start-Process -FilePath "explorer.exe" -ArgumentList ("shell:AppsFolder\\" + $app.AppID) -ErrorAction Stop);
            $launched = $true;
            $launchedName = [string]$app.Name;
            $terms.Add($launchedName.ToLowerInvariant());
            $spawnedPid = 0;
          } catch {
            $launchErr = $_.Exception.Message;
          }
        }
      }

      if (-not $launched) {
        $cmd = Get-Command $q -ErrorAction SilentlyContinue | Select-Object -First 1;
        if ($null -ne $cmd -and $cmd.Source) {
          try {
            $src = [string]$cmd.Source;
            $isScript = $src.ToLowerInvariant().EndsWith(".cmd") -or $src.ToLowerInvariant().EndsWith(".bat");
            if ($isScript) {
              $p = Start-Process -FilePath $src -WindowStyle Hidden -PassThru -ErrorAction Stop;
            } else {
              $p = Start-Process -FilePath $src -PassThru -ErrorAction Stop;
            }
            if ($null -ne $p) { $spawnedPid = [int]$p.Id }
            $launched = $true;
            $launchedName = [string]$cmd.Name;
            $base = [System.IO.Path]::GetFileNameWithoutExtension($launchedName).ToLowerInvariant();
            if ($base) { $terms.Add($base) }
          } catch {
            $launchErr = $_.Exception.Message;
          }
        }
      }

      if (-not $launched) {
        if ($launchErr) {
          Write-Output ("ERR:" + $launchErr);
        } else {
          Write-Output "NOT_FOUND";
        }
        exit 0;
      }

      $matchedInfo = "";
      for ($attempt = 0; $attempt -lt 12; $attempt++) {
        $procs = @(Get-Process -ErrorAction SilentlyContinue);
        $withWindow = $procs | Where-Object {
          $hit = $false;
          if ($_.MainWindowHandle -ne [IntPtr]::Zero) {
            $pn = if ($_.ProcessName) { $_.ProcessName.ToLowerInvariant() } else { "" };
            $wt = if ($_.MainWindowTitle) { $_.MainWindowTitle.ToLowerInvariant() } else { "" };
            foreach ($t in $terms) {
              if ($t -and ($pn.Contains($t) -or $wt.Contains($t))) { $hit = $true; break }
            }
          }
          $hit
        } | Select-Object -First 1;

        if ($null -ne $withWindow) {
          $matchedInfo = "$($withWindow.ProcessName) (pid=$($withWindow.Id), window=$($withWindow.MainWindowTitle))";
          break;
        }

        $byName = $procs | Where-Object {
          $hit = $false;
          $pn = if ($_.ProcessName) { $_.ProcessName.ToLowerInvariant() } else { "" };
          $wt = if ($_.MainWindowTitle) { $_.MainWindowTitle.ToLowerInvariant() } else { "" };
          foreach ($t in $terms) {
            if ($t -and ($pn.Contains($t) -or $wt.Contains($t))) { $hit = $true; break }
          }
          $hit
        } | Select-Object -First 1;

        if ($null -ne $byName) {
          $matchedInfo = "$($byName.ProcessName) (pid=$($byName.Id))";
          break;
        }

        if ($spawnedPid -gt 0 -and ($attempt -ge 1 -or $spawnedIsExplorer)) {
          $byPid = Get-Process -Id $spawnedPid -ErrorAction SilentlyContinue;
          if ($null -ne $byPid -and -not $byPid.HasExited) {
            $matchedInfo = "$($byPid.ProcessName) (pid=$($byPid.Id))";
            break;
          }
        }

        if ($attempt -lt 11) {
          Start-Sleep -Milliseconds 200;
        }
      }

      if ($matchedInfo) {
        Write-Output ("VERIFIED:" + $launchedName + "|" + $matchedInfo);
      } else {
        Write-Output ("UNVERIFIED:" + $launchedName);
      }
    `;

    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      psLaunch,
    ]);
    const out = res.stdout.trim();
    if (out.startsWith("VERIFIED:")) {
      const rest = out.slice("VERIFIED:".length);
      const sepIdx = rest.indexOf("|");
      const appLabel = (sepIdx >= 0 ? rest.slice(0, sepIdx) : rest).trim() || clean;
      const procDetail = sepIdx >= 0 ? rest.slice(sepIdx + 1).trim() : "";
      return {
        ok: true,
        verified: true,
        action: "launch",
        app: appLabel,
        detail: procDetail ? `Verified running process/window: ${procDetail}` : "Verified running process",
      };
    }
    if (out.startsWith("UNVERIFIED:")) {
      const appLabel = out.slice("UNVERIFIED:".length).trim() || clean;
      return {
        ok: true,
        verified: false,
        action: "launch",
        app: appLabel,
        detail: `Launch dispatched for '${appLabel}', but no matching process or visible window was verified within 500ms.`,
      };
    }
    if (out.startsWith("ERR:")) {
      return {
        ok: false,
        verified: false,
        action: "launch",
        app: clean,
        detail: out.slice(4).trim() || `Failed to launch '${clean}' on Windows.`,
      };
    }
    return {
      ok: false,
      verified: false,
      action: "launch",
      app: clean,
      detail:
        out === "NOT_FOUND" || !res.stderr.trim()
          ? `Application '${clean}' not found on Windows.`
          : res.stderr.trim(),
    };
  }

  public override async appControl(action: AppControlAction, appName: string): Promise<AppControlResult> {
    const clean = appName.trim();
    this.recordCommand("appControl", [action, clean]);
    if (this.isMock) {
      return { ok: true, action, app: clean, detail: "MOCK_SUCCESS" };
    }
    if (!clean) {
      return { ok: false, verified: false, action, app: clean, detail: "Application name is required" };
    }

    const b64 = Buffer.from(clean.replace(/\0/g, ""), "utf-8").toString("base64");

    if (action === "launch") {
      return this.launchAndVerifyWindowsApp(clean);
    }

    if (action === "focus") {
      const psFocus = `
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFocus {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@ -ErrorAction SilentlyContinue;
        $q = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64}")).Trim().ToLowerInvariant();
        $p = Get-Process -ErrorAction SilentlyContinue | Where-Object {
          $_.MainWindowHandle -ne [IntPtr]::Zero -and (
            $_.ProcessName.ToLowerInvariant().Contains($q) -or
            ($_.MainWindowTitle -and $_.MainWindowTitle.ToLowerInvariant().Contains($q))
          )
        } | Select-Object -First 1;
        if ($null -eq $p) { Write-Output "NOT_FOUND"; exit 0 }
        $h = $p.MainWindowHandle;
        if ([WinFocus]::IsIconic($h)) { [void][WinFocus]::ShowWindowAsync($h, 9); }
        else { [void][WinFocus]::ShowWindowAsync($h, 5); }
        $fgOk = [WinFocus]::SetForegroundWindow($h);
        Start-Sleep -Milliseconds 100;
        Write-Output ("OK:" + $p.ProcessName + " - " + $p.MainWindowTitle + " (fg=" + $fgOk + ")");
      `;
      const res = await this.runParameterized("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psFocus,
      ]);
      const out = res.stdout.trim();
      if (out.startsWith("OK:")) {
        return { ok: true, action, app: clean, detail: out.slice(3).trim() };
      }
      return { ok: false, action, app: clean, detail: `No open window matching '${clean}'.` };
    }

    if (action === "close") {
      const psClose = `
        $q = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64}")).Trim().ToLowerInvariant();
        if ($q -eq "explorer") { Write-Output "REFUSED_SHELL"; exit 0 }
        $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
          $_.MainWindowHandle -ne [IntPtr]::Zero -and (
            $_.ProcessName.ToLowerInvariant() -eq $q -or
            $_.ProcessName.ToLowerInvariant().Contains($q) -or
            ($_.MainWindowTitle -and $_.MainWindowTitle.ToLowerInvariant().Contains($q))
          )
        };
        if (-not $procs) { Write-Output "NOT_FOUND"; exit 0 }
        $count = 0;
        foreach ($p in $procs) {
          if ($p.ProcessName.ToLowerInvariant() -eq "explorer") { continue }
          if (-not $p.CloseMainWindow()) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;
          }
          try { [void]$p.WaitForExit(350); } catch {}
          if ($p.HasExited) { $count++; }
        }
        Write-Output ("CLOSED:" + $count);
      `;
      const res = await this.runParameterized("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psClose,
      ]);
      const out = res.stdout.trim();
      if (out.startsWith("CLOSED:") && Number(out.slice(7)) > 0) {
        return { ok: true, action, app: clean, detail: out };
      }
      return { ok: false, action, app: clean, detail: `Could not close '${clean}' (${out}).` };
    }

    return { ok: false, action, app: clean, detail: `Unsupported action '${action}'` };
  }

  protected async getSystemClipboardText(): Promise<string> {
    const res = await this.runParameterized("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-Clipboard",
    ]);
    return res.stdout;
  }
}

// ============================================================================
// macOS Driver (darwin)
// ============================================================================
export class MacAdapter extends BaseOSAdapter {
  public readonly platform: NodeJS.Platform = "darwin";

  public async setSystemVolume(levelPct: number): Promise<{ volume: number }> {
    const clamped = Math.max(0, Math.min(100, Math.round(levelPct)));
    this.currentVolume = clamped;
    this.isMuted = false;
    await this.runParameterized("osascript", ["-e", `set volume output volume ${clamped}`]);
    return { volume: clamped };
  }

  public async toggleSystemMute(): Promise<{ muted: boolean }> {
    this.isMuted = !this.isMuted;
    await this.runParameterized("osascript", [
      "-e",
      "set volume output muted (not (output muted of (get volume settings)))",
    ]);
    return { muted: this.isMuted };
  }

  public async toggleMicrophoneMute(): Promise<{ micMuted: boolean }> {
    this.isMicMuted = !this.isMicMuted;
    const vol = this.isMicMuted ? 0 : 75;
    await this.runParameterized("osascript", ["-e", `set volume input volume ${vol}`]);
    return { micMuted: this.isMicMuted };
  }

  public async mediaControl(cmd: MediaControlCommand): Promise<{ action: string; success: boolean }> {
    const scriptMap: Record<MediaControlCommand, string> = {
      PLAY_PAUSE: 'tell application "Music" to playpause',
      NEXT: 'tell application "Music" to next track',
      PREV: 'tell application "Music" to previous track',
    };
    await this.runParameterized("osascript", ["-e", scriptMap[cmd]]);
    return { action: cmd, success: true };
  }

  public async lockWorkstation(): Promise<void> {
    await this.runParameterized("pmset", ["displaysleepnow"]);
  }

  public async switchVirtualDesktop(direction: "LEFT" | "RIGHT"): Promise<{ switched: string }> {
    const keyCode = direction === "LEFT" ? 123 : 124;
    const script = `tell application "System Events" to key code ${keyCode} using control down`;
    await this.runParameterized("osascript", ["-e", script]);
    return { switched: direction };
  }

  public async launchWhitelistedApp(
    appSlug: WhitelistedAppSlug
  ): Promise<{ launched: string; pid?: number }> {
    const appMap: Record<WhitelistedAppSlug, string> = {
      browser: "Safari",
      terminal: "Terminal",
      notes: "Notes",
      music: "Music",
      code: "Visual Studio Code",
      calculator: "Calculator",
    };

    const appName = appMap[appSlug];
    if (!appName) {
      throw new Error(`Unauthorized application slug: ${appSlug}`);
    }

    await this.runParameterized("open", ["-a", appName]);
    return { launched: appSlug };
  }

  public async showDesktopNotification(title: string, body: string): Promise<void> {
    await this.runParameterized("osascript", [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "--",
      title.replace(/\0/g, ""),
      body.replace(/\0/g, ""),
    ]);
  }

  public async setDoNotDisturb(enabled: boolean): Promise<void> {
    this.isDndEnabled = enabled;
    const script = `
      tell application "System Events"
        -- Toggles Focus / Do Not Disturb
        keystroke "d" using {command down, control down}
      end tell
    `;
    await this.runParameterized("osascript", ["-e", script]);
  }

  protected async getSystemClipboardText(): Promise<string> {
    const res = await this.runParameterized("pbpaste", []);
    return res.stdout;
  }
}

// ============================================================================
// Linux Driver (linux)
// ============================================================================
export class LinuxAdapter extends BaseOSAdapter {
  public readonly platform: NodeJS.Platform = "linux";

  public async setSystemVolume(levelPct: number): Promise<{ volume: number }> {
    const clamped = Math.max(0, Math.min(100, Math.round(levelPct)));
    this.currentVolume = clamped;
    this.isMuted = false;
    await this.runParameterized("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${clamped}%`]);
    return { volume: clamped };
  }

  public async toggleSystemMute(): Promise<{ muted: boolean }> {
    this.isMuted = !this.isMuted;
    await this.runParameterized("pactl", ["set-sink-mute", "@DEFAULT_SINK@", "toggle"]);
    return { muted: this.isMuted };
  }

  public async toggleMicrophoneMute(): Promise<{ micMuted: boolean }> {
    this.isMicMuted = !this.isMicMuted;
    await this.runParameterized("pactl", ["set-source-mute", "@DEFAULT_SOURCE@", "toggle"]);
    return { micMuted: this.isMicMuted };
  }

  public async mediaControl(cmd: MediaControlCommand): Promise<{ action: string; success: boolean }> {
    const cmdMap: Record<MediaControlCommand, string> = {
      PLAY_PAUSE: "play-pause",
      NEXT: "next",
      PREV: "previous",
    };
    await this.runParameterized("playerctl", [cmdMap[cmd]]);
    return { action: cmd, success: true };
  }

  public async lockWorkstation(): Promise<void> {
    await this.runParameterized("loginctl", ["lock-session"]);
  }

  public async switchVirtualDesktop(direction: "LEFT" | "RIGHT"): Promise<{ switched: string }> {
    const step = direction === "LEFT" ? "-1" : "+1";
    await this.runParameterized("xdotool", ["set_desktop", "--relative", step]);
    return { switched: direction };
  }

  public async launchWhitelistedApp(
    appSlug: WhitelistedAppSlug
  ): Promise<{ launched: string; pid?: number }> {
    const appMap: Record<WhitelistedAppSlug, { cmd: string; args: string[] }> = {
      browser: { cmd: "xdg-open", args: ["https://www.google.com"] },
      terminal: { cmd: "x-terminal-emulator", args: [] },
      notes: { cmd: "gedit", args: [] },
      music: { cmd: "rhythmbox", args: [] },
      code: { cmd: "code", args: [] },
      calculator: { cmd: "gnome-calculator", args: [] },
    };

    const target = appMap[appSlug];
    if (!target) {
      throw new Error(`Unauthorized application slug: ${appSlug}`);
    }

    await this.runParameterized(target.cmd, target.args);
    return { launched: appSlug };
  }

  public async showDesktopNotification(title: string, body: string): Promise<void> {
    await this.runParameterized("notify-send", [title, body]);
  }

  public async setDoNotDisturb(enabled: boolean): Promise<void> {
    this.isDndEnabled = enabled;
    await this.runParameterized("dunstctl", ["set-paused", enabled ? "true" : "false"]);
  }

  protected async getSystemClipboardText(): Promise<string> {
    const res = await this.runParameterized("xclip", ["-selection", "clipboard", "-o"]);
    return res.stdout;
  }
}

/**
 * Factory function creating the appropriate OS automation driver for the current system.
 */
export function createOSAdapter(options?: OSAdapterOptions): OSAutomationAdapter {
  const currentPlatform = os.platform();

  if (currentPlatform === "win32") {
    return new WindowsAdapter(options);
  } else if (currentPlatform === "darwin") {
    return new MacAdapter(options);
  } else {
    return new LinuxAdapter(options);
  }
}
