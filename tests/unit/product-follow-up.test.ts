import { describe, expect, it } from "vitest";
import type { ToolExecutor } from "@commerce/http-clients";
import type { ToolName } from "@commerce/tool-catalog";
import { appendTurn, newSession } from "../../apps/agent-api/src/session-store.js";
import { runRulesTurn } from "../../apps/agent-api/src/rules-turn.js";

describe("product discovery follow-up", () => {
  it("answers material, size, and color questions about the recommended product", async () => {
    const session = newSession({
      role: "shopper",
      customer_id: null,
      store_id: "STORE-001",
      workflow_id: "shopper_discovery",
      agent_bundle_version: "test",
    });
    const execute = (async (name: ToolName) => {
      if (name === "search_products") {
        return {
          results: [{
            sku_id: "SKU-HLANE-001", title: "Cashmere classic-fit crewneck sweater", brand: "Harbor Lane",
            category: "apparel", subcategory: "sweaters", price: 148, compare_at_price: null, on_sale: false,
            sizes: ["XS", "S", "M", "L", "XL"], waterproof: false, score: 1, boosted: false,
          }],
          total: 1,
        };
      }
      if (name === "get_availability") {
        return { sku_id: "SKU-HLANE-001", as_of: "2026-12-06T00:00:00Z", locations: [{ location_id: "STORE-001", location_name: "Downtown Flagship", atp: 9 }] };
      }
      if (name === "get_product") {
        return {
          sku_id: "SKU-HLANE-001", title: "Cashmere classic-fit crewneck sweater", brand: "Harbor Lane",
          category: "apparel", subcategory: "sweaters",
          description: "A soft cashmere crewneck in a classic fit.", price: 148, compare_at_price: null, on_sale: false,
          attributes: { waterproof: false, sizes: ["XS", "S", "M", "L", "XL"], color: "heather ash", activity: ["everyday"], material: "cashmere" },
          tags: ["women", "sweater", "cashmere"],
        };
      }
      throw new Error(`Unexpected tool: ${name}`);
    }) as ToolExecutor;

    const search = await runRulesTurn(session, "Show me women’s cashmere sweaters", execute);
    appendTurn(session, "Show me women’s cashmere sweaters", search);
    const details = await runRulesTurn(session, "What material is it, and what sizes and colors are available?", execute);

    expect(details.structured.intent).toBe("product_detail");
    expect(details.message).toContain("Material: cashmere");
    expect(details.message).toContain("Color: heather ash");
    expect(details.message).toContain("Sizes: XS, S, M, L, XL");
    expect(details.message).not.toContain("How can I help");
  });
});
