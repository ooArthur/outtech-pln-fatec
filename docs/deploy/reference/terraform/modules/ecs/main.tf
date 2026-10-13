# =============================================================================
# ecs — Fargate (tiers X/Y): cluster, ALB+listeners+TGs, ACM, task defs,
#       services (chat/admin/rag/meili), service discovery, autoscaling, WAF.
# =============================================================================

data "aws_caller_identity" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id

  # Service discovery: nomes batendo com o deploy/eks (app-meilisearch, app-rag, app-vectordb).
  ns_name     = "${var.name_prefix}.local"
  meili_dns   = "app-meilisearch.${local.ns_name}"
  rag_dns     = "app-rag.${local.ns_name}"
  meili_url   = "http://${local.meili_dns}:7700"
  rag_api_url = "http://${local.rag_dns}:8000"
  chat_origin = "https://${var.chat_host}"
}

# ── Cluster ──────────────────────────────────────────────────────────────────
resource "aws_ecs_cluster" "this" {
  name = var.name_prefix
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags = var.tags
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name       = aws_ecs_cluster.this.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]
  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

# ── Service discovery (Cloud Map) p/ tráfego intra-app ───────────────────────
resource "aws_service_discovery_private_dns_namespace" "this" {
  name = local.ns_name
  vpc  = var.vpc_id
  tags = var.tags
}

resource "aws_service_discovery_service" "meili" {
  name = "app-meilisearch"
  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.this.id
    dns_records {
      type = "A"
      ttl  = 10
    }
    routing_policy = "MULTIVALUE"
  }
  health_check_custom_config { failure_threshold = 1 }
}

resource "aws_service_discovery_service" "rag" {
  count = var.enable_rag ? 1 : 0
  name  = "app-rag"
  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.this.id
    dns_records {
      type = "A"
      ttl  = 10
    }
    routing_policy = "MULTIVALUE"
  }
  health_check_custom_config { failure_threshold = 1 }
}

# ── IAM roles ────────────────────────────────────────────────────────────────
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${var.name_prefix}-ecs-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# Permissão de ler os secrets (injeção via valueFrom).
data "aws_iam_policy_document" "secrets_read" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = compact([
      var.app_secret_arn,
      var.providers_secret_arn,
      var.rag_db_secret_arn,
    ])
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  name   = "${var.name_prefix}-secrets-read"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.secrets_read.json
}

resource "aws_iam_role" "task" {
  name               = "${var.name_prefix}-ecs-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = var.tags
}

# ── Logs ─────────────────────────────────────────────────────────────────────
resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name_prefix}"
  retention_in_days = 30
  tags              = var.tags
}

# ── ALB + listeners + target groups ──────────────────────────────────────────
resource "aws_lb" "this" {
  name               = "${var.name_prefix}-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [var.edge_sg_id]
  subnets            = var.public_subnet_ids

  enable_deletion_protection = var.deletion_protection
  tags                       = var.tags
}

resource "aws_lb_target_group" "chat" {
  name        = "${var.name_prefix}-chat"
  port        = 3080
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"
  health_check {
    path                = "/health"
    matcher             = "200-399"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
  tags = var.tags
}

resource "aws_lb_target_group" "admin" {
  name        = "${var.name_prefix}-admin"
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"
  health_check {
    path                = "/"
    matcher             = "200-399"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
  tags = var.tags
}

# HTTP -> HTTPS redirect
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# HTTPS: default -> chat; host-based rule -> admin
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.chat.arn
  }
}

resource "aws_lb_listener_rule" "admin" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.admin.arn
  }
  condition {
    host_header {
      values = [var.admin_host]
    }
  }
}

