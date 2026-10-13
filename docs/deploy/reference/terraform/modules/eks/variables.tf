variable "name_prefix" {
  description = "Prefixo de nomeação."
  type        = string
}

variable "vpc_id" {
  description = "ID da VPC."
  type        = string
}

variable "private_subnet_ids" {
  description = "Subnets privadas dos nós."
  type        = list(string)
}

variable "public_subnet_ids" {
  description = "Subnets públicas (ELB do Gateway API/ALB)."
  type        = list(string)
}

variable "app_sg_id" {
  description = "Security Group das apps (acesso aos bancos)."
  type        = string
}

variable "kubernetes_version" {
  description = "Versão do Kubernetes."
  type        = string
  default     = "1.30"
}

variable "node_group" {
  description = "Managed node group: tipo de instância e bounds."
  type = object({
    node_instance_type = string
    node_min           = number
    node_max           = number
    node_desired       = number
  })
}

variable "tags" {
  description = "Tags comuns."
  type        = map(string)
  default     = {}
}
