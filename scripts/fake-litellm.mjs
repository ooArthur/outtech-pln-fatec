#!/usr/bin/env node
/**
 * LiteLLM falsa, só o `/model/info`, para testar localmente no navegador.
 *
 * Por que precisa existir: a faixa de custo, o modal de detalhes e a detecção de
 * `modelId`/spec órfã leem TODOS de `GET /model/info` na LiteLLM. Sem um gateway
 * respondendo, `fetchCatalogSnapshot` devolve `null`, que significa "não verificado" —
 * e aí não dá para distinguir "a feature está quebrada" de "não havia o que verificar".
 *
 * Uso:
 *   node scripts/fake-litellm.mjs                 # porta 4444
 *   PORT=5555 node scripts/fake-litellm.mjs
 *
 * No `.env` do chat:
 *   LITELLM_ADMIN_API_BASE=http://localhost:4444
 *   LITELLM_ADMIN_KEY=sk-fake
 *
 * Cenários, via query string em qualquer request:
 *   /model/info                → catálogo completo das 2 empresas de teste, mais 1 sem dono
 *   /model/info?scenario=empty → 200 com catálogo vazio (= "não verificado")
 *   /model/info?scenario=401   → credencial insuficiente
 *   /model/info?scenario=500   → gateway com erro
 *   /model/info?scenario=nopricing → catálogo sem preço nenhum (badge deve sumir)
 *   /model/info?scenario=flat  → todos com o mesmo preço (semáforo não deve aparecer)
 *   /model/info?scenario=noowner → sem `tenant_id` (todo modelo cai em "sem dono")
 *
 * ⚠️ O chat cacheia o snapshot por 5 minutos (`CacheKeys.MODEL_QUERIES`). Ao trocar de
 * cenário, reinicie o backend ou espere o TTL, senão você testa o cenário anterior.
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 4444);

/** Preço por TOKEN, como a LiteLLM publica. O chat multiplica por 1M. */
const perToken = (usdPer1M) => usdPer1M / 1_000_000;

/**
 * Preços escolhidos para reproduzir a distribuição real medida em produção
 * (2026-09-14): opus e o topo empatados acima de um grupo intermediário caro. É
 * a forma que fazia a régua antiga classificar o modelo mais caro como "médio".
 */
const catalogo = [
  ['empresa-a-claude-opus-5', 15, 18, 'empresa-a'],
  ['empresa-a-claude-opus-4-8', 15, 18, 'empresa-a'],
  ['empresa-a-claude-sonnet-5', 3, 10.2, 'empresa-a'],
  ['empresa-a-claude-haiku-4-5', 0.8, 5.8, 'empresa-a'],
  ['empresa-a-gemini-3.1-flash-lite', 0.5, 1.25, 'empresa-a'],
  ['empresa-b-claude-opus-5', 15, 18, 'empresa-b'],
  ['empresa-b-claude-sonnet-5', 3, 10.2, 'empresa-b'],
  ['empresa-b-claude-haiku-4-5', 0.8, 5.8, 'empresa-b'],
  /* Sem dono de propósito: como o embedding do RAG, serve todas as empresas. */
  ['embed-modelo-rag', 0.02, 0, null],
];

function linha([model_name, entrada, saida, dono], scenario) {
  const model_info = {
    litellm_provider: 'bedrock',
    max_input_tokens: 200000,
    supports_vision: true,
    supports_function_calling: true,
  };
  if (scenario !== 'nopricing') {
    const [i, o] = scenario === 'flat' ? [3, 10.2] : [entrada, saida];
    model_info.input_cost_per_token = perToken(i);
    model_info.output_cost_per_token = perToken(o);
  }
  /* Posse do modelo (`model_info.tenant_id`), que o catálogo por empresa agrupa. */
  if (dono && scenario !== 'noowner') {
    model_info.tenant_id = dono;
  }
  if (model_name.endsWith('haiku-4-5')) {
    model_info.usage_guidance = 'Bom para tarefas curtas e de alto volume.';
  }
  return {
    model_name,
    /** O chat IGNORA isto de propósito: governança referencia model_name, não o ARN. */
    litellm_params: { model: `bedrock/${model_name}`, api_key: 'nao-deve-vazar' },
    model_info,
  };
}

createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const scenario = url.searchParams.get('scenario') ?? process.env.SCENARIO ?? 'full';

  if (!url.pathname.startsWith('/model/info')) {
    res.writeHead(404).end('{}');
    return;
  }
  if (!(req.headers.authorization ?? '').startsWith('Bearer ')) {
    res.writeHead(401).end(JSON.stringify({ error: 'sem bearer' }));
    return;
  }
  if (scenario === '401' || scenario === '500') {
    res.writeHead(Number(scenario)).end(JSON.stringify({ error: scenario }));
    return;
  }

  const data = scenario === 'empty' ? [] : catalogo.map((m) => linha(m, scenario));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data }));
  /* Escuta só em 127.0.0.1: é ferramenta de teste e não deve ficar exposta na rede. */
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[fake-litellm] /model/info em http://127.0.0.1:${PORT} (cenario padrao: full)`);
});
