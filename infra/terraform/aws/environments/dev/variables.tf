variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "environment" {
  type    = string
  default = "dev"
}

variable "project_name" {
  type    = string
  default = "commerce-agent-platform"
}

variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
}

variable "image_tag" {
  type        = string
  default     = "latest"
  description = "Tag pushed by the publish workflow for every app image"
}

variable "agent_api_cpu" {
  type    = number
  default = 512
}

variable "agent_api_memory" {
  type    = number
  default = 1024
}

variable "agent_api_desired_count" {
  type    = number
  default = 1
}

variable "session_max_cost_usd" {
  type    = string
  default = "0.25"
}

variable "certificate_arn" {
  type        = string
  default     = ""
  description = "ACM certificate for HTTPS; empty = HTTP-only listener (dev)"
}

variable "enable_documentdb" {
  type        = bool
  default     = false
  description = "Provision DocumentDB for L1/L2 memory (README §3). Off by default in dev for cost."
}

variable "documentdb_instance_class" {
  type    = string
  default = "db.t3.medium"
}

variable "documentdb_instances" {
  type    = number
  default = 1
}
