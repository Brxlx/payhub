import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';

import { ORDERS_EXCHANGE } from '@/core/consts/messaging.consts';
import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';
import { DrizzleOrdersRepository } from '@/infra/database/drizzle/repositories/drizzle-orders.repository';
import { orders } from '@/infra/database/drizzle/schemas/order.schema';
import { orderItems } from '@/infra/database/drizzle/schemas/order-item.schema';
import { outboxEvents } from '@/infra/database/drizzle/schemas/outbox-event.schema';
import { EnvService } from '@/infra/shared/env/env.service';

import { makeOrderFactory } from '../../factories/make-order';

/**
 * Nível 1 (ver `prds/testcontainers-integration-tests.md`): repositório
 * instanciado diretamente (sem bootar um módulo Nest), contra o Postgres
 * real subido pelo `globalSetup`. Prova o que nenhum fake em memória
 * consegue: que `create`/`update` gravam o agregado e seus eventos
 * pendentes (outbox) na MESMA transação de verdade.
 */
describe('DrizzleOrdersRepository (integration)', () => {
  let drizzleService: DrizzleService;
  let repository: DrizzleOrdersRepository;

  beforeAll(async () => {
    const stubEnvService = {
      get: (key: keyof import('@/infra/shared/env/env.schema').Env) => process.env[key],
    } as unknown as EnvService;

    drizzleService = new DrizzleService(stubEnvService);
    await drizzleService.onModuleInit();
    repository = new DrizzleOrdersRepository(drizzleService);
  });

  it('grava a order, os itens e o evento pendente na outbox ao criar um pedido confirmado', async () => {
    const order = makeOrderFactory();
    order.place();

    await repository.create(order);

    const [orderRow] = await drizzleService.db.select().from(orders).where(eq(orders.id, order.id.toValue()));
    const itemRows = await drizzleService.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id.toValue()));
    const outboxRows = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, order.id.toValue()));

    expect(orderRow).toBeDefined();
    expect(orderRow.status).toBe('PLACED');
    expect(itemRows).toHaveLength(order.items.length);
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0].exchange).toBe(ORDERS_EXCHANGE);
    expect(outboxRows[0].eventType).toBe('order.placed');
    expect(outboxRows[0].processedAt).toBeNull();
  });

  it('não grava nenhuma linha (order/itens/outbox) se a transação falhar', async () => {
    const order = makeOrderFactory();
    order.place();

    // Força a transação a falhar inserindo a mesma order duas vezes em
    // paralelo com o mesmo id — a segunda viola a PK e deve abortar
    // inteiramente a sua própria transação, sem deixar nenhuma linha órfã.
    await repository.create(order);

    await expect(repository.create(order)).rejects.toThrow();

    const outboxRows = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, order.id.toValue()));

    // Só a primeira chamada (bem-sucedida) deve ter gravado outbox — a
    // segunda, que falhou, não deve ter deixado uma segunda linha.
    expect(outboxRows).toHaveLength(1);
  });

  it('update grava o evento de cancelamento na outbox e substitui os itens', async () => {
    const order = makeOrderFactory();
    order.place();
    await repository.create(order);

    order.cancel();
    await repository.update(order);

    const [orderRow] = await drizzleService.db.select().from(orders).where(eq(orders.id, order.id.toValue()));
    const outboxRows = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, order.id.toValue()));

    expect(orderRow.status).toBe('CANCELLED');
    // Uma linha do `place()` (já processada pela suíte? não — outbox não é
    // marcada como processada por este teste) + uma do `cancel()`.
    expect(outboxRows).toHaveLength(2);
    expect(outboxRows.map((row) => row.eventType).sort()).toEqual(['order.cancelled', 'order.placed']);
  });
});
