const fs = require('fs');
const path = require('path');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { isSingleTenantMode } = require('@librechat/api');
const { PrincipalType, ResourceType, AccessRoleIds } = require('librechat-data-provider');

require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const connect = require('./connect');
const { buildPlan } = require('./lib/governancePlan');

/**
 * Cria grupos, governa modelos e concede quem pode vê-los, a partir de um manifesto
 * (ver `lib/governancePlan.js`). É o caminho em lote do que o painel faz modelo a modelo
 * (`/api/admin/governed-models` e `/api/admin/groups`), usado para trazer a segmentação
 * de acesso da plataforma que o cliente usava antes.
 *
 *   node config/seed-governance.js <manifesto.json | -> [--user-grants grants.json] \
 *        [--members membros.json] [--granted-by admin@empresa.com] \
 *        [--group-description "texto"] [--apply]
 *
 * - Dry-run por padrão; `--apply` grava (e exige `--granted-by`, um admin existente).
 * - `--group-description` é a descrição gravada nos grupos que o seed cria (o painel mostra);
 *   sem ela, vale `DEFAULT_GROUP_DESCRIPTION`. Grupo que já existe não é alterado.
 * - **Só aditivo**: cria o que falta e concede; nunca revoga, remove nem sobrescreve.
 *   Reexecutar é seguro e é como se concede a quem ainda não tinha feito login.
 * - Só em `SINGLE_TENANT_MODE=true` (grupos e governança sem empresa). Em deploy
 *   multiempresa o painel é o caminho, para não cruzar tenant por engano.
 * - Usuário do `--user-grants` que ainda não existe é listado e pulado, não é erro.
 * - `--members` (grupo -> e-mails) cria também os grupos sem modelo e coloca cada pessoa
 *   no seu grupo (`$addToSet`; nunca tira ninguém). Quem ainda não tem conta é só
 *   contado, sem imprimir e-mail: reexecute depois do primeiro login.
 */

const MODEL_VIEWER = AccessRoleIds?.MODEL_VIEWER ?? 'model_viewer';
/** Descrição dos grupos criados pelo seed quando `--group-description` não é passado. */
const DEFAULT_GROUP_DESCRIPTION = 'Criado pelo seed-governance';

function parseArgs(argv) {
  const args = { apply: false, manifest: null, userGrants: null, members: null, grantedBy: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') {
      args.apply = true;
    } else if (a === '--user-grants') {
      args.userGrants = argv[++i];
    } else if (a === '--members') {
      args.members = argv[++i];
    } else if (a === '--granted-by') {
      args.grantedBy = argv[++i];
    } else if (a === '--group-description') {
      args.groupDescription = argv[++i];
    } else if (!args.manifest) {
      args.manifest = a;
    } else {
      throw new Error(`argumento inesperado: ${a}`);
    }
  }
  if (!args.manifest) {
    throw new Error('uso: seed-governance.js <manifesto.json | -> [opções] [--apply]');
  }
  return args;
}

const readJson = (file) =>
  JSON.parse(fs.readFileSync(file === '-' ? 0 : path.resolve(file), 'utf8'));

