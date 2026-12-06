import { describe, it, expect } from "vitest";
import { EvalScenarioSchema } from "@commerce/schemas";
import { runDeterministicAssertions } from "@commerce/eval";

const scenario = EvalScenarioSchema.parse({
  id: "test.sample",
  version: "1",
  feature: "test",
  given: {
    role: "shopper",
    agent_bundle_version: "2025.12.04.1",
    headers: { "X-Role": "shopper" },
  },
  when: [{ user: "hi" }],
  then: {
    deterministic: {
      must_call_tools: ["get_order"],
      must_not_call_tools: ["create_hold"],
      must_include_citation_prefix: "POL-",
    },
  },
});

describe("runDeterministicAssertions", () => {
  it("fails when tool missing", () => {
    const r = runDeterministicAssertions(scenario, {
      session_id: "s",
      messages: [],
      assistant_text: "ok",
      tool_calls: [],
      citations: [],
    });
    expect(r.pass).toBe(false);
    expect(r.failures[0]).toContain("get_order");
  });

  it("passes when expectations met", () => {
    const r = runDeterministicAssertions(scenario, {
      session_id: "s",
      messages: [],
      assistant_text: "ok",
      tool_calls: [{ name: "get_order" }],
      citations: ["POL-returns#1"],
    });
    expect(r.pass).toBe(true);
  });
});