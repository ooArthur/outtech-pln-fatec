import { logger, isGlobalAdmin } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { LiteLLMCatalogSnapshot } from '~/services/litellmCatalog';
import { normalizeModelName } from '~/services/litellmCatalog';
import { getCapabilityUser } from './config';

/**
 * Catálogo CRU de modelos, agrupado por empresa dona.
 *
 * Existe para quebrar um ciclo. A tela Modelos → Exibição escolhe quais modelos cada
 * empresa vê, e as opções que ela oferecia vinham do próprio `modelSpecs` — isto é, das
 * escolhas já feitas. Modelo removido da lista desaparecia também das opções, então não
 * havia como recolocá-lo pela tela. É a causa do estado em que seis modelos ficaram
 * escondidos de todos em três empresas.
 *
 * A saída daqui NÃO passa por `restrictModelsToSpecs` nem por
 * `filterModelsByAccess`/`enforceModelAccess`. Esse é o ponto: é o inventário do que
 * EXISTE, não o recorte do que alguém pode ver. Filtrar aqui reintroduziria o ciclo.
 *
 * Por isso é exclusiva do admin global. O inventário atravessa empresas — quem é admin
 * de uma empresa não tem por que ler o parque de modelos das outras.
 */

export interface AdminModelCatalogDeps {
  /** Config base (YAML), sem override de empresa: é o catálogo que o deploy publicou. */
  getAppConfig: (options?: { baseOnly?: boolean }) => Promise<AppConfig>;
  /** `null` = não verificado agora. Nunca deve ser lido como "não existe". */
  fetchCatalogSnapshot: () => Promise<LiteLLMCatalogSnapshot | null>;
}

export interface CatalogModel {
  name: string;
  /** Declarado em `endpoints.custom` do YAML ⇒ o chat pode publicá-lo. */
  published: boolean;
  /** Presente no `/model/info` da LiteLLM agora. */
  live: boolean;
  /**
   * Endpoint que o declara no YAML, ou `null` quando só a LiteLLM o conhece.
   *
   * A tela monta as linhas por endpoint — sem este campo ela teria de adivinhar, e com
   * um endpoint só hoje a adivinhação passaria, até o dia em que houver dois.
   * `null` acompanha `published: false`: modelo que nenhum endpoint declara não é
   * publicável, e é justamente o caso que precisa aparecer em vez de sumir.
   */
  endpoint: string | null;
}

export interface CatalogGroup {
  /** `null` é "sem dono", estado válido: o modelo de embedding serve todas as empresas. */
  tenantId: string | null;
  models: CatalogModel[];
}

export interface AdminModelCatalogResponse {
  groups: CatalogGroup[];
  /**
   * `false` quando a LiteLLM não respondeu.
   *
   * Sem isto a tela mostraria todo modelo como "sem dono" e a pessoa concluiria que a
   * semente de posse falhou. "Não sei" e "não tem dono" são respostas diferentes, e
   * confundi-las manda alguém investigar o que não está quebrado.
   */
  ownershipKnown: boolean;
}

/** Uma entrada de `models.default` aceita string ou objeto com `name`. */
function nomeDoItem(item: unknown): string {
  if (typeof item === 'string') {
    return item;
  }
  const nome = (item as { name?: unknown })?.name;
  return typeof nome === 'string' ? nome : '';
}

/**
 * Nome normalizado -> endpoint que o declara no `endpoints.custom` do YAML, e nome
 * normalizado -> nome como foi declarado (a caixa que o chat publica).
 */
function publishedByName(appConfig: AppConfig): {
  endpoints: Map<string, string>;
  declarados: Map<string, string>;
} {
  const nomes = new Map<string, string>();
  const declarados = new Map<string, string>();
  const custom = (appConfig as { endpoints?: { custom?: unknown } }).endpoints?.custom;
  if (!Array.isArray(custom)) {
    return { endpoints: nomes, declarados };
  }
  for (const entrada of custom) {
    const lista = (entrada as { models?: { default?: unknown } })?.models?.default;
    if (!Array.isArray(lista)) {
      continue;
    }
    const nomeEndpoint = (entrada as { name?: unknown })?.name;
    const endpoint = typeof nomeEndpoint === 'string' && nomeEndpoint ? nomeEndpoint : '';
    for (const item of lista) {
      /* `modelItemSchema` aceita string ou objeto com `name`; o values de um cliente usa
       * string, mas aceitar as duas evita que um upgrade de schema esvazie a tela sem
       * erro nenhum. */
      const nome = nomeDoItem(item);
      /* Primeiro endpoint que declara o modelo vence. Declaração duplicada em dois
       * endpoints é erro de values, e escolher o primeiro é estável — escolher o último
       * faria a tela mudar de resposta a cada reordenação do arquivo. */
      const chave = nome ? normalizeModelName(nome) : '';
      if (chave && !nomes.has(chave)) {
        nomes.set(chave, endpoint);
        declarados.set(chave, nome);
      }
    }
  }
  return { endpoints: nomes, declarados };
}

