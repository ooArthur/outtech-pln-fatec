output "mongo_endpoint" {
  description = "Endpoint do DocumentDB (Mongo)."
  value       = aws_docdb_cluster.mongo.endpoint
}

output "postgres_endpoint" {
  description = "Endpoint do Postgres/PGVector (vazio se RAG desabilitado)."
  value       = var.enable_rag ? aws_db_instance.pg[0].address : ""
}

output "redis_endpoint" {
  description = "Endpoint primário do Redis."
  value       = aws_elasticache_replication_group.redis.primary_endpoint_address
}

output "meili_efs_id" {
  description = "ID do EFS do MeiliSearch (vazio se não provisionado)."
  value       = var.provision_efs ? aws_efs_file_system.meili[0].id : ""
}

output "app_secret_arn" {
  description = "ARN do secret de aplicação (JWT/CREDS/MEILI/DSNs)."
  value       = aws_secretsmanager_secret.app.arn
}

output "rag_db_secret_arn" {
  description = "ARN do secret de credenciais do RAG/Postgres."
  value       = var.enable_rag ? aws_secretsmanager_secret.rag_db[0].arn : ""
}

output "providers_secret_arn" {
  description = "ARN do secret de chaves de provedores."
  value       = aws_secretsmanager_secret.providers.arn
}

# Mapa nome->ARN para montar `secrets` nas task definitions ECS.
output "app_secret_keys" {
  description = "Chaves do secret de aplicação (p/ valueFrom nas tasks)."
  value = [
    "JWT_SECRET", "JWT_REFRESH_SECRET", "CREDS_KEY", "CREDS_IV",
    "MEILI_MASTER_KEY", "MONGO_URI", "REDIS_URI",
  ]
}
