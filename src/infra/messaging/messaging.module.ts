import { RabbitMQModule } from '@golevelup/nestjs-rabbitmq';
import { Module } from '@nestjs/common';

import {
  NOTIFICATION_QUEUES,
  ORDER_ROUTING_KEYS,
  ORDERS_DLQ,
  ORDERS_DLX,
  ORDERS_EXCHANGE,
} from '@/core/consts/messaging.consts';
import { Queue } from '@/domain/application/shared/gateways/queue';
import { DatabaseModule } from '@/infra/database/database.module';
import { DrizzleConsumedMessagesRepository } from '@/infra/database/drizzle/repositories/drizzle-consumed-messages.repository';
import { DrizzleOutboxEventsRepository } from '@/infra/database/drizzle/repositories/drizzle-outbox-events.repository';
import { EnvModule } from '@/infra/shared/env/env.module';
import { EnvService } from '@/infra/shared/env/env.service';

import { ConsumedMessagesRepository } from './consumed-messages/consumed-messages.repository';
import { OrderPlacedNotificationConsumer } from './consumers/order-placed-notification.consumer';
import { OutboxDispatcherService } from './outbox/outbox-dispatcher.service';
import { OutboxEventsRepository } from './outbox/outbox-events.repository';
import { RabbitMqQueueGateway } from './rabbitmq-queue.gateway';

/**
 * Wiring de infra de mensageria (README, seção 8;
 * `prds/outbox-and-order-placed-consumer.md`): topologia do broker +
 * providers do outbox dispatcher e do primeiro consumer real.
 *
 * Topologia declarada aqui (nunca criada on-the-fly por quem publica ou
 * consome — ver `RabbitMqQueueGateway.consume`, `createQueueIfNotExists: false`):
 * - `orders.events` (topic): exchange principal de domínio.
 * - `orders.events.dlx` (fanout): dead-letter exchange compartilhada por
 *   todas as filas de `orders.events` — qualquer fila com
 *   `deadLetterExchange: ORDERS_DLX` cai aqui ao esgotar
 *   `MAX_CONSUME_ATTEMPTS` (mensagem rejeitada via
 *   `QueueMessageRejectedError`).
 * - `notifications.order-placed`: primeira fila real, vinculada a
 *   `orders.events`/`order.placed`, com DLX configurado.
 * - `orders.events.dlq`: vinculada à DLX (routing key vazia — fanout
 *   ignora routing key).
 *
 * Nenhuma fila/exchange de retry com TTL é declarada: o atraso entre
 * tentativas é feito em processo pelo consumer (`CONSUME_QUEUE_TIMEOUT`),
 * não por uma fila intermediária — ver PRD, "Decisões técnicas", item 8.
 */
@Module({
  imports: [
    EnvModule,
    DatabaseModule,
    RabbitMQModule.forRootAsync({
      imports: [EnvModule],
      inject: [EnvService],
      useFactory: (envService: EnvService) => ({
        uri: envService.get('RABBITMQ_URL'),
        exchanges: [
          { name: ORDERS_EXCHANGE, type: 'topic' },
          { name: ORDERS_DLX, type: 'fanout' },
        ],
        queues: [
          {
            name: NOTIFICATION_QUEUES.ORDER_PLACED,
            exchange: ORDERS_EXCHANGE,
            routingKey: ORDER_ROUTING_KEYS.PLACED,
            options: { durable: true, deadLetterExchange: ORDERS_DLX },
          },
          {
            name: ORDERS_DLQ,
            exchange: ORDERS_DLX,
            routingKey: '',
            options: { durable: true },
          },
        ],
      }),
    }),
  ],
  providers: [
    { provide: Queue, useClass: RabbitMqQueueGateway },
    { provide: OutboxEventsRepository, useClass: DrizzleOutboxEventsRepository },
    { provide: ConsumedMessagesRepository, useClass: DrizzleConsumedMessagesRepository },
    OutboxDispatcherService,
    OrderPlacedNotificationConsumer,
  ],
  exports: [Queue],
})
export class MessagingModule {}
