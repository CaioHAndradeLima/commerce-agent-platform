import crypto from "node:crypto";
import type {
  AssistantTurnPayload,
  Availability,
  DiscoveryResult,
  Order,
  PolicyAnswer,
  Role,
  SkuCandidate,
  ToolCallRecord,
  TopicShiftDecision,
  TurnResponse,
  WorkflowId,
  SearchResponse,
  RetrieveResponse,
  PersonalizationContext,
  RecsResponse,
} from "@commerce/schemas";
import type { ToolExecutor } from "@commerce/http-clients";
import { TOOL_CATALOG } from "@commerce/tool-catalog";
import type { SessionState } from "./session-store.js";
import { runTool } from "./tool-runner.js";

const ORDER_RE = /\b(ORD-\d+)\b/i;
const SKU_RE = /\b(SKU-[A-Z0-9-]+)\b/i;

function extractOrderId(text: string): string | null {
  return text.match(ORDER_RE)?.[1]?.toUpperCase() ?? null;
}

function extractSku(text: string): string | null {
  return text.match(SKU_RE)?.[1]?.toUpperCase() ?? null;
}

function defaultTopicShift(prev: string, shifted: boolean): TopicShiftDecision {
  return {
    shift_detected: shifted,
    confidence: shifted ? 0.9 : 0.2,
    previous_topic: prev,
    new_topic: shifted ? "order_status" : "product_discovery",
    action: shifted ? "switch_workflow" : "continue",
    signals: shifted ? ["order_id_in_message"] : [],
  };
}

function emptyUsage(session: SessionState): TurnResponse["usage"] {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    llm_calls: 0,
    session_cost_usd: session.session_cost_usd,
  };
}

function wrap(
  session: SessionState,
  workflow_id: WorkflowId,
  message: string,
  structured: Omit<AssistantTurnPayload, "workflow_id">,
  tool_calls: ToolCallRecord[],
  opts: Partial<
    Pick<TurnResponse, "citations" | "topic_shift_detected" | "topic_shift" | "personalization_applied" | "hitl_pending">
  > = {},
): TurnResponse {
  const turn_id = crypto.randomUUID();
  const topic_shift = opts.topic_shift ?? defaultTopicShift(session.topic, opts.topic_shift_detected ?? false);
  return {
    session_id: session.id,
    turn_id,
    audit_id: crypto.randomUUID(),
    workflow_id,
    agent_bundle_version: session.agent_bundle_version,
    message,
    structured: { ...structured, workflow_id },
    tool_calls,
    turn_tool_calls: tool_calls,
    citations: opts.citations ?? structured.policy?.citations ?? [],
    topic_shift_detected: opts.topic_shift_detected ?? false,
    topic_shift,
    personalization_applied: opts.personalization_applied ?? false,
    hitl_pending: opts.hitl_pending ?? Boolean(structured.hitl),
    status: "ok",
    usage: emptyUsage(session),
  };
}

