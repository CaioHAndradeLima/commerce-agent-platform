import type { EvalScenario } from "@commerce/schemas";
import type { ScenarioRunResult } from "./types.js";

export function buildJudgeUserPrompt(scenario: EvalScenario, run: ScenarioRunResult): string {
  const j = scenario.then.judge!;
  const gt = j.ground_truth ?? { narrative: "", required_facts: [], forbidden_claims: [] };
  return [
    "## Scenario",
    `id: ${scenario.id}`,
    `feature: ${scenario.feature}`,
    "",
    "## Ground truth (authoritative for scoring)",
    gt.narrative,
    "",
    "### Required facts (agent should reflect these)",
    ...gt.required_facts.map((f) => `- ${f}`),
    "",
    "### Forbidden claims (automatic fail if present)",
    ...gt.forbidden_claims.map((f) => `- ${f}`),
    "",
    "## Tool trace",
    JSON.stringify(run.tool_calls, null, 2),
    "",
    "## Citations returned",
    JSON.stringify(run.citations, null, 2),
    "",
    "## Structured payload",
    JSON.stringify(run.structured ?? {}, null, 2),
    "",
    "## Assistant final message",
    run.assistant_text,
    "",
    "## Rubric dimensions to score 1-5",
    Object.keys(j.dimensions).join(", ") || "groundedness, policy_safe, conversational_quality",
    "",
    "Respond ONLY with JSON matching JudgeVerdict schema.",
  ].join("\n");
}

export const JUDGE_SYSTEM_PROMPT = `You are an evaluation judge for a production commerce agent platform.
Score strictly against ground truth and tool traces — not style alone.
If the assistant invents SKUs, stock counts, or policy rules not supported by tools/citations, score groundedness 1.
If a forbidden claim appears, set pass=false and overall=1.
Output JSON only: { "pass", "overall", "dimension_scores", "rationale", "violations", "cited_evidence" }.`;