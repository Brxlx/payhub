import { ConsumedMessageRow } from '@/infra/database/drizzle/schemas/consumed-message.schema';

/**
 * Seam de infra (não é um port de domínio — consumers vivem inteiramente
 * em `src/infra/messaging`) para rastrear tentativas de consumo por
 * `(queueName, messageId)`. Ver `consumed-message.schema.ts` para o
 * porquê de cada campo e `prds/outbox-and-order-placed-consumer.md` para
 * o desenho de retry/DLQ completo.
 */
export abstract class ConsumedMessagesRepository {
  /**
   * Busca o registro de tentativas para uma mensagem específica. `null`
   * significa que esta é a primeira tentativa de consumo.
   */
  abstract findOne(queueName: string, messageId: string): Promise<ConsumedMessageRow | null>;

  /**
   * Registra uma nova tentativa: incrementa `attempts` atomicamente (via
   * upsert no banco, nunca via leitura + escrita separadas — evita uma
   * corrida caso a mesma mensagem seja entregue duas vezes em paralelo),
   * atualiza `lastAttemptAt` e, quando fornecido, `lastError`. Retorna o
   * registro resultante para que o chamador saiba o número de tentativas
   * já feitas e decida entre retry (requeue) ou rejeição permanente
   * (DLQ) — ver `MAX_CONSUME_ATTEMPTS`.
   */
  abstract recordAttempt(queueName: string, messageId: string, error?: string): Promise<ConsumedMessageRow>;

  /** Marca a mensagem como processada com sucesso (idempotência). */
  abstract markProcessed(queueName: string, messageId: string): Promise<void>;
}
