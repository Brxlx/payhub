import { AmqpConnection, Nack } from '@golevelup/nestjs-rabbitmq';
import { BeforeApplicationShutdown, Injectable } from '@nestjs/common';

import { QueueErrorMessagesConsts } from '@/core/consts/queue.consts';
import { QueueError } from '@/domain/application/shared/errors/queue.error';
import { QueueMessageRejectedError } from '@/domain/application/shared/errors/queue-message-rejected.error';
import { Queue, QueueMessage, QueueMessageHandler } from '@/domain/application/shared/gateways/queue';

/**
 * Implementação real de `Queue` sobre RabbitMQ, via
 * `@golevelup/nestjs-rabbitmq` (README, seção 8). Adapter: só este
 * arquivo conhece `AmqpConnection`/`amqplib` — o domínio continua
 * enxergando apenas o port `Queue`.
 *
 * Gestão de conexão/lifecycle (reconexão, etc.) é responsabilidade do
 * `RabbitMQModule` (ver `@/infra/messaging/messaging.module`), não desta
 * classe — ela só publica/consome através da conexão já gerenciada.
 */
@Injectable()
export class RabbitMqQueueGateway implements Queue, BeforeApplicationShutdown {
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly amqpConnection: AmqpConnection) {}

  /**
   * Roda antes de o pool do banco fechar (`onApplicationShutdown`): para de
   * receber mensagens e espera os handlers que já começaram.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.allSettled(
      this.amqpConnection.consumerTags.map((tag) => this.amqpConnection.cancelConsumer(tag)),
    );
    await Promise.allSettled(this.inFlight);
  }

  /**
   * Publica `message` em `exchange`. `messageId` vai na propriedade AMQP
   * nativa (não embutido no payload), e `persistent: true` garante que a
   * mensagem sobrevive a um restart do broker (obrigatório para eventos
   * de negócio — ver PRD `rabbitmq-infra-wiring`, seção "Requisitos
   * funcionais").
   *
   * Qualquer erro do client AMQP (`amqplib`/`amqp-connection-manager`) é
   * capturado e relançado como `QueueError` — nunca deixamos o erro cru
   * do client vazar para quem chama o port (ver JSDoc de `Queue.publish`).
   */
  async publish(exchange: string, message: QueueMessage): Promise<void> {
    try {
      await this.amqpConnection.publish(exchange, message.routingKey, message.payload, {
        messageId: message.messageId,
        persistent: true,
      });
    } catch (error) {
      throw this.toQueueError(error, QueueErrorMessagesConsts.SEND_TO_QUEUE_ERROR);
    }
  }

  /**
   * Registra `handler` para `queueName` via `AmqpConnection.createSubscriber`
   * — o mesmo mecanismo que o decorator `@RabbitSubscribe` usa por baixo,
   * só que acionável em runtime. O binding fila↔exchange↔routingKey já
   * foi resolvido pela topologia de infra antes da entrega (`RabbitMQModule`
   * queues, ver `messaging.module.ts`) — este método só traduz a entrega
   * AMQP para `QueueMessage`, repassa ao `handler` e traduz o resultado em
   * ack/nack.
   *
   * `createQueueIfNotExists: false`: a fila já é declarada estaticamente
   * pela topologia do módulo (incluindo seu `deadLetterExchange`) — se
   * este método também pudesse criar filas on-the-fly, uma fila mal
   * configurada (sem DLX) poderia ser criada silenciosamente por engano.
   *
   * Resultado do `handler`, via `SubscribeResponse` (`Nack | undefined`):
   * - `handler` resolve sem lançar: retorna `undefined` → ack (sucesso).
   * - `handler` lança `QueueMessageRejectedError`: rejeição PERMANENTE —
   *   retorna `new Nack(false)` (nack sem requeue → dead-letter queue),
   *   ver JSDoc de `Queue.consume`.
   * - `handler` lança qualquer outro erro: falha transiente — retorna
   *   `new Nack(true)` (nack COM requeue, para nova tentativa).
   *
   * O erro nunca é relançado para fora do callback: deixar o `createSubscriber`
   * tratar uma promise rejeitada aplicaria o comportamento default da lib
   * (nack com requeue sempre), que não diferencia rejeição permanente de
   * falha transiente — por isso o catch aqui e a tradução explícita.
   */
  async consume(queueName: string, handler: QueueMessageHandler): Promise<void> {
    try {
      await this.amqpConnection.createSubscriber<Record<string, unknown>>(
        async (payload, rawMessage) => {
          const work = handler({
            messageId: (rawMessage?.properties.messageId as string) ?? '',
            routingKey: rawMessage?.fields.routingKey ?? '',
            payload: payload ?? {},
          });
          this.inFlight.add(work);

          try {
            await work;

            return undefined;
          } catch (error) {
            if (error instanceof QueueMessageRejectedError) {
              return new Nack(false);
            }

            return new Nack(true);
          } finally {
            this.inFlight.delete(work);
          }
        },
        { queue: queueName, createQueueIfNotExists: false },
        `RabbitMqQueueGateway.consume:${queueName}`,
      );
    } catch (error) {
      throw this.toQueueError(error, QueueErrorMessagesConsts.CONSUME_QUEUE_ERROR);
    }
  }

  /**
   * Converte um erro cru do client AMQP em `QueueError`, preservando a
   * causa original tanto na mensagem (concatenada, para quem só lê o
   * `.message`) quanto em `.cause` (para quem inspeciona a stack
   * completa durante debug) — ver PRD, "Requisitos funcionais".
   */
  private toQueueError(error: unknown, message: string): QueueError {
    const cause = error instanceof Error ? error.message : String(error);
    const queueError = new QueueError(`${message}: ${cause}`);

    if (error instanceof Error) {
      queueError.cause = error;
    }

    return queueError;
  }
}
