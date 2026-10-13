export interface TenantMapEnvironment {
  TENANT_DOMAIN_MAP?: string;
  TENANT_GROUP_MAP?: string;
}

export interface TenantResolveConfig {
  /** domínio de e-mail (minúsculo) → tenantId */
  domainMap: Record<string, string>;
  /** nome do grupo (minúsculo) → tenantId. Vazio desliga o degrau de grupo. */
  groupMap: Record<string, string>;
}

export interface TenantResolutionInput {
  currentTenantId?: string | null;
  email?: string | null;
  groupNames?: string[];
}

export interface TenantResolution {
  tenantId: string | null;
  source: 'existing' | 'domain' | 'group' | 'none';
}

/**
 * Lê o mapa EXPLÍCITO "nome do grupo → empresa" (JSON), mesma forma e mesma
 * tolerância de `TENANT_DOMAIN_MAP`.
 *
 * É um mapa, e não um padrão que deriva a empresa do nome do grupo, porque o
 * nome do grupo NÃO é o slug da empresa. Em produção é comum divergir: o grupo
 * `GRP-Sede-Todos` é a empresa `matriz`. Derivar do nome criaria a empresa
 * fantasma `grp-sede-todos` ao lado da real — a empresa partida em duas
 * identidades, com números plausíveis na tela ("Sede: 74 pessoas") e portanto sem
 * ninguém desconfiar. Grupo fora do mapa resolve para NENHUMA empresa: grupo
 * novo no Entra tem que virar uma linha de configuração, nunca uma empresa
 * inventada.
 *
 * Chaves e valores são rebaixados para minúsculas: o slug de empresa é
 * canônico em minúsculas (`TENANT_ID_PATTERN`) e o nome do grupo é escrito por
 * gente no Entra. A busca também rebaixa, então a caixa da configuração não
 * decide se a empresa é encontrada.
 *
 * JSON malformado degrada para mapa vazio (degrau desligado) em vez de
 * estourar: um erro de digitação em env não pode derrubar o login.
 */
export function parseTenantGroupMap(raw?: string): Record<string, string> {
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const map: Record<string, string> = {};
  for (const [groupName, tenantId] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof tenantId === 'string' && tenantId.trim()) {
      map[groupName.toLowerCase()] = tenantId.trim().toLowerCase();
    }
  }
  return map;
}

/**
 * Known tenants are configuration values, never inferred from domain/group keys.
 * Both maps share the same tolerant parser and canonical lowercase tenant values.
 */
export function getKnownTenantIds(
  env: TenantMapEnvironment = {
    TENANT_DOMAIN_MAP: process.env.TENANT_DOMAIN_MAP,
    TENANT_GROUP_MAP: process.env.TENANT_GROUP_MAP,
  },
): string[] {
  const tenantIds = new Set([
    ...Object.values(parseTenantGroupMap(env.TENANT_DOMAIN_MAP)),
    ...Object.values(parseTenantGroupMap(env.TENANT_GROUP_MAP)),
  ]);
  return [...tenantIds].sort();
}

export interface TenancyModeEnvironment extends TenantMapEnvironment {
  SINGLE_TENANT_MODE?: string;
}

/**
 * Deploy de empresa única: o admin global cria grupo e governança de modelo SEM
 * `tenantId`, que é o formato que os dados de um deploy de uma empresa só já têm.
 *
 * ⚠️ Opt-in explícito (`SINGLE_TENANT_MODE=true`) de propósito, e não "nenhuma empresa
 * configurada = empresa única". Em deploy multiempresa, exigir empresa conhecida do
 * admin global é o que fechou a causa raiz das falhas da Fase 0 (entrada nascida global
 * ficava invisível ou aberta para outra empresa). Se o modo fosse inferido da ausência
 * do mapa, um `TENANT_DOMAIN_MAP` perdido num deploy desses relaxaria essa regra em
 * silêncio. Assim, o mesmo erro de configuração continua recusando a escrita.
 *
 * Chave ligada junto com mapa de empresas é contradição: lança, e as rotas que dependem
 * disto falham fechadas (o boot também chama, para o pod nem subir assim).
 */
export function isSingleTenantMode(
  env: TenancyModeEnvironment = {
    SINGLE_TENANT_MODE: process.env.SINGLE_TENANT_MODE,
    TENANT_DOMAIN_MAP: process.env.TENANT_DOMAIN_MAP,
    TENANT_GROUP_MAP: process.env.TENANT_GROUP_MAP,
  },
): boolean {
  if (env.SINGLE_TENANT_MODE?.trim().toLowerCase() !== 'true') {
    return false;
  }
  if (getKnownTenantIds(env).length > 0) {
    throw new Error(
      'SINGLE_TENANT_MODE=true is incompatible with TENANT_DOMAIN_MAP/TENANT_GROUP_MAP: ' +
        'a single-tenant deployment must not configure tenants',
    );
  }
  return true;
}

function fromDomain(
  email: string | null | undefined,
  domainMap: Record<string, string>,
): string | null {
  const domain = (email ?? '').split('@')[1]?.toLowerCase();
  if (!domain) {
    return null;
  }
  return domainMap[domain] ?? null;
}

/**
 * Um único grupo de empresa resolve; dois ou mais é ambíguo e não resolve —
 * atribuir custo à empresa errada é pior que deixar sem empresa.
 *
 * Grupo que não está no mapa é simplesmente ignorado (não é empresa nenhuma);
 * não existe caminho de fallback que invente um slug a partir do nome.
 */
function fromGroups(groupNames: string[], groupMap: Record<string, string>): string | null {
  const matched = new Set<string>();
  for (const name of groupNames) {
    const tenant = groupMap[name.toLowerCase()];
    if (tenant) {
      matched.add(tenant);
    }
  }
  return matched.size === 1 ? Array.from(matched)[0] : null;
}

/** Cascata: tenantId gravado → domínio de e-mail → grupo de empresa → nenhuma. */
export function resolveTenant(
  input: TenantResolutionInput,
  config: TenantResolveConfig,
): TenantResolution {
  if (input.currentTenantId) {
    return { tenantId: input.currentTenantId, source: 'existing' };
  }

  const byDomain = fromDomain(input.email, config.domainMap);
  if (byDomain) {
    return { tenantId: byDomain, source: 'domain' };
  }

  const byGroup = fromGroups(input.groupNames ?? [], config.groupMap);
  if (byGroup) {
    return { tenantId: byGroup, source: 'group' };
  }

  return { tenantId: null, source: 'none' };
}
