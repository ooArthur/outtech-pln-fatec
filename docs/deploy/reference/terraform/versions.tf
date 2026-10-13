terraform {
  required_version = ">= 1.6"

  # Backend parcial: bucket/key/region/role_arn vêm de
  # clients/<cliente>/backend.hcl via `terraform init -backend-config=...`.
  # Sem isso, cada cliente teria state local — inaceitável já com dois clientes.
  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
