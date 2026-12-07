# Deployment plan — AWS (ECS Fargate · Terraform · GitHub Actions · Canary)

> Status: **plan**. Builds on what already exists in `infra/terraform/aws/` (VPC, ALB, ECS Fargate + Service
> Connect, ECR, Secrets Manager, optional DocumentDB) and `.github/workflows/{ci,publish,terraform}.yml`.
> Sibling plans: [`gcp.md`](gcp.md), [`azure.md`](azure.md) — same release model, different cloud primitives.

---

## 0. TL;DR

| Topic | Decision |
|---|---|
| Compute | **ECS Fargate on Graviton (ARM64)**, one service per container (keeps compose hostnames via Service Connect) |
| Entry | ALB (+ CloudFront/WAF in Phase 2) — `/v1/*` agent-api, `/mcp*` mcp-server, `/*` web |
| Session state | **DynamoDB on-demand** (replaces in-process `Map`) — required before >1 replica / canary |
| RAG vectors | Phase 1: Qdrant **sidecar in the rag-service task** loading a CI-built snapshot · Phase 2: managed Qdrant Cloud (AWS region) or OpenSearch Serverless |
| IaC | Terraform ≥ 1.14, S3 backend with native lockfile, one root per env (`dev`, `staging`, `prod`) |
| CI/CD | GitHub Actions + OIDC (no static keys); build once → promote the **same digest** dev → staging → prod |
| Release | **ECS native CANARY deployment** (5% → 100% with bake time) + CloudWatch alarm rollback + eval gate on test listener |
| Scaling | 3 layers: target tracking (reactive) · predictive + scheduled (calendar) · alert-driven **capacity profile** switch |
| Updates | Renovate (TF providers/modules, Actions, base images, npm) + nightly drift detection + weekly image rebuild |
| Cost | Dev ≈ **$90–120/mo** · Prod Phase 1 ≈ **$230–260/mo** · Phase 2 ≈ **$800–950/mo** · 2-week peak ≈ **+$450** (infra only; LLM tokens separate, §9.5) |

---

## 1. Target architecture

### 1.1 Phase 1 — "start small" (prod)

```text
                         Internet
                            │
                   ┌────────▼────────┐        Route 53 (zone)  +  ACM cert (free)
                   │   ALB (HTTPS)   │        WAF web ACL (rate-limit + AWS managed core rules)
                   └──┬──────┬────┬──┘
          /v1/*  ┌────┘      │    └────┐  /*
                 │        /mcp*        │
     ┌───────────▼──┐  ┌─────▼──────┐  ┌▼──────────┐
     │ agent-api    │  │ mcp-server │  │   web     │     ◄── public target groups (blue/green pairs
     │ 2× .5vCPU/1G │  │ 1× .25/.5G │  │ 2× .25/.5G│         for canary, see §4)
     └──┬────┬──────┘  └─────┬──────┘  └───────────┘
        │    │  Service Connect (http://<name>:<port>, same as docker-compose)
        │    └─────────────────────────────────────────────────┐
        ▼                                                      ▼
 ┌──────────────┐  ┌───────────┐ ┌─────────┐ ┌───────────────┐ ┌───────────────────────┐
 │search-service│  │recs-svc   │ │personal.│ │ rag-service   │ │ litellm-gateway       │
 │ 1× .25/.5G   │  │1× .25/.5G │ │1× .25/.5│ │ + qdrant      │ │ 2× .5vCPU/1G          │
 └──────┬───────┘  └─────┬─────┘ └────┬────┘ │   sidecar     │ └──────────┬────────────┘
        │                │            │      │ (snapshot     │            │
        ▼                ▼            ▼      │  from S3)     │            │  NAT GW (1)
 ┌─────────────────────────────────────────┐ └───────────────┘            ▼
 │ mocks task (catalog+ims+oms+customer)   │                    OpenAI / Anthropic /
 │ 1 task, 4 containers, FARGATE_SPOT      │                    Bedrock (VPC endpoint)
 └─────────────────────────────────────────┘
        ┌───────────────┐   ┌──────────────────┐   ┌────────────────────────────┐
        │ DynamoDB      │   │ Secrets Manager  │   │ CloudWatch logs/metrics/   │
        │ sessions (OD) │   │ LLM + MCP keys   │   │ alarms · X-Ray (optional)  │
        └───────────────┘   └──────────────────┘   └────────────────────────────┘
   VPC 10.20.0.0/16 · 2 AZ · private subnets for tasks · 1 NAT GW (2 in Phase 2)
```

