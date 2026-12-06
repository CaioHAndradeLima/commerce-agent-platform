# AWS publish — Terraform

Built from community-maintained registry modules instead of hand-written resources:

| Concern | Module | Upstream reference |
| --- | --- | --- |
| VPC (2 AZ, single NAT) | `terraform-aws-modules/vpc/aws ~> 6.9` | ECS module `examples/fargate` |
| ECS cluster + Fargate services (Service Connect) | `terraform-aws-modules/ecs/aws ~> 7.7` (`modules/cluster`, `modules/service`) | `examples/fargate` |
| ALB (`/v1/*` → agent-api, `/mcp*` → mcp-server, `/*` → web) | `terraform-aws-modules/alb/aws ~> 10.5` | `examples/fargate` |
| ECR per image | `terraform-aws-modules/ecr/aws ~> 3.2` | |
| Secrets Manager (provider keys, LiteLLM master key, MCP tokens) | `terraform-aws-modules/secrets-manager/aws ~> 2.2` | |
| DocumentDB (optional, `enable_documentdb`) | `cloudposse/documentdb-cluster/aws ~> 1.1` | |
| Bootstrap state bucket + GitHub OIDC role | `terraform-aws-modules/s3-bucket`, `terraform-aws-modules/iam` (`iam-oidc-provider`, `iam-role`) | IAM module `examples/iam-oidc-provider` |

State locking uses S3-native lockfiles (`use_lockfile = true`, Terraform ≥ 1.10) — no DynamoDB table.

## Layout

```text
bootstrap/            # once per account: S3 state bucket + GitHub OIDC deploy role
environments/dev/     # VPC, ALB, ECS cluster, one Fargate service per container, ECR, secrets, alarm
```

Services reach each other at the same hostnames as `infra/local/docker-compose.yml`
(`http://mock-catalog:8001`, `http://agent-api:8020`, …) via ECS Service Connect.

## First-time setup

```bash
make aws-bootstrap                     # outputs state_bucket, github_deploy_role_arn
# edit environments/dev/backend.hcl → bucket
make aws-init && make aws-plan && make aws-apply
aws secretsmanager put-secret-value --secret-id commerce-agent-platform/dev/openai-api-key --secret-string "$OPENAI_API_KEY"
# repeat for anthropic-api-key, litellm-master-key, mcp-auth-token, mcp-associate-token
```

## CI/CD

Set repository variables `AWS_REGION`, `AWS_DEPLOY_ROLE_ARN` (bootstrap output), `TF_STATE_BUCKET`.

- `.github/workflows/publish.yml` — on `main`: build all images (OIDC → ECR, tags `<sha>` + `latest`), then `terraform apply -var image_tag=<sha>` and smoke `GET /v1/healthz`.
- `.github/workflows/terraform.yml` — `terraform plan` on PRs touching `infra/terraform/**`.
- `.github/workflows/ci.yml` — `terraform fmt -check` + `validate` for both roots on every PR (no AWS creds needed).

Validate locally without installing Terraform: `make tf-validate`.

## Outputs

| Output | Consumer |
| --- | --- |
| `public_url` / `agent_api_url` | smoke tests, eval `AGENT_API_URL` |
| `ecr_repository_urls` | publish workflow |
| `ecs_cluster_name`, `ecs_service_names` | ops / forced redeploys |

## Destroy (non-prod only)

```bash
make aws-destroy
```
