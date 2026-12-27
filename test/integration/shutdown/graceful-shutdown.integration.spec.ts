import type { AddressInfo } from 'node:net';

import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { NOTIFICATION_QUEUES, ORDER_ROUTING_KEYS, ORDERS_EXCHANGE } from '@/core/consts/messaging.consts';
import { Queue } from '@/domain/application/shared/gateways/queue';
import { DatabaseModule } from '@/infra/database/database.module';
import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';
import { ConsumedMessagesRepository } from '@/infra/messaging/consumed-messages/consumed-messages.repository';
import { MessagingModule } from '@/infra/messaging/messaging.module';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let requestStarted = false;

/** Request lenta que só usa o banco no final, já com o encerramento em curso. */
@Controller('slow')
class SlowController {
  constructor(private readonly drizzle: DrizzleService) {}

  @Get()
  async slow() {
    requestStarted = true;
    await pause(1_000);
    await this.drizzle.db.execute(sql`SELECT 1`);
    return { status: 'ok' };
  }
}

/** `app.close()` roda os mesmos hooks, na mesma ordem, que um SIGTERM. */
describe('Graceful shutdown (integration)', () => {
  it('só fecha o pool depois de terminar a request e a mensagem em andamento', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, MessagingModule],
      controllers: [SlowController],
    }).compile();
    const app: INestApplication = moduleRef.createNestApplication();
    await app.listen(0);
    const { port } = (app.getHttpServer() as { address(): AddressInfo }).address();

    const repository = moduleRef.get(ConsumedMessagesRepository);
    let messageStarted = false;
    // Segura o handler logo no início; `null` é o retorno real para uma mensagem nova, e as
    // gravações seguintes usam o banco de verdade.
    vi.spyOn(repository, 'findOne').mockImplementation(async () => {
      messageStarted = true;
      await pause(1_500);
      return null;
    });

    const messageId = `shutdown-${Date.now()}`;
    await moduleRef.get(Queue).publish(ORDERS_EXCHANGE, {
      messageId,
      routingKey: ORDER_ROUTING_KEYS.PLACED,
      payload: { orderId: 'order-1', customerId: 'customer-1' },
    });
    const response = fetch(`http://127.0.0.1:${port}/slow`);
    await vi.waitFor(() => expect(requestStarted && messageStarted).toBe(true), { timeout: 10_000 });

    await app.close();

    expect((await response).status).toBe(200);

    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const { rows } = await pool.query<{ processed_at: Date | null }>(
      'SELECT processed_at FROM consumed_messages WHERE queue_name = $1 AND message_id = $2',
      [NOTIFICATION_QUEUES.ORDER_PLACED, messageId],
    );
    await pool.end();

    expect(rows[0]?.processed_at).toBeTruthy();
  });
});