### 1.2 Phase 2 — scale (when any trigger in §7.4 fires)

```text
  Users ─► CloudFront (static web from S3, cache) ─► WAF ─► ALB ─► agent-api (2..40, ARM, 1vCPU/2G)
                                                              ├─► mcp-server (1..6)
                                                              └─► litellm-gateway (2..12)
  Data plane:  DynamoDB (OD → provisioned+autoscaling when steady) · ElastiCache Valkey (L0 cache, rate limits)
               Qdrant Cloud on AWS (HA, 3 nodes) or OpenSearch Serverless (vector collection)
  Network:     NAT GW per AZ · VPC endpoints (ECR, S3, Secrets, Logs, Bedrock) once NAT data > ~300 GB/mo
  Real client: mocks removed, Service Connect URLs point at client IMS/OMS/PIM via PrivateLink / VPN
```

---

## 2. Prerequisites (code/infra changes before first prod deploy)

| # | Change | Why | Where |
|---|---|---|---|
| P1 | Move sessions from `const sessions = new Map()` to a `SessionStore` interface with a **DynamoDB** impl (TTL attribute for GC) | With in-memory state, a second replica, a canary or a task restart = lost/404 sessions | `apps/agent-api/src/app.ts:15`, `session-store.ts` |
| P2 | Session state carries `schema_version`; N and N-1 releases must read each other's records | During canary one conversation can hit both versions | `session-store.ts` |
| P3 | Compile TS at build (`tsc`/`esbuild`) instead of `tsx` at runtime; multi-arch build (`linux/amd64,linux/arm64`) | Faster start (matters for scale-out), Graviton = ~20% cheaper | `infra/docker/Dockerfile`, workflows |
| P4 | Graceful shutdown: on `SIGTERM` stop accepting, finish in-flight turns (≤ 60 s), then exit; `stopTimeout = 90` | Scale-in, Spot interruption (2-min notice) and canary drain without cutting turns | all `main.ts` |
| P5 | RAG snapshot pipeline: CI runs `pnpm rag:ingest` against an ephemeral Qdrant, exports a snapshot to S3; sidecar restores it on boot | Makes Qdrant stateless in Phase 1 (corpus is small, read-only policies) | `packages/pipelines`, new init container |
| P6 | Emit `in_flight_turns`, `turn_latency_ms`, `llm_cost_usd`, `llm_fallback_total` (CloudWatch EMF) and a `X-Release` response header | Scaling signal + canary analysis | `apps/agent-api` |
| P7 | ECR repositories → `IMMUTABLE` tags, deploy by digest; drop the `latest` tag | Reproducible promotion and rollback | `environments/*/main.tf`, `publish.yml` |

---

## 3. Repository & Terraform layout

