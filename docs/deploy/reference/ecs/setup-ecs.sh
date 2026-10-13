#!/usr/bin/env bash
# setup-ecs.sh — Provisiona infra ECS para novo-aihub e aihub-admin
# Cluster alvo: app-shared-cluster (já existente)
#
# Uso: ./scripts/setup-ecs.sh
# Pré-requisito: AWS CLI com profile exemplo-prod

set -euo pipefail

# Referência histórica (ver docs/deploy/reference/README.md): os IDs abaixo são
# exemplos, não um ambiente real. A trava impede execução acidental; numa cópia
# sua, remova-a só depois de revisar cada valor.
echo "Script de referência, não executar. Ver docs/deploy/reference/README.md." >&2
exit 1

export AWS_PROFILE=exemplo-prod
REGION="us-east-1"
ACCOUNT="111122223333"
CLUSTER="app-shared-cluster"

# Infra existente
VPC="vpc-0123456789abcdef0"
ALB_ARN="arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:loadbalancer/app/app-shared-alb/0123456789abcdef"
HTTPS_LISTENER="arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:listener/app/app-shared-alb/0123456789abcdef/1111111111111111"
HTTP_LISTENER="arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:listener/app/app-shared-alb/0123456789abcdef/2222222222222222"
SUBNET="subnet-0123456789abcdef0"   # app-shared-private-2 (mesma dos serviços existentes)

echo "========================================================"
echo " AIHub — ECS Setup em app-shared-cluster"
echo "========================================================"

# ─── 1. IAM Execution Roles ───────────────────────────────────
echo ""
echo "==> [1/6] Criando IAM Execution Roles"

for ROLE_NAME in "novo-aihub-ecs-execution" "aihub-admin-ecs-execution"; do
  aws iam create-role \
    --role-name "${ROLE_NAME}" \
    --assume-role-policy-document '{
      "Version":"2012-10-17",
      "Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole"}]
    }' 2>/dev/null && echo "  Criada: ${ROLE_NAME}" || echo "  Já existe: ${ROLE_NAME}"

  aws iam attach-role-policy \
    --role-name "${ROLE_NAME}" \
    --policy-arn "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy" 2>/dev/null || true

  # Acesso ao Secrets Manager para ler os secrets da app
  aws iam put-role-policy \
    --role-name "${ROLE_NAME}" \
    --policy-name "SecretsManagerRead" \
    --policy-document "{
      \"Version\":\"2012-10-17\",
      \"Statement\":[{
        \"Effect\":\"Allow\",
        \"Action\":[\"secretsmanager:GetSecretValue\"],
        \"Resource\":\"arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:aihub/*\"
      }]
    }"
done

# ─── 2. Security Groups para as tasks ─────────────────────────
echo ""
echo "==> [2/6] Criando Security Groups para as tasks"
ALB_SG="sg-0123456789abcdef0"

for SG_NAME in "novo-aihub-tasks" "aihub-admin-tasks"; do
  EXISTING=$(aws ec2 describe-security-groups \
    --filters "Name=group-name,Values=${SG_NAME}" "Name=vpc-id,Values=${VPC}" \
    --query "SecurityGroups[0].GroupId" --output text 2>/dev/null)

  if [ -z "${EXISTING}" ] || [ "${EXISTING}" = "None" ]; then
    SG_ID=$(aws ec2 create-security-group \
      --group-name "${SG_NAME}" \
      --description "ECS tasks for ${SG_NAME}" \
      --vpc-id "${VPC}" \
      --query "GroupId" --output text)
    echo "  Criado: ${SG_NAME} = ${SG_ID}"

    PORT=3080
    [[ "${SG_NAME}" == "aihub-admin-tasks" ]] && PORT=3000

    aws ec2 authorize-security-group-ingress \
      --group-id "${SG_ID}" --protocol tcp --port "${PORT}" \
      --source-group "${ALB_SG}" 2>/dev/null || true
  else
    echo "  Já existe: ${SG_NAME} = ${EXISTING}"
  fi
done

NOVO_AIHUB_SG=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=novo-aihub-tasks" "Name=vpc-id,Values=${VPC}" \
  --query "SecurityGroups[0].GroupId" --output text)
ADMIN_SG=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=aihub-admin-tasks" "Name=vpc-id,Values=${VPC}" \
  --query "SecurityGroups[0].GroupId" --output text)

# ─── 3. Target Groups ─────────────────────────────────────────
echo ""
echo "==> [3/6] Criando Target Groups"

TG_HUB=$(aws elbv2 describe-target-groups --names "novo-aihub-tg" \
  --query "TargetGroups[0].TargetGroupArn" --output text 2>/dev/null || echo "")
if [ -z "${TG_HUB}" ] || [ "${TG_HUB}" = "None" ]; then
  TG_HUB=$(aws elbv2 create-target-group \
    --name "novo-aihub-tg" \
    --protocol HTTP --port 3080 \
    --vpc-id "${VPC}" --target-type ip \
    --health-check-path "/health" \
    --health-check-interval-seconds 30 \
    --healthy-threshold-count 2 \
    --unhealthy-threshold-count 3 \
    --query "TargetGroups[0].TargetGroupArn" --output text)
  echo "  novo-aihub-tg: ${TG_HUB}"
