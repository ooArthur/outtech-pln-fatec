# Subir o projeto do zero numa máquina nova

> Do clone até o chat rodando local, com os erros que a gente já pagou. Tempo esperado:
> **30–45 minutos**, sendo a maior parte `npm install`.
>
> Verificado em 2026-08-26.

---

## 1. Pré-requisitos

| Ferramenta | Versão | Como conferir |
|---|---|---|
| **Node.js** | **20.x** (a imagem de produção é `node:20-alpine`) | `node -v` |
| **npm** | **11.10.0** (declarado em `packageManager`) | `npm -v` |
| **Docker** + Compose | recente | `docker compose version` |
| **Git** | qualquer | `git -v` |

⚠️ **Não use Node 22+.** A imagem de produção é Node 20; divergência de versão produz
diferenças em build de nativos e em comportamento de `crypto` que só aparecem depois.

Opcionais, conforme o que você for fazer:

- **`bun`** — obrigatório no repo irmão `aihub-admin` (`npm install` lá dá `ERESOLVE`)
- **`kubectl`, `helm`, `aws` CLI** — para operar os ambientes
- **`k6`** — para a suíte de load test (`brew install k6`)
- **`mongosh`** — para inspecionar dados

---

## 2. Clone e dependências

```bash
git clone <url-do-repo> aihub
cd aihub
npm install
```

Este é um **monorepo com workspaces** (`api`, `client`, `packages/*`) orquestrado por
**Turbo**. O `npm install` da raiz instala tudo — não rode `npm install` dentro dos
subpacotes.

⚠️ `npm install` demora. Se falhar por timeout de rede, o Dockerfile usa
`NPM_CI_TIMEOUT_SECONDS=1500` e `NPM_CI_ATTEMPTS=2` — o mesmo problema existe localmente.

---

## 3. Variáveis de ambiente

```bash
cp .env.example .env
```

O `.env.example` tem ~31 KB e a maioria das variáveis é opcional. **O mínimo para subir:**

| Variável | O que é | Como gerar |
|---|---|---|
| `MONGO_URI` | banco principal | `mongodb://127.0.0.1:27017/LibreChat` |
| `HOST` / `PORT` | bind da API | `localhost` / `3080` |
| `DOMAIN_CLIENT` / `DOMAIN_SERVER` | URLs base | `http://localhost:3080` |
| `CREDS_KEY` | criptografia de credenciais | `openssl rand -hex 32` |
| `CREDS_IV` | idem | `openssl rand -hex 16` |
| `JWT_SECRET` | assinatura de token | `openssl rand -hex 32` |
| `JWT_REFRESH_SECRET` | idem | `openssl rand -hex 32` |
| `MEILI_MASTER_KEY` | busca | `openssl rand -hex 32` |
| `MEILI_HOST` | busca | `http://0.0.0.0:7700` |

🔴 **`CREDS_KEY` não é decorativa.** Os segredos de SSO são gravados no banco com envelope
AES-256-CTR derivado dela. Trocar a `CREDS_KEY` de um ambiente **torna ilegíveis** os
segredos já gravados.

Flags úteis em desenvolvimento:

```bash
ALLOW_REGISTRATION=true    # senão você não consegue criar o primeiro usuário
SEARCH=true                # habilita MeiliSearch
```

---

## 4. Serviços de apoio (Docker)

```bash
docker compose up -d
```

Sobe, na rede `app-net`:

| Serviço | Container | Imagem | Papel |
|---|---|---|---|
| `api` | `aihub` | build local | a própria aplicação |
| `mongodb` | `app-mongodb` | `mongo:8.0.20` | banco principal |
| `meilisearch` | `app-meilisearch` | `getmeili/meilisearch:v1.35.1` | busca de conversas |
| `vectordb` | `app-vectordb` | `pgvector/pgvector:0.8.0-pg15-trixie` | embeddings do RAG |
| `rag_api` | `app-rag` | `librechat-rag-api-dev-lite` | RAG (Python FastAPI) |

Volumes: `app-mongo-data`, `app-meili-data`, `app-pgdata`.

⚠️ Após o pentest, o `docker-compose.yml` **exige credenciais de Mongo e Postgres** — não
sobe mais com banco sem senha. Preencha no `.env`.

### Desenvolvendo sem o container da aplicação

Para iterar em código, é mais rápido subir só os bancos e rodar a app no host:

```bash
docker compose up -d mongodb meilisearch vectordb rag_api
npm run build:packages     # obrigatório na primeira vez
npm run backend:dev        # API com nodemon
npm run frontend:dev       # Vite, noutro terminal
```

🔴 **`npm run build:packages` é obrigatório antes do primeiro `backend:dev`.** O backend
importa de `packages/*/dist`, que não existe num clone novo — o erro é um `MODULE_NOT_FOUND`
que parece dependência faltando.

---

## 5. Primeiro usuário

O primeiro usuário criado vira **ADMIN** automaticamente (`countUsers() === 0 → ADMIN`).

```bash
npm run create-user
```

⚠️ O script **pergunta `emailVerified` interativamente mesmo com os 4 argumentos
posicionais**. Passe `--email-verified=true` ou ele pendura.

Outros utilitários do mesmo conjunto:

```bash
npm run list-users
npm run reset-password
npm run ban-user
npm run delete-user
npm run add-balance      # crédito de orçamento
npm run list-balances
```

---

## 6. Comandos do dia a dia

### Build

```bash
npm run build                 # completo, via Turbo
npm run build:packages        # data-provider → data-schemas → api → client (nesta ordem)
npm run build:client
npm run frontend:dev          # Vite
npm run backend:dev           # nodemon, NODE_ENV=development
```

