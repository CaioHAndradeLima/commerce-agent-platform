# Deployment plan — Google Cloud (Cloud Run · Terraform · GitHub Actions · Canary)

> Status: **plan**. Mirrors the AWS design in `infra/terraform/aws/` but uses GCP-native serverless primitives.
> Sibling plans: [`aws.md`](aws.md), [`azure.md`](azure.md) — same release model, different cloud primitives.

---

## 0. TL;DR

| Topic | Decision |
|---|---|
| Compute | **Cloud Run (services)**, one service per container; request-based billing, scale-to-zero where latency allows |
| Entry | Global external Application Load Balancer + serverless NEGs + Cloud Armor — `/v1/*` agent-api, `/mcp*` mcp-server, `/*` web |
| Service-to-service | Internal ingress + Direct VPC egress; URLs injected by Terraform (replaces compose hostnames) |
| Session state | **Firestore (native mode)** with TTL policy — required before >1 instance / canary / scale-to-zero |
| RAG vectors | Phase 1: Qdrant **sidecar container** in the rag-service Cloud Run service, restored from a CI-built snapshot in GCS · Phase 2: Qdrant Cloud (GCP region) or Vertex AI Vector Search |
| IaC | Terraform ≥ 1.14, GCS backend (native locking), **one GCP project per environment** |
| CI/CD | GitHub Actions + **Workload Identity Federation** (no JSON keys); build once → promote the same digest |
| Release | **Cloud Run revisions + tag URLs + traffic splitting** driven by GitHub Actions, gated by Cloud Monitoring per-revision metrics and the LLM eval |
| Scaling | Concurrency-based autoscaling (reactive) · calendar-driven min/max (scheduled) · alert-driven **capacity profile** switch |
| Updates | Renovate + nightly drift detection + weekly image rebuild |
| Cost | Dev ≈ **$10–25/mo** · Prod Phase 1 ≈ **$180–210/mo** · Phase 2 ≈ **$750–950/mo** · 2-week peak ≈ **+$450–550** (infra only; LLM tokens separate, §9.5) |

---

## 1. Target architecture

### 1.1 Phase 1 — "start small" (prod)

```text
                               Internet
                                  │
                  ┌───────────────▼────────────────┐   Cloud DNS + Google-managed cert
                  │ Global external Application LB │   Cloud Armor: rate limit + preconfigured WAF rules
                  └───┬───────────┬─────────────┬──┘
              /v1/*   │      /mcp*│             │ /*
          serverless NEG    serverless NEG   serverless NEG
     ┌────────────────▼─┐  ┌──────▼──────┐  ┌───▼──────────┐
     │ agent-api        │  │ mcp-server  │  │ web (nginx)  │   ingress: internal-and-cloud-load-balancing
     │ min 1 · max 6    │  │ min 0·max 2 │  │ min 0·max 4  │
     │ 1 vCPU/1 GiB     │  │ 1 vCPU/512M │  │ 1 vCPU/256M  │
     │ concurrency 40   │  └─────────────┘  └──────────────┘
     └──┬──────┬────────┘
        │      │   Direct VPC egress (private ranges) ─► internal-ingress services (https://<svc>-<hash>.run.app)
        │      └───────────────────────────────────────────────────┐
        ▼                                                          ▼
 ┌──────────────┐ ┌──────────┐ ┌────────────┐ ┌─────────────────┐ ┌──────────────────────┐
 │search-service│ │recs-svc  │ │personaliz. │ │ rag-service     │ │ litellm-gateway      │
 │ min1 1/512M  │ │min1 1/512│ │ min1 1/512 │ │ + qdrant sidecar│ │ min 1 · 1 vCPU/2 GiB │
 └──────┬───────┘ └────┬─────┘ └─────┬──────┘ │ snapshot← GCS   │ └──────────┬───────────┘
        ▼              ▼             ▼        └─────────────────┘            │ direct internet egress
 ┌───────────────────────────────────────────┐                               ▼ (no NAT needed)
 │ mock-catalog · mock-ims · mock-oms ·       │                   OpenAI / Anthropic /
 │ mock-customer  (min 1 each, 1/512M)        │                   Vertex AI (Claude, Gemini)
 └───────────────────────────────────────────┘
   ┌─────────────────┐  ┌────────────────┐  ┌──────────────────┐  ┌───────────────────────────────┐
   │ Firestore       │  │ Secret Manager │  │ Artifact Registry│  │ Cloud Logging / Monitoring /   │
   │ sessions + TTL  │  │ LLM + MCP keys │  │ (docker, CMEK opt)│  │ Trace · per-revision metrics  │
   └─────────────────┘  └────────────────┘  └──────────────────┘  └───────────────────────────────┘
```

