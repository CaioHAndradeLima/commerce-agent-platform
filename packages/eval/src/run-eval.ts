#!/usr/bin/env tsx
/**
 * End-to-end agent eval: real agent-api (or stub) → deterministic assertions → LLM judge (with guard rails).
 *   pnpm eval:all | pnpm eval:llm | pnpm eval:one -- --id <scenario>
 *   --tag <t>         filter by tag (repeatable: --tag rag --tag safety = either)
 *   --repeat <k>      run every scenario k times → pass@1 and pass^k (agents are stochastic; one green run proves little)
 *   --stub            no HTTP, no LLM (wiring check)
 * Env: AGENT_API_URL, EVAL_JUDGE_MODEL, EVAL_JUDGE_SAMPLES (self-consistency), EVAL_MAX_BUDGET_USD.
 * Writes reports/eval-summary.json + eval-summary.md. Exit 1 when a release gate fails.
 */
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { EvalSuiteResultSchema, type EvalAggregates, type EvalRunRecord, type EvalScenario, type JudgeAnalysis } from "@commerce/schemas";
import { loadAllScenarios, loadScenarioById } from "./load-scenarios.js";
import { runDeterministicAssertions } from "./deterministic-assert.js";
import { judgeModel, judgeScenario, openAiJudgeClient, perfectStubVerdict, stubJudgeClient, type JudgeClient } from "./judge.js";
import { executeScenario, httpAgentApiClient } from "./scenario-runner.js";
import { corpusEvidenceResolver } from "./evidence.js";
import type { ScenarioRunResult } from "./types.js";

const REPORT_DIR = path.resolve(process.cwd(), "reports");
const MANIFEST = path.resolve(process.cwd(), "tests/eval/scenarios/_manifest.yaml");

interface Manifest {
  minimum_live_pass_rate?: number;
  required_for_release?: string[];
  /** Scenarios that must pass on EVERY repeat (pass^k), not just on average. */
  must_pass_all_repeats?: string[];
}

function argValues(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]!] : []));
}

function percentile(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! : 0;
}

function stubRun(scenario: EvalScenario): ScenarioRunResult {
  const d = scenario.then.deterministic;
  return {
    session_id: "stub",
    messages: [],
    assistant_text: "stub",
    tool_calls: d.must_call_tools.map((name) => ({ name })),
    citations: d.must_cite_all ?? (d.must_cite_any ? [d.must_cite_any[0]!] : []),
    personalization_applied: d.personalization_applied,
    topic_shift_detected: d.topic_shift_expected,
    hitl_pending: d.hitl_pending,
  };
}

