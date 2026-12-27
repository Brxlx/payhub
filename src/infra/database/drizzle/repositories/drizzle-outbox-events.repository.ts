import { Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { OUTBOX_CLAIM_LEASE_MS } from '@/core/consts/messaging.consts';
import { OutboxEventsRepository } from '@/infra/messaging/outbox/outbox-events.repository';

import { DrizzleService } from '../drizzle.service';
import { OutboxEventRow, outboxEvents } from '../schemas/outbox-event.schema';

@Injectable()
export class DrizzleOutboxEventsRepository implements OutboxEventsRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  /**
   * `SELECT ... FOR UPDATE SKIP LOCKED` garante que, se mais de uma
   * instância do worker rodar ao mesmo tempo (ver "Em aberto" do PRD —
   * escalonamento horizontal não é o foco deste PRD, mas isto evita que
   * duas instâncias publiquem a mesma linha em paralelo), cada uma pega
   * linhas diferentes em vez de disputar as mesmas. A transação em si é
   * curta: só reivindica (marca `attempts`/`lastAttemptAt`) e fecha antes
   * de qualquer publicação no broker acontecer — ver JSDoc do port.
   *
   * Usa `transactionQuiet` (não `transaction`): isto roda a cada tick do
   * `OutboxDispatcherService` (por padrão, a cada 1s —
   * `OUTBOX_POLL_INTERVAL_MS`), e o caso comum é não haver nenhuma linha
   * pendente — logar essa query de rotina no `DrizzleService` a cada
   * segundo é ruído puro, não sinal (ver JSDoc de `DrizzleService.quietDb`).
   */
  async claimPending(batchSize: number): Promise<OutboxEventRow[]> {
    return this.drizzle.transactionQuiet(async (tx) => {
      // O lock do SKIP LOCKED acaba no commit; o prazo em `lastAttemptAt` é o
      // que impede outra réplica de pegar a linha durante a publicação.
      const leaseExpiredBefore = new Date(Date.now() - OUTBOX_CLAIM_LEASE_MS);

      const rows = await tx
        .select()
        .from(outboxEvents)
        .where(
          and(
            isNull(outboxEvents.processedAt),
            or(isNull(outboxEvents.lastAttemptAt), lt(outboxEvents.lastAttemptAt, leaseExpiredBefore)),
          ),
        )
        .orderBy(asc(outboxEvents.createdAt))
        .limit(batchSize)
        .for('update', { skipLocked: true });

      if (rows.length === 0) {
        return [];
      }

      const ids = rows.map((row) => row.id);
      const now = new Date();

      // `sql\`${outboxEvents.attempts} + 1\`` incrementa CADA linha a
      // partir do próprio valor atual dela (nunca copia o valor de uma
      // linha para as outras) — importante porque linhas do lote podem ter
      // históricos de tentativas diferentes entre si.
      await tx
        .update(outboxEvents)
        .set({ attempts: sql`${outboxEvents.attempts} + 1`, lastAttemptAt: now })
        .where(inArray(outboxEvents.id, ids));

      // `attempts` já reflete a tentativa que o dispatcher está prestes a
      // fazer (coerente com `recordAttempt` de `ConsumedMessagesRepository`,
      // do lado do consumer).
      return rows.map((row) => ({ ...row, attempts: row.attempts + 1, lastAttemptAt: now }));
    });
  }

  async markProcessed(id: string): Promise<void> {
    await this.drizzle.db
      .update(outboxEvents)
      .set({ processedAt: new Date() })
      .where(eq(outboxEvents.id, id));
  }

  async recordFailure(id: string, error: string): Promise<void> {
    // Libera a reserva para a nova tentativa acontecer já no próximo ciclo.
    await this.drizzle.db
      .update(outboxEvents)
      .set({ lastError: error, lastAttemptAt: null })
      .where(eq(outboxEvents.id, id));
  }

  async release(ids: string[]): Promise<void> {
    await this.drizzle.db
      .update(outboxEvents)
      .set({ attempts: sql`${outboxEvents.attempts} - 1`, lastAttemptAt: null })
      .where(inArray(outboxEvents.id, ids));
  }
}
