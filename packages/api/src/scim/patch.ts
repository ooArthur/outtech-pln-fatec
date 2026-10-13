import type { ScimPatchOp } from './types';
import { ScimError } from './errors';
import { coerceScimBoolean } from './mappers/user';

const MEMBER_FILTER_RE = /^members\[value eq "([^"]+)"\]$/i;

interface UserPatchResult {
  active?: boolean;
  name?: string;
  email?: string;
  idOnTheSource?: string;
}

/** Working state for a patch application: tracks name parts so
 * name.givenName/name.familyName (Entra default mapping) compose a full name
 * without clobbering an explicit displayName/name.formatted. */
interface UserPatchState {
  result: UserPatchResult;
  givenName?: string;
  familyName?: string;
  explicitName: boolean;
}

/** Paths an IdP must never control through SCIM. Anything else unknown is
 * ignored (Entra sends attributes like title/preferredLanguage on updates and
 * treats a 400 as a fatal provisioning error — RFC 7644 §3.5.2 permits
 * ignoring unrecognized attributes). */
const FORBIDDEN_USER_PATHS = /password|role|token|secret|provider|backup|totp/i;

function applyUserAttr(state: UserPatchState, attr: string, value: unknown): void {
  switch (attr) {
    case 'active':
      state.result.active = coerceScimBoolean(value);
      break;
    case 'displayName':
    case 'name.formatted':
      state.result.name = String(value);
      state.explicitName = true;
      break;
    case 'name.givenName':
      state.givenName = String(value);
      break;
    case 'name.familyName':
      state.familyName = String(value);
      break;
    case 'userName':
      state.result.email = String(value).toLowerCase();
      break;
    case 'externalId':
      state.result.idOnTheSource = String(value);
      break;
    default:
      if (FORBIDDEN_USER_PATHS.test(attr)) {
        throw ScimError.invalidValue(`Unsupported user patch path: ${attr}`);
      }
      // benign unknown attribute (title, preferredLanguage, phoneNumbers…): ignore
      break;
  }
}

export function applyUserPatch(ops: ScimPatchOp[]): UserPatchResult {
  const state: UserPatchState = { result: {}, explicitName: false };
  for (const rawOp of ops) {
    const op = rawOp.op?.toLowerCase();
    if (op !== 'replace' && op !== 'add') {
      throw ScimError.invalidValue(`Unsupported user patch op: ${rawOp.op}`);
    }
    if (rawOp.path) {
      applyUserAttr(state, rawOp.path, rawOp.value);
    } else if (rawOp.value && typeof rawOp.value === 'object') {
      for (const [attr, value] of Object.entries(rawOp.value as Record<string, unknown>)) {
        applyUserAttr(state, attr, value);
      }
    } else {
      throw ScimError.invalidSyntax('Patch op requires a path or an object value');
    }
  }
  if (!state.explicitName && (state.givenName || state.familyName)) {
    state.result.name = [state.givenName, state.familyName].filter(Boolean).join(' ');
  }
  return state.result;
}

interface GroupPatchResult {
  displayName?: string;
  addMemberValues: string[];
  removeMemberValues: string[];
  replaceMemberValues?: string[];
}

function memberValues(value: unknown): string[] {
  const arr = Array.isArray(value) ? value : [value];
  return arr
    .map((m) => (typeof m === 'object' && m !== null ? (m as { value?: string }).value : m))
    .filter((v): v is string => typeof v === 'string');
}

export function applyGroupPatch(ops: ScimPatchOp[]): GroupPatchResult {
  const result: GroupPatchResult = { addMemberValues: [], removeMemberValues: [] };
  for (const rawOp of ops) {
    const op = rawOp.op?.toLowerCase();
    const path = rawOp.path ?? '';
    const filterMatch = path.match(MEMBER_FILTER_RE);

    if (op === 'remove' && filterMatch) {
      result.removeMemberValues.push(filterMatch[1]);
    } else if (op === 'remove' && path.toLowerCase() === 'members') {
      result.removeMemberValues.push(...memberValues(rawOp.value));
    } else if (op === 'add' && path.toLowerCase() === 'members') {
      result.addMemberValues.push(...memberValues(rawOp.value));
    } else if (op === 'replace' && path.toLowerCase() === 'members') {
      result.replaceMemberValues = memberValues(rawOp.value);
    } else if (op === 'replace' && path === 'displayName') {
      result.displayName = String(rawOp.value);
    } else if (op === 'replace' && !path && rawOp.value && typeof rawOp.value === 'object') {
      const obj = rawOp.value as { displayName?: string; members?: unknown };
      if (obj.displayName) {
        result.displayName = String(obj.displayName);
      }
      if (obj.members !== undefined) {
        result.replaceMemberValues = memberValues(obj.members);
      }
    } else {
      throw ScimError.invalidValue(`Unsupported group patch: ${rawOp.op} ${path}`);
    }
  }
  return result;
}