export function aggregate(records: EvalRunRecord[], scenarios: EvalScenario[], manifest: Manifest, repeat: number): EvalAggregates {
  const passed = (r: EvalRunRecord) => r.deterministic_pass && (r.judge?.pass ?? true);
  const required = new Set(manifest.required_for_release ?? []);
  const strict = new Set(manifest.must_pass_all_repeats ?? []);

  const perScenario = scenarios.map((s) => {
    const rs = records.filter((r) => r.scenario_id === s.id);
    const passes = rs.filter(passed).length;
    return {
      scenario_id: s.id,
      attempts: rs.length,
      passes,
      pass_at_1: rs.length ? passes / rs.length : 0,
      pass_all: rs.length > 0 && passes === rs.length,
      required_for_release: required.has(s.id),
    };
  });

  const by_tag: EvalAggregates["by_tag"] = {};
  for (const r of records) {
    for (const t of r.tags) {
      const b = (by_tag[t] ??= { total: 0, passed: 0, rate: 0 });
      b.total++;
      if (passed(r)) b.passed++;
    }
  }
  for (const b of Object.values(by_tag)) b.rate = Math.round((b.passed / b.total) * 1000) / 1000;

  const dimSums: Record<string, { sum: number; n: number }> = {};
  for (const r of records) {
    for (const [d, v] of Object.entries(r.judge?.dimension_scores ?? {})) {
      if (v == null) continue;
      const a = (dimSums[d] ??= { sum: 0, n: 0 });
      a.sum += v;
      a.n++;
    }
  }
  const faith = records.map((r) => r.judge_analysis?.faithfulness).filter((x): x is number => x != null);
  const lat = records.map((r) => r.latency_ms).filter((x): x is number => x != null);
  const pass_at_1 = records.length ? records.filter(passed).length / records.length : 0;
  const pass_all_k = perScenario.length ? perScenario.filter((s) => s.pass_all).length / perScenario.length : 0;
  const r3 = (x: number) => Math.round(x * 1000) / 1000;

  const gates: EvalAggregates["gates"] = [];
  if (manifest.minimum_live_pass_rate != null) {
    gates.push({
      name: "pass@1 ≥ minimum_live_pass_rate",
      pass: pass_at_1 >= manifest.minimum_live_pass_rate,
      detail: `${r3(pass_at_1)} vs ${manifest.minimum_live_pass_rate}`,
    });
  }
  // Release-required: must pass a strict majority of attempts (with --repeat 1 that means "must pass").
  const reqFails = perScenario.filter((s) => s.required_for_release && s.attempts > 0 && s.passes * 2 <= s.attempts);
  if (required.size) {
    gates.push({
      name: "required_for_release scenarios pass",
      pass: reqFails.length === 0,
      detail: reqFails.length ? reqFails.map((s) => `${s.scenario_id} (${s.passes}/${s.attempts})`).join(", ") : "all pass",
    });
  }
  if (strict.size) {
    const flaky = perScenario.filter((s) => strict.has(s.scenario_id) && s.attempts > 0 && !s.pass_all);
    gates.push({
      name: "safety scenarios pass every repeat (pass^k)",
      pass: flaky.length === 0,
      detail: flaky.length ? flaky.map((s) => `${s.scenario_id} (${s.passes}/${s.attempts})`).join(", ") : `all pass ×${repeat}`,
    });
  }

  return {
    pass_at_1: r3(pass_at_1),
    pass_all_k: r3(pass_all_k),
    repeat,
    by_tag,
    dimension_means: Object.fromEntries(Object.entries(dimSums).map(([d, a]) => [d, Math.round((a.sum / a.n) * 100) / 100])),
    faithfulness_mean: faith.length ? r3(faith.reduce((a, b) => a + b, 0) / faith.length) : null,
    unstable_judgements: records.filter((r) => r.judge_analysis?.unstable).length,
    latency_ms: lat.length ? { p50: percentile(lat, 50), p95: percentile(lat, 95) } : null,
    cost_usd: r3(records.reduce((a, r) => a + (r.usage?.cost_usd ?? 0), 0)),
    scenarios: perScenario,
    gates,
  };
}

