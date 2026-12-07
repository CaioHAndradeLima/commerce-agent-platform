import { z } from "zod";
import { EvalRunRecordSchema } from "./judge.js";

/** Full suite output written to reports/eval-summary.json */

export const EvalScenarioAggregateSchema = z.object({
  scenario_id: z.string(),
  attempts: z.number().int(),
  passes: z.number().int(),
  /** Mean per-attempt pass rate (pass@1). */
  pass_at_1: z.number(),
  /** All attempts passed (pass^k) — what a user hitting the agent k times experiences. */
  pass_all: z.boolean(),
  required_for_release: z.boolean(),
});

export const EvalAggregatesSchema = z.object({
  pass_at_1: z.number(),
  pass_all_k: z.number(),
  repeat: z.number().int(),
  by_tag: z.record(z.object({ total: z.number().int(), passed: z.number().int(), rate: z.number() })),
  dimension_means: z.record(z.number()),
  faithfulness_mean: z.number().nullable(),
  unstable_judgements: z.number().int(),
  latency_ms: z.object({ p50: z.number(), p95: z.number() }).nullable(),
  cost_usd: z.number(),
  scenarios: z.array(EvalScenarioAggregateSchema),
  gates: z.array(z.object({ name: z.string(), pass: z.boolean(), detail: z.string() })),
});
export type EvalAggregates = z.infer<typeof EvalAggregatesSchema>;

export const EvalSuiteResultSchema = z.object({
  suite_version: z.string(),
  git_sha: z.string().optional(),
  agent_api_url: z.string(),
  mode: z.enum(["stub", "live"]),
  judge_model: z.string().optional(),
  started_at: z.string(),
  finished_at: z.string(),
  total: z.number().int(),
  passed: z.number().int(),
  failed: z.number().int(),
  aggregates: EvalAggregatesSchema.optional(),
  records: z.array(EvalRunRecordSchema),
});

export type EvalSuiteResult = z.infer<typeof EvalSuiteResultSchema>;
