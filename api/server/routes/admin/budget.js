const express = require('express');
const mongoose = require('mongoose');
const {
  logger,
  SystemCapabilities,
  isValidTenantId,
  runAsSystem,
  getTransactionSupport,
} = require('@librechat/data-schemas');
const { resolveBudget } = require('@librechat/api');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { requireJwtAuth } = require('~/server/middleware');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { buildTenantCompanyResolver } = require('~/server/utils/tenantResolution');
const { recordAdminAudit } = require('~/server/services/AdminAuditLog');
const { pickMostGenerousGroupPolicy } = require('~/models/budgetSync');
const { BudgetPolicy, Balance, User, Group } = require('~/db/models');

const router = express.Router();

router.use(requireJwtAuth, requireCapability(SystemCapabilities.ACCESS_ADMIN));

const SCOPES = ['global', 'tenant', 'user', 'group'];

/**
 * Níveis MAIS ESPECÍFICOS que cada nível alvo alcança num override — o "alcance
 * vertical" da feature, em um lugar só.
 *
 * `user` não aparece como alvo de propósito: não existe nível mais específico
 * que ele, então um override de usuário não teria o que apagar. A rota recusa
 * em vez de aceitar um lote que sempre resultaria vazio.
 */
const OVERRIDE_REACH = {
  global: ['tenant', 'group', 'user'],
  tenant: ['group', 'user'],
  group: ['user'],
};

/**
 * Teto de ids por requisição. O volume real esperado é ~3.650 (a população de
 * política individual em produção); o limite existe para que um `$in` sobre a
 * coleção de billing não possa ser inflado arbitrariamente por um cliente.
 */
const MAX_OVERRIDE_DELETE_IDS = 20000;

/** Nome legível do ator para a auditoria (mesmo helper de grants.js/conversations.js). */
function actorNameFor(user) {
  return (user && (user.name || user.username || user.email)) || '';
}

/** Id do ator na forma que `AdminAuditLog.actorId` (String) espera. */
function actorIdFor(user) {
  return user?.id ?? (user?._id != null ? String(user._id) : undefined);
}

/**
 * ObjectId em forma canônica (24 hex). NÃO usamos `ObjectId.isValid`: ele
 * aceita qualquer string de 12 caracteres ("abcdefghijkl") e também objetos —
 * exatamente o que precisamos barrar aqui.
 */
const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

/**
 * Decide sobre qual nível a requisição pode operar.
 *
 * Ator COM tenantId é fixado à própria empresa — o que ele mandar no body é
 * ignorado de propósito. E não pode criar política GLOBAL: isso mudaria o teto
 * de todos os outros tenants a partir de um painel que ele enxerga como só dele.
 *
 * Devolve `null` (nunca `undefined`) para os níveis não usados. A diferença não
 * é cosmética: o Mongoose REMOVE do filtro toda chave cujo valor é `undefined`,
 * então `{ scope: 'user', tenantId: undefined, userId: undefined }` chega ao
 * banco como `{ scope: 'user' }` — um filtro que casa com a PRIMEIRA política
 * de usuário da coleção, de QUALQUER empresa. Chave ausente ALARGA o filtro;
 * não o restringe. `null` sobrevive à serialização e, no Mongo, casa tanto com
 * o campo nulo quanto com o campo ausente — que é a semântica desejada.
 */
function resolvePolicyScope(req, body) {
  const scope = body?.scope;
  if (!SCOPES.includes(scope)) {
    return { ok: false, status: 400, error: 'Invalid scope' };
  }

  const actorTenant = req.user?.tenantId;

  /**
   * `userId` vem do body e precisa ser STRING de ObjectId. Sem essa checagem,
   * `{"$ne": null}`, `{"$exists": true}` ou `["a","b"]` chegam ao filtro como
   * OPERADOR: a query deixa de apontar para um usuário e passa a varrer a
   * coleção inteira — o que dá escrita, remoção e enumeração de políticas de
   * outras empresas, uma por requisição.
   */
  let userId = null;
  if (scope === 'user') {
    const requested = body?.userId;
    if (typeof requested !== 'string' || !OBJECT_ID_PATTERN.test(requested)) {
      return { ok: false, status: 400, error: 'userId must be a valid ObjectId string' };
    }
    userId = requested;
  }

  /**
   * `groupId` do body precisa ser STRING de ObjectId — mesma defesa contra
   * operador do Mongo (`$ne`/`$exists`/array) que `userId`. A empresa DONA do
   * grupo é conferida depois, em `resolvePolicyTarget`, contra a do ator.
   */
  let groupId = null;
  if (scope === 'group') {
    const requested = body?.groupId;
    if (typeof requested !== 'string' || !OBJECT_ID_PATTERN.test(requested)) {
      return { ok: false, status: 400, error: 'groupId must be a valid ObjectId string' };
    }
    groupId = requested;
  }

  if (actorTenant) {
    if (scope === 'global') {
      return { ok: false, status: 403, error: 'Tenant admin cannot set the global policy' };
    }
    return {
      ok: true,
      scope,
      tenantId: scope === 'tenant' ? actorTenant : null,
      userId,
      groupId,
    };
  }

  if (scope === 'tenant' && !isValidTenantId(body?.tenantId)) {
    return { ok: false, status: 400, error: 'Invalid tenantId' };
  }

  return {
    ok: true,
    scope,
    tenantId: scope === 'tenant' ? body?.tenantId : null,
    userId,
    groupId,
  };
}

/**
 * Última barreira antes do Mongo: recusa qualquer filtro que não esteja
 * COMPLETAMENTE fechado.
 *
 * Um filtro de política só é seguro quando as QUATRO chaves do índice único
 * (`scope`, `tenantId`, `userId`, `groupId`) estão presentes e com valor
 * escalar. Chave `undefined` some na serialização do Mongoose e alarga o
 * casamento; valor objeto/array vira operador e alarga também. Nos dois casos
 * o alvo deixa de ser "a política daquele nível" e passa a ser "a primeira que
 * aparecer, de quem quer que seja". Isto aqui é asserção de invariante, não
 * validação de entrada: se estourar, é bug de código — por isso lança em vez
 * de devolver 400 (a validação de entrada já aconteceu em `resolvePolicyScope`).
 */
function assertBoundPolicyFilter(filter) {
  for (const key of ['scope', 'tenantId', 'userId', 'groupId']) {
    if (!Object.prototype.hasOwnProperty.call(filter, key)) {
      return { ok: false, error: `unbound budget policy filter: missing "${key}"` };
    }
    const value = filter[key];
    const bound = value === null || typeof value === 'string';
    if (!bound) {
      return { ok: false, error: `unbound budget policy filter: "${key}" is not a scalar` };
    }
  }
  if (typeof filter.scope !== 'string' || !SCOPES.includes(filter.scope)) {
    return { ok: false, error: 'unbound budget policy filter: invalid "scope"' };
  }
  return { ok: true };
}

/**
 * Resolve o nível E o alvo, devolvendo o filtro já fechado que vai ao Mongo.
 *
 * Para `scope: 'user'`, confere a empresa do usuário-alvo contra a do ator:
 * ator fixado só encosta em quem é da própria empresa; admin global encosta em
 * qualquer um.
 *
 * A leitura do alvo roda sob `runAsSystem` DE PROPÓSITO. O model `User` aplica
 * `applyTenantIsolation`, então dentro do contexto do request a query já viria
 * filtrada pelo tenant do ator — e aí a proteção dependeria de um efeito
 * colateral invisível: em qualquer caminho onde o contexto ALS não esteja
 * setado (modo não-estrito, job, chamada interna), o plugin não injeta nada e
 * a checagem evaporaria em silêncio, sem ninguém perceber. Lendo como sistema,
 * o `tenantId` REAL do alvo sempre chega até aqui e a comparação explícita
 * abaixo é a ÚNICA coisa que autoriza a escrita. `runAsSystem` sem essa
 * comparação seria o furo — não a proteção.
 */
