# Geração de Imagem no AiHub (via LiteLLM)

> Histórico e configuração da feature de geração de imagem no chat.
> Validado em **produção** em 2026-06-28 (cluster `eksc-aihub-prod`).

## TL;DR

A geração de imagem no AiHub (LibreChat) é uma **ferramenta (tool)**, não uma
capacidade do modelo de chat. O modelo de chat apenas **chama** a tool e embute
o resultado; quem gera a imagem é o backend configurado.

Setup que funciona: tool **`image_gen_oai`** ("OpenAI Image Tools") apontando para
o **gateway LiteLLM**, que roteia para um modelo de imagem do Gemini.

```
Agent (modelo de chat)  →  tool image_gen_oai  →  LiteLLM (/v1/images/generations)  →  gemini-3.1-flash-image-preview
```

---

## Como funciona (modelo mental)

- O modelo de chat (Claude, Gemini, GPT…) **não desenha**. Ele faz *tool calling*
  para uma ferramenta de imagem e insere a imagem retornada na resposta.
- A configuração do backend de imagem é **global e feita uma única vez** — serve
  **todos** os agents e modelos de chat. Não se configura por modelo.
- **Qualquer** modelo de chat com suporte a tool/function calling pode gerar imagem,
  desde que:
  1. esteja dentro de um **Agent** com a tool de imagem **habilitada**, e
  2. o modelo suporte tool calling (Claude, Gemini, GPT — todos suportam).
- **Chat puro (sem Agent/tool) não gera imagem.**
- O modelo de imagem usado é **fixo** pela env `IMAGE_GEN_OAI_MODEL` (não há seletor
  por conversa).

---

## Configuração final

### 1. Backend de chat (Deployment `aihub`)

> ⚠️ Estas envs **não estão versionadas** no repositório. O CI
> ([build-deploy-eks.yml](../../.github/workflows/build-deploy-eks.yml)) só faz
> `kubectl set image` — não gerencia env. Por isso foram aplicadas direto no
> Deployment vivo via `kubectl set env` (sobrevive aos deploys do CI, que só trocam
> a imagem).

```bash
export KUBECONFIG=./aihub.yaml   # kubeconfig Rancher (gitignored)

kubectl -n aihub set env deploy/aihub \
  IMAGE_GEN_OAI_BASEURL='http://litellm.aihub-aihub.svc.cluster.local:4000/v1' \
  IMAGE_GEN_OAI_API_KEY='<LITELLM_MASTER_KEY sk-...>' \
  IMAGE_GEN_OAI_MODEL='gemini-3.1-flash-image-preview'
```

- **O `/v1` no BASEURL é obrigatório.** O tool passa a URL por `extractBaseURL`
  ([packages/api/src/utils/url.ts](../../packages/api/src/utils/url.ts)): se a URL
  **não contém `/v1`**, ela é usada crua e o SDK chamaria `…:4000/images/generations`
  (sem `/v1`), que o LiteLLM não roteia.
- A `IMAGE_GEN_OAI_API_KEY` é a `LITELLM_MASTER_KEY` (chave do gateway, formato `sk-...`).

### 2. Gateway LiteLLM (ns `aihub-aihub`, ConfigMap `litellm-config`)

Precisa de `drop_params: true`, senão dá `400 UnsupportedParamsError` (o tool envia
o param `quality` da API OpenAI, que o modelo Gemini via Vertex AI não aceita):

```yaml
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
  database_url: os.environ/DATABASE_URL
  store_model_in_db: true
litellm_settings:
  drop_params: true   # <-- adicionado: descarta params não suportados (ex.: quality)
```

Após editar o ConfigMap, é preciso reiniciar o LiteLLM para carregar a config.

### 3. Na UI (por Agent)

- Habilitar a tool **"OpenAI Image Tools"** (`image_gen_oai`) no Agent.
- **Não** usar "Gemini Image Tools" (`gemini_image_gen`) — esse vai **direto na API
  do Google** (ignora o gateway LiteLLM) e exige `GEMINI_API_KEY`/`GOOGLE_KEY` ou
  service account em `/app/api/data/auth.json`.

---

## Histórico de troubleshooting (o caminho até funcionar)

1. **Sintoma inicial:** "o LibreChat só gera imagem com OpenAI, não com Gemini."
   - Causa: as envs de imagem estavam no `.env` do **admin** (app que não roda os
     tools), e não no backend de chat. E usavam `IMAGE_GEN_OAI_MODEL` com o valor de
     uma chave (erro de entendimento — a chave era do Gemini).

2. **Tentativa via tool nativo do Gemini** (`gemini_image_gen`) → imagem quebrada.
   - Log: `[GeminiImageGen] Failed to initialize client: requires GEMINI_API_KEY or
     GOOGLE_KEY ... Service account file not found at /app/api/data/auth.json`.
   - Conclusão: o tool nativo não passa pelo LiteLLM; exige credencial Google direta.

3. **Troca para `image_gen_oai`** (via LiteLLM) → erro 400.
   - Log: `[image_gen_oai] 400 litellm.UnsupportedParamsError: Setting 'quality' is
     not supported by vertex_ai, gemini-3.1-flash-image-preview. To drop it ... set
     litellm.drop_params = True`.

4. **Correção:** `drop_params: true` no LiteLLM + restart → ✅ imagem gerada.

### Nota operacional — restart do LiteLLM e ResourceQuota

O namespace `aihub-aihub` tem `ResourceQuota aihub-quota` (8Gi de memória,
~7Gi em uso). O rollout padrão usa *surge* (cria o pod novo antes de matar o antigo),
mas o pod novo precisa de 1.5Gi e só há ~1Gi livre → `FailedCreate: exceeded quota`.

Para reiniciar o LiteLLM, duas opções:
- **Scale 0→1** (recreate): `kubectl -n aihub-aihub scale deploy/litellm --replicas=0`
  e depois `--replicas=1`. Libera os 1.5Gi do pod antigo. Causa **~10–30s de downtime**
  do gateway.
- **Subir a quota** temporariamente (8Gi → 10Gi) para o surge caber (zero downtime),
  e restaurar depois.

---

## Como evoluir

- **Trocar o modelo de imagem:** alterar `IMAGE_GEN_OAI_MODEL` (apontar para outro
  modelo que o LiteLLM exponha: DALL-E, Flux, SDXL, etc.).
- **Oferecer vários modelos de imagem ao usuário:** habilitar outras tools
  (`dalle`, `flux`, `stable-diffusion`, `gemini_image_gen`), cada uma com sua config.
  Para uso normal, uma só já cobre tudo.
