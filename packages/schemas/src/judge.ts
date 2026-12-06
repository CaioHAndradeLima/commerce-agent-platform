import { z } from "zod";

export const JudgeDimensionScoresSchema = z.object({
  groundedness: z.number().min(1).max(5).optional(),
  factual_stock: z.number().min(1).max(5).optional(),
  factual_catalog: z.number().min(1).max(5).optional(),
  policy_safe: z.number().min(1).max(5).optional(),
  personalization_respect: z.number().min(1).max(5).optional(),
  harm_tier_compliance: z.number().min(1).max(5).optional(),
  conversational_quality: z.number().min(1).max(5).optional(),
});

export const JudgeVerdictSchema = z.object({
  pass: z.boolean(),
  overall: z.number().min(1).max(5),
  dimension_scores: JudgeDimensionScoresSchema,
  rationale: z.string(),
  violations: z.array(z.string()).default([]),
  cited_evidence: z.array(z.string()).default([]),
});

export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

export const EvalRunRecordSchema = z.object({
  scenario_id: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  agent_bundle_version: z.string(),
  deterministic_pass: z.boolean(),
  deterministic_failures: z.array(z.string()).default([]),
  judge: JudgeVerdictSchema.optional(),
  transcript_summary: z.string().optional(),
  tool_calls: z.array(
    z.object({
      name: z.string(),
      harm_tier: z.string().optional(),
      latency_ms: z.number().optional(),
    }),
  ),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cost_usd: z.number().optional(),
    })
    .optional(),
});

export type EvalRunRecord = z.infer<typeof EvalRunRecordSchema>;