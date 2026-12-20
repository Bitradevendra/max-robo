import {
  FrameType,
  FrameFlags,
  RobotMode,
  EmotionId,
  FLAG_ACK_REQUIRED,
  FLAG_PRIORITY_REALTIME,
  FLAG_FINAL_CHUNK,
  BLE_SERVICE_UUID,
  BLE_CHAR_RX_UUID,
  BLE_CHAR_TX_UUID,
  BLE_MTU_SAFE_BYTES,
  DEFAULT_WS_PORT,
  SD_CHUNK_SIZE_BYTES,
  encodeFrame,
  decodeFrame,
  crc32,
  encodeControlPayload,
  decodeControlPayload,
  encodeSdVaultChunk,
  decodeSdVaultAck,
  decodeOtaUpdateAck,
  type OtaAckPayload,
  OtaAckStatus,
  encodeAudioDownlinkFrame,
  encodeAudioUplinkFrame,
  decodeAudioUplinkFrame,
  decodeSdVaultChunk,
  type DecodedFrame,
  type SdVaultAck,
  type SdVaultChunk,
  type SdVaultEntry,
  type Touch2FaChallenge,
  type Touch2FaResponse,
  type HelloHandshake,
  type HarnessRpcReq,
  type HarnessRpcRes,
  type SdVaultListRes,
  type SubscriptionEntitlementSync,
  Touch2FaChallengeSchema,
  Touch2FaResponseSchema,
  SdVaultStartSchema,
  SdVaultListReqSchema,
  SdVaultListResSchema,
  HelloHandshakeSchema,
  ModeTransitionSchema,
  HeartbeatPayloadSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
  SubscriptionEntitlementSyncSchema,
  FrameStreamParser,
} from "@petbot/protocol";
import {
  compileWidgetToBytecode,
  type WidgetPackage,
} from "@petbot/widget-schema";
import { pcm16ToWavBytes } from "./gemini-voice-client.js";
import { computeSha256Hex } from "./sha256.js";
import {
  bytesToHex,
  ed25519Sign,
  getOrCreateCompanionIdentity,
  hexToBytes,
  signHandshakeChallenge,
} from "./ed25519-signer.js";
import { mobilePartnerBridge } from "../mobile-harness/mobile-partner-bridge.js";

export type ConnectionState =
  | "SEARCHING"
  | "BLE_FOUND"
  | "AGENTIC_ONLINE"
  | "OFFLINE_SIMULATOR";

export interface RobotTelemetry {
  batteryPct: number;
  rssi: number;
  mode: RobotMode;
  activeWidgetId: string;
  sdUsedBytes: number;
  sdTotalBytes: number;
  pingMs: number;
  petMood: EmotionId;
  isCharging: boolean;
}

export type ConnectionStateListener = (state: ConnectionState) => void;
export type TelemetryListener = (telemetry: RobotTelemetry) => void;
export type SdVaultAckListener = (ack: SdVaultAck) => void;
export type SdVaultChunkListener = (chunk: SdVaultChunk) => void;
export type SdVaultListListener = (list: SdVaultListRes) => void;
export type Touch2FaChallengeListener = (challenge: Touch2FaChallenge) => void;

/**
 * Builds a standard 44-byte RIFF/WAVE header around little-endian 16-bit mono PCM bytes.
 */
export function encodePcm16ToWavBytes(
  pcmBytes: Uint8Array,
  sampleRate = 16000
): Uint8Array {
  const dataSize = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);

  // "RIFF"
  wav[0] = 0x52;
  wav[1] = 0x49;
  wav[2] = 0x46;
  wav[3] = 0x46;
  view.setUint32(4, 36 + dataSize, true);
  // "WAVE"
  wav[8] = 0x57;
  wav[9] = 0x41;
  wav[10] = 0x56;
  wav[11] = 0x45;
  // "fmt "
  wav[12] = 0x66;
  wav[13] = 0x6d;
  wav[14] = 0x74;
  wav[15] = 0x20;
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  // "data"
  wav[36] = 0x64;
  wav[37] = 0x61;
  wav[38] = 0x74;
  wav[39] = 0x61;
  view.setUint32(40, dataSize, true);

  wav.set(pcmBytes.subarray(0, dataSize), 44);
  return wav;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof atob === "function") {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const maybeBuffer = (
    globalThis as {
      Buffer?: {
        from(input: string, encoding: string): ArrayLike<number>;
      };
    }
  ).Buffer;
  if (maybeBuffer) {
    return new Uint8Array(maybeBuffer.from(base64, "base64"));
  }
  throw new Error("Base64 decoder unavailable");
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  );
}

function buildSafeWebSocketUrl(host: string, port: number, path: string): string | null {
  const raw = /^wss?:\/\//i.test(host) ? host : `ws://${host}:${port}${path}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;

  const hostname = parsed.hostname.toLowerCase();
  const localHost =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "petbot.local" ||
    hostname.endsWith(".local") ||
    isPrivateIpv4(hostname);

  // Plaintext WebSocket is restricted to the local mesh. Remote endpoints must
  // use TLS so malformed discovery data cannot redirect frames to the Internet.
  if (parsed.protocol === "ws:" && !localHost) return null;
  return parsed.toString();
}

/**
 * Returns the base URL for loopback Desktop Harness HTTP APIs when running
 * on desktop web (`!isNative` and loopback hostname), or `null` otherwise.
 * Uses same-origin `""` when hosted on `:8788` and `http://127.0.0.1:8788`
 * when served from another local dev port (e.g. Vite `:5173`).
 */
export function getDesktopLoopbackApiBase(): string | null {
  if (mobilePartnerBridge.isNative()) return null;
  if (typeof window === "undefined" || !window.location) return null;
  const host = (window.location.hostname || "").trim().toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    return null;
  }
  const port = String(window.location.port || "").trim();
  return port === "8788" ? "" : "http://127.0.0.1:8788";
}

export type HarnessRpcSource = "robot" | "desktop_harness";
export interface HarnessRpcContext {
  readonly source: HarnessRpcSource;
  readonly reply: (response: HarnessRpcRes) => Promise<boolean>;
}
export type HarnessRpcReqListener = (req: HarnessRpcReq, ctx?: HarnessRpcContext) => void;
export type HarnessRpcResListener = (res: HarnessRpcRes) => void;
export type OtaAckListener = (ack: OtaAckPayload) => void;
export type VoiceUtteranceListener = (
  wavBytes: Uint8Array,
  pcmBytes: Uint8Array,
  source?: "udp" | "ws_ptt",
  meta?: { isWakeSnapshot?: boolean }
) => void;

/**
 * Unified connection manager handling WebBluetooth, WebSocket, and Local Simulator Loopback.
 */
export class RobotConnectionManager {
  private state: ConnectionState = "SEARCHING";
  private sequenceCounter = 0;
  private bleParser = new FrameStreamParser();
  private wsParser = new FrameStreamParser();
  private robotFirmwareVersion: string | null = null;
  private nativeBleConnected = false;

  // Transports
  private bleDevice: BluetoothDevice | null = null;
  private bleServer: BluetoothRemoteGATTServer | null = null;
  private rxCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private txCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private bleConnectInFlight = false;
  private bleDisconnectListener: (() => void) | null = null;
  private bleTxValueListener: ((event: Event) => void) | null = null;
  private nativeBlePlugin: any = null;
  private nativeBleMtuPayloadBytes: number = BLE_MTU_SAFE_BYTES;
  private nativeBleRxListener: { remove?: () => Promise<void> } | null = null;
  private nativeBleDiscListener: { remove?: () => Promise<void> } | null = null;
  private silentWsUpgradeInFlight = false;
  private nativeWriteChain: Promise<boolean> = Promise.resolve(true);
  private webBleWriteChain: Promise<boolean> = Promise.resolve(true);
  private bleRelayUpstreamListeners = new Set<(rawBytes: Uint8Array) => void>();
  private webSocket: WebSocket | null = null;
  private lastConnectionError: string | null = null;
  private primaryChallengeResponded = false;
  private primaryChallengeSeenCallback: (() => void) | null = null;
  private primaryAuthWaiter: ((authenticated: boolean) => void) | null = null;

  // Simultaneous PC Desktop Harness WS bridge
  private desktopSocket: WebSocket | null = null;
  private desktopParser = new FrameStreamParser();
  private desktopSequenceCounter = 0;
  private desktopHarnessAuthenticated = false;
  private desktopChallengeResponded = false;
  private desktopHeartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private desktopLastPingSentTimestamp = 0;
  private desktopPingMs = 0;
  private desktopHarnessHost: string | null = null;
  private desktopHarnessPort = 8788;
  private desktopAuthWaiter: ((authenticated: boolean) => void) | null = null;
  private unexpectedCloseListeners = new Set<() => void>();
  private manualDisconnecting = false;
  private pendingDesktopRpcs = new Map<string, (res: HarnessRpcRes) => void>();
  private meshDiscoveryInFlight: Promise<{
    robotConnected: boolean;
    desktopConnected: boolean;
    robotHost: string | null;
    desktopHost: string | null;
  }> | null = null;

  // Timers
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private lastPingSentTimestamp = 0;

  // Simulator state & auth token
  private isSimulatorMode = false;
  private simulatorPingTimer: ReturnType<typeof setTimeout> | null = null;
  private simulatorVaultFiles = new Map<string, SdVaultEntry>();
  private gatewayAuthToken: string | null = null;

  // Telemetry cache (zeroed/offline until real hardware handshake or explicit preview)
  private telemetry: RobotTelemetry = {
    batteryPct: 0,
    rssi: 0,
    mode: RobotMode.NORMAL_OFFLINE,
    activeWidgetId: "widget-pet-face-00",
    sdUsedBytes: 0,
    sdTotalBytes: 0,
    pingMs: 0,
    petMood: EmotionId.IDLE,
    isCharging: false,
  };

  // Event Listeners
  private stateListeners = new Set<ConnectionStateListener>();
  private telemetryListeners = new Set<TelemetryListener>();
  private sdVaultAckListeners = new Set<SdVaultAckListener>();
  private sdVaultChunkListeners = new Set<SdVaultChunkListener>();
  private sdVaultListListeners = new Set<SdVaultListListener>();
  private touch2FaChallengeListeners = new Set<Touch2FaChallengeListener>();
  private harnessRpcReqListeners = new Set<HarnessRpcReqListener>();
  private harnessRpcResListeners = new Set<HarnessRpcResListener>();
  private desktopHarnessRpcReqListeners = new Set<HarnessRpcReqListener>();
  private desktopHarnessRpcResListeners = new Set<HarnessRpcResListener>();
  private desktopStateListeners = new Set<(connected: boolean, host: string | null) => void>();
  private meshDiscoveryProbeFn: ((
    knownHosts: string[]
  ) => Promise<Array<{ role: "desktop" | "robot"; host: string; port: number; wsPort?: number }>>) | null = null;
  private activeTouchChallenges = new Map<
    string,
    { challenge: Touch2FaChallenge; source: "robot" | "desktop" }
  >();
  private otaAckListeners = new Set<OtaAckListener>();
  private voiceUtteranceListeners = new Set<VoiceUtteranceListener>();
  private udpCommandEndedListeners = new Set<(reason: string) => void>();
  private uplinkAudioChunks: Uint8Array[] = [];
  private uplinkTotalBytes = 0;
  private uplinkLastChunkMs = 0;
  private speechAbortRequested = false;
  private nativeUdpListeners: Array<{ remove?: () => Promise<void> }> = [];
  private nativeUdpListenersAttached = false;
  private udpListenerStartPromise: Promise<boolean> | null = null;
  private onUdpBargeInCallback: (() => void) | undefined = undefined;
  private currentHostIp: string | null = null;
  private preferredVoiceHostLock = true;
  private hostMicOnly = true;

  public setHostMicOnly(hostMicOnly: boolean): void {
    this.hostMicOnly = hostMicOnly;
  }

  public isHostMicOnly(): boolean {
    return this.hostMicOnly;
  }

  constructor() {
    this.bleParser.onFrame((frame) => {
      this.handleInboundFrame(frame);
      if (
        frame.header.frameType === FrameType.TOUCH_2FA_RESPONSE ||
        frame.header.frameType === FrameType.HARNESS_RPC_RES
      ) {
        const raw = encodeFrame(
          frame.header.frameType,
          frame.payload,
          frame.header.seqId,
          frame.header.flags
        );
        for (const listener of this.bleRelayUpstreamListeners) {
          try {
            listener(raw);
          } catch {
            // ignore listener errors
          }
        }
      }
    });
    this.wsParser.onFrame((frame) => this.handleInboundFrame(frame));
    this.desktopParser.onFrame((frame) => this.handleDesktopInboundFrame(frame));
  }

  public isBleConnected(): boolean {
    if (this.nativeBlePlugin && this.nativeBleConnected) {
      return true;
    }
    return Boolean(this.rxCharacteristic && (!this.bleServer || this.bleServer.connected));
  }

  public onBleRelayUpstreamFrame(listener: (rawBytes: Uint8Array) => void): () => void {
    this.bleRelayUpstreamListeners.add(listener);
    return () => {
      this.bleRelayUpstreamListeners.delete(listener);
    };
  }

