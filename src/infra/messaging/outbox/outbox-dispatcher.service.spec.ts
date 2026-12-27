import { FakeQueue } from 'test/gateways/fake-queue';
import { FakeOutboxEventsRepository } from 'test/repositories/fake-outbox-events-repository';

import { EnvService } from '@/infra/shared/env/env.service';

import { OutboxDispatcherService } from './outbox-dispatcher.service';

function makeEnvServiceStub(): EnvService {
  return { get: () => 'test' } as unknown as EnvService;
}

describe('[OutboxDispatcherService]', () => {
  let fakeOutboxEventsRepository: FakeOutboxEventsRepository;
  let fakeQueue: FakeQueue;
  let sut: OutboxDispatcherService;

  beforeEach(() => {
    fakeOutboxEventsRepository = new FakeOutboxEventsRepository();
    fakeQueue = new FakeQueue();
    sut = new OutboxDispatcherService(fakeOutboxEventsRepository, fakeQueue, makeEnvServiceStub());
  });

  it('should publish every pending row and mark it as processed', async () => {
    fakeOutboxEventsRepository.seed([
      {
        id: 'evt-1',
        aggregateType: 'Order',
        aggregateId: 'order-1',
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: { orderId: 'order-1' },
      },
      {
        id: 'evt-2',
        aggregateType: 'Order',
        aggregateId: 'order-2',
        eventType: 'order.cancelled',
        exchange: 'orders.events',
        payload: { orderId: 'order-2' },
      },
    ]);

    await sut.run();

    expect(fakeQueue.publishedMessages).toHaveLength(2);
    expect(fakeQueue.publishedMessages[0]).toMatchObject({
      exchange: 'orders.events',
      message: { messageId: 'evt-1', routingKey: 'order.placed', payload: { orderId: 'order-1' } },
    });

    expect(fakeOutboxEventsRepository.items.every((row) => row.processedAt !== null)).toBeTruthy();
  });

  it('should publish rows in order, never in parallel', async () => {
    fakeOutboxEventsRepository.seed([
      {
        id: 'evt-1',
        aggregateType: 'Order',
        aggregateId: 'order-1',
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: { step: 1 },
      },
      {
        id: 'evt-2',
        aggregateType: 'Order',
        aggregateId: 'order-1',
        eventType: 'order.cancelled',
        exchange: 'orders.events',
        payload: { step: 2 },
      },
    ]);

    await sut.run();

    expect(fakeQueue.publishedMessages[0].message.payload).toMatchObject({ step: 1 });
    expect(fakeQueue.publishedMessages[1].message.payload).toMatchObject({ step: 2 });
  });

  it('should record a failure and keep the row pending when publish fails, without aborting the rest of the batch', async () => {
    fakeOutboxEventsRepository.seed([
      {
        id: 'evt-1',
        aggregateType: 'Order',
        aggregateId: 'order-1',
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: {},
      },
      {
        id: 'evt-2',
        aggregateType: 'Order',
        aggregateId: 'order-2',
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: {},
      },
    ]);

    // Falha só na primeira chamada; as seguintes usam a implementação real do fake.
    vi.spyOn(fakeQueue, 'publish').mockRejectedValueOnce(new Error('broker unavailable'));

    await sut.run();

    const first = fakeOutboxEventsRepository.items.find((row) => row.id === 'evt-1');
    const second = fakeOutboxEventsRepository.items.find((row) => row.id === 'evt-2');

    expect(first?.processedAt).toBeNull();
    expect(first?.lastError).toContain('broker unavailable');
    expect(second?.processedAt).not.toBeNull();
  });

  it('should not start a new cycle while one is already running', async () => {
    fakeOutboxEventsRepository.seed([
      {
        id: 'evt-1',
        aggregateType: 'Order',
        aggregateId: 'order-1',
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: {},
      },
    ]);

    const claimSpy = vi.spyOn(fakeOutboxEventsRepository, 'claimPending');

    const firstRun = sut.run();
    const secondRun = sut.run();

    await Promise.all([firstRun, secondRun]);

    expect(claimSpy).toHaveBeenCalledTimes(1);
  });

  it('should finish the current publish and release the other rows on shutdown', async () => {
    fakeOutboxEventsRepository.seed(
      ['evt-1', 'evt-2', 'evt-3'].map((id) => ({
        id,
        aggregateType: 'Order',
        aggregateId: id,
        eventType: 'order.placed',
        exchange: 'orders.events',
        payload: {},
      })),
    );
    let finishPublish!: () => void;
    const publish = vi.fn(() => new Promise<void>((resolve) => (finishPublish = resolve)));
    fakeQueue.publish = publish;

    const run = sut.run();
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    const destroy = sut.onModuleDestroy();
    finishPublish();
    await Promise.all([run, destroy]);

    const [first, ...others] = fakeOutboxEventsRepository.items;

    expect(publish).toHaveBeenCalledTimes(1);
    expect(first.processedAt).not.toBeNull();
    expect(others.every((row) => !row.processedAt && !row.lastAttemptAt && row.attempts === 0)).toBeTruthy();
  });

  it('should do nothing when there are no pending rows', async () => {
    await sut.run();

    expect(fakeQueue.publishedMessages).toHaveLength(0);
  });
});
