# Deployment plan — Microsoft Azure (Container Apps · Terraform · GitHub Actions · Canary)

> Status: **plan**. Mirrors the AWS design in `infra/terraform/aws/` using Azure-native serverless containers.
> Sibling plans: [`aws.md`](aws.md), [`gcp.md`](gcp.md) — same release model, different cloud primitives.

---

## 0. TL;DR

| Topic | Decision |
|---|---|
| Compute | **Azure Container Apps (ACA)**, one container app per service in one environment; Consumption plan first, add **Dedicated workload profiles** for steady/peak load |
| Entry | **Azure Front Door Standard** (TLS, WAF custom rules + rate limiting) — `/v1/*` agent-api, `/mcp*` mcp-server, `/*` web |
| Service-to-service | ACA internal DNS: `http://<app-name>` inside the environment (≈ compose hostnames, port moves to ingress `targetPort`) |
| Session state | **Azure Cosmos DB for NoSQL** (free tier / serverless) with TTL — required before >1 replica / canary / scale-to-zero |
| RAG vectors | Phase 1: Qdrant **sidecar container** in the rag-service app, restored from a CI-built snapshot in Blob Storage · Phase 2: Qdrant Cloud (Azure region) or Azure AI Search vector index |
| IaC | Terraform ≥ 1.14 (`azurerm` 4.x), Azure Storage backend (blob lease locking), one **subscription or resource group per environment** |
| CI/CD | GitHub Actions + **OIDC federated credentials** on a user-assigned managed identity per env (no client secrets) |
| Release | ACA **multiple-revision mode + revision labels + traffic weights** driven by GitHub Actions, gated on Azure Monitor / Application Insights metrics and the LLM eval |
| Scaling | KEDA HTTP/CPU rules (reactive) · **KEDA cron rules** from the calendar (scheduled) · alert-driven **capacity profile** (workload-profile nodes, max replicas) |
| Updates | Renovate + nightly drift detection + weekly image rebuild |
| Cost | Dev ≈ **$10–20/mo** · Prod Phase 1 ≈ **$160–190/mo** · Phase 2 ≈ **$750–950/mo** · 2-week peak ≈ **+$450–550** (infra only; LLM tokens separate, §9.5) |

---

## 1. Target architecture

### 1.1 Phase 1 — "start small" (prod)

```text
                               Internet
                                  │
                ┌─────────────────▼──────────────────┐   Azure DNS + Front Door managed cert
                │ Azure Front Door Standard + WAF    │   WAF custom rules: rate limit /v1/sessions*, geo
                └───┬──────────────┬──────────────┬──┘
             /v1/*  │        /mcp* │              │ /*
     ┌──────────────▼───┐  ┌───────▼─────┐  ┌─────▼────────┐
     │ agent-api        │  │ mcp-server  │  │ web (nginx)  │   external ingress, restricted to the
     │ min 1 · max 6    │  │ min 0·max 2 │  │ min 0·max 4  │   Front Door service tag + X-Azure-FDID header
     │ 0.5 vCPU / 1 Gi  │  │ .25 / .5 Gi │  │ .25 / .5 Gi  │
     └──┬──────┬────────┘  └─────────────┘  └──────────────┘
        │      │      ACA environment (VNet-integrated) — internal DNS http://<app-name>
        │      └───────────────────────────────────────────────────┐
        ▼                                                          ▼
 ┌──────────────┐ ┌──────────┐ ┌────────────┐ ┌─────────────────┐ ┌──────────────────────┐
 │search-service│ │recs-svc  │ │personaliz. │ │ rag-service     │ │ litellm-gateway      │
 │min1 .25/.5Gi │ │min1      │ │ min1       │ │ + qdrant sidecar│ │ min 1 · 1 vCPU/2 Gi  │
 └──────┬───────┘ └────┬─────┘ └─────┬──────┘ │ snapshot ← Blob │ └──────────┬───────────┘
        ▼              ▼             ▼        └─────────────────┘            │ environment outbound
 ┌───────────────────────────────────────────┐                               ▼
 │ mock-catalog · mock-ims · mock-oms ·       │                  OpenAI / Anthropic /
 │ mock-customer (internal, min 1, .25/.5 Gi) │                  Azure AI Foundry
 └───────────────────────────────────────────┘
  ┌──────────────────┐ ┌──────────────┐ ┌───────────────┐ ┌──────────────────────────────────────┐
  │ Cosmos DB NoSQL  │ │ Key Vault    │ │ ACR Basic     │ │ Log Analytics + Application Insights │
  │ sessions (TTL)   │ │ (MI access)  │ │ (MI pull)     │ │ (OpenTelemetry from agent-api)       │
  └──────────────────┘ └──────────────┘ └───────────────┘ └──────────────────────────────────────┘
```

