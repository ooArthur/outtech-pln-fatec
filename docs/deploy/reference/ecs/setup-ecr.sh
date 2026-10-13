#!/usr/bin/env bash
# setup-ecr.sh — Cria repositório ECR e IAM user para CI/CD do AIHub
# Pré-requisito: AWS CLI configurado com permissões de admin
# Uso: ./scripts/setup-ecr.sh <aws-region> <aws-account-id>

set -euo pipefail

# Referência histórica (ver docs/deploy/reference/README.md). Este script cria um
# IAM user com chave de acesso estática para o CI; o fluxo atual usa OIDC com uma
# role só de push (docs/deploy/reference/README.md). A trava impede execução acidental.
echo "Script de referência, não executar. Ver docs/deploy/reference/README.md." >&2
exit 1

REGION="${1:?Informe a região AWS. Ex: us-east-1}"
ACCOUNT_ID="${2:?Informe o AWS Account ID. Ex: 123456789012}"
REPO_NAME="aihub"
IAM_USER="aihub-ci"
POLICY_NAME="BrandHubECRPush"

echo "==> [1/4] Criando repositório ECR: ${REPO_NAME}"
aws ecr create-repository \
  --repository-name "${REPO_NAME}" \
  --region "${REGION}" \
  --image-scanning-configuration scanOnPush=true \
  --encryption-configuration encryptionType=AES256 \
  2>/dev/null || echo "  (repositório já existe, continuando)"

ECR_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${REPO_NAME}"
echo "  URI: ${ECR_URI}"

echo ""
echo "==> [2/4] Criando IAM user: ${IAM_USER}"
aws iam create-user --user-name "${IAM_USER}" 2>/dev/null \
  || echo "  (usuário já existe, continuando)"

echo ""
echo "==> [3/4] Criando e anexando IAM policy (apenas push para ECR)"
POLICY_DOC=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ecr:GetAuthorizationToken"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:CompleteLayerUpload",
        "ecr:InitiateLayerUpload",
        "ecr:PutImage",
        "ecr:UploadLayerPart",
        "ecr:BatchGetImage",
        "ecr:DescribeRepositories"
      ],
      "Resource": "arn:aws:ecr:${REGION}:${ACCOUNT_ID}:repository/${REPO_NAME}"
    }
  ]
}
EOF
)

# Cria ou atualiza a policy
POLICY_ARN=$(aws iam list-policies \
  --query "Policies[?PolicyName=='${POLICY_NAME}'].Arn" \
  --output text 2>/dev/null)

if [ -z "${POLICY_ARN}" ]; then
  POLICY_ARN=$(aws iam create-policy \
    --policy-name "${POLICY_NAME}" \
    --policy-document "${POLICY_DOC}" \
    --query "Policy.Arn" \
    --output text)
  echo "  Policy criada: ${POLICY_ARN}"
else
  echo "  Policy já existe: ${POLICY_ARN}"
fi

aws iam attach-user-policy \
  --user-name "${IAM_USER}" \
  --policy-arn "${POLICY_ARN}"
echo "  Policy anexada ao usuário ${IAM_USER}"

echo ""
echo "==> [4/4] Gerando Access Key para o usuário CI"
KEYS=$(aws iam create-access-key --user-name "${IAM_USER}" --output json)
ACCESS_KEY=$(echo "${KEYS}" | python3 -c "import sys,json; d=json.load(sys.stdin)['AccessKey']; print(d['AccessKeyId'])")
SECRET_KEY=$(echo "${KEYS}" | python3 -c "import sys,json; d=json.load(sys.stdin)['AccessKey']; print(d['SecretAccessKey'])")

echo ""
echo "========================================================"
echo " SETUP CONCLUÍDO — adicione os secrets no GitHub:"
echo "========================================================"
echo ""
echo "  Repositório ECR:       ${ECR_URI}"
echo ""
echo "  GitHub Secret                Valor"
echo "  ---------------------------  --------------------------------"
echo "  AWS_ACCESS_KEY_ID            ${ACCESS_KEY}"
echo "  AWS_SECRET_ACCESS_KEY        ${SECRET_KEY}"
echo ""
echo "  GitHub Variable              Valor"
echo "  ---------------------------  --------------------------------"
echo "  AWS_REGION                   ${REGION}"
echo ""
echo "  Caminho: Settings → Secrets and variables → Actions"
echo "========================================================"
