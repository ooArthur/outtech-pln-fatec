# Changelog do chat

Formato: uma seção por versão, com o que mudou para quem usa, as **mudanças de configuração**
(o que o deploy de cada cliente precisa saber) e o **contrato com o painel** (o que o painel
depende desta versão). Pares suportados: [`docs/compatibilidade.md`](docs/compatibilidade.md).

## Próxima — atualização para o LibreChat v0.8.8 (sem tag)

Atualização uma versão estável por vez. Aplicadas: **v0.8.6**, **v0.8.7** e **v0.8.8**. Cada decisão em que o
upstream e o AI Hub resolviam a mesma coisa está registrada com o critério da escolha.

### Novo (do LibreChat)

- v0.8.6: expiração de link compartilhado herdada da conversa temporária; cliente OpenID público
  com PKCE (sem segredo) no provedor padrão; recorte do `/api/config` em pré-login, link público e
  pós-login.
- v0.8.7: Projetos (ao lado das Pastas, que continuam); configurações redesenhadas por seção, com
  busca (o filtro `interface.settingsTabs` do white-label foi portado e traduz os ids antigos);
  atalhos de teclado personalizáveis; uso de contexto e custo da conversa; validade nas chaves de
  API de agentes; trilha de auditoria encadeada de concessões; tombstone de campo de configuração;
  compartilhamento de arquivos dos links por snapshot, atrás da ACL; sincronização de papel pelo
  IdP (`OPENID_ROLE_SYNC_*`).
- v0.8.8: endpoint do YAML restrito a uma empresa (`tenantId`); API de gestão de agentes com
  credencial de máquina (M2M); painel Insights dos agentes (desligado por padrão); tema de alto
  contraste; copiar mensagem como rich text; seção Fixados unificada; filtro e ordenação da lista de
  conversas; agendamentos (cron, vários dias, fuso); visualizador de trace; cabeçalhos de segurança
  e CSP com nonce; logs no OpenTelemetry; upload unificado (o servidor roteia o anexo por tipo e
  endpoint); reserva de crédito por pedido em andamento; credenciais temporárias no boot (nossa
  trava abaixo); entrada Admin em Configurações › Geral.

### Corrigido

- **Isolamento entre empresas**: consulta com `$or` próprio num model que enxerga registros
  globais (papéis, papéis de acesso, categorias) devolvia registro de **outra empresa** — o
  mongoose concatenava o `$or` do filtro de empresa ao da consulta. Latente no código anterior; a
  sincronização de papel da v0.8.7 seria o primeiro caminho afetado. Testes por operação.
- Recursos públicos da plataforma sumiam para quem tem empresa (consulta executada fora do
  contexto de sistema).
- `modelSpecs.enforce` não valia no envio do chat (todo chat posta no caminho de agentes): um
  pedido montado à mão usava modelo não publicado, inclusive o de outra empresa no mesmo gateway.
  Agora vale a spec pelo nome; sem spec válida, a única spec publicada com o mesmo endpoint e
  modelo (conversa antiga); endpoint de `addedEndpoints` segue de uso direto; o resto é recusado.
  O agente de verdade continua isento. O toggle de busca na web do usuário sobrevive à spec.
- O diálogo "System Prompt" do menu da conversa nunca salvava (a rota exigia título). Agora salva;
  sob `enforce`, o System Prompt do usuário soma às instruções da empresa (as da empresa primeiro).
- As instruções institucionais de uma spec (`promptPrefix` privado) eram gravadas na conversa e
  voltavam ao navegador. Não são mais gravadas, e as já gravadas saem no próximo envio.
