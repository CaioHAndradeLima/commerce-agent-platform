import crypto from "node:crypto";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { z } from "zod";
import {
  agentVersionFor,
  loadAgent,
  loadPrompt,
  renderPrompt,
  type AgentRegistry,
  type ResolvedAgent,
} from "@commerce/agent-config";
import type { CommerceClients, ToolExecutor } from "@commerce/http-clients";
import type {
  AssistantTurnPayload,
  DiscoveryResult,
  Intent,
  PersonalizationContext,
  SkuCandidate,
  TurnResponse,
  WorkflowId,
} from "@commerce/schemas";
import type { SessionState } from "../session-store.js";
import { runTool } from "../tool-runner.js";
import { textOf, type LlmGateway, type LlmUsage, newUsage } from "./llm.js";
import { AGENT_NAMES, bagOf, bagSummary, storeIdFor, toolsFor, type AgentName, type TurnContext } from "./tools.js";

// ---------------------------------------------------------------------------
// Supervisor plan (structured output)
// ---------------------------------------------------------------------------

const PlanSchema = z.object({
  next: z.enum(["shopping", "orders", "inventory", "respond"]),
  intent: z.enum([
    "product_search",
    "product_detail",
    "bag_update",
    "checkout",
    "order_status",
    "return_policy",
    "return_request",
    "stock_check",
    "place_hold",
    "policy_question",
    "smalltalk",
  ]),
  reply: z.string().describe("Only when next=respond: the short reply to the user. Otherwise empty."),
  rationale: z.string().describe("One short sentence"),
});
type Plan = z.infer<typeof PlanSchema>;

/** Deterministic router used when the supervisor LLM is unavailable (fallback, never crashes a turn). */
export function heuristicPlan(text: string, session: SessionState): Plan {
  const t = text.toLowerCase();
  const base = { reply: "", rationale: "heuristic fallback" };
  if (/\bord-\d+|\border\b|tracking|where is my|refund|\breturn/.test(t)) return { ...base, next: "orders", intent: /return|refund/.test(t) ? "return_policy" : "order_status" };
  if (session.role === "associate" && /stock|atp|hold|nearby|in store/.test(t)) return { ...base, next: "inventory", intent: "stock_check" };
  if (/^(hi|hello|hey|thanks|thank you|ok|bye)\b[\s!.]*$/.test(t)) return { ...base, next: "respond", intent: "smalltalk", reply: "Hi! What are you shopping for today?" };
  if (/checkout|check out|pay\b|buy (it|this|them)/.test(t)) return { ...base, next: "shopping", intent: "checkout" };
  if (/\bbag\b|\bcart\b|add (it|this|that|the)/.test(t)) return { ...base, next: "shopping", intent: "bag_update" };
  return { ...base, next: "shopping", intent: "product_search" };
}

/**
 * Routing that needs no model: explicit order ids, pure greetings, and short follow-ups that clearly continue
 * the current shopping thread. Saves one LLM call on most turns.
 */
export function obviousPlan(text: string, session: SessionState): Plan | null {
  const t = text.toLowerCase().trim();
  const base = { reply: "", rationale: "rule" };
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|bye)\b[\s!.]*$/.test(t)) return { ...base, next: "respond", intent: "smalltalk", reply: "Hi! What are you shopping for today?" };
  if (/\bord-\d+\b/.test(t)) return { ...base, next: "orders", intent: /return|refund/.test(t) ? "return_policy" : "order_status" };
  const shoppingThread = session.topic === "product_discovery" || session.bag.length > 0;
  if (shoppingThread && t.split(/\s+/).length <= 8 && !/order|return|refund|track|deliver(ed|y)?\b.*my/.test(t)) {
    if (/checkout|check out|\bpay\b|buy (it|this|them)/.test(t)) return { ...base, next: "shopping", intent: "checkout" };
    if (/\b(add|bag|cart|remove)\b/.test(t)) return { ...base, next: "shopping", intent: "bag_update" };
    if (/\b(size|sizes|material|fabric|color|colour|fit|price|stock|pickup|it|this|that|one)\b/.test(t)) return { ...base, next: "shopping", intent: "product_detail" };
  }
  return null;
}

