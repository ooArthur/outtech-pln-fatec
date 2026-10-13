import mongoose from 'mongoose';
import transactionSchema from '../transaction';

describe('transaction schema — real cost fields', () => {
  const Model =
    mongoose.models.TxRealCostTest || mongoose.model('TxRealCostTest', transactionSchema);

  it('persists litellmRequestId, realCostUsd, costReconciledAt', () => {
    const now = new Date();
    const doc = new Model({
      user: new mongoose.Types.ObjectId(),
      tokenType: 'completion',
      litellmRequestId: 'chatcmpl-abc123',
      realCostUsd: 0.0000539,
      costReconciledAt: now,
    });
    expect(doc.litellmRequestId).toBe('chatcmpl-abc123');
    expect(doc.realCostUsd).toBeCloseTo(0.0000539, 10);
    expect(doc.costReconciledAt).toBe(now);
    const err = doc.validateSync();
    expect(err).toBeUndefined();
  });

  it('has an index on litellmRequestId', () => {
    const idx = transactionSchema.indexes();
    const paths = idx.map(([fields]) => Object.keys(fields)).flat();
    expect(paths).toContain('litellmRequestId');
  });
});
