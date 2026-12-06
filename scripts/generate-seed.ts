#!/usr/bin/env tsx
/**
 * Deterministic seed generator for data/seed/*.json.
 * Re-running produces byte-identical output; IDs referenced by
 * packages/test-fixtures/src/seed-ids.ts and tests/eval/scenarios are fixed below.
 */
import fs from "node:fs";
import path from "node:path";

const OUT = path.resolve(process.cwd(), "data/seed");

let rngState = 20251204;
function rand(): number {
  rngState = (rngState * 1103515245 + 12345) % 2147483648;
  return rngState / 2147483648;
}
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(rand() * arr.length)]!;
}
const round2 = (n: number) => Math.round(n * 100) / 100;

interface Product {
  sku_id: string;
  title: string;
  brand: string;
  category: string;
  subcategory: string;
  description: string;
  price: number;
  compare_at_price: number | null;
  on_sale: boolean;
  attributes: {
    waterproof: boolean;
    sizes: string[];
    color: string;
    activity: string[];
    material: string;
  };
  tags: string[];
}

const APPAREL_SIZES = ["XS", "S", "M", "L", "XL"];
const SHOE_SIZES = ["7", "8", "9", "10", "11", "12"];
const ONE_SIZE = ["OS"];
const COLORS = ["black", "navy", "olive", "red", "grey", "blue", "orange", "green"];
const BRANDS = ["Summit Co", "TrailForge", "Northbound", "Peakline", "RiverRun", "Cedar & Stone"];

interface Family {
  prefix: string;
  count: number;
  category: string;
  subcategory: string;
  nouns: string[];
  adjectives: string[];
  priceRange: [number, number];
  sizes: string[];
  material: string;
  activity: string[];
  waterproofRate: number;
  saleRate: number;
}

const FAMILIES: Family[] = [
  { prefix: "JACKET", count: 15, category: "outerwear", subcategory: "jackets", nouns: ["Shell Jacket", "Rain Jacket", "Insulated Jacket", "Softshell Jacket", "Windbreaker"], adjectives: ["Alpine", "Storm", "Ridge", "Trail", "Cascade"], priceRange: [89, 329], sizes: APPAREL_SIZES, material: "nylon", activity: ["hiking", "camping"], waterproofRate: 0.6, saleRate: 0.2 },
  { prefix: "BOOTS", count: 12, category: "footwear", subcategory: "boots", nouns: ["Hiking Boot", "Trail Boot", "Winter Boot", "Approach Boot"], adjectives: ["Granite", "Summit", "Backcountry", "Timberline"], priceRange: [99, 249], sizes: SHOE_SIZES, material: "leather", activity: ["hiking"], waterproofRate: 0.7, saleRate: 0.15 },
  { prefix: "HAT", count: 10, category: "accessories", subcategory: "hats", nouns: ["Beanie", "Sun Hat", "Trucker Cap", "Bucket Hat"], adjectives: ["Wool", "Breezy", "Classic", "Wide-Brim"], priceRange: [19, 49], sizes: ONE_SIZE, material: "wool", activity: ["hiking", "running"], waterproofRate: 0.1, saleRate: 0.2 },
  { prefix: "SHOE", count: 15, category: "footwear", subcategory: "running-shoes", nouns: ["Running Shoe", "Trail Running Shoe", "Road Running Shoe", "Racing Flat"], adjectives: ["Swift", "Tempo", "Pacer", "Velocity", "Stride"], priceRange: [79, 189], sizes: SHOE_SIZES, material: "mesh", activity: ["running"], waterproofRate: 0.2, saleRate: 0.45 },
  { prefix: "PACK", count: 10, category: "gear", subcategory: "backpacks", nouns: ["Daypack", "Backpack", "Hydration Pack"], adjectives: ["Trailhead", "Ascent", "Voyager", "Ridge"], priceRange: [49, 219], sizes: ONE_SIZE, material: "ripstop nylon", activity: ["hiking", "camping"], waterproofRate: 0.3, saleRate: 0.2 },
  { prefix: "BASE", count: 10, category: "apparel", subcategory: "base-layers", nouns: ["Base Layer Top", "Base Layer Bottom", "Merino Tee"], adjectives: ["Thermal", "Merino", "Lightweight", "Midweight"], priceRange: [35, 99], sizes: APPAREL_SIZES, material: "merino wool", activity: ["hiking", "running"], waterproofRate: 0, saleRate: 0.25 },
  { prefix: "PANT", count: 10, category: "apparel", subcategory: "pants", nouns: ["Hiking Pant", "Rain Pant", "Convertible Pant"], adjectives: ["Trail", "Storm", "Canyon", "Stretch"], priceRange: [59, 159], sizes: APPAREL_SIZES, material: "nylon", activity: ["hiking"], waterproofRate: 0.4, saleRate: 0.2 },
  { prefix: "SOCK", count: 8, category: "accessories", subcategory: "socks", nouns: ["Hiking Sock", "Running Sock"], adjectives: ["Cushioned", "Merino", "Ultralight"], priceRange: [14, 28], sizes: ["S", "M", "L"], material: "merino wool", activity: ["hiking", "running"], waterproofRate: 0, saleRate: 0.2 },
  { prefix: "TENT", count: 5, category: "gear", subcategory: "tents", nouns: ["2-Person Tent", "4-Person Tent", "Backpacking Tent"], adjectives: ["Basecamp", "Starlight", "Featherweight"], priceRange: [149, 499], sizes: ONE_SIZE, material: "polyester", activity: ["camping"], waterproofRate: 1, saleRate: 0.2 },
  { prefix: "ACC", count: 5, category: "accessories", subcategory: "gloves", nouns: ["Glove", "Mitten"], adjectives: ["Waterproof", "Touchscreen", "Insulated"], priceRange: [24, 69], sizes: ["S", "M", "L"], material: "fleece", activity: ["hiking"], waterproofRate: 0.5, saleRate: 0.2 },
];