else
  echo "  novo-aihub-tg já existe: ${TG_HUB}"
fi

TG_ADMIN=$(aws elbv2 describe-target-groups --names "aihub-admin-tg" \
  --query "TargetGroups[0].TargetGroupArn" --output text 2>/dev/null || echo "")
if [ -z "${TG_ADMIN}" ] || [ "${TG_ADMIN}" = "None" ]; then
  TG_ADMIN=$(aws elbv2 create-target-group \
    --name "aihub-admin-tg" \
    --protocol HTTP --port 3000 \
    --vpc-id "${VPC}" --target-type ip \
    --health-check-path "/" \
    --health-check-interval-seconds 30 \
    --healthy-threshold-count 2 \
    --unhealthy-threshold-count 3 \
    --query "TargetGroups[0].TargetGroupArn" --output text)
  echo "  aihub-admin-tg: ${TG_ADMIN}"
else
  echo "  aihub-admin-tg já existe: ${TG_ADMIN}"
fi

# ─── 4. ALB Listener Rules (host-based) ───────────────────────
echo ""
echo "==> [4/6] Adicionando regras no ALB app-shared-alb"

aws elbv2 create-rule \
  --listener-arn "${HTTPS_LISTENER}" --priority 20 \
  --conditions '[{"Field":"host-header","HostHeaderConfig":{"Values":["chat.example.com"]}}]' \
  --actions "[{\"Type\":\"forward\",\"TargetGroupArn\":\"${TG_HUB}\"}]" \
  2>/dev/null && echo "  Regra chat.example.com criada" || echo "  (regra chat já existe)"

aws elbv2 create-rule \
  --listener-arn "${HTTPS_LISTENER}" --priority 21 \
  --conditions '[{"Field":"host-header","HostHeaderConfig":{"Values":["admin.example.com"]}}]' \
  --actions "[{\"Type\":\"forward\",\"TargetGroupArn\":\"${TG_ADMIN}\"}]" \
  2>/dev/null && echo "  Regra admin.example.com criada" || echo "  (regra admin já existe)"

# ─── 5. Task Definitions ──────────────────────────────────────
echo ""
echo "==> [5/6] Registrando Task Definitions"

aws ecs register-task-definition \
  --cli-input-json file://ecs/aihub-task.json --region "${REGION}" > /dev/null
echo "  novo-aihub registrada"

# A task do admin fica no repo aihub-admin — registrar a partir de lá
# aws ecs register-task-definition --cli-input-json file://../aihub-admin/ecs/aihub-admin-task.json

# ─── 6. ECS Services ──────────────────────────────────────────
echo ""
echo "==> [6/6] Criando ECS Services em ${CLUSTER}"

aws ecs create-service \
  --cluster "${CLUSTER}" --service-name "novo-aihub" \
  --task-definition "novo-aihub" --desired-count 1 \
  --launch-type FARGATE \
  --network-configuration "{\"awsvpcConfiguration\":{\"subnets\":[\"${SUBNET}\"],\"securityGroups\":[\"${NOVO_AIHUB_SG}\"],\"assignPublicIp\":\"DISABLED\"}}" \
  --load-balancers "[{\"targetGroupArn\":\"${TG_HUB}\",\"containerName\":\"novo-aihub\",\"containerPort\":3080}]" \
  --region "${REGION}" 2>/dev/null && echo "  Service novo-aihub criado" || echo "  (service novo-aihub já existe)"

aws ecs create-service \
  --cluster "${CLUSTER}" --service-name "aihub-admin" \
  --task-definition "aihub-admin" --desired-count 1 \
  --launch-type FARGATE \
  --network-configuration "{\"awsvpcConfiguration\":{\"subnets\":[\"${SUBNET}\"],\"securityGroups\":[\"${ADMIN_SG}\"],\"assignPublicIp\":\"DISABLED\"}}" \
  --load-balancers "[{\"targetGroupArn\":\"${TG_ADMIN}\",\"containerName\":\"aihub-admin\",\"containerPort\":3000}]" \
  --region "${REGION}" 2>/dev/null && echo "  Service aihub-admin criado" || echo "  (service aihub-admin já existe)"

# Atualizar permissões da role de deploy
aws iam put-role-policy \
  --role-name "aihub-deploy" \
  --policy-name "ECSDeployPolicy" \
  --policy-document "{
    \"Version\":\"2012-10-17\",
    \"Statement\":[
      {\"Effect\":\"Allow\",\"Action\":[\"ecs:UpdateService\",\"ecs:DescribeServices\",\"ecs:RegisterTaskDefinition\",\"ecs:DescribeTaskDefinition\",\"ecs:ListTaskDefinitions\"],\"Resource\":\"*\"},
      {\"Effect\":\"Allow\",\"Action\":\"iam:PassRole\",\"Resource\":[
        \"arn:aws:iam::${ACCOUNT}:role/novo-aihub-ecs-execution\",
        \"arn:aws:iam::${ACCOUNT}:role/aihub-admin-ecs-execution\"
      ]}
    ]
  }"

echo ""
echo "========================================================"
echo " SETUP CONCLUÍDO"
echo " Cluster:  ${CLUSTER}"
echo " Services: novo-aihub | aihub-admin"
echo " Próximo:  ./scripts/create-ecs-secrets.sh"
echo "========================================================"
