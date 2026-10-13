output "vpc_id" {
  description = "ID da VPC."
  value       = aws_vpc.this.id
}

output "public_subnet_ids" {
  description = "IDs das subnets públicas."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "IDs das subnets privadas."
  value       = aws_subnet.private[*].id
}

output "edge_sg_id" {
  description = "Security Group da borda (ALB/Gateway)."
  value       = aws_security_group.edge.id
}

output "app_sg_id" {
  description = "Security Group das aplicações."
  value       = aws_security_group.app.id
}

output "data_sg_id" {
  description = "Security Group dos bancos."
  value       = aws_security_group.data.id
}

output "azs" {
  description = "AZs em uso."
  value       = local.azs
}
