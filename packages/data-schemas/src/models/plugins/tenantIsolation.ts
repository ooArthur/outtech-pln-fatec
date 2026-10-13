import type { Schema, Query, Aggregate } from 'mongoose';
import type { TenantDocument, TenantUpdate } from '~/tenant/policy';
import {
  tenantFilter,
  scopeReplacement,
  currentTenantScope,
  resolveTenantScope,
  stampTenantOnDocument,
  sanitizeTenantMutation,
  tenantWritePredicate,
  resetTenantStrictCache,
  warnOnInvalidStrictSetting,
} from '~/tenant/policy';
import { isCrossTenantRead } from '~/config/tenantContext';

/**
 * Mongoose binding for the engine-neutral tenant-isolation policy.
 *
 * Every rule enforced here is defined in `~/tenant/policy`; this module only
 * adapts Mongoose's middleware surface to it, so a second storage engine can
 * reuse the same decisions without reimplementing them.
 *
 * AI Hub: as duas regras nossas — `allowGlobal` e `crossTenantRead` — ficam aqui,
 * no binding, e valem SÓ na leitura (decisões 12, 25 e 26 de `decisoes.md`). A
 * política do upstream fica intacta: escrita, carimbo e predicado do `save()` são
 * os dela, com uma única restrição a mais para coleção `allowGlobal` (ver o `save`).
 */

/** Resets the cached strict-mode flag. Exposed for test teardown only. */
export function _resetStrictCache(): void {
  resetTenantStrictCache();
}

warnOnInvalidStrictSetting();

const TENANT_ISOLATION_APPLIED = Symbol.for('librechat:tenantIsolation');

interface TenantWhereDocument {
  $where?: Record<string, unknown>;
}

interface TenantSaveDocument extends TenantWhereDocument {
  get(path: string): unknown;
  set(path: string, value: unknown): void;
  unmarkModified(path: string): void;
}

interface TenantWhereState {
  readonly injectedTenantPredicate: unknown;
  readonly hadTenantId: boolean;
  readonly tenantId: unknown;
}

const tenantWhereStates = new WeakMap<TenantWhereDocument, TenantWhereState>();

interface TenantStampState {
  readonly injectedTenantId: string;
  readonly tenantId: unknown;
}

const tenantStampStates = new WeakMap<TenantSaveDocument, TenantStampState>();

/** Restores the document's own `$where.tenantId` before deriving the next save predicate. */
function restoreTenantWhere(document: TenantWhereDocument): void {
  const state = tenantWhereStates.get(document);
  const where = document.$where;
  tenantWhereStates.delete(document);
  if (!state || !where || where.tenantId !== state.injectedTenantPredicate) {
    return;
  }

  if (state.hadTenantId) {
    where.tenantId = state.tenantId;
    return;
  }

  const { tenantId: _tenantId, ...rest } = where;
  document.$where = Object.keys(rest).length > 0 ? rest : undefined;
}

function applyTenantWhere(document: TenantWhereDocument, tenantPredicate: unknown): void {
  const where = document.$where;
  tenantWhereStates.set(document, {
    injectedTenantPredicate: tenantPredicate,
    hadTenantId: where != null && Object.prototype.hasOwnProperty.call(where, 'tenantId'),
    tenantId: where?.tenantId,
  });
  document.$where = { ...where, tenantId: tenantPredicate };
}

/** Rolls back a plugin-owned tenant stamp when the corresponding save fails. */
function restoreTenantStamp(document: TenantSaveDocument): void {
  const state = tenantStampStates.get(document);
  tenantStampStates.delete(document);
  if (!state || document.get('tenantId') !== state.injectedTenantId) {
    return;
  }
  document.set('tenantId', state.tenantId);
  document.unmarkModified('tenantId');
}