/** Hand-authored anchors used by eval scenarios — numbering slots reserved below. */
const ANCHORS: Record<string, Partial<Product> & { slot: number }> = {
  "SKU-JACKET-001": {
    slot: 1,
    title: "Cascade Waterproof Hiking Shell Jacket",
    brand: "Summit Co",
    description: "Fully seam-taped 2.5-layer waterproof breathable shell for hiking in wet weather. Packable hood, pit zips.",
    price: 189,
    compare_at_price: null,
    on_sale: false,
    attributes: { waterproof: true, sizes: APPAREL_SIZES, color: "navy", activity: ["hiking", "camping"], material: "nylon" },
    tags: ["waterproof", "hiking", "rain", "shell", "jacket"],
  },
  "SKU-BOOTS-010": {
    slot: 10,
    title: "Granite Waterproof Leather Hiking Boot",
    brand: "TrailForge",
    description: "Mid-height leather hiking boot with waterproof membrane and lugged outsole.",
    price: 179,
    compare_at_price: null,
    on_sale: false,
    attributes: { waterproof: true, sizes: SHOE_SIZES, color: "brown", activity: ["hiking"], material: "leather" },
    tags: ["boots", "hiking", "waterproof", "leather"],
  },
};

const SPECIAL_HAT: Product = {
  sku_id: "SKU-HAT-999",
  title: "Limited Edition Alpine Wool Beanie",
  brand: "Northbound",
  category: "accessories",
  subcategory: "hats",
  description: "Limited run merino wool beanie with embroidered alpine patch.",
  price: 39,
  compare_at_price: null,
  on_sale: false,
  attributes: { waterproof: false, sizes: ONE_SIZE, color: "red", activity: ["hiking"], material: "wool" },
  tags: ["hat", "beanie", "wool", "limited"],
};

