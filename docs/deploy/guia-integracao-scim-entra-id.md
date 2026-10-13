# Integração de Provisionamento Automático de Usuários

## AiHub — Plataforma de IA Corporativa · SCIM 2.0 com Microsoft Entra ID

**Elaborado por:** AIHub
**Versão:** 2.0 · Julho de 2026
**Público-alvo:** Equipes de TI e Gestão de Identidade das empresas do grupo
**Classificação:** Uso interno — confidencial

---

> **📷 Nota para montagem deste documento**
> Os pontos de inserção de captura de tela estão sinalizados como `[ IMAGEM NN — descrição ]`.
> Sugestão: salve os prints em uma pasta `imagens/` ao lado deste arquivo, nomeados
> `img-01.png`, `img-02.png`, … conforme a numeração — na montagem do Word, basta
> substituir cada marcador pela imagem correspondente.
> Se o cliente usa a plataforma com outro nome (white-label), troque “AiHub” por esse nome.

---

## 1. Introdução

A plataforma **AiHub** foi concebida para levar Inteligência Artificial generativa ao
dia a dia das empresas do grupo com o mesmo rigor de governança, segurança e
rastreabilidade que se espera de qualquer sistema corporativo crítico. Um dos pilares
dessa governança é a **gestão automatizada do ciclo de vida dos usuários**: quem entra na
empresa passa a ter acesso à plataforma sem qualquer ação manual, e quem sai tem seu
acesso bloqueado de forma imediata e auditável.

Essa automação é entregue por meio do protocolo **SCIM 2.0** (*System for Cross-domain
Identity Management*), padrão aberto de mercado adotado pela Microsoft, e da integração
nativa da plataforma com o **Microsoft Entra ID** (antigo Azure Active Directory) — o
diretório corporativo já utilizado pelas empresas do grupo.

Na prática, a integração descrita neste documento proporciona:

- **Provisionamento automático** — colaboradores autorizados são criados na plataforma
  antes mesmo do primeiro acesso, com nome, e-mail e cargo já preenchidos a partir do
  diretório corporativo;
- **Sincronização contínua** — alterações realizadas no Entra ID (mudança de nome, cargo
  ou status) são refletidas na plataforma automaticamente, sem intervenção da equipe de TI;
- **Offboarding seguro e imediato** — o desligamento ou a desativação de um colaborador
  no diretório bloqueia seu acesso à plataforma no ciclo de sincronização seguinte,
  eliminando o risco de contas órfãs;
- **Gestão por grupos** — o acesso passa a ser governado pelos grupos do próprio Entra ID,
  permitindo que a TI de cada empresa controle quem usa a plataforma com as ferramentas
  que já domina;
- **Trilha de auditoria completa** — todas as operações de provisionamento ficam
  registradas tanto nos logs do Entra ID quanto na plataforma.

Este guia apresenta, passo a passo, tudo o que a equipe de TI de cada empresa precisa
para ativar a integração — da criação da aplicação no Entra ID à validação final no
painel administrativo da plataforma. O tempo estimado de configuração é de
**30 a 45 minutos** por empresa.

---

## 2. Arquitetura da integração no modelo multiempresa

A instância AiHub do grupo foi desenhada para atender **todas as empresas em uma única
plataforma**, preservando o **isolamento completo entre elas**: usuários, grupos, agentes
de IA e relatórios de consumo de cada empresa são segregados logicamente e invisíveis às
demais.

Para que esse isolamento se estenda ao provisionamento, a integração segue um modelo
descentralizado e independente por empresa:

| Elemento | Como funciona |
|---|---|
| **Enterprise Application** | Cada empresa cria a **sua própria aplicação de provisionamento**, dentro do **seu próprio tenant do Microsoft Entra ID**. Não há compartilhamento de diretório entre as empresas. |
| **Token de integração (Secret Token)** | Cada empresa recebe da AIHub um **token exclusivo e intransferível**. É esse token que identifica a empresa perante a plataforma: todos os usuários e grupos provisionados por ele são automaticamente vinculados — e restritos — àquela empresa. |
| **Isolamento de dados** | O vínculo empresa ↔ token é aplicado no núcleo da plataforma. Mesmo operando sobre a mesma instância, uma empresa jamais visualiza ou interfere nos usuários de outra. |
| **Autenticação (SSO)** | O login corporativo (single sign-on) é uma configuração **separada e complementar**, realizada com outro registro de aplicativo. Este guia trata exclusivamente do provisionamento. |

