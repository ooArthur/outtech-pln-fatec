/**
 * seed-analytics.js
 * Populates MongoDB with fake Brazilian users + token transactions for AIHub analytics dev/testing.
 *
 * Usage: node scripts/seed-analytics.js
 */

'use strict';

const mongoose = require('mongoose');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/AIHub';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const userSchema = new mongoose.Schema(
  {
    name: String,
    username: String,
    email: { type: String, unique: true },
    emailVerified: { type: Boolean, default: true },
    provider: { type: String, default: 'local' },
    role: { type: String, default: 'USER' },
    lastLogin: Date,
  },
  { timestamps: true },
);

const transactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    conversationId: mongoose.Schema.Types.ObjectId,
    tokenType: { type: String, enum: ['prompt', 'completion'] },
    model: String,
    rawAmount: Number,
    tokenValue: Number,
  },
  { timestamps: true },
);

const balanceSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', unique: true },
  tokenCredits: { type: Number, default: 0 },
});

const User = mongoose.model('User', userSchema);
const Transaction = mongoose.model('Transaction', transactionSchema);
const Balance = mongoose.model('Balance', balanceSchema);

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
const BRAZILIAN_NAMES = [
  'Ana Beatriz Lima',
  'Carlos Eduardo Souza',
  'Mariana Oliveira',
  'Rafael Santos',
  'Juliana Costa',
  'Fernando Alves',
  'Gabriela Ferreira',
  'Lucas Martins',
  'Camila Rodrigues',
  'Bruno Pereira',
  'Patricia Nunes',
  'Eduardo Carvalho',
  'Aline Barbosa',
  'Thiago Ribeiro',
  'Fernanda Gomes',
  'Rodrigo Mendes',
  'Isabela Silva',
  'Leonardo Araújo',
  'Natalia Cardoso',
  'Marcos Nascimento',
  'Larissa Correia',
  'Vinícius Teixeira',
  'Bianca Moreira',
  'Anderson Lima',
  'Cláudia Ramos',
  'Henrique Dias',
  'Tatiana Freitas',
  'Diego Monteiro',
  'Amanda Castro',
  'Felipe Andrade',
];

const MODELS = [
  'gpt-4o',
  'gpt-4o-mini',
  'claude-sonnet-4-6',
  'claude-opus-4-1',
  'claude-haiku-4-5',
  'gemini-2.0-flash',
  'gemini-1.5-pro',
];