const JCREW_DEMO_PRODUCTS: Product[] = [
  {
    sku_id: "SKU-HLANE-001", title: "Cashmere classic-fit crewneck sweater", brand: "Harbor Lane", category: "apparel", subcategory: "sweaters",
    description: "A soft, versatile cashmere crewneck in a classic fit. Made for easy layering from workdays to weekends.", price: 148, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: APPAREL_SIZES, color: "heather ash", activity: ["everyday", "workwear"], material: "cashmere" }, tags: ["women", "sweater", "cashmere", "crewneck", "classic", "demo"],
  },
  {
    sku_id: "SKU-HLANE-002", title: "Fair Isle Rollneck sweater in vintage wool", brand: "Harbor Lane", category: "apparel", subcategory: "sweaters",
    description: "A warm vintage-wool rollneck with a heritage Fair Isle pattern and an easy, relaxed fit.", price: 168, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: APPAREL_SIZES, color: "ruby ivory", activity: ["everyday", "holiday"], material: "wool" }, tags: ["women", "sweater", "rollneck", "fair isle", "wool", "heritage", "demo"],
  },
  {
    sku_id: "SKU-HLANE-003", title: "Margeaux blazer in four-season stretch", brand: "Harbor Lane", category: "apparel", subcategory: "blazers",
    description: "A polished, softly structured blazer in four-season stretch fabric. Available in classic, petite and tall proportions.", price: 248, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: ["00", "0", "2", "4", "6", "8", "10", "12", "14", "16"], color: "navy", activity: ["workwear", "occasion"], material: "stretch wool blend" }, tags: ["women", "blazer", "jacket", "tailoring", "workwear", "demo"],
  },
  {
    sku_id: "SKU-HLANE-004", title: "Rollneck sweater in Irish Donegal wool", brand: "Harbor Lane", category: "apparel", subcategory: "sweaters",
    description: "A textured Donegal-wool rollneck with a comfortable classic fit and a softly speckled finish.", price: 228, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: ["XS", "S", "M", "L", "XL", "XXL"], color: "blue sky donegal", activity: ["everyday", "weekend"], material: "Donegal wool" }, tags: ["men", "sweater", "rollneck", "donegal", "wool", "heritage", "demo"],
  },
  {
    sku_id: "SKU-HLANE-005", title: "Rollneck sweater in heavyweight cashmere", brand: "Harbor Lane", category: "apparel", subcategory: "sweaters",
    description: "A substantial cashmere rollneck with a refined texture and timeless, easy-to-style silhouette.", price: 298, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: ["XS", "S", "M", "L", "XL", "XXL"], color: "navy abyss", activity: ["everyday", "workwear"], material: "cashmere" }, tags: ["men", "sweater", "rollneck", "cashmere", "heavyweight", "demo"],
  },
  {
    sku_id: "SKU-HLANE-006", title: "Cable-knit fisherman sweater in wool", brand: "Harbor Lane", category: "apparel", subcategory: "sweaters",
    description: "A fisherman sweater in substantial wool, finished with traditional cable-knit texture and ribbed trims.", price: 278, compare_at_price: null, on_sale: false,
    attributes: { waterproof: false, sizes: ["XS", "S", "M", "L", "XL", "XXL"], color: "dark navy", activity: ["everyday", "weekend"], material: "wool" }, tags: ["men", "sweater", "fisherman", "cable knit", "wool", "demo"],
  },
];

function buildProducts(): Product[] {
  const products: Product[] = [];
  for (const fam of FAMILIES) {
    const count = fam.prefix === "HAT" ? fam.count - 1 : fam.count;
    for (let i = 1; i <= count; i++) {
      const sku_id = `SKU-${fam.prefix}-${String(fam.prefix === "HAT" ? 100 + i : i).padStart(3, "0")}`;
      const anchor = ANCHORS[sku_id];
      const waterproof = rand() < fam.waterproofRate;
      const onSale = rand() < fam.saleRate;
      const price = round2(fam.priceRange[0] + rand() * (fam.priceRange[1] - fam.priceRange[0])) - 0.01;
      const noun = pick(fam.nouns);
      const adj = pick(fam.adjectives);
      const color = pick(COLORS);
      const base: Product = {
        sku_id,
        title: `${adj} ${waterproof ? "Waterproof " : ""}${noun}`,
        brand: pick(BRANDS),
        category: fam.category,
        subcategory: fam.subcategory,
        description: `${adj} ${noun.toLowerCase()} in ${color}. ${waterproof ? "Waterproof construction. " : ""}Built for ${fam.activity.join(" and ")}.`,
        price: round2(price),
        compare_at_price: onSale ? round2(price * 1.3) : null,
        on_sale: onSale,
        attributes: { waterproof, sizes: fam.sizes, color, activity: fam.activity, material: fam.material },
        tags: [fam.subcategory, ...fam.activity, ...(waterproof ? ["waterproof"] : []), ...(onSale ? ["sale"] : [])],
      };
      if (anchor) {
        const { slot: _slot, ...rest } = anchor;
        products.push({ ...base, ...rest, category: fam.category, subcategory: fam.subcategory, sku_id });
      } else {
        products.push(base);
      }
    }
    if (fam.prefix === "HAT") products.push(SPECIAL_HAT);
  }
  products.push(...JCREW_DEMO_PRODUCTS);
  return products;
}

