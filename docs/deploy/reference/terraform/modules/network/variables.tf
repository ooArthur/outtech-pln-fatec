variable "name_prefix" {
  description = "Prefixo de nomeação."
  type        = string
}

variable "vpc_cidr" {
  description = "CIDR da VPC."
  type        = string
}

variable "az_count" {
  description = "Número de AZs (e portanto de subnets por camada). Multi-AZ => 2+."
  type        = number
}

variable "nat_count" {
  description = "Número de NAT Gateways. 1 = econômico (single-AZ egress); 2+ = HA."
  type        = number
}

variable "tags" {
  description = "Tags comuns."
  type        = map(string)
  default     = {}
}
