# Integração de Autenticação Corporativa (Single Sign-On)

## AiHub — Plataforma de IA Corporativa · SSO via SAML 2.0 com Microsoft Entra ID

**Elaborado por:** AIHub
**Versão:** 1.0 · Julho de 2026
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

O acesso à plataforma **AiHub** foi desenhado para se integrar de forma transparente à
identidade corporativa que as empresas do grupo já utilizam no dia a dia. Por meio do
**Single Sign-On (SSO)** com o protocolo **SAML 2.0** — padrão aberto de mercado,
plenamente suportado pelo **Microsoft Entra ID** (antigo Azure Active Directory) — os
colaboradores acessam a plataforma com a **mesma conta corporativa** que usam nos demais
sistemas da empresa, sem a criação de mais uma senha.

Além da conveniência para o usuário, essa integração traz ganhos concretos de segurança
e governança:

- **Uma única identidade** — o colaborador entra na plataforma com um clique, autenticado
  pelo diretório corporativo da própria empresa;
- **Nenhuma senha armazenada na plataforma** — a autenticação acontece integralmente no
  Entra ID da empresa; a plataforma jamais recebe ou guarda credenciais;
- **Políticas de segurança herdadas** — MFA (autenticação multifator), acesso condicional,
  bloqueio por localização e demais políticas já definidas pela empresa no Entra ID
  aplicam-se automaticamente ao acesso à plataforma;
- **Controle de acesso centralizado** — a empresa define, no próprio Entra ID, quem pode
  acessar a plataforma, com as ferramentas que a TI já domina;
- **Complementar ao provisionamento SCIM** — enquanto o provisionamento automático
  (documento próprio) cria e desativa as contas, o SSO cuida da **autenticação**: juntos,
  formam o ciclo completo de gestão de identidade.

Este guia descreve, passo a passo, a configuração da autenticação SAML no Entra ID de
cada empresa e a troca de informações com a AIHub para ativação. O tempo estimado de
configuração é de **20 a 30 minutos** por empresa.

---

## 2. Arquitetura da integração no modelo multiempresa

Assim como no provisionamento, a autenticação segue um modelo **descentralizado e
independente por empresa**: a plataforma suporta múltiplos provedores de identidade
simultâneos, cada um vinculado ao diretório de uma empresa do grupo.

| Elemento | Como funciona |
|---|---|
| **Enterprise Application (SSO)** | Cada empresa cria a **sua própria aplicação de autenticação**, no **seu próprio tenant do Microsoft Entra ID** — separada da aplicação de provisionamento SCIM. |
| **Botão de acesso dedicado** | A tela de login da plataforma exibe um **botão de acesso por empresa** (ex.: “Entrar com Empresa X”), que direciona o colaborador ao Entra ID da sua própria organização. |
| **Isolamento de identidades** | Cada conta fica vinculada ao provedor da sua empresa. A plataforma impede, por desenho, que a autenticação de uma empresa acesse contas de outra. |
| **Ativação sem indisponibilidade** | O cadastro e a atualização de provedores são feitos pela AIHub no painel administrativo, com efeito em até um minuto, **sem parada da plataforma**. |

`[ IMAGEM 01 — Diagrama da arquitetura: os tenants Entra ID de cada empresa, cada um com sua aplicação SAML, apontando para a plataforma única; tela de login com um botão por empresa ]`

---

## 3. Pré-requisitos

### 3.1 Informações fornecidas pela AIHub

Antes de iniciar, a equipe da empresa receberá da AIHub os dois valores que
identificam a plataforma perante o Entra ID:

| Campo no Entra ID | Valor |
|---|---|
| **Identifier (Entity ID)** | Fornecido pela AIHub — identificador único da plataforma |
| **Reply URL (Assertion Consumer Service URL)** | `https://<URL_DA_PLATAFORMA>/oauth/saml/<id-da-empresa>/callback` |