async function resolvePolicyTarget(req, body) {
  const scope = resolvePolicyScope(req, body);
  if (!scope.ok) {
    return scope;
  }

  if (scope.scope === 'user') {
    const actorTenant = req.user?.tenantId ?? null;
    const target = await runAsSystem(async () =>
      User.findOne({ _id: scope.userId }, 'tenantId').lean(),
    );
    const targetTenant = target?.tenantId ?? null;
    /* Mesma resposta para "não existe" e "é de outra empresa": distinguir as
     * duas transformaria a rota num enumerador de usuários alheios — bastaria
     * varrer ObjectIds e ler o status. */
    if (!target || (actorTenant && targetTenant !== actorTenant)) {
      return { ok: false, status: 404, error: 'Target user not found' };
    }
  }

  if (scope.scope === 'group') {
    const actorTenant = req.user?.tenantId ?? null;
    /* Empresa DONA do grupo lida sob `runAsSystem` (o model `Group` aplica
     * `applyTenantIsolation`; dentro do contexto do ator a query já viria
     * filtrada e a proteção dependeria desse efeito colateral). A comparação
     * explícita abaixo é a ÚNICA coisa que autoriza a escrita — espelha o
     * caminho de usuário. Ator fixado só encosta em grupo da própria empresa;
     * mesmo 404 de "não existe" para não virar enumerador de grupos alheios. */
    const target = await runAsSystem(async () =>
      Group.findOne({ _id: scope.groupId }, 'tenantId').lean(),
    );
    const targetTenant = target?.tenantId ?? null;
    if (!target || (actorTenant && targetTenant !== actorTenant)) {
      return { ok: false, status: 404, error: 'Target group not found' };
    }
  }

  const filter = {
    scope: scope.scope,
    tenantId: scope.tenantId,
    userId: scope.userId,
    groupId: scope.groupId,
  };
  const bound = assertBoundPolicyFilter(filter);
  if (!bound.ok) {
    logger.error(`[admin/budget] ${bound.error}`);
    return { ok: false, status: 500, error: 'Failed to build a bounded budget policy filter' };
  }

  return { ok: true, filter };
}

/**
 * `timezone` cai direto em `new Intl.DateTimeFormat({ timeZone })` no
 * chokepoint de gasto (`packages/api/src/budget/sync.ts`), que roda a CADA
 * mensagem. Uma string inválida gravada aqui vira `RangeError` lá — negação de
 * serviço para o dono da política. O schema não tem validador para este campo,
 * então `runValidators` não pega: a checagem precisa ser aqui.
 */
function isSupportedTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validação e montagem do `$set` de uma política — compartilhado por
 * `PUT /policies` (uma política) e `POST /override-apply` (lote).
 *
 * Existe como função para que os dois caminhos NUNCA divirjam: um `unlimited`
 * aceito no lote mas recusado no PUT (ou vice-versa) seria uma porta lateral
 * para gravar no banco algo que a validação de um dos caminhos proíbe.
 *
 * `scope` é o nível JÁ resolvido e isolado por `resolvePolicyTarget` — nunca o
 * `scope` cru do body.
 */
function buildPolicyUpdate(body, scope, actorId) {
  const limit = Number(body?.monthlyLimitUsd);
  if (!Number.isFinite(limit) || limit < 0) {
    return { ok: false, status: 400, error: 'monthlyLimitUsd must be a number >= 0' };
  }

  if (body?.timezone != null && !isSupportedTimezone(body.timezone)) {
    return { ok: false, status: 400, error: 'Invalid timezone' };
  }

  /* Liberação explícita (unlimited): permitida a nível de USUÁRIO e de GRUPO.
   * Um teto "sem limite" por empresa ou global teria alcance grande demais
   * para esta versão — a rota recusa em vez de gravar silenciosamente algo
   * que a UI não oferece. */
  const unlimited = body?.unlimited === true;
  if (unlimited && scope !== 'user' && scope !== 'group') {
    return {
      ok: false,
      status: 400,
      error: 'unlimited is only supported for scope "user" or "group"',
    };
  }

  return {
    ok: true,
    update: {
      monthlyLimitUsd: limit,
      /* Guarda igual à dos campos vizinhos, e pelo mesmo motivo. Um PUT que não
       * menciona `unlimited` está editando outra coisa — o teto, o fuso, o
       * aviso. Gravar `false` nesse caso REVOGA uma concessão existente em
       * silêncio e derruba o alvo para US$ 0 efetivo. Revogar continua possível
       * e explícito: mande `unlimited: false`. */
      ...(body?.unlimited != null ? { unlimited } : {}),
      ...(body?.warnThresholdPct != null
        ? { warnThresholdPct: Number(body.warnThresholdPct) }
        : {}),
      ...(body?.timezone ? { timezone: body.timezone } : {}),
      ...(body?.enabled != null ? { enabled: !!body.enabled } : {}),
      updatedBy: actorId,
    },
  };
}

router.get('/policies', requireCapability(SystemCapabilities.READ_BUDGET), async (req, res) => {
  try {
    const actorTenant = req.user?.tenantId;
    /* runAsSystem: a política global não tem tenantId e ficaria invisível de
     * dentro do contexto de um tenant. Defesa em profundidade: BudgetPolicy
     * propositalmente não aplica o plugin de isolamento (ver model), então
     * isto protege contra um throw sob TENANT_ISOLATION_STRICT, não é o
     * filtro que garante o isolamento — quem garante é o filtro abaixo. */
    const all = await runAsSystem(async () => BudgetPolicy.find({}).lean());
    if (!actorTenant) {
      return res.json({ policies: all });
    }

    /* Ator fixado: global + a política da própria empresa são filtráveis por
     * `tenantId` direto. As de USUÁRIO e de GRUPO não — elas têm
     * `tenantId: null` (o tenant mora no `userId`/`groupId`, ver
     * `resolvePolicyScope`), então um filtro só por `tenantId` as descartava
     * TODAS e a rota devolvia, para um admin de empresa, apenas a global e a da
     * própria empresa.
     *
     * Isso não é cosmético: sem a política individual/de grupo aqui, o preview
     * do override em massa nasce VAZIO para um admin de empresa (é desta rota
     * que vem o `_id` de cada política selecionável), e a ação inteira não faz
     * nada sem erro nenhum.
     *
     * Nada de novo é exposto: `GET /usage` já entrega o teto individual e sua
     * origem para os usuários do escopo, `GET /group/:groupId` já entrega o teto
     * próprio de um grupo da empresa, e o `PUT`/`DELETE` já aceita os dois
     * níveis um por um. O que faltava era o id. A empresa de cada documento é
     * resolvida do MESMO jeito que em `/usage` (cascata completa para usuário,
     * `Group.tenantId` para grupo) para que as duas telas nunca discordem sobre
     * de quem é uma política. */
    /* Base do que é visível: global + a política da PRÓPRIA empresa. O `scope` é
     * comparado explicitamente em vez de só `p.tenantId === actorTenant` porque
     * `user`/`group` são adicionados abaixo por caminho próprio — um documento
     * legado de usuário que tivesse `tenantId` gravado casaria nos DOIS e entraria
     * duplicado, e id repetido quebra a seleção do preview (conta duas vezes,
     * duplica chave de lista). */
    const visible = all.filter(
      (p) => p.scope === 'global' || (p.scope === 'tenant' && p.tenantId === actorTenant),
    );

    const userPolicies = all.filter((p) => p.scope === 'user' && p.userId != null);
    const groupPolicies = all.filter((p) => p.scope === 'group' && p.groupId != null);

    /* Uma leitura sob `runAsSystem` de cada vez, nunca em `Promise.all` (ver o
     * comentário longo em `/usage/:userId` sobre escopos de ALS concorrentes). */
    if (userPolicies.length > 0) {
      const users = await runAsSystem(async () =>
        User.find(
          { _id: { $in: userPolicies.map((p) => p.userId) } },
          'tenantId idOnTheSource email',
        ).lean(),
      );
      const tenantResolver = await buildTenantCompanyResolver();
      const tenantByUserId = new Map(
        users.map((u) => [String(u._id), tenantResolver.resolve(u).tenantId]),
      );
      for (const policy of userPolicies) {
        if (tenantByUserId.get(String(policy.userId)) === actorTenant) {
          visible.push(policy);
        }
      }
    }

    if (groupPolicies.length > 0) {
      const groups = await runAsSystem(async () =>
        Group.find({ _id: { $in: groupPolicies.map((p) => p.groupId) } }, 'tenantId').lean(),
      );
      const tenantByGroupId = new Map(groups.map((g) => [String(g._id), g.tenantId ?? null]));
      for (const policy of groupPolicies) {
        if (tenantByGroupId.get(String(policy.groupId)) === actorTenant) {
          visible.push(policy);
        }
      }
    }

    return res.json({ policies: visible });
  } catch (error) {
    logger.error('[admin/budget] falha ao listar políticas', error);
    return res.status(500).json({ error: 'Failed to list budget policies' });
  }
});

