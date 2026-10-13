# AiHub — Passos de Implementação

> ## 📜 Documento histórico
>
> Este é o **roteiro original** de implementação, escrito no início do projeto (2026-06).
> Ele descreve *o que construir e onde*, e continua útil como mapa do código — os caminhos
> de arquivo e as referências de design seguem válidos.
>
> ⚠️ **Os checkboxes abaixo não refletem o estado atual.** A maior parte destes passos está
> concluída e em produção há meses. Para o estado real, veja:
>
> - **[../../CHANGELOG.md](../../CHANGELOG.md)** — o que está pronto, versão a versão
> - **[../arquitetura.md](../arquitetura.md)** — onde cada coisa mora hoje
>
> Não atualize os checkboxes deste arquivo. Ele é registro do plano, não do progresso.

---

> Documento técnico de referência para desenvolvimento do AiHub.
> Cada passo descreve o que construir, onde no código e qual a referência de governança.

---

## Passo 1 — Customização da Tela de Login

**Objetivo:** substituir a identidade visual padrão pela da AIHub.

### O que fazer

- [ ] Trocar logo na tela de login por logo AIHub (branca/colorida conforme fundo)
- [ ] Aplicar paleta de cores AIHub (primária, secundária, backgrounds)
- [ ] Atualizar título da aba / `<title>` para "AiHub"
- [ ] Remover qualquer referência a nomes externos no rodapé ou header
- [ ] Customizar mensagem de boas-vindas e texto de suporte

### Onde no código (LibreChat base)

```
client/src/components/Auth/           → componentes de login/registro
client/src/style.css                  → variáveis CSS globais (cores, fontes)
client/public/assets/logo-outtech.png    → logo principal (variante escura: logo-outtech-dark.png)
client/public/manifest.json           → nome e ícone do app (PWA futuro)
client/index.html                     → <title> e meta tags
```

### Critérios de conclusão

- Tela de login exibe logo e cores AIHub
- Nenhuma referência externa visível ao usuário
- Funciona em dark e light mode

---

## Passo 2 — Painel de Administração — Estrutura Base

**Objetivo:** criar a rota, layout e navegação da área de admin — que não existe no estado atual.

### O que fazer

- [ ] Criar rota `/admin` protegida por role `admin`
- [ ] Criar layout de administração com sidebar de navegação interna
- [ ] Itens da sidebar admin: Modelos, Usuários, Integrações, Analytics, Auditoria
- [ ] Middleware de proteção: qualquer acesso sem role `admin` redireciona para `/`
- [ ] Adicionar entrada "Administração" na sidebar principal do chat (visível apenas para admins)

### Onde no código

```
Backend:
  api/server/routes/admin/          → rotas existentes (auth, groups, roles, users) — expandir
  api/server/middleware/             → criar/reutilizar middleware checkAdmin

Frontend:
  client/src/routes/                → criar AdminRoute.tsx
  client/src/components/Admin/      → criar diretório com layout e sub-páginas
  client/src/components/Nav/        → adicionar link de admin na sidebar principal
```

### Referência de design (Open WebUI)

```
library-base/open-webui-main/src/lib/components/admin/
  ├── Settings.svelte     → estrutura do painel admin
  ├── Users.svelte        → gestão de usuários
  └── Analytics.svelte    → analytics dashboard
```

### Critérios de conclusão

- Rota `/admin` acessível apenas por admins
- Layout com sidebar interna navegável
- Link visível na sidebar do chat para usuários admin

---

## Passo 3 — Admin: Conexão de Modelos

**Objetivo:** permitir que administradores configurem provedores de AI (Azure OpenAI, AWS Bedrock, Google Vertex AI) via interface, sem editar arquivos de configuração ou variáveis de ambiente.

### O que fazer

- [ ] Página `/admin/models` com lista de provedores disponíveis
- [ ] Formulário por provedor:
  - **Azure OpenAI:** endpoint, API key, deployment name, versão da API
  - **AWS Bedrock:** access key, secret key, region, model IDs
  - **Google Vertex AI:** project ID, location, credentials JSON
