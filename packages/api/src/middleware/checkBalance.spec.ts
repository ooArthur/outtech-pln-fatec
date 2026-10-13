import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { logger, createMethods, createModels } from '@librechat/data-schemas';
import {
  ErrorTypes,
  ViolationTypes,
  MIN_BALANCE_RESERVATION_TTL_MS,
  DEFAULT_BALANCE_RESERVATION_TTL_MS,
} from 'librechat-data-provider';
import type { BalanceReservationRequest, BalanceConfig, IBalance } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { BalanceReservation, BudgetRunGuard, CheckBalanceDeps } from './checkBalance';
import type { ServerRequest } from '~/types/http';
import {
  checkBalance,
  checkBudgetRunGuard,
  getUnpricedModelPolicy,
  checkBudgetAfterTools,
  isAgentRunGuardEnabled,
  _resetUnpricedWarnings,
  withBalanceReservations,
  createBalanceReservations,
} from './checkBalance';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('checkBalance', () => {
  const createMockDeps = (overrides: Partial<CheckBalanceDeps> = {}): CheckBalanceDeps => ({
    reserveBalance: jest.fn().mockResolvedValue({ reserved: true, balance: 1000 }),
    renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
    releaseBalanceReservation: jest.fn().mockResolvedValue(undefined),
    getMultiplier: jest.fn().mockReturnValue(1),
    logViolation: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  });

  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;

  const baseTxData = {
    user: 'user-1',
    tokenType: 'prompt',
    amount: 100,
    endpoint: 'openAI',
    model: 'gpt-4',
  };

  const reserveRequest = (deps: CheckBalanceDeps) =>
    (deps.reserveBalance as jest.Mock).mock.calls[0][0];

  it('reserves the token cost and releases that reservation exactly once', async () => {
    const deps = createMockDeps({ getMultiplier: jest.fn().mockReturnValue(2) });

    const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

    expect(deps.reserveBalance).toHaveBeenCalledWith({
      user: 'user-1',
      amount: 200,
      reservationId: expect.any(String),
      expiresAt: expect.any(Date),
      initialBalance: undefined,
    });
    const { reservationId } = reserveRequest(deps);
    expect(deps.releaseBalanceReservation).not.toHaveBeenCalled();

    await Promise.all([reservation.release(), reservation.release()]);
    await reservation.release();

    expect(deps.releaseBalanceReservation).toHaveBeenCalledTimes(1);
    expect(deps.releaseBalanceReservation).toHaveBeenCalledWith({
      user: 'user-1',
      reservationId,
      amount: 200,
    });
  });

  it('logs instead of throwing when a release fails', async () => {
    const deps = createMockDeps({
      releaseBalanceReservation: jest.fn().mockRejectedValue(new Error('DB unavailable')),
    });

    const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

    await expect(reservation.release()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      '[Balance.check] Failed to release balance reservation',
      expect.objectContaining({ user: 'user-1' }),
    );
  });

  it('throws a TOKEN_BALANCE violation with the unreserved balance when refused', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockResolvedValue({ reserved: false, balance: 10 }),
    });

    await expect(
      checkBalance({ req, res, txData: { ...baseTxData, amount: 100 } }, deps),
    ).rejects.toThrow();

    expect(deps.logViolation).toHaveBeenCalledWith(
      req,
      res,
      ViolationTypes.TOKEN_BALANCE,
      expect.objectContaining({ balance: 10, tokenCost: 100 }),
      0,
    );
  });

  it('reports no less than zero balance when reservations exceed the credits', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockResolvedValue({ reserved: false, balance: -200 }),
    });

    await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow();

    expect(deps.logViolation).toHaveBeenCalledWith(
      req,
      res,
      ViolationTypes.TOKEN_BALANCE,
      expect.objectContaining({ balance: 0, tokenCost: 100 }),
      0,
    );
  });

  it('propagates a failure of the balance store instead of reporting a balance violation', async () => {
    const deps = createMockDeps({
      reserveBalance: jest.fn().mockRejectedValue(new Error('DB unavailable')),
    });

    await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow(
      'DB unavailable',
    );
    expect(deps.logViolation).not.toHaveBeenCalled();
  });

  describe('reservation expiry', () => {
    const expiryOf = (deps: CheckBalanceDeps) => reserveRequest(deps).expiresAt.getTime();

    it('expires reservations after the configured TTL', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 20_000 } });
      const before = Date.now();

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(expiryOf(deps)).toBeGreaterThanOrEqual(before + 20_000);
      expect(expiryOf(deps)).toBeLessThanOrEqual(Date.now() + 20_000);
    });

    it('falls back to the default TTL, warning once, when the configured TTL is invalid', async () => {
      const balanceConfig = { reservationTtlMs: -1 } as BalanceConfig;
      const before = Date.now();

      for (let i = 0; i < 2; i++) {
        const deps = createMockDeps({ balanceConfig });
        await checkBalance({ req, res, txData: baseTxData }, deps);
        expect(expiryOf(deps)).toBeGreaterThanOrEqual(before + DEFAULT_BALANCE_RESERVATION_TTL_MS);
      }

      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('reservation renewal', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('renews a held reservation every half TTL until it is released', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 10_000 } });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      const { reservationId } = reserveRequest(deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledWith({
        user: 'user-1',
        reservationId,
        expiresAt: new Date(Date.now() + 10_000),
      });
      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
      await jest.advanceTimersByTimeAsync(50_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);
    });

    it('retries a failed renewal well before the reservation would expire', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        renewBalanceReservation: jest
          .fn()
          .mockRejectedValueOnce(new Error('DB unavailable'))
          .mockResolvedValue(undefined),
      });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(500);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
    });

    it('renews from the stored expiry when the admission write is slow', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        reserveBalance: jest.fn(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ reserved: true, balance: 1000 }), 3_000),
            ),
        ),
      });

      const admission = checkBalance({ req, res, txData: baseTxData }, deps);
      await jest.advanceTimersByTimeAsync(3_000);
      const reservation = await admission;

      await jest.advanceTimersByTimeAsync(1_999);
      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);

      await reservation.release();
    });

    it('renews from the stored expiry when a renewal write is slow', async () => {
      const deps = createMockDeps({
        balanceConfig: { reservationTtlMs: 10_000 },
        renewBalanceReservation: jest.fn(
          () => new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ),
      });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);

      await jest.advanceTimersByTimeAsync(5_000);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(2);

      await reservation.release();
    });

    it('keeps the renewal delay within the timer range for a very long TTL', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 6_000_000_000 } });

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await reservation.release();
    });

    it('raises a TTL below the minimum so renewal stays bounded', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 1 } });
      const before = Date.now();

      const reservation = await checkBalance({ req, res, txData: baseTxData }, deps);
      expect(reserveRequest(deps).expiresAt.getTime()).toBe(
        before + MIN_BALANCE_RESERVATION_TTL_MS,
      );

      await jest.advanceTimersByTimeAsync(MIN_BALANCE_RESERVATION_TTL_MS / 2 - 1);
      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(deps.renewBalanceReservation).toHaveBeenCalledTimes(1);

      await reservation.release();
    });

    it('does not renew a zero-cost admission, which holds nothing', async () => {
      const deps = createMockDeps({ balanceConfig: { reservationTtlMs: 10_000 } });

      const reservation = await checkBalance(
        { req, res, txData: { ...baseTxData, amount: 0 } },
        deps,
      );
      await jest.advanceTimersByTimeAsync(50_000);

      expect(deps.renewBalanceReservation).not.toHaveBeenCalled();
      await reservation.release();
    });
  });

  describe('lazy balance initialization', () => {
    it('creates a missing record from startBalance', async () => {
      const deps = createMockDeps({ balanceConfig: { startBalance: 5000 } });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        initialTokenCredits: 5000,
      });
    });

    it('includes auto-refill fields when configured', async () => {
      const deps = createMockDeps({
        balanceConfig: {
          startBalance: 5000,
          autoRefillEnabled: true,
          refillIntervalValue: 1,
          refillIntervalUnit: 'days',
          refillAmount: 1000,
        },
      });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        initialTokenCredits: 5000,
        autoRefillEnabled: true,
        refillIntervalValue: 1,
        refillIntervalUnit: 'days',
        refillAmount: 1000,
        lastRefill: expect.any(Date),
      });
    });

    it('omits auto-refill fields when the refill config is partial', async () => {
      const deps = createMockDeps({
        balanceConfig: { startBalance: 5000, autoRefillEnabled: true },
      });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 5000,
        initialTokenCredits: 5000,
      });
    });

    it('creates a record with a startBalance of 0', async () => {
      const deps = createMockDeps({ balanceConfig: { startBalance: 0 } });

      await checkBalance({ req, res, txData: baseTxData }, deps);

      expect(reserveRequest(deps).initialBalance).toEqual({
        user: 'user-1',
        tokenCredits: 0,
        initialTokenCredits: 0,
      });
    });

    it.each([
      ['no balance config', undefined],
      ['no startBalance', {}],
    ])(
      'throws a TOKEN_BALANCE violation for a missing record with %s',
      async (_case, balanceConfig) => {
        const deps = createMockDeps({
          reserveBalance: jest.fn().mockResolvedValue(null),
          balanceConfig,
        });

        await expect(checkBalance({ req, res, txData: baseTxData }, deps)).rejects.toThrow();
        expect(reserveRequest(deps).initialBalance).toBeUndefined();
        expect(deps.logViolation).toHaveBeenCalledWith(
          req,
          res,
          ViolationTypes.TOKEN_BALANCE,
          expect.objectContaining({ balance: 0 }),
          0,
        );
      },
    );
  });

  describe('balance reservations of a turn', () => {
    const createReservation = () => {
      const reservation: BalanceReservation = { release: jest.fn().mockResolvedValue(undefined) };
      return reservation;
    };

    it('releases an admission that settles after the release was requested', async () => {
      const reservations = createBalanceReservations();
      const reservation = createReservation();
      let admit: (value: BalanceReservation) => void = () => undefined;
      reservations.track(new Promise<BalanceReservation>((resolve) => (admit = resolve)));

      const released = reservations.release();
      expect(reservation.release).not.toHaveBeenCalled();
      admit(reservation);
      await released;

      expect(reservation.release).toHaveBeenCalledTimes(1);
    });

    it('releases nothing for a refused admission and does not reject', async () => {
      const reservations = createBalanceReservations();
      const refused = Promise.reject(new Error('insufficient'));

      await expect(reservations.track(refused)).rejects.toThrow('insufficient');
      await expect(reservations.release()).resolves.toBeUndefined();
    });

    it('releases each tracked reservation once across repeated releases', async () => {
      const reservations = createBalanceReservations();
      const first = createReservation();
      const second = createReservation();

      await reservations.track(Promise.resolve(first));
      await reservations.release();
      await reservations.track(Promise.resolve(second));
      await reservations.release();
      await reservations.release();

      expect(first.release).toHaveBeenCalledTimes(1);
      expect(second.release).toHaveBeenCalledTimes(1);
    });

    it('keeps reservations held until background work settles, even when it fails', async () => {
      const reservations = createBalanceReservations();
      const reservation = createReservation();
      let finishWork: (error: Error) => void = () => undefined;
      await reservations.track(Promise.resolve(reservation));
      reservations.holdUntil(new Promise((_resolve, reject) => (finishWork = reject)));

      const released = reservations.release();
      await new Promise((resolve) => setImmediate(resolve));
      expect(reservation.release).not.toHaveBeenCalled();
      finishWork(new Error('background run failed'));
      await released;

      expect(reservation.release).toHaveBeenCalledTimes(1);
    });

    it('releases the turn reservations whether the turn resolves or throws', async () => {
      const kept = createReservation();
      const failed = createReservation();

      await expect(
        withBalanceReservations(async (reservations) => {
          await reservations.track(Promise.resolve(kept));
          return 'done';
        }),
      ).resolves.toBe('done');
      await expect(
        withBalanceReservations(async (reservations) => {
          await reservations.track(Promise.resolve(failed));
          throw new Error('turn failed');
        }),
      ).rejects.toThrow('turn failed');

      expect(kept.release).toHaveBeenCalledTimes(1);
      expect(failed.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('against a real balance store', () => {
    let mongoServer: MongoMemoryServer;
    let Balance: mongoose.Model<IBalance>;
    let methods: ReturnType<typeof createMethods>;

    beforeAll(async () => {
      mongoServer = await MongoMemoryServer.create();
      await mongoose.connect(mongoServer.getUri());
      createModels(mongoose);
      Balance = mongoose.models.Balance as mongoose.Model<IBalance>;
      methods = createMethods(mongoose);
    });

    afterAll(async () => {
      await mongoose.disconnect();
      await mongoServer.stop();
    });

    beforeEach(async () => {
      await mongoose.connection.dropDatabase();
    });

    const realDeps = (balanceConfig?: BalanceConfig): CheckBalanceDeps => ({
      getMultiplier: () => 1,
      reserveBalance: methods.reserveBalance,
      renewBalanceReservation: methods.renewBalanceReservation,
      releaseBalanceReservation: methods.releaseBalanceReservation,
      logViolation: jest.fn().mockResolvedValue(undefined),
      balanceConfig,
    });

    const admitConcurrently = (user: string, count: number, deps: CheckBalanceDeps, amount = 400) =>
      Promise.allSettled(
        Array.from({ length: count }, () =>
          checkBalance({ req, res, txData: { ...baseTxData, user, amount } }, deps),
        ),
      );

    const admittedOf = (outcomes: PromiseSettledResult<BalanceReservation>[]) =>
      outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));

    it('admits concurrent requests only against credits no in-flight request holds', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 1000 });
      const deps = realDeps();

      const admitted = admittedOf(await admitConcurrently(user, 20, deps));

      expect(admitted).toHaveLength(2);
      expect(deps.logViolation).toHaveBeenCalledTimes(18);

      await Promise.all(admitted.map((reservation) => reservation.release()));
      expect(admittedOf(await admitConcurrently(user, 3, deps))).toHaveLength(2);
    });

    it('admits every request of a funded concurrent burst', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 100_000 });

      const outcomes = await admitConcurrently(user, 40, realDeps(), 100);

      expect(admittedOf(outcomes)).toHaveLength(40);
    });

    it('refills once for concurrent requests arriving in one refill window', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({
        user,
        tokenCredits: 5,
        autoRefillEnabled: true,
        refillAmount: 1000,
        refillIntervalValue: 30,
        refillIntervalUnit: 'days',
        lastRefill: new Date('2020-01-01T00:00:00.000Z'),
      });

      const outcomes = await admitConcurrently(user, 10, realDeps());

      expect(admittedOf(outcomes)).toHaveLength(2);
      const stored = await Balance.findOne({ user }).lean();
      expect(stored?.tokenCredits).toBe(1005);
      const refills = await methods.getTransactions({ user, context: 'autoRefill' });
      expect(refills).toHaveLength(1);
    });

    it('lazily initializes a missing record and reserves against it', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      const deps = realDeps({ startBalance: 1000 });

      await checkBalance({ req, res, txData: { ...baseTxData, user, amount: 400 } }, deps);
      const outcomes = await admitConcurrently(user, 4, deps);

      expect(admittedOf(outcomes)).toHaveLength(1);
      const stored = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(stored?.tokenCredits).toBe(1000);
      expect(stored?.reservedCredits).toBe(800);
    });

    it('reserva prompt E resposta mínima: pedidos simultâneos não dividem a mesma resposta (D13)', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 1000 });
      const deps = realDeps();
      const admit = (count: number) =>
        Promise.allSettled(
          Array.from({ length: count }, () =>
            checkBalance(
              { req, res, txData: { ...baseTxData, user, amount: 400, minOutputTokens: 200 } },
              deps,
            ),
          ),
        );

      /* 400 de prompt + 200 de resposta mínima = 600 por pedido: com 1.000, só um
       * cabe. Reservando só o prompt, passariam dois, e as duas respostas mínimas
       * disputariam os mesmos 200 créditos. */
      const admitted = admittedOf(await admit(10));
      expect(admitted).toHaveLength(1);
      const stored = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(stored?.reservedCredits).toBe(600);

      await Promise.all(admitted.map((reservation) => reservation.release()));
      expect(admittedOf(await admit(3))).toHaveLength(1);
    });

    it('o orçamento sincronizado antes da reserva vale para o mesmo pedido', async () => {
      const user = new mongoose.Types.ObjectId().toString();
      await Balance.create({ user, tokenCredits: 0 });
      const deps: CheckBalanceDeps = {
        ...realDeps(),
        /* Virada do mês: o sync repõe o teto antes da admissão. */
        syncBudget: async () => {
          await Balance.updateOne({ user }, { $set: { tokenCredits: 1000 } });
        },
      };

      const reservation = await checkBalance(
        { req, res, txData: { ...baseTxData, user, amount: 400 } },
        deps,
      );

      const held = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(held?.tokenCredits).toBe(1000);
      expect(held?.reservedCredits).toBe(400);
      await reservation.release();
      const released = await Balance.findOne({ user }).select('+reservedCredits').lean();
      expect(released?.reservedCredits).toBe(0);
    });
  });
});

