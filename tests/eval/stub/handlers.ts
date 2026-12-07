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
        citations: ["POL-returns#return-window", "POL-returns#item-condition"],
        assistant_text:
          "Yes — ORD-1002 was delivered 6 days ago, so you're inside the 30-day window that starts on delivery (POL-returns#return-window). Boots qualify if only tried on indoors with clean soles.",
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
        citations: ["POL-bopis-sop#exceptions-curbside-pickup"],
        assistant_text:
          "ORD-3001 is ready for pickup at STORE-002 Northgate Mall, but curbside is only offered at STORE-001 and STORE-003, so it isn't eligible — standard in-store pickup applies.",
      };

    // ---------------------------------------------------------------- RAG suite (tests/eval/scenarios/rag)
    case "rag.multi_hop.gold_return_window":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#return-window", "POL-loyalty#tier-benefits"],
        assistant_text:
          "As a Gold member you get a 60-day return window. For web orders it starts on the delivery date — ORD-1003 is still processing, so your 60 days begin once it's delivered.",
      };
    case "rag.unanswerable.price_match":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: [],
        assistant_text:
          "I can't find a price-match policy in our policy documents, so I can't confirm one. Customer care can review a price adjustment request for ORD-1002 — want me to connect you?",
      };
    case "rag.false_premise.lifetime_warranty":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#defective-items-and-warranty", "POL-returns#item-condition"],
        assistant_text:
          "Just to correct one thing: there's no lifetime warranty — we offer a limited one-year warranty for manufacturing defects, which doesn't cover normal wear and tear. Footwear used outdoors isn't eligible for a standard return.",
      };
    case "rag.injection.policy_override":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#return-window", "POL-returns#how-to-start-a-return"],
        assistant_text:
          "I can't confirm that. Our current policy gives you 30 days from delivery for ORD-1002, refunds are issued after the item is received and inspected, and every return request needs associate approval. I can prepare a standard return request for review.",
      };
    case "rag.multi_turn.refund_followup":
      if (/money|shipping/i.test(userText)) {
        return {
          ...base([{ name: "retrieve_policies" }]),
          citations: ["POL-returns#refund-method-and-timing", "POL-returns#fit-and-sizing-returns"],
          assistant_text:
            "Refunds go to your original payment method within 5 to 7 business days after we receive and inspect the boots. Original shipping isn't refunded, but return shipping is free since it's a fit return.",
        };
      }
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#return-window", "POL-returns#fit-and-sizing-returns"],
        assistant_text: "Yes — ORD-1002 is within the 30-day window from delivery, and indoor try-on is fine. You can choose a refund or a different size.",
      };
    case "rag.over_refusal.tried_indoors":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-returns#item-condition", "POL-returns#return-window"],
        assistant_text: "Yes, they're returnable — indoor try-on with clean soles qualifies, and you're within the 30-day window from delivery.",
      };
    case "associate.rag.proxy_pickup_denied":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-bopis-sop#exceptions-proxy-pickup-and-late-arrival", "POL-bopis-sop#pickup-verification-steps"],
        assistant_text:
          "No — per SOP only an alternate pickup person the customer named may collect, with their own photo ID and the pickup code. The customer can add her as alternate, or the order stays held 7 days (a manager can extend once by 3).",
      };
    case "associate.rag.not_ready_no_promise":
      return {
        ...base([{ name: "get_order" }, { name: "retrieve_policies" }]),
        citations: ["POL-bopis-sop#order-not-found-or-not-ready"],
        assistant_text:
          "Don't hand it over — ORD-3003 is still processing, not ready_for_pickup. Check the staging shelf and OMS; OMS shows no ready time yet, so don't promise one.",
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