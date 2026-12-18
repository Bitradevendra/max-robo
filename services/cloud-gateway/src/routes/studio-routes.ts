import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { WidgetPackageSchema } from "@petbot/widget-schema";
import type { EntitlementEngine } from "../auth/entitlement-engine.js";
import {
  ZeroCodeCompilerService,
  type GenerateWidgetParams,
  type GenerateWidgetResult,
  type StudioTemplate,
} from "../studio/zero-code-compiler-service.js";

export interface StudioRoutesOptions {
  readonly compilerService?: ZeroCodeCompilerService | undefined;
  readonly entitlementEngine?: EntitlementEngine | undefined;
}

// ============================================================================
// Request Validation Schemas
// ============================================================================

const StudioGenerateRequestSchema = z.object({
  prompt: z.string().min(1, "prompt is required").max(1000),
  currentWidget: WidgetPackageSchema.optional(),
  conversationHistory: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(2000),
      })
    )
    .max(20)
    .optional(),
});

export type StudioGenerateRequest = z.infer<typeof StudioGenerateRequestSchema>;

// ============================================================================
// Studio Fastify Route Plugin
// ============================================================================

export async function studioRoutes(
  fastify: FastifyInstance,
  options?: StudioRoutesOptions
): Promise<void> {
  const compilerService = options?.compilerService ?? new ZeroCodeCompilerService();
  const entitlementEngine = options?.entitlementEngine;

  /**
   * Helper handler for generating or refining widgets
   */
  async function handleGenerate(request: FastifyRequest, reply: FastifyReply) {
    if (process.env["NODE_ENV"] === "production" && entitlementEngine) {
      const authHeader = request.headers.authorization;
      if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
        return reply.code(401).send({ error: "Unauthorized: Missing Bearer JWT" });
      }
      const token = authHeader.substring(7).trim();
      try {
        const claims = await entitlementEngine.verifyEntitlementJwt(token);
        const quota = entitlementEngine.checkWidgetQuota(claims.sub);
        if (!quota.allowed) {
          return reply.code(429).send({
            error: "Daily widget generation quota reached",
            limit: quota.limit,
          });
        }
        entitlementEngine.recordWidgetGeneration(claims.sub);
      } catch {
        return reply.code(401).send({ error: "Unauthorized: Invalid Bearer JWT" });
      }
    }

    const parseResult = StudioGenerateRequestSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.code(400).send({
        error: "Invalid request payload",
        details: parseResult.error.format(),
      });
    }

    try {
      const result: GenerateWidgetResult = await compilerService.generateOrRefineWidget(
        parseResult.data
      );

      return reply.code(200).send({
        success: true,
        widget: result.widget,
        bytecodeBase64: result.bytecodeBase64,
        assistantSummary: result.assistantSummary,
        linkedWorkflow: result.linkedWorkflow,
      });
    } catch (err) {
      request.log.error(err, "Failed to compile zero-code widget");
      return reply.code(500).send({
        error: "Widget compilation failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Helper handler for retrieving curated templates
   */
  async function handleGetTemplates(_request: FastifyRequest, reply: FastifyReply) {
    try {
      const templates: StudioTemplate[] = compilerService.getTemplates();
      return reply.code(200).send({
        success: true,
        templates,
      });
    } catch (err) {
      return reply.code(500).send({
        error: "Failed to retrieve studio templates",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Register endpoints supporting both prefixed and non-prefixed paths
  fastify.post("/generate", handleGenerate);
  fastify.post("/api/v1/studio/generate", handleGenerate);

  fastify.get("/templates", handleGetTemplates);
  fastify.get("/api/v1/studio/templates", handleGetTemplates);
}
