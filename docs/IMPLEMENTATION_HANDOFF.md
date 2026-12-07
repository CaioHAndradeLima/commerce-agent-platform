# Implementation handoff prompt (copy everything below into a fresh LLM session)

---

You are implementing **commerce-agent-platform** — an interview/portfolio **omnichannel retail agentic AI** system. The repo is **spec-complete for planning**; **application code is mostly missing**. Your job is to implement per the specification **without inventing new architecture** unless the spec is silent.

## Repository

- **Path:** `commerce-agent-platform` (git clone from GitHub `CaioHAndradeLima/commerce-agent-platform` if needed)
- **Authoritative spec:** `docs/SPEC.md` (spec **v7**)
- **Also read:** `docs/testing.md`, `docs/frontend-mcp-and-stack.md`, `docs/makefile-and-cli.md` (if present), `.env.example`, `tests/eval/scenarios/_manifest.yaml`

## Mission

Build a **production-shaped** demo: multi-agent conversational AI on top of **mock retail systems** (catalog, IMS, OMS, customer), plus **search**, **recommendations**, **personalization**, **policy RAG**, **memory**, **HITL**, **LiteLLM governance**, **React UI**, **MCP server**, **Terraform/AWS** scaffold.

**Do not build:** real POS UI, payment processing, marketplace, full ecommerce checkout, ML recs model, Elasticsearch.

---

## Stack (fixed — do not substitute Python for app code)

| Layer | Tech |
| --- | --- |
| Monorepo | **pnpm workspaces** |
| Back-end services | **Node 20+, TypeScript, Fastify** |
| Agents | **LangGraph.js** + LangChain JS inside `apps/agent-api` |
| Schemas | **Zod** in `packages/schemas` (already started — extend for commerce types) |
| Front-end | **React 18, Vite, TypeScript**, TanStack Query — `apps/web` |
| MCP | `@modelcontextprotocol/sdk` — `apps/mcp-server` port **8030** |
| Vectors | **Qdrant** (docker, port 6333) |
| LLM routing | **LiteLLM** container port **4000** — agents **never** call OpenAI/Anthropic directly |
| Tests | **Vitest** — structure **already exists**; you must make it pass with real agent-api |
| IaC | Terraform under `infra/terraform/aws/` (partial — complete as needed) |

---

## Runtime (local Docker Compose)

Implement / complete `infra/local/docker-compose.yml` and `infra/docker/Dockerfile` (`ARG SERVICE`).

| Service | Port |
| --- | ---: |
| mock-catalog | 8001 |
| mock-ims | 8002 |
| mock-oms | 8003 |
| mock-customer | 8004 |
| search-service | 8010 |
| recs-service | 8011 |
| personalization-service | 8012 |
| rag-service | 8013 |
| qdrant | 6333 |
| litellm-gateway | 4000 |
| agent-api | 8020 |
| mcp-server | 8030 |
| web (React dev or nginx) | 3000 |

**Two retrieval systems (never merge):**

1. **search-service** — product SKU index (keyword + optional vectors)
2. **rag-service + Qdrant** — policy/SOP markdown from `data/seed/policies/`

---

## Seed data (create under `data/seed/`)

| File | Targets |
| --- | --- |
| `products.json` | ~100 SKUs |
| `product_relationships.json` | similar_to, cross_sell |
| `locations.json` | 5 stores + 1 DC |
| `inventory.json` | sku × location ATP |
| `customers.json` | **CUST-001**, **CUST-002**, **CUST-003** (`consent.personalization: false`) |
| `orders.json` | 10 orders: **4 web**, **3 pos**, **3 bopis** |
| `policies/*.md` | returns, shipping, bopis-sop, loyalty |

Use IDs from `packages/test-fixtures/src/seed-ids.ts` — **eval scenarios depend on these exact IDs**.

---

## Critical requirements (must all be demonstrable)

| ID | What |
| --- | --- |
| CR-1 | Conversational AI — sessions, multi-turn, workflows |
| CR-2 | Search API |
| CR-3 | Recs API (rule-based, in-stock filter) |
| CR-4 | Personalization context + consent |
| CR-5 | Mock IMS + holds (tiered) |
| CR-6 | Mock OMS + return request |
| CR-7 | POS = `channel: pos` orders + `X-Store-Id` headers (no POS app) |
| CR-8 | RAG service + ingest pipeline |
| CR-9 | Memory L0–L3 (see SPEC §10) |
| CR-10 | Named LangGraph workflows |
| CR-11 | LLM-as-judge eval (already scaffolded) |
| CR-12 | Versioned YAML agents, prompts, models (§17) |
| CR-13 | LiteLLM fallback, latency SLOs, cost budgets (§19) |
| CR-14 | MCP server — tool parity with agent catalog |
| CR-15 | React pages (§22) |

---

## agent-api (core)

### HTTP (implement exactly)

- `GET /v1/healthz`
- `POST /v1/sessions` — body: `role`, optional `workflow_id`, `agent_bundle_version`; headers: `X-Role`, `X-Customer-Id`, `X-Store-Id`
- `POST /v1/sessions/:id/messages` — returns `{ message, structured, tool_calls, citations, topic_shift_detected, personalization_applied, hitl_pending, usage }`
- `GET /v1/sessions/:id`
- `POST /v1/sessions/:id/approve` — HITL resume
- `GET /v1/sessions/:id/memory` (debug)
- `GET /v1/sessions/:id/usage` (cost audit)

### Workflows (LangGraph — fixed list)

`shopper_discovery`, `shopper_order_support`, `associate_stock_and_alternates`, `associate_bopis`, `return_request_with_hitl`

### Graph nodes (implement)