/** `reserveBalance` simulado que admite contra `balance`, como o real: só quando cobre o valor. */
const reserveFrom = (balance: number) =>
  jest.fn(async ({ amount }: BalanceReservationRequest) => ({
    reserved: balance >= amount,
    balance,
  }));

/** Renovação e devolução simuladas, novas a cada teste. */
const reservationFns = () => ({
  renewBalanceReservation: jest.fn().mockResolvedValue(undefined),
  releaseBalanceReservation: jest.fn().mockResolvedValue(undefined),
});

describe('checkBalance — liberação explícita (ilimitado)', () => {
  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;
  const txData = { user: 'user-1', tokenType: 'prompt', amount: 100, model: 'gpt-4' };
  const resolution = (unlimited: boolean) => ({
    limitUsd: unlimited ? null : 0,
    unlimited,
    warnThresholdPct: 80,
    timezone: 'America/Sao_Paulo',
    source: unlimited ? 'user' : 'global',
  });

  it('lets an explicitly unlimited user spend despite a zeroed balance', async () => {
    /* O caminho fail-closed materializa `tokenCredits: 0` para quem não tem
     * política. Conceder `unlimited` depois disso não reescreve o saldo — o
     * `syncUserBudget` não grava nada para usuário liberado —, então o zero
     * velho continua no banco. Se o saldo julgar, a liberação não libera nada,
     * que é justamente para o que ela existe. */
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(0),
      getMultiplier: jest.fn().mockReturnValue(1),
      logViolation: jest.fn().mockResolvedValue(undefined),
      syncBudget: jest.fn().mockResolvedValue(resolution(true)),
    };

    const reservation = await checkBalance({ req, res, txData }, deps);

    /* Não reserva nada: quem não tem teto não segura crédito de ninguém. */
    expect(deps.reserveBalance).not.toHaveBeenCalled();
    await expect(reservation.release()).resolves.toBeUndefined();
    expect(deps.releaseBalanceReservation).not.toHaveBeenCalled();
  });

  it('still blocks a user without an unlimited grant when the balance is zeroed', async () => {
    /* Fronteira do curto-circuito: ele vale para liberação EXPLÍCITA, não para
     * qualquer resolução de orçamento. */
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(0),
      getMultiplier: jest.fn().mockReturnValue(1),
      logViolation: jest.fn().mockResolvedValue(undefined),
      syncBudget: jest.fn().mockResolvedValue(resolution(false)),
    };

    await expect(checkBalance({ req, res, txData }, deps)).rejects.toThrow();
  });

  it('informa a liberação sem teto à trava do agente', async () => {
    const onAllowed = jest.fn();
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(0),
      getMultiplier: jest.fn().mockReturnValue(1),
      logViolation: jest.fn().mockResolvedValue(undefined),
      syncBudget: jest.fn().mockResolvedValue(resolution(true)),
      onAllowed,
    };

    await checkBalance({ req, res, txData }, deps);

    expect(onAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ unlimited: true, balance: Number.POSITIVE_INFINITY }),
    );
  });
});

