output "public_url" {
  value = "http://${module.alb.dns_name}"
}

output "agent_api_url" {
  value = "http://${module.alb.dns_name}"
}

output "ecr_repository_urls" {
  value = { for k, m in module.ecr : k => m.repository_url }
}

output "ecs_cluster_name" {
  value = module.ecs_cluster.name
}

output "ecs_service_names" {
  value = { for k, m in module.service : k => m.name }
}

output "secret_arns" {
  value = { for k, m in module.secrets : k => m.secret_arn }
}
