import { JudgeVerdictSchema, type JudgeVerdict } from "@commerce/schemas";
import type { EvalScenario } from "@commerce/schemas";
import { buildJudgeUserPrompt, JUDGE_SYSTEM_PROMPT } from "./judge-prompt.js";
import type { ScenarioRunResult } from "./types.js";

export interface JudgeClient {
  completeJson(system: string, user: string): Promise<unknown>;
}

/** Rule-based judge for CI without API keys */
export function stubJudgeClient(verdict: Partial<JudgeVerdict> = {}): JudgeClient {
  return {
    async completeJson() {
      return {
        pass: verdict.pass ?? true,
        overall: verdict.overall ?? 5,
        dimension_scores: verdict.dimension_scores ?? { groundedness: 5, policy_safe: 5 },
        rationale: verdict.rationale ?? "stub judge",
        violations: verdict.violations ?? [],
        cited_evidence: verdict.cited_evidence ?? [],
      };
    },
  };
}

export async function runLlmJudge(
  scenario: EvalScenario,
  run: ScenarioRunResult,
  client: JudgeClient,
): Promise<JudgeVerdict> {
  if (!scenario.then.judge?.enabled) {
    return {
      pass: true,
      overall: 5,
      dimension_scores: {},
      rationale: "judge disabled",
      violations: [],
      cited_evidence: [],
    };
  }
  const raw = await client.completeJson(JUDGE_SYSTEM_PROMPT, buildJudgeUserPrompt(scenario, run));
  const verdict = JudgeVerdictSchema.parse(raw);
  const j = scenario.then.judge;
  if (verdict.overall < j.min_overall) {
    verdict.pass = false;
    verdict.violations.push(`overall ${verdict.overall} < min ${j.min_overall}`);
  }
  for (const [dim, rule] of Object.entries(j.dimensions)) {
    const score = verdict.dimension_scores[dim as keyof typeof verdict.dimension_scores];
    if (score != null && score < rule.min) {
      verdict.pass = false;
      verdict.violations.push(`${dim} ${score} < min ${rule.min}`);
    }
  }
  return verdict;
}

/** Live judge — OpenAI-compatible chat completions JSON mode */
export function openAiJudgeClient(): JudgeClient {
  // Prefer the LiteLLM gateway (any provider key: Gemini / OpenAI / Anthropic); direct OpenAI only as a fallback.
  const viaGateway = Boolean(process.env.EVAL_JUDGE_BASE_URL ?? process.env.LITELLM_BASE_URL);
  const base = viaGateway
    ? (process.env.EVAL_JUDGE_BASE_URL ?? `${process.env.LITELLM_BASE_URL!.replace(/\/(v1)?\/?$/, "")}/v1`)
    : (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1");
  const key = viaGateway ? (process.env.LITELLM_API_KEY ?? "local-dev-master-key") : process.env.OPENAI_API_KEY;
  const model = process.env.EVAL_JUDGE_MODEL ?? (viaGateway ? "reasoning-gemini" : "gpt-4o-mini");

  return {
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
          temperature: 0,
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