describe('checkBalance com orçamento', () => {
  it('sincroniza o orçamento ANTES de reservar', async () => {
    const order: string[] = [];
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      syncBudget: async () => {
        order.push('sync');
      },
      reserveBalance: async () => {
        order.push('reserve');
        return { reserved: true, balance: 10_000_000 };
      },
      getMultiplier: () => 1,
      logViolation: async () => undefined,
    };

    const reservation = await checkBalance(
      { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 10 } },
      deps,
    );
    await reservation.release();

    expect(order).toEqual(['sync', 'reserve']);
  });

  /* Se a reserva viesse antes do sync, o primeiro gasto do mês seria julgado pelo
   * saldo zerado do mês anterior e bloquearia o usuário indevidamente. */
  it('enxerga o saldo reposto pelo sync no mesmo request', async () => {
    let credits = 0;
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      syncBudget: async () => {
        credits = 25_000_000;
      },
      reserveBalance: async ({ amount }) => ({ reserved: credits >= amount, balance: credits }),
      getMultiplier: () => 1,
      logViolation: async () => undefined,
    };

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 10 } },
        deps,
      ),
    ).resolves.toEqual({ release: expect.any(Function) });
  });

  it('funciona sem syncBudget, preservando o comportamento antigo', async () => {
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(10_000_000),
      getMultiplier: () => 1,
      logViolation: async () => undefined,
    };

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 10 } },
        deps,
      ),
    ).resolves.toEqual({ release: expect.any(Function) });
  });

  /* Falha no sync não pode bloquear: se a política não pôde ser lida, o
   * usuário segue com o saldo que já tinha, em vez de ser barrado por um erro
   * de infraestrutura. */
  it('não bloqueia quando o sync falha', async () => {
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      syncBudget: async () => {
        throw new Error('mongo indisponível');
      },
      reserveBalance: reserveFrom(10_000_000),
      getMultiplier: () => 1,
      logViolation: async () => undefined,
    };

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 10 } },
        deps,
      ),
    ).resolves.toEqual({ release: expect.any(Function) });
  });
});

