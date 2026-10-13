output "alb_dns_name" {
  description = "DNS do ALB (alvo de CNAME/ALIAS para chat e admin)."
  value       = aws_lb.this.dns_name
}

output "alb_zone_id" {
  description = "Zone ID do ALB (p/ ALIAS Route53)."
  value       = aws_lb.this.zone_id
}

output "alb_arn" {
  description = "ARN do ALB."
  value       = aws_lb.this.arn
}

output "cluster_name" {
  description = "Nome do cluster ECS."
  value       = aws_ecs_cluster.this.name
}
