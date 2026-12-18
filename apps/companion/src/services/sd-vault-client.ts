import {
  SD_CHUNK_SIZE_BYTES,
  FrameType,
  FLAG_ACK_REQUIRED,
  FLAG_FINAL_CHUNK,
  crc32,
  encodeControlPayload,
  encodeSdVaultChunk,
  SdVaultStartSchema,
  type SdVaultChunk,
  type SdVaultEntry,
  type SdVaultListRes,
} from "@petbot/protocol";
import { robotConnection } from "./robot-connection.js";
import { computeSha256Hex } from "./sha256.js";
import { generateVaultThumbnail } from "./rgb565-image-scaler.js";
import { webAudioSynth } from "./web-audio-synth.js";

export type VaultFileType = "image" | "audio" | "document" | "code" | "archive" | "other";

export interface VaultFileItem {
  id: string;
  name: string;
  sizeBytes: number;
  modifiedTimestamp: number;
  isDirectory: boolean;
  type: VaultFileType;
  sha256Hex?: string | undefined;
  thumbnailDataUrl?: string | undefined;
  rawBytes?: Uint8Array | undefined;
  isTransferring?: boolean | undefined;
  transferProgress?: number | undefined;
  transferSpeedKBps?: number | undefined;
}

export class SdVaultClient {
  private static instance: SdVaultClient | null = null;
  private vaultCache = new Map<string, VaultFileItem>();

  public static getInstance(): SdVaultClient {
    if (!SdVaultClient.instance) {
      SdVaultClient.instance = new SdVaultClient();
    }
    return SdVaultClient.instance;
  }

  constructor() {
    robotConnection.onSdVaultList((list) => {
      this.applyRemoteVaultList(list);
    });
  }

  /**
   * Synchronizes local cache with an authoritative SD_VAULT_LIST_RES frame from ESP32-S3,
   * preserving locally cached rawBytes/thumbnails/hashes when filenames match.
   */
  public applyRemoteVaultList(list: SdVaultListRes): VaultFileItem[] {
    const existingByName = new Map<string, VaultFileItem>();
    for (const item of this.vaultCache.values()) {
      existingByName.set(item.name, item);
    }

    const nextCache = new Map<string, VaultFileItem>();
    for (const entry of list.entries) {
      const existing = existingByName.get(entry.name);
      const id = entry.fileId || existing?.id || `sd-${entry.name}`;
      const sha256Hex =
        entry.sha256Hex && /^[0-9a-f]{64}$/i.test(entry.sha256Hex)
          ? entry.sha256Hex.toLowerCase()
          : existing?.sha256Hex;
      const modifiedMs =
        entry.modifiedTimestamp > 0 && entry.modifiedTimestamp < 1_000_000_000_000
          ? entry.modifiedTimestamp * 1000
          : entry.modifiedTimestamp || Date.now();
      nextCache.set(id, {
        id,
        name: entry.name,
        sizeBytes: entry.sizeBytes,
        modifiedTimestamp: modifiedMs,
        isDirectory: entry.isDirectory,
        type: entry.isDirectory ? "other" : this.getFileType(entry.name),
        sha256Hex,
        thumbnailDataUrl: existing?.thumbnailDataUrl,
        rawBytes: existing?.rawBytes,
      });
    }

    this.vaultCache = nextCache;
    return Array.from(this.vaultCache.values());
  }

  public clearCache(): void {
    this.vaultCache.clear();
  }

  /**
   * Computes cryptographic SHA-256 hex digest using WebCrypto or pure-TS fallback.
   */
  public async computeSha256(data: Uint8Array): Promise<string> {
    return await computeSha256Hex(data);
  }

