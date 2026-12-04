import { Pool } from 'pg';
import { afterAll, afterEach } from 'vitest';

/**
 * `setupFiles` do Vitest (ver `vitest.config.integration.mjs`): roda em
 * CADA arquivo de teste (diferente do `globalSetup`, que roda uma única
 * vez para a suíte inteira — ver `global-setup.ts`). Por isso cria seu
 * próprio `Pool`, independente do usado pelo `globalSetup` para migrar.
 *
 * Em vez de subir um container novo por teste (caro, desnecessário — os
 * containers já são compartilhados por toda a suíte), cada teste começa
 * com as tabelas vazias: um `afterEach` global faz `TRUNCATE ... RESTART
 * IDENTITY CASCADE` nas quatro tabelas da aplicação. `process.env.DATABASE_URL`
 * já aponta para o Postgres do container neste ponto (setado pelo
 * `globalSetup`, que roda antes de qualquer `setupFiles`/teste).
 */
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

afterEach(async () => {
  await pool.query('TRUNCATE orders, order_items, outbox_events, consumed_messages RESTART IDENTITY CASCADE');
});

afterAll(async () => {
  await pool.end();
});
