import type { RequestHandler } from 'express';

import type { ResourcePolicy } from './headers';

import { isFalsyEnvValue, normalizeEnvValue } from './env';

/** Os valores que `CROSS_ORIGIN_RESOURCE_POLICY` aceita em `headers.ts`. */
const RESOURCE_POLICIES: ReadonlySet<string> = new Set<ResourcePolicy>([
  'same-origin',
  'same-site',
  'cross-origin',
]);

/** Política que um asset exibido pelo painel admin pode pedir no lugar do padrão. */
export type AssetResourcePolicy = Exclude<ResourcePolicy, 'same-origin'>;

const passThrough: RequestHandler = (_req, _res, next) => next();

/**
 * AI Hub: o painel admin roda em outra origem (`admin.<domínio>`) e exibe imagens servidas
 * pelo chat — a marca da empresa (logo da barra e do login, fundo do login) e as fotos de
 * perfil. Desde a v0.8.8 o cabeçalho de base do upstream manda
 * `Cross-Origin-Resource-Policy: same-origin` em toda resposta, e o navegador recusaria essas
 * imagens no painel.
 *
 * Só substitui o PADRÃO. Com `SECURITY_HEADERS` desligado (nenhum cabeçalho) ou com
 * `CROSS_ORIGIN_RESOURCE_POLICY` escolhido pelo operador (um valor válido, inclusive `off`), a
 * resposta fica como o `helmet` deixou. Valor inválido conta como padrão, como em `headers.ts`
 * (que avisa e usa `same-origin`). A decisão é tomada uma vez, na subida, como a do `helmet`.
 *
 * @param policy `cross-origin` para asset público por desenho; `same-site` para conteúdo de
 *   usuário que só o painel (subdomínio irmão em todo deploy) precisa exibir.
 */
export function createAssetResourcePolicy(
  policy: AssetResourcePolicy,
  env: NodeJS.ProcessEnv = process.env,
): RequestHandler {
  if (isFalsyEnvValue(normalizeEnvValue(env.SECURITY_HEADERS))) {
    return passThrough;
  }
  const configured = normalizeEnvValue(env.CROSS_ORIGIN_RESOURCE_POLICY);
  if (RESOURCE_POLICIES.has(configured) || isFalsyEnvValue(configured)) {
    return passThrough;
  }
  return (_req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', policy);
    next();
  };
}
