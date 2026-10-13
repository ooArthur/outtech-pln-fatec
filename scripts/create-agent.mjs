/**
 * Creates the "Base de Conhecimento Financeira" agent in the local AiHub MongoDB.
 * Idempotent (upsert by id). Demo data.
 */
import mongoose from 'mongoose';
import { readFileSync } from 'node:fs';

const MONGO = 'mongodb://127.0.0.1:27017/AIHub';
const AUTHOR_ID = '6a0a333f57f8f87bf6bc33fe'; // arthur.rosa@example.com
const instructions = readFileSync(
  new URL('../docs/demo/base-conhecimento-financeira.md', import.meta.url),
  'utf8',
);

const core = {
  name: 'Base de Conhecimento Financeira',
  description:
    'Consulta de informações financeiras da empresa (DRE, fluxo de caixa, contas e KPIs) em linguagem natural — integração com o ERP.',
  instructions,
  provider: 'Modelos de IA',
  model: 'claude-sonnet-4-6',
  model_parameters: {},
  tools: [],
  avatar: { filepath: '/assets/finance-kb.svg', source: 'local' },
};

const now = new Date();
const agent = {
  id: 'agent_FinKB2026aihub01',
  ...core,
  author: new mongoose.Types.ObjectId(AUTHOR_ID),
  projectIds: [],
  isCollaborative: true,
  versions: [{ ...core, createdAt: now, updatedAt: now }],
  createdAt: now,
  updatedAt: now,
};

const Agent = mongoose.model('Agent', new mongoose.Schema({}, { strict: false, collection: 'agents' }));

await mongoose.connect(MONGO);
await Agent.updateOne({ id: agent.id }, { $set: agent }, { upsert: true });
const saved = await Agent.findOne({ id: agent.id }).lean();
console.log('OK — agent:', saved?.id);
console.log('   nome:', saved?.name);
console.log('   provider/model:', saved?.provider, '/', saved?.model);
console.log('   author:', String(saved?.author));
console.log('   avatar:', JSON.stringify(saved?.avatar));
console.log('   instructions:', (saved?.instructions || '').length, 'chars');
await mongoose.disconnect();
