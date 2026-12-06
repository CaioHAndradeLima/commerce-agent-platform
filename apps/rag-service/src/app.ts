import path from "node:path";
import { createService, REPO_ROOT } from "@commerce/service-kit";
import { RetrieveRequestSchema, type RagChunk, type RetrieveRequest } from "@commerce/schemas";
import {
  cosine,
  embed,
  EMBEDDING_MODEL,
  indexVersion,
  ingestToQdrant,
  loadPolicyChunks,
  POLICY_COLLECTION,
  qdrantClient,
  type PolicyChunk,
} from "@commerce/pipelines";

interface Backend {
  kind: "memory" | "qdrant";
  indexVersion: () => string;
  retrieve: (req: RetrieveRequest) => Promise<RagChunk[]>;
}

function memoryBackend(chunks: PolicyChunk[]): Backend {
  const vectors = chunks.map((c) => ({ c, v: embed(c.text) }));
  const version = indexVersion(chunks, EMBEDDING_MODEL);
  return {
    kind: "memory",
    indexVersion: () => version,
    async retrieve(req) {
      const q = embed(req.query);
      return vectors
        .filter(({ c }) => !req.filters.doc_type || c.doc_type === req.filters.doc_type)
        .map(({ c, v }) => ({ c, score: cosine(q, v) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, req.top_k)
        .map(({ c, score }) => ({
          citation_id: c.citation_id,
          text: c.text,
          source_uri: c.source_uri,
          score: Math.round(score * 1000) / 1000,
          doc_type: c.doc_type,
          title: c.title,
        }));
    },
  };
}

async function qdrantBackend(chunks: PolicyChunk[]): Promise<Backend> {
  const client = qdrantClient();
  let version = indexVersion(chunks, EMBEDDING_MODEL);
  const cols = await client.getCollections();
  const exists = cols.collections.some((c) => c.name === POLICY_COLLECTION);
  const count = exists ? (await client.count(POLICY_COLLECTION)).count : 0;
  // Bootstrap so a fresh compose stack is usable before `make rag-ingest`.
  if (count === 0) version = (await ingestToQdrant(client, chunks)).index_version;
  else {
    const probe = await client.scroll(POLICY_COLLECTION, { limit: 1, with_payload: true });
    version = String(probe.points[0]?.payload?.index_version ?? version);
  }
  return {
    kind: "qdrant",
    indexVersion: () => version,
    async retrieve(req) {
      const { points } = await client.query(POLICY_COLLECTION, {
        query: embed(req.query),
        limit: req.top_k,
        with_payload: true,
        filter: req.filters.doc_type ? { must: [{ key: "doc_type", match: { value: req.filters.doc_type } }] } : undefined,
      });
      return points.map((h) => {
        const p = h.payload as unknown as PolicyChunk & { index_version?: string };
        if (p.index_version) version = p.index_version;
        return {
          citation_id: p.citation_id,
          text: p.text,
          source_uri: p.source_uri,
          score: Math.round(h.score * 1000) / 1000,
          doc_type: p.doc_type,
          title: p.title,
        };
      });
    },
  };
}

/** Policy RAG (README §5.1). Retrieval only — never calls an LLM. */
export async function buildApp(opts: { backend?: "memory" | "qdrant" | "auto"; policyDir?: string } = {}) {
  const policyDir = opts.policyDir ?? process.env.POLICY_DIR ?? path.join(REPO_ROOT, "data/seed/policies");
  const chunks = loadPolicyChunks(policyDir, REPO_ROOT);
  const mode = opts.backend ?? (process.env.RAG_BACKEND as "memory" | "qdrant" | "auto" | undefined) ?? "auto";
  let backend: Backend;
  if (mode === "memory") backend = memoryBackend(chunks);
  else {
    try {
      backend = await qdrantBackend(chunks);
    } catch (err) {
      if (mode === "qdrant") throw err;
      backend = memoryBackend(chunks);
    }
  }

  const app = createService({
    name: "rag-service",
    health: () => ({ index_version: backend.indexVersion(), backend: backend.kind, collection: POLICY_COLLECTION, chunks: chunks.length }),
  });

  app.post("/v1/retrieve", async (req) => {
    const body = RetrieveRequestSchema.parse(req.body);
    return { chunks: await backend.retrieve(body), index_version: backend.indexVersion() };
  });

  return app;
}
