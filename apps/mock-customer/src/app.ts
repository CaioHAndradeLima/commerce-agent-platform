import { z } from "zod";
import { createService, loadSeedJson, notFound } from "@commerce/service-kit";
import type { Customer } from "@commerce/schemas";

export function buildApp(opts: { now?: () => Date } = {}) {
  const now = opts.now ?? (() => new Date());
  const customers = new Map(loadSeedJson<Customer[]>("customers.json").map((c) => [c.customer_id, structuredClone(c)]));
  const app = createService({ name: "mock-customer", health: () => ({ customers: customers.size }) });

  const get = (id: string) => {
    const c = customers.get(id);
    if (!c) throw notFound(`customer ${id}`);
    return c;
  };

  app.get("/v1/customers", async () => ({
    items: [...customers.values()].map((c) => ({ customer_id: c.customer_id, name: c.name, loyalty_tier: c.loyalty.tier })),
  }));
  app.get("/v1/customers/:customer_id", async (req) => get((req.params as { customer_id: string }).customer_id));
  app.get("/v1/customers/:customer_id/consent", async (req) => {
    const c = get((req.params as { customer_id: string }).customer_id);
    return { customer_id: c.customer_id, ...c.consent };
  });
  app.put("/v1/customers/:customer_id/consent", async (req) => {
    const c = get((req.params as { customer_id: string }).customer_id);
    const patch = z.object({ personalization: z.boolean().optional(), marketing_email: z.boolean().optional() }).parse(req.body);
    c.consent = { ...c.consent, ...patch, updated_at: now().toISOString() };
    return { customer_id: c.customer_id, ...c.consent };
  });

  return app;
}
