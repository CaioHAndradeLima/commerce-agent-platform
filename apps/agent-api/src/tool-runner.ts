import { getToolSpec, type ToolName } from "@commerce/tool-catalog";
import type { ToolCallRecord } from "@commerce/schemas";
import type { ToolExecutor } from "@commerce/http-clients";
import type { ToolContext } from "@commerce/http-clients";

/** Short id-style prefix + compact JSON evidence (judge + audit see what the tool actually returned). */
function summarize(result: unknown): string {
  const head = summaryHead(result);
  if (result == null || typeof result !== "object") return head;
  const json = JSON.stringify(result);
  return `${head} ${json.length > 700 ? `${json.slice(0, 700)}…` : json}`;
}

function summaryHead(result: unknown): string {
  if (result == null) return "ok";
  if (typeof result === "object" && result !== null) {
    const r = result as Record<string, unknown>;
    if (typeof r.sku_id === "string") return r.sku_id;
    if (typeof r.order_id === "string") return r.order_id;
    if (Array.isArray(r.results)) return `${r.results.length} hits`;
    if (Array.isArray(r.chunks)) return `${r.chunks.length} chunks`;
    if (Array.isArray(r.items)) return `${r.items.length} items`;
  }
  return "ok";
}

export async function runTool(
  execute: ToolExecutor,
  name: ToolName,
  args: unknown,
  ctx: ToolContext,
  turnId: string,
  node: string,
  records: ToolCallRecord[],
): Promise<unknown> {
  const spec = getToolSpec(name);
  const t0 = Date.now();
  try {
    const result = await execute(name, args, ctx);
    records.push({
      name,
      harm_tier: spec.harm_tier,
      args,
      ok: true,
      result_summary: summarize(result),
      latency_ms: Date.now() - t0,
      turn_id: turnId,
      node,
    });
    return result;
  } catch (err) {
    records.push({
      name,
      harm_tier: spec.harm_tier,
      args,
      ok: false,
      result_summary: err instanceof Error ? err.message : "error",
      latency_ms: Date.now() - t0,
      turn_id: turnId,
      node,
    });
    throw err;
  }
}