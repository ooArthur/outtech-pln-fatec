/**
 * Seção de topo de um caminho de campo (`branding.title` → `branding`).
 *
 * Duplica intencionalmente o `getTopLevelSection` de `./config`, em vez de
 * importá-lo: este módulo é a camada de DECISÃO e `config.ts` é a de handler, que
 * já depende daqui. Importar de volta criaria ciclo — e ciclo de módulo dá
 * `undefined` na inicialização, sem erro de compilação. São três caracteres de
 * lógica; o acoplamento custaria mais.
 */
function topLevelOf(fieldPath: string): string {
  return fieldPath.split('.')[0];
}

/**
 * Áreas do painel que podem ser restritas ao administrador global.
 *
 * Existe porque Configuração, SSO e Personalização valem para a PLATAFORMA
 * inteira: um admin de empresa que as edita muda o comportamento de todas as
 * outras empresas. O bloqueio é por SEÇÃO de configuração, não por endpoint,
 * porque cinco telas diferentes escrevem no MESMO endpoint
 * (`/api/admin/config/role/__base__`) — bloquear por rota pegaria a Moeda, que é
 * legitimamente por empresa, e deixaria passar o resto.
 */
export type PanelArea = 'configuration' | 'sso' | 'branding' | 'models_display';

export const PANEL_AREAS: readonly PanelArea[] = [
  'configuration',
  'sso',
  'branding',
  'models_display',
] as const;

/**
 * Seções que o admin de empresa edita sempre, independentemente de qualquer
 * restrição: são dados da própria empresa, não da plataforma.
 */
export const TENANT_ALWAYS_ALLOWED: readonly string[] = ['costTracking'] as const;

/**
 * Seção onde a própria política é guardada.
 *
 * NUNCA gravável pelos endpoints genéricos de config: sem isso, um admin de
 * empresa poderia desligar a própria restrição com um PATCH em
 * `adminPanel.tenantAdminRestrictions.sso`, que é escalonamento de privilégio
 * pela porta dos fundos.
 */
export const RESERVED_SECTION = 'adminPanel';

/**
 * Chave PRÓPRIA do objeto, nunca herdada do `Object.prototype`.
 *
 * `Object.prototype.hasOwnProperty.call` em vez de `Object.hasOwn`: o `lib` deste
 * pacote é es2017, e `Object.hasOwn` (es2022) passava no runtime mas quebrava a
 * checagem de tipos do build — foi assim que entrou em produção, como aviso.
 */
