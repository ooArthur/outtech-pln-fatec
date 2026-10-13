# =============================================================================
# data — RDS Postgres+PGVector, DocumentDB (Mongo), ElastiCache Redis,
#        Secrets Manager (app + bancos + provedores) e EFS p/ MeiliSearch.
# =============================================================================

# ── Segredos randômicos da aplicação ─────────────────────────────────────────
# JWT/CREDS/MEILI gerados aqui; o cliente nunca os digita.
resource "random_password" "jwt_secret" {
  length  = 64
  special = false
}

resource "random_password" "jwt_refresh_secret" {
  length  = 64
  special = false
}

# CREDS_KEY = 32 bytes hex (64 chars); CREDS_IV = 16 bytes hex (32 chars).
resource "random_id" "creds_key" {
  byte_length = 32
}

resource "random_id" "creds_iv" {
  byte_length = 16
}

resource "random_password" "meili_master_key" {
  length  = 48
  special = false
}

# ── Credenciais de banco ─────────────────────────────────────────────────────
resource "random_password" "pg_password" {
  length  = 32
  special = false # evita chars problemáticos em DSN
}

resource "random_password" "mongo_password" {
  length  = 32
  special = false
}

# =============================================================================
# PostgreSQL + PGVector (RAG)
# =============================================================================
resource "aws_db_subnet_group" "pg" {
  count      = var.enable_rag ? 1 : 0
  name       = "${var.name_prefix}-pg"
  subnet_ids = var.private_subnet_ids
  tags       = merge(var.tags, { Name = "${var.name_prefix}-pg" })
}

# PGVector requer Postgres >= 15. Engine RDS padrão; a extensão é criada pela app.
resource "aws_db_instance" "pg" {
  count      = var.enable_rag ? 1 : 0
  identifier = "${var.name_prefix}-pgvector"

  engine         = "postgres"
  engine_version = "16"
  instance_class = var.postgres.instance_class

  allocated_storage = var.postgres.allocated_storage
  storage_type      = "gp3"
  storage_encrypted = true

  db_name  = "aihub_rag"
  username = "aihub"
  password = random_password.pg_password.result

  db_subnet_group_name   = aws_db_subnet_group.pg[0].name
  vpc_security_group_ids = [var.data_sg_id]

  multi_az                  = var.postgres.multi_az
  backup_retention_period   = var.backup_retention_days
  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = !var.deletion_protection
  final_snapshot_identifier = var.deletion_protection ? "${var.name_prefix}-pgvector-final" : null

  tags = merge(var.tags, { Name = "${var.name_prefix}-pgvector" })
}

# =============================================================================
# DocumentDB (compatível com Mongo) — banco principal
# =============================================================================
resource "aws_docdb_subnet_group" "mongo" {
  name       = "${var.name_prefix}-mongo"
  subnet_ids = var.private_subnet_ids
  tags       = merge(var.tags, { Name = "${var.name_prefix}-mongo" })
}

resource "aws_docdb_cluster" "mongo" {
  cluster_identifier = "${var.name_prefix}-mongo"
  engine             = "docdb"

  master_username = "aihub"
  master_password = random_password.mongo_password.result

  db_subnet_group_name   = aws_docdb_subnet_group.mongo.name
  vpc_security_group_ids = [var.data_sg_id]

  backup_retention_period   = var.backup_retention_days
  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = !var.deletion_protection
  final_snapshot_identifier = var.deletion_protection ? "${var.name_prefix}-mongo-final" : null

  tags = merge(var.tags, { Name = "${var.name_prefix}-mongo" })
}

resource "aws_docdb_cluster_instance" "mongo" {
  count              = var.documentdb.instances
  identifier         = "${var.name_prefix}-mongo-${count.index}"
  cluster_identifier = aws_docdb_cluster.mongo.id
  instance_class     = var.documentdb.instance_class
  tags               = merge(var.tags, { Name = "${var.name_prefix}-mongo-${count.index}" })
}