/**
 * O payload da violação é a ÚNICA coisa que o usuário final vê quando é
 * bloqueado. Estes testes fixam o contrato que o renderizador do chat lê.
 */
describe('checkBalance — payload da violação em modo orçamento', () => {
  const blockedDeps = (syncBudget?: () => Promise<unknown>, balance = 0): CheckBalanceDeps => ({
    ...(syncBudget ? { syncBudget: syncBudget as CheckBalanceDeps['syncBudget'] } : {}),
    ...reservationFns(),
    reserveBalance: reserveFrom(balance),
    getMultiplier: () => 1,
    logViolation: jest.fn().mockResolvedValue(undefined),
  });

  it('carrega teto em USD, data de renovação e o marcador budgetMode', async () => {
    const deps = blockedDeps(async () => ({
      limitUsd: 25,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'tenant' as const,
    }));

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 412 } },
        deps,
      ),
    ).rejects.toThrow();

    const payload = (deps.logViolation as jest.Mock).mock.calls[0][3];
    expect(payload).toMatchObject({
      budgetMode: true,
      periodLimitUsd: 25,
      timezone: 'America/Sao_Paulo',
    });
    expect(typeof payload.renewsAt).toBe('string');
    /** Renovação é sempre o 1º do mês seguinte, no fuso da política. */
    expect(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
      }).format(new Date(payload.renewsAt)),
    ).toBe('01');
  });

  /**
   * O percentual consumido é calculado no cliente a partir de `usedUsd`. Sem
   * este campo a mensagem não teria como dizer QUANTO foi gasto — e presumir
   * 100% seria falso, porque o bloqueio acontece quando o saldo não cobre o
   * custo estimado da mensagem, não só quando o teto zerou.
   */
  it('carrega o gasto do período em USD', async () => {
    /** Teto 25.000.000; sobraram 4.500.000 ⇒ US$ 20,50 gastos. */
    const deps = blockedDeps(
      async () => ({
        limitUsd: 25,
        warnThresholdPct: 80,
        timezone: 'America/Sao_Paulo',
        source: 'tenant' as const,
      }),
      4_500_000,
    );

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 9_000_000 } },
        deps,
      ),
    ).rejects.toThrow();

    const payload = (deps.logViolation as jest.Mock).mock.calls[0][3];
    expect(payload.usedUsd).toBeCloseTo(20.5, 6);
  });

  /** Saldo acima do teto (Balance legado) não pode virar gasto negativo. */
  it('nunca reporta gasto negativo', async () => {
    const deps = blockedDeps(
      async () => ({
        limitUsd: 10,
        warnThresholdPct: 80,
        timezone: 'America/Sao_Paulo',
        source: 'global' as const,
      }),
      30_000_000,
    );

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 90_000_000 } },
        deps,
      ),
    ).rejects.toThrow();

    expect((deps.logViolation as jest.Mock).mock.calls[0][3].usedUsd).toBe(0);
  });

  /**
   * Teto ZERO é modo orçamento: é a situação de quem ainda não recebeu verba.
   * Precisa do marcador — sem ele, essas pessoas caem na mensagem nativa
   * ("Insufficient Funds! Balance: 0"), que é exatamente o bug que estamos
   * corrigindo.
   */
  it('emite o marcador com teto zero — zero é um teto, não ausência de teto', async () => {
    const deps = blockedDeps(async () => ({
      limitUsd: 0,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'tenant' as const,
    }));

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 412 } },
        deps,
      ),
    ).rejects.toThrow();

    const payload = (deps.logViolation as jest.Mock).mock.calls[0][3];
    expect(payload.budgetMode).toBe(true);
    expect(payload.periodLimitUsd).toBe(0);
  });

  /**
   * `null` = sem teto em nenhum nível = ILIMITADO. Não é modo orçamento, e o
   * marcador NÃO pode aparecer: quem chegou aqui foi bloqueado pelo Balance
   * nativo do upstream e precisa continuar vendo a mensagem nativa.
   */
  it('NÃO emite o marcador quando o teto é null (ilimitado)', async () => {
    const deps = blockedDeps(async () => ({
      limitUsd: null,
      warnThresholdPct: 80,
      timezone: 'America/Sao_Paulo',
      source: 'none' as const,
    }));

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 412 } },
        deps,
      ),
    ).rejects.toThrow();

    const payload = (deps.logViolation as jest.Mock).mock.calls[0][3];
    expect(payload.budgetMode).toBeUndefined();
    expect(payload.periodLimitUsd).toBeUndefined();
    expect(payload).toMatchObject({ balance: 0, tokenCost: 412, promptTokens: 412 });
  });

  /** Deploy sem orçamento nenhum: payload idêntico ao de antes desta feature. */
  it('sem syncBudget, o payload permanece o do Balance nativo', async () => {
    const deps = blockedDeps();

    await expect(
      checkBalance(
        { req: {} as never, res: {} as never, txData: { user: 'u1', amount: 412 } },
        deps,
      ),
    ).rejects.toThrow();

    const payload = (deps.logViolation as jest.Mock).mock.calls[0][3];
    expect(payload.budgetMode).toBeUndefined();
    expect(Object.keys(payload).sort()).toEqual(
      ['balance', 'promptTokens', 'tokenCost', 'type'].sort(),
    );
  });
});