```text
infra/terraform/aws/
├── bootstrap/                    # exists: S3 state bucket + GitHub OIDC role (add per-env roles)
├── modules/
│   └── platform/                 # NEW: today's environments/dev/main.tf moved here as a module
│       ├── network.tf            # VPC, NAT, endpoints (toggle)
│       ├── edge.tf               # ALB, listeners (prod + test), WAF, CloudFront (toggle)
│       ├── services.tf           # ECS cluster + for_each services, canary deployment config
│       ├── scaling.tf            # target tracking, predictive, scheduled actions, per profile
│       ├── data.tf               # DynamoDB sessions, ElastiCache (toggle), S3 rag snapshots
│       ├── observability.tf      # alarms used by canary rollback + scaling escalation
│       └── profiles.tf           # capacity_profile → sizes map (baseline / busy / peak)
└── environments/
    ├── dev/        main.tf → module "platform" { capacity_profile = "dev" ... }
    ├── staging/
    └── prod/

deploy/
└── capacity-calendar.yaml        # shared with gcp/azure: known peak windows (see §6.3)

.github/workflows/
├── ci.yml              (exists)  typecheck, tests, eval-stub, tf fmt/validate
├── terraform.yml       (exists)  plan on PR → add plan as PR comment, matrix over envs
├── build.yml           NEW       build once, multi-arch, SBOM, cosign sign, push ECR by digest
├── deploy-aws.yml      NEW       reusable (workflow_call): env + digest → terraform apply → canary watch
├── release.yml         NEW       main → dev (auto) → staging (auto + live eval) → prod (approval)
├── capacity.yml        NEW       hourly cron + repository_dispatch: switch capacity profile
├── drift.yml           NEW       nightly terraform plan -detailed-exitcode → issue on drift
└── publish.yml         (replace) superseded by build.yml + release.yml
```

State: `s3://<state-bucket>/<env>/terraform.tfstate`, `use_lockfile = true`, bucket versioning on.
Auth: one IAM role per environment trusted by GitHub OIDC with `sub = repo:<owner>/<repo>:environment:<env>`
(prod role only assumable from the `prod` GitHub environment, which requires reviewers).

---

## 4. Release plan — canary

### 4.1 Pipeline

```text
 PR ──► ci.yml ─────────────► terraform.yml ─────────────► review + merge
        typecheck/test         plan (dev, staging, prod)
        eval:stub              posted as PR comment
        tf fmt/validate
                                         merge to main
                                               │
                                               ▼
 ┌──────────────────────────── release.yml ──────────────────────────────────────────────┐
 │                                                                                       │
 │  build.yml ──► sha256:abc… (12 images, arm64+amd64, SBOM, cosign signature, Trivy)   │
 │      │                                                                                │
 │      ▼                                                                                │
 │  DEV      terraform apply (image digests) ─► rolling ─► smoke /v1/healthz             │
 │      │                                                                                │
 │      ▼                                                                                │
 │  STAGING  terraform apply ─► CANARY 10% → 100% (fast bake 5 min) ─► pnpm eval:all     │
 │      │                                                   (LLM-as-judge, live)         │
 │      ▼                                                                                │
 │  PROD     ⏸ GitHub environment approval (or tag vX.Y.Z via release-please)            │
 │           terraform apply ─► ECS CANARY deployment (below)                            │
 └───────────────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 Prod canary timeline (ECS native `CANARY` strategy, ALB with two target groups per public service)

```text
 traffic to
 new version
 100% ┤                                                        ┌──────────── promote ✓
      │                                                        │
  50% ┤                                                        │      (LINEAR variant:
      │                                                        │       10→25→50→100)
   5% ┤          ┌─────────────────────────────────────────────┘
   0% ┼──────────┘
      └──────────┬──────────────┬──────────────────────────────┬──────────────► time
        test     │ PRE_SCALE_UP │  bake 30 min @5%              │ bake 10 min, old
        listener │ hook: smoke  │  alarms watched continuously: │ tasks kept warm then
        :8443    │ + eval:llm   │   • 5xx rate  > 1 %           │ drained
                 │ on canary    │   • P95 turn  > 8 s  (§19.3)  │
                 │ (Lambda/GHA) │   • llm_fallback_rate > 5 %   │
                 │              │   • cost/session > 1.2× base  │
                 │              │  ANY alarm ─► automatic       │
                 │              │  ROLLBACK to previous TG (≈1m)│
