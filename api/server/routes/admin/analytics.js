const express = require('express');
const mongoose = require('mongoose');
const { NO_TENANT_BUCKET, getKnownTenantIds } = require('@librechat/api');
const { SystemCapabilities, runAsSystem } = require('@librechat/data-schemas');
const { requireCapability } = require('~/server/middleware/roles/capabilities');
const { getAppConfig } = require('~/server/services/Config');
const { requireJwtAuth } = require('~/server/middleware');
const { resolveTenantScope } = require('~/server/utils/tenantScope');
const { validateTenantIdQuery } = require('~/server/utils/validateTenantIdQuery');
const {
  resolveCompanyUsers,
  resolveCompaniesForUserIds,
} = require('~/server/utils/tenantResolution');
const {
  resolveBucketedWindow,
  resolveRollingWindow,
  resolveAnalyticsTimeZone,
} = require('~/server/utils/analyticsWindow');
const { DEFAULT_CURRENCY, resolveCurrency, getUsdRate } = require('~/server/utils/costCurrency');

const router = express.Router();

const requireAdminAccess = requireCapability(SystemCapabilities.ACCESS_ADMIN);
const requireReadUsage = requireCapability(SystemCapabilities.READ_USAGE);

// `validateTenantIdQuery` (política ESTRITA: 400 em array e em slug inválido) vive
// em ~/server/utils/validateTenantIdQuery, compartilhado com
// routes/admin/audit-logs. Aqui ele cobre as 5 rotas do arquivo de uma vez.
router.use(requireJwtAuth, requireAdminAccess, requireReadUsage, validateTenantIdQuery);

// Token credits are stored proportionally to USD: 1,000,000 tokenCredits = $1 USD
// (1000 tokenCredits = 1 "mill" = $0.001). See the balance schema in packages/data-schemas.
const CREDITS_PER_USD = 1_000_000;

// Créditos por doc: prefere o custo real (USD→créditos) quando reconciliado,
// senão cai no estimado (tokenValue). 1_000_000 créditos = US$ 1.
const realCostCreditsExpr = () => ({
  $ifNull: [{ $multiply: ['$realCostUsd', CREDITS_PER_USD] }, { $abs: '$tokenValue' }],
});

// Keep every transaction attributable in global breakdowns. The shared
// presence sentinel represents a transaction that belongs to no company: no
// stamp of its own AND an owner that resolves to no company (or an owner that no
// longer exists). See the attribution rule in `buildCostScopeFilter`.

// resolveTenantScope lives in ~/server/utils/tenantScope (shared with
// routes/admin/budget.js). Here the query slug is additionally rejected with
// a 400 by `validateTenantIdQuery` above when malformed; the `isValidTenantId`
// check inside resolveTenantScope itself is defense in depth for any future
// caller that bypasses that middleware.

/**
 * Conjunto de usuários da empresa em escopo, ou `null` quando não há empresa.
 *
 * `null` é o caminho SEM FILTRO (admin global sem `?tenantId=`), o único em que
 * os relatórios `byTenant` rodam — e ele tem que continuar idêntico ao que era,
 * sem pagar a cascata.
 *
 * Note que o gatilho aqui é `resolveTenantScope` devolver empresa, o que INCLUI
 * o admin preso a uma empresa que não mandou parâmetro nenhum. Isso difere de
 * `packages/api/src/admin/users.ts`, onde o gatilho é a PRESENÇA do parâmetro:
 * lá havia uma paginação barata no Mongo a preservar para esse ator, aqui não há
 * — ele já paga a agregação inteira, e é justamente ele quem mais sofre a
 * subcontagem da própria empresa.
 */
async function resolveCompanyScope(tenantId) {
  if (!tenantId) {
    return null;
  }
  const users = await resolveCompanyUsers(tenantId);
  return { users, userIds: users.map((u) => u._id) };
}

/**
 * Filtro por `user` para `Balance` e para as métricas de PESSOAS, combinando o
 * escopo de empresa com o `?userId=` do drill-down.
 *
 * Os dois constrangem o MESMO campo, então não podem ser dois spreads: o
 * segundo sobrescreveria o primeiro em silêncio — e a combinação perigosa é
 * exatamente "empresa + usuário", onde perder o `?userId=` mostraria a empresa
 * inteira no lugar de uma pessoa.
 *
 * Com os dois presentes o resultado é a INTERSEÇÃO. Usuário fora da empresa
 * resolve para `{ $in: [] }` — casa nada, que é a resposta correta e fechada.
 */
function buildUserScopeFilter({ userObjectId, companyUserIds }) {
  if (userObjectId && companyUserIds) {
    const inScope = companyUserIds.some((id) => id.equals(userObjectId));
    return { user: inScope ? userObjectId : { $in: [] } };
  }
  if (userObjectId) {
    return { user: userObjectId };
  }
  if (companyUserIds) {
    return { user: { $in: companyUserIds } };
  }
  return {};
}

