# Testing strategy — complete structure

Three layers: **deterministic mechanics**, **BDD scenarios (given/when/then)**, **LLM-as-judge quality**. All scenarios live as YAML; Gherkin `.feature` files mirror them for humans.

```
                    ┌─────────────────────────────────────┐
                    │  CI (every PR)                       │
                    │  pnpm test → unit + scenario lint    │
                    │  pnpm test:eval:stub → mock runs     │
                    └─────────────────────────────────────┘
                    ┌─────────────────────────────────────┐
                    │  Nightly / main (eval.yml)           │
                    │  docker compose up → eval:live       │
                    │  LLM judge + HTTP agent-api          │
                    └─────────────────────────────────────┘

  Unit (fast)          Integration (services)     Eval (E2E agent)
  packages/**/*.test   tests/integration          tests/eval/scenarios
```

---

## Directory map

```text
tests/
├── unit/                          # Schema, deterministic assert, registry
├── integration/                   # mock-ims, search, rag HTTP contracts
├── eval/
│   ├── scenarios/                 # SOURCE OF TRUTH (YAML given/when/then)
│   │   ├── shopper/
│   │   ├── associate/
│   │   └── platform/
│   ├── features/                  # Gherkin mirror (same ids)
│   ├── stub/                      # Vitest: mock agent + stub judge (no keys)
│   └── live/                      # Vitest: real stack + live judge
packages/
├── schemas/                       # Zod: EvalScenario, JudgeVerdict, EvalSuiteResult
├── eval/                          # Runner, judge, deterministic engine
└── test-fixtures/                 # CUST-001, ORD-*, SKU-* constants
reports/
├── junit.xml
└── eval-summary.json
```

---

## Scenario YAML contract (given / when / then)

| Block | Purpose |
| --- | --- |
| **given** | Role, headers, `workflow_id`, `agent_bundle_version`, optional `seed_assertions` |
| **when** | List of `user:` messages, `approve_hitl:`, or `wait_ms:` |
| **then.deterministic** | Tool names, structured JSON paths, citations, flags — **no LLM** |
| **then.judge** | Rubric + `ground_truth` narrative — **LLM scores 1–5** |

Lint: `pnpm test:scenarios:lint` validates every file with Zod.

---

## Deterministic vs judge

| Concern | Layer | Fails CI on PR? |
| --- | --- | --- |
| Wrong tool called | deterministic | Yes (stub) |
| Missing citation prefix | deterministic | Yes |
| HITL not pending when expected | deterministic | Yes |
| Answer quality / tone | judge | Stub on PR; live on main |
| Invented stock counts | judge `groundedness` | Live |

**Rule:** Never let the judge override a deterministic failure.

---

## Commands

| Command | When |
| --- | --- |
| `pnpm install` | Once |
| `pnpm test` | Unit + scenario lint |
| `pnpm test:unit` | Fast package tests |
| `pnpm test:integration` | Needs local stack |
| `pnpm test:eval:stub` | All scenarios with mock agent + stub judge |
| `pnpm test:eval:live` | `AGENT_API_URL` + `OPENAI_API_KEY` |
| `pnpm eval:all` | CLI runner → `reports/eval-summary.json` |
| `pnpm eval:one -- --id shopper.discovery.pickup` | Single scenario |

Env: `AGENT_API_URL`, `OPENAI_API_KEY`, `EVAL_JUDGE_MODEL`, `EVAL_MODE=stub`, `EVAL_MAX_BUDGET_USD`.

---

## Coverage matrix (scenarios ↔ critical requirements)

| CR | Scenario id(s) |
| --- | --- |
| CR-1 | `shopper.discovery.pickup`, `associate.stock.in_store` |
| CR-2 | `shopper.discovery.pickup` |
| CR-3 | `associate.stock.alternates_oos` |
| CR-4 | `shopper.personalization.opt_out`, `shopper.discovery.pickup` |
| CR-5 | `associate.stock.*` |
| CR-6 | `shopper.order.status`, `associate.bopis.ready` |
| CR-7 | `associate.order.pos_channel` |
| CR-8 | `shopper.returns.policy_rag` |
| CR-9 | `platform.topic_shift.discovery_to_order` |
| CR-10 | all `workflow_id` scenarios |
| CR-11 | entire suite + judge |
| CR-13 | `platform.session.budget_gate` (when implemented) |
| CR-14 | `platform.mcp.tools_surface` (integration) |

---

## Adding a scenario (checklist)

1. Add constants to `packages/test-fixtures` if new seed IDs.
2. Create `tests/eval/scenarios/<area>/<id>.yaml`.
3. Mirror `tests/eval/features/<area>/<id>.feature`.
4. Add mock handler in `tests/eval/stub/handlers.ts` if stub run needs custom tool trace.
5. Run `pnpm test:scenarios:lint` and `pnpm test:eval:stub`.
6. After agent-api ships, run `pnpm test:eval:live`.

---

## Judge prompts

System prompt: `packages/eval/src/judge-prompt.ts` (`JUDGE_SYSTEM_PROMPT`).

Ground truth in each scenario `then.judge.ground_truth` — **authoritative** for that test.

---

## Implementation gate

| Phase | Gate |
| --- | --- |
| Phase 1 | Unit + integration for mocks; scenarios lint |
| Phase 3 | Stub eval green with mock client; deterministic asserts match real traces |
| Phase 4 | Live eval green on main; eval-summary archived in CI |

When `agent-api` returns real `tool_calls` and `structured`, remove mock shortcuts in stub tests only where redundant — keep stub for offline PR CI.