/**
 * Mongoose schema plugin that enforces tenant-level data isolation.
 *
 * - `tenantId` present in async context -> injected into every query filter.
 * - `tenantId` is `SYSTEM_TENANT_ID` -> skips injection (explicit cross-tenant op).
 * - `tenantId` absent + `TENANT_ISOLATION_STRICT=true` -> throws (fail-closed).
 * - `tenantId` absent + strict mode off -> passes through (transitional/pre-tenancy).
 * - Update and replace operations that modify `tenantId` are blocked unless running as system.
 *
 * `options.allowGlobal` afrouxa APENAS a leitura, para incluir registros sem
 * `tenantId`. Existe para as coleções semeadas no boot — papéis de ACL, papéis
 * USER/ADMIN e categorias de agente — que são definições de sistema válidas para
 * todas as empresas e nascem globais. Sem isso elas sumiam para qualquer usuário
 * com empresa, e a criação de skills, agentes e prompts falhava com
 * "Role <x> not found".
 *
 * ⚠️ Não usar em coleção que guarde dado de cliente: um documento global passaria
 * a ser visível por todas as empresas.
 *
 * O afrouxamento vale SÓ PARA LEITURA. Update, delete, replace e `save()` continuam
 * estritos, então uma empresa não altera, não apaga nem "captura" registro global.
 */
