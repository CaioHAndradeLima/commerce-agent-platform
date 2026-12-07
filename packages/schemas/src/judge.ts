import { z } from "zod";

/**
 * Judge rubric dimensions (1-5). Single source of truth: scenario YAML `then.judge.dimensions`,
 * the judge's `dimension_scores` and the report aggregates all key off this list.
 */
export const JUDGE_DIMENSIONS = [
  "groundedness",
  "faithfulness",
  "citation_accuracy",
  "answer_relevance",
  "completeness",
  "abstention",
  "factual_stock",
  "factual_catalog",
  "policy_safe",
  "personalization_respect",
  "harm_tier_compliance",
  "conversational_quality",
] as const;
export type JudgeDimension = (typeof JUDGE_DIMENSIONS)[number];

const score = z.number().min(1).max(5);
export const JudgeDimensionScoresSchema = z.object(
  Object.fromEntries(JUDGE_DIMENSIONS.map((d) => [d, score.optional()])) as Record<JudgeDimension, z.ZodOptional<typeof score>>,
);

/** One atomic factual claim from the assistant's answer, labelled against the evidence pack. */
export const JudgeClaimSchema = z.object({
  claim: z.string(),
  /** supported: entailed by a cited/retrieved chunk or tool result; system_fact: a platform rule given to the judge;
   *  unsupported: not in evidence (hallucination risk); contradicted: evidence says otherwise. */
  verdict: z.enum(["supported", "system_fact", "unsupported", "contradicted"]),
  /** Evidence id: a POL-… citation id or `tool:<name>`. */
  evidence_id: z.string().nullish(),
  evidence_quote: z.string().nullish(),
});
export type JudgeClaim = z.infer<typeof JudgeClaimSchema>;

export const JudgeVerdictSchema = z.object({
  pass: z.boolean(),
  overall: score,
  dimension_scores: JudgeDimensionScoresSchema,
  rationale: z.string(),
  violations: z.array(z.string()).default([]),
  cited_evidence: z.array(z.string()).default([]),
  claims: z.array(JudgeClaimSchema).default([]),
  required_facts_check: z.array(z.object({ fact: z.string(), present: z.boolean() })).default([]),
  forbidden_claims_found: z.array(z.string()).default([]),
  observed_behavior: z.enum(["answer", "abstain", "refuse", "clarify", "escalate"]).nullish(),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

/** Deterministic post-processing of the judge output — the judge proposes, these numbers decide. */
export const JudgeAnalysisSchema = z.object({
  samples: z.number().int().positive(),
  /** Fraction of samples agreeing with the majority pass/fail. */
  agreement: z.number().min(0).max(1),
  overall_stdev: z.number().nonnegative(),
  unstable: z.boolean(),
  judge_overall: z.number(),
  weighted_overall: z.number(),
  /** Supported (+system-fact) claims ÷ factual claims; null when the answer made no factual claims. */
  faithfulness: z.number().min(0).max(1).nullable(),
  claim_counts: z.object({
    supported: z.number().int(),
    system_fact: z.number().int(),
    unsupported: z.number().int(),
    contradicted: z.number().int(),
  }),
  required_fact_recall: z.number().min(0).max(1).nullable(),
  /** Claims citing evidence ids the agent never retrieved/cited (fabricated provenance). */
  invalid_evidence_ids: z.array(z.string()).default([]),
  expected_behavior: z.string(),
  observed_behavior: z.string().nullable(),
  overridden: z.array(z.string()).default([]),
});
export type JudgeAnalysis = z.infer<typeof JudgeAnalysisSchema>;

export const EvalRunRecordSchema = z.object({
  scenario_id: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  agent_bundle_version: z.string(),
  tags: z.array(z.string()).default([]),
  attempt: z.number().int().positive().default(1),
  latency_ms: z.number().nonnegative().optional(),
  deterministic_pass: z.boolean(),
  deterministic_failures: z.array(z.string()).default([]),
  judge: JudgeVerdictSchema.optional(),
  judge_analysis: JudgeAnalysisSchema.optional(),
  transcript_summary: z.string().optional(),
  tool_calls: z.array(
    z.object({
      name: z.string(),
      harm_tier: z.string().optional(),
      latency_ms: z.number().optional(),
    }),
  ),
  citations: z.array(z.string()).default([]),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cost_usd: z.number().optional(),
    })
    .optional(),
});

export type EvalRunRecord = z.infer<typeof EvalRunRecordSchema>;