/** Transação que não carrega empresa própria: campo nulo, ausente ou vazio. */
const UNSTAMPED_TENANT = { $in: [null, ''] };
const STAMPED_TENANT = { $nin: [null, ''] };

/**
 * REGRA DE ATRIBUIÇÃO DE CUSTO — uma transação pertence a exatamente uma empresa:
 *
 *   1. o `tenantId` carimbado na própria transação, quando existe;
 *   2. senão, a empresa do DONO pela cascata.
 *
 * É a mesma ordem de `resolveTenant` (carimbo existente vence, depois deriva), e
 * é o que faz os números fecharem com a fatura do provedor:
 *
 * - O degrau 2 traz o gasto de quem nunca teve empresa carimbada (provisionado
 *   por SCIM, nunca logou) — era a subcontagem original.
 * - O degrau 1 preserva o gasto de usuário APAGADO. Nada no produto apaga
 *   `Transaction` (o delete do painel cascateia só Config e AclEntries), então a
 *   transação órfã sobrevive e o carimbo é a única evidência de quem gastou.
 *   Sem o degrau 1 esse gasto sairia do total da empresa e continuaria no total
 *   global: a soma das empresas deixaria de fechar com a fatura, e alguém leria
 *   como perda de dado.
 * - Exatamente um degrau por transação, nunca os dois: carimbada conta só para o
 *   carimbo; sem carimbo, só para a empresa do dono. Sem dupla contagem, a soma
 *   das empresas mais o resíduo sem empresa é igual ao total global.
 *
 * Métricas de PESSOAS não usam esta regra — ver `buildUserScopeFilter`.
 */
function buildCostScopeFilter({ userObjectId, companyUserIds, scopedTenant }) {
  /* Drill-down de uma pessoa: as transações dela são dela, carimbadas ou não. A
   * interseção com a empresa já foi decidida em `buildUserScopeFilter`. */
  if (userObjectId) {
    return buildUserScopeFilter({ userObjectId, companyUserIds });
  }
  if (!companyUserIds) {
    return {};
  }
  return {
    $or: [
      { tenantId: scopedTenant },
      { tenantId: UNSTAMPED_TENANT, user: { $in: companyUserIds } },
    ],
  };
}

/**
 * Roda uma leitura de `Transaction`/`Balance` FORA do contexto de isolamento
 * quando há empresa em escopo, e exatamente como antes quando não há.
 *
 * `runAsSystem` aqui não é conveniência, é o que faz a correção funcionar. Os
 * dois modelos aplicam `applyTenantIsolation`, que tem `pre('aggregate')`: dentro
 * do contexto de um admin preso a uma empresa, o plugin injeta
 * `tenantId: <empresa>` na agregação, e isso é ANDado com o `user: { $in: ... }`
 * novo. O resultado é que a transação SEM `tenantId` carimbado continua fora —
 * justamente a que a cascata existe para trazer de volta, e justamente para o
 * ator que mais sofre a subcontagem. Com a leitura sob contexto de sistema, o
 * único escopo é a lista de donos, que já passou pelo gate de isolamento.
 *
 * Também alinha `distinct` com `aggregate`: o plugin NÃO tem `pre('distinct')`,
 * então sem isto a mesma resposta de `/overview` traria `activeUsersInPeriod`
 * contando gente que `totalPromptTokens` não conta.
 *
 * Só no caminho com empresa: sem ela não existe `$in` que substitua o plugin, e
 * o comportamento tem que seguir idêntico ao de hoje.
 *
 * O `await` DENTRO do contexto não é decorativo. `runAsSystem` é
 * `tenantStorage.run(store, fn)`, que devolve o que `fn` devolver e sai do
 * contexto de forma SÍNCRONA. `Model.aggregate()` e `Query.lean()` são LAZY: só
 * executam quando alguém dá `then` neles. Passando `() => Model.aggregate(...)`
 * o pipeline era construído dentro do contexto de sistema e executado FORA —
 * o `pre('aggregate')` voltava a injetar a empresa do ator, e a escapada não
 * valia nada. Aguardar aqui força a execução ainda dentro do contexto.
 */
const runScoped = (companyScope, read) =>
  companyScope
    ? runAsSystem(async () => {
        return await read();
      })
    : read();

/**
 * Soma um mapa de baldes por empresa, aplicando a REGRA DE ATRIBUIÇÃO às
 * transações SEM carimbo: cada grupo de dono vira o balde da empresa dele.
 *
 * Só os donos de transações sem carimbo precisam ser resolvidos — o resíduo, não
 * a base inteira. Era a premissa de custo que fazia este relatório parecer caro.
 * Dono que não resolve para empresa nenhuma (ou que foi apagado, e por isso nem
 * aparece na leitura) cai na sentinela `NO_TENANT_BUCKET`, mantendo a soma dos
 * baldes igual ao total global.
 *
 * @param {Array<{ _id: unknown }>} unstampedGroups grupos agrupados por dono
 * @returns {Promise<(ownerId: unknown) => string>} dono → balde de empresa
 */
