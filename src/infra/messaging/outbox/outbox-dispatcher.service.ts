import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { OUTBOX_BATCH_SIZE, OUTBOX_POLL_INTERVAL_MS } from '@/core/consts/messaging.consts';
import { Queue } from '@/domain/application/shared/gateways/queue';
import { prefixedLogger } from '@/infra/helpers/prefixed-logger';
import { EnvService } from '@/infra/shared/env/env.service';

import { OutboxEventsRepository } from './outbox-events.repository';

/**
 * Worker que publica no broker o que `DrizzleOrdersRepository` gravou em
 * `outbox_events` (Transactional Outbox — README seção 8.3). Roda
 * inteiramente fora do caminho da request HTTP: nenhum use case ou
 * controller espera por isto — é só um polling loop em background. Ver
 * `prds/outbox-and-order-placed-consumer.md`, "Decisões técnicas", item 6.
 *
 * `setInterval` simples (sem `@nestjs/schedule`): decisão deliberada do
 * PRD — não há necessidade hoje de cron expressions, múltiplos jobs
 * nomeados, ou lock distribuído entre réplicas; um loop com guard contra
 * sobreposição já resolve o problema.
 */
@Injectable()
export class OutboxDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: ReturnType<typeof prefixedLogger>;
  private intervalHandle: ReturnType<typeof setInterval> | undefined;
  private isRunning = false;

  constructor(
    private readonly outboxEventsRepository: OutboxEventsRepository,
    private readonly queue: Queue,
    envService: EnvService,
  ) {
    this.logger = prefixedLogger(envService.get('NODE_ENV'), OutboxDispatcherService.name);
  }

  onModuleInit(): void {
    this.intervalHandle = setInterval(() => void this.run(), OUTBOX_POLL_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
    }
  }

  /**
   * Um ciclo de dispatch: reivindica até `OUTBOX_BATCH_SIZE` linhas
   * pendentes e publica cada uma, em sequência (nunca `Promise.all` —
   * mesma razão de `publishDomainEvents` original: preserva a ordem
   * causal em que os eventos foram gravados). Uma falha em UMA linha
   * nunca aborta o lote nem propaga para fora de `run()`: a linha fica
   * pendente (via `recordFailure`) para ser tentada de novo no próximo
   * ciclo, as demais seguem normalmente.
   *
   * `isRunning` evita que um ciclo lento (ex.: broker lento) se sobreponha
   * ao próximo tick do `setInterval`.
   */
  async run(): Promise<void> {
    if (this.isRunning) return;

    this.isRunning = true;

    try {
      const pending = await this.outboxEventsRepository.claimPending(OUTBOX_BATCH_SIZE);

      for (const row of pending) {
        try {
          await this.queue.publish(row.exchange, {
            messageId: row.id,
            routingKey: row.eventType,
            payload: row.payload as Record<string, unknown>,
          });

          await this.outboxEventsRepository.markProcessed(row.id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);

          this.logger.error(`Failed to publish outbox event "${row.id}" (${row.eventType}): ${message}`);

          await this.outboxEventsRepository.recordFailure(row.id, message);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      this.logger.error(`Outbox dispatch cycle failed: ${message}`);
    } finally {
      this.isRunning = false;
    }
  }
}