# =============================================================================
# ElastiCache Redis — cache, rate-limit, streaming SSE entre réplicas
# =============================================================================
resource "aws_elasticache_subnet_group" "redis" {
  name       = "${var.name_prefix}-redis"
  subnet_ids = var.private_subnet_ids
  tags       = merge(var.tags, { Name = "${var.name_prefix}-redis" })
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id = "${var.name_prefix}-redis"
  description          = "AiHub Redis (${var.name_prefix})"

  node_type          = var.redis.node_type
  engine             = "redis"
  num_cache_clusters = var.redis.num_cache_nodes

  # Multi-AZ exige >= 2 nós (1 primary + replicas).
  automatic_failover_enabled = var.redis.multi_az && var.redis.num_cache_nodes > 1
  multi_az_enabled           = var.redis.multi_az && var.redis.num_cache_nodes > 1

  subnet_group_name  = aws_elasticache_subnet_group.redis.name
  security_group_ids = [var.data_sg_id]

  at_rest_encryption_enabled = true
  transit_encryption_enabled = false # mantém DSN redis:// simples; TLS opcional

  tags = merge(var.tags, { Name = "${var.name_prefix}-redis" })
}

# =============================================================================
# EFS para MeiliSearch (tiers ECS X/Y)
# =============================================================================
resource "aws_efs_file_system" "meili" {
  count          = var.provision_efs ? 1 : 0
  creation_token = "${var.name_prefix}-meili"
  encrypted      = true
  tags           = merge(var.tags, { Name = "${var.name_prefix}-meili" })
}

resource "aws_efs_mount_target" "meili" {
  count           = var.provision_efs ? length(var.efs_subnet_ids) : 0
  file_system_id  = aws_efs_file_system.meili[0].id
  subnet_id       = var.efs_subnet_ids[count.index]
  security_groups = [var.app_sg_id]
}

# =============================================================================
# Secrets Manager
# =============================================================================
locals {
  pg_host    = var.enable_rag ? aws_db_instance.pg[0].address : ""
  pg_port    = var.enable_rag ? aws_db_instance.pg[0].port : 5432
  mongo_host = aws_docdb_cluster.mongo.endpoint
  redis_host = aws_elasticache_replication_group.redis.primary_endpoint_address

  # DSNs montados com as credenciais geradas.
  mongo_uri = "mongodb://aihub:${random_password.mongo_password.result}@${local.mongo_host}:27017/aihub?tls=true&retryWrites=false"
  redis_uri = "redis://${local.redis_host}:6379"
}

# Bundle de segredos da aplicação (consumido por chat/admin/rag).
resource "aws_secretsmanager_secret" "app" {
  name        = "${var.name_prefix}/app"
  description = "Segredos da aplicação AiHub (JWT/CREDS/MEILI/DSNs)."
  tags        = var.tags
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode({
    JWT_SECRET         = random_password.jwt_secret.result
    JWT_REFRESH_SECRET = random_password.jwt_refresh_secret.result
    CREDS_KEY          = random_id.creds_key.hex
    CREDS_IV           = random_id.creds_iv.hex
    MEILI_MASTER_KEY   = random_password.meili_master_key.result
    MONGO_URI          = local.mongo_uri
    REDIS_URI          = local.redis_uri
  })
}

# Credenciais do Postgres/RAG (formato esperado pelo rag_api).
resource "aws_secretsmanager_secret" "rag_db" {
  count       = var.enable_rag ? 1 : 0
  name        = "${var.name_prefix}/rag-db"
  description = "Credenciais Postgres/PGVector do RAG."
  tags        = var.tags
}

resource "aws_secretsmanager_secret_version" "rag_db" {
  count     = var.enable_rag ? 1 : 0
  secret_id = aws_secretsmanager_secret.rag_db[0].id
  secret_string = jsonencode({
    POSTGRES_DB       = "aihub_rag"
    POSTGRES_USER     = "aihub"
    POSTGRES_PASSWORD = random_password.pg_password.result
    DB_HOST           = local.pg_host
    DB_PORT           = tostring(local.pg_port)
  })
}

# Chaves de provedores de modelo. Vazias => placeholder p/ preenchimento manual.
resource "aws_secretsmanager_secret" "providers" {
  name        = "${var.name_prefix}/providers"
  description = "Chaves de provedores de modelo (OpenAI, LiteLLM)."
  tags        = var.tags
}

resource "aws_secretsmanager_secret_version" "providers" {
  secret_id = aws_secretsmanager_secret.providers.id
  secret_string = jsonencode({
    OPENAI_API_KEY     = var.openai_api_key == "" ? "REPLACE_ME" : var.openai_api_key
    LITELLM_MASTER_KEY = var.litellm_master_key == "" ? "REPLACE_ME" : var.litellm_master_key
  })
}
