import { INestApplication, Logger, ShutdownSignal } from '@nestjs/common';

/** Abaixo do `terminationGracePeriodSeconds` (30s) menos o `preStop` (5s). */
export const SHUTDOWN_TIMEOUT_MS = 20_000;

const SIGNALS = [ShutdownSignal.SIGTERM, ShutdownSignal.SIGINT];

/**
 * Liga os hooks de encerramento do Nest e força a saída se eles travarem.
 *
 * Ordem: `onModuleDestroy` (outbox), `beforeApplicationShutdown` (consumers),
 * servidor HTTP e, por último, `onApplicationShutdown` (pool e conexão AMQP).
 *
 * `useProcessExit`: no container o Node é o PID 1, que ignora o sinal
 * reenviado pelo Nest; sem isso, um handle esquecido segura o pod até o SIGKILL.
 */
export function enableGracefulShutdown(app: INestApplication, logger: Logger): void {
  app.enableShutdownHooks(SIGNALS, { useProcessExit: true });

  let isShuttingDown = false;

  for (const signal of SIGNALS) {
    process.on(signal, () => {
      if (isShuttingDown) return;
      isShuttingDown = true;

      logger.log(`${signal} recebido, encerrando...`);

      setTimeout(() => {
        logger.error(`Encerramento passou de ${SHUTDOWN_TIMEOUT_MS}ms, forçando a saída`);
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS).unref();
    });
  }
}
