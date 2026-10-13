import { Types } from 'mongoose';
import { PermissionBits } from 'librechat-data-provider';
import { createModelAccess } from '../modelAccess';

const opusId = new Types.ObjectId();
const litellmId = new Types.ObjectId();

function makeAccess(opts: {
  governedModels?: Record<string, Types.ObjectId>;
  governedEndpoints?: Record<string, Types.ObjectId>;
  grantedBits?: Record<string, number>; // keyed by resourceId.toString()
}) {
  return createModelAccess({
    getGovernedResourceMap: async () => ({
      models: new Map(Object.entries(opts.governedModels ?? {})),
      endpoints: new Map(Object.entries(opts.governedEndpoints ?? {})),
    }),
    getUserPrincipals: async () => [{ principalType: 'user', principalId: new Types.ObjectId() }],
    getEffectivePermissionsForResources: async (_p, _rt, ids) => {
      const m = new Map<string, number>();
      for (const id of ids) m.set(id.toString(), opts.grantedBits?.[id.toString()] ?? 0);
      return m;
    },
  });
}

const user = { id: new Types.ObjectId().toString(), role: 'user' };

it('passes through models when nothing is governed', async () => {
  const access = makeAccess({});
  const out = await access.filterModelsByAccess(
    { anthropic: ['claude-opus-4', 'claude-haiku'] },
    user,
  );
  expect(out.anthropic).toEqual(['claude-opus-4', 'claude-haiku']);
});

it('hides a governed model the user cannot view', async () => {
  const access = makeAccess({
    governedModels: { 'anthropic::claude-opus-4': opusId },
    grantedBits: { [opusId.toString()]: 0 },
  });
  const out = await access.filterModelsByAccess(
    { anthropic: ['claude-opus-4', 'claude-haiku'] },
    user,
  );
  expect(out.anthropic).toEqual(['claude-haiku']);
});

it('shows a governed model the user can view', async () => {
  const access = makeAccess({
    governedModels: { 'anthropic::claude-opus-4': opusId },
    grantedBits: { [opusId.toString()]: PermissionBits.VIEW },
  });
  const out = await access.filterModelsByAccess(
    { anthropic: ['claude-opus-4', 'claude-haiku'] },
    user,
  );
  expect(out.anthropic).toEqual(['claude-opus-4', 'claude-haiku']);
});

it('hides all models of a governed endpoint without access, drops empty endpoint', async () => {
  const access = makeAccess({
    governedEndpoints: { litellm: litellmId },
    grantedBits: { [litellmId.toString()]: 0 },
  });
  const out = await access.filterModelsByAccess(
    { litellm: ['llama-3', 'mixtral'], anthropic: ['claude-haiku'] },
    user,
  );
  expect(out.litellm).toBeUndefined();
  expect(out.anthropic).toEqual(['claude-haiku']);
});

it('canUseModel returns false for governed-no-access and true for ungoverned', async () => {
  const access = makeAccess({
    governedModels: { 'anthropic::claude-opus-4': opusId },
    grantedBits: { [opusId.toString()]: 0 },
  });
  expect(await access.canUseModel('anthropic', 'claude-opus-4', user)).toBe(false);
  expect(await access.canUseModel('anthropic', 'claude-haiku', user)).toBe(true);
});

it('matches governed models case-insensitively (no case-variant bypass)', async () => {
  const access = makeAccess({
    // Registered with different casing than the request supplies.
    governedModels: { 'OpenAI::GPT-4': opusId },
    grantedBits: { [opusId.toString()]: 0 },
  });
  // canUseModel: a lowercase request must still hit the governed entry.
  expect(await access.canUseModel('openai', 'gpt-4', user)).toBe(false);
  // filterModelsByAccess: the model is hidden regardless of casing.
  const out = await access.filterModelsByAccess({ openAI: ['gpt-4', 'gpt-4o-mini'] }, user);
  expect(out.openAI).toEqual(['gpt-4o-mini']);
});

