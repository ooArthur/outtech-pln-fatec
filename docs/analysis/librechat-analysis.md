# LibreChat — Análise Técnica

> Versão analisada: v0.8.6-rc1
> Data: 2026-05-16
> Finalidade: base principal do AiHub

## Estrutura de Diretórios

```
LibreChat-main/
├── api/                    # Backend Express (JavaScript legado — mínimo de mudanças)
│   ├── app/                # Configuração da aplicação, middleware
│   ├── cache/              # Abstração de cache (Redis/memória)
│   ├── config/             # Parsers, logging (winston), paths
│   ├── db/                 # Conexão MongoDB (Mongoose)
│   ├── models/             # Modelos Mongoose (users, convos, messages, etc.)
│   ├── server/             # Rotas, controllers, services, middleware
│   │   ├── routes/         # Endpoints REST (agents/, assistants/, mcp.js, etc.)
│   │   ├── controllers/    # Lógica de negócio
│   │   ├── services/       # Serviços (AI providers, files, etc.)
│   │   └── middleware/     # Auth, rate limiting, validação
│   └── strategies/         # Passport.js strategies de autenticação
│
├── packages/               # MONOREPO — código novo vai aqui (TypeScript)
│   ├── api/                # Backend novo TS: MCP, streaming, storage, agents
│   ├── client/             # UI components library
│   ├── data-provider/      # React Query hooks, tipos compartilhados, endpoints
│   └── data-schemas/       # Zod + Mongoose schemas compartilhados
│
├── client/                 # Frontend React + Vite (TypeScript)
│   └── src/                # Componentes, hooks, stores
│
├── helm/                   # Helm charts para Kubernetes
│   ├── librechat/
│   └── librechat-rag-api/
│
├── docker-compose.yml      # Stack completa de desenvolvimento
├── librechat.example.yaml  # Template de configuração de endpoints
└── .env.example            # Todas as variáveis de ambiente documentadas
```

**Regra de ouro:** código novo vai em `packages/api` (TypeScript), não em `api/` (JavaScript legado).

## Stack Técnico

| Camada | Tecnologia | Versão |
|--------|-----------|--------|
| Runtime | Node.js | 20.19.0+ / 22.12.0+ |
| Framework backend | Express.js | 5.2.1 |
| Frontend | React + Vite + TailwindCSS | React 18 |
| Package manager | npm (workspaces monorepo) | 11.10.0 |
| Build orchestrator | Turbo | — |
| Banco principal | MongoDB (Mongoose) | 8.0.20 |
| Busca full-text | MeiliSearch | v1.35.1 |
| Vector DB | PGVector (PostgreSQL 15) | 0.8.0 |
| RAG Service | Python FastAPI (container separado) | — |
| Cache / PubSub | Redis | 7.x+ |
| Auth | Passport.js | JWT, LDAP, OAuth2, SAML, OpenID |
| Estado (frontend) | Jotai + TanStack React Query | — |
| Deploy | Docker Compose + Helm/K8s | — |
| Testes | Jest + Playwright (E2E) | — |
| AI (Ollama npm) | `ollama` npm package | 0.5.0 |
| MCP SDK | `@modelcontextprotocol/sdk` | ^1.29.0 |

## Autenticação

Arquivos em `api/strategies/`:

| Strategy | Arquivo | Descrição |
|----------|---------|-----------|
| Local | `localStrategy.js` | Email + senha |
| JWT | `jwtStrategy.js` | Token stateless (15min acesso, 7d refresh) |
| LDAP | `ldapStrategy.js` | Active Directory / LDAP + TLS |
| OpenID | `openidStrategy.js` | 27KB — OIDC completo (Entra ID, Okta, Auth0) |
| SAML | `samlStrategy.js` | 11KB — SAML 2.0 |
| Google | `googleStrategy.js` | OAuth2 Google |
| GitHub | `githubStrategy.js` | OAuth2 GitHub |
| Discord | `discordStrategy.js` | OAuth2 Discord |
| Facebook | `facebookStrategy.js` | OAuth2 Facebook |
| Apple | `appleStrategy.js` | Sign in with Apple |
| 2FA | — | TOTP + backup codes |

**Obs.:** SCIM 2.0 está ausente no LibreChat.

## Providers de AI

Configurados via `librechat.example.yaml` + variáveis `.env`:

| Provider | Configuração |
|----------|-------------|
| OpenAI | `OPENAI_API_KEY` |
| Anthropic (Claude) | `ANTHROPIC_API_KEY` ou Vertex AI |
| Google Gemini | `GOOGLE_KEY` ou Vertex AI |
| AWS Bedrock | `BEDROCK_AWS_ACCESS_KEY_ID` + region |
| Azure OpenAI | Config em `librechat.yaml` |
| Groq | `GROQ_API_KEY` |
| Ollama | `OLLAMA_API_BASE_URL` + pacote npm `ollama` v0.5.0 |
| Qualquer OpenAI-compat | Custom Endpoints em `librechat.yaml` |

