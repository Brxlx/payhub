import { inject } from 'vitest';

/**
 * PRIMEIRO arquivo de `setupFiles` (ver `vitest.config.integration.mjs`,
 * ordem importa): injeta em `process.env`, DESTE worker, as URLs reais dos
 * containers subidos pelo `globalSetup` — repassadas via `inject()`
 * (`provide()` do lado do `globalSetup`), nunca por mutação direta de
 * `process.env` lá, que não seria visível aqui (`globalSetup` roda no
 * processo principal do Vitest; cada worker que executa os arquivos de
 * teste tem seu próprio `process.env`).
 *
 * Roda ANTES de qualquer teste bootar um módulo Nest/`EnvModule` e antes
 * de `truncate-tables.ts` (próximo item de `setupFiles`) criar seu
 * próprio `Pool`: `ConfigModule.forRoot` (dotenv, `override: false` por
 * padrão — ver `env.module.ts`) nunca sobrescreve uma variável já
 * presente aqui, então o `.env` real do projeto (apontando para o
 * Postgres/RabbitMQ de desenvolvimento) é ignorado por esta suíte sem
 * precisar editá-lo nem mockar `EnvService` em cada teste.
 */
const integrationEnv = inject('integrationEnv');

process.env.DATABASE_URL = integrationEnv.databaseUrl;
process.env.RABBITMQ_URL = integrationEnv.rabbitmqUrl;
process.env.BASE_URL = integrationEnv.baseUrl;
process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
