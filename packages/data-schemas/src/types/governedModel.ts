import type { Document, Types } from 'mongoose';

export interface IGovernedModel extends Document {
  _id: Types.ObjectId;
  /** 'model' governs a single model id within an endpoint; 'endpoint' governs the whole endpoint */
  resourceType: 'model' | 'endpoint';
  /** endpoint name as it appears in modelsConfig (e.g. 'anthropic', 'litellm') */
  endpoint: string;
  /** specific model id; omitted for endpoint-level entries */
  modelId?: string;
  /** optional friendly label shown in admin UI */
  label?: string;
  tenantId?: string;
  createdBy: Types.ObjectId;
}