/** Cheap model by default; stronger model only for high-stakes intents or when the cheap one is struggling. */
function pickModel(def: ResolvedAgent, state: S): { model_ref: string; why: string } {
  const e = def.escalation;
  if (!e) return { model_ref: def.model_ref, why: "" };
  if (state.plan && e.intents.includes(state.plan.intent)) return { model_ref: e.model_ref, why: state.plan.intent };
  if (state.iterations >= e.after_steps) return { model_ref: e.model_ref, why: `step>${e.after_steps}` };
  const errors = state.messages.filter((m) => m._getType() === "tool" && String(m.content).startsWith("ERROR")).length;
  if (errors >= e.after_tool_errors) return { model_ref: e.model_ref, why: `${errors} tool errors` };
  return { model_ref: def.model_ref, why: "" };
}

// ---------------------------------------------------------------------------
// Graph state
// ---------------------------------------------------------------------------

const State = Annotation.Root({
  text: Annotation<string>(),
  plan: Annotation<Plan | null>({ reducer: (_, b) => b, default: () => null }),
  agent: Annotation<AgentName | null>({ reducer: (_, b) => b, default: () => null }),
  /** Messages of the active worker's ReAct loop (reset on handoff). */
  messages: Annotation<BaseMessage[]>({ reducer: (a, b) => (b === null ? [] : a.concat(b)), default: () => [] }),
  iterations: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  handoffs: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  route: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  reply: Annotation<string>({ reducer: (_, b) => b, default: () => "" }),
});
type S = typeof State.State;

export interface AgentDeps {
  registry: AgentRegistry;
  llm: LlmGateway;
  execute: ToolExecutor;
  clients: CommerceClients;
}

const HISTORY_TURNS = 6; // §10.6: last-K messages + structured facts, not the whole transcript

