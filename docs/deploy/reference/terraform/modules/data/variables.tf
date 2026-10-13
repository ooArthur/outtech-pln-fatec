variable "name_prefix" {
  description = "Prefixo de nomeação."
  type        = string
}

variable "vpc_id" {
  description = "ID da VPC."
  type        = string
}

variable "private_subnet_ids" {
  description = "Subnets privadas para os bancos."
  type        = list(string)
}

variable "data_sg_id" {
  description = "Security Group dos bancos."
  type        = string
}

variable "app_sg_id" {
  description = "Security Group das apps (mount targets EFS)."
  type        = string
}

# ── Dimensionamento (vem do tier via main.tf) ────────────────────────────────

variable "postgres" {
  description = "Config do Postgres/PGVector: instance_class, allocated_storage, multi_az."
  type = object({
    instance_class    = string
    allocated_storage = number
    multi_az          = bool
  })
}

variable "documentdb" {
  description = "Config do DocumentDB (Mongo): instance_class, instances, multi_az."
  type = object({
    instance_class = string
    instances      = number
    multi_az       = bool
  })
}

variable "redis" {
  description = "Config do ElastiCache Redis: node_type, num_cache_nodes, multi_az."
  type = object({
    node_type       = string
    num_cache_nodes = number
    multi_az        = bool
  })
}

variable "enable_rag" {
  description = "Provisiona Postgres+PGVector (RAG)."
  type        = bool
  default     = true
}

variable "provision_efs" {
  description = "Cria EFS para MeiliSearch (tiers ECS X/Y). No EKS o storage é gerenciado in-cluster."
  type        = bool
  default     = true
}

variable "efs_subnet_ids" {
  description = "Subnets para os mount targets do EFS (privadas)."
  type        = list(string)
  default     = []
}

variable "backup_retention_days" {
  description = "Retenção de snapshots automáticos."
  type        = number
  default     = 7
}

variable "deletion_protection" {
  description = "Deletion protection em RDS/DocumentDB."
  type        = bool
  default     = false
}

# ── Segredos de provedores (placeholders quando vazios) ──────────────────────

variable "openai_api_key" {
  description = "Chave OpenAI."
  type        = string
  default     = ""
  sensitive   = true
}

variable "litellm_master_key" {
  description = "Master key LiteLLM."
  type        = string
  default     = ""
  sensitive   = true
}

variable "tags" {
  description = "Tags comuns."
  type        = map(string)
  default     = {}
}
