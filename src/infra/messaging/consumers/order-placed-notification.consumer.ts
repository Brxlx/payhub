import { Injectable, OnModuleInit } from '@nestjs/common';

import { NOTIFICATION_QUEUES } from '@/core/consts/messaging.consts';
import { CONSUME_QUEUE_TIMEOUT, MAX_CONSUME_ATTEMPTS } from '@/core/consts/queue.consts';
import { QueueMessageRejectedError } from '@/domain/application/shared/errors/queue-message-rejected.error';
import { Queue, QueueMessage } from '@/domain/application/shared/gateways/queue';
import { prefixedLogger } from '@/infra/helpers/prefixed-logger';
import { ConsumedMessagesRepository } from '@/infra/messaging/consumed-messages/consumed-messages.repository';
import { EnvService } from '@/infra/shared/env/env.service';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Primeiro consumer real do projeto (`notifications.order-placed`, ver
 * `prds/outbox-and-order-placed-consumer.md`). Deliberadamente um stub de
 * infra: não existe ainda um bounded context de Notifications — o "efeito
 * colateral" aqui é só um log. O que importa validar é o mecanismo
 * (idempotência + retry com limite + rejeição permanente), não a ação de
 * negócio em si.
 *
 * Fluxo de `handle`:
 * 1. Idempotência: se a mensagem já foi processada (`processedAt` setado),
 *    retorna sem repetir o efeito colateral — at-least-once delivery do
 *    RabbitMQ pode entregar a mesma mensagem mais de uma vez.
 * 2. Executa a ação (hoje: só um log), capturando um eventual erro sem
 *    relançar ainda.
 * 3. Registra a tentativa UMA ÚNICA VEZ (`recordAttempt`, upsert atômico
 *    que incrementa `attempts` e, se houve erro, grava `lastError`) —
 *    isso garante que o registro em `consumed_messages` sempre existe ao
 *    final, inclusive quando a primeira tentativa já teve sucesso, sem
 *    contar a mesma entrega duas vezes.
 * 4. Sem erro: marca `processedAt` e retorna.
 * 5. Com erro:
 *    - `attempts < MAX_CONSUME_ATTEMPTS`: espera `CONSUME_QUEUE_TIMEOUT` e
 *      relança o erro original — `RabbitMqQueueGateway.consume` traduz
 *      isso em nack COM requeue.
 *    - `attempts >= MAX_CONSUME_ATTEMPTS`: lança `QueueMessageRejectedError`
 *      (sem delay) — nack SEM requeue, mensagem vai para a DLQ.
 */
@Injectable()
export class OrderPlacedNotificationConsumer implements OnModuleInit {
  private readonly logger: ReturnType<typeof prefixedLogger>;

  constructor(
    private readonly queue: Queue,
    private readonly consumedMessagesRepository: ConsumedMessagesRepository,
    envService: EnvService,
  ) {
    this.logger = prefixedLogger(envService.get('NODE_ENV'), OrderPlacedNotificationConsumer.name);
  }

  async onModuleInit(): Promise<void> {
    await this.queue.consume(NOTIFICATION_QUEUES.ORDER_PLACED, (message) => this.handle(message));
  }

  async handle(message: QueueMessage): Promise<void> {
    const queueName = NOTIFICATION_QUEUES.ORDER_PLACED;
    const { messageId } = message;

    const existing = await this.consumedMessagesRepository.findOne(queueName, messageId);

    if (existing?.processedAt) {
      // Já processada — entrega duplicada (at-least-once). No-op idempotente.
      return;
    }

    // Uma única chamada a `recordAttempt` por entrega, feita DEPOIS de
    // tentar a ação (nunca antes + de novo depois): isso garante que o
    // registro em `consumed_messages` sempre existe ao final — inclusive
    // quando a primeira tentativa já teve sucesso — sem contar a mesma
    // tentativa duas vezes.
    let caughtError: Error | undefined;

    try {
      this.notify(message);
    } catch (error) {
      caughtError = this.toError(error);
    }

    const errorMessage = caughtError?.message;

    const record = await this.consumedMessagesRepository.recordAttempt(queueName, messageId, errorMessage);

    if (!caughtError) {
      await this.consumedMessagesRepository.markProcessed(queueName, messageId);
      return;
    }

    if (record.attempts < MAX_CONSUME_ATTEMPTS) {
      await delay(CONSUME_QUEUE_TIMEOUT);
      throw caughtError;
    }

    throw new QueueMessageRejectedError(
      `Giving up on message "${messageId}" after ${record.attempts} attempts: ${errorMessage}`,
    );
  }

  /** Normaliza o que foi lançado, preservando a instância quando já é um `Error`. */
  private toError(error: unknown): Error {
    if (error instanceof Error) return error;

    return new Error(typeof error === 'string' ? error : JSON.stringify(error), { cause: error });
  }

  /**
   * Stub da ação de notificação (ver JSDoc da classe). Só loga — sem
   * efeito colateral real para simular falha em specs.
   */
  private notify(message: QueueMessage): void {
    this.logger.log(
      `Order placed notification — orderId: ${String(message.payload.orderId)}, customerId: ${String(
        message.payload.customerId,
      )}`,
    );
  }
}
