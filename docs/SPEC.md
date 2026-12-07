# Commerce Agent Platform — build specification

Single source of truth for **what we create**, **how it connects**, and **what we do not build**.

**Status:** implemented — this is the original design spec (v7), kept as the detailed reference. The project overview is in the root [`README.md`](../README.md). Code comments that say `SPEC §N` point to sections of this file.

---

## 0. Glossary

| Term                  | Meaning in this project                                                                                                                                       |
|-----------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Client (retailer)** | The business that owns IMS, OMS, PIM, POS. They **experience** our work as product features (§12), not as this repo layout.                                   |
| **Mock**              | HTTP server we write; loads `data/seed/`.                                                                                                                     |
| **Service**           | Runnable HTTP app we write; OpenAPI in `docs/openapi/`.                                                                                                       |
| **Workflow**          | A **named LangGraph** definition (e.g. `shopper_discovery`) with fixed steps, checkpoints, and HITL gates — not a generic chat loop.                          |
| **Pipeline**          | **Offline/CI job** (ingest, index, evaluate) — no user waiting on the HTTP request path except when explicitly async (§8).                                    |
| **RAG**               | Retrieve **client policy/knowledge** chunks from a **vector store**; answers must return **citations**. Separate from product **search-service** (SKU index). |
| **Structured output** | JSON validated by **Zod** (TS) between layers; natural language is for the **final** user message only (§11).                                                 |
| **Memory tier**       | L0–L3 persistence model (§10); not the same as “LLM context window.”                                                                                          |
| **Topic shift**       | User changes goal (e.g. shopping → order status); triggers L1 topic reset + workflow rebind (§10.5).                                                          |
| **Context prune**     | Deterministic step that drops stale messages/tool bodies before the next LLM call (§10.6).                                                                    |
| **RAG loop**          | Up to 3 retrieve→grade→refine cycles **within one turn** for policy grounding (§10.7).                                                                        |
| **Agent bundle**      | Pinned set of agent + prompt + model versions loaded from YAML (§17).                                                                                         |
| **Model profile**     | Named routing group in `models.yaml` (e.g. `fast`, `reasoning`) — not a raw vendor string in each agent.                                                      |
| **Gateway**           | Self-hosted **LiteLLM** proxy — only path to providers; owns retries, fallback, latency routing, budgets (§19).                                               |
| **MCP**               | **Model Context Protocol** server exposing commerce **tools** to external AI clients (§21).                                                                   |
| **BFF**               | React `apps/web` talks REST/WebSocket to `agent-api`; does **not** call MCP in v1.                                                                            |

---

## 1. What we do **not** build

| Not building               | What we do instead                                                           |
|----------------------------|------------------------------------------------------------------------------|
| POS register UI            | `channel: "pos"` orders + associate headers (§5.4)                           |
| Real payment rails         | `payment_status` on OMS rows                                                 |
| Marketplace channel        | Omitted from v1 seed                                                         |
| Full ecommerce storefront  | **React demo app** only — chat + structured cards, not browse/checkout (§22) |
| ML-trained recs model (v1) | Rule-based `recs-service`; same API for future ML                            |
| Managed Elasticsearch      | Qdrant locally; Qdrant on ECS or OpenSearch Serverless on AWS (Terraform)    |

**We do build:** **React front-end**, **Node/TypeScript** back-end, **MCP server**, local Docker, **Terraform for AWS**,
RAG, memory, workflows, eval.

---

## 2. Runtime map — local (`infra/local`)

`docker compose -f infra/local/docker-compose.yml up` starts:

```text
                                    ┌─────────────────┐
                                    │  qdrant :6333   │  ← RAG vectors (policies + optional catalog snippets)
                                    └────────▲────────┘
                                             │
  Browser ──► web (React) :3000 ──► agent-api :8020 ──┼──► rag-service :8013
  MCP client ──► mcp-server :8030 ──(HTTP tools)──────┘
              │ LangGraph workflows          │         (retrieve + cite)
              │ + memory L0/L1/L2            │
              ▼                              │
     search :8010   recs :8011   personalization :8012
              │              │                    │
              └──────────────┴────────────────────┘
                              │
              mock-catalog :8001   mock-ims :8002   mock-oms :8003   mock-customer :8004

              agent-api ──► litellm-gateway :4000 ──► OpenAI / Anthropic (keys on gateway only)
```

|                   Process |     Port | LLM?       | Role                                                                         |
|--------------------------:|---------:|------------|------------------------------------------------------------------------------|
|            `mock-catalog` |     8001 | No         | PIM substitute                                                               |
|                `mock-ims` |     8002 | No         | Inventory management                                                         |
|                `mock-oms` |     8003 | No         | Order management                                                             |
|           `mock-customer` |     8004 | No         | Profile, loyalty, **consent**                                                |
|          `search-service` |     8010 | No         | **Product search** (keyword + optional vectors from catalog)                 |
|            `recs-service` |     8011 | No         | **Recommendations**                                                          |
| `personalization-service` |     8012 | No         | **Personalization context** (no LLM)                                         |
|         **`rag-service`** | **8013** | **No**     | **RAG retrieve** — embed query, search Qdrant, return chunks + `citation_id` |
|                **qdrant** |     6333 | No         | Vector DB (local)                                                            |
|           **`agent-api`** |     8020 | **Yes**    | Sessions, **workflows**, agents, memory, HITL, emits structured layers       |
|     **`litellm-gateway`** | **4000** | **Router** | **Fallback, latency routing, cost budgets** for all LLM calls (§19)          |
|                 **`web`** | **3000** | No         | **React** shopper + associate UI (§22)                                       |
|          **`mcp-server`** | **8030** | No         | **MCP** tool surface for external clients (§21)                              |

**RAG yes — two retrieval paths (do not merge):**

| Path                       | Service                | Corpus                                  | Used for                                   |
|----------------------------|------------------------|-----------------------------------------|--------------------------------------------|
| **Product discovery**      | `search-service`       | Product index (title, attrs, category)  | SKUs, filters, ranking                     |
| **Policy / knowledge RAG** | `rag-service` + Qdrant | `data/seed/policies/**`, associate SOPs | Returns, shipping, BOPIS rules, warranties |

---

## 3. Runtime map — AWS (Terraform)

**Directory:** `infra/terraform/aws/` (modules + `environments/dev`).

| AWS resource                                     | Purpose                                                                     | Local equivalent          |
|--------------------------------------------------|-----------------------------------------------------------------------------|---------------------------|
| **ECS Fargate** services                         | One task definition per app service + `agent-api`                           | docker compose services   |
| **ALB**                                          | HTTPS entry to `agent-api` (public); internal ALB for mocks in dev-only VPC | localhost:8020            |
| **Amazon DocumentDB**                            | **L1/L2 memory** + session metadata (§10)                                   | SQLite in `data/runtime/` |
| **Qdrant on ECS** *or* **OpenSearch Serverless** | RAG vector index                                                            | Qdrant container          |
| **Secrets Manager**                              | LLM keys, internal API keys                                                 | `.env`                    |
| **ECR**                                          | Container images                                                            | local build               |
| **CloudWatch**                                   | Logs + alarms                                                               | docker logs               |
| **S3**                                           | RAG source snapshot, eval reports, Terraform state bucket                   | `data/seed/`              |

