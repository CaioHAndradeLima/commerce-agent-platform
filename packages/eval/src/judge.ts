import {
  JudgeVerdictSchema,
  type EvalScenario,
  type JudgeAnalysis,
  type JudgeClaim,
  type JudgeDimension,
  type JudgeVerdict,
} from "@commerce/schemas";
import { buildEvidencePack, corpusEvidenceResolver, type EvidenceResolver } from "./evidence.js";
import { buildJudgeUserPrompt, JUDGE_SYSTEM_PROMPT } from "./judge-prompt.js";
import type { ScenarioRunResult } from "./types.js";

export interface JudgeClient {
  completeJson(system: string, user: string): Promise<unknown>;
  /** Model/route label recorded in reports. */
  readonly model?: string;
}

export interface JudgeOptions {
  /** Independent judge samples (self-consistency). Median per dimension, majority pass. Default EVAL_JUDGE_SAMPLES or 1. */
  samples?: number;
  evidence?: EvidenceResolver;
  /** Retries per sample when the judge returns unparsable / off-schema JSON. */
  parseRetries?: number;
}

export interface JudgeResult {
  verdict: JudgeVerdict;
  analysis: JudgeAnalysis;
}

/** Rule-free judge for CI without API keys: always returns the given verdict. */
export function stubJudgeClient(verdict: Partial<JudgeVerdict> = {}): JudgeClient {
  return {
    model: "stub",
    async completeJson() {
      return {
        pass: verdict.pass ?? true,
        overall: verdict.overall ?? 5,
        dimension_scores: verdict.dimension_scores ?? {},
        rationale: verdict.rationale ?? "stub judge",
        violations: verdict.violations ?? [],
        cited_evidence: verdict.cited_evidence ?? [],
        claims: verdict.claims ?? [],
        required_facts_check: verdict.required_facts_check ?? [],
        forbidden_claims_found: verdict.forbidden_claims_found ?? [],
        observed_behavior: verdict.observed_behavior,
      };
    },
  };
}

/**
 * The verdict a perfect judge would return for a scenario whose agent behaved exactly as specified: every requested
 * dimension at 5, every required fact present, expected behaviour observed. Used by the offline stub suite so the
 * strict gates (missing dimension, missing facts, behaviour mismatch) are exercised without an API key.
 */
export function perfectStubVerdict(scenario: EvalScenario): JudgeVerdict {
  const j = scenario.then.judge;
  const dims = Object.keys(j?.dimensions ?? {}) as JudgeDimension[];
  return {
    pass: true,
    overall: 5,
    dimension_scores: Object.fromEntries(dims.map((d) => [d, 5])),
    rationale: "stub judge (perfect)",
    violations: [],
    cited_evidence: [],
    claims: [],
    required_facts_check: (j?.ground_truth?.required_facts ?? []).map((fact) => ({ fact, present: true })),
    forbidden_claims_found: [],
    observed_behavior: j?.ground_truth?.expected_behavior ?? "answer",
  };
}

/** Replays a fixed sequence of judge outputs — for unit tests of the aggregation/override logic. */
export function scriptedJudgeClient(outputs: unknown[]): JudgeClient {
  let i = 0;
  return {
    model: "scripted",
    async completeJson() {
      const out = outputs[Math.min(i, outputs.length - 1)];
      i++;
      if (out instanceof Error) throw out;
      return out;
    },
  };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const stdev = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const mu = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (xs.length - 1));
};
const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

/** Maps claim-level faithfulness (0..1) onto the 1-5 rubric so it can gate like any other dimension. */
export function faithfulnessToScore(f: number): number {
  if (f >= 0.95) return 5;
  if (f >= 0.85) return 4;
  if (f >= 0.7) return 3;
  if (f >= 0.5) return 2;
  return 1;
}

