# Performance, Escala e Capacidade — AiHub / Acme

> **Status:** documento de planejamento. Nada aqui deve ser aplicado antes do fim do ciclo de
> desenvolvimento em curso. O objetivo é ter o mapa pronto — com o que é **documentado**, o que é
> **heurística** e o que é **medição obrigatória** — para quando a janela de tuning abrir.
>
> **Última atualização:** 2026-07-30
> **Escopo:** LibreChat (fork AiHub), LiteLLM, MongoDB, MeiliSearch, Redis, PGVector e quota Bedrock.
>
> **Relação com [README.md](./README.md):** o README dimensiona provisionamento **novo** com
> serviços gerenciados (tiers X/Y/Z — DocumentDB, ElastiCache, RDS). Este documento trata do
> **cluster que já roda hoje** (manifests de referência em `reference/eks/`): onde ele está, o que impede escalar e em que ordem
> corrigir. Os dois não se contradizem — os tiers do README já assumem Redis e MeiliSearch com
> storage dedicado, que é exatamente o que falta no deploy atual.

Convenção de marcação usada no documento:

| Marca | Significado |
|-------|-------------|
| `[DOC]` | Documentado oficialmente (LibreChat / LiteLLM / AWS). Fonte no rodapé. |
| `[HEUR]` | Heurística de dimensionamento. Serve de ponto de partida, **exige validação por load test**. |
| `[NOSSO]` | Estado real do nosso deploy hoje, lido dos manifests em `deploy/`. |
| `[MEDIR]` | Não existe resposta documentada — só o nosso teste responde. |

---

## 1. O número que importa não é "usuários"

Usuário cadastrado não consome recurso. Sessão aberta consome pouco. O que dimensiona é
**stream SSE em voo** — a conexão aberta enquanto o modelo gera a resposta.

`[HEUR]` Regra de conversão (ponto de partida, não lei):

| Base cadastrada | DAU (~30%) | Sessões no pico (~10%) | Streams em voo no pico (~2-3%) | Novas req/s |
|-----------------|-----------|------------------------|-------------------------------|-------------|
| 100 | 30 | ~10 | 2-3 | < 0,5 |
| 1.000 | 300 | ~100 | 20-30 | 2-4 |
| 2.000 | 600 | ~200 | 40-60 | 4-8 |

⚠️ **Ressalva levantada pelo Danilo:** se o número contratado for de **usuários simultâneos**
(e não base cadastrada), a tabela sobe uma linha inteira — 2.000 simultâneos equivalem a uma base
de ~20.000, com 400-600 streams em voo. Isso muda a camada LibreChat de 4-6 pods para dezenas e
torna a quota Bedrock o problema dominante e imediato. **Definir essa premissa no contrato antes
de dimensionar qualquer coisa.** Todo o resto deste documento assume *base cadastrada*.

### Ordem real dos gargalos

```
quota Bedrock  →  MongoDB / MeiliSearch  →  event loop do Node (LibreChat)  →  LiteLLM
     ↑ teto absoluto                          ↑ [MEDIR]                        ↑ último da fila
```

`[DOC]` O LiteLLM não é gargalo em nenhum cenário nosso: **1.170 RPS** com 4 instâncias de
4 vCPU / 8 GB, adicionando **+2 ms na mediana, +8 ms no P95 e +13 ms no P99**. Atenção à leitura
correta desses números — são *latência adicionada pelo gateway*, não latência total, e foram
obtidos com **4 instâncias**, não uma. Nossos 2.000 usuários geram ~5 RPS.

---

## 2. Estado atual do deploy — gap analysis

Esta é a seção mais importante do documento. O texto de referência descrevia o alvo; abaixo está a
distância entre o alvo e o que está rodando hoje.

### 2.1 Bloqueadores de escala horizontal (ordem de correção)

