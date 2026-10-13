#!/usr/bin/env bash
# create-ecs-secrets.sh — Cria secrets no AWS Secrets Manager para o ECS
# Os valores são lidos interativamente para não aparecer no histórico do shell
#
# Uso: ./scripts/create-ecs-secrets.sh

set -euo pipefail

# Referência histórica (ver docs/deploy/reference/README.md): os nomes abaixo são
# exemplos, não um ambiente real. A trava impede execução acidental; numa cópia
# sua, remova-a só depois de revisar cada valor.
echo "Script de referência, não executar. Ver docs/deploy/reference/README.md." >&2
exit 1

export AWS_PROFILE=exemplo-prod
REGION="us-east-1"

echo "==> Criando secret aihub/env no Secrets Manager"
echo "    (informe os valores — não aparecem no histórico)"
echo ""

read -rsp "CREDS_KEY (openssl rand -hex 32): " CREDS_KEY; echo
read -rsp "CREDS_IV  (openssl rand -hex 16): " CREDS_IV; echo
read -rsp "JWT_SECRET:                        " JWT_SECRET; echo
read -rsp "JWT_REFRESH_SECRET:                " JWT_REFRESH_SECRET; echo
read -rsp "MEILI_MASTER_KEY:                  " MEILI_MASTER_KEY; echo

SECRET_VALUE=$(cat <<EOF
{
  "CREDS_KEY": "${CREDS_KEY}",
  "CREDS_IV": "${CREDS_IV}",
  "JWT_SECRET": "${JWT_SECRET}",
  "JWT_REFRESH_SECRET": "${JWT_REFRESH_SECRET}",
  "MEILI_MASTER_KEY": "${MEILI_MASTER_KEY}"
}
EOF
)

aws secretsmanager create-secret \
  --name "aihub/env" \
  --description "AIHub app secrets" \
  --secret-string "${SECRET_VALUE}" \
  --region "${REGION}" 2>/dev/null \
  || aws secretsmanager put-secret-value \
    --secret-id "aihub/env" \
    --secret-string "${SECRET_VALUE}" \
    --region "${REGION}"

echo ""
echo "==> Criando secret aihub/admin-env no Secrets Manager"
echo ""

read -rsp "SESSION_SECRET (openssl rand -hex 32):       " SESSION_SECRET; echo
read -rsp "ADMIN_PANEL_METRICS_SECRET (pode deixar vazio): " METRICS_SECRET; echo

ADMIN_SECRET_VALUE=$(cat <<EOF
{
  "SESSION_SECRET": "${SESSION_SECRET}",
  "ADMIN_PANEL_METRICS_SECRET": "${METRICS_SECRET}"
}
EOF
)

aws secretsmanager create-secret \
  --name "aihub/admin-env" \
  --description "AIHub Admin Panel secrets" \
  --secret-string "${ADMIN_SECRET_VALUE}" \
  --region "${REGION}" 2>/dev/null \
  || aws secretsmanager put-secret-value \
    --secret-id "aihub/admin-env" \
    --secret-string "${ADMIN_SECRET_VALUE}" \
    --region "${REGION}"

echo ""
echo "========================================================"
echo " Secrets criados:"
echo "   aihub/env"
echo "   aihub/admin-env"
echo "========================================================"
