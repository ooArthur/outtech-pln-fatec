import { logger } from '@librechat/data-schemas';
import { listResponse } from '../types';
import type { ScimListResponse, ScimPatchOp, ScimUserResource } from '../types';
import { ScimError } from '../errors';
import { parseScimFilter, USER_ATTR_MAP } from '../filter';
import { toScimUser, fromScimUser } from '../mappers/user';
import type { ScimUserRecord } from '../mappers/user';
import { applyUserPatch } from '../patch';

export interface ScimUserServiceDeps {
  findUsers(query: Record<string, unknown>, skip: number, limit: number): Promise<ScimUserRecord[]>;
  countUsers(query: Record<string, unknown>): Promise<number>;
  findUserById(id: string): Promise<ScimUserRecord | null>;
  findOneUser(query: Record<string, unknown>): Promise<ScimUserRecord | null>;
  createUser(data: Record<string, unknown>): Promise<ScimUserRecord>;
  updateUser(id: string, data: Record<string, unknown>): Promise<ScimUserRecord | null>;
}

const MAX_COUNT = 200;

/**
 * Métodos de login que uma conta provisionada pode usar.
 *
 * Deliberadamente NÃO inclui `local`: uma conta criada pelo SCIM não tem senha,
 * então marcá-la como local a deixaria sem nenhuma forma de autenticar.
 */
const PROVISIONABLE_PROVIDERS = new Set(['openid', 'saml', 'ldap']);
const DEFAULT_PROVIDER = 'openid';

/**
 * Método de login a carimbar nas contas que o SCIM criar.
 *
 * POR QUE ISTO É CONFIGURÁVEL
 * O `provider` diz por onde a pessoa AUTENTICA, e o SCIM não tem como deduzir
 * isso: o payload de provisionamento não carrega protocolo nenhum — o IdP manda
 * os mesmos `userName`/`emails`/`active` quer o SSO seja SAML, OIDC ou nenhum.
 *
 * Antes este valor era fixo em 'openid', o que embutia a premissa de que todo
 * deploy usaria OIDC. Num tenant com SAML o efeito era silencioso e total: as
 * contas entravam como 'openid' e o samlStrategy as recusava com AUTH_FAILED
 * (ele exige `user.provider === 'saml'`), então NINGUÉM provisionado conseguia
 * entrar — e o log só dizia "already exists with provider openid".
 *
 * ⚠️ Precisa casar com o SSO configurado no deploy. Valor desconhecido cai no
 * default em vez de derrubar o provisionamento: um typo aqui deixaria o cliente
 * sem sincronização de usuários, o que é pior que a premissa errada.
 */
function resolveProvider(): string {
  const configured = (process.env.SCIM_USER_PROVIDER ?? '').trim().toLowerCase();

  if (!configured) {
    return DEFAULT_PROVIDER;
  }

  if (!PROVISIONABLE_PROVIDERS.has(configured)) {
    logger.warn(
      `[SCIM] SCIM_USER_PROVIDER="${configured}" não é um método de login provisionável ` +
        `(esperado: ${[...PROVISIONABLE_PROVIDERS].join(', ')}). ` +
        `Usando "${DEFAULT_PROVIDER}". Se o SSO deste deploy não for OIDC, os usuários ` +
        `provisionados NÃO vão conseguir entrar.`,
    );
    return DEFAULT_PROVIDER;
  }

  return configured;
}

function isUserLimitError(err: unknown): boolean {
  return (err as { code?: string })?.code === 'USER_LIMIT_REACHED';
}

