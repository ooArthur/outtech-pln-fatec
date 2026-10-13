import type { Model } from 'mongoose';
import budgetPolicySchema from '~/schema/budgetPolicy';
import type * as t from '~/types';

/**
 * Propositalmente NÃO aplicamos applyTenantIsolation() aqui, apesar da tenantId.
 * Essa coleção armazena políticas em três níveis: global (sem tenantId),
 * tenant-scoped (tenantId='empresa-a'), e user-scoped (userId='...'). A política global
 * é o fallback quando não há policy específica para um tenant/usuário.
 *
 * Se aplicássemos tenant isolation, a política global seria filtrada quando lida
 * de dentro de um tenant context, silenciosamente tornando-a invisível. Isto é
 * o oposto do comportamento correto: o cascade busca (user → tenant → global)
 * e tenant isolation quebraria o fallback para global.
 *
 * O isolamento por tenant acontece na camada de rotas (routes/admin/budgets.js):
 * o endpoint filtra quais políticas são visíveis para o ator. Todas as leituras
 * rodam sob runAsSystem() para manter a política global acessível.
 */
export function createBudgetPolicyModel(
  mongoose: typeof import('mongoose'),
): Model<t.IBudgetPolicy> {
  return (
    mongoose.models.BudgetPolicy ||
    mongoose.model<t.IBudgetPolicy>('BudgetPolicy', budgetPolicySchema)
  );
}
