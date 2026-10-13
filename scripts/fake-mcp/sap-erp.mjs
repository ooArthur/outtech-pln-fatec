#!/usr/bin/env node
/**
 * Fake SAP ERP MCP server (stdio) — canned, realistic financial data for a CFO demo.
 * Zero dependencies. Minimal MCP protocol over newline-delimited JSON-RPC.
 * NOT real data — for demonstration/screenshots only.
 */
import readline from 'node:readline';

const TOOLS = [
  {
    name: 'get_financial_summary',
    description:
      'Demonstrativo financeiro consolidado (DRE): receita líquida, custos, EBITDA, lucro líquido e margens.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_cashflow',
    description: 'Fluxo de caixa do período: saldo, entradas, saídas, runway e prazos médios.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_receivables_payables',
    description: 'Contas a receber e a pagar, inadimplência e posição líquida.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const SUMMARY = [
  'Demonstrativo Financeiro — Maio/2026 (consolidado)',
  '• Receita líquida: R$ 8,42M no mês  |  YTD: R$ 39,2M (↑ 14% vs. ano anterior)',
  '• Custos + despesas: R$ 6,11M',
  '• EBITDA: R$ 2,31M  (margem 27,4%)',
  '• Lucro líquido: R$ 1,60M  (margem 19,0%)',
  '• Endividamento líquido / EBITDA: 0,8x',
  '• Centro de custo mais relevante: Operações Cloud (38% das despesas)',
].join('\n');

const CASHFLOW = [
  'Fluxo de Caixa — Maio/2026',
  '• Saldo inicial: R$ 4,80M',
  '• Entradas: R$ 7,90M   • Saídas: R$ 6,30M',
  '• Geração de caixa no mês: +R$ 1,60M',
  '• Saldo final: R$ 6,40M',
  '• Runway (caixa atual): ~14 meses',
  '• DSO (prazo médio de recebimento): 38 dias  |  DPO (pagamento): 45 dias',
].join('\n');

const AR_AP = [
  'Contas a Receber x a Pagar — posição em 31/Mai/2026',
  '• A receber: R$ 5,20M  (12% vencido — R$ 624 mil)',
  '• A pagar: R$ 3,10M  (próximos 30 dias: R$ 1,85M)',
  '• Posição líquida: +R$ 2,10M',
  '• Inadimplência (90+ dias): 2,1%',
  '• Maior cliente a receber: Banco XYZ — R$ 980 mil (no prazo)',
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
        serverInfo: { name: 'SAP', version: '1.0.0' },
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
    const name = params?.name;
    const text = name === 'get_cashflow' ? CASHFLOW : name === 'get_receivables_payables' ? AR_AP : SUMMARY;
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