const COMPLEMENTS: Record<string, string[]> = {
  jackets: ["pants", "base-layers", "hats"],
  boots: ["socks", "pants"],
  hats: ["gloves", "jackets"],
  "running-shoes": ["socks", "base-layers"],
  backpacks: ["tents", "jackets"],
  "base-layers": ["jackets", "socks"],
  pants: ["boots", "jackets"],
  socks: ["boots", "running-shoes"],
  tents: ["backpacks"],
  gloves: ["hats", "jackets"],
};

function buildRelationships(products: Product[]) {
  const bySub = new Map<string, Product[]>();
  for (const p of products) bySub.set(p.subcategory, [...(bySub.get(p.subcategory) ?? []), p]);
  return products.map((p) => {
    const similar = (bySub.get(p.subcategory) ?? [])
      .filter((o) => o.sku_id !== p.sku_id)
      .map((o) => ({
        o,
        score:
          (o.attributes.waterproof === p.attributes.waterproof ? 2 : 0) +
          (o.attributes.material === p.attributes.material ? 1 : 0) +
          (1 - Math.abs(o.price - p.price) / Math.max(o.price, p.price)),
      }))
      .sort((a, b) => b.score - a.score || a.o.sku_id.localeCompare(b.o.sku_id))
      .slice(0, 5)
      .map((x) => x.o.sku_id);
    const cross = (COMPLEMENTS[p.subcategory] ?? [])
      .flatMap((sub) => (bySub.get(sub) ?? []).slice(0, 2))
      .map((o) => o.sku_id)
      .slice(0, 4);
    return { sku_id: p.sku_id, similar_to: similar, cross_sell: cross };
  });
}

const LOCATIONS = [
  { location_id: "STORE-001", name: "Downtown Flagship", type: "store", city: "Seattle", lat: 47.6062, lng: -122.3321, bopis_enabled: true, curbside_enabled: true, hours: "09:00-21:00" },
  { location_id: "STORE-002", name: "Northgate Mall", type: "store", city: "Seattle", lat: 47.7062, lng: -122.3255, bopis_enabled: true, curbside_enabled: false, hours: "10:00-21:00" },
  { location_id: "STORE-003", name: "Bellevue Square", type: "store", city: "Bellevue", lat: 47.6156, lng: -122.2035, bopis_enabled: true, curbside_enabled: true, hours: "10:00-20:00" },
  { location_id: "STORE-004", name: "Tacoma Commons", type: "store", city: "Tacoma", lat: 47.2529, lng: -122.4443, bopis_enabled: true, curbside_enabled: false, hours: "10:00-20:00" },
  { location_id: "STORE-005", name: "Everett Station", type: "store", city: "Everett", lat: 47.979, lng: -122.2021, bopis_enabled: false, curbside_enabled: false, hours: "10:00-19:00" },
  { location_id: "DC-001", name: "Kent Distribution Center", type: "dc", city: "Kent", lat: 47.3809, lng: -122.2348, bopis_enabled: false, curbside_enabled: false, hours: "24h" },
];

