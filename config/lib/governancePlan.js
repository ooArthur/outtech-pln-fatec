/**
 * Planejamento puro do `seed-governance.js`: valida o manifesto e o expande no estado
 * desejado (grupos a existir + quem pode ver cada modelo). Sem banco, sem efeitos —
 * é o que os testes cobrem e o que o dry-run imprime.
 *
 * Manifesto (JSON):
 * {
 *   "endpoint": "AiHub",
 *   "adminRole": "ADMIN",                    // papel que enxerga TUDO que for governado
 *   "tiers": {                               // camadas cumulativas: cada camada vê as anteriores
 *     "order": ["basic", "intermediate", "advanced"],
 *     "models": { "basic": ["Claude Haiku 4.5"], "intermediate": [...], "advanced": [...] },
 *     "groups": { "basic": ["g-basic"], "intermediate": ["g-int", "g-int-2"], "advanced": [] }
 *   },
 *   "restricted": [                          // modelos fora das camadas, com grupos próprios
 *     { "modelId": "Base de Conhecimento - RH", "groups": ["g-kb-rh"] },
 *     { "modelId": "Base de Conhecimento - TI" }      // sem grupo = só o papel admin
 *   ]
 * }
 *
 * Grants por usuário (arquivo à parte, com e-mails — nunca versionado):
 *   { "<modelId>": ["pessoa@empresa.com", ...] }
 *
 * Membros dos grupos (arquivo à parte, com e-mails — nunca versionado). Toda chave vira
 * grupo, mesmo sem membro nem modelo ligado a ela:
 *   { "<grupo>": ["pessoa@empresa.com", ...] }
 *
 * Regra de ouro: tudo que entra aqui vira modelo GOVERNADO. O app não tem bypass de
 * admin — governado sem grant some até para o admin — por isso o papel admin é
 * concedido explicitamente em cada modelo.
 */

function fail(message) {
  throw new Error(`manifesto inválido: ${message}`);
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    fail('esperava um objeto');
  }
  if (!isNonEmptyString(manifest.endpoint)) {
    fail('`endpoint` é obrigatório');
  }
  if (!isNonEmptyString(manifest.adminRole)) {
    fail('`adminRole` é obrigatório (sem ele, modelo governado some até para o admin)');
  }
  const { tiers, restricted = [] } = manifest;
  if (tiers) {
    const { order, models, groups } = tiers;
    if (!Array.isArray(order) || order.length === 0 || !order.every(isNonEmptyString)) {
      fail('`tiers.order` precisa listar as camadas, da mais básica à mais ampla');
    }
    for (const tier of order) {
      if (!Array.isArray(models?.[tier])) {
        fail(`camada "${tier}" sem lista em \`tiers.models\``);
      }
      if (!Array.isArray(groups?.[tier])) {
        fail(`camada "${tier}" sem lista em \`tiers.groups\``);
      }
    }
    const extras = [...Object.keys(models), ...Object.keys(groups)].filter(
      (t) => !order.includes(t),
    );
    if (extras.length > 0) {
      fail(`camadas fora de \`tiers.order\`: ${[...new Set(extras)].join(', ')}`);
    }
  }
  if (!Array.isArray(restricted)) {
    fail('`restricted` precisa ser uma lista');
  }
  for (const entry of restricted) {
    if (!isNonEmptyString(entry?.modelId)) {
      fail('todo item de `restricted` precisa de `modelId`');
    }
    if (entry.groups !== undefined && !Array.isArray(entry.groups)) {
      fail(`\`groups\` de "${entry.modelId}" precisa ser lista`);
    }
  }
  return manifest;
}

/**
 * @param {object} manifest
 * @param {Record<string, string[]>} [userGrants] modelId -> e-mails
 * @param {Record<string, string[]>} [members] grupo -> e-mails
 * @returns {{ endpoint: string, groups: string[], members: Record<string, string[]>, models: Array<{ modelId: string, groups: string[], roles: string[], users: string[], origin: string }> }}
 */
function buildPlan(manifest, userGrants = {}, members = {}) {
  validateManifest(manifest);
  const { endpoint, adminRole, tiers, restricted = [] } = manifest;

  /** modelId -> { groups:Set, users:Set, origin } — a mesma pessoa/grupo nunca duplica. */
  const byModel = new Map();
  const touch = (modelId, origin) => {
    if (!byModel.has(modelId)) {
      byModel.set(modelId, { groups: new Set(), users: new Set(), origin });
    } else if (byModel.get(modelId).origin !== origin) {
      fail(
        `modelo "${modelId}" aparece em mais de um lugar (${byModel.get(modelId).origin} e ${origin})`,
      );
    }
    return byModel.get(modelId);
  };

  if (tiers) {
    const { order, models, groups } = tiers;
    order.forEach((tier, index) => {
      /** Cumulativo: o grupo da camada N vê os modelos das camadas 0..N. */
      const visibleModels = order.slice(0, index + 1).flatMap((t) => models[t]);
      for (const modelId of visibleModels) {
        const entry = touch(modelId, 'tiers');
        groups[tier].forEach((g) => entry.groups.add(g));
      }
    });
    // Modelo de uma camada sem nenhum grupo ainda precisa existir como governado.
    for (const tier of order) {
      for (const modelId of models[tier]) {
        touch(modelId, 'tiers');
      }
    }
  }

  for (const entry of restricted) {
    const target = touch(entry.modelId, 'restricted');
    (entry.groups ?? []).forEach((g) => target.groups.add(g));
  }

  for (const [modelId, emails] of Object.entries(userGrants)) {
    if (!byModel.has(modelId)) {
      fail(`grant por usuário para modelo fora do manifesto: "${modelId}"`);
    }
    for (const email of emails) {
      if (!isNonEmptyString(email) || !email.includes('@')) {
        fail(`e-mail inválido no grant de "${modelId}"`);
      }
      byModel.get(modelId).users.add(email.trim().toLowerCase());
    }
  }

  const models = [...byModel.entries()].map(([modelId, v]) => ({
    modelId,
    groups: [...v.groups].sort(),
    roles: [adminRole],
    users: [...v.users].sort(),
    origin: v.origin,
  }));
  const memberPlan = {};
  for (const [group, emails] of Object.entries(members)) {
    if (!isNonEmptyString(group) || !Array.isArray(emails)) {
      fail('"members" precisa mapear nome de grupo para lista de e-mails');
    }
    const normalized = emails.map((email) => {
      if (!isNonEmptyString(email) || !email.includes('@')) {
        fail(`e-mail inválido nos membros de "${group}"`);
      }
      return email.trim().toLowerCase();
    });
    memberPlan[group] = [...new Set(normalized)].sort();
  }

  const groups = [
    ...new Set([...models.flatMap((m) => m.groups), ...Object.keys(memberPlan)]),
  ].sort();
  return { endpoint, groups, members: memberPlan, models };
}

module.exports = { validateManifest, buildPlan };
