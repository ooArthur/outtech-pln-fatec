import { logger } from '@librechat/data-schemas';
import { listResponse } from '../types';
import type { ScimGroupMember, ScimGroupResource, ScimListResponse, ScimPatchOp } from '../types';
import { ScimError } from '../errors';
import { parseScimFilter, GROUP_ATTR_MAP } from '../filter';
import { toScimGroup, fromScimGroup } from '../mappers/group';
import type { ScimGroupRecord } from '../mappers/group';
import { applyGroupPatch } from '../patch';

export interface ScimGroupUserRef {
  _id: unknown;
  name?: string;
  email?: string;
  idOnTheSource?: string;
}

export interface ScimGroupServiceDeps {
  findGroups(
    query: Record<string, unknown>,
    skip: number,
    limit: number,
  ): Promise<ScimGroupRecord[]>;
  countGroups(query: Record<string, unknown>): Promise<number>;
  findGroupById(id: string): Promise<ScimGroupRecord | null>;
  createGroup(data: Record<string, unknown>): Promise<ScimGroupRecord>;
  updateGroup(id: string, data: Record<string, unknown>): Promise<ScimGroupRecord | null>;
  deleteGroup(id: string): Promise<void>;
  findUsersByMemberIds(memberIds: string[]): Promise<ScimGroupUserRef[]>;
  findUserById(id: string): Promise<ScimGroupUserRef | null>;
}

const MAX_COUNT = 200;

const memberIdOf = (u: ScimGroupUserRef) => u.idOnTheSource || String(u._id);