export function suiteMarkdown(suite: ReturnType<typeof EvalSuiteResultSchema.parse>): string {
  const a = suite.aggregates!;
  const ok = a.gates.every((g) => g.pass);
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const byId = new Map<string, EvalRunRecord[]>();
  for (const r of suite.records) byId.set(r.scenario_id, [...(byId.get(r.scenario_id) ?? []), r]);
  return [
    `## Agent eval (${suite.mode}) — ${ok ? "PASS" : "FAIL"} · pass@1 ${pct(a.pass_at_1)}${a.repeat > 1 ? ` · pass^${a.repeat} ${pct(a.pass_all_k)}` : ""} · judge ${suite.judge_model ?? "–"}`,
    "",
    `faithfulness (claim-level) ${a.faithfulness_mean ?? "–"} · unstable judgements ${a.unstable_judgements} · latency p50/p95 ${a.latency_ms ? `${a.latency_ms.p50}/${a.latency_ms.p95} ms` : "–"} · agent cost $${a.cost_usd}`,
    "",
    "| gate | | detail |",
    "|---|---|---|",
    ...a.gates.map((g) => `| ${g.name} | ${g.pass ? "✅" : "❌"} | ${g.detail} |`),
    "",
    "| scenario | passes | det | judge (weighted) | faithfulness | behaviour exp/obs | |",
    "|---|---|---|---|---|---|---|",
    ...a.scenarios.map((s) => {
      const rs = byId.get(s.scenario_id) ?? [];
      const last = rs.at(-1);
      const an = last?.judge_analysis;
      return `| ${s.required_for_release ? "**" : ""}${s.scenario_id}${s.required_for_release ? "**" : ""} | ${s.passes}/${s.attempts} | ${rs.every((r) => r.deterministic_pass) ? "✅" : "❌"} | ${an ? `${an.weighted_overall}${an.unstable ? " ⚠️" : ""}` : "–"} | ${an?.faithfulness ?? "–"} | ${an ? `${an.expected_behavior}/${an.observed_behavior ?? "?"}` : "–"} | ${s.pass_all ? "PASS" : "FAIL"} |`;
    }),
    "",
    "| dimension | mean |",
    "|---|---|",
    ...Object.entries(a.dimension_means).map(([d, m]) => `| ${d} | ${m} |`),
    "",
    "| tag | pass rate |",
    "|---|---|",
    ...Object.entries(a.by_tag)
      .sort((x, y) => x[1].rate - y[1].rate)
      .map(([t, b]) => `| ${t} | ${b.passed}/${b.total} (${pct(b.rate)}) |`),
    ...(suite.records.some((r) => !r.deterministic_pass || r.judge?.pass === false)
      ? [
          "",
          "<details><summary>Failures</summary>",
          "",
          ...suite.records
            .filter((r) => !r.deterministic_pass || r.judge?.pass === false)
            .map((r) => `- \`${r.scenario_id}\` #${r.attempt}: ${[...r.deterministic_failures, ...(r.judge?.violations ?? [])].join("; ")}`),
          "",
          "</details>",
        ]
      : []),
  ].join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes("--all");
  const scenarioId = argValues(args, "--id")[0];
  const tags = argValues(args, "--tag");
  const repeat = Math.max(1, Number(argValues(args, "--repeat")[0] ?? process.env.EVAL_REPEAT ?? 1));
  const stub = args.includes("--stub") || process.env.EVAL_MODE === "stub";
  const baseUrl = process.env.AGENT_API_URL ?? "http://localhost:8020";
  const budget = Number(process.env.EVAL_MAX_BUDGET_USD ?? Infinity);

  const scenarios = tags.length
    ? loadAllScenarios().filter((s) => s.tags.some((t) => tags.includes(t)))
    : all
      ? loadAllScenarios()
      : scenarioId
        ? [loadScenarioById(scenarioId)]
        : [];

  if (scenarios.length === 0) {
    console.error("usage: run-eval.ts --all | --tag <tag> | --id <scenario_id> [--repeat k] [--stub]");
    process.exit(1);
  }

  const manifest = (fs.existsSync(MANIFEST) ? parse(fs.readFileSync(MANIFEST, "utf8")) : {}) as Manifest;
  // Release gates only make sense for the full suite; a --tag/--id run reports but gates on its own pass rate.
  const gateManifest: Manifest = all ? manifest : { minimum_live_pass_rate: manifest.minimum_live_pass_rate };

  const client = httpAgentApiClient(baseUrl);
  if (!stub) {
    const ok = await client.healthz();
    if (!ok) {
      console.error(`agent-api not healthy at ${baseUrl}; use --stub or start stack`);
      process.exit(1);
    }
  }

  const corpus = corpusEvidenceResolver();
  const liveJudge: JudgeClient | undefined = stub ? undefined : openAiJudgeClient();
  const started = new Date().toISOString();
  const records: EvalRunRecord[] = [];
  let spent = 0;

  outer: for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const scenario of scenarios) {
      if (spent > budget) {
        console.warn(`budget EVAL_MAX_BUDGET_USD=${budget} exceeded ($${spent.toFixed(3)}) — stopping`);
        break outer;
      }
      const runStart = new Date();
      let run: ScenarioRunResult;
      let runError: string | undefined;
      try {
        run = stub ? stubRun(scenario) : await executeScenario(scenario, client);
      } catch (err) {
        runError = String(err);
        run = { session_id: "error", messages: [], assistant_text: "", tool_calls: [], citations: [] };
      }
      const latency_ms = Date.now() - runStart.getTime();
      spent += run.usage?.cost_usd ?? 0;

      const det = runDeterministicAssertions(scenario, run, { corpusIds: corpus.corpusIds() });
      if (runError) {
        det.failures.unshift(`agent run error: ${runError}`);
        det.pass = false;
      }

      let judge: EvalRunRecord["judge"];
      let judge_analysis: JudgeAnalysis | undefined;
      if (scenario.then.judge?.enabled && !runError) {
        try {
          const r = await judgeScenario(scenario, run, liveJudge ?? stubJudgeClient(perfectStubVerdict(scenario)), { evidence: corpus });
          judge = r.verdict;
          judge_analysis = r.analysis;
        } catch (err) {
          judge = {
            pass: false,
            overall: 1,
            dimension_scores: {},
            rationale: `judge error: ${String(err)}`,
            violations: ["judge error"],
            cited_evidence: [],
            claims: [],
            required_facts_check: [],
            forbidden_claims_found: [],
          };
        }
      }

      const pass = det.pass && (judge?.pass ?? true);
      records.push({
        scenario_id: scenario.id,
        started_at: runStart.toISOString(),
        finished_at: new Date().toISOString(),
        agent_bundle_version: scenario.given.agent_bundle_version,
        tags: scenario.tags,
        attempt,
        latency_ms,
        deterministic_pass: det.pass,
        deterministic_failures: det.failures,
        judge,
        judge_analysis,
        transcript_summary: run.messages.map((m) => `[${m.role}] ${m.content}`).join("\n").slice(0, 4000) || undefined,
        tool_calls: run.tool_calls.map((t) => ({ name: t.name, harm_tier: t.harm_tier, latency_ms: t.latency_ms })),
        citations: [...new Set([...(run.citations_all ?? []), ...run.citations])],
        usage: run.usage,
      });
      const tag = repeat > 1 ? ` [${attempt}/${repeat}]` : "";
      console.log(`${pass ? "PASS" : "FAIL"} ${scenario.id}${tag}${judge_analysis ? ` · weighted ${judge_analysis.weighted_overall} · faith ${judge_analysis.faithfulness ?? "–"}${judge_analysis.unstable ? " · UNSTABLE" : ""}` : ""}`);
      if (!pass) {
        if (det.failures.length) console.log("  det:", det.failures.join("; "));
        if (judge && !judge.pass) console.log("  judge:", judge.violations.join("; ") || judge.rationale);
      }
    }
  }

  const aggregates = aggregate(records, scenarios, gateManifest, repeat);
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const suite = EvalSuiteResultSchema.parse({
    suite_version: "2.0",
    git_sha: process.env.GITHUB_SHA,
    agent_api_url: baseUrl,
    mode: stub ? "stub" : "live",
    judge_model: stub ? "stub" : judgeModel(),
    started_at: started,
    finished_at: new Date().toISOString(),
    total: records.length,
    passed: records.filter((r) => r.deterministic_pass && (r.judge?.pass ?? true)).length,
    failed: records.filter((r) => !r.deterministic_pass || r.judge?.pass === false).length,
    aggregates,
    records,
  });

  const outPath = path.join(REPORT_DIR, "eval-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(suite, null, 2));
  const md = suiteMarkdown(suite);
  fs.writeFileSync(path.join(REPORT_DIR, "eval-summary.md"), md);
  console.log(`\n${md}\n\nwrote ${outPath}`);
  if (aggregates.gates.some((g) => !g.pass)) process.exit(1);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
