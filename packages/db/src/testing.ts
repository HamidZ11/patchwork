import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import { createDbClient } from './client.js';

/**
 * For tests only; nothing in the app imports this.
 *
 * Claiming a job takes the oldest PENDING row in the whole table, which is
 * what production needs. So two test suites that use one database at the same
 * time take each other's jobs. Each suite gets a database of its own instead.
 */

const migrationsFolder = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
);

const TEST_DATABASES = {
  api: 'patchwork_test_api',
  worker: 'patchwork_test_worker',
  db: 'patchwork_test_db',
} as const;

// CI's PostgreSQL is a service container published on localhost, so it needs
// no entry of its own.
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

/** The database `suite` uses, on the same server as the given one. */
export function testDatabaseUrl(databaseUrl: string, suite: keyof typeof TEST_DATABASES): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${TEST_DATABASES[suite]}`;
  return url.toString();
}

/**
 * Returns the name of the database `url` leads to, or throws unless it is one
 * of ours on this machine. It asks the driver rather than reading the URL: a
 * `?host=` parameter or PGHOST can send a "localhost" URL somewhere else.
 */
function requireLocalTestDatabase(url: string): string {
  const { host, database } = new Client({ connectionString: url });
  const isTestDatabase = Object.values(TEST_DATABASES).some((name) => name === database);
  if (!database || !isTestDatabase || !LOCAL_HOSTS.includes(host)) {
    throw new Error(
      `refusing to empty database "${database}" on "${host}": only ` +
        `${Object.values(TEST_DATABASES).join(', ')} on this machine may be emptied`,
    );
  }
  return database;
}

/**
 * Drops, recreates and migrates a database made by testDatabaseUrl. It has to
 * start empty: a test that is interrupted, or fails before it cleans up,
 * leaves its job in the queue for the next run to pick up.
 */
export async function createEmptyTestDatabase(url: string): Promise<void> {
  const name = requireLocalTestDatabase(url);

  const serverUrl = new URL(url);
  serverUrl.pathname = '/postgres';
  const server = new Client({ connectionString: serverUrl.toString() });
  await server.connect();
  try {
    await server.query(`drop database if exists "${name}"`);
    await server.query(`create database "${name}"`);
  } finally {
    await server.end();
  }

  const client = createDbClient(url);
  try {
    await migrate(client.db, { migrationsFolder });
  } finally {
    await client.close();
  }
}

/**
 * Vitest global setup: prepares the database named in the suite's `test.env`.
 * With no server to reach it does nothing, so tests that need no database
 * still run, and those that do fail on their own connection.
 */
export async function setupSuiteDatabase(databaseUrl: string | undefined): Promise<void> {
  if (!databaseUrl) return;
  try {
    await createEmptyTestDatabase(databaseUrl);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
    console.warn('No PostgreSQL server to reach: tests that need one will fail.');
  }
}