### 1.2 Phase 2 — scale

```text
  Users ─► Front Door (caching for web assets, WAF) ─► ACA environment with WORKLOAD PROFILES
            ├─ Consumption profile ........ web, mcp-server, mocks/low-traffic services (scale to zero)
            └─ Dedicated D4 profile (min 1 .. max N nodes) ... agent-api, litellm-gateway, rag (steady load,
                                                               no cold starts, cheaper per vCPU when busy)
  Data:   Cosmos DB autoscale (or serverless) · Azure Managed Redis (L0 cache, rate limits)
          Qdrant Cloud on Azure (HA)  or  Azure AI Search (vector index)
  Net:    NAT Gateway for static egress IP (client allowlists) · Private Endpoints (Cosmos, KV, ACR)
  LLM:    LiteLLM → Azure AI Foundry deployments with PTUs (provisioned throughput) for peak windows
```

---

## 2. Prerequisites (code/infra changes)

| # | Change | Why |
|---|---|---|
| P1 | Replace `const sessions = new Map()` (`apps/agent-api/src/app.ts:15`) with a `SessionStore` interface + **Cosmos DB** impl (container TTL) | Scale-out, scale-to-zero and canary all lose in-memory sessions |
| P2 | `schema_version` in session docs; N and N-1 releases interoperate | ACA **sticky sessions only work in single-revision mode**, so during a canary one conversation can hit both revisions |
| P3 | Compile TS at build time (no `tsx` at runtime) | Cold start when KEDA scales 0/1 → N |
| P4 | Handle `SIGTERM` (`terminationGracePeriodSeconds` up to 600): drain in-flight turns | Scale-in, revision deactivation |
| P5 | RAG snapshot pipeline → `https://<sa>.blob.core.windows.net/rag-snapshots/<digest>`; init container restores into the Qdrant sidecar | Stateless Qdrant in Phase 1 |
| P6 | Service URLs from env without ports (`MOCK_CATALOG_URL=http://mock-catalog`) — Terraform sets them; ingress `targetPort` = service port | ACA internal ingress listens on 80/443 |
| P7 | OpenTelemetry → Application Insights: `turn_latency_ms`, `in_flight_turns`, `llm_cost_usd`, `llm_fallback_total` with a `release` attribute | Canary analysis per revision + escalation signal |
| P8 | Managed identity auth for Cosmos/Key Vault/Blob (`@azure/identity` `DefaultAzureCredential`) | No connection strings in env |

---

## 3. Repository & Terraform layout

```text
infra/terraform/azure/
├── bootstrap/                   # once per tenant: state storage account (versioning, soft delete),
│                                # per-env user-assigned identity + GitHub federated credentials, RBAC
├── modules/platform/
│   ├── network.tf               # VNet, ACA subnet (/23 consumption-only or /27 workload profiles), NAT GW toggle
│   ├── environment.tf           # azurerm_container_app_environment (+ workload_profile blocks per capacity profile)
│   ├── apps.tf                  # azurerm_container_app for_each (shell: identity, ingress, secrets refs, registry)
│   ├── edge.tf                  # Front Door profile, endpoints, origin groups, routes, WAF policy
│   ├── data.tf                  # Cosmos DB account/db/container (TTL), storage (snapshots), Redis toggle
│   ├── observability.tf         # Log Analytics, App Insights, metric alerts (dynamic thresholds), action groups
│   ├── capacity-relay.tf        # Function App (Flex Consumption) → GitHub repository_dispatch
│   └── profiles.tf              # capacity_profile → workload-profile nodes, min/max replicas, KEDA rules
└── environments/{dev,staging,prod}/

deploy/
├── capacity-calendar.yaml       # shared with aws/gcp
└── containerapps/<app>.yaml     # revision template: image digest, env, resources, scale rules (rendered per profile)

.github/workflows/
├── ci.yml, terraform.yml        # extend matrix with infra/terraform/azure/*
├── build.yml                    # build once → push to ACR (az acr login via OIDC)
├── deploy-azure.yml             # reusable: env + digest → terraform apply → canary rollout
├── release.yml · capacity.yml · drift.yml
```

