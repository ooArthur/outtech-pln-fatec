# =============================================================================
# AiHub — FONTE DA VERDADE do dimensionamento por tier
# -----------------------------------------------------------------------------
# Reflete EXATAMENTE a tabela do manual (docs/deploy/README.md §2).
# main.tf seleciona o bloco via: local.cfg = local.tier_config[var.tier]
#
# Convenções:
#   - cpu/memory das tasks ECS em unidades Fargate (cpu: 1024 = 1 vCPU; memory em MiB)
#   - replicas_min/max => desired count + bounds do autoscaling
#   - *_instance_class => instance class RDS/DocumentDB/ElastiCache
#   - multi_az / nat_count / orchestrator controlam topologia de rede e HA
# =============================================================================

locals {
  tier_config = {
    # ── Tier X — 0–50 usuários (PEQUENO) · ECS Fargate · single-AZ ──────────
    X = {
      orchestrator = "ecs"
      multi_az     = false
      nat_count    = 1
      enable_waf   = false

      # Aplicações (Fargate)
      chat = {
        cpu          = 1024 # 1 vCPU
        memory       = 2048 # 2 GB
        replicas_min = 1
        replicas_max = 1
      }
      admin = {
        cpu          = 1024
        memory       = 2048
        replicas_min = 1
        replicas_max = 1
      }
      rag = {
        cpu          = 1024
        memory       = 2048
        replicas_min = 1
        replicas_max = 1
      }
      meilisearch = {
        cpu     = 1024
        memory  = 2048
        efs_gib = 20 # MeiliSearch em Fargate + EFS
      }

      # Dados gerenciados
      postgres = {
        instance_class    = "db.t4g.medium" # 2 vCPU / 4 GB
        allocated_storage = 50
        multi_az          = false
      }
      documentdb = {
        instance_class = "db.t4g.medium"
        instances      = 1
        multi_az       = false
      }
      redis = {
        node_type       = "cache.t4g.micro"
        num_cache_nodes = 1
        multi_az        = false
      }

      # EKS (não usado em X)
      eks = null
    }

    # ── Tier Y — 50–100 usuários (MÉDIO) · ECS Fargate · Multi-AZ no PG ──────
    Y = {
      orchestrator = "ecs"
      multi_az     = true
      nat_count    = 2
      enable_waf   = false

      chat = {
        cpu          = 2048 # 2 vCPU
        memory       = 4096 # 4 GB
        replicas_min = 2    # 2–3 tasks c/ auto-scaling
        replicas_max = 3
      }
      admin = {
        cpu          = 1024
        memory       = 2048
        replicas_min = 1
        replicas_max = 1
      }
      rag = {
        cpu          = 2048
        memory       = 4096
        replicas_min = 1
        replicas_max = 1
      }
      meilisearch = {
        cpu     = 2048
        memory  = 4096
        efs_gib = 50
      }

      postgres = {
        instance_class    = "db.r7g.large" # 2 vCPU / 16 GB
        allocated_storage = 100
        multi_az          = true # Multi-AZ
      }
      documentdb = {
        instance_class = "db.r6g.large"
        instances      = 2 # 1–2 instâncias
        multi_az       = true
      }
      redis = {
        node_type       = "cache.t4g.small"
        num_cache_nodes = 2
        multi_az        = true
      }

      eks = null
    }

    # ── Tier Z — 100–300 usuários (GRANDE) · EKS · Multi-AZ + WAF ───────────
    Z = {
      orchestrator = "eks"
      multi_az     = true
      nat_count    = 2 # 2+ NAT GW
      enable_waf   = true

      # No EKS, chat/admin/rag rodam como Deployments c/ HPA (réplicas abaixo
      # alimentam os manifests/Helm; ver modules/eks). Mantidos aqui como
      # fonte da verdade de réplicas mínimas/máximas por serviço.
      chat = {
        cpu          = 2048
        memory       = 4096
        replicas_min = 3 # 3–6 réplicas c/ HPA
        replicas_max = 6
      }
      admin = {
        cpu          = 1024
        memory       = 2048
        replicas_min = 2
        replicas_max = 2
      }
      rag = {
        cpu          = 2048
        memory       = 4096
        replicas_min = 2 # 2–3 réplicas
        replicas_max = 3
      }
      meilisearch = {
        cpu     = 4096 # 4 vCPU / 8 GB (pod c/ EBS/EFS dedicado)
        memory  = 8192
        efs_gib = 100
      }

      postgres = {
        instance_class    = "db.r7g.xlarge" # 4 vCPU / 32 GB
        allocated_storage = 200
        multi_az          = true
      }
      documentdb = {
        instance_class = "db.r6g.xlarge"
        instances      = 3 # 2–3 instâncias Multi-AZ
        multi_az       = true
      }
      redis = {
        node_type       = "cache.r7g.large" # cluster mode
        num_cache_nodes = 3
        multi_az        = true
      }

      # Managed node group do EKS (tier Z)
      eks = {
        node_instance_type = "m6i.xlarge"
        node_min           = 2
        node_max           = 6
        node_desired       = 3
      }
    }
  }

  # Bloco efetivo do tier escolhido
  cfg = local.tier_config[var.tier]

  is_ecs = local.cfg.orchestrator == "ecs"
  is_eks = local.cfg.orchestrator == "eks"

  # WAF: flag explícita (var) tem precedência sobre o default do tier
  enable_waf = var.enable_waf || local.cfg.enable_waf

  # Hostnames derivados
  chat_host  = "${var.chat_subdomain}.${var.domain}"
  admin_host = "${var.admin_subdomain}.${var.domain}"

  name_prefix = "${var.project}-${var.environment}"

  common_tags = merge(
    {
      Project     = var.project
      Environment = var.environment
      Tier        = var.tier
      ManagedBy   = "terraform"
      Component   = "aihub"
    },
    var.tags,
  )
}
