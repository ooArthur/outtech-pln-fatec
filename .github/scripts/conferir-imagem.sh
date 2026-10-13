#!/usr/bin/env bash
# Confere o conteúdo da imagem do chat. Roda no CI (build.yml) e antes de publicar
# (release.yml); localmente: .github/scripts/conferir-imagem.sh <imagem>
#
# A mesma imagem vai para todos os clientes, então ela não pode levar:
#   - testes, docs/, e2e/ ou api/test (cenários e nomes de clientes; .dockerignore);
#   - scripts de desenvolvimento (só scripts/migrate_encrypt_sso_secrets.js fica);
#   - um .env com conteúdo (configuração é do deploy, em runtime).
# E tem de levar a trava de empresa única (isSingleTenantMode) e o client construído.
#
# Atenção: localmente, construa com o DIRETÓRIO como contexto. `docker build -` com um tar
# via stdin não aplica o .dockerignore, e esta conferência falha (com razão).
set -euo pipefail

imagem=${1:?uso: conferir-imagem.sh <imagem>}

docker run --rm --network none --entrypoint sh "$imagem" -c '
  set -u
  cd /app
  erros=0
  falha() { echo "FALHA: $*"; erros=$((erros + 1)); }

  testes=$(find . -path "*/node_modules" -prune -o -type f \( -name "*.spec.js" -o -name "*.spec.jsx" -o -name "*.spec.ts" -o -name "*.spec.tsx" -o -name "*.test.js" -o -name "*.test.jsx" -o -name "*.test.ts" -o -name "*.test.tsx" \) -print | head -5)
  [ -z "$testes" ] || falha "arquivos de teste na imagem: $testes"
  pastas=$(find . -path "*/node_modules" -prune -o -type d -name "__tests__" -print | head -3)
  [ -z "$pastas" ] || falha "diretórios __tests__ na imagem: $pastas"
  for d in docs e2e api/test; do
    [ ! -e "$d" ] || falha "/app/$d não devia estar na imagem"
  done
  extras=$(find scripts -type f ! -name migrate_encrypt_sso_secrets.js 2>/dev/null | head -5)
  [ -z "$extras" ] || falha "scripts de desenvolvimento na imagem: $extras"

  if [ -e .env ]; then
    [ ! -s .env ] || falha "/app/.env não está vazio"
  fi

  grep -q "isSingleTenantMode" packages/api/dist/index.cjs 2>/dev/null \
    || falha "isSingleTenantMode ausente de packages/api/dist/index.cjs"
  [ -f client/dist/index.html ] || falha "client/dist/index.html ausente (build do client)"

  if [ "$erros" -gt 0 ]; then
    echo "$erros falha(s) na conferência da imagem"
    exit 1
  fi
  echo "imagem conferida: sem testes, docs nem scripts de desenvolvimento, .env vazio, trava de empresa única e client presentes"
'
