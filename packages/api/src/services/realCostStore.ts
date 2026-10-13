import { Types } from 'mongoose';
import type { Model } from 'mongoose';
import type {
  PendingGroup,
  ReconcileDeps,
  ReconcileOutcome,
  TrueUpRecord,
} from './reconcileRealCost';

/**
 * Acesso a Mongo do reconciliador de custo real (`reconcileRealCost.ts`).
 *
 * ⚠️ Rode dentro de `runAsSystem` e com `await` dentro dele: `Transaction` e
 * `Balance` aplicam isolamento por empresa, e o reconciliador não tem contexto de
 * request. Nenhuma escrita aqui cruza empresa — cada acerto vai para o saldo do
 * próprio dono da transação.
 */

/**
 * Linhas mais novas que isto ficam para o próximo ciclo. `spendTokens` grava o
 * prompt e a resposta em duas escritas seguidas; um ciclo entre elas veria a
 * mensagem pela metade e acertaria o saldo contra metade da estimativa.
 */
export const SETTLE_MS: number = 90 * 1000;

/** Tentativas do piso em zero do acerto de saldo (`applyTrueUp`). */
const TRUE_UP_ATTEMPTS = 3;

interface GroupRow {
  _id: string;
  user: Types.ObjectId | string;
  model?: string;
  idLists?: Array<string[] | null | undefined>;
  estimate?: number;
  rows: number;
  debitedRows: number;
  attempts?: number;
  anchorCompletion?: Types.ObjectId | null;
  anchorAny: Types.ObjectId;
  newest: Date;
}

function toGroup(row: GroupRow): PendingGroup {
  const ids = new Set<string>();
  for (const list of row.idLists ?? []) {
    for (const id of Array.isArray(list) ? list : []) {
      if (typeof id === 'string' && id.length > 0) {
        ids.add(id);
      }
    }
  }
  /* Linha anterior a `litellmRequestIds` (ou do caminho que já grava uma linha
   * por chamada): o próprio id é a única chamada. */
  if (ids.size === 0) {
    ids.add(row._id);
  }
  return {
    key: row._id,
    requestIds: [...ids],
    user: String(row.user),
    model: row.model ?? undefined,
    estimateCredits: Math.round(row.estimate ?? 0),
    rows: row.rows,
    allDebited: row.rows > 0 && row.debitedRows === row.rows,
    anchorId: String(row.anchorCompletion ?? row.anchorAny),
    attempts: row.attempts ?? 0,
    createdAt: row.newest,
  };
}

export type RealCostStore = Pick<
  ReconcileDeps,
  'findPending' | 'deferGroup' | 'describeKey' | 'finalizeGroup' | 'applyTrueUp' | 'recordTrueUp'
>;

/**
 * `_id` gerado no instante da escrita: um limite inferior por `_id` usa o
 * índice que toda coleção já tem, em vez de varrer a coleção pelo `createdAt`
 * (sem índice).
 */
export function objectIdSince(date: Date): Types.ObjectId {
  return Types.ObjectId.createFromTime(Math.floor(date.getTime() / 1000));
}

