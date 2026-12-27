import { OutboxEventRow } from '@/infra/database/drizzle/schemas/outbox-event.schema';

/**
 * Seam de infra (não domain port — a outbox é puramente um detalhe de
 * como `Queue.publish` é desacoplado da request HTTP, não um conceito de
 * domínio) usado por `OutboxDispatcherService`.
 *
 * `claimPending` já marca as linhas retornadas como "em processamento"
 * (incrementa `attempts`/`lastAttemptAt`) ANTES de devolvê-las, numa
 * única transação curta com `SELECT ... FOR UPDATE SKIP LOCKED` — ver
 * `DrizzleOutboxEventsRepository`. Isso evita manter uma transação aberta
 * durante a publicação no broker (I/O de rede): a transação de claim
 * fecha imediatamente, e só depois o dispatcher publica cada linha e
 * chama `markProcessed`/`recordFailure` (updates pontuais, fora de
 * qualquer transação longa).
 */
export abstract class OutboxEventsRepository {
  abstract claimPending(batchSize: number): Promise<OutboxEventRow[]>;
  abstract markProcessed(id: string): Promise<void>;
  abstract recordFailure(id: string, error: string): Promise<void>;
  /** Devolve linhas reivindicadas e não publicadas (encerramento). */
  abstract release(ids: string[]): Promise<void>;
}
