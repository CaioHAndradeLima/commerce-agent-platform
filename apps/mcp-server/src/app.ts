import { createService } from "@commerce/service-kit";
import { createClients, createToolExecutor, urlsFromEnv } from "@commerce/http-clients";
import { TOOL_CATALOG, TOOL_INPUTS, isToolName } from "@commerce/tool-catalog";

export function buildApp() {
  const execute = createToolExecutor(createClients(urlsFromEnv()));
  const app = createService({
    name: "mcp-server",
    health: () => ({ tools: TOOL_CATALOG.length, transport: process.env.MCP_TRANSPORT ?? "sse" }),
  });

  app.get("/v1/tools", async () => ({
    tools: TOOL_CATALOG.map((t) => ({
      name: t.name,
      description: t.description,
      harm_tier: t.harm_tier,
      requires_hitl: t.requires_hitl,
    })),
  }));

  app.post("/v1/tools/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    if (!isToolName(name)) {
      return { error: "unknown_tool", message: `Unknown tool ${name}` };
    }
    const body = (req.body ?? {}) as { args?: unknown; actor?: string; approved_by?: string };
    const result = await execute(name, body.args ?? {}, {
      actor: body.actor ?? "mcp-client",
      approved_by: body.approved_by,
    });
    return { ok: true, result };
  });

  app.get("/mcp", async (_req, reply) => {
    reply.type("application/json");
    return {
      transport: "sse",
      status: "Use MCP stdio via pnpm mcp-dev locally; HTTP tool parity at POST /v1/tools/:name",
      tools: Object.keys(TOOL_INPUTS),
    };
  });

  return app;
}