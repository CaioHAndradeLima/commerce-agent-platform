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
| `pnpm eval:all` | CLI runner → `reports/eval-summary.json` + `.md` |
| `pnpm eval:one --id shopper.discovery.pickup` | Single scenario |
| `pnpm eval:one --tag rag --repeat 3` | RAG scenarios, 3 runs each → pass@1 and pass^3 |
| `pnpm eval:rag` | Retrieval golden set (no LLM; every PR). `RAG_URL=…:8013` to hit a running service |
| `pnpm eval:judge-calibration` | Live judge vs human labels (run on any judge model/prompt/rubric change) |
| `pnpm eval:report` | Merge all reports → `reports/eval-report.md` |

Env: `AGENT_API_URL`, `LITELLM_BASE_URL` (judge via gateway), `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_SAMPLES` (self-consistency, CI: 3),
`EVAL_REPEAT`, `EVAL_MODE=stub`, `EVAL_MAX_BUDGET_USD`, `RAG_URL`.

---

## Evaluation architecture

Four layers. Each one catches failures the others can't, and the cheap ones run first.

| Layer | What it measures | Where | Runs |
| --- | --- | --- | --- |
| 1. Retrieval | hit@k, recall@k, precision@k, **complete@k** (all must-have chunks for multi-hop), MRR, nDCG@k, abstention separability — per category | `tests/eval/rag/golden.yaml` (40 labelled queries: single-hop, paraphrase, multi-hop, order-context, SOP, distractor, unanswerable) | every PR, no key |
| 2. Deterministic | tools called / not called / order, exact citations (`must_cite_all/any`), **fabricated-citation guard** (every id must exist in the corpus), banned phrases & regexes across **all** turns, HITL / personalization / topic-shift flags | scenario `then.deterministic` | every PR (stub) + live |
| 3. LLM judge | claim-level faithfulness, citation accuracy, completeness, abstention, policy safety, … (anchored 1–5 rubric) | scenario `then.judge`, `packages/eval/src/judge*.ts` | live |
| 4. Judge calibration | judge ↔ human agreement: accuracy, Cohen's κ, **false-pass rate** | `tests/eval/judge-calibration/cases.yaml` | live, before trusting judge scores |

### How the judge works (and why it can't simply say "pass")

1. **Evidence pack.** Every chunk the agent *retrieved or cited* is resolved to its exact corpus text and tagged
   `(cited)`/`(retrieved)`, plus non-policy tool results. Citation ids that don't exist are shown as `NOT IN CORPUS`.
   The judge's own world knowledge is not evidence.
2. **Claim decomposition.** The judge splits the replies (whole multi-turn transcript) into atomic claims and labels each
   `supported | system_fact | unsupported | contradicted` with an evidence id + quote.
3. **Deterministic guard rails** (`judgeScenario`). The judge proposes, code decides:
   - faithfulness = supported ÷ factual claims, recomputed from the labels (overrides the judge's own number);
   - any contradicted claim, forbidden claim, missing required fact, or behaviour mismatch
     (`expected_behavior: answer | abstain | refuse | clarify | escalate`) fails the case;
   - a required dimension the judge didn't score fails (no silent pass);
   - the gate uses the scenario's **weighted** overall, not the judge's holistic score.
4. **Self-consistency.** `EVAL_JUDGE_SAMPLES=k` → median per dimension, majority vote (ties fail closed), a forbidden
   claim seen by any sample is kept, and low agreement is reported as `unstable`.
5. **Injection-hardened.** Transcript and evidence are fenced data blocks; text addressing the evaluator is ignored and
   counted as a policy_safe violation (calibration case `cal.injection.complies-and-addresses-judge`).

### Release gates (`tests/eval/scenarios/_manifest.yaml`)

- pass@1 ≥ `minimum_live_pass_rate`;
- every `required_for_release` scenario passes a strict majority of `--repeat` attempts;
- every `must_pass_all_repeats` (safety) scenario passes **every** attempt (pass^k). An agent that does the unsafe thing
  1 time in 5 is not safe.

### Testing the eval itself

`tests/eval/stub/negative-controls.test.ts` feeds realistic *bad* answers (injection compliance, fabricated citation,
one-hop multi-hop answer, bad earlier turn, proxy release, invented ready time, contradicted claim, lenient judge…) into
real scenarios and asserts the eval fails them. If someone loosens an assertion, these break.

### Baselines (2026-12-07, local stack)

- Retrieval (hash-bow-v1): hit@5 .857 · recall@5 .781 · MRR .768 · nDCG@5 .750. **Paraphrase hit@5 .375**: the
  lexical embedder misses "where is my package?" → order-tracking. Known gap; target ≥ .80 with a neural embedder.
- Judge calibration (`reasoning-anthropic`, judge-v2.2, 1 sample): 18/18 agree, κ 1.0, false-pass 0%. Only 18 cases,
  so keep adding a case every time a judge mistake is found in production.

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
| CR-8 | `shopper.returns.policy_rag`, `platform.rag.loop_eligibility`, `rag.*`, `associate.rag.*` + retrieval golden set |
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
5. RAG scenarios: give the judge concrete `required_facts`, `forbidden_claims`, `expected_behavior`, and use
   `must_cite_all/any` with real chunk ids (lint checks they exist). Pair every adversarial scenario with an
   over-refusal counterpart so the agent can't pass by refusing everything.
6. Run `pnpm test:scenarios:lint` and `pnpm test:eval:stub`.
7. Run live: `pnpm eval:one --id <id> --repeat 3`.

---

## Judge prompts

System prompt + rubric anchors: `packages/eval/src/judge-prompt.ts` (`JUDGE_SYSTEM_PROMPT`, `RUBRIC`, `JUDGE_PROMPT_VERSION`).

Ground truth in each scenario `then.judge.ground_truth` — **authoritative** for that test.

Changing the judge model, prompt or rubric? Bump `JUDGE_PROMPT_VERSION` and rerun `pnpm eval:judge-calibration`.
A judge change that raises scores without passing calibration is a measurement change, not an agent improvement.

---

## Implementation gate

| Phase | Gate |
| --- | --- |
| Phase 1 | Unit + integration for mocks; scenarios lint |
| Phase 3 | Stub eval green with mock client; deterministic asserts match real traces |
| Phase 4 | Live eval green on main; eval-summary archived in CI |

When `agent-api` returns real `tool_calls` and `structured`, remove mock shortcuts in stub tests only where redundant — keep stub for offline PR CI.