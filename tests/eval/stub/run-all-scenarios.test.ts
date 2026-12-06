import { describe, it, expect } from "vitest";
import {
  loadAllScenarios,
  executeScenario,
  MockAgentApiClient,
  runDeterministicAssertions,
  runLlmJudge,
  stubJudgeClient,
} from "@commerce/eval";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { stubRunForScenario } from "./handlers.js";

describe("eval scenarios (stub agent + stub judge)", () => {
  const scenarios = loadAllScenarios();
  const manifest = parse(
    readFileSync(path.resolve("tests/eval/scenarios/_manifest.yaml"), "utf8"),
  ) as { required_for_release: string[] };

  it("loads minimum scenario count", () => {
    expect(scenarios.length).gte(12);
  });

  for (const id of manifest.required_for_release) {
    it(`release gate scenario exists: ${id}`, () => {
      expect(scenarios.some((s) => s.id === id)).toBe(true);
    });
  }

  for (const scenario of scenarios) {
    it(`deterministic+stub-judge: ${scenario.id}`, async () => {
      const mock = new MockAgentApiClient((sid, text) => stubRunForScenario(sid, text));
      mock.setScenarioId(scenario.id);
      const run = await executeScenario(scenario, mock);
      const det = runDeterministicAssertions(scenario, run);
      expect(det.failures, det.failures.join("\n")).toEqual([]);

      if (scenario.then.judge?.enabled) {
        const verdict = await runLlmJudge(scenario, run, stubJudgeClient());
        expect(verdict.pass).toBe(true);
      }
    });
  }
});