import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as os from "node:os";
import * as nodeCrypto from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { Bonjour } from "bonjour-service";
import pino from "pino";
import {
  DEFAULT_WS_PORT,
  FrameType,
  RiskTier,
  RobotMode,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  decode,
  FrameStreamParser,
  HelloHandshakeSchema,
  ModeTransitionSchema,
  HeartbeatPayloadSchema,
  Touch2FaChallengeSchema,
  Touch2FaResponseSchema,
  HarnessRpcReqSchema,
  HarnessRpcResSchema,
  type DecodedFrame,
  type HelloHandshake,
  type ModeTransition,
  type HeartbeatPayload,
  type Touch2FaResponse,
  type HarnessRpcReq,
  type HarnessRpcRes,
  type SystemTelemetry,
} from "@petbot/protocol";
import {
  CryptoVault,
  type PairedDeviceRecord,
  type ActiveChallenge,
  type DeviceRole,
  type DeviceAccessRole,
} from "../security/crypto-vault.js";
import { SlidingWindowRateLimiter } from "../auth-rbac.js";

export type HarnessHttpHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse
) => Promise<boolean> | boolean;

export interface HarnessServerOptions {
  port?: number;
  host?: string;
  cryptoVault?: CryptoVault;
  allowPairingMode?: boolean;
  allowLoopbackAutoPair?: boolean;
  pairingToken?: string;
  logger?: pino.Logger;
  bonjourEnabled?: boolean;
  heartbeatIntervalMs?: number;
  requireCommandHmac?: boolean;
  commandHmacMaxSkewMs?: number;
  rpcRateLimitMax?: number;
  rpcRateLimitWindowMs?: number;
  onHttpRequest?: HarnessHttpHandler | undefined;
}

export interface PeerSession {
  id: string;
  socket: WebSocket;
  remoteAddress: string;
  pairingTokenProvided?: string | undefined;
  parser: FrameStreamParser;
  authChallengeNonce: string;
  challengeConsumed: boolean;
  preAuthBytesReceived: number;
  authenticated: boolean;
  handshakeCompleted: boolean;
  device?: PairedDeviceRecord;
  role?: DeviceRole;
  accessRole?: DeviceAccessRole;
  actorUser?: string;
  connectedAt: number;
  lastFrameAt: number;
  sequenceOut: number;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        sorted[key] = canonicalizeValue(child);
      }
    }
    return sorted;
  }
  return value;
}

const HMAC_META_KEYS = new Set(["sig", "hmac", "ts", "nonce", "_sig", "_hmac", "_ts", "_nonce"]);

function stripHmacMeta(params: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!HMAC_META_KEYS.has(k)) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/**
 * Computes canonical per-command HMAC-SHA256 hex digest for WS HARNESS_RPC_REQ frames.
 */
export function computeCommandHmacHex(
  sharedHmacSecretHex: string,
  command: {
    callId: string;
    method: string;
    params: Record<string, unknown>;
    ts: number;
    nonce: string;
  }
): string {
  const canonical = JSON.stringify(
    canonicalizeValue({
      callId: command.callId,
      method: command.method,
      params: stripHmacMeta(command.params),
      ts: command.ts,
      nonce: command.nonce,
    })
  );
  return nodeCrypto
    .createHmac("sha256", Buffer.from(sharedHmacSecretHex, "hex"))
    .update(canonical, "utf-8")
    .digest("hex");
}

interface Pending2Fa {
  challenge: ActiveChallenge;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

interface PendingCompanionRpc {
  resolve: (res: HarnessRpcRes) => void;
  timer: NodeJS.Timeout;
}

/**
 * Low-latency binary WebSocket server with Bonjour mDNS advertisement,
 * Zero-Trust Ed25519/HMAC authentication, and hardware 2FA orchestration.
 */
export class HarnessServer extends EventEmitter {
  public readonly port: number;
  public readonly host: string;
  public readonly cryptoVault: CryptoVault;
  private readonly logger: pino.Logger;
  private readonly allowPairingMode: boolean;
  private readonly allowLoopbackAutoPair: boolean;
  private readonly pairingToken?: string | undefined;
  private pairingWindowExpiresAt = 0;
  private readonly bonjourEnabled: boolean;
  private readonly heartbeatIntervalMs: number;
  private readonly explicitRequireCommandHmac?: boolean | undefined;
  private readonly commandHmacMaxSkewMs: number;
  private readonly rpcRateLimiter: SlidingWindowRateLimiter;
  private readonly usedCommandNonces = new Map<string, number>();
  private readonly onHttpRequest?: HarnessHttpHandler | undefined;

  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private bonjour: Bonjour | null = null;
  private bonjourService: ReturnType<Bonjour["publish"]> | null = null;

  private readonly sessions = new Map<string, PeerSession>();
  private activeRobotSession: PeerSession | null = null;
  private readonly pending2Fa = new Map<string, Pending2Fa>();
  private readonly pendingCompanionRpcs = new Map<string, PendingCompanionRpc>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private nextSessionId = 1;