function history(session: SessionState, maxChars = 600): string {
  const msgs = session.messages.slice(-HISTORY_TURNS);
  if (!msgs.length) return "(new conversation)";
  return msgs.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, maxChars)}`).join("\n");
}

// Catalog digest cache: a compact map of what we sell (category/subcategory → count, price range) instead of
// every product line — ~150 tokens vs ~2.5k, re-sent on every ReAct step. Details come from browse_catalog/search.
let digestCache: { at: number; text: string; skus: Set<string> } | null = null;
async function catalogDigest(clients: CommerceClients): Promise<{ text: string; skus: Set<string> }> {
  if (digestCache && Date.now() - digestCache.at < 5 * 60_000) return digestCache;
  const { items } = await clients.catalog.listProducts({ limit: 200 });
  const groups = new Map<string, { n: number; min: number; max: number; women: number; men: number }>();
  for (const p of items) {
    const k = `${p.category}/${p.subcategory}`;
    const g = groups.get(k) ?? { n: 0, min: Infinity, max: 0, women: 0, men: 0 };
    g.n++;
    g.min = Math.min(g.min, p.price);
    g.max = Math.max(g.max, p.price);
    if (p.tags.includes("women")) g.women++;
    if (p.tags.includes("men")) g.men++;
    groups.set(k, g);
  }
  const text = [...groups.entries()]
    .map(([k, g]) => `${k}: ${g.n} items $${Math.round(g.min)}–${Math.round(g.max)}${g.women ? `, women ${g.women}` : ""}${g.men ? `, men ${g.men}` : ""}`)
    .join("\n");
  digestCache = { at: Date.now(), text, skus: new Set(items.map((p) => p.sku_id)) };
  return digestCache;
}

export async function runAgentGraph(
  session: SessionState,
  text: string,
  deps: AgentDeps,
  signal?: AbortSignal,
): Promise<{ response: TurnResponse; usage: LlmUsage }> {
  const usage = newUsage();
  const ctx: TurnContext = {
    session,
    execute: deps.execute,
    clients: deps.clients,
    llm: deps.llm,
    usage,
    records: [],
    turnId: crypto.randomUUID(),
    signal,
    seenSkus: new Set(session.bag.map((l) => l.sku_id).concat(session.last_discovery?.sku_candidates.map((c) => c.sku_id) ?? [])),
    searchHits: new Map(),
    products: new Map(),
    availability: new Map(),
    orders: new Map(),
    recs: [],
    policies: [],
    hitl: null,
    handoff: null,
    bagChanged: false,
    checkedOut: false,
  };
  const agents = new Map<AgentName, ResolvedAgent>();
  const agentDef = (name: AgentName) => {
    let d = agents.get(name);
    if (!d) {
      d = loadAgent(name, agentVersionFor(deps.registry, name, session.workflow_id));
      agents.set(name, d);
    }
    return d;
  };
  let digest = "";
  let catalogSkus = new Set<string>();

  // --- nodes ---------------------------------------------------------------

  /** READ (§10.4): consent-aware personalization (L2) + catalog digest. */
  const loadContext = async (): Promise<Partial<S>> => {
    if (session.customer_id) {
      try {
        ctx.personalization = (await runTool(
          deps.execute,
          "get_personalization_context",
          { customer_id: session.customer_id, store_id: session.store_id ?? undefined },
          { actor: session.role },
          ctx.turnId,
          "load_context",
          ctx.records,
        )) as PersonalizationContext;
      } catch {
        ctx.personalization = undefined; // personalization is optional; continue un-personalized
      }
    }
    try {
      const d = await catalogDigest(deps.clients);
      digest = d.text;
      catalogSkus = d.skus;
    } catch {
      digest = "(catalog digest unavailable — use search_products / browse_catalog)";
    }
    return { route: ["load_context"] };
  };

  /** PLAN: supervisor LLM → structured Plan; heuristic fallback. Obvious cases skip the LLM entirely. */
  const supervisor = async (state: S): Promise<Partial<S>> => {
    const obvious = obviousPlan(state.text, session);
    if (obvious) {
      return { plan: obvious, agent: obvious.next === "respond" ? null : obvious.next, route: [`supervisor(rule)→${obvious.next}`], reply: obvious.reply };
    }
    const def = loadAgent("supervisor", agentVersionFor(deps.registry, "supervisor"));
    const prompt = renderPrompt(loadPrompt(def.prompt_ref), {
      role: session.role,
      store_id: session.store_id,
      customer_id: session.customer_id,
      topic: session.topic,
      session_facts: { active_sku: session.facts.active_sku, active_order_id: session.facts.active_order_id },
      bag: bagSummary(session),
      history: history(session, 300),
    });
    let plan: Plan;
    try {
      plan = await deps.llm.structured(def.model_ref, PlanSchema, "SupervisorPlan", [new SystemMessage(prompt), new HumanMessage(state.text)], usage, signal);
    } catch (err) {
      usage.fallbacks.push(`supervisor: ${err instanceof Error ? err.message.slice(0, 120) : "error"} → heuristic`);
      plan = heuristicPlan(state.text, session);
    }
    if (plan.next === "inventory" && session.role !== "associate" && !/stock|hold/i.test(state.text)) plan.next = "shopping";
    return { plan, agent: plan.next === "respond" ? null : plan.next, route: [`supervisor→${plan.next}`], reply: plan.next === "respond" ? plan.reply : "" };
  };

  /** Worker ReAct step: model decides tool calls or final answer. */
  const worker = async (state: S): Promise<Partial<S>> => {
    const name = state.agent!;
    const def = agentDef(name);
    const tools = toolsFor(def, ctx);
    const p = ctx.personalization;
    const allowed = Boolean(p?.personalization_allowed);
    const system = renderPrompt(loadPrompt(def.prompt_ref), {
      role: session.role,
      customer_id: session.customer_id,
      store_id: storeIdFor(ctx),
      active_order_id: session.facts.active_order_id,
      customer_context: p ? { loyalty_tier: allowed ? p.loyalty_tier : "not shared", personalization_allowed: allowed } : "guest",
      loyalty_tier: allowed ? p?.loyalty_tier : "n/a",
      personalization_allowed: allowed,
      sizes: allowed ? p?.sizes : "unknown",
      preferred_categories: allowed ? p?.preferred_categories : "unknown",
      bag: bagSummary(session),
      catalog_digest: digest,
    });
    const base: BaseMessage[] =
      state.messages.length === 0
        ? [new SystemMessage(`${system}\n\nRecent conversation:\n${history(session)}`), new HumanMessage(state.text)]
        : [];
    const convo = [...state.messages, ...base];
    const cap = def.max_tool_iterations;
    const finalOnly = state.iterations >= cap;
    if (finalOnly) convo.push(new HumanMessage("Tool budget reached. Answer now using only the information gathered."));
    const { model_ref, why } = pickModel(def, state);
    const ai = await deps.llm.chat(model_ref, convo, usage, { tools: finalOnly ? undefined : tools, signal });
    const tag = model_ref === def.model_ref ? "" : `@${model_ref}(${why})`;
    return { messages: [...base, ai], iterations: state.iterations + 1, route: [`${name}#${state.iterations + 1}${tag}`] };
  };

  /** ACT: execute the model's tool calls (errors become tool messages, not exceptions). */
  const toolsNode = async (state: S): Promise<Partial<S>> => {
    const def = agentDef(state.agent!);
    const byName = new Map(toolsFor(def, ctx).map((t) => [t.name, t]));
    const last = state.messages.at(-1) as AIMessage;
    const out: ToolMessage[] = [];
    for (const call of last.tool_calls ?? []) {
      const t = byName.get(call.name);
      let content: string;
      try {
        content = t ? String(await t.invoke(call.args)) : `ERROR: unknown tool ${call.name}`;
      } catch (err) {
        content = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
      }
      out.push(new ToolMessage({ tool_call_id: call.id ?? crypto.randomUUID(), name: call.name, content }));
    }
    return { messages: out, route: (last.tool_calls ?? []).map((c) => `tool:${c.name}`) };
  };

  /** Handoff between workers (supervisor architecture) — capped to avoid ping-pong. */
  const handoffNode = async (state: S): Promise<Partial<S>> => {
    const h = ctx.handoff!;
    ctx.handoff = null;
    return { agent: h.to, messages: null as unknown as BaseMessage[], iterations: 0, handoffs: state.handoffs + 1, route: [`handoff→${h.to}`] };
  };

  /** Final answer + grounding guard (no SKUs that no tool/catalog returned). */
  const finalize = async (state: S): Promise<Partial<S>> => {
    let reply = state.reply;
    if (state.agent) {
      const last = [...state.messages].reverse().find((m) => m instanceof AIMessage || m._getType() === "ai");
      reply = last ? textOf(last).trim() : "";
    }
    const mentioned = [...reply.matchAll(/\bSKU-[A-Z0-9-]+\b/g)].map((m) => m[0]);
    const unknown = mentioned.filter((sku) => !ctx.seenSkus.has(sku) && !catalogSkus.has(sku));
    if (unknown.length) {
      usage.fallbacks.push(`grounding: removed unknown ${unknown.join(",")}`);
      for (const sku of unknown) reply = reply.replaceAll(sku, "item");
    }
    if (!reply) reply = deterministicReply(ctx);
    return { reply, route: ["finalize"] };
  };

  // --- edges ---------------------------------------------------------------

  const afterWorker = (state: S): "tools" | "finalize" => {
    const last = state.messages.at(-1) as AIMessage | undefined;
    return last?.tool_calls?.length ? "tools" : "finalize";
  };
  const afterTools = (state: S): "handoff" | "worker" => (ctx.handoff && state.handoffs < 2 ? "handoff" : "worker");

  const graph = new StateGraph(State)
    .addNode("load_context", loadContext)
    .addNode("supervisor", supervisor)
    .addNode("worker", worker)
    .addNode("tools", toolsNode)
    .addNode("handoff", handoffNode)
    .addNode("finalize", finalize)
    .addEdge(START, "load_context")
    .addEdge("load_context", "supervisor")
    .addConditionalEdges("supervisor", (s: S) => (s.agent ? "worker" : "finalize"), ["worker", "finalize"])
    .addConditionalEdges("worker", afterWorker, ["tools", "finalize"])
    .addConditionalEdges("tools", afterTools, ["handoff", "worker"])
    .addEdge("handoff", "worker")
    .addEdge("finalize", END)
    .compile();

  const final = (await graph.invoke({ text }, { recursionLimit: 40, signal })) as S;
  return { response: buildResponse(session, ctx, final, usage), usage };
}

