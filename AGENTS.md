# AGENTS.md — chat do AiHub

Contexto para agentes de IA (Claude Code, Codex, Cursor, Kiro e afins). É versionado: um clone
limpo já traz as regras.

## O que é

O chat do **AiHub**, a plataforma de IA corporativa da AIHub, construída sobre o
LibreChat v0.8.6 modificado neste repositório. Ele gera **uma imagem**, publicada por tag
(`.github/workflows/release.yml`) e usada por todos os clientes. O painel administrativo é outro
repositório, com outra imagem e outra série de versão ([`docs/compatibilidade.md`](docs/compatibilidade.md)).

## Regras que não se negociam

### Cliente é configuração, não branch

- Uma `main` e uma imagem para todos. O que muda por cliente entra por variável de ambiente em
  runtime ([`docs/config.md`](docs/config.md)) ou pelo banco (branding, modelos, SSO), com o
  comportamento novo **desligado por padrão**.
- Nada de branch, build-arg, arquivo ou `if` por cliente. Nome de cliente não entra em código,
  comentário, exemplo nem documento vivo. Exceções precisam de justificativa explícita.

### O que não vive aqui

- Deploy de qualquer ambiente: chart, values, task definition, manifests, Terraform aplicado,
  tfvars, backend do state, kubeconfig, segredos. Cada cliente faz o deploy no repositório de
  deploy dele, apontando para o digest publicado. [`docs/deploy/reference/`](docs/deploy/reference/README.md)
  é referência histórica, não fonte da verdade.
- O pipeline só testa, constrói e publica. A única credencial de nuvem que ele usa é a role só de
  push de cada cliente, no GitHub Environment do cliente.

### Empresas, autenticação e orçamento

- A trava de `isSingleTenantMode()` (`packages/api/src/tenant/resolve.ts`) não se afrouxa: modo
  empresa única com mapa de empresa preenchido continua derrubando o boot.
- `TENANT_ISOLATION_STRICT=true`, nunca.
- Mudança nessas áreas vem com teste de isolamento entre empresas e com sabotagem (abaixo).

### Código

- Backend novo em `packages/api` (TypeScript), não em `api/` (JS legado).
- Código em inglês. Documentação e textos de tela em pt-BR (com o inglês no i18n).
- Nenhuma tela visível ao usuário menciona "LibreChat".
- Mudou rota, campo ou permissão que o painel usa: atualize `docs/compatibilidade.md` e a seção
  "Contrato com o painel" do `CHANGELOG.md` no mesmo PR.

### Testes

🔴 **Um teste que passa não prova nada.** Sabote a propriedade e exija a saída VERMELHA; se ela
não ficar vermelha, falta teste. 

A régua do CI é "nada novo falhando em relação à base": `.github/falhas-conhecidas.json` e
`.github/tsc-limites.json` só diminuem. Corrigiu uma falha herdada, tire-a da lista no mesmo PR.

### Verificação

🔴 **"A configuração está no pod" não prova nada.** Valide pelo efeito no consumidor.

### Commits

- O pre-commit roda prettier e eslint nos arquivos staged. Com mais de uma sessão no mesmo
  repositório, trabalhe num worktree próprio e use `git add <arquivos>`, nunca `git add .`.
- Não reescreva histórico publicado. As tags de imagens antigas não se movem.

## Comandos

Monorepo npm com Turbo; rode da raiz salvo indicado.

```bash
npm ci
npm run build:packages        # pacotes (o api/ e o client usam o dist deles)
npm run backend:dev           # API em :3080
npm run frontend:dev          # client em modo dev

npm run test:packages:api     # e test:packages:data-provider, test:packages:data-schemas
npm run test:api              # api/ (jest; use --maxWorkers=2 em máquina com pouca memória)
npm run test:client
cd client && npx tsc --noEmit # limites herdados em .github/tsc-limites.json
npm run lint
```

Imagem local: construa com o **diretório** como contexto (`docker build -t aihub-chat:local .`) e
confira com `.github/scripts/conferir-imagem.sh aihub-chat:local`. `docker build -` com tar via
stdin não aplica o `.dockerignore`.

## Estrutura

```
api/                  backend Express (JS legado): rotas, estratégias de login
packages/api/         backend TypeScript novo: acl, admin, tenant, budget, scim
packages/data-*/      tipos, schemas e modelos compartilhados
client/               frontend React + Vite
config/               scripts de operação (seed, backfill, migração)
docs/                 documentação (índice em docs/README.md); fora da imagem
.github/              build.yml, release.yml, clients.yml, scripts do CI
```

## Onde está o resto

| Assunto | Documento |
|---|---|
| Como o sistema é montado | [`docs/arquitetura.md`](docs/arquitetura.md) |
| Variáveis de ambiente | [`docs/config.md`](docs/config.md) |
| Subir do zero | [`docs/setup-maquina-nova.md`](docs/setup-maquina-nova.md) |
| Painel e chat juntos | [`docs/admin-panel-dev-guide.md`](docs/admin-panel-dev-guide.md) |
| Estilo de código TS/React/Node | [`LIBRECHAT.md`](LIBRECHAT.md) |
| Publicar versão, adicionar cliente | [`README.md`](README.md) |