/**
 * Modelo sem preço confiável. `table-generic` conta como sem preço: é o modo de
 * falha do `claude-opus-5`, que casou a chave genérica `claude-` e foi cobrado
 * ~10× abaixo sem erro nenhum.
 */
describe('checkBalance — modelo sem preço (D6)', () => {
  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;
  const txData = { user: 'user-1', tokenType: 'prompt', amount: 100, model: 'tnb-claude-opus-6' };
  const budget = {
    limitUsd: 4,
    unlimited: false,
    warnThresholdPct: 80,
    timezone: 'America/Sao_Paulo',
    source: 'user',
  };

  const deps = (overrides: Partial<CheckBalanceDeps> = {}): CheckBalanceDeps => ({
    ...reservationFns(),
    reserveBalance: reserveFrom(1_000_000),
    getMultiplier: jest.fn().mockReturnValue(1),
    logViolation: jest.fn().mockResolvedValue(undefined),
    syncBudget: jest.fn().mockResolvedValue(budget),
    ...overrides,
  });

  beforeEach(() => {
    _resetUnpricedWarnings();
  });

  it.each(['table-generic', 'none'] as const)(
    'bloqueia %s com a política block, com erro próprio e sem violação',
    async (source) => {
      const d = deps({ getPriceSource: () => source, unpricedModelPolicy: 'block' });

      const error = await checkBalance({ req, res, txData }, d).catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      expect(JSON.parse((error as Error).message)).toEqual({ type: ErrorTypes.UNPRICED_MODEL });
      expect(d.logViolation).not.toHaveBeenCalled();
      /* A reserva que o saldo admitiu volta na hora: o envio não aconteceu. */
      const [{ reservationId, amount }] = (d.reserveBalance as jest.Mock).mock.calls[0];
      expect(d.releaseBalanceReservation).toHaveBeenCalledTimes(1);
      expect(d.releaseBalanceReservation).toHaveBeenCalledWith({
        user: 'user-1',
        reservationId,
        amount,
      });
    },
  );

  it.each(['billing', 'table-exact'] as const)('deixa passar %s', async (source) => {
    const d = deps({ getPriceSource: () => source, unpricedModelPolicy: 'block' });

    await expect(checkBalance({ req, res, txData }, d)).resolves.toEqual({
      release: expect.any(Function),
    });
    expect(d.releaseBalanceReservation).not.toHaveBeenCalled();
  });

  it('política warn (padrão) deixa passar e avisa uma vez por modelo', async () => {
    (logger.warn as jest.Mock).mockClear();
    const d = deps({ getPriceSource: () => 'table-generic' });

    await checkBalance({ req, res, txData }, d);
    await checkBalance({ req, res, txData }, d);

    const avisos = (logger.warn as jest.Mock).mock.calls.filter(([msg]) =>
      String(msg).includes('[PricingReview]'),
    );
    expect(avisos).toHaveLength(1);
    expect(avisos[0][0]).toContain('tnb-claude-opus-6');
  });

  it('usuário ilimitado não é barrado', async () => {
    const d = deps({
      getPriceSource: () => 'none',
      unpricedModelPolicy: 'block',
      syncBudget: jest.fn().mockResolvedValue({ ...budget, limitUsd: null, unlimited: true }),
    });

    await expect(checkBalance({ req, res, txData }, d)).resolves.toEqual({
      release: expect.any(Function),
    });
  });

  it('sem saldo, a mensagem continua sendo a do limite', async () => {
    const d = deps({
      getPriceSource: () => 'none',
      unpricedModelPolicy: 'block',
      reserveBalance: reserveFrom(0),
    });

    const error = await checkBalance({ req, res, txData }, d).catch((e: Error) => e);

    expect(JSON.parse((error as Error).message).type).toBe(ViolationTypes.TOKEN_BALANCE);
  });

  it('lê a política do ambiente; qualquer valor diferente de block é warn', () => {
    expect(getUnpricedModelPolicy('block')).toBe('block');
    expect(getUnpricedModelPolicy(' BLOCK ')).toBe('block');
    expect(getUnpricedModelPolicy('warn')).toBe('warn');
    expect(getUnpricedModelPolicy('bloquear')).toBe('warn');
    expect(getUnpricedModelPolicy(undefined)).toBe('warn');
  });
});