```

- **Public services** (agent-api, mcp-server, web): ALB prod listener + **test listener** (`:8443`, restricted to
  the GitHub runner/VPN IP set). The `POST_TEST_TRAFFIC_SHIFT` lifecycle hook (Lambda) triggers the eval job
  (`AGENT_API_URL=https://<alb>:8443 pnpm eval:llm`) and only returns `SUCCEEDED` if the judge pass rate ≥ the
  baseline stored in S3.
- **Internal services** (search, recs, rag, litellm…): same `CANARY` strategy through Service Connect.
- **Session stickiness**: enable target-group stickiness on the weighted forward action so one shopper stays on one
  version for 1 h; P2 (schema compatibility) still required as a safety net.
- **Prompt/model-only changes** (`agents/config/**`) go through the exact same flow — they are baked into the image.
- **Manual rollback**: `gh workflow run deploy-aws.yml -f env=prod -f digest=<previous>` (previous digest is kept as
  a terraform output + GitHub deployment record).

### 4.3 Terraform sketch (verify argument names against the pinned `hashicorp/aws` 6.x provider)

```hcl
resource "aws_ecs_service" "this" {
  # … (or the ecs/service module's deployment_configuration passthrough)
  deployment_configuration {
    strategy             = "CANARY"
    bake_time_in_minutes = 10
    canary_configuration {
      canary_percent              = 5
      canary_bake_time_in_minutes = 30
    }
    lifecycle_hook {
      hook_target_arn  = aws_lambda_function.canary_gate.arn
      role_arn         = aws_iam_role.ecs_hooks.arn
      lifecycle_stages = ["POST_TEST_TRAFFIC_SHIFT"]
    }
  }
  deployment_alarms {
    alarm_names = [for a in aws_cloudwatch_metric_alarm.canary : a.alarm_name]
    enable      = true
    rollback    = true
  }
  deployment_circuit_breaker { enable = true, rollback = true }
}
```

On AWS **Terraform owns the image digest** (the deploy is literally `terraform apply -var-file=release.auto.tfvars`),
so there is no split ownership between Terraform and the deploy tool, unlike GCP/Azure.

---

## 5. "Always up to date"

```text
            ┌─────────────── Renovate (GitHub App) ───────────────┐
            │ terraform: hashicorp/aws, modules (vpc, ecs, alb…)   │──► PR ─► ci + plan ─► auto-merge (patch/minor, dev)
            │ github-actions: pinned by SHA                        │                       manual (major)
            │ docker: node:24-slim, nginx, qdrant, litellm digests │
            │ npm: pnpm catalog groups                             │
            │ terraform_version in .terraform-version              │
            └──────────────────────────────────────────────────────┘
  weekly  cron  ─► build.yml (no code change) ─► rebuild on patched base images ─► normal canary release
  nightly cron  ─► drift.yml: plan -detailed-exitcode per env ─► exit 2 ⇒ open/update "Drift: <env>" issue
  daily   cron  ─► ECR scan findings (Inspector) CRITICAL ⇒ issue + Slack
```

- `.terraform.lock.hcl` committed with `linux_amd64`, `darwin_arm64` hashes (`terraform providers lock -platform=…`).
- Fargate platform version `LATEST`; Graviton images rebuilt weekly so OS patches flow continuously.
- Manual changes in the console are treated as drift and reverted by the next apply.

---

## 6. Scalability — start small, scale automatically, pay for peaks only when they happen

### 6.1 Three layers of automatic scaling

