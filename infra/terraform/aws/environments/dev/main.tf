# Dev environment — adapted from terraform-aws-modules/ecs `examples/fargate`
# (VPC + ALB + ECS cluster + Fargate services), rolling deploys, Service Connect
# so containers reach each other by the same hostnames as infra/local/docker-compose.yml.

data "aws_availability_zones" "available" {
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

data "aws_caller_identity" "current" {}

locals {
  name = "${var.project_name}-${var.environment}"
  azs  = slice(data.aws_availability_zones.available.names, 0, 2)

  ecr_base = "${data.aws_caller_identity.current.account_id}.dkr.ecr.${var.aws_region}.amazonaws.com/${var.project_name}"

  # Service-Connect URLs — identical to docker compose service names/ports.
  service_urls = {
    MOCK_CATALOG_URL            = "http://mock-catalog:8001"
    MOCK_IMS_URL                = "http://mock-ims:8002"
    MOCK_OMS_URL                = "http://mock-oms:8003"
    MOCK_CUSTOMER_URL           = "http://mock-customer:8004"
    SEARCH_SERVICE_URL          = "http://search-service:8010"
    RECS_SERVICE_URL            = "http://recs-service:8011"
    PERSONALIZATION_SERVICE_URL = "http://personalization-service:8012"
    RAG_SERVICE_URL             = "http://rag-service:8013"
    QDRANT_URL                  = "http://qdrant:6333"
    LITELLM_BASE_URL            = "http://litellm-gateway:4000"
    AGENT_API_URL               = "http://agent-api:8020"
  }

  # image = null → app image from ECR (built by .github/workflows/publish.yml)
  services = {
    mock-catalog            = { port = 8001, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    mock-ims                = { port = 8002, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    mock-oms                = { port = 8003, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    mock-customer           = { port = 8004, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    search-service          = { port = 8010, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    recs-service            = { port = 8011, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    personalization-service = { port = 8012, cpu = 256, memory = 512, image = null, public_path = null, env = {}, secrets = {} }
    rag-service             = { port = 8013, cpu = 512, memory = 1024, image = null, public_path = null, env = { RAG_BACKEND = "qdrant" }, secrets = {} }
    qdrant                  = { port = 6333, cpu = 512, memory = 1024, image = "qdrant/qdrant:v1.20.3", public_path = null, env = {}, secrets = {} }
    litellm-gateway = {
      port = 4000, cpu = 512, memory = 1024, image = null, public_path = null, env = {}
      secrets = {
        OPENAI_API_KEY     = module.secrets["openai-api-key"].secret_arn
        ANTHROPIC_API_KEY  = module.secrets["anthropic-api-key"].secret_arn
        LITELLM_MASTER_KEY = module.secrets["litellm-master-key"].secret_arn
      }
    }
    agent-api = {
      port = 8020, cpu = var.agent_api_cpu, memory = var.agent_api_memory, image = null, public_path = "/v1/*"
      env = {
        AGENT_LLM_MODE       = "gateway"
        SESSION_MAX_COST_USD = var.session_max_cost_usd
        MEMORY_DB_PATH       = "/tmp/agent-memory.sqlite"
      }
      secrets = { LITELLM_API_KEY = module.secrets["litellm-master-key"].secret_arn }
    }
    mcp-server = {
      port = 8030, cpu = 256, memory = 512, image = null, public_path = "/mcp*", env = { MCP_TRANSPORT = "sse" }
      secrets = {
        MCP_AUTH_TOKEN      = module.secrets["mcp-auth-token"].secret_arn
        MCP_ASSOCIATE_TOKEN = module.secrets["mcp-associate-token"].secret_arn
      }
    }
    web = { port = 3000, cpu = 256, memory = 512, image = null, public_path = "/*", env = {}, secrets = {} }
  }

  app_images  = [for k, v in local.services : k if v.image == null]
  public_svcs = { for k, v in local.services : k => v if v.public_path != null }

  # ALB rule priorities: most specific first; web is the catch-all.
  listener_priority = { agent-api = 10, mcp-server = 20, web = 100 }
}

################################################################################
# Network
################################################################################

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 6.9"

  name = local.name
  cidr = var.vpc_cidr

  azs             = local.azs
  private_subnets = [for k, v in local.azs : cidrsubnet(var.vpc_cidr, 4, k)]
  public_subnets  = [for k, v in local.azs : cidrsubnet(var.vpc_cidr, 8, k + 48)]

  enable_nat_gateway = true
  single_nat_gateway = true
}

################################################################################
# Container registry + secrets
################################################################################

module "ecr" {
  source  = "terraform-aws-modules/ecr/aws"
  version = "~> 3.2"

  for_each = toset(local.app_images)

  repository_name                 = "${var.project_name}/${each.key}"
  repository_image_tag_mutability = "MUTABLE"
  repository_force_delete         = var.environment != "prod"
  repository_image_scan_on_push   = true

  repository_lifecycle_policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep last 15 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 15 }
      action       = { type = "expire" }
    }]
  })
}

module "secrets" {
  source  = "terraform-aws-modules/secrets-manager/aws"
  version = "~> 2.2"

  for_each = toset(["openai-api-key", "anthropic-api-key", "litellm-master-key", "mcp-auth-token", "mcp-associate-token"])

  name                    = "${var.project_name}/${var.environment}/${each.key}"
  recovery_window_in_days = var.environment == "prod" ? 30 : 0
  # Values are set out-of-band: aws secretsmanager put-secret-value --secret-id ... --secret-string ...
  secret_string         = "set-me"
  ignore_secret_changes = true
}

################################################################################
# Load balancer (public: web, agent-api /v1/*, mcp-server /mcp*)
################################################################################

module "alb" {
  source  = "terraform-aws-modules/alb/aws"
  version = "~> 10.5"

  name               = local.name
  load_balancer_type = "application"
  vpc_id             = module.vpc.vpc_id
  subnets            = module.vpc.public_subnets

  enable_deletion_protection = var.environment == "prod"

  security_group_ingress_rules = {
    http  = { from_port = 80, to_port = 80, ip_protocol = "tcp", cidr_ipv4 = "0.0.0.0/0" }
    https = { from_port = 443, to_port = 443, ip_protocol = "tcp", cidr_ipv4 = "0.0.0.0/0" }
  }
  security_group_egress_rules = {
    vpc = { ip_protocol = "-1", cidr_ipv4 = module.vpc.vpc_cidr_block }
  }

  listeners = {
    http = {
      port     = 80
      protocol = "HTTP"
      fixed_response = {
        content_type = "text/plain"
        message_body = "not found"
        status_code  = "404"
      }
      rules = {
        for k, v in local.public_svcs : k => {
          priority   = local.listener_priority[k]
          actions    = [{ forward = { target_group_key = k } }]
          conditions = [{ path_pattern = { values = [v.public_path] } }]
        }
      }
    }
  }

  target_groups = {
    for k, v in local.public_svcs : k => {
      backend_protocol     = "HTTP"
      backend_port         = v.port
      target_type          = "ip"
      deregistration_delay = 10
      health_check = {
        enabled             = true
        path                = k == "web" ? "/" : "/v1/healthz"
        matcher             = "200"
        interval            = 30
        timeout             = 5
        healthy_threshold   = 2
        unhealthy_threshold = 3
      }
      create_attachment = false
    }
  }
}

################################################################################
# ECS cluster + services
################################################################################

resource "aws_service_discovery_http_namespace" "this" {
  name        = local.name
  description = "Service Connect namespace for ${local.name}"
}

module "ecs_cluster" {
  source  = "terraform-aws-modules/ecs/aws//modules/cluster"
  version = "~> 7.7"

  name = local.name

  cluster_capacity_providers = ["FARGATE", "FARGATE_SPOT"]
  default_capacity_provider_strategy = {
    FARGATE = { weight = 100, base = 1 }
  }
}

module "service" {
  source  = "terraform-aws-modules/ecs/aws//modules/service"
  version = "~> 7.7"

  for_each = local.services

  name        = each.key
  cluster_arn = module.ecs_cluster.arn

  cpu           = each.value.cpu
  memory        = each.value.memory
  desired_count = each.key == "agent-api" ? var.agent_api_desired_count : 1

  enable_autoscaling     = false
  enable_execute_command = true

  container_definitions = {
    (each.key) = {
      essential = true
      image     = coalesce(each.value.image, "${local.ecr_base}/${each.key}:${var.image_tag}")
      portMappings = [{
        name          = each.key
        containerPort = each.value.port
        hostPort      = each.value.port
        protocol      = "tcp"
      }]
      readonlyRootFilesystem = false
      environment = [
        for k, v in merge(local.service_urls, { PORT = tostring(each.value.port), HOST = "0.0.0.0" }, each.value.env) : { name = k, value = v }
      ]
      secrets = [for k, v in each.value.secrets : { name = k, valueFrom = v }]
    }
  }

  task_exec_secret_arns = values(each.value.secrets)

  service_connect_configuration = {
    namespace = aws_service_discovery_http_namespace.this.arn
    service = [{
      client_alias   = { port = each.value.port, dns_name = each.key }
      port_name      = each.key
      discovery_name = each.key
    }]
  }

  load_balancer = each.value.public_path == null ? null : {
    service = {
      target_group_arn = module.alb.target_groups[each.key].arn
      container_name   = each.key
      container_port   = each.value.port
    }
  }

  subnet_ids = module.vpc.private_subnets
  security_group_ingress_rules = {
    vpc = {
      description = "East-west + ALB"
      from_port   = each.value.port
      ip_protocol = "tcp"
      cidr_ipv4   = module.vpc.vpc_cidr_block
    }
  }
  security_group_egress_rules = {
    all = { ip_protocol = "-1", cidr_ipv4 = "0.0.0.0/0" }
  }
}

################################################################################
# Optional DocumentDB (L1/L2 memory on AWS) — cloudposse/documentdb-cluster
################################################################################

module "documentdb" {
  source  = "cloudposse/documentdb-cluster/aws"
  version = "~> 1.1"

  count = var.enable_documentdb ? 1 : 0

  namespace  = var.project_name
  stage      = var.environment
  name       = "memory"
  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.private_subnets

  allowed_cidr_blocks         = [module.vpc.vpc_cidr_block]
  instance_class              = var.documentdb_instance_class
  cluster_size                = var.documentdb_instances
  master_username             = "commerce"
  manage_master_user_password = true
  skip_final_snapshot         = var.environment != "prod"
}

################################################################################
# Observability — turn latency SLO (README §19.3: P95 ≤ 8s)
################################################################################

resource "aws_cloudwatch_metric_alarm" "agent_api_p95_latency" {
  alarm_name          = "${local.name}-agent-api-p95-latency"
  alarm_description   = "agent-api turn P95 > 8s (README §19.3)"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 2
  threshold           = 8
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions = {
    LoadBalancer = module.alb.arn_suffix
    TargetGroup  = module.alb.target_groups["agent-api"].arn_suffix
  }
}
