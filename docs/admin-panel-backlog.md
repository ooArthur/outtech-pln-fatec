# Admin Panel — Backlog de Funcionalidades

> Legenda de status: ✅ Existe | ⚙️ Parcial | 🔨 Precisa criar
> Legenda de esforço: 🟢 P (1–3 dias) | 🟡 M (1–2 sem) | 🟠 G (2–4 sem) | 🔴 XG (1+ mês)

---

## Conexão de Modelos

> Referência: `aihub-admin/src/components/configuration/sections/`

| Funcionalidade | Status | Esforço | Justificativa |
|----------------|--------|---------|---------------|
| Visualizar/configurar Azure OpenAI | ✅ | — | — |
| Visualizar/configurar AWS Bedrock | ✅ | — | — |
| Visualizar/configurar Google Vertex | ✅ | — | — |
| Criar custom endpoint (ex: LiteLLM) | ✅ | — | — |
| Importar config via YAML | ✅ | — | — |
| Remover endpoint | ✅ | — | Botão de delete funcional na UI |
| Testar conexão via UI | 🔨 | 🟡 M | Precisa de endpoint de teste no backend + feedback visual de status no frontend |

---

## Gestão de Usuários

> Referência: `aihub-admin/src/components/users/`

| Funcionalidade | Status | Esforço | Justificativa |
|----------------|--------|---------|---------------|
| Listar usuários | ✅ | — | — |
| Ver detalhes do usuário | ✅ | — | — |
| Criar usuário manualmente | ✅ | — | — |
| Editar dados do usuário | ✅ | — | — |
| Alterar role do usuário | ✅ | — | — |
| Deletar usuário | ✅ | — | — |
| Banir usuário | ⚙️ | 🟢 P | Backend `banViolation` existe — só falta UI (toggle/botão no `UserDetailDialog`) |
| Gestão de grupos | ⚙️ | 🟡 M | Rota `/api/admin/groups` existe — precisa de UI para listar, criar, editar e associar usuários |
| Operações em massa | 🔨 | 🟡 M | Seleção múltipla + ações em lote (banir, deletar, alterar role). Depende de endpoint batch no backend |
| Importar usuários (CSV/LDAP) | 🔨 | 🔴 XG | CSV: parsing + validação + UI. LDAP: protocolo de sync completo. São dois sub-projetos distintos |

---

## Gestão de Integrações de Acesso (Azure AD / Google SSO)

> Referência: `aihub-admin/src/routes/auth/openid/` | translations: `com_config_group_oauth`, `socialLogins`

| Funcionalidade | Status | Esforço | Justificativa |
|----------------|--------|---------|---------------|
| Login via OpenID Connect (Azure AD, Google) | ⚙️ | — | Funciona — rota `/auth/openid/callback` implementada |
| Configurar OAuth / Social Logins | ⚙️ | — | Configurável via config panel genérico |
| Ativar/desativar providers individualmente | 🔨 | 🟢 P | Toggle simples sobre campos já existentes no config panel |
| Tela dedicada de gestão de integrações | 🔨 | 🟡 M | Nova página com cards por provider (Azure AD, Google, SAML). UX focada em integrações |
| Testar conexão SSO via UI | 🔨 | 🟡 M | Fluxo de test-login redirect + validação de callback + feedback de erro/sucesso |
| Sincronizar usuários do Azure AD (SCIM/LDAP) | 🔨 | 🔴 XG | Implementação do protocolo SCIM 2.0 ou sync via LDAP. Full-stack complexo |

---

## Analytics de Uso de Tokens

> Referência: `aihub-admin/src/components/dashboard/DashboardPage.tsx` | capability: `read_usage`

> **Pré-requisito:** o backend registra tokens por mensagem mas não há agregação nem API de analytics — toda essa seção requer implementação full-stack.

| Funcionalidade | Status | Esforço | Justificativa |
|----------------|--------|---------|---------------|
| Permissão `read_usage` | ⚙️ | — | Capability definida, sem UI que a consuma |
| Dashboard de uso de tokens (visão geral) | 🔨 | 🟠 G | API de agregação no backend (MongoDB aggregation pipeline) + componentes de chart no frontend |
| Consumo por usuário | 🔨 | 🟡 M | Depende da API de agregação acima. Filtro + tabela/gráfico por usuário |
| Consumo por modelo | 🔨 | 🟡 M | Mesmo pipeline, agrupado por modelo |
| Consumo por período | 🔨 | 🟢 P | Date range picker sobre os dados já agregados |
| Estimativa de custo | 🔨 | 🟡 M | Tabela de preços por modelo (configurável) + cálculo sobre tokens consumidos |
| Exportar relatório de uso | 🔨 | 🟢 P | CSV export após dados disponíveis via API |

---

## Auditoria de Chat

> Referência: `aihub-admin/src/components/grants/AuditLogTab.tsx` (audit de ações admin, não de chat)

> **Pré-requisito:** dados existem no MongoDB — falta API de consulta administrativa e UI.

| Funcionalidade | Status | Esforço | Justificativa |
|----------------|--------|---------|---------------|
| Audit log de ações administrativas | ✅ | — | Filtra por ação/data/ator, exporta CSV |
| Ver conversas dos usuários (listagem) | 🔨 | 🟡 M | Nova rota admin no backend + página de listagem no admin com filtros por usuário/data |
| Ver histórico de chat de usuário específico | 🔨 | 🟢 P | Depende da listagem acima — é uma view de detalhe da conversa selecionada |
| Buscar por conteúdo de mensagem | 🔨 | 🟡 M | Requer índice de texto no MongoDB (ou MeiliSearch) + UI de busca |
| Filtrar por modelo usado | 🔨 | 🟢 P | Filtro adicional sobre a listagem de conversas |
| Exportar conversa específica | 🔨 | 🟢 P | JSON ou PDF de uma conversa selecionada |

---

## Resumo por Esforço

| Esforço | Itens | Total estimado |
|---------|-------|----------------|
| 🟢 P (1–3 dias) | Remover endpoint, Banir usuário, Ativar/desativar SSO providers, Consumo por período, Exportar relatório, Ver histórico por usuário, Filtrar por modelo, Exportar conversa | ~8 itens |
| 🟡 M (1–2 sem) | Testar conexão modelo, Gestão de grupos, Operações em massa, Tela SSO dedicada, Testar SSO, Consumo por usuário, Consumo por modelo, Estimativa de custo, Ver conversas (listagem), Buscar por conteúdo | ~10 itens |
| 🟠 G (2–4 sem) | Dashboard analytics (full-stack) | ~1 item |
| 🔴 XG (1+ mês) | Importar usuários CSV/LDAP, Sync Azure AD SCIM | ~2 itens |