```text
 Layer 3  ESCALATION (minutes→hours)  CloudWatch anomaly alarm / forecast ─► EventBridge ─► API destination
          "change the hardware"         ─► GitHub repository_dispatch ─► capacity.yml ─► terraform apply
                                        capacity_profile = busy | peak   (bigger tasks, higher max, Valkey on,
                                                                          NAT per AZ, LiteLLM TPM limits ↑)
 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 2  PREDICTIVE + SCHEDULED      ECS predictive scaling (learns daily/weekly pattern, 14 days history)
          (hours→days)                Scheduled actions generated from deploy/capacity-calendar.yaml
 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
 Layer 1  REACTIVE (seconds→minutes)  Target tracking:  agent-api  in_flight_turns/task = 15
                                                        litellm    CPU 60 %
                                                        web/mcp    ALBRequestCountPerTarget = 500
                                      Step scaling: P95 turn latency > 6 s ⇒ +50 % tasks
                                      Capacity: FARGATE base=2 on-demand, burst FARGATE_SPOT weight 3
```

### 6.2 Capacity profiles (`modules/platform/profiles.tf`)

| Service | dev (office hours only) | baseline (Phase 1) | busy | peak |
|---|---|---|---|---|
| agent-api | 1 × .5/1G, 0 at night | min 2 / max 6 · .5/1G | min 4 / max 20 · 1/2G | min 10 / max 40 · 1/2G |
| litellm-gateway | 1 × .5/1G | min 2 / max 4 | min 3 / max 8 | min 6 / max 12 · 1/2G |
| search / recs / personalization | 1 × .25/.5G | min 1 / max 3 | min 2 / max 6 | min 4 / max 12 |
| rag-service + qdrant | 1 | min 1 / max 3 | min 2 / max 6 | min 3 / max 8 (or Qdrant Cloud) |
| web / mcp-server | 1 | min 2 / max 4 · min 1 / max 2 | 2/8 · 1/4 | 4/12 · 2/6 |
| Spot share for burst | 100 % Spot | 0 % | 50 % | 75 % |
| NAT gateways | 1 | 1 | 2 | 2 |
| ElastiCache Valkey | off | off | on (t4g.small ×2) | on (r7g.large ×2) |
| LiteLLM rate limits (RPM/TPM) | low | 1× | 3× | 8× (request quota raise in advance) |

Dev: scheduled actions set `desired = 0` from 20:00 to 08:00 and on weekends (≈ 65 % compute saving).

### 6.3 Detection → action flow

```text
   deploy/capacity-calendar.yaml                       CloudWatch
   ┌──────────────────────────────┐        ┌──────────────────────────────────────┐
   │ - name: black-friday          │        │ RequestCount anomaly band (2σ)        │
   │   start: 2027-11-24T00:00-05  │        │ in_flight_turns forecast > busy max   │
   │   end:   2027-12-01T23:59-05  │        │ P95 turn latency > 8 s for 10 min     │
   │   profile: peak               │        │ Spot interruption rate high           │
   │ - name: weekday-evening       │        └──────────────────┬───────────────────┘
   │   cron: "0 18 * * 1-5"        │                           │ alarm
   │   duration: 5h                │                           ▼
   │   profile: busy               │                EventBridge rule ─► API destination
   └──────────────┬────────────────┘                (GitHub App token in Secrets Manager)
                  │ hourly cron                               │ repository_dispatch: capacity-escalate
                  ▼                                           ▼
           ┌──────────────────────────── capacity.yml ─────────────────────────────┐
           │ desired = max(calendar_profile, alert_profile, vars.CAPACITY_FLOOR)   │
           │ if desired == current → exit                                          │
           │ guardrails: monthly budget forecast < ceiling, only known profiles,   │
           │             max 1 step up per 15 min, step down only after 6 h calm   │
           │ terraform apply -var capacity_profile=$desired  (current digests)     │
           │ gh variable set CAPACITY_PROFILE=$desired --env prod                  │
           │ Slack: "prod → peak (reason: anomaly RequestCount 3.1σ)"              │
           └───────────────────────────────────────────────────────────────────────┘
```

All applies (deploy + capacity) share `concurrency: tf-aws-prod` so they never race on state, and the release
workflow always reads `vars.CAPACITY_PROFILE` so a deploy during Black Friday does not shrink the fleet.

### 6.4 What a typical year looks like