- Aba de configurações vazia (ex.: só `balance` liberado com o saldo desligado) não aparece mais.
- Menu da conversa reabria System Prompt e Pastas com o valor de antes de salvar.
- Sem `ADMIN_PANEL_URL`, o botão do painel abria `http://localhost:3000` em produção; agora some.
- O item "Ajuda e FAQ" levava a librechat.ai por padrão; agora só aparece com `HELP_AND_FAQ_URL`.
- Textos fixos do diálogo "System Prompt" traduzidos; 213 chaves novas do upstream em pt-BR.
- Idioma inicial pt-BR também antes do primeiro render (a UI piscava no idioma do navegador).
- v0.8.8 — pontos em que o upstream e o AI Hub resolviam a mesma coisa (decisões 37–64 em
  `_logs/faseB/decisoes.md`):
  - o diálogo de anexos usa o upload unificado do upstream, mas o documento que o **modelo** não lê
    (catálogo da LiteLLM) segue como texto, e a falha do ambiente de código mantém mensagem própria
    (`code_env_unavailable`/`code_env_rejected`) sem desligar o interpretador (50);
  - preços do GPT-5.6 com as chaves oficiais e o apelido `gpt-5.6-sol` (42);
  - a reserva de crédito por pedido convive com o orçamento por política: sincroniza antes, ilimitado
    não reserva, modelo sem preço é barrado e a reserva devolvida (41);
  - sob `modelSpecs.enforce`, a spec de agente roda o agente **da spec** (51);
  - o rótulo "Novo Chat" e o nome "AIHub" continuam os reconhecidos como padrão (62);
  - o rodapé na conversa é só o configurado (`branding.footerText`) (63);
  - pastas: a exclusão de conversa com pasta vale só na lista principal de Chats; antes a busca não
    achava conversa de pasta e a seção Fixados escondia as fixadas em pasta (60);
  - o seed de papéis procura `{ name, tenantId: null }`, para não atualizar a cópia de uma empresa
    e deixar o papel global sem as permissões novas (61);
  - o custo real da LiteLLM é gravado sem *pipeline update* (compatível com o DocumentDB 5.0): só
    cobra a diferença quando todas as linhas do grupo foram escritas, e o ajuste do saldo nunca
    deixa o saldo negativo nem cria saldo.

### Segurança

- O seed do papel ADMIN deixa de conceder `read:sharedlinks`/`manage:sharedlinks` (v0.8.7):
  `manage:sharedlinks` contorna a ACL de todo link da empresa. Concessão explícita continua
  possível.
- `ADMIN_SSO_ONLY=true` também fecha `POST /api/admin/login/local` no chat (o painel já recusava).
- Auditoria e compensação de concessão (fail-closed) na empresa onde o grant foi gravado, não na
  do ator: com a do ator, a compensação do admin global apagaria o grant de plataforma.
- v0.8.8:
  - **Credenciais obrigatórias em produção** (37): `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET` e
    `JWT_REFRESH_SECRET`. Faltar uma impede o boot; o placeholder antigo do JWT (segredo público) é
    recusado em qualquer ambiente. Sem isso, cada réplica geraria credenciais próprias.
  - `save()` com predicado da empresa (38): fecha o admin global gravando em documento de outra
    empresa e a empresa "capturando" registro global.
  - Remover alguém de um grupo (SCIM ou claim do IdP) invalida o cache de grupos do membro na
    empresa do grupo (39); sem isso o acesso durava até o TTL de 5 min.
  - A credencial de máquina (M2M) de agentes nunca herda `crossTenantRead` (40): um cliente vinculado
    a admin global leria todas as empresas.
  - Segredos de SSO e do restante da configuração (`ocr`, `speech`, `webSearch`, `endpoints.custom`)
    saem cifrados e redigidos em toda leitura e escrita (43).
  - Vínculo SAML pelo NameID, por provedor (`idpIssuer`) (48).
  - Agente de spec sob `enforce` rodava o agente que o usuário escolheu, não o conferido (51).
  - Insights **desligado por padrão**; ligado, a primeira mensagem só com `read:conversations` e cada
    uma exibida grava `conversation_viewed` (52).
  - `PATCH` de arquivos do link compartilhado exige `SHARED_LINKS:CREATE` e passa pelo filtro de
    conteúdo (53); o `promptPrefix` também passa pelo filtro (54).
  - Cabeçalhos de segurança do upstream (`SECURITY_HEADERS`, ligado por padrão), com exceção nossa
    por rota para as imagens que o painel exibe (64).
  - Revisão independente da v0.8.8 (72–75): a rota do Langfuse respeita a restrição da área
    `configuration` (o admin de empresa ligava o envio de traces com a área restrita); a leitura de
    conversa no painel e a primeira mensagem do Insights **falham fechado** quando a trilha
    `conversation_viewed` não grava; `claimSamlIdentity` confere o provedor no mesmo filtro atômico
    (dois logins concorrentes por IdPs diferentes passavam os dois); com vários IdPs em
    multiempresa, provedor sem `emailDomains` não adota conta por e-mail.

### Qualidade

- Node **24.16.0** (exigência do LibreChat desde a v0.8.7) na imagem, no CI e no `.nvmrc`.
- v0.8.8: zero falha em todas as suítes; nos commits está dito o que foi correção de produto e o
  que foi só expectativa de teste.