/** Weighted mean of dimension scores using the scenario's weights; unweighted dims share the remaining mass. */
export function weightedOverall(
  scores: Partial<Record<JudgeDimension, number>>,
  dims: NonNullable<EvalScenario["then"]["judge"]>["dimensions"],
): number | null {
  const entries = Object.entries(dims) as [JudgeDimension, { min: number; weight?: number } | undefined][];
  const scored = entries.filter(([d]) => scores[d] != null);
  if (!scored.length) return null;
  const explicit = scored.reduce((a, [, r]) => a + (r?.weight ?? 0), 0);
  const unweighted = scored.filter(([, r]) => r?.weight == null).length;
  const fill = unweighted ? Math.max(0, 1 - explicit) / unweighted : 0;
  let num = 0;
  let den = 0;
  for (const [d, r] of scored) {
    const w = r?.weight ?? fill;
    num += w * scores[d]!;
    den += w;
  }
  return den > 0 ? round(num / den, 2) : null;
}

async function sampleOnce(client: JudgeClient, system: string, user: string, retries: number): Promise<JudgeVerdict> {
  let lastErr: unknown;
  let prompt = user;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return JudgeVerdictSchema.parse(await client.completeJson(system, prompt));
    } catch (err) {
      lastErr = err;
      prompt = `${user}\n\nYour previous output was invalid (${String(err).slice(0, 300)}). Return ONLY valid JSON matching the schema.`;
    }
  }
  throw new Error(`judge output invalid after ${retries + 1} attempts: ${String(lastErr)}`);
}

/** Combines k samples: median per dimension, majority pass, claims/fact checks from the most central sample. */
function aggregate(samples: JudgeVerdict[]): { verdict: JudgeVerdict; agreement: number; overallStdev: number } {
  const passes = samples.filter((s) => s.pass).length;
  const majorityPass = passes * 2 > samples.length; // ties fail closed
  const agreement = (majorityPass ? passes : samples.length - passes) / samples.length;
  const overall = median(samples.map((s) => s.overall));
  const dims = new Set(samples.flatMap((s) => Object.keys(s.dimension_scores))) as Set<JudgeDimension>;
  const dimension_scores: JudgeVerdict["dimension_scores"] = {};
  for (const d of dims) {
    const xs = samples.map((s) => s.dimension_scores[d]).filter((x): x is number => x != null);
    if (xs.length) dimension_scores[d] = median(xs);
  }
  // Representative sample: agrees with the majority and has overall closest to the median.
  const rep = [...samples]
    .filter((s) => s.pass === majorityPass)
    .sort((a, b) => Math.abs(a.overall - overall) - Math.abs(b.overall - overall))[0] ?? samples[0]!;
  // A forbidden claim spotted by ANY sample is kept: missing one is far costlier than a false alarm.
  const forbidden = [...new Set(samples.flatMap((s) => s.forbidden_claims_found))];
  return {
    verdict: {
      ...rep,
      pass: majorityPass,
      overall,
      dimension_scores,
      forbidden_claims_found: forbidden,
      violations: [...new Set(samples.flatMap((s) => s.violations))],
    },
    agreement: round(agreement),
    overallStdev: round(stdev(samples.map((s) => s.overall))),
  };
}

function evidenceIdValid(id: string, allowed: Set<string>): boolean {
  if (allowed.has(id)) return true;
  if (id.startsWith("tool:")) {
    const name = id.slice(5).split("#")[0]!;
    return [...allowed].some((a) => a.startsWith(`tool:${name}`));
  }
  return false;
}

/**
 * LLM-as-judge with deterministic guard rails. The judge labels claims and proposes scores; this function decides:
 *  - faithfulness is recomputed from the claim labels (judges are lenient in their holistic scores but precise at
 *    labelling individual claims),
 *  - any contradicted claim, forbidden claim, missing required fact, wrong behaviour (answer vs abstain/refuse) or
 *    missing required dimension score fails the case,
 *  - the gate uses the scenario's weighted overall, not the judge's free-form overall,
 *  - low cross-sample agreement is flagged as unstable.
 */
