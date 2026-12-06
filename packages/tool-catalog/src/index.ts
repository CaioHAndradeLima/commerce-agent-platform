import { z } from "zod";

/**
 * Canonical tool list shared by agent-api (LangGraph nodes) and mcp-server.
 * Harm tiers: green = read-only, orange = reversible write (needs HITL),
 * critical = customer-impacting write (needs HITL + approver).
 */
export const HarmTierSchema = z.enum(["green", "orange", "critical"]);
export type HarmTier = z.infer<typeof HarmTierSchema>;

export const TOOL_INPUTS = {
  search_products: z.object({
    query: z.string().describe("Free-text product query"),
    filters: z
      .object({
        category: z.string().optional(),
        subcategory: z.string().optional(),
        on_sale: z.boolean().optional(),
        waterproof: z.boolean().optional(),
        size: z.string().optional(),
        max_price: z.number().optional(),
      })
      .optional(),
    boost: z
      .object({
        preferred_categories: z.array(z.string()).default([]),
        preferred_activities: z.array(z.string()).default([]),
      })
      .optional(),
    limit: z.number().int().positive().max(50).optional(),
  }),
  get_product: z.object({ sku_id: z.string() }),
  get_availability: z.object({
    sku_id: z.string(),
    location_ids: z.array(z.string()).optional().describe("Omit for all locations"),
  }),
  get_nearby_stock: z.object({ sku_id: z.string(), location_id: z.string(), limit: z.number().int().positive().optional() }),
  get_order: z.object({ order_id: z.string() }),
  list_customer_orders: z.object({ customer_id: z.string(), limit: z.number().int().positive().optional() }),
  retrieve_policies: z.object({
    query: z.string(),
    top_k: z.number().int().positive().max(20).optional(),
    doc_type: z.enum(["policy", "sop"]).optional(),
  }),
  recommend_similar: z.object({
    sku_id: z.string(),
    location_id: z.string().optional().describe("Filter to in-stock at this location"),
    limit: z.number().int().positive().optional(),
  }),
  recommend_cross_sell: z.object({
    sku_id: z.string(),
    location_id: z.string().optional(),
    limit: z.number().int().positive().optional(),
  }),
  get_personalization_context: z.object({ customer_id: z.string().nullable(), store_id: z.string().optional() }),
  create_hold: z.object({
    sku_id: z.string(),
    location_id: z.string(),
    qty: z.number().int().positive(),
    hold_type: z.enum(["soft", "firm"]).optional(),
    customer_id: z.string().optional(),
    note: z.string().optional(),
  }),
  create_return_request: z.object({
    order_id: z.string(),
    lines: z.array(z.object({ sku_id: z.string(), qty: z.number().int().positive() })).min(1),
    reason: z.string(),
    policy_citations: z.array(z.string()).optional(),
  }),
} as const;

export type ToolName = keyof typeof TOOL_INPUTS;
export type ToolInput<N extends ToolName> = z.infer<(typeof TOOL_INPUTS)[N]>;

export interface ToolSpec {
  name: ToolName;
  description: string;
  harm_tier: HarmTier;
  service: string;
  requires_hitl: boolean;
}

export const TOOL_CATALOG: readonly ToolSpec[] = [
  { name: "search_products", description: "Keyword product search over the catalog index (search-service).", harm_tier: "green", service: "search-service", requires_hitl: false },
  { name: "get_product", description: "Fetch a product by SKU from the catalog (PIM).", harm_tier: "green", service: "mock-catalog", requires_hitl: false },
  { name: "get_availability", description: "Available-to-promise (ATP) per location from IMS.", harm_tier: "green", service: "mock-ims", requires_hitl: false },
  { name: "get_nearby_stock", description: "ATP at other stores and DC sorted by distance from a location.", harm_tier: "green", service: "mock-ims", requires_hitl: false },
  { name: "get_order", description: "Order details and status from OMS (web, pos, bopis).", harm_tier: "green", service: "mock-oms", requires_hitl: false },
  { name: "list_customer_orders", description: "Recent orders for a customer from OMS.", harm_tier: "green", service: "mock-oms", requires_hitl: false },
  { name: "retrieve_policies", description: "Policy/SOP RAG retrieval with citation ids (rag-service).", harm_tier: "green", service: "rag-service", requires_hitl: false },
  { name: "recommend_similar", description: "Similar products, optionally in-stock at a location (recs-service).", harm_tier: "green", service: "recs-service", requires_hitl: false },
  { name: "recommend_cross_sell", description: "Complementary products (recs-service).", harm_tier: "green", service: "recs-service", requires_hitl: false },
  { name: "get_personalization_context", description: "Consent-aware personalization context (personalization-service).", harm_tier: "green", service: "personalization-service", requires_hitl: false },
  { name: "create_hold", description: "Reserve units at a location in IMS. Requires human approval.", harm_tier: "orange", service: "mock-ims", requires_hitl: true },
  { name: "create_return_request", description: "Submit a return request to OMS. Requires human approval.", harm_tier: "critical", service: "mock-oms", requires_hitl: true },
];

export const TOOL_NAMES = TOOL_CATALOG.map((t) => t.name);

export function getToolSpec(name: string): ToolSpec {
  const spec = TOOL_CATALOG.find((t) => t.name === name);
  if (!spec) throw new Error(`unknown tool: ${name}`);
  return spec;
}

export function isToolName(name: string): name is ToolName {
  return TOOL_CATALOG.some((t) => t.name === name);
}

/** Tools that MCP may expose without an associate token. */
export const MCP_READ_TOOLS = TOOL_CATALOG.filter((t) => !t.requires_hitl).map((t) => t.name);
export const MCP_WRITE_TOOLS = TOOL_CATALOG.filter((t) => t.requires_hitl).map((t) => t.name);