async function buildOwnerBucketResolver(unstampedGroups) {
  const ownerIds = [...new Set(unstampedGroups.map((row) => row.ownerId).filter(Boolean))];
  const companyByOwner = await resolveCompaniesForUserIds(ownerIds);
  return (ownerId) => companyByOwner.get(String(ownerId)) ?? NO_TENANT_BUCKET;
}

// Currency/rate resolution is shared with the chat surfaces (blocked message,
// warning band, Crédito tab) — see ~/server/utils/costCurrency.
/**
 * Contagens de usuários do cabeçalho de `/overview`, no escopo certo.
 *
 * Com empresa em escopo as três saem EM MEMÓRIA do conjunto já resolvido pela
 * cascata: três `countDocuments` por `tenantId` cru dariam o número errado
 * (subcontando quem não tem o campo) e ainda custariam três consultas a mais.
 * Sem empresa, seguem sendo as mesmas três contagens globais de antes.
 */
async function countUsersInScope({ User, companyUsers, sevenDaysAgo }) {
  if (companyUsers) {
    let totalAdmins = 0;
    let recentSignups = 0;
    for (const user of companyUsers) {
      if (user.role === 'ADMIN') {
        totalAdmins += 1;
      }
      if (user.createdAt && user.createdAt >= sevenDaysAgo) {
        recentSignups += 1;
      }
    }
    return { totalUsers: companyUsers.length, totalAdmins, recentSignups };
  }
  const [totalUsers, totalAdmins, recentSignups] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ role: 'ADMIN' }),
    User.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
  ]);
  return { totalUsers, totalAdmins, recentSignups };
}

/**
 * Quebra de `/overview` por empresa, com a REGRA DE ATRIBUIÇÃO aplicada.
 *
 * Duas leituras em vez de uma: as transações CARIMBADAS agrupadas pelo próprio
 * carimbo (barato, servido pelo índice de `tenantId`), e as SEM carimbo agrupadas
 * por dono — estas são o resíduo, e só os donos delas precisam ser resolvidos.
 *
 * Antes, um único `$group` pelo campo cru jogava todo o gasto sem
 * carimbo no balde `__none__`. O total global fechava, mas a atribuição por
 * empresa estava errada — e a visão padrão discordava da visão filtrada da MESMA
 * empresa, que é o problema de "duas telas, dois números" que este trabalho todo
 * existe para eliminar.
 */
async function buildOverviewBreakdown({ Transaction, match }) {
  const tokenSums = {
    totalPromptTokens: {
      $sum: { $cond: [{ $eq: ['$tokenType', 'prompt'] }, { $abs: '$rawAmount' }, 0] },
    },
    totalCompletionTokens: {
      $sum: { $cond: [{ $eq: ['$tokenType', 'completion'] }, { $abs: '$rawAmount' }, 0] },
    },
  };

  const [stampedRows, unstampedRows] = await Promise.all([
    Transaction.aggregate([
      { $match: { ...match, tenantId: STAMPED_TENANT } },
      { $group: { _id: '$tenantId', activeUserIds: { $addToSet: '$user' }, ...tokenSums } },
    ]),
    Transaction.aggregate([
      { $match: { ...match, tenantId: UNSTAMPED_TENANT } },
      { $group: { _id: '$user', ...tokenSums } },
    ]),
  ]);

  const bucketOf = await buildOwnerBucketResolver(
    unstampedRows.map((row) => ({ ownerId: row._id })),
  );

  /* Sets de usuário ativo, não contagens: o mesmo dono pode aparecer carimbado e
   * sem carimbo na mesma empresa, e somar contagens o contaria duas vezes. */
  const buckets = new Map();
  const bucketFor = (name) => {
    let bucket = buckets.get(name);
    if (!bucket) {
      bucket = { activeUsers: new Set(), totalPromptTokens: 0, totalCompletionTokens: 0 };
      buckets.set(name, bucket);
    }
    return bucket;
  };

  for (const row of stampedRows) {
    const bucket = bucketFor(row._id);
    bucket.totalPromptTokens += row.totalPromptTokens ?? 0;
    bucket.totalCompletionTokens += row.totalCompletionTokens ?? 0;
    for (const userId of row.activeUserIds ?? []) {
      if (userId != null) {
        bucket.activeUsers.add(String(userId));
      }
    }
  }

  for (const row of unstampedRows) {
    const bucket = bucketFor(bucketOf(row._id));
    bucket.totalPromptTokens += row.totalPromptTokens ?? 0;
    bucket.totalCompletionTokens += row.totalCompletionTokens ?? 0;
    if (row._id != null) {
      bucket.activeUsers.add(String(row._id));
    }
  }

  return Array.from(buckets, ([bucketTenantId, bucket]) => ({
    tenantId: bucketTenantId,
    activeUsers: bucket.activeUsers.size,
    totalPromptTokens: bucket.totalPromptTokens,
    totalCompletionTokens: bucket.totalCompletionTokens,
  })).sort((a, b) => a.tenantId.localeCompare(b.tenantId));
}

