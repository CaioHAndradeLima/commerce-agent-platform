SHELL := /bin/bash
COMPOSE := docker compose -f infra/local/docker-compose.yml --env-file .env

.PHONY: help env install dev test eval-stub eval-live local-up local-down local-destroy logs \
        rag-ingest index-catalog memory-gc mcp-dev seed tf-validate \
        aws-bootstrap aws-init aws-plan aws-apply aws-publish aws-destroy

help: ## List targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-16s %s\n", $$1, $$2}'

env: ## Create/update .env interactively
	@scripts/env-init.sh

install: ## pnpm install (frozen lockfile)
	pnpm install --frozen-lockfile

test: ## Unit tests + scenario lint + stub eval
	pnpm test && pnpm test:eval:stub

eval-stub: ## All eval scenarios against in-process stack, rules mode
	pnpm test:eval:stub

eval-live: ## Live judge (needs stack + OPENAI_API_KEY)
	EVAL_LIVE=1 pnpm test:eval:live && pnpm eval:all

dev: ## Run all services locally with hot reload (no Docker; stop the stack first)
	pnpm dev:stack

local-up: ## Build + start full Docker stack and wait for health
	@scripts/local-up.sh

local-down: ## Stop stack
	@scripts/local-down.sh

local-destroy: ## Stop stack and delete volumes
	@scripts/local-destroy.sh

logs: ## Tail stack logs
	$(COMPOSE) logs -f --tail 100

rag-ingest: ## Policies → Qdrant (idempotent) + data/rag/manifest.json
	pnpm rag:ingest

index-catalog: ## Rebuild search-service index from mock-catalog
	pnpm index:catalog

memory-gc: ## Purge expired L0/L1/L2 memory
	pnpm memory:gc

mcp-dev: ## MCP server over stdio
	pnpm --filter @commerce/mcp-server start:stdio

seed: ## Regenerate data/seed/*.json deterministically
	pnpm seed:generate

tf-validate: ## terraform fmt/validate via official Docker image (no local install)
	@for d in bootstrap environments/dev; do \
	  docker run --rm -v "$(CURDIR)/infra/terraform/aws/$$d":/w -w /w hashicorp/terraform:1.14 init -backend=false -input=false >/dev/null && \
	  docker run --rm -v "$(CURDIR)/infra/terraform/aws/$$d":/w -w /w hashicorp/terraform:1.14 validate || exit 1; \
	done

aws-bootstrap: ## Once per account: state bucket + GitHub OIDC role
	@scripts/aws-bootstrap.sh

aws-init: ## terraform init (dev)
	@scripts/aws-init.sh

aws-plan: ## terraform plan (dev)
	@scripts/aws-plan.sh

aws-apply: ## terraform apply (dev)
	@scripts/aws-apply.sh

aws-publish: ## Build/push images to ECR + redeploy
	@scripts/aws-publish.sh

aws-destroy: ## terraform destroy (non-prod)
	@scripts/aws-destroy.sh
