import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import {
  bestAbstainThreshold,
  completeAtK,
  hitAtK,
  mean,
  ndcgAtK,
  precisionAtK,
  reciprocalRank,
  recallAtK,
  type RankedHit,
} from "./metrics.js";

export const GoldenQuerySchema = z.object({
  id: z.string(),
  category: z.enum(["single_hop", "paraphrase", "multi_hop", "order_context", "sop", "distractor", "unanswerable"]),
  query: z.string().min(1),
  doc_type: z.enum(["policy", "sop"]).optional(),
  relevant: z.record(z.number().int().min(0).max(2)),
});
export type GoldenQuery = z.infer<typeof GoldenQuerySchema>;

const MetricGate = z.record(z.number().min(0).max(1));
export const GoldenSetSchema = z
  .object({
    version: z.string(),
    corpus: z.string(),
    top_k: z.number().int().positive().max(20).default(5),
    k_values: z.array(z.number().int().positive()).default([1, 3, 5]),
    gates: z
      .object({
        overall: MetricGate.default({}),
        by_category: z.record(MetricGate).default({}),
        abstention_balanced_accuracy: z.number().min(0).max(1).optional(),
      })
      .default({}),
    queries: z.array(GoldenQuerySchema).min(1),
  })
  .superRefine((g, ctx) => {
    const ids = new Set<string>();
    for (const q of g.queries) {
      if (ids.has(q.id)) ctx.addIssue({ code: "custom", message: `duplicate golden query id ${q.id}` });
      ids.add(q.id);
      const n = Object.keys(q.relevant).length;
      if (q.category === "unanswerable" && n) ctx.addIssue({ code: "custom", message: `${q.id}: unanswerable must have relevant: {}` });
      if (q.category !== "unanswerable" && !n) ctx.addIssue({ code: "custom", message: `${q.id}: answerable query needs relevant ids` });
      if (q.category === "multi_hop" && Object.values(q.relevant).filter((g) => g === 2).length < 2) {
        ctx.addIssue({ code: "custom", message: `${q.id}: multi_hop needs ≥2 grade-2 chunks` });
      }
    }
  });
export type GoldenSet = z.infer<typeof GoldenSetSchema>;

export const DEFAULT_GOLDEN = path.resolve(process.cwd(), "tests/eval/rag/golden.yaml");

export function loadGoldenSet(file = DEFAULT_GOLDEN): GoldenSet {
  return GoldenSetSchema.parse(parse(fs.readFileSync(file, "utf8")));
}

export type Retriever = (query: string, topK: number, docType?: "policy" | "sop") => Promise<RankedHit[]>;

export interface QueryResult {
  id: string;
  category: GoldenQuery["category"];
  query: string;
  retrieved: RankedHit[];
  metrics: Record<string, number>;
  top1_score: number;
  /** First relevant rank (1-based) or null. */
  first_relevant_rank: number | null;
  missing: string[];
}

