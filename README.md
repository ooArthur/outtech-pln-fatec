# AiHub — chat

Chat do **AiHub**, a plataforma de IA corporativa da AIHub: interface de
conversa com governança de modelos por empresa, orçamento, SSO (OIDC/SAML), SCIM e white-label,
construída sobre o [LibreChat](https://www.librechat.ai) v0.8.6.

Este repositório gera **uma imagem**, a mesma para todos os clientes. O que muda de um cliente para
outro é configuração ([`docs/config.md`](docs/config.md)), nunca código ou branch. O painel
administrativo é outro repositório, com imagem e versão próprias
([`docs/compatibilidade.md`](docs/compatibilidade.md)). O deploy de cada ambiente não mora aqui.

## Desenvolver

```bash
npm ci
npm run build:packages
npm run backend:dev      # API em http://localhost:3080 (precisa de MongoDB; ver docs/setup-maquina-nova.md)
npm run frontend:dev
```

Regras de código, testes e commits: [`AGENTS.md`](AGENTS.md). Índice da documentação:
[`docs/README.md`](docs/README.md).

## Construir a imagem

```bash
docker build -t aihub-chat:local .
.github/scripts/conferir-imagem.sh aihub-chat:local
```

Use o **diretório** como contexto: com um tar via stdin (`git archive | docker build -`) o
`.dockerignore` não vale, e a imagem leva testes e `docs/`. Não passe `--build-arg`: nada de
cliente é assado na imagem.

## CI e versão

- **`build.yml`** (PR, push na `main`): lint dos arquivos alterados, tipos, isolamento entre
  empresas, as suítes completas com a régua "nada novo falhando em relação à base"
  (`.github/falhas-conhecidas.json`) e o build da imagem com conferência. Não publica nada.
- **`release.yml`** (tag `vX.Y.Z`): confere que a tag está na `main`, roda o CI, constrói a
  imagem uma vez, publica no GHCR (`ghcr.io/<org>/<repo>:vX.Y.Z`) e copia o **mesmo digest**
  para o ECR de cada cliente habilitado em `.github/clients.yml`.

Lançar uma versão:

1. Atualize o `CHANGELOG.md` (incluindo "Mudanças de configuração" e "Contrato com o painel") e,
   se o contrato mudou, o `docs/compatibilidade.md`.
2. Na `main` atualizada: `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`.
3. Se o plano tiver revisores obrigatórios no Environment (abaixo), aprove o job de cada cliente.
4. O deploy de cada cliente aponta para `<ecr-do-cliente>/<repositório>@sha256:<digest>`; o digest
   está no resumo do workflow.

## Publicar para um cliente

Uma vez por cliente, com quem administra a conta AWS dele:

1. **ECR**: um repositório para o chat (o painel tem outro), com tags imutáveis e scan on push.
2. **Provedor OIDC** do GitHub na conta (`token.actions.githubusercontent.com`, audiência
   `sts.amazonaws.com`), se ainda não existir.
3. **Role só de push**, que confia apenas no Environment deste repositório:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "Federated": "arn:aws:iam::<CONTA>:oidc-provider/token.actions.githubusercontent.com" },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": { "StringEquals": {
         "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
         "token.actions.githubusercontent.com:sub": "repo:<org>/<repo>:environment:<cliente>"
       } }
     }]
   }
   ```

   Permissões (nenhuma de apagar, nenhum outro repositório):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
       { "Effect": "Allow",
         "Action": ["ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
                    "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:DescribeImages"],
         "Resource": "arn:aws:ecr:<REGIÃO>:<CONTA>:repository/<repositório-do-chat>" }
     ]
   }
   ```

4. **GitHub Environment** `<cliente>` neste repositório (Settings → Environments):
   - **Deployment branches and tags**: só tags com o padrão `v*`. A role confia no Environment,
     não no workflow; sem esta restrição, um job de qualquer branch que declarasse o Environment
     receberia a role.
   - **secrets** `AWS_ACCOUNT_ID` e `AWS_ROLE_ARN` (secret sai mascarado no log; variável não) e
     **variáveis** `AWS_REGION` e `ECR_REPOSITORY`. Nada disso vai para o código.
   - **revisores obrigatórios**, se o plano permitir: em repositório privado, exigem GitHub
     Enterprise. Sem eles, o portão é quem pode criar tag `v*` (passo 5) e quem aprova o PR que
     muda o `clients.yml`.
5. **Ruleset de tags** do repositório (Settings → Rules → Rulesets, alvo `v*`): só mantenedores
   criam, e ninguém atualiza nem apaga tag de versão.
6. Em `.github/clients.yml`, a entrada do cliente com `enabled: true`, por PR.

O job do cliente falha antes de copiar se faltar variável ou secret, se a role não for da conta
informada ou se o digest no ECR não receber a tag da versão.

Opcionais: com GitHub Enterprise Cloud, `vars.ATTEST_PROVENANCE=true` liga o atestado de
proveniência da imagem (em repositório privado, outros planos não têm o recurso).
`vars.CI_RUNNER` troca o runner dos jobs pesados do `build.yml`; use só runner hospedado pelo
GitHub, nunca self-hosted persistente, porque o `build.yml` roda código de PR.

## Licença

MIT, como o LibreChat ([`LICENSE`](LICENSE)). As fontes da marca têm licença própria (OFL), ao lado
de cada arquivo.
