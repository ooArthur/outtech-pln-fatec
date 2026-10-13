# Feature Gap Analysis — LibreChat vs. Open WebUI

> Para o AiHub: identifica o que portar do Open WebUI para o LibreChat
> Data: 2026-05-16

## Resumo Executivo

O LibreChat é superior em: providers cloud de AI, autenticação enterprise, agents/MCP, Code Interpreter, Helm/K8s.
O Open WebUI é superior em: Ollama nativo, gestão de modelos, pipelines Python, SCIM 2.0, channels, RBAC granular.

O AiHub visa combinar o melhor dos dois dentro da stack LibreChat.

## Mapa de Decisão por Feature

| Feature | LibreChat | Open WebUI | Decisão AiHub |
|---------|-----------|------------|------------------|
| **Multi-provider Cloud AI** | ✅ Excelente | Básico | Manter LibreChat |
| **Agents + MCP** | ✅ Maduro | Básico | Manter LibreChat |
| **Code Interpreter** | ✅ Sandbox seguro | Ausente | Manter LibreChat |
| **Web Search + Reranking** | ✅ Configurável | Básico | Manter LibreChat |
| **LDAP / SAML / OpenID** | ✅ Completo | Básico | Manter LibreChat |
| **Helm / K8s** | ✅ Charts prontos | Básico | Manter LibreChat |
| **RAG** | ✅ rag_api dedicado | ✅ Multi-vector DB | Avaliar na Fase 2 |
| **Ollama nativo** | ❌ Só custom endpoint | ✅ 1700+ linhas | **Portar — Fase 2** |
| **Model Builder UI** | ❌ Ausente | ✅ Workspace | **Portar — Fase 2** |
| **RBAC por grupo** | Básico | ✅ Granular | **Portar — Fase 2** |
| **Channels** | ❌ Ausente | ✅ Slack-like | **Portar — Fase 2** |
| **SCIM 2.0** | ❌ Ausente | ✅ Experimental | **Portar — Fase 3** |
| **Pipelines Python** | ❌ Ausente | ✅ Framework | **Portar — Fase 3** |
| **Automations** | ❌ Ausente | ✅ | **Portar — Fase 3** |
| **Memories avançadas** | Básico | ✅ Por usuário | **Portar — Fase 3** |
| **PWA** | ❌ Ausente | ✅ | **Portar — Fase 4** |
| **Functions Builder** | ❌ Ausente | ✅ Python via UI | **Portar — Fase 4** |
| **Terminal integrado** | ❌ Ausente | ✅ | Avaliar — Baixa prioridade |
| **Calendar** | ❌ Ausente | ✅ | Avaliar — Baixa prioridade |

## Plano de Portabilidade por Feature

### Ollama Nativo (Fase 2 — Alta Prioridade)

**Referência:** `library-base/open-webui-main/backend/open_webui/routers/ollama.py`

**Abordagem no LibreChat:**
1. Criar rota `api/server/routes/ollama.js` — proxy para o servidor Ollama local
2. Adicionar configuração `OLLAMA_BASE_URL` ao `.env`
3. Criar componente React `client/src/components/Ollama/` para gerenciar modelos
4. Integrar no seletor de modelos existente como provider "Local (Ollama)"

**Complexidade:** Média — lógica de proxy é simples; UI de gerenciamento é a parte maior.

---

### RBAC Granular com Grupos (Fase 2 — Alta Prioridade)

**Referência:** `library-base/open-webui-main/backend/open_webui/routers/groups.py`

**Abordagem no LibreChat:**
1. Adicionar modelo Mongoose `Group` com membros e permissões
2. Expandir `api/server/routes/accessPermissions.js` para suporte a grupos
3. Criar UI admin para gerenciar grupos

**Complexidade:** Média — LibreChat já tem estrutura de access permissions.

---

### SCIM 2.0 (Fase 3 — Alta Prioridade Enterprise)

**Referência:** `library-base/open-webui-main/backend/open_webui/routers/scim.py`

**Abordagem no LibreChat:**
1. Criar rota `api/server/routes/scim.js` implementando SCIM 2.0
2. Mapear para modelos Mongoose de usuários existentes
3. Adicionar `SCIM_AUTH_TOKEN` ao `.env`
4. Suporte a Okta, Azure AD, Google Workspace

**Complexidade:** Alta — protocolo SCIM tem nuances. Pode usar a implementação do Open WebUI como spec.

---

### Pipelines Framework (Fase 3 — Média Prioridade)

**Referência:** `library-base/open-webui-main/backend/open_webui/routers/pipelines.py`

**Abordagem no LibreChat:**
- Criar um serviço Python separado `pipelines_api` (similar ao `rag_api`)
- LibreChat chama o pipeline service antes de enviar ao AI provider
- Admin pode instalar pipelines via URL ou upload

**Complexidade:** Alta — requer novo serviço Python + integração no fluxo de streaming.

---

### Channels (Fase 2 — Média Prioridade)

**Referência:** `library-base/open-webui-main/backend/open_webui/routers/channels.py`

**Abordagem no LibreChat:**
1. Criar modelo Mongoose `Channel` com mensagens e membros
2. Criar rotas `api/server/routes/channels.js`
3. Integrar com WebSocket existente (LibreChat usa Socket.io)
4. Criar UI React de channels

**Complexidade:** Média — LibreChat já tem WebSocket/Socket.io via Redis PubSub.

## Ordem de Implementação Recomendada

```
Fase 1 (atual):
  ✅ Análise dos repositórios
  ✅ Documentação de arquitetura
  ⏳ Docker Compose base do AiHub

Fase 2:
  1. Ollama nativo (proxy + UI)
  2. RBAC com grupos
  3. Model Builder UI básico
  4. Channels

Fase 3:
  5. SCIM 2.0 (enterprise critico)
  6. Pipelines service (Python)
  7. Memories avançadas
  8. Automations

Fase 4:
  9. PWA
  10. Functions Builder
  11. Polimento e documentação pt-BR
  12. Release v1.0
```
