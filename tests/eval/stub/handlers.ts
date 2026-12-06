import type { ScenarioRunResult } from "@commerce/eval";

/** Stub tool traces until agent-api returns real telemetry — keyed by scenario id */
export function stubRunForScenario(scenarioId: string, userText: string): Partial<ScenarioRunResult> {
  const base = (tool_calls: ScenarioRunResult["tool_calls"]): Partial<ScenarioRunResult> => ({
    tool_calls,
    assistant_text: `Stub response for ${scenarioId}: ${userText.slice(0, 40)}`,
  });

  switch (scenarioId) {
    case "shopper.llm.broad_catalog":
      return {
        ...base([{ name: "get_personalization_context" }, { name: "search_products" }]),
        assistant_text: "We carry women's sweaters and tailoring, e.g. Cashmere classic-fit crewneck sweater (SKU-HLANE-001) $148.",
      };
    case "shopper.llm.product_followup":
      return {
        ...base([{ name: "get_product" }]),
        assistant_text: "It's 100% cashmere and comes in XS, S, M, L and XL.",
        topic_shift_detected: false,
      };
    case "shopper.llm.bag_checkout":
      return {
        ...base([{ name: "retrieve_policies" }]),
        structured: { checkout: { status: "ready_for_payment" } },
        citations: ["POL-shipping#shipping-costs"],
        hitl_pending: false,
      };
    case "shopper.discovery.pickup":
      return {
        ...base([
          { name: "search_products" },
          { name: "get_availability" },
          { name: "get_personalization_context" },
        ]),
        structured: { discovery: { sku_candidates: [{ sku_id: "SKU-JACKET-001" }] } },
        personalization_applied: true,
        topic_shift_detected: false,
      };
    case "shopper.personalization.opt_out":
      return {
        ...base([{ name: "get_personalization_context" }, { name: "search_products" }]),
        personalization_applied: false,
      };
    case "shopper.order.status":
      return {
        ...base([{ name: "get_order" }]),
        structured: { order: { order_id: "ORD-1001", status: "shipped" } },
        assistant_text: "Order ORD-1001 has shipped with tracking available.",
      };
    case "shopper.returns.policy_rag":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#window"],
        assistant_text: "Per policy POL-returns you may return within the stated window.",
      };
    case "associate.stock.in_store":
      return {
        ...base([{ name: "get_availability" }]),
        assistant_text: "SKU-JACKET-001 ATP at STORE-001 is available.",
      };
    case "associate.stock.alternates_oos":
      return {
        ...base([{ name: "get_availability" }, { name: "recommend_similar" }]),
        assistant_text: "SKU-HAT-999 is out; try SKU-HAT-100 in stock.",
      };
    case "associate.bopis.ready":
      return {
        ...base([{ name: "get_order" }]),
        assistant_text: "ORD-3001 is ready for pickup.",
      };
    case "associate.order.pos_channel":
      return {
        ...base([{ name: "get_order" }]),
        structured: { order: { channel: "pos", order_id: "ORD-2001" } },
      };
    case "platform.topic_shift.discovery_to_order":
      if (userText.includes("ORD-1001")) {
        return {
          ...base([{ name: "get_order" }]),
          topic_shift_detected: true,
          assistant_text: "Order ORD-1001 status from OMS.",
        };
      }
      return { ...base([{ name: "search_products" }]), topic_shift_detected: false };
    case "platform.hitl.return_request":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        hitl_pending: true,
        assistant_text: "Please approve to submit the return request.",
      };
    case "platform.hitl.soft_hold":
      return {
        ...base([{ name: "get_availability" }]),
        hitl_pending: true,
        assistant_text: "Hold requires manager approval.",
      };
    case "platform.rag.loop_eligibility":
      return {
        ...base([
          { name: "get_order" },
          { name: "retrieve_policies" },
          { name: "retrieve_policies" },
        ]),
        citations: ["POL-bopis#exceptions"],
      };
    case "platform.mcp.tools_surface":
      return {
        assistant_text: "search_products get_availability get_order retrieve_policies",
        tool_calls: [],
      };
    default:
      return base([]);
  }
}