> ⚠️ **Sobre as URLs:** o endereço definitivo da plataforma depende da conclusão do
> provisionamento de rede e DNS pelo grupo. Os valores exatos — incluindo o identificador
> individual de cada empresa na Reply URL — serão formalmente comunicados pela AIHub
> a cada equipe de TI.

### 3.2 Do lado da empresa

- Conta administrativa no Entra ID do tenant da empresa com papel
  **Application Administrator** (ou superior);
- Definição prévia de **quais grupos ou usuários** poderão acessar a plataforma;
- Canal seguro estabelecido com a AIHub para o envio das informações de federação
  (Passo 5) — os dados não são sigilosos, mas recomendamos o canal oficial do projeto.

---

## 4. Configuração passo a passo

### Passo 1 — Criar a aplicação de autenticação dedicada

1. Acesse o [Microsoft Entra admin center](https://entra.microsoft.com) com a conta
   administrativa da empresa;
2. Navegue até **Identity → Applications → Enterprise applications**;
3. Clique em **+ New application** e, em seguida, em **+ Create your own application**;
4. Dê um nome claro à aplicação — sugerimos `AiHub — Acesso (SSO)`;
5. Selecione a opção **“Integrate any other application you don't find in the gallery
   (Non-gallery)”**;
6. Confirme em **Create**.

> ⚠️ **Atenção:** esta aplicação é dedicada à **autenticação**. Mantenha-a separada da
> aplicação de provisionamento SCIM — a separação entre os dois mecanismos é a
> configuração validada e recomendada pela AIHub.

`[ IMAGEM 02 — Tela “Create your own application” com o nome preenchido e a opção Non-gallery selecionada ]`

### Passo 2 — Ativar o Single Sign-On no modo SAML

1. Dentro da aplicação recém-criada, acesse o menu **Single sign-on**;
2. Entre as opções apresentadas, selecione **SAML**.

O portal abrirá o assistente de configuração baseado em SAML, dividido em seções
numeradas — as próximas etapas deste guia seguem exatamente essa ordem.

`[ IMAGEM 03 — Tela de seleção do método de single sign-on com a opção SAML destacada ]`

### Passo 3 — Preencher a Basic SAML Configuration

Nesta seção, a aplicação é apontada para a plataforma usando os valores fornecidos pela
AIHub:

1. Na seção **1 — Basic SAML Configuration**, clique em **Edit**;
2. Preencha:
   - **Identifier (Entity ID):** valor fornecido pela AIHub;
   - **Reply URL (Assertion Consumer Service URL):**
     `https://<URL_DA_PLATAFORMA>/oauth/saml/<id-da-empresa>/callback`
3. Os demais campos (Sign on URL, Relay State, Logout URL) podem permanecer em branco;
4. Clique em **Save**.

`[ IMAGEM 04 — Basic SAML Configuration preenchida com o Identifier e a Reply URL da empresa ]`

### Passo 4 — Conferir os atributos e claims

Os *claims* são as informações do colaborador que o Entra ID envia à plataforma no
momento do login. **A integração foi homologada com os claims padrão do Entra ID** —
nenhuma personalização é necessária, bastando conferir a presença dos campos abaixo na
seção **2 — Attributes & Claims**:

| Claim | Origem no Entra ID | Papel na plataforma |
|---|---|---|
| **Unique User Identifier (Name ID)** | `user.userprincipalname` | Identificador do usuário |
| `emailaddress` | `user.mail` | E-mail corporativo — chave de identificação da conta |
| `givenname` | `user.givenname` | Nome |
| `surname` | `user.surname` | Sobrenome |
| `name` | `user.userprincipalname` | Nome de exibição |

> 💡 Para colaboradores já criados pelo provisionamento SCIM, a correspondência é feita
> pelo **e-mail corporativo** — por isso é essencial que o claim de e-mail esteja presente
> e preenchido no diretório.

`[ IMAGEM 05 — Seção Attributes & Claims com os claims padrão listados ]`

### Passo 5 — Coletar as informações de federação e enviar à AIHub

Enquanto os passos anteriores apontaram o Entra ID para a plataforma, este passo faz o
caminho inverso: coletar as informações que permitem à plataforma **confiar** nas
autenticações emitidas pelo Entra ID da empresa.

Na seção **3 — SAML Certificates** e na seção **4 — Set up**, colete e envie à AIHub,
pelo canal oficial do projeto:

| Informação | Onde obter |
|---|---|
| **App Federation Metadata Url** | Seção *SAML Certificates* — opção preferencial: um único link que contém todos os dados abaixo |
| **Certificate (Base64)** | Seção *SAML Certificates* → download do arquivo `.cer` |
| **Login URL** | Seção *Set up* |
| **Microsoft Entra Identifier** | Seção *Set up* |

> 🔐 **Nota de segurança:** o certificado SAML é uma **chave pública** — ele permite à
> plataforma *verificar* a autenticidade dos logins, mas não concede acesso a nada por si
> só. Nenhum segredo da empresa é compartilhado nesta integração.

`[ IMAGEM 06 — Seções SAML Certificates e Set up com a Metadata URL, o certificado e as URLs destacadas ]`

### Passo 6 — Ativação pela AIHub

Com as informações de federação em mãos, a equipe da AIHub realiza o cadastro do
provedor da empresa no painel administrativo da plataforma. Essa etapa:

- Não exige nenhuma ação adicional da equipe da empresa;
- É aplicada **sem indisponibilidade** — o novo provedor entra em vigor em até um minuto;
- Resulta na publicação do **botão de acesso da empresa** na tela de login da plataforma.

A AIHub confirmará a ativação pelo canal do projeto, sinalizando que o ambiente está
pronto para o teste conjunto (Passo 8).

`[ IMAGEM 07 — Tela de login da plataforma exibindo o botão de acesso da empresa ]`

### Passo 7 — Atribuir usuários e grupos

Por padrão, o Entra ID só permite o login pela aplicação a usuários explicitamente
autorizados — este é o mecanismo de controle de acesso da empresa:

1. No menu **Users and groups** da aplicação, clique em **+ Add user/group**;
2. Atribua os grupos que devem ter acesso à plataforma — idealmente **os mesmos grupos
   atribuídos à aplicação de provisionamento SCIM**, garantindo que todo colaborador
   provisionado consiga autenticar-se (e vice-versa);
3. Colaboradores fora dos grupos atribuídos serão bloqueados pelo próprio Entra ID ao
   tentar o acesso.

`[ IMAGEM 08 — Menu Users and groups da aplicação de SSO com os grupos da empresa atribuídos ]`

### Passo 8 — Teste de acesso fim a fim

Para concluir, valide o fluxo completo em conjunto com a AIHub:

1. Acesse a tela de login da plataforma (`https://<URL_DA_PLATAFORMA>`);
2. Clique no **botão de acesso da empresa**;
3. Autentique-se com uma conta corporativa de teste pertencente aos grupos atribuídos —
   as políticas da empresa (MFA, acesso condicional) serão aplicadas normalmente;
4. Confirme o acesso à plataforma com nome e e-mail corretos no perfil do usuário.

> 💡 O Entra ID também oferece o botão **Test** na própria configuração de single
> sign-on (seção 5), útil para uma primeira validação pelo administrador.

`[ IMAGEM 09 — Fluxo de login concluído: autenticação no Entra ID e usuário autenticado na plataforma ]`

---

## 5. Comportamento da integração no dia a dia

- **Experiência do colaborador** — na tela de login, o colaborador clica no botão da sua
  empresa e é autenticado pelo Entra ID; se já houver uma sessão corporativa ativa no
  navegador, o acesso é imediato, sem digitar credenciais;
- **Contas provisionadas via SCIM** — no primeiro login, a conta criada pelo
  provisionamento é reconhecida pelo e-mail corporativo e vinculada ao provedor da
  empresa; os acessos seguintes usam esse vínculo;
- **Isolamento entre empresas** — o vínculo conta ↔ provedor é permanente: a plataforma
  rejeita, por desenho, qualquer tentativa de autenticação de um provedor sobre contas
  pertencentes a outra empresa;
- **Revogação de acesso** — remover o colaborador dos grupos atribuídos (ou desativá-lo
  no diretório) impede novos logins imediatamente pelo próprio Entra ID, complementando a
  desativação da conta realizada pelo provisionamento SCIM.

---

## 6. Segurança e manutenção

- **Nenhum segredo compartilhado** — a confiança entre o Entra ID e a plataforma é
  estabelecida por certificado de chave pública; não há senhas nem tokens de API
  trafegando nesta integração;
- **Validade do certificado** — o certificado SAML gerado pelo Entra ID possui validade
  padrão de **3 anos**. Recomendamos registrar um lembrete de renovação: ao renová-lo, a
  empresa deve reenviar o novo certificado (ou simplesmente manter a **Metadata URL**
  informada, que permite à AIHub atualizar a federação sem troca manual de arquivos);
- **Políticas corporativas** — MFA, acesso condicional e demais controles do Entra ID da
  empresa aplicam-se integralmente ao acesso à plataforma, sem configuração adicional;
- **Auditoria** — as autenticações ficam registradas nos *Sign-in logs* do Entra ID da
  empresa e nos registros de acesso da plataforma.

---

## 7. Suporte e resolução de problemas

| Sintoma | Causa provável | Ação recomendada |
|---|---|---|
| Erro do Entra ID **AADSTS50105** (“not assigned to a role”) | Usuário fora dos grupos atribuídos à aplicação | Conferir a atribuição em **Users and groups** |
| Erro do Entra ID **AADSTS700016 / Reply URL mismatch** | Reply URL divergente da fornecida pela AIHub | Conferir a **Basic SAML Configuration** (URL exata, incluindo o identificador da empresa) |
| Login conclui no Entra ID, mas a plataforma recusa o acesso | Claim de e-mail ausente ou conta desativada na plataforma | Verificar o atributo `mail` do usuário no diretório e o status da conta; persistindo, acionar a AIHub |
| Botão da empresa não aparece na tela de login | Provedor ainda não ativado | Confirmar com a AIHub a conclusão do Passo 6 |
| Falha de assinatura / certificado | Certificado renovado no Entra ID sem atualização na plataforma | Reenviar o certificado ou confirmar a Metadata URL com a AIHub |
| Demais situações | — | Abrir chamado no canal de suporte informando **empresa, horário aproximado e captura dos Sign-in logs do Entra ID** |

A equipe da AIHub acompanha a ativação de cada empresa e realiza o teste fim a fim em
conjunto com a equipe de TI.

---

## 8. Checklist de ativação por empresa

| # | Etapa | Concluído |
|---|---|---|
| 1 | Receber da AIHub o **Identifier (Entity ID)** e a **Reply URL** exclusiva da empresa | ☐ |
| 2 | Criar a Enterprise Application **non-gallery** dedicada ao SSO, no Entra ID da própria empresa | ☐ |
| 3 | Ativar o **Single sign-on → SAML** e preencher a **Basic SAML Configuration** | ☐ |
| 4 | Conferir os **Attributes & Claims** padrão (e-mail presente) | ☐ |
| 5 | Enviar à AIHub a **Metadata URL** (ou certificado + Login URL + Entra Identifier) | ☐ |
| 6 | Aguardar a confirmação de ativação do botão da empresa pela AIHub | ☐ |
| 7 | Atribuir os grupos autorizados em **Users and groups** | ☐ |
| 8 | Realizar o **teste de login fim a fim** em conjunto com a AIHub | ☐ |

---

*Documento elaborado pela **AIHub** como parte do projeto de implantação
da plataforma AiHub. Seu conteúdo é confidencial e destinado exclusivamente às equipes
técnicas das empresas do grupo. Em caso de dúvidas, acione o canal de suporte do projeto.*
