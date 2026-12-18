import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import {
  EntitlementEngine,
  type EntitlementJwtClaims,
  type SubscriptionTier,
  type TierCapabilities,
} from "../auth/entitlement-engine.js";
import type { CloudGatewayRouter } from "../index.js";

export interface SubscriptionRoutesOptions {
  readonly entitlementEngine: EntitlementEngine;
  readonly gatewayRouter?: CloudGatewayRouter | undefined;
  readonly stripeWebhookSecret?: string | undefined;
  readonly revenueCatWebhookSecret?: string | undefined;
  readonly adminApiKey?: string | undefined;
  readonly pairingApiKey?: string | undefined;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds = 300
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }

  let timestamp = "";
  const v1Signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.split("=", 2);
    if (!k || !v) continue;
    const key = k.trim();
    const val = v.trim();
    if (key === "t") {
      timestamp = val;
    } else if (key === "v1") {
      v1Signatures.push(val);
    }
  }

  if (!timestamp || !/^\d+$/.test(timestamp) || v1Signatures.length === 0) {
    return false;
  }

  const tsNum = Number(timestamp);
  if (!Number.isSafeInteger(tsNum)) {
    return false;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > toleranceSeconds) {
    return false;
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const expectedHex = createHmac("sha256", secret).update(signedPayload).digest("hex");
  return v1Signatures.some(
    (sig) => /^[0-9a-f]{64}$/i.test(sig) && constantTimeStringEqual(expectedHex, sig.toLowerCase())
  );
}

function verifyRevenueCatWebhookAuth(
  request: FastifyRequest,
  rawBody: string,
  secret: string
): boolean {
  if (!secret) {
    return false;
  }

  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7).trim();
    if (constantTimeStringEqual(token, secret)) {
      return true;
    }
  }

  const sigHeader = request.headers["x-revenuecat-signature"];
  if (typeof sigHeader === "string") {
    const normalizedSig = sigHeader.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(normalizedSig)) {
      const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
      if (constantTimeStringEqual(expectedHex, normalizedSig)) {
        return true;
      }
    }
  }

  return false;
}

// ============================================================================
// Request Validation Schemas
// ============================================================================

const RegisterDeviceSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  deviceId: z.string().min(1, "deviceId is required"),
  email: z.string().email().optional(),
  devicePublicKeyHex: z.string().optional(),
});

const DevActivateProSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  deviceId: z.string().optional(),
  persona: z.enum(["Default", "Nova", "Atlas", "Pixel"]).optional(),
});

const DevDeactivateProSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  deviceId: z.string().optional(),
});

const SetPersonaSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  persona: z.string().min(1, "persona is required"),
});

// ============================================================================
// Subscription & Billing Fastify Route Plugin
// ============================================================================

