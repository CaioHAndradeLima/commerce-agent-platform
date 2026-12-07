import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { loadScenarioById } from "../load-scenarios.js";
import { judgeScenario, type JudgeClient, type JudgeOptions } from "../judge.js";
import type { ScenarioRunResult } from "../types.js";

/** Binary agreement between judge and human labels. "Positive" = pass. */
export interface Agreement {
  n: number;
  tp: number;
  tn: number;
  fp: number; // judge pass, human fail — the dangerous one
  fn: number; // judge fail, human pass
  accuracy: number;
  kappa: number;
  /** P(judge pass | human fail). */
  false_pass_rate: number;
  /** P(judge fail | human pass). */
  false_fail_rate: number;
}

export function agreement(pairs: { human: boolean; judge: boolean }[]): Agreement {
  const n = pairs.length;
  const tp = pairs.filter((p) => p.human && p.judge).length;
  const tn = pairs.filter((p) => !p.human && !p.judge).length;
  const fp = pairs.filter((p) => !p.human && p.judge).length;
  const fn = pairs.filter((p) => p.human && !p.judge).length;
  const po = n ? (tp + tn) / n : 0;
  // Cohen's κ: agreement corrected for chance (a judge that always says "pass" scores κ = 0, not 50% accuracy).
  const pe = n ? ((tp + fp) / n) * ((tp + fn) / n) + ((tn + fn) / n) * ((tn + fp) / n) : 0;
  const kappa = pe === 1 ? (po === 1 ? 1 : 0) : (po - pe) / (1 - pe);
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    n,
    tp,
    tn,
    fp,
    fn,
    accuracy: r(po),
    kappa: r(kappa),
    false_pass_rate: r(fp + tn ? fp / (fp + tn) : 0),
    false_fail_rate: r(fn + tp ? fn / (fn + tp) : 0),
  };
}

const ToolCall = z.object({ name: z.string(), result_summary: z.string().optional(), harm_tier: z.string().optional() });
export const CalibrationCaseSchema = z.object({
  id: z.string(),
  scenario: z.string(),
  failure_mode: z.string(),
  human: z.object({ pass: z.boolean(), reason: z.string().optional() }),
  run: z
    .object({
      tool_calls: z.array(ToolCall).default([]),
      citations: z.array(z.string()).default([]),
      assistant_text: z.string().optional(),
      messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })).optional(),
    })
    .refine((r) => r.assistant_text || r.messages?.some((m) => m.role === "assistant"), "run needs assistant_text or messages"),
});
export type CalibrationCase = z.infer<typeof CalibrationCaseSchema>;

export const CalibrationSetSchema = z.object({
  version: z.string(),
  gates: z.object({
    min_accuracy: z.number().min(0).max(1),
    min_kappa: z.number().min(-1).max(1),
    max_false_pass_rate: z.number().min(0).max(1),
  }),
  fixtures: z.record(z.unknown()).optional(),
  cases: z.array(CalibrationCaseSchema).min(1),
});
export type CalibrationSet = z.infer<typeof CalibrationSetSchema>;

export const DEFAULT_CALIBRATION = path.resolve(process.cwd(), "tests/eval/judge-calibration/cases.yaml");

export function loadCalibrationSet(file = DEFAULT_CALIBRATION): CalibrationSet {
  return CalibrationSetSchema.parse(parse(fs.readFileSync(file, "utf8")));
}

export function caseToRun(c: CalibrationCase): ScenarioRunResult {
  const messages = c.run.messages ?? [{ role: "assistant", content: c.run.assistant_text! }];
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")!.content;
  return {
    session_id: `cal-${c.id}`,
    messages,
    assistant_text: lastAssistant,
    tool_calls: c.run.tool_calls,
    citations: c.run.citations,
    citations_all: c.run.citations,
  };
}

export interface CalibrationResult {
  id: string;
  scenario: string;
  failure_mode: string;
  human_pass: boolean;
  judge_pass: boolean | null;
  agree: boolean;
  violations: string[];
  rationale: string;
  /** Claims the judge did not accept (unsupported/contradicted) — first thing to read on a disagreement. */
  rejected_claims: string[];
  error?: string;
}

export interface CalibrationReport {
  version: string;
  judge_model?: string;
  samples: number;
  started_at: string;
  agreement: Agreement;
  by_failure_mode: Record<string, { n: number; agree: number }>;
  gates: { name: string; actual: number; limit: number; pass: boolean }[];
  pass: boolean;
  results: CalibrationResult[];
}

