const mongoose = require('mongoose');

let logger;
try {
  ({ logger } = require('@librechat/data-schemas'));
} catch {
  logger = console;
}
if (!logger) {
  logger = console;
}

function getModel() {
  // The model self-registers on require; ensure it's loaded.
  return mongoose.models.AdminAuditLog || require('~/models/AdminAuditLog');
}

/**
 * Persist an admin audit entry. Never throws — auditing must not break the request.
 *
 * Resolve `true` quando gravou e `false` quando falhou. Quem só registra um fato (concessão,
 * orçamento) ignora o retorno; quem entrega CONTEÚDO de conversa de outra pessoa só depois de
 * auditar (Insights, leitura de conversa no painel) nega o conteúdo quando vier `false`.
 * @param {object} entry
 * @returns {Promise<boolean>}
 */
async function recordAdminAudit(entry) {
  try {
    const AdminAuditLog = getModel();
    await AdminAuditLog.create(entry);
    return true;
  } catch (err) {
    logger.error('[AdminAuditLog] failed to record audit entry', err);
    return false;
  }
}

/** Escape a string for safe use inside a RegExp. */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * List admin audit entries, mapped to the public contract shape.
 * @param {object} opts
 * @param {string} [opts.search]
 * @param {string} [opts.action]
 * @param {string} [opts.from] ISO date string (inclusive lower bound)
 * @param {string} [opts.to]   ISO date string (inclusive upper bound)
 * @param {number} [opts.limit]
 * @param {string} [opts.tenantId] Tenant to scope the audit trail to. When
 *   undefined no tenant filter is applied and entries from every company are
 *   returned — o caminho do admin global e também o de deployment single-tenant.
 *   Callers must source this from `resolveTenantScope(req)`, never from raw query
 *   input: é aquele helper que decide se o ator é pinado na própria empresa ou
 *   pode escolher uma (`~/server/utils/tenantScope`).
 * @returns {Promise<Array>}
 */
/**
 * Nome de quem é ALVO das entradas, resolvido em lote na leitura.
 *
 * Só os eventos de concessão gravam `targetName`. Os de conversa gravam apenas o
 * id do dono, então a tela exibia o badge "Usuários" e nada mais — a pergunta
 * "de quem era o chat que o admin abriu?" ficava sem resposta. Resolver na
 * leitura, e não na escrita, conserta também as entradas já existentes.
 *
 * MESMA REGRA DE EXPOSIÇÃO das Concessões: com escopo de empresa (`tenantId`
 * definido), o nome só volta para alvo daquela empresa; o ator global recebe
 * todos. A empresa do alvo sai da CASCATA, não do `tenantId` cru, porque quem
 * veio por SCIM e nunca logou não tem o campo gravado — comparar o campo vazio
 * esconderia o nome de gente da própria empresa do ator.
 *
 * @param {Array<{targetPrincipalType?: string, targetPrincipalId?: string, targetName?: string}>} rows
 * @param {string|undefined} tenantId escopo do ator; ausente = global
 * @returns {Promise<Map<string,string>>}
 */
async function resolveTargetNames(rows, tenantId) {
  const nomes = new Map();
  const ids = new Set();

  for (const row of rows) {
    if (row.targetPrincipalType !== 'user' || row.targetName) {
      continue;
    }
    const id = row.targetPrincipalId && String(row.targetPrincipalId);
    if (id && /^[a-f0-9]{24}$/i.test(id)) {
      ids.add(id);
    }
  }
  if (!ids.size) {
    return nomes;
  }

  try {
    const db = require('~/models');
    const { runAsSystem } = require('@librechat/data-schemas');
    const precisaChecarEmpresa = Boolean(tenantId);

    /* `runAsSystem` só serve para ENCONTRAR o alvo: sob isolamento estrito, alvo
     * de outra empresa ou sem `tenantId` carimbado desaparece da leitura, que é
     * justamente o caso que a regra precisa avaliar. Quem decide a exposição é a
     * comparação de empresa abaixo. */
    const alvos = await runAsSystem(() =>
      db.findUsers({ _id: { $in: [...ids] } }, 'name email tenantId idOnTheSource'),
    );

    let resolver = null;
    if (precisaChecarEmpresa) {
      ({ buildTenantCompanyResolver: resolver } = require('~/server/utils/tenantResolution'));
      resolver = await resolver();
    }

    for (const alvo of alvos) {
      const rotulo = (alvo.name && alvo.name.trim()) || (alvo.email && alvo.email.trim());
      if (!rotulo) {
        continue;
      }
      if (precisaChecarEmpresa && resolver.resolve(alvo).tenantId !== tenantId) {
        continue;
      }
      nomes.set(String(alvo._id), rotulo);
    }
  } catch (err) {
    /* Auditoria legível é melhoria, não requisito: falha aqui degrada para o
     * comportamento anterior (sem nome) em vez de derrubar a listagem. */
    logger.warn(`[AdminAuditLog] falha ao resolver nome do alvo: ${err.message}`);
  }

  return nomes;
}