- Zero falha tolerada (`.github/falhas-conhecidas.json` vazio) e zero erro de tipo em todos os
  pacotes (`.github/tsc-limites.json` em zero; eram 173 no client). As falhas intermitentes vinham
  de mocks `virtual` de pacotes existentes, removidos, com guardas que impedem a volta.

### Mudanças de configuração

- **Migrações antes do tráfego**, nesta ordem: `config/migrate-share-include-files.js`,
  `config/migrate-shared-link-permissions.js`, `config/migrate-role-shared-links.js` (detalhe em
  [`docs/config.md`](docs/config.md#migrações-de-deploy-v087)).
- Novas, do upstream: `AUDIT_LOG_FAIL_CLOSED`, `OPENID_ROLE_SYNC_*`,
  `OPENID_REUSE_MAX_SESSION_AGE_MS`, `SHARED_LINKS_SNAPSHOT_FILES`, `SHARED_LINKS_AUTO_MIGRATE`.
- `HELP_AND_FAQ_URL`: sem valor, o item de FAQ some (antes, librechat.ai).
- `ADMIN_ROLE_EXTRA_CAPABILITIES=manage:sharedlinks` devolve a capability ao ADMIN, se for o caso.
- `ADMIN_SSO_ONLY`: ponha também no chat onde o painel a usa.
- `PUT` de configuração com seções passa a exigir `manage:configs` amplo (upstream); o `PATCH` por
  seção continua.
- v0.8.8:
  - **Obrigatórias em produção**: `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET`
    (pod em crash-loop se faltar ou se o JWT for o placeholder antigo).
  - Novas: `ENABLE_INSIGHTS` (desligada), `SAML_IDP_ISSUER`/`SAML_NAME_ID_FORMAT`, `SECURITY_HEADERS`,
    `HSTS_*`, `X_FRAME_OPTIONS`, `CROSS_ORIGIN_*`, `REFERRER_POLICY`, `CSP_*`, `HTTP_*_TIMEOUT_MS`,
    `TRUST_TENANT_HEADER` (detalhe em [`docs/config.md`](docs/config.md)).
  - `VITE_ADMIN_PANEL_URL` e o campo `adminPanelUrl` do `/api/config` **saem**: o chat devolve
    `adminPanelURL` (do `ADMIN_PANEL_URL` do servidor) só a quem tem `access:admin`.
  - `ADMIN_SSO_ONLY` e `ALLOW_EMAIL_LOGIN=false` continuam como na v0.8.7 (este fecha
    `POST /api/auth/login`); deploy só SSO define `ADMIN_SSO_ONLY=true` também no chat.
  - `NODE_ENV=production` no manifest: a imagem não o define e a trava de credenciais só vale assim.
  - Vários IdPs SAML em multiempresa: preencha `emailDomains` em todo provedor (ver
    [`docs/config.md`](docs/config.md)); sem eles, o primeiro login de conta provisionada por SCIM
    é recusado.
  - Redis **≥ 6.2** com `USE_REDIS=true` (o resgate do código do painel usa `GETDEL`); em versão
    anterior `/api/admin/oauth/exchange` responde 500.
  - Node 24.16.0 (já na v0.8.7); a imagem deixa de ter `/app/data`.
  - Migração opcional, só multiempresa: `npm run migrate:tenant-indexes[:dry-run]`
    ([`docs/config.md`](docs/config.md#migrações-de-deploy-v088)).

### Contrato com o painel

- Novo `POST /api/admin/config/:principalType/:principalId/fields/tombstone` (upstream), com as
  travas de empresa e de área do AI Hub.
- Nova trilha `GET /api/admin/audit-log` (upstream, só concessões, encadeada); a do painel
  (`/api/admin/audit-logs`) continua igual.
- `GET /api/balance` responde **204** sem corpo com o saldo desligado (antes 200 + `budget`
  "sem orçamento").
- `POST /api/admin/login/local` responde 403 `ADMIN_SSO_ONLY` com a variável ligada.
- O ADMIN semeado não tem mais `read:sharedlinks`/`manage:sharedlinks`.
- v0.8.8:
  - `GET /api/config` perde `adminPanelUrl` e mantém `adminPanelURL` (só com `access:admin`).
  - `endpoints.custom` volta **sem** o `apiKey` na leitura (o chat o redige): o painel precisa tratar
    `apiKey` como opcional quando houver `apiKeyPreview`.
  - Servidor MCP com `stdio` pelo painel agora é 400; só pelo `librechat.yaml`.
  - Cadastro de SAML ganha o campo `idpIssuer`; `clientSecret` vazio continua significando "manter".
  - Erros de validação de configuração: `{ error: 'Invalid config override', code, issues }`.
  - Concessões novas com rótulo no painel: `read/manage:sharedlinks`, `read:usage` e Insights.
  - Os cabeçalhos de segurança (CORP `same-origin`) quebrariam as imagens que o painel exibe; a
    exceção por rota do chat cobre `/api/branding/asset/:key` e `/images/` (conferir no painel).
  - `/api/admin/langfuse/connection*` responde 403 `AREA_RESTRICTED` quando a área `configuration`
    está restrita (antes só a capability `manage:configs:langfuse` valia).
  - `GET /api/admin/conversations/:id/messages` responde 503 `Audit trail unavailable` quando a
    trilha não grava; o Insights devolve `firstMessageRestricted: true` nesse caso.

## v2.0.0 — consolidação (ainda sem tag)

Primeira versão deste repositório. Parte da `release/v2-unificada` do aihub-app (`1893192`), a
imagem única com o modo empresa única, e traz as branches que ainda não estavam nela. As tags das
imagens anteriores foram preservadas.

### Novo

- **Login centralizado**: `branding.loginLayout: 'centered'` como variante do login, além do
  `split` padrão, com logo próprio opcional (`branding.loginWordmarkUrl`; ausente ou com URL
  insegura, vale o `logoUrl`).
- **Catálogo de modelos por empresa** (`GET /api/admin/models/catalog`, só admin global): o
  inventário cru da LiteLLM e do config, agrupado pela empresa dona de cada modelo. Corrige a aba
  Exibição do painel, em que um modelo desmarcado sumia das opções e não voltava.
- **Aviso de spec órfã**: salvar `modelSpecs` que apontam para um modelo que a LiteLLM não tem
  devolve `warning` na resposta. Só avisa; a gravação acontece.
- **Criação manual de conta pelo painel**, desligada por padrão (`ALLOW_ADMIN_USER_CREATE`). A
  empresa da conta é decidida no servidor: em multiempresa ela é obrigatória e precisa existir; um
  admin de empresa não cria conta em outra; e-mail de um domínio que o deploy atribui a outra
  empresa é recusado; e-mail já usado em qualquer empresa é recusado; conta ADMIN só por um ator
  ADMIN; a criação vai para a auditoria (`user_created`). Não é oferecida com
  `ALLOW_EMAIL_LOGIN=false` (a conta é local) nem num deploy sem mapa de empresas que não declare
  `SINGLE_TENANT_MODE=true`.
- **Fontes da marca servidas pela própria imagem**, com a licença OFL ao lado de cada família, em
  vez do CDN do Google. A mesma fonte passa a ser a primeira opção nos diagramas mermaid, nos
  artifacts de markdown e nos exemplos de HTML do prompt de artifacts; onde ela não carrega (no
  sandbox dos artifacts), vale a fonte de reserva.

### Corrigido

- O botão "Painel Admin" deixa de herdar a URL do ambiente que construiu a imagem: o default de
  build é vazio, e a URL vem de `ADMIN_PANEL_URL` em runtime.
- O `seed-governance` deixa de gravar o nome da plataforma de um cliente na descrição dos grupos
  (`--group-description`, com default neutro).
- No `docker-compose.yml`, o `rag_api` usa o mesmo banco e usuário do `vectordb` quando o `.env`
  não os define.
- `MAX_USERS` volta a ser o teto do deploy inteiro. O SCIM com token de empresa e o painel criam a
  conta no contexto de uma empresa, e a contagem só via as contas dela: com o teto atingido por
  outras empresas, a conta nova era criada mesmo assim.
- O jest do data-provider deixa de achar suítes vazias em `dist/` depois de um build.
- O catálogo de modelos devolve o nome como o YAML o declara (antes, em minúsculas).
- Os 109 testes de concessão do `systemGrant.spec.ts` voltam a rodar: um teste com timers falsos
  travava o arquivo inteiro, e o CI tolerava o arquivo todo como falha conhecida.

### Segurança e imagem

- Com `ALLOW_EMAIL_LOGIN=false`, a rota de login por senha (`POST /api/auth/login`, local ou
  LDAP) recusa com 403 antes de avaliar a credencial. Antes só a tela escondia o formulário.
- Em produção sem `ADMIN_PANEL_URL`, o login SSO do painel recusa (503) em vez de mandar o código
  da troca para `http://localhost:3000`.
- A imagem deixa de levar os scripts de desenvolvimento de `scripts/`; fica só
  `migrate_encrypt_sso_secrets.js`.
- A imagem deixa de levar testes, `docs/`, `e2e/`, `api/test`, `iac/`, `deploy/` e `ecs/` (antes
  iam para `/app`, com a conta AWS de um ambiente e cenários de clientes pelo nome).
- Comentários, exemplos e documentos vivos sem conta AWS e sem nome de cliente fora das exceções
  registradas.
- `.gitignore` cobre kubeconfig (inclusive backups), `*.tfvars` e `backend*.hcl`.
- IaC e manifests viram referência em `docs/deploy/reference/`, com identificadores trocados por
  exemplos e os scripts de setup travados. O Terraform de referência exige `account_id`
  (`allowed_account_ids`) e usa backend S3 parcial.

### Pipeline

- Saem o pipeline de deploy por cliente e os workflows desligados do upstream. Entram
  `build.yml` (CI sem publicar) e `release.yml` (tag `vX.Y.Z` → GHCR → mesmo digest no ECR de cada
  cliente habilitado em `.github/clients.yml`, com role só de push por Environment). Nenhum deles
  faz deploy.
- A conta e a role AWS de cada cliente são secrets do Environment dele (saem mascaradas no log); a
  imagem é construída sempre em runner hospedado; o atestado de proveniência só roda com
  `vars.ATTEST_PROVENANCE=true`, porque em repositório privado ele exige GitHub Enterprise Cloud.
- O CI tolera só as falhas herdadas, teste a teste (`.github/falhas-conhecidas.json`), e um teto
  de erros de tipo por pacote (`.github/tsc-limites.json`).

### Mudanças de configuração

- **`ADMIN_PANEL_URL` passa a ser obrigatória onde houver painel.** Antes, sem ela, o botão do
  painel caía na URL assada no build (a de um ambiente específico); agora cai em
  `http://localhost:3000`. Em produção, sem ela, o login SSO do painel responde 503
  (`ADMIN_PANEL_NOT_CONFIGURED`) e o boot avisa.
- **`ALLOW_EMAIL_LOGIN=false` agora recusa `POST /api/auth/login` (403)**, local e LDAP. Quem
  ainda entrava por senha chamando a rota direto deixa de entrar.
- Nova: `ALLOW_ADMIN_USER_CREATE` (padrão desligado). Só vale com o login por e-mail ligado e,
  num deploy de uma empresa só, exige também `SINGLE_TENANT_MODE=true` (sem ela, a criação
  responde `tenant_mode_required`).
- `MAX_USERS` conta as contas de todas as empresas também no SCIM e no painel. Um deploy
  multiempresa no teto passa a recusar contas novas (`USER_LIMIT_REACHED`) onde antes as criava.
- `seed-governance`: nova opção `--group-description`; o default da descrição mudou.
- Exemplos de `TENANT_DOMAIN_MAP`/`TENANT_GROUP_MAP` no `.env.example` agora são genéricos; o valor
  de cada cliente fica no deploy dele.
- Nada mais lê arquivos de `/app/docs`, `/app/deploy` ou `/app/iac` dentro do container: quem
  montava ou executava algo de lá precisa buscar no repositório de deploy.
- Inalterado e repetido por segurança: `TENANT_ISOLATION_STRICT` nunca `true`; `SINGLE_TENANT_MODE`
  com mapa de empresa preenchido não sobe.

### Contrato com o painel

- Novo `GET /api/admin/models/catalog` (o painel v2.0.0 depende dele para a aba Exibição).
- Novo campo opcional `warning` na resposta de `PUT`/`PATCH` de config.
- Novo `POST /api/admin/users`; novos campos `allowCreate` e `callerTenantId` na listagem de
  usuários. Recusas por código: `admin_user_create_disabled`, `invalid_role`, `invalid_name`,
  `invalid_email`, `invalid_password`, `invalid_tenant`, `tenant_required`, `tenant_not_allowed`,
  `tenant_mode_required`, `role_not_allowed`, `email_domain_other_tenant`, `email_in_use` e
  `user_limit_reached`.
- Nova ação de auditoria `user_created`.
- `/api/admin/oauth/*` responde 503 `ADMIN_PANEL_NOT_CONFIGURED` em produção sem
  `ADMIN_PANEL_URL` (exceto `/oauth/refresh`). O painel trata o check que falha como SSO
  indisponível.
