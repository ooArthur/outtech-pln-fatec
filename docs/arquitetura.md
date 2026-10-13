# Arquitetura

> Como o AiHub é montado, onde mora cada coisa, e por que está assim. Escrito para quem
> vai mexer no código.
>
> ⚠️ **Este documento descreve o estado da `main`.** A branch de trabalho local pode estar
> muito atrás — em 2026-08-26 a `feat/web-search-searxng` estava **149 commits** atrás. Se
> um arquivo citado aqui não existir na sua branch, confira na `main` antes de concluir que
> a documentação está errada.

---

## 1. Visão geral

```
                          ┌──────────────────────────────────┐
   navegador ────────────►│  client/   React 18 + Vite       │
                          │  api/      Express (JS legado)   │
                          │  packages/ TypeScript            │
                          └───────────────┬──────────────────┘
                                          │
              ┌───────────────────────────┼───────────────────────────┐
              ▼                           ▼                           ▼
      ┌───────────────┐          ┌────────────────┐         ┌──────────────────┐
      │  MongoDB      │          │  Redis         │         │  MeiliSearch     │
      │  (principal)  │          │  cache/rate    │         │  busca conversas │
      └───────────────┘          └────────────────┘         └──────────────────┘

                          ┌──────────────────────────────────┐
   painel admin ─────────►│  aihub-admin (repo separado)  │──► API /api/admin/*
                          │  TanStack Start + React + bun    │
                          └──────────────────────────────────┘

                          ┌──────────────────────────────────┐
                          │  LiteLLM (gateway self-hosted)   │──► Bedrock (multi-conta)
                          │  + PostgreSQL (SpendLogs)        │──► Azure OpenAI
                          └──────────────────────────────────┘──► Google / Vertex

   serviços auxiliares:  rag_api (FastAPI) + PGVector  ·  SearXNG  ·  CodeAPI  ·  Whisper
```

**Ponto não óbvio:** o AiHub **não fala com os provedores de modelo diretamente**. Tudo
passa pelo **LiteLLM**, que é onde vivem o roteamento por família de modelo, o
AssumeRole cross-account do Bedrock e o registro de gasto (SpendLogs).

---

## 2. Os três "andares" do backend

Esta é a divisão mais importante para quem vai escrever código.

| Andar | Onde | Linguagem | Regra |
|---|---|---|---|
| **Legado** | `api/` | JavaScript (CommonJS) | herdado do LibreChat — **não crescer aqui** |
| **Novo** | `packages/api/src/` | TypeScript | 🔴 **todo backend novo vai aqui** |
| **Schemas** | `packages/data-schemas/` | TypeScript | modelos Mongoose |

O padrão que emergiu: a **rota** fica em `api/server/routes/` (fina, só HTTP), e a
**lógica** fica em `packages/api/src/`. O arquivo legado importa de `@librechat/api`.

Exemplo real — o filtro de RBAC sobre `modelSpecs`:

```
api/server/routes/config.js                      ← rota, chama o filtro
api/server/services/Config/modelSpecsAccess.js   ← adaptador fino, injeta os métodos de db
packages/api/src/acl/modelAccess.ts              ← a lógica de verdade
```

⚠️ `packages/api` é **buildado** para `dist/`. O backend importa do `dist`, não do `src` —
por isso `npm run build:packages` é obrigatório antes do primeiro `backend:dev`, e por isso
mudança em `packages/` **não aparece** sem rebuild.

---

## 3. Monorepo

```
packages/
├── api/             lógica de backend (TypeScript)  ← código novo aqui
├── data-provider/   tipos, schemas Zod, contratos compartilhados client↔server
├── data-schemas/    modelos e schemas Mongoose
└── client/          componentes React compartilhados
```

**Ordem de build obrigatória** (`npm run build:packages`):

```
data-provider → data-schemas → api → client
```

Buildar um pacote isolado sem os anteriores usa `dist` velho — e o sintoma é um tipo que
"não existe" ou um campo que some.

⚠️ O repo irmão `aihub-admin` consome **`@librechat/data-schemas` publicado no npm**,
não o local. Quando uma capability ou tipo novo é adicionado aqui, o painel precisa de um
*augment* local até a versão ser publicada — foi o que aconteceu com `READ_CONVERSATIONS`.

---

