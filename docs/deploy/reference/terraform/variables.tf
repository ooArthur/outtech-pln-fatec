# =============================================================================
# AiHub — Variáveis do módulo raiz
# =============================================================================

variable "account_id" {
  description = "ID da conta AWS do cliente onde a stack será provisionada. Usado como guarda (allowed_account_ids) no provider aws — cada cliente tem sua própria conta."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id deve ser um ID de conta AWS com 12 dígitos."
  }
}

variable "tier" {
  description = "Tier de dimensionamento. X (0-50 users, ECS), Y (50-100, ECS), Z (100-300, EKS). Define orquestração, tamanhos, réplicas e Multi-AZ."
  type        = string

  validation {
    condition     = contains(["X", "Y", "Z"], var.tier)
    error_message = "tier deve ser \"X\", \"Y\" ou \"Z\"."
  }
}

variable "project" {
  description = "Prefixo de nomeação dos recursos."
  type        = string
  default     = "aihub"
}

variable "environment" {
  description = "Ambiente alvo (ex.: prod, staging). Compõe nomes e tags."
  type        = string
  default     = "prod"
}

variable "region" {
  description = "Região AWS de deploy."
  type        = string
  default     = "us-east-1"
}

# ── Domínio / hostnames ──────────────────────────────────────────────────────

variable "domain" {
  description = "Domínio base. Hostnames derivados: aihub.<domain> (chat), aihub-admin.<domain> (admin)."
  type        = string
}

variable "chat_subdomain" {
  description = "Subdomínio do chat."
  type        = string
  default     = "aihub"
}

variable "admin_subdomain" {
  description = "Subdomínio do painel admin."
  type        = string
  default     = "aihub-admin"
}

# ── Imagens das aplicações (ECR) ─────────────────────────────────────────────

variable "chat_image" {
  description = "Imagem do container chat (LibreChat/Node)."
  type        = string
}

variable "admin_image" {
  description = "Imagem do container admin (TanStack Start)."
  type        = string
}

variable "rag_image" {
  description = "Imagem do container RAG (Python FastAPI)."
  type        = string
  default     = "ghcr.io/danny-avila/librechat-rag-api-dev-lite:latest"
}

variable "meilisearch_image" {
  description = "Imagem do MeiliSearch (usada como task Fargate nos tiers X/Y)."
  type        = string
  default     = "getmeili/meilisearch:v1.12"
}

# ── TLS / DNS ────────────────────────────────────────────────────────────────

variable "route53_zone_id" {
  description = "Zone ID do Route53 do domínio. Se preenchido, o IaC emite o cert ACM via DNS validation e cria os registros A/ALIAS. Se vazio, usa acm_certificate_arn."
  type        = string
  default     = ""
}

variable "acm_certificate_arn" {
  description = "ARN de um certificado ACM já existente (usado quando route53_zone_id está vazio)."
  type        = string
  default     = ""
}

# ── Rede ─────────────────────────────────────────────────────────────────────

variable "vpc_cidr" {
  description = "CIDR da VPC."
  type        = string
  default     = "10.42.0.0/16"
}

# ── Flags de features ────────────────────────────────────────────────────────

variable "enable_rag" {
  description = "Provisiona RAG (Postgres+PGVector e serviço rag). Habilita file-search/RAG."
  type        = bool
  default     = true
}

variable "enable_waf" {
  description = "Anexa um WAFv2 WebACL à borda. Default por tier (Z liga). Override explícito tem precedência."
  type        = bool
  default     = false
}

variable "enable_deletion_protection" {
  description = "Liga deletion protection em RDS/DocumentDB/ALB. Recomendado em produção."
  type        = bool
  default     = false
}

variable "backup_retention_days" {
  description = "Retenção (dias) de snapshots automáticos de RDS/DocumentDB."
  type        = number
  default     = 7
}

# ── Chaves de provedores de modelo (opcionais; vão p/ Secrets Manager) ───────

variable "openai_api_key" {
  description = "Chave OpenAI (usada pelo RAG p/ embeddings e, opcionalmente, pelo chat). Vazio => secret criado sem valor p/ preenchimento manual."
  type        = string
  default     = ""
  sensitive   = true
}

variable "litellm_master_key" {
  description = "Master key do gateway LiteLLM (endpoint OpenAI-compatível). Vazio => placeholder no secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "litellm_base_url" {
  description = "Base URL do gateway LiteLLM consumido pelo chat (ex.: https://aihub-gateway.<domain>/v1)."
  type        = string
  default     = ""
}

# ── Tags ─────────────────────────────────────────────────────────────────────

variable "tags" {
  description = "Tags comuns aplicadas a todos os recursos."
  type        = map(string)
  default     = {}
}
