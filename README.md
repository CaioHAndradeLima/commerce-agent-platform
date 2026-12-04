# Commerce Agent Platform

**Agentic AI for omnichannel retail** — a hands-on reference implementation for designing and shipping
production-shaped **multi-agent** experiences across **ecommerce and in-store** journeys.

This repository is being built as an **interview portfolio piece** for an **Agentic AI Engineer (Ecommerce &
Store)** role. **Current status: architecture & delivery plan** (implementation follows the phased roadmap
below).

---

## Why this project exists

Retail agents fail in demos when they are “a chatbot with product search.” Production agents need:

| Dimension | What “good” looks like |
| --- | --- |
| **Context** | Catalog, inventory, orders, loyalty, and customer history — scoped per channel and per session |
| **Actions** | Tool calls with guardrails (refunds, price overrides, inventory holds are not equal) |
| **Memory** | Short-term thread state + durable customer/session memory where appropriate |
| **Evaluation** | Scenario-based tests + LLM-as-judge for recommendation quality and policy compliance |
| **Operations** | Traces, cost/latency, fallbacks, and human-in-the-loop for high-impact store actions |

This repo demonstrates translating **real store + digital scenarios** into a **scalable agent platform**,
not a single prompt.

---

## Target business scenarios (demo narratives)

### Digital (ecommerce)

1. **Guided discovery** — shopper describes a need; agent searches catalog (RAG + structured filters), checks
   real-time inventory by fulfillment node, and explains tradeoffs (ship vs. pickup).
2. **Order assist** — “Where is my order?” with order lookup, carrier status, and policy-grounded
   reship/refund *proposals* (not silent execution).
3. **Loyalty-aware personalization** — apply eligible rewards, surface tier benefits, respect consent flags.

### In-store

4. **Associate copilot** — staff asks in natural language: stock in this store vs. nearby stores, compatible
   accessories, alternates for out-of-stock SKUs, and whether a loyalty offer applies.
5. **BOPIS / curbside** — locate pickup order, validate ID/policy steps, escalate exceptions to a human queue.

Each scenario maps to **one orchestrated workflow** with shared platform services (auth context, catalog,
inventory, OMS, loyalty).

---

## Architecture (planned)

```mermaid
flowchart TD
    subgraph Channels["Customer & associate surfaces"]
        WEB[Web chat / React widget]
        STORE[Store associate API]
        OPS[Internal ops webhook]
    end

    subgraph Platform["Commerce Agent Platform"]
        API[API Gateway - Fastify or FastAPI]
        ORCH{{"Supervisor (LangGraph)"}}
        SHOP[Shopping Agent]
        INV[Inventory Agent]
        ORD[Orders Agent]
        LOY[Loyalty Agent]
        POL[Policy / Guardrails]
        MEM[(Session + customer memory)]
        ORCH --> SHOP & INV & ORD & LOY
        SHOP & INV & ORD & LOY --> POL
        ORCH --> MEM
    end

    subgraph Data["Integrations (mock → real)"]
        CAT[(Product catalog)]
        STK[(Inventory / ATP)]
        OMS[(Order management)]
        CRM[(Customer / loyalty)]
        VEC[(Vector store - policies & FAQs)]
        WH[(Warehouse / analytics - Snowflake read models)]
    end

    subgraph Govern["Production concerns"]
        GW[Model gateway - routing & budgets]
        OBS[Observability - traces & metrics]
        EVAL[Eval harness - scenarios + judge]
        HITL[Human approval queue]
    end

    WEB & STORE & OPS --> API --> ORCH
    SHOP --> CAT & VEC
    INV --> STK & CAT
    ORD --> OMS & CRM
    LOY --> CRM
    INV -. optional read model .-> WH
    Platform --> GW & OBS & EVAL
    POL --> HITL
```

### Orchestration pattern

- **Supervisor + specialized agents** (same production pattern as multi-step retail workflows: narrow tools,
  clear traces, explicit routing).
- **Agents do not call each other directly** — coordination via **shared graph state** (messages, structured
  `findings`, customer context).
- **Harm-tier tool policy** — read-only catalog/search vs. order mutations vs. store-only overrides; high-tier
  actions pause for **human-in-the-loop** approval.

---

## Agent roster (v1)

| Agent | Responsibility | Example tools |
| --- | --- | --- |
| **Supervisor** | Route by intent, enforce channel policy (web vs. store), stop conditions | `delegate`, `summarize_for_customer` |
| **Shopping** | Discovery, comparisons, fit/compatibility | `search_products`, `get_product_detail`, `search_policies_rag` |
| **Inventory** | ATP, store transfers, pickup feasibility | `get_availability`, `find_nearby_store_stock`, `create_soft_hold` (tiered) |
| **Orders** | Status, modifications, returns initiation | `get_order`, `get_shipment_events`, `propose_return` (tiered) |
| **Loyalty** | Points, offers, eligibility | `get_customer_profile`, `list_offers`, `apply_offer` (tiered) |

---

## Tech stack (aligned with role)

