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

const TEST_DATABASE_NAME = /^\w+_test_[a-z]+$/;

/** The database `suite` uses, on the same server as the given one. */
export function testDatabaseUrl(databaseUrl: string, suite: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `${url.pathname}_test_${suite}`;
  return url.toString();
}

/**
 * Drops, recreates and migrates a database made by testDatabaseUrl. It has to
 * start empty: a test that is interrupted, or fails before it cleans up,
 * leaves its job in the queue for the next run to pick up.
 */
export async function createEmptyTestDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.slice(1);
  if (!TEST_DATABASE_NAME.test(name)) {
    throw new Error(`refusing to empty "${name}": it is not a test database`);
  }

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
