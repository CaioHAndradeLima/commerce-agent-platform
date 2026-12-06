import { createService, HttpError } from "@commerce/service-kit";
import {
  ApproveRequestSchema,
  CreateSessionRequestSchema,
  RoleSchema,
  WorkflowIdSchema,
} from "@commerce/schemas";
import { createClients, createToolExecutor, urlsFromEnv } from "@commerce/http-clients";
import { defaultWorkflowForRole, loadAgentRegistry } from "@commerce/agent-config";
import { runRulesTurn } from "./rules-turn.js";
import { runLlmTurn } from "./agent/index.js";
import { createLlmGateway } from "./agent/llm.js";
import { appendTurn, newSession, type SessionState } from "./session-store.js";

const sessions = new Map<string, SessionState>();

function headerRole(req: { headers: Record<string, unknown> }): string | undefined {
  const h = req.headers["x-role"] ?? req.headers["X-Role"];
  return typeof h === "string" ? h : undefined;
}

function headerCustomer(req: { headers: Record<string, unknown> }): string | undefined {
  const h = req.headers["x-customer-id"] ?? req.headers["X-Customer-Id"];
  return typeof h === "string" ? h : undefined;
}

function headerStore(req: { headers: Record<string, unknown> }): string | undefined {
  const h = req.headers["x-store-id"] ?? req.headers["X-Store-Id"];
  return typeof h === "string" ? h : undefined;
}

export async function buildApp() {
  const registry = loadAgentRegistry();
  const clients = createClients(urlsFromEnv());
  const execute = createToolExecutor(clients);
  const llmMode = process.env.AGENT_LLM_MODE ?? "rules";
  const llm = createLlmGateway();
  const agentDeps = { registry, llm, execute, clients };

  const app = createService({
    name: "agent-api",
    health: () => ({
      bundle_version: registry.bundle_version,
      llm_mode: llmMode,
      sessions: sessions.size,
    }),
  });

  app.post("/v1/sessions", async (req) => {
    const body = CreateSessionRequestSchema.parse(req.body ?? {});
    const role = RoleSchema.parse(headerRole(req) ?? body.role ?? "shopper");
    const customer_id = headerCustomer(req) ?? body.customer_id ?? null;
    const store_id = headerStore(req) ?? body.store_id ?? null;
    const workflow_id = WorkflowIdSchema.parse(
      body.workflow_id ?? defaultWorkflowForRole(role, registry),
    );
    const agent_bundle_version = body.agent_bundle_version ?? registry.bundle_version;
    const session = newSession({ role, customer_id, store_id, workflow_id, agent_bundle_version });
    sessions.set(session.id, session);
    return {
      session_id: session.id,
      workflow_id: session.workflow_id,
      agent_bundle_version: session.agent_bundle_version,
      role: session.role,
    };
  });

  app.get("/v1/sessions/:id", async (req) => {
    const session = sessions.get((req.params as { id: string }).id);
    if (!session) throw new HttpError(404, "not_found", "session not found");
    return {
      session_id: session.id,
      workflow_id: session.workflow_id,
      role: session.role,
      customer_id: session.customer_id,
      store_id: session.store_id,
      messages: session.messages,
      hitl_pending: Boolean(session.pending_hitl),
      pending_hitl: session.pending_hitl,
      agent_bundle_version: session.agent_bundle_version,
    };
  });

  app.post("/v1/sessions/:id/messages", async (req) => {
    const session = sessions.get((req.params as { id: string }).id);
    if (!session) throw new HttpError(404, "not_found", "session not found");
    const body = (req.body ?? {}) as { text?: string; message?: string };
    const text = String(body.text ?? body.message ?? "").trim();
    if (!text) throw new HttpError(400, "invalid_request", "text is required");

    if (llmMode !== "rules" && llmMode !== "gateway") {
      throw new HttpError(501, "not_implemented", `AGENT_LLM_MODE=${llmMode} not implemented yet; use rules`);
    }

    const response =
      llmMode === "rules"
        ? await runRulesTurn(session, text, execute)
        : await runLlmTurn(session, text, agentDeps);

    appendTurn(session, text, response);
    return response;
  });

  app.post("/v1/sessions/:id/approve", async (req) => {
    const session = sessions.get((req.params as { id: string }).id);
    if (!session) throw new HttpError(404, "not_found", "session not found");
    const body = ApproveRequestSchema.parse(req.body ?? {});
    if (!session.pending_hitl) throw new HttpError(400, "no_hitl", "no pending HITL action");
    const approver = body.approver ?? "supervisor";
    if (body.decision === "reject") {
      const action_id = session.pending_hitl.action_id;
      session.pending_hitl = null;
      return { status: "rejected", action_id: body.action_id ?? action_id };
    }
    const action = session.pending_hitl;
    const ctx = { actor: session.role, approved_by: approver };
    try {
      if (action.tool === "create_hold") {
        await execute("create_hold", action.args, ctx);
      } else if (action.tool === "create_return_request") {
        await execute("create_return_request", action.args, ctx);
      }
      session.pending_hitl = { ...action, status: "executed" };
      return { status: "executed", action_id: action.action_id };
    } catch (err) {
      session.pending_hitl = { ...action, status: "failed" };
      throw new HttpError(500, "hitl_failed", err instanceof Error ? err.message : "HITL execution failed");
    }
  });

  app.get("/v1/sessions/:id/memory", async (req) => {
    const session = sessions.get((req.params as { id: string }).id);
    if (!session) throw new HttpError(404, "not_found", "session not found");
    return { l1: session.facts, l2: null, checkpoint: "in-memory" };
  });

  app.get("/v1/sessions/:id/usage", async (req) => {
    const session = sessions.get((req.params as { id: string }).id);
    if (!session) throw new HttpError(404, "not_found", "session not found");
    return {
      session_id: session.id,
      session_cost_usd: session.session_cost_usd,
      records: session.usage_records,
      llm_mode: llmMode,
    };
  });

  return app;
}