- [ ] Salvar configurações no banco (criptografado — nunca em texto puro)
- [ ] Testar conexão ("Test Connection") antes de salvar
- [ ] Ativar/desativar provedores sem deletar configuração
- [ ] Listar modelos disponíveis após conexão validada

### Onde no código

```
Backend:
  api/server/routes/admin/connections.js  → novo: CRUD de conexões de provedores
  api/server/services/Config/providers.js → novo: validação e teste de conexão
  api/db/models/ProviderConfig.js         → novo: model Mongoose para configs (campos criptografados)

Frontend:
  client/src/components/Admin/Models/
    ├── ProviderList.tsx          → lista de provedores configurados
    ├── ProviderForm.tsx          → formulário de configuração
    └── ConnectionTestButton.tsx  → botão de teste de conectividade
```

### Referência

```
library-base/open-webui-main/src/lib/components/admin/Settings/Connections.svelte  → fluxo de UI
library-base/open-webui-main/src/lib/components/admin/Settings/Models.svelte       → listagem de modelos
```

### Critérios de conclusão

- Admin configura Azure/Bedrock/Vertex via UI sem tocar em arquivos
- Credenciais salvas criptografadas no banco
- "Test Connection" valida antes de salvar
- Modelos disponíveis aparecem no seletor do chat após ativação

---

## Passo 4 — Admin: Gestão de Usuários e Grupos

**Objetivo:** painel completo para gerenciar usuários, grupos e permissões — com mais controle do que o LibreChat oferece nativamente.

### O que fazer

**Usuários:**
- [ ] Listar todos os usuários (paginado, com busca e filtros)
- [ ] Ver detalhes: nome, email, role, status, data de criação, último acesso
- [ ] Editar role (admin / usuário)
- [ ] Ativar / desativar / deletar usuário
- [ ] Resetar senha manualmente
- [ ] Ver quais grupos o usuário pertence

**Grupos:**
- [ ] Criar e gerenciar grupos de usuários
- [ ] Atribuir usuários a grupos
- [ ] Definir permissões por grupo: quais modelos podem usar, limites de tokens

### Onde no código

```
Backend:
  api/server/routes/admin/users.js    → expandir: ativar, desativar, reset password
  api/server/routes/admin/groups.js   → expandir: CRUD completo + membros + permissões
  api/db/models/Group.js              → expandir model Mongoose para incluir permissões de modelo

Frontend:
  client/src/components/Admin/Users/
    ├── UserTable.tsx          → tabela paginada com busca
    ├── UserDetail.tsx         → drawer/modal de detalhes e edição
    └── UserGroupBadge.tsx     → exibe grupos do usuário
  client/src/components/Admin/Groups/
    ├── GroupList.tsx
    ├── GroupForm.tsx
    └── GroupPermissions.tsx   → configuração de acesso a modelos e limites
```

### Referência

```
library-base/open-webui-main/src/lib/components/admin/Users.svelte
library-base/open-webui-main/backend/open_webui/routers/groups.py
library-base/open-webui-main/backend/open_webui/utils/access_control/
```

### Critérios de conclusão

- Admin visualiza, edita e desativa usuários
- Grupos com permissões de modelo funcionais
- Usuário desativado não consegue logar

---

## Passo 5 — Admin: Gestão de Integrações (Azure AD / Google)

**Objetivo:** configurar e gerenciar SSO com Azure AD e Google Workspace via interface, sem editar variáveis de ambiente.

### O que fazer

- [ ] Página `/admin/integrations` com lista de integrações disponíveis
- [ ] **Azure AD (Entra ID):**
  - Campos: Tenant ID, Client ID, Client Secret, redirect URI
  - Ativar/desativar SSO Azure
  - Testar fluxo de autenticação
  - Configurar mapeamento de grupos Azure → grupos AiHub
- [ ] **Google Workspace:**
  - Campos: Client ID, Client Secret, domínio autorizado
  - Ativar/desativar SSO Google
  - Testar fluxo de autenticação
- [ ] Configurações persistem no banco (criptografadas)
- [ ] Quando ativo, botão de login externo aparece automaticamente na tela de login

### Onde no código

