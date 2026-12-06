import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export interface PolicyChunk {
  citation_id: string;
  doc_id: string;
  doc_type: "policy" | "sop";
  title: string;
  section: string;
  text: string;
  source_uri: string;
  content_hash: string;
}

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Splits a policy markdown file on `##` headings; one chunk per section. */
export function chunkPolicyMarkdown(markdown: string, sourceUri: string): PolicyChunk[] {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!fm) throw new Error(`${sourceUri}: missing front matter`);
  const meta = parseYaml(fm[1]!) as { doc_id: string; doc_type: "policy" | "sop"; title: string };
  if (!meta.doc_id || !meta.doc_type || !meta.title) throw new Error(`${sourceUri}: front matter needs doc_id, doc_type, title`);
  const body = markdown.slice(fm[0].length);
  const chunks: PolicyChunk[] = [];
  const parts = body.split(/^## /m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf("\n");
    const section = part.slice(0, nl).trim();
    const content = part.slice(nl + 1).trim().replace(/\s+/g, " ");
    if (!content) continue;
    const text = `${meta.title} — ${section}: ${content}`;
    chunks.push({
      citation_id: `POL-${slug(meta.doc_id)}#${slug(section)}`,
      doc_id: meta.doc_id,
      doc_type: meta.doc_type,
      title: meta.title,
      section,
      text,
      source_uri: `${sourceUri}#${slug(section)}`,
      content_hash: crypto.createHash("sha256").update(text).digest("hex").slice(0, 16),
    });
  }
  return chunks;
}

export function loadPolicyChunks(policyDir: string, repoRoot: string): PolicyChunk[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".md")) files.push(full);
    }
  };
  walk(policyDir);
  files.sort();
  const chunks = files.flatMap((f) => chunkPolicyMarkdown(fs.readFileSync(f, "utf8"), path.relative(repoRoot, f)));
  const seen = new Set<string>();
  for (const c of chunks) {
    if (seen.has(c.citation_id)) throw new Error(`duplicate citation_id ${c.citation_id}`);
    seen.add(c.citation_id);
  }
  return chunks;
}

export function indexVersion(chunks: PolicyChunk[], embeddingModel: string): string {
  const h = crypto.createHash("sha256").update(embeddingModel);
  for (const c of chunks) h.update(c.citation_id).update(c.content_hash);
  return `idx-${h.digest("hex").slice(0, 12)}`;
}

/** Qdrant point ids must be UUIDs; derive deterministically so re-ingest is idempotent. */
export function pointId(citationId: string): string {
  const h = crypto.createHash("sha1").update(citationId).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