// Prompt-token rate, matching LibreChat's tokenValue convention: USD per 1M tokens
// (1 tokenCredit = $1e-6, so tokenValue = tokens * rate yields credits, and
// credits / 1e6 = USD). Completions are charged ~2x below. Keeps seeded spend
// on the same monetary scale as real transactions so the BRL chart is realistic.
const MODEL_RATE = {
  'gpt-4o': 2.5,
  'gpt-4o-mini': 0.15,
  'claude-sonnet-4-6': 3,
  'claude-opus-4-1': 15,
  'claude-haiku-4-5': 1,
  'gemini-2.0-flash': 0.1,
  'gemini-1.5-pro': 1.25,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip accents, lowercase, keep only a-z and dots/hyphens */
function slugify(str) {
  return str
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .trim();
}

function nameToEmail(fullName) {
  const slug = slugify(fullName);
  const parts = slug.split(/\s+/);
  // Use first word and last word only to keep emails short
  const first = parts[0];
  const last = parts[parts.length - 1];
  return `${first}.${last}@example.com`;
}

function nameToUsername(fullName) {
  const slug = slugify(fullName);
  const parts = slug.split(/\s+/);
  return parts[0] + '.' + parts[parts.length - 1];
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomFloat(min, max) {
  return Math.random() * (max - min) + min;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Returns a random Date within the last `days` days */
function randomDateWithinDays(days) {
  const msAgo = Math.random() * days * DAY_MS;
  return new Date(Date.now() - msAgo);
}

/**
 * Random Date uniformly between `minHoursAgo` and `maxHoursAgo`. Conversations
 * are placed by window (last 24h / 1-7d / 7-30d) so most activity lands in the
 * last 24h while still leaving a realistic tail for the 7d and 30d views.
 */
function randomDateInHourRange(minHoursAgo, maxHoursAgo) {
  const msAgo = randomFloat(minHoursAgo, maxHoursAgo) * HOUR_MS;
  return new Date(Date.now() - msAgo);
}

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ---------------------------------------------------------------------------
// User metadata assignment
// ---------------------------------------------------------------------------

/**
 * Returns { tier, provider, role } for each user index.
 * Tiers: 'power' (5), 'regular' (15), 'light' (10)
 * Roles: first 3 are ADMIN
 * Providers: indices chosen so ~8 use openid
 */
function userMeta(idx) {
  const role = idx < 3 ? 'ADMIN' : 'USER';
  const openidIndices = new Set([0, 4, 7, 11, 15, 19, 23, 27]);
  const provider = openidIndices.has(idx) ? 'openid' : 'local';

  let tier;
  if (idx < 5) {
    tier = 'power';
  } else if (idx < 20) {
    tier = 'regular';
  } else {
    tier = 'light';
  }

  return { role, provider, tier };
}

// ---------------------------------------------------------------------------
// Transaction generation
// ---------------------------------------------------------------------------

/**
 * Per-tier conversation volume, split across the three time windows so EVERY
 * user has several conversations in the last 24h plus a tail. Token sizes stay
 * realistic: a few hundred to a few thousand prompt tokens per message.
 */
function tierTxConfig(tier) {
  switch (tier) {
    case 'power':
      return {
        last24h: [6, 12],
        prev7d: [8, 16],
        prev30d: [10, 24],
        minTokens: 800,
        maxTokens: 6000,
      };
    case 'regular':
      return {
        last24h: [3, 7],
        prev7d: [3, 9],
        prev30d: [4, 12],
        minTokens: 400,
        maxTokens: 3500,
      };
    case 'light':
    default:
      return {
        last24h: [1, 4],
        prev7d: [1, 4],
        prev30d: [1, 6],
        minTokens: 200,
        maxTokens: 1800,
      };
  }
}

/**
 * Build the prompt+completion transactions for a single conversation starting at
 * `convoDate`. Each conversation is 2-5 prompt/completion message pairs with a
 * single model. Returns the transaction docs.
 */
function buildConversation(userId, convoDate, minTokens, maxTokens) {
  const conversationId = new mongoose.Types.ObjectId();
  const model = pickRandom(MODELS);
  const rate = MODEL_RATE[model];
  const pairs = randomInt(2, 5);
  const docs = [];

  for (let p = 0; p < pairs; p++) {
    // Realistic conversational cadence: a few minutes between turns.
    const pairOffset = p * randomInt(30 * 1000, 4 * 60 * 1000);
    const pairDate = new Date(convoDate.getTime() + pairOffset);

    const promptTokens = randomInt(minTokens, maxTokens);
    docs.push({
      user: userId,
      conversationId,
      tokenType: 'prompt',
      model,
      rawAmount: -promptTokens,
      tokenValue: -(promptTokens * rate),
      createdAt: pairDate,
      updatedAt: pairDate,
    });

    const completionTokens = Math.round(promptTokens * randomFloat(0.4, 0.7));
    const completionDate = new Date(pairDate.getTime() + randomInt(2000, 30000));
    docs.push({
      user: userId,
      conversationId,
      tokenType: 'completion',
      model,
      rawAmount: -completionTokens,
      tokenValue: -(completionTokens * rate * 2), // completions cost ~2x
      createdAt: completionDate,
      updatedAt: completionDate,
    });
  }

  return docs;
}

/**
 * Build all transactions for a user, distributing conversations across the
 * 24h / 7d / 30d windows so each period view is well populated.
 */
function buildTransactions(userId, tier) {
  const { last24h, prev7d, prev30d, minTokens, maxTokens } = tierTxConfig(tier);
  const txList = [];

  const addConversations = (count, dateFn) => {
    for (let i = 0; i < count; i++) {
      txList.push(...buildConversation(userId, dateFn(), minTokens, maxTokens));
    }
  };

  addConversations(randomInt(last24h[0], last24h[1]), () => randomDateInHourRange(0.1, 24));
  addConversations(randomInt(prev7d[0], prev7d[1]), () => randomDateInHourRange(24, 7 * 24));
  addConversations(randomInt(prev30d[0], prev30d[1]), () => randomDateInHourRange(7 * 24, 30 * 24));

  return txList;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log('Connecting to MongoDB…');
  await mongoose.connect(MONGO_URI, {
    serverSelectionTimeoutMS: 30000,
    connectTimeoutMS: 30000,
    socketTimeoutMS: 60000,
  });
  console.log('Connected.\n');

  let usersCreated = 0;
  let usersSkipped = 0;
  let totalTx = 0;
  let balancesCreated = 0;

  for (let i = 0; i < BRAZILIAN_NAMES.length; i++) {
    const fullName = BRAZILIAN_NAMES[i];
    const email = nameToEmail(fullName);
    const username = nameToUsername(fullName);
    const { role, provider, tier } = userMeta(i);

    // ---- User ----
    const existing = await User.findOne({ email });
    if (existing) {
      console.log(`  [SKIP] ${fullName} <${email}> already exists.`);
      usersSkipped++;

      // Still seed transactions if none exist
      const txCount = await Transaction.countDocuments({ user: existing._id });
      if (txCount === 0) {
        const txDocs = buildTransactions(existing._id, tier);
        await Transaction.insertMany(txDocs, { ordered: false });
        totalTx += txDocs.length;
        console.log(`         → Inserted ${txDocs.length} transactions.`);
      }

      // Balance
      const hasBal = await Balance.findOne({ user: existing._id });
      if (!hasBal) {
        const tokenCredits = randomInt(50000, 5000000);
        await Balance.create({ user: existing._id, tokenCredits });
        balancesCreated++;
      }

      continue;
    }

    const lastLogin = randomDateWithinDays(30);
    const createdAt = randomDateWithinDays(90);

    const user = await User.create({
      name: fullName,
      username,
      email,
      emailVerified: true,
      provider,
      role,
      lastLogin,
      createdAt,
      updatedAt: lastLogin,
    });

    console.log(`  [CREATE] ${fullName} <${email}> | ${role} | ${provider} | tier=${tier}`);
    usersCreated++;

    // ---- Transactions ----
    const txDocs = buildTransactions(user._id, tier);
    await Transaction.insertMany(txDocs, { ordered: false });
    totalTx += txDocs.length;
    console.log(`           → ${txDocs.length} transactions inserted.`);

    // ---- Balance ----
    const tokenCredits = randomInt(50000, 5000000);
    await Balance.create({ user: user._id, tokenCredits });
    balancesCreated++;
  }

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('Seed complete!');
  console.log(`  Users created : ${usersCreated}`);
  console.log(`  Users skipped : ${usersSkipped}`);
  console.log(`  Transactions  : ${totalTx}`);
  console.log(`  Balances      : ${balancesCreated}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  await mongoose.connection.close();
  console.log('Connection closed. Done.');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  mongoose.connection.close().finally(() => process.exit(1));
});
