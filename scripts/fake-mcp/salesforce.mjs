#!/usr/bin/env node
/**
 * Fake Salesforce MCP server (stdio) — canned, realistic CRM data for demos/screenshots.
 * Zero dependencies. Implements the minimal MCP protocol over newline-delimited JSON-RPC.
 * NOT real Salesforce data — for demonstration only.
 */
import readline from 'node:readline';

const TOOLS = [
  {
    name: 'get_sales_summary',
    description:
      'Resumo do pipeline de vendas (valor em aberto, oportunidades, win rate, previsão do mês e maior negócio).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_top_deals',
    description: 'Lista as maiores oportunidades em aberto no CRM.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Quantidade de negócios (padrão 5).' } },
      additionalProperties: false,
    },
  },
];

const SUMMARY = [
  'Pipeline de Vendas — Q2 2026',
  '• Valor em aberto: R$ 4,28M  (37 oportunidades)',
  '• Win rate: 28% (últimos 90 dias)',
  '• Previsão de fechamento no mês: R$ 1,12M  (↑ 12% vs. mês anterior)',
  '• Ticket médio: R$ 115.700',
  '• Maior negócio: Banco XYZ — R$ 850.000 (estágio: Proposta)',
  '• Fechados no mês: 9 negócios — R$ 1,04M',
].join('\n');

const TOP_DEALS = [
  'Maiores oportunidades em aberto:',
  '1. Banco XYZ — R$ 850.000 — Proposta — fecha 28/06',
  '2. Varejo Cactvs — R$ 420.000 — Negociação — fecha 30/06',
  '3. Indústria T4F — R$ 360.000 — Qualificação — fecha 12/07',
  '4. Seguradora INTI — R$ 295.000 — Proposta — fecha 05/07',
  '5. Logística Andrômeda — R$ 180.000 — Negociação — fecha 15/07',
].join('\n');

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'Salesforce', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const text = params?.name === 'list_top_deals' ? TOP_DEALS : SUMMARY;
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