**Not in AWS v1 Terraform:** full client IMS/OMS (remain mocks in same VPC for demo), Snowflake (optional read replica
module stub in `modules/` commented).

**Deploy flow:** `terraform apply` → CI builds images → push ECR → ECS rolling update. Documented in
`infra/terraform/aws/README.md` (to create in Phase 5).

---

## 4. Repository layout (pnpm monorepo — TypeScript)

Full narrative: `docs/frontend-mcp-and-stack.md`.

```text
commerce-agent-platform/
├── package.json / pnpm-workspace.yaml
├── apps/
│   ├── web/                           # React + Vite (§22)
│   ├── agent-api/                     # Fastify + LangGraph.js, port 8020
│   ├── mcp-server/                    # MCP tools, port 8030 (§21)
│   ├── mock-catalog … rag-service/    # Fastify microservices (ports §2)
├── packages/
│   ├── schemas/                       # Zod — structured output (§11)
│   ├── tool-catalog/                  # tool names + harm tiers (agents + MCP)
│   ├── http-clients/
│   ├── agent-config/                  # load §17 YAML
│   ├── pipelines/                     # rag-ingest, memory-gc (§8)
│   └── eval/                          # LLM-as-judge (§9)
├── agents/config/                     # versioned YAML agents, prompts, models (§17)
├── data/seed/
├── docs/ … infra/ …
└── apps/agent-api/src/agents/         # workflows, nodes, gateway client
```

**Stack:** Node 20+, TypeScript, Fastify, **LangGraph.js**, Zod, React 18, Vite, LiteLLM (container), Qdrant.

---

## 5. Service contracts (summary)

Full paths stay as in spec v2 for mocks/search/recs/personalization; **add:**

### 5.1 `rag-service` (policy RAG — required)

| Method | Path           | Behavior                                                                                                                     |
|--------|----------------|------------------------------------------------------------------------------------------------------------------------------|
| POST   | `/v1/retrieve` | Body: `{ "query", "top_k", "filters": { "doc_type" } }` → `{ "chunks": [{ "citation_id", "text", "source_uri", "score" }] }` |
| GET    | `/v1/health`   | Includes `index_version` (bumped by ingest pipeline)                                                                         |

- Embeddings: local model in dev (e.g. fastembed); same interface in AWS.
- **Does not** call LLM. **Agents** call this via tool `retrieve_policies` and must pass `citation_id`s into structured
  output (§11).

### 5.2 `agent-api` — workflows (pipeline management at runtime)

| Method | Path                         | Behavior                                                                                   |
|--------|------------------------------|--------------------------------------------------------------------------------------------|
| POST   | `/v1/sessions`               | Creates session + binds `workflow_id` (optional; default from role)                        |
| POST   | `/v1/workflows`              | Body: `{ "workflow_id", "input": { ... structured } }` → starts graph with **typed input** |
| POST   | `/v1/sessions/{id}/messages` | User text → active workflow turn                                                           |
| GET    | `/v1/sessions/{id}`          | Transcript + **structured state** + pending HITL                                           |
| POST   | `/v1/sessions/{id}/approve`  | HITL resume                                                                                |

**Named workflows we will implement (fixed list):**

| `workflow_id`                    | Role      | Steps (high level)                                                           |
|----------------------------------|-----------|------------------------------------------------------------------------------|
| `shopper_discovery`              | shopper   | personalize → search → IMS availability → **DiscoveryResult** → NL reply     |
| `shopper_order_support`          | shopper   | resolve order id → OMS → optional **RAG** for policy → **OrderAssistResult** |
| `associate_stock_and_alternates` | associate | IMS → recs if OOS → **StockResult**                                          |
| `associate_bopis`                | associate | OMS lookup → **BopisResult**                                                 |
| `return_request_with_hitl`       | both      | OMS read → RAG eligibility → structured proposal → HITL → OMS write          |

Each workflow is a **LangGraph** `StateGraph` with checkpointing (L0 memory).

**Agent definitions are not hard-coded in Python** — see **§17**. Workflows only reference logical names (`shopping`,
`inventory`, `orders`, `supervisor`); versions come from `registry.yaml`.

**Session pinning (reproducibility):**

| Field                  | Set on                            | Purpose                                                                 |
|------------------------|-----------------------------------|-------------------------------------------------------------------------|
| `agent_bundle_version` | `POST /v1/sessions` optional body | Pins entire config bundle; default = `registry.yaml` → `bundle_version` |
| Returned in            | `GET /v1/sessions/{id}`           | Audit + eval scenarios reference exact bundle                           |

### 5.3 POS

Unchanged: no POS app; `channel: "pos"` + `X-Store-Id` + `docs/pos-integration.md`.

---

## 6. Seed data

Same targets as spec v2 (`products`, `inventory`, 10 orders with 3 pos / 3 bopis, `CUST-003` opt-out).

**RAG corpus (required):** at minimum files under `data/seed/policies/`:

| File                     | `doc_type` | Used in demos           |
|--------------------------|------------|-------------------------|
| `returns.md`             | `policy`   | Return request workflow |
| `shipping.md`            | `policy`   | Discovery fulfillment   |
| `bopis-associate-sop.md` | `sop`      | Associate BOPIS         |
| `loyalty.md`             | `policy`   | Tier benefits wording   |

---

## 7. Critical requirements → deliverables

| ID                     | Deliverable                                                                          |
|------------------------|--------------------------------------------------------------------------------------|
| CR-1 Conversational AI | `agent-api` + workflows + sessions                                                   |
| CR-2 Search            | `search-service`                                                                     |
| CR-3 Recs              | `recs-service`                                                                       |
| CR-4 Personalization   | `personalization-service` + consent tests                                            |
| CR-5 IMS               | `mock-ims`                                                                           |
| CR-6 OMS               | `mock-oms`                                                                           |
| CR-7 POS               | seed + headers + doc                                                                 |
| **CR-8 RAG**           | `rag-service` + Qdrant + `pipelines/rag_ingest.py`                                   |
| **CR-9 Memory**        | §10 implementation + `memory_gc` pipeline                                            |
| **CR-10 Workflows**    | `agents/workflows/*` + `/v1/workflows`                                               |
| **CR-11 Eval**         | `eval/judge.py` + `tests/evals/` + `eval.yml`                                        |
| **CR-12 Config**       | Versioned YAML agents + prompts + models (§17) + `tests/unit/test_agent_registry.py` |
| **CR-13 Governance**   | LiteLLM gateway + `agents/gateway/*` — fallback, latency SLOs, cost limits (§19)     |
| **CR-14 MCP**          | `apps/mcp-server` + tool parity with agents + `docs/mcp/` (§21)                      |
| **CR-15 Front-end**    | `apps/web` React routes §22 — structured UI, HITL, associate context                 |