/**
 * Linhas `(empresa, balde, créditos)` da quebra de gasto, com a REGRA DE
 * ATRIBUIÇÃO aplicada — mesma estrutura de `buildOverviewBreakdown`, mas por
 * balde de tempo, porque o chamador descarta baldes não materializados.
 *
 * Devolve a MESMA forma que a agregação única de antes (`{ _id: { tenantId,
 * bucket }, tokenValue }`), para que o somatório e o filtro de baldes do chamador
 * continuem idênticos.
 */
async function buildSpendBreakdownRows({ Transaction, match, bucketExpr }) {
  const [stampedRows, unstampedRows] = await Promise.all([
    Transaction.aggregate([
      { $match: { ...match, tenantId: STAMPED_TENANT } },
      {
        $group: {
          _id: { tenantId: '$tenantId', bucket: bucketExpr() },
          tokenValue: { $sum: realCostCreditsExpr() },
        },
      },
    ]),
    Transaction.aggregate([
      { $match: { ...match, tenantId: UNSTAMPED_TENANT } },
      {
        $group: {
          _id: { ownerId: '$user', bucket: bucketExpr() },
          tokenValue: { $sum: realCostCreditsExpr() },
        },
      },
    ]),
  ]);

  const bucketOf = await buildOwnerBucketResolver(
    unstampedRows.map((row) => ({ ownerId: row._id?.ownerId })),
  );

  return [
    ...stampedRows,
    ...unstampedRows.map((row) => ({
      _id: { tenantId: bucketOf(row._id?.ownerId), bucket: row._id?.bucket },
      tokenValue: row.tokenValue,
    })),
  ];
}

/**
 * GET /api/admin/analytics/overview?period=30d|7d|24h&userId=<ObjectId>
 * Returns aggregate stats: total users, total tokens, active users, top models.
 * Global admins without a tenant filter also receive `byTenant` with active
 * users and prompt/completion tokens grouped by tenant bucket; missing, empty,
 * and non-string tenant IDs use the shared `__none__` sentinel.
 * `period` controls the time window (default 30d); the previous period for
 * comparisons is the immediately preceding window of the same size.
 * `userId` narrows token/activity stats to a single user (user counts remain global).
 *
 * Usuários ativos saem em `activeUsersInPeriod`/`prevActiveUsersInPeriod`, que contam a
 * janela pedida. Os nomes antigos (`activeUsersLast30Days`,
 * `prevActiveUsersLast30Days`) continuam emitidos com o mesmo valor, marcados como
 * deprecados: eles diziam "30 dias" para qualquer `period`, e essa dissonância entre nome
 * e conteúdo já custou um mês de bug no painel (o ladrilho de 30 dias lia a query de 24h).
 * A remoção dos antigos exige que o painel esteja deployado lendo os novos.
 */