```text
 tasks (agent-api)
  40 ┤                                                                    ▲ peak profile
     │                                                                   ███ (Black Friday →
  20 ┤                                                    busy           ███  Cyber Monday)
     │          busy (evenings, predictive)              ██ ██          █████
   6 ┤  ▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▂▁▃██▃██▃▁▂▁▂▁▂▁▂▁▃█████▃▁▂▃▅▃▂▁
   2 ┼──────────────────────────────────────────────────────────────────────────────────── baseline min
     Jan   Feb   Mar   Apr   May   Jun   Jul   Aug   Sep   Oct   Nov         Dec
```

---

## 7. Phased rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| **0 — now** | `dev` exists (rolling deploy, auto-apply on main) | — |
| **1 — prod-small** (weeks 1–3) | P1–P7, `modules/platform`, `staging` + `prod` envs, build-once, canary, DynamoDB, WAF, Renovate, drift | 2 clean canaries in prod; rollback drill done; SLO P95 ≤ 8 s for 7 days |
| **2 — autoscale** (weeks 4–5) | Target tracking + predictive + calendar + capacity.yml + escalation path; Spot for burst | Load test (k6) at 10× baseline passes with automatic scale-out and back down |
| **3 — scale** (on trigger) | CloudFront/S3 for web, NAT per AZ, VPC endpoints, Valkey, Qdrant Cloud/OpenSearch, real client integrations via PrivateLink | — |
| **4 — resilience** (optional) | Second region warm standby (DynamoDB global tables, Route 53 failover) | RTO ≤ 1 h tested |

### 7.4 Triggers to move to Phase 3 (any one)

- sustained > 15 agent-api tasks for 7 days, or
- NAT processed data > 300 GB/month (endpoints become cheaper), or
- RAG corpus > 50 k chunks or needs online writes, or
- p95 web asset latency > 300 ms for non-US users.

---

## 8. Security baseline

- GitHub OIDC → per-environment IAM roles; least-privilege (deploy role cannot read secret values).
- Secrets only in Secrets Manager; LLM keys mounted only into `litellm-gateway` (existing design).
- WAF: AWS managed core + known-bad-inputs + rate-based rule per IP (e.g. 300 req / 5 min on `/v1/sessions*`).
- ALB → HTTPS only (ACM), HTTP → 301. Test listener restricted by security group.
- Images signed (cosign) and verified in the deploy job; Trivy gate on CRITICAL.
- `SESSION_MAX_COST_USD` + LiteLLM budgets as a **cost-abuse** control at peak.

---

## 9. Costs (us-east-1, on-demand list prices, USD/month; verify with the AWS Pricing Calculator)

Unit prices used: Fargate ARM $0.03238/vCPU-h, $0.00356/GB-h (≈ $23.6 per vCPU-month, $2.6 per GB-month) ·
ALB $16.4 + LCUs · NAT $32.9 each + $0.045/GB · public IPv4 $3.65 each · Secrets $0.40 each · Logs $0.50/GB.

### 9.1 Dev (office hours only, 1 task per service)

| Item | $/mo |
|---|---|
| Fargate (~4.3 vCPU / 8.5 GB × ~35 % uptime, Spot) | 20–30 |
| ALB + NAT + 2 IPv4 (always on — the fixed floor) | ~57 |
| Logs, ECR, Secrets, DynamoDB | ~10 |
| **Total** | **≈ $90–120** |

### 9.2 Prod Phase 1 (baseline profile)

