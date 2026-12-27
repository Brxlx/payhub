import path from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

/**
 * Aplica as migrations versionadas usando só dependências de produção.
 * Roda como Job do Kubernetes antes do deploy (ver `k8s/payhub/migrate`).
 */
async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL não definida');

  const pool = new Pool({ connectionString });

  try {
    await migrate(drizzle(pool), { migrationsFolder: path.join(__dirname, 'drizzle/migrations') });
    console.log('Migrations aplicadas');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