export function createRealCostStore({
  Transaction,
  Balance,
}: {
  Transaction: Model<unknown>;
  Balance: Model<unknown>;
}): RealCostStore {
  async function findPending({ since, now, limit }: { since: Date; now: Date; limit: number }) {
    const rows = await Transaction.aggregate<GroupRow>([
      {
        $match: {
          _id: { $gte: objectIdSince(since) },
          litellmRequestId: { $exists: true, $nin: [null, ''] },
          costReconciledAt: { $exists: false },
          createdAt: { $gte: since, $lte: new Date(now.getTime() - SETTLE_MS) },
          $or: [
            { costReconcileNextAt: { $exists: false } },
            { costReconcileNextAt: { $lte: now } },
          ],
        },
      },
      {
        $group: {
          _id: '$litellmRequestId',
          user: { $first: '$user' },
          model: { $first: '$model' },
          idLists: { $push: '$litellmRequestIds' },
          estimate: { $sum: { $abs: { $ifNull: ['$tokenValue', 0] } } },
          rows: { $sum: 1 },
          debitedRows: { $sum: { $cond: [{ $eq: ['$balanceDebited', true] }, 1, 0] } },
          attempts: { $max: { $ifNull: ['$costReconcileAttempts', 0] } },
          anchorCompletion: {
            $max: { $cond: [{ $eq: ['$tokenType', 'completion'] }, '$_id', null] },
          },
          anchorAny: { $min: '$_id' },
          newest: { $max: '$createdAt' },
        },
      },
      /* Mais novas primeiro: é o que o usuário está vendo agora. As antigas que
       * não aparecem no spend log já estão espaçadas por `costReconcileNextAt`. */
      { $sort: { newest: -1 } },
      { $limit: limit },
    ]);
    return rows.map(toGroup);
  }

  async function deferGroup(group: PendingGroup, nextAt: Date) {
    await Transaction.updateMany(
      { litellmRequestId: group.key, costReconciledAt: { $exists: false } },
      { $inc: { costReconcileAttempts: 1 }, $set: { costReconcileNextAt: nextAt } },
    );
  }

  /** Todas as linhas e donos da chave — reconciliadas ou não. */
  async function describeKey(group: PendingGroup) {
    const [shape] = await Transaction.aggregate<{ total: number; users: unknown[] }>([
      { $match: { litellmRequestId: group.key } },
      { $group: { _id: null, total: { $sum: 1 }, users: { $addToSet: '$user' } } },
    ]);
    return { total: shape?.total ?? 0, users: shape?.users?.length ?? 0 };
  }

  /**
   * Duas escritas, sem pipeline de update (o DocumentDB 5.0 não aceita `$set` de
   * estágio nem `$$REMOVE`; ver `documentdb.spec.ts`). O filtro `costReconciledAt`
   * ausente é a trava: cada linha só é gravada por quem chegar primeiro, e o
   * chamador só acerta o saldo quando esta chamada gravou TODAS.
   *
   * O custo real fica na linha âncora e as demais recebem 0, para
   * `SUM(realCostUsd)` contar a mensagem uma vez só — mesma regra de antes.
   *
   * A âncora vai PRIMEIRO: se o processo cair entre as duas escritas, as linhas que
   * sobram são tratadas como mensagem já reconciliada em parte (`partial` no
   * reconciliador): sem custo real e sem acerto, o lado seguro. Com as demais
   * primeiro, sobraria só a âncora e o custo da mensagem se perderia.
   * Quem não gravou a âncora devolve 0 sem tocar nas outras: quem a gravou é o
   * dono do grupo.
   */
  async function finalizeGroup(group: PendingGroup, outcome: ReconcileOutcome) {
    const anchor = new Types.ObjectId(group.anchorId);
    const base = { costReconciledAt: outcome.reconciledAt, costReconcileStatus: outcome.status };
    const pending = { litellmRequestId: group.key, costReconciledAt: { $exists: false } };

    const anchorSet: Record<string, unknown> = { ...base };
    if (outcome.litellmCostUsd !== undefined) {
      anchorSet.litellmCostUsd = outcome.litellmCostUsd;
    }
    if (outcome.realCostUsd !== undefined) {
      anchorSet.realCostUsd = outcome.realCostUsd;
    }
    const first = await Transaction.updateOne({ ...pending, _id: anchor }, { $set: anchorSet });
    const anchorWritten = first.modifiedCount ?? 0;
    if (anchorWritten === 0) {
      return 0;
    }

    const otherSet: Record<string, unknown> = { ...base };
    if (outcome.realCostUsd !== undefined) {
      otherSet.realCostUsd = 0;
    }
    const update: Record<string, unknown> = { $set: otherSet };
    if (outcome.litellmCostUsd !== undefined) {
      update.$unset = { litellmCostUsd: '' };
    }
    const rest = await Transaction.updateMany({ ...pending, _id: { $ne: anchor } }, update);
    return anchorWritten + (rest.modifiedCount ?? 0);
  }

  /**
   * Cobra a diferença com piso em zero, sem upsert — acerto nunca cria saldo.
   *
   * Sem pipeline de update (DocumentDB 5.0), então o piso em zero são dois updates
   * atômicos, cada um com a condição no filtro:
   *  1. há saldo suficiente: `$inc` negativo;
   *  2. não há (ou o campo não existe): zera.
   * O saldo pode mudar entre os dois filtros (outra cobrança ou reposição), então
   * repete até 3 vezes; sem casar em nenhuma, devolve `false` e o acerto fica como
   * "não aplicado" — o lado seguro.
   *
   * Mensagem anterior à última reposição do teto não é acertada: cobrar gasto de
   * setembro no teto novo de outubro seria punir o usuário pelo mês anterior.
   * `credits` é sempre maior que zero (o chamador só chega aqui com acerto > 0).
   */
  async function applyTrueUp(group: PendingGroup, credits: number) {
    const owner = {
      user: new Types.ObjectId(group.user),
      $or: [
        { lastPeriodReset: { $exists: false } },
        { lastPeriodReset: { $lte: group.createdAt } },
      ],
    };
    for (let attempt = 0; attempt < TRUE_UP_ATTEMPTS; attempt++) {
      const charged = await Balance.updateOne(
        { ...owner, tokenCredits: { $gte: credits } },
        { $inc: { tokenCredits: -credits } },
      );
      if ((charged.matchedCount ?? 0) > 0) {
        return true;
      }
      const floored = await Balance.updateOne(
        {
          user: owner.user,
          $and: [
            { $or: owner.$or },
            { $or: [{ tokenCredits: { $lt: credits } }, { tokenCredits: null }] },
          ],
        },
        { $set: { tokenCredits: 0 } },
      );
      if ((floored.matchedCount ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  /** Trilha do acerto na linha âncora. */
  async function recordTrueUp(group: PendingGroup, credits: number, record: TrueUpRecord) {
    const anchor = { _id: new Types.ObjectId(group.anchorId) };
    if (record === 'shadow') {
      await Transaction.updateOne(anchor, { $set: { balanceTrueUpShadowCredits: credits } });
      return;
    }
    if (record === 'pending') {
      await Transaction.updateOne(anchor, { $set: { balanceTrueUpPendingCredits: credits } });
      return;
    }
    if (record === 'applied') {
      await Transaction.updateOne(anchor, {
        $set: { balanceTrueUpCredits: credits },
        $unset: { balanceTrueUpPendingCredits: '' },
      });
      return;
    }
    await Transaction.updateOne(anchor, { $unset: { balanceTrueUpPendingCredits: '' } });
  }

  return { findPending, deferGroup, describeKey, finalizeGroup, applyTrueUp, recordTrueUp };
}