| Item | Sizing | $/mo |
|---|---|---|
| agent-api | 2 × 0.5 vCPU / 1 GB | 29 |
| litellm-gateway | 2 × 0.5 / 1 | 29 |
| web | 2 × 0.25 / 0.5 | 14 |
| mcp, search, recs, personalization | 4 × 0.25 / 0.5 | 29 |
| rag-service + qdrant sidecar | 1 × 1 vCPU / 2 GB | 29 |
| mocks task (4 containers) | 1 × 0.5 / 1, Spot | 5 |
| ALB (+ ~4 LCU) | | 22 |
| NAT gateway (1) + ~20 GB | | 34 |
| Public IPv4 (ALB, 2 AZ) | | 7 |
| WAF (ACL + 3 rules + requests) | | 10 |
| DynamoDB on-demand, Secrets (6), ECR, Route 53 | | 8 |
| CloudWatch logs (~10 GB) + alarms + EMF metrics | | 15 |
| **Total** | | **≈ $230–260** |

### 9.3 Phase 2 (busy profile as steady state, ~20 k sessions/day)

| Item | $/mo |
|---|---|
| Fargate (agent-api avg 5 × 1/2G, litellm 3, others ×2, 50 % Spot on burst) | 380–450 |
| ALB + WAF + CloudFront | 70–90 |
| NAT ×2 or VPC endpoints | 70–90 |
| ElastiCache Valkey t4g.small × 2 | 47 |
| Qdrant Cloud (small HA) **or** OpenSearch Serverless (≥ 2 OCU ≈ $350) | 60–120 / 350 |
| DynamoDB, logs (~40 GB), X-Ray, misc | 60–90 |
| **Total** | **≈ $800–950** (≈ $1.1 k with OpenSearch) |

### 9.4 Peak window (2 weeks at peak profile, ~10× baseline traffic) — incremental

| Item | ≈ $ for 2 weeks |
|---|---|
| agent-api avg 15 × 1/2G (75 % Spot on the burst part) | 150–200 |
| litellm + supporting services scaled out | 100–150 |
| ALB LCUs, NAT data, Valkey r7g.large, logs | 120–150 |
| **Incremental** | **≈ $400–500** |

Provisioning the peak profile **all year** would cost ≈ $2–2.5 k/month — the elastic design keeps the yearly infra
bill around **$11–13 k** instead of **$25 k+**.

### 9.5 LLM spend (usually the largest line — identical across clouds)

Illustrative only: ~3 LLM calls per turn, ~6 turns per session, ≈ $0.01/turn on `fast` profiles ⇒ ≈ $0.06/session.

| Stage | Sessions/day | LLM $/mo (illustrative) |
|---|---|---|
| Phase 1 | 1 k | ≈ 1.8 k |
| Phase 2 | 20 k | ≈ 36 k |
| Peak (2 weeks) | 200 k | ≈ 170 k for the window |

Controls: `SESSION_MAX_COST_USD`, LiteLLM per-key budgets, `router`/`fast` profiles for cheap steps, prompt caching,
and (AWS-specific) routing Claude through **Amazon Bedrock** in LiteLLM to use committed spend/credits, keep traffic
in-VPC via a Bedrock VPC endpoint and get **provisioned throughput** for the peak window. Measure the real number
from LiteLLM spend logs in staging before committing to a budget.

---

## 10. Implementation checklist

- [ ] P1–P7 code changes (§2)
- [ ] Move `environments/dev/main.tf` → `modules/platform`; create `staging`, `prod` roots
- [ ] Bootstrap: per-env OIDC roles, GitHub environments `dev` / `staging` / `prod` (prod: required reviewers)
- [ ] DynamoDB sessions table (TTL), drop SQLite `MEMORY_DB_PATH=/tmp`
- [ ] ALB test listener + second target group per public service; ECS `CANARY` config + alarms + Lambda hook
- [ ] `build.yml`, `deploy-aws.yml`, `release.yml`; retire `publish.yml`
- [ ] Renovate config, `drift.yml`, weekly rebuild cron
- [ ] `profiles.tf`, `scaling.tf`, `deploy/capacity-calendar.yaml`, `capacity.yml`, EventBridge → GitHub dispatch
- [ ] AWS Budgets: monthly budget + forecast alert at 80 % / 100 %
- [ ] Load test (k6) + rollback drill + Spot interruption drill