`topic_shift` → `supervisor` → worker agents (`shopping`, `inventory`, `orders`) → optional **`rag_refine` loop (max 3)** → `memory_compress` → `context_prune` → formatter

### Memory (SPEC §10)

- **L0:** LangGraph checkpoint (SQLite local, DocumentDB AWS later)
- **L1:** Session facts (24h TTL) — topic slice cleared on topic shift
- **L2:** Customer memory (90d, consent-gated)
- **L3:** Never cache IMS/OMS quantities — always tools

### Structured output (Zod between layers)

`SupervisorPlan`, `DiscoveryResult`, `StockResult`, `OrderAssistResult`, `PolicyAnswer`, `MemoryPatch`, `AssistantTurnPayload`, `TopicShiftDecision`, `RagGrader`, `UsageRecord`

NL text only for final user message; agents pass JSON in state.

### YAML config (`agents/config/`)

- `registry.yaml` — `bundle_version`, workflow → agent versions
- `agents/*.yaml` — versions → `prompt_ref`, `model_ref`, `tools`
- `prompts/<agent>/vN.yaml` — prompt bodies only
- `models.yaml` — profiles `fast`, `reasoning`, `economical` → LiteLLM groups

Loader in `packages/agent-config/`; factory builds LangGraph nodes.

### Tools

Shared catalog in `packages/tool-catalog` (harm tiers). HTTP clients in `packages/http-clients`. Tools call microservices only — not DB directly.

### LLM governance

`apps/agent-api/src/gateway/` → LiteLLM only. Per-session budget (`SESSION_MAX_COST_USD`), turn deadline 8s, max 6 LLM calls/turn. Structured nodes may only fallback to profiles with `structured_output: true`.

---

## React (`apps/web`)

| Route | Purpose |
| --- | --- |
| `/` | Persona picker |
| `/shop` | Shopper chat + product cards from `structured` |
| `/shop/orders` | Order help |
| `/associate` | Store ID + associate chat |
| `/associate/approve` | HITL UI |
| `/ops/sessions/:id` | Debug (optional) |

Demo auth: dropdown customer; associate store selector → headers on API calls.

---

## MCP (`apps/mcp-server`)

Expose tools: `search_products`, `get_product`, `get_availability`, `get_nearby_stock`, `get_order`, `list_customer_orders`, `retrieve_policies`, `recommend_similar`, `recommend_cross_sell`, `get_personalization_context`.

**No** `create_hold` / `create_return_request` without associate token. stdio + SSE transports.

---

## Pipelines (`packages/pipelines`)

- `rag-ingest` — policies → chunk → embed → Qdrant
- `catalog-search-index` — index into search-service
- `memory-gc` — TTL enforcement

Wire to `make` / `pnpm` scripts.

---

## Testing — **this is the definition of done**

**Already in repo:**

- `packages/eval`, `packages/schemas`, `tests/eval/scenarios/**/*.yaml` (13 release scenarios)
- `tests/eval/stub/run-all-scenarios.test.ts` uses **mock** agent — **replace with real agent-api** and update `tests/eval/stub/handlers.ts` only until real traces match; then stub tests should still pass against live or use recorded fixtures.

**Commands that must pass before claiming done:**

```bash
pnpm install
pnpm test                    # unit + scenario lint
pnpm test:eval:stub          # all scenarios deterministic + stub judge
# with stack + keys:
pnpm test:integration
EVAL_LIVE=1 pnpm test:eval:live
pnpm eval:all
```

**Rule:** Deterministic `then` assertions (tools, citations, HITL, personalization flags) are **hard gates**. LLM judge runs on `ground_truth` in each scenario YAML.

Do **not** weaken scenarios to make tests pass — fix the implementation.

---

## Implementation order (phases)

1. **pnpm monorepo** — scaffold `apps/*`, shared packages, docker compose, seed JSON, mock HTTP services + OpenAPI in `docs/openapi/`
2. **search, recs, personalization, rag-service**, Qdrant, `rag-ingest`
3. **agent-api** — gateway, YAML registry, workflows, memory, HITL, structured outputs
4. **web** + **mcp-server**
5. **Make eval stub → live green**; wire CI
6. **Terraform/ECS** polish if time

---

## DevOps

Scripts exist under `scripts/` (`local-up`, `aws-*`, `env-init`). Add/finish `Makefile` targets per `docs/makefile-and-cli.md`. User expects **minimal manual steps** — `make env` → `make local-up` → `make test`.

---

## Behavior rules for you (the implementing agent)

1. **Read `docs/SPEC.md` sections** before coding each subsystem (§5 contracts, §10–11, §17, §19, §21–22).
2. **Match eval scenario IDs** and seed IDs exactly.
3. **No hallucinated inventory/orders** — tools must back every fact.
4. **Cite policies** via `citation_id` from rag-service.
5. **CUST-003** must not get personalization boosts.
6. **HITL** before `create_hold` and `create_return_request`.
7. Keep changes **focused**; do not rewrite unrelated spec docs unless fixing drift.
8. When spec and code disagree, **update spec in a separate commit** or ask the user.

---

## Success criteria (acceptance)

- [ ] `docker compose up` brings full stack healthy
- [ ] React demos match §22 routes
- [ ] All 13 scenarios in `_manifest.yaml` pass `pnpm test:eval:stub` with **real** agent-api (not permanent mocks in handlers)
- [ ] Live judge passes smoke scenario with API keys
- [ ] MCP lists tools and `search_products` works via stdio
- [ ] `agent_bundle_version` returned on sessions
- [ ] README quickstart commands work

Start by listing what already exists in the repo vs missing, then execute **Phase 1** with tests green at each step.

---