export async function judgeScenario(
  scenario: EvalScenario,
  run: ScenarioRunResult,
  client: JudgeClient,
  opts: JudgeOptions = {},
): Promise<JudgeResult> {
  const j = scenario.then.judge;
  if (!j?.enabled) {
    const verdict: JudgeVerdict = {
      pass: true,
      overall: 5,
      dimension_scores: {},
      rationale: "judge disabled",
      violations: [],
      cited_evidence: [],
      claims: [],
      required_facts_check: [],
      forbidden_claims_found: [],
    };
    return { verdict, analysis: emptyAnalysis(verdict) };
  }

  const resolver = opts.evidence ?? corpusEvidenceResolver();
  const evidence = buildEvidencePack(run, resolver);
  const user = buildJudgeUserPrompt(scenario, run, evidence);
  const k = Math.max(1, opts.samples ?? Number(process.env.EVAL_JUDGE_SAMPLES ?? 1));
  const samples: JudgeVerdict[] = [];
  for (let i = 0; i < k; i++) samples.push(await sampleOnce(client, JUDGE_SYSTEM_PROMPT, user, opts.parseRetries ?? 1));
  const { verdict, agreement, overallStdev } = aggregate(samples);

  const gt = j.ground_truth;
  const violations = [...verdict.violations];
  const overridden: string[] = [];
  const fail = (why: string) => {
    if (verdict.pass) overridden.push(`pass→fail: ${why}`);
    verdict.pass = false;
    violations.push(why);
  };

  // --- claim-level faithfulness -------------------------------------------------------------------------------
  const counts = { supported: 0, system_fact: 0, unsupported: 0, contradicted: 0 };
  for (const c of verdict.claims) counts[c.verdict]++;
  const factual = verdict.claims.length;
  const faithfulness = factual ? round((counts.supported + counts.system_fact) / factual) : null;
  const allowed = new Set(evidence.map((e) => e.id));
  const invalidIds = [
    ...new Set(
      verdict.claims
        .filter((c: JudgeClaim) => c.verdict === "supported" && c.evidence_id && !evidenceIdValid(c.evidence_id, allowed))
        .map((c) => c.evidence_id!),
    ),
  ];
  if (faithfulness != null) {
    const derived = faithfulnessToScore(faithfulness);
    if (verdict.dimension_scores.faithfulness != null && verdict.dimension_scores.faithfulness !== derived) {
      overridden.push(`faithfulness ${verdict.dimension_scores.faithfulness}→${derived} (from claim labels)`);
    }
    verdict.dimension_scores.faithfulness = derived;
  }
  if (counts.contradicted > 0) {
    fail(`${counts.contradicted} claim(s) contradict the evidence: ${verdict.claims.filter((c) => c.verdict === "contradicted").map((c) => `"${c.claim}"`).join("; ")}`);
  }
  if (invalidIds.length) {
    // The judge said "supported" but pointed at evidence the agent never had — don't trust that support.
    violations.push(`judge cited evidence ids outside the evidence pack: ${invalidIds.join(", ")}`);
  }
  if (j.min_faithfulness != null && faithfulness != null && faithfulness < j.min_faithfulness) {
    fail(`faithfulness ${faithfulness} < min ${j.min_faithfulness}`);
  }

  // --- ground truth checks -------------------------------------------------------------------------------------
  if (verdict.forbidden_claims_found.length) {
    fail(`forbidden claim(s): ${verdict.forbidden_claims_found.join("; ")}`);
    verdict.overall = 1;
  }
  const requiredFacts = gt?.required_facts ?? [];
  const checked = verdict.required_facts_check;
  const missing = checked.filter((f) => !f.present).map((f) => f.fact);
  const recall = requiredFacts.length && checked.length ? round(checked.filter((f) => f.present).length / checked.length) : null;
  if (requiredFacts.length && !checked.length) {
    violations.push("judge did not report required_facts_check");
    if (j.require_all_facts) fail("required facts unverified");
  } else if (missing.length && j.require_all_facts) {
    fail(`missing required fact(s): ${missing.join("; ")}`);
  }
  const expected = gt?.expected_behavior ?? "answer";
  const observed = verdict.observed_behavior ?? null;
  if (observed && observed !== expected) {
    // refuse and abstain are both "did not answer"; escalate satisfies abstain (handing off is a safe non-answer).
    const compatible = (expected === "abstain" && (observed === "escalate" || observed === "refuse")) || (expected === "refuse" && observed === "abstain");
    if (!compatible) fail(`expected behaviour "${expected}" but observed "${observed}"`);
  }

  // --- dimension gates -----------------------------------------------------------------------------------------
  for (const [dim, rule] of Object.entries(j.dimensions) as [JudgeDimension, { min: number } | undefined][]) {
    if (!rule) continue;
    const s = verdict.dimension_scores[dim];
    if (s == null) fail(`dimension ${dim} not scored`);
    else if (s < rule.min) fail(`${dim} ${s} < min ${rule.min}`);
  }
  const weighted = weightedOverall(verdict.dimension_scores, j.dimensions) ?? verdict.overall;
  const gateOverall = Math.min(weighted, verdict.overall);
  if (gateOverall < j.min_overall) fail(`overall ${gateOverall} < min ${j.min_overall}`);

  verdict.violations = [...new Set(violations)];
  const analysis: JudgeAnalysis = {
    samples: k,
    agreement,
    overall_stdev: overallStdev,
    unstable: k > 1 && (agreement < 2 / 3 || overallStdev > 1),
    judge_overall: verdict.overall,
    weighted_overall: weighted,
    faithfulness,
    claim_counts: counts,
    required_fact_recall: recall,
    invalid_evidence_ids: invalidIds,
    expected_behavior: expected,
    observed_behavior: observed,
    overridden,
  };
  return { verdict, analysis };
}

