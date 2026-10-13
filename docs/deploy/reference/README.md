# Referência de deploy

Este diretório guarda o IaC e os manifests que ficavam na raiz do repositório (`iac/`, `deploy/eks/`,
`ecs/` e `scripts/{setup-ecs,setup-ecr,create-ecs-secrets}.sh`). Estão aqui para consulta. **Nenhum
ambiente é a fonte da verdade a partir daqui**, e nenhum pipeline deste repositório aplica estes arquivos.

Como `docs/` está no `.dockerignore`, nada disto entra numa imagem construída com o diretório do
repositório como contexto (é o que o pipeline faz). Atenção ao conferir localmente: `docker build -`
com um tar via stdin (por exemplo `git archive | docker build -`) **não aplica** o `.dockerignore`
nesta versão do Docker/BuildKit; extraia o tar num diretório e construa a partir dele. Antes da
mudança, o `COPY . .` do `Dockerfile` levava `iac/`, `deploy/` e `ecs/` para `/app` em toda imagem
publicada, com a conta AWS da AIHub e os manifests de vitrine de um cliente (conferido na imagem
da base `1893192`).

## O que este repositório entrega

- **Uma imagem por versão.** O pipeline gera, testa e publica a imagem; o deploy de cada ambiente
  fica no repositório de deploy dele (task definition, chart, manifests e segredos).
- **Configuração por variável de ambiente**, descrita em [`../../config.md`](../../config.md).

## Conteúdo

| Pasta | Veio de | Para que serve hoje |
|---|---|---|
| `terraform/` | `iac/terraform/` | Módulo *greenfield* por tier (X/Y/Z). Tem guarda de conta (`account_id` vira `allowed_account_ids`) e backend S3 parcial. Bom ponto de partida para cliente novo: copie para o repositório de deploy do cliente. |
| `cloudformation/` | `iac/cloudformation/` | Template equivalente ao Terraform. **Não tem guarda de conta**: confira `aws sts get-caller-identity` antes de qualquer `deploy`. |
| `ecs/` | `ecs/` e `scripts/` | Setup ECS anterior ao EKS. Os três scripts saem com erro antes do primeiro comando `aws`. `setup-ecr.sh` cria IAM user com chave estática, padrão substituído por OIDC com role só de push. |

Manifests de vitrine de cliente (`deploy/eks-<cliente>/`) não vieram: são do ambiente, não do produto.

## Valores trocados

Conta AWS, IDs de VPC/subnet/SG/ALB/EFS, perfis de inference do Bedrock, tenant do Entra, recurso
Azure, perfil do AWS CLI e hostnames viraram exemplos (`111122223333`, `vpc-0123456789abcdef0`,
`xxxxxxxxxxxx`, `exemplo-recurso`, `example.com`). Nomes de recurso (`aihub`, `app-shared-*`)
ficaram, porque sem a conta não dão acesso a nada. O histórico do git mantém os valores originais.

## Usando o Terraform num cliente novo

1. Copie `terraform/` para o repositório de deploy do cliente. Não aplique a partir daqui.
2. Preencha `account_id` com a conta do cliente; um `AWS_PROFILE` de outra conta faz o `plan` falhar.
3. Inicialize o state remoto: `terraform init -backend-config=<backend-do-cliente>.hcl`
   (bucket, key, region e role_arn do state).
4. Aponte `chat_image`/`admin_image` para o **digest** publicado no ECR do cliente
   (`<repo>@sha256:...`), não para `:latest`.