## Agents e MCP

- **Pasta:** `packages/api/src/mcp/` (TypeScript)
- **MCP SDK:** `@modelcontextprotocol/sdk` ^1.29.0
- **Agents library:** `@librechat/agents` ^3.1.86
- **Transports:** stdio, SSE, WebSocket, HTTP
- **Circuit breaker:** exponential backoff + max cycles
- **SSRF Protection:** `allowedDomains` whitelist em `librechat.yaml`

## RAG (Retrieval Augmented Generation)

- Serviço separado: container `librechat-rag-api` (Python FastAPI)
- Vector DB: PGVector (PostgreSQL 15)
- Config: `RAG_API_URL`, `EMBEDDINGS_PROVIDER`, `EMBEDDINGS_MODEL`
- Fluxo: upload → chunking → embedding → pgvector → similarity search → context injection

## Sistema de Rotas (api/server/routes/)

```
routes/
├── agents/          # CRUD de agentes + execução
├── assistants/      # Assistants API (OpenAI compat)
├── files/           # Upload, download, processamento
├── admin/           # Rotas administrativas
├── mcp.js           # Model Context Protocol (27KB)
├── convos.js        # Conversas (CRUD, busca, fork)
├── messages.js      # Mensagens e streams
├── prompts.js       # Prompts compartilháveis
├── presets.js       # Presets de configuração
├── auth.js          # Login, registro, tokens
├── oauth.js         # OAuth callbacks
├── config.js        # Configuração da aplicação
├── keys.js          # API keys management
├── memories.js      # Memórias de usuário (básico)
├── balance.js       # Controle de gastos/tokens
├── banner.js        # Banners/avisos do sistema
├── actions.js       # Ações de agentes
└── accessPermissions.js  # Controle de acesso
```

## File Storage

| Provider | Pacote |
|----------|--------|
| S3 / MinIO / Backblaze | `@aws-sdk/client-s3` |
| Azure Blob Storage | `@azure/storage-blob` |
| Firebase Storage | Firebase SDK |
| Local filesystem | — |

## Docker Compose

Stack padrão (`docker-compose.yml`):

| Container | Imagem | Função |
|-----------|--------|--------|
| `api` | `librechat-dev:latest` | Backend Node.js |
| `mongodb` | `mongo:8.0.20` | Banco principal |
| `meilisearch` | `getmeili/meilisearch:v1.35.1` | Busca full-text |
| `vectordb` | `pgvector/pgvector:0.8.0-pg15-trixie` | Vector embeddings |
| `rag_api` | `librechat-rag-api-dev-lite:latest` | Python RAG service |

Customizações locais via `docker-compose.override.yaml`.

## O que o LibreChat NÃO TEM (gaps vs. Open WebUI)

| Feature | Status LibreChat | Disponível no Open WebUI |
|---------|-----------------|--------------------------|
| Ollama UI nativa | ⚠️ Config manual via yaml, sem UI de gerenciamento | ✅ ollama.py (1700+ linhas, UI completa) |
| Model Builder (criar modelos via UI) | ❌ Ausente | ✅ Workspace > Models |
| Pipelines/Plugin Python | ❌ Ausente | ✅ pipelines.py framework |
| SCIM 2.0 | ❌ Ausente | ✅ scim.py (experimental) |
| Channels (Slack-like) | ❌ Ausente | ✅ channels.py (65KB) |
| Automations / Workflows | ❌ Ausente | ✅ automations.py |
| Calendar Integration | ❌ Ausente | ✅ calendar.py |
| PWA (Progressive Web App) | ❌ Ausente | ✅ manifest + service worker |
| Functions Builder (Python UI) | ❌ Ausente | ✅ functions.py |
| RBAC granular com grupos | Básico (access permissions) | ✅ groups.py (22KB) |
| Memories avançadas | Básico | ✅ memories.py (11KB) |
| Terminal integrado | ❌ Ausente | ✅ terminals.py |

## Arquivos Mais Importantes para o AiHub

| Arquivo | Por quê é importante |
|---------|---------------------|
| `docker-compose.yml` | Base para criar o stack do AiHub |
| `.env.example` | Todas as variáveis documentadas |
| `librechat.example.yaml` | Config de endpoints de AI |
| `api/strategies/` | Auth: LDAP, SAML, OpenID — referência |
| `api/server/routes/` | Onde novas rotas serão adicionadas |
| `packages/api/src/mcp/` | Padrão de integração externa (TS) |
| `packages/data-schemas/` | Onde novos modelos MongoDB serão definidos |
| `packages/data-provider/` | Onde novos React Query hooks serão adicionados |
| `helm/librechat/` | Chart K8s para produção enterprise |
| `client/src/` | Frontend React — onde nova UI será adicionada |