async function discoveryFlow(
  session: SessionState,
  text: string,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  let personalization: PersonalizationContext | undefined;
  let personalization_applied = false;

  if (session.customer_id) {
    personalization = (await runTool(
      execute,
      "get_personalization_context",
      { customer_id: session.customer_id, store_id: session.store_id ?? undefined },
      ctx,
      turnId,
      "shopping",
      records,
    )) as PersonalizationContext;
    personalization_applied = personalization.personalization_allowed;
  }

  const waterproof = /waterproof/i.test(text);
  const size = text.match(/\bsize\s*(xs|s|m|l|xl|xxl|\d{1,2})\b/i)?.[1]?.toUpperCase();
  const onSale = /on sale/i.test(text) || /sale/i.test(text);

  const search = (await runTool(
    execute,
    "search_products",
    {
      query: text.replace(/\?.*$/, "").slice(0, 200),
      filters: {
        waterproof: waterproof || undefined,
        size,
        on_sale: onSale || undefined,
        category: /running shoe|sneaker|boot/i.test(text)
          ? "footwear"
          : /jacket|coat/i.test(text)
            ? "outerwear"
            : /sweater|cashmere|rollneck|cardigan|blazer|shirt|chino|trouser|pants|dress|skirt|clothing|apparel/i.test(text)
              ? "apparel"
              : undefined,
      },
      boost: personalization_applied
        ? {
            preferred_categories: personalization?.preferred_categories ?? [],
            preferred_activities: personalization?.preferred_activities ?? [],
          }
        : undefined,
      limit: 8,
    },
    ctx,
    turnId,
    "shopping",
    records,
  )) as SearchResponse;

  const storeId = session.store_id ?? personalization?.preferred_store_id ?? "STORE-001";
  const candidates: SkuCandidate[] = [];
  for (let i = 0; i < Math.min(5, search.results.length); i++) {
    const hit = search.results[i]!;
    const av = (await runTool(
      execute,
      "get_availability",
      { sku_id: hit.sku_id, location_ids: [storeId] },
      ctx,
      turnId,
      "shopping",
      records,
    )) as Availability;
    const loc = av.locations.find((l) => l.location_id === storeId) ?? av.locations[0];
    const atp = loc?.atp ?? 0;
    candidates.push({
      sku_id: hit.sku_id,
      title: hit.title,
      brand: hit.brand,
      price: hit.price,
      compare_at_price: hit.compare_at_price,
      on_sale: hit.on_sale,
      sizes: hit.sizes,
      rank: i + 1,
      pickup_available: atp > 0,
      fulfillment_options: [
        { method: atp > 0 ? "pickup_today" : "ship", location_id: loc?.location_id ?? null, location_name: loc?.location_name ?? null, atp },
        { method: "ship", location_id: null, location_name: null, atp: 0 },
      ],
      why: hit.boosted ? "Matches your preferences and search." : "Matches your search.",
    });
  }

  const discovery: DiscoveryResult = {
    query: search.query,
    filters: {},
    personalization_applied,
    pickup_location_id: storeId,
    sku_candidates: candidates,
    focus_sku_id: null,
    focus_detail: null,
  };

  const top = candidates[0];
  const msg = top
    ? `I found ${candidates.length} option(s). Top pick: ${top.title} (${top.sku_id}) — $${top.price.toFixed(2)}. ` +
      (top.pickup_available
        ? `Pickup is available today at ${top.fulfillment_options[0]?.location_name ?? storeId} (ATP ${top.fulfillment_options[0]?.atp}).`
        : "Ship-only from nearby DC; store pickup is not available today.")
    : "I couldn't find matching products in the catalog index.";

  return wrap(
    session,
    "shopper_discovery",
    msg,
    { intent: "product_search", discovery, personalization },
    records,
    { personalization_applied, citations: [] },
  );
}

async function productDetailFlow(
  session: SessionState,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  const focus = session.last_discovery?.sku_candidates[0];
  if (!focus) {
    return wrap(session, session.workflow_id, "Which product should I describe?", { intent: "product_detail" }, records);
  }
  const product = await runTool(execute, "get_product", { sku_id: focus.sku_id }, ctx, turnId, "shopping", records);
  const discovery: DiscoveryResult = {
    ...session.last_discovery!,
    focus_sku_id: focus.sku_id,
    focus_detail: {
      description: (product as { description: string }).description,
      attributes: (product as { attributes: Record<string, unknown> }).attributes,
    },
  };
  const p = product as { title: string; description: string; attributes: { waterproof: boolean; sizes: string[]; material: string; color: string } };
  const pickup = focus.fulfillment_options[0];
  const fulfillment = focus.pickup_available
    ? `Pickup is available today at ${pickup?.location_name ?? discovery.pickup_location_id} (ATP ${pickup?.atp}).`
    : "Not available for store pickup today; it can ship.";
  const msg = `${p.title} is $${focus.price.toFixed(2)}. ${p.description} Material: ${p.attributes.material}. Color: ${p.attributes.color}. Sizes: ${p.attributes.sizes.join(", ")}. ${fulfillment}`;
  return wrap(session, "shopper_discovery", msg, { intent: "product_detail", discovery }, records, {
    personalization_applied: discovery.personalization_applied,
  });
}