  constructor(options?: HarnessServerOptions) {
    super();
    this.port = options?.port ?? DEFAULT_WS_PORT;
    this.host = options?.host ?? "0.0.0.0";
    this.cryptoVault = options?.cryptoVault ?? new CryptoVault();
    this.allowPairingMode = options?.allowPairingMode ?? false;
    this.allowLoopbackAutoPair = options?.allowLoopbackAutoPair ?? false;
    this.pairingToken = options?.pairingToken?.trim() || process.env["HARNESS_PAIRING_TOKEN"]?.trim() || undefined;
    this.bonjourEnabled = options?.bonjourEnabled ?? true;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 3000;
    this.explicitRequireCommandHmac = options?.requireCommandHmac;
    this.commandHmacMaxSkewMs = options?.commandHmacMaxSkewMs ?? 30_000;
    const rateLimitMax =
      options?.rpcRateLimitMax ??
      (Number.parseInt(process.env["PETBOT_WS_RATE_LIMIT_MAX"] ?? "", 10) || 60);
    const rateLimitWindowMs =
      options?.rpcRateLimitWindowMs ??
      (Number.parseInt(process.env["PETBOT_WS_RATE_LIMIT_WINDOW_MS"] ?? "", 10) || 10_000);
    this.rpcRateLimiter = new SlidingWindowRateLimiter(rateLimitMax, rateLimitWindowMs);
    this.onHttpRequest = options?.onHttpRequest;

    this.logger =
      options?.logger ??
      pino({
        name: "desktop-harness",
        level: process.env["LOG_LEVEL"] ?? "info",
      });
  }

  public getActiveRobotSession(): PeerSession | null {
    return this.activeRobotSession;
  }

  public getSessions(): PeerSession[] {
    return Array.from(this.sessions.values());
  }

  public isRunning(): boolean {
    return this.wss !== null;
  }

  public enablePairingWindow(durationMs: number = 60000): number {
    const clamped = Math.max(5000, Math.min(300000, Math.round(durationMs)));
    this.pairingWindowExpiresAt = Date.now() + clamped;
    return this.pairingWindowExpiresAt;
  }

  public disablePairingWindow(): void {
    this.pairingWindowExpiresAt = 0;
  }

  public isPairingAllowedNow(): boolean {
    return this.allowPairingMode || Date.now() < this.pairingWindowExpiresAt;
  }

  public getPairingWindowExpiresAt(): number {
    return this.pairingWindowExpiresAt > Date.now() ? this.pairingWindowExpiresAt : 0;
  }

  private isLoopbackRemoteAddress(addr: string | undefined): boolean {
    if (!addr) return false;
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  }

  /**
   * Starts WebSocket server on port 8443, sets TCP_NODELAY, and broadcasts mDNS service.
   */
  public async start(): Promise<void> {
    if (this.wss) {
      return;
    }

    return new Promise<void>((resolve, reject) => {
      this.httpServer = http.createServer(async (req, res) => {
        if (this.onHttpRequest) {
          try {
            const handled = await this.onHttpRequest(req, res);
            if (handled) return;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: message }));
            }
            return;
          }
        }
        const addr = this.httpServer?.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.port;
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(
          JSON.stringify({
            service: "petbot-desktop-harness",
            status: "running",
            port: boundPort,
            wsPort: boundPort,
            localIp: this.getLocalIpAddress(),
            hostname: os.hostname(),
            harnessId: this.cryptoVault.getIdentity().deviceId,
            ed25519PublicKeyHex: this.cryptoVault.getIdentity().ed25519PublicKeyHex,
            connectedPeers: this.sessions.size,
          })
        );
      });

