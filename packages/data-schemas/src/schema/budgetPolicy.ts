import { Schema } from 'mongoose';
import type * as t from '~/types';

const budgetPolicySchema: Schema<t.IBudgetPolicy> = new Schema<t.IBudgetPolicy>(
  {
    scope: {
      type: String,
      enum: ['global', 'tenant', 'user', 'group'],
      required: true,
    },
    /** Presente apenas em `scope: 'tenant'`. */
    tenantId: {
      type: String,
      index: true,
    },
    /** Presente apenas em `scope: 'user'`. */
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    /** Presente apenas em `scope: 'group'`. */
    groupId: {
      type: Schema.Types.ObjectId,
      ref: 'Group',
      index: true,
    },
    /**
     * Canônico em USD — é a moeda em que o Bedrock cobra e o LiteLLM reporta.
     * Guardar em USD e converter só na exibição evita o teto "mudar sozinho"
     * quando o câmbio mexe.
     */
    monthlyLimitUsd: {
      type: Number,
      required: true,
      min: 0,
    },
    /** Percentual de consumo a partir do qual o usuário é avisado. */
    warnThresholdPct: {
      type: Number,
      default: 80,
      min: 1,
      max: 100,
    },
    /**
     * De quem é o "fim do mês". Sem isto explícito, o reset cairia às 21h do
     * dia 30 para os tenants brasileiros.
     */
    timezone: {
      type: String,
      default: 'America/Sao_Paulo',
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    /**
     * Liberação explícita de teto (Opção B). Quando `true`, o usuário nunca é
     * bloqueado, independente de `monthlyLimitUsd` — é o ÚNICO jeito de não ter
     * teto, já que a ausência de política agora é fail-closed (bloqueado).
     * Só a nível de usuário por ora (a rota recusa `unlimited` em tenant/global).
     */
    unlimited: {
      type: Boolean,
      default: false,
    },
    updatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true },
);

/**
 * Um documento por nível. Duas políticas no mesmo nível tornariam o teto
 * não-determinístico — a cascata escolheria uma por acaso de ordenação.
 * `groupId` entra no índice para o nível de grupo: sem ele, duas políticas de
 * grupos distintos colidiriam em `{scope:'group', tenantId:null, userId:null}`.
 */
budgetPolicySchema.index({ scope: 1, tenantId: 1, userId: 1, groupId: 1 }, { unique: true });

export default budgetPolicySchema;