  public async sendBleRelayBytes(bytes: Uint8Array, preferNoResponse = false): Promise<boolean> {
    if (!this.isBleConnected() || bytes.byteLength === 0) {
      return false;
    }
    if (this.nativeBlePlugin) {
      const nextWrite = this.nativeWriteChain.then(async () => {
        if (!this.nativeBlePlugin) return false;
        try {
          const chunkSize = Math.max(20, this.nativeBleMtuPayloadBytes);
          for (let i = 0; i < bytes.byteLength; i += chunkSize) {
            const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
            let bin = "";
            for (let j = 0; j < slice.length; j++) {
              bin += String.fromCharCode(slice[j]!);
            }
            const res = await this.nativeBlePlugin.writeBleRx({
              base64: btoa(bin),
              noResponse: preferNoResponse,
            });
            if (!res?.success) return false;
          }
          return true;
        } catch {
          return false;
        }
      });
      this.nativeWriteChain = nextWrite;
      return nextWrite;
    }
    return this.writeWebBleBytes(bytes, preferNoResponse);
  }

  // --- Public Listener Registrations ---

  public onUnexpectedClose(listener: () => void): () => void {
    this.unexpectedCloseListeners.add(listener);
    return () => {
      this.unexpectedCloseListeners.delete(listener);
    };
  }

