import { OUTBOX_CLAIM_LEASE_MS } from '@/core/consts/messaging.consts';
import { OutboxEventInsert, OutboxEventRow } from '@/infra/database/drizzle/schemas/outbox-event.schema';
import { OutboxEventsRepository } from '@/infra/messaging/outbox/outbox-events.repository';

/**
 * Double em memória de `OutboxEventsRepository`, para specs de
 * `OutboxDispatcherService` sem precisar de um banco real. `seed` ajuda a
 * popular linhas pendentes num formato próximo ao que
 * `OutboxEventMapper.toPersistence` produziria.
 */
export class FakeOutboxEventsRepository implements OutboxEventsRepository {
  public items: OutboxEventRow[] = [];

  seed(rows: OutboxEventInsert[]): void {
    for (const row of rows) {
      this.items.push({
        aggregateType: row.aggregateType,
        aggregateId: row.aggregateId,
        eventType: row.eventType,
        exchange: row.exchange,
        payload: row.payload,
        id: row.id,
        createdAt: row.createdAt ?? new Date(),
        processedAt: row.processedAt ?? null,
        attempts: row.attempts ?? 0,
        lastAttemptAt: row.lastAttemptAt ?? null,
        lastError: row.lastError ?? null,
      });
    }
  }

  claimPending(batchSize: number): Promise<OutboxEventRow[]> {
    const pending = this.items
      .filter(
        (row) =>
          !row.processedAt &&
          (!row.lastAttemptAt || row.lastAttemptAt.getTime() < Date.now() - OUTBOX_CLAIM_LEASE_MS),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, batchSize);

    const now = new Date();

    for (const row of pending) {
      row.attempts += 1;
      row.lastAttemptAt = now;
    }

    return Promise.resolve(pending);
  }

  markProcessed(id: string): Promise<void> {
    const row = this.items.find((item) => item.id === id);
    if (row) row.processedAt = new Date();

    return Promise.resolve();
  }

  recordFailure(id: string, error: string): Promise<void> {
    const row = this.items.find((item) => item.id === id);
    if (row) {
      row.lastError = error;
      row.lastAttemptAt = null;
    }

    return Promise.resolve();
  }

  release(ids: string[]): Promise<void> {
    for (const row of this.items.filter((item) => ids.includes(item.id))) {
      row.attempts -= 1;
      row.lastAttemptAt = null;
    }

    return Promise.resolve();
  }

  reset(): void {
    this.items = [];
  }
}
