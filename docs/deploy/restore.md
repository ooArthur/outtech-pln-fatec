# Backup & Restore — AIHub (EKS, primeiro plano)

Backup das camadas com dado persistente do AIHub no EKS. Modelo: **dump lógico
diário → S3**, retenção 30 dias. 

> Escopo deste primeiro plano: **MongoDB** (crítico) e **PGVector** (RAG).
> MeiliSearch (índice reconstruível a partir do Mongo) e uploads (migração
> `fileStrategy=S3`) são follow-ups — ver o fim do documento.

## RPO / RTO

| Métrica | Valor |
|---------|-------|
| **RPO** (perda máxima de dado) | ~24h (backup diário) |
| **RTO** (tempo de restore) | ~30–60 min por camada (manual) |
| Cadência | MongoDB 03:00 UTC · PGVector 03:30 UTC |
| Retenção | 30 dias (lifecycle rule do bucket) |

## Pré-requisitos (uma vez)

### 1. Bucket S3 + lifecycle de 30 dias

```bash
aws s3 mb s3://aihub-backups --region us-east-1

# Bloquear acesso público
aws s3api put-public-access-block --bucket aihub-backups \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

# Criptografia at-rest (SSE-S3)
aws s3api put-bucket-encryption --bucket aihub-backups \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

# Retenção: expira objetos com mais de 30 dias
aws s3api put-bucket-lifecycle-configuration --bucket aihub-backups \
  --lifecycle-configuration '{
    "Rules": [{
      "ID": "expire-30d",
      "Filter": {"Prefix": "eks-prod/"},
      "Status": "Enabled",
      "Expiration": {"Days": 30}
    }]
  }'
```

### 2. Credenciais de escrita no bucket

Crie um usuário IAM (ou role) com permissão mínima `s3:PutObject` / `s3:GetObject`
no `arn:aws:s3:::aihub-backups/eks-prod/*` e gere uma access key.

> Evolução de segurança: trocar a chave estática por **IRSA** (IAM Roles for
> Service Accounts). Este primeiro plano usa chave estática por simplicidade.

### 3. Secret no cluster

```bash
kubectl -n aihub create secret generic app-backup-s3 \
  --from-literal=AWS_ACCESS_KEY_ID=... \
  --from-literal=AWS_SECRET_ACCESS_KEY=... \
  --from-literal=AWS_DEFAULT_REGION=us-east-1 \
  --from-literal=S3_BUCKET=aihub-backups \
  --from-literal=S3_PREFIX=eks-prod
```

## Aplicar os CronJobs

```bash
kubectl apply -f docs/deploy/reference/eks/backup.yaml
kubectl -n aihub get cronjob
```

### Disparar um backup sob demanda (validar / primeiro backup)

```bash
kubectl -n aihub create job --from=cronjob/app-backup-mongodb  mongodb-manual-1
kubectl -n aihub create job --from=cronjob/app-backup-pgvector pgvector-manual-1

# Acompanhar
kubectl -n aihub logs -l app=app-backup,target=mongodb --all-containers -f
aws s3 ls s3://aihub-backups/eks-prod/ --recursive
```

## Restore

> Restaurar **derruba/realça dados existentes**. Valide o objeto antes e prefira
> restaurar primeiro num ambiente descartável (ver "Teste de restore").

### MongoDB

```bash
# 1. Baixar o backup desejado
aws s3 cp s3://aihub-backups/eks-prod/mongodb/<arquivo>.archive.gz /tmp/dump.gz

# 2. Copiar pro pod do mongo e restaurar
POD=$(kubectl -n aihub get pod -l app=app-mongodb -o name | head -1)
kubectl -n aihub cp /tmp/dump.gz "${POD#pod/}:/tmp/dump.gz"
kubectl -n aihub exec "$POD" -- \
  mongorestore --gzip --archive=/tmp/dump.gz --drop
```

`--drop` substitui as collections existentes pelas do backup. Omita para um merge.

### PGVector

```bash
# 1. Baixar
aws s3 cp s3://aihub-backups/eks-prod/pgvector/<arquivo>.dump /tmp/pg.dump

# 2. Copiar pro pod e restaurar (--clean recria objetos)
POD=$(kubectl -n aihub get pod -l app=app-vectordb -o name | head -1)
kubectl -n aihub cp /tmp/pg.dump "${POD#pod/}:/tmp/pg.dump"
kubectl -n aihub exec "$POD" -- sh -c \
  'pg_restore --clean --if-exists -U "$POSTGRES_USER" -d "$POSTGRES_DB" /tmp/pg.dump'
```

## Monitoramento

Os CronJobs guardam histórico (`successfulJobsHistoryLimit: 3`). Um job que falhe
fica visível com status de erro:

```bash
kubectl -n aihub get jobs -l app=app-backup
kubectl -n aihub get cronjob   # coluna LAST SCHEDULE
```

> Próxima evolução: alarme quando um job falhar ou quando não houver backup novo
> em 24h+ (ex: CloudWatch a partir do `aws s3 ls`, ou um exporter).

## Teste de restore (periódico)

Trimestralmente: aplicar o backup mais recente num namespace/cluster descartável
e conferir integridade (login funciona, conversas aparecem, RAG responde). Registrar
data e resultado. Sem teste de restore, o backup é só uma suposição.

## Follow-ups (fora do primeiro plano)

1. **MeiliSearch** — dump via API (`POST /dumps`, assíncrono, grava no volume do
   container). Baixa prioridade: o índice é reconstruível a partir do Mongo.
2. **Uploads** — migrar `fileStrategy` para S3 (versionamento = backup embutido) e
   resolver a efemeridade dos uploads no EKS.
3. **docker-compose local** — scripts equivalentes em `scripts/backup/`.
4. **ECS** — quando a maior parte rodar em ECS, portar o mesmo modelo (Scheduled
   Task no lugar do CronJob; mesma lógica dump → S3).
5. **IRSA** — substituir a chave estática por role do service account.
6. **PITR / cross-region** — reavaliar ao migrar para RDS/DocumentDB gerenciados.
