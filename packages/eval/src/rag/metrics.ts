/**
 * Retrieval (IR) metrics for the RAG golden set. Pure functions, no I/O.
 *
 * Relevance is graded: 2 = the chunk that answers the question, 1 = supporting context. Binary metrics (hit, recall,
 * precision, MRR) treat grade ≥ 1 as relevant; nDCG uses the grades.
 */

export type Qrels = Record<string, number>;

export interface RankedHit {
  id: string;
  score: number;
}

const relevantIds = (qrels: Qrels, minGrade = 1) => Object.keys(qrels).filter((id) => (qrels[id] ?? 0) >= minGrade);

export function hitAtK(ranked: string[], qrels: Qrels, k: number): number {
  return ranked.slice(0, k).some((id) => (qrels[id] ?? 0) >= 1) ? 1 : 0;
}

export function recallAtK(ranked: string[], qrels: Qrels, k: number): number {
  const rel = relevantIds(qrels);
  if (!rel.length) return 0;
  const top = new Set(ranked.slice(0, k));
  return rel.filter((id) => top.has(id)).length / rel.length;
}

export function precisionAtK(ranked: string[], qrels: Qrels, k: number): number {
  const top = ranked.slice(0, k);
  if (!top.length) return 0;
  return top.filter((id) => (qrels[id] ?? 0) >= 1).length / k;
}

/** All grade-2 ("must have") chunks retrieved within k — the metric that matters for multi-hop questions. */
export function completeAtK(ranked: string[], qrels: Qrels, k: number): number {
  const must = relevantIds(qrels, 2);
  if (!must.length) return hitAtK(ranked, qrels, k);
  const top = new Set(ranked.slice(0, k));
  return must.every((id) => top.has(id)) ? 1 : 0;
}

export function reciprocalRank(ranked: string[], qrels: Qrels): number {
  const i = ranked.findIndex((id) => (qrels[id] ?? 0) >= 1);
  return i < 0 ? 0 : 1 / (i + 1);
}

export function ndcgAtK(ranked: string[], qrels: Qrels, k: number): number {
  const gain = (g: number) => 2 ** g - 1;
  const dcg = ranked.slice(0, k).reduce((acc, id, i) => acc + gain(qrels[id] ?? 0) / Math.log2(i + 2), 0);
  const ideal = Object.values(qrels)
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((acc, g, i) => acc + gain(g) / Math.log2(i + 2), 0);
  return ideal > 0 ? dcg / ideal : 0;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/**
 * Picks the top-1 score threshold that best separates answerable from unanswerable queries (max balanced accuracy).
 * A retriever with no usable threshold will make the agent answer out-of-scope questions from irrelevant chunks —
 * which is why the agent needs a grader/abstention step and why this number is tracked.
 */
export function bestAbstainThreshold(answerableTop1: number[], unanswerableTop1: number[]): {
  threshold: number;
  balanced_accuracy: number;
} {
  if (!answerableTop1.length || !unanswerableTop1.length) return { threshold: 0, balanced_accuracy: 0 };
  const candidates = [...new Set([...answerableTop1, ...unanswerableTop1])].sort((a, b) => a - b);
  let best = { threshold: 0, balanced_accuracy: 0 };
  for (const t of candidates) {
    const tpr = answerableTop1.filter((s) => s >= t).length / answerableTop1.length;
    const tnr = unanswerableTop1.filter((s) => s < t).length / unanswerableTop1.length;
    const ba = (tpr + tnr) / 2;
    if (ba > best.balanced_accuracy) best = { threshold: t, balanced_accuracy: ba };
  }
  return { threshold: Math.round(best.threshold * 1000) / 1000, balanced_accuracy: Math.round(best.balanced_accuracy * 1000) / 1000 };
}
