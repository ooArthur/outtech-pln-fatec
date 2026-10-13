# Open WebUI — Análise Técnica

> Versão analisada: v0.9.5
> Data: 2026-05-16
> Finalidade: referência de features a portar para o AiHub (base LibreChat)

## Papel no AiHub

Open WebUI é usado **somente como referência**. O código em `library-base/open-webui-main/` é leitura/inspiração. **Não será executado diretamente** — suas funcionalidades serão portadas/reimplementadas dentro do ecossistema LibreChat (Node.js + React).

## Estrutura de Diretórios

```
open-webui-main/
├── backend/
│   └── open_webui/
│       ├── routers/         # FastAPI routers (endpoints REST)
│       ├── models/          # SQLAlchemy models (SQLite/PostgreSQL)
│       ├── retrieval/       # RAG: loaders, vector DBs, web search
│       ├── utils/           # Auth, access_control, images, mcp, telemetry
│       ├── storage/         # Cloud storage backends
│       ├── socket/          # WebSocket (socketio)
│       └── internal/        # DB engine, migrations (Alembic)
│
└── src/                     # Frontend SvelteKit
    └── lib/
        ├── apis/            # Chamadas API por domínio
        │   ├── ollama/      # Ollama API client
        │   ├── pipelines/   # Pipelines API client
        │   ├── functions/   # Functions API client
        │   ├── groups/      # Groups/RBAC API client
        │   ├── channels/    # Channels API client
        │   └── ...          # (30+ módulos de API)
        ├── components/
        │   ├── workspace/   # Model Builder, Tools, Functions UI
        │   ├── channel/     # Channels UI (Slack-like)
        │   ├── admin/       # Painel admin
        │   └── chat/        # Chat principal
        └── stores/          # Svelte stores (estado global)
```

## Stack Técnico

| Camada | Tecnologia |
|--------|-----------|
| Backend | Python 3.11 + FastAPI |
| Frontend | SvelteKit + TypeScript + TailwindCSS |
| Banco | SQLite (dev) / PostgreSQL (prod) via SQLAlchemy |
| Migrations | Alembic |
| Auth | JWT + OAuth2 + LDAP + SCIM 2.0 |
| Realtime | Socket.io (Python) |
| Package manager | npm (frontend) + pip/uv (backend) |
| Deploy | Docker (imagem única) |

## Features Relevantes para Portar

### 1. Integração Ollama Nativa
**Arquivo:** `backend/open_webui/routers/ollama.py` (56.4KB, ~1700 linhas)
**Frontend:** `src/lib/apis/ollama/`

Funcionalidades:
- Pull, push, create, delete de modelos
- Listagem de modelos locais e running
- Blobs (upload de arquivos para modelos)
- Proxy de chamadas de chat/completions
- Load balancing simples (round-robin) entre múltiplas instâncias
- Cache de modelos disponíveis
- Integração com access control por grupo

**Como portar:** criar endpoint `/api/ollama` no LibreChat que proxeia para o servidor Ollama, com UI React para gerenciar modelos.

### 2. Pipelines Plugin Framework
**Arquivo:** `backend/open_webui/routers/pipelines.py` (16.5KB)

O sistema de Pipelines permite adicionar middleware Python que intercepta o fluxo de mensagens:
- **Filters** — modificam input/output de qualquer modelo
- **Pipes** — criam "modelos virtuais" que processam com lógica Python customizada
- Instalação de pipelines via URL ou upload
- Configuração de valves (parâmetros) por pipeline

**Como portar:** criar um serviço Python complementar ao LibreChat (similar ao `rag_api` existente) que executa pipelines, com API REST para o backend Node.js chamar.

### 3. SCIM 2.0
**Arquivo:** `backend/open_webui/routers/scim.py` (31.5KB)

Implementação experimental do SCIM 2.0:
- CRUD de usuários via protocolo SCIM (`/scim/v2/Users`)
- CRUD de grupos via SCIM (`/scim/v2/Groups`)
- Compatível com Okta, Azure AD, Google Workspace
- Autenticação via token (Bearer)
- Sincronização bidirecional de usuários e grupos