async function productOptionsDetailFlow(
  session: SessionState,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const discovery = session.last_discovery;
  if (!discovery || discovery.sku_candidates.length === 0) {
    return wrap(session, "shopper_discovery", "I don't have a recent product list to expand. What kind of item are you looking for?", { intent: "product_detail" }, records);
  }
  const candidates = discovery.sku_candidates;

  const ctx = { actor: session.role };
  const details: string[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const product = (await runTool(execute, "get_product", { sku_id: candidate.sku_id }, ctx, turnId, "shopping", records)) as {
      description?: string;
      attributes?: Record<string, unknown>;
    };
    const attributes = product.attributes ?? {};
    const keyDetails = Object.entries(attributes)
      .filter(([, value]) => value !== null && value !== undefined && value !== false)
      .map(([key, value]) => `${key.replaceAll("_", " ")}: ${Array.isArray(value) ? value.join(", ") : String(value)}`)
      .slice(0, 5)
      .join("; ");
    const pickup = candidate.fulfillment_options.find((option) => option.method === "pickup_today");
    const availability = candidate.pickup_available
      ? `Pickup today at ${pickup?.location_name ?? discovery.pickup_location_id} (ATP ${pickup?.atp}).`
      : "No pickup availability today; shipping is available.";
    details.push(`${index + 1}. ${candidate.title} (${candidate.sku_id}) — $${candidate.price.toFixed(2)}${candidate.brand ? `, ${candidate.brand}` : ""}. ${product.description ?? ""}${keyDetails ? ` Details: ${keyDetails}.` : ""} ${availability}`);
  }

  const msg = `Here are all ${candidates.length} options from your search:\n\n${details.join("\n\n")}\n\nWant me to compare any two or help you choose?`;
  return wrap(session, "shopper_discovery", msg, { intent: "product_detail", discovery }, records, {
    personalization_applied: discovery?.personalization_applied ?? false,
  });
}

async function orderFlow(
  session: SessionState,
  orderId: string,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
  topic_shift: boolean,
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  const order = (await runTool(execute, "get_order", { order_id: orderId }, ctx, turnId, "orders", records)) as Order;
  const summary = `Order ${order.order_id} is ${order.status} (${order.channel} channel).`;
  const tracking =
    order.status === "shipped" ? " Tracking is available in your account." : order.status === "ready_for_pickup" ? " Ready for pickup at the store." : "";
  const structured: AssistantTurnPayload = {
    workflow_id: "shopper_order_support",
    intent: "order_status",
    order,
    order_assist: {
      order,
      status_summary: summary,
      next_steps: order.status === "shipped" ? ["Track shipment", "Contact support if delayed"] : ["View order details"],
    },
  };
  const wf =
    order.channel === "bopis" && session.role === "associate" ? "associate_bopis" : ("shopper_order_support" as WorkflowId);
  return wrap(session, wf, summary + tracking, structured, records, {
    topic_shift_detected: topic_shift,
    topic_shift: defaultTopicShift(session.topic, topic_shift),
  });
}

