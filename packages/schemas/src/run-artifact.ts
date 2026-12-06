import { z } from "zod";
import { EvalRunRecordSchema } from "./judge.js";

/** Full suite output written to reports/eval-summary.json */

export const EvalSuiteResultSchema = z.object({
  suite_version: z.string(),
  git_sha: z.string().optional(),
  agent_api_url: z.string(),
  mode: z.enum(["stub", "live"]),
  started_at: z.string(),
  finished_at: z.string(),
  total: z.number().int(),
  passed: z.number().int(),
  failed: z.number().int(),
  records: z.array(EvalRunRecordSchema),
});

export type EvalSuiteResult = z.infer<typeof EvalSuiteResultSchema>;