## 4. Módulos de `packages/api/src`

```
acl/          RBAC de modelos e recursos governados     ← código AIHub
admin/        serviços do painel (config, secrets)      ← código AIHub
middleware/   tenant, balance, checkBalance, preAuth    ← código AIHub
modelSpecs/   curadoria de modelos
auth/  oauth/ estratégias e verificação
endpoints/    inicialização de provedores
agents/  mcp/ tools/  files/  memory/  web/  stream/  cache/  db/  …
```

### Pontos de entrada das features da AIHub

| Feature | Arquivo de entrada |
|---|---|
| **RBAC de modelos** | `packages/api/src/acl/modelAccess.ts` |
| Controle de acesso genérico | `packages/api/src/acl/accessControlService.ts` |
| **Multi-tenância** | `packages/api/src/middleware/tenant.ts`, `preAuthTenant.ts` |
| **Orçamento** | `packages/api/src/middleware/checkBalance.ts`, `balance.ts` |
| Segredos de SSO cifrados | `packages/api/src/admin/secrets.ts` |

---

## 5. Rotas

### Rotas de usuário — `api/server/routes/`

```
auth  oauth  user  roles  settings          identidade e sessão
convos  messages  presets  prompts  tags    conversação
endpoints  models  keys  actions  skills    modelos e ferramentas
config                                      ← payload de bootstrap do frontend
branding                                    ← assets de marca
balance                                     ← saldo/orçamento do usuário
search  share  static  banner  memories  mcp  categories  apiKeys
```

🔴 **`config.js` é a rota mais sensível do sistema.** Ela monta o payload que o frontend
recebe no boot — incluindo `modelSpecs`, `branding` e o bloco `interface`. Sob
`modelSpecs.enforce`, o seletor de modelos do chat é construído **só** a partir daí. Um
vazamento aqui é um vazamento de governança.

### Rotas administrativas — `api/server/routes/admin/`

```
users  groups  roles  grants        gestão de identidade
governedModels                      RBAC de modelos
analytics                           custo e uso
auditLogs                           auditoria
conversations                       leitura admin de conversas
config  branding                    configuração e marca
auth                                SSO do painel (fluxo próprio)
scimTokens                          tokens bearer do SCIM
```

### SCIM — `api/server/routes/scim/`

Servidor **SCIM 2.0** nativo, com `scimAuth.js` (middleware) e `scimLimiter.js`. É o que
provisiona usuários e grupos a partir do Entra ID.

---

## 6. Identidade e autenticação

### Estratégias — `api/strategies/`

```
localStrategy      e-mail e senha
jwtStrategy        sessão
openidStrategy     OpenID Connect  ← multi-provedor
samlStrategy       SAML            ← multi-provedor
ldapStrategy       LDAP
googleStrategy  githubStrategy  facebookStrategy  discordStrategy  appleStrategy
```

### O ponto que mais confunde: de onde vem a configuração de SSO

Há **duas fontes**, e elas não se comportam igual:

| Provedor | Lê de env | Lê do banco | Observação |
|---|---|---|---|
| OpenID | ✅ | ✅ | banco vence |
| Google | ✅ | ✅ | banco vence |
| **SAML** | ✅ | ✅ **só após o multi-SAML** | 🔴 antes disso, salvar no painel **não tinha efeito nenhum** |

A configuração do painel vive no Mongo:

```
banco:      AIHub          ← não "LibreChat"
coleção:    configs
documento:  { principalType: "role", principalId: "__base__", priority: 0 }
caminho:    overrides.ssoProviders.<provider>
```

⚠️ **Query na raiz do documento retorna vazio e dá falso negativo** — os campos ficam sob
`overrides`.

⚠️ **A estratégia só se registra no boot.** Depois de salvar SSO no painel, é preciso
`rollout restart` — salvar não basta.

Os segredos (`clientSecret`, `sessionSecret`) são gravados com **envelope AES-256-CTR**
derivado da `CREDS_KEY`, decifrados só no uso e **redigidos** (`''`) nos GET do admin.

---

## 7. Configuração — as três camadas

Esta é a fonte da maior parte dos bugs de "configurei e não funcionou".

```
1. variáveis de ambiente        (Deployment / secret / .env)
2. librechat.yaml               (ConfigMap montado em /app/librechat.yaml)
3. Mongo, coleção `configs`     (o que o painel admin grava, sob `overrides`)
```