/**
 * Política PRÓPRIA de um grupo — para a aba de Orçamento no diálogo de grupo
 * pré-carregar o teto vigente antes de editar. Devolve o teto do PRÓPRIO grupo
 * (não a cascata resolvida): é isso que o admin edita ali. `null` quando o
 * grupo não tem política própria.
 *
 * Isolamento idêntico ao write: lê `Group.tenantId` sob `runAsSystem` e compara
 * à empresa do ator; 404 (igual a "não existe") para grupo de outra empresa —
 * um ator fixado não pode nem ler o orçamento de um grupo alheio.
 */
router.get(
  '/group/:groupId',
  requireCapability(SystemCapabilities.READ_BUDGET),
  async (req, res) => {
    try {
      const { groupId } = req.params;
      if (typeof groupId !== 'string' || !OBJECT_ID_PATTERN.test(groupId)) {
        return res.status(400).json({ error: 'groupId must be a valid ObjectId string' });
      }

      const actorTenant = req.user?.tenantId ?? null;
      const group = await runAsSystem(async () =>
        Group.findOne({ _id: groupId }, 'tenantId').lean(),
      );
      if (!group || (actorTenant && (group.tenantId ?? null) !== actorTenant)) {
        return res.status(404).json({ error: 'Target group not found' });
      }

      const policy = await runAsSystem(async () =>
        BudgetPolicy.findOne({ scope: 'group', groupId }).lean(),
      );

      /* Forma enxuta que a aba consome: teto próprio + unlimited. `null` em
       * `policy` = grupo herda (sem teto próprio). `unlimited` vira `limitUsd`
       * null; caso contrário o valor do teto. */
      const budget = policy
        ? {
            limitUsd: policy.unlimited ? null : policy.monthlyLimitUsd,
            unlimited: !!policy.unlimited,
            warnThresholdPct: policy.warnThresholdPct ?? null,
            timezone: policy.timezone ?? null,
          }
        : { limitUsd: null, unlimited: false, warnThresholdPct: null, timezone: null };

      return res.json({ budget });
    } catch (error) {
      logger.error('[admin/budget] falha ao ler orçamento do grupo', error);
      return res.status(500).json({ error: 'Failed to read group budget' });
    }
  },
);

router.put('/policies', requireCapability(SystemCapabilities.MANAGE_BUDGET), async (req, res) => {
  try {
    const target = await resolvePolicyTarget(req, req.body);
    if (!target.ok) {
      return res.status(target.status).json({ error: target.error });
    }

    const { filter } = target;
    const built = buildPolicyUpdate(req.body, filter.scope, req.user?._id);
    if (!built.ok) {
      return res.status(built.status).json({ error: built.error });
    }
    const { update } = built;

    const policy = await runAsSystem(async () =>
      BudgetPolicy.findOneAndUpdate(
        filter,
        { $set: update, $setOnInsert: filter },
        {
          upsert: true,
          new: true,
          /* Sem isto o Mongoose NÃO roda os validadores do schema em update:
           * `monthlyLimitUsd` negativo e `warnThresholdPct` fora de 1..100
           * entrariam no banco e sairiam do outro lado no cálculo de saldo. */
          runValidators: true,
        },
      ).lean(),
    );

    return res.json({ policy });
  } catch (error) {
    if (error?.name === 'ValidationError' || error?.name === 'CastError') {
      /* Erro de validação é entrada ruim do admin, não falha do servidor:
       * devolver 500 aqui esconderia o motivo real de quem preencheu a tela. */
      return res.status(400).json({ error: error.message });
    }
    logger.error('[admin/budget] falha ao gravar política', error);
    return res.status(500).json({ error: 'Failed to save budget policy' });
  }
});

router.delete(
  '/policies',
  requireCapability(SystemCapabilities.MANAGE_BUDGET),
  async (req, res) => {
    try {
      const target = await resolvePolicyTarget(req, req.body);
      if (!target.ok) {
        return res.status(target.status).json({ error: target.error });
      }
      const result = await runAsSystem(async () => BudgetPolicy.deleteOne(target.filter));
      return res.json({ deletedCount: result?.deletedCount ?? 0 });
    } catch (error) {
      logger.error('[admin/budget] falha ao remover política', error);
      return res.status(500).json({ error: 'Failed to delete budget policy' });
    }
  },
);

/**
 * O cluster suporta transação multi-documento?
 *
 * Detectado a cada aplicação, com o utilitário compartilhado
 * (`packages/data-schemas/src/utils/transactions.ts`), e SEM cache local por dois
 * motivos:
 *
 * 1. O parâmetro de cache do utilitário não serve para cachear: ele só executa a
 *    detecção quando o segundo argumento é `null` — devolver um `true` já
 *    cacheado faz a função responder `false`. (É por isso que
 *    `PermissionService` perde o suporte a transação a partir da segunda
 *    chamada.) Passamos `null` sempre, de propósito.
 * 2. Isto é uma ação administrativa manual e rara, não um caminho de request
 *    quente: as poucas idas ao banco da detecção não têm custo relevante, e
 *    guardar a resposta faria um processo longo continuar apostando na
 *    configuração antiga se o cluster fosse reconfigurado (ex.: DocumentDB
 *    passando a ter replica set).
 */
async function overrideTransactionsAvailable() {
  return getTransactionSupport(mongoose, null);
}

/** Forma restaurável de uma política, para a auditoria (a reversão é manual). */
function auditPolicySnapshot(doc, email) {
  return {
    id: String(doc._id),
    scope: doc.scope,
    tenantId: doc.tenantId ?? null,
    userId: doc.userId != null ? String(doc.userId) : null,
    groupId: doc.groupId != null ? String(doc.groupId) : null,
    ...(email ? { email } : {}),
    monthlyLimitUsd: doc.monthlyLimitUsd ?? null,
    unlimited: !!doc.unlimited,
    warnThresholdPct: doc.warnThresholdPct ?? null,
    timezone: doc.timezone ?? null,
    enabled: doc.enabled !== false,
  };
}

/**
 * Teto do detalhe da auditoria, DERIVADO do teto de ids da requisição — não um
 * número independente.
 *
 * A reversão desta ação é manual, pelo audit log, então todo documento que a rota
 * aceita apagar precisa caber no detalhe: um teto menor que
 * `MAX_OVERRIDE_DELETE_IDS` abriria um buraco silencioso no único caminho de
 * volta. No pior caso são ~20.000 entradas de ~250 bytes ≈ 5MB, bem abaixo do
 * limite de 16MB de um documento do Mongo. O `.slice()` e `detailTruncated`
 * seguem no código como tripwire: se os dois tetos divergirem no futuro, o
 * excesso é cortado e SINALIZADO em vez de estourar o documento — e
 * `recordAdminAudit` engole os próprios erros, então um documento grande demais
 * perderia a auditoria inteira em silêncio.
 */
const AUDIT_DETAIL_LIMIT = MAX_OVERRIDE_DELETE_IDS;

/**
 * Quais dos ids AINDA existem. Releitura barata (só `_id`), usada em dois lugares
 * que precisam da mesma verdade: montar `failed` quando `deleteMany` não fecha a
 * contagem, e descobrir o que realmente saiu quando uma escrita falha no meio.
 */
async function findSurvivingPolicyIds(ids) {
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await runAsSystem(async () =>
    BudgetPolicy.find({ _id: { $in: ids } }, '_id').lean(),
  );
  return new Set(rows.map((row) => String(row._id)));
}

/**
 * Monta a entrada de auditoria do override.
 *
 * Existe como função porque é chamada nos DOIS desfechos: o lote que deu certo e
 * o que falhou no meio. O segundo é o que mais importa — sem transação, uma falha
 * depois dos deletes deixa políticas de billing apagadas e nenhum outro registro
 * do que saiu. A reversão desta ação é manual, pelo audit log; se ele não é
 * escrito exatamente no caso em que algo deu errado, não existe reversão.
 */
