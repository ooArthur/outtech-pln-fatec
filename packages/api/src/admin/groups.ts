import { Types } from 'mongoose';
import { PrincipalType } from 'librechat-data-provider';
import { logger, isValidObjectIdString } from '@librechat/data-schemas';
import type {
  IGroup,
  IUser,
  IConfig,
  CreateGroupRequest,
  UpdateGroupRequest,
  GroupFilterOptions,
  GroupMembershipTenantAnalysis,
  TenantResolutionMetadata,
} from '@librechat/data-schemas';
import type { FilterQuery, ClientSession, DeleteResult } from 'mongoose';
import type { Response } from 'express';
import type { ValidationError } from '~/types/error';
import type { ServerRequest } from '~/types/http';
import { getKnownTenantIds, isSingleTenantMode } from '~/tenant';
import { parsePagination } from './pagination';

type GroupListFilter = Pick<GroupFilterOptions, 'source' | 'search' | 'tenantState'>;

const VALID_GROUP_SOURCES: ReadonlySet<string> = new Set(['local', 'entra', 'scim']);
const MAX_CREATE_MEMBER_IDS = 500;
const MAX_SEARCH_LENGTH = 200;
const MAX_NAME_LENGTH = 500;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_EMAIL_LENGTH = 500;
const MAX_AVATAR_LENGTH = 2000;
const MAX_EXTERNAL_ID_LENGTH = 500;

interface GroupIdParams {
  id: string;
}

interface GroupMemberParams extends GroupIdParams {
  userId: string;
}

export interface AdminGroupsDeps {
  listGroups: (
    filter?: GroupListFilter & { limit?: number; offset?: number },
    session?: ClientSession,
  ) => Promise<IGroup[]>;
  countGroups: (filter?: GroupListFilter, session?: ClientSession) => Promise<number>;
  findGroupById: (
    groupId: string | Types.ObjectId,
    projection?: Record<string, 0 | 1>,
    session?: ClientSession,
  ) => Promise<IGroup | null>;
  createGroup: (groupData: Partial<IGroup>, session?: ClientSession) => Promise<IGroup>;
  updateGroupById: (
    groupId: string | Types.ObjectId,
    data: Partial<
      Pick<IGroup, 'name' | 'description' | 'email' | 'avatar' | 'tenantId' | 'tenantResolution'>
    >,
    session?: ClientSession,
  ) => Promise<IGroup | null>;
  analyzeGroupMembershipTenants: (
    memberIds: string[],
    proposedTenantId?: string | null,
  ) => Promise<GroupMembershipTenantAnalysis>;
  runAsSystem: <T>(fn: () => Promise<T>) => Promise<T>;
  deleteGroup: (
    groupId: string | Types.ObjectId,
    session?: ClientSession,
  ) => Promise<IGroup | null>;
  addUserToGroup: (
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    session?: ClientSession,
    expectedMemberId?: string,
  ) => Promise<{ user: IUser; group: IGroup | null }>;
  removeUserFromGroup: (
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    session?: ClientSession,
  ) => Promise<{ user: IUser; group: IGroup | null }>;
  removeMemberById: (
    groupId: string | Types.ObjectId,
    memberId: string,
    session?: ClientSession,
  ) => Promise<IGroup | null>;
  findUsers: (
    searchCriteria: FilterQuery<IUser>,
    fieldsToSelect?: string | string[] | null,
  ) => Promise<IUser[]>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
  ) => Promise<IConfig | null>;
  deleteAclEntries: (filter: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
  }) => Promise<DeleteResult>;
}

