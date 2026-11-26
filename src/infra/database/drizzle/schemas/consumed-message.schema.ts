import { integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Rastreia tentativas de consumo por `(queue_name, message_id)` — chave
 * composta porque o mesmo `messageId` (reutilizado da outbox) poderia, em
 * tese, ser consumido por mais de uma fila/consumer no futuro. Usada pelo
 * `OrderPlacedNotificationConsumer` (e qualquer consumer futuro) para:
 *
 * 1. Idempotência: se `processedAt` já está preenchido, a mensagem já foi
 *    processada com sucesso — handler retorna sem repetir o efeito
 *    colateral (at-least-once delivery).
 * 2. Retry com limite: `attempts` incrementa a cada tentativa; ao atingir
 *    `MAX_CONSUME_ATTEMPTS` (ver `@/core/consts/queue.consts`), a mensagem
 *    é rejeitada permanentemente (vai para a DLQ) em vez de requeued.
 *
 * Ver `prds/outbox-and-order-placed-consumer.md`.
 */
export const consumedMessages = pgTable(
  'consumed_messages',
  {
    queueName: text('queue_name').notNull(),
    messageId: text('message_id').notNull(),
    attempts: integer('attempts').notNull().default(0),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (table) => [primaryKey({ columns: [table.queueName, table.messageId] })],
);

export type ConsumedMessageRow = typeof consumedMessages.$inferSelect;
export type ConsumedMessageInsert = typeof consumedMessages.$inferInsert;
