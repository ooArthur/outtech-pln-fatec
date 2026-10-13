# Índice da documentação

> Mapa de tudo que está escrito sobre o chat do AiHub. Use este documento para achar o que
> procura em vez de varrer o diretório.

---

## 🚦 Se você chegou agora

Leia **nesta ordem**:

1. **[../README.md](../README.md)** — o que este repositório entrega e como sai uma versão
2. **[setup-maquina-nova.md](./setup-maquina-nova.md)** — subir o projeto do zero
3. **[arquitetura.md](./arquitetura.md)** — como as peças se encaixam e onde fica cada coisa
4. **[config.md](./config.md)** — as variáveis de ambiente que mudam o comportamento

---

## 📁 Documentos vivos

Documentos mantidos e atualizados. Se algo mudar no projeto, **estes** são os que devem
mudar junto.

### Visão geral

| Documento | Assunto |
|---|---|
| [arquitetura.md](./arquitetura.md) | Como o sistema é montado: camadas, fluxo de dados, onde mora cada coisa |
| [config.md](./config.md) | Variáveis de ambiente do produto: o que cada uma faz e o default |
| [compatibilidade.md](./compatibilidade.md) | Qual versão do painel funciona com qual versão do chat |
| [setup-maquina-nova.md](./setup-maquina-nova.md) | Subir o projeto do zero numa máquina nova |

### Versões e origem do código

| Documento | Assunto |
|---|---|
| [../CHANGELOG.md](../CHANGELOG.md) | O que mudou em cada versão, com as mudanças de configuração |

### Deploy e infraestrutura

| Documento | Assunto |
|---|---|
| [deploy/README.md](./deploy/README.md) | Pacote IaC (Terraform + CloudFormation) e dimensionamento por tier X/Y/Z para ambiente **novo** |
| [deploy/reference/README.md](./deploy/reference/README.md) | IaC e manifests de referência: o que é cada pasta e por que nada ali é aplicado |
| [deploy/ecs-vs-eks.md](./deploy/ecs-vs-eks.md) | Quando usar ECS Fargate e quando usar EKS |
| [deploy/performance-e-capacidade.md](./deploy/performance-e-capacidade.md) | Gargalos por camada, quotas de Bedrock, plano de load test |
| [deploy/restore.md](./deploy/restore.md) | Restore dos backups |
| [../helm/librechat/DNS_CONFIGURATION.md](../helm/librechat/DNS_CONFIGURATION.md) | DNS custom nos pods (documento do upstream) |

### Features e integrações

| Documento | Assunto |
|---|---|
| [deploy/guia-integracao-saml-entra-id.md](./deploy/guia-integracao-saml-entra-id.md) | Integrar SAML com Entra ID (guia para o cliente) |
| [deploy/guia-integracao-scim-entra-id.md](./deploy/guia-integracao-scim-entra-id.md) | Integrar SCIM com Entra ID (guia para o cliente) |
| [deploy/image-generation.md](./deploy/image-generation.md) | Geração de imagem via gateway |
| [deploy/max-users.md](./deploy/max-users.md) | Teto de usuários por deploy |

### Desenvolvimento

| Documento | Assunto |
|---|---|
| [../LIBRECHAT.md](../LIBRECHAT.md) | Guidelines de código TS/React/Node herdadas do upstream |
| [admin-panel-dev-guide.md](./admin-panel-dev-guide.md) | Como desenvolver no painel admin (os dois repos juntos) |
| [admin-panel-backlog.md](./admin-panel-backlog.md) | Backlog do painel |
| [implementation/steps.md](./implementation/steps.md) | Roteiro original de implementação (histórico) |

### Análises

| Documento | Assunto |
|---|---|
| [analysis/feature-gap.md](./analysis/feature-gap.md) | Comparativo de features |
| [analysis/librechat-analysis.md](./analysis/librechat-analysis.md) | Análise do LibreChat como base |
| [analysis/openwebui-analysis.md](./analysis/openwebui-analysis.md) | Análise do Open WebUI como referência de admin |

---

## 📚 Arquivo histórico

**Não são documentos vivos.** São registros datados de trabalho já feito, preservados
porque explicam *por que* o código está como está. Não devem ser reescritos, e citam
ambientes e clientes como eram na data.

| Diretório | Conteúdo |
|---|---|
| [demo/](./demo/) | Bases de conhecimento usadas em demonstração |

### Planos mais úteis como referência

| Plano | Por que ainda importa |
|---|---|

Documentos de um único ambiente de cliente (runbooks de Helm e de rollback, mapa de contas,
mockups de marca, handoff) saíram deste repositório: pertencem ao repositório de deploy de
cada ambiente. Continuam no histórico do git (`git log --diff-filter=D --name-only -- docs`).

---

## ✍️ Convenções desta documentação

- **pt-BR**, salvo documentos herdados do upstream (marcados como tal)
- **Datar afirmação verificada.** "Verificado em 2026-08-21" vale mais que "atualmente"
- 🔴 = pode causar dano em produção · ⚠️ = engana, mas não destrói
- Documento vivo **muda junto com o código**; documento histórico **não se reescreve**
- Ao descobrir uma armadilha nova, ela vai para
   — não para um arquivo novo