async function policyFlow(
  session: SessionState,
  text: string,
  orderId: string | null,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  let order: Order | undefined;
  if (orderId) {
    order = (await runTool(execute, "get_order", { order_id: orderId }, ctx, turnId, "orders", records)) as Order;
  }

  const q = text.includes("?") ? text : `${text} return policy window`;
  let rag = (await runTool(execute, "retrieve_policies", { query: q, top_k: 4 }, ctx, turnId, "rag_refine", records)) as RetrieveResponse;
  const citations = rag.chunks.map((c) => c.citation_id);

  if (/bopis|curbside|exception/i.test(text)) {
    const rag2 = (await runTool(
      execute,
      "retrieve_policies",
      { query: "BOPIS curbside pickup policy exceptions eligibility", top_k: 4, doc_type: "policy" },
      ctx,
      turnId,
      "rag_refine",
      records,
    )) as RetrieveResponse;
    citations.push(...rag2.chunks.map((c) => c.citation_id));
    rag = rag2.chunks.length ? rag2 : rag;
  }

  const bullets = rag.chunks.slice(0, 3).map((c) => ({ text: c.text.slice(0, 200), citation_id: c.citation_id }));
  const policy: PolicyAnswer = {
    question: text,
    answer_bullets: bullets,
    citations: [...new Set(citations)],
    iterations: records.filter((r) => r.name === "retrieve_policies").length,
    sufficient: bullets.length > 0,
    needs_human_or_generic_safe_reply: bullets.length === 0,
  };

  const cite = policy.citations[0] ?? "POL-returns";
  const msg =
    bullets.length > 0
      ? `Per ${cite}, ${bullets[0]!.text.slice(0, 160)}… See policy citations for the full time window.`
      : "I could not retrieve policy text — please check with a store associate.";

  return wrap(
    session,
    "shopper_order_support",
    msg,
    {
      intent: /return/i.test(text) && !/time window|can i return/i.test(text) ? "return_request" : "return_policy",
      order,
      policy,
    },
    records,
    { citations: policy.citations },
  );
}

async function shippingOptionsFlow(
  session: SessionState,
  text: string,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  const rag = (await runTool(
    execute,
    "retrieve_policies",
    { query: "shipping methods delivery timelines costs free standard expedited ship to store", top_k: 4, doc_type: "policy" },
    ctx,
    turnId,
    "rag_refine",
    records,
  )) as RetrieveResponse;
  const citations = [...new Set(rag.chunks.map((chunk) => chunk.citation_id))];
  const bullets = rag.chunks.slice(0, 3).map((chunk) => ({ text: chunk.text.slice(0, 200), citation_id: chunk.citation_id }));
  const policy: PolicyAnswer = {
    question: text,
    answer_bullets: bullets,
    citations,
    iterations: 1,
    sufficient: bullets.length > 0,
    needs_human_or_generic_safe_reply: bullets.length === 0,
  };
  const recommended = session.last_discovery?.sku_candidates[0];
  const pickup = recommended?.fulfillment_options.find((option) => option.method === "pickup_today");
  const context = recommended ? `For the ${recommended.title} ($${recommended.price.toFixed(2)}), ` : "Your shipping options are ";
  const options = bullets.length > 0
    ? `${context}standard delivery takes 3–7 business days and is free on orders over $75. Expedited delivery takes 2 business days; the policy doesn't list its price. Ship-to-store is free and takes 3–5 business days.`
    : "I couldn't retrieve the current shipping policy, so I can't confirm delivery times or costs right now.";
  const pickupOption = pickup?.atp && pickup.atp > 0
    ? ` You can also pick it up today at ${pickup.location_name ?? session.last_discovery?.pickup_location_id}.`
    : "";
  const msg = `${options}${pickupOption} Which option works best for you?`;
  return wrap(session, "shopper_discovery", msg, { intent: "policy_question", policy, discovery: session.last_discovery ?? undefined }, records, { citations });
}

async function stockAlternatesFlow(
  session: SessionState,
  text: string,
  sku: string,
  execute: ToolExecutor,
  turnId: string,
  records: ToolCallRecord[],
): Promise<TurnResponse> {
  const ctx = { actor: session.role };
  const storeId = session.store_id ?? "STORE-001";
  const av = (await runTool(
    execute,
    "get_availability",
    { sku_id: sku, location_ids: [storeId] },
    ctx,
    turnId,
    "inventory",
    records,
  )) as Availability;
  const atp = av.locations.find((l) => l.location_id === storeId)?.atp ?? 0;

  let msg = `${sku} has ATP ${atp} at ${storeId}.`;
  const structured: AssistantTurnPayload = { workflow_id: "associate_stock_and_alternates", intent: "stock_check" };

  if (atp <= 0 || /similar|out/i.test(text)) {
    const recs = (await runTool(
      execute,
      "recommend_similar",
      { sku_id: sku, location_id: storeId, limit: 4 },
      ctx,
      turnId,
      "inventory",
      records,
    )) as RecsResponse;
    structured.intent = "alternates";
    structured.stock = {
      sku_id: sku,
      title: null,
      store_id: storeId,
      in_stock_at_store: false,
      atp_by_location: av.locations.map((l) => ({
        location_id: l.location_id,
        location_name: l.location_name,
        atp: l.atp,
        on_hand: l.on_hand,
      })),
      alternates: recs.items,
    };
    const alt = recs.items[0];
    msg = `${sku} is out at this store. Try ${alt?.sku_id ?? "a similar SKU"}${alt ? ` (${alt.title}) in stock` : ""}.`;
  } else {
    structured.stock = {
      sku_id: sku,
      title: null,
      store_id: storeId,
      in_stock_at_store: true,
      atp_by_location: av.locations.map((l) => ({
        location_id: l.location_id,
        location_name: l.location_name,
        atp: l.atp,
        on_hand: l.on_hand,
      })),
      alternates: [],
    };
    msg = `${sku} is available at ${storeId} with ATP ${atp}.`;
  }
  return wrap(session, "associate_stock_and_alternates", msg, structured, records);
}

