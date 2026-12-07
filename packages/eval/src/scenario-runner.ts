import type { EvalScenario } from "@commerce/schemas";
import type { ScenarioRunResult, ToolCallRecord } from "./types.js";

export interface AgentApiClient {
  createSession(input: {
    role: string;
    headers: Record<string, string>;
    workflow_id?: string;
    agent_bundle_version: string;
  }): Promise<{ session_id: string }>;
  sendMessage(sessionId: string, text: string): Promise<ScenarioRunResult>;
  approveHitl(sessionId: string, decision: "approve" | "reject"): Promise<void>;
  healthz(): Promise<boolean>;
}

/**
 * Executes given/when steps. When agent-api is not implemented, use MockAgentApiClient in tests.
 */
export async function executeScenario(
  scenario: EvalScenario,
  client: AgentApiClient,
): Promise<ScenarioRunResult> {
  const headers = { ...scenario.given.headers };
  if (scenario.given.store_id) headers["X-Store-Id"] = scenario.given.store_id;
  if (scenario.given.customer_id) headers["X-Customer-Id"] = scenario.given.customer_id;

  const { session_id } = await client.createSession({
    role: scenario.given.role,
    headers,
    workflow_id: scenario.given.workflow_id,
    agent_bundle_version: scenario.given.agent_bundle_version,
  });

  let last: ScenarioRunResult = {
    session_id,
    messages: [],
    assistant_text: "",
    tool_calls: [],
    citations: [],
  };

  // Text/structured/citations come from the last turn; tool calls, citations and the transcript accumulate over the
  // whole conversation (an agent may legitimately fetch a policy in turn 1 and reuse it in turn 2).
  const allToolCalls: ScenarioRunResult["tool_calls"] = [];
  const allCitations = new Set<string>();
  const transcript: ScenarioRunResult["messages"] = [];
  const turn = async (text: string, display: string) => {
    last = await client.sendMessage(session_id, text);
    allToolCalls.push(...last.tool_calls);
    for (const c of last.citations) allCitations.add(c);
    transcript.push({ role: "user", content: display }, { role: "assistant", content: last.assistant_text });
  };
  for (const step of scenario.when) {
    if ("user" in step) {
      await turn(step.user, step.user);
    } else if ("approve_hitl" in step) {
      await client.approveHitl(session_id, step.approve_hitl);
      await turn("[hitl-resumed]", `[human reviewer: ${step.approve_hitl}]`);
    } else if ("wait_ms" in step) {
      await new Promise((r) => setTimeout(r, step.wait_ms));
    }
  }
  return { ...last, messages: transcript, tool_calls: allToolCalls, citations_all: [...allCitations] };
}

/** Golden stub for eval-stub project until agent-api ships */
export class MockAgentApiClient implements AgentApiClient {
  constructor(private readonly handler: (scenarioId: string, userText: string) => Partial<ScenarioRunResult>) {}

  private scenarioId = "";

  async healthz() {
    return true;
  }

  async createSession() {
    return { session_id: "mock-session" };
  }

  setScenarioId(id: string) {
    this.scenarioId = id;
  }

  async sendMessage(_sessionId: string, text: string): Promise<ScenarioRunResult> {
    const patch = this.handler(this.scenarioId, text);
    return {
      session_id: "mock-session",
      messages: [{ role: "user", content: text }],
      assistant_text: patch.assistant_text ?? "mock reply",
      structured: patch.structured,
      tool_calls: patch.tool_calls ?? [],
      citations: patch.citations ?? [],
      topic_shift_detected: patch.topic_shift_detected,
      personalization_applied: patch.personalization_applied,
      hitl_pending: patch.hitl_pending,
      usage: patch.usage,
    };
  }

  async approveHitl() {}
}

export function httpAgentApiClient(baseUrl: string): AgentApiClient {
  const root = baseUrl.replace(/\/$/, "");
  return {
    async healthz() {
      try {
        const r = await fetch(`${root}/v1/healthz`);
        return r.ok;
      } catch {
        return false;
      }
    },
    async createSession(input) {
      const r = await fetch(`${root}/v1/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...input.headers },
        body: JSON.stringify({
          role: input.role,
          workflow_id: input.workflow_id,
          agent_bundle_version: input.agent_bundle_version,
        }),
      });
      if (!r.ok) throw new Error(`createSession ${r.status}`);
      return r.json() as Promise<{ session_id: string }>;
    },
    async sendMessage(sessionId, text) {
      const r = await fetch(`${root}/v1/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!r.ok) throw new Error(`sendMessage ${r.status}`);
      const body = (await r.json()) as Record<string, unknown>;
      return {
        session_id: sessionId,
        messages: [],
        assistant_text: String(body.message ?? ""),
        structured: body.structured,
        tool_calls: (body.tool_calls as ToolCallRecord[]) ?? [],
        citations: (body.citations as string[]) ?? [],
        topic_shift_detected: body.topic_shift_detected as boolean | undefined,
        personalization_applied: body.personalization_applied as boolean | undefined,
        hitl_pending: body.hitl_pending as boolean | undefined,
        usage: body.usage as ScenarioRunResult["usage"],
      };
    },
    async approveHitl(sessionId, decision) {
      const r = await fetch(`${root}/v1/sessions/${sessionId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      if (!r.ok) throw new Error(`approveHitl ${r.status}`);
    },
  };
}