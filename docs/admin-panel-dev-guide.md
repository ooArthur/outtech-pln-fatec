# Admin Panel — Guia de Desenvolvimento para Claude

> Documento de referência para análise e implementação das features do painel admin do AiHub.
> Sempre leia este arquivo no início de uma sessão de desenvolvimento do admin panel.

---

## 1. Contexto dos Projetos

São dois repositórios distintos que trabalham juntos:

| Repositório | Caminho | Responsabilidade |
|-------------|---------|-----------------|
| `aihub` | `/Users/arthurrosa/Documents/GitHub/aihub` | Backend LibreChat (API REST em `/api/admin/*`) |
| `aihub-admin` | `/Users/arthurrosa/Documents/GitHub/aihub-admin` | Frontend do painel admin (React + TanStack) |

---

## 2. Stack do aihub-admin

| Camada | Tecnologia |
|--------|-----------|
| Framework | TanStack Start (SSR) |
| Roteamento | TanStack Router (file-based) |
| Estado/Fetch | TanStack Query v5 (`useQuery`, `useMutation`) |
| UI | React 18 + TypeScript + Tailwind CSS |
| Chamadas API | `apiFetch` em `src/server/utils/api.ts` (auth automática) |
| i18n | JSON em `src/locales/en/translation.json` |

---

## 3. Padrões de Código Obrigatórios

### 3.1 Chamada de API (sempre usar `apiFetch`)

```ts
// src/server/minha-feature.ts
import { apiFetch, extractApiError } from './utils/api';

export async function listarItens(): Promise<Item[]> {
  const response = await apiFetch('/api/admin/minha-rota');
  if (!response.ok) throw new Error(`Erro: ${response.status}`);
  return response.json();
}
```

### 3.2 Componente com dados (TanStack Query)

```tsx
// src/components/minha-feature/MinhaPage.tsx
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';

const { data = [], isLoading } = useQuery({
  queryKey: ['minha-feature'],
  queryFn: listarItens,
});

const queryClient = useQueryClient();
const mutation = useMutation({
  mutationFn: criarItem,
  onSuccess: () => queryClient.invalidateQueries({ queryKey: ['minha-feature'] }),
});
```

### 3.3 Nova rota (TanStack Router file-based)

Criar arquivo em `src/routes/_app/nova-pagina.tsx` — o router gera `routeTree.gen.ts` automaticamente.

### 3.4 Tradução

Adicionar chaves em `src/locales/en/translation.json` e usar via hook:
```tsx
import { useLocalize } from '@/hooks';
const localize = useLocalize();
// uso: localize('minha_chave')
```

### 3.5 Backend novo (aihub)

Novo código de backend vai em `packages/api/src/` (TypeScript), **não** em `api/` (JS legado).

---

## 4. Estrutura de Diretórios de Referência

```
aihub-admin/src/
├── components/
│   ├── users/          ← referência de feature completa (CRUD)
│   ├── access/         ← referência de roles/grupos
│   ├── grants/         ← referência de audit log + capabilities
│   └── configuration/  ← referência de config form complexo
├── server/             ← funções que chamam a API (server-side)
│   ├── utils/api.ts    ← apiFetch (sempre usar este)
│   ├── users.ts        ← padrão de referência para novos módulos
│   └── groups.ts, roles.ts, capabilities.ts...
├── routes/_app/        ← páginas (file-based routing)
├── types/              ← interfaces TypeScript
├── hooks/              ← hooks reutilizáveis
└── locales/en/         ← traduções
```

---

## 5. Protocolo de Análise (antes de qualquer implementação)

Antes de implementar qualquer feature, executar estes passos em paralelo:

```bash
# 1. Ver o que já existe no frontend
ls aihub-admin/src/components/<area>/
ls aihub-admin/src/server/

# 2. Ver o que já existe no backend
ls aihub/api/server/routes/admin/
ls aihub/packages/api/src/admin/

# 3. Buscar traduções existentes relacionadas
grep -n "<termo>" aihub-admin/src/locales/en/translation.json -i

# 4. Verificar tipos já definidos
grep -n "<termo>" aihub-admin/src/types/ -ri

# 5. Verificar capabilities/permissões existentes
grep -n "<termo>" aihub-admin/src/server/capabilities.ts -i
```

---

## 6. Features a Implementar — Passo a Passo

