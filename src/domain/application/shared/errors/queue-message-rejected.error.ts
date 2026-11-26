import { UseCaseError } from '@/core/errors/use-case.error';

/**
 * Sinaliza rejeição PERMANENTE de uma mensagem consumida — o handler
 * decidiu, após esgotar `MAX_CONSUME_ATTEMPTS` (ver
 * `@/core/consts/queue.consts`), que não faz sentido tentar de novo.
 * Implementações de `Queue.consume` (ex.: `RabbitMqQueueGateway`) devem
 * traduzir este erro em "nack sem requeue" (mensagem cai na dead-letter
 * queue) — qualquer outro erro lançado pelo handler é tratado como
 * falha transiente (requeue).
 *
 * Fica em `application/shared/errors`, não em `infra`, porque é o
 * contrato que o handler (que vive em `infra/messaging/consumers`, mas
 * conceitualmente só conhece o port `Queue`) usa para se comunicar com o
 * adapter concreto sem acoplar a nenhum broker específico (nunca
 * `amqplib`'s `channel.nack` diretamente).
 */
export class QueueMessageRejectedError extends Error implements UseCaseError {
  constructor(message: string) {
    super(message);
    this.name = 'QueueMessageRejectedError';
  }
}
