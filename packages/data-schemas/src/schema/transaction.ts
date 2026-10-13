import mongoose, { Schema, Document, Types } from 'mongoose';

// @ts-ignore
export interface ITransaction extends Document {
  user: Types.ObjectId;
  conversationId?: string;
  tokenType: 'prompt' | 'completion' | 'credits';
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  readTokens?: number;
  messageId?: string;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** LiteLLM completion id (chatcmpl-...) — join key para o LiteLLM_SpendLogs. */
  litellmRequestId?: string;
  /**
   * TODAS as chamadas ao modelo que a mensagem fez (agente com ferramenta faz
   * várias). `litellmRequestId` guarda só a última; o custo real é a soma destas.
   */
  litellmRequestIds?: string[];
  /** Custo real em USD reportado pelo LiteLLM (reconciliado async). */
  realCostUsd?: number;
  /** Quando o reconcile de custo real rodou para este doc. */
  costReconciledAt?: Date;
  /**
   * Resultado do reconcile: `ok` (custo coerente, gravado em `realCostUsd`),
   * `zero_cost` (a LiteLLM cobrou 0 com tokens > 0 — ela não tem o preço),
   * `price_mismatch` (custo incoerente com o preço que ela declara),
   * `unverified` (custo > 0, mas o catálogo não traz preço para conferir) ou
   * `shared_id` (o mesmo id da LiteLLM em mais de um usuário — custo não
   * atribuível). Só `ok` acerta o saldo; só `ok` e `unverified` gravam
   * `realCostUsd` — nos demais, Análises fica com a estimativa.
   */
  costReconcileStatus?: 'ok' | 'zero_cost' | 'price_mismatch' | 'unverified' | 'shared_id';
  /** Custo bruto que a LiteLLM devolveu, mesmo quando incoerente (diagnóstico). */
  litellmCostUsd?: number;
  /** A estimativa desta linha foi descontada do saldo (orçamento ligado). */
  balanceDebited?: boolean;
  /** Créditos cobrados a mais no acerto pelo custo real. */
  balanceTrueUpCredits?: number;
  /**
   * Acerto decidido e ainda não confirmado no saldo. Sobra aqui só se o processo
   * caiu entre decidir e cobrar — a trilha de auditoria desse intervalo.
   */
  balanceTrueUpPendingCredits?: number;
  /** Idem, em modo sombra: calculado e registrado, NÃO aplicado ao saldo. */
  balanceTrueUpShadowCredits?: number;
  /** Buscas sem resposta no spend log da LiteLLM (a gravação dela é assíncrona). */
  costReconcileAttempts?: number;
  /** Próxima busca permitida — espaçamento crescente, para id que não aparece. */
  costReconcileNextAt?: Date;
}

const transactionSchema: Schema<ITransaction> = new Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    conversationId: {
      type: String,
      ref: 'Conversation',
      index: true,
    },
    tokenType: {
      type: String,
      enum: ['prompt', 'completion', 'credits'],
      required: true,
    },
    model: {
      type: String,
      index: true,
    },
    context: {
      type: String,
    },
    valueKey: {
      type: String,
    },
    rate: Number,
    rawAmount: Number,
    tokenValue: Number,
    inputTokens: { type: Number },
    writeTokens: { type: Number },
    readTokens: { type: Number },
    messageId: { type: String },
    tenantId: {
      type: String,
      index: true,
    },
    litellmRequestId: {
      type: String,
      index: true,
      sparse: true,
    },
    realCostUsd: { type: Number },
    costReconciledAt: { type: Date },
    /* `default: undefined`: sem isso o Mongoose grava `[]` em toda transação. */
    litellmRequestIds: { type: [String], default: undefined },
    costReconcileStatus: {
      type: String,
      enum: ['ok', 'zero_cost', 'price_mismatch', 'unverified', 'shared_id'],
    },
    litellmCostUsd: { type: Number },
    balanceDebited: { type: Boolean },
    balanceTrueUpCredits: { type: Number },
    balanceTrueUpPendingCredits: { type: Number },
    balanceTrueUpShadowCredits: { type: Number },
    costReconcileAttempts: { type: Number },
    costReconcileNextAt: { type: Date },
  },
  {
    timestamps: true,
  },
);

export default transactionSchema;
