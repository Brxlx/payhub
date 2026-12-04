import { faker } from '@faker-js/faker/locale/pt_BR';
import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { Test, TestingModule } from '@nestjs/testing';
import type { GetMessage } from 'amqplib';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  NOTIFICATION_QUEUES,
  ORDER_ROUTING_KEYS,
  ORDERS_DLQ,
  ORDERS_EXCHANGE,
} from '@/core/consts/messaging.consts';
import { MAX_CONSUME_ATTEMPTS } from '@/core/consts/queue.consts';
import { OrdersRepository } from '@/domain/application/Order/repositories/orders.repository';
import { DatabaseModule } from '@/infra/database/database.module';
import { DrizzleService } from '@/infra/database/drizzle/drizzle.service';
import { outboxEvents } from '@/infra/database/drizzle/schemas/outbox-event.schema';
import { ConsumedMessagesRepository } from '@/infra/messaging/consumed-messages/consumed-messages.repository';
import { OrderPlacedNotificationConsumer } from '@/infra/messaging/consumers/order-placed-notification.consumer';
import { MessagingModule } from '@/infra/messaging/messaging.module';
import { OutboxDispatcherService } from '@/infra/messaging/outbox/outbox-dispatcher.service';

import { makeOrderFactory } from '../../factories/make-order';

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 10_000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error('waitFor: condição não satisfeita dentro do tempo limite');
}

/**
 * Faz polling em `queue` via `basic.get` (não um consumer registrado)
 * procurando por uma mensagem com `messageId` igual a `expectedMessageId`.
 * `noAck: true` descarta a mensagem da fila ao lê-la — correto aqui, já
 * que o objetivo é só confirmar que ela chegou à DLQ, não reprocessá-la.
 */
async function waitForDlqMessage(
  amqpConnection: AmqpConnection,
  queue: string,
  expectedMessageId: string,
  timeoutMs = 10_000,
): Promise<GetMessage | false> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const message = await amqpConnection.channel.get(queue, { noAck: true });

    if (message && message.properties.messageId === expectedMessageId) {
      return message;
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return false;
}

/**
 * Nível 2 (ver `prds/testcontainers-integration-tests.md`): bootando
 * `DatabaseModule` + `MessagingModule` de verdade via
 * `Test.createTestingModule(...).compile()` + `.init()`, contra o
 * RabbitMQ real do `globalSetup` — único jeito de provar que a topologia
 * declarada em `MessagingModule` (exchange/filas/DLX) é aceita pelo
 * broker e que o mecanismo de ack/nack (`RabbitMqQueueGateway.consume`)
 * funciona fim a fim.
 */
