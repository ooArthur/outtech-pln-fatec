# Compatibilidade entre o chat e o painel

O chat e o painel são repositórios, imagens e séries de versão separados. O painel não tem banco
próprio: ele chama a API do chat (`/api/admin/*`, `/api/config`, `/api/endpoints`, `/api/auth/*`).
As duas séries começam em **v2.0.0**.

## Pares suportados

| Chat | Painel suportado | Observação |
|---|---|---|
| v2.0.0 | **v2.0.0** | Par recomendado. Um painel anterior funciona com perdas (tabela abaixo) |

O painel declara o lado dele em `docs/compatibilidade.md` do repositório do painel (v2.0.0 exige
chat v2.0.0 ou mais novo).

## Contratos que mudaram na v2.0.0

| Contrato | No chat | No painel | Se a outra ponta for anterior |
|---|---|---|---|
| Catálogo de modelos por empresa: `GET /api/admin/models/catalog` | rota nova; só admin global (403 para os demais) | a aba Exibição carrega daqui e só aparece para admin global | painel v2.0.0 com chat anterior: a Exibição não carrega. Chat v2.0.0 com painel anterior: a rota fica sem uso |
| Aviso de spec órfã: campo `warning` opcional na resposta de `PUT`/`PATCH` de config | devolve o aviso quando um `preset.model` não existe na LiteLLM; grava mesmo assim | mostra o aviso depois de salvar | sem aviso; a gravação é a mesma |
| Criação manual de conta: `POST /api/admin/users`; `allowCreate` e `callerTenantId` na listagem | só com `ALLOW_ADMIN_USER_CREATE=true` e login por e-mail ligado; empresa decidida e validada no servidor; recusa com código no campo `error` (lista no `CHANGELOG.md`) | o botão só aparece com `allowCreate: true`; mensagem própria para os códigos de recusa | chat anterior: o botão não aparece. Painel anterior: não há botão |
| Auditoria `user_created` | gravada a cada conta criada pelo painel | rótulo e filtro próprios | painel anterior: a entrada aparece sem rótulo traduzido (não conferido na tela) |
| Layout de login `branding.loginLayout: 'centered'` e logo do login `branding.loginWordmarkUrl` | aceitos e renderizados | sem campo na tela de Branding | gravados pela API de configuração ou por seed |
| SSO do painel sem `ADMIN_PANEL_URL` em produção | `/api/admin/oauth/*` responde 503 `ADMIN_PANEL_NOT_CONFIGURED` (menos `/oauth/refresh`) | o check do SSO falha e a tela o trata como indisponível; o login local segue | com chat anterior, o código da troca ia para `http://localhost:3000` |

Contratos que já estavam nas duas bases e não mudaram: modo empresa única (`singleTenant` em
`GET /api/admin/groups/tenants`), login do painel por troca de token (`ADMIN_PANEL_URL` no chat).

## Contratos que mudam com a atualização para o LibreChat v0.8.8

Chat no LibreChat **v0.8.8** (`@librechat/data-schemas` 0.0.74, `librechat-data-provider` publicado
0.8.527). Painel alvo: LibreChat Admin Panel `bb88594` (`@librechat/data-schemas` 0.0.74,
`librechat-data-provider` ^0.8.524). O par entra na tabela de pares quando os dois estiverem
prontos e etiquetados.

| Chat | Painel | Observação |
|---|---|---|
| v0.8.8 (próxima) | painel sobre `bb88594` (próxima) | Par alvo. Com o painel v2.0.0, valem as linhas abaixo |


| Contrato | No chat | Se o painel for o v2.0.0 |
|---|---|---|
| Tombstone de campo: `POST /api/admin/config/:type/:id/fields/tombstone` | rota nova (upstream), com trava de empresa e de área | sem uso |
| Trilha de concessões encadeada: `GET /api/admin/audit-log` | rota nova (upstream), só concessões; a do painel (`/api/admin/audit-logs`) não mudou | sem uso; a tela de auditoria segue igual |
| `GET /api/balance` com o saldo desligado | 204 sem corpo (antes 200 + `budget` "sem orçamento") | o painel não lê esta rota |
| `POST /api/admin/login/local` | 403 `ADMIN_SSO_ONLY` com `ADMIN_SSO_ONLY=true` no chat | o painel já não usa a rota com a variável ligada |
| Capabilities `read:sharedlinks`/`manage:sharedlinks` | existem (upstream) e ficam fora do seed do ADMIN | painel sobre `bb88594`: rótulos pt-BR/en presentes. Painel v2.0.0: aparecem sem rótulo traduzido (não conferido na tela) |
| `PUT` de configuração com seções | exige `manage:configs` amplo (upstream) | o import de YAML do painel já exige `manage:configs`; nada muda |
| `GET /api/config`: `adminPanelUrl` sai, `adminPanelURL` fica | só com `access:admin` | o painel não lê o campo |
| `endpoints.custom` na leitura de configuração | `apiKey` redigido (vem `apiKeyPreview`) | painel sobre `bb88594`: já aceita `apiKey` opcional (schema do data-provider 0.8.524). Painel v2.0.0: o BFF valida o array com `apiKey` obrigatório e falha ao adicionar/remover endpoint |
| Servidor MCP `stdio` pela API de configuração | 400 (`librechat.yaml` apenas) | painel sobre `bb88594`: `stdio` não é mais oferecido (só aparece se vier do YAML). Painel v2.0.0: a opção `stdio` do editor passa a falhar |
| SAML: campo `idpIssuer` no cadastro do provedor | vínculo pelo NameID, por provedor | painel sobre `bb88594`: campo "Entity ID do IdP" no cadastro. Painel v2.0.0: o emissor só vai por API |
| Imagens do chat exibidas no painel (logo, fundo do login, avatares) | CORP `same-origin` por padrão, com exceção por rota (`cross-origin` em `/api/branding/asset/:key`, `same-site` em `/images/`) | precisa estar no mesmo *site* (`admin.<domínio>`); conferir logo, login e avatares |
| Redis | `GETDEL` no resgate do código: Redis ≥ 6.2 | o SSO do painel falha com Redis anterior |
| Langfuse: `/api/admin/langfuse/connection*` | passa a respeitar a restrição da área `configuration` (403 `AREA_RESTRICTED`), além de `manage:configs:langfuse` | a aba Langfuse falha com 403 para o admin de empresa quando a área está restrita ao admin global; o painel já mostra o erro da API |
| Leitura de conversa: `GET /api/admin/conversations/:id/messages` | 503 `{ message: 'Audit trail unavailable' }` quando a trilha `conversation_viewed` não grava (o conteúdo não sai sem rastro) | a tela mostra o erro da requisição; tentar de novo quando a trilha voltar |
| Insights: primeira mensagem das conversas | `firstMessageRestricted: true` (campo já existente) também quando a auditoria de visualização falha | a coluna some, como sem `read:conversations` |
| SAML com vários IdPs em multiempresa | provedor sem `emailDomains` não adota por e-mail conta ainda sem NameID (login recusado); o padrão do cadastro de provedor passa a pedir os domínios | o cadastro SAML do painel já tem o campo "Domínios de email"; preencha em todo provedor quando houver mais de um IdP |

## Regra para as próximas versões

- Mudança em rota, campo ou permissão que o painel usa entra no `CHANGELOG.md` do chat, na seção
  "Contrato com o painel", e nesta tabela, no mesmo PR.
- Campo novo na resposta é opcional para o painel; remover ou renomear campo é mudança de versão
  maior do chat, com a versão mínima do painel atualizada aqui.
- Antes de publicar uma versão do painel, confira a versão do chat em cada cliente que a recebe.
