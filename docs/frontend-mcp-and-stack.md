# Front-end, MCP, and TypeScript stack

Answers three planning questions for the role (**TypeScript/Node backend**, **React**, **agentic integrations**).

---

## Was MCP in the plan before?

**No.** It is **in scope from spec v7** as a first-class integration surface (§21 in `docs/SPEC.md`).

---

## Stack decision (aligned with job description)

| Layer | Technology | Location |
| --- | --- | --- |
| **Monorepo** | pnpm workspaces | repo root `pnpm-workspace.yaml` |
| **Back-end APIs** | **Node.js 20+**, **TypeScript**, **Fastify** | `apps/agent-api`, `apps/*-service` |
| **Agents** | **LangGraph.js** + LangChain JS | `apps/agent-api/src/agents/` |
| **Schemas** | **Zod** → JSON Schema export for OpenAPI | `packages/schemas` |
| **Front-end** | **React 18**, **Vite**, TypeScript, TanStack Query | `apps/web` |
| **MCP** | `@modelcontextprotocol/sdk` (Node) | `apps/mcp-server` |
| **Pipelines / eval CLI** | TypeScript (tsx) | `packages/pipelines`, `packages/eval` |
| **LiteLLM** | Container (unchanged) | port 4000 |
| **Python** | **Not used in v7** | — (prior spec was Python; portfolio SRE repo remains Python reference) |

**Public URL in demo:** browser → **React :3000** → BFF proxies to **agent-api :8020**. ALB in AWS can point to **web** (static + SSR optional) or **agent-api** for API-only; default **web + API** behind one ALB with path rules.

---

## React pages to build (`apps/web`)

| Route | Persona | Purpose | Must-have for interview |
| --- | --- | --- | --- |
| **`/`** | — | Choose **Shopper** vs **Associate**; links to docs | Yes |
| **`/shop`** | Shopper | Conversational assistant: chat, **structured product cards** (`DiscoveryResult`), pickup/ship flags from IMS | **Yes** |
| **`/shop/orders`** | Shopper | Order status thread (pre-fill customer from demo selector) | Yes |
| **`/associate`** | Store staff | **Store ID** selector (simulates POS context), stock + alternates, customer 360 sidebar | **Yes** |
| **`/associate/approve`** | Associate / supervisor | **HITL queue**: pending holds / return requests → approve/reject → calls `/approve` | Yes |
| **`/ops/sessions/:id`** | You / interviewer | Read-only: transcript, `structured` payloads, memory L1/L2 debug, token/cost usage | Nice-to-have |

### UI components (map to structured API fields)

| Component | Data source |
| --- | --- |
| `ChatThread` | session messages |
| `ProductCardList` | `AssistantTurn.payload.discovery.sku_candidates` |
| `PolicyCitation` | `PolicyAnswer.citations[]` |
| `StockBadge` | `StockResult.atp_by_location` |
| `OrderTimeline` | `OrderAssistResult` |
| `HitlApprovalCard` | `session.hitl_pending` |
| `ConsentBanner` | shopper without personalization (CUST-003 demo) |

### Demo auth (no real IdP in v1)

- Shopper: dropdown `customer_id` (CUST-001 / CUST-003 opt-out).
- Associate: `store_id` + optional `customer_id`; sent as headers the README already defines (`X-Role`, `X-Store-Id`, `X-Customer-Id`).

---

## MCP — what we build and why

**MCP (Model Context Protocol)** lets external AI clients (Cursor, Claude Desktop, internal POS copilot shells) call **the same commerce tools** as our agents without custom SDKs per vendor.

### Architecture

```text
External MCP client (e.g. Cursor)
        │  stdio or SSE
        ▼
apps/mcp-server :8030
        │  HTTP (internal)
        ▼
mock-ims, mock-oms, mock-catalog, search-service, rag-service, …
```

**In scope:**

| Piece | Description |
| --- | --- |
| **`apps/mcp-server`** | Node MCP server exposing **tools** mirroring agent tool catalog (`search_products`, `get_availability`, `get_order`, `retrieve_policies`, …) |
| **Transports** | `stdio` for local dev; **SSE** (`/mcp`) for AWS behind ALB (auth token from env) |
| **Not in v1** | MCP resources for full catalog dump (too large); use tools with pagination |

**Agent runtime relationship:**

| Path | When |
| --- | --- |
| **Direct HTTP tools** (default) | LangGraph inside `agent-api` — lower latency for production shopper/associate UI |
| **MCP client** (optional flag) | Same tool implementations; useful for tests and “integrate anything that speaks MCP” story |

We **do not** require the React UI to use MCP; the UI talks **REST** to `agent-api`. MCP is for **integration** and interview narrative (“POS ecosystem / third-party assistants”).

### MCP tools (v1 list — same as agent allowlist)

- `search_products`, `get_product`, `get_availability`, `get_nearby_stock`
- `get_order`, `list_customer_orders`
- `retrieve_policies` (RAG)
- `recommend_similar`, `recommend_cross_sell`
- `get_personalization_context`
- **No** `create_hold` / `create_return_request` over MCP without `associate` scope token (harm tier)

### Deliverables

- `docs/mcp/README.md` — how to connect from Cursor (`mcp.json` snippet)
- `make mcp-dev` — run stdio server locally
- CR-14 in docs/SPEC.md

---

## Repo layout (TypeScript monorepo — replaces Python tree)

```text
commerce-agent-platform/
├── package.json
├── pnpm-workspace.yaml
├── apps/
│   ├── web/                    # React + Vite
│   ├── agent-api/              # Fastify + LangGraph.js + sessions + workflows
│   ├── mcp-server/             # MCP tools → HTTP adapters
│   ├── mock-catalog/           # Fastify microservices (8001…)
│   ├── mock-ims/
│   ├── mock-oms/
│   ├── mock-customer/
│   ├── search-service/
│   ├── recs-service/
│   ├── personalization-service/
│   └── rag-service/
├── packages/
│   ├── schemas/                # Zod models (structured output between layers)
│   ├── tool-catalog/           # tool names + harm tiers (shared: agents + MCP)
│   ├── http-clients/           # typed clients to internal services
│   ├── agent-config/           # load YAML registry (agents, prompts, models)
│   ├── pipelines/              # rag-ingest, index-catalog, memory-gc
│   └── eval/                   # LLM-as-judge
├── agents/config/              # YAML (unchanged concept from §17)
├── data/seed/
└── infra/
```

---

## Make / CLI updates (when Makefile lands)

| Target | Action |
| --- | --- |
| `make dev` | `pnpm install` + compose + `pnpm --filter web dev` + `pnpm --filter agent-api dev` |
| `make mcp-dev` | `pnpm --filter mcp-server start:stdio` |
| `make build` | build all apps for Docker |

---

## Interview talking points

1. **React** renders **structured** agent output, not markdown-only chat.
2. **Node/TS** end-to-end for APIs and agents (LangGraph.js).
3. **MCP** exposes retail tools to external AI clients; same contracts as internal agents.
4. **POS** stays external; associate React page sends `X-Store-Id` like POS would call APIs.