| # | Achado `[NOSSO]` | Onde | Consequência | Severidade |
|---|------------------|------|--------------|-----------|
| 1 | `uploads` e `images` em **PVC `ReadWriteOnce`** (gp3) | `reference/eks/chat-deployment.yaml`, `deploy/eks-acme/30-chat-deployment.yaml` | **Impossível ter 2 réplicas.** O segundo pod não monta o volume. Nenhum tuning de Redis resolve isso. | 🔴 Bloqueia tudo |
| 2 | `strategy: Recreate` | ambos os chats + LiteLLM + todos os bancos | Downtime total a cada deploy. Com `replicas: 1`, RollingUpdate também não ajuda — depende do item 1. | 🔴 |
| 3 | **Redis inexistente** na stack | não há Deployment/Service de Redis em `deploy/` | Sem estado compartilhado: cache, sessão, rate limit e resumable streams ficam locais ao pod. | 🔴 |
| 4 | `replicas: 1` em tudo (chat, LiteLLM, Mongo, Meili, PGVector, RAG) | `reference/eks/*`, `deploy/eks-acme/*` | Zero HA. Qualquer eviction = indisponibilidade. | 🔴 |
| 5 | `terminationGracePeriodSeconds: 30` | chat e Acme | Streams de vários minutos são cortados no meio em qualquer rollout/scale-down. | 🟠 |
| 6 | MongoDB: `limits 500m / 512Mi`, PVC de **2 Gi**, réplica única, **sem autenticação** | `reference/eks/databases.yaml` | Não sobrevive a 100 usuários reais. A ausência de auth já está sinalizada em comentário no manifest (M3). | 🔴 |
| 7 | MeiliSearch: `limits 500m / 512Mi`, PVC 1 Gi | `reference/eks/databases.yaml` | O sync carrega Mongo + índice em memória → OOMKill garantido em base grande. | 🟠 |
| 8 | Chat com `requests 250m/512Mi`, `limits 1 CPU / 2 Gi`, **sem `NODE_OPTIONS`** | ambos os chats | Heap do Node no default; sob carga o pod bate no limit e é morto antes do GC agir. | 🟠 |

### 2.2 Envs de produção documentados que **não** estão nos manifests

Nenhum destes aparece em `deploy/` (podem existir no Secret `aihub-env`, que não é versionado —
**verificar antes de assumir**):

`USE_REDIS` · `REDIS_URI` · `MEILI_NO_SYNC` · `MONGO_AUTO_INDEX` · `MONGO_MAX_POOL_SIZE` ·
`MONGO_MAX_IDLE_TIME_MS` · `NODE_OPTIONS` / `NODE_MAX_OLD_SPACE_SIZE` · `TRUST_PROXY` ·
`NO_INDEX` · `CONSOLE_JSON` · `LIMIT_MESSAGE_USER`

### 2.3 LiteLLM — o que falta no `config.yaml`

`[NOSSO]` O `general_settings` atual tem exatamente **uma** chave (`master_key`) e o
`litellm_settings` tem **uma** (`drop_params`). Faltam todos os itens da checklist de produção:

| Faltando | Impacto |
|----------|---------|
| `LITELLM_SALT_KEY` fixo | 🔴 **Crítico.** É a chave que cifra credenciais no banco. Se hoje não estiver fixada no Secret e for gerada a cada start, as credenciais salvas viram lixo em qualquer restart. **Verificar isto primeiro, antes de qualquer outra coisa.** |
| `request_timeout: 600` | Default é 6000 s — uma requisição travada segura worker por 100 minutos. |
| `proxy_batch_write_at: 60` | Cada request escreve no Postgres individualmente. Piora com carga. |
| `database_connection_pool_limit: 10` | Sem teto explícito, escalar pods estoura conexões do Postgres. |
| `json_logs: true`, `LITELLM_LOG=ERROR`, `LITELLM_MODE=PRODUCTION` | Logs verbosos custam CPU e poluem o CloudWatch. |
| `--num_workers 1` + `--max_requests_before_restart` | Vazamento gradual de memória é reconhecido pela doc. |
| Redis (`redis_host`/`port`/`password`) | Ver seção 6 — **quebra silenciosamente o rate limit por tenant** ao escalar. |
| readiness em `/health/readiness` | `[NOSSO]` hoje readiness **e** liveness apontam para `/health/liveliness`. |

**Ponto positivo `[NOSSO]`:** todos os modelos Claude já usam
`cache_control_injection_points` — prompt caching ativo. Isso vale muito mais do que parece
na conta de quota (seção 5.3). Manter.

---

## 3. Sizing por camada

`[HEUR]` Alvo por cenário. A coluna "hoje" é `[NOSSO]`:

| Componente | Hoje | 100 users | 1.000 users | 2.000 users |
|------------|------|-----------|-------------|-------------|
| LibreChat | 1 pod · 250m/512Mi (limit 1/2Gi) | 2 pods × 1 vCPU / 2 Gi | 3 pods × 2 vCPU / 4 Gi | 4-6 pods × 2 vCPU / 8 Gi |
| `NODE_OPTIONS` | *(ausente)* | default | `--max-old-space-size=3072` | `--max-old-space-size=6144` |
| LiteLLM | 1 pod · 250m/512Mi (limit 1/2Gi) | 2 pods × 1 vCPU / 4 Gi | 2-3 pods | 3-4 pods + HPA |
| MongoDB | 50m/256Mi · PVC 2 Gi · sem auth | 2 vCPU / 8 GB | 4 vCPU / 16 GB | 8 vCPU / 32 GB, IOPS provisionado |
| Redis | **inexistente** | opcional (só HA) | **obrigatório** | **obrigatório**, multi-AZ |
| Postgres (LiteLLM) | ver `litellm-postgres.yaml` | 2 vCPU / 8 GB | 2 vCPU / 8 GB | 4 vCPU / 16 GB |
| MeiliSearch | 50m/256Mi · PVC 1 Gi | 1 vCPU / 2 Gi | 2 vCPU / 4 Gi | 2 vCPU / 8 Gi **ou desligado** |
| PGVector (RAG) | 50m/256Mi · PVC 2 Gi | 2 vCPU / 4 Gi | 2 vCPU / 8 Gi | 4 vCPU / 16 Gi |