---

## 8. Workflow & pipeline management

Two meanings — **both** implemented:

### 8.1 Runtime workflows (LangGraph)

- **Definition:** code in `agents/workflows/<workflow_id>.py`, registered in `agents/workflows/registry.py`.
- **State:** `CommerceGraphState` holds `messages`, `structured` (latest Pydantic objects per agent), `memory_refs`,
  `workflow_id`, `step`, `hitl_pending`.
- **Checkpointing:** LangGraph checkpointer → L0 store (SQLite local, DocumentDB metadata + blob in AWS).
- **Versioning:** `workflow_id` + `workflow_version` in session; breaking schema changes bump version.

### 8.2 Offline pipelines (batch jobs)

| Pipeline                   | Trigger                                    | Input                          | Output                                                             |
|----------------------------|--------------------------------------------|--------------------------------|--------------------------------------------------------------------|
| **`rag_ingest`**           | `make rag-ingest` / CI after policy change | `data/seed/policies/**`        | Qdrant collection `policies_v1`, manifest `data/rag/manifest.json` |
| **`catalog_search_index`** | compose startup or `make index-catalog`    | `mock-catalog` API             | `search-service` index + optional vectors                          |
| **`memory_gc`**            | cron / daily in AWS EventBridge            | DocumentDB/SQLite              | purge expired L1/L2 per TTL                                        |
| **`run_eval`**             | `eval.yml` / manual                        | `tests/evals/scenarios/*.yaml` | JUnit/HTML report in S3 or `reports/`                              |

**CI pipeline (`ci.yml`):** lint → unit tests (no LLM) → integration (services up) → schema drift check (`schemas/` vs
OpenAPI).

**Eval pipeline (`eval.yml`):** spin stack → `python -m eval.run_eval --all` → judge scores must be ≥ thresholds on
golden scenarios.

---

## 9. Testing — BDD scenarios + LLM-as-judge

**Full spec:** [`docs/testing.md`](docs/testing.md) (pyramid, commands, CR coverage matrix).

| Layer              | Where                                                      | PR CI                                   |
|--------------------|------------------------------------------------------------|-----------------------------------------|
| **Unit**           | `tests/unit/`, `packages/**/*.test.ts`                     | `pnpm test:unit`                        |
| **Integration**    | `tests/integration/`                                       | after `local-up`                        |
| **BDD scenarios**  | `tests/eval/scenarios/**/*.yaml` — **given / when / then** | `pnpm test:scenarios:lint`              |
| **Gherkin mirror** | `tests/eval/features/**/*.feature`                         | human-readable; YAML is source of truth |
| **Stub eval**      | `tests/eval/stub/` mock agent + stub judge                 | `pnpm test:eval:stub`                   |
| **Live eval**      | `tests/eval/live/` + `pnpm eval:all`                       | `eval.yml` + `OPENAI_API_KEY`           |

**Example scenario (abbreviated):**

```yaml
id: shopper.discovery.pickup
given:
  role: shopper
  workflow_id: shopper_discovery
  agent_bundle_version: "2025.12.04.1"
when:
  - user: "Waterproof jacket, pickup near me today?"
then:
  deterministic:
    must_call_tools: [ search_products, get_availability ]
    must_include_citation_prefix: POL-
  judge:
    min_overall: 4
    ground_truth:
      narrative: "ATP must come from IMS, not invented."
```

**13 release-gate scenarios** — see `tests/eval/scenarios/_manifest.yaml`.

---

## 10. Memory management (complex — required)

Memory is **layered**. **IMS/OMS remain source of truth** — memory stores **conversation-derived** facts, not stock
counts.

```text
┌──────────────────────────────────────────────────────────────────┐
│ L3 — System of record (NOT agent memory)                          │
│   mock-ims, mock-oms, mock-catalog — always re-fetched on need    │
└──────────────────────────────────────────────────────────────────┘
                              ▲ tools refresh
┌──────────────────────────────────────────────────────────────────┐
│ L2 — Customer memory (durable, consent-gated)                     │
│   summarised preferences, last discussed categories, open issues  │
│   Store: DocumentDB (AWS) / SQLite table `customer_memory` (local) │
│   TTL: 90d default; wiped if consent.personalization = false      │
└──────────────────────────────────────────────────────────────────┘
                              ▲ MemoryPatch from compressor node
┌──────────────────────────────────────────────────────────────────┐
│ L1 — Session facts (structured, short TTL)                        │
│   active_order_id, active_sku, fulfillment_preference, slots      │
│   Store: same DB as L2; TTL: 24h after last message               │
└──────────────────────────────────────────────────────────────────┘
                              ▲ extracted each turn (structured LLM)
┌──────────────────────────────────────────────────────────────────┐
│ L0 — Workflow checkpoint (LangGraph)                              │
│   full graph state, messages, HITL interrupts                       │
│   Store: SQLite checkpoints (local) / DocumentDB (AWS)            │
│   TTL: 7d sessions                                                  │
└──────────────────────────────────────────────────────────────────┘
```

### 10.1 Operations (how memory changes)

| Event                 | Action                                                                                                             |
|-----------------------|--------------------------------------------------------------------------------------------------------------------|
| User message          | Load L0 checkpoint + hydrate L1/L2 keys for `customer_id` (if allowed)                                             |
| After each agent node | Append to L0; merge **structured** outputs into L1 (`SessionFacts`)                                                |
| End of turn           | **`memory_compress` node** → LLM produces `MemoryPatch` (structured) → apply to L1/L2 if `personalization_allowed` |
| Session end           | Schedule L1 expiry; L2 persists per TTL rules                                                                      |
| `memory_gc` pipeline  | Delete expired rows; audit log counts                                                                              |

### 10.2 What we do **not** store in memory

- Full product catalog, inventory quantities, or order payloads (only **IDs/pointers** in L1).
- Raw payment data.
- Chat without retention policy on AWS (configurable disable L2 for demo).

### 10.3 APIs (agent-internal + debug)

| Method | Path                        | Purpose                                 |
|--------|-----------------------------|-----------------------------------------|
| GET    | `/v1/sessions/{id}/memory`  | Debug: L1 facts + L2 summary (redacted) |
| DELETE | `/v1/customers/{id}/memory` | GDPR-style sim; clears L2               |

### 10.4 Memory loop (per conversation turn)

**Not** “write everything to the LLM forever.” Each turn runs a **fixed memory loop** inside LangGraph:

```text
START turn
  │
  ├─► READ  L2 (if customer + consent) + L1 + active_topic from state
  │
  ├─► PLAN   supervisor uses structured state first; raw chat is secondary
  │
  ├─► ACT    agents + tools (L3 refresh via tools, not recalled stock from L1)
  │
  ├─► PATCH  memory_compress → MemoryPatch (structured)
  │         apply:
  │           L1 always (session facts, topic snapshot)
  │           L2 only if personalization_allowed AND patch.type ∈ {preference, ongoing_issue}
  │
  ├─► PRUNE  context_prune node (§10.6) — trim what enters the *next* model call
  │
END turn → checkpoint L0
```

| Loop step   | Max LLM calls                                        | Failure mode                                                                 |
|-------------|------------------------------------------------------|------------------------------------------------------------------------------|
| READ → PLAN | 1 (`SupervisorPlan` + optional `TopicShiftDecision`) | If topic shift → reset L1 **topic slice** (§10.5), keep L2                   |
| PATCH       | 1 (`MemoryPatch`)                                    | If invalid schema → discard patch, keep L1 from structured tool results only |
| PRUNE       | 0 (deterministic + optional 1 cheap classifier)      | Fall back to last-K messages + full `SessionFacts`                           |

**L1 fields tied to topic (cleared on subject change):** `active_order_id`, `active_sku`, `active_intent`,
`pending_hitl`, last RAG `citation_ids` for *this* thread of discussion — **not** cleared: `customer_id`, `role`,
`store_id`.

**L2 fields (survive topic change):** preferred categories, sizing notes, loyalty tier mention, long-running “open
issue” until resolved in OMS.

---

### 10.5 Subject change detection (topic shift)

**Goal:** Know when the user **changed subject** so we do not keep forcing the old workflow, old SKUs, or old policy
context.

**Implementation:** `topic_shift` node runs **after** every user message, **before** supervisor routing. Output is
always structured **`TopicShiftDecision`** (`schemas/context.py`):

| Field            | Type   | Meaning                                      |
|------------------|--------|----------------------------------------------|
| `shift_detected` | bool   | True = new topic or new goal                 |
| `confidence`     | float  | 0–1                                          |
| `previous_topic` | string | From L1 `active_intent`                      |
| `new_topic`      | string | Normalized label (see enum below)            |
| `action`         | enum   | `continue` \| `switch_workflow` \| `clarify` |

**`new_topic` enum (v1):** `product_discovery`, `order_status`, `returns_policy`, `stock_availability`, `bopis_pickup`,
`loyalty`, `smalltalk`, `unknown`.

**Signals (combined — no single signal is enough):**

| Signal                      | How                                                                       | Weight |
|-----------------------------|---------------------------------------------------------------------------|--------|
| **Workflow mismatch**       | Embeddings or keyword: user message vs. current `workflow_id` description | High   |
| **Entity swap**             | New order ID / SKU / product category with no anaphora (“that one”)       | High   |
| **Intent classifier**       | Small structured LLM call: `TopicShiftDecision` only                      | Medium |
| **Low referential overlap** | Current message has no overlap with L1 `active_*` entities                | Medium |

**Rules (deterministic overrides):**

1. If user sends **explicit order id** different from L1 `active_order_id` → `shift_detected=true`,
   `action=switch_workflow` (likely `shopper_order_support`).
2. If user says “actually / never mind / different question” → `shift_detected=true`.
3. If `confidence < 0.6` and signals disagree → `action=clarify` (one short question), **do not** prune aggressively
   yet.
4. If `shift_detected=true` → run **topic_reset** on L1 topic slice (§10.4); optionally **rebind** `workflow_id` via
   supervisor.

**Eval:** scenarios in `tests/evals/scenarios/topic_shift_*.yaml` — e.g. discovery → “where is order ORD-1002?” must
trigger shift and OMS tools, not prior SKU context.

---

### 10.6 Context strategy — what goes into the model (and what we drop)

**Principle:** The model sees **(A) a small structured bundle** + **(B) a pruned message list** — never full tool JSON
history, never full RAG chunks from prior turns.

#### What always stays in context (compact)

| Source                                   | Contents                                        | Approx budget        |
|------------------------------------------|-------------------------------------------------|----------------------|
| **System**                               | Role, channel, store_id, harm-tier reminder     | fixed                |
| **`SessionFacts` (L1)**                  | JSON ≤ 2 KB                                     | structured           |
| **`CustomerMemorySummary` (L2)**         | ≤ 500 tokens text if consent                    | summarized           |
| **Active workflow**                      | `workflow_id`, step, pending HITL               | structured           |
| **`SupervisorPlan` / last agent result** | Latest `DiscoveryResult` etc., not full history | structured, 1 object |

#### What is removed or compressed

| Noise                        | Strategy                                                                                                                      |
|------------------------------|-------------------------------------------------------------------------------------------------------------------------------|
| Old user/assistant chit-chat | **Sliding window:** keep last **K=6** messages (3 turns) after topic shift; **K=10** if no shift                              |
| Prior tool raw responses     | Replace with **structured** agent outputs already in state; drop raw from `messages`                                          |
| Old RAG chunks               | Keep only **`citation_id` list** in L1 for audit; **do not** re-inject full chunk text next turn unless user asks same policy |
| Superseded SKUs / orders     | Cleared from L1 on topic shift                                                                                                |
| Duplicate personalization    | Single `PersonalizationContext` object per turn, fetched fresh                                                                |

#### `context_prune` node (runs every turn, deterministic)

```python
# Pseudocode — implemented in agents/nodes/context_prune.py
def context_prune(state):
    messages = state["messages"]
    if state["topic_shift"].shift_detected:
        messages = keep_last_k(messages, k=2)  # optional: system summary of prior topic one line
        state["l1"] = clear_topic_slice(state["l1"])
    else:
        messages = keep_last_k(messages, k=10)
    messages = strip_tool_message_bodies(messages)  # keep tool name + result summary id
    state["messages"] = messages
    state["prompt_context"] = build_prompt_bundle(l1, l2, last_structured, workflow)
    return state
```

**Optional turn summary:** If pruned history &gt; K and no shift, one **cheap** LLM call produces `TurnSummary` (≤ 3
sentences) stored in L0 only — **not** L2 unless user preference (`MemoryPatch`).

#### RAG-specific context rule

- **Within a single turn:** RAG loop may fetch multiple chunk sets (§10.7); only **`PolicyAnswer`** (bullets + citation
  ids) passes to the formatter and the **next** node.
- **Across turns:** Do not append prior policy chunk text; re-retrieve if the new message is policy-related (cheap) or
  rely on `PolicyAnswer` in structured state if same `active_intent=returns_policy`.

---

### 10.7 RAG loop (iterative retrieval within one turn)

**When:** Orders/shopping agents need policy grounding (`retrieve_policies`) and first retrieval is thin or off-topic.

**Graph:** sub-loop `rag_refine` (max **3 iterations** — hard cap in code).