Why Cloud Run fits this project: most of the turn time is spent **waiting on LLM calls** (I/O-bound Node), so a
single instance handles dozens of concurrent turns; you pay per request-second, idle min-instances are billed at
a reduced rate, and there is **no NAT gateway or load balancer floor** in dev.

### 1.2 Phase 2 — scale

```text
  Users ─► Global LB + Cloud CDN (web assets) + Cloud Armor (adaptive protection)
             ├─► agent-api   min 2 · max 40 · 2 vCPU/2 GiB · instance-based billing (steady load) · CUD
             ├─► mcp-server  min 1 · max 6
             └─► web         min 1 · max 10
  Data:     Firestore (auto-scales) · Memorystore for Valkey (L0 cache, rate limits)
            Qdrant Cloud on GCP (HA)  or  Vertex AI Vector Search
  LLM:      LiteLLM routes Claude/Gemini via Vertex AI (provisioned throughput for peak windows)
  Client:   mocks removed; real IMS/OMS/PIM via Private Service Connect / HA VPN
  Multi-region (optional): second region behind the same global LB (serverless NEGs in both)
```

---

## 2. Prerequisites (code/infra changes)

| # | Change | Why |
|---|---|---|
| P1 | Replace `const sessions = new Map()` (`apps/agent-api/src/app.ts:15`) with a `SessionStore` interface + **Firestore** impl (TTL field) | Scale-out, scale-to-zero and canary all lose in-memory sessions |
| P2 | `schema_version` in session docs; releases N and N-1 must read each other's records | A conversation can hit both revisions during a traffic split |
| P3 | Compile TS at build time (no `tsx` at runtime); enable **startup CPU boost** | Cold start drives P95 when scaling from 0/1 → N |
| P4 | Handle `SIGTERM` (10 s grace on Cloud Run): stop accepting, finish/abandon turns cleanly, persist state first | Scale-in and revision retirement |
| P5 | RAG snapshot pipeline: CI runs `pnpm rag:ingest` → Qdrant snapshot → `gs://<env>-rag-snapshots/<digest>`; sidecar restores on start | Stateless Qdrant in Phase 1 |
| P6 | Service URLs from env (already the case) — Terraform injects `https://…run.app` values; Phase 2: add Google ID token to `packages/http-clients` and require `roles/run.invoker` | Cloud Run has no compose-style DNS names |
| P7 | Emit `in_flight_turns`, `turn_latency_ms`, `llm_cost_usd`, `llm_fallback_total` as structured logs → log-based metrics (or OpenTelemetry → Managed Prometheus) | Canary analysis + escalation signal |
| P8 | Long-lived MCP SSE: set request timeout 3600 s on mcp-server | Cloud Run streams are bounded by request timeout |

---

## 3. Repository & Terraform layout