async function seedGovernance(args) {
  const manifest = readJson(args.manifest);
  const userGrants = args.userGrants ? readJson(args.userGrants) : {};
  const members = args.members ? readJson(args.members) : {};
  const plan = buildPlan(manifest, userGrants, members);

  logger.info('[seed-governance] plano', {
    apply: args.apply,
    grupos: plan.groups.length,
    modelos: plan.models.length,
    grantsPorGrupo: plan.models.reduce((n, m) => n + m.groups.length, 0),
    grantsPorUsuario: plan.models.reduce((n, m) => n + m.users.length, 0),
    vinculosDeMembros: Object.values(plan.members).reduce((n, emails) => n + emails.length, 0),
  });

  if (args.apply && !args.grantedBy) {
    throw new Error('--apply exige --granted-by <e-mail de um admin existente>');
  }

  await connect();
  if (!isSingleTenantMode()) {
    throw new Error(
      'SINGLE_TENANT_MODE não está ativo: este script só roda em deploy de empresa única',
    );
  }

  const db = require('~/models');
  const permissionService = require('~/server/services/PermissionService');

  const result = {
    gruposCriados: [],
    gruposExistentes: [],
    modelosGovernados: [],
    modelosJaGovernados: [],
    concedidos: 0,
    usuariosAusentes: [],
    membrosAdicionados: 0,
    membrosSemConta: 0,
  };

  const actor = args.grantedBy
    ? await runAsSystem(() => db.findUser({ email: args.grantedBy.trim().toLowerCase() }))
    : null;
  if (args.apply) {
    if (!actor) {
      throw new Error(`--granted-by: usuário não encontrado (${args.grantedBy})`);
    }
    if (actor.role !== 'ADMIN') {
      throw new Error(`--granted-by: ${args.grantedBy} não é admin`);
    }
  }

  /** Grupos: só os `local` do mesmo nome; nunca remove membro de um existente. */
  const groupIds = new Map();
  for (const name of plan.groups) {
    const existing = await runAsSystem(() => db.findGroupByQuery({ name, source: 'local' }));
    if (existing) {
      groupIds.set(name, existing._id);
      result.gruposExistentes.push(name);
      continue;
    }
    result.gruposCriados.push(name);
    if (args.apply) {
      const created = await runAsSystem(() =>
        db.createGroup({
          name,
          description: args.groupDescription ?? DEFAULT_GROUP_DESCRIPTION,
          source: 'local',
          memberIds: [],
        }),
      );
      groupIds.set(name, created._id);
    }
  }

  /** Membros: cada e-mail é resolvido uma vez; só entra em grupo que existe (ou foi criado). */
  const userByEmail = new Map();
  for (const [groupName, emails] of Object.entries(plan.members)) {
    for (const email of emails) {
      if (!userByEmail.has(email)) {
        userByEmail.set(email, await runAsSystem(() => db.findUser({ email })));
      }
      const user = userByEmail.get(email);
      if (!user) {
        result.membrosSemConta += 1;
        continue;
      }
      if (args.apply) {
        await runAsSystem(() => db.addUserToGroup(user._id, groupIds.get(groupName)));
      }
      result.membrosAdicionados += 1;
    }
  }

  const governed = await runAsSystem(() => db.listGovernedModels());
  const governedByKey = new Map(
    governed
      .filter((g) => g.resourceType === 'model')
      .map((g) => [`${g.endpoint}::${g.modelId}`.toLowerCase(), g]),
  );

  const grant = async (entry, principalType, principalId) => {
    await permissionService.grantPermission({
      principalType,
      principalId,
      resourceType: ResourceType.MODEL,
      resourceId: entry._id,
      accessRoleId: MODEL_VIEWER,
      grantedBy: actor._id,
    });
    result.concedidos += 1;
  };

  for (const model of plan.models) {
    const key = `${plan.endpoint}::${model.modelId}`.toLowerCase();
    let entry = governedByKey.get(key);
    if (entry) {
      result.modelosJaGovernados.push(model.modelId);
    } else {
      result.modelosGovernados.push(model.modelId);
      if (args.apply) {
        entry = await runAsSystem(() =>
          db.createGovernedModel({
            resourceType: 'model',
            endpoint: plan.endpoint,
            modelId: model.modelId,
            label: model.modelId,
            createdBy: actor._id,
          }),
        );
      }
    }

    for (const email of model.users) {
      const user = await runAsSystem(() => db.findUser({ email }));
      if (!user) {
        result.usuariosAusentes.push(`${model.modelId} <- ${email}`);
        continue;
      }
      if (args.apply) {
        await grant(entry, PrincipalType.USER, user._id.toString());
      }
    }
    if (!args.apply) {
      continue;
    }
    for (const role of model.roles) {
      await grant(entry, PrincipalType.ROLE, role);
    }
    for (const groupName of model.groups) {
      await grant(entry, PrincipalType.GROUP, groupIds.get(groupName).toString());
    }
  }

  logger.info('[seed-governance] resumo', {
    gruposCriados: result.gruposCriados.length,
    gruposExistentes: result.gruposExistentes.length,
    modelosGovernados: result.modelosGovernados.length,
    modelosJaGovernados: result.modelosJaGovernados.length,
    concedidos: args.apply ? result.concedidos : 0,
    usuariosAusentes: result.usuariosAusentes.length,
    membrosAdicionados: result.membrosAdicionados,
    membrosSemConta: result.membrosSemConta,
  });
  if (result.gruposCriados.length > 0) {
    logger.info(
      `[seed-governance] grupos ${args.apply ? 'criados' : 'a criar'}:\n  ${result.gruposCriados.join('\n  ')}`,
    );
  }
  if (result.modelosGovernados.length > 0) {
    logger.info(
      `[seed-governance] modelos ${args.apply ? 'governados' : 'a governar'}:\n  ${result.modelosGovernados.join('\n  ')}`,
    );
  }
  if (result.usuariosAusentes.length > 0) {
    logger.info(
      `[seed-governance] sem conta no AiHub ainda (reexecute depois do primeiro login):\n  ${result.usuariosAusentes.join('\n  ')}`,
    );
  }
  if (!args.apply) {
    logger.info('[seed-governance] DRY-RUN. Nada foi gravado. Rode com --apply para gravar.');
  }
  return result;
}

if (require.main === module) {
  seedGovernance(parseArgs(process.argv.slice(2)))
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('[seed-governance] falhou', err);
      process.exit(1);
    });
}

module.exports = { seedGovernance, parseArgs };
