#!/usr/bin/env tsx
import fs from "node:fs";
import path from "node:path";
import { EvalSuiteResultSchema } from "@commerce/schemas";
import { loadAllScenarios, loadScenarioById } from "./load-scenarios.js";
import { runDeterministicAssertions } from "./deterministic-assert.js";
import { openAiJudgeClient, runLlmJudge, stubJudgeClient } from "./judge.js";
import { executeScenario, httpAgentApiClient } from "./scenario-runner.js";

const REPORT_DIR = path.resolve(process.cwd(), "reports");

async function main() {
  const args = process.argv.slice(2);
  const all = args.includes("--all");
  const idIdx = args.indexOf("--id");
  const scenarioId = idIdx >= 0 ? args[idIdx + 1] : undefined;
  const stub = args.includes("--stub") || process.env.EVAL_MODE === "stub";
  const baseUrl = process.env.AGENT_API_URL ?? "http://localhost:8020";

  const tagIdx = args.indexOf("--tag");
  const tag = tagIdx >= 0 ? args[tagIdx + 1] : undefined;
  const scenarios = tag
    ? loadAllScenarios().filter((s) => s.tags.includes(tag))
    : all
      ? loadAllScenarios()
      : scenarioId
        ? [loadScenarioById(scenarioId)]
        : [];

  if (scenarios.length === 0) {
    console.error("usage: run-eval.ts --all | --tag <tag> | --id <scenario_id> [--stub]");
    process.exit(1);
  }

  const client = httpAgentApiClient(baseUrl);
  if (!stub) {
    const ok = await client.healthz();
    if (!ok) {
      console.error(`agent-api not healthy at ${baseUrl}; use --stub or start stack`);
      process.exit(1);
    }
  }

  const judge = stub ? stubJudgeClient() : openAiJudgeClient();
  const started = new Date().toISOString();
  const records = [];

  for (const scenario of scenarios) {
    const runStart = new Date().toISOString();
    let run;
    if (stub) {
      console.warn(`[stub] skipping HTTP run for ${scenario.id} — use eval-stub tests for mock runs`);
      run = {
        session_id: "stub",
        messages: [],
        assistant_text: "stub",
        tool_calls: scenario.then.deterministic.must_call_tools.map((name) => ({ name })),
        citations: scenario.then.deterministic.must_include_citation_prefix
          ? [`${scenario.then.deterministic.must_include_citation_prefix}-1`]
          : [],
        personalization_applied: scenario.then.deterministic.personalization_applied,
        topic_shift_detected: scenario.then.deterministic.topic_shift_expected,
        hitl_pending: scenario.then.deterministic.hitl_pending,
      };
    } else {
      run = await executeScenario(scenario, client);
    }

    const det = runDeterministicAssertions(scenario, run);
    let judgeVerdict;
    if (scenario.then.judge?.enabled) {
      judgeVerdict = await runLlmJudge(scenario, run, judge);
      if (!det.pass) judgeVerdict.pass = false;
    }

    const pass = det.pass && (judgeVerdict?.pass ?? true);
    records.push({
      scenario_id: scenario.id,
      started_at: runStart,
      finished_at: new Date().toISOString(),
      agent_bundle_version: scenario.given.agent_bundle_version,
      deterministic_pass: det.pass,
      deterministic_failures: det.failures,
      judge: judgeVerdict,
      tool_calls: run.tool_calls,
      usage: run.usage,
    });
    console.log(`${pass ? "PASS" : "FAIL"} ${scenario.id}`);
    if (!pass) {
      console.log("  det:", det.failures.join("; "));
      if (judgeVerdict && !judgeVerdict.pass) console.log("  judge:", judgeVerdict.rationale);
    }
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const finished = new Date().toISOString();
  const suite = EvalSuiteResultSchema.parse({
    suite_version: "1.0",
    git_sha: process.env.GITHUB_SHA,
    agent_api_url: baseUrl,
    mode: stub ? "stub" : "live",
    started_at: started,
    finished_at: finished,
    total: records.length,
    passed: records.filter((r) => r.deterministic_pass && (r.judge?.pass ?? true)).length,
    failed: records.filter((r) => !r.deterministic_pass || r.judge?.pass === false).length,
    records,
  });

  const outPath = path.join(REPORT_DIR, "eval-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(suite, null, 2));
  console.log(`wrote ${outPath}`);
  if (suite.failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});