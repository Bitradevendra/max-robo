import React, { useState, useEffect, useRef } from "react";
import {
  Cpu,
  Download,
  AlertCircle,
  X,
  ShieldCheck,
  RefreshCw,
  FileUp,
  Check,
  KeyRound,
} from "lucide-react";
import {
  otaUpdateClient,
  computeSha256Hex,
  parsePbotaFile,
  PBOTA_MAGIC,
  type OtaUpdateClient,
  type OtaUpdateProgress,
  type ParsedOtaBundle,
} from "../../services/ota-update-client.js";
import { webAudioSynth } from "../../services/web-audio-synth.js";

const ED25519_SIG_HEX_REGEX = /^[0-9a-f]{128}$/i;
const ALL_ZERO_SIG_REGEX = /^0{128}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

export function isValidEd25519SignatureHex(signatureHex: string): boolean {
  const trimmed = signatureHex.trim();
  return ED25519_SIG_HEX_REGEX.test(trimmed) && !ALL_ZERO_SIG_REGEX.test(trimmed);
}

export type FirmwareInputValidation =
  | {
      ok: true;
      kind: "pbota";
      parsed: ParsedOtaBundle;
      version: string;
      totalBytes: number;
      sha256Hex: string;
      signatureHex: string;
    }
  | {
      ok: true;
      kind: "bin";
      bytes: Uint8Array;
      version: string;
      totalBytes: number;
      sha256Hex: string;
      signatureHex: string;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Strictly validates a firmware file before OTA flashing.
 * Refuses dummy/empty payloads and requires either a verified signed .pbota
 * bundle or a raw .bin paired with a non-zero 128-hex Ed25519 signature.
 */
export async function validateAndPrepareFirmwareBytes(params: {
  fileName: string;
  bytes: Uint8Array;
  rawVersion?: string;
  rawSignatureHex?: string;
}): Promise<FirmwareInputValidation> {
  const { fileName, bytes, rawVersion, rawSignatureHex } = params;
  const trimmedName = fileName.trim();
  if (!trimmedName) {
    return { ok: false, error: "Select a signed .pbota bundle or .bin firmware image first." };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, error: "Firmware file cannot be empty (0 bytes)." };
  }

  const hasPbotaMagic =
    bytes.byteLength >= 12 &&
    new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false) === PBOTA_MAGIC;
  const lowerName = trimmedName.toLowerCase();

  if (hasPbotaMagic || lowerName.endsWith(".pbota")) {
    let parsed: ParsedOtaBundle;
    try {
      parsed = parsePbotaFile(bytes);
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Invalid .pbota firmware bundle.",
      };
    }

    if (parsed.firmwareBin.byteLength === 0) {
      return { ok: false, error: "The .pbota bundle contains an empty firmware binary." };
    }
    if (parsed.firmwareBin.byteLength !== parsed.manifest.totalBytes) {
      return {
        ok: false,
        error: `Corrupted .pbota bundle: expected ${parsed.manifest.totalBytes} bytes, found ${parsed.firmwareBin.byteLength}.`,
      };
    }
    const version = (parsed.manifest.version ?? "").trim();
    if (!version) {
      return { ok: false, error: "The .pbota manifest is missing a firmware version string." };
    }
    const manifestSha = (parsed.manifest.sha256Hex ?? "").trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(manifestSha)) {
      return { ok: false, error: "The .pbota manifest is missing a valid 64-hex SHA-256 digest." };
    }
    const computedSha = await computeSha256Hex(parsed.firmwareBin);
    if (computedSha !== manifestSha) {
      return {
        ok: false,
        error: "Firmware SHA-256 mismatch inside .pbota bundle; file may be corrupted.",
      };
    }
    const signatureHex = (parsed.manifest.ed25519SignatureHex ?? "").trim().toLowerCase();
    if (!isValidEd25519SignatureHex(signatureHex)) {
      return {
        ok: false,
        error: "The .pbota bundle is missing a valid 128-hex non-zero Ed25519 signature.",
      };
    }

    return {
      ok: true,
      kind: "pbota",
      parsed,
      version,
      totalBytes: parsed.firmwareBin.byteLength,
      sha256Hex: manifestSha,
      signatureHex,
    };
  }

  if (!lowerName.endsWith(".bin")) {
    return { ok: false, error: "Unsupported file extension. Choose a signed .pbota or .bin file." };
  }

  const fallbackNameVersion = trimmedName.replace(/\.bin$/i, "").trim();
  const version = (rawVersion?.trim() || fallbackNameVersion).trim();
  if (!version) {
    return { ok: false, error: "Enter a firmware version string for the raw .bin image." };
  }

  const sig = (rawSignatureHex ?? "").trim().toLowerCase();
  if (!isValidEd25519SignatureHex(sig)) {
    return {
      ok: false,
      error:
        "Raw .bin firmware requires a 128-hex-character (64-byte, non-zero) Ed25519 signature of `${version}:${totalBytes}:${sha256Hex}`.",
    };
  }

  const sha256Hex = await computeSha256Hex(bytes);
  return {
    ok: true,
    kind: "bin",
    bytes,
    version,
    totalBytes: bytes.byteLength,
    sha256Hex,
    signatureHex: sig,
  };
}

