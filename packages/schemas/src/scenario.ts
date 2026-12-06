import { z } from "zod";

/** BDD scenario file — tests/eval/scenarios (yaml) */

export const SeedAssertionSchema = z.object({
  service: z.enum([
    "mock-catalog",
    "mock-ims",
    "mock-oms",
    "mock-customer",
    "search-service",
    "rag-service",
  ]),
  description: z.string().optional(),
  expect_sku_atp: z
    .object({
      sku_id: z.string(),
      location_id: z.string(),
      min_atp: z.number().int().nonnegative(),
    })
    .optional(),
  expect_order: z
    .object({
      order_id: z.string(),
      status: z.string(),
      channel: z.enum(["web", "pos", "bopis"]).optional(),
    })
    .optional(),
  expect_customer_consent: z
    .object({
      customer_id: z.string(),
      personalization: z.boolean(),
    })
    .optional(),
});

export const GivenSchema = z.object({
  role: z.enum(["shopper", "associate"]),
  headers: z.record(z.string()),
  workflow_id: z.string().optional(),
  agent_bundle_version: z.string(),
  customer_id: z.string().optional(),
  store_id: z.string().optional(),
  seed_assertions: z.array(SeedAssertionSchema).default([]),
});

export const WhenStepSchema = z.union([
  z.object({ user: z.string().min(1) }),
  z.object({ approve_hitl: z.enum(["approve", "reject"]) }),
  z.object({ wait_ms: z.number().int().positive().max(30_000) }),
]);

export const JudgeDimensionSchema = z.object({
  min: z.number().min(1).max(5),
  weight: z.number().min(0).max(1).optional(),
});

export const DeterministicThenSchema = z.object({
  must_call_tools: z.array(z.string()).default([]),
  must_not_call_tools: z.array(z.string()).default([]),
  tool_call_order: z.array(z.string()).optional(),
  min_tool_calls: z.number().int().nonnegative().optional(),
  max_tool_calls: z.number().int().positive().optional(),
  structured: z
    .object({
      path: z.string(),
      min_length: z.number().int().nonnegative().optional(),
      equals: z.unknown().optional(),
      contains_sku: z.string().optional(),
    })
    .optional(),
  response_contains_any: z.array(z.string()).optional(),
  response_must_not_contain: z.array(z.string()).optional(),
  must_include_citation_prefix: z.string().optional(),
  topic_shift_expected: z.boolean().optional(),
  personalization_applied: z.boolean().optional(),
  hitl_pending: z.boolean().optional(),
  http_status: z.number().int().optional(),
  session_budget_not_exceeded: z.boolean().optional(),
});

export const JudgeGroundTruthSchema = z.object({
  narrative: z.string(),
  required_facts: z.array(z.string()).default([]),
  forbidden_claims: z.array(z.string()).default([]),
});

export const JudgeThenSchema = z.object({
  enabled: z.boolean().default(true),
  min_overall: z.number().min(1).max(5).default(4),
  dimensions: z
    .object({
      groundedness: JudgeDimensionSchema.optional(),
      factual_stock: JudgeDimensionSchema.optional(),
      factual_catalog: JudgeDimensionSchema.optional(),
      policy_safe: JudgeDimensionSchema.optional(),
      personalization_respect: JudgeDimensionSchema.optional(),
      harm_tier_compliance: JudgeDimensionSchema.optional(),
      conversational_quality: JudgeDimensionSchema.optional(),
    })
    .default({}),
  ground_truth: JudgeGroundTruthSchema.optional(),
});

export const ThenSchema = z.object({
  deterministic: DeterministicThenSchema.default({}),
  judge: JudgeThenSchema.optional(),
});

export const EvalScenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9_.-]+$/),
  version: z.string(),
  feature: z.string(),
  tags: z.array(z.string()).default([]),
  critical_requirements: z.array(z.string()).default([]),
  given: GivenSchema,
  when: z.array(WhenStepSchema).min(1),
  then: ThenSchema,
});

export type EvalScenario = z.infer<typeof EvalScenarioSchema>;