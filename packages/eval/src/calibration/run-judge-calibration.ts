#!/usr/bin/env tsx
/**
 * Judge calibration — runs the LIVE judge over human-labelled cases and gates on agreement.
 *   LITELLM_BASE_URL=http://localhost:4000 EVAL_JUDGE_SAMPLES=3 pnpm eval:judge-calibration
 * Writes reports/judge-calibration.json + .md; exits 1 when a gate fails.
 * Run it whenever the judge model, judge prompt or rubric changes — and before trusting a new judge's scores.
 */
import fs from "node:fs";
import path from "node:path";
import { openAiJudgeClient } from "../judge.js";
import { calibrationReportMarkdown, loadCalibrationSet, runCalibration } from "./calibration.js";

async function main() {
  const set = loadCalibrationSet();
  const report = await runCalibration(set, openAiJudgeClient());
  const dir = path.resolve(process.cwd(), "reports");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "judge-calibration.json"), JSON.stringify(report, null, 2));
  const md = calibrationReportMarkdown(report);
  fs.writeFileSync(path.join(dir, "judge-calibration.md"), md);
  console.log(md);
  if (!report.pass) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
