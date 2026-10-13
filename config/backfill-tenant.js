const path = require('path');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { resolveTenant, parseTenantGroupMap } = require('@librechat/api');
const { SystemRoles } = require('librechat-data-provider');

require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const connect = require('./connect');

const { User, Group } = require('~/db/models');
const { setUserTenantId } = require('~/models');

function loadDomainMap() {
  try {
    return JSON.parse(process.env.TENANT_DOMAIN_MAP || '{}');
  } catch {
    logger.warn('[backfill-tenant] TENANT_DOMAIN_MAP invalido, seguindo com mapa vazio');
    return {};
  }
}

/**
 * Constrói o índice "chave de membro" → nomes de grupo.
 *
 * `memberIds` NÃO guarda o `_id`: segue a convenção `idOnTheSource || _id`, ou
 * seja, o ID externo do Entra para quem veio do SCIM. Indexar por `_id` deixaria
 * de fora exatamente os usuários provisionados.
 */
async function buildGroupIndex() {
  const groups = await Group.find({}, 'name memberIds').lean();
  const index = new Map();
  for (const group of groups) {
    for (const memberId of group.memberIds ?? []) {
      const names = index.get(memberId);
      if (names) {
        names.push(group.name);
      } else {
        index.set(memberId, [group.name]);
      }
    }
  }
  return index;
}