it('matches governed endpoints case-insensitively', async () => {
  const access = makeAccess({
    governedEndpoints: { LiteLLM: litellmId },
    grantedBits: { [litellmId.toString()]: 0 },
  });
  const out = await access.filterModelsByAccess({ litellm: ['llama-3', 'mixtral'] }, user);
  expect(out.litellm).toBeUndefined();
});

/**
 * modelSpecs are served by /api/config, a payload that never went through
 * `filterModelsByAccess` (which only guards GET /api/models). With
 * `enforce: true` the chat's model picker is driven exclusively by modelSpecs,
 * so an unfiltered payload silently re-exposes every governed model to every
 * user.
 */
describe('filterModelSpecsByAccess', () => {
  const specsConfig = {
    enforce: true,
    prioritize: true,
    addedEndpoints: ['agents', 'bedrock'],
    list: [
      { name: 'anthropic__opus', preset: { endpoint: 'anthropic', model: 'claude-opus-4' } },
      { name: 'anthropic__haiku', preset: { endpoint: 'anthropic', model: 'claude-haiku' } },
    ],
  };

  it('passes the config through untouched when nothing is governed', async () => {
    const access = makeAccess({});
    expect(await access.filterModelSpecsByAccess(specsConfig, user)).toEqual(specsConfig);
  });

  it('drops the spec of a governed model the user cannot view', async () => {
    const access = makeAccess({
      governedModels: { 'anthropic::claude-opus-4': opusId },
      grantedBits: { [opusId.toString()]: 0 },
    });
    const out = await access.filterModelSpecsByAccess(specsConfig, user);
    expect(out?.list.map((spec) => spec.name)).toEqual(['anthropic__haiku']);
  });

  it('keeps the spec of a governed model the user was granted', async () => {
    const access = makeAccess({
      governedModels: { 'anthropic::claude-opus-4': opusId },
      grantedBits: { [opusId.toString()]: PermissionBits.VIEW },
    });
    const out = await access.filterModelSpecsByAccess(specsConfig, user);
    expect(out?.list.map((spec) => spec.name)).toEqual(['anthropic__opus', 'anthropic__haiku']);
  });

  it('drops every spec of a governed endpoint the user cannot view', async () => {
    const access = makeAccess({
      governedEndpoints: { anthropic: litellmId },
      grantedBits: { [litellmId.toString()]: 0 },
    });
    const out = await access.filterModelSpecsByAccess(specsConfig, user);
    expect(out?.list).toEqual([]);
  });

  it('drops a governed addedEndpoint the user cannot view', async () => {
    const access = makeAccess({
      governedEndpoints: { bedrock: litellmId },
      grantedBits: { [litellmId.toString()]: 0 },
    });
    const out = await access.filterModelSpecsByAccess(specsConfig, user);
    expect(out?.addedEndpoints).toEqual(['agents']);
  });

  it('matches governed model specs case-insensitively', async () => {
    const access = makeAccess({
      governedModels: { 'Anthropic::Claude-Opus-4': opusId },
      grantedBits: { [opusId.toString()]: 0 },
    });
    const out = await access.filterModelSpecsByAccess(specsConfig, user);
    expect(out?.list.map((spec) => spec.name)).toEqual(['anthropic__haiku']);
  });

  it('returns null/undefined configs unchanged', async () => {
    const access = makeAccess({ governedModels: { 'anthropic::claude-opus-4': opusId } });
    expect(await access.filterModelSpecsByAccess(undefined, user)).toBeUndefined();
    expect(await access.filterModelSpecsByAccess(null, user)).toBeNull();
  });
});

/**
 * Bypass cruzado entre empresas, reportado pela validação em navegador (2026-09-13):
 * `tnb.user` via e usava `tenante-alfa`, governado pela Tenante sem grant nenhum para a
 * TNB. `getGovernedResourceMap` trazia só a governança da própria empresa, e
 * `canViewModel`/`canUseModel` liam "não encontrei" como "não governado → libera".
 *
 * Governado por outra empresa **nega**. Governado pela própria, avalia o ACL.
 */
