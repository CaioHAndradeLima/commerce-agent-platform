import { QdrantClient } from "@qdrant/js-client-rest";
import { EMBEDDING_DIM, EMBEDDING_MODEL, embed } from "./embed.js";
import { indexVersion, pointId, type PolicyChunk } from "./chunk.js";

export const POLICY_COLLECTION = process.env.RAG_COLLECTION ?? "policies_v1";

export function qdrantClient(url = process.env.QDRANT_URL ?? "http://localhost:6333") {
  return new QdrantClient({ url, checkCompatibility: false });
}

export interface IngestResult {
  collection: string;
  index_version: string;
  upserted: number;
  deleted: number;
}

/** Idempotent: deterministic point ids, upsert all, delete points no longer in the corpus. */
export async function ingestToQdrant(client: QdrantClient, chunks: PolicyChunk[], collection = POLICY_COLLECTION): Promise<IngestResult> {
  const version = indexVersion(chunks, EMBEDDING_MODEL);
  const existing = await client.getCollections();
  if (!existing.collections.some((c) => c.name === collection)) {
    await client.createCollection(collection, { vectors: { size: EMBEDDING_DIM, distance: "Cosine" } });
    await client.createPayloadIndex(collection, { field_name: "doc_type", field_schema: "keyword" });
  }
  await client.upsert(collection, {
    wait: true,
    points: chunks.map((c) => ({
      id: pointId(c.citation_id),
      vector: embed(c.text),
      payload: { ...c, index_version: version, embedding_model: EMBEDDING_MODEL },
    })),
  });
  const keep = new Set(chunks.map((c) => pointId(c.citation_id)));
  const stale: string[] = [];
  let offset: string | number | undefined | null = undefined;
  do {
    const page: Awaited<ReturnType<QdrantClient["scroll"]>> = await client.scroll(collection, { limit: 256, offset: offset ?? undefined, with_payload: false });
    for (const p of page.points) if (!keep.has(String(p.id))) stale.push(String(p.id));
    offset = page.next_page_offset as string | number | null | undefined;
  } while (offset);
  if (stale.length) await client.delete(collection, { wait: true, points: stale });
  return { collection, index_version: version, upserted: chunks.length, deleted: stale.length };
}
