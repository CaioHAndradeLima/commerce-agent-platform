import type { TurnResponse } from "@commerce/schemas";
import type { SessionState } from "../session-store.js";
import { runRulesTurn } from "../rules-turn.js";
import { runAgentGraph, type AgentDeps } from "./graph.js";
import { AllRoutesFailedError } from "./llm.js";

/**
 * One LLM turn with layered fallbacks (§19):
 *  1. per-route retry → next route in the key-aware chain → fallback_profile chain   (llm.ts)
 *  2. supervisor LLM failure → heuristic router                                       (graph.ts)
 *  3. tool error → error text returned to the model so it can recover                 (tools.ts)
 *  4. tool-loop cap → forced final answer; handoff cap → no ping-pong                 (graph.ts)
 *  5. grounding guard → unknown SKUs stripped; empty reply → deterministic summary    (graph.ts)
 *  6. turn deadline / session budget / all routes down → deterministic rules engine   (here)
 */
export async function runLlmTurn(session: SessionState, text: string, deps: AgentDeps): Promise<TurnResponse> {
  const budget = Number(process.env.SESSION_MAX_COST_USD ?? "0.25");
  const deadlineMs = Number(process.env.AGENT_TURN_DEADLINE_MS ?? "60000");

  const degrade = async (reason: string, status: TurnResponse["status"]): Promise<TurnResponse> => {
    const res = await runRulesTurn(session, text, deps.execute);
    res.status = status;
    res.structured.trace = { route: ["rules_fallback"], llm_routes: [], fallbacks: [reason] };
    return res;
  };

  // Protocol / introspection turns are deterministic — no reason to spend tokens on them.
  if (text === "[hitl-resumed]" || /capabilities|what tools|list_mcp_tools/i.test(text)) return runRulesTurn(session, text, deps.execute);

  if (session.session_cost_usd >= budget) return degrade(`session budget $${budget} reached`, "degraded");
  if (!deps.llm.available("fast")) return degrade("no LLM provider key configured on the gateway", "degraded");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("turn deadline exceeded")), deadlineMs);
  try {
    const { response } = await runAgentGraph(session, text, deps, controller.signal);
    return response;
  } catch (err) {
    if (controller.signal.aborted) return degrade(`deadline ${deadlineMs}ms exceeded`, "deadline_exceeded");
    const reason = err instanceof AllRoutesFailedError ? err.message : `agent error: ${err instanceof Error ? err.message : String(err)}`;
    return degrade(reason.slice(0, 300), "degraded");
  } finally {
    clearTimeout(timer);
  }
}
