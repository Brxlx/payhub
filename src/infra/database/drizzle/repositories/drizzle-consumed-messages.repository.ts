import { Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';

import { ConsumedMessagesRepository } from '@/infra/messaging/consumed-messages/consumed-messages.repository';

import { DrizzleService } from '../drizzle.service';
import { ConsumedMessageRow, consumedMessages } from '../schemas/consumed-message.schema';

@Injectable()
export class DrizzleConsumedMessagesRepository implements ConsumedMessagesRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async findOne(queueName: string, messageId: string): Promise<ConsumedMessageRow | null> {
    const [row] = await this.drizzle.db
      .select()
      .from(consumedMessages)
      .where(and(eq(consumedMessages.queueName, queueName), eq(consumedMessages.messageId, messageId)))
      .limit(1);

    return row ?? null;
  }

  async recordAttempt(queueName: string, messageId: string, error?: string): Promise<ConsumedMessageRow> {
    const now = new Date();

    // Upsert atômico: incrementa `attempts` no próprio banco (nunca via
    // "lê, soma em memória, escreve"), para não perder incrementos sob
    // entregas concorrentes da mesma mensagem.
    const [row] = await this.drizzle.db
      .insert(consumedMessages)
      .values({
        queueName,
        messageId,
        attempts: 1,
        lastAttemptAt: now,
        lastError: error ?? null,
      })
      .onConflictDoUpdate({
        target: [consumedMessages.queueName, consumedMessages.messageId],
        set: {
          attempts: sql`${consumedMessages.attempts} + 1`,
          lastAttemptAt: now,
          lastError: error ?? null,
        },
      })
      .returning();

    return row;
  }

  async markProcessed(queueName: string, messageId: string): Promise<void> {
    await this.drizzle.db
      .update(consumedMessages)
      .set({ processedAt: new Date() })
      .where(and(eq(consumedMessages.queueName, queueName), eq(consumedMessages.messageId, messageId)));
  }
}
