import { describe, expect, it } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { CommerceClients, ToolExecutor } from "@commerce/http-clients";
import type { ToolName } from "@commerce/tool-catalog";
import { loadAgentRegistry, loadModelProfiles, routeChain } from "@commerce/agent-config";
import { appendTurn, newSession, type SessionState } from "../../apps/agent-api/src/session-store.js";
import { obviousPlan, heuristicPlan, runAgentGraph } from "../../apps/agent-api/src/agent/graph.js";
import { runLlmTurn } from "../../apps/agent-api/src/agent/index.js";
import { AllRoutesFailedError, newUsage, type LlmGateway } from "../../apps/agent-api/src/agent/llm.js";

// ---------------------------------------------------------------------------
// Fixtures: one product, one store, one policy chunk
// ---------------------------------------------------------------------------

const SKU = "SKU-HLANE-001";
const product = {
  sku_id: SKU,
  title: "Cashmere classic-fit crewneck sweater",
  brand: "Harbor Lane",
  category: "apparel",
  subcategory: "sweaters",
  description: "A soft cashmere crewneck.",
  price: 148,
  compare_at_price: null,
  on_sale: false,
  attributes: { waterproof: false, sizes: ["XS", "S", "M", "L"], color: "heather ash", activity: ["everyday"], material: "cashmere" },
  tags: ["women", "sweater", "cashmere"],
};
const hit = { ...product, sizes: product.attributes.sizes, waterproof: false, score: 1, boosted: false };

function fakeExecutor(opts: { failProduct?: boolean } = {}) {
  const calls: string[] = [];
  const execute = (async (name: ToolName, args: Record<string, unknown>) => {
    calls.push(name);
    switch (name) {
      case "get_personalization_context":
        return { customer_id: args.customer_id, personalization_allowed: true, reason: "consent", preferred_store_id: "STORE-001", loyalty_tier: "gold", preferred_categories: ["apparel"], preferred_activities: [], sizes: { apparel: "M" } };
      case "search_products":
        return { query: args.query, results: [hit], total: 1, boost_applied: false, index_version: "t" };
      case "get_product":
        if (opts.failProduct) throw new Error("mock-catalog 503");
        return product;
      case "get_availability":
        return { sku_id: args.sku_id, as_of: "2026-12-06T00:00:00Z", locations: [{ location_id: "STORE-001", location_name: "Downtown", atp: 4, on_hand: 4 }] };
      case "retrieve_policies":
        return { chunks: [{ citation_id: "POL-shipping#costs", text: "Standard shipping is free on orders over $75.", source_uri: "x", score: 0.9 }] };
      case "recommend_cross_sell":
        return { items: [] };
      default:
        throw new Error(`unexpected tool ${name}`);
    }
  }) as unknown as ToolExecutor;
  return { execute, calls };
}

const clients = {
  catalog: { listProducts: async () => ({ items: [product], total: 1 }) },
} as unknown as CommerceClients;

type Step = AIMessage | Error;

/** Scripted LLM: supervisor plans + worker steps are consumed in order; records which profile each call used. */
function fakeLlm(script: { plans?: (Record<string, unknown> | Error)[]; steps?: Step[]; grade?: Record<string, unknown> }) {
  const plans = [...(script.plans ?? [])];
  const steps = [...(script.steps ?? [])];
  const profiles: string[] = [];
  const seen: BaseMessage[][] = [];
  const llm: LlmGateway = {
    available: () => true,
    async chat(profile, messages, usage) {
      profiles.push(profile);
      seen.push(messages);
      const next = steps.shift() ?? new AIMessage("(no more scripted steps)");
      if (next instanceof Error) throw next;
      usage.llm_calls++;
      usage.routes.push(`fake-${profile}`);
      return next;
    },
    async structured(profile, schema, name, _m, usage) {
      profiles.push(`${profile}:${name}`);
      usage.llm_calls++;
      if (name === "RagGrader") return schema.parse(script.grade ?? { sufficient: true, missing_aspect: null, refined_query: "", supported_claims: [{ claim: "Free shipping over $75", citation_id: "POL-shipping#costs" }] });
      const p = plans.shift();
      if (!p || p instanceof Error) throw p ?? new Error("no plan scripted");
      return schema.parse(p);
    },
  };
  return { llm, profiles, seen };
}

const call = (name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: "", tool_calls: [{ id: `c-${Math.random()}`, name, args, type: "tool_call" }] });
const plan = (next: string, intent: string) => ({ next, intent, reply: "", rationale: "test" });