router.get('/overview', async (req, res) => {
  try {
    const User = mongoose.models.User;
    const Transaction = mongoose.models.Transaction;
    // Tenant scoping: an admin only sees their own tenant's data. Mirrors the
    // conditional-spread pattern used in governedModel methods — when tenantId is
    // undefined (single-tenant deployments) no filter is applied, preserving
    // the original global behavior. See docs H1 cross-tenant leak fix.
    const tenantId = resolveTenantScope(req);

    // Janela rolante — ver `resolveRollingWindow`: estas métricas agregam direto
    // sobre o `$match`, sem reconstruir baldes. Um único `now` para as três
    // janelas, para que a anterior encaixe exatamente antes da atual.
    const now = Date.now();
    const { since, previousSince: prevSince } = resolveRollingWindow(req.query.period, { now });
    const { since: sevenDaysAgo } = resolveRollingWindow('7d', { now });

    const { userId } = req.query;
    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid userId' });
    }
    const userObjectId = userId ? new mongoose.Types.ObjectId(userId) : null;

    /* Empresa pela cascata completa, não pelo `tenantId` cru da transação: uma
     * transação de quem não tinha empresa carimbada no momento da mensagem nasce
     * sem `tenantId`, e filtrar pelo campo perdia a pessoa e o gasto dela. */
    const companyScope = await resolveCompanyScope(tenantId);
    const companyUserIds = companyScope?.userIds ?? null;
    /* Custo e pessoas têm escopos DIFERENTES de propósito — ver
     * `buildCostScopeFilter`. Custo inclui a transação órfã carimbada da empresa
     * (senão o total não fecha com a fatura); "usuários ativos" conta só quem
     * existe, senão `activeUsers` passaria de `totalUsers` na mesma tela. */
    const userFilter = buildCostScopeFilter({
      userObjectId,
      companyUserIds,
      scopedTenant: tenantId,
    });
    const peopleFilter = buildUserScopeFilter({ userObjectId, companyUserIds });

    const [tokenAgg, prevTokenAgg, activeUsers, prevActiveUsers, topModels, userCounts] =
      await Promise.all([
        runScoped(companyScope, () =>
          Transaction.aggregate([
            { $match: { createdAt: { $gte: since }, ...userFilter } },
            {
              $group: {
                _id: null,
                totalPromptTokens: {
                  $sum: { $cond: [{ $eq: ['$tokenType', 'prompt'] }, { $abs: '$rawAmount' }, 0] },
                },
                totalCompletionTokens: {
                  $sum: {
                    $cond: [{ $eq: ['$tokenType', 'completion'] }, { $abs: '$rawAmount' }, 0],
                  },
                },
                totalTokenValue: { $sum: realCostCreditsExpr() },
              },
            },
          ]),
        ),
        runScoped(companyScope, () =>
          Transaction.aggregate([
            {
              $match: {
                createdAt: { $gte: prevSince, $lt: since },
                ...userFilter,
              },
            },
            {
              $group: {
                _id: null,
                totalPromptTokens: {
                  $sum: { $cond: [{ $eq: ['$tokenType', 'prompt'] }, { $abs: '$rawAmount' }, 0] },
                },
                totalCompletionTokens: {
                  $sum: {
                    $cond: [{ $eq: ['$tokenType', 'completion'] }, { $abs: '$rawAmount' }, 0],
                  },
                },
              },
            },
          ]),
        ),
        runScoped(companyScope, () =>
          Transaction.distinct('user', {
            createdAt: { $gte: since },
            ...peopleFilter,
          }),
        ),
        runScoped(companyScope, () =>
          Transaction.distinct('user', {
            createdAt: { $gte: prevSince, $lt: since },
            ...peopleFilter,
          }),
        ),
        runScoped(companyScope, () =>
          Transaction.aggregate([
            {
              $match: {
                model: { $exists: true, $ne: null },
                createdAt: { $gte: since },
                ...userFilter,
              },
            },
            {
              $group: {
                _id: '$model',
                totalTokens: { $sum: { $abs: '$rawAmount' } },
                requestCount: { $sum: 1 },
              },
            },
            { $sort: { totalTokens: -1 } },
            { $limit: 15 },
            { $project: { _id: 0, model: '$_id', totalTokens: 1, requestCount: 1 } },
          ]),
        ),
        countUsersInScope({ User, companyUsers: companyScope?.users, sevenDaysAgo }),
      ]);

    const { totalUsers, totalAdmins, recentSignups } = userCounts;

    let byTenant;
    if (tenantId == null) {
      byTenant = await buildOverviewBreakdown({
        Transaction,
        match: { createdAt: { $gte: since }, ...userFilter },
      });
    }

    const agg = tokenAgg[0] ?? {
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokenValue: 0,
    };
    const prev = prevTokenAgg[0] ?? { totalPromptTokens: 0, totalCompletionTokens: 0 };

    res.json({
      totalUsers,
      totalAdmins,
      recentSignups,
      /* Nome novo: estes dois contam a janela do `?period=`, não 30 dias fixos. Os antigos
       * seguem emitidos porque o painel já deployado os lê — a remoção é um segundo passo,
       * depois do deploy dos dois lados. Ver o plano de débitos, D3/P3. */
      activeUsersInPeriod: activeUsers.length,
      prevActiveUsersInPeriod: prevActiveUsers.length,
      /** @deprecated use `activeUsersInPeriod` — o nome mente quando `period` não é 30d. */
      activeUsersLast30Days: activeUsers.length,
      /** @deprecated use `prevActiveUsersInPeriod`. */
      prevActiveUsersLast30Days: prevActiveUsers.length,
      totalPromptTokens: agg.totalPromptTokens,
      totalCompletionTokens: agg.totalCompletionTokens,
      totalTokenValue: agg.totalTokenValue,
      prevTotalPromptTokens: prev.totalPromptTokens,
      prevTotalCompletionTokens: prev.totalCompletionTokens,
      topModels,
      ...(tenantId == null && { byTenant }),
    });
  } catch (err) {
    req.log?.error('[admin/analytics/overview]', err);
    res.status(500).json({ message: 'Failed to fetch analytics overview' });
  }
});

/**
 * GET /api/admin/analytics/users
 * Returns per-user token usage stats joined with user info and balance.
 */
