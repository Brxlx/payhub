import { ConsumedMessageRow } from '@/infra/database/drizzle/schemas/consumed-message.schema';
import { ConsumedMessagesRepository } from '@/infra/messaging/consumed-messages/consumed-messages.repository';

/**
 * Double em memória de `ConsumedMessagesRepository`, para specs de
 * `OrderPlacedNotificationConsumer` (e qualquer consumer futuro) sem
 * precisar de um banco real. Chave composta `queueName:messageId`
 * espelha a PK real da tabela `consumed_messages`.
 */
export class FakeConsumedMessagesRepository implements ConsumedMessagesRepository {
  public items = new Map<string, ConsumedMessageRow>();

  private key(queueName: string, messageId: string): string {
    return `${queueName}:${messageId}`;
  }

  findOne(queueName: string, messageId: string): Promise<ConsumedMessageRow | null> {
    return Promise.resolve(this.items.get(this.key(queueName, messageId)) ?? null);
  }

  recordAttempt(queueName: string, messageId: string, error?: string): Promise<ConsumedMessageRow> {
    const key = this.key(queueName, messageId);
    const existing = this.items.get(key);

    const row: ConsumedMessageRow = {
      queueName,
      messageId,
      attempts: (existing?.attempts ?? 0) + 1,
      processedAt: existing?.processedAt ?? null,
      lastAttemptAt: new Date(),
      lastError: error ?? null,
    };

    this.items.set(key, row);

    return Promise.resolve(row);
  }

  markProcessed(queueName: string, messageId: string): Promise<void> {
    const key = this.key(queueName, messageId);
    const existing = this.items.get(key);

    if (existing) this.items.set(key, { ...existing, processedAt: new Date() });

    return Promise.resolve();
  }

  reset(): void {
    this.items.clear();
  }
}