export function createScimUserService(deps: ScimUserServiceDeps): ScimUserService {
  async function list(params: {
    filter?: string;
    startIndex?: number;
    count?: number;
    baseUrl: string;
  }): Promise<ScimListResponse<ScimUserResource>> {
    const query = params.filter ? parseScimFilter(params.filter, USER_ATTR_MAP) : {};
    const startIndex = Math.max(1, params.startIndex ?? 1);
    const count = Math.min(Math.max(0, params.count ?? 100), MAX_COUNT);
    const [items, total] = await Promise.all([
      deps.findUsers(query, startIndex - 1, count),
      deps.countUsers(query),
    ]);
    return listResponse(
      items.map((u) => toScimUser(u, params.baseUrl)),
      total,
      startIndex,
    );
  }

  async function get(id: string, baseUrl: string): Promise<ScimUserResource> {
    const user = await deps.findUserById(id);
    if (!user) {
      throw ScimError.notFound();
    }
    return toScimUser(user, baseUrl);
  }

  async function create(
    body: Record<string, unknown>,
    baseUrl: string,
  ): Promise<{ status: 200 | 201; resource: ScimUserResource }> {
    const data = fromScimUser(body);

    if (data.idOnTheSource) {
      const byExternal = await deps.findOneUser({ idOnTheSource: data.idOnTheSource });
      if (byExternal) {
        const updated = await deps.updateUser(String(byExternal._id), data);
        return { status: 200, resource: toScimUser(updated!, baseUrl) };
      }
    }

    const byEmail = await deps.findOneUser({ email: data.email });
    if (byEmail) {
      if (
        data.idOnTheSource &&
        byEmail.idOnTheSource &&
        byEmail.idOnTheSource !== data.idOnTheSource
      ) {
        throw ScimError.uniqueness(`userName ${data.email} already linked to another externalId`);
      }
      const updated = await deps.updateUser(String(byEmail._id), data);
      return { status: 200, resource: toScimUser(updated!, baseUrl) };
    }

    /**
     * A pessoa pode ter entrado por SAML antes de ser provisionada. Nesse caso a
     * conta ficou com `email` = claim `mail` e `samlId` = Name ID, que no Entra é
     * o `userPrincipalName` — exatamente o `userName` que chega aqui. Sem esta
     * busca ela não casa por externalId nem por email, e o provisionamento cria
     * uma segunda conta para quem já estava usando a plataforma.
     */
    const bySamlId = await deps.findOneUser({ samlId: data.email });
    if (bySamlId) {
      const updated = await deps.updateUser(String(bySamlId._id), data);
      logger.info(`[SCIM] conta SAML existente vinculada por samlId: ${data.email}`);
      return { status: 200, resource: toScimUser(updated!, baseUrl) };
    }

    try {
      const provider = resolveProvider();
      const created = await deps.createUser({
        ...data,
        provider,
        emailVerified: true,
      });
      /**
       * Registra o provider de cada conta criada. Quando o login de um usuário
       * recém-provisionado falha, esta linha é a que diz se o problema é o
       * método de autenticação carimbado — sem ela, a investigação começa no
       * banco.
       */
      logger.info(`[SCIM] usuário criado: ${data.email} (provider: ${provider})`);
      return { status: 201, resource: toScimUser(created, baseUrl) };
    } catch (err) {
      if (isUserLimitError(err)) {
        throw ScimError.forbidden('User limit reached (MAX_USERS)');
      }
      throw err;
    }
  }

  async function replace(
    id: string,
    body: Record<string, unknown>,
    baseUrl: string,
  ): Promise<ScimUserResource> {
    const existing = await deps.findUserById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    const data = fromScimUser(body);
    const update: Record<string, unknown> = { ...data };
    if (data.active === false) {
      update.refreshToken = [];
    }
    const updated = await deps.updateUser(id, update);
    return toScimUser(updated!, baseUrl);
  }

  async function patch(id: string, ops: ScimPatchOp[], baseUrl: string): Promise<ScimUserResource> {
    const existing = await deps.findUserById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    const changes = applyUserPatch(ops);
    const update: Record<string, unknown> = { ...changes };
    if (changes.active === false) {
      update.refreshToken = [];
    }
    const updated = await deps.updateUser(id, update);
    return toScimUser(updated!, baseUrl);
  }

  async function deactivate(id: string): Promise<void> {
    const existing = await deps.findUserById(id);
    if (!existing) {
      throw ScimError.notFound();
    }
    await deps.updateUser(id, { active: false, refreshToken: [] });
  }

  return { list, get, create, replace, patch, deactivate };
}

export interface ScimUserService {
  list: (params: {
    filter?: string;
    startIndex?: number;
    count?: number;
    baseUrl: string;
  }) => Promise<ScimListResponse<ScimUserResource>>;
  get: (id: string, baseUrl: string) => Promise<ScimUserResource>;
  create: (
    body: Record<string, unknown>,
    baseUrl: string,
  ) => Promise<{ status: 200 | 201; resource: ScimUserResource }>;
  replace: (
    id: string,
    body: Record<string, unknown>,
    baseUrl: string,
  ) => Promise<ScimUserResource>;
  patch: (id: string, ops: ScimPatchOp[], baseUrl: string) => Promise<ScimUserResource>;
  deactivate: (id: string) => Promise<void>;
}