/**
 * Validates and flashes a user-provided firmware image without falling back
 * to synthetic dummy binaries.
 */
export async function flashValidatedFirmware(
  client: OtaUpdateClient,
  params: {
    fileName: string;
    bytes: Uint8Array;
    rawVersion?: string;
    rawSignatureHex?: string;
  }
): Promise<FirmwareInputValidation> {
  const result = await validateAndPrepareFirmwareBytes(params);
  if (!result.ok) {
    throw new Error(result.error);
  }
  if (result.kind === "pbota") {
    await client.flashFirmware(result.parsed);
  } else {
    await client.flashFirmware(result.bytes, result.version, result.signatureHex);
  }
  return result;
}

interface FirmwareUpdateModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentVersion?: string;
  onUpdateCompleted?: (newVersion: string) => void;
}

export const FirmwareUpdateModal: React.FC<FirmwareUpdateModalProps> = ({
  isOpen,
  onClose,
  currentVersion = "v2.0.0",
  onUpdateCompleted,
}) => {
  const [progress, setProgress] = useState<OtaUpdateProgress>(otaUpdateClient.getProgress());
  const [customFile, setCustomFile] = useState<File | null>(null);
  const [loadedBytes, setLoadedBytes] = useState<Uint8Array | null>(null);
  const [isPbotaFile, setIsPbotaFile] = useState(false);
  const [rawVersion, setRawVersion] = useState("");
  const [rawSignatureHex, setRawSignatureHex] = useState("");
  const [validatedFirmware, setValidatedFirmware] = useState<Extract<FirmwareInputValidation, { ok: true }> | null>(null);
  const [validationError, setValidationError] = useState<string | null>(
    "Select a signed .pbota bundle or raw .bin + 128-hex Ed25519 signature to flash."
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onUpdateCompletedRef = useRef(onUpdateCompleted);
  onUpdateCompletedRef.current = onUpdateCompleted;

  useEffect(() => {
    if (isOpen && progress.phase !== "STREAMING" && progress.phase !== "STARTING" && progress.phase !== "VERIFYING" && progress.phase !== "REBOOTING") {
      setCustomFile(null);
      setLoadedBytes(null);
      setIsPbotaFile(false);
      setRawVersion("");
      setRawSignatureHex("");
    }
  }, [isOpen]);

  useEffect(() => {
    const unbind = otaUpdateClient.onProgress((p) => {
      setProgress(p);
      if (p.phase === "COMPLETED") {
        webAudioSynth.play("SUCCESS");
        if (onUpdateCompletedRef.current && p.version) {
          onUpdateCompletedRef.current(p.version);
        }
      } else if (p.phase === "STREAMING" && p.currentChunk % 10 === 0) {
        webAudioSynth.play("TICK");
      }
    });
    return unbind;
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (!customFile || !loadedBytes) {
      setValidatedFirmware(null);
      setValidationError(
        "Select a signed .pbota bundle or raw .bin + 128-hex Ed25519 signature to flash."
      );
      return;
    }

    void validateAndPrepareFirmwareBytes({
      fileName: customFile.name,
      bytes: loadedBytes,
      rawVersion,
      rawSignatureHex,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setValidatedFirmware(res);
        setValidationError(null);
      } else {
        setValidatedFirmware(null);
        setValidationError(res.error);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [customFile, loadedBytes, rawVersion, rawSignatureHex]);

  if (!isOpen) return null;

  const isUpdating =
    progress.phase === "PREPARING" ||
    progress.phase === "STARTING" ||
    progress.phase === "STREAMING" ||
    progress.phase === "VERIFYING" ||
    progress.phase === "REBOOTING";

  const isDone = progress.phase === "COMPLETED";
  const isError = progress.phase === "ERROR";
  const canInstall = validatedFirmware !== null && validationError === null && !isUpdating;

  const handleStartUpdate = async () => {
    if (!customFile || !loadedBytes) {
      setValidationError(
        "No firmware file selected. Choose a signed .pbota bundle or raw .bin + Ed25519 signature."
      );
      webAudioSynth.play("WARNING");
      return;
    }

    webAudioSynth.play("CHIRP");
    try {
      const prepared = await flashValidatedFirmware(otaUpdateClient, {
        fileName: customFile.name,
        bytes: loadedBytes,
        rawVersion,
        rawSignatureHex,
      });
      setValidationError(null);
      if (prepared.ok) {
        setValidatedFirmware(prepared);
      }
    } catch (err: unknown) {
      setValidationError(err instanceof Error ? err.message : "Firmware validation failed.");
      webAudioSynth.play("WARNING");
    }
  };

  const handleCustomFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hasPbotaMagic =
        bytes.byteLength >= 12 &&
        new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false) === PBOTA_MAGIC;
      const pbotaDetected = hasPbotaMagic || file.name.toLowerCase().endsWith(".pbota");

      setCustomFile(file);
      setLoadedBytes(bytes);
      setIsPbotaFile(pbotaDetected);
      if (!pbotaDetected) {
        setRawVersion((prev) => prev || file.name.replace(/\.bin$/i, ""));
      }
      webAudioSynth.play("TICK");
    } catch {
      setCustomFile(null);
      setLoadedBytes(null);
      setValidatedFirmware(null);
      setValidationError("Failed to read firmware file bytes.");
      webAudioSynth.play("WARNING");
    }
  };

  const handleClose = () => {
    if (isUpdating) {
      if (confirm("Firmware update is in progress. Cancel update?")) {
        otaUpdateClient.cancelUpdate();
        onClose();
      }
    } else {
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40">
      <div className="relative w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-2xl bg-white border border-zinc-200 shadow-lg">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200">
          <div className="flex items-center space-x-3">
            <div className="flex items-center justify-center w-9 h-9 rounded-lg bg-zinc-100 text-zinc-900">
              <Cpu className="w-5 h-5" strokeWidth={1.75} />
            </div>
            <div>
              <h2 className="text-base font-semibold text-zinc-950">Device Firmware</h2>
              <p className="text-xs text-zinc-500">Dual-partition rollback protection</p>
            </div>
          </div>

          {!isUpdating && (
            <button
              type="button"
              onClick={handleClose}
              className="p-2 rounded-lg text-zinc-500 hover:text-zinc-950 hover:bg-zinc-100"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Body */}
        <div className="p-6 space-y-5">
          {!isUpdating && !isDone && !isError && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-zinc-50 border border-zinc-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-zinc-600">
                    Current Firmware: <strong className="text-zinc-950">{currentVersion}</strong>
                  </span>
                  {validatedFirmware && (
                    <span className="text-xs font-mono text-zinc-600">
                      {(validatedFirmware.totalBytes / 1024).toFixed(1)} KB
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-600 leading-relaxed">
                  Load a signed <code className="font-mono text-zinc-900">.pbota</code> firmware
                  bundle or a compiled <code className="font-mono text-zinc-900">.bin</code> paired
                  with its 64-byte Ed25519 signature.
                </p>
              </div>

              <div className="flex items-start space-x-2.5 p-3 rounded-xl bg-zinc-50 border border-zinc-200 text-xs text-zinc-700">
                <ShieldCheck className="w-4 h-4 text-zinc-900 shrink-0 mt-0.5" />
                <span>
                  Hardware verifies SHA-256 integrity and Ed25519 signature over{" "}
                  <code className="font-mono text-[11px]">version:totalBytes:sha256Hex</code>{" "}
                  before committing OTA flash.
                </span>
              </div>

              <div className="space-y-3">
                <input
                  type="file"
                  ref={fileInputRef}
                  accept=".pbota,.bin,application/octet-stream,*/*"
                  onChange={(e) => void handleCustomFileSelect(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full flex items-center justify-between px-4 py-3 rounded-xl border border-dashed border-zinc-300 bg-white hover:bg-zinc-50 text-xs text-zinc-700"
                >
                  <span className="flex items-center space-x-2">
                    <FileUp className="w-4 h-4 text-zinc-900" />
                    <span className="font-medium">
                      {customFile
                        ? `${customFile.name} (${(customFile.size / 1024).toFixed(1)} KB)`
                        : "Select signed .pbota bundle or .bin image"}
                    </span>
                  </span>
                  <span className="text-[11px] font-mono text-zinc-500">Browse</span>
                </button>

                {customFile && !isPbotaFile && (
                  <div className="space-y-2.5 p-3.5 rounded-xl bg-zinc-50 border border-zinc-200">
                    <div>
                      <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                        Firmware Version
                      </label>
                      <input
                        type="text"
                        value={rawVersion}
                        onChange={(e) => setRawVersion(e.target.value)}
                        placeholder="e.g. v2.1.0"
                        className="w-full px-3 py-2 rounded-lg border border-zinc-300 bg-white text-xs font-mono text-zinc-950"
                      />
                    </div>
                    <div>
                      <label className="flex items-center space-x-1.5 text-[11px] font-medium text-zinc-700 mb-1">
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>Ed25519 Signature (128 hex chars)</span>
                      </label>
                      <textarea
                        rows={2}
                        value={rawSignatureHex}
                        onChange={(e) => setRawSignatureHex(e.target.value)}
                        placeholder="64-byte Ed25519 signature hex signing UTF-8 version:totalBytes:sha256Hex"
                        className="w-full px-3 py-2 rounded-lg border border-zinc-300 bg-white text-[11px] font-mono text-zinc-950"
                      />
                    </div>
                  </div>
                )}

                {validatedFirmware && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
                    <div className="flex items-center space-x-2 font-semibold">
                      <Check className="w-4 h-4 text-emerald-700" />
                      <span>
                        Ready: {validatedFirmware.version} ({validatedFirmware.kind.toUpperCase()})
                      </span>
                    </div>
                    <p className="font-mono text-[10px] text-emerald-800 break-all">
                      SHA-256: {validatedFirmware.sha256Hex}
                    </p>
                  </div>
                )}

                {validationError && (
                  <div
                    role="alert"
                    className="flex items-start space-x-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900"
                  >
                    <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <span>{validationError}</span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end space-x-2.5 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2.5 rounded-xl border border-zinc-300 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!canInstall}
                  onClick={() => void handleStartUpdate()}
                  className={`flex items-center space-x-2 px-5 py-2.5 rounded-xl text-xs font-semibold ${
                    canInstall
                      ? "bg-zinc-950 hover:bg-zinc-800 text-white"
                      : "bg-zinc-200 text-zinc-500 cursor-not-allowed"
                  }`}
                >
                  <Download className="w-4 h-4" />
                  <span>Install Update</span>
                </button>
              </div>
            </div>
          )}

          {isUpdating && (
            <div className="py-5 space-y-5 text-center">
              <div className="mx-auto w-14 h-14 rounded-2xl bg-zinc-100 flex items-center justify-center">
                <RefreshCw className="w-7 h-7 text-zinc-950 animate-spin" />
              </div>

              <div>
                <h3 className="text-lg font-semibold text-zinc-950">Updating Firmware...</h3>
                <p className="text-xs text-zinc-500 mt-1">
                  {progress.phase === "PREPARING" && "Preparing verified firmware payload..."}
                  {progress.phase === "STARTING" && "Initializing flash partition..."}
                  {progress.phase === "STREAMING" &&
                    `Transferring chunk ${progress.currentChunk} of ${progress.totalChunks}`}
                  {progress.phase === "VERIFYING" && "Verifying checksum..."}
                  {progress.phase === "REBOOTING" && "Rebooting device..."}
                </p>
              </div>

              <div className="space-y-1.5 text-left">
                <div className="flex justify-between text-xs font-mono">
                  <span className="font-semibold text-zinc-950">{progress.progressPct}%</span>
                  <span className="text-zinc-500">
                    {progress.speedKBps > 0 ? `${progress.speedKBps} KB/s` : "Preparing"}
                  </span>
                </div>
              <div className="w-full h-2.5 bg-zinc-200 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-zinc-950 transition-all duration-300 rounded-full"
                    style={{ width: `${progress.progressPct}%` }}
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={() => otaUpdateClient.cancelUpdate()}
                className="px-4 py-2 rounded-xl border border-zinc-300 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
              >
                Cancel Update
              </button>
            </div>
          )}

          {isDone && (
            <div className="py-5 space-y-5 text-center">
              <div className="mx-auto w-14 h-14 rounded-full bg-zinc-100 flex items-center justify-center">
                <Check className="w-7 h-7 text-zinc-950" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-zinc-950">Firmware Updated</h3>
                <p className="text-xs text-zinc-600 mt-1">
                  Running {progress.version || currentVersion}. Your widgets and settings are intact.
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full py-2.5 rounded-xl bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-semibold"
              >
                Done
              </button>
            </div>
          )}

          {isError && (
            <div className="py-5 space-y-5 text-center">
              <div className="mx-auto w-14 h-14 rounded-full bg-red-50 flex items-center justify-center">
                <AlertCircle className="w-7 h-7 text-red-700" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-zinc-950">Update Interrupted</h3>
                <p className="text-xs text-red-700 mt-1">
                  {progress.errorDetail || "Connection error during update."}
                </p>
              </div>
              <div className="flex items-center space-x-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-2.5 rounded-xl border border-zinc-300 text-xs font-medium text-zinc-700"
                >
                  Close
                </button>
                <button
                  type="button"
                  disabled={!canInstall}
                  onClick={() => void handleStartUpdate()}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-semibold ${
                    canInstall
                      ? "bg-zinc-950 text-white"
                      : "bg-zinc-200 text-zinc-500 cursor-not-allowed"
                  }`}
                >
                  Retry
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
