import { randomBytes, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import {
  DEFAULT_WS_PORT,
  AUDIO_FRAME_BYTES,
  AUDIO_SAMPLES_PER_FRAME,
  AUDIO_SAMPLE_RATE_HZ,
  AUDIO_FRAME_DURATION_MS,
  AUDIO_DOWNLINK_HEADER_SIZE,
  AUDIO_UPLINK_HEADER_SIZE,
  FrameType,
  EmotionId,
  RiskTier,
  decodeFrame,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  encodeAudioUplinkFrame,
  decodeAudioUplinkFrame,
  encodeAudioDownlinkFrame,
  decodeAudioDownlinkFrame,
  SubscriptionEntitlementSyncSchema,
  FrameStreamParser,
  type DecodedFrame,
  type SubscriptionEntitlementSync,
} from "@petbot/protocol";
import {
  deserializeWidgetPacket,
  serializeWidgetPacket,
  type WidgetPacket,
} from "@petbot/widget-schema";
import {
  EntitlementEngine,
  TIER_CAPABILITIES,
  type SubscriptionTier,
  type TierCapabilities,
  type UserAccount,
  type PairedDevice,
  type MintedEntitlements,
  type EntitlementEngineOptions,
} from "./auth/entitlement-engine.js";
import {
  subscriptionRoutes,
  type SubscriptionRoutesOptions,
} from "./routes/subscription-routes.js";
import {
  AudioVisemePipeline,
  UplinkAudioBuffer,
  parseInlineEmotionTags,
  chunkPcmToSyncedDownlinkFrames,
  proceduralFormantSynthesize,
  createWavBuffer,
  EMOTION_GAZE_PRESETS,
  type SpokenEmotionSegment,
  type SyncedAudioDownlinkFrame,
  type CompletedUtterance,
  type UplinkAudioBufferOptions,
  type ChunkPcmDownlinkOptions,
  type ProceduralFormantOptions,
  type PipelineProcessingOptions,
  type TtsSynthesizeCallback,
} from "./voice/audio-viseme-pipeline.js";
import {
  AgenticVoiceBrain,
  PET_PERSONA_PROFILES,
  AGENTIC_TOOL_DEFINITIONS,
  parseEmotionFromTag,
  type PetPersonaId,
  type PersonaProfile,
  type AgenticToolCall,
  type ToolCallExecutionResult,
  type BrainVoiceTurnResult,
  type AgenticVoiceBrainOptions,
  type RobotHabitSnapshot,
  type RobotNoteSnapshot,
  type AutomationSnapshot,
  type RobotEcosystemState,
} from "./voice/agentic-voice-brain.js";
import {
  VoiceGatewayManager,
  registerVoiceGatewayWebSocket,
  type VoiceGatewayWsOptions,
  type VoiceSessionState,
  type SttTranscriberFn,
  type TtsSynthesizerFn,
} from "./voice/voice-gateway-ws.js";
import {
  PartnerOrchestrator,
  type PartnerIntentType,
  type PartnerVoiceTurnResult,
  type PartnerOrchestratorOptions,
  type PartnerExecutionRecord,
} from "./voice/partner-orchestrator.js";
import {
  ZeroCodeCompilerService,
  type GenerateWidgetParams,
  type GenerateWidgetResult,
  type StudioTemplate,
  type LinkedDesktopWorkflow,
  type LinkedDesktopWorkflowStep,
} from "./studio/zero-code-compiler-service.js";
import {
  studioRoutes,
  type StudioRoutesOptions,
  type StudioGenerateRequest,
} from "./routes/studio-routes.js";

export const DEFAULT_GATEWAY_PORT = 8787;

// Export all auth, entitlement, audio DSP, protocol, and studio compiler primitives
export {
  EntitlementEngine,
  TIER_CAPABILITIES,
  subscriptionRoutes,
  ZeroCodeCompilerService,
  studioRoutes,
  AudioVisemePipeline,
  UplinkAudioBuffer,
  parseInlineEmotionTags,
  chunkPcmToSyncedDownlinkFrames,
  proceduralFormantSynthesize,
  createWavBuffer,
  EMOTION_GAZE_PRESETS,
  AgenticVoiceBrain,
  PET_PERSONA_PROFILES,
  AGENTIC_TOOL_DEFINITIONS,
  parseEmotionFromTag,
  VoiceGatewayManager,
  registerVoiceGatewayWebSocket,
  PartnerOrchestrator,
  type PartnerIntentType,
  type PartnerVoiceTurnResult,
  type PartnerOrchestratorOptions,
  type PartnerExecutionRecord,
  AUDIO_FRAME_BYTES,
  AUDIO_SAMPLES_PER_FRAME,
  AUDIO_SAMPLE_RATE_HZ,
  AUDIO_FRAME_DURATION_MS,
  AUDIO_DOWNLINK_HEADER_SIZE,
  AUDIO_UPLINK_HEADER_SIZE,
  FrameType,
  EmotionId,
  RiskTier,
  decodeFrame,
  encodeFrame,
  encodeControlPayload,
  decodeControlPayload,
  encodeAudioUplinkFrame,
  decodeAudioUplinkFrame,
  encodeAudioDownlinkFrame,
  decodeAudioDownlinkFrame,
  SubscriptionEntitlementSyncSchema,
  FrameStreamParser,
  deserializeWidgetPacket,
  serializeWidgetPacket,
  type DecodedFrame,
  type SubscriptionEntitlementSync,
  type WidgetPacket,
  type SubscriptionTier,
  type TierCapabilities,
  type UserAccount,
  type PairedDevice,
  type MintedEntitlements,
  type EntitlementEngineOptions,
  type SubscriptionRoutesOptions,
  type StudioRoutesOptions,
  type StudioGenerateRequest,
  type GenerateWidgetParams,
  type GenerateWidgetResult,
  type StudioTemplate,
  type LinkedDesktopWorkflow,
  type LinkedDesktopWorkflowStep,
  type SpokenEmotionSegment,
  type SyncedAudioDownlinkFrame,
  type CompletedUtterance,
  type UplinkAudioBufferOptions,
  type ChunkPcmDownlinkOptions,
  type ProceduralFormantOptions,
  type PipelineProcessingOptions,
  type TtsSynthesizeCallback,
  type PetPersonaId,
  type PersonaProfile,
  type AgenticToolCall,
  type ToolCallExecutionResult,
  type BrainVoiceTurnResult,
  type AgenticVoiceBrainOptions,
  type RobotHabitSnapshot,
  type RobotNoteSnapshot,
  type AutomationSnapshot,
  type RobotEcosystemState,
  type VoiceGatewayWsOptions,
  type VoiceSessionState,
  type SttTranscriberFn,
  type TtsSynthesizerFn,
};

// ============================================================================
// Device Session & Gateway Router
// ============================================================================

export interface DeviceSession {
  readonly deviceId: string;
  readonly connectedAt: Date;
  lastSequenceNumber: number;
  totalAudioFrames: number;
  socket?: WebSocket | undefined;
}

export class CloudGatewayRouter {
  private readonly sessions = new Map<string, DeviceSession>();
  private readonly defaultPort: number;

  constructor(port: number = DEFAULT_WS_PORT) {
    this.defaultPort = port;
  }

  public getPort(): number {
    return this.defaultPort;
  }

  public registerDevice(deviceId: string): DeviceSession {
    const existing = this.sessions.get(deviceId);
    if (existing) {
      return existing;
    }

    const session: DeviceSession = {
      deviceId,
      connectedAt: new Date(),
      lastSequenceNumber: 0,
      totalAudioFrames: 0,
    };
    this.sessions.set(deviceId, session);
    return session;
  }

  public unregisterDevice(deviceId: string): boolean {
    return this.sessions.delete(deviceId);
  }

  public getSession(deviceId: string): DeviceSession | undefined {
    return this.sessions.get(deviceId);
  }

  public attachWebSocket(deviceId: string, socket: WebSocket): DeviceSession {
    let session = this.sessions.get(deviceId);
    if (!session) {
      session = this.registerDevice(deviceId);
    }
    if (session.socket && session.socket !== socket && session.socket.readyState === 1) {
      try {
        session.socket.close(4000, "Superseded by newer connection");
      } catch {
        // Ignore stale close error
      }
    }
    session.socket = socket;
    return session;
  }

  public detachWebSocket(deviceId: string, socket?: WebSocket): void {
    const session = this.sessions.get(deviceId);
    if (session && (!socket || session.socket === socket)) {
      session.socket = undefined;
    }
  }

  public getWebSocket(deviceId: string): WebSocket | undefined {
    return this.sessions.get(deviceId)?.socket;
  }

  public pushFrameToDevice(deviceId: string, frame: Uint8Array): boolean {
    const session = this.sessions.get(deviceId);
    if (session?.socket && session.socket.readyState === 1 /* OPEN */) {
      session.socket.send(frame);
      return true;
    }
    return false;
  }

  public broadcastFrameToUserDevices(deviceIds: string[], frame: Uint8Array): number {
    let sent = 0;
    for (const devId of deviceIds) {
      if (this.pushFrameToDevice(devId, frame)) {
        sent += 1;
      }
    }
    return sent;
  }

  public getAllActiveDeviceIds(): string[] {
    const active: string[] = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.socket && session.socket.readyState === 1) {
        active.push(id);
      }
    }
    return active;
  }

  public handleInboundFrame(
    deviceId: string,
    frameBuffer: Uint8Array
  ): {
    frame: DecodedFrame;
    widgetPayload?: WidgetPacket | undefined;
  } {
    const frame = decodeFrame(frameBuffer);
    const session = this.sessions.get(deviceId);

    if (session) {
      session.lastSequenceNumber = frame.header.seqId;
      if (frame.header.frameType === FrameType.AUDIO_UPLINK_FRAME) {
        session.totalAudioFrames += 1;
      }
    }

    let widgetPayload: WidgetPacket | undefined;
    if (frame.header.frameType === FrameType.WIDGET_DEPLOY) {
      widgetPayload = deserializeWidgetPacket(frame.payload);
    }

    return { frame, widgetPayload };
  }

  public createAckFrame(sequence: number): Uint8Array {
    return encodeFrame(FrameType.HEARTBEAT_PONG, new Uint8Array(0), sequence);
  }
}