```text
infra/terraform/gcp/
├── bootstrap/                   # per org/folder, once: projects (dev/staging/prod), APIs, GCS state bucket,
│                                # Workload Identity pool + GitHub provider, deploy service accounts per env
├── modules/platform/
│   ├── network.tf               # VPC + subnet for Direct VPC egress, PSC (Phase 2)
│   ├── edge.tf                  # Global LB, serverless NEGs, URL map, managed cert, Cloud Armor, CDN toggle
│   ├── services.tf              # google_cloud_run_v2_service for_each (shell: IAM, ingress, VPC, secrets, scaling)
│   ├── data.tf                  # Firestore DB + TTL policy, GCS rag-snapshot bucket, Memorystore (toggle)
│   ├── observability.tf         # log-based metrics, alert policies, notification channels (Pub/Sub)
│   ├── capacity-relay.tf        # Pub/Sub → Cloud Run function → GitHub repository_dispatch
│   └── profiles.tf              # capacity_profile → min/max/size map
└── environments/{dev,staging,prod}/

deploy/
├── capacity-calendar.yaml       # shared with aws/azure
└── cloudrun/<service>.yaml      # revision template (containers, env, resources) rendered with the image digest

.github/workflows/
├── ci.yml, terraform.yml        # extend matrix with infra/terraform/gcp/*
├── build.yml                    # build once → push to Artifact Registry (and ECR/ACR if multi-cloud)
├── deploy-gcp.yml               # reusable: env + digest → terraform apply → canary rollout (below)
├── release.yml                  # dev → staging → prod (approval)
├── capacity.yml · drift.yml
```

### 3.1 Ownership split (important)

On Cloud Run every deploy creates a **revision**, and traffic between revisions is the canary mechanism.
If Terraform also manages `template` and `traffic`, every apply fights the rollout. So:

```text
 Terraform owns  ─► service "shell": IAM/invokers, ingress, VPC egress, service account, secret refs,
                    service-level scaling (min/max instances), LB, Armor, alerts, Firestore, buckets
                    lifecycle { ignore_changes = [template, traffic, client, client_version] }
 Release owns    ─► revisions (image digest + env + resources from deploy/cloudrun/*.yaml) and traffic %
                    via `gcloud run services replace` / `update-traffic` in deploy-gcp.yml
```

Both live in git and both are reviewed in PRs; drift detection (§5) covers the Terraform half, and the release
half is reconstructed from git + the GitHub deployment record.

---

## 4. Release plan — canary

### 4.1 Pipeline

```text
 PR ──► ci.yml (typecheck, tests, eval:stub, tf fmt/validate) ──► terraform.yml (plan per env, PR comment)
                                          │ merge to main
                                          ▼
 ┌──────────────────────────────── release.yml ───────────────────────────────────────────┐
 │ build.yml ─► Artifact Registry  …/agent-api@sha256:abc  (SBOM, cosign, vuln scan gate)  │
 │                                                                                         │
 │ DEV      terraform apply ─► replace revisions ─► 100% ─► smoke                          │
 │ STAGING  terraform apply ─► revision --tag rc (0%) ─► pnpm eval:all on rc URL ─► 100%   │
 │ PROD     ⏸ approval ─► canary (below)                                                   │
 └─────────────────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 Prod canary (Cloud Run traffic splitting)

```text
 step  traffic(new)  action                                                   gate (Cloud Monitoring, filtered
                                                                              by revision_name = new revision)
 ───── ───────────── ──────────────────────────────────────────────────────── ───────────────────────────────
  0      0 %         gcloud run services replace … (revision tagged "rc",      smoke + pnpm eval:llm against
                     --no-traffic) → https://rc---agent-api-xyz.a.run.app      the tag URL; judge pass rate ≥
                                                                              baseline (stored in GCS)
  1      5 %         update-traffic rc=5                                        15 min: 5xx < 1 %, P95 < 8 s,
  2     25 %         update-traffic rc=25                                       fallback rate < 5 %,
  3     50 %         update-traffic rc=50                                       cost/session ≤ 1.2× baseline
  4    100 %         update-traffic --to-latest; old revision kept 24 h        —
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 ANY gate fails ─► update-traffic <previous>=100 (seconds) ─► job fails ─► Slack + GitHub deployment = failure

  traffic
  100% ┤                                         ┌────────
   50% ┤                               ┌─────────┘
   25% ┤                     ┌─────────┘
    5% ┤           ┌─────────┘
    0% ┼───────────┘  eval on tag URL
       └──────────────────────────────────────────────────► ~60 min