// ---------------------------------------------------------------------------
// Structured output + memory patch (deterministic, from tool results only)
// ---------------------------------------------------------------------------

function deterministicReply(ctx: TurnContext): string {
  const hits = [...ctx.searchHits.values()].slice(0, 3);
  if (hits.length) return `Here are some options: ${hits.map((h) => `${h.title} (${h.sku_id}) $${h.price.toFixed(2)}`).join("; ")}. Want details on any of them?`;
  return "Sorry, I couldn't put an answer together just now. Could you rephrase what you're looking for?";
}

function workflowFor(agent: AgentName | null, intent: Intent | null, session: SessionState): WorkflowId {
  if (agent === "orders") return intent === "return_request" ? "return_request_with_hitl" : "shopper_order_support";
  if (agent === "inventory") return "associate_stock_and_alternates";
  if (agent === "shopping") return "shopper_discovery";
  return session.workflow_id;
}

function buildResponse(session: SessionState, ctx: TurnContext, final: S, usage: LlmUsage): TurnResponse {
  const plan = final.plan;
  let intent: Intent | null = (plan?.intent as Intent) ?? null;
  if (ctx.checkedOut) intent = "checkout";
  else if (ctx.bagChanged) intent = "bag_update";
  else if (ctx.hitl?.tool === "create_return_request") intent = "return_request";
  else if (ctx.hitl?.tool === "create_hold" && intent !== "checkout") intent = "place_hold";

  // Discovery: ranked by order of appearance in the reply, then search order.
  const store = storeIdFor(ctx);
  const pool = new Map<string, SkuCandidate>();
  const add = (sku: string) => {
    if (pool.has(sku)) return;
    const h = ctx.searchHits.get(sku);
    const p = ctx.products.get(sku);
    if (!h && !p) return;
    const av = ctx.availability.get(sku);
    const prior = session.last_discovery?.sku_candidates.find((c) => c.sku_id === sku);
    if (!av && prior) {
      pool.set(sku, { ...prior, rank: pool.size + 1 }); // keep stock from when it was last checked
      return;
    }
    const loc = av?.locations.find((l) => l.location_id === store);
    const atp = loc?.atp ?? 0;
    pool.set(sku, {
      sku_id: sku,
      title: h?.title ?? p!.title,
      brand: h?.brand ?? p!.brand,
      price: h?.price ?? p!.price,
      compare_at_price: h?.compare_at_price ?? p?.compare_at_price ?? null,
      on_sale: h?.on_sale ?? p?.on_sale ?? false,
      sizes: h?.sizes ?? p?.attributes.sizes ?? [],
      rank: pool.size + 1,
      pickup_available: atp > 0,
      fulfillment_options: [
        { method: atp > 0 ? "pickup_today" : "ship", location_id: loc?.location_id ?? null, location_name: loc?.location_name ?? null, atp },
        { method: "ship", location_id: null, location_name: null, atp: 0 },
      ],
      why: `${h?.boosted ? "Matches your preferences and search." : "Matches your request."}${av ? "" : " Store stock not checked yet."}`,
    });
  };
  for (const m of final.reply.matchAll(/\bSKU-[A-Z0-9-]+\b/g)) add(m[0]);
  for (const sku of ctx.searchHits.keys()) if (pool.size < 8) add(sku);
  const candidates = [...pool.values()];
  let discovery: DiscoveryResult | undefined;
  if (!candidates.length && final.agent === "shopping" && session.last_discovery) {
    // Follow-up answered from earlier results: keep the list, focus the product the reply talks about.
    const prev = session.last_discovery;
    const focus = prev.sku_candidates.find((c) => final.reply.includes(c.sku_id) || final.reply.includes(c.title))?.sku_id ?? prev.focus_sku_id;
    discovery = { ...prev, focus_sku_id: focus ?? null };
  }
  if (candidates.length && final.agent === "shopping") {
    const focus = candidates.length === 1 ? candidates[0]!.sku_id : null;
    const fp = focus ? ctx.products.get(focus) : undefined;
    discovery = {
      query: final.text,
      filters: {},
      personalization_applied: Boolean(ctx.personalization?.personalization_allowed),
      pickup_location_id: store,
      sku_candidates: candidates,
      focus_sku_id: focus,
      focus_detail: fp ? { description: fp.description, attributes: fp.attributes as Record<string, unknown> } : null,
    };
  }

  // PATCH (§10.4): L1 facts from structured tool results only.
  if (candidates[0]) session.facts.active_sku = candidates[0].sku_id;
  const policyCites = [...new Set(ctx.policies.flatMap((p) => p.citations))];
  if (policyCites.length) session.facts.citation_ids = policyCites;
  const orderId = final.reply.match(/\bORD-\d+\b/)?.[0];
  if (orderId && final.agent === "orders") session.facts.active_order_id = orderId;

  let workflow_id = workflowFor(final.agent, intent, session);
  const policy = ctx.policies.at(-1);

  // Orders: the order(s) actually read this turn.
  const order = [...ctx.orders.values()].at(-1);
  if (order && workflow_id === "shopper_order_support" && session.role === "associate" && order.channel === "bopis") workflow_id = "associate_bopis";
  const order_assist = order
    ? {
        order,
        status_summary: `Order ${order.order_id} is ${order.status} (${order.channel} channel).`,
        next_steps: order.status === "shipped" ? ["Track shipment", "Contact support if delayed"] : order.status === "ready_for_pickup" ? ["Verify ID / pickup code", "Hand over items"] : ["View order details"],
      }
    : undefined;

  // Inventory: stock for the focal SKU from IMS this turn (+ in-stock alternates).
  const focalStock = final.agent === "inventory" ? [...ctx.availability.values()][0] : undefined;
  const stock = focalStock
    ? {
        sku_id: focalStock.sku_id,
        title: ctx.products.get(focalStock.sku_id)?.title ?? null,
        store_id: store,
        in_stock_at_store: (focalStock.locations.find((l) => l.location_id === store)?.atp ?? 0) > 0,
        atp_by_location: focalStock.locations.map((l) => ({ location_id: l.location_id, location_name: l.location_name, atp: l.atp, on_hand: l.on_hand })),
        alternates: ctx.recs,
      }
    : undefined;
  const structured: Omit<AssistantTurnPayload, "workflow_id"> = {
    intent,
    discovery,
    order,
    order_assist,
    stock,
    policy,
    personalization: ctx.personalization,
    hitl: ctx.hitl ?? undefined,
    bag: bagOf(session),
    checkout: ctx.checkedOut ? (session.checkout ?? undefined) : undefined,
    trace: { route: final.route, llm_routes: usage.routes, fallbacks: usage.fallbacks },
  };
  const shifted = session.topic !== "unknown" && plan?.next !== "respond" && workflow_id !== session.workflow_id;
  return {
    session_id: session.id,
    turn_id: ctx.turnId,
    audit_id: crypto.randomUUID(),
    workflow_id,
    agent_bundle_version: session.agent_bundle_version,
    message: final.reply,
    structured: { ...structured, workflow_id },
    tool_calls: ctx.records,
    turn_tool_calls: ctx.records,
    citations: policyCites,
    topic_shift_detected: shifted,
    topic_shift: {
      shift_detected: shifted,
      confidence: shifted ? 0.8 : 0.2,
      previous_topic: session.topic,
      new_topic: final.agent === "orders" ? "order_status" : final.agent === "inventory" ? "stock_availability" : "product_discovery",
      action: shifted ? "switch_workflow" : "continue",
      signals: shifted ? ["supervisor_route_change"] : [],
    },
    personalization_applied: Boolean(ctx.personalization?.personalization_allowed),
    hitl_pending: Boolean(ctx.hitl),
    status: usage.fallbacks.length ? "degraded" : "ok",
    usage: {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cost_usd: Math.round(usage.cost_usd * 1e6) / 1e6,
      llm_calls: usage.llm_calls,
      session_cost_usd: session.session_cost_usd + usage.cost_usd,
    },
  };
}

export { AGENT_NAMES };