router.get('/users', async (req, res) => {
  try {
    const Transaction = mongoose.models.Transaction;
    const User = mongoose.models.User;
    const Balance = mongoose.models.Balance;
    const tenantId = resolveTenantScope(req);

    // Janela rolante, igual a `/overview` — ver `resolveRollingWindow`.
    const { since } = resolveRollingWindow(req.query.period);

    const companyScope = await resolveCompanyScope(tenantId);
    const companyUserIds = companyScope?.userIds ?? null;
    /* Tabela POR PESSOA: o escopo é o conjunto de donos, não a regra de custo.
     * A transação órfã de usuário apagado não tem linha onde aparecer aqui — ela
     * entra nos TOTAIS da empresa (`/overview`, `/spend-timeline`), não nesta
     * tabela. Puxá-la aqui só traria linhas que o mapeamento abaixo descarta. */
    const peopleFilter = buildUserScopeFilter({ userObjectId: null, companyUserIds });

    const [tokenStats, users, balances] = await Promise.all([
      runScoped(companyScope, () =>
        Transaction.aggregate([
          { $match: { createdAt: { $gte: since }, ...peopleFilter } },
          {
            $group: {
              _id: '$user',
              promptTokens: {
                $sum: { $cond: [{ $eq: ['$tokenType', 'prompt'] }, { $abs: '$rawAmount' }, 0] },
              },
              completionTokens: {
                $sum: {
                  $cond: [{ $eq: ['$tokenType', 'completion'] }, { $abs: '$rawAmount' }, 0],
                },
              },
              totalTokenValue: { $sum: realCostCreditsExpr() },
              lastActivity: { $max: '$createdAt' },
              conversationIds: { $addToSet: '$conversationId' },
              requestCount: { $sum: 1 },
            },
          },
          {
            $project: {
              _id: 1,
              promptTokens: 1,
              completionTokens: 1,
              totalTokenValue: 1,
              lastActivity: 1,
              requestCount: 1,
              conversationCount: {
                $size: { $filter: { input: '$conversationIds', cond: { $ne: ['$$this', null] } } },
              },
            },
          },
        ]),
      ),
      /* Com empresa em escopo a lista já veio da cascata — reconsultar `User`
       * aqui repetiria a leitura e, por `tenantId` cru, devolveria menos gente
       * do que as transações que acabamos de somar. */
      companyScope
        ? Promise.resolve(companyScope.users)
        : User.find({}, 'name email role provider createdAt lastLogin tenantId').lean(),
      /* `Balance` tem o mesmo `tenantId` faltante das transações; a chave
       * confiável é o dono. Mesma leitura de `budget.js` (`GET /usage`),
       * inclusive o contexto de sistema: sem ele o saldo de quem veio do SCIM
       * sairia zerado, porque o plugin de isolamento descartaria o documento. */
      runScoped(companyScope, () => Balance.find({ ...peopleFilter }, 'user tokenCredits').lean()),
    ]);

    const statsMap = new Map(tokenStats.map((s) => [s._id.toString(), s]));
    const balanceMap = new Map(balances.map((b) => [b.user.toString(), b.tokenCredits]));

    const result = users.map((u) => {
      const stats = statsMap.get(u._id.toString()) ?? {
        promptTokens: 0,
        completionTokens: 0,
        totalTokenValue: 0,
        lastActivity: null,
        requestCount: 0,
        conversationCount: 0,
      };
      return {
        id: u._id.toString(),
        name: u.name ?? '',
        email: u.email,
        role: u.role ?? 'USER',
        provider: u.provider ?? 'local',
        createdAt: u.createdAt,
        lastLogin: u.lastLogin ?? null,
        lastActivity: stats.lastActivity,
        promptTokens: stats.promptTokens,
        completionTokens: stats.completionTokens,
        totalTokens: stats.promptTokens + stats.completionTokens,
        totalTokenValue: stats.totalTokenValue,
        tokenBalance: balanceMap.get(u._id.toString()) ?? 0,
        requestCount: stats.requestCount,
        messageCount: Math.round(stats.requestCount / 2),
        conversationCount: stats.conversationCount,
      };
    });

    result.sort((a, b) => b.totalTokens - a.totalTokens);

    res.json({ users: result });
  } catch (err) {
    req.log?.error('[admin/analytics/users]', err);
    res.status(500).json({ message: 'Failed to fetch user analytics' });
  }
});

/**
 * GET /api/admin/analytics/timeline?period=30d|7d|24h&userId=<ObjectId>
 * Returns daily (or hourly for 24h) token usage. `userId` narrows the timeline
 * to a single user's token usage.
 * Buckets are calendar days/hours in the configured analytics time zone and the
 * query window is bounded to exactly those buckets — see `resolveBucketedWindow`
 * in `~/server/utils/analyticsWindow`, shared with `/spend-timeline` so both
 * charts on the same screen cannot disagree about where a day starts.
 */