```
Backend:
  api/server/routes/admin/integrations.js  → novo: CRUD de config de SSO
  api/strategies/openidStrategy.js         → adaptar para ler config do banco (não só .env)
  api/strategies/googleStrategy.js         → adaptar para ler config do banco
  api/db/models/IntegrationConfig.js       → novo: model para configs de SSO

Frontend:
  client/src/components/Admin/Integrations/
    ├── IntegrationList.tsx
    ├── AzureADForm.tsx
    └── GoogleForm.tsx
```

### Critérios de conclusão

- Admin configura Azure AD e Google via UI
- SSO funciona sem restart do servidor após salvar
- Login externo aparece na tela de login automaticamente quando ativo

---

## Passo 6 — Admin: Analytics e Uso de Tokens

**Objetivo:** visibilidade completa de consumo de AI — por usuário, modelo e período.

### O que fazer

- [ ] Dashboard com métricas gerais:
  - Total de conversas (hoje / semana / mês)
  - Total de tokens consumidos (input + output)
  - Usuários ativos
  - Modelos mais usados (ranking)
- [ ] Gráfico de uso ao longo do tempo (linha, por dia/semana)
- [ ] Tabela: uso por usuário (tokens, conversas, modelo predominante)
- [ ] Tabela: uso por modelo (total tokens, total conversas, usuários únicos)
- [ ] Filtros: por período, por usuário, por modelo
- [ ] Exportar relatório CSV

### Onde no código

```
Backend:
  api/server/routes/admin/analytics.js    → novo: endpoints de métricas
  api/server/services/analytics.js        → novo: queries MongoDB de agregação
  api/db/models/Message.js                → já existe — adicionar índices para analytics

Frontend:
  client/src/components/Admin/Analytics/
    ├── Dashboard.tsx              → cards de métricas gerais
    ├── UsageChart.tsx             → gráfico de linha (recharts ou similar)
    ├── UserUsageTable.tsx         → tabela por usuário
    ├── ModelUsageTable.tsx        → tabela por modelo
    └── ExportButton.tsx           → export CSV
```

### Referência

```
library-base/open-webui-main/src/lib/components/admin/Analytics/
library-base/open-webui-main/backend/open_webui/routers/analytics.py
```

### Critérios de conclusão

- Admin vê total de tokens por usuário e modelo no período
- Gráfico de uso por dia funcional
- Export CSV disponível

---

## Passo 7 — Admin: Auditoria e Logs de Conversas

**Objetivo:** rastreabilidade completa — admin pode ver qual usuário teve qual conversa, quando e com qual modelo.

### O que fazer

- [ ] Tabela de auditoria com todas as conversas da plataforma:
  - Usuário, data/hora, modelo usado, número de mensagens, tokens
- [ ] Busca por usuário, modelo, período
- [ ] Abrir e ler o conteúdo de qualquer conversa (modo leitura)
- [ ] Log de ações administrativas (quem alterou o quê e quando)
- [ ] Filtro por tipo de evento: login, logout, conversa criada, usuário editado
- [ ] Exportar logs em CSV / JSON

### Onde no código

```
Backend:
  api/server/routes/admin/audit.js        → novo: listagem de conversas e eventos
  api/server/middleware/auditLogger.js    → novo: middleware para registrar ações admin
  api/db/models/AuditLog.js              → novo: model para eventos de auditoria
  api/db/models/Conversation.js          → já existe — usar para listagem admin

Frontend:
  client/src/components/Admin/Audit/
    ├── AuditTable.tsx           → tabela paginada de eventos
    ├── ConversationViewer.tsx   → visualizador read-only de conversa
    ├── EventFilters.tsx         → filtros de busca
    └── ExportButton.tsx         → export CSV/JSON
```

### Critérios de conclusão

- Admin visualiza todas as conversas da plataforma
- Pode abrir e ler qualquer conversa no modo somente leitura
- Ações administrativas registradas com timestamp e usuário responsável

---

## Passo 8 — Chat: Pastas, System Prompts e Import/Export

**Objetivo:** dar ao usuário controle completo sobre organização e contexto das suas conversas.

### 8a — Pastas de Conversas

