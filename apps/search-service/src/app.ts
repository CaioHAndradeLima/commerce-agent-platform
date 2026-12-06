import { createService, HttpError } from "@commerce/service-kit";
import { SearchRequestSchema, type Product } from "@commerce/schemas";
import { catalogClient, urlsFromEnv } from "@commerce/http-clients";
import { ProductIndex } from "./index-engine.js";

/** catalog_search_index pipeline (README §8.2): pull mock-catalog → in-memory index. */
export async function indexFromCatalog(index: ProductIndex, catalogUrl: string) {
  const client = catalogClient(catalogUrl);
  const all: Product[] = [];
  for (let offset = 0; ; offset += 200) {
    const page = await client.listProducts({ limit: 200, offset });
    all.push(...page.items);
    if (all.length >= page.total || page.items.length === 0) break;
  }
  index.load(all);
  return all.length;
}

export async function buildApp(opts: { catalogUrl?: string; waitForIndex?: boolean } = {}) {
  const catalogUrl = opts.catalogUrl ?? urlsFromEnv().catalog;
  const index = new ProductIndex();
  const app = createService({ name: "search-service", health: () => ({ index_version: index.version, documents: index.size }) });

  const load = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const n = await indexFromCatalog(index, catalogUrl);
        app.log.info({ n }, "catalog indexed");
        return;
      } catch (err) {
        if (opts.waitForIndex && attempt > 20) throw err;
        await new Promise((r) => setTimeout(r, Math.min(5000, 250 * (attempt + 1))));
      }
    }
  };
  if (opts.waitForIndex ?? true) await load();
  else void load();

  app.post("/v1/search", async (req) => {
    if (index.size === 0) throw new HttpError(503, "index_not_ready", "catalog index not built yet");
    const body = SearchRequestSchema.parse(req.body);
    const { hits, total, boostApplied } = index.search(body);
    return { query: body.query, results: hits, total, boost_applied: boostApplied, index_version: index.version };
  });

  app.post("/v1/index/rebuild", async () => {
    const n = await indexFromCatalog(index, catalogUrl);
    return { documents: n, index_version: index.version };
  });

  return app;
}