function hitlReturnPending(
  session: SessionState,
  orderId: string,
  citations: string[],
  records: ToolCallRecord[] = [],
): TurnResponse {
  const hitl = {
    action_id: crypto.randomUUID(),
    tool: "create_return_request" as const,
    harm_tier: "critical",
    args: { order_id: orderId, lines: [{ sku_id: "SKU-BOOT-001", qty: 1 }], reason: "fit" },
    summary: `Return request for ${orderId}`,
    requested_by_role: session.role as Role,
    customer_confirmed: true,
    status: "pending" as const,
    created_at: new Date().toISOString(),
    policy_citations: citations,
  };
  return wrap(
    session,
    "return_request_with_hitl",
    "I reviewed your order and return policy. Please confirm with a supervisor — approve in the associate console before we submit the return request.",
    { intent: "return_request", hitl },
    records,
    { hitl_pending: true, citations },
  );
}

function hitlHoldPending(session: SessionState, sku: string, records: ToolCallRecord[]): TurnResponse {
  const hitl = {
    action_id: crypto.randomUUID(),
    tool: "create_hold" as const,
    harm_tier: "orange",
    args: { sku_id: sku, location_id: session.store_id ?? "STORE-001", qty: 1 },
    summary: `Soft hold on ${sku}`,
    requested_by_role: session.role as Role,
    customer_confirmed: false,
    status: "pending" as const,
    created_at: new Date().toISOString(),
    policy_citations: [],
  };
  return wrap(
    session,
    "associate_stock_and_alternates",
    "I can place a hold after manager approval — please review and approve the hold request.",
    { intent: "place_hold", hitl },
    records,
    { hitl_pending: true },
  );
}

function capabilitiesReply(session: SessionState): TurnResponse {
  const names = TOOL_CATALOG.map((t) => t.name).join(" ");
  return wrap(
    session,
    session.workflow_id,
    names,
    {
      intent: "capabilities",
      capabilities: TOOL_CATALOG.map((t) => ({ name: t.name, harm_tier: t.harm_tier, description: t.description })),
    },
    [],
  );
}