- [ ] Criar, renomear e deletar pastas
- [ ] Arrastar conversas para pastas (drag-and-drop)
- [ ] Pasta padrão "Sem pasta" para conversas não organizadas
- [ ] Expandir/colapsar pastas na sidebar

```
Frontend:
  client/src/components/Nav/ConversationFolder.tsx  → novo componente de pasta
  client/src/components/Nav/Sidebar.tsx             → integrar folders
Backend:
  api/server/routes/folders.js  → CRUD de pastas (vincular conversas)
  api/db/models/Folder.js       → novo: model de pasta com userId e conversationIds
```

### 8b — System Prompts

- [ ] Configurar system prompt por conversa (no início de um chat)
- [ ] Biblioteca de system prompts salvos (reutilizáveis)
- [ ] Prompt padrão configurável por grupo (admin define)
- [ ] Visualização do system prompt ativo no header do chat

```
Frontend:
  client/src/components/Chat/SystemPromptConfig.tsx  → selector + editor
  client/src/components/Admin/Prompts/               → gerenciamento de prompts padrão
Backend:
  api/server/routes/prompts.js   → já existe — expandir para prompts de grupo
```

### 8c — Import/Export de Documentos

**Import (enviar para o chat):**
- [ ] Arrastar ou selecionar arquivos: PDF, DOCX, TXT, XLSX, CSV, imagens
- [ ] Extração de texto para contexto (RAG inline)
- [ ] Feedback de progresso de upload

**Export (salvar do chat):**
- [ ] Exportar conversa completa como PDF
- [ ] Exportar como DOCX formatado
- [ ] Exportar como Markdown
- [ ] Exportar como JSON (dados brutos)

```
Frontend:
  client/src/components/Chat/DocumentUpload.tsx   → upload com drag-and-drop
  client/src/components/Chat/ExportMenu.tsx        → menu de opções de export
Backend:
  api/server/routes/files.js       → já existe — expandir para novos formatos
  api/server/services/export.js    → novo: gerar PDF, DOCX, MD a partir de conversa
```

### Critérios de conclusão

- Usuário organiza conversas em pastas com drag-and-drop
- System prompt configurável por conversa
- Upload de PDF/DOCX com conteúdo extraído para contexto
- Export da conversa em PDF, DOCX e Markdown

---

## Passo 9 — Sidebar: Link de Administração

**Objetivo:** acesso rápido à área admin diretamente da sidebar do chat.

### O que fazer

- [ ] Ícone + label "Administração" no rodapé da sidebar
- [ ] Visível somente para usuários com role `admin`
- [ ] Destaque visual quando a rota `/admin` está ativa
- [ ] Badge com número de alertas/pendências (ex: usuários aguardando aprovação)

```
Frontend:
  client/src/components/Nav/Sidebar.tsx  → adicionar item condicional ao rodapé
  client/src/components/Nav/AdminBadge.tsx → badge de pendências (opcional Fase 2)
```

### Critérios de conclusão

- Link aparece na sidebar apenas para admins
- Navega para `/admin` corretamente
- Não visível para usuários comuns

---

## Passo 10 — RBAC de Modelos/Endpoints por Role e Grupo

**Objetivo:** restringir quais modelos/endpoints cada usuário vê e pode invocar, aplicando a regra a uma **role** ou **grupo** (ex.: "Claude Opus só para o time de Dev"). Backward-compat: sem nenhuma regra configurada, todos veem tudo.

**Status:** ✅ Backend concluído e aprovado em revisão final (ready to merge). ⏳ UI admin pendente (aguardando reconciliação com o design da página de Modelos com abas Exibição/Acesso).

### Arquitetura