```text
┌─────────────────────────────────────────┐
│ 1. Build RagQuery from structured state   │  query text + doc_type filter from intent
└──────────────────┬──────────────────────┘
                   ▼
┌─────────────────────────────────────────┐
│ 2. POST rag-service /v1/retrieve          │
└──────────────────┬──────────────────────┘
                   ▼
┌─────────────────────────────────────────┐
│ 3. RagGrader (structured, no NL)          │  sufficient?, missing_aspect?, refined_query?
└──────────────────┬──────────────────────┘
                   │
         sufficient │ yes ──► PolicyAnswer + exit loop
                   │
                   no & iter < 3 ──► refine query ──► back to 2
                   │
         no & iter = 3 ──► PolicyAnswer partial + flag needs_human_or_generic_safe_reply
```

**`RagGrader` output (`schemas/rag.py`):**

| Field              | Purpose                                                         |
|--------------------|-----------------------------------------------------------------|
| `sufficient`       | Chunks answer the user’s policy question for this order context |
| `missing_aspect`   | e.g. `time_window`, `final_sale`, `bopis_exception`             |
| `refined_query`    | Next retrieval query; empty if sufficient                       |
| `supported_claims` | List of claim → `citation_id` (feeds judge groundedness)        |

**Does not loop:** product `search-service` in v1 (single call + optional widen filters). If recall is poor, supervisor
may **switch workflow** to discovery, not RAG loop.

**Tests:** `tests/unit/test_rag_loop.py` — stub retriever returns 2 stages; assert max 3 calls; assert
`PolicyAnswer.citations` non-empty on success path.

---

### 10.8 How loops connect (one diagram)

```text
User message
     │
     ▼
topic_shift ──► TopicShiftDecision ──► maybe reset L1 topic slice / switch workflow
     │
     ▼
supervisor ──► worker agent ──► tools (L3)
     │                │
     │                └──► rag_refine loop (0–3) when policy tool invoked
     ▼
memory_compress ──► MemoryPatch ──► L1 / L2
     │
     ▼
context_prune ──► prompt_context + trimmed messages ──► formatter ──► AssistantTurn
     │
     ▼
checkpoint L0
```

---

## 11. Structured output between layers

**Rule:** Agents pass **Pydantic models** in graph state and to tools where possible. Free-form text is only
`UserMessage` and final `AssistantReply.message`.

### 11.1 Layer diagram

```text
User (natural language)
        │
        ▼
┌───────────────────┐
│ SupervisorPlan    │  intent, workflow_step, next_node (structured)
└─────────┬─────────┘
          ▼
┌───────────────────┐
│ AgentStepResult   │  e.g. DiscoveryResult { sku_candidates[], fulfillment_options[] }
└─────────┬─────────┘
          ▼
┌───────────────────┐
│ ToolRequest/      │  typed args to HTTP services (SearchRequest, AvailabilityQuery)
│ ToolResponse      │
└─────────┬─────────┘
          ▼
┌───────────────────┐
│ PolicyAnswer      │  { answer_bullets[], citations[] }  ← RAG chunks as citation_id
└─────────┬─────────┘
          ▼
┌───────────────────┐
│ AssistantTurn     │  { message: str, structured: AssistantTurnPayload, audit_id }
└───────────────────┘
          ▼
Client UI / API consumer (may render structured cards from payload)
```

### 11.2 Models we will create (`schemas/`)

| Model                  | Producer                                  | Consumer                                   |
|------------------------|-------------------------------------------|--------------------------------------------|
| `SupervisorPlan`       | supervisor node                           | worker agents                              |
| `DiscoveryResult`      | shopping agent                            | supervisor, NL formatter, L1 memory        |
| `StockResult`          | inventory agent                           | associate formatter                        |
| `OrderAssistResult`    | orders agent                              | shopper formatter                          |
| `PolicyAnswer`         | orders/shopping after `retrieve_policies` | judge (groundedness), NL formatter         |
| `MemoryPatch`          | memory_compress node                      | memory store L1/L2                         |
| `AssistantTurnPayload` | final formatter node                      | API response JSON                          |
| `JudgeVerdict`         | eval judge                                | CI                                         |
| `TopicShiftDecision`   | `topic_shift` node                        | supervisor, `context_prune`, L1 reset      |
| `RagGrader`            | `rag_refine` loop                         | next retrieval query or `PolicyAnswer`     |
| `PromptBundle`         | `context_prune`                           | all LLM nodes (structured context package) |

**Enforcement:**

- LangChain/LangGraph **with_structured_output** or tool-forcing on critical nodes.
- `tests/unit/test_schema_roundtrip.py` — every model serializes/deserializes.
- OpenAPI response schemas for `agent-api` include `structured` field (not only `message`).

---

## 12. AI features — **client perspective**

What the **retailer** ships to customers and associates (marketing + product language):

### 12.1 Shopper-facing (digital)

| Client-facing feature                 | What the user experiences                                       | AI / tech underneath                        |
|---------------------------------------|-----------------------------------------------------------------|---------------------------------------------|
| **Conversational shopping assistant** | Chat: describe needs, refine, get product options               | `shopper_discovery` workflow, search + recs |
| **Smart pickup & delivery guidance**  | “Available for pickup today at Store X” with real stock         | IMS tools + structured `DiscoveryResult`    |
| **Personalized ranking**              | Results boosted to home store and tier benefits (when opted in) | personalization-service + search/recs       |
| **Order concierge**                   | Natural language order status and next steps                    | OMS tools + `shopper_order_support`         |
| **Policy-aware support**              | Return/shipping answers with **official policy citations**      | **RAG** + `PolicyAnswer`                    |
| **Safe return initiation**            | Agent prepares return request; customer confirms                | HITL + OMS `return-requests`                |

### 12.2 Associate-facing (store / POS-adjacent)

| Client-facing feature    | Experience                                         | Tech                                      |
|--------------------------|----------------------------------------------------|-------------------------------------------|
| **Associate copilot**    | Hands-free stock, alternates, customer history     | `associate_stock_and_alternates`, headers |
| **Endless-aisle helper** | Find DC/other-store stock, place hold              | IMS holds (HITL)                          |
| **BOPIS desk assistant** | Pickup status, SOP steps from knowledge base       | OMS + **RAG** SOPs                        |
| **Customer 360 summary** | Spoken summary of loyalty + recent orders (scoped) | L1 + OMS + personalization                |

### 12.3 Retailer / ops (platform buyer view)

| Capability                       | Client value                                                |
|----------------------------------|-------------------------------------------------------------|
| **Auditable AI**                 | Every turn: tools called, citations, harm-tier actions      |
| **Workflow templates**           | Repeatable flows (returns, BOPIS) not one-off prompts       |
| **Quality gates**                | LLM-as-judge in CI before prompt/model changes ship         |
| **Cost & latency governance**    | Per-session caps, profile routing, provider fallbacks (§19) |
| **Deploy parity**                | Local demo = same containers as AWS ECS                     |
| **Consent-safe personalization** | Memory L2 + personalization disabled per customer           |

---

## 13. Implementation phases

### Phase 1 — Mocks + schemas

- Mocks, seed, shared `schemas/`, OpenAPI.
- **Done:** pytest unit mocks; schemas export.

