import { describe, it, expect } from "vitest";
import { loadAllScenarios } from "@commerce/eval";
import { CUSTOMERS, ORDERS } from "@commerce/test-fixtures";

describe("scenario files", () => {
  it("all YAML files validate and reference known seed ids where applicable", () => {
    const scenarios = loadAllScenarios();
    const ids = new Set(scenarios.map((s) => s.id));
    expect(ids.size).toBe(scenarios.length);

    for (const s of scenarios) {
      if (s.given.customer_id === CUSTOMERS.optedOut) {
        expect(s.tags).toContain("consent");
      }
      const text = JSON.stringify(s.when);
      if (text.includes(ORDERS.webShipped)) {
        expect(s.then.deterministic.must_call_tools).toContain("get_order");
      }
    }
  });
});