- **Registro de recursos governados** (`GovernedModel`): modelos são strings e a ACL exige `resourceId` ObjectId — cada par `(endpoint, modelId)` ou endpoint inteiro que o admin queira controlar vira um documento com `_id` real. Granularidade dupla: model-level e endpoint-level.
- **Filtragem por principal** no merge point `ModelController.loadModels`: após carregar default + custom (incluindo auto-descoberta `fetch: true`), a lista é filtrada por `filterModelsByAccess` usando os principals do usuário (user + grupos + role, via `getUserPrincipals`). O cache bruto de fetch permanece compartilhado; a filtragem downstream elimina vazamento entre usuários.
- **Enforcement duplo:** modelo governado sem `VIEW` some do `GET /api/models` **e** é bloqueado na invocação (`validateModel` consulta a mesma lista filtrada — paridade garantida).
- **Atribuição via rota admin dedicada** (decisão 2026-06-30): grant/revoke gravam `AclEntry` direto pelo `PermissionService`, sem passar pelo fluxo genérico de sharing de usuário. Modelo/endpoint não são compartilháveis por usuários comuns.

### Componentes

```
Backend (concluído):
  packages/data-provider/src/accessPermissions.ts     → ResourceType.MODEL/ENDPOINT + AccessRoleIds model_*/endpoint_*
  packages/data-schemas/src/schema/governedModel.ts   → registro governado (único por resourceType+endpoint+modelId+tenant)
  packages/data-schemas/src/methods/governedModel.ts  → CRUD + getGovernedResourceMap (chaves: endpoint e `${endpoint}::${modelId}`)
  packages/data-schemas/src/methods/accessRole.ts     → seed das roles model_viewer/editor/owner + endpoint_* (permBits 1/3/15)
  packages/api/src/acl/modelAccess.ts                 → filterModelsByAccess/canUseModel (lógica pura, DI, testável sem DB)
  api/server/controllers/ModelController.js           → wire da filtragem no merge point (sem req.user = sem filtro, uso interno)
  api/server/middleware/validateModel.js              → enforcement na invocação (regression lock, sem mudança de código)
  api/server/routes/admin/governedModels.js           → /api/admin/governed-models: CRUD + /:id/access|grant|revoke (ACCESS_ADMIN)

UI admin (pendente — aihub-admin):
  src/server/governedModels.ts                        → server functions TanStack
  src/routes/_app/models.tsx + components/models/     → tela de governança + diálogo de atribuição
```

### Fluxo de uso (admin)

1. `POST /api/admin/governed-models` `{ resourceType: 'model', endpoint: 'anthropic', modelId: 'claude-opus-4' }` — registra o recurso.
2. `POST /api/admin/governed-models/:id/grant` `{ principalType: 'group', principalId: '<grupo Dev>', accessRoleId: 'model_viewer' }` — concede ao grupo.
3. Usuário fora do grupo: não vê o modelo em `/api/models` e recebe `Illegal model request` se tentar invocar.

### Critérios de conclusão (backend — atendidos)

- Admin define regra por grupo (Entra ID) ou role; herança user ← grupos ← role respeitada
- Enforcement no backend (listagem + invocação), não só no front
- Sem vazamento de cache entre usuários em endpoints com `fetch: true`
- Isolamento por tenant em registro, grants e queries
- Sem regra configurada = comportamento atual (backward-compat provada em teste)

### Follow-ups não-bloqueantes (da revisão final)

- Rotear `revoke` via `PermissionService` (simetria + audit log)
- Enriquecer `GET /:id/access` com nome/email dos principals (necessário para a UI)
- Teste de isolamento por tenant para `getGovernedResourceMap`

> Plano detalhado: 

---

## Ordem de Execução Recomendada

```
Sprint 1 (UI/UX base):
  → Passo 1: Login AIHub
  → Passo 2: Estrutura do Admin + link na sidebar (Passo 9)

Sprint 2 (Governança de acesso):
  → Passo 4: Gestão de usuários e grupos
  → Passo 5: Integrações Azure AD / Google

Sprint 3 (Modelos e operação):
  → Passo 3: Conexão de modelos via UI
  → Passo 6: Analytics de tokens

Sprint 4 (Auditoria e chat):
  → Passo 7: Auditoria e logs
  → Passo 8: Pastas, system prompts, import/export
```

---

## Referências Internas

- [Análise LibreChat](../analysis/librechat-analysis.md)
- [Análise Open WebUI](../analysis/openwebui-analysis.md)
- [Feature Gap](../analysis/feature-gap.md)
- [CLAUDE.md](../../CLAUDE.md)
