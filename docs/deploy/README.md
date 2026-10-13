# AiHub — Manual de Deploy (IaC) e Dimensionamento

> Pacote de Infraestrutura como Código (IaC) para subir o **AiHub** completo em qualquer conta AWS,
> em **dois formatos equivalentes**: módulo **Terraform** (`reference/terraform/`) e template **CloudFormation** (`reference/cloudformation/`).
> O dimensionamento é parametrizado por **tier** (`X` / `Y` / `Z`) conforme a faixa de usuários.
>
> Os dois ficam em [`reference/`](./reference/README.md) como **referência**: o pipeline deste
> repositório só gera e publica a imagem, e nenhum ambiente é aplicado a partir daqui.

> ## 🔴 Escopo: este pacote é *greenfield*
>
> O `reference/terraform/` provisiona um AiHub **novo** numa conta AWS limpa, com serviços gerenciados
> (DocumentDB, ElastiCache, RDS). Ele **não descreve nem gerencia o que roda hoje em
> produção**: cada ambiente em produção é gerenciado no repositório de deploy dele (task
> definition, chart, values e segredos).
>
> Rodar `terraform apply` deste diretório **não** afeta nenhum ambiente existente — ele cria
> uma stack nova e independente. Use-o para **cliente novo**, POC ou ambiente de testes.
>
> Para tuning do cluster que já roda: [`performance-e-capacidade.md`](./performance-e-capacidade.md).

---

## 1. O que é provisionado

O AiHub é uma plataforma de IA composta por serviços *stateless* (aplicação) e *stateful* (dados):

| Camada | Componente | Função | Stateful? |
|--------|-----------|--------|-----------|
| App | **chat** (Node/LibreChat) | Frontend + API do chat | Não |
| App | **admin** (TanStack Start) | Painel de governança/admin | Não |
| App | **rag** (Python FastAPI) | Embeddings / RAG sobre documentos | Não |
| Dados | **MongoDB / DocumentDB** | Banco principal (usuários, conversas, mensagens, agentes) | **Sim** |
| Dados | **PostgreSQL + PGVector** | Vetores p/ RAG (embeddings) | **Sim** |
| Dados | **Redis** | Cache, rate-limit, coordenação de streaming entre réplicas | **Sim** |
| Busca | **MeiliSearch** | Índice de busca de conversas | **Sim** |
| Borda | **ALB** (ECS) ou **Gateway API/ALB** (EKS) + **ACM** | TLS + roteamento dos hostnames | — |
| Segredos | **AWS Secrets Manager** | JWT/CREDS, master keys, credenciais de banco, chaves de provedor | — |
| Rede | **VPC** (subnets pública/privada, NAT, SG) | Isolamento de rede | — |

### Hostnames (parametrizáveis)
- `chat`   → ex. `aihub.<dominio>`
- `admin`  → ex. `aihub-admin.<dominio>`
- `gateway` (LiteLLM, opcional) → ex. `aihub-gateway.<dominio>`

### Dependência mínima por banco
- **MongoDB** é **obrigatório** (banco principal; chat **e** admin usam o mesmo).
- **MeiliSearch** habilita a busca; **PGVector** habilita RAG/file-search; **Redis** é opcional com 1 réplica e **necessário ao escalar para 2+ réplicas** (rate-limit consistente + streaming SSE entre pods). Ver `docs/deploy/ecs-vs-eks.md`.

---

## 2. Dimensionamento por tier

> Recomendação inicial — **calibrar com teste de carga real** antes de produção.
>
> Os tiers abaixo são para provisionamento **novo** com serviços gerenciados (DocumentDB,
> ElastiCache, RDS). Para tuning do cluster que já roda hoje, gargalos por camada, quota Bedrock e
> plano de load test, ver [performance-e-capacidade.md](./performance-e-capacidade.md).

### ▶ Tier X — 0–50 usuários (PEQUENO)
**Orquestração: ECS Fargate** (serverless, sem gerenciar nós; mais simples e barato nessa escala).

| Recurso | Especificação |
|---|---|
| chat / admin | 1 task cada · 1 vCPU / 2 GB |
| rag | 1 task · 1 vCPU / 2 GB |
| PostgreSQL (PGVector) | `db.t4g.medium` (2 vCPU/4 GB) · 50 GB gp3 · single-AZ |
| MongoDB | DocumentDB `t4g.medium` 1 instância (ou Atlas M10) |
| Redis | `cache.t4g.micro` |
| MeiliSearch | task Fargate 1 vCPU/2 GB + 20 GB EFS |
| Borda | ALB + ACM · 1 NAT GW |

### ▶ Tier Y — 50–100 usuários (MÉDIO)
**Orquestração: ECS Fargate** (ainda cabe bem; auto-scaling por task).

| Recurso | Especificação |
|---|---|
| chat | 2–3 tasks · 2 vCPU / 4 GB (auto-scaling) |
| admin | 1 task · 1 vCPU / 2 GB |
| rag | 1 task · 2 vCPU / 4 GB |
| PostgreSQL | `db.r7g.large` (2 vCPU/16 GB) · 100 GB gp3 · **Multi-AZ** |
| MongoDB | DocumentDB `r6g.large` · 1–2 instâncias |
| Redis | `cache.t4g.small` |
| MeiliSearch | 2 vCPU/4 GB + 50 GB EFS |
| Borda | ALB + ACM · 1–2 NAT GW |

