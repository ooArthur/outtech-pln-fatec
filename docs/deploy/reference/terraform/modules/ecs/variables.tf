variable "name_prefix" {
  description = "Prefixo de nomeação."
  type        = string
}

variable "region" {
  description = "Região AWS (logs)."
  type        = string
}

variable "vpc_id" {
  description = "ID da VPC."
  type        = string
}

variable "public_subnet_ids" {
  description = "Subnets públicas (ALB)."
  type        = list(string)
}

variable "private_subnet_ids" {
  description = "Subnets privadas (tasks)."
  type        = list(string)
}

variable "edge_sg_id" {
  description = "Security Group da borda (ALB)."
  type        = string
}

variable "app_sg_id" {
  description = "Security Group das apps."
  type        = string
}

# ── Hostnames / TLS ──────────────────────────────────────────────────────────
variable "chat_host" {
  description = "Hostname do chat."
  type        = string
}

variable "admin_host" {
  description = "Hostname do admin."
  type        = string
}

variable "certificate_arn" {
  description = "ARN do certificado ACM para o listener HTTPS."
  type        = string
}

# ── Imagens ──────────────────────────────────────────────────────────────────
variable "chat_image" { type = string }
variable "admin_image" { type = string }
variable "rag_image" { type = string }
variable "meilisearch_image" { type = string }

# ── Dimensionamento por serviço (do tier) ────────────────────────────────────
variable "chat" {
  description = "cpu/memory/replicas do chat."
  type = object({
    cpu          = number
    memory       = number
    replicas_min = number
    replicas_max = number
  })
}

variable "admin" {
  type = object({
    cpu          = number
    memory       = number
    replicas_min = number
    replicas_max = number
  })
}

variable "rag" {
  type = object({
    cpu          = number
    memory       = number
    replicas_min = number
    replicas_max = number
  })
}

variable "meilisearch" {
  type = object({
    cpu     = number
    memory  = number
    efs_gib = number
  })
}

# ── Integração com data/ ─────────────────────────────────────────────────────
variable "app_secret_arn" {
  description = "ARN do secret de aplicação (JWT/CREDS/MEILI/DSNs)."
  type        = string
}

variable "rag_db_secret_arn" {
  description = "ARN do secret de credenciais do RAG."
  type        = string
  default     = ""
}

variable "providers_secret_arn" {
  description = "ARN do secret de provedores."
  type        = string
}

variable "meili_efs_id" {
  description = "ID do EFS do MeiliSearch."
  type        = string
}

variable "enable_rag" {
  description = "Provisiona serviço RAG."
  type        = bool
  default     = true
}

variable "litellm_base_url" {
  description = "Base URL do LiteLLM consumido pelo chat."
  type        = string
  default     = ""
}

variable "enable_waf" {
  description = "Anexa WAFv2 ao ALB."
  type        = bool
  default     = false
}

variable "deletion_protection" {
  description = "Deletion protection no ALB."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags comuns."
  type        = map(string)
  default     = {}
}