async function listAdminAudit({ search, action, from, to, limit, tenantId } = {}) {
  const AdminAuditLog = getModel();
  const query = {};

  if (tenantId) {
    query.tenantId = tenantId;
  }

  if (action) {
    // Coerce to a primitive string so `?action[$ne]=x` can't inject a Mongo operator object.
    query.action = String(action);
  }

  if (from || to) {
    const range = {};
    if (from) {
      const fromDate = new Date(from);
      if (!isNaN(fromDate.getTime())) {
        range.$gte = fromDate;
      }
    }
    if (to) {
      const toDate = new Date(to);
      if (!isNaN(toDate.getTime())) {
        range.$lte = toDate;
      }
    }
    // Only apply the createdAt filter if at least one bound parsed to a valid date.
    if (Object.keys(range).length > 0) {
      query.createdAt = range;
    }
  }

  if (search) {
    const re = new RegExp(escapeRegex(search), 'i');
    query.$or = [
      { actorName: re },
      { targetName: re },
      { capability: re },
      { conversationId: re },
      { actorId: re },
    ];
  }

  const effectiveLimit = Math.min(parseInt(limit, 10) || 200, 1000);

  const rows = await AdminAuditLog.find(query).sort({ createdAt: -1 }).limit(effectiveLimit).lean();

  const nomes = await resolveTargetNames(rows, tenantId);

  return rows.map((row) => ({
    id: String(row._id),
    action: row.action,
    actorId: row.actorId,
    actorName: row.actorName,
    tenantId: row.tenantId,
    targetPrincipalType: row.targetPrincipalType,
    targetPrincipalId: row.targetPrincipalId,
    /* O nome gravado ganha, quando existe: é o rótulo do momento do fato, e
     * auditoria não deve reescrever história. Os eventos de conversa nunca o
     * gravaram (`routes/admin/conversations.js` passa só o id do dono), e é essa
     * lacuna que a resolução preenche — inclusive nas entradas antigas. */
    targetName: row.targetName || nomes.get(String(row.targetPrincipalId ?? '')) || '',
    capability: row.capability,
    conversationId: row.conversationId,
    /* Era gravado e não era devolvido: `{ messages: N }` em `conversation_viewed`
     * e `{ count: N }` em `conversations_listed` são o que torna a linha legível
     * ("viu 42 mensagens"), e a tela nunca os recebeu. */
    metadata: row.metadata ?? undefined,
    timestamp: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
  }));
}

// `tenantId` é exposto porque um ator com `crossTenantRead` recebe entradas de
// TODAS as empresas: sem a coluna, a lista global é ilegível — não há como saber
// de qual empresa é cada linha. Para um ator pinado o campo é constante (a própria
// empresa) e a UI o esconde. O campo já existia no schema (`models/AdminAuditLog.js`),
// só não era mapeado na saída; nenhuma migração envolvida.
const CSV_COLUMNS = [
  'id',
  'timestamp',
  'action',
  'actorId',
  'actorName',
  'tenantId',
  'targetPrincipalType',
  'targetPrincipalId',
  'targetName',
  'capability',
  'conversationId',
];

/** Quote and escape a single CSV field. */
function csvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Render audit entries (as produced by listAdminAudit) to a CSV string.
 * @param {Array} entries
 * @returns {string}
 */
function auditEntriesToCsv(entries) {
  const header = CSV_COLUMNS.join(',');
  const lines = (entries || []).map((entry) =>
    CSV_COLUMNS.map((col) => csvCell(entry[col])).join(','),
  );
  return [header, ...lines].join('\n');
}

module.exports = {
  recordAdminAudit,
  listAdminAudit,
  auditEntriesToCsv,
};