function buildOverrideAuditEntry({
  req,
  filter,
  update,
  requestedCount,
  deletedDocs,
  deletedCount,
  skipped,
  failed,
  emailByUserId,
  outcome,
  errorMessage,
}) {
  /* Tally de `skipped` por motivo. As contagens totais não bastam para a
   * pergunta que importa depois: o cliente mandou ids FORA do alcance? Um
   * `tenant-mismatch` ou `not-a-current-group-member` recorrente é o sinal de
   * que algo está montando a lista com documentos que o ator não alcança —
   * exatamente o que a reverificação existe para barrar. Tally, e não a lista de
   * ids: responde a pergunta sem dobrar o tamanho do documento. As chaves são
   * constantes deste arquivo, nunca entrada do cliente. */
  const skippedByReason = {};
  for (const entry of skipped) {
    skippedByReason[entry.reason] = (skippedByReason[entry.reason] ?? 0) + 1;
  }

  return {
    action: 'budget.override',
    actorId: actorIdFor(req.user),
    actorName: actorNameFor(req.user),
    targetPrincipalType: filter.scope,
    targetPrincipalId: filter.tenantId ?? filter.groupId ?? 'global',
    tenantId: req.user?.tenantId,
    capability: SystemCapabilities.MANAGE_BUDGET,
    metadata: {
      outcome,
      ...(errorMessage ? { error: errorMessage } : {}),
      scope: filter.scope,
      tenantId: filter.tenantId,
      groupId: filter.groupId,
      appliedPolicy: {
        monthlyLimitUsd: update.monthlyLimitUsd,
        unlimited: update.unlimited ?? null,
        warnThresholdPct: update.warnThresholdPct ?? null,
        timezone: update.timezone ?? null,
        enabled: update.enabled ?? null,
      },
      requestedCount,
      deletedCount,
      skippedCount: skipped.length,
      skippedByReason,
      failedCount: failed.length,
      detailTruncated: deletedDocs.length > AUDIT_DETAIL_LIMIT,
      /* Forma RESTAURÁVEL de cada política apagada: sem os valores antigos aqui,
       * a reversão manual não tem de onde partir. */
      deletedPolicies: deletedDocs
        .slice(0, AUDIT_DETAIL_LIMIT)
        .map((doc) =>
          auditPolicySnapshot(
            doc,
            doc.userId != null ? emailByUserId.get(String(doc.userId)) : undefined,
          ),
        ),
    },
  };
}

/**
 * Reverifica NO SERVIDOR, documento por documento, quais das políticas pedidas
 * estão de fato dentro do alcance do nível alvo.
 *
 * Esta função é a barreira da feature. `deletePolicyIds` chega do cliente e é
 * tratado como PEDIDO, nunca como autorização: o preview roda no navegador do
 * admin e pode ter sido montado com qualquer id — inclusive de outra empresa.
 * Um id que não passa por aqui vai para `skipped` e NUNCA é apagado.
 *
 * Fail-closed em todo caminho de dúvida: documento cujo usuário/grupo não pode
 * mais ser lido (removido, id corrompido) é `skipped`, não apagado — não dá
 * para provar pertencimento sem o documento.
 *
 * As regras espelham `resolvePolicyTarget`/`assertBoundPolicyFilter`, só em
 * lote:
 *  - alvo `global`: alcança `tenant`/`group`/`user`, sem checagem extra. Só
 *    admin global chega aqui (`resolvePolicyScope` devolve 403 para ator fixado
 *    pedindo `scope:'global'`), e por definição ele já alcança todas as empresas.
 *  - alvo `tenant`: `group` precisa ter `Group.tenantId` igual ao alvo; `user`
 *    precisa RESOLVER para o alvo pela cascata completa de empresa (a mesma
 *    `buildTenantCompanyResolver` do `/usage` e do backfill).
 *  - alvo `group`: só `user`, e só membro ATUAL do grupo — a lista de membros é
 *    relida AGORA, não no preview: membership muda entre abrir a tela e
 *    confirmar.
 */
async function resolveOverrideReach(filter, docs) {
  const reach = OVERRIDE_REACH[filter.scope] ?? [];
  const allowed = [];
  const skipped = [];
  const emailByUserId = new Map();

  /* Primeiro corte: o documento é de um nível MAIS ESPECÍFICO que o alvo? Isto
   * também impede que o override apague a própria política do nível alvo (ou a
   * global, a partir da global). */
  const candidates = [];
  for (const doc of docs) {
    if (!reach.includes(doc.scope)) {
      skipped.push({ id: String(doc._id), reason: 'scope-not-more-specific' });
      continue;
    }
    candidates.push(doc);
  }

  if (candidates.length === 0) {
    return { allowed, skipped, emailByUserId };
  }

  const userDocs = candidates.filter((d) => d.scope === 'user');
  const groupDocs = candidates.filter((d) => d.scope === 'group');

  /* Uma leitura sob `runAsSystem` de cada vez, NUNCA em `Promise.all`: escopos
   * de AsyncLocalStorage concorrentes se intercalam e uma query que aplica
   * `applyTenantIsolation` pode acabar rodando fora do contexto de sistema (ver
   * o comentário longo em `/usage/:userId`). Aqui isso silenciaria a
   * reverificação — o pior lugar possível. */

  /* Usuários dos documentos candidatos: lidos para TODO alvo, inclusive global,
   * ANTES de qualquer atalho. Duas coisas saem daqui e não se pode trocar uma
   * pela outra:
   *   1. `emailByUserId`, que vai para o snapshot da auditoria. A reversão desta
   *      ação é manual, pelo audit log, então o log precisa ser autossuficiente
   *      — e o override GLOBAL é o de maior alcance possível (potencialmente
   *      milhares de políticas, de todas as empresas, de uma vez). Era
   *      exatamente esse caminho que saía sem e-mail: o alvo global retornava
   *      antes desta leitura.
   *   2. `userById` + a empresa resolvida, que só o alvo `tenant`/`group` usa
   *      para VERIFICAR pertencimento.
   * `email` também é insumo do degrau de domínio de `resolveTenant`, então a
   * projeção serve aos dois propósitos. */
  const userById = new Map();
  if (userDocs.length > 0) {
    const userIds = [
      ...new Set(userDocs.map((d) => (d.userId != null ? String(d.userId) : ''))),
    ].filter((id) => OBJECT_ID_PATTERN.test(id));
    const users =
      userIds.length > 0
        ? await runAsSystem(async () =>
            User.find({ _id: { $in: userIds } }, 'email tenantId idOnTheSource').lean(),
          )
        : [];
    for (const user of users) {
      userById.set(String(user._id), user);
      if (user.email) {
        emailByUserId.set(String(user._id), user.email);
      }
    }
  }

  /* Alvo global não tem verificação de pertencimento a fazer: só admin global
   * chega aqui (`resolvePolicyScope` devolve 403 para ator fixado pedindo
   * `scope:'global'`) e por definição ele alcança todas as empresas. Sai daqui
   * SEM montar o resolvedor de empresa de propósito — ele lê a coleção de grupos
   * inteira e não seria usado para nada. */
  if (filter.scope === 'global') {
    return { allowed: candidates, skipped, emailByUserId };
  }

  /* Empresa pela cascata COMPLETA (tenantId gravado → domínio → grupo), a
   * mesma função do `/usage`, do backfill e do SCIM. Usar só `User.tenantId`
   * aqui deixaria de fora quem veio do SCIM e nunca logou — exatamente a
   * população que o preview mostra. */
  const tenantResolver = userDocs.length > 0 ? await buildTenantCompanyResolver() : null;

  let targetGroup = null;
  let targetMemberKeys = null;
  if (filter.scope === 'group') {
    targetGroup = await runAsSystem(async () =>
      Group.findOne({ _id: filter.groupId }, 'tenantId memberIds').lean(),
    );
    if (!targetGroup) {
      for (const doc of candidates) {
        skipped.push({ id: String(doc._id), reason: 'group-not-found' });
      }
      return { allowed, skipped, emailByUserId };
    }
    targetMemberKeys = groupMemberKeySet(targetGroup);
  }

  const groupById = new Map();
  if (groupDocs.length > 0) {
    const groupIds = [
      ...new Set(groupDocs.map((d) => (d.groupId != null ? String(d.groupId) : ''))),
    ].filter((id) => OBJECT_ID_PATTERN.test(id));
    const groups =
      groupIds.length > 0
        ? await runAsSystem(async () => Group.find({ _id: { $in: groupIds } }, 'tenantId').lean())
        : [];
    for (const group of groups) {
      groupById.set(String(group._id), group);
    }
  }

  for (const doc of candidates) {
    const id = String(doc._id);

    if (doc.scope === 'group') {
      const group = groupById.get(doc.groupId != null ? String(doc.groupId) : '');
      if (!group) {
        skipped.push({ id, reason: 'group-not-found' });
        continue;
      }
      if ((group.tenantId ?? null) !== filter.tenantId) {
        skipped.push({ id, reason: 'tenant-mismatch' });
        continue;
      }
      allowed.push(doc);
      continue;
    }

    if (doc.scope === 'user') {
      const user = userById.get(doc.userId != null ? String(doc.userId) : '');
      if (!user) {
        skipped.push({ id, reason: 'user-not-found' });
        continue;
      }
      const company = tenantResolver.resolve(user).tenantId;

      if (filter.scope === 'tenant') {
        /* Empresa resolvida nula NÃO é "de todo mundo": é de ninguém, e um
         * override de empresa não a alcança. Mesmo fail-closed do `PUT`. */
        if (company !== filter.tenantId) {
          skipped.push({ id, reason: 'tenant-mismatch' });
          continue;
        }
        allowed.push(doc);
        continue;
      }

      if (!isGroupBudgetMember(targetGroup, targetMemberKeys, { ...user, tenantId: company })) {
        skipped.push({ id, reason: 'not-a-current-group-member' });
        continue;
      }
      allowed.push(doc);
      continue;
    }

    /* Nível que o alcance declara mas esta função não sabe verificar. Não
     * deveria acontecer com o `OVERRIDE_REACH` atual; se um nível novo for
     * adicionado lá e esquecido aqui, o comportamento seguro é NÃO apagar. */
    skipped.push({ id, reason: 'unverifiable-scope' });
  }

  return { allowed, skipped, emailByUserId };
}