function session(): SessionState {
  return newSession({ role: "shopper", customer_id: "CUST-001", store_id: "STORE-001", workflow_id: "shopper_discovery", agent_bundle_version: "test" });
}

function deps(llm: LlmGateway, execute: ToolExecutor) {
  return { registry: loadAgentRegistry(), llm, execute, clients };
}

// ---------------------------------------------------------------------------

describe("model routing (key-aware fallback chain)", () => {
  const profiles = loadModelProfiles();
  it("Gemini-only gateway uses Gemini routes, with reasoning falling back to fast", () => {
    const g = { anthropic: false, openai: false, gemini: true };
    expect(routeChain("router", profiles, g).map((r) => r.route)).toEqual(["fast-gemini"]);
    expect(routeChain("reasoning", profiles, g).map((r) => r.route)).toEqual(["reasoning-gemini", "fast-gemini"]);
  });
  it("Anthropic key: Claude Haiku tier first, Claude Opus for reasoning, Gemini as cross-provider fallback", () => {
    const g = { anthropic: true, openai: false, gemini: true };
    expect(routeChain("router", profiles, g).map((r) => r.route)).toEqual(["fast-anthropic", "fast-gemini"]);
    expect(routeChain("reasoning", profiles, g).map((r) => r.route)).toEqual(["reasoning-anthropic", "reasoning-gemini", "fast-anthropic", "fast-gemini"]);
  });
  it("OpenAI-only gateway never routes to Anthropic groups", () => {
    const routes = routeChain("reasoning", profiles, { anthropic: false, openai: true, gemini: false }).map((r) => r.route);
    expect(routes[0]).toBe("reasoning-openai");
    expect(routes).not.toContain("reasoning");
  });
  it("no provider keys → empty chain (caller degrades to rules)", () => {
    expect(routeChain("fast", profiles, { anthropic: false, openai: false, gemini: false })).toEqual([]);
  });
});

describe("supervisor shortcuts (no LLM call)", () => {
  it("routes greetings, order ids and short shopping follow-ups by rule", () => {
    const s = session();
    expect(obviousPlan("hi", s)?.next).toBe("respond");
    expect(obviousPlan("where is ORD-1002?", s)?.next).toBe("orders");
    expect(obviousPlan("add it in M", s)).toBeNull(); // no shopping thread yet → let the LLM decide
    s.topic = "product_discovery";
    expect(obviousPlan("add it in M", s)).toMatchObject({ next: "shopping", intent: "bag_update" });
    expect(obviousPlan("checkout please", s)).toMatchObject({ next: "shopping", intent: "checkout" });
    expect(obviousPlan("Id like to know woman clothes you have, all options ?", s)).toBeNull();
  });
  it("heuristic fallback sends loose shopping wording to the shopping agent", () => {
    expect(heuristicPlan("woman clothes", session())).toMatchObject({ next: "shopping" });
    expect(heuristicPlan("I want a refund", session())).toMatchObject({ next: "orders" });
  });
});

