import path from "node:path";
import { loadPolicyChunks, type PolicyChunk } from "@commerce/pipelines";
import type { ScenarioRunResult } from "./types.js";

/**
 * Evidence pack for the judge. The previous judge saw citation *ids* only, so "groundedness" was a guess about
 * whether `POL-returns#…` plausibly says what the answer claims. Here every id the agent cited or retrieved is resolved
 * to the exact chunk text from the corpus the RAG service indexes, so the judge can check entailment claim by claim.
 */
export interface EvidenceItem {
  id: string;
  kind: "policy" | "tool";
  /** policy only: cited by the agent, or retrieved (seen in a tool result) but not cited. */
  status?: "cited" | "retrieved" | "unknown";
  text: string;
}

export interface EvidenceResolver {
  /** All citation ids that exist in the corpus. */
  corpusIds(): Set<string>;
  resolve(citationId: string): PolicyChunk | undefined;
}

const DEFAULT_POLICY_DIR = path.resolve(process.cwd(), "data/seed/policies");

let cached: { dir: string; resolver: EvidenceResolver } | undefined;

export function corpusEvidenceResolver(policyDir = process.env.POLICY_DIR ?? DEFAULT_POLICY_DIR): EvidenceResolver {
  if (cached?.dir === policyDir) return cached.resolver;
  const chunks = loadPolicyChunks(policyDir, process.cwd());
  const byId = new Map(chunks.map((c) => [c.citation_id, c]));
  const resolver: EvidenceResolver = { corpusIds: () => new Set(byId.keys()), resolve: (id) => byId.get(id) };
  cached = { dir: policyDir, resolver };
  return resolver;
}

const POL_ID = /\bPOL-[a-z0-9-]+#[a-z0-9-]+\b/g;

/** Citation ids the agent emitted — structured citations plus any `POL-…#…` ids written inline in its replies. */
export function citedIds(run: ScenarioRunResult): string[] {
  const ids = new Set([...(run.citations_all ?? []), ...run.citations]);
  const texts = run.messages.length ? run.messages.filter((m) => m.role === "assistant").map((m) => m.content) : [run.assistant_text];
  for (const t of texts) for (const m of t.matchAll(POL_ID)) ids.add(m[0]);
  return [...ids];
}

/** Chunk ids the agent saw in tool results (retrieve_policies / lookup_policy), cited or not. */
export function retrievedIds(run: ScenarioRunResult): string[] {
  const ids = new Set<string>();
  for (const t of run.tool_calls) for (const m of (t.result_summary ?? "").matchAll(POL_ID)) ids.add(m[0]);
  return [...ids];
}

/**
 * Admissible evidence = every chunk the agent retrieved (faithfulness is measured against the context the agent had,
 * as in RAGAS) + every non-policy tool result. Each policy item is tagged cited/retrieved so the judge can still
 * score citation_accuracy separately. Cited ids that don't exist in the corpus stay visible as non-evidence.
 */
export function buildEvidencePack(run: ScenarioRunResult, resolver: EvidenceResolver): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  const cited = citedIds(run);
  const citedSet = new Set(cited);
  for (const id of [...cited, ...retrievedIds(run).filter((id) => !citedSet.has(id))]) {
    const chunk = resolver.resolve(id);
    items.push(
      chunk
        ? { id, kind: "policy", status: citedSet.has(id) ? "cited" : "retrieved", text: chunk.text }
        : { id, kind: "policy", status: "unknown", text: "<<NOT IN CORPUS — fabricated or stale citation id>>" },
    );
  }
  run.tool_calls.forEach((t, i) => {
    if (t.name === "retrieve_policies" || !t.result_summary) return; // policy text already resolved above
    items.push({ id: `tool:${t.name}#${i}`, kind: "tool", text: t.result_summary });
  });
  return items;
}