/**
 * Override em massa: grava a política do nível alvo e apaga, no mesmo pedido,
 * as políticas mais específicas SELECIONADAS que estão dentro do alcance dele.
 *
 * Não muda a cascata (`packages/api/src/budget/resolve.ts`) nem a precedência:
 * quem perde a política própria volta a herdar do próximo nível, exatamente
 * como quem nunca teve uma. É uma ferramenta de escrita em lote — o `apply` de
 * uma seleção que o admin fez no preview (`GET /policies` + `GET /usage`).
 */
router.post(
  '/override-apply',
  requireCapability(SystemCapabilities.MANAGE_BUDGET),
  async (req, res) => {
    try {
      /* Mesma resolução de nível/alvo e as MESMAS respostas 400/403/404 do
       * `PUT /policies` — inclusive o 403 para ator fixado pedindo
       * `scope:'global'`. */
      const target = await resolvePolicyTarget(req, req.body?.target);
      if (!target.ok) {
        return res.status(target.status).json({ error: target.error });
      }
      const { filter } = target;

      if (!OVERRIDE_REACH[filter.scope]) {
        return res
          .status(400)
          .json({ error: 'override is not supported for scope "user" (no more specific level)' });
      }

      const built = buildPolicyUpdate(req.body?.target, filter.scope, req.user?._id);
      if (!built.ok) {
        return res.status(built.status).json({ error: built.error });
      }

      const requestedIds = req.body?.deletePolicyIds;
      if (!Array.isArray(requestedIds)) {
        return res.status(400).json({ error: 'deletePolicyIds must be an array' });
      }
      if (requestedIds.length > MAX_OVERRIDE_DELETE_IDS) {
        return res
          .status(400)
          .json({ error: `deletePolicyIds must not exceed ${MAX_OVERRIDE_DELETE_IDS} entries` });
      }

      const skipped = [];
      const failed = [];

      /* Ids não-string / não-ObjectId nunca chegam ao filtro do Mongo: `{$ne:
       * null}` ou um array viraria OPERADOR e alargaria o `$in` para além do
       * que foi pedido. Entram em `skipped` em vez de derrubar o lote. */
      const validIds = [];
      const seen = new Set();
      for (const raw of requestedIds) {
        if (typeof raw !== 'string' || !OBJECT_ID_PATTERN.test(raw)) {
          skipped.push({ id: typeof raw === 'string' ? raw : null, reason: 'invalid-id' });
          continue;
        }
        if (seen.has(raw)) {
          continue;
        }
        seen.add(raw);
        validIds.push(raw);
      }

      const docs =
        validIds.length > 0
          ? await runAsSystem(async () => BudgetPolicy.find({ _id: { $in: validIds } }).lean())
          : [];
      const foundIds = new Set(docs.map((d) => String(d._id)));
      /* Já não existe: outra sessão apagou entre o preview e o apply. É falha
       * pontual, não erro do lote — o resultado desejado para esse id já vale. */
      for (const id of validIds) {
        if (!foundIds.has(id)) {
          failed.push({ id, reason: 'not-found' });
        }
      }

      const reach = await resolveOverrideReach(filter, docs);
      skipped.push(...reach.skipped);
      const deletableIds = reach.allowed.map((d) => String(d._id));

      let deletedCount = 0;
      let policy = null;
      const notDeleted = new Set();

      const transactional = await overrideTransactionsAvailable();
      let session = null;
      /* O erro é CAPTURADO em vez de propagado direto: antes de responder 500 é
       * preciso auditar o que já saiu (ver abaixo), e essa auditoria faz uma
       * leitura própria — que não deve rodar com a sessão ainda aberta. */
      let writeError = null;
      try {
        if (transactional) {
          session = await mongoose.startSession();
          session.startTransaction();
        }
        const sessionOptions = session ? { session } : {};

        if (deletableIds.length > 0) {
          const result = await runAsSystem(async () =>
            BudgetPolicy.deleteMany({ _id: { $in: deletableIds } }, sessionOptions),
          );
          deletedCount = result?.deletedCount ?? 0;
        }

        /* A upsert do nível alvo roda POR ÚLTIMO, depois dos deletes (decisão do
         * plano). Sem transação, o pior caso de uma falha no meio é "alguns
         * indivíduos já perderam a política própria e o teto novo do nível alvo
         * ainda não foi gravado" — e como `resolveBudget` falha FECHADA (teto 0
         * sem política em nenhum nível), isso é bloqueio temporário, nunca
         * orçamento a mais liberado. `skipped`/`failed` explícitos na resposta
         * deixam o admin rodar de novo; a operação é idempotente. */
        policy = await runAsSystem(async () =>
          BudgetPolicy.findOneAndUpdate(
            filter,
            { $set: built.update, $setOnInsert: filter },
            {
              upsert: true,
              new: true,
              /* Sem isto o Mongoose NÃO roda os validadores do schema em update
               * — o mesmo motivo do `PUT /policies`. */
              runValidators: true,
              ...sessionOptions,
            },
          ).lean(),
        );

        if (session) {
          await session.commitTransaction();
        }
      } catch (error) {
        if (session) {
          try {
            await session.abortTransaction();
          } catch (abortError) {
            logger.error('[admin/budget] falha ao abortar transação do override', abortError);
          }
        }
        writeError = error;
      } finally {
        if (session) {
          await session.endSession();
        }
      }

      /* Falha de escrita: auditar ANTES de responder 500.
       *
       * Sem transação, um erro depois dos deletes deixa políticas de billing
       * apagadas — e a resposta 500 é o único sinal disso. Como a reversão desta
       * ação é manual, pelo audit log, não escrever o log exatamente no caso em
       * que algo deu errado é o mesmo que não ter reversão.
       *
       * O que saiu de fato é descoberto pela releitura, não estimado: com
       * transação abortada nada saiu; sem transação, saiu o que não sobreviveu.
       * A releitura é best-effort — se ela também falhar, audita com o que se
       * sabe em vez de perder o registro, e o erro ORIGINAL é o que propaga. */
      if (writeError) {
        let deletedDocs = [];
        try {
          const survivors = await findSurvivingPolicyIds(deletableIds);
          deletedDocs = reach.allowed.filter((d) => !survivors.has(String(d._id)));
        } catch (readError) {
          logger.error(
            '[admin/budget] não foi possível apurar o que o override apagou antes da falha',
            readError,
          );
        }
        recordAdminAudit(
          buildOverrideAuditEntry({
            req,
            filter,
            update: built.update,
            requestedCount: requestedIds.length,
            deletedDocs,
            deletedCount: deletedDocs.length,
            skipped,
            failed,
            emailByUserId: reach.emailByUserId,
            outcome: 'failed',
            errorMessage: writeError?.message,
          }),
        );
        throw writeError;
      }

      /* `deleteMany` não diz QUAIS ids sobraram. Quando a contagem não fecha,
       * uma releitura identifica os que resistiram, para que `failed` seja
       * verdade em vez de estimativa. */
      if (deletableIds.length > 0 && deletedCount !== deletableIds.length) {
        const survivors = await findSurvivingPolicyIds(deletableIds);
        for (const id of survivors) {
          notDeleted.add(id);
          failed.push({ id, reason: 'not-deleted' });
        }
      }

      const deletedDocs = reach.allowed.filter((d) => !notDeleted.has(String(d._id)));

      recordAdminAudit(
        buildOverrideAuditEntry({
          req,
          filter,
          update: built.update,
          requestedCount: requestedIds.length,
          deletedDocs,
          deletedCount,
          skipped,
          failed,
          emailByUserId: reach.emailByUserId,
          outcome: 'applied',
        }),
      );

      return res.json({ policy, deletedCount, skipped, failed });
    } catch (error) {
      if (error?.name === 'ValidationError' || error?.name === 'CastError') {
        return res.status(400).json({ error: error.message });
      }
      logger.error('[admin/budget] falha ao aplicar override de orçamento', error);
      return res.status(500).json({ error: 'Failed to apply budget override' });
    }
  },
);