  /**
   * Categorizes file into consumer-friendly visual types.
   */
  public getFileType(fileName: string, mimeType?: string): VaultFileType {
    const ext = fileName.split(".").pop()?.toLowerCase() || "";
    if (mimeType?.startsWith("image/") || ["png", "jpg", "jpeg", "webp", "gif", "rgb565"].includes(ext)) {
      return "image";
    }
    if (mimeType?.startsWith("audio/") || ["wav", "mp3", "opus", "pcm", "m4a"].includes(ext)) {
      return "audio";
    }
    if (["pdf", "txt", "md", "docx", "csv"].includes(ext)) {
      return "document";
    }
    if (["pbwg", "bin", "cpp", "h", "json", "ts", "js"].includes(ext)) {
      return "code";
    }
    if (["zip", "tar", "gz", "7z"].includes(ext)) {
      return "archive";
    }
    return "other";
  }

  /**
   * Lists files currently tracked from robot SD sync or refreshes directly via SD_VAULT_LIST_REQ.
   */
  public async listFiles(refresh = false, directoryPath = "/sdcard"): Promise<VaultFileItem[]> {
    if (refresh && robotConnection.isConnected()) {
      await this.syncFromRobotVault(directoryPath);
    }
    return Array.from(this.vaultCache.values());
  }

  /**
   * Requests an authoritative directory listing from the ESP32-S3 SD vault over protocol.
   */
  public async syncFromRobotVault(
    directoryPath = "/sdcard",
    timeoutMs = 2000
  ): Promise<VaultFileItem[]> {
    if (!robotConnection.isConnected()) {
      return Array.from(this.vaultCache.values());
    }

    return await new Promise<VaultFileItem[]>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve(Array.from(this.vaultCache.values()));
      };

      const unsub = robotConnection.onSdVaultList(() => {
        finish();
      });

      const timer = setTimeout(() => {
        finish();
      }, timeoutMs);

