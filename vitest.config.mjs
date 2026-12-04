import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    root: './',
    fsModuleCache: true,
    // Testes de integração (Postgres + RabbitMQ reais via Testcontainers)
    // vivem numa suíte própria — ver `vitest.config.integration.mjs`,
    // `pnpm test:integration` — para nunca exigir Docker na suíte unitária.
    exclude: ['**/node_modules/**', 'test/integration/**'],
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    // This is required to build the test files with SWC
    swc.vite({
      // Explicitly set the module type to avoid inheriting this value from a `.swcrc` config file
      module: { type: 'es6' },
    }),
  ],
});