// ============================================================================
// Cloud Gateway Fastify Server Factory
// ============================================================================

export interface CloudGatewayServerOptions {
  port?: number | undefined;
  host?: string | undefined;
  jwtSecret?: string | undefined;
  stripeWebhookSecret?: string | undefined;
  revenueCatWebhookSecret?: string | undefined;
  adminApiKey?: string | undefined;
  pairingApiKey?: string | undefined;
  requireVoiceCommandAuth?: boolean | undefined;
  corsOrigin?:
    | boolean
    | string
    | string[]
    | ((origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => void)
    | undefined;
  logger?: boolean | undefined;
  entitlementEngine?: EntitlementEngine | undefined;
  gatewayRouter?: CloudGatewayRouter | undefined;
  compilerService?: ZeroCodeCompilerService | undefined;
}

export interface CloudGatewayServerInstance {
  readonly app: FastifyInstance;
  readonly router: CloudGatewayRouter;
  readonly engine: EntitlementEngine;
  readonly voiceGatewayManager: VoiceGatewayManager;
  readonly compilerService: ZeroCodeCompilerService;
  readonly adminApiKey: string;
  readonly stripeWebhookSecret: string;
  readonly revenueCatWebhookSecret: string;
  start: (port?: number, host?: string) => Promise<string>;
  stop: () => Promise<void>;
}

function safeEqualSecret(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isAllowedDefaultCorsOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  const extra = (process.env["ALLOWED_CORS_ORIGINS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) {
    return true;
  }
  if (/^(?:capacitor|ionic):\/\/localhost$/i.test(origin)) {
    return true;
  }
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(origin)) {
    try {
      const parsed = new URL(origin);
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      return port >= 1 && port <= 65535;
    } catch {
      return false;
    }
  }
  return false;
}

export async function createCloudGatewayServer(
  options?: CloudGatewayServerOptions
): Promise<CloudGatewayServerInstance> {
  const isProd = process.env["NODE_ENV"] === "production";
  const engine =
    options?.entitlementEngine ??
    new EntitlementEngine({
      jwtSecret: options?.jwtSecret,
    });

  const adminApiKey =
    options?.adminApiKey ??
    process.env["PETBOT_ADMIN_API_KEY"] ??
    (isProd ? "" : randomBytes(24).toString("hex"));
  const pairingApiKey =
    options?.pairingApiKey ??
    process.env["PETBOT_PAIRING_API_KEY"] ??
    adminApiKey;
  const stripeWebhookSecret =
    options?.stripeWebhookSecret ??
    process.env["STRIPE_WEBHOOK_SECRET"] ??
    "";
  const revenueCatWebhookSecret =
    options?.revenueCatWebhookSecret ??
    process.env["REVENUECAT_WEBHOOK_SECRET"] ??
    "";

  const router =
    options?.gatewayRouter ??
    new CloudGatewayRouter(options?.port ?? DEFAULT_GATEWAY_PORT);

  const compilerService =
    options?.compilerService ?? new ZeroCodeCompilerService();

  const app = Fastify({
    logger: options?.logger ?? false,
  });

  // 1. Cross-Origin Resource Sharing (strict allowlist by default instead of wildcard reflection)
  await app.register(cors, {
    origin:
      options?.corsOrigin ??
      ((origin, cb) => {
        cb(null, isAllowedDefaultCorsOrigin(origin));
      }),
    credentials: true,
  });

  // 2. High-performance WebSocket Plugin
  await app.register(websocket, {
    options: {
      maxPayload: 1048576, // 1MB frame buffer limit
    },
  });

  // 3. Register Subscription & Entitlement API Routes
  await app.register(subscriptionRoutes, {
    entitlementEngine: engine,
    gatewayRouter: router,
    stripeWebhookSecret,
    revenueCatWebhookSecret,
    adminApiKey,
    pairingApiKey,
  });

  // 4. Register Zero-Code Widget & Workflow Studio API Routes
  await app.register(studioRoutes, {
    compilerService,
    entitlementEngine: engine,
  });

  // 5. Health and Status Diagnostic Endpoint
  app.get("/health", async () => {
    return {
      status: "ok",
      service: "petbot-cloud-gateway",
      activeSessions: router.getAllActiveDeviceIds().length,
      timestamp: new Date().toISOString(),
    };
  });

  app.post("/api/v1/nvidia/chat/completions", async (req, reply) => {
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const jwtHeader = typeof req.headers["x-petbot-jwt"] === "string" ? req.headers["x-petbot-jwt"].trim() : "";
    const proxyToken = (process.env["PETBOT_NVIDIA_PROXY_TOKEN"] || "").trim();
    const requireAuth = options?.requireVoiceCommandAuth ?? isProd;

    if (proxyToken) {
      const providedProxyTok =
        typeof req.headers["x-petbot-proxy-token"] === "string"
          ? req.headers["x-petbot-proxy-token"].trim()
          : !bearer.startsWith("nvapi-")
            ? bearer
            : "";
      const a = Buffer.from(providedProxyTok, "utf-8");
      const b = Buffer.from(proxyToken, "utf-8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return reply.code(401).send({ error: "Unauthorized: Invalid gateway proxy token" });
      }
    } else if (requireAuth) {
      const candidateJwt = jwtHeader || (bearer && !bearer.startsWith("nvapi-") ? bearer : "");
      if (!candidateJwt) {
        return reply.code(401).send({ error: "Unauthorized: Missing Bearer JWT" });
      }
      try {
        await engine.verifyEntitlementJwt(candidateJwt);
      } catch {
        return reply.code(401).send({ error: "Unauthorized: Invalid Bearer JWT" });
      }
    }

    const userNvKey = bearer.startsWith("nvapi-") ? bearer : "";
    const nvKey = (userNvKey || process.env["NVIDIA_API_KEY"] || "").trim();
    if (!nvKey) {
      return reply.code(401).send({ error: "Missing NVIDIA API key" });
    }
    try {
      const upstream = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${nvKey}`,
        },
        body: JSON.stringify(req.body ?? {}),
        signal: AbortSignal.timeout(25000),
      });
      const text = await upstream.text();
      return reply
        .code(upstream.status)
        .type(upstream.headers.get("content-type") || "application/json")
        .send(text);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: msg });
    }
  });

  // 5b. Live Gemini Cross-Widget Voice & Command Endpoint
  const commandBrain = new AgenticVoiceBrain();
  app.post("/api/v1/voice/command", async (req, reply) => {
    const authHeader = req.headers.authorization;
    const requireAuth = options?.requireVoiceCommandAuth ?? isProd;
    let verifiedClaims: Awaited<ReturnType<EntitlementEngine["verifyEntitlementJwt"]>> | undefined;

    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.substring(7).trim();
      try {
        verifiedClaims = await engine.verifyEntitlementJwt(token);
      } catch {
        return reply.code(401).send({ error: "Unauthorized: Invalid Bearer JWT" });
      }
    } else if (requireAuth) {
      return reply.code(401).send({ error: "Unauthorized: Missing Bearer JWT" });
    }

    const verifiedDeviceId = verifiedClaims?.deviceId;

    try {
      const body = (req.body as Record<string, unknown>) ?? {};
      const text = typeof body["text"] === "string" ? body["text"].trim() : "";
      if (!text) {
        return reply.code(400).send({ error: "Missing required 'text' command" });
      }

      const persona = body["persona"] as PetPersonaId | undefined;
      if (persona && PET_PERSONA_PROFILES[persona]) {
        commandBrain.setPersona(persona);
      }

      const requestedDeviceId =
        typeof body["deviceId"] === "string" ? body["deviceId"].trim() : undefined;
      if (verifiedClaims && requestedDeviceId && verifiedClaims.deviceId !== requestedDeviceId) {
        const regDevice = engine.getDevice(requestedDeviceId);
        if (!regDevice || regDevice.ownerUserId !== verifiedClaims.sub) {
          return reply.code(403).send({ error: "Forbidden: Token deviceId mismatch" });
        }
      }
      const deviceId = requestedDeviceId ?? verifiedDeviceId;
      const statePatch = body["statePatch"] as Partial<RobotEcosystemState> | undefined;

      const turnResult = await commandBrain.processUserUtterance(text, {
        ...(deviceId ? { deviceId } : {}),
        ...(statePatch ? { statePatch } : {}),
      });

      let pushedToDevice = 0;
      for (const frame of turnResult.framesToSend) {
        if (deviceId && router.pushFrameToDevice(deviceId, frame)) {
          pushedToDevice++;
        } else if (!verifiedClaims && !verifiedDeviceId) {
          for (const activeId of router.getAllActiveDeviceIds()) {
            if (router.pushFrameToDevice(activeId, frame)) pushedToDevice++;
          }
        }
      }

      return {
        success: true,
        spokenText: turnResult.spokenText,
        emotionId: turnResult.emotionId,
        persona: turnResult.persona,
        toolCalls: turnResult.toolCallsExecuted.map((t) => ({
          toolName: t.toolName,
          success: t.success,
          resultMessage: t.resultMessage,
          data: t.data,
        })),
        framesGenerated: turnResult.framesToSend.length,
        framesDispatched: pushedToDevice,
        ecosystemState: commandBrain.getEcosystemState(),
      };
    } catch (err: unknown) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Failed to process voice command",
      });
    }
  });

  // 6. Binary Frame WebSocket Stream Endpoints (JWT Authenticated + Error Guarded)
  interface AuthenticatedWsRequest extends FastifyRequest {
    verifiedWsDeviceId?: string | undefined;
  }

  async function authenticateDeviceWsUpgrade(
    req: FastifyRequest,
    targetDeviceId?: string
  ): Promise<{ ok: true; deviceId: string } | { ok: false; code: number; error: string }> {
    const cleanTargetId = typeof targetDeviceId === "string" ? targetDeviceId.trim() : undefined;
    if (cleanTargetId && cleanTargetId.length > 128) {
      return { ok: false, code: 400, error: "Invalid deviceId" };
    }

    const adminHeader = req.headers["x-petbot-admin-key"];
    if (
      adminApiKey &&
      typeof adminHeader === "string" &&
      safeEqualSecret(adminHeader.trim(), adminApiKey)
    ) {
      return {
        ok: true,
        deviceId: cleanTargetId || `robot-esp32-${Date.now()}`,
      };
    }

    const query = (req.query as Record<string, string>) ?? {};
    const authHeader = req.headers.authorization;
    let token = typeof query["token"] === "string" ? query["token"] : undefined;
    if (!token && typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7).trim();
    }

    if (!token) {
      return { ok: false, code: 401, error: "Unauthorized: Missing JWT token" };
    }

    try {
      const claims = await engine.verifyEntitlementJwt(token);
      const resolvedDeviceId = cleanTargetId || claims.deviceId;
      if (!resolvedDeviceId) {
        return { ok: false, code: 403, error: "Forbidden: Missing deviceId claim" };
      }
      if (cleanTargetId && claims.deviceId !== cleanTargetId) {
        const regDevice = engine.getDevice(cleanTargetId);
        if (!regDevice || regDevice.ownerUserId !== claims.sub) {
          return { ok: false, code: 403, error: "Forbidden: Token not authorized for device" };
        }
      }
      return { ok: true, deviceId: resolvedDeviceId };
    } catch {
      return { ok: false, code: 401, error: "Unauthorized: Invalid or expired JWT token" };
    }
  }

  function setupWebSocketHandler(socket: WebSocket, deviceId: string) {
    router.attachWebSocket(deviceId, socket);

    const streamParser = new FrameStreamParser({
      zeroCopy: true,
    });
    let rateWindowStartMs = Date.now();
    let messagesInWindow = 0;

    streamParser.onFrame((frame) => {
      try {
        // Feed frame to router session tracking
        const encoded = encodeFrame(
          frame.header.frameType,
          frame.payload,
          frame.header.seqId,
          frame.header.flags
        );
        router.handleInboundFrame(deviceId, encoded);

        // Automatic Pong on Ping
        if (frame.header.frameType === FrameType.HEARTBEAT_PING) {
          const pong = router.createAckFrame(frame.header.seqId);
          if (socket.readyState === 1) {
            socket.send(pong);
          }
        }
      } catch {
        // Ignore malformed frame payload instead of crashing gateway
      }
    });

    streamParser.onError(() => {
      // Malformed frame checksum/framing safely ignored
    });

    socket.on("message", (raw: unknown, isBinary: boolean) => {
      const now = Date.now();
      if (now - rateWindowStartMs >= 1000) {
        rateWindowStartMs = now;
        messagesInWindow = 0;
      }
      messagesInWindow += 1;
      if (messagesInWindow > 300) {
        if (socket.readyState === 1) {
          socket.close(4429, "Rate limit exceeded");
        }
        return;
      }

      if (isBinary && raw) {
        let buffer: Uint8Array;
        if (raw instanceof Uint8Array) {
          buffer = raw;
        } else if (raw instanceof ArrayBuffer) {
          buffer = new Uint8Array(raw);
        } else if (Buffer.isBuffer(raw)) {
          buffer = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        } else {
          return;
        }
        if (buffer.byteLength > 1048576) {
          if (socket.readyState === 1) {
            socket.close(1009, "Frame exceeds maximum allowed size");
          }
          return;
        }
        try {
          streamParser.push(buffer);
        } catch {
          // Malformed stream chunk safely ignored
        }
      }
    });

    socket.on("close", () => {
      router.detachWebSocket(deviceId, socket);
    });

    socket.on("error", () => {
      router.detachWebSocket(deviceId, socket);
    });
  }

  app.get(
    "/ws",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const query = (req.query as Record<string, string>) ?? {};
        const authRes = await authenticateDeviceWsUpgrade(req, query["deviceId"]);
        if (!authRes.ok) {
          return reply.code(authRes.code).send({ error: authRes.error });
        }
        (req as AuthenticatedWsRequest).verifiedWsDeviceId = authRes.deviceId;
      },
    },
    (socket, req) => {
      const deviceId = (req as AuthenticatedWsRequest).verifiedWsDeviceId;
      if (!deviceId) {
        socket.close(4401, "Unauthorized");
        return;
      }
      setupWebSocketHandler(socket, deviceId);
    }
  );

  app.get(
    "/ws/device/:deviceId",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const params = req.params as { deviceId: string };
        const authRes = await authenticateDeviceWsUpgrade(req, params.deviceId);
        if (!authRes.ok) {
          return reply.code(authRes.code).send({ error: authRes.error });
        }
        (req as AuthenticatedWsRequest).verifiedWsDeviceId = authRes.deviceId;
      },
    },
    (socket, req) => {
      const deviceId = (req as AuthenticatedWsRequest).verifiedWsDeviceId;
      if (!deviceId) {
        socket.close(4401, "Unauthorized");
        return;
      }
      setupWebSocketHandler(socket, deviceId);
    }
  );

  // 7. Real-Time Bi-Directional Voice Stream WebSocket Endpoint
  const voiceGatewayManager = registerVoiceGatewayWebSocket(app, {
    entitlementEngine: engine,
  });

  const serverInstance: CloudGatewayServerInstance = {
    app,
    router,
    engine,
    voiceGatewayManager,
    compilerService,
    adminApiKey,
    stripeWebhookSecret,
    revenueCatWebhookSecret,
    start: async (port?: number, host = "0.0.0.0") => {
      const listenPort = port ?? options?.port ?? DEFAULT_GATEWAY_PORT;
      const address = await app.listen({ port: listenPort, host });
      return address;
    },
    stop: async () => {
      await app.close();
    },
  };

  return serverInstance;
}

export const buildCloudGatewayServer = createCloudGatewayServer;

// Standalone execution trigger
const isDirectEntry =
  typeof process !== "undefined" &&
  process.env["NODE_ENV"] !== "test" &&
  process.argv[1] &&
  (pathToFileURL(process.argv[1]).href === import.meta.url ||
    process.argv[1].replace(/\\/g, "/").endsWith("src/index.ts") ||
    process.argv[1].replace(/\\/g, "/").endsWith("dist/index.js"));

if (isDirectEntry) {
  const port = parseInt(process.env["PORT"] ?? `${DEFAULT_GATEWAY_PORT}`, 10);
  createCloudGatewayServer({ logger: true, port })
    .then((srv) => srv.start(port))
    .then((address) => {
      console.log(`[CloudGateway] Server running on ${address}`);
    })
    .catch((err) => {
      console.error("[CloudGateway] Startup error:", err);
      process.exit(1);
    });
}
