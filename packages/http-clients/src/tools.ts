import { TOOL_INPUTS, getToolSpec, type ToolName } from "@commerce/tool-catalog";
import type { CommerceClients } from "./clients.js";

/**
 * Single implementation of every catalog tool over HTTP. agent-api and mcp-server both
 * call this so tool behavior is identical across surfaces (CR-14 parity).
 */
export interface ToolContext {
  /** Actor identity recorded on writes. */
  actor: string;
  /** Approver recorded on HITL-gated writes; executor refuses writes without it. */
  approved_by?: string;
}

export function createToolExecutor(clients: CommerceClients) {
  const impl: { [N in ToolName]: (args: any, ctx: ToolContext) => Promise<unknown> } = {
    search_products: (a) => clients.search.search(a),
    get_product: (a) => clients.catalog.getProduct(a.sku_id),
    get_availability: (a) => clients.ims.availability(a.sku_id, a.location_ids),
    get_nearby_stock: (a) => clients.ims.nearby(a.sku_id, a.location_id, a.limit),
    get_order: (a) => clients.oms.getOrder(a.order_id),
    list_customer_orders: (a) => clients.oms.listOrders({ customer_id: a.customer_id, limit: a.limit }),
    retrieve_policies: (a) =>
      clients.rag.retrieve({ query: a.query, top_k: a.top_k ?? 4, filters: a.doc_type ? { doc_type: a.doc_type } : {} }),
    recommend_similar: (a) => clients.recs.similar(a.sku_id, a.location_id, a.limit),
    recommend_cross_sell: (a) => clients.recs.crossSell(a.sku_id, a.location_id, a.limit),
    get_personalization_context: (a) => clients.personalization.context(a.customer_id, a.store_id),
    create_hold: (a, ctx) =>
      clients.ims.createHold({ ...a, hold_type: a.hold_type ?? "soft", requested_by: ctx.approved_by ?? ctx.actor }),
    create_return_request: (a, ctx) =>
      clients.oms.createReturnRequest({
        order_id: a.order_id,
        lines: a.lines,
        reason: a.reason,
        policy_citations: a.policy_citations ?? [],
        requested_by: ctx.actor,
        approved_by: ctx.approved_by!,
      }),
  };

  return async function execute(name: ToolName, rawArgs: unknown, ctx: ToolContext): Promise<unknown> {
    const spec = getToolSpec(name);
    const args = TOOL_INPUTS[name].parse(rawArgs ?? {});
    if (spec.requires_hitl && !ctx.approved_by) {
      throw new Error(`${name} is harm tier ${spec.harm_tier} and requires an approver`);
    }
    return impl[name](args, ctx);
  };
}
export type ToolExecutor = ReturnType<typeof createToolExecutor>;
