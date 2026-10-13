# =============================================================================
# AiHub — Outputs do módulo raiz
# =============================================================================

output "orchestrator" {
  description = "Orquestrador efetivo (ecs ou eks) conforme o tier."
  value       = local.cfg.orchestrator
}

output "chat_hostname" {
  description = "Hostname do chat."
  value       = local.chat_host
}

output "admin_hostname" {
  description = "Hostname do admin."
  value       = local.admin_host
}

# ── Borda ────────────────────────────────────────────────────────────────────
output "alb_dns_name" {
  description = "DNS do ALB (tiers ECS). Alvo de CNAME/ALIAS. Vazio no tier EKS."
  value       = local.is_ecs ? module.ecs[0].alb_dns_name : ""
}

output "eks_cluster_endpoint" {
  description = "Endpoint da API do EKS (tier Z). Vazio nos tiers ECS."
  value       = local.is_eks ? module.eks[0].cluster_endpoint : ""
}

output "eks_cluster_name" {
  description = "Nome do cluster EKS (tier Z)."
  value       = local.is_eks ? module.eks[0].cluster_name : ""
}

# ── Bancos ───────────────────────────────────────────────────────────────────
output "mongo_endpoint" {
  description = "Endpoint do DocumentDB (Mongo)."
  value       = module.data.mongo_endpoint
}

output "postgres_endpoint" {
  description = "Endpoint do Postgres/PGVector."
  value       = module.data.postgres_endpoint
}

output "redis_endpoint" {
  description = "Endpoint do Redis."
  value       = module.data.redis_endpoint
}

# ── Segredos ─────────────────────────────────────────────────────────────────
output "app_secret_arn" {
  description = "ARN do secret de aplicação (JWT/CREDS/MEILI/DSNs)."
  value       = module.data.app_secret_arn
}

output "rag_db_secret_arn" {
  description = "ARN do secret de credenciais do RAG."
  value       = module.data.rag_db_secret_arn
}

output "providers_secret_arn" {
  description = "ARN do secret de provedores de modelo."
  value       = module.data.providers_secret_arn
}

# ── TLS ──────────────────────────────────────────────────────────────────────
output "certificate_arn" {
  description = "ARN do certificado ACM em uso."
  value       = local.certificate_arn
}
