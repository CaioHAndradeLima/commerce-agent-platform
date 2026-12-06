#!/usr/bin/env tsx
/** catalog_search_index pipeline: ask search-service to re-pull mock-catalog into its index. */
const base = (process.env.SEARCH_SERVICE_URL ?? "http://localhost:8010").replace(/\/$/, "");
const res = await fetch(`${base}/v1/index/rebuild`, { method: "POST" });
if (!res.ok) {
  console.error(`index-catalog failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.log("index-catalog:", await res.json());
