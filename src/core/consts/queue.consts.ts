export const QueueErrorMessagesConsts = {
  INITIALIZING_QUEUE_ERROR: 'Error initialing queue, check credentials',
  SEND_TO_QUEUE_ERROR: 'Error sending message to queue',
  CONSUME_QUEUE_ERROR: 'Error trying to consume from queue',
} as const;

/**
 * Número máximo de tentativas de entrega de uma mensagem antes de ser
 * rejeitada permanentemente (sem requeue — vai para a dead-letter queue).
 * Usado pelos consumers de infra (ex.: `OrderPlacedNotificationConsumer`)
 * junto com `ConsumedMessagesRepository` para contar tentativas por
 * `(queueName, messageId)`. Ver `prds/outbox-and-order-placed-consumer.md`.
 */
export const MAX_CONSUME_ATTEMPTS = 3;

/**
 * Atraso (ms) aplicado pelo consumer antes de rethrow um erro transiente
 * (requeue), para dar um respiro entre tentativas em vez de martelar o
 * broker imediatamente. Só se aplica enquanto `attempts < MAX_CONSUME_ATTEMPTS`
 * — na última tentativa, a rejeição permanente (`QueueMessageRejectedError`)
 * é lançada sem esse atraso.
 */
export const CONSUME_QUEUE_TIMEOUT = 1000;
