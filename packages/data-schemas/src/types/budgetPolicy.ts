import type { Document, Types } from 'mongoose';

export interface IBudgetPolicy extends Document {
  scope: 'global' | 'tenant' | 'user' | 'group';
  tenantId?: string;
  userId?: Types.ObjectId;
  groupId?: Types.ObjectId;
  monthlyLimitUsd: number;
  warnThresholdPct: number;
  timezone: string;
  enabled: boolean;
  /** Liberação explícita de teto (só usuário por ora). Padrão false. */
  unlimited: boolean;
  updatedBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}