export function hasOwnKey(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Seções que os endpoints GENÉRICOS de config nunca gravam, e por quê.
 *
 * "Reservada" não é o mesmo que "restrita": restrição depende de quem é o ator e
 * da política; reservada vale para TODOS, inclusive o admin global.
 *
 * - `adminPanel`: é onde a própria política mora. Gravável por aqui seria
 *   escalonamento de privilégio pela porta dos fundos.
 * - `balance`: é o interruptor do enforcement de orçamento, e `getBalanceConfig`
 *   faz `{...env, ...appConfig.balance}` — o banco SEMPRE vence `CHECK_BALANCE`.
 *   Como `balanceSchema.enabled` tem `default(false)`, um save de formulário que
 *   arraste a seção desliga TODO o controle de gasto da plataforma sem ninguém
 *   decidir isso, e a env var não salva. Já aconteceu em outro tenant, e em
 *   setembro/2026 um usuário queimou US$ 129 sob um teto de US$ 4 com o
 *   enforcement fora do ar. O interruptor passa a vir só do deploy.
 */
export const RESERVED_SECTIONS: Readonly<Record<string, string>> = {
  [RESERVED_SECTION]: 'is managed by /api/admin/panel-policy',
  balance:
    'is set by the deployment (CHECK_BALANCE / librechat.yaml), not by the panel — a stray write here silently disables all budget enforcement',
};

/** Seções com área dedicada. O resto cai no catch-all `configuration`. */
const AREA_BY_SECTION: Readonly<Record<string, PanelArea>> = {
  ssoProviders: 'sso',
  branding: 'branding',
  modelSpecs: 'models_display',
};

export type SectionVerdict =
  | { kind: 'allowed' }
  | { kind: 'reserved'; section: string }
  | { kind: 'area'; area: PanelArea };

/**
 * Qual área governa uma seção de topo.
 *
 * Seção desconhecida cai em `configuration` **de propósito** (fail-closed): uma
 * seção nova introduzida por upgrade do schema fica restrita até alguém decidir o
 * contrário, em vez de nascer liberada para todas as empresas.
 *
 * As duas buscas usam `hasOwnKey`, não indexação crua nem `in`: `AREA_BY_SECTION`
 * e `RESERVED_SECTIONS` são objetos comuns, então `AREA_BY_SECTION['constructor']`
 * devolve a função `Object` — truthy — e não `undefined`. Com indexação crua, uma
 * seção chamada `constructor` recebia `area` inválida, `restrictions[area]` dava
 * `undefined` e o ator de empresa era LIBERADO: fail-open exatamente onde este
 * comentário promete fail-closed.
 */
export function verdictForSection(section: string): SectionVerdict {
  if (hasOwnKey(RESERVED_SECTIONS, section)) {
    return { kind: 'reserved', section };
  }
  if (TENANT_ALWAYS_ALLOWED.includes(section)) {
    return { kind: 'allowed' };
  }
  const area = hasOwnKey(AREA_BY_SECTION, section) ? AREA_BY_SECTION[section] : undefined;
  return { kind: 'area', area: area ?? 'configuration' };
}

/** Mesma decisão, a partir de um caminho de campo (`branding.title`). */
export function verdictForFieldPath(fieldPath: string): SectionVerdict {
  return verdictForSection(topLevelOf(fieldPath));
}

export type AreaRestrictions = Partial<Record<PanelArea, boolean>>;

/**
 * Política efetiva a partir do que está gravado.
 *
 * Ausente, malformado ou ilegível ⇒ **restrito**. A decisão do dono é que a
 * restrição é ativa por padrão, e um erro de leitura não pode virar liberação
 * silenciosa de config global para todas as empresas.
 */
export function resolveRestrictions(stored: unknown): Record<PanelArea, boolean> {
  const efetiva = {} as Record<PanelArea, boolean>;
  const bruto =
    stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : undefined;

  for (const area of PANEL_AREAS) {
    /* Só `false` explícito libera. `undefined`, `null`, string, número — tudo o
     * mais restringe. */
    efetiva[area] = bruto?.[area] === false ? false : true;
  }
  return efetiva;
}

export interface AreaDecision {
  allowed: boolean;
  /** Preenchido só quando `allowed` é falso, para a resposta 403. */
  area?: PanelArea;
  reserved?: boolean;
  /** Qual seção reservada barrou, para a mensagem do 400. */
  reservedSection?: string;
}

/**
 * O ator pode escrever nesta seção?
 *
 * O admin global passa sempre, exceto na seção reservada, que ninguém grava pelos
 * endpoints genéricos — nem ele, porque a política tem endpoint próprio com
 * validação estrita e auditoria.
 */
export function decideSection(
  section: string,
  { isGlobal, restrictions }: { isGlobal: boolean; restrictions: Record<PanelArea, boolean> },
): AreaDecision {
  const verdict = verdictForSection(section);

  if (verdict.kind === 'reserved') {
    return { allowed: false, reserved: true, reservedSection: verdict.section };
  }
  if (verdict.kind === 'allowed' || isGlobal) {
    return { allowed: true };
  }
  return restrictions[verdict.area] ? { allowed: false, area: verdict.area } : { allowed: true };
}

/**
 * Decisão para um conjunto de seções, como num PATCH de várias entradas.
 *
 * Nega o lote INTEIRO se qualquer entrada for barrada: aplicar parcialmente
 * deixaria a config num estado que o ator não pediu e não consegue inspecionar.
 */
export function decideSections(
  sections: readonly string[],
  context: { isGlobal: boolean; restrictions: Record<PanelArea, boolean> },
): AreaDecision {
  for (const section of sections) {
    const decision = decideSection(section, context);
    if (!decision.allowed) {
      return decision;
    }
  }
  return { allowed: true };
}

/**
 * Decisão para uma área INTEIRA, sem passar por seção de config.
 *
 * Serve rotas cujo alvo é a área toda — o upload de asset de Personalização, por
 * exemplo, que grava imagem sem tocar nos handlers genéricos de Config. Falha na
 * leitura da política restringe, pelo mesmo motivo de `resolveRestrictions`.
 */
export async function decidePanelArea({
  area,
  isGlobal,
  getRestrictions,
}: {
  area: PanelArea;
  isGlobal: boolean;
  getRestrictions: () => Promise<Record<PanelArea, boolean>>;
}): Promise<AreaDecision> {
  if (isGlobal) {
    return { allowed: true };
  }
  let restrictions: Record<PanelArea, boolean>;
  try {
    restrictions = await getRestrictions();
  } catch {
    restrictions = resolveRestrictions(undefined);
  }
  return restrictions[area] ? { allowed: false, area } : { allowed: true };
}

/** Seções que a resposta de leitura deve omitir para um ator restrito. */
export function hiddenSectionsFor(
  sections: readonly string[],
  context: { isGlobal: boolean; restrictions: Record<PanelArea, boolean> },
): string[] {
  return sections.filter((section) => !decideSection(section, context).allowed);
}