**Qual vence?** Depende da chave — não há regra única. E é aí que mora o perigo:

🔴 **Três padrões de descarte silencioso já observados** (todos no mesmo dia, 2026-08-19):

| Caso | O que acontecia |
|---|---|
| `FILE_STRATEGY=s3` | **a env não é lida por linha nenhuma do código** — a chave real é `fileStrategy` no YAML |
| `/api/models` sem `configMiddleware` | `req.config` vinha `undefined` e o filtro devolvia **o catálogo inteiro** |
| `loadDefaultInterface` | é um **whitelist** — chave que não esteja enumerada é descartada em silêncio |

**A regra que resulta disso:** *"a configuração está certa no pod"* **não prova nada**.
Valide pelo **efeito, no consumidor**.


---

## 8. Multi-tenância

Cada usuário pertence a uma **empresa** (`tenantId`). A resolução é uma cascata:

```
1. user.tenantId já gravado
2. domínio do e-mail → TENANT_DOMAIN_MAP
3. grupo de empresa   → TENANT_GROUP_MAP (mapa explícito nome do grupo → empresa)
4. "sem empresa"      → estado visível, não escondido
```

O passo 3 torna a lista de domínios **não bloqueante**: domínio novo funciona sozinho se a
pessoa estiver no grupo certo.

⚠️ **O carimbo é preguiçoso no login SAML** — só grava quando a pessoa loga. Contas
provisionadas por SCIM que nunca logaram ficam sem empresa até um backfill eager rodar.

⚠️ O schema `Config` tem o plugin `applyTenantIsolation`, que é **transitório**: sem
`getTenantId()` e sem `TENANT_ISOLATION_STRICT=true`, as queries passam **sem filtro**.
🔴 **Não ligue a flag nos white-labels** — a leitura do `__base__` sem contexto de tenant
quebra e o branding some.

---

## 9. RBAC de modelos

Duas camadas que **convivem e são frequentemente confundidas**:

| Camada | O que faz | Onde se configura |
|---|---|---|
| **Exibição** (`modelSpecs`) | curadoria: nome amigável, ícone, prompt, quais aparecem | aba *Exibição* do painel |
| **Acesso** (`GovernedModel`) | permissão por role, grupo e usuário | aba *Restringir acesso* |

O recurso é governado por **`endpoint::modelId`**, e a verificação é **tenant-aware**.

🔴 **A armadilha histórica:** o `/api/config` servia `modelSpecs` **sem passar pelo ACL**.
Marcar um modelo como visível na aba *Exibição* **republicava o modelo para todos**,
anulando as permissões. A correção é o `filterModelSpecsByAccess`, aplicado no
`/api/config`.

⚠️ `modelSpecs.enforce = true` rejeitava o endpoint `agents`, causando spinner infinito.
Há isenção explícita no `buildEndpointOption`.

---

## 10. Custo

O custo **real** não vem do app — vem do LiteLLM.

```
chat → LiteLLM → provedor
                    │
                    └─► SpendLogs (PostgreSQL)  ← a fonte da verdade
```

**Por que não é direto:** em streaming o custo **não é exposto inline** na resposta. O
caminho é: capturar o `id` da completion (`chatcmpl-…`), guardá-lo junto ao uso, e depois
**reconciliar** contra o `SpendLogs` pelo `request_id`.

⚠️ Duas armadilhas já pagas: o `id` era capturado no path errado, e o reconciliador usava
uma *virtual key* em vez da `LITELLM_ADMIN_KEY`. Ambas corrigidas.

**Atribuição por cliente** é feita por **application inference profiles** do Bedrock,
tagueados — e depende de as tags estarem ativadas como *tags de alocação de custo* na conta
pagadora. 

---

## 11. Branding (white-label)

**100% runtime — sem rebuild de imagem.**

```
Mongo: configs.__base__.overrides.branding     ← título, cores, layout, rodapé
Mongo: brandingassets { key, contentType, data: Buffer }
        └─► servido em /api/branding/asset/<key>
                    │
GET /api/config ──► buildBrandingConfig ──► startupConfig.branding ──► UI
```

