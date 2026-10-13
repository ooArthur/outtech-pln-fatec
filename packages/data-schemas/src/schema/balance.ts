import { Schema } from 'mongoose';
import { REFILL_INTERVAL_UNITS } from 'librechat-data-provider';
import type * as t from '~/types';

const balanceSchema: Schema<t.IBalance> = new Schema<t.IBalance>({
  user: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  // 1000 tokenCredits = 1 mill ($0.001 USD)
  tokenCredits: {
    type: Number,
    default: 0,
  },
  /** Baseline used to preserve spending if budget materialization loses creation. */
  initialTokenCredits: {
    type: Number,
  },
  // Automatic refill settings
  autoRefillEnabled: {
    type: Boolean,
    default: false,
  },
  refillIntervalValue: {
    type: Number,
    default: 30,
  },
  refillIntervalUnit: {
    type: String,
    enum: REFILL_INTERVAL_UNITS,
    default: 'days',
  },
  lastRefill: {
    type: Date,
    default: Date.now,
  },
  // amount to add on each refill
  refillAmount: {
    type: Number,
    default: 0,
  },
  tenantId: {
    type: String,
    index: true,
  },
  /**
   * Teto do período em tokenCredits, materializado a partir da política.
   * Guardado para que o rollover não dependa de reconsultar a cascata.
   */
  periodLimit: {
    type: Number,
  },
  /** When true, the next limited sync must rematerialize a fresh full cap. */
  wasUnlimited: {
    type: Boolean,
  },
  /** Quando o teto foi reposto pela última vez. Chave da idempotência. */
  lastPeriodReset: {
    type: Date,
  },
  /** Credits held by in-flight requests; released when each request settles, or pruned once expired */
  reservations: {
    type: [
      {
        _id: false,
        id: { type: String, required: true },
        amount: { type: Number, required: true },
        expiresAt: { type: Date, required: true },
      },
    ],
    default: undefined,
    select: false,
  },
  reservedCredits: {
    type: Number,
    select: false,
  },
  pendingRefill: {
    type: {
      transactionId: { type: Schema.Types.ObjectId, required: true },
      rawAmount: { type: Number, required: true },
    },
    _id: false,
    default: undefined,
    select: false,
  },
});

/** One balance per user is required for atomic first materialization. */
balanceSchema.index({ user: 1 }, { name: 'user_1_unique', unique: true });

export default balanceSchema;
