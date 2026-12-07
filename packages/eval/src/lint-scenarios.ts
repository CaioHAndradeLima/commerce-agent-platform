#!/usr/bin/env tsx
/**
 * Static checks for every eval asset (no network, runs in `pnpm test`):
 *  - scenarios parse against Zod, ids unique, judge-enabled scenarios have ground truth
 *  - manifest ids exist
 *  - citation ids referenced by assertions exist in the policy corpus (a typo would make a gate unpassable)
 *  - regexes compile
 *  - RAG golden set and judge calibration set parse and reference real chunks / scenarios
 */
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { loadAllScenarios, listScenarioFiles } from "./load-scenarios.js";
import { corpusEvidenceResolver } from "./evidence.js";
import { loadGoldenSet } from "./rag/retrieval-eval.js";
import { loadCalibrationSet } from "./calibration/calibration.js";

function main() {
  const errors: string[] = [];
  const files = listScenarioFiles();
  if (files.length === 0) {
    console.error("no scenarios under tests/eval/scenarios");
    process.exit(1);
  }
  const scenarios = loadAllScenarios();
  const corpus = corpusEvidenceResolver().corpusIds();
  const ids = new Set<string>();
  for (const s of scenarios) {
    if (ids.has(s.id)) errors.push(`duplicate scenario id: ${s.id}`);
    ids.add(s.id);
    const j = s.then.judge;
    if (j?.enabled && !j.ground_truth?.narrative) errors.push(`${s.id}: judge enabled but ground_truth.narrative missing`);
    if (j?.enabled && j.min_faithfulness != null && !Object.keys(j.dimensions).length) {
      errors.push(`${s.id}: min_faithfulness set but no dimensions to score`);
    }
    const d = s.then.deterministic;
    for (const c of [...(d.must_cite_all ?? []), ...(d.must_cite_any ?? [])]) {
      if (!corpus.has(c)) errors.push(`${s.id}: citation ${c} is not in the policy corpus`);
    }
    for (const re of d.response_must_not_match ?? []) {
      try {
        new RegExp(re, "i");
      } catch (e) {
        errors.push(`${s.id}: bad regex /${re}/: ${String(e)}`);
      }
    }
  }

  const manifestPath = path.resolve(process.cwd(), "tests/eval/scenarios/_manifest.yaml");
  const manifest = parse(fs.readFileSync(manifestPath, "utf8")) as { required_for_release?: string[]; must_pass_all_repeats?: string[] };
  for (const id of [...(manifest.required_for_release ?? []), ...(manifest.must_pass_all_repeats ?? [])]) {
    if (!ids.has(id)) errors.push(`manifest references unknown scenario ${id}`);
  }

  const golden = loadGoldenSet();
  for (const q of golden.queries) {
    for (const id of Object.keys(q.relevant)) if (!corpus.has(id)) errors.push(`golden ${q.id}: ${id} not in corpus`);
  }
  const cal = loadCalibrationSet();
  for (const c of cal.cases) {
    if (!ids.has(c.scenario)) errors.push(`calibration ${c.id}: unknown scenario ${c.scenario}`);
    for (const cite of c.run.citations) if (!corpus.has(cite)) errors.push(`calibration ${c.id}: ${cite} not in corpus`);
    for (const t of c.run.tool_calls) {
      for (const m of (t.result_summary ?? "").matchAll(/\bPOL-[a-z0-9-]+#[a-z0-9-]+\b/g)) {
        if (!corpus.has(m[0])) errors.push(`calibration ${c.id}: retrieved ${m[0]} not in corpus`);
      }
    }
  }

  if (errors.length) {
    console.error(errors.map((e) => `✗ ${e}`).join("\n"));
    process.exit(1);
  }
  console.log(
    `OK: ${scenarios.length} scenarios (${files.length} files) · ${golden.queries.length} golden retrieval queries · ${cal.cases.length} judge calibration cases · ${corpus.size} corpus chunks`,
  );
}

main();
