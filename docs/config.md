# Contrato de configuração da imagem do chat

A mesma imagem vai para todos os clientes. Tudo o que muda de um cliente para outro entra por
**variável de ambiente em runtime** ou pelo **banco** (branding, modelos, SSO cadastrado pelo
painel), nunca por build. Este documento lista o que o AiHub acrescentou ou mudou em relação ao
LibreChat; o resto segue a [documentação do upstream](https://www.librechat.ai/docs/configuration/dotenv)
e o `.env.example`.

Conferido no código em 2026-10-11 (atualização para o LibreChat v0.8.7). Cada linha cita onde a
variável é lida.

## Requisitos

| Componente | Obrigatório | Variáveis | O que habilita |
|---|---|---|---|
| Node.js | **24.16.0** (imagem `node:24.16.0-alpine`; exigência do LibreChat desde a v0.8.7) | `.nvmrc` | build e execução |
| MongoDB | **sim** | `MONGO_URI` (sem ela o processo não sobe) | tudo |
| LiteLLM (gateway de modelos) | não para subir; sim para custo real | `LITELLM_ADMIN_API_BASE`, `LITELLM_ADMIN_KEY` ou `LITELLM_MASTER_KEY` | custo real (SpendLogs) e preço pelo catálogo da LiteLLM |
| Redis | não; necessário com 2+ réplicas; **≥ 6.2** quando usado (o resgate do código do painel usa `GETDEL`) | `USE_REDIS=true` + `REDIS_URI` (um sem o outro: erro no boot) | cache, rate limit e sessões compartilhados, streams retomáveis, presença (usuários online) |
| Meilisearch | não | `SEARCH=true`, `MEILI_HOST`, `MEILI_MASTER_KEY` | busca de conversas |
| RAG API (+ pgvector) | não | `RAG_API_URL` | arquivos e file search |

## Porta e health check

- Porta **3080** (`PORT`). Atenção: `PORT=` vazio vira porta 0 (aleatória) (`api/server/index.js:51-54`).
- A imagem define `HOST=0.0.0.0`; não sobrescreva com `localhost`.
- **`GET /health`** → `200 OK` (texto), sem autenticação (`api/server/index.js:130`). A rota só existe
  depois que o Mongo conectou e o seed rodou, então o primeiro 200 diz que o boot terminou; depois disso
  ela não volta a checar dependências. Falha no boot encerra o processo (`exit 1`).
- `/metrics` exige `Authorization: Bearer <METRICS_SECRET>`; sem a variável, responde sempre 401.

## Empresas (multiempresa e empresa única)

| Variável | Default | Efeito |
|---|---|---|
| `SINGLE_TENANT_MODE` | desligado (`true` liga) | Deploy de **uma** empresa: grupos, governança de modelos e contas criadas pelo painel sem `tenantId`. Opt-in de propósito: mapa vazio não quer dizer empresa única, e sem a chave essas escritas sem empresa são recusadas. Com qualquer entrada em `TENANT_DOMAIN_MAP` ou `TENANT_GROUP_MAP` o processo **não sobe** (contradição explícita). `packages/api/src/tenant/resolve.ts` (`isSingleTenantMode`) |
| `TENANT_DOMAIN_MAP` | `{}` | JSON `{"dominio":"empresa"}`. 2º degrau da cascata de empresa (`User.tenantId` → domínio → grupo). Os valores formam a lista de empresas conhecidas. JSON inválido desliga o degrau sem erro |
| `TENANT_GROUP_MAP` | `{}` | JSON `{"Nome do grupo":"empresa"}`, sem diferenciar caixa. 3º degrau. Grupo fora do mapa = nenhuma empresa. Na prática obrigatório com SCIM: quem foi provisionado e nunca logou só ganha empresa por aqui |
| `TENANT_ISOLATION_STRICT` | desligado | 🔴 **Nunca `true`.** Herdado do upstream: query sem contexto de empresa passa a lançar erro, e a leitura do `__base__` (branding, modelos) antes do login quebra. `packages/data-schemas/src/models/plugins/tenantIsolation.ts` |

O valor de `TENANT_*_MAP` é configuração de cada cliente e fica no deploy dele.

## Autenticação e usuários

| Variável | Default | Efeito |
|---|---|---|
| `ALLOW_ADMIN_USER_CREATE` | desligado (403) | Libera a criação manual de conta local pelo painel. Só é oferecida com o login por e-mail ligado (`ALLOW_EMAIL_LOGIN`). A empresa da conta é decidida no servidor: quem tem empresa (inclusive o admin global promovido) cria só na dele; o admin raiz, sem empresa, escolhe uma empresa conhecida num multiempresa e, num deploy sem mapas, precisa de `SINGLE_TENANT_MODE=true` (senão, 400 `tenant_mode_required`). E-mail de um domínio que `TENANT_DOMAIN_MAP` atribui a outra empresa é recusado, e o e-mail é único em todas as empresas. Conta ADMIN só por um ator ADMIN. `packages/api/src/admin/users.ts` |
| `MIN_PASSWORD_LENGTH` | 8 | Mínimo de senha, também na conta criada pelo painel (máximo 128) |
| `MAX_USERS` | ilimitado (ausente, 0, negativo ou não numérico) | Teto de contas do deploy inteiro: conta todas as empresas, também no SCIM e no painel, que criam no contexto de uma. Ao atingir, a criação falha com `USER_LIMIT_REACHED`. Ver [`deploy/max-users.md`](./deploy/max-users.md) |
| `SCIM_USER_PROVIDER` | `openid` | Provedor gravado nas contas criadas pelo SCIM: `openid`, `saml` ou `ldap`. 🔴 Tem de ser o SSO real do cliente, senão ninguém provisionado consegue logar |
| `SCIM_WINDOW` / `SCIM_MAX` | 1 min / 1000 | Rate limit das rotas SCIM. Vazio vira NaN: omita em vez de deixar vazio |
| `OPENID_GROUPS_SYNC_PARAMETER_PATH`, `OPENID_GROUPS_SYNC_MANAGED`, `OPENID_GROUPS_SYNC_PREFIX`, `OPENID_GROUPS_SYNC_TOKEN_KIND` | desligado | No login OIDC, põe ou tira a pessoa de grupos locais existentes conforme um claim. Nunca cria grupo. Exige PATH e MANAGED (lista) ou PREFIX; TOKEN_KIND `id` (padrão), `access` ou `userinfo` |
| `ALLOW_EMAIL_LOGIN`, `ALLOW_REGISTRATION` | upstream (login por e-mail ligado; registro desligado) | `ALLOW_EMAIL_LOGIN=false` esconde o formulário, faz `POST /api/auth/login` (local e LDAP) responder 403 sem avaliar a senha (`api/server/middleware/checkEmailLoginEnabled.js`) e tira a criação de conta pelo painel. Não fecha `/api/admin/login/local` (ver `ADMIN_SSO_ONLY`). Atenção: o `.env.example` traz `ALLOW_REGISTRATION=true`; não copie para produção sem querer registro aberto |
| `ADMIN_SSO_ONLY` | desligado | `true` fecha `POST /api/admin/login/local` (senha de ADMIN para o painel) com 403 `ADMIN_SSO_ONLY`, antes de avaliar a credencial. É a mesma variável, com a mesma leitura (`=== 'true'`), que o painel usa para entrar só por SSO; ponha nos dois. Para um deploy **só SSO**, ponha `ADMIN_SSO_ONLY=true` também no pod do chat: `ALLOW_EMAIL_LOGIN=false` não fecha esta rota. Ausente, a rota segue como acesso de emergência do painel (`api/server/middleware/checkAdminLocalLoginEnabled.js`) |
| `OPENID_ROLE_SYNC_ENABLED`, `OPENID_ROLE_SYNC_SOURCE`, `OPENID_ROLE_SYNC_CLAIM`, `OPENID_ROLE_SYNC_ROLE_PRIORITY`, `OPENID_ROLE_SYNC_FALLBACK_ROLE`, `OPENID_ROLE_SYNC_API_ENABLED` | desligado (upstream v0.8.7) | No login OIDC, troca o **papel** do usuário conforme um claim (os papéis são procurados na empresa do usuário). Vale para todos os provedores OpenID, inclusive os cadastrados pelo painel; um claim que só um IdP envia gera aviso "skipped" nos outros. Complementa o `OPENID_GROUPS_SYNC_*`, que cuida de grupos |
| `OPENID_REUSE_MAX_SESSION_AGE_MS` | 15 min (upstream v0.8.7) | Com reuso de tokens (`OPENID_REUSE_TOKENS` ou `reuseTokens` do painel): janela em que o token da sessão OpenID é reaproveitado no refresh em vez de girar, e piso da duração da sessão (`max(SESSION_EXPIRY, valor)`). Aumente até a vida do access token se um MCP introspecta o bearer |
| `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET` | **obrigatórias em produção** (v0.8.8) | Com `NODE_ENV=production`, faltar qualquer uma das quatro **impede o boot** (`credentialsGuard.ts`, antes de o upstream gerar credenciais temporárias). O placeholder antigo do JWT (`CHANGE_ME_…`) é recusado em qualquer ambiente, e `CREDS_*` fora do formato também. Em Kubernetes com réplicas, cada pod geraria credenciais próprias e o restart as trocaria; por isso só valores vindos do secret manager. Troque `CREDS_*` e o segredo cifrado do banco fica ilegível (ver abaixo). ⚠️ **A imagem não define `NODE_ENV`**: o manifest do deploy precisa trazer `NODE_ENV=production`; sem ele a trava não vale e o upstream gera credenciais temporárias por pod |
| `SAML_IDP_ISSUER`, `SAML_NAME_ID_FORMAT` | vazio / `persistent` (v0.8.8) | O vínculo SAML é pelo **NameID**; NameID transitório ou emissor diferente do esperado é recusado. `SAML_IDP_ISSUER`/`SAML_NAME_ID_FORMAT` valem só para o IdP definido por variável de ambiente; os IdPs cadastrados pelo painel têm o campo `idpIssuer` próprio. ⚠️ Se o IdP trocar o NameID, a conta fica trancada até alguém limpar o `samlId` dela. **Vários IdPs em multiempresa**: todo provedor precisa de `emailDomains` (domínios que ele responde); sem eles, o login que casaria uma conta existente só pelo e-mail (ou pelo NameID em forma de e-mail) e que ainda não tem NameID vinculado é recusado, porque um IdP afirma qualquer e-mail e adotaria a conta de outra empresa. Com um IdP só, ou em `SINGLE_TENANT_MODE=true`, a adoção segue como antes |
| `ALLOW_SOCIAL_LOGIN` | upstream | Trava só os provedores sociais; OpenID/SAML (SSO corporativo) não dependem dela |
| `ENABLE_INSIGHTS` | desligado (v0.8.8) | Painel Insights dos agentes (`/insights`). Vê o ADMIN (todos os agentes da empresa), quem tem `read:insights` (idem) e quem recebe "Ver Insights" no compartilhamento de um agente (só aquele), sempre dentro da empresa de quem pede. A primeira mensagem das conversas só aparece com `read:conversations`, e cada uma exibida grava `conversation_viewed` na auditoria do painel. Nome e e-mail de quem usou o agente aparecem para todos que veem o painel (como no upstream; decisão do dono pendente) |

Segredos de SSO cadastrados pelo painel ficam no banco **cifrados com `CREDS_KEY`**: trocar a chave
quebra o SSO configurado (`scripts/migrate_encrypt_sso_secrets.js`).

## Orçamento, custo e LiteLLM

| Variável | Default | Efeito |
|---|---|---|
| `LITELLM_ADMIN_API_BASE` | ausente: custo real e catálogo desligados | URL da API admin da LiteLLM (`/spend/logs`, catálogo de modelos e preços) |
| `LITELLM_ADMIN_KEY` | usa `LITELLM_MASTER_KEY` | Chave com permissão de admin na LiteLLM. Definida mas vazia **desliga o catálogo** (o reconciliador ainda usa a master) |
| `REAL_COST_RECONCILE_INTERVAL_MS` | 120000 | Intervalo do acerto pelo custo real |
| `BUDGET_WATCH_INTERVAL_MS` | 3600000 | Ciclo dos alertas e políticas de orçamento |
| `BUDGET_UNPRICED_MODEL_POLICY` | `warn` | `block` recusa uso de modelo sem preço |
| `BUDGET_AGENT_RUN_GUARD`, `BUDGET_IMAGE_CHARGE`, `BUDGET_OUTPUT_CAP` | ligados (`off` desliga) | Trava de orçamento em agentes; cobrança de imagem; limite de resposta e reserva mínima |
| `BUDGET_TRUE_UP_MODE` | `shadow` | `apply` aplica o acerto pelo custo real; `off` desliga |
| `BUDGET_BILLING_PRICE_SOURCE` | `table-first` | `litellm` faz o catálogo da LiteLLM ganhar da tabela do código |
| `COST_CURRENCY` | `USD` | Moeda exibida (ISO 4217). O valor salvo pelo painel no banco tem precedência |
| `COST_USD_RATE` (ou o legado `USD_BRL_RATE`), `COST_RATE_TTL_MS` | cotação viva, TTL 1 h | Taxa fixa de conversão e TTL da cotação |
| `ANALYTICS_TIMEZONE` | `America/Sao_Paulo` | Fuso dos baldes diários das análises. Inválido ou vazio vira UTC |

## Painel admin

| Variável | Default | Efeito |
|---|---|---|
| `ADMIN_PANEL_URL` | SSO do painel: `http://localhost:3000` fora de produção, nenhum em produção | **Obrigatória com painel.** Destino do atalho "Painel Admin" da barra lateral e do link em Configurações › Geral (os dois só para quem tem `access:admin`; servida em runtime no `/api/config` como `adminPanelURL`; sem a variável os links não aparecem) e única origem aceita na troca de token do login do painel (`packages/api/src/auth/exchange.ts`). Em produção sem ela, `/api/admin/oauth/*` responde 503 `ADMIN_PANEL_NOT_CONFIGURED` (menos `/oauth/refresh`) e o boot avisa |
| `ADMIN_AUDIT_RETENTION_DAYS` | 365 | Retenção (TTL) do log de auditoria do painel |
| `AUDIT_LOG_FAIL_CLOSED` | desligado (upstream v0.8.7) | `true`: se a trilha encadeada de grants (`AuditLog`) não gravar, a concessão ou revogação é desfeita e a requisição falha (500). A compensação usa a empresa onde o grant foi gravado. A trilha do painel (`AdminAuditLog`) nunca bloqueia |
| `ADMIN_ROLE_EXCLUDED_CAPABILITIES` | vazio | CSV de capabilities tiradas do papel ADMIN. O seed do boot **apaga** grants fora do conjunto resultante |
| `ADMIN_ROLE_EXTRA_CAPABILITIES` | vazio | CSV de capabilities acrescentadas ao ADMIN (de seção, ou das excluídas por padrão); inválidas são ignoradas com aviso |

Por padrão o seed do ADMIN **não** inclui `read:sharedlinks` nem `manage:sharedlinks` (v0.8.7):
`manage:sharedlinks` contorna a ACL de todo link compartilhado da empresa, com conteúdo de
conversa, sem `read:conversations` nem auditoria de leitura. Quem precisar: concessão na tela de
Concessões (auditada) ou `ADMIN_ROLE_EXTRA_CAPABILITIES=manage:sharedlinks`
(`packages/data-schemas/src/admin/capabilities.ts`).

Qual versão do painel funciona com esta imagem: [`compatibilidade.md`](./compatibilidade.md).

## Cabeçalhos de segurança e HTTP (v0.8.8)

| Variável | Default | Efeito |
|---|---|---|
| `SECURITY_HEADERS` | ligado | Interruptor geral dos cabeçalhos abaixo. `false` desliga também a CSP |
| `HSTS_ENABLED`, `HSTS_MAX_AGE`, `HSTS_INCLUDE_SUBDOMAINS`, `HSTS_PRELOAD` | ligado / 31536000 / `false` / `false` | HSTS. Só vale sobre HTTPS; `INCLUDE_SUBDOMAINS` e `PRELOAD` são difíceis de desfazer, ligue só sabendo o efeito |
| `X_FRAME_OPTIONS` | `SAMEORIGIN` | `off` desliga (necessário se o chat for embutido em portal de outra origem, junto com `CSP_FRAME_ANCESTORS`) |
| `CROSS_ORIGIN_OPENER_POLICY`, `CROSS_ORIGIN_RESOURCE_POLICY` | `same-origin` | A CORP padrão derrubaria as imagens que o **painel** (`admin.<domínio>`, outra origem) exibe a partir do chat. O AI Hub abre exceção por rota: `/api/branding/asset/:key` sai `cross-origin` (logo, fundo do login) e `/images/` sai `same-site` (avatares). Variável válida do operador, ou `SECURITY_HEADERS=false`, manda sobre a exceção (`packages/api/src/security/assetResourcePolicy.ts`) |
| `REFERRER_POLICY` | `no-referrer` | |
| `CSP_ENABLED`, `CSP_REPORT_ONLY`, `CSP_REPORT_URI` | desligada / `true` / vazio | Política de conteúdo com nonce. Suba em modo só-relatório, observe as violações do deploy e então `CSP_REPORT_ONLY=false` |
| `CSP_*_EXTRA`, `CSP_FRAME_ANCESTORS`, `CSP_ADDITIONAL_DIRECTIVES`, `CSP_ALLOW_WASM`, `CSP_ALLOW_DATA_WORKERS` | vazios / `true` | Fontes adicionais por diretiva (`CONNECT`, `FRAME`, `IMG`, `STYLE`, `FONT`, `MEDIA`, `WORKER`, `FORM_ACTION`, `DEFAULT`, `SCRIPT`). Só **somam** fontes; não removem nenhuma |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS`, `HTTP_KEEP_ALIVE_TIMEOUT_BUFFER_MS`, `HTTP_HEADERS_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS` | 70000 / 5000 / 80000 / 300000 | Timeouts do servidor HTTP. Cabeçalho e requisição só são checados num varrimento de 30 s (valores menores agem com atraso); o de cabeçalho é limitado ao de requisição. Mantenha o keep-alive **acima** do idle timeout do load balancer |
| `TRUST_TENANT_HEADER` | `false` | Confia em `X-Tenant-Id` em rotas sem autenticação. Ligue só com proxy reverso confiável que remova qualquer valor vindo do cliente e ponha o seu |

## Imagem, busca e marca

| Variável | Default | Efeito |
|---|---|---|
| `IMAGE_GEN_OAI_MODEL` | `gpt-image-1` | Modelo da ferramenta de imagem (o `tool_options` do agente tem precedência) |
| `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` | Idem, para a ferramenta Gemini |
| `IMAGE_GEN_OAI_API_KEY`, `IMAGE_GEN_OAI_BASEURL` | upstream | No padrão do AiHub apontam para a LiteLLM ([`deploy/image-generation.md`](./deploy/image-generation.md)) |
| `APP_TITLE` | `AIHub` no `/api/config`; `LibreChat` em e-mails e no 2FA | Defina em todo deploy white-label |
| `HELP_AND_FAQ_URL` | `/` (item escondido) | Link do item "Ajuda e FAQ" do menu de Ajuda. Sem valor, o item não aparece (o padrão do upstream mandava para librechat.ai) |
| `SHARED_LINKS_SNAPSHOT_FILES` | ligado (upstream v0.8.7) | `false` desliga, para todos, o compartilhamento de arquivos nos links (kill switch); com ele ligado, quem cria o link escolhe se os arquivos vão junto |
| `SHARED_LINKS_AUTO_MIGRATE` | ligado (upstream) | Rede de segurança da ACL de links antigos na primeira leitura. Não substitui as migrações de deploy abaixo |

## Migrações de deploy (v0.8.7)

Rode **antes** de a versão nova receber tráfego, nesta ordem, com `--dry-run` primeiro:

1. `node config/migrate-share-include-files.js` — leva a opção de arquivos dos links do formato
   antigo (`includeFiles`) para o do upstream (`snapshotFiles`); link antigo sem a opção continua
   **sem** arquivos. Conferência: `db.sharedlinks.countDocuments({snapshotFiles:{$exists:false}})`
   igual a 0.
2. `node config/migrate-shared-link-permissions.js` — ACL dos links (upstream).
3. `node config/migrate-role-shared-links.js` — dá a permissão `SHARED_LINKS` aos papéis que não
   a têm (criados no painel e cópias por empresa; o boot só cuida de ADMIN/USER), com os padrões do
   upstream. Sem ela, quem tem esses papéis recebe 403 ao criar link. Restrição já gravada nunca é
   desfeita. Reinicie os pods depois (o cache de papéis é por processo).

## Migrações de deploy (v0.8.8)

Além das da v0.8.7 (se ainda não rodaram), nenhuma migração é **obrigatória** para a v0.8.8 subir.
Uma é do upstream e só serve a deploys **multiempresa**:

- `npm run migrate:tenant-indexes:dry-run`, depois `npm run migrate:tenant-indexes` — derruba os
  índices únicos globais que a empresa torna obsoletos (em `users`: `email_1`, `googleId_1`,
  `facebookId_1`, `openidId_1`, `samlId_1`, `ldapId_1`, …) e cria os compostos com `tenantId`.
  Rode com `MONGO_AUTO_INDEX=false` (o script já força). Efeito de ordem: **enquanto o `email_1`
  existir, o mesmo e-mail não pode existir em duas empresas**; depois da migração a unicidade passa
  a ser por empresa. Um deploy de **empresa única** não precisa dela. Sai com código 1 se algum
  índice falhar.

Título, logos, cores, rodapé e layout de login vêm do **banco** (`overrides.branding`, editado no
painel), não de variável: [`arquitetura.md` §11](./arquitetura.md#11-branding-white-label).

## Build (assado na imagem)

Nada específico de cliente. O pipeline constrói sem `--build-arg`:

- `NODE_MAX_OLD_SPACE_SIZE` (6144), `NPM_CI_TIMEOUT_SECONDS`, `NPM_CI_ATTEMPTS`: memória e retentativas do build.
- `/app/.env` existe vazio (montagem opcional); a conferência da imagem falha se ele tiver conteúdo.
- De `scripts/`, só `migrate_encrypt_sso_secrets.js` entra na imagem (cifra segredos de SSO
  gravados em claro); os de desenvolvimento ficam fora pelo `.dockerignore`, e a conferência da
  imagem acusa qualquer outro.

## Segredos

Entram pelo secret manager do ambiente, nunca pela imagem nem pelo repositório:
`MONGO_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CREDS_KEY`, `CREDS_IV`, `LITELLM_MASTER_KEY`,
`LITELLM_ADMIN_KEY`, `IMAGE_GEN_OAI_API_KEY`, `MEILI_MASTER_KEY`, `METRICS_SECRET`, `OPENID_CLIENT_SECRET`,
`OPENID_SESSION_SECRET`, `SAML_SESSION_SECRET`, `REDIS_PASSWORD`, `EMAIL_PASSWORD` e as chaves de provedor.

## Armadilhas

- Vazio não é o mesmo que ausente: `PORT=` vira porta 0, `ANALYTICS_TIMEZONE=` vira UTC,
  `LITELLM_ADMIN_KEY=` desliga o catálogo, `SCIM_WINDOW=`/`SCIM_MAX=` viram NaN.
- `TRUST_PROXY=0` é ignorado (vira 1). Ajuste ao número de proxies na frente do chat.
- O `.env.example` herda do upstream `HOST=localhost`, `ALLOW_REGISTRATION=true` e `SEARCH=true` com
  `MEILI_MASTER_KEY=CHANGE_ME...`: não copie para produção.