---

### 6.1 Remover Endpoint (Conexão de Modelos)
**Status:** ✅ Já implementado — botão de delete funcional na UI.

---

### 6.2 Testar Conexão via UI (Conexão de Modelos)
**Esforço:** 🟡 M (1–2 semanas)

**Análise prévia:**
```bash
grep -rn "test\|ping\|health" aihub/api/server/routes/admin/ -i
grep -rn "test\|verify" aihub-admin/src/components/configuration/ -i
```

**Passos:**
1. **Backend:** criar rota `POST /api/admin/config/endpoints/:name/test` em `packages/api/src/admin/`
   - Fazer uma chamada de teste ao provider (ex: listar modelos disponíveis)
   - Retornar `{ ok: true, latencyMs: number }` ou `{ ok: false, error: string }`
2. **Frontend:** adicionar botão "Testar" em cada card de provider no `EndpointsRenderer.tsx`
3. Criar `testEndpointConnection(name)` em `src/server/config.ts`
4. Usar `useMutation` (não `useQuery` — é uma ação)
5. Mostrar feedback inline: spinner → ✅ conectado (Xms) ou ❌ erro com mensagem
6. Adicionar traduções: `com_config_test_connection`, `com_config_test_success`, `com_config_test_failed`

---

### 6.3 Banir Usuário
**Esforço:** 🟢 P (1 dia)

**Análise prévia:**
```bash
grep -n "ban\|block" aihub/api/server/routes/admin/users.js -i
grep -n "ban\|block" aihub-admin/src/components/users/UserDetailDialog.tsx -i
grep -n "ban\|block" aihub-admin/src/server/users.ts -i
```

**Passos:**
1. Verificar se existe campo `banned: boolean` no modelo de usuário e rota de ban no backend
2. Se faltar rota: criar `PATCH /api/admin/users/:id/ban` em `packages/api/src/admin/users.ts`
3. No frontend: adicionar toggle "Banir usuário" em `UserDetailDialog.tsx`
   - Referência de padrão: como o toggle de role é feito no mesmo arquivo
4. Criar `banUser(id, banned)` em `src/server/users.ts`
5. `invalidateQueries(['users'])` no `onSuccess`
6. Adicionar traduções: `com_user_ban`, `com_user_unban`, `com_user_ban_confirm`

---

### 6.4 Gestão de Grupos
**Esforço:** 🟡 M (1–2 semanas)

**Análise prévia:**
```bash
cat aihub-admin/src/server/groups.ts
grep -n "group" aihub/api/server/routes/admin/groups.js -i | head -30
ls aihub-admin/src/components/access/
grep -n "group" aihub-admin/src/components/users/UsersPage.tsx -i | head -10
```

**Passos:**
1. Mapear todas as rotas existentes em `/api/admin/groups` (listar, criar, editar, deletar, associar usuários)
2. Verificar `src/server/groups.ts` — o que já está implementado vs. o que falta
3. Verificar `src/components/access/` — `CreateGroupDialog` e `EditGroupDialog` já existem
4. Identificar o que falta na UI: provavelmente a listagem de grupos com usuários associados
5. Se `GroupsTab.tsx` existir em `access/`: verificar se está conectado a dados reais ou mock
6. Completar funções faltantes em `src/server/groups.ts`
7. Conectar `GroupsTab` com queries reais
8. Adicionar ação de associar/remover usuário de grupo em `UserDetailDialog.tsx`

---

### 6.5 Operações em Massa (Usuários)
**Esforço:** 🟡 M (1–2 semanas)

**Análise prévia:**
```bash
grep -n "select\|checkbox\|bulk\|mass" aihub-admin/src/components/users/ -ri
grep -n "bulk\|batch" aihub/api/server/routes/admin/users.js -i
```

**Passos:**
1. **Backend:** verificar se existe `POST /api/admin/users/bulk` — se não, criar com body `{ ids: string[], action: 'delete'|'ban'|'setRole' }`
2. **Frontend:** adicionar coluna de checkbox em `UsersPage.tsx`
   - Manter estado `selectedIds: Set<string>`
   - Mostrar toolbar de ações quando `selectedIds.size > 0`
