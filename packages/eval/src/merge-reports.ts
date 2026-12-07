#!/usr/bin/env tsx
/** Combines every eval report present under reports/ into reports/eval-report.md (CI job summary / PR comment). */
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(process.cwd(), "reports");
const sections: [string, string][] = [
  ["rag-retrieval.md", "Retrieval (golden set, no LLM)"],
  ["judge-calibration.md", "Judge calibration (judge vs human labels)"],
  ["eval-summary.md", "End-to-end agent eval (deterministic + LLM judge)"],
];

const parts = ["# Evaluation report", "", `_generated ${new Date().toISOString()}${process.env.GITHUB_SHA ? ` · ${process.env.GITHUB_SHA.slice(0, 7)}` : ""}_`, ""];
let found = 0;
for (const [file, title] of sections) {
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) {
    parts.push(`<!-- ${title}: not run -->`);
    continue;
  }
  found++;
  parts.push(fs.readFileSync(p, "utf8"), "");
}
if (!found) parts.push("No eval reports found.");
const out = path.join(dir, "eval-report.md");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(out, parts.join("\n"));
console.log(parts.join("\n"));