describe('checkBalance — onAllowed alimenta a trava do agente', () => {
  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;

  it('informa saldo e custo do prompt que liberaram a mensagem', async () => {
    const onAllowed = jest.fn();
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(5000),
      getMultiplier: jest.fn().mockReturnValue(5),
      logViolation: jest.fn(),
      onAllowed,
    };

    await checkBalance({ req, res, txData: { user: 'user-1', amount: 100 } }, deps);

    expect(onAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ balance: 5000, tokenCost: 500, promptTokens: 100 }),
    );
  });

  /* Pedidos simultâneos: a trava e o teto da resposta partem do que os outros
   * pedidos em andamento ainda não seguram, não do extrato inteiro. */
  it('o saldo informado é o disponível na admissão, já sem as reservas dos outros', async () => {
    const onAllowed = jest.fn();
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      /* Extrato de 5.000, com 2.000 reservados por outra aba. */
      reserveBalance: jest.fn().mockResolvedValue({ reserved: true, balance: 3000 }),
      getMultiplier: jest.fn().mockReturnValue(5),
      logViolation: jest.fn(),
      onAllowed,
    };

    await checkBalance({ req, res, txData: { user: 'user-1', amount: 100 } }, deps);

    expect(onAllowed).toHaveBeenCalledWith(expect.objectContaining({ balance: 3000 }));
  });

  it('não informa nada quando bloqueia', async () => {
    const onAllowed = jest.fn();
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(10),
      getMultiplier: jest.fn().mockReturnValue(5),
      logViolation: jest.fn(),
      onAllowed,
    };

    await expect(
      checkBalance({ req, res, txData: { user: 'user-1', amount: 100 } }, deps),
    ).rejects.toThrow();
    expect(onAllowed).not.toHaveBeenCalled();
  });

  it('se o onAllowed falha, a reserva é devolvida — quem recebe o erro não tem como', async () => {
    const deps: CheckBalanceDeps = {
      ...reservationFns(),
      reserveBalance: reserveFrom(5000),
      getMultiplier: jest.fn().mockReturnValue(5),
      logViolation: jest.fn(),
      onAllowed: () => {
        throw new Error('falha na trava');
      },
    };

    await expect(
      checkBalance({ req, res, txData: { user: 'user-1', amount: 100 } }, deps),
    ).rejects.toThrow('falha na trava');
    expect(deps.releaseBalanceReservation).toHaveBeenCalledTimes(1);
  });
});

/**
 * D7. O caso do pedido do dono: 10 centavos de saldo e um agente que faria 25
 * chamadas. Sem a trava, a pré-checagem só olha o prompt inicial e o run inteiro
 * passa; o piso em zero engole o resto.
 */
describe('checkBudgetRunGuard (D7)', () => {
  const guard = (over: Partial<BudgetRunGuard> = {}): BudgetRunGuard => ({
    startBalance: 100_000, // US$ 0,10
    promptCost: 30_000, // cada chamada reenvia ao menos US$ 0,03
    promptTokens: 6000,
    ...over,
  });

  it('para quando o prompt da próxima chamada não cabe no que resta', () => {
    const g = guard();

    /* 30k + 30k ≤ 100k; 60k + 30k ≤ 100k. */
    expect(checkBudgetRunGuard(g, { willContinue: true })).toEqual({
      stop: null,
      nextPromptCost: 30_000,
    });
    expect(checkBudgetRunGuard(g, { willContinue: true })).toEqual({
      stop: null,
      nextPromptCost: 30_000,
    });
    const { stop } = checkBudgetRunGuard(g, { willContinue: true }); // 90k + 30k > 100k

    expect(stop).not.toBeNull();
    expect(JSON.parse(stop as string)).toMatchObject({
      type: ViolationTypes.TOKEN_BALANCE,
      runStopped: true,
      modelCalls: 3,
      /* O saldo disponível no início, não um zero estimado. */
      balance: 100_000,
      tokenCost: 30_000,
    });
  });

  it('não corta a resposta final — ela já foi gerada e paga', () => {
    const g = guard({ startBalance: 30_000 });

    expect(checkBudgetRunGuard(g, { willContinue: false })).toEqual({ stop: null });
  });

  it('em modo orçamento, o uso informado é o do extrato, não "100%"', () => {
    const g = guard({
      startBalance: 3_000_000, // US$ 3 dos US$ 4 do teto ainda disponíveis
      promptCost: 1_600_000,
      budget: {
        limitUsd: 4,
        unlimited: false,
        warnThresholdPct: 80,
        timezone: 'America/Sao_Paulo',
        source: 'user',
      } as never,
    });

    /* 1,6 já gasto + 1,6 da próxima > 3: para logo na primeira. */
    const stop = JSON.parse(checkBudgetRunGuard(g, { willContinue: true }).stop as string);

    expect(stop).toMatchObject({ budgetMode: true, periodLimitUsd: 4, usedUsd: 1, modelCalls: 1 });
  });

  it('interruptor BUDGET_AGENT_RUN_GUARD: ligado por padrão, só `off` desliga', () => {
    expect(isAgentRunGuardEnabled(undefined)).toBe(true);
    expect(isAgentRunGuardEnabled('Off')).toBe(false);
    expect(isAgentRunGuardEnabled('desligado')).toBe(true);
  });

  it('sem trava, ou sem custo de prompt, não faz nada', () => {
    expect(checkBudgetRunGuard(undefined, { willContinue: true })).toEqual({ stop: null });
    expect(checkBudgetRunGuard(guard({ promptCost: 0 }), { willContinue: true })).toEqual({
      stop: null,
    });
  });

  it('ilimitado (saldo sem teto) nunca para', () => {
    expect(
      checkBudgetRunGuard(guard({ startBalance: Number.POSITIVE_INFINITY }), {
        willContinue: true,
      }),
    ).toEqual({ stop: null });
  });
});

/**
 * D13 dentro do agente: cada chamada paga o prompt (inicial + o que o run já
 * produziu) e a própria saída; a próxima só acontece se couber no que resta, e
 * com `max_tokens` limitado a isso.
 */
