const mockPolicyFind = jest.fn();
const mockUserFindOne = jest.fn();
const mockGroupFind = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  runAsSystem: (callback) => callback(),
}));

jest.mock('@librechat/api', () => ({
  syncUserBudget: jest.fn(),
}));

jest.mock('~/db/models', () => ({
  BudgetPolicy: { find: (...args) => mockPolicyFind(...args) },
  User: { findOne: (...args) => mockUserFindOne(...args) },
  Group: { find: (...args) => mockGroupFind(...args) },
}));

const { findBudgetPolicies } = require('./budgetSync');

const leanOf = (value) => ({ lean: () => Promise.resolve(value) });

describe('findBudgetPolicies tenant isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUserFindOne.mockReturnValue(leanOf({ idOnTheSource: 'shared-id' }));
    mockGroupFind.mockImplementation((filter) =>
      leanOf(filter.tenantId === null ? [] : [{ _id: 'foreign-group' }]),
    );
    mockPolicyFind.mockImplementation((filter) =>
      leanOf(
        filter.scope === 'group'
          ? [
              {
                scope: 'group',
                groupId: 'foreign-group',
                monthlyLimitUsd: 999,
                enabled: true,
              },
            ]
          : [{ scope: 'global', monthlyLimitUsd: 10, enabled: true }],
      ),
    );
  });

  it('fails closed for group policies while the user has no trusted tenant', async () => {
    const policies = await findBudgetPolicies('user-a', null);

    expect(mockGroupFind).toHaveBeenCalledWith({ memberIds: 'shared-id', tenantId: null }, '_id');
    expect(policies.group).toBeNull();
    expect(policies.global).toMatchObject({ scope: 'global', monthlyLimitUsd: 10 });
  });
});
