import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createService, HttpError, loadSeedJson, notFound } from "@commerce/service-kit";
import { CreateHoldRequestSchema, type Hold, type Location, type LocationAtp } from "@commerce/schemas";

interface InventoryRow {
  sku_id: string;
  location_id: string;
  on_hand: number;
  reserved: number;
}

const HOLD_TTL_MIN = { soft: 120, firm: 24 * 60 } as const;

function distanceKm(a: Location, b: Location): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
}

export function buildApp(opts: { now?: () => Date } = {}) {
  const now = opts.now ?? (() => new Date());
  const locations = loadSeedJson<Location[]>("locations.json");
  const inventory = loadSeedJson<InventoryRow[]>("inventory.json");
  const locById = new Map(locations.map((l) => [l.location_id, l]));
  const rows = new Map(inventory.map((r) => [`${r.sku_id}|${r.location_id}`, r]));
  const skus = new Set(inventory.map((r) => r.sku_id));
  const holds = new Map<string, Hold>();

  const heldQty = (sku: string, loc: string) => {
    const t = now().toISOString();
    let qty = 0;
    for (const h of holds.values()) {
      if (h.status === "active" && h.expires_at <= t) h.status = "expired";
      if (h.status === "active" && h.sku_id === sku && h.location_id === loc) qty += h.qty;
    }
    return qty;
  };

  const atpFor = (sku: string, loc: Location): LocationAtp => {
    const row = rows.get(`${sku}|${loc.location_id}`) ?? { on_hand: 0, reserved: 0 };
    const reserved = row.reserved + heldQty(sku, loc.location_id);
    return {
      location_id: loc.location_id,
      location_name: loc.name,
      location_type: loc.type,
      on_hand: row.on_hand,
      reserved,
      atp: Math.max(0, row.on_hand - reserved),
    };
  };

  const requireSku = (sku: string) => {
    if (!skus.has(sku)) throw notFound(`sku ${sku}`);
  };

  const app = createService({ name: "mock-ims", health: () => ({ rows: inventory.length, holds: holds.size }) });

  app.get("/v1/locations", async () => ({ items: locations }));
  app.get("/v1/locations/:location_id", async (req) => {
    const { location_id } = req.params as { location_id: string };
    const loc = locById.get(location_id);
    if (!loc) throw notFound(`location ${location_id}`);
    return loc;
  });

  app.get("/v1/availability/:sku_id", async (req) => {
    const { sku_id } = req.params as { sku_id: string };
    const { location_ids } = z.object({ location_ids: z.string().optional() }).parse(req.query);
    requireSku(sku_id);
    const wanted = location_ids ? location_ids.split(",").filter(Boolean) : locations.map((l) => l.location_id);
    for (const id of wanted) if (!locById.has(id)) throw notFound(`location ${id}`);
    return { sku_id, as_of: now().toISOString(), locations: wanted.map((id) => atpFor(sku_id, locById.get(id)!)) };
  });

  app.post("/v1/availability/batch", async (req) => {
    const body = z
      .object({ sku_ids: z.array(z.string()).max(200), location_ids: z.array(z.string()).optional() })
      .parse(req.body);
    const locs = body.location_ids ? body.location_ids.map((id) => locById.get(id)).filter((l): l is Location => !!l) : locations;
    return {
      as_of: now().toISOString(),
      items: body.sku_ids.filter((s) => skus.has(s)).map((sku_id) => ({ sku_id, locations: locs.map((l) => atpFor(sku_id, l)) })),
    };
  });

  app.get("/v1/availability/:sku_id/nearby", async (req) => {
    const { sku_id } = req.params as { sku_id: string };
    const q = z.object({ location_id: z.string(), limit: z.coerce.number().int().positive().default(5) }).parse(req.query);
    requireSku(sku_id);
    const origin = locById.get(q.location_id);
    if (!origin) throw notFound(`location ${q.location_id}`);
    const items = locations
      .filter((l) => l.location_id !== origin.location_id)
      .map((l) => ({ ...atpFor(sku_id, l), distance_km: distanceKm(origin, l) }))
      .sort((a, b) => a.distance_km - b.distance_km)
      .slice(0, q.limit);
    return { sku_id, as_of: now().toISOString(), origin_location_id: origin.location_id, locations: items };
  });

  app.post("/v1/holds", async (req, reply) => {
    const body = CreateHoldRequestSchema.parse(req.body);
    requireSku(body.sku_id);
    const loc = locById.get(body.location_id);
    if (!loc) throw notFound(`location ${body.location_id}`);
    const atp = atpFor(body.sku_id, loc).atp;
    if (atp < body.qty) throw new HttpError(409, "insufficient_atp", `ATP ${atp} < requested ${body.qty}`);
    const created = now();
    const hold: Hold = {
      hold_id: `HOLD-${randomUUID().slice(0, 8).toUpperCase()}`,
      sku_id: body.sku_id,
      location_id: body.location_id,
      qty: body.qty,
      hold_type: body.hold_type,
      customer_id: body.customer_id ?? null,
      status: "active",
      created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + HOLD_TTL_MIN[body.hold_type] * 60_000).toISOString(),
    };
    holds.set(hold.hold_id, hold);
    return reply.status(201).send(hold);
  });

  app.get("/v1/holds/:hold_id", async (req) => {
    const { hold_id } = req.params as { hold_id: string };
    heldQty("", "");
    const h = holds.get(hold_id);
    if (!h) throw notFound(`hold ${hold_id}`);
    return h;
  });

  app.delete("/v1/holds/:hold_id", async (req) => {
    const { hold_id } = req.params as { hold_id: string };
    const h = holds.get(hold_id);
    if (!h) throw notFound(`hold ${hold_id}`);
    h.status = "released";
    return h;
  });

  return app;
}