```

- Internal services (search, rag, litellm…) roll out with the same script; agent-api's tag URL can be pointed at
  canary internal services in staging for full-path testing.
- Session affinity (cookie, best effort) is enabled on agent-api; P2 is the real guarantee.
- **Alternative:** Google Cloud Deploy (`google_clouddeploy_delivery_pipeline` with a canary strategy, `verify` jobs
  and automation rules for auto-advance/repair) if you want a managed approval/audit UI — adds a tool, so the plan
  defaults to GitHub Actions to stay identical to the Azure flow.

### 4.3 Workflow sketch (`deploy-gcp.yml`, prod job)

```yaml
jobs:
  canary:
    environment: prod                      # required reviewers
    concurrency: tf-gcp-prod
    permissions: { id-token: write, contents: read, deployments: write }
    steps:
      - uses: actions/checkout@v7
      - uses: google-github-actions/auth@v3
        with:
          workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}
          service_account: ${{ vars.GCP_DEPLOY_SA }}
      - uses: google-github-actions/setup-gcloud@v3
      - run: terraform -chdir=infra/terraform/gcp/environments/prod apply -auto-approve -var capacity_profile=${{ vars.CAPACITY_PROFILE }}
      - run: scripts/gcp/render-revision.sh agent-api "${{ inputs.digest }}" rc > /tmp/agent-api.yaml
      - run: gcloud run services replace /tmp/agent-api.yaml --region ${{ vars.GCP_REGION }}
      - run: AGENT_API_URL=$(scripts/gcp/tag-url.sh agent-api rc) pnpm eval:llm
      - run: scripts/canary.sh gcp agent-api 5 25 50 100   # update-traffic + metric gate per step, auto-rollback
```

(Pin all actions by SHA; Renovate keeps them current.)

---

## 5. "Always up to date"

```text
  Renovate ─► PRs: hashicorp/google & google-beta providers, modules, actions (SHA-pinned),
              base images (node, nginx, qdrant, litellm) by digest, npm, terraform version
  weekly   ─► rebuild images on patched bases ─► normal canary release
  nightly  ─► drift.yml: terraform plan -detailed-exitcode (dev/staging/prod) ─► issue on drift
  continuous ─► Artifact Registry vulnerability scanning; CRITICAL ⇒ issue + block promotion
  org policy ─► constraints (no SA keys, allowed regions, Cloud Run ingress restrictions) via Terraform
```

---

## 6. Scalability — start small, detect, apply automatically

### 6.1 Three layers

```text
 Layer 3  ESCALATION       Cloud Monitoring alert policies (incl. forecast conditions on request_count,
          (min → hours)    P95 latency, in_flight_turns) ─► Pub/Sub channel ─► capacity-relay (Cloud Run fn)
                           ─► GitHub repository_dispatch ─► capacity.yml ─► terraform apply capacity_profile
 ────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 2  SCHEDULED        capacity.yml (hourly cron) reads deploy/capacity-calendar.yaml and sets
          (hours → days)   service-level min instances ahead of known peaks (pre-warm 30 min before)
 ────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 1  REACTIVE         Cloud Run autoscaler: target concurrency utilisation (≈ 60 % of `concurrency`)
          (seconds)        + CPU utilisation; max instances = cost guardrail per profile
```

### 6.2 Capacity profiles

| Service | dev | baseline (Phase 1) | busy | peak |
|---|---|---|---|---|
| agent-api | min 0 / max 2 | min 1 / max 6 · 1 vCPU/1 GiB · conc 40 | min 3 / max 20 · 2/2 GiB | min 6 / max 40 · 2/2 GiB, instance billing |
| litellm-gateway | min 0 / max 1 | min 1 / max 4 · 1/2 GiB | min 2 / max 8 | min 4 / max 16 |
| search / recs / personalization | min 0 | min 1 / max 4 | min 2 / max 8 | min 3 / max 16 |
| rag-service + qdrant | min 0 | min 1 / max 3 | min 2 / max 6 | min 3 / max 10 |
| mocks (×4) | min 0 | min 1 / max 2 | min 1 / max 4 | min 2 / max 8 |
| web / mcp-server | min 0 | min 0 / max 4 · min 0 / max 2 | 1/8 · 1/4 | 2/12 · 2/6 |
| Memorystore Valkey | off | off | 1 GB basic | 5 GB standard (HA) |
| Vertex AI provisioned throughput | off | off | off | on for the window (book ahead) |

Dev uses `min 0` everywhere: cold starts are acceptable and idle cost is ~zero.

### 6.3 Detection → action flow

```text
  deploy/capacity-calendar.yaml ──(hourly cron)──┐
                                                 ▼
  Cloud Monitoring alert ─► Pub/Sub ─► capacity-relay ─► repository_dispatch ─► capacity.yml
     • request_count anomaly / forecast > busy max                               │
     • agent-api P95 > 8 s for 10 min                                            │ desired = max(calendar,
     • instance_count ≥ 80 % of max for 15 min                                   │   alert, floor)
                                                                                 │ guardrails: budget forecast,
                                                                                 │   1 step up / 15 min,
                                                                                 │   step down after 6 h calm
                                                                                 ▼
                                    terraform apply -var capacity_profile=<desired>  (service-level scaling only;
                                    no new revisions, no traffic change)  ─► gh variable set CAPACITY_PROFILE