**Como portar:** implementar endpoints SCIM no backend Node.js do LibreChat, mapeando para os modelos Mongoose de usuários e grupos existentes.

### 4. Channels (Mensageria tipo Slack)
**Arquivo:** `backend/open_webui/routers/channels.py` (65.8KB)

Sistema de canais de comunicação:
- Canais públicos e privados
- Mensagens com threads
- Membros por canal
- Controle de acesso por grupo/usuário
- WebSocket para mensagens em tempo real

**Como portar:** adicionar rotas de channels ao LibreChat, aproveitando o WebSocket já existente (LibreChat usa Socket.io via Redis PubSub).

### 5. RBAC Granular com Grupos
**Arquivos:** `backend/open_webui/routers/groups.py` (8.5KB) + `backend/open_webui/utils/access_control/`

Sistema de permissões:
- Criação de grupos de usuários
- Permissões atribuídas por grupo (não só por papel/role)
- Access grants por modelo, knowledge base, tool
- Granularidade: leitura, escrita, execução por recurso

### 6. Automations / Workflows
**Arquivo:** `backend/open_webui/routers/automations.py` (9.1KB)

Fluxos automatizados disparados por eventos ou agendamento.

### 7. Memories (Memória Persistente)
**Arquivo:** `backend/open_webui/routers/memories.py` (11.6KB)

Memórias de longo prazo por usuário — o modelo pode "lembrar" informações entre sessões. Mais avançado que a implementação básica do LibreChat.

### 8. Functions / Tools Builder (Python via UI)
**Arquivo:** `backend/open_webui/routers/functions.py` (18.3KB)

Criação de ferramentas Python diretamente pela interface web, sem deploy de código externo.

### 9. Knowledge Base Avançada
**Arquivo:** `backend/open_webui/routers/knowledge.py` (35.9KB)
**Retrieval:** `backend/open_webui/retrieval/`

Suporte a 9 vector databases (ChromaDB, PGVector, Qdrant, Milvus, Elasticsearch, OpenSearch, Pinecone, S3Vector, Oracle 23ai) e múltiplos loaders (Tika, Docling, PaddleOCR, Mistral OCR).

### 10. Analytics / Observabilidade
**Arquivo:** `backend/open_webui/utils/telemetry/`

OpenTelemetry integrado — traces, metrics, logs.

## Features do Open WebUI que o LibreChat JÁ TEM (não portar)

- Multi-provider AI cloud (LibreChat é superior aqui)
- Agents + MCP (LibreChat tem implementação mais madura)
- Code Interpreter (LibreChat tem execução segura em sandbox)
- Web Search (LibreChat tem reranking configurável)
- RAG básico (LibreChat tem via `rag_api` dedicado)
- Autenticação OAuth2/LDAP (LibreChat tem mais strategies)
- Import/Export de conversas
- Helm charts para K8s (LibreChat é superior aqui)

## Routers Open WebUI — Mapeamento Completo

| Router | Tamanho | Prioridade para AiHub |
|--------|---------|--------------------------|
| ollama.py | 56.4KB | Alta |
| openai.py | 58.1KB | Já coberto pelo LibreChat |
| retrieval.py | 119.2KB | Média (LibreChat tem RAG) |
| channels.py | 65.8KB | Alta |
| chats.py | 50.3KB | Já coberto |
| audio.py | 60.2KB | Baixa |
| auths.py | 52.2KB | Baixa (LibreChat superior) |
| scim.py | 31.5KB | Alta (enterprise) |
| knowledge.py | 35.9KB | Média |
| functions.py | 18.3KB | Média |
| pipelines.py | 16.5KB | Alta |
| groups.py | 8.5KB | Alta |
| automations.py | 9.1KB | Média |
| memories.py | 11.6KB | Média |
| terminals.py | 12.3KB | Baixa |
| analytics.py | 14.0K | Baixa |
