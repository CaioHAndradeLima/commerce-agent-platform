import { z } from "zod";
import { createService } from "@commerce/service-kit";
import { createClients, ToolError, urlsFromEnv, type ServiceUrls } from "@commerce/http-clients";
import type { PersonalizationContext } from "@commerce/schemas";

const EMPTY = {
  preferred_store_id: null,
  loyalty_tier: null,
  preferred_categories: [],
  preferred_activities: [],
  sizes: {},
};

/** Consent-aware context, no LLM (CR-4). Opted-out customers get an empty context. */
export function buildApp(opts: { urls?: ServiceUrls } = {}) {
  const clients = createClients(opts.urls ?? urlsFromEnv());
  const app = createService({ name: "personalization-service" });

  app.get("/v1/personalization/context", async (req): Promise<PersonalizationContext> => {
    const q = z.object({ customer_id: z.string().optional(), store_id: z.string().optional() }).parse(req.query);
    if (!q.customer_id) {
      return { customer_id: null, personalization_allowed: false, reason: "anonymous", ...EMPTY };
    }
    let customer;
    try {
      customer = await clients.customer.getCustomer(q.customer_id);
    } catch (err) {
      if (err instanceof ToolError && err.code === "not_found") {
        return { customer_id: q.customer_id, personalization_allowed: false, reason: "unknown_customer", ...EMPTY };
      }
      throw err;
    }
    if (!customer.consent.personalization) {
      return { customer_id: customer.customer_id, personalization_allowed: false, reason: "consent_opt_out", ...EMPTY };
    }
    return {
      customer_id: customer.customer_id,
      personalization_allowed: true,
      reason: "consent_granted",
      preferred_store_id: customer.preferred_store_id,
      loyalty_tier: customer.loyalty.tier,
      preferred_categories: customer.preferences.categories,
      preferred_activities: customer.preferences.activities,
      sizes: customer.preferences.sizes,
    };
  });

  return app;
}