/**
 * Monta uma linha de `usage` a partir do usuário (já com a empresa resolvida
 * pela cascata), do seu `Balance` e das políticas visíveis. É a MESMA forma
 * devolvida em lote por `GET /usage` e individualmente por `GET /usage/:userId`
 * — extraída para que as duas nunca divirjam no cálculo de teto/origem/blocked.
 *
 * `null` (nunca `0`) em campo numérico significa "nunca teve saldo/teto
 * materializado": as duas coisas levam o admin a decisões opostas.
 */
function buildUsageRow(user, balance, indexed, groupPolicy = null) {
  const userId = String(user._id);
  const tenantId = user.tenantId ?? null;
  const { globalPolicy, tenantPolicyByTenant, userPolicyByUserId } = indexed;

  const resolution = resolveBudget({
    user: userPolicyByUserId.get(userId) ?? null,
    group: groupPolicy ?? null,
    tenant: tenantId ? (tenantPolicyByTenant.get(tenantId) ?? null) : null,
    global: globalPolicy,
  });

  const remainingCredits = balance?.tokenCredits ?? null;
  const periodLimit = balance?.periodLimit ?? null;
  const limitUsd = resolution.unlimited ? null : resolution.limitUsd;

  /* "Bloqueado" = sem crédito para usar, derivado do teto EFETIVO (cascata
   * usuário → empresa → global), não do saldo materializado. São dois casos:
   *   1) teto efetivo de US$ 0 — não pode gastar nada, mesmo que nunca tenha
   *      logado. Inclui a AUSÊNCIA de política: fail-closed, o padrão do produto
   *      é começar bloqueado (resolveBudget devolve limitUsd 0, source 'none').
   *   2) já consumiu 100%+ de uma cota materializada (> 0).
   * Liberação explícita (`unlimited`, só usuário) NUNCA bloqueia — é o único
   * jeito de `limitUsd` ser null e de escapar do piso. */
  const blocked =
    !resolution.unlimited &&
    (limitUsd === 0 ||
      (periodLimit != null &&
        periodLimit > 0 &&
        remainingCredits != null &&
        remainingCredits <= 0));

  return {
    userId,
    name: user.name ?? '',
    email: user.email,
    tenantId,
    remainingCredits,
    periodLimit,
    limitUsd,
    limitSource: resolution.source === 'none' ? null : resolution.source,
    unlimited: resolution.unlimited,
    lastPeriodReset: balance?.lastPeriodReset ?? null,
    blocked,
  };
}

/**
 * Lê UM grupo já autorizado para o ator, ou `null`.
 *
 * `runAsSystem` porque o model `Group` aplica `applyTenantIsolation` e dentro do
 * contexto do ator a query já viria filtrada — a proteção passaria a depender
 * desse efeito colateral invisível. A comparação explícita abaixo é a ÚNICA
 * coisa que autoriza. Mesmo `null` para "não existe" e "é de outra empresa":
 * distinguir os dois transformaria o caller num enumerador de grupos alheios.
 * Espelha `resolvePolicyTarget` e `GET /group/:groupId`.
 */
async function loadAuthorizedGroup(actorTenant, groupId, projection) {
  const group = await runAsSystem(async () => Group.findOne({ _id: groupId }, projection).lean());
  if (!group || (actorTenant && (group.tenantId ?? null) !== actorTenant)) {
    return null;
  }
  return group;
}

/**
 * Chaves de membro do grupo, como Set. `Group.memberIds` NÃO guarda `_id`:
 * segue a convenção `idOnTheSource || _id` (ver `tenantResolution.js` e
 * `packages/api/src/scim/service/groups.ts`).
 */
function groupMemberKeySet(group) {
  return new Set(Array.isArray(group?.memberIds) ? group.memberIds : []);
}

/**
 * O usuário é membro ATUAL do grupo, para efeito de ORÇAMENTO?
 *
 * Duas condições, e a segunda é isolamento: além de estar em `memberIds`, a
 * empresa do grupo tem de bater com a empresa RESOLVIDA do usuário — um grupo
 * de outra empresa com o usuário no `memberIds` não empresta nem toma teto.
 *
 * A regra é EXATAMENTE a de `resolveGroupPoliciesForUsers` (inclusive o caso
 * `userTenant` nulo, que NÃO é descartado: quem não tem empresa resolvida
 * recebe legitimamente o teto do grupo hoje, então o override do grupo também
 * o alcança). Duas respostas diferentes para "este grupo manda no orçamento
 * desta pessoa?" fariam o preview e o apply discordarem da cascata.
 *
 * `user.tenantId` precisa ser a empresa JÁ RESOLVIDA pela cascata completa,
 * não o campo cru do documento.
 */
function isGroupBudgetMember(group, memberKeys, user) {
  const memberKey = user?.idOnTheSource || String(user?._id ?? '');
  if (!memberKeys.has(memberKey)) {
    return false;
  }
  const userTenant = user?.tenantId ?? null;
  if (userTenant && (group?.tenantId ?? null) !== userTenant) {
    return false;
  }
  return true;
}

/**
 * Versão em LOTE de `resolveGroupPolicyForUser` para o `/usage` (todos os
 * usuários do escopo), sem N+1: uma leitura de grupos + uma de políticas de
 * grupo, desempate em memória. Cada usuário recebe a política do grupo mais
 * generoso ENTRE OS SEUS GRUPOS DA PRÓPRIA EMPRESA — o casamento por
 * `memberKey` + `tenantId` do usuário impede que um grupo de outra empresa
 * (mesmo com o usuário no memberIds) empreste seu teto.
 *
 * `users` já vem com a empresa resolvida em `tenantId` e com `idOnTheSource`
 * quando disponível.
 */
async function resolveGroupPoliciesForUsers(users) {
  const result = new Map();
  if (users.length === 0) {
    return result;
  }

  // tenantId + memberKey -> userId. idOnTheSource is not globally unique.
  const scopedMemberKey = (tenantId, memberKey) => JSON.stringify([tenantId ?? null, memberKey]);
  const memberKeyToUserId = new Map();
  const memberKeys = new Set();
  for (const user of users) {
    const memberKey = user.idOnTheSource || String(user._id);
    memberKeys.add(memberKey);
    memberKeyToUserId.set(scopedMemberKey(user.tenantId, memberKey), String(user._id));
  }

  const groups = await runAsSystem(async () =>
    Group.find({ memberIds: { $in: [...memberKeys] } }, '_id tenantId memberIds').lean(),
  );
  if (groups.length === 0) {
    return result;
  }

  const groupPolicies = await runAsSystem(async () =>
    BudgetPolicy.find({ scope: 'group', groupId: { $in: groups.map((g) => g._id) } }).lean(),
  );
  const policyByGroupId = new Map(groupPolicies.map((p) => [String(p.groupId), p]));

  const userTenantById = new Map(users.map((u) => [String(u._id), u.tenantId ?? null]));
  // userId -> políticas de grupo candidatas (só grupos da empresa do usuário).
  const candidatesByUserId = new Map();
  for (const group of groups) {
    const policy = policyByGroupId.get(String(group._id));
    if (!policy) {
      continue;
    }
    for (const memberKey of group.memberIds ?? []) {
      const userId = memberKeyToUserId.get(scopedMemberKey(group.tenantId, memberKey));
      if (!userId) {
        continue;
      }
      /* ISOLAMENTO: só conta o grupo se a empresa dele bate com a do usuário.
       * Um grupo de outra empresa com o usuário no memberIds não empresta teto. */
      const userTenant = userTenantById.get(userId) ?? null;
      if (userTenant && (group.tenantId ?? null) !== userTenant) {
        continue;
      }
      const list = candidatesByUserId.get(userId);
      if (list) {
        list.push(policy);
      } else {
        candidatesByUserId.set(userId, [policy]);
      }
    }
  }

  for (const [userId, candidates] of candidatesByUserId) {
    result.set(userId, pickMostGenerousGroupPolicy(candidates));
  }
  return result;
}