export async function subscriptionRoutes(
  fastify: FastifyInstance,
  options: SubscriptionRoutesOptions
): Promise<void> {
  const engine = options.entitlementEngine;
  const router = options.gatewayRouter;
  const stripeWebhookSecret =
    options.stripeWebhookSecret ?? process.env["STRIPE_WEBHOOK_SECRET"] ?? "";
  const revenueCatWebhookSecret =
    options.revenueCatWebhookSecret ?? process.env["REVENUECAT_WEBHOOK_SECRET"] ?? "";
  const adminApiKey =
    options.adminApiKey ?? process.env["PETBOT_ADMIN_API_KEY"] ?? "";
  const pairingApiKey =
    options.pairingApiKey ?? process.env["PETBOT_PAIRING_API_KEY"] ?? adminApiKey;

  // Preserve exact raw JSON payload bytes inside this plugin scope for Stripe HMAC verification
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (request, body: Buffer, done) => {
      (request as FastifyRequest & { rawBody?: string }).rawBody = body.toString("utf-8");
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body.toString("utf-8")));
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  function hasValidKey(
    request: FastifyRequest,
    expectedKey: string,
    allowedHeaders: ReadonlyArray<"x-petbot-admin-key" | "x-petbot-pairing-key"> = [
      "x-petbot-admin-key",
    ]
  ): boolean {
    if (!expectedKey) {
      return false;
    }
    for (const headerName of allowedHeaders) {
      const headerKey = request.headers[headerName];
      if (typeof headerKey === "string" && constantTimeStringEqual(headerKey.trim(), expectedKey)) {
        return true;
      }
    }
    const authHeader = request.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const token = authHeader.substring(7).trim();
      if (constantTimeStringEqual(token, expectedKey)) {
        return true;
      }
    }
    return false;
  }

  async function extractVerifiedJwtClaims(
    request: FastifyRequest
  ): Promise<EntitlementJwtClaims | null> {
    const authHeader = request.headers.authorization;
    const query = (request.query as Record<string, string> | undefined) ?? {};
    let token = typeof query["token"] === "string" ? query["token"] : undefined;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7).trim();
    }
    if (!token) {
      return null;
    }
    try {
      return await engine.verifyEntitlementJwt(token);
    } catch {
      return null;
    }
  }

  /**
   * Helper: Push live FrameType.SUBSCRIPTION_ENTITLEMENT_SYNC binary frame to active device socket
   */
  async function notifyDeviceEntitlementSync(
    userId: string,
    deviceId: string,
    tier: SubscriptionTier,
    persona?: string
  ): Promise<Uint8Array | undefined> {
    const entitlements = await engine.mintEntitlementToken(
      userId,
      deviceId,
      tier,
      persona
    );

    if (router) {
      router.pushFrameToDevice(deviceId, entitlements.binaryFrame);
    }
    return entitlements.binaryFrame;
  }

  // --------------------------------------------------------------------------
  // 1. POST /api/v1/auth/register-device
  // Pairs an ESP32-S3 deviceId to a user account and returns initial FREE tokens.
  // Requires pairing/admin key or an authenticated user JWT matching userId.
  // --------------------------------------------------------------------------
  fastify.post(
    "/api/v1/auth/register-device",
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (process.env["NODE_ENV"] === "production") {
        return reply.code(403).send({
          error: "Device pairing route is disabled in production",
        });
      }

      const claims = await extractVerifiedJwtClaims(request);
      const isAuthorizedPairing =
        hasValidKey(request, pairingApiKey, ["x-petbot-pairing-key"]) ||
        hasValidKey(request, adminApiKey, ["x-petbot-admin-key"]);

      if (!isAuthorizedPairing && !claims) {
        return reply.code(401).send({
          error: "Unauthorized: Provide valid Bearer JWT or pairing credentials",
        });
      }

      const parseResult = RegisterDeviceSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "Invalid request payload",
          details: parseResult.error.format(),
        });
      }

      const { userId, deviceId, email, devicePublicKeyHex } = parseResult.data;

      if (!isAuthorizedPairing && claims && claims.sub !== userId) {
        return reply.code(403).send({
          error: "Forbidden: Token subject does not match userId",
        });
      }

      // Prevent hijacking a device already paired to another user account
      const existingDevice = engine.getDevice(deviceId);
      if (existingDevice && existingDevice.ownerUserId !== userId) {
        return reply.code(409).send({
          error: "Conflict: Device is already registered to another user",
        });
      }

      // Register user and pair device in Entitlement Engine
      engine.registerUser(userId, email);
      engine.registerDevice(userId, deviceId, devicePublicKeyHex);

      const user = engine.getUser(userId)!;
      const entitlements = await engine.mintEntitlementToken(
        userId,
        deviceId,
        user.tier,
        user.activePersona
      );

      return reply.code(200).send({
        success: true,
        paired: true,
        userId,
        deviceId,
        tier: user.tier,
        capabilities: entitlements.capabilities,
        jwt: entitlements.jwt,
        expiresAt: entitlements.expiresAt,
        syncPayload: entitlements.syncPayload,
        binarySyncFrameBase64: Buffer.from(entitlements.binaryFrame).toString("base64"),
      });
    }
  );

  // --------------------------------------------------------------------------
  // 2. POST /api/v1/billing/webhook
  // Handles Stripe and RevenueCat webhook events with strict cryptographic verification.
  // --------------------------------------------------------------------------
  fastify.post(
    "/api/v1/billing/webhook",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body as Record<string, any>;
      if (!body || typeof body !== "object") {
        return reply.code(400).send({ error: "Missing webhook payload" });
      }

      const rawBody =
        (request as FastifyRequest & { rawBody?: string }).rawBody ?? JSON.stringify(body);
      const isStripePayload = typeof body["type"] === "string" && Boolean(body["data"]?.["object"]);
      const isRevenueCatPayload = Boolean(body["event"] && typeof body["event"]["type"] === "string");

      if (isStripePayload && isRevenueCatPayload) {
        return reply.code(400).send({ error: "Ambiguous dual webhook payload format" });
      }
      if (!isStripePayload && !isRevenueCatPayload) {
        return reply.code(400).send({ error: "Unrecognized webhook payload format" });
      }

      if (isStripePayload) {
        if (!stripeWebhookSecret) {
          return reply.code(503).send({ error: "Stripe webhook secret is not configured" });
        }
        const stripeSig = request.headers["stripe-signature"];
        const sigStr = Array.isArray(stripeSig) ? stripeSig[0] : stripeSig;
        if (!verifyStripeWebhookSignature(rawBody, sigStr, stripeWebhookSecret)) {
          return reply.code(401).send({ error: "Invalid Stripe webhook signature" });
        }
      } else if (isRevenueCatPayload) {
        if (!revenueCatWebhookSecret) {
          return reply.code(503).send({ error: "RevenueCat webhook secret is not configured" });
        }
        if (!verifyRevenueCatWebhookAuth(request, rawBody, revenueCatWebhookSecret)) {
          return reply.code(401).send({ error: "Invalid RevenueCat webhook authorization" });
        }
      }

      let eventType = "unknown";
      let targetUserId: string | undefined;
      let targetTier: SubscriptionTier | undefined;

      // --- Stripe Webhook Event Detection ---
      if (isStripePayload) {
        eventType = body["type"];
        const obj = body["data"]["object"];

        if (eventType === "checkout.session.completed") {
          targetUserId =
            obj["client_reference_id"] ||
            obj["metadata"]?.["userId"] ||
            obj["customer_email"];

          if (!targetUserId && obj["customer"]) {
            const existing = engine.getUserByStripeCustomer(obj["customer"]);
            targetUserId = existing?.userId;
          }

          if (targetUserId) {
            targetTier = "PRO";
            engine.updateUserTier(targetUserId, "PRO", {
              customerId: obj["customer"],
              subscriptionId: obj["subscription"],
            });
          }
        } else if (
          eventType === "customer.subscription.deleted" ||
          eventType === "customer.subscription.updated"
        ) {
          const customerId = obj["customer"];
          const status = obj["status"];
          const user = customerId ? engine.getUserByStripeCustomer(customerId) : undefined;

          if (user) {
            targetUserId = user.userId;
            if (eventType === "customer.subscription.deleted" || status === "canceled" || status === "unpaid") {
              targetTier = "FREE";
              engine.updateUserTier(user.userId, "FREE");
            } else if (status === "active") {
              targetTier = "PRO";
              engine.updateUserTier(user.userId, "PRO", {
                customerId,
                subscriptionId: obj["id"],
              });
            }
          }
        }
      }
      // --- RevenueCat Webhook Event Detection ---
      else if (isRevenueCatPayload) {
        const rcEvent = body["event"];
        eventType = rcEvent["type"];
        const appUserId = rcEvent["app_user_id"];

        if (appUserId) {
          targetUserId = appUserId;
          if (
            eventType === "INITIAL_PURCHASE" ||
            eventType === "RENEWAL" ||
            eventType === "UNCANCELLATION" ||
            eventType === "PRODUCT_CHANGE"
          ) {
            targetTier = "PRO";
            engine.updateUserTier(appUserId, "PRO");
          } else if (eventType === "CANCELLATION" || eventType === "EXPIRATION") {
            targetTier = "FREE";
            engine.updateUserTier(appUserId, "FREE");
          }
        }
      }

      // If user tier was modified, push live SUBSCRIPTION_ENTITLEMENT_SYNC frames
      let notifiedDevicesCount = 0;
      if (targetUserId && targetTier) {
        const user = engine.getUser(targetUserId);
        const devices = engine.getDevicesForUser(targetUserId);

        for (const dev of devices) {
          await notifyDeviceEntitlementSync(
            targetUserId,
            dev.deviceId,
            targetTier,
            user?.activePersona
          );
          notifiedDevicesCount += 1;
        }
      }

      return reply.code(200).send({
        received: true,
        eventType,
        userId: targetUserId,
        updatedTier: targetTier,
        notifiedDevicesCount,
      });
    }
  );

  // --------------------------------------------------------------------------
  // 3. POST /api/v1/billing/dev-activate-pro
  // Guarded developer/demo endpoint (blocked in production, requires admin key)
  // --------------------------------------------------------------------------
  fastify.post(
    "/api/v1/billing/dev-activate-pro",
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (process.env["NODE_ENV"] === "production") {
        return reply.code(403).send({ error: "Developer billing routes are disabled in production" });
      }
      if (!hasValidKey(request, adminApiKey)) {
        return reply.code(401).send({ error: "Unauthorized: Valid admin API key required" });
      }

      const parseResult = DevActivateProSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "Invalid request payload",
          details: parseResult.error.format(),
        });
      }

      const { userId, deviceId, persona } = parseResult.data;

      // Upgrade user to PRO in-memory
      const user = engine.updateUserTier(userId, "PRO");
      if (persona) {
        engine.updateUserPersona(userId, persona);
      }

      // Determine target device
      let targetDeviceId = deviceId;
      if (!targetDeviceId) {
        const devs = engine.getDevicesForUser(userId);
        targetDeviceId = devs[0]?.deviceId ?? "robot-esp32-default";
      }

      // Mint PRO entitlements with custom persona
      const entitlements = await engine.mintEntitlementToken(
        userId,
        targetDeviceId,
        "PRO",
        user.activePersona
      );

      // Beam live frame directly to active WebSocket session if connected
      if (router) {
        router.pushFrameToDevice(targetDeviceId, entitlements.binaryFrame);
      }

      return reply.code(200).send({
        success: true,
        tier: "PRO",
        userId,
        deviceId: targetDeviceId,
        activePersona: user.activePersona,
        capabilities: entitlements.capabilities,
        jwt: entitlements.jwt,
        expiresAt: entitlements.expiresAt,
        syncPayload: entitlements.syncPayload,
        binarySyncFrameBase64: Buffer.from(entitlements.binaryFrame).toString("base64"),
      });
    }
  );

  // --------------------------------------------------------------------------
  // 3b. POST /api/v1/billing/dev-deactivate-pro
  // Guarded developer toggle to downgrade back to FREE
  // --------------------------------------------------------------------------
  fastify.post(
    "/api/v1/billing/dev-deactivate-pro",
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (process.env["NODE_ENV"] === "production") {
        return reply.code(403).send({ error: "Developer billing routes are disabled in production" });
      }
      if (!hasValidKey(request, adminApiKey)) {
        return reply.code(401).send({ error: "Unauthorized: Valid admin API key required" });
      }

      const parseResult = DevDeactivateProSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "Invalid request payload",
          details: parseResult.error.format(),
        });
      }

      const { userId, deviceId } = parseResult.data;
      const user = engine.updateUserTier(userId, "FREE");

      let targetDeviceId = deviceId;
      if (!targetDeviceId) {
        const devs = engine.getDevicesForUser(userId);
        targetDeviceId = devs[0]?.deviceId ?? "robot-esp32-default";
      }

      const entitlements = await engine.mintEntitlementToken(
        userId,
        targetDeviceId,
        "FREE",
        user.activePersona
      );

      if (router) {
        router.pushFrameToDevice(targetDeviceId, entitlements.binaryFrame);
      }

      return reply.code(200).send({
        success: true,
        tier: "FREE",
        userId,
        deviceId: targetDeviceId,
        capabilities: entitlements.capabilities,
        jwt: entitlements.jwt,
        expiresAt: entitlements.expiresAt,
        syncPayload: entitlements.syncPayload,
        binarySyncFrameBase64: Buffer.from(entitlements.binaryFrame).toString("base64"),
      });
    }
  );

  // --------------------------------------------------------------------------
  // 3c. POST /api/v1/entitlements/persona
  // Configure active voice persona for PRO users (Nova, Atlas, Pixel, Default)
  // --------------------------------------------------------------------------
  fastify.post(
    "/api/v1/entitlements/persona",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const claims = await extractVerifiedJwtClaims(request);
      const isAdmin = hasValidKey(request, adminApiKey);
      if (!claims && !isAdmin) {
        return reply.code(401).send({
          error: "Unauthorized: Provide valid Bearer JWT",
        });
      }

      const parseResult = SetPersonaSchema.safeParse(request.body);
      if (!parseResult.success) {
        return reply.code(400).send({
          error: "Invalid request payload",
          details: parseResult.error.format(),
        });
      }

      const { userId, persona } = parseResult.data;
      if (!isAdmin && claims && claims.sub !== userId) {
        return reply.code(403).send({
          error: "Forbidden: Token subject does not match userId",
        });
      }

      try {
        const user = engine.updateUserPersona(userId, persona);
        return reply.code(200).send({
          success: true,
          userId,
          tier: user.tier,
          activePersona: user.activePersona,
        });
      } catch (err: any) {
        return reply.code(403).send({
          error: err.message ?? "Forbidden persona selection",
        });
      }
    }
  );

  // --------------------------------------------------------------------------
  // 4. GET /api/v1/entitlements/status
  // Requires verified bearer/query JWT; rejects unauthenticated userId spoofing.
  // --------------------------------------------------------------------------
  fastify.get(
    "/api/v1/entitlements/status",
    async (request: FastifyRequest, reply: FastifyReply) => {
      const authHeader = request.headers.authorization;
      const query = request.query as Record<string, string>;

      let token = query["token"];
      if (authHeader && authHeader.startsWith("Bearer ")) {
        token = authHeader.substring(7).trim();
      }

      if (!token) {
        return reply.code(401).send({
          error: "Unauthorized: Provide Authorization: Bearer <jwt>",
        });
      }

      let userId: string;
      let deviceId: string | undefined;
      try {
        const claims = await engine.verifyEntitlementJwt(token);
        userId = claims.sub;
        deviceId = claims.deviceId;
      } catch (err: any) {
        return reply.code(401).send({
          error: "Invalid or expired bearer token",
          message: err.message,
        });
      }

      const user = engine.getUser(userId) ?? engine.registerUser(userId);
      const targetDeviceId = deviceId ?? engine.getDevicesForUser(userId)[0]?.deviceId ?? "robot-esp32-default";
      const quota = engine.checkWidgetQuota(userId);

      const entitlements = await engine.mintEntitlementToken(
        userId,
        targetDeviceId,
        user.tier,
        user.activePersona
      );

      return reply.code(200).send({
        valid: true,
        userId,
        deviceId: targetDeviceId,
        tier: user.tier,
        voiceAiEnabled: entitlements.capabilities.voiceAiEnabled,
        activePersona: user.activePersona,
        allowedPersonas: [...entitlements.capabilities.allowedPersonas],
        quota: {
          dailyWidgetGenerationsUsed: quota.used,
          dailyWidgetGenerationsLimit: quota.limit,
          dailyWidgetGenerationsRemaining: quota.remaining,
        },
        capabilities: entitlements.capabilities,
        expiresAt: entitlements.expiresAt,
        jwt: entitlements.jwt,
        syncPayload: entitlements.syncPayload,
        binarySyncFrameBase64: Buffer.from(entitlements.binaryFrame).toString("base64"),
      });
    }
  );
}