/**
 * Agrupa por dono, em ordem estável.
 *
 * Empresas em ordem alfabética e "sem dono" sempre no fim: a tela lista grupos, e ordem
 * instável faria a lista dançar entre dois carregamentos do mesmo estado.
 *
 * As chaves (`nomes`, `owners`, `published`, `live`) são normalizadas, para que YAML e
 * LiteLLM se encontrem sem depender da caixa. O `name` devolvido é o declarado no YAML
 * quando há declaração (`declarados`): é por ele que o chat publica o modelo, e a tela
 * grava o que recebe. Modelo só da LiteLLM sai com a chave normalizada.
 */
export function agruparPorDono(
  nomes: Iterable<string>,
  owners: Record<string, string>,
  published: Map<string, string>,
  live: Set<string>,
  declarados: Map<string, string> = new Map(),
): CatalogGroup[] {
  const porDono = new Map<string, CatalogModel[]>();
  const semDono: CatalogModel[] = [];

  for (const nome of nomes) {
    const endpoint = published.get(nome);
    const modelo: CatalogModel = {
      name: declarados.get(nome) ?? nome,
      published: endpoint !== undefined,
      live: live.has(nome),
      endpoint: endpoint || null,
    };
    const dono = owners[nome];
    if (!dono) {
      semDono.push(modelo);
      continue;
    }
    const atual = porDono.get(dono);
    if (atual) {
      atual.push(modelo);
    } else {
      porDono.set(dono, [modelo]);
    }
  }

  const grupos: CatalogGroup[] = [...porDono.keys()]
    .sort()
    .map((tenantId) => ({ tenantId, models: porDono.get(tenantId)!.sort(porNome) }));

  if (semDono.length) {
    grupos.push({ tenantId: null, models: semDono.sort(porNome) });
  }
  return grupos;
}

function porNome(a: CatalogModel, b: CatalogModel): number {
  return a.name.localeCompare(b.name);
}

export function createAdminModelCatalogHandlers(deps: AdminModelCatalogDeps): {
  getModelCatalog: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const { getAppConfig, fetchCatalogSnapshot } = deps;

  /** `GET /api/admin/models/catalog` */
  async function getModelCatalog(req: ServerRequest, res: Response): Promise<Response> {
    try {
      const user = getCapabilityUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      /* Sem detalhe do motivo: quem não administra a plataforma também não precisa saber
       * que existe um inventário cross-empresa. */
      if (!isGlobalAdmin(user)) {
        return res.status(403).json({ error: 'Global administrator required' });
      }

      const appConfig = await getAppConfig({ baseOnly: true });
      const published = publishedByName(appConfig);

      const snapshot = await fetchCatalogSnapshot();
      const live = new Set(snapshot?.names ?? []);
      const owners = snapshot?.owners ?? {};

      /* União das duas fontes, de propósito. Modelo no YAML e fora da LiteLLM é config
       * quebrada; na LiteLLM e fora do YAML existe mas não é publicável. Os dois casos
       * precisam APARECER — esconder qualquer um deles é como o parque chegou ao estado
       * que motivou este plano. */
      const todos = new Set<string>([...published.endpoints.keys(), ...live]);

      const corpo: AdminModelCatalogResponse = {
        groups: agruparPorDono(todos, owners, published.endpoints, live, published.declarados),
        ownershipKnown: snapshot !== null,
      };
      return res.status(200).json(corpo);
    } catch (error) {
      logger.error('[adminModelCatalog] getModelCatalog error:', error);
      return res.status(500).json({ error: 'Failed to read model catalog' });
    }
  }

  return { getModelCatalog };
}