### 3.1 Ownership split (important)

In ACA the **revision template** contains image, env vars, resources *and* scale rules; any change creates a new
revision. Traffic weights between revisions are the canary mechanism. So:

```text
 Terraform owns ─► environment (incl. workload-profile node min/max), VNet, Front Door, WAF, ACR, Key Vault,
                   Cosmos, storage, identities/RBAC, alerts, and each container app's shell
                   lifecycle { ignore_changes = [template, ingress[0].traffic_weight] }
 Release owns   ─► revision template (deploy/containerapps/<app>.yaml rendered with digest + profile)
                   and traffic weights, via `az containerapp update --yaml` / `az containerapp ingress traffic set`
```

Capacity changes that live in the template (min/max replicas, KEDA rules) are shipped by `capacity.yml` as a
**capacity revision**: same image digest, new scale settings, promoted to 100 % immediately after a health check
(no canary needed — code did not change). Node counts of workload profiles are environment-level, so those stay
pure Terraform.

---

## 4. Release plan — canary

### 4.1 Pipeline

```text
 PR ──► ci.yml ──► terraform.yml (plan per env as PR comment) ──► merge to main
                                    │
                                    ▼
 ┌────────────────────────────── release.yml ──────────────────────────────────────────────┐
 │ build.yml ─► ACR  commerce/agent-api@sha256:abc (SBOM, cosign, Defender/Trivy scan gate) │
 │ DEV      terraform apply ─► new revision 100 % ─► smoke                                   │
 │ STAGING  terraform apply ─► revision label "rc" at 0 % ─► pnpm eval:all on label URL ─► 100%│
 │ PROD     ⏸ approval ─► canary (below)                                                     │
 └──────────────────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 Prod canary (ACA multiple-revision mode)

```text
 step traffic(new) action                                              gate (per revisionName)
 ──── ──────────── ─────────────────────────────────────────────────── ─────────────────────────────────────
  0      0 %       az containerapp update --yaml agent-api.yaml          smoke + pnpm eval:llm against
                   (--revision-suffix <sha7>), label "rc" →             https://agent-api---rc.<env>.<region>
                   traffic pinned: prev=100, rc=0                        .azurecontainerapps.io  (judge ≥ baseline)
  1      5 %       az containerapp ingress traffic set                   15 min — Azure Monitor `Requests`
                   --revision-weight prev=95 rc=5                        (statusCodeCategory, revisionName):
  2     25 %       … prev=75 rc=25                                       5xx < 1 %; App Insights KQL:
  3     50 %       … prev=50 rc=50                                       P95 turn < 8 s, fallback < 5 %,
  4    100 %       … rc=100; previous revision deactivated after 24 h    cost/session ≤ 1.2× baseline
 ────────────────────────────────────────────────────────────────────────────────────────────────────────
 ANY gate fails ─► traffic set prev=100 (seconds) ─► deactivate rc ─► job fails ─► Teams/Slack + deployment=failure

  traffic
  100% ┤                                         ┌────────
   50% ┤                               ┌─────────┘
   25% ┤                     ┌─────────┘
    5% ┤           ┌─────────┘
    0% ┼───────────┘ eval on label URL
       └──────────────────────────────────────────────────► ~60 min
