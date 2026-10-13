import { prepareTokenSpend } from '../transactions';
import type { PricingFns, TxMetadata } from '../transactions';

const pricing: PricingFns = {
  getMultiplier: () => 1,
  getCacheMultiplier: () => 1,
};

describe('prepareTokenSpend — litellmRequestId propagation', () => {
  it('stamps litellmRequestId on both prompt and completion docs', () => {
    const txMetadata: TxMetadata = {
      user: 'u1',
      context: 'message',
      conversationId: 'c1',
      model: 'claude-haiku-4-5',
      litellmRequestId: 'chatcmpl-abc123',
    };

    const entries = prepareTokenSpend(
      txMetadata,
      { promptTokens: 14, completionTokens: 7 },
      pricing,
    );

    expect(entries).toHaveLength(2);
    for (const e of entries) {
      expect(e.doc.litellmRequestId).toBe('chatcmpl-abc123');
    }
  });
});