describe('checkBudgetRunGuard (D13)', () => {
  /* Opus: US$ 5/1M de entrada, US$ 25/1M de saída. Prompt inicial de 20k tokens. */
  const guard = (over: Partial<BudgetRunGuard> = {}): BudgetRunGuard => ({
    startBalance: 1_000_000, // US$ 1
    promptCost: 100_000,
    promptTokens: 20_000,
    promptRate: 5,
    completionRate: 25,
    minOutputTokens: 1000,
    modelMaxOutput: 64_000,
    ...over,
  });

  it('a próxima chamada vai limitada ao que resta do saldo', () => {
    const g = guard();

    /* Gasto: 100k + 2.000 × 25 = 150k. Próximo prompt: 100k + 2.000 × 5 = 110k.
     * Resta para a resposta: 1M − 150k − 110k = 740k → 29.600 tokens. */
    expect(checkBudgetRunGuard(g, { willContinue: true, outputTokens: 2000 })).toEqual({
      stop: null,
      nextPromptCost: 110_000,
      nextMaxTokens: 29_600,
      nextCapBudgetBound: true,
    });
  });

  it('os resultados de ferramenta que o run já produziu entram no prompt de cada chamada', () => {
    const g = guard();
    checkBudgetRunGuard(g, { willContinue: true, outputTokens: 2000, contextTokens: 0 });

    /* 2ª chamada reenviou a resposta 1 (2k) + um resultado de busca de 30k.
     * Gasto: 150k + (100k + 32k × 5 + 1k × 25) = 435k. Próximo prompt: 100k +
     * 33k × 5 = 265k. Resta: 300k → 12.000 tokens. */
    expect(
      checkBudgetRunGuard(g, { willContinue: true, outputTokens: 1000, contextTokens: 32_000 }),
    ).toEqual({
      stop: null,
      nextPromptCost: 265_000,
      nextMaxTokens: 12_000,
      nextCapBudgetBound: true,
    });

    /* 3ª: mais 20k de ferramenta. Gasto 812,5k; próximo prompt 367,5k > o resto. */
    const { stop } = checkBudgetRunGuard(g, {
      willContinue: true,
      outputTokens: 500,
      contextTokens: 53_000,
    });
    expect(JSON.parse(stop as string)).toMatchObject({ runStopped: true, modelCalls: 3 });
  });

  it('para quando o que resta paga o prompt da próxima, mas não a resposta mínima', () => {
    /* Gasto 100k; próximo prompt 100k; resta 20k < 1.000 × 25 = 25k. */
    const g = guard({ startBalance: 220_000 });

    const { stop } = checkBudgetRunGuard(g, { willContinue: true });

    expect(stop).not.toBeNull();
  });

  it('sem o máximo do modelo, a próxima chamada nunca passa do limite seguro', () => {
    const g = guard({ modelMaxOutput: undefined });

    /* O saldo pagaria 29.600; o limite é o valor seguro — não é corte pelo saldo. */
    expect(checkBudgetRunGuard(g, { willContinue: true, outputTokens: 2000 })).toEqual({
      stop: null,
      nextPromptCost: 110_000,
      nextMaxTokens: 16_384,
      nextCapBudgetBound: false,
    });
  });

  it('com o limite de resposta desligado (sem resposta mínima), só a trava age', () => {
    const g = guard({ minOutputTokens: undefined });

    expect(checkBudgetRunGuard(g, { willContinue: true, outputTokens: 2000 })).toEqual({
      stop: null,
      nextPromptCost: 110_000,
    });
  });
});

/**
 * O resultado da ferramenta só existe depois da decisão do fim da chamada que a
 * pediu — e a chamada seguinte o reenvia inteiro. A decisão é refeita com ele,
 * e com o saldo do extrato de agora (imagem debitada no meio do run).
 */
describe('checkBudgetAfterTools (D7 + D13)', () => {
  const guard = (over: Partial<BudgetRunGuard> = {}): BudgetRunGuard => ({
    startBalance: 1_000_000,
    promptCost: 100_000,
    promptTokens: 20_000,
    promptRate: 5,
    completionRate: 25,
    minOutputTokens: 1000,
    modelMaxOutput: 64_000,
    ...over,
  });
  /** 1ª chamada: 2.000 tokens de saída e pediu ferramenta — gasto 150k, próximo prompt 110k. */
  const depoisDaPrimeira = (over?: Partial<BudgetRunGuard>) => {
    const g = guard(over);
    const decisao = checkBudgetRunGuard(g, { willContinue: true, outputTokens: 2000 });
    return { g, nextPromptCost: decisao.nextPromptCost as number };
  };

  it('o resultado entra no prompt da chamada seguinte e reduz o teto dela', () => {
    const { g, nextPromptCost } = depoisDaPrimeira();

    /* Busca de 30k: próximo prompt 110k + 150k = 260k; resta 590k → 23.600. */
    expect(checkBudgetAfterTools(g, { nextPromptCost, resultTokens: 30_000 })).toEqual({
      stop: null,
      nextPromptCost: 260_000,
      nextMaxTokens: 23_600,
      nextCapBudgetBound: true,
    });
  });

  it('para quando a chamada seguinte, com o resultado, não cabe no que resta', () => {
    const { g, nextPromptCost } = depoisDaPrimeira();

    /* Busca de 150k tokens: próximo prompt 860k; resta −10k. */
    const { stop } = checkBudgetAfterTools(g, { nextPromptCost, resultTokens: 150_000 });

    expect(JSON.parse(stop as string)).toMatchObject({
      type: ViolationTypes.TOKEN_BALANCE,
      runStopped: true,
      modelCalls: 1,
      balance: 1_000_000,
    });
  });

  it('o saldo do extrato de agora vale quando é menor — imagem debitada no meio do run', () => {
    const { g, nextPromptCost } = depoisDaPrimeira();

    /* US$ 0,25 de imagem saiu do saldo: começa de 750k. Resta 340k → 13.600. */
    expect(
      checkBudgetAfterTools(g, { nextPromptCost, resultTokens: 30_000, currentBalance: 750_000 })
        .nextMaxTokens,
    ).toBe(13_600);
    /* Saldo maior (renovação no meio do run) não aumenta o que o início permitia. */
    expect(
      checkBudgetAfterTools(g, { nextPromptCost, resultTokens: 30_000, currentBalance: 5_000_000 })
        .nextMaxTokens,
    ).toBe(23_600);
  });

  it('sem trava, ou sem a decisão anterior, não faz nada', () => {
    expect(checkBudgetAfterTools(undefined, { nextPromptCost: 1, resultTokens: 1 })).toEqual({
      stop: null,
    });
    expect(checkBudgetAfterTools(guard(), { nextPromptCost: Number.NaN, resultTokens: 1 })).toEqual(
      { stop: null },
    );
  });
});