/** Deterministic tool routing for local demo (AGENT_LLM_MODE=rules). */
export async function runRulesTurn(session: SessionState, text: string, execute: ToolExecutor): Promise<TurnResponse> {
  const turnId = crypto.randomUUID();
  const records: ToolCallRecord[] = [];
  const lower = text.toLowerCase();

  if (lower === "[hitl-resumed]") {
    return wrap(session, session.workflow_id, "HITL decision recorded.", { intent: "order_status" }, records);
  }

  if (/capabilities|what tools|list_mcp_tools/i.test(text)) return capabilitiesReply(session);

  const orderId = extractOrderId(text);
  const sku = extractSku(text);

  const topic_shift =
    Boolean(orderId) &&
    session.topic === "product_discovery" &&
    /forget|actually|where is order|order ord/i.test(text);

  if (/hold on|put a hold/i.test(lower) && sku) {
    const ctx = { actor: session.role };
    await runTool(execute, "get_availability", { sku_id: sku, location_ids: [session.store_id ?? "STORE-001"] }, ctx, turnId, "inventory", records);
    return hitlHoldPending(session, sku, records);
  }

  if (/yes please submit|submit the return request/i.test(lower)) {
    const oid = session.facts.active_order_id ?? orderId ?? "ORD-1002";
    const ctx = { actor: session.role };
    await runTool(execute, "get_order", { order_id: oid }, ctx, turnId, "orders", records);
    const rag = (await runTool(
      execute,
      "retrieve_policies",
      { query: "return policy window boots fit", top_k: 4 },
      ctx,
      turnId,
      "rag_refine",
      records,
    )) as RetrieveResponse;
    const citations = rag.chunks.map((c) => c.citation_id);
    return hitlReturnPending(session, oid, citations, records);
  }

  if (/start a return|return for order/i.test(lower)) {
    const oid = orderId ?? "ORD-1002";
    session.facts.active_order_id = oid;
    const res = await policyFlow(session, text, oid, execute, turnId, records);
    res.structured.intent = "return_request";
    res.hitl_pending = true;
    res.message =
      res.message + " I can submit after you confirm — a supervisor must approve the return request.";
    return res;
  }

  if (/first option|tell me more about the first/i.test(lower)) {
    const ctx = { actor: session.role };
    const focus = session.last_discovery?.sku_candidates[0];
    if (focus) {
      await runTool(
        execute,
        "search_products",
        { query: focus.title, limit: 5 },
        ctx,
        turnId,
        "shopping",
        records,
      );
      await runTool(
        execute,
        "get_availability",
        { sku_id: focus.sku_id, location_ids: [session.store_id ?? "STORE-001"] },
        ctx,
        turnId,
        "shopping",
        records,
      );
    }
    return productDetailFlow(session, execute, turnId, records);
  }

  if (
    session.last_discovery &&
    !/\b(ship(?:ping)?|delivery|deliver|expedited|standard shipping)\b/i.test(lower) &&
    /\b(material|fabric|size|sizes|color|colors|fit|details|made of|what is it|what's it|how does it)\b/i.test(lower)
  ) {
    return productDetailFlow(session, execute, turnId, records);
  }

  if (session.last_discovery && /\b(options|all details|describe all|each one|compare them|compare all)\b/i.test(lower) && !/\b(ship(?:ping)?|delivery)\b/i.test(lower)) {
    return productOptionsDetailFlow(session, execute, turnId, records);
  }

  if (/\b(ship(?:ping)?|delivery|deliver|expedited|standard shipping)\b/i.test(lower)) {
    return shippingOptionsFlow(session, text, execute, turnId, records);
  }

  if (orderId && (/curbside|bopis policy|eligible|return|time window|can i return/i.test(lower) || topic_shift)) {
    if (/return|time window|can i return|policy/i.test(lower) && !topic_shift) {
      return policyFlow(session, text, orderId, execute, turnId, records);
    }
    if (/ready for pickup|collect order|guest here/i.test(lower)) {
      return orderFlow(session, orderId, execute, turnId, records, false);
    }
    if (topic_shift || /where is|look up|status/i.test(lower)) {
      return orderFlow(session, orderId, execute, turnId, records, topic_shift);
    }
    return policyFlow(session, text, orderId, execute, turnId, records);
  }

  if (orderId) {
    return orderFlow(session, orderId, execute, turnId, records, topic_shift);
  }

  if (sku && (/similar|out|stock|availability|customer wants/i.test(lower) || session.role === "associate")) {
    return stockAlternatesFlow(session, text, sku, execute, turnId, records);
  }

  if (/waterproof|jacket|coat|pickup|running shoe|sneaker|boot|sweater|cashmere|rollneck|cardigan|blazer|shirt|chino|trouser|pants|dress|skirt|clothing|apparel|on sale|show me/i.test(lower)) {
    return discoveryFlow(session, text, execute, turnId, records);
  }

  return wrap(session, session.workflow_id, "How can I help with products, orders, or store stock?", { intent: "smalltalk" }, records);
}