describe('modelo governado por outra empresa', () => {
  const foreignId = new Types.ObjectId();

  const makeCrossTenantAccess = (opts: {
    ownModels?: Record<string, Types.ObjectId>;
    foreignModels?: string[];
    grantedBits?: Record<string, number>;
  }) =>
    createModelAccess({
      getGovernedResourceMap: async () => ({
        models: new Map(Object.entries(opts.ownModels ?? {})),
        endpoints: new Map(),
        foreignModels: new Set(opts.foreignModels ?? []),
      }),
      getUserPrincipals: async () => [{ principalType: 'user', principalId: new Types.ObjectId() }],
      getEffectivePermissionsForResources: async (_p, _rt, ids) => {
        const m = new Map<string, number>();
        for (const id of ids) m.set(id.toString(), opts.grantedBits?.[id.toString()] ?? 0);
        return m;
      },
    });

  it('esconde da listagem o modelo governado por outra empresa', async () => {
    const access = makeCrossTenantAccess({ foreignModels: ['AcmeAI::tenante-alfa'] });

    const out = await access.filterModelsByAccess({ AcmeAI: ['tenante-alfa', 'tnb-livre'] }, user);

    expect(out.AcmeAI).toEqual(['tnb-livre']);
  });

  it('nega a invocação, não só a listagem', async () => {
    const access = makeCrossTenantAccess({ foreignModels: ['AcmeAI::tenante-alfa'] });

    /** Sem isto, bastava mandar o `model` no corpo da completion. */
    await expect(access.canUseModel('AcmeAI', 'tenante-alfa', user)).resolves.toBe(false);
    await expect(access.canUseModel('AcmeAI', 'tnb-livre', user)).resolves.toBe(true);
  });

  it('esconde também em modelSpecs, a segunda superfície', async () => {
    const access = makeCrossTenantAccess({ foreignModels: ['anthropic::claude-opus-4'] });

    const out = await access.filterModelSpecsByAccess(
      {
        enforce: true,
        list: [
          { name: 'alheio', preset: { endpoint: 'anthropic', model: 'claude-opus-4' } },
          { name: 'meu', preset: { endpoint: 'anthropic', model: 'claude-haiku' } },
        ],
      },
      user,
    );

    expect(out?.list.map((spec) => spec.name)).toEqual(['meu']);
  });

  it('casa sem olhar caixa, para não haver bypass por capitalização', async () => {
    const access = makeCrossTenantAccess({ foreignModels: ['AcmeAI::Tenante-Alfa'] });

    await expect(access.canUseModel('acmeai', 'tenante-alfa', user)).resolves.toBe(false);
  });

  it('a regra da própria empresa tem precedência sobre a estrangeira', async () => {
    /** Mesmo modelo governado pelas duas: a entrada própria decide. */
    const access = makeCrossTenantAccess({
      ownModels: { 'AcmeAI::compartilhado': foreignId },
      foreignModels: ['AcmeAI::compartilhado'],
      grantedBits: { [foreignId.toString()]: PermissionBits.VIEW },
    });

    await expect(access.canUseModel('AcmeAI', 'compartilhado', user)).resolves.toBe(true);
    const out = await access.filterModelsByAccess({ AcmeAI: ['compartilhado'] }, user);
    expect(out.AcmeAI).toEqual(['compartilhado']);
  });

  it('governança estrangeira sozinha não desliga a filtragem', async () => {
    /**
     * `resolveGovernance` curto-circuitava para `null` quando a empresa não tinha
     * governança própria — e `null` significa "libera tudo".
     */
    const access = makeCrossTenantAccess({ foreignModels: ['AcmeAI::tenante-alfa'] });

    const out = await access.filterModelsByAccess({ AcmeAI: ['tenante-alfa'] }, user);

    expect(out.AcmeAI).toEqual([]);
  });

  it('modelo sem governança nenhuma segue aberto — o default não muda', async () => {
    const access = makeCrossTenantAccess({ foreignModels: ['AcmeAI::tenante-alfa'] });

    const out = await access.filterModelsByAccess({ outro: ['modelo-livre'] }, user);

    expect(out.outro).toEqual(['modelo-livre']);
  });
});