router.get('/timeline', async (req, res) => {
  try {
    const Transaction = mongoose.models.Transaction;
    const tenantId = resolveTenantScope(req);

    const { userId } = req.query;
    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid userId' });
    }
    const userObjectId = userId ? new mongoose.Types.ObjectId(userId) : null;

    const companyScope = await resolveCompanyScope(tenantId);
    const userFilter = buildCostScopeFilter({
      userObjectId,
      companyUserIds: companyScope?.userIds ?? null,
      scopedTenant: tenantId,
    });

    // O fuso da série vem da config administrada (mesma camada de `branding`);
    // falhar em carregá-la não pode derrubar o endpoint — cai no default.
    let appConfig;
    try {
      appConfig = await getAppConfig({
        role: req.user?.role,
        userId: req.user?.id,
        ...(tenantId && { tenantId }),
      });
    } catch (configErr) {
      req.log?.warn?.('[admin/analytics/timeline] failed to load app config', configErr);
    }
    const timeZone = resolveAnalyticsTimeZone(appConfig, req.log);
    const { since, until, buckets, bucketExpr } = resolveBucketedWindow(req.query.period, {
      timeZone,
    });

    const rows = await runScoped(companyScope, () =>
      Transaction.aggregate([
        {
          $match: {
            createdAt: { $gte: since, $lt: until },
            ...userFilter,
          },
        },
        {
          $group: {
            _id: {
              bucket: bucketExpr(),
              type: '$tokenType',
            },
            tokens: { $sum: { $abs: '$rawAmount' } },
          },
        },
        { $sort: { '_id.bucket': 1 } },
      ]),
    );

    const byBucket = {};
    for (const row of rows) {
      const { bucket, type } = row._id;
      if (!byBucket[bucket]) byBucket[bucket] = { label: bucket, prompt: 0, completion: 0 };
      if (type === 'prompt') byBucket[bucket].prompt = row.tokens;
      else if (type === 'completion') byBucket[bucket].completion = row.tokens;
    }

    const timeline = buckets.map(({ key, label }) =>
      byBucket[key] ? { ...byBucket[key], label } : { label, prompt: 0, completion: 0 },
    );

    res.json({ timeline });
  } catch (err) {
    req.log?.error('[admin/analytics/timeline]', err);
    res.status(500).json({ message: 'Failed to fetch timeline' });
  }
});

/**
 * GET /api/admin/analytics/spend-timeline?period=30d|7d|24h&userId=<optional>
 * Returns daily (or hourly for 24h) AI spend. Spend is stored natively in USD
 * (tokenValue/1e6 = USD, or `realCostUsd` when reconciled) and converted to the
 * configured display currency (`costTracking.currency` DB override > env
 * COST_CURRENCY > USD). When the currency is not USD, the USD->currency rate is
 * a pinned override (`costTracking.usdRate` > env COST_USD_RATE > legacy env
 * USD_BRL_RATE for BRL) or the cached live quote; if no rate can be resolved the
 * response degrades to USD (correct data in USD beats a wrong rate).
 * An optional `userId` narrows the spend to a single collaborator.
 *
 * Query window: the `createdAt` bounds are the start of the *first calendar
 * bucket the timeline materializes* and the end of the last one, both derived
 * from the same helper the series is built from (`resolveBucketedWindow`), in
 * the configured analytics time zone (`costTracking.timezone` > env
 * `ANALYTICS_TIMEZONE` > `America/Sao_Paulo`; invalid zone degrades to UTC).
 * A "day" is therefore a day in that zone, not a UTC day. Bounds are not a
 * rolling `[now - slots * slotMs, ∞)`: a transaction only ever reached
 * `totalCost` if its calendar bucket was one of the `slots` buckets the series
 * reads, and both discarded edges are now simply not fetched. Note the upper
 * bound is the *end of the current bucket*, not `now`, so a row timestamped
 * slightly ahead of `now` (clock skew) still counts.
 *
 * Response contract:
 *   { currency, usdRate, totalCost, timeline: [{ label, costUsd, cost }],
 *     byTenant?: [{ tenantId, totalCost }] }
 * `byTenant` is present only for global admins without a tenant filter. Each
 * `byTenant[].totalCost` uses the configured display currency and sums only
 * the same materialized day/hour buckets used by `totalCost`; missing tenant
 * IDs use `__none__`, so tenant totals reconcile with the endpoint total.
 * With both window bounds aligned that bucket filter is redundant; it is kept
 * as a cheap regression guard.
 */