```

Front Door's origin is the app FQDN, which follows the ACA traffic split, so no Front Door change is needed per
release. Internal apps (search, rag, litellm…) use the same script with internal labels.

### 4.3 Workflow sketch (`deploy-azure.yml`, prod job)

```yaml
jobs:
  canary:
    environment: prod
    concurrency: tf-azure-prod
    permissions: { id-token: write, contents: read, deployments: write }
    steps:
      - uses: actions/checkout@v7
      - uses: azure/login@v2
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}          # user-assigned MI with federated credential
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}
      - run: terraform -chdir=infra/terraform/azure/environments/prod apply -auto-approve -var capacity_profile=${{ vars.CAPACITY_PROFILE }}
      - run: scripts/azure/render-revision.sh agent-api "${{ inputs.digest }}" "${{ vars.CAPACITY_PROFILE }}" > /tmp/agent-api.yaml
      - run: az containerapp update -n agent-api -g ${{ vars.AZURE_RG }} --yaml /tmp/agent-api.yaml --revision-suffix ${GITHUB_SHA::7}
      - run: AGENT_API_URL=$(scripts/azure/label-url.sh agent-api rc) pnpm eval:llm
      - run: scripts/canary.sh azure agent-api 5 25 50 100    # traffic set + metric gate per step, auto-rollback
```

(Pin all actions by SHA; Renovate keeps them current. `scripts/canary.sh` is shared with GCP — only the
"set traffic" and "query metrics" functions differ per cloud.)

---

## 5. "Always up to date"

```text
  Renovate ─► PRs: azurerm/azapi providers, modules, actions (SHA-pinned), base images by digest, npm, TF version
  weekly   ─► rebuild images on patched bases ─► normal canary release
  nightly  ─► drift.yml: terraform plan -detailed-exitcode per env ─► issue on drift
  continuous ─► Microsoft Defender for Containers / ACR scanning (or Trivy in CI); CRITICAL blocks promotion
  Azure Policy (via Terraform) ─► allowed regions, no public Cosmos/KV endpoints (Phase 2), required tags
```

ACA itself is managed (no node OS to patch) — the patch surface is the container images, kept fresh by the weekly
rebuild.

---

## 6. Scalability — start small, detect, apply automatically

### 6.1 Three layers

```text
 Layer 3  ESCALATION       Azure Monitor alerts with DYNAMIC THRESHOLDS (ML-based anomaly detection) on Requests,
          (min → hours)    replica count vs max, App Insights P95 ─► Action Group ─► capacity-relay (Function)
                           ─► GitHub repository_dispatch ─► capacity.yml:
                              • terraform apply (workload-profile nodes, Redis tier, Cosmos max RU)
                              • capacity revision (min/max replicas, KEDA thresholds)
 ────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 2  SCHEDULED        KEDA **cron scale rules** rendered from deploy/capacity-calendar.yaml into each
          (hours → days)   template (e.g. Mon–Fri 18:00–23:00 desiredReplicas 4; BF week desiredReplicas 10)
                           — native, no external scheduler needed for recurring windows
 ────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 1  REACTIVE         KEDA HTTP rule: concurrentRequests = 20 per replica (agent-api), CPU 60 % (litellm),
          (seconds)        scale-to-zero for web/mcp in dev; max replicas = cost guardrail
```

### 6.2 Capacity profiles

| Service | dev | baseline (Phase 1) | busy | peak |
|---|---|---|---|---|
| agent-api | min 0 / max 2 | min 1 / max 6 · 0.5/1 Gi | min 3 / max 20 · 1/2 Gi | min 6 / max 40 · 1/2 Gi on Dedicated D4 |
| litellm-gateway | min 0 / max 1 | min 1 / max 4 · 1/2 Gi | min 2 / max 8 | min 4 / max 16 (D4) |
| search / recs / personalization | min 0 | min 1 / max 4 | min 2 / max 8 | min 3 / max 16 |
| rag-service + qdrant | min 0 | min 1 / max 3 | min 2 / max 6 | min 3 / max 10 |
| mocks (×4) | min 0 | min 1 / max 2 | min 1 / max 4 | min 2 / max 8 |
| web / mcp-server | min 0 | 0/4 · 0/2 | 1/8 · 1/4 | 2/12 · 2/6 |
| Dedicated D4 nodes | — | — | 0–2 | 2–8 |
| Redis | off | off | Basic/Balanced small | Standard/HA |
| Azure AI Foundry PTUs | off | off | off | on for the window (reserve ahead) |

### 6.3 Detection → action flow

```text
  deploy/capacity-calendar.yaml ──(render at release + hourly check)──► KEDA cron rules in templates
                                                                       (known windows: no action needed at runtime)
  Azure Monitor dynamic-threshold alert ─► Action Group ─► capacity-relay ─► repository_dispatch ─► capacity.yml
     • Requests anomaly (high sensitivity, 3 of 4 windows)                                         │
     • replicas ≥ 80 % of max for 15 min                                                           │
     • App Insights P95 turn > 8 s for 10 min                                                      ▼
                                   desired = max(calendar, alert, floor) · budget/forecast guardrail ·
                                   1 step up per 15 min · step down after 6 h calm
                                   ├─ terraform apply -var capacity_profile=<desired>   (nodes, Redis, Cosmos)
                                   ├─ capacity revision (same digest) → 100 %           (replicas, KEDA)
                                   └─ gh variable set CAPACITY_PROFILE=<desired>; notify Teams/Slack