  public onConnectionStateChange(listener: ConnectionStateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  public onTelemetry(listener: TelemetryListener): () => void {
    this.telemetryListeners.add(listener);
    listener(this.telemetry);
    return () => this.telemetryListeners.delete(listener);
  }

  public onSdVaultAck(listener: SdVaultAckListener): () => void {
    this.sdVaultAckListeners.add(listener);
    return () => this.sdVaultAckListeners.delete(listener);
  }

  public onSdVaultChunk(listener: SdVaultChunkListener): () => void {
    this.sdVaultChunkListeners.add(listener);
    return () => this.sdVaultChunkListeners.delete(listener);
  }

  public setGatewayAuthToken(token: string | null): void {
    this.gatewayAuthToken = token && token.trim().length > 0 ? token.trim() : null;
  }

  public getGatewayAuthToken(): string | null {
    return this.gatewayAuthToken;
  }

  public onSdVaultList(listener: SdVaultListListener): () => void {
    this.sdVaultListListeners.add(listener);
    return () => this.sdVaultListListeners.delete(listener);
  }

  public onTouch2FaChallenge(listener: Touch2FaChallengeListener): () => void {
    this.touch2FaChallengeListeners.add(listener);
    return () => this.touch2FaChallengeListeners.delete(listener);
  }

  public onHarnessRpcReq(listener: HarnessRpcReqListener): () => void {
    this.harnessRpcReqListeners.add(listener);
    return () => this.harnessRpcReqListeners.delete(listener);
  }

  public onHarnessRpcRes(listener: HarnessRpcResListener): () => void {
    this.harnessRpcResListeners.add(listener);
    return () => this.harnessRpcResListeners.delete(listener);
  }

  public onDesktopHarnessRpcReq(listener: HarnessRpcReqListener): () => void {
    this.desktopHarnessRpcReqListeners.add(listener);
    return () => this.desktopHarnessRpcReqListeners.delete(listener);
  }

  public onDesktopHarnessRpcRes(listener: HarnessRpcResListener): () => void {
    this.desktopHarnessRpcResListeners.add(listener);
    return () => this.desktopHarnessRpcResListeners.delete(listener);
  }

  public onDesktopHarnessStateChange(
    listener: (connected: boolean, host: string | null) => void
  ): () => void {
    this.desktopStateListeners.add(listener);
    listener(this.isDesktopHarnessConnected(), this.desktopHarnessHost);
    return () => this.desktopStateListeners.delete(listener);
  }

  public getDesktopHarnessEndpoint(): { host: string | null; port: number; connected: boolean } {
    return {
      host: this.desktopHarnessHost,
      port: this.desktopHarnessPort,
      connected: this.isDesktopHarnessConnected(),
    };
  }

  private notifyDesktopState(connected: boolean, host: string | null): void {
    for (const listener of this.desktopStateListeners) {
      listener(connected, host);
    }
  }

  public setMeshDiscoveryProbe(
    probe: (
      knownHosts: string[]
    ) => Promise<Array<{ role: "desktop" | "robot"; host: string; port: number; wsPort?: number }>>
  ): void {
    this.meshDiscoveryProbeFn = probe;
  }

  public onOtaAck(listener: OtaAckListener): () => void {
    this.otaAckListeners.add(listener);
    return () => this.otaAckListeners.delete(listener);
  }

  public onVoiceUtterance(listener: VoiceUtteranceListener): () => void {
    this.voiceUtteranceListeners.add(listener);
    return () => this.voiceUtteranceListeners.delete(listener);
  }

  public onUdpCommandEnded(listener: (reason: string) => void): () => void {
    this.udpCommandEndedListeners.add(listener);
    return () => this.udpCommandEndedListeners.delete(listener);
  }

  public getState(): ConnectionState {
    return this.state;
  }

  public getTelemetry(): Readonly<RobotTelemetry> {
    return { ...this.telemetry };
  }

  public isConnected(): boolean {
    const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    return (
      this.state === "AGENTIC_ONLINE" ||
      (this.webSocket !== null && this.webSocket.readyState === wsOpen) ||
      Boolean(this.rxCharacteristic && this.bleServer?.connected) ||
      this.nativeBleConnected
    );
  }

  public getRobotFirmwareVersion(): string | null {
    return this.robotFirmwareVersion;
  }

  public getCurrentHostIp(): string | null {
    return this.currentHostIp;
  }

  public isDesktopHarnessConnected(): boolean {
    const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    return (
      this.desktopHarnessAuthenticated &&
      this.desktopSocket !== null &&
      this.desktopSocket.readyState === wsOpen
    );
  }

  public getDesktopHarnessPingMs(): number {
    return this.desktopPingMs;
  }

  public getLastConnectionError(): string | null {
    return this.lastConnectionError;
  }

  public isSimulatorActive(): boolean {
    return this.isSimulatorMode || this.state === "OFFLINE_SIMULATOR";
  }

  // --- Connection Actions ---

  /**
   * Attempts connection via Bluetooth (native Android BLE bridge or WebBluetooth)
   * first, then local WebSocket.
   * Stays honestly in SEARCHING (disconnected) unless real hardware responds
   * or `preferSimulator` is explicitly requested.
   */
  public async connect(
    preferSimulator = false,
    host = "petbot.local",
    port: number = DEFAULT_WS_PORT
  ): Promise<ConnectionState> {
    if (preferSimulator) {
      this.bootSimulator();
      return this.state;
    }

    // Try Native Android BLE or WebBluetooth if available
    try {
      const bleSuccess = await this.connectBluetooth(false);
      if (bleSuccess) {
        return this.state;
      }
    } catch (err) {
      console.warn("Bluetooth connection skipped or unavailable:", err);
    }

    // Try WebSocket next
    try {
      const wsSuccess = await this.connectWebSocket(host, port);
      if (wsSuccess) {
        return this.state;
      }
    } catch (err) {
      console.warn("Local WebSocket connection unavailable:", err);
    }

    // No physical robot reachable: stay honestly disconnected in SEARCHING state
    this.setState("SEARCHING");
    return this.state;
  }

  private getNativeBlePlugin(): any {
    if (typeof window === "undefined") return null;
    const cap = (window as unknown as {
      Capacitor?: { isPluginAvailable?: (name: string) => boolean; Plugins?: Record<string, any> };
    }).Capacitor;
    if (!cap?.isPluginAvailable?.("PetBotMobileHarness")) {
      return null;
    }
    const plugin = cap.Plugins?.PetBotMobileHarness;
    return plugin && typeof plugin.connectBleDevice === "function" ? plugin : null;
  }

  /**
   * Connects via Capacitor Native Android BLE GATT (on mobile APK) or WebBluetooth (on Chrome).
   */
  public async connectBluetooth(interactive = true): Promise<boolean> {
    this.lastConnectionError = null;
    const nativePlugin = this.getNativeBlePlugin();

    if (nativePlugin) {
      if (!this.isConnected() && !this.isSimulatorMode) {
        this.setState("SEARCHING");
      }
      this.bleParser.reset();
      try {
        if (interactive && typeof nativePlugin.requestPermission === "function") {
          const permRes = await nativePlugin.requestPermission({ permission: "BLUETOOTH" });
          if (!permRes?.bluetooth) {
            this.lastConnectionError = "Bluetooth permission is required to find Lobo.";
            return false;
          }
        } else if (typeof nativePlugin.checkPermissions === "function") {
          const permCheck = await nativePlugin.checkPermissions();
          if (!permCheck?.bluetooth) {
            this.lastConnectionError = "Tap Scan BLE to allow Nearby Bluetooth access.";
            return false;
          }
        }

        if (this.nativeBleRxListener?.remove) await this.nativeBleRxListener.remove();
        if (this.nativeBleDiscListener?.remove) await this.nativeBleDiscListener.remove();

        if (typeof nativePlugin.addListener === "function") {
          this.nativeBleRxListener = await nativePlugin.addListener(
            "bleRxData",
            (event: { base64?: string }) => {
              if (!event?.base64) return;
              const raw = atob(event.base64);
              const bytes = new Uint8Array(raw.length);
              for (let i = 0; i < raw.length; i++) {
                bytes[i] = raw.charCodeAt(i);
              }
              this.bleParser.push(bytes);
            }
          );

          this.nativeBleDiscListener = await nativePlugin.addListener("bleDisconnected", () => {
            this.nativeBleConnected = false;
            const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
            if (this.webSocket && this.webSocket.readyState === wsOpen) {
              this.nativeBlePlugin = null;
              return;
            }
            this.disconnect();
          });
        }

        const res = await nativePlugin.connectBleDevice({ timeoutMs: 8000 });
        if (!res?.connected) {
          this.nativeBleConnected = false;
          this.lastConnectionError =
            res?.error || "No nearby Lobo responded over Bluetooth. Check power & distance.";
          if (this.nativeBleRxListener?.remove) await this.nativeBleRxListener.remove();
          if (this.nativeBleDiscListener?.remove) await this.nativeBleDiscListener.remove();
          this.nativeBleRxListener = null;
          this.nativeBleDiscListener = null;
          if (!this.isConnected() && !this.isSimulatorMode) {
            this.setState("SEARCHING");
          }
          return false;
        }

        this.nativeBlePlugin = nativePlugin;
        this.nativeBleConnected = true;
        this.nativeBleMtuPayloadBytes =
          typeof res.mtuPayloadBytes === "number"
            ? Math.max(20, Math.min(505, res.mtuPayloadBytes))
            : 240;
        if (typeof res.wifiIp === "string" && res.wifiIp && res.wifiIp !== "0.0.0.0") {
          this.currentHostIp = res.wifiIp;
          this.writeSavedHost("petbot_saved_robot_host", res.wifiIp);
        }
        this.setState("BLE_FOUND");
        const handshakeOk = await this.performHandshakeAndUpgrade();
        if (!handshakeOk) {
          this.lastConnectionError = "Bluetooth connected, but the authenticated handshake could not be sent.";
          this.disconnect();
          return false;
        }
        if (this.currentHostIp) {
          void this.trySilentWsUpgradeFromBle(
            this.currentHostIp,
            typeof res.wsPort === "number" ? res.wsPort : DEFAULT_WS_PORT
          );
        }
        return true;
      } catch (err) {
        this.nativeBleConnected = false;
        this.lastConnectionError =
          err instanceof Error ? err.message : "Failed to connect over Android Bluetooth LE.";
        this.disconnect();
        return false;
      }
    }

    if (typeof navigator === "undefined" || !("bluetooth" in navigator)) {
      this.lastConnectionError = "Bluetooth is unavailable in this browser environment.";
      return false;
    }

    if (!interactive) {
      // Browser WebBluetooth requires an explicit user gesture to open chooser
      return false;
    }

    if (this.bleConnectInFlight) {
      this.lastConnectionError = "Bluetooth connection is already in progress. Please wait a moment and try again.";
      return false;
    }

    this.bleConnectInFlight = true;
    this.lastConnectionError = null;
    this.setState("SEARCHING");

    try {
      const selectedDevice = await navigator.bluetooth.requestDevice({
        filters: [{ services: [BLE_SERVICE_UUID] }],
        optionalServices: [BLE_SERVICE_UUID],
      });

      // Detach any listeners left on a previously cached BluetoothDevice / characteristic
      if (this.bleDevice && this.bleDisconnectListener) {
        this.bleDevice.removeEventListener("gattserverdisconnected", this.bleDisconnectListener);
        this.bleDisconnectListener = null;
      }
      if (this.txCharacteristic && this.bleTxValueListener) {
        this.txCharacteristic.removeEventListener("characteristicvaluechanged", this.bleTxValueListener);
        this.bleTxValueListener = null;
      }

      this.bleDevice = selectedDevice;

      if (!selectedDevice.gatt) {
        this.lastConnectionError = "Selected device has no GATT server.";
        return false;
      }

      if (selectedDevice.gatt.connected) {
        this.bleServer = selectedDevice.gatt;
      } else {
        try {
          this.bleServer = await selectedDevice.gatt.connect();
        } catch (connectErr) {
          const msg = connectErr instanceof Error ? connectErr.message : String(connectErr);
          if (/already in progress/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 500));
            this.bleServer = selectedDevice.gatt.connected
              ? selectedDevice.gatt
              : await selectedDevice.gatt.connect();
          } else {
            throw connectErr;
          }
        }
      }

      const service = await this.bleServer.getPrimaryService(BLE_SERVICE_UUID);
      this.rxCharacteristic = await service.getCharacteristic(BLE_CHAR_RX_UUID);
      this.txCharacteristic = await service.getCharacteristic(BLE_CHAR_TX_UUID);
      this.setState("BLE_FOUND");

      this.bleTxValueListener = (event: Event) => {
        const char = event.target as BluetoothRemoteGATTCharacteristic;
        if (char.value) {
          const bytes = new Uint8Array(char.value.buffer, char.value.byteOffset, char.value.byteLength);
          this.bleParser.push(bytes);
        }
      };
      this.txCharacteristic.addEventListener("characteristicvaluechanged", this.bleTxValueListener);
      await this.txCharacteristic.startNotifications();

      this.bleDisconnectListener = () => {
        if (this.bleDevice === selectedDevice) {
          this.disconnect();
        }
      };
      selectedDevice.addEventListener("gattserverdisconnected", this.bleDisconnectListener);

      // Give Windows/NimBLE GATT CCCD notification setup ~250ms to settle before first write
      await new Promise((r) => setTimeout(r, 250));
      if (!this.bleServer.connected) {
        this.lastConnectionError = "GATT connection dropped right after enabling notifications.";
        this.disconnect();
        return false;
      }
      this.lastConnectionError = null;
      const handshakeOk = await this.performHandshakeAndUpgrade();
      if (!handshakeOk) {
        const rawErr = this.lastConnectionError || "";
        const isEncDisconnect = /gatt server is disconnected|device is disconnected|already in progress|not permitted|encryption|insufficient/i.test(
          rawErr
        );
        const hint = isEncDisconnect
          ? " — Windows Bluetooth may still be negotiating encrypted pairing or have a stale bond. Remove 'PetBot-Agent' in Windows Settings and pair fresh, or just use Wi-Fi via pnpm start:desktop (no Bluetooth needed)."
          : "";
        const detail = rawErr ? ` (${rawErr})` : "";
        this.lastConnectionError = `Bluetooth connected, but the authenticated handshake could not be sent.${detail}${hint}`;
        this.disconnect();
        return false;
      }
      return true;
    } catch (err) {
      this.lastConnectionError =
        err instanceof Error ? err.message : "Bluetooth pairing canceled or failed.";
      this.disconnect();
      return false;
    } finally {
      this.bleConnectInFlight = false;
    }
  }

  /**
   * Connects to local mDNS / LAN WebSocket server (supports both ESP32-S3 and
   * Desktop Harness Ed25519 challenge-response authentication).
   */
  public async connectWebSocket(
    host = "petbot.local",
    port: number = DEFAULT_WS_PORT,
    wsFactory?: (url: string) => WebSocket
  ): Promise<boolean> {
    if (!this.isConnected() && !this.isSimulatorMode) {
      this.setState("SEARCHING");
    }
    this.lastConnectionError = null;
    this.primaryChallengeResponded = false;
    this.primaryChallengeSeenCallback = null;
    this.primaryAuthWaiter = null;
    this.wsParser.reset();

    if (host && host !== "petbot.local" && host !== "127.0.0.1" && (!this.isConnected() || !this.currentHostIp)) {
      this.currentHostIp = host;
    }

    if (typeof WebSocket === "undefined" && !wsFactory) {
      this.lastConnectionError = "WebSocket is unavailable in this runtime.";
      return false;
    }

    return new Promise((resolve) => {
      let settled = false;
      let challengeGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let authTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let ws: WebSocket;

      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (connectTimeoutTimer) clearTimeout(connectTimeoutTimer);
        if (challengeGraceTimer) clearTimeout(challengeGraceTimer);
        if (authTimeoutTimer) clearTimeout(authTimeoutTimer);
        this.primaryChallengeSeenCallback = null;
        this.primaryAuthWaiter = null;
        if (!ok && this.webSocket === ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          this.webSocket = null;
          if (!this.isConnected() && !this.isSimulatorMode) {
            this.setState("SEARCHING");
          }
        }
        resolve(ok);
      };

      try {
        const wsUrl = buildSafeWebSocketUrl(host, port, "/ws");
        if (!wsUrl) {
          this.lastConnectionError = "Unsafe WebSocket endpoint rejected; use a local mesh host or wss://.";
          settle(false);
          return;
        }
        ws = wsFactory ? wsFactory(wsUrl) : new WebSocket(wsUrl);
        this.webSocket = ws;
        try {
          ws.binaryType = "arraybuffer";
        } catch {
          // ignore
        }

        const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
        connectTimeoutTimer = setTimeout(() => {
          if (this.webSocket === ws && ws.readyState !== wsOpen) {
            this.lastConnectionError = `WebSocket connection timed out (${wsUrl})`;
            settle(false);
          }
        }, 4500);

        this.primaryChallengeSeenCallback = () => {
          if (challengeGraceTimer) {
            clearTimeout(challengeGraceTimer);
            challengeGraceTimer = null;
          }
          if (!authTimeoutTimer && !settled) {
            authTimeoutTimer = setTimeout(() => {
              this.lastConnectionError = "Ed25519 challenge-response authentication timed out.";
              settle(false);
            }, 4000);
          }
        };

        this.primaryAuthWaiter = (authenticated: boolean) => {
          settle(authenticated);
        };

        ws.onopen = () => {
          if (connectTimeoutTimer) {
            clearTimeout(connectTimeoutTimer);
            connectTimeoutTimer = null;
          }
          if (this.primaryChallengeResponded) {
            return;
          }
          // The ESP32-S3 and Desktop Harness both issue a server challenge.
          // Never send an unsigned legacy HELLO fallback: the firmware correctly
          // rejects it and an attacker could otherwise use it as a control path.
          challengeGraceTimer = setTimeout(async () => {
            if (settled || this.primaryChallengeResponded || this.webSocket !== ws) {
              return;
            }
            this.lastConnectionError = "Connected, but the server did not issue an authentication challenge.";
            settle(false);
          }, 1500);
        };

        const handleRobotMessage = (event: MessageEvent<unknown> | { data: unknown }) => {
          if (this.webSocket !== ws) return;
          const data = event.data;
          if (data instanceof ArrayBuffer) {
            this.wsParser.push(new Uint8Array(data));
          } else if (ArrayBuffer.isView(data)) {
            this.wsParser.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          } else if (typeof Blob !== "undefined" && data instanceof Blob) {
            void data.arrayBuffer().then((buf) => {
              if (this.webSocket === ws) {
                this.wsParser.push(new Uint8Array(buf));
              }
            });
          }
        };
        if (typeof ws.addEventListener === "function") {
          ws.addEventListener("message", handleRobotMessage as EventListener);
        } else {
          ws.onmessage = handleRobotMessage as (event: MessageEvent<unknown>) => void;
        }

        ws.onclose = (event: CloseEvent) => {
          if (this.webSocket !== ws) return;
          if (!settled) {
            this.lastConnectionError =
              event?.reason || `WebSocket closed (code ${event?.code ?? 0})`;
            settle(false);
          } else if (this.state === "AGENTIC_ONLINE") {
            const bleAlive = Boolean(this.nativeBleConnected || this.bleServer?.connected);
            if (bleAlive) {
              this.webSocket = null;
            } else {
              const wasManual = this.manualDisconnecting;
              this.disconnect();
              if (!wasManual) {
                for (const listener of this.unexpectedCloseListeners) {
                  listener();
                }
              }
            }
          }
        };

        ws.onerror = () => {
          if (this.webSocket !== ws) return;
          if (!settled) {
            this.lastConnectionError = "WebSocket connection failed.";
            settle(false);
          }
        };
      } catch (err) {
        this.lastConnectionError =
          err instanceof Error ? err.message : "Failed to initialize WebSocket.";
        settle(false);
      }
    });
  }

  /**
   * Opens a dedicated authenticated Ed25519 WebSocket link to the PC Desktop Harness
   * Daemon (`:8788`), allowing simultaneous connection alongside ESP32-S3 (`:8443`/BLE).
   * Resolves `true` ONLY after HEARTBEAT_PONG proves server-side Ed25519 auth succeeded.
   */
  public async connectDesktopHarness(
    host: string,
    port = 8788,
    wsFactory?: (url: string) => WebSocket
  ): Promise<boolean> {
    const cleanHost = host.trim();
    if (!cleanHost || !Number.isFinite(port) || port <= 0 || port > 65535) {
      this.lastConnectionError = "Invalid Desktop Harness host or port.";
      return false;
    }
    if (typeof WebSocket === "undefined" && !wsFactory) {
      this.lastConnectionError = "WebSocket is unavailable in this runtime.";
      return false;
    }

    this.disconnectDesktopHarness();
    this.lastConnectionError = null;
    this.desktopChallengeResponded = false;
    this.desktopHarnessAuthenticated = false;
    this.desktopHarnessHost = cleanHost;
    this.desktopHarnessPort = port;
    this.desktopParser.reset();

    const wsUrl = buildSafeWebSocketUrl(cleanHost, port, "");
    if (!wsUrl) {
      this.lastConnectionError = "Unsafe Desktop Harness endpoint rejected; use a local mesh host or wss://.";
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let ws: WebSocket;

      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        this.desktopAuthWaiter = null;
        if (!ok) {
          this.disconnectDesktopHarness();
        }
        resolve(ok);
      };

      const timeoutTimer = setTimeout(() => {
        this.lastConnectionError = `Desktop Harness Ed25519 auth timed out (${wsUrl})`;
        settle(false);
      }, 5000);

      this.desktopAuthWaiter = (authenticated: boolean) => {
        settle(authenticated);
      };

      try {
        ws = wsFactory ? wsFactory(wsUrl) : new WebSocket(wsUrl);
        this.desktopSocket = ws;
        try {
          ws.binaryType = "arraybuffer";
        } catch {
          // ignore if custom mock defines read-only binaryType
        }
      } catch (err) {
        this.lastConnectionError =
          err instanceof Error ? err.message : "Failed to initialize Desktop Harness WebSocket.";
        settle(false);
        return;
      }

      const handleDesktopMessage = (event: MessageEvent<unknown> | { data: unknown }) => {
        if (this.desktopSocket !== ws) return;
        const data = event.data;
        if (data instanceof ArrayBuffer) {
          this.desktopParser.push(new Uint8Array(data));
        } else if (ArrayBuffer.isView(data)) {
          this.desktopParser.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else if (typeof Blob !== "undefined" && data instanceof Blob) {
          void data.arrayBuffer().then((buf) => {
            if (this.desktopSocket === ws) {
              this.desktopParser.push(new Uint8Array(buf));
            }
          });
        }
      };
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("message", handleDesktopMessage as EventListener);
      } else {
        ws.onmessage = handleDesktopMessage as (event: MessageEvent<unknown>) => void;
      }

      ws.onclose = (event: CloseEvent) => {
        if (this.desktopSocket !== ws) return;
        if (!settled) {
          this.lastConnectionError =
            event?.reason || `Desktop Harness closed (code ${event?.code ?? 0})`;
          settle(false);
        } else {
          this.teardownDesktopHarnessState();
        }
      };

      ws.onerror = () => {
        if (this.desktopSocket !== ws) return;
        if (!settled) {
          this.lastConnectionError = `Desktop Harness WebSocket error (${wsUrl})`;
          settle(false);
        }
      };
    });
  }

  private teardownDesktopHarnessState(): void {
    const wasAuth = this.desktopHarnessAuthenticated;
    if (this.desktopHeartbeatInterval) {
      clearInterval(this.desktopHeartbeatInterval);
      this.desktopHeartbeatInterval = null;
    }
    this.desktopHarnessAuthenticated = false;
    this.desktopChallengeResponded = false;
    this.desktopPingMs = 0;
    this.desktopSocket = null;
    this.desktopParser.reset();

    for (const [callId, resolvePending] of this.pendingDesktopRpcs.entries()) {
      this.pendingDesktopRpcs.delete(callId);
      resolvePending({
        callId,
        success: false,
        result: {},
        error: "Desktop Harness WebSocket disconnected.",
      });
    }
    if (wasAuth) {
      this.notifyDesktopState(false, this.desktopHarnessHost);
    }
  }

  private readSavedHost(key: string): string | null {
    try {
      const val = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
      return val && val.trim().length > 0 ? val.trim() : null;
    } catch {
      return null;
    }
  }

  private writeSavedHost(key: string, value: string): void {
    try {
      if (typeof localStorage !== "undefined" && value.trim()) {
        localStorage.setItem(key, value.trim());
      }
    } catch {
      // Ignore storage failures
    }
  }

  /**
   * Automatically discovers and connects to ESP32 Robot (:8443) and PC Desktop Harness (:8788)
   * on the local Wi-Fi mesh using saved hosts, mDNS/NSD, and LAN subnet discovery.
   */
  public async autoDiscoverAndConnectMesh(opts?: {
    preferredRobotHost?: string | undefined;
    preferredRobotPort?: number | undefined;
    preferredDesktopHost?: string | undefined;
    preferredDesktopPort?: number | undefined;
    probe?: ((
      knownHosts: string[]
    ) => Promise<Array<{ role: "desktop" | "robot"; host: string; port: number; wsPort?: number }>>) | undefined;
    wsFactory?: ((url: string) => WebSocket) | undefined;
  }): Promise<{
    robotConnected: boolean;
    desktopConnected: boolean;
    robotHost: string | null;
    desktopHost: string | null;
  }> {
    if (this.meshDiscoveryInFlight) {
      return this.meshDiscoveryInFlight;
    }

    const run = async () => {
      const savedRobot = this.readSavedHost("petbot_saved_robot_host");
      const savedDesktop = this.readSavedHost("petbot_saved_desktop_host");
      const savedDesktopPortRaw = this.readSavedHost("petbot_saved_desktop_port");
      const savedDesktopPort = savedDesktopPortRaw ? Number(savedDesktopPortRaw) : 8788;

      const isDesktopWeb = !mobilePartnerBridge.isNative();
      const locHostRaw =
        isDesktopWeb && typeof window !== "undefined" ? window.location?.hostname : undefined;

      const knownHosts = Array.from(
        new Set(
          [
            opts?.preferredRobotHost,
            opts?.preferredDesktopHost,
            locHostRaw,
            savedRobot,
            savedDesktop,
            this.currentHostIp,
            this.desktopHarnessHost,
          ]
            .map((h) => (h || "").trim())
            .filter(Boolean)
        )
      );

      let discovered: Array<{ role: "desktop" | "robot"; host: string; port: number; wsPort?: number }> = [];
      try {
        const probeFn = opts?.probe ?? this.meshDiscoveryProbeFn;
        if (probeFn) {
          discovered = await probeFn(knownHosts);
        } else {
          const cap =
            typeof window !== "undefined"
              ? (window as unknown as {
                  Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, any> };
                }).Capacitor
              : undefined;
          const plugin = cap?.isPluginAvailable?.("PetBotMobileHarness")
            ? cap.Plugins?.PetBotMobileHarness
            : null;
          if (plugin?.discoverMeshNodes) {
            const res = await plugin.discoverMeshNodes({ knownHosts, timeoutMs: 2000 });
            if (Array.isArray(res?.nodes)) {
              discovered = res.nodes;
            }
          }
        }
      } catch {
        discovered = [];
      }

      if (!this.isDesktopHarnessConnected()) {
        const desktopCandidates: Array<{ host: string; port: number }> = [];
        const seenDesktop = new Set<string>();
        const pushDesktop = (host?: string | null, port = 8788) => {
          const clean = (host || "").trim();
          if (!clean) return;
          const validPort = Number.isFinite(port) && port > 0 ? port : 8788;
          const key = `${clean}:${validPort}`;
          if (!seenDesktop.has(key)) {
            seenDesktop.add(key);
            desktopCandidates.push({ host: clean, port: validPort });
          }
        };

        for (const node of discovered) {
          if (node.role === "desktop") {
            pushDesktop(node.host, node.wsPort ?? node.port ?? 8788);
          }
        }
        pushDesktop(opts?.preferredDesktopHost, opts?.preferredDesktopPort ?? 8788);
        if (isDesktopWeb && locHostRaw) {
          const locHost = locHostRaw.trim();
          if (locHost) {
            pushDesktop(locHost, 8788);
            if (locHost === "localhost") {
              pushDesktop("127.0.0.1", 8788);
            } else if (locHost === "127.0.0.1") {
              pushDesktop("localhost", 8788);
            }
          }
        }
        pushDesktop(savedDesktop, savedDesktopPort || 8788);

        for (const cand of desktopCandidates) {
          const ok = await this.connectDesktopHarness(cand.host, cand.port, opts?.wsFactory);
          if (ok) {
            this.writeSavedHost("petbot_saved_desktop_host", cand.host);
            this.writeSavedHost("petbot_saved_desktop_port", String(cand.port));
            break;
          }
        }
      }

      if (!this.isConnected() && !this.isSimulatorMode) {
        const robotCandidates: Array<{ host: string; port: number }> = [];
        const seenRobot = new Set<string>();
        const pushRobot = (host?: string | null, port: number = DEFAULT_WS_PORT) => {
          const clean = (host || "").trim();
          if (!clean) return;
          const validPort = Number.isFinite(port) && port > 0 ? port : DEFAULT_WS_PORT;
          const key = `${clean}:${validPort}`;
          if (!seenRobot.has(key)) {
            seenRobot.add(key);
            robotCandidates.push({ host: clean, port: validPort });
          }
        };

        for (const node of discovered) {
          if (node.role === "robot") {
            pushRobot(node.host, node.wsPort ?? node.port ?? DEFAULT_WS_PORT);
          }
        }
        pushRobot(savedRobot, opts?.preferredRobotPort ?? DEFAULT_WS_PORT);
        if (opts?.preferredRobotHost && opts.preferredRobotHost !== "petbot.local") {
          pushRobot(opts.preferredRobotHost, opts?.preferredRobotPort ?? DEFAULT_WS_PORT);
        }

        for (const cand of robotCandidates) {
          const ok = await this.connectWebSocket(cand.host, cand.port, opts?.wsFactory);
          if (ok) {
            this.writeSavedHost("petbot_saved_robot_host", cand.host);
            break;
          }
        }
      }

      if (this.currentHostIp && this.isConnected()) {
        this.writeSavedHost("petbot_saved_robot_host", this.currentHostIp);
      }

      return {
        robotConnected: this.isConnected(),
        desktopConnected: this.isDesktopHarnessConnected(),
        robotHost: this.currentHostIp,
        desktopHost: this.desktopHarnessHost,
      };
    };

    this.meshDiscoveryInFlight = run().finally(() => {
      this.meshDiscoveryInFlight = null;
    });
    return this.meshDiscoveryInFlight;
  }

  public disconnectDesktopHarness(): void {
    const ws = this.desktopSocket;
    const waiter = this.desktopAuthWaiter;
    this.desktopAuthWaiter = null;
    this.teardownDesktopHarnessState();
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (waiter) {
      waiter(false);
    }
  }

  /**
   * Boots the offline loopback simulator for instant previewing without hardware.
   */
  public bootSimulator(): void {
    this.disconnect();
    this.isSimulatorMode = true;
    this.setState("OFFLINE_SIMULATOR");

    this.telemetry = {
      batteryPct: 96,
      rssi: -42,
      mode: RobotMode.AGENTIC_CONNECTED,
      activeWidgetId: "widget-pet-face-00",
      sdUsedBytes: 4294967296, // 4 GB
      sdTotalBytes: 32000000000, // 32 GB
      pingMs: 1,
      petMood: EmotionId.IDLE,
      isCharging: false,
    };
    this.notifyTelemetry();
    this.startHeartbeatTimer();
  }

  public disconnect(): void {
    this.manualDisconnecting = true;
    try {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    if (this.simulatorPingTimer) {
      clearTimeout(this.simulatorPingTimer);
      this.simulatorPingTimer = null;
    }

    if (this.webSocket) {
      try {
        this.webSocket.close();
      } catch {
        // ignore
      }
      this.webSocket = null;
    }

    if (this.bleDevice && this.bleDisconnectListener) {
      this.bleDevice.removeEventListener("gattserverdisconnected", this.bleDisconnectListener);
      this.bleDisconnectListener = null;
    }
    if (this.txCharacteristic && this.bleTxValueListener) {
      this.txCharacteristic.removeEventListener("characteristicvaluechanged", this.bleTxValueListener);
      this.bleTxValueListener = null;
    }

    if (this.bleServer && this.bleServer.connected) {
      try {
        this.bleServer.disconnect();
      } catch {
        // ignore
      }
    }
    this.bleServer = null;

    this.nativeBleConnected = false;
    this.robotFirmwareVersion = null;
    if (this.nativeBlePlugin) {
      try {
        if (this.nativeBleRxListener?.remove) void this.nativeBleRxListener.remove().catch(() => {});
        if (this.nativeBleDiscListener?.remove) void this.nativeBleDiscListener.remove().catch(() => {});
        void this.nativeBlePlugin.disconnectBle?.();
      } catch {
        // ignore
      }
      this.nativeBlePlugin = null;
      this.nativeBleRxListener = null;
      this.nativeBleDiscListener = null;
      this.nativeWriteChain = Promise.resolve(true);
    }

    this.bleDevice = null;
    this.rxCharacteristic = null;
    this.txCharacteristic = null;
    this.webBleWriteChain = Promise.resolve(true);
    this.isSimulatorMode = false;
    this.primaryChallengeResponded = false;
    this.primaryChallengeSeenCallback = null;
    const authWaiter = this.primaryAuthWaiter;
    this.primaryAuthWaiter = null;
    if (authWaiter) {
      authWaiter(false);
    }
    this.uplinkAudioChunks = [];
    this.uplinkTotalBytes = 0;
    this.uplinkLastChunkMs = 0;
    this.speechAbortRequested = true;
    void this.stopMobileUdpVoiceListener();
    this.simulatorVaultFiles.clear();
    this.bleParser.reset();
    this.wsParser.reset();

    this.telemetry = {
      batteryPct: 0,
      rssi: 0,
      mode: RobotMode.NORMAL_OFFLINE,
      activeWidgetId: this.telemetry.activeWidgetId,
      sdUsedBytes: 0,
      sdTotalBytes: 0,
      pingMs: 0,
      petMood: EmotionId.IDLE,
      isCharging: false,
    };
    this.notifyTelemetry();

    this.setState("SEARCHING");
    } finally {
      this.manualDisconnecting = false;
    }
  }

  // --- Handshake & Protocol Pipeline ---

  private async performHandshakeAndUpgrade(): Promise<boolean> {
    const identity = getOrCreateCompanionIdentity();
    // 1. Send HELLO_HANDSHAKE
    const handshake: HelloHandshake = {
      deviceId: identity.deviceId,
      firmwareVersion: "1.0.0-companion",
      psramFreeBytes: 0,
      sdCardCapacityBytes: 0,
      sdCardFreeBytes: 0,
      ed25519PublicKeyHex: identity.publicKeyHex,
      capabilities: [
        "COMPANION_APP",
        "MOBILE_HARNESS",
        "COMPANION_STUDIO",
        "TOUCH_2FA",
        "SD_VAULT_DOCK",
      ],
    };
    const handshakeBytes = encodeControlPayload(HelloHandshakeSchema, handshake);
    if (!(await this.sendRawFrame(FrameType.HELLO_HANDSHAKE, handshakeBytes, FLAG_ACK_REQUIRED))) {
      return false;
    }

    // Give BLE GATT a short breather so firmware processes HELLO_HANDSHAKE & emits notify cleanly
    const isBleOnly = !this.webSocket && !this.isSimulatorMode && Boolean(this.rxCharacteristic || this.nativeBleConnected);
    if (isBleOnly) {
      await new Promise((r) => setTimeout(r, 60));
    }

    // 2. Transition Robot to AGENTIC_CONNECTED
    const transition = {
      targetMode: RobotMode.AGENTIC_CONNECTED,
      companionHost: "companion.local",
      companionPort: 5173,
      transitionReason: "Companion app active session initialized",
    };
    const transitionBytes = encodeControlPayload(ModeTransitionSchema, transition);
    if (!(await this.sendRawFrame(FrameType.MODE_TRANSITION, transitionBytes, FLAG_ACK_REQUIRED))) {
      return false;
    }

    this.setState("AGENTIC_ONLINE");
    this.startHeartbeatTimer();
    return true;
  }

  private async buildSignedHandshakeAndPing(
    srvHello: HelloHandshake
  ): Promise<{ handshakeBytes: Uint8Array; pingBytes: Uint8Array }> {
    const nonce = srvHello.authChallengeNonce ?? "";
    const identity = getOrCreateCompanionIdentity();
    const authSignatureHex = await signHandshakeChallenge(
      srvHello.deviceId,
      nonce,
      identity.deviceId,
      identity.publicKeyHex,
      identity.privateSeedHex
    );
    const reply: HelloHandshake = {
      deviceId: identity.deviceId,
      firmwareVersion: "1.0.0-companion",
      psramFreeBytes: 0,
      sdCardCapacityBytes: 0,
      sdCardFreeBytes: 0,
      ed25519PublicKeyHex: identity.publicKeyHex,
      capabilities: ["COMPANION_APP", "MOBILE_HARNESS", "COMPANION_STUDIO"],
      authChallengeNonce: nonce,
      authSignatureHex,
    };
    const handshakeBytes = encodeControlPayload(HelloHandshakeSchema, reply);
    const pingBytes = encodeControlPayload(HeartbeatPayloadSchema, {
      timestampUs: Math.round(performance.now() * 1000),
      batteryPercent: this.telemetry.batteryPct,
      wifiRssi: this.telemetry.rssi,
    });
    return { handshakeBytes, pingBytes };
  }

  private async respondToPrimaryChallenge(srvHello: HelloHandshake): Promise<void> {
    if (!srvHello.authChallengeNonce) return;
    const { handshakeBytes, pingBytes } = await this.buildSignedHandshakeAndPing(srvHello);
    if (!(await this.sendRawFrame(FrameType.HELLO_HANDSHAKE, handshakeBytes, FLAG_ACK_REQUIRED))) {
      throw new Error("Authenticated HELLO could not be sent to the robot.");
    }
    this.lastPingSentTimestamp = performance.now();
    if (!(await this.sendRawFrame(FrameType.HEARTBEAT_PING, pingBytes, FLAG_PRIORITY_REALTIME))) {
      throw new Error("Authentication heartbeat could not be sent to the robot.");
    }

    // A firmware server unlocks control only after the challenge proof and
    // heartbeat round-trip. Queue the requested mode after those frames so it
    // can never be applied by an unauthenticated peer.
    const transitionBytes = encodeControlPayload(ModeTransitionSchema, {
      targetMode: RobotMode.AGENTIC_CONNECTED,
      companionHost: this.currentHostIp || "companion.local",
      companionPort: DEFAULT_WS_PORT,
      transitionReason: "Authenticated companion session initialized",
    });
    if (!(await this.sendRawFrame(FrameType.MODE_TRANSITION, transitionBytes, FLAG_ACK_REQUIRED))) {
      throw new Error("Authenticated mode transition could not be sent to the robot.");
    }
  }

  private async respondToDesktopChallenge(srvHello: HelloHandshake): Promise<void> {
    if (!srvHello.authChallengeNonce) return;
    const { handshakeBytes, pingBytes } = await this.buildSignedHandshakeAndPing(srvHello);
    await this.sendDesktopRawFrame(FrameType.HELLO_HANDSHAKE, handshakeBytes, FLAG_ACK_REQUIRED);
    this.desktopLastPingSentTimestamp = performance.now();
    await this.sendDesktopRawFrame(FrameType.HEARTBEAT_PING, pingBytes, FLAG_PRIORITY_REALTIME);
  }

  private startDesktopHeartbeatTimer(): void {
    if (this.desktopHeartbeatInterval) clearInterval(this.desktopHeartbeatInterval);
    this.desktopHeartbeatInterval = setInterval(async () => {
      if (!this.isDesktopHarnessConnected()) {
        return;
      }
      this.desktopLastPingSentTimestamp = performance.now();
      const pingBytes = encodeControlPayload(HeartbeatPayloadSchema, {
        timestampUs: Math.round(performance.now() * 1000),
        batteryPercent: this.telemetry.batteryPct,
        wifiRssi: this.telemetry.rssi,
      });
      await this.sendDesktopRawFrame(FrameType.HEARTBEAT_PING, pingBytes, FLAG_PRIORITY_REALTIME);
    }, 5000);
  }

  private startHeartbeatTimer(): void {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);

    this.heartbeatInterval = setInterval(async () => {
      if (this.state !== "AGENTIC_ONLINE" && this.state !== "OFFLINE_SIMULATOR") {
        return;
      }

      this.lastPingSentTimestamp = performance.now();

      if (this.isSimulatorMode) {
        // Simulated zero-jitter latency (1-3 ms)
        this.simulatorPingTimer = setTimeout(() => {
          const latency = Math.max(1, Math.round(performance.now() - this.lastPingSentTimestamp));
          this.telemetry.pingMs = latency;
          this.notifyTelemetry();
        }, 2);
        return;
      }

      const pingPayload = {
        timestampUs: Math.round(performance.now() * 1000),
        batteryPercent: this.telemetry.batteryPct,
        wifiRssi: this.telemetry.rssi,
      };
      const pingBytes = encodeControlPayload(HeartbeatPayloadSchema, pingPayload);
      await this.sendRawFrame(FrameType.HEARTBEAT_PING, pingBytes, FLAG_PRIORITY_REALTIME);
    }, 3000);
  }

  // --- Inbound Frame Dispatcher ---

  private handleInboundFrame(frame: DecodedFrame): void {
    switch (frame.header.frameType) {
      case FrameType.HELLO_HANDSHAKE: {
        try {
          const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
          this.robotFirmwareVersion = srvHello.firmwareVersion || this.robotFirmwareVersion;
          if (srvHello.sdCardCapacityBytes > 0) {
            this.telemetry.sdTotalBytes = srvHello.sdCardCapacityBytes;
            this.telemetry.sdUsedBytes = Math.max(0, srvHello.sdCardCapacityBytes - srvHello.sdCardFreeBytes);
          }
          if (typeof srvHello.batteryPercent === "number") {
            this.telemetry.batteryPct = srvHello.batteryPercent;
          }
          if (typeof srvHello.isCharging === "boolean") {
            this.telemetry.isCharging = srvHello.isCharging;
          }
          this.notifyTelemetry();
          if (
            typeof srvHello.wifiIp === "string" &&
            srvHello.wifiIp &&
            srvHello.wifiIp !== "0.0.0.0"
          ) {
            this.currentHostIp = srvHello.wifiIp;
            this.writeSavedHost("petbot_saved_robot_host", srvHello.wifiIp);
            if (!this.webSocket) {
              void this.trySilentWsUpgradeFromBle(
                srvHello.wifiIp,
                srvHello.wsPort ?? DEFAULT_WS_PORT
              );
            } else if (!this.hostMicOnly) {
              void this.startMobileUdpVoiceListener(undefined, this.preferredVoiceHostLock);
            }
          }
          if (srvHello.authChallengeNonce && !this.primaryChallengeResponded) {
            this.primaryChallengeResponded = true;
            this.primaryChallengeSeenCallback?.();
            void this.respondToPrimaryChallenge(srvHello).catch((err: unknown) => {
              this.lastConnectionError =
                err instanceof Error ? err.message : "Authenticated robot handshake failed.";
              const waiter = this.primaryAuthWaiter;
              this.primaryAuthWaiter = null;
              waiter?.(false);
            });
          }
        } catch (err) {
          console.error("Failed to decode HELLO_HANDSHAKE:", err);
        }
        break;
      }

      case FrameType.HEARTBEAT_PING: {
        // Reply back to the robot on the active robot transport (BLE/WS), never to the desktop socket.
        const pongBytes = encodeControlPayload(HeartbeatPayloadSchema, {
          timestampUs: Math.round(performance.now() * 1000),
          batteryPercent: this.telemetry.batteryPct,
          wifiRssi: this.telemetry.rssi,
        });
        void this.sendRawFrame(
          FrameType.HEARTBEAT_PONG,
          pongBytes,
          FLAG_PRIORITY_REALTIME
        );
        break;
      }

      case FrameType.HEARTBEAT_PONG: {
        const rtt = Math.max(1, Math.round(performance.now() - this.lastPingSentTimestamp));
        this.telemetry.pingMs = rtt;
        if (frame.payload.byteLength >= 4) {
          try {
            const pong = decodeControlPayload(HeartbeatPayloadSchema, frame.payload);
            this.telemetry.batteryPct = pong.batteryPercent;
            this.telemetry.rssi = pong.wifiRssi;
          } catch {
            // Heartbeat pong without extended payload
          }
        }
        if (this.primaryAuthWaiter) {
          const waiter = this.primaryAuthWaiter;
          this.primaryAuthWaiter = null;
          this.setState("AGENTIC_ONLINE");
          this.startHeartbeatTimer();
          waiter(true);
        }
        this.notifyTelemetry();
        break;
      }

      case FrameType.TOUCH_2FA_CHALLENGE: {
        try {
          const challenge = decodeControlPayload(Touch2FaChallengeSchema, frame.payload);
          this.activeTouchChallenges.set(challenge.challengeId, { challenge, source: "robot" });
          for (const listener of this.touch2FaChallengeListeners) {
            listener(challenge);
          }
        } catch (err) {
          console.error("Failed to decode Touch 2FA Challenge:", err);
        }
        break;
      }

      case FrameType.SD_VAULT_ACK: {
        try {
          const ack = decodeSdVaultAck(frame.payload);
          for (const listener of this.sdVaultAckListeners) {
            listener(ack);
          }
        } catch (err) {
          console.error("Failed to decode SD Vault Ack:", err);
        }
        break;
      }

      case FrameType.SD_VAULT_CHUNK: {
        try {
          const chunk = decodeSdVaultChunk(frame.payload);
          for (const listener of this.sdVaultChunkListeners) {
            listener(chunk);
          }
        } catch (err) {
          console.error("Failed to decode SD Vault Chunk:", err);
        }
        break;
      }

      case FrameType.SD_VAULT_LIST_RES: {
        try {
          const list = decodeControlPayload(SdVaultListResSchema, frame.payload);
          for (const listener of this.sdVaultListListeners) {
            listener(list);
          }
        } catch (err) {
          console.error("Failed to decode SD Vault List Res:", err);
        }
        break;
      }

      case FrameType.HARNESS_RPC_REQ: {
        try {
          const rpcReq = decodeControlPayload(HarnessRpcReqSchema, frame.payload);
          const ctx: HarnessRpcContext = {
            source: "robot",
            reply: (res) => this.sendHarnessRpcResponse(res),
          };
          for (const listener of this.harnessRpcReqListeners) {
            listener(rpcReq, ctx);
          }
        } catch (err) {
          console.error("Failed to decode Harness RPC Req:", err);
        }
        break;
      }

      case FrameType.HARNESS_RPC_RES: {
        try {
          const rpcRes = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          for (const listener of this.harnessRpcResListeners) {
            listener(rpcRes);
          }
        } catch (err) {
          console.error("Failed to decode Harness RPC Res:", err);
        }
        break;
      }

      case FrameType.OTA_UPDATE_ACK: {
        try {
          const ack = decodeOtaUpdateAck(frame.payload);
          for (const listener of this.otaAckListeners) {
            listener(ack);
          }
        } catch (err) {
          console.error("Failed to decode OTA Update Ack:", err);
        }
        break;
      }

      case FrameType.AUDIO_UPLINK_FRAME: {
        try {
          const now = Date.now();
          if (this.uplinkLastChunkMs > 0 && now - this.uplinkLastChunkMs > 12000) {
            this.uplinkAudioChunks = [];
            this.uplinkTotalBytes = 0;
          }
          const uplink = decodeAudioUplinkFrame(frame.payload);
          if (uplink.audioData.byteLength > 0) {
            this.uplinkLastChunkMs = now;
            if (this.uplinkTotalBytes + uplink.audioData.byteLength <= 192000) {
              this.uplinkAudioChunks.push(new Uint8Array(uplink.audioData));
              this.uplinkTotalBytes += uplink.audioData.byteLength;
            }
          } else if (!uplink.header.vadActive && this.uplinkTotalBytes > 0) {
            const pcm = new Uint8Array(this.uplinkTotalBytes);
            let offset = 0;
            for (const c of this.uplinkAudioChunks) {
              pcm.set(c, offset);
              offset += c.byteLength;
            }
            this.uplinkAudioChunks = [];
            this.uplinkTotalBytes = 0;
            this.uplinkLastChunkMs = 0;
            const wav = pcm16ToWavBytes(pcm, 16000);
            for (const listener of this.voiceUtteranceListeners) {
              listener(wav, pcm, "ws_ptt");
            }
          }
        } catch (err) {
          console.error("Failed to decode Audio Uplink Frame:", err);
        }
        break;
      }

      default:
        break;
    }
  }

  private handleDesktopInboundFrame(frame: DecodedFrame): void {
    switch (frame.header.frameType) {
      case FrameType.HELLO_HANDSHAKE: {
        try {
          const srvHello = decodeControlPayload(HelloHandshakeSchema, frame.payload);
          if (srvHello.authChallengeNonce && !this.desktopChallengeResponded) {
            this.desktopChallengeResponded = true;
            void this.respondToDesktopChallenge(srvHello);
          }
        } catch (err) {
          console.error("Failed to decode Desktop Harness HELLO_HANDSHAKE:", err);
        }
        break;
      }

      case FrameType.HEARTBEAT_PING: {
        // Respond strictly over the desktop WebSocket and never pollute robot telemetry with PC metrics
        const pongBytes = encodeControlPayload(HeartbeatPayloadSchema, {
          timestampUs: Math.round(performance.now() * 1000),
          batteryPercent: 100,
          wifiRssi: 0,
        });
        void this.sendDesktopRawFrame(
          FrameType.HEARTBEAT_PONG,
          pongBytes,
          FLAG_PRIORITY_REALTIME
        );
        break;
      }

      case FrameType.HEARTBEAT_PONG: {
        if (this.desktopLastPingSentTimestamp > 0) {
          this.desktopPingMs = Math.max(
            1,
            Math.round(performance.now() - this.desktopLastPingSentTimestamp)
          );
        }
        if (!this.desktopHarnessAuthenticated) {
          this.desktopHarnessAuthenticated = true;
          this.startDesktopHeartbeatTimer();
          this.notifyDesktopState(true, this.desktopHarnessHost);
          if (this.desktopAuthWaiter) {
            const waiter = this.desktopAuthWaiter;
            this.desktopAuthWaiter = null;
            waiter(true);
          }
        }
        break;
      }

      case FrameType.TOUCH_2FA_CHALLENGE: {
        try {
          const challenge = decodeControlPayload(Touch2FaChallengeSchema, frame.payload);
          this.activeTouchChallenges.set(challenge.challengeId, { challenge, source: "desktop" });
          for (const listener of this.touch2FaChallengeListeners) {
            listener(challenge);
          }
        } catch (err) {
          console.error("Failed to decode Desktop Harness Touch 2FA Challenge:", err);
        }
        break;
      }

      case FrameType.HARNESS_RPC_REQ: {
        try {
          const rpcReq = decodeControlPayload(HarnessRpcReqSchema, frame.payload);
          const ctx: HarnessRpcContext = {
            source: "desktop_harness",
            reply: (res) => this.sendDesktopHarnessRpcResponse(res),
          };
          for (const listener of this.desktopHarnessRpcReqListeners) {
            listener(rpcReq, ctx);
          }
          // Do not also fan out to robot harnessRpcReqListeners; store handler routes non-telemetry RPCs once.
          if (this.desktopHarnessRpcReqListeners.size === 0) {
            for (const listener of this.harnessRpcReqListeners) {
              listener(rpcReq, ctx);
            }
          }
        } catch (err) {
          console.error("Failed to decode Desktop Harness RPC Req:", err);
        }
        break;
      }

      case FrameType.HARNESS_RPC_RES: {
        try {
          const rpcRes = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          const pending = this.pendingDesktopRpcs.get(rpcRes.callId);
          if (pending) {
            this.pendingDesktopRpcs.delete(rpcRes.callId);
            pending(rpcRes);
          }
          for (const listener of this.desktopHarnessRpcResListeners) {
            listener(rpcRes);
          }
        } catch (err) {
          console.error("Failed to decode Desktop Harness RPC Res:", err);
        }
        break;
      }

      default:
        break;
    }
  }

  // --- High-Level Consumer Actions ---

  /**
   * Deploys a compiled declarative widget package to the robot's PSRAM/SD.
   */
  public async deployWidget(widget: WidgetPackage): Promise<boolean> {
    const bytecode = compileWidgetToBytecode(widget);
    const success = await this.sendRawFrame(
      FrameType.WIDGET_DEPLOY,
      bytecode,
      FLAG_ACK_REQUIRED | FLAG_PRIORITY_REALTIME
    );

    if (this.isSimulatorMode) {
      this.telemetry.activeWidgetId = widget.manifest.id;
      this.notifyTelemetry();
    }
    return success;
  }

  /**
   * Switches a built-in native firmware page cleanly via navigate_widget RPC
   * without downgrading native C++ vector rendering to generic bytecode containers.
   */
  public async syncNativeWidgetSelection(
    widgetId: string,
    pageId: string,
    extraParams: Record<string, unknown> = {}
  ): Promise<boolean> {
    if (this.isSimulatorMode) {
      this.telemetry.activeWidgetId = widgetId;
      this.notifyTelemetry();
      return true;
    }
    if (!this.isConnected()) {
      return false;
    }
    return await this.sendHarnessRpcRequest({
      callId: `nav_${Date.now()}`,
      method: "navigate_widget",
      params: {
        pageId,
        widgetId,
        ...extraParams,
      },
    });
  }

  /**
   * Sends user decision for an incoming Touch 2FA challenge.
   */
  public async respondToTouch2Fa(challengeId: string, approved: boolean): Promise<void> {
    const entry = this.activeTouchChallenges.get(challengeId);
    this.activeTouchChallenges.delete(challengeId);
    const touchTimestampMs = Date.now();
    const decision = approved ? "APPROVED_SINGLE_TAP" : "DENIED_LONG_PRESS";
    const nonce = entry?.challenge.nonce ?? "";
    const msg = `${challengeId}|${nonce}|${decision}|${touchTimestampMs}`;
    const identity = getOrCreateCompanionIdentity();
    const signatureHex = bytesToHex(
      ed25519Sign(msg, hexToBytes(identity.privateSeedHex))
    );

    const response: Touch2FaResponse = {
      challengeId,
      decision,
      touchTimestampMs,
      signatureHex,
    };
    const payload = encodeControlPayload(Touch2FaResponseSchema, response);
    if (entry?.source === "desktop" && this.isDesktopHarnessConnected()) {
      await this.sendDesktopRawFrame(FrameType.TOUCH_2FA_RESPONSE, payload, FLAG_PRIORITY_REALTIME);
      return;
    }
    await this.sendRawFrame(FrameType.TOUCH_2FA_RESPONSE, payload, FLAG_PRIORITY_REALTIME);
  }

  /**
   * Requests a mode transition on the robot (Offline Standalone vs Agentic Connected).
   */
  public async requestModeTransition(
    targetMode: RobotMode,
    reason = "User Companion UI toggle"
  ): Promise<boolean> {
    const payload = encodeControlPayload(ModeTransitionSchema, {
      targetMode,
      companionHost: "127.0.0.1",
      companionPort: DEFAULT_WS_PORT,
      transitionReason: reason,
    });
    const success = await this.sendRawFrame(FrameType.MODE_TRANSITION, payload, FLAG_ACK_REQUIRED);
    if (this.isSimulatorMode) {
      this.telemetry.mode = targetMode;
      this.notifyTelemetry();
    }
    return success;
  }

  /**
   * Validates whether a string looks like a non-mock three-segment Gateway JWT.
   */
  public static isValidGatewayJwt(token: string | null | undefined): boolean {
    if (!token) return false;
    const trimmed = token.trim();
    if (trimmed.length < 10 || trimmed.toLowerCase().startsWith("mock-")) {
      return false;
    }
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed);
  }

  /**
   * Syncs a signed Gateway JWT subscription entitlement to unlock real-time Voice AI.
   * Refuses to fabricate mock JWT strings; in local simulator mode succeeds as a
   * local development session unless a real token is provided.
   */
  public async syncSubscriptionEntitlement(
    tier: "FREE" | "PRO" | "ULTRA_AI",
    personas?: string[],
    authToken?: string | null
  ): Promise<boolean> {
    const token = (authToken ?? this.gatewayAuthToken ?? "").trim();
    const hasRealJwt = RobotConnectionManager.isValidGatewayJwt(token);

    if (!hasRealJwt) {
      if (this.isSimulatorMode) {
        return true;
      }
      this.lastConnectionError =
        "A signed Gateway JWT is required to sync subscription entitlement to hardware.";
      return false;
    }

    const entitlement: SubscriptionEntitlementSync = {
      jwtToken: token,
      tier,
      expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400,
      enabledPersonas: personas ?? [
        "Nova - Cheerful Cyber Pet",
        "Atlas - Calm Deep-Work Coach",
        "Pixel - Playful Sidekick",
      ],
    };
    const payload = encodeControlPayload(SubscriptionEntitlementSyncSchema, entitlement);
    return await this.sendRawFrame(
      FrameType.SUBSCRIPTION_ENTITLEMENT_SYNC,
      payload,
      FLAG_ACK_REQUIRED | FLAG_PRIORITY_REALTIME
    );
  }

  /**
   * Immediately aborts active audio downlink streaming and sends an interrupt
   * signal to ESP32 over both WS/BLE RPC and native LAN UDP ('LBST') when available.
   */
  public async interruptPlayback(enterListening = true): Promise<boolean> {
    this.speechAbortRequested = true;
    const capPlugin = this.getCapacitorHarnessPlugin();
    if (capPlugin && typeof capPlugin.sendUdpInterrupt === "function") {
      try {
        await capPlugin.sendUdpInterrupt({
          enterListening,
          ...(this.currentHostIp ? { esp32Ip: this.currentHostIp } : {}),
        });
      } catch {
        // fallback cleanly to Harness RPC
      }
    }
    return await this.sendHarnessRpcRequest({
      callId: `intr_${Date.now()}`,
      method: "voice.interrupt",
      params: { enterListening },
    });
  }

  private getCapacitorHarnessPlugin(): any {
    if (typeof window === "undefined") return null;
    const cap = (window as unknown as {
      Capacitor?: { isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, any> };
    }).Capacitor;
    return cap?.isPluginAvailable?.("PetBotMobileHarness")
      ? cap.Plugins?.PetBotMobileHarness ?? null
      : null;
  }

  /**
   * Silently upgrades an active BLE session to LAN WebSocket + UDP voice when ESP32's Wi-Fi IP
   * becomes known, without dropping the active session or resetting state to SEARCHING.
   */
  public async trySilentWsUpgradeFromBle(
    host: string,
    port: number = DEFAULT_WS_PORT
  ): Promise<boolean> {
    if (
      this.silentWsUpgradeInFlight ||
      !host ||
      host === "0.0.0.0" ||
      this.webSocket?.readyState === (typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1)
    ) {
      return false;
    }
    this.silentWsUpgradeInFlight = true;
    try {
      const ok = await this.connectWebSocket(host, port);
      if (ok) {
        this.currentHostIp = host;
        this.writeSavedHost("petbot_saved_robot_host", host);
        if (!this.hostMicOnly) {
          void this.startMobileUdpVoiceListener(undefined, this.preferredVoiceHostLock);
        }
      }
      return ok;
    } finally {
      this.silentWsUpgradeInFlight = false;
    }
  }

  public async startMobileUdpVoiceListener(
    onBargeIn?: () => void,
    lockHost?: boolean
  ): Promise<boolean> {
    if (lockHost !== undefined) {
      this.preferredVoiceHostLock = lockHost;
    }
    const effectiveLockHost = lockHost ?? this.preferredVoiceHostLock;
    if (onBargeIn) {
      this.onUdpBargeInCallback = onBargeIn;
    }
    const plugin = this.getCapacitorHarnessPlugin();
    if (!plugin || typeof plugin.startUdpVoiceListener !== "function") {
      return false;
    }

    const startImpl = async (): Promise<boolean> => {
      try {
        if (!this.nativeUdpListenersAttached && typeof plugin.addListener === "function") {
          this.nativeUdpListenersAttached = true;
          const uttSub = await plugin.addListener("udpVoiceUtterance", (evt: any) => {
            if (evt?.esp32Ip && typeof evt.esp32Ip === "string") {
              this.currentHostIp = evt.esp32Ip;
            }
            if (typeof evt?.base64Pcm === "string" && evt.base64Pcm.length > 0) {
              const pcmArr = decodeBase64ToBytes(evt.base64Pcm);
              const wavArr =
                typeof evt?.base64Wav === "string" && evt.base64Wav.length > 0
                  ? decodeBase64ToBytes(evt.base64Wav)
                  : encodePcm16ToWavBytes(pcmArr, 16000);
              for (const listener of this.voiceUtteranceListeners) {
                listener(wavArr, pcmArr, "udp", {
                  isWakeSnapshot: Boolean(evt?.isWakeSnapshot),
                });
              }
            }
          });
          const bargeSub = await plugin.addListener("udpBargeIn", () => {
            this.speechAbortRequested = true;
            this.onUdpBargeInCallback?.();
          });
          const cmdEndSub = await plugin.addListener("udpCommandEnded", (evt: any) => {
            const reason = String(evt?.reason || "timeout");
            for (const listener of this.udpCommandEndedListeners) {
              listener(reason);
            }
          });
          this.nativeUdpListeners.push(uttSub, bargeSub, cmdEndSub);
        }
        const res = await plugin.startUdpVoiceListener({
          ...(this.currentHostIp ? { esp32Ip: this.currentHostIp } : {}),
          lockHost: effectiveLockHost,
        });
        const localIpRes = await plugin.getLocalWifiIp?.({
          ...(this.currentHostIp ? { targetHost: this.currentHostIp } : {}),
        }).catch(() => null);
        const localIp =
          typeof localIpRes?.ip === "string" && localIpRes.ip && localIpRes.ip !== "0.0.0.0"
            ? localIpRes.ip
            : undefined;
        if (this.currentHostIp || localIp) {
          void this.sendHarnessRpcRequest({
            callId: `udp_tgt_${Date.now()}`,
            method: "voice.set_udp_target",
            params: {
              ...(localIp ? { ip: localIp } : {}),
              port: 8445,
              remoteWakeMode: !this.hostMicOnly,
              lockHost: effectiveLockHost,
            },
          });
        }
        return Boolean(res?.success);
      } catch {
        this.nativeUdpListenersAttached = false;
        return false;
      } finally {
        this.udpListenerStartPromise = null;
      }
    };

    if (this.udpListenerStartPromise) {
      return await this.udpListenerStartPromise;
    }
    this.udpListenerStartPromise = startImpl();
    return await this.udpListenerStartPromise;
  }

  public async setMobileUdpSensitivity(sensitivityRms: number): Promise<void> {
    const plugin = this.getCapacitorHarnessPlugin();
    if (plugin && typeof plugin.setUdpSensitivity === "function") {
      try {
        await plugin.setUdpSensitivity({ sensitivityRms });
      } catch {
        // ignore
      }
    }
  }

  public async stopMobileUdpVoiceListener(): Promise<void> {
    this.udpListenerStartPromise = null;
    this.nativeUdpListenersAttached = false;
    for (const sub of this.nativeUdpListeners) {
      try {
        await sub?.remove?.();
      } catch {
        // ignore
      }
    }
    this.nativeUdpListeners = [];
    const plugin = this.getCapacitorHarnessPlugin();
    if (plugin && typeof plugin.stopUdpVoiceListener === "function") {
      try {
        await plugin.stopUdpVoiceListener();
      } catch {
        // ignore
      }
    }
  }

  public async setMobileUdpCommandMode(
    active: boolean,
    silenceGapMs = 2000,
    initialWaitMs = 12000,
    preservePostWake = false
  ): Promise<boolean> {
    const plugin = this.getCapacitorHarnessPlugin();
    if (!plugin || typeof plugin.setUdpCommandMode !== "function") {
      return false;
    }
    try {
      const esp32Ip =
        this.currentHostIp && this.currentHostIp !== "petbot.local"
          ? this.currentHostIp
          : "";
      const res = await plugin.setUdpCommandMode({
        active,
        silenceGapMs,
        initialWaitMs,
        preservePostWake,
        esp32Ip,
      });
      return Boolean(res?.success);
    } catch {
      return false;
    }
  }

  /**
   * Streams 16kHz 16-bit mono PCM speech bytes back to ESP32-S3 PSRAM jitter buffer
   * in fast 20ms UDP or 50ms WS packets with RMS-synced mouth viseme animation.
   */
  public async streamAudioResponsePcm(
    pcm16Bytes: Uint8Array,
    emotionId: EmotionId = EmotionId.SPEAKING
  ): Promise<boolean> {
    if (pcm16Bytes.byteLength === 0) return false;
    this.speechAbortRequested = false;
    const alignedLen = pcm16Bytes.byteLength - (pcm16Bytes.byteLength % 2);
    if (alignedLen <= 0) return false;

    // Fast path: stream directly over LAN UDP 'LBDL' when Android Capacitor native plugin has pinned ESP32 IP
    const plugin = this.getCapacitorHarnessPlugin();
    if (plugin && typeof plugin.sendUdpDownlinkPcm === "function" && this.currentHostIp) {
      try {
        const sub = pcm16Bytes.subarray(0, alignedLen);
        let bin = "";
        const chunkSize = 0x2000;
        for (let i = 0; i < sub.byteLength; i += chunkSize) {
          const part = sub.subarray(i, Math.min(i + chunkSize, sub.byteLength));
          bin += String.fromCharCode(...part);
        }
        const udpRes = await plugin.sendUdpDownlinkPcm({
          base64Pcm: btoa(bin),
          emotionId,
          esp32Ip: this.currentHostIp === "petbot.local" ? "" : this.currentHostIp,
        });
        if (udpRes?.success || udpRes?.aborted) {
          return Boolean(udpRes?.success);
        }
      } catch {
        // Fallback smoothly to WS/BLE framing below
      }
    }

    const packetBytes = 3200; // 100ms @ 16kHz PCM16 for fast low-overhead BLE/WS transfer
    let allSent = true;
    if (plugin && typeof plugin.setUdpDownlinkGuard === "function") {
      try {
        await plugin.setUdpDownlinkGuard({ active: true });
      } catch {
        // ignore
      }
    }

    try {
      for (let offset = 0; offset < alignedLen; offset += packetBytes) {
        if (this.speechAbortRequested) {
          allSent = false;
          break;
        }
        const end = Math.min(offset + packetBytes, alignedLen);
        const slice = pcm16Bytes.subarray(offset, end);

        let sumSq = 0;
        const samplesCount = slice.byteLength >> 1;
        for (let s = 0; s < samplesCount; s++) {
          const lo = slice[s * 2]!;
          const hi = slice[s * 2 + 1]!;
          let val = (hi << 8) | lo;
          if (val >= 0x8000) val -= 0x10000;
          sumSq += val * val;
        }
        const rms = samplesCount > 0 ? Math.sqrt(sumSq / samplesCount) : 0;
        const mouthOpen = Math.min(255, Math.round(rms / 35));

        const downlink = encodeAudioDownlinkFrame({
          emotionId,
          visemeMouthOpen: mouthOpen,
          eyeGazeX: 0,
          eyeGazeY: 0,
          audioData: slice,
        });

        const ok = await this.sendRawFrame(
          FrameType.AUDIO_DOWNLINK_FRAME,
          downlink,
          FLAG_PRIORITY_REALTIME,
          true
        );
        if (!ok) {
          allSent = false;
          break;
        }
        // Pace 100ms audio slices near real time when more chunks remain so ESP32's 8s ring buffer doesn't overrun
        if (end < alignedLen && !this.speechAbortRequested) {
          await new Promise<void>((r) => setTimeout(r, 85));
        }
      }
    } finally {
      if (plugin && typeof plugin.setUdpDownlinkGuard === "function") {
        try {
          await plugin.setUdpDownlinkGuard({ active: false, cooldownMs: 950 });
        } catch {
          // ignore
        }
      }
    }

    return allSent;
  }

  /**
   * Streams audio uplink frame with VAD and RMS energy.
   */
  public async streamAudioUplink(
    audioData: Uint8Array,
    rmsEnergy = 120,
    vadActive = true
  ): Promise<boolean> {
    const uplink = encodeAudioUplinkFrame({
      rmsEnergy,
      vadActive,
      audioData,
    });
    return await this.sendRawFrame(FrameType.AUDIO_UPLINK_FRAME, uplink, FLAG_PRIORITY_REALTIME);
  }

  /**
   * Requests SD card directory listing from the physical robot or current simulator session.
   */
  public async requestVaultList(directoryPath = "/sdcard"): Promise<boolean> {
    if (this.isSimulatorMode) {
      const simList: SdVaultListRes = {
        directoryPath,
        entries: Array.from(this.simulatorVaultFiles.values()),
      };
      for (const listener of this.sdVaultListListeners) {
        listener(simList);
      }
      return true;
    }

    const payload = encodeControlPayload(SdVaultListReqSchema, { directoryPath });
    return await this.sendRawFrame(FrameType.SD_VAULT_LIST_REQ, payload);
  }

  /**
   * Transfers a file to the robot in 16KB binary chunks with cryptographic SHA-256 and CRC checks.
   */
  public async uploadVaultFile(
    fileName: string,
    fileBytes: Uint8Array,
    onProgress?: (progressPct: number) => void
  ): Promise<void> {
    const totalBytes = fileBytes.byteLength;
    if (totalBytes <= 0) {
      throw new Error("Cannot upload an empty (0-byte) file to the SD Vault");
    }

    const cleanName = fileName.replace(/^.*[\\/]/, "") || "vault_file.bin";
    const chunkSize = SD_CHUNK_SIZE_BYTES;
    const totalChunks = Math.ceil(totalBytes / chunkSize);
    const sha256Hex = await computeSha256Hex(fileBytes);
    const rawId = `f-${Date.now().toString(36)}-${cleanName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const fileId = rawId.slice(0, 63);

    const waitForVaultAck = (timeoutMs = 6000): Promise<SdVaultAck> =>
      new Promise<SdVaultAck>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          unsub();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("Timeout waiting for SD_VAULT_ACK"));
        }, timeoutMs);
        const unsub = this.onSdVaultAck((ack) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ack);
        });
      });

    // Send SD_VAULT_START and obtain authoritative transferId from ESP32
    const startPayload = {
      fileId,
      path: `/sdcard/${cleanName}`,
      totalBytes,
      totalChunks,
      sha256Hex,
      direction: "PUSH_TO_ROBOT" as const,
    };
    const startBytes = encodeControlPayload(SdVaultStartSchema, startPayload);
    const startAckPromise = this.isSimulatorMode ? null : waitForVaultAck(6000);
    const startSent = await this.sendRawFrame(FrameType.SD_VAULT_START, startBytes, FLAG_ACK_REQUIRED);
    if (!startSent) {
      void startAckPromise?.catch(() => {});
      throw new Error("Failed to transmit SD_VAULT_START frame to robot transport");
    }

    let transferId = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
    if (startAckPromise) {
      const startAck = await startAckPromise;
      if (startAck.status === 2) {
        throw new Error("Robot storage full (DISK_FULL)");
      }
      transferId = startAck.transferId || transferId;
    }

    // Stream 16KB chunks matching ESP32 transferId
    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
      const start = chunkIdx * chunkSize;
      const end = Math.min(start + chunkSize, totalBytes);
      const rawChunk = fileBytes.subarray(start, end);
      const chunkCrc = crc32(rawChunk);

      const packedChunk = encodeSdVaultChunk({
        transferId,
        chunkIndex: chunkIdx,
        chunkCrc32: chunkCrc,
        rawBytes: rawChunk,
      });

      const isFinal = chunkIdx === totalChunks - 1;
      const flags = isFinal ? FLAG_FINAL_CHUNK | FLAG_ACK_REQUIRED : 0;
      const finalAckPromise = isFinal && !this.isSimulatorMode ? waitForVaultAck(10000) : null;
      const chunkSent = await this.sendRawFrame(FrameType.SD_VAULT_CHUNK, packedChunk, flags);
      if (!chunkSent) {
        void finalAckPromise?.catch(() => {});
        throw new Error(`Failed to transmit SD_VAULT_CHUNK ${chunkIdx} to robot transport`);
      }

      if (finalAckPromise) {
        const finalAck = await finalAckPromise;
        if (finalAck.status === 2) {
          throw new Error("Robot storage write failed during final commit");
        }
        if (finalAck.status === 1) {
          throw new Error("SD Vault SHA-256 / CRC integrity check failed on robot");
        }
      }

      if (onProgress) {
        const pct = Math.round(((chunkIdx + 1) / totalChunks) * 100);
        onProgress(pct);
      }

      if (!this.isSimulatorMode && !isFinal) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    if (this.isSimulatorMode) {
      this.simulatorVaultFiles.set(cleanName, {
        name: cleanName,
        isDirectory: false,
        sizeBytes: totalBytes,
        modifiedTimestamp: Math.floor(Date.now() / 1000),
      });
      this.telemetry.sdUsedBytes += totalBytes;
      this.notifyTelemetry();
    }
  }

  /**
   * Notifies the connected robot to remove a file from its SD vault and updates simulator state.
   */
  public async deleteVaultFile(fileId: string, fileName?: string): Promise<boolean> {
    const cleanName = fileName?.replace(/^.*[\\/]/, "");
    if (this.isSimulatorMode) {
      const existing =
        (cleanName ? this.simulatorVaultFiles.get(cleanName) : undefined) ??
        this.simulatorVaultFiles.get(fileId);
      if (existing) {
        this.simulatorVaultFiles.delete(existing.name);
        this.telemetry.sdUsedBytes = Math.max(0, this.telemetry.sdUsedBytes - existing.sizeBytes);
        this.notifyTelemetry();
      }
    }

    return await this.sendHarnessRpcRequest({
      callId: `vault_del_${Date.now()}`,
      method: "vault.deleteFile",
      params: {
        fileId,
        filename: cleanName ?? fileId,
      },
    });
  }

  /**
   * Requests removal of a deployed dynamic widget from ESP32-S3 PSRAM/SD registry.
   */
  public async removeWidgetFromDevice(widgetId: string): Promise<boolean> {
    if (this.isSimulatorMode && this.telemetry.activeWidgetId === widgetId) {
      this.telemetry.activeWidgetId = "widget-pet-face-00";
      this.notifyTelemetry();
    }
    return await this.sendHarnessRpcRequest({
      callId: `widget_rm_${Date.now()}`,
      method: "widget.remove",
      params: { widgetId },
    });
  }

  /**
   * Syncs companion widget order to the connected robot.
   */
  public async syncWidgetOrder(widgetIds: string[]): Promise<boolean> {
    return await this.sendHarnessRpcRequest({
      callId: `widget_order_${Date.now()}`,
      method: "widget.reorder",
      params: { order: widgetIds, widgetIds },
    });
  }

  /**
   * Writes raw UTF-8 JSON directly to BLE RX for firmware standalone JSON commands
   * such as Wi-Fi provisioning (`{ cmd: "wifi_config", ssid, password }`).
   */
  private writeWebBleBytes(bytes: Uint8Array, preferNoResponse: boolean): Promise<boolean> {
    const nextWrite = this.webBleWriteChain.then(async () => {
      const ch = this.rxCharacteristic;
      if (!ch) return false;
      if (this.bleServer && !this.bleServer.connected) {
        this.lastConnectionError = "GATT Server is disconnected.";
        return false;
      }

      const props = (ch as unknown as { properties?: BluetoothCharacteristicProperties }).properties;
      const supportsWriteWithResp = props ? Boolean(props.write) : true;
      const supportsWriteNoResp = props ? Boolean(props.writeWithoutResponse) : true;

      // Fast single-packet path for low-latency BLE audio (e.g., 156B 8kHz IMA ADPCM frames)
      if (
        preferNoResponse &&
        supportsWriteNoResp &&
        bytes.byteLength <= 200 &&
        typeof ch.writeValueWithoutResponse === "function"
      ) {
        try {
          await ch.writeValueWithoutResponse(new Uint8Array(bytes));
          this.lastConnectionError = null;
          return true;
        } catch (err) {
          this.lastConnectionError = err instanceof Error ? err.message : String(err);
          const msg = this.lastConnectionError;
          if (/gatt server is disconnected|device is disconnected|networkerror/i.test(msg)) {
            return false;
          }
        }
      }

      const writeChunk = async (chunk: Uint8Array, withResp: boolean): Promise<void> => {
        const payload = new Uint8Array(chunk);
        if (withResp && supportsWriteWithResp && typeof ch.writeValueWithResponse === "function") {
          await ch.writeValueWithResponse(payload);
        } else if (!withResp && supportsWriteNoResp && typeof ch.writeValueWithoutResponse === "function") {
          await ch.writeValueWithoutResponse(payload);
        } else if (supportsWriteWithResp && typeof ch.writeValue === "function") {
          await ch.writeValue(payload);
        } else if (supportsWriteNoResp && typeof ch.writeValueWithoutResponse === "function") {
          await ch.writeValueWithoutResponse(payload);
        } else if (supportsWriteWithResp && typeof ch.writeValueWithResponse === "function") {
          await ch.writeValueWithResponse(payload);
        } else {
          throw new Error("BLE RX characteristic does not expose a compatible write method");
        }
      };

      const isDisconnectedError = (err: unknown): boolean => {
        const msg = err instanceof Error ? err.message : String(err);
        return /gatt server is disconnected|device is disconnected|networkerror/i.test(msg);
      };
      const isBusyError = (err: unknown): boolean => {
        const msg = err instanceof Error ? err.message : String(err);
        return /already in progress|gatt operation/i.test(msg);
      };

      const trySend = async (chunkSize: number, withResp: boolean, gapMs: number): Promise<"ok" | "retry_smaller" | "disconnected"> => {
        if (this.bleServer && !this.bleServer.connected) {
          this.lastConnectionError = "GATT Server is disconnected.";
          return "disconnected";
        }
        for (let i = 0; i < bytes.byteLength; i += chunkSize) {
          if (this.bleServer && !this.bleServer.connected) {
            this.lastConnectionError = "GATT Server is disconnected.";
            return "disconnected";
          }
          const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
          let ok = false;
          let busyRetries = 0;
          let stdRetries = 0;
          while (true) {
            try {
              await writeChunk(slice, withResp);
              ok = true;
              break;
            } catch (err) {
              this.lastConnectionError = err instanceof Error ? err.message : String(err);
              if (isDisconnectedError(err) || (this.bleServer && !this.bleServer.connected)) {
                return "disconnected";
              }
              if (isBusyError(err) && busyRetries < 3) {
                busyRetries++;
                await new Promise((r) => setTimeout(r, 450 * busyRetries));
                continue;
              }
              if (!isBusyError(err) && stdRetries < 1) {
                stdRetries++;
                await new Promise((r) => setTimeout(r, 35));
                continue;
              }
              return "retry_smaller";
            }
          }
          if (!ok) return "retry_smaller";
          if (i + chunkSize < bytes.byteLength) {
            await new Promise((r) => setTimeout(r, gapMs));
          }
        }
        this.lastConnectionError = null;
        return "ok";
      };

      // Use 180B chunks with 35ms pacing (verified live on Windows Intel BT + ESP32-S3 NimBLE 1.4.3).
      // Respect advertised characteristic properties and never call writeValueWithoutResponse
      // on a write-with-response-only (WRITE | WRITE_ENC) characteristic.
      const primaryChunk = Math.min(180, BLE_MTU_SAFE_BYTES);
      const primaryWithResp = !preferNoResponse || !supportsWriteNoResp || !supportsWriteWithResp
        ? supportsWriteWithResp
        : false;
      const first = await trySend(primaryChunk, primaryWithResp, 35);
      if (first === "ok") return true;
      if (first === "disconnected") return false;

      if (preferNoResponse && !primaryWithResp && supportsWriteWithResp) {
        await new Promise((r) => setTimeout(r, 60));
        const second = await trySend(primaryChunk, true, 40);
        if (second === "ok") return true;
        if (second === "disconnected") return false;
      }

      if (supportsWriteWithResp) {
        await new Promise((r) => setTimeout(r, 80));
        const smallResp = await trySend(20, true, 25);
        if (smallResp === "ok") return true;
        if (smallResp === "disconnected") return false;
      }

      if (supportsWriteNoResp) {
        await new Promise((r) => setTimeout(r, 80));
        return (await trySend(20, false, 25)) === "ok";
      }
      return false;
    });
    this.webBleWriteChain = nextWrite.catch(() => false);
    return nextWrite;
  }

  public async writeBleJsonPayload(payload: Record<string, unknown>): Promise<boolean> {
    const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
    if (this.nativeBlePlugin) {
      const nextWrite = this.nativeWriteChain.then(async () => {
        if (!this.nativeBlePlugin) return false;
        try {
          const chunkSize = Math.max(20, this.nativeBleMtuPayloadBytes);
          for (let i = 0; i < jsonBytes.length; i += chunkSize) {
            const slice = jsonBytes.subarray(i, Math.min(i + chunkSize, jsonBytes.length));
            let bin = "";
            for (let j = 0; j < slice.length; j++) {
              bin += String.fromCharCode(slice[j]!);
            }
            const res = await this.nativeBlePlugin.writeBleRx({
              base64: btoa(bin),
              noResponse: false,
            });
            if (!res?.success) return false;
          }
          return true;
        } catch (err) {
          this.lastConnectionError = err instanceof Error ? err.message : String(err);
          return false;
        }
      });
      this.nativeWriteChain = nextWrite;
      return nextWrite;
    }

    if (this.rxCharacteristic) {
      return this.writeWebBleBytes(jsonBytes, false);
    }

    return false;
  }

  /**
   * Provisions Wi-Fi credentials to the robot over BLE `{ cmd: "wifi_config", ... }`
   * when on BLE GATT, or via `robot.provisionWifi` Harness RPC over WebSocket/Simulator.
   */
  public async provisionWifi(
    ssid: string,
    password: string,
    host?: string,
    port: number = DEFAULT_WS_PORT
  ): Promise<boolean> {
    const cleanSsid = ssid.trim();
    if (!cleanSsid) return false;

    const cleanHost = host?.trim() || "";
    const isBleActive = Boolean(this.nativeBlePlugin || this.rxCharacteristic);
    let bleSent = false;

    if (isBleActive) {
      bleSent = await this.writeBleJsonPayload({
        cmd: "wifi_config",
        ssid: cleanSsid,
        password,
        pairingKey: getOrCreateCompanionIdentity().publicKeyHex,
        ...(cleanHost ? { host: cleanHost, port } : {}),
      });
    }

    if (this.webSocket?.readyState === WebSocket.OPEN || this.isSimulatorMode) {
      const rpcSent = await this.sendHarnessRpcRequest({
        callId: `prov_${Date.now()}`,
        method: "robot.provisionWifi",
        params: {
          ssid: cleanSsid,
          password,
          host: cleanHost,
          port,
        },
      });
      return bleSent || rpcSent;
    }

    return bleSent;
  }

  /**
   * Interactively wakes or pets the robot, triggering emotional audio/visual keyframe.
   */
  public async wakeOrPetRobot(): Promise<boolean> {
    const dummyAudio = new Uint8Array(640); // 20ms @ 16kHz
    const downlink = encodeAudioDownlinkFrame({
      emotionId: EmotionId.HAPPY,
      visemeMouthOpen: 240,
      eyeGazeX: 0,
      eyeGazeY: 10,
      audioData: dummyAudio,
    });

    const sent = await this.sendRawFrame(
      FrameType.AUDIO_DOWNLINK_FRAME,
      downlink,
      FLAG_PRIORITY_REALTIME
    );

    if (sent || this.isSimulatorMode) {
      this.telemetry.petMood = EmotionId.HAPPY;
      this.notifyTelemetry();
    }

    return sent;
  }

  /**
   * Dispatches a Harness RPC Request (e.g. TASK_PROGRESS_HUD to robot 1.8" TFT).
   */
  public async sendHarnessRpcRequest(req: HarnessRpcReq): Promise<boolean> {
    const payload = encodeControlPayload(HarnessRpcReqSchema, req);
    return this.sendRawFrame(FrameType.HARNESS_RPC_REQ, payload);
  }

  /**
   * Dispatches a Harness RPC Request and awaits its correlated HARNESS_RPC_RES response.
   */
  public async sendHarnessRpcAndWait(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 12000
  ): Promise<HarnessRpcRes> {
    const callId = `crpc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!this.isConnected()) {
      return {
        callId,
        success: false,
        result: {},
        error: "Not connected to robot/desktop WebSocket bridge.",
      };
    }

    return new Promise<HarnessRpcRes>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({
          callId,
          success: false,
          result: {},
          error: `RPC "${method}" timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      const unsub = this.onHarnessRpcRes((res) => {
        if (res.callId === callId) {
          cleanup();
          resolve(res);
        }
      });

      this.sendHarnessRpcRequest({ callId, method, params })
        .then((sent) => {
          if (!sent && !settled) {
            cleanup();
            resolve({
              callId,
              success: false,
              result: {},
              error: `Failed to send RPC "${method}".`,
            });
          }
        })
        .catch((err) => {
          if (!settled) {
            cleanup();
            resolve({
              callId,
              success: false,
              result: {},
              error: err instanceof Error ? err.message : "RPC transmission error",
            });
          }
        });
    });
  }

  /**
   * Dispatches a Harness RPC Response back to the robot.
   */
  public async sendHarnessRpcResponse(res: HarnessRpcRes): Promise<boolean> {
    const normalized: HarnessRpcRes =
      res.error !== undefined && res.error.length > 250
        ? { ...res, error: res.error.slice(0, 250) }
        : res;
    const payload = encodeControlPayload(HarnessRpcResSchema, normalized);
    return this.sendRawFrame(FrameType.HARNESS_RPC_RES, payload);
  }

  /**
   * Dispatches a Harness RPC Request over the authenticated PC Desktop Harness WebSocket
   * and awaits its correlated HARNESS_RPC_RES response.
   */
  public async sendDesktopHarnessRpcAndWait(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000
  ): Promise<HarnessRpcRes> {
    const callId = `dhrpc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!this.isDesktopHarnessConnected()) {
      return {
        callId,
        success: false,
        result: {},
        error: "Not connected to PC Desktop Harness WebSocket bridge.",
      };
    }

    return new Promise<HarnessRpcRes>((resolve) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingDesktopRpcs.delete(callId);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({
          callId,
          success: false,
          result: {},
          error: `Desktop Harness RPC "${method}" timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      this.pendingDesktopRpcs.set(callId, (res) => {
        cleanup();
        resolve(res);
      });

      const payload = encodeControlPayload(HarnessRpcReqSchema, { callId, method, params });
      this.sendDesktopRawFrame(FrameType.HARNESS_RPC_REQ, payload)
        .then((sent) => {
          if (!sent && !settled) {
            cleanup();
            resolve({
              callId,
              success: false,
              result: {},
              error: `Failed to send Desktop Harness RPC "${method}".`,
            });
          }
        })
        .catch((err) => {
          if (!settled) {
            cleanup();
            resolve({
              callId,
              success: false,
              result: {},
              error: err instanceof Error ? err.message : "Desktop Harness RPC transmission error",
            });
          }
        });
    });
  }

  /**
   * Dispatches a Harness RPC Response back over the PC Desktop Harness WebSocket.
   */
  public async sendDesktopHarnessRpcResponse(res: HarnessRpcRes): Promise<boolean> {
    if (!this.isDesktopHarnessConnected()) {
      return false;
    }
    const normalized: HarnessRpcRes =
      res.error !== undefined && res.error.length > 250
        ? { ...res, error: res.error.slice(0, 250) }
        : res;
    const payload = encodeControlPayload(HarnessRpcResSchema, normalized);
    return this.sendDesktopRawFrame(FrameType.HARNESS_RPC_RES, payload);
  }

  private async sendDesktopRawFrame(
    frameType: FrameType,
    payload: Uint8Array,
    flags = 0
  ): Promise<boolean> {
    const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (!this.desktopSocket || this.desktopSocket.readyState !== wsOpen) {
      return false;
    }
    const seq = ++this.desktopSequenceCounter & 0xffff;
    const frame = encodeFrame(frameType, payload, seq, flags);
    try {
      this.desktopSocket.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  // --- Low-level Raw Frame Dispatch ---

  public async sendRawFrame(
    frameType: FrameType,
    payload: Uint8Array,
    flags = 0,
    withoutResponse = false
  ): Promise<boolean> {
    const seq = ++this.sequenceCounter & 0xffff;
    const frame = encodeFrame(frameType, payload, seq, flags);

    if (this.isSimulatorMode) {
      return true;
    }

    const wsOpen = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    if (this.webSocket && this.webSocket.readyState === wsOpen) {
      try {
        this.webSocket.send(frame);
        return true;
      } catch {
        return false;
      }
    }

    if (this.nativeBleConnected && this.nativeBlePlugin) {
      const nextWrite = this.nativeWriteChain.then(async () => {
        if (!this.nativeBleConnected || !this.nativeBlePlugin) return false;
        try {
          const chunkSize = this.nativeBleMtuPayloadBytes;
          for (let i = 0; i < frame.byteLength; i += chunkSize) {
            const slice = frame.subarray(i, Math.min(i + chunkSize, frame.byteLength));
            const parts: string[] = [];
            for (let k = 0; k < slice.length; k += 2048) {
              const sub = slice.subarray(k, Math.min(k + 2048, slice.length));
              parts.push(String.fromCharCode(...sub));
            }
            const res = await this.nativeBlePlugin.writeBleRx({
              base64: btoa(parts.join("")),
              noResponse: withoutResponse,
            });
            if (!res?.success) return false;
          }
          return true;
        } catch {
          return false;
        }
      });
      this.nativeWriteChain = nextWrite;
      return nextWrite;
    }

    if (this.rxCharacteristic) {
      return this.writeWebBleBytes(frame, withoutResponse);
    }

    return false;
  }

  private setState(state: ConnectionState): void {
    if (this.state !== state) {
      this.state = state;
      for (const listener of this.stateListeners) {
        listener(state);
      }
    }
  }

  private notifyTelemetry(): void {
    for (const listener of this.telemetryListeners) {
      listener({ ...this.telemetry });
    }
  }
}

// Global Singleton Instance
export const robotConnection = new RobotConnectionManager();
