import { SCIM_SCHEMAS } from '../types';
import type { ScimUserResource } from '../types';
import { ScimError } from '../errors';

export interface ScimUserRecord {
  _id: unknown;
  email: string;
  name?: string;
  idOnTheSource?: string;
  active?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export function coerceScimBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lowered = value.toLowerCase();
    if (lowered === 'true') {
      return true;
    }
    if (lowered === 'false') {
      return false;
    }
  }
  throw ScimError.invalidValue(`Invalid boolean value: ${String(value)}`);
}

export function toScimUser(user: ScimUserRecord, baseUrl: string): ScimUserResource {
  const id = String(user._id);
  return {
    schemas: [SCIM_SCHEMAS.USER],
    id,
    ...(user.idOnTheSource ? { externalId: user.idOnTheSource } : {}),
    userName: user.email,
    ...(user.name ? { displayName: user.name, name: { formatted: user.name } } : {}),
    emails: [{ value: user.email, primary: true }],
    active: user.active !== false,
    meta: {
      resourceType: 'User',
      ...(user.createdAt ? { created: user.createdAt.toISOString() } : {}),
      ...(user.updatedAt ? { lastModified: user.updatedAt.toISOString() } : {}),
      location: `${baseUrl}/Users/${id}`,
    },
  };
}

export function fromScimUser(resource: Record<string, unknown>): {
  email: string;
  name?: string;
  idOnTheSource?: string;
  active: boolean;
} {
  const emails = resource.emails as Array<{ value?: string; primary?: boolean }> | undefined;
  const primaryEmail = emails?.find((e) => e.primary)?.value ?? emails?.[0]?.value;
  const userName = (resource.userName as string | undefined) ?? primaryEmail;
  if (!userName || typeof userName !== 'string') {
    throw ScimError.invalidValue('userName is required');
  }
  const name =
    (resource.displayName as string | undefined) ??
    (resource.name as { formatted?: string } | undefined)?.formatted;
  return {
    email: userName.toLowerCase(),
    ...(name ? { name } : {}),
    idOnTheSource: (resource.externalId as string | undefined) ?? undefined,
    active: resource.active === undefined ? true : coerceScimBoolean(resource.active),
  };
}