/**
 * Política de grupo MAIS GENEROSA para um usuário, para a EXIBIÇÃO no painel de
 * orçamento (a mesma regra e desempate do chat, reusando
 * `pickMostGenerousGroupPolicy` de `~/models/budgetSync`). Restrita aos grupos
 * da empresa do usuário (`tenantId`): o desempate nunca pode olhar grupo de
 * outra empresa. Roda sob `runAsSystem` (o model `Group` aplica isolamento).
 *
 * `user` deve ter `_id` e (opcionalmente) `idOnTheSource` — a chave de
 * `Group.memberIds` é `idOnTheSource || _id`.
 */
async function resolveGroupPolicyForUser(user, tenantId) {
  const memberKey = user.idOnTheSource || String(user._id);
  const groupFilter = { memberIds: memberKey, tenantId: tenantId ?? null };
  const groups = await runAsSystem(async () => Group.find(groupFilter, '_id').lean());
  if (groups.length === 0) {
    return null;
  }
  const groupIds = groups.map((g) => g._id);
  const groupPolicies = await runAsSystem(async () =>
    BudgetPolicy.find({ scope: 'group', groupId: { $in: groupIds } }).lean(),
  );
  return pickMostGenerousGroupPolicy(groupPolicies);
}

/**
 * Indexa as políticas visíveis nos três níveis da cascata, uma vez, para que
 * `buildUsageRow` resolva cada usuário em memória sem varrer a lista.
 *
 * Hoje os dois callers pré-filtram `policies` inline e passam
 * `scopedTenant: undefined` — o pré-filtro do caller é a fonte da verdade.
 * `scopedTenant`/`userIdsInScope` existem para que a função continue correta
 * se um caller futuro passar um valor real: políticas `scope: 'user'` têm
 * `tenantId: null` (o tenant mora no `userId`, ver `resolvePolicyScope`),
 * então só o filtro por `tenantId` as descartaria todas. `userIdsInScope`
 * (quando fornecido) mantém a política individual de quem está no escopo, do
 * mesmo jeito que o pré-filtro inline da rota de lista.
 */
function indexVisiblePolicies(policies, scopedTenant, userIdsInScope = null) {
  const visiblePolicies = scopedTenant
    ? policies.filter(
        (p) =>
          p.scope === 'global' ||
          (p.scope === 'user' && userIdsInScope != null && userIdsInScope.has(String(p.userId))) ||
          p.tenantId === scopedTenant,
      )
    : policies;

  return {
    globalPolicy: visiblePolicies.find((p) => p.scope === 'global') ?? null,
    tenantPolicyByTenant: new Map(
      visiblePolicies.filter((p) => p.scope === 'tenant').map((p) => [p.tenantId, p]),
    ),
    userPolicyByUserId: new Map(
      visiblePolicies.filter((p) => p.scope === 'user').map((p) => [String(p.userId), p]),
    ),
  };
}

/**
 * Teto/consumo de UM usuário — a mesma linha do `/usage`, para a tela de
 * detalhe do usuário no painel pré-carregar o teto vigente e a origem antes de
 * editar. Existe como rota própria (em vez de o painel puxar o `/usage`
 * inteiro e achar a linha) porque `/usage` devolve todos os ~3655 usuários do
 * escopo.
 *
 * ISOLAMENTO: o `tenantId` REAL do alvo é lido sob `runAsSystem` (o model
 * `User` aplica `applyTenantIsolation`; dentro do contexto do ator a query já
 * viria filtrada e a checagem dependeria desse efeito colateral invisível).
 * A empresa é resolvida pela cascata COMPLETA — a mesma de `/usage` e do
 * backfill — e comparada explicitamente contra a do ator fixado. Ator fixado
 * só alcança quem é da própria empresa; a MESMA resposta 404 é usada para "não
 * existe" e "é de outra empresa", senão a rota vira um enumerador de usuários
 * alheios. Esta comparação explícita é a ÚNICA coisa que autoriza a leitura —
 * `runAsSystem` sem ela seria o furo, não a proteção. Espelha
 * `resolvePolicyTarget`.
 */
router.get(
  '/usage/:userId',
  requireCapability(SystemCapabilities.READ_BUDGET),
  async (req, res) => {
    try {
      const { userId } = req.params;
      if (typeof userId !== 'string' || !OBJECT_ID_PATTERN.test(userId)) {
        return res.status(400).json({ error: 'userId must be a valid ObjectId string' });
      }

      const actorTenant = req.user?.tenantId ?? null;

      /* Uma leitura sob `runAsSystem` de cada vez: rodar dois `runAsSystem`
       * concorrentes dentro do mesmo `Promise.all` deixa os escopos de
       * AsyncLocalStorage se intercalarem, e a query de `User` (que aplica
       * `applyTenantIsolation`) pode executar SEM o contexto de sistema ativo —
       * o plugin então filtra o alvo e a rota devolve 404 para um usuário que
       * existe. `buildTenantCompanyResolver` abre o próprio `runAsSystem` para
       * ler grupos, então ele não pode compartilhar o `Promise.all` com a leitura
       * do alvo. Lê o alvo primeiro, sozinho; resolver e políticas depois. */
      const target = await runAsSystem(async () =>
        User.findOne({ _id: userId }, 'name email tenantId idOnTheSource').lean(),
      );

      if (!target) {
        return res.status(404).json({ error: 'Target user not found' });
      }

      const tenantResolver = await buildTenantCompanyResolver();
      const policies = await runAsSystem(async () => BudgetPolicy.find({}).lean());

      const company = tenantResolver.resolve(target).tenantId;
      /* GATE DE ISOLAMENTO: ator fixado só encosta em quem resolve para a
       * própria empresa. Mesmo 404 de "não existe" — não distinguir as duas
       * evita enumeração. */
      if (actorTenant && company !== actorTenant) {
        return res.status(404).json({ error: 'Target user not found' });
      }

      const balance = await runAsSystem(async () =>
        Balance.findOne(
          { user: target._id },
          'user tokenCredits periodLimit lastPeriodReset tenantId',
        ).lean(),
      );

      /* Visibilidade idêntica ao `/usage` em lote, mas para UM alvo: global + a
       * política da empresa do escopo + a política DESTE usuário. Políticas de
       * usuário têm `tenantId: null` (o tenant mora no `userId`, ver
       * `resolvePolicyScope`), então não podem ser filtradas por `tenantId`;
       * restringir a `p.userId === target._id` mantém o índice enxuto e nunca
       * traz política de outro usuário. O alvo já passou pelo gate de isolamento
       * acima, então a política dele é legitimamente sua. */
      const targetId = String(target._id);
      const visiblePolicies = actorTenant
        ? policies.filter(
            (p) =>
              p.scope === 'global' ||
              (p.scope === 'user' && String(p.userId) === targetId) ||
              p.tenantId === actorTenant,
          )
        : policies;
      const indexed = indexVisiblePolicies(visiblePolicies, undefined);

      /* Nível de GRUPO: a política de grupo mais generosa dos grupos DESTE alvo
       * (mesma regra e desempate do chat, via `pickMostGenerousGroupPolicy`),
       * restrita aos grupos da empresa do alvo — o gate de isolamento acima já
       * garante que `company` é a empresa que o ator pode ver. */
      const groupPolicy = await resolveGroupPolicyForUser(target, company);
      const usage = buildUsageRow({ ...target, tenantId: company }, balance, indexed, groupPolicy);

      return res.json({ usage });
    } catch (error) {
      logger.error('[admin/budget] falha ao ler consumo do usuário', error);
      return res.status(500).json({ error: 'Failed to read budget usage' });
    }
  },
);