describe('Order placed — round-trip de mensageria (integration)', () => {
  let moduleRef: TestingModule;
  let ordersRepository: OrdersRepository;
  let outboxDispatcherService: OutboxDispatcherService;
  let consumedMessagesRepository: ConsumedMessagesRepository;
  let orderPlacedConsumer: OrderPlacedNotificationConsumer;
  let amqpConnection: AmqpConnection;
  let drizzleService: DrizzleService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, MessagingModule],
    }).compile();

    await moduleRef.init();

    ordersRepository = moduleRef.get(OrdersRepository);
    outboxDispatcherService = moduleRef.get(OutboxDispatcherService);
    consumedMessagesRepository = moduleRef.get(ConsumedMessagesRepository);
    orderPlacedConsumer = moduleRef.get(OrderPlacedNotificationConsumer);
    amqpConnection = moduleRef.get(AmqpConnection);
    drizzleService = moduleRef.get(DrizzleService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    // Defensivo: se `beforeAll` falhar antes de atribuir `moduleRef` (ex.:
    // erro de validação de env), `afterAll` ainda roda — sem este guard,
    // `moduleRef.close()` mascararia o erro real com um `TypeError`.
    await moduleRef?.close();
  });

  /**
   * O `messageId` de uma mensagem publicada via outbox é o id da LINHA da
   * outbox (`OutboxEventMapper` gera um id novo; o dispatcher publica
   * `messageId: row.id`) — NÃO o id do pedido. `consumed_messages` é
   * indexada por esse id, então o teste precisa lê-lo da outbox.
   */
  async function getOutboxMessageId(orderId: string): Promise<string> {
    const [row] = await drizzleService.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, orderId));

    return row.id;
  }

  it('cria pedido, outbox dispatcher publica, consumer processa e marca consumed_messages', async () => {
    const notifySpy = vi.spyOn(orderPlacedConsumer as any, 'notify');

    const order = makeOrderFactory();
    order.place();
    await ordersRepository.create(order);

    const messageId = await getOutboxMessageId(order.id.toValue());

    await outboxDispatcherService.run();

    await waitFor(async () => {
      const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);
      return Boolean(row?.processedAt);
    });

    expect(notifySpy).toHaveBeenCalledTimes(1);
    const [calledMessage] = notifySpy.mock.calls[0] as [{ payload: Record<string, unknown> }];
    expect(calledMessage.payload.orderId).toBe(order.id.toValue());

    // Lado do dispatcher: a linha da outbox também deve ter sido marcada
    // como processada (`markProcessed`) após a publicação.
    await waitFor(async () => {
      const [outboxRow] = await drizzleService.db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, messageId));
      return Boolean(outboxRow?.processedAt);
    });
  });

  it('reentrega da mesma mensagem (mesmo messageId) não duplica o efeito nem reconta a tentativa', async () => {
    const notifySpy = vi.spyOn(orderPlacedConsumer as any, 'notify');

    const order = makeOrderFactory();
    order.place();
    await ordersRepository.create(order);

    const messageId = await getOutboxMessageId(order.id.toValue());

    await outboxDispatcherService.run();

    await waitFor(async () => {
      const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);
      return Boolean(row?.processedAt);
    });

    // Reentrega manual: simula o at-least-once delivery do RabbitMQ
    // publicando de novo com o MESMO messageId (reaproveitado do id da
    // outbox event — ver `OutboxEventMapper`).
    await amqpConnection.publish(
      ORDERS_EXCHANGE,
      ORDER_ROUTING_KEYS.PLACED,
      { orderId: order.id.toValue(), customerId: order.customerId.toValue() },
      { messageId, persistent: true },
    );

    // Não há um estado novo pra fazer polling (o objetivo é provar que
    // NADA muda) — uma espera fixa, maior que o tempo normal de entrega +
    // handler, é o jeito direto de dar chance à reentrega de acontecer
    // antes de verificar que ela foi ignorada. 3s de margem (em vez de
    // 1.5s): aqui o risco corre na direção oposta de um timeout — uma
    // margem curta demais deixaria passar uma duplicação real que só
    // aconteceria um pouco mais tarde.
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(row?.attempts).toBe(1);
  });

  it('esgotar MAX_CONSUME_ATTEMPTS rejeita a mensagem permanentemente e ela vai para a DLQ', async () => {
    const messageId = faker.string.uuid();
    const notifySpy = vi.spyOn(orderPlacedConsumer as any, 'notify').mockImplementation(() => {
      throw new Error('falha simulada');
    });

    await amqpConnection.publish(
      ORDERS_EXCHANGE,
      ORDER_ROUTING_KEYS.PLACED,
      { orderId: faker.string.uuid(), customerId: faker.string.uuid() },
      { messageId, persistent: true },
    );

    await waitFor(
      async () => {
        const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);
        return (row?.attempts ?? 0) >= MAX_CONSUME_ATTEMPTS;
      },
      { timeoutMs: 15_000 },
    );

    const dlqMessage = await waitForDlqMessage(amqpConnection, ORDERS_DLQ, messageId);

    expect(dlqMessage).not.toBe(false);
    expect(notifySpy).toHaveBeenCalledTimes(MAX_CONSUME_ATTEMPTS);

    const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);
    expect(row?.processedAt).toBeNull();
  }, 20_000);

  it('falha transiente seguida de sucesso: attempts reflete as tentativas e nunca cai na DLQ', async () => {
    const messageId = faker.string.uuid();
    let callCount = 0;

    const notifySpy = vi.spyOn(orderPlacedConsumer as any, 'notify').mockImplementation(() => {
      callCount += 1;
      if (callCount < 2) {
        throw new Error('falha transiente simulada');
      }
    });

    await amqpConnection.publish(
      ORDERS_EXCHANGE,
      ORDER_ROUTING_KEYS.PLACED,
      { orderId: faker.string.uuid(), customerId: faker.string.uuid() },
      { messageId, persistent: true },
    );

    await waitFor(
      async () => {
        const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);
        return Boolean(row?.processedAt);
      },
      { timeoutMs: 10_000 },
    );

    const row = await consumedMessagesRepository.findOne(NOTIFICATION_QUEUES.ORDER_PLACED, messageId);

    expect(row?.attempts).toBe(2);
    expect(notifySpy).toHaveBeenCalledTimes(2);

    const dlqMessage = await waitForDlqMessage(amqpConnection, ORDERS_DLQ, messageId, 1_500);
    expect(dlqMessage).toBe(false);
  }, 15_000);
});