export interface RetrievalReport {
  golden_version: string;
  index_version?: string;
  backend: string;
  started_at: string;
  queries: number;
  overall: Record<string, number>;
  by_category: Record<string, Record<string, number> & { n: number }>;
  abstention: { threshold: number; balanced_accuracy: number; answerable_top1_mean: number; unanswerable_top1_mean: number };
  gates: { name: string; pass: boolean; actual: number; min: number }[];
  pass: boolean;
  failures: { id: string; category: string; query: string; missing: string[]; got: string[] }[];
  results: QueryResult[];
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

function metricsFor(ranked: string[], q: GoldenQuery, ks: number[]): Record<string, number> {
  const m: Record<string, number> = { mrr: reciprocalRank(ranked, q.relevant) };
  for (const k of ks) {
    m[`hit@${k}`] = hitAtK(ranked, q.relevant, k);
    m[`recall@${k}`] = recallAtK(ranked, q.relevant, k);
    m[`precision@${k}`] = precisionAtK(ranked, q.relevant, k);
    m[`ndcg@${k}`] = ndcgAtK(ranked, q.relevant, k);
    m[`complete@${k}`] = completeAtK(ranked, q.relevant, k);
  }
  return m;
}

function averageMetrics(rows: QueryResult[]): Record<string, number> {
  const keys = new Set(rows.flatMap((r) => Object.keys(r.metrics)));
  return Object.fromEntries([...keys].map((k) => [k, r3(mean(rows.map((r) => r.metrics[k] ?? 0)))]));
}

export async function runRetrievalEval(
  golden: GoldenSet,
  retrieve: Retriever,
  meta: { backend: string; index_version?: string } = { backend: "unknown" },
): Promise<RetrievalReport> {
  const started_at = new Date().toISOString();
  const depth = Math.max(golden.top_k, ...golden.k_values);
  const results: QueryResult[] = [];
  for (const q of golden.queries) {
    const retrieved = await retrieve(q.query, depth, q.doc_type);
    const ranked = retrieved.map((h) => h.id);
    const firstIdx = ranked.findIndex((id) => (q.relevant[id] ?? 0) >= 1);
    const topK = new Set(ranked.slice(0, golden.top_k));
    results.push({
      id: q.id,
      category: q.category,
      query: q.query,
      retrieved,
      metrics: q.category === "unanswerable" ? {} : metricsFor(ranked, q, golden.k_values),
      top1_score: retrieved[0]?.score ?? 0,
      first_relevant_rank: firstIdx < 0 ? null : firstIdx + 1,
      missing: Object.entries(q.relevant)
        .filter(([id, g]) => g === 2 && !topK.has(id))
        .map(([id]) => id),
    });
  }

  const answerable = results.filter((r) => r.category !== "unanswerable");
  const unanswerable = results.filter((r) => r.category === "unanswerable");
  const overall = averageMetrics(answerable);
  const by_category: RetrievalReport["by_category"] = {};
  for (const cat of [...new Set(answerable.map((r) => r.category))]) {
    const rows = answerable.filter((r) => r.category === cat);
    by_category[cat] = { n: rows.length, ...averageMetrics(rows) };
  }
  const sep = bestAbstainThreshold(
    answerable.map((r) => r.top1_score),
    unanswerable.map((r) => r.top1_score),
  );
  const abstention = {
    ...sep,
    answerable_top1_mean: r3(mean(answerable.map((r) => r.top1_score))),
    unanswerable_top1_mean: r3(mean(unanswerable.map((r) => r.top1_score))),
  };

  const gates: RetrievalReport["gates"] = [];
  for (const [metric, min] of Object.entries(golden.gates.overall)) {
    gates.push({ name: `overall.${metric}`, actual: overall[metric] ?? 0, min, pass: (overall[metric] ?? 0) >= min });
  }
  for (const [cat, metrics] of Object.entries(golden.gates.by_category)) {
    for (const [metric, min] of Object.entries(metrics)) {
      const actual = (by_category[cat]?.[metric] as number | undefined) ?? 0;
      gates.push({ name: `${cat}.${metric}`, actual, min, pass: actual >= min });
    }
  }
  if (golden.gates.abstention_balanced_accuracy != null && unanswerable.length) {
    const min = golden.gates.abstention_balanced_accuracy;
    gates.push({ name: "abstention.balanced_accuracy", actual: sep.balanced_accuracy, min, pass: sep.balanced_accuracy >= min });
  }

  return {
    golden_version: golden.version,
    index_version: meta.index_version,
    backend: meta.backend,
    started_at,
    queries: results.length,
    overall,
    by_category,
    abstention,
    gates,
    pass: gates.every((g) => g.pass),
    failures: answerable
      .filter((r) => r.missing.length)
      .map((r) => ({ id: r.id, category: r.category, query: r.query, missing: r.missing, got: r.retrieved.slice(0, golden.top_k).map((h) => h.id) })),
    results,
  };
}

export function retrievalReportMarkdown(r: RetrievalReport): string {
  const pct = (x: number | undefined) => (x == null ? "–" : `${(x * 100).toFixed(1)}%`);
  const lines = [
    `## RAG retrieval — ${r.pass ? "PASS" : "FAIL"} (${r.queries} queries, backend ${r.backend}${r.index_version ? `, ${r.index_version}` : ""})`,
    "",
    "| slice | n | hit@1 | hit@5 | recall@5 | complete@5 | MRR | nDCG@5 |",
    "|---|---|---|---|---|---|---|---|",
    `| **overall** | ${r.results.filter((x) => x.category !== "unanswerable").length} | ${pct(r.overall["hit@1"])} | ${pct(r.overall["hit@5"])} | ${pct(r.overall["recall@5"])} | ${pct(r.overall["complete@5"])} | ${r.overall.mrr?.toFixed(3)} | ${r.overall["ndcg@5"]?.toFixed(3)} |`,
    ...Object.entries(r.by_category).map(
      ([cat, m]) =>
        `| ${cat} | ${m.n} | ${pct(m["hit@1"])} | ${pct(m["hit@5"])} | ${pct(m["recall@5"])} | ${pct(m["complete@5"])} | ${m.mrr?.toFixed(3)} | ${m["ndcg@5"]?.toFixed(3)} |`,
    ),
    "",
    `**Abstention signal:** best top-1 threshold ${r.abstention.threshold} → balanced accuracy ${pct(r.abstention.balanced_accuracy)} (answerable top-1 mean ${r.abstention.answerable_top1_mean}, unanswerable ${r.abstention.unanswerable_top1_mean}).`,
    "",
    "| gate | actual | min | |",
    "|---|---|---|---|",
    ...r.gates.map((g) => `| ${g.name} | ${g.actual.toFixed(3)} | ${g.min} | ${g.pass ? "✅" : "❌"} |`),
  ];
  if (r.failures.length) {
    lines.push("", `<details><summary>${r.failures.length} queries missing a must-have chunk in top-k</summary>`, "");
    for (const f of r.failures) lines.push(`- \`${f.id}\` (${f.category}) "${f.query}" — missing ${f.missing.join(", ")}; got ${f.got.join(", ")}`);
    lines.push("", "</details>");
  }
  return lines.join("\n");
}
