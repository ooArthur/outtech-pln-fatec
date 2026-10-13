const path = require('path');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { createModels } = require('@librechat/data-schemas');
require('./helpers'); // side effect: console.purple/green/red/orange
const connect = require('./connect');

/**
 * Seed de chats fictícios por MODELO, para exercitar o drill-down "Uso por
 * modelo" no painel admin (Análises → Custos → clicar num modelo).
 *
 * 100% fictício. Usa tenants de teste com sufixo "-test" e domínio .test (TLD
 * reservado pela IANA), então NUNCA colide com tenant/dado real. Cada peça
 * gravada carrega a tag "seed-model-chats" para permitir limpeza total com
 * `--clean` sem tocar em nada mais.
 *
 * Modelos são compartilhados entre tenants de propósito: assim dá para ver que
 * um admin de tenant só enxerga os chats do próprio tenant para o mesmo modelo,
 * enquanto o admin global vê todos.
 *
 * Uso:
 *   node config/seed-model-chats.js            # cria os dados
 *   node config/seed-model-chats.js --clean    # remove tudo que este seed criou
 */

const SEED_TAG = 'seed-model-chats';

// Tenants de teste, nunca reais (sufixo "-test", domínio .test).
const TENANTS = ['empresa-a-test', 'empresa-b-test'];

// Modelos fictícios (nomes plausíveis, sem custo/rota real). Compartilhados
// entre tenants para tornar o isolamento visível no drill-down.
const MODELS = ['sonnet-5-demo', 'gpt-x-demo', 'gemini-pro-demo', 'llama-4-demo'];

const ENDPOINT_BY_MODEL = {
  'sonnet-5-demo': 'anthropic',
  'gpt-x-demo': 'openAI',
  'gemini-pro-demo': 'google',
  'llama-4-demo': 'bedrock',
};

const CHAT_TITLES = [
  'Resumo de relatório trimestral',
  'Ideias para campanha de marketing',
  'Revisão de contrato',
  'Análise de planilha de vendas',
  'Rascunho de e-mail ao cliente',
  'Plano de treinamento da equipe',
  'Dúvidas sobre política interna',
  'Tradução de documento técnico',
];

function pick(arr, i) {
  return arr[i % arr.length];
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/** Ensure a fictitious seed user exists for a tenant; returns its _id (string). */
async function ensureUser(User, tenantId, seq) {
  const email = `seed-model-user${seq}@${tenantId}.test`;
  const existing = await User.findOne({ email }).lean();
  if (existing) {
    return existing._id;
  }
  const created = await User.create({
    email,
    name: `Seed User ${seq} (${tenantId})`,
    username: `seed-model-user${seq}-${tenantId}`,
    provider: 'local',
    emailVerified: true,
    tenantId,
  });
  return created._id;
}

async function clean(models) {
  const { Conversation, Message, Transaction, User } = models;
  const convRes = await Conversation.deleteMany({ tags: SEED_TAG });
  const msgRes = await Message.deleteMany({ context: SEED_TAG });
  const txRes = await Transaction.deleteMany({ context: SEED_TAG });
  const userRes = await User.deleteMany({ email: /^seed-model-user.*\.test$/ });
  console.green(
    `Cleaned: ${convRes.deletedCount} conversations, ${msgRes.deletedCount} messages, ` +
      `${txRes.deletedCount} transactions, ${userRes.deletedCount} users.`,
  );
}

/** Create one conversation with a user+AI message pair and matching transactions. */
async function seedConversation(models, { userId, tenantId, model, title, i }) {
  const { Conversation, Message, Transaction } = models;
  const conversationId = uuidv4();
  const endpoint = ENDPOINT_BY_MODEL[model] || 'openAI';
  const now = Date.now();
  // Spread chats over the last ~20 days so the period filters (24h/7d/30d) show variety.
  const createdAt = new Date(now - randInt(0, 20) * 86_400_000 - randInt(0, 82_800_000));

  await Conversation.create({
    conversationId,
    user: String(userId),
    title,
    model,
    endpoint,
    tenantId,
    tags: [SEED_TAG],
    isArchived: false,
    createdAt,
    updatedAt: createdAt,
  });

  const userMsgId = uuidv4();
  const aiMsgId = uuidv4();
  const promptTokens = randInt(40, 600);
  const completionTokens = randInt(80, 1500);

  await Message.create([
    {
      messageId: userMsgId,
      conversationId,
      user: String(userId),
      sender: 'Usuário',
      isCreatedByUser: true,
      text: `[${SEED_TAG}] Pergunta fictícia ${i + 1} sobre "${title}".`,
      model: null,
      tenantId,
      context: SEED_TAG,
      createdAt,
    },
    {
      messageId: aiMsgId,
      parentMessageId: userMsgId,
      conversationId,
      user: String(userId),
      sender: 'IA',
      isCreatedByUser: false,
      text: `[${SEED_TAG}] Resposta fictícia gerada por ${model} para "${title}".`,
      model,
      tenantId,
      context: SEED_TAG,
      createdAt: new Date(createdAt.getTime() + 2000),
    },
  ]);

  // Transactions drive both the per-conversation token badge and the
  // "Uso por modelo" ranking aggregation. rawAmount is stored negative (a debit).
  await Transaction.create([
    {
      user: userId,
      conversationId,
      tokenType: 'prompt',
      model,
      context: SEED_TAG,
      rawAmount: -promptTokens,
      tokenValue: -promptTokens,
      messageId: userMsgId,
      tenantId,
      createdAt,
    },
    {
      user: userId,
      conversationId,
      tokenType: 'completion',
      model,
      context: SEED_TAG,
      rawAmount: -completionTokens,
      tokenValue: -completionTokens,
      messageId: aiMsgId,
      tenantId,
      createdAt: new Date(createdAt.getTime() + 2000),
    },
  ]);

  return promptTokens + completionTokens;
}

(async () => {
  const doClean = process.argv.includes('--clean');
  await connect();
  const models = createModels(mongoose);

  if (doClean) {
    console.purple('--------------------------------------------------');
    console.purple(`Cleaning all "${SEED_TAG}" data`);
    console.purple('--------------------------------------------------');
    await clean(models);
    process.exit(0);
  }

  console.purple('--------------------------------------------------');
  console.purple('Seeding fictitious per-model chats for the admin drill-down');
  console.purple(`Tenants: ${TENANTS.join(', ')} · Models: ${MODELS.join(', ')}`);
  console.purple('--------------------------------------------------');

  let convCount = 0;
  let tokenTotal = 0;

  for (const tenantId of TENANTS) {
    // 3 users per tenant.
    const userIds = [];
    for (let u = 1; u <= 3; u++) {
      userIds.push(await ensureUser(models.User, tenantId, u));
    }
    // Each model gets several conversations spread across the tenant's users.
    for (const model of MODELS) {
      const chats = randInt(3, 6);
      for (let i = 0; i < chats; i++) {
        const userId = pick(userIds, i);
        const title = pick(CHAT_TITLES, convCount);
        tokenTotal += await seedConversation(models, { userId, tenantId, model, title, i });
        convCount++;
      }
    }
  }

  console.green(
    `Done. Created ${convCount} conversations (${tokenTotal.toLocaleString('pt-BR')} tokens) ` +
      `across ${TENANTS.length} tenants and ${MODELS.length} models.`,
  );
  console.green(`To remove everything: node config/seed-model-chats.js --clean`);
  process.exit(0);
})();

process.on('uncaughtException', (err) => {
  console.error('There was an uncaught error:');
  console.error(err);
  process.exit(1);
});
