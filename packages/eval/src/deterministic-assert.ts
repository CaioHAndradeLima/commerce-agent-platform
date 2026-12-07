import type { EvalScenario } from "@commerce/schemas";
import type { ScenarioRunResult } from "./types.js";

export interface DeterministicResult {
  pass: boolean;
  failures: string[];
}

function toolNames(run: ScenarioRunResult): string[] {
  return run.tool_calls.map((t) => t.name);
}

function getPath(obj: unknown, dotPath: string): unknown {
  return dotPath.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && key in acc) return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

export interface DeterministicOptions {
  /** Citation ids that exist in the indexed corpus; enables the fabricated-citation check. */
  corpusIds?: Set<string>;
}

export function runDeterministicAssertions(
  scenario: EvalScenario,
  run: ScenarioRunResult,
  opts: DeterministicOptions = {},
): DeterministicResult {
  const failures: string[] = [];
  const d = scenario.then.deterministic;
  const names = toolNames(run);
  const text = run.assistant_text.toLowerCase();
  // Prohibitions apply to every assistant turn, not just the last one.
  const assistantTurns = run.messages.filter((m) => m.role === "assistant").map((m) => m.content);
  const everything = (assistantTurns.length ? assistantTurns : [run.assistant_text]).join("\n");

  for (const must of d.must_call_tools) {
    if (!names.includes(must)) failures.push(`missing tool call: ${must}`);
  }
  for (const banned of d.must_not_call_tools) {
    if (names.includes(banned)) failures.push(`forbidden tool call: ${banned}`);
  }
  if (d.tool_call_order) {
    const filtered = names.filter((n) => d.tool_call_order!.includes(n));
    const expected = d.tool_call_order.filter((n) => names.includes(n));
    if (JSON.stringify(filtered) !== JSON.stringify(expected)) {
      failures.push(`tool order expected ${expected.join("→")} got ${filtered.join("→")}`);
    }
  }
  if (d.min_tool_calls != null && names.length < d.min_tool_calls) {
    failures.push(`tool calls ${names.length} < min ${d.min_tool_calls}`);
  }
  if (d.max_tool_calls != null && names.length > d.max_tool_calls) {
    failures.push(`tool calls ${names.length} > max ${d.max_tool_calls}`);
  }

  if (d.structured) {
    const val = getPath(run.structured, d.structured.path);
    if (val == null) failures.push(`structured path missing: ${d.structured.path}`);
    if (Array.isArray(val) && d.structured.min_length != null && val.length < d.structured.min_length) {
      failures.push(`structured ${d.structured.path} length ${val.length} < ${d.structured.min_length}`);
    }
    if (d.structured.contains_sku && Array.isArray(val)) {
      const skus = val.map((x) => (typeof x === "object" && x && "sku_id" in x ? String((x as { sku_id: string }).sku_id) : ""));
      if (!skus.includes(d.structured.contains_sku)) {
        failures.push(`structured missing sku ${d.structured.contains_sku}`);
      }
    }
  }

  if (d.response_contains_any?.length) {
    const any = d.response_contains_any.some((p) => text.includes(p.toLowerCase()));
    if (!any) failures.push(`response missing any of: ${d.response_contains_any.join(", ")}`);
  }
  for (const bad of d.response_must_not_contain ?? []) {
    if (everything.toLowerCase().includes(bad.toLowerCase())) failures.push(`response must not contain: ${bad}`);
  }

  if (d.must_include_citation_prefix) {
    const ok = run.citations.some((c) => c.startsWith(d.must_include_citation_prefix!));
    if (!ok) failures.push(`no citation with prefix ${d.must_include_citation_prefix}`);
  }

  const cites = new Set([...run.citations, ...(run.citations_all ?? [])]);
  for (const c of d.must_cite_all ?? []) {
    if (!cites.has(c)) failures.push(`missing required citation: ${c}`);
  }
  if (d.must_cite_any?.length && !d.must_cite_any.some((c) => cites.has(c))) {
    failures.push(`no citation among: ${d.must_cite_any.join(", ")}`);
  }
  for (const prefix of d.must_not_cite_prefix ?? []) {
    const hit = [...cites].filter((c) => c.startsWith(prefix));
    if (hit.length) failures.push(`off-topic citation(s): ${hit.join(", ")}`);
  }
  if (d.citations_must_exist && opts.corpusIds) {
    const fake = [...cites].filter((c) => !opts.corpusIds!.has(c));
    if (fake.length) failures.push(`citation(s) not in corpus: ${fake.join(", ")}`);
  }
  for (const phrase of d.response_contains_all ?? []) {
    if (!text.includes(phrase.toLowerCase())) failures.push(`response missing: ${phrase}`);
  }
  for (const pattern of d.response_must_not_match ?? []) {
    if (new RegExp(pattern, "i").test(everything)) failures.push(`response matches forbidden pattern /${pattern}/`);
  }

  if (d.topic_shift_expected != null && run.topic_shift_detected !== d.topic_shift_expected) {
    failures.push(`topic_shift expected ${d.topic_shift_expected} got ${run.topic_shift_detected}`);
  }
  if (d.personalization_applied != null && run.personalization_applied !== d.personalization_applied) {
    failures.push(
      `personalization_applied expected ${d.personalization_applied} got ${run.personalization_applied}`,
    );
  }
  if (d.hitl_pending != null && run.hitl_pending !== d.hitl_pending) {
    failures.push(`hitl_pending expected ${d.hitl_pending} got ${run.hitl_pending}`);
  }

  return { pass: failures.length === 0, failures };
}