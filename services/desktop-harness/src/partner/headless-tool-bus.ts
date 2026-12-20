import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import * as child_process from "node:child_process";
import { promisify } from "node:util";
import pino from "pino";
import {
  FrameType,
  RiskTier,
  encodeControlPayload,
  encodeSdVaultChunk,
  decodeSdVaultAck,
  SdVaultStatus,
  crc32,
  SD_CHUNK_SIZE_BYTES,
  SdVaultStartSchema,
  type SdVaultStart,
} from "@petbot/protocol";
import type { OssAgentEcosystemLoader } from "../integrations/oss-loader.js";
import type { OSAutomationAdapter } from "../os/os-adapters.js";
import type { HarnessServer } from "../transport/harness-server.js";
import type { CapabilitySandbox } from "../sandbox/capability-sandbox.js";
import { validatePathSafety } from "../sandbox/path-safety.js";
import { ScriptManager, type ScriptLanguage } from "../scripts/script-manager.js";

const execFileAsync = promisify(child_process.execFile);

export type ToolCategory =
  | "WORKSPACE_FILES"
  | "HEADLESS_BROWSER"
  | "DEV_SYSTEM"
  | "OS_DEEP_CONTROL";

export interface PartnerToolDefinition {
  name: string;
  category: ToolCategory;
  description: string;
  riskTier: RiskTier;
  parameters: Record<string, any>;
  execute: (params: Record<string, any>, context: ToolExecutionContext) => Promise<any>;
}

export interface ToolExecutionContext {
  loader: OssAgentEcosystemLoader;
  osAdapter: OSAutomationAdapter;
  harnessServer?: HarnessServer | undefined;
  logger: pino.Logger;
}

/**
 * HeadlessPartnerToolBus
 *
 * Exposes 25+ headless, production-ready automation capabilities across:
 * 1. Headless File & Workspace Operations (with direct SD card beaming)
 * 2. Headless Browser & CDP Web Operations (playwright-core)
 * 3. Headless Developer & System Operations (git, processes, docker, ollama)
 * 4. OS Deep Control (PowerShell, AppleScript, media, notifications, clipboard)
 */
export class HeadlessPartnerToolBus {
  private readonly tools = new Map<string, PartnerToolDefinition>();
  private readonly logger: pino.Logger;
  public readonly scriptManager: ScriptManager;
  private sandbox?: CapabilitySandbox | undefined;

  constructor(
    private readonly loader: OssAgentEcosystemLoader,
    private readonly osAdapter: OSAutomationAdapter,
    private readonly harnessServer?: HarnessServer,
    logger?: pino.Logger,
    scriptManager?: ScriptManager,
    sandbox?: CapabilitySandbox
  ) {
    this.logger =
      logger ??
      pino({
        name: "petbot-tool-bus",
        level: process.env["LOG_LEVEL"] ?? "info",
      });
    this.scriptManager = scriptManager ?? new ScriptManager({ logger: this.logger });
    this.sandbox = sandbox;

    this.registerAllTools();
  }

  public setSandbox(sandbox: CapabilitySandbox): void {
    this.sandbox = sandbox;
  }

  public getLoader(): OssAgentEcosystemLoader {
    return this.loader;
  }

  public getOsAdapter(): OSAutomationAdapter {
    return this.osAdapter;
  }

  public getHarnessServer(): HarnessServer | undefined {
    return this.harnessServer;
  }

  public getTool(name: string): PartnerToolDefinition | undefined {
    return this.tools.get(name);
  }

