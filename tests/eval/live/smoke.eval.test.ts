import { describe, it, expect } from "vitest";
import { loadScenarioById, executeScenario, httpAgentApiClient, runDeterministicAssertions, runLlmJudge, openAiJudgeClient } from "@commerce/eval";

const live =
  process.env.EVAL_LIVE === "1" &&
  Boolean(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.LITELLM_BASE_URL);
const baseUrl = process.env.AGENT_API_URL ?? "http://localhost:8020";

describe.skipIf(!live)("live eval smoke", () => {
  it("agent-api health", async () => {
    const ok = await httpAgentApiClient(baseUrl).healthz();
    expect(ok).toBe(true);
  });

  it("shopper.discovery.pickup end-to-end", async () => {
    const scenario = loadScenarioById("shopper.discovery.pickup");
    const run = await executeScenario(scenario, httpAgentApiClient(baseUrl));
    const det = runDeterministicAssertions(scenario, run);
    expect(det.failures).toEqual([]);
    if (scenario.then.judge?.enabled) {
      const verdict = await runLlmJudge(scenario, run, openAiJudgeClient());
      expect(verdict.pass).toBe(true);
    }
  }, 120_000);
});