### Phase 2 — Search, recs, personalization, **RAG**

- `search-service`, `recs-service`, `personalization-service`, **`rag-service`**, Qdrant, **`pipelines/rag_ingest.py`**.
- **Done:** retrieve returns citations; ingest idempotent.

### Phase 3 — Memory + workflows + structured agents + YAML registry

- L0–L2 stores, control/RAG loops, five workflows, **`agents/config/**`**, `registry.py`, `factory.py`.
- **Done:** session shows `structured` + `agent_bundle_version`; topic-shift + registry validation tests pass; add agent
  in YAML only (no graph code change for tool/prompt/model swap).

### Phase 4 — Eval + CI pipelines

- `eval/judge.py`, scenarios, `ci.yml`, `eval.yml`.
- **Done:** stub tests in PR; judge on main with 2 scenarios.

### Phase 5 — Terraform AWS

- `infra/terraform/aws` deploys ECS + DocumentDB + Qdrant/OS + secrets.
- **Done:** `terraform apply` runs agent-api against AWS memory + RAG; README runbook.

### Phase 6 — Interview package

- `docs/demo-script.md` covering RAG citations, memory, one AWS slide (architecture).

---

## 14. Example flow (RAG + structured + memory)

**Shopper:** “Can I return the boots I bought last week?”

1. `shopper_order_support` workflow starts; L1 loaded (empty).
2. Orders agent → structured `OrderAssistResult` with `order_id` from tool (OMS).
3. `retrieve_policies` → `rag-service` → `PolicyAnswer` with `citations: ["POL-returns#section-2"]`.
4. `memory_compress` → `MemoryPatch` sets L1 `active_order_id`, L2 summary “asked about returns on ORD-…”.
5. API returns `AssistantTurn` with NL + `structured.policy` for UI + citation IDs for judge.

---

## 17. Dynamic agents, prompts, and models (YAML)

**Goal:** Add or change specialized agents (tools, instructions, model tier) by editing YAML — **not** by rewriting
workflow Python. Prompts and models are **versioned separately** so you can bump a prompt without cloning an agent
definition.

**Does model definition in YAML make sense?** **Yes**, with one rule: agents reference **`model_ref`** (a profile in
`models.yaml`), not scattered `gpt-4o` strings. Profiles map to real endpoints via env / LiteLLM / gateway (§17.3).
Optional per-version **`model_override`** for A/B eval only.

---

### 17.1 Files and responsibilities

| File                     | Owns                                                                                                     |
|--------------------------|----------------------------------------------------------------------------------------------------------|
| `registry.yaml`          | **`bundle_version`** (deploy pin), default profile set, **which agent version each workflow uses**       |
| `agents/<name>.yaml`     | Logical agent (`shopping`, …): list of **versions**, each pointing to `prompt_ref`, `model_ref`, `tools` |
| `prompts/<name>/vN.yaml` | **Prompt body only** + metadata (`prompt_version`, `locale`, `changelog`)                                |
| `models.yaml`            | **Model profiles** (tiers): temperature, max_tokens, `structured_output: true`, gateway route id         |

**Rule:** Prompt text lives **only** under `prompts/`. Agent YAML never contains inline multi-line prompts (avoids
duplicate unversioned copies).

---

### 17.2 Example `registry.yaml`

```yaml
apiVersion: commerce.agents/v1
bundle_version: "2025.12.04.1"          # surfaced on session + eval reports

defaults:
  model_profile_set: default              # key in models.yaml
  agent_versions: # default pin per logical agent
    supervisor: "1"
    shopping: "2"
    inventory: "1"
    orders: "1"

workflows:
  shopper_discovery:
    graph: shopper_discovery              # python module in agents/workflows/
    agents: # overrides only when needed
      shopping: "2"
  associate_stock_and_alternates:
    graph: associate_stock_and_alternates
    agents:
      inventory: "1"
```

---

### 17.3 Example `models.yaml`

```yaml
apiVersion: commerce.models/v1
profile_sets:
  default:
    fast:
      route: fast                         # LiteLLM model_name group (litellm.config.yaml)
      temperature: 0.2
      max_tokens: 1024
      timeout_ms: 15000
      structured_output: true
      fallback_profile: economical        # only if gateway + allow_degrade (§19.2)
      cost_class: low                       # telemetry bucket
    reasoning:
      route: reasoning
      temperature: 0.3
      max_tokens: 4096
      timeout_ms: 45000
      structured_output: true
      fallback_profile: fast                # structured-capable fast only
      cost_class: high
    economical:
      route: fast-openai                    # OpenAI-only cheap path when no Anthropic key
      temperature: 0.1
      max_tokens: 512
      timeout_ms: 10000
      structured_output: false
      fallback_profile: null
      cost_class: low
```

**Production pattern:** `route` = **LiteLLM `model_name` group**, not a raw vendor id in agent code. Provider mapping
lives in **`litellm.config.yaml`**. App holds only `LITELLM_API_KEY`; provider keys are on the gateway container.

---

### 17.4 Example `agents/shopping.yaml`

```yaml
apiVersion: commerce.agents/v1
agent: shopping
description: Product discovery, search tools, recs — not OMS writes
versions:
  "1":
    prompt_ref: shopping@v1
    model_ref: fast
    tools:
      - search_products
      - get_product
      - recommend_similar
      - recommend_cross_sell
      - get_personalization_context
  "2":
    prompt_ref: shopping@v2
    model_ref: reasoning
    tools:
      - search_products
      - get_product
      - recommend_similar
      - recommend_cross_sell
      - get_personalization_context
      - get_availability              # v2 allowed to peek ATP for top SKU
active_version: "2"                    # default if registry does not override
```

---

### 17.5 Example `prompts/shopping/v2.yaml`

```yaml
apiVersion: commerce.prompts/v1
prompt_id: shopping
prompt_version: "2"
locale: en-US
changelog: "Require citing search result sku_id in structured DiscoveryResult"
system: |
  You are the Shopping agent for an omnichannel retailer.
  Use tools for all product facts. Never invent SKUs, prices, or stock.
  Output structured DiscoveryResult when asked to finalize options.
variables: # injected at runtime from PromptBundle (§10.6)
  - name: channel
  - name: personalization_allowed
  - name: preferred_store_id
```

Runtime: `factory.py` loads `system`, substitutes `variables` from `PromptBundle`, sets as system message for that agent
node.

---

### 17.6 Loading and validation (code we will write)

| Module                    | Behavior                                                                                                              |
|---------------------------|-----------------------------------------------------------------------------------------------------------------------|
| `agents/registry.py`      | Parse YAML → Pydantic `AgentRegistry`, `PromptDocument`, `ModelCatalog`; **`@lru_cache`** by `bundle_version` + mtime |
| `agents/factory.py`       | `build_agent_node("shopping", version="2")` → LangGraph node with tools from `tools/catalog.py`                       |
| `agents/tools/catalog.py` | Canonical tool list + harm tiers; registry **fails fast** on unknown tool names                                       |