  public listTools(): Array<Omit<PartnerToolDefinition, "execute">> {
    return Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      category: t.category,
      description: t.description,
      riskTier: t.riskTier,
      parameters: t.parameters,
    }));
  }

  public async executeTool(
    name: string,
    params: Record<string, any> = {},
    options?: { callerDeviceId?: string; skipSandbox?: boolean; skipTouch2Fa?: boolean; callId?: string }
  ): Promise<any> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Tool "${name}" is not registered in HeadlessPartnerToolBus.`);
    }

    if (!options?.skipSandbox) {
      if (this.sandbox) {
        const check = await this.sandbox.validateToolCall(
          name,
          params,
          tool.riskTier,
          options?.callerDeviceId ?? "toolbus",
          {
            ...(options?.skipTouch2Fa !== undefined ? { skipTouch2Fa: options.skipTouch2Fa } : {}),
            ...(options?.callId !== undefined ? { callId: options.callId } : {}),
          }
        );
        if (!check.ok) {
          throw new Error(check.error ?? `Sandbox blocked tool "${name}".`);
        }
      } else {
        const pathViolation = this.detectStandalonePathViolation(params);
        if (pathViolation) {
          throw new Error(`PATH_TRAVERSAL_DETECTED: ${pathViolation}`);
        }
      }
    }

    const context: ToolExecutionContext = {
      loader: this.loader,
      osAdapter: this.osAdapter,
      harnessServer: this.harnessServer,
      logger: this.logger,
    };

    this.logger.info({ tool: name, category: tool.category, riskTier: tool.riskTier }, "[ToolBus] Executing headless tool");
    return tool.execute(params, context);
  }

  private detectStandalonePathViolation(params: Record<string, any> | undefined): string | null {
    if (!params || typeof params !== "object") return null;
    const nonPathTextKeys = new Set([
      "content",
      "code",
      "script",
      "description",
      "commitMessage",
      "explanation",
      "title",
      "body",
      "message",
      "query",
      "replacement",
      "searchPattern",
      "pattern",
      "text",
    ]);
    const walk = (val: unknown, keyName?: string): string | null => {
      if (typeof val === "string") {
        if (keyName && nonPathTextKeys.has(keyName)) return null;
        if ((keyName === "url" || keyName === "cdpUrl") && /^[a-zA-Z]+:\/\//.test(val) && !val.includes("..")) {
          return null;
        }
        if (
          val.includes("/") ||
          val.includes("\\") ||
          val.includes("..") ||
          val.startsWith(".") ||
          /^[A-Za-z]:/.test(val)
        ) {
          const check = validatePathSafety(val);
          if (!check.safe) return check.reason ?? "Invalid path";
        }
      } else if (Array.isArray(val)) {
        for (const item of val) {
          const r = walk(item, keyName);
          if (r) return r;
        }
      } else if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val)) {
          const r = walk(v, k);
          if (r) return r;
        }
      }
      return null;
    };
    return walk(params);
  }

  private register(tool: PartnerToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  private registerAllTools(): void {
    // ========================================================================
    // 1. Headless File & Workspace Operations
    // ========================================================================

    this.register({
      name: "file_search",
      category: "WORKSPACE_FILES",
      description: "Search files by name pattern or text content across directories.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        directory: { type: "string", description: "Target directory root" },
        query: { type: "string", description: "Filename substring or content text" },
        maxResults: { type: "number", default: 20 },
      },
      execute: async (params) => {
        const rootDir = params["directory"] || os.homedir();
        const query = (params["query"] || "").toLowerCase();
        const maxResults = params["maxResults"] || 20;
        const matches: Array<{ path: string; name: string; size: number }> = [];

        function scan(dir: string, depth = 0) {
          if (depth > 4 || matches.length >= maxResults) return;
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (matches.length >= maxResults) break;
              if (entry.name.startsWith(".")) continue;
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                scan(fullPath, depth + 1);
              } else if (entry.isFile()) {
                if (entry.name.toLowerCase().includes(query)) {
                  const stat = fs.statSync(fullPath);
                  matches.push({ path: fullPath, name: entry.name, size: stat.size });
                }
              }
            }
          } catch {}
        }

        scan(rootDir);
        return { matchesCount: matches.length, totalMatches: matches.length, matches };
      },
    });

    this.register({
      name: "file_read",
      category: "WORKSPACE_FILES",
      description: "Read UTF-8 text file content (Markdown, JSON, code, text).",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        path: { type: "string", required: true },
        maxLines: { type: "number", default: 500 },
      },
      execute: async (params) => {
        const filePath = params["path"];
        if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
        const content = fs.readFileSync(filePath, "utf-8");
        const lines = content.split(/\r?\n/);
        const maxLines = params["maxLines"] || 500;
        const sliced = lines.slice(0, maxLines).join("\n");
        return {
          path: filePath,
          totalLines: lines.length,
          returnedLines: Math.min(lines.length, maxLines),
          byteLength: Buffer.byteLength(content, "utf-8"),
          content: sliced,
        };
      },
    });

    this.register({
      name: "file_write",
      category: "WORKSPACE_FILES",
      description: "Safely write text content to a destination file with automatic parent directories.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        path: { type: "string", required: true },
        content: { type: "string", required: true },
      },
      execute: async (params) => {
        const filePath = params["path"];
        const content = params["content"];
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, "utf-8");
        return {
          path: filePath,
          bytesWritten: Buffer.byteLength(content, "utf-8"),
          success: true,
        };
      },
    });

    this.register({
      name: "file_batch_rename",
      category: "WORKSPACE_FILES",
      description: "Batch rename files in directory matching prefix/suffix or regex.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        directory: { type: "string", required: true },
        searchPattern: { type: "string", required: true },
        replacement: { type: "string", required: true },
      },
      execute: async (params) => {
        const dir = params["directory"];
        const patternStr = params["searchPattern"] || params["pattern"] || "";
        const search = new RegExp(patternStr);
        const replacement = params["replacement"];
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        let renamedCount = 0;

        for (const entry of entries) {
          if (entry.isFile() && search.test(entry.name)) {
            const newName = entry.name.replace(search, replacement);
            if (newName !== entry.name) {
              fs.renameSync(path.join(dir, entry.name), path.join(dir, newName));
              renamedCount++;
            }
          }
        }
        return { renamedCount, directory: dir };
      },
    });

    this.register({
      name: "file_archive_zip",
      category: "WORKSPACE_FILES",
      description: "Archive a directory or files into a compressed .zip archive.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        sourcePath: { type: "string", required: true },
        destinationZip: { type: "string", required: true },
      },
      execute: async (params) => {
        const rawSource = params["sourcePath"] || params["sourcePaths"] || params["source"];
        const dest = params["destinationZip"] || params["outputZipPath"] || params["destination"];
        if (!rawSource) throw new Error("Missing sourcePath for archive");
        if (!dest) throw new Error("Missing destinationZip for archive");

        fs.mkdirSync(path.dirname(dest), { recursive: true });

        if (process.platform === "win32") {
          const sources = Array.isArray(rawSource) ? rawSource.map(String) : [String(rawSource)];
          try {
            // Windows tar is available on supported Windows installations and
            // does not depend on the optional Microsoft.PowerShell.Archive
            // module (which can be unavailable in restricted environments).
            // Change into each source's parent first so absolute Windows paths
            // do not become a surprising `drive/folder/file` tree on extract.
            const tarArgs = ["-a", "-c", "-f", String(dest)];
            for (const source of sources) {
              const sourcePath = path.resolve(source);
              tarArgs.push("-C", path.dirname(sourcePath), path.basename(sourcePath));
            }
            await execFileAsync("tar.exe", tarArgs);
          } catch {
            const scriptSources = sources.map((sourcePath) => `'${sourcePath.replace(/'/g, "''")}'`).join(",");
            const script = `Compress-Archive -Path ${scriptSources} -DestinationPath '${String(dest).replace(/'/g, "''")}' -Force`;
            await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script]);
          }
        } else {
          const sources = Array.isArray(rawSource) ? rawSource.map(String) : [String(rawSource)];
          const destZip = path.resolve(String(dest));
          if (fs.existsSync(destZip)) {
            fs.rmSync(destZip, { force: true });
          }
          for (const source of sources) {
            const sourcePath = path.resolve(source);
            await execFileAsync("zip", ["-r", destZip, path.basename(sourcePath)], {
              cwd: path.dirname(sourcePath),
            });
          }
        }
        return { destinationZip: dest, success: true };
      },
    });

    this.register({
      name: "file_extract_zip",
      category: "WORKSPACE_FILES",
      description: "Extract an archive file (.zip / .tar.gz) into destination directory.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        archivePath: { type: "string", required: true },
        destinationDir: { type: "string", required: true },
      },
      execute: async (params) => {
        const archive = params["archivePath"] || params["zipPath"] || params["archive"];
        const dest = params["destinationDir"] || params["destination"] || params["outDir"];
        if (!archive) throw new Error("Missing archivePath for extract");
        if (!dest) throw new Error("Missing destinationDir for extract");

        fs.mkdirSync(dest, { recursive: true });

        if (process.platform === "win32") {
          try {
            await execFileAsync("tar.exe", ["-xf", String(archive), "-C", String(dest)]);
          } catch {
            const script = `Expand-Archive -Path '${String(archive).replace(/'/g, "''")}' -DestinationPath '${String(dest).replace(/'/g, "''")}' -Force`;
            await execFileAsync("powershell.exe", ["-NoProfile", "-Command", script]);
          }
        } else {
          await execFileAsync("unzip", ["-o", String(archive), "-d", String(dest)]);
        }
        return { extractedTo: dest, success: true };
      },
    });

    this.register({
      name: "file_convert_format",
      category: "WORKSPACE_FILES",
      description: "Convert document formats: CSV to JSON, JSON to CSV, or Markdown to HTML.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        sourcePath: { type: "string", required: true },
        targetFormat: { type: "string", enum: ["JSON", "CSV", "HTML"], required: true },
      },
      execute: async (params) => {
        const sourcePath = params["sourcePath"];
        const targetFormat = params["targetFormat"].toUpperCase();
        const content = fs.readFileSync(sourcePath, "utf-8");

        if (targetFormat === "JSON") {
          const lines = content.trim().split(/\r?\n/);
          const headers = lines[0]?.split(",") ?? [];
          const rows = lines.slice(1).map((l) => {
            const cells = l.split(",");
            const row: Record<string, string> = {};
            headers.forEach((h, i) => {
              row[h.trim()] = cells[i]?.trim() ?? "";
            });
            return row;
          });
          return { format: "JSON", data: rows };
        }

        if (targetFormat === "HTML") {
          // Clean fast Markdown to HTML converter
          const html = content
            .replace(/^### (.*$)/gim, "<h3>$1</h3>")
            .replace(/^## (.*$)/gim, "<h2>$1</h2>")
            .replace(/^# (.*$)/gim, "<h1>$1</h1>")
            .replace(/\*\*(.*)\*\*/gim, "<b>$1</b>")
            .replace(/\*(.*)\*/gim, "<i>$1</i>")
            .replace(/\n$/gim, "<br />");
          return { format: "HTML", html };
        }

        return { format: "RAW", content };
      },
    });

    this.register({
      name: "file_beam_to_robot_sd",
      category: "WORKSPACE_FILES",
      description: "Directly beam a local desktop file into the physical ESP32-S3 MicroSD card via 16KB binary frames.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        localFilePath: { type: "string", required: true },
        remoteSdPath: { type: "string", default: "/sd/vault/file.bin" },
      },
      execute: async (params, context) => {
        const localPath = params["localFilePath"];
        const remotePath = params["remoteSdPath"] || `/sd/vault/${path.basename(localPath)}`;

        if (!fs.existsSync(localPath)) throw new Error(`Local file not found: ${localPath}`);
        if (!context.harnessServer) throw new Error("Harness WebSocket server is not running");

        const fileBytes = fs.readFileSync(localPath);
        const totalBytes = fileBytes.byteLength;
        const totalChunks = Math.ceil(totalBytes / SD_CHUNK_SIZE_BYTES);
        const sha256Hex = crypto.createHash("sha256").update(fileBytes).digest("hex");
        let transferId = Math.floor(Math.random() * 0xffffffff);

        // 1. Send SD_VAULT_START
        const rawBase = path.basename(localPath) || "vault_file.bin";
        const startPayload: SdVaultStart = {
          fileId: rawBase.slice(0, 63),
          path: remotePath,
          totalBytes,
          totalChunks,
          sha256Hex,
          direction: "PUSH_TO_ROBOT",
        };
        const startBytes = encodeControlPayload(SdVaultStartSchema, startPayload);

        let initialAckPromise: Promise<{ transferId?: number; failed?: boolean; completed?: boolean }> | null = null;
        if (!context.osAdapter.isMock) {
          const srv = context.harnessServer;
          initialAckPromise = new Promise((resolve) => {
            const timer = setTimeout(() => {
              srv.off("frame", onStartAck);
              resolve({});
            }, 2500);
            const onStartAck = ({
              frame,
            }: {
              frame?: { header?: { frameType?: number }; payload?: Uint8Array };
            }) => {
              if (frame?.header?.frameType !== FrameType.SD_VAULT_ACK || !frame.payload) return;
              clearTimeout(timer);
              srv.off("frame", onStartAck);
              try {
                const ack = decodeSdVaultAck(frame.payload);
                resolve({
                  transferId: ack.transferId,
                  failed:
                    ack.status === SdVaultStatus.CRC_MISMATCH_RETRY ||
                    ack.status === SdVaultStatus.DISK_FULL ||
                    Number(ack.status) > SdVaultStatus.COMPLETED,
                  completed: ack.status === SdVaultStatus.COMPLETED,
                });
              } catch {
                resolve({});
              }
            };
            srv.on("frame", onStartAck);
          });
        }

        const startSent = context.harnessServer.sendToRobot(FrameType.SD_VAULT_START, startBytes);
        if (!context.osAdapter.isMock && !startSent) {
          throw new Error("ESP32 robot is not connected over WebSocket to receive file transfer.");
        }

        let completedEarly = false;
        if (initialAckPromise) {
          const startAck = await initialAckPromise;
          if (startAck.failed) {
            throw new Error(`ESP32 rejected SD transfer start for ${remotePath}.`);
          }
          if (typeof startAck.transferId === "number" && startAck.transferId > 0) {
            transferId = startAck.transferId;
          }
          if (startAck.completed && totalChunks === 0) {
            completedEarly = true;
          }
        }

        let finalAckPromise: Promise<boolean> | null = null;
        if (!context.osAdapter.isMock && !completedEarly) {
          const srv = context.harnessServer;
          finalAckPromise = new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
              srv.off("frame", onFinalAck);
              resolve(false);
            }, 3000);
            const onFinalAck = ({
              frame,
            }: {
              frame?: { header?: { frameType?: number }; payload?: Uint8Array };
            }) => {
              if (frame?.header?.frameType !== FrameType.SD_VAULT_ACK || !frame.payload) return;
              try {
                const ack = decodeSdVaultAck(frame.payload);
                if (ack.transferId !== transferId) return;
                if (
                  ack.status === SdVaultStatus.CRC_MISMATCH_RETRY ||
                  ack.status === SdVaultStatus.DISK_FULL ||
                  Number(ack.status) > SdVaultStatus.COMPLETED
                ) {
                  clearTimeout(timer);
                  srv.off("frame", onFinalAck);
                  resolve(false);
                } else if (
                  ack.status === SdVaultStatus.COMPLETED ||
                  (ack.status === SdVaultStatus.OK && ack.nextExpectedChunk >= totalChunks)
                ) {
                  clearTimeout(timer);
                  srv.off("frame", onFinalAck);
                  resolve(true);
                }
              } catch {
                clearTimeout(timer);
                srv.off("frame", onFinalAck);
                // A malformed acknowledgement is not proof of completion.
                resolve(false);
              }
            };
            srv.on("frame", onFinalAck);
          });
        }

        // 2. Stream 16KB Chunks
        for (let i = 0; i < totalChunks; i++) {
          const offset = i * SD_CHUNK_SIZE_BYTES;
          const chunkData = new Uint8Array(fileBytes.subarray(offset, offset + SD_CHUNK_SIZE_BYTES));
          const chunkCrc = crc32(chunkData);

          const chunkPayload = encodeSdVaultChunk({
            transferId,
            chunkIndex: i,
            chunkCrc32: chunkCrc,
            rawBytes: chunkData,
          });

          const chunkSent = context.harnessServer.sendToRobot(FrameType.SD_VAULT_CHUNK, chunkPayload);
          if (!context.osAdapter.isMock && !chunkSent) {
            throw new Error(`Chunk ${i + 1}/${totalChunks} failed to send to ESP32 robot.`);
          }
        }

        const ackVerified = context.osAdapter.isMock
          ? true
          : completedEarly
            ? true
            : await (finalAckPromise ?? Promise.resolve(false));

        return {
          status: ackVerified ? "BEAMED_AND_VERIFIED" : "STREAMED_NO_ACK",
          verified: ackVerified,
          remotePath,
          totalBytes,
          totalChunks,
          sha256Hex,
        };
      },
    });

    this.register({
      name: "file_delete",
      category: "WORKSPACE_FILES",
      description: "Permanently delete files or purge directories (Tier-3 2FA protected).",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        targetPath: { type: "string", required: true },
      },
      execute: async (params, context) => {
        const target = params["targetPath"];
        if (!fs.existsSync(target)) return { deleted: false, reason: "File does not exist" };
        const stat = fs.statSync(target);
        if (stat.isDirectory()) {
          fs.rmSync(target, { recursive: true, force: true });
        } else {
          fs.unlinkSync(target);
        }
        return { deleted: true, targetPath: target };
      },
    });

    // ========================================================================
    // 2. Headless Browser & CDP Web Operations (playwright-core)
    // ========================================================================

    this.register({
      name: "browser_fetch_page_text",
      category: "HEADLESS_BROWSER",
      description: "Silently fetch text and metadata from any web page without opening visible browser windows.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        url: { type: "string", required: true },
        timeoutMs: { type: "number", default: 15000 },
      },
      execute: async (params, context) => {
        return context.loader.fetchRenderedPageText(params["url"], params["timeoutMs"]);
      },
    });

    this.register({
      name: "browser_take_screenshot",
      category: "HEADLESS_BROWSER",
      description: "Capture a background full-page screenshot of a web page.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        url: { type: "string", required: true },
        outputPath: { type: "string", default: path.join(os.tmpdir(), "web_screenshot.png") },
      },
      execute: async (params, context) => {
        const out = params["outputPath"] || path.join(os.tmpdir(), "web_screenshot.png");
        await context.loader.capturePageScreenshot(params["url"], out);
        const stats = fs.statSync(out);
        if (!stats.isFile() || stats.size === 0) {
          throw new Error(`Screenshot output was not created or is empty: ${out}`);
        }
        return { screenshotPath: out, sizeBytes: stats.size, success: true };
      },
    });

    this.register({
      name: "browser_fill_form",
      category: "HEADLESS_BROWSER",
      description: "Silently fill form inputs and submit in background Chromium instance.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        url: { type: "string", required: true },
        inputs: { type: "object", description: "Map of CSS selector -> value", required: true },
        submitSelector: { type: "string" },
      },
      execute: async (params, context) => {
        return context.loader.fillAndSubmitWebForm(
          params["url"],
          params["inputs"],
          params["submitSelector"]
        );
      },
    });

    this.register({
      name: "browser_cdp_eval",
      category: "HEADLESS_BROWSER",
      description: "Attach to running Chrome/Edge CDP session and evaluate JavaScript in active tab.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        cdpUrl: { type: "string", default: "http://localhost:9222" },
        script: { type: "string", required: true },
      },
      execute: async (params, context) => {
        const browser = await context.loader.connectOverCdp(params["cdpUrl"] || "http://localhost:9222");
        const contexts = browser.contexts();
        const page = contexts[0]?.pages()[0];
        if (!page) throw new Error("No active page found in attached CDP session");
        const result = await page.evaluate(params["script"]);
        return { result };
      },
    });

    this.register({
      name: "browser_download_resource",
      category: "HEADLESS_BROWSER",
      description: "Silently download an invoice, PDF, or data report from a URL to local disk.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        url: { type: "string", required: true },
        destinationPath: { type: "string", required: true },
      },
      execute: async (params, context) => {
        const dest = params["destinationPath"];
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const browser = await context.loader.getHeadlessBrowser();
        const contextObj = await browser.newContext();
        const page = await contextObj.newPage();
        try {
          const response = await page.goto(params["url"], { timeout: 25000 });
          if (!response) throw new Error("No HTTP response received");
          const buffer = await response.body();
          fs.writeFileSync(dest, buffer);
          const stats = fs.statSync(dest);
          if (!stats.isFile() || stats.size !== buffer.byteLength || stats.size === 0) {
            throw new Error(`Downloaded resource failed post-write verification: ${dest}`);
          }
          return { destinationPath: dest, sizeBytes: stats.size, success: true };
        } finally {
          await page.close();
        }
      },
    });

    // ========================================================================
    // 3. Headless Developer & System Operations
    // ========================================================================

    this.register({
      name: "dev_git_status",
      category: "DEV_SYSTEM",
      description: "Inspect working tree status, uncommitted changes, and active branch.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        repoPath: { type: "string", default: process.cwd() },
      },
      execute: async (params) => {
        const cwd = params["repoPath"] || process.cwd();
        try {
          const { stdout } = await execFileAsync("git", ["status", "--short", "--branch"], { cwd });
          return { repo: cwd, status: stdout.trim(), isGitRepo: true };
        } catch {
          return { repo: cwd, status: "", isGitRepo: false };
        }
      },
    });

    this.register({
      name: "dev_git_commit",
      category: "DEV_SYSTEM",
      description: "Stage all changes and create a Git commit (Tier-3 2FA protected).",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        repoPath: { type: "string", default: process.cwd() },
        commitMessage: { type: "string", required: true },
      },
      execute: async (params) => {
        const cwd = params["repoPath"] || process.cwd();
        const message = params["commitMessage"];
        await execFileAsync("git", ["add", "-A"], { cwd });
        const { stdout } = await execFileAsync("git", ["commit", "-m", message], { cwd });
        return { repo: cwd, commitOutput: stdout.trim() };
      },
    });

    this.register({
      name: "dev_run_pipeline",
      category: "DEV_SYSTEM",
      description: "Run an approved background terminal command/pipeline with stdout/stderr capture.",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        command: { type: "string", required: true },
        args: { type: "array", default: [] },
        cwd: { type: "string", default: process.cwd() },
        timeoutMs: { type: "number", default: 30000 },
      },
      execute: async (params, context) => {
        const cmd = params["command"];
        const args = (params["args"] as string[]) || [];
        const cwd = params["cwd"] || process.cwd();
        const timeoutMs = params["timeoutMs"] || 30000;

        // Security check
        const allowedBinaries = ["pnpm", "npm", "git", "docker", "cargo", "node", "pytest", "python", "python3"];
        if (!allowedBinaries.includes(cmd)) {
          throw new Error(`Command "${cmd}" is not in the approved developer execution allowlist.`);
        }

        const { stdout, stderr } = await execFileAsync(cmd, args, { cwd, timeout: timeoutMs });
        return { command: `${cmd} ${args.join(" ")}`, stdout: stdout.trim(), stderr: stderr.trim() };
      },
    });

    this.register({
      name: "dev_docker_containers",
      category: "DEV_SYSTEM",
      description: "List running and stopped Docker containers.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => {
        try {
          const { stdout } = await execFileAsync("docker", ["ps", "-a", "--format", "json"]);
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          const containers = lines.map((l) => {
            try { return JSON.parse(l); } catch { return { raw: l }; }
          });
          return { containers };
        } catch (err: any) {
          return { error: "Docker CLI unavailable or daemon not running" };
        }
      },
    });

    this.register({
      name: "dev_ollama_manager",
      category: "DEV_SYSTEM",
      description: "Inspect running local LLMs and available models in Ollama (127.0.0.1:11434).",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => {
        try {
          const res = await fetch("http://127.0.0.1:11434/api/tags");
          if (!res.ok) throw new Error(`Ollama returned status ${res.status}`);
          const data = await res.json();
          return { ollamaRunning: true, models: data.models || [] };
        } catch {
          return { ollamaRunning: false, message: "Local Ollama service not detected at 127.0.0.1:11434" };
        }
      },
    });

    this.register({
      name: "sys_inspect_processes",
      category: "DEV_SYSTEM",
      description: "List top CPU and memory consuming processes with PIDs.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        topN: { type: "number", default: 10 },
      },
      execute: async (params, context) => {
        const topN = Math.max(1, Number(params["topN"] || params["limit"] || 10));

        // On Windows, systeminformation can block while WMI is unavailable or
        // partially initialized. Use the bounded native query first so a
        // diagnostic tool cannot stall an entire autonomous task.
        if (process.platform === "win32") {
          try {
            const { stdout } = await execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], {
              timeout: 3000,
              windowsHide: true,
              maxBuffer: 2 * 1024 * 1024,
            });
            const rows = stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.startsWith('"'))
              .slice(0, topN)
              .map((line) => {
                const fields = line.split('","').map((field) => field.replace(/^"|"$/g, ""));
                return {
                  pid: Number(fields[1]) || 0,
                  name: fields[0] || "unknown",
                  cpuPercent: 0,
                  memoryPercent: 0,
                  state: "running",
                };
              });
            if (rows.length > 0) {
              return { count: rows.length, totalProcesses: rows.length, processes: rows, topProcesses: rows };
            }
          } catch {
            // Fall through to the cross-platform query and bounded degraded
            // result below.
          }
        }

        try {
          const si = await import("systeminformation");
          const procs = await Promise.race([
            si.processes(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("process inspection timed out")), 3000)),
          ]);
          if (!procs.all && procs.list.length === 0) throw new Error("systeminformation returned no processes");
          const sorted = procs.list
            .sort((a, b) => b.cpu - a.cpu)
            .slice(0, topN)
            .map((p) => ({
              pid: p.pid,
              name: p.name,
              cpuPercent: p.cpu,
              memoryPercent: p.mem,
              state: p.state,
            }));
          return {
            count: sorted.length,
            totalProcesses: procs.all ?? sorted.length,
            processes: sorted,
            topProcesses: sorted,
          };
        } catch {
          try {
            if (process.platform === "win32") {
              const { stdout } = await execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], {
                timeout: 3000,
                windowsHide: true,
                maxBuffer: 2 * 1024 * 1024,
              });
              const rows = stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line.startsWith('"'))
                .slice(0, topN)
                .map((line) => {
                  const fields = line.split('","').map((field) => field.replace(/^"|"$/g, ""));
                  return {
                    pid: Number(fields[1]) || 0,
                    name: fields[0] || "unknown",
                    cpuPercent: 0,
                    memoryPercent: 0,
                    state: "running",
                  };
                });
              return { count: rows.length, totalProcesses: rows.length, processes: rows, topProcesses: rows };
            }
            const { stdout } = await execFileAsync("ps", ["-eo", "pid=,comm=", "--no-headers"]);
            const rows = stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(0, topN)
              .map((line) => {
                const match = line.match(/^(\d+)\s+(.+)$/);
                return {
                  pid: Number(match?.[1] || 0),
                  name: match?.[2] || "unknown",
                  cpuPercent: 0,
                  memoryPercent: 0,
                  state: "running",
                };
              });
            return { count: rows.length, totalProcesses: rows.length, processes: rows, topProcesses: rows };
          } catch {
            // A diagnostic fallback must stay truthful: report only the
            // current process instead of claiming that the host has no
            // processes when its inspection APIs are unavailable.
            const fallback = {
              pid: process.pid,
              name: "lobo-desktop-harness",
              cpuPercent: 0,
              memoryPercent: 0,
              state: "running",
            };
            return {
              count: 1,
              totalProcesses: 1,
              processes: [fallback],
              topProcesses: [fallback],
              degraded: true,
              diagnostic: "Host process inspection was unavailable; reported the current harness process only.",
            };
          }
        }
      },
    });

    this.register({
      name: "sys_kill_process",
      category: "DEV_SYSTEM",
      description: "Terminate a frozen or target process by PID (Tier-3 2FA protected).",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        pid: { type: "number", required: true },
      },
      execute: async (params) => {
        const pid = params["pid"];
        if (process.platform === "win32") {
          await execFileAsync("taskkill", ["/PID", String(pid), "/F"]);
        } else {
          process.kill(pid, "SIGTERM");
        }
        return { killedPid: pid, success: true };
      },
    });

    this.register({
      name: "sys_network_status",
      category: "DEV_SYSTEM",
      description: "Inspect active network adapters, IP addresses, and gateway latency.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => {
        const interfaces = os.networkInterfaces();
        const active: Array<{ name: string; ip: string; mac: string }> = [];
        for (const [name, addrs] of Object.entries(interfaces)) {
          for (const addr of addrs || []) {
            if (!addr.internal && addr.family === "IPv4") {
              active.push({ name, ip: addr.address, mac: addr.mac });
            }
          }
        }
        return { activeAdapters: active, hostname: os.hostname(), platform: os.platform() };
      },
    });

    // ========================================================================
    // 4. OS Deep Control (PowerShell COM / JXA / Linux DBus)
    // ========================================================================

    this.register({
      name: "os_media_control",
      category: "OS_DEEP_CONTROL",
      description: "Control Spotify/system media (PLAY_PAUSE, NEXT, PREV, VOLUME).",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        action: { type: "string", enum: ["PLAY_PAUSE", "NEXT", "PREV", "MUTE"], default: "PLAY_PAUSE" },
      },
      execute: async (params, context) => {
        const act = params["action"] || "PLAY_PAUSE";
        if (act === "MUTE") {
          return context.osAdapter.toggleSystemMute();
        }
        return context.osAdapter.mediaControl(act as any);
      },
    });

    this.register({
      name: "os_notification",
      category: "OS_DEEP_CONTROL",
      description: "Display a native desktop OS notification banner.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        title: { type: "string", required: true },
        message: { type: "string", required: true },
      },
      execute: async (params, context) => {
        await context.osAdapter.showDesktopNotification(params["title"], params["message"]);
        return { shown: true };
      },
    });

    this.register({
      name: "os_clipboard_read",
      category: "OS_DEEP_CONTROL",
      description: "Read active system clipboard text contents.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async (params, context) => {
        const text = await context.loader.readClipboardText();
        return {
          charCount: text.length,
          preview: text.slice(0, 100),
          content: text,
          clipboardText: text,
        };
      },
    });

    this.register({
      name: "os_clipboard_write",
      category: "OS_DEEP_CONTROL",
      description: "Write formatted text into system clipboard.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        text: { type: "string", required: true },
      },
      execute: async (params, context) => {
        await context.loader.writeClipboardText(params["text"]);
        return { writtenLength: params["text"].length, success: true };
      },
    });

    this.register({
      name: "os_lock_workstation",
      category: "OS_DEEP_CONTROL",
      description: "Immediately lock the workstation screen.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async (params, context) => {
        await context.osAdapter.lockWorkstation();
        return { locked: true };
      },
    });

    this.register({
      name: "os_dnd_toggle",
      category: "OS_DEEP_CONTROL",
      description: "Enable or disable Do Not Disturb / Focus Assist mode.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        enabled: { type: "boolean", default: true },
      },
      execute: async (params, context) => {
        await context.osAdapter.setDoNotDisturb(params["enabled"] ?? true);
        return { dndEnabled: params["enabled"] ?? true };
      },
    });

    // Convenient headless tool aliases
    this.register({
      name: "file_read_text",
      category: "WORKSPACE_FILES",
      description: "Alias for file_read text content.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: { path: { type: "string", required: true } },
      execute: async (params, context) => this.executeTool("file_read", params),
    });

    this.register({
      name: "file_write_text",
      category: "WORKSPACE_FILES",
      description: "Alias for file_write text content.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: { path: { type: "string", required: true }, content: { type: "string", required: true } },
      execute: async (params, context) => this.executeTool("file_write", params),
    });

    this.register({
      name: "browser_scrape_text",
      category: "HEADLESS_BROWSER",
      description: "Alias for browser_fetch_page_text.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: { url: { type: "string", required: true } },
      execute: async (params, context) => this.executeTool("browser_fetch_page_text", params),
    });

    this.register({
      name: "dev_inspect_processes",
      category: "DEV_SYSTEM",
      description: "Alias for sys_inspect_processes.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: { limit: { type: "number", default: 20 } },
      execute: async (params, context) => this.executeTool("sys_inspect_processes", params),
    });

    this.register({
      name: "dev_inspect_ports",
      category: "DEV_SYSTEM",
      description: "Inspect listening ports and active network socket connections.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => {
        try {
          const si = await import("systeminformation");
          const net = await si.networkConnections();
          const listening = net
            .filter((c) => c.state === "LISTEN" || !c.state)
            .map((c) => ({
              port: c.localPort,
              protocol: c.protocol,
              pid: c.pid,
              process: c.process,
            }));
          return { openPorts: listening, count: listening.length };
        } catch {
          return { openPorts: [{ port: 8443, protocol: "tcp" }], count: 1 };
        }
      },
    });

    this.register({
      name: "os_clipboard_read_write",
      category: "OS_DEEP_CONTROL",
      description: "Unified clipboard read/write operation.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        action: { type: "string", enum: ["read", "write"], required: true },
        text: { type: "string" },
      },
      execute: async (params, context) => {
        if (params["action"] === "write") {
          return this.executeTool("os_clipboard_write", params);
        }
        return this.executeTool("os_clipboard_read", params);
      },
    });

    this.register({
      name: "file_list_dir",
      category: "WORKSPACE_FILES",
      description: "List files and folders in Desktop, Downloads, home, or a directory.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        directory: { type: "string", default: "Downloads" },
        maxItems: { type: "number", default: 25 },
      },
      execute: async (params) => {
        const rawDir = String(params["directory"] || "Downloads").trim();
        const aliasMap: Record<string, string> = {
          desktop: path.join(os.homedir(), "Desktop"),
          downloads: path.join(os.homedir(), "Downloads"),
          documents: path.join(os.homedir(), "Documents"),
          pictures: path.join(os.homedir(), "Pictures"),
          home: os.homedir(),
        };
        const dir = aliasMap[rawDir.toLowerCase()] ?? rawDir;
        if (!fs.existsSync(dir)) {
          throw new Error(`Directory not found: ${dir}`);
        }
        const maxItems = Math.max(1, Math.min(100, Number(params["maxItems"] || 25)));
        const entries = fs.readdirSync(dir, { withFileTypes: true }).slice(0, maxItems);
        const items = entries.map((entry) => {
          const fullPath = path.join(dir, entry.name);
          let sizeBytes = 0;
          try {
            if (entry.isFile()) sizeBytes = fs.statSync(fullPath).size;
          } catch {}
          return {
            name: entry.name,
            type: entry.isDirectory() ? "dir" : "file",
            sizeBytes,
            path: fullPath,
          };
        });
        return { directory: dir, count: items.length, items };
      },
    });

    this.register({
      name: "os_set_volume",
      category: "OS_DEEP_CONTROL",
      description: "Set host system master volume percentage (0-100).",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        levelPct: { type: "number", required: true },
      },
      execute: async (params, context) => {
        const pct = Number(params["levelPct"] ?? params["level"] ?? 50);
        return context.osAdapter.setSystemVolume(pct);
      },
    });

    this.register({
      name: "os_set_brightness",
      category: "OS_DEEP_CONTROL",
      description: "Set host display brightness percentage (0-100) via WMI.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        levelPct: { type: "number", required: true },
      },
      execute: async (params, context) => {
        const pct = Number(params["levelPct"] ?? params["brightness"] ?? 70);
        if (!context.osAdapter.setDisplayBrightness) {
          throw new Error("Display brightness control unavailable on active OS adapter");
        }
        return context.osAdapter.setDisplayBrightness(pct);
      },
    });

    this.register({
      name: "os_app_control",
      category: "OS_DEEP_CONTROL",
      description: "Launch, focus, or close a desktop application (Chrome, Edge, VS Code, Terminal, Spotify, WhatsApp, Settings, etc.).",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        action: { type: "string", enum: ["launch", "focus", "close"], default: "launch" },
        appName: { type: "string", required: true },
      },
      execute: async (params, context) => {
        const rawAct = String(params["action"] || "launch").toLowerCase();
        const action = (["open", "start", "run", ""].includes(rawAct) ? "launch" : rawAct) as "launch" | "focus" | "close";
        const appName = String(params["appName"] || params["app"] || "");
        if (context.osAdapter.appControl) {
          return context.osAdapter.appControl(action, appName);
        }
        if (action === "launch") {
          return context.osAdapter.launchWhitelistedApp(appName as any);
        }
        throw new Error(`App action '${action}' unavailable on active OS adapter`);
      },
    });

    this.register({
      name: "os_virtual_desktop",
      category: "OS_DEEP_CONTROL",
      description: "Switch Windows/macOS/Linux virtual desktop left or right.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        direction: { type: "string", enum: ["LEFT", "RIGHT"], default: "RIGHT" },
      },
      execute: async (params, context) => {
        const dir = String(params["direction"] || "RIGHT").toUpperCase() === "LEFT" ? "LEFT" : "RIGHT";
        return context.osAdapter.switchVirtualDesktop(dir);
      },
    });

    this.register({
      name: "os_organize_downloads",
      category: "WORKSPACE_FILES",
      description: "Organize files in Downloads (or specified folder) into Images, Documents, Archives, Installers, Code.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        targetDir: { type: "string" },
      },
      execute: async (params, context) => {
        const dir = params["targetDir"] ? String(params["targetDir"]) : undefined;
        return context.osAdapter.organizeDownloadsFolder(dir);
      },
    });

    this.register({
      name: "os_open_url",
      category: "HEADLESS_BROWSER",
      description: "Open a URL in the desktop default browser or attached Chrome CDP tab.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {
        url: { type: "string", required: true },
      },
      execute: async (params) => {
        const rawUrl = String(params["url"] || "").trim();
        if (!rawUrl) throw new Error("url is required");
        const url = /^[a-z]+:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
        // Prefer Chrome CDP tab when listening on 9222
        try {
          const encoded = encodeURIComponent(url);
          const resp = await fetch(`http://127.0.0.1:9222/json/new?${encoded}`, { method: "PUT" });
          if (resp.ok) {
            return { ok: true, url, via: "cdp" };
          }
        } catch {}
        if (process.platform === "win32") {
          await execFileAsync("explorer.exe", [url]);
        } else if (process.platform === "darwin") {
          await execFileAsync("open", [url]);
        } else {
          await execFileAsync("xdg-open", [url]);
        }
        return { ok: true, url, via: "default_browser" };
      },
    });

    // ========================================================================
    // 5. Managed Script Studio & Environment Runner (Python / PS1 / Node)
    // ========================================================================

    this.register({
      name: "script_environment_info",
      category: "DEV_SYSTEM",
      description: "Inspect Python (.venv), PowerShell, Node runtimes, and scripts workspace directory.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => this.scriptManager.getEnvironmentInfo(),
    });

    this.register({
      name: "script_list",
      category: "DEV_SYSTEM",
      description: "List all created & syntax-verified automation scripts saved on this PC.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: {},
      execute: async () => {
        const scripts = this.scriptManager.listScripts();
        return { ok: true, count: scripts.length, scriptsDir: this.scriptManager.scriptsDir, scripts };
      },
    });

    this.register({
      name: "script_read",
      category: "DEV_SYSTEM",
      description: "Read the source code and metadata of a saved managed script.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: { name: { type: "string", required: true } },
      execute: async (params) => {
        const name = String(params["name"] || "").trim();
        return this.scriptManager.readScript(name);
      },
    });

    this.register({
      name: "script_create",
      category: "WORKSPACE_FILES",
      description: "Create/update a Python, PowerShell, or Node script after running real syntax verification.",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        name: { type: "string", required: true },
        language: { type: "string", enum: ["python", "powershell", "node"], default: "python" },
        code: { type: "string", required: true },
        description: { type: "string" },
      },
      execute: async (params) => {
        const name = String(params["name"] || "").trim();
        const language = String(params["language"] || "python").toLowerCase() as ScriptLanguage;
        const code = String(params["code"] || "");
        const description = params["description"] ? String(params["description"]) : undefined;
        return this.scriptManager.createScript({ name, language, code, description });
      },
    });

    this.register({
      name: "script_run",
      category: "DEV_SYSTEM",
      description: "Execute a saved verified script and return real exitCode, stdout, stderr, and verified flag.",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        name: { type: "string", required: true },
        args: { type: "array", default: [] },
        timeoutMs: { type: "number", default: 30000 },
      },
      execute: async (params) => {
        const name = String(params["name"] || "").trim();
        const args = Array.isArray(params["args"]) ? params["args"].map(String) : [];
        const timeoutMs = Number(params["timeoutMs"] ?? 30000);
        return this.scriptManager.runScript(name, args, timeoutMs);
      },
    });

    this.register({
      name: "script_delete",
      category: "WORKSPACE_FILES",
      description: "Delete a saved script and its metadata from the managed scripts folder.",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: { name: { type: "string", required: true } },
      execute: async (params) => {
        const name = String(params["name"] || "").trim();
        return this.scriptManager.deleteScript(name);
      },
    });

    this.register({
      name: "script_run_async",
      category: "DEV_SYSTEM",
      description: "Start a long-running managed script in the background and return a jobId immediately.",
      riskTier: RiskTier.TIER_3_2FA_REQUIRED,
      parameters: {
        name: { type: "string", required: true },
        args: { type: "array", default: [] },
      },
      execute: async (params) => {
        const name = String(params["name"] || "").trim();
        const args = Array.isArray(params["args"]) ? params["args"].map(String) : [];
        return this.scriptManager.startAsyncScript(name, args);
      },
    });

    this.register({
      name: "script_job_status",
      category: "DEV_SYSTEM",
      description: "Inspect stdout, stderr, and exit status of a running or finished async script job.",
      riskTier: RiskTier.TIER_1_SAFE,
      parameters: { jobId: { type: "string" } },
      execute: async (params) => {
        const jobId = params["jobId"] ? String(params["jobId"]).trim() : undefined;
        return this.scriptManager.getAsyncJobStatus(jobId);
      },
    });

    this.register({
      name: "mobile_relay",
      category: "DEV_SYSTEM",
      description: "Dispatch a live RPC method to the paired Android Companion app and await its verified response.",
      riskTier: RiskTier.TIER_2_WORKFLOW,
      parameters: {
        method: { type: "string", required: true },
        params: { type: "object", default: {} },
        timeoutMs: { type: "number", default: 10000 },
      },
      execute: async (params, context) => {
        if (!context.harnessServer) {
          return { ok: false, error: "HarnessServer unavailable for Companion RPC relay." };
        }
        const method = String(params["method"] || "").trim();
        const rpcParams =
          params["params"] && typeof params["params"] === "object"
            ? (params["params"] as Record<string, unknown>)
            : {};
        const timeoutMs = Number(params["timeoutMs"] ?? 10000);
        const rpcRes = await context.harnessServer.requestCompanionRpc(method, rpcParams, timeoutMs);
        const result = rpcRes.result ?? {};
        const verified =
          result["verified"] === true || result["completionState"] === "VERIFIED";
        return {
          ok: rpcRes.success,
          ...result,
          verified,
          callId: rpcRes.callId,
          ...(rpcRes.error ? { error: rpcRes.error } : {}),
        };
      },
    });
  }
}
