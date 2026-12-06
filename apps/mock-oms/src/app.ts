import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createService, HttpError, loadSeedJson, notFound } from "@commerce/service-kit";
import { CreateReturnRequestSchema, type Order, type ReturnRequest } from "@commerce/schemas";

interface SeedOrder {
  order_id: string;
  customer_id: string;
  channel: Order["channel"];
  store_id: string | null;
  status: string;
  payment_status: string;
  placed_days_ago: number;
  shipped_days_ago: number | null;
  delivered_days_ago: number | null;
  fulfillment: Record<string, unknown>;
  lines: Order["lines"];
}

const RETURNABLE_STATUSES = new Set(["delivered", "completed", "picked_up"]);
const DAY = 86_400_000;

/** Seed dates are day offsets so return windows stay valid relative to service start. */
function materialize(o: SeedOrder, now: Date): Order {
  const at = (daysAgo: number | null) => (daysAgo == null ? null : new Date(now.getTime() - daysAgo * DAY).toISOString());
  const fulfillment: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o.fulfillment)) {
    if (k.endsWith("_days_from_now")) fulfillment[k.replace("_days_from_now", "")] = v == null ? null : new Date(now.getTime() + (v as number) * DAY).toISOString();
    else if (k.endsWith("_days_ago")) fulfillment[k.replace("_days_ago", "_at")] = at(v as number | null);
    else fulfillment[k] = v;
  }
  return {
    order_id: o.order_id,
    customer_id: o.customer_id,
    channel: o.channel,
    store_id: o.store_id,
    status: o.status,
    payment_status: o.payment_status,
    placed_at: at(o.placed_days_ago)!,
    shipped_at: at(o.shipped_days_ago),
    delivered_at: at(o.delivered_days_ago),
    fulfillment,
    lines: o.lines,
    total: Math.round(o.lines.reduce((s, l) => s + l.qty * l.unit_price, 0) * 100) / 100,
  };
}

export function buildApp(opts: { now?: () => Date } = {}) {
  const now = opts.now ?? (() => new Date());
  const startedAt = now();
  const orders = new Map(loadSeedJson<SeedOrder[]>("orders.json").map((o) => [o.order_id, materialize(o, startedAt)]));
  const returns = new Map<string, ReturnRequest>();

  const app = createService({ name: "mock-oms", health: () => ({ orders: orders.size, return_requests: returns.size }) });

  app.get("/v1/orders/:order_id", async (req) => {
    const { order_id } = req.params as { order_id: string };
    const o = orders.get(order_id.toUpperCase());
    if (!o) throw notFound(`order ${order_id}`);
    return o;
  });

  app.get("/v1/orders", async (req) => {
    const q = z
      .object({
        customer_id: z.string().optional(),
        channel: z.enum(["web", "pos", "bopis"]).optional(),
        store_id: z.string().optional(),
        limit: z.coerce.number().int().positive().max(100).default(20),
      })
      .parse(req.query);
    const items = [...orders.values()]
      .filter((o) => (!q.customer_id || o.customer_id === q.customer_id) && (!q.channel || o.channel === q.channel) && (!q.store_id || o.store_id === q.store_id))
      .sort((a, b) => b.placed_at.localeCompare(a.placed_at))
      .slice(0, q.limit);
    return { items, total: items.length };
  });

  app.post("/v1/return-requests", async (req, reply) => {
    const body = CreateReturnRequestSchema.parse(req.body);
    const order = orders.get(body.order_id);
    if (!order) throw notFound(`order ${body.order_id}`);
    if (!RETURNABLE_STATUSES.has(order.status)) {
      throw new HttpError(409, "not_returnable", `order status ${order.status} is not returnable`);
    }
    for (const l of body.lines) {
      const ol = order.lines.find((x) => x.sku_id === l.sku_id);
      if (!ol || l.qty > ol.qty) throw new HttpError(422, "invalid_line", `line ${l.sku_id} x${l.qty} not on order`);
    }
    const rr: ReturnRequest = {
      ...body,
      return_id: `RET-${randomUUID().slice(0, 8).toUpperCase()}`,
      customer_id: order.customer_id,
      status: "submitted",
      created_at: now().toISOString(),
    };
    returns.set(rr.return_id, rr);
    return reply.status(201).send(rr);
  });

  app.get("/v1/return-requests", async (req) => {
    const { order_id } = z.object({ order_id: z.string().optional() }).parse(req.query);
    return { items: [...returns.values()].filter((r) => !order_id || r.order_id === order_id) };
  });

  app.get("/v1/return-requests/:return_id", async (req) => {
    const { return_id } = req.params as { return_id: string };
    const r = returns.get(return_id);
    if (!r) throw notFound(`return request ${return_id}`);
    return r;
  });

  return app;
}