| Layer | Choice | Notes |
| --- | --- | --- |
| **Agents** | **LangGraph** (+ LangChain tool layer) | Multi-step workflows, checkpointing, interrupts for HITL |
| **API** | **TypeScript / Node.js (Fastify)** *or* Python (FastAPI) — **defaulting to TypeScript for APIs** per role preference; agent core can stay Python where LangGraph maturity is highest | Final split decided in Phase 1 spike |
| **RAG** | Vector store (e.g. Qdrant / OpenSearch) + embedding model | Policies, sizing guides, return rules — citeable chunks |
| **Transactional data** | REST/GraphQL adapters to **mock services first** | Shapes mirror catalog, OMS, loyalty CDP |
| **Databases** | **Amazon DocumentDB** (or Mongo-compatible) for session/audit artifacts; **Snowflake** (or mocked SQL) for analytics read models — e.g. demand signals, store performance |
| **Cloud** | **AWS-first** (ECS/Lambda, Secrets Manager, CloudWatch) with portable compose for local demo |
| **Frontend (stretch)** | React chat widget + minimal associate console | Nice-to-have for interview demo |
| **Eval & ops** | Scenario YAML fixtures, pytest/Vitest, LLM-as-judge, OpenTelemetry + structured audit log |

---

## Reliability matrix (non-negotiables)

| Area | Implementation target |
| --- | --- |
| **Testing** | Deterministic tests for tools, authz, and graph routing; eval set for end-to-end quality |
| **Guardrails** | PII redaction in logs, prompt-injection resistant tool allowlists, refund/override policies |
| **Observability** | Trace per session: model, tools, latency, token cost, outcome |
| **Security** | Channel-scoped credentials (associate vs. customer), least-privilege tool tokens |
| **Cost** | Model routing: small model for triage, larger for complex bundles / complaint handling |

---

## Repository layout (planned)

```
commerce-agent-platform/
├── README.md                 # this plan
├── docs/
│   ├── architecture.md       # deeper diagrams & ADRs
│   ├── scenarios.md          # demo scripts & eval criteria
│   └── integrations.md       # catalog/OMS/loyalty contract notes
├── packages/
│   ├── api/                  # HTTP/WebSocket entry (TS Fastify)
│   ├── agents/               # LangGraph graphs, prompts, registry
│   ├── integrations/         # mock + real API clients
│   ├── rag/                  # ingestion + retrieval
│   ├── eval/                 # judges + CLI
│   └── web/                  # optional React demo UI
├── data/
│   ├── policies/             # RAG corpus (returns, shipping, loyalty)
│   ├── catalog/              # seed SKU JSON
│   └── scenarios/            # golden paths + expected outcomes
├── infra/
│   ├── docker-compose.yml    # local vector DB + mocks
│   └── terraform/            # optional AWS sketch
└── .github/workflows/        # CI: unit + offline eval smoke
```

---

## Delivery roadmap

### Phase 0 — Foundation (now → weekend)

- [x] Repository + README plan
- [ ] `docker compose` with mock catalog, inventory, OMS, loyalty
- [ ] Agent registry YAML + supervisor skeleton
- [ ] One golden scenario end-to-end in CI (offline tools only)

### Phase 1 — Interview MVP (by Monday)

- [ ] **Demo A (digital):** guided discovery with inventory-aware recommendations + policy citation
- [ ] **Demo B (store):** associate stock lookup + alternate SKU suggestion
- [ ] FastAPI or Fastify `/sessions` API with checkpoint resume
- [ ] Harm tiers + mocked HITL approval for `propose_return` / `create_soft_hold`
- [ ] 15–20 deterministic tests + 2 LLM-judge scenarios
- [ ] 5-minute live demo script (`docs/scenarios.md`)

### Phase 2 — Production depth (post-interview)

- [ ] DocumentDB session store + Snowflake read-model adapter
- [ ] React widget + associate console
- [ ] Load tests, budget alerts, red-team eval pack
- [ ] AWS deployment blueprint (ECS + secrets + OTel)

---

## Interview mapping (JD → artifact)

| Job requirement | Where it shows up in this repo |
| --- | --- |
| Single- & multi-agent solutions | LangGraph supervisor + specialized agents |
| RAG, tool calling, memory | Policy RAG + transactional tools + session memory |
| Ecommerce & in-store experiences | Dual demo narratives + channel policies |
| Catalog, inventory, OMS, loyalty integration | `integrations/` mock layer with swappable adapters |
| Prototype → production path | Phased roadmap, harm tiers, HITL, observability |
| Testing & evaluation | Scenario fixtures + judge + CI |
| TypeScript/Node, REST/GraphQL, vector DB | API package + retrieval layer |
| DocumentDB, Snowflake, AWS | Documented in stack + Phase 2 infra |
| Retail / omnichannel context | BOPIS, associate copilot, loyalty-aware flows |

---

## Local development (after Phase 0 lands)

```bash
# placeholders — commands will be filled when implementation is merged
cp .env.example .env
docker compose up -d
# install & run API + agents (exact scripts TBD)
```

---

## Author note

Built to demonstrate **engineering judgment** on agentic systems: explicit orchestration, integration
boundaries, safety tiers, and measurable quality — the same bar as customer-facing retail AI in production.

**License:** MIT (to be added)