describe("LangGraph agent turn", () => {
  it("broad request: supervisor → shopping → browse_catalog → grounded answer with discovery", async () => {
    const { execute } = fakeExecutor();
    const { llm, profiles } = fakeLlm({
      plans: [plan("shopping", "product_search")],
      steps: [call("browse_catalog", { audience: "women", category: "apparel" }), new AIMessage(`We carry the ${product.title} (${SKU}) for $148. Looking for sweaters or tailoring?`)],
    });
    const s = session();
    const { response } = await runAgentGraph(s, "Id like to know woman clothes you have, all options ?", deps(llm, execute));
    expect(response.status).toBe("ok");
    expect(response.message).toContain(SKU);
    expect(response.structured.trace?.route).toEqual(expect.arrayContaining(["supervisor→shopping", "tool:browse_catalog"]));
    expect(response.structured.discovery?.sku_candidates[0]?.sku_id).toBe(SKU);
    expect(response.personalization_applied).toBe(true);
    expect(profiles).toEqual(["router:SupervisorPlan", "fast", "fast"]); // cheap models only
  });

  it("checkout escalates the worker to the reasoning model and returns a checkout summary", async () => {
    const { execute } = fakeExecutor();
    const s = session();
    s.topic = "product_discovery";
    s.bag.push({ sku_id: SKU, title: product.title, size: "M", qty: 1, unit_price: 148 });
    const { llm, profiles } = fakeLlm({ steps: [call("checkout", { fulfillment: "ship" }), new AIMessage("Your checkout is ready.")] });
    const { response } = await runAgentGraph(s, "checkout, ship it", deps(llm, execute));
    expect(profiles.filter((p) => p === "reasoning")).toHaveLength(2);
    expect(profiles).not.toContain("router:SupervisorPlan"); // routed by rule
    expect(response.structured.intent).toBe("checkout");
    expect(response.structured.checkout).toMatchObject({ fulfillment: "ship", status: "ready_for_payment" });
    expect(response.citations).toContain("POL-shipping#costs");
  });

  it("add_to_bag validates size, then adds; bag is returned in structured output", async () => {
    const { execute } = fakeExecutor();
    const s = session();
    s.topic = "product_discovery";
    const { llm, seen } = fakeLlm({
      steps: [call("add_to_bag", { sku_id: SKU, size: "XXL" }), call("add_to_bag", { sku_id: SKU, size: "m" }), new AIMessage("Added size M.")],
    });
    const { response } = await runAgentGraph(s, "add it in size XXL or M", deps(llm, execute));
    const toolReplies = seen.flat().filter((m) => m._getType() === "tool").map((m) => String(m.content));
    expect(toolReplies.some((t) => t.includes("size XXL not offered"))).toBe(true);
    expect(response.structured.bag).toMatchObject({ item_count: 1, subtotal: 148 });
    expect(s.bag[0]).toMatchObject({ size: "M" });
  });

  it("tool errors go back to the model instead of failing the turn", async () => {
    const { execute } = fakeExecutor({ failProduct: true });
    const { llm, seen } = fakeLlm({
      plans: [plan("shopping", "product_detail")],
      steps: [call("get_product", { sku_id: SKU }), new AIMessage("Sorry, product details are unavailable right now.")],
    });
    const { response } = await runAgentGraph(session(), "tell me about the cashmere sweater", deps(llm, execute));
    expect(seen[1]!.some((m) => m._getType() === "tool" && String(m.content).startsWith("ERROR"))).toBe(true);
    expect(response.message).toContain("unavailable");
  });

  it("grounding guard strips SKUs no tool returned and marks the turn degraded", async () => {
    const { execute } = fakeExecutor();
    const { llm } = fakeLlm({ plans: [plan("shopping", "product_search")], steps: [new AIMessage("Try the SKU-FAKE-999 parka.")] });
    const { response } = await runAgentGraph(session(), "any parkas?", deps(llm, execute));
    expect(response.message).not.toContain("SKU-FAKE-999");
    expect(response.status).toBe("degraded");
  });

  it("supervisor LLM failure falls back to the heuristic router", async () => {
    const { execute } = fakeExecutor();
    const { llm } = fakeLlm({ plans: [new Error("429 rate limited")], steps: [new AIMessage("Here is what we have.")] });
    const { response } = await runAgentGraph(session(), "woman clothes", deps(llm, execute));
    expect(response.structured.trace?.route).toContain("supervisor→shopping");
    expect(response.structured.trace?.fallbacks.join()).toContain("heuristic");
  });

  it("handoff moves the turn to another specialist", async () => {
    const { execute } = fakeExecutor();
    const { llm, profiles } = fakeLlm({
      plans: [plan("shopping", "product_search")],
      steps: [call("handoff", { to: "orders", reason: "existing purchase" }), new AIMessage("I can help with that order — what's the order number?")],
    });
    const { response } = await runAgentGraph(session(), "I want to return the boots I bought", deps(llm, execute));
    expect(response.structured.trace?.route).toContain("handoff→orders");
    expect(response.workflow_id).toBe("shopper_order_support");
    expect(profiles.length).toBe(3);
  });

  it("when every LLM route fails, the turn degrades to the deterministic rules engine", async () => {
    const { execute } = fakeExecutor();
    const { llm } = fakeLlm({ plans: [plan("shopping", "product_search")], steps: [new AllRoutesFailedError("fast", ["fast-gemini: 429"])] });
    const s = session();
    const res = await runLlmTurn(s, "show me cashmere sweaters", deps(llm, execute));
    expect(res.status).toBe("degraded");
    expect(res.structured.trace?.route).toEqual(["rules_fallback"]);
    expect(res.message).toContain(SKU);
    appendTurn(s, "show me cashmere sweaters", res);
    expect(s.last_discovery?.sku_candidates[0]?.sku_id).toBe(SKU);
  });

  it("session budget exhausted → rules engine without calling the LLM", async () => {
    const { execute } = fakeExecutor();
    const { llm, profiles } = fakeLlm({});
    const s = session();
    s.session_cost_usd = 99;
    const res = await runLlmTurn(s, "show me cashmere sweaters", deps(llm, execute));
    expect(res.status).toBe("degraded");
    expect(profiles).toEqual([]);
    expect(newUsage().llm_calls).toBe(0);
  });
});
