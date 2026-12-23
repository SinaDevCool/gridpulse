import { z } from "zod";

export const AGENT_VERSION = "operations-agent-v1" as const;
export const agentToolIds = ["status", "interval", "diagnosis", "comparison", "knowledge"] as const;
export const agentToolPlanSchema = z.object({
  tools: z.array(z.enum(agentToolIds)).min(1).max(4),
}).strict().refine(value => new Set(value.tools).size === value.tools.length);
export const agentRequestSchema = z.object({
  version: z.literal(AGENT_VERSION),
  facilityId: z.string().uuid(),
  question: z.string().trim().min(1).max(1000),
  start: z.string().datetime({ offset: true }).optional(),
  end: z.string().datetime({ offset: true }).optional(),
  /** Untrusted same-facility follow-up hint; never replay prior facts or retain private identifiers. */
  previousTools: z.array(z.enum(agentToolIds)).max(5).optional(),
  /** Explicit consent to send the question text (not facility ID/evidence) to the configured provider. */
  allowQuestionPlanning: z.boolean().optional(),
}).strict();
const referenceSchema = z.object({
  id: z.string().max(120), kind: z.enum(["measured","forecast","simulated","missing","knowledge","declared","derived"]),
  label: z.string().max(200), source: z.string().max(500),
  observedAt: z.string().datetime({ offset: true }).optional(),
  value: z.union([z.number().finite(),z.string().max(250),z.boolean(),z.null()]).optional(),
  unit: z.string().max(32).optional(),
}).strict();
export const agentResponseSchema = z.object({
  version: z.literal(AGENT_VERSION), facilityId: z.string().uuid(), generatedAt: z.string().datetime(),
  window: z.object({ start: z.string().datetime(), end: z.string().datetime() }).strict(),
  evidenceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  mode: z.literal("read_only"), planner: z.enum(["deterministic","provider","fallback"]),
  claims: z.array(z.object({id:z.string().max(120),text:z.string().max(1200),referenceIds:z.array(z.string()).min(1).max(8)}).strict()).max(24),
  references: z.array(referenceSchema).max(32),
  trace: z.array(z.object({tool:z.enum(agentToolIds),status:z.enum(["ok","missing"]),referenceIds:z.array(z.string()).min(1).max(12)}).strict()).max(5),
  limitations: z.array(z.string().max(500)).max(8),
}).strict().superRefine((value, ctx) => {
  const ids = new Set(value.references.map(ref=>ref.id));
  if (ids.size !== value.references.length || [...value.claims,...value.trace].some(item=>item.referenceIds.some(id=>!ids.has(id))) ||
      new Set(value.claims.map(claim=>claim.id)).size !== value.claims.length ||
      new Set(value.trace.map(step=>step.tool)).size !== value.trace.length)
    ctx.addIssue({code:"custom",message:"Invalid agent evidence linkage"});
});
export type AgentRequest = z.infer<typeof agentRequestSchema>;
export type AgentResponse = z.infer<typeof agentResponseSchema>;
export type AgentTool = typeof agentToolIds[number];
export type AgentReference = z.infer<typeof referenceSchema>;
