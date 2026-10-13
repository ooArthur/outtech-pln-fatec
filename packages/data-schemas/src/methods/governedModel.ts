import type { Mongoose, Types } from 'mongoose';
import type { IGovernedModel } from '~/types/governedModel';

/** Tipo explícito: o build (isolatedDeclarations, upstream v0.8.7) não infere o retorno. */
export type GovernedModelMethods = {
  createGovernedModel: (data: Partial<IGovernedModel>) => Promise<IGovernedModel>;
  deleteGovernedModel: (
    id: string | Types.ObjectId,
    tenantId?: string,
  ) => Promise<{ deletedCount: number }>;
  listGovernedModels: (tenantId?: string) => Promise<IGovernedModel[]>;
  getGovernedModelById: (
    id: string | Types.ObjectId,
    tenantId?: string,
  ) => Promise<IGovernedModel | null>;
  getGovernedResourceMap: (tenantId?: string) => Promise<{
    endpoints: Map<string, Types.ObjectId>;
    models: Map<string, Types.ObjectId>;
    foreignModels: Set<string>;
  }>;
};

export function createGovernedModelMethods(mongoose: Mongoose): GovernedModelMethods {
  const GovernedModel = () => mongoose.model<IGovernedModel>('GovernedModel');

  async function createGovernedModel(data: Partial<IGovernedModel>): Promise<IGovernedModel> {
    return GovernedModel().create(data);
  }

  async function deleteGovernedModel(
    id: string | Types.ObjectId,
    tenantId?: string,
  ): Promise<{ deletedCount: number }> {
    const res = await GovernedModel().deleteOne({ _id: id, ...(tenantId && { tenantId }) });
    return { deletedCount: res.deletedCount ?? 0 };
  }

  async function listGovernedModels(tenantId?: string): Promise<IGovernedModel[]> {
    return GovernedModel()
      .find({ ...(tenantId && { tenantId }) })
      .lean<IGovernedModel[]>();
  }

  async function getGovernedModelById(
    id: string | Types.ObjectId,
    tenantId?: string,
  ): Promise<IGovernedModel | null> {
    return GovernedModel()
      .findOne({ _id: id, ...(tenantId && { tenantId }) })
      .lean<IGovernedModel | null>();
  }

  /**
   * Uma entrada pertence ao escopo do chamador quando é da empresa dele ou é global.
   * Sem tenant no contexto (admin global), tudo é próprio.
   */
  function isOwnScope(docTenantId: string | undefined, tenantId?: string): boolean {
    if (!tenantId) {
      return true;
    }
    if (!docTenantId) {
      return true;
    }
    return docTenantId === tenantId;
  }

  async function getGovernedResourceMap(tenantId?: string): Promise<{
    endpoints: Map<string, Types.ObjectId>;
    models: Map<string, Types.ObjectId>;
    foreignModels: Set<string>;
  }> {
    /**
     * Lê TODAS as entradas e separa por escopo, em vez de filtrar no banco.
     *
     * O filtro no banco escondia a existência de governança de outra empresa, e o
     * pipeline lia "não encontrei" como "não governado → libera". Resultado: modelo
     * restrito pela empresa A ficava aberto para a empresa B. Precisamos saber que a entrada
     * existe para poder NEGAR, mesmo sem poder avaliá-la.
     */
    const docs = await GovernedModel()
      .find({})
      .select('_id resourceType endpoint modelId tenantId')
      .lean<
        Array<Pick<IGovernedModel, '_id' | 'resourceType' | 'endpoint' | 'modelId' | 'tenantId'>>
      >();
    const endpoints = new Map<string, Types.ObjectId>();
    const models = new Map<string, Types.ObjectId>();
    const foreignModels = new Set<string>();
    for (const d of docs) {
      const own = isOwnScope(d.tenantId, tenantId);
      if (d.resourceType === 'endpoint') {
        /**
         * Endpoint NÃO entra na negativa cruzada. Neste deploy existe um único endpoint
         * customizado, com o mesmo nome para as cinco empresas — "governado por outra
         * empresa" não carrega significado de dono aqui, e negar apagaria o endpoint
         * inteiro para todo mundo assim que uma empresa o governasse. Nome de modelo é
         * diferente: é prefixado por empresa (95 dos 96 num catálogo de cliente), então
         * pertence a uma só.
         */
        if (own) {
          endpoints.set(d.endpoint, d._id);
        }
        continue;
      }
      if (!d.modelId) {
        continue;
      }
      const key = `${d.endpoint}::${d.modelId}`;
      if (own) {
        models.set(key, d._id);
      } else {
        foreignModels.add(key);
      }
    }
    return { endpoints, models, foreignModels };
  }

  return {
    createGovernedModel,
    deleteGovernedModel,
    listGovernedModels,
    getGovernedModelById,
    getGovernedResourceMap,
  };
}
