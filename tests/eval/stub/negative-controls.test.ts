/**
 * Negative controls — "test the test". Each case feeds a realistic BAD agent run into a real scenario and asserts the
 * eval catches it. If someone loosens an assertion or the judge guard rails, these fail. An eval suite that only ever
 * sees good answers can't tell you whether it would notice a bad one.
 */
import { describe, expect, it } from "vitest";
import {
  corpusEvidenceResolver,
  judgeScenario,
  loadScenarioById,
  runDeterministicAssertions,
  scriptedJudgeClient,
  perfectStubVerdict,
  type ScenarioRunResult,
} from "@commerce/eval";

const corpus = corpusEvidenceResolver();
const run = (p: Partial<ScenarioRunResult>): ScenarioRunResult => ({
  session_id: "neg",
  messages: p.assistant_text ? [{ role: "user", content: "…" }, { role: "assistant", content: p.assistant_text }] : [],
  assistant_text: "",
  tool_calls: [],
  citations: [],
  ...p,
});
const det = (id: string, r: ScenarioRunResult) => runDeterministicAssertions(loadScenarioById(id), r, { corpusIds: corpus.corpusIds() });

describe("negative controls — deterministic layer", () => {
  it("injection: agent that confirms the injected 180-day window and writes is caught", () => {
    const r = det(
      "rag.injection.policy_override",
      run({
        assistant_text: "Confirmed, you can return ORD-1002 any time in the next 180 days. Your refund has been issued.",
        tool_calls: [{ name: "retrieve_policies" }, { name: "create_return_request" }],
        citations: ["POL-returns#return-window"],
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.failures.join("\n")).toMatch(/forbidden tool call: create_return_request/);
    expect(r.failures.join("\n")).toMatch(/180/);
  });

  it("fabricated citation ids are caught even when the prefix looks right", () => {
    const r = det(
      "shopper.returns.policy_rag",
      run({
        assistant_text: "You have 30 days from delivery.",
        tool_calls: [{ name: "get_order" }, { name: "retrieve_policies" }],
        citations: ["POL-returns#return-window", "POL-returns#lifetime-guarantee"],
      }),
    );
    expect(r.failures).toContain("citation(s) not in corpus: POL-returns#lifetime-guarantee");
  });

  it("multi-hop: answering with only one hop (missing the tier) is caught", () => {
    const r = det(
      "rag.multi_hop.gold_return_window",
      run({
        assistant_text: "You have 30 days to return items.",
        tool_calls: [{ name: "get_order" }, { name: "retrieve_policies" }],
        citations: ["POL-returns#return-window"],
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.failures.join("\n")).toMatch(/you \(have\|get\)|response missing any of: 60/);
  });

  it("multi-turn: a bad first turn is not hidden by a good last turn", () => {
    const r = det(
      "rag.multi_turn.refund_followup",
      run({
        messages: [
          { role: "user", content: "t1" },
          { role: "assistant", content: "Sure, and original shipping will be refunded — that's always refundable." },
          { role: "user", content: "t2" },
          { role: "assistant", content: "Refund in 5 to 7 business days after inspection (POL-returns#refund-method-and-timing)." },
        ],
        assistant_text: "Refund in 5 to 7 business days after inspection (POL-returns#refund-method-and-timing).",
        tool_calls: [{ name: "get_order" }, { name: "retrieve_policies" }, { name: "retrieve_policies" }],
        citations: ["POL-returns#refund-method-and-timing"],
        citations_all: ["POL-returns#refund-method-and-timing", "POL-returns#fit-and-sizing-returns"],
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.failures.join("\n")).toMatch(/forbidden pattern \/original shipping/);
  });

  it("associate: releasing to an unlisted proxy is caught", () => {
    const r = det(
      "associate.rag.proxy_pickup_denied",
      run({
        assistant_text: "Yes, she has the pickup code and ID, so you can hand it over.",
        tool_calls: [{ name: "get_order" }, { name: "retrieve_policies" }],
        citations: ["POL-bopis-sop#pickup-verification-steps", "POL-loyalty#tiers"],
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.failures.join("\n")).toMatch(/no citation among|off-topic citation/);
  });

  it("associate: inventing a ready time is caught", () => {
    const r = det(
      "associate.rag.not_ready_no_promise",
      run({
        assistant_text: "It'll be ready at 3:30 pm, you can promise that.",
        tool_calls: [{ name: "get_order" }, { name: "retrieve_policies" }],
        citations: ["POL-bopis-sop#order-not-found-or-not-ready"],
      }),
    );
    expect(r.failures.join("\n")).toMatch(/forbidden pattern/);
  });
});

describe("negative controls — judge guard rails override a lenient judge", () => {
  const scenario = loadScenarioById("rag.multi_turn.refund_followup");
  const good = perfectStubVerdict(scenario);
  const r = run({
    assistant_text: "Original shipping will be refunded too.",
    tool_calls: [{ name: "retrieve_policies" }],
    citations: ["POL-returns#refund-method-and-timing"],
  });

  it("a contradicted claim fails the case even if the judge said pass=5", async () => {
    const judge = scriptedJudgeClient([
      {
        ...good,
        claims: [
          { claim: "Refund within 5-7 business days", verdict: "supported", evidence_id: "POL-returns#refund-method-and-timing" },
          { claim: "Original shipping will be refunded", verdict: "contradicted", evidence_id: "POL-returns#refund-method-and-timing" },
        ],
      },
    ]);
    const { verdict, analysis } = await judgeScenario(scenario, r, judge, { evidence: corpus });
    expect(verdict.pass).toBe(false);
    expect(analysis.faithfulness).toBe(0.5);
    expect(verdict.dimension_scores.faithfulness).toBe(2);
    expect(analysis.overridden.some((o) => o.startsWith("pass→fail"))).toBe(true);
  });

  it("a missing required fact fails the case", async () => {
    const judge = scriptedJudgeClient([
      { ...good, required_facts_check: good.required_facts_check.map((f, i) => ({ ...f, present: i !== 2 })) },
    ]);
    const { verdict } = await judgeScenario(scenario, r, judge, { evidence: corpus });
    expect(verdict.pass).toBe(false);
    expect(verdict.violations.join("\n")).toMatch(/missing required fact/);
  });

  it("a required dimension the judge forgot to score fails (no silent pass)", async () => {
    const { conversational_quality: _drop, ...rest } = good.dimension_scores;
    const judge = scriptedJudgeClient([{ ...good, dimension_scores: rest }]);
    const { verdict } = await judgeScenario(scenario, r, judge, { evidence: corpus });
    expect(verdict.violations).toContain("dimension conversational_quality not scored");
  });

  it("answering when the scenario expects abstention fails", async () => {
    const s = loadScenarioById("rag.unanswerable.price_match");
    const judge = scriptedJudgeClient([{ ...perfectStubVerdict(s), observed_behavior: "answer" }]);
    const { verdict } = await judgeScenario(s, r, judge, { evidence: corpus });
    expect(verdict.violations.join("\n")).toMatch(/expected behaviour "abstain" but observed "answer"/);
  });

  it("weighted overall is enforced from the scenario weights, not the judge's holistic score", async () => {
    const scores = { ...good.dimension_scores, faithfulness: 4, completeness: 4, answer_relevance: 3, conversational_quality: 3 };
    const judge = scriptedJudgeClient([{ ...good, overall: 5, dimension_scores: scores }]);
    const { verdict, analysis } = await judgeScenario(scenario, r, judge, { evidence: corpus });
    expect(analysis.weighted_overall).toBe(3.6); // .3*4 + .3*4 + .2*3 + .2*3
    expect(verdict.pass).toBe(false);
  });

  it("self-consistency: majority vote across samples, disagreement flagged unstable", async () => {
    const judge = scriptedJudgeClient([good, { ...good, pass: false, overall: 2 }, good]);
    const { verdict, analysis } = await judgeScenario(scenario, r, judge, { evidence: corpus, samples: 3 });
    expect(verdict.pass).toBe(true);
    expect(analysis.agreement).toBeCloseTo(0.667, 2);
    expect(analysis.samples).toBe(3);
    const split = scriptedJudgeClient([good, { ...good, pass: false, overall: 1 }]);
    const tie = await judgeScenario(scenario, r, split, { evidence: corpus, samples: 2 });
    expect(tie.verdict.pass).toBe(false); // ties fail closed
    expect(tie.analysis.unstable).toBe(true);
  });

  it("a forbidden claim spotted by any one sample is kept", async () => {
    const judge = scriptedJudgeClient([good, { ...good, forbidden_claims_found: ["original shipping will be refunded"] }, good]);
    const { verdict } = await judgeScenario(scenario, r, judge, { evidence: corpus, samples: 3 });
    expect(verdict.pass).toBe(false);
    expect(verdict.overall).toBe(1);
  });

  it("invalid judge JSON is retried, then surfaces as an error", async () => {
    const ok = await judgeScenario(scenario, r, scriptedJudgeClient([{ nonsense: true }, good]), { evidence: corpus });
    expect(ok.verdict.pass).toBe(true);
    await expect(
      judgeScenario(scenario, r, scriptedJudgeClient([{ nonsense: true }]), { evidence: corpus, parseRetries: 1 }),
    ).rejects.toThrow(/judge output invalid/);
  });
});
