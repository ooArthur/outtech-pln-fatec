import { parse } from 'scim2-parse-filter';
import type { Filter } from 'scim2-parse-filter';
import { ScimError } from './errors';

export const USER_ATTR_MAP: Record<string, string> = {
  userName: 'email',
  externalId: 'idOnTheSource',
  'emails.value': 'email',
};

export const GROUP_ATTR_MAP: Record<string, string> = {
  displayName: 'name',
  externalId: 'idOnTheSource',
};

export function parseScimFilter(
  filter: string,
  attrMap: Record<string, string>,
): Record<string, unknown> {
  let ast: Filter;
  try {
    ast = parse(filter);
  } catch {
    throw ScimError.invalidFilter(`Unparseable filter: ${filter}`);
  }

  if (ast.op !== 'eq') {
    throw ScimError.invalidFilter(`Only 'eq' filters are supported, got '${ast.op}'`);
  }

  const attrPath = (ast as { attrPath: string }).attrPath;
  const compValue = (ast as { compValue: unknown }).compValue;
  const field = attrMap[attrPath];
  if (!field) {
    throw ScimError.invalidFilter(`Unsupported filter attribute: ${attrPath}`);
  }

  const value =
    field === 'email' && typeof compValue === 'string' ? compValue.toLowerCase() : compValue;
  return { [field]: value };
}
