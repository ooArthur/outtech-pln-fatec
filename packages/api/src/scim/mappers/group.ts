import { SCIM_SCHEMAS } from '../types';
import type { ScimGroupResource, ScimGroupMember } from '../types';
import { ScimError } from '../errors';

export interface ScimGroupRecord {
  _id: unknown;
  name: string;
  idOnTheSource?: string;
  memberIds?: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

export function toScimGroup(
  group: ScimGroupRecord,
  members: ScimGroupMember[],
  baseUrl: string,
  opts: { excludeMembers?: boolean } = {},
): ScimGroupResource {
  const id = String(group._id);
  return {
    schemas: [SCIM_SCHEMAS.GROUP],
    id,
    ...(group.idOnTheSource ? { externalId: group.idOnTheSource } : {}),
    displayName: group.name,
    members: opts.excludeMembers ? [] : members,
    meta: {
      resourceType: 'Group',
      ...(group.createdAt ? { created: group.createdAt.toISOString() } : {}),
      ...(group.updatedAt ? { lastModified: group.updatedAt.toISOString() } : {}),
      location: `${baseUrl}/Groups/${id}`,
    },
  };
}

export function fromScimGroup(resource: Record<string, unknown>): {
  name: string;
  idOnTheSource?: string;
  memberValues: string[];
} {
  const displayName = resource.displayName as string | undefined;
  if (!displayName || typeof displayName !== 'string') {
    throw ScimError.invalidValue('displayName is required');
  }
  const members = (resource.members as Array<{ value?: string }> | undefined) ?? [];
  return {
    name: displayName,
    idOnTheSource: (resource.externalId as string | undefined) ?? undefined,
    memberValues: members.map((m) => m.value).filter((v): v is string => typeof v === 'string'),
  };
}
