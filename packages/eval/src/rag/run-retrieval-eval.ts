#!/usr/bin/env tsx
/**
 * RAG retrieval eval — no LLM, deterministic, runs on every PR.
 *   pnpm eval:rag                       in-process rag-service (memory backend, same code path as prod)
 *   RAG_URL=http://localhost:8013 pnpm eval:rag   against a running rag-service (e.g. Qdrant backend)
 *   pnpm eval:rag -- --golden path.yaml
 * Writes reports/rag-retrieval.json + .md; exits 1 when a gate fails.
 */
import fs from "node:fs";
import path from "node:path";
import { RetrieveResponseSchema } from "@commerce/schemas";
import { DEFAULT_GOLDEN, loadGoldenSet, retrievalReportMarkdown, runRetrievalEval, type Retriever } from "./retrieval-eval.js";

async function inProcessRetriever(): Promise<{ retrieve: Retriever; backend: string; index_version?: string }> {
  const { buildApp } = await import("@commerce/rag-service");
  const app = await buildApp({ backend: "memory" });
  await app.ready();
  let index_version: string | undefined;
  const retrieve: Retriever = async (query, top_k, doc_type) => {
    const res = await app.inject({ method: "POST", url: "/v1/retrieve", payload: { query, top_k, filters: doc_type ? { doc_type } : {} } });
    if (res.statusCode !== 200) throw new Error(`retrieve ${res.statusCode}: ${res.body}`);
    const body = RetrieveResponseSchema.parse(res.json());
    index_version = body.index_version;
    return body.chunks.map((c) => ({ id: c.citation_id, score: c.score }));
  };
  return { retrieve, backend: "memory(in-process)", get index_version() { return index_version; } };
}

function httpRetriever(base: string): { retrieve: Retriever; backend: string; index_version?: string } {
  const root = base.replace(/\/$/, "");
  const out: { retrieve: Retriever; backend: string; index_version?: string } = {
    backend: `http ${root}`,
    retrieve: async (query, top_k, doc_type) => {
      const r = await fetch(`${root}/v1/retrieve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, top_k, filters: doc_type ? { doc_type } : {} }),
      });
      if (!r.ok) throw new Error(`retrieve ${r.status}: ${await r.text()}`);
      const body = RetrieveResponseSchema.parse(await r.json());
      out.index_version = body.index_version;
      return body.chunks.map((c) => ({ id: c.citation_id, score: c.score }));
    },
  };
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const gi = args.indexOf("--golden");
  const golden = loadGoldenSet(gi >= 0 ? path.resolve(args[gi + 1]!) : DEFAULT_GOLDEN);
  const source = process.env.RAG_URL ? httpRetriever(process.env.RAG_URL) : await inProcessRetriever();

  const report = await runRetrievalEval(golden, source.retrieve, { backend: source.backend });
  report.index_version = source.index_version;

  const dir = path.resolve(process.cwd(), "reports");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "rag-retrieval.json"), JSON.stringify(report, null, 2));
  const md = retrievalReportMarkdown(report);
  fs.writeFileSync(path.join(dir, "rag-retrieval.md"), md);
  console.log(md);
  if (!report.pass) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