      this.wss = new WebSocketServer({
        server: this.httpServer,
        perMessageDeflate: false, // Zero compression overhead for low-latency packets
        maxPayload: 1048576, // 1 MiB max WS frame size
        verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) => {
          const rawOrigin = String(origin ?? req.headers.origin ?? "").trim();
          if (!rawOrigin) {
            // Non-browser native clients (ESP32-S3, Node, CLI) omit Origin.
            return true;
          }
          return /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|(?:capacitor|ionic|app|tauri):\/\/.+)$/i.test(
            rawOrigin
          );
        },
      });

      this.wss.on("connection", (socket: WebSocket, req: http.IncomingMessage) => {
        this.handleConnection(socket, req);
      });

      this.wss.on("error", (err: Error) => {
        this.logger.error({ err }, "[HarnessServer] WebSocket server error");
        this.emit("error", err);
      });

      this.httpServer.on("error", (err: Error) => {
        this.logger.error({ err }, "[HarnessServer] HTTP server listen error");
        reject(err);
      });

      this.httpServer.listen(this.port, this.host, () => {
        this.logger.info(
          { port: this.port, host: this.host },
          "[HarnessServer] Low-latency WebSocket server listening"
        );

        // Start Bonjour / mDNS Service Broadcaster
        if (this.bonjourEnabled) {
          this.startMdnsBroadcaster();
        }

        // Periodic heartbeat watchdog
        this.heartbeatTimer = setInterval(() => {
          this.sweepHeartbeats();
        }, this.heartbeatIntervalMs);

        resolve();
      });
    });
  }

  /**
   * Gracefully shuts down WebSocket server, terminates sessions, and tears down mDNS.
   */
  public async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    // Reject all pending 2FA challenges
    for (const [chalId, pending] of this.pending2Fa.entries()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
      this.pending2Fa.delete(chalId);
    }

    // Resolve pending Companion RPCs cleanly on stop
    for (const [callId, pending] of this.pendingCompanionRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({ callId, success: false, result: {}, error: "Server stopped" });
      this.pendingCompanionRpcs.delete(callId);
    }

    // Stop mDNS broadcaster
    if (this.bonjour) {
      try {
        if (this.bonjourService) {
          this.bonjourService.stop?.();
          this.bonjourService = null;
        }
        this.bonjour.unpublishAll();
        this.bonjour.destroy();
      } catch (err) {
        this.logger.warn({ err }, "[HarnessServer] Error tearing down Bonjour service");
      }
      this.bonjour = null;
    }

    // Close all connected peer sockets
    for (const session of this.sessions.values()) {
      try {
        session.socket.terminate();
      } catch {
        // Ignore termination error
      }
    }
    this.sessions.clear();
    this.activeRobotSession = null;

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss?.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer?.close(() => resolve());
      });
      this.httpServer = null;
    }

    this.logger.info("[HarnessServer] Server stopped successfully");
  }

  public getBoundPort(): number {
    const addr = this.httpServer?.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return this.port;
  }

  // --- Public Message Routing API ---

  /**
   * Transmits a binary PetBot frame directly to the connected, authenticated ESP32-S3 robot.
   */
  public sendToRobot(frameType: FrameType, payload: Uint8Array, flags: number = 0): boolean {
    if (
      !this.activeRobotSession ||
      !this.activeRobotSession.authenticated ||
      this.activeRobotSession.socket.readyState !== WebSocket.OPEN
    ) {
      this.logger.warn(
        { frameType },
        "[HarnessServer] Cannot send frame: No authenticated robot session active"
      );
      return false;
    }

    return this.sendFrameToSession(this.activeRobotSession, frameType, payload, flags);
  }

  /**
   * Broadcasts a binary PetBot frame to all connected and authenticated Companion/Admin/Owner apps.
   */
  public broadcastToCompanions(frameType: FrameType, payload: Uint8Array): void {
    for (const session of this.sessions.values()) {
      if (
        session.authenticated &&
        (session.role === "COMPANION" || session.role === "ADMIN" || session.role === "OWNER") &&
        session.socket.readyState === WebSocket.OPEN
      ) {
        this.sendFrameToSession(session, frameType, payload);
      }
    }
  }

  /**
   * Broadcasts sensitive live audit frames strictly to authenticated ADMIN/OWNER sessions.
   */
  public broadcastToAdmins(frameType: FrameType, payload: Uint8Array): void {
    for (const session of this.sessions.values()) {
      const isPrivileged =
        session.role === "ADMIN" ||
        session.role === "OWNER" ||
        session.accessRole === "admin" ||
        session.accessRole === "owner" ||
        session.device?.accessRole === "admin" ||
        session.device?.accessRole === "owner";
      if (session.authenticated && isPrivileged && session.socket.readyState === WebSocket.OPEN) {
        this.sendFrameToSession(session, frameType, payload);
      }
    }
  }

  /**
   * Sends a HarnessRpcReq to an authenticated Companion session and awaits its HARNESS_RPC_RES.
   */
  public async requestCompanionRpc(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 10000
  ): Promise<HarnessRpcRes> {
    const companionSession = Array.from(this.sessions.values()).find(
      (s) => s.authenticated && s.role === "COMPANION" && s.socket.readyState === WebSocket.OPEN
    );
    const callId = `crpc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!companionSession) {
      return {
        callId,
        success: false,
        result: {},
        error: "Mobile Companion is not connected.",
      };
    }

    const reqPayload = encodeControlPayload(HarnessRpcReqSchema, {
      callId,
      method,
      params,
    });
    const sent = this.sendFrameToSession(companionSession, FrameType.HARNESS_RPC_REQ, reqPayload);
    if (!sent) {
      return { callId, success: false, result: {}, error: "Failed to transmit RPC to Companion." };
    }

    return new Promise<HarnessRpcRes>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCompanionRpcs.delete(callId);
        resolve({
          callId,
          success: false,
          result: {},
          error: `Companion RPC "${method}" timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      this.pendingCompanionRpcs.set(callId, { resolve, timer });
    });
  }

  /**
   * Requests physical capacitive Hardware 2FA confirmation from the robot.
   * Transmits TOUCH_2FA_CHALLENGE frame and awaits verified TOUCH_2FA_RESPONSE.
   */
  public async requestHardwareTouch2FA(
    actionTitle: string,
    riskTier: RiskTier,
    timeoutMs: number = 15000
  ): Promise<boolean> {
    if (
      !this.activeRobotSession ||
      !this.activeRobotSession.authenticated ||
      this.activeRobotSession.socket.readyState !== WebSocket.OPEN
    ) {
      this.logger.warn(
        { actionTitle },
        "[HarnessServer] Cannot request 2FA: Robot is not connected/authenticated"
      );
      return false;
    }

    const challenge = this.cryptoVault.createTouch2FAChallenge(actionTitle, riskTier, timeoutMs);
    const challengePayload = encodeControlPayload(
      Touch2FaChallengeSchema,
      challenge.protocolPayload
    );

    const sent = this.sendToRobot(FrameType.TOUCH_2FA_CHALLENGE, challengePayload);
    if (!sent) {
      return false;
    }

    this.logger.info(
      { challengeId: challenge.challengeId, actionTitle, riskTier: challenge.riskTierName },
      "[HarnessServer] Dispatched TOUCH_2FA_CHALLENGE to robot"
    );

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending2Fa.delete(challenge.challengeId);
        this.logger.warn(
          { challengeId: challenge.challengeId },
          "[HarnessServer] Touch 2FA challenge timed out"
        );
        resolve(false);
      }, timeoutMs + 1000);

      this.pending2Fa.set(challenge.challengeId, {
        challenge,
        resolve,
        timer,
      });
    });
  }

  /**
   * Broadcasts PC telemetry (CPU %, RAM %, GPU %, temps, media, active window) to robot & companions.
   */
  public broadcastTelemetry(telemetry: SystemTelemetry): void {
    const rpcReq: HarnessRpcReq = {
      callId: `telemetry_${Date.now()}`,
      method: "telemetry_update",
      params: telemetry,
    };

    const payload = encodeControlPayload(HarnessRpcReqSchema, rpcReq);
    if (this.activeRobotSession && this.activeRobotSession.authenticated) {
      this.sendToRobot(FrameType.HARNESS_RPC_REQ, payload);
    }
    this.broadcastToCompanions(FrameType.HARNESS_RPC_REQ, payload);
  }

  // --- Internal Connection & Frame Pipeline ---

  private handleConnection(socket: WebSocket, req: http.IncomingMessage): void {
    // Disable Nagle's algorithm for sub-millisecond roundtrips
    if (req.socket) {
      req.socket.setNoDelay(true);
    }

    const sessionId = `peer_${this.nextSessionId++}`;
    const remoteAddress = req.socket?.remoteAddress ?? "unknown";
    let pairingTokenProvided: string | undefined;
    try {
      const hdrTok = req.headers?.["x-petbot-pairing-token"];
      if (typeof hdrTok === "string" && hdrTok.trim()) {
        pairingTokenProvided = hdrTok.trim();
      } else if (req.url) {
        const parsedUrl = new URL(req.url, "http://127.0.0.1");
        const qTok = parsedUrl.searchParams.get("pairingToken")?.trim();
        if (qTok) pairingTokenProvided = qTok;
      }
    } catch {
      // ignore malformed upgrade URL
    }

    const parser = new FrameStreamParser({
      maxPayloadBytes: 65536,
      zeroCopy: true,
    });

    const session: PeerSession = {
      id: sessionId,
      socket,
      remoteAddress,
      pairingTokenProvided,
      parser,
      authChallengeNonce: nodeCrypto.randomBytes(32).toString("hex"),
      challengeConsumed: false,
      preAuthBytesReceived: 0,
      authenticated: false,
      handshakeCompleted: false,
      connectedAt: Date.now(),
      lastFrameAt: Date.now(),
      sequenceOut: 0,
    };

    this.sessions.set(sessionId, session);
    this.logger.info({ sessionId, remoteAddress }, "[HarnessServer] Peer connection opened");

    parser.onFrame((frame: DecodedFrame) => {
      this.handleFrame(session, frame);
    });

    parser.onError((err: Error) => {
      this.logger.warn({ sessionId, err: err.message }, "[HarnessServer] Frame stream parse error");
    });

    socket.on("message", (data: RawData) => {
      let chunk: Uint8Array;
      if (Buffer.isBuffer(data)) {
        chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      } else if (data instanceof ArrayBuffer) {
        chunk = new Uint8Array(data);
      } else if (Array.isArray(data)) {
        chunk = new Uint8Array(Buffer.concat(data));
      } else {
        return;
      }

      if (!session.authenticated) {
        session.preAuthBytesReceived += chunk.byteLength;
        if (session.preAuthBytesReceived > 65536) {
          this.logger.warn({ sessionId }, "[HarnessServer] Closing pre-auth socket exceeding 64KiB buffer");
          session.socket.close(1009, "Pre-auth payload limit exceeded");
          return;
        }
      }

      try {
        session.parser.push(chunk);
      } catch (err) {
        this.logger.warn({ sessionId, err }, "[HarnessServer] Closing socket after malformed frame stream");
        session.socket.close(4400, "Malformed frame stream");
      }
    });

    socket.on("close", (code: number, reason: Buffer) => {
      this.handleSocketClose(session, code, reason.toString("utf-8"));
    });

    socket.on("error", (err: Error) => {
      this.logger.warn({ sessionId, err: err.message }, "[HarnessServer] Socket error");
    });

    // Step 1 of Zero-Trust Handshake: Send Harness HELLO_HANDSHAKE with cryptographic challenge nonce
    const harnessHandshake: HelloHandshake = {
      deviceId: this.cryptoVault.getIdentity().deviceId,
      firmwareVersion: "desktop-harness-1.0.0",
      psramFreeBytes: 0,
      sdCardCapacityBytes: 0,
      sdCardFreeBytes: 0,
      ed25519PublicKeyHex: this.cryptoVault.getIdentity().ed25519PublicKeyHex,
      capabilities: ["harness_rpc", "touch_2fa_requester", "telemetry_host", "sd_vault_fetch"],
      authChallengeNonce: session.authChallengeNonce,
    };

    const handshakePayload = encodeControlPayload(HelloHandshakeSchema, harnessHandshake);
    this.sendFrameToSession(session, FrameType.HELLO_HANDSHAKE, handshakePayload);
  }

  private handleFrame(session: PeerSession, frame: DecodedFrame): void {
    session.lastFrameAt = Date.now();
    const frameType = frame.header.frameType;

    // Handle handshake frame (single handshake per session; no post-auth re-handshake)
    if (frameType === FrameType.HELLO_HANDSHAKE) {
      if (session.authenticated || session.handshakeCompleted) {
        this.logger.warn({ sessionId: session.id }, "[HarnessServer] Rejecting duplicate HELLO_HANDSHAKE");
        session.socket.close(4401, "Duplicate handshake prohibited");
        return;
      }
      this.processPeerHandshake(session, frame);
      return;
    }

    // CRITICAL SECURITY RULE: Zero-Trust Gate
    // Never execute any RPC or sensitive action from an unauthenticated socket.
    if (!session.authenticated) {
      this.logger.warn(
        { sessionId: session.id, frameType },
        "[HarnessServer] SECURITY VIOLATION: Closing unauthenticated peer socket"
      );
      session.socket.close(4401, "Unauthorized: Handshake required");
      return;
    }

    // Route authenticated frames
    switch (frameType) {
      case FrameType.HEARTBEAT_PING: {
        const pong: HeartbeatPayload = {
          timestampUs: Date.now() * 1000,
          batteryPercent: 100,
          wifiRssi: 0,
        };
        const pongPayload = encodeControlPayload(HeartbeatPayloadSchema, pong);
        this.sendFrameToSession(session, FrameType.HEARTBEAT_PONG, pongPayload, 0, frame.header.seqId);
        break;
      }

      case FrameType.HEARTBEAT_PONG: {
        // Heartbeat acknowledged
        break;
      }

      case FrameType.TOUCH_2FA_RESPONSE: {
        try {
          const responsePayload = decodeControlPayload(Touch2FaResponseSchema, frame.payload);
          this.handleTouch2FAResponse(session, responsePayload);
        } catch (err) {
          this.logger.error({ err }, "[HarnessServer] Failed to decode TOUCH_2FA_RESPONSE");
        }
        break;
      }

      case FrameType.HARNESS_RPC_REQ: {
        try {
          const rawDecoded = decode(frame.payload);
          const rawObj =
            rawDecoded && typeof rawDecoded === "object" && !Array.isArray(rawDecoded)
              ? (rawDecoded as Record<string, unknown>)
              : {};
          const rpcReq = HarnessRpcReqSchema.parse(rawDecoded);
          this.handleHarnessRpcReq(session, rpcReq, frame.header.seqId, rawObj);
        } catch (err) {
          this.logger.error({ err }, "[HarnessServer] Failed to decode HARNESS_RPC_REQ");
        }
        break;
      }

      case FrameType.HARNESS_RPC_RES: {
        try {
          const rpcRes = decodeControlPayload(HarnessRpcResSchema, frame.payload);
          const pending = this.pendingCompanionRpcs.get(rpcRes.callId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingCompanionRpcs.delete(rpcRes.callId);
            pending.resolve(rpcRes);
          }
        } catch (err) {
          this.logger.debug({ err }, "[HarnessServer] Uncorrelated or malformed HARNESS_RPC_RES");
        }
        this.emit("harnessRpcRes", { session, frame });
        break;
      }

      default:
        this.emit("frame", { session, frame });
        break;
    }
  }

  private processPeerHandshake(session: PeerSession, frame: DecodedFrame): void {
    let peerHandshake: HelloHandshake;
    try {
      peerHandshake = decodeControlPayload(HelloHandshakeSchema, frame.payload);
    } catch (err) {
      this.logger.warn({ err }, "[HarnessServer] Malformed HELLO_HANDSHAKE payload");
      session.socket.close(4400, "Bad Handshake Payload");
      return;
    }

    this.logger.info(
      { deviceId: peerHandshake.deviceId, capabilities: peerHandshake.capabilities },
      "[HarnessServer] Received HELLO_HANDSHAKE from peer"
    );

    // Look up device by ID or public key in paired devices registry
    const recordById = this.cryptoVault.getPairedDevice(peerHandshake.deviceId);
    const recordByKey = this.cryptoVault.findDeviceByPublicKey(peerHandshake.ed25519PublicKeyHex);

    if (
      recordById &&
      recordById.ed25519PublicKeyHex.toLowerCase() !== peerHandshake.ed25519PublicKeyHex.toLowerCase()
    ) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId },
        "[HarnessServer] Security Violation: Presented public key does not match pinned deviceId"
      );
      session.socket.close(4401, "Unauthorized: Public key mismatch");
      return;
    }

    if (recordByKey && recordByKey.deviceId !== peerHandshake.deviceId) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId, expectedId: recordByKey.deviceId },
        "[HarnessServer] Security Violation: Public key bound to another deviceId"
      );
      session.socket.close(4401, "Unauthorized: Device identity mismatch");
      return;
    }

    let record = recordById ?? recordByKey;

    if (!peerHandshake.authSignatureHex) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId },
        "[HarnessServer] Authentication Failed: Missing cryptographic challenge signature"
      );
      session.socket.close(4401, "Unauthorized: Missing challenge signature");
      return;
    }

    if (
      peerHandshake.authChallengeNonce &&
      peerHandshake.authChallengeNonce !== session.authChallengeNonce
    ) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId },
        "[HarnessServer] Authentication Failed: Stale or mismatched challenge nonce"
      );
      session.socket.close(4401, "Unauthorized: Challenge nonce mismatch");
      return;
    }

    const challengeVerified = this.cryptoVault.verifyHandshakeChallengeResponse({
      harnessDeviceId: this.cryptoVault.getIdentity().deviceId,
      authChallengeNonce: session.authChallengeNonce,
      peerDeviceId: peerHandshake.deviceId,
      peerPublicKeyHex: record ? record.ed25519PublicKeyHex : peerHandshake.ed25519PublicKeyHex,
      signatureHex: peerHandshake.authSignatureHex,
      sharedHmacSecretHex: record?.sharedHmacSecretHex,
    });

    if (!challengeVerified) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId },
        "[HarnessServer] Authentication Failed: Cryptographic challenge verification failed"
      );
      session.socket.close(4401, "Unauthorized: Challenge verification failed");
      return;
    }

    const isLoopbackPeer = this.isLoopbackRemoteAddress(session.remoteAddress);
    const loopbackAutoPairEligible = this.allowLoopbackAutoPair && isLoopbackPeer;

    if (!record && (this.isPairingAllowedNow() || loopbackAutoPairEligible)) {
      if (this.pairingToken && !loopbackAutoPairEligible) {
        const providedBuf = Buffer.from(session.pairingTokenProvided ?? "", "utf-8");
        const expectedBuf = Buffer.from(this.pairingToken, "utf-8");
        if (
          providedBuf.length !== expectedBuf.length ||
          !nodeCrypto.timingSafeEqual(providedBuf, expectedBuf)
        ) {
          this.logger.warn(
            { deviceId: peerHandshake.deviceId, remoteAddress: session.remoteAddress },
            "[HarnessServer] Pairing Denied: Missing or invalid pairing token"
          );
          session.socket.close(4401, "Unauthorized: Pairing token required");
          return;
        }
      }

      // Auto-pairing requires cryptographic Ed25519 proof-of-possession over session nonce
      if (peerHandshake.authSignatureHex.length !== 128) {
        this.logger.warn(
          { deviceId: peerHandshake.deviceId },
          "[HarnessServer] Pairing Denied: Proof-of-possession requires 64-byte Ed25519 signature"
        );
        session.socket.close(4401, "Unauthorized: Pairing requires Ed25519 signature");
        return;
      }

      const claimsRobot =
        peerHandshake.capabilities.includes("screen_128x160") ||
        peerHandshake.capabilities.includes("touch_2fa") ||
        peerHandshake.capabilities.includes("TFT_160X128") ||
        peerHandshake.capabilities.includes("TFT_128X160");
      // Never allow silent loopback auto-pair to self-assign the privileged ROBOT (2FA signer) role;
      // ROBOT enrollment requires an explicit pairing window.
      const isRobot = claimsRobot && this.isPairingAllowedNow() && !loopbackAutoPairEligible;
      const sharedSecretHex = nodeCrypto.randomBytes(32).toString("hex");

      record = this.cryptoVault.registerPairedDevice({
        deviceId: peerHandshake.deviceId,
        deviceName: isRobot ? "Pet Robot" : isLoopbackPeer ? "Desktop Companion" : "Companion App",
        role: isRobot ? "ROBOT" : "COMPANION",
        ed25519PublicKeyHex: peerHandshake.ed25519PublicKeyHex,
        sharedHmacSecretHex: sharedSecretHex,
      });

      this.logger.info(
        {
          deviceId: record.deviceId,
          role: record.role,
          autoPairMode: loopbackAutoPairEligible ? "loopback_ed25519" : "pairing_window",
        },
        "[HarnessServer] Auto-paired new device after Ed25519 challenge-response verification"
      );
    }

    if (!record) {
      this.logger.warn(
        { deviceId: peerHandshake.deviceId, pubKey: peerHandshake.ed25519PublicKeyHex },
        "[HarnessServer] Authentication Failed: Peer device is not paired with Desktop Harness"
      );
      session.socket.close(4401, "Unauthorized: Device not paired");
      return;
    }

    // Authenticate session
    session.authenticated = true;
    session.handshakeCompleted = true;
    session.device = record;
    session.role = record.role;
    if (record.accessRole) {
      session.accessRole = record.accessRole;
    } else if (record.role === "OWNER") {
      session.accessRole = "owner";
    } else if (record.role === "ADMIN") {
      session.accessRole = "admin";
    }
    session.actorUser = record.deviceId;
    this.cryptoVault.updateLastSeen(record.deviceId);

    this.logger.info(
      { sessionId: session.id, deviceId: record.deviceId, role: record.role },
      "[HarnessServer] Peer authenticated successfully via pinned cryptographic key"
    );

    if (record.role === "ROBOT") {
      if (
        this.activeRobotSession &&
        this.activeRobotSession !== session &&
        this.activeRobotSession.socket.readyState === WebSocket.OPEN &&
        this.activeRobotSession.device?.deviceId !== record.deviceId
      ) {
        this.logger.warn(
          {
            existingDeviceId: this.activeRobotSession.device?.deviceId,
            incomingDeviceId: record.deviceId,
          },
          "[HarnessServer] Rejected competing ROBOT session while active robot is still connected"
        );
        session.socket.close(4409, "Conflict: active ROBOT session already connected");
        return;
      }
      this.activeRobotSession = session;

      // Emit MODE_TRANSITION to AGENTIC_CONNECTED in <50ms
      const modeTransition: ModeTransition = {
        targetMode: RobotMode.AGENTIC_CONNECTED,
        companionHost: this.getLocalIpAddress(),
        companionPort: this.port,
        transitionReason: "DESKTOP_HARNESS_DISCOVERY_CONNECT",
      };

      const transitionPayload = encodeControlPayload(ModeTransitionSchema, modeTransition);
      this.sendFrameToSession(session, FrameType.MODE_TRANSITION, transitionPayload);
      this.logger.info(
        { targetMode: "AGENTIC_CONNECTED" },
        "[HarnessServer] Sent MODE_TRANSITION to Robot"
      );
    }

    this.emit("authenticated", session);
  }

  private handleTouch2FAResponse(session: PeerSession, response: Touch2FaResponse): void {
    const hasOpenRobot = Boolean(
      this.activeRobotSession && this.activeRobotSession.socket.readyState === WebSocket.OPEN
    );
    if (
      !session.authenticated ||
      !session.device ||
      (hasOpenRobot && (session !== this.activeRobotSession || session.role !== "ROBOT")) ||
      (!hasOpenRobot && session.role !== "ROBOT" && session.role !== "OWNER" && session.role !== "ADMIN" && session.role !== "COMPANION")
    ) {
      this.logger.warn(
        {
          challengeId: response.challengeId,
          role: session.role,
          deviceId: session.device?.deviceId,
          hasOpenRobot,
        },
        "[HarnessServer] Ignored Touch 2FA response from unauthorized or non-active ROBOT session"
      );
      return;
    }

    const pending = this.pending2Fa.get(response.challengeId);
    if (!pending) {
      this.logger.warn(
        { challengeId: response.challengeId },
        "[HarnessServer] Received 2FA response for unknown/expired challenge"
      );
      return;
    }

    const isVerified = this.cryptoVault.verifyTouch2FAResponse(
      pending.challenge,
      response,
      session.device
    );
    if (!isVerified) {
      this.logger.warn(
        { challengeId: response.challengeId, deviceId: session.device.deviceId },
        "[HarnessServer] Rejected invalid Touch 2FA signature without consuming pending challenge"
      );
      return;
    }

    clearTimeout(pending.timer);
    this.pending2Fa.delete(response.challengeId);

    this.logger.info(
      { challengeId: response.challengeId, decision: response.decision, verified: isVerified },
      "[HarnessServer] Touch 2FA response verified"
    );

    pending.resolve(isVerified);
  }

  private isCommandHmacRequired(): boolean {
    if (this.explicitRequireCommandHmac !== undefined) {
      return this.explicitRequireCommandHmac;
    }
    return process.env["PETBOT_REQUIRE_COMMAND_HMAC"] === "1";
  }

  private pruneExpiredCommandNonces(now: number): void {
    const ttlMs = this.commandHmacMaxSkewMs * 2;
    for (const [nonceKey, ts] of this.usedCommandNonces.entries()) {
      if (now - ts > ttlMs) {
        this.usedCommandNonces.delete(nonceKey);
      }
    }
  }

  private verifyRpcCommandHmac(
    session: PeerSession,
    req: HarnessRpcReq,
    rawObj: Record<string, unknown>
  ): { ok: true; cleanParams: Record<string, any> } | { ok: false; error: string } {
    const params = req.params ?? {};
    const rawSig = rawObj["sig"] ?? rawObj["hmac"] ?? params["sig"] ?? params["hmac"] ?? params["_sig"] ?? params["_hmac"];
    const rawTs = rawObj["ts"] ?? rawObj["timestamp"] ?? params["ts"] ?? params["_ts"];
    const rawNonce = rawObj["nonce"] ?? params["nonce"] ?? params["_nonce"];
    const hasAnyAuthField = rawSig !== undefined || rawTs !== undefined || rawNonce !== undefined;

    if (!this.isCommandHmacRequired() && !hasAnyAuthField) {
      return { ok: true, cleanParams: params };
    }

    if (typeof rawSig !== "string" || !/^[0-9a-fA-F]{64}$/.test(rawSig)) {
      return { ok: false, error: "COMMAND_HMAC_REQUIRED: Missing or malformed 32-byte HMAC-SHA256 signature" };
    }
    const tsNum = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" ? Number(rawTs) : NaN;
    if (!Number.isFinite(tsNum)) {
      return { ok: false, error: "COMMAND_HMAC_REQUIRED: Missing or invalid command timestamp (ts)" };
    }
    if (typeof rawNonce !== "string" || rawNonce.trim().length < 4) {
      return { ok: false, error: "COMMAND_HMAC_REQUIRED: Missing or invalid one-time command nonce" };
    }

    const now = Date.now();
    if (Math.abs(now - tsNum) > this.commandHmacMaxSkewMs) {
      return { ok: false, error: "COMMAND_HMAC_EXPIRED: Command timestamp outside freshness window" };
    }

    const nonceKey = `${session.device?.deviceId ?? session.id}:${rawNonce.trim()}`;
    this.pruneExpiredCommandNonces(now);
    if (this.usedCommandNonces.has(nonceKey)) {
      return { ok: false, error: "COMMAND_HMAC_REPLAY: Duplicate command nonce rejected" };
    }

    const secretHex = session.device?.sharedHmacSecretHex;
    if (!secretHex || !/^[0-9a-fA-F]{64}$/.test(secretHex)) {
      return { ok: false, error: "COMMAND_HMAC_INVALID: Device has no valid shared HMAC secret" };
    }

    const expectedHex = computeCommandHmacHex(secretHex, {
      callId: req.callId,
      method: req.method,
      params,
      ts: tsNum,
      nonce: rawNonce.trim(),
    });
    const providedBuf = Buffer.from(rawSig.toLowerCase(), "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    if (providedBuf.length !== expectedBuf.length || !nodeCrypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, error: "COMMAND_HMAC_INVALID: Command HMAC-SHA256 verification failed" };
    }

    this.usedCommandNonces.set(nonceKey, now);
    return { ok: true, cleanParams: stripHmacMeta(params) };
  }

  private handleHarnessRpcReq(
    session: PeerSession,
    req: HarnessRpcReq,
    seqId: number,
    rawObj: Record<string, unknown> = {}
  ): void {
    this.logger.info({ method: req.method, callId: req.callId }, "[HarnessServer] Incoming RPC request");

    const sendRpcReply = (res: HarnessRpcRes): void => {
      const payload = encodeControlPayload(HarnessRpcResSchema, res);
      this.sendFrameToSession(session, FrameType.HARNESS_RPC_RES, payload, 0, seqId);
    };

    // 1. Sliding-window rate limit per device/session
    const rateKey = session.device?.deviceId ?? session.id;
    const rateDecision = this.rpcRateLimiter.check(rateKey);
    if (!rateDecision.allowed) {
      this.logger.warn(
        { sessionId: session.id, rateKey, retryAfterSec: rateDecision.retryAfterSec },
        "[HarnessServer] WS RPC rate limit exceeded"
      );
      sendRpcReply({
        callId: req.callId,
        success: false,
        result: { code: 4429, retryAfterSec: rateDecision.retryAfterSec },
        error: `RATE_LIMITED (4429): Too many RPC commands. Retry after ${rateDecision.retryAfterSec}s.`,
      });
      return;
    }

    // 2. Per-command HMAC-SHA256 + timestamp freshness (±30s) + replay rejection
    const hmacCheck = this.verifyRpcCommandHmac(session, req, rawObj);
    if (!hmacCheck.ok) {
      this.logger.warn(
        { sessionId: session.id, method: req.method, callId: req.callId, error: hmacCheck.error },
        "[HarnessServer] Rejected RPC command due to HMAC policy"
      );
      sendRpcReply({
        callId: req.callId,
        success: false,
        result: { code: 4401 },
        error: hmacCheck.error,
      });
      return;
    }

    const sanitizedReq: HarnessRpcReq = {
      ...req,
      params: hmacCheck.cleanParams,
    };

    // Standard RPC dispatch (e.g. single tap on PC Telemetry HUD sends media_play_pause)
    let result: Record<string, unknown> = {};
    let success = true;

    if (sanitizedReq.method === "media_play_pause") {
      this.emit("mediaControl", { action: "play_pause", session });
      result = { status: "toggled" };
    } else {
      this.emit("rpcRequest", {
        req: sanitizedReq,
        session,
        reply: sendRpcReply,
      });
      return;
    }

    sendRpcReply({
      callId: sanitizedReq.callId,
      success,
      result,
    });
  }

  private sendFrameToSession(
    session: PeerSession,
    frameType: FrameType,
    payload: Uint8Array,
    flags: number = 0,
    seqId?: number
  ): boolean {
    if (session.socket.readyState !== WebSocket.OPEN) {
      return false;
    }

    const sequenceNumber = seqId ?? (++session.sequenceOut & 0xffff);
    const frameBytes = encodeFrame(frameType, payload, sequenceNumber, flags);

    try {
      session.socket.send(frameBytes, { binary: true });
      return true;
    } catch (err) {
      this.logger.warn({ sessionId: session.id, err }, "[HarnessServer] Failed to send frame");
      return false;
    }
  }

  private handleSocketClose(session: PeerSession, code: number, reason: string): void {
    this.logger.info(
      { sessionId: session.id, code, reason },
      "[HarnessServer] Peer socket closed"
    );

    if (this.activeRobotSession === session) {
      this.activeRobotSession = null;
      this.emit("robotDisconnected", session);
    }

    this.sessions.delete(session.id);
    this.emit("disconnected", session);
  }

  private sweepHeartbeats(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (!session.authenticated) {
        // Disconnect unauthenticated sessions lingering for > 10 seconds
        if (now - session.connectedAt > 10000) {
          this.logger.warn(
            { sessionId: session.id },
            "[HarnessServer] Terminating lingering unauthenticated socket"
          );
          session.socket.close(4408, "Handshake Timeout");
        }
      }
    }
  }

  // --- Bonjour / mDNS Broadcaster ---

  private startMdnsBroadcaster(): void {
    try {
      this.bonjour = new Bonjour();
      this.bonjourService = this.bonjour.publish({
        name: "PetBot Desktop Harness",
        type: "petbot",
        protocol: "tcp",
        port: this.port,
        txt: {
          version: "1.0.0",
          role: "desktop-harness",
          harnessId: this.cryptoVault.getIdentity().deviceId,
          publicKey: this.cryptoVault.getIdentity().ed25519PublicKeyHex,
        },
      });

      this.logger.info(
        { service: "_petbot._tcp.local", port: this.port },
        "[HarnessServer] Bonjour mDNS service advertised"
      );
    } catch (err) {
      this.logger.warn({ err }, "[HarnessServer] Failed to publish Bonjour mDNS service");
    }
  }

  private getLocalIpAddress(): string {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const net of interfaces[name] ?? []) {
        if (net.family === "IPv4" && !net.internal) {
          return net.address;
        }
      }
    }
    return "127.0.0.1";
  }
}
