import { z } from "zod";
import { createService } from "@commerce/service-kit";
import { createClients, urlsFromEnv, type ServiceUrls } from "@commerce/http-clients";
import type { Product, RecItem, RecsResponse } from "@commerce/schemas";

const Query = z.object({
  sku_id: z.string(),
  location_id: z.string().optional(),
  limit: z.coerce.number().int().positive().max(20).default(4),
});

/** Rule-based recs (README §1: same API reserved for a future ML model). */
export function buildApp(opts: { urls?: ServiceUrls } = {}) {
  const clients = createClients(opts.urls ?? urlsFromEnv());
  const app = createService({ name: "recs-service", health: () => ({ strategy: "rules-v1" }) });

  async function recommend(strategy: RecsResponse["strategy"], q: z.infer<typeof Query>): Promise<RecsResponse> {
    const base = await clients.catalog.getProduct(q.sku_id);
    const rel = await clients.catalog.getRelationships(q.sku_id);
    let candidateIds = strategy === "similar" ? rel.similar_to : rel.cross_sell;
    if (strategy === "similar") {
      // Widen to same subcategory so an in-stock filter still has options.
      const sameSub = await clients.catalog.listProducts({ limit: 200 });
      const extra = sameSub.items
        .filter((p) => p.subcategory === base.subcategory && p.sku_id !== base.sku_id && !candidateIds.includes(p.sku_id))
        .map((p) => p.sku_id);
      candidateIds = [...candidateIds, ...extra];
    }
    const { items: products } = await clients.catalog.getProducts(candidateIds);
    const byId = new Map<string, Product>(products.map((p) => [p.sku_id, p]));
    let atp = new Map<string, number>();
    if (q.location_id) {
      const avail = await clients.ims.availabilityBatch(candidateIds, [q.location_id]);
      atp = new Map(avail.items.map((i) => [i.sku_id, i.locations[0]?.atp ?? 0]));
    }
    const items: RecItem[] = [];
    for (const id of candidateIds) {
      const p = byId.get(id);
      if (!p) continue;
      const stock = q.location_id ? (atp.get(id) ?? 0) : null;
      if (q.location_id && !stock) continue;
      const reason =
        strategy === "similar"
          ? rel.similar_to.includes(id)
            ? `similar ${p.subcategory} (${p.attributes.material}${p.attributes.waterproof === base.attributes.waterproof ? ", same weather rating" : ""})`
            : `same category: ${p.subcategory}`
          : `pairs with ${base.subcategory}`;
      items.push({ sku_id: id, title: p.title, price: p.price, reason, atp_at_location: stock });
      if (items.length >= q.limit) break;
    }
    return { sku_id: q.sku_id, strategy, location_id: q.location_id ?? null, in_stock_only: !!q.location_id, items };
  }

  app.get("/v1/recs/similar", async (req) => recommend("similar", Query.parse(req.query)));
  app.get("/v1/recs/cross-sell", async (req) => recommend("cross_sell", Query.parse(req.query)));
  return app;
}