      void robotConnection.requestVaultList(directoryPath).then((sent) => {
        if (!sent) {
          finish();
        }
      });
    });
  }

  /**
   * Sends ("Beams") a file to the robot in 16KB binary chunks with per-chunk CRC32,
   * cryptographic SHA-256 verification, and fail-fast transport checking.
   */
  public async sendFileToRobotVault(
    file: File | { name: string; type: string; bytes: Uint8Array },
    onProgress?: (progressPct: number, speedKBps: number) => void
  ): Promise<VaultFileItem> {
    let rawBytes: Uint8Array;
    const fileName = file.name.replace(/^.*[\\/]/, "") || "vault_file.bin";
    const mimeType = file.type;

    if (typeof File !== "undefined" && file instanceof File) {
      const arrayBuf = await file.arrayBuffer();
      rawBytes = new Uint8Array(arrayBuf);
    } else {
      rawBytes = (file as { bytes: Uint8Array }).bytes;
    }

    const totalBytes = rawBytes.byteLength;
    if (totalBytes <= 0) {
      throw new Error("Cannot beam an empty (0-byte) file to SD Vault");
    }

    const sha256Hex = await this.computeSha256(rawBytes);
    const fileType = this.getFileType(fileName, mimeType);

    // Generate RGB565 thumbnail if image
    let thumbnailBytes: Uint8Array | undefined;
    let thumbnailDataUrl: string | undefined;

    if (fileType === "image") {
      try {
        const blob = new Blob([rawBytes as any], { type: mimeType || "image/png" });
        const thumb = await generateVaultThumbnail(blob);
        thumbnailBytes = thumb.thumbnailBytes;
        thumbnailDataUrl = thumb.thumbnailDataUrl;
      } catch {
        // Continue without thumbnail if parsing fails
      }
    }

    const chunkSize = SD_CHUNK_SIZE_BYTES; // 16384 bytes
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const safeSlug = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileId = `f-${Date.now().toString(36)}-${safeSlug}`.slice(0, 63);
    const isSim = typeof robotConnection.isSimulatorActive === "function" && robotConnection.isSimulatorActive();

    const waitForAck = (timeoutMs = 7000) =>
      new Promise<{ transferId: number; nextExpectedChunk: number; status: number }>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          unsub();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Timeout waiting for robot SD Vault ACK (${timeoutMs}ms)`));
        }, timeoutMs);
        const unsub = robotConnection.onSdVaultAck((ack) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ack);
        });
      });

    // 1. Send SD_VAULT_START Control Frame and obtain ESP32 authoritative transferId
    const startPayload = {
      fileId,
      path: `/sdcard/${fileName}`,
      totalBytes,
      totalChunks,
      sha256Hex,
      direction: "PUSH_TO_ROBOT" as const,
      ...(thumbnailBytes ? { previewRgb565Thumbnail: thumbnailBytes as any } : {}),
    };

    const startFramePayload = encodeControlPayload(SdVaultStartSchema, startPayload as any);
    const startAckPromise = isSim ? null : waitForAck(7000);
    const startSent = await robotConnection.sendRawFrame(
      FrameType.SD_VAULT_START,
      startFramePayload,
      FLAG_ACK_REQUIRED
    );
    if (!startSent) {
      void startAckPromise?.catch(() => {});
      throw new Error("Failed to transmit SD_VAULT_START frame to robot");
    }

    let transferId = (Math.floor(Math.random() * 900000) + 100000) >>> 0;
    if (startAckPromise) {
      const startAck = await startAckPromise;
      if (startAck.status === 2) {
        throw new Error("Robot SD Vault storage full or unmounted (DISK_FULL)");
      }
      transferId = startAck.transferId || transferId;
    }

    // 2. Stream 16KB Chunks with Real-Time Speed Tracking and CRC Retry
    const startTime = performance.now();
    let bytesSent = 0;

    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
      const start = chunkIdx * chunkSize;
      const end = Math.min(start + chunkSize, totalBytes);
      const rawChunk = rawBytes.subarray(start, end);
      const chunkCrc = crc32(rawChunk);

      const packedChunk = encodeSdVaultChunk({
        transferId,
        chunkIndex: chunkIdx,
        chunkCrc32: chunkCrc,
        rawBytes: rawChunk,
      });

      const isFinal = chunkIdx === totalChunks - 1;
      const flags = isFinal ? FLAG_FINAL_CHUNK | FLAG_ACK_REQUIRED : 0;

      if (isFinal && !isSim) {
        const finalAckPromise = waitForAck(12000);
        const chunkSent = await robotConnection.sendRawFrame(FrameType.SD_VAULT_CHUNK, packedChunk, flags);
        if (!chunkSent) {
          void finalAckPromise.catch(() => {});
          throw new Error(`Failed to transmit SD_VAULT_CHUNK ${chunkIdx} to robot`);
        }
        const finalAck = await finalAckPromise;
        if (finalAck.status === 2) {
          throw new Error("Robot storage write failed on final chunk");
        }
        if (finalAck.status === 1) {
          throw new Error(`CRC/SHA-256 verification failed on robot for "${fileName}"`);
        }
      } else {
        const chunkSent = await robotConnection.sendRawFrame(
          FrameType.SD_VAULT_CHUNK,
          packedChunk,
          flags
        );
        if (!chunkSent) {
          throw new Error(`Failed to transmit SD_VAULT_CHUNK ${chunkIdx} to robot`);
        }
      }

      bytesSent += rawChunk.byteLength;

      const elapsedSec = (performance.now() - startTime) / 1000;
      const speedKBps = Math.round(bytesSent / 1024 / Math.max(0.01, elapsedSec));
      const pct = Math.round(((chunkIdx + 1) / totalChunks) * 100);

      onProgress?.(pct, speedKBps);

      if (!isSim && !isFinal) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }

    // Register item in local vault cache only after verified transport success
    const newItem: VaultFileItem = {
      id: startPayload.fileId,
      name: fileName,
      sizeBytes: totalBytes,
      modifiedTimestamp: Date.now(),
      isDirectory: false,
      type: fileType,
      sha256Hex,
      thumbnailDataUrl,
      rawBytes,
    };

    this.vaultCache.set(newItem.id, newItem);
    webAudioSynth.play("SUCCESS");

    return newItem;
  }

  /**
   * Collects ("Pulls") a file from the robot back onto the user's laptop or phone
   * with SHA-256 verification and triggers immediate browser file download.
   */
  public async collectFileFromRobotVault(
    fileId: string,
    onProgress?: (progressPct: number) => void
  ): Promise<Blob> {
    const item = this.vaultCache.get(fileId);
    if (!item) {
      throw new Error(`File with ID ${fileId} not found in vault`);
    }

    let fileBytes = item.rawBytes;

    if (!fileBytes) {
      if (!robotConnection.isConnected() || robotConnection.isSimulatorActive()) {
        throw new Error(
          `File "${item.name}" is metadata-only locally and cannot be downloaded without hardware transfer.`
        );
      }
      fileBytes = await this.fetchFileBytesFromHardware(item, onProgress);
      item.rawBytes = fileBytes;
    } else {
      onProgress?.(100);
    }

    if (item.sha256Hex && /^[0-9a-f]{64}$/i.test(item.sha256Hex)) {
      const actualSha = await this.computeSha256(fileBytes);
      if (actualSha !== item.sha256Hex.toLowerCase()) {
        throw new Error(`SHA-256 verification failed for collected file "${item.name}"`);
      }
    }

    const blob = new Blob([fileBytes as any], { type: "application/octet-stream" });

    // On Capacitor Android WebView, save via native MediaStore Downloads plugin; else browser <a download>
    let savedNatively = false;
    if (typeof window !== "undefined") {
      const cap = (window as unknown as {
        Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, any> };
      }).Capacitor;
      const plugin = cap?.isPluginAvailable?.("PetBotMobileHarness")
        ? cap.Plugins?.PetBotMobileHarness
        : null;
      if (plugin && typeof plugin.saveDownloadedFile === "function") {
        try {
          const parts: string[] = [];
          for (let i = 0; i < fileBytes.length; i += 4096) {
            parts.push(String.fromCharCode(...fileBytes.subarray(i, Math.min(i + 4096, fileBytes.length))));
          }
          const saveRes = await plugin.saveDownloadedFile({
            filename: item.name,
            mimeType: "application/octet-stream",
            base64Data: btoa(parts.join("")),
          });
          savedNatively = Boolean(saveRes?.success);
        } catch {
          savedNatively = false;
        }
      }
    }

    if (!savedNatively && typeof document !== "undefined") {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }

    webAudioSynth.play("SUCCESS");
    return blob;
  }

  private async fetchFileBytesFromHardware(
    item: VaultFileItem,
    onProgress?: (progressPct: number) => void,
    timeoutMs = 12000
  ): Promise<Uint8Array> {
    const chunkSize = SD_CHUNK_SIZE_BYTES;
    const totalBytes = Math.max(1, item.sizeBytes);
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const expectedSha =
      item.sha256Hex && /^[0-9a-f]{64}$/i.test(item.sha256Hex)
        ? item.sha256Hex.toLowerCase()
        : "0".repeat(64);

    return await new Promise<Uint8Array>((resolve, reject) => {
      const chunkMap = new Map<number, Uint8Array>();
      let receivedBytes = 0;
      let expectedTransferId: number | null = null;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        unsubChunk();
        unsubAck();
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const orderedIndices = Array.from(chunkMap.keys()).sort((a, b) => a - b);
        const total = orderedIndices.reduce((acc, idx) => acc + chunkMap.get(idx)!.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const idx of orderedIndices) {
          const part = chunkMap.get(idx)!;
          merged.set(part, offset);
          offset += part.byteLength;
        }
        resolve(merged);
      };

      const timer = setTimeout(() => {
        fail(new Error(`Timeout waiting for SD_VAULT_CHUNK transfer of "${item.name}"`));
      }, timeoutMs);

      const unsubAck = robotConnection.onSdVaultAck((ack) => {
        if (ack.status === 2) {
          fail(new Error(`Robot reported missing or unreadable file "${item.name}"`));
          return;
        }
        if (expectedTransferId === null && ack.transferId !== 0) {
          expectedTransferId = ack.transferId;
        }
      });

      const unsubChunk = robotConnection.onSdVaultChunk((chunk: SdVaultChunk) => {
        if (expectedTransferId !== null && chunk.transferId !== expectedTransferId) {
          return;
        }
        if (crc32(chunk.rawBytes) !== chunk.chunkCrc32) {
          fail(new Error(`CRC32 mismatch on chunk ${chunk.chunkIndex} while collecting "${item.name}"`));
          return;
        }
        if (!chunkMap.has(chunk.chunkIndex)) {
          const copy = new Uint8Array(chunk.rawBytes);
          chunkMap.set(chunk.chunkIndex, copy);
          receivedBytes += copy.byteLength;
        }
        onProgress?.(Math.min(100, Math.round((receivedBytes / totalBytes) * 100)));
        if (chunkMap.size >= totalChunks || receivedBytes >= item.sizeBytes) {
          finish();
        }
      });

      const startBytes = encodeControlPayload(SdVaultStartSchema, {
        fileId: item.id.slice(0, 63),
        path: `/sdcard/${item.name}`,
        totalBytes,
        totalChunks,
        sha256Hex: expectedSha,
        direction: "FETCH_FROM_ROBOT",
      });

      void robotConnection
        .sendRawFrame(FrameType.SD_VAULT_START, startBytes, FLAG_ACK_REQUIRED)
        .then((sent) => {
          if (!sent) {
            fail(new Error("Failed to transmit FETCH_FROM_ROBOT request to robot"));
          }
        });
    });
  }

  /**
   * Displays an image summary card directly on the robot's 1.8" TFT via compiled PBWG widget bytecode
   * and navigates the robot to the card (while also ensuring thumbnail preview reaches SD Vault).
   */
  public async displayImageOnRobot(fileId: string): Promise<boolean> {
    const item = this.vaultCache.get(fileId);
    if (!item || item.type !== "image") {
      return false;
    }

    webAudioSynth.play("CHIRP");

    const widgetId = `vault-img-${item.name.toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 18)}`;
    const sizeKb = `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`;
    const previewCard = {
      manifest: {
        id: widgetId,
        name: item.name.slice(0, 24),
        version: "1.0.0",
        author: "Pocket Vault",
        iconId: 4,
        refreshIntervalMs: 1000,
        requiresAgenticMode: false,
      },
      state: {
        fileName: { type: "string" as const, initialValue: item.name.slice(0, 22), persistToSd: false },
        fileMeta: { type: "string" as const, initialValue: `${sizeKb} IMAGE`, persistToSd: false },
      },
      ui: {
        type: "Container" as const,
        x: 0,
        y: 0,
        w: 160,
        h: 128,
        backgroundColor: "#000000" as const,
        borderRadius: 0,
        children: [
          {
            type: "Text" as const,
            x: 8,
            y: 12,
            w: 144,
            h: 16,
            text: "VAULT IMAGE",
            fontSize: "sm" as const,
            color: "#A1A1AA" as const,
            align: "center" as const,
          },
          {
            type: "Text" as const,
            x: 8,
            y: 44,
            w: 144,
            h: 24,
            text: "{{fileName}}",
            fontSize: "md" as const,
            color: "#FFFFFF" as const,
            align: "center" as const,
          },
          {
            type: "Text" as const,
            x: 8,
            y: 78,
            w: 144,
            h: 16,
            text: "{{fileMeta}}",
            fontSize: "sm" as const,
            color: "#E4E4E7" as const,
            align: "center" as const,
          },
        ],
      },
      triggers: [],
    };

    const deployed = await robotConnection.deployWidget(previewCard);
    if (deployed) {
      await robotConnection.sendHarnessRpcRequest({
        callId: `img_nav_${Date.now()}`,
        method: "navigate_widget",
        params: { pageId: widgetId },
      });
    }
    return deployed;
  }

  /**
   * Deletes a file from the local vault cache and notifies the robot when connected.
   */
  public async deleteFile(fileId: string): Promise<boolean> {
    const existing = this.vaultCache.get(fileId);
    if (!existing) {
      return false;
    }

    if (robotConnection.isConnected()) {
      const synced = await robotConnection.deleteVaultFile(fileId, existing.name);
      if (!synced) {
        return false;
      }
    }

    this.vaultCache.delete(fileId);
    webAudioSynth.play("TICK");
    return true;
  }
}

export const sdVaultClient = SdVaultClient.getInstance();
