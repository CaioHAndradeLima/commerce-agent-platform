import { z } from "zod";
import { createService, loadSeedJson, notFound } from "@commerce/service-kit";
import type { Product, ProductRelationships } from "@commerce/schemas";

const ListQuery = z.object({
  category: z.string().optional(),
  subcategory: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().positive().max(500).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

export function buildApp() {
  const products = loadSeedJson<Product[]>("products.json");
  const relationships = loadSeedJson<ProductRelationships[]>("product_relationships.json");
  const bySku = new Map(products.map((p) => [p.sku_id, p]));
  const relBySku = new Map(relationships.map((r) => [r.sku_id, r]));

  const app = createService({ name: "mock-catalog", health: () => ({ products: products.length }) });

  app.get("/v1/products", async (req) => {
    const q = ListQuery.parse(req.query);
    let items = products;
    if (q.category) items = items.filter((p) => p.category === q.category);
    if (q.subcategory) items = items.filter((p) => p.subcategory === q.subcategory);
    if (q.q) {
      const needle = q.q.toLowerCase();
      items = items.filter((p) => `${p.title} ${p.description} ${p.tags.join(" ")}`.toLowerCase().includes(needle));
    }
    return { items: items.slice(q.offset, q.offset + q.limit), total: items.length, limit: q.limit, offset: q.offset };
  });

  app.post("/v1/products/batch", async (req) => {
    const { sku_ids } = z.object({ sku_ids: z.array(z.string()).max(200) }).parse(req.body);
    return { items: sku_ids.map((id) => bySku.get(id)).filter(Boolean) };
  });

  app.get("/v1/products/:sku_id", async (req) => {
    const { sku_id } = req.params as { sku_id: string };
    const p = bySku.get(sku_id);
    if (!p) throw notFound(`product ${sku_id}`);
    return p;
  });

  app.get("/v1/products/:sku_id/relationships", async (req) => {
    const { sku_id } = req.params as { sku_id: string };
    if (!bySku.has(sku_id)) throw notFound(`product ${sku_id}`);
    return relBySku.get(sku_id) ?? { sku_id, similar_to: [], cross_sell: [] };
  });

  return app;
}
