import { eq, inArray } from 'drizzle-orm';
import { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';
import { DrizzleOrdersRepository } from '@/infra/database/drizzle/repositories/drizzle-orders.repository';
import { DrizzleOutboxEventsRepository } from '@/infra/database/drizzle/repositories/drizzle-outbox-events.repository';
import { outboxEvents } from '@/infra/database/drizzle/schemas/outbox-event.schema';
import { EnvService } from '@/infra/shared/env/env.service';

import { makeOrderFactory } from '../../factories/make-order';

/**
 * Nível 1 (ver `prds/testcontainers-integration-tests.md`): prova, contra
 * um Postgres real, o que nenhum fake em memória consegue simular — que
 * `SELECT ... FOR UPDATE SKIP LOCKED` realmente evita que duas chamadas
 * concorrentes a `claimPending` disputem a mesma linha.
 */
describe('DrizzleOutboxEventsRepository (integration)', () => {
  let drizzleService: DrizzleService;
  let ordersRepository: DrizzleOrdersRepository;
  let repository: DrizzleOutboxEventsRepository;

  beforeAll(async () => {
    const stubEnvService = {
      get: (key: keyof import('@/infra/shared/env/env.schema').Env) => process.env[key],
    } as unknown as EnvService;

    drizzleService = new DrizzleService(stubEnvService);
    await drizzleService.onModuleInit();
    ordersRepository = new DrizzleOrdersRepository(drizzleService);
    repository = new DrizzleOutboxEventsRepository(drizzleService);
  });

  async function seedPendingOutboxRows(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const order = makeOrderFactory();
      order.place();
      await ordersRepository.create(order);
    }
  }

  it('claimPending nunca retorna uma linha travada por outra transação em andamento (SKIP LOCKED real)', async () => {
    await seedPendingOutboxRows(10);

    // Trava manualmente 5 das 10 linhas pendentes numa transação própria,
    // SEM commitar ainda — simula uma outra instância do worker no meio de
    // um `claimPending`. Determinístico, ao contrário de duas chamadas via
    // `Promise.all`: na prática isso quase sempre serializa (a segunda
    // conexão do pool demora mais para abrir do que a primeira transação
    // inteira leva para rodar), então quando a segunda SELECT roda a
    // primeira já commitou e liberou o lock — não prova nem desprova nada.
    const lockPool = new Pool({ connectionString: process.env.DATABASE_URL });
    const lockClient = await lockPool.connect();

    try {
      await lockClient.query('BEGIN');

      const lockedResult = await lockClient.query(
        'SELECT id FROM outbox_events WHERE processed_at IS NULL ORDER BY created_at ASC LIMIT 5 FOR UPDATE SKIP LOCKED',
      );
      const lockedIds: string[] = lockedResult.rows.map((row: { id: string }) => row.id);

      expect(lockedIds).toHaveLength(5);

      // Com as 5 primeiras linhas travadas (transação ainda aberta),
      // pedir as 10 via `claimPending` só pode trazer as outras 5 — nunca
      // as que já estão travadas.
      const claimed = await repository.claimPending(10);
      const claimedIds = claimed.map((row) => row.id);

      expect(claimedIds).toHaveLength(5);
      expect(claimedIds.some((id) => lockedIds.includes(id))).toBe(false);
    } finally {
      await lockClient.query('ROLLBACK');
      lockClient.release();
      await lockPool.end();
    }
  });

  it('claimPending marca attempts/lastAttemptAt e markProcessed/recordFailure refletem no banco', async () => {
    await seedPendingOutboxRows(1);

    const [claimed] = await repository.claimPending(1);

    expect(claimed.attempts).toBe(1);
    expect(claimed.lastAttemptAt).not.toBeNull();

    await repository.markProcessed(claimed.id);

    const [processedRow] = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, claimed.id));

    expect(processedRow.processedAt).not.toBeNull();

    await seedPendingOutboxRows(1);
    const [secondClaimed] = await repository.claimPending(1);

    await repository.recordFailure(secondClaimed.id, 'broker indisponível');

    const [failedRow] = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, secondClaimed.id));

    expect(failedRow.lastError).toBe('broker indisponível');
    // `recordFailure` não marca `processedAt` — a linha continua pendente
    // para ser reivindicada de novo no próximo ciclo do dispatcher.
    expect(failedRow.processedAt).toBeNull();
  });

  it('claimPending não entrega de novo uma linha com reserva válida', async () => {
    await seedPendingOutboxRows(1);

    expect(await repository.claimPending(10)).toHaveLength(1);
    expect(await repository.claimPending(10)).toHaveLength(0);
  });

  it('claimPending nunca retorna uma linha já processada', async () => {
    await seedPendingOutboxRows(2);

    const [first] = await repository.claimPending(1);
    await repository.markProcessed(first.id);

    const remaining = await repository.claimPending(10);
    const remainingIds = remaining.map((row) => row.id);

    expect(remainingIds).not.toContain(first.id);

    const allRows = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.id, [first.id, ...remainingIds]));

    expect(allRows.find((row) => row.id === first.id)?.processedAt).not.toBeNull();
  });
});
