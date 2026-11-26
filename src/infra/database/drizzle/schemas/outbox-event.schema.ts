import { integer, jsonb, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core';

/**
 * Transactional Outbox (README, seção 8.3): toda vez que um agregado
 * marca domain events, o repositório grava essas linhas NA MESMA
 * transação da escrita do agregado (ver `DrizzleOrdersRepository`). A
 * publicação de fato no broker é responsabilidade de um worker separado
 * (`OutboxDispatcherService`), fora do caminho da request HTTP — ver
 * `prds/outbox-and-order-placed-consumer.md`.
 */
export const outboxEvents = pgTable('outbox_events', {
  // Reutilizado como `messageId` do AMQP (idempotência fim a fim).
  id: text('id').primaryKey(),
  aggregateType: varchar('aggregate_type', { length: 100 }).notNull(),
  aggregateId: text('aggregate_id').notNull(),
  eventType: varchar('event_type', { length: 100 }).notNull(),
  exchange: varchar('exchange', { length: 100 }).notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
});

export type OutboxEventRow = typeof outboxEvents.$inferSelect;
export type OutboxEventInsert = typeof outboxEvents.$inferInsert;