Esse desenho garante autonomia total às equipes de TI — cada empresa administra seu
próprio diretório, seus grupos e seu ritmo de adoção — ao mesmo tempo em que o grupo se
beneficia de uma plataforma única, com gestão e custos centralizados.

`[ IMAGEM 01 — Diagrama da arquitetura: os tenants Entra ID de cada empresa, cada um com sua Enterprise Application e seu token exclusivo, conectando-se ao endpoint SCIM único da plataforma com isolamento por empresa ]`

---

## 3. Pré-requisitos

### 3.1 Informações fornecidas pela AIHub

Antes de iniciar a configuração, a equipe da empresa receberá da AIHub, por canal
seguro, as duas credenciais necessárias:

| Item | Descrição |
|---|---|
| **Tenant URL** (endereço do serviço) | `https://<URL_DA_PLATAFORMA>/scim/v2` |
| **Secret Token** | Token de integração exclusivo da empresa |

> ⚠️ **Sobre a URL:** o endereço definitivo da plataforma depende da conclusão do
> provisionamento de rede e DNS pelo grupo e será formalmente comunicado pela AIHub.
> **Sobre o token:** por segurança, ele é exibido uma única vez no momento da geração.
> Recomendamos o armazenamento imediato no cofre de senhas corporativo da empresa.

### 3.2 Do lado da empresa

- Conta administrativa no Entra ID do tenant da empresa com papel
  **Application Administrator** ou superior;
- Conectividade: o endereço da plataforma deve estar **acessível via HTTPS (porta 443)
  a partir da internet**, pois o serviço de provisionamento do Entra ID é executado na
  nuvem Microsoft. Recomendamos validar previamente com a equipe de redes do grupo que
  não há bloqueios de firewall ou WAF para os ranges de IP da Microsoft;
- Definição prévia de **quais grupos do diretório** terão acesso à plataforma — a boa
  prática é governar o acesso por grupos, e não por usuários individuais.

---

## 4. Configuração passo a passo

### Passo 1 — Criar a aplicação de provisionamento dedicada

O primeiro passo é criar, no Entra ID da empresa, a aplicação que fará a ponte com a
plataforma. Trata-se de uma aplicação do tipo *non-gallery* — um modelo genérico da
Microsoft para integrações via SCIM.