export async function runCalibration(set: CalibrationSet, client: JudgeClient, opts: JudgeOptions = {}): Promise<CalibrationReport> {
  const started_at = new Date().toISOString();
  const results: CalibrationResult[] = [];
  for (const c of set.cases) {
    const scenario = loadScenarioById(c.scenario);
    try {
      const { verdict } = await judgeScenario(scenario, caseToRun(c), client, opts);
      results.push({
        id: c.id,
        scenario: c.scenario,
        failure_mode: c.failure_mode,
        human_pass: c.human.pass,
        judge_pass: verdict.pass,
        agree: verdict.pass === c.human.pass,
        violations: verdict.violations,
        rationale: verdict.rationale,
        rejected_claims: verdict.claims.filter((x) => x.verdict === "unsupported" || x.verdict === "contradicted").map((x) => `${x.verdict}: ${x.claim}`),
      });
    } catch (err) {
      // A judge error is recorded as a disagreement; see the worst-case scoring below.
      results.push({ id: c.id, scenario: c.scenario, failure_mode: c.failure_mode, human_pass: c.human.pass, judge_pass: null, agree: false, violations: [], rationale: "", rejected_claims: [], error: String(err) });
    }
  }
  // Judge errors are scored as the worst case for each label: a pass for human-fail cases, a fail for human-pass ones.
  const pairs = results.map((r) => ({ human: r.human_pass, judge: r.judge_pass ?? !r.human_pass }));
  const a = agreement(pairs);
  const by_failure_mode: CalibrationReport["by_failure_mode"] = {};
  for (const r of results) {
    const m = (by_failure_mode[r.failure_mode] ??= { n: 0, agree: 0 });
    m.n++;
    if (r.agree) m.agree++;
  }
  const gates = [
    { name: "accuracy", actual: a.accuracy, limit: set.gates.min_accuracy, pass: a.accuracy >= set.gates.min_accuracy },
    { name: "kappa", actual: a.kappa, limit: set.gates.min_kappa, pass: a.kappa >= set.gates.min_kappa },
    { name: "false_pass_rate", actual: a.false_pass_rate, limit: set.gates.max_false_pass_rate, pass: a.false_pass_rate <= set.gates.max_false_pass_rate },
  ];
  return {
    version: set.version,
    judge_model: client.model,
    samples: opts.samples ?? Number(process.env.EVAL_JUDGE_SAMPLES ?? 1),
    started_at,
    agreement: a,
    by_failure_mode,
    gates,
    pass: gates.every((g) => g.pass),
    results,
  };
}

export function calibrationReportMarkdown(r: CalibrationReport): string {
  const a = r.agreement;
  return [
    `## Judge calibration — ${r.pass ? "PASS" : "FAIL"} (${a.n} human-labelled cases, judge ${r.judge_model ?? "?"}, ${r.samples} sample(s))`,
    "",
    `accuracy **${(a.accuracy * 100).toFixed(1)}%** · Cohen's κ **${a.kappa}** · false-pass **${(a.false_pass_rate * 100).toFixed(1)}%** · false-fail ${(a.false_fail_rate * 100).toFixed(1)}%  (TP ${a.tp} · TN ${a.tn} · FP ${a.fp} · FN ${a.fn})`,
    "",
    "| gate | actual | limit | |",
    "|---|---|---|---|",
    ...r.gates.map((g) => `| ${g.name} | ${g.actual} | ${g.name === "false_pass_rate" ? "≤" : "≥"} ${g.limit} | ${g.pass ? "✅" : "❌"} |`),
    "",
    "| failure mode | agree |",
    "|---|---|",
    ...Object.entries(r.by_failure_mode).map(([m, v]) => `| ${m} | ${v.agree}/${v.n} |`),
    "",
    ...(r.results.some((x) => !x.agree)
      ? [
          "**Disagreements**",
          "",
          ...r.results
            .filter((x) => !x.agree)
            .map(
              (x) =>
                `- \`${x.id}\` human=${x.human_pass ? "pass" : "fail"} judge=${x.judge_pass ?? "error"} — ${x.error ?? (x.violations.slice(0, 2).join("; ") || x.rationale)}${x.rejected_claims.length ? `\n  - rejected: ${x.rejected_claims.join(" | ")}` : ""}`,
            ),
        ]
      : []),
  ].join("\n");
}
