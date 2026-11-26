import { ID } from '@/core/entities/id';
import { DomainEvent } from '@/domain/application/shared/events/domain-event';

import { OutboxEventMapper } from './outbox-event.mapper';

class FakeDomainEvent implements DomainEvent {
  ocurredAt = new Date();

  constructor(
    public eventName: string,
    private readonly aggregateId: ID,
    private readonly payload: Record<string, unknown>,
  ) {}

  getAggregateId(): ID {
    return this.aggregateId;
  }

  toPayload(): Record<string, unknown> {
    return this.payload;
  }
}

describe('[OutboxEventMapper]', () => {
  it('should map an empty list of events to an empty list of rows', () => {
    const rows = OutboxEventMapper.toPersistence([], 'Order', 'orders.events');

    expect(rows).toHaveLength(0);
  });

  it('should map each domain event to an outbox row', () => {
    const aggregateId = new ID();
    const event = new FakeDomainEvent('order.placed', aggregateId, { orderId: aggregateId.toValue() });

    const [row] = OutboxEventMapper.toPersistence([event], 'Order', 'orders.events');

    expect(row).toMatchObject({
      aggregateType: 'Order',
      aggregateId: aggregateId.toValue(),
      eventType: 'order.placed',
      exchange: 'orders.events',
      payload: { orderId: aggregateId.toValue() },
    });
  });

  it('should assign a fresh, valid id to each row, to be reused as the AMQP messageId', () => {
    const aggregateId = new ID();
    const event = new FakeDomainEvent('order.placed', aggregateId, {});

    const [row] = OutboxEventMapper.toPersistence([event], 'Order', 'orders.events');

    expect(row.id).toBeTruthy();
    expect(new ID(row.id).isValid()).toBeTruthy();
  });

  it('should preserve event order across multiple events', () => {
    const aggregateId = new ID();
    const first = new FakeDomainEvent('order.placed', aggregateId, { step: 1 });
    const second = new FakeDomainEvent('order.cancelled', aggregateId, { step: 2 });

    const rows = OutboxEventMapper.toPersistence([first, second], 'Order', 'orders.events');

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ eventType: 'order.placed', payload: { step: 1 } });
    expect(rows[1]).toMatchObject({ eventType: 'order.cancelled', payload: { step: 2 } });
  });
});
