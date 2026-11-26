import { ID } from '@/core/entities/id';
import { DomainEvent } from '@/domain/application/shared/events/domain-event';

import { OutboxEventInsert } from '../schemas/outbox-event.schema';

/**
 * Converte domain events pendentes (capturados ANTES de
 * `DomainEvents.dispatchEventsForAggregate` limpar `order.domainEvents`)
 * em linhas prontas para inserir em `outbox_events`, na mesma transação
 * da escrita do agregado — ver `prds/outbox-and-order-placed-consumer.md`.
 *
 * Pura e sem I/O: não depende de `DrizzleService` nem de nenhuma
 * infraestrutura de banco, por isso pode ser reutilizada tanto por
 * `DrizzleOrdersRepository` quanto por `InMemoryOrdersRepository` (specs
 * de use-case), sem precisar de um banco real para testar.
 */
export class OutboxEventMapper {
  static toPersistence(
    events: readonly DomainEvent[],
    aggregateType: string,
    exchange: string,
  ): OutboxEventInsert[] {
    return events.map((event) => ({
      // Reutilizado como `messageId` do AMQP — ver nota em `queue.ts`.
      id: new ID().toValue(),
      aggregateType,
      aggregateId: event.getAggregateId().toValue(),
      eventType: event.eventName,
      exchange,
      payload: event.toPayload(),
    }));
  }
}
