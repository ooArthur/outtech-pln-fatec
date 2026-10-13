# Matriz de Decisão — ECS Fargate vs EKS (AiHub)

> Qual orquestrador usar para subir o AiHub, por faixa de usuários. Resumo: **≤ 100 usuários → ECS Fargate**; **100–300 → EKS**.

---

## 1. Regra rápida

| Faixa de usuários | Tier | Orquestração | Por quê |
|---|---|---|---|
| 0–50 | **X** | **ECS Fargate** | Menos operação, serverless, custo mínimo |
| 50–100 | **Y** | **ECS Fargate** | Ainda cabe; auto-scaling por task; sem gerenciar nós |
| 100–300 | **Z** | **EKS** | HPA por serviço, mix stateful/stateless, controle fino, já é o que roda hoje |

---

## 2. Comparação por critério

| Critério | ECS Fargate | EKS | Vantagem |
|---|---|---|---|
| **Esforço operacional** | Sem nós para gerenciar; serverless | Gerencia node groups, addons, upgrades de versão K8s | 🟢 ECS |
| **Custo base** | Paga só a task; sem custo de control plane | ~US$ 73/mês de control plane + nós ociosos | 🟢 ECS (escala pequena) |
| **Escalabilidade fina** | Auto-scaling por task (degraus) | HPA/VPA por pod, Cluster Autoscaler/Karpenter | 🟢 EKS |
| **Densidade / bin-packing** | 1 task ≈ 1 unidade; menos eficiente | Vários pods por nó; melhor uso de CPU/mem | 🟢 EKS (escala grande) |
| **Workloads stateful no cluster** | Possível via EFS, mas limitado | PVCs, StatefulSets, storage classes (gp3) | 🟢 EKS |
| **Portabilidade / multi-cloud** | Lock-in AWS | K8s padrão (portável) | 🟢 EKS |
| **Ecossistema** | Limitado ao AWS | Helm, operators, Gateway API, service mesh | 🟢 EKS |
| **Curva de aprendizado** | Baixa | Alta | 🟢 ECS |
| **Tempo até primeiro deploy** | Horas | Dias | 🟢 ECS |
| **Observabilidade** | CloudWatch nativo | Precisa stack (Prometheus/Grafana) | 🟢 ECS |
| **Roteamento avançado (WAF, canary, mTLS)** | ALB + regras | Gateway API + mesh | 🟢 EKS |

---

## 3. Pontuação por tier

Peso simples (1 ponto por critério vencido), ponderado pelo que importa em cada escala:

| | Tier X (0–50) | Tier Y (50–100) | Tier Z (100–300) |
|---|---|---|---|
| O que pesa mais | custo + simplicidade | custo + auto-scaling | escala + controle + stateful |
| **ECS Fargate** | ✅ **vence** | ✅ **vence** (limítrofe) | ⚠️ atinge limites de densidade/escala |
| **EKS** | ❌ overkill (custo de control plane + ops) | ⚠️ viável, mas operação não compensa | ✅ **vence** |

---

## 4. Sinais para migrar de ECS → EKS (gatilhos)

Migre para EKS quando **qualquer** destes ocorrer:

- Passar de **~100 usuários ativos** simultâneos.
- Precisar de **> 4–5 réplicas** do chat com escalonamento fino (HPA por métrica custom).
- Vários serviços **stateful** precisando de volumes gerenciados no cluster (não só RDS/DocumentDB externos).
- Necessidade de **roteamento avançado** (canary, header-based, mTLS, WAF integrado ao Gateway API).
- Custo de Fargate crescendo acima do equivalente em nós EC2 com bin-packing.
- Requisito de **portabilidade** (rodar a mesma stack fora da AWS).

---

## 5. Notas específicas do AiHub

- **Bancos (Mongo/PG/Redis/Meili):** em **todos os tiers** recomenda-se usar serviços **gerenciados** (DocumentDB, RDS, ElastiCache) em vez de rodar no cluster — reduz risco operacional. O `deploy/eks/` atual (cópia em `docs/deploy/reference/eks/`) roda bancos in-cluster apenas por ser **ambiente de teste**.
- **Redis vira obrigatório** quando o chat passa de 1 réplica (rate-limit consistente + streaming SSE entre pods). Isso acontece já no tier Y → Redis sempre provisionado em Y e Z.
- **EKS já em uso:** o tier Z reaproveita o padrão de `docs/deploy/reference/eks/` (Gateway API/HTTPRoute, namespaces, secrets), então a migração X/Y → Z é incremental.
- **MeiliSearch** é stateful leve: Fargate+EFS nos tiers X/Y; pod com EBS/EFS no tier Z.

---

## 6. Conclusão

- **Comece no menor tier que atende** a faixa de usuários — não superdimensione.
- **ECS Fargate** é o default até 100 usuários (simplicidade + custo).
- **EKS** entra a partir de 100 usuários, quando escala fina, densidade e controle passam a compensar a operação adicional.
- O pacote IaC entrega **os dois caminhos**: o módulo `ecs/` (tiers X/Y) e o `eks/` (tier Z), selecionados pela variável `tier`.
