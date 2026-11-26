import { FakeQueue } from 'test/gateways/fake-queue';
import { FakeConsumedMessagesRepository } from 'test/repositories/fake-consumed-messages-repository';

import { NOTIFICATION_QUEUES } from '@/core/consts/messaging.consts';
import { MAX_CONSUME_ATTEMPTS } from '@/core/consts/queue.consts';
import { QueueMessageRejectedError } from '@/domain/application/shared/errors/queue-message-rejected.error';
import { QueueMessage } from '@/domain/application/shared/gateways/queue';
import { EnvService } from '@/infra/shared/env/env.service';

import { OrderPlacedNotificationConsumer } from './order-placed-notification.consumer';

function makeEnvServiceStub(): EnvService {
  return { get: () => 'test' } as unknown as EnvService;
}

function makeMessage(overrides: Partial<QueueMessage> = {}): QueueMessage {
  return {
    messageId: 'message-1',
    routingKey: 'order.placed',
    payload: { orderId: 'order-1', customerId: 'customer-1' },
    ...overrides,
  };
}

describe('[OrderPlacedNotificationConsumer]', () => {
  let fakeQueue: FakeQueue;
  let fakeConsumedMessagesRepository: FakeConsumedMessagesRepository;
  let sut: OrderPlacedNotificationConsumer;

  beforeEach(() => {
    fakeQueue = new FakeQueue();
    fakeConsumedMessagesRepository = new FakeConsumedMessagesRepository();
    sut = new OrderPlacedNotificationConsumer(
      fakeQueue,
      fakeConsumedMessagesRepository,
      makeEnvServiceStub(),
    );
  });

  it('should register itself as a consumer for the order-placed notification queue on module init', async () => {
    await sut.onModuleInit();

    // FakeQueue.deliverTo lança se nenhum handler foi registrado — não
    // lançar aqui já comprova que `consume` foi chamado para a fila certa.
    await expect(fakeQueue.deliverTo(NOTIFICATION_QUEUES.ORDER_PLACED, makeMessage())).resolves.not.toThrow();
  });

  it('should mark the message as processed on the first successful attempt', async () => {
    await sut.handle(makeMessage());

    const record = await fakeConsumedMessagesRepository.findOne(
      NOTIFICATION_QUEUES.ORDER_PLACED,
      'message-1',
    );

    expect(record?.processedAt).not.toBeNull();
    expect(record?.attempts).toBe(1);
  });

  it('should be idempotent: a message already processed is not handled again', async () => {
    const notifySpy = vi.spyOn(sut as unknown as { notify: (m: QueueMessage) => void }, 'notify');

    await sut.handle(makeMessage());
    await sut.handle(makeMessage()); // entrega duplicada (at-least-once)

    expect(notifySpy).toHaveBeenCalledTimes(1);
  });

  it('should rethrow the original error and delay before doing so when attempts are still below the limit', async () => {
    vi.useFakeTimers();

    const failure = new Error('temporary downstream failure');
    vi.spyOn(sut as unknown as { notify: (m: QueueMessage) => void }, 'notify').mockImplementation(() => {
      throw failure;
    });

    const handlePromise = sut.handle(makeMessage());
    const assertion = expect(handlePromise).rejects.toBe(failure);

    await vi.runAllTimersAsync();
    await assertion;

    vi.useRealTimers();

    const record = await fakeConsumedMessagesRepository.findOne(
      NOTIFICATION_QUEUES.ORDER_PLACED,
      'message-1',
    );
    expect(record?.processedAt).toBeNull();
    expect(record?.attempts).toBe(1);
    expect(record?.lastError).toBe('temporary downstream failure');
  });

  it('should reject permanently with QueueMessageRejectedError once attempts reach the limit, without delaying', async () => {
    const failure = new Error('persistent downstream failure');
    vi.spyOn(sut as unknown as { notify: (m: QueueMessage) => void }, 'notify').mockImplementation(() => {
      throw failure;
    });

    // Simula tentativas anteriores já esgotadas.
    for (let i = 0; i < MAX_CONSUME_ATTEMPTS - 1; i++) {
      await fakeConsumedMessagesRepository.recordAttempt(NOTIFICATION_QUEUES.ORDER_PLACED, 'message-1');
    }

    await expect(sut.handle(makeMessage())).rejects.toBeInstanceOf(QueueMessageRejectedError);

    const record = await fakeConsumedMessagesRepository.findOne(
      NOTIFICATION_QUEUES.ORDER_PLACED,
      'message-1',
    );
    expect(record?.attempts).toBe(MAX_CONSUME_ATTEMPTS);
    expect(record?.processedAt).toBeNull();
  });
});
