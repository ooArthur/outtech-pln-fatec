# Deploy EKS — AiHub (namespace `aihub`)

> **Referência histórica.** Neste repositório estes manifests não são fonte da verdade de nenhum
> ambiente e o pipeline não os aplica. Hostnames, conta e IDs foram trocados por exemplos. O texto
> abaixo descreve o ambiente da AIHub como era quando os arquivos saíram de `deploy/eks/`; veja
> [`../README.md`](../README.md).

Era a fonte de verdade dos manifests de produção do ambiente da AIHub, no repositório de origem. O
pipeline de lá (`.github/workflows/build-deploy-eks.yml`, que não veio para cá) fazia apenas
`kubectl set image` + `scale` + `rollout` e **não** aplicava estes manifests. Por isso mudanças de
env/config feitas via `kubectl set env`/`patch`/`edit` não eram sobrescritas por um deploy normal,
mas se perdiam num `kubectl apply` manual ou num cluster novo. O lugar de reconciliar é o
repositório de deploy do ambiente, não este.

## Arquivos

| Arquivo | Conteúdo |
|---|---|
| `chat-deployment.yaml` | Deployment `aihub` (chat / LibreChat fork) |
| `admin-deployment.yaml` | Deployment `aihub-admin` (painel admin) |
| `librechat-config.yaml` | ConfigMap `aihub-librechat` (`/app/librechat.yaml`) |
| `litellm-aihub.yaml` | ServiceAccount + ConfigMap + Deployment + Service do `litellm-aihub` |
| `litellm-postgres.yaml` | Postgres do LiteLLM (spend logs) |
| `databases.yaml` | MongoDB, MeiliSearch, PGVector |
| `searxng.yaml` | ConfigMap + Deployment + Service `searxng` (busca web self-hosted, custo zero) |
| `httproute.yaml` | HTTPRoute `aihub-route` (host `aihub.example.com` + filtro X-Forwarded-Proto) |
| `litellm-gateway-route.yaml` | HTTPRoute do gateway LiteLLM |

Aplicar: `kubectl apply -f deploy/eks/ -n aihub` (imagem é reescrita pelo CI por sha depois).

## O que NÃO está aqui (por quê)

### Secrets (nunca versionados)
Valores vivem em Secrets do cluster; os manifests só referenciam por `envFrom`/`secretKeyRef`:
- `aihub-env` — chat: `MONGO_URI`… + `LITELLM_MASTER_KEY`, `JWT_SECRET`, `CREDS_KEY/IV`, `MEILI_MASTER_KEY`, `GEMINI_API_KEY`, `ADMIN_PANEL_URL`, etc.
- `aihub-admin-env` — admin: `SESSION_SECRET`, `IMAGE_GEN_OAI_API_KEY`.
- `litellm-aihub-secrets` — litellm: `LITELLM_MASTER_KEY`, `DATABASE_URL`, `BEDROCK_GATEWAY_API_KEY`.
- `searxng-secret` — searxng: `SEARXNG_SECRET` (injetado no `settings.yml` por initContainer). Criar antes de aplicar o `searxng.yaml`:
  ```
  kubectl -n aihub create secret generic searxng-secret \
    --from-literal=SEARXNG_SECRET=$(openssl rand -hex 32)
  ```

**Follow-up:** no chat, `IMAGE_GEN_OAI_API_KEY` ainda é env **literal** no Deployment vivo (uma virtual key do
litellm). O `chat-deployment.yaml` já a referencia via `secretKeyRef: aihub-env/IMAGE_GEN_OAI_API_KEY` —
antes de aplicar, adicione essa chave ao secret `aihub-env` (hardening: tira o segredo do spec).

### Config de app no Mongo (não é manifest k8s)
A config `role/__base__` (coleção `configs`) é **dado de aplicação** editável pelo painel admin, persistido no
Mongo (PVC) — não se perde em redeploy. Guarda: `modelSpecs` (seletor; nano-banana apontam p/ agentes),
`endpoints.custom["AiHub Bedrock"].titlePrompt` (títulos pt-BR), `ssoProviders.openId` (secrets **criptografados**
em repouso, v3), `branding`, ícones. Backup/restore: `mongodump`/`mongorestore` da coleção `configs`, ou os
scripts em `scripts/` (migração de ícones, `migrate_encrypt_sso_secrets.js`). **Não** commitar dump (contém
segredos criptografados + é mutável pelo admin).

## Busca web (SearXNG) — task 3GMWJH6M

Busca web externa **sem custo por query**. Arquitetura (setup "Tier A"):

- **Provider:** `searxng.yaml` — SearXNG self-hosted (metasearch, agrega Google/Bing/DuckDuckGo),
  ClusterIP-only em `http://searxng.aihub:8080`. Não passa pelo Gateway/Internet.
- **Scraper:** Firecrawl **dummy** — o LibreChat exige um scraper autenticado só para o gate da UI
  liberar o toggle; usamos `FIRECRAWL_API_KEY=noop-tier-a` + `FIRECRAWL_API_URL=http://127.0.0.1:9`
  (noop interno). O scrape falha graciosamente e o modelo recebe os **snippets** do SearXNG
  (título + URL + trecho), sem o corpo completo das páginas. Nenhuma URL pesquisada sai do cluster.
- **Reranker:** `none` (sem key paga).

Wiring: o bloco `webSearch` no `librechat-config.yaml` só resolve URL via env `${VAR}`; os envs
`SEARXNG_INSTANCE_URL`/`FIRECRAWL_API_URL`/`FIRECRAWL_API_KEY` estão no `chat-deployment.yaml`.
Por serem env-provided, o preflight de SSRF do fork é pulado (permite hostnames internos).

Aplicar: criar o `searxng-secret` (acima) → `kubectl apply -f deploy/eks/searxng.yaml` →
`kubectl apply -f deploy/eks/librechat-config.yaml` → `kubectl -n aihub rollout restart deploy/aihub`.

**Upgrade Tier B (conteúdo completo das páginas):** subir Firecrawl self-hosted (API + Playwright + Redis)
e apontar `FIRECRAWL_API_URL`/`FIRECRAWL_API_KEY` para ele. Só troca de env, sem mexer no SearXNG.

## Drift conhecido / limpezas
- ✅ **Resolvido (task 3GI4LZHH):** o endpoint `"AiHub"` do `librechat-config.yaml` foi repontado do
  `litellm.aihub-aihub` (namespace decomissionado, escalado a 0) para o gateway vivo
  `litellm-aihub.aihub:4000/v1`, com nomes de modelo atuais (`claude-sonnet-4-6`, `claude-opus-4-8`,
  `claude-haiku-4-5`, `gemini-*`). Nome do endpoint preservado ("AiHub") → conversas/presets antigos que
  referenciam o endpoint continuam válidos. Verificado no ConfigMap vivo `aihub-librechat` (2026-07-22).
- `litellm-gateway-route.yaml`: HTTPRoute ainda aponta pro serviço LiteLLM do ns **`aihub-aihub`** (gateway
  de testes, decomissionado) — remover/repontar pro `litellm-aihub.aihub`. Rastreado na task 3G130FPF.
- Envs versionados refletem o estado de prod em 2026-07-10 (virada de domínio, SSO, rate-limit).