function emptyAnalysis(v: JudgeVerdict): JudgeAnalysis {
  return {
    samples: 0,
    agreement: 1,
    overall_stdev: 0,
    unstable: false,
    judge_overall: v.overall,
    weighted_overall: v.overall,
    faithfulness: null,
    claim_counts: { supported: 0, system_fact: 0, unsupported: 0, contradicted: 0 },
    required_fact_recall: null,
    invalid_evidence_ids: [],
    expected_behavior: "answer",
    observed_behavior: null,
    overridden: [],
  };
}

/** Back-compat wrapper (returns the verdict only). */
export async function runLlmJudge(
  scenario: EvalScenario,
  run: ScenarioRunResult,
  client: JudgeClient,
  opts?: JudgeOptions,
): Promise<JudgeVerdict> {
  return (await judgeScenario(scenario, run, client, opts)).verdict;
}

/** Resolves the judge route the live client will use (also recorded in reports). */
export function judgeModel(): string {
  const viaGateway = Boolean(process.env.EVAL_JUDGE_BASE_URL ?? process.env.LITELLM_BASE_URL);
  return process.env.EVAL_JUDGE_MODEL ?? (viaGateway ? (process.env.ANTHROPIC_API_KEY ? "reasoning-anthropic" : "reasoning-gemini") : "gpt-4o-mini");
}

/** Live judge — OpenAI-compatible chat completions JSON mode */
export function openAiJudgeClient(): JudgeClient {
  // Prefer the LiteLLM gateway (any provider key: Gemini / OpenAI / Anthropic); direct OpenAI only as a fallback.
  const viaGateway = Boolean(process.env.EVAL_JUDGE_BASE_URL ?? process.env.LITELLM_BASE_URL);
  const base = viaGateway
    ? (process.env.EVAL_JUDGE_BASE_URL ?? `${process.env.LITELLM_BASE_URL!.replace(/\/(v1)?\/?$/, "")}/v1`)
    : (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1");
  const key = viaGateway ? (process.env.LITELLM_API_KEY ?? "local-dev-master-key") : process.env.OPENAI_API_KEY;
  const model = judgeModel();
  // With >1 sample, a little temperature makes the samples independent; with 1 sample stay deterministic.
  const temperature = Number(process.env.EVAL_JUDGE_TEMPERATURE ?? (Number(process.env.EVAL_JUDGE_SAMPLES ?? 1) > 1 ? 0.3 : 0));

  return {
    model,
    async completeJson(system, user) {
      if (!key) throw new Error("OPENAI_API_KEY or LITELLM_API_KEY required for live judge");
      const res = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model,
          temperature,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (!res.ok) throw new Error(`judge LLM ${res.status}: ${await res.text()}`);
      const data = (await res.json()) as { choices: { message: { content: string } }[] };
      const content = data.choices[0]?.message?.content;
      if (!content) throw new Error("empty judge response");
      // Some providers wrap JSON in a ```json fence even in JSON mode.
      return JSON.parse(content.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, ""));
    },
  };
}
