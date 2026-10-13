import type { Document, Types } from 'mongoose';
import { CursorPaginationParams } from '~/common';

export type TenantState = 'resolved' | 'unresolved';

export interface TenantResolutionMetadata {
  /** Origin of the latest resolution/check (kept open for future handlers). */
  source: string;
  checkedAt: Date;
  previousTenantId?: string;
  mismatchCount: number;
}

export interface IGroup extends Document {
  _id: Types.ObjectId;
  name: string;
  description?: string;
  email?: string;
  avatar?: string;
  /** Array of member IDs (stores idOnTheSource values, not ObjectIds) */
  memberIds?: string[];
  source: 'local' | 'entra' | 'scim';
  /** External ID (e.g., Entra ID) - required for non-local sources */
  idOnTheSource?: string;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** Compact metadata for the latest tenant resolution or membership check. */
  tenantResolution?: TenantResolutionMetadata;
}

export interface CreateGroupRequest {
  name: string;
  description?: string;
  email?: string;
  avatar?: string;
  memberIds?: string[];
  source: 'local' | 'entra' | 'scim';
  idOnTheSource?: string;
  tenantId?: string;
}

export interface UpdateGroupRequest {
  name?: string;
  description?: string;
  email?: string;
  avatar?: string;
  memberIds?: string[];
  source?: 'local' | 'entra' | 'ldap' | 'scim';
  idOnTheSource?: string;
  tenantId?: string;
}

export interface GroupFilterOptions extends CursorPaginationParams {
  // Includes email, name and description
  search?: string;
  source?: 'local' | 'entra' | 'ldap' | 'scim';
  tenantState?: TenantState;
  hasMember?: string;
}
