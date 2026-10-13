# =============================================================================
# AiHub — Composição: network -> data -> orquestração (ECS p/ X-Y, EKS p/ Z)
# =============================================================================

provider "aws" {
  region = var.region

  # Guarda de segurança: o apply falha imediatamente se as credenciais em uso
  # resolverem para uma conta diferente da esperada — cada cliente tem sua
  # própria conta AWS, e um AWS_PROFILE errado ativo não pode aplicar em
  # silêncio na conta do cliente errado.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = local.common_tags
  }
}

# ── 1. Rede ──────────────────────────────────────────────────────────────────
module "network" {
  source = "./modules/network"

  name_prefix = local.name_prefix
  vpc_cidr    = var.vpc_cidr
  az_count    = local.cfg.multi_az ? 2 : 2 # sempre 2 subnets/AZs; multi_az controla HA dos bancos
  nat_count   = local.cfg.nat_count
  tags        = local.common_tags
}

# ── 2. Dados (bancos + segredos) ─────────────────────────────────────────────
module "data" {
  source = "./modules/data"

  name_prefix        = local.name_prefix
  vpc_id             = module.network.vpc_id
  private_subnet_ids = module.network.private_subnet_ids
  data_sg_id         = module.network.data_sg_id
  app_sg_id          = module.network.app_sg_id

  postgres   = local.cfg.postgres
  documentdb = local.cfg.documentdb
  redis      = local.cfg.redis

  enable_rag = var.enable_rag

  # EFS do MeiliSearch só nos tiers ECS (X/Y); no EKS o storage é in-cluster.
  provision_efs  = local.is_ecs
  efs_subnet_ids = module.network.private_subnet_ids

  backup_retention_days = var.backup_retention_days
  deletion_protection   = var.enable_deletion_protection

  openai_api_key     = var.openai_api_key
  litellm_master_key = var.litellm_master_key

  tags = local.common_tags
}

# ── 3a. Certificado ACM (emitido via DNS validation se houver zona Route53) ──
resource "aws_acm_certificate" "this" {
  count                     = var.route53_zone_id != "" ? 1 : 0
  domain_name               = local.chat_host
  subject_alternative_names = [local.admin_host]
  validation_method         = "DNS"
  lifecycle {
    create_before_destroy = true
  }
  tags = local.common_tags
}

resource "aws_route53_record" "acm_validation" {
  for_each = var.route53_zone_id != "" ? {
    for dvo in aws_acm_certificate.this[0].domain_validation_options : dvo.domain_name => {
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      record = dvo.resource_record_value
    }
  } : {}

  zone_id = var.route53_zone_id
  name    = each.value.name
  type    = each.value.type
  records = [each.value.record]
  ttl     = 60
}

resource "aws_acm_certificate_validation" "this" {
  count                   = var.route53_zone_id != "" ? 1 : 0
  certificate_arn         = aws_acm_certificate.this[0].arn
  validation_record_fqdns = [for r in aws_route53_record.acm_validation : r.fqdn]
}

locals {
  # Cert efetivo: emitido pelo IaC ou ARN externo fornecido.
  certificate_arn = var.route53_zone_id != "" ? aws_acm_certificate.this[0].arn : var.acm_certificate_arn
}

# ── 3b. Orquestração ECS (tiers X/Y) ─────────────────────────────────────────
module "ecs" {
  source = "./modules/ecs"
  count  = local.is_ecs ? 1 : 0

  name_prefix        = local.name_prefix
  region             = var.region
  vpc_id             = module.network.vpc_id
  public_subnet_ids  = module.network.public_subnet_ids
  private_subnet_ids = module.network.private_subnet_ids
  edge_sg_id         = module.network.edge_sg_id
  app_sg_id          = module.network.app_sg_id

  chat_host       = local.chat_host
  admin_host      = local.admin_host
  certificate_arn = local.certificate_arn

  chat_image        = var.chat_image
  admin_image       = var.admin_image
  rag_image         = var.rag_image
  meilisearch_image = var.meilisearch_image

  chat        = local.cfg.chat
  admin       = local.cfg.admin
  rag         = local.cfg.rag
  meilisearch = local.cfg.meilisearch

  app_secret_arn       = module.data.app_secret_arn
  rag_db_secret_arn    = module.data.rag_db_secret_arn
  providers_secret_arn = module.data.providers_secret_arn
  meili_efs_id         = module.data.meili_efs_id

  enable_rag          = var.enable_rag
  litellm_base_url    = var.litellm_base_url
  enable_waf          = local.enable_waf
  deletion_protection = var.enable_deletion_protection

  tags = local.common_tags
}

# ── 3c. Orquestração EKS (tier Z) ────────────────────────────────────────────
module "eks" {
  source = "./modules/eks"
  count  = local.is_eks ? 1 : 0

  name_prefix        = local.name_prefix
  vpc_id             = module.network.vpc_id
  private_subnet_ids = module.network.private_subnet_ids
  public_subnet_ids  = module.network.public_subnet_ids
  app_sg_id          = module.network.app_sg_id

  node_group = local.cfg.eks

  tags = local.common_tags
}

# ── 4. DNS dos hostnames (ALIAS p/ o ALB; só no caminho ECS+Route53) ─────────
resource "aws_route53_record" "chat" {
  count   = local.is_ecs && var.route53_zone_id != "" ? 1 : 0
  zone_id = var.route53_zone_id
  name    = local.chat_host
  type    = "A"
  alias {
    name                   = module.ecs[0].alb_dns_name
    zone_id                = module.ecs[0].alb_zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_record" "admin" {
  count   = local.is_ecs && var.route53_zone_id != "" ? 1 : 0
  zone_id = var.route53_zone_id
  name    = local.admin_host
  type    = "A"
  alias {
    name                   = module.ecs[0].alb_dns_name
    zone_id                = module.ecs[0].alb_zone_id
    evaluate_target_health = true
  }
}
