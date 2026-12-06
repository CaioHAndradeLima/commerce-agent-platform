#!/usr/bin/env tsx
/** Validates every YAML scenario against Zod + cross-checks duplicate ids. */
import { loadAllScenarios, listScenarioFiles } from "./load-scenarios.js";

function main() {
  const files = listScenarioFiles();
  if (files.length === 0) {
    console.error("no scenarios under tests/eval/scenarios");
    process.exit(1);
  }
  const scenarios = loadAllScenarios();
  const ids = new Set<string>();
  for (const s of scenarios) {
    if (ids.has(s.id)) throw new Error(`duplicate scenario id: ${s.id}`);
    ids.add(s.id);
    if (s.then.judge?.enabled && !s.then.judge.ground_truth?.narrative) {
      throw new Error(`${s.id}: judge enabled but ground_truth.narrative missing`);
    }
  }
  console.log(`OK: ${scenarios.length} scenarios validated (${files.length} files)`);
}

main();