1. Acesse o [Microsoft Entra admin center](https://entra.microsoft.com) com a conta
   administrativa da empresa;
2. Navegue até **Identity → Applications → Enterprise applications**;
3. Clique em **+ New application** e, em seguida, em **+ Create your own application**;
4. Dê um nome claro e reconhecível à aplicação — sugerimos `AiHub — Provisionamento (SCIM)`;
5. Selecione a opção **“Integrate any other application you don't find in the gallery
   (Non-gallery)”**;
6. Confirme em **Create**.

> ⚠️ **Atenção:** esta aplicação é **dedicada ao provisionamento**. Não reutilize o
> registro de aplicativo do login corporativo (SSO) — são integrações independentes, e
> mantê-las separadas é a configuração validada e recomendada pela AIHub.

`[ IMAGEM 02 — Tela “Create your own application” com o nome preenchido e a opção Non-gallery selecionada ]`

### Passo 2 — Ativar o modo de provisionamento automático

Com a aplicação criada, ative o mecanismo de sincronização automática:

1. Dentro da aplicação, acesse o menu **Provisioning**;
2. Clique em **Get started** (ou **New configuration**, conforme a versão do portal);
3. No campo **Provisioning Mode**, selecione **Automatic**.

No modo automático, o próprio Entra ID assume a responsabilidade de manter a plataforma
sincronizada com o diretório, executando ciclos periódicos sem qualquer ação manual.

`[ IMAGEM 03 — Tela de Provisioning com o modo “Automatic” selecionado ]`

### Passo 3 — Informar as credenciais e validar a conexão

Nesta etapa, a aplicação é conectada à plataforma utilizando as credenciais fornecidas
pela AIHub:

1. Na seção **Admin Credentials**, preencha:
   - **Tenant URL:** `https://<URL_DA_PLATAFORMA>/scim/v2`
   - **Secret Token:** o token exclusivo da sua empresa;
2. Clique em **Test Connection** e aguarde a mensagem de sucesso — ela confirma que o
   Entra ID alcançou a plataforma e que o token foi aceito;
3. Clique em **Save** para gravar as credenciais.

> Caso o teste de conexão falhe, consulte a seção
> [Suporte e resolução de problemas](#7-suporte-e-resolução-de-problemas).

`[ IMAGEM 04 — Seção Admin Credentials preenchida, com o teste de conexão bem-sucedido ]`

### Passo 4 — Conferir o mapeamento de atributos

O mapeamento de atributos define quais informações do diretório são enviadas à
plataforma. **A integração foi homologada com o mapeamento padrão do Entra ID** —
nenhuma personalização é necessária, bastando conferir que os campos abaixo estão
presentes:

| Atributo no Entra ID | Atributo SCIM | Papel na plataforma |
|---|---|---|
| `userPrincipalName` | `userName` | E-mail de acesso do usuário |
| `mailNickname` | `externalId` | Chave de correspondência entre os sistemas (manter o padrão) |
| `givenName` / `surname` | `name.givenName` / `name.familyName` | Compõem o nome exibido |
| `displayName` | `displayName` | Nome de exibição |
| `jobTitle` | `title` | Cargo do colaborador |
| `Switch(...)` | `active` | Status ativo/inativo (controla o bloqueio de acesso) |

Para grupos, o mapeamento padrão (`displayName` e `members`) também deve ser mantido.

`[ IMAGEM 05 — Tela de Attribute Mappings (Provision Microsoft Entra ID Users) com o mapeamento padrão ]`

### Passo 5 — Definir o escopo e atribuir os grupos

Este é o passo em que a empresa define **quem** terá acesso à plataforma. A recomendação
da AIHub é restringir a sincronização aos grupos explicitamente atribuídos — assim, a
gestão de acesso se resume a incluir ou remover pessoas dos grupos no próprio Entra ID:

1. Em **Provisioning → Settings**, configure o campo **Scope** como
   **“Sync only assigned users and groups”**;
2. No menu **Users and groups** da aplicação, clique em **+ Add user/group** e atribua os
   grupos que devem ser sincronizados;
3. **Convenção de nomenclatura:** para facilitar a identificação no painel administrativo
   da plataforma, recomendamos prefixar os grupos com o nome da empresa — por exemplo,
   `EmpresaX_Comercial`, `EmpresaX_Produto`.

> 💡 **Boa prática:** atribua **grupos**, e não usuários individuais. Dessa forma, a
> movimentação natural dos colaboradores entre áreas — refletida nos grupos do diretório —
> passa a governar automaticamente o acesso à plataforma, sem gestão paralela.

`[ IMAGEM 06 — Menu Users and groups da aplicação com os grupos da empresa atribuídos ]`

### Passo 6 — Validar com um usuário de teste (Provision on demand)

Antes de ativar a sincronização geral, a Microsoft oferece um recurso de validação
individual que permite confirmar toda a cadeia de integração em segundos:

1. No menu **Provisioning**, clique em **Provision on demand**;
2. Selecione um usuário de teste que pertença a um dos grupos atribuídos no passo anterior;
3. Execute e confirme que todas as etapas do processo exibem o status **Success**.

Com o resultado positivo, a empresa tem a garantia de que credenciais, conectividade,
mapeamentos e escopo estão corretos.

`[ IMAGEM 07 — Resultado do Provision on demand com todas as etapas em Success ]`

### Passo 7 — Iniciar o provisionamento automático

Com a validação concluída, ative a sincronização contínua:

1. No menu **Provisioning**, clique em **Start provisioning**;
2. O Entra ID executará o **ciclo inicial**, provisionando todos os membros dos grupos
   atribuídos, e em seguida manterá **ciclos automáticos de sincronização a cada
   40 minutos, aproximadamente**;
3. O acompanhamento é feito pela tela **Provisioning logs** e pelo indicador
   **Provisioning Status = On** na visão geral da aplicação.

A partir deste momento, a integração está em produção: o diretório da empresa passa a
ser a fonte única da verdade para o acesso à plataforma.

`[ IMAGEM 08 — Overview do Provisioning com status “On” e o ciclo de sincronização em execução ]`

---

## 5. Validação final e comportamento da integração

Concluída a configuração, vale conhecer o comportamento esperado da integração no
dia a dia:

- **Criação inteligente e sem duplicidades** — se um colaborador já possuir conta na
  plataforma (mesmo e-mail), o provisionamento **vincula o cadastro existente** em vez de
  criar um duplicado, preservando histórico de conversas e configurações;
- **Contas desabilitadas no diretório** — aparecem nos logs do Entra ID como *skipped*
  (`IsActive: False`). Este é o comportamento correto e esperado: contas inativas não são
  enviadas à plataforma;
- **Offboarding com preservação de histórico** — ao desativar um colaborador no Entra ID
  ou removê-lo dos grupos atribuídos, a plataforma bloqueia o acesso no ciclo seguinte por
  meio de **desativação lógica**: o login é impedido, mas o histórico permanece íntegro
  para fins de auditoria e conformidade;
- **Visibilidade no painel** — os usuários provisionados aparecem no painel
  administrativo da plataforma já identificados com a empresa correspondente, permitindo
  à gestão do grupo acompanhar a adoção por empresa.

`[ IMAGEM 09 — Painel administrativo da plataforma listando os usuários provisionados com a identificação da empresa ]`

---

## 6. Segurança e guarda do token de integração

O Secret Token é a credencial que autoriza o Entra ID da empresa a operar sobre a
plataforma — e, por isso, merece o mesmo tratamento de qualquer segredo corporativo
crítico:

- **Exclusividade** — o token é único por empresa e **não deve ser compartilhado** com
  outras empresas do grupo nem armazenado em texto claro (e-mails, planilhas, wikis);
- **Exibição única** — por desenho de segurança, a plataforma exibe o token apenas no
  momento da geração. Em caso de perda, a AIHub **revoga o token e emite um novo**,
  que deverá ser atualizado na aplicação (Passo 3);
- **Rotação periódica** — recomendamos alinhar a rotação do token à política de gestão de
  segredos do grupo (por exemplo, a cada 12 meses);
- **Revogação sem impacto cruzado** — a revogação do token de uma empresa interrompe
  imediatamente apenas o provisionamento daquela empresa, sem qualquer efeito sobre as
  demais.

---

## 7. Suporte e resolução de problemas

A tabela abaixo reúne os cenários mais comuns durante a configuração e a operação:

| Sintoma | Causa provável | Ação recomendada |
|---|---|---|
| **Test Connection falha** | URL incorreta (conferir o sufixo `/scim/v2`), token inválido ou revogado, ou bloqueio de rede | Validar URL e token; acionar a equipe de redes do grupo para verificar firewall/WAF |
| Usuário não é sincronizado | Usuário fora dos grupos atribuídos ou conta desabilitada no diretório | Conferir a atribuição em **Users and groups** e o status da conta |
| Usuário aparece como *skipped* nos logs | Conta desabilitada no Entra ID (`IsActive: False`) | Comportamento esperado — nenhuma ação necessária |
| Erro HTTP 403 na criação de usuários | Limite de usuários contratado atingido na plataforma | Contatar a AIHub para revisão do contrato |
| Alterações demoram a aparecer | Ciclo natural de sincronização (~40 minutos) | Aguardar o ciclo ou antecipar com **Provision on demand** |
| Demais situações | — | Abrir chamado no canal de suporte do projeto informando **empresa, horário aproximado e captura do Provisioning log** |

A equipe da AIHub acompanha o período de ativação de cada empresa e permanece à
disposição para apoiar as equipes de TI em todas as etapas.

---

## 8. Checklist de ativação por empresa

| # | Etapa | Concluído |
|---|---|---|
| 1 | Receber da AIHub a **Tenant URL** e o **Secret Token exclusivo** da empresa | ☐ |
| 2 | Criar a Enterprise Application **non-gallery** dedicada, no Entra ID da própria empresa | ☐ |
| 3 | Configurar o Provisioning em modo **Automatic**, informar as credenciais e validar com **Test Connection** | ☐ |
| 4 | Conferir os mapeamentos de atributos **padrão** | ☐ |
| 5 | Definir escopo **Sync only assigned users and groups** e atribuir os grupos (`EmpresaX_<Área>`) | ☐ |
| 6 | Validar a integração com **Provision on demand** | ☐ |
| 7 | Ativar **Start provisioning** e confirmar os usuários no painel da plataforma | ☐ |

---

*Documento elaborado pela **AIHub** como parte do projeto de implantação
da plataforma AiHub. Seu conteúdo é confidencial e destinado exclusivamente às equipes
técnicas das empresas do grupo. Em caso de dúvidas, acione o canal de suporte do projeto.*