describe('checkBalance — reserva da resposta mínima (D13)', () => {
  const req = { user: { id: 'user-1' } } as ServerRequest;
  const res = {} as Response;
  /* 5 créditos por token de prompt, 25 por token de saída (Opus). */
  const rates = jest.fn(({ tokenType }: Record<string, unknown>) =>
    tokenType === 'completion' ? 25 : 5,
  );
  const deps = (balance: number, over: Partial<CheckBalanceDeps> = {}): CheckBalanceDeps => ({
    ...reservationFns(),
    reserveBalance: reserveFrom(balance),
    getMultiplier: rates,
    logViolation: jest.fn(),
    ...over,
  });
  const tx = (amount: number, minOutputTokens?: number, newChatPromptTokens?: number) => ({
    user: 'user-1',
    tokenType: 'prompt',
    model: 'tnb-claude-opus-5',
    amount,
    minOutputTokens,
    newChatPromptTokens,
  });

  it('saldo que paga o prompt mas não uma resposta mínima é barrado', async () => {
    /* Prompt: 100 × 5 = 500. Resposta mínima: 1.000 × 25 = 25.000. Saldo: 10.000. */
    await expect(checkBalance({ req, res, txData: tx(100, 1000) }, deps(10_000))).rejects.toThrow(
      'token_balance',
    );
    /* Sem a reserva (limite desligado), o mesmo envio passava. */
    await expect(checkBalance({ req, res, txData: tx(100) }, deps(10_000))).resolves.toEqual({
      release: expect.any(Function),
    });
  });

  it('saldo que paga prompt + resposta mínima passa', async () => {
    await expect(checkBalance({ req, res, txData: tx(100, 1000) }, deps(25_500))).resolves.toEqual({
      release: expect.any(Function),
    });
  });

  it('a reserva é o prompt MAIS a resposta mínima, e é ela que volta na devolução', async () => {
    const d = deps(1_000_000);

    const reservation = await checkBalance({ req, res, txData: tx(100, 1000) }, d);
    await reservation.release();

    expect((d.reserveBalance as jest.Mock).mock.calls[0][0].amount).toBe(25_500);
    expect(d.releaseBalanceReservation).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 25_500 }),
    );
  });

  it('conversa longa demais, mas a mesma mensagem num chat novo cabe: "abra um chat novo"', async () => {
    /* Com histórico: 5.000 × 5 = 25k + reserva 25k = 50k > 40k. A mensagem
     * sozinha: 300 × 5 + 25k = 26,5k ≤ 40k. */
    const d = deps(40_000);

    const error = await checkBalance({ req, res, txData: tx(5000, 1000, 300) }, d).catch((e) => e);

    expect(JSON.parse(error.message)).toMatchObject({ blockReason: 'conversation_too_long' });
    expect(d.logViolation).toHaveBeenCalledWith(
      req,
      res,
      ViolationTypes.TOKEN_BALANCE,
      expect.objectContaining({ blockReason: 'conversation_too_long' }),
      0,
    );
  });

  it('quando nem a mensagem sozinha cabe, é o bloqueio de limite comum', async () => {
    const error = await checkBalance({ req, res, txData: tx(5000, 1000, 300) }, deps(26_000)).catch(
      (e) => e,
    );

    expect(JSON.parse(error.message).blockReason).toBeUndefined();
  });

  it('num chat novo (sem histórico), nunca manda abrir outro chat novo', async () => {
    /* O prompt inteiro JÁ é a mensagem: sugerir chat novo levaria ao mesmo bloqueio. */
    const error = await checkBalance(
      { req, res, txData: tx(5000, 1000, 5000) },
      deps(40_000),
    ).catch((e) => e);

    expect(JSON.parse(error.message).blockReason).toBeUndefined();
  });

  it('sem o tamanho da mensagem, o bloqueio não sugere chat novo', async () => {
    const error = await checkBalance({ req, res, txData: tx(5000, 1000) }, deps(40_000)).catch(
      (e) => e,
    );

    expect(JSON.parse(error.message).blockReason).toBeUndefined();
  });

  it('o chat novo é estimado na faixa de preço do tamanho DELE', async () => {
    /* Acima de 200k tokens o prompt custa o dobro: a conversa longa paga a
     * faixa cara, a mensagem sozinha não. */
    const getMultiplier = jest.fn(({ tokenType, inputTokenCount }: Record<string, unknown>) => {
      const premium = (inputTokenCount as number) > 200_000 ? 2 : 1;
      return (tokenType === 'completion' ? 25 : 5) * premium;
    });
    /* Mensagem sozinha: 1.000 × 5 + 1.000 × 25 = 30k. Na faixa cara seria 60k. */
    const error = await checkBalance(
      { req, res, txData: tx(250_000, 1000, 1000) },
      deps(40_000, { getMultiplier }),
    ).catch((e) => e);

    expect(JSON.parse(error.message)).toMatchObject({ blockReason: 'conversation_too_long' });
  });

  it('onAllowed recebe as taxas de prompt e de saída do débito', async () => {
    const onAllowed = jest.fn();

    await checkBalance({ req, res, txData: tx(100, 1000) }, deps(1_000_000, { onAllowed }));

    expect(onAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ tokenCost: 500, promptRate: 5, completionRate: 25 }),
    );
  });

  it('as duas taxas saem da faixa de preço do tamanho do prompt, como no débito', async () => {
    const getMultiplier = jest.fn(() => 1);

    await checkBalance({ req, res, txData: tx(250_000, 1000) }, deps(1e9, { getMultiplier }));

    expect(getMultiplier).toHaveBeenCalledWith(
      expect.objectContaining({ tokenType: 'prompt', inputTokenCount: 250_000 }),
    );
    expect(getMultiplier).toHaveBeenCalledWith(
      expect.objectContaining({ tokenType: 'completion', inputTokenCount: 250_000 }),
    );
  });
});
