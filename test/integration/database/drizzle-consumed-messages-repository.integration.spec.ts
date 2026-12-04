import { faker } from '@faker-js/faker/locale/pt_BR';
import { beforeAll, describe, expect, it } from 'vitest';

import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';
import { DrizzleConsumedMessagesRepository } from '@/infra/database/drizzle/repositories/drizzle-consumed-messages.repository';
import { EnvService } from '@/infra/shared/env/env.service';

/**
 * Nível 1 (ver `prds/testcontainers-integration-tests.md`): prova contra
 * um Postgres real que o upsert de `recordAttempt` incrementa `attempts`
 * no próprio banco (`onConflictDoUpdate` + `sql\`attempts + 1\``), em vez
 * de fazer "lê, soma em memória, escreve" — o que um fake em memória não
 * expõe, já que lá o incremento é só aritmética de JS.
 */
describe('DrizzleConsumedMessagesRepository (integration)', () => {
  let drizzleService: DrizzleService;
  let repository: DrizzleConsumedMessagesRepository;

  beforeAll(async () => {
    const stubEnvService = {
      get: (key: keyof import('@/infra/shared/env/env.schema').Env) => process.env[key],
    } as unknown as EnvService;

    drizzleService = new DrizzleService(stubEnvService);
    await drizzleService.onModuleInit();
    repository = new DrizzleConsumedMessagesRepository(drizzleService);
  });

  it('recordAttempt cria a linha na primeira tentativa e incrementa attempts a cada chamada seguinte', async () => {
    const queueName = 'notifications.order-placed';
    const messageId = faker.string.uuid();

    const first = await repository.recordAttempt(queueName, messageId);
    expect(first.attempts).toBe(1);
    expect(first.processedAt).toBeNull();

    const second = await repository.recordAttempt(queueName, messageId, 'falha transiente');
    expect(second.attempts).toBe(2);
    expect(second.lastError).toBe('falha transiente');

    const third = await repository.recordAttempt(queueName, messageId);
    expect(third.attempts).toBe(3);
    // Chamada sem erro limpa `lastError` da tentativa anterior.
    expect(third.lastError).toBeNull();
  });

  it('findOne retorna null para uma mensagem nunca registrada e a linha depois de recordAttempt', async () => {
    const queueName = 'notifications.order-placed';
    const messageId = faker.string.uuid();

    expect(await repository.findOne(queueName, messageId)).toBeNull();

    await repository.recordAttempt(queueName, messageId);

    const found = await repository.findOne(queueName, messageId);
    expect(found?.messageId).toBe(messageId);
  });

  it('markProcessed marca processedAt sem alterar attempts', async () => {
    const queueName = 'notifications.order-placed';
    const messageId = faker.string.uuid();

    await repository.recordAttempt(queueName, messageId);
    await repository.markProcessed(queueName, messageId);

    const row = await repository.findOne(queueName, messageId);

    expect(row?.processedAt).not.toBeNull();
    expect(row?.attempts).toBe(1);
  });

  it('a mesma messageId em filas diferentes é rastreada de forma independente (chave composta)', async () => {
    const messageId = faker.string.uuid();

    await repository.recordAttempt('notifications.order-placed', messageId);
    await repository.recordAttempt('outra-fila-qualquer', messageId);

    const first = await repository.findOne('notifications.order-placed', messageId);
    const second = await repository.findOne('outra-fila-qualquer', messageId);

    expect(first?.attempts).toBe(1);
    expect(second?.attempts).toBe(1);
  });
});