# ── WAF (opcional, default no tier Z) ────────────────────────────────────────
resource "aws_wafv2_web_acl" "this" {
  count = var.enable_waf ? 1 : 0
  name  = "${var.name_prefix}-waf"
  scope = "REGIONAL"
  default_action {
    allow {}
  }
  rule {
    name     = "common-rules"
    priority = 1
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name_prefix}-common"
      sampled_requests_enabled   = true
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.name_prefix}-waf"
    sampled_requests_enabled   = true
  }
  tags = var.tags
}

resource "aws_wafv2_web_acl_association" "this" {
  count        = var.enable_waf ? 1 : 0
  resource_arn = aws_lb.this.arn
  web_acl_arn  = aws_wafv2_web_acl.this[0].arn
}

# ── Task definitions ─────────────────────────────────────────────────────────
# Helper: secrets de aplicação como lista valueFrom (ARN:key::).
locals {
  app_secrets = [
    for k in ["JWT_SECRET", "JWT_REFRESH_SECRET", "CREDS_KEY", "CREDS_IV", "MEILI_MASTER_KEY", "MONGO_URI", "REDIS_URI"] :
    { name = k, valueFrom = "${var.app_secret_arn}:${k}::" }
  ]
}

# chat (LibreChat / Node) — porta 3080
resource "aws_ecs_task_definition" "chat" {
  family                   = "${var.name_prefix}-chat"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.chat.cpu
  memory                   = var.chat.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([
    {
      name         = "chat"
      image        = var.chat_image
      essential    = true
      portMappings = [{ containerPort = 3080, protocol = "tcp" }]
      environment = [
        { name = "HOST", value = "0.0.0.0" },
        { name = "PORT", value = "3080" },
        { name = "DOMAIN_CLIENT", value = local.chat_origin },
        { name = "DOMAIN_SERVER", value = local.chat_origin },
        { name = "MEILI_HOST", value = local.meili_url },
        { name = "RAG_API_URL", value = var.enable_rag ? local.rag_api_url : "" },
        { name = "USE_REDIS", value = "true" },
      ]
      secrets = concat(local.app_secrets, [
        { name = "OPENAI_API_KEY", valueFrom = "${var.providers_secret_arn}:OPENAI_API_KEY::" },
        { name = "LITELLM_MASTER_KEY", valueFrom = "${var.providers_secret_arn}:LITELLM_MASTER_KEY::" },
      ])
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "chat"
        }
      }
    }
  ])
  tags = var.tags
}

# admin (TanStack Start) — porta 3000
resource "aws_ecs_task_definition" "admin" {
  family                   = "${var.name_prefix}-admin"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.admin.cpu
  memory                   = var.admin.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([
    {
      name         = "admin"
      image        = var.admin_image
      essential    = true
      portMappings = [{ containerPort = 3000, protocol = "tcp" }]
      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "PORT", value = "3000" },
        { name = "VITE_API_BASE_URL", value = local.chat_origin },
      ]
      # admin compartilha o MongoDB principal.
      secrets = [
        { name = "MONGO_URI", valueFrom = "${var.app_secret_arn}:MONGO_URI::" },
        { name = "SESSION_SECRET", valueFrom = "${var.app_secret_arn}:JWT_SECRET::" },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "admin"
        }
      }
    }
  ])
  tags = var.tags
}

# rag (Python FastAPI) — porta 8000
resource "aws_ecs_task_definition" "rag" {
  count                    = var.enable_rag ? 1 : 0
  family                   = "${var.name_prefix}-rag"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.rag.cpu
  memory                   = var.rag.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  container_definitions = jsonencode([
    {
      name         = "rag"
      image        = var.rag_image
      essential    = true
      portMappings = [{ containerPort = 8000, protocol = "tcp" }]
      environment = [
        { name = "RAG_PORT", value = "8000" },
        { name = "EMBEDDINGS_PROVIDER", value = "openai" },
      ]
      secrets = [
        { name = "DB_HOST", valueFrom = "${var.rag_db_secret_arn}:DB_HOST::" },
        { name = "DB_PORT", valueFrom = "${var.rag_db_secret_arn}:DB_PORT::" },
        { name = "POSTGRES_DB", valueFrom = "${var.rag_db_secret_arn}:POSTGRES_DB::" },
        { name = "POSTGRES_USER", valueFrom = "${var.rag_db_secret_arn}:POSTGRES_USER::" },
        { name = "POSTGRES_PASSWORD", valueFrom = "${var.rag_db_secret_arn}:POSTGRES_PASSWORD::" },
        { name = "RAG_OPENAI_API_KEY", valueFrom = "${var.providers_secret_arn}:OPENAI_API_KEY::" },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "rag"
        }
      }
    }
  ])
  tags = var.tags
}