export function createAdminGroupsHandlers(deps: AdminGroupsDeps): {
  listGroups: (req: ServerRequest, res: Response) => Promise<Response>;
  listKnownTenants: (req: ServerRequest, res: Response) => Promise<Response>;
  getTenantAnalysis: (req: ServerRequest, res: Response) => Promise<Response>;
  getGroup: (req: ServerRequest, res: Response) => Promise<Response>;
  createGroup: (req: ServerRequest, res: Response) => Promise<Response>;
  updateGroup: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteGroup: (req: ServerRequest, res: Response) => Promise<Response>;
  getGroupMembers: (req: ServerRequest, res: Response) => Promise<Response>;
  addGroupMember: (req: ServerRequest, res: Response) => Promise<Response>;
  removeGroupMember: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    listGroups,
    countGroups,
    findGroupById,
    createGroup,
    updateGroupById,
    analyzeGroupMembershipTenants,
    runAsSystem,
    deleteGroup,
    addUserToGroup,
    removeUserFromGroup,
    removeMemberById,
    findUsers,
    deleteConfig,
    deleteAclEntries,
  } = deps;

  const isGlobalAdmin = (req: ServerRequest) => Boolean(req.user) && !req.user?.tenantId;
  const getTenantState = (group: Pick<IGroup, 'tenantId'>) =>
    group.tenantId?.trim() ? ('resolved' as const) : ('unresolved' as const);

  async function listGroupsHandler(req: ServerRequest, res: Response) {
    try {
      const { search, source, tenantState } = req.query as {
        search?: string;
        source?: string;
        tenantState?: string;
      };
      if (tenantState && tenantState !== 'resolved' && tenantState !== 'unresolved') {
        return res.status(400).json({ error: 'tenantState must be resolved or unresolved' });
      }

      const baseFilter: GroupListFilter = {};
      if (source && VALID_GROUP_SOURCES.has(source)) {
        baseFilter.source = source as IGroup['source'];
      }
      if (search && search.length > MAX_SEARCH_LENGTH) {
        return res
          .status(400)
          .json({ error: `search must not exceed ${MAX_SEARCH_LENGTH} characters` });
      }
      if (search) {
        baseFilter.search = search;
      }
      const filter: GroupListFilter = {
        ...baseFilter,
        ...(tenantState ? { tenantState: tenantState as GroupListFilter['tenantState'] } : {}),
      };
      const { limit, offset } = parsePagination(req.query);
      const [groups, total, unresolvedCount] = await Promise.all([
        listGroups({ ...filter, limit, offset }),
        countGroups(filter),
        countGroups({ ...baseFilter, tenantState: 'unresolved' }),
      ]);
      return res.status(200).json({
        groups: groups.map((group) => ({ ...group, tenantState: getTenantState(group) })),
        total,
        unresolvedCount,
        limit,
        offset,
      });
    } catch (error) {
      logger.error('[adminGroups] listGroups error:', error);
      return res.status(500).json({ error: 'Failed to list groups' });
    }
  }

  async function listKnownTenantsHandler(req: ServerRequest, res: Response) {
    try {
      if (!isGlobalAdmin(req)) {
        return res.status(403).json({ error: 'Global admin access required' });
      }
      return res
        .status(200)
        .json({ tenantIds: getKnownTenantIds(), singleTenant: isSingleTenantMode() });
    } catch (error) {
      logger.error('[adminGroups] listKnownTenants error:', error);
      return res.status(500).json({ error: 'Failed to list known tenants' });
    }
  }

  async function getTenantAnalysisHandler(req: ServerRequest, res: Response) {
    try {
      if (!isGlobalAdmin(req)) {
        return res.status(403).json({ error: 'Global admin access required' });
      }
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const group = await findGroupById(id, { memberIds: 1, tenantId: 1 });
      if (!group) {
        return res.status(404).json({ error: 'Group not found' });
      }
      const tenantState = getTenantState(group);
      const analysis = await analyzeGroupMembershipTenants(
        group.memberIds ?? [],
        tenantState === 'resolved' ? group.tenantId : null,
      );
      return res.status(200).json({ tenantState, analysis });
    } catch (error) {
      logger.error('[adminGroups] getTenantAnalysis error:', error);
      return res.status(500).json({ error: 'Failed to analyze group tenant resolution' });
    }
  }

  async function getGroupHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const group = await findGroupById(id);
      if (!group) {
        return res.status(404).json({ error: 'Group not found' });
      }
      return res.status(200).json({ group });
    } catch (error) {
      logger.error('[adminGroups] getGroup error:', error);
      return res.status(500).json({ error: 'Failed to get group' });
    }
  }

  async function canonicalizeMemberIds(memberIds: string[]): Promise<string[]> {
    const objectIds = memberIds.filter(isValidObjectIdString);
    if (objectIds.length === 0) {
      return memberIds;
    }

    const users = await runAsSystem(() => findUsers({ _id: { $in: objectIds } }, 'idOnTheSource'));
    const idMap = new Map<string, string>();
    for (const user of users) {
      const userId = user._id?.toString() ?? '';
      idMap.set(userId, user.idOnTheSource || userId);
    }
    return memberIds.map((memberId) => idMap.get(memberId) || memberId);
  }

  async function createGroupHandler(req: ServerRequest, res: Response) {
    try {
      const body = req.body as CreateGroupRequest;
      if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
        return res.status(400).json({ error: 'name is required' });
      }
      if (body.name.trim().length > MAX_NAME_LENGTH) {
        return res
          .status(400)
          .json({ error: `name must not exceed ${MAX_NAME_LENGTH} characters` });
      }
      if (body.source && !VALID_GROUP_SOURCES.has(body.source)) {
        return res.status(400).json({ error: 'Invalid source value' });
      }
      if (body.description && body.description.length > MAX_DESCRIPTION_LENGTH) {
        return res
          .status(400)
          .json({ error: `description must not exceed ${MAX_DESCRIPTION_LENGTH} characters` });
      }
      if (body.email && body.email.length > MAX_EMAIL_LENGTH) {
        return res
          .status(400)
          .json({ error: `email must not exceed ${MAX_EMAIL_LENGTH} characters` });
      }
      if (body.avatar && body.avatar.length > MAX_AVATAR_LENGTH) {
        return res
          .status(400)
          .json({ error: `avatar must not exceed ${MAX_AVATAR_LENGTH} characters` });
      }
      if (body.idOnTheSource && body.idOnTheSource.length > MAX_EXTERNAL_ID_LENGTH) {
        return res
          .status(400)
          .json({ error: `idOnTheSource must not exceed ${MAX_EXTERNAL_ID_LENGTH} characters` });
      }

      const actorTenantId = req.user?.tenantId?.trim();
      let tenantId: string | undefined;
      if (actorTenantId) {
        if (
          body.tenantId !== undefined &&
          (typeof body.tenantId !== 'string' || body.tenantId.trim() !== actorTenantId)
        ) {
          return res
            .status(400)
            .json({ error: 'tenantId cannot differ from the authenticated tenant' });
        }
        tenantId = actorTenantId;
      } else if (isGlobalAdmin(req) && isSingleTenantMode()) {
        /** Empresa única: o grupo nasce sem empresa, igual aos demais dados do deploy. */
        if (body.tenantId !== undefined) {
          return res.status(400).json({ error: 'tenantId is not accepted in single-tenant mode' });
        }
        tenantId = undefined;
      } else if (isGlobalAdmin(req)) {
        if (typeof body.tenantId !== 'string' || !body.tenantId.trim()) {
          return res.status(400).json({ error: 'tenantId is required for global admins' });
        }
        tenantId = body.tenantId.trim();
        if (!getKnownTenantIds().includes(tenantId)) {
          return res.status(400).json({ error: 'tenantId must be a known tenant' });
        }
      } else {
        return res.status(403).json({ error: 'Admin authentication required' });
      }

      if (body.memberIds !== undefined && !Array.isArray(body.memberIds)) {
        return res.status(400).json({ error: 'memberIds must be an array' });
      }
      const rawIds = body.memberIds ?? [];
      if (rawIds.length > MAX_CREATE_MEMBER_IDS) {
        return res
          .status(400)
          .json({ error: `memberIds must not exceed ${MAX_CREATE_MEMBER_IDS} entries` });
      }
      if (rawIds.some((memberId) => typeof memberId !== 'string' || !memberId.trim())) {
        return res.status(400).json({ error: 'memberIds must contain non-empty strings' });
      }

      const memberIds = await canonicalizeMemberIds(rawIds);
      if (memberIds.length > 0) {
        const analysis = await analyzeGroupMembershipTenants(memberIds, tenantId);
        if (analysis.unresolvedMemberIds.length > 0) {
          return res.status(400).json({
            error: 'memberIds contain unknown users',
            rejectedMemberIds: analysis.unresolvedMemberIds,
          });
        }
        if (analysis.mismatchedMembers.length > 0) {
          return res.status(400).json({
            error: 'memberIds contain users from another tenant',
            rejectedMemberIds: analysis.mismatchedMembers.map((member) => member.memberId),
          });
        }
      }

      const groupData: Partial<IGroup> = {
        name: body.name.trim(),
        description: body.description,
        email: body.email,
        avatar: body.avatar,
        source: body.source || 'local',
        memberIds,
        /** Sem empresa (modo empresa única) não há resolução de empresa a registrar. */
        ...(tenantId
          ? {
              tenantId,
              tenantResolution: {
                source: 'admin-create',
                checkedAt: new Date(),
                mismatchCount: 0,
              },
            }
          : {}),
        ...(body.idOnTheSource ? { idOnTheSource: body.idOnTheSource } : {}),
      };
      const group = isGlobalAdmin(req)
        ? await runAsSystem(() => createGroup(groupData))
        : await createGroup(groupData);
      if (tenantId) {
        logger.info('[adminGroups] tenant resolution', {
          actorId: req.user?.id ?? 'unknown',
          origin: 'admin-create',
          groupId: group._id?.toString(),
          previousTenantId: null,
          newTenantId: tenantId,
          mismatchCount: 0,
        });
      }
      return res.status(201).json({ group });
    } catch (error) {
      if ((error as ValidationError).name === 'ValidationError') {
        return res.status(400).json({ error: (error as ValidationError).message });
      }
      logger.error('[adminGroups] createGroup error:', error);
      return res.status(500).json({ error: 'Failed to create group' });
    }
  }

  async function updateGroupHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const body = req.body as UpdateGroupRequest;

      if (
        body.name !== undefined &&
        (!body.name || typeof body.name !== 'string' || !body.name.trim())
      ) {
        return res.status(400).json({ error: 'name must be a non-empty string' });
      }
      if (body.name !== undefined && body.name.trim().length > MAX_NAME_LENGTH) {
        return res
          .status(400)
          .json({ error: `name must not exceed ${MAX_NAME_LENGTH} characters` });
      }
      if (body.description !== undefined && body.description.length > MAX_DESCRIPTION_LENGTH) {
        return res
          .status(400)
          .json({ error: `description must not exceed ${MAX_DESCRIPTION_LENGTH} characters` });
      }
      if (body.email !== undefined && body.email.length > MAX_EMAIL_LENGTH) {
        return res
          .status(400)
          .json({ error: `email must not exceed ${MAX_EMAIL_LENGTH} characters` });
      }
      if (body.avatar !== undefined && body.avatar.length > MAX_AVATAR_LENGTH) {
        return res
          .status(400)
          .json({ error: `avatar must not exceed ${MAX_AVATAR_LENGTH} characters` });
      }

      const updateData: Partial<
        Pick<IGroup, 'name' | 'description' | 'email' | 'avatar' | 'tenantId' | 'tenantResolution'>
      > = {};
      if (body.name !== undefined) {
        updateData.name = body.name.trim();
      }
      if (body.description !== undefined) {
        updateData.description = body.description;
      }
      if (body.email !== undefined) {
        updateData.email = body.email;
      }
      if (body.avatar !== undefined) {
        updateData.avatar = body.avatar;
      }

      if (body.tenantId !== undefined) {
        if (!isGlobalAdmin(req)) {
          return res.status(400).json({ error: 'Only global admins can update tenantId' });
        }
        if (isSingleTenantMode()) {
          return res.status(400).json({ error: 'tenantId is not accepted in single-tenant mode' });
        }
        if (typeof body.tenantId !== 'string' || !body.tenantId.trim()) {
          return res.status(400).json({ error: 'tenantId must be a known tenant' });
        }
        const tenantId = body.tenantId.trim();
        if (!getKnownTenantIds().includes(tenantId)) {
          return res.status(400).json({ error: 'tenantId must be a known tenant' });
        }

        const previousGroup = await findGroupById(id, { memberIds: 1, tenantId: 1 });
        if (!previousGroup) {
          return res.status(404).json({ error: 'Group not found' });
        }
        const analysis = await analyzeGroupMembershipTenants(
          previousGroup.memberIds ?? [],
          tenantId,
        );
        const tenantResolution: TenantResolutionMetadata = {
          source: 'manual',
          checkedAt: new Date(),
          mismatchCount: analysis.mismatchedMembers.length,
          ...(previousGroup.tenantId ? { previousTenantId: previousGroup.tenantId } : {}),
        };
        const group = await runAsSystem(() =>
          updateGroupById(id, {
            ...updateData,
            tenantId,
            tenantResolution,
          }),
        );
        if (!group) {
          return res.status(404).json({ error: 'Group not found' });
        }
        logger.info('[adminGroups] tenant resolution', {
          actorId: req.user?.id ?? 'unknown',
          origin: 'manual',
          groupId: id,
          previousTenantId: previousGroup.tenantId ?? null,
          newTenantId: tenantId,
          mismatchCount: analysis.mismatchedMembers.length,
        });
        return res.status(200).json({
          group,
          analysis,
          mismatchedMembers: analysis.mismatchedMembers,
        });
      }

      if (Object.keys(updateData).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update' });
      }

      const group = await updateGroupById(id, updateData);
      if (!group) {
        return res.status(404).json({ error: 'Group not found' });
      }
      return res.status(200).json({ group });
    } catch (error) {
      if ((error as ValidationError).name === 'ValidationError') {
        return res.status(400).json({ error: (error as ValidationError).message });
      }
      logger.error('[adminGroups] updateGroup error:', error);
      return res.status(500).json({ error: 'Failed to update group' });
    }
  }

  async function deleteGroupHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const deleted = await deleteGroup(id);
      if (!deleted) {
        return res.status(404).json({ error: 'Group not found' });
      }
      /**
       * deleteAclEntries is a raw deleteMany wrapper with no type casting.
       * grantPermission stores group principalId as ObjectId, so we must
       * cast here. deleteConfig normalizes internally.
       */
      const cleanupResults = await Promise.allSettled([
        deleteConfig(PrincipalType.GROUP, id),
        deleteAclEntries({
          principalType: PrincipalType.GROUP,
          principalId: new Types.ObjectId(id),
        }),
      ]);
      for (const result of cleanupResults) {
        if (result.status === 'rejected') {
          logger.error('[adminGroups] cascade cleanup step failed for group:', id, result.reason);
        }
      }
      return res.status(200).json({ success: true, id });
    } catch (error) {
      logger.error('[adminGroups] deleteGroup error:', error);
      return res.status(500).json({ error: 'Failed to delete group' });
    }
  }

  async function getGroupMembersHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const group = await findGroupById(id, { memberIds: 1 });
      if (!group) {
        return res.status(404).json({ error: 'Group not found' });
      }

      /**
       * `total` counts unique raw memberId strings. After user resolution, two
       * distinct strings may map to the same user, so `members.length` can be
       * less than the page size. Write paths prevent this for well-formed data.
       */
      const allMemberIds = [...new Set(group.memberIds || [])];
      const total = allMemberIds.length;
      const { limit, offset } = parsePagination(req.query);

      if (total === 0 || offset >= total) {
        return res.status(200).json({ members: [], total, limit, offset });
      }

      const memberIds = allMemberIds.slice(offset, offset + limit);

      const validObjectIds = memberIds.filter(isValidObjectIdString);
      const conditions: FilterQuery<IUser>[] = [{ idOnTheSource: { $in: memberIds } }];
      if (validObjectIds.length > 0) {
        conditions.push({ _id: { $in: validObjectIds } });
      }
      const users = await findUsers({ $or: conditions }, 'name email avatar idOnTheSource');

      const userMap = new Map<string, IUser>();
      for (const user of users) {
        if (user.idOnTheSource) {
          userMap.set(user.idOnTheSource, user);
        }
        if (user._id) {
          userMap.set(user._id.toString(), user);
        }
      }

      const seen = new Set<string>();
      const members: { userId: string; name: string; email: string; avatarUrl?: string }[] = [];
      for (const memberId of memberIds) {
        const user = userMap.get(memberId);
        const userId = user?._id?.toString() ?? memberId;
        if (seen.has(userId)) {
          continue;
        }
        seen.add(userId);
        members.push({
          userId,
          name: user?.name ?? memberId,
          email: user?.email ?? '',
          avatarUrl: user?.avatar,
        });
      }

      return res.status(200).json({ members, total, limit, offset });
    } catch (error) {
      logger.error('[adminGroups] getGroupMembers error:', error);
      return res.status(500).json({ error: 'Failed to get group members' });
    }
  }

  async function addGroupMemberHandler(req: ServerRequest, res: Response) {
    try {
      const { id } = req.params as GroupIdParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }
      const { userId } = req.body as { userId: string };
      if (!userId || typeof userId !== 'string') {
        return res.status(400).json({ error: 'userId is required' });
      }
      if (!isValidObjectIdString(userId)) {
        return res
          .status(400)
          .json({ error: 'Only native user ObjectIds can be added via this endpoint' });
      }

      const existingGroup = await findGroupById(id, { tenantId: 1 });
      if (!existingGroup) {
        return res.status(404).json({ error: 'Group not found' });
      }
      const [memberId] = await canonicalizeMemberIds([userId]);
      const analysis = await analyzeGroupMembershipTenants(
        [memberId],
        existingGroup.tenantId?.trim() || null,
      );
      if (analysis.unresolvedMemberIds.length > 0) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (analysis.mismatchedMembers.length > 0) {
        return res.status(400).json({
          error: 'Member belongs to a different tenant',
          rejectedUserId: userId,
        });
      }

      const result = isGlobalAdmin(req)
        ? await runAsSystem(() => addUserToGroup(userId, id, undefined, memberId))
        : await addUserToGroup(userId, id, undefined, memberId);
      if (!result.group) {
        return res.status(404).json({ error: 'Group not found' });
      }
      return res.status(200).json({ group: result.group });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const isNotFound = message === 'User not found' || message.startsWith('User not found:');
      if (isNotFound) {
        return res.status(404).json({ error: 'User not found' });
      }
      logger.error('[adminGroups] addGroupMember error:', error);
      return res.status(500).json({ error: 'Failed to add member' });
    }
  }

  /**
   * Attempt removal of an ObjectId-format member: first via removeUserFromGroup
   * (which resolves the user), falling back to a raw $pull if the user record
   * no longer exists. Returns null only when the group itself is not found.
   */
  async function removeObjectIdMember(groupId: string, userId: string): Promise<IGroup | null> {
    try {
      const { group } = await removeUserFromGroup(userId, groupId);
      return group;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'User not found' || msg.startsWith('User not found:')) {
        return removeMemberById(groupId, userId);
      }
      throw err;
    }
  }

  async function removeGroupMemberHandler(req: ServerRequest, res: Response) {
    try {
      const { id, userId } = req.params as GroupMemberParams;
      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid group ID format' });
      }

      const group = isValidObjectIdString(userId)
        ? await removeObjectIdMember(id, userId)
        : await removeMemberById(id, userId);

      if (!group) {
        return res.status(404).json({ error: 'Group not found' });
      }
      return res.status(200).json({ success: true });
    } catch (error) {
      logger.error('[adminGroups] removeGroupMember error:', error);
      return res.status(500).json({ error: 'Failed to remove member' });
    }
  }

  return {
    listGroups: listGroupsHandler,
    listKnownTenants: listKnownTenantsHandler,
    getTenantAnalysis: getTenantAnalysisHandler,
    getGroup: getGroupHandler,
    createGroup: createGroupHandler,
    updateGroup: updateGroupHandler,
    deleteGroup: deleteGroupHandler,
    getGroupMembers: getGroupMembersHandler,
    addGroupMember: addGroupMemberHandler,
    removeGroupMember: removeGroupMemberHandler,
  };
}