```

### 6.4 Year view

```text
 instances (agent-api)
  40 ┤                                                                     ███  peak profile
     │                                                                     ███  (BF → CM)
  20 ┤                                               ██ ██               ▄█████▄
   6 ┤ ▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▃██▃██▃▁▂▁▂▁▂▁▂▁▂▁▂▃█████████▃▂▁
   1 ┼─────────────────────────────────────────────────────────────────────────────── baseline min
   0 ┤ (dev: zero outside usage)
     Jan  Feb  Mar  Apr  May  Jun  Jul  Aug  Sep  Oct  Nov           Dec
```

---

## 7. Phased rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| **1 — prod-small** (weeks 1–3) | bootstrap (projects, WIF, state), P1–P8, `modules/platform`, dev/staging/prod, build-once, canary script, Firestore, LB + Armor, Renovate, drift | 2 clean prod canaries, rollback drill, P95 ≤ 8 s for 7 days |
| **2 — autoscale** (weeks 4–5) | profiles, calendar, capacity.yml, alert → relay → dispatch | k6 at 10× baseline: auto scale-out and back |
| **3 — scale** (on trigger) | CDN, Memorystore, Qdrant Cloud / Vertex Vector Search, CUDs, ID-token auth between services, PSC to client systems | — |
| **4 — multi-region** (optional) | second region behind the global LB, Firestore multi-region | regional failover test |

Phase 3 triggers: agent-api steady > 10 instances for 7 days (switch to instance-based billing + CUD), RAG corpus
> 50 k chunks or online writes, or sustained Armor/rate-limit events.

---

## 8. Security baseline

- Workload Identity Federation with attribute condition `assertion.repository == '<owner>/<repo>' &&
  assertion.environment == 'prod'` for the prod deploy SA. Org policy: disable SA key creation.
- One runtime service account per Cloud Run service, least privilege; LLM keys only readable by litellm-gateway.
- Internal services use `ingress = INTERNAL_ONLY` (+ IAM invoker in Phase 2); public ones
  `INTERNAL_LOAD_BALANCER` so the `run.app` URL is not a bypass around Cloud Armor.
- Binary Authorization (Phase 2) to admit only cosign-signed digests.

---

## 9. Costs (us-central1, tier-1 list prices, USD/month; verify with the Google Cloud Pricing Calculator)

Unit prices used (request-based billing): active CPU $0.000024/vCPU-s, memory $0.0000025/GiB-s, idle min-instance
CPU/memory $0.0000025 per vCPU-s / GiB-s (≈ $6.6 per idle vCPU-month), $0.40 per million requests; monthly free tier
180 k vCPU-s, 360 k GiB-s, 2 M requests. Instance-based billing: $0.000018/vCPU-s, $0.000002/GiB-s.
Global LB forwarding rule ≈ $18/mo + $0.008/GB. Cloud Armor $5/policy + $1/rule + $0.75 per million requests.

### 9.1 Dev (min 0 everywhere, `run.app` URLs, no LB/Armor)

| Item | $/mo |
|---|---|
| Cloud Run (mostly inside free tier) | 0–10 |
| Artifact Registry, Firestore, Secret Manager, GCS | 5–10 |
| Logging (inside 50 GiB free) | 0 |
| **Total** | **≈ $10–25** |

### 9.2 Prod Phase 1 (baseline profile, ~1 k sessions/day)

| Item | Sizing | $/mo |
|---|---|---|
| agent-api | min 1 · 1 vCPU/1 GiB (idle + active) | 20–25 |
| litellm-gateway | min 1 · 1 vCPU/2 GiB | 22–28 |
| rag-service + qdrant sidecar | min 1 · 2 vCPU/1.5 GiB total | 25–30 |
| search, recs, personalization | 3 × min 1 · 1 vCPU/512 MiB | 30–35 |
| mocks | 4 × min 1 · 1 vCPU/512 MiB | 40 |
| web, mcp-server | min 0 | 1–3 |
| Free tier credit | | −5 |
| Global LB (1 rule) + data | | 20 |
| Cloud Armor (1 policy, 3 rules) | | 10 |
| Firestore, Secret Manager, Artifact Registry, GCS | | 5 |
| Monitoring (custom/log-based metrics), Logging | | 5–10 |
| **Total** | | **≈ $180–210** |

Swap the mocks for the real client systems and the Phase 1 bill drops by ~$40.

### 9.3 Phase 2 (busy profile steady, ~20 k sessions/day)

| Item | $/mo |
|---|---|
| Cloud Run (agent-api 3 × 2 vCPU/2 GiB instance-billing, litellm 2–4, others ×2) | 450–550 |
| LB + Cloud Armor + Cloud CDN | 50–80 |
| Memorystore for Valkey 1 GB | 35–50 |
| Qdrant Cloud (small HA) **or** Vertex AI Vector Search (1 small endpoint node) | 60–150 |
| Firestore, Logging (~60 GB), Monitoring, Trace | 60–100 |
| **Total** | **≈ $750–950** (≈ −17 % on Cloud Run with a 1-year CUD) |

### 9.4 Peak window (2 weeks, peak profile, ~10× Phase 2 traffic) — incremental

| Item | ≈ $ for 2 weeks |
|---|---|
| agent-api avg ~8 × 2 vCPU/2 GiB (instance billing) + bursts | 200–280 |
| litellm + supporting services | 120–160 |
| LB data, Armor requests (~50 M), Memorystore 5 GB HA, logs | 100–120 |
| **Incremental** | **≈ $450–550** |

The pay-per-use model means the peak capacity is **not** paid for the other 50 weeks; holding the peak profile all
year would cost ≈ $2–2.5 k/month.

### 9.5 LLM spend (largest line, same on every cloud)

Illustrative: ≈ $0.06/session (~6 turns × ~3 calls on `fast` profiles) ⇒ Phase 1 ≈ **$1.8 k/mo**, Phase 2 ≈ **$36 k/mo**,
peak window ≈ **$170 k**. Controls: `SESSION_MAX_COST_USD`, LiteLLM budgets, cheap `router` profile, prompt caching.
GCP-specific: route Claude and Gemini through **Vertex AI** in LiteLLM to use committed spend, keep data in your
project, and buy **provisioned throughput** for the peak window. Measure real numbers from LiteLLM spend logs in staging.

---

## 10. Implementation checklist

- [ ] Bootstrap: projects, APIs, GCS state, WIF pool/provider, per-env deploy SAs, GitHub environments
- [ ] P1–P8 code changes (Firestore session store first)
- [ ] `modules/platform` + dev/staging/prod roots; Terraform/Release ownership split (§3.1)
- [ ] `deploy/cloudrun/*.yaml` templates + `render-revision.sh`, `tag-url.sh`, `canary.sh`
- [ ] `build.yml`, `deploy-gcp.yml`, `release.yml`; extend `ci.yml`/`terraform.yml` matrices
- [ ] Renovate, `drift.yml`, weekly rebuild
- [ ] Profiles, calendar, `capacity.yml`, alert policies → Pub/Sub → relay → dispatch
- [ ] Billing budget + alerts (50/80/100 % + forecast) per project
- [ ] k6 load test, rollback drill, cold-start P95 check at scale-from-1