# meili (MeiliSearch) — porta 7700 + EFS
resource "aws_ecs_task_definition" "meili" {
  family                   = "${var.name_prefix}-meili"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.meilisearch.cpu
  memory                   = var.meilisearch.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  volume {
    name = "meili-data"
    efs_volume_configuration {
      file_system_id     = var.meili_efs_id
      transit_encryption = "ENABLED"
    }
  }

  container_definitions = jsonencode([
    {
      name         = "meilisearch"
      image        = var.meilisearch_image
      essential    = true
      portMappings = [{ containerPort = 7700, protocol = "tcp" }]
      environment = [
        { name = "MEILI_HOST", value = "http://0.0.0.0:7700" },
        { name = "MEILI_NO_ANALYTICS", value = "true" },
        { name = "MEILI_ENV", value = "production" },
      ]
      secrets = [
        { name = "MEILI_MASTER_KEY", valueFrom = "${var.app_secret_arn}:MEILI_MASTER_KEY::" },
      ]
      mountPoints = [{ sourceVolume = "meili-data", containerPath = "/meili_data" }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "meili"
        }
      }
    }
  ])
  tags = var.tags
}

# ── Services ─────────────────────────────────────────────────────────────────
resource "aws_ecs_service" "chat" {
  name            = "chat"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.chat.arn
  desired_count   = var.chat.replicas_min
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [var.app_sg_id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.chat.arn
    container_name   = "chat"
    container_port   = 3080
  }
  depends_on = [aws_lb_listener.https]
  tags       = var.tags
}

resource "aws_ecs_service" "admin" {
  name            = "admin"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.admin.arn
  desired_count   = var.admin.replicas_min
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [var.app_sg_id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.admin.arn
    container_name   = "admin"
    container_port   = 3000
  }
  depends_on = [aws_lb_listener.https]
  tags       = var.tags
}

resource "aws_ecs_service" "rag" {
  count           = var.enable_rag ? 1 : 0
  name            = "rag"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.rag[0].arn
  desired_count   = var.rag.replicas_min
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [var.app_sg_id]
  }
  service_registries {
    registry_arn = aws_service_discovery_service.rag[0].arn
  }
  tags = var.tags
}

resource "aws_ecs_service" "meili" {
  name            = "meili"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.meili.arn
  desired_count   = 1 # stateful single-task (EFS) nos tiers X/Y
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [var.app_sg_id]
  }
  service_registries {
    registry_arn = aws_service_discovery_service.meili.arn
  }
  tags = var.tags
}

# ── Autoscaling do chat (degraus por CPU) ────────────────────────────────────
resource "aws_appautoscaling_target" "chat" {
  max_capacity       = var.chat.replicas_max
  min_capacity       = var.chat.replicas_min
  resource_id        = "service/${aws_ecs_cluster.this.name}/${aws_ecs_service.chat.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

resource "aws_appautoscaling_policy" "chat_cpu" {
  name               = "${var.name_prefix}-chat-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.chat.resource_id
  scalable_dimension = aws_appautoscaling_target.chat.scalable_dimension
  service_namespace  = aws_appautoscaling_target.chat.service_namespace

  target_tracking_scaling_policy_configuration {
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    target_value = 65
  }
}