export function createScimGroupService(deps: ScimGroupServiceDeps): ScimGroupService {
  async function resolveMembers(group: ScimGroupRecord): Promise<ScimGroupMember[]> {
    const memberIds = group.memberIds ?? [];
    if (memberIds.length === 0) {
      return [];
    }
    const users = await deps.findUsersByMemberIds(memberIds);
    return users.map((u) => ({ value: String(u._id), display: u.name || u.email }));
  }

  /**
   * valores SCIM (user._id) → memberIds na convenção idOnTheSource || _id
   *
   * Membro que não resolve é IGNORADO, não rejeitado. O IdP guarda em cache o
   * `id` que devolvemos para cada usuário e o reenvia a cada sincronização de
   * grupo; toda conta removida depois disso — deprovisionamento, fusão de
   * duplicatas, limpeza — vira uma referência morta que ele repete
   * indefinidamente. Derrubar o lote inteiro por causa dela trava o grupo para
   * sempre: nenhum membro novo entra e o IdP entra em backoff eterno, que foi
   * exatamente o que aconteceu com o grupo de uma empresa de um cliente.
   *
   * Ignorar não afrouxa nada: só deixa de registrar um vínculo para alguém que
   * não existe. O aviso no log é o que preserva a visibilidade — sem ele, a
   * referência morta some silenciosamente.
   */
  async function toMemberIds(values: string[]): Promise<string[]> {
    const result: string[] = [];
    for (const value of values) {
      const user = await deps.findUserById(value);
      if (!user) {
        logger.warn(`[SCIM] membro desconhecido ignorado na sincronização de grupo: ${value}`);
        continue;
      }
      result.push(memberIdOf(user));
    }
    return result;
  }

  async function serialize(
    group: ScimGroupRecord,
    baseUrl: string,
    opts: { excludeMembers?: boolean } = {},
  ): Promise<ScimGroupResource> {
    const members = opts.excludeMembers ? [] : await resolveMembers(group);
    return toScimGroup(group, members, baseUrl, opts);
  }

  async function list(params: {
    filter?: string;
    startIndex?: number;
    count?: number;
    baseUrl: string;
    excludeMembers?: boolean;
  }): Promise<ScimListResponse<ScimGroupResource>> {
    const query = {
      ...(params.filter ? parseScimFilter(params.filter, GROUP_ATTR_MAP) : {}),
      source: 'scim',
    };
    const startIndex = Math.max(1, params.startIndex ?? 1);
    const count = Math.min(Math.max(0, params.count ?? 100), MAX_COUNT);
    const [items, total] = await Promise.all([
      deps.findGroups(query, startIndex - 1, count),
      deps.countGroups(query),
    ]);
    const resources = await Promise.all(
      items.map((g) => serialize(g, params.baseUrl, { excludeMembers: params.excludeMembers })),
    );
    return listResponse(resources, total, startIndex);
  }

  async function get(
    id: string,
    baseUrl: string,
    opts: { excludeMembers?: boolean } = {},
  ): Promise<ScimGroupResource> {
    const group = await deps.findGroupById(id);
    if (!group) {
      throw ScimError.notFound();
    }
    return serialize(group, baseUrl, opts);
  }

  async function create(
    body: Record<string, unknown>,
    baseUrl: string,
  ): Promise<{ status: 201; resource: ScimGroupResource }> {
    const data = fromScimGroup(body);
    const memberIds = await toMemberIds(data.memberValues);
    const group = await deps.createGroup({
      name: data.name,
      idOnTheSource: data.idOnTheSource,
      source: 'scim',
      memberIds,
    });
    return { status: 201, resource: await serialize(group, baseUrl) };
  }

  async function replace(
    id: string,
    body: Record<string, unknown>,
    baseUrl: string,
  ): Promise<ScimGroupResource> {
    const existing = await deps.findGroupById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    const data = fromScimGroup(body);
    const memberIds = await toMemberIds(data.memberValues);
    const updated = await deps.updateGroup(id, { name: data.name, memberIds });
    return serialize(updated!, baseUrl);
  }

  async function patch(
    id: string,
    ops: ScimPatchOp[],
    baseUrl: string,
  ): Promise<ScimGroupResource> {
    const existing = await deps.findGroupById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    const changes = applyGroupPatch(ops);
    const update: Record<string, unknown> = {};

    if (changes.displayName) {
      update.name = changes.displayName;
    }

    const changesMembership =
      changes.replaceMemberValues !== undefined ||
      changes.addMemberValues.length > 0 ||
      changes.removeMemberValues.length > 0;
    if (changesMembership) {
      if (changes.replaceMemberValues !== undefined) {
        update.memberIds = await toMemberIds(changes.replaceMemberValues);
      } else {
        let memberIds = [...(existing.memberIds ?? [])];
        if (changes.addMemberValues.length > 0) {
          const toAdd = await toMemberIds(changes.addMemberValues);
          memberIds = [...new Set([...memberIds, ...toAdd])];
        }
        if (changes.removeMemberValues.length > 0) {
          const toRemove = new Set(await toMemberIds(changes.removeMemberValues));
          memberIds = memberIds.filter((m) => !toRemove.has(m));
        }
        update.memberIds = memberIds;
      }
    }

    const updated = await deps.updateGroup(id, update);
    return serialize(updated!, baseUrl);
  }

  async function remove(id: string): Promise<void> {
    const existing = await deps.findGroupById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    await deps.deleteGroup(id);
  }

  return { list, get, create, replace, patch, remove };
}

export interface ScimGroupService {
  list: (params: {
    filter?: string;
    startIndex?: number;
    count?: number;
    baseUrl: string;
    excludeMembers?: boolean;
  }) => Promise<ScimListResponse<ScimGroupResource>>;
  get: (
    id: string,
    baseUrl: string,
    opts?: { excludeMembers?: boolean },
  ) => Promise<ScimGroupResource>;
  create: (
    body: Record<string, unknown>,
    baseUrl: string,
  ) => Promise<{ status: 201; resource: ScimGroupResource }>;
  replace: (
    id: string,
    body: Record<string, unknown>,
    baseUrl: string,
  ) => Promise<ScimGroupResource>;
  patch: (id: string, ops: ScimPatchOp[], baseUrl: string) => Promise<ScimGroupResource>;
  remove: (id: string) => Promise<void>;
}