| Camada | Arquivo |
|---|---|
| montagem do payload | `api/server/routes/config.js` |
| assets | `api/server/routes/branding.js`, `api/models/BrandingAsset.js` |
| admin | `api/server/routes/admin/branding.js` |
| schema | `packages/data-schemas/src/schema/brandingAsset.ts` |
| consumo no front | `client/src/hooks/useBranding.ts`, `client/src/utils/branding.ts` |
| layouts de login | `client/src/components/Auth/AuthLayout.tsx` |

**Layouts de login** são escolhidos por `branding.loginLayout`: `split` (default) ou
`centered` (`CenteredAuthLayout.tsx`); o schema (`packages/data-provider/src/config.ts`) recusa
outro valor. O painel ainda não tem campo para o layout: hoje ele é gravado pela API de
configuração ou por seed.

**Chaves de `overrides.branding`** (lista `BRANDING_FIELDS` em `api/server/routes/config.js`):
`title`, `subtitle`, `logoUrl`, `loginLogoUrl`, `adminLogoUrl`, `primaryColor`,
`secondaryColor`, `backgroundColor`, `backgroundGradientEnd`, `backgroundGradientDirection`,
`backgroundImageUrl`, `footerText`, `loginLayout`, `loginWordmarkUrl`. O documento é o
`configs` com `principalType: "role"` e `principalId: "__base__"`; o painel edita pela tela
de Branding (`/branding`). Num ambiente sem painel, use um seed idempotente no repositório
de deploy dele.

⚠️ Asset servido como rota (`/api/branding/asset/`) e **não** como data-URI — de propósito,
para não esbarrar na CSP.

⚠️ **Para tenant novo (Mongo vazio) o ConfigMap é a fonte de verdade dos modelos** — e
precisa usar os **IDs curtos** que o gateway serve em `/v1/models`, não os IDs longos do
estilo Bedrock, que fazem o LiteLLM devolver `400 Invalid model name`.

---

## 12. Frontend

```
client/src/
├── components/
│   ├── Auth/           AuthLayout.tsx  ← layouts de login por tenant
│   ├── Branding/       componentes de marca
│   ├── Chat/  Nav/  SidePanel/
├── hooks/              useBranding.ts …
├── data-provider/      React Query — queries e mutations
└── utils/              branding.ts …
```

⚠️ **Armadilhas de teste no frontend** (todas já produziram falso positivo):

- `toBeVisible()` do jsdom **não enxerga Tailwind** — "visível só no hover" passa com o
  elemento invisível. Cheque a lista de classes contra `opacity-0`, `group-hover`,
  `invisible`, `hidden`, `sr-only`.
- Asserção sobre nome de item **não detecta item a mais** — conte os elementos.
- Teste que afirma a interface TypeScript e **nunca monta o componente** deixa passar
  `TypeError` no render.

---

## 13. Serviços auxiliares

| Serviço | Papel | Observação |
|---|---|---|
| **LiteLLM** | gateway de todos os modelos | roteamento por família; AssumeRole cross-account |
| **rag_api** + PGVector | RAG sobre documentos | container Python separado |
| **MeiliSearch** | busca de conversas | pode estar desligado por deploy |
| **SearXNG** | busca web | self-hosted, custo zero por query |
| **Whisper** | STT (voz→texto) | self-hosted, compartilhado entre tenants |

### Busca web — arquitetura "Tier A"

SearXNG como provider + **Firecrawl dummy** (`FIRECRAWL_API_KEY=noop-tier-a`,
`FIRECRAWL_API_URL=http://127.0.0.1:9`), só para o gate da UI liberar o toggle. Reranker
`none`. **O modelo recebe apenas snippets.** Upgrade para "Tier B" (Firecrawl self-hosted)
é só troca de env.

### Upload de documento — um botão, destino decidido por arquivo

Não há escolha de estratégia no menu. Existe **"Anexar documento"**, e o destino de cada
arquivo é decidido depois que ele é conhecido (`client/src/utils/attachmentStrategies.ts`,
`planFileRoutes`):

