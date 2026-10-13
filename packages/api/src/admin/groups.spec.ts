import { Types } from 'mongoose';
import { PrincipalType } from 'librechat-data-provider';
import type { IGroup, IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { AdminGroupsDeps } from './groups';
import { createAdminGroupsHandlers } from './groups';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

describe('createAdminGroupsHandlers', () => {
  let validId: string;
  let validUserId: string;

  beforeEach(() => {
    validId = new Types.ObjectId().toString();
    validUserId = new Types.ObjectId().toString();
  });

  function mockGroup(overrides: Partial<IGroup> = {}): IGroup {
    return {
      _id: new Types.ObjectId(validId),
      name: 'Test Group',
      source: 'local',
      memberIds: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    } as IGroup;
  }

  function mockUser(overrides: Partial<IUser> = {}): IUser {
    return {
      _id: new Types.ObjectId(validUserId),
      name: 'Test User',
      email: 'test@example.com',
      avatar: 'https://example.com/avatar.png',
      ...overrides,
    } as IUser;
  }

  function createReqRes(
    overrides: {
      params?: Record<string, string>;
      query?: Record<string, string>;
      body?: Record<string, unknown>;
      user?: Record<string, unknown>;
    } = {},
  ) {
    const req = {
      params: overrides.params ?? {},
      query: overrides.query ?? {},
      body: overrides.body ?? {},
      user: overrides.user ?? { tenantId: 'tenant-a' },
    } as unknown as ServerRequest;

    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const res = { status, json } as unknown as Response;

    return { req, res, status, json };
  }

  function createDeps(overrides: Partial<AdminGroupsDeps> = {}): AdminGroupsDeps {
    return {
      listGroups: jest.fn().mockResolvedValue([]),
      countGroups: jest.fn().mockResolvedValue(0),
      findGroupById: jest.fn().mockResolvedValue(mockGroup()),
      createGroup: jest.fn().mockResolvedValue(mockGroup()),
      updateGroupById: jest.fn().mockResolvedValue(mockGroup()),
      deleteGroup: jest.fn().mockResolvedValue(mockGroup()),
      addUserToGroup: jest.fn().mockResolvedValue({ user: mockUser(), group: mockGroup() }),
      removeUserFromGroup: jest.fn().mockResolvedValue({ user: mockUser(), group: mockGroup() }),
      removeMemberById: jest.fn().mockResolvedValue(mockGroup()),
      findUsers: jest.fn().mockResolvedValue([]),
      analyzeGroupMembershipTenants: jest.fn().mockResolvedValue({
        mismatchedMembers: [],
        tenantDistribution: [],
        suggestion: null,
        membersWithoutTenant: [],
        unresolvedMemberIds: [],
      }),
      runAsSystem: <T>(fn: () => Promise<T>) => fn(),
      deleteConfig: jest.fn().mockResolvedValue(null),
      deleteAclEntries: jest.fn().mockResolvedValue({ deletedCount: 0 }),
      ...overrides,
    };
  }

  describe('listGroups', () => {
    it('returns groups with total, limit, offset', async () => {
      const groups = [mockGroup()];
      const deps = createDeps({
        listGroups: jest.fn().mockResolvedValue(groups),
        countGroups: jest.fn().mockResolvedValue(1),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ query: {} });

      await handlers.listGroups(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({
        groups: [expect.objectContaining({ tenantState: 'unresolved' })],
        total: 1,
        unresolvedCount: 1,
        limit: 50,
        offset: 0,
      });
    });

    it('passes source and search filters with pagination', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({
        query: { source: 'entra', search: 'engineering', limit: '20', offset: '10' },
      });

      await handlers.listGroups(req, res);

      expect(deps.listGroups).toHaveBeenCalledWith({
        source: 'entra',
        search: 'engineering',
        limit: 20,
        offset: 10,
      });
      expect(deps.countGroups).toHaveBeenCalledWith({
        source: 'entra',
        search: 'engineering',
      });
    });

    it('passes search filter alone', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({ query: { search: 'eng' } });

      await handlers.listGroups(req, res);

      expect(deps.listGroups).toHaveBeenCalledWith({ search: 'eng', limit: 50, offset: 0 });
      expect(deps.countGroups).toHaveBeenCalledWith({ search: 'eng' });
    });

    it('ignores invalid source values', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({ query: { source: 'invalid' } });

      await handlers.listGroups(req, res);

      expect(deps.listGroups).toHaveBeenCalledWith({ limit: 50, offset: 0 });
      expect(deps.countGroups).toHaveBeenCalledWith({});
    });

    it('clamps limit and offset', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({ query: { limit: '999', offset: '-5' } });

      await handlers.listGroups(req, res);

      expect(deps.listGroups).toHaveBeenCalledWith({ limit: 200, offset: 0 });
    });

    it('returns 400 when search exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        query: { search: 'a'.repeat(201) },
      });

      await handlers.listGroups(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'search must not exceed 200 characters' });
      expect(deps.listGroups).not.toHaveBeenCalled();
    });

    it('returns 500 when countGroups fails', async () => {
      const deps = createDeps({
        countGroups: jest.fn().mockRejectedValue(new Error('count failed')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGroups(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list groups' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({ listGroups: jest.fn().mockRejectedValue(new Error('db down')) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes();

      await handlers.listGroups(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to list groups' });
    });
  });

  describe('getGroup', () => {
    it('returns group with 200', async () => {
      const group = mockGroup();
      const deps = createDeps({ findGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ group });
    });

    it('returns 400 for invalid ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: 'not-an-id' } });

      await handlers.getGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
      expect(deps.findGroupById).not.toHaveBeenCalled();
    });

    it('returns 404 when group not found', async () => {
      const deps = createDeps({ findGroupById: jest.fn().mockResolvedValue(null) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroup(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        findGroupById: jest.fn().mockRejectedValue(new Error('db down')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroup(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to get group' });
    });
  });

  describe('createGroup', () => {
    it('creates group and returns 201', async () => {
      const group = mockGroup();
      const deps = createDeps({ createGroup: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'New Group', description: 'A group' },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(json).toHaveBeenCalledWith({ group });
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'New Group',
          description: 'A group',
          source: 'local',
          memberIds: [],
        }),
      );
    });

    it('carimba tenantId da empresa do admin criador (decisão 1a)', async () => {
      const { logger } = jest.requireMock('@librechat/data-schemas');
      const deps = createDeps({ createGroup: jest.fn().mockResolvedValue(mockGroup()) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { name: 'Grupo da Empresa' },
        user: { id: 'admin-tnb', tenantId: 'tnb' },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tnb',
          tenantResolution: expect.objectContaining({
            source: 'admin-create',
            mismatchCount: 0,
            checkedAt: expect.any(Date),
          }),
        }),
      );
      expect(logger.info).toHaveBeenCalledWith(
        '[adminGroups] tenant resolution',
        expect.objectContaining({
          actorId: 'admin-tnb',
          origin: 'admin-create',
          previousTenantId: null,
          newTenantId: 'tnb',
        }),
      );
    });

    it('preserves the previously accepted scim source on admin create', async () => {
      const deps = createDeps({ createGroup: jest.fn().mockResolvedValue(mockGroup()) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { name: 'SCIM Group', source: 'scim', idOnTheSource: 'scim-1' },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'scim', idOnTheSource: 'scim-1' }),
      );
    });

    it('admin global (sem tenantId) exige tenantId conhecido', async () => {
      const deps = createDeps({ createGroup: jest.fn().mockResolvedValue(mockGroup()) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Grupo Global' },
        user: {},
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'tenantId is required for global admins' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('normalizes memberIds to idOnTheSource values', async () => {
      const userId = new Types.ObjectId().toString();
      const user = { _id: new Types.ObjectId(userId), idOnTheSource: 'ext-norm-1' } as IUser;
      const group = mockGroup();
      const deps = createDeps({
        createGroup: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([user]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { name: 'With Members', memberIds: [userId] },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(deps.findUsers).toHaveBeenCalledWith({ _id: { $in: [userId] } }, 'idOnTheSource');
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({ memberIds: ['ext-norm-1'] }),
      );
    });

    it('rejects unknown memberIds before creating the group', async () => {
      const unknownId = new Types.ObjectId().toString();
      const deps = createDeps({
        analyzeGroupMembershipTenants: jest.fn().mockResolvedValue({
          mismatchedMembers: [],
          tenantDistribution: [],
          suggestion: null,
          membersWithoutTenant: [],
          unresolvedMemberIds: [unknownId],
        }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'With Unknown', memberIds: [unknownId] },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'memberIds contain unknown users',
        rejectedMemberIds: [unknownId],
      });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('passes idOnTheSource when provided', async () => {
      const group = mockGroup();
      const deps = createDeps({ createGroup: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { name: 'Entra Group', source: 'entra', idOnTheSource: 'ent-abc-123' },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({ idOnTheSource: 'ent-abc-123', source: 'entra' }),
      );
    });

    it('returns 400 for invalid source value', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Bad Source', source: 'azure' },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid source value' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when name exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'a'.repeat(501) },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name must not exceed 500 characters' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when description exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Valid', description: 'x'.repeat(2001) },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'description must not exceed 2000 characters',
      });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when email exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Valid', email: 'x'.repeat(501) },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'email must not exceed 500 characters' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when avatar exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Valid', avatar: 'x'.repeat(2001) },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'avatar must not exceed 2000 characters' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when idOnTheSource exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Valid', idOnTheSource: 'x'.repeat(501) },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'idOnTheSource must not exceed 500 characters',
      });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when memberIds exceeds cap', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const memberIds = Array.from({ length: 501 }, (_, i) => `ext-${i}`);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Too Many Members', memberIds },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'memberIds must not exceed 500 entries' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when memberIds is present but is not an array', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        body: { name: 'Invalid Members', memberIds: validUserId },
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'memberIds must be an array' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('passes non-ObjectId memberIds through unchanged', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        body: { name: 'Ext Group', memberIds: ['ext-1', 'ext-2'] },
      });

      await handlers.createGroup(req, res);

      expect(deps.findUsers).not.toHaveBeenCalled();
      expect(deps.createGroup).toHaveBeenCalledWith(
        expect.objectContaining({ memberIds: ['ext-1', 'ext-2'] }),
      );
      expect(status).toHaveBeenCalledWith(201);
    });

    it('returns 400 when name is missing', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: {} });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name is required' });
      expect(deps.createGroup).not.toHaveBeenCalled();
    });

    it('returns 400 when name is whitespace-only', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: { name: '   ' } });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name is required' });
    });

    it('returns 400 on ValidationError', async () => {
      const validationError = new Error('source must be local or entra');
      validationError.name = 'ValidationError';
      const deps = createDeps({ createGroup: jest.fn().mockRejectedValue(validationError) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: { name: 'Test' } });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'source must be local or entra' });
    });

    it('returns 500 on unexpected error', async () => {
      const deps = createDeps({ createGroup: jest.fn().mockRejectedValue(new Error('db crash')) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ body: { name: 'Test' } });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to create group' });
    });
  });

  describe('updateGroup', () => {
    it('updates group and returns 200', async () => {
      const group = mockGroup({ name: 'Updated' });
      const deps = createDeps({
        updateGroupById: jest.fn().mockResolvedValue(group),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: 'Updated' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ group });
    });

    it('updates description only', async () => {
      const group = mockGroup({ description: 'New desc' });
      const deps = createDeps({ updateGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { id: validId },
        body: { description: 'New desc' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.updateGroupById).toHaveBeenCalledWith(validId, { description: 'New desc' });
    });

    it('updates email only', async () => {
      const group = mockGroup({ email: 'team@co.com' });
      const deps = createDeps({ updateGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { id: validId },
        body: { email: 'team@co.com' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.updateGroupById).toHaveBeenCalledWith(validId, { email: 'team@co.com' });
    });

    it('updates avatar only', async () => {
      const group = mockGroup({ avatar: 'https://img.co/a.png' });
      const deps = createDeps({ updateGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { id: validId },
        body: { avatar: 'https://img.co/a.png' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.updateGroupById).toHaveBeenCalledWith(validId, {
        avatar: 'https://img.co/a.png',
      });
    });

    it('updates multiple fields at once', async () => {
      const group = mockGroup({ name: 'New', description: 'Desc', email: 'a@b.com' });
      const deps = createDeps({ updateGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { id: validId },
        body: { name: ' New ', description: 'Desc', email: 'a@b.com' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.updateGroupById).toHaveBeenCalledWith(validId, {
        name: 'New',
        description: 'Desc',
        email: 'a@b.com',
      });
    });

    it('returns 400 for invalid ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: 'bad' },
        body: { name: 'Updated' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
    });

    it('returns 400 when name is empty string', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: '' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name must be a non-empty string' });
    });

    it('returns 400 when name is whitespace-only', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: '   ' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name must be a non-empty string' });
    });

    it('returns 400 when name exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: 'a'.repeat(501) },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'name must not exceed 500 characters' });
      expect(deps.updateGroupById).not.toHaveBeenCalled();
    });

    it('returns 400 when description exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { description: 'x'.repeat(2001) },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'description must not exceed 2000 characters',
      });
      expect(deps.updateGroupById).not.toHaveBeenCalled();
    });

    it('returns 400 when email exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { email: 'x'.repeat(501) },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'email must not exceed 500 characters' });
      expect(deps.updateGroupById).not.toHaveBeenCalled();
    });

    it('returns 400 when avatar exceeds max length', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { avatar: 'x'.repeat(2001) },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'avatar must not exceed 2000 characters' });
      expect(deps.updateGroupById).not.toHaveBeenCalled();
    });

    it('returns 400 when no valid fields provided', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: {},
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'No valid fields to update' });
      expect(deps.updateGroupById).not.toHaveBeenCalled();
    });

    it('returns 404 when updateGroupById returns null', async () => {
      const deps = createDeps({
        updateGroupById: jest.fn().mockResolvedValue(null),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: 'Updated' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 400 on ValidationError', async () => {
      const validationError = new Error('invalid field');
      validationError.name = 'ValidationError';
      const deps = createDeps({
        updateGroupById: jest.fn().mockRejectedValue(validationError),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: 'Updated' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'invalid field' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        updateGroupById: jest.fn().mockRejectedValue(new Error('db down')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { name: 'Updated' },
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to update group' });
    });
  });

  describe('deleteGroup', () => {
    it('deletes group and returns 200 with id', async () => {
      const deps = createDeps({ deleteGroup: jest.fn().mockResolvedValue(mockGroup()) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.deleteGroup(req, res);

      expect(deps.deleteGroup).toHaveBeenCalledWith(validId);
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true, id: validId });
    });

    it('returns 400 for invalid ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: 'bad-id' } });

      await handlers.deleteGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
    });

    it('returns 404 when deleteGroup returns null', async () => {
      const deps = createDeps({ deleteGroup: jest.fn().mockResolvedValue(null) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.deleteGroup(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
      expect(deps.deleteConfig).not.toHaveBeenCalled();
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        deleteGroup: jest.fn().mockRejectedValue(new Error('db down')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.deleteGroup(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to delete group' });
    });

    it('returns 200 even when cascade cleanup partially fails', async () => {
      const deps = createDeps({
        deleteGroup: jest.fn().mockResolvedValue(mockGroup()),
        deleteAclEntries: jest.fn().mockRejectedValue(new Error('cleanup failed')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.deleteGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true, id: validId });
      expect(deps.deleteConfig).toHaveBeenCalledWith(PrincipalType.GROUP, validId);
      expect(deps.deleteAclEntries).toHaveBeenCalledWith({
        principalType: PrincipalType.GROUP,
        principalId: new Types.ObjectId(validId),
      });
    });

    it('cleans up Config and AclEntry on group delete', async () => {
      const deps = createDeps({ deleteGroup: jest.fn().mockResolvedValue(mockGroup()) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({ params: { id: validId } });

      await handlers.deleteGroup(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(deps.deleteConfig).toHaveBeenCalledWith(PrincipalType.GROUP, validId);
      expect(deps.deleteAclEntries).toHaveBeenCalledWith({
        principalType: PrincipalType.GROUP,
        principalId: new Types.ObjectId(validId),
      });
    });
  });

  describe('getGroupMembers', () => {
    it('fetches group with memberIds projection only', async () => {
      const group = mockGroup({ memberIds: [] });
      const deps = createDeps({ findGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(deps.findGroupById).toHaveBeenCalledWith(validId, { memberIds: 1 });
    });

    it('returns empty members for group with no memberIds', async () => {
      const group = mockGroup({ memberIds: [] });
      const deps = createDeps({ findGroupById: jest.fn().mockResolvedValue(group) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ members: [], total: 0, limit: 50, offset: 0 });
      expect(deps.findUsers).not.toHaveBeenCalled();
    });

    it('batches member lookup with $or query', async () => {
      const user = mockUser({ idOnTheSource: 'ext-123' });
      const group = mockGroup({ memberIds: [validUserId, 'ext-123'] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([user]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(deps.findUsers).toHaveBeenCalledWith(
        {
          $or: [
            { idOnTheSource: { $in: [validUserId, 'ext-123'] } },
            { _id: { $in: [validUserId] } },
          ],
        },
        'name email avatar idOnTheSource',
      );
      expect(status).toHaveBeenCalledWith(200);
      const members = json.mock.calls[0][0].members;
      expect(members).toHaveLength(1);
    });

    it('skips _id condition when no valid ObjectIds in memberIds', async () => {
      const group = mockGroup({ memberIds: ['ext-1', 'ext-2'] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(deps.findUsers).toHaveBeenCalledWith(
        { $or: [{ idOnTheSource: { $in: ['ext-1', 'ext-2'] } }] },
        'name email avatar idOnTheSource',
      );
    });

    it('falls back to memberId when user not found', async () => {
      const group = mockGroup({ memberIds: ['unknown-member'] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(json.mock.calls[0][0].members).toEqual([
        { userId: 'unknown-member', name: 'unknown-member', email: '', avatarUrl: undefined },
      ]);
    });

    it('deduplicates when identical memberId appears twice', async () => {
      const user = mockUser({ idOnTheSource: validUserId });
      const group = mockGroup({ memberIds: [validUserId, validUserId] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([user]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      const result = json.mock.calls[0][0];
      expect(result.members).toHaveLength(1);
      expect(result.total).toBe(1);
    });

    it('deduplicates when objectId and idOnTheSource both present for same user', async () => {
      const extId = 'ext-dedup-123';
      const user = mockUser({ idOnTheSource: extId });
      const group = mockGroup({ memberIds: [validUserId, extId] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([user]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(json.mock.calls[0][0].members).toHaveLength(1);
    });

    it('reports deduplicated total for duplicate memberIds', async () => {
      const group = mockGroup({ memberIds: ['m1', 'm2', 'm1', 'm3', 'm2'] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      const result = json.mock.calls[0][0];
      expect(result.total).toBe(3);
      expect(result.members).toHaveLength(3);
    });

    it('paginates members with limit and offset', async () => {
      const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
      const group = mockGroup({ memberIds: ids });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({
        params: { id: validId },
        query: { limit: '2', offset: '1' },
      });

      await handlers.getGroupMembers(req, res);

      const result = json.mock.calls[0][0];
      expect(result.total).toBe(5);
      expect(result.limit).toBe(2);
      expect(result.offset).toBe(1);
      expect(result.members).toHaveLength(2);
      expect(result.members[0].userId).toBe('m2');
      expect(result.members[1].userId).toBe('m3');
    });

    it('caps limit at 200', async () => {
      const ids = Array.from({ length: 5 }, (_, i) => `m${i}`);
      const group = mockGroup({ memberIds: ids });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
        findUsers: jest.fn().mockResolvedValue([]),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({
        params: { id: validId },
        query: { limit: '999' },
      });

      await handlers.getGroupMembers(req, res);

      const result = json.mock.calls[0][0];
      expect(result.limit).toBe(200);
    });

    it('returns empty when offset exceeds total', async () => {
      const group = mockGroup({ memberIds: ['m1', 'm2'] });
      const deps = createDeps({
        findGroupById: jest.fn().mockResolvedValue(group),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, json } = createReqRes({
        params: { id: validId },
        query: { offset: '10' },
      });

      await handlers.getGroupMembers(req, res);

      const result = json.mock.calls[0][0];
      expect(result.members).toHaveLength(0);
      expect(result.total).toBe(2);
      expect(deps.findUsers).not.toHaveBeenCalled();
    });

    it('returns 400 for invalid group ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: 'nope' } });

      await handlers.getGroupMembers(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
    });

    it('returns 404 when group not found', async () => {
      const deps = createDeps({ findGroupById: jest.fn().mockResolvedValue(null) });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 500 on error', async () => {
      const deps = createDeps({
        findGroupById: jest.fn().mockRejectedValue(new Error('db down')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({ params: { id: validId } });

      await handlers.getGroupMembers(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to get group members' });
    });
  });

  describe('addGroupMember', () => {
    it('adds member and returns 200', async () => {
      const group = mockGroup();
      const deps = createDeps({
        addUserToGroup: jest.fn().mockResolvedValue({ user: mockUser(), group }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(deps.addUserToGroup).toHaveBeenCalledWith(
        validUserId,
        validId,
        undefined,
        validUserId,
      );
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ group });
    });

    it('returns 400 for invalid group ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: 'bad' },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
    });

    it('returns 400 when userId is missing', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: {},
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'userId is required' });
    });

    it('returns 400 for non-ObjectId userId', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { userId: 'not-valid' },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'Only native user ObjectIds can be added via this endpoint',
      });
    });

    it('returns 404 when addUserToGroup returns null group', async () => {
      const deps = createDeps({
        addUserToGroup: jest.fn().mockResolvedValue({ user: mockUser(), group: null }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 404 for "User not found" error', async () => {
      const deps = createDeps({
        addUserToGroup: jest.fn().mockRejectedValue(new Error('User not found')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'User not found' });
    });

    it('returns 500 for unrelated errors', async () => {
      const deps = createDeps({
        addUserToGroup: jest.fn().mockRejectedValue(new Error('connection lost')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to add member' });
    });

    it('does not misclassify errors containing "not found" substring', async () => {
      const deps = createDeps({
        addUserToGroup: jest.fn().mockRejectedValue(new Error('Permission not found in config')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status } = createReqRes({
        params: { id: validId },
        body: { userId: validUserId },
      });

      await handlers.addGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(500);
    });
  });

  describe('removeGroupMember', () => {
    it('removes member and returns 200', async () => {
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockResolvedValue({ user: mockUser(), group: mockGroup() }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(deps.removeUserFromGroup).toHaveBeenCalledWith(validUserId, validId);
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('returns 400 for invalid group ID', async () => {
      const deps = createDeps();
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: 'bad', userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({ error: 'Invalid group ID format' });
    });

    it('removes non-ObjectId member via removeMemberById', async () => {
      const deps = createDeps({
        removeMemberById: jest.fn().mockResolvedValue(mockGroup()),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: 'ent-abc-123' },
      });

      await handlers.removeGroupMember(req, res);

      expect(deps.removeMemberById).toHaveBeenCalledWith(validId, 'ent-abc-123');
      expect(deps.removeUserFromGroup).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('returns 404 when removeMemberById returns null', async () => {
      const deps = createDeps({
        removeMemberById: jest.fn().mockResolvedValue(null),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: 'ent-abc-123' },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('falls back to removeMemberById when ObjectId userId not found as user', async () => {
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockRejectedValue(new Error('User not found')),
        removeMemberById: jest.fn().mockResolvedValue(mockGroup()),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(deps.removeUserFromGroup).toHaveBeenCalledWith(validUserId, validId);
      expect(deps.removeMemberById).toHaveBeenCalledWith(validId, validUserId);
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('returns 404 when removeUserFromGroup returns null group', async () => {
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockResolvedValue({ user: mockUser(), group: null }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 404 when fallback removeMemberById also returns null', async () => {
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockRejectedValue(new Error('User not found')),
        removeMemberById: jest.fn().mockResolvedValue(null),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith({ error: 'Group not found' });
    });

    it('returns 500 for unrelated errors', async () => {
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockRejectedValue(new Error('timeout')),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith({ error: 'Failed to remove member' });
    });

    it('returns 200 when removing ObjectId member not in group (idempotent delete)', async () => {
      const group = mockGroup({ memberIds: [] });
      const deps = createDeps({
        removeUserFromGroup: jest.fn().mockResolvedValue({ user: mockUser(), group }),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: validUserId },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });

    it('returns 200 when removing non-ObjectId member not in group (idempotent delete)', async () => {
      const group = mockGroup({ memberIds: [] });
      const deps = createDeps({
        removeMemberById: jest.fn().mockResolvedValue(group),
      });
      const handlers = createAdminGroupsHandlers(deps);
      const { req, res, status, json } = createReqRes({
        params: { id: validId, userId: 'ext-not-in-group' },
      });

      await handlers.removeGroupMember(req, res);

      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true });
    });
  });
});

describe('createAdminGroupsHandlers tenant resolution', () => {
  const originalDomainMap = process.env.TENANT_DOMAIN_MAP;
  const originalGroupMap = process.env.TENANT_GROUP_MAP;
  let groupId: string;
  let userId: string;

  beforeEach(() => {
    jest.clearAllMocks();
    groupId = new Types.ObjectId().toString();
    userId = new Types.ObjectId().toString();
    process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'a.example.com': 'tenant-a' });
    process.env.TENANT_GROUP_MAP = JSON.stringify({ 'Group B': 'tenant-b' });
  });

  afterAll(() => {
    if (originalDomainMap === undefined) {
      delete process.env.TENANT_DOMAIN_MAP;
    } else {
      process.env.TENANT_DOMAIN_MAP = originalDomainMap;
    }
    if (originalGroupMap === undefined) {
      delete process.env.TENANT_GROUP_MAP;
    } else {
      process.env.TENANT_GROUP_MAP = originalGroupMap;
    }
  });

  const analysis = (overrides: Record<string, unknown> = {}) => ({
    mismatchedMembers: [],
    tenantDistribution: [],
    suggestion: null,
    membersWithoutTenant: [],
    unresolvedMemberIds: [],
    ...overrides,
  });

  const group = (overrides: Partial<IGroup> = {}) =>
    ({
      _id: new Types.ObjectId(groupId),
      name: 'Group',
      source: 'local',
      memberIds: [],
      ...overrides,
    }) as IGroup;

  const deps = (overrides: Partial<AdminGroupsDeps> = {}): AdminGroupsDeps => ({
    listGroups: jest.fn().mockResolvedValue([]),
    countGroups: jest.fn().mockResolvedValue(0),
    findGroupById: jest.fn().mockResolvedValue(group()),
    createGroup: jest.fn().mockImplementation(async (data) => group(data)),
    updateGroupById: jest.fn().mockImplementation(async (_id, data) => group(data)),
    deleteGroup: jest.fn().mockResolvedValue(group()),
    addUserToGroup: jest.fn().mockResolvedValue({ user: { _id: userId }, group: group() }),
    removeUserFromGroup: jest.fn().mockResolvedValue({ user: { _id: userId }, group: group() }),
    removeMemberById: jest.fn().mockResolvedValue(group()),
    findUsers: jest.fn().mockResolvedValue([]),
    analyzeGroupMembershipTenants: jest.fn().mockResolvedValue(analysis()),
    runAsSystem: <T>(fn: () => Promise<T>) => fn(),
    deleteConfig: jest.fn().mockResolvedValue(null),
    deleteAclEntries: jest.fn().mockResolvedValue({ deletedCount: 0 }),
    ...overrides,
  });

  const reqRes = ({
    params = {},
    query = {},
    body = {},
    user = { tenantId: 'tenant-a' },
  }: {
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
    user?: Record<string, unknown>;
  } = {}) => {
    const req = { params, query, body, user } as unknown as ServerRequest;
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    return { req, res: { status, json } as unknown as Response, status, json };
  };

  it('lists tenant state, validates the filter, and returns unresolved count', async () => {
    const listGroups = jest
      .fn()
      .mockResolvedValue([group({ tenantId: 'tenant-a' }), group({ _id: new Types.ObjectId() })]);
    const countGroups = jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(1);
    const handlers = createAdminGroupsHandlers(deps({ listGroups, countGroups }));
    const { req, res, json } = reqRes({
      query: { source: 'local', search: 'group', tenantState: 'resolved' },
    });

    await handlers.listGroups(req, res);

    expect(listGroups).toHaveBeenCalledWith({
      source: 'local',
      search: 'group',
      tenantState: 'resolved',
      limit: 50,
      offset: 0,
    });
    expect(countGroups).toHaveBeenNthCalledWith(1, {
      source: 'local',
      search: 'group',
      tenantState: 'resolved',
    });
    expect(countGroups).toHaveBeenNthCalledWith(2, {
      source: 'local',
      search: 'group',
      tenantState: 'unresolved',
    });
    expect(json.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        total: 2,
        unresolvedCount: 1,
        groups: [
          expect.objectContaining({ tenantState: 'resolved' }),
          expect.objectContaining({ tenantState: 'unresolved' }),
        ],
      }),
    );
  });

  it('rejects an invalid tenant state filter', async () => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status } = reqRes({ query: { tenantState: 'other' } });

    await handlers.listGroups(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockedDeps.listGroups).not.toHaveBeenCalled();
  });

  it('returns only canonical known tenant IDs to global admins', async () => {
    const handlers = createAdminGroupsHandlers(deps());
    const { req, res, json } = reqRes({ user: {} });

    await handlers.listKnownTenants(req, res);

    expect(json).toHaveBeenCalledWith({ tenantIds: ['tenant-a', 'tenant-b'], singleTenant: false });
  });

  it('does not expose all known tenants to tenant-scoped admins', async () => {
    const handlers = createAdminGroupsHandlers(deps());
    const { req, res, status } = reqRes();

    await handlers.listKnownTenants(req, res);

    expect(status).toHaveBeenCalledWith(403);
  });

  it('returns membership tenant analysis only to global admins', async () => {
    const result = analysis({
      tenantDistribution: [{ tenantId: 'tenant-a', memberCount: 2 }],
      suggestion: {
        tenantId: 'tenant-a',
        memberIds: ['member-1', 'member-2'],
        memberCount: 2,
        totalConsidered: 3,
        confidence: 2 / 3,
      },
      membersWithoutTenant: [{ memberId: 'tenantless', userId }],
      unresolvedMemberIds: ['missing'],
    });
    const analyzeGroupMembershipTenants = jest.fn().mockResolvedValue(result);
    const handlers = createAdminGroupsHandlers(
      deps({
        findGroupById: jest
          .fn()
          .mockResolvedValue(group({ memberIds: ['member-1'], tenantId: undefined })),
        analyzeGroupMembershipTenants,
      }),
    );
    const { req, res, json } = reqRes({ params: { id: groupId }, user: {} });

    await handlers.getTenantAnalysis(req, res);

    expect(analyzeGroupMembershipTenants).toHaveBeenCalledWith(['member-1'], null);
    expect(json).toHaveBeenCalledWith({ tenantState: 'unresolved', analysis: result });
  });

  it('does not expose cross-tenant membership analysis to tenant-scoped admins', async () => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status } = reqRes({ params: { id: groupId } });

    await handlers.getTenantAnalysis(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(mockedDeps.findGroupById).not.toHaveBeenCalled();
    expect(mockedDeps.analyzeGroupMembershipTenants).not.toHaveBeenCalled();
  });

  it('rejects tenant selection by a tenant-scoped admin', async () => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status, json } = reqRes({
      body: { name: 'Scoped', tenantId: 'tenant-b' },
    });

    await handlers.createGroup(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'tenantId cannot differ from the authenticated tenant',
    });
    expect(mockedDeps.createGroup).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: 'Global' }, 'tenantId is required for global admins'],
    [{ name: 'Global', tenantId: 'unknown' }, 'tenantId must be a known tenant'],
  ])('fails closed for invalid global create tenant: %j', async (body, error) => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status, json } = reqRes({ body, user: {} });

    await handlers.createGroup(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error });
    expect(mockedDeps.createGroup).not.toHaveBeenCalled();
  });

  it('validates all create members before one privileged global write', async () => {
    const tenantless = new Types.ObjectId().toString();
    const createGroup = jest.fn().mockImplementation(async (data) => group(data));
    const analyzeGroupMembershipTenants = jest
      .fn()
      .mockResolvedValue(
        analysis({ membersWithoutTenant: [{ memberId: tenantless, userId: tenantless }] }),
      );
    const findUsers = jest
      .fn()
      .mockResolvedValue([
        { _id: new Types.ObjectId(tenantless), idOnTheSource: 'external-tenantless' },
      ]);
    const runAsSystem = jest.fn(async (fn) => fn());
    const handlers = createAdminGroupsHandlers(
      deps({ createGroup, analyzeGroupMembershipTenants, findUsers, runAsSystem }),
    );
    const { req, res, status } = reqRes({
      body: { name: 'Global', tenantId: 'tenant-a', memberIds: [tenantless] },
      user: {},
    });

    await handlers.createGroup(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(analyzeGroupMembershipTenants).toHaveBeenCalledWith(['external-tenantless'], 'tenant-a');
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(createGroup).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a', memberIds: ['external-tenantless'] }),
    );
    expect(runAsSystem).toHaveBeenCalledTimes(2);
  });

  it('keeps create atomic when a member belongs to another tenant', async () => {
    const createGroup = jest.fn();
    const analyzeGroupMembershipTenants = jest.fn().mockResolvedValue(
      analysis({
        mismatchedMembers: [{ memberId: userId, userId, tenantId: 'tenant-b' }],
      }),
    );
    const handlers = createAdminGroupsHandlers(
      deps({ createGroup, analyzeGroupMembershipTenants }),
    );
    const { req, res, status } = reqRes({
      body: { name: 'Scoped', memberIds: [userId] },
    });

    await handlers.createGroup(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('allows only a global admin to change tenant and returns persisted analysis', async () => {
    const { logger } = jest.requireMock('@librechat/data-schemas');
    const result = analysis({
      mismatchedMembers: [{ memberId: 'member-b', userId, tenantId: 'tenant-b' }],
    });
    const analyzeGroupMembershipTenants = jest.fn().mockResolvedValue(result);
    const updateGroupById = jest.fn().mockImplementation(async (_id, data) => group(data));
    const runAsSystem = jest.fn(async (fn) => fn());
    const handlers = createAdminGroupsHandlers(
      deps({
        findGroupById: jest
          .fn()
          .mockResolvedValue(group({ tenantId: 'tenant-b', memberIds: ['member-b'] })),
        analyzeGroupMembershipTenants,
        updateGroupById,
        runAsSystem,
      }),
    );
    const { req, res, json } = reqRes({
      params: { id: groupId },
      body: { tenantId: 'tenant-a', name: 'Resolved' },
      user: { id: 'admin-1' },
    });

    await handlers.updateGroup(req, res);

    expect(analyzeGroupMembershipTenants).toHaveBeenCalledWith(['member-b'], 'tenant-a');
    expect(updateGroupById).toHaveBeenCalledWith(
      groupId,
      expect.objectContaining({
        name: 'Resolved',
        tenantId: 'tenant-a',
        tenantResolution: expect.objectContaining({
          source: 'manual',
          previousTenantId: 'tenant-b',
          mismatchCount: 1,
          checkedAt: expect.any(Date),
        }),
      }),
    );
    expect(json.mock.calls[0][0]).toEqual(
      expect.objectContaining({ analysis: result, mismatchedMembers: result.mismatchedMembers }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      '[adminGroups] tenant resolution',
      expect.objectContaining({
        actorId: 'admin-1',
        origin: 'manual',
        previousTenantId: 'tenant-b',
        newTenantId: 'tenant-a',
      }),
    );
  });

  it('rejects an unknown tenant on global update', async () => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status, json } = reqRes({
      params: { id: groupId },
      body: { tenantId: 'unknown' },
      user: {},
    });

    await handlers.updateGroup(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: 'tenantId must be a known tenant' });
    expect(mockedDeps.updateGroupById).not.toHaveBeenCalled();
  });

  it('rejects tenant update from tenant-scoped admins', async () => {
    const mockedDeps = deps();
    const handlers = createAdminGroupsHandlers(mockedDeps);
    const { req, res, status } = reqRes({
      params: { id: groupId },
      body: { tenantId: 'tenant-a' },
    });

    await handlers.updateGroup(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(mockedDeps.updateGroupById).not.toHaveBeenCalled();
  });

  it('blocks a cross-tenant member before persistence without exposing its tenant', async () => {
    const addUserToGroup = jest.fn();
    const handlers = createAdminGroupsHandlers(
      deps({
        findGroupById: jest.fn().mockResolvedValue(group({ tenantId: 'tenant-a' })),
        analyzeGroupMembershipTenants: jest.fn().mockResolvedValue(
          analysis({
            mismatchedMembers: [{ memberId: userId, userId, tenantId: 'tenant-b' }],
          }),
        ),
        addUserToGroup,
      }),
    );
    const { req, res, status, json } = reqRes({
      params: { id: groupId },
      body: { userId },
    });

    await handlers.addGroupMember(req, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Member belongs to a different tenant',
      rejectedUserId: userId,
    });
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('tenant-b');
    expect(addUserToGroup).not.toHaveBeenCalled();
  });

  it('rejects create when the canonical member ID collides across tenants', async () => {
    const sharedExternalId = 'shared-external-id';
    const collidingUsers = [
      {
        _id: new Types.ObjectId(userId),
        idOnTheSource: sharedExternalId,
        tenantId: 'tenant-a',
      },
      {
        _id: new Types.ObjectId(),
        idOnTheSource: sharedExternalId,
        tenantId: 'tenant-b',
      },
    ];
    const createGroup = jest.fn();
    const analyzeGroupMembershipTenants = jest.fn(async (memberIds: string[]) =>
      analysis({
        unresolvedMemberIds: memberIds.filter(
          (memberId) =>
            collidingUsers.filter(
              (user) => user.idOnTheSource === memberId || user._id.toString() === memberId,
            ).length !== 1,
        ),
      }),
    );
    const handlers = createAdminGroupsHandlers(
      deps({
        createGroup,
        findUsers: jest.fn().mockResolvedValue([collidingUsers[0]]),
        analyzeGroupMembershipTenants,
      }),
    );
    const { req, res, status, json } = reqRes({
      body: { name: 'Scoped', memberIds: [userId] },
    });

    await handlers.createGroup(req, res);

    expect(analyzeGroupMembershipTenants).toHaveBeenCalledWith([sharedExternalId], 'tenant-a');
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'memberIds contain unknown users',
      rejectedMemberIds: [sharedExternalId],
    });
    expect(createGroup).not.toHaveBeenCalled();
  });

  it('rejects add-member when the canonical member ID collides across tenants', async () => {
    const sharedExternalId = 'shared-external-id';
    const collidingUsers = [
      {
        _id: new Types.ObjectId(userId),
        idOnTheSource: sharedExternalId,
        tenantId: 'tenant-a',
      },
      {
        _id: new Types.ObjectId(),
        idOnTheSource: sharedExternalId,
        tenantId: 'tenant-b',
      },
    ];
    const addUserToGroup = jest.fn();
    const analyzeGroupMembershipTenants = jest.fn(async (memberIds: string[]) =>
      analysis({
        unresolvedMemberIds: memberIds.filter(
          (memberId) =>
            collidingUsers.filter(
              (user) => user.idOnTheSource === memberId || user._id.toString() === memberId,
            ).length !== 1,
        ),
      }),
    );
    const handlers = createAdminGroupsHandlers(
      deps({
        findGroupById: jest.fn().mockResolvedValue(group({ tenantId: 'tenant-a' })),
        findUsers: jest.fn().mockResolvedValue([collidingUsers[0]]),
        analyzeGroupMembershipTenants,
        addUserToGroup,
      }),
    );
    const { req, res, status, json } = reqRes({
      params: { id: groupId },
      body: { userId },
    });

    await handlers.addGroupMember(req, res);

    expect(analyzeGroupMembershipTenants).toHaveBeenCalledWith([sharedExternalId], 'tenant-a');
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ error: 'User not found' });
    expect(addUserToGroup).not.toHaveBeenCalled();
  });

  it.each([
    [
      'tenantless',
      { tenantId: 'tenant-a' },
      { membersWithoutTenant: [{ memberId: 'USER', userId: 'USER' }] },
    ],
    ['unresolved group', {}, {}],
  ])('accepts %s membership', async (_caseName, groupOverrides, analysisOverrides) => {
    const addUserToGroup = jest.fn().mockResolvedValue({ user: { _id: userId }, group: group() });
    const handlers = createAdminGroupsHandlers(
      deps({
        findGroupById: jest.fn().mockResolvedValue(group(groupOverrides)),
        analyzeGroupMembershipTenants: jest
          .fn()
          .mockResolvedValue(
            analysis(
              JSON.parse(JSON.stringify(analysisOverrides).replaceAll('USER', userId)) as Record<
                string,
                unknown
              >,
            ),
          ),
        addUserToGroup,
      }),
    );
    const { req, res, status } = reqRes({
      params: { id: groupId },
      body: { userId },
    });

    await handlers.addGroupMember(req, res);

    expect(status).toHaveBeenCalledWith(200);
    expect(addUserToGroup).toHaveBeenCalledWith(userId, groupId, undefined, userId);
  });

  describe('modo empresa única (SINGLE_TENANT_MODE)', () => {
    beforeEach(() => {
      delete process.env.TENANT_DOMAIN_MAP;
      delete process.env.TENANT_GROUP_MAP;
      process.env.SINGLE_TENANT_MODE = 'true';
    });

    afterEach(() => {
      delete process.env.SINGLE_TENANT_MODE;
    });

    it('admin global cria grupo sem empresa, sem registro de resolução', async () => {
      const createGroup = jest.fn().mockImplementation(async (data) => group(data));
      const handlers = createAdminGroupsHandlers(deps({ createGroup }));
      const { req, res, status } = reqRes({ body: { name: 'Marketing' }, user: {} });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(201);
      const data = createGroup.mock.calls[0][0];
      expect(data).toMatchObject({ name: 'Marketing', source: 'local' });
      expect(data).not.toHaveProperty('tenantId');
      expect(data).not.toHaveProperty('tenantResolution');
    });

    it('recusa tenantId enviado pelo cliente', async () => {
      const createGroup = jest.fn();
      const handlers = createAdminGroupsHandlers(deps({ createGroup }));
      const { req, res, status, json } = reqRes({
        body: { name: 'Marketing', tenantId: 'tenant-a' },
        user: {},
      });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        error: 'tenantId is not accepted in single-tenant mode',
      });
      expect(createGroup).not.toHaveBeenCalled();
    });

    it('recusa mudar a empresa de um grupo existente', async () => {
      const updateGroupById = jest.fn();
      const handlers = createAdminGroupsHandlers(deps({ updateGroupById }));
      const { req, res, status, json } = reqRes({
        params: { id: groupId },
        body: { tenantId: 'tenant-a' },
        user: {},
      });

      await handlers.updateGroup(req, res);

      expect(status).toHaveBeenCalledWith(400);
      /** A mensagem própria importa: sem ela o pedido cairia na validação de "empresa
       * conhecida", que também recusa — e o teste não distinguiria as duas travas. */
      expect(json).toHaveBeenCalledWith({
        error: 'tenantId is not accepted in single-tenant mode',
      });
      expect(updateGroupById).not.toHaveBeenCalled();
    });

    it('informa o modo na lista de empresas, que é a fonte do painel', async () => {
      const handlers = createAdminGroupsHandlers(deps());
      const { req, res, json } = reqRes({ user: {} });

      await handlers.listKnownTenants(req, res);

      expect(json).toHaveBeenCalledWith({ tenantIds: [], singleTenant: true });
    });

    it('falha fechado se a chave convive com mapa de empresas', async () => {
      process.env.TENANT_DOMAIN_MAP = JSON.stringify({ 'a.example.com': 'tenant-a' });
      const createGroup = jest.fn();
      const handlers = createAdminGroupsHandlers(deps({ createGroup }));
      const { req, res, status } = reqRes({ body: { name: 'Marketing' }, user: {} });

      await handlers.createGroup(req, res);

      expect(status).toHaveBeenCalledWith(500);
      expect(createGroup).not.toHaveBeenCalled();
    });
  });
});