**Startup validation (fail deploy if):**

1. Every `prompt_ref` resolves to an existing file (`shopping@v2` → `prompts/shopping/v2.yaml`).
2. Every `model_ref` exists in active `profile_sets` entry.
3. Every workflow agent version exists under `agents/<name>.yaml`.
4. `structured_output: true` profiles used for: `supervisor`, `topic_shift`, `memory_compress`, `rag_refine` grader
   nodes.

**CI:** `tests/unit/test_agent_registry.py` — load bundle, snapshot hash of `bundle_version`, validate no drift without
version bump.

---

### 17.7 What stays in TypeScript code (not YAML)

| Stays in code                                                      | Why                                      |
|--------------------------------------------------------------------|------------------------------------------|
| Workflow **graph topology** (edges, HITL interrupts, RAG loop)     | Safety and traceability                  |
| Tool **implementations** (HTTP clients in `packages/http-clients`) | Engineering contracts                    |
| Node logic for `context_prune`, `topic_shift`                      | Deterministic + tested                   |
| Prompt **variable names**                                          | Must match `PromptBundle` fields in code |
| MCP tool adapters                                                  | Thin wrappers over same HTTP clients     |

**Adding a new specialized agent (checklist):**

1. Add tools to `tools/catalog.py` (if new).
2. Add `agents/<new>.yaml` + `prompts/<new>/v1.yaml`.
3. Register version in `registry.yaml` and wire into a workflow’s `agents:` map.
4. Add one edge in the workflow Python file to call the new node name.
5. Bump `bundle_version`.

---

### 17.8 Versioning policy

| Artifact         | Version field                       | When to bump                                                       |
|------------------|-------------------------------------|--------------------------------------------------------------------|
| Whole deploy pin | `bundle_version` in `registry.yaml` | Any prompt/model/agent/tool list change shipped to prod            |
| Agent behavior   | `versions."N"` in `agents/*.yaml`   | New tools or different `model_ref`                                 |
| Prompt text only | `prompt_version` in `prompts/**`    | Instruction change; may stay on same agent version if refs updated |
| Model routing    | `models.yaml` `route`               | Vendor/cost/latency change                                         |

Eval scenarios **must** declare `agent_bundle_version` so judge scores are comparable.

---

## 19. Fallback, latency, and cost (model gateway)

**Rule:** `agent-api` **never** calls OpenAI/Anthropic directly. Every LLM invoke goes through *
*`agents/gateway/client.py`** → **LiteLLM** (`litellm-gateway:4000`). Tool HTTP calls (IMS, RAG, etc.) use separate
timeouts (§19.5).

---

### 19.1 Two layers (do not confuse)

| Layer               | What fails                        | Strategy                                                           |
|---------------------|-----------------------------------|--------------------------------------------------------------------|
| **LLM gateway**     | Provider 5xx, timeout, rate limit | Retries, alternate deployment, **profile fallback** (§19.2)        |
| **Downstream HTTP** | `mock-ims`, `rag-service`, …      | Retries + circuit breaker; **no LLM hallucination filler** (§19.5) |

---

### 19.2 Fallback (models & profiles)

**Configured in** `litellm.config.yaml` (deployments per group) **and** `models.yaml` (`fallback_profile`).

```text
Request with model_ref: reasoning
        │
        ▼
LiteLLM group "reasoning" (latency-based pick among deployments)
        │ fail × num_retries
        ▼
Same-group next deployment (e.g. GPT ↔ Claude in group)
        │ all fail
        ▼
Cross-profile fallback → models.yaml fallback_profile (e.g. reasoning → fast)
        │ only if target has structured_output: true OR node allows degrade
        ▼
Hard fail → structured AgentError to client (502) + audit row
```

| Node type                                             | Degrade to cheaper profile? | Rule                                                                   |
|-------------------------------------------------------|-----------------------------|------------------------------------------------------------------------|
| `topic_shift`, `memory_compress`, `rag_refine` grader | Yes                         | Target profile **must** have `structured_output: true`                 |
| Worker agents (`shopping`, …)                         | Yes                         | May use `fallback_profile` if structured schema still enforced in code |
| Final NL formatter                                    | Yes                         | May use `economical` with `structured_output: false`                   |

**Key-aware routing (same as production gateway pattern):**

- If `ANTHROPIC_API_KEY` set → groups `fast` / `reasoning` include Claude deployments.
- If not → client auto-uses `fast-openai` / `reasoning-openai` groups — **no wasted failed Anthropic calls**.

**LiteLLM settings we will ship:**

| Setting            | Value                                                            | Purpose                                                             |
|--------------------|------------------------------------------------------------------|---------------------------------------------------------------------|
| `routing_strategy` | `latency-based-routing`                                          | Prefer fastest healthy deployment in group                          |
| `num_retries`      | `2`                                                              | Transient provider errors                                           |
| `timeout`          | `60` (global); stricter per-call from `models.yaml` `timeout_ms` | Cap hung calls                                                      |
| `fallbacks`        | e.g. `reasoning: [fast]`                                         | Cross-group degrade in gateway config (must match allowed profiles) |

**Tests:** `tests/unit/test_gateway_client.py` — stub LiteLLM; assert fallback chain respects `structured_output`.

---

### 19.3 Latency (SLOs & enforcement)

**Targets (demo / v1 — enforced in code + alarms in AWS):**

| Scope                                               | SLO (P95)               | Enforcement                                                                                                        |
|-----------------------------------------------------|-------------------------|--------------------------------------------------------------------------------------------------------------------|
| **Full user turn** (POST `.../messages` → response) | ≤ **8s**                | `agents/gateway/limits.py` `TURN_DEADLINE_MS=8000`; graph aborts with polite partial + `status: deadline_exceeded` |
| **Single LLM call**                                 | ≤ profile `timeout_ms`  | Gateway client context deadline                                                                                    |
| **RAG retrieve** (one hop)                          | ≤ **2s**                | `httpx` timeout on `rag-service` tool                                                                              |
| **Other tools** (IMS, OMS, search)                  | ≤ **3s** each           | Shared `TOOL_TIMEOUT_MS=3000`                                                                                      |
| **RAG loop** (3 iters max)                          | ≤ **6s** retrieve total | Loop stops early; partial `PolicyAnswer`                                                                           |

**Latency routing:** LiteLLM `latency-based-routing` picks the lowest-latency healthy deployment **within** a model
group (e.g. two `fast` providers).

**Cheap/fast path by node (cost + latency):**

| Node                            | Default `model_ref` | Why                          |
|---------------------------------|---------------------|------------------------------|
| `topic_shift`                   | `fast`              | Small structured JSON        |
| `rag_refine` / `RagGrader`      | `fast`              | Classification / sufficiency |
| `memory_compress`               | `fast`              | `MemoryPatch`                |
| `shopping` / `orders` synthesis | `reasoning`         | Multi-tool reasoning         |
| NL formatter                    | `economical`        | Short user-facing text       |

