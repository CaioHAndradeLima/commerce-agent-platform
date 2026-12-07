import crypto from "node:crypto";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { TOOL_INPUTS, getToolSpec, isToolName, type ToolName } from "@commerce/tool-catalog";
import type { CommerceClients, ToolExecutor } from "@commerce/http-clients";
import { loadAgent, loadPrompt, renderPrompt, type ResolvedAgent } from "@commerce/agent-config";
import {
  RagGraderSchema,
  type Availability,
  type Bag,
  type HitlAction,
  type Order,
  type RecItem,
  type PersonalizationContext,
  type PolicyAnswer,
  type Product,
  type RetrieveResponse,
  type SearchHit,
  type SearchResponse,
  type ToolCallRecord,
} from "@commerce/schemas";
import type { SessionState } from "../session-store.js";
import { runTool } from "../tool-runner.js";
import type { LlmGateway, LlmUsage } from "./llm.js";

export const AGENT_NAMES = ["shopping", "orders", "inventory"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

/** Per-turn mutable context shared by all tools (collected facts feed grounding + structured output). */
export interface TurnContext {
  session: SessionState;
  execute: ToolExecutor;
  clients: CommerceClients;
  llm: LlmGateway;
  usage: LlmUsage;
  records: ToolCallRecord[];
  turnId: string;
  signal?: AbortSignal;
  personalization?: PersonalizationContext;
  /** Every SKU any tool returned this turn → grounding guard. */
  seenSkus: Set<string>;
  searchHits: Map<string, SearchHit>;
  products: Map<string, Product>;
  availability: Map<string, Availability>;
  orders: Map<string, Order>;
  recs: RecItem[];
  policies: PolicyAnswer[];
  hitl: HitlAction | null;
  handoff: { to: AgentName; reason: string } | null;
  bagChanged: boolean;
  checkedOut: boolean;
}

export function storeIdFor(ctx: TurnContext): string {
  return ctx.session.store_id ?? ctx.personalization?.preferred_store_id ?? "STORE-001";
}

export function bagOf(session: SessionState): Bag {
  const lines = session.bag;
  return {
    lines,
    item_count: lines.reduce((n, l) => n + l.qty, 0),
    subtotal: Math.round(lines.reduce((s, l) => s + l.qty * l.unit_price, 0) * 100) / 100,
  };
}

export function bagSummary(session: SessionState): string {
  const b = bagOf(session);
  if (!b.lines.length) return "empty";
  return `${b.lines.map((l) => `${l.qty}× ${l.title} (${l.sku_id}${l.size ? `, size ${l.size}` : ""}) $${l.unit_price.toFixed(2)}`).join("; ")} — subtotal $${b.subtotal.toFixed(2)}`;
}

/** Compact JSON for the model — tool results can be large; keep the context small (§10.6). */
function compact(value: unknown, max = 6000): string {
  const s = JSON.stringify(value);
  return s.length > max ? `${s.slice(0, max)}…(truncated)` : s;
}

/** Trace record for agent-local tools so audit + judge see what they did (catalog tools are recorded by runTool). */
function recordLocal(ctx: TurnContext, agent: string, name: string, args: unknown, result: unknown, harm = "green", ok = true) {
  const s = typeof result === "string" ? result : JSON.stringify(result);
  ctx.records.push({ name, harm_tier: harm, args, ok, result_summary: s.length > 700 ? `${s.slice(0, 700)}…` : s, latency_ms: 0, turn_id: ctx.turnId, node: agent });
}

function errText(err: unknown): string {
  return `ERROR: ${err instanceof Error ? err.message : String(err)}. Tell the user briefly if it matters, or try another approach.`;
}

/** Catalog tool (shared with MCP) wrapped as a LangChain tool; errors go back to the model instead of crashing the turn. */
function catalogTool(name: ToolName, ctx: TurnContext, agent: string): StructuredToolInterface {
  const spec = getToolSpec(name);
  return tool(
    async (args: Record<string, unknown>) => {
      try {
        // Guardrails the model can't override.
        if (name === "list_customer_orders") {
          if (ctx.session.role !== "associate" && args.customer_id !== ctx.session.customer_id) {
            return "ERROR: you can only list orders for the signed-in customer.";
          }
        }
        if (name === "recommend_similar" && typeof args.sku_id === "string" && !ctx.availability.has(args.sku_id)) {
          const av = await runTool(ctx.execute, "get_availability", { sku_id: args.sku_id }, { actor: ctx.session.role }, ctx.turnId, agent, ctx.records);
          collect("get_availability", av, ctx);
        }
        if (name === "search_products") {
          args.limit ??= 8;
          const p = ctx.personalization;
          if (p?.personalization_allowed && !args.boost) {
            args.boost = { preferred_categories: p.preferred_categories, preferred_activities: p.preferred_activities };
          }
        }
        const result = await runTool(ctx.execute, name, args, { actor: ctx.session.role }, ctx.turnId, agent, ctx.records);
        collect(name, result, ctx);
        return compact(result);
      } catch (err) {
        return errText(err);
      }
    },
    { name, description: spec.description, schema: TOOL_INPUTS[name] as z.ZodObject<z.ZodRawShape> },
  );
}

function collect(name: ToolName, result: unknown, ctx: TurnContext) {
  if (name === "search_products") {
    for (const h of (result as SearchResponse).results) {
      ctx.searchHits.set(h.sku_id, h);
      ctx.seenSkus.add(h.sku_id);
    }
  } else if (name === "get_product") {
    const p = result as Product;
    ctx.products.set(p.sku_id, p);
    ctx.seenSkus.add(p.sku_id);
  } else if (name === "get_availability") {
    const a = result as Availability;
    ctx.availability.set(a.sku_id, a);
    ctx.seenSkus.add(a.sku_id);
  } else if (name === "recommend_similar" || name === "recommend_cross_sell") {
    for (const it of (result as { items: RecItem[] }).items) {
      ctx.seenSkus.add(it.sku_id);
      if (name === "recommend_similar") ctx.recs.push(it);
    }
  } else if (name === "get_order") {
    const o = result as Order;
    ctx.orders.set(o.order_id, o);
    for (const l of o.lines ?? []) ctx.seenSkus.add(l.sku_id);
  }
}

async function getProduct(ctx: TurnContext, sku: string, agent: string): Promise<Product> {
  const cached = ctx.products.get(sku);
  if (cached) return cached;
  const p = (await runTool(ctx.execute, "get_product", { sku_id: sku }, { actor: ctx.session.role }, ctx.turnId, agent, ctx.records)) as Product;
  collect("get_product", p, ctx);
  return p;
}

// ---------------------------------------------------------------------------
// §10.7 RAG loop — retrieve → grade (structured LLM) → refine, max 3 iterations
// ---------------------------------------------------------------------------

export async function policyLoop(ctx: TurnContext, question: string, agent: string): Promise<PolicyAnswer> {
  const graderDef = loadAgent("rag_grader");
  const grader = loadPrompt(graderDef.prompt_ref);
  const chunks = new Map<string, RetrieveResponse["chunks"][number]>();
  let query = question;
  let iterations = 0;
  let grade: z.infer<typeof RagGraderSchema> | null = null;

  while (iterations < 3) {
    iterations++;
    const res = (await runTool(
      ctx.execute,
      "retrieve_policies",
      { query, top_k: 4 },
      { actor: ctx.session.role },
      ctx.turnId,
      `${agent}:rag_refine`,
      ctx.records,
    )) as RetrieveResponse;
    for (const c of res.chunks) chunks.set(c.citation_id, c);
    if (!chunks.size) continue;

    try {
      grade = await ctx.llm.structured(
        graderDef.model_ref,
        RagGraderSchema,
        "RagGrader",
        [
          new SystemMessage(renderPrompt(grader, { question, order_context: ctx.session.facts.active_order_id ?? "none" })),
          new HumanMessage(
            `Chunks:\n${[...chunks.values()].map((c) => `[${c.citation_id}] ${c.text.slice(0, 900)}`).join("\n\n")}`,
          ),
        ],
        ctx.usage,
        ctx.signal,
      );
    } catch {
      grade = null; // grader unavailable → fall back to raw top chunks (still cited)
      break;
    }
    if (grade.sufficient || !grade.refined_query) break;
    query = grade.refined_query;
  }

  const valid = (id: string) => chunks.has(id);
  const bullets =
    grade?.supported_claims.filter((c) => valid(c.citation_id)).map((c) => ({ text: c.claim, citation_id: c.citation_id })) ??
    [...chunks.values()].slice(0, 3).map((c) => ({ text: c.text.slice(0, 400), citation_id: c.citation_id }));
  const answer: PolicyAnswer = {
    question,
    answer_bullets: bullets,
    citations: [...new Set(bullets.map((b) => b.citation_id))],
    iterations,
    sufficient: grade ? grade.sufficient && bullets.length > 0 : bullets.length > 0,
    needs_human_or_generic_safe_reply: bullets.length === 0,
  };
  ctx.policies.push(answer);
  return answer;
}

// ---------------------------------------------------------------------------
// Session tools (agent-api local)
// ---------------------------------------------------------------------------

function sessionTools(ctx: TurnContext, agent: string): Record<string, StructuredToolInterface> {
  const s = ctx.session;
  return {
    browse_catalog: tool(
      async ({ category, audience, text, limit }) => {
        try {
          const { items } = await ctx.clients.catalog.listProducts({ limit: 200, category });
          const needle = text?.toLowerCase();
          const rows = items
            .filter((p) => !audience || p.tags.map((t) => t.toLowerCase()).includes(audience))
            .filter((p) => !needle || `${p.title} ${p.subcategory} ${p.tags.join(" ")} ${p.description}`.toLowerCase().includes(needle))
            .slice(0, limit ?? 30);
          for (const p of rows) {
            ctx.products.set(p.sku_id, p);
            ctx.seenSkus.add(p.sku_id);
          }
          if (!rows.length) {
            recordLocal(ctx, agent, "search_products", { browse: { category, audience, text } }, "0 rows");
            return "No products match those filters. Try a broader browse (drop text or audience).";
          }
          const out = compact(
            rows.map((p) => ({
              sku_id: p.sku_id,
              title: p.title,
              type: `${p.category}/${p.subcategory}`,
              price: p.price,
              on_sale: p.on_sale,
              sizes: p.attributes.sizes,
              color: p.attributes.color,
              material: p.attributes.material,
            })),
          );
          recordLocal(ctx, agent, "search_products", { browse: { category, audience, text } }, out);
          return out;
        } catch (err) {
          return errText(err);
        }
      },
      {
        name: "browse_catalog",
        description:
          "List products we carry, optionally filtered by category (apparel, outerwear, footwear, accessories, gear), audience tag (women, men) and a text contains-match. Use for broad 'what do you have' questions.",
        schema: z.object({
          category: z.enum(["apparel", "outerwear", "footwear", "accessories", "gear"]).optional(),
          audience: z.enum(["women", "men"]).optional(),
          text: z.string().optional().describe("Substring to match in title/subcategory/tags, e.g. 'sweater'"),
          limit: z.number().int().positive().max(50).optional(),
        }),
      },
    ),

    lookup_policy: tool(
      async ({ question }) => {
        try {
          const a = await policyLoop(ctx, question, agent);
          if (!a.answer_bullets.length) return "No policy text found. Say you can't confirm and suggest contacting support.";
          return compact({ sufficient: a.sufficient, facts: a.answer_bullets });
        } catch (err) {
          return errText(err);
        }
      },
      {
        name: "lookup_policy",
        description: "Answer a shipping / returns / pickup / loyalty policy question from official policy docs (RAG with refinement). Returns facts with citation_id.",
        schema: z.object({ question: z.string() }),
      },
    ),

    add_to_bag: tool(
      async ({ sku_id, size, qty }) => {
        try {
          const p = await getProduct(ctx, sku_id, agent);
          const sizes = p.attributes.sizes ?? [];
          let chosen: string | null = null;
          if (sizes.length) {
            if (!size) return `ERROR: size required. Available sizes for ${p.title}: ${sizes.join(", ")}. Ask the customer.`;
            chosen = sizes.find((x) => x.toLowerCase() === size.toLowerCase()) ?? null;
            if (!chosen) return `ERROR: size ${size} not offered. Available: ${sizes.join(", ")}.`;
          }
          const existing = s.bag.find((l) => l.sku_id === p.sku_id && l.size === chosen);
          if (existing) existing.qty += qty ?? 1;
          else s.bag.push({ sku_id: p.sku_id, title: p.title, size: chosen, qty: qty ?? 1, unit_price: p.price });
          s.facts.active_sku = p.sku_id;
          s.checkout = null;
          ctx.bagChanged = true;
          recordLocal(ctx, agent, "add_to_bag", { sku_id, size: chosen, qty: qty ?? 1 }, bagSummary(s));
          return `Added. Bag now: ${bagSummary(s)}`;
        } catch (err) {
          return errText(err);
        }
      },
      {
        name: "add_to_bag",
        description: "Add a product to the customer's shopping bag. Requires a valid size when the product has sizes.",
        schema: z.object({ sku_id: z.string(), size: z.string().optional(), qty: z.number().int().positive().max(10).optional() }),
      },
    ),

    view_bag: tool(async () => bagSummary(s), {
      name: "view_bag",
      description: "Show the current shopping bag.",
      schema: z.object({}),
    }),

    remove_from_bag: tool(
      async ({ sku_id, size }) => {
        const before = s.bag.length;
        s.bag = s.bag.filter((l) => !(l.sku_id === sku_id && (!size || l.size === size)));
        if (s.bag.length === before) return `ERROR: ${sku_id} is not in the bag.`;
        s.checkout = null;
        ctx.bagChanged = true;
        return `Removed. Bag now: ${bagSummary(s)}`;
      },
      {
        name: "remove_from_bag",
        description: "Remove a product (optionally a specific size) from the bag.",
        schema: z.object({ sku_id: z.string(), size: z.string().optional() }),
      },
    ),

    checkout: tool(
      async ({ fulfillment }) => {
        try {
          if (!s.bag.length) return "ERROR: the bag is empty — add an item first.";
          const bag = bagOf(s);
          const store = storeIdFor(ctx);
          const policy = await policyLoop(ctx, fulfillment === "ship" ? "shipping cost free shipping threshold delivery time" : "buy online pick up in store hold time", agent);
          let status: "ready_for_payment" | "awaiting_hold_approval" = "ready_for_payment";
          let stockNote = "";
          if (fulfillment === "pickup") {
            const short: string[] = [];
            for (const l of s.bag) {
              const av = (await runTool(ctx.execute, "get_availability", { sku_id: l.sku_id, location_ids: [store] }, { actor: s.role }, ctx.turnId, agent, ctx.records)) as Availability;
              const atp = av.locations.find((x) => x.location_id === store)?.atp ?? 0;
              if (atp < l.qty) short.push(`${l.title} (ATP ${atp})`);
            }
            if (short.length) return `ERROR: not enough stock for pickup at ${store}: ${short.join(", ")}. Offer shipping instead or a nearby store.`;
            // Reserve via IMS hold — orange tier, needs associate approval (HITL) before execution.
            const first = s.bag[0]!;
            ctx.hitl = newHitl(s, "create_hold", "orange", { sku_id: first.sku_id, location_id: store, qty: first.qty, customer_id: s.customer_id ?? undefined, note: `pickup checkout: ${s.bag.map((l) => `${l.sku_id}×${l.qty}`).join(", ")}` }, `Pickup hold for checkout at ${store}`, true);
            status = "awaiting_hold_approval";
            stockNote = ` Items are in stock at ${store}; a store associate confirms the pickup hold.`;
          }
          s.checkout = {
            checkout_id: `CHK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            fulfillment,
            pickup_location_id: fulfillment === "pickup" ? store : null,
            bag,
            shipping_note: policy.answer_bullets.map((b) => `${b.text} [${b.citation_id}]`).join(" ") || "See shipping policy.",
            policy_citations: policy.citations,
            status,
          };
          ctx.checkedOut = true;
          recordLocal(ctx, agent, "checkout", { fulfillment }, s.checkout, status === "awaiting_hold_approval" ? "orange" : "green");
          return compact({ ...s.checkout, note: `Payment is completed on the secure checkout page (the assistant never takes card details).${stockNote}` });
        } catch (err) {
          return errText(err);
        }
      },
      {
        name: "checkout",
        description: "Start checkout for the bag with ship or pickup. Returns a checkout summary; payment happens on the checkout page.",
        schema: z.object({ fulfillment: z.enum(["ship", "pickup"]) }),
      },
    ),

    request_hold: tool(
      async ({ sku_id, qty, location_id }) => {
        const loc = location_id ?? storeIdFor(ctx);
        ctx.hitl = newHitl(s, "create_hold", "orange", { sku_id, location_id: loc, qty: qty ?? 1, customer_id: s.customer_id ?? undefined }, `Soft hold on ${sku_id} at ${loc}`, false);
        ctx.seenSkus.add(sku_id);
        recordLocal(ctx, agent, "request_hold", { sku_id, qty: qty ?? 1, location_id: loc }, { status: "pending_manager_approval", action_id: ctx.hitl.action_id }, "orange");
        return "Hold proposed — pending manager approval. Tell the user it needs approval; do not say it is placed.";
      },
      {
        name: "request_hold",
        description: "Propose an inventory hold (requires manager approval before it is placed).",
        schema: z.object({ sku_id: z.string(), qty: z.number().int().positive().optional(), location_id: z.string().optional() }),
      },
    ),

    request_return: tool(
      async ({ order_id, lines, reason }) => {
        // A critical-tier proposal must be grounded in policy in the same turn.
        if (!ctx.policies.length) await policyLoop(ctx, `return policy eligibility window ${reason}`, agent);
        const cites = ctx.policies.flatMap((p) => p.citations);
        ctx.hitl = newHitl(s, "create_return_request", "critical", { order_id, lines, reason, policy_citations: cites }, `Return request for ${order_id}`, true, cites);
        s.facts.active_order_id = order_id;
        recordLocal(ctx, agent, "request_return", { order_id, lines, reason }, { status: "pending_supervisor_approval", action_id: ctx.hitl.action_id, policy_citations: cites }, "critical");
        const basis = ctx.policies.flatMap((p) => p.answer_bullets).slice(0, 2).map((b) => `${b.text} [${b.citation_id}]`).join(" ");
        return `Return request PREPARED (not submitted). Pending supervisor review and approval. Tell the user exactly that, and restate the policy basis: ${basis || "see return policy"}`;
      },
      {
        name: "request_return",
        description: "After the customer confirms, propose a return request (requires supervisor approval before submission).",
        schema: z.object({
          order_id: z.string(),
          lines: z.array(z.object({ sku_id: z.string(), qty: z.number().int().positive() })).min(1),
          reason: z.string(),
        }),
      },
    ),

    handoff: tool(
      async ({ to, reason }) => {
        ctx.handoff = { to, reason };
        return `Handing off to ${to}. Stop and do not answer further.`;
      },
      {
        name: "handoff",
        description: "Transfer the conversation to another specialist when the request is outside your scope.",
        schema: z.object({ to: z.enum(AGENT_NAMES), reason: z.string() }),
      },
    ),
  };
}

function newHitl(
  s: SessionState,
  toolName: "create_hold" | "create_return_request",
  harm: string,
  args: Record<string, unknown>,
  summary: string,
  customerConfirmed: boolean,
  citations: string[] = [],
): HitlAction {
  return {
    action_id: crypto.randomUUID(),
    tool: toolName,
    harm_tier: harm,
    args,
    summary,
    requested_by_role: s.role,
    customer_confirmed: customerConfirmed,
    status: "pending",
    created_at: new Date().toISOString(),
    policy_citations: citations,
  };
}

/** Tools for an agent per its YAML definition. HITL catalog tools are never exposed directly. */
export function toolsFor(def: ResolvedAgent, ctx: TurnContext): StructuredToolInterface[] {
  const out: StructuredToolInterface[] = [];
  for (const name of def.tools) {
    if (!isToolName(name)) continue;
    if (getToolSpec(name).requires_hitl) continue; // proposals go through request_* session tools
    out.push(catalogTool(name, ctx, def.agent));
  }
  const local = sessionTools(ctx, def.agent);
  for (const name of def.session_tools) {
    const t = local[name];
    if (t) out.push(t);
  }
  return out;
}