Nos dois pods do cenário de 100 usuários você **não está comprando capacidade, está comprando HA** —
mesmo raciocínio da camada LiteLLM nos três cenários. O `requests` importa mais que o `limits`
para o scheduler: hoje os `requests` de 250m/512Mi fazem o pod ser agendado como se fosse
irrelevante e depois competir por CPU sob carga.

⚠️ `[NOSSO]` O cluster **já não tem CPU sobrando** — o comentário no `litellm-aihub.yaml`
registra que o `Recreate` foi adotado justamente porque não havia CPU para 2 réplicas simultâneas
durante o RollingUpdate. Qualquer plano de escala começa por **capacidade do nodegroup
`managed-ng-ai-hub3`**, não por manifest.

---

## 4. LibreChat — tuning documentado

### 4.1 Redis deixa de ser opcional a partir de 2 réplicas

`[DOC]` O Redis é *required for horizontal scaling*. Com múltiplas instâncias atrás de um load
balancer, ele garante estado consistente. Ele faz quatro trabalhos distintos:

| Função | O que quebra sem ele |
|--------|---------------------|
| Cache (config, roles, sessão, contadores de rate limit) | Cada pod cacheia sozinho; o usuário vê comportamento inconsistente conforme o pod que atende |
| **Resumable streams** (Redis Streams + Pub/Sub) | Geração iniciada em um pod não continua em outro → todo `rollout` derruba resposta em andamento |
| Coordenação entre instâncias | N pods tentam rodar o sync do MeiliSearch ao mesmo tempo (ver 4.3) |
| Sessão fora do processo | Exige sticky session no ALB, e a sessão morre quando o pod recicla |

Elimina a necessidade de sticky session no Gateway/ALB.