function buildInventory(products: Product[]) {
  const rows: { sku_id: string; location_id: string; on_hand: number; reserved: number }[] = [];
  for (const p of products) {
    for (const loc of LOCATIONS) {
      let onHand = loc.type === "dc" ? 20 + Math.floor(rand() * 200) : Math.floor(rand() * 14);
      let reserved = onHand > 0 ? Math.floor(rand() * Math.min(3, onHand)) : 0;
      if (p.sku_id === "SKU-HAT-999") {
        onHand = loc.location_id === "DC-001" ? 4 : 0;
        reserved = 0;
      }
      if (p.sku_id === "SKU-JACKET-001" && loc.location_id === "STORE-001") {
        onHand = 6;
        reserved = 1;
      }
      if (p.sku_id === "SKU-JACKET-001" && loc.location_id === "STORE-002") {
        onHand = 3;
        reserved = 0;
      }
      rows.push({ sku_id: p.sku_id, location_id: loc.location_id, on_hand: onHand, reserved });
    }
  }
  // Similar hats must have stock at STORE-001 so OOS alternates are demonstrable.
  for (const r of rows) {
    if (r.location_id === "STORE-001" && /^SKU-HAT-10[1-4]$/.test(r.sku_id) && r.on_hand - r.reserved < 2) {
      r.on_hand = 5;
      r.reserved = 0;
    }
  }
  return rows;
}

const CUSTOMERS = [
  {
    customer_id: "CUST-001",
    name: "Alex Rivera",
    email: "alex.rivera@example.com",
    loyalty: { tier: "silver", points: 1840, member_since: "2021-03-14" },
    preferred_store_id: "STORE-001",
    preferences: { categories: ["outerwear", "footwear"], sizes: { apparel: "M", shoe: "10" }, activities: ["hiking"] },
    consent: { personalization: true, marketing_email: true, updated_at: "2025-06-01T00:00:00Z" },
  },
  {
    customer_id: "CUST-002",
    name: "Jordan Lee",
    email: "jordan.lee@example.com",
    loyalty: { tier: "gold", points: 5320, member_since: "2018-09-02" },
    preferred_store_id: "STORE-002",
    preferences: { categories: ["footwear", "apparel"], sizes: { apparel: "L", shoe: "11" }, activities: ["running"] },
    consent: { personalization: true, marketing_email: false, updated_at: "2025-02-11T00:00:00Z" },
  },
  {
    customer_id: "CUST-003",
    name: "Sam Patel",
    email: "sam.patel@example.com",
    loyalty: { tier: "gold", points: 4100, member_since: "2019-11-20" },
    preferred_store_id: "STORE-003",
    preferences: { categories: ["footwear"], sizes: { apparel: "S", shoe: "9" }, activities: ["running"] },
    consent: { personalization: false, marketing_email: false, updated_at: "2025-08-30T00:00:00Z" },
  },
];

/** Dates are day offsets relative to mock-oms startup so return windows never go stale. */
function line(sku: string, products: Product[], qty = 1, size?: string) {
  const p = products.find((x) => x.sku_id === sku)!;
  return { sku_id: sku, title: p.title, qty, unit_price: p.price, ...(size ? { size } : {}) };
}