⚠️ A ordem de `build:packages` **importa**: `data-provider` → `data-schemas` → `api` →
`client`. Buildar um pacote isolado sem os anteriores usa `dist` velho.

### Testes

```bash
npm run test:client
npm run test:api
npm run test:packages:api
npm run test:packages:data-provider
npm run test:packages:data-schemas
npm run test:all                    # tudo, em sequência
```

Arquivo único — entre no pacote e chame jest direto:

```bash
cd client && npx jest src/components/Auth/__tests__/AuthLayout.branding.spec.tsx
cd packages/api && npx jest src/acl/__tests__/modelAccess.spec.ts
```

Com RTK: `rtk jest` mostra só as falhas.

🔴 **Teste verde não prova nada neste repo.** Antes de confiar num teste, **sabote a
propriedade e exija o vermelho**.

### Qualidade

```bash
npm run lint
npm run lint:fix
npm run format
cd client && npm run typecheck    # tsc --noEmit, por pacote
```

### E2E (Playwright)

```bash
npm run e2e            # local, headless
npm run e2e:headed
```

⚠️ Se for escrever script Playwright avulso no scratchpad, você vai precisar de
`createRequire` — e **nunca use `networkidle`** como condição de espera nesta app (o SSE
mantém conexão aberta e o `networkidle` nunca dispara).

---

## 7. Hook de pre-commit — leia antes do primeiro commit

O `.husky/lint-staged.config.js` roda em **todo arquivo staged**:

```js
'*.{js,jsx,ts,tsx}': ['prettier --write', 'eslint --fix', 'eslint'],
'*.json':            ['prettier --write'],
```

🔴 **Com duas pessoas (ou duas sessões de IA) no mesmo clone**, o `prettier --write` de um
commit pode **reverter edições ainda não commitadas** da outra pessoa. Perda silenciosa.

**A proteção real é worktree dedicado:**

```bash
git worktree list                                       # ver o que já existe
git worktree add ../aihub-<tarefa> -b feat/<tarefa>
git worktree remove ../aihub-<tarefa>                # depois do merge
```

⚠️ `node_modules` e `.env` **não** são compartilhados entre worktrees — instale e configure
em cada um.

Commits só de `.md`/`.yaml` podem usar `--no-verify` com segurança. Commits com
`.js/.jsx/.ts/.tsx` **não** — deixe o hook formatar.

---

## 8. Build da imagem Docker

```bash
docker build --platform linux/amd64 -f ./Dockerfile -t <tag> .
```

Base `node:20-alpine`, expõe **3080**, `CMD ["npm", "run", "backend"]`.

🔴 **Build args que importam:**

| Arg | Default | Quando mexer |
|---|---|---|
| `NODE_MAX_OLD_SPACE_SIZE` | `6144` | se o build morrer por OOM |

O endereço do painel não é mais assado na imagem: vem de `ADMIN_PANEL_URL` em runtime
(ver [`config.md`](./config.md#painel-admin)).

⚠️ **Mac ARM → emulação QEMU.** Cada imagem custa 8–10 min (só o `chown -R` leva ~375s).
**Escreva a saída num arquivo**, não encane em `tail`, ou um build normal parece travado. E
a CPU do cliente docker fica em ~0 mesmo com o build rodando — o trabalho está no buildkit.

---

## 9. Acesso aos ambientes

Este repositório não opera nenhum ambiente: ele gera e publica a imagem. Kubeconfig, perfis
AWS e o mapa de contas de cada cliente ficam no repositório de deploy do ambiente. Nunca
versione kubeconfig nem credencial aqui (o `.gitignore` já cobre `*.yaml.bak*` e `.env`,
mas não adivinha nomes novos).

⚠️ Se você usa o RTK: **`rtk proxy`** é obrigatório quando a saída do comando vai para
arquivo ou vira entrada de outro comando. O RTK trunca — e um `helm get values` truncado
alimentando `helm upgrade -f` destrói o release sem gerar erro nenhum.

---

## 10. O repositório irmão: o painel (`admin`)

O painel de administração é um repositório separado, com imagem própria. Qual versão do
painel funciona com qual versão do chat está em [`compatibilidade.md`](./compatibilidade.md).

```bash
git clone <url-do-painel> admin
cd admin
bun install          # ⚠️ bun, NÃO npm — npm dá ERESOLVE
cp .env.example .env # preencha SESSION_SECRET (o vitest também exige)
bun run dev
```

⚠️ O `vitest` do painel exige **`SESSION_SECRET` com ≥32 caracteres**. Sem isso, os testes
falham com erro que não menciona a variável.

⚠️ O painel de dev precisa do **backend rodando em `:3080`** — ele não tem dados próprios.

Guia de desenvolvimento: [`admin-panel-dev-guide.md`](./admin-panel-dev-guide.md).

---

## 11. Checklist de "está funcionando"

- [ ] `npm run build:packages` completa sem erro
- [ ] `npm run backend:dev` sobe e responde em `http://localhost:3080/health`
- [ ] `npm run frontend:dev` abre o chat no navegador
- [ ] `npm run create-user --email-verified=true` cria o admin
- [ ] Login com esse usuário funciona
- [ ] `npm run test:all` passa
- [ ] `git commit` num arquivo `.ts` dispara o prettier sem erro

---

## Próximos passos

1. [`arquitetura.md`](./arquitetura.md) — como as peças se encaixam
2. [`config.md`](./config.md) — as variáveis de ambiente do produto
3.  — o que vai te enganar
4. [`../LIBRECHAT.md`](../LIBRECHAT.md) — estilo de código
