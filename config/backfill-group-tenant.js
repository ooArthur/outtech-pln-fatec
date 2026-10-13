const path = require('path');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { resolveTenant, parseTenantGroupMap } = require('@librechat/api');

require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const connect = require('./connect');

const { Group } = require('~/db/models');

/**
 * Backfill de `Group.tenantId` (decisão 1a do orçamento por grupo).
 *
 * A empresa DONA de um grupo é resolvida a partir do NOME dele, via
 * `TENANT_GROUP_MAP` — a MESMA fonte autoritativa que já decide a empresa dos
 * MEMBROS (`resolveTenant`/`fromGroups`, usada pelo backfill de usuário e pelo
 * gatilho SCIM). Assim `Group.tenantId` concorda com a empresa que a cascata
 * atribui aos membros, e o isolamento de orçamento por grupo (`admin/budget.js`
 * compara `Group.tenantId` ao ator) ganha um sinal confiável.
 *
 * Só grava em grupos que AINDA NÃO têm `tenantId` e cujo nome RESOLVE para uma
 * empresa. Grupos locais criados no painel sem nome mapeado permanecem sem
 * empresa (global) — seu orçamento fica a cargo do admin global, o que é o
 * comportamento desejado. Nunca apaga nem sobrescreve um `tenantId` existente.
 *
 * Dry-run por padrão; `--apply` grava.
 */
async function backfillGroupTenant({ apply = false } = {}) {
  await connect();

  const config = {
    domainMap: {},
    groupMap: parseTenantGroupMap(process.env.TENANT_GROUP_MAP),
  };

  logger.info('[backfill-group-tenant] iniciando', {
    apply,
    gruposMapeados: Object.keys(config.groupMap).length,
  });

  /* Leitura de todo o banco (script CLI, sem contexto de tenant): sem
   * `runAsSystem` o plugin de isolamento do `Group` injetaria `.where` ou
   * lançaria sob TENANT_ISOLATION_STRICT. Mesmo padrão do backfill de usuário. */
  const groups = await runAsSystem(async () =>
    Group.find({ $or: [{ tenantId: null }, { tenantId: { $exists: false } }] }, '_id name').lean(),
  );

  const written = [];
  const unresolved = [];
  let confirmedWrites = 0;

  for (const group of groups) {
    const resolution = resolveTenant({ groupNames: [group.name] }, config);
    if (!resolution.tenantId) {
      unresolved.push(group.name || String(group._id));
      continue;
    }
    const entry = { name: group.name, tenantId: resolution.tenantId };
    if (apply) {
      const res = await runAsSystem(async () =>
        Group.updateOne({ _id: group._id }, { $set: { tenantId: resolution.tenantId } }),
      );
      entry.written = (res?.modifiedCount ?? 0) > 0;
      if (entry.written) {
        confirmedWrites += 1;
      }
    }
    written.push(entry);
  }

  logger.info('[backfill-group-tenant] resumo', {
    gruposSemEmpresa: groups.length,
    resolvidos: written.length,
    naoResolvidos: unresolved.length,
    gravados: apply ? confirmedWrites : 0,
  });

  if (written.length > 0) {
    logger.info(
      `[backfill-group-tenant] ${apply ? 'gravados' : 'seriam gravados'}:\n` +
        written.map((w) => `  ${w.name} -> ${w.tenantId}`).join('\n'),
    );
  }
  if (unresolved.length > 0) {
    logger.info(
      `[backfill-group-tenant] sem empresa mapeada (${unresolved.length}) — permanecem globais:\n  ` +
        unresolved.join('\n  '),
    );
  }
  if (!apply) {
    logger.info('[backfill-group-tenant] DRY-RUN. Nada foi gravado. Rode com --apply para gravar.');
  }

  return { written, unresolved };
}

if (require.main === module) {
  backfillGroupTenant({ apply: process.argv.includes('--apply') })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('[backfill-group-tenant] falhou', err);
      process.exit(1);
    });
}

module.exports = backfillGroupTenant;