3. Ações disponíveis: deletar selecionados, banir selecionados, alterar role dos selecionados
4. Criar `bulkActionUsers(ids, action)` em `src/server/users.ts`
5. Confirmar com `ConfirmDialog` antes de executar
6. Adicionar traduções: `com_user_bulk_delete`, `com_user_bulk_ban`, `com_user_selected_count`

---

### 6.6 Tela Dedicada de Gestão de Integrações SSO
**Esforço:** 🟡 M (1–2 semanas)

**Análise prévia:**
```bash
grep -n "oauth\|openid\|social" aihub-admin/src/locales/en/translation.json -i
grep -rn "oauth\|openid\|google\|azure" aihub/api/strategies/ -l
cat aihub-admin/src/routes/auth/openid/callback.tsx
```

**Passos:**
1. Criar nova rota `src/routes/_app/integrations.tsx`
2. Criar `src/components/integrations/IntegrationsPage.tsx` com cards para cada provider:
   - Azure AD (OpenID Connect)
   - Google Workspace (OAuth2)
   - SAML (se aplicável)
3. Cada card mostra: status (ativo/inativo), campos de configuração (client_id, tenant_id, etc.)
4. Ler configuração atual via `apiFetch('/api/config')` — os campos OAuth já estão expostos
5. Salvar via `PATCH /api/admin/config` (já existente)
6. Adicionar link na `Sidebar.tsx`
7. Adicionar traduções e capability check (`manage:config` ou criar `manage:integrations`)

---

### 6.7 Ativar/Desativar Providers SSO individualmente
**Esforço:** 🟢 P (1–2 dias)

**Pré-requisito:** 6.6 (Tela de Integrações) ou fazer como toggle no config panel existente.

**Passos:**
1. Identificar campo no schema de config que habilita/desabilita cada provider (ex: `socialLogins` array)
2. Adicionar toggle switch em cada card de provider na tela de integrações (ou no config panel)
3. `PATCH /api/admin/config` com o campo atualizado
4. Sem necessidade de restart se o backend recarregar config dinamicamente — verificar

---

### 6.8 Testar Conexão SSO via UI
**Esforço:** 🟡 M (1 semana)

**Análise prévia:**
```bash
cat aihub-admin/src/routes/auth/openid/callback.tsx
grep -rn "openid\|oauth.*test\|sso.*test" aihub/api/strategies/ -i
```

**Passos:**
1. **Backend:** criar `GET /api/admin/integrations/:provider/test`
   - Redireciona para o provider e valida callback
   - Retorna `{ ok: true }` se autenticação completar
2. **Frontend:** botão "Testar SSO" que abre popup/redirect de login de teste
3. Capturar resultado do callback em `src/routes/auth/openid/callback.tsx`
4. Mostrar resultado: ✅ integração funcionando ou ❌ com detalhe do erro

---

### 6.9 Dashboard de Analytics de Tokens
**Esforço:** 🟠 G (2–4 semanas) — full-stack

**Análise prévia:**
```bash
# Verificar o que o MongoDB tem sobre tokens
grep -rn "tokenCount\|token_count\|promptTokens\|completionTokens" aihub/api/ -l
grep -rn "tokenCount\|token_count" aihub/packages/ -l
# Verificar se há aggregation pipeline existente
grep -rn "aggregate\|group.*token" aihub/api/ -ri -l
```

**Passos — Backend (aihub):**
1. Criar `packages/api/src/admin/analytics.ts`
2. Implementar MongoDB aggregation pipeline:
   ```ts
   // Agrupado por usuário + modelo + dia
   db.messages.aggregate([
     { $match: { createdAt: { $gte: from, $lte: to } } },
     { $group: { _id: { user: '$userId', model: '$model', day: { $dateToString: ... } },
                 tokens: { $sum: '$tokenCount' } } }
   ])
   ```
3. Criar rota `GET /api/admin/analytics/tokens?from=&to=&groupBy=user|model|day`
4. Criar rota `GET /api/admin/analytics/tokens/export` (CSV)

**Passos — Frontend (aihub-admin):**
5. Instalar biblioteca de charts (verificar se alguma já está no package.json primeiro)
6. Criar `src/components/dashboard/TokenAnalytics.tsx`
   - Date range picker (from/to)
   - Toggle de agrupamento (por usuário / por modelo / por dia)
   - Gráfico de barras/linha + tabela de dados