**Observability:** every trace span records `latency_ms`, `model_ref`, `route`, `fallback_used: bool`, `provider`.

**AWS:** CloudWatch alarm on `agent-api` turn P95 &gt; 8s (Terraform module).

---

### 19.4 Cost (budgets, attribution, routing)

**Principle:** Route **cheap profiles** for classifiers; **reasoning** only where needed (table above). Record cost on
every call.

| Control                | Where                      | Default                                                                                                        |
|------------------------|----------------------------|----------------------------------------------------------------------------------------------------------------|
| **Per-session budget** | `agent-api` session record | `max_cost_usd: 0.25` (configurable header `X-Session-Budget-USD` for demos)                                    |
| **Per-turn cap**       | `limits.py`                | Stop after **6** LLM calls per user message (supervisor + agents + compress + judge-internal excluded in eval) |
| **Gateway hard cap**   | `litellm.config.yaml`      | `# max_budget: 50` + `budget_duration: 30d` commented; enable in AWS                                           |
| **Eval isolation**     | `eval.yml`                 | Separate `EVAL_MAX_BUDGET_USD` so CI cannot drain prod budget                                                  |

**Attribution fields** (stored in session audit + optional Langfuse/CloudWatch):

`session_id`, `turn_id`, `workflow_id`, `agent_bundle_version`, `node`, `model_ref`, `input_tokens`, `output_tokens`,
`cost_usd`, `fallback_used`.

**`UsageRecord` schema** (`schemas/usage.py`) — appended after each gateway call.

**Over-budget behavior:**

1. Current turn: skip optional nodes (`memory_compress` → apply tool-only L1 patch).
2. Session over budget: refuse new messages with `429` + `error: session_budget_exceeded`.
3. Never silently switch to a worse model without logging `fallback_used`.

**Client perspective:** Retailer sees **cost per conversation** and **per workflow** in audit API (
`GET /v1/sessions/{id}/usage` — to implement).

---

### 19.5 Downstream HTTP fallback (tools)

| Behavior         | Setting                                                                                            |
|------------------|----------------------------------------------------------------------------------------------------|
| Retries          | 2 on `502`, `503`, connect timeout                                                                 |
| Timeout          | `TOOL_TIMEOUT_MS` per service                                                                      |
| On total failure | Tool returns `ToolError` structured; agent must say “can’t reach inventory” — **no guessed stock** |
| Circuit breaker  | Optional v1: after 5 failures/min to `mock-ims`, short-circuit 30s                                 |

---

### 19.6 Files & infra checklist

| Artifact                         | Purpose                                                               |
|----------------------------------|-----------------------------------------------------------------------|
| `litellm.config.yaml`            | Deployments, `fallbacks`, `routing_strategy`, optional `max_budget`   |
| `agents/gateway/client.py`       | Map `model_ref` → LiteLLM; key-aware group selection                  |
| `agents/gateway/limits.py`       | Turn deadline, session budget, per-turn LLM call cap                  |
| `infra/local/docker-compose.yml` | `litellm` service on **4000**                                         |
| `infra/terraform/aws/`           | ECS task for LiteLLM; Secrets Manager for provider keys; budget alarm |
| `tests/unit/test_gateway_*.py`   | Fallback + budget + deadline                                          |
| `docs/runbooks/model-outage.md`  | What degrades when a provider is down                                 |

**Phase alignment:** LiteLLM in **Phase 3** with agents; limits + tests before **Phase 4** eval.

---

## 21. MCP (Model Context Protocol)

**Previously:** not in the plan. **Now:** required integration layer (CR-14).

| Question                      | Answer                                                                                    |
|-------------------------------|-------------------------------------------------------------------------------------------|
| Do agents use MCP internally? | **Default no** — LangGraph tools call HTTP directly (latency).                            |
| What is MCP for?              | External clients: Cursor, Claude Desktop, future POS copilot shell, partner integrations. |
| What we ship                  | `apps/mcp-server` (Node, `@modelcontextprotocol/sdk`) on port **8030**                    |
| Transports                    | **stdio** (`make mcp-dev`); **SSE** in AWS for remote clients (bearer token)              |
| Tool set                      | Same as `packages/tool-catalog` as agent tools (read-heavy; writes need associate scope)  |
| UI                            | **React does not use MCP** — uses REST on `agent-api`                                     |

**Security:** MCP `create_hold` / `create_return_request` require env `MCP_ASSOCIATE_TOKEN` or rejected.

**Interview line:** “Store systems stay REST; we expose MCP so any agentic client can shop our APIs safely.”

---

## 22. React front-end (pages)

**Stack:** `apps/web` — React 18, Vite, TypeScript, TanStack Query, calls `AGENT_API_URL`.

| Route                | User       | Features                                                                              |
|----------------------|------------|---------------------------------------------------------------------------------------|
| `/`                  | Demo       | Pick shopper vs associate                                                             |
| `/shop`              | Shopper    | Chat + **product cards** from structured `DiscoveryResult`; consent banner (CUST-003) |
| `/shop/orders`       | Shopper    | Order status conversation                                                             |
| `/associate`         | Associate  | **Store ID** + chat; stock/alternates; customer 360 drawer                            |
| `/associate/approve` | Associate  | **HITL** approvals (holds, returns)                                                   |
| `/ops/sessions/:id`  | Demo/debug | Transcript, structured JSON, memory + cost (optional)                                 |

**Not building:** full PLP/checkout/cart — only **agent-driven** journeys.

**AWS:** build `web` to static assets on S3+CloudFront or ECS; ALB routes `/api/*` → `agent-api`, `/*` → `web`.

Detail: `docs/frontend-mcp-and-stack.md`.

---

## 15. Open decisions

| # | Topic                              | Default                                                 |
|--:|------------------------------------|---------------------------------------------------------|
| 1 | AWS vector store                   | **Qdrant on ECS** in dev TF; OpenSearch module optional |
| 2 | Embedding search in product search | Keyword v1; vectors in Phase 2 if time                  |
| 3 | Async workflow jobs                | v1 synchronous HTTP; long jobs deferred                 |
| 4 | Session default budget             | **$0.25** / session unless header override              |

---

## 16. Document history

| Version | Change                                                                                                              |
|---------|---------------------------------------------------------------------------------------------------------------------|
| v2      | Services, ports, POS clarification                                                                                  |
| v3      | RAG service, memory L0–L3, workflows + pipelines, structured layers, LLM judge, AWS TF, client-facing feature table |
| v4      | RAG loop, memory loop, context pruning, topic-shift detection                                                       |
| v5      | Versioned YAML agents, prompts, model profiles + factory/registry                                                   |
| v6      | LiteLLM gateway: fallback, latency SLOs, cost budgets + attribution                                                 |
| **v7**  | TypeScript/Node monorepo, React app (§22), MCP server (§21); Python removed from target stack                       |