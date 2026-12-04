import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/**
 * Config separada de `vitest.config.mjs` (README, seção 10;
 * `prds/testcontainers-integration-tests.md`): testes aqui sobem
 * Postgres + RabbitMQ reais via Testcontainers (ver
 * `test/integration/setup/global-setup.ts`), o que exige Docker
 * disponível e custa segundos por execução — nunca deve rodar junto da
 * suíte unitária (`pnpm test`), que continua rápida e sem Docker.
 *
 * `fileParallelism: false`: os dois containers (e o `Pool` de
 * `truncate-tables.ts`) são compartilhados por toda a suíte — arquivos
 * rodando em paralelo disputariam as mesmas tabelas/filas sem isolamento
 * entre si (o `afterEach` de `truncate-tables.ts` só protege testes
 * dentro do MESMO arquivo rodando em sequência).
 */
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['test/integration/**/*.integration.spec.ts'],
    globalSetup: ['./test/integration/setup/global-setup.ts'],
    // Ordem importa: `inject-env.ts` precisa rodar ANTES de
    // `truncate-tables.ts` (que já cria seu `Pool` usando
    // `process.env.DATABASE_URL`) e antes de qualquer teste bootar um
    // módulo Nest — ver JSDoc de `inject-env.ts`.
    setupFiles: ['./test/integration/setup/inject-env.ts', './test/integration/setup/truncate-tables.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    swc.vite({
      module: { type: 'es6' },
    }),
  ],
});
