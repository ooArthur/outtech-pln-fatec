import { Types } from 'mongoose';
import { PrincipalType, PrincipalModel } from 'librechat-data-provider';
import { getTenantId, runAsSystem, SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import type { FilterQuery, Model, ClientSession } from 'mongoose';
import type { TCustomConfig } from 'librechat-data-provider';
import type { IConfig } from '~/types';
import { BASE_CONFIG_PRINCIPAL_ID } from '~/admin/capabilities';
import { escapeRegExp } from '~/utils/string';

/**
 * Alvo EXPLÍCITO de uma operação de Config.
 *
 * `tenantId: null` é o documento global; uma string é o documento daquela
 * empresa. Existe porque o alvo derivado do contexto ALS não consegue expressar
 * "admin global operando no documento da empresa X": o ator não tem empresa no
 * contexto, e sem alvo explícito a operação cairia no documento global.
 *
 * É OPCIONAL de propósito. Sem ele, o comportamento é exatamente o de antes
 * (alvo derivado do ALS), o que mantém intactas as três cascatas de exclusão que
 * chamam `deleteConfig` — `packages/api/src/admin/groups.ts`, `roles.ts` e
 * `users.ts` — onde o alvo derivado do ator já é o correto.
 *
 * Na LEITURA serve a um caso específico e sensível: a política do painel mora no
 * documento GLOBAL e precisa ser lida de lá mesmo quando o ator é de uma empresa.
 * Sem alvo explícito, o plugin de isolamento injetaria o filtro da empresa e a
 * política lida seria a do doc dela — que é justamente o que um admin de empresa
 * usaria para forjar a própria liberação.
 */
export interface ConfigScope {
  tenantId: string | null;
}

/** Tombstones a field write clears: the written path and its ancestors below the section. */
export function getTombstonePathsToClear(fieldPath: string): string[] {
  const parts = fieldPath.split('.');
  if (parts.length <= 1) {
    return [fieldPath];
  }
  return parts.slice(1).map((_, index) => parts.slice(0, index + 2).join('.'));
}

function getPathAndDescendantsRegex(fieldPath: string): RegExp {
  return new RegExp(`^${escapeRegExp(fieldPath)}(?:\\.|$)`);
}

export function createConfigMethods(mongoose: typeof import('mongoose')): {
  listAllConfigs: (filter?: { isActive?: boolean }, session?: ClientSession) => Promise<IConfig[]>;
  findConfigByPrincipal: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    session?: ClientSession,
    readScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  getApplicableConfigs: (
    principals?: Array<{ principalType: string; principalId?: string | Types.ObjectId }>,
    session?: ClientSession,
  ) => Promise<IConfig[]>;
  upsertConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    overrides: Partial<TCustomConfig>,
    priority: number,
    session?: ClientSession,
    options?: { expectEmpty?: boolean; preservePriority?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  patchConfigFields: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  tombstoneConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fieldPath: string,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  unsetConfigField: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    fieldPath: string,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
  toggleConfigActive: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    isActive: boolean,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ) => Promise<IConfig | null>;
} {
  async function findConfigByPrincipal(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { includeInactive?: boolean },
    session?: ClientSession,
    readScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const filter: {
      principalType: PrincipalType;
      principalId: string;
      isActive?: boolean;
      tenantId?: string | null;
    } = {
      principalType,
      principalId: principalId.toString(),
    };
    if (!options?.includeInactive) {
      filter.isActive = true;
    }
    if (!readScope) {
      return await Config.findOne(filter)
        .session(session ?? null)
        .lean<IConfig>();
    }

    /* Alvo explícito: o filtro carrega o tenant E a leitura roda fora do contexto
     * da empresa, senão o plugin de isolamento injetaria `.where({ tenantId })` do
     * ator e o `tenantId: null` do filtro nunca casaria. É o que permite ler a
     * política global estando no contexto de uma empresa. */
    filter.tenantId = readScope.tenantId;
    return await runAsSystem(
      async () =>
        await Config.findOne(filter)
          .session(session ?? null)
          .lean<IConfig>(),
    );
  }

  async function listAllConfigs(
    filter?: { isActive?: boolean },
    session?: ClientSession,
  ): Promise<IConfig[]> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const where: { isActive?: boolean } = {};
    if (filter?.isActive !== undefined) {
      where.isActive = filter.isActive;
    }
    return await Config.find(where)
      .sort({ priority: 1 })
      .session(session ?? null)
      .lean<IConfig[]>();
  }

  async function getApplicableConfigs(
    principals?: Array<{ principalType: string; principalId?: string | Types.ObjectId }>,
    session?: ClientSession,
  ): Promise<IConfig[]> {
    const Config = mongoose.models.Config as Model<IConfig>;

    const basePrincipal = {
      principalType: PrincipalType.ROLE as string,
      principalId: BASE_CONFIG_PRINCIPAL_ID,
    };

    const principalsQuery = [basePrincipal];

    if (principals && principals.length > 0) {
      for (const p of principals) {
        if (p.principalId !== undefined) {
          principalsQuery.push({
            principalType: p.principalType,
            principalId: p.principalId.toString(),
          });
        }
      }
    }

    const filtro = { $or: principalsQuery, isActive: true };
    const tenantId = getTenantId();

    /**
     * Contexto de sistema: sem escopo nenhum, como antes.
     */
    if (tenantId === SYSTEM_TENANT_ID) {
      return await Config.find(filtro)
        .sort({ priority: 1 })
        .session(session ?? null)
        .lean<IConfig[]>();
    }

    /**
     * O documento GLOBAL (sem tenantId) vale para a instalação inteira — é onde
     * mora o que não varia por empresa, como o branding.
     *
     * O plugin de isolamento filtra `tenantId` por igualdade estrita, então uma
     * consulta feita dentro do contexto de uma empresa NÃO traria este documento:
     * o usuário com empresa perdia todos os overrides globais de uma vez. Por
     * isso a busca dos globais roda como sistema, que desliga a injeção.
     *
     * `{ tenantId: null }` casa tanto null quanto campo ausente.
     */
    /**
     * ⚠️ `await` DENTRO do runAsSystem, não fora. Query do Mongoose é preguiçosa:
     * os hooks rodam na execução, não na construção. Devolver a query sem
     * aguardá-la faria o `exec` acontecer já fora do contexto de sistema — de
     * volta no contexto da empresa — e o plugin injetaria o tenant outra vez,
     * anulando o filtro `tenantId: null`.
     */
    const globais = await runAsSystem(async () =>
      Config.find({ ...filtro, tenantId: null })
        .sort({ priority: 1 })
        .session(session ?? null)
        .lean<IConfig[]>()
        .exec(),
    );

    /**
     * Sem empresa no contexto, devolver só os globais. Sem este recorte, uma
     * consulta fora de contexto traria os documentos de TODAS as empresas e os
     * mesclaria — a configuração de uma vazaria para a visão das outras.
     */
    if (!tenantId) {
      return globais;
    }

    const daEmpresa = await Config.find(filtro)
      .sort({ priority: 1 })
      .session(session ?? null)
      .lean<IConfig[]>();

    /** Globais primeiro: a mescla aplica em ordem, então a empresa vence. */
    return [...globais, ...daEmpresa];
  }

  /**
   * Escopo de ESCRITA de Config. Espelha o tratamento manual que
   * `getApplicableConfigs` já faz na leitura, e existe pelo mesmo motivo: `Config`
   * é registrado SEM `allowGlobal` (`~/models/config.ts`), e o plugin de
   * isolamento não injeta nada quando não há empresa no contexto
   * (`tenantFilter` de `~/tenant/policy` não devolve filtro fora do escopo de empresa).
   *
   * Consequência sem este recorte: um admin verdadeiramente global escreve com a
   * query crua `{ principalType, principalId }`, e como CADA empresa tem seu
   * próprio documento com o MESMO par, o Mongo casa com o primeiro que encontrar —
   * não determinístico. Em produção isso sobrescreveu o Config de uma empresa
   * quando a intenção era criar o documento global.
   *
   * `SYSTEM_TENANT_ID` conta como global de propósito: uma escrita sem empresa
   * resolvida tem que ter como alvo o documento global, nunca o de uma empresa
   * sorteada. (Difere da leitura, onde contexto de sistema significa "tudo" —
   * ali devolver demais é visibilidade, aqui escrever demais é corrupção.)
   *
   * `{ tenantId: null }` casa tanto o campo nulo quanto o AUSENTE, e num `upsert`
   * ainda carrega a igualdade para o documento inserido — é o que faz o doc global
   * nascer com `tenantId: null` em vez de sem o campo.
   */
  function resolveWriteScope(explicit?: ConfigScope): {
    isGlobalWrite: boolean;
    scopeFilter: { tenantId?: string | null };
    explicitTenant?: string | null;
  } {
    /* Alvo explícito ganha do ALS: é o que permite o admin global gravar no
     * documento global (alvo `null`) mesmo que um dia ele tenha empresa no
     * contexto, e no documento de uma empresa escolhida. */
    if (explicit) {
      const target = explicit.tenantId;
      return {
        isGlobalWrite: target === null,
        scopeFilter: { tenantId: target },
        explicitTenant: target,
      };
    }
    const tenantId = getTenantId();
    const isGlobalWrite = !tenantId || tenantId === SYSTEM_TENANT_ID;
    return { isGlobalWrite, scopeFilter: isGlobalWrite ? { tenantId: null } : {} };
  }

  /**
   * Roda a escrita dentro do contexto de sistema quando ela é global.
   *
   * ⚠️ O caminho GLOBAL continua inerte, e o comentário existe para que ninguém o
   * leia como proteção ativa. O caminho de empresa EXPLÍCITA, ao contrário, é
   * load-bearing: ver o comentário dentro da função.
   * A política de isolamento (`tenantFilter` em `~/tenant/policy`, usada pelo
   * `writeMiddleware` do plugin) não filtra sem empresa nem como sistema — exatamente as
   * duas condições que definem `isGlobalWrite`. Logo, no caminho global o plugin
   * nunca injetaria nada, e remover esta escapada não muda resultado nenhum
   * (confirmado por sabotagem: nenhum teste fica vermelho sem ela). Quem faz o
   * trabalho de verdade é o `tenantId: null` no filtro.
   *
   * Mantida de propósito, por duas razões: torna a intenção simétrica à leitura
   * (`getApplicableConfigs`, onde a escapada É load-bearing porque o contexto é de
   * uma empresa e o alvo é o documento global), e passa a ser necessária no dia em
   * que `isGlobalWrite` incluir um ator que TEM empresa no contexto. Note que o
   * admin com `crossTenantRead` NÃO é esse caso: a flag concede leitura ampla, não
   * escrita — ele tem empresa no contexto, `isGlobalWrite` é falso, e ele escreve
   * no documento da própria empresa, que é o comportamento correto.
   *
   * O `await` interno é o que garante a semântica se ela um dia passar a valer:
   * `runAsSystem` é `tenantStorage.run`, que sai do contexto de forma SÍNCRONA, e
   * query do Mongoose é preguiçosa — devolver a query sem aguardá-la aqui faria o
   * `exec` acontecer já fora do contexto.
   */
  async function runWrite<T>(
    scope: { isGlobalWrite: boolean; explicitTenant?: string | null },
    run: () => Promise<T>,
  ): Promise<T> {
    if (scope.isGlobalWrite) {
      return await runAsSystem(async () => await run());
    }
    /* Empresa EXPLÍCITA: entra no contexto dela para que o hook de escrita do
     * plugin carimbe o mesmo tenant que o filtro seleciona. Sem isso, um upsert
     * disparado por admin global (que não tem empresa no ALS) criaria o documento
     * sem carimbo — invisível para a própria empresa na leitura seguinte. É a
     * mesma classe de bug já corrigida na governança de modelo, e o mesmo padrão
     * de `withResourceTenant` em `api/server/routes/admin/governedModels.js`. */
    if (typeof scope.explicitTenant === 'string') {
      return await tenantStorage.run({ tenantId: scope.explicitTenant }, async () => await run());
    }
    return await run();
  }

  async function upsertConfig(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    overrides: Partial<TCustomConfig>,
    priority: number,
    session?: ClientSession,
    options?: { expectEmpty?: boolean; preservePriority?: boolean },
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;

    const query: FilterQuery<IConfig> = {
      principalType,
      principalId: principalId.toString(),
      ...scopeFilter,
    };
    if (options?.expectEmpty) {
      query.$and = [
        { $or: [{ overrides: { $eq: {} } }, { overrides: { $exists: false } }] },
        { $or: [{ tombstones: { $size: 0 } }, { tombstones: { $exists: false } }] },
      ];
    }

    const update = {
      $set: {
        principalModel,
        overrides,
        ...(options?.preservePriority ? {} : { priority }),
        isActive: true,
      },
      ...(options?.preservePriority ? { $setOnInsert: { priority } } : {}),
      $inc: { configVersion: 1 },
    };

    const mongoOptions = {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    };

    try {
      return await runWrite(scope, () =>
        Config.findOneAndUpdate(query, update, mongoOptions).exec(),
      );
    } catch (err: unknown) {
      if ((err as { code?: number }).code === 11000) {
        if (options?.expectEmpty) {
          return null;
        }
        /* Recuperação do E11000 também no escopo da escrita: sem `scopeFilter`, o
         * admin global casaria o documento de uma empresa qualquer (incidente de
         * 2026-09-14). */
        return await runWrite(scope, () =>
          Config.findOneAndUpdate(
            { principalType, principalId: principalId.toString(), ...scopeFilter },
            { $set: update.$set, $inc: update.$inc },
            { new: true, ...(session ? { session } : {}) },
          ).exec(),
        );
      }
      throw err;
    }
  }

  async function patchConfigFields(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fields: Record<string, unknown>,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;

    const setPayload: { principalModel: PrincipalModel; priority: number; [key: string]: unknown } =
      {
        principalModel,
        priority,
      };

    for (const [path, value] of Object.entries(fields)) {
      setPayload[`overrides.${path}`] = value;
    }

    const tombstonesToClear = [...new Set(Object.keys(fields).flatMap(getTombstonePathsToClear))];

    const options = {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    };

    const update: Record<string, unknown> = {
      $set: setPayload,
      $inc: { configVersion: 1 },
    };
    if (tombstonesToClear.length > 0) {
      update.$pull = { tombstones: { $in: tombstonesToClear } };
    }

    /* Escopo de escrita obrigatório aqui — o auto-merge da v0.8.7 tinha deixado
     * esta query sem `scopeFilter`/`runWrite`, reabrindo o incidente de
     * 2026-09-14 (escrita global casando com o documento de uma empresa). */
    return await runWrite(scope, () =>
      Config.findOneAndUpdate(
        { principalType, principalId: principalId.toString(), ...scopeFilter },
        update,
        options,
      ).exec(),
    );
  }

  async function tombstoneConfigField(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    principalModel: PrincipalModel,
    fieldPath: string,
    priority: number,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;

    const options = {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    };

    return await runWrite(scope, () =>
      Config.findOneAndUpdate(
        { principalType, principalId: principalId.toString(), ...scopeFilter },
        {
          $set: {
            principalModel,
            priority,
          },
          $unset: { [`overrides.${fieldPath}`]: '' },
          $addToSet: { tombstones: fieldPath },
          $inc: { configVersion: 1 },
        },
        options,
      ).exec(),
    );
  }

  async function unsetConfigField(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    fieldPath: string,
    session?: ClientSession,
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;

    const options = {
      new: true,
      ...(session ? { session } : {}),
    };

    return await runWrite(scope, () =>
      Config.findOneAndUpdate(
        { principalType, principalId: principalId.toString(), ...scopeFilter },
        {
          $unset: { [`overrides.${fieldPath}`]: '' },
          $pull: { tombstones: { $regex: getPathAndDescendantsRegex(fieldPath) } },
          $inc: { configVersion: 1 },
        },
        options,
      ).exec(),
    );
  }

  async function deleteConfig(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;
    const filter: FilterQuery<IConfig> = {
      principalType,
      principalId: principalId.toString(),
      ...scopeFilter,
    };
    if (options?.expectEmpty) {
      filter.$and = [
        { $or: [{ overrides: { $eq: {} } }, { overrides: { $exists: false } }] },
        { $or: [{ tombstones: { $size: 0 } }, { tombstones: { $exists: false } }] },
      ];
    }
    return await runWrite(scope, () =>
      Config.findOneAndDelete(filter)
        .session(session ?? null)
        .exec(),
    );
  }

  async function toggleConfigActive(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    isActive: boolean,
    session?: ClientSession,
    options?: { expectEmpty?: boolean },
    writeScope?: ConfigScope,
  ): Promise<IConfig | null> {
    const Config = mongoose.models.Config as Model<IConfig>;
    const scope = resolveWriteScope(writeScope);
    const { scopeFilter } = scope;
    const filter: FilterQuery<IConfig> = {
      principalType,
      principalId: principalId.toString(),
      ...scopeFilter,
    };
    if (options?.expectEmpty) {
      filter.$and = [
        { $or: [{ overrides: { $eq: {} } }, { overrides: { $exists: false } }] },
        { $or: [{ tombstones: { $size: 0 } }, { tombstones: { $exists: false } }] },
      ];
    }
    return await runWrite(scope, () =>
      Config.findOneAndUpdate(
        filter,
        { $set: { isActive } },
        { new: true, ...(session ? { session } : {}) },
      ).exec(),
    );
  }

  return {
    listAllConfigs,
    findConfigByPrincipal,
    getApplicableConfigs,
    upsertConfig,
    patchConfigFields,
    tombstoneConfigField,
    unsetConfigField,
    deleteConfig,
    toggleConfigActive,
  };
}

export type ConfigMethods = ReturnType<typeof createConfigMethods>;
