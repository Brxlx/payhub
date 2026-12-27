/**
 * Topologia de mensageria descrita no README, seção 8.1. Única fonte de
 * verdade para nomes de exchange e routing keys — tanto os eventos de
 * domínio (`eventName`, ver `DomainEvent`) quanto o futuro publisher
 * RabbitMQ (infra) devem referenciar estas constantes, nunca redigitar
 * as strings.
 */
export const ORDERS_EXCHANGE = 'orders.events';

export const ORDER_ROUTING_KEYS = {
  PLACED: 'order.placed',
  CANCELLED: 'order.cancelled',
} as const;

/**
 * Dead-letter exchange compartilhada por todas as filas de `orders.events`
 * (fanout — qualquer fila com `deadLetterExchange: ORDERS_DLX` cai aqui
 * ao esgotar as tentativas, ver `MAX_CONSUME_ATTEMPTS`). Uma única DLQ
 * para o bounded context inteiro é suficiente hoje: não há ainda nenhuma
 * ferramenta de reprocessamento que precise diferenciar a fila de
 * origem (ver PRD `outbox-and-order-placed-consumer`, "Em aberto").
 */
export const ORDERS_DLX = 'orders.events.dlx';
export const ORDERS_DLQ = 'orders.events.dlq';

/** Filas de consumers reais, vinculadas a `ORDERS_EXCHANGE`. */
export const NOTIFICATION_QUEUES = {
  ORDER_PLACED: 'notifications.order-placed',
} as const;

/**
 * `OutboxDispatcherService`: intervalo do polling (ms) e tamanho do lote
 * reivindicado por ciclo — ver `prds/outbox-and-order-placed-consumer.md`,
 * "Decisões técnicas", item 6.
 */
export const OUTBOX_POLL_INTERVAL_MS = 1000;
export const OUTBOX_BATCH_SIZE = 50;

/** Por quanto tempo uma linha reivindicada fica reservada para a réplica que a pegou (ms). */
export const OUTBOX_CLAIM_LEASE_MS = 30_000;

/** Quanto o encerramento espera a publicação em andamento (ms). */
export const OUTBOX_SHUTDOWN_TIMEOUT_MS = 5_000;