7. Criar `src/server/analytics.ts` com `fetchTokenAnalytics(params)`
8. Conectar ao `DashboardPage.tsx` via `useQuery`
9. Adicionar botão de exportar CSV
10. Gate por capability `read_usage` (já existe)

---

### 6.10 Auditoria de Chat (Ver Conversas dos Usuários)
**Esforço:** 🟡 M (1–2 semanas) — full-stack

**Análise prévia:**
```bash
# Ver modelo de conversas no backend
grep -rn "Conversation\|conversation" aihub/api/models/ -l
grep -rn "getConversations\|listConversations" aihub/api/ -ri -l
# Ver se há rota admin para conversas
grep -rn "conversation" aihub/api/server/routes/admin/ -i
```

**Passos — Backend (aihub):**
1. Criar rota `GET /api/admin/conversations?userId=&model=&from=&to=&q=`
   - Paginada (limit/offset ou cursor)
   - Suporte a busca textual (usar índice MongoDB ou MeiliSearch já disponível)
2. Criar rota `GET /api/admin/conversations/:id` — detalhe com mensagens
3. Criar rota `GET /api/admin/conversations/:id/export` — JSON/texto da conversa
4. Proteger com capability (criar `read:conversations` ou reusar `read_usage`)

**Passos — Frontend (aihub-admin):**
5. Criar rota `src/routes/_app/conversations.tsx`
6. Criar `src/components/conversations/ConversationsPage.tsx`
   - Filtros: usuário (typeahead), modelo, período
   - Tabela: usuário | modelo | data | nº de mensagens | preview da primeira mensagem
7. Criar `ConversationDetailDialog.tsx` — exibe mensagens da conversa selecionada
8. Criar `src/server/conversations.ts` com as funções de fetch
9. Adicionar link na `Sidebar.tsx`
10. Adicionar traduções

---

### 6.11 Buscar por Conteúdo de Mensagem
**Esforço:** 🟡 M (1 semana)
**Pré-requisito:** 6.10 (listagem de conversas)

**Análise prévia:**
```bash
# MeiliSearch já está na stack — verificar se mensagens são indexadas
grep -rn "meili\|meilisearch" aihub/api/ -ri -l
grep -rn "Message\|message.*index" aihub/api/app/clients/tools/ -ri -l
```

**Passos:**
1. Verificar se mensagens já são indexadas no MeiliSearch (provável que sim para o chat search)
2. Se sim: criar rota admin `GET /api/admin/messages/search?q=` que usa o índice existente mas sem filtro de usuário
3. Se não: adicionar `$text` index no MongoDB na coleção de mensagens
4. No frontend: adicionar campo de busca full-text em `ConversationsPage.tsx`
5. Destacar termo buscado nos resultados (highlight)

---

## 7. Checklist por Feature (usar em toda implementação)

Antes de considerar uma feature completa, verificar:

- [ ] Backend: rota criada em `packages/api/src/admin/` (TypeScript)
- [ ] Backend: rota protegida com `requireAdmin` middleware
- [ ] Backend: capability check adequado
- [ ] Frontend: função em `src/server/<modulo>.ts` usando `apiFetch`
- [ ] Frontend: `useQuery` / `useMutation` com `queryKey` correto
- [ ] Frontend: `invalidateQueries` no `onSuccess` das mutations
- [ ] Frontend: loading state tratado
- [ ] Frontend: error state tratado (toast ou inline)
- [ ] Tradução: todas as strings em `locales/en/translation.json`
- [ ] Sidebar: link adicionado se for nova página (com capability check)
- [ ] Tipos: interfaces em `src/types/` se necessário

---

## 8. Referências Rápidas

| O que preciso | Onde olhar |
|---------------|-----------|
| Como fazer CRUD completo | `src/components/users/` (melhor exemplo) |
| Como fazer audit log | `src/components/grants/AuditLogTab.tsx` |
| Como fazer config form | `src/components/configuration/ConfigPage.tsx` |
| Como proteger por capability | `src/hooks/useCapabilities.ts` |
| Como fazer dialog de confirmação | `src/components/access/ConfirmDialog.tsx` |
| Como fazer export CSV | `src/components/grants/AuditLogTab.tsx` (linha ~47) |
| Padrão de rota backend admin | `aihub/api/server/routes/admin/users.js` |
| Padrão de rota backend (TS) | `aihub/packages/api/src/admin/roles.ts` |
