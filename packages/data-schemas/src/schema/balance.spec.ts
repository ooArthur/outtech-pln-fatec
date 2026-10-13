import balanceSchema from './balance';

describe('balance schema indexes', () => {
  it('enforces one balance document per user', () => {
    expect(balanceSchema.indexes()).toContainEqual([
      { user: 1 },
      expect.objectContaining({ name: 'user_1_unique', unique: true }),
    ]);
  });
});