**Correção ao texto de referência:** a afirmação de que a doc classifica o suporte a Redis como
*experimental* **não foi confirmada** na documentação atual (v0.8.x) — a página de Redis o trata
como requisito de escala horizontal. Ainda assim, **validar em staging antes de produção** continua
sendo a postura certa: há bug aberto de SSE truncado com `USE_REDIS_STREAMS=true` quando o
subscriber conecta tarde ([issue #11702](https://github.com/danny-avila/LibreChat/issues/11702)).

Variáveis relevantes `[DOC]`:

```bash
USE_REDIS=true
REDIS_URI=rediss://<endpoint>:6379          # erro no boot se USE_REDIS sem REDIS_URI
REDIS_USERNAME=... / REDIS_PASSWORD=...     # sobrescrevem credenciais da URI
REDIS_CA=/path/ca.pem                       # TLS
REDIS_USE_ALTERNATIVE_DNS_LOOKUP=true       # OBRIGATÓRIO p/ ElastiCache com TLS
REDIS_KEY_PREFIX=aihub-prod-v1              # isola deploys (não coexiste com REDIS_KEY_PREFIX_VAR)
REDIS_CLUSTER_SAFE_DELETE=true              # evita CROSSSLOT em serviço gerenciado
USE_REDIS_STREAMS=true                      # implícito com USE_REDIS=true
REDIS_PING_INTERVAL=0                       # default; só mudar se houver timeout de conexão
FORCED_IN_MEMORY_CACHE_NAMESPACES=ROLES     # valores inválidos QUEBRAM o boot
```

> Nota multi-tenant: `REDIS_KEY_PREFIX` distinto por tenant (AiHub / Acme / futuras
> subsidiárias) é obrigatório se compartilharmos uma instância ElastiCache.

### 4.2 Tuning de produção

```bash
MONGO_AUTO_INDEX=false        # não criar índices no startup (pico de I/O a cada pod que sobe)
MONGO_AUTO_CREATE=false
MONGO_MAX_POOL_SIZE=<ajustar ao nº de pods>
MONGO_MIN_POOL_SIZE / MONGO_MAX_IDLE_TIME_MS / MONGO_WAIT_QUEUE_TIMEOUT_MS
NODE_OPTIONS="--max-old-space-size=6144"
TRUST_PROXY=1                 # default já é 1; explicitar por estarmos atrás de Gateway API
NO_INDEX=true
CONSOLE_JSON=true             # logs JSON p/ CloudWatch
LOG_TO_FILE=false             # hoje montamos um emptyDir em /app/logs — reavaliar
DEBUG_LOGGING=false
```

**Nota sobre heap:** o LibreChat documenta `NODE_MAX_OLD_SPACE_SIZE` como variável de runtime
("heap memory limit in MB"), então a afirmação de que ela seria *apenas* build arg não se sustenta
na doc atual. `NODE_OPTIONS` continua sendo o caminho mais garantido por agir no processo Node
diretamente. Usar `NODE_OPTIONS` e, sempre, **abaixo do `limits.memory` do pod** (heap 6144 exige
limit ≥ 8 Gi, nunca 8 Gi cheios).

**Rate limiting no app** `[DOC]` — hoje nos apoiamos só em `LOGIN_MAX`:

```bash
LIMIT_CONCURRENT_MESSAGES=true / CONCURRENT_MESSAGE_MAX=2   # default
LIMIT_MESSAGE_IP=true / MESSAGE_IP_MAX=40 / MESSAGE_IP_WINDOW=1
LIMIT_MESSAGE_USER=true / MESSAGE_USER_MAX=40 / MESSAGE_USER_WINDOW=1   # default false — LIGAR
```

`LIMIT_MESSAGE_USER` é o freio que protege a quota Bedrock de um único usuário abusivo. Só é
confiável de verdade **com Redis** (senão o contador é por pod e o limite efetivo é `N × max`).

### 4.3 MeiliSearch é a mina terrestre

`[DOC]` O sync do índice **carrega todas as mensagens e conversas do MongoDB e o índice do
MeiliSearch em memória**, e dispara no startup do servidor sempre que `MEILI_NO_SYNC` for `false`.
Há relato de crash por heap out em base de alto volume mesmo com `--max-old-space-size=12288` e
16 GB. Com múltiplas instâncias, **várias podem tentar sincronizar ao mesmo tempo**, compondo o
problema.

Mitigação documentada, em ordem:

1. `MEILI_NO_SYNC=true` em **todas** as réplicas exceto uma — é a recomendação explícita da doc
   para node cluster / multi-node.
2. `SEARCH=false` — desliga a busca full-text por completo. Elimina um serviço, ~400-500 MB
   ociosos por ambiente e o maior vetor de OOM da stack.
3. Isolar o MeiliSearch em nó dedicado com limite rígido de memória.

⚠️ **Não confiar em `MEILI_MAX_INDEXING_MEMORY` como mitigação.** Existem múltiplas issues abertas
no próprio MeiliSearch de que o parâmetro **é ignorado** (issues
[#6112](https://github.com/meilisearch/meilisearch/issues/6112),
[#3725](https://github.com/meilisearch/meilisearch/issues/3725),
[#4393](https://github.com/meilisearch/meilisearch/issues/4393)) — o processo usa a memória
disponível e é OOMKilled do mesmo jeito. A flag experimental
`--experimental-reduce-indexing-memory-usage` existe, mas é experimental.

**Recomendação:** medir uso real de busca antes de decidir. `[MEDIR]` Instrumentar quantos usuários
usam o campo de busca em 30 dias. Na maioria dos deploys, ninguém usa — e aí `SEARCH=false` é ganho
líquido.

**Esclarecimento importante:** MeiliSearch **não tem relação com RAG**. Busca lexical no histórico
= MeiliSearch; embedding de documento = PGVector via `app-rag`. Desligar `SEARCH` **não afeta**
upload de documento, RAG ou agentes.

### 4.4 Memory agent dobra a chamada ao modelo

`[DOC]` Com memória de usuário habilitada, o agente de memória roda **a cada requisição de chat**,
concorrente com a resposta principal. Isso significa **2× chamadas ao Bedrock por mensagem** —
entra direto na conta de TPM (seção 5) e de custo. Se a feature for ligada, refazer a conta de
quota com fator 2 e considerar apontar o memory agent para um modelo barato (`nova-2-lite`,
`claude-haiku-4-5`) via `librechat.yaml`.

### 4.5 Arquivos: sair do PVC

O item nº 1 da seção 2.1 é resolvido saindo do `ReadWriteOnce`. Duas rotas:

| Rota | Prós | Contras |
|------|------|---------|
| **`fileStrategy: s3` + CloudFront** (recomendada) | Tira o egress de imagem/arquivo do pod; escala infinita; sem estado no pod | Exige bucket, IRSA e distribuição CloudFront |
| EFS com `ReadWriteMany` | Mudança mínima nos manifests | Latência de NFS, custo por I/O, mantém o estado no cluster |

`[NOSSO]` Hoje o `chat-deployment.yaml` monta **dois** volumes de arquivo
(`/app/client/public/images` e `/app/uploads`) e o Acme monta um (`/app/uploads`). Ambos
precisam migrar juntos.

---

## 5. O teto real: quota Bedrock

Este cálculo decide se 2.000 usuários funcionam — e **independe de pod**.

### 5.1 Como a quota é realmente consumida `[DOC]`

⚠️ **Correção relevante ao texto de referência.** Não é "input + output contra uma única quota".
Existe **burndown rate** e ele é agressivo nos modelos que mais usamos:

| Modelo | Burndown do token de saída |
|--------|---------------------------|
| Anthropic Claude **4.8** | **15×** |
| Anthropic Claude **Sonnet 5** / **Opus 5** | **10×** |
| Anthropic Claude 4.7 e anteriores | 5× |
| Demais modelos (Nova, Llama, Mistral, DeepSeek…) | 1:1 |

Fórmulas exatas:

```
Reserva no INÍCIO da requisição:  input_tokens + max_tokens          ← throttle acontece AQUI
Consumo FINAL:                    InputTokenCount
                                + CacheWriteInputTokens
                                + (OutputTokenCount × burndown)
CacheReadInputTokens:             NÃO conta para a quota
```

O excedente da reserva é devolvido ao final. Mas o **throttling acontece na reserva**, não no
consumo final.

### 5.2 Recalculando nosso cenário

Premissas: 600 DAU · 8 mensagens/dia · ~3.000 input + ~700 output por mensagem.

| Modelo dominante | Quota por msg | Quota/dia | Pico horário (20%) | Burst de minuto (2-3×) |
|------------------|--------------|-----------|-------------------|------------------------|
| Sonnet 5 (10×) | 3.000 + 7.000 = **10.000** | 48 M | ~160k TPM | **320k – 480k TPM** |
| Claude 4.8 (15×) | 3.000 + 10.500 = **13.500** | 65 M | ~216k TPM | **430k – 650k TPM** |
| Nova 2 Lite (1:1) | 3.700 | 17,8 M | ~59k TPM | 120k – 180k TPM |

A estimativa original de "~64k TPM no pico" subestima o cenário real em **3 a 7×**, dependendo do
modelo. Faturamento continua sendo 3.700 tokens/msg — a quota é que é 10-15k.

**O número que realmente estoura o teto** é a reserva concorrente:

```
reserva_instantânea ≈ streams_em_voo × (input + max_tokens)
60 streams × (3.000 + 4.096) ≈ 426.000 tokens reservados ao mesmo tempo
```

Ou seja: **a concorrência × `max_tokens` derruba a quota antes do volume diário chegar perto.**

🔗 Isso conecta diretamente com o bug conhecido de truncamento em ~4k tokens (nem o app nem o
LiteLLM enviam `max_tokens`, e o default do Bedrock/Anthropic corta respostas longas). **Cuidado ao
corrigi-lo:** subir `max_tokens` para 16k ou 32k multiplica a reserva por 4-8× e passa a throttlar
requisições que hoje passam. O caminho certo é `max_tokens` **calibrado** (≈ P95 do tamanho real de
resposta, não o máximo do modelo) — a própria doc da AWS trata isso como otimização de quota.

### 5.3 Prompt caching já está do nosso lado `[NOSSO]`

`CacheReadInputTokens` **não conta para a quota**. Todos os modelos Claude do nosso
`litellm-aihub.yaml` já têm `cache_control_injection_points` no `system`. Em conversas longas —
o caso comum — isso remove a maior parte do input da conta de TPM *e* de custo. É a otimização de
maior retorno já implantada; **não remover**.

### 5.4 Três ações concretas

1. **CRIS / Global CRIS.** `[DOC]` Cross-region inference dá até **2× o limite alocado em região**
   e resiliência em pico. O Global CRIS roteia por 20+ regiões e custa menos que os perfis
   regionais. `[NOSSO]` já usamos perfis `us.anthropic.*` (regional CRIS US). Migrar para
   `global.*` onde a soberania de dado do cliente permitir — para o Grupo SS/Acme isso precisa de
   validação jurídica antes.
2. **Dashboard de quota.** A AWS publica um sample que provisiona um dashboard CloudWatch com uso
   TPM/RPM real contra o limite, com **agregação de application inference profiles que compartilham
   quota com um system profile** — exatamente o nosso caso (13 profiles `aihub-*`). Desde 2026-03 o
   Bedrock também expõe observabilidade nativa de TTFT e consumo de quota.
   → https://github.com/aws-samples/sample-quota-dashboard-for-amazon-bedrock
3. **Limite por tenant no LiteLLM.** Virtual key por subsidiária com `tpm_limit` / `rpm_limit`.
   Sem isso, um pico do TNB consome a quota da Tenante. **Este é o controle que protege o SLA
   contratual — não o HPA.**

---

## 6. LiteLLM — tuning documentado

### 6.1 Worker strategy `[DOC]`

**Um worker Uvicorn por pod**, escalando horizontalmente (mais pods), nunca verticalmente (mais
workers por pod). Um processo por pod mantém latência previsível, permite ao HPA usar os thresholds
corretamente e torna rolling restarts indolores.

```yaml
args: ["--config", "/app/config.yaml", "--port", "4000",
       "--num_workers", "1",
       "--max_requests_before_restart", "10000"]
resources:
  requests: { cpu: "1", memory: "4Gi" }   # 1 × num_workers, 4Gi × num_workers
  limits:   { cpu: "1", memory: "4Gi" }
```

`[DOC]` A documentação reconhece **crescimento gradual de memória sob carga sustentada** e oferece
`--max_requests_before_restart` para reciclar o worker. Existe também
`--max_requests_before_restart_jitter`, para que as réplicas não reciclem em lockstep e derrubem
capacidade de uma vez. Configurar **desde já**.

HPA:

```yaml
targetCPUUtilizationPercentage: 60
targetMemoryUtilizationPercentage: 80
```

### 6.2 Config base de produção

```yaml
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
  proxy_batch_write_at: 60
  database_connection_pool_limit: 10
  allow_requests_on_db_unavailable: True   # só em VPC fechada — é o nosso caso
  disable_error_logs: True
litellm_settings:
  request_timeout: 600        # default de fábrica é 6000 s
  set_verbose: False
  json_logs: true
  drop_params: true           # [NOSSO] já temos — manter
  cache_params:
    type: redis
    host: os.environ/REDIS_HOST
    port: os.environ/REDIS_PORT
    password: os.environ/REDIS_PASSWORD
```

Env:

```bash
LITELLM_MODE=PRODUCTION        # desliga o load_dotenv() automático
LITELLM_LOG=ERROR
LITELLM_SALT_KEY=<fixo>        # NUNCA rotacionar depois de cadastrar credenciais
DISABLE_SCHEMA_UPDATE=true     # nos pods de runtime; migração via job PreSync
```

### 6.3 Redis: `host`/`port`/`password`, nunca `redis_url` `[DOC]`

Usar campos separados. `redis_url` é medido como **~80 RPS mais lento** e a causa segue sob
investigação upstream. Redis **7.0+** é o mínimo.

**Consequência direta no nosso modelo multi-tenant:** sem Redis, cada pod do LiteLLM conta TPM/RPM
**localmente**. Se definirmos 100k TPM para a Tenante e rodarmos 4 pods, o limite efetivo vira
**400k TPM** — o controle de quota por subsidiária que achamos ter simplesmente não existe. Com
Redis o contador é atômico e compartilhado. Bônus documentado: **60-80% menos carga no banco**.

### 6.4 Matemática de conexões

```
total_conexões = database_connection_pool_limit × workers × instâncias
```

Dimensionar por `MAX_DB_CONNECTIONS / (instâncias × workers)`. Exemplo: 3 instâncias × 4 workers ×
10 = 120 conexões — suficiente para estourar um Postgres pequeno. Acima de 5k RPS, considerar read
replicas (irrelevante para nós). Acima de 1.000 req/s, ligar `use_redis_transaction_buffer: true`.

### 6.5 Roteamento

`[DOC]` Manter o default **`simple-shuffle`**. Roteamento *usage-based* **não é recomendado** para
produção por impacto de performance — contraintuitivo, mas é a recomendação explícita.

### 6.6 Deploy hitless no EKS

Relevante porque nossos requests duram minutos:

```yaml
strategy:
  type: RollingUpdate
  rollingUpdate: { maxUnavailable: 0, maxSurge: 1 }
terminationGracePeriodSeconds: 620        # > request_timeout de 600
readinessProbe:
  httpGet: { path: /health/readiness, port: 4000 }
livenessProbe:
  httpGet: { path: /health/liveliness, port: 4000 }
lifecycle:
  preStop: { exec: { command: ["sh","-c","sleep 5"] } }
```

`[NOSSO]` Hoje readiness e liveness apontam ambos para `/health/liveliness`, a estratégia é
`Recreate` e o grace period é o default de 30 s. Os três precisam mudar juntos — e o `maxSurge: 1`
exige a capacidade de CPU discutida na seção 3.

---

## 7. Redis e MeiliSearch — resumo de papéis

Distinção que costuma confundir e que define prioridade de investimento:

| | MeiliSearch | Redis |
|---|---|---|
| Natureza | **Feature opcional** | **Infraestrutura obrigatória acima de 1 pod** |
| Serve para | Busca full-text no histórico de conversas | Cache, sessão, rate limit, resumable streams, coordenação |
| Tem a ver com RAG? | **Não** — RAG é PGVector via `app-rag` | Não |
| Custo parado | ~400-500 MB por ambiente | baixo |
| Risco | Maior vetor de OOM da stack | Bug aberto de SSE truncado — validar em staging |
| Se desligar | Some o campo de busca. RAG, upload e agentes seguem normais | **Não dá para desligar** com ≥2 réplicas |

Instâncias Redis: o LibreChat e o LiteLLM podem compartilhar um ElastiCache com *logical databases*
distintos, mas o perfil de carga é diferente e **não se quer que um flush de cache do LibreChat zere
os contadores de quota do LiteLLM**. Recomendação: **instâncias separadas**, ou no mínimo
`REDIS_KEY_PREFIX` distinto e disciplina rígida de operação.

---

## 8. Plano de validação (load test)

Nada acima vale mais que a medição. Ordem sugerida:

### Fase 1 — isolar o gateway
`[DOC]` A doc do LiteLLM traz tutorial de load test com **Locust** e disponibiliza uma instância
mantida por eles + o `locustfile` usado nos benchmarks. Apontar primeiro para o
**`fake-openai-endpoint`** para separar gateway de provider. Referência de calibração: 1.000 usuários
Locust com ramp-up de 500.

### Fase 2 — Bedrock real
Apontar para o Bedrock com **retry adaptativo** no cliente e monitorar CloudWatch durante o teste.
20 threads concorrentes já revelam se a quota bate com a carga esperada. Registrar em qual
concorrência aparece o primeiro `ThrottlingException`.

### Fase 3 — as duas medições que só nós podemos fazer `[MEDIR]`

| Métrica | Por que | Como |
|---------|---------|------|
| **Event loop lag do pod LibreChat sob 200 SSE abertos** | Não está documentado em lugar nenhum. É o teto real de streams por pod. | `MEM_DIAG=1` (heap/RSS a cada 60 s) + `perf_hooks.monitorEventLoopDelay` exposto em métrica |
| **Memória do MeiliSearch durante resync com o volume real** | Define se `SEARCH` fica ligado ou não | Restaurar dump de produção em staging e disparar o sync com o limite de memória alvo |

Métricas mínimas a instrumentar antes do primeiro teste: event loop lag, RSS/heap por pod,
`ThrottlingException` por modelo, TTFT, duração de stream P50/P95, conexões abertas no Mongo,
conexões no Postgres do LiteLLM.

`[NOSSO]` Artefatos de load test já iniciados em `scripts/load-test/` — consolidar ali.

---

## 9. Ordem de execução sugerida

Sequenciada por dependência, não por esforço. Cada onda é pré-requisito da seguinte.

### Onda 0 — verificações imediatas (minutos, sem risco)
- [ ] **`LITELLM_SALT_KEY` está fixa no Secret `litellm-aihub-secrets`?** Se não estiver, é um
      incidente latente, não um item de tuning.
- [ ] Conferir quais envs da seção 2.2 já existem no Secret `aihub-env`.
- [ ] Ler a quota TPM/RPM real por modelo no Service Quotas de `us-east-1`.

### Onda 1 — destravar escala horizontal
- [ ] Migrar arquivos para `fileStrategy: s3` (+ CloudFront). **Bloqueia todo o resto.**
- [ ] Subir ElastiCache Redis 7+ (`USE_REDIS`, `REDIS_KEY_PREFIX` por tenant,
      `REDIS_USE_ALTERNATIVE_DNS_LOOKUP=true` para TLS).
- [ ] `MEILI_NO_SYNC=true` em todas as réplicas menos uma — **antes** de subir a segunda réplica.
- [ ] Capacidade no nodegroup `managed-ng-ai-hub3`.
- [ ] `Recreate` → `RollingUpdate` + `terminationGracePeriodSeconds` compatível com stream longo.

### Onda 2 — resiliência dos dados
- [ ] MongoDB: autenticação (já mapeada em comentário no manifest), replica set, PVC dimensionado,
      IOPS, `MONGO_AUTO_INDEX=false`.
- [ ] Postgres do LiteLLM: sizing + `database_connection_pool_limit`.
- [ ] Decisão sobre `SEARCH` (medir uso antes).

### Onda 3 — LiteLLM produção
- [ ] `config.yaml` completo (seção 6.2) + envs de produção.
- [ ] `--num_workers 1`, `--max_requests_before_restart` (+ jitter), readiness em
      `/health/readiness`.
- [ ] Redis via `host`/`port`/`password`.
- [ ] Virtual key com `tpm_limit`/`rpm_limit` **por tenant**.
- [ ] HPA 60% CPU / 80% memória.

### Onda 4 — quota e observabilidade
- [ ] Dashboard de quota Bedrock (sample AWS) com agregação de application inference profiles.
- [ ] Avaliar Global CRIS (com validação de soberania de dado por cliente).
- [ ] Calibrar `max_tokens` pelo P95 real — **e só então** corrigir o truncamento em 4k.
- [ ] `LIMIT_MESSAGE_USER=true` com valores calibrados.

### Onda 5 — load test
- [ ] Fases 1 a 3 da seção 8. Reajustar todo o sizing com os números reais.

---

## 10. Riscos em aberto

| Risco | Probabilidade | Impacto | Mitigação |
|-------|--------------|---------|-----------|
| Contrato ser de usuários **simultâneos**, não base cadastrada | média | 🔴 Sizing inteiro muda de ordem de grandeza | Confirmar premissa antes de qualquer compra de capacidade |
| `LITELLM_SALT_KEY` não fixa | ? | 🔴 Perda de credenciais cifradas em restart | Onda 0 |
| Resumable streams com bug de SSE truncado | conhecida | 🟠 Resposta cortada para o usuário | Validar em staging; issue #11702 |
| `MEILI_MAX_INDEXING_MEMORY` ignorado pelo próprio MeiliSearch | alta (issues abertas) | 🟠 OOMKill mesmo com limite configurado | Não depender dele; `SEARCH=false` ou nó dedicado |
| Memory agent dobrando chamadas ao Bedrock | se a feature for ligada | 🟠 2× TPM e 2× custo | Modelo barato para o memory agent; refazer conta de quota |
| Global CRIS vs. soberania de dado (Grupo SS) | média | 🟠 Pode inviabilizar o 2× de quota | Validação jurídica antes da migração de profile |
| Cluster sem CPU para RollingUpdate | **atual** | 🔴 Bloqueia HA | Capacidade de nodegroup na Onda 1 |

---

## Fontes

**LibreChat**
- [Redis | LibreChat](https://www.librechat.ai/docs/configuration/redis)
- [Resumable Streams | LibreChat](https://www.librechat.ai/docs/features/resumable_streams)
- [Environment Variables | LibreChat](https://www.librechat.ai/docs/configuration/dotenv)
- [Meilisearch | LibreChat](https://www.librechat.ai/docs/configuration/meilisearch)
- [Discussion #3687 — heap out no sync do Meilisearch com alto volume](https://github.com/danny-avila/LibreChat/discussions/3687)
- [Issue #6740 — melhorar o processo de indexação do MeiliSearch](https://github.com/danny-avila/LibreChat/issues/6740)
- [Discussion #5629 — desacoplar o sync do startup](https://github.com/danny-avila/LibreChat/discussions/5629)
- [Issue #11702 — SSE truncado com USE_REDIS_STREAMS](https://github.com/danny-avila/LibreChat/issues/11702)

**MeiliSearch**
- [Issue #6112 — MEILI_MAX_INDEXING_MEMORY é ignorado](https://github.com/meilisearch/meilisearch/issues/6112)
- [Issue #3725 — não respeita --max-indexing-memory](https://github.com/meilisearch/meilisearch/issues/3725)
- [Issue #4393 — engine não respeita o uso máximo de memória de indexação](https://github.com/meilisearch/meilisearch/issues/4393)
- [RAM e multi-threading na performance de indexação](https://www.meilisearch.com/docs/resources/self_hosting/performance/ram_multithreading)

**LiteLLM**
- [Production Best Practices](https://docs.litellm.ai/docs/proxy/prod)
- [Benchmarks](https://docs.litellm.ai/docs/benchmarks)

**AWS Bedrock**
- [How tokens are counted (burndown rates)](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-token-burndown.html)
- [Quotas for the bedrock-runtime endpoint](https://docs.aws.amazon.com/bedrock/latest/userguide/quotas-runtime.html)
- [Increase throughput with cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html)
- [Global cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html)
- [sample-quota-dashboard-for-amazon-bedrock](https://github.com/aws-samples/sample-quota-dashboard-for-amazon-bedrock)
- [Bedrock observability de TTFT e consumo de quota (mar/2026)](https://aws.amazon.com/about-aws/whats-new/2026/03/amazon-bedrock-observability-ttft-quota/)
- [Bedrock Advanced Operations Playbook](https://repost.aws/articles/ARD6jc9NNrQQ-FAvEpBOWiwA/amazon-bedrock-advanced-operations-playbook-optimizing-performance-cost-and-availability)