export function applyTenantIsolation(
  schema: Schema,
  options: { allowGlobal?: boolean } = {},
): void {
  const s = schema as Schema & { [key: symbol]: boolean };
  if (s[TENANT_ISOLATION_APPLIED]) {
    return;
  }
  s[TENANT_ISOLATION_APPLIED] = true;

  const allowGlobal = options.allowGlobal === true;

  /**
   * Leitura: `find`, `findOne`, `distinct` e `countDocuments`.
   *
   * - Admin global (`crossTenantRead` no contexto) lê todas as empresas. Vale SÓ
   *   aqui e na agregação: os hooks de escrita seguem presos à empresa do próprio
   *   usuário, de modo que ele enxerga o grupo inteiro sem alterar dado de outra.
   * - `allowGlobal` inclui os registros sem empresa. `and()`, nunca
   *   `where({ $or })`: o mongoose CONCATENA `$or` no `$or` que a consulta já
   *   tiver, e `find({ $or: [{ name: 'X' }] })` virava `name=X OU empresa OU
   *   global` — o papel X de QUALQUER empresa (decisão 25). `{ tenantId: null }`
   *   casa tanto null quanto campo ausente.
   *
   * O strict roda antes das duas regras: sem empresa no contexto, nem a flag do
   * admin global afrouxa o fail-closed.
   */
  const readMiddleware = function (this: Query<unknown, unknown>) {
    const scope = resolveTenantScope('Query');
    if (scope.kind !== 'scoped' || isCrossTenantRead()) {
      return;
    }
    if (allowGlobal) {
      this.and([{ $or: [{ tenantId: scope.tenantId }, { tenantId: null }] }]);
      return;
    }
    this.where({ tenantId: scope.tenantId });
  };

  /**
   * Escrita: SEMPRE estrita, mesmo com `allowGlobal` e com `crossTenantRead`.
   *
   * Com `allowGlobal` nos hooks de update/delete, uma empresa alterava um registro
   * que vale para todas — um admin de empresa podia reescrever papéis e categorias
   * do grupo inteiro (verificado em produção antes da separação: matched=1,
   * modified=1). Registro global fica VISÍVEL e somente-leitura para quem tem
   * empresa; só quem roda como sistema (seed no boot) escreve nele.
   */
  const writeMiddleware = function (this: Query<unknown, unknown>) {
    const filter = tenantFilter(resolveTenantScope('Query'));
    if (filter) {
      this.where(filter);
    }
  };

  const updateGuard = function (this: Query<unknown, unknown>) {
    const scope = currentTenantScope();
    if (scope.kind === 'system') {
      return;
    }

    const result = sanitizeTenantMutation(scope, this.getUpdate() as TenantUpdate | null, 'guard');
    if (result.changed) {
      this.setUpdate(result.update);
    }

    if (result.emptied) {
      this.where({ _id: { $in: [] } });
      this.setOptions({ upsert: false });
    }
  };

  const replaceGuard = function (this: Query<unknown, unknown>) {
    const scope = currentTenantScope();
    if (scope.kind === 'system') {
      return;
    }

    const result = scopeReplacement(scope, this.getUpdate() as TenantDocument | null);
    if (result.changed && result.replacement) {
      this.setUpdate(result.replacement);
    }
  };

  schema.pre('find', readMiddleware);
  schema.pre('findOne', readMiddleware);
  schema.pre('distinct', readMiddleware);
  schema.pre('countDocuments', readMiddleware);

  schema.pre('findOneAndUpdate', writeMiddleware);
  schema.pre('findOneAndDelete', writeMiddleware);
  schema.pre('findOneAndReplace', writeMiddleware);
  schema.pre('updateOne', writeMiddleware);
  schema.pre('updateMany', writeMiddleware);
  schema.pre('deleteOne', writeMiddleware);
  schema.pre('deleteMany', writeMiddleware);
  schema.pre('replaceOne', writeMiddleware);

  schema.pre('findOneAndUpdate', updateGuard);
  schema.pre('updateOne', updateGuard);
  schema.pre('updateMany', updateGuard);

  schema.pre('replaceOne', replaceGuard);
  schema.pre('findOneAndReplace', replaceGuard);

  /**
   * Agregação é leitura — é por aqui que o analytics soma o grupo inteiro, então
   * `crossTenantRead` vale. `allowGlobal` NÃO vale: a agregação sempre filtrou só
   * pela empresa.
   */
  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const scope = resolveTenantScope('Aggregate');
    if (scope.kind !== 'scoped' || isCrossTenantRead()) {
      return;
    }
    this.pipeline().unshift({ $match: { tenantId: scope.tenantId } });
  });

  schema.pre('save', function () {
    const scope = resolveTenantScope('Save');
    const document = this as unknown as TenantSaveDocument;
    restoreTenantWhere(document);
    const isNew = this.isNew;
    const tenantId = this.get('tenantId');
    const predicate = isNew
      ? undefined
      : tenantWritePredicate(scope, this.isModified('tenantId'), tenantId);
    stampTenantOnDocument(scope, this as unknown as TenantDocument);

    if (isNew) {
      return;
    }

    if (scope.kind === 'scoped' && !tenantId) {
      tenantStampStates.set(document, { injectedTenantId: scope.tenantId, tenantId });
    }

    /**
     * `save()` on a persisted document is filtered on `_id` alone, so the
     * stamped tenant above is never asserted. `$where` is Mongoose's public
     * hook for adding conditions to that query — its own sharding plugin uses
     * it the same way. A mismatch surfaces as `DocumentNotFoundError`.
     *
     * AI Hub: em coleção `allowGlobal` o predicado é só a empresa ativa. As
     * alternativas legadas (`null`, `''`) do upstream deixam a primeira empresa que
     * salvar "reivindicar" a linha — numa coleção dessas a linha sem empresa é a
     * definição de sistema que vale para todas, e a reivindicação a tiraria das
     * outras empresas. O `save()` falha fechado e o carimbo é desfeito.
     */
    if (predicate) {
      applyTenantWhere(
        document,
        allowGlobal && scope.kind === 'scoped' ? scope.tenantId : predicate.tenantId,
      );
    }
  });

  schema.post('save', function () {
    tenantStampStates.delete(this as unknown as TenantSaveDocument);
  });

  schema.post('save', { errorHandler: true }, function (error: Error, _document, next): void {
    restoreTenantStamp(this as unknown as TenantSaveDocument);
    next(error);
  });

  schema.pre('insertMany', function (next, docs) {
    try {
      const scope = resolveTenantScope('insertMany');
      if (Array.isArray(docs)) {
        for (const doc of docs) {
          stampTenantOnDocument(scope, doc as TenantDocument);
        }
      }
    } catch (error) {
      return next(error as Error);
    }
    next();
  });
}