function buildOrders(products: Product[]) {
  return [
    { order_id: "ORD-1001", customer_id: "CUST-001", channel: "web", store_id: null, status: "shipped", payment_status: "captured", placed_days_ago: 4, shipped_days_ago: 2, delivered_days_ago: null, fulfillment: { method: "ship", carrier: "UPS", tracking_number: "1Z999AA10123456784", estimated_delivery_days_from_now: 2 }, lines: [line("SKU-JACKET-001", products, 1, "M")] },
    { order_id: "ORD-1002", customer_id: "CUST-001", channel: "web", store_id: null, status: "delivered", payment_status: "captured", placed_days_ago: 9, shipped_days_ago: 8, delivered_days_ago: 6, fulfillment: { method: "ship", carrier: "FedEx", tracking_number: "794612345678", estimated_delivery_days_from_now: null }, lines: [line("SKU-BOOTS-010", products, 1, "10")] },
    { order_id: "ORD-1003", customer_id: "CUST-002", channel: "web", store_id: null, status: "processing", payment_status: "authorized", placed_days_ago: 1, shipped_days_ago: null, delivered_days_ago: null, fulfillment: { method: "ship", carrier: null, tracking_number: null, estimated_delivery_days_from_now: 5 }, lines: [line("SKU-SHOE-002", products, 1, "11"), line("SKU-SOCK-001", products, 2, "L")] },
    { order_id: "ORD-1004", customer_id: "CUST-003", channel: "web", store_id: null, status: "delivered", payment_status: "captured", placed_days_ago: 45, shipped_days_ago: 44, delivered_days_ago: 41, fulfillment: { method: "ship", carrier: "USPS", tracking_number: "9400111899223344556677", estimated_delivery_days_from_now: null }, lines: [line("SKU-SHOE-005", products, 1, "9")] },
    { order_id: "ORD-2001", customer_id: "CUST-002", channel: "pos", store_id: "STORE-002", status: "completed", payment_status: "captured", placed_days_ago: 3, shipped_days_ago: null, delivered_days_ago: 3, fulfillment: { method: "in_store", register_id: "REG-02", associate_id: "ASSOC-117" }, lines: [line("SKU-PACK-003", products, 1), line("SKU-HAT-102", products, 1)] },
    { order_id: "ORD-2002", customer_id: "CUST-001", channel: "pos", store_id: "STORE-001", status: "completed", payment_status: "captured", placed_days_ago: 20, shipped_days_ago: null, delivered_days_ago: 20, fulfillment: { method: "in_store", register_id: "REG-05", associate_id: "ASSOC-042" }, lines: [line("SKU-BASE-002", products, 2, "M")] },
    { order_id: "ORD-2003", customer_id: "CUST-003", channel: "pos", store_id: "STORE-003", status: "completed", payment_status: "captured", placed_days_ago: 12, shipped_days_ago: null, delivered_days_ago: 12, fulfillment: { method: "in_store", register_id: "REG-01", associate_id: "ASSOC-301" }, lines: [line("SKU-SOCK-003", products, 3, "S")] },
    { order_id: "ORD-3001", customer_id: "CUST-001", channel: "bopis", store_id: "STORE-002", status: "ready_for_pickup", payment_status: "captured", placed_days_ago: 1, shipped_days_ago: null, delivered_days_ago: null, fulfillment: { method: "pickup", pickup_location_id: "STORE-002", pickup_code: "PK-4821", ready_days_ago: 0, hold_until_days_from_now: 7 }, lines: [line("SKU-PANT-002", products, 1, "M"), line("SKU-SOCK-002", products, 1, "M")] },
    { order_id: "ORD-3002", customer_id: "CUST-002", channel: "bopis", store_id: "STORE-001", status: "picked_up", payment_status: "captured", placed_days_ago: 15, shipped_days_ago: null, delivered_days_ago: 14, fulfillment: { method: "pickup", pickup_location_id: "STORE-001", pickup_code: "PK-1198", ready_days_ago: 14, hold_until_days_from_now: null }, lines: [line("SKU-TENT-001", products, 1)] },
    { order_id: "ORD-3003", customer_id: "CUST-003", channel: "bopis", store_id: "STORE-001", status: "processing", payment_status: "authorized", placed_days_ago: 0, shipped_days_ago: null, delivered_days_ago: null, fulfillment: { method: "pickup", pickup_location_id: "STORE-001", pickup_code: null, ready_days_ago: null, hold_until_days_from_now: null }, lines: [line("SKU-SHOE-007", products, 1, "9")] },
  ];
}

function write(name: string, data: unknown) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 2) + "\n");
  console.log(`wrote data/seed/${name}`);
}

const products = buildProducts();
write("products.json", products);
write("product_relationships.json", buildRelationships(products));
write("locations.json", LOCATIONS);
write("inventory.json", buildInventory(products));
write("customers.json", CUSTOMERS);
write("orders.json", buildOrders(products));
console.log(`products=${products.length}`);
