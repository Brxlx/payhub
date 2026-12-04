import path from 'node:path';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer } from '@testcontainers/rabbitmq';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

/**
 * Dados passados do `globalSetup` (roda no processo PRINCIPAL do Vitest)
 * para cada worker que executa os arquivos de teste, via `provide`/`inject`
 * (ver `inject-env.ts`). Mutar `process.env` diretamente aqui NÃO é visto
 * pelos workers — cada um tem seu próprio `process.env` (processo/thread
 * separado), por isso o mecanismo oficial `provide`/`inject` é obrigatório
 * (não um detalhe de estilo).
 */
declare module 'vitest' {
  export interface ProvidedContext {
    integrationEnv: {
      databaseUrl: string;
      rabbitmqUrl: string;
      baseUrl: string;
    };
  }
}

/**
 * `globalSetup` do Vitest (ver `vitest.config.integration.mjs`): roda UMA
 * ÚNICA VEZ, no processo principal, antes de qualquer arquivo de
 * `test/integration/**` ser carregado — e a função retornada roda uma
 * única vez ao final de toda a suíte. Ver
 * `prds/testcontainers-integration-tests.md`, "Decisões técnicas", item 3.
 *
 * Sobe Postgres + RabbitMQ reais (Testcontainers) UMA vez para a suíte
 * inteira (nunca por arquivo de teste — subir os dois containers custa
 * segundos, repetir isso por arquivo tornaria a suíte lenta sem necessidade).
 * Isolamento entre testes individuais é responsabilidade de
 * `truncate-tables.ts` (setupFiles), não deste arquivo.
 */
export default async function globalSetup({ provide }: { provide: <T>(key: string, value: T) => void }) {
  const postgresContainer = await new PostgreSqlContainer('postgres:16').start();
  const rabbitmqContainer = await new RabbitMQContainer('rabbitmq:4-management').start();

  // `getConnectionUri()` devolve o scheme `postgres://` — `envSchema`
  // (`env.schema.ts`) exige `DATABASE_URL` começando com `postgresql://`
  // (o `pg`/Drizzle aceitam os dois, mas a validação do `ConfigModule`
  // não), então normaliza antes de usar/exportar.
  const databaseUrl = postgresContainer.getConnectionUri().replace(/^postgres:\/\//, 'postgresql://');
  const rabbitmqUrl = rabbitmqContainer.getAmqpUrl();
  // `BASE_URL`/`APP_PORT` são exigidos por `envSchema`, mas nenhum teste
  // de integração sobe um servidor HTTP — qualquer valor válido serve.
  const baseUrl = 'http://localhost:3333';

  // Aplica as migrações já geradas (`pnpm db:generate`,
  // `src/infra/database/drizzle/migrations/`) contra o Postgres do
  // container, via a API runtime do Drizzle (não a CLI `drizzle-kit`,
  // inaplicável aqui) — prova, de quebra, que elas aplicam limpo a partir
  // de um banco vazio.
  const migrationPool = new Pool({ connectionString: databaseUrl });

  try {
    const migrationDb = drizzle(migrationPool);

    await migrate(migrationDb, {
      migrationsFolder: path.resolve(__dirname, '../../../src/infra/database/drizzle/migrations'),
    });
  } finally {
    await migrationPool.end();
  }

  // Repassa as URLs reais para cada worker via `inject('integrationEnv')`
  // (ver `inject-env.ts`, primeiro arquivo de `setupFiles`) — mutar
  // `process.env` aqui não teria efeito nos workers.
  provide('integrationEnv', { databaseUrl, rabbitmqUrl, baseUrl });

  return async function teardown() {
    await rabbitmqContainer.stop();
    await postgresContainer.stop();
  };
}