router.get('/spend-timeline', async (req, res) => {
  try {
    const Transaction = mongoose.models.Transaction;
    const tenantId = resolveTenantScope(req);

    // Currency config lives in the admin-managed app config (same merge layer as
    // `branding`); a failure to load it must not break the endpoint.
    let appConfig;
    try {
      appConfig = await getAppConfig({
        role: req.user?.role,
        userId: req.user?.id,
        ...(tenantId && { tenantId }),
      });
    } catch (configErr) {
      req.log?.warn?.('[admin/analytics/spend-timeline] failed to load app config', configErr);
    }

    const timeZone = resolveAnalyticsTimeZone(appConfig, req.log);
    const { since, until, buckets, materializedKeys, bucketExpr } = resolveBucketedWindow(
      req.query.period,
      { timeZone },
    );

    let currency = resolveCurrency(appConfig, req.log);
    let usdRate = 1;
    if (currency !== DEFAULT_CURRENCY) {
      const rate = await getUsdRate(currency, appConfig);
      if (rate) {
        usdRate = rate;
      } else {
        req.log?.warn?.(
          `[admin/analytics/spend-timeline] no USD->${currency} rate available; degrading to USD`,
        );
        currency = DEFAULT_CURRENCY;
      }
    }

    const { userId } = req.query;
    if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid userId' });
    }
    const userObjectId = userId ? new mongoose.Types.ObjectId(userId) : null;

    const companyScope = await resolveCompanyScope(tenantId);
    /* Um único filtro por `user`, montado de uma vez: empresa e `?userId=`
     * constrangem o mesmo campo, e atribuir `match.user` depois de espalhar o
     * escopo da empresa apagaria um dos dois. */
    const match = {
      createdAt: { $gte: since, $lt: until },
      ...buildCostScopeFilter({
        userObjectId,
        companyUserIds: companyScope?.userIds ?? null,
        scopedTenant: tenantId,
      }),
    };

    const rows = await runScoped(companyScope, () =>
      Transaction.aggregate([
        { $match: match },
        {
          $group: {
            _id: bucketExpr(),
            tokenValue: { $sum: realCostCreditsExpr() },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    );

    let tenantRows = [];
    if (tenantId == null) {
      tenantRows = await buildSpendBreakdownRows({ Transaction, match, bucketExpr });
    }

    const byBucket = {};
    for (const row of rows) {
      byBucket[row._id] = row.tokenValue || 0;
    }

    const timeline = [];
    let totalCost = 0;
    for (const { key, label } of buckets) {
      const credits = byBucket[key] ?? 0;
      const costUsd = credits / CREDITS_PER_USD;
      const cost = costUsd * usdRate;
      totalCost += cost;
      timeline.push({ label, costUsd, cost });
    }

    let byTenant;
    if (tenantId == null) {
      const creditsByTenant = new Map();
      for (const row of tenantRows) {
        const rowTenantId = row._id?.tenantId;
        if (!materializedKeys.has(row._id?.bucket)) {
          continue;
        }
        creditsByTenant.set(
          rowTenantId,
          (creditsByTenant.get(rowTenantId) ?? 0) + (row.tokenValue || 0),
        );
      }
      byTenant = Array.from(creditsByTenant, ([rowTenantId, credits]) => ({
        tenantId: rowTenantId,
        totalCost: (credits / CREDITS_PER_USD) * usdRate,
      })).sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    }

    res.json({
      currency,
      usdRate,
      totalCost,
      timeline,
      ...(tenantId == null && { byTenant }),
    });
  } catch (err) {
    req.log?.error('[admin/analytics/spend-timeline]', err);
    res.status(500).json({ message: 'Failed to fetch spend timeline' });
  }
});

/**
 * GET /api/admin/analytics/tenants — companies available in the analytics filter.
 * Tenant admins see only their own company; global admins see every company. O
 * admin global com `crossTenantRead` conta como global aqui, senão a correção de
 * `resolveTenantScope` não teria efeito: ele poderia filtrar por outra empresa
 * mas o dropdown não ofereceria nenhuma.
 *
 * Source is `getKnownTenantIds()` (TENANT_DOMAIN_MAP / TENANT_GROUP_MAP) — the
 * companies known by CONFIGURATION. It used to be `User.distinct('tenantId')`,
 * the raw field, which is only stamped at login (the SAML strategy) and by the
 * backfill: a company whose people were all provisioned by SCIM and never logged
 * in interactively simply did not appear in its own filter. Same response shape,
 * so no frontend change.
 */
router.get('/tenants', async (req, res) => {
  try {
    if (req.user?.tenantId && req.user?.crossTenantRead !== true) {
      return res.json({ tenants: [req.user.tenantId] });
    }
    res.json({ tenants: getKnownTenantIds() });
  } catch (err) {
    req.log?.error('[admin/analytics/tenants]', err);
    res.status(500).json({ message: 'Failed to fetch tenants' });
  }
});

module.exports = router;
module.exports.realCostCreditsExpr = realCostCreditsExpr;
