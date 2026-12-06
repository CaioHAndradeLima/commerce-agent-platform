#!/usr/bin/env tsx
/** rag_ingest pipeline (README §8.2): data/seed/policies/** → Qdrant policies_v1 + data/rag/manifest.json */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPolicyChunks } from "../rag/chunk.js";
import { EMBEDDING_DIM, EMBEDDING_MODEL } from "../rag/embed.js";
import { ingestToQdrant, qdrantClient } from "../rag/qdrant.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const policyDir = process.env.POLICY_DIR ?? path.join(root, "data/seed/policies");

const chunks = loadPolicyChunks(policyDir, root);
const result = await ingestToQdrant(qdrantClient(), chunks);
const manifest = {
  collection: result.collection,
  index_version: result.index_version,
  embedding: { model: EMBEDDING_MODEL, dim: EMBEDDING_DIM },
  generated_at: new Date().toISOString(),
  chunks: chunks.map((c) => ({ citation_id: c.citation_id, source_uri: c.source_uri, doc_type: c.doc_type, content_hash: c.content_hash })),
};
const out = path.join(root, "data/rag/manifest.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`rag-ingest: ${result.upserted} chunks upserted, ${result.deleted} stale deleted → ${result.collection} (${result.index_version})`);
