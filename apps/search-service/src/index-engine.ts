import type { Product, SearchHit, SearchRequest } from "@commerce/schemas";

const STOP = new Set(["a", "an", "the", "for", "and", "or", "of", "in", "on", "to", "with", "me", "my", "i", "need", "want", "show", "some", "any", "what", "is", "are", "near", "today", "available", "pickup", "size", "sale", "looking"]);
const SYNONYMS: Record<string, string[]> = {
  raincoat: ["rain", "jacket"],
  sneaker: ["running", "shoe"],
  trainer: ["running", "shoe"],
  coat: ["jacket"],
  beanie: ["hat"],
  cap: ["hat"],
  woman: ["women"],
  womens: ["women"],
  ladies: ["women"],
  lady: ["women"],
  man: ["men"],
  mens: ["men"],
  clothe: ["apparel"],
  clothing: ["apparel"],
  outfit: ["apparel"],
};

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw)) continue;
    const t = raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    out.push(...(SYNONYMS[t] ?? [t]));
  }
  return out;
}

const FIELD_WEIGHTS = { title: 3, tags: 2, cat: 2, desc: 1 } as const;
type Field = keyof typeof FIELD_WEIGHTS;

interface Doc {
  product: Product;
  tf: Record<Field, Map<string, number>>;
  len: number;
}

/** BM25 over weighted fields — keyword v1 per README §15 open decision #2. */
export class ProductIndex {
  private docs: Doc[] = [];
  private df = new Map<string, number>();
  private avgLen = 1;
  version = "empty";

  load(products: Product[]) {
    this.docs = products.map((p) => {
      const fields: Record<Field, string> = {
        title: p.title,
        tags: p.tags.join(" "),
        cat: `${p.category} ${p.subcategory} ${p.attributes.activity.join(" ")}`,
        desc: `${p.description} ${p.brand} ${p.attributes.material} ${p.attributes.color}`,
      };
      const tf = {} as Record<Field, Map<string, number>>;
      let len = 0;
      for (const f of Object.keys(fields) as Field[]) {
        const m = new Map<string, number>();
        for (const t of tokenize(fields[f])) {
          m.set(t, (m.get(t) ?? 0) + 1);
          len++;
        }
        tf[f] = m;
      }
      return { product: p, tf, len };
    });
    this.df.clear();
    for (const d of this.docs) {
      const seen = new Set<string>();
      for (const m of Object.values(d.tf)) for (const t of m.keys()) seen.add(t);
      for (const t of seen) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length);
    this.version = `catalog-${products.length}-${Date.now().toString(36)}`;
  }

  get size() {
    return this.docs.length;
  }

  search(req: SearchRequest): { hits: SearchHit[]; total: number; boostApplied: boolean } {
    const terms = [...new Set(tokenize(req.query))];
    const f = req.filters ?? {};
    const boost = req.boost;
    const boostApplied = !!boost && (boost.preferred_categories.length > 0 || boost.preferred_activities.length > 0);
    const N = this.docs.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored: SearchHit[] = [];
    for (const d of this.docs) {
      const p = d.product;
      if (f.category && p.category !== f.category) continue;
      if (f.subcategory && p.subcategory !== f.subcategory) continue;
      if (f.on_sale != null && p.on_sale !== f.on_sale) continue;
      if (f.waterproof != null && p.attributes.waterproof !== f.waterproof) continue;
      if (f.size && !p.attributes.sizes.includes(f.size) && !p.attributes.sizes.includes("OS")) continue;
      if (f.max_price != null && p.price > f.max_price) continue;
      let score = 0;
      let matched = 0;
      for (const t of terms) {
        const df = this.df.get(t) ?? 0;
        if (!df) continue;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        let wtf = 0;
        for (const field of Object.keys(FIELD_WEIGHTS) as Field[]) wtf += (d.tf[field].get(t) ?? 0) * FIELD_WEIGHTS[field];
        if (wtf === 0) continue;
        matched++;
        score += (idf * (wtf * (k1 + 1))) / (wtf + k1 * (1 - b + (b * d.len) / this.avgLen));
      }
      if (terms.length && matched === 0) continue;
      // Favor docs matching more distinct query terms.
      score *= terms.length ? 0.5 + matched / terms.length : 1;
      let boosted = false;
      if (boost) {
        if (boost.preferred_categories.includes(p.category)) {
          score *= 1.25;
          boosted = true;
        }
        if (boost.preferred_activities.some((a) => p.attributes.activity.includes(a))) {
          score *= 1.1;
          boosted = true;
        }
      }
      scored.push({
        sku_id: p.sku_id,
        title: p.title,
        brand: p.brand,
        category: p.category,
        subcategory: p.subcategory,
        price: p.price,
        compare_at_price: p.compare_at_price,
        on_sale: p.on_sale,
        sizes: p.attributes.sizes,
        waterproof: p.attributes.waterproof,
        score: Math.round(score * 1000) / 1000,
        boosted,
      });
    }
    scored.sort((a, z) => z.score - a.score || a.sku_id.localeCompare(z.sku_id));
    return { hits: scored.slice(0, req.limit), total: scored.length, boostApplied };
  }
}