### ▶ Tier Z — 100–300 usuários (GRANDE)
**Orquestração: EKS** (HPA por serviço, mais controle; é o que já roda hoje no ambiente da AIHub, com manifests de referência em `reference/eks/`).

| Recurso | Especificação |
|---|---|
| Nós | managed node group `m6i.xlarge` + Cluster Autoscaler/Karpenter |
| chat | 3–6 réplicas c/ HPA |
| admin | 2 réplicas |
| rag | 2–3 réplicas |
| PostgreSQL | `db.r7g.xlarge` (4 vCPU/32 GB) · 200 GB+ gp3 · **Multi-AZ** |
| MongoDB | DocumentDB cluster `r6g.xlarge` Multi-AZ · 2–3 instâncias |
| Redis | `cache.r7g.large` (cluster mode) · Multi-AZ |
| MeiliSearch | 4 vCPU/8 GB · EBS/EFS dedicado |
| Borda | Gateway API/ALB + **WAF** · Multi-AZ · 2+ NAT GW |

**Regra ECS vs EKS:** `≤ 100 usuários → ECS Fargate` · `100–300 usuários → EKS`. Justificativa detalhada em [ecs-vs-eks.md](./ecs-vs-eks.md).

---

## 3. Pré-requisitos

- Conta AWS com permissão de admin (ou role equivalente) na região alvo.
- Domínio com zona no **Route 53** (ou DNS externo apontando para o ALB/Gateway).
- Certificado **ACM** (o IaC pode emitir via DNS validation se a zona estiver no Route 53).
- **Terraform ≥ 1.6** *ou* AWS CLI v2 (para CloudFormation).
- Imagens das aplicações em um registry (ECR): `aihub-chat`, `aihub-admin`, `aihub-rag`.
- Chaves de provedores de modelo (Bedrock/OpenAI/Gemini) ou endpoint de um gateway LiteLLM.

---

## 4. Deploy com Terraform

```bash
cd docs/deploy/reference/terraform
cp examples/terraform.tfvars.example terraform.tfvars   # edite account_id, domínio, tier, imagens, etc.

# Backend S3 parcial: bucket/key/region/role_arn do state ficam num .hcl por cliente,
# fora deste repositório. Sem ele o init pede os valores no terminal; não há state local.
terraform init -backend-config=<backend-do-cliente>.hcl
terraform plan  -var-file=terraform.tfvars
terraform apply -var-file=terraform.tfvars
```

Variável principal: **`tier = "X" | "Y" | "Z"`** — define automaticamente orquestração (ECS/EKS),
tamanhos de instância, réplicas e Multi-AZ conforme a tabela acima.

**`account_id`** é obrigatório e vira `allowed_account_ids` no provider: com o `AWS_PROFILE` de
outra conta, o `plan` falha antes de criar qualquer recurso.

Saídas (`terraform output`): endpoint do ALB/Gateway (alvo de DNS), ARNs dos segredos,
endpoints dos bancos.

## 5. Deploy com CloudFormation

```bash
cd docs/deploy/reference/cloudformation
aws cloudformation deploy \
  --stack-name aihub \
  --template-file aihub.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides Tier=X Domain=<dominio> ChatImage=<ecr-uri> ...
```

O template é **equivalente** ao módulo Terraform (mesma arquitetura e mesmos tiers via parâmetro `Tier`).

---

## 6. Pós-deploy

1. **DNS:** apontar `chat` / `admin` (CNAME/ALIAS) para o ALB/Gateway das saídas do IaC.
2. **Segredos:** preencher no Secrets Manager as chaves de provedor de modelo (ou apontar para o LiteLLM).
3. **Bootstrap do 1º admin:** rodar o script `create-user` no container do chat (ver README do projeto).
4. **Conceder capabilities** (ex.: `READ_CONVERSATIONS`) — seedadas ao role ADMIN no boot.
5. **Validar:** health dos serviços, login no chat, acesso ao painel admin.

---

## 7. Retenção e conformidade

- **Audit Log** (acesso admin a conversas, mudanças de grants) com **TTL** configurável via
  `ADMIN_AUDIT_RETENTION_DAYS` (default 365 dias).
- Backups: snapshots automáticos de RDS/DocumentDB (retenção parametrizável no IaC).

---

## 8. Estrutura do pacote IaC

```
docs/deploy/reference/
├── README.md              # o que é referência e o que é fluxo de deploy
├── terraform/
│   ├── main.tf            # composição: rede → dados → orquestração
│   ├── variables.tf       # account_id, tier, domínio, imagens, flags
│   ├── versions.tf        # providers + backend "s3" parcial
│   ├── locals.tf          # mapa de dimensionamento por tier (X/Y/Z)
│   ├── outputs.tf
│   ├── modules/
│   │   ├── network/       # VPC, subnets, NAT, SG
│   │   ├── data/          # RDS PGVector, DocumentDB, Redis, MeiliSearch
│   │   ├── ecs/           # Fargate (tiers X/Y)
│   │   └── eks/           # EKS + node group (tier Z)
│   └── examples/terraform.tfvars.example
├── cloudformation/
│   └── aihub.yaml         # template equivalente, parâmetro Tier
├── eks/                   # manifests do ambiente EKS da AIHub (histórico)
└── ecs/                   # task definition e scripts do setup ECS antigo (travados)
```

> O dimensionamento acima é a **fonte da verdade** consumida pelo `locals.tf` (Terraform) e pelos
> `Mappings` (CloudFormation), garantindo paridade entre os dois formatos.