router.get('/usage', requireCapability(SystemCapabilities.READ_BUDGET), async (req, res) => {
  try {
    /* resolveTenantScope (~/server/utils/tenantScope, compartilhado com
     * analytics.js): ator fixado sempre vê só a própria empresa, mesmo que
     * mande ?tenantId=outra — a query só é considerada quando NÃO há
     * tenantId no ator, e mesmo assim só se for um slug válido; do
     * contrário o resultado é "todas as empresas", não erro. */
    const scopedTenant = resolveTenantScope(req);

    /* Filtro OPCIONAL por grupo, para o preview de override em `group`: sem ele
     * não há como listar "usuários deste grupo com seu limitSource resolvido"
     * (`GET /group/:groupId` devolve só o teto próprio do grupo).
     *
     * Lido e autorizado ANTES do Promise.all abaixo, sozinho: dois
     * `runAsSystem` concorrentes dentro do mesmo `Promise.all` deixam os
     * escopos de AsyncLocalStorage se intercalarem e uma query que aplica
     * `applyTenantIsolation` pode rodar SEM o contexto de sistema ativo (ver o
     * comentário longo em `/usage/:userId`). */
    let group = null;
    if (req.query?.groupId != null) {
      const requested = req.query.groupId;
      if (typeof requested !== 'string' || !OBJECT_ID_PATTERN.test(requested)) {
        return res.status(400).json({ error: 'groupId must be a valid ObjectId string' });
      }
      group = await loadAuthorizedGroup(
        req.user?.tenantId ?? null,
        requested,
        'tenantId memberIds',
      );
      if (!group) {
        return res.status(404).json({ error: 'Target group not found' });
      }
    }
    const groupMemberKeys = group ? groupMemberKeySet(group) : null;

    /* Parte de User, não de Balance: quem nunca gastou não tem documento de
     * Balance e por isso não podia aparecer na tabela — exatamente a
     * população que o admin precisa ver para definir um teto. O filtro por
     * tenantId aqui resolve o escopo já decidido acima (User aplica o
     * plugin de isolamento por tenant). */
    const filter = scopedTenant ? { tenantId: scopedTenant } : {};

    const [stampedUsers, unstampedUsers, tenantResolver, policies] = await Promise.all([
      User.find(filter, 'name email tenantId idOnTheSource').lean(),
      /* Segunda leitura, DELIBERADA: `tenantId` só é carimbado no login (a
       * strategy do SAML) e pelo backfill, então quem foi provisionado por
       * SCIM e nunca logou tem `tenantId: null` e não aparece no filtro acima
       * — era por isso que o filtro por empresa mostrava 1 pessoa numa
       * empresa com dezenas. `{ tenantId: null }` no Mongo casa tanto com o
       * campo nulo quanto com o campo AUSENTE, que é a semântica desejada.
       *
       * `runAsSystem` é obrigatório: `User` aplica `applyTenantIsolation` e,
       * dentro do contexto de um ator com empresa, o plugin injetaria
       * `.where({ tenantId: 'empresa-a' })` por cima de `{ tenantId: null }`
       * — filtro contraditório, zero resultados, bug de volta em silêncio.
       * Isto NÃO alarga o que o ator enxerga: esta leitura traz só quem não
       * tem empresa gravada (nunca alguém de outra empresa), e o gate de
       * isolamento por empresa resolvida está logo abaixo.
       *
       * `idOnTheSource` é a chave de `Group.memberIds` e as DUAS leituras a
       * pedem. Para derivar EMPRESA ela só interessa a quem não tem `tenantId`
       * — mas o ORÇAMENTO DE GRUPO é outra coisa: `resolveGroupPoliciesForUsers`
       * casa todo mundo por `idOnTheSource || _id`, inclusive quem já tem
       * empresa. Sem o campo aqui a chave cai no `_id`, nunca casa com
       * `memberIds`, e o teto de grupo some da tabela justamente para quem veio
       * do SCIM — que é quem o tem. */
      runAsSystem(async () =>
        User.find({ tenantId: null }, 'name email tenantId idOnTheSource').lean(),
      ),
      /* Uma leitura de grupos por requisição, nunca uma por usuário: este
       * endpoint devolve TODOS os usuários do escopo. */
      buildTenantCompanyResolver(),
      /* runAsSystem: a política global não tem tenantId e ficaria invisível de
       * dentro do contexto de um tenant. Defesa em profundidade: BudgetPolicy
       * propositalmente não aplica o plugin de isolamento (ver model), então
       * isto protege contra um throw sob TENANT_ISOLATION_STRICT, não é o
       * filtro que garante o isolamento — quem garante é o filtro abaixo. */
      runAsSystem(async () => BudgetPolicy.find({}).lean()),
    ]);

    /* As duas leituras se sobrepõem quando o ator é admin global (filtro `{}`
     * já traz os sem-empresa). Mapa por `_id` desduplica, e a versão da
     * segunda leitura vence de propósito: é a única que carrega
     * `idOnTheSource`. */
    const candidates = new Map();
    for (const u of stampedUsers) {
      candidates.set(String(u._id), u);
    }
    for (const u of unstampedUsers) {
      candidates.set(String(u._id), u);
    }

    /* Empresa resolvida pela cascata COMPLETA (tenantId → domínio → grupo),
     * reusando `resolveTenant` — a mesma função do backfill e do SCIM. */
    const users = [];
    for (const candidate of candidates.values()) {
      const company = tenantResolver.resolve(candidate).tenantId;
      /* GATE DE ISOLAMENTO. A cascata alarga QUEM é encontrado para uma
       * empresa; não pode alargar QUAIS empresas um ator alcança. O filtro do
       * Mongo já barra quem tem `tenantId` de outra empresa; este gate barra
       * quem entrou pela leitura dos sem-empresa e resolveu para outra
       * empresa (por domínio ou por grupo). */
      if (scopedTenant && company !== scopedTenant) {
        continue;
      }
      const resolved = { ...candidate, tenantId: company };
      /* Filtro por grupo: só membros ATUAIS, pela MESMA regra que decide se o
       * teto do grupo se aplica a essa pessoa (`isGroupBudgetMember`). Roda
       * DEPOIS do gate de empresa acima — o filtro por grupo estreita o
       * resultado, nunca o alarga. */
      if (groupMemberKeys && !isGroupBudgetMember(group, groupMemberKeys, resolved)) {
        continue;
      }
      users.push(resolved);
    }

    /* Balance por id de usuário, não por `tenantId`: o documento de saldo de
     * quem nunca logou também está sem empresa, então o filtro por empresa o
     * perderia e a pessoa apareceria na tabela com saldo em branco — trocando
     * um número errado por outro. A lista de ids já passou pelo gate acima,
     * então esta leitura não pode alcançar ninguém fora do escopo. */
    const balances = await runAsSystem(async () =>
      Balance.find(
        { user: { $in: users.map((u) => u._id) } },
        'user tokenCredits periodLimit lastPeriodReset tenantId',
      ).lean(),
    );

    /* Políticas de usuário têm `tenantId: null` (o tenant mora no `userId`,
     * ver `resolvePolicyScope`), então o filtro por `tenantId` sozinho as
     * descartaria TODAS sob `?tenantId=` — some o teto individual de quem já
     * está legitimamente no escopo. `users` acima já passou pelo gate de
     * isolamento por empresa, então incluir a política de usuário só para
     * quem está nesse conjunto não vaza política de outra empresa. Mesmo
     * padrão da rota de detalhe (`/usage/:userId`), generalizado para o
     * conjunto de usuários do escopo. */
    const userIdsInScope = new Set(users.map((u) => String(u._id)));
    const visiblePolicies = scopedTenant
      ? policies.filter(
          (p) =>
            p.scope === 'global' ||
            (p.scope === 'user' && userIdsInScope.has(String(p.userId))) ||
            p.tenantId === scopedTenant,
        )
      : policies;

    const indexed = indexVisiblePolicies(visiblePolicies, undefined);

    const balanceByUserId = new Map(balances.map((b) => [String(b.user), b]));

    /* Nível de GRUPO em lote, sem N+1: uma leitura de grupos (por chave de
     * membro) + uma leitura de políticas de grupo, e o desempate mais generoso
     * por usuário em memória. A chave de `memberIds` é `idOnTheSource || _id`.
     * Cada grupo é casado à empresa do usuário via `tenantId` (isolamento). */
    const groupPolicyByUserId = await resolveGroupPoliciesForUsers(users);

    const usage = users.map((u) =>
      buildUsageRow(
        u,
        balanceByUserId.get(String(u._id)),
        indexed,
        groupPolicyByUserId.get(String(u._id)) ?? null,
      ),
    );

    return res.json({ usage });
  } catch (error) {
    logger.error('[admin/budget] falha ao ler consumo', error);
    return res.status(500).json({ error: 'Failed to read budget usage' });
  }
});

module.exports = router;
module.exports.resolvePolicyScope = resolvePolicyScope;
module.exports.resolvePolicyTarget = resolvePolicyTarget;
module.exports.assertBoundPolicyFilter = assertBoundPolicyFilter;