async function backfillTenant({ apply = false, attributeAdmins = false } = {}) {
  await connect();

  const config = {
    domainMap: loadDomainMap(),
    groupMap: parseTenantGroupMap(process.env.TENANT_GROUP_MAP),
  };

  logger.info('[backfill-tenant] iniciando', {
    apply,
    attributeAdmins,
    dominiosMapeados: Object.keys(config.domainMap).length,
    gruposMapeados: Object.keys(config.groupMap).length,
  });

  if (attributeAdmins) {
    logger.warn(
      '[backfill-tenant] --attribute-admins ATIVA: administradores globais (role ADMIN, ' +
        'sem tenantId) SERÃO atribuídos a uma empresa como qualquer usuário comum. Isso os ' +
        'transforma em admins presos a uma única empresa. Confirme que é isso mesmo que você quer.',
    );
  }

  /**
   * Leituras de todo o banco, não só do tenant atual — sem `runAsSystem` o
   * plugin de isolamento injeta `.where({ tenantId })` (nenhum contexto ativo
   * aqui, é script de linha de comando) e, sob `TENANT_ISOLATION_STRICT=true`,
   * a própria query lança em vez de filtrar. Mesmo padrão de
   * `migrate-orphaned-agent-files.js`.
   */
  const { groupIndex, users } = await runAsSystem(async () => {
    const groupIndex = await buildGroupIndex();
    const users = await User.find({}, '_id email tenantId idOnTheSource role').lean();
    return { groupIndex, users };
  });

  const tally = { existing: 0, domain: 0, group: 0, none: 0 };
  const written = [];
  const unresolved = [];
  // Administradores globais (role ADMIN, tenantId nulo) pulados de propósito
  // — ver decisão abaixo, junto do `continue` que os pula no laço.
  const skippedAdmins = [];
  // Conta só gravações CONFIRMADAS por `setUserTenantId` (que devolve `true`
  // apenas quando um documento foi de fato modificado/casado) — não a
  // intenção de gravar. Sem isto, `gravados` no resumo reporta quantos
  // usuários deveriam ter sido gravados, não quantos foram.
  let confirmedWrites = 0;

  for (const user of users) {
    const memberKey = user.idOnTheSource || user._id.toString();
    const resolution = resolveTenant(
      {
        currentTenantId: user.tenantId,
        email: user.email,
        groupNames: groupIndex.get(memberKey) ?? [],
      },
      config,
    );

    tally[resolution.source] += 1;

    if (resolution.source === 'none') {
      unresolved.push(user.email || user._id.toString());
      continue;
    }
    if (resolution.source === 'existing') {
      // Admin que JÁ tinha tenantId antes desta rodada não é mexido aqui de
      // qualquer forma (cascata para no primeiro degrau, "existing"). Se é um
      // admin de empresa legítimo (o resto da plataforma trata "tem
      // tenantId" como admin fixado na própria empresa — ver budget.js,
      // presence.js, scimTokens.js) ou uma sequela do incidente anterior, não
      // dá pra saber por aqui, e desfixar sem pedido explícito concederia
      // visibilidade cross-tenant que ninguém solicitou. Opção conservadora:
      // não tocar.
      continue;
    }

    /**
     * Um admin de plataforma (role ADMIN) SEM tenantId é o administrador
     * global — a pessoa que enxerga as cinco empresas no painel. Atribuí-lo
     * a uma empresa (via domínio ou grupo, exatamente como um usuário comum)
     * o transforma num admin PRESO àquela empresa: toda query de admin passa
     * a escopar `.where({ tenantId })` (plugin `tenantIsolation`, mesma regra
     * que o resto da plataforma usa para saber quem é admin de empresa vs.
     * admin global — ver `tenant.ts`/`budget.js`/`presence.js`). Foi
     * exatamente isso que aconteceu em produção hoje:
     * `countDocuments({role:'ADMIN', tenantId:null})` foi a 0 e ninguém mais
     * enxergava as cinco empresas. Por padrão, pulamos — a flag
     * `--attribute-admins` existe para quem realmente quer atribuir.
     */
    if (user.role === SystemRoles.ADMIN && !attributeAdmins) {
      skippedAdmins.push({
        email: user.email,
        tenantId: resolution.tenantId,
        via: resolution.source,
      });
      continue;
    }

    const entry = { email: user.email, tenantId: resolution.tenantId, via: resolution.source };
    if (apply) {
      entry.written = await setUserTenantId(user._id, resolution.tenantId);
      if (entry.written) {
        confirmedWrites += 1;
      }
    }
    written.push(entry);
  }

  if (apply && confirmedWrites !== written.length) {
    logger.warn('[backfill-tenant] nem toda gravação foi confirmada', {
      tentativas: written.length,
      confirmadas: confirmedWrites,
      naoConfirmados: written.filter((w) => !w.written).map((w) => w.email),
    });
  }

  logger.info('[backfill-tenant] resumo', {
    totalUsuarios: users.length,
    jaTinhamEmpresa: tally.existing,
    resolvidosPorDominio: tally.domain,
    resolvidosPorGrupo: tally.group,
    semEmpresa: tally.none,
    // Sempre no resumo — visível ANTES de aplicar, não só depois de descobrir
    // por conta própria que sumiu um admin (foi assim que o incidente de hoje
    // só apareceu depois do --apply).
    adminsGlobaisPulados: skippedAdmins.length,
    gravados: apply ? confirmedWrites : 0,
  });

  if (written.length > 0) {
    logger.info(
      `[backfill-tenant] ${apply ? 'gravados' : 'seriam gravados'}:\n` +
        written.map((w) => `  ${w.email} -> ${w.tenantId} (via ${w.via})`).join('\n'),
    );
  }
  if (skippedAdmins.length > 0) {
    logger.info(
      `[backfill-tenant] admins globais pulados (${skippedAdmins.length}) — role ADMIN, ` +
        'sem tenantId, ficariam presos numa única empresa se fossem atribuídos. Use ' +
        '--attribute-admins para atribuir mesmo assim:\n' +
        skippedAdmins.map((w) => `  ${w.email} -> ${w.tenantId} (via ${w.via})`).join('\n'),
    );
  }
  if (unresolved.length > 0) {
    logger.info(
      `[backfill-tenant] sem empresa (${unresolved.length}):\n  ` + unresolved.join('\n  '),
    );
  }
  if (!apply) {
    logger.info('[backfill-tenant] DRY-RUN. Nada foi gravado. Rode com --apply para gravar.');
  }

  return { tally, written, unresolved, skippedAdmins };
}

if (require.main === module) {
  backfillTenant({
    apply: process.argv.includes('--apply'),
    attributeAdmins: process.argv.includes('--attribute-admins'),
  })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('[backfill-tenant] falhou', err);
      process.exit(1);
    });
}

module.exports = backfillTenant;