| Situação | `tool_resource` | O que acontece | Se o upload falhar (anexo de conversa) |
|---|---|---|---|
| Modelo lê o tipo cru (PDF no Claude, imagem) | nenhum | vai direto ao provedor | com o interpretador ativo, vai uma vez a `execute_code` |
| Modelo não lê o tipo cru | `context` | parser extrai texto para o contexto | com o interpretador ativo, vai uma vez a `execute_code` |
| Interpretador ligado + planilha/dados | `execute_code` | vai para o sandbox (CodeAPI) | só com `code_env_*`: vai uma vez pelo caminho de documento |
| Interpretador ligado + parquet/compactado | `execute_code` | vai para o sandbox (CodeAPI) | sem alternativa |
| Usuário escolheu "Anexar para busca em documentos" | `file_search` | indexa no RAG (única escolha explícita) | sem alternativa |

Interpretador ativo = capability habilitada pelo admin, ligada na conversa ou no agente, com
modelo que chama ferramentas (`isCodeInterpreterActive`). Mesmo com ele ligado, **código-fonte,
documentos, texto e imagem vão primeiro ao modelo**, que os lê sem chamar ferramenta. Para
esses tipos o interpretador é só a alternativa. Regras (`client/src/hooks/Files/useFileHandling.ts`):

- **Onde vale:** só no anexo de conversa. No construtor de agentes (`agent_id`) nada é
  reenviado, e a falha vira mensagem.
- **Quantas vezes:** cada destino recebe um envio, sempre com o mesmo `file_id`. Uma cadeia
  tem no máximo dois destinos, e toda alternativa passa pelo interpretador. Não existe
  alternativa entre `context` e o caminho cru.
- **Primário cru ou `context`:** qualquer falha dispara a alternativa, inclusive "Unable to
  extract text…" e "Error processing file". Cancelamento e 401, 403, 413 e 429 não disparam.
- **Primário `execute_code`:** só `code: code_env_unavailable|code_env_rejected` na resposta
  de `/api/files` ou `/api/files/images` dispara.
- **Aviso:** cada reenvio mostra um toast (`com_ui_code_env_fallback_processing` ou
  `com_ui_code_env_fallback`).
- **Erro final:** se o interpretador falhar depois de um primário cru ou `context`, o arquivo
  é removido e o usuário vê a mensagem da **primeira** falha, a de processamento. A falha do
  ambiente de código fica só no console. Em planilha/dados vale a mensagem da última falha,
  como antes. Cancelamento mostra sempre a mensagem de cancelamento.

Depois de uma falha de disponibilidade (timeout, sem resposta ou 5xx), uploads ao CodeAPI
daquele tenant falham na hora por 30 s (`packages/api/src/files/code/uploadFailure.ts`), em
vez de esperar 120 s cada. 4xx (credencial, cota, arquivo recusado) não abre essa janela. Com
o CodeAPI fora, o primeiro arquivo que falha no processamento leva até ~120 s para mostrar o
erro. Os seguintes, dentro da janela, falham na hora. O que a alternativa não cobre fica como limitação conhecida.

⚠️ Parse e vetorização **só** acontecem em `processAgentFileUpload`, que exige
`tool_resource`.

---

## 14. Onde as coisas **não** estão

Economia de tempo de busca:

| Você procura | Não está em | Está em |
|---|---|---|
| chart Helm de produção de um cliente | `helm/` deste repo (é o chart do upstream) | repositório de deploy do ambiente |
| Terraform da produção atual | `docs/deploy/reference/terraform/` | repos de infra separados (o de `reference/` é greenfield) |
| manifests EKS/ECS de produção | `docs/deploy/reference/` (cópia histórica) | repositório de deploy de cada ambiente |
| painel de administração | `client/` | repositório do painel (imagem própria; pares de versão em [`compatibilidade.md`](./compatibilidade.md)) |
| modelos disponíveis em prod | ConfigMap | **Mongo**, `configs.__base__.overrides.modelSpecs` |
| system prompt | modelo/agente | **`promptPrefix` do spec** — e agente **não herda** |
| deploy de um ambiente | workflow deste repo | repositório de deploy do ambiente; este repo só publica a imagem (`.github/workflows/release.yml`) |

---

## Documentos relacionados

- [`../LIBRECHAT.md`](../LIBRECHAT.md) — estilo de código TS/React/Node
- [`admin-panel-dev-guide.md`](./admin-panel-dev-guide.md) — desenvolver nos dois repos
- [`config.md`](./config.md) — variáveis de ambiente do produto
- [`setup-maquina-nova.md`](./setup-maquina-nova.md) — subir do zero