```

### 6.4 Year view

```text
 replicas (agent-api)
  40 ┤                                                                     ███  peak (Dedicated D4 nodes)
  20 ┤                                               ██ ██               ▄█████▄
   6 ┤ ▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▃██▃██▃▁▂▁▂▁▂▁▂▁▂▁▂▃█████████▃▂▁   ← KEDA cron (evenings)
   1 ┼─────────────────────────────────────────────────────────────────────────────── baseline min
   0 ┤ (dev: scale to zero)
     Jan  Feb  Mar  Apr  May  Jun  Jul  Aug  Sep  Oct  Nov           Dec
```

---

## 7. Phased rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| **1 — prod-small** (weeks 1–3) | bootstrap (state, MI + federated creds), P1–P8, `modules/platform`, dev/staging/prod, build-once, canary, Cosmos, Front Door + WAF, Renovate, drift | 2 clean prod canaries, rollback drill, P95 ≤ 8 s for 7 days |
| **2 — autoscale** (weeks 4–5) | profiles, KEDA cron from calendar, capacity.yml, dynamic-threshold alerts → relay | k6 at 10× baseline: auto scale-out and back |
| **3 — scale** (on trigger) | workload-profiles environment + Dedicated D4, Redis, Qdrant Cloud / AI Search, Private Endpoints, NAT GW, Foundry PTUs | — |
| **4 — multi-region** (optional) | second ACA environment, Front Door origin group failover, Cosmos multi-region writes | regional failover test |

Phase 3 triggers: agent-api steady > 10 replicas for 7 days (Dedicated profile is cheaper), RAG corpus > 50 k
chunks or online writes, client requires a static egress IP, or compliance requires private endpoints.

---

## 8. Security baseline

- GitHub OIDC → federated credential subject `repo:<owner>/<repo>:environment:prod` on the prod identity only.
- System/user-assigned managed identities for apps: `AcrPull`, Key Vault Secrets User (litellm only for LLM keys),
  Cosmos DB data contributor (agent-api only).
- Public apps accept traffic only from Front Door (`AzureFrontDoor.Backend` service tag + `X-Azure-FDID` check);
  all other apps use internal ingress.
- WAF on Front Door Standard: custom rules (rate limit, geo, bad UA). Managed OWASP rule sets need **Front Door
  Premium** (~$330/mo) — adopt only if compliance requires it.
- Signed images (cosign) verified in the deploy job.

---

## 9. Costs (East US, list prices, USD/month; verify with the Azure Pricing Calculator)

Unit prices used (ACA Consumption): active vCPU $0.000024/s, memory $0.000003/GiB-s, idle (min replicas, not
serving) $0.000003 per vCPU-s and GiB-s (≈ $7.9 per idle vCPU-month or GiB-month), $0.40 per million requests;
monthly free grant 180 k vCPU-s, 360 k GiB-s, 2 M requests. Front Door Standard ≈ $35 base + requests/egress.
Log Analytics ≈ $2.30/GB analytics tier (5 GB/mo free), basic logs tier much lower.

### 9.1 Dev (min 0 everywhere, no Front Door)

| Item | $/mo |
|---|---|
| Container Apps (mostly inside the free grant) | 0–5 |
| ACR Basic | 5 |
| Cosmos DB (free tier: 1000 RU/s + 25 GB) | 0 |
| Log Analytics (≤ 5 GB), Key Vault, storage | 2–10 |
| **Total** | **≈ $10–20** |

### 9.2 Prod Phase 1 (baseline profile, ~1 k sessions/day)

| Item | Sizing | $/mo |
|---|---|---|
| agent-api | min 1 · 0.5 vCPU/1 Gi (idle + active) | 18–22 |
| litellm-gateway | min 1 · 1 vCPU/2 Gi | 25–30 |
| rag-service + qdrant sidecar | min 1 · 1 vCPU/2 Gi total | 25 |
| search, recs, personalization | 3 × min 1 · 0.25/0.5 Gi | 18–20 |
| mocks | 4 × min 1 · 0.25/0.5 Gi | 24 |
| web, mcp-server | min 0 | 1–3 |
| Free grant credit | | −5 |
| Front Door Standard + WAF custom rules + requests | | 35–45 |
| ACR Basic, Key Vault, storage, Cosmos (free tier) | | 7 |
| Log Analytics / App Insights (~10 GB, basic logs for console) | | 8–15 |
| **Total** | | **≈ $160–190** |

Without Front Door (ACA ingress + managed certificate directly) Phase 1 drops to ≈ $125–150, at the cost of no WAF
or rate limiting at the edge. Replacing the mocks with the real client systems saves ~$24.

### 9.3 Phase 2 (busy profile steady, ~20 k sessions/day)

| Item | $/mo |
|---|---|
| Container Apps (Consumption + 1–2 Dedicated D4 nodes for agent-api/litellm) | 450–550 |
| Front Door Standard (more requests/egress, caching) | 50–80 |
| Azure Managed Redis / Cache for Redis (small HA) | 50–100 |
| Qdrant Cloud (small HA) **or** Azure AI Search Basic (S1 if > 15 GB) | 60–120 (S1 ≈ 250) |
| Cosmos DB (autoscale/serverless), Log Analytics (~40 GB), App Insights | 80–120 |
| **Total** | **≈ $750–950** (savings plan for compute: up to ~15–17 %) |

### 9.4 Peak window (2 weeks, peak profile, ~10× Phase 2 traffic) — incremental

| Item | ≈ $ for 2 weeks |
|---|---|
| Extra Dedicated D4 nodes (agent-api + litellm) + consumption bursts | 250–320 |
| Supporting services scaled out | 80–100 |
| Front Door requests/egress, Redis HA tier, Cosmos RU, logs | 120–130 |
| **Incremental** | **≈ $450–550** |

Holding the peak profile all year would cost ≈ $2–2.5 k/month; KEDA cron + alert-driven escalation means you pay
for it only during the window.

### 9.5 LLM spend (largest line, same on every cloud)

Illustrative: ≈ $0.06/session (~6 turns × ~3 calls on `fast` profiles) ⇒ Phase 1 ≈ **$1.8 k/mo**, Phase 2 ≈ **$36 k/mo**,
peak window ≈ **$170 k**. Controls: `SESSION_MAX_COST_USD`, LiteLLM budgets, cheap `router` profile, prompt caching.
Azure-specific: route OpenAI models (and Claude models offered in Azure AI Foundry) through **Foundry deployments**
in LiteLLM to use your Azure commitment (MACC), keep traffic in your tenant, and reserve **PTUs** for the peak window.
Measure real numbers from LiteLLM spend logs in staging.

---

## 10. Implementation checklist

- [ ] Bootstrap: state storage, per-env managed identities + federated credentials, RBAC, GitHub environments
- [ ] P1–P8 code changes (Cosmos session store first)
- [ ] `modules/platform` + dev/staging/prod roots; Terraform/Release ownership split (§3.1)
- [ ] `deploy/containerapps/*.yaml` templates + `render-revision.sh`, `label-url.sh`, shared `canary.sh`
- [ ] `build.yml`, `deploy-azure.yml`, `release.yml`; extend `ci.yml`/`terraform.yml` matrices
- [ ] Renovate, `drift.yml`, weekly rebuild
- [ ] Profiles, KEDA cron rendering from calendar, `capacity.yml`, dynamic-threshold alerts → relay → dispatch
- [ ] Cost Management budget + anomaly alerts per subscription/resource group
- [ ] k6 load test, rollback drill, scale-from-zero latency check
