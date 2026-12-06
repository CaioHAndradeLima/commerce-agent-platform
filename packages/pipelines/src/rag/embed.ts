import crypto from "node:crypto";

/**
 * Local dev embedder: signed feature hashing of unigrams + bigrams, L2-normalized.
 * No model download or network; deterministic across processes so ingest-time and
 * query-time vectors agree. Swap via EMBEDDING_MODEL for a neural model in AWS.
 */
export const EMBEDDING_MODEL = "hash-bow-v1";
export const EMBEDDING_DIM = 512;

const STOP = new Set(
  "a an the and or of to in on for with is are be can i my me we our you your it this that do does what how when which under at by from as if not no".split(" "),
);

export function embedTokens(text: string): string[] {
  const toks: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    toks.push(raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
  }
  return toks;
}

function hash(feature: string): { idx: number; sign: number } {
  const h = crypto.createHash("md5").update(feature).digest();
  return { idx: h.readUInt32LE(0) % EMBEDDING_DIM, sign: h[4]! & 1 ? 1 : -1 };
}

export function embed(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIM).fill(0);
  const toks = embedTokens(text);
  const add = (f: string, w: number) => {
    const { idx, sign } = hash(f);
    v[idx]! += sign * w;
  };
  for (let i = 0; i < toks.length; i++) {
    add(toks[i]!, 1);
    if (i + 1 < toks.length) add(`${toks[i]}_${toks[i + 1]}`, 0